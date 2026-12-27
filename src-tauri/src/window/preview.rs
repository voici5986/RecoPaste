//! 系统级剪贴板预览窗口骨架。
//!
//! 预览窗口是局部透明窗口：Rust 负责按需建窗、复用窗口、
//! 收集坐标上下文并广播，前端在该窗口内渲染预览内容与连接曲线。
//! 轻量模式在鼠标悬停等待期间预热并按空闲时间释放，性能模式在列表首屏后预热并延长复用时间。

#![allow(clippy::unused_unit)]

#[cfg(target_os = "windows")]
mod pointer;
mod viewport;

#[cfg(target_os = "windows")]
pub(crate) use pointer::{
    remember_before_click, restore_after_click, set_panel_height, track_pointer,
};

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalRect, PhysicalSize, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder,
};

use crate::core::events::PREVIEW_UPDATED_EVENT;
use crate::core::Result;

use super::{
    get_window, lifecycle, on_window_thread, CLIPBOARD_PREVIEW_WINDOW_LABEL, CLIPBOARD_WINDOW_LABEL,
};

#[cfg(target_os = "windows")]
use windows::Win32::Foundation::HWND;
#[cfg(target_os = "windows")]
use windows::Win32::UI::WindowsAndMessaging::{
    SetWindowPos, HWND_TOPMOST, SWP_HIDEWINDOW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
    SWP_SHOWWINDOW,
};

const PREVIEW_PANEL_WIDTH: f64 = 480.0;
const DEFAULT_CLIPBOARD_HEIGHT: f64 = 600.0;
pub(super) const PREVIEW_PANEL_FALLBACK_HEIGHT: f64 = 160.0;
const PREVIEW_PANEL_GAP: f64 = 40.0;
const PREVIEW_PANEL_MARGIN: f64 = 32.0;
const PREVIEW_POINTER_ANCHOR_SIZE: f64 = 1.0;
const PREVIEW_HIDE_DELAY_MS: u64 = 180;

static PREVIEW_VISIBILITY_GATE: PreviewVisibilityGate = PreviewVisibilityGate::new();
static PREVIEW_SESSION_ID: AtomicU64 = AtomicU64::new(0);
static PREVIEW_SUPPRESSED: AtomicBool = AtomicBool::new(false);
static PREVIEW_GEOMETRY_INVALIDATION_GENERATION: AtomicU64 = AtomicU64::new(1);
static PREVIEW_GEOMETRY_SYNCED_GENERATION: AtomicU64 = AtomicU64::new(0);
static PREVIEW_STATE: LazyLock<Mutex<Option<ClipboardPreviewState>>> =
    LazyLock::new(|| Mutex::new(None));
