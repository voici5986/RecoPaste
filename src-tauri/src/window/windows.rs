//! Windows 窗口管理：剪贴板窗口默认不可聚焦，输入控件编辑期间临时恢复可聚焦。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use tauri::{AppHandle, Manager};
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, IsWindow, SetForegroundWindow};

use super::{get_window, CLIPBOARD_PREVIEW_WINDOW_LABEL, CLIPBOARD_WINDOW_LABEL};
use crate::core::{AppError, Result};
use crate::settings::SettingsStore;
use crate::{keyboard, mouse};

static CLIPBOARD_EDITING: AtomicBool = AtomicBool::new(false);

static EDIT_FOREGROUND: Mutex<EditForeground> = Mutex::new(EditForeground {
    clipboard: 0,
    previous: None,
});

static PENDING_PASTE: Mutex<PendingPaste> = Mutex::new(PendingPaste {
    sequence: 0,
    target: None,
});

/// 搜索尚未完成时只留最后一次回车的目标，失焦归还前台不清除此记录。
struct PendingPaste {
    sequence: u64,
    target: Option<PasteTarget>,
}

impl PendingPaste {
    fn reserve(&mut self, target: PasteTarget) -> u64 {
        self.sequence += 1;
        self.target = Some(target);
        self.sequence
    }

    fn take(&mut self, sequence: u64) -> Option<PasteTarget> {
        if self.sequence != sequence {
            return None;
        }
        self.target.take()
    }
}

#[derive(Default)]
struct EditForeground {
    clipboard: isize,
    previous: Option<isize>,
}

impl EditForeground {
    /// WebView 的 focusin 可能重复触发，只有外部前台才能替换本次编辑的粘贴目标。
    fn observe(&mut self, foreground: HWND) {
        let foreground = foreground.0 as isize;
        if self.clipboard != 0 && foreground != 0 && foreground != self.clipboard {
            self.previous = Some(foreground);
        }
    }
}

#[derive(Clone, Copy, Eq, PartialEq)]
pub(crate) enum PasteSource {
    History,
    SavedClips,
}

/// 仅保存窗口标识，跨异步数据库写入和隐藏动画后再次核对前台。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct PasteTarget(isize);

impl PasteTarget {
    /// 搜索框的失焦处理可能已恢复前台，此时使用当前外部窗口。
    fn resolve(clipboard: HWND, foreground: HWND, previous: Option<isize>) -> Option<Self> {
        let target = if foreground == clipboard {
            previous?
        } else {
            foreground.0 as isize
        };

        (target != 0 && target != clipboard.0 as isize).then_some(Self(target))
    }

    fn matches(self, foreground: HWND) -> bool {
        self.0 == foreground.0 as isize
    }

    /// 即使预览因原生样式更新短暂取得前台，也不能将它当成外部应用。
    fn is_external(self, preview: Option<HWND>) -> bool {
        !preview.is_some_and(|hwnd| self.matches(hwnd))
    }

    /// 数据查询完成后在窗口线程串行处理失焦和粘贴，避免两条路径争用旧前台句柄。
    pub(crate) async fn restore(self, app: &AppHandle, source: PasteSource) -> Result<()> {
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let handle = app.clone();
        app.run_on_main_thread(move || {
            let result = finish_clipboard_editing(&handle, Some(self), source);
            let _ = sender.send(result);
        })
        .map_err(|error| anyhow::anyhow!(error))?;
        receiver.await.map_err(|error| anyhow::anyhow!(error))??;
        self.verify(app)
    }

    /// 不向重新抢到前台的剪贴板窗口或用户刚切换到的其他应用发键。
    pub(crate) fn verify(self, app: &AppHandle) -> Result<()> {
        if !self.matches(unsafe { GetForegroundWindow() }) {
            return Err(paste_target_unavailable(app));
        }
        Ok(())
    }
}

fn paste_target_unavailable(app: &AppHandle) -> AppError {
    let key = crate::i18n::commands::Key::PasteTargetUnavailable;
    AppError::Clipboard(
        crate::i18n::commands::label(crate::i18n::current_language(app), key).to_owned(),
    )
}

/// 判断剪贴板窗口或其预览窗口是否为当前前台窗口。
pub fn is_clipboard_or_preview_foreground(app_handle: &AppHandle) -> bool {
    let foreground = unsafe { GetForegroundWindow() };
    is_foreground_clipboard_or_preview_window(foreground, |label| {
        let window = get_window(app_handle, label).ok()?;
        let hwnd = window.hwnd().ok()?;

        Some(HWND(hwnd.0))
    })
}

