# 第三阶段：全仓架构与技术债审查

审查日期：2026-12-15  
审查基线：`master` / `880721f` 及当前工作树  
审查范围：Rust 后端、剪贴板监听、SQLite 与资源存储、窗口生命周期、React 前端、性能、隐私安全、备份、测试与 CI。

## 2026-12-16 收尾复核

以下第 1–9 节保留初次审查时的证据和建议。当前进度以本节为准。

| 领域       | 已落实的改动                                                  | 回归证据                                                                 |
| ---------- | ------------------------------------------------------------- | ------------------------------------------------------------------------ |
| 历史去重   | 唯一索引、原子 UPSERT 和重复记录元数据合并                    | 从 0001 建库升级，检查备注、分组、计数、唯一性和全文搜索                 |
| 明文备份   | 删除敏感记录后重建 FTS5，再执行 VACUUM                        | 检查数据库文件中敏感正文、搜索词和备注的字节残留，并确认普通记录仍可检索 |
| 导入恢复   | 导出快照和覆盖导入的暂存副本都清除本机恢复任务                | 覆盖无恢复表的旧库、带恢复记录的新库，以及源库保持不变                   |
| 剪贴板列表 | 处理隐藏期间的变化、深页越界、跨页置顶、连续删除及乱序响应    | `tests/clipboardItems.test.ts` 挂载真实 React Hook，模拟后端分页         |
| 设置窗口   | 分离导航、存储统计和备份事件                                  | `tests/preference.test.ts` 检查过期扫描和导入回调                        |
| CI         | 路径按 NUL 分隔，重命名同时检查源和目标，前端任务运行行为测试 | `pnpm check:pr-paths` 覆盖中文、换行和跨目录移动                         |

### 提交前复查

- 清理缓存会保留运行中应用的图标。重新枚举时，缺失的图标会重新提取，若文件名改变则修复已知应用的数据库引用。
- 合并导入按实际写入行数统计，主键或内容哈希重复时跳过，外键等约束错误会回滚。系统设置、快捷键或语言发生变化时，导入完成后提示彻底退出并重新启动。
- 导出和导入共用 JSON 大小及压缩比限制。缺少图片原件时停止操作，提示文件名及恢复方法，避免生成缺图备份。
- 维护锁保护目录稳定性。数据库快照、过滤和覆盖导入的暂存阶段允许继续收录。资源复制、数据库切换和清理仍可能跳过复制事件，日志只记录跳过原因。切换完成后，旧目录清理失败只记警告。
- `docs/**/*.md` 的变更触发前端检查。发布脚本等待进程退出并重试临时目录清理，原生安装与启动仍需在目标平台验收。

### 迁移范围

本轮修改的是尚未发布的 0002 草稿，保留 0001 原文。同一哈希保留最早插入的记录，按首次出现的顺序合并不同非空备注，以换行分隔。分组选最近使用的非空值，时间相同时取 rowid 较大的记录。已执行旧版 0002 草稿的开发库可能遇到 SQLx 校验和不一致。保留原库和备份，勿手动跳过校验。旧草稿已丢弃的备注只能从迁移前的副本恢复。

### Windows x64 验证范围

本机 Rust 测试 216 项通过，7 项忽略。rustfmt、Clippy、TypeScript、Biome、13 项前端行为测试、18 项路径检查和跨端契约检查均通过。构建使用 `pnpm tauri build --bundles nsis -- --locked`。

后续仍需验证 Windows 原生窗口与剪贴板交互、安装后启动和远程 CI；macOS 构建不在当前支持范围内。长列表首次打开和滚动尚无实机性能基线。安装包签名与发布验证见 [发布验证说明](../release-verification.md)，移除应用内更新的决定见 [ADR 0001](../adr/0001-remove-in-app-auto-update.md)。

## 1. 结论摘要

当前工程方向总体正确：业务能力主要在 Rust，前端通过 command/event 与 Rust 交互，SQLite 使用 migration 与 FTS5，列表已采用 Virtuoso 和按范围分页，设置采用 Rust 真相源 + 前端镜像。

本阶段没有发现当前必然导致编译失败的基础问题；数据正确性、隐私边界、后台任务协调和职责拆分仍有 4 类需要先于大规模重构处理的风险：

