use anyhow::Context;
use sqlx::SqlitePool;

use crate::core::Result;
use crate::db::models::{SavedClip, SavedClipFormat};

const SELECT_SAVED_CLIP: &str = "SELECT id, name, content, format, language, is_sensitive, created_at, updated_at FROM saved_clips";

pub async fn list_saved_clips(pool: &SqlitePool, keyword: Option<&str>) -> Result<Vec<SavedClip>> {
    let mut query = sqlx::QueryBuilder::new(SELECT_SAVED_CLIP);
    if let Some(keyword) = keyword.map(str::trim).filter(|keyword| !keyword.is_empty()) {
        query
            .push(" WHERE instr(lower(name), lower(")
            .push_bind(keyword)
            .push(")) > 0 OR instr(lower(content), lower(")
            .push_bind(keyword)
            .push(")) > 0");
    }
    query.push(" ORDER BY updated_at DESC, created_at DESC, id ASC");

    query
        .build_query_as::<SavedClip>()
        .fetch_all(pool)
        .await
        .context("failed to list saved clips")
        .map_err(Into::into)
}

pub async fn find_saved_clip(pool: &SqlitePool, id: &str) -> Result<Option<SavedClip>> {
    sqlx::query_as::<_, SavedClip>(
        "SELECT id, name, content, format, language, is_sensitive, created_at, updated_at \
         FROM saved_clips WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
    .context("failed to find saved clip")
    .map_err(Into::into)
}

pub async fn insert_saved_clip(pool: &SqlitePool, clip: &SavedClip) -> Result<()> {
    sqlx::query(
        "INSERT INTO saved_clips \
         (id, name, content, format, language, is_sensitive, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&clip.id)
    .bind(&clip.name)
    .bind(&clip.content)
    .bind(clip.format)
    .bind(clip.language.as_deref())
    .bind(clip.is_sensitive)
    .bind(clip.created_at)
    .bind(clip.updated_at)
    .execute(pool)
    .await
    .context("failed to insert saved clip")?;

    Ok(())
}

pub async fn update_saved_clip(
    pool: &SqlitePool,
    id: &str,
    name: &str,
    content: &str,
    format: SavedClipFormat,
    language: Option<&str>,
    is_sensitive: bool,
) -> Result<Option<SavedClip>> {
    sqlx::query_as::<_, SavedClip>(
        "UPDATE saved_clips SET name = ?, content = ?, format = ?, language = ?, \
         is_sensitive = ?, updated_at = ? WHERE id = ? \
         RETURNING id, name, content, format, language, is_sensitive, created_at, updated_at",
    )
    .bind(name)
    .bind(content)
    .bind(format)
    .bind(language)
    .bind(is_sensitive)
    .bind(chrono::Utc::now())
    .bind(id)
    .fetch_optional(pool)
    .await
    .context("failed to update saved clip")
    .map_err(Into::into)
}

pub async fn delete_saved_clip(pool: &SqlitePool, id: &str) -> Result<bool> {
    let result = sqlx::query("DELETE FROM saved_clips WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await
        .context("failed to delete saved clip")?;

    Ok(result.rows_affected() > 0)
}

#[cfg(test)]
mod tests {
    use chrono::Utc;

    use crate::db::models::SavedClipFormat;
    use crate::db::test_support::memory_pool;

    use super::{
        delete_saved_clip, find_saved_clip, insert_saved_clip, list_saved_clips, update_saved_clip,
    };
    use crate::db::models::SavedClip;

    fn clip(id: &str, name: &str, content: &str) -> SavedClip {
        let now = Utc::now();
        SavedClip {
            id: id.to_owned(),
            name: name.to_owned(),
            content: content.to_owned(),
            format: SavedClipFormat::PlainText,
            language: None,
            is_sensitive: false,
            created_at: now,
            updated_at: now,
        }
    }

    #[tokio::test]
    async fn saved_clips_support_search_update_and_delete() {
        let pool = memory_pool().await;
        insert_saved_clip(&pool, &clip("first", "Email signature", "Regards"))
            .await
            .unwrap();
        insert_saved_clip(&pool, &clip("second", "Code", "fn main() {}"))
            .await
            .unwrap();

        let search = list_saved_clips(&pool, Some("signature")).await.unwrap();
        assert_eq!(search.len(), 1);
        assert_eq!(search[0].id, "first");

        let updated = update_saved_clip(
            &pool,
            "first",
            "Work signature",
            "Thanks",
            SavedClipFormat::Markdown,
            None,
            true,
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(updated.name, "Work signature");
        assert_eq!(updated.format, SavedClipFormat::Markdown);
        assert!(updated.is_sensitive);

        assert_eq!(
            find_saved_clip(&pool, "first")
                .await
                .unwrap()
                .unwrap()
                .content,
            "Thanks"
        );
        assert!(delete_saved_clip(&pool, "first").await.unwrap());
        assert!(!delete_saved_clip(&pool, "first").await.unwrap());
    }
}
