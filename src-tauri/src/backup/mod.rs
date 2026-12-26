//! RecoPaste 历史备份包导出与接收壳识别。
//!
//! `.recopastebak` 有两种格式：明文模式是标准 ZIP；加密模式是 RecoPaste 自有容器。

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Cursor, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

use anyhow::{anyhow, Context};
use argon2::{Algorithm, Argon2, Params, Version};
use chacha20poly1305::aead::{AeadInOut, KeyInit};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use chrono::{DateTime, Utc};
use rand::TryRng;
use serde::{Deserialize, Serialize};
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};
use sqlx::{ConnectOptions, QueryBuilder, Sqlite, SqlitePool};
use tauri::{AppHandle, Emitter, Manager};
use tempfile::{NamedTempFile, TempDir};
use walkdir::WalkDir;
use zeroize::Zeroizing;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::core::events::{CLIPBOARD_UPDATED_EVENT, SETTINGS_UPDATED_EVENT};
use crate::core::logging::safe_path_basename;
use crate::core::{AppError, Result};
use crate::storage::service::reserve_maintenance;

pub const BACKUP_EXTENSION: &str = "recopastebak";
pub use crate::core::events::BACKUP_RECEIVED_EVENT;

const LEGACY_EXTENSION: &str = "ecopastebak";
// 固定容器魔数保留 EcoPaste/v1 兼容；具体版本由 header.formatVersion 标记。
const MAGIC: &[u8; 12] = b"ECOPASTEBAK1";
const ZIP_MAGIC: &[u8; 2] = b"PK";
const HEADER_LEN_BYTES: usize = 4;
const MIN_SUPPORTED_FORMAT_VERSION: u16 = 1;
const FORMAT_VERSION: u16 = 3;
const ARGON2_MEMORY_KIB: u32 = 64 * 1024;
const ARGON2_TIME_COST: u32 = 3;
const ARGON2_PARALLELISM: u32 = 1;
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 24;
const KEY_LEN: usize = 32;
const SETTINGS_FILENAME: &str = "settings.json";
const OVERWRITE_RECOVERY_FILENAME: &str = "backup-overwrite-recovery.json";
const DB_FILENAME: &str = "clipboard.db";
const DB_ARCHIVE_DIR: &str = "db";
const RESOURCES_ARCHIVE_DIR: &str = "resources";
const CONFIG_ARCHIVE_DIR: &str = "config";
const MANIFEST_FILENAME: &str = "manifest.json";

/// Import limits are local safety policy and are deliberately not part of the v1 backup format.
/// Keep them generous enough for real history archives while bounding allocation and extraction.
const MAX_BACKUP_CONTAINER_BYTES: u64 = 512 * 1024 * 1024;
const MAX_ZIP_ENTRIES: usize = 100_000;
const MAX_ZIP_ENTRY_BYTES: u64 = 512 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_ZIP_COMPRESSION_RATIO: u64 = 1_000;
const MAX_JSON_BYTES: u64 = 4 * 1024 * 1024;

/// 解压策略独立于容器版本，测试使用小配额覆盖同一条实际解压路径。
#[derive(Clone, Copy)]
struct ZipLimits {
    entries: usize,
    entry_bytes: u64,
    total_bytes: u64,
    compression_ratio: u64,
}

impl Default for ZipLimits {
    fn default() -> Self {
        Self {
            entries: MAX_ZIP_ENTRIES,
            entry_bytes: MAX_ZIP_ENTRY_BYTES,
            total_bytes: MAX_ZIP_TOTAL_BYTES,
            compression_ratio: MAX_ZIP_COMPRESSION_RATIO,
        }
    }
}

