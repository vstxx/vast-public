//! `VastUpdater-<version>.exe`: downloads one release's update package,
//! verifies it and applies it in place with the standalone updater.
//!
//! Port of the former .NET bootstrapper (`tools/VastUpdaterBootstrapper`).
//! Same options, checks and messages; the update now runs in this process, so
//! no downloaded script or program is executed and no PowerShell is needed.
//! The package's SHA-256 is computed while it downloads, and the archive is
//! extracted in parallel.

use crate::{
    args::Arguments,
    common::{self, Result, fail},
    standalone, time, win,
};
use rayon::prelude::*;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{self, IsTerminal, Read, Write},
    os::windows::fs::MetadataExt,
    path::{Component, Path, PathBuf},
    sync::Mutex,
};

/// Compiled into each release's bootstrapper by `scripts/build-updater-bootstrapper.ps1`.
pub struct Release {
    pub version: &'static str,
    pub manifest_url: &'static str,
    pub signature_policy: &'static str,
    pub signer_subject: &'static str,
}

pub const MANIFEST_ENV: &str = "VAST_UPDATE_MANIFEST_URL";
const MAX_FILES: usize = 200_000;
const MAX_ENTRY_BYTES: u64 = 1_610_612_736;
const MAX_EXPANDED_BYTES: u64 = 4_294_967_296;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;

// ---------------------------------------------------------------- options

#[derive(Default, Debug)]
pub struct Options {
    pub manifest_url: Option<String>,
    pub package_url: Option<String>,
    pub download_directory: Option<String>,
    pub log_path: Option<String>,
    pub keep_downloads: bool,
    pub dry_run: bool,
    pub non_interactive: bool,
    pub show_help: bool,
    /// Options for the standalone updater, in its `-Name value` form.
    pub updater: Vec<String>,
}

impl Options {
    pub fn parse(arguments: &[String]) -> std::result::Result<Self, String> {
        let mut options = Self::default();
        let mut index = 0;
        let value = |index: &mut usize, option: &str| -> std::result::Result<String, String> {
            match arguments.get(*index + 1) {
                Some(next) if !next.starts_with('-') => {
                    *index += 1;
                    Ok(next.clone())
                }
                _ => Err(format!("{option} requires a value.")),
            }
        };
        while index < arguments.len() {
            let argument = &arguments[index];
            match argument.to_lowercase().as_str() {
                "--help" | "-?" | "/?" => options.show_help = true,
                "--manifest-url" => options.manifest_url = Some(value(&mut index, argument)?),
                "--package-url" => options.package_url = Some(value(&mut index, argument)?),
                "--download-dir" => options.download_directory = Some(value(&mut index, argument)?),
                "--bootstrap-log-path" => options.log_path = Some(value(&mut index, argument)?),
                "--keep-downloads" => options.keep_downloads = true,
                "--install-path" => options.updater.extend(["-InstallPath".into(), value(&mut index, argument)?]),
                "--user-data-root" => options.updater.extend(["-UserDataRoot".into(), value(&mut index, argument)?]),
                "--backup-root" => options.updater.extend(["-BackupRoot".into(), value(&mut index, argument)?]),
                "--force-close" => options.updater.push("-ForceClose".into()),
                "--non-interactive" | "-noninteractive" => {
                    options.non_interactive = true;
                    options.updater.push("-NonInteractive".into());
                }
                "--dry-run" | "-dryrun" => {
                    options.dry_run = true;
                    options.updater.push("-DryRun".into());
                }
                _ => options.updater.push(argument.clone()),
            }
            index += 1;
        }
        Ok(options)
    }
}

