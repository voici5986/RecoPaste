//! 应用注册表：把「运行中应用」「监听过程中捕获的前台应用」「用户手动添加的应用」
//! 统一物化为可展示的应用记录，并维护一份 id → 应用的内存缓存。
//! 运行中应用只进缓存；复制捕获、手动添加和默认忽略物化的应用才写入 `clipboard_apps` 表。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use anyhow::anyhow;
use chrono::Utc;
use sqlx::SqlitePool;
use tauri::{AppHandle, Manager};

use super::app_store::AppIconStore;
use crate::core::supervisor::AppSupervisor;
use crate::core::{AppError, Result};
use crate::db::apps;
use crate::db::models::{ClipboardApp, Platform};

#[derive(Clone)]
pub struct AppsRegistry {
    app: AppHandle,
    icon_store: AppIconStore,
    cache: Arc<RwLock<HashMap<String, ClipboardApp>>>,
}

impl AppsRegistry {
    /// 创建来源应用注册表，共享 App 句柄、图标仓库和内存缓存。
    pub fn new(app: AppHandle, icon_store: AppIconStore) -> Self {
        Self {
            app,
            icon_store,
            cache: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    /// 枚举完成后再锁定资源目录，避免与清缓存或目录迁移交错。
    pub(crate) async fn reserve_icons(&self) -> Result<super::IngestMaintenanceGuard> {
        self.app
            .state::<super::IngestCoordinator>()
            .reserve_maintenance()
            .await
            .ok_or_else(|| AppError::Other(anyhow!("application is shutting down")))
    }

    /// 读取当前热替换后的数据库连接池。
    async fn pool(&self) -> SqlitePool {
        self.app.state::<crate::db::DatabaseState>().pool().await
    }

    /// 把 DB 中已有的应用全部装进缓存。启动期调用一次，覆盖任何旧缓存内容。
    pub async fn load_from_db(&self) -> Result<()> {
        let pool = self.pool().await;
        let all = apps::list_all_apps(&pool).await?;
        let mut cache = self.cache.write().expect("apps registry cache poisoned");
        cache.clear();
        for app in all {
            cache.insert(app.id.clone(), app);
        }
        Ok(())
    }

    /// 仅复用图标仍可读的应用，缺失时让捕获和枚举路径重新提取图标。
    pub fn get(&self, id: &str) -> Option<ClipboardApp> {
        cached_app_with_icon(&self.cache, &self.icon_store, id)
    }

    /// 运行中应用可能只存在于内存，清理资源时也要保留它们的图标。
    pub fn referenced_icon_files(&self) -> HashSet<String> {
        cached_icon_files(&self.cache)
    }

    /// 写入或替换内存缓存中的来源应用记录。
    pub fn insert_into_cache(&self, app: ClipboardApp) {
        self.cache
            .write()
            .expect("apps registry cache poisoned")
            .insert(app.id.clone(), app);
    }

    /// 从内存缓存移除来源应用记录。
    pub fn remove_from_cache(&self, id: &str) {
        self.cache
            .write()
            .expect("apps registry cache poisoned")
            .remove(id);
    }
}

/// 在释放注册表读锁后检查文件，避免磁盘访问阻塞缓存写入。
fn cached_app_with_icon(
    cache: &RwLock<HashMap<String, ClipboardApp>>,
    store: &AppIconStore,
    id: &str,
) -> Option<ClipboardApp> {
    let app = cache
        .read()
        .expect("apps registry cache poisoned")
        .get(id)
        .cloned()?;
    store
        .icon_path(app.icon_file.as_deref()?)
        .is_file()
        .then_some(app)
}

fn cached_icon_files(cache: &RwLock<HashMap<String, ClipboardApp>>) -> HashSet<String> {
    cache
        .read()
        .expect("apps registry cache poisoned")
        .values()
        .filter_map(|app| app.icon_file.clone())
        .collect()
}

/// 枚举运行中应用并在同一维护锁内修复已知应用的图标。
pub async fn refresh_running_apps(
    registry: AppsRegistry,
) -> Result<Vec<super::query::ClipboardAppView>> {
    let supervisor = registry.app.state::<AppSupervisor>().inner().clone();
    let metas = supervisor
        .run_blocking("running-app-refresh", running_app_metas)
        .await
        .map_err(|err| AppError::Other(anyhow!("running app refresh task join failed: {err}")))?
        .ok_or_else(|| AppError::Other(anyhow!("application is shutting down")))?;

    let guard = registry.reserve_icons().await?;
    let pool = registry.pool().await;
    let (running, _guard) = materialize_metas_off_thread(registry.clone(), metas, guard).await?;
    let known = apps::list_all_apps(&pool).await?;
    super::query::merge_clipboard_apps(&pool, &registry.icon_store, known, running).await
}

/// 未提交的名单只包含内存数据，路径校验不会生成图标或改动应用注册表。
pub(crate) struct ExclusionEdit {
    original: Vec<String>,
    draft: Vec<String>,
    metas: Vec<ScannedAppMeta>,
}

/// 只有设置写入成功才能取得后续物化所需的应用资料。
pub(crate) struct SavedExclusions {
    pub ids: Vec<String>,
    pub changed: Option<crate::settings::Settings>,
    removed: Vec<String>,
    metas: Vec<ScannedAppMeta>,
}

impl ExclusionEdit {
    /// 一次校验全部手选路径，保留旧名单中暂时不存在的程序。
    fn prepare(original: Vec<String>, mut draft: Vec<String>, paths: Vec<String>) -> Result<Self> {
        let paths: HashSet<_> = paths.into_iter().collect();
        let mut metas = Vec::new();
        for id in &mut draft {
            if paths.contains(id) {
                let meta = app_meta_from_path(PathBuf::from(&*id))?;
                id.clone_from(&meta.id);
                metas.push(meta);
            }
        }
        Ok(Self {
            original,
            draft,
            metas,
        })
    }

    /// 仅合并本次增删，避免引导窗口与偏好窗口覆盖彼此的修改。
    fn merge(&self, latest: &[String]) -> Vec<String> {
        let before: HashSet<_> = self.original.iter().collect();
        let selected: HashSet<_> = self.draft.iter().collect();
        let mut seen = HashSet::new();
        latest
            .iter()
            .filter(|id| !before.contains(id) || selected.contains(id))
            .chain(self.draft.iter().filter(|id| !before.contains(id)))
            .filter(|id| seen.insert(*id))
            .cloned()
            .collect()
    }

    /// 调用方持有设置更新锁。写入失败时丢弃全部待物化资料。
    pub(crate) fn commit(self, store: &crate::settings::SettingsStore) -> Result<SavedExclusions> {
        let latest = store.snapshot().clipboard.filters.excluded_app_ids;
        let ids = self.merge(&latest);
        let changed = if ids == latest {
            None
        } else {
            Some(
                store
                    .update(serde_json::json!({"clipboard":{"filters":{"excludedAppIds":ids}}}))?,
            )
        };
        let removed = latest.into_iter().filter(|id| !ids.contains(id)).collect();
        let metas = self
            .metas
            .into_iter()
            .filter(|meta| ids.contains(&meta.id))
            .collect();
        Ok(SavedExclusions {
            ids,
            changed,
            removed,
            metas,
        })
    }
}

impl AppsRegistry {
    /// 在后台读取可执行文件信息，避免阻塞设置更新锁。
    pub(crate) async fn prepare_exclusions(
        &self,
        original: Vec<String>,
        draft: Vec<String>,
        paths: Vec<String>,
    ) -> Result<ExclusionEdit> {
        if paths.is_empty() {
            return ExclusionEdit::prepare(original, draft, paths);
        }
        self.app
            .state::<AppSupervisor>()
            .run_blocking("app-add-metadata", move || {
                ExclusionEdit::prepare(original, draft, paths)
            })
            .await
            .map_err(|err| AppError::Other(anyhow!("app metadata task join failed: {err}")))?
            .ok_or_else(|| AppError::Other(anyhow!("application is shutting down")))?
    }

    /// 忽略规则已生效。辅助资料失败时仍按路径显示，不能把成功的设置写入报告为失败。
    pub(crate) async fn finish_exclusions(
        &self,
        saved: SavedExclusions,
        guard: super::IngestMaintenanceGuard,
    ) {
        if !saved.removed.is_empty() {
            if let Err(err) = delete_unreferenced_apps(self.clone(), saved.removed).await {
                log::warn!("clean removed source apps failed: {err}");
            }
        }
        if !saved.metas.is_empty() {
            if let Err(err) = upsert_metas(self, saved.metas, guard).await {
                log::warn!("cache excluded app metadata failed: {err}");
            }
        }
    }
}

/// 按应用 id 批量补全应用信息，返回成功物化的应用。
pub async fn add_apps_from_ids(
    registry: AppsRegistry,
    ids: Vec<String>,
) -> Result<Vec<ClipboardApp>> {
    let supervisor = registry.app.state::<AppSupervisor>().inner().clone();
    let metas = supervisor
        .run_blocking("app-id-lookup", move || {
            ids.into_iter()
                .filter_map(|id| app_meta_from_id(&id))
                .collect::<Vec<_>>()
        })
        .await
        .map_err(|err| AppError::Other(anyhow!("app lookup task join failed: {err}")))?
        .ok_or_else(|| AppError::Other(anyhow!("application is shutting down")))?;

    let guard = registry.reserve_icons().await?;
    upsert_metas(&registry, metas, guard).await
}

/// 删除未被历史记录引用的来源应用，并同步移除注册表缓存。
async fn delete_unreferenced_apps(registry: AppsRegistry, ids: Vec<String>) -> Result<Vec<String>> {
    let pool = registry.pool().await;
    let deleted = apps::delete_unreferenced_apps(&pool, &ids).await?;

    for id in &deleted {
        registry.remove_from_cache(id);
    }

    Ok(deleted)
}

/// 将元数据列表物化为应用记录，写入内存缓存并同步抽取图标。
fn materialize_metas(registry: &AppsRegistry, metas: Vec<ScannedAppMeta>) -> Vec<ClipboardApp> {
    let now = Utc::now();
    let mut apps_out = Vec::with_capacity(metas.len());

    for meta in metas {
        let existing_icon = registry.get(&meta.id).and_then(|app| app.icon_file);
        let icon_file = match existing_icon {
            Some(icon_file) => Some(icon_file),
            None => meta
                .path
                .as_deref()
                .and_then(|path| super::icon::icon_png(path, None))
                .as_deref()
                .and_then(|bytes| match registry.icon_store.store(bytes) {
                    Ok(name) => Some(name),
                    Err(err) => {
                        log::warn!(
                            "app icon store failed for {}: {}",
                            crate::core::logging::safe_path_basename(std::path::Path::new(
                                &meta.id
                            )),
                            crate::core::logging::root_cause(&err)
                        );
                        None
                    }
                }),
        };
        let app = ClipboardApp {
            id: meta.id,
            name: meta.name,
            icon_file,
            platform: meta.platform,
            created_at: now,
            updated_at: now,
        };
        registry.insert_into_cache(app.clone());
        apps_out.push(app);
    }

    apps_out
}

/// Materializes app metadata and extracts uncached icons off the async runtime threads.
async fn materialize_metas_off_thread(
    registry: AppsRegistry,
    metas: Vec<ScannedAppMeta>,
    guard: super::IngestMaintenanceGuard,
) -> Result<(Vec<ClipboardApp>, super::IngestMaintenanceGuard)> {
    let supervisor = registry.app.state::<AppSupervisor>().inner().clone();
    run_blocking_with_guard(&supervisor, "app-materialization", guard, move || {
        materialize_metas(&registry, metas)
    })
    .await
}

/// Keeps maintenance ownership in a blocking task when its async caller is cancelled.
async fn run_blocking_with_guard<T, F>(
    supervisor: &AppSupervisor,
    name: &'static str,
    guard: super::IngestMaintenanceGuard,
    operation: F,
) -> Result<(T, super::IngestMaintenanceGuard)>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    supervisor
        .run_blocking(name, move || (operation(), guard))
        .await
        .map_err(|err| AppError::Other(anyhow!("app materialization task join failed: {err}")))
        .and_then(|result| {
            result.ok_or_else(|| AppError::Other(anyhow!("application is shutting down")))
        })
}

/// 将元数据列表写入 DB 与缓存。
async fn upsert_metas(
    registry: &AppsRegistry,
    metas: Vec<ScannedAppMeta>,
    guard: super::IngestMaintenanceGuard,
) -> Result<Vec<ClipboardApp>> {
    let (apps, _guard) = materialize_metas_off_thread(registry.clone(), metas, guard).await?;
    let pool = registry.pool().await;

    for app in &apps {
        apps::upsert_app(&pool, app).await?;
    }

    Ok(apps)
}

pub struct ScannedAppMeta {
    pub id: String,
    pub name: String,
    pub path: Option<PathBuf>,
    pub platform: Platform,
}

fn running_app_metas() -> Vec<ScannedAppMeta> {
    windows::running_app_metas()
}

fn app_meta_from_path(path: PathBuf) -> Result<ScannedAppMeta> {
    windows::app_meta_from_path(&path)
}

fn app_meta_from_id(_id: &str) -> Option<ScannedAppMeta> {
    None
}

fn validate_existing_path(path: &Path) -> Result<()> {
    if !path.exists() {
        return Err(AppError::Clipboard("app path does not exist".to_owned()));
    }

    Ok(())
}

#[cfg(target_os = "windows")]
mod windows {
    use super::{validate_existing_path, ScannedAppMeta};
    use crate::core::{AppError, Result};
    use crate::db::models::Platform;
    use std::collections::HashSet;
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::path::{Path, PathBuf};
    use winapi::shared::minwindef::{BOOL, DWORD, FALSE, LPARAM, TRUE};
    use winapi::shared::windef::HWND;
    use winapi::um::handleapi::CloseHandle;
    use winapi::um::processthreadsapi::OpenProcess;
    use winapi::um::winbase::QueryFullProcessImageNameW;
    use winapi::um::winnt::PROCESS_QUERY_LIMITED_INFORMATION;
    use winapi::um::winuser::{
        EnumWindows, GetWindowTextLengthW, GetWindowThreadProcessId, IsWindowVisible,
    };

