# RecoPaste 0.1.0 (2026-12-27)

## 简体中文

### ✨ 新功能

- 搜索剪贴板文本和备注，按内容类型或来源应用筛选。可以置顶、分组，再将内容粘贴回刚才使用的应用。
- 预览图片、文件、Markdown 和代码。在排版视图与原文之间切换时，粘贴内容保持不变。
- 保存常用片段和模板，支持自定义输入字段、日期和时间。
- 设置忽略的应用、历史保留期限，并在内置字体和系统字体之间切换。
- 导出和恢复历史记录与常用片段，可选用密码加密。明文备份会排除识别为敏感的内容。

### ⚡️ 性能优化

- 可在轻量模式和性能模式之间选择。轻量模式在主窗口隐藏 5 秒后暂停列表查询、缩减缓存，还会降低 WebView2 内存占用。
- 大图预览使用临时缩图以减少内存占用，原图保持不变。

### ⚠️ 升级说明

- 请根据 Windows 设备架构选择 x64 或 ARM64 安装包。安装包暂未签名，新版本请从 GitHub Releases 下载。

## English

### ✨ Features

- Search clipboard text and notes, or filter by content type and source app. Pin items, organize them in groups, and paste them back into the app you were using.
- Preview images, files, Markdown, and code. Switch between formatted text and the original without changing what gets pasted.
- Save reusable clips and templates with input fields, dates, and times.
- Choose which apps to ignore, how long to keep history, and whether to use the bundled or system font.
- Export and restore history and saved clips with optional password protection. Unencrypted backups exclude items identified as sensitive.

### ⚡️ Performance

- Choose between lightweight and performance modes. After the main window has been hidden for five seconds, lightweight mode pauses list queries and trims the cache. It also reduces WebView2 memory use.
- Large image previews use temporary, scaled images to reduce memory use while keeping the original intact.

### ⚠️ Upgrade Notice

- Choose the x64 or ARM64 installer for your Windows PC. The installers are unsigned. Download updates from GitHub Releases.
