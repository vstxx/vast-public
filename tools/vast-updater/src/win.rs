//! The only module with `unsafe`: thin, checked wrappers over Win32 APIs.
#![allow(unsafe_code)]

use std::{
    ffi::{OsStr, OsString, c_void},
    fs::{File, OpenOptions},
    io,
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::OpenOptionsExt,
    },
    path::{Path, PathBuf},
    ptr::{null, null_mut},
    time::Duration,
};
use windows_sys::Win32::{
    Foundation::{
        CloseHandle, ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_SUCCESS, HANDLE, HWND, LPARAM,
        WAIT_OBJECT_0, WAIT_TIMEOUT,
    },
    Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW},
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
            TH32CS_SNAPPROCESS,
        },
        Registry::{
            HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_SET_VALUE,
            KEY_WOW64_64KEY, REG_DWORD, REG_EXPAND_SZ, REG_SZ, RegCloseKey, RegEnumKeyExW,
            RegOpenKeyExW, RegQueryValueExW, RegSetValueExW,
        },
        StationsAndDesktops::{GetProcessWindowStation, GetUserObjectInformationW, UOI_FLAGS, USEROBJECTFLAGS},
        Threading::{
            GetCurrentProcess, OpenProcess, PROCESS_MODE_BACKGROUND_BEGIN, PROCESS_MODE_BACKGROUND_END,
            PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
            QueryFullProcessImageNameW, SetPriorityClass, TerminateProcess, WaitForSingleObject,
        },
    },
    UI::WindowsAndMessaging::{EnumWindows, GetWindowThreadProcessId, IsWindowVisible, PostMessageW, WM_CLOSE},
};

pub fn wide(value: impl AsRef<OsStr>) -> Vec<u16> {
    value.as_ref().encode_wide().chain(std::iter::once(0)).collect()
}

fn from_wide(buffer: &[u16]) -> String {
    let end = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
    OsString::from_wide(&buffer[..end]).to_string_lossy().into_owned()
}

struct OwnedHandle(HANDLE);
impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 as isize != -1 {
            unsafe { CloseHandle(self.0) };
        }
    }
}

// ---------------------------------------------------------------- registry

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Hive {
    CurrentUser,
    LocalMachine,
}

impl Hive {
    fn root(self) -> HKEY {
        match self {
            Hive::CurrentUser => HKEY_CURRENT_USER,
            Hive::LocalMachine => HKEY_LOCAL_MACHINE,
        }
    }
}

struct Key(HKEY);
impl Drop for Key {
    fn drop(&mut self) {
        unsafe { RegCloseKey(self.0) };
    }
}

fn open_key(hive: Hive, path: &str, access: u32) -> io::Result<Option<Key>> {
    let mut key: HKEY = null_mut();
    let status = unsafe { RegOpenKeyExW(hive.root(), wide(path).as_ptr(), 0, access | KEY_WOW64_64KEY, &mut key) };
    match status {
        ERROR_SUCCESS => Ok(Some(Key(key))),
        ERROR_FILE_NOT_FOUND => Ok(None),
        code => Err(io::Error::from_raw_os_error(code as i32)),
    }
}

