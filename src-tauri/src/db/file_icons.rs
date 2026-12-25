//! file_type_icons 表：按文件类型缓存 icon，避免重复抽取系统 icon。
//!
//! cache_key 生成规则见 `clipboard::icon::get_icon_cache_key`。

use chrono::Utc;
use sqlx::SqlitePool;

use super::models::Platform;
use crate::core::Result;

/// 查询指定 cache_key 的 icon 文件名。
pub async fn get_icon(
    pool: &SqlitePool,
    cache_key: &str,
    platform: Platform,
) -> Result<Option<String>> {
    let row = sqlx::query_as::<_, (String,)>(
        "SELECT icon_file FROM file_type_icons WHERE cache_key = ? AND platform = ?",
    )
    .bind(cache_key)
    .bind(platform)
    .fetch_optional(pool)
    .await
    .map_err(|e| {
        log::error!("query file_type_icons failed: {e}");
        anyhow::anyhow!("{e}")
    })?;
    Ok(row.map(|r| r.0))
}

/// 在一个事务中写入同一轮解析得到的多个 icon，减少滚动列表中的 SQLite 提交次数。
pub async fn upsert_icons(
    pool: &SqlitePool,
    platform: Platform,
    icons: &[(String, String)],
) -> Result<()> {
    if icons.is_empty() {
        return Ok(());
    }

    let now = Utc::now();
    let mut transaction = pool.begin().await.map_err(|e| {
        log::error!("begin file_type_icons batch upsert failed: {e}");
        anyhow::anyhow!("{e}")
    })?;

    for (cache_key, icon_file) in icons {
        sqlx::query(
            "INSERT INTO file_type_icons (cache_key, platform, icon_file, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (cache_key, platform) DO UPDATE SET
                 icon_file = excluded.icon_file,
                 updated_at = excluded.updated_at",
        )
        .bind(cache_key)
        .bind(platform)
        .bind(icon_file)
        .bind(now)
        .bind(now)
        .execute(&mut *transaction)
        .await
        .map_err(|e| {
            log::error!("batch upsert file_type_icons failed: {e}");
            anyhow::anyhow!("{e}")
        })?;
    }

    transaction.commit().await.map_err(|e| {
        log::error!("commit file_type_icons batch upsert failed: {e}");
        anyhow::anyhow!("{e}")
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_support::memory_pool;

    #[tokio::test]
    async fn batch_upsert_inserts_and_updates_icons() {
        let pool = memory_pool().await;
        let icons = vec![
            (".pdf".to_owned(), "pdf-old.png".to_owned()),
            (".txt".to_owned(), "text.png".to_owned()),
        ];

        upsert_icons(&pool, Platform::Windows, &icons)
            .await
            .unwrap();
        assert_eq!(
            get_icon(&pool, ".pdf", Platform::Windows).await.unwrap(),
            Some("pdf-old.png".to_owned())
        );
        assert_eq!(
            get_icon(&pool, ".txt", Platform::Windows).await.unwrap(),
            Some("text.png".to_owned())
        );

        upsert_icons(
            &pool,
            Platform::Windows,
            &[(".pdf".to_owned(), "pdf-new.png".to_owned())],
        )
        .await
        .unwrap();
        assert_eq!(
            get_icon(&pool, ".pdf", Platform::Windows).await.unwrap(),
            Some("pdf-new.png".to_owned())
        );
    }

    #[tokio::test]
    async fn batch_upsert_accepts_empty_input() {
        let pool = memory_pool().await;

        upsert_icons(&pool, Platform::Windows, &[]).await.unwrap();
    }
}
