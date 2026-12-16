//! OS 级剪贴板监听：把 [`clipboard_rs`] 的 watcher 接到「读取 → 去重入库 → emit」闭环。
//!
//! [`clipboard_rs`] 内部已实现 Windows（`AddClipboardFormatListener` →
//! `WM_CLIPBOARDUPDATE`）的平台监听，这里不重复造。
//!
//! 线程模型：`ClipboardWatcherContext::start_watch()` 是阻塞调用，故整个监听跑在独立
//! `std::thread` 上。`ClipboardContext` 等平台句柄**在该线程内构造**，不跨线程移动，
//! 从而绕开其 `Send` 约束；只有 `Send` 的数据（`AppHandle`、`item`）会被
//! 投递进 Tauri 异步运行时做 sqlx 入库与事件 emit。

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use clipboard_rs::{ClipboardHandler, ClipboardWatcher, ClipboardWatcherContext};
use serde_json::json;
use sqlx::SqlitePool;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{mpsc, Mutex as AsyncMutex, Notify, OwnedMutexGuard};

use super::app_store::AppIconStore;
use super::apps_registry::AppsRegistry;
use super::guard::WritebackGuard;
use super::ingest::build_item_with_settings;
use super::read::ClipboardReader;
use super::sound;
use super::source::{self, FrontmostApp};
use super::storage::ImageStore;
use crate::db::apps::upsert_app;
use crate::db::items::{upsert_item, UpsertResult};
use crate::db::models::{ClipboardApp, ClipboardItem};
use crate::settings::SettingsStore;

/// 剪贴板更新事件名。前端监听此事件后增量刷新 / 重新拉取列表。
pub use crate::core::events::CLIPBOARD_UPDATED_EVENT;

/// Windows 监听使用系统事件；该间隔由 `clipboard-rs` 的 watcher API 接收。
const CLIPBOARD_POLL_INTERVAL: std::time::Duration = std::time::Duration::from_millis(120);
const INGEST_QUEUE_CAPACITY: usize = 128;

/// Another clipboard listener can briefly hold the Windows clipboard open. Retry those read
/// failures within a bounded window before dropping the update.
const CLIPBOARD_READ_RETRY_DELAYS: [Duration; 3] = [
    Duration::from_millis(15),
    Duration::from_millis(35),
    Duration::from_millis(75),
];

fn read_with_retry<T, E>(
    retry_delays: &[Duration],
    mut read: impl FnMut() -> Result<Option<T>, E>,
) -> Result<Option<T>, E> {
    let mut result = read();
    for delay in retry_delays {
        if result.is_ok() {
            return result;
        }
        std::thread::sleep(*delay);
        result = read();
    }
    result
}

/// Blocks the dedicated watcher thread until the bounded ingest queue accepts the job.
fn send_to_ingest_queue<T>(queue: &mpsc::Sender<T>, job: T) -> Result<(), T> {
    queue.blocking_send(job).map_err(|error| error.0)
}

/// 监听暂停开关。托盘菜单「停止监听」翻转，handler 早返回跳过整条入库链路。
/// 用 `Arc<AtomicBool>` 跨线程共享；不停 watcher 线程本身，避免反复重建平台句柄。
#[derive(Debug, Default, Clone)]
pub struct WatcherPause(Arc<AtomicBool>);

impl WatcherPause {
    pub fn is_paused(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }

    pub fn set_paused(&self, paused: bool) {
        self.0.store(paused, Ordering::Relaxed);
    }
}

/// Coordinates asynchronous ingest tasks with storage maintenance operations.
///
/// The clipboard callback can finish reading an item after maintenance has started, so a
/// pause flag alone is insufficient. New tasks are rejected after `pause`, while tasks that
/// already acquired a permit are included in `drain` before a database or resource switch.
#[derive(Clone, Default)]
pub struct IngestCoordinator {
    state: Arc<IngestCoordinatorState>,
}

struct IngestCoordinatorState {
    pause_count: AtomicUsize,
    active: AtomicUsize,
    active_maintenance: AtomicUsize,
    closed: AtomicBool,
    drained: Notify,
    maintenance: Arc<AsyncMutex<()>>,
}

impl Default for IngestCoordinatorState {
    fn default() -> Self {
        Self {
            pause_count: AtomicUsize::new(0),
            active: AtomicUsize::new(0),
            active_maintenance: AtomicUsize::new(0),
            closed: AtomicBool::new(false),
            drained: Notify::new(),
            maintenance: Arc::new(AsyncMutex::new(())),
        }
    }
}