/// 偏好窗口被销毁时暂存的待处理备份接收事件。
///
/// `emit_received_backup` 在 preference 不存在（已空闲销毁）时无法 push 事件——重建是异步的，
/// 前端 listener 尚未挂载。改为存入此 slot，由前端重建后通过 `take_pending_backup` 主动拉取，
/// 两条路径（存活 push / 销毁 pull）互斥，避免事件丢失。
static PENDING_BACKUP: LazyLock<Mutex<Option<BackupReceivedPayload>>> =
    LazyLock::new(|| Mutex::new(None));

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportHistoryBackupOptions {
    pub mode: BackupExportMode,
    pub password: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportHistoryBackupInput {
    pub path: String,
    pub password: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportHistoryBackupOptions {
    pub strategy: BackupImportStrategy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BackupImportStrategy {
    Merge,
    Overwrite,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BackupExportMode {
    Encrypted,
    Plain,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportHistoryBackupResult {
    pub path: String,
    pub total_bytes: u64,
    pub item_count: i64,
    pub text_count: i64,
    pub image_count: i64,
    pub files_count: i64,
    pub saved_clip_count: i64,
    pub resource_bytes: u64,
    pub exported_at: DateTime<Utc>,
    pub mode: BackupExportMode,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportHistoryBackupResult {
    pub strategy: BackupImportStrategy,
    pub imported_items: u64,
    pub skipped_items: u64,
    pub imported_saved_clips: u64,
    pub skipped_saved_clips: u64,
    pub imported_resources: u64,
    pub imported_settings: bool,
    pub requires_restart: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupReceivedPayload {
    pub path: String,
    pub source: BackupReceiveSource,
    pub mode: BackupContainerMode,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum BackupReceiveSource {
    OpenFile,
    DragDrop,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BackupContainerMode {
    Encrypted,
    Plain,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContainerHeader {
    format_version: u16,
    mode: BackupContainerMode,
    kdf: Option<KdfHeader>,
    cipher: Option<CipherHeader>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KdfHeader {
    algorithm: String,
    memory_kib: u32,
    time_cost: u32,
    parallelism: u32,
    salt: Vec<u8>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CipherHeader {
    algorithm: String,
    nonce: Vec<u8>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BackupManifest {
    format_version: u16,
    app_name: String,
    app_version: String,
    exported_at: DateTime<Utc>,
    platform: String,
    encryption: ManifestEncryption,
    item_count: i64,
    text_count: i64,
    image_count: i64,
    files_count: i64,
    saved_clip_count: i64,
    resource_bytes: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
enum ManifestEncryption {
    None,
    Password,
}

#[derive(Debug, Clone, Copy)]
struct BackupCounts {
    item_count: i64,
    text_count: i64,
    image_count: i64,
    files_count: i64,
    saved_clip_count: i64,
}

#[derive(Debug, Clone)]
struct BackupSourcePaths {
    db_path: PathBuf,
    resources_dir: PathBuf,
    settings_path: PathBuf,
    excluded_sensitive_image_files: HashSet<String>,
}

/// Runs backup file work on the supervised blocking pool and propagates shutdown or join failures.
async fn run_backup_blocking<T, F>(
    supervisor: &crate::core::supervisor::AppSupervisor,
    name: &'static str,
    operation: F,
) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T> + Send + 'static,
{
    let result = supervisor
        .run_blocking(name, operation)
        .await
        .map_err(|error| AppError::Other(anyhow!("{name} task join failed: {error}")))?;

    result.ok_or_else(|| AppError::Other(anyhow!("application is shutting down")))?
}

/// 导出当前环境历史数据库、资源文件和设置为 `.recopastebak` 备份包。
pub async fn export_history_backup(
    app: &AppHandle,
    db: &crate::db::DatabaseState,
    target_path: String,
    options: ExportHistoryBackupOptions,
) -> Result<ExportHistoryBackupResult> {
    let target = normalize_backup_path(PathBuf::from(target_path))?;
    let password = validate_password_options(&options)?;
    let exported_at = Utc::now();
    let include_sensitive = options.mode == BackupExportMode::Encrypted;
    let Some(mut ingest_guard) = reserve_maintenance(app).await else {
        return Err(anyhow!("application is shutting down").into());
    };
    let mut source_paths = backup_source_paths(app)?;
    let pool = db.pool().await;

    // VACUUM INTO reads a consistent snapshot, including committed WAL pages.
    let database_snapshot = tempfile::tempdir().context("failed to create backup snapshot")?;
    let snapshot = database_snapshot.path().join(DB_FILENAME);
    let snapshot_path = snapshot
        .to_str()
        .ok_or_else(|| anyhow!("backup snapshot path is not valid utf-8"))?;
    sqlx::query("VACUUM INTO ?")
        .bind(snapshot_path)
        .execute(&pool)
        .await
        .context("failed to create consistent backup database snapshot")?;
    clear_snapshot_import_intents(&snapshot).await?;
    if !include_sensitive {
        source_paths.excluded_sensitive_image_files = load_sensitive_image_names(&snapshot).await?;
        filter_sensitive_items_from_database(&snapshot).await?;
    }
    let image_names = load_exportable_image_names(&snapshot).await?;
    let included_image_files = image_names.iter().cloned().collect::<HashSet<_>>();
    let resource_snapshot = database_snapshot.path().join(RESOURCES_ARCHIVE_DIR);
    ingest_guard.pause_and_drain().await;
    let snapshot_pool = open_backup_db(&snapshot).await?;
    let counts = load_counts(&snapshot_pool, include_sensitive).await?;
    snapshot_pool.close().await;
    ingest_guard.pause_and_drain().await;

    let app_handle = app.clone();
    let language = crate::i18n::current_language(app);
    let mode = options.mode;
    let result_path = target.to_string_lossy().into_owned();
    let (resource_bytes, total_bytes) = run_backup_blocking(
        &app.state::<crate::core::supervisor::AppSupervisor>()
            .inner()
            .clone(),
        "backup-export-files",
        move || {
            let mut ingest_guard = ingest_guard;
            let resource_bytes = copy_resources_for_export(
                &source_paths.resources_dir,
                &resource_snapshot,
                &included_image_files,
                &source_paths.excluded_sensitive_image_files,
                &target,
            )?;
            ingest_guard.resume_ingest();
            validate_snapshot_image_resources(&resource_snapshot, &image_names, language)?;
            source_paths.resources_dir = resource_snapshot;
            source_paths.excluded_sensitive_image_files.clear();
            if source_paths.settings_path.exists() {
                let settings_snapshot = database_snapshot.path().join(SETTINGS_FILENAME);
                copy_file_to(&source_paths.settings_path, &settings_snapshot)?;
                source_paths.settings_path = settings_snapshot;
            }

            let manifest = build_manifest(&app_handle, exported_at, mode, counts, resource_bytes)?;
            source_paths.db_path = snapshot;
            let payload_file =
                NamedTempFile::new().context("failed to create temporary backup payload")?;
            write_payload_zip(&source_paths, payload_file.path(), &manifest, &target)?;
            let total_bytes = write_container(&target, payload_file.path(), mode, password)?;

            Ok((resource_bytes, total_bytes))
        },
    )
    .await?;

    Ok(ExportHistoryBackupResult {
        path: result_path,
        total_bytes,
        item_count: counts.item_count,
        text_count: counts.text_count,
        image_count: counts.image_count,
        files_count: counts.files_count,
        saved_clip_count: counts.saved_clip_count,
        resource_bytes,
        exported_at,
        mode: options.mode,
    })
}

/// 从 `.recopastebak` 导入历史和设置；合并写入当前库，覆盖热替换当前数据。
pub async fn import_history_backup(
    app: &AppHandle,
    db: &crate::db::DatabaseState,
    input: ImportHistoryBackupInput,
    options: ImportHistoryBackupOptions,
) -> Result<ImportHistoryBackupResult> {
    validate_import_options(&input, &options)?;

    let path = PathBuf::from(input.path);
    ensure_backup_extension(&path)?;
    let password = input.password.map(Zeroizing::new);
    let supervisor = app
        .state::<crate::core::supervisor::AppSupervisor>()
        .inner()
        .clone();
    let language = crate::i18n::current_language(app);
    let (temp, legacy_import) =
        run_backup_blocking(&supervisor, "backup-import-prepare", move || {
            let payload =
                read_backup_payload(&path, password.as_ref().map(|value| value.as_str()))?;
            let temp = extract_payload_zip(&payload)?;
            validate_extracted_payload(temp.path())?;
            let manifest = read_json_file(&temp.path().join(MANIFEST_FILENAME))?;
            validate_manifest_format_version(&manifest)?;
            let legacy_import = manifest.get("appName").and_then(serde_json::Value::as_str)
                == Some("EcoPaste")
                || path
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case(LEGACY_EXTENSION));
            discard_thumbnail_cache(&temp.path().join(RESOURCES_ARCHIVE_DIR))?;

            Ok((temp, legacy_import))
        })
        .await?;

    let image_names =
        load_exportable_image_names(&temp.path().join(DB_ARCHIVE_DIR).join(DB_FILENAME)).await?;
    let (temp, image_names) =
        run_backup_blocking(&supervisor, "backup-import-validate", move || {
            validate_snapshot_image_resources(
                &temp.path().join(RESOURCES_ARCHIVE_DIR),
                &image_names,
                language,
            )?;
            Ok((temp, image_names))
        })
        .await?;

    match options.strategy {
        BackupImportStrategy::Merge => merge_import(app, db, temp.path(), legacy_import).await,
        BackupImportStrategy::Overwrite => {
            overwrite_import(app, db, temp.path(), legacy_import, &image_names).await
        }
    }
}

/// 识别 `.recopastebak` 文件头并返回容器模式；不解密、不导入。
pub fn inspect_backup_file(path: &Path) -> Result<BackupContainerMode> {
    ensure_backup_extension(path)?;

    let mut file = File::open(path)
        .with_context(|| format!("failed to open backup {}", safe_path_basename(path)))?;
    inspect_backup_reader(&mut file)
}

/// 将系统打开文件或拖入文件统一转成偏好页接收事件。
///
/// preference 已改为空闲可销毁窗口：若窗口仍存活，照常 show + push 事件；
/// 若已销毁，先把 payload 存入 [`PENDING_BACKUP`]，再 show 触发重建——
/// 前端重建后经 `take_pending_backup` 主动拉取，规避「重建异步、push 丢失」竞态。
pub fn emit_received_backup(
    app: &AppHandle,
    path: PathBuf,
    source: BackupReceiveSource,
) -> Result<()> {
    let mode = inspect_backup_file(&path)?;

    let payload = BackupReceivedPayload {
        path: path.to_string_lossy().into_owned(),
        source,
        mode,
    };

    let exists = app
        .get_webview_window(crate::window::PREFERENCE_WINDOW_LABEL)
        .is_some();

    if !exists {
        set_pending_backup(payload.clone());
    }

    crate::window::show_window(app, crate::window::PREFERENCE_WINDOW_LABEL)?;

    if exists {
        app.emit(BACKUP_RECEIVED_EVENT, payload)
            .context("failed to emit backup received event")?;
    }

    Ok(())
}

/// 存入待处理备份接收事件，覆盖旧值（仅保留最近一次）。
fn set_pending_backup(payload: BackupReceivedPayload) {
    let mut guard = PENDING_BACKUP.lock().unwrap_or_else(|poisoned| {
        log::error!("pending backup mutex poisoned on set, recovering");
        poisoned.into_inner()
    });
    *guard = Some(payload);
}

/// 取走并清空待处理备份接收事件，供偏好窗口重建后首屏拉取。
pub fn take_pending_backup() -> Option<BackupReceivedPayload> {
    let mut guard = PENDING_BACKUP.lock().unwrap_or_else(|poisoned| {
        log::error!("pending backup mutex poisoned on take, recovering");
        poisoned.into_inner()
    });
    guard.take()
}

/// 从进程参数中查找 `.recopastebak` 路径，供 Windows 文件关联和第二实例回调使用。
pub fn backup_path_from_args(args: &[String]) -> Option<PathBuf> {
    args.iter()
        .map(PathBuf::from)
        .find(|path| is_backup_path(path))
}

/// 判断路径是否看起来是 RecoPaste 备份包。
pub fn is_backup_path(path: &Path) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .is_some_and(|ext| {
            ext.eq_ignore_ascii_case(BACKUP_EXTENSION) || ext.eq_ignore_ascii_case(LEGACY_EXTENSION)
        })
}

fn validate_password_options(
    options: &ExportHistoryBackupOptions,
) -> Result<Option<Zeroizing<String>>> {
    match options.mode {
        BackupExportMode::Encrypted => {
            let Some(password) = options.password.as_ref() else {
                return app_error("请输入备份密码");
            };
            if password.chars().count() < 8 {
                return app_error("备份密码至少需要 8 个字符");
            }

            Ok(Some(Zeroizing::new(password.clone())))
        }
        BackupExportMode::Plain => {
            if options
                .password
                .as_deref()
                .is_some_and(|value| !value.is_empty())
            {
                return app_error("明文备份不应包含密码");
            }

            Ok(None)
        }
    }
}

fn validate_import_options(
    input: &ImportHistoryBackupInput,
    _options: &ImportHistoryBackupOptions,
) -> Result<()> {
    let path = PathBuf::from(input.path.as_str());
    match inspect_backup_file(&path)? {
        BackupContainerMode::Encrypted => {
            if input.password.as_deref().is_none_or(str::is_empty) {
                return app_error("请输入备份密码");
            }
        }
        BackupContainerMode::Plain => {
            if input
                .password
                .as_deref()
                .is_some_and(|value| !value.is_empty())
            {
                return app_error("明文备份不应包含密码");
            }
        }
    }

    Ok(())
}

fn normalize_backup_path(path: PathBuf) -> Result<PathBuf> {
    if path.as_os_str().is_empty() {
        return app_error("请选择备份保存位置");
    }

    match path.extension().and_then(|value| value.to_str()) {
        Some(ext) if ext.eq_ignore_ascii_case(BACKUP_EXTENSION) => Ok(path),
        Some(_) => app_error(format!("备份文件后缀必须是 .{BACKUP_EXTENSION}")),
        None => Ok(path.with_extension(BACKUP_EXTENSION)),
    }
}

fn ensure_backup_extension(path: &Path) -> Result<()> {
    if is_backup_path(path) {
        return Ok(());
    }

    app_error(format!(
        "请选择 .{BACKUP_EXTENSION} 或 .{LEGACY_EXTENSION} 备份文件"
    ))
}

async fn checkpoint_database(pool: &SqlitePool) -> Result<()> {
    sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
        .execute(pool)
        .await
        .context("failed to checkpoint backup database")?;

    Ok(())
}

async fn load_counts(pool: &SqlitePool, include_sensitive: bool) -> Result<BackupCounts> {
    let item_count = count_items(pool, None, include_sensitive).await?;
    let text_count = count_items(pool, Some("text"), include_sensitive).await?;
    let image_count = count_items(pool, Some("image"), include_sensitive).await?;
    let files_count = count_items(pool, Some("files"), include_sensitive).await?;
    let saved_clip_count = count_saved_clips(pool, include_sensitive).await?;

    Ok(BackupCounts {
        item_count,
        text_count,
        image_count,
        files_count,
        saved_clip_count,
    })
}

async fn count_saved_clips(pool: &SqlitePool, include_sensitive: bool) -> Result<i64> {
    if !has_saved_clips_table(pool).await? {
        return Ok(0);
    }

    sqlx::query_scalar("SELECT COUNT(*) FROM saved_clips WHERE ? OR is_sensitive = 0")
        .bind(include_sensitive)
        .fetch_one(pool)
        .await
        .context("failed to count saved clips in backup")
        .map_err(Into::into)
}

async fn has_saved_clips_table(pool: &SqlitePool) -> Result<bool> {
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'saved_clips')",
    )
    .fetch_one(pool)
    .await
    .context("failed to inspect saved clip table in backup")
    .map_err(Into::into)
}

async fn count_items(
    pool: &SqlitePool,
    kind: Option<&str>,
    include_sensitive: bool,
) -> Result<i64> {
    let mut query: QueryBuilder<Sqlite> =
        QueryBuilder::new("SELECT COUNT(*) FROM clipboard_items WHERE (");
    query
        .push_bind(include_sensitive)
        .push(" OR is_sensitive = 0)");
    if let Some(kind) = kind {
        query.push(" AND kind = ");
        query.push_bind(kind);
    }
    let count = query
        .build_query_scalar::<i64>()
        .fetch_one(pool)
        .await
        .context("failed to count backup items")?;

    Ok(count)
}

/// Recovery belongs to the originating installation. Only modify private copies,
/// including legacy backups which predate the recovery table.
async fn clear_snapshot_import_intents(path: &Path) -> anyhow::Result<()> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .journal_mode(SqliteJournalMode::Delete)
        .disable_statement_logging();
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await?;
    let has_intents: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'backup_import_intents')",
    )
    .fetch_one(&pool)
    .await?;
    if has_intents {
        sqlx::query("PRAGMA secure_delete = ON")
            .execute(&pool)
            .await?;
        sqlx::query("DELETE FROM backup_import_intents")
            .execute(&pool)
            .await?;
    }
    pool.close().await;
    Ok(())
}

/// Removes sensitive rows from an isolated SQLite snapshot used by plain backup export.
async fn filter_sensitive_items_from_database(path: &Path) -> Result<()> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .journal_mode(SqliteJournalMode::Delete)
        .foreign_keys(true)
        .disable_statement_logging();
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .context("failed to open staged backup database")?;
    sqlx::query("PRAGMA secure_delete = ON")
        .execute(&pool)
        .await
        .context("failed to enable secure deletion in backup snapshot")?;
    sqlx::query("DELETE FROM clipboard_items WHERE is_sensitive = 1")
        .execute(&pool)
        .await
        .context("failed to filter sensitive history from plain backup")?;
    if has_saved_clips_table(&pool).await? {
        sqlx::query("DELETE FROM saved_clips WHERE is_sensitive = 1")
            .execute(&pool)
            .await
            .context("failed to filter sensitive saved clips from plain backup")?;
    }
    // FTS5 delete markers hide matches but leave trigrams in live index segments.
    sqlx::query("INSERT INTO clipboard_items_fts(clipboard_items_fts) VALUES ('rebuild')")
        .execute(&pool)
        .await
        .context("failed to rebuild filtered backup search index")?;
    sqlx::query("VACUUM")
        .execute(&pool)
        .await
        .context("failed to compact filtered backup database")?;
    pool.close().await;

    Ok(())
}

/// Loads image filenames whose rows must be omitted from a plain backup.
async fn load_sensitive_image_names(path: &Path) -> Result<HashSet<String>> {
    let pool = open_backup_db(path).await?;
    let names = sqlx::query_scalar::<_, String>(
        "SELECT content FROM clipboard_items WHERE kind = 'image' AND is_sensitive = 1",
    )
    .fetch_all(&pool)
    .await
    .context("failed to load sensitive image names from backup snapshot")?
    .into_iter()
    .collect();
    pool.close().await;

    Ok(names)
}

async fn load_exportable_image_names(path: &Path) -> Result<Vec<String>> {
    let pool = open_backup_db(path).await?;
    let names =
        sqlx::query_scalar::<_, String>("SELECT content FROM clipboard_items WHERE kind = 'image'")
            .fetch_all(&pool)
            .await
            .context("failed to load image names from backup snapshot")?;
    pool.close().await;

    Ok(names)
}

fn copy_resources_for_export(
    source: &Path,
    destination: &Path,
    included_image_files: &HashSet<String>,
    excluded_sensitive_images: &HashSet<String>,
    target_path: &Path,
) -> Result<u64> {
    if !source.exists() {
        return Ok(0);
    }

    let mut total_bytes = 0_u64;
    for entry in WalkDir::new(source).into_iter() {
        let entry = entry.context("failed to walk backup resource directory")?;
        let path = entry.path();
        if entry.file_type().is_symlink() {
            return app_error("备份源目录包含不支持的符号链接");
        }

        let relative = path.strip_prefix(source).with_context(|| {
            format!(
                "failed to resolve backup resource path {}",
                safe_path_basename(path)
            )
        })?;
        if relative.as_os_str().is_empty() {
            continue;
        }
        if is_thumbnail_image_resource(relative) {
            continue;
        }

        let target = destination.join(relative);
        if entry.file_type().is_dir() {
            fs::create_dir_all(&target).with_context(|| {
                format!(
                    "failed to create backup resource directory {}",
                    safe_path_basename(&target)
                )
            })?;
            continue;
        }
        if !entry.file_type().is_file() {
            return app_error("备份源目录包含不支持的文件类型");
        }

        if relative.starts_with(Path::new("clipboard-images").join("origin"))
            && !is_referenced_origin_image_resource(relative, included_image_files)
        {
            continue;
        }

        let file_name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default();
        if should_skip_backup_path(path, file_name, target_path) {
            continue;
        }
        if let Some(image_file_name) = clipboard_image_resource_file_name(relative) {
            if !included_image_files.contains(image_file_name)
                || excluded_sensitive_images.contains(image_file_name)
            {
                continue;
            }
        }
        if is_sensitive_image_resource(relative, excluded_sensitive_images) {
            continue;
        }

        let size = entry
            .metadata()
            .with_context(|| {
                format!(
                    "failed to inspect backup resource {}",
                    safe_path_basename(path)
                )
            })?
            .len();
        total_bytes = total_bytes
            .checked_add(size)
            .ok_or_else(|| anyhow!("backup resource size overflow"))?;
        if total_bytes > MAX_ZIP_TOTAL_BYTES {
            return app_error("备份资源超过允许的总大小限制");
        }
        copy_file_to(path, &target)?;
    }

    Ok(total_bytes)
}

/// 校验数据库引用的原图存在，并验证路径、内容哈希和 PNG 图像数据。
fn validate_snapshot_image_resources(
    resources: &Path,
    image_names: &[String],
    language: crate::settings::Language,
) -> Result<()> {
    use crate::i18n::commands::{label, Key};

    for file_name in image_names {
        if !is_valid_image_file_name(file_name) {
            return app_error(label(language, Key::BackupInvalidImageFileName));
        }
        let origin = resources
            .join("clipboard-images")
            .join("origin")
            .join(&file_name[..2])
            .join(file_name);
        validate_image_resource_file(&origin, file_name, language)?;
    }

    Ok(())
}

/// 校验原图为普通文件、文件哈希与规范文件名一致，且 PNG 数据可逐行解码。
fn validate_image_resource_file(
    path: &Path,
    file_name: &str,
    language: crate::settings::Language,
) -> Result<Vec<u8>> {
    use crate::i18n::commands::{label, Key};

    let unavailable = || {
        AppError::Other(anyhow!(
            "{} ({file_name})",
            label(language, Key::BackupImageUnavailable)
        ))
    };
    if !fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_file()) {
        return Err(unavailable());
    }

    let bytes = fs::read(path).map_err(|_| unavailable())?;
    let expected_name = format!("{}.png", blake3::hash(&bytes).to_hex());
    if file_name != expected_name || !png_is_decodable_within_limits(&bytes) {
        return Err(unavailable());
    }

    Ok(bytes)
}

/// Validates a PNG without allocating its complete decoded image in memory.
fn png_is_decodable_within_limits(bytes: &[u8]) -> bool {
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::EXPAND);
    decoder.set_limits(png::Limits {
        bytes: crate::clipboard::MAX_IMAGE_ALLOC,
    });
    let Ok(mut reader) = decoder.read_info() else {
        return false;
    };

    let width = reader.info().width;
    let height = reader.info().height;
    if !crate::clipboard::image_dimensions_within_decode_limits(width, height) {
        return false;
    }
    let Some(decoded_bytes) = reader.output_buffer_size() else {
        return false;
    };
    if decoded_bytes as u64 > crate::clipboard::MAX_IMAGE_DECODED_BYTES {
        return false;
    }
    let Some(row_bytes) = reader.output_line_size(width) else {
        return false;
    };
    if row_bytes > crate::clipboard::MAX_IMAGE_ALLOC {
        return false;
    }

    loop {
        match reader.next_row() {
            Ok(Some(_)) => {}
            Ok(None) => break,
            Err(_) => return false,
        }
    }

    reader.finish().is_ok()
}

fn is_valid_image_file_name(file_name: &str) -> bool {
    crate::clipboard::ImageStore::validate_file_name(file_name).is_ok()
}

/// Matches stored originals and thumbnails for sensitive image rows.
fn is_sensitive_image_resource(relative: &Path, excluded_files: &HashSet<String>) -> bool {
    clipboard_image_resource_file_name(relative)
        .is_some_and(|file_name| excluded_files.contains(file_name))
}

fn clipboard_image_resource_file_name(relative: &Path) -> Option<&str> {
    let components = relative
        .components()
        .filter_map(|component| match component {
            std::path::Component::Normal(value) => Some(value),
            _ => None,
        })
        .collect::<Vec<_>>();
    if components.len() != 4
        || components[0] != "clipboard-images"
        || (components[1] != "origin" && components[1] != "thumbnails")
    {
        return None;
    }

    components[3].to_str()
}

/// Returns whether an origin image is referenced by the database and stored in its hash shard.
fn is_referenced_origin_image_resource(
    relative: &Path,
    included_image_files: &HashSet<String>,
) -> bool {
    let components = relative
        .components()
        .filter_map(|component| match component {
            std::path::Component::Normal(value) => Some(value),
            _ => None,
        })
        .collect::<Vec<_>>();
    if components.len() != 4 || components[0] != "clipboard-images" || components[1] != "origin" {
        return false;
    }

    let Some(file_name) = components[3].to_str() else {
        return false;
    };
    is_valid_image_file_name(file_name)
        && components[2] == &file_name[..2]
        && included_image_files.contains(file_name)
}

/// Thumbnails are disposable cache files and are rebuilt from validated originals on demand.
fn is_thumbnail_image_resource(relative: &Path) -> bool {
    relative.starts_with(Path::new("clipboard-images").join("thumbnails"))
}

/// Remove untrusted derived images before merge or overwrite can install their resource tree.
fn discard_thumbnail_cache(resources: &Path) -> Result<()> {
    let thumbnails = resources.join("clipboard-images").join("thumbnails");
    if path_exists(&thumbnails)? {
        remove_any_path(&thumbnails)?;
    }

    Ok(())
}

fn build_manifest(
    app: &AppHandle,
    exported_at: DateTime<Utc>,
    mode: BackupExportMode,
    counts: BackupCounts,
    resource_bytes: u64,
) -> Result<BackupManifest> {
    Ok(BackupManifest {
        format_version: FORMAT_VERSION,
        app_name: app.package_info().name.to_string(),
        app_version: app.package_info().version.to_string(),
        exported_at,
        platform: current_platform().to_owned(),
        encryption: match mode {
            BackupExportMode::Encrypted => ManifestEncryption::Password,
            BackupExportMode::Plain => ManifestEncryption::None,
        },
        item_count: counts.item_count,
        text_count: counts.text_count,
        image_count: counts.image_count,
        files_count: counts.files_count,
        saved_clip_count: counts.saved_clip_count,
        resource_bytes,
    })
}

fn current_platform() -> &'static str {
    "windows"
}

/// 汇总备份允许写入包内的源路径，避免把日志、缓存、临时文件等环境杂项带进迁移包。
fn backup_source_paths(app: &AppHandle) -> Result<BackupSourcePaths> {
    Ok(BackupSourcePaths {
        db_path: crate::db::db_path(app)?,
        resources_dir: crate::core::paths::resources_dir(app)?,
        settings_path: crate::core::paths::config_dir(app)?.join(SETTINGS_FILENAME),
        excluded_sensitive_image_files: HashSet::new(),
    })
}

fn write_payload_zip(
    source_paths: &BackupSourcePaths,
    path: &Path,
    manifest: &BackupManifest,
    target_path: &Path,
) -> Result<()> {
    let manifest_bytes =
        serde_json::to_vec_pretty(manifest).context("failed to serialize backup manifest")?;
    validate_export_payload_limits(
        source_paths,
        manifest_bytes.len() as u64,
        target_path,
        ZipLimits::default(),
    )?;

    let file = File::create(path)
        .with_context(|| format!("failed to create payload {}", safe_path_basename(path)))?;
    let mut zip = ZipWriter::new(BufWriter::new(file));
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    zip.start_file("manifest.json", options)
        .context("failed to write backup manifest entry")?;
    zip.write_all(&manifest_bytes)
        .context("failed to write backup manifest")?;

    add_optional_file(
        &mut zip,
        &source_paths.db_path,
        &archive_path(DB_ARCHIVE_DIR, Path::new("clipboard.db"))?,
        options,
        target_path,
    )?;
    add_dir_contents(
        &mut zip,
        &source_paths.resources_dir,
        RESOURCES_ARCHIVE_DIR,
        options,
        target_path,
        &source_paths.excluded_sensitive_image_files,
    )?;
    add_optional_file(
        &mut zip,
        &source_paths.settings_path,
        &archive_path(CONFIG_ARCHIVE_DIR, Path::new(SETTINGS_FILENAME))?,
        options,
        target_path,
    )?;

    zip.finish()
        .context("failed to finish backup payload archive")?
        .flush()
        .context("failed to flush backup payload archive")?;

    validate_export_compression(
        File::open(path).context("failed to reopen backup payload")?,
        ZipLimits::default(),
    )
}

/// Compressed sizes are only final once the ZIP central directory has been written.
fn validate_export_compression(reader: impl Read + Seek, limits: ZipLimits) -> Result<()> {
    let mut archive = ZipArchive::new(reader).context("failed to verify backup payload")?;
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .context("failed to verify backup entry")?;
        validate_compression_ratio(entry.size(), entry.compressed_size(), limits)?;
    }
    Ok(())
}

fn validate_compression_ratio(size: u64, compressed: u64, limits: ZipLimits) -> Result<()> {
    if size > compressed.saturating_mul(limits.compression_ratio) {
        return app_error("备份文件压缩比超过允许的限制");
    }
    Ok(())
}

/// Prevents producing an archive that the matching import limits would reject.
fn validate_export_payload_limits(
    source_paths: &BackupSourcePaths,
    manifest_bytes: u64,
    target_path: &Path,
    limits: ZipLimits,
) -> Result<()> {
    let mut entries = 0;
    let mut total_bytes = 0;
    validate_json_size(manifest_bytes)?;
    add_export_entry(manifest_bytes, &mut entries, &mut total_bytes, limits)?;

    for path in [&source_paths.db_path, &source_paths.settings_path] {
        if !path.exists() || same_path(path, target_path) {
            continue;
        }
        let metadata = fs::symlink_metadata(path)
            .with_context(|| format!("failed to read metadata at {}", safe_path_basename(path)))?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return app_error("备份源路径不是普通文件");
        }
        if path == &source_paths.settings_path {
            validate_json_size(metadata.len())?;
        }
        add_export_entry(metadata.len(), &mut entries, &mut total_bytes, limits)?;
    }

    if source_paths.resources_dir.exists() {
        for entry in WalkDir::new(&source_paths.resources_dir).into_iter() {
            let entry = entry.context("failed to walk backup resource directory")?;
            if entry.file_type().is_symlink() {
                return app_error("备份源目录包含不支持的符号链接");
            }
            if !entry.file_type().is_file() {
                continue;
            }

            let path = entry.path();
            let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            let relative = path
                .strip_prefix(&source_paths.resources_dir)
                .with_context(|| {
                    format!(
                        "failed to resolve backup resource path {}",
                        safe_path_basename(path)
                    )
                })?;
            if should_skip_backup_path(path, file_name, target_path)
                || is_sensitive_image_resource(
                    relative,
                    &source_paths.excluded_sensitive_image_files,
                )
            {
                continue;
            }

            add_export_entry(
                entry
                    .metadata()
                    .with_context(|| {
                        format!(
                            "failed to inspect backup resource {}",
                            safe_path_basename(path)
                        )
                    })?
                    .len(),
                &mut entries,
                &mut total_bytes,
                limits,
            )?;
        }
    }

    Ok(())
}

fn add_export_entry(
    size: u64,
    entries: &mut usize,
    total_bytes: &mut u64,
    limits: ZipLimits,
) -> Result<()> {
    *entries = entries
        .checked_add(1)
        .ok_or_else(|| anyhow!("backup entry count overflow"))?;
    if *entries > limits.entries {
        return app_error("备份文件包含过多条目");
    }
    if size > limits.entry_bytes {
        return app_error("备份源文件中的单个条目过大");
    }
    *total_bytes = total_bytes
        .checked_add(size)
        .ok_or_else(|| anyhow!("backup resource size overflow"))?;
    if *total_bytes > limits.total_bytes {
        return app_error("备份源文件总大小超过允许的限制");
    }
    Ok(())
}

fn add_file<W: Write + Seek>(
    zip: &mut ZipWriter<W>,
    path: &Path,
    archive_name: &str,
    options: SimpleFileOptions,
) -> Result<()> {
    let metadata = fs::symlink_metadata(path)
        .with_context(|| format!("failed to read metadata at {}", safe_path_basename(path)))?;
    if metadata.file_type().is_symlink() {
        return app_error("备份源目录包含不支持的符号链接");
    }
    if !metadata.is_file() {
        return app_error("备份源路径不是文件");
    }
    zip.start_file(archive_name, options)
        .with_context(|| format!("failed to start archive file {archive_name}"))?;
    let mut file =
        File::open(path).with_context(|| format!("failed to open {}", safe_path_basename(path)))?;
    std::io::copy(&mut file, zip)
        .with_context(|| format!("failed to archive {}", safe_path_basename(path)))?;

    Ok(())
}

fn add_optional_file<W: Write + Seek>(
    zip: &mut ZipWriter<W>,
    path: &Path,
    archive_name: &str,
    options: SimpleFileOptions,
    target_path: &Path,
) -> Result<()> {
    if !path.exists() || same_path(path, target_path) {
        return Ok(());
    }

    add_file(zip, path, archive_name, options)
}

fn add_dir_contents<W: Write + Seek>(
    zip: &mut ZipWriter<W>,
    root: &Path,
    archive_root: &str,
    options: SimpleFileOptions,
    target_path: &Path,
    excluded_sensitive_image_files: &HashSet<String>,
) -> Result<()> {
    if !root.exists() {
        return Ok(());
    }

    for entry in WalkDir::new(root).into_iter() {
        let entry = entry.context("failed to walk backup resource directory")?;
        let path = entry.path();
        if entry.file_type().is_symlink() {
            return app_error("备份源目录包含不支持的符号链接");
        }
        let metadata = entry
            .metadata()
            .with_context(|| format!("failed to read metadata at {}", safe_path_basename(path)))?;
        if !metadata.is_file() {
            continue;
        }
        let Some(file_name) = path.file_name().and_then(|value| value.to_str()) else {
            continue;
        };
        if should_skip_backup_path(path, file_name, target_path) {
            continue;
        }

        let relative = path.strip_prefix(root).with_context(|| {
            format!(
                "failed to resolve backup resource path {}",
                safe_path_basename(path)
            )
        })?;
        if is_sensitive_image_resource(relative, excluded_sensitive_image_files) {
            continue;
        }
        let archive_name = archive_path(archive_root, relative)?;
        add_file(zip, path, &archive_name, options)?;
    }

    Ok(())
}

fn archive_path(prefix: &str, relative: &Path) -> Result<String> {
    let mut parts = Vec::new();
    if !prefix.is_empty() {
        parts.push(prefix.to_owned());
    }
    for part in relative.components() {
        let std::path::Component::Normal(value) = part else {
            return app_error("backup path contains unsupported component");
        };
        let value = value
            .to_str()
            .ok_or_else(|| anyhow!("backup path is not valid utf-8"))?;
        parts.push(value.to_owned());
    }

    Ok(parts.join("/"))
}

fn should_skip_backup_path(path: &Path, file_name: &str, target_path: &Path) -> bool {
    if same_path(path, target_path) {
        return true;
    }

    file_name.ends_with(".tmp")
        || file_name.ends_with(".temp")
        || file_name.starts_with(".tmp")
        || file_name == ".DS_Store"
}

fn same_path(left: &Path, right: &Path) -> bool {
    let left = fs::canonicalize(left).unwrap_or_else(|_| left.to_path_buf());
    let right = fs::canonicalize(right).unwrap_or_else(|_| right.to_path_buf());

    left == right
}

fn write_container(
    target: &Path,
    payload_path: &Path,
    mode: BackupExportMode,
    password: Option<Zeroizing<String>>,
) -> Result<u64> {
    let parent = target
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)
        .with_context(|| format!("failed to create {}", safe_path_basename(parent)))?;

    let mut temp = NamedTempFile::new_in(parent).with_context(|| {
        format!(
            "failed to create temporary file under {}",
            safe_path_basename(parent)
        )
    })?;
    match mode {
        BackupExportMode::Plain => {
            copy_file_into_writer(payload_path, &mut temp)?;
        }
        BackupExportMode::Encrypted => {
            let password = password.ok_or_else(|| anyhow!("missing backup password"))?;
            let payload_bytes = fs::metadata(payload_path)
                .with_context(|| {
                    format!(
                        "failed to read payload metadata {}",
                        safe_path_basename(payload_path)
                    )
                })?
                .len();
            if payload_bytes > MAX_BACKUP_CONTAINER_BYTES {
                return app_error("备份内容超过允许的大小限制");
            }
            let payload_len: usize = payload_bytes
                .try_into()
                .context("backup payload is too large for this platform")?;
            let mut payload = Zeroizing::new(Vec::with_capacity(payload_len + 16));
            payload.resize(payload_len, 0);
            File::open(payload_path)
                .with_context(|| {
                    format!(
                        "failed to open payload {}",
                        safe_path_basename(payload_path)
                    )
                })?
                .read_exact(&mut payload)
                .context("failed to read backup payload")?;

            let encrypted = encrypt_payload(&mut payload, &password)?;
            write_header(&mut temp, &encrypted.header)?;
            temp.write_all(&encrypted.ciphertext)
                .context("failed to write encrypted backup payload")?;
        }
    }

    let temp_bytes = temp
        .as_file()
        .metadata()
        .context("failed to inspect temporary backup file")?
        .len();
    if temp_bytes > MAX_BACKUP_CONTAINER_BYTES {
        return app_error("备份文件超过允许的大小限制");
    }

    temp.flush().context("failed to flush backup file")?;
    temp.as_file()
        .sync_all()
        .context("failed to sync backup file")?;
    temp.persist(target)
        .map_err(|err| anyhow!(err))
        .with_context(|| format!("failed to persist backup to {}", safe_path_basename(target)))?;

    let total_bytes = fs::metadata(target)
        .with_context(|| {
            format!(
                "failed to read backup metadata {}",
                safe_path_basename(target)
            )
        })?
        .len();

    Ok(total_bytes)
}

