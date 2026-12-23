//! `#[tauri::command]` 入口层（薄封装）：参数校验 + 调用 `clipboard` / `db` 下层，不写业务逻辑。

use tauri::{AppHandle, Manager};
use tokio::sync::OwnedMutexGuard;

mod admin;
mod backup;
mod clipboard;
mod context_menu;
mod drag;
mod link;
mod onboarding;
mod saved_clips;
mod settings;
mod storage;
mod window;

// glob 再导出：`#[tauri::command]` 会在函数旁生成隐藏辅助项（`__cmd__*`），
// `generate_handler!` 依赖它们，故用 `*` 一并带出，而非逐个具名 re-export。
pub use admin::*;
pub use backup::*;
pub use clipboard::*;
pub use context_menu::*;
pub use drag::*;
pub use link::*;
pub use onboarding::*;
pub use saved_clips::*;
pub use settings::*;
pub use storage::*;
pub use window::*;

pub(crate) fn track_operation(
    app: &AppHandle,
    name: &'static str,
) -> crate::core::Result<crate::core::supervisor::TaskGuard> {
    app.try_state::<crate::core::supervisor::AppSupervisor>()
        .and_then(|supervisor| supervisor.track(name))
        .ok_or_else(|| anyhow::anyhow!("application is shutting down").into())
}

pub(crate) async fn begin_settings_update(
    app: &AppHandle,
) -> crate::core::Result<(crate::core::supervisor::TaskGuard, OwnedMutexGuard<()>)> {
    let task = track_operation(app, "settings-update")?;
    let store = app.state::<crate::settings::SettingsStore>();
    let settings_guard = store.lock_updates().await;
    if app
        .state::<crate::core::supervisor::AppSupervisor>()
        .is_shutdown_requested()
    {
        return Err(anyhow::anyhow!("application is shutting down").into());
    }
    crate::backup::settle_pending_merge_import_settings(app).await?;
    Ok((task, settings_guard))
}
