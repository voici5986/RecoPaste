use anyhow::Context;
use blake3::Hasher;
use chrono::{DateTime, Utc};
use sqlx::{QueryBuilder, Sqlite, SqlitePool};
use std::time::Instant;

use crate::core::Result;
use crate::db::models::{ClipboardGroupFilter, ClipboardItem, ClipboardItemQuery, ClipboardKind};

const PERFORMANCE_INFO_THRESHOLD_MS: u128 = 100;
const SELECT_ITEM: &str = "SELECT id, kind, sub_kind, group_id, source_app_id, content, \
     content_hash, search_text, summary, file_types, size, width, height, use_count, is_favorite, is_pinned, \
     is_sensitive, platform, note, created_at, updated_at FROM clipboard_items";

/// 列表/单条刷新场景的精简 SELECT：text 类型条目的 `content` 与 `search_text` 一律置空，
/// 由前端用 `summary` 渲染。HTML/RTF/长纯文本可能很大（用户复制整段文档），
/// 整段过 IPC + 进 DOM 是这条链路最昂贵的一环；image/files 的 content 是
/// 文件名 / 路径列表，保留原值。预览/写回走 [`find_item_by_id`] 拿完整 content。
///
/// LEFT JOIN `clipboard_apps` 顺带把来源应用名 / 图标文件名带回，前端直接渲染，
/// 不再额外发 list_clipboard_apps + get_clipboard_app_icon_path 请求。
const LIST_SELECT_ITEM: &str = "SELECT clipboard_items.id, clipboard_items.kind, \
     clipboard_items.sub_kind, clipboard_items.group_id, clipboard_items.source_app_id, \
     CASE WHEN clipboard_items.kind = 'text' THEN '' ELSE clipboard_items.content END AS content, \
     clipboard_items.content_hash, \
     CASE WHEN clipboard_items.kind = 'text' THEN NULL ELSE clipboard_items.search_text END AS search_text, \
     clipboard_items.summary, clipboard_items.file_types, clipboard_items.size, \
     clipboard_items.width, clipboard_items.height, clipboard_items.use_count, \
     clipboard_items.is_favorite, clipboard_items.is_pinned, \
     clipboard_items.is_sensitive, \
     clipboard_items.platform, clipboard_items.note, \
     clipboard_items.created_at, clipboard_items.updated_at, \
     clipboard_apps.name AS source_app_name, \
     clipboard_apps.icon_file AS source_app_icon_file \
     FROM clipboard_items \
     LEFT JOIN clipboard_apps ON clipboard_apps.id = clipboard_items.source_app_id";

/// 入库去重的结果：`id` 为生效行的主键（命中时是已有行，未命中时是新插入行），
/// `deduplicated` 表示是否命中了已有内容（命中则只 `use_count + 1` 未插入新行）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpsertResult {
    pub id: String,
    pub deduplicated: bool,
}

/// 计算去重指纹：`blake3("<kind>:<content>")`。
/// 加 `kind` 前缀，避免 text 与 files 恰好同串内容被误判为重复。
/// text 直接哈希内容串即可；image/files 的 `content` 是落盘引用/路径，
/// 调用方持有原始字节时可改为对原始内容字节哈希后写入 `content_hash`。
pub fn content_hash(kind: ClipboardKind, content: &str) -> String {
    let mut hasher = Hasher::new();
    hasher.update(kind_tag(kind).as_bytes());
    hasher.update(b":");
    hasher.update(content.as_bytes());
    hasher.finalize().to_hex().to_string()
}

fn kind_tag(kind: ClipboardKind) -> &'static str {
    match kind {
        ClipboardKind::Text => "text",
        ClipboardKind::Image => "image",
        ClipboardKind::Files => "files",
    }
}

/// 入库主入口：按 `item.content_hash` 原子去重。
///
/// 唯一索引与单条 `INSERT ... ON CONFLICT DO UPDATE` 共同保证并发监听下
/// 不会产生重复行，也不会丢失 `use_count` 增量。
pub async fn upsert_item(pool: &SqlitePool, item: &ClipboardItem) -> Result<UpsertResult> {
    let now = Utc::now();
    let effective_id: String = sqlx::query_scalar(
        "INSERT INTO clipboard_items \
         (id, kind, sub_kind, group_id, source_app_id, content, content_hash, search_text, \
          summary, file_types, size, width, height, use_count, is_favorite, is_pinned, is_sensitive, platform, note, \
          created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT(content_hash) DO UPDATE \
         SET use_count = clipboard_items.use_count + 1, updated_at = excluded.updated_at \
         RETURNING id",
    )
    .bind(item.id.as_str())
    .bind(item.kind)
    .bind(item.sub_kind)
    .bind(item.group_id.as_deref())
    .bind(item.source_app_id.as_deref())
    .bind(item.content.as_str())
    .bind(item.content_hash.as_str())
    .bind(item.search_text.as_deref())
    .bind(item.summary.as_deref())
    .bind(item.file_types.as_deref())
    .bind(item.size)
    .bind(item.width)
    .bind(item.height)
    .bind(item.use_count)
    .bind(item.is_favorite)
    .bind(item.is_pinned)
    .bind(item.is_sensitive)
    .bind(item.platform)
    .bind(item.note.as_deref())
    .bind(item.created_at)
    .bind(now)
    .fetch_one(pool)
    .await
    .context("failed to atomically upsert clipboard item")?;

    Ok(UpsertResult {
        deduplicated: effective_id != item.id,
        id: effective_id,
    })
}

/// 按 `content_hash` 查最近一条同内容记录（命中唯一索引）。
#[cfg(test)]
pub async fn find_item_by_content_hash(
    pool: &SqlitePool,
    hash: &str,
) -> Result<Option<ClipboardItem>> {
    let mut qb: QueryBuilder<Sqlite> = QueryBuilder::new(SELECT_ITEM);
    qb.push(" WHERE content_hash = ")
        .push_bind(hash.to_owned())
        .push(" ORDER BY created_at DESC LIMIT 1");

    let item = qb
        .build_query_as::<ClipboardItem>()
        .fetch_optional(pool)
        .await
        .context("failed to find clipboard item by content_hash")?;
    Ok(item)
}

/// 插入一条剪贴板记录（不做去重；去重请走 [`upsert_item`]）。
#[cfg(test)]
pub async fn insert_item(pool: &SqlitePool, item: &ClipboardItem) -> Result<()> {
    sqlx::query(
        "INSERT INTO clipboard_items \
         (id, kind, sub_kind, group_id, source_app_id, content, content_hash, search_text, \
          summary, file_types, size, width, height, use_count, is_favorite, is_pinned, is_sensitive, platform, note, \
          created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(item.id.as_str())
    .bind(item.kind)
    .bind(item.sub_kind)
    .bind(item.group_id.as_deref())
    .bind(item.source_app_id.as_deref())
    .bind(item.content.as_str())
    .bind(item.content_hash.as_str())
    .bind(item.search_text.as_deref())
    .bind(item.summary.as_deref())
    .bind(item.file_types.as_deref())
    .bind(item.size)
    .bind(item.width)
    .bind(item.height)
    .bind(item.use_count)
    .bind(item.is_favorite)
    .bind(item.is_pinned)
    .bind(item.is_sensitive)
    .bind(item.platform)
    .bind(item.note.as_deref())
    .bind(item.created_at)
    .bind(item.updated_at)
    .execute(pool)
    .await
    .context("failed to insert clipboard item")?;
    Ok(())
}

/// 仅返回项的轻量查询：生产路径走 [`query_items_page`]（可选返回 total），
/// 本函数留给单元测试做断言。
#[cfg(test)]
pub async fn query_items(pool: &SqlitePool, q: &ClipboardItemQuery) -> Result<Vec<ClipboardItem>> {
    let (items, _) =
        fetch_items(pool, q, KeywordFilter::from_keyword(q.keyword.as_deref())).await?;
    Ok(items)
}

/// 查询一页并按需统计总数；lookahead 行只用于计算 `has_more`，不会返回给调用方。
/// `keyword` 按字符长度分流：≥3 走 FTS5（trigram 分词），1–2 走 `LIKE '%kw%'`
/// （兜底短词；trigram 索引最短 3 字符，对 1–2 字符词永远 0 命中）。
pub async fn query_items_page(
    pool: &SqlitePool,
    q: &ClipboardItemQuery,
) -> Result<(Vec<ClipboardItem>, Option<i64>, bool)> {
    let keyword = KeywordFilter::from_keyword(q.keyword.as_deref());
    if q.include_total && q.limit <= 0 && q.offset == 0 && q.after.is_none() {
        let total = fetch_items_count(pool, q, keyword).await?;
        return Ok((Vec::new(), Some(total), total > 0));
    }

    let (items, total) = if q.include_total {
        let (items, total) = tokio::try_join!(
            fetch_items(pool, q, keyword.clone()),
            fetch_items_count(pool, q, keyword),
        )?;
        (items, Some(total))
    } else {
        (fetch_items(pool, q, keyword).await?, None)
    };
    let (items, has_more) = items;
    Ok((items, total, has_more))
}

/// 按 `id` 查找单条记录，不存在时返回 `None`。
pub async fn find_item_by_id(pool: &SqlitePool, id: &str) -> Result<Option<ClipboardItem>> {
    let mut qb: QueryBuilder<Sqlite> = QueryBuilder::new(SELECT_ITEM);
    qb.push(" WHERE id = ").push_bind(id.to_owned());

    let item = qb
        .build_query_as::<ClipboardItem>()
        .fetch_optional(pool)
        .await
        .context("failed to find clipboard item by id")?;
    Ok(item)
}

/// 查询单条记录的版本时间戳，预览状态使用它避免依赖滞后的列表快照。
pub async fn find_item_updated_at_by_id(
    pool: &SqlitePool,
    id: &str,
) -> Result<Option<DateTime<Utc>>> {
    let updated_at: Option<DateTime<Utc>> =
        sqlx::query_scalar("SELECT updated_at FROM clipboard_items WHERE id = ?")
            .bind(id)
            .fetch_optional(pool)
            .await
            .context("failed to find clipboard item version by id")?;

    Ok(updated_at)
}

/// 按可见行 ID 一次取回文件记录，不接受前端提供的磁盘路径。
pub(crate) async fn find_file_items_for_list(
    pool: &SqlitePool,
    ids: &[String],
) -> Result<Vec<ClipboardItem>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut qb = QueryBuilder::<Sqlite>::new(LIST_SELECT_ITEM);
    qb.push(" WHERE clipboard_items.kind = 'files' AND clipboard_items.id IN (");
    let mut values = qb.separated(", ");
    for id in ids {
        values.push_bind(id);
    }
    values.push_unseparated(")");
    Ok(qb
        .build_query_as()
        .fetch_all(pool)
        .await
        .context("failed to load file rows")?)
}

