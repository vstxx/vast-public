#![forbid(unsafe_code)]

mod zip;

use serde::{
    Deserialize, Serialize,
    de::{IgnoredAny, MapAccess, Visitor},
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fmt,
    fs::{File, OpenOptions, create_dir_all, symlink_metadata},
    io::{self, BufRead, BufReader, BufWriter, Cursor, Read, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use zip::{Archive, Buffers, CHUNK, MAX_ENTRIES, MAX_ENTRY, MAX_METADATA, Writer, invalid};

const PROFILE: &str = "data/vast-data.json";
const MANIFEST: &str = "manifest.json";
const README: &str = "README.md";
const PROTOCOL: u32 = 1;
const MAX_MESSAGE: u64 = 3 * MAX_METADATA;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
enum Request {
    Pack {
        root: PathBuf,
        archive: PathBuf,
        files: Vec<String>,
    },
    Extract {
        archive: PathBuf,
        staging: PathBuf,
    },
    List {
        archive: PathBuf,
    },
}

#[derive(Deserialize)]
struct PackMetadata {
    manifest: String,
    readme: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Checksum {
    sha256: String,
    size_bytes: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    included_file_count: usize,
    vast_data_included: bool,
    checksums: BTreeMap<String, Checksum>,
}

fn receive<T: serde::de::DeserializeOwned>(input: &mut impl BufRead) -> io::Result<T> {
    let mut line = Vec::new();
    input.take(MAX_MESSAGE + 1).read_until(b'\n', &mut line)?;
    if !line.ends_with(b"\n") || line.len() as u64 > MAX_MESSAGE {
        return Err(invalid("Vast backup request is missing or too large."));
    }
    serde_json::from_slice(&line).map_err(Into::into)
}

fn send(output: &mut impl Write, event: &Value) -> io::Result<()> {
    serde_json::to_writer(&mut *output, event)?;
    output.write_all(b"\n")?;
    output.flush()
}

struct Progress<'a, W> {
    output: &'a mut W,
    total: u64,
    processed: u64,
    last: Instant,
}

impl<'a, W: Write> Progress<'a, W> {
    fn new(output: &'a mut W, total: u64) -> Self {
        Self {
            output,
            total,
            processed: 0,
            last: Instant::now(),
        }
    }

    fn add(&mut self, bytes: u64) -> io::Result<()> {
        self.processed += bytes;
        if self.last.elapsed() >= Duration::from_millis(125) {
            self.report()?;
        }
        Ok(())
    }

    fn report(&mut self) -> io::Result<()> {
        self.last = Instant::now();
        send(
            self.output,
            &json!({ "type": "progress", "processedBytes": self.processed, "totalBytes": self.total }),
        )
    }
}

fn safe_name(name: &str) -> io::Result<String> {
    let normalized = name.replace('\\', "/");
    if normalized.len() > 4096 || normalized.split('/').count() > 128 {
        return Err(invalid(format!("Unsafe archive entry: {name}")));
    }
    for part in normalized.split('/') {
        // Cross-platform ZIP paths must not alias Windows device files, ADS, or folded names.
        let stem = part
            .split('.')
            .next()
            .unwrap_or_default()
            .trim_end_matches(' ')
            .to_ascii_uppercase();
        let device = matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        ) || stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|suffix| {
                matches!(
                    suffix,
                    "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            });
        if part.is_empty()
            || part.ends_with([' ', '.'])
            || device
            || part
                .chars()
                .any(|c| c.is_control() || matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        {
            return Err(invalid(format!("Unsafe archive entry: {name}")));
        }
    }
    Ok(normalized)
}

fn safe_names<'a>(names: impl Iterator<Item = &'a str>) -> io::Result<Vec<String>> {
    let paths: Vec<_> = names.map(safe_name).collect::<io::Result<_>>()?;
    let mut folded = HashSet::with_capacity(paths.len());
    for path in &paths {
        if !folded.insert(path.to_uppercase()) {
            return Err(invalid(format!(
                "Duplicate or empty Vast backup entry: {path}"
            )));
        }
    }
    for path in &folded {
        if path
            .match_indices('/')
            .any(|(index, _)| folded.contains(&path[..index]))
        {
            return Err(invalid(format!(
                "Conflicting Vast backup entry paths: {path}"
            )));
        }
    }
    Ok(paths)
}

fn pack(
    input: &mut impl BufRead,
    output: &mut impl Write,
    root: &Path,
    archive: &Path,
    files: Vec<String>,
) -> io::Result<()> {
    if files.len() > MAX_ENTRIES - 2 {
        return Err(invalid(
            "Vast profile contains too many files to create an importable backup.",
        ));
    }
    let names: Vec<_> = files.iter().map(|path| format!("data/{path}")).collect();
    let paths = safe_names(names.iter().map(String::as_str))?;
    let mut inventory = Vec::with_capacity(paths.len());
    let mut total = 0;
    for (relative, name) in files.into_iter().zip(paths) {
        let absolute = root.join(relative);
        let metadata = symlink_metadata(&absolute)?;
        if !metadata.file_type().is_file() || metadata.len() > MAX_ENTRY {
            return Err(invalid(format!("Invalid staged Vast backup file: {name}")));
        }
        total += metadata.len();
        inventory.push((name, absolute, metadata.len()));
    }
    if total > zip::MAX_EXPANDED {
        return Err(invalid(
            "Vast profile expands beyond the maximum importable backup size.",
        ));
    }
    let mut writer = Writer::new(archive)?;
    let mut checksums = BTreeMap::new();
    {
        let mut progress = Progress::new(output, total);
        progress.report()?;
        for (name, absolute, size) in inventory {
            let mut source = File::open(absolute)?;
            let sha256 =
                writer.add(name.clone(), &mut source, size, |bytes| progress.add(bytes))?;
            checksums.insert(
                name,
                Checksum {
                    sha256,
                    size_bytes: size,
                },
            );
        }
        progress.report()?;
    }
    send(
        output,
        &json!({ "type": "inventory", "checksums": checksums }),
    )?;
    let metadata: PackMetadata = receive(input)?;
    for (name, content) in [(MANIFEST, metadata.manifest), (README, metadata.readme)] {
        let size = content.len() as u64;
        if size > MAX_METADATA {
            return Err(invalid("Vast backup metadata is too large."));
        }
        writer.add(name.to_owned(), &mut Cursor::new(content), size, |_| Ok(()))?;
    }
    writer.finish()?;
    send(output, &json!({ "type": "complete" }))
}

fn manifest_from(value: &Value) -> io::Result<Manifest> {
    if value.get("product").and_then(Value::as_str) != Some("Vast") {
        return Err(invalid("Backup is not a Vast backup."));
    }
    if value.get("exportFormatVersion").and_then(Value::as_u64) != Some(1) {
        return Err(invalid("Unsupported Vast backup format."));
    }
    let string_array = |field: &Value| {
        field
            .as_array()
            .is_some_and(|values| values.iter().all(Value::is_string))
    };
    if !value.get("includedSections").is_some_and(string_array)
        || !value.get("warnings").is_none_or(string_array)
    {
        return Err(invalid("Backup manifest is incomplete."));
    }
    let manifest =
        Manifest::deserialize(value).map_err(|_| invalid("Backup manifest is incomplete."))?;
    if manifest.included_file_count != manifest.checksums.len() {
        return Err(invalid(
            "Backup manifest file count does not match its checksums.",
        ));
    }
    if !manifest.vast_data_included || !manifest.checksums.contains_key(PROFILE) {
        return Err(invalid(
            "Backup does not contain the required Vast data file.",
        ));
    }
    for (path, checksum) in &manifest.checksums {
        if !path.starts_with("data/") || path == "data/" {
            return Err(invalid(format!(
                "Backup manifest has an invalid checksum path: {path}"
            )));
        }
        if checksum.size_bytes > MAX_ENTRY
            || checksum.sha256.len() != 64
            || !checksum.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(invalid(format!(
                "Backup manifest has an invalid checksum: {path}"
            )));
        }
    }
    Ok(manifest)
}

fn retired(path: &str) -> bool {
    matches!(
        path.to_ascii_lowercase().as_str(),
        "data/license-cache.json" | "data/license-device.json" | "data/password-vault.json"
    )
}

fn validate_profile(path: &Path) -> io::Result<()> {
    struct ProfileObject;
    impl<'de> Visitor<'de> for ProfileObject {
        type Value = ();
        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str("a Vast profile object")
        }
        fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<(), M::Error> {
            while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
            Ok(())
        }
    }
    let reader = BufReader::with_capacity(CHUNK, File::open(path)?);
    let mut parser = serde_json::Deserializer::from_reader(reader);
    serde::Deserializer::deserialize_map(&mut parser, ProfileObject)
        .and_then(|()| parser.end())
        .map_err(|_| invalid("Imported Vast data is invalid."))
}

fn extract(output: &mut impl Write, path: &Path, staging: &Path) -> io::Result<()> {
    let mut archive = Archive::open(path)?;
    let paths = safe_names(archive.entries.iter().map(|entry| entry.name.as_str()))?;
    archive.verify_local_headers()?;
    let manifest_index = archive
        .entries
        .iter()
        .position(|entry| entry.name == MANIFEST)
        .ok_or_else(|| invalid("Vast backup manifest is missing."))?;
    if archive.entries[manifest_index].size as u64 > MAX_METADATA {
        return Err(invalid("Vast backup manifest is too large."));
    }
    let mut buffers = Buffers::new();
    let mut manifest_bytes = Vec::with_capacity(archive.entries[manifest_index].size as usize);
    archive.copy(
        manifest_index,
        &mut manifest_bytes,
        &mut buffers,
        |_| Ok(()),
    )?;
    let raw_manifest: Value = serde_json::from_slice(&manifest_bytes)?;
    let manifest = manifest_from(&raw_manifest)?;
    let by_name: HashMap<_, _> = archive
        .entries
        .iter()
        .map(|entry| (entry.name.as_str(), entry.size as u64))
        .collect();
    for name in by_name.keys() {
        if !matches!(*name, MANIFEST | README) && !manifest.checksums.contains_key(*name) {
            return Err(invalid(format!("Unexpected file in Vast backup: {name}")));
        }
    }
    for (path, checksum) in &manifest.checksums {
        match by_name.get(path.as_str()) {
            None => {
                return Err(invalid(format!(
                    "Vast backup is missing expected file: {path}"
                )));
            }
            Some(&size) if size != checksum.size_bytes => {
                return Err(invalid(format!("Vast backup size mismatch: {path}")));
            }
            _ => {}
        }
    }
    let total = archive.entries.iter().map(|entry| entry.size as u64).sum();
    let mut progress = Progress::new(output, total);
    progress.processed = manifest_bytes.len() as u64;
    progress.report()?;
    let mut written = Vec::new();
    for (index, path) in paths.into_iter().enumerate() {
        let skip = retired(&path);
        let skip = skip || native_profile_artifact(&path);
        let target = staging.join(&path);
        let mut file = if skip {
            None
        } else {
            create_dir_all(target.parent().unwrap())?;
            Some(
                OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&target)?,
            )
        };
        if index == manifest_index {
            file.as_mut().unwrap().write_all(&manifest_bytes)?;
        } else {
            let expected = manifest.checksums.get(&archive.entries[index].name);
            let mut sink = io::sink();
            let writer: &mut dyn Write = match file.as_mut() {
                Some(file) => file,
                None => &mut sink,
            };
            let sha256 = archive.copy(index, writer, &mut buffers, |bytes| progress.add(bytes))?;
            if expected.is_some_and(|checksum| !checksum.sha256.eq_ignore_ascii_case(&sha256)) {
                return Err(invalid(format!("Vast backup checksum mismatch: {path}")));
            }
        }
        if let Some(file) = file {
            if path == PROFILE {
                file.sync_all()?;
            }
            written.push(path);
        }
    }
    validate_profile(&staging.join(PROFILE))?;
    progress.report()?;
    send(
        output,
        &json!({ "type": "complete", "manifest": raw_manifest, "extractedFiles": written }),
    )
}

