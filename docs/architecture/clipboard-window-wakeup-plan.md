# RecoPaste 主窗口后台唤醒卡顿改造方案

## 当前实现

- 默认轻量模式。主窗口隐藏 5 秒后暂停列表查询。已知总数且视口完整时，保留首页、连续置顶行、视口和预取页、选中项与最近点查行，移除其余行。休眠期间有变化或请求中断时，恢复后补刷。预览在悬停等待期内预热，空格按需打开。
- 性能模式保持列表可用，后台更新以 200 ms 固定窗口合并，显示时立即处理未完成的刷新。首屏就绪并绘制后预热预览，两个预览入口均关闭时跳过。
- 两种模式都保留主窗口。次级窗口默认按 `idleDestroySeconds` 释放，性能模式的预览和两级菜单至少保留 180 秒。切换模式或调整时间会按已隐藏时长重排计时器。空闲到期后有 500 ms 宽限期，显示请求会阻止回收。若已提交销毁，预览和菜单会等旧实例注销后再重建。
- 主窗口和次级窗口隐藏满 5 秒后仍会隐藏 WebView2 控制器，并在运行时支持时调低内存目标。启动时未显示的主窗口也执行延迟检查。唤醒主窗口时，在同一个 UI 线程任务内先恢复正常内存目标、显示控制器，再定位、显示并按设置激活原生窗口。显示失败且仍隐藏时重新降低内存目标。
- 默认搜索聚焦在布局阶段执行。文档已激活时直接聚焦输入框，否则立即请求原生聚焦，保留隐藏取消和延迟补偿。
- 默认聚焦和快速粘贴在显示时准备编辑状态。窗口已可见、正在编辑且仍处于前台时，重复的编辑请求跳过原生激活。
- 预览正文最多复用 16 项，总预算 4 MiB，单条上限 512 KiB。图片与正文的具体规则见[预览响应优化](preview-responsiveness.md)，内存对照见[性能优化方案](performance-optimization-plan.md)。

## Windows 唤醒对照（2026-12-26）

在隔离的 Release 实例中开启轻量模式、默认聚焦和隐藏清空，使用 1,000 条模拟文本，关闭剪贴板监听与全局钩子。两版均保留 5 秒回收策略。计时从 Rust 调用主窗口显示逻辑开始，聚焦取搜索框的 `focusin`，输入取聚焦事件结束后下一个任务写入字符的时间。工作集为唤醒前宿主与 WebView2 子进程的工作集之和，含共享页。

| 隐藏时长 | 每版次数 | 聚焦中位数（调整前 → 后） | 输入中位数（调整前 → 后） | 工作集中位数（调整前 → 后） |
| -------- | -------: | ------------------------: | ------------------------: | --------------------------: |
| 7 秒     |        4 |            63.5 → 59.4 ms |            67.2 → 68.0 ms |           386.1 → 392.7 MiB |
| 65 秒    |        3 |            65.9 → 56.9 ms |            71.1 → 71.2 ms |           112.3 → 111.8 MiB |
| 310 秒   |        1 |            76.1 → 61.0 ms |                    未验证 |           189.7 → 176.3 MiB |

7 秒和 65 秒共 14 次唤醒均保留测试字符，搜索后列表按预期变为空。310 秒采用较早的探针，在聚焦事件内部同步写入，优化版立即读值与后续帧不一致，只采信聚焦和工作集。样本显示聚焦略有提前，首字符写入未见稳定改善。未复现 0.5–1 秒卡顿，未覆盖物理按键、输入法、真实后台剪贴板变化或系统内存压力。

## 原始方案（供追溯，差异以上述实现为准）

基线：本地当前工作树（含 `bd066b2` 及未提交改动），2026-12-25

## 背景与已核实原因

长时间放托盘后重新打开主窗口，会出现约 0.5 秒的卡顿，列表延迟刷新，`defaultFocus` 开启时搜索框也延迟选中。主剪贴板窗口是 `RetainPolicy::Permanent`（`src-tauri/src/window/lifecycle/descriptor.rs`），隐藏时不会销毁，问题由三条链路叠加造成：

