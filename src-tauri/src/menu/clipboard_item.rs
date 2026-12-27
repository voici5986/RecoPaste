//! Windows 列表项右键菜单的命令和动作模型。
//!
//! 自定义 webview 菜单（`focusable: false`）避免原生菜单抢走前台焦点，具体实现位于
//! [`super::context_window`]。业务动作仍由前端 `List.tsx` 处理。

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use crate::core::Result;
use crate::db::DatabaseState;
use crate::settings::Language;

/// 与前端 `ClipboardAction` 对齐（`serde(rename_all = "camelCase")`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClipboardMenuAction {
    Paste,
    PasteAsPlainText,
    PasteAsPath,
    Copy,
    SaveImage,
    OpenLink,
    SendEmail,
    RevealInExplorer,
    ToggleFavorite,
    TogglePinned,
    MoveToGroup,
    EditNote,
    Delete,
}

impl ClipboardMenuAction {
    /// 返回当前语言下的菜单文案；切换类动作按当前状态翻转。
    pub(super) fn label(
        self,
        lang: Language,
        is_favorite: bool,
        is_pinned: bool,
        has_note: bool,
    ) -> &'static str {
        use crate::i18n::clipboard_menu::Key;

        let key = match self {
            Self::Paste => Key::Paste,
            Self::PasteAsPlainText => Key::PasteAsPlainText,
            Self::PasteAsPath => Key::PasteAsPath,
            Self::Copy => Key::Copy,
            Self::SaveImage => Key::SaveImage,
            Self::OpenLink => Key::OpenLink,
            Self::SendEmail => Key::SendEmail,
            Self::RevealInExplorer => Key::RevealInExplorer,
            Self::ToggleFavorite => {
                if is_favorite {
                    Key::Unfavorite
                } else {
                    Key::Favorite
                }
            }
            Self::TogglePinned => {
                if is_pinned {
                    Key::UnpinItem
                } else {
                    Key::PinItem
                }
            }
            Self::MoveToGroup => Key::MoveToGroup,
            Self::EditNote => {
                if has_note {
                    Key::EditNote
                } else {
                    Key::AddNote
                }
            }
            Self::Delete => Key::Delete,
        };

        crate::i18n::clipboard_menu::label(lang, key)
    }

    /// 返回前端菜单显示的加速键文案。
    pub(super) fn accelerator(self) -> Option<&'static str> {
        match self {
            Self::Paste => Some("Enter"),
            Self::PasteAsPlainText | Self::PasteAsPath => Some("CmdOrCtrl+Enter"),
            Self::Copy => Some("CmdOrCtrl+C"),
            Self::SaveImage => None,
            Self::OpenLink | Self::SendEmail | Self::RevealInExplorer => Some("CmdOrCtrl+O"),
            Self::ToggleFavorite => Some("CmdOrCtrl+D"),
            Self::TogglePinned => Some("CmdOrCtrl+T"),
            Self::MoveToGroup => None,
            Self::EditNote => Some("CmdOrCtrl+M"),
            Self::Delete => Some("CmdOrCtrl+Backspace"),
        }
    }
}

/// 视觉分组：组间插入分隔线，组内顺序与组顺序即菜单展示顺序。
pub(super) const ACTION_GROUPS: &[&[ClipboardMenuAction]] = &[
    &[
        ClipboardMenuAction::Paste,
        ClipboardMenuAction::PasteAsPlainText,
        ClipboardMenuAction::PasteAsPath,
        ClipboardMenuAction::Copy,
        ClipboardMenuAction::SaveImage,
    ],
    &[
        ClipboardMenuAction::OpenLink,
        ClipboardMenuAction::SendEmail,
        ClipboardMenuAction::RevealInExplorer,
    ],
    &[
        ClipboardMenuAction::ToggleFavorite,
        ClipboardMenuAction::TogglePinned,
        ClipboardMenuAction::MoveToGroup,
        ClipboardMenuAction::EditNote,
    ],
    &[ClipboardMenuAction::Delete],
];

/// 右键菜单里的可选自定义分组；由命令入口从数据库实时读取。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ClipboardMenuGroup {
    pub id: String,
    pub name: String,
}

/// 前端弹出右键菜单命令的入参。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PopupClipboardItemMenuInput {
    pub item_id: String,
    pub available_actions: Vec<ClipboardMenuAction>,
    pub current_group_id: Option<String>,
    pub is_favorite: bool,
    pub is_pinned: bool,
    pub has_note: bool,
}

/// 构建右键菜单所需的完整上下文，包含命令参数与实时读取的分组列表。
#[derive(Debug, Clone)]
pub(super) struct ClipboardItemMenuRequest {
    pub item_id: String,
    pub available_actions: Vec<ClipboardMenuAction>,
    pub groups: Vec<ClipboardMenuGroup>,
    pub current_group_id: Option<String>,
    pub is_favorite: bool,
    pub is_pinned: bool,
    pub has_note: bool,
}

/// 在当前光标处弹出列表项右键菜单。`available_actions` / `is_favorite` 由
/// 前端传入（来自 `ClipboardItem.availableActions` 与当前状态字段）。
#[tauri::command]
pub async fn popup_clipboard_item_menu(
    app: AppHandle,
    db: State<'_, DatabaseState>,
    input: PopupClipboardItemMenuInput,
) -> Result<()> {
    let _task = crate::commands::track_operation(&app, "popup-clipboard-item-menu")?;
    let pool = db.pool().await;
    let groups = crate::db::groups::list_groups(&pool)
        .await?
        .into_iter()
        .filter(|group| !group.is_hidden)
        .map(|group| ClipboardMenuGroup {
            id: group.id,
            name: group.name,
        })
        .collect::<Vec<_>>();
    let request = ClipboardItemMenuRequest {
        item_id: input.item_id,
        available_actions: input.available_actions,
        groups,
        current_group_id: input.current_group_id,
        is_favorite: input.is_favorite,
        is_pinned: input.is_pinned,
        has_note: input.has_note,
    };

    super::context_window::show_for_clipboard_item(&app, &request).await
}