impl IngestCoordinator {
    /// Prevents new ingest tasks until the returned guard is dropped.
    fn pause(&self) -> IngestPauseGuard {
        self.state.pause_count.fetch_add(1, Ordering::AcqRel);
        IngestPauseGuard {
            coordinator: self.clone(),
        }
    }

    /// Waits until every task accepted before the pause has completed.
    pub async fn drain(&self) {
        loop {
            let notified = self.state.drained.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.state.active.load(Ordering::Acquire) == 0 {
                return;
            }
            notified.await;
        }
    }

    /// Rejects future callbacks while allowing already accepted work to finish.
    pub fn stop_accepting(&self) {
        self.state.closed.store(true, Ordering::SeqCst);
    }

    /// Closes ingest permanently and waits for every accepted callback and queued job to finish.
    pub async fn stop_and_drain(&self) {
        self.stop_accepting();
        loop {
            let notified = self.state.drained.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.state.active.load(Ordering::SeqCst) == 0
                && self.state.active_maintenance.load(Ordering::SeqCst) == 0
            {
                return;
            }
            notified.await;
        }
    }

    /// Serializes maintenance and waits for accepted ingest work to finish.
    pub async fn pause_for_maintenance(&self) -> Option<IngestMaintenanceGuard> {
        let mut guard = self.reserve_maintenance().await?;
        guard.pause_and_drain().await;
        Some(guard)
    }

    /// Reserve stable storage paths while allowing capture during read-only preparation.
    pub(crate) async fn reserve_maintenance(&self) -> Option<IngestMaintenanceGuard> {
        if self.state.closed.load(Ordering::SeqCst) {
            return None;
        }

        self.state.active_maintenance.fetch_add(1, Ordering::SeqCst);
        let lease = MaintenanceLease {
            coordinator: self.clone(),
        };
        if self.state.closed.load(Ordering::SeqCst) {
            drop(lease);
            return None;
        }

        let lock = self.state.maintenance.clone().lock_owned().await;
        if self.state.closed.load(Ordering::SeqCst) {
            drop(lock);
            drop(lease);
            return None;
        }

        Some(IngestMaintenanceGuard {
            pause: None,
            _lock: lock,
            lease,
        })
    }

    pub(crate) fn try_start(&self) -> Option<IngestPermit> {
        if self.state.closed.load(Ordering::SeqCst)
            || self.state.pause_count.load(Ordering::Acquire) > 0
        {
            return None;
        }

        self.state.active.fetch_add(1, Ordering::SeqCst);
        if self.state.closed.load(Ordering::SeqCst)
            || self.state.pause_count.load(Ordering::Acquire) > 0
        {
            self.finish();
            return None;
        }

        Some(IngestPermit {
            coordinator: self.clone(),
        })
    }

    fn finish(&self) {
        if self.state.active.fetch_sub(1, Ordering::SeqCst) == 1 {
            self.state.drained.notify_waiters();
        }
    }

    fn finish_maintenance(&self) {
        if self.state.active_maintenance.fetch_sub(1, Ordering::SeqCst) == 1 {
            self.state.drained.notify_waiters();
        }
    }
}

/// RAII pause lease; nested maintenance operations resume ingest only after all leases are gone.
struct IngestPauseGuard {
    coordinator: IngestCoordinator,
}

/// Keeps the shutdown drain aware of queued as well as active maintenance operations.
struct MaintenanceLease {
    coordinator: IngestCoordinator,
}

impl Drop for MaintenanceLease {
    fn drop(&mut self) {
        self.coordinator.finish_maintenance();
    }
}

/// Exclusive maintenance lease with a separately scoped write barrier.
pub struct IngestMaintenanceGuard {
    pause: Option<IngestPauseGuard>,
    _lock: OwnedMutexGuard<()>,
    lease: MaintenanceLease,
}

impl IngestMaintenanceGuard {
    /// Stop new writes only for the part of maintenance that needs exclusive resources.
    pub(crate) async fn pause_and_drain(&mut self) {
        let coordinator = &self.lease.coordinator;
        self.pause.get_or_insert_with(|| coordinator.pause());
        coordinator.drain().await;
    }

    /// Resumes clipboard reads while retaining exclusive maintenance ownership until drop.
    pub fn resume_ingest(&mut self) {
        self.pause.take();
    }
}

impl Drop for IngestPauseGuard {
    fn drop(&mut self) {
        self.coordinator
            .state
            .pause_count
            .fetch_sub(1, Ordering::AcqRel);
    }
}

pub(crate) struct IngestPermit {
    coordinator: IngestCoordinator,
}

struct IngestJob {
    item: ClipboardItem,
    source_app: Option<ClipboardApp>,
    _permit: IngestPermit,
}

impl Drop for IngestPermit {
    fn drop(&mut self) {
        self.coordinator.finish();
    }
}

