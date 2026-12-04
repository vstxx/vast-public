use serde_json::{Map, Value, json};
#[cfg(windows)]
mod windows_path;
use std::{
    env, fs,
    io::{self, BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::ExitCode,
};

const SCHEMA: &str = include_str!(concat!(env!("OUT_DIR"), "/schema.json"));
const MAX_REQUEST: u64 = 128 * 1024;
const MAX_RESPONSE: u64 = 8 * 1024 * 1024 + 1;
const HELP: &str = "vast-agent doctor                     Find an enabled Vast instance
vast-agent schema [command]            Print command schemas as JSON
vast-agent COMMAND [--field VALUE...]  Send a command to Vast
vast-agent COMMAND --args -            Read a JSON arguments object from stdin
vast-agent --instance PID COMMAND      Target a particular Vast instance

Run session.start and approve browser-wide access once in Vast. Pass the
returned token through VAST_AGENT_TOKEN for all commands in that session.
Use schema session.start to see narrower options. Keep the token private.
Unless used with --help, commands emit JSON. events emits one object per line.";

trait Connection: Read + Write {}
impl<T: Read + Write> Connection for T {}

struct Arguments {
    instance: Option<u64>,
    command: String,
    fields: Value,
}

fn error(code: &str, message: impl AsRef<str>) -> Value {
    json!({"ok":false, "error":{"code":code,"message":message.as_ref()}})
}

fn discovery_root() -> io::Result<PathBuf> {
    #[cfg(windows)]
    return env::var_os("LOCALAPPDATA")
        .map(|path| PathBuf::from(path).join("VastAgent"))
        .ok_or_else(|| io::Error::other("LOCALAPPDATA is unavailable"));

    #[cfg(unix)]
    {
        unsafe extern "C" {
            fn getuid() -> u32;
        }
        // The socket lives in an owner-only directory named for this OS account.
        let uid = unsafe { getuid() };
        Ok(Path::new("/tmp").join(format!("vast-agent-{uid}")))
    }
}

fn is_guid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, ch)| {
            if [8, 13, 18, 23].contains(&index) {
                ch == b'-'
            } else {
                ch.is_ascii_hexdigit()
            }
        })
}

#[cfg(windows)]
fn connect(endpoint: &str, _root: &Path, pid: u64) -> io::Result<Box<dyn Connection>> {
    use std::{ffi::c_void, os::windows::io::AsRawHandle};
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetNamedPipeServerProcessId(pipe: *mut c_void, pid: *mut u32) -> i32;
    }
    if !endpoint
        .strip_prefix(r"\\.\pipe\vast-agent-")
        .is_some_and(is_guid)
    {
        return Err(io::Error::other("Invalid local pipe name"));
    }
    let pipe = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(endpoint)?;
    let mut server_pid = 0u32;
    if unsafe { GetNamedPipeServerProcessId(pipe.as_raw_handle(), &mut server_pid) } == 0
        || u64::from(server_pid) != pid
    {
        return Err(io::Error::other(
            "The pipe does not belong to the discovered Vast process",
        ));
    }
    Ok(Box::new(pipe))
}

#[cfg(unix)]
fn connect(endpoint: &str, root: &Path, _pid: u64) -> io::Result<Box<dyn Connection>> {
    use std::{os::unix::net::UnixStream, time::Duration};
    let path = Path::new(endpoint);
    if path.parent() != Some(root)
        || !path
            .file_stem()
            .and_then(|name| name.to_str())
            .is_some_and(is_guid)
        || path.extension().and_then(|extension| extension.to_str()) != Some("sock")
    {
        return Err(io::Error::other("Invalid local socket name"));
    }
    let socket = UnixStream::connect(path)?;
    socket.set_write_timeout(Some(Duration::from_secs(5)))?;
    Ok(Box::new(socket))
}