1. **休眠无条件作废列表缓存**：轻量模式默认开启，隐藏超过 5 秒进入 `dormant`（`src-tauri/src/window/lifecycle/mod.rs`），`List.tsx` 据此给 `useClipboardItems` 传入 `paused=true`。`src/hooks/useClipboardItems.ts` 进入 `paused` 时中止在途查询、清空已加载索引并把 `cacheValid` / `totalValid` 置为 `false`。即使后台没有任何剪贴板变化，下次打开也会整轮重拉。
2. **预览销毁后又预热重建**：次级窗口（偏好、预览、一二级右键菜单）按 `DestroyWhenIdle` 在 `idleDestroySeconds`（默认 60 秒）后销毁。主窗口每次显示后 `preview::schedule_prewarm_after_clipboard_show` 会在 250ms 后重建预览窗口（`src-tauri/src/window/preview.rs`），而 wry 在 Windows 主线程创建 WebView2 控制器使用 `wait_with_pump` 同步等待并泵消息；若预览处于 `DestroyPending` 还会额外等待 600ms。这恰好与主窗口首帧、列表查询、搜索聚焦抢主线程与进程资源。wry 的 `background_throttling` 配置在 Windows 不受支持。
3. **窗口焦点来回切换且重复 IPC**：
   - 非 quick paste 打开时，Rust 先 `set_focusable(false)`、`show()`（tao 实际执行 `ShowWindow(SW_SHOW)` 并刷新样式，项目注释已记录其会打断搜索编辑），再由 `finish_clipboard_editing` 归还前台给外部应用；前端收到 `window://lifecycle` 后，`SearchInput` 又等 `requestAnimationFrame`、调 `setClipboardWindowEditing(true)` 改回 `focusable=true` 并 `set_focus()`，最后 `input.focus({ cursor: "all" })`。
   - `prepareClipboardWindowEditableFocus` 不走 `useClipboardWindowEditableFocus` 的 `editingRef`，随后 `input` 的 `focusin` 又触发一次 `setClipboardWindowEditing(true)`，存在重复 IPC。
   - tao `set_focus()` 内部检查 `WindowFlags::VISIBLE`，必须在 `show()` 之后调用才生效。

## 边界与约束

- 仅支持 Windows，沿用 Rust-first、Tauri 2、React、sqlx + SQLite，不新增依赖，不新增 Tauri command 或事件。
- 保留 `lightweightMode`、`idleDestroySeconds`、`defaultFocus` 的字段名、持久化格式与默认值，不引入 migration。
- 保留次级窗口的空闲销毁机制以回收内存；`dormant` 阶段与 `paused` 机制继续保留，隐藏时仍不主动查库。
- 尊重当前 dirty worktree：`List.tsx`、`src/commands/index.ts` 等有未提交改动。本方案三个阶段均**不要求修改 `List.tsx`**；新增/调整测试文件前先看本地未提交内容。
- 日志遵守现有隐私约束：不记录剪贴板正文、路径、搜索词或条目 ID。

## 改动一：休眠保留列表缓存，仅按脏标记补刷

**目标**：后台无变更时打开 0 列表查询、原列表秒显；后台有变更时打开立即后台补拉，拉到前继续显示旧列表。

**改动文件**：仅 `src/hooks/useClipboardItems.ts`（及对应单元测试）。

1. 新增 `pendingRefreshTotalRef = useRef(false)`，用于单调累积“本次脏标记补刷是否需要重算精确总数”。
2. 进入 `paused` 的分支（原 `useEffect` 约 949-963 行）：
   - 在 `resetLoadingRanges()` **之前**读取 `hadInflightRange = loadingRangesRef.current.length > 0` 与 `hadIncompleteTotal = !totalValidRef.current`。
   - 保留 `advanceReadGeneration(...)` 与 `resetLoadingRanges()`（在途请求的结果本就会因 `isStale()` 检查 `pausedRef.current` 而丢弃，必须配合脏标记补刷）。
   - **删除**对 `commitCacheValid(false)`、`commitTotalValid(false)`、`loadedIndicesRef.current.clear()` 的无条件失效调用；已完成提交的缓存行与 `cacheValid` / `totalValid` 原样保留。
   - 若 `hadInflightRange` 为 `true`：`pendingRefreshTotalRef.current ||= hadIncompleteTotal; commitPendingRefresh(true);`。这样未完成的视口范围重开时一定补拉，不依赖 Virtuoso `rangeChanged` 是否重新触发。
   - 非 `paused` 分支现有的 `pendingResetRef` 逻辑保持不变（显式切换筛选条件走 `resetAndReload` 原有路径）。
3. `reloadCurrentRange` 的 `paused` 分支（原约 714-721 行）：
   - 只执行 `pendingRefreshTotalRef.current ||= refreshTotal !== false; commitPendingRefresh(true); return;`。
   - **删除** `commitCacheValid(false)`、`loadedIndicesRef.current.clear()`、`commitTotalValid(false)`。显式传 `false`（如 `deduplicated` 复用总数）不会把已累积的 `true` 覆盖掉；`undefined` 按需要总数保守处理。