1. **数据一致性**：剪贴板去重是“先查后写”，且没有唯一约束；监听任务并发时可产生重复历史记录。
2. **后台任务协调**：监听、清理、资源迁移、备份覆盖之间没有统一的停止、排空和切换协议。
3. **备份与隐私边界**：备份导入缺少资源配额和完整回滚；敏感内容默认仍会持久化并进入明文备份。
4. **维护性边界**：前端 `List`、`Preference` 和 `commands/index.ts` 已成为大型编排中心，且存在命令层与设置状态的循环依赖。

建议先做“正确性与安全护栏”，再做可观察的局部拆分；不建议当前直接进行跨 Rust/TS 的大规模目录重构。

## 2. 当前基线与验证结果

### 工作树状态

当前工作树高度 dirty，包含 80+ 个已跟踪文件的删改，以及新增的备份常量文件。现有改动涉及品牌迁移、更新模块删除、旧 onboarding 删除、备份/存储/窗口/剪贴板改动和 CI 改动。本报告没有覆盖、回滚或重写这些改动。

需要特别确认的一项当前改动：

- `src-tauri/src/update.rs`、`src-tauri/src/commands/update.rs`、前端 Update 页面与更新文案被删除；
- `src-tauri/tauri.conf.json` 将 `createUpdaterArtifacts` 改为 `false`；
- `.github/workflows/release.yml` 移除了更新签名密钥。

如果这是 RecoPaste 有意移除自动更新的产品决策，应补一条 ADR/发布说明；如果不是有意行为，这是发布能力回归，应在合并前阻断。

### 已执行检查

本轮复核执行结果：

- `cargo fmt --all -- --check`：通过
- `cargo test`：199 passed，7 ignored
- `cargo clippy -- -D warnings`：被当前工作树中的 4 个未使用符号阻断（`IngestCoordinator::stop_and_drain`、`race_cancelled`、`AppSupervisor::is_drained`、`AppSupervisor::drain`）；加入 `-A dead_code` 后通过，其余 clippy 检查通过
- `git diff --check`：通过

此前审查记录中的 `pnpm tsc`、`pnpm lint` 结果属于当时基线，本轮没有重跑。启用 Tokio `macros` feature 后，当前 Rust 测试可以编译并运行 `tokio::select!`。

7 个 ignored 测试主要触碰真实桌面剪贴板，未被 CI 持续执行。前端没有项目级 test 脚本，CI 目前也没有前端单元/集成测试、依赖审计或 Tauri 启动 smoke test。

## 3. 高优先级问题

### P1-01 去重入库存在并发竞态

**状态：代码层已确认，需补并发测试。**

证据：

- `src-tauri/src/db/items.rs:69-82` 的 `upsert_item` 先查询 `content_hash`，再插入或更新；
- `src-tauri/migrations/0001_init.sql:45` 只有普通索引，没有唯一约束；
- `src-tauri/src/clipboard/watcher.rs:337-344` 每次监听事件都独立 `spawn` 入库任务。

两个任务可以同时查不到同一内容并分别插入。结果是重复历史、`use_count` 不准确、更新事件顺序不稳定。

**建议顺序：**

1. 新增 migration，为去重键建立唯一约束/唯一索引；
2. 将写入改为 SQLite 原子 UPSERT；
3. 增加多任务并发写入同一内容的测试，验证最终只有一行且计数符合预期；
4. 再引入有界 ingest worker，明确事件顺序语义。

### P1-02 图片资源清理可能删除尚未入库的图片

**状态：代码层已确认。**

证据：

- `src-tauri/src/clipboard/ingest.rs:260-284` 先落盘图片；
- `src-tauri/src/clipboard/watcher.rs:337-344` 后台异步入库；
- `src-tauri/src/commands/storage.rs:103-139` 按当前数据库引用集合清理资源；
- `src-tauri/src/commands/storage.rs:398-421` 的暂停只阻止新的 watcher 回调，不等待已派发任务。

可能发生“图片已落盘 → 清理查询未看到 DB 引用 → 删除图片 → 入库成功”的窗口，最终留下缺失图片的历史记录。

**建议：**清理、迁移和备份覆盖前获取 ingest barrier，等待已提交任务完成；短期可增加资源 grace period，不能只依赖当前引用集合。

### P1-03 存储目录热切换没有统一协调后台任务

**状态：代码层已确认设计风险。**

证据：

