//! 剪贴板窗口 focusable=false 后，Windows 上 WebView 收不到键盘事件，
//! 需要装 OS 级低级钩子捕获导航键再 emit 给前端。
//! 与 `keystroke/`（向外注入按键模拟粘贴）方向相反：本模块是向内捕获。
//! 本模块只用于 Windows 平台。

pub use crate::core::events::KEYBOARD_NAV_EVENT as NAV_EVENT;

mod windows;
pub use windows::{disable_navigation_keys, enable_navigation_keys, shutdown};
