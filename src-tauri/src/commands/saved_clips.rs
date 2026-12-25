use std::collections::HashMap;
use std::sync::Arc;

use chrono::Utc;
use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::clipboard::{write_text_content, WritebackGuard};
use crate::core::events::SAVED_CLIPS_UPDATED_EVENT;
use crate::core::{AppError, Result};
use crate::db::models::{SavedClip, SavedClipFormat};
use crate::db::{self, DatabaseState};
use crate::saved_clips::{self as saved_clip_logic, SavedClipView};
use crate::window::{self, CLIPBOARD_WINDOW_LABEL};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedClipInput {
    pub name: String,
    pub content: String,
    pub format: SavedClipFormat,
    pub language: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UseSavedClipInput {
    pub id: String,
    pub action: SavedClipUseAction,
    #[serde(default)]
    pub values: HashMap<String, String>,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SavedClipUseAction {
    Copy,
    Paste,
}

#[tauri::command]
pub async fn list_saved_clips(
    app: AppHandle,
    db: State<'_, DatabaseState>,
    keyword: Option<String>,
) -> Result<Vec<SavedClipView>> {
    let _task = super::track_operation(&app, "list-saved-clips")?;
    let pool = db.pool().await;
    let clips = db::saved_clips::list_saved_clips(&pool, keyword.as_deref()).await?;

    Ok(clips.into_iter().map(Into::into).collect())
}

#[tauri::command]
pub async fn create_saved_clip(
    app: AppHandle,
    db: State<'_, DatabaseState>,
    input: SavedClipInput,
) -> Result<SavedClipView> {
    let _task = super::track_operation(&app, "create-saved-clip")?;
    let clip = build_saved_clip(&app, uuid::Uuid::new_v4().to_string(), input)?;
    let pool = db.pool().await;
    db::saved_clips::insert_saved_clip(&pool, &clip).await?;
    emit_saved_clips_updated(&app);

    Ok(clip.into())
}

#[tauri::command]
pub async fn update_saved_clip(
    app: AppHandle,
    db: State<'_, DatabaseState>,
    id: String,
    input: SavedClipInput,
) -> Result<SavedClipView> {
    let _task = super::track_operation(&app, "update-saved-clip")?;
    let normalized = normalize_saved_clip_input(&app, input)?;
    let pool = db.pool().await;
    let clip = db::saved_clips::update_saved_clip(
        &pool,
        &id,
        &normalized.0,
        &normalized.1,
        normalized.2,
        normalized.3.as_deref(),
        normalized.4,
    )
    .await?
    .ok_or_else(|| saved_clip_error(&app, crate::i18n::commands::Key::SavedClipNotFound))?;
    emit_saved_clips_updated(&app);

    Ok(clip.into())
}

#[tauri::command]
pub async fn delete_saved_clip(
    app: AppHandle,
    db: State<'_, DatabaseState>,
    id: String,
) -> Result<bool> {
    let _task = super::track_operation(&app, "delete-saved-clip")?;
    let pool = db.pool().await;
    let deleted = db::saved_clips::delete_saved_clip(&pool, &id).await?;
    if deleted {
        emit_saved_clips_updated(&app);
    }

    Ok(deleted)
}

#[tauri::command]
pub async fn use_saved_clip(
    app: AppHandle,
    db: State<'_, DatabaseState>,
    guard: State<'_, Arc<WritebackGuard>>,
    input: UseSavedClipInput,
) -> Result<()> {
    let _task = super::track_operation(&app, "use-saved-clip")?;
    let target = match input.action {
        SavedClipUseAction::Paste => Some(window::capture_paste_target(&app)?),
        SavedClipUseAction::Copy => None,
    };
    let pool = db.pool().await;
    let clip = db::saved_clips::find_saved_clip(&pool, &input.id)
        .await?
        .ok_or_else(|| saved_clip_error(&app, crate::i18n::commands::Key::SavedClipNotFound))?;
    let rendered =
        saved_clip_logic::render_template(&clip.content, &input.values, chrono::Local::now())
            .map_err(|error| saved_clip_logic::validation_error(&app, error))?;

    if let Some(target) = target {
        target
            .restore(&app, window::PasteSource::SavedClips)
            .await?;
    }
    write_text_content(guard.inner().as_ref(), &rendered)?;

    if let Some(target) = target {
        return crate::keystroke::paste_to_target(&app, target).await;
    }

    let settings = app.state::<crate::settings::SettingsStore>().snapshot();
    if settings.clipboard.content.copy_then_hide_window && !window::is_clipboard_window_pinned() {
        if let Err(error) = window::set_clipboard_window_editing(&app, false) {
            log::warn!("restore clipboard target before saved clip hide failed: {error:?}");
        }
        window::hide_window(&app, CLIPBOARD_WINDOW_LABEL)?;
    }

    Ok(())
}

fn build_saved_clip(app: &AppHandle, id: String, input: SavedClipInput) -> Result<SavedClip> {
    saved_clip_logic::build_clip(
        id,
        &input.name,
        &input.content,
        input.format,
        input.language.as_deref(),
        Utc::now(),
    )
    .map_err(|error| saved_clip_logic::validation_error(app, error))
}

fn normalize_saved_clip_input(
    app: &AppHandle,
    input: SavedClipInput,
) -> Result<(String, String, SavedClipFormat, Option<String>, bool)> {
    saved_clip_logic::normalize_input(
        &input.name,
        &input.content,
        input.format,
        input.language.as_deref(),
    )
    .map_err(|error| saved_clip_logic::validation_error(app, error))
}

fn emit_saved_clips_updated(app: &AppHandle) {
    if let Err(error) = app.emit(SAVED_CLIPS_UPDATED_EVENT, ()) {
        log::warn!("emit {SAVED_CLIPS_UPDATED_EVENT} failed: {error}");
    }
}

fn saved_clip_error(app: &AppHandle, key: crate::i18n::commands::Key) -> AppError {
    AppError::Clipboard(
        crate::i18n::commands::label(crate::i18n::current_language(app), key).to_owned(),
    )
}