- `src-tauri/src/db/state.rs:27-36` 只负责关闭并替换 pool；
- watcher 和 cleanup 都是独立 detached task；
- `src-tauri/src/commands/storage.rs:168-237` 暂停 watcher 后直接复制、换目录、重建 pool 和 rebasing；
- watcher、cleanup 任务没有取消、join 或 drain 协议。

切换期间可能出现旧 pool 操作、旧资源路径写入、cleanup 访问旧目录或任务在切换完成后才落库。

**建议的切换协议：**停止接收 → 等待 ingest drain → 停止 cleanup → 关闭 pool → staging/校验/切换目录 → 重建 pool 与资源 store → 恢复任务。

### P1-04 备份导入缺少资源配额，覆盖导入不可完整回滚

**状态：代码层已确认。**

证据：

- `src-tauri/src/backup/mod.rs:842-870` 将输入文件整体读入内存；
- `src-tauri/src/backup/mod.rs:908-914` 直接解压，没有文件数、单文件大小、总解压大小或压缩比上限；
- `src-tauri/src/backup/mod.rs:1024-1065` 覆盖导入分步替换数据库、资源和设置；
- `src-tauri/src/backup/mod.rs:1428-1434` 删除目标资源目录后再复制新目录；
- `src-tauri/src/db/state.rs:32-35` 替换失败时不保证恢复一个可用的旧 pool。

损坏备份、磁盘不足、进程中断或 ZIP bomb 可能造成内存/磁盘耗尽，或留下半成品数据目录。

**建议：**先做 streaming/配额校验和安全路径校验，再做 staging + manifest 校验 + fsync + 原子切换；保留旧数据快照，成功后再清理。

## 4. 隐私与安全问题

### P1-05 敏感内容默认仍会持久化并进入备份

证据：

- `src-tauri/src/settings/model.rs:235-251` 默认 `collect_secrets: true`、`redact_secrets: true`；
- `src-tauri/src/clipboard/ingest.rs:200-209` 识别到 secret 后仍构造完整条目；
- `src-tauri/src/backup/mod.rs:1208-1261` 备份数据库包含 `content`、`search_text`、`note`；
- 明文备份会将 SQLite 和资源直接写入 ZIP。

`redact_secrets` 是展示策略，不是存储策略。密钥、Token、密码仍可能进入 SQLite、FTS、明文备份和用户选定的外部文件。

**建议：**分别建模“是否收录、是否在 UI 脱敏、是否允许导出”；默认不收录高置信 secret，或明文导出前排除并明确提示；补充持久化、搜索、明文备份和加密备份测试。

### P2-06 CSP 与 asset scope 过宽

已处理。生产 CSP 只允许应用自身脚本、样式/图片/字体、Tauri IPC 与必要的 `data:` SVG；脚本不允许 inline，object、非本源 base/form 被禁止。行内样式由 React/Ant Design 运行时使用，故保留 `style-src 'unsafe-inline'`。开发 CSP 单独放开 WebSocket，供 Vite HMR 与 `TAURI_DEV_HOST` 使用。

静态 asset scope 为空；启动和数据目录迁移时，Rust 动态允许当前/目标数据根下的 `resources/`。`convertFileSrc` 只用于该资源树里的剪贴板图片与缓存图标；分组 SVG 使用 `data:`，不加载远程内容。Tauri 的运行时 scope 只提供追加 allow/forbid 的 API，不能移除已添加的 allow；因此迁移开始前已授权的目标在迁移失败后仍留在 allow 集合中，迁移完成后旧根也仍留在集合中，直到应用退出。迁移成功会删除旧目录，但如果这些路径之后被重新创建，本次进程仍会允许读取。若要求切换/失败后立即撤销授权，需改用可替换的受控资源协议/scope。

### P2-07 日志包含完整本地路径，缺少保留策略

已处理。日志中的本地路径改为 basename/固定类别；带路径上下文的错误日志只保留底层 root cause，保留操作类别和实际错误原因。未发现日志直接输出剪贴板正文。

生产使用 `LogDir`、`Info` 级别，显式固定单个活动日志、40,000 字节轮转上限（Tauri plugin 的 `KeepOne`）。插件通过 `OpenOptions::create + append` 创建日志，没有文件权限配置 API；权限由操作系统默认权限/umask（Windows 为继承 ACL）决定，仓库当前无法保证更严格的跨平台文件权限。需要更严格权限时须自定义日志 target。

