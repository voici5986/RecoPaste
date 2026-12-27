//! 设置持久化。
//!
//! - 落盘位置：`<app_data_dir>/config/settings.json`（dev/prod 由 `core::paths` 的环境子目录隔离）。
//! - 写入流程：先写到 `settings.json.tmp`，再原子替换主文件，避免中途断电留下半截 JSON。
//! - 缺字段兼容：`Settings` 各结构体都 `#[serde(default)]`，新版本新增字段不影响旧文件。

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use anyhow::Context;
use tauri::AppHandle;
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

use crate::core::logging::safe_path_basename;
use crate::core::{AppError, Result};

use super::model::{
    Language, Settings, WINDOW_OPEN_GROUP_PREFIX, WINDOW_OPEN_SELECTION_ALL,
    WINDOW_OPEN_SELECTION_PRESERVE,
};

const FILENAME: &str = "settings.json";
const MAX_SETTINGS_FILE_BYTES: u64 = 4 * 1024 * 1024;

pub struct SettingsStore {
    path: RwLock<PathBuf>,
    current: RwLock<Settings>,
    updates: Arc<AsyncMutex<()>>,
}

impl SettingsStore {
    pub fn new(app: &AppHandle) -> Result<Self> {
        let dir = crate::core::paths::config_dir(app)?;
        fs::create_dir_all(&dir)
            .with_context(|| format!("failed to create dir at {}", safe_path_basename(&dir)))?;

        let path = dir.join(FILENAME);

        let current = match load_from_disk(&path) {
            Some(settings) => settings,
            None => {
                // 真·首次启动：用系统 locale 推导默认语言并落盘，之后所有读取都走常规分支。
                let settings = default_settings_with_system_locale();
                if let Err(err) = write_atomic(&path, &settings) {
                    log::warn!(
                        "persist first-run settings failed: {}",
                        crate::core::logging::root_cause(&err)
                    );
                }
                settings
            }
        };
        log::info!("settings store ready (settings.json)");

        Ok(Self {
            path: RwLock::new(path),
            current: RwLock::new(current),
            updates: Arc::new(AsyncMutex::new(())),
        })
    }

    /// Serializes settings changes with backup import and storage rebasing.
    pub(crate) async fn lock_updates(&self) -> OwnedMutexGuard<()> {
        self.updates.clone().lock_owned().await
    }

    pub fn snapshot(&self) -> Settings {
        self.current.read().expect("settings poisoned").clone()
    }

    /// 恢复默认设置，并同步需要立即生效的系统副作用；调用方须持有更新锁。
    pub fn reset(
        &self,
        apply_side_effects: impl FnMut(&Settings) -> Result<()>,
    ) -> Result<Settings> {
        let next = default_settings_with_system_locale();

        self.persist_with_side_effects(next, apply_side_effects)
    }

    /// 用 JSON patch 深度合并到当前设置，落盘后返回新快照。
    /// patch 必须是 object；非 object 视为「整个替换」语义不友好，直接报错。
    pub fn update(&self, patch: serde_json::Value) -> Result<Settings> {
        if !patch.is_object() {
            return Err(AppError::Other(anyhow::anyhow!(
                "settings patch must be a JSON object"
            )));
        }

        let mut guard = self.current.write().expect("settings poisoned");

        let mut merged = serde_json::to_value(&*guard)
            .context("failed to serialize current settings for merge")?;
        deep_merge(&mut merged, patch);

        let next: Settings = serde_json::from_value(merged)
            .map_err(|err| AppError::Other(anyhow::anyhow!("invalid settings patch: {err}")))?;

        validate_settings(&next)?;

        let path = self.path();
        write_atomic(&path, &next)?;
        *guard = next.clone();
        Ok(next)
    }

