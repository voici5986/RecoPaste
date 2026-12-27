//! Clipboard query service: database reads plus the view models and resources returned over IPC.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Instant;

use anyhow::Context;
use chrono::{DateTime, Datelike, Local, Utc};
use serde::Serialize;
use sqlx::{QueryBuilder, Sqlite, SqlitePool};

use crate::clipboard::{AppIconStore, FileIconStore, ImageStore, DIR_CACHE_KEY};
use crate::core::read_request::ReadFlag;
use crate::core::supervisor::AppSupervisor;
use crate::core::{AppError, Result};
use crate::db::models::{
    ClipboardAction, ClipboardApp, ClipboardItem, ClipboardItemPage, ClipboardItemQuery,
    ClipboardKind, ClipboardSubKind, FileEntry, FilesPreviewKind, Platform,
};

const PREVIEW_FILE_ENTRY_LIMIT: usize = 64;
const PERFORMANCE_INFO_THRESHOLD_MS: u128 = 100;
/// 限制同一轮文件列表最多并行抽取的 Windows 文件图标数量，避免阻塞线程池被单页请求占满。
const ICON_EXTRACTION_BATCH_SIZE: usize = 4;

/// Resources and lifecycle coordination shared by clipboard list and preview enrichment.
pub(crate) struct ClipboardQueryContext<'a> {
    pub supervisor: &'a AppSupervisor,
    pub image_store: &'a ImageStore,
    pub app_icon_store: Option<&'a AppIconStore>,
    pub file_icon_store: &'a FileIconStore,
}

/// 单条文件 icon 查询的结果。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileIconResult {
    /// icon 文件磁盘绝对路径；抽取失败 / 路径已删除且未缓存时为 `None`。
    pub icon_path: Option<String>,
    /// 当前路径是否仍存在于磁盘。
    pub exists: bool,
}

/// 偏好页来源应用列表项：在 DB 模型基础上补齐前端可直接渲染的 icon 绝对路径。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardAppView {
    pub id: String,
    pub name: String,
    pub icon_file: Option<String>,
    pub icon_path: Option<String>,
    pub platform: Platform,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// 文本的实际展示状态，与记录的来源格式和敏感标记相互独立。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PreviewTextState {
    Plain,
    Whitespace,
    Redacted,
    Missing,
}

/// 预览窗口专用 payload：只暴露 Content Viewer 渲染所需的归一化字段。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardPreviewPayload {
    pub id: String,
    pub kind: ClipboardKind,
    pub sub_kind: Option<ClipboardSubKind>,
    pub updated_at: DateTime<Utc>,
    /// HTML / RTF 只展示系统提供的纯文本，缺失时绝不回退到富文本源。
    pub text: Option<String>,
    pub text_state: Option<PreviewTextState>,
    /// 未遮蔽纯文本的 Unicode 标量数，在空白可视化和截断之前计算。
    pub text_char_count: Option<usize>,
    pub image_path: Option<String>,
    /// 只在预览需要按面板尺寸缩图时提供已校验的内容哈希文件名。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_image_file: Option<String>,
    pub image_width: Option<i64>,
    pub image_height: Option<i64>,
    pub size: Option<i64>,
    pub is_sensitive: bool,
    pub image_exists: bool,
    pub files: Vec<ClipboardPreviewFileEntry>,
    pub total_files: usize,
}

/// 预览窗口里的单个文件条目，比列表卡片保留更多文件并带上 size。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardPreviewFileEntry {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub is_image: bool,
    pub exists: bool,
    pub size: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon_path: Option<String>,
}

/// 查询一页记录并组装列表 DTO 与图标路径。DB 已在 enrichment 前剔除 lookahead 行。
pub(crate) async fn list_clipboard_items(
    pool: &SqlitePool,
    context: &ClipboardQueryContext<'_>,
    query: &ClipboardItemQuery,
    file_entry_limit: usize,
    redact_sensitive: bool,
) -> Result<ClipboardItemPage> {
    let query_started = Instant::now();
    let (mut items, total, has_more) = crate::db::items::query_items_page(pool, query).await?;
    let query_elapsed_ms = query_started.elapsed().as_millis();
    let now = Local::now();

    let enrichment_started = Instant::now();
    for item in &mut items {
        attach_image_thumbnail_path(context.image_store, item)?;
        if let Some(app_icon_store) = context.app_icon_store {
            attach_source_app_icon_path(app_icon_store, item);
        }
    }
    prepare_file_entries(&mut items, file_entry_limit)?;

    for item in &mut items {
        attach_color_preview(item);
        attach_display_created_at(item, &now);
        redact_sensitive_list_item(item, redact_sensitive);
        item.available_actions = compute_available_actions(item);
    }

    let enrichment_elapsed_ms = enrichment_started.elapsed().as_millis();
    if query_elapsed_ms >= PERFORMANCE_INFO_THRESHOLD_MS
        || enrichment_elapsed_ms >= PERFORMANCE_INFO_THRESHOLD_MS
    {
        log::info!(
            target: "performance",
            "clipboard list query completed: rows={}, total_requested={}, total_returned={}, has_more={}, db_ms={}, enrichment_ms={}",
            items.len(),
            query.include_total,
            total.is_some(),
            has_more,
            query_elapsed_ms,
            enrichment_elapsed_ms,
        );
    } else {
        log::debug!(
            target: "performance",
            "clipboard list query completed: rows={}, total_requested={}, total_returned={}, has_more={}, db_ms={}, enrichment_ms={}",
            items.len(),
            query.include_total,
            total.is_some(),
            has_more,
            query_elapsed_ms,
            enrichment_elapsed_ms,
        );
    }

    Ok(ClipboardItemPage {
        list: items,
        total,
        has_more,
    })
}

/// 将单条列表查询转换为与分页列表一致的视图数据。
pub(crate) async fn enrich_clipboard_item(
    pool: &SqlitePool,
    context: &ClipboardQueryContext<'_>,
    item: &mut ClipboardItem,
    file_entry_limit: usize,
    redact_sensitive: bool,
) -> Result<()> {
    attach_image_thumbnail_path(context.image_store, item)?;
    if let Some(app_icon_store) = context.app_icon_store {
        attach_source_app_icon_path(app_icon_store, item);
    }
    attach_file_entries(
        pool,
        context.supervisor,
        context.file_icon_store,
        std::slice::from_mut(item),
        file_entry_limit,
    )
    .await?;
    attach_color_preview(item);
    attach_display_created_at(item, &Local::now());
    redact_sensitive_list_item(item, redact_sensitive);
    item.available_actions = compute_available_actions(item);
    Ok(())
}