fn find_instance(selected: Option<u64>) -> io::Result<(Box<dyn Connection>, Value, u64)> {
    let root = discovery_root()?;
    let mut candidates: Vec<_> = fs::read_dir(&root)?
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let path = entry.path();
            if path.extension()?.to_str()? != "json" {
                return None;
            }
            let pid = path.file_stem()?.to_str()?.parse::<u64>().ok()?;
            if selected.is_some_and(|wanted| wanted != pid) {
                return None;
            }
            let metadata = fs::symlink_metadata(&path).ok()?;
            if !metadata.is_file() || metadata.len() > 4096 {
                return None;
            }
            Some((metadata.modified().ok()?, pid, path))
        })
        .collect();
    candidates.sort_unstable_by(|a, b| b.0.cmp(&a.0));
    for (_, pid, path) in candidates.into_iter().take(32) {
        let descriptor = match fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        {
            Some(value) => value,
            None => continue,
        };
        if descriptor["version"] != 1 || descriptor["pid"] != pid {
            continue;
        }
        if let (Some(endpoint), Some(key)) = (
            descriptor["endpoint"].as_str(),
            descriptor["handshake"].as_str(),
        ) {
            if key.len() != 64 || !key.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                continue;
            }
            if let Ok(stream) = connect(endpoint, &root, pid) {
                return Ok((stream, json!(key), pid));
            }
        }
    }
    Err(io::Error::new(
        io::ErrorKind::NotFound,
        "No enabled Vast instance was found",
    ))
}

fn parse(mut input: Vec<String>, schema: &Value) -> Result<Arguments, Value> {
    let mut instance = None;
    if input.first().is_some_and(|field| field == "--instance") {
        instance = input
            .get(1)
            .and_then(|pid| pid.parse().ok())
            .filter(|pid| *pid > 0);
        if instance.is_none() {
            return Err(error(
                "INVALID_ARGUMENT",
                "Use --instance with a numeric process ID.",
            ));
        }
        input.drain(..2);
    }
    let (command, remaining) = input
        .split_first()
        .ok_or_else(|| error("UNKNOWN_COMMAND", "Run vast-agent --help."))?;
    let definition = &schema["commands"][command];
    if definition.is_null() {
        return Err(error(
            "UNKNOWN_COMMAND",
            "Run vast-agent schema to list command names.",
        ));
    }
    let read_object = |raw: &str| {
        serde_json::from_str::<Value>(raw)
            .ok()
            .filter(Value::is_object)
            .ok_or_else(|| error("INVALID_JSON", "Use a JSON object for command arguments."))
    };
    let fields = if remaining.len() == 2 && remaining[0] == "--args" {
        if remaining[1] == "-" {
            let mut raw = String::new();
            io::stdin()
                .take(MAX_REQUEST)
                .read_to_string(&mut raw)
                .map_err(|_| error("INVALID_INPUT", "Could not read arguments from stdin."))?;
            read_object(&raw)?
        } else {
            read_object(&remaining[1])?
        }
    } else {
        let mut fields = Map::new();
        let mut remaining = remaining.iter().peekable();
        while let Some(option) = remaining.next() {
            let key = option
                .strip_prefix("--")
                .ok_or_else(|| error("INVALID_ARGUMENT", "Use --field value or --args JSON."))?;
            let field = &definition["input"]["properties"][key];
            if field.is_null() || fields.contains_key(key) {
                return Err(error(
                    "INVALID_ARGUMENT",
                    format!("Unknown or repeated field: {key}."),
                ));
            }
            let kind = field["type"].as_str().unwrap_or_default();
            let raw = if kind == "boolean"
                && (remaining.peek().is_none()
                    || remaining.peek().is_some_and(|v| v.starts_with("--")))
            {
                "true"
            } else {
                remaining.next().map(String::as_str).ok_or_else(|| {
                    error(
                        "INVALID_ARGUMENT",
                        format!("A value is required for {key}."),
                    )
                })?
            };
            let value = match kind {
                "string" => json!(raw),
                "array" if !raw.starts_with('[') && field["items"]["type"] == "string" => {
                    json!([raw])
                }
                _ => serde_json::from_str(raw).map_err(|_| {
                    error(
                        "INVALID_ARGUMENT",
                        format!("Invalid {kind} value for {key}."),
                    )
                })?,
            };
            fields.insert(key.to_owned(), value);
        }
        Value::Object(fields)
    };
    Ok(Arguments {
        instance,
        command: command.to_owned(),
        fields,
    })
}

