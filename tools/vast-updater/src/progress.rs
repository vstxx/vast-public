//! The small "Updating Vast" window shown while an update blocks a launch.
#![allow(unsafe_code)]

use crate::{handoff::queued_launches, win::wide};
use std::{
    path::PathBuf,
    ptr::{null, null_mut},
    sync::atomic::{AtomicBool, Ordering},
    thread::{JoinHandle, sleep},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, RECT, SIZE, WPARAM},
    Graphics::Gdi::{
        COLOR_BTNFACE, CreateFontIndirectW, DeleteObject, GetDC, GetDeviceCaps, GetSysColorBrush, GetTextExtentPoint32W,
        HFONT, HGDIOBJ, LOGPIXELSY, ReleaseDC, SelectObject,
    },
    System::LibraryLoader::GetModuleHandleW,
    UI::{
        Controls::{ICC_PROGRESS_CLASS, INITCOMMONCONTROLSEX, InitCommonControlsEx, PBM_SETMARQUEE, PBS_MARQUEE},
        Shell::ExtractIconExW,
        WindowsAndMessaging::{
            AdjustWindowRectEx, CreateWindowExW, DefWindowProcW, DestroyIcon, DestroyWindow, DispatchMessageW, GetMessageW,
            HICON, ICON_BIG, ICON_SMALL, IDC_ARROW, IsDialogMessageW, KillTimer, LoadCursorW, MSG, NONCLIENTMETRICSW,
            PostQuitMessage, RegisterClassExW, SPI_GETNONCLIENTMETRICS, SPI_GETWORKAREA, SW_SHOWNORMAL, SendMessageW,
            SetForegroundWindow, SetTimer, ShowWindow, SystemParametersInfoW, TranslateMessage, WM_CLOSE, WM_DESTROY,
            WM_SETFONT, WM_SETICON, WM_TIMER, WNDCLASSEXW, WS_CAPTION, WS_CHILD, WS_EX_DLGMODALFRAME, WS_OVERLAPPED,
            WS_SYSMENU, WS_VISIBLE,
        },
    },
};

/// Short updates finish before the window would be noticed; don't flash it.
const GRACE: Duration = Duration::from_millis(400);
const SS_LEFT: u32 = 0;
const TITLE: &str = "Updating Vast";
const MESSAGE: &str = "Vast will open when the update finishes.";

static DONE: AtomicBool = AtomicBool::new(false);

pub struct Progress(Option<JoinHandle<()>>);

impl Progress {
    /// Shows the window after the grace period when a restart was requested
    /// or when someone tries to open Vast during the update.
    pub fn start(show_now: bool, queue: PathBuf, icon: Option<PathBuf>) -> Self {
        DONE.store(false, Ordering::SeqCst);
        if !crate::win::user_interactive() || std::env::var("VAST_TEST_WINDOW_MODE").is_ok_and(|mode| mode == "background") {
            return Self(None);
        }
        Self(std::thread::Builder::new().name("progress".into()).spawn(move || {
            let started = Instant::now();
            loop {
                if DONE.load(Ordering::SeqCst) {
                    return;
                }
                if started.elapsed() >= GRACE && (show_now || !queued_launches(&queue).is_empty()) {
                    break;
                }
                sleep(Duration::from_millis(100));
            }
            unsafe { show(icon) };
        }).ok())
    }

    pub fn finish(mut self) {
        DONE.store(true, Ordering::SeqCst);
        if let Some(thread) = self.0.take() {
            let _ = thread.join();
        }
    }
}

unsafe extern "system" fn procedure(window: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match message {
        WM_TIMER => {
            if DONE.load(Ordering::SeqCst) {
                unsafe {
                    KillTimer(window, 1);
                    DestroyWindow(window);
                }
            }
            0
        }
        WM_CLOSE => {
            unsafe { DestroyWindow(window) };
            0
        }
        WM_DESTROY => {
            unsafe { PostQuitMessage(0) };
            0
        }
        _ => unsafe { DefWindowProcW(window, message, wparam, lparam) },
    }
}