fn print_help(release: &Release) {
    let version = release.version;
    println!("Vast Browser single-file updater {version}");
    println!();
    println!("Usage:");
    println!("  VastUpdater-{version}.exe [--manifest-url <url-or-path>] [--package-url <url-or-path>] [updater options]");
    println!();
    println!("Bootstrapper options:");
    println!("  --manifest-url <url-or-path>  Update manifest URL or local manifest path.");
    println!("  --package-url <url-or-path>   Override package URL from manifest.");
    println!("  --download-dir <path>         Folder for downloaded package and extracted bundle.");
    println!("  --keep-downloads              Keep downloaded files after success.");
    println!("  --bootstrap-log-path <path>   Bootstrapper log path.");
    println!("  --help                        Show help.");
    println!();
    println!("Updater pass-through examples:");
    println!("  -InstallPath \"D:\\Apps\\Vast\" -UserDataRoot \"D:\\VastData\" -BackupRoot \"E:\\VastBackups\" -ForceClose -NonInteractive");
    println!();
    println!(
        "If --manifest-url is omitted, {MANIFEST_ENV} is used, then a local release Downloads\\update-manifest.json, then {}.",
        release.manifest_url
    );
}

// ---------------------------------------------------------------- log

struct Logger {
    path: PathBuf,
    file: Mutex<File>,
}

impl Logger {
    fn open(path: PathBuf) -> io::Result<Self> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let file = OpenOptions::new().create(true).append(true).open(&path)?;
        Ok(Self { path, file: Mutex::new(file) })
    }

    fn write(&self, level: &str, message: &str) {
        let line = format!("[{}] [{level}] {message}", common::local_timestamp());
        let _ = self.file.lock().unwrap().write_all(format!("{line}\r\n").as_bytes());
        println!("{line}");
    }

    fn info(&self, message: impl AsRef<str>) {
        self.write("INFO", message.as_ref());
    }

    fn warn(&self, message: impl AsRef<str>) {
        self.write("WARN", message.as_ref());
    }
}

// ---------------------------------------------------------------- locations

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Location {
    Remote(String),
    Local(PathBuf),
}

impl Location {
    fn display(&self) -> String {
        match self {
            Location::Remote(url) => url.clone(),
            Location::Local(path) => path.display().to_string(),
        }
    }

    /// The final path segment, used to name the downloaded package.
    fn file_name(&self) -> String {
        match self {
            Location::Remote(url) => {
                let path = url.split(['?', '#']).next().unwrap_or_default();
                path.rsplit('/').next().unwrap_or_default().to_string()
            }
            Location::Local(path) => path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default(),
        }
    }
}

fn has_scheme(text: &str, scheme: &str) -> bool {
    text.len() > scheme.len() && text[..scheme.len()].eq_ignore_ascii_case(scheme)
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && index + 2 < bytes.len()
            && let Ok(byte) = u8::from_str_radix(&text[index + 1..index + 3], 16)
        {
            decoded.push(byte);
            index += 3;
            continue;
        }
        decoded.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

/// Lexically resolves `.` and `..` like `Path.GetFullPath`.
fn normalise(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                result.pop();
            }
            other => result.push(other),
        }
    }
    result
}

fn absolute(path: &Path) -> PathBuf {
    normalise(&std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf()))
}

fn join_url(base: &str, relative: &str) -> String {
    let base = base.split(['?', '#']).next().unwrap_or_default();
    let scheme_end = base.find("://").map(|index| index + 3).unwrap_or(0);
    let authority_end = base[scheme_end..].find('/').map(|index| scheme_end + index).unwrap_or(base.len());
    if let Some(rest) = relative.strip_prefix("//") {
        return format!("{}{rest}", &base[..scheme_end]);
    }
    let (root, path) = if relative.starts_with('/') {
        (&base[..authority_end], relative.to_string())
    } else {
        let directory = base[authority_end..].rfind('/').map(|index| &base[authority_end..=authority_end + index]).unwrap_or("/");
        (&base[..authority_end], format!("{directory}{relative}"))
    };
    let (path, suffix) = match path.find(['?', '#']) {
        Some(index) => (path[..index].to_string(), path[index..].to_string()),
        None => (path, String::new()),
    };
    let mut segments: Vec<&str> = Vec::new();
    let parts: Vec<&str> = path.split('/').collect();
    for (index, segment) in parts.iter().enumerate() {
        match *segment {
            "." => {
                if index == parts.len() - 1 {
                    segments.push("");
                }
            }
            ".." => {
                if segments.len() > 1 {
                    segments.pop();
                }
                if index == parts.len() - 1 {
                    segments.push("");
                }
            }
            other => segments.push(other),
        }
    }
    format!("{root}{}{suffix}", segments.join("/"))
}