/// 把同步抓到的 [`FrontmostApp`] 落 icon 字节 + 拼成可入库的 [`ClipboardApp`]。
/// icon 落盘失败不阻断（仍保留应用名），仅 warn。
///
/// `registry` 命中缓存时优先复用，省掉一次 PNG 字节 sha256/IO；
/// 缓存未命中再走 FrontmostApp.icon_png 路径，
/// 并把结果回写缓存，让首次见到的应用后续直接命中。
pub fn materialize_source(
    store: &AppIconStore,
    registry: Option<&AppsRegistry>,
    src: FrontmostApp,
) -> ClipboardApp {
    if let Some(reg) = registry {
        if let Some(cached) = reg.get(&src.id) {
            return cached;
        }
    }

    let icon_file = src
        .icon_png
        .as_deref()
        .and_then(|bytes| match store.store(bytes) {
            Ok(name) => Some(name),
            Err(err) => {
                log::warn!(
                    "app icon store failed for {}: {}",
                    crate::core::logging::safe_path_basename(std::path::Path::new(&src.id)),
                    crate::core::logging::root_cause(&err)
                );
                None
            }
        });
    let now = Utc::now();
    let app = ClipboardApp {
        id: src.id,
        name: src.name,
        icon_file,
        platform: src.platform,
        created_at: now,
        updated_at: now,
    };
    if let Some(reg) = registry {
        reg.insert_into_cache(app.clone());
    }
    app
}

/// 去重入库 + emit「剪贴板更新」事件。监听回调与 `read_clipboard` 命令共用，
/// 保证两条路径的入库语义与事件契约一致。失败仅记日志（监听场景无人接收 Result）。
///
/// `source_app` 为 `Some` 时先 upsert apps 表再写 item，满足 FK 约束。
/// 应用 upsert 失败不阻断条目入库——清掉 source_app_id 后继续，避免单次系统调用抽风丢内容。
pub async fn persist_and_notify(
    app: &AppHandle,
    pool: &SqlitePool,
    item: &ClipboardItem,
    source_app: Option<&ClipboardApp>,
) -> crate::core::Result<UpsertResult> {
    let mut item_to_write = item.clone();
    if let Some(src) = source_app {
        match upsert_app(pool, src).await {
            Ok(()) => {}
            Err(err) => {
                log::warn!(
                    "clipboard source app upsert failed ({}): {err}",
                    crate::core::logging::safe_path_basename(std::path::Path::new(&src.id))
                );
                item_to_write.source_app_id = None;
            }
        }
    }
    let result = upsert_item(pool, &item_to_write).await?;
    sound::maybe_play_copy(app);
    if let Err(err) = app.emit(
        CLIPBOARD_UPDATED_EVENT,
        json!({
            "id": result.id,
            "kind": item_to_write.kind,
            "deduplicated": result.deduplicated,
        }),
    ) {
        log::warn!("emit {CLIPBOARD_UPDATED_EVENT} failed: {err}");
    }
    Ok(result)
}

/// 启动监听：注册 [`WritebackGuard`] / [`ImageStore`] / [`AppIconStore`] 到 Tauri `State`
/// （供写回时打标记 / 取图 / 取来源应用图标），并在独立线程上跑 OS 级监听。
/// 应在 `setup` 中、连接池就绪后调用一次。store 创建失败属致命配置错误，直接返回错误。
pub fn init(app: &AppHandle) -> crate::core::Result<()> {
    let guard = Arc::new(WritebackGuard::new());
    app.manage(guard.clone());

    let store = ImageStore::new(app)?;
    app.manage(store.clone());

    let app_icon_store = AppIconStore::new(app)?;
    app.manage(app_icon_store.clone());

    let file_icon_store = super::FileIconStore::new(app)?;
    app.manage(file_icon_store);

    let registry = AppsRegistry::new(app.clone(), app_icon_store.clone());
    app.manage(registry.clone());

    let pause = WatcherPause::default();
    app.manage(pause.clone());
    let ingest = IngestCoordinator::default();
    app.manage(ingest.clone());
    let (ingest_queue, ingest_jobs) = mpsc::channel(INGEST_QUEUE_CAPACITY);
    spawn_ingest_worker(app.clone(), ingest_jobs);

    // 启动期只把已落库的应用读进缓存；运行中应用由偏好页打开/刷新时补齐。
    {
        let registry = registry.clone();
        let supervisor = app.state::<crate::core::supervisor::AppSupervisor>();
        let mut shutdown = supervisor.subscribe();
        let excluded_app_ids = app
            .try_state::<SettingsStore>()
            .map(|store| store.snapshot().clipboard.filters.excluded_app_ids)
            .unwrap_or_default();
        supervisor.spawn("apps-registry-startup", async move {
            let _ = crate::core::supervisor::race_cancelled(&mut shutdown, async move {
                if let Err(err) = registry.load_from_db().await {
                    log::warn!("apps registry: initial DB load failed: {err}");
                }
                if let Err(err) =
                    super::apps_registry::add_apps_from_ids(registry.clone(), excluded_app_ids)
                        .await
                {
                    log::warn!("apps registry: initial excluded app materialization failed: {err}");
                }
            })
            .await;
        });
    }

    super::cleanup::spawn(app.clone());
    spawn_watch_thread(
        app.clone(),
        WatcherDependencies {
            guard,
            store,
            app_icon_store,
            registry,
            pause,
            ingest,
            ingest_queue,
        },
    );
    Ok(())
}

