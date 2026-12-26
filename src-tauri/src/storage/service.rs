//! Storage directory migration and runtime rebasing.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use anyhow::Context;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::core::events::{CLIPBOARD_UPDATED_EVENT, SETTINGS_UPDATED_EVENT};
use crate::core::logging::safe_path_basename;
use crate::core::supervisor::AppSupervisor;
use crate::core::Result;
use crate::db::DatabaseState;
use crate::settings::Settings;

const STORAGE_CONTENT_DIRS: [&str; 4] = ["db", "resources", "config", "state"];

/// 偏好页侧栏展示的本地存储占用概览。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageUsage {
    pub total_bytes: u64,
    pub database_bytes: u64,
    pub resources_bytes: u64,
    pub settings_bytes: u64,
}

/// 更改或还原数据目录后的刷新结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeStorageLocationResult {
    pub location: crate::core::paths::StorageLocation,
    pub storage_usage: StorageUsage,
}

/// 统计当前数据目录占用及常见分项。
pub async fn storage_usage(app: &AppHandle) -> Result<StorageUsage> {
    let worker_app = app.clone();
    let fallback_app = app.clone();
    let supervisor = app.state::<AppSupervisor>().inner().clone();
    let result = supervisor
        .run_blocking("storage-usage", move || {
            calculate_storage_usage(&worker_app)
        })
        .await
        .map_err(|err| anyhow::anyhow!("failed to calculate storage usage: {err}"))?;
    match result {
        Some(usage) => Ok(usage.context("failed to calculate storage usage")?),
        None => {
            log::warn!("storage usage worker was rejected during shutdown; calculating inline");
            tokio::task::spawn_blocking(move || calculate_storage_usage(&fallback_app))
                .await
                .map_err(|err| anyhow::anyhow!("failed to calculate storage usage: {err}"))?
        }
    }
}

fn calculate_storage_usage(app: &AppHandle) -> Result<StorageUsage> {
    let data_dir = crate::core::paths::app_data_dir(app)?;
    let (total_bytes, resources_bytes) = dir_size_with_resources(&data_dir)?;
    let database_bytes = database_bytes(app)?;
    let settings_bytes = settings_bytes(app)?;
    Ok(StorageUsage {
        total_bytes,
        database_bytes,
        resources_bytes,
        settings_bytes,
    })
}

/// 将数据目录迁移到指定父目录下，并热切换当前运行时状态。
pub async fn change_storage_location(
    app: AppHandle,
    db: &DatabaseState,
    target_parent_dir: &Path,
) -> Result<ChangeStorageLocationResult> {
    let target = crate::core::paths::custom_data_dir(target_parent_dir);
    switch_storage_location(app, db, target).await
}

/// 将数据目录迁回默认位置，并热切换当前运行时状态。
pub async fn reset_storage_location(
    app: AppHandle,
    db: &DatabaseState,
) -> Result<ChangeStorageLocationResult> {
    let target = crate::core::paths::default_data_dir(&app)?;
    switch_storage_location(app, db, target).await
}

