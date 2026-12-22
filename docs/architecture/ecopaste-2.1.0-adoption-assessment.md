# EcoPaste v2.1.0 借鉴评估与本地改进方案

调研基线：EcoPaste v2.1.0 的 GitHub Release、PR #1497 / #1510 与 RecoPaste 当前源码（2026-12-22）。本文记录可借鉴的产品语义和验证方法；RecoPaste 继续以 Rust、Tauri、SQLite 和 React 为实现基线，不移植 EcoPaste 的 Go、NSGo 或 AppKit 代码。MiSans 与字体工作不属于本文范围。

本地清理行为差距以调研开始时的 RecoPaste [HEAD `18836dc`](https://github.com/voici5986/RecoPaste/commit/18836dccd7dc4892ab42659eb9b29f724a9c94a7) 为基线。随后工作区已实现阶段 2：清理时长和数量上限改按 `updated_at`，新增 migration 删除未使用的使用次数和创建时间排序索引，保留 `use_count` 字段及备份契约。新增回归测试覆盖最近复用的旧条目、数量上限和索引移除；Rust 全量测试、Clippy 与 Windows Tauri 打包均通过。源码差距描述仍固定指向调研基线，便于核对修复前后的行为。

## 上游发布内容核实

- [EcoPaste v2.1.0 Release](https://github.com/ayangweb/EcoPaste/releases/tag/v2.1.0) 将 Windows 平台支持列为新功能，说明支持 Windows 10/11，并发布 x64 与 ARM64 安装包。
- 同一 Release 将“保留纯空白剪贴板内容”列为问题修复，指向 [PR #1510](https://github.com/ayangweb/EcoPaste/pull/1510)。因此准确表述是：**v2.1.0 发布了 Windows 支持，并包含空白内容修复**；空白保真是 #1510 修复的 bug，不应描述成 v2.1 新增的独立功能。
- [PR #1497](https://github.com/ayangweb/EcoPaste/pull/1497) 的范围远超单一 UI 页面：Windows 剪贴板格式读写与采集、SQLite 历史和设置、搜索/分组/预览/复制粘贴、系统集成、来源应用规则、数据导入，以及检查和发布链路均在其描述范围内。PR 的发布工作流改动还覆盖 Windows 安装包、校验和、更新清单、appcast 与安装脚本；后续提交补入 ARM64 构建。详见 [PR 文件变更](https://github.com/ayangweb/EcoPaste/pull/1497/files) 与 [ARM64 发布提交](https://github.com/ayangweb/EcoPaste/commit/4f26f52f5cf76245f5ffe746b7c44f40ee1a7894)。PR 描述列出的验证包括 `task verify`、`task check`、`task build-dev`、Windows 构建和 GitHub Actions 检查。
- [PR #1510](https://github.com/ayangweb/EcoPaste/pull/1510) 修复复制换行、Tab、空格会被丢弃，以及普通文本首尾空白被裁剪的问题。其关键语义是仅空字符串为空；非空原文用于内容、哈希、字节数与纯文本回退。该 PR 同时增加采集、数据库往返、复用动作和预览回归。具体改动见 [修复提交](https://github.com/ayangweb/EcoPaste/commit/e13f4629183427b7d7dd87e764300035913d1a94.patch)。PR 说明提到该修复曾记录在 2.0.1 Unreleased，因此它不应被误认为专为 Windows 编写。

## RecoPaste 当前差距与独立本地问题

### 文本原文保真

- [剪贴板读取](../../src-tauri/src/clipboard/read.rs#L190-L207) 在 `text_contains_kind` 用 `trim().is_empty()` 判断纯文本、HTML 和 RTF 是否存在。`get_text()` 读出的字符串本身没有在这里改写，但仅空白表示会被分类为无效，因而无法进入 ingest。`read_optional` 对 HTML/RTF 采用 `is_empty()`，与后续判定还有一层差异。
- [入库转换](../../src-tauri/src/clipboard/ingest.rs#L27-L35) 会 trim 摘要输入；[draft_from_text](../../src-tauri/src/clipboard/ingest.rs#L68-L81) 又把 `text.text.trim()` 作为有效性条件和 `plain` 值，之后 plain 内容、搜索文本及摘要都基于该裁剪结果。因此这里会实际丢掉纯空白条目和普通文本的首尾空白。HTML/RTF 源串本身仍被单独保存，但其纯文本回退会被裁剪。
- [预览查询 DTO](../../src-tauri/src/clipboard/query.rs#L43-L61) 仅提供 `text`，注释明确 HTML/RTF 返回 `search_text` 而不返回富文本源；[预览 viewer](../../src/pages/Preview/components/PreviewContent.tsx#L101-L159) 把文本族 payload 的 `text` 按纯文本行显示。当前 HTML/RTF 记录的预览因此使用纯文本回退。

### 清理时长与数量上限使用创建时间（调研基线）

这是经源码核实的独立本地问题，与 EcoPaste PR 无关。[`upsert_item`](../../src-tauri/src/db/items.rs#L64-L103) 在同内容冲突时只递增 `use_count` 并刷新 `updated_at`，不会改动原 `created_at`；列表 SQL 则按 `is_pinned DESC, updated_at DESC, created_at DESC` 排序，即置顶项优先、其余按最近更新时间靠前，见 [`fetch_items`](../../src-tauri/src/db/items.rs#L509-L523)。

但调研基线中的 [`cleanup_history`](https://github.com/voici5986/RecoPaste/blob/18836dccd7dc4892ab42659eb9b29f724a9c94a7/src-tauri/src/db/items.rs#L365-L407) 保留时长条件使用 `created_at < cutoff`，数量上限也按非收藏/非置顶项的 `created_at DESC` 保留前 N 条。于是一个创建较早、近期持续复用的普通条目会在时长清理时过期；数量清理也可能删除它，而列表排序仍把它排在未复用的新条目前面。清理查询已明确排除收藏和置顶项，这两类项目已有保护。

建议把“最近使用”一致定义为 `updated_at`：时长清理比较 `updated_at`，数量上限按 `updated_at DESC, created_at DESC` 选择要保留的普通项。需要同步考虑 [`updateOnReuse`](../../src-tauri/src/settings/model.rs#L299-L307)：关闭时，显式复制/粘贴不调用 `increment_item_use_count`，因此不会刷新 `updated_at`；同内容再次采集仍会在 upsert 中刷新。实施前应确认这是否就是用户期望的“最近使用”口径。

### `use_count` 与排序/持久化契约

当前列表排序 SQL 不引用 `use_count`；前端 [`ClipboardItem` 类型](../../src/types/clipboard.ts#L33-L54) 暴露 `useCount`，但生产界面没有消费它。迁移 [0006](../../src-tauri/migrations/0006_clipboard_items_alternate_order.sql) 建立了 `idx_clipboard_items_use_count_order`，其排序键不对应当前的列表 `ORDER BY`，因此不承担当前排序需求。

计数仍有持久化语义：同内容入库 upsert 总会递增它；`updateOnReuse` 开启时，显式复制/粘贴复用也会调用 [`increment_item_use_count`](../../src-tauri/src/commands/clipboard.rs#L396-L419)；[backup merge](../../src-tauri/src/backup/mod.rs#L2314-L2397) 读取、写入并绑定该字段。它也存在于已发布的 [初始 SQLite schema](../../src-tauri/migrations/0001_init.sql#L20-L43)，迁移 0002 会合并重复记录的计数。若保留最近使用排序，计数并非排序所需；移除字段仍会改变已发布 SQLite schema、备份导入契约和“复用时更新记录”设置语义。当前工作区的 [0008 migration](../../src-tauri/migrations/0008_remove_unused_use_count_order_index.sql) 删除使用次数和创建时间两个旧排序索引，并不移除 `use_count` 列或这些语义。建议先确认是否保留该设置及计数用途，再通过独立的新 migration 处理列变更和备份代码；不要只删 Rust 字段，也不要改写已发布 migration。

## 分阶段方案

### 阶段 1（P0）：采集和持久化保留非空原文

**范围**

- 将空值判定收敛为原始字符串是否为空；空字符串仍不采集，空格、Tab、换行、CRLF、Unicode 空白及首尾空白文本均可采集。
- `content`、`search_text`、内容哈希、UTF-8 字节数和富文本纯文本回退均以原文为准。摘要是展示派生值：普通文本可继续压缩边缘空白；纯空白摘要需有长度上限，并由列表/预览标题显示可读的空白符号，不把展示符号写回内容。
- 纯文本子类型识别可使用规范化视图，但不能用该视图替代存储/写回原文。检查 `read.rs`、`ingest.rs`、列表查询、复制/粘贴和写回路径是否还有影响原文的 trim。

**关键决策**：保留现有“没有 OS 纯文本回退的 HTML/RTF 不入库”策略，除非另有产品需求；仅放宽对非空白字符的错误假设。搜索索引可以存原文，但不承诺 FTS 能以空白字符命中。

**验收**

- Rust 单元测试覆盖纯空串仍被拒绝、各类非空白串完整保存、首尾空白保留、HTML/RTF 的 plain fallback 保真，以及 hash/byte size 基于原文。
- SQLite 集成测试验证精确原文往返、相同原文去重、不同空白不碰撞；写回路径测试验证普通与纯文本复制都不裁剪内容，回环抑制 hash 与实际写入串一致。
- Windows 桌面集成测试可作为阶段 5 的真实剪贴板验证；自动单元测试不能替代真实格式链路检查。

**风险/非目标**：老记录中已丢失的空白无法从数据库恢复；新旧规范化历史可能并存，内容哈希语义变化需接受同一旧内容与新原文出现不同记录。原始字节数会计入文本大小限制。此阶段不改变图片/文件语义、敏感内容策略或 URL/路径打开操作的规范化。

### 阶段 2（P1）：清理规则与最近使用顺序对齐

**范围**：时长清理改按 `updated_at`；普通项数量上限按 `updated_at DESC, created_at DESC` 排序保留；继续跳过收藏和置顶项。此为本地独立修复，不归因于 EcoPaste v2.1.0。

**关键决策**：已选择以已写入 `updated_at` 定义“最近使用”。当前实现保持 `updateOnReuse=false` 的现有含义：显式复制/粘贴不会刷新时间；相同内容再次采集会刷新时间。如产品希望任何复用都延寿，应单独调整设置语义并说明。

**验收**

- 以固定时间戳构造老 `created_at`、新 `updated_at` 的同内容复用项：时长清理后保留；`updated_at` 早于 cutoff 的未收藏/未置顶项仍被删。已由 `cleanup_history_uses_last_reused_time_and_keeps_pinned_and_favorite` 覆盖。
- 数量上限测试中，最近复用的老项目进入保留集合，较新创建但较久未用的项目按更新时间被删除；收藏/置顶项目在时长和数量清理下均保留。`cleanup_history_enforces_max_count_keeping_pinned_and_favorite` 覆盖最近复用项目。
- 保留现有列表排序测试，并验证创建时间只作为更新时间相同情况下的稳定次序。
- migration 后 `idx_clipboard_items_use_count_order` 和 `idx_clipboard_items_created_order` 均不存在；不移除 `use_count` 列或其当前备份契约。由 `migrations_remove_unused_use_count_order_index` 覆盖索引清理。

**风险/非目标**：修改清理查询不需要改变记录 schema，但需要新增 migration 移除未使用的索引；会立即改变用户现有保留期和数量上限下的删除结果，需在变更说明中注明。此阶段不移除 `use_count`，也不改变它的累积或展示契约。

### 阶段 3（P2）：按来源应用配置采集策略

**范围**：当前 [`Filters`](../../src-tauri/src/settings/model.rs#L252-L269) 只有 `excluded_app_ids`，偏好页也只有 `source.excludedApps`；watcher 在读取前按该集合过滤，见 [`watcher.rs`](../../src-tauri/src/clipboard/watcher.rs#L732-L750)。来源应用以 Windows exe 绝对路径作为 ID，见 [`source.rs`](../../src-tauri/src/clipboard/source.rs#L1-L20)。命令式 [`read_clipboard`](../../src-tauri/src/commands/clipboard.rs#L73-L125) 当前没有相同的排除检查，策略入口需要明确一致性。

**关键决策**：推荐为每个来源应用定义明确模式（默认采集、仅纯文本、排除），以原有 `excludedAppIds` 映射到“排除”，并用 serde 默认值兼容旧 settings.json。新规则使用精确 app ID；来源探测失败沿用全局设置。对自动监听和手动重新读取统一应用策略，除非产品明确选择让用户主动读取绕过规则。新增/迁移设置时同时检查设置备份导入/导出。

**验收**：测试三种模式与 HTML/RTF/plain 同时存在时的优先级；验证旧配置加载后排除行为不变、未知 app ID 规则被保留、来源未知时全局策略生效；watcher 与命令式读取对同一策略给出一致结果；中英文设置文案与设置 patch 都通过。

**风险/非目标**：exe 路径可能随安装位置改变；ID 未匹配时按全局设置处理会继续采集。此阶段不实现任意进程识别、通配符规则、平台扩展或按内容类型逐项配置。

### 阶段 4（P3）：提供安全的富文本预览

**范围**：在 Rust 预览 DTO 中按条目格式提供 HTML/RTF 原表示，同时继续提供 plain fallback；前端按 `subKind` 选择 HTML、RTF 或纯文本 viewer。HTML 渲染必须经过 DOMPurify；当前 DOMPurify 仅用于 [`ClipboardGroupIcon`](../../src/components/ClipboardGroupIcon/index.tsx)，不能据此视为预览已清理。为 RTF 选择可审计的解析/渲染路径，解析失败回退 plain text。

**关键决策**：敏感记录开启脱敏时不得把未脱敏 HTML/RTF 原文返回 viewer；纯文本 fallback 保持当前脱敏语义。为大 payload 设资源边界，避免丢失现有纯文本大内容的虚拟化保护；损坏/未知格式一律可回退纯文本。

**验收**：测试 HTML 脚本/事件属性/危险 URL 被清理，合法基本格式仍可见；RTF 基础格式、畸形输入和解析失败回退；敏感内容不从富文本字段泄漏；超长记录切换、滚动、复制选择和布局正常。

**风险/非目标**：富文本渲染器会增加安全与性能面，需评估 RTF 依赖和 bundle/IPC 大小。MiSans、字体选择或字形视觉调整不属于此阶段；不改变历史内容、数据库 schema 或富文本粘贴语义。

### 阶段 5（可选）：Windows 格式与发布链路回归

**范围**：验证 Windows 原生格式输入/输出及实际发布工件，包括 `CF_UNICODETEXT`、HTML/RTF、PNG/DIB、`CF_HDROP`，不同 x64/ARM64 构建的安装与启动证据。当前仓库的 [release verification](../release-verification.md) 覆盖安装包校验、SBOM 和 Windows 原生 runner 启动存活；它明确不是完整剪贴板交互测试。

**关键决策**：把 Windows 实机/原生 runner 证据与单元测试区分；不能用跨平台跳过报告代替通过。按现有 RecoPaste 工具链扩展回归，不复用上游 workflow 或 NSGo 命令。

**验收**：在 Windows x64 与 ARM64 runner（或对应实机）记录系统格式读取、入库、预览、写回以及剪贴板监听回环测试；发布候选文件校验和通过，安装/启动 smoke 报告明确为 `passed`。

**风险/非目标**：真实 Office/浏览器格式和桌面会话依赖环境，CI 可用性可能限制覆盖；不承诺 Linux/macOS 支持，也不以 Release 版本号代替功能回归。

## 总体非目标

- 不移植 EcoPaste 的 Go、NSGo、AppKit 实现，也不新增这些语言、框架或依赖。
- 不把 EcoPaste 的 Windows PR 范围直接视为 RecoPaste 的需求清单；本项目继续遵守 Rust-First 和仅 Windows 的边界。
- 不修改已发布 migration；新增设置/数据库契约变更必须给出兼容与备份策略。
- 不纳入 MiSans、字体资源或其他现有字体/预览工作区改动。