/// 把来源应用 DB 模型转换为偏好页列表可直接渲染的视图模型。
pub(crate) fn build_clipboard_app_view(
    store: &AppIconStore,
    app: ClipboardApp,
) -> ClipboardAppView {
    let icon_path = app
        .icon_file
        .as_deref()
        .and_then(|name| store.icon_path(name).to_str().map(str::to_owned));

    ClipboardAppView {
        id: app.id,
        name: app.name,
        icon_file: app.icon_file,
        icon_path,
        platform: app.platform,
        created_at: app.created_at,
        updated_at: app.updated_at,
    }
}

/// 合并 DB 已知应用与运行中临时应用，同 id 时保留 DB 行并按名称稳定排序。
pub(crate) async fn merge_clipboard_apps(
    pool: &SqlitePool,
    store: &AppIconStore,
    known_apps: Vec<ClipboardApp>,
    running_apps: Vec<ClipboardApp>,
) -> Result<Vec<ClipboardAppView>> {
    let mut merged = HashMap::with_capacity(known_apps.len() + running_apps.len());

    for app in running_apps {
        merged.insert(app.id.clone(), app);
    }
    for mut app in known_apps {
        if let Some(next) = merged
            .get(&app.id)
            .and_then(|running| running.icon_file.as_deref())
        {
            let previous = app.icon_file.as_deref();
            if previous != Some(next)
                && previous.is_none_or(|name| !store.icon_path(name).is_file())
                && store.icon_path(next).is_file()
            {
                crate::db::apps::repair_icon(pool, &app.id, previous, next).await?;
                app.icon_file = Some(next.to_owned());
            }
        }
        merged.insert(app.id.clone(), app);
    }

    let mut apps = merged.into_values().collect::<Vec<_>>();
    apps.sort_by(|left, right| {
        left.name
            .to_lowercase()
            .cmp(&right.name.to_lowercase())
            .then_with(|| left.id.cmp(&right.id))
    });
    Ok(apps
        .into_iter()
        .map(|app| build_clipboard_app_view(store, app))
        .collect())
}

/// 将完整记录转换为预览窗口 DTO。
pub(crate) async fn build_clipboard_preview_payload(
    pool: &SqlitePool,
    context: &ClipboardQueryContext<'_>,
    item: ClipboardItem,
    redact_sensitive: bool,
) -> Result<ClipboardPreviewPayload> {
    let mut text = None;
    let mut text_state = None;
    let mut text_char_count = None;
    let redacted = item.kind == ClipboardKind::Text && item.is_sensitive && redact_sensitive;
    let mut image_path = None;
    let mut preview_image_file = None;
    let mut image_exists = false;
    let mut files = Vec::new();
    let mut total_files = 0;

    match item.kind {
        ClipboardKind::Text => {
            let source = match item.sub_kind {
                Some(ClipboardSubKind::Html | ClipboardSubKind::Rtf) => {
                    item.search_text.filter(|plain| !plain.is_empty())
                }
                _ => Some(item.content),
            };

            if redacted {
                text_state = Some(PreviewTextState::Redacted);
                text = source.as_deref().map(mask_sensitive_text);
            } else if let Some(source) = source {
                text_char_count = Some(source.chars().count());
                if is_whitespace_only(&source) {
                    text_state = Some(PreviewTextState::Whitespace);
                    text = Some(super::ingest::visible_whitespace_symbols(
                        &source,
                        super::ingest::VISIBLE_WHITESPACE_MAX_CHARS,
                    ));
                } else {
                    text_state = Some(PreviewTextState::Plain);
                    text = Some(source);
                }
            } else {
                text_state = Some(PreviewTextState::Missing);
            }
        }
        ClipboardKind::Image => {
            let path = context.image_store.origin_path(&item.content)?;
            if let Ok(metadata) = path.metadata() {
                image_exists = metadata.is_file();
                let dimensions = item
                    .width
                    .zip(item.height)
                    .and_then(|(w, h)| Some((u32::try_from(w).ok()?, u32::try_from(h).ok()?)));
                // 缺少尺寸的旧记录也由解码器核对文件头，避免先把未知大图交给 WebView。
                if image_exists
                    && dimensions.is_none_or(|(w, h)| {
                        w == 0
                            || h == 0
                            || super::display_image::needs_thumbnail(w, h, metadata.len())
                    })
                {
                    preview_image_file = Some(item.content);
                }
            }
            image_path = Some(path_to_string(&path, "image path")?);
        }
        ClipboardKind::Files => {
            total_files = count_file_paths(&item.content)?;
            files = build_preview_file_entries(
                pool,
                context.supervisor,
                context.file_icon_store,
                &item,
            )
            .await?;
        }
    }

    Ok(ClipboardPreviewPayload {
        id: item.id,
        kind: item.kind,
        sub_kind: if redacted { None } else { item.sub_kind },
        updated_at: item.updated_at,
        text,
        text_state,
        text_char_count,
        image_path,
        preview_image_file,
        image_width: item.width,
        image_height: item.height,
        size: if redacted { None } else { item.size },
        is_sensitive: item.is_sensitive,
        image_exists,
        files,
        total_files,
    })
}

/// 批量解析一组文件 icon。先收集同页文件的 metadata 并一次查询 cache，再按原有顺序预热 miss。
pub(crate) async fn resolve_file_icon_path(
    pool: &SqlitePool,
    supervisor: &AppSupervisor,
    file_icon_store: &FileIconStore,
    path: &str,
    file_types: Option<&str>,
    index: usize,
) -> Result<FileIconResult> {
    let requests = [FileIconRequest {
        path: path.to_owned(),
        file_types: file_types.map(str::to_owned),
        index,
    }];
    let mut resolved =
        resolve_file_icon_paths(pool, supervisor, file_icon_store, &requests).await?;
    let resolved = resolved.remove(0);
    Ok(FileIconResult {
        icon_path: resolved.icon_path,
        exists: resolved.exists,
    })
}

struct FileIconRequest {
    path: String,
    file_types: Option<String>,
    index: usize,
}

