//! 模拟系统级粘贴。
//!
//! 写回剪贴板由 `clipboard::write` 负责；本模块只负责「按键模拟」这一步——
//! 配合 watcher 的 `WritebackGuard` 抑制自身写回带来的回环。
//!
//! - Windows：Ctrl+V（SendInput），兼容 Windows、Chromium、Electron 与现代 IDE 输入控件。

mod windows;

use crate::core::Result;
use crate::window::{self, windows::PasteTarget, CLIPBOARD_WINDOW_LABEL};
use tauri::AppHandle;

/// 等待原生窗口切换完成，核对前台仍是粘贴目标后再发键。固定窗口只归还焦点。
pub(crate) async fn paste_to_target(app: &AppHandle, target: PasteTarget) -> Result<()> {
    if !window::is_clipboard_window_pinned() {
        window::hide_window(app, CLIPBOARD_WINDOW_LABEL)?;
    }

    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    target.verify(app)?;
    windows::simulate_paste()
}