async fn switch_storage_location(
    app: AppHandle,
    db: &DatabaseState,
    target: PathBuf,
) -> Result<ChangeStorageLocationResult> {
    let Some(mut ingest_guard) = reserve_maintenance(&app).await else {
        return Err(anyhow::anyhow!("application is shutting down").into());
    };
    let current = crate::core::paths::app_data_dir(&app)?;
    if current == target {
        return Ok(ChangeStorageLocationResult {
            location: crate::core::paths::storage_location(&app)?,
            storage_usage: storage_usage(&app).await?,
        });
    }

    reject_nested_storage_move(&current, &target)?;
    if target != crate::core::paths::default_data_dir(&app)? {
        crate::core::paths::validate_storage_target(&target)?;
    }

    crate::core::paths::allow_resource_assets_at(&app, &target)?;

    let settings_store = app.state::<crate::settings::SettingsStore>();
    let _settings_guard = settings_store.lock_updates().await;
    let switch_error = Arc::new(Mutex::new(None::<String>));
    let switch_error_for_task = switch_error.clone();
    let app_for_db = app.clone();
    let current_for_db = current.clone();
    let target_for_db = target.clone();

    ingest_guard.pause_and_drain().await;
    db.close_and_replace(|| async move {
        let switch_result = (|| -> Result<()> {
            copy_storage_data(&current_for_db, &target_for_db)?;
            crate::core::paths::set_app_data_dir(&app_for_db, target_for_db.clone())?;
            Ok(())
        })();

        if let Err(err) = switch_result {
            *switch_error_for_task
                .lock()
                .expect("storage switch error poisoned") = Some(err.to_string());
            crate::core::paths::set_app_data_dir(&app_for_db, current_for_db.clone())?;
            return crate::db::init(&app_for_db).await;
        }

        match crate::db::init(&app_for_db).await {
            Ok(pool) => Ok(pool),
            Err(err) => {
                *switch_error_for_task
                    .lock()
                    .expect("storage switch error poisoned") = Some(err.to_string());
                crate::core::paths::set_app_data_dir(&app_for_db, current_for_db.clone())?;
                crate::db::init(&app_for_db).await
            }
        }
    })
    .await?;

    if let Some(message) = switch_error
        .lock()
        .expect("storage switch error poisoned")
        .take()
    {
        return Err(anyhow::anyhow!(message).into());
    }

    let settings = rebase_storage_states(&app).await?;
    ingest_guard.resume_ingest();
    emit_settings_updated(&app, &settings);
    emit_clipboard_imported(&app);
    // The new database and paths are already live. Cleanup cannot undo the switch.
    if let Err(err) = remove_old_storage_data(&app, &current) {
        log::warn!(
            "old storage cleanup failed: {}",
            crate::core::logging::root_cause(&err)
        );
    }

    Ok(ChangeStorageLocationResult {
        location: crate::core::paths::storage_location(&app)?,
        storage_usage: storage_usage(&app).await?,
    })
}

fn reject_nested_storage_move(current: &Path, target: &Path) -> Result<()> {
    if target.starts_with(current) || current.starts_with(target) {
        return Err(anyhow::anyhow!("新旧数据目录不能互相包含").into());
    }

    Ok(())
}

fn copy_storage_data(src: &Path, dst: &Path) -> Result<()> {
    fs::create_dir_all(dst)
        .with_context(|| format!("failed to create storage dir {}", safe_path_basename(dst)))?;
    for name in STORAGE_CONTENT_DIRS {
        replace_path(&src.join(name), &dst.join(name))?;
    }
    crate::core::paths::write_storage_identity(dst)?;
    Ok(())
}

fn remove_old_storage_data(app: &AppHandle, old: &Path) -> Result<()> {
    let default = crate::core::paths::default_data_dir(app)?;
    if old == default {
        remove_bootstrap_storage_payload(old)?;
        return Ok(());
    }

    remove_custom_storage_root(old)?;

    Ok(())
}

fn remove_custom_storage_root(old: &Path) -> Result<()> {
    if old.exists() {
        if !crate::core::paths::has_valid_storage_identity(old)? {
            return Err(anyhow::anyhow!("无法确认数据目录归属，已保留原目录").into());
        }
        fs::remove_dir_all(old).with_context(|| {
            format!("failed to remove old data dir {}", safe_path_basename(old))
        })?;
    }

    let Some(container) = old.parent() else {
        return Ok(());
    };
    if container.file_name().and_then(|name| name.to_str())
        != Some(crate::core::paths::CUSTOM_DATA_DIR_NAME)
    {
        return Ok(());
    }

    match fs::remove_dir(container) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::DirectoryNotEmpty => Ok(()),
        Err(err) => Err(anyhow::anyhow!(
            "failed to remove old data container {}: {err}",
            safe_path_basename(container)
        )
        .into()),
    }
}

fn remove_bootstrap_storage_payload(dir: &Path) -> Result<()> {
    if !dir.exists() {
        return Ok(());
    }

    for entry in fs::read_dir(dir)
        .with_context(|| format!("failed to read old data dir {}", safe_path_basename(dir)))?
    {
        let entry = entry
            .with_context(|| format!("failed to read entry under {}", safe_path_basename(dir)))?;
        if entry.file_name() == "storage.json" {
            continue;
        }

        remove_path(&entry.path())?;
    }

    Ok(())
}