/// `ResourceLocation.Resolve`: an absolute URL or path, or one relative to `base`.
pub fn resolve(raw: &str, base: Option<&Location>) -> Location {
    let raw = raw.trim();
    if has_scheme(raw, "https://") || has_scheme(raw, "http://") {
        return Location::Remote(raw.to_string());
    }
    if has_scheme(raw, "file:") {
        let rest = &raw[5..];
        let path = if let Some(local) = rest.strip_prefix("///") {
            local.to_string()
        } else if let Some(share) = rest.strip_prefix("//") {
            format!("//{share}")
        } else {
            rest.to_string()
        };
        return Location::Local(absolute(Path::new(&percent_decode(&path).replace('/', "\\"))));
    }
    let path = Path::new(raw);
    if path.is_absolute() {
        return Location::Local(absolute(path));
    }
    match base {
        Some(Location::Remote(url)) => Location::Remote(join_url(url, &raw.replace('\\', "/"))),
        Some(Location::Local(base)) => {
            let parent = if base.is_file() { base.parent().unwrap_or(base) } else { base };
            Location::Local(absolute(&parent.join(path)))
        }
        None => Location::Local(absolute(path)),
    }
}

fn find_local_manifest() -> Option<PathBuf> {
    let base = std::env::current_exe().ok().and_then(|exe| exe.parent().map(Path::to_path_buf)).unwrap_or_default();
    let current = std::env::current_dir().unwrap_or_default();
    [
        base.join("update-manifest.json"),
        base.join("Downloads\\update-manifest.json"),
        base.join("..\\Downloads\\update-manifest.json"),
        current.join("update-manifest.json"),
        current.join("Downloads\\update-manifest.json"),
        current.join("release\\Downloads\\update-manifest.json"),
    ]
    .into_iter()
    .map(|candidate| absolute(&candidate))
    .find(|candidate| candidate.is_file())
}

fn manifest_location(options: &Options, release: &Release, log: &Logger) -> String {
    if let Some(url) = options.manifest_url.as_deref().filter(|url| !url.trim().is_empty()) {
        return url.to_string();
    }
    if let Ok(url) = std::env::var(MANIFEST_ENV)
        && !url.trim().is_empty()
    {
        return url;
    }
    if let Some(local) = find_local_manifest() {
        log.info(format!("Using local release manifest: {}", local.display()));
        return local.to_string_lossy().into_owned();
    }
    release.manifest_url.to_string()
}

// ---------------------------------------------------------------- manifest

#[derive(Deserialize, Default, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct Package {
    pub url: String,
    pub sha256: String,
    pub size: i64,
    pub entrypoint: String,
    pub config_path: String,
    pub payload_path: String,
}

#[derive(Deserialize, Default, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct Manifest {
    pub version: String,
    pub signature_policy: String,
    pub package: Option<Package>,
}

fn agent(release: &Release) -> String {
    format!("VastUpdater/{}", release.version)
}

fn load_manifest(location: &Location, release: &Release, log: &Logger) -> Result<Manifest> {
    let bytes = match location {
        Location::Local(path) => fs::read(path)?,
        Location::Remote(url) => {
            let mut body = Vec::new();
            win::http_get(url, &agent(release), &mut |_| {}, &mut |chunk| {
                body.extend_from_slice(chunk);
                Ok(())
            })?;
            body
        }
    };
    let text = String::from_utf8_lossy(&bytes);
    let manifest: Manifest = serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|error| fail(format!("Could not parse update manifest: {error}")))?;
    log.info(format!("Manifest version: {}", manifest.version));
    Ok(manifest)
}

