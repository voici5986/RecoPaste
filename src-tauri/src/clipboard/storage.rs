//! 图片落盘：按内容哈希分片存储原图与缩略图。
//!
//! 目录布局（`content` 字段存文件名 `<hash>.png`，分片目录由此函数推导，不入库）：
//! ```text
//! <app_local_data>/resources/clipboard-images/
//!   origin/<hash[..2]>/<hash>.png       原图（PNG），复制时落盘
//!   thumbnails/<hash[..2]>/<hash>.png   缩略图（PNG，最长边 <= THUMBNAIL_MAX），首次预览时按需生成
//! ```
//! 文件名取「PNG 字节的 blake3」：同一张图重复复制 → 同字节 → 同文件名，落盘幂等，
//! 且与去重指纹同源（image 的 `content_hash` 即对 PNG 字节哈希）。
//! 按 hash 前 2 位 hex 分 256 个子目录，避免重度使用下单目录文件爆量。
//!
//! 缩略图的解码/缩放/编码不在复制热路径上——`store` 只写原图，缩略图由
//! [`ImageStore::ensure_thumbnail`] 在前端首次取图时懒生成并缓存。

use std::collections::{HashMap, HashSet};
use std::fs::OpenOptions;
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock, Weak};

use anyhow::Context;
use blake3::Hasher;
use clipboard_rs::common::{RustImage, RustImageData};
use tauri::AppHandle;

use super::payload::ImagePayload;
use crate::core::logging::safe_path_basename;
use crate::core::{AppError, Result};

/// 缩略图最长边像素。仅用于列表预览，够清晰即可。
const THUMBNAIL_MAX: u32 = 300;

/// 剪贴板图片目录名，挂在 `core::paths::resources_dir` 下（与 `app-icons` 并列）。
const IMAGES_DIR: &str = "clipboard-images";
const ORIGIN_DIR: &str = "origin";
const THUMBNAILS_DIR: &str = "thumbnails";

/// 一次图片落盘的结果，交给 ingest 写入 `ClipboardItem`。
pub struct StoredImage {
    /// 入库 `content`：图片文件名 `<hash>.png`（不含分片目录）。
    pub file_name: String,
    /// 去重指纹来源：PNG 字节的 blake3（十六进制）。
    #[allow(dead_code)]
    pub content_digest: String,
    pub width: i64,
    pub height: i64,
    /// 原图字节数。
    pub size: i64,
}

/// 图片存储器：持有 app data 下的 `resources/clipboard-images` 根目录。
/// 放入 Tauri `State`，监听线程与命令共用。
#[derive(Clone)]
pub struct ImageStore {
    images_root: Arc<RwLock<PathBuf>>,
    cleanup_candidates: Arc<Mutex<HashSet<String>>>,
    thumbnail_locks: Arc<Mutex<HashMap<String, Weak<Mutex<()>>>>>,
}

impl ImageStore {
    /// 从 `AppHandle` 解析 `<app_local_data>/resources/clipboard-images` 作为根。
    pub fn new(app: &AppHandle) -> Result<Self> {
        let images_root = crate::core::paths::resources_dir(app)?.join(IMAGES_DIR);
        Ok(Self {
            images_root: Arc::new(RwLock::new(images_root)),
            thumbnail_locks: Arc::new(Mutex::new(HashMap::new())),
            cleanup_candidates: Arc::default(),
        })
    }

    #[cfg(test)]
    pub(crate) fn for_test(images_root: PathBuf) -> Self {
        Self {
            images_root: Arc::new(RwLock::new(images_root)),
            thumbnail_locks: Arc::new(Mutex::new(HashMap::new())),
            cleanup_candidates: Arc::default(),
        }
    }

    /// 重新绑定到当前真实数据根；数据目录热迁移后由存储命令调用。
    pub fn rebase(&self, app: &AppHandle) -> Result<()> {
        let next = crate::core::paths::resources_dir(app)?.join(IMAGES_DIR);
        *self
            .images_root
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = next;
        Ok(())
    }

    /// 验证由图片字节哈希生成的规范 `<64 位小写十六进制>.png` 文件名。
    pub fn validate_file_name(file_name: &str) -> Result<()> {
        let Some(hash) = file_name.strip_suffix(".png") else {
            return Err(AppError::Clipboard("图片文件名无效".to_owned()));
        };
        if hash.len() != 64
            || !hash
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        {
            return Err(AppError::Clipboard("图片文件名无效".to_owned()));
        }

        Ok(())
    }