#[derive(Clone, Copy)]
struct FilePathMetadata {
    exists: bool,
    is_dir: Option<bool>,
    size: Option<i64>,
}

struct FileIconResolution {
    icon_path: Option<String>,
    exists: bool,
    is_dir: Option<bool>,
    size: Option<i64>,
}

struct FileIconExtractionRequest {
    cache_key: String,
    path: PathBuf,
}

/// 只为存在且未命中缓存的路径生成一次图标抽取任务。
fn build_icon_extraction_plan(
    requests: &[FileIconRequest],
    metadata: &[FilePathMetadata],
    cache_keys: &[String],
    cached_icons: &HashMap<String, String>,
    suppressed_paths: &HashSet<String>,
) -> Vec<FileIconExtractionRequest> {
    let mut seen = HashSet::new();
    let mut plan = Vec::new();

    for ((request, metadata), cache_key) in requests.iter().zip(metadata).zip(cache_keys) {
        if !metadata.exists
            || cached_icons.contains_key(cache_key)
            || suppressed_paths.contains(&request.path)
        {
            continue;
        }
        if !seen.insert(cache_key.clone()) {
            continue;
        }
        plan.push(FileIconExtractionRequest {
            cache_key: cache_key.clone(),
            path: PathBuf::from(&request.path),
        });
    }

    plan
}

/// 每个路径只检查一次，最多四个受管阻塞任务。按原始顺序还原重复路径。
async fn read_file_metadata(
    supervisor: &AppSupervisor,
    requests: &[FileIconRequest],
) -> Result<Vec<FilePathMetadata>> {
    let started = Instant::now();
    let paths = requests
        .iter()
        .map(|request| request.path.as_str())
        .collect::<HashSet<_>>()
        .into_iter()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let mut handles = Vec::new();
    for chunk in paths.chunks(paths.len().div_ceil(4).max(1)) {
        let chunk = chunk.to_vec();
        let flag = ReadFlag::current();
        flag.check()?;
        let handle = supervisor
            .spawn_blocking("file-metadata", move || {
                chunk
                    .into_iter()
                    .map(|path| {
                        flag.check()?;
                        let metadata = Path::new(&path).metadata().ok();
                        let info = FilePathMetadata {
                            exists: metadata.is_some(),
                            is_dir: metadata.as_ref().map(|value| value.is_dir()),
                            size: metadata.map(|value| value.len() as i64),
                        };
                        Ok((path, info))
                    })
                    .collect::<Result<Vec<_>>>()
            })
            .ok_or_else(|| AppError::Clipboard("application is shutting down".to_owned()))?;
        handles.push(handle);
    }
    let mut results = HashMap::with_capacity(paths.len());
    for handle in handles {
        results.extend(handle.await.map_err(|err| {
            AppError::Clipboard(format!("file metadata task join failed: {err}"))
        })??);
    }
    let elapsed_ms = started.elapsed().as_millis();
    log::log!(target:"performance", if elapsed_ms >= PERFORMANCE_INFO_THRESHOLD_MS {log::Level::Info} else {log::Level::Debug}, "clipboard.file_metadata_ms paths={} unique={} elapsed_ms={}", requests.len(), paths.len(), elapsed_ms);
    Ok(requests
        .iter()
        .map(|request| results[&request.path])
        .collect())
}

/// Resolves file metadata and cached icons for each requested path, extracting icons when needed.
async fn resolve_file_icon_paths(
    pool: &SqlitePool,
    supervisor: &AppSupervisor,
    file_icon_store: &FileIconStore,
    requests: &[FileIconRequest],
) -> Result<Vec<FileIconResolution>> {
    resolve_file_icons_with(pool, supervisor, file_icon_store, requests, |path| {
        crate::clipboard::icon_png(path, None)
    })
    .await
}