fn native_profile_artifact(path: &str) -> bool {
    path.strip_prefix("data/")
        .and_then(|relative| relative.split('/').next())
        .is_some_and(|name| {
            let name = name.to_ascii_lowercase();
            name == "profilestorage" || name.starts_with("profilestorage.invalid-")
        })
}

fn run(input: &mut impl BufRead, output: &mut impl Write) -> io::Result<()> {
    match receive(input)? {
        Request::Pack {
            root,
            archive,
            files,
        } => pack(input, output, &root, &archive, files),
        Request::Extract { archive, staging } => extract(output, &archive, &staging),
        Request::List { archive } => {
            let mut files: Vec<_> = Archive::open(&archive)?
                .entries
                .into_iter()
                .map(|entry| entry.name)
                .collect();
            files.sort_unstable();
            send(output, &json!({ "type": "complete", "files": files }))
        }
    }
}

fn main() -> std::process::ExitCode {
    if std::env::args().nth(1).as_deref() == Some("--protocol-version") {
        println!("{PROTOCOL}");
        return std::process::ExitCode::SUCCESS;
    }
    let mut input = io::stdin().lock();
    let mut output = BufWriter::new(io::stdout().lock());
    match run(&mut input, &mut output) {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            let _ = send(
                &mut output,
                &json!({ "type": "error", "message": error.to_string() }),
            );
            std::process::ExitCode::FAILURE
        }
    }
}