    /// 落盘原图，返回 [`StoredImage`]。已存在的文件跳过写入（幂等）。
    ///
    /// 缩略图**不在此生成**——它已移出复制热路径，改由 [`Self::ensure_thumbnail`] 在
    /// 前端首次预览时按需生成并缓存。复制路径只做「哈希 + 写原图」，避免大图编解码卡顿。
    pub fn store(&self, image: &ImagePayload) -> Result<StoredImage> {
        let content_digest = blake3_hex(&image.bytes);
        let file_name = format!("{content_digest}.png");

        // 自动清理仍允许新复制。重新落盘的同图不能再被旧批次删除。
        self.cleanup_candidates
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&file_name);
        self.ensure_shard_dir(ORIGIN_DIR, &file_name, true)?;
        let origin_path = self.shard_path(ORIGIN_DIR, &content_digest, &file_name);
        write_if_absent(&origin_path, &image.bytes)?;

        Ok(StoredImage {
            file_name,
            content_digest,
            width: i64::from(image.width),
            height: i64::from(image.height),
            size: image.bytes.len() as i64,
        })
    }

    /// 确保缩略图存在并返回其绝对路径：已存在直接返回；否则读原图 → 解码 → 缩放 → 编码 PNG → 落盘。
    ///
    /// 供 `get_clipboard_image_path(thumbnail=true)` 调用。把生成放在「读」而非「写」侧，
    /// 既将解码/编码移出复制热路径，又因「返回前文件已确保存在」天然避免前端加载到半成品文件。
    #[cfg(test)]
    pub fn ensure_thumbnail(&self, file_name: &str) -> Result<PathBuf> {
        self.ensure_thumbnail_cancellable(
            file_name,
            &crate::core::read_request::ReadFlag::default(),
        )
    }

    /// 分别记录命中、生成、取消与失败。取消不计入解码失败。
    pub fn ensure_thumbnail_cancellable(
        &self,
        file_name: &str,
        flag: &crate::core::read_request::ReadFlag,
    ) -> Result<PathBuf> {
        let started = std::time::Instant::now();
        let result = self.load_thumbnail(file_name, flag);
        let outcome = match &result {
            Ok((_, true)) => "hit",
            Ok((_, false)) => "generated",
            Err(_) if flag.cancelled() => "cancelled",
            Err(_) => "failed",
        };
        let elapsed_ms = started.elapsed().as_millis();
        crate::core::performance::record("clipboard.thumbnail_generate_ms", outcome, elapsed_ms);
        log::log!(target: "performance", if elapsed_ms >= 100 || outcome == "failed" {log::Level::Info} else {log::Level::Debug}, "clipboard.thumbnail_generate_ms outcome={outcome} elapsed_ms={elapsed_ms}");
        result.map(|(path, _)| path)
    }

    /// 等待同图锁或磁盘读取期间，原卡片可能已移出视口。解码前再次检查。
    fn load_thumbnail(
        &self,
        file_name: &str,
        flag: &crate::core::read_request::ReadFlag,
    ) -> Result<(PathBuf, bool)> {
        flag.check()?;
        Self::validate_file_name(file_name)?;
        let thumbnail_lock = self.thumbnail_lock(file_name);
        let _thumbnail_guard = thumbnail_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        flag.check()?;
        let thumb_path = self.thumbnail_path(file_name)?;
        self.ensure_shard_dir(THUMBNAILS_DIR, file_name, false)?;
        let thumb_metadata = match std::fs::symlink_metadata(&thumb_path) {
            Ok(metadata) => Some(metadata),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => {
                return Err(AppError::from(anyhow::Error::new(error).context(format!(
                    "failed to inspect thumbnail image {}",
                    safe_path_basename(&thumb_path)
                ))));
            }
        };
        if let Some(metadata) = thumb_metadata {
            if metadata.file_type().is_symlink() {
                remove_if_present(&thumb_path)?;
            } else if !metadata.is_file() {
                return Err(AppError::Clipboard(format!(
                    "thumbnail path is not a regular file: {}",
                    safe_path_basename(&thumb_path)
                )));
            } else {
                let thumb_bytes = std::fs::read(&thumb_path).with_context(|| {
                    format!(
                        "failed to read thumbnail image {}",
                        safe_path_basename(&thumb_path)
                    )
                })?;
                if is_valid_thumbnail(&thumb_bytes) {
                    return Ok((thumb_path, true));
                }

                log::warn!(
                    "discarding invalid thumbnail image {}",
                    safe_path_basename(&thumb_path)
                );
                remove_if_present(&thumb_path)?;
            }
        }

        let origin_path = self.origin_path(file_name)?;
        validate_thumbnail_source(&origin_path)?;
        let origin_bytes = std::fs::read(&origin_path).with_context(|| {
            format!(
                "failed to read origin image {}",
                safe_path_basename(&origin_path)
            )
        })?;
        flag.check()?;
        let thumb_bytes = encode_thumbnail(&origin_bytes)?;
        flag.check()?;
        self.ensure_shard_dir(THUMBNAILS_DIR, file_name, true)?;
        write_if_absent(&thumb_path, &thumb_bytes)?;
        Ok((thumb_path, false))
    }

    /// 删除一张图片的原图与缩略图。缩略图懒生成、可能不存在，缺失文件视作成功（幂等）。
    /// 删后顺手清理变空的分片目录（`origin/<ab>`、`thumbnails/<ab>`）。
    ///
    /// 调用前提：库里该图至多一行（image 去重指纹源自 PNG 字节，落盘文件名即字节哈希），
    /// 故删行后该文件必为孤儿，可直接删，无需引用计数。其余 IO 错误上抛由调用方记日志。
    pub fn remove(&self, file_name: &str) -> Result<()> {
        self.remove_inner(file_name, false)
    }

    /// 调用方持有维护租约。先标记再等待在途复制提交，新复制会撤销对应的标记。
    pub(super) fn mark_cleanup_candidates(&self, files: &[String]) {
        *self
            .cleanup_candidates
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = files.iter().cloned().collect();
    }

    pub(super) fn remove_candidate(&self, file_name: &str) -> Result<()> {
        self.remove_inner(file_name, true)
    }

    /// 先等待同图解码锁，再短暂锁住候选集合，确保检查和删图之间不会发生同图写入。
    fn remove_inner(&self, file_name: &str, automatic: bool) -> Result<()> {
        Self::validate_file_name(file_name)?;
        let thumbnail_lock = self.thumbnail_lock(file_name);
        let _thumbnail_guard = thumbnail_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut candidates = self
            .cleanup_candidates
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if automatic && !candidates.remove(file_name) {
            return Ok(());
        }
        let origin = self.origin_path(file_name)?;
        let thumb = self.thumbnail_path(file_name)?;
        remove_if_present(&origin)?;
        remove_if_present(&thumb)?;
        // 分片目录可能被同前缀的其他图共享，非空时保留——remove_dir 只删空目录，
        // 非空 / 不存在都返回 Err，一并忽略；目录清理是尽力而为，不影响删图结果。
        remove_dir_if_empty(origin.parent());
        remove_dir_if_empty(thumb.parent());
        Ok(())
    }

    /// 由文件名解析原图绝对路径（分片目录从文件名前 2 位推导）。供写回/粘贴使用。
    pub fn origin_path(&self, file_name: &str) -> Result<PathBuf> {
        Self::validate_file_name(file_name)?;
        self.ensure_shard_dir(ORIGIN_DIR, file_name, false)?;
        let origin_path = self.shard_path(ORIGIN_DIR, shard_key(file_name), file_name);
        if let Ok(metadata) = std::fs::symlink_metadata(&origin_path) {
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                return Err(AppError::Clipboard(format!(
                    "origin image is not a regular file: {}",
                    safe_path_basename(&origin_path)
                )));
            }
        }

        Ok(origin_path)
    }

    /// 由文件名解析缩略图绝对路径。供前端预览取图。
    pub fn thumbnail_path(&self, file_name: &str) -> Result<PathBuf> {
        Self::validate_file_name(file_name)?;
        self.ensure_shard_dir(THUMBNAILS_DIR, file_name, false)?;
        Ok(self.shard_path(THUMBNAILS_DIR, shard_key(file_name), file_name))
    }

    /// Rejects symlinks below the image-store root before a shard path is read or written.
    fn ensure_shard_dir(&self, kind_dir: &str, file_name: &str, create: bool) -> Result<()> {
        let root = self.images_root();
        if create {
            std::fs::create_dir_all(&root).map_err(anyhow::Error::new)?;
        }
        if let Ok(metadata) = std::fs::symlink_metadata(&root) {
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(AppError::Clipboard(format!(
                    "image root is not a regular directory: {}",
                    safe_path_basename(&root)
                )));
            }
        }
        let kind_path = root.join(kind_dir);
        ensure_directory(&kind_path, create)?;
        ensure_directory(&kind_path.join(shard_dir(file_name)), create)
    }

    fn shard_path(&self, kind_dir: &str, shard_src: &str, file_name: &str) -> PathBuf {
        self.images_root()
            .join(kind_dir)
            .join(shard_dir(shard_src))
            .join(file_name)
    }

    fn images_root(&self) -> PathBuf {
        self.images_root
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn thumbnail_lock(&self, file_name: &str) -> Arc<Mutex<()>> {
        let mut locks = self
            .thumbnail_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        locks.retain(|_, lock| lock.strong_count() > 0);

        if let Some(lock) = locks.get(file_name).and_then(Weak::upgrade) {
            return lock;
        }

        let lock = Arc::new(Mutex::new(()));
        locks.insert(file_name.to_owned(), Arc::downgrade(&lock));
        lock
    }
}