// ---------------------------------------------------------------- download

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Copies or downloads `location` to `destination`; returns its size and SHA-256.
fn download(location: &Location, destination: &Path, release: &Release, log: &Logger) -> Result<(u64, String)> {
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut output = io::BufWriter::with_capacity(1 << 20, File::create(destination)?);
    let mut hasher = Sha256::new();
    let mut written = 0u64;
    match location {
        Location::Local(path) => {
            log.info(format!("Copying local update package to: {}", destination.display()));
            let mut input = File::open(path)?;
            let mut buffer = vec![0u8; 1 << 20];
            loop {
                let read = input.read(&mut buffer)?;
                if read == 0 {
                    break;
                }
                hasher.update(&buffer[..read]);
                output.write_all(&buffer[..read])?;
                written += read as u64;
            }
        }
        Location::Remote(url) => {
            log.info(format!("Downloading update package to: {}", destination.display()));
            let total = std::cell::Cell::new(None);
            let mut last_percent: i64 = -1;
            win::http_get(url, &agent(release), &mut |length| total.set(length.filter(|length| *length > 0)), &mut |chunk| {
                hasher.update(chunk);
                output.write_all(chunk)?;
                written += chunk.len() as u64;
                if let Some(total) = total.get() {
                    let percent = (written.saturating_mul(100) / total).min(100) as i64;
                    if percent >= last_percent + 10 || (percent == 100 && last_percent != 100) {
                        last_percent = percent;
                        log.info(format!("Download progress: {percent}%"));
                    }
                }
                Ok(())
            })?;
        }
    }
    output.into_inner().map_err(|error| error.into_error())?.sync_all()?;
    Ok((written, hex(&hasher.finalize())))
}

// ---------------------------------------------------------------- extraction

fn unsafe_segment(segment: &str) -> bool {
    if segment == "." || segment == ".." || segment.ends_with('.') || segment.ends_with(' ') {
        return true;
    }
    if segment.chars().any(|c| (c as u32) < 32 || matches!(c, '"' | '<' | '>' | '|' | ':' | '*' | '?' | '\\' | '/')) {
        return true;
    }
    let stem = segment.split('.').next().unwrap_or_default().to_ascii_uppercase();
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4 && (stem.starts_with("COM") || stem.starts_with("LPT")) && matches!(stem.as_bytes()[3], b'1'..=b'9'))
}

struct Entry {
    index: usize,
    target: PathBuf,
    size: u64,
}

fn ensure_no_reparse_parents(root: &Path, directory: &Path) -> Result<()> {
    let mut cursor = Some(directory);
    while let Some(current) = cursor {
        let metadata = fs::symlink_metadata(current)?;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(fail("Update extraction parent is a reparse point."));
        }
        if current == root {
            return Ok(());
        }
        cursor = current.parent();
    }
    Err(fail("Update extraction parent escaped its destination."))
}