### P2-08 图片写入存在 TOCTOU，文件名校验职责不统一

证据：`src-tauri/src/clipboard/storage.rs:182-192` 使用 `exists()` 后直接写文件，缩略图也复用该路径；`origin_path`/`thumbnail_path` 本身只按文件名拼接，严格格式校验由调用方承担。

并发请求可能观察到半成品文件；非法或脏数据在未来新增调用方中可能重新引入路径问题。

**建议：**固定 hash 文件名校验下沉到 `ImageStore`，使用临时文件 + flush/sync + rename，并为同一图片的缩略图生成增加并发协调。

## 5. 前端架构与性能问题

### P1-09 `commands/index.ts` 与 `stores/settings.ts` 循环依赖

证据：`src/stores/settings.ts:4-10` 导入 `@/commands`，而 `src/commands/index.ts:14` 又导入 `settingsState`。

命令包装层同时负责 IPC、错误 toast、确认弹窗和读取设置策略；模块初始化顺序依赖 bundler，设置镜像未完成时存在读取空对象的风险。

**建议：**将设置 selector/policy 移到独立模块，或由调用方传入策略；命令层只保留 IPC 适配与统一错误归一化。

### P1-10 `List.tsx` 是 1400 行级编排组件

`src/pages/Clipboard/components/List.tsx` 同时负责 range cache、事件订阅、键盘导航、预览、菜单动作、删除/收藏/置顶/备注/分组、Virtuoso 渲染和空状态。

**建议拆分顺序：**

1. `useClipboardListData`：查询、缓存、reload 和 pending；
2. `useClipboardListEvents`：clipboard/window/menu/group 事件；
3. `useClipboardKeyboardActions`：导航和快捷操作；
4. `ClipboardListItem`、`ClipboardEmptyState`、`ClipboardListViewport`；
5. 最后隔离 preview controller。

拆分时保持现有 Virtuoso/cache 行为不变，并先补快速删除、置顶排序、隐藏窗口复制和分页边界测试。

### P1-11 `Preference` 页面承担过多业务编排

`src/pages/Preference/index.tsx:70-417` 同时负责导航、搜索、高亮、设置提交、备份接收、存储统计、应用元数据、源应用刷新和动画布局。

建议抽出 `usePreferenceNavigation`、`usePreferenceStorage`、`usePreferenceBackup`、`usePreferenceHighlight`，页面组件只组合状态与布局。

### P2-12 事件与命令跨端契约仍重复维护

Rust 事件字面量散落在：

- `src-tauri/src/commands/clipboard.rs`
- `src-tauri/src/commands/settings.rs`
- `src-tauri/src/window/mod.rs`
- `src-tauri/src/window/lifecycle/mod.rs`
- `src-tauri/src/window/preview.rs`

前端虽然有 `src/constants/commands.ts` 和 `src/constants/events.ts`，但 payload 类型仍多处手写，`List.tsx:581-583` 还使用 `unknown as ClipboardMenuActionPayload`。

建议先在 Rust 建立统一事件/命令常量模块，前端按 domain 拆分 contracts；中期增加 Rust serde 模型到 TS 类型的生成或 CI 契约检查。

### P2-13 监听 hook 有异步卸载竞态

`src/hooks/useTauriListen.ts:22-34` 在 `listen()` resolve 前卸载时，cleanup 可能拿不到 unlisten 函数；resolve 后监听可能残留。

建议用 aborted/mounted 标记，resolve 后若已卸载立即执行 unlisten；同时补挂载-卸载竞态测试。

### P2-14 窗口生命周期存在两套未完全接通的语义

Rust 已实现 `ready/visible/hiddenWarm/dormant/destroyed`，前端主要仍依赖 `window://visibility`；`useWindowLifecycle` 和 `windowLifecycleState` 没有成为页面行为 gate。

另外，Pin 状态在 Rust 是进程级 atomic，而 Header 使用本地 state；窗口销毁重建后可能出现视觉状态与实际自动隐藏状态不一致。

建议明确 hidden/dormant/destroyed 的前端策略，并统一 Pin/visibility/lifecycle 的状态源。

### P2-15 列表查询存在可预见的 N+1 成本

