# 剪贴板管理器竞品与开源项目调研

查阅日期：2026-12-23。版本口径：RecoPaste 为当前工作树（README 未声明应用版本）；Ditto 以仓库 README 所链接的 3.25.113.0 发布包为参考；CopyQ 与 PasteBar 以查阅时官方仓库 `master` / `main` 内容为准；Windows 系统剪贴板按微软支持文档描述。上游分支会变化，正式决策或复查时应固定到具体 release/tag/commit。

## 范围与方法

重点核对 Ditto、CopyQ、PasteBar、Windows Clipboard History，并以 PowerToys Advanced Paste 作补充。只采用官方 README、官方仓库源码/文档、官方发布说明和微软文档。表格中“未见说明”表示所查来源没有足够证据，不能据此断言产品不具备该能力。跨平台项目只陈述其 Windows 支持或 Windows 明确行为；macOS/Linux 能力不推定为 Windows 可用。

RecoPaste 基线来自 [`README.zh-CN.md`](../../README.zh-CN.md)、[`AGENTS.md`](../../AGENTS.md) 和当前源码。架构调研同时参考现有的[剪贴板捕获流水线](clipboard-capture-pipeline.md)、[预览响应优化](preview-responsiveness.md)、[阶段三审查](phase3-audit.md)及[Markdown 调研](clipboard-markdown-research.md)。对竞品内部架构，只在项目公开源码或文档明确呈现时作描述；功能推断和优先级建议均标为判断。

## RecoPaste 当前能力简表

