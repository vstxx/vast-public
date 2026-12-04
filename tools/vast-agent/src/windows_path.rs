use std::{env, ffi::c_void, io, os::windows::ffi::OsStrExt, ptr};

type Key = *mut c_void;
const CURRENT_USER: Key = (-2_147_483_647_isize) as Key;
const NOT_FOUND: i32 = 2;
const REG_SZ: u32 = 1;
const REG_EXPAND_SZ: u32 = 2;

#[link(name = "advapi32")]
unsafe extern "system" {
    fn RegCreateKeyExW(
        root: Key,
        name: *const u16,
        reserved: u32,
        class: *const u16,
        options: u32,
        access: u32,
        security: *const c_void,
        key: *mut Key,
        disposition: *mut u32,
    ) -> i32;
    fn RegQueryValueExW(
        key: Key,
        name: *const u16,
        reserved: *mut u32,
        kind: *mut u32,
        data: *mut u8,
        size: *mut u32,
    ) -> i32;
    fn RegSetValueExW(
        key: Key,
        name: *const u16,
        reserved: u32,
        kind: u32,
        data: *const u8,
        size: u32,
    ) -> i32;
    fn RegCloseKey(key: Key) -> i32;
}

#[link(name = "user32")]
unsafe extern "system" {
    fn SendMessageTimeoutW(
        window: isize,
        message: u32,
        wparam: usize,
        lparam: isize,
        flags: u32,
        timeout: u32,
        result: *mut usize,
    ) -> isize;
}

struct EnvironmentKey(Key);

impl Drop for EnvironmentKey {
    fn drop(&mut self) {
        unsafe { RegCloseKey(self.0) };
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

fn check(status: i32) -> io::Result<()> {
    if status == 0 {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(status))
    }
}

pub fn update(add: bool) -> io::Result<()> {
    let exe = env::current_exe()?;
    let directory = exe
        .parent()
        .ok_or_else(|| io::Error::other("No CLI directory"))?;
    let path_units: Vec<u16> = directory.as_os_str().encode_wide().collect();
    let directory = String::from_utf16(&path_units).map_err(io::Error::other)?;
    if directory.contains(';') {
        return Err(io::Error::other(
            "A directory containing a semicolon cannot be added to PATH",
        ));
    }
    let name = wide("Environment");
    let path_name = wide("Path");
    let mut key = ptr::null_mut();
    // Both operations affect the current user's environment only.
    check(unsafe {
        RegCreateKeyExW(
            CURRENT_USER,
            name.as_ptr(),
            0,
            ptr::null(),
            0,
            0x0001 | 0x0002,
            ptr::null(),
            &mut key,
            ptr::null_mut(),
        )
    })?;
    let key = EnvironmentKey(key);
    let mut kind = REG_EXPAND_SZ;
    let mut bytes = 0;
    let status = unsafe {
        RegQueryValueExW(
            key.0,
            path_name.as_ptr(),
            ptr::null_mut(),
            &mut kind,
            ptr::null_mut(),
            &mut bytes,
        )
    };
    let original = if status == NOT_FOUND {
        kind = REG_EXPAND_SZ;
        if !add {
            return Ok(());
        }
        String::new()
    } else {
        check(status)?;
        if !matches!(kind, REG_SZ | REG_EXPAND_SZ) || bytes > 65_536 || bytes % 2 != 0 {
            return Err(io::Error::other(
                "The existing user PATH is not a supported registry string",
            ));
        }
        let mut units = vec![0u16; bytes as usize / 2 + 1];
        check(unsafe {
            RegQueryValueExW(
                key.0,
                path_name.as_ptr(),
                ptr::null_mut(),
                &mut kind,
                units.as_mut_ptr().cast(),
                &mut bytes,
            )
        })?;
        String::from_utf16(&units[..bytes as usize / 2])
            .map_err(io::Error::other)?
            .trim_end_matches('\0')
            .to_owned()
    };
    let matches = |entry: &str| {
        entry
            .trim()
            .trim_matches('"')
            .trim_end_matches('\\')
            .eq_ignore_ascii_case(directory.trim_end_matches('\\'))
    };
    let next = if add {
        if original.split(';').any(matches) {
            return Ok(());
        }
        if original.is_empty() {
            directory
        } else {
            format!("{original};{directory}")
        }
    } else {
        let next = original
            .split(';')
            .filter(|entry| !matches(entry))
            .collect::<Vec<_>>()
            .join(";");
        if next == original {
            return Ok(());
        }
        next
    };
    let value = wide(&next);
    check(unsafe {
        RegSetValueExW(
            key.0,
            path_name.as_ptr(),
            0,
            kind,
            value.as_ptr().cast(),
            (value.len() * 2) as u32,
        )
    })?;
    // Notify Explorer so subsequently launched processes inherit the change.
    unsafe {
        SendMessageTimeoutW(
            0xffff,
            0x001a,
            0,
            name.as_ptr() as isize,
            0x0002,
            2000,
            ptr::null_mut(),
        )
    };
    Ok(())
}