/// Names of the direct subkeys of `path`, or an empty list when it is absent.
pub fn registry_subkeys(hive: Hive, path: &str) -> io::Result<Vec<String>> {
    let Some(key) = open_key(hive, path, KEY_READ)? else { return Ok(Vec::new()) };
    let mut names = Vec::new();
    for index in 0.. {
        let mut buffer = [0u16; 512];
        let mut length = buffer.len() as u32;
        let status = unsafe {
            RegEnumKeyExW(key.0, index, buffer.as_mut_ptr(), &mut length, null(), null_mut(), null_mut(), null_mut())
        };
        match status {
            ERROR_SUCCESS => names.push(from_wide(&buffer[..length as usize])),
            259 /* ERROR_NO_MORE_ITEMS */ => break,
            ERROR_MORE_DATA => continue,
            code => return Err(io::Error::from_raw_os_error(code as i32)),
        }
    }
    Ok(names)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RegValue {
    String(String),
    Dword(u32),
}

pub fn registry_value(hive: Hive, path: &str, name: &str) -> io::Result<Option<RegValue>> {
    let Some(key) = open_key(hive, path, KEY_READ)? else { return Ok(None) };
    let name = wide(name);
    let mut kind = 0u32;
    let mut size = 0u32;
    let status = unsafe { RegQueryValueExW(key.0, name.as_ptr(), null(), &mut kind, null_mut(), &mut size) };
    if status == ERROR_FILE_NOT_FOUND {
        return Ok(None);
    }
    if status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    let mut data = vec![0u8; size as usize + 4];
    size = data.len() as u32;
    let status = unsafe { RegQueryValueExW(key.0, name.as_ptr(), null(), &mut kind, data.as_mut_ptr(), &mut size) };
    if status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    data.truncate(size as usize);
    Ok(match kind {
        REG_SZ | REG_EXPAND_SZ => {
            let units: Vec<u16> = data.chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
            Some(RegValue::String(from_wide(&units)))
        }
        REG_DWORD if data.len() >= 4 => Some(RegValue::Dword(u32::from_le_bytes([data[0], data[1], data[2], data[3]]))),
        _ => None,
    })
}

pub fn registry_string(hive: Hive, path: &str, name: &str) -> String {
    match registry_value(hive, path, name) {
        Ok(Some(RegValue::String(value))) => value,
        _ => String::new(),
    }
}

pub fn set_registry_value(hive: Hive, path: &str, name: &str, value: &RegValue) -> io::Result<()> {
    let key = open_key(hive, path, KEY_SET_VALUE)?.ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "Registry key is missing."))?;
    let name = wide(name);
    let status = match value {
        RegValue::String(text) => {
            let data = wide(text);
            unsafe { RegSetValueExW(key.0, name.as_ptr(), 0, REG_SZ, data.as_ptr().cast(), (data.len() * 2) as u32) }
        }
        RegValue::Dword(number) => {
            let data = number.to_le_bytes();
            unsafe { RegSetValueExW(key.0, name.as_ptr(), 0, REG_DWORD, data.as_ptr(), 4) }
        }
    };
    if status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    Ok(())
}

pub fn delete_registry_value(hive: Hive, path: &str, name: &str) -> io::Result<()> {
    use windows_sys::Win32::System::Registry::RegDeleteValueW;
    let Some(key) = open_key(hive, path, KEY_SET_VALUE)? else { return Ok(()) };
    match unsafe { RegDeleteValueW(key.0, wide(name).as_ptr()) } {
        ERROR_SUCCESS | ERROR_FILE_NOT_FOUND => Ok(()),
        code => Err(io::Error::from_raw_os_error(code as i32)),
    }
}

pub fn create_registry_key(hive: Hive, path: &str) -> io::Result<()> {
    use windows_sys::Win32::System::Registry::RegCreateKeyExW;
    let mut key: HKEY = null_mut();
    let status = unsafe {
        RegCreateKeyExW(hive.root(), wide(path).as_ptr(), 0, null(), 0, KEY_READ | KEY_SET_VALUE | KEY_WOW64_64KEY, null(), &mut key, null_mut())
    };
    if status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    drop(Key(key));
    Ok(())
}

#[cfg(test)]
pub fn delete_registry_tree(hive: Hive, path: &str) -> io::Result<()> {
    use windows_sys::Win32::System::Registry::RegDeleteTreeW;
    let status = unsafe { RegDeleteTreeW(hive.root(), wide(path).as_ptr()) };
    match status {
        ERROR_SUCCESS | ERROR_FILE_NOT_FOUND => Ok(()),
        code => Err(io::Error::from_raw_os_error(code as i32)),
    }
}

// ---------------------------------------------------------------- processes

pub struct ProcessEntry {
    pub pid: u32,
    pub name: String,
}

pub fn processes() -> io::Result<Vec<ProcessEntry>> {
    let snapshot = OwnedHandle(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) });
    if snapshot.0 as isize == -1 {
        return Err(io::Error::last_os_error());
    }
    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
    let mut result = Vec::new();
    let mut more = unsafe { Process32FirstW(snapshot.0, &mut entry) } != 0;
    while more {
        result.push(ProcessEntry { pid: entry.th32ProcessID, name: from_wide(&entry.szExeFile) });
        more = unsafe { Process32NextW(snapshot.0, &mut entry) } != 0;
    }
    Ok(result)
}

