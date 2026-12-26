use tauri::{AppHandle, State};

use crate::core::Result;
use crate::db::items::find_item_updated_at_by_id;
use crate::db::DatabaseState;
use crate::settings::WindowPosition;
use crate::window;

pub use window::lifecycle::LifecycleSnapshot;
pub use window::preview::{ClipboardPreviewState, PreviewAnchorRect};

#[tauri::command]
pub async fn show_window(app: AppHandle, label: String) -> Result<()> {
    let _task = super::track_operation(&app, "show-window")?;
    window::show_window(&app, &label)
}

#[tauri::command]
pub async fn hide_window(app: AppHandle, label: String) -> Result<()> {
    let _task = super::track_operation(&app, "hide-window")?;
    window::hide_window(&app, &label)
}

#[tauri::command]
pub async fn toggle_window(app: AppHandle, label: String) -> Result<()> {
    let _task = super::track_operation(&app, "toggle-window")?;
    window::toggle_window(&app, &label)
}

#[tauri::command]
pub async fn take_pending_quick_paste(app: AppHandle) -> bool {
    let Ok(_task) = super::track_operation(&app, "take-pending-quick-paste") else {
        return Default::default();
    };
    window::take_pending_quick_paste()
}

/// 前端 WebView 完成基础初始化后回报 ready，由生命周期管理器把窗口推进到 `Ready` 阶段。
/// label 由前端取自身窗口传入，避免硬编码。
#[tauri::command]
pub async fn notify_window_ready(app: AppHandle, label: String) {
    let Ok(_task) = super::track_operation(&app, "notify-window-ready") else {
        return;
    };
    window::lifecycle::on_ready(&app, &label);
}

/// 标记当前窗口是否存在未保存草稿。相同 owner 可重复设置；所有 owner 清除后才允许销毁。
#[tauri::command]
pub async fn set_window_dirty(app: AppHandle, label: String, owner: String, dirty: bool) {
    let Ok(_task) = super::track_operation(&app, "set-window-dirty") else {
        return;
    };
    if label.is_empty() || owner.is_empty() {
        return;
    }

    window::lifecycle::set_dirty(&app, &label, &owner, dirty);
}

/// 为当前窗口申请短期保活租约，防止原生对话框或后台动作进行中被 idle destroy。
#[tauri::command]
pub async fn acquire_window_keepalive(
    app: AppHandle,
    label: String,
    owner: String,
    reason: String,
    timeout_ms: Option<u64>,
) {
    let Ok(_task) = super::track_operation(&app, "acquire-window-keepalive") else {
        return;
    };
    if label.is_empty() || owner.is_empty() {
        return;
    }

    window::lifecycle::acquire_keepalive(&app, &label, &owner, &reason, timeout_ms);
}

/// 释放窗口保活租约。不存在时 no-op。
#[tauri::command]
pub async fn release_window_keepalive(app: AppHandle, label: String, owner: String) {
    let Ok(_task) = super::track_operation(&app, "release-window-keepalive") else {
        return;
    };
    if label.is_empty() || owner.is_empty() {
        return;
    }

    window::lifecycle::release_keepalive(&app, &label, &owner);
}

/// 返回生命周期调试快照，供偏好页诊断面板展示。
#[tauri::command]
pub async fn get_window_lifecycle_snapshot(app: AppHandle) -> Vec<LifecycleSnapshot> {
    let Ok(_task) = super::track_operation(&app, "get-window-lifecycle-snapshot") else {
        return Default::default();
    };
    window::lifecycle::snapshot(&app)
}

/// 打开偏好窗口并定位到指定设置项。偏好已空闲销毁时也能正确重建后跳转，
/// 替代前端 `show_window` 后直接 `emitTo`（重建异步会丢事件）。
#[tauri::command]
pub async fn open_preference_with_highlight(app: AppHandle, setting_id: String) -> Result<()> {
    let _task = super::track_operation(&app, "open-preference-with-highlight")?;
    window::open_preference_with_highlight(&app, setting_id)
}

