//! The standalone in-place updater (port of `resources/updater/VastUpdater.ps1`).
//!
//! Same flow, checks, log lines and console messages as the PowerShell
//! updater. Differences are performance only: caches are never copied into
//! the pre-update backup (they are rebuilt by Chromium), copies run in
//! parallel, unchanged runtime files are detected by size before content, and
//! replaced runtime files move into the rollback folder instead of being copied.

use crate::{
    common::{Result, compare_versions, expand_env, fail, info, init_log, log, log_path, path_key, read_text, resolve_existing, select_application_version, warn, write_atomic},
    time::utc_now,
    win::{self, Hive, RegValue},
};
use rayon::prelude::*;
use serde::Serialize;
use serde_json::Value;
use std::{
    cmp::Ordering,
    collections::HashSet,
    fs,
    io::{self, Read},
    os::windows::{fs::MetadataExt, process::CommandExt},
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
    time::Duration,
};

const DEFAULT_CRITICAL: &[&str] = &[
    "vast-data.json", "ProfileStorage", "vast-network-devices.json", "Local State", "Preferences", "Network", "Cookies",
    "Cookies-journal", "Partitions", "Extensions", "IndexedDB", "Local Storage", "Session Storage", "Service Worker",
    "WebStorage", "SharedStorage", "Shared Dictionary", "DIPS", "Trust Tokens", "QuotaManager", "File System", "databases",
    "Platform Notifications", "profiles", "Profiles", "settings", "settings.json", "bookmarks", "Bookmarks", "sessions",
    "Sessions", "notes", "Notes", "workspaces", "Workspaces", "workspace", "Workspace",
];
/// Chromium rebuilds these; backing them up only costs time and disk.
const VOLATILE_DIRECTORIES: &[&str] = &[
    "Cache", "cache", "CacheStorage", "Code Cache", "DawnCache", "GPUCache", "GrShaderCache", "Media Cache", "ScriptCache",
    "ShaderCache", "blob_storage", "Crashpad", "Logs", "logs",
];
const RUNTIME_EXCLUDED_SEGMENTS: &[&str] = &[
    ".vast-update", "Backups", "Cache", "cache", "Code Cache", "GPUCache", "Local Vault", "Notes", "notes", "Passwords",
    "passwords", "Profiles", "profiles", "Sessions", "sessions", "User Data", "Vault", "vault", "Workspaces", "workspaces",
];
const MIGRATION_ITEMS: &[&str] = &[
    "vast-data.json", "ProfileStorage", "vast-network-devices.json", "Local State", "Preferences", "Network", "Cookies",
    "Cookies-journal", "Partitions", "IndexedDB", "Local Storage", "Session Storage", "Service Worker", "WebStorage",
    "SharedStorage", "Shared Dictionary", "DIPS", "Trust Tokens", "QuotaManager", "File System", "databases",
    "Platform Notifications",
];
const COMMON_INSTALL_PATHS: &[&str] = &[
    "%LOCALAPPDATA%\\Programs\\Vast",
    "%LOCALAPPDATA%\\Programs\\Vast Browser",
    "%LOCALAPPDATA%\\Programs\\vast-browser",
    "%ProgramFiles%\\Vast",
    "%ProgramFiles%\\Vast Browser",
    "%ProgramFiles(x86)%\\Vast",
    "%ProgramFiles(x86)%\\Vast Browser",
];
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;

pub fn uninstall_roots() -> Vec<(Hive, String)> {
    vec![
        (Hive::CurrentUser, "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall".into()),
        (Hive::LocalMachine, "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall".into()),
        (Hive::LocalMachine, "Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall".into()),
    ]
}

#[derive(Default)]
pub struct Options {
    pub install_path: String,
    pub payload_path: String,
    pub user_data_root: String,
    pub backup_root: String,
    pub config_path: String,
    pub log_path: String,
    pub target_version: String,
    pub target_channel: String,
    pub force_close: bool,
    pub non_interactive: bool,
    pub dry_run: bool,
    pub result_path: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "PascalCase")]
pub struct Outcome {
    pub status: String,
    pub install_path: String,
    pub installed_version: String,
    pub target_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transaction_root: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changed_files: Option<usize>,
    pub log_path: String,
}

// ---------------------------------------------------------------- configuration

pub struct Config(Value);

impl Config {
    pub fn empty() -> Self {
        Self(Value::Object(Default::default()))
    }

    fn string(&self, name: &str) -> Option<String> {
        match self.0.get(name)? {
            Value::String(text) => Some(text.clone()),
            Value::Null => None,
            other => Some(other.to_string()),
        }
    }

    fn strings(&self, name: &str) -> Option<Vec<String>> {
        match self.0.get(name)? {
            Value::Array(items) => Some(items.iter().map(|item| item.as_str().map(str::to_owned).unwrap_or_else(|| item.to_string())).collect()),
            Value::String(text) => Some(vec![text.clone()]),
            Value::Null => Some(Vec::new()),
            other => Some(vec![other.to_string()]),
        }
    }

    fn critical_items(&self) -> Vec<String> {
        self.strings("criticalUserDataItems").unwrap_or_else(|| DEFAULT_CRITICAL.iter().map(|item| item.to_string()).collect())
    }

    fn optional_items(&self) -> Vec<String> {
        let critical = self.critical_items();
        // Default: nothing beyond the critical items. Older configs listed
        // caches here; those are skipped as volatile when backing up.
        self.strings("optionalUserDataItems").unwrap_or_default().into_iter().filter(|item| !critical.contains(item)).collect()
    }
}

fn read_json(path: &Path) -> Option<Value> {
    let text = read_text(path).ok()?;
    match serde_json::from_str(&text) {
        Ok(value) => Some(value),
        Err(error) => {
            warn(format!("Could not parse JSON file '{}': {error}", path.display()));
            None
        }
    }
}

fn read_config(path: &Path) -> Result<Config> {
    if !path.exists() {
        return Ok(Config::empty());
    }
    read_json(path).map(Config).ok_or_else(|| fail(format!("Updater configuration is unreadable: {}", path.display())))
}

fn exe_directory() -> PathBuf {
    std::env::current_exe().ok().and_then(|exe| exe.parent().map(Path::to_path_buf)).unwrap_or_else(|| PathBuf::from("."))
}

// ---------------------------------------------------------------- versions

