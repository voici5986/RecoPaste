//! 模拟系统级粘贴。
//!
//! 写回剪贴板由 `clipboard::write` 负责；本模块只负责「按键模拟」这一步——
//! 配合 watcher 的 `WritebackGuard` 抑制自身写回带来的回环。
//!
//! - Windows：Ctrl+V（SendInput），兼容 Windows、Chromium、Electron 与现代 IDE 输入控件。

mod windows;

pub use windows::simulate_paste;
