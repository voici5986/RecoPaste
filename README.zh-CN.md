<div align="center">
  <img src="./public/logo.png" alt="RecoPaste 图标" width="88" height="88" />

# RecoPaste

**注重隐私、数据本地保存的 Windows 剪贴板历史管理器。**

[下载安装](https://github.com/voici5986/RecoPaste/releases) ·
[English](./README.md) ·
[参与贡献](./CONTRIBUTING.zh-CN.md)

  <img alt="仅支持 Windows" src="https://img.shields.io/badge/Platform-Windows%20only-0078D4?style=flat-square&logo=windows&logoColor=white" />
  <img alt="Rust 优先" src="https://img.shields.io/badge/Rust-first-DEA584?style=flat-square&logo=rust&logoColor=white" />
  <img alt="Tauri v2" src="https://img.shields.io/badge/desktop-Tauri%20v2-24c8db?style=flat-square" />
</div>

RecoPaste 帮你留住复制过的内容，方便之后查找和复用。它支持文本、图片、文件和富文本历史记录，可搜索、整理、预览并重新粘贴。剪贴板历史与应用设置保存在本机。

> **平台范围：** RecoPaste 仅支持 Windows，不支持 macOS 和 Linux。

## 安装

1. 打开 [Releases 发布页](https://github.com/voici5986/RecoPaste/releases)。
2. 下载与你的设备架构匹配的 Windows 安装包（`x64` 或 `ARM64`）。
3. 运行安装程序并启动 RecoPaste。

安装包暂未进行数字签名。安装前可按[下载校验说明](./docs/release-verification.zh-CN.md#校验下载文件)核对 SHA-256。

默认快捷键：按 `Alt+Shift+C` 打开剪贴板历史，按 `Alt+Shift+X` 打开偏好设置。快捷键可以在偏好设置中修改。RecoPaste 不会在后台自动更新；新版本请从 Releases 发布页下载。

## 功能

- **保存常用内容：** 采集纯文本、HTML、RTF、图片、文件和文件夹。
- **快速查找：** 搜索剪贴板文本和备注，按内容类型或来源应用筛选。
- **灵活整理：** 置顶、收藏、添加备注、创建分组，并设置历史保留策略。最近使用的记录会排在前面。
- **预览与复用**　查看文本、图片和文件，复制、粘贴、粘贴为纯文本、打开链接、在资源管理器中定位文件，也可以拖到其它应用。
- **切换文本预览**　默认显示原文。在偏好设置中搜索“文本预览模式”可开启自动识别，也可以临时选择 Markdown 或代码。浏览器附带 HTML 或 RTF 时，只要纯文本还保留 Markdown 标记就能按标记排版。切换预览不改变粘贴格式。
- **收藏常用片段：** 手动保存纯文本、Markdown 和代码；可用 `{{name}}` 创建模板字段，并插入当前日期或时间。识别为敏感内容的片段会隐藏预览并从明文备份排除；本机数据库未加密。
- **快速整理片段**　按名称或内容搜索、编辑、复制，或直接粘贴到先前使用的应用。
- **保护敏感内容：** 默认跳过识别到的高风险内容，例如私钥、服务 Token、AWS 凭据和 JWT；可在偏好设置中调整。
- **备份历史与片段：** 导入和导出 `.recopastebak` 文件，并支持加密备份；明文备份会排除识别为敏感的历史和片段。

## 从 EcoPaste 迁移

RecoPaste 是基于 [EcoPaste](https://github.com/ayangweb/EcoPaste) 衍生并独立维护的项目，面向 Windows 场景采用独立的产品路线，并继续使用 Rust 优先的 Tauri v2 架构。你可以在 RecoPaste 偏好设置中导入 EcoPaste 的 `.ecopastebak` 备份：选择“合并”以保留当前历史，或选择“覆盖”以替换当前历史。导入时会保留 RecoPaste 本机的自启动、管理员权限、快捷键和引导设置。

RecoPaste 使用独立的数据目录和发布流程，不会扫描 EcoPaste 数据库，也不使用 EcoPaste 的更新服务。如果两款应用同时运行，它们都可能采集同一份剪贴板内容。

## 从源码构建

开发环境要求和更多说明见[贡献指南](./CONTRIBUTING.zh-CN.md)。

```bash
pnpm install
pnpm tauri dev
```

构建 Windows 安装包：

```bash
pnpm tauri build
```

## 项目与许可证

RecoPaste 采用 Rust 优先的 [Tauri v2](https://tauri.app/) 架构，使用 React 构建桌面界面，并基于 [Apache License 2.0](./LICENSE) 开源。