fn version_from_json(path: &Path) -> String {
    match read_json(path).as_ref().and_then(|json| json.get("version")) {
        Some(Value::String(version)) => version.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

pub fn installed_version(install: &Path) -> String {
    for relative in ["version.json", "resources\\version.json", "resources\\app\\package.json", "package.json"] {
        let file = install.join(relative);
        if file.is_file() {
            let version = version_from_json(&file);
            if !version.trim().is_empty() {
                return version;
            }
        }
    }
    let registry = registry_install_version(install);
    if !registry.is_empty() {
        return registry;
    }
    let exe = install.join("Vast.exe");
    if exe.is_file()
        && let Some(version) = select_application_version(win::file_version_strings(&exe).iter().map(String::as_str))
    {
        return version;
    }
    "0.0.0".into()
}

fn compare(left: &str, right: &str) -> Result<Ordering> {
    compare_versions(left, right)
}

// ---------------------------------------------------------------- registry

struct Entry {
    hive: Hive,
    path: String,
    name: String,
}

impl Entry {
    fn get(&self, value: &str) -> String {
        win::registry_string(self.hive, &self.path, value)
    }
}

fn entries(roots: &[(Hive, String)]) -> Vec<Entry> {
    let mut found = Vec::new();
    for (hive, root) in roots {
        match win::registry_subkeys(*hive, root) {
            Ok(keys) => found.extend(keys.into_iter().map(|name| Entry { hive: *hive, path: format!("{root}\\{name}"), name })),
            Err(error) => warn(format!("Registry install detection failed for '{root}': {error}")),
        }
    }
    found
}

/// `^Vast(\sBrowser)?(\s+\d+\.\d+\.\d+)?$`, case-insensitive like PowerShell `-match`.
fn vast_display_name(name: &str) -> bool {
    let lower = name.to_lowercase();
    let Some(mut rest) = lower.strip_prefix("vast") else { return false };
    if let Some(after) = rest.strip_prefix(" browser").or_else(|| rest.strip_prefix("\tbrowser")) {
        rest = after;
    }
    if rest.is_empty() {
        return true;
    }
    let trimmed = rest.trim_start();
    if trimmed.len() == rest.len() {
        return false;
    }
    let parts: Vec<&str> = trimmed.split('.').collect();
    parts.len() == 3 && parts.iter().all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
}

fn looks_like_vast(entry: &Entry) -> bool {
    let contains = |value: &str, needle: &str| value.to_lowercase().contains(needle);
    let icon = entry.get("DisplayIcon");
    vast_display_name(&entry.get("DisplayName"))
        || entry.get("Publisher").eq_ignore_ascii_case("vast")
        || contains(&entry.name, "vast")
        || contains(&icon, "vast-browser")
        || contains(&icon, "vast.exe")
        || contains(&entry.get("UninstallString"), "vast")
}

/// `ConvertTo-VastRegistryInstallRoot`: the folder of the `.exe` a registry
/// value names (`"C:\x\Vast.exe",0`, `C:\x\Uninstall.exe /S`), or the value.
pub fn registry_install_root(value: &str) -> String {
    let text = expand_env(value.trim());
    if text.is_empty() {
        return String::new();
    }
    let lower = text.to_lowercase();
    let start = usize::from(text.starts_with('"'));
    let mut search = start;
    while let Some(found) = lower[search..].find(".exe") {
        let end = search + found + 4;
        let path = &text[start..end];
        let tail = text[end..].strip_prefix('"').unwrap_or(&text[end..]);
        if !path.contains('"') && (tail.is_empty() || tail.starts_with(',') || tail.starts_with(char::is_whitespace)) {
            return Path::new(path).parent().map(|parent| parent.to_string_lossy().into_owned()).unwrap_or_default();
        }
        search = end;
    }
    text.trim_matches('"').to_string()
}

fn entry_matches(entry: &Entry, install_key: &str) -> bool {
    ["InstallLocation", "DisplayIcon", "UninstallString"].iter().any(|value| {
        let root = registry_install_root(&entry.get(value));
        !root.trim().is_empty() && Path::new(&root).is_dir() && resolve_existing(Path::new(&root)).is_ok_and(|resolved| path_key(&resolved) == install_key)
    })
}

fn registry_install_paths() -> Vec<String> {
    let mut paths = Vec::new();
    for entry in entries(&uninstall_roots()).iter().filter(|entry| looks_like_vast(entry)) {
        let location = entry.get("InstallLocation");
        if !location.is_empty() {
            paths.push(location);
            continue;
        }
        for value in [entry.get("DisplayIcon"), entry.get("UninstallString")] {
            if !value.is_empty() {
                if value.to_lowercase().contains(".exe") {
                    paths.push(registry_install_root(&value));
                }
                break;
            }
        }
    }
    paths
}

fn registry_install_version(install: &Path) -> String {
    let Ok(resolved) = resolve_existing(install) else { return String::new() };
    let key = path_key(&resolved);
    for entry in entries(&uninstall_roots()).iter().filter(|entry| looks_like_vast(entry)) {
        if entry_matches(entry, &key)
            && let Some(version) = select_application_version([entry.get("DisplayVersion").as_str()])
        {
            return version;
        }
    }
    String::new()
}

/// `Update-VastRegistryMetadata`: every uninstall entry pointing at the
/// installation gets the target version, location and publisher.
pub fn update_registry_metadata(install: &Path, version: &str, roots: &[(Hive, String)]) -> usize {
    let Ok(resolved) = resolve_existing(install) else { return 0 };
    let key = path_key(&resolved);
    let mut updated = 0;
    for entry in entries(roots).iter().filter(|entry| entry_matches(entry, &key)) {
        let result = (|| -> io::Result<()> {
            win::set_registry_value(entry.hive, &entry.path, "DisplayName", &RegValue::String(format!("Vast {version}")))?;
            win::set_registry_value(entry.hive, &entry.path, "DisplayVersion", &RegValue::String(version.into()))?;
            win::set_registry_value(entry.hive, &entry.path, "InstallLocation", &RegValue::String(install.to_string_lossy().into_owned()))?;
            win::set_registry_value(entry.hive, &entry.path, "Publisher", &RegValue::String("Vast".into()))
        })();
        match result {
            Ok(()) => updated += 1,
            Err(error) => warn(format!("Registry metadata update failed for '{}': {error}", entry.path)),
        }
    }
    if updated > 0 {
        info(format!("Updated {updated} registry uninstall entr{} to Vast {version}.", if updated == 1 { "y" } else { "ies" }));
    } else {
        warn(format!("No matching registry uninstall entry found for '{}'.", install.display()));
    }
    updated
}

// ---------------------------------------------------------------- paths

fn is_install(path: &Path) -> bool {
    path.join("Vast.exe").is_file() && path.join("resources").is_dir()
}

fn dedupe(paths: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    paths
        .into_iter()
        .map(|path| expand_env(&path))
        .filter(|path| !path.trim().is_empty())
        .filter(|path| seen.insert(path.trim_end_matches('\\').to_lowercase()))
        .collect()
}

fn resolve_install(requested: &str, config: &Config) -> Result<PathBuf> {
    if !requested.trim().is_empty() {
        let expanded = PathBuf::from(expand_env(requested));
        if !is_install(&expanded) {
            return Err(fail(format!("The supplied install path is not a valid Vast installation: {}", expanded.display())));
        }
        return Ok(resolve_existing(&expanded)?);
    }
    let mut candidates = Vec::new();
    if let Ok(directory) = std::env::var("VAST_INSTALL_DIR")
        && !directory.is_empty()
    {
        candidates.push(directory);
    }
    candidates.extend(config.strings("installPaths").unwrap_or_default());
    candidates.extend(registry_install_paths());
    candidates.extend(COMMON_INSTALL_PATHS.iter().map(|path| path.to_string()));
    for candidate in dedupe(candidates) {
        if is_install(Path::new(&candidate)) {
            return Ok(resolve_existing(Path::new(&candidate))?);
        }
    }
    Err(fail("Could not detect an existing Vast installation. Re-run with -InstallPath \"C:\\Path\\To\\Vast\"."))
}

fn resolve_payload(requested: &str, config: &Config, config_path: &Path, target: &str) -> Result<PathBuf> {
    let mut path = requested.to_string();
    if path.trim().is_empty() {
        path = config.string("payloadPath").unwrap_or_default();
    }
    if path.trim().is_empty() {
        path = exe_directory().parent().unwrap_or(Path::new(".")).join(format!("Vast-{target}\\win-unpacked")).to_string_lossy().into_owned();
    }
    let mut resolved = PathBuf::from(expand_env(&path));
    if !resolved.is_absolute() {
        let base = if config_path.exists() {
            resolve_existing(config_path)?.parent().map(Path::to_path_buf).unwrap_or_else(exe_directory)
        } else {
            exe_directory()
        };
        resolved = base.join(resolved);
    }
    if !resolved.is_dir() {
        return Err(fail(format!("Updater payload is missing: {}", resolved.display())));
    }
    Ok(resolve_existing(&resolved)?)
}

pub fn check_payload(payload: &Path, expected: &str) -> Result<()> {
    for relative in ["Vast.exe", "resources\\app.asar"] {
        if !payload.join(relative).is_file() {
            return Err(fail(format!("Updater payload is incomplete. Missing required file: {relative}")));
        }
    }
    let version = installed_version(payload);
    if version != "0.0.0" && compare(&version, expected)? != Ordering::Equal {
        return Err(fail(format!("Updater payload version '{version}' does not match target version '{expected}'.")));
    }
    Ok(())
}

fn is_user_data(relative: &Path) -> bool {
    relative.components().any(|part| {
        let segment = part.as_os_str().to_string_lossy();
        RUNTIME_EXCLUDED_SEGMENTS.iter().any(|excluded| excluded.eq_ignore_ascii_case(&segment))
    })
}

/// Every payload file except user-data-shaped paths, relative.
fn runtime_files(payload: &Path) -> Result<Vec<PathBuf>> {
    let mut files = Vec::new();
    let mut pending = vec![PathBuf::new()];
    while let Some(relative) = pending.pop() {
        let mut entries: Vec<_> = fs::read_dir(payload.join(&relative))?.collect::<io::Result<_>>()?;
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let name = relative.join(entry.file_name());
            if entry.file_type()?.is_dir() {
                pending.push(name);
            } else if !is_user_data(&name) {
                files.push(name);
            }
        }
    }
    files.sort();
    Ok(files)
}

/// Byte-for-byte equality, cheapest checks first.
fn same_file(left: &Path, right: &Path) -> io::Result<bool> {
    let (Ok(a), Ok(b)) = (fs::metadata(left), fs::metadata(right)) else { return Ok(false) };
    if !a.is_file() || !b.is_file() || a.len() != b.len() {
        return Ok(false);
    }
    let (mut a, mut b) = (fs::File::open(left)?, fs::File::open(right)?);
    let (mut x, mut y) = (vec![0u8; 1 << 20], vec![0u8; 1 << 20]);
    loop {
        let read = a.read(&mut x)?;
        if read == 0 {
            return Ok(true);
        }
        b.read_exact(&mut y[..read])?;
        if x[..read] != y[..read] {
            return Ok(false);
        }
    }
}

fn changed_runtime_files(install: &Path, payload: &Path) -> Result<Vec<PathBuf>> {
    let files = runtime_files(payload)?;
    let checks: Vec<io::Result<Option<PathBuf>>> = files
        .par_iter()
        .map(|relative| Ok((!same_file(&payload.join(relative), &install.join(relative))?).then(|| relative.clone())))
        .collect();
    checks.into_iter().filter_map(|check| check.transpose()).collect::<io::Result<Vec<_>>>().map_err(Into::into)
}

fn check_write_permission(install: &Path) -> Result<()> {
    let probe = install.join(".vast-write-test");
    fs::write(&probe, b"write-test")
        .and_then(|_| fs::remove_file(&probe))
        .map_err(|error| fail(format!("Updater does not have permission to modify '{}'. Start it as an administrator or choose a writable install path. {error}", install.display())))
}

// ---------------------------------------------------------------- processes

fn running_processes(install: &Path, config: &Config) -> Vec<u32> {
    let names: Vec<String> = config.strings("processNames").unwrap_or_else(|| vec!["Vast".into()]);
    let prefix = path_key(install) + "\\";
    let own = std::process::id();
    win::processes()
        .unwrap_or_default()
        .into_iter()
        .filter(|process| process.pid != own)
        .filter(|process| {
            let stem = process.name.strip_suffix(".exe").or_else(|| process.name.strip_suffix(".EXE")).unwrap_or(&process.name);
            names.iter().any(|name| name.eq_ignore_ascii_case(stem))
        })
        // A process whose path cannot be read is treated as this installation's.
        .filter(|process| win::process_image(process.pid).is_none_or(|image| path_key(&image).starts_with(&prefix)))
        .map(|process| process.pid)
        .collect()
}

fn stop_if_requested(install: &Path, config: &Config, force: bool) -> Result<()> {
    let processes = running_processes(install, config);
    if processes.is_empty() {
        return Ok(());
    }
    let ids = processes.iter().map(u32::to_string).collect::<Vec<_>>().join(", ");
    if !force {
        return Err(fail(format!("Vast is currently running (process id(s): {ids}). Close Vast and run the updater again, or pass -ForceClose.")));
    }
    warn(format!("Closing running Vast process id(s): {ids}"));
    for pid in processes {
        let closed = win::close_main_windows(pid) && win::wait_for_process(pid, Duration::from_secs(10)) == win::Wait::Exited;
        if closed {
            continue;
        }
        if let Err(error) = win::terminate_process(pid) {
            if win::wait_for_process(pid, Duration::ZERO) == win::Wait::Exited {
                info(format!("Vast process {pid} exited while the updater was closing it."));
                continue;
            }
            return Err(fail(format!("Could not close Vast process {pid}: {error}")));
        }
        win::wait_for_process(pid, Duration::from_secs(10));
    }
    Ok(())
}

fn check_locked_targets(install: &Path, payload: &Path) -> Result<()> {
    for relative in runtime_files(payload)? {
        let target = install.join(&relative);
        if !target.is_file() {
            continue;
        }
        if let Err(error) = win::open_exclusive(&target, false) {
            return Err(fail(format!("Cannot update locked or protected file '{}'. Close Vast and any scanners using the file, then retry. {error}", target.display())));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- user data

fn configured_data_root(appdata: Option<&Path>) -> String {
    let Some(appdata) = appdata else { return String::new() };
    let file = appdata.join("Vast\\data-root.json");
    if !file.is_file() {
        return String::new();
    }
    match read_json(&file).as_ref().and_then(|json| json.get("customDataRoot")).and_then(Value::as_str) {
        Some(root) => expand_env(root),
        None => String::new(),
    }
}

pub fn user_data_roots(requested: &str, config: &Config, appdata: Option<&Path>) -> Vec<String> {
    let mut roots = Vec::new();
    if !requested.trim().is_empty() {
        roots.push(requested.to_string());
    } else {
        let configured = configured_data_root(appdata);
        if !configured.trim().is_empty() {
            roots.push(configured);
        }
        match config.strings("userDataPaths") {
            Some(paths) => roots.extend(paths),
            None => roots.extend(["%APPDATA%\\Vast", "%APPDATA%\\vast-browser", "%LOCALAPPDATA%\\Vast", "%LOCALAPPDATA%\\vast-browser"].map(String::from)),
        }
    }
    dedupe(roots)
}

fn is_volatile(name: &str) -> bool {
    VOLATILE_DIRECTORIES.contains(&name)
}

fn is_reparse_point(metadata: &fs::Metadata) -> bool {
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

/// Plans and performs a recursive copy. Caches and links are skipped; files
/// that disappear while copying are skipped with a warning (the profile may be
/// in use by other tools), any other failure is returned.
pub fn copy_item(source: &Path, destination: &Path) -> Result<usize> {
    let metadata = fs::metadata(source)?;
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent)?;
    }
    if !metadata.is_dir() {
        fs::copy(source, destination)?;
        return Ok(1);
    }
    let mut directories = vec![destination.to_path_buf()];
    let mut files = Vec::new();
    let mut pending = vec![(source.to_path_buf(), destination.to_path_buf(), true)];
    while let Some((from, to, root)) = pending.pop() {
        let entries = match fs::read_dir(&from) {
            Ok(entries) => entries,
            Err(_) if !from.is_dir() => {
                if root {
                    return Err(fail(format!("Critical backup directory disappeared before it could be copied: {}", from.display())));
                }
                warn(format!("Backup directory disappeared during copy, skipping: {}", from.display()));
                continue;
            }
            Err(error) => return Err(error.into()),
        };
        for entry in entries {
            let entry = entry?;
            let path = entry.path();
            let Ok(metadata) = fs::symlink_metadata(&path) else {
                warn(format!("Backup item disappeared during enumeration, skipping: {}", path.display()));
                continue;
            };
            let name = entry.file_name();
            let target = to.join(&name);
            if metadata.is_dir() || (is_reparse_point(&metadata) && path.is_dir()) {
                if is_volatile(&name.to_string_lossy()) {
                    info(format!("Skipping recoverable Chromium cache during user data backup: {}", path.display()));
                } else if is_reparse_point(&metadata) {
                    warn(format!("Skipping reparse point during user data backup: {}", path.display()));
                } else {
                    directories.push(target.clone());
                    pending.push((path, target, false));
                }
            } else {
                files.push((path, target));
            }
        }
    }
    for directory in &directories {
        fs::create_dir_all(directory)?;
    }
    let failures = Mutex::new(Vec::new());
    files.par_iter().for_each(|(from, to)| {
        if let Err(error) = fs::copy(from, to) {
            if !from.exists() {
                warn(format!("Recoverable file disappeared during user data backup, skipping: {}", from.display()));
            } else {
                failures.lock().unwrap().push(format!("{}: {error}", from.display()));
            }
        }
    });
    let failures = failures.into_inner().unwrap();
    if let Some(first) = failures.first() {
        return Err(fail(first.clone()));
    }
    Ok(files.len())
}

fn json_array_count(json: &Value, name: &str) -> usize {
    match json.get(name) {
        Some(Value::Array(items)) => items.len(),
        Some(Value::Null) | None => 0,
        Some(_) => 1,
    }
}

fn looks_empty(path: &Path) -> bool {
    if !path.is_file() {
        return true;
    }
    if path.file_name().is_some_and(|name| name == "vast-data.json") {
        let Some(json) = read_json(path) else { return false };
        return ["bookmarks", "history", "downloads", "sessionSnapshots"].iter().all(|name| json_array_count(&json, name) == 0) && json_array_count(&json, "tabs") <= 2;
    }
    fs::metadata(path).is_ok_and(|metadata| metadata.len() == 0)
}

fn directory_has_content(path: &Path) -> bool {
    fs::read_dir(path).is_ok_and(|mut entries| entries.next().is_some())
}

/// `Sync-VastLegacyUserData`: fills an empty canonical profile from legacy roots.
pub fn sync_legacy_user_data(roots: &[String], config: &Config, version: &str) -> Result<Vec<String>> {
    if roots.len() < 2 {
        return Ok(Vec::new());
    }
    let critical = config.critical_items();
    let items: Vec<&str> = MIGRATION_ITEMS.iter().copied().filter(|item| critical.iter().any(|c| c == item)).collect();
    let canonical = PathBuf::from(&roots[0]);
    fs::create_dir_all(&canonical)?;
    let backup = canonical.join("Backups").join(format!("PreLegacyUserDataMigration-{version}-{}", utc_now().format_compact()));
    let mut migrated = Vec::new();
    let mut canonical_profile = canonical.join("ProfileStorage\\profile.sqlite").is_file();
    for legacy in &roots[1..] {
        let legacy = Path::new(legacy);
        if !legacy.is_dir() {
            continue;
        }
        let mut profile_json_migrated = false;
        for item in &items {
            if canonical_profile && (*item == "vast-data.json" || *item == "ProfileStorage") {
                continue;
            }
            // Only move a native store with its compatibility snapshot from the same root.
            if *item == "ProfileStorage" && !profile_json_migrated {
                continue;
            }
            let source = legacy.join(item);
            if !source.exists() {
                continue;
            }
            let target = canonical.join(item);
            let has_content = if target.is_dir() { directory_has_content(&target) } else { target.exists() && !looks_empty(&target) };
            if has_content {
                info(format!("Canonical user data item already has user content, skipping legacy migration for '{item}'."));
                continue;
            }
            if target.exists() {
                copy_item(&target, &backup.join(item))?;
                if source.is_dir() {
                    fs::remove_dir_all(&target)?;
                }
            }
            copy_item(&source, &target)?;
            if *item == "vast-data.json" {
                profile_json_migrated = true;
            }
            if *item == "ProfileStorage" {
                canonical_profile = target.join("profile.sqlite").is_file();
            }
            migrated.push(item.to_string());
            info(format!("Migrated legacy user data item '{item}' from '{}' to '{}'.", legacy.display(), canonical.display()));
        }
    }
    if !migrated.is_empty() {
        let manifest = serde_json::json!({ "product": "Vast Browser", "targetVersion": version, "createdAt": utc_now().format_iso(), "migratedFiles": migrated });
        fs::create_dir_all(&backup)?;
        fs::write(backup.join("migration-manifest.json"), serde_json::to_vec_pretty(&manifest)?)?;
    }
    Ok(migrated)
}

/// `Backup-VastUserData`: critical items must copy completely or the update stops.
pub fn backup_user_data(install: &Path, roots: &[String], config: &Config, version: &str, backup_root: &str) -> Result<PathBuf> {
    let critical = config.critical_items();
    let optional = config.optional_items();
    let primary = match roots.iter().find(|root| Path::new(root).is_dir()) {
        Some(root) => PathBuf::from(root),
        None => {
            let root = PathBuf::from(roots.first().ok_or_else(|| fail("No user data folder is configured."))?);
            fs::create_dir_all(&root)?;
            root
        }
    };
    let mut parent = if !backup_root.trim().is_empty() { expand_env(backup_root) } else { config.string("backupRoot").map(|root| expand_env(&root)).unwrap_or_default() };
    if parent.trim().is_empty() {
        parent = match std::env::var("LOCALAPPDATA") {
            Ok(local) if !local.is_empty() => format!("{local}\\Vast\\UpdaterBackups"),
            _ => primary.join("Backups").to_string_lossy().into_owned(),
        };
    }
    let destination = PathBuf::from(parent).join(format!("Vast-{version}-{}", utc_now().format_compact()));
    fs::create_dir_all(&destination)?;
    let mut copied = Vec::new();
    let mut errors = Vec::new();
    let mut files = 0usize;
    let mut back_up = |source: PathBuf, target: PathBuf, required: bool, copied: &mut Vec<String>| {
        let name = source.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
        if source.is_dir() && is_volatile(&name) {
            info(format!("Skipping recoverable Chromium cache during user data backup: {}", source.display()));
            return;
        }
        match copy_item(&source, &target) {
            Ok(count) => {
                files += count;
                copied.push(source.to_string_lossy().into_owned());
            }
            Err(error) if required => errors.push(format!("{} :: {error}", source.display())),
            Err(error) => warn(format!("Optional data backup skipped for '{}': {error}", source.display())),
        }
    };
    for (index, root) in roots.iter().enumerate() {
        let root = Path::new(root);
        if !root.is_dir() {
            warn(format!("User data root missing, skipping: {}", root.display()));
            continue;
        }
        let target = destination.join(format!("user-data-{}", index + 1));
        for (items, required) in [(&critical, true), (&optional, false)] {
            for item in items {
                let source = root.join(item);
                if source.exists() {
                    back_up(source, target.join(item), required, &mut copied);
                }
            }
        }
    }
    for item in &critical {
        let source = install.join(item);
        if source.exists() {
            back_up(source, destination.join("install-local").join(item), true, &mut copied);
        }
    }
    let manifest = serde_json::json!({ "product": "Vast Browser", "targetVersion": version, "createdAt": utc_now().format_iso(), "copiedItems": copied });
    fs::write(destination.join("backup-manifest.json"), serde_json::to_vec_pretty(&manifest)?)?;
    if !errors.is_empty() {
        return Err(fail(format!("Critical user data backup failed: {}", errors.join("; "))));
    }
    info(format!("User data backup created at '{}' with {} item(s) ({files} files).", destination.display(), copied.len()));
    Ok(destination)
}

// ---------------------------------------------------------------- runtime

struct RuntimeResult {
    transaction_root: PathBuf,
    changed: usize,
}

fn move_with_parents(from: &Path, to: &Path) -> io::Result<()> {
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::rename(from, to)
}

fn copy_with_parents(from: &Path, to: &Path) -> io::Result<()> {
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::copy(from, to).map(|_| ())
}

fn restore_runtime(install: &Path, backup: &Path, new_files: &[PathBuf]) {
    warn("Rolling back application runtime changes.");
    for relative in new_files {
        let target = install.join(relative);
        if target.is_file() {
            let _ = fs::remove_file(target);
        }
    }
    let mut pending = vec![PathBuf::new()];
    while let Some(relative) = pending.pop() {
        let Ok(entries) = fs::read_dir(backup.join(&relative)) else { continue };
        for entry in entries.flatten() {
            let name = relative.join(entry.file_name());
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                pending.push(name);
            } else {
                let target = install.join(&name);
                let _ = fs::remove_file(&target);
                if let Err(error) = move_with_parents(&entry.path(), &target).or_else(|_| copy_with_parents(&entry.path(), &target)) {
                    warn(format!("Could not restore '{}': {error}", target.display()));
                }
            }
        }
    }
}

fn write_version_file(install: &Path, version: &str, channel: &str) -> Result<()> {
    let json = serde_json::json!({ "product": "Vast Browser", "version": version, "channel": channel, "updatedAt": utc_now().format_iso() });
    write_atomic(&install.join("version.json"), &serde_json::to_vec_pretty(&json)?)?;
    Ok(())
}

fn copy_runtime(install: &Path, payload: &Path, version: &str, channel: &str, dry_run: bool) -> Result<RuntimeResult> {
    let transaction_root = install.join(".vast-update").join(utc_now().format_compact());
    let backup = transaction_root.join("runtime-backup");
    let mut new_files = Vec::new();
    let result = (|| -> Result<usize> {
        let changed = changed_runtime_files(install, payload)?;
        if !dry_run {
            fs::create_dir_all(&backup)?;
        }
        let mut backed_up = Vec::new();
        for relative in &changed {
            let target = install.join(relative);
            if target.is_file() {
                if !dry_run {
                    move_with_parents(&target, &backup.join(relative))?;
                    backed_up.push(relative.clone());
                }
            } else {
                new_files.push(relative.clone());
            }
            info(format!("Updating runtime file: {}", relative.display()));
        }
        if !dry_run {
            changed.par_iter().try_for_each(|relative| copy_with_parents(&payload.join(relative), &install.join(relative)))?;
        }
        let version_file = install.join("version.json");
        // A payload that ships version.json already moved the previous one.
        if version_file.is_file() && !dry_run {
            if !backup.join("version.json").exists() {
                copy_with_parents(&version_file, &backup.join("version.json"))?;
            }
        } else if !version_file.is_file() {
            new_files.push(PathBuf::from("version.json"));
        }
        if !dry_run {
            write_version_file(install, version, channel)?;
        }
        Ok(changed.len() + 1)
    })();
    match result {
        Ok(changed) => {
            info(format!("Runtime update completed. Changed file count: {changed}."));
            Ok(RuntimeResult { transaction_root, changed })
        }
        Err(error) if dry_run => Err(fail(format!("Runtime dry run failed without modifying application files: {error}"))),
        Err(error) => {
            restore_runtime(install, &backup, &new_files);
            Err(fail(format!("Runtime update failed and rollback was attempted: {error}")))
        }
    }
}

fn tree_has_reparse_point(path: &Path) -> io::Result<bool> {
    let mut pending = vec![path.to_path_buf()];
    while let Some(directory) = pending.pop() {
        for entry in fs::read_dir(&directory)? {
            let entry = entry?;
            let metadata = fs::symlink_metadata(entry.path())?;
            if is_reparse_point(&metadata) {
                return Ok(true);
            }
            if metadata.is_dir() {
                pending.push(entry.path());
            }
        }
    }
    Ok(false)
}

/// Vast 0.5.x bundled the Video & Audio runtime (`resources\avidae-runtime`)
/// and its source (`resources\avidae`). Newer payloads ship neither, so the two
/// exact, Vast-shaped folders are removed after a verified update. Profile
/// data (`<data>\avidae`) is never touched, and links are never followed.
pub fn remove_obsolete_bundled_avidae(install: &Path, payload: &Path, transaction_root: &Path) -> usize {
    let resources = install.join("resources");
    let mut removed = 0;
    for (name, marker) in [("avidae-runtime", "runtime-manifest.json"), ("avidae", "app.py")] {
        if payload.join("resources").join(name).exists() {
            continue;
        }
        let target = resources.join(name);
        let Ok(metadata) = fs::symlink_metadata(&target) else { continue };
        if !metadata.is_dir() || is_reparse_point(&metadata) {
            warn(format!("Leaving {} in place: it is not a plain Vast resources folder.", target.display()));
            continue;
        }
        if !target.join(marker).is_file() {
            warn(format!("Leaving {} in place: it does not look like the bundled Video & Audio {name} folder.", target.display()));
            continue;
        }
        match tree_has_reparse_point(&target) {
            Ok(false) => {}
            Ok(true) => {
                warn(format!("Leaving {} in place: it contains links that will not be followed.", target.display()));
                continue;
            }
            Err(error) => {
                warn(format!("Could not remove obsolete bundled Video & Audio folder {}: {error}", target.display()));
                continue;
            }
        }
        // A same-volume move is atomic: an interrupted cleanup never leaves a
        // half-deleted folder in the installation.
        let quarantine = transaction_root.join("obsolete-bundled-avidae").join(name);
        if let Err(error) = move_with_parents(&target, &quarantine) {
            warn(format!("Could not remove obsolete bundled Video & Audio folder {}: {error}", target.display()));
            continue;
        }
        removed += 1;
        info(format!("Removed obsolete bundled Video & Audio folder: resources\\{name}"));
        if let Err(error) = fs::remove_dir_all(&quarantine) {
            warn(format!("Obsolete Video & Audio files were moved to {} but could not be deleted yet: {error}", quarantine.display()));
        }
    }
    removed
}

fn register_agent(install: &Path) {
    let agent = install.join("resources\\vast-agent\\vast-agent.exe");
    if !agent.is_file() {
        return;
    }
    match Command::new(&agent).arg("--register-shell").creation_flags(0x0800_0000).status() {
        Ok(status) if status.success() => {}
        Ok(status) => info(format!("Could not register vast-agent on the user PATH (exit code {}).", status.code().unwrap_or(-1))),
        Err(error) => info(format!("Could not register vast-agent on the user PATH ({error}).")),
    }
}

// ---------------------------------------------------------------- update

pub fn update(options: &Options) -> Result<Outcome> {
    let config_path = if options.config_path.trim().is_empty() { exe_directory().join("updater.config.json") } else { PathBuf::from(&options.config_path) };
    let config = read_config(&config_path)?;
    let target = if options.target_version.trim().is_empty() { config.string("targetVersion").unwrap_or_default() } else { options.target_version.clone() };
    if target.trim().is_empty() {
        return Err(fail("No target version was given (pass -TargetVersion or set targetVersion in updater.config.json)."));
    }
    let channel = if options.target_channel.is_empty() { "stable" } else { options.target_channel.as_str() };
    if !["dev", "alpha", "beta", "stable"].contains(&channel) {
        return Err(fail(format!("Invalid target channel '{channel}'.")));
    }
    let log = if options.log_path.trim().is_empty() {
        let root = std::env::var("LOCALAPPDATA").ok().filter(|value| !value.is_empty()).or_else(|| std::env::var("TEMP").ok()).unwrap_or_default();
        PathBuf::from(root).join("Vast\\UpdaterLogs").join(format!("VastUpdater-{target}.log"))
    } else {
        PathBuf::from(&options.log_path)
    };
    init_log(&log)?;
    let log_text = log.to_string_lossy().into_owned();

    info(format!("Starting Vast Browser update to {target}."));
    let payload = resolve_payload(&options.payload_path, &config, &config_path, &target)?;
    check_payload(&payload, &target)?;
    info(format!("Payload path: {}", payload.display()));
    let install = resolve_install(&options.install_path, &config)?;
    info(format!("Install path: {}", install.display()));
    let current = installed_version(&install);
    info(format!("Detected installed version: {current}"));

    let order = compare(&current, &target)?;
    let mut status = "Updated";
    if order == Ordering::Equal {
        if changed_runtime_files(&install, &payload)?.is_empty() {
            info(format!("Installed version is already {target} and runtime files match the payload."));
            if !options.dry_run {
                update_registry_metadata(&install, &target, &uninstall_roots());
                // Finishes a cleanup that an earlier run of this version could not complete.
                let cleanup = install.join(".vast-update").join(utc_now().format_compact());
                remove_obsolete_bundled_avidae(&install, &payload, &cleanup);
                remove_if_empty(&cleanup);
            }
            return Ok(Outcome {
                status: "AlreadyCurrent".into(),
                install_path: install.to_string_lossy().into_owned(),
                installed_version: current,
                target_version: target,
                backup_path: None,
                transaction_root: None,
                changed_files: None,
                log_path: log_text,
            });
        }
        status = "Repaired";
        warn(format!("Installed version is {target}, but runtime files differ from the payload. Repairing in place."));
    }
    if order == Ordering::Greater {
        return Err(fail(format!("Installed version '{current}' is newer than target version '{target}'. Refusing to downgrade.")));
    }

    check_write_permission(&install)?;
    stop_if_requested(&install, &config, options.force_close)?;
    check_locked_targets(&install, &payload)?;

    let mut backup = None;
    if options.dry_run {
        info("Dry run: skipping legacy user-data migration and backup creation.");
    } else {
        let appdata = std::env::var_os("APPDATA").map(PathBuf::from);
        let roots = user_data_roots(&options.user_data_root, &config, appdata.as_deref());
        sync_legacy_user_data(&roots, &config, &target)?;
        backup = Some(backup_user_data(&install, &roots, &config, &target, &options.backup_root)?);
    }

    let runtime = copy_runtime(&install, &payload, &target, channel, options.dry_run)?;
    let mut installed_after = current.clone();
    if options.dry_run {
        info(format!("Dry run completed. No runtime files were modified and installed version remains {current}."));
        status = "DryRun";
    } else {
        installed_after = installed_version(&install);
        if compare(&installed_after, &target)? != Ordering::Equal {
            return Err(fail(format!("Post-update version verification failed. Expected '{target}', detected '{installed_after}'.")));
        }
        // Only a registered installation should add its agent to the user PATH.
        if update_registry_metadata(&install, &target, &uninstall_roots()) > 0 {
            register_agent(&install);
        }
        remove_obsolete_bundled_avidae(&install, &payload, &runtime.transaction_root);
        // The update is verified; the previous runtime files are not needed.
        if let Err(error) = fs::remove_dir_all(&runtime.transaction_root) {
            warn(format!("Could not remove the previous runtime files at '{}': {error}", runtime.transaction_root.display()));
        }
        remove_if_empty(&install.join(".vast-update"));
    }
    if options.dry_run {
        info(format!("Dry run completed successfully for target version {target}."));
    } else {
        info(format!("Update completed successfully. Vast Browser is now {installed_after}."));
    }
    Ok(Outcome {
        status: status.into(),
        install_path: install.to_string_lossy().into_owned(),
        installed_version: current,
        target_version: target,
        backup_path: backup.map(|path| path.to_string_lossy().into_owned()),
        transaction_root: Some(runtime.transaction_root.to_string_lossy().into_owned()),
        changed_files: Some(runtime.changed),
        log_path: log_text,
    })
}

fn remove_if_empty(path: &Path) {
    let _ = fs::remove_dir(path);
}

/// Console entry point with the PowerShell updater's messages and exit codes.
pub fn run(options: &Options) -> i32 {
    let started = std::time::Instant::now();
    let result = update(options);
    if !options.result_path.is_empty() {
        let value = match &result {
            Ok(outcome) => serde_json::to_value(outcome).unwrap_or(Value::Null),
            Err(error) => serde_json::json!({ "Status": "Failed", "Error": error.to_string(), "LogPath": log_path().map(|p| p.to_string_lossy().into_owned()) }),
        };
        let _ = fs::write(&options.result_path, serde_json::to_vec_pretty(&value).unwrap_or_default());
    }
    let code = match result {
        Ok(outcome) => {
            match outcome.status.as_str() {
                "AlreadyCurrent" => println!("Vast Browser is already version {}. No update was needed.", outcome.target_version),
                "DryRun" => println!("Vast Browser dry run completed for version {}. No files were changed.", outcome.target_version),
                _ => {
                    println!("Vast Browser updated successfully to version {}.", outcome.target_version);
                    println!("Backup created at: {}", outcome.backup_path.as_deref().unwrap_or_default());
                }
            }
            info(format!("Finished in {:.2} s.", started.elapsed().as_secs_f64()));
            println!("Updater log: {}", outcome.log_path);
            0
        }
        Err(error) => {
            log("ERROR", format!("Update failed: {error}"));
            println!("Vast Browser update failed.");
            println!("{error}");
            if let Some(path) = log_path() {
                println!("Updater log: {}", path.display());
            }
            1
        }
    };
    if !options.non_interactive {
        println!();
        print!("Press Enter to close the updater: ");
        let _ = io::Write::flush(&mut io::stdout());
        let mut line = String::new();
        let _ = io::stdin().read_line(&mut line);
    }
    code
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Root(PathBuf);
    impl Drop for Root {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn root(name: &str) -> Root {
        let path = std::env::temp_dir().join(format!("vast-standalone-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        Root(path)
    }
    fn put(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    #[test]
    fn display_names() {
        for name in ["Vast", "Vast Browser", "Vast 1.2.3", "vast browser 0.2.7"] {
            assert!(vast_display_name(name), "{name}");
        }
        for name in ["Vast updater canary (temporary)", "Vastly", "Vast 1.2", "Vast1.2.3"] {
            assert!(!vast_display_name(name), "{name}");
        }
    }

    #[test]
    fn registry_values_name_their_folder() {
        assert_eq!(registry_install_root("\"C:\\A B\\Vast.exe\",0"), "C:\\A B");
        assert_eq!(registry_install_root("\"C:\\A B\\Uninstall Vast.exe\" /currentuser"), "C:\\A B");
        assert_eq!(registry_install_root("C:\\A\\Vast.exe"), "C:\\A");
        assert_eq!(registry_install_root("\"C:\\A B\""), "C:\\A B");
        assert_eq!(registry_install_root(""), "");
    }

    #[test]
    fn configured_custom_data_root_comes_first() {
        let root = root("custom");
        let appdata = root.0.join("AppData");
        let custom = root.0.join("CustomVastData");
        put(&appdata.join("Vast\\data-root.json"), &serde_json::json!({ "customDataRoot": custom }).to_string());
        let roots = user_data_roots("", &Config::empty(), Some(&appdata));
        assert_eq!(roots[0], custom.to_string_lossy());
        assert_eq!(user_data_roots("D:\\Data", &Config::empty(), Some(&appdata)), ["D:\\Data"]);
    }

    #[test]
    fn incomplete_payload_is_rejected() {
        let root = root("payload");
        put(&root.0.join("Vast.exe"), "x");
        assert!(check_payload(&root.0, "1.0.4").is_err());
        put(&root.0.join("resources\\app.asar"), "x");
        put(&root.0.join("resources\\version.json"), "{\"version\":\"1.0.4\"}");
        assert!(check_payload(&root.0, "1.0.4").is_ok());
        assert!(check_payload(&root.0, "1.0.5").is_err());
    }

    #[test]
    fn an_existing_live_profile_owns_its_snapshot() {
        let root = root("legacy");
        let canonical = root.0.join("new");
        let legacy = root.0.join("legacy");
        let snapshot = "{\"schemaVersion\":9,\"bookmarks\":[],\"tabs\":[]}";
        put(&canonical.join("vast-data.json"), snapshot);
        put(&canonical.join("ProfileStorage\\profile.sqlite"), "live");
        put(&legacy.join("vast-data.json"), "{\"bookmarks\":[{\"title\":\"Keep\"}]}");
        let roots = [canonical.to_string_lossy().into_owned(), legacy.to_string_lossy().into_owned()];
        sync_legacy_user_data(&roots, &Config::empty(), "1.0.4").unwrap();
        assert_eq!(fs::read_to_string(canonical.join("vast-data.json")).unwrap(), snapshot);
    }

    #[test]
    fn backups_skip_caches_and_reach_beyond_max_path() {
        let root = root("backup");
        let data = root.0.join("data");
        let long = "Partitions\\vast-workspace-workspace-personal\\IndexedDB\\https_test-pages.privacytests2.org_0.indexeddb.leveldb\\MANIFEST-000001";
        put(&data.join(long), "long-path-critical-data");
        put(&data.join("Partitions\\p\\Service Worker\\CacheStorage\\x\\index.txt"), "cache");
        put(&data.join("Partitions\\p\\Service Worker\\Database\\db"), "keep");
        put(&data.join("Code Cache\\js\\a"), "cache");
        let config = Config(serde_json::json!({ "criticalUserDataItems": ["Partitions", "Code Cache"], "backupRoot": root.0.join("b").join("x".repeat(120)) }));
        let backup = backup_user_data(&root.0.join("install"), &[data.to_string_lossy().into_owned()], &config, "0.2.7", "").unwrap();
        let destination = backup.join("user-data-1").join(long);
        assert!(destination.to_string_lossy().len() > 260);
        assert_eq!(fs::read_to_string(&destination).unwrap(), "long-path-critical-data");
        assert!(backup.join("user-data-1\\Partitions\\p\\Service Worker\\Database\\db").is_file());
        assert!(!backup.join("user-data-1\\Partitions\\p\\Service Worker\\CacheStorage").exists());
        assert!(!backup.join("user-data-1\\Code Cache").exists(), "a cache listed as an item is still skipped");
    }

    fn junction(link: &Path, target: &Path) {
        let status = Command::new("cmd").args(["/c", "mklink", "/J"]).arg(link).arg(target).stdout(std::process::Stdio::null()).status().unwrap();
        assert!(status.success());
    }

    #[test]
    fn bundled_video_and_audio_is_removed_only_when_it_is_vasts() {
        let root = root("avidae");
        let install = root.0.join("install");
        let payload = root.0.join("payload");
        let runtime = install.join(r"resources\avidae-runtime");
        let outside = root.0.join("outside");
        put(&payload.join(r"resources\app.asar"), "x");
        put(&outside.join("runtime-manifest.json"), "{}");
        put(&outside.join("precious.txt"), "precious");
        let tx = root.0.join("tx");

        // A junction planted in place of the runtime is neither removed nor followed.
        fs::create_dir_all(install.join("resources")).unwrap();
        junction(&runtime, &outside);
        assert_eq!(remove_obsolete_bundled_avidae(&install, &payload, &tx), 0);
        assert!(outside.join("precious.txt").is_file());
        fs::remove_dir(&runtime).unwrap();

        // A folder that contains a link is left alone entirely.
        put(&runtime.join("runtime-manifest.json"), "{}");
        junction(&runtime.join("linked"), &outside);
        assert_eq!(remove_obsolete_bundled_avidae(&install, &payload, &tx), 0);
        assert!(outside.join("precious.txt").is_file());
        fs::remove_dir(runtime.join("linked")).unwrap();

        // An unrecognised folder of the same name is not Vast's to delete.
        fs::remove_file(runtime.join("runtime-manifest.json")).unwrap();
        assert_eq!(remove_obsolete_bundled_avidae(&install, &payload, &tx), 0);

        // A payload that still bundles the runtime keeps it.
        put(&runtime.join("runtime-manifest.json"), "{}");
        fs::create_dir_all(payload.join(r"resources\avidae-runtime")).unwrap();
        assert_eq!(remove_obsolete_bundled_avidae(&install, &payload, &tx), 0);
        fs::remove_dir(payload.join(r"resources\avidae-runtime")).unwrap();

        // The recognised folders go, and their quarantine is emptied.
        put(&install.join(r"resources\avidae\app.py"), "app");
        assert_eq!(remove_obsolete_bundled_avidae(&install, &payload, &tx), 2);
        assert!(!runtime.exists() && !install.join(r"resources\avidae").exists());
        assert!(!tx.join(r"obsolete-bundled-avidae\avidae-runtime").exists());
    }

    #[test]
    fn a_payload_version_file_keeps_the_previous_one_for_rollback() {
        let root = root("version");
        let install = root.0.join("install");
        let payload = root.0.join("payload");
        put(&install.join("version.json"), "{\"version\":\"1.0.3\"}");
        put(&payload.join("version.json"), "{\"version\":\"1.0.4\"}");
        let result = copy_runtime(&install, &payload, "1.0.4", "stable", false).unwrap();
        let saved = result.transaction_root.join(r"runtime-backup\version.json");
        assert_eq!(fs::read_to_string(saved).unwrap(), "{\"version\":\"1.0.3\"}");
    }

    /// Formerly tests/updater/local-alpha-channel.test.ps1.
    #[test]
    fn a_local_alpha_keeps_its_channel_and_managed_extensions() {
        let root = root("alpha");
        write_version_file(&root.0, "0.5.0-alpha.1", "alpha").unwrap();
        let version: Value = serde_json::from_str(&fs::read_to_string(root.0.join("version.json")).unwrap()).unwrap();
        assert_eq!((version["version"].as_str(), version["channel"].as_str()), (Some("0.5.0-alpha.1"), Some("alpha")));
        let profile = root.0.join("profile");
        put(&profile.join(r"Extensions\registry.json"), "{\"installed\":true}");
        let backup = backup_user_data(&root.0.join("install"), &[profile.to_string_lossy().into_owned()], &Config::empty(), "0.5.0-alpha.1", &root.0.join("backups").to_string_lossy()).unwrap();
        assert!(backup.join(r"user-data-1\Extensions\registry.json").is_file(), "managed extensions are backed up by default");
    }

    #[test]
    fn registry_metadata_follows_the_installation() {
        let root = root("registry");
        let install = root.0.join("install");
        put(&install.join("Vast.exe"), "x");
        let base = format!("Software\\VastUpdaterTests-{}\\Uninstall", std::process::id());
        let key = format!("{base}\\entry");
        win::create_registry_key(Hive::CurrentUser, &key).unwrap();
        win::set_registry_value(Hive::CurrentUser, &key, "DisplayName", &RegValue::String("Vast 1.0.3".into())).unwrap();
        win::set_registry_value(Hive::CurrentUser, &key, "DisplayIcon", &RegValue::String(format!("\"{}\\Vast.exe\",0", install.display()))).unwrap();
        let updated = update_registry_metadata(&install, "1.0.4", &[(Hive::CurrentUser, base.clone())]);
        let name = win::registry_string(Hive::CurrentUser, &key, "DisplayName");
        let version = win::registry_string(Hive::CurrentUser, &key, "DisplayVersion");
        let location = win::registry_string(Hive::CurrentUser, &key, "InstallLocation");
        win::delete_registry_tree(Hive::CurrentUser, &base.rsplit_once('\\').unwrap().0.to_string()).unwrap();
        assert_eq!((updated, name.as_str(), version.as_str()), (1, "Vast 1.0.4", "1.0.4"));
        assert_eq!(location, install.to_string_lossy());
    }
}