struct EncryptedPayload {
    header: ContainerHeader,
    ciphertext: Vec<u8>,
}

fn encrypt_payload(payload: &mut Vec<u8>, password: &str) -> Result<EncryptedPayload> {
    let mut salt = [0u8; SALT_LEN];
    let mut nonce = [0u8; NONCE_LEN];
    rand::rngs::SysRng
        .try_fill_bytes(&mut salt)
        .context("failed to generate backup salt")?;
    rand::rngs::SysRng
        .try_fill_bytes(&mut nonce)
        .context("failed to generate backup nonce")?;

    let mut key = Zeroizing::new([0u8; KEY_LEN]);
    let params = Params::new(
        ARGON2_MEMORY_KIB,
        ARGON2_TIME_COST,
        ARGON2_PARALLELISM,
        Some(KEY_LEN),
    )
    .context("failed to build argon2 params")?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    argon2
        .hash_password_into(password.as_bytes(), &salt, key.as_mut())
        .context("failed to derive backup key")?;

    let cipher = XChaCha20Poly1305::new_from_slice(key.as_ref())
        .context("failed to initialize backup cipher")?;
    let nonce = XNonce::from(nonce);
    cipher
        .encrypt_in_place(&nonce, b"", payload)
        .map_err(|_| anyhow!("failed to encrypt backup payload"))?;

    Ok(EncryptedPayload {
        header: ContainerHeader {
            format_version: FORMAT_VERSION,
            mode: BackupContainerMode::Encrypted,
            kdf: Some(KdfHeader {
                algorithm: "argon2id".to_owned(),
                memory_kib: ARGON2_MEMORY_KIB,
                time_cost: ARGON2_TIME_COST,
                parallelism: ARGON2_PARALLELISM,
                salt: salt.to_vec(),
            }),
            cipher: Some(CipherHeader {
                algorithm: "xchacha20poly1305".to_owned(),
                nonce: nonce.to_vec(),
            }),
        },
        ciphertext: std::mem::take(payload),
    })
}

fn write_header<W: Write>(writer: &mut W, header: &ContainerHeader) -> Result<()> {
    let header_bytes = serde_json::to_vec(header).context("failed to serialize backup header")?;
    let header_len: u32 = header_bytes
        .len()
        .try_into()
        .context("backup header is too large")?;

    writer
        .write_all(MAGIC)
        .context("failed to write backup magic")?;
    writer
        .write_all(&header_len.to_le_bytes())
        .context("failed to write backup header length")?;
    writer
        .write_all(&header_bytes)
        .context("failed to write backup header")?;

    Ok(())
}

fn read_backup_payload(path: &Path, password: Option<&str>) -> Result<Vec<u8>> {
    let size = fs::metadata(path)
        .with_context(|| {
            format!(
                "failed to read backup metadata {}",
                safe_path_basename(path)
            )
        })?
        .len();
    if size > MAX_BACKUP_CONTAINER_BYTES {
        return app_error("备份文件超过允许的大小限制");
    }

    let file = File::open(path)
        .with_context(|| format!("failed to open backup {}", safe_path_basename(path)))?;
    let mut bytes = Vec::new();
    file.take(MAX_BACKUP_CONTAINER_BYTES + 1)
        .read_to_end(&mut bytes)
        .with_context(|| format!("failed to read backup {}", safe_path_basename(path)))?;
    if bytes.len() as u64 > MAX_BACKUP_CONTAINER_BYTES {
        return app_error("备份文件超过允许的大小限制");
    }

    if bytes.starts_with(ZIP_MAGIC) {
        return Ok(bytes);
    }
    if !bytes.starts_with(MAGIC) {
        return app_error("不是有效的 RecoPaste 备份文件");
    }

    let mut cursor = Cursor::new(bytes.as_slice());
    cursor.set_position(MAGIC.len() as u64);
    let header = read_container_header_after_magic(&mut cursor)?;
    let ciphertext_start = cursor.position() as usize;
    let Some(kdf) = header.kdf else {
        return app_error("加密备份文件头无效");
    };
    let Some(cipher) = header.cipher else {
        return app_error("加密备份文件头无效");
    };
    let Some(password) = password else {
        return app_error("请输入备份密码");
    };

    let payload_len = bytes.len() - ciphertext_start;
    bytes.copy_within(ciphertext_start.., 0);
    bytes.truncate(payload_len);
    decrypt_payload(&mut bytes, password, &kdf, &cipher)?;
    Ok(bytes)
}

fn decrypt_payload(
    ciphertext: &mut Vec<u8>,
    password: &str,
    kdf: &KdfHeader,
    cipher_header: &CipherHeader,
) -> Result<()> {
    if kdf.algorithm != "argon2id" || cipher_header.algorithm != "xchacha20poly1305" {
        return app_error("暂不支持该备份加密格式");
    }
    if kdf.memory_kib != ARGON2_MEMORY_KIB
        || kdf.time_cost != ARGON2_TIME_COST
        || kdf.parallelism != ARGON2_PARALLELISM
    {
        return app_error("加密备份文件头无效");
    }
    if kdf.salt.len() != SALT_LEN || cipher_header.nonce.len() != NONCE_LEN {
        return app_error("加密备份文件头无效");
    }

    let mut key = Zeroizing::new([0u8; KEY_LEN]);
    let params = Params::new(
        kdf.memory_kib,
        kdf.time_cost,
        kdf.parallelism,
        Some(KEY_LEN),
    )
    .context("failed to build argon2 params")?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    argon2
        .hash_password_into(password.as_bytes(), &kdf.salt, key.as_mut())
        .context("failed to derive backup key")?;

    let cipher =
        XChaCha20Poly1305::new_from_slice(key.as_ref()).context("failed to initialize cipher")?;
    let mut nonce = [0u8; NONCE_LEN];
    nonce.copy_from_slice(&cipher_header.nonce);
    let nonce = XNonce::from(nonce);
    cipher
        .decrypt_in_place(&nonce, b"", ciphertext)
        .map_err(|_| AppError::Other(anyhow!("备份密码不正确或文件已损坏")))
}

fn extract_payload_zip(payload: &[u8]) -> Result<TempDir> {
    extract_payload_zip_with_limits(payload, ZipLimits::default())
}

/// 在写入临时目录前后同时检查声明配额与实际解压字节数。
fn extract_payload_zip_with_limits(payload: &[u8], limits: ZipLimits) -> Result<TempDir> {
    if payload.len() as u64 > MAX_BACKUP_CONTAINER_BYTES {
        return app_error("备份内容超过允许的大小限制");
    }

    let temp = tempfile::tempdir().context("failed to create temporary import directory")?;
    let cursor = Cursor::new(payload);
    let mut archive = ZipArchive::new(cursor).context("failed to read backup zip payload")?;
    if archive.len() > limits.entries {
        return app_error("备份文件包含过多条目");
    }

    let root = fs::canonicalize(temp.path()).with_context(|| {
        format!(
            "failed to resolve import directory {}",
            safe_path_basename(temp.path())
        )
    })?;
    let mut paths = HashSet::with_capacity(archive.len());
    let mut total_bytes = 0_u64;

    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .context("failed to read backup archive entry")?;
        if entry.is_symlink() {
            return app_error("备份文件包含不支持的符号链接");
        }

        let name = entry
            .name()
            .context("backup archive entry has an invalid name")?;
        if name.contains('\\') {
            return app_error("备份路径包含不支持的分隔符");
        }
        let relative = entry
            .enclosed_name()
            .ok_or_else(|| anyhow!("backup archive contains an unsafe path"))?;
        if !relative.is_relative()
            || relative
                .components()
                .any(|component| !matches!(component, std::path::Component::Normal(_)))
        {
            return app_error("备份路径不安全");
        }

        let normalized = relative
            .to_str()
            .ok_or_else(|| anyhow!("backup path is not valid utf-8"))?
            .replace('\\', "/");
        if !is_allowed_archive_path(&normalized, entry.is_dir()) {
            return app_error("备份文件包含未授权路径");
        }
        if !paths.insert(normalized) {
            return app_error("备份文件包含重复路径");
        }

        if entry.is_dir() {
            fs::create_dir_all(root.join(&relative))
                .with_context(|| format!("failed to create backup directory {relative:?}"))?;
            continue;
        }
        if !entry.is_file() {
            return app_error("备份文件包含不支持的条目类型");
        }

        let declared_size = entry.size();
        if declared_size > limits.entry_bytes {
            return app_error("备份文件中的单个条目过大");
        }
        validate_compression_ratio(declared_size, entry.compressed_size(), limits)?;
        total_bytes = total_bytes
            .checked_add(declared_size)
            .ok_or_else(|| anyhow!("backup archive size overflow"))?;
        if total_bytes > limits.total_bytes {
            return app_error("备份文件解压后超过允许的大小限制");
        }

        let target = root.join(&relative);
        let parent = target
            .parent()
            .ok_or_else(|| anyhow!("backup archive entry has no parent"))?;
        fs::create_dir_all(parent).with_context(|| {
            format!(
                "failed to create backup directory {}",
                safe_path_basename(parent)
            )
        })?;
        let canonical_parent = fs::canonicalize(parent).with_context(|| {
            format!(
                "failed to resolve backup directory {}",
                safe_path_basename(parent)
            )
        })?;
        if !canonical_parent.starts_with(&root) {
            return app_error("备份路径超出临时目录");
        }

        let mut output = File::create(&target).with_context(|| {
            format!(
                "failed to create extracted backup file {}",
                safe_path_basename(&target)
            )
        })?;
        let mut written = 0_u64;
        let mut buffer = [0_u8; 64 * 1024];
        loop {
            let read = entry
                .read(&mut buffer)
                .context("failed to read backup archive entry")?;
            if read == 0 {
                break;
            }
            written = written
                .checked_add(read as u64)
                .ok_or_else(|| anyhow!("backup archive entry size overflow"))?;
            if written > declared_size || written > limits.entry_bytes {
                return app_error("备份文件条目实际大小超过声明限制");
            }
            output
                .write_all(&buffer[..read])
                .context("failed to extract backup archive entry")?;
        }
        if written != declared_size {
            return app_error("备份文件条目大小与声明不一致");
        }
        output
            .sync_all()
            .context("failed to sync extracted backup file")?;
    }

    Ok(temp)
}

fn is_allowed_archive_path(path: &str, is_dir: bool) -> bool {
    if is_dir {
        return matches!(path, "db" | "config" | "resources") || path.starts_with("resources/");
    }

    matches!(
        path,
        MANIFEST_FILENAME | "db/clipboard.db" | "config/settings.json"
    ) || path.strip_prefix("resources/").is_some_and(|resource| {
        !resource.is_empty()
            && !resource
                .split('/')
                .any(|component| component.is_empty() || component == "." || component == "..")
    })
}

/// 旧版备份仅迁移内容与偏好。保留本机启动权限、快捷键和引导进度，且只修改解压副本。
fn prepare_legacy_settings(root: &Path, current: &crate::settings::Settings) -> Result<()> {
    let path = root.join(CONFIG_ARCHIVE_DIR).join(SETTINGS_FILENAME);
    let mut imported: crate::settings::Settings =
        serde_json::from_value(read_json_file(&path)?).context("invalid EcoPaste settings")?;
    imported.general.auto_start = current.general.auto_start;
    imported.general.run_as_admin = current.general.run_as_admin;
    imported.shortcuts = current.shortcuts.clone();
    imported.onboarding = current.onboarding.clone();
    imported.clipboard.sensitive = current.clipboard.sensitive;
    fs::write(
        &path,
        serde_json::to_vec_pretty(&imported).context("serialize migrated preferences")?,
    )
    .context("stage migrated preferences")?;
    Ok(())
}

fn validate_extracted_payload(root: &Path) -> Result<()> {
    if !root.join(MANIFEST_FILENAME).exists() {
        return app_error("备份文件缺少 manifest.json");
    }
    if !root.join(DB_ARCHIVE_DIR).join(DB_FILENAME).exists() {
        return app_error("备份文件缺少历史数据库");
    }
    if !root
        .join(CONFIG_ARCHIVE_DIR)
        .join(SETTINGS_FILENAME)
        .exists()
    {
        return app_error("备份文件缺少设置文件");
    }

    Ok(())
}

fn validate_manifest_format_version(manifest: &serde_json::Value) -> Result<()> {
    let Some(version) = manifest
        .get("formatVersion")
        .and_then(serde_json::Value::as_u64)
    else {
        return app_error("暂不支持该备份格式版本");
    };

    validate_supported_format_version(version)
}

fn validate_supported_format_version(version: u64) -> Result<()> {
    if version < u64::from(MIN_SUPPORTED_FORMAT_VERSION) || version > u64::from(FORMAT_VERSION) {
        return app_error("暂不支持该备份格式版本");
    }

    Ok(())
}

fn inspect_backup_reader<R: Read>(reader: &mut R) -> Result<BackupContainerMode> {
    let mut magic = [0u8; MAGIC.len()];
    let read = reader
        .read(&mut magic)
        .context("failed to read backup magic")?;
    if read >= MAGIC.len() && &magic == MAGIC {
        let header = read_container_header_after_magic(reader)?;
        return Ok(header.mode);
    }
    if read >= ZIP_MAGIC.len() && &magic[..ZIP_MAGIC.len()] == ZIP_MAGIC {
        return Ok(BackupContainerMode::Plain);
    }

    app_error("不是有效的 RecoPaste 备份文件")
}

fn read_container_header_after_magic<R: Read>(reader: &mut R) -> Result<ContainerHeader> {
    let mut len = [0u8; HEADER_LEN_BYTES];
    reader
        .read_exact(&mut len)
        .context("failed to read backup header length")?;
    let header_len = u32::from_le_bytes(len) as usize;
    if header_len == 0 || header_len > 64 * 1024 {
        return app_error("备份文件头无效");
    }

    let mut header = vec![0u8; header_len];
    reader
        .read_exact(&mut header)
        .context("failed to read backup header")?;
    let header: ContainerHeader =
        serde_json::from_slice(&header).context("failed to parse backup header")?;
    validate_supported_format_version(u64::from(header.format_version))?;

    Ok(header)
}

/// These settings are bound to native services during application startup.
fn import_requires_restart(
    before: &crate::settings::Settings,
    after: &crate::settings::Settings,
) -> bool {
    before.general != after.general
        || before.shortcuts != after.shortcuts
        || before.appearance.language != after.appearance.language
}

async fn merge_import(
    app: &AppHandle,
    db: &crate::db::DatabaseState,
    root: &Path,
    legacy_import: bool,
) -> Result<ImportHistoryBackupResult> {
    let Some(mut ingest_guard) = reserve_maintenance(app).await else {
        return Err(anyhow!("application is shutting down").into());
    };
    let pool = db.pool().await;
    let settings_store = app.state::<crate::settings::SettingsStore>();
    let _settings_guard = settings_store.lock_updates().await;
    let previous_settings = settings_store.snapshot();
    apply_pending_merge_import_settings(app, &pool).await?;
    if legacy_import {
        prepare_legacy_settings(root, &settings_store.snapshot())?;
    }
    let db_path = root.join(DB_ARCHIVE_DIR).join(DB_FILENAME);
    let backup_pool = open_backup_db(&db_path).await?;
    let image_names = load_exportable_image_names(&db_path).await?;
    let image_names = image_names.into_iter().collect::<HashSet<_>>();
    let settings_path = root.join(CONFIG_ARCHIVE_DIR).join(SETTINGS_FILENAME);
    let patch = read_json_file(&settings_path)?;
    let next_settings = settings_store.preview_update(patch)?;
    let resources = root.join(RESOURCES_ARCHIVE_DIR);
    ingest_guard.pause_and_drain().await;
    let imported_resources = copy_dir_missing(
        &resources,
        &crate::core::paths::resources_dir(app)?,
        crate::i18n::current_language(app),
        &image_names,
    )?;
    let settings_json =
        serde_json::to_string(&next_settings).context("failed to serialize imported settings")?;
    let outcome = merge_history(&pool, &backup_pool, Some(&settings_json)).await?;
    let imported_resource_count = imported_resources.commit();
    let next = match apply_pending_merge_import_settings(app, &pool).await {
        Ok(Some(next)) => next,
        Ok(None) => return Err(anyhow!("merged settings recovery record is missing").into()),
        Err(err) => {
            request_restart_after_import_recovery_failure(app, &err.to_string());
            return Err(err);
        }
    };
    ingest_guard.resume_ingest();
    emit_clipboard_imported(app);
    emit_saved_clips_updated(app);
    emit_settings_updated(app, &next);

    Ok(ImportHistoryBackupResult {
        strategy: BackupImportStrategy::Merge,
        imported_items: outcome.imported_items,
        skipped_items: outcome.skipped_items,
        imported_saved_clips: outcome.imported_saved_clips,
        skipped_saved_clips: outcome.skipped_saved_clips,
        imported_resources: imported_resource_count,
        imported_settings: true,
        requires_restart: import_requires_restart(&previous_settings, &next),
    })
}