/// 按 `id` 查找单条记录的「列表视图」副本——与 [`fetch_items`] 走同款 [`LIST_SELECT_ITEM`] 裁剪：
/// text 类型条目的 `content` / `search_text` 一律置空，由前端用 `summary` 渲染。
/// 供前端响应 `clipboard://updated` 事件时按 id 拉取使用，避免事件驱动刷新整页 refetch
/// 时回传整段 HTML/RTF。需要完整 `content` 的写回 / 预览路径请走 [`find_item_by_id`]。
pub async fn find_item_for_list_by_id(
    pool: &SqlitePool,
    id: &str,
) -> Result<Option<ClipboardItem>> {
    let mut qb: QueryBuilder<Sqlite> = QueryBuilder::new(LIST_SELECT_ITEM);
    qb.push(" WHERE clipboard_items.id = ")
        .push_bind(id.to_owned());

    let item = qb
        .build_query_as::<ClipboardItem>()
        .fetch_optional(pool)
        .await
        .context("failed to find clipboard item (list view) by id")?;
    Ok(item)
}

/// 翻转 `is_favorite`（收藏 / 取消收藏），返回翻转后的新状态。
pub async fn toggle_item_favorite(pool: &SqlitePool, id: &str) -> Result<bool> {
    let new_value: bool = sqlx::query_scalar(
        "UPDATE clipboard_items SET is_favorite = NOT is_favorite WHERE id = ? RETURNING is_favorite",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .context("failed to toggle clipboard item favorite")?;
    Ok(new_value)
}

/// 幂等地将 `is_favorite` 置为 true（已收藏的无变化）。auto-favorite 场景用。
pub async fn mark_item_favorite(pool: &SqlitePool, id: &str) -> Result<()> {
    sqlx::query("UPDATE clipboard_items SET is_favorite = 1 WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await
        .context("failed to mark clipboard item favorite")?;
    Ok(())
}

/// 翻转 `is_pinned`（置顶 / 取消置顶），返回翻转后的新状态。
pub async fn toggle_item_pinned(pool: &SqlitePool, id: &str) -> Result<bool> {
    let new_value: bool = sqlx::query_scalar(
        "UPDATE clipboard_items SET is_pinned = NOT is_pinned WHERE id = ? RETURNING is_pinned",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .context("failed to toggle clipboard item pinned")?;
    Ok(new_value)
}

/// 更新备注，传 `None` 清空备注。
pub async fn update_item_note(pool: &SqlitePool, id: &str, note: Option<&str>) -> Result<()> {
    sqlx::query("UPDATE clipboard_items SET note = ? WHERE id = ?")
        .bind(note)
        .bind(id)
        .execute(pool)
        .await
        .context("failed to update clipboard item note")?;
    Ok(())
}

/// 更新条目所属分组；不刷新 `updated_at`，避免污染最近使用排序。
pub async fn update_item_group(pool: &SqlitePool, id: &str, group_id: Option<&str>) -> Result<()> {
    sqlx::query("UPDATE clipboard_items SET group_id = ? WHERE id = ?")
        .bind(group_id)
        .bind(id)
        .execute(pool)
        .await
        .context("failed to update clipboard item group")?;
    Ok(())
}

/// `use_count + 1` 并刷新 `updated_at`（命中去重时复用）。
pub async fn increment_item_use_count(pool: &SqlitePool, id: &str) -> Result<()> {
    sqlx::query(
        "UPDATE clipboard_items SET use_count = use_count + 1, updated_at = ? WHERE id = ?",
    )
    .bind(Utc::now())
    .bind(id)
    .execute(pool)
    .await
    .context("failed to increment clipboard item use_count")?;
    Ok(())
}

/// 删除单条记录。若删除的是图片记录，返回其落盘文件名（`<hash>.png`），供调用方删图；
/// 否则返回 `None`。记录不存在时也返回 `None`。
///
/// image 去重指纹源自 PNG 字节、落盘文件名即字节哈希，故库里同图至多一行，
/// 删行后该文件必为孤儿，调用方可直接删，无需引用计数。
pub async fn delete_item(pool: &SqlitePool, id: &str) -> Result<Option<String>> {
    let row = sqlx::query_as::<_, (ClipboardKind, String)>(
        "DELETE FROM clipboard_items WHERE id = ? RETURNING kind, content",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
    .context("failed to delete clipboard item")?;
    Ok(row.and_then(|(kind, content)| image_file_name(kind, content)))
}

/// 取被删行里需要连带删除的图片文件名：kind 为 image 时 `content` 即文件名，否则 `None`。
fn image_file_name(kind: ClipboardKind, content: String) -> Option<String> {
    (kind == ClipboardKind::Image).then_some(content)
}

/// 批量删除，返回实际删除行数；`ids` 为空时不发查询。
#[allow(dead_code)]
pub async fn delete_items(pool: &SqlitePool, ids: &[String]) -> Result<u64> {
    if ids.is_empty() {
        return Ok(0);
    }

    let mut qb: QueryBuilder<Sqlite> =
        QueryBuilder::new("DELETE FROM clipboard_items WHERE id IN (");
    let mut separated = qb.separated(", ");
    for id in ids {
        separated.push_bind(id);
    }
    qb.push(")");

    let result = qb
        .build()
        .execute(pool)
        .await
        .context("failed to delete clipboard items")?;
    Ok(result.rows_affected())
}

/// 历史清理的结果：删除行数 + 其中图片记录的落盘文件名（供调用方删图）。
#[derive(Debug, Default)]
pub struct CleanupOutcome {
    pub removed: u64,
    pub image_files: Vec<String>,
}

/// 查询仍被 image 历史记录引用的图片文件名。
pub(crate) async fn referenced_image_files(
    pool: &SqlitePool,
) -> Result<std::collections::HashSet<String>> {
    let rows =
        sqlx::query_scalar::<_, String>("SELECT content FROM clipboard_items WHERE kind = 'image'")
            .fetch_all(pool)
            .await
            .context("failed to query referenced image files")?;

    Ok(rows.into_iter().collect())
}

/// 读取同事务维护的普通记录数，额度以内无需获取维护锁。
pub async fn history_over_limit(pool: &SqlitePool, max: u32) -> Result<bool> {
    Ok(
        sqlx::query_scalar("SELECT regular_count > ? FROM clipboard_history_stats WHERE id = 1")
            .bind(i64::from(max))
            .fetch_one(pool)
            .await
            .context("check history limit")?,
    )
}

/// 历史清理：按「最近使用时间下限」和「最大条数」删除条目；置顶 / 收藏项一律保留。
/// 返回删除行数与被删图片的文件名。`older_than = None` 跳过时长清理；`max_count = None` 或 `Some(0)` 跳过条数清理。
pub async fn cleanup_history(
    pool: &SqlitePool,
    older_than: Option<chrono::DateTime<chrono::Utc>>,
    max_count: Option<u32>,
) -> Result<CleanupOutcome> {
    let mut outcome = CleanupOutcome::default();
    let mut transaction = pool
        .begin()
        .await
        .context("failed to begin history cleanup")?;

    if let Some(cutoff) = older_than {
        let rows = sqlx::query_as::<_, (ClipboardKind, String)>(
            "DELETE FROM clipboard_items \
             WHERE is_pinned = 0 AND is_favorite = 0 AND updated_at < ? \
             RETURNING kind, CASE WHEN kind = 'image' THEN content ELSE '' END",
        )
        .bind(cutoff)
        .fetch_all(&mut *transaction)
        .await
        .context("failed to cleanup clipboard items by retention")?;
        absorb_deleted(&mut outcome, rows);
    }

    if let Some(max) = max_count.filter(|n| *n > 0) {
        // 使用过期清理后的计数，反向读取排序索引。负 LIMIT 会删除全部，必须截到零。
        let rows = sqlx::query_as::<_, (ClipboardKind, String)>(
            "DELETE FROM clipboard_items WHERE id IN ( \
                 SELECT id FROM clipboard_items \
                 WHERE is_pinned = 0 AND is_favorite = 0 \
                 ORDER BY updated_at ASC, created_at ASC, id ASC \
                 LIMIT (SELECT MAX(regular_count - ?, 0) FROM clipboard_history_stats WHERE id = 1) \
             ) \
             RETURNING kind, CASE WHEN kind = 'image' THEN content ELSE '' END",
        )
        .bind(max as i64)
        .fetch_all(&mut *transaction)
        .await
        .context("failed to cleanup clipboard items by max_count")?;
        absorb_deleted(&mut outcome, rows);
    }

    transaction
        .commit()
        .await
        .context("failed to commit history cleanup")?;

    Ok(outcome)
}

/// 把一批被删行计入 outcome：累加行数，并收集其中的图片文件名。
fn absorb_deleted(outcome: &mut CleanupOutcome, rows: Vec<(ClipboardKind, String)>) {
    outcome.removed += rows.len() as u64;
    outcome.image_files.extend(
        rows.into_iter()
            .filter_map(|(kind, content)| image_file_name(kind, content)),
    );
}

/// 清空记录，返回删除行数与被删图片文件名；未显式删除的收藏 / 置顶项会保留。
pub async fn clear_items(
    pool: &SqlitePool,
    delete_favorites: bool,
    delete_pinned: bool,
) -> Result<CleanupOutcome> {
    let mut qb: QueryBuilder<Sqlite> = QueryBuilder::new("DELETE FROM clipboard_items");

    let mut has_condition = false;
    if !delete_favorites {
        qb.push(" WHERE is_favorite = 0");
        has_condition = true;
    }
    if !delete_pinned {
        qb.push(if has_condition { " AND " } else { " WHERE " });
        qb.push("is_pinned = 0");
    }
    qb.push(" RETURNING kind, CASE WHEN kind = 'image' THEN content ELSE '' END");

    let rows = qb
        .build_query_as::<(ClipboardKind, String)>()
        .fetch_all(pool)
        .await
        .context("failed to clear clipboard items")?;

    let mut outcome = CleanupOutcome::default();
    absorb_deleted(&mut outcome, rows);
    Ok(outcome)
}

/// 关键词过滤分流：≥3 字符走 FTS5（trigram），1–2 字符走 LIKE 兜底，空 / 仅空白不过滤。
#[derive(Debug, Clone, PartialEq, Eq)]
enum KeywordFilter {
    None,
    /// `clipboard_items_fts MATCH ?` 的表达式，已含前缀通配。
    Fts(String),
    /// 已转义 `% _ \` 的关键词；下游统一拼成 `%<kw>%` 多列模糊匹配。
    Like(String),
}

impl KeywordFilter {
    /// 按字符数（非字节）判定走 FTS 还是 LIKE。CJK 一个字符也算 1，
    /// 与 trigram 的 3 字符门槛保持一致。
    ///
    /// 注意：门槛按**每个空白分词**判定，而非整串字符数。trigram 索引对 <3 字符的
    /// token 永远 0 命中，而 FTS5 表达式里多 token 之间默认是 AND —— 只要有一个短词，
    /// 整条表达式就被拖成 0 结果（例如 `a b` 会生成 `"a"* "b"*`，二者皆 <3 字符）。
    /// 因此仅当所有分词均 ≥3 字符时才走 FTS，否则降级到 LIKE 兜底。
    fn from_keyword(keyword: Option<&str>) -> Self {
        let Some(trimmed) = keyword.map(str::trim).filter(|s| !s.is_empty()) else {
            return Self::None;
        };

        let fts_viable = trimmed
            .split_whitespace()
            .all(|token| token.chars().count() >= 3);

        if fts_viable {
            if let Some(expr) = build_fts_expr(trimmed) {
                return Self::Fts(expr);
            }
        }

        Self::Like(escape_like(trimmed))
    }
}

/// 把用户关键词拆成 FTS5 前缀匹配表达式（如 `foo bar` -> `"foo"* "bar"*`）。
/// 双引号包裹 + 转义，避免关键词中的 FTS5 语法字符被当作运算符。空白关键词返回 `None`。
fn build_fts_expr(keyword: &str) -> Option<String> {
    let expr = keyword
        .split_whitespace()
        .map(|token| format!("\"{}\"*", token.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" ");

    (!expr.is_empty()).then_some(expr)
}

/// 转义 LIKE 的特殊字符（`\ % _`），配合 SQL 端 `ESCAPE '\\'`。
fn escape_like(keyword: &str) -> String {
    let mut out = String::with_capacity(keyword.len());
    for ch in keyword.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// 性能探针与实际分页使用相同的过滤、排序和预取条件。
fn append_list_page(
    qb: &mut QueryBuilder<Sqlite>,
    q: &ClipboardItemQuery,
    keyword: &KeywordFilter,
) {
    qb.push(" WHERE 1 = 1");
    push_filter_clauses(qb, q, keyword);
    if let Some(cursor) = &q.after {
        qb.push(
            " AND (clipboard_items.is_pinned, clipboard_items.updated_at, \
                  clipboard_items.created_at, clipboard_items.id) < (",
        )
        .push_bind(cursor.is_pinned)
        .push(", ")
        .push_bind(cursor.updated_at)
        .push(", ")
        .push_bind(cursor.created_at)
        .push(", ")
        .push_bind(cursor.id.clone())
        .push(")");
    }

    qb.push(
        " ORDER BY clipboard_items.is_pinned DESC, clipboard_items.updated_at DESC, \
         clipboard_items.created_at DESC, clipboard_items.id DESC",
    );

    let limit = q.limit.max(0);
    qb.push(" LIMIT ").push_bind(limit.saturating_add(1));
    qb.push(" OFFSET ").push_bind(q.offset);
}

/// 进度回调只属于本次读取。即使 future 提前丢弃，弱引用也不会中断连接池的下一条语句。
struct ListConnection {
    flag: std::sync::Arc<crate::core::read_request::ReadFlag>,
    connection: sqlx::pool::PoolConnection<Sqlite>,
}

impl ListConnection {
    async fn acquire(pool: &SqlitePool) -> Result<Self> {
        let flag = std::sync::Arc::new(crate::core::read_request::ReadFlag::current());
        flag.check()?;
        let mut connection = pool.acquire().await.context("acquire list connection")?;
        flag.check()?;
        let weak = std::sync::Arc::downgrade(&flag);
        connection
            .lock_handle()
            .await
            .context("lock list connection")?
            .set_progress_handler(4096, move || {
                weak.upgrade().is_none_or(|flag| !flag.cancelled())
            });
        Ok(Self { flag, connection })
    }

    async fn finish(mut self) -> Result<()> {
        self.connection
            .lock_handle()
            .await
            .context("release list connection")?
            .remove_progress_handler();
        self.flag.check()
    }
}

/// 拼装查询：过滤（含可选关键词匹配） + 排序（置顶恒前置） + 分页。
/// 所有 bind 均传入拥有所有权/Copy 的值，避免 `QueryBuilder` 借用 `q` 引发的生命周期问题。
async fn fetch_items(
    pool: &SqlitePool,
    q: &ClipboardItemQuery,
    keyword: KeywordFilter,
) -> Result<(Vec<ClipboardItem>, bool)> {
    let started = Instant::now();
    let mut qb: QueryBuilder<Sqlite> = QueryBuilder::new(LIST_SELECT_ITEM);
    append_list_page(&mut qb, q, &keyword);
    let limit = q.limit.max(0);

    let mut read = ListConnection::acquire(pool).await?;
    let result = qb
        .build_query_as::<ClipboardItem>()
        .fetch_all(&mut *read.connection)
        .await;
    read.finish().await?;
    let mut items = result.context("failed to query clipboard items")?;
    let has_more = items.len() > limit as usize;
    items.truncate(limit as usize);

    let elapsed_ms = started.elapsed().as_millis();
    if elapsed_ms >= PERFORMANCE_INFO_THRESHOLD_MS {
        log::info!(
            target: "performance",
            "clipboard.list_query_ms rows={}, limit={}, offset={}, has_more={}, elapsed_ms={}",
            items.len(),
            limit,
            q.offset,
            has_more,
            elapsed_ms,
        );
    } else {
        log::debug!(
            target: "performance",
            "clipboard.list_query_ms rows={}, limit={}, offset={}, has_more={}, elapsed_ms={}",
            items.len(),
            limit,
            q.offset,
            has_more,
            elapsed_ms,
        );
    }

    Ok((items, has_more))
}

/// 统计满足同样过滤条件的总条数（不参与排序 / 分页），与 [`fetch_items`] 共用 [`push_filter_clauses`]。
async fn fetch_items_count(
    pool: &SqlitePool,
    q: &ClipboardItemQuery,
    keyword: KeywordFilter,
) -> Result<i64> {
    let started = Instant::now();
    let mut qb: QueryBuilder<Sqlite> = QueryBuilder::new("SELECT COUNT(*) FROM clipboard_items");
    qb.push(" WHERE 1 = 1");
    push_filter_clauses(&mut qb, q, &keyword);

    let mut read = ListConnection::acquire(pool).await?;
    let result = qb.build_query_as().fetch_one(&mut *read.connection).await;
    read.finish().await?;
    let row: (i64,) = result.context("failed to count filtered clipboard items")?;

    let elapsed_ms = started.elapsed().as_millis();
    if elapsed_ms >= PERFORMANCE_INFO_THRESHOLD_MS {
        log::info!(
            target: "performance",
            "clipboard.list_count_ms count={}, elapsed_ms={}",
            row.0,
            elapsed_ms,
        );
    } else {
        log::debug!(
            target: "performance",
            "clipboard.list_count_ms count={}, elapsed_ms={}",
            row.0,
            elapsed_ms,
        );
    }

    Ok(row.0)
}

/// 把当前查询的过滤条件追加到 `qb`（不含 ORDER BY / LIMIT / OFFSET），供列表查询与计数共用。
fn push_filter_clauses(
    qb: &mut QueryBuilder<Sqlite>,
    q: &ClipboardItemQuery,
    keyword: &KeywordFilter,
) {
    match keyword {
        KeywordFilter::None => {}
        KeywordFilter::Fts(expr) => {
            qb.push(
                " AND clipboard_items.rowid IN (SELECT rowid FROM clipboard_items_fts WHERE clipboard_items_fts MATCH ",
            )
            .push_bind(expr.clone())
            .push(")");
        }
        KeywordFilter::Like(kw) => {
            // FTS 索引覆盖 search_text / note 两列，LIKE 兜底也跟齐，
            // 让 1–2 字符短词的命中范围与长词一致。
            let pattern = format!("%{kw}%");
            qb.push(" AND (clipboard_items.search_text LIKE ")
                .push_bind(pattern.clone())
                .push(" ESCAPE '\\' OR clipboard_items.note LIKE ")
                .push_bind(pattern)
                .push(" ESCAPE '\\')");
        }
    }
    // group（UI Tab）覆盖显式 kind / favorite；为 None 时回退到显式字段（单测使用）。
    let (effective_kind, effective_favorite) = match q.group {
        Some(ClipboardGroupFilter::All) => (None, None),
        Some(ClipboardGroupFilter::Text) => (Some(ClipboardKind::Text), None),
        Some(ClipboardGroupFilter::Image) => (Some(ClipboardKind::Image), None),
        Some(ClipboardGroupFilter::Files) => (Some(ClipboardKind::Files), None),
        Some(ClipboardGroupFilter::Favorite) => (None, Some(true)),
        None => (q.kind, q.favorite),
    };
    if let Some(kind) = effective_kind {
        qb.push(" AND clipboard_items.kind = ").push_bind(kind);
    }
    if let Some(group_id) = &q.group_id {
        qb.push(" AND clipboard_items.group_id = ")
            .push_bind(group_id.clone());
    }
    if let Some(favorite) = effective_favorite {
        qb.push(" AND clipboard_items.is_favorite = ")
            .push_bind(favorite);
    }
    if let Some(pinned) = q.pinned {
        qb.push(" AND clipboard_items.is_pinned = ")
            .push_bind(pinned);
    }
}

#[cfg(test)]
mod disk_probe;

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn cancelling_list_interrupts_sqlite_without_poisoning_the_pool() {
        let pool = memory_pool().await;
        let reads = crate::core::read_request::ReadRequests::default();
        let id = uuid::Uuid::new_v4();
        let result = reads.run(Some(id.to_string()), async {
            let mut read = ListConnection::acquire(&pool).await?;
            reads.cancel(id);
            let error = sqlx::query_scalar::<_,i64>("WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM seq WHERE x<100000) SELECT SUM(x) FROM seq")
                .fetch_one(&mut *read.connection).await.unwrap_err();
            assert!(error.to_string().contains("interrupt"));
            read.finish().await
        }).await;
        assert!(result.is_err());
        let sum: i64 = sqlx::query_scalar("WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM seq WHERE x<10000) SELECT SUM(x) FROM seq").fetch_one(&pool).await.unwrap();
        assert_eq!(sum, 50_005_000);
    }
    use crate::db::groups::insert_group;
    use crate::db::models::{ClipboardGroup, ClipboardKind, Platform};
    use crate::db::test_support::memory_pool;
    use chrono::DateTime;
    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
    use std::time::Instant;
    use tempfile::tempdir;

    fn sample_item(id: &str) -> ClipboardItem {
        let ts = DateTime::from_timestamp(1_700_000_000, 0).unwrap();
        let content = format!("content-{id}");
        ClipboardItem {
            id: id.to_owned(),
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
            is_sensitive: false,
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
        }
    }

    #[tokio::test]
    #[ignore = "manual synthetic performance probe using an in-memory database"]
    async fn synthetic_list_performance_probe() {
        let pool = memory_pool().await;
        sqlx::query(
            "INSERT INTO clipboard_groups (id, name, icon, created_at, updated_at)
             VALUES ('perf-1k', 'perf-1k', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
                    ('perf-50k', 'perf-50k', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .unwrap();

        sqlx::query(
            "WITH digits(d) AS (
                 VALUES (0), (1), (2), (3), (4), (5), (6), (7), (8), (9)
             ), numbers(n) AS (
                 SELECT a.d * 100000 + b.d * 10000 + c.d * 1000
                      + d.d * 100 + e.d * 10 + f.d
                 FROM digits a CROSS JOIN digits b CROSS JOIN digits c
                    CROSS JOIN digits d CROSS JOIN digits e CROSS JOIN digits f
             )
             INSERT INTO clipboard_items (
                 id, kind, group_id, content, content_hash, search_text, summary,
                 platform, is_pinned, is_favorite, created_at, updated_at
             )
             SELECT
                 'perf-item-' || printf('%06d', n),
                 'text',
                 CASE WHEN n < 1000 THEN 'perf-1k'
                      WHEN n < 51000 THEN 'perf-50k'
                      ELSE NULL END,
                 'synthetic-content-' || printf('%06d', n),
                 'synthetic-hash-' || printf('%06d', n),
                 'performance benchmark common token ' || printf('%06d', n),
                 'synthetic summary',
                 'windows',
                 n % 20 = 0,
                 n % 5 = 0,
                 strftime('%Y-%m-%dT%H:%M:%fZ', '2026-01-01', '+' || n || ' seconds'),
                 strftime('%Y-%m-%dT%H:%M:%fZ', '2026-01-01', '+' || n || ' seconds')
             FROM numbers
             WHERE n < 200000",
        )
        .execute(&pool)
        .await
        .unwrap();

        let group_query = ClipboardItemQuery {
            group_id: Some("perf-50k".to_owned()),
            limit: 30,
            include_total: false,
            ..Default::default()
        };
        for (strategy, index_sql) in [
            (
                "single-column-index",
                "DROP INDEX IF EXISTS idx_clipboard_items_group_order;
                 CREATE INDEX idx_clipboard_items_group_id ON clipboard_items (group_id);",
            ),
            (
                "composite-index",
                "DROP INDEX IF EXISTS idx_clipboard_items_group_id;
                 CREATE INDEX idx_clipboard_items_group_order
                     ON clipboard_items (group_id, is_pinned DESC, updated_at DESC, created_at DESC, id DESC)
                     WHERE group_id IS NOT NULL;",
            ),
        ] {
            sqlx::raw_sql(index_sql).execute(&pool).await.unwrap();
            let query_plan = sqlx::query_as::<_, (i64, i64, i64, String)>(
                "EXPLAIN QUERY PLAN SELECT id FROM clipboard_items WHERE group_id = 'perf-50k'
                 ORDER BY is_pinned DESC, updated_at DESC, created_at DESC, id DESC LIMIT 31",
            )
            .fetch_all(&pool)
            .await
            .unwrap()
            .into_iter()
            .map(|row| row.3)
            .collect::<Vec<_>>();
            let mut samples = Vec::new();
            for _ in 0..7 {
                let started = Instant::now();
                let (items, _, has_more) = query_items_page(&pool, &group_query).await.unwrap();
                samples.push(started.elapsed().as_micros());
                assert_eq!(items.len(), 30);
                assert!(has_more);
            }
            samples.sort_unstable();
            println!(
                "performance_probe group_index={strategy} median_us={} query_plan={query_plan:?}",
                samples[samples.len() / 2],
            );
        }

        let scenarios = [
            ("1k-group", Some("perf-1k")),
            ("50k-group", Some("perf-50k")),
            ("200k-all", None),
        ];
        for (label, group_id) in scenarios {
            for include_total in [false, true] {
                let query = ClipboardItemQuery {
                    group_id: group_id.map(str::to_owned),
                    limit: 30,
                    include_total,
                    ..Default::default()
                };
                let mut samples = Vec::new();
                for _ in 0..5 {
                    let started = Instant::now();
                    let (items, total, has_more) = query_items_page(&pool, &query).await.unwrap();
                    samples.push(started.elapsed().as_micros());
                    assert_eq!(items.len(), 30);
                    assert!(has_more);
                    if include_total {
                        assert!(total.is_some());
                    } else {
                        assert!(total.is_none());
                    }
                }
                samples.sort_unstable();
                println!(
                    "performance_probe scenario={label} include_total={include_total} median_us={}",
                    samples[samples.len() / 2]
                );
            }
        }

        for (label, sql) in [
            (
                "default-order",
                "EXPLAIN QUERY PLAN SELECT id FROM clipboard_items
                 ORDER BY is_pinned DESC, updated_at DESC, created_at DESC, id DESC LIMIT 31",
            ),
            (
                "group-order",
                "EXPLAIN QUERY PLAN SELECT id FROM clipboard_items WHERE group_id = 'perf-50k'
                 ORDER BY is_pinned DESC, updated_at DESC, created_at DESC, id DESC LIMIT 31",
            ),
            (
                "favorite-order",
                "EXPLAIN QUERY PLAN SELECT id FROM clipboard_items WHERE is_favorite = 1
                 ORDER BY is_pinned DESC, updated_at DESC, created_at DESC, id DESC LIMIT 31",
            ),
            (
                "fts-order",
                "EXPLAIN QUERY PLAN SELECT id FROM clipboard_items
                 WHERE rowid IN (
                     SELECT rowid FROM clipboard_items_fts
                     WHERE clipboard_items_fts MATCH '\"benchmark\"*'
                 ) ORDER BY is_pinned DESC, updated_at DESC, created_at DESC, id DESC LIMIT 31",
            ),
        ] {
            let details = sqlx::query_as::<_, (i64, i64, i64, String)>(sql)
                .fetch_all(&pool)
                .await
                .unwrap()
                .into_iter()
                .map(|row| row.3)
                .collect::<Vec<_>>();
            println!("performance_probe query_plan={label} details={details:?}");
        }
    }

    fn ids(items: &[ClipboardItem]) -> Vec<&str> {
        items.iter().map(|item| item.id.as_str()).collect()
    }

    #[tokio::test]
    async fn insert_and_find_by_id_roundtrip() {
        let pool = memory_pool().await;
        insert_item(&pool, &sample_item("a")).await.unwrap();

        let found = find_item_by_id(&pool, "a")
            .await
            .unwrap()
            .expect("item should exist");
        assert_eq!(found.id, "a");
        assert_eq!(found.content, "content-a");
        assert_eq!(found.kind, ClipboardKind::Text);
        assert_eq!(found.use_count, 1);

        assert!(find_item_by_id(&pool, "missing").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn migrations_remove_unused_use_count_order_index() {
        let pool = memory_pool().await;
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM sqlite_master \
             WHERE type = 'index' AND name IN \
             ('idx_clipboard_items_use_count_order', 'idx_clipboard_items_created_order')",
        )
        .fetch_one(&pool)
        .await
        .unwrap();

        assert_eq!(count, 0);
    }

    #[tokio::test]
    async fn group_filtered_order_uses_composite_index_without_temp_sort() {
        let pool = memory_pool().await;
        let details = sqlx::query_as::<_, (i64, i64, i64, String)>(
            "EXPLAIN QUERY PLAN SELECT id FROM clipboard_items WHERE group_id = ?
             ORDER BY is_pinned DESC, updated_at DESC, created_at DESC, id DESC LIMIT 31",
        )
        .bind("perf-group")
        .fetch_all(&pool)
        .await
        .unwrap()
        .into_iter()
        .map(|row| row.3)
        .collect::<Vec<_>>();
        let plan = details.join(" ");

        assert!(plan.contains("idx_clipboard_items_group_order"), "{plan}");
        assert!(!plan.contains("TEMP B-TREE FOR ORDER BY"), "{plan}");
    }

    #[tokio::test]
    async fn group_order_migration_replaces_the_single_column_index() {
        let pool = memory_pool().await;
        let indexes = sqlx::query_as::<_, (String, String)>(
            "SELECT name, sql FROM sqlite_master WHERE type = 'index'
             AND name IN ('idx_clipboard_items_group_id', 'idx_clipboard_items_group_order')
             ORDER BY name",
        )
        .fetch_all(&pool)
        .await
        .unwrap();

        assert_eq!(indexes.len(), 1);
        assert_eq!(indexes[0].0, "idx_clipboard_items_group_order");
        assert!(indexes[0].1.contains("WHERE group_id IS NOT NULL"));
        assert!(indexes[0].1.contains("id DESC"));
    }

    #[tokio::test]
    async fn stable_list_order_migration_rebuilds_default_index() {
        let pool = memory_pool().await;
        let index_sql: String = sqlx::query_scalar(
            "SELECT sql FROM sqlite_master WHERE type = 'index'
             AND name = 'idx_clipboard_items_list_order'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();

        assert!(index_sql.contains("created_at DESC, id DESC"));
    }

    #[tokio::test]
    async fn stable_list_order_uses_id_to_break_timestamp_ties() {
        let pool = memory_pool().await;
        let timestamp = DateTime::from_timestamp(1_700_000_000, 0).unwrap();
        let mut alpha = sample_item("alpha");
        alpha.created_at = timestamp;
        alpha.updated_at = timestamp;
        let mut zulu = sample_item("zulu");
        zulu.created_at = timestamp;
        zulu.updated_at = timestamp;

        insert_item(&pool, &zulu).await.unwrap();
        insert_item(&pool, &alpha).await.unwrap();

        let page = |offset| ClipboardItemQuery {
            limit: 1,
            offset,
            include_total: false,
            ..Default::default()
        };
        assert_eq!(ids(&query_items(&pool, &page(0)).await.unwrap()), ["zulu"]);
        assert_eq!(ids(&query_items(&pool, &page(1)).await.unwrap()), ["alpha"]);
    }

    #[tokio::test]
    async fn cursor_query_reads_the_range_after_a_stable_sort_anchor() {
        let pool = memory_pool().await;
        let timestamp = DateTime::from_timestamp(1_700_000_000, 0).unwrap();
        let mut alpha = sample_item("alpha");
        alpha.created_at = timestamp;
        alpha.updated_at = timestamp;
        let mut middle = sample_item("middle");
        middle.created_at = timestamp;
        middle.updated_at = timestamp;
        let mut zulu = sample_item("zulu");
        zulu.created_at = timestamp;
        zulu.updated_at = timestamp;
        for item in [&middle, &zulu, &alpha] {
            insert_item(&pool, item).await.unwrap();
        }

        let anchor = crate::db::models::ClipboardItemCursor::from(&zulu);
        let query = |offset| ClipboardItemQuery {
            after: Some(anchor.clone()),
            limit: 1,
            offset,
            include_total: false,
            ..Default::default()
        };

        assert_eq!(
            ids(&query_items(&pool, &query(0)).await.unwrap()),
            ["middle"]
        );
        assert_eq!(
            ids(&query_items(&pool, &query(1)).await.unwrap()),
            ["alpha"]
        );
    }

    #[tokio::test]
    async fn find_item_updated_at_returns_authoritative_database_version() {
        let pool = memory_pool().await;
        let item = sample_item("versioned");
        let expected = item.updated_at;
        insert_item(&pool, &item).await.unwrap();

        let found = find_item_by_id(&pool, "versioned")
            .await
            .unwrap()
            .expect("item should exist");
        let version = find_item_updated_at_by_id(&pool, "versioned")
            .await
            .unwrap()
            .expect("item version should exist");

        assert_eq!(
            serde_json::to_string(&version).unwrap(),
            serde_json::to_string(&found.updated_at).unwrap()
        );
        assert_eq!(version, expected);
        assert!(find_item_updated_at_by_id(&pool, "missing")
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn upsert_inserts_when_content_is_new() {
        let pool = memory_pool().await;
        let result = upsert_item(&pool, &sample_item("a")).await.unwrap();
        assert_eq!(
            result,
            UpsertResult {
                id: "a".to_owned(),
                deduplicated: false,
            }
        );
        assert_eq!(
            find_item_by_id(&pool, "a")
                .await
                .unwrap()
                .unwrap()
                .use_count,
            1
        );
    }

    #[tokio::test]
    async fn upsert_dedups_same_content_bumping_use_count() {
        let pool = memory_pool().await;
        let first = sample_item("first");
        upsert_item(&pool, &first).await.unwrap();

        // 不同 id，但内容相同 → content_hash 相同 → 命中去重，不插入新行。
        let mut dup = sample_item("second");
        dup.content = first.content.clone();
        dup.content_hash = first.content_hash.clone();
        let result = upsert_item(&pool, &dup).await.unwrap();

        assert_eq!(
            result,
            UpsertResult {
                id: "first".to_owned(),
                deduplicated: true,
            }
        );
        // 仍只有一行，且命中行 use_count 累加到 2。
        let all = query_items(&pool, &ClipboardItemQuery::default())
            .await
            .unwrap();
        assert_eq!(ids(&all), ["first"]);
        assert_eq!(all[0].use_count, 2);
        assert!(find_item_by_id(&pool, "second").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn upsert_keeps_distinct_content_separate() {
        let pool = memory_pool().await;
        upsert_item(&pool, &sample_item("a")).await.unwrap();
        upsert_item(&pool, &sample_item("b")).await.unwrap();

        let all = query_items(&pool, &ClipboardItemQuery::default())
            .await
            .unwrap();
        assert_eq!(all.len(), 2);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn concurrent_upserts_keep_one_row_and_count_each_use() {
        let temp = tempdir().unwrap();
        let options = SqliteConnectOptions::new()
            .filename(temp.path().join("concurrent.sqlite"))
            .create_if_missing(true)
            .foreign_keys(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(4)
            .connect_with(options)
            .await
            .unwrap();
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        let first = sample_item("first");
        let mut duplicate = sample_item("second");
        duplicate.content = first.content.clone();
        duplicate.content_hash = first.content_hash.clone();

        let (left, right) =
            tokio::join!(upsert_item(&pool, &first), upsert_item(&pool, &duplicate));

        assert!(left.is_ok());
        assert!(right.is_ok());
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM clipboard_items")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(count, 1);

        let stored = find_item_by_content_hash(&pool, &first.content_hash)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.use_count, 2);
    }

    #[tokio::test]
    async fn migration_collapses_existing_duplicate_hashes_before_unique_index() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::raw_sql(include_str!("../../migrations/0001_init.sql"))
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO clipboard_groups (id, name, icon, created_at, updated_at)
                     VALUES ('a', 'A', '', '1', '1'), ('b', 'B', '', '2', '2')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let first = sample_item("duplicate-a");
        let duplicate = sample_item("duplicate-b");
        let hash = first.content_hash.clone();
        let mut legacy_item = first.clone();
        legacy_item.id = "duplicate-a".to_owned();
        legacy_item.use_count = 4;
        legacy_item.is_favorite = false;
        legacy_item.note = Some("z-first".into());
        legacy_item.group_id = Some("a".into());
        let mut duplicate = duplicate;
        duplicate.id = "duplicate-b".to_owned();
        duplicate.content = legacy_item.content.clone();
        duplicate.content_hash = hash.clone();
        duplicate.use_count = 3;
        duplicate.is_favorite = true;
        duplicate.note = Some("second".into());
        duplicate.group_id = Some("b".into());
        duplicate.updated_at += chrono::Duration::seconds(1);
        insert_item(&pool, &legacy_item).await.unwrap();
        insert_item(&pool, &duplicate).await.unwrap();
        let mut repeated = legacy_item.clone();
        repeated.id = "duplicate-c".into();
        repeated.group_id = None;
        repeated.updated_at += chrono::Duration::seconds(2);
        insert_item(&pool, &repeated).await.unwrap();

        sqlx::raw_sql(include_str!(
            "../../migrations/0002_unique_clipboard_content_hash.sql"
        ))
        .execute(&pool)
        .await
        .unwrap();

        let count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM clipboard_items WHERE content_hash = ?")
                .bind(&hash)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(count, 1);

        let use_count: i64 =
            sqlx::query_scalar("SELECT use_count FROM clipboard_items WHERE content_hash = ?")
                .bind(&hash)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(use_count, 11);
        let merged = find_item_by_id(&pool, &legacy_item.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(merged.note.as_deref(), Some("z-first\nsecond"));
        assert_eq!(merged.group_id.as_deref(), Some("b"));
        assert_eq!(merged.updated_at, repeated.updated_at);
        assert!(insert_item(&pool, &duplicate).await.is_err());
        let matches: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM clipboard_items_fts WHERE clipboard_items_fts MATCH 'second'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(matches, 1);

        let favorite: bool =
            sqlx::query_scalar("SELECT is_favorite FROM clipboard_items WHERE content_hash = ?")
                .bind(&hash)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert!(favorite);
    }

    #[test]
    fn query_missing_include_total_uses_default_true() {
        let query: ClipboardItemQuery = serde_json::from_str(r#"{"limit":7}"#).unwrap();

        assert!(query.include_total);
        assert_eq!(query.limit, 7);
        assert_eq!(query.offset, 0);
    }

    #[test]
    fn content_hash_is_stable_and_kind_scoped() {
        // 同 kind 同内容 → 同哈希（稳定、可去重）。
        assert_eq!(
            content_hash(ClipboardKind::Text, "hello"),
            content_hash(ClipboardKind::Text, "hello")
        );
        // 内容不同 → 哈希不同。
        assert_ne!(
            content_hash(ClipboardKind::Text, "hello"),
            content_hash(ClipboardKind::Text, "world")
        );
        // 内容相同但 kind 不同 → 哈希不同（kind 前缀隔离）。
        assert_ne!(
            content_hash(ClipboardKind::Text, "same"),
            content_hash(ClipboardKind::Files, "same")
        );
    }

    #[tokio::test]
    async fn query_filters_by_kind() {
        let pool = memory_pool().await;
        let mut text = sample_item("text");
        text.kind = ClipboardKind::Text;
        let mut image = sample_item("image");
        image.kind = ClipboardKind::Image;
        insert_item(&pool, &text).await.unwrap();
        insert_item(&pool, &image).await.unwrap();

        let q = ClipboardItemQuery {
            kind: Some(ClipboardKind::Image),
            ..Default::default()
        };
        assert_eq!(ids(&query_items(&pool, &q).await.unwrap()), ["image"]);
    }

    #[tokio::test]
    async fn query_filters_by_favorite_and_pinned() {
        let pool = memory_pool().await;
        let plain = sample_item("plain");
        let mut fav = sample_item("fav");
        fav.is_favorite = true;
        let mut pin = sample_item("pin");
        pin.is_pinned = true;
        for item in [&plain, &fav, &pin] {
            insert_item(&pool, item).await.unwrap();
        }

        let favs = query_items(
            &pool,
            &ClipboardItemQuery {
                favorite: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(ids(&favs), ["fav"]);

        let pins = query_items(
            &pool,
            &ClipboardItemQuery {
                pinned: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(ids(&pins), ["pin"]);
    }

    #[tokio::test]
    async fn query_filters_by_group() {
        let pool = memory_pool().await;
        let group = ClipboardGroup {
            id: "g1".to_owned(),
            name: "G1".to_owned(),
            icon: "i-lets-icons:folder".to_owned(),
            is_hidden: false,
            sort_order: 0,
            created_at: DateTime::from_timestamp(1_700_000_000, 0).unwrap(),
            updated_at: DateTime::from_timestamp(1_700_000_000, 0).unwrap(),
        };
        insert_group(&pool, &group).await.unwrap();

        let mut grouped = sample_item("grouped");
        grouped.group_id = Some("g1".to_owned());
        insert_item(&pool, &grouped).await.unwrap();
        insert_item(&pool, &sample_item("ungrouped")).await.unwrap();

        let q = ClipboardItemQuery {
            group_id: Some("g1".to_owned()),
            ..Default::default()
        };
        assert_eq!(ids(&query_items(&pool, &q).await.unwrap()), ["grouped"]);
    }

    #[tokio::test]
    async fn update_item_group_does_not_refresh_updated_at() {
        let pool = memory_pool().await;
        let group = ClipboardGroup {
            id: "g1".to_owned(),
            name: "G1".to_owned(),
            icon: "i-lets-icons:folder".to_owned(),
            is_hidden: false,
            sort_order: 0,
            created_at: DateTime::from_timestamp(1_700_000_000, 0).unwrap(),
            updated_at: DateTime::from_timestamp(1_700_000_000, 0).unwrap(),
        };
        insert_group(&pool, &group).await.unwrap();

        let item = sample_item("item");
        let original_updated_at = item.updated_at;
        insert_item(&pool, &item).await.unwrap();

        update_item_group(&pool, "item", Some("g1")).await.unwrap();

        let moved = find_item_by_id(&pool, "item").await.unwrap().unwrap();
        assert_eq!(moved.group_id, Some("g1".to_owned()));
        assert_eq!(moved.updated_at, original_updated_at);
    }

    #[tokio::test]
    async fn query_orders_pinned_first_then_by_updated_at() {
        let pool = memory_pool().await;
        let mut a = sample_item("a");
        a.created_at = DateTime::from_timestamp(1_700_000_000, 0).unwrap();
        a.updated_at = DateTime::from_timestamp(1_700_000_010, 0).unwrap();
        a.use_count = 9;
        let mut b = sample_item("b");
        b.created_at = DateTime::from_timestamp(1_700_000_010, 0).unwrap();
        b.updated_at = DateTime::from_timestamp(1_700_000_020, 0).unwrap();
        b.is_pinned = true;
        b.use_count = 1;
        let mut c = sample_item("c");
        c.created_at = DateTime::from_timestamp(1_700_000_020, 0).unwrap();
        c.updated_at = DateTime::from_timestamp(1_700_000_000, 0).unwrap();
        c.use_count = 5;
        for item in [&a, &b, &c] {
            insert_item(&pool, item).await.unwrap();
        }

        // 置顶项 b 恒前置；其余按更新时间倒序 a(10) > c(0)。
        let items = query_items(&pool, &ClipboardItemQuery::default())
            .await
            .unwrap();
        assert_eq!(ids(&items), ["b", "a", "c"]);
    }

    #[tokio::test]
    async fn query_paginates_with_limit_and_offset() {
        let pool = memory_pool().await;
        for n in 0..5i64 {
            let mut item = sample_item(&format!("id{n}"));
            item.created_at = DateTime::from_timestamp(1_700_000_000 + n, 0).unwrap();
            insert_item(&pool, &item).await.unwrap();
        }

        let page = |limit, offset| ClipboardItemQuery {
            limit,
            offset,
            ..Default::default()
        };
        // updated_at 倒序：id4, id3, id2, id1, id0
        assert_eq!(
            ids(&query_items(&pool, &page(2, 0)).await.unwrap()),
            ["id4", "id3"]
        );
        assert_eq!(
            ids(&query_items(&pool, &page(2, 2)).await.unwrap()),
            ["id2", "id1"]
        );
        assert_eq!(
            ids(&query_items(&pool, &page(2, 4)).await.unwrap()),
            ["id0"]
        );
    }

    #[tokio::test]
    async fn query_items_page_returns_filtered_page_and_total() {
        let pool = memory_pool().await;
        for (index, id) in ["a", "b", "c", "d"].iter().enumerate() {
            let mut item = sample_item(id);
            let timestamp = 1_700_000_000 + index as i64;
            item.created_at = DateTime::from_timestamp(timestamp, 0).unwrap();
            item.updated_at = item.created_at;
            if *id != "a" {
                item.kind = ClipboardKind::Image;
                item.content_hash = content_hash(item.kind, &item.content);
            }
            insert_item(&pool, &item).await.unwrap();
        }

        let (items, total, has_more) = query_items_page(
            &pool,
            &ClipboardItemQuery {
                kind: Some(ClipboardKind::Image),
                limit: 2,
                offset: 1,
                ..Default::default()
            },
        )
        .await
        .unwrap();

        assert_eq!(ids(&items), ["c", "b"]);
        assert_eq!(total, Some(3));
        assert!(!has_more);
    }

    #[tokio::test]
    async fn query_items_page_skips_total_but_keeps_lookahead_has_more() {
        let pool = memory_pool().await;
        for (index, id) in ["a", "b", "c"].iter().enumerate() {
            let mut item = sample_item(id);
            item.created_at = DateTime::from_timestamp(1_700_000_000 + index as i64, 0).unwrap();
            item.updated_at = item.created_at;
            insert_item(&pool, &item).await.unwrap();
        }

        let (items, total, has_more) = query_items_page(
            &pool,
            &ClipboardItemQuery {
                include_total: false,
                limit: 2,
                ..Default::default()
            },
        )
        .await
        .unwrap();

        assert_eq!(ids(&items), ["c", "b"]);
        assert_eq!(total, None);
        assert!(has_more);
    }

    #[tokio::test]
    async fn query_items_page_with_zero_limit_returns_only_the_total() {
        let pool = memory_pool().await;
        insert_item(&pool, &sample_item("count-only"))
            .await
            .unwrap();

        let (items, total, has_more) = query_items_page(
            &pool,
            &ClipboardItemQuery {
                limit: 0,
                ..Default::default()
            },
        )
        .await
        .unwrap();

        assert!(items.is_empty());
        assert_eq!(total, Some(1));
        assert!(has_more);
    }

    #[tokio::test]
    async fn query_items_page_reports_no_more_for_exact_page() {
        let pool = memory_pool().await;
        for (index, id) in ["a", "b"].iter().enumerate() {
            let mut item = sample_item(id);
            item.created_at = DateTime::from_timestamp(1_700_000_000 + index as i64, 0).unwrap();
            item.updated_at = item.created_at;
            insert_item(&pool, &item).await.unwrap();
        }

        let (items, total, has_more) = query_items_page(
            &pool,
            &ClipboardItemQuery {
                limit: 2,
                ..Default::default()
            },
        )
        .await
        .unwrap();

        assert_eq!(ids(&items), ["b", "a"]);
        assert_eq!(total, Some(2));
        assert!(!has_more);
    }

    #[tokio::test]
    async fn search_fts_matches_prefix_across_columns() {
        let pool = memory_pool().await;
        let mut a = sample_item("a");
        a.content = "hello rustacean".to_owned();
        a.search_text = Some("hello rustacean".to_owned());
        let mut b = sample_item("b");
        b.content = "goodbye world".to_owned();
        b.search_text = Some("searchable token".to_owned());
        let mut c = sample_item("c");
        c.content = "plain".to_owned();
        c.note = Some("annotated".to_owned());
        for item in [&a, &b, &c] {
            insert_item(&pool, item).await.unwrap();
        }

        let search = |kw: &str| ClipboardItemQuery {
            keyword: Some(kw.to_owned()),
            ..Default::default()
        };
        assert_eq!(
            ids(&query_items(&pool, &search("rust")).await.unwrap()),
            ["a"]
        );
        assert_eq!(
            ids(&query_items(&pool, &search("token")).await.unwrap()),
            ["b"]
        );
        assert_eq!(
            ids(&query_items(&pool, &search("annot")).await.unwrap()),
            ["c"]
        );
        assert!(query_items(&pool, &search("zzz")).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn search_fts_still_applies_filters() {
        let pool = memory_pool().await;
        let mut x = sample_item("x");
        x.content = "shared text".to_owned();
        x.search_text = Some("shared text".to_owned());
        x.is_favorite = true;
        let mut y = sample_item("y");
        y.content = "shared note".to_owned();
        y.search_text = Some("shared note".to_owned());
        insert_item(&pool, &x).await.unwrap();
        insert_item(&pool, &y).await.unwrap();

        let q = ClipboardItemQuery {
            keyword: Some("shared".to_owned()),
            favorite: Some(true),
            ..Default::default()
        };
        assert_eq!(ids(&query_items(&pool, &q).await.unwrap()), ["x"]);
    }

    #[tokio::test]
    async fn fts_updates_only_when_search_fields_change() {
        let pool = memory_pool().await;
        let mut item = sample_item("fts-updates");
        item.search_text = Some("initialtoken".to_owned());
        item.note = Some("notetoken".to_owned());
        insert_item(&pool, &item).await.unwrap();

        increment_item_use_count(&pool, &item.id).await.unwrap();
        let initial_matches: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM clipboard_items_fts WHERE clipboard_items_fts MATCH ?",
        )
        .bind("initialtoken")
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(initial_matches, 1);

        update_item_note(&pool, &item.id, Some("changednote"))
            .await
            .unwrap();
        let old_note_matches: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM clipboard_items_fts WHERE clipboard_items_fts MATCH ?",
        )
        .bind("notetoken")
        .fetch_one(&pool)
        .await
        .unwrap();
        let new_note_matches: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM clipboard_items_fts WHERE clipboard_items_fts MATCH ?",
        )
        .bind("changednote")
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(old_note_matches, 0);
        assert_eq!(new_note_matches, 1);

        sqlx::query("UPDATE clipboard_items SET search_text = ? WHERE id = ?")
            .bind("updatedtoken")
            .bind(&item.id)
            .execute(&pool)
            .await
            .unwrap();
        let updated_search_matches: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM clipboard_items_fts WHERE clipboard_items_fts MATCH ?",
        )
        .bind("updatedtoken")
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(updated_search_matches, 1);
    }

    #[tokio::test]
    async fn toggle_favorite_and_pinned_flip_flags() {
        let pool = memory_pool().await;
        insert_item(&pool, &sample_item("a")).await.unwrap();

        toggle_item_favorite(&pool, "a").await.unwrap();
        assert!(
            find_item_by_id(&pool, "a")
                .await
                .unwrap()
                .unwrap()
                .is_favorite
        );
        toggle_item_favorite(&pool, "a").await.unwrap();
        assert!(
            !find_item_by_id(&pool, "a")
                .await
                .unwrap()
                .unwrap()
                .is_favorite
        );

        toggle_item_pinned(&pool, "a").await.unwrap();
        assert!(
            find_item_by_id(&pool, "a")
                .await
                .unwrap()
                .unwrap()
                .is_pinned
        );
        toggle_item_pinned(&pool, "a").await.unwrap();
        assert!(
            !find_item_by_id(&pool, "a")
                .await
                .unwrap()
                .unwrap()
                .is_pinned
        );
    }

    #[tokio::test]
    async fn update_note_sets_and_clears() {
        let pool = memory_pool().await;
        insert_item(&pool, &sample_item("a")).await.unwrap();

        update_item_note(&pool, "a", Some("my note")).await.unwrap();
        assert_eq!(
            find_item_by_id(&pool, "a")
                .await
                .unwrap()
                .unwrap()
                .note
                .as_deref(),
            Some("my note")
        );

        update_item_note(&pool, "a", None).await.unwrap();
        assert_eq!(
            find_item_by_id(&pool, "a").await.unwrap().unwrap().note,
            None
        );
    }

    #[tokio::test]
    async fn increment_use_count_bumps_count_and_updated_at() {
        let pool = memory_pool().await;
        let item = sample_item("a");
        let original_updated_at = item.updated_at;
        insert_item(&pool, &item).await.unwrap();

        increment_item_use_count(&pool, "a").await.unwrap();

        let after = find_item_by_id(&pool, "a").await.unwrap().unwrap();
        assert_eq!(after.use_count, 2);
        assert!(after.updated_at > original_updated_at);
    }

    #[tokio::test]
    async fn delete_item_removes_row() {
        let pool = memory_pool().await;
        insert_item(&pool, &sample_item("a")).await.unwrap();

        // 文本行删除：无图片文件名返回。
        assert_eq!(delete_item(&pool, "a").await.unwrap(), None);
        assert!(find_item_by_id(&pool, "a").await.unwrap().is_none());

        // 记录不存在：同样返回 None，不报错。
        assert_eq!(delete_item(&pool, "missing").await.unwrap(), None);
    }

    #[tokio::test]
    async fn delete_image_item_returns_file_name() {
        let pool = memory_pool().await;
        let mut img = sample_item("img");
        img.kind = ClipboardKind::Image;
        img.content = "deadbeef.png".to_owned();
        img.content_hash = content_hash(ClipboardKind::Image, "deadbeef.png");
        insert_item(&pool, &img).await.unwrap();

        // 图片行删除：返回落盘文件名供调用方删图。
        assert_eq!(
            delete_item(&pool, "img").await.unwrap().as_deref(),
            Some("deadbeef.png")
        );
        assert!(find_item_by_id(&pool, "img").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn delete_items_returns_count_and_ignores_empty() {
        let pool = memory_pool().await;
        for id in ["a", "b", "c"] {
            insert_item(&pool, &sample_item(id)).await.unwrap();
        }

        assert_eq!(delete_items(&pool, &[]).await.unwrap(), 0);

        let removed = delete_items(
            &pool,
            &["a".to_owned(), "b".to_owned(), "missing".to_owned()],
        )
        .await
        .unwrap();
        assert_eq!(removed, 2);
        assert_eq!(
            ids(&query_items(&pool, &ClipboardItemQuery::default())
                .await
                .unwrap()),
            ["c"]
        );
    }

    #[tokio::test]
    async fn clear_items_optionally_keeps_favorites_and_pinned() {
        let pool = memory_pool().await;
        let mut fav = sample_item("fav");
        fav.is_favorite = true;
        fav.created_at = DateTime::from_timestamp(1_700_000_001, 0).unwrap();
        insert_item(&pool, &fav).await.unwrap();
        let mut pin = sample_item("pin");
        pin.is_pinned = true;
        pin.created_at = DateTime::from_timestamp(1_700_000_002, 0).unwrap();
        insert_item(&pool, &pin).await.unwrap();
        let mut both = sample_item("both");
        both.is_favorite = true;
        both.is_pinned = true;
        both.created_at = DateTime::from_timestamp(1_700_000_003, 0).unwrap();
        insert_item(&pool, &both).await.unwrap();
        let mut plain = sample_item("plain");
        plain.created_at = DateTime::from_timestamp(1_700_000_004, 0).unwrap();
        insert_item(&pool, &plain).await.unwrap();

        assert_eq!(clear_items(&pool, false, false).await.unwrap().removed, 1);
        assert_eq!(
            ids(&query_items(&pool, &ClipboardItemQuery::default())
                .await
                .unwrap()),
            ["both", "pin", "fav"]
        );

        assert_eq!(clear_items(&pool, true, false).await.unwrap().removed, 1);
        assert_eq!(
            ids(&query_items(&pool, &ClipboardItemQuery::default())
                .await
                .unwrap()),
            ["both", "pin"]
        );

        assert_eq!(clear_items(&pool, true, true).await.unwrap().removed, 2);
        assert!(query_items(&pool, &ClipboardItemQuery::default())
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn cleanup_history_uses_last_reused_time_and_keeps_pinned_and_favorite() {
        let pool = memory_pool().await;
        let mk = |id: &str, ts: i64, fav: bool, pin: bool| {
            let mut it = sample_item(id);
            let used_at = DateTime::from_timestamp(ts, 0).unwrap();
            it.created_at = used_at;
            it.updated_at = used_at;
            it.is_favorite = fav;
            it.is_pinned = pin;
            it
        };
        let old_plain = mk("old", 1_000, false, false);
        let old_fav = mk("old-fav", 1_000, true, false);
        let old_pin = mk("old-pin", 1_000, false, true);
        let recent = mk("recent", 9_000, false, false);
        let mut recently_reused_old = mk("recently-reused-old", 1_000, false, false);
        recently_reused_old.updated_at = DateTime::from_timestamp(8_000, 0).unwrap();
        for item in [
            &old_plain,
            &old_fav,
            &old_pin,
            &recent,
            &recently_reused_old,
        ] {
            insert_item(&pool, item).await.unwrap();
        }

        let cutoff = DateTime::from_timestamp(5_000, 0).unwrap();
        let outcome = cleanup_history(&pool, Some(cutoff), None).await.unwrap();
        assert_eq!(outcome.removed, 1);
        assert!(outcome.image_files.is_empty());

        let all = query_items(&pool, &ClipboardItemQuery::default())
            .await
            .unwrap();
        // 置顶项恒前置；保留最近复用项、收藏和置顶项。
        assert_eq!(
            ids(&all),
            ["old-pin", "recent", "recently-reused-old", "old-fav"]
        );
    }

    #[tokio::test]
    async fn history_stats_backfill_and_follow_protection_changes_and_rollback() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        let migrations = sqlx::migrate!("./migrations");
        for migration in migrations.iter().filter(|m| m.version < 12) {
            sqlx::raw_sql(migration.sql.clone())
                .execute(&pool)
                .await
                .unwrap();
        }
        sqlx::query("INSERT INTO clipboard_items(id,kind,content,content_hash,platform,is_pinned,is_favorite,created_at,updated_at)
            VALUES ('a','text','a','a','windows',0,0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
                   ('b','text','b','b','windows',1,1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)")
            .execute(&pool).await.unwrap();
        sqlx::raw_sql(include_str!(
            "../../migrations/0012_clipboard_history_stats.sql"
        ))
        .execute(&pool)
        .await
        .unwrap();
        assert!(history_over_limit(&pool, 0).await.unwrap());
        assert!(!history_over_limit(&pool, 1).await.unwrap());

        for (pinned, favorite, regular) in [
            (1, 0, false),
            (0, 1, false),
            (0, 0, true),
            (0, 0, true),
            (1, 1, false),
        ] {
            sqlx::query("UPDATE clipboard_items SET is_pinned=?, is_favorite=? WHERE id='b'")
                .bind(pinned)
                .bind(favorite)
                .execute(&pool)
                .await
                .unwrap();
            assert_eq!(history_over_limit(&pool, 1).await.unwrap(), regular);
            assert!(!history_over_limit(&pool, 2).await.unwrap());
        }
        let mut tx = pool.begin().await.unwrap();
        sqlx::query("DELETE FROM clipboard_items")
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.rollback().await.unwrap();
        assert!(history_over_limit(&pool, 0).await.unwrap());
        assert_eq!(
            cleanup_history(&pool, None, Some(10))
                .await
                .unwrap()
                .removed,
            0
        );
        sqlx::query("DELETE FROM clipboard_items")
            .execute(&pool)
            .await
            .unwrap();
        assert!(!history_over_limit(&pool, 0).await.unwrap());
    }

    #[tokio::test]
    async fn history_cap_excludes_protected_rows_and_trims_oldest_regular_item() {
        let pool = memory_pool().await;
        let limit = crate::settings::MAX_HISTORY_COUNT;
        sqlx::query("WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<?)
            INSERT INTO clipboard_items(id,kind,content,content_hash,platform,is_pinned,is_favorite,created_at,updated_at)
            SELECT 'id-'||n,'text','body','hash-'||n,'windows',n=1,n=2,datetime(1700000000+n,'unixepoch'),datetime(1700000000+n,'unixepoch') FROM seq")
            .bind(i64::from(limit) + 3)
            .execute(&pool).await.unwrap();
        assert!(history_over_limit(&pool, limit).await.unwrap());
        let result = cleanup_history(&pool, None, Some(limit)).await.unwrap();
        assert_eq!(result.removed, 1);
        assert!(!history_over_limit(&pool, limit).await.unwrap());
        assert!(history_over_limit(&pool, limit - 1).await.unwrap());
        let ids: Vec<String> =
            sqlx::query_scalar("SELECT id FROM clipboard_items ORDER BY updated_at LIMIT 3")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(ids, ["id-1", "id-2", "id-4"]);
    }

    #[tokio::test]
    async fn cleanup_history_enforces_max_count_keeping_pinned_and_favorite() {
        let pool = memory_pool().await;
        // 五条普通项 + 一条收藏 + 一条置顶；p0 很早创建但最近复用，max_count 应保留它。
        for n in 0..5i64 {
            let mut it = sample_item(&format!("p{n}"));
            let captured_at = DateTime::from_timestamp(1_000 + n, 0).unwrap();
            it.created_at = captured_at;
            it.updated_at = if n == 0 {
                DateTime::from_timestamp(2_000, 0).unwrap()
            } else {
                captured_at
            };
            insert_item(&pool, &it).await.unwrap();
        }
        let mut fav = sample_item("fav");
        fav.is_favorite = true;
        fav.created_at = DateTime::from_timestamp(500, 0).unwrap();
        fav.updated_at = fav.created_at;
        insert_item(&pool, &fav).await.unwrap();
        let mut pin = sample_item("pin");
        pin.is_pinned = true;
        pin.created_at = DateTime::from_timestamp(400, 0).unwrap();
        pin.updated_at = pin.created_at;
        insert_item(&pool, &pin).await.unwrap();

        let outcome = cleanup_history(&pool, None, Some(2)).await.unwrap();
        assert_eq!(outcome.removed, 3); // p0, p1, p2 被删
        assert!(outcome.image_files.is_empty());

        let all = query_items(&pool, &ClipboardItemQuery::default())
            .await
            .unwrap();
        assert_eq!(ids(&all), ["pin", "p0", "p4", "fav"]);
    }

    #[tokio::test]
    async fn cleanup_history_uses_stable_order_to_keep_newest_regular_items() {
        let pool = memory_pool().await;
        let timestamp = DateTime::from_timestamp(3_000, 0).unwrap();
        for id in ["tie-a", "tie-b", "tie-c"] {
            let mut item = sample_item(id);
            item.created_at = timestamp;
            item.updated_at = timestamp;
            insert_item(&pool, &item).await.unwrap();
        }

        let outcome = cleanup_history(&pool, None, Some(2)).await.unwrap();

        assert_eq!(outcome.removed, 1);
        let remaining = query_items(&pool, &ClipboardItemQuery::default())
            .await
            .unwrap();
        assert_eq!(ids(&remaining), ["tie-c", "tie-b"]);
    }

    #[tokio::test]
    async fn cleanup_history_rolls_back_retention_when_count_delete_fails() {
        let pool = memory_pool().await;
        for (id, timestamp) in [
            ("retention-old", 1_000),
            ("max-fail", 2_000),
            ("keep", 3_000),
        ] {
            let mut item = sample_item(id);
            item.created_at = DateTime::from_timestamp(timestamp, 0).unwrap();
            item.updated_at = item.created_at;
            insert_item(&pool, &item).await.unwrap();
        }
        sqlx::query(
            "CREATE TRIGGER fail_cleanup_max BEFORE DELETE ON clipboard_items
             WHEN OLD.id = 'max-fail'
             BEGIN SELECT RAISE(ABORT, 'forced cleanup failure'); END",
        )
        .execute(&pool)
        .await
        .unwrap();

        let result = cleanup_history(
            &pool,
            Some(DateTime::from_timestamp(1_500, 0).unwrap()),
            Some(1),
        )
        .await;

        assert!(result.is_err());
        let remaining: Vec<String> =
            sqlx::query_scalar("SELECT id FROM clipboard_items ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(remaining, ["keep", "max-fail", "retention-old"]);
    }

    #[tokio::test]
    async fn cleanup_history_no_op_when_both_disabled() {
        let pool = memory_pool().await;
        insert_item(&pool, &sample_item("a")).await.unwrap();
        assert_eq!(cleanup_history(&pool, None, None).await.unwrap().removed, 0);
        assert_eq!(
            cleanup_history(&pool, None, Some(0)).await.unwrap().removed,
            0
        );
        let all = query_items(&pool, &ClipboardItemQuery::default())
            .await
            .unwrap();
        assert_eq!(ids(&all), ["a"]);
    }

    #[tokio::test]
    async fn cleanup_history_collects_deleted_image_file_names() {
        let pool = memory_pool().await;
        // 一条旧图片 + 一条旧文本，都早于 cutoff；只有图片应进入 image_files。
        let mut img = sample_item("img");
        img.kind = ClipboardKind::Image;
        img.content = "cafe1234.png".to_owned();
        img.content_hash = content_hash(ClipboardKind::Image, "cafe1234.png");
        img.created_at = DateTime::from_timestamp(1_000, 0).unwrap();
        img.updated_at = img.created_at;
        let mut txt = sample_item("txt");
        txt.created_at = DateTime::from_timestamp(1_000, 0).unwrap();
        txt.updated_at = txt.created_at;
        insert_item(&pool, &img).await.unwrap();
        insert_item(&pool, &txt).await.unwrap();

        let cutoff = DateTime::from_timestamp(5_000, 0).unwrap();
        let outcome = cleanup_history(&pool, Some(cutoff), None).await.unwrap();
        assert_eq!(outcome.removed, 2);
        assert_eq!(outcome.image_files, vec!["cafe1234.png".to_owned()]);
    }

    #[test]
    fn keyword_filter_classifies_by_char_length() {
        assert_eq!(KeywordFilter::from_keyword(None), KeywordFilter::None);
        assert_eq!(
            KeywordFilter::from_keyword(Some("   ")),
            KeywordFilter::None
        );

        // 1–2 字符走 LIKE（含 CJK）。
        assert_eq!(
            KeywordFilter::from_keyword(Some("a")),
            KeywordFilter::Like("a".to_owned())
        );
        assert_eq!(
            KeywordFilter::from_keyword(Some("中文")),
            KeywordFilter::Like("中文".to_owned())
        );

        // ≥3 字符走 FTS。
        assert_eq!(
            KeywordFilter::from_keyword(Some("foo")),
            KeywordFilter::Fts("\"foo\"*".to_owned())
        );
        assert_eq!(
            KeywordFilter::from_keyword(Some("foo bar")),
            KeywordFilter::Fts("\"foo\"* \"bar\"*".to_owned())
        );
        assert_eq!(
            KeywordFilter::from_keyword(Some("a\"b")),
            KeywordFilter::Fts("\"a\"\"b\"*".to_owned())
        );
    }

    #[test]
    fn keyword_filter_drops_multi_token_short_words_to_like() {
        // 整串 ≥3 字符，但每个空白分词都 <3 字符：trigram 对 <3 字符 token 永远 0 命中，
        // 且 FTS5 多 token 默认 AND，整条表达式会被任一短词拖成 0 结果 → 必须降级 LIKE。
        assert_eq!(
            KeywordFilter::from_keyword(Some("a b")),
            KeywordFilter::Like("a b".to_owned())
        );
        assert_eq!(
            KeywordFilter::from_keyword(Some("ab cd")),
            KeywordFilter::Like("ab cd".to_owned())
        );
        // 混合长度：只要有一个分词 <3 字符，整条 FTS 表达式就会被拖成 0 命中 → LIKE。
        assert_eq!(
            KeywordFilter::from_keyword(Some("foo b")),
            KeywordFilter::Like("foo b".to_owned())
        );
        // 所有分词均 ≥3 字符仍走 FTS（回归保障，语义不变）。
        assert_eq!(
            KeywordFilter::from_keyword(Some("foo bar baz")),
            KeywordFilter::Fts("\"foo\"* \"bar\"* \"baz\"*".to_owned())
        );
    }

    #[tokio::test]
    async fn multi_token_short_keyword_falls_back_to_like() {
        let pool = memory_pool().await;
        let mut item = sample_item("short");
        item.content = "ab cd ef".to_owned();
        item.content_hash = content_hash(ClipboardKind::Text, &item.content);
        item.search_text = Some("ab cd ef".to_owned());
        insert_item(&pool, &item).await.unwrap();

        let q = ClipboardItemQuery {
            keyword: Some("ab cd".to_owned()),
            ..Default::default()
        };

        // 旧逻辑按整串字符数（5 ≥ 3）判走 FTS：`"ab"* "cd"*`，两个 token 均 <3 字符，
        // trigram 返回 0 行 → 搜不到刚插入的记录。现按分词长度降级 LIKE `%ab cd%`，命中。
        let found = query_items(&pool, &q).await.unwrap();
        assert_eq!(ids(&found), ["short"]);
    }

    #[test]
    fn escape_like_escapes_special_chars() {
        assert_eq!(escape_like("100%"), "100\\%");
        assert_eq!(escape_like("a_b"), "a\\_b");
        assert_eq!(escape_like("c:\\path"), "c:\\\\path");
    }
}
