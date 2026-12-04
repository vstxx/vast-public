//! Update-on-quit handoff from Electron (replaces `resources/apply-update.ps1`).
//!
//! Electron starts `vast-updater handoff …` and waits for `VAST_UPDATE_READY`
//! on stdout. That launcher starts a detached worker outside Electron's job,
//! and acknowledges only after the worker holds the install lock and has
//! validated the prepared update. The worker waits for Vast to exit, installs,
//! then reopens Vast for queued launches or an explicit restart.

use crate::{
    common::{Result, fail, info, init_log, read_text, warn, write_atomic},
    direct::{self, Outcome, Record},
    progress::Progress,
    win,
};
use serde_json::Value;
use std::{
    fs,
    io::Write,
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread::sleep,
    time::{Duration, Instant, SystemTime},
};

const DETACHED_PROCESS: u32 = 0x0000_0008;
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
const AFTER_UPDATE: &str = "--vast-after-update";

pub struct Options {
    pub record: PathBuf,
    pub launch: PathBuf,
    pub arguments: PathBuf,
    pub lock: PathBuf,
    pub parent: u32,
    pub restart: bool,
    pub worker: bool,
    pub ready_token: Option<String>,
}

fn suffixed(path: &Path, suffix: &str) -> PathBuf {
    let mut text = path.as_os_str().to_owned();
    text.push(suffix);
    PathBuf::from(text)
}

/// Same quoting as the PowerShell helper: always quoted, with backslashes
/// before quotes and at the end doubled (CommandLineToArgvW rules).
pub fn quote_argument(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for character in value.chars() {
        match character {
            '\\' => backslashes += 1,
            '"' => {
                out.extend(std::iter::repeat_n('\\', backslashes * 2 + 1));
                out.push('"');
                backslashes = 0;
            }
            other => {
                out.extend(std::iter::repeat_n('\\', backslashes));
                out.push(other);
                backslashes = 0;
            }
        }
    }
    out.extend(std::iter::repeat_n('\\', backslashes * 2));
    out.push('"');
    out
}

fn open_vast(launch: &Path, arguments: &[String], directory: &Path) -> Result<()> {
    let directory = if directory.is_dir() { directory.to_path_buf() } else { launch.parent().unwrap_or(Path::new(".")).to_path_buf() };
    let mut line: Vec<String> = arguments.iter().filter(|argument| *argument != AFTER_UPDATE).map(|argument| quote_argument(argument)).collect();
    line.push(AFTER_UPDATE.into());
    // An explicit SW_SHOWNORMAL: a hidden start state would carry over to
    // Electron's first window.
    win::allow_foreground();
    win::launch_normal(launch, &line.join(" "), &directory)?;
    Ok(())
}

fn string_array(value: &Value) -> Vec<String> {
    match value {
        Value::Array(items) => items.iter().map(|item| match item {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        }).collect(),
        Value::String(text) => vec![text.clone()],
        _ => Vec::new(),
    }
}

/// Launcher: start the worker and report readiness to Electron.
pub fn handshake(options: &Options) -> i32 {
    let ready = suffixed(&options.arguments, ".ready");
    let token = new_token();
    let _ = fs::remove_file(&ready);
    let exe = match std::env::current_exe() {
        Ok(exe) => exe,
        Err(_) => return 1,
    };
    let mut command = Command::new(exe);
    command
        .arg("handoff")
        .arg("--record").arg(&options.record)
        .arg("--launch").arg(&options.launch)
        .arg("--arguments").arg(&options.arguments)
        .arg("--lock").arg(&options.lock)
        .arg("--parent").arg(options.parent.to_string())
        .arg("--worker")
        .arg("--ready-token").arg(&token)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if options.restart {
        command.arg("--restart");
        // Vast (the foreground app, after the user's click) started this
        // process, so it may let the relaunched window come to the front.
        win::allow_foreground();
    }
    if let Some(directory) = options.lock.parent() {
        command.current_dir(directory);
    }
    // Leave Electron's job so closing Vast cannot tear the worker down.
    let child = command
        .creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB)
        .spawn()
        .or_else(|_| command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP).spawn());
    let Ok(mut child) = child else { return 1 };
    let deadline = Instant::now() + Duration::from_secs(8);
    while Instant::now() < deadline {
        if fs::read_to_string(&ready).is_ok_and(|text| text == token) {
            let _ = fs::remove_file(&ready);
            let mut stdout = std::io::stdout();
            let _ = stdout.write_all(b"VAST_UPDATE_READY\r\n");
            let _ = stdout.flush();
            return 0;
        }
        if matches!(child.try_wait(), Ok(Some(_))) {
            return 1;
        }
        sleep(Duration::from_millis(20));
    }
    1
}

