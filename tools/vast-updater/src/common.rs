use std::{
    cmp::Ordering,
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Component, Path, PathBuf},
    sync::Mutex,
    time::SystemTime,
};

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

pub fn fail(message: impl Into<String>) -> Box<dyn std::error::Error + Send + Sync> {
    message.into().into()
}

// ---------------------------------------------------------------- logging

static LOG: Mutex<Option<PathBuf>> = Mutex::new(None);

pub fn init_log(path: &Path) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    OpenOptions::new().create(true).append(true).open(path)?;
    *LOG.lock().unwrap() = Some(path.to_path_buf());
    Ok(())
}

pub fn log_path() -> Option<PathBuf> {
    LOG.lock().unwrap().clone()
}

/// Same line format as the PowerShell updater, so existing log readers keep working.
pub fn log(level: &str, message: impl AsRef<str>) {
    let line = format!("[{}] [{}] {}\r\n", local_timestamp(), level.to_ascii_uppercase(), message.as_ref());
    let guard = LOG.lock().unwrap();
    if let Some(path) = guard.as_ref()
        && let Err(error) = OpenOptions::new().create(true).append(true).open(path).and_then(|mut file| file.write_all(line.as_bytes()))
    {
        eprintln!("Could not write Vast updater log '{}': {error}", path.display());
    }
}

pub fn info(message: impl AsRef<str>) {
    log("INFO", message);
}

pub fn warn(message: impl AsRef<str>) {
    log("WARN", message);
}

/// Local wall-clock time `yyyy-MM-dd HH:mm:ss.fff`.
pub fn local_timestamp() -> String {
    crate::time::local_now().format_log()
}

// ---------------------------------------------------------------- versions

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SemVer {
    major: u64,
    minor: u64,
    patch: u64,
    pre: Vec<String>,
}

fn numeric(part: &str) -> Option<u64> {
    if part.is_empty() || (part.len() > 1 && part.starts_with('0')) || !part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    part.parse().ok()
}

fn identifiers_valid(text: &str) -> bool {
    !text.is_empty() && text.split('.').all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
}

impl SemVer {
    /// Strict SemVer 2.0 (the same expression as `ConvertTo-VastSemVer`).
    pub fn parse(text: &str) -> Option<Self> {
        let (core_and_pre, build) = match text.split_once('+') {
            Some((left, build)) => (left, Some(build)),
            None => (text, None),
        };
        if build.is_some_and(|build| !identifiers_valid(build)) {
            return None;
        }
        let (core, pre) = match core_and_pre.split_once('-') {
            Some((core, pre)) => (core, Some(pre)),
            None => (core_and_pre, None),
        };
        if pre.is_some_and(|pre| !identifiers_valid(pre)) {
            return None;
        }
        let mut parts = core.split('.');
        let (major, minor, patch) = (numeric(parts.next()?)?, numeric(parts.next()?)?, numeric(parts.next()?)?);
        if parts.next().is_some() {
            return None;
        }
        Some(Self { major, minor, patch, pre: pre.map(|pre| pre.split('.').map(str::to_owned).collect()).unwrap_or_default() })
    }

    pub fn major(&self) -> u64 {
        self.major
    }
}

/// `Compare-VastSemVer`: numeric identifiers compare as signed 64-bit numbers,
/// numeric before alphanumeric, then ordinal string order.
pub fn compare_versions(left: &str, right: &str) -> Result<Ordering> {
    let parse = |text: &str| SemVer::parse(text).ok_or_else(|| fail(format!("Invalid Vast semantic version '{text}'.")));
    let (left, right) = (parse(left)?, parse(right)?);
    let core = (left.major, left.minor, left.patch).cmp(&(right.major, right.minor, right.patch));
    if core != Ordering::Equal {
        return Ok(core);
    }
    match (left.pre.is_empty(), right.pre.is_empty()) {
        (true, true) => return Ok(Ordering::Equal),
        (true, false) => return Ok(Ordering::Greater),
        (false, true) => return Ok(Ordering::Less),
        _ => {}
    }
    for index in 0..left.pre.len().max(right.pre.len()) {
        let (Some(a), Some(b)) = (left.pre.get(index), right.pre.get(index)) else {
            return Ok(if index >= left.pre.len() { Ordering::Less } else { Ordering::Greater });
        };
        let ordering = match (a.parse::<i64>(), b.parse::<i64>()) {
            (Ok(a), Ok(b)) => a.cmp(&b),
            (Ok(_), Err(_)) => Ordering::Less,
            (Err(_), Ok(_)) => Ordering::Greater,
            _ => a.as_bytes().cmp(b.as_bytes()),
        };
        if ordering != Ordering::Equal {
            return Ok(ordering);
        }
    }
    Ok(Ordering::Equal)
}

/// `Select-VastApplicationVersion`: the first valid SemVer below major 20
/// (Electron's own version resources start at 20+).
pub fn select_application_version<'a>(candidates: impl IntoIterator<Item = &'a str>) -> Option<String> {
    for candidate in candidates {
        let candidate = candidate.trim();
        let Some(version) = SemVer::parse(candidate) else { continue };
        if version.major() >= 20 {
            warn(format!("Ignoring runtime version '{candidate}' while detecting Vast app version."));
            continue;
        }
        return Some(candidate.to_string());
    }
    None
}