/// 仅在实际抽取完成时更新该路径的冷却状态，同键的其他记录只共享成功结果。
async fn resolve_file_icons_with(
    pool: &SqlitePool,
    supervisor: &AppSupervisor,
    file_icon_store: &FileIconStore,
    requests: &[FileIconRequest],
    extract: fn(&Path) -> Option<Vec<u8>>,
) -> Result<Vec<FileIconResolution>> {
    if requests.is_empty() {
        return Ok(Vec::new());
    }

    let started = Instant::now();

    let metadata = read_file_metadata(supervisor, requests).await?;

    ReadFlag::current().check()?;
    let platform = current_platform();
    let cache_keys = requests
        .iter()
        .zip(&metadata)
        .map(|(request, metadata)| {
            file_icon_cache_key(
                Path::new(&request.path),
                request.file_types.as_deref(),
                request.index,
                metadata.is_dir,
            )
        })
        .collect::<Vec<_>>();
    let mut cached_icons = query_file_icon_cache(pool, &cache_keys, platform).await?;
    cached_icons.retain(|_, icon_file| file_icon_store.icon_path(icon_file).is_file());

    let suppressed_paths = file_icon_store
        .suppressed_extraction_paths(requests.iter().map(|request| request.path.as_str()));
    let extraction_plan = build_icon_extraction_plan(
        requests,
        &metadata,
        &cache_keys,
        &cached_icons,
        &suppressed_paths,
    );
    let missing_files = metadata.iter().filter(|entry| !entry.exists).count();
    let mut extracted_icons = HashMap::with_capacity(extraction_plan.len());
    let mut extraction_failures = 0usize;
    for batch in extraction_plan.chunks(ICON_EXTRACTION_BATCH_SIZE) {
        ReadFlag::current().check()?;
        let handles = batch
            .iter()
            .map(|request| {
                let cache_key = request.cache_key.clone();
                let path = request.path.clone();
                let flag = ReadFlag::current();
                supervisor.spawn_blocking("file-icon-extraction", move || {
                    if flag.cancelled() {
                        return None;
                    }
                    let png = extract(&path);
                    Some((cache_key, path, png))
                })
            })
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| AppError::Clipboard("application is shutting down".to_owned()))?;

        for handle in handles {
            let (cache_key, path, png) = handle
                .await
                .map_err(|err| {
                    AppError::Clipboard(format!("icon extract task join failed: {err}"))
                })?
                .ok_or_else(|| AppError::Clipboard("read cancelled".into()))?;
            ReadFlag::current().check()?;
            let path = path.to_string_lossy();
            if let Some(png) = png {
                file_icon_store.clear_extraction_failure(&path);
                extracted_icons.insert(cache_key, png);
            } else {
                extraction_failures += 1;
                file_icon_store.remember_extraction_failure(&path);
            }
        }
    }

    ReadFlag::current().check()?;
    let mut resolved = Vec::with_capacity(requests.len());
    let mut pending_icon_upserts = Vec::new();

    let mut cache_hits = 0usize;
    let mut suppressed_extractions = 0usize;
    for ((request, metadata), cache_key) in requests.iter().zip(metadata).zip(cache_keys) {
        if let Some(icon_file) = cached_icons.get(&cache_key) {
            let icon_path = file_icon_store.icon_path(icon_file);
            if icon_path.exists() {
                cache_hits += 1;
                resolved.push(FileIconResolution {
                    icon_path: icon_path.to_str().map(str::to_owned),
                    exists: metadata.exists,
                    is_dir: metadata.is_dir,
                    size: metadata.size,
                });
                continue;
            }
        }

        if !metadata.exists {
            resolved.push(FileIconResolution {
                icon_path: None,
                exists: false,
                is_dir: metadata.is_dir,
                size: metadata.size,
            });
            continue;
        }

        let Some(png) = extracted_icons.get(&cache_key) else {
            if suppressed_paths.contains(&request.path) {
                suppressed_extractions += 1;
            }
            resolved.push(FileIconResolution {
                icon_path: None,
                exists: true,
                is_dir: metadata.is_dir,
                size: metadata.size,
            });
            continue;
        };

        let icon_file = file_icon_store.store(png)?;
        pending_icon_upserts.push((cache_key.clone(), icon_file.clone()));
        let icon_path = file_icon_store.icon_path(&icon_file);
        cached_icons.insert(cache_key, icon_file);
        resolved.push(FileIconResolution {
            icon_path: icon_path.to_str().map(str::to_owned),
            exists: true,
            is_dir: metadata.is_dir,
            size: metadata.size,
        });
    }

    crate::db::file_icons::upsert_icons(pool, platform, &pending_icon_upserts).await?;

    let elapsed_ms = started.elapsed().as_millis();
    if elapsed_ms >= PERFORMANCE_INFO_THRESHOLD_MS {
        log::info!(
            target: "performance",
            "file icon resolution completed: requests={}, cache_hits={}, extraction_attempts={}, extraction_failures={}, suppressed_extractions={}, missing_files={}, elapsed_ms={}",
            requests.len(),
            cache_hits,
            extraction_plan.len(),
            extraction_failures,
            suppressed_extractions,
            missing_files,
            elapsed_ms,
        );
    } else {
        log::debug!(
            target: "performance",
            "file icon resolution completed: requests={}, cache_hits={}, extraction_attempts={}, extraction_failures={}, suppressed_extractions={}, missing_files={}, elapsed_ms={}",
            requests.len(),
            cache_hits,
            extraction_plan.len(),
            extraction_failures,
            suppressed_extractions,
            missing_files,
            elapsed_ms,
        );
    }

    Ok(resolved)
}

async fn query_file_icon_cache(
    pool: &SqlitePool,
    cache_keys: &[String],
    platform: Platform,
) -> Result<HashMap<String, String>> {
    let mut keys = cache_keys.to_vec();
    keys.sort_unstable();
    keys.dedup();

    let mut rows = HashMap::with_capacity(keys.len());
    for chunk in keys.chunks(900) {
        let mut query: QueryBuilder<Sqlite> =
            QueryBuilder::new("SELECT cache_key, icon_file FROM file_type_icons WHERE platform = ");
        query.push_bind(platform).push(" AND cache_key IN (");
        let mut separated = query.separated(", ");
        for key in chunk {
            separated.push_bind(key);
        }
        separated.push_unseparated(")");

        let chunk_rows = query
            .build_query_as::<(String, String)>()
            .fetch_all(pool)
            .await
            .context("failed to query file icon cache")?;
        rows.extend(chunk_rows);
    }
    Ok(rows)
}

fn file_icon_cache_key(
    path: &Path,
    file_types: Option<&str>,
    index: usize,
    metadata_is_dir: Option<bool>,
) -> String {
    if file_types
        .and_then(|types| types.split(',').nth(index))
        .map(|file_type| file_type == "d")
        .unwrap_or(false)
        || metadata_is_dir == Some(true)
    {
        return DIR_CACHE_KEY.to_owned();
    }

    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    if extension.eq_ignore_ascii_case("exe") {
        return path.to_string_lossy().to_string();
    }
    if extension.is_empty() {
        return path
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("")
            .to_owned();
    }

    format!(".{}", extension.to_lowercase())
}

fn current_platform() -> Platform {
    Platform::Windows
}

/// 只使用数据库字段生成列表行。未检查的图片也先显示文件名，不发起资源请求。
fn prepare_file_entries(items: &mut [ClipboardItem], limit: usize) -> Result<()> {
    for item in items
        .iter_mut()
        .filter(|item| item.kind == ClipboardKind::Files)
    {
        let mut types = item.file_types.as_deref().unwrap_or_default().split(',');
        let entries = file_paths(&item.content, limit)?
            .into_iter()
            .map(|path| {
                let is_dir = types.next() == Some("d");
                FileEntry {
                    name: file_name(&path),
                    is_dir,
                    is_image: !is_dir && is_image_path(&path),
                    path,
                    exists: None,
                    icon_path: None,
                }
            })
            .collect();
        item.file_entries = Some(entries);
        item.files_preview_kind = Some(FilesPreviewKind::List);
    }
    Ok(())
}

/// 只回传文件展示字段，不覆盖计数、收藏、备注等可能已变化的列表状态。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardFileDetails {
    id: String,
    content_hash: String,
    file_entries: Vec<FileEntry>,
    files_preview_kind: FilesPreviewKind,
}

/// 按可见记录批量补全文件状态。记录在两次查询之间被删除时自然跳过。
pub(crate) async fn resolve_list_files(
    pool: &SqlitePool,
    supervisor: &AppSupervisor,
    store: &FileIconStore,
    ids: &[String],
    limit: usize,
) -> Result<Vec<ClipboardFileDetails>> {
    let mut items = crate::db::items::find_file_items_for_list(pool, ids).await?;
    attach_file_entries(pool, supervisor, store, &mut items, limit).await?;
    Ok(items
        .into_iter()
        .map(|item| ClipboardFileDetails {
            id: item.id,
            content_hash: item.content_hash,
            file_entries: item.file_entries.unwrap_or_default(),
            files_preview_kind: item.files_preview_kind.unwrap_or(FilesPreviewKind::List),
        })
        .collect())
}

