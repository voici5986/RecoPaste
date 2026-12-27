//! 备份相关命令：导出 `.recopastebak` 与接收壳识别。

use std::path::PathBuf;
use std::time::Instant;

use serde::Deserialize;
use tauri::AppHandle;

use crate::backup::{
    BackupContainerMode, BackupReceiveSource, BackupReceivedPayload, ExportHistoryBackupOptions,
    ExportHistoryBackupResult, ImportHistoryBackupInput, ImportHistoryBackupOptions,
    ImportHistoryBackupResult,
};
use crate::core::Result;
use crate::db::DatabaseState;

const PERFORMANCE_INFO_THRESHOLD_MS: u128 = 100;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectHistoryBackupInput {
    pub path: String,
    #[serde(default)]
    pub source: Option<BackupReceiveSourceInput>,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BackupReceiveSourceInput {
    DragDrop,
    OpenFile,
}

impl From<BackupReceiveSourceInput> for BackupReceiveSource {
    fn from(value: BackupReceiveSourceInput) -> Self {
        match value {
            BackupReceiveSourceInput::DragDrop => BackupReceiveSource::DragDrop,
            BackupReceiveSourceInput::OpenFile => BackupReceiveSource::OpenFile,
        }
    }
}

/// 导出当前历史数据为 `.recopastebak` 备份包。
#[tauri::command]
pub async fn export_history_backup(
    app: AppHandle,
    db: tauri::State<'_, DatabaseState>,
    target_path: String,
    options: ExportHistoryBackupOptions,
) -> Result<ExportHistoryBackupResult> {
    let _task = super::track_operation(&app, "backup-export")?;
    let started = Instant::now();
    let result =
        crate::backup::export_history_backup(&app, db.inner(), target_path, options).await?;
    log_backup_performance(
        "export",
        started.elapsed().as_millis(),
        format!(
            "mode={:?}, items={}, archive_bytes={}, resource_bytes={}",
            result.mode, result.item_count, result.total_bytes, result.resource_bytes,
        ),
    );
    Ok(result)
}

/// 识别备份文件并广播给偏好页；不解密、不导入。
#[tauri::command]
pub async fn inspect_history_backup(
    app: AppHandle,
    input: InspectHistoryBackupInput,
) -> Result<BackupContainerMode> {
    let _task = super::track_operation(&app, "backup-preflight")?;
    let started = Instant::now();
    let path = PathBuf::from(input.path);
    let mode = crate::backup::inspect_backup_file(&path)?;
    log_backup_performance(
        "preflight",
        started.elapsed().as_millis(),
        format!("mode={mode:?}"),
    );
    let source = input
        .source
        .map(BackupReceiveSource::from)
        .unwrap_or(BackupReceiveSource::DragDrop);

    crate::backup::emit_received_backup(&app, path, source)?;

    Ok(mode)
}

/// 取走偏好窗口重建前暂存的备份接收事件。偏好窗口空闲销毁后再触发备份打开时，
/// 事件无法 push 给尚未挂载的前端，改由前端重建后主动拉取。无暂存时返回 `null`。
#[tauri::command]
pub async fn take_pending_backup(app: AppHandle) -> Option<BackupReceivedPayload> {
    let Ok(_task) = super::track_operation(&app, "take-pending-backup") else {
        return Default::default();
    };
    crate::backup::take_pending_backup()
}

/// 导入 `.recopastebak` 备份包；合并立即写入，覆盖热替换当前数据。
#[tauri::command]
pub async fn import_history_backup(
    app: AppHandle,
    db: tauri::State<'_, DatabaseState>,
    input: ImportHistoryBackupInput,
    options: ImportHistoryBackupOptions,
) -> Result<ImportHistoryBackupResult> {
    let _task = super::track_operation(&app, "backup-import")?;
    let started = Instant::now();
    let result = crate::backup::import_history_backup(&app, &db, input, options).await?;
    crate::clipboard::request_count_cleanup(&app);
    log_backup_performance(
        "import",
        started.elapsed().as_millis(),
        format!(
            "strategy={:?}, imported_items={}, skipped_items={}, imported_resources={}",
            result.strategy, result.imported_items, result.skipped_items, result.imported_resources,
        ),
    );
    Ok(result)
}

/// Logs backup timings without recording local paths or passwords.
fn log_backup_performance(operation: &str, elapsed_ms: u128, details: String) {
    if elapsed_ms >= PERFORMANCE_INFO_THRESHOLD_MS {
        log::info!(
            target: "performance",
            "backup.{operation}_ms={elapsed_ms}, {details}"
        );
    } else {
        log::debug!(
            target: "performance",
            "backup.{operation}_ms={elapsed_ms}, {details}"
        );
    }
}
