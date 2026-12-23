# EcoPaste v2.1.0 借鉴评估与本地改进方案

调研基线：EcoPaste v2.1.0 的 GitHub Release、PR #1497 / #1510；本次实现复核基于 RecoPaste `5ff1289` 及本轮阶段 1 工作区变更（2026-12-23）。本文记录可借鉴的产品语义和验证方法，并按当前源码标注实施状态。RecoPaste 继续以 Rust、Tauri、SQLite 和 React 为实现基线，不移植 EcoPaste 的 Go、NSGo 或 AppKit 代码。MiSans 与字体工作不属于本文范围。

本地清理行为差距以调研开始时的 RecoPaste [HEAD `18836dc`](https://github.com/voici5986/RecoPaste/commit/18836dccd7dc4892ab42659eb9b29f724a9c94a7) 为基线。随后工作区已实现阶段 2：清理时长和数量上限改按 `updated_at`，新增 migration 删除未使用的使用次数和创建时间排序索引，保留 `use_count` 字段及备份契约。新增回归测试覆盖最近复用的旧条目、数量上限和索引移除；Rust 全量测试、Clippy 与 Windows Tauri 打包均通过。源码差距描述仍固定指向调研基线，便于核对修复前后的行为。

## 上游发布内容核实

- [EcoPaste v2.1.0 Release](https://github.com/ayangweb/EcoPaste/releases/tag/v2.1.0) 将 Windows 平台支持列为新功能，说明支持 Windows 10/11，并发布 x64 与 ARM64 安装包。
- 同一 Release 将“保留纯空白剪贴板内容”列为问题修复，指向 [PR #1510](https://github.com/ayangweb/EcoPaste/pull/1510)。因此准确表述是：**v2.1.0 发布了 Windows 支持，并包含空白内容修复**；空白保真是 #1510 修复的 bug，不应描述成 v2.1 新增的独立功能。
- [PR #1497](https://github.com/ayangweb/EcoPaste/pull/1497) 的范围远超单一 UI 页面：Windows 剪贴板格式读写与采集、SQLite 历史和设置、搜索/分组/预览/复制粘贴、系统集成、来源应用规则、数据导入，以及检查和发布链路均在其描述范围内。PR 的发布工作流改动还覆盖 Windows 安装包、校验和、更新清单、appcast 与安装脚本；后续提交补入 ARM64 构建。详见 [PR 文件变更](https://github.com/ayangweb/EcoPaste/pull/1497/files) 与 [ARM64 发布提交](https://github.com/ayangweb/EcoPaste/commit/4f26f52f5cf76245f5ffe746b7c44f40ee1a7894)。PR 描述列出的验证包括 `task verify`、`task check`、`task build-dev`、Windows 构建和 GitHub Actions 检查。
- [PR #1510](https://github.com/ayangweb/EcoPaste/pull/1510) 修复复制换行、Tab、空格会被丢弃，以及普通文本首尾空白被裁剪的问题。其关键语义是仅空字符串为空；非空原文用于内容、哈希、字节数与纯文本回退。该 PR 同时增加采集、数据库往返、复用动作和预览回归。具体改动见 [修复提交](https://github.com/ayangweb/EcoPaste/commit/e13f4629183427b7d7dd87e764300035913d1a94.patch)。PR 说明提到该修复曾记录在 2.0.1 Unreleased，因此它不应被误认为专为 Windows 编写。

## RecoPaste 当前实现核对

### 文本原文保真（阶段 1 已完成）

- [剪贴板读取](../../src-tauri/src/clipboard/read.rs#L190-L200) 现在只把原始空字符串视为无文本；纯空白文本可进入采集，HTML/RTF 仍要求同时存在非空纯文本回退。
- [入库转换](../../src-tauri/src/clipboard/ingest.rs#L27-L69) 生成有界可见空白摘要；[`draft_from_text`](../../src-tauri/src/clipboard/ingest.rs#L104-L172) 与 [`build_item_with_settings`](../../src-tauri/src/clipboard/ingest.rs#L216-L366) 将原文用于 plain 内容、搜索文本、哈希和字节数。普通文本摘要仍可裁剪边缘空白；纯空白摘要和预览都最多输出 256 个字符。
- [写回路径](../../src-tauri/src/clipboard/write.rs#L46-L99) 按记录原表示或纯文本 fallback 写入，不对内容做空白规范化。预览查询对纯空白文本输出可见符号；HTML/RTF 预览仍使用纯文本 fallback。
- 自动验证覆盖纯空串拒收、纯空白与首尾空白保真、HTML/RTF fallback、数据库精确往返、不同空白不碰撞，以及写回内容选择。Rust 全量测试与 Clippy 通过；触碰系统剪贴板的桌面集成测试仍按项目约定忽略，未在本轮运行。

### 清理规则与最近使用时间对齐（已完成）

这是经源码核实的独立本地问题，与 EcoPaste PR 无关。[`upsert_item`](../../src-tauri/src/db/items.rs#L64-L103) 在同内容冲突时只递增 `use_count` 并刷新 `updated_at`，不会改动原 `created_at`；列表 SQL 则按 `is_pinned DESC, updated_at DESC, created_at DESC` 排序，即置顶项优先、其余按最近更新时间靠前，见 [`fetch_items`](../../src-tauri/src/db/items.rs#L509-L523)。

调研基线中的 [`cleanup_history`](https://github.com/voici5986/RecoPaste/blob/18836dccd7dc4892ab42659eb9b29f724a9c94a7/src-tauri/src/db/items.rs#L365-L407) 曾使用 `created_at` 判断保留期和数量上限。当前实现已改按 `updated_at` 清理，数量上限以 `created_at` 作为更新时间相同时的稳定次序；收藏和置顶项继续受到保护。回归测试覆盖最近复用的旧条目，migration 0008 删除了未使用的旧排序索引。该阶段已完成，不再列为待实施工作。

当前按已写入的 `updated_at` 定义“最近使用”：时长清理比较 `updated_at`，数量上限按 `updated_at DESC, created_at DESC` 选择要保留的普通项。需注意 [`updateOnReuse`](../../src-tauri/src/settings/model.rs#L299-L307) 关闭时，显式复制/粘贴不调用 `increment_item_use_count`，因此不会刷新 `updated_at`；同内容再次采集仍会在 upsert 中刷新。

### `use_count` 与排序/持久化契约

当前列表排序 SQL 不引用 `use_count`；前端 [`ClipboardItem` 类型](../../src/types/clipboard.ts#L33-L54) 暴露 `useCount`，但生产界面没有消费它。迁移 [0006](../../src-tauri/migrations/0006_clipboard_items_alternate_order.sql) 建立了 `idx_clipboard_items_use_count_order`，其排序键不对应当前的列表 `ORDER BY`，因此不承担当前排序需求。

计数仍有持久化语义：同内容入库 upsert 总会递增它；`updateOnReuse` 开启时，显式复制/粘贴复用也会调用 [`increment_item_use_count`](../../src-tauri/src/commands/clipboard.rs#L396-L419)；[backup merge](../../src-tauri/src/backup/mod.rs#L2314-L2397) 读取、写入并绑定该字段。它也存在于已发布的 [初始 SQLite schema](../../src-tauri/migrations/0001_init.sql#L20-L43)，迁移 0002 会合并重复记录的计数。若保留最近使用排序，计数并非排序所需；移除字段仍会改变已发布 SQLite schema、备份导入契约和“复用时更新记录”设置语义。迁移 [0008](../../src-tauri/migrations/0008_remove_unused_use_count_order_index.sql) 删除使用次数和创建时间两个旧排序索引，并不移除 `use_count` 列或这些语义。建议先确认是否保留该设置及计数用途，再通过独立的新 migration 处理列变更和备份代码；不要只删 Rust 字段，也不要改写已发布 migration。

## 重新评估后的实施计划

状态说明：**已完成**表示当前源码与测试已覆盖。原方案阶段 3、4 不纳入当前计划；如后续出现明确需求，再单独评估。

### 阶段 1（P0，已完成）：采集和持久化保留非空原文

**范围**

- 将空值判定收敛为原始字符串是否为空；空字符串仍不采集，空格、Tab、换行、CRLF、Unicode 空白及首尾空白文本均可采集。
- `content`、`search_text`、内容哈希、UTF-8 字节数和富文本纯文本回退均以原文为准。摘要是展示派生值：普通文本可继续压缩边缘空白；纯空白摘要需有长度上限，并由列表/预览标题显示可读的空白符号，不把展示符号写回内容。
- 纯文本子类型识别可使用规范化视图，但不能用该视图替代存储/写回原文。检查 `read.rs`、`ingest.rs`、列表查询、复制/粘贴和写回路径是否还有影响原文的 trim。

**关键决策**：保留现有“没有 OS 纯文本回退的 HTML/RTF 不入库”策略，除非另有产品需求；仅放宽对非空白字符的错误假设。搜索索引可以存原文，但不承诺 FTS 能以空白字符命中。

**验收**

- Rust 单元测试覆盖纯空串仍被拒绝、各类非空白串完整保存、首尾空白保留、HTML/RTF 的 plain fallback 保真，以及 hash/byte size 基于原文。
- SQLite 集成测试验证精确原文往返、相同原文去重、不同空白不碰撞；写回路径测试验证普通与纯文本复制都不裁剪内容，回环抑制 hash 与实际写入串一致。
- Windows 桌面集成测试可作为持续验证中的真实剪贴板检查；自动单元测试不能替代真实格式链路检查。

**实现结果**：读取和入库仅拒绝空字符串，原始纯文本及 HTML/RTF 的纯文本 fallback 都保留空白；摘要和预览把纯空白转换成有长度边界的可见符号。纯文本子类型识别继续使用内部 trim 后的视图，不影响存储和写回原文。相关自动测试已通过，真实系统剪贴板实测留在持续验证中。

**风险/非目标**：老记录中已丢失的空白无法从数据库恢复；新旧规范化历史可能并存，内容哈希语义变化需接受同一旧内容与新原文出现不同记录。原始字节数会计入文本大小限制。此阶段不改变图片/文件语义、敏感内容策略或 URL/路径打开操作的规范化。

### 阶段 2（已完成）：清理规则与最近使用顺序对齐

**实现状态**：时长清理按 `updated_at`；普通项数量上限按 `updated_at DESC, created_at DESC` 保留；继续跳过收藏和置顶项。此为本地独立修复，不归因于 EcoPaste v2.1.0。

**关键决策**：已选择以已写入 `updated_at` 定义“最近使用”。当前实现保持 `updateOnReuse=false` 的现有含义：显式复制/粘贴不会刷新时间；相同内容再次采集会刷新时间。如产品希望任何复用都延寿，应单独调整设置语义并说明。

**已有验证**

- 以固定时间戳构造老 `created_at`、新 `updated_at` 的同内容复用项：时长清理后保留；`updated_at` 早于 cutoff 的未收藏/未置顶项仍被删。已由 `cleanup_history_uses_last_reused_time_and_keeps_pinned_and_favorite` 覆盖。
- 数量上限测试中，最近复用的老项目进入保留集合，较新创建但较久未用的项目按更新时间被删除；收藏/置顶项目在时长和数量清理下均保留。`cleanup_history_enforces_max_count_keeping_pinned_and_favorite` 覆盖最近复用项目。
- 保留现有列表排序测试，并验证创建时间只作为更新时间相同情况下的稳定次序。
- migration 后 `idx_clipboard_items_use_count_order` 和 `idx_clipboard_items_created_order` 均不存在；不移除 `use_count` 列或其当前备份契约。由 `migrations_remove_unused_use_count_order_index` 覆盖索引清理。

**已处理的兼容事项**：新增 migration 移除未使用的索引，没有移除 `use_count` 列，也没有改变其累积或备份契约。清理结果改变已由阶段实现和测试覆盖。

## 持续验证：Windows 格式与发布链路回归

**当前状态**：发布链路已有安装包校验、SBOM 和 Windows x64/ARM64 原生 runner 安装启动 smoke。它验证工件和启动存活，不覆盖完整剪贴板交互；现有真实系统剪贴板测试也不能替代完整格式链路回归。

**后续范围**：在可用的 Windows 实机或原生 runner 上验证 `CF_UNICODETEXT`、HTML/RTF、PNG/DIB、`CF_HDROP` 的读取、入库、展示和写回，并覆盖监听回环。把真实系统验证与单元测试区分；不能用跨平台跳过报告代替通过。按 RecoPaste 现有工具链扩展，不复用上游 workflow 或 NSGo 命令。

**验收**：发布候选文件校验和通过，安装/启动 smoke 报告为 `passed`；系统格式读写及监听回环结果单独记录，注明实际测试的目标架构与桌面环境。

**风险/非目标**：真实 Office/浏览器格式和桌面会话依赖环境，CI 可用性可能限制覆盖；不承诺 Linux/macOS 支持，也不以 Release 版本号代替功能回归。

## 与剪贴板捕获流水线方案的衔接

捕获流水线另见 [`clipboard-capture-pipeline.md`](clipboard-capture-pipeline.md)，不与上述 EcoPaste 产品语义借鉴内容合并。当前代码已具备 500ms 快速重复过滤、有界入库队列和单一 worker；入队失败会恢复快速过滤基准。仍待评估的可靠性问题包括读取 payload 前后检查剪贴板序号，以及 worker 持久化失败后回告 watcher、撤销仍对应当前内容的过滤基准。图片落盘和文件类型检查发生在快速过滤之前，但图片按内容哈希幂等落盘、缩略图已移出复制热路径；应先测量实际耗时，再决定是否拆分候选构建。队列等待、候选耗时和重试等观测数据目前也不足以支持调参。

因此，捕获流水线的后续工作应先围绕稳定快照和持久化失败恢复做可靠性评估；性能拆分与阈值调整放在获得 Windows 实测数据之后。

## 总体非目标

- 不移植 EcoPaste 的 Go、NSGo、AppKit 实现，也不新增这些语言、框架或依赖。
- 不把 EcoPaste 的 Windows PR 范围直接视为 RecoPaste 的需求清单；本项目继续遵守 Rust-First 和仅 Windows 的边界。
- 不修改已发布 migration；新增设置/数据库契约变更必须给出兼容与备份策略。
- 不纳入 MiSans、字体资源或其他现有字体/预览工作区改动。