unsafe fn show(icon: Option<PathBuf>) {
    unsafe {
        let controls = INITCOMMONCONTROLSEX { dwSize: size_of::<INITCOMMONCONTROLSEX>() as u32, dwICC: ICC_PROGRESS_CLASS };
        InitCommonControlsEx(&controls);
        let instance = GetModuleHandleW(null());
        let class = wide("VastUpdateProgress");
        let mut large: HICON = null_mut();
        let mut small: HICON = null_mut();
        if let Some(icon) = &icon {
            ExtractIconExW(wide(icon).as_ptr(), 0, &mut large, &mut small, 1);
        }
        let definition = WNDCLASSEXW {
            cbSize: size_of::<WNDCLASSEXW>() as u32,
            style: 0,
            lpfnWndProc: Some(procedure),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: instance,
            hIcon: large,
            hCursor: LoadCursorW(null_mut(), IDC_ARROW),
            hbrBackground: GetSysColorBrush(COLOR_BTNFACE),
            lpszMenuName: null(),
            lpszClassName: class.as_ptr(),
            hIconSm: small,
        };
        RegisterClassExW(&definition);

        let mut metrics: NONCLIENTMETRICSW = std::mem::zeroed();
        metrics.cbSize = size_of::<NONCLIENTMETRICSW>() as u32;
        SystemParametersInfoW(SPI_GETNONCLIENTMETRICS, metrics.cbSize, (&mut metrics as *mut NONCLIENTMETRICSW).cast(), 0);
        let font: HFONT = CreateFontIndirectW(&metrics.lfMessageFont);
        let screen = GetDC(null_mut());
        let dpi = GetDeviceCaps(screen, LOGPIXELSY as i32).max(96);
        let previous = SelectObject(screen, font as HGDIOBJ);
        let text = wide(MESSAGE);
        let mut extent = SIZE { cx: 0, cy: 0 };
        GetTextExtentPoint32W(screen, text.as_ptr(), (text.len() - 1) as i32, &mut extent);
        SelectObject(screen, previous);
        ReleaseDC(null_mut(), screen);
        let scale = |value: i32| value * dpi / 96;

        let (padding, gap, bar_height) = (scale(16), scale(8), scale(18));
        let content_width = extent.cx.max(scale(260));
        let style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU;
        let mut frame = RECT { left: 0, top: 0, right: content_width + 2 * padding, bottom: padding * 2 + extent.cy + gap + bar_height };
        AdjustWindowRectEx(&mut frame, style, 0, WS_EX_DLGMODALFRAME);
        let (width, height) = (frame.right - frame.left, frame.bottom - frame.top);
        let mut area = RECT { left: 0, top: 0, right: 1024, bottom: 768 };
        SystemParametersInfoW(SPI_GETWORKAREA, 0, (&mut area as *mut RECT).cast(), 0);
        let x = area.left + (area.right - area.left - width) / 2;
        let y = area.top + (area.bottom - area.top - height) / 2;

        let title = wide(TITLE);
        let window = CreateWindowExW(WS_EX_DLGMODALFRAME, class.as_ptr(), title.as_ptr(), style, x, y, width, height, null_mut(), null_mut(), instance, null());
        if window.is_null() {
            DeleteObject(font as HGDIOBJ);
            return;
        }
        let label = CreateWindowExW(0, wide("STATIC").as_ptr(), text.as_ptr(), WS_CHILD | WS_VISIBLE | SS_LEFT, padding, padding, content_width, extent.cy, window, null_mut(), instance, null());
        let bar = CreateWindowExW(
            0,
            wide("msctls_progress32").as_ptr(),
            null(),
            WS_CHILD | WS_VISIBLE | PBS_MARQUEE,
            padding,
            padding + extent.cy + gap,
            content_width,
            bar_height,
            window,
            null_mut(),
            instance,
            null(),
        );
        SendMessageW(label, WM_SETFONT, font as WPARAM, 0);
        SendMessageW(bar, PBM_SETMARQUEE, 1, 30);
        if !large.is_null() {
            SendMessageW(window, WM_SETICON, ICON_BIG as WPARAM, large as LPARAM);
        }
        if !small.is_null() {
            SendMessageW(window, WM_SETICON, ICON_SMALL as WPARAM, small as LPARAM);
        }
        SetTimer(window, 1, 100, None);
        ShowWindow(window, SW_SHOWNORMAL);
        SetForegroundWindow(window);

        let mut message: MSG = std::mem::zeroed();
        while GetMessageW(&mut message, null_mut(), 0, 0) > 0 {
            if IsDialogMessageW(window, &message) == 0 {
                TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
        DeleteObject(font as HGDIOBJ);
        for icon in [large, small] {
            if !icon.is_null() {
                DestroyIcon(icon);
            }
        }
    }
}