async fn overwrite_import(
    app: &AppHandle,
    db: &crate::db::DatabaseState,
    root: &Path,
    legacy_import: bool,
    referenced_image_names: &[String],
) -> Result<ImportHistoryBackupResult> {
    let Some(mut ingest_guard) = reserve_maintenance(app).await else {
        return Err(anyhow!("application is shutting down").into());
    };
    if path_exists(&overwrite_recovery_path(app)?)? {
        return Err(
            anyhow!("a previous backup import requires recovery; restart the application").into(),
        );
    }
    let settings_store = app.state::<crate::settings::SettingsStore>();
    let _settings_guard = settings_store.lock_updates().await;
    if legacy_import {
        prepare_legacy_settings(root, &settings_store.snapshot())?;
    }

    let db_src = root.join(DB_ARCHIVE_DIR).join(DB_FILENAME);
    let backup_pool = open_backup_db(&db_src).await?;
    let imported_saved_clips = count_saved_clips(&backup_pool, true).await? as u64;
    backup_pool.close().await;
    let db_dst = crate::db::db_path(app)?;
    let staged_db = stage_file(&db_src, &db_dst)?;
    clear_snapshot_import_intents(staged_db.path()).await?;
    let resources_src = root.join(RESOURCES_ARCHIVE_DIR);
    let resources_dst = crate::core::paths::resources_dir(app)?;
    let referenced_image_names = referenced_image_names
        .iter()
        .cloned()
        .collect::<HashSet<_>>();
    let staged_resources = if resources_src.exists() {
        Some(stage_directory(
            &resources_src,
            &resources_dst,
            crate::i18n::current_language(app),
            &referenced_image_names,
        )?)
    } else {
        None
    };
    let settings_src = root.join(CONFIG_ARCHIVE_DIR).join(SETTINGS_FILENAME);
    let imported_settings = crate::settings::SettingsStore::parse_settings_file(&settings_src)?;
    let settings_dst = crate::core::paths::config_dir(app)?.join(SETTINGS_FILENAME);
    let staged_settings = stage_serialized_file(&settings_dst, &imported_settings)?;

    let mut replacements = vec![build_import_replacement_record(
        app,
        ImportTarget::Database,
        staged_db.path(),
    )?];
    if let Some(staging) = &staged_resources {
        replacements.push(build_import_replacement_record(
            app,
            ImportTarget::Resources,
            staging.path(),
        )?);
    }
    replacements.push(build_import_replacement_record(
        app,
        ImportTarget::Settings,
        staged_settings.path(),
    )?);
    let mut journal = ImportRecoveryJournal {
        version: 1,
        committed: false,
        replacements,
    };
    ingest_guard.pause_and_drain().await;
    checkpoint_database(&db.pool().await).await?;
    persist_import_recovery(app, &journal)?;

    let db_record = journal
        .replacements
        .iter()
        .find(|replacement| replacement.target == ImportTarget::Database)
        .cloned()
        .ok_or_else(|| anyhow!("database recovery record is missing"))?;
    let resource_record = journal
        .replacements
        .iter()
        .find(|replacement| replacement.target == ImportTarget::Resources)
        .cloned();
    let settings_record = journal
        .replacements
        .iter()
        .find(|replacement| replacement.target == ImportTarget::Settings)
        .cloned()
        .ok_or_else(|| anyhow!("settings recovery record is missing"))?;

    let database_replacement = Arc::new(Mutex::new(None::<PathReplacement>));
    let replacement_slot = database_replacement.clone();
    let initialization_error = Arc::new(Mutex::new(None::<String>));
    let error_slot = initialization_error.clone();
    let app_for_db = app.clone();
    if let Err(err) = db
        .close_and_replace(|| {
            let app = app_for_db;
            let db_dst = db_dst.clone();
            let db_record = db_record.clone();
            async move {
                let mut replacement = match remove_database_sidecars(&db_dst)
                    .and_then(|()| install_staged_import_path(&db_record, &db_dst))
                {
                    Ok(replacement) => replacement,
                    Err(err) => {
                        if !path_exists(&db_dst)? {
                            return Err(err);
                        }
                        *error_slot
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner()) =
                            Some(err.to_string());
                        return crate::db::init(&app).await;
                    }
                };
                match crate::db::init(&app).await {
                    Ok(pool) => {
                        *replacement_slot
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(replacement);
                        Ok(pool)
                    }
                    Err(err) => {
                        let message = err.to_string();
                        remove_database_sidecars(&db_dst)?;
                        replacement.rollback()?;
                        *error_slot
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(message);
                        crate::db::init(&app).await
                    }
                }
            }
        })
        .await
    {
        request_restart_after_import_recovery_failure(app, &err.to_string());
        return Err(err);
    }

    if let Some(message) = initialization_error
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take()
    {
        if path_exists(&db_record.backup)? {
            request_restart_after_import_recovery_failure(app, &message);
            return Err(anyhow!(message).into());
        }
        remove_overwrite_recovery_journal(app)?;
        return Err(anyhow!(message).into());
    }

    let mut database_replacement = database_replacement
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take()
        .ok_or_else(|| anyhow!("database replacement state is missing"))?;

    let mut resources_replacement = match resource_record {
        Some(record) => match install_staged_import_path(&record, &resources_dst) {
            Ok(replacement) => Some(replacement),
            Err(err) => {
                let recovery_needed = path_exists(&record.backup)?;
                if let Err(rollback_error) =
                    rollback_database_replacement(app, db, database_replacement).await
                {
                    request_restart_after_import_recovery_failure(app, &rollback_error.to_string());
                    return Err(anyhow!("{err}; rollback also failed: {rollback_error}").into());
                }
                if recovery_needed {
                    request_restart_after_import_recovery_failure(app, &err.to_string());
                    return Err(err);
                }
                remove_overwrite_recovery_journal(app)?;
                return Err(err);
            }
        },
        None => None,
    };

    let mut settings_replacement = match install_staged_import_path(&settings_record, &settings_dst)
    {
        Ok(replacement) => Some(replacement),
        Err(err) => {
            let recovery_needed = path_exists(&settings_record.backup)?;
            let mut rollback_errors = Vec::new();
            if let Some(mut replacement) = resources_replacement.take() {
                if let Err(rollback_error) = replacement.rollback() {
                    rollback_errors.push(rollback_error.to_string());
                }
            }
            if let Err(rollback_error) =
                rollback_database_replacement(app, db, database_replacement).await
            {
                rollback_errors.push(rollback_error.to_string());
            }
            if rollback_errors.is_empty() && !recovery_needed {
                remove_overwrite_recovery_journal(app)?;
                return Err(err);
            }
            if rollback_errors.is_empty() {
                request_restart_after_import_recovery_failure(app, &err.to_string());
                return Err(err);
            }
            request_restart_after_import_recovery_failure(app, &rollback_errors.join("; "));
            return Err(anyhow!(
                "{err}; rollback also failed: {}",
                rollback_errors.join("; ")
            )
            .into());
        }
    };

    journal.committed = true;
    if let Err(err) = persist_import_recovery(app, &journal) {
        let mut rollback_errors = Vec::new();
        if let Some(mut replacement) = settings_replacement.take() {
            if let Err(rollback_error) = replacement.rollback() {
                rollback_errors.push(rollback_error.to_string());
            }
        }
        if let Some(mut replacement) = resources_replacement.take() {
            if let Err(rollback_error) = replacement.rollback() {
                rollback_errors.push(rollback_error.to_string());
            }
        }
        if let Err(rollback_error) =
            rollback_database_replacement(app, db, database_replacement).await
        {
            rollback_errors.push(rollback_error.to_string());
        }
        if rollback_errors.is_empty() {
            remove_overwrite_recovery_journal(app)?;
            return Err(err);
        }
        request_restart_after_import_recovery_failure(app, &rollback_errors.join("; "));
        return Err(anyhow!(
            "{err}; rollback also failed: {}",
            rollback_errors.join("; ")
        )
        .into());
    }

    let previous_settings = settings_store.snapshot();
    let next = settings_store.replace_current(imported_settings);

    refresh_apps_registry(app).await;
    ingest_guard.resume_ingest();
    let mut cleanup_failed = false;
    if let Some(mut replacement) = resources_replacement {
        if let Err(err) = replacement.commit() {
            cleanup_failed = true;
            log::warn!(
                "failed to remove imported resource rollback: {}",
                crate::core::logging::root_cause(&err)
            );
        }
    }
    if let Err(err) = database_replacement.commit() {
        cleanup_failed = true;
        log::warn!(
            "failed to remove imported database rollback: {}",
            crate::core::logging::root_cause(&err)
        );
    }
    if let Some(mut replacement) = settings_replacement {
        if let Err(err) = replacement.commit() {
            cleanup_failed = true;
            log::warn!(
                "failed to remove imported settings rollback: {}",
                crate::core::logging::root_cause(&err)
            );
        }
    }
    if !cleanup_failed {
        let journal_path = overwrite_recovery_path(app)?;
        if let Err(err) = fs::remove_file(&journal_path) {
            log::warn!(
                "failed to remove completed import journal: {}",
                crate::core::logging::root_cause(&err)
            );
        }
    }

    emit_clipboard_imported(app);
    emit_saved_clips_updated(app);
    emit_settings_updated(app, &next);

    Ok(ImportHistoryBackupResult {
        strategy: BackupImportStrategy::Overwrite,
        imported_items: 0,
        skipped_items: 0,
        imported_saved_clips,
        skipped_saved_clips: 0,
        imported_resources: 0,
        imported_settings: true,
        requires_restart: import_requires_restart(&previous_settings, &next),
    })
}

struct MergeOutcome {
    imported_items: u64,
    skipped_items: u64,
    imported_saved_clips: u64,
    skipped_saved_clips: u64,
}

async fn open_backup_db(path: &Path) -> Result<SqlitePool> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .foreign_keys(true);

    Ok(SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .with_context(|| {
            format!(
                "failed to open backup database at {}",
                safe_path_basename(path)
            )
        })?)
}

async fn merge_history(
    current: &SqlitePool,
    backup: &SqlitePool,
    imported_settings: Option<&str>,
) -> Result<MergeOutcome> {
    let mut tx = current.begin().await.context("failed to begin import")?;
    merge_groups(&mut tx, backup).await?;
    merge_apps(&mut tx, backup).await?;
    merge_file_type_icons(&mut tx, backup).await?;
    let outcome = merge_items(&mut tx, backup).await?;
    let (imported_saved_clips, skipped_saved_clips) = merge_saved_clips(&mut tx, backup).await?;
    if let Some(settings_json) = imported_settings {
        let now = Utc::now();
        sqlx::query(
            "INSERT INTO backup_import_intents (id, settings_json, created_at, updated_at) \
             VALUES (1, ?, ?, ?) \
             ON CONFLICT(id) DO UPDATE SET settings_json = excluded.settings_json, \
             updated_at = excluded.updated_at",
        )
        .bind(settings_json)
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await
        .context("failed to stage merged settings for recovery")?;
    }
    tx.commit().await.context("failed to commit import")?;

    Ok(MergeOutcome {
        imported_items: outcome.imported_items,
        skipped_items: outcome.skipped_items,
        imported_saved_clips,
        skipped_saved_clips,
    })
}

/// Applies an imported settings intent committed with a merge transaction, then clears it.
async fn apply_pending_merge_import_settings(
    app: &AppHandle,
    pool: &SqlitePool,
) -> Result<Option<crate::settings::Settings>> {
    let settings_json = sqlx::query_scalar::<_, String>(
        "SELECT settings_json FROM backup_import_intents WHERE id = 1",
    )
    .fetch_optional(pool)
    .await
    .context("failed to read pending merge import settings")?;
    let Some(settings_json) = settings_json else {
        return Ok(None);
    };

    let next: crate::settings::Settings =
        serde_json::from_str(&settings_json).context("invalid settings in pending merge import")?;
    let store = app.state::<crate::settings::SettingsStore>();
    let next = store.persist_and_replace(next)?;
    sqlx::query("DELETE FROM backup_import_intents WHERE id = 1")
        .execute(pool)
        .await
        .context("failed to clear pending merge import settings")?;
    Ok(Some(next))
}

/// Applies any committed merge-import settings before another settings mutation can proceed.
pub async fn settle_pending_merge_import_settings(
    app: &AppHandle,
) -> Result<Option<crate::settings::Settings>> {
    let pool = app.state::<crate::db::DatabaseState>().pool().await;
    apply_pending_merge_import_settings(app, &pool).await
}

/// Completes settings persistence after a merge import was interrupted by process exit.
pub async fn recover_pending_merge_import_settings(
    app: &AppHandle,
    pool: &SqlitePool,
) -> Result<()> {
    let store = app.state::<crate::settings::SettingsStore>();
    let _settings_guard = store.lock_updates().await;
    if let Some(settings) = apply_pending_merge_import_settings(app, pool).await? {
        log::info!("recovered settings from an interrupted merge import");
        emit_settings_updated(app, &settings);
    }
    Ok(())
}

async fn merge_groups(tx: &mut sqlx::Transaction<'_, Sqlite>, backup: &SqlitePool) -> Result<()> {
    let rows = sqlx::query_as::<
        _,
        (
            String,
            String,
            String,
            bool,
            i64,
            DateTime<Utc>,
            DateTime<Utc>,
        ),
    >(
        "SELECT id, name, icon, is_hidden, sort_order, created_at, updated_at FROM clipboard_groups",
    )
    .fetch_all(backup)
    .await
    .context("failed to read backup groups")?;

    for row in rows {
        sqlx::query(
            "INSERT OR IGNORE INTO clipboard_groups \
             (id, name, icon, is_hidden, sort_order, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(row.0)
        .bind(row.1)
        .bind(row.2)
        .bind(row.3)
        .bind(row.4)
        .bind(row.5)
        .bind(row.6)
        .execute(&mut **tx)
        .await
        .context("failed to import group")?;
    }

    Ok(())
}

async fn merge_apps(tx: &mut sqlx::Transaction<'_, Sqlite>, backup: &SqlitePool) -> Result<()> {
    let rows = sqlx::query_as::<
        _,
        (
            String,
            String,
            Option<String>,
            String,
            DateTime<Utc>,
            DateTime<Utc>,
        ),
    >(
        "SELECT id, name, icon_file, platform, created_at, updated_at FROM clipboard_apps"
    )
    .fetch_all(backup)
    .await
    .context("failed to read backup apps")?;

    for row in rows {
        sqlx::query(
            "INSERT OR IGNORE INTO clipboard_apps \
             (id, name, icon_file, platform, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(row.0)
        .bind(row.1)
        .bind(row.2)
        .bind(row.3)
        .bind(row.4)
        .bind(row.5)
        .execute(&mut **tx)
        .await
        .context("failed to import app")?;
    }

    Ok(())
}

async fn merge_file_type_icons(
    tx: &mut sqlx::Transaction<'_, Sqlite>,
    backup: &SqlitePool,
) -> Result<()> {
    let rows = sqlx::query_as::<_, (String, String, String, DateTime<Utc>, DateTime<Utc>)>(
        "SELECT cache_key, platform, icon_file, created_at, updated_at FROM file_type_icons",
    )
    .fetch_all(backup)
    .await
    .context("failed to read backup file type icons")?;

    for row in rows {
        sqlx::query(
            "INSERT OR IGNORE INTO file_type_icons \
             (cache_key, platform, icon_file, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(row.0)
        .bind(row.1)
        .bind(row.2)
        .bind(row.3)
        .bind(row.4)
        .execute(&mut **tx)
        .await
        .context("failed to import file type icon")?;
    }

    Ok(())
}

async fn merge_items(
    tx: &mut sqlx::Transaction<'_, Sqlite>,
    backup: &SqlitePool,
) -> Result<MergeOutcome> {
    let rows = sqlx::query_as::<_, BackupItemRow>(
        "SELECT id, kind, sub_kind, group_id, source_app_id, content, content_hash, search_text, \
         summary, file_types, size, width, height, use_count, is_favorite, is_pinned, is_sensitive, platform, note, \
         created_at, updated_at FROM clipboard_items ORDER BY created_at ASC",
    )
    .fetch_all(backup)
    .await
    .context("failed to read backup items")?;

    let mut imported_items = 0;
    let mut skipped_items = 0;
    for row in rows {
        let result = sqlx::query(
            "INSERT INTO clipboard_items \
             (id, kind, sub_kind, group_id, source_app_id, content, content_hash, search_text, \
              summary, file_types, size, width, height, use_count, is_favorite, is_pinned, is_sensitive, platform, note, \
              created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
        )
        .bind(row.id)
        .bind(row.kind)
        .bind(row.sub_kind)
        .bind(row.group_id)
        .bind(row.source_app_id)
        .bind(row.content)
        .bind(row.content_hash)
        .bind(row.search_text)
        .bind(row.summary)
        .bind(row.file_types)
        .bind(row.size)
        .bind(row.width)
        .bind(row.height)
        .bind(row.use_count)
        .bind(row.is_favorite)
        .bind(row.is_pinned)
        .bind(row.is_sensitive)
        .bind(row.platform)
        .bind(row.note)
        .bind(row.created_at)
        .bind(row.updated_at)
        .execute(&mut **tx)
        .await
        .context("failed to import item")?;
        if result.rows_affected() == 0 {
            skipped_items += 1;
        } else {
            imported_items += 1;
        }
    }

    Ok(MergeOutcome {
        imported_items,
        skipped_items,
        imported_saved_clips: 0,
        skipped_saved_clips: 0,
    })
}

/// Merges user-authored clips from current RecoPaste backup databases.
async fn merge_saved_clips(
    tx: &mut sqlx::Transaction<'_, Sqlite>,
    backup: &SqlitePool,
) -> Result<(u64, u64)> {
    if !has_saved_clips_table(backup).await? {
        return Ok((0, 0));
    }

    let rows = sqlx::query_as::<_, crate::db::models::SavedClip>(
        "SELECT id, name, content, format, language, is_sensitive, created_at, updated_at \
         FROM saved_clips ORDER BY created_at ASC, id ASC",
    )
    .fetch_all(backup)
    .await
    .context("failed to read saved clips from backup")?;

    let mut imported = 0;
    let mut skipped = 0;
    for clip in rows {
        let result = sqlx::query(
            "INSERT INTO saved_clips \
             (id, name, content, format, language, is_sensitive, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
        )
        .bind(clip.id)
        .bind(clip.name)
        .bind(clip.content)
        .bind(clip.format)
        .bind(clip.language)
        .bind(clip.is_sensitive)
        .bind(clip.created_at)
        .bind(clip.updated_at)
        .execute(&mut **tx)
        .await
        .context("failed to import saved clip")?;

        if result.rows_affected() == 0 {
            skipped += 1;
        } else {
            imported += 1;
        }
    }

    Ok((imported, skipped))
}

#[derive(sqlx::FromRow)]
struct BackupItemRow {
    id: String,
    kind: String,
    sub_kind: Option<String>,
    group_id: Option<String>,
    source_app_id: Option<String>,
    content: String,
    content_hash: String,
    search_text: Option<String>,
    summary: Option<String>,
    file_types: Option<String>,
    size: Option<i64>,
    width: Option<i64>,
    height: Option<i64>,
    use_count: i64,
    is_favorite: bool,
    is_pinned: bool,
    is_sensitive: bool,
    platform: String,
    note: Option<String>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
}

/// Removes SQLite WAL sidecars after the active pool has been checkpointed and closed.
fn remove_database_sidecars(db_path: &Path) -> Result<()> {
    for suffix in ["-wal", "-shm"] {
        let sidecar = PathBuf::from(format!("{}{suffix}", db_path.display()));
        match fs::remove_file(&sidecar) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                return Err(anyhow::Error::new(err)
                    .context(format!("failed to remove {}", safe_path_basename(&sidecar)))
                    .into());
            }
        }
    }

    Ok(())
}

/// 覆盖导入后从新数据库重建来源应用内存缓存。
async fn refresh_apps_registry(app: &AppHandle) {
    let Some(registry) = app.try_state::<crate::clipboard::AppsRegistry>() else {
        return;
    };

    if let Err(err) = registry.load_from_db().await {
        log::warn!("refresh apps registry after backup overwrite failed: {err}");
    }
}

fn validate_json_size(size: u64) -> Result<()> {
    if size > MAX_JSON_BYTES {
        return app_error("备份 JSON 文件超过允许的大小限制");
    }
    Ok(())
}

fn read_json_file(path: &Path) -> Result<serde_json::Value> {
    let size = fs::metadata(path)
        .with_context(|| format!("failed to read {}", safe_path_basename(path)))?
        .len();
    validate_json_size(size)?;
    let content = fs::read_to_string(path)
        .with_context(|| format!("failed to read {}", safe_path_basename(path)))?;
    Ok(serde_json::from_str(&content)
        .with_context(|| format!("failed to parse {}", safe_path_basename(path)))?)
}

fn copy_file_to(src: &Path, dst: &Path) -> Result<()> {
    let parent = dst
        .parent()
        .ok_or_else(|| anyhow!("target path has no parent"))?;
    fs::create_dir_all(parent)
        .with_context(|| format!("failed to create {}", safe_path_basename(parent)))?;
    fs::copy(src, dst).with_context(|| {
        format!(
            "failed to copy {} to {}",
            safe_path_basename(src),
            safe_path_basename(dst)
        )
    })?;

    Ok(())
}

fn stage_file(src: &Path, dst: &Path) -> Result<NamedTempFile> {
    let parent = dst
        .parent()
        .ok_or_else(|| anyhow!("target path has no parent"))?;
    fs::create_dir_all(parent)
        .with_context(|| format!("failed to create {}", safe_path_basename(parent)))?;

    let mut temp = NamedTempFile::new_in(parent)
        .with_context(|| format!("failed to stage file under {}", safe_path_basename(parent)))?;
    copy_file_into_writer(src, &mut temp)?;
    temp.flush().context("failed to flush staged file")?;
    temp.as_file()
        .sync_all()
        .context("failed to sync staged file")?;

    Ok(temp)
}

fn stage_serialized_file<T: Serialize>(dst: &Path, value: &T) -> Result<NamedTempFile> {
    let parent = dst
        .parent()
        .ok_or_else(|| anyhow!("target path has no parent"))?;
    fs::create_dir_all(parent)
        .with_context(|| format!("failed to create {}", safe_path_basename(parent)))?;

    let mut temp = NamedTempFile::new_in(parent)
        .with_context(|| format!("failed to stage file under {}", safe_path_basename(parent)))?;
    serde_json::to_writer_pretty(temp.as_file_mut(), value)
        .context("failed to serialize staged settings")?;
    temp.flush().context("failed to flush staged settings")?;
    temp.as_file()
        .sync_all()
        .context("failed to sync staged settings")?;
    Ok(temp)
}

struct StagedDirectory {
    path: PathBuf,
}

impl StagedDirectory {
    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for StagedDirectory {
    fn drop(&mut self) {
        if let Err(err) = fs::remove_dir_all(&self.path) {
            if err.kind() != std::io::ErrorKind::NotFound {
                log::warn!(
                    "failed to remove staged resource directory {}: {}",
                    crate::core::logging::safe_path_basename(&self.path),
                    err
                );
            }
        }
    }
}

fn stage_directory(
    src: &Path,
    dst: &Path,
    language: crate::settings::Language,
    referenced_image_files: &HashSet<String>,
) -> Result<StagedDirectory> {
    let parent = dst
        .parent()
        .ok_or_else(|| anyhow!("target directory has no parent"))?;
    fs::create_dir_all(parent)
        .with_context(|| format!("failed to create {}", safe_path_basename(parent)))?;
    let name = dst
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("resources");
    let staging = loop {
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let staging = parent.join(format!(".{name}-i{}", &suffix[..16]));
        match fs::create_dir(&staging) {
            Ok(()) => break staging,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(anyhow::Error::new(error)
                    .context(format!("failed to create {}", safe_path_basename(&staging)))
                    .into());
            }
        }
    };
    let copied = match copy_dir_missing(src, &staging, language, referenced_image_files) {
        Ok(copied) => copied,
        Err(err) => {
            fs::remove_dir_all(&staging).ok();
            return Err(err);
        }
    };
    copied.commit();

    Ok(StagedDirectory { path: staging })
}

/// Restores or finishes an interrupted overwrite import before database and settings startup.
pub fn recover_pending_overwrite_import(app: &AppHandle) -> Result<()> {
    let journal_path = overwrite_recovery_path(app)?;
    if !journal_path.exists() {
        return Ok(());
    }

    let journal: ImportRecoveryJournal = serde_json::from_slice(
        &fs::read(&journal_path)
            .with_context(|| format!("failed to read {}", safe_path_basename(&journal_path)))?,
    )
    .context("invalid backup overwrite recovery journal")?;
    if journal.version != 1 || journal.replacements.is_empty() || journal.replacements.len() > 3 {
        return Err(anyhow!("unsupported backup overwrite recovery journal").into());
    }

    let mut seen = HashSet::new();
    for replacement in &journal.replacements {
        if !seen.insert(replacement.target) {
            return Err(anyhow!("duplicate target in backup overwrite recovery journal").into());
        }
        validate_recovery_record(app, replacement)?;
    }
    if !seen.contains(&ImportTarget::Database) || !seen.contains(&ImportTarget::Settings) {
        return Err(anyhow!("incomplete backup overwrite recovery journal").into());
    }

    if journal.committed {
        for replacement in &journal.replacements {
            recover_import_replacement(
                &import_target_path(app, replacement.target)?,
                replacement,
                true,
            )?;
        }
    } else {
        for replacement in journal.replacements.iter().rev() {
            if replacement.target == ImportTarget::Database {
                remove_database_sidecars(&import_target_path(app, replacement.target)?)?;
            }
            recover_import_replacement(
                &import_target_path(app, replacement.target)?,
                replacement,
                false,
            )?;
        }
    }

    fs::remove_file(&journal_path).with_context(|| {
        format!(
            "failed to remove recovered import journal {}",
            safe_path_basename(&journal_path)
        )
    })?;
    log::info!("recovered interrupted backup overwrite import");
    Ok(())
}

fn overwrite_recovery_path(app: &AppHandle) -> Result<PathBuf> {
    let state_dir = crate::core::paths::state_dir(app)?;
    fs::create_dir_all(&state_dir).with_context(|| {
        format!(
            "failed to create recovery directory {}",
            safe_path_basename(&state_dir)
        )
    })?;
    Ok(state_dir.join(OVERWRITE_RECOVERY_FILENAME))
}

fn remove_overwrite_recovery_journal(app: &AppHandle) -> Result<()> {
    let path = overwrite_recovery_path(app)?;
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(anyhow!(err)
            .context(format!(
                "failed to remove import recovery journal {}",
                safe_path_basename(&path)
            ))
            .into()),
    }
}