/// `ExtractUpdateBundle`: every entry is validated before anything is written;
/// links, device names, traversal, duplicates and oversized archives are refused.
pub fn extract(package: &Path, destination: &Path) -> Result<usize> {
    let root = absolute(destination);
    let root_key = format!("{}\\", root.to_string_lossy().trim_end_matches('\\').to_lowercase());
    let mut archive = zip::ZipArchive::new(File::open(package)?)?;
    let mut seen = HashSet::new();
    let mut directories = vec![root.clone()];
    let mut files = Vec::new();
    let mut expanded = 0u64;
    for index in 0..archive.len() {
        let entry = archive.by_index_raw(index)?;
        let raw = entry.name().map(|name| name.into_owned()).unwrap_or_else(|_| String::from_utf8_lossy(entry.name_raw()).into_owned());
        if raw.trim().is_empty() || (raw.contains('\\') && raw.contains('/')) {
            return Err(fail("Update ZIP contains an invalid path."));
        }
        let name = raw.replace('\\', "/");
        if name.starts_with('/') || Path::new(&name).has_root() || name.as_bytes().get(1) == Some(&b':') {
            return Err(fail(format!("Update ZIP contains an unsafe path: {name}")));
        }
        let segments: Vec<&str> = name.split('/').filter(|segment| !segment.is_empty()).collect();
        if segments.iter().any(|segment| unsafe_segment(segment)) {
            return Err(fail(format!("Update ZIP contains path traversal or an unsafe Windows name: {name}")));
        }
        if !seen.insert(name.to_lowercase()) {
            return Err(fail(format!("Update ZIP contains a duplicate path: {name}")));
        }
        let directory = name.ends_with('/');
        let attributes = entry.external_attributes();
        let unix_type = (attributes >> 16) & 0xF000;
        if unix_type != 0 && unix_type != 0x8000 && !(directory && unix_type == 0x4000) {
            return Err(fail(format!("Update ZIP contains a link or special file: {name}")));
        }
        if attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(fail(format!("Update ZIP contains a Windows reparse-point entry: {name}")));
        }
        let target = segments.iter().fold(root.clone(), |path, segment| path.join(segment));
        if !target.to_string_lossy().to_lowercase().starts_with(&root_key) {
            return Err(fail("Update ZIP extraction escaped its destination."));
        }
        if directory {
            directories.push(target);
            continue;
        }
        if entry.size() > MAX_ENTRY_BYTES {
            return Err(fail(format!("Update ZIP contains an oversized file: {name}")));
        }
        expanded += entry.size();
        if files.len() + 1 > MAX_FILES || expanded > MAX_EXPANDED_BYTES {
            return Err(fail("Update ZIP exceeds safe extraction limits."));
        }
        if let Some(parent) = target.parent() {
            directories.push(parent.to_path_buf());
        }
        files.push(Entry { index, target, size: entry.size() });
    }
    directories.sort();
    directories.dedup();
    for directory in &directories {
        fs::create_dir_all(directory)?;
        ensure_no_reparse_parents(&root, directory)?;
    }
    files.par_iter().try_for_each_init(
        || zip::ZipArchive::new(File::open(package)?).map_err(Into::into),
        |archive: &mut Result<zip::ZipArchive<File>>, entry| -> Result<()> {
            let archive = archive.as_mut().map_err(|error| fail(error.to_string()))?;
            let mut input = archive.by_index(entry.index)?;
            let mut output = OpenOptions::new().write(true).create_new(true).open(&entry.target)?;
            let mut buffer = vec![0u8; 256 * 1024];
            let mut written = 0u64;
            loop {
                let read = input.read(&mut buffer)?;
                if read == 0 {
                    break;
                }
                written += read as u64;
                if written > entry.size {
                    return Err(fail(format!("Update ZIP entry is larger than its header says: {}", entry.target.display())));
                }
                output.write_all(&buffer[..read])?;
            }
            if written != entry.size {
                return Err(fail(format!("Update ZIP entry is truncated: {}", entry.target.display())));
            }
            Ok(())
        },
    )?;
    Ok(files.len())
}

fn bundle_path(root: &Path, relative: &str, fallback: &str, must_exist: bool) -> Result<PathBuf> {
    let raw = if relative.trim().is_empty() { fallback } else { relative };
    let combined = absolute(&root.join(raw.replace('/', "\\")));
    let root_key = format!("{}\\", absolute(root).to_string_lossy().trim_end_matches('\\').to_lowercase());
    if !combined.to_string_lossy().to_lowercase().starts_with(&root_key) {
        return Err(fail(format!("Manifest path escapes the update bundle: {raw}")));
    }
    if must_exist && !combined.exists() {
        return Err(fail(format!("Downloaded update bundle is incomplete. Missing: {raw}")));
    }
    Ok(combined)
}

// ---------------------------------------------------------------- update

fn verify_signature(executable: &Path, expected: &str, log: &Logger) -> Result<()> {
    if expected.trim().is_empty() {
        return Err(fail("Signed updater has no compiled expected signer subject."));
    }
    if !executable.is_file() {
        return Err(fail("Signed updater payload is missing Vast.exe."));
    }
    let subject = win::authenticode_signer(executable).map_err(|status| fail(format!("Update payload signature verification failed: Invalid Authenticode status: {status}")))?;
    // PowerShell's `-like "*subject*"`: case-insensitive containment.
    if !subject.to_lowercase().contains(&expected.to_lowercase()) {
        return Err(fail(format!("Update payload signature verification failed: Unexpected Authenticode signer: {subject}")));
    }
    log.info(format!("Verified update payload signer: {subject}"));
    Ok(())
}

