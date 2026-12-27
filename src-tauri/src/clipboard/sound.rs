//! 复制成功提示音。通过 `include_bytes!` 嵌入短音效，避免在运行时读取文件。
//!
//! rodio 的输出设备必须存活到播放结束，所以每次播放都
//! 新开一条短命线程：建流 → 解码 → 播放 → 播放队列空了即释放。剪贴板事件频率
//! 远低于音频开销（建流 ~ms 级），不必维护常驻 worker。

use std::io::Cursor;

use rodio::{Decoder, DeviceSinkBuilder, Player};
use tauri::{AppHandle, Manager};

use crate::core::supervisor::{AppSupervisor, ShutdownSignal};
use crate::settings::SettingsStore;

const COPY_SOUND_BYTES: &[u8] = include_bytes!("../../assets/sounds/copy.mp3");

/// 若设置启用了 `feedback.copy_sound`，异步播放一次提示音。
/// 失败仅 warn——提示音不应阻断剪贴板入库主流程。
pub fn maybe_play_copy(app: &AppHandle) {
    let enabled = app
        .try_state::<SettingsStore>()
        .map(|s| s.snapshot().clipboard.feedback.copy_sound)
        .unwrap_or(false);
    if !enabled {
        return;
    }
    play_copy_sound(app);
}

/// 异步播放一次复制成功提示音，供偏好设置试听使用。
pub fn play_copy_sound(app: &AppHandle) {
    let supervisor = app.state::<AppSupervisor>();
    let Some(task) = supervisor.track("copy-sound") else {
        return;
    };
    let shutdown = supervisor.subscribe();
    if let Err(err) = std::thread::Builder::new()
        .name("copy-sound".into())
        .spawn(move || {
            let _task = task;
            if shutdown.is_shutdown_requested() {
                return;
            }
            if let Err(err) = play_blocking(shutdown) {
                log::warn!("play copy sound failed: {err}");
            }
        })
    {
        log::warn!("start copy sound thread failed: {err}");
    }
}

/// Keep the audio device alive until playback ends, releasing it promptly on shutdown.
fn play_blocking(shutdown: ShutdownSignal) -> Result<(), String> {
    let handle = DeviceSinkBuilder::open_default_sink().map_err(|e| e.to_string())?;
    let player = Player::connect_new(handle.mixer());
    let source = Decoder::new(Cursor::new(COPY_SOUND_BYTES)).map_err(|e| e.to_string())?;
    player.append(source);
    while !shutdown.is_shutdown_requested() && !player.empty() {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_sound_decodes_without_editor_metadata() {
        assert!(!COPY_SOUND_BYTES.starts_with(b"ID3"));
        let tail = &COPY_SOUND_BYTES[COPY_SOUND_BYTES.len().saturating_sub(128)..];
        assert!(!tail.starts_with(b"TAG"));
        let path_field = b"uncProjectPath";
        assert!(!COPY_SOUND_BYTES
            .windows(path_field.len())
            .any(|w| w == path_field));

        let mut source = Decoder::new(Cursor::new(COPY_SOUND_BYTES)).unwrap();
        assert!(source.next().is_some());
    }
}