fn request_restart_after_import_recovery_failure(app: &AppHandle, reason: &str) {
    log::error!("backup import rollback failed; restarting for recovery: {reason}");
    crate::begin_app_shutdown(app, tauri::RESTART_EXIT_CODE);
}

fn import_target_path(app: &AppHandle, target: ImportTarget) -> Result<PathBuf> {
    match target {
        ImportTarget::Database => crate::db::db_path(app),
        ImportTarget::Resources => crate::core::paths::resources_dir(app),
        ImportTarget::Settings => Ok(crate::core::paths::config_dir(app)?.join(SETTINGS_FILENAME)),
    }
}

fn build_import_replacement_record(
    app: &AppHandle,
    target: ImportTarget,
    staging: &Path,
) -> Result<ImportReplacementRecord> {
    let target_path = import_target_path(app, target)?;
    let target_metadata = match fs::symlink_metadata(&target_path) {
        Ok(metadata) => Some(metadata),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(err) => {
            return Err(anyhow!(err)
                .context(format!(
                    "failed to inspect {}",
                    safe_path_basename(&target_path)
                ))
                .into());
        }
    };
    let staging_metadata = fs::symlink_metadata(staging).with_context(|| {
        format!(
            "failed to inspect import staging {}",
            safe_path_basename(staging)
        )
    })?;
    let name = target_path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("import");

    Ok(ImportReplacementRecord {
        target,
        staging: staging.to_path_buf(),
        backup: target_path.with_file_name(format!(".{name}.rollback-{}", uuid::Uuid::new_v4())),
        had_target: target_metadata.is_some(),
        is_directory: staging_metadata.is_dir(),
    })
}

fn persist_import_recovery(app: &AppHandle, journal: &ImportRecoveryJournal) -> Result<()> {
    let path = overwrite_recovery_path(app)?;
    let parent = path
        .parent()
        .ok_or_else(|| anyhow!("recovery journal has no parent directory"))?;
    let bytes =
        serde_json::to_vec(journal).context("failed to serialize import recovery journal")?;
    let mut temp = NamedTempFile::new_in(parent).with_context(|| {
        format!(
            "failed to stage recovery journal under {}",
            safe_path_basename(parent)
        )
    })?;
    temp.write_all(&bytes)
        .context("failed to write import recovery journal")?;
    temp.as_file()
        .sync_all()
        .context("failed to sync import recovery journal")?;
    temp.persist(&path)
        .map_err(|err| anyhow!(err))
        .with_context(|| {
            format!(
                "failed to persist import recovery journal {}",
                safe_path_basename(&path)
            )
        })?;
    Ok(())
}

fn validate_recovery_record(app: &AppHandle, record: &ImportReplacementRecord) -> Result<()> {
    let target = import_target_path(app, record.target)?;

    validate_recovery_record_paths(&target, record)
}

/// Ensures recovery can only replace targets and sibling staging paths owned by this import.
fn validate_recovery_record_paths(target: &Path, record: &ImportReplacementRecord) -> Result<()> {
    let parent = target
        .parent()
        .ok_or_else(|| anyhow!("import target has no parent"))?;
    let file_name = target
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("import");
    let backup_name = record.backup.file_name().and_then(|name| name.to_str());
    let staging_name = record.staging.file_name().and_then(|name| name.to_str());
    let is_staging_name_valid = if record.target == ImportTarget::Resources {
        staging_name.is_some_and(|staging| is_resource_staging_name_valid(staging, file_name))
    } else {
        staging_name.is_some_and(is_file_staging_name_valid)
    };
    let valid = record.staging.parent() == Some(parent)
        && record.backup.parent() == Some(parent)
        && is_staging_name_valid
        && backup_name.is_some_and(|backup| backup.starts_with(&format!(".{file_name}.rollback-")))
        && record.is_directory == (record.target == ImportTarget::Resources);
    if !valid {
        return Err(anyhow!("unsafe path in backup overwrite recovery journal").into());
    }
    Ok(())
}

/// Accepts the current compact suffix and the UUID suffix used by older recovery journals.
fn is_resource_staging_name_valid(staging: &str, file_name: &str) -> bool {
    let current_prefix = format!(".{file_name}-i");
    if let Some(suffix) = staging.strip_prefix(&current_prefix) {
        return suffix.len() == 16 && suffix.bytes().all(|byte| byte.is_ascii_hexdigit());
    }

    let legacy_prefix = format!(".{file_name}.importing-");
    let Some(suffix) = staging.strip_prefix(&legacy_prefix) else {
        return false;
    };

    suffix.len() == 36 && uuid::Uuid::parse_str(suffix).is_ok()
}

/// Matches the six-character alphanumeric suffix used by `NamedTempFile::new_in`.
fn is_file_staging_name_valid(staging: &str) -> bool {
    let Some(suffix) = staging.strip_prefix(".tmp") else {
        return false;
    };

    suffix.len() == 6 && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

fn path_exists(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err)
            .with_context(|| format!("failed to inspect {}", safe_path_basename(path)))
            .map_err(Into::into),
    }
}

fn remove_any_path(path: &Path) -> Result<()> {
    let metadata = fs::symlink_metadata(path).with_context(|| {
        format!(
            "failed to inspect path to remove {}",
            safe_path_basename(path)
        )
    })?;
    let result = if metadata.file_type().is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    };
    result.with_context(|| format!("failed to remove path {}", safe_path_basename(path)))?;
    Ok(())
}

fn recover_import_replacement(
    target: &Path,
    replacement: &ImportReplacementRecord,
    committed: bool,
) -> Result<()> {
    if committed {
        if path_exists(&replacement.backup)? {
            remove_any_path(&replacement.backup)?;
        }
        if path_exists(&replacement.staging)? {
            remove_any_path(&replacement.staging)?;
        }
        return Ok(());
    }

    if replacement.had_target {
        if path_exists(&replacement.backup)? {
            if path_exists(target)? {
                remove_any_path(target)?;
            }
            fs::rename(&replacement.backup, target).with_context(|| {
                format!(
                    "failed to restore interrupted import target {}",
                    safe_path_basename(target)
                )
            })?;
        }
    } else if !path_exists(&replacement.staging)? && path_exists(target)? {
        remove_any_path(target)?;
    }
    if path_exists(&replacement.staging)? {
        remove_any_path(&replacement.staging)?;
    }
    Ok(())
}

struct PathReplacement {
    target: PathBuf,
    backup: Option<PathBuf>,
    is_directory: bool,
    finished: bool,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
enum ImportTarget {
    Database,
    Resources,
    Settings,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ImportReplacementRecord {
    target: ImportTarget,
    staging: PathBuf,
    backup: PathBuf,
    had_target: bool,
    is_directory: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ImportRecoveryJournal {
    version: u16,
    committed: bool,
    replacements: Vec<ImportReplacementRecord>,
}

impl PathReplacement {
    fn rollback(&mut self) -> Result<()> {
        if self.target.exists() {
            remove_replacement_target(&self.target, self.is_directory)?;
        }
        if let Some(backup) = &self.backup {
            fs::rename(backup, &self.target).with_context(|| {
                format!(
                    "failed to restore previous path {}",
                    safe_path_basename(&self.target)
                )
            })?;
        }
        self.finished = true;
        Ok(())
    }

    fn commit(&mut self) -> Result<()> {
        let result = if let Some(backup) = &self.backup {
            remove_replacement_target(backup, self.is_directory)
        } else {
            Ok(())
        };
        self.finished = true;
        result
    }
}

impl Drop for PathReplacement {
    fn drop(&mut self) {
        if !self.finished {
            if let Err(err) = self.rollback() {
                log::error!(
                    "failed to roll back imported path {}: {}",
                    crate::core::logging::safe_path_basename(&self.target),
                    crate::core::logging::root_cause(&err)
                );
            }
        }
    }
}

#[cfg(test)]
fn install_staged_path(staging: &Path, target: &Path) -> Result<PathReplacement> {
    let file_name = target
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("import");
    let backup = target.with_file_name(format!(".{file_name}.rollback-{}", uuid::Uuid::new_v4()));
    install_staged_path_with_backup(staging, target, &backup, None)
}

fn install_staged_import_path(
    record: &ImportReplacementRecord,
    target: &Path,
) -> Result<PathReplacement> {
    install_staged_path_with_backup(
        &record.staging,
        target,
        &record.backup,
        Some(record.had_target),
    )
}

fn install_staged_path_with_backup(
    staging: &Path,
    target: &Path,
    backup: &Path,
    expected_had_target: Option<bool>,
) -> Result<PathReplacement> {
    let metadata = fs::symlink_metadata(staging).with_context(|| {
        format!(
            "failed to inspect staged path {}",
            safe_path_basename(staging)
        )
    })?;
    let is_directory = metadata.is_dir();
    let had_target = match fs::symlink_metadata(target) {
        Ok(_) => true,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
        Err(err) => {
            return Err(anyhow!(err)
                .context(format!("failed to inspect {}", safe_path_basename(target)))
                .into());
        }
    };
    if expected_had_target.is_some_and(|expected| expected != had_target) {
        return Err(anyhow!(
            "import target changed before replacement: {}",
            safe_path_basename(target)
        )
        .into());
    }
    if path_exists(backup)? {
        return Err(anyhow!(
            "import rollback path already exists: {}",
            safe_path_basename(backup)
        )
        .into());
    }
    if had_target {
        fs::rename(target, backup).with_context(|| {
            format!(
                "failed to stage existing path {}",
                safe_path_basename(target)
            )
        })?;
    }

    if let Err(err) = fs::rename(staging, target) {
        if had_target {
            if let Err(restore_error) = fs::rename(backup, target) {
                return Err(anyhow!(
                    "failed to install staged path {}: {err}; failed to restore previous path: {restore_error}",
                    safe_path_basename(target)
                )
                .into());
            }
        }
        return Err(anyhow!(err)
            .context(format!(
                "failed to install staged path {}",
                safe_path_basename(target)
            ))
            .into());
    }

    Ok(PathReplacement {
        target: target.to_path_buf(),
        backup: had_target.then_some(backup.to_path_buf()),
        is_directory,
        finished: false,
    })
}

fn remove_replacement_target(path: &Path, is_directory: bool) -> Result<()> {
    let result = if is_directory {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    };
    result.with_context(|| {
        format!(
            "failed to remove staged replacement {}",
            safe_path_basename(path)
        )
    })?;
    Ok(())
}

async fn rollback_database_replacement(
    app: &AppHandle,
    db: &crate::db::DatabaseState,
    mut replacement: PathReplacement,
) -> Result<()> {
    let app = app.clone();
    db.close_and_replace(|| async move {
        let path = crate::db::db_path(&app)?;
        remove_database_sidecars(&path)?;
        replacement.rollback()?;
        crate::db::init(&app).await
    })
    .await
}

struct ImportedResourceFiles {
    paths: Vec<PathBuf>,
    committed: bool,
}

impl ImportedResourceFiles {
    fn commit(mut self) -> u64 {
        self.committed = true;
        self.paths.len() as u64
    }
}

impl Drop for ImportedResourceFiles {
    fn drop(&mut self) {
        if self.committed {
            return;
        }

        for path in self.paths.iter().rev() {
            if let Err(err) = fs::remove_file(path) {
                if err.kind() != std::io::ErrorKind::NotFound {
                    log::warn!(
                        "failed to roll back imported resource {}: {}",
                        crate::core::logging::safe_path_basename(path),
                        err
                    );
                }
            }
        }
    }
}

fn copy_dir_missing(
    src: &Path,
    dst: &Path,
    language: crate::settings::Language,
    referenced_image_files: &HashSet<String>,
) -> Result<ImportedResourceFiles> {
    let mut copied = ImportedResourceFiles {
        paths: Vec::new(),
        committed: false,
    };
    if !src.exists() {
        return Ok(copied);
    }
    let destination_metadata = match fs::symlink_metadata(dst) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir_all(dst).with_context(|| {
                format!(
                    "failed to create resource directory {}",
                    safe_path_basename(dst)
                )
            })?;
            fs::symlink_metadata(dst).map_err(anyhow::Error::new)?
        }
        Err(error) => return Err(anyhow::Error::new(error).into()),
    };
    if destination_metadata.file_type().is_symlink() || !destination_metadata.is_dir() {
        return app_error(crate::i18n::commands::label(
            language,
            crate::i18n::commands::Key::BackupResourceRootInvalid,
        ));
    }

    for entry in WalkDir::new(src).into_iter() {
        let entry = entry.context("failed to walk backup resource directory")?;
        let path = entry.path();
        if entry.file_type().is_symlink() {
            return app_error("备份资源包含不支持的符号链接");
        }
        if !entry.file_type().is_file() {
            continue;
        }

        let relative = path.strip_prefix(src).with_context(|| {
            format!(
                "failed to resolve resource path {}",
                safe_path_basename(path)
            )
        })?;
        if relative.as_os_str().is_empty() {
            continue;
        }
        if is_thumbnail_image_resource(relative) {
            continue;
        }
        if relative.starts_with(Path::new("clipboard-images").join("origin"))
            && !is_referenced_origin_image_resource(relative, referenced_image_files)
        {
            continue;
        }
        ensure_safe_resource_target(dst, relative, true, language)?;
        let target = dst.join(relative);
        if path_exists(&target)? {
            validate_existing_image_resource(
                path,
                &target,
                relative,
                language,
                referenced_image_files,
            )?;
            continue;
        }

        let parent = target
            .parent()
            .ok_or_else(|| anyhow!("imported resource has no parent"))?;
        let mut temp = NamedTempFile::new_in(parent).with_context(|| {
            format!(
                "failed to stage imported resource under {}",
                safe_path_basename(parent)
            )
        })?;
        copy_file_into_writer(path, &mut temp)?;
        temp.flush().context("failed to flush imported resource")?;
        temp.as_file()
            .sync_all()
            .context("failed to sync imported resource")?;
        match temp.persist_noclobber(&target) {
            Ok(_) => copied.paths.push(target),
            Err(_err) if path_exists(&target)? => {
                ensure_safe_resource_target(dst, relative, false, language)?;
                validate_existing_image_resource(
                    path,
                    &target,
                    relative,
                    language,
                    referenced_image_files,
                )?;
            }
            Err(err) => {
                return Err(anyhow!(err.error)
                    .context(format!(
                        "failed to install imported resource {}",
                        safe_path_basename(&target)
                    ))
                    .into());
            }
        }
    }