    /// 校验补丁并同步系统副作用；调用方须持有更新锁，覆盖整段提交过程。
    pub(crate) fn update_with_side_effects(
        &self,
        patch: serde_json::Value,
        apply_side_effects: impl FnMut(&Settings) -> Result<()>,
    ) -> Result<Settings> {
        let next = self.preview_update(patch)?;

        self.persist_with_side_effects(next, apply_side_effects)
    }

    /// 系统副作用成功后才持久化；失败时恢复旧系统状态并保留旧快照。
    fn persist_with_side_effects(
        &self,
        next: Settings,
        mut apply_side_effects: impl FnMut(&Settings) -> Result<()>,
    ) -> Result<Settings> {
        validate_settings(&next)?;
        let previous = self.snapshot();
        let result = apply_side_effects(&next).and_then(|()| self.persist_and_replace(next));

        let error = match result {
            Ok(settings) => return Ok(settings),
            Err(error) => error,
        };

        if let Err(rollback_error) = apply_side_effects(&previous) {
            log::error!(
                "restore settings side effects failed: {}",
                crate::core::logging::root_cause(&rollback_error)
            );
            let message = crate::i18n::commands::label(
                previous.appearance.language,
                crate::i18n::commands::Key::SettingsSystemRollbackFailed,
            );

            return Err(anyhow::anyhow!("{message} {error}; {rollback_error}").into());
        }

        Err(error)
    }

    /// Builds a validated settings snapshot without writing it to disk or memory.
    pub(crate) fn preview_update(&self, patch: serde_json::Value) -> Result<Settings> {
        if !patch.is_object() {
            return Err(AppError::Other(anyhow::anyhow!(
                "settings patch must be a JSON object"
            )));
        }

        let mut merged = serde_json::to_value(self.snapshot())
            .context("failed to serialize current settings for merge")?;
        deep_merge(&mut merged, patch);
        let next: Settings = serde_json::from_value(merged)
            .map_err(|err| AppError::Other(anyhow::anyhow!("invalid settings patch: {err}")))?;
        validate_settings(&next)?;
        Ok(next)
    }

    /// Loads and validates a full settings file without changing the active settings.
    pub(crate) fn parse_settings_file(path: &Path) -> Result<Settings> {
        let size = fs::metadata(path)
            .with_context(|| {
                format!(
                    "failed to read settings metadata {}",
                    safe_path_basename(path)
                )
            })?
            .len();
        if size > MAX_SETTINGS_FILE_BYTES {
            return Err(AppError::Other(anyhow::anyhow!(
                "settings file is too large"
            )));
        }
        let content = fs::read_to_string(path)
            .with_context(|| format!("failed to read {}", safe_path_basename(path)))?;
        let next: Settings = serde_json::from_str(&content)
            .map_err(|err| AppError::Other(anyhow::anyhow!("invalid settings file: {err}")))?;
        validate_settings(&next)?;
        Ok(next)
    }

    /// Replaces the in-memory snapshot after its matching file has been committed.
    pub(crate) fn replace_current(&self, next: Settings) -> Settings {
        *self.current.write().expect("settings poisoned") = next.clone();
        next
    }

    /// Persists a full validated settings snapshot and replaces the in-memory value.
    pub(crate) fn persist_and_replace(&self, next: Settings) -> Result<Settings> {
        validate_settings(&next)?;
        let path = self.path();
        write_atomic(&path, &next)?;
        Ok(self.replace_current(next))
    }

    /// 数据目录热切换后重新绑定设置文件，并把新路径里的设置加载进内存。
    pub fn rebase(&self, app: &AppHandle) -> Result<Settings> {
        let dir = crate::core::paths::config_dir(app)?;
        fs::create_dir_all(&dir)
            .with_context(|| format!("failed to create dir at {}", safe_path_basename(&dir)))?;
        let path = dir.join(FILENAME);
        let current = match load_from_disk(&path) {
            Some(settings) => settings,
            None => {
                let settings = default_settings_with_system_locale();
                write_atomic(&path, &settings)?;
                settings
            }
        };

        *self.path.write().expect("settings path poisoned") = path;
        *self.current.write().expect("settings poisoned") = current.clone();
        Ok(current)
    }

