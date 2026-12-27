//! 文件类型 icon 落盘：按 PNG 字节 blake3 命名，平铺在单层目录下。
//!
//! 目录：`<app_local_data>/resources/file-icons/<hash>.png`。
//! 与 `app-icons/` 分开，避免应用 icon 和文件 icon 混在一起难以管理。
//! `file_type_icons.icon_file` 存「`<hash>.png`」纯文件名，不入库目录前缀。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use anyhow::Context;
use blake3::Hasher;
use tauri::AppHandle;

use crate::core::logging::safe_path_basename;
use crate::core::Result;

const FILE_ICONS_DIR: &str = "file-icons";
const EXTRACTION_FAILURE_TTL: Duration = Duration::from_secs(30);

#[derive(Clone)]
pub struct FileIconStore {
    root: Arc<RwLock<PathBuf>>,
    extraction_failures: Arc<RwLock<HashMap<String, Instant>>>,
}

impl FileIconStore {
    #[cfg(test)]
    pub(crate) fn for_test(root: PathBuf) -> Self {
        Self {
            root: Arc::new(RwLock::new(root)),
            extraction_failures: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub fn new(app: &AppHandle) -> Result<Self> {
        Ok(Self {
            root: Arc::new(RwLock::new(
                crate::core::paths::resources_dir(app)?.join(FILE_ICONS_DIR),
            )),
            extraction_failures: Arc::new(RwLock::new(HashMap::new())),
        })
    }

    /// 重新绑定到当前真实数据根；数据目录热迁移后由存储命令调用。
    pub fn rebase(&self, app: &AppHandle) -> Result<()> {
        let next = crate::core::paths::resources_dir(app)?.join(FILE_ICONS_DIR);
        *self
            .root
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = next;
        self.extraction_failures
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
        Ok(())
    }

    /// 收集仍处于图标抽取短期失败冷却期内的路径。
    ///
    /// 抽取失败通常来自路径损坏、权限或 Windows shell 不支持的文件类型。
    /// 滚动列表会反复请求同一条记录，短期负缓存可以避免每次都重新访问文件系统。
    /// 一批路径共用一次过期项清理，避免逐路径重复扫描缓存。
    pub fn suppressed_extraction_paths<'a>(
        &self,
        paths: impl IntoIterator<Item = &'a str>,
    ) -> HashSet<String> {
        let now = Instant::now();
        let mut failures = self
            .extraction_failures
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        failures.retain(|_, failed_at| now.duration_since(*failed_at) < EXTRACTION_FAILURE_TTL);
        paths
            .into_iter()
            .filter(|path| failures.contains_key(*path))
            .map(str::to_owned)
            .collect()
    }

    /// 记录一次图标抽取失败，供后续请求进入短期冷却期。
    pub fn remember_extraction_failure(&self, path: &str) {
        self.extraction_failures
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(path.to_owned(), Instant::now());
    }

    /// 抽取成功后清除旧的失败记录，避免路径恢复后继续被冷却。
    pub fn clear_extraction_failure(&self, path: &str) {
        self.extraction_failures
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(path);
    }

    /// 落盘 PNG 字节，返回入库用文件名 `<hash>.png`。已存在则跳过写入（幂等）。
    pub fn store(&self, png_bytes: &[u8]) -> Result<String> {
        let digest = blake3_hex(png_bytes);
        let file_name = format!("{digest}.png");
        write_if_absent(&self.root().join(&file_name), png_bytes)?;
        Ok(file_name)
    }

    pub fn icon_path(&self, file_name: &str) -> PathBuf {
        self.root().join(file_name)
    }

    fn root(&self) -> PathBuf {
        self.root
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

fn blake3_hex(bytes: &[u8]) -> String {
    let mut hasher = Hasher::new();
    hasher.update(bytes);
    hasher.finalize().to_hex().to_string()
}

fn write_if_absent(path: &Path, bytes: &[u8]) -> Result<()> {
    if path.exists() {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).with_context(|| {
            format!(
                "failed to create file-icons dir {}",
                safe_path_basename(parent)
            )
        })?;
    }
    std::fs::write(path, bytes)
        .with_context(|| format!("failed to write file icon {}", safe_path_basename(path)))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extraction_failure_cache_suppresses_then_clears_a_path() {
        let store = FileIconStore {
            root: Arc::new(RwLock::new(PathBuf::from("test-file-icons"))),
            extraction_failures: Arc::new(RwLock::new(HashMap::new())),
        };

        store.remember_extraction_failure("C:/missing/example.pdf");
        let suppressed =
            store.suppressed_extraction_paths(["C:/missing/example.pdf", "C:/missing/other.pdf"]);
        assert!(suppressed.contains("C:/missing/example.pdf"));
        assert!(!suppressed.contains("C:/missing/other.pdf"));

        store.clear_extraction_failure("C:/missing/example.pdf");
        assert!(store
            .suppressed_extraction_paths(["C:/missing/example.pdf"])
            .is_empty());
    }

    #[test]
    fn suppressed_extraction_paths_remove_expired_entries_once_per_batch() {
        let store = FileIconStore {
            root: Arc::new(RwLock::new(PathBuf::from("test-file-icons"))),
            extraction_failures: Arc::new(RwLock::new(HashMap::from([
                (
                    "C:/expired.pdf".to_owned(),
                    Instant::now() - EXTRACTION_FAILURE_TTL,
                ),
                ("C:/current.pdf".to_owned(), Instant::now()),
            ]))),
        };

        let suppressed = store.suppressed_extraction_paths(["C:/expired.pdf", "C:/current.pdf"]);

        assert!(!suppressed.contains("C:/expired.pdf"));
        assert!(suppressed.contains("C:/current.pdf"));
        assert_eq!(store.extraction_failures.read().unwrap().len(), 1);
    }
}