/// 同一批文件共享元信息读取和按类型去重的图标抽取。
async fn attach_file_entries(
    pool: &SqlitePool,
    supervisor: &AppSupervisor,
    store: &FileIconStore,
    items: &mut [ClipboardItem],
    limit: usize,
) -> Result<()> {
    prepare_file_entries(items, limit)?;
    let mut requests = Vec::new();
    for item in items.iter() {
        for (index, entry) in item.file_entries.iter().flatten().enumerate() {
            requests.push(FileIconRequest {
                path: entry.path.clone(),
                file_types: item.file_types.clone(),
                index,
            });
        }
    }

    let mut resolved = resolve_file_icon_paths(pool, supervisor, store, &requests)
        .await?
        .into_iter();
    for item in items {
        let Some(entries) = &mut item.file_entries else {
            continue;
        };
        for (entry, icon) in entries.iter_mut().zip(&mut resolved) {
            entry.exists = Some(icon.exists);
            entry.icon_path = icon.icon_path;
        }
        item.files_preview_kind = Some(match entries.as_slice() {
            [only] if only.is_image && only.exists == Some(true) => FilesPreviewKind::ImagePreview,
            _ => FilesPreviewKind::List,
        });
    }
    Ok(())
}

async fn build_preview_file_entries(
    pool: &SqlitePool,
    supervisor: &AppSupervisor,
    store: &FileIconStore,
    item: &ClipboardItem,
) -> Result<Vec<ClipboardPreviewFileEntry>> {
    let paths = file_paths(&item.content, PREVIEW_FILE_ENTRY_LIMIT)?;
    let requests = paths
        .iter()
        .enumerate()
        .map(|(index, path)| FileIconRequest {
            path: path.clone(),
            file_types: item.file_types.clone(),
            index,
        })
        .collect::<Vec<_>>();
    let resolved = resolve_file_icon_paths(pool, supervisor, store, &requests).await?;
    let types = item
        .file_types
        .as_deref()
        .unwrap_or("")
        .split(',')
        .collect::<Vec<_>>();

    Ok(paths
        .iter()
        .enumerate()
        .map(|(index, path)| {
            let icon = &resolved[index];
            let is_dir = icon
                .is_dir
                .unwrap_or_else(|| types.get(index).copied() == Some("d"));
            ClipboardPreviewFileEntry {
                path: path.clone(),
                name: file_name(path),
                is_dir,
                is_image: !is_dir && is_image_path(path),
                exists: icon.exists,
                size: if is_dir { None } else { icon.size },
                icon_path: icon.icon_path.clone(),
            }
        })
        .collect())
}

fn file_paths(content: &str, limit: usize) -> Result<Vec<String>> {
    Ok(crate::clipboard::decode_file_paths(content)?
        .into_iter()
        .take(limit)
        .collect())
}

fn file_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::to_owned)
        .unwrap_or_else(|| path.to_owned())
}

fn count_file_paths(content: &str) -> Result<usize> {
    Ok(crate::clipboard::decode_file_paths(content)?.len())
}

fn attach_image_thumbnail_path(store: &ImageStore, item: &mut ClipboardItem) -> Result<()> {
    if item.kind != ClipboardKind::Image {
        return Ok(());
    }
    if ImageStore::validate_file_name(&item.content).is_err() {
        item.image_thumbnail_path = None;
        return Ok(());
    }

    let file_name = item.content.clone();
    let thumb_path = store.thumbnail_path(&file_name)?;
    item.image_thumbnail_path =
        if std::fs::symlink_metadata(&thumb_path).is_ok_and(|metadata| metadata.is_file()) {
            thumb_path.to_str().map(str::to_owned)
        } else {
            None
        };
    Ok(())
}

fn attach_source_app_icon_path(store: &AppIconStore, item: &mut ClipboardItem) {
    item.source_app_icon_path = item
        .source_app_icon_file
        .as_deref()
        .and_then(|name| store.icon_path(name).to_str().map(str::to_owned));
}

fn attach_color_preview(item: &mut ClipboardItem) {
    if item.sub_kind != Some(ClipboardSubKind::Color) {
        return;
    }
    let source = item.summary.as_deref().unwrap_or(&item.content);
    item.color_preview = crate::clipboard::sanitize_css_color(source);
}

pub(crate) fn redact_sensitive_list_item(item: &mut ClipboardItem, redact_sensitive: bool) {
    if !redact_sensitive || !item.is_sensitive || item.kind != ClipboardKind::Text {
        return;
    }
    if let Some(summary) = item.summary.as_mut() {
        *summary = mask_sensitive_text(summary);
    }
    item.color_preview = None;
}

pub(crate) fn mask_sensitive_text(text: &str) -> String {
    text.split('\n')
        .map(mask_sensitive_line)
        .collect::<Vec<_>>()
        .join("\n")
}

fn mask_sensitive_line(line: &str) -> String {
    const VISIBLE_EDGE_CHARS: usize = 4;
    const MAX_MASK_CHARS: usize = 8;

    let chars: Vec<char> = line.chars().collect();
    let len = chars.len();
    if len == 0 {
        return String::new();
    }
    if len <= VISIBLE_EDGE_CHARS * 2 {
        return "*".repeat(len);
    }

    let head = chars[..VISIBLE_EDGE_CHARS].iter().collect::<String>();
    let tail = chars[len - VISIBLE_EDGE_CHARS..].iter().collect::<String>();
    let mask_len = (len - VISIBLE_EDGE_CHARS * 2).min(MAX_MASK_CHARS);
    [head, "*".repeat(mask_len), tail].concat()
}

/// 判断文本是否非空且完全由 Unicode 空白字符构成。
fn is_whitespace_only(text: &str) -> bool {
    !text.is_empty() && text.chars().all(char::is_whitespace)
}

