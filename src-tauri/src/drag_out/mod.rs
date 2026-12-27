//! OS 级 drag-out（把条目从列表拖到外部应用）。
//!
//! 支持类型：
//! - Files / Image：拖出本地文件路径。
//! - Text：纯文本（`CF_UNICODETEXT`）。
//!
//! Windows 由 Shell 构造文件数据对象，文本实现多格式 `IDataObject`，共用 OLE 拖放。
//!
//! 线程模型：
//! - Windows：`DoDragDrop` 必须在拥有窗口的线程（= Tauri 主线程）跑，且会阻塞至 drop 完成；
//!   命令层用 `run_on_main_thread` + `mpsc` 同步等待。

use std::path::PathBuf;

use tauri::WebviewWindow;

use crate::core::{AppError, Result};

pub mod windows;

mod windows_ghost;

/// 启动一次文件类型的 drag-out。
///
/// `preview_png` 是拖拽过程中跟随光标的预览图（PNG 字节）；为 `None` 时
/// 退回用首个路径自身解析。
/// 调用方应优先传入由 [`crate::clipboard::icon::icon_png`] 抽取的文件类型图标，避免触发 fallback。
pub fn start_drag_files(
    window: &WebviewWindow,
    paths: Vec<PathBuf>,
    preview_png: Option<Vec<u8>>,
) -> Result<()> {
    if paths.is_empty() {
        return Err(AppError::Clipboard("drag-out: empty path list".to_string()));
    }

    windows::start_drag_files(window, paths, preview_png)
}

/// 启动一次文本 drag-out。
///
/// 必传 `plain`（`CF_UNICODETEXT`），`html` / `rtf` 可选，接收方按自身偏好选择格式。
///
/// `preview_png` 用作跟随光标的预览图；Windows 暂时忽略。
pub fn start_drag_text(
    window: &WebviewWindow,
    plain: String,
    html: Option<String>,
    rtf: Option<String>,
    preview_png: Option<Vec<u8>>,
) -> Result<()> {
    if plain.is_empty() {
        return Err(AppError::Clipboard("drag-out: empty text".to_string()));
    }

    windows::start_drag_text(window, &plain, html.as_deref(), rtf.as_deref(), preview_png)
}