fn replace_path(src: &Path, dst: &Path) -> Result<()> {
    if dst.exists() {
        remove_path(dst)?;
    }

    if !src.exists() {
        return Ok(());
    }

    if src.is_dir() {
        copy_dir_all(src, dst)?;
        return Ok(());
    }

    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).with_context(|| {
            format!("failed to create parent dir {}", safe_path_basename(parent))
        })?;
    }
    fs::copy(src, dst).with_context(|| {
        format!(
            "failed to copy {} to {}",
            safe_path_basename(src),
            safe_path_basename(dst)
        )
    })?;
    Ok(())
}

fn remove_path(path: &Path) -> Result<()> {
    if path.is_dir() {
        fs::remove_dir_all(path)
            .with_context(|| format!("failed to remove {}", safe_path_basename(path)))?;
        return Ok(());
    }

    fs::remove_file(path)
        .with_context(|| format!("failed to remove {}", safe_path_basename(path)))?;
    Ok(())
}

fn copy_dir_all(src: &Path, dst: &Path) -> Result<()> {
    fs::create_dir_all(dst)
        .with_context(|| format!("failed to create dir {}", safe_path_basename(dst)))?;
    for entry in fs::read_dir(src)
        .with_context(|| format!("failed to read dir {}", safe_path_basename(src)))?
    {
        let entry = entry
            .with_context(|| format!("failed to read entry under {}", safe_path_basename(src)))?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        let metadata = entry.metadata().with_context(|| {
            format!(
                "failed to read metadata at {}",
                safe_path_basename(&src_path)
            )
        })?;

        if metadata.is_dir() {
            copy_dir_all(&src_path, &dst_path)?;
            continue;
        }

        fs::copy(&src_path, &dst_path).with_context(|| {
            format!(
                "failed to copy {} to {}",
                safe_path_basename(&src_path),
                safe_path_basename(&dst_path)
            )
        })?;
    }
    Ok(())
}

async fn rebase_storage_states(app: &AppHandle) -> Result<Settings> {
    let settings_store = app.state::<crate::settings::SettingsStore>();
    let rebased_settings = settings_store.rebase(app)?;
    let settings = crate::backup::settle_pending_merge_import_settings(app)
        .await?
        .unwrap_or(rebased_settings);
    app.state::<crate::window::WindowStateStore>().rebase(app)?;
    app.state::<crate::clipboard::ImageStore>().rebase(app)?;
    app.state::<crate::clipboard::AppIconStore>().rebase(app)?;
    app.state::<crate::clipboard::FileIconStore>().rebase(app)?;

    if let Some(registry) = app.try_state::<crate::clipboard::AppsRegistry>() {
        registry.load_from_db().await?;
    }

    Ok(settings)
}

fn emit_settings_updated(app: &AppHandle, settings: &Settings) {
    crate::window::lifecycle::reconcile_idle_policy(app, &settings.clipboard.window);
    if let Err(err) = app.emit(SETTINGS_UPDATED_EVENT, settings) {
        log::warn!("emit settings updated event failed: {err}");
    }
}

fn emit_clipboard_imported(app: &AppHandle) {
    if let Err(err) = app.emit(
        CLIPBOARD_UPDATED_EVENT,
        serde_json::json!({ "imported": true }),
    ) {
        log::warn!("emit clipboard imported event failed: {err}");
    }
}

/// Keeps storage paths stable through staging, switching and cleanup.
pub(crate) async fn reserve_maintenance(
    app: &AppHandle,
) -> Option<crate::clipboard::IngestMaintenanceGuard> {
    let coordinator = app
        .try_state::<crate::clipboard::IngestCoordinator>()?
        .inner()
        .clone();
    coordinator.reserve_maintenance().await
}

/// Prevents new asynchronous ingest tasks and waits for tasks already accepted by the watcher.
pub(crate) async fn pause_ingest(
    app: &AppHandle,
) -> Option<crate::clipboard::IngestMaintenanceGuard> {
    let coordinator = app
        .try_state::<crate::clipboard::IngestCoordinator>()?
        .inner()
        .clone();
    coordinator.pause_for_maintenance().await
}