fn attach_display_created_at(item: &mut ClipboardItem, now: &DateTime<Local>) {
    let local = item.created_at.with_timezone(&Local);
    let today = now.date_naive() == local.date_naive();
    let same_year = now.year() == local.year();
    item.display_created_at = if today {
        local.format("%H:%M").to_string()
    } else if same_year {
        local.format("%m-%d %H:%M").to_string()
    } else {
        local.format("%Y-%m-%d %H:%M").to_string()
    };
}

pub(crate) fn compute_available_actions(item: &ClipboardItem) -> Vec<ClipboardAction> {
    let mut actions = Vec::with_capacity(10);
    actions.push(ClipboardAction::Paste);
    match item.kind {
        ClipboardKind::Text => actions.push(ClipboardAction::PasteAsPlainText),
        ClipboardKind::Files => actions.push(ClipboardAction::PasteAsPath),
        ClipboardKind::Image => {}
    }
    actions.push(ClipboardAction::Copy);
    if item.kind == ClipboardKind::Image {
        actions.push(ClipboardAction::SaveImage);
    }
    match item.sub_kind {
        Some(ClipboardSubKind::Url) => actions.push(ClipboardAction::OpenLink),
        Some(ClipboardSubKind::Email) => actions.push(ClipboardAction::SendEmail),
        _ => {}
    }
    let can_reveal =
        item.kind == ClipboardKind::Files || item.sub_kind == Some(ClipboardSubKind::Path);
    if can_reveal {
        actions.push(ClipboardAction::RevealInExplorer);
    }
    actions.push(ClipboardAction::ToggleFavorite);
    actions.push(ClipboardAction::TogglePinned);
    actions.push(ClipboardAction::EditNote);
    actions.push(ClipboardAction::Delete);
    actions
}

fn is_image_path(path: &str) -> bool {
    let Some(extension) = Path::new(path).extension().and_then(|value| value.to_str()) else {
        return false;
    };
    matches!(
        extension.to_ascii_lowercase().as_str(),
        "jpg"
            | "jpeg"
            | "png"
            | "webp"
            | "avif"
            | "gif"
            | "svg"
            | "bmp"
            | "ico"
            | "tif"
            | "tiff"
            | "heic"
            | "apng"
    )
}