/// Full image path, or `None` when the process is gone or protected.
pub fn process_image(pid: u32) -> Option<PathBuf> {
    let handle = OwnedHandle(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) });
    if handle.0.is_null() {
        return None;
    }
    let mut buffer = vec![0u16; 32_768];
    let mut length = buffer.len() as u32;
    if unsafe { QueryFullProcessImageNameW(handle.0, 0, buffer.as_mut_ptr(), &mut length) } == 0 {
        return None;
    }
    Some(PathBuf::from(OsString::from_wide(&buffer[..length as usize])))
}

#[derive(Debug, PartialEq, Eq)]
pub enum Wait {
    Exited,
    TimedOut,
}

/// Waits for a process. A process that cannot be opened has already exited.
pub fn wait_for_process(pid: u32, timeout: Duration) -> Wait {
    let handle = OwnedHandle(unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) });
    if handle.0.is_null() {
        return Wait::Exited;
    }
    match unsafe { WaitForSingleObject(handle.0, timeout.as_millis().min(u32::MAX as u128 - 1) as u32) } {
        WAIT_OBJECT_0 => Wait::Exited,
        WAIT_TIMEOUT => Wait::TimedOut,
        _ => Wait::Exited,
    }
}

pub fn terminate_process(pid: u32) -> io::Result<()> {
    let handle = OwnedHandle(unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid) });
    if handle.0.is_null() {
        return Err(io::Error::last_os_error());
    }
    if unsafe { TerminateProcess(handle.0, 1) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Equivalent of .NET `Process.CloseMainWindow`: posts WM_CLOSE to the
/// process's visible top-level windows. Returns whether any was found.
pub fn close_main_windows(pid: u32) -> bool {
    struct Search {
        pid: u32,
        found: bool,
    }
    unsafe extern "system" fn visit(window: HWND, data: LPARAM) -> windows_sys::core::BOOL {
        let search = unsafe { &mut *(data as *mut Search) };
        let mut owner = 0u32;
        unsafe { GetWindowThreadProcessId(window, &mut owner) };
        if owner == search.pid && unsafe { IsWindowVisible(window) } != 0 {
            unsafe { PostMessageW(window, WM_CLOSE, 0, 0) };
            search.found = true;
        }
        1
    }
    let mut search = Search { pid, found: false };
    unsafe { EnumWindows(Some(visit), &mut search as *mut Search as LPARAM) };
    search.found
}

/// Lowers CPU, I/O and memory priority so background staging never competes
/// with browsing.
pub fn enter_background_mode() {
    unsafe { SetPriorityClass(GetCurrentProcess(), PROCESS_MODE_BACKGROUND_BEGIN) };
}

/// Restores normal priority once Vast has quit and waits for this work.
pub fn leave_background_mode() {
    unsafe { SetPriorityClass(GetCurrentProcess(), PROCESS_MODE_BACKGROUND_END) };
}

/// `Environment.UserInteractive`: false for services and non-visible window stations.
pub fn user_interactive() -> bool {
    let station = unsafe { GetProcessWindowStation() };
    if station.is_null() {
        return true;
    }
    let mut flags: USEROBJECTFLAGS = unsafe { std::mem::zeroed() };
    let mut needed = 0u32;
    let ok = unsafe {
        GetUserObjectInformationW(station, UOI_FLAGS, (&mut flags as *mut USEROBJECTFLAGS).cast::<c_void>(), size_of::<USEROBJECTFLAGS>() as u32, &mut needed)
    };
    ok == 0 || flags.dwFlags & 0x0001 /* WSF_VISIBLE */ != 0
}

// ---------------------------------------------------------------- files

/// Win32 sharing violation (32) or lock violation (33).
pub fn is_sharing_violation(error: &io::Error) -> bool {
    matches!(error.raw_os_error(), Some(32) | Some(33))
}

/// Opens a file so that no other process can read, write or delete it.
pub fn open_exclusive(path: &Path, create: bool) -> io::Result<File> {
    OpenOptions::new().read(true).write(true).create(create).share_mode(0).open(path)
}

/// True when another handle prevents this kind of open.
pub fn file_busy(path: &Path, share: u32, write: bool) -> bool {
    match OpenOptions::new().read(true).write(write).share_mode(share).open(path) {
        Ok(_) => false,
        Err(error) => is_sharing_violation(&error),
    }
}

/// The ProductVersion and FileVersion strings from a PE version resource.
pub fn file_version_strings(path: &Path) -> Vec<String> {
    let name = wide(path);
    let mut ignored = 0u32;
    let size = unsafe { GetFileVersionInfoSizeW(name.as_ptr(), &mut ignored) };
    if size == 0 {
        return Vec::new();
    }
    let mut data = vec![0u8; size as usize];
    if unsafe { GetFileVersionInfoW(name.as_ptr(), 0, size, data.as_mut_ptr().cast()) } == 0 {
        return Vec::new();
    }
    let query = |sub: &str| -> Option<(*const c_void, u32)> {
        let mut pointer: *mut c_void = null_mut();
        let mut length = 0u32;
        let ok = unsafe { VerQueryValueW(data.as_ptr().cast(), wide(sub).as_ptr(), &mut pointer, &mut length) };
        (ok != 0 && !pointer.is_null()).then_some((pointer as *const c_void, length))
    };
    let mut languages = Vec::new();
    if let Some((pointer, length)) = query("\\VarFileInfo\\Translation") {
        let pairs = unsafe { std::slice::from_raw_parts(pointer as *const u16, (length / 2) as usize) };
        for pair in pairs.chunks_exact(2) {
            languages.push(format!("{:04x}{:04x}", pair[0], pair[1]));
        }
    }
    languages.push("040904b0".into());
    let mut values = Vec::new();
    for field in ["ProductVersion", "FileVersion"] {
        for language in &languages {
            if let Some((pointer, length)) = query(&format!("\\StringFileInfo\\{language}\\{field}")) {
                let text = unsafe { std::slice::from_raw_parts(pointer as *const u16, length as usize) };
                let value = from_wide(text).trim().to_string();
                if !value.is_empty() {
                    values.push(value);
                    break;
                }
            }
        }
    }
    values
}

// ---------------------------------------------------------------- launching

/// Starts a GUI program with an explicit normal window state. `arguments` is
/// an already-quoted command-line tail.
/// Lets any process take the foreground until the user's next input. Only a
/// process that may set the foreground itself (started by, or being, the
/// foreground app) can grant this; elsewhere it fails harmlessly.
pub fn allow_foreground() -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{ASFW_ANY, AllowSetForegroundWindow};
    unsafe { AllowSetForegroundWindow(ASFW_ANY) != 0 }
}