fn updater_options(options: &Options, release: &Release, payload: &Path, config: &Path) -> Result<standalone::Options> {
    let parsed = Arguments::parse(options.updater.iter().cloned(), &["forceclose", "noninteractive", "dryrun"])?;
    for fixed in ["targetversion", "payloadpath", "configpath"] {
        if parsed.value(fixed).is_some() {
            return Err(fail(format!("-{fixed} is set by this updater and cannot be passed through.")));
        }
    }
    let text = |name: &str| parsed.value(name).unwrap_or_default().to_string();
    Ok(standalone::Options {
        install_path: text("installpath"),
        payload_path: payload.to_string_lossy().into_owned(),
        user_data_root: text("userdataroot"),
        backup_root: text("backuproot"),
        config_path: config.to_string_lossy().into_owned(),
        log_path: text("logpath"),
        target_version: release.version.to_string(),
        target_channel: text("targetchannel"),
        force_close: parsed.flag("forceclose"),
        non_interactive: true,
        dry_run: parsed.flag("dryrun"),
        result_path: String::new(),
    })
}

fn update(options: &Options, release: &Release, log: &Logger) -> Result<String> {
    log.info(format!("Starting Vast Browser single-file updater {}.", release.version));
    let raw_location = manifest_location(options, release, log);
    log.info(format!("Manifest: {raw_location}"));
    let manifest_location = resolve(&raw_location, None);
    let manifest = load_manifest(&manifest_location, release, log)?;
    if !manifest.version.eq_ignore_ascii_case(release.version) {
        return Err(fail(format!("Manifest targets version '{}', but this updater targets '{}'.", manifest.version, release.version)));
    }
    if manifest.signature_policy != release.signature_policy {
        return Err(fail(format!("Manifest signature policy '{}' does not match updater policy '{}'.", manifest.signature_policy, release.signature_policy)));
    }

    let download_root = match &options.download_directory {
        Some(directory) => PathBuf::from(directory),
        None => {
            let local = std::env::var("LOCALAPPDATA").map_err(|_| fail("LOCALAPPDATA is not set."))?;
            PathBuf::from(local).join("Vast\\UpdaterDownloads").join(release.version).join(time::utc_now().format_compact())
        }
    };
    fs::create_dir_all(&download_root)?;

    let package = manifest.package.as_ref();
    let package_url = options.package_url.clone().or_else(|| package.map(|package| package.url.clone())).unwrap_or_default();
    if package_url.trim().is_empty() {
        return Err(fail("Update manifest is missing package.url."));
    }
    let package_location = resolve(&package_url, Some(&manifest_location));
    let mut package_name = package_location.file_name();
    if package_name.trim().is_empty() {
        package_name = format!("Vast-{}-update.zip", release.version);
    }
    let package_path = download_root.join(package_name);
    log.info(format!("Package: {}", package_location.display()));
    let (size, sha256) = download(&package_location, &package_path, release, log)?;

    let expected_size = package.map(|package| package.size).unwrap_or(0);
    if expected_size <= 0 || size != expected_size as u64 {
        return Err(fail(format!("Downloaded package size mismatch. Expected {expected_size}, got {size}.")));
    }
    let expected_hash = package.map(|package| package.sha256.trim().to_string()).unwrap_or_default();
    if expected_hash.is_empty() {
        return Err(fail("Update manifest is missing package.sha256."));
    }
    log.info(format!("Package SHA256: {sha256}"));
    if !sha256.eq_ignore_ascii_case(&expected_hash) {
        return Err(fail(format!("Downloaded package hash mismatch. Expected {expected_hash}, got {sha256}.")));
    }

    let extract_path = download_root.join("bundle");
    if extract_path.exists() {
        fs::remove_dir_all(&extract_path)?;
    }
    fs::create_dir_all(&extract_path)?;
    log.info(format!("Extracting update bundle to: {}", extract_path.display()));
    let extracted = extract(&package_path, &extract_path)?;
    log.info(format!("Extracted {extracted} files."));

    let config = bundle_path(&extract_path, package.map(|package| package.config_path.as_str()).unwrap_or_default(), "Updater\\updater.config.json", false)?;
    let payload_fallback = format!("Vast-{}\\win-unpacked", release.version);
    let payload = bundle_path(&extract_path, package.map(|package| package.payload_path.as_str()).unwrap_or_default(), &payload_fallback, true)?;

    if release.signature_policy == "authenticode-signed" {
        verify_signature(&payload.join("Vast.exe"), release.signer_subject, log)?;
    }

    let updater = updater_options(options, release, &payload, &config)?;
    log.info("Applying the update.");
    let outcome = match standalone::update(&updater) {
        Ok(outcome) => outcome,
        Err(error) => {
            common::log("ERROR", format!("Update failed: {error}"));
            if let Some(path) = common::log_path() {
                log.info(format!("Updater log: {}", path.display()));
            }
            return Err(error);
        }
    };
    log.info(format!("Updater result: {}.", outcome.status));
    if let Some(backup) = &outcome.backup_path {
        log.info(format!("Backup created at: {backup}"));
    }
    log.info(format!("Updater log: {}", outcome.log_path));

    if !options.keep_downloads
        && let Err(error) = fs::remove_dir_all(&download_root)
    {
        log.warn(format!("Could not remove temporary download folder '{}': {error}", download_root.display()));
    }
    Ok(match outcome.status.as_str() {
        "DryRun" => format!("Vast Browser dry run completed for version {}. No files were changed.", release.version),
        "AlreadyCurrent" => format!("Vast Browser is already version {}. No update was needed.", release.version),
        _ => format!("Vast Browser updated successfully to version {}.", release.version),
    })
}