fn is_foreground_clipboard_or_preview_window(
    foreground: HWND,
    resolve_window: impl FnMut(&str) -> Option<HWND>,
) -> bool {
    if foreground.0.is_null() {
        return false;
    }

    [CLIPBOARD_WINDOW_LABEL, CLIPBOARD_PREVIEW_WINDOW_LABEL]
        .into_iter()
        .filter_map(resolve_window)
        .any(|hwnd| foreground == hwnd)
}

pub fn show_window(app_handle: &AppHandle, label: &str) -> Result<()> {
    if label == CLIPBOARD_WINDOW_LABEL {
        return show_clipboard_window(app_handle, false);
    }

    let window = get_window(app_handle, label)?;
    window.show().map_err(|e| anyhow::anyhow!(e))?;
    window.unminimize().map_err(|e| anyhow::anyhow!(e))?;
    window.set_focus().map_err(|e| anyhow::anyhow!(e))?;

    Ok(())
}

pub fn show_clipboard_window_for_quick_paste(app_handle: &AppHandle) -> Result<()> {
    show_clipboard_window(app_handle, true)
}

fn show_clipboard_window(app_handle: &AppHandle, quick_paste: bool) -> Result<()> {
    let window = get_window(app_handle, CLIPBOARD_WINDOW_LABEL)?;
    let hwnd = window.hwnd().map_err(|e| anyhow::anyhow!(e))?;
    remember_pre_edit_foreground(HWND(hwnd.0));
    let wants_focus = quick_paste
        || app_handle
            .try_state::<SettingsStore>()
            .is_some_and(|store| store.snapshot().clipboard.search.default_focus);
    window
        .set_focusable(wants_focus)
        .map_err(|e| anyhow::anyhow!(e))?;

    window.show().map_err(|e| anyhow::anyhow!(e))?;
    window.unminimize().map_err(|e| anyhow::anyhow!(e))?;

    if wants_focus {
        activate_clipboard_editor(&window)?;
        mouse::enable_outside_click_hide(app_handle);
    } else {
        finish_clipboard_editing(app_handle, None, PasteSource::History)?;
    }

    Ok(())
}

/// 只有当前可见且仍持有前台的编辑窗口才能跳过重复激活。
fn should_skip_editing_enable(editing: bool, visible: bool, foreground: bool) -> bool {
    editing && visible && foreground
}

pub fn set_clipboard_window_editing(app_handle: &AppHandle, editing: bool) -> Result<()> {
    if !editing {
        return finish_clipboard_editing(app_handle, None, PasteSource::History);
    }

    let window = get_window(app_handle, CLIPBOARD_WINDOW_LABEL)?;
    let visible = window.is_visible().unwrap_or(false);
    if !visible {
        return Ok(());
    }
    let raw_hwnd = window.hwnd().map_err(|e| anyhow::anyhow!(e))?;
    let hwnd = HWND(raw_hwnd.0);
    if should_skip_editing_enable(
        CLIPBOARD_EDITING.load(Ordering::Relaxed),
        visible,
        unsafe { GetForegroundWindow() } == hwnd,
    ) {
        return Ok(());
    }
    remember_pre_edit_foreground(hwnd);
    window.set_focusable(true).map_err(|e| anyhow::anyhow!(e))?;
    activate_clipboard_editor(&window)
}

/// 外部粘贴目标和可聚焦状态已在显示或进入编辑时准备好。
fn activate_clipboard_editor(window: &tauri::WebviewWindow) -> Result<()> {
    keyboard::disable_navigation_keys();
    window.set_focus().map_err(|e| anyhow::anyhow!(e))?;
    CLIPBOARD_EDITING.store(true, Ordering::Relaxed);
    Ok(())
}

/// 在数据库查询前固定用户选中的应用。查询完成后不允许重新选择另一个目标。
pub(crate) fn capture_paste_target(app: &AppHandle) -> Result<PasteTarget> {
    let window = get_window(app, CLIPBOARD_WINDOW_LABEL)?;
    let hwnd = HWND(window.hwnd().map_err(|e| anyhow::anyhow!(e))?.0);
    resolve_external_target(app, hwnd).ok_or_else(|| paste_target_unavailable(app))
}