/// 32 lower-case hex digits, unique per handoff (the PowerShell helper used a GUID).
fn new_token() -> String {
    use std::hash::{BuildHasher, RandomState};
    let state = RandomState::new();
    let nanos = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    let a = state.hash_one((nanos, std::process::id(), 1u8));
    let b = state.hash_one((nanos, std::process::id(), 2u8));
    format!("{a:016x}{b:016x}")
}

/// Exclusive access to the executable, retried briefly for virus scanners.
fn busy(executable: &Path) -> bool {
    for attempt in 0..5 {
        if !win::file_busy(executable, 0, false) {
            return false;
        }
        if attempt < 4 {
            sleep(Duration::from_millis(200));
        }
    }
    true
}

fn save_record(path: &Path, record: &Value) -> Result<()> {
    write_atomic(path, &serde_json::to_vec(record)?)?;
    Ok(())
}

fn set_attempts(path: &Path, record: &mut Value, attempts: i64) -> Result<()> {
    record["attempts"] = Value::from(attempts);
    save_record(path, record)
}

fn write_marker(path: &Path, text: &str) {
    if let Err(error) = fs::write(path, text) {
        warn(format!("Could not write '{}': {error}", path.display()));
    }
}

/// Worker: install after Vast exits, then reopen it when asked.
pub fn worker(options: &Options) -> i32 {
    let directory = options.lock.parent().map(Path::to_path_buf).unwrap_or_default();
    let _ = rotate_log(&directory.join("update.log"));
    let _ = init_log(&directory.join("update.log"));
    let mut launch_arguments = Vec::new();
    let mut accepted = false;
    let mut parent_closed = false;
    let error_path = suffixed(&options.record, ".error");
    let deferred_path = suffixed(&options.record, ".deferred");
    let mut progress: Option<Progress> = None;

    let lock = win::open_exclusive(&options.lock, true);
    let result = (|| -> Result<()> {
        let _lock = lock.as_ref().map_err(|error| fail(format!("Could not lock the installation: {error}")))?;
        launch_arguments = string_array(&serde_json::from_str(&read_text(&options.arguments)?)?);
        let mut value: Value = serde_json::from_str(&read_text(&options.record)?)?;
        let record: Record = serde_json::from_value(value.clone())?;
        if record.executable.as_os_str() != options.launch.as_os_str() || record.attempts >= 3 {
            return Err(fail("Invalid or exhausted update handoff."));
        }
        accepted = true;
        if options.worker {
            let token = options.ready_token.as_deref().unwrap_or_default();
            if token.len() != 32 || !token.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
                return Err(fail("Invalid worker readiness token."));
            }
            write_atomic(&suffixed(&options.arguments, ".ready"), token.as_bytes())?;
        }
        let waiting = Instant::now();
        if options.parent != 0 && win::wait_for_process(options.parent, Duration::from_secs(30)) == win::Wait::TimedOut {
            return Err(fail("Vast did not finish closing."));
        }
        if waiting.elapsed() >= Duration::from_secs(1) {
            info(format!("Waited {:.1} s for Vast to close.", waiting.elapsed().as_secs_f64()));
        }
        parent_closed = true;
        let _ = fs::remove_file(&options.arguments);
        progress = Some(Progress::start(options.restart, directory.clone(), launch_icon(&options.launch)));

        // Electron's child processes can outlive the main process briefly and
        // keep Vast.exe mapped; wait for them like resources/installer.nsh.
        let install = options.launch.parent().unwrap_or(Path::new("."));
        let mut outcome = if !direct::wait_until_idle(install, Duration::from_secs(30)) {
            Outcome::Deferred("Vast is still running from this installation.".into())
        // A shared reader can allow verification but still block replacement.
        } else if busy(&options.launch) {
            Outcome::Deferred("Another program is using Vast.exe.".into())
        } else {
            set_attempts(&options.record, &mut value, record.attempts + 1)?;
            match direct::install(&record)? {
                Outcome::Deferred(reason) => {
                    set_attempts(&options.record, &mut value, record.attempts)?;
                    Outcome::Deferred(reason)
                }
                installed => installed,
            }
        };
        let _ = fs::remove_file(&error_path);
        let _ = fs::remove_file(&deferred_path);
        if let Outcome::Deferred(reason) = &mut outcome {
            info(format!("Update deferred: {reason}"));
            write_marker(&deferred_path, reason);
        }
        Ok(())
    })();
    if let Err(error) = &result {
        warn(format!("Update failed: {error}"));
        if lock.is_ok() {
            let _ = fs::remove_file(&deferred_path);
            write_marker(&error_path, &error.to_string());
        }
    }
    drop(lock);
    if let Some(progress) = progress.take() {
        progress.finish();
    }
    if !accepted || !parent_closed {
        return 1;
    }

    // Electron may reclaim a queued launch once the lock is free. Only the
    // process that deletes the request may open it.
    let mut opened = false;
    for request in queued_launches(&directory) {
        let parsed = read_text(&request).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok());
        let Some(parsed) = parsed else { continue };
        if fs::remove_file(&request).is_err() {
            continue;
        }
        let cwd = parsed.get("cwd").and_then(Value::as_str).map(PathBuf::from).unwrap_or_default();
        match open_vast(&options.launch, &string_array(parsed.get("args").unwrap_or(&Value::Null)), &cwd) {
            Ok(()) => opened = true,
            Err(error) => warn(format!("Could not replay a queued Vast launch: {error}")),
        }
    }
    if options.restart && !opened {
        let directory = options.launch.parent().unwrap_or(Path::new(".")).to_path_buf();
        if let Err(error) = open_vast(&options.launch, &launch_arguments, &directory) {
            warn(format!("Could not reopen Vast: {error}"));
        }
    }
    0
}

