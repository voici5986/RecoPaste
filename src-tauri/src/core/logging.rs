use std::borrow::Cow;
use std::path::Path;

/// Returns an error's underlying cause without contextual messages that may contain local paths.
pub fn root_cause<'a>(
    error: &'a (dyn std::error::Error + 'static),
) -> &'a (dyn std::error::Error + 'static) {
    let mut cause = error;
    while let Some(source) = cause.source() {
        cause = source;
    }
    cause
}

/// Returns only the final path component for diagnostic messages.
pub fn safe_path_basename(path: &Path) -> Cow<'_, str> {
    path.file_name()
        .map(|name| name.to_string_lossy())
        .unwrap_or(Cow::Borrowed("<root>"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn root_cause_omits_path_bearing_context_and_keeps_cause() {
        let error = crate::core::AppError::Other(
            anyhow::anyhow!("permission denied").context(r"failed under C:\Users\alice\private"),
        );

        let cause = root_cause(&error).to_string();

        assert_eq!(cause, "permission denied");
        assert!(!cause.contains(r"C:\Users\alice"));
    }

    #[test]
    fn safe_path_basename_does_not_include_parent_directories() {
        let basename = safe_path_basename(Path::new(r"C:\Users\alice\private\image.png"));

        assert_eq!(basename, "image.png");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn safe_path_basename_hides_windows_app_id_directories() {
        for path in [
            r"C:\Users\alice\Private App\app.exe",
            r"\\server\private\app.exe",
            r"\\?\C:\Users\alice\Private App\app.exe",
        ] {
            assert_eq!(safe_path_basename(Path::new(path)), "app.exe");
        }
    }

    #[test]
    fn safe_path_basename_replaces_root_without_a_file_name() {
        assert_eq!(safe_path_basename(Path::new("/")), "<root>");
    }
}