/// 只把一次性序号交给 WebView，原生窗口句柄由 Rust 保管。
pub(crate) fn reserve_paste_target(app: &AppHandle) -> Result<u64> {
    let target = capture_paste_target(app)?;
    let mut pending = PENDING_PASTE.lock().unwrap_or_else(|e| e.into_inner());
    Ok(pending.reserve(target))
}

/// 延迟粘贴必须仍指向按 Enter 时的应用，过期或已消费的序号不能回退到当前前台。
pub(crate) fn history_paste_target(app: &AppHandle, sequence: Option<u64>) -> Result<PasteTarget> {
    let Some(sequence) = sequence else {
        return capture_paste_target(app);
    };
    let target = PENDING_PASTE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take(sequence);
    let current = capture_paste_target(app)?;
    target
        .filter(|target| *target == current)
        .ok_or_else(|| paste_target_unavailable(app))
}

fn resolve_external_target(app: &AppHandle, clipboard: HWND) -> Option<PasteTarget> {
    let preview = get_window(app, CLIPBOARD_PREVIEW_WINDOW_LABEL)
        .ok()
        .and_then(|window| window.hwnd().ok())
        .map(|hwnd| HWND(hwnd.0));
    PasteTarget::resolve(
        clipboard,
        unsafe { GetForegroundWindow() },
        pre_edit_foreground(),
    )
    .filter(|target| target.is_external(preview))
}

/// 失焦时仅归还编辑前的焦点。粘贴时还要拒绝已隐藏的窗口和查询期间改变的目标。
fn finish_clipboard_editing(
    app_handle: &AppHandle,
    expected: Option<PasteTarget>,
    source: PasteSource,
) -> Result<()> {
    let window = get_window(app_handle, CLIPBOARD_WINDOW_LABEL)?;
    let hwnd = HWND(window.hwnd().map_err(|e| anyhow::anyhow!(e))?.0);
    let visible = window.is_visible().unwrap_or(false);
    let target = resolve_external_target(app_handle, hwnd);
    if expected.is_some() && (!visible || target != expected) {
        return Err(paste_target_unavailable(app_handle));
    }

    CLIPBOARD_EDITING.store(false, Ordering::Relaxed);
    // tao 更新窗口样式时可能再次调用 ShowWindow，归还焦点必须在样式更新之后。
    window
        .set_focusable(false)
        .map_err(|e| anyhow::anyhow!(e))?;
    if let Some(target) = target.filter(|_| unsafe { GetForegroundWindow() } == hwnd) {
        let target_hwnd = HWND(target.0 as *mut _);
        if unsafe { IsWindow(Some(target_hwnd)).as_bool() }
            && !unsafe { SetForegroundWindow(target_hwnd).as_bool() }
        {
            log::debug!("restore pre-edit foreground window was rejected by Windows");
        }
    }

    if visible {
        // 固定的收藏面板仍覆盖历史列表，必须让外部应用继续收到空格、方向键和回车。
        if source == PasteSource::History {
            keyboard::enable_navigation_keys(app_handle);
        } else {
            keyboard::disable_navigation_keys();
        }
        mouse::enable_outside_click_hide(app_handle);
    }
    Ok(())
}

pub fn hide_window(app_handle: &AppHandle, label: &str) -> Result<()> {
    let window = get_window(app_handle, label)?;
    window.hide().map_err(|e| anyhow::anyhow!(e))?;
    if label == CLIPBOARD_WINDOW_LABEL {
        CLIPBOARD_EDITING.store(false, Ordering::Relaxed);
        PENDING_PASTE
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .target = None;
        if let Err(err) = window.set_focusable(false) {
            log::warn!("reset clipboard window focusable on hide failed: {err:?}");
        }
        clear_pre_edit_foreground();
        keyboard::disable_navigation_keys();
        mouse::disable_outside_click_hide();
        crate::menu::context_window::hide(app_handle);
    }

    Ok(())
}

fn remember_pre_edit_foreground(clipboard_hwnd: HWND) {
    let foreground = unsafe { GetForegroundWindow() };
    let mut guard = EDIT_FOREGROUND.lock().unwrap_or_else(|e| e.into_inner());
    guard.clipboard = clipboard_hwnd.0 as isize;
    guard.observe(foreground);
}

