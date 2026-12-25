mod app_store;
mod apps_registry;
mod cleanup;
pub(crate) use cleanup::{request_count_cleanup, request_retention_cleanup};
mod detect;
mod file_icon_store;
mod files;
mod guard;
mod icon;
mod ingest;
mod payload;
pub(crate) mod query;
mod read;
mod secrets;
mod sound;
mod source;
mod storage;
mod watcher;
mod write;

pub use app_store::AppIconStore;
pub use apps_registry::{
    add_app_from_path, delete_unreferenced_apps, refresh_running_apps, AppsRegistry,
};
pub use detect::sanitize_css_color;
pub use file_icon_store::FileIconStore;
pub(crate) use files::decode_file_paths;
#[cfg(test)]
pub(crate) use files::encode_file_paths;
pub use guard::WritebackGuard;
pub use icon::{get_icon_cache_key, icon_png, DIR_CACHE_KEY};
#[cfg(test)]
pub use ingest::build_item;
pub use ingest::build_item_with_settings;
pub use read::ClipboardReader;
pub(crate) use secrets::contains_secret;
pub use sound::play_copy_sound;
pub use source::detect_frontmost;
pub use storage::ImageStore;
pub use watcher::{
    init, materialize_source, persist_and_notify, IngestCoordinator, IngestMaintenanceGuard,
    WatcherPause,
};
pub use write::{write_text_content, write_to_clipboard};

pub(crate) const MAX_IMAGE_ALLOC: usize = 256 * 1024 * 1024;
pub(crate) const MAX_IMAGE_DECODED_BYTES: u64 = 1024 * 1024 * 1024;

/// Keep image row buffers and worst-case RGBA16 decoded size within backup limits.
pub(crate) fn image_dimensions_within_decode_limits(width: u32, height: u32) -> bool {
    const MAX_BYTES_PER_PIXEL: u64 = 8;

    if width == 0 || height == 0 {
        return false;
    }

    let Some(row_bytes) = u64::from(width).checked_mul(MAX_BYTES_PER_PIXEL) else {
        return false;
    };
    if row_bytes > MAX_IMAGE_ALLOC as u64 {
        return false;
    }

    row_bytes
        .checked_mul(u64::from(height))
        .is_some_and(|decoded_bytes| decoded_bytes <= MAX_IMAGE_DECODED_BYTES)
}

#[cfg(test)]
pub(crate) mod test_lock {
    use std::sync::{Mutex, MutexGuard};

    /// 系统剪贴板是单一全局资源，触碰它的测试不能并行（否则相互覆盖内容而 flaky）。
    /// 这些测试统一持有此锁串行执行，即使用默认多线程 runner 也稳定。
    static LOCK: Mutex<()> = Mutex::new(());

    /// 获取串行锁。即便上一个持锁测试 panic 导致锁中毒，也恢复使用——
    /// 锁仅用于串行化，内部 `()` 无状态可破坏。
    pub fn serial() -> MutexGuard<'static, ()> {
        LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}
