use tauri::{AppHandle, Emitter, Manager};

use crate::core::events::SETTINGS_UPDATED_EVENT;
use crate::core::Result;
use crate::settings::{Settings, SettingsStore};
use crate::{admin, autostart, shortcut, tray, window};

#[tauri::command]
pub async fn get_settings(app: AppHandle) -> Result<Settings> {
    let _task = super::track_operation(&app, "get-settings")?;
    Ok(app.state::<SettingsStore>().snapshot())
}

/// 暂停当前全局快捷键注册；用于前端录入快捷键期间避免旧绑定被触发。
#[tauri::command]
pub async fn suspend_global_shortcuts(app: AppHandle) -> Result<()> {
    let _task = super::track_operation(&app, "suspend-global-shortcuts")?;
    shortcut::suspend(&app)
}

/// 按当前设置快照恢复全局快捷键注册；录入结束、取消或失焦时调用。
#[tauri::command]
pub async fn resume_global_shortcuts(app: AppHandle) -> Result<()> {
    let _task = super::track_operation(&app, "resume-global-shortcuts")?;
    shortcut::resume(&app)
}

/// 用 JSON patch 深度合并到现设置。返回合并后的完整快照。
/// 若 `shortcuts` 段被改动，会顺带重注册全局快捷键；
/// 若 `general.autoStart` / `general.dockIcon` 被改动，先同步 Windows 集成，失败则不落盘；
/// 若 `general.trayIcon` 或 `appearance.language` 被改动，重建托盘菜单/显隐。
#[tauri::command]
pub async fn update_settings(app: AppHandle, patch: serde_json::Value) -> Result<Settings> {
    let (_task, _settings_guard) = super::begin_settings_update(&app).await?;
    let settings_store = app.state::<SettingsStore>();
    let patch_obj = patch.as_object();
    let changes_count = patch.pointer("/clipboard/history/maxCount").is_some();
    let changes_retention = patch.pointer("/clipboard/history/retention").is_some();
    let touches_shortcuts = patch_obj
        .map(|m| m.contains_key("shortcuts"))
        .unwrap_or(false);
    let touches_tray = patch_obj
        .map(|m| {
            m.get("general")
                .and_then(|v| v.as_object())
                .is_some_and(|g| g.contains_key("trayIcon"))
                || m.get("appearance")
                    .and_then(|v| v.as_object())
                    .is_some_and(|a| a.contains_key("language"))
        })
        .unwrap_or(false);
    let touches_auto_start = patch_touches_general_setting(&patch, "autoStart");
    let touches_dock_icon = patch_touches_general_setting(&patch, "dockIcon");
    let touches_run_as_admin = patch_touches_general_setting(&patch, "runAsAdmin");

    let next = settings_store.update_with_side_effects(patch, |settings| {
        apply_general_side_effects(&app, settings, touches_auto_start, touches_dock_icon)
    })?;

    if touches_shortcuts {
        if let Err(err) = shortcut::apply(&app, &next.shortcuts) {
            log::warn!("re-apply shortcuts after settings update failed: {err}");
        }
    }

    if touches_tray {
        if let Err(err) = tray::apply(&app, &next) {
            log::warn!("re-apply tray after settings update failed: {err}");
        }
    }

    if touches_run_as_admin {
        admin::sync_scheduled_task(next.general.run_as_admin);
    }

    if changes_count {
        crate::clipboard::request_count_cleanup(&app);
    }
    if changes_retention {
        crate::clipboard::request_retention_cleanup(&app);
    }
    emit_settings_updated(&app, &next);

    Ok(next)
}

/// 恢复所有设置默认值，保留历史记录与资源文件。
#[tauri::command]
pub async fn reset_settings(app: AppHandle) -> Result<Settings> {
    let (_task, _settings_guard) = super::begin_settings_update(&app).await?;
    let settings_store = app.state::<SettingsStore>();
    let next =
        settings_store.reset(|settings| apply_general_side_effects(&app, settings, true, true))?;

    apply_reset_side_effects(&app, &next);
    emit_settings_updated(&app, &next);

    Ok(next)
}

/// 重置后应用其余设置副作用；这些非 Windows 集成失败只记日志。
fn apply_reset_side_effects(app: &AppHandle, settings: &Settings) {
    if let Err(err) = shortcut::apply(app, &settings.shortcuts) {
        log::warn!("reset shortcuts failed: {err}");
    }

    if let Err(err) = tray::apply(app, settings) {
        log::warn!("reset tray failed: {err}");
    }

    admin::sync_scheduled_task(settings.general.run_as_admin);
}

/// 将自启与任务栏设置同步到 Windows，错误交由设置提交入口处理。
fn apply_general_side_effects(
    app: &AppHandle,
    settings: &Settings,
    auto_start_touched: bool,
    dock_icon_touched: bool,
) -> Result<()> {
    let language = crate::i18n::current_language(app);
    let mut errors = Vec::new();
    if auto_start_touched {
        if let Err(error) = autostart::set_enabled(app, settings.general.auto_start) {
            errors.push((
                crate::i18n::commands::label(
                    language,
                    crate::i18n::commands::Key::SettingsAutostart,
                ),
                error,
            ));
        }
    }

    if dock_icon_touched {
        if let Err(error) = window::show_taskbar_icon(app, settings.general.dock_icon) {
            errors.push((
                crate::i18n::commands::label(
                    language,
                    crate::i18n::commands::Key::SettingsTaskbarIcon,
                ),
                error,
            ));
        }
    }

    combine_side_effect_errors(errors)
}

fn combine_side_effect_errors(errors: Vec<(&'static str, crate::core::AppError)>) -> Result<()> {
    if errors.is_empty() {
        return Ok(());
    }

    let message = errors
        .into_iter()
        .map(|(name, error)| format!("{name}: {error}"))
        .collect::<Vec<_>>()
        .join("; ");

    Err(anyhow::anyhow!(message).into())
}

fn patch_touches_general_setting(patch: &serde_json::Value, field: &str) -> bool {
    patch
        .get("general")
        .and_then(serde_json::Value::as_object)
        .is_some_and(|general| general.contains_key(field))
}

/// 广播最新设置快照给所有前端窗口。
pub(crate) fn emit_settings_updated(app: &AppHandle, settings: &Settings) {
    crate::window::lifecycle::reconcile_idle_policy(app, &settings.clipboard.window);
    if let Err(err) = app.emit(SETTINGS_UPDATED_EVENT, settings) {
        log::warn!("emit settings updated event failed: {err}");
    }
}

#[cfg(test)]
mod tests {
    use super::patch_touches_general_setting;

    #[test]
    fn detects_general_settings_that_require_system_updates() {
        let patch = serde_json::json!({
            "general": {
                "autoStart": false,
                "dockIcon": true,
            }
        });

        assert!(patch_touches_general_setting(&patch, "autoStart"));
        assert!(patch_touches_general_setting(&patch, "dockIcon"));
        assert!(!patch_touches_general_setting(&patch, "runAsAdmin"));
        assert!(!patch_touches_general_setting(
            &serde_json::json!({ "appearance": { "theme": "dark" } }),
            "autoStart"
        ));
    }

    #[test]
    fn combines_all_general_side_effect_errors() {
        let error = super::combine_side_effect_errors(vec![
            ("开机启动", anyhow::anyhow!("registry denied").into()),
            ("任务栏图标", anyhow::anyhow!("window unavailable").into()),
        ])
        .unwrap_err();

        assert_eq!(
            error.to_string(),
            "开机启动: registry denied; 任务栏图标: window unavailable"
        );
    }
}