    fn path(&self) -> PathBuf {
        self.path.read().expect("settings path poisoned").clone()
    }
}

/// 生成默认设置，并沿用首次启动的系统语言推导规则。
fn default_settings_with_system_locale() -> Settings {
    let mut settings = Settings::default();
    if let Some(tag) = tauri_plugin_os::locale() {
        settings.appearance.language = Language::from_system_locale(&tag);
        log::info!(
            "default settings language from locale {tag}: {:?}",
            settings.appearance.language
        );
    }
    settings
}

/// 返回 `None` 表示主文件不存在（首次启动），调用方据此走「初始化默认」分支；
/// 读取过程中遇到 IO/解析错误会打 warn，并返回 `Settings::default()` 包装在 `Some` 里——
/// 这条路径表示「文件存在但坏了」，不要当成首次启动覆盖系统 locale。
fn load_from_disk(path: &Path) -> Option<Settings> {
    if !path.exists() {
        return None;
    }

    match fs::read_to_string(path).and_then(|content| {
        let settings = serde_json::from_str::<Settings>(&content)
            .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
        // 只迁移已存在的字段，保留当前版本不认识的设置。
        let mut document = serde_json::from_str::<serde_json::Value>(&content)?;
        if let Some(value) = document.pointer_mut("/clipboard/history/maxCount") {
            let normalized = serde_json::json!(settings.clipboard.history.max_count);
            if *value != normalized {
                *value = normalized;
                if let Err(err) = write_atomic(path, &document) {
                    log::warn!("history count migration could not be persisted: {err}");
                }
            }
        }
        Ok(settings)
    }) {
        Ok(settings) => Some(settings),
        Err(err) => {
            log::warn!("settings file settings.json unreadable, using defaults: {err}");
            Some(Settings::default())
        }
    }
}

/// 写入策略：把新内容写到 tmp 后 rename 成主文件；rename 在同一文件系统下是原子的。
fn write_atomic(path: &Path, settings: &impl serde::Serialize) -> Result<()> {
    let json = serde_json::to_string_pretty(settings).context("failed to serialize settings")?;

    let tmp = path.with_extension("json.tmp");
    {
        let mut file = fs::File::create(&tmp).with_context(|| {
            format!(
                "failed to create tmp settings at {}",
                safe_path_basename(&tmp)
            )
        })?;
        file.write_all(json.as_bytes()).with_context(|| {
            format!(
                "failed to write tmp settings at {}",
                safe_path_basename(&tmp)
            )
        })?;
        file.sync_all().ok();
    }
    fs::rename(&tmp, path).with_context(|| {
        format!(
            "failed to promote tmp settings to {}",
            safe_path_basename(path)
        )
    })?;
    Ok(())
}

/// 校验设置之间的跨字段约束，避免非法配置写入磁盘。
fn validate_settings(settings: &Settings) -> Result<()> {
    validate_window_open_group(&settings.clipboard.window.select_group_on_open)?;

    let open_clipboard = normalize_shortcut_value(&settings.shortcuts.open_clipboard);
    let open_preference = normalize_shortcut_value(&settings.shortcuts.open_preference);

    if open_clipboard.is_empty() || open_preference.is_empty() {
        return Ok(());
    }

    if open_clipboard == open_preference {
        return Err(AppError::Other(anyhow::anyhow!(
            "global shortcuts must be unique"
        )));
    }

    Ok(())
}