fn wait_if_interactive(options: &Options) {
    if options.non_interactive || !io::stdin().is_terminal() {
        return;
    }
    println!();
    println!("Press Enter to close.");
    let mut line = String::new();
    let _ = io::stdin().read_line(&mut line);
}

pub fn run(release: &Release, arguments: &[String]) -> i32 {
    if release.version.is_empty() || release.manifest_url.is_empty() || release.signature_policy.is_empty() {
        eprintln!("This updater was built without release information.");
        return 2;
    }
    let options = match Options::parse(arguments) {
        Ok(options) => options,
        Err(message) => {
            eprintln!("{message}");
            return 2;
        }
    };
    if options.show_help {
        print_help(release);
        return 0;
    }
    let log_path = match &options.log_path {
        Some(path) if !path.trim().is_empty() => PathBuf::from(path),
        _ => PathBuf::from(std::env::var("LOCALAPPDATA").unwrap_or_default()).join("Vast\\UpdaterLogs").join(format!("VastUpdaterBootstrapper-{}.log", release.version)),
    };
    let log = match Logger::open(log_path) {
        Ok(log) => log,
        Err(error) => {
            eprintln!("Could not open the updater log: {error}");
            return 1;
        }
    };
    let code = match update(&options, release, &log) {
        Ok(message) => {
            log.write("SUCCESS", &message);
            println!();
            println!("{message}");
            println!("Bootstrapper log: {}", log.path.display());
            0
        }
        Err(error) => {
            log.write("ERROR", &error.to_string());
            println!();
            println!("Vast Browser update failed.");
            println!("{error}");
            println!("Bootstrapper log: {}", log.path.display());
            1
        }
    };
    wait_if_interactive(&options);
    code
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn options_match_the_dotnet_bootstrapper() {
        let arguments: Vec<String> =
            ["--manifest-url", "C:\\m.json", "--install-path", "D:\\Vast", "--non-interactive", "-DryRun", "-LogPath", "x.log"].map(String::from).to_vec();
        let options = Options::parse(&arguments).unwrap();
        assert_eq!(options.manifest_url.as_deref(), Some("C:\\m.json"));
        assert!(options.non_interactive && options.dry_run);
        assert_eq!(options.updater, ["-InstallPath", "D:\\Vast", "-NonInteractive", "-DryRun", "-LogPath", "x.log"]);
        assert!(Options::parse(&["--install-path".into(), "-x".into()]).is_err(), "a value cannot look like an option");
    }

    #[test]
    fn locations_resolve_like_dotnet_uris() {
        let manifest = resolve("https://github.com/o/r/releases/download/v1.2.3/update-manifest.json", None);
        assert_eq!(resolve("Vast-1.2.3-update.zip", Some(&manifest)), Location::Remote("https://github.com/o/r/releases/download/v1.2.3/Vast-1.2.3-update.zip".into()));
        assert_eq!(resolve("../v1/x.zip", Some(&manifest)), Location::Remote("https://github.com/o/r/releases/download/v1/x.zip".into()));
        assert_eq!(resolve("/a/b.zip", Some(&manifest)), Location::Remote("https://github.com/a/b.zip".into()));
        assert_eq!(resolve("file:///C:/A%20B/m.json", None), Location::Local(PathBuf::from("C:\\A B\\m.json")));
        assert_eq!(resolve("C:\\R\\Downloads\\..\\m.json", None), Location::Local(PathBuf::from("C:\\R\\m.json")));
        assert_eq!(resolve("p.zip", Some(&Location::Local(PathBuf::from("C:\\R\\Downloads")))), Location::Local(PathBuf::from("C:\\R\\Downloads\\p.zip")));
        assert_eq!(manifest.file_name(), "update-manifest.json");
    }

    #[test]
    fn unsafe_names_are_refused() {
        for name in ["..", ".", "a.", "a ", "CON", "con.txt", "COM1", "lpt9.log", "a:b", "a*b", "a\u{1}"] {
            assert!(unsafe_segment(name), "{name}");
        }
        for name in ["Vast.exe", "COM", "COM10", "console.txt", "resources", "app.asar"] {
            assert!(!unsafe_segment(name), "{name}");
        }
    }

    fn zip_of(entries: &[(&str, &[u8])], path: &Path) {
        let mut writer = zip::ZipWriter::new(File::create(path).unwrap());
        for (name, data) in entries {
            if name.ends_with('/') {
                writer.add_directory(*name, zip::write::SimpleFileOptions::default()).unwrap();
            } else {
                writer.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
                writer.write_all(data).unwrap();
            }
        }
        writer.finish().unwrap();
    }

    #[test]
    fn bundles_extract_and_hostile_archives_are_refused() {
        let root = std::env::temp_dir().join(format!("vast-bootstrap-zip-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let good = root.join("good.zip");
        zip_of(&[("Updater/", b""), ("Updater/updater.config.json", b"{}"), ("Vast-1.0.0/win-unpacked/Vast.exe", b"exe")], &good);
        let out = root.join("out");
        fs::create_dir_all(&out).unwrap();
        assert_eq!(extract(&good, &out).unwrap(), 2);
        assert_eq!(fs::read(out.join("Vast-1.0.0\\win-unpacked\\Vast.exe")).unwrap(), b"exe");
        for (index, name) in ["../evil.txt", "a/../../evil.txt", "CON/x", "C:/x", "a\\b/c"].iter().enumerate() {
            let bad = root.join(format!("bad{index}.zip"));
            zip_of(&[(name, b"x")], &bad);
            let target = root.join(format!("bad{index}"));
            fs::create_dir_all(&target).unwrap();
            assert!(extract(&bad, &target).is_err(), "{name}");
            assert!(!root.join("evil.txt").exists());
        }
        let duplicate = root.join("dup.zip");
        let mut writer = zip::ZipWriter::new(File::create(&duplicate).unwrap());
        writer.start_file("a.txt", zip::write::SimpleFileOptions::default()).unwrap();
        writer.start_file("A.TXT", zip::write::SimpleFileOptions::default()).unwrap();
        writer.finish().unwrap();
        fs::create_dir_all(root.join("dup")).unwrap();
        assert!(extract(&duplicate, &root.join("dup")).is_err());
        let _ = fs::remove_dir_all(&root);
    }
}