pub fn launch_normal(executable: &Path, arguments: &str, directory: &Path) -> io::Result<()> {
    use windows_sys::Win32::{
        System::Threading::{CreateProcessW, PROCESS_INFORMATION, STARTF_USESHOWWINDOW, STARTUPINFOW},
        UI::WindowsAndMessaging::SW_SHOWNORMAL,
    };
    let application = wide(executable);
    let mut command_line = wide(format!("\"{}\" {arguments}", executable.display()));
    let directory = wide(directory);
    let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() };
    startup.cb = size_of::<STARTUPINFOW>() as u32;
    startup.dwFlags = STARTF_USESHOWWINDOW;
    startup.wShowWindow = SW_SHOWNORMAL as u16;
    let mut information: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
    let created = unsafe {
        CreateProcessW(
            application.as_ptr(),
            command_line.as_mut_ptr(),
            null(),
            null(),
            0,
            0,
            null(),
            directory.as_ptr(),
            &startup,
            &mut information,
        )
    };
    if created == 0 {
        return Err(io::Error::last_os_error());
    }
    drop(OwnedHandle(information.hThread));
    drop(OwnedHandle(information.hProcess));
    Ok(())
}

// ---------------------------------------------------------------- HTTP

struct Internet(*mut c_void);
impl Drop for Internet {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { windows_sys::Win32::Networking::WinHttp::WinHttpCloseHandle(self.0) };
        }
    }
}

fn winhttp_error(action: &str) -> io::Error {
    let code = io::Error::last_os_error().raw_os_error().unwrap_or(0);
    let reason = match code {
        12002 => "the request timed out",
        12007 => "the server name could not be resolved",
        12029 => "the connection to the server failed",
        12030 => "the connection was closed",
        12175 | 12045 | 12044 | 12057 => "the server's TLS certificate was rejected",
        _ => "",
    };
    if reason.is_empty() {
        io::Error::other(format!("{action} failed (WinHTTP error {code})."))
    } else {
        io::Error::other(format!("{action} failed: {reason} (WinHTTP error {code})."))
    }
}

