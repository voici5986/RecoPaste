//! Windows administrator launch support.
//!
//! The persistent setting records intent. The current process token remains the
//! source of truth for whether the app is actually elevated.

#[cfg(target_os = "windows")]
use std::path::{Path, PathBuf};

#[cfg(target_os = "windows")]
use anyhow::Context;
#[cfg(target_os = "windows")]
use serde::Deserialize;

#[cfg(target_os = "windows")]
use crate::core::windows_args;
use crate::core::{AppError, Result};

#[cfg(target_os = "windows")]
const ADMIN_RESTARTED_ARG: &str = "--recopaste-admin-restarted";
#[cfg(target_os = "windows")]
static ADMIN_TASK: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// 开发环境和其他应用标识各自管理自己的任务。
#[cfg(target_os = "windows")]
fn admin_task_name(identifier: &str, dev: bool) -> String {
    if dev {
        return format!("{identifier}.dev.Admin");
    }
    format!("{identifier}.Admin")
}

#[cfg(target_os = "windows")]
fn task_name() -> &'static str {
    ADMIN_TASK
        .get()
        .expect("admin task name initialized before app setup")
}
#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;
#[cfg(target_os = "windows")]
const SETTINGS_FILENAME: &str = "settings.json";
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminLaunchStatus {
    pub configured: bool,
    pub running_as_admin: bool,
    pub task_ready: bool,
}

#[cfg(target_os = "windows")]
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct EarlySettings {
    general: EarlyGeneral,
}

#[cfg(target_os = "windows")]
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct EarlyGeneral {
    run_as_admin: bool,
}

pub fn status(configured: bool) -> AdminLaunchStatus {
    AdminLaunchStatus {
        configured,
        running_as_admin: is_running_as_admin(),
        task_ready: is_scheduled_task_ready(),
    }
}

#[cfg(target_os = "windows")]
pub fn is_running_as_admin() -> bool {
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::Security::{
        GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    unsafe {
        let mut token_handle = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token_handle).is_err() {
            return false;
        }

        let mut elevation = TOKEN_ELEVATION::default();
        let mut return_length = 0_u32;
        let result = GetTokenInformation(
            token_handle,
            TokenElevation,
            Some(&mut elevation as *mut _ as *mut _),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut return_length,
        );

        let _ = CloseHandle(token_handle);

        result.is_ok() && elevation.TokenIsElevated != 0
    }
}

#[cfg(not(target_os = "windows"))]
pub fn is_running_as_admin() -> bool {
    false
}

