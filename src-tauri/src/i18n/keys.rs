#[derive(Debug, Clone, Copy)]
pub enum ClipboardMenuKey {
    Paste,
    PasteAsPlainText,
    PasteAsPath,
    Copy,
    SaveImage,
    OpenLink,
    SendEmail,
    RevealInExplorer,
    Favorite,
    Unfavorite,
    PinItem,
    UnpinItem,
    MoveToGroup,
    AddNote,
    EditNote,
    Delete,
}

#[derive(Debug, Clone, Copy)]
pub enum CommandKey {
    DragSourceFilesMissing,
    DragImageMissing,
    BackupImageUnavailable,
    BackupInvalidImageFileName,
    BackupResourceRootInvalid,
    BackupResourcePathInvalid,
    BackupResourcePathUnsupported,
    DragTextEmpty,
    ExternalUrlUnsupported,
    PasteTargetUnavailable,
    SavedClipInvalidInput,
    SavedClipNotFound,
    SavedClipTemplateOutputTooLarge,
    SavedClipTemplateValuesRequired,
    SettingsAutostart,
    SettingsTaskbarIcon,
    SettingsSystemRollbackFailed,
}

#[derive(Debug, Clone, Copy)]
pub enum TrayKey {
    Preference,
    StartListening,
    StopListening,
    OpenSourceAddress,
    Version,
    Relaunch,
    Exit,
}
