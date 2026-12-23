//! Clipboard query service: database reads plus the view models and resources returned over IPC.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use anyhow::Context;
use chrono::{DateTime, Datelike, Local, Utc};
use serde::Serialize;
use sqlx::{QueryBuilder, Sqlite, SqlitePool};

use crate::clipboard::{AppIconStore, FileIconStore, ImageStore, DIR_CACHE_KEY};
use crate::core::{AppError, Result};
use crate::db::models::{
    ClipboardAction, ClipboardApp, ClipboardItem, ClipboardItemPage, ClipboardItemQuery,
    ClipboardKind, ClipboardSubKind, FileEntry, FilesPreviewKind, Platform,
};

const PREVIEW_FILE_ENTRY_LIMIT: usize = 64;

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

/// 预览窗口专用 payload：只暴露 Content Viewer 渲染所需的归一化字段。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardPreviewPayload {
    pub id: String,
    pub kind: ClipboardKind,
    pub sub_kind: Option<ClipboardSubKind>,
    pub updated_at: DateTime<Utc>,
    /// 预览窗口展示用纯文本。HTML / RTF 条目返回 `search_text`，不返回富文本源。
    pub text: Option<String>,
    pub image_path: Option<String>,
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
    image_store: &ImageStore,
    app_icon_store: &AppIconStore,
    file_icon_store: &FileIconStore,
    query: &ClipboardItemQuery,
    file_entry_limit: usize,
    redact_sensitive: bool,
) -> Result<ClipboardItemPage> {
    let (mut items, total, has_more) = crate::db::items::query_items_page(pool, query).await?;
    let now = Local::now();

    for item in &mut items {
        attach_image_thumbnail_path(image_store, item)?;
        attach_source_app_icon_path(app_icon_store, item);
    }
    attach_file_entries(pool, file_icon_store, &mut items, file_entry_limit).await?;

    for item in &mut items {
        attach_color_preview(item);
        attach_display_created_at(item, &now);
        redact_sensitive_list_item(item, redact_sensitive);
        item.available_actions = compute_available_actions(item);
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
    image_store: &ImageStore,
    app_icon_store: &AppIconStore,
    file_icon_store: &FileIconStore,
    item: &mut ClipboardItem,
    file_entry_limit: usize,
    redact_sensitive: bool,
) -> Result<()> {
    attach_image_thumbnail_path(image_store, item)?;
    attach_source_app_icon_path(app_icon_store, item);
    attach_file_entries(
        pool,
        file_icon_store,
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
    image_store: &ImageStore,
    file_icon_store: &FileIconStore,
    item: ClipboardItem,
    redact_sensitive: bool,
) -> Result<ClipboardPreviewPayload> {
    let mut text = None;
    let mut image_path = None;
    let mut image_exists = false;
    let mut files = Vec::new();
    let mut total_files = 0;

    match item.kind {
        ClipboardKind::Text => {
            text = Some(preview_text(&item, redact_sensitive));
        }
        ClipboardKind::Image => {
            let path = image_store.origin_path(&item.content)?;
            image_exists = path.exists();
            image_path = Some(path_to_string(&path, "image path")?);
        }
        ClipboardKind::Files => {
            total_files = count_file_paths(&item.content)?;
            files = build_preview_file_entries(pool, file_icon_store, &item).await?;
        }
    }
    let preview_sub_kind = preview_sub_kind(&item, redact_sensitive);

    Ok(ClipboardPreviewPayload {
        id: item.id,
        kind: item.kind,
        sub_kind: preview_sub_kind,
        updated_at: item.updated_at,
        text,
        image_path,
        image_width: item.width,
        image_height: item.height,
        size: item.size,
        is_sensitive: item.is_sensitive,
        image_exists,
        files,
        total_files,
    })
}

/// 批量解析一组文件 icon。先收集同页文件的 metadata 并一次查询 cache，再按原有顺序预热 miss。
pub(crate) async fn resolve_file_icon_path(
    pool: &SqlitePool,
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
    let mut resolved = resolve_file_icon_paths(pool, file_icon_store, &requests).await?;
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

async fn resolve_file_icon_paths(
    pool: &SqlitePool,
    file_icon_store: &FileIconStore,
    requests: &[FileIconRequest],
) -> Result<Vec<FileIconResolution>> {
    if requests.is_empty() {
        return Ok(Vec::new());
    }

    let paths = requests
        .iter()
        .map(|request| PathBuf::from(&request.path))
        .collect::<Vec<_>>();
    let metadata = tauri::async_runtime::spawn_blocking(move || {
        paths
            .iter()
            .map(|path| match path.metadata() {
                Ok(metadata) => FilePathMetadata {
                    exists: true,
                    is_dir: Some(metadata.is_dir()),
                    size: Some(metadata.len() as i64),
                },
                Err(_) => FilePathMetadata {
                    exists: false,
                    is_dir: None,
                    size: None,
                },
            })
            .collect::<Vec<_>>()
    })
    .await
    .map_err(|err| AppError::Clipboard(format!("file metadata task join failed: {err}")))?;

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
    let mut resolved = Vec::with_capacity(requests.len());

    for ((request, metadata), cache_key) in requests.iter().zip(metadata).zip(cache_keys) {
        if let Some(icon_file) = cached_icons.get(&cache_key) {
            let icon_path = file_icon_store.icon_path(icon_file);
            if icon_path.exists() {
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

        let path_for_extract = PathBuf::from(&request.path);
        let png_bytes = tauri::async_runtime::spawn_blocking(move || {
            crate::clipboard::icon_png(&path_for_extract, None)
        })
        .await
        .map_err(|err| AppError::Clipboard(format!("icon extract task join failed: {err}")))?;

        let Some(png) = png_bytes else {
            resolved.push(FileIconResolution {
                icon_path: None,
                exists: true,
                is_dir: metadata.is_dir,
                size: metadata.size,
            });
            continue;
        };

        let icon_file = file_icon_store.store(&png)?;
        crate::db::file_icons::upsert_icon(pool, &cache_key, platform, &icon_file).await?;
        let icon_path = file_icon_store.icon_path(&icon_file);
        cached_icons.insert(cache_key, icon_file);
        resolved.push(FileIconResolution {
            icon_path: icon_path.to_str().map(str::to_owned),
            exists: true,
            is_dir: metadata.is_dir,
            size: metadata.size,
        });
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

async fn attach_file_entries(
    pool: &SqlitePool,
    store: &FileIconStore,
    items: &mut [ClipboardItem],
    limit: usize,
) -> Result<()> {
    let mut requests = Vec::new();
    let mut item_request_ranges = Vec::with_capacity(items.len());

    for item in items.iter() {
        let start = requests.len();
        if item.kind == ClipboardKind::Files {
            let paths = file_paths(&item.content, limit)?;
            for (index, path) in paths.iter().enumerate() {
                requests.push(FileIconRequest {
                    path: path.clone(),
                    file_types: item.file_types.clone(),
                    index,
                });
            }
        }
        item_request_ranges.push(start..requests.len());
    }

    let resolved = resolve_file_icon_paths(pool, store, &requests).await?;
    for (item, range) in items.iter_mut().zip(item_request_ranges) {
        if item.kind != ClipboardKind::Files || range.is_empty() {
            continue;
        }

        let paths = file_paths(&item.content, limit)?;
        let types = item
            .file_types
            .as_deref()
            .unwrap_or("")
            .split(',')
            .collect::<Vec<_>>();
        let mut entries = Vec::with_capacity(paths.len());
        for (offset, path) in paths.iter().enumerate() {
            let icon = &resolved[range.start + offset];
            let is_dir = types.get(offset).copied() == Some("d");
            entries.push(FileEntry {
                path: path.clone(),
                name: file_name(path),
                is_dir,
                is_image: !is_dir && is_image_path(path),
                exists: icon.exists,
                icon_path: icon.icon_path.clone(),
            });
        }

        item.file_entries = Some(entries);
        item.files_preview_kind = Some(match item.file_entries.as_deref() {
            Some([only]) if only.is_image && only.exists => FilesPreviewKind::ImagePreview,
            _ => FilesPreviewKind::List,
        });
    }
    Ok(())
}

async fn build_preview_file_entries(
    pool: &SqlitePool,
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
    let resolved = resolve_file_icon_paths(pool, store, &requests).await?;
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

pub(crate) fn preview_sub_kind(
    item: &ClipboardItem,
    redact_sensitive: bool,
) -> Option<ClipboardSubKind> {
    if redact_sensitive && item.is_sensitive && item.kind == ClipboardKind::Text {
        return None;
    }
    item.sub_kind
}

pub(crate) fn preview_text(item: &ClipboardItem, redact_sensitive: bool) -> String {
    let source = match item.sub_kind {
        Some(ClipboardSubKind::Html | ClipboardSubKind::Rtf) => {
            item.search_text.as_deref().unwrap_or(&item.content)
        }
        _ => &item.content,
    };

    if is_whitespace_only(source) {
        return super::ingest::visible_whitespace_symbols(
            source,
            super::ingest::VISIBLE_WHITESPACE_MAX_CHARS,
        );
    }

    if redact_sensitive && item.is_sensitive {
        return mask_sensitive_text(source);
    }

    source.to_owned()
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

    #[test]
    fn whitespace_preview_is_bounded_for_large_payloads() {
        let source = " ".repeat(4 * 1024 * 1024);
        let item = text_item(&source);

        let preview = preview_text(&item, false);

        assert_eq!(
            preview.chars().count(),
            super::super::ingest::VISIBLE_WHITESPACE_MAX_CHARS
        );
        assert!(preview.ends_with('…'));
        assert_eq!(item.content, source);
    }

    #[test]
    fn whitespace_preview_uses_visible_symbols_when_short() {
        let item = text_item(" \t\n");

        assert_eq!(preview_text(&item, false), "␠⇥↵");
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
}