pub fn is_scheduled_task_ready() -> bool {
    #[cfg(target_os = "windows")]
    {
        is_scheduled_task_exists() && is_scheduled_task_path_valid()
    }

    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

pub fn sync_scheduled_task(configured: bool) {
    #[cfg(target_os = "windows")]
    {
        if configured && is_running_as_admin() {
            if let Err(err) = create_scheduled_task() {
                log::warn!("sync admin scheduled task failed: {err}");
            }
            return;
        }

        if !configured && is_running_as_admin() {
            if let Err(err) = delete_scheduled_task() {
                log::warn!("delete admin scheduled task failed: {err}");
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = configured;
    }
}

pub fn launch_elevated_current_process() -> Result<()> {
    #[cfg(target_os = "windows")]
    {
        if try_launch_elevated_current_process() {
            return Ok(());
        }

        Err(AppError::Other(anyhow::anyhow!(
            "administrator permission request was cancelled or failed"
        )))
    }

    #[cfg(not(target_os = "windows"))]
    {
        Err(AppError::Other(anyhow::anyhow!(
            "administrator launch is only available on Windows"
        )))
    }
}

/// 在创建窗口前确定当前实例的计划任务和设置目录。
#[cfg(target_os = "windows")]
pub fn handle_startup_auto_elevation(identifier: &str) {
    ADMIN_TASK.get_or_init(|| admin_task_name(identifier, cfg!(dev)));
    if cfg!(debug_assertions) {
        return;
    }

    let Ok(configured) = early_run_as_admin_enabled(identifier) else {
        return;
    };
    if !configured {
        return;
    }

    if is_running_as_admin() {
        if let Err(err) = create_scheduled_task() {
            log::warn!("startup admin scheduled task sync failed: {err}");
        }
        return;
    }

    if has_admin_restart_marker() {
        return;
    }

    if try_launch_elevated_current_process() {
        std::process::exit(0);
    }
}

#[cfg(target_os = "windows")]
fn is_scheduled_task_exists() -> bool {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    let output = Command::new("schtasks")
        .args(["/Query", "/TN", task_name()])
        .creation_flags(CREATE_NO_WINDOW)
        .output();

    matches!(output, Ok(output) if output.status.success())
}

#[cfg(target_os = "windows")]
fn is_scheduled_task_path_valid() -> bool {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    let current_exe = match std::env::current_exe() {
        Ok(path) => path.to_string_lossy().to_lowercase(),
        Err(_) => return false,
    };
    let output = Command::new("schtasks")
        .args(["/Query", "/TN", task_name(), "/FO", "LIST", "/V"])
        .creation_flags(CREATE_NO_WINDOW)
        .output();

    let Ok(output) = output else {
        return false;
    };
    if !output.status.success() {
        return false;
    }

    String::from_utf8_lossy(&output.stdout)
        .to_lowercase()
        .contains(&current_exe)
}

#[cfg(target_os = "windows")]
fn create_scheduled_task() -> Result<()> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    let exe = std::env::current_exe().context("failed to resolve current executable")?;
    let action = scheduled_task_action(&exe);

    let _ = Command::new("schtasks")
        .args(["/Delete", "/TN", task_name(), "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .output();

    let output = Command::new("schtasks")
        .args([
            "/Create",
            "/TN",
            task_name(),
            "/TR",
            &action,
            "/SC",
            "ONCE",
            "/ST",
            "00:00",
            "/RL",
            "HIGHEST",
            "/F",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .context("failed to create administrator launch task")?;

    if output.status.success() {
        return Ok(());
    }

    let stderr = String::from_utf8_lossy(&output.stderr);
    Err(AppError::Other(anyhow::anyhow!(
        "failed to create administrator launch task: {stderr}"
    )))
}

#[cfg(target_os = "windows")]
fn delete_scheduled_task() -> Result<()> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    let _ = Command::new("schtasks")
        .args(["/Delete", "/TN", task_name(), "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .context("failed to delete administrator launch task")?;

    Ok(())
}

#[cfg(target_os = "windows")]
fn run_via_scheduled_task() -> bool {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    let output = Command::new("schtasks")
        .args(["/Run", "/TN", task_name()])
        .creation_flags(CREATE_NO_WINDOW)
        .output();

    matches!(output, Ok(output) if output.status.success())
}

#[cfg(target_os = "windows")]
fn try_launch_elevated_current_process() -> bool {
    if can_use_scheduled_task_for_current_args()
        && is_scheduled_task_exists()
        && is_scheduled_task_path_valid()
        && run_via_scheduled_task()
    {
        return true;
    }

    try_launch_with_uac()
}

#[cfg(target_os = "windows")]
fn try_launch_with_uac() -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    let params = restart_args()
        .into_iter()
        .map(|arg| windows_args::quote_arg(&arg))
        .collect::<Vec<_>>()
        .join(" ");

    let operation = wide_null("runas");
    let file: Vec<u16> = exe
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let params = wide_null(&params);

    unsafe {
        let result = ShellExecuteW(
            None,
            PCWSTR(operation.as_ptr()),
            PCWSTR(file.as_ptr()),
            PCWSTR(params.as_ptr()),
            PCWSTR(std::ptr::null()),
            SW_SHOWNORMAL,
        );

        result.0 as usize > 32
    }
}

#[cfg(target_os = "windows")]
fn early_run_as_admin_enabled(identifier: &str) -> Result<bool> {
    let Some(base) = std::env::var_os("LOCALAPPDATA") else {
        return Ok(false);
    };

    let bootstrap = PathBuf::from(base)
        .join(identifier)
        .join(crate::core::paths::env_dir());
    let data_dir = crate::core::paths::startup_data_dir(&bootstrap)?;
    let settings_path = data_dir.join("config").join(SETTINGS_FILENAME);
    if !settings_path.exists() {
        return Ok(false);
    }

    let content = std::fs::read_to_string(&settings_path).with_context(|| {
        format!(
            "failed to read early settings at {}",
            crate::core::logging::safe_path_basename(&settings_path)
        )
    })?;
    let settings: EarlySettings =
        serde_json::from_str(&content).context("failed to parse early settings")?;

    Ok(settings.general.run_as_admin)
}

#[cfg(target_os = "windows")]
fn scheduled_task_action(exe: &Path) -> String {
    format!(
        "{} {}",
        windows_args::quote_arg(exe.to_string_lossy()),
        windows_args::quote_arg(ADMIN_RESTARTED_ARG)
    )
}

#[cfg(target_os = "windows")]
fn can_use_scheduled_task_for_current_args() -> bool {
    std::env::args()
        .skip(1)
        .all(|arg| arg == ADMIN_RESTARTED_ARG)
}

#[cfg(target_os = "windows")]
fn has_admin_restart_marker() -> bool {
    std::env::args().any(|arg| arg == ADMIN_RESTARTED_ARG)
}

#[cfg(target_os = "windows")]
fn restart_args() -> Vec<String> {
    let mut args = std::env::args()
        .skip(1)
        .filter(|arg| arg != ADMIN_RESTARTED_ARG)
        .collect::<Vec<_>>();
    args.push(ADMIN_RESTARTED_ARG.to_owned());
    args
}

#[cfg(target_os = "windows")]
fn wide_null(value: &str) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;

    std::ffi::OsStr::new(value)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::admin_task_name;

    #[test]
    fn admin_tasks_isolate_products_and_builds() {
        let release = admin_task_name("com.voici5986.recopaste", false);
        assert_eq!(release, "com.voici5986.recopaste.Admin");
        assert_ne!(release, admin_task_name("com.voici5986.recopaste", true));
        assert_ne!(release, admin_task_name("local.example.test", false));
        assert_ne!(
            admin_task_name("local.example.test", true),
            admin_task_name("local.example.test", false)
        );
    }
}