/// 校验打开剪贴板窗口时选中分组的字符串编码，避免非法设置值落盘。
fn validate_window_open_group(value: &str) -> Result<()> {
    if value == WINDOW_OPEN_SELECTION_PRESERVE || value == WINDOW_OPEN_SELECTION_ALL {
        return Ok(());
    }

    let Some(group_id) = value.strip_prefix(WINDOW_OPEN_GROUP_PREFIX) else {
        return Err(AppError::Other(anyhow::anyhow!(
            "open group selection is invalid"
        )));
    };

    if group_id.trim().is_empty() {
        return Err(AppError::Other(anyhow::anyhow!(
            "open group selection is invalid"
        )));
    }

    Ok(())
}

/// 归一化快捷键字面量，供跨字段校验忽略大小写和多余空白。
fn normalize_shortcut_value(value: &str) -> String {
    value
        .split('+')
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .map(str::to_ascii_lowercase)
        .collect::<Vec<_>>()
        .join("+")
}

fn deep_merge(base: &mut serde_json::Value, patch: serde_json::Value) {
    match (base, patch) {
        (serde_json::Value::Object(base_map), serde_json::Value::Object(patch_map)) => {
            for (k, v) in patch_map {
                match base_map.get_mut(&k) {
                    Some(existing) if existing.is_object() && v.is_object() => {
                        deep_merge(existing, v);
                    }
                    _ => {
                        base_map.insert(k, v);
                    }
                }
            }
        }
        (slot, patch) => {
            *slot = patch;
        }
    }
}