    pub fn running_app_metas() -> Vec<ScannedAppMeta> {
        let mut paths = Vec::<PathBuf>::new();
        unsafe {
            EnumWindows(
                Some(enum_visible_window_paths),
                &mut paths as *mut Vec<PathBuf> as LPARAM,
            );
        }

        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for path in paths {
            let path = normalize_exe_path(path);
            let id = path.to_string_lossy().to_string();
            if !seen.insert(id.clone()) {
                continue;
            }
            out.push(ScannedAppMeta {
                id,
                name: exe_display_name(&path),
                path: Some(path),
                platform: Platform::Windows,
            });
        }

        out
    }

    pub fn app_meta_from_path(path: &Path) -> Result<ScannedAppMeta> {
        validate_existing_path(path)?;
        let extension = path
            .extension()
            .and_then(|s| s.to_str())
            .map(str::to_ascii_lowercase);
        if extension.as_deref() != Some("exe") {
            return Err(AppError::Clipboard(
                "please choose a Windows executable".to_owned(),
            ));
        }

        let normalized = path
            .canonicalize()
            .map(normalize_verbatim_path)
            .map_err(|_| AppError::Clipboard("app path cannot be resolved".to_owned()))?;
        Ok(ScannedAppMeta {
            id: normalized.to_string_lossy().to_string(),
            name: exe_display_name(&normalized),
            path: Some(normalized),
            platform: Platform::Windows,
        })
    }