4. `reloadCurrentRange` 的非 `paused` 路径：
   - `shouldRefreshTotal` 改为 `pendingRefreshTotalRef.current || refreshTotal === true || !totalValidRef.current`，读取后把 `pendingRefreshTotalRef.current` 清为 `false`。
5. 复用 `List.tsx` 现有唤醒分支（不改 `List.tsx`）：
   - 无 `hasPendingRefresh` 且缓存有效：原 `List.tsx` 的可见性 effect 不会调用 `reloadCurrentRange`；若 Virtuoso 触发 `loadRange`，非 force 的 `fetchRange` 也会因 `isRangeLoaded` 跳过已加载范围。
   - 有 `hasPendingRefresh`：现有 `hasPendingRefresh` effect 调用一次 `reloadCurrentRange()`，数据提交前旧行继续显示，总数按 `shouldRefreshTotal` 异步补齐。

**需补测试**（在 `tests/clipboardItems.test.ts` 现有用例基础上追加，先读未提交版本）：

- 进入 `paused` 无事件：行数据、`cacheValid`、`totalValid` 保留；恢复 `paused=false` 时不自动产生多余请求。
- 进入 `paused` 时有在途范围请求被取消：`hasPendingRefresh` 变 `true`，恢复后重拉当前范围并补齐行。
- 先触发需总数的失效、再触发 `reloadCurrentRange(false)`（`deduplicated`）：恢复后第一次 `reloadCurrentRange()` 仍重算一次总数，随后清除标记不重复重算。
- 隐藏时明确改变 `keyword` 等筛选条件：仍走原 `resetAndReload` / `pendingResetRef` 路径，打开后按新条件查询。

## 改动二：彻底取消主窗口显示后的预览预热

**目标**：主窗口打开后的首帧与聚焦窗口期内不再新建预览 WebView2；未使用预览功能时不主动建预览窗口。预览保留空闲销毁与按需创建。

**改动文件**：`src-tauri/src/window/mod.rs`、`src-tauri/src/window/preview.rs`。

1. 删除 `src-tauri/src/window/mod.rs` 中 `show_window_with_mode` 对 `preview::schedule_prewarm_after_clipboard_show(app_handle)` 的调用，保留 `preview::resume_after_clipboard_show()`。
2. 在 `src-tauri/src/window/preview.rs` 中清理预热专用代码：
   - 删除 `schedule_prewarm_after_clipboard_show`、`can_prewarm_preview`，以及仅被预热使用的 `preview_is_enabled_and_lightweight`（动手前再 grep 确认无其它调用）。
   - 删除常量 `PREVIEW_PREWARM_DELAY_MS` 与 `PREVIEW_DESTROY_RETRY_DELAY_MS`。
   - `PreviewWindowCreation` 移除 `Prewarm` 后只剩 `OnDemand`，连同枚举本身和 `hidden_reason()` 一起删除，原调用处直接传 `lifecycle::on_hidden(app, CLIPBOARD_PREVIEW_WINDOW_LABEL, "preview-create")`，保持生命周期 reason 字面量不变。
   - 同步更新相关模块注释，删除/改写测试 `on_demand_and_prewarm_creation_have_distinct_lifecycle_reasons`。
3. 保留现有按需建窗路径 `ensure_preview_window`（hover / Space 首次使用时创建）和 `lightweightMode` 下的 `DestroyWhenIdle` 空闲销毁，不采用延迟 1.5～2 秒预热的折中。

**并发与回归确认**：

- 现有迟到预览保护已存在：`show_clipboard_preview` 在真正 `show_preview_window` 前核对 `PREVIEW_REQUEST_ID` 与 `commit_preview_state`（`preview.rs` 约 209-215 行）；主窗口隐藏时 `suppress_for_clipboard_hide` → `close_clipboard_preview_now` 会递增 `PREVIEW_REQUEST_ID` 并清空状态；前端 `useClipboardPreviewController` 另有 `windowLifecycleState.visible` 检查。
- 不为本次取消预热改写预览状态机；在 Rust 单元测试中补充请求号/会话代次拒绝迟到提交的纯逻辑测试（不在 `cargo test` 中启动真实 WebView2），并在 Windows 真机做“冷建窗期间快速松开 Space / 切换条目 / 关闭主窗口”的手工回归。

## 改动三：窗口级焦点一次给足并保持幂等

**目标**：`defaultFocus` 开启时不再经历“显示不激活 → 归还外部焦点 → 前端 IPC 再抢回焦点”的往返；消除重复 `setClipboardWindowEditing(true)` IPC；补偿聚焦绝不覆盖用户已输入内容。仅影响 `defaultFocus=true` 或 quick paste 路径，`defaultFocus=false` 的非 quick paste 路径完全不变。

