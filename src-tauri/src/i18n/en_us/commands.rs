use crate::i18n::keys::CommandKey as Key;

/// 返回美式英文 Tauri 命令错误根因文案。
pub fn label(key: Key) -> &'static str {
    match key {
        Key::DragSourceFilesMissing => "The dragged source files no longer exist",
        Key::DragImageMissing => "The image file no longer exists",
        Key::BackupImageUnavailable => {
            "Image missing or unreadable. Restore the original or use a complete backup and retry"
        }
        Key::BackupInvalidImageFileName => {
            "The backup database contains an invalid image file name"
        }
        Key::BackupResourceRootInvalid => "The backup resource root is not a regular directory",
        Key::BackupResourcePathInvalid => {
            "The backup contains an invalid resource destination path"
        }
        Key::BackupResourcePathUnsupported => {
            "The backup resource destination contains an unsupported symlink or file type"
        }
        Key::DragTextEmpty => "Text content is empty",
        Key::ExternalUrlUnsupported => "Only links starting with http or https can be opened",
        Key::PasteTargetUnavailable => "The target window closed or lost focus. Select the paste location and try again.",
        Key::SavedClipInvalidInput => "The saved clip name or content is invalid or too long",
        Key::SavedClipNotFound => "The saved clip could not be found",
        Key::SavedClipTemplateOutputTooLarge => "The generated template text is too large to paste",
        Key::SavedClipTemplateValuesRequired => "Enter a value for every template field",
        Key::SettingsAutostart => "launch at login",
        Key::SettingsTaskbarIcon => "taskbar icon",
        Key::SettingsSystemRollbackFailed => {
            "Settings were not saved, and some system changes could not be undone. Retry or restart the app."
        }
    }
}