struct WatcherDependencies {
    guard: Arc<WritebackGuard>,
    store: ImageStore,
    app_icon_store: AppIconStore,
    registry: AppsRegistry,
    pause: WatcherPause,
    ingest: IngestCoordinator,
    ingest_queue: mpsc::Sender<IngestJob>,
}

fn spawn_watch_thread(app: AppHandle, dependencies: WatcherDependencies) {
    let Some(task) = app
        .state::<crate::core::supervisor::AppSupervisor>()
        .track("clipboard-watcher")
    else {
        return;
    };

    std::thread::Builder::new()
        .name("clipboard-watcher".to_owned())
        .spawn(move || {
            let _task = task;
            let WatcherDependencies {
                guard,
                store,
                app_icon_store,
                registry,
                pause,
                ingest,
                ingest_queue,
            } = dependencies;

            // 平台剪贴板句柄在本线程内构造，不跨线程移动。
            let reader = match ClipboardReader::new() {
                Ok(reader) => reader,
                Err(err) => {
                    log::error!("clipboard watcher: failed to create reader: {err}");
                    return;
                }
            };

            let mut watcher =
                match ClipboardWatcherContext::new_with_interval(CLIPBOARD_POLL_INTERVAL) {
                    Ok(watcher) => watcher,
                    Err(err) => {
                        log::error!("clipboard watcher: failed to create watcher: {err}");
                        return;
                    }
                };

            watcher.add_handler(ClipboardChangeHandler {
                reader,
                app: app.clone(),
                guard,
                store,
                app_icon_store,
                registry,
                pause,
                ingest,
                ingest_queue,
            });

            let shutdown = watcher.get_shutdown_channel();
            app.state::<crate::core::supervisor::AppSupervisor>()
                .register_shutdown_hook(move || drop(shutdown));

            log::info!("clipboard watcher started");
            // App shutdown drops the native channel, waking this platform's blocking watch loop.
            watcher.start_watch();
        })
        .expect("failed to spawn clipboard watcher thread");
}

/// Serializes persistence behind a bounded queue so clipboard bursts cannot create unlimited
/// detached database tasks. A full queue applies backpressure on the dedicated watcher thread.
fn spawn_ingest_worker(app: AppHandle, mut jobs: mpsc::Receiver<IngestJob>) {
    let supervisor = app
        .state::<crate::core::supervisor::AppSupervisor>()
        .inner()
        .clone();
    let mut shutdown = supervisor.subscribe();

    supervisor.spawn("clipboard-ingest", async move {
        loop {
            let Some(job) =
                crate::core::supervisor::race_cancelled(&mut shutdown, jobs.recv()).await
            else {
                // Keep receiving after cancellation: this frees capacity for any watcher callback
                // blocked in `blocking_send`, then waits for the watcher to drop its sender.
                while let Some(job) = jobs.recv().await {
                    persist_ingest_job(&app, job).await;
                }
                break;
            };

            let Some(job) = job else {
                break;
            };

            persist_ingest_job(&app, job).await;
        }
    });
}

async fn persist_ingest_job(app: &AppHandle, job: IngestJob) {
    let IngestJob {
        item,
        source_app,
        _permit,
    } = job;
    let pool = app.state::<crate::db::DatabaseState>().pool().await;
    if let Err(err) = persist_and_notify(app, &pool, &item, source_app.as_ref()).await {
        log::error!("clipboard watcher: persist failed: {err}");
        if item.kind == crate::db::models::ClipboardKind::Image {
            // Another queued job may reference the same content-addressed image and persist later.
            log::warn!(
                "clipboard watcher: retaining image after persist failure; resource cleanup will remove any orphan"
            );
        }
    }
}