/// 分片子目录名：取来源串前 2 个字符（hash 恒为 hex，必有 2 位）；
/// 异常短串兜底为 `00`，保证始终有一层分片。
fn shard_dir(src: &str) -> &str {
    if src.len() >= 2 {
        &src[..2]
    } else {
        "00"
    }
}

/// 从文件名 `<hash>.png` 取分片来源（即 hash 本身）。
fn shard_key(file_name: &str) -> &str {
    file_name.split('.').next().unwrap_or(file_name)
}

fn blake3_hex(bytes: &[u8]) -> String {
    let mut hasher = Hasher::new();
    hasher.update(bytes);
    hasher.finalize().to_hex().to_string()
}

/// Creates a store directory if requested and rejects non-directories or symlinks at that path.
fn ensure_directory(path: &Path, create: bool) -> Result<()> {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && !create => return Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir(path)
                .or_else(|create_error| {
                    if create_error.kind() == std::io::ErrorKind::AlreadyExists {
                        Ok(())
                    } else {
                        Err(create_error)
                    }
                })
                .map_err(anyhow::Error::new)?;
            std::fs::symlink_metadata(path).map_err(anyhow::Error::new)?
        }
        Err(error) => return Err(anyhow::Error::new(error).into()),
    };

    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(AppError::Clipboard(format!(
            "image directory is not a regular directory: {}",
            safe_path_basename(path)
        )));
    }

    Ok(())
}

