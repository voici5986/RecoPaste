//! 用户手动维护的文本片段与模板。

use std::collections::HashMap;
use std::sync::OnceLock;

use chrono::{DateTime, Local, Utc};
use regex::Regex;
use serde::Serialize;

use crate::core::AppError;
use crate::db::models::{SavedClip, SavedClipFormat};

const MAX_NAME_CHARS: usize = 80;
const MAX_CONTENT_BYTES: usize = 1024 * 1024;
const MAX_RENDERED_BYTES: usize = 4 * 1024 * 1024;
const MAX_TEMPLATE_VALUE_CHARS: usize = 100_000;
const MAX_TEMPLATE_VARIABLES: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SavedClipValidationError {
    InvalidInput,
    InvalidTemplateValues,
    RenderedContentTooLarge,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedClipView {
    #[serde(flatten)]
    pub clip: SavedClip,
    pub template_variables: Vec<String>,
}

impl From<SavedClip> for SavedClipView {
    fn from(clip: SavedClip) -> Self {
        let template_variables = template_variables(&clip.content);

        Self {
            clip,
            template_variables,
        }
    }
}

/// Validates and normalizes the fields accepted from the saved-clip editor.
pub fn normalize_input(
    name: &str,
    content: &str,
    format: SavedClipFormat,
    language: Option<&str>,
) -> std::result::Result<
    (String, String, SavedClipFormat, Option<String>, bool),
    SavedClipValidationError,
> {
    let name = name.trim();
    if name.is_empty()
        || name.chars().count() > MAX_NAME_CHARS
        || content.trim().is_empty()
        || content.len() > MAX_CONTENT_BYTES
    {
        return Err(SavedClipValidationError::InvalidInput);
    }

    let language = if format == SavedClipFormat::Code {
        language
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    } else {
        None
    };
    if language.as_deref().is_some_and(|value| {
        value.len() > 32
            || !value.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'#' | b'-' | b'_')
            })
    }) {
        return Err(SavedClipValidationError::InvalidInput);
    }
    if template_variables(content).len() > MAX_TEMPLATE_VARIABLES {
        return Err(SavedClipValidationError::InvalidInput);
    }

    let is_sensitive = crate::clipboard::contains_secret(content);

    Ok((
        name.to_owned(),
        content.to_owned(),
        format,
        language,
        is_sensitive,
    ))
}

/// Lists unique user fields in first-use order; built-in date and time fields are omitted.
pub fn template_variables(content: &str) -> Vec<String> {
    let mut seen = HashMap::new();
    let mut variables = Vec::new();

    for capture in placeholder_regex().captures_iter(content) {
        let Some(name) = capture.get(1).map(|value| value.as_str()) else {
            continue;
        };
        if matches!(name, "date" | "time") || seen.insert(name.to_owned(), ()).is_some() {
            continue;
        }

        variables.push(name.to_owned());
    }

    variables
}

/// Replaces saved-template fields and local date/time tokens with bounded output.
pub fn render_template(
    content: &str,
    values: &HashMap<String, String>,
    now: DateTime<Local>,
) -> std::result::Result<String, SavedClipValidationError> {
    let mut rendered = String::with_capacity(content.len());
    let mut cursor = 0;

    for capture in placeholder_regex().captures_iter(content) {
        let Some(whole) = capture.get(0) else {
            continue;
        };
        let Some(name) = capture.get(1).map(|value| value.as_str()) else {
            continue;
        };

        rendered.push_str(&content[cursor..whole.start()]);
        match name {
            "date" => rendered.push_str(&now.format("%Y-%m-%d").to_string()),
            "time" => rendered.push_str(&now.format("%H:%M").to_string()),
            _ => {
                let value = values
                    .get(name)
                    .filter(|value| value.chars().count() <= MAX_TEMPLATE_VALUE_CHARS)
                    .ok_or(SavedClipValidationError::InvalidTemplateValues)?;
                rendered.push_str(value);
            }
        }

        if rendered.len() > MAX_RENDERED_BYTES {
            return Err(SavedClipValidationError::RenderedContentTooLarge);
        }
        cursor = whole.end();
    }

    rendered.push_str(&content[cursor..]);
    if rendered.len() > MAX_RENDERED_BYTES {
        return Err(SavedClipValidationError::RenderedContentTooLarge);
    }

    Ok(rendered)
}

