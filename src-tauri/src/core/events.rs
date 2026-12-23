//! 跨端 `domain://action` 事件名的 Rust 单一真相源。
//! 与前端 `src/constants/events.ts` 保持双向一致，由 `check:contracts` 校验。

pub const BACKUP_RECEIVED_EVENT: &str = "backup://received";
pub const CLIPBOARD_GROUPS_UPDATED_EVENT: &str = "clipboard-groups://updated";
/// 由前端窗口间直接发送，Rust 保留跨端事件契约的常量镜像。
#[allow(dead_code)]
pub const CLIPBOARD_MENU_ACTION_EVENT: &str = "clipboard://menu-action";
pub const CLIPBOARD_UPDATED_EVENT: &str = "clipboard://updated";
#[cfg(target_os = "windows")]
pub const CONTEXT_MENU_SHOW_EVENT: &str = "context-menu://show";
#[cfg(target_os = "windows")]
pub const CONTEXT_SUBMENU_SHOW_EVENT: &str = "context-submenu://show";
#[cfg(target_os = "windows")]
pub const KEYBOARD_NAV_EVENT: &str = "keyboard://nav";
#[cfg(target_os = "windows")]
pub const QUICK_PASTE_OPEN_EVENT: &str = "keyboard://quick-paste";
/// 偏好页收到后切到目标设置项所在分类并滚动高亮。
pub const PREFERENCE_HIGHLIGHT_SETTING_EVENT: &str = "preference://highlight-setting";
pub const PREVIEW_POINTER_EVENT: &str = "preview://pointer";
pub const PREVIEW_UPDATED_EVENT: &str = "preview://updated";
pub const SETTINGS_UPDATED_EVENT: &str = "settings://updated";
pub const SAVED_CLIPS_UPDATED_EVENT: &str = "saved-clips://updated";
pub const SHORTCUT_CONFLICT_EVENT: &str = "shortcut://conflict";
pub const WINDOW_BEFORE_DESTROY_EVENT: &str = "window://before-destroy";
/// 完整生命周期阶段，与只表达布尔可见性的 visibility 事件并存。
pub const WINDOW_LIFECYCLE_EVENT: &str = "window://lifecycle";
/// 由统一 show / hide 入口发出，不依赖不可聚焦窗口的原生焦点事件。
pub const WINDOW_VISIBILITY_EVENT: &str = "window://visibility";