/// 统计 SQLite 主文件与 WAL / SHM sidecar，反映真实数据库占用。
fn database_bytes(app: &AppHandle) -> Result<u64> {
    let db_path = crate::db::db_path(app)?;
    let mut total = file_size(&db_path)?;

    for suffix in ["-wal", "-shm"] {
        total += file_size(Path::new(&format!("{}{}", db_path.display(), suffix)))?;
    }

    Ok(total)
}

/// 统计设置主文件大小。
fn settings_bytes(app: &AppHandle) -> Result<u64> {
    let settings_path = crate::core::paths::config_dir(app)?.join("settings.json");

    file_size(&settings_path)
}

/// 文件不存在时按 0 处理，避免首次启动时显示错误状态。
fn file_size(path: &Path) -> Result<u64> {
    if !path.exists() {
        return Ok(0);
    }

    Ok(fs::metadata(path)
        .with_context(|| format!("failed to read metadata at {}", safe_path_basename(path)))?
        .len())
}

/// Recursively counts the data root once while also recording its resources subtree.
fn dir_size_with_resources(path: &Path) -> Result<(u64, u64)> {
    if !path.exists() {
        return Ok((0, 0));
    }

    let mut total = 0;
    let mut resources = 0;
    let mut pending = vec![(path.to_path_buf(), false)];

    while let Some((directory, in_resources)) = pending.pop() {
        for entry in fs::read_dir(&directory).with_context(|| {
            format!(
                "failed to read directory at {}",
                safe_path_basename(&directory)
            )
        })? {
            let entry = entry.with_context(|| {
                format!(
                    "failed to read entry under {}",
                    safe_path_basename(&directory)
                )
            })?;
            let entry_path = entry.path();
            let metadata = entry.metadata().with_context(|| {
                format!(
                    "failed to read metadata at {}",
                    safe_path_basename(&entry_path)
                )
            })?;

            if metadata.is_dir() {
                let child_in_resources = in_resources
                    || (directory == path
                        && entry
                            .file_name()
                            .to_string_lossy()
                            .eq_ignore_ascii_case("resources"));
                pending.push((entry_path, child_in_resources));
                continue;
            }

            total += metadata.len();
            if in_resources {
                resources += metadata.len();
            }
        }
    }

    Ok((total, resources))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "recopaste-storage-service-{}",
                uuid::Uuid::new_v4()
            ));
            fs::create_dir_all(&path).unwrap();

            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).ok();
        }
    }

    #[test]
    fn storage_move_rejects_nested_source_and_target() {
        let temp = TempDir::new();
        let current = temp.path().join("current");
        let nested = current.join("nested");

        assert!(reject_nested_storage_move(&current, &nested).is_err());
        assert!(reject_nested_storage_move(&nested, &current).is_err());
        assert!(reject_nested_storage_move(&current, &temp.path().join("other")).is_ok());
    }

    #[test]
    fn directory_size_counts_total_and_resources_in_one_walk() {
        let temp = TempDir::new();
        fs::create_dir_all(temp.path().join("resources").join("nested")).unwrap();
        fs::create_dir_all(temp.path().join("db")).unwrap();
        fs::write(temp.path().join("resources").join("root.bin"), [0; 7]).unwrap();
        fs::write(
            temp.path()
                .join("resources")
                .join("nested")
                .join("image.png"),
            [0; 11],
        )
        .unwrap();
        fs::write(temp.path().join("db").join("clipboard.db"), [0; 13]).unwrap();
        fs::write(temp.path().join("settings.json"), [0; 5]).unwrap();

        assert_eq!(dir_size_with_resources(temp.path()).unwrap(), (36, 18));
    }

    #[test]
    fn directory_size_handles_missing_root_and_resources() {
        let temp = TempDir::new();
        let missing = temp.path().join("missing");
        fs::create_dir_all(temp.path().join("db")).unwrap();
        fs::write(temp.path().join("db").join("clipboard.db"), [0; 9]).unwrap();

        assert_eq!(dir_size_with_resources(&missing).unwrap(), (0, 0));
        assert_eq!(dir_size_with_resources(temp.path()).unwrap(), (9, 0));
    }

    #[test]
    fn directory_size_matches_case_insensitive_top_level_resources_only() {
        let temp = TempDir::new();
        fs::create_dir_all(temp.path().join("Resources")).unwrap();
        fs::create_dir_all(temp.path().join("db").join("resources")).unwrap();
        fs::write(temp.path().join("Resources").join("image.png"), [0; 7]).unwrap();
        fs::write(
            temp.path().join("db").join("resources").join("other.bin"),
            [0; 11],
        )
        .unwrap();

        assert_eq!(dir_size_with_resources(temp.path()).unwrap(), (18, 7));
    }

    #[test]
    fn copy_storage_data_copies_owned_dirs_and_writes_identity() {
        let temp = TempDir::new();
        let source = temp.path().join("source");
        let target = temp.path().join("target");
        fs::create_dir_all(source.join("db")).unwrap();
        fs::create_dir_all(source.join("resources").join("nested")).unwrap();
        fs::create_dir_all(source.join("unmanaged")).unwrap();
        fs::write(source.join("db").join("clipboard.db"), b"database").unwrap();
        fs::write(
            source.join("resources").join("nested").join("image.png"),
            b"image",
        )
        .unwrap();
        fs::write(source.join("unmanaged").join("foreign.txt"), b"foreign").unwrap();

        copy_storage_data(&source, &target).unwrap();

        assert_eq!(
            fs::read(target.join("db").join("clipboard.db")).unwrap(),
            b"database"
        );
        assert_eq!(
            fs::read(target.join("resources").join("nested").join("image.png")).unwrap(),
            b"image"
        );
        assert!(!target.join("unmanaged").exists());
        assert!(crate::core::paths::has_valid_storage_identity(&target).unwrap());
    }

    #[test]
    fn bootstrap_storage_cleanup_keeps_only_manifest() {
        let temp = TempDir::new();
        fs::write(temp.path().join("storage.json"), "{}").unwrap();
        fs::write(temp.path().join(".recopaste-storage.json"), "{}").unwrap();
        fs::create_dir_all(temp.path().join("db")).unwrap();
        fs::write(temp.path().join("db").join("clipboard.db"), b"db").unwrap();
        fs::create_dir_all(temp.path().join("resources")).unwrap();
        fs::write(temp.path().join("resources").join("image.png"), b"image").unwrap();

        remove_bootstrap_storage_payload(temp.path()).unwrap();

        assert!(temp.path().join("storage.json").exists());
        assert!(!temp.path().join(".recopaste-storage.json").exists());
        assert!(!temp.path().join("db").exists());
        assert!(!temp.path().join("resources").exists());
    }

    #[test]
    fn cleanup_leaves_foreign_storage_untouched() {
        let temp = TempDir::new();
        let root = temp.path().join("EcoPasteData").join("prod");
        fs::create_dir_all(&root).unwrap();
        let file = root.join(".ecopaste-storage.json");
        fs::write(&file, "{}").unwrap();

        assert!(remove_custom_storage_root(&root).is_err());
        assert!(file.exists());
    }

    #[test]
    fn remove_custom_storage_root_deletes_empty_container() {
        let temp = TempDir::new();
        let root = temp.path().join("RecoPasteData").join("dev");
        fs::create_dir_all(root.join("config")).unwrap();
        fs::write(root.join("config").join("settings.json"), "{}").unwrap();
        crate::core::paths::write_storage_identity(&root).unwrap();

        remove_custom_storage_root(&root).unwrap();

        assert!(!root.exists());
        assert!(!temp.path().join("RecoPasteData").exists());
    }

    #[test]
    fn remove_custom_storage_root_keeps_container_with_sibling_environment() {
        let temp = TempDir::new();
        let container = temp.path().join("RecoPasteData");
        let root = container.join("dev");
        fs::create_dir_all(root.join("config")).unwrap();
        fs::write(root.join("config").join("settings.json"), "{}").unwrap();
        fs::create_dir_all(container.join("prod")).unwrap();
        crate::core::paths::write_storage_identity(&root).unwrap();

        remove_custom_storage_root(&root).unwrap();

        assert!(!root.exists());
        assert!(container.exists());
        assert!(container.join("prod").exists());
    }
}