/// Builds a persisted saved clip with stable identity and local timestamps.
pub fn build_clip(
    id: String,
    name: &str,
    content: &str,
    format: SavedClipFormat,
    language: Option<&str>,
    created_at: DateTime<Utc>,
) -> std::result::Result<SavedClip, SavedClipValidationError> {
    let (name, content, format, language, is_sensitive) =
        normalize_input(name, content, format, language)?;

    Ok(SavedClip {
        id,
        name,
        content,
        format,
        language,
        is_sensitive,
        created_at,
        updated_at: Utc::now(),
    })
}

pub fn validation_error(app: &tauri::AppHandle, error: SavedClipValidationError) -> AppError {
    let key = match error {
        SavedClipValidationError::InvalidInput => crate::i18n::commands::Key::SavedClipInvalidInput,
        SavedClipValidationError::InvalidTemplateValues => {
            crate::i18n::commands::Key::SavedClipTemplateValuesRequired
        }
        SavedClipValidationError::RenderedContentTooLarge => {
            crate::i18n::commands::Key::SavedClipTemplateOutputTooLarge
        }
    };

    AppError::Clipboard(
        crate::i18n::commands::label(crate::i18n::current_language(app), key).to_owned(),
    )
}

fn placeholder_regex() -> &'static Regex {
    static PLACEHOLDER_REGEX: OnceLock<Regex> = OnceLock::new();
    PLACEHOLDER_REGEX.get_or_init(|| {
        Regex::new(r"\{\{\s*([A-Za-z][A-Za-z0-9_]{0,63})\s*\}\}")
            .expect("saved clip placeholder regex is valid")
    })
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use chrono::{Local, TimeZone};

    use super::{normalize_input, render_template, template_variables, SavedClipValidationError};
    use crate::db::models::SavedClipFormat;

    #[test]
    fn template_variables_are_unique_and_keep_first_use_order() {
        assert_eq!(
            template_variables("{{name}} {{date}} {{email}} {{name}} {{time}}"),
            vec!["name", "email"]
        );
    }

    #[test]
    fn renders_user_values_and_local_date_time() {
        let now = Local.with_ymd_and_hms(2026, 12, 23, 9, 7, 0).unwrap();
        let values = HashMap::from([(String::from("name"), String::from("Lin"))]);

        let rendered = render_template("Hello {{name}} · {{date}} {{time}}", &values, now).unwrap();

        assert_eq!(rendered, "Hello Lin · 2026-12-23 09:07");
    }

    #[test]
    fn missing_template_values_are_rejected() {
        let now = Local.with_ymd_and_hms(2026, 12, 23, 9, 7, 0).unwrap();

        assert_eq!(
            render_template("Hello {{name}}", &HashMap::new(), now),
            Err(SavedClipValidationError::InvalidTemplateValues)
        );
    }

    #[test]
    fn saved_clip_normalizes_name_and_marks_detected_secrets() {
        let content = "-----BEGIN PRIVATE KEY-----";
        let (name, normalized, format, language, is_sensitive) =
            normalize_input("  Key  ", content, SavedClipFormat::Code, Some("rust")).unwrap();

        assert_eq!(name, "Key");
        assert_eq!(normalized, content);
        assert_eq!(format, SavedClipFormat::Code);
        assert_eq!(language.as_deref(), Some("rust"));
        assert!(is_sensitive);
    }

    #[test]
    fn rejects_templates_with_too_many_fields() {
        let content = (0..33)
            .map(|index| format!("{{{{field_{index}}}}}"))
            .collect::<Vec<_>>()
            .join(" ");

        assert_eq!(
            normalize_input("Too many", &content, SavedClipFormat::PlainText, None),
            Err(SavedClipValidationError::InvalidInput)
        );
    }
}