/// Removes an image written for a job that could not be ingested, unless a persisted item
/// already references the content-addressed file.
async fn cleanup_unpersisted_image(pool: &SqlitePool, store: &ImageStore, item: &ClipboardItem) {
    if item.kind != crate::db::models::ClipboardKind::Image {
        return;
    }

    let persisted = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM clipboard_items WHERE content_hash = ?)",
    )
    .bind(item.content_hash.as_str())
    .fetch_one(pool)
    .await;

    match persisted {
        Ok(true) => return,
        Ok(false) => {}
        Err(err) => {
            log::warn!(
                "clipboard watcher: cannot verify image persistence; retaining {}: {err}",
                item.content
            );
            return;
        }
    }

    if let Err(err) = store.remove(&item.content) {
        log::warn!(
            "clipboard watcher: failed to remove unpersisted image {}: {err}",
            item.content
        );
    }
}

/// Bridges async orphan cleanup from the dedicated synchronous clipboard watcher thread.
fn cleanup_unpersisted_image_from_watcher(
    app: &AppHandle,
    store: &ImageStore,
    item: &ClipboardItem,
) {
    let Some(database) = app.try_state::<crate::db::DatabaseState>() else {
        log::warn!(
            "clipboard watcher: cannot check whether image is persisted; retaining {}",
            item.content
        );
        return;
    };
    let pool = tauri::async_runtime::block_on(database.pool());
    tauri::async_runtime::block_on(cleanup_unpersisted_image(&pool, store, item));
}

struct ClipboardChangeHandler {
    reader: ClipboardReader,
    app: AppHandle,
    guard: Arc<WritebackGuard>,
    store: ImageStore,
    app_icon_store: AppIconStore,
    registry: AppsRegistry,
    pause: WatcherPause,
    ingest: IngestCoordinator,
    ingest_queue: mpsc::Sender<IngestJob>,
}