    unsafe extern "system" fn enum_visible_window_paths(hwnd: HWND, lparam: LPARAM) -> BOOL {
        if IsWindowVisible(hwnd) == FALSE || GetWindowTextLengthW(hwnd) == 0 {
            return TRUE;
        }

        let mut pid: DWORD = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 {
            return TRUE;
        }
        if let Some(path) = process_exe_path(pid) {
            let paths = &mut *(lparam as *mut Vec<PathBuf>);
            paths.push(path);
        }

        TRUE
    }

    unsafe fn process_exe_path(pid: DWORD) -> Option<PathBuf> {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if handle.is_null() {
            return None;
        }

        let mut buf = [0u16; 1024];
        let mut size: DWORD = buf.len() as DWORD;
        let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut size);
        CloseHandle(handle);

        if ok == 0 || size == 0 {
            return None;
        }

        Some(PathBuf::from(OsString::from_wide(&buf[..size as usize])))
    }

    fn normalize_exe_path(path: PathBuf) -> PathBuf {
        path.canonicalize()
            .map(normalize_verbatim_path)
            .unwrap_or(path)
    }

    /// Converts Windows verbatim paths back to paths accepted by Shell icon APIs.
    fn normalize_verbatim_path(path: PathBuf) -> PathBuf {
        let raw = path.to_string_lossy();

        if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }

        path
    }

    fn exe_display_name(path: &Path) -> String {
        if let Some(name) = path.file_stem().and_then(|s| s.to_str()) {
            return name.to_owned();
        }

        path.to_string_lossy().into_owned()
    }
}

#[cfg(test)]
mod exclusion_tests {
    use super::*;
    use crate::settings::test_store;
    use std::fs;

    #[test]
    fn merges_only_the_local_delta_into_the_latest_snapshot() {
        let edit = ExclusionEdit::prepare(
            vec!["a".into(), "b".into()],
            vec!["a".into(), "c".into()],
            vec![],
        )
        .unwrap();
        assert_eq!(edit.merge(&["b".into(), "d".into()]), ["d", "c"]);
        assert_eq!(edit.merge(&["b".into(), "c".into()]), ["c"]);
    }

    #[test]
    fn invalid_second_path_rejects_the_whole_batch_before_materialization() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("first.exe");
        fs::write(&exe, []).unwrap();
        let paths = vec![
            exe.to_string_lossy().into_owned(),
            dir.path()
                .join("missing.exe")
                .to_string_lossy()
                .into_owned(),
        ];
        assert!(ExclusionEdit::prepare(vec![], paths.clone(), paths).is_err());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn failed_settings_write_releases_no_metadata_and_retry_commits_only_selected_paths() {
        let dir = tempfile::tempdir().unwrap();
        let store = test_store(dir.path());
        let previous = store.snapshot();
        let exe = dir.path().join("new.exe");
        fs::write(&exe, []).unwrap();
        let path = exe.to_string_lossy().into_owned();
        let prepare =
            || ExclusionEdit::prepare(vec![], vec![path.clone()], vec![path.clone()]).unwrap();
        let tmp = dir.path().join("settings.json.tmp");
        fs::create_dir(&tmp).unwrap();
        assert!(prepare().commit(&store).is_err());
        assert_eq!(store.snapshot(), previous);
        fs::remove_dir(tmp).unwrap();
        let saved = prepare().commit(&store).unwrap();
        assert_eq!(saved.metas.len(), 1);
        assert!(store
            .snapshot()
            .clipboard
            .filters
            .excluded_app_ids
            .contains(&saved.metas[0].id));
        let unchanged = ExclusionEdit::prepare(vec![], vec![], vec![path])
            .unwrap()
            .commit(&store)
            .unwrap();
        assert!(unchanged.metas.is_empty());
        assert!(unchanged.changed.is_none());
    }
}