fn print(value: &Value) -> io::Result<()> {
    let mut output = io::stdout().lock();
    writeln!(output, "{value}")?;
    output.flush()
}

fn run() -> Result<bool, Value> {
    let input: Vec<_> = env::args().skip(1).collect();
    #[cfg(windows)]
    if let [option] = input.as_slice() {
        if option == "--register-shell" || option == "--unregister-shell" {
            windows_path::update(option == "--register-shell")
                .map_err(|error_value| error("PATH_UPDATE_FAILED", error_value.to_string()))?;
            return Ok(true);
        }
    }
    if input.is_empty() || input[0] == "--help" || input[0] == "help" {
        println!("{HELP}");
        return Ok(true);
    }
    let schema: Value = serde_json::from_str(SCHEMA).expect("generated schema is valid");
    if input[0] == "--protocol-version" {
        println!("{}", schema["version"]);
        return Ok(true);
    }
    if input[0] == "schema" {
        let value = input
            .get(1)
            .map(|name| &schema["commands"][name])
            .unwrap_or(&schema);
        if value.is_null() || input.len() > 2 {
            return Err(error(
                "UNKNOWN_COMMAND",
                "Run vast-agent schema to list command names.",
            ));
        }
        print(value).map_err(|_| error("OUTPUT_ERROR", "Could not write the schema."))?;
        return Ok(true);
    }
    let args = parse(input, &schema)?;
    let (mut connection, handshake, pid) = match find_instance(args.instance) {
        Ok(instance) => instance,
        Err(_) if args.command == "doctor" => {
            print(&json!({"ok":true,"result":{
                "version":schema["version"],"available":false,
                "hint":"Open Vast and enable Settings → Labs → Agentic Use. Run vast-agent schema to view commands."
            }})).map_err(|_| error("OUTPUT_ERROR", "Could not write the discovery result."))?;
            return Ok(true);
        }
        Err(_) => {
            return Err(error(
                "VAST_UNAVAILABLE",
                "Open Vast and enable Settings → Labs → Agentic Use.",
            ));
        }
    };
    let mut request = json!({"version":schema["version"],"handshake":handshake,"command":args.command,"args":args.fields});
    if schema["commands"][&args.command]["scope"] != "public" {
        if let Ok(token) = env::var("VAST_AGENT_TOKEN") {
            request["token"] = json!(token);
        }
    }
    let bytes = serde_json::to_vec(&request)
        .map_err(|_| error("INVALID_ARGUMENT", "Could not encode the arguments."))?;
    if bytes.len() as u64 >= MAX_REQUEST {
        return Err(error("REQUEST_LIMIT", "The request exceeds 128 KiB."));
    }
    connection
        .write_all(&bytes)
        .and_then(|_| connection.write_all(b"\n"))
        .and_then(|_| connection.flush())
        .map_err(|_| error("DISCONNECTED", "Vast closed the connection."))?;
    let mut reader = BufReader::new(connection);
    loop {
        let mut line = Vec::new();
        let length = reader
            .by_ref()
            .take(MAX_RESPONSE)
            .read_until(b'\n', &mut line)
            .map_err(|_| error("DISCONNECTED", "Vast closed the connection."))?;
        if length == 0 || line.last() != Some(&b'\n') {
            return Err(error(
                "DISCONNECTED",
                "Vast ended the command without a complete response.",
            ));
        }
        let mut response: Value = serde_json::from_slice(&line)
            .map_err(|_| error("PROTOCOL_ERROR", "Vast returned invalid JSON."))?;
        if args.command == "doctor" && response["ok"] == true {
            response["result"]["instance"] = json!(pid);
            response["result"]["hint"] = json!(
                "Run vast-agent schema for arguments, then request access with session.start."
            );
        }
        print(&response).map_err(|_| error("OUTPUT_ERROR", "Could not write the result."))?;
        if response["event"].is_null() {
            return Ok(response["ok"] == true);
        }
    }
}

fn main() -> ExitCode {
    match run() {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::FAILURE,
        Err(problem) => {
            let _ = print(&problem);
            ExitCode::FAILURE
        }
    }
}