impl ClipboardHandler for ClipboardChangeHandler {
    fn on_clipboard_change(&mut self) {
        // 用户从托盘关掉「监听」时直接早退，不读取、不入库、不 emit。
        if self.pause.is_paused() {
            return;
        }

        // 从同步读取开始就计入 drain，避免存储清理在图片落盘与异步入库之间穿插。
        let Some(permit) = self.ingest.try_start() else {
            if !self.ingest.state.closed.load(Ordering::SeqCst) {
                log::warn!("clipboard change skipped during exclusive storage maintenance");
            }
            return;
        };

        // **先**抓前台应用：等异步入库再问，前台早就切回我们自己了。
        // 自身写回的事件会在下方 guard 处被丢弃，但 detect 仍会无害地返回我们自己的 bundle id——
        // 顺序换不得：guard 判定依赖 content_hash，必须先把 payload 读出来才能判，
        // 而 read_all 期间用户可能已经切走前台。
        let source = source::detect_frontmost();

        // 用户在偏好里勾选了「过滤此应用」时，本次复制整条直接丢弃——不读取、不入库、不 emit。
        // 提前到读 payload 前判定，省掉无效的 OS 调用 + 图片解码开销。
        if let Some(src) = &source {
            let excluded = self
                .app
                .try_state::<SettingsStore>()
                .map(|s| {
                    s.snapshot()
                        .clipboard
                        .filters
                        .excluded_app_ids
                        .iter()
                        .any(|id| id == &src.id)
                })
                .unwrap_or(false);
            if excluded {
                return;
            }
        }

        let settings = self
            .app
            .try_state::<SettingsStore>()
            .map(|s| s.snapshot())
            .unwrap_or_default();

        // 同步读取 + 转换（含图片落盘）：拿到 content_hash 才能判定是否为自身写回。
        let payload = match read_with_retry(&CLIPBOARD_READ_RETRY_DELAYS, || {
            self.reader.read_with_capture(&settings.clipboard.capture)
        }) {
            Ok(Some(payload)) => payload,
            Ok(None) => return,
            Err(err) => {
                log::warn!("clipboard watcher: read failed: {err}");
                return;
            }
        };

        let mut item = match build_item_with_settings(
            &self.store,
            &payload,
            &settings.clipboard.capture,
            &settings.clipboard.sensitive,
            settings.clipboard.content.copy_plain,
        ) {
            Ok(Some(item)) => item,
            Ok(None) => return,
            Err(err) => {
                log::warn!(
                    "clipboard watcher: build item failed: {}",
                    crate::core::logging::root_cause(&err)
                );
                return;
            }
        };

        // 自身写回触发的变更：跳过入库，避免回环。
        if self.guard.should_skip(&item.content_hash) {
            return;
        }

        let source_app =
            source.map(|src| materialize_source(&self.app_icon_store, Some(&self.registry), src));
        if let Some(src) = &source_app {
            item.source_app_id = Some(src.id.clone());
        }

        // 回调运行在专用 std 线程上，可同步等待有界队列腾出容量，不丢已读取的更新。
        let job = IngestJob {
            item,
            source_app,
            _permit: permit,
        };
        if let Err(job) = send_to_ingest_queue(&self.ingest_queue, job) {
            log::error!("clipboard watcher: ingest receiver closed; dropping unqueued update");
            cleanup_unpersisted_image_from_watcher(&self.app, &self.store, &job.item);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use clipboard_rs::{Clipboard, ClipboardContext};

    use super::*;
    use crate::clipboard::payload::{ClipboardPayload, ImagePayload};
    use crate::clipboard::{build_item, ImageStore, WritebackGuard};
    use crate::db::items::find_item_by_id;
    use crate::db::test_support::memory_pool;

    const ZERO_DELAY_RETRIES: [Duration; 3] = [Duration::ZERO; 3];

    #[test]
    fn clipboard_read_retry_returns_immediate_success() {
        let attempts = Cell::new(0);

        let result = read_with_retry(&ZERO_DELAY_RETRIES, || {
            attempts.set(attempts.get() + 1);
            Ok::<_, &'static str>(Some("captured"))
        });

        assert_eq!(result, Ok(Some("captured")));
        assert_eq!(attempts.get(), 1);
    }

    #[test]
    fn clipboard_read_retry_recovers_after_transient_error() {
        let attempts = Cell::new(0);

        let result = read_with_retry(&ZERO_DELAY_RETRIES, || {
            attempts.set(attempts.get() + 1);
            if attempts.get() == 1 {
                Err("clipboard busy")
            } else {
                Ok(Some("captured"))
            }
        });

        assert_eq!(result, Ok(Some("captured")));
        assert_eq!(attempts.get(), 2);
    }

    #[test]
    fn clipboard_read_retry_does_not_retry_empty_content() {
        let attempts = Cell::new(0);

        let result = read_with_retry(&ZERO_DELAY_RETRIES, || {
            attempts.set(attempts.get() + 1);
            Ok::<Option<&'static str>, &'static str>(None)
        });

        assert_eq!(result, Ok(None));
        assert_eq!(attempts.get(), 1);
    }

    #[test]
    fn clipboard_read_retry_returns_final_error_after_exhaustion() {
        let attempts = Cell::new(0);

        let result = read_with_retry(&ZERO_DELAY_RETRIES, || {
            attempts.set(attempts.get() + 1);
            Err::<Option<&'static str>, _>(attempts.get())
        });

        assert_eq!(result, Err(4));
        assert_eq!(attempts.get(), 4);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn full_ingest_queue_waits_and_receives_the_second_job() {
        let (queue, mut jobs) = mpsc::channel(1);
        queue.try_send(1).unwrap();

        let queue_for_thread = queue.clone();
        let (started, wait_started) = std::sync::mpsc::channel();
        let sender = std::thread::spawn(move || {
            started.send(()).unwrap();
            send_to_ingest_queue(&queue_for_thread, 2)
        });
        wait_started.recv().unwrap();
        drop(queue);

        assert_eq!(jobs.recv().await, Some(1));
        let second_job = jobs.recv().await;
        assert_eq!(sender.join().unwrap(), Ok(()));
        assert_eq!(second_job, Some(2));
    }

    #[tokio::test]
    async fn cleanup_unpersisted_image_keeps_images_referenced_by_database() {
        let pool = memory_pool().await;
        let (_dir, store) = temp_image_store();
        let mut png = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
            16,
            16,
            image::Rgba([10, 20, 30, 255]),
        ))
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
        let payload = ClipboardPayload::Image(ImagePayload {
            bytes: png.into_inner(),
            width: 16,
            height: 16,
        });

        let orphan = build_item(&store, &payload).unwrap().unwrap();
        let orphan_path = store.origin_path(&orphan.content).unwrap();
        assert!(orphan_path.exists());
        cleanup_unpersisted_image(&pool, &store, &orphan).await;
        assert!(!orphan_path.exists());

        let persisted = build_item(&store, &payload).unwrap().unwrap();
        let persisted_path = store.origin_path(&persisted.content).unwrap();
        crate::db::items::upsert_item(&pool, &persisted)
            .await
            .unwrap();
        cleanup_unpersisted_image(&pool, &store, &persisted).await;
        assert!(persisted_path.exists());
    }

    #[tokio::test]
    async fn ingest_coordinator_drains_tasks_before_resuming() {
        let coordinator = IngestCoordinator::default();
        let permit = coordinator.try_start().expect("ingest should be accepted");
        let pause = coordinator.pause();

        let drain = {
            let coordinator = coordinator.clone();
            tokio::spawn(async move {
                coordinator.drain().await;
            })
        };
        assert!(!drain.is_finished());

        drop(permit);
        drain.await.unwrap();
        assert!(coordinator.try_start().is_none());
        drop(pause);
        assert!(coordinator.try_start().is_some());
    }

    #[tokio::test]
    async fn maintenance_preparation_and_cleanup_allow_capture_but_exclude_other_maintenance() {
        let coordinator = IngestCoordinator::default();
        let mut guard = coordinator.reserve_maintenance().await.unwrap();
        let permit = coordinator.try_start().unwrap();
        assert!(coordinator.state.maintenance.try_lock().is_err());
        drop(permit);
        guard.pause_and_drain().await;
        assert!(coordinator.try_start().is_none());
        guard.resume_ingest();
        assert!(coordinator.try_start().is_some());
        assert!(coordinator.state.maintenance.try_lock().is_err());
        drop(guard);
        assert!(coordinator.state.maintenance.try_lock().is_ok());
    }

    #[tokio::test]
    async fn ingest_maintenance_leases_are_exclusive() {
        let coordinator = IngestCoordinator::default();
        let first = coordinator.pause_for_maintenance().await.unwrap();
        let second = {
            let coordinator = coordinator.clone();
            tokio::spawn(async move { coordinator.pause_for_maintenance().await })
        };

        assert!(!second.is_finished());
        drop(first);
        let second = second.await.unwrap().unwrap();
        assert!(coordinator.try_start().is_none());
        drop(second);
        assert!(coordinator.try_start().is_some());
    }

    #[tokio::test]
    async fn shutdown_waits_for_maintenance_and_rejects_new_leases() {
        let coordinator = IngestCoordinator::default();
        let maintenance = coordinator.pause_for_maintenance().await.unwrap();
        let (started, wait_started) = tokio::sync::oneshot::channel();
        let coordinator_for_shutdown = coordinator.clone();
        let shutdown = tokio::spawn(async move {
            let _ = started.send(());
            coordinator_for_shutdown.stop_and_drain().await;
        });

        wait_started.await.unwrap();
        assert!(!shutdown.is_finished());

        drop(maintenance);
        shutdown.await.unwrap();
        assert!(coordinator.pause_for_maintenance().await.is_none());
        assert!(coordinator.try_start().is_none());
    }

    #[tokio::test]
    async fn shutdown_waits_for_maintenance_queued_behind_an_active_lease() {
        let coordinator = IngestCoordinator::default();
        let first = coordinator.pause_for_maintenance().await.unwrap();
        let coordinator_for_second = coordinator.clone();
        let second =
            tokio::spawn(async move { coordinator_for_second.pause_for_maintenance().await });
        while coordinator.state.active_maintenance.load(Ordering::Acquire) < 2 {
            tokio::task::yield_now().await;
        }

        let coordinator_for_shutdown = coordinator.clone();
        let shutdown = tokio::spawn(async move {
            coordinator_for_shutdown.stop_and_drain().await;
        });
        assert!(!shutdown.is_finished());

        drop(first);
        assert!(second.await.unwrap().is_none());
        shutdown.await.unwrap();
    }

    #[tokio::test]
    async fn cancelled_maintenance_wait_releases_its_shutdown_lease() {
        let coordinator = IngestCoordinator::default();
        let permit = coordinator.try_start().unwrap();
        let coordinator_for_maintenance = coordinator.clone();
        let maintenance =
            tokio::spawn(async move { coordinator_for_maintenance.pause_for_maintenance().await });

        while coordinator.state.active_maintenance.load(Ordering::Acquire) == 0 {
            tokio::task::yield_now().await;
        }

        maintenance.abort();
        assert!(maintenance.await.is_err());
        assert_eq!(
            coordinator.state.active_maintenance.load(Ordering::Acquire),
            0
        );
        drop(permit);
        coordinator.stop_and_drain().await;
    }

    fn temp_image_store() -> (TempDir, ImageStore) {
        let dir = TempDir::new();
        let store = ImageStore::for_test(dir.path().join("resources").join("clipboard-images"));
        (dir, store)
    }

    // 复刻 on_clipboard_change 的同步部分（读取 → 转换 → 去重判定）+ async 入库，
    // 但绕开 Tauri AppHandle / emit（无法在单测里构造），验证整条数据链路。
    // 触碰真实系统剪贴板，默认 ignore；本机用 `cargo test -- --ignored` 验证。
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "touches the real system clipboard; run with --ignored on a desktop session"]
    async fn end_to_end_text_ingests_once_then_dedups() {
        let pool = memory_pool().await;
        let guard = WritebackGuard::new();
        let (_dir, store) = temp_image_store();

        // 串行锁只覆盖触碰真实剪贴板的同步段，await DB 前即释放（不跨 await 持锁）。
        let item = {
            let _serial = crate::clipboard::test_lock::serial();
            let ctx = ClipboardContext::new().unwrap();
            ctx.set_text("e2e recopaste watcher".to_owned()).unwrap();

            let reader = ClipboardReader::new().unwrap();
            let payload = reader
                .read_with_capture(&crate::settings::Capture::default())
                .unwrap()
                .expect("should read text");
            build_item(&store, &payload)
                .unwrap()
                .expect("should map to item")
        };
        assert!(!guard.should_skip(&item.content_hash));

        // 首次入库：新行。
        let first = upsert_item(&pool, &item).await.unwrap();
        assert!(!first.deduplicated);
        assert_eq!(
            find_item_by_id(&pool, &first.id)
                .await
                .unwrap()
                .unwrap()
                .content,
            "e2e recopaste watcher"
        );

        // 同内容再来一次：命中去重，use_count 累加，不新增行。
        let second = upsert_item(&pool, &item).await.unwrap();
        assert!(second.deduplicated);
        assert_eq!(first.id, second.id);
        assert_eq!(
            find_item_by_id(&pool, &first.id)
                .await
                .unwrap()
                .unwrap()
                .use_count,
            2
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "touches the real system clipboard; run with --ignored on a desktop session"]
    async fn writeback_guard_suppresses_self_copy() {
        let (_dir, store) = temp_image_store();
        let _serial = crate::clipboard::test_lock::serial();
        let ctx = ClipboardContext::new().unwrap();
        ctx.set_text("self writeback content".to_owned()).unwrap();

        let reader = ClipboardReader::new().unwrap();
        let payload = reader
            .read_with_capture(&crate::settings::Capture::default())
            .unwrap()
            .unwrap();
        let item = build_item(&store, &payload).unwrap().unwrap();

        // 模拟写回前登记 → 监听读到同内容 → 被抑制。
        let guard = WritebackGuard::new();
        guard.suppress(item.content_hash.clone());
        assert!(guard.should_skip(&item.content_hash));
    }

    // 验证真实剪贴板图片链路：set_image（OS 原生 TIFF）→ read_with_capture 解码为 PNG →
    // build_item 落盘原图/缩略图 → upsert 入库。覆盖合成 PNG 测不到的 OS 解码段。
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "touches the real system clipboard; run with --ignored on a desktop session"]
    async fn end_to_end_image_stores_and_ingests() {
        use clipboard_rs::common::RustImage;

        let pool = memory_pool().await;
        let (_dir, store) = temp_image_store();

        let item = {
            let _serial = crate::clipboard::test_lock::serial();
            let png = {
                use std::io::Cursor;
                let buf = image::RgbaImage::from_pixel(40, 24, image::Rgba([7, 8, 9, 255]));
                let mut out = Cursor::new(Vec::new());
                image::DynamicImage::ImageRgba8(buf)
                    .write_to(&mut out, image::ImageFormat::Png)
                    .unwrap();
                out.into_inner()
            };
            let ctx = ClipboardContext::new().unwrap();
            ctx.set_image(clipboard_rs::RustImageData::from_bytes(&png).unwrap())
                .unwrap();

            let reader = ClipboardReader::new().unwrap();
            let payload = reader
                .read_with_capture(&crate::settings::Capture::default())
                .unwrap()
                .expect("should read image");
            build_item(&store, &payload)
                .unwrap()
                .expect("image should map to item")
        };

        assert_eq!(item.kind, crate::db::models::ClipboardKind::Image);
        assert!(item.content.ends_with(".png"));
        assert!(item.width.unwrap() > 0 && item.height.unwrap() > 0);
        // 复制热路径只落原图；缩略图懒生成，此刻尚未存在。
        assert!(store.origin_path(&item.content).unwrap().exists());
        assert!(!store.thumbnail_path(&item.content).unwrap().exists());
        // 模拟前端首次取图：按需生成缩略图。
        assert!(store.ensure_thumbnail(&item.content).unwrap().exists());

        let result = upsert_item(&pool, &item).await.unwrap();
        assert!(!result.deduplicated);
        assert_eq!(
            find_item_by_id(&pool, &result.id)
                .await
                .unwrap()
                .unwrap()
                .kind,
            crate::db::models::ClipboardKind::Image
        );
    }

    struct TempDir(std::path::PathBuf);
    impl TempDir {
        fn new() -> Self {
            let p =
                std::env::temp_dir().join(format!("recopaste-watcher-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&p).unwrap();
            Self(p)
        }
        fn path(&self) -> &std::path::Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).ok();
        }
    }
}
