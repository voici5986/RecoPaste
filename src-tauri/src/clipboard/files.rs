use crate::core::{AppError, Result};

const FILE_PATHS_V1_PREFIX: &str = "\0recopaste-files-v1\0";

/// Encode a file path list while keeping the legacy representation for ordinary paths.
pub(crate) fn encode_file_paths(paths: &[String]) -> String {
    if !paths.iter().any(|path| path.contains('\n')) {
        return paths.join("\n");
    }

    let json = serde_json::to_string(paths).expect("serializing file paths to JSON cannot fail");
    format!("{FILE_PATHS_V1_PREFIX}{json}")
}

/// Decode both versioned path lists and the legacy newline-delimited representation.
pub(crate) fn decode_file_paths(content: &str) -> Result<Vec<String>> {
    if let Some(json) = content.strip_prefix(FILE_PATHS_V1_PREFIX) {
        let paths: Vec<String> = serde_json::from_str(json).map_err(|err| {
            AppError::Clipboard(format!("invalid versioned clipboard file paths: {err}"))
        })?;
        if paths
            .iter()
            .any(|path| path.is_empty() || path.contains('\0'))
        {
            return Err(AppError::Clipboard(
                "versioned clipboard file paths contain an empty or invalid path".to_owned(),
            ));
        }
        return Ok(paths);
    }

    if content.starts_with('\0') {
        return Err(AppError::Clipboard(
            "unsupported clipboard file path encoding version".to_owned(),
        ));
    }

    Ok(content
        .split('\n')
        .filter(|path| !path.is_empty())
        .map(str::to_owned)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versioned_paths_round_trip_newlines_without_losing_entries() {
        let paths = vec!["/tmp/first\nsecond.txt".to_owned(), "/tmp/other".to_owned()];

        let encoded = encode_file_paths(&paths);

        assert!(encoded.starts_with(FILE_PATHS_V1_PREFIX));
        assert_eq!(decode_file_paths(&encoded).unwrap(), paths);
    }

    #[test]
    fn legacy_paths_remain_newline_delimited_and_compatible() {
        let paths = vec!["/tmp/first".to_owned(), "/tmp/second".to_owned()];

        let encoded = encode_file_paths(&paths);

        assert_eq!(encoded, "/tmp/first\n/tmp/second");
        assert_eq!(decode_file_paths(&encoded).unwrap(), paths);
    }

    #[test]
    fn different_path_lists_do_not_collide() {
        let paths_with_newline = vec!["/tmp/first\n/tmp/second".to_owned()];
        let two_paths = vec!["/tmp/first".to_owned(), "/tmp/second".to_owned()];
        let encoded_newline = encode_file_paths(&paths_with_newline);
        let encoded_separate = encode_file_paths(&two_paths);

        assert_ne!(encoded_newline, encoded_separate);
        assert_ne!(
            crate::db::items::content_hash(
                crate::db::models::ClipboardKind::Files,
                &encoded_newline,
            ),
            crate::db::items::content_hash(
                crate::db::models::ClipboardKind::Files,
                &encoded_separate,
            )
        );
        assert_ne!(
            encode_file_paths(&["/tmp/a\nb".to_owned(), "/tmp/c".to_owned()]),
            encode_file_paths(&["/tmp/a".to_owned(), "b\n/tmp/c".to_owned()])
        );
    }

    #[test]
    fn invalid_versioned_json_returns_a_clear_error() {
        let error = decode_file_paths(&format!("{FILE_PATHS_V1_PREFIX}[invalid"))
            .unwrap_err()
            .to_string();

        assert!(error.contains("invalid versioned clipboard file paths"));
    }
}
