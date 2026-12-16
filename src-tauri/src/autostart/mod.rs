//! 自启动：直接用 `auto-launch` crate 实现，绕过 `tauri-plugin-autostart` 上游 bug
//! （tauri-apps/plugins-workspace#1922：macOS 下 `is_enabled` 误报、`enable` 路径写错）。
//!
//! 启动参数固定追加 `--auto-launch`，用于识别本次启动来源。

use std::env;

use tauri::{AppHandle, Manager};

use crate::core::{AppError, Result};

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "windows")]
mod windows;

#[cfg(target_os = "macos")]
use macos::PlatformAutostart;
#[cfg(target_os = "windows")]
use windows::PlatformAutostart;

pub(super) const AUTO_LAUNCH_ARG: &str = "--auto-launch";

pub struct AutostartManager {
    platform: PlatformAutostart,
}

pub fn init(app: &AppHandle) -> Result<()> {
    let exe = env::current_exe().map_err(|err| {
        log::error!("autostart init: current_exe failed: {err}");
        AppError::Other(anyhow::anyhow!("{err}"))
    })?;
    let exe_path = exe.to_string_lossy().to_string();

    let mut app_name = app.package_info().name.clone();
    if cfg!(dev) {
        app_name.push_str(" Dev");
    }

    let platform = PlatformAutostart::new(&app_name, &exe_path)?;

    app.manage(AutostartManager { platform });
    Ok(())
}

pub fn is_enabled(app: &AppHandle) -> Result<bool> {
    let manager = app.state::<AutostartManager>();
    manager.platform.is_enabled()
}

pub fn set_enabled(app: &AppHandle, enabled: bool) -> Result<()> {
    let manager = app.state::<AutostartManager>();
    manager.platform.set_enabled(enabled)
}

/// Align the OS autostart entry with the persisted setting during startup.
pub fn sync_enabled(app: &AppHandle, enabled: bool) -> Result<()> {
    set_enabled(app, enabled)
}

/// 判断进程参数是否来自 RecoPaste 注册的系统自启动项。
pub fn is_autostart_launch(args: &[String]) -> bool {
    args.iter().any(|arg| arg == AUTO_LAUNCH_ARG)
}

/// Keeps autostart failure reasons without embedding executable directories in error logs.
fn app_error(error: auto_launch::Error) -> AppError {
    match error {
        auto_launch::Error::AppPathDoesntExist(path) => anyhow::anyhow!(
            "app path doesn't exist: {}",
            crate::core::logging::safe_path_basename(&path)
        )
        .into(),
        auto_launch::Error::AppPathIsNotAbsolute(path) => anyhow::anyhow!(
            "app path is not absolute: {}",
            crate::core::logging::safe_path_basename(&path)
        )
        .into(),
        error => anyhow::Error::new(error).into(),
    }
}

#[cfg(test)]
mod tests {
    use super::{app_error, is_autostart_launch};

    #[test]
    fn path_errors_keep_reason_and_basename_without_parent_directories() {
        let path = std::path::PathBuf::from("/Users/alice/private/RecoPaste.app");
        for error in [
            auto_launch::Error::AppPathDoesntExist(path.clone()),
            auto_launch::Error::AppPathIsNotAbsolute(path),
        ] {
            let error = app_error(error);
            let message = crate::core::logging::root_cause(&error).to_string();

            assert!(message.starts_with("app path "));
            assert!(message.ends_with("RecoPaste.app"));
            assert!(!message.contains("alice"));
            assert!(!message.contains("private"));
        }
    }

    #[test]
    fn detects_autostart_launch_argument() {
        let args = vec!["RecoPaste.exe".to_owned(), "--auto-launch".to_owned()];

        assert!(is_autostart_launch(&args));
    }

    #[test]
    fn rejects_regular_launch_arguments() {
        let args = vec!["RecoPaste.exe".to_owned()];

        assert!(!is_autostart_launch(&args));
    }
}