/// `GET url` through the system's WinHTTP stack (Windows proxy settings and
/// TLS). Redirects are followed, never from HTTPS to HTTP. Calls `length` once
/// with the response's Content-Length, then `sink` for each chunk of the body.
pub fn http_get(
    url: &str,
    agent: &str,
    length: &mut dyn FnMut(Option<u64>),
    sink: &mut dyn FnMut(&[u8]) -> io::Result<()>,
) -> io::Result<()> {
    use windows_sys::Win32::Networking::WinHttp::*;
    let wide_url = wide(url);
    let mut parts: URL_COMPONENTS = unsafe { std::mem::zeroed() };
    parts.dwStructSize = size_of::<URL_COMPONENTS>() as u32;
    parts.dwSchemeLength = u32::MAX;
    parts.dwHostNameLength = u32::MAX;
    parts.dwUrlPathLength = u32::MAX;
    parts.dwExtraInfoLength = u32::MAX;
    if unsafe { WinHttpCrackUrl(wide_url.as_ptr(), 0, 0, &mut parts) } == 0 {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, format!("Invalid URL: {url}")));
    }
    let piece = |pointer: *mut u16, length: u32| -> Vec<u16> {
        if pointer.is_null() || length == 0 { Vec::new() } else { unsafe { std::slice::from_raw_parts(pointer, length as usize) }.to_vec() }
    };
    let mut host = piece(parts.lpszHostName, parts.dwHostNameLength);
    host.push(0);
    let mut path = piece(parts.lpszUrlPath, parts.dwUrlPathLength);
    path.extend(piece(parts.lpszExtraInfo, parts.dwExtraInfoLength));
    if path.is_empty() {
        path.push(u16::from(b'/'));
    }
    path.push(0);

    let agent = wide(agent);
    let mut session = Internet(unsafe { WinHttpOpen(agent.as_ptr(), WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, null(), null(), 0) });
    if session.0.is_null() {
        // Windows before 8.1 has no automatic proxy access type.
        session = Internet(unsafe { WinHttpOpen(agent.as_ptr(), WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, null(), null(), 0) });
    }
    if session.0.is_null() {
        return Err(winhttp_error("Starting WinHTTP"));
    }
    unsafe { WinHttpSetTimeouts(session.0, 30_000, 30_000, 30_000, 60_000) };
    let connection = Internet(unsafe { WinHttpConnect(session.0, host.as_ptr(), parts.nPort, 0) });
    if connection.0.is_null() {
        return Err(winhttp_error("Connecting"));
    }
    let secure = if parts.nScheme == WINHTTP_INTERNET_SCHEME_HTTPS { WINHTTP_FLAG_SECURE } else { 0 };
    let verb = wide("GET");
    let request = Internet(unsafe { WinHttpOpenRequest(connection.0, verb.as_ptr(), path.as_ptr(), null(), null(), null(), secure) });
    if request.0.is_null() {
        return Err(winhttp_error("Opening the request"));
    }
    if unsafe { WinHttpSendRequest(request.0, null(), 0, null(), 0, 0, 0) } == 0 {
        return Err(winhttp_error(&format!("Requesting {url}")));
    }
    if unsafe { WinHttpReceiveResponse(request.0, null_mut()) } == 0 {
        return Err(winhttp_error(&format!("Reading the response from {url}")));
    }
    let mut status = 0u32;
    let mut size = 4u32;
    let query = WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER;
    if unsafe { WinHttpQueryHeaders(request.0, query, null(), (&raw mut status).cast(), &mut size, null_mut()) } == 0 {
        return Err(winhttp_error("Reading the response status"));
    }
    if !(200..300).contains(&status) {
        return Err(io::Error::other(format!("Response status code does not indicate success: {status} ({url}).")));
    }
    let mut content_length = 0u64;
    let mut size = 8u32;
    const WINHTTP_QUERY_FLAG_NUMBER64: u32 = 0x0800_0000;
    let query = WINHTTP_QUERY_CONTENT_LENGTH | WINHTTP_QUERY_FLAG_NUMBER64;
    let known = unsafe { WinHttpQueryHeaders(request.0, query, null(), (&raw mut content_length).cast(), &mut size, null_mut()) } != 0;
    length(known.then_some(content_length));
    let mut buffer = vec![0u8; 1 << 20];
    loop {
        let mut read = 0u32;
        if unsafe { WinHttpReadData(request.0, buffer.as_mut_ptr().cast(), buffer.len() as u32, &mut read) } == 0 {
            return Err(winhttp_error(&format!("Downloading {url}")));
        }
        if read == 0 {
            return Ok(());
        }
        sink(&buffer[..read as usize])?;
    }
}