/// 取走偏好窗口重建前暂存的高亮目标设置项；无暂存时返回 `null`。
#[tauri::command]
pub async fn take_pending_preference_highlight(app: AppHandle) -> Option<String> {
    let Ok(_task) = super::track_operation(&app, "take-pending-preference-highlight") else {
        return Default::default();
    };
    window::take_pending_preference_highlight()
}

#[tauri::command]
pub async fn position_window(
    app: AppHandle,
    label: String,
    position: WindowPosition,
) -> Result<()> {
    let _task = super::track_operation(&app, "position-window")?;
    window::position_window(&app, &label, position)
}

#[tauri::command]
pub async fn set_clipboard_window_pinned(app: AppHandle, pinned: bool) {
    let Ok(_task) = super::track_operation(&app, "set-clipboard-window-pinned") else {
        return;
    };
    window::set_clipboard_window_pinned(pinned);
}

#[tauri::command]
pub async fn get_clipboard_window_pinned(app: AppHandle) -> bool {
    let Ok(_task) = super::track_operation(&app, "get-clipboard-window-pinned") else {
        return Default::default();
    };
    window::is_clipboard_window_pinned()
}

/// 临时暂停剪贴板窗口自动隐藏，避免系统文件选择等原生交互触发失焦收窗。
#[tauri::command]
pub async fn set_clipboard_window_auto_hide_suspended(app: AppHandle, suspended: bool) {
    let Ok(_task) = super::track_operation(&app, "set-clipboard-window-auto-hide-suspended") else {
        return;
    };
    window::set_clipboard_window_auto_hide_suspended(suspended);
}

/// 同步派发到窗口线程，与粘贴恢复焦点的主线程操作保持顺序。
#[tauri::command]
pub fn set_clipboard_window_editing(app: AppHandle, editing: bool) -> Result<()> {
    window::set_clipboard_window_editing(&app, editing)
}

#[tauri::command]
pub async fn is_clipboard_or_preview_foreground(app: AppHandle) -> bool {
    let Ok(_task) = super::track_operation(&app, "is-clipboard-or-preview-foreground") else {
        return Default::default();
    };
    window::is_clipboard_or_preview_foreground(&app)
}

/// 列表首屏或首次悬停时按当前运行模式准备预览窗口。
#[tauri::command]
pub async fn prewarm_clipboard_preview(app: AppHandle, hover: bool) -> Result<()> {
    let _task = super::track_operation(&app, "prewarm-clipboard-preview")?;
    window::preview::prewarm_clipboard_preview(&app, hover)
}

#[tauri::command]
pub async fn show_clipboard_preview(
    app: AppHandle,
    db: State<'_, DatabaseState>,
    item_id: String,
    anchor: PreviewAnchorRect,
) -> Result<Option<ClipboardPreviewState>> {
    let _task = super::track_operation(&app, "show-clipboard-preview")?;
    let lookup = async {
        let pool = db.pool().await;
        find_item_updated_at_by_id(&pool, &item_id).await
    };
    window::preview::show_clipboard_preview(&app, item_id.clone(), anchor, lookup).await
}

/// 更新当前预览会话的锚点并核对屏幕几何，仅几何变化时调整窗口并置顶。
#[tauri::command]
pub async fn update_clipboard_preview_position(
    app: AppHandle,
    item_id: String,
    request_id: u64,
    session_id: u64,
    anchor: PreviewAnchorRect,
) -> Result<bool> {
    let _task = super::track_operation(&app, "update-clipboard-preview-position")?;
    window::preview::update_clipboard_preview_position(
        &app, item_id, request_id, session_id, anchor,
    )
}

#[tauri::command]
pub fn set_clipboard_preview_panel_height(
    app: AppHandle,
    request_id: u64,
    session_id: u64,
    height: f64,
) {
    window::preview::set_panel_height(&app, request_id, session_id, height);
}

#[tauri::command]
pub async fn close_clipboard_preview(app: AppHandle) -> Result<()> {
    let _task = super::track_operation(&app, "close-clipboard-preview")?;
    window::preview::close_clipboard_preview(&app)
}

#[tauri::command]
pub async fn get_clipboard_preview_state(app: AppHandle) -> Result<Option<ClipboardPreviewState>> {
    let _task = super::track_operation(&app, "get-clipboard-preview-state")?;
    window::preview::get_clipboard_preview_state()
}
