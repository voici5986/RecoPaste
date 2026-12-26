//! 局部透明预览只在指针落入实际面板时接收鼠标，保留其他位置的桌面交互。

use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow, Window};
use windows::Win32::Foundation::{GetLastError, SetLastError, HWND, POINT, WIN32_ERROR};
use windows::Win32::UI::WindowsAndMessaging::{
    GetCursorPos, GetForegroundWindow, GetWindowLongW, IsWindow, SetForegroundWindow,
    SetWindowLongW, SetWindowPos, GWL_EXSTYLE, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE,
    SWP_NOSIZE, SWP_NOZORDER, WS_EX_LAYERED, WS_EX_TRANSPARENT,
};

use super::{
    clamp_rect, inset_rect, raw_panel_rect, ClipboardPreviewState, PreviewRect,
    CLIPBOARD_PREVIEW_WINDOW_LABEL, CLIPBOARD_WINDOW_LABEL, PREVIEW_PANEL_FALLBACK_HEIGHT,
    PREVIEW_PANEL_MARGIN, PREVIEW_STATE,
};
use crate::core::events::PREVIEW_POINTER_EVENT;

static POINTER: Mutex<PanelPointer> = Mutex::new(PanelPointer {
    identity: None,
    height: None,
    bounds: None,
    inside: false,
    foreground_before_click: None,
});

#[derive(Default)]
pub(super) struct PanelPointer {
    identity: Option<(u64, u64)>,
    height: Option<f64>,
    bounds: Option<PreviewRect>,
    inside: bool,
    foreground_before_click: Option<isize>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PreviewPointerEvent {
    request_id: u64,
    session_id: u64,
    inside: bool,
}

impl PanelPointer {
    /// 同条目位置更新复用实测高度，新请求在收到测量值前使用保守高度保持命中区域。
    pub(super) fn update(&mut self, state: Option<&ClipboardPreviewState>, height: Option<f64>) {
        let identity = state.map(|s| (s.request_id, s.session_id));
        if identity != self.identity {
            self.identity = identity;
            self.height = None;
            self.foreground_before_click = None;
        }
        self.bounds = state.map(|state| {
            let height = height
                .or(self.height)
                .unwrap_or(PREVIEW_PANEL_FALLBACK_HEIGHT.min(state.layout.panel_rect.height))
                .min(state.layout.panel_rect.height);
            self.height = Some(height);
            let layout = state.layout;
            let rect = clamp_rect(
                raw_panel_rect(
                    layout.source_rect,
                    layout.placement,
                    (layout.panel_rect.width, height),
                ),
                inset_rect(layout.overlay_rect, PREVIEW_PANEL_MARGIN),
            );
            PreviewRect {
                left: f64::from(state.work_area.x)
                    + (rect.left - layout.overlay_rect.left) * state.scale_factor,
                top: f64::from(state.work_area.y)
                    + (rect.top - layout.overlay_rect.top) * state.scale_factor,
                width: rect.width * state.scale_factor,
                height: rect.height * state.scale_factor,
            }
        });
    }