/// 串行化建窗：多个预览请求（如连续 hover）可能并发走到「检查不存在 → 建窗」，
/// 都过了存在性检查会触发重复 label 建窗报错。建窗都来自命令/后台线程、主线程从不持锁，
/// 不会与 builder 内部的主线程派发互锁。
static PREVIEW_BUILD_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewAnchorRect {
    pub left: f64,
    pub top: f64,
    pub width: f64,
    pub height: f64,
    pub pointer_y: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewWorkArea {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewClipboardWindowRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewRect {
    pub left: f64,
    pub top: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PreviewPlacement {
    Right,
    Left,
    Bottom,
    Top,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewLayout {
    #[serde(skip)]
    viewport_size: PhysicalSize<u32>,
    pub overlay_rect: PreviewRect,
    pub source_rect: PreviewRect,
    pub panel_rect: PreviewRect,
    pub placement: PreviewPlacement,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardPreviewState {
    pub request_id: u64,
    pub session_id: u64,
    pub item_id: String,
    pub item_updated_at: DateTime<Utc>,
    pub anchor: PreviewAnchorRect,
    pub scale_factor: f64,
    pub work_area: PreviewWorkArea,
    pub clipboard_window: Option<PreviewClipboardWindowRect>,
    pub layout: PreviewLayout,
}

struct PreviewPositionUpdate {
    item_id: String,
    request_id: u64,
    session_id: u64,
    anchor: PreviewAnchorRect,
    scale_factor: f64,
    work_area: PreviewWorkArea,
    clipboard_window: Option<PreviewClipboardWindowRect>,
    layout: PreviewLayout,
}

enum PreviewWindowCreation {
    OnDemand,
    Prewarm,
}

/// 查询开始就排定顺序，但只有真正提交的显示或关闭才会替换当前窗口及其退出计时器。
struct PreviewVisibilityGate {
    latest: AtomicU64,
    active: AtomicU64,
}

impl PreviewVisibilityGate {
    const fn new() -> Self {
        Self {
            latest: AtomicU64::new(0),
            active: AtomicU64::new(0),
        }
    }

    /// 推进最新请求编号，使尚未提交的旧查询失效。
    fn begin_request(&self) -> u64 {
        self.latest.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// 在首次轮询数据库查询之前登记显示请求，关闭和后续显示都可令它过期。
    async fn resolve_show<T>(
        &self,
        lookup: impl std::future::Future<Output = Result<Option<T>>>,
    ) -> Result<Option<(u64, T)>> {
        let request_id = self.begin_request();
        let item = lookup.await?;
        Ok(item
            .filter(|_| self.is_latest(request_id))
            .map(|item| (request_id, item)))
    }

    fn is_latest(&self, request_id: u64) -> bool {
        self.latest.load(Ordering::SeqCst) == request_id
    }

    fn is_active(&self, request_id: u64) -> bool {
        self.active.load(Ordering::SeqCst) == request_id
    }

    /// 在窗口线程检查排队期间是否被更新请求替换，再准备并显示窗口。
    fn show<T>(
        &self,
        request_id: u64,
        prepare: impl FnOnce() -> Result<bool>,
        apply_bounds: impl FnOnce() -> Result<()>,
        show: impl FnOnce(bool) -> Result<T>,
    ) -> Result<Option<T>> {
        if !self.is_latest(request_id) {
            return Ok(None);
        }
        let was_visible = prepare()?;
        if !self.is_latest(request_id) {
            return Ok(None);
        }
        // 原生几何与下一帧一起提交，准备阶段被取代时仍保留旧画面和命中区域。
        apply_bounds()?;
        self.active.store(request_id, Ordering::SeqCst);
        show(was_visible).map(Some)
    }

    /// 未完成的查询不能取消关闭，只有已提交的新显示或关闭能替换它。
    fn close<T>(&self, request_id: u64, close: impl FnOnce() -> T) -> Option<T> {
        if self.active.load(Ordering::SeqCst) > request_id {
            return None;
        }
        self.active.store(request_id, Ordering::SeqCst);
        Some(close())
    }

    fn hide_if_active<T>(&self, request_id: u64, hide: impl FnOnce() -> T) -> Option<T> {
        self.is_active(request_id).then(hide)
    }
}

impl PreviewWindowCreation {
    fn hidden_reason(&self) -> &'static str {
        match self {
            Self::OnDemand => "preview-create",
            Self::Prewarm => "prewarm",
        }
    }
}

/// 打开预览窗口或切换当前预览条目；查询结果只在请求仍为最新且窗口可见时提交。
pub async fn show_clipboard_preview(
    app: &AppHandle,
    item_id: String,
    anchor: PreviewAnchorRect,
    lookup: impl std::future::Future<Output = Result<Option<DateTime<Utc>>>>,
) -> Result<Option<ClipboardPreviewState>> {
    let Some((request_id, item_updated_at)) = PREVIEW_VISIBILITY_GATE.resolve_show(lookup).await?
    else {
        return Ok(None);
    };
    validate_anchor(&anchor)?;

    if PREVIEW_SUPPRESSED.load(Ordering::SeqCst) || !is_clipboard_window_visible(app) {
        return Ok(None);
    }

    let _show = lifecycle::reserve_show(app, CLIPBOARD_PREVIEW_WINDOW_LABEL).await?;
    if !PREVIEW_VISIBILITY_GATE.is_latest(request_id) {
        return Ok(None);
    }
    let window = ensure_preview_window(app)?;
    let geometry_generation = PREVIEW_GEOMETRY_INVALIDATION_GENERATION.load(Ordering::SeqCst);
    let monitor = resolve_preview_monitor(app)?;
    let work_area = preview_overlay_bounds(&monitor);
    let scale_factor = monitor.scale_factor();
    let clipboard_window = clipboard_window_rect(app);
    let mut layout =
        build_preview_layout(&anchor, scale_factor, &work_area, clipboard_window.as_ref());
    let viewport = viewport::localize(
        &mut layout,
        &work_area,
        scale_factor,
        clipboard_window.as_ref(),
    );
    on_window_thread(app, move |app| {
        if PREVIEW_SUPPRESSED.load(Ordering::SeqCst) || !is_clipboard_window_visible(app) {
            return Ok(None);
        }
        PREVIEW_VISIBILITY_GATE.show(
            request_id,
            || {
                let window_was_visible = window.is_visible().unwrap_or(false);
                if !window_was_visible {
                    pointer::set_passthrough(&window, true)?;
                }

                Ok(window_was_visible)
            },
            || apply_preview_window_bounds(&window, &viewport, &work_area),
            |window_was_visible| {
                let session_id = preview_session_id_for_show();
                let state = ClipboardPreviewState {
                    request_id,
                    session_id,
                    item_id,
                    item_updated_at,
                    anchor,
                    scale_factor,
                    work_area: PreviewWorkArea {
                        x: work_area.position.x,
                        y: work_area.position.y,
                        width: work_area.size.width,
                        height: work_area.size.height,
                    },
                    layout,
                    clipboard_window,
                };

                commit_preview_state(Some(&window), Some(state.clone()), request_id)?;
                if !window_was_visible {
                    show_preview_window(app, &window)?;
                }
                PREVIEW_GEOMETRY_SYNCED_GENERATION.store(geometry_generation, Ordering::SeqCst);
                Ok(state)
            },
        )
    })
}

/// 只移动当前条目的预览锚点，不触碰窗口可见性或条目 payload 请求代次。
pub fn update_clipboard_preview_position(
    app: &AppHandle,
    item_id: String,
    request_id: u64,
    session_id: u64,
    anchor: PreviewAnchorRect,
) -> Result<bool> {
    validate_anchor(&anchor)?;

    if PREVIEW_SUPPRESSED.load(Ordering::SeqCst) || !is_clipboard_window_visible(app) {
        return Ok(false);
    }

    let Some(current_state) = get_clipboard_preview_state()? else {
        return Ok(false);
    };
    if current_state.item_id != item_id
        || current_state.request_id != request_id
        || current_state.session_id != session_id
    {
        return Ok(false);
    }
    let Some(window) = app.get_webview_window(CLIPBOARD_PREVIEW_WINDOW_LABEL) else {
        return Ok(false);
    };
    if !window.is_visible().unwrap_or(false) {
        return Ok(false);
    }

    let geometry_generation = PREVIEW_GEOMETRY_INVALIDATION_GENERATION.load(Ordering::SeqCst);
    let refresh_geometry =
        PREVIEW_GEOMETRY_SYNCED_GENERATION.load(Ordering::SeqCst) != geometry_generation;
    let (work_area, scale_factor, clipboard_window) = if refresh_geometry {
        let monitor = resolve_preview_monitor(app)?;
        let work_area = preview_overlay_bounds(&monitor);
        let scale_factor = monitor.scale_factor();
        let clipboard_window = clipboard_window_rect(app);

        (work_area, scale_factor, clipboard_window)
    } else {
        (
            physical_work_area(&current_state.work_area),
            current_state.scale_factor,
            current_state.clipboard_window.clone(),
        )
    };

    let mut layout =
        build_preview_layout(&anchor, scale_factor, &work_area, clipboard_window.as_ref());
    let viewport = viewport::localize(
        &mut layout,
        &work_area,
        scale_factor,
        clipboard_window.as_ref(),
    );
    let next_state = state_with_updated_position(
        &current_state,
        PreviewPositionUpdate {
            item_id,
            request_id,
            session_id,
            anchor,
            scale_factor,
            work_area: PreviewWorkArea {
                x: work_area.position.x,
                y: work_area.position.y,
                width: work_area.size.width,
                height: work_area.size.height,
            },
            clipboard_window,
            layout,
        },
    );
    let Some(next_state) = next_state else {
        return Ok(false);
    };

    if next_state == current_state {
        if refresh_geometry {
            PREVIEW_GEOMETRY_SYNCED_GENERATION.store(geometry_generation, Ordering::SeqCst);
        }
        return Ok(PREVIEW_VISIBILITY_GATE.is_active(request_id));
    }

    let applied = on_window_thread(app, move |_| {
        if !PREVIEW_VISIBILITY_GATE.is_active(request_id) {
            return Ok(false);
        }
        // 多次位置更新可能基于同一旧快照，按窗口线程最后提交的几何决定是否移动。
        let Some(committed) = get_clipboard_preview_state()? else {
            return Ok(false);
        };
        if !overlay_geometry_matches_state(&committed, &work_area, scale_factor)
            || committed.layout.viewport_size != next_state.layout.viewport_size
            || committed.layout.overlay_rect != next_state.layout.overlay_rect
        {
            apply_preview_window_bounds(&window, &viewport, &work_area)?;
        }
        commit_preview_state(Some(&window), Some(next_state), request_id)
    });
    if refresh_geometry && matches!(applied, Ok(true)) {
        PREVIEW_GEOMETRY_SYNCED_GENERATION.store(geometry_generation, Ordering::SeqCst);
    }
    applied
}

/// 隐藏预览窗口并清空当前预览状态。
pub fn close_clipboard_preview(app: &AppHandle) -> Result<()> {
    close_preview(app, false)
}

/// 立即隐藏预览窗口并清空状态；用于剪贴板窗口隐藏等不需要退出动画的路径。
pub fn close_clipboard_preview_now(app: &AppHandle) -> Result<()> {
    close_preview(app, true)
}

/// 关闭先取消在途查询，在窗口线程一次完成清空状态和隐藏或安排退出动画。
fn close_preview(app: &AppHandle, immediate: bool) -> Result<()> {
    let request_id = PREVIEW_VISIBILITY_GATE.begin_request();
    on_window_thread(app, move |app| {
        PREVIEW_VISIBILITY_GATE
            .close(request_id, || {
                let window = app.get_webview_window(CLIPBOARD_PREVIEW_WINDOW_LABEL);
                let cleared = commit_preview_state(window.as_ref(), None, request_id);
                finish_close(cleared, || {
                    if let Some(window) = window {
                        if immediate {
                            hide_preview_window(app, &window)?;
                        } else {
                            schedule_preview_window_hide(app.clone(), window, request_id);
                        }
                    }
                    Ok(())
                })
            })
            .unwrap_or(Ok(()))
    })
}

/// 广播失败时状态已清空，仍需隐藏原生窗口，并向调用方返回广播错误。
fn finish_close(cleared: Result<bool>, hide: impl FnOnce() -> Result<()>) -> Result<()> {
    if matches!(cleared, Ok(false)) {
        return Ok(());
    }
    hide()?;
    cleared.map(|_| ())
}

/// 剪贴板窗口开始隐藏时压制后续过期 show 请求，并立即收起预览窗口。
pub fn suppress_for_clipboard_hide(app: &AppHandle) {
    PREVIEW_SUPPRESSED.store(true, Ordering::SeqCst);
    if let Err(error) = close_clipboard_preview_now(app) {
        log::error!("suppress preview on clipboard hide failed: {error}");
    }
}

/// 剪贴板主窗口移动或缩放后，下一次位置更新需重新采集屏幕几何。
pub fn invalidate_clipboard_window_geometry() {
    PREVIEW_GEOMETRY_INVALIDATION_GENERATION.fetch_add(1, Ordering::SeqCst);
}

/// 剪贴板窗口重新显示后允许新的预览请求进入。
pub fn resume_after_clipboard_show() {
    PREVIEW_SUPPRESSED.store(false, Ordering::SeqCst);
}

/// 只准备隐藏的 WebView，不读取条目。拒绝隐藏后或模式切换前迟到的请求。
pub fn prewarm_clipboard_preview(app: &AppHandle, hover: bool) -> Result<()> {
    if PREVIEW_SUPPRESSED.load(Ordering::SeqCst)
        || app
            .get_webview_window(CLIPBOARD_PREVIEW_WINDOW_LABEL)
            .is_some()
        || !is_clipboard_window_visible(app)
    {
        return Ok(());
    }
    let clipboard = app
        .state::<crate::settings::SettingsStore>()
        .snapshot()
        .clipboard;
    if !should_prewarm(
        hover,
        clipboard.window.lightweight_mode,
        clipboard.preview.hover_enabled,
        clipboard.preview.space_enabled,
    ) {
        return Ok(());
    }
    build_clipboard_preview_window_inner(app, PreviewWindowCreation::Prewarm)
}

fn should_prewarm(
    hover: bool,
    lightweight: bool,
    hover_enabled: bool,
    space_enabled: bool,
) -> bool {
    hover == lightweight && (hover_enabled || (!hover && space_enabled))
}

/// 返回预览窗口最近一次收到的状态，供预览页首屏补拉。
pub fn get_clipboard_preview_state() -> Result<Option<ClipboardPreviewState>> {
    let guard = PREVIEW_STATE.lock().unwrap_or_else(|poisoned| {
        log::error!("preview state mutex poisoned on get, recovering");
        poisoned.into_inner()
    });

    Ok(guard.clone())
}

/// 创建或重建预览窗口；预热和首次 show 共用 builder，所有选项与原窗口配置保持一致。
///
/// 建窗后保持 `visible: false`：定位与显示由预览 show 流程统一处理。
pub fn build_clipboard_preview_window(app: &AppHandle) -> Result<()> {
    build_clipboard_preview_window_inner(app, PreviewWindowCreation::OnDemand)
}

fn build_clipboard_preview_window_inner(
    app: &AppHandle,
    creation: PreviewWindowCreation,
) -> Result<()> {
    let _guard = PREVIEW_BUILD_LOCK.lock().unwrap_or_else(|poisoned| {
        log::error!("preview build mutex poisoned, recovering");
        poisoned.into_inner()
    });

    if app
        .get_webview_window(CLIPBOARD_PREVIEW_WINDOW_LABEL)
        .is_some()
    {
        return Ok(());
    }

    WebviewWindowBuilder::new(
        app,
        CLIPBOARD_PREVIEW_WINDOW_LABEL,
        WebviewUrl::App("index.html/#/preview".into()),
    )
    .title("RecoPaste Preview")
    .inner_size(1.0, 1.0)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .always_on_top(true)
    .decorations(false)
    .shadow(false)
    .transparent(true)
    .skip_taskbar(true)
    .focused(false)
    .focusable(false)
    .disable_drag_drop_handler()
    .visible(false)
    .build()
    .map_err(|err| anyhow::anyhow!("build clipboard preview window: {err}"))?;

    lifecycle::on_hidden(
        app,
        CLIPBOARD_PREVIEW_WINDOW_LABEL,
        creation.hidden_reason(),
    );

    Ok(())
}

/// 所有提交均在窗口线程串行广播；状态锁只保护状态和鼠标命中区域的同步。
fn commit_preview_state(
    window: Option<&WebviewWindow>,
    state: Option<ClipboardPreviewState>,
    expected_request_id: u64,
) -> Result<bool> {
    let mut guard = PREVIEW_STATE.lock().unwrap_or_else(|poisoned| {
        log::error!("preview state mutex poisoned on commit, recovering");
        poisoned.into_inner()
    });

    if !PREVIEW_VISIBILITY_GATE.is_active(expected_request_id) {
        return Ok(false);
    }

    *guard = state.clone();
    if let Some(window) = window {
        pointer::sync_layout(window.app_handle(), state.as_ref(), None);
        drop(guard);
        window
            .emit(PREVIEW_UPDATED_EVENT, &state)
            .map_err(|error| anyhow::anyhow!(error))?;
    }

    Ok(true)
}

/// 只有仍指向同一请求和条目的位置结果才可提交，位置变化不推进内容请求代次。
fn state_with_updated_position(
    current: &ClipboardPreviewState,
    update: PreviewPositionUpdate,
) -> Option<ClipboardPreviewState> {
    if current.item_id != update.item_id
        || current.request_id != update.request_id
        || current.session_id != update.session_id
    {
        return None;
    }

    Some(ClipboardPreviewState {
        request_id: current.request_id,
        session_id: current.session_id,
        item_id: current.item_id.clone(),
        item_updated_at: current.item_updated_at,
        anchor: update.anchor,
        scale_factor: update.scale_factor,
        work_area: update.work_area,
        clipboard_window: update.clipboard_window,
        layout: update.layout,
    })
}

fn overlay_geometry_matches_state(
    state: &ClipboardPreviewState,
    work_area: &PhysicalRect<i32, u32>,
    scale_factor: f64,
) -> bool {
    state.work_area.x == work_area.position.x
        && state.work_area.y == work_area.position.y
        && state.work_area.width == work_area.size.width
        && state.work_area.height == work_area.size.height
        && state.scale_factor == scale_factor
}

fn physical_work_area(work_area: &PreviewWorkArea) -> PhysicalRect<i32, u32> {
    PhysicalRect {
        position: PhysicalPosition::new(work_area.x, work_area.y),
        size: PhysicalSize::new(work_area.width, work_area.height),
    }
}

/// 判断剪贴板窗口是否仍处于可见状态，防止过期 hover 请求在剪贴板窗口隐藏后唤起预览。
fn is_clipboard_window_visible(app: &AppHandle) -> bool {
    app.get_webview_window(CLIPBOARD_WINDOW_LABEL)
        .and_then(|window| window.is_visible().ok())
        .unwrap_or(false)
}

/// 延迟隐藏真实窗口，为前端退出动画留出一小段可见时间。
fn schedule_preview_window_hide(app: AppHandle, window: WebviewWindow, request_id: u64) {
    let Some(supervisor) = app.try_state::<crate::core::supervisor::AppSupervisor>() else {
        return;
    };
    let supervisor = supervisor.inner().clone();
    let mut shutdown = supervisor.subscribe();

    supervisor.spawn("preview-hide-timer", async move {
        if crate::core::supervisor::race_cancelled(
            &mut shutdown,
            tokio::time::sleep(std::time::Duration::from_millis(PREVIEW_HIDE_DELAY_MS)),
        )
        .await
        .is_none()
        {
            return;
        }

        if shutdown.is_shutdown_requested() {
            return;
        }
        if let Err(error) = on_window_thread(&app, move |app| {
            PREVIEW_VISIBILITY_GATE
                .hide_if_active(request_id, || hide_preview_window(app, &window))
                .unwrap_or(Ok(()))
        }) {
            log::error!("hide preview window after exit animation failed: {error}");
        }
    });
}

/// 返回本次 show 所属的可见会话 id；隐藏后再次 show 会开启新会话。
fn preview_session_id_for_show() -> u64 {
    let guard = PREVIEW_STATE.lock().unwrap_or_else(|poisoned| {
        log::error!("preview state mutex poisoned on session, recovering");
        poisoned.into_inner()
    });

    if guard.is_some() {
        return PREVIEW_SESSION_ID.load(Ordering::SeqCst);
    }

    PREVIEW_SESSION_ID.fetch_add(1, Ordering::SeqCst) + 1
}

fn validate_anchor(anchor: &PreviewAnchorRect) -> Result<()> {
    let values = [anchor.left, anchor.top, anchor.width, anchor.height];
    if !values.iter().all(|value| value.is_finite()) || anchor.width <= 0.0 || anchor.height <= 0.0
    {
        return Err(anyhow::anyhow!("preview anchor is invalid").into());
    }
    if let Some(pointer_y) = anchor.pointer_y {
        if !pointer_y.is_finite() {
            return Err(anyhow::anyhow!("preview pointer is invalid").into());
        }
    }

    Ok(())
}

/// 取预览窗口；已被空闲销毁（或尚未创建）时按需重建。
fn ensure_preview_window(app: &AppHandle) -> Result<WebviewWindow> {
    // 预热建窗注册句柄后还要登记隐藏状态，等同一把建窗锁释放后才能开始显示。
    build_clipboard_preview_window(app)?;
    get_window(app, CLIPBOARD_PREVIEW_WINDOW_LABEL)
}

/// 平台 show 收口点；成功后推进生命周期到 `Visible`，使未触发的空闲销毁计时器过期。
fn show_preview_window(app: &AppHandle, window: &WebviewWindow) -> Result<()> {
    set_preview_visibility(window, true)?;

    lifecycle::on_shown(app, CLIPBOARD_PREVIEW_WINDOW_LABEL);

    Ok(())
}

/// 平台 hide 收口点；成功后推进生命周期到 `HiddenWarm`，启动空闲销毁计时。
/// 对已隐藏窗口的重复 hide（如剪贴板窗口隐藏时的压制路径）也会走到这里，
/// 由生命周期管理器对重复进入 `HiddenWarm` 去重计时。
fn hide_preview_window(app: &AppHandle, window: &WebviewWindow) -> Result<()> {
    set_preview_visibility(window, false)?;

    lifecycle::on_hidden(app, CLIPBOARD_PREVIEW_WINDOW_LABEL, "preview-hide");

    Ok(())
}

/// 直接以 NOACTIVATE 显示并置顶。tao 对已创建窗口调用 ShowWindow(SW_SHOW) 会打断搜索编辑。
fn set_preview_visibility(window: &WebviewWindow, visible: bool) -> Result<()> {
    let raw_hwnd = window.hwnd().map_err(|e| anyhow::anyhow!(e))?;
    let hwnd = HWND(raw_hwnd.0);
    let visibility = if visible {
        SWP_SHOWWINDOW
    } else {
        SWP_HIDEWINDOW
    };

    unsafe {
        SetWindowPos(
            hwnd,
            Some(HWND_TOPMOST),
            0,
            0,
            0,
            0,
            SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | visibility,
        )
        .map_err(|e| anyhow::anyhow!(e))?;
    }

    Ok(())
}

fn resolve_preview_monitor(app: &AppHandle) -> Result<tauri::Monitor> {
    let clipboard_window = get_window(app, CLIPBOARD_WINDOW_LABEL)?;
    if let Some(monitor) = clipboard_window
        .current_monitor()
        .map_err(|e| anyhow::anyhow!(e))?
    {
        return Ok(monitor);
    }

    clipboard_window
        .primary_monitor()
        .map_err(|e| anyhow::anyhow!(e))?
        .ok_or_else(|| anyhow::anyhow!("primary monitor not found").into())
}

/// 用完整显示器区域作为预览 overlay 边界。
fn preview_overlay_bounds(monitor: &tauri::Monitor) -> PhysicalRect<i32, u32> {
    PhysicalRect {
        position: *monitor.position(),
        size: *monitor.size(),
    }
}

/// 在窗口线程一次性移动和缩放，避免中间帧使用旧尺寸，并保持搜索焦点。
fn apply_preview_window_bounds(
    window: &WebviewWindow,
    viewport: &PhysicalRect<i32, u32>,
    monitor: &PhysicalRect<i32, u32>,
) -> Result<()> {
    let position = viewport.position;
    let size = if viewport.size == monitor.size {
        preview_window_size(monitor)
    } else {
        viewport.size
    };
    if window.inner_position().ok() == Some(position) && window.inner_size().ok() == Some(size) {
        return Ok(());
    }
    let hwnd = window.hwnd().map_err(|e| anyhow::anyhow!(e))?;
    unsafe {
        SetWindowPos(
            HWND(hwnd.0),
            Some(HWND_TOPMOST),
            position.x,
            position.y,
            size.width as i32,
            size.height as i32,
            SWP_NOACTIVATE,
        )
        .map_err(|e| anyhow::anyhow!(e))?;
    }
    Ok(())
}

/// 返回实际预览窗口尺寸；Windows 避免精确全屏触发系统勿扰模式。
fn preview_window_size(work_area: &PhysicalRect<i32, u32>) -> PhysicalSize<u32> {
    PhysicalSize::new(
        work_area.size.width.saturating_sub(1),
        work_area.size.height,
    )
}

fn build_preview_layout(
    anchor: &PreviewAnchorRect,
    scale_factor: f64,
    work_area: &PhysicalRect<i32, u32>,
    clipboard_window: Option<&PreviewClipboardWindowRect>,
) -> PreviewLayout {
    let overlay_rect = PreviewRect {
        left: 0.0,
        top: 0.0,
        width: work_area.size.width as f64 / scale_factor,
        height: work_area.size.height as f64 / scale_factor,
    };
    let source_rect = resolve_source_rect(
        anchor,
        scale_factor,
        work_area,
        clipboard_window,
        overlay_rect,
    );
    let max_height = clipboard_window
        .filter(|window| window.height > 0)
        .map(|window| f64::from(window.height) / scale_factor)
        .unwrap_or(DEFAULT_CLIPBOARD_HEIGHT);
    let (panel_rect, placement) = resolve_panel_rect(source_rect, overlay_rect, max_height);

    PreviewLayout {
        viewport_size: work_area.size,
        overlay_rect,
        source_rect,
        panel_rect,
        placement,
    }
}

fn resolve_source_rect(
    anchor: &PreviewAnchorRect,
    scale_factor: f64,
    work_area: &PhysicalRect<i32, u32>,
    clipboard_window: Option<&PreviewClipboardWindowRect>,
    overlay_rect: PreviewRect,
) -> PreviewRect {
    let source = if let Some(clipboard_window) = clipboard_window {
        let main_rect = PreviewRect {
            left: (clipboard_window.x - work_area.position.x) as f64 / scale_factor,
            top: (clipboard_window.y - work_area.position.y) as f64 / scale_factor,
            width: clipboard_window.width as f64 / scale_factor,
            height: clipboard_window.height as f64 / scale_factor,
        };
        let source = PreviewRect {
            left: main_rect.left + anchor.left,
            top: main_rect.top + anchor.top,
            width: anchor.width,
            height: anchor.height,
        };

        let pointer_y = anchor.pointer_y.map(|y| main_rect.top + y);

        resolve_pointer_anchor_rect(source, pointer_y)
    } else {
        let source = PreviewRect {
            left: anchor.left,
            top: anchor.top,
            width: anchor.width,
            height: anchor.height,
        };

        resolve_pointer_anchor_rect(source, anchor.pointer_y)
    };

    intersect_rect(source, overlay_rect).unwrap_or_else(|| clamp_rect(source, overlay_rect))
}

fn resolve_pointer_anchor_rect(source: PreviewRect, pointer_y: Option<f64>) -> PreviewRect {
    let Some(pointer_y) = pointer_y else {
        return source;
    };
    let center_y = pointer_y.clamp(source.top, source.bottom());
    let top = center_y - PREVIEW_POINTER_ANCHOR_SIZE / 2.0;

    PreviewRect {
        left: source.left,
        top,
        width: source.width,
        height: PREVIEW_POINTER_ANCHOR_SIZE,
    }
}

/// 在工作区边距内选择面板位置。高缩放或狭窄工作区下，前端测量与原生鼠标命中使用同一份可用尺寸。
fn resolve_panel_rect(
    source_rect: PreviewRect,
    overlay_rect: PreviewRect,
    max_height: f64,
) -> (PreviewRect, PreviewPlacement) {
    let bounds = inset_rect(overlay_rect, PREVIEW_PANEL_MARGIN);
    let width = PREVIEW_PANEL_WIDTH.min(bounds.width);
    let height = max_height.min(bounds.height);
    let candidates = [
        (
            PreviewPlacement::Right,
            source_rect.right() + PREVIEW_PANEL_GAP + width <= bounds.right(),
        ),
        (
            PreviewPlacement::Left,
            source_rect.left - PREVIEW_PANEL_GAP - width >= bounds.left,
        ),
        (
            PreviewPlacement::Bottom,
            source_rect.bottom() + PREVIEW_PANEL_GAP + height <= bounds.bottom(),
        ),
        (
            PreviewPlacement::Top,
            source_rect.top - PREVIEW_PANEL_GAP - height >= bounds.top,
        ),
    ];

    let placement = candidates
        .iter()
        .find_map(|(placement, fits)| fits.then_some(*placement))
        .unwrap_or(PreviewPlacement::Right);
    let raw = raw_panel_rect(source_rect, placement, (width, height));

    (clamp_rect(raw, bounds), placement)
}

fn raw_panel_rect(
    source_rect: PreviewRect,
    placement: PreviewPlacement,
    (width, height): (f64, f64),
) -> PreviewRect {
    let centered_top = source_rect.center_y() - height / 2.0;
    let centered_left = source_rect.center_x() - width / 2.0;

    match placement {
        PreviewPlacement::Right => PreviewRect {
            left: source_rect.right() + PREVIEW_PANEL_GAP,
            top: centered_top,
            width,
            height,
        },
        PreviewPlacement::Left => PreviewRect {
            left: source_rect.left - PREVIEW_PANEL_GAP - width,
            top: centered_top,
            width,
            height,
        },
        PreviewPlacement::Bottom => PreviewRect {
            left: centered_left,
            top: source_rect.bottom() + PREVIEW_PANEL_GAP,
            width,
            height,
        },
        PreviewPlacement::Top => PreviewRect {
            left: centered_left,
            top: source_rect.top - PREVIEW_PANEL_GAP - height,
            width,
            height,
        },
    }
}

fn clamp_rect(rect: PreviewRect, bounds: PreviewRect) -> PreviewRect {
    let max_left = (bounds.right() - rect.width).max(bounds.left);
    let max_top = (bounds.bottom() - rect.height).max(bounds.top);

    PreviewRect {
        left: rect.left.clamp(bounds.left, max_left),
        top: rect.top.clamp(bounds.top, max_top),
        width: rect.width,
        height: rect.height,
    }
}

fn intersect_rect(a: PreviewRect, b: PreviewRect) -> Option<PreviewRect> {
    let left = a.left.max(b.left);
    let top = a.top.max(b.top);
    let right = a.right().min(b.right());
    let bottom = a.bottom().min(b.bottom());

    if right <= left || bottom <= top {
        return None;
    }

    Some(PreviewRect {
        left,
        top,
        width: right - left,
        height: bottom - top,
    })
}

fn inset_rect(rect: PreviewRect, amount: f64) -> PreviewRect {
    PreviewRect {
        left: rect.left + amount,
        top: rect.top + amount,
        width: (rect.width - amount * 2.0).max(1.0),
        height: (rect.height - amount * 2.0).max(1.0),
    }
}

/// 返回剪贴板窗口内容区的屏幕几何，用于映射 WebView DOM rect 到预览 overlay 坐标。
fn clipboard_window_rect(app: &AppHandle) -> Option<PreviewClipboardWindowRect> {
    let window = app.get_webview_window(CLIPBOARD_WINDOW_LABEL)?;
    let pos = window.inner_position().ok()?;
    let size = window.inner_size().ok()?;

    Some(PreviewClipboardWindowRect {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
    })
}

impl PreviewRect {
    fn right(self) -> f64 {
        self.left + self.width
    }

    fn bottom(self) -> f64 {
        self.top + self.height
    }

    fn center_x(self) -> f64 {
        self.left + self.width / 2.0
    }

    fn center_y(self) -> f64 {
        self.top + self.height / 2.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn close_before_delayed_show_prevents_preview_visibility() {
        let gate = PreviewVisibilityGate::new();
        let mut visible = false;
        let completed = gate
            .resolve_show(async {
                gate.close(gate.begin_request(), || visible = false);
                Ok(Some(()))
            })
            .await
            .unwrap();
        if let Some((request_id, ())) = completed {
            gate.show(
                request_id,
                || Ok(false),
                || Ok(()),
                |_| {
                    visible = true;
                    Ok(())
                },
            )
            .unwrap();
        }
        assert!(!visible, "the preview reopened after close during lookup");
    }

    #[tokio::test]
    async fn new_show_survives_older_show_and_delayed_hide() {
        let gate = PreviewVisibilityGate::new();
        let close = gate.begin_request();
        let mut visible = Some("previous");
        gate.close(close, || visible = None);
        let (old, _) = gate
            .resolve_show(async { Ok(Some(())) })
            .await
            .unwrap()
            .unwrap();
        let (new, _) = gate
            .resolve_show(async { Ok(Some(())) })
            .await
            .unwrap()
            .unwrap();

        gate.show(
            new,
            || Ok(false),
            || Ok(()),
            |_| {
                visible = Some("new");
                Ok(())
            },
        )
        .unwrap();
        gate.show(
            old,
            || Ok(false),
            || Ok(()),
            |_| {
                visible = Some("old");
                Ok(())
            },
        )
        .unwrap();
        gate.hide_if_active(close, || visible = None);

        assert_eq!(visible, Some("new"));
    }

    #[tokio::test]
    async fn unsuccessful_lookup_preserves_delayed_hide() {
        let gate = PreviewVisibilityGate::new();
        let mut visible = true;
        let close = gate.begin_request();
        gate.close(close, || ());

        assert!(gate
            .resolve_show(async { Ok(None::<()>) })
            .await
            .unwrap()
            .is_none());
        assert!(gate
            .resolve_show::<()>(async { Err(anyhow::anyhow!("lookup failed").into()) })
            .await
            .is_err());
        gate.hide_if_active(close, || visible = false);

        assert!(!visible);
    }

    #[test]
    fn superseded_show_cannot_move_visible_preview() {
        let gate = PreviewVisibilityGate::new();
        let mut moved = false;
        let result = gate
            .show(
                gate.begin_request(),
                || {
                    gate.begin_request();
                    Ok(true)
                },
                || {
                    moved = true;
                    Ok(())
                },
                |_| Ok(()),
            )
            .unwrap();
        assert!(result.is_none());
        assert!(!moved);
    }

    #[test]
    fn failed_window_preparation_preserves_delayed_hide() {
        let gate = PreviewVisibilityGate::new();
        let close = gate.begin_request();
        gate.close(close, || ());
        let mut visible = true;
        let failed = gate.show(
            gate.begin_request(),
            || Ok(true),
            || Err(anyhow::anyhow!("resize failed").into()),
            |_| {
                visible = true;
                Ok(())
            },
        );
        assert!(failed.is_err());
        gate.hide_if_active(close, || visible = false);
        assert!(!visible);
    }

    #[test]
    fn failed_close_notification_still_hides_window() {
        let mut visible = true;
        let failed = finish_close(Err(anyhow::anyhow!("emit failed").into()), || {
            visible = false;
            Ok(())
        });
        assert!(failed.is_err());
        assert!(!visible);
    }

    fn sample_preview_state() -> ClipboardPreviewState {
        ClipboardPreviewState {
            request_id: 7,
            session_id: 3,
            item_id: "item-a".to_owned(),
            item_updated_at: DateTime::from_timestamp(1_765_929_600, 0).unwrap(),
            anchor: PreviewAnchorRect {
                left: 20.0,
                top: 30.0,
                width: 100.0,
                height: 40.0,
                pointer_y: None,
            },
            scale_factor: 1.0,
            work_area: PreviewWorkArea {
                x: 0,
                y: 0,
                width: 1200,
                height: 800,
            },
            clipboard_window: None,
            layout: PreviewLayout {
                viewport_size: PhysicalSize::new(1200, 800),
                overlay_rect: PreviewRect {
                    left: 0.0,
                    top: 0.0,
                    width: 1200.0,
                    height: 800.0,
                },
                source_rect: PreviewRect {
                    left: 20.0,
                    top: 30.0,
                    width: 100.0,
                    height: 40.0,
                },
                panel_rect: PreviewRect {
                    left: 160.0,
                    top: 30.0,
                    width: 480.0,
                    height: 480.0,
                },
                placement: PreviewPlacement::Right,
            },
        }
    }

    #[test]
    fn viewport_is_stable_across_cards_and_preserves_screen_hit_testing() {
        for scale in [1.0, 1.25, 1.5, 2.25] {
            let area = PhysicalRect {
                position: PhysicalPosition::new(-3840, -120),
                size: PhysicalSize::new(3840, 2160),
            };
            for left in [200, 2700] {
                let main = PreviewClipboardWindowRect {
                    x: -3840 + left,
                    y: 216,
                    width: (360.0 * scale) as u32,
                    height: (600.0 * scale) as u32,
                };
                let mut previous = None;
                for y in [8., 252., 576.] {
                    let anchor = PreviewAnchorRect {
                        left: 12.,
                        top: y,
                        width: 336.,
                        height: 22.,
                        pointer_y: Some(y + 10.),
                    };
                    let mut layout = build_preview_layout(&anchor, scale, &area, Some(&main));
                    let original = layout;
                    let view = viewport::localize(&mut layout, &area, scale, Some(&main));
                    assert!(view.size.width < area.size.width);
                    // 通常的左右布局最多覆盖半张卡片、间距、面板与绘制边距。
                    assert!(f64::from(view.size.width) <= 770.0 * scale + 2.0);
                    let local_width = f64::from(view.size.width) / scale;
                    let center = layout.source_rect.center_x();
                    assert!(
                        center >= 8.0 - 1e-6 && center + 8.0 <= local_width + 1e-6,
                        "scale={scale}, center={center}, width={local_width}"
                    );
                    match layout.placement {
                        PreviewPlacement::Left => assert!(layout.source_rect.left >= 0.0),
                        PreviewPlacement::Right => {
                            assert!(layout.source_rect.right() <= local_width)
                        }
                        _ => panic!("expected lateral placement"),
                    }
                    if let Some(last) = previous {
                        assert_eq!(last, (view.position, view.size));
                    }
                    previous = Some((view.position, view.size));
                    let mut state = sample_preview_state();
                    state.scale_factor = scale;
                    state.work_area.x = area.position.x;
                    state.work_area.y = area.position.y;
                    state.layout = layout;
                    for height in [96., 252., 600.] {
                        let rect = clamp_rect(
                            raw_panel_rect(
                                original.source_rect,
                                original.placement,
                                (480., height),
                            ),
                            inset_rect(original.overlay_rect, PREVIEW_PANEL_MARGIN),
                        );
                        let x = area.position.x as f64 + rect.left * scale;
                        let top = area.position.y as f64 + rect.top * scale;
                        assert!(
                            x >= view.position.x as f64 - 0.01
                                && top >= view.position.y as f64 - 0.01
                        );
                        assert!(
                            x + 480. * scale
                                <= view.position.x as f64 + view.size.width as f64 + 0.01
                        );
                        assert!(
                            top + height * scale
                                <= view.position.y as f64 + view.size.height as f64 + 0.01
                        );
                        let mut pointer = pointer::PanelPointer::default();
                        pointer.update(Some(&state), Some(height));
                        assert!(pointer.contains(x as i32 + 2, top as i32 + 2));
                        assert!(!pointer.contains(x as i32 - 2, top as i32 + 2));
                    }
                }
            }
        }
    }

    #[test]
    fn vertical_placements_preserve_panel_and_connector_under_fractional_dpi() {
        let area = PhysicalRect {
            position: PhysicalPosition::new(-1500, -2700),
            size: PhysicalSize::new(1500, 2700),
        };
        for (y, placement) in [
            (120, PreviewPlacement::Bottom),
            (1750, PreviewPlacement::Top),
        ] {
            let main = PreviewClipboardWindowRect {
                x: -990,
                y: -2700 + y,
                width: 450,
                height: 750,
            };
            let anchor = PreviewAnchorRect {
                left: 10.,
                top: 200.,
                width: 340.,
                height: 64.,
                pointer_y: None,
            };
            let scale = 1.25;
            let mut layout = build_preview_layout(&anchor, scale, &area, Some(&main));
            let original = layout;
            assert_eq!(layout.placement, placement);
            let view = viewport::localize(&mut layout, &area, scale, Some(&main));
            assert!(view.size.height < area.size.height);
            for (before, after) in [
                (original.panel_rect, layout.panel_rect),
                (original.source_rect, layout.source_rect),
            ] {
                assert!(
                    (before.left * scale + area.position.x as f64
                        - after.left * scale
                        - view.position.x as f64)
                        .abs()
                        < 1e-6
                );
                assert!(
                    (before.top * scale + area.position.y as f64
                        - after.top * scale
                        - view.position.y as f64)
                        .abs()
                        < 1e-6
                );
                assert!(after.left >= 0.0 && after.top >= 0.0);
                assert!(
                    after.right() * scale <= view.size.width as f64
                        && after.bottom() * scale <= view.size.height as f64
                );
            }
        }
    }

    #[test]
    fn invalid_main_geometry_falls_back_to_monitor_without_coordinate_shift() {
        let mut layout = sample_preview_state().layout;
        let original = layout;
        let area = PhysicalRect {
            position: PhysicalPosition::new(-1200, 0),
            size: PhysicalSize::new(1200, 800),
        };
        for main in [
            None,
            Some(PreviewClipboardWindowRect {
                x: 200,
                y: 20,
                width: 360,
                height: 600,
            }),
            Some(PreviewClipboardWindowRect {
                x: -400,
                y: 10,
                width: 300,
                height: 600,
            }),
        ] {
            let view = viewport::localize(&mut layout, &area, 1.0, main.as_ref());
            assert_eq!(layout, original);
            assert_eq!(view.size, area.size);
            assert_eq!(view.position, area.position);
        }
    }

    #[test]
    fn preview_hit_area_uses_measured_height_monitor_origin_and_dpi() {
        let mut state = sample_preview_state();
        state.layout.source_rect.top = 300.0;
        state.scale_factor = 1.5;
        state.work_area.x = -1800;
        state.work_area.y = -120;
        let mut pointer = pointer::PanelPointer::default();
        pointer.update(Some(&state), Some(100.0));
        // 逻辑范围 x=[160,640), y=[270,370)，左上角是物理坐标 (-1560,285)。
        assert!(pointer.contains(-1560, 285));
        assert!(pointer.contains(-841, 434));
        assert!(!pointer.contains(-840, 434));
        assert!(!pointer.contains(-841, 435));
        assert!(!pointer.contains(-1561, 285));
        assert!(!pointer.contains(-1560, 284));
        state.layout.source_rect.top += 100.0;
        pointer.update(Some(&state), None);
        assert!(!pointer.contains(-1560, 285));
        assert!(pointer.contains(-1560, 435));
        state.request_id += 1;
        pointer.update(Some(&state), None);
        assert!(pointer.contains(-1560, 435));
        pointer.update(Some(&state), Some(100.0));
        pointer.update(None, None);
        assert!(!pointer.contains(-1560, 435));
    }

    #[test]
    fn preview_hit_area_resets_stale_height_for_new_item() {
        let mut state = sample_preview_state();
        state.layout.panel_rect.height = 1_000.0;
        let mut pointer = pointer::PanelPointer::default();
        pointer.update(Some(&state), Some(900.0));
        assert!(pointer.contains(200, 800));

        state.request_id += 1;
        pointer.update(Some(&state), None);
        assert!(!pointer.contains(200, 800));
        assert!(pointer.contains(200, 100));
    }

    fn position_update_for(
        item_id: &str,
        request_id: u64,
        session_id: u64,
    ) -> PreviewPositionUpdate {
        PreviewPositionUpdate {
            item_id: item_id.to_owned(),
            request_id,
            session_id,
            anchor: PreviewAnchorRect {
                left: 24.0,
                top: 34.0,
                width: 100.0,
                height: 40.0,
                pointer_y: Some(38.0),
            },
            scale_factor: 1.0,
            work_area: PreviewWorkArea {
                x: 0,
                y: 0,
                width: 1200,
                height: 800,
            },
            clipboard_window: None,
            layout: sample_preview_state().layout,
        }
    }

    fn overlay() -> PreviewRect {
        PreviewRect {
            left: 0.0,
            top: 0.0,
            width: 1200.0,
            height: 800.0,
        }
    }

    #[test]
    fn position_update_preserves_content_request_identity() {
        let current = sample_preview_state();
        let update = position_update_for("item-a", current.request_id, current.session_id);
        let next = state_with_updated_position(&current, update).unwrap();

        assert_eq!(next.request_id, current.request_id);
        assert_eq!(next.session_id, current.session_id);
        assert_eq!(next.item_id, current.item_id);
        assert_eq!(next.anchor.pointer_y, Some(38.0));
    }

    #[test]
    fn preview_state_version_serializes_like_payload_version() {
        let state = sample_preview_state();
        let payload = crate::clipboard::query::ClipboardPreviewPayload {
            id: state.item_id.clone(),
            kind: crate::db::models::ClipboardKind::Text,
            sub_kind: None,
            updated_at: state.item_updated_at,
            text: None,
            text_state: None,
            text_char_count: None,
            image_path: None,
            preview_image_file: None,
            image_width: None,
            image_height: None,
            size: None,
            is_sensitive: false,
            image_exists: false,
            files: Vec::new(),
            total_files: 0,
        };

        assert_eq!(
            serde_json::to_string(&state.item_updated_at).unwrap(),
            serde_json::to_string(&payload.updated_at).unwrap(),
        );
    }

    #[test]
    fn prewarm_follows_mode_and_enabled_triggers() {
        assert!(should_prewarm(true, true, true, false));
        assert!(!should_prewarm(false, true, true, true));
        assert!(!should_prewarm(true, true, false, true));
        assert!(!should_prewarm(true, false, true, true));
        assert!(should_prewarm(false, false, false, true));
        assert!(should_prewarm(false, false, true, false));
        assert!(!should_prewarm(false, false, false, false));
    }

    #[test]
    fn on_demand_and_prewarm_creation_have_distinct_lifecycle_reasons() {
        assert_eq!(
            PreviewWindowCreation::OnDemand.hidden_reason(),
            "preview-create"
        );
        assert_eq!(PreviewWindowCreation::Prewarm.hidden_reason(), "prewarm");
    }

    #[test]
    fn position_update_rejects_anchor_from_previous_item() {
        let current = sample_preview_state();
        let update = position_update_for("item-b", current.request_id, current.session_id);
        let next = state_with_updated_position(&current, update);

        assert!(next.is_none());
    }

    #[test]
    fn position_update_rejects_stale_request_or_session() {
        let current = sample_preview_state();
        for (request_id, session_id) in [
            (current.request_id - 1, current.session_id),
            (current.request_id, current.session_id + 1),
        ] {
            let update = position_update_for(&current.item_id, request_id, session_id);
            let next = state_with_updated_position(&current, update);

            assert!(next.is_none());
        }
    }

    #[test]
    fn unchanged_anchor_still_updates_changed_overlay_geometry() {
        let current = sample_preview_state();
        let mut update =
            position_update_for(&current.item_id, current.request_id, current.session_id);
        update.anchor = current.anchor.clone();
        update.scale_factor = 1.5;
        update.work_area = PreviewWorkArea {
            x: 1920,
            y: 0,
            width: 2560,
            height: 1440,
        };
        update.layout.overlay_rect = PreviewRect {
            left: 0.0,
            top: 0.0,
            width: 2560.0 / 1.5,
            height: 1440.0 / 1.5,
        };

        let next = state_with_updated_position(&current, update).unwrap();

        assert_eq!(next.anchor, current.anchor);
        assert_ne!(next.work_area, current.work_area);
        assert_ne!(next.scale_factor, current.scale_factor);
    }

    #[test]
    fn overlay_geometry_comparison_detects_screen_and_scale_changes() {
        let current = sample_preview_state();
        let original_area = PhysicalRect {
            position: PhysicalPosition::new(0, 0),
            size: PhysicalSize::new(1200, 800),
        };
        let other_screen = PhysicalRect {
            position: PhysicalPosition::new(1920, 0),
            size: PhysicalSize::new(1200, 800),
        };

        assert!(overlay_geometry_matches_state(
            &current,
            &original_area,
            1.0
        ));
        assert!(!overlay_geometry_matches_state(
            &current,
            &other_screen,
            1.0
        ));
        assert!(!overlay_geometry_matches_state(
            &current,
            &original_area,
            1.25
        ));
    }

    #[test]
    fn places_panel_on_right_when_space_exists() {
        let source = PreviewRect {
            left: 240.0,
            top: 200.0,
            width: 120.0,
            height: 40.0,
        };
        let (panel, placement) = resolve_panel_rect(source, overlay(), DEFAULT_CLIPBOARD_HEIGHT);

        assert!(matches!(placement, PreviewPlacement::Right));
        assert!(panel.left > source.right());
    }

    #[test]
    fn places_panel_on_left_when_right_side_is_tight() {
        let source = PreviewRect {
            left: 980.0,
            top: 200.0,
            width: 120.0,
            height: 40.0,
        };
        let (panel, placement) = resolve_panel_rect(source, overlay(), DEFAULT_CLIPBOARD_HEIGHT);

        assert!(matches!(placement, PreviewPlacement::Left));
        assert!(panel.right() < source.left);
    }

    #[test]
    fn narrow_preview_keeps_the_panel_and_pointer_bounds_inside_the_work_area() {
        let mut state = sample_preview_state();
        state.layout.overlay_rect = PreviewRect {
            left: 0.0,
            top: 0.0,
            width: 344.0,
            height: 424.0,
        };
        let (panel, placement) = resolve_panel_rect(
            state.layout.source_rect,
            state.layout.overlay_rect,
            DEFAULT_CLIPBOARD_HEIGHT,
        );
        assert_eq!((panel.width, panel.height), (280.0, 360.0));
        assert_eq!((panel.left, panel.top), (32.0, 32.0));

        state.layout.panel_rect = panel;
        state.layout.placement = placement;
        state.scale_factor = 1.0;
        state.work_area.x = 0;
        state.work_area.y = 0;
        let mut pointer = pointer::PanelPointer::default();
        pointer.update(Some(&state), Some(360.0));
        assert!(pointer.contains(311, 391));
        assert!(!pointer.contains(312, 391));
        assert!(!pointer.contains(311, 392));
    }

    #[test]
    fn clamps_panel_inside_overlay_margin() {
        let source = PreviewRect {
            left: 580.0,
            top: 740.0,
            width: 80.0,
            height: 40.0,
        };
        let (panel, _) = resolve_panel_rect(source, overlay(), DEFAULT_CLIPBOARD_HEIGHT);

        assert!(panel.left >= PREVIEW_PANEL_MARGIN);
        assert!(panel.top >= PREVIEW_PANEL_MARGIN);
        assert!(panel.right() <= overlay().right() - PREVIEW_PANEL_MARGIN);
        assert!(panel.bottom() <= overlay().bottom() - PREVIEW_PANEL_MARGIN);
    }

    #[test]
    fn preview_height_tracks_main_window_in_logical_pixels_and_respects_work_area() {
        let work_area = PhysicalRect {
            position: PhysicalPosition::new(0, 0),
            size: PhysicalSize::new(2400, 1600),
        };
        let anchor = PreviewAnchorRect {
            left: 0.0,
            pointer_y: None,
            top: 20.0,
            width: 160.0,
            height: 48.0,
        };
        for (height, scale, expected) in [
            (600, 1.0, 600.0),
            (1050, 1.5, 700.0),
            (1600, 2.0, 736.0),
            (0, 1.0, 600.0),
        ] {
            let window = PreviewClipboardWindowRect {
                x: 0,
                y: 0,
                width: 540,
                height,
            };
            let layout = build_preview_layout(&anchor, scale, &work_area, Some(&window));
            assert_eq!(layout.panel_rect.height, expected);
        }
        let fallback = build_preview_layout(&anchor, 1.0, &work_area, None);
        assert_eq!(fallback.panel_rect.height, DEFAULT_CLIPBOARD_HEIGHT);
    }

    #[test]
    fn maps_anchor_from_clipboard_window_to_overlay_local_rect() {
        let work_area = PhysicalRect {
            position: PhysicalPosition::new(100, 50),
            size: PhysicalSize::new(2400, 1600),
        };
        let clipboard = PreviewClipboardWindowRect {
            x: 300,
            y: 250,
            width: 800,
            height: 600,
        };
        let anchor = PreviewAnchorRect {
            left: 20.0,
            pointer_y: None,
            top: 30.0,
            width: 100.0,
            height: 40.0,
        };
        let source = resolve_source_rect(
            &anchor,
            2.0,
            &work_area,
            Some(&clipboard),
            PreviewRect {
                left: 0.0,
                top: 0.0,
                width: 1200.0,
                height: 800.0,
            },
        );

        assert_eq!(source.left, 120.0);
        assert_eq!(source.top, 130.0);
        assert_eq!(source.width, 100.0);
        assert_eq!(source.height, 40.0);
    }

    #[test]
    fn keeps_source_rect_on_clipboard_card_when_card_touches_main_edge() {
        let work_area = PhysicalRect {
            position: PhysicalPosition::new(100, 50),
            size: PhysicalSize::new(2400, 1600),
        };
        let clipboard = PreviewClipboardWindowRect {
            x: 300,
            y: 250,
            width: 800,
            height: 600,
        };
        let anchor = PreviewAnchorRect {
            left: -8.0,
            pointer_y: None,
            top: 40.0,
            width: 120.0,
            height: 80.0,
        };
        let source = resolve_source_rect(
            &anchor,
            2.0,
            &work_area,
            Some(&clipboard),
            PreviewRect {
                left: 0.0,
                top: 0.0,
                width: 1200.0,
                height: 800.0,
            },
        );

        assert_eq!(source.left, 92.0);
        assert_eq!(source.width, 120.0);
    }

    #[test]
    fn follows_pointer_y_inside_clipboard_card() {
        let work_area = PhysicalRect {
            position: PhysicalPosition::new(100, 50),
            size: PhysicalSize::new(2400, 1600),
        };
        let clipboard = PreviewClipboardWindowRect {
            x: 300,
            y: 250,
            width: 800,
            height: 600,
        };
        let anchor = PreviewAnchorRect {
            left: 20.0,
            pointer_y: Some(92.0),
            top: 40.0,
            width: 120.0,
            height: 100.0,
        };
        let source = resolve_source_rect(
            &anchor,
            2.0,
            &work_area,
            Some(&clipboard),
            PreviewRect {
                left: 0.0,
                top: 0.0,
                width: 1200.0,
                height: 800.0,
            },
        );

        assert_eq!(source.left, 120.0);
        assert_eq!(source.top, 191.5);
        assert_eq!(source.width, 120.0);
        assert_eq!(source.height, PREVIEW_POINTER_ANCHOR_SIZE);
    }
}
