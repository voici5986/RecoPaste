//! Windows 窗口管理：剪贴板窗口默认不可聚焦，输入控件编辑期间临时恢复可聚焦。

use std::sync::Mutex;

use tauri::AppHandle;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, IsWindow, SetForegroundWindow};

use super::{get_window, CLIPBOARD_PREVIEW_WINDOW_LABEL, CLIPBOARD_WINDOW_LABEL};
use crate::core::Result;
use crate::{keyboard, mouse};

static PRE_EDIT_FOREGROUND_HWND: Mutex<Option<isize>> = Mutex::new(None);

/// 判断剪贴板窗口或其预览窗口是否为当前前台窗口。
pub fn is_clipboard_or_preview_foreground(app_handle: &AppHandle) -> bool {
    let foreground = unsafe { GetForegroundWindow() };
    is_foreground_clipboard_or_preview_window(foreground, |label| {
        let window = get_window(app_handle, label).ok()?;
        let hwnd = window.hwnd().ok()?;

        Some(HWND(hwnd.0))
    })
}

fn is_foreground_clipboard_or_preview_window(
    foreground: HWND,
    resolve_window: impl FnMut(&str) -> Option<HWND>,
) -> bool {
    if foreground.0.is_null() {
        return false;
    }

    [CLIPBOARD_WINDOW_LABEL, CLIPBOARD_PREVIEW_WINDOW_LABEL]
        .into_iter()
        .filter_map(resolve_window)
        .any(|hwnd| foreground == hwnd)
}

pub fn show_window(app_handle: &AppHandle, label: &str) -> Result<()> {
    let window = get_window(app_handle, label)?;
    if label == CLIPBOARD_WINDOW_LABEL {
        window
            .set_focusable(false)
            .map_err(|e| anyhow::anyhow!(e))?;
        clear_pre_edit_foreground();
    }

    window.show().map_err(|e| anyhow::anyhow!(e))?;
    window.unminimize().map_err(|e| anyhow::anyhow!(e))?;

    if label == CLIPBOARD_WINDOW_LABEL {
        keyboard::enable_navigation_keys(app_handle);
        mouse::enable_outside_click_hide(app_handle);
    } else {
        window.set_focus().map_err(|e| anyhow::anyhow!(e))?;
    }

    Ok(())
}

pub fn set_clipboard_window_editing(app_handle: &AppHandle, editing: bool) -> Result<()> {
    let window = get_window(app_handle, CLIPBOARD_WINDOW_LABEL)?;
    let raw_hwnd = window.hwnd().map_err(|e| anyhow::anyhow!(e))?;
    let hwnd = HWND(raw_hwnd.0);

    if editing {
        remember_pre_edit_foreground(hwnd);
        keyboard::disable_navigation_keys();
        window.set_focusable(true).map_err(|e| anyhow::anyhow!(e))?;
        window.set_focus().map_err(|e| anyhow::anyhow!(e))?;

        return Ok(());
    }

    let should_restore_foreground = unsafe { GetForegroundWindow() == hwnd };
    window
        .set_focusable(false)
        .map_err(|e| anyhow::anyhow!(e))?;

    if window.is_visible().unwrap_or(false) {
        keyboard::enable_navigation_keys(app_handle);
        mouse::enable_outside_click_hide(app_handle);
    }

    if should_restore_foreground {
        restore_pre_edit_foreground(hwnd);
    } else {
        clear_pre_edit_foreground();
    }

    Ok(())
}

pub fn hide_window(app_handle: &AppHandle, label: &str) -> Result<()> {
    let window = get_window(app_handle, label)?;
    window.hide().map_err(|e| anyhow::anyhow!(e))?;
    if label == CLIPBOARD_WINDOW_LABEL {
        if let Err(err) = window.set_focusable(false) {
            log::warn!("reset clipboard window focusable on hide failed: {err:?}");
        }
        clear_pre_edit_foreground();
        keyboard::disable_navigation_keys();
        mouse::disable_outside_click_hide();
        crate::menu::context_window::hide(app_handle);
    }

    Ok(())
}

fn remember_pre_edit_foreground(clipboard_hwnd: HWND) {
    let mut guard = PRE_EDIT_FOREGROUND_HWND
        .lock()
        .expect("pre edit foreground hwnd poisoned");
    if guard.is_some() {
        return;
    }

    let foreground = unsafe { GetForegroundWindow() };
    if foreground.0.is_null() || foreground == clipboard_hwnd {
        return;
    }

    *guard = Some(foreground.0 as isize);
}

fn restore_pre_edit_foreground(clipboard_hwnd: HWND) {
    let previous = PRE_EDIT_FOREGROUND_HWND
        .lock()
        .expect("pre edit foreground hwnd poisoned")
        .take();
    let Some(previous) = previous else {
        return;
    };

    let previous_hwnd = HWND(previous as *mut _);
    if previous_hwnd == clipboard_hwnd || !unsafe { IsWindow(Some(previous_hwnd)).as_bool() } {
        return;
    }

    if !unsafe { SetForegroundWindow(previous_hwnd).as_bool() } {
        log::debug!("restore pre-edit foreground window was rejected by Windows");
    }
}

fn clear_pre_edit_foreground() {
    PRE_EDIT_FOREGROUND_HWND
        .lock()
        .expect("pre edit foreground hwnd poisoned")
        .take();
}

pub fn show_taskbar_icon(app_handle: &AppHandle, visible: bool) -> Result<()> {
    let window = get_window(app_handle, CLIPBOARD_WINDOW_LABEL)?;
    window
        .set_skip_taskbar(!visible)
        .map_err(|e| anyhow::anyhow!(e))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hwnd(value: usize) -> HWND {
        HWND(value as *mut std::ffi::c_void)
    }

    fn resolve_test_window(label: &str) -> Option<HWND> {
        match label {
            CLIPBOARD_WINDOW_LABEL => Some(hwnd(1)),
            CLIPBOARD_PREVIEW_WINDOW_LABEL => Some(hwnd(2)),
            _ => None,
        }
    }

    #[test]
    fn recognizes_clipboard_and_preview_foreground_handles() {
        let clipboard = hwnd(1);
        let preview = hwnd(2);
        assert!(is_foreground_clipboard_or_preview_window(
            clipboard,
            resolve_test_window
        ));
        assert!(is_foreground_clipboard_or_preview_window(
            preview,
            resolve_test_window
        ));
    }

    #[test]
    fn rejects_unrelated_and_null_foreground_handles() {
        assert!(!is_foreground_clipboard_or_preview_window(
            hwnd(3),
            resolve_test_window
        ));
        assert!(!is_foreground_clipboard_or_preview_window(
            HWND(std::ptr::null_mut()),
            resolve_test_window
        ));
    }
}