/// Returns whether an existing regular file exactly matches the expected content.
fn existing_file_matches(path: &Path, expected: &[u8]) -> Result<bool> {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(anyhow::Error::new(error).into()),
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(AppError::Clipboard(format!(
            "image path is not a regular file: {}",
            safe_path_basename(path)
        )));
    }

    let existing = std::fs::read(path)
        .with_context(|| format!("failed to read existing image {}", safe_path_basename(path)))?;
    if existing != expected {
        return Err(AppError::Clipboard(format!(
            "content-addressed image has unexpected data: {}",
            safe_path_basename(path)
        )));
    }

    Ok(true)
}

/// 原子写文件（自动建分片目录）；目标已存在则跳过，保证幂等且不会暴露半成品。
///
/// 临时文件与目标文件位于同一目录，写完并 `sync_all` 后再 rename。并发写同一内容时，
/// 最终只有一个 rename 成功；其余写入发现目标已存在后删除各自临时文件并视为成功。
fn write_if_absent(path: &Path, bytes: &[u8]) -> Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => remove_if_present(path)?,
        Ok(metadata) if !metadata.is_file() => {
            return Err(AppError::Clipboard(format!(
                "image path is not a regular file: {}",
                safe_path_basename(path)
            )));
        }
        Ok(_) => {
            let existing = std::fs::read(path).with_context(|| {
                format!("failed to read existing image {}", safe_path_basename(path))
            })?;
            if existing == bytes {
                return Ok(());
            }

            log::warn!(
                "replacing invalid content-addressed image {}",
                safe_path_basename(path)
            );
            remove_if_present(path)?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(anyhow::Error::new(error).into()),
    }

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).with_context(|| {
            format!("failed to create image dir {}", safe_path_basename(parent))
        })?;
    }

    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("image");
    let temp_path = path.with_file_name(format!(".{file_name}.{}.tmp", uuid::Uuid::new_v4()));

    let write_result = (|| -> Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)
            .with_context(|| {
                format!(
                    "failed to create temporary image {}",
                    safe_path_basename(&temp_path)
                )
            })?;
        file.write_all(bytes).with_context(|| {
            format!(
                "failed to write temporary image {}",
                safe_path_basename(&temp_path)
            )
        })?;
        file.sync_all().with_context(|| {
            format!(
                "failed to sync temporary image {}",
                safe_path_basename(&temp_path)
            )
        })?;
        drop(file);

        match std::fs::rename(&temp_path, path) {
            Ok(()) => Ok(()),
            Err(_err) if existing_file_matches(path, bytes)? => {
                std::fs::remove_file(&temp_path).ok();
                Ok(())
            }
            Err(err) => Err(AppError::from(anyhow::Error::new(err).context(format!(
                "failed to install image atomically at {}",
                safe_path_basename(path)
            )))),
        }
    })();

    if write_result.is_err() {
        std::fs::remove_file(&temp_path).ok();
    }

    write_result
}

/// 删文件；文件不存在时静默成功（幂等），其余 IO 错误上抛。
fn remove_if_present(path: &Path) -> Result<()> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(AppError::from(anyhow::Error::new(err).context(format!(
            "failed to remove image {}",
            safe_path_basename(path)
        )))),
    }
}