`list_clipboard_items` 先查询页面和 total，之后逐项执行资源预热；files 条目再对每条路径调用 `resolve_file_icon_path`，其中包含 file icon DB 查询。

在大量文件型历史记录或首次打开列表时，IPC 之外还会产生多次 SQLite、metadata 和 icon 抽取操作。

建议把资源引用预取/批量查询移入 query service，按页面批量查询 icon cache；对首次 icon 抽取设置预算或异步化，不要在列表响应路径中无限放大。

## 6. 后台任务与窗口生命周期

确认存在 detached task/线程的模块：

- clipboard watcher
- history cleanup
- preview timer
- window lifecycle dormant/destroy timer
- Windows keyboard/mouse hooks

正常进程退出时通常由 OS 回收，但存储切换、测试、嵌入运行和窗口销毁场景没有统一取消或 join。建议后续引入 app-level shutdown token，并将 ingest/cleanup/lifecycle timer 纳入 supervisor；窗口生命周期 timer 至少要有明确的过期、重建和退出语义测试。

## 7. 测试与 CI 缺口

当前 Rust 单元测试覆盖度已经不错，尤其是 DB、settings、backup 格式识别、图片存储和窗口几何；但测试体系仍有以下空白：

- 前端没有 test script；
- 没有 Tauri IPC 权限/命令集成测试；
- 真实剪贴板测试全部 ignored，未形成 Windows 桌面回归矩阵；
- 没有 migration 升级回归测试；
- 没有并发 upsert、ingest drain、图片并发写入测试；
- 没有 ZIP quota、路径穿越、符号链接、重复条目和 ZIP bomb 测试；
- 没有覆盖导入中断、磁盘不足和失败回滚测试；
- CI 没有 `cargo audit`/`cargo deny`/`pnpm audit`、secret scanning、SBOM 或安装后 smoke test；
- `pr-check.yml` 的手写路径过滤可能遗漏配置、生成资源和跨端契约变化。

## 8. 分批治理方案

### 第一批：数据正确性与输入安全

目标：不改变用户可见架构，先消除数据损坏和明显安全边界。

1. 唯一索引 + 原子 UPSERT + 并发测试；
2. ingest barrier/有界队列，修复资源清理和存储切换竞态；
3. 图片/缩略图原子写入与固定文件名校验；
4. ZIP streaming/配额/安全路径校验；
5. 覆盖导入 staging、校验、原子切换和失败回滚；
6. 敏感内容的收录、展示、导出策略分离，重新确认默认值。

### 第二批：低风险边界整理

1. 消除 `commands ↔ settings` 循环依赖；
2. 修复 `useTauriListen` 异步卸载竞态；
3. Rust 统一事件/命令常量，前端集中 event payload 类型；
4. 增加 i18n key parity、migration 和 IPC contract 检查；
5. CI 增加依赖审计、secret scanning 和最小配置检查。

### 第三批：职责拆分与性能优化

1. 拆分 `List.tsx`，先抽 hooks 与纯展示组件；
2. 拆分 `Preference/index.tsx` 的存储、备份和导航逻辑；
3. 将 `commands/storage.rs` 迁移逻辑移入 storage service/runtime；
4. 将 `commands/clipboard.rs` 的 DTO/资源预热移入 clipboard query service；
5. 批量化 file icon 查询，实测长列表滚动与首次打开性能。

### 第四批：生命周期与发布治理

1. 统一 shutdown、cancel、drain 和 join；
2. 让前端真正消费 dormant/destroyed 生命周期；
3. 统一 Pin、visibility、pending event 的状态源；
4. 按窗口拆分 capabilities；
5. 明确更新能力是否移除，并为发布产物补齐签名、哈希、SBOM 和安装后 smoke test。

## 9. 第一批的验收标准

第一批完成后至少应满足：

- 任意并发重复 ingest 最终只有一个 `content_hash` 行；
- 存储迁移、清理、备份覆盖期间不会有未排空的 ingest 写入旧状态；
- 图片原图和缩略图不会被读取到半成品；
- 恶意/超限备份在解压前或解压过程中被拒绝，磁盘和内存使用有上限；
- 覆盖导入失败后旧数据库、资源和设置仍可用；
- 默认敏感策略与明文备份行为有明确产品决策和自动化测试；
- Windows 的 Rust 基础测试、前端契约检查和安全检查均进入 CI。
