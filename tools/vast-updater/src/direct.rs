//! Direct (NSIS-installed) updates without re-running the whole installer.
//!
//! An NSIS update leaves exactly the new payload plus `Uninstall Vast.exe` in
//! the installation and refreshes three uninstall registry values. This module
//! produces the same result in place: files that changed are decoded ahead of
//! time into `<install>\.vast-update\stage` (same volume), and at quit they are
//! swapped in with renames under a journal. Anything unusual falls back to the
//! verified NSIS installer, exactly as before.

use crate::{
    archive::{Payload, file_crc},
    common::{Result, fail, info, modified_ticks, path_key, read_text, relative_key, same_path, warn, write_atomic},
    hash::sha512_base64,
    win::{self, Hive, RegValue},
};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io,
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::Command,
    sync::atomic::{AtomicBool, Ordering},
    thread::sleep,
    time::{Duration, Instant},
};

pub const UNINSTALLER: &str = "Uninstall Vast.exe";
pub const FINGERPRINT: &str = "resources\\vast-updater\\install-fingerprint.txt";
const STEPS: &str = "resources\\vast-updater\\install-steps.json";
const UPDATE_DIR: &str = ".vast-update";
const STAGE_FORMAT: u32 = 1;
const UNINSTALL_ROOTS: [(Hive, &str); 3] = [
    (Hive::CurrentUser, "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall"),
    (Hive::LocalMachine, "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall"),
    (Hive::LocalMachine, "Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall"),
];