// ---------------------------------------------------------------- paths

/// `%VAR%` expansion with the process environment (`ExpandEnvironmentVariables`).
pub fn expand_env(text: &str) -> String {
    let mut result = String::new();
    let mut rest = text;
    while let Some(start) = rest.find('%') {
        result.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        match after.find('%') {
            Some(end) if end > 0 => {
                let name = &after[..end];
                match std::env::var(name) {
                    Ok(value) => result.push_str(&value),
                    Err(_) => {
                        result.push('%');
                        result.push_str(name);
                        result.push('%');
                    }
                }
                rest = &after[end + 1..];
            }
            _ => {
                result.push('%');
                rest = after;
            }
        }
    }
    result.push_str(rest);
    result
}

/// Absolute, normalised path with no trailing separator, for comparisons.
pub fn path_key(path: &Path) -> String {
    let absolute = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    let mut text = absolute.to_string_lossy().replace('/', "\\");
    if let Some(stripped) = text.strip_prefix("\\\\?\\") {
        text = stripped.to_string();
    }
    while text.len() > 3 && text.ends_with('\\') {
        text.pop();
    }
    text.to_lowercase()
}

pub fn same_path(left: &Path, right: &Path) -> bool {
    path_key(left) == path_key(right)
}

/// Resolves an existing path like `Resolve-Path`, without the `\\?\` prefix.
pub fn resolve_existing(path: &Path) -> io::Result<PathBuf> {
    let resolved = fs::canonicalize(path)?;
    let text = resolved.to_string_lossy();
    Ok(match text.strip_prefix("\\\\?\\UNC\\") {
        Some(unc) => PathBuf::from(format!("\\\\{unc}")),
        None => PathBuf::from(text.strip_prefix("\\\\?\\").unwrap_or(&text)),
    })
}

/// A relative archive or payload path that cannot escape its root.
pub fn safe_relative(name: &str) -> Option<PathBuf> {
    let normalised = name.replace('/', "\\");
    if normalised.is_empty() || normalised.contains(':') || normalised.starts_with('\\') {
        return None;
    }
    let path = PathBuf::from(&normalised);
    path.components().all(|part| matches!(part, Component::Normal(_))).then_some(path)
}

pub fn relative_key(path: &Path) -> String {
    path.to_string_lossy().replace('/', "\\").to_lowercase()
}

pub fn modified_ticks(metadata: &fs::Metadata) -> u128 {
    metadata.modified().ok().and_then(|time| time.duration_since(SystemTime::UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos())
}

/// Writes a file atomically (temporary file, flush, rename).
pub fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let temporary = path.with_extension(format!("{}.tmp", std::process::id()));
    {
        let mut file = fs::File::create(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
    }
    fs::rename(&temporary, path).inspect_err(|_| {
        let _ = fs::remove_file(&temporary);
    })
}

/// Reads text written by either PowerShell (UTF-8 BOM) or Node.
pub fn read_text(path: &Path) -> io::Result<String> {
    let text = fs::read_to_string(path)?;
    Ok(text.strip_prefix('\u{feff}').map(str::to_owned).unwrap_or(text))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_order_matches_powershell() {
        let ordered = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0"];
        for pair in ordered.windows(2) {
            assert_eq!(compare_versions(pair[0], pair[1]).unwrap(), Ordering::Less, "{pair:?}");
            assert_eq!(compare_versions(pair[1], pair[0]).unwrap(), Ordering::Greater, "{pair:?}");
        }
        assert_eq!(compare_versions("1.2.3+build", "1.2.3").unwrap(), Ordering::Equal);
        assert!(compare_versions("1.2", "1.2.3").is_err());
        assert!(compare_versions("01.2.3", "1.2.3").is_err());
    }

    #[test]
    fn application_version_skips_runtime_versions() {
        assert_eq!(select_application_version(["", "41.0.0", "1.2.3", "1.2.4"]).as_deref(), Some("1.2.3"));
        assert_eq!(select_application_version(["1.2.3.0"]), None);
    }

    #[test]
    fn relative_paths_cannot_escape() {
        assert!(safe_relative("resources/app.asar").is_some());
        for bad in ["", "..\\x", "a/../../x", "C:\\x", "\\x", "a:b"] {
            assert!(safe_relative(bad).is_none(), "{bad}");
        }
    }

    #[test]
    #[allow(unsafe_code)]
    fn environment_expansion() {
        unsafe { std::env::set_var("VAST_UPDATER_TEST_VAR", "value") };
        assert_eq!(expand_env("%VAST_UPDATER_TEST_VAR%\\x"), "value\\x");
        assert_eq!(expand_env("%VAST_UPDATER_MISSING%\\x"), "%VAST_UPDATER_MISSING%\\x");
        assert_eq!(expand_env("100%"), "100%");
    }
}