// ---------------------------------------------------------------- Authenticode

/// Verifies the embedded Authenticode signature of `path` like PowerShell's
/// `Get-AuthenticodeSignature` (no revocation check) and returns the signer
/// certificate subject, or the PowerShell status name when it is not valid.
pub fn authenticode_signer(path: &Path) -> Result<String, String> {
    use windows_sys::Win32::Security::{
        Cryptography::{CERT_NAME_STR_REVERSE_FLAG, CERT_X500_NAME_STR, CertNameToStrW, X509_ASN_ENCODING},
        WinTrust::*,
    };
    let file = wide(path);
    let mut info = WINTRUST_FILE_INFO { cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32, pcwszFilePath: file.as_ptr(), hFile: null_mut(), pgKnownSubject: null_mut() };
    let mut data: WINTRUST_DATA = unsafe { std::mem::zeroed() };
    data.cbStruct = size_of::<WINTRUST_DATA>() as u32;
    data.dwUIChoice = WTD_UI_NONE;
    data.fdwRevocationChecks = WTD_REVOKE_NONE;
    data.dwUnionChoice = WTD_CHOICE_FILE;
    data.Anonymous.pFile = &mut info;
    data.dwStateAction = WTD_STATEACTION_VERIFY;
    data.dwProvFlags = WTD_REVOCATION_CHECK_NONE;
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    let status = unsafe { WinVerifyTrust(null_mut(), &mut action, (&raw mut data).cast()) } as u32;
    let result = if status == 0 {
        let subject = (|| unsafe {
            let provider = WTHelperProvDataFromStateData(data.hWVTStateData);
            if provider.is_null() {
                return None;
            }
            let signer = WTHelperGetProvSignerFromChain(provider, 0, 0, 0);
            if signer.is_null() || (*signer).csCertChain == 0 || (*signer).pasCertChain.is_null() {
                return None;
            }
            let certificate = (*(*signer).pasCertChain).pCert;
            if certificate.is_null() || (*certificate).pCertInfo.is_null() {
                return None;
            }
            let name = &(*(*certificate).pCertInfo).Subject;
            let kind = CERT_X500_NAME_STR | CERT_NAME_STR_REVERSE_FLAG;
            let needed = CertNameToStrW(X509_ASN_ENCODING, name, kind, null_mut(), 0);
            let mut buffer = vec![0u16; needed as usize];
            CertNameToStrW(X509_ASN_ENCODING, name, kind, buffer.as_mut_ptr(), needed);
            Some(from_wide(&buffer))
        })();
        subject.ok_or_else(|| "UnknownError (no signer certificate)".to_string())
    } else {
        Err(match status {
            0x800B_0100 => "NotSigned".to_string(),
            0x8009_6010 | 0x8009_0006 => "HashMismatch".to_string(),
            0x800B_0109 | 0x800B_0111 | 0x800B_0004 | 0x800B_0101 => format!("NotTrusted (0x{status:08X})"),
            _ => format!("UnknownError (0x{status:08X})"),
        })
    };
    data.dwStateAction = WTD_STATEACTION_CLOSE;
    unsafe { WinVerifyTrust(null_mut(), &mut action, (&raw mut data).cast()) };
    result
}

#[cfg(test)]
mod tests {
    /// Compares with `Get-AuthenticodeSignature` on a machine-specific signed file:
    /// `VAST_TEST_SIGNED_FILE=<path> cargo test -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn authenticode_matches_powershell() {
        let path = std::env::var("VAST_TEST_SIGNED_FILE").expect("VAST_TEST_SIGNED_FILE");
        println!("SIGNER {:?}", super::authenticode_signer(std::path::Path::new(&path)));
        println!("UNSIGNED {:?}", super::authenticode_signer(std::path::Path::new(&std::env::var("VAST_TEST_UNSIGNED_FILE").unwrap_or_default())));
    }
}