### 1. Rust 侧（`src-tauri/src/window/windows.rs`）

1. 引入 `tauri::Manager`、`std::sync::atomic::{AtomicBool, Ordering}`，新增模块级 `static CLIPBOARD_EDITING: AtomicBool = AtomicBool::new(false);`。
2. `set_clipboard_window_editing(app_handle, true)` 增加幂等短路：当 `CLIPBOARD_EDITING` 已为 `true`、窗口可见且 `GetForegroundWindow() == hwnd` 时直接 `Ok(())` 返回；执行完 `set_focusable(true)` 与 `set_focus()` 后置 `CLIPBOARD_EDITING = true`。
   - `finish_clipboard_editing` 与 `hide_window` 中置 `CLIPBOARD_EDITING = false`（`hide_window` 已调用 `set_focusable(false)`）。
   - 把短路条件抽成纯函数（如 `should_skip_editing_enable(flag, is_visible, is_foreground)`），方便写不依赖真实 HWND 的 `cargo test` 单测。
3. 调整 `show_clipboard_window`（原约 162-183 行）：
   - 从 `app_handle.try_state::<SettingsStore>()` 读取 `settings.clipboard.search.default_focus`，计算 `wants_focus = quick_paste || default_focus`（读不到 SettingsStore 时 `default_focus` 视为 `false`）。
   - `remember_pre_edit_foreground(hwnd)` 仍在最前面执行，确保提前获取焦点前已固定外部粘贴目标。
   - `window.set_focusable(wants_focus)` 放在 `window.show()` **之前**，避免 `ShowWindow(SW_SHOW)` 在 `WS_EX_NOACTIVATE` 样式下执行。
   - `window.show()` 与 `window.unminimize()` 之后：
     - `wants_focus == true`：调 `set_clipboard_window_editing(app_handle, true)?` **并紧跟 `mouse::enable_outside_click_hide(app_handle)`**（与原 quick paste 分支一致；漏掉鼠标钩子会导致 `defaultFocus` 打开时点窗外不自动隐藏），随后照常启用键盘/鼠标所需状态。
     - `wants_focus == false`：维持原 `finish_clipboard_editing(app_handle, None, PasteSource::History)?`。
   - 注意 `set_clipboard_window_editing` 内的 `set_focus()` 必须保持在 `show()` 之后（tao 检查 `WindowFlags::VISIBLE`）。

### 2. 前端侧（`src/pages/Clipboard/components/SearchInput.tsx`）

1. 引入 `windowLifecycleState`（沿用 `List.tsx` 直接读取该 store 的方式），保留现有 `focusToken` 的 `requestAnimationFrame` 调度以控制改动面（此时 Rust 已在显示阶段拿到 OS 焦点，rAF 只决定 DOM 选中时机）。
2. 在 `focusSearch` 中：
   - `await prepareClipboardWindowEditableFocus()` 返回后，同时校验 `requestId === focusRequestRef.current`、`!clipboardWindowState.savedClipsOpen`、`windowLifecycleState.visible` 以及 `inputRef.current?.input` 仍在 `document` 中。
   - 第一次聚焦封装为：若 `document.activeElement === input` 则直接返回，否则 `input.focus({ cursor: "all" })`。
   - 若执行后仍 `!document.hasFocus()`（OS 焦点尚未完成到 WebView 文档的传递）：挂一次性 `window` `focus` 监听 + 约 300ms 超时自动清理。监听器/超时触发时重新校验 `focusRequestRef` 代次、`windowLifecycleState.visible`、挂载状态，并且**仅当 `document.activeElement !== input` 时**才补调 `input.focus({ cursor: "all" })`。
   - 超时与取消句柄存入 ref，在下一次 `focusSearch` 开始、`cancelQuickPasteHandoff` 及组件卸载时清理。`pointerdown` 与 `blurToken` 原本就会递增 `focusRequestRef`，天然作废迟到的补偿聚焦；用户已往输入框输入时 `document.activeElement` 必为 `input`，因此不会重选覆盖已输入文字。
3. `useClipboardWindowEditableFocus.ts` 不需要改逻辑：有了 Rust 幂等短路，`focusin` 再调 `setClipboardWindowEditing(true)` 会在已聚焦时直接返回，不再产生原生样式/焦点操作。

### 3. 测试