pub fn queued_launches(directory: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(directory) else { return Vec::new() };
    let mut found: Vec<(SystemTime, PathBuf)> = entries
        .flatten()
        .filter(|entry| {
            let name = entry.file_name().to_string_lossy().to_lowercase();
            name.starts_with("launch-") && name.ends_with(".json") && entry.file_type().is_ok_and(|kind| kind.is_file())
        })
        .map(|entry| (entry.metadata().and_then(|m| m.created()).unwrap_or(SystemTime::UNIX_EPOCH), entry.path()))
        .collect();
    found.sort();
    found.into_iter().map(|(_, path)| path).collect()
}

fn launch_icon(launch: &Path) -> Option<PathBuf> {
    launch.is_file().then(|| launch.to_path_buf())
}

fn rotate_log(path: &Path) -> std::io::Result<()> {
    if fs::metadata(path)?.len() > 1024 * 1024 {
        fs::rename(path, path.with_extension("old.log"))?;
    }
    Ok(())
}

/// Background preparation, started by Vast after a download and at startup.
pub fn prepare(record_path: &Path, install: &Path, log: Option<&Path>) -> i32 {
    if let Some(log) = log {
        let _ = rotate_log(log);
        let _ = init_log(log);
    }
    let outcome = direct::read_record(record_path).and_then(|record| direct::prepare(&record, install));
    match outcome {
        Ok(()) => 0,
        Err(error) => {
            warn(format!("Could not prepare the update in the background: {error}"));
            1
        }
    }
}


#[cfg(test)]
mod tests {
    use super::quote_argument;

    #[test]
    fn quoting_matches_the_powershell_helper() {
        assert_eq!(quote_argument("https://example.test/a?x=1&y=2"), "\"https://example.test/a?x=1&y=2\"");
        assert_eq!(quote_argument("--profile=path with spaces"), "\"--profile=path with spaces\"");
        assert_eq!(quote_argument("a\"b"), "\"a\\\"b\"");
        assert_eq!(quote_argument("C:\\dir\\"), "\"C:\\dir\\\\\"");
        assert_eq!(quote_argument("a\\\\\"b"), "\"a\\\\\\\\\\\"b\"");
        assert_eq!(quote_argument(""), "\"\"");
    }
}