README 声明支持文本、HTML、RTF、图片、文件和文件夹采集；搜索内容与备注、按类型/来源应用筛选；置顶、收藏、备注、分组和保留策略；预览、复制/粘贴/纯文本粘贴、打开链接、资源管理器定位与拖出；敏感内容识别策略；本地历史及设置、`.recopastebak` 导入导出和加密备份。见 [README 功能段](../../README.zh-CN.md#L17-L36)。

当前设置契约还包括来源应用排除、可配置的主窗口/偏好设置快捷键、Win+V 接管、单击/双击/中键复制粘贴行为，以及列表内置操作的选择与排序。[设置类型](../../src/types/settings.ts#L74-L98)、[过滤设置](../../src/types/settings.ts#L154-L160)

项目架构为仅 Windows 的 Rust-first Tauri：Rust 负责监听、识别、持久化、系统交互，React 负责 UI；剪贴板入库由 SQLite/FTS5 支撑，列表虚拟滚动。见 [`AGENTS.md`](../../AGENTS.md#L5-L5)、[架构边界](../../AGENTS.md#L27-L49)。当前捕获方案有 500ms 快速重复过滤、有界队列及单一 worker；文档仍标记读取前后校验剪贴板序号、worker 持久化失败回执和过滤基准回滚为待实现，候选构建副作用前移也待做。见[流水线状态](clipboard-capture-pipeline.md#L13-L21)及[分步计划](clipboard-capture-pipeline.md#L75-L91)。

## 竞品矩阵（有证据的差异）

| 项目（平台/来源版本）                                                | 已证实的能力                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 与 RecoPaste 有关的观察                                                                                                                                                                    |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Ditto（Windows；官方 README 当前链接 3.25.113.0，2026-12-23 查阅）   | 保存文本、图像、HTML 和自定义格式；托盘/热键打开，双击或 Enter 将条目粘贴到先前窗口；提供安装包与 portable ZIP；README 声明无登录、无云、无遥测。来源：[官方 README](https://github.com/sabrogden/Ditto/blob/master/ReadMe.md)，[release](https://github.com/sabrogden/Ditto/releases/tag/3.25.113.0)。                                                                                                                                                                                                | 自定义剪贴板格式明确列出；RecoPaste README 当前列出文本/HTML/RTF/图片/文件等，未明确承诺任意自定义格式。Ditto 对 portable 分发有直接证据；RecoPaste README 指向 x64/ARM64 安装包。         |
| CopyQ（Windows、Linux、macOS 13+；官方 `master`，查阅日）            | 可存文本、HTML、图像和其他自定义格式；标签页组织、过滤、排序、编辑、拖放、备注/标签；自定义全局快捷键、命令行与脚本；可按指定窗口或文本忽略内容。Windows 提供 installer 和 portable ZIP。来源：[官方 README Features/Windows](https://github.com/hluk/CopyQ/blob/master/README.md#features)。                                                                                                                                                                                                          | tabs、标签、编辑器、脚本/CLI 和按窗口忽略规则是可考察的交互及扩展点；其多平台声明不能直接证明各特性在 Windows 的所有细节一致。                                                             |
| PasteBar（Windows、macOS；官方 `main` 的 README 声明 0.8.0，查阅日） | 历史、可搜索 clips、notes、收藏 clips、collections/tabs/boards、快速粘贴菜单；文本、图像、文件、链接、代码片段；模板/表单、快捷键、自动修剪/长度过滤；自定义数据位置、PIN 保护集合、备份恢复。来源：[官方 README](https://github.com/PasteBar/PasteBarApp/blob/main/README.md#core-features)、[0.8.0 说明](https://github.com/PasteBar/PasteBarApp/blob/main/README.md#whats-new-in-version-080)、[0.7.0 说明](https://github.com/PasteBar/PasteBarApp/blob/main/README.md#whats-new-in-version-070)。 | 固定片段/模板、多窗口 boards、PIN 集合与剪贴板历史是不同工作流层次；自定义位置可云盘/共享盘不等于官方保证同步冲突安全。README 许可为 CC BY-NC（含有限商业例外），不按宽松 OSI 许可证推断。 |
| Windows Clipboard History（Windows 系统能力；微软支持文档查阅日）    | Win+V 打开；初次需启用；最多保留 25 项；重启后清除未固定项，固定项保留；微软还描述跨设备同步选项。来源：[微软 Using the clipboard](https://support.microsoft.com/en-us/windows/apps/using-the-clipboard)、[Windows 快捷键说明](https://support.microsoft.com/en-us/accessibility/windows/keyboard-shortcuts-in-windows)。                                                                                                                                                                              | 系统体验是轻量、内建入口。RecoPaste 的类型/来源过滤、备注分组、预览和备份远超系统历史；微软页面所述云同步属于系统选项，不代表本地第三方应用可直接复用其内部数据。                          |
| PowerToys Advanced Paste（Windows；微软官方开源仓库 `main`，查阅日） | 官方仓库将 Advanced Paste 作为独立模块，公开 Core、Engine、CLI、单元/集成 UI/fuzz 测试项目。来源：[模块目录](https://github.com/microsoft/PowerToys/tree/main/src/modules/AdvancedPaste)。                                                                                                                                                                                                                                                                                                             | 这是格式转换/粘贴工具方向的补充参考，不等同于完整历史管理器；该目录结构可作为模块边界与测试分类的公开证据，不据此推断内部算法或性能。                                                      |

### 能力差距（价值/代价为产品判断）

| 可能差距                             | 证据与边界                                                                                                                                                                                                                                                                                                                                                                    | 价值 / 实现代价（判断）                                                                                                            |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 可选自定义剪贴板格式的保留/查看      | Ditto 与 CopyQ 官方 README 明确称支持 custom formats；RecoPaste README 未作此承诺。Windows 自定义格式由提供方注册，具体格式存在异构性。[Ditto](https://github.com/sabrogden/Ditto/blob/master/ReadMe.md)，[CopyQ](https://github.com/hluk/CopyQ/blob/master/README.md#features)，[微软格式说明](https://learn.microsoft.com/en-us/windows/win32/dataxchg/clipboard-formats)。 | 中高 / 高。可能提升开发工具、办公软件内容往返保真，但需要定义存储/展示/恢复白名单和不可信 payload 处理，避免无界持久化与兼容负担。 |
| 固定片段、模板和快速插入菜单         | PasteBar README 声明 custom saved clips、menus、forms/global templates；RecoPaste 当前主打历史再用，没有在 README 声明模板库。[PasteBar](https://github.com/PasteBar/PasteBarApp/blob/main/README.md#core-features)。                                                                                                                                                         | 高 / 中。与历史记录分离后可支持常用签名、代码和表单；需要独立数据模型、插入规则及编辑 UI。                                         |
| 跨历史的更丰富组织（多集合/标签/板） | CopyQ 明确 tabs/notes/tags；PasteBar 明确 collections/tabs/boards。RecoPaste 已有分组、收藏、备注。[CopyQ](https://github.com/hluk/CopyQ/blob/master/README.md#features)，[PasteBar](https://github.com/PasteBar/PasteBarApp/blob/main/README.md#core-features)。                                                                                                             | 中 / 中高。先评估现有分组是否覆盖常用场景；多层集合会增加查询、导航和迁移成本，不应仅因竞品有而照搬。                              |
| 便携式分发                           | Ditto、CopyQ README 直接列出 portable ZIP；RecoPaste README 当前只指导安装包。[Ditto](https://github.com/sabrogden/Ditto/blob/master/ReadMe.md)，[CopyQ Windows](https://github.com/hluk/CopyQ/blob/master/README.md#windows)。                                                                                                                                               | 中 / 中。适合免安装/受限环境；需明确数据目录、升级、权限和便携盘丢失风险，先验证 Tauri 打包支持。                                  |
| 自动化/脚本入口                      | CopyQ 有公开 CLI 和 scripting API、可配置命令；RecoPaste 对外文档以桌面 UI/快捷键为主。[CopyQ README](https://github.com/hluk/CopyQ/blob/master/README.md#command-line)、[Scripting API](https://copyq.readthedocs.io/en/latest/scripting-api.html)。                                                                                                                         | 对 power user 价值高 / 高代价和安全面。若需求明确，可先评估有限命令/URI 协议及权限模型，不宜直接引入任意脚本执行。                 |
| 条目 PIN/敏感集合锁                  | PasteBar 描述 PIN-protected collections；RecoPaste 有敏感内容采集/显示策略和加密备份，但 README 未声明集合级访问锁。[PasteBar](https://github.com/PasteBar/PasteBarApp/blob/main/README.md#-protected-collections)、[RecoPaste](../../README.zh-CN.md#L35-L36)。                                                                                                              | 中 / 中高。潜在价值取决于共享桌面/本机威胁模型；锁屏若不做静态加密和密钥管理，不能宣传为数据加密。                                 |
| 系统剪贴板云同步                     | Windows 自带历史有微软描述的跨设备同步设置；RecoPaste定位为本地保存。[微软文档](https://support.microsoft.com/en-us/windows/apps/using-the-clipboard)、[RecoPaste README](../../README.zh-CN.md#L17-L19)。                                                                                                                                                                    | 价值可能高 / 极高。涉及端到端加密、账户、冲突和敏感数据风险；当前本地隐私定位下建议不作为近期目标。                                |

以上“差距”仅表示 README/公开资料中的产品表达差异，不证明源码里绝对不存在相应功能。没有列出某能力时，不作为负面事实。

## 架构、性能与质量实践对照

### RecoPaste（本地源码/项目规范）

- Rust 负责剪贴板监听、写回、内容识别和数据库，React/Tauri command/event 负责展示与交互；Windows-only 边界写入项目规范。[AGENTS 架构边界](../../AGENTS.md#L27-L49)
- 采集路径有快速重复过滤和有界单 worker 队列；现有设计文档明确记录通知积压/稳定快照限制及待补的序号校验、失败确认和候选副作用拆分。[流水线](clipboard-capture-pipeline.md#L29-L73)
- 列表/预览已有虚拟滚动、范围查询/缓存、预览按需载入与生命周期优化；预览文档同时说明未完成人工 Windows 桌面复核和真实耗时/内存对比，不将自动测试等同于实机性能证明。[预览优化](preview-responsiveness.md#L33-L40)、[验证状态](preview-responsiveness.md#L56-L70)
- 当前 PR CI 已覆盖 i18n/IPC 契约检查、前后端依赖审计、secret scan、前端 lint/类型/行为测试，以及 Windows 上的 rustfmt/clippy/cargo test；发布流程还生成 SBOM、SHA-256 清单并做原生 Windows 安装启动 smoke。[PR workflow](../../.github/workflows/pr-check.yml#L30-L183)、[release workflow](../../.github/workflows/release.yml#L270-L303)
- 验证边界仍包括真实桌面剪贴板测试默认忽略；安装启动 smoke 不覆盖真实剪贴板格式读写或完整交互。性能优化文档也明确尚无实机耗时/内存对比。[系统剪贴板测试说明](../../src-tauri/src/clipboard/read.rs#L206-L212)、[smoke 范围](../release-verification.md#L23-L39)、[预览验证状态](preview-responsiveness.md#L56-L70)

### 公开竞品实践

- **Ditto：**官方 README 公开的产品形态包括 Windows 托盘/热键历史、任意 clipboard information 类型（文本/图像/HTML/custom formats）及 installer/portable 分发。这里没有据此推断数据库实现、线程模型或缓存策略。[README](https://github.com/sabrogden/Ditto/blob/master/ReadMe.md)
- **CopyQ：**README 明确公开多格式/自定义格式、tabs、过滤、编辑、脚本/CLI，且 README 同时链接 Windows 构建 workflow 与 coverage badge。它们可作为公开扩展性和项目质量入口；badge/工作流存在不等于本次核验了实际覆盖率、Windows 测试结果或性能。[README](https://github.com/hluk/CopyQ/blob/master/README.md)、[Windows workflow](https://github.com/hluk/CopyQ/actions/workflows/build-windows.yml)
- **PasteBar：**README 自述 Tauri 2、Rust、Diesel、React 19/TypeScript/Vite，并在 0.8.0 说明 Quick Paste 提速、窗口分离、history 上限等用户可见变化。该描述支持产品与技术栈事实，但没有提供基准、数据集或测量方法，故不把“更快”作为可量化性能结论。[技术栈](https://github.com/PasteBar/PasteBarApp/blob/main/README.md#️-technology-stack)、[0.8.0](https://github.com/PasteBar/PasteBarApp/blob/main/README.md#whats-new-in-version-080)
- **PowerToys Advanced Paste：**仓库公开独立 Core/Engine/CLI 及 unit/UI/fuzz test 子项目，可借鉴按核心逻辑、执行引擎、入口和测试类型组织模块的方向；这里只描述目录公开结构，不外推模块实现质量或实际 fuzz 覆盖。[目录](https://github.com/microsoft/PowerToys/tree/main/src/modules/AdvancedPaste)
- **Windows Clipboard History：**系统历史最多 25 项、未固定项重启清除，适合作为“轻量临时历史”基线；第三方管理器面临自有持久化、分类和备份责任。[微软文档](https://support.microsoft.com/en-us/windows/apps/using-the-clipboard)

## 优先级建议

1. **P0：先闭合采集正确性并获取实测数据。**按现有流水线方案实现稳定快照有限重读、worker 失败回执/过滤状态回滚，再记录 watcher/候选/队列耗时和丢弃原因；这些直接关系历史完整性，且是 RecoPaste 自己已确认的问题，不依赖竞品猜测。[计划与验收](clipboard-capture-pipeline.md#L75-L91)
2. **P1：验证固定片段/模板需求，做最小独立原型。**PasteBar 有直接产品证据，而固定内容与捕获历史语义不同；先验证常用片段、变量模板、快捷插入需求，再决定是否建独立模型。[PasteBar 功能](https://github.com/PasteBar/PasteBarApp/blob/main/README.md#core-features)
3. **P1/P2：评估自定义格式的可见性和保真策略。**先盘点 Windows 常见格式与安全边界，原型仅支持明确白名单并保留原始格式元信息；不以“CopyQ/Ditto 支持”作为无条件复制所有 payload 的要求。[Ditto](https://github.com/sabrogden/Ditto/blob/master/ReadMe.md)、[CopyQ](https://github.com/hluk/CopyQ/blob/master/README.md#features)、[微软格式](https://learn.microsoft.com/en-us/windows/win32/dataxchg/clipboard-formats)
4. **P2：考虑便携分发和 CLI 的使用场景。**portable 有 Ditto/CopyQ 证据；CLI 有 CopyQ 证据。两项都需评估维护成本，CLI 尤其需要本机 IPC 授权和隐私边界。[Ditto](https://github.com/sabrogden/Ditto/blob/master/ReadMe.md)、[CopyQ CLI](https://github.com/hluk/CopyQ/blob/master/README.md#command-line)
5. **保持本地优先；云同步不列近期。**除非产品定位改变并有明确账户、端到端加密与密钥恢复方案，否则不要从 Windows 系统同步选项推导为 RecoPaste 必须支持。[微软剪贴板说明](https://support.microsoft.com/en-us/windows/apps/using-the-clipboard)

## 来源

- RecoPaste：[`README.zh-CN.md`](../../README.zh-CN.md)、[`AGENTS.md`](../../AGENTS.md)、[剪贴板捕获流水线](clipboard-capture-pipeline.md)、[预览响应优化](preview-responsiveness.md)、[第三阶段审查](phase3-audit.md)、[Markdown 调研](clipboard-markdown-research.md)。
- Ditto：[官方仓库 README](https://github.com/sabrogden/Ditto/blob/master/ReadMe.md)、[官方 3.25.113.0 发布页](https://github.com/sabrogden/Ditto/releases/tag/3.25.113.0)。
- CopyQ：[官方 README](https://github.com/hluk/CopyQ/blob/master/README.md)、[官方 Windows 构建 workflow](https://github.com/hluk/CopyQ/actions/workflows/build-windows.yml)、[官方脚本 API](https://copyq.readthedocs.io/en/latest/scripting-api.html)。
- PasteBar：[官方 README](https://github.com/PasteBar/PasteBarApp/blob/main/README.md)、[官方仓库 0.8.0 发布说明](https://github.com/PasteBar/PasteBarApp/blob/main/WHATS_NEW_0.8.0.md)。
- Windows：[微软 Using the clipboard](https://support.microsoft.com/en-us/windows/apps/using-the-clipboard)、[微软快捷键文档](https://support.microsoft.com/en-us/accessibility/windows/keyboard-shortcuts-in-windows)、[Win32 clipboard formats](https://learn.microsoft.com/en-us/windows/win32/dataxchg/clipboard-formats)。
- PowerToys：[官方 AdvancedPaste 源码目录](https://github.com/microsoft/PowerToys/tree/main/src/modules/AdvancedPaste)。