#[cfg(test)]
mod cache_tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn running_app_icon_is_retained_and_missing_file_forces_rematerialization() {
        let dir = tempfile::tempdir().unwrap();
        let store = AppIconStore::for_test(dir.path().join("app-icons"));
        let name = store.store(b"icon").unwrap();
        let now = Utc::now();
        let app = ClipboardApp {
            id: "running".into(),
            name: "Running".into(),
            icon_file: Some(name.clone()),
            platform: Platform::Windows,
            created_at: now,
            updated_at: now,
        };
        let cache = RwLock::new(HashMap::from([(app.id.clone(), app)]));
        assert_eq!(cached_icon_files(&cache), HashSet::from([name.clone()]));
        assert!(cached_app_with_icon(&cache, &store, "running").is_some());

        std::fs::remove_file(store.icon_path(&name)).unwrap();
        assert!(cached_app_with_icon(&cache, &store, "running").is_none());
        assert_eq!(store.store(b"icon").unwrap(), name);
        assert!(cached_app_with_icon(&cache, &store, "running").is_some());

        cache.write().unwrap().get_mut("running").unwrap().icon_file = None;
        assert!(cached_icon_files(&cache).is_empty());
        assert!(cached_app_with_icon(&cache, &store, "running").is_none());
    }

    #[tokio::test]
    async fn cancelled_materialization_keeps_maintenance_guard_until_blocking_work_finishes() {
        let coordinator = super::super::IngestCoordinator::default();
        let guard = coordinator.reserve_maintenance().await.unwrap();
        let supervisor = AppSupervisor::new();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let materialization = tokio::spawn(async move {
            run_blocking_with_guard(&supervisor, "test-app-materialization", guard, move || {
                let _ = started_tx.send(());
                release_rx.recv().unwrap();
            })
            .await
        });

        started_rx.await.unwrap();
        materialization.abort();
        assert!(matches!(materialization.await, Err(err) if err.is_cancelled()));

        let next_maintenance = coordinator.reserve_maintenance();
        tokio::pin!(next_maintenance);
        assert!(
            tokio::time::timeout(Duration::from_millis(20), &mut next_maintenance)
                .await
                .is_err()
        );

        release_tx.send(()).unwrap();
        assert!(next_maintenance.await.is_some());
    }
}