/// 尽力删除空目录：`remove_dir` 仅在目录为空时成功，非空（仍有同分片的其他图）/
/// 不存在都返回 `Err`，一律忽略——目录清理不影响删图结果，无需上抛。
fn remove_dir_if_empty(dir: Option<&Path>) {
    if let Some(dir) = dir {
        let _ = std::fs::remove_dir(dir);
    }
}

/// 把原图 PNG 字节解码 → 生成缩略图（最长边 <= [`THUMBNAIL_MAX`]，保持比例）→ 重新编码 PNG。
fn encode_thumbnail(png_bytes: &[u8]) -> Result<Vec<u8>> {
    let image = RustImageData::from_bytes(png_bytes).map_err(clip_err)?;
    let thumb = image
        .thumbnail(THUMBNAIL_MAX, THUMBNAIL_MAX)
        .map_err(clip_err)?;
    Ok(thumb.to_png().map_err(clip_err)?.get_bytes().to_vec())
}

/// Checks a PNG's declared dimensions before reading and decoding the full source file.
fn validate_thumbnail_source(path: &Path) -> Result<()> {
    let mut file = std::fs::File::open(path)
        .with_context(|| format!("failed to open origin image {}", safe_path_basename(path)))?;
    let mut header = [0_u8; 24];
    file.read_exact(&mut header).with_context(|| {
        format!(
            "failed to read origin image header {}",
            safe_path_basename(path)
        )
    })?;

    let Some((width, height)) = super::read::png_dimensions(&header) else {
        return Err(AppError::Clipboard(
            "image has an invalid PNG header".to_owned(),
        ));
    };
    if !super::image_dimensions_within_decode_limits(width, height) {
        return Err(AppError::Clipboard(
            "image dimensions exceed decode limits".to_owned(),
        ));
    }

    Ok(())
}

/// Confirms a cached thumbnail has a readable PNG header and expected dimensions.
fn is_valid_thumbnail(bytes: &[u8]) -> bool {
    let reader = image::ImageReader::with_format(Cursor::new(bytes), image::ImageFormat::Png);
    let Ok((width, height)) = reader.into_dimensions() else {
        return false;
    };
    width > 0
        && height > 0
        && width <= THUMBNAIL_MAX
        && height <= THUMBNAIL_MAX
        && image::load_from_memory_with_format(bytes, image::ImageFormat::Png).is_ok()
}

