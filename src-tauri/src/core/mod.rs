pub mod error;
pub mod events;
pub mod logging;
pub mod paths;
pub mod prevent_default;
pub mod supervisor;
#[cfg(target_os = "windows")]
pub mod windows_args;

pub use error::{AppError, Result};