    Ok(copied)
}

/// Checks every existing destination component and creates missing directories without following symlinks.
fn ensure_safe_resource_target(
    root: &Path,
    relative: &Path,
    create_directories: bool,
    language: crate::settings::Language,
) -> Result<()> {
    let components = relative.components().collect::<Vec<_>>();
    if components.is_empty()
        || components
            .iter()
            .any(|component| !matches!(component, std::path::Component::Normal(_)))
    {
        return app_error(crate::i18n::commands::label(
            language,
            crate::i18n::commands::Key::BackupResourcePathInvalid,
        ));
    }

    let mut current = root.to_path_buf();
    for (index, component) in components.iter().enumerate() {
        current.push(component.as_os_str());
        let is_leaf = index + 1 == components.len();
        let is_directory = !is_leaf;
        let metadata = match fs::symlink_metadata(&current) {
            Ok(metadata) => metadata,
            Err(error)
                if error.kind() == std::io::ErrorKind::NotFound
                    && is_directory
                    && create_directories =>
            {
                fs::create_dir(&current)
                    .or_else(|create_error| {
                        if create_error.kind() == std::io::ErrorKind::AlreadyExists {
                            Ok(())
                        } else {
                            Err(create_error)
                        }
                    })
                    .map_err(anyhow::Error::new)?;
                fs::symlink_metadata(&current).map_err(anyhow::Error::new)?
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(anyhow::Error::new(error).into()),
        };

        if metadata.file_type().is_symlink()
            || (is_directory && !metadata.is_dir())
            || (!is_directory && !metadata.is_file())
        {
            return app_error(crate::i18n::commands::label(
                language,
                crate::i18n::commands::Key::BackupResourcePathUnsupported,
            ));
        }
    }

    Ok(())
}

/// 同名原图仅在有效且字节完全相同时复用；检查也用于安装期间目标被并发创建的情况。
fn validate_existing_image_resource(
    source: &Path,
    target: &Path,
    relative: &Path,
    language: crate::settings::Language,
    referenced_image_files: &HashSet<String>,
) -> Result<()> {
    let Some(file_name) = clipboard_image_resource_file_name(relative) else {
        return Ok(());
    };
    if !is_referenced_origin_image_resource(relative, referenced_image_files) {
        return Ok(());
    }

    let target_bytes = validate_image_resource_file(target, file_name, language)?;
    let source_bytes = validate_image_resource_file(source, file_name, language)?;
    if target_bytes != source_bytes {
        use crate::i18n::commands::{label, Key};

        return app_error(format!(
            "{} ({file_name})",
            label(language, Key::BackupImageUnavailable)
        ));
    }

    Ok(())
}

fn emit_clipboard_imported(app: &AppHandle) {
    if let Err(err) = app.emit(
        CLIPBOARD_UPDATED_EVENT,
        serde_json::json!({
            "id": null,
            "deduplicated": false,
            "imported": true,
        }),
    ) {
        log::warn!("emit clipboard import update failed: {err}");
    }
}

fn emit_saved_clips_updated(app: &AppHandle) {
    if let Err(err) = app.emit(crate::core::events::SAVED_CLIPS_UPDATED_EVENT, ()) {
        log::warn!("emit saved clips updated after backup import failed: {err}");
    }
}

fn emit_settings_updated(app: &AppHandle, settings: &crate::settings::Settings) {
    crate::window::lifecycle::reconcile_idle_policy(app, &settings.clipboard.window);
    if let Err(err) = app.emit(SETTINGS_UPDATED_EVENT, settings) {
        log::warn!("emit settings import update failed: {err}");
    }
}

fn copy_file_into_writer<W: Write>(path: &Path, writer: &mut W) -> Result<()> {
    let file =
        File::open(path).with_context(|| format!("failed to open {}", safe_path_basename(path)))?;
    let mut reader = BufReader::new(file);
    std::io::copy(&mut reader, writer)
        .with_context(|| format!("failed to copy {}", safe_path_basename(path)))?;

    Ok(())
}

fn app_error<T>(message: impl Into<String>) -> Result<T> {
    Err(AppError::Other(anyhow!(message.into())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::time::Duration;
    use tempfile::tempdir;
    use zip::ZipArchive;

    #[tokio::test(flavor = "multi_thread")]
    async fn cancelled_backup_caller_keeps_worker_owned_resources_until_completion() {
        let coordinator = crate::clipboard::IngestCoordinator::default();
        let guard = coordinator.pause_for_maintenance().await.unwrap();
        let snapshot = tempdir().unwrap();
        let snapshot_path = snapshot.path().to_path_buf();
        let supervisor = crate::core::supervisor::AppSupervisor::new();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let wait_started = tokio::task::spawn_blocking(move || started_rx.recv());
        let supervisor_for_caller = supervisor.clone();
        let caller = tokio::spawn(async move {
            run_backup_blocking(&supervisor_for_caller, "backup-lifecycle-test", move || {
                let _guard = guard;
                let _snapshot = snapshot;
                started_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                Ok(())
            })
            .await
        });

        wait_started.await.unwrap().unwrap();
        caller.abort();
        assert!(caller.await.is_err());
        assert!(snapshot_path.exists());

        let coordinator_for_next = coordinator.clone();
        let mut next_maintenance =
            tokio::spawn(async move { coordinator_for_next.pause_for_maintenance().await });
        assert!(
            tokio::time::timeout(Duration::from_millis(20), &mut next_maintenance)
                .await
                .is_err()
        );

        release_tx.send(()).unwrap();
        supervisor.drain().await;
        assert!(next_maintenance.await.unwrap().is_some());
        assert!(!snapshot_path.exists());
    }

    #[test]
    fn legacy_backups_are_import_only() {
        let old = Path::new("history.ECOPASTEBAK");
        assert!(is_backup_path(old));
        assert!(normalize_backup_path(old.to_owned()).is_err());
        assert!(!is_backup_path(Path::new("history.zip")));
    }

    #[test]
    fn recovery_record_accepts_compact_resource_staging_name() {
        let dir = tempdir().unwrap();
        let record = resource_recovery_record(dir.path(), ".resources-i0123456789abcdef");

        assert!(validate_recovery_record_paths(&dir.path().join("resources"), &record).is_ok());
    }

    #[test]
    fn recovery_record_accepts_legacy_resource_staging_name() {
        let dir = tempdir().unwrap();
        let record = resource_recovery_record(
            dir.path(),
            ".resources.importing-01234567-89ab-cdef-0123-456789abcdef",
        );

        assert!(validate_recovery_record_paths(&dir.path().join("resources"), &record).is_ok());
    }

    #[test]
    fn recovery_record_accepts_named_temp_file_generated_staging_name() {
        let dir = tempdir().unwrap();
        let staging = NamedTempFile::new_in(dir.path()).unwrap();
        let record = ImportReplacementRecord {
            target: ImportTarget::Database,
            staging: staging.path().to_path_buf(),
            backup: dir.path().join(".clipboard.db.rollback-test"),
            had_target: true,
            is_directory: false,
        };

        assert!(validate_recovery_record_paths(&dir.path().join("clipboard.db"), &record).is_ok());
    }

    #[test]
    fn recovery_record_rejects_invalid_resource_staging_names() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("resources");
        for staging_name in [
            ".resources-icons",
            ".resources-i0123456789abcdeg",
            ".resources-i0123456789abcdef0",
            ".resources.importing-not-a-uuid",
        ] {
            let record = resource_recovery_record(dir.path(), staging_name);
            assert!(validate_recovery_record_paths(&target, &record).is_err());
        }
    }

    #[test]
    fn recovery_record_rejects_staging_and_backup_outside_target_parent() {
        let dir = tempdir().unwrap();
        let other = tempdir().unwrap();
        let target = dir.path().join("resources");

        let mut record = resource_recovery_record(other.path(), ".resources-i0123456789abcdef");
        record.backup = dir.path().join(".resources.rollback-test");
        assert!(validate_recovery_record_paths(&target, &record).is_err());

        let mut record = resource_recovery_record(dir.path(), ".resources-i0123456789abcdef");
        record.backup = other.path().join(".resources.rollback-test");
        assert!(validate_recovery_record_paths(&target, &record).is_err());

        let mut record = resource_recovery_record(dir.path(), ".resources-i0123456789abcdef");
        record.backup = dir.path().join("resources-backup");
        assert!(validate_recovery_record_paths(&target, &record).is_err());
    }

    #[test]
    fn recovery_record_rejects_malformed_file_staging_names() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("clipboard.db");
        for staging_name in [".tmp", ".tmpabcde", ".tmpabcdefg", ".tmpabcde!"] {
            let record = file_recovery_record(dir.path(), staging_name);
            assert!(validate_recovery_record_paths(&target, &record).is_err());
        }
    }

    /// Creates a valid-shaped resource recovery record under the given parent directory.
    fn resource_recovery_record(parent: &Path, staging_name: &str) -> ImportReplacementRecord {
        ImportReplacementRecord {
            target: ImportTarget::Resources,
            staging: parent.join(staging_name),
            backup: parent.join(".resources.rollback-test"),
            had_target: true,
            is_directory: true,
        }
    }

    /// Creates a valid-shaped file recovery record under the given parent directory.
    fn file_recovery_record(parent: &Path, staging_name: &str) -> ImportReplacementRecord {
        ImportReplacementRecord {
            target: ImportTarget::Database,
            staging: parent.join(staging_name),
            backup: parent.join(".clipboard.db.rollback-test"),
            had_target: true,
            is_directory: false,
        }
    }

    #[test]
    fn legacy_settings_preserve_local_integration() {
        let dir = tempdir().unwrap();
        let config = dir.path().join(CONFIG_ARCHIVE_DIR);
        fs::create_dir(&config).unwrap();
        let path = config.join(SETTINGS_FILENAME);
        fs::write(&path, r#"{"general":{"autoStart":true,"runAsAdmin":true},"shortcuts":{"openClipboard":"Alt+C"},"update":{"autoCheck":true},"clipboard":{"sensitive":{"collectSecrets":true,"redactSecrets":false},"feedback":{"copySound":true}}}"#).unwrap();
        let mut local = crate::settings::Settings::default();
        local.shortcuts.open_clipboard = "Ctrl+Alt+F9".into();
        local.onboarding.completed = true;
        prepare_legacy_settings(dir.path(), &local).unwrap();
        let value = read_json_file(&path).unwrap();
        assert!(value.get("update").is_none());
        let migrated: crate::settings::Settings = serde_json::from_value(value).unwrap();
        assert!(!migrated.general.auto_start && !migrated.general.run_as_admin);
        assert!(migrated.clipboard.feedback.copy_sound);
        assert_eq!(migrated.clipboard.sensitive, local.clipboard.sensitive);
        assert_eq!(migrated.shortcuts, local.shortcuts);
        assert_eq!(migrated.onboarding, local.onboarding);
    }

    #[test]
    fn backup_extension_validation_accepts_expected_suffix() {
        let path = normalize_backup_path(PathBuf::from("demo.recopastebak")).unwrap();
        assert_eq!(path, PathBuf::from("demo.recopastebak"));
    }

    #[test]
    fn backup_extension_validation_appends_missing_suffix() {
        let path = normalize_backup_path(PathBuf::from("demo")).unwrap();
        assert_eq!(path, PathBuf::from("demo.recopastebak"));
    }

    #[test]
    fn backup_extension_validation_rejects_other_suffix() {
        assert!(normalize_backup_path(PathBuf::from("demo.zip")).is_err());
    }

    #[test]
    fn encrypted_legacy_backup_decrypts_without_changing_the_source() {
        let temp = tempdir().unwrap();
        let file = temp.path().join("old.ecopastebak");
        let mut payload = b"legacy data".to_vec();
        let mut encrypted = encrypt_payload(&mut payload, "test-password").unwrap();
        encrypted.header.format_version = MIN_SUPPORTED_FORMAT_VERSION;
        let mut bytes = Vec::new();
        write_header(&mut bytes, &encrypted.header).unwrap();
        assert!(bytes.starts_with(b"ECOPASTEBAK1"));
        bytes.extend_from_slice(&encrypted.ciphertext);
        fs::write(&file, &bytes).unwrap();
        assert_eq!(
            inspect_backup_file(&file).unwrap(),
            BackupContainerMode::Encrypted
        );
        assert_eq!(
            read_backup_payload(&file, Some("test-password")).unwrap(),
            b"legacy data"
        );
        assert_eq!(fs::read(file).unwrap(), bytes);
    }

    #[test]
    fn encrypted_payload_header_round_trips() {
        let mut payload = b"hello".to_vec();
        let encrypted = encrypt_payload(&mut payload, "password-123").unwrap();
        assert_eq!(encrypted.header.format_version, FORMAT_VERSION);
        let mut bytes = Vec::new();
        write_header(&mut bytes, &encrypted.header).unwrap();
        bytes.extend_from_slice(&encrypted.ciphertext);

        let mut cursor = Cursor::new(bytes);

        assert_eq!(
            inspect_backup_reader(&mut cursor).unwrap(),
            BackupContainerMode::Encrypted
        );

        let file = NamedTempFile::new().unwrap();
        fs::write(file.path(), cursor.into_inner()).unwrap();
        assert_eq!(
            read_backup_payload(file.path(), Some("password-123")).unwrap(),
            b"hello"
        );
    }

    #[test]
    fn backup_format_versions_accept_v1_through_v3_and_reject_unsupported_versions() {
        assert_eq!(FORMAT_VERSION, 3);

        for version in MIN_SUPPORTED_FORMAT_VERSION..=FORMAT_VERSION {
            let manifest = serde_json::json!({ "formatVersion": version });
            validate_manifest_format_version(&manifest).unwrap();

            let header = ContainerHeader {
                format_version: version,
                mode: BackupContainerMode::Encrypted,
                kdf: None,
                cipher: None,
            };
            let mut bytes = Vec::new();
            write_header(&mut bytes, &header).unwrap();
            assert_eq!(
                inspect_backup_reader(&mut Cursor::new(bytes)).unwrap(),
                BackupContainerMode::Encrypted
            );
        }

        for version in [0, u64::from(FORMAT_VERSION) + 1] {
            let manifest = serde_json::json!({ "formatVersion": version });
            assert!(validate_manifest_format_version(&manifest).is_err());

            let header = ContainerHeader {
                format_version: u16::try_from(version).unwrap(),
                mode: BackupContainerMode::Encrypted,
                kdf: None,
                cipher: None,
            };
            let mut bytes = Vec::new();
            write_header(&mut bytes, &header).unwrap();
            assert!(inspect_backup_reader(&mut Cursor::new(bytes)).is_err());
        }
    }

    #[test]
    fn inspect_backup_reader_recognizes_plain_zip() {
        let mut cursor = Cursor::new(b"PK\x03\x04demo".to_vec());

        assert_eq!(
            inspect_backup_reader(&mut cursor).unwrap(),
            BackupContainerMode::Plain
        );
    }

    #[test]
    fn inspect_backup_reader_recognizes_encrypted_container() {
        let mut payload = b"hello".to_vec();
        let encrypted = encrypt_payload(&mut payload, "password-123").unwrap();
        let mut bytes = Vec::new();
        write_header(&mut bytes, &encrypted.header).unwrap();
        bytes.extend_from_slice(&encrypted.ciphertext);
        let mut cursor = Cursor::new(bytes);

        assert_eq!(
            inspect_backup_reader(&mut cursor).unwrap(),
            BackupContainerMode::Encrypted
        );
    }

    #[test]
    fn extracted_payload_rejects_unsafe_and_unlisted_paths() {
        let mut bytes = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut bytes);
            zip.start_file("../outside.txt", SimpleFileOptions::default())
                .unwrap();
            zip.write_all(b"should not escape").unwrap();
            zip.finish().unwrap();
        }

        assert!(extract_payload_zip(bytes.get_ref()).is_err());

        let mut bytes = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut bytes);
            zip.start_file("logs/app.log", SimpleFileOptions::default())
                .unwrap();
            zip.write_all(b"not part of a backup").unwrap();
            zip.finish().unwrap();
        }