    pub(super) fn contains(&self, x: i32, y: i32) -> bool {
        self.bounds.is_some_and(|rect| {
            f64::from(x) >= rect.left
                && f64::from(x) < rect.right()
                && f64::from(y) >= rect.top
                && f64::from(y) < rect.bottom()
        })
    }
}

/// 同步前端实测高度，拒绝旧条目和上次窗口会话排队的测量。
pub(crate) fn set_panel_height(app: &AppHandle, request_id: u64, session_id: u64, height: f64) {
    let guard = PREVIEW_STATE.lock().unwrap_or_else(|e| e.into_inner());
    let Some(state) = guard.as_ref() else { return };
    if state.request_id != request_id
        || state.session_id != session_id
        || !height.is_finite()
        || height <= 0.0
        || height > state.layout.panel_rect.height
    {
        return;
    }
    sync_layout(app, Some(state), Some(height));
}

/// 面板移动、内容高度变化和退出动画开始时，静止的指针也需要重新命中测试。
pub(super) fn sync_layout(
    app: &AppHandle,
    state: Option<&ClipboardPreviewState>,
    height: Option<f64>,
) {
    let mut point = POINT::default();
    let known = unsafe { GetCursorPos(&mut point) }.is_ok();
    let mut pointer = POINTER.lock().unwrap_or_else(|e| e.into_inner());
    pointer.update(state, height);
    let inside = known && pointer.contains(point.x, point.y);
    let changed = pointer.inside != inside;
    pointer.inside = inside;
    drop(pointer);
    if changed {
        apply_pointer_change(app);
    }
}

/// 鼠标钩子只比较物理坐标，进出边界时才向主线程派发窗口操作。
pub(crate) fn track_pointer(app: &AppHandle, x: i32, y: i32) -> bool {
    let mut pointer = POINTER.lock().unwrap_or_else(|e| e.into_inner());
    let inside = pointer.contains(x, y);
    if pointer.inside != inside {
        pointer.inside = inside;
        drop(pointer);
        apply_pointer_change(app);
    }
    inside
}

/// WebView2 子窗口即使位于 NOACTIVATE 窗口中，也可能在点击时激活其宿主。
pub(crate) fn remember_before_click() {
    let foreground = unsafe { GetForegroundWindow() };
    let mut pointer = POINTER.lock().unwrap_or_else(|e| e.into_inner());
    if pointer.inside {
        pointer.foreground_before_click = Some(foreground.0 as isize);
    }
}

/// 仅在预览自己夺走前台时归还焦点，用户切换到其他窗口后不再操作。
pub(crate) fn restore_after_click(window: &Window) {
    let previous = POINTER
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .foreground_before_click
        .take();
    let (Some(previous), Ok(preview)) = (previous, window.hwnd()) else {
        return;
    };
    let previous = HWND(previous as *mut _);
    unsafe {
        if previous.0 != preview.0
            && IsWindow(Some(previous)).as_bool()
            && GetForegroundWindow().0 == preview.0
        {
            let _ = SetForegroundWindow(previous);
        }
    }
}

/// 只更新与穿透有关的扩展样式，避免切换鼠标命中时通过 tao 再次显示或激活预览窗口。
pub(super) fn set_passthrough(window: &WebviewWindow, ignore: bool) -> crate::core::Result<()> {
    let hwnd = HWND(window.hwnd().map_err(|error| anyhow::anyhow!(error))?.0);
    let flags = (WS_EX_TRANSPARENT | WS_EX_LAYERED).0 as i32;
    let current = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) };
    let next = if ignore {
        current | flags
    } else {
        current & !flags
    };
    if current == next {
        return Ok(());
    }

    unsafe { SetLastError(WIN32_ERROR(0)) };
    let previous = unsafe { SetWindowLongW(hwnd, GWL_EXSTYLE, next) };
    if previous == 0 && unsafe { GetLastError() }.0 != 0 {
        return Err(anyhow::anyhow!(std::io::Error::last_os_error()).into());
    }

    unsafe {
        SetWindowPos(
            hwnd,
            None,
            0,
            0,
            0,
            0,
            SWP_FRAMECHANGED | SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER,
        )
        .map_err(|error| anyhow::anyhow!(error))?;
    }

    Ok(())
}

/// 排队期间可能已经离开面板或切换条目，执行时以最新状态为准。
fn apply_pointer_change(app: &AppHandle) {
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        let (inside, identity) = {
            let pointer = POINTER.lock().unwrap_or_else(|e| e.into_inner());
            (pointer.inside, pointer.identity)
        };
        let Some(window) = handle.get_webview_window(CLIPBOARD_PREVIEW_WINDOW_LABEL) else {
            return;
        };
        if let Err(error) = set_passthrough(&window, !inside) {
            log::warn!("update preview mouse passthrough failed: {error}");
            return;
        }
        let Some((request_id, session_id)) = identity else {
            return;
        };
        let event = PreviewPointerEvent {
            request_id,
            session_id,
            inside,
        };
        if let Err(error) = handle.emit_to(CLIPBOARD_WINDOW_LABEL, PREVIEW_POINTER_EVENT, event) {
            log::warn!("emit preview pointer change failed: {error}");
        }
    }) {
        log::warn!("schedule preview pointer change failed: {error}");
    }
}