/// WebView 可能在收到 pointerdown 前就已被系统激活，需在原生按下时记录前台。
pub(crate) fn observe_foreground_before_click() {
    let foreground = unsafe { GetForegroundWindow() };
    EDIT_FOREGROUND
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .observe(foreground);
}

fn pre_edit_foreground() -> Option<isize> {
    EDIT_FOREGROUND
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .previous
}

fn clear_pre_edit_foreground() {
    *EDIT_FOREGROUND.lock().unwrap_or_else(|e| e.into_inner()) = EditForeground::default();
}

pub fn show_taskbar_icon(app_handle: &AppHandle, visible: bool) -> Result<()> {
    let window = get_window(app_handle, CLIPBOARD_WINDOW_LABEL)?;
    window
        .set_skip_taskbar(!visible)
        .map_err(|e| anyhow::anyhow!(e))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hwnd(value: usize) -> HWND {
        HWND(value as *mut std::ffi::c_void)
    }

    fn resolve_test_window(label: &str) -> Option<HWND> {
        match label {
            CLIPBOARD_WINDOW_LABEL => Some(hwnd(1)),
            CLIPBOARD_PREVIEW_WINDOW_LABEL => Some(hwnd(2)),
            _ => None,
        }
    }

    #[test]
    fn waiting_for_search_keeps_only_the_latest_single_use_target() {
        let mut pending = PendingPaste {
            sequence: 0,
            target: None,
        };
        let first = pending.reserve(PasteTarget(3));
        let last = pending.reserve(PasteTarget(4));
        assert_eq!(pending.take(first), None);
        assert_eq!(pending.take(last), Some(PasteTarget(4)));
        assert_eq!(pending.take(last), None);
    }

    #[test]
    fn pinned_panel_tracks_the_latest_app_before_native_reactivation() {
        let clipboard = hwnd(1);
        let mut focus = EditForeground {
            clipboard: 1,
            previous: None,
        };
        focus.observe(hwnd(3));
        focus.observe(clipboard);
        let captured = PasteTarget::resolve(clipboard, clipboard, focus.previous);
        assert_eq!(captured, Some(PasteTarget(3)));

        focus.observe(hwnd(4));
        focus.observe(hwnd(0));
        focus.observe(clipboard);
        let after_click = PasteTarget::resolve(clipboard, clipboard, focus.previous);
        assert_eq!(after_click, Some(PasteTarget(4)));
        assert_ne!(captured, after_click);
        assert_eq!(after_click, PasteTarget::resolve(clipboard, hwnd(4), None));
    }

    #[test]
    fn quick_paste_uses_the_same_external_target_before_and_after_browser_blur() {
        let clipboard = hwnd(1);
        let target = PasteTarget::resolve(clipboard, clipboard, Some(3)).unwrap();
        assert!(target.matches(hwnd(3)));
        assert!(!target.matches(clipboard));
        assert!(!target.matches(hwnd(4)));
        assert!(!target.is_external(Some(hwnd(3))));
        assert!(target.is_external(Some(hwnd(2))));
        assert!(target.is_external(None));
        assert_eq!(Some(target), PasteTarget::resolve(clipboard, hwnd(3), None));
        assert!(PasteTarget::resolve(clipboard, clipboard, None).is_none());
        assert!(PasteTarget::resolve(clipboard, clipboard, Some(1)).is_none());
        assert!(PasteTarget::resolve(clipboard, hwnd(0), Some(3)).is_none());
    }

    #[test]
    fn skips_only_visible_foreground_editing_window() {
        assert!(should_skip_editing_enable(true, true, true));
        assert!(!should_skip_editing_enable(false, true, true));
        assert!(!should_skip_editing_enable(true, false, true));
        assert!(!should_skip_editing_enable(true, true, false));
    }

    #[test]
    fn recognizes_clipboard_and_preview_foreground_handles() {
        let clipboard = hwnd(1);
        let preview = hwnd(2);
        assert!(is_foreground_clipboard_or_preview_window(
            clipboard,
            resolve_test_window
        ));
        assert!(is_foreground_clipboard_or_preview_window(
            preview,
            resolve_test_window
        ));
    }

    #[test]
    fn rejects_unrelated_and_null_foreground_handles() {
        assert!(!is_foreground_clipboard_or_preview_window(
            hwnd(3),
            resolve_test_window
        ));
        assert!(!is_foreground_clipboard_or_preview_window(
            HWND(std::ptr::null_mut()),
            resolve_test_window
        ));
    }
}