fn path_to_string(path: &Path, label: &str) -> Result<String> {
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| AppError::Clipboard(format!("{label} is not valid utf-8")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text_item(content: &str) -> ClipboardItem {
        let now = Utc::now();
        ClipboardItem {
            id: "whitespace-preview".to_owned(),
            kind: ClipboardKind::Text,
            sub_kind: None,
            group_id: None,
            source_app_id: None,
            content: content.to_owned(),
            content_hash: crate::db::items::content_hash(ClipboardKind::Text, content),
            search_text: Some(content.to_owned()),
            summary: None,
            file_types: None,
            size: Some(content.len() as i64),
            width: None,
            height: None,
            use_count: 1,
            is_favorite: false,
            is_pinned: false,
            is_sensitive: false,
            platform: Platform::Windows,
            note: None,
            created_at: now,
            updated_at: now,
            source_app_name: None,
            source_app_icon_file: None,
            source_app_icon_path: None,
            image_thumbnail_path: None,
            file_entries: None,
            files_preview_kind: None,
            available_actions: Vec::new(),
            color_preview: None,
            display_created_at: String::new(),
        }
    }

    /// 走实际预览序列化路径，避免只验证内部字段而漏掉跨端命名或空值。
    async fn preview_json(item: ClipboardItem, redact_sensitive: bool) -> serde_json::Value {
        let pool = crate::db::test_support::memory_pool().await;
        let dir = tempfile::tempdir().unwrap();
        let context = ClipboardQueryContext {
            supervisor: &AppSupervisor::new(),
            image_store: &ImageStore::for_test(dir.path().to_owned()),
            app_icon_store: None,
            file_icon_store: &FileIconStore::for_test(dir.path().to_owned()),
        };
        let payload = build_clipboard_preview_payload(&pool, &context, item, redact_sensitive)
            .await
            .unwrap();

        serde_json::to_value(payload).unwrap()
    }

    #[tokio::test]
    async fn preview_uses_the_same_plain_text_across_formats_and_counts_unicode_scalars() {
        let plain = " # 周报🙂\r\ne\u{301}\t";
        for (sub_kind, content) in [
            (None, plain),
            (Some(ClipboardSubKind::Html), "<b>unrelated source</b>"),
            (Some(ClipboardSubKind::Rtf), r"{\rtf1 unrelated source}"),
        ] {
            let mut item = text_item(content);
            item.sub_kind = sub_kind;
            item.search_text = sub_kind.map(|_| plain.to_owned());
            let payload = preview_json(item, true).await;

            assert_eq!(payload["text"], plain);
            assert_eq!(payload["textState"], "plain");
            assert_eq!(payload["textCharCount"], 11);
            assert_eq!(payload["size"], content.len());
            assert_eq!(payload["subKind"], serde_json::json!(sub_kind));
            assert!(!payload.to_string().contains("unrelated source"));
        }
    }

    #[tokio::test]
    async fn preview_distinguishes_missing_rich_fallback_from_empty_plain_text() {
        for kind in [ClipboardSubKind::Html, ClipboardSubKind::Rtf] {
            for fallback in [None, Some(String::new())] {
                let mut item = text_item("private rich source");
                item.sub_kind = Some(kind);
                item.search_text = fallback;
                let payload = preview_json(item.clone(), true).await;

                assert_eq!(payload["text"], serde_json::Value::Null);
                assert_eq!(payload["textState"], "missing");
                assert_eq!(payload["textCharCount"], serde_json::Value::Null);
                assert!(!payload.to_string().contains("private rich source"));

                item.is_sensitive = true;
                let redacted = preview_json(item, true).await;
                assert_eq!(redacted["text"], serde_json::Value::Null);
                assert_eq!(redacted["textState"], "redacted");
                assert_eq!(redacted["subKind"], serde_json::Value::Null);
                assert_eq!(redacted["textCharCount"], serde_json::Value::Null);
                assert_eq!(redacted["size"], serde_json::Value::Null);
            }
        }

        let empty = preview_json(text_item(""), false).await;
        assert_eq!(empty["text"], "");
        assert_eq!(empty["textState"], "plain");
        assert_eq!(empty["textCharCount"], 0);
    }

    #[tokio::test]
    async fn preview_redaction_precedes_whitespace_and_hides_source_lengths_and_type() {
        let mut item = text_item("<p>different rich source</p>");
        item.sub_kind = Some(ClipboardSubKind::Html);
        item.search_text = Some("abcdefghij".to_owned());
        item.is_sensitive = true;

        let redacted = preview_json(item.clone(), true).await;
        assert_eq!(redacted["text"], "abcd**ghij");
        assert_eq!(redacted["textState"], "redacted");
        assert_eq!(redacted["subKind"], serde_json::Value::Null);
        assert_eq!(redacted["textCharCount"], serde_json::Value::Null);
        assert_eq!(redacted["size"], serde_json::Value::Null);
        assert!(!redacted.to_string().contains("different rich source"));

        let full = preview_json(item.clone(), false).await;
        assert_eq!(full["text"], "abcdefghij");
        assert_eq!(full["textState"], "plain");
        assert_eq!(full["isSensitive"], true);
        assert_eq!(full["subKind"], "html");
        assert_eq!(full["textCharCount"], 10);
        assert_eq!(full["size"], item.content.len());

        item.search_text = Some(" \t".to_owned());
        let whitespace = preview_json(item, true).await;
        assert_eq!(whitespace["text"], "**");
        assert_eq!(whitespace["textState"], "redacted");
    }

    #[tokio::test]
    async fn only_preview_candidates_report_an_original_name_using_actual_disk_size() {
        let pool = crate::db::test_support::memory_pool().await;
        let dir = tempfile::tempdir().unwrap();
        let context = ClipboardQueryContext {
            supervisor: &AppSupervisor::new(),
            image_store: &ImageStore::for_test(dir.path().to_owned()),
            app_icon_store: None,
            file_icon_store: &FileIconStore::for_test(dir.path().to_owned()),
        };
        let stored = context
            .image_store
            .store(&crate::clipboard::payload::ImagePayload {
                bytes: vec![0; 32],
                width: 1920,
                height: 1080,
            })
            .unwrap();
        let path = context.image_store.origin_path(&stored.file_name).unwrap();
        for (width, height, bytes, candidate) in [
            (Some(1920), Some(1080), 10_000_000, false),
            (Some(1080), Some(1920), 10_000_001, true),
            (Some(1081), Some(1920), 100, true),
            (None, Some(1080), 100, true),
            (Some(0), None, 100, true),
        ] {
            std::fs::OpenOptions::new()
                .write(true)
                .open(&path)
                .unwrap()
                .set_len(bytes)
                .unwrap();
            let mut item = text_item(&stored.file_name);
            item.kind = ClipboardKind::Image;
            item.width = width;
            item.height = height;
            item.size = Some(32);
            let payload = build_clipboard_preview_payload(&pool, &context, item, false)
                .await
                .unwrap();
            assert!(payload.image_exists);
            assert_eq!(payload.image_path.as_deref(), path.to_str());
            assert_eq!(payload.size, Some(32));
            assert_eq!(
                payload.preview_image_file.as_deref(),
                candidate.then_some(stored.file_name.as_str())
            );
            assert_eq!(
                serde_json::to_value(payload)
                    .unwrap()
                    .get("previewImageFile")
                    .is_some(),
                candidate
            );
        }
    }

    #[tokio::test]
    async fn preview_non_text_payloads_keep_size_and_serialize_null_text_fields() {
        for (kind, content) in [
            (ClipboardKind::Image, format!("{}.png", "a".repeat(64))),
            (ClipboardKind::Files, String::new()),
        ] {
            let mut item = text_item(&content);
            item.kind = kind;
            item.is_sensitive = true;
            let payload = preview_json(item, true).await;

            assert_eq!(payload["size"], content.len());
            for field in ["text", "textState", "textCharCount"] {
                assert_eq!(payload.get(field), Some(&serde_json::Value::Null));
            }
        }
    }

    #[tokio::test]
    async fn whitespace_preview_is_bounded_for_large_payloads() {
        let source = " ".repeat(4 * 1024 * 1024);
        let item = text_item(&source);

        let payload = preview_json(item, false).await;
        let preview = payload["text"].as_str().unwrap();

        assert_eq!(payload["textState"], "whitespace");
        assert_eq!(payload["textCharCount"], source.len());
        assert_eq!(
            preview.chars().count(),
            super::super::ingest::VISIBLE_WHITESPACE_MAX_CHARS
        );
        assert!(preview.ends_with('…'));
    }

    #[tokio::test]
    async fn whitespace_preview_uses_visible_symbols_for_rich_fallback() {
        let mut item = text_item("<p>not the fallback</p>");
        item.sub_kind = Some(ClipboardSubKind::Html);
        item.search_text = Some(" \t\n\u{00a0}".to_owned());

        let payload = preview_json(item, false).await;
        assert_eq!(payload["text"], "␠⇥↵⍽");
        assert_eq!(payload["textState"], "whitespace");
        assert_eq!(payload["textCharCount"], 4);
    }

    #[test]
    fn file_list_and_total_decode_versioned_and_legacy_content() {
        let encoded = crate::clipboard::encode_file_paths(&[
            "/tmp/first\nsecond.txt".to_owned(),
            "/tmp/other".to_owned(),
        ]);

        assert_eq!(
            file_paths(&encoded, 1).unwrap(),
            vec!["/tmp/first\nsecond.txt"]
        );
        assert_eq!(count_file_paths(&encoded).unwrap(), 2);
        assert_eq!(
            file_paths("/tmp/first\n/tmp/other", 64).unwrap(),
            vec!["/tmp/first", "/tmp/other"]
        );
        assert_eq!(count_file_paths("/tmp/first\n/tmp/other").unwrap(), 2);
    }

    #[test]
    fn file_list_reports_broken_versioned_content() {
        let content = "\0recopaste-files-v1\0[broken";

        assert!(file_paths(content, 64).is_err());
        assert!(count_file_paths(content).is_err());
    }

    #[tokio::test]
    async fn merge_repairs_changed_icon_hash_without_persisting_running_apps() {
        let pool = crate::db::test_support::memory_pool().await;
        let dir = tempfile::tempdir().unwrap();
        let store = AppIconStore::for_test(dir.path().join("app-icons"));
        let old = store.store(b"old").unwrap();
        let next = store.store(b"new").unwrap();
        let now = chrono::Utc::now();
        let known = ClipboardApp {
            id: "known".into(),
            name: "Saved".into(),
            icon_file: Some(old.clone()),
            platform: Platform::Windows,
            created_at: now,
            updated_at: now,
        };
        crate::db::apps::upsert_app(&pool, &known).await.unwrap();
        std::fs::remove_file(store.icon_path(&old)).unwrap();
        let running = ClipboardApp {
            name: "Running".into(),
            icon_file: Some(next.clone()),
            ..known.clone()
        };
        let temporary = ClipboardApp {
            id: "temporary".into(),
            ..running.clone()
        };
        let views = merge_clipboard_apps(&pool, &store, vec![known], vec![running, temporary])
            .await
            .unwrap();
        assert_eq!(views.len(), 2);
        let repaired = views.iter().find(|app| app.id == "known").unwrap();
        assert_eq!(repaired.name, "Saved");
        assert_eq!(repaired.icon_file.as_ref(), Some(&next));
        let saved = crate::db::apps::list_all_apps(&pool).await.unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].icon_file.as_ref(), Some(&next));
    }

    use std::path::Path;

    #[test]
    fn cache_key_uses_file_type_and_metadata_with_existing_rules() {
        assert_eq!(
            file_icon_cache_key(Path::new("folder"), Some("d"), 0, Some(false)),
            DIR_CACHE_KEY
        );
        assert_eq!(
            file_icon_cache_key(Path::new("folder"), Some("f"), 0, Some(true)),
            DIR_CACHE_KEY
        );
        assert_eq!(
            file_icon_cache_key(Path::new("report.PDF"), Some("f"), 0, Some(false)),
            ".pdf"
        );
        assert_eq!(
            file_icon_cache_key(Path::new("Makefile"), None, 0, None),
            "Makefile"
        );
    }

    #[tokio::test]
    async fn list_files_returns_names_without_starting_disk_work() {
        let pool = crate::db::test_support::memory_pool().await;
        let mut item = text_item("missing.png\nother.pdf");
        item.kind = ClipboardKind::Files;
        crate::db::items::insert_item(&pool, &item).await.unwrap();
        let supervisor = AppSupervisor::new();
        supervisor.request_shutdown();
        let icons = FileIconStore::for_test(PathBuf::new());
        let context = ClipboardQueryContext {
            supervisor: &supervisor,
            image_store: &ImageStore::for_test(PathBuf::new()),
            app_icon_store: None,
            file_icon_store: &icons,
        };
        let page = list_clipboard_items(&pool, &context, &ClipboardItemQuery::default(), 1, false)
            .await
            .unwrap();
        let row = &page.list[0];
        let entries = row.file_entries.as_ref().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "missing.png");
        assert_eq!(entries[0].exists, None);
        assert_eq!(row.files_preview_kind, Some(FilesPreviewKind::List));

        let details = resolve_list_files(
            &pool,
            &AppSupervisor::new(),
            &icons,
            &[item.id, "deleted".into()],
            1,
        )
        .await
        .unwrap();
        assert_eq!(details.len(), 1);
        assert_eq!(details[0].file_entries[0].exists, Some(false));
        assert_eq!(details[0].files_preview_kind, FilesPreviewKind::List);
    }

    #[tokio::test]
    async fn failed_icon_only_suppresses_the_attempted_path() {
        let pool = crate::db::test_support::memory_pool().await;
        let icons = FileIconStore::for_test(PathBuf::new());
        let supervisor = AppSupervisor::new();
        let requests = ["src/lib.rs", "src/main.rs"].map(|name| FileIconRequest {
            path: Path::new(env!("CARGO_MANIFEST_DIR"))
                .join(name)
                .to_string_lossy()
                .into_owned(),
            file_types: None,
            index: 0,
        });
        let result = resolve_file_icons_with(&pool, &supervisor, &icons, &requests, |path| {
            assert!(path.ends_with("lib.rs"));
            None
        })
        .await
        .unwrap();
        assert!(result
            .iter()
            .all(|entry| entry.exists && entry.icon_path.is_none()));
        let suppressed = || {
            icons.suppressed_extraction_paths(requests.iter().map(|request| request.path.as_str()))
        };
        assert_eq!(suppressed(), HashSet::from([requests[0].path.clone()]));
        resolve_file_icons_with(&pool, &supervisor, &icons, &requests[1..], |path| {
            assert!(path.ends_with("main.rs"));
            None
        })
        .await
        .unwrap();
        assert_eq!(suppressed().len(), 2);
    }

    #[test]
    fn icon_extraction_plan_deduplicates_cached_and_missing_entries() {
        let requests = vec![
            FileIconRequest {
                path: "cooling-down.pdf".to_owned(),
                file_types: None,
                index: 0,
            },
            FileIconRequest {
                path: "first.pdf".to_owned(),
                file_types: None,
                index: 0,
            },
            FileIconRequest {
                path: "second.pdf".to_owned(),
                file_types: None,
                index: 0,
            },
            FileIconRequest {
                path: "third.exe".to_owned(),
                file_types: None,
                index: 0,
            },
            FileIconRequest {
                path: "missing.pdf".to_owned(),
                file_types: None,
                index: 0,
            },
        ];
        let metadata = vec![
            FilePathMetadata {
                exists: true,
                is_dir: Some(false),
                size: Some(1),
            },
            FilePathMetadata {
                exists: true,
                is_dir: Some(false),
                size: Some(1),
            },
            FilePathMetadata {
                exists: true,
                is_dir: Some(false),
                size: Some(1),
            },
            FilePathMetadata {
                exists: true,
                is_dir: Some(false),
                size: Some(1),
            },
            FilePathMetadata {
                exists: false,
                is_dir: None,
                size: None,
            },
        ];
        let cache_keys = vec![
            ".pdf".to_owned(),
            ".pdf".to_owned(),
            ".pdf".to_owned(),
            "third.exe".to_owned(),
            ".pdf".to_owned(),
        ];
        let cached_icons = HashMap::from([(String::from("third.exe"), String::from("cached.png"))]);
        let suppressed_paths = HashSet::from(["cooling-down.pdf".to_owned()]);

        let plan = build_icon_extraction_plan(
            &requests,
            &metadata,
            &cache_keys,
            &cached_icons,
            &suppressed_paths,
        );

        assert_eq!(plan.len(), 1);
        assert_eq!(plan[0].cache_key, ".pdf");
        assert_eq!(plan[0].path, Path::new("first.pdf"));
    }
}