fn clip_err<E: std::fmt::Display>(err: E) -> AppError {
    AppError::Clipboard(err.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 用 image crate 生成一张纯色 PNG 作测试输入。
    fn sample_png(w: u32, h: u32) -> Vec<u8> {
        use std::io::Cursor;
        let buf = image::RgbaImage::from_pixel(w, h, image::Rgba([10, 20, 30, 255]));
        let mut out = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(buf)
            .write_to(&mut out, image::ImageFormat::Png)
            .unwrap();
        out.into_inner()
    }

    fn temp_store() -> (tempdir_guard::TempDir, ImageStore) {
        let dir = tempdir_guard::TempDir::new();
        let store = ImageStore::for_test(dir.path().join("resources").join("clipboard-images"));
        (dir, store)
    }

    #[test]
    fn thumbnail_lock_is_shared_across_store_clones() {
        let (_dir, store) = temp_store();
        let clone = store.clone();
        let first = store.thumbnail_lock("same-image.png");
        let same = clone.thumbnail_lock("same-image.png");
        let other = clone.thumbnail_lock("other-image.png");

        assert!(Arc::ptr_eq(&first, &same));
        assert!(!Arc::ptr_eq(&first, &other));
    }

    #[test]
    fn thumbnail_lock_table_prunes_unused_entries() {
        let (_dir, store) = temp_store();
        drop(store.thumbnail_lock("first-image.png"));

        let second = store.thumbnail_lock("second-image.png");
        let locks = store
            .thumbnail_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        assert_eq!(locks.len(), 1);
        assert!(locks["second-image.png"].ptr_eq(&Arc::downgrade(&second)));
    }

    #[test]
    fn ensure_thumbnail_serializes_concurrent_requests_for_same_image() {
        let (_dir, store) = temp_store();
        let stored = store
            .store(&ImagePayload {
                bytes: sample_png(128, 128),
                width: 128,
                height: 128,
            })
            .unwrap();
        let barrier = Arc::new(std::sync::Barrier::new(4));

        let paths = std::thread::scope(|scope| {
            let handles = (0..4)
                .map(|_| {
                    let store = store.clone();
                    let file_name = stored.file_name.clone();
                    let barrier = barrier.clone();
                    scope.spawn(move || {
                        barrier.wait();
                        store.ensure_thumbnail(&file_name).unwrap()
                    })
                })
                .collect::<Vec<_>>();
            handles
                .into_iter()
                .map(|handle| handle.join().unwrap())
                .collect::<Vec<_>>()
        });

        assert!(paths.iter().all(|path| path == &paths[0]));
        let bytes = std::fs::read(&paths[0]).unwrap();
        assert!(is_valid_thumbnail(&bytes));
    }

    #[test]
    fn oversized_thumbnail_source_is_rejected_from_its_header() {
        let (_dir, store) = temp_store();
        let stored = store
            .store(&ImagePayload {
                bytes: sample_png(1, 1),
                width: 1,
                height: 1,
            })
            .unwrap();
        let origin = store.origin_path(&stored.file_name).unwrap();
        let mut header = sample_png(1, 1);
        header[16..20].copy_from_slice(&200_000_u32.to_be_bytes());
        header[20..24].copy_from_slice(&200_000_u32.to_be_bytes());
        std::fs::write(&origin, &header[..24]).unwrap();

        let error = validate_thumbnail_source(&origin).unwrap_err();

        assert!(error
            .to_string()
            .contains("dimensions exceed decode limits"));
    }

    #[test]
    fn stores_origin_under_hash_shard_without_thumbnail() {
        let (_dir, store) = temp_store();
        let payload = ImagePayload {
            bytes: sample_png(64, 48),
            width: 64,
            height: 48,
        };

        let stored = store.store(&payload).unwrap();
        assert!(stored.file_name.ends_with(".png"));
        assert_eq!(stored.file_name, format!("{}.png", stored.content_digest));
        assert_eq!(stored.width, 64);
        assert_eq!(stored.height, 48);
        assert!(stored.size > 0);

        // 原图落在 <前2位>/<file_name>；缩略图此刻尚未生成（移出热路径）。
        let origin = store.origin_path(&stored.file_name).unwrap();
        let thumb = store.thumbnail_path(&stored.file_name).unwrap();
        assert!(origin.exists(), "origin should exist: {origin:?}");
        assert!(
            !thumb.exists(),
            "thumbnail should NOT exist before ensure_thumbnail: {thumb:?}"
        );
        assert_eq!(
            origin.parent().unwrap().file_name().unwrap().to_str(),
            Some(&stored.content_digest[..2])
        );
        // 原图字节与输入一致（未改动）。
        assert_eq!(std::fs::read(&origin).unwrap(), payload.bytes);
    }

    #[test]
    #[ignore = "manual large PNG thumbnail working set probe"]
    fn large_thumbnail_probe() {
        let (_dir, store) = temp_store();
        let payload = ImagePayload {
            bytes: sample_png(6000, 4000),
            width: 6000,
            height: 4000,
        };
        let stored = store.store(&payload).unwrap();
        drop(payload);
        println!("thumbnail_probe_ready");
        std::thread::sleep(std::time::Duration::from_millis(250));
        let started = std::time::Instant::now();
        let flag = crate::core::read_request::ReadFlag::default();
        assert!(!store.load_thumbnail(&stored.file_name, &flag).unwrap().1);
        println!("generated_ms={}", started.elapsed().as_millis());
        let started = std::time::Instant::now();
        assert!(store.load_thumbnail(&stored.file_name, &flag).unwrap().1);
        println!("hit_us={}", started.elapsed().as_micros());
    }

    #[tokio::test]
    async fn cancelled_thumbnail_skips_generation() {
        let (_dir, store) = temp_store();
        let payload = ImagePayload {
            bytes: sample_png(64, 48),
            width: 64,
            height: 48,
        };
        let stored = store.store(&payload).unwrap();
        let reads = crate::core::read_request::ReadRequests::default();
        let id = uuid::Uuid::new_v4();
        let result = reads
            .run(Some(id.to_string()), async {
                let flag = crate::core::read_request::ReadFlag::current();
                reads.cancel(id);
                store.ensure_thumbnail_cancellable(&stored.file_name, &flag)
            })
            .await;
        assert!(result.is_err());
        assert!(!store.thumbnail_path(&stored.file_name).unwrap().exists());
    }

    #[test]
    fn automatic_cleanup_preserves_a_recopied_image_and_thumbnail() {
        let (_dir, store) = temp_store();
        let payload = ImagePayload {
            bytes: sample_png(64, 48),
            width: 64,
            height: 48,
        };
        let name = store.store(&payload).unwrap().file_name;
        let thumb = store.ensure_thumbnail(&name).unwrap();
        let origin = store.origin_path(&name).unwrap();
        store.mark_cleanup_candidates(std::slice::from_ref(&name));
        store.clone().store(&payload).unwrap();
        store.remove_candidate(&name).unwrap();
        assert!(origin.exists() && thumb.exists());
        store.mark_cleanup_candidates(std::slice::from_ref(&name));
        store.remove_candidate(&name).unwrap();
        assert!(!origin.exists() && !thumb.exists());
    }

    #[test]
    fn ensure_thumbnail_generates_then_caches() {
        let (_dir, store) = temp_store();
        let payload = ImagePayload {
            bytes: sample_png(64, 48),
            width: 64,
            height: 48,
        };
        let stored = store.store(&payload).unwrap();

        // 首次：从原图生成缩略图并返回其路径。
        let thumb = store.ensure_thumbnail(&stored.file_name).unwrap();
        assert!(thumb.exists(), "thumbnail should be generated: {thumb:?}");
        assert_eq!(thumb, store.thumbnail_path(&stored.file_name).unwrap());
        let first_bytes = std::fs::read(&thumb).unwrap();
        assert!(!first_bytes.is_empty());

        // 再次：命中缓存，路径一致、内容不变（幂等，不重复编码）。
        let thumb2 = store.ensure_thumbnail(&stored.file_name).unwrap();
        assert_eq!(thumb, thumb2);
        assert_eq!(std::fs::read(&thumb2).unwrap(), first_bytes);
    }

    #[test]
    fn ensure_thumbnail_replaces_a_corrupt_cached_thumbnail() {
        let (_dir, store) = temp_store();
        let payload = ImagePayload {
            bytes: sample_png(64, 48),
            width: 64,
            height: 48,
        };
        let stored = store.store(&payload).unwrap();
        let thumb_path = store.thumbnail_path(&stored.file_name).unwrap();
        std::fs::create_dir_all(thumb_path.parent().unwrap()).unwrap();
        std::fs::write(&thumb_path, b"corrupt thumbnail").unwrap();

        let repaired = store.ensure_thumbnail(&stored.file_name).unwrap();
        let repaired_bytes = std::fs::read(repaired).unwrap();

        assert!(is_valid_thumbnail(&repaired_bytes));
    }

    #[test]
    fn ensure_thumbnail_replaces_truncated_png_with_valid_dimensions() {
        let (_dir, store) = temp_store();
        let payload = ImagePayload {
            bytes: sample_png(64, 48),
            width: 64,
            height: 48,
        };
        let stored = store.store(&payload).unwrap();
        let thumbnail = store.thumbnail_path(&stored.file_name).unwrap();
        std::fs::create_dir_all(thumbnail.parent().unwrap()).unwrap();
        std::fs::write(&thumbnail, &payload.bytes[..24]).unwrap();

        let repaired = store.ensure_thumbnail(&stored.file_name).unwrap();
        let repaired_bytes = std::fs::read(repaired).unwrap();

        assert!(is_valid_thumbnail(&repaired_bytes));
    }

    #[test]
    fn truncated_png_with_valid_header_is_not_a_valid_thumbnail() {
        let png = sample_png(64, 48);

        assert!(!is_valid_thumbnail(&png[..24]));
    }

    #[test]
    fn ensure_thumbnail_errors_when_origin_missing() {
        let (_dir, store) = temp_store();
        // 原图从未落盘：ensure_thumbnail 读不到原图，报错而非 panic。
        let result = store.ensure_thumbnail("0000000000000000.png");
        assert!(result.is_err());
    }

    #[test]
    fn store_is_idempotent_for_same_bytes() {
        let (_dir, store) = temp_store();
        let payload = ImagePayload {
            bytes: sample_png(32, 32),
            width: 32,
            height: 32,
        };

        let a = store.store(&payload).unwrap();
        let b = store.store(&payload).unwrap();
        // 同字节 → 同文件名 / 同 digest，幂等。
        assert_eq!(a.file_name, b.file_name);
        assert_eq!(a.content_digest, b.content_digest);
    }

    #[test]
    fn store_repairs_corrupt_existing_content_addressed_image() {
        let (_dir, store) = temp_store();
        let payload = ImagePayload {
            bytes: sample_png(32, 32),
            width: 32,
            height: 32,
        };
        let stored = store.store(&payload).unwrap();
        let origin = store.origin_path(&stored.file_name).unwrap();
        std::fs::write(&origin, b"corrupt origin").unwrap();

        store.store(&payload).unwrap();

        assert_eq!(std::fs::read(origin).unwrap(), payload.bytes);
    }

    #[test]
    fn concurrent_store_same_image_is_atomic_and_idempotent() {
        let (_dir, store) = temp_store();
        let payload = Arc::new(ImagePayload {
            bytes: sample_png(128, 96),
            width: 128,
            height: 96,
        });

        let handles = (0..8)
            .map(|_| {
                let store = store.clone();
                let payload = payload.clone();
                std::thread::spawn(move || store.store(&payload).unwrap())
            })
            .collect::<Vec<_>>();

        let stored = handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect::<Vec<_>>();
        let expected = &stored[0];
        assert!(stored
            .iter()
            .all(|item| item.file_name == expected.file_name));

        let origin = store.origin_path(&expected.file_name).unwrap();
        assert_eq!(std::fs::read(&origin).unwrap(), payload.bytes);
        let temp_files = std::fs::read_dir(origin.parent().unwrap())
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .count();
        assert_eq!(temp_files, 0);
    }

    #[test]
    fn remove_deletes_origin_and_thumbnail_idempotently() {
        let (_dir, store) = temp_store();
        let payload = ImagePayload {
            bytes: sample_png(40, 30),
            width: 40,
            height: 30,
        };
        let stored = store.store(&payload).unwrap();
        store.ensure_thumbnail(&stored.file_name).unwrap();

        let origin = store.origin_path(&stored.file_name).unwrap();
        let thumb = store.thumbnail_path(&stored.file_name).unwrap();
        assert!(origin.exists() && thumb.exists());

        store.remove(&stored.file_name).unwrap();
        assert!(!origin.exists(), "origin should be removed");
        assert!(!thumb.exists(), "thumbnail should be removed");
        // 分片目录已空 → 一并清理。
        assert!(
            !origin.parent().unwrap().exists(),
            "empty origin shard dir should be removed"
        );
        assert!(
            !thumb.parent().unwrap().exists(),
            "empty thumbnail shard dir should be removed"
        );

        // 再次删除：文件已不存在，仍成功（幂等）。
        store.remove(&stored.file_name).unwrap();
    }

    #[test]
    fn remove_keeps_shard_dir_when_other_image_shares_prefix() {
        let (_dir, store) = temp_store();
        let payload = ImagePayload {
            bytes: sample_png(40, 30),
            width: 40,
            height: 30,
        };
        let stored = store.store(&payload).unwrap();
        let shard = store
            .origin_path(&stored.file_name)
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();

        // 模拟同前缀的另一张图占用同一分片目录。
        let sibling = shard.join("sibling.png");
        std::fs::write(&sibling, b"x").unwrap();

        store.remove(&stored.file_name).unwrap();
        // 目标图已删，但分片目录非空 → 必须保留，sibling 不受影响。
        assert!(!store.origin_path(&stored.file_name).unwrap().exists());
        assert!(shard.exists(), "non-empty shard dir must be kept");
        assert!(sibling.exists(), "sibling image must survive");
    }

    #[test]
    fn remove_succeeds_when_thumbnail_never_generated() {
        let (_dir, store) = temp_store();
        let payload = ImagePayload {
            bytes: sample_png(16, 16),
            width: 16,
            height: 16,
        };
        let stored = store.store(&payload).unwrap();
        // 只落了原图，缩略图从未生成；remove 不应因缩略图缺失而失败。
        assert!(!store.thumbnail_path(&stored.file_name).unwrap().exists());
        store.remove(&stored.file_name).unwrap();
        assert!(!store.origin_path(&stored.file_name).unwrap().exists());
    }

    #[test]
    fn path_resolution_matches_store_layout() {
        let (_dir, store) = temp_store();
        let file_name = format!("{}.png", "a".repeat(64));
        assert_eq!(
            store.origin_path(&file_name).unwrap(),
            store
                .images_root()
                .join("origin")
                .join("aa")
                .join(&file_name)
        );
        assert_eq!(
            store.thumbnail_path(&file_name).unwrap(),
            store
                .images_root()
                .join("thumbnails")
                .join("aa")
                .join(&file_name)
        );
    }

    #[test]
    fn image_file_name_validation_requires_canonical_hash() {
        assert!(ImageStore::validate_file_name(&format!("{}.png", "a".repeat(64))).is_ok());

        for file_name in [
            "../secret.png".to_owned(),
            "a/secret.png".to_owned(),
            format!("{}.png", "A".repeat(64)),
            "a.png".to_owned(),
            "a".repeat(64),
        ] {
            assert!(
                ImageStore::validate_file_name(&file_name).is_err(),
                "should reject {file_name:?}"
            );
        }
    }

    /// 极简自清理临时目录（避免引第三方 tempfile 依赖）。
    mod tempdir_guard {
        use std::path::{Path, PathBuf};

        pub struct TempDir(PathBuf);

        impl TempDir {
            pub fn new() -> Self {
                let path = std::env::temp_dir()
                    .join(format!("recopaste-imgstore-{}", uuid::Uuid::new_v4()));
                std::fs::create_dir_all(&path).unwrap();
                Self(path)
            }
            pub fn path(&self) -> &Path {
                &self.0
            }
        }

        impl Drop for TempDir {
            fn drop(&mut self) {
                std::fs::remove_dir_all(&self.0).ok();
            }
        }
    }
}