/// 为跨模块的设置持久化测试创建隔离的默认配置。
#[cfg(test)]
pub(crate) fn test_store(directory: &Path) -> SettingsStore {
    let path = directory.join(FILENAME);
    let current = Settings::default();
    write_atomic(&path, &current).unwrap();

    SettingsStore {
        path: RwLock::new(path),
        current: RwLock::new(current),
        updates: Arc::new(AsyncMutex::new(())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ui_font_defaults_to_bundled_and_persists_system_choice() {
        use crate::settings::{Theme, UiFont};

        let directory = tempfile::tempdir().unwrap();
        let store = test_store(directory.path());
        let legacy: Settings = serde_json::from_value(serde_json::json!({
            "appearance": { "theme": "dark", "language": "en-US" }
        }))
        .unwrap();
        assert_eq!(legacy.appearance.ui_font, UiFont::Bundled);
        assert_eq!(legacy.appearance.theme, Theme::Dark);
        assert_eq!(legacy.appearance.language, Language::EnUS);
        assert_eq!(store.snapshot().appearance.ui_font, UiFont::Bundled);

        store
            .update(serde_json::json!({ "appearance": { "uiFont": "system" } }))
            .unwrap();
        let saved = SettingsStore::parse_settings_file(&store.path()).unwrap();
        assert_eq!(saved.appearance.ui_font, UiFont::System);
        assert_eq!(saved, store.snapshot());
    }

    #[test]
    fn system_effect_failure_returns_error_without_persisting_settings() {
        let directory = tempfile::tempdir().unwrap();
        let store = test_store(directory.path());
        let previous = store.snapshot();
        let original_file = fs::read(store.path()).unwrap();

        let result = store.update_with_side_effects(
            serde_json::json!({ "general": { "autoStart": true } }),
            |settings| {
                if settings.general.auto_start {
                    return Err(anyhow::anyhow!("permission denied").into());
                }

                Ok(())
            },
        );

        let error = result.expect_err("a failed Windows integration must reach the caller");
        assert_eq!(error.to_string(), "permission denied");
        assert_eq!(store.snapshot(), previous);
        assert_eq!(fs::read(store.path()).unwrap(), original_file);
    }

    #[test]
    fn successful_system_update_applies_effects_before_persisting() {
        let directory = tempfile::tempdir().unwrap();
        let store = test_store(directory.path());
        let original_file = fs::read(store.path()).unwrap();
        let mut applied = Vec::new();

        let next = store
            .update_with_side_effects(
                serde_json::json!({ "general": { "autoStart": true, "dockIcon": true } }),
                |settings| {
                    assert_eq!(fs::read(store.path()).unwrap(), original_file);
                    assert!(!store.snapshot().general.auto_start);
                    applied.push((settings.general.auto_start, settings.general.dock_icon));

                    Ok(())
                },
            )
            .unwrap();

        assert_eq!(applied, [(true, true)]);
        assert_eq!(store.snapshot(), next);
        assert_eq!(
            SettingsStore::parse_settings_file(&store.path()).unwrap(),
            next
        );
    }

    #[test]
    fn persistence_failure_restores_previous_system_state() {
        let directory = tempfile::tempdir().unwrap();
        let store = test_store(directory.path());
        let previous = store.snapshot();
        let original_file = fs::read(store.path()).unwrap();
        let mut applied = Vec::new();
        fs::create_dir(store.path().with_extension("json.tmp")).unwrap();

        let result = store.update_with_side_effects(
            serde_json::json!({ "general": { "autoStart": true, "dockIcon": true } }),
            |settings| {
                applied.push((settings.general.auto_start, settings.general.dock_icon));

                Ok(())
            },
        );

        assert!(result.is_err());
        assert_eq!(applied, [(true, true), (false, false)]);
        assert_eq!(store.snapshot(), previous);
        assert_eq!(fs::read(store.path()).unwrap(), original_file);
    }

    #[test]
    fn taskbar_failure_restores_a_successful_autostart_change() {
        let directory = tempfile::tempdir().unwrap();
        let store = test_store(directory.path());
        let previous = store.snapshot();
        let original_file = fs::read(store.path()).unwrap();
        let mut system = previous.general.clone();

        let result = store.update_with_side_effects(
            serde_json::json!({ "general": { "autoStart": true, "dockIcon": true } }),
            |settings| {
                system.auto_start = settings.general.auto_start;
                if settings.general.dock_icon {
                    return Err(anyhow::anyhow!("taskbar update rejected").into());
                }
                system.dock_icon = settings.general.dock_icon;

                Ok(())
            },
        );

        assert_eq!(result.unwrap_err().to_string(), "taskbar update rejected");
        assert_eq!(system, previous.general);
        assert_eq!(store.snapshot(), previous);
        assert_eq!(fs::read(store.path()).unwrap(), original_file);
    }

    #[test]
    fn invalid_settings_do_not_touch_system_integrations() {
        let directory = tempfile::tempdir().unwrap();
        let store = test_store(directory.path());
        let previous = store.snapshot();
        let original_file = fs::read(store.path()).unwrap();
        let mut called = false;

        let result = store.update_with_side_effects(
            serde_json::json!({
                "general": { "autoStart": true },
                "shortcuts": { "openPreference": previous.shortcuts.open_clipboard },
            }),
            |_| {
                called = true;

                Ok(())
            },
        );

        assert!(result.is_err());
        assert!(!called);
        assert_eq!(store.snapshot(), previous);
        assert_eq!(fs::read(store.path()).unwrap(), original_file);
    }

    #[test]
    fn reset_keeps_saved_settings_when_a_system_effect_fails() {
        let directory = tempfile::tempdir().unwrap();
        let store = test_store(directory.path());
        let previous = store
            .update(serde_json::json!({ "general": { "autoStart": true, "dockIcon": true } }))
            .unwrap();
        let original_file = fs::read(store.path()).unwrap();
        let mut applied = Vec::new();

        let result = store.reset(|settings| {
            applied.push((settings.general.auto_start, settings.general.dock_icon));
            if !settings.general.auto_start {
                return Err(anyhow::anyhow!("permission denied").into());
            }

            Ok(())
        });

        assert_eq!(result.unwrap_err().to_string(), "permission denied");
        assert_eq!(applied, [(false, false), (true, true)]);
        assert_eq!(store.snapshot(), previous);
        assert_eq!(fs::read(store.path()).unwrap(), original_file);
    }

    #[test]
    fn rollback_failure_is_reported_in_the_previous_settings_language() {
        for (language, message) in [
            ("zh-CN", "设置未保存，部分系统状态也未能恢复"),
            (
                "en-US",
                "Settings were not saved, and some system changes could not be undone",
            ),
        ] {
            let directory = tempfile::tempdir().unwrap();
            let store = test_store(directory.path());
            let previous = store
                .update(serde_json::json!({ "appearance": { "language": language } }))
                .unwrap();
            let original_file = fs::read(store.path()).unwrap();

            let result = store.update_with_side_effects(
                serde_json::json!({ "general": { "autoStart": true } }),
                |_| Err(anyhow::anyhow!("permission denied").into()),
            );

            let error = serde_json::to_value(result.unwrap_err()).unwrap();
            assert!(error["message"].as_str().unwrap().contains(message));
            assert!(error["message"]
                .as_str()
                .unwrap()
                .contains("permission denied"));
            assert_eq!(store.snapshot(), previous);
            assert_eq!(fs::read(store.path()).unwrap(), original_file);
        }
    }

    #[test]
    fn deep_merge_overrides_leaves_and_recurses_objects() {
        let mut base = serde_json::json!({
            "general": {"autoStart": false, "trayIcon": true},
            "clipboard": {"history": {"maxCount": 0}},
        });
        let patch = serde_json::json!({
            "general": {"autoStart": true},
            "clipboard": {"history": {"maxCount": 500}},
        });
        deep_merge(&mut base, patch);
        assert_eq!(
            base,
            serde_json::json!({
                "general": {"autoStart": true, "trayIcon": true},
                "clipboard": {"history": {"maxCount": 500}},
            })
        );
    }

    #[test]
    fn deep_merge_replaces_arrays_wholesale() {
        let mut base = serde_json::json!({"itemActions": ["copy", "star", "delete"]});
        let patch = serde_json::json!({"itemActions": ["copy", "pastePlain"]});
        deep_merge(&mut base, patch);
        assert_eq!(
            base,
            serde_json::json!({"itemActions": ["copy", "pastePlain"]})
        );
    }

    #[test]
    fn validate_settings_rejects_duplicate_global_shortcuts() {
        let mut settings = Settings::default();
        settings.shortcuts.open_preference = settings.shortcuts.open_clipboard.clone();

        assert!(validate_settings(&settings).is_err());
    }

    #[test]
    fn validate_settings_allows_empty_global_shortcuts() {
        let mut settings = Settings::default();
        settings.shortcuts.open_preference = String::new();

        assert!(validate_settings(&settings).is_ok());
    }

    #[test]
    fn history_count_migrates_old_limits_and_preserves_smaller_values() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILENAME);
        assert_eq!(Settings::default().clipboard.history.max_count, 9999);
        for (old, expected) in [
            (0, 9999),
            (1, 1),
            (500, 500),
            (9999, 9999),
            (10_000, 10_000),
            (100_000, 100_000),
            (100_001, 100_000),
            (u32::MAX, 100_000),
        ] {
            let document = serde_json::json!({"clipboard":{"history":{"maxCount":old,"cleanupIntervalHours":3}},"unknown":true});
            fs::write(&path, document.to_string()).unwrap();
            let loaded = load_from_disk(&path).unwrap();
            assert_eq!(loaded.clipboard.history.max_count, expected);
            assert_eq!(loaded.clipboard.history.cleanup_interval_hours, 3);
            let saved: serde_json::Value =
                serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            assert_eq!(saved["clipboard"]["history"]["maxCount"], expected);
            assert_eq!(saved["unknown"], true);
        }
    }

    #[test]
    fn missing_fields_fall_back_to_defaults() {
        let partial = r#"{"general": {"autoStart": true}}"#;
        let parsed: Settings = serde_json::from_str(partial).unwrap();
        assert!(parsed.general.auto_start);
        assert!(!parsed.general.run_as_admin);
        assert!(parsed.general.tray_icon, "default kept");
        assert_eq!(parsed.shortcuts.open_clipboard, "Alt+Shift+C");
        assert_eq!(parsed.clipboard.capture.max_image_mb, 30);
        assert!(!parsed.clipboard.content.copy_then_hide_window);
        assert!(
            parsed
                .clipboard
                .content
                .delete_favorite_items_only_in_favorite_group
        );
        assert!(!parsed.clipboard.content.delete_favorite_items);
        assert!(parsed.clipboard.content.delete_favorite_confirm);
        assert!(!parsed.clipboard.content.delete_pinned_items);
        assert!(parsed.clipboard.content.delete_pinned_confirm);
        assert!(!parsed.clipboard.content.update_on_reuse);
        assert_eq!(
            parsed.clipboard.preview.text_mode,
            crate::settings::PreviewTextMode::PlainText
        );
        assert_eq!(parsed.clipboard.history.cleanup_interval_hours, 0);
        assert!(parsed.clipboard.window.scroll_to_top_on_open);
        assert_eq!(
            parsed.clipboard.window.select_range_on_open,
            crate::settings::WindowOpenRangeSelection::Preserve
        );
        assert_eq!(
            parsed.clipboard.window.select_category_on_open,
            crate::settings::WindowOpenCategorySelection::Preserve
        );
        assert_eq!(
            parsed.clipboard.window.select_group_on_open,
            crate::settings::WINDOW_OPEN_SELECTION_PRESERVE
        );
    }

    #[test]
    fn legacy_clipboard_sort_values_are_ignored_and_removed_on_write() {
        for legacy_sort in ["createdAtDesc", "updatedAtDesc", "useCountDesc"] {
            let settings: Settings = serde_json::from_value(serde_json::json!({
                "clipboard": { "content": { "sort": legacy_sort } }
            }))
            .unwrap();
            let serialized = serde_json::to_value(settings).unwrap();

            assert!(serialized["clipboard"]["content"].get("sort").is_none());
        }
    }

    #[test]
    fn explicit_image_limit_is_preserved() {
        let saved = r#"{"clipboard":{"capture":{"maxImageMb":100}}}"#;
        let parsed: Settings = serde_json::from_str(saved).unwrap();

        assert_eq!(parsed.clipboard.capture.max_image_mb, 100);
    }

    #[test]
    fn preview_text_mode_accepts_auto_and_plain_text_values() {
        let auto: Settings = serde_json::from_value(serde_json::json!({
            "clipboard": { "preview": { "textMode": "auto" } }
        }))
        .unwrap();
        assert_eq!(
            auto.clipboard.preview.text_mode,
            crate::settings::PreviewTextMode::Auto
        );

        let plain: Settings = serde_json::from_value(serde_json::json!({
            "clipboard": { "preview": { "textMode": "plainText" } }
        }))
        .unwrap();
        assert_eq!(
            plain.clipboard.preview.text_mode,
            crate::settings::PreviewTextMode::PlainText
        );
    }

    #[test]
    fn preview_text_mode_patch_round_trips_through_storage() {
        let directory = tempfile::tempdir().unwrap();
        let store = test_store(directory.path());

        let updated = store
            .update(serde_json::json!({
                "clipboard": { "preview": { "textMode": "auto" } }
            }))
            .unwrap();

        assert_eq!(
            updated.clipboard.preview.text_mode,
            crate::settings::PreviewTextMode::Auto
        );
        assert_eq!(
            SettingsStore::parse_settings_file(&store.path()).unwrap(),
            updated
        );
    }

    #[test]
    fn validate_settings_rejects_invalid_open_group_selection() {
        let mut settings = Settings::default();
        settings.clipboard.window.select_group_on_open = "invalid".to_owned();

        assert!(validate_settings(&settings).is_err());
    }
}
