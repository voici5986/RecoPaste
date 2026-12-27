use crate::i18n::keys::CommandKey as Key;

/// 返回简体中文 Tauri 命令错误根因文案。
pub fn label(key: Key) -> &'static str {
    match key {
        Key::DragSourceFilesMissing => "拖拽源文件已不存在",
        Key::DragImageMissing => "图片文件已不存在",
        Key::BackupImageUnavailable => "图片原件缺失或不可读，请恢复原件或换用完整备份后重试",
        Key::BackupInvalidImageFileName => "备份数据库包含无效的图片文件名",
        Key::BackupResourceRootInvalid => "备份资源目标根目录不是普通目录",
        Key::BackupResourcePathInvalid => "备份资源包含无效的目标路径",
        Key::BackupResourcePathUnsupported => "备份资源目标路径包含不支持的符号链接或文件类型",
        Key::DragTextEmpty => "文本内容为空",
        Key::ExternalUrlUnsupported => "只能打开 http 或 https 开头的链接",
        Key::PasteTargetUnavailable => "目标窗口已关闭或失去焦点，请重新选中粘贴位置后重试",
        Key::SavedClipInvalidInput => "片段名称或内容无效，或超出长度限制",
        Key::SavedClipNotFound => "找不到该收藏片段",
        Key::SavedClipTemplateOutputTooLarge => "模板生成的文本过长，无法粘贴",
        Key::SavedClipTemplateValuesRequired => "请填写所有模板字段",
        Key::SettingsAutostart => "开机启动",
        Key::SettingsTaskbarIcon => "任务栏图标",
        Key::SettingsSystemRollbackFailed => {
            "设置未保存，部分系统状态也未能恢复。请重试或重启应用。"
        }
    }
}