- Rust：`should_skip_editing_enable` 纯函数单测（已 editing 且前台是本窗口时跳过；前台已切到外部应用或窗口隐藏时不跳过）。
- 前端（参考现有 `tests/quickPasteFocus.test.tsx` 的测试方式）：补偿触发时若 `activeElement` 已是输入框则不重复 `focus`；窗口延迟 `focus` 事件到达时补一次选中；隐藏、`pointerdown` 或超时后不再补聚焦。

## 验收方案

### 功能回归矩阵（Windows 真机）

- 组合：`lightweightMode` 开/关 × `defaultFocus` 开/关 × 托盘左键 / 全局快捷键。
- 列表：
  - 隐藏 >5s（含 >60s）且后台**无复制**、筛选与打开偏好不变、目标视口已缓存：打开后不发 `listClipboardItems` 查询，列表无闪动或回顶跳动（`scrollToTopOnOpen` 已在顶部时不产生请求）。
  - 后台有普通复制 / 重复复制（`deduplicated`）/ 自动清理 / 备份导入再打开：旧列表先显示，合并为一轮 `reloadCurrentRange`（内部数据页、置顶补齐、精确总数等多条 IPC 属正常），完成后顺序与总数正确。
  - 隐藏瞬间有正在加载的分页、或有未完成的筛选变更，再打开：视口无空洞、能补齐加载，不卡在 `loading`。
  - 数据变更补拉未完成时立即按 Enter / 方向键 / Space：沿用现有 ID 驱动恢复（`getClipboardItem`）与快速粘贴 `queryReady` / `fetching` 门禁，不粘贴已删除条目；此项与你手头正在改的 `List.tsx` ID 改造兼容，不绑定为前置合并。
- 预览：关闭预热后未使用预览时不创建 `clipboard-preview`；首次 hover / Space 正常显示；隐藏空闲超过 `idleDestroySeconds` 后仍被销毁（内存回收保留）；冷建窗期间松开 Space / 切换条目 / 关主窗口不出现迟到预览窗。
- 焦点（重点回归 `defaultFocus=true` 从托盘左键打开）：
  - 打开后点窗口外**正常自动隐藏**（验证 `enable_outside_click_hide` 未丢）。
  - 打开即可输入中文/英文，IME composition 正常；blur 后方向键、Enter、Space 恢复由原生导航钩子处理；Pin、收藏片段面板打开/关闭焦点正常。
  - 粘贴目标仍指向打开窗口前的外部应用（粘贴落点正确）。

### 性能与内存对比（基线对比，不预设未实测硬指标）

- **自动化门槛**：前端 `tsc` / Biome 目标文件检查 / Vitest，Rust `cargo fmt --check`、`cargo clippy -- -D warnings`、`cargo test`。
- **耗时对比**：分别记录改造前与每阶段改造后“长后台（>5 分钟）唤醒”10 次的耗时分布；验收使用**临时** `log.debug` 时间戳（合入前移除），在 Rust `show_window_with_mode` 入口、前端 `lifecycle` 事件到达、`focusSearch` 完成且 `document.hasFocus()` 为 `true` 三处打点（用 `generation` 关联）。说明：保留缓存后 `useFirstVisibleMetric` 的 `clipboard.first_visible_ms` 只代表首屏渲染快，不代表后台新数据已拉完；列表重拉另看现有 `clipboard.load_range_ms` 与 Rust `clipboard list query completed` 的 `db_ms` / `enrichment_ms` 日志。不新增常驻性能指标模块。
- **内存对比**：统计 RecoPaste 主进程及同用户数据目录下所有 `msedgewebview2.exe` 工作集/专用字节合计。确认常用功能（偏好、预览、右键菜单）各用过一次后，`lightweightMode=true` 下空闲超时能回落到销毁水平，证明次级窗口内存收益没有被削弱；不以“连续开关 N 次字节数完全不增长”作为标准（Chromium 缓存与 GC 允许正常波动，只看稳态无单调上升）。

## 实施顺序与风险

分三个阶段独立实施、分别验收（用户明确要求提交时再按仓库分支与提交策略提交）：

1. **第一阶段：改动二（取消预览预热）**——改动集中在 Rust 预览与窗口模块，不碰列表缓存和焦点状态机，风险最低。
2. **第二阶段：改动一（休眠保留列表缓存）**——只改 `useClipboardItems.ts`，避开 `List.tsx` 未提交改动；主要风险是休眠边界漏标脏，由“在途取消即标脏”与单测覆盖。
3. **第三阶段：改动三（窗口焦点收口与幂等）**——涉及 Windows 前台锁、`WS_EX_NOACTIVATE`、外部点击隐藏、输入法与粘贴目标，回归面最大，放最后做并重点跑焦点矩阵。
