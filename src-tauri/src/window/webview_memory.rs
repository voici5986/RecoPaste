//! 隐藏原生窗口不会自动隐藏 WebView2 控制器。空闲时停止合成并降低内存目标，
//! 保留脚本执行以接收剪贴板事件、设置同步和销毁通知。

use tauri::WebviewWindow;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
};
use webview2_windows_core::Interface;

/// 在 UI 线程调整控制器，不对宿主或子 HWND 调用会改变前台焦点的 ShowWindow。
/// 旧版运行时可能没有内存目标接口，仍独立恢复控制器可见性。
pub(super) fn set_idle(window: &WebviewWindow, idle: bool) {
    let label = window.label().to_owned();
    if let Err(error) = window.with_webview(move |webview| unsafe {
        let controller = webview.controller();
        let set_visible = |visible: bool| {
            if let Err(error) = controller.SetIsVisible(visible) {
                log::warn!("WebView2 visibility update failed for {label}: {error}");
            }
        };
        if idle {
            set_visible(false);
        }
        if let Ok(core) = controller
            .CoreWebView2()
            .and_then(|core| core.cast::<ICoreWebView2_19>())
        {
            let target = if idle {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
            } else {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
            };
            if let Err(error) = core.SetMemoryUsageTargetLevel(target) {
                log::debug!("WebView2 memory target update failed for {label}: {error}");
            }
        }
        // 首帧开始合成前先退出低内存模式。
        if !idle {
            set_visible(true);
        }
    }) {
        log::warn!("WebView2 resource update dispatch failed: {error}");
    }
}
