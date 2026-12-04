#![allow(unsafe_code)]

use windows_sys::Win32::{
    Foundation::SYSTEMTIME,
    System::SystemInformation::{GetLocalTime, GetSystemTime},
};

pub struct Stamp(SYSTEMTIME);

pub fn local_now() -> Stamp {
    let mut time: SYSTEMTIME = unsafe { std::mem::zeroed() };
    unsafe { GetLocalTime(&mut time) };
    Stamp(time)
}

pub fn utc_now() -> Stamp {
    let mut time: SYSTEMTIME = unsafe { std::mem::zeroed() };
    unsafe { GetSystemTime(&mut time) };
    Stamp(time)
}

impl Stamp {
    /// `yyyy-MM-dd HH:mm:ss.fff`
    pub fn format_log(&self) -> String {
        let t = &self.0;
        format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond, t.wMilliseconds)
    }

    /// `yyyyMMdd-HHmmss`, used in backup and transaction folder names.
    pub fn format_compact(&self) -> String {
        let t = &self.0;
        format!("{:04}{:02}{:02}-{:02}{:02}{:02}", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond)
    }

    /// ISO 8601 UTC (`.ToString('o')` without sub-millisecond digits).
    pub fn format_iso(&self) -> String {
        let t = &self.0;
        format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond, t.wMilliseconds)
    }
}