#[derive(Debug, Clone, Deserialize)]
pub struct Record {
    pub version: String,
    pub executable: PathBuf,
    pub installer: PathBuf,
    pub sha512: String,
    pub attempts: i64,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Installed,
    Deferred(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Mode {
    InPlace,
    Installer,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StagedFile {
    path: String,
    size: u64,
    crc: u32,
    staged: bool,
    /// Size and modification time of the matching installed file when it
    /// was compared, so apply can skip re-reading files nobody touched.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    installed_modified: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StageManifest {
    format: u32,
    version: String,
    sha512: String,
    install_dir: String,
    mode: Mode,
    #[serde(default)]
    reason: String,
    files: Vec<StagedFile>,
    directories: Vec<String>,
}

pub fn update_root(install: &Path) -> PathBuf {
    install.join(UPDATE_DIR)
}
fn stage_dir(install: &Path) -> PathBuf {
    update_root(install).join("stage")
}
fn stage_files(install: &Path) -> PathBuf {
    stage_dir(install).join("files")
}
fn manifest_path(install: &Path) -> PathBuf {
    stage_dir(install).join("manifest.json")
}
fn stage_lock_path(install: &Path) -> PathBuf {
    update_root(install).join("stage.lock")
}
fn hurry_path(install: &Path) -> PathBuf {
    update_root(install).join("stage.hurry")
}
fn cancel_path(install: &Path) -> PathBuf {
    update_root(install).join("stage.cancel")
}
fn journal_path(install: &Path) -> PathBuf {
    update_root(install).join("journal.json")
}

pub fn read_record(path: &Path) -> Result<Record> {
    Ok(serde_json::from_str(&read_text(path)?)?)
}

pub fn verify_installer(record: &Record) -> Result<()> {
    if sha512_base64(&record.installer)? != record.sha512 {
        return Err(fail("The prepared update failed its SHA-512 check."));
    }
    Ok(())
}

// ---------------------------------------------------------------- locking

/// Exclusive ownership of the staging area for one process.
pub struct StageLock(#[allow(dead_code)] fs::File);

pub fn try_stage_lock(install: &Path) -> Result<Option<StageLock>> {
    fs::create_dir_all(update_root(install))?;
    match win::open_exclusive(&stage_lock_path(install), true) {
        Ok(file) => Ok(Some(StageLock(file))),
        Err(error) if win::is_sharing_violation(&error) => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// Asks a background `prepare` to stop and waits for its lock.
/// Takes over from a background `prepare`: it first runs at normal priority
/// to finish the work already done, and is cancelled only after `patience`.
pub fn take_stage_lock(install: &Path, patience: Duration) -> Result<StageLock> {
    let started = Instant::now();
    let mut asked = false;
    loop {
        if let Some(lock) = try_stage_lock(install)? {
            let _ = fs::remove_file(cancel_path(install));
            let _ = fs::remove_file(hurry_path(install));
            return Ok(lock);
        }
        if !asked {
            let _ = fs::write(hurry_path(install), b"hurry");
            asked = true;
        }
        if started.elapsed() > patience {
            let _ = fs::write(cancel_path(install), b"cancel");
        }
        if started.elapsed() > patience + Duration::from_secs(10) {
            return Err(fail("Background update preparation did not stop."));
        }
        sleep(Duration::from_millis(25));
    }
}

// ---------------------------------------------------------------- staging

fn read_fingerprint(path: &Path) -> Option<String> {
    let text = read_text(path).ok()?;
    let value = text.trim().to_string();
    (!value.is_empty() && value.len() <= 256).then_some(value)
}

fn read_manifest(install: &Path, record: &Record) -> Option<StageManifest> {
    let manifest: StageManifest = serde_json::from_str(&read_text(&manifest_path(install)).ok()?).ok()?;
    (manifest.format == STAGE_FORMAT && manifest.sha512 == record.sha512 && manifest.version == record.version && manifest.install_dir == path_key(install))
        .then_some(manifest)
}

fn has_version(path: &Path, version: &str) -> bool {
    win::file_version_strings(path).iter().any(|value| value == version)
}

/// Builds or reuses the stage for `record`. Holds the stage lock throughout.
fn stage(record: &Record, install: &Path, cancel: &AtomicBool) -> Result<StageManifest> {
    if let Some(manifest) = read_manifest(install, record) {
        return Ok(manifest);
    }
    let started = Instant::now();
    let _ = fs::remove_dir_all(stage_dir(install));
    verify_installer(record)?;
    let payload = Payload::open(&record.installer)?;
    let mut manifest = StageManifest {
        format: STAGE_FORMAT,
        version: record.version.clone(),
        sha512: record.sha512.clone(),
        install_dir: path_key(install),
        mode: Mode::InPlace,
        reason: String::new(),
        files: Vec::new(),
        directories: payload.entries.iter().filter(|entry| entry.directory).map(|entry| entry.path.to_string_lossy().into_owned()).collect(),
    };
    let installed = read_fingerprint(&install.join(FINGERPRINT));
    let incoming = payload.read_small(Path::new(FINGERPRINT), 4096)?.and_then(|bytes| String::from_utf8(bytes).ok()).map(|text| text.trim().to_string());
    if installed.is_none() || installed != incoming {
        manifest.mode = Mode::Installer;
        manifest.reason = "The installer's setup steps changed, so the full installer will run.".into();
    } else {
        let files: Vec<_> = payload.entries.iter().filter(|entry| !entry.directory).collect();
        let compared: Vec<StagedFile> = files
            .par_iter()
            .map(|entry| -> Result<StagedFile> {
                if cancel.load(Ordering::Relaxed) {
                    return Err(fail("Cancelled."));
                }
                let target = install.join(&entry.path);
                let mut file = StagedFile { path: entry.path.to_string_lossy().into_owned(), size: entry.size, crc: entry.crc, staged: true, installed_modified: None };
                if let Ok(metadata) = fs::metadata(&target)
                    && metadata.is_file()
                    && metadata.len() == entry.size
                    && (entry.size == 0 || file_crc(&target)? == entry.crc)
                {
                    file.staged = false;
                    file.installed_modified = Some(modified_ticks(&metadata) as u64);
                }
                Ok(file)
            })
            .collect::<Vec<_>>()
            .into_iter()
            .collect::<Result<_>>()?;
        let wanted: HashSet<String> = compared.iter().filter(|file| file.staged).map(|file| relative_key(Path::new(&file.path))).collect();
        let root = stage_files(install);
        payload.extract(&wanted, &|entry| root.join(&entry.path), cancel)?;
        manifest.files = compared;
        let staged_exe = root.join("Vast.exe");
        let exe = if staged_exe.exists() { staged_exe } else { install.join("Vast.exe") };
        if !has_version(&exe, &record.version) {
            return Err(fail(format!("The prepared installer does not contain Vast {}.", record.version)));
        }
    }
    fs::create_dir_all(stage_dir(install))?;
    write_atomic(&manifest_path(install), &serde_json::to_vec(&manifest)?)?;
    let staged = manifest.files.iter().filter(|file| file.staged).count();
    info(format!(
        "Prepared Vast {} in {:.1} s: {} of {} files changed{}.",
        record.version,
        started.elapsed().as_secs_f64(),
        staged,
        manifest.files.len(),
        if manifest.mode == Mode::Installer { " (full installer required)" } else { "" }
    ));
    Ok(manifest)
}

/// Background preparation after a download. Never blocks a later apply.
pub fn prepare(record: &Record, install: &Path) -> Result<()> {
    if !same_path(&record.executable, &install.join("Vast.exe")) {
        return Err(fail("The update record belongs to a different installation."));
    }
    match route(install) {
        Ok(Route::InPlace { .. }) => {}
        Ok(Route::Installer(reason) | Route::Defer(reason)) => {
            info(format!("Skipping background preparation: {reason}"));
            return Ok(());
        }
        Err(error) => return Err(error),
    }
    let Some(_lock) = try_stage_lock(install)? else { return Ok(()) };
    recover_interrupted(install)?;
    win::enter_background_mode();
    let cancel = AtomicBool::new(false);
    let watcher_done = AtomicBool::new(false);
    std::thread::scope(|scope| {
        scope.spawn(|| {
            let mut hurried = false;
            while !watcher_done.load(Ordering::Relaxed) {
                if cancel_path(install).exists() {
                    cancel.store(true, Ordering::Relaxed);
                    return;
                }
                // Vast has quit and the installer is waiting for this work.
                if !hurried && hurry_path(install).exists() {
                    win::leave_background_mode();
                    hurried = true;
                }
                sleep(Duration::from_millis(50));
            }
        });
        let result = stage(record, install, &cancel);
        watcher_done.store(true, Ordering::Relaxed);
        if result.is_err() {
            let _ = fs::remove_dir_all(stage_dir(install));
        }
        result.map(|_| ())
    })
}

// ---------------------------------------------------------------- eligibility

enum Route {
    InPlace { uninstall_key: String },
    Installer(String),
    Defer(String),
}

/// The executable an `UninstallString` runs (quoted or not, arguments dropped).
fn uninstaller_path(command: &str) -> Option<PathBuf> {
    let command = command.trim();
    let path = match command.strip_prefix('"') {
        Some(rest) => &rest[..rest.find('"')?],
        None => command.split(" /").next()?,
    };
    (!path.trim().is_empty()).then(|| PathBuf::from(path.trim()))
}

/// electron-builder's uninstall entry names the uninstaller; the install
/// location itself lives under `Software\<key>` (Vast's own updater also
/// writes `InstallLocation` into the uninstall entry).
fn registration_matches(hive: Hive, root: &str, key: &str, install: &Path) -> bool {
    let entry = format!("{root}\\{key}");
    let location = win::registry_string(hive, &entry, "InstallLocation");
    if !location.trim().is_empty() && same_path(Path::new(location.trim().trim_matches('"')), install) {
        return true;
    }
    uninstaller_path(&win::registry_string(hive, &entry, "UninstallString")).is_some_and(|path| same_path(&path, &install.join(UNINSTALLER)))
}

fn route(install: &Path) -> Result<Route> {
    if !install.join(UNINSTALLER).is_file() {
        return Ok(Route::Installer("No uninstaller is present.".into()));
    }
    let mut per_user = Vec::new();
    for (hive, root) in UNINSTALL_ROOTS {
        for key in win::registry_subkeys(hive, root)? {
            if registration_matches(hive, root, &key, install) {
                if hive == Hive::LocalMachine {
                    return Ok(Route::Installer("Vast is installed for all users.".into()));
                }
                per_user.push(key);
            }
        }
    }
    let [key] = per_user.as_slice() else {
        return Ok(Route::Installer("The installation's Windows registration is missing or ambiguous.".into()));
    };
    // The NSIS guard (resources/installer.nsh): never update when the app's
    // own registration points at another directory.
    for hive in [Hive::CurrentUser, Hive::LocalMachine] {
        let location = win::registry_string(hive, &format!("Software\\{key}"), "InstallLocation");
        if !location.trim().is_empty() && !same_path(Path::new(location.trim()), install) {
            return Ok(Route::Defer("Another Vast installation is registered for this app.".into()));
        }
    }
    Ok(Route::InPlace { uninstall_key: key.clone() })
}

/// Processes whose executable lives in the installation, other than us.
/// Processes running an executable from the installation, as "name (pid)".
fn running_from(install: &Path) -> Vec<String> {
    let prefix = path_key(install) + "\\";
    let own = std::process::id();
    win::processes()
        .unwrap_or_default()
        .into_iter()
        .filter(|process| process.pid != own && process.pid != 0)
        .filter(|process| win::process_image(process.pid).is_some_and(|image| path_key(&image).starts_with(&prefix)))
        .map(|process| format!("{} ({})", process.name, process.pid))
        .collect()
}

pub fn wait_until_idle(install: &Path, timeout: Duration) -> bool {
    let started = Instant::now();
    let mut seen = Vec::new();
    loop {
        let running = running_from(install);
        if running.is_empty() {
            // Slow exits are worth knowing about: they delay every update.
            if started.elapsed() >= Duration::from_secs(1) {
                info(format!("Waited {:.1} s for {} to exit.", started.elapsed().as_secs_f64(), seen.join(", ")));
            }
            return true;
        }
        for process in running {
            if !seen.contains(&process) {
                seen.push(process);
            }
        }
        if started.elapsed() >= timeout {
            info(format!("Still running after {:.0} s: {}.", timeout.as_secs_f64(), seen.join(", ")));
            return false;
        }
        sleep(Duration::from_millis(250));
    }
}

// ---------------------------------------------------------------- applying

/// The swap plan, written once before the first rename. Where each file is
/// (stage, installation or `old`) tells how far the swap got.
#[derive(Serialize, Deserialize)]
struct Journal {
    old: String,
    /// Files whose new version comes from the stage.
    changes: Vec<String>,
    /// Installed files that the new version no longer has.
    removals: Vec<String>,
}

fn rename_retry(from: &Path, to: &Path) -> io::Result<()> {
    let mut attempt = 0;
    loop {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            // Scanners briefly hold newly written files.
            Err(error) if attempt < 20 && (win::is_sharing_violation(&error) || error.raw_os_error() == Some(5)) => {
                attempt += 1;
                sleep(Duration::from_millis(25 * attempt));
            }
            Err(error) => return Err(error),
        }
    }
}

fn move_into(from: &Path, to: &Path) -> io::Result<()> {
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent)?;
    }
    rename_retry(from, to)
}

/// Restores an interrupted swap from its journal (power loss, crash).
pub fn recover_interrupted(install: &Path) -> Result<()> {
    let path = journal_path(install);
    let Ok(text) = read_text(&path) else {
        unregister_recovery(install);
        return Ok(());
    };
    let journal: Journal = serde_json::from_str(&text)?;
    warn("Restoring the previous Vast files after an interrupted update.");
    rollback(install, &journal)?;
    fs::remove_file(&path)?;
    unregister_recovery(install);
    Ok(())
}

const RUN_ONCE: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce";

/// A half-swapped installation cannot start (Vast.exe and app.asar are a
/// pair under asar integrity), so no Vast code would ever run the recovery.
/// While the journal exists, Windows runs `recover` at the next sign-in.
fn recovery_value(install: &Path) -> String {
    format!("VastUpdateRecovery-{:08x}", crc32fast::hash(path_key(install).as_bytes()))
}

/// The installation a `recover` without `--installdir` restores: the worker
/// runs from its per-installation handoff folder, so one file there suffices
/// and keeps the RunOnce command short (RunOnce allows 260 characters).
fn recovery_target(exe: &Path) -> PathBuf {
    exe.with_file_name("recover-install-dir.txt")
}

fn register_recovery(install: &Path) {
    // Unit tests swap fixtures; a failed test must not leave a sign-in entry.
    if cfg!(test) {
        return;
    }
    let result = std::env::current_exe().map_err(|error| error.to_string()).and_then(|exe| {
        let command = format!("{} recover", crate::handoff::quote_argument(&exe.to_string_lossy()));
        if command.chars().count() > 260 {
            return Err("the recovery command is longer than RunOnce allows".into());
        }
        write_atomic(&recovery_target(&exe), install.to_string_lossy().as_bytes()).map_err(|error| error.to_string())?;
        win::create_registry_key(Hive::CurrentUser, RUN_ONCE)
            .and_then(|()| win::set_registry_value(Hive::CurrentUser, RUN_ONCE, &recovery_value(install), &RegValue::String(command)))
            .map_err(|error| error.to_string())
    });
    if let Err(error) = result {
        warn(format!("Could not register sign-in recovery for this update: {error}"));
    }
}

fn unregister_recovery(install: &Path) {
    if let Err(error) = win::delete_registry_value(Hive::CurrentUser, RUN_ONCE, &recovery_value(install)) {
        warn(format!("Could not remove the sign-in recovery entry: {error}"));
    }
}

/// `vast-updater recover [--installdir <dir>]`: restores an installation left
/// half-swapped by a killed worker or power loss. The prepared update stays
/// staged and pending. Without `--installdir` it uses the registered target.
pub fn recover(install: Option<&Path>) -> i32 {
    let exe = std::env::current_exe().ok();
    // Registered from the handoff copy, so this logs next to the worker's log.
    if let Some(directory) = exe.as_deref().and_then(Path::parent) {
        let _ = crate::common::init_log(&directory.join("update.log"));
    }
    let install = match install {
        Some(install) => install.to_path_buf(),
        None => match exe.as_deref().map(recovery_target).map(|file| read_text(&file)) {
            Some(Ok(text)) if !text.trim().is_empty() => PathBuf::from(text.trim()),
            _ => {
                warn("Recovery has no registered installation.");
                return 1;
            }
        },
    };
    let install = install.as_path();
    let result = (|| -> Result<()> {
        if !journal_path(install).exists() {
            unregister_recovery(install);
            return Ok(());
        }
        let _lock = take_stage_lock(install, Duration::from_secs(60))?;
        recover_interrupted(install)
    })();
    match result {
        Ok(()) => 0,
        Err(error) => {
            warn(format!("Recovery failed: {error}"));
            // Windows deletes a RunOnce value before running it: try again at
            // the next sign-in.
            register_recovery(install);
            1
        }
    }
}

/// Puts new files back into the stage (so a retry needs no decoding) and
/// the saved previous files back into the installation. Safe to repeat.
fn rollback(install: &Path, journal: &Journal) -> Result<()> {
    let old = Path::new(&journal.old);
    let staged = stage_files(install);
    for relative in journal.changes.iter().rev() {
        let target = install.join(relative);
        let back = staged.join(relative);
        // Placed: the new file left the stage for the installation.
        if !back.exists() && target.exists() {
            move_into(&target, &back)?;
        }
        let saved = old.join(relative);
        if saved.exists() {
            move_into(&saved, &target)?;
        }
    }
    for relative in journal.removals.iter().rev() {
        let saved = old.join(relative);
        if saved.exists() {
            move_into(&saved, &install.join(relative))?;
        }
    }
    let _ = fs::remove_dir_all(old);
    Ok(())
}

fn verify_stage(install: &Path, manifest: &StageManifest) -> Result<Vec<String>> {
    let root = stage_files(install);
    let checks: Vec<Result<Option<String>>> = manifest
        .files
        .par_iter()
        .map(|file| -> Result<Option<String>> {
            if file.staged {
                let staged = root.join(&file.path);
                let metadata = fs::metadata(&staged).map_err(|_| fail(format!("A prepared file is missing: {}", file.path)))?;
                if metadata.len() != file.size || (file.size > 0 && file_crc(&staged)? != file.crc) {
                    return Err(fail(format!("A prepared file is damaged: {}", file.path)));
                }
                return Ok(None);
            }
            let target = install.join(&file.path);
            let metadata = fs::metadata(&target).ok();
            let untouched = metadata.as_ref().is_some_and(|m| m.is_file() && m.len() == file.size && Some(modified_ticks(m) as u64) == file.installed_modified);
            if untouched {
                return Ok(None);
            }
            // Changed since preparation: compare again; stale files need a new stage.
            let same = metadata.is_some_and(|m| m.is_file() && m.len() == file.size) && (file.size == 0 || file_crc(&target).ok() == Some(file.crc));
            Ok((!same).then(|| file.path.clone()))
        })
        .collect();
    let mut stale = Vec::new();
    for check in checks {
        if let Some(path) = check? {
            stale.push(path);
        }
    }
    Ok(stale)
}

/// Every file in the installation, relative, except our own work area.
fn installed_files(install: &Path) -> io::Result<Vec<PathBuf>> {
    let mut files = Vec::new();
    let mut pending = vec![PathBuf::new()];
    while let Some(relative) = pending.pop() {
        for entry in fs::read_dir(install.join(&relative))? {
            let entry = entry?;
            let name = relative.join(entry.file_name());
            if relative.as_os_str().is_empty() && entry.file_name().eq_ignore_ascii_case(UPDATE_DIR) {
                continue;
            }
            let kind = entry.file_type()?;
            if kind.is_dir() && !kind.is_symlink() {
                pending.push(name);
            } else {
                files.push(name);
            }
        }
    }
    Ok(files)
}

fn remove_empty_directories(install: &Path, keep: &HashSet<String>) {
    let mut directories = Vec::new();
    let mut pending = vec![PathBuf::new()];
    while let Some(relative) = pending.pop() {
        let Ok(entries) = fs::read_dir(install.join(&relative)) else { continue };
        for entry in entries.flatten() {
            let name = relative.join(entry.file_name());
            if relative.as_os_str().is_empty() && entry.file_name().eq_ignore_ascii_case(UPDATE_DIR) {
                continue;
            }
            if entry.file_type().is_ok_and(|kind| kind.is_dir() && !kind.is_symlink()) {
                directories.push(name.clone());
                pending.push(name);
            }
        }
    }
    directories.sort_by_key(|path| std::cmp::Reverse(path.components().count()));
    for relative in directories {
        if !keep.contains(&relative_key(&relative)) {
            let _ = fs::remove_dir(install.join(&relative));
        }
    }
}

fn directory_size(install: &Path) -> u64 {
    installed_files(install).unwrap_or_default().iter().filter_map(|path| fs::metadata(install.join(path)).ok()).map(|m| m.len()).sum()
}

fn update_registration(install: &Path, key: &str, version: &str) -> Result<()> {
    let path = format!("Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{key}");
    let previous = win::registry_string(Hive::CurrentUser, &path, "DisplayVersion");
    let name = win::registry_string(Hive::CurrentUser, &path, "DisplayName");
    // electron-builder writes "<product> <version>"; a custom name is left alone.
    if !previous.is_empty()
        && let Some(product) = name.strip_suffix(&format!(" {previous}"))
    {
        win::set_registry_value(Hive::CurrentUser, &path, "DisplayName", &RegValue::String(format!("{product} {version}")))?;
    }
    win::set_registry_value(Hive::CurrentUser, &path, "DisplayVersion", &RegValue::String(version.into()))?;
    let kilobytes = (directory_size(install) / 1024).min(u32::MAX as u64) as u32;
    win::set_registry_value(Hive::CurrentUser, &path, "EstimatedSize", &RegValue::Dword(kilobytes))?;
    Ok(())
}

/// Swaps the staged files in. On any error the previous files are restored.
fn swap(install: &Path, manifest: &StageManifest) -> Result<()> {
    let wanted: HashMap<String, &StagedFile> = manifest.files.iter().map(|file| (relative_key(Path::new(&file.path)), file)).collect();
    let mut keep_dirs: HashSet<String> = manifest.directories.iter().map(|d| relative_key(Path::new(d))).collect();
    for file in &manifest.files {
        let mut parent = Path::new(&file.path).parent();
        while let Some(directory) = parent.filter(|p| !p.as_os_str().is_empty()) {
            keep_dirs.insert(relative_key(directory));
            parent = directory.parent();
        }
    }
    let removals: Vec<String> = installed_files(install)?
        .into_iter()
        .filter(|path| {
            let key = relative_key(path);
            key != UNINSTALLER.to_lowercase() && !wanted.contains_key(&key)
        })
        .map(|path| path.to_string_lossy().into_owned())
        .collect();
    let mut changes: Vec<&StagedFile> = manifest.files.iter().filter(|file| file.staged).collect();
    // The executable last: an interrupted swap is most likely to leave the old
    // version recognisably intact until the final rename.
    changes.sort_by_key(|file| relative_key(Path::new(&file.path)) == "vast.exe");

    let old = update_root(install).join(format!("old-{}", std::process::id()));
    let _ = fs::remove_dir_all(&old);
    let journal = Journal {
        old: old.to_string_lossy().into_owned(),
        changes: changes.iter().map(|file| file.path.clone()).collect(),
        removals: removals.clone(),
    };
    register_recovery(install);
    write_atomic(&journal_path(install), &serde_json::to_vec(&journal)?)?;
    let staged_root = stage_files(install);
    let result = (|| -> Result<()> {
        for file in &changes {
            let target = install.join(&file.path);
            if target.exists() {
                move_into(&target, &old.join(&file.path))?;
            }
            move_into(&staged_root.join(&file.path), &target)?;
        }
        for relative in &removals {
            move_into(&install.join(relative), &old.join(relative))?;
        }
        for directory in &manifest.directories {
            fs::create_dir_all(install.join(directory))?;
        }
        Ok(())
    })();
    if let Err(error) = result {
        warn(format!("Restoring the previous Vast files: {error}"));
        rollback(install, &journal)?;
        fs::remove_file(journal_path(install))?;
        unregister_recovery(install);
        return Err(error);
    }
    fs::remove_file(journal_path(install))?;
    unregister_recovery(install);
    remove_empty_directories(install, &keep_dirs);
    let _ = fs::remove_dir_all(&old);
    info(format!("Replaced {} files and removed {} obsolete files in place.", changes.len(), removals.len()));
    Ok(())
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct InstallSteps {
    #[serde(default)]
    register_shell: bool,
}

/// Repeats the per-user steps of the installer's `customInstall` that the
/// build recorded (scripts/after-pack-hardening.cjs). The matching install
/// fingerprint guarantees the installed and new scripts are the same.
fn repeat_install_steps(install: &Path) {
    let steps: InstallSteps = read_text(&install.join(STEPS)).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default();
    if !steps.register_shell {
        return;
    }
    let agent = install.join("resources\\vast-agent\\vast-agent.exe");
    if !agent.is_file() {
        return;
    }
    match Command::new(&agent).arg("--register-shell").creation_flags(0x0800_0000 /* CREATE_NO_WINDOW */).status() {
        Ok(status) if status.success() => {}
        Ok(status) => warn(format!("Could not register vast-agent on the user PATH (exit code {}).", status.code().unwrap_or(-1))),
        Err(error) => warn(format!("Could not register vast-agent on the user PATH: {error}")),
    }
}

/// Runs the verified NSIS installer silently. Exit code 2 is the guard's
/// deliberate deferral (resources/installer.nsh).
fn run_installer(record: &Record, install: &Path, verified: bool) -> Result<Outcome> {
    if !verified {
        verify_installer(record)?;
    }
    // NSIS requires /D last and unquoted.
    let arguments = format!("/S --updated /D={}", install.display());
    let status = Command::new(&record.installer).raw_arg(arguments).status()?;
    match status.code() {
        Some(0) => Ok(Outcome::Installed),
        Some(2) => Ok(Outcome::Deferred("The installation is in use or the installer could not safely select its target.".into())),
        code => Err(fail(format!("Installer failed with code {}", code.unwrap_or(-1)))),
    }
}

/// Installs a prepared update after Vast has exited.
pub fn install(record: &Record) -> Result<Outcome> {
    let install = record.executable.parent().ok_or_else(|| fail("Invalid executable path."))?.to_path_buf();
    let started = Instant::now();
    let route = match route(&install) {
        Ok(route) => route,
        Err(error) => Route::Installer(format!("Registry inspection failed: {error}")),
    };
    let key = match route {
        Route::Defer(reason) => return Ok(Outcome::Deferred(reason)),
        Route::Installer(reason) => {
            info(format!("Running the full installer: {reason}"));
            return run_installer(record, &install, false);
        }
        Route::InPlace { uninstall_key } => uninstall_key,
    };
    // Stop a background `prepare` first: it runs from the installation and
    // would otherwise count as Vast still running.
    let waiting = Instant::now();
    let lock = match take_stage_lock(&install, Duration::from_secs(60)) {
        Ok(lock) => {
            if waiting.elapsed() >= Duration::from_secs(1) {
                info(format!("Waited {:.1} s for background preparation to stop.", waiting.elapsed().as_secs_f64()));
            }
            lock
        }
        Err(error) => {
            warn(format!("Running the full installer: {error}"));
            return run_installer(record, &install, false);
        }
    };
    if !wait_until_idle(&install, Duration::from_secs(30)) {
        return Ok(Outcome::Deferred("Vast is still running from this installation.".into()));
    }
    let attempt = (|| -> Result<Outcome> {
        let _lock = lock;
        recover_interrupted(&install)?;
        let cancel = AtomicBool::new(false);
        let mut manifest = stage(record, &install, &cancel)?;
        if manifest.mode == Mode::Installer {
            info(format!("Running the full installer: {}", manifest.reason));
            return Err(fail("installer-required"));
        }
        let stale = verify_stage(&install, &manifest)?;
        if !stale.is_empty() {
            info(format!("{} installed files changed after preparation; preparing again.", stale.len()));
            let _ = fs::remove_dir_all(stage_dir(&install));
            manifest = stage(record, &install, &cancel)?;
        }
        swap(&install, &manifest)?;
        if let Err(error) = update_registration(&install, &key, &record.version) {
            warn(format!("Could not update the Windows uninstall entry: {error}"));
        }
        repeat_install_steps(&install);
        let _ = fs::remove_dir_all(stage_dir(&install));
        info(format!("Vast {} installed in place in {:.2} s.", record.version, started.elapsed().as_secs_f64()));
        Ok(Outcome::Installed)
    })();
    match attempt {
        Ok(outcome) => {
            // The stage lock is released; nothing of the work area is needed.
            let _ = fs::remove_dir_all(update_root(&install));
            Ok(outcome)
        }
        Err(error) => {
            if error.to_string() != "installer-required" {
                warn(format!("In-place update failed, running the full installer instead: {error}"));
            }
            let _ = fs::remove_dir_all(stage_dir(&install));
            run_installer(record, &install, false)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture(PathBuf);
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn fixture(name: &str) -> Fixture {
        let root = std::env::temp_dir().join(format!("vast-updater-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        Fixture(root)
    }

    fn put(root: &Path, relative: &str, text: &str) {
        let path = root.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn file(path: &str, text: &str, staged: bool) -> StagedFile {
        StagedFile { path: path.into(), size: text.len() as u64, crc: crc32fast::hash(text.as_bytes()), staged, installed_modified: None }
    }

    /// Installed: Vast.exe v1, keep.dll, gone\old.bin, Uninstall Vast.exe.
    /// New: Vast.exe v2, keep.dll, resources\new.txt.
    fn scenario(install: &Path) -> StageManifest {
        put(install, "Vast.exe", "v1");
        put(install, "keep.dll", "same");
        put(install, "gone\\old.bin", "obsolete");
        put(install, UNINSTALLER, "uninstaller");
        let stage = stage_files(install);
        put(&stage, "Vast.exe", "v2");
        put(&stage, "resources\\new.txt", "new");
        StageManifest {
            format: STAGE_FORMAT,
            version: "2.0.0".into(),
            sha512: String::new(),
            install_dir: path_key(install),
            mode: Mode::InPlace,
            reason: String::new(),
            files: vec![file("Vast.exe", "v2", true), file("keep.dll", "same", false), file("resources\\new.txt", "new", true)],
            directories: vec!["resources".into()],
        }
    }

    fn read(path: PathBuf) -> Option<String> {
        fs::read_to_string(path).ok()
    }

    #[test]
    fn swap_produces_exactly_the_new_payload() {
        let fixture = fixture("swap");
        let install = fixture.0.join("Vast");
        let manifest = scenario(&install);
        assert!(verify_stage(&install, &manifest).unwrap().is_empty());
        swap(&install, &manifest).unwrap();
        assert_eq!(read(install.join("Vast.exe")).as_deref(), Some("v2"));
        assert_eq!(read(install.join("keep.dll")).as_deref(), Some("same"));
        assert_eq!(read(install.join("resources\\new.txt")).as_deref(), Some("new"));
        assert_eq!(read(install.join(UNINSTALLER)).as_deref(), Some("uninstaller"));
        assert!(!install.join("gone").exists(), "obsolete files and their empty folders are removed");
        assert!(!journal_path(&install).exists());
        let mut files: Vec<String> = installed_files(&install).unwrap().iter().map(|path| relative_key(path)).collect();
        files.sort();
        assert_eq!(files, ["keep.dll", "resources\\new.txt", "uninstall vast.exe", "vast.exe"]);
    }

    #[test]
    fn a_failed_swap_restores_the_previous_files_and_keeps_the_stage() {
        let fixture = fixture("rollback");
        let install = fixture.0.join("Vast");
        let mut manifest = scenario(&install);
        // A staged file that cannot be moved in fails the swap after Vast.exe
        // ordering puts it first.
        manifest.files.push(file("resources\\missing.txt", "x", true));
        assert!(swap(&install, &manifest).is_err());
        assert_eq!(read(install.join("Vast.exe")).as_deref(), Some("v1"));
        assert_eq!(read(install.join("gone\\old.bin")).as_deref(), Some("obsolete"));
        assert!(!install.join("resources\\new.txt").exists());
        assert_eq!(read(stage_files(&install).join("resources\\new.txt")).as_deref(), Some("new"));
        assert_eq!(read(stage_files(&install).join("Vast.exe")).as_deref(), Some("v2"));
        assert!(!journal_path(&install).exists());
    }

    #[test]
    fn an_interrupted_swap_is_recovered_from_its_journal() {
        let fixture = fixture("recover");
        let install = fixture.0.join("Vast");
        let _ = scenario(&install);
        // Simulate power loss after Vast.exe was replaced and old.bin moved out.
        let old = update_root(&install).join("old-1");
        move_into(&install.join("Vast.exe"), &old.join("Vast.exe")).unwrap();
        move_into(&stage_files(&install).join("Vast.exe"), &install.join("Vast.exe")).unwrap();
        move_into(&install.join("gone\\old.bin"), &old.join("gone\\old.bin")).unwrap();
        let journal = Journal {
            old: old.to_string_lossy().into_owned(),
            changes: vec!["resources\\new.txt".into(), "Vast.exe".into()],
            removals: vec!["gone\\old.bin".into()],
        };
        fs::write(journal_path(&install), serde_json::to_vec(&journal).unwrap()).unwrap();
        recover_interrupted(&install).unwrap();
        assert_eq!(read(install.join("Vast.exe")).as_deref(), Some("v1"));
        assert_eq!(read(install.join("gone\\old.bin")).as_deref(), Some("obsolete"));
        assert_eq!(read(stage_files(&install).join("Vast.exe")).as_deref(), Some("v2"));
        assert!(!install.join("resources\\new.txt").exists());
        assert!(!journal_path(&install).exists() && !old.exists());
    }

    #[test]
    fn an_edited_installed_file_is_detected_before_swapping() {
        let fixture = fixture("stale");
        let install = fixture.0.join("Vast");
        let mut manifest = scenario(&install);
        manifest.files[1].installed_modified = Some(1);
        put(&install, "keep.dll", "edit");
        assert_eq!(verify_stage(&install, &manifest).unwrap(), ["keep.dll"]);
    }

    #[test]
    fn uninstall_strings() {
        let expected = Some(PathBuf::from(r"C:\Users\a b\Vast\Uninstall Vast.exe"));
        assert_eq!(uninstaller_path(r#""C:\Users\a b\Vast\Uninstall Vast.exe" /currentuser"#), expected);
        assert_eq!(uninstaller_path(r#""C:\Users\a b\Vast\Uninstall Vast.exe""#), expected);
        assert_eq!(uninstaller_path(r"C:\Vast\Uninstall.exe /S"), Some(PathBuf::from(r"C:\Vast\Uninstall.exe")));
        assert_eq!(uninstaller_path(""), None);
        assert_eq!(uninstaller_path("\"unterminated"), None);
    }
}