        assert!(extract_payload_zip(bytes.get_ref()).is_err());
    }

    #[test]
    fn extracted_payload_rejects_duplicate_paths() {
        let mut bytes = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut bytes);
            for (name, content) in [
                ("resources//same.bin", b"first".as_slice()),
                ("resources/same.bin", b"second".as_slice()),
            ] {
                zip.start_file(name, SimpleFileOptions::default()).unwrap();
                zip.write_all(content).unwrap();
            }
            zip.finish().unwrap();
        }

        assert!(extract_payload_zip(bytes.get_ref()).is_err());
    }

    /// 构建真实 ZIP，所有配额测试均经过生产解压循环。
    fn zip_fixture(entries: &[(&str, &[u8])], compression: zip::CompressionMethod) -> Vec<u8> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        for (name, content) in entries {
            zip.start_file(
                *name,
                SimpleFileOptions::default().compression_method(compression),
            )
            .unwrap();
            zip.write_all(content).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    #[test]
    fn extracted_payload_enforces_entry_count_file_size_and_total_size() {
        let bytes = zip_fixture(
            &[("resources/a.bin", b"12345"), ("resources/b.bin", b"67890")],
            zip::CompressionMethod::Stored,
        );

        for (limits, expected) in [
            (
                ZipLimits {
                    entries: 1,
                    ..ZipLimits::default()
                },
                "过多条目",
            ),
            (
                ZipLimits {
                    entry_bytes: 4,
                    ..ZipLimits::default()
                },
                "单个条目过大",
            ),
            (
                ZipLimits {
                    total_bytes: 9,
                    ..ZipLimits::default()
                },
                "解压后超过",
            ),
        ] {
            let err = extract_payload_zip_with_limits(&bytes, limits).unwrap_err();
            assert!(err.to_string().contains(expected), "{err}");
        }

        let extracted = extract_payload_zip_with_limits(
            &bytes,
            ZipLimits {
                entries: 2,
                entry_bytes: 5,
                total_bytes: 10,
                ..ZipLimits::default()
            },
        )
        .unwrap();
        assert_eq!(
            fs::read(extracted.path().join("resources/b.bin")).unwrap(),
            b"67890"
        );
    }

    #[test]
    fn extracted_payload_rejects_excessive_compression_ratio() {
        let bytes = zip_fixture(
            &[("resources/bomb.bin", &vec![0; 1024 * 1024])],
            zip::CompressionMethod::Deflated,
        );
        let limits = ZipLimits {
            compression_ratio: 10,
            ..ZipLimits::default()
        };
        let err = validate_export_compression(Cursor::new(&bytes), limits).unwrap_err();
        assert!(err.to_string().contains("压缩比"), "{err}");
        let err = extract_payload_zip_with_limits(&bytes, limits).unwrap_err();
        assert!(err.to_string().contains("压缩比"), "{err}");
    }

    #[test]
    fn extracted_payload_rejects_symbolic_links() {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        zip.add_symlink(
            "resources/link",
            "../../outside",
            SimpleFileOptions::default(),
        )
        .unwrap();
        let bytes = zip.finish().unwrap().into_inner();

        let err = extract_payload_zip(&bytes).unwrap_err();
        assert!(err.to_string().contains("符号链接"), "{err}");
    }

    #[test]
    fn import_replacement_failure_restores_previously_installed_paths() {
        let temp = tempdir().unwrap();
        let database = temp.path().join(DB_FILENAME);
        let source_database = temp.path().join("new.db");
        let resources = temp.path().join(RESOURCES_ARCHIVE_DIR);
        let source_resources = temp.path().join("incoming-resources");
        fs::write(&database, b"old database").unwrap();
        fs::write(&source_database, b"new database").unwrap();
        fs::create_dir_all(&resources).unwrap();
        fs::write(resources.join("image.png"), b"old image").unwrap();
        fs::create_dir_all(&source_resources).unwrap();
        fs::write(source_resources.join("image.png"), b"new image").unwrap();

        let result = (|| -> Result<()> {
            let staged_database = stage_file(&source_database, &database)?;
            let _database_guard = install_staged_path(staged_database.path(), &database)?;
            let staged_resources = stage_directory(
                &source_resources,
                &resources,
                crate::settings::Language::ZhCN,
                &HashSet::new(),
            )?;
            let _resources_guard = install_staged_path(staged_resources.path(), &resources)?;
            assert_eq!(fs::read(&database).unwrap(), b"new database");
            assert_eq!(fs::read(resources.join("image.png")).unwrap(), b"new image");

            // 模拟设置文件无法读取：已经安装的数据库和资源由 guard 自动回滚。
            read_json_file(&temp.path().join("missing-settings.json"))?;
            Ok(())
        })();

        assert!(result.is_err());
        assert_eq!(fs::read(database).unwrap(), b"old database");
        assert_eq!(fs::read(resources.join("image.png")).unwrap(), b"old image");
        assert!(fs::read_dir(temp.path()).unwrap().all(|entry| {
            !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .contains("rollback-")
        }));
    }

    #[test]
    fn extracted_payload_allows_archive_directory_entries() {
        let mut bytes = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut bytes);
            zip.add_directory("resources/images/", SimpleFileOptions::default())
                .unwrap();
            zip.start_file("resources/images/icon.png", SimpleFileOptions::default())
                .unwrap();
            zip.write_all(b"image").unwrap();
            zip.finish().unwrap();
        }

        let extracted = extract_payload_zip(bytes.get_ref()).unwrap();
        assert_eq!(
            fs::read(extracted.path().join("resources/images/icon.png")).unwrap(),
            b"image"
        );
    }

    #[test]
    fn staged_file_replacement_can_restore_previous_contents() {
        let temp = tempdir().unwrap();
        let target = temp.path().join(DB_FILENAME);
        let source = temp.path().join("incoming.db");
        fs::write(&target, b"current database").unwrap();
        fs::write(&source, b"backup database").unwrap();

        let staged = stage_file(&source, &target).unwrap();
        let mut replacement = install_staged_path(staged.path(), &target).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"backup database");

        replacement.rollback().unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"current database");
    }

    #[test]
    fn staged_settings_use_normalized_history_limit_on_disk() {
        let temp = tempdir().unwrap();
        let source = temp.path().join(SETTINGS_FILENAME);
        let target = temp.path().join("config").join(SETTINGS_FILENAME);
        fs::write(&source, br#"{"clipboard":{"history":{"maxCount":0}}}"#).unwrap();

        let settings = crate::settings::SettingsStore::parse_settings_file(&source).unwrap();
        assert_eq!(settings.clipboard.history.max_count, 9_999);
        let staged = stage_serialized_file(&target, &settings).unwrap();
        let persisted: serde_json::Value =
            serde_json::from_slice(&fs::read(staged.path()).unwrap()).unwrap();
        assert_eq!(persisted["clipboard"]["history"]["maxCount"], 9_999);
    }

    #[test]
    fn interrupted_import_recovery_rolls_back_and_finishes_commit_cleanup() {
        let temp = tempdir().unwrap();
        let target = temp.path().join(DB_FILENAME);
        let staging = temp.path().join(".clipboard.db.importing");
        let backup = temp.path().join(".clipboard.db.rollback-test");
        fs::write(&target, b"old database").unwrap();
        fs::write(&staging, b"new database").unwrap();

        let replacement = ImportReplacementRecord {
            target: ImportTarget::Database,
            staging: staging.clone(),
            backup: backup.clone(),
            had_target: true,
            is_directory: false,
        };
        fs::rename(&target, &backup).unwrap();
        fs::rename(&staging, &target).unwrap();
        recover_import_replacement(&target, &replacement, false).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"old database");
        assert!(!backup.exists());

        fs::write(&staging, b"next database").unwrap();
        fs::rename(&target, &backup).unwrap();
        fs::rename(&staging, &target).unwrap();
        recover_import_replacement(&target, &replacement, true).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"next database");
        assert!(!backup.exists());
    }

    #[test]
    fn interrupted_import_removes_new_target_when_no_previous_path_existed() {
        let temp = tempdir().unwrap();
        let target = temp.path().join(DB_FILENAME);
        let staging = temp.path().join(".clipboard.db.importing");
        let replacement = ImportReplacementRecord {
            target: ImportTarget::Database,
            staging: staging.clone(),
            backup: temp.path().join(".clipboard.db.rollback-test"),
            had_target: false,
            is_directory: false,
        };
        fs::write(&target, b"imported database").unwrap();

        recover_import_replacement(&target, &replacement, false).unwrap();
        assert!(!target.exists());
    }

    #[test]
    fn merge_resource_copy_rolls_back_new_files_until_committed() {
        let temp = tempdir().unwrap();
        let source = temp.path().join("source");
        let destination = temp.path().join("resources");
        fs::create_dir_all(source.join("images")).unwrap();
        fs::create_dir_all(destination.join("images")).unwrap();
        fs::write(source.join("images/new.png"), b"new").unwrap();
        fs::write(source.join("images/existing.png"), b"backup").unwrap();
        fs::write(destination.join("images/existing.png"), b"current").unwrap();

        {
            let imported = copy_dir_missing(
                &source,
                &destination,
                crate::settings::Language::ZhCN,
                &HashSet::new(),
            )
            .unwrap();
            assert_eq!(imported.paths.len(), 1);
            assert_eq!(
                fs::read(destination.join("images/existing.png")).unwrap(),
                b"current"
            );
        }
        assert!(!destination.join("images/new.png").exists());

        let imported = copy_dir_missing(
            &source,
            &destination,
            crate::settings::Language::ZhCN,
            &HashSet::new(),
        )
        .unwrap();
        assert_eq!(imported.commit(), 1);
        assert_eq!(
            fs::read(destination.join("images/new.png")).unwrap(),
            b"new"
        );
    }

    #[test]
    fn staged_directory_replacement_can_restore_previous_resources() {
        let temp = tempdir().unwrap();
        let target = temp.path().join(RESOURCES_ARCHIVE_DIR);
        let source = temp.path().join("incoming-resources");
        fs::create_dir_all(target.join("old")).unwrap();
        fs::write(target.join("old/item.bin"), b"old").unwrap();
        fs::create_dir_all(source.join("new")).unwrap();
        fs::write(source.join("new/item.bin"), b"new").unwrap();

        let staging = stage_directory(
            &source,
            &target,
            crate::settings::Language::ZhCN,
            &HashSet::new(),
        )
        .unwrap();
        let mut replacement = install_staged_path(staging.path(), &target).unwrap();
        assert!(target.join("new/item.bin").exists());
        assert!(!target.join("old/item.bin").exists());

        replacement.rollback().unwrap();
        assert!(target.join("old/item.bin").exists());
        assert!(!target.join("new/item.bin").exists());
    }

    #[test]
    fn backup_image_validation_rejects_paths_and_invalid_images() {
        let temp = tempdir().unwrap();
        let resources = temp.path();
        let hash = "a".repeat(64);
        let file_name = format!("{hash}.png");
        assert!(!is_valid_image_file_name("../outside.png"));
        assert!(!is_valid_image_file_name("short.png"));
        for language in [
            crate::settings::Language::ZhCN,
            crate::settings::Language::EnUS,
        ] {
            let invalid_error = validate_snapshot_image_resources(
                resources,
                &["../outside.png".to_owned()],
                language,
            )
            .unwrap_err()
            .to_string();
            let expected_invalid = match language {
                crate::settings::Language::ZhCN => "备份数据库包含无效的图片文件名",
                crate::settings::Language::EnUS => {
                    "The backup database contains an invalid image file name"
                }
            };
            assert_eq!(invalid_error, expected_invalid);

            let error = validate_snapshot_image_resources(
                resources,
                std::slice::from_ref(&file_name),
                language,
            )
            .unwrap_err();
            let message = error.to_string();
            assert!(message.contains(&file_name));
            assert!(!message.contains(resources.to_string_lossy().as_ref()));
        }

        let invalid_png = b"png";
        let invalid_name = format!("{}.png", blake3::hash(invalid_png).to_hex());
        let origin = resources
            .join("clipboard-images/origin")
            .join(&invalid_name[..2]);
        fs::create_dir_all(&origin).unwrap();
        fs::write(origin.join(&invalid_name), invalid_png).unwrap();
        let invalid_error = validate_snapshot_image_resources(
            resources,
            std::slice::from_ref(&invalid_name),
            crate::settings::Language::ZhCN,
        )
        .unwrap_err()
        .to_string();
        assert!(invalid_error.contains(&invalid_name));
        assert!(invalid_error.contains("不可读"));

        fs::remove_file(origin.join(&invalid_name)).unwrap();
        let png = valid_test_png();
        let valid_name = format!("{}.png", blake3::hash(&png).to_hex());
        let valid_origin = resources
            .join("clipboard-images/origin")
            .join(&valid_name[..2]);
        fs::create_dir_all(&valid_origin).unwrap();
        fs::write(valid_origin.join(&valid_name), &png).unwrap();
        fs::write(
            resources.join("clipboard-images/origin/Thumbs.db"),
            b"unreferenced Windows metadata",
        )
        .unwrap();
        fs::write(
            valid_origin.join("desktop.ini"),
            b"unreferenced Windows metadata",
        )
        .unwrap();
        fs::write(valid_origin.join("unrelated.png"), b"unreferenced resource").unwrap();

        validate_snapshot_image_resources(
            resources,
            std::slice::from_ref(&valid_name),
            crate::settings::Language::ZhCN,
        )
        .unwrap();

        let mismatch_temp = tempdir().unwrap();
        let mismatch_name = format!("{}.png", "0".repeat(64));
        let mismatch_origin = mismatch_temp
            .path()
            .join("clipboard-images/origin")
            .join(&mismatch_name[..2]);
        fs::create_dir_all(&mismatch_origin).unwrap();
        fs::write(mismatch_origin.join(&mismatch_name), &png).unwrap();
        let mismatch_error = validate_snapshot_image_resources(
            mismatch_temp.path(),
            std::slice::from_ref(&mismatch_name),
            crate::settings::Language::ZhCN,
        )
        .unwrap_err()
        .to_string();
        assert!(mismatch_error.contains(&mismatch_name));
        assert!(mismatch_error.contains("不可读"));
    }

    #[test]
    fn export_filters_unreferenced_and_mis_sharded_origin_files() {
        let temp = tempdir().unwrap();
        let source = temp.path().join("source");
        let destination = temp.path().join("snapshot");
        let png = valid_test_png();
        let file_name = format!("{}.png", blake3::hash(&png).to_hex());
        let shard = &file_name[..2];
        let correct_origin = source.join("clipboard-images/origin").join(shard);
        let wrong_origin = source.join("clipboard-images/origin/wrong-shard");
        fs::create_dir_all(&correct_origin).unwrap();
        fs::create_dir_all(&wrong_origin).unwrap();
        fs::write(correct_origin.join(&file_name), &png).unwrap();
        fs::write(
            source.join("clipboard-images/origin/Thumbs.db"),
            b"metadata",
        )
        .unwrap();
        fs::write(correct_origin.join("desktop.ini"), b"metadata").unwrap();
        fs::write(correct_origin.join("old-unreferenced.png"), b"old resource").unwrap();
        fs::write(wrong_origin.join(&file_name), &png).unwrap();

        let copied_bytes = copy_resources_for_export(
            &source,
            &destination,
            &HashSet::from([file_name.clone()]),
            &HashSet::new(),
            &temp.path().join("backup.recopastebak"),
        )
        .unwrap();

        assert_eq!(copied_bytes, png.len() as u64);
        assert!(destination
            .join("clipboard-images/origin")
            .join(shard)
            .join(&file_name)
            .exists());
        assert!(!destination
            .join("clipboard-images/origin/Thumbs.db")
            .exists());
        assert!(!destination
            .join("clipboard-images/origin")
            .join(shard)
            .join("desktop.ini")
            .exists());
        assert!(!destination
            .join("clipboard-images/origin")
            .join(shard)
            .join("old-unreferenced.png")
            .exists());
        assert!(!destination
            .join("clipboard-images/origin/wrong-shard")
            .join(&file_name)
            .exists());
        validate_snapshot_image_resources(
            &destination,
            std::slice::from_ref(&file_name),
            crate::settings::Language::ZhCN,
        )
        .unwrap();
    }

    #[test]
    fn backup_image_validation_accepts_large_valid_pngs() {
        let temp = tempdir().unwrap();
        let resources = temp.path();

        let png = large_test_png(9_000, 9_000);
        assert!(png.len() < 30 * 1024 * 1024);
        let file_name = format!("{}.png", blake3::hash(&png).to_hex());
        let origin = resources
            .join("clipboard-images/origin")
            .join(&file_name[..2]);
        fs::create_dir_all(&origin).unwrap();
        fs::write(origin.join(&file_name), png).unwrap();

        validate_snapshot_image_resources(
            resources,
            std::slice::from_ref(&file_name),
            crate::settings::Language::ZhCN,
        )
        .unwrap();
    }

    #[test]
    fn backup_image_validation_accepts_tall_images_with_bounded_allocation() {
        let temp = tempdir().unwrap();
        let resources = temp.path();
        let image = image::RgbaImage::from_pixel(100, 40_000, image::Rgba([10, 20, 30, 255]));
        let mut encoded = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut encoded, image::ImageFormat::Png)
            .unwrap();
        let png = encoded.into_inner();
        let file_name = format!("{}.png", blake3::hash(&png).to_hex());
        let origin = resources
            .join("clipboard-images/origin")
            .join(&file_name[..2]);
        fs::create_dir_all(&origin).unwrap();
        fs::write(origin.join(&file_name), png).unwrap();

        validate_snapshot_image_resources(
            resources,
            std::slice::from_ref(&file_name),
            crate::settings::Language::ZhCN,
        )
        .unwrap();
    }

    #[test]
    fn merge_rejects_corrupt_existing_image_with_same_name() {
        let temp = tempdir().unwrap();
        let source = temp.path().join("source");
        let destination = temp.path().join("resources");
        let png = valid_test_png();
        let file_name = format!("{}.png", blake3::hash(&png).to_hex());
        let relative = Path::new("clipboard-images")
            .join("origin")
            .join(&file_name[..2])
            .join(&file_name);
        let source_image = source.join(&relative);
        let target_image = destination.join(&relative);
        fs::create_dir_all(source_image.parent().unwrap()).unwrap();
        fs::create_dir_all(target_image.parent().unwrap()).unwrap();
        fs::write(&source_image, &png).unwrap();
        fs::write(&target_image, b"corrupt image").unwrap();

        let error = copy_dir_missing(
            &source,
            &destination,
            crate::settings::Language::ZhCN,
            &HashSet::from([file_name.clone()]),
        )
        .err()
        .unwrap()
        .to_string();
        assert!(error.contains(&file_name), "{error}");
        assert!(error.contains("不可读"), "{error}");
        assert_eq!(fs::read(target_image).unwrap(), b"corrupt image");
    }

    #[test]
    fn merge_ignores_unreferenced_origin_files_already_at_destination() {
        let temp = tempdir().unwrap();
        let source = temp.path().join("source");
        let destination = temp.path().join("resources");
        let png = valid_test_png();
        let old_name = format!("{}.png", blake3::hash(&png).to_hex());
        let relative = Path::new("clipboard-images")
            .join("origin")
            .join(&old_name[..2])
            .join(&old_name);
        let source_image = source.join(&relative);
        let target_image = destination.join(&relative);
        fs::create_dir_all(source_image.parent().unwrap()).unwrap();
        fs::create_dir_all(target_image.parent().unwrap()).unwrap();
        fs::write(source_image, b"stale unreferenced image").unwrap();
        fs::write(&target_image, b"existing unrelated resource").unwrap();
        fs::write(
            source.join("clipboard-images/origin/Thumbs.db"),
            b"Windows metadata",
        )
        .unwrap();

        let imported = copy_dir_missing(
            &source,
            &destination,
            crate::settings::Language::ZhCN,
            &HashSet::new(),
        )
        .unwrap();

        assert_eq!(imported.paths.len(), 0);
        assert!(!destination
            .join("clipboard-images/origin/Thumbs.db")
            .exists());
        assert_eq!(
            fs::read(target_image).unwrap(),
            b"existing unrelated resource"
        );
    }

    #[test]
    fn merge_discards_untrusted_thumbnail_cache_files() {
        let temp = tempdir().unwrap();
        let source = temp.path().join("source");
        let destination = temp.path().join("resources");
        let thumbnail = source.join("clipboard-images/thumbnails/ab/thumbnail.png");
        fs::create_dir_all(thumbnail.parent().unwrap()).unwrap();
        fs::write(&thumbnail, b"invalid thumbnail data").unwrap();

        let imported = copy_dir_missing(
            &source,
            &destination,
            crate::settings::Language::ZhCN,
            &HashSet::new(),
        )
        .unwrap();

        assert_eq!(imported.paths.len(), 0);
        assert!(!destination.join("clipboard-images/thumbnails").exists());
    }

    #[test]
    fn overwrite_staging_filters_image_resources_like_merge_import() {
        let temp = tempdir().unwrap();
        let source = temp.path().join("source");
        let destination = temp.path().join("resources");
        let png = valid_test_png();
        let file_name = format!("{}.png", blake3::hash(&png).to_hex());
        let shard = &file_name[..2];
        let origin = source.join("clipboard-images/origin").join(shard);
        let wrong_shard = if shard == "ff" { "ee" } else { "ff" };
        let wrong_origin = source.join("clipboard-images/origin").join(wrong_shard);
        let thumbnail = source
            .join("clipboard-images/thumbnails")
            .join(shard)
            .join(&file_name);
        fs::create_dir_all(&origin).unwrap();
        fs::create_dir_all(&wrong_origin).unwrap();
        fs::create_dir_all(thumbnail.parent().unwrap()).unwrap();
        fs::write(origin.join(&file_name), &png).unwrap();
        fs::write(wrong_origin.join(&file_name), &png).unwrap();
        fs::write(origin.join(format!("{}.png", "a".repeat(64))), b"orphan").unwrap();
        fs::write(&thumbnail, b"thumbnail cache").unwrap();
        fs::create_dir_all(source.join("other-cache")).unwrap();
        fs::write(source.join("other-cache/icon.bin"), b"other resource").unwrap();

        let staging = stage_directory(
            &source,
            &destination,
            crate::settings::Language::ZhCN,
            &HashSet::from([file_name.clone()]),
        )
        .unwrap();
        let staged = staging.path();

        assert!(staged
            .join("clipboard-images/origin")
            .join(shard)
            .join(&file_name)
            .exists());
        assert!(!staged
            .join("clipboard-images/origin")
            .join(wrong_shard)
            .join(&file_name)
            .exists());
        assert!(!staged
            .join("clipboard-images/origin")
            .join(shard)
            .join(format!("{}.png", "a".repeat(64)))
            .exists());
        assert!(!staged.join("clipboard-images/thumbnails").exists());
        assert_eq!(
            fs::read(staged.join("other-cache/icon.bin")).unwrap(),
            b"other resource"
        );
    }

    #[test]
    fn discard_thumbnail_cache_preserves_original_images() {
        let temp = tempdir().unwrap();
        let resources = temp.path().join("resources");
        let origin = resources.join("clipboard-images/origin/ab/image.png");
        let thumbnail = resources.join("clipboard-images/thumbnails/ab/image.png");
        fs::create_dir_all(origin.parent().unwrap()).unwrap();
        fs::create_dir_all(thumbnail.parent().unwrap()).unwrap();
        fs::write(&origin, b"original image").unwrap();
        fs::write(&thumbnail, b"untrusted thumbnail").unwrap();

        discard_thumbnail_cache(&resources).unwrap();

        assert_eq!(fs::read(origin).unwrap(), b"original image");
        assert!(!thumbnail.exists());
    }

    fn valid_test_png() -> Vec<u8> {
        let mut encoded = Cursor::new(Vec::new());
        image::DynamicImage::new_rgba8(1, 1)
            .write_to(&mut encoded, image::ImageFormat::Png)
            .unwrap();
        encoded.into_inner()
    }

    fn large_test_png(width: u32, height: u32) -> Vec<u8> {
        let mut encoded = Cursor::new(Vec::new());
        let mut encoder = png::Encoder::new(&mut encoded, width, height);
        encoder.set_color(png::ColorType::Indexed);
        encoder.set_depth(png::BitDepth::One);
        encoder.set_palette(vec![0, 0, 0, 255, 255, 255]);
        encoder.set_trns(vec![0, 255]);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder.write_header().unwrap();
        let row = vec![0; width.div_ceil(8) as usize];
        let mut stream = writer.stream_writer().unwrap();
        for _ in 0..height {
            stream.write_all(&row).unwrap();
        }
        stream.finish().unwrap();
        writer.finish().unwrap();
        encoded.into_inner()
    }

    #[test]
    fn backup_file_errors_omit_parent_directories() {
        let temp = tempdir().unwrap();
        let private = temp.path().join("private");
        fs::create_dir_all(&private).unwrap();
        let source = temp.path().join("missing-source.png");
        let destination = private.join("destination.png");

        let copy_error = copy_file_to(&source, &destination).unwrap_err().to_string();
        assert!(copy_error.contains("missing-source.png"), "{copy_error}");
        assert!(copy_error.contains("destination.png"), "{copy_error}");
        assert!(
            !copy_error.contains(temp.path().to_string_lossy().as_ref()),
            "{copy_error}"
        );

        let read_error = read_json_file(&private.join("missing.json"))
            .unwrap_err()
            .to_string();
        assert!(read_error.contains("missing.json"), "{read_error}");
        assert!(
            !read_error.contains(temp.path().to_string_lossy().as_ref()),
            "{read_error}"
        );
    }

    #[test]
    fn export_resource_snapshot_omits_sensitive_images_and_counts_copied_bytes() {
        let temp = tempdir().unwrap();
        let source = temp.path().join("source");
        let destination = temp.path().join("snapshot");
        let sensitive_bytes = b"secret-image";
        let regular_bytes = b"regular-image";
        let sensitive_name = format!("{}.png", blake3::hash(sensitive_bytes).to_hex());
        let regular_name = format!("{}.png", blake3::hash(regular_bytes).to_hex());
        let sensitive_dir = source
            .join("clipboard-images/origin")
            .join(&sensitive_name[..2]);
        let regular_dir = source
            .join("clipboard-images/origin")
            .join(&regular_name[..2]);
        fs::create_dir_all(&sensitive_dir).unwrap();
        fs::create_dir_all(&regular_dir).unwrap();
        fs::write(sensitive_dir.join(&sensitive_name), sensitive_bytes).unwrap();
        fs::write(regular_dir.join(&regular_name), regular_bytes).unwrap();

        let excluded = HashSet::from([sensitive_name.clone()]);
        let copied_bytes = copy_resources_for_export(
            &source,
            &destination,
            &HashSet::from([regular_name.clone()]),
            &excluded,
            &temp.path().join("backup.recopastebak"),
        )
        .unwrap();

        assert_eq!(copied_bytes, b"regular-image".len() as u64);
        assert!(!destination
            .join("clipboard-images/origin")
            .join(&sensitive_name[..2])
            .join(&sensitive_name)
            .exists());
        assert!(destination
            .join("clipboard-images/origin")
            .join(&regular_name[..2])
            .join(&regular_name)
            .exists());
    }

    #[test]
    fn export_payload_uses_import_entry_count_and_size_limits() {
        let temp = tempdir().unwrap();
        let resources = temp.path().join("resources");
        fs::create_dir_all(&resources).unwrap();
        fs::write(resources.join("resource.bin"), b"12345").unwrap();
        let db_path = temp.path().join(DB_FILENAME);
        let settings_path = temp.path().join(SETTINGS_FILENAME);
        fs::write(&db_path, b"1234567").unwrap();
        fs::write(&settings_path, b"123").unwrap();
        let source_paths = BackupSourcePaths {
            db_path,
            resources_dir: resources,
            settings_path,
            excluded_sensitive_image_files: HashSet::new(),
        };

        for (limits, expected) in [
            (
                ZipLimits {
                    entries: 3,
                    ..ZipLimits::default()
                },
                "过多条目",
            ),
            (
                ZipLimits {
                    entry_bytes: 6,
                    ..ZipLimits::default()
                },
                "单个条目过大",
            ),
            (
                ZipLimits {
                    total_bytes: 16,
                    ..ZipLimits::default()
                },
                "总大小超过",
            ),
        ] {
            let err = validate_export_payload_limits(
                &source_paths,
                2,
                &temp.path().join("backup.recopastebak"),
                limits,
            )
            .unwrap_err();
            assert!(err.to_string().contains(expected), "{err}");
        }

        validate_export_payload_limits(
            &source_paths,
            2,
            &temp.path().join("backup.recopastebak"),
            ZipLimits {
                entries: 4,
                entry_bytes: 7,
                total_bytes: 17,
                ..ZipLimits::default()
            },
        )
        .unwrap();
        File::create(&source_paths.settings_path)
            .unwrap()
            .set_len(MAX_JSON_BYTES + 1)
            .unwrap();
        let err = validate_export_payload_limits(
            &source_paths,
            2,
            &temp.path().join("backup.recopastebak"),
            ZipLimits::default(),
        )
        .unwrap_err();
        assert!(err.to_string().contains("JSON"));
    }

    #[test]
    fn payload_zip_contains_only_backup_whitelist() {
        let temp = tempdir().unwrap();
        let root = temp.path();
        let resources = root.join("resources");
        fs::create_dir_all(resources.join("clipboard-images/origin")).unwrap();
        fs::create_dir_all(resources.join("clipboard-images/thumbnails/se")).unwrap();
        let regular_name = format!("{}.png", blake3::hash(b"image").to_hex());
        let sensitive_name = format!("{}.png", blake3::hash(b"sensitive image").to_hex());
        fs::create_dir_all(
            resources
                .join("clipboard-images/origin")
                .join(&regular_name[..2]),
        )
        .unwrap();
        fs::create_dir_all(
            resources
                .join("clipboard-images/origin")
                .join(&sensitive_name[..2]),
        )
        .unwrap();
        fs::write(root.join("clipboard.db"), b"db").unwrap();
        fs::write(root.join("settings.json"), b"{}").unwrap();
        fs::write(root.join("window-state.json"), b"skip").unwrap();
        fs::write(root.join("settings.json.bak"), b"skip").unwrap();
        fs::write(
            resources
                .join("clipboard-images/origin")
                .join(&regular_name[..2])
                .join(&regular_name),
            b"image",
        )
        .unwrap();
        fs::write(
            resources
                .join("clipboard-images/origin")
                .join(&sensitive_name[..2])
                .join(&sensitive_name),
            b"sensitive image",
        )
        .unwrap();
        fs::write(
            resources
                .join("clipboard-images/thumbnails/se")
                .join(&sensitive_name),
            b"sensitive thumbnail",
        )
        .unwrap();
        let regular_thumbnail = resources
            .join("clipboard-images/thumbnails")
            .join(&regular_name[..2])
            .join(&regular_name);
        fs::create_dir_all(regular_thumbnail.parent().unwrap()).unwrap();
        fs::write(&regular_thumbnail, b"corrupt regular thumbnail").unwrap();

        let payload = root.join("payload.zip");
        let target = root.join("backup.recopastebak");
        let manifest = BackupManifest {
            format_version: FORMAT_VERSION,
            app_name: "RecoPaste".to_owned(),
            app_version: "0.0.0".to_owned(),
            exported_at: Utc::now(),
            platform: "windows".to_owned(),
            encryption: ManifestEncryption::None,
            item_count: 1,
            text_count: 1,
            image_count: 0,
            files_count: 0,
            saved_clip_count: 0,
            resource_bytes: 5,
        };
        let excluded_sensitive_image_files = HashSet::from([sensitive_name]);
        let resource_snapshot = root.join("resource-snapshot");
        let included_images = HashSet::from([regular_name.clone()]);
        let resource_bytes = copy_resources_for_export(
            &resources,
            &resource_snapshot,
            &included_images,
            &excluded_sensitive_image_files,
            &target,
        )
        .unwrap();
        assert_eq!(resource_bytes, 5);
        let source_paths = BackupSourcePaths {
            db_path: root.join("clipboard.db"),
            resources_dir: resource_snapshot,
            settings_path: root.join("settings.json"),
            excluded_sensitive_image_files: HashSet::new(),
        };

        write_payload_zip(&source_paths, &payload, &manifest, &target).unwrap();

        let restored = extract_payload_zip(&fs::read(&payload).unwrap()).unwrap();
        assert_eq!(
            fs::read(restored.path().join("db/clipboard.db")).unwrap(),
            b"db"
        );
        let file = File::open(payload).unwrap();
        let mut archive = ZipArchive::new(file).unwrap();
        let mut names = Vec::new();
        for index in 0..archive.len() {
            let file = archive.by_index(index).unwrap();
            names.push(file.name().unwrap().into_owned());
        }
        names.sort();

        assert_eq!(
            names,
            vec![
                "config/settings.json".to_owned(),
                "db/clipboard.db".to_owned(),
                "manifest.json".to_owned(),
                format!(
                    "resources/clipboard-images/origin/{}/{}",
                    &regular_name[..2],
                    regular_name
                ),
            ]
        );
    }

    #[test]
    fn native_import_changes_require_restart() {
        let before = crate::settings::Settings::default();
        let mut after = before.clone();
        assert!(!import_requires_restart(&before, &after));
        after.general.tray_icon = !before.general.tray_icon;
        assert!(import_requires_restart(&before, &after));
        after = before.clone();
        after.shortcuts.open_clipboard = "Alt+Shift+R".into();
        assert!(import_requires_restart(&before, &after));
        after = before.clone();
        after.appearance.language = crate::settings::Language::EnUS;
        assert!(import_requires_restart(&before, &after));
    }

    #[tokio::test]
    async fn merge_counts_id_and_cross_kind_hash_conflicts_as_skips() {
        use crate::db::test_support::memory_pool;
        let current = memory_pool().await;
        let backup = memory_pool().await;
        for (pool, values) in [
            (&current, [("a", "text", "one"), ("b", "text", "two")]),
            (&backup, [("a", "text", "three"), ("c", "html", "two")]),
        ] {
            for (id, kind, hash) in values {
                sqlx::query("INSERT INTO clipboard_items (id, kind, content, content_hash, platform, created_at, updated_at)
                    VALUES (?, ?, 'test', ?, 'windows', ?, ?)")
                    .bind(id).bind(kind).bind(hash).bind(Utc::now()).bind(Utc::now())
                    .execute(pool).await.unwrap();
            }
        }
        let result = merge_history(&current, &backup, None).await.unwrap();
        assert_eq!((result.imported_items, result.skipped_items), (0, 2));
        let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM clipboard_items")
            .fetch_one(&current)
            .await
            .unwrap();
        assert_eq!(total, 2);
    }

    #[tokio::test]
    async fn orphaned_backup_item_rolls_back_the_whole_merge() {
        use crate::db::test_support::memory_pool;
        let current = memory_pool().await;
        let backup = memory_pool().await;
        sqlx::query("PRAGMA foreign_keys = OFF")
            .execute(&backup)
            .await
            .unwrap();
        for (id, group, timestamp) in [
            ("good", None, "2026-01-01T00:00:00Z"),
            ("bad", Some("absent"), "2026-01-02T00:00:00Z"),
        ] {
            sqlx::query("INSERT INTO clipboard_items (id, kind, content, content_hash, group_id, platform, created_at, updated_at)
                VALUES (?, 'text', 'test', ?, ?, 'windows', ?, ?)")
                .bind(id).bind(id).bind(group).bind(timestamp).bind(timestamp)
                .execute(&backup).await.unwrap();
        }
        assert!(merge_history(&current, &backup, Some("{}")).await.is_err());
        let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM clipboard_items")
            .fetch_one(&current)
            .await
            .unwrap();
        assert_eq!(total, 0);
    }

    #[tokio::test]
    async fn merge_preserves_is_sensitive_flag() {
        use crate::db::items::{content_hash, insert_item};
        use crate::db::models::{ClipboardItem, ClipboardKind, Platform};
        use crate::db::test_support::memory_pool;
        use chrono::DateTime;

        // The backup pool stands in for a real backup database, which is a
        // snapshot of the live clipboard.db and therefore already carries the
        // `is_sensitive` flag written by the production insert path.
        let backup = memory_pool().await;
        let current = memory_pool().await;

        let ts = DateTime::from_timestamp(1_700_000_000, 0).unwrap();
        let content = "AKIAIOSFODNN7EXAMPLE".to_owned();
        let item = ClipboardItem {
            id: "secret-1".to_owned(),
            kind: ClipboardKind::Text,
            sub_kind: None,
            group_id: None,
            source_app_id: None,
            content_hash: content_hash(ClipboardKind::Text, &content),
            content,
            search_text: None,
            summary: None,
            file_types: None,
            size: None,
            width: None,
            height: None,
            use_count: 1,
            is_favorite: false,
            is_pinned: false,
            is_sensitive: true,
            platform: Platform::Windows,
            note: None,
            created_at: ts,
            updated_at: ts,
            source_app_name: None,
            source_app_icon_file: None,
            source_app_icon_path: None,
            image_thumbnail_path: None,
            file_entries: None,
            files_preview_kind: None,
            available_actions: Vec::new(),
            color_preview: None,
            display_created_at: String::new(),
        };
        insert_item(&backup, &item).await.unwrap();

        let settings_json = serde_json::to_string(&crate::settings::Settings::default()).unwrap();
        let outcome = merge_history(&current, &backup, Some(&settings_json))
            .await
            .unwrap();
        assert_eq!(
            outcome.imported_items, 1,
            "sensitive item should be imported"
        );

        // Regression: the merge SELECT/INSERT used to omit `is_sensitive`, so
        // every imported row silently fell back to the column DEFAULT (0) and
        // secrets were rendered in plaintext. The flag must survive the merge.
        let imported: bool =
            sqlx::query_scalar("SELECT is_sensitive FROM clipboard_items WHERE id = ?")
                .bind("secret-1")
                .fetch_one(&current)
                .await
                .unwrap();
        assert!(
            imported,
            "merged sensitive item must keep is_sensitive = true"
        );
        let staged_settings: String =
            sqlx::query_scalar("SELECT settings_json FROM backup_import_intents WHERE id = 1")
                .fetch_one(&current)
                .await
                .unwrap();
        assert_eq!(staged_settings, settings_json);
    }

    #[tokio::test]
    async fn merge_saved_clips_imports_new_ids_and_skips_existing_ids() {
        let current = crate::db::test_support::memory_pool().await;
        let backup = crate::db::test_support::memory_pool().await;
        let now = Utc::now();
        for (pool, id, name, content, sensitive) in [
            (&current, "same", "Current", "current text", false),
            (&backup, "same", "Backup", "backup text", false),
            (&backup, "new", "Sensitive", "private text", true),
        ] {
            sqlx::query(
                "INSERT INTO saved_clips \
                 (id, name, content, format, language, is_sensitive, created_at, updated_at) \
                 VALUES (?, ?, ?, 'plaintext', NULL, ?, ?, ?)",
            )
            .bind(id)
            .bind(name)
            .bind(content)
            .bind(sensitive)
            .bind(now)
            .bind(now)
            .execute(pool)
            .await
            .unwrap();
        }

        let mut tx = current.begin().await.unwrap();
        let outcome = merge_saved_clips(&mut tx, &backup).await.unwrap();
        tx.commit().await.unwrap();

        assert_eq!(outcome, (1, 1));
        let existing_name: String =
            sqlx::query_scalar("SELECT name FROM saved_clips WHERE id = 'same'")
                .fetch_one(&current)
                .await
                .unwrap();
        let imported_sensitive: bool =
            sqlx::query_scalar("SELECT is_sensitive FROM saved_clips WHERE id = 'new'")
                .fetch_one(&current)
                .await
                .unwrap();
        assert_eq!(existing_name, "Current");
        assert!(imported_sensitive);
    }

    #[tokio::test]
    async fn staged_copy_discards_recovery_intents_without_changing_source() {
        let temp = tempdir().unwrap();
        let path = temp.path().join(DB_FILENAME);
        let options = SqliteConnectOptions::new()
            .filename(&path)
            .create_if_missing(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .unwrap();
        sqlx::raw_sql(include_str!("../../migrations/0001_init.sql"))
            .execute(&pool)
            .await
            .unwrap();
        pool.close().await;
        let legacy = stage_file(&path, &path).unwrap();
        clear_snapshot_import_intents(legacy.path()).await.unwrap();

        let pool = SqlitePoolOptions::new()
            .connect_with(SqliteConnectOptions::new().filename(&path))
            .await
            .unwrap();
        sqlx::raw_sql(include_str!(
            "../../migrations/0003_backup_import_intents.sql"
        ))
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO backup_import_intents VALUES (1, 'stale-settings', 'now', 'now')")
            .execute(&pool)
            .await
            .unwrap();
        pool.close().await;

        let staged = stage_file(&path, &path).unwrap();
        clear_snapshot_import_intents(staged.path()).await.unwrap();
        for (file, expected) in [(staged.path(), 0_i64), (path.as_path(), 1)] {
            let db = open_backup_db(file).await.unwrap();
            let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM backup_import_intents")
                .fetch_one(&db)
                .await
                .unwrap();
            assert_eq!(count, expected);
            db.close().await;
        }
    }

    #[tokio::test]
    async fn plain_backup_snapshot_excludes_sensitive_history() {
        let temp = tempdir().unwrap();
        let path = temp.path().join(DB_FILENAME);
        let options = SqliteConnectOptions::new()
            .filename(&path)
            .create_if_missing(true)
            .foreign_keys(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .unwrap();
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        const SENSITIVE_MARKER: &str = "plain-backup-sensitive-probe-7b4a9c2e";
        for (id, kind, content, secret, hash) in [
            ("regular", "text", "regular", false, "regular-hash"),
            ("secret", "text", SENSITIVE_MARKER, true, "secret-hash"),
            ("secret-image", "image", "secret.png", true, "image-hash"),
        ] {
            sqlx::query(
                "INSERT INTO clipboard_items \
                 (id, kind, content, content_hash, is_sensitive, search_text, note, platform, created_at, updated_at) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'windows', ?, ?)",
            )
            .bind(id)
            .bind(kind)
            .bind(content)
            .bind(hash)
            .bind(secret)
            .bind(if secret { "密钥甲" } else { "regular" })
            .bind(secret.then_some("私注乙"))
            .bind(Utc::now())
            .bind(Utc::now())
            .execute(&pool)
            .await
            .unwrap();
        }
        for (id, content, sensitive) in [
            ("saved-regular", "ordinary template", false),
            ("saved-secret", SENSITIVE_MARKER, true),
        ] {
            sqlx::query(
                "INSERT INTO saved_clips \
                 (id, name, content, format, language, is_sensitive, created_at, updated_at) \
                 VALUES (?, ?, ?, 'plaintext', NULL, ?, ?, ?)",
            )
            .bind(id)
            .bind(id)
            .bind(content)
            .bind(sensitive)
            .bind(Utc::now())
            .bind(Utc::now())
            .execute(&pool)
            .await
            .unwrap();
        }
        pool.close().await;

        let excluded_images = load_sensitive_image_names(&path).await.unwrap();
        assert!(excluded_images.contains("secret.png"));
        assert!(is_sensitive_image_resource(
            Path::new("clipboard-images/origin/se/secret.png"),
            &excluded_images
        ));
        assert!(is_sensitive_image_resource(
            Path::new("clipboard-images/thumbnails/se/secret.png"),
            &excluded_images
        ));
        assert!(!is_sensitive_image_resource(
            Path::new("clipboard-images/origin/se/regular.png"),
            &excluded_images
        ));

        filter_sensitive_items_from_database(&path).await.unwrap();
        let filtered = open_backup_db(&path).await.unwrap();
        let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM clipboard_items")
            .fetch_one(&filtered)
            .await
            .unwrap();
        let sensitive: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM clipboard_items WHERE is_sensitive = 1")
                .fetch_one(&filtered)
                .await
                .unwrap();
        assert_eq!(total, 1);
        assert_eq!(sensitive, 0);
        let saved_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM saved_clips")
            .fetch_one(&filtered)
            .await
            .unwrap();
        assert_eq!(saved_count, 1);
        let matches: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM clipboard_items_fts WHERE clipboard_items_fts MATCH 'regular'",
        )
        .fetch_one(&filtered)
        .await
        .unwrap();
        assert_eq!(matches, 1);
        filtered.close().await;
        let bytes = fs::read(&path).unwrap();
        for marker in [SENSITIVE_MARKER, "密钥甲", "私注乙"] {
            assert!(!bytes
                .windows(marker.len())
                .any(|window| window == marker.as_bytes()));
        }
    }
}
