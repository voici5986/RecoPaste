//! 统一窗口生命周期管理器。
//!
//! 持有所有窗口的 phase / generation 状态，把 show / hide / toggle / close / 销毁重建
//! 路径收口到这里。在 `window://visibility` 之外广播单一 `window://lifecycle` 事件
//! （带 `phase` 字段），前端据此镜像每个窗口的生命周期阶段。
//!
//! 销毁策略：`DestroyWhenIdle` 窗口按运行模式决定是否在隐藏后
//! 启动空闲计时器，超过用户设置的空闲秒数仍隐藏则销毁 WebView 释放资源；再次打开时
//! 经 descriptor 的 `build` 重建（preference 走 `show_window`，preview 走预览模块按需 ensure
//! 建窗）。`generation` 用于让「显示又隐藏」期间的过期计时器自动失效。

mod descriptor;

pub use descriptor::{descriptor_for, descriptors};

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager};

use crate::core::events::{WINDOW_BEFORE_DESTROY_EVENT, WINDOW_LIFECYCLE_EVENT};
use crate::settings::{SettingsStore, Window};
use tokio::sync::{watch, OwnedRwLockReadGuard, OwnedRwLockWriteGuard, RwLock};

/// 非剪贴板窗口最短销毁空闲时间，避免用户把窗口设置成近乎瞬时销毁导致重建闪烁。
const MIN_IDLE_DESTROY_SECS: u64 = 5;
/// 非剪贴板窗口最长销毁空闲时间，限制异常配置导致计时器长时间悬挂。
const MAX_IDLE_DESTROY_SECS: u64 = 24 * 60 * 60;
/// 剪贴板窗口隐藏后进入 dormant 的宽限时间；剪贴板窗口不销毁，只暂停非必要工作。
const CLIPBOARD_DORMANT_SECS: u64 = 5;
/// 性能模式让预览和菜单跨短时切换复用，长时间隐藏后仍回收次级窗口。
const PERFORMANCE_WARM_SECS: u64 = 180;
/// 销毁前给前端保存草稿 / 申请 keepalive 的时间。
const BEFORE_DESTROY_DEADLINE_MS: u64 = 500;
/// keepalive lease 的默认兜底时长。
const DEFAULT_KEEPALIVE_TIMEOUT_MS: u64 = 30_000;
/// keepalive lease 的最长兜底时长，防止异常路径永久阻止销毁。
const MAX_KEEPALIVE_TIMEOUT_MS: u64 = 10 * 60 * 1000;

/// 生命周期阶段。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LifecyclePhase {
    /// 窗口仅存在于 descriptor 声明中，尚未创建 WebView 实例。
    NotCreated,
    /// 窗口已登记但尚未收到任何转换：作为首次转换日志的「来源」哨兵阶段。
    Created,
    /// 前端完成基础初始化，可安全 show / emit payload。
    Ready,
    /// 窗口可见。
    Visible,
    /// 刚隐藏，保留实例，允许快速恢复；`DestroyWhenIdle` 窗口在此阶段计时销毁。
    HiddenWarm,
    /// 剪贴板窗口隐藏一小段时间后进入休眠：保留实例，但前端应暂停非必要刷新。
    Dormant,
    /// 非剪贴板窗口空闲到期，已通知前端 before-destroy，等待最后保护状态确认。
    DestroyPending,
    /// WebView 已销毁，仅保留 descriptor；再次打开时重建。
    Destroyed,
}

/// 模式只改变隐藏窗口的行为，不改变可见窗口或持久化配置。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum IdlePolicy {
    Keep,
    Dormant,
    Destroy(Duration),
}

fn idle_policy(label: &str, settings: &Window) -> IdlePolicy {
    if label == super::CLIPBOARD_WINDOW_LABEL {
        return if settings.lightweight_mode {
            IdlePolicy::Dormant
        } else {
            IdlePolicy::Keep
        };
    }
    let timeout = u64::from(settings.idle_destroy_seconds)
        .clamp(MIN_IDLE_DESTROY_SECS, MAX_IDLE_DESTROY_SECS);
    let keep_warm = !settings.lightweight_mode
        && !matches!(
            label,
            super::PREFERENCE_WINDOW_LABEL | super::ONBOARDING_WINDOW_LABEL
        );
    IdlePolicy::Destroy(Duration::from_secs(if keep_warm {
        timeout.max(PERFORMANCE_WARM_SECS)
    } else {
        timeout
    }))
}

fn current_policy(app: &AppHandle, label: &str) -> IdlePolicy {
    let settings = app
        .try_state::<SettingsStore>()
        .map(|store| store.snapshot().clipboard.window)
        .unwrap_or_default();
    idle_policy(label, &settings)
}

/// 单个窗口的运行时生命周期状态。
struct RuntimeState {
    phase: LifecyclePhase,
    policy: IdlePolicy,
    timer: watch::Sender<()>,
    // 显示共享读锁，最终销毁只尝试写锁，绝不让窗口线程等待后台建窗。
    show_gate: Arc<RwLock<()>>,
    destroying: Option<OwnedRwLockWriteGuard<()>>,
    /// 单调递增代次：每次从非可见状态进入 `Visible` 自增。空闲销毁计时器捕获进入
    /// `HiddenWarm` 时的代次，到点若代次已变，说明计时器已过期，直接放弃销毁。
    generation: u64,
    hidden_at: Option<Instant>,
    last_active_at: Instant,
    dirty_owners: HashSet<String>,
    keepalive_leases: HashMap<String, KeepaliveLease>,
}

/// 前端申请的窗口保活租约。`expires_at` 是异常路径兜底，不是业务完成信号。
struct KeepaliveLease {
    reason: String,
    expires_at: Instant,
}

enum DestroyCheck {
    Proceed,
    Protected,
    Stale,
}

impl RuntimeState {
    /// 构造窗口运行时状态；窗口首次被 manager 观察到时创建。
    fn new() -> Self {
        let now = Instant::now();

        Self {
            dirty_owners: HashSet::new(),
            show_gate: Arc::default(),
            destroying: None,
            generation: 0,
            hidden_at: None,
            keepalive_leases: HashMap::new(),
            last_active_at: now,
            phase: LifecyclePhase::Created,
            policy: IdlePolicy::Keep,
            timer: watch::channel(()).0,
        }
    }

    /// 应用一次生命周期阶段转换，并维护计时器判定所需的派生状态。
    fn transition_phase(&mut self, phase: LifecyclePhase, now: Instant) {
        let previous = self.phase;
        if phase != previous {
            self.timer.send_replace(());
        }

        if matches!(phase, LifecyclePhase::Visible) && previous != LifecyclePhase::Visible {
            self.generation += 1;
            self.hidden_at = None;
            self.last_active_at = now;
        }

        if matches!(phase, LifecyclePhase::HiddenWarm) && previous != LifecyclePhase::HiddenWarm {
            if !matches!(
                previous,
                LifecyclePhase::Dormant | LifecyclePhase::DestroyPending
            ) {
                self.hidden_at = Some(now);
            }
            self.last_active_at = now;
        }

        if matches!(phase, LifecyclePhase::Destroyed) {
            self.destroying = None;
            self.hidden_at = None;
            self.dirty_owners.clear();
            self.keepalive_leases.clear();
        }

        self.phase = phase;
    }

    /// 已有显示请求持有窗口时推迟回收。写锁一直保留至 Tauri 注销旧窗口。
    fn begin_destroy(&mut self) -> bool {
        let Ok(guard) = self.show_gate.clone().try_write_owned() else {
            return false;
        };
        self.destroying = Some(guard);
        true
    }

    /// 清理过期 keepalive，返回仍然有效的数量。
    fn purge_expired_leases(&mut self) -> usize {
        let now = Instant::now();
        self.keepalive_leases.retain(|owner, lease| {
            let active = lease.expires_at > now;
            if !active {
                log::warn!(
                    "window keepalive expired: owner={owner}, reason={}",
                    lease.reason
                );
            }

            active
        });

        self.keepalive_leases.len()
    }

    /// 当前窗口是否有前端声明的未保存状态或保活租约。
    fn destroy_blocked(&mut self) -> bool {
        self.purge_expired_leases();

        !self.dirty_owners.is_empty() || !self.keepalive_leases.is_empty()
    }
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LifecyclePayload<'a> {
    label: &'a str,
    phase: LifecyclePhase,
    generation: u64,
    reason: &'a str,
    visible: bool,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct BeforeDestroyPayload<'a> {
    label: &'a str,
    generation: u64,
    deadline_ms: u64,
}

/// 单个窗口的生命周期调试快照。
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LifecycleSnapshot {
    pub label: String,
    pub phase: LifecyclePhase,
    pub generation: u64,
    pub visible: bool,
    pub retain_policy: &'static str,
    pub dirty_owner_count: usize,
    pub keepalive_count: usize,
    pub hidden_for_ms: Option<u128>,
    pub last_active_ago_ms: u128,
}

/// 窗口生命周期管理器，存入 Tauri `State`。
pub struct WindowLifecycleManager {
    states: Mutex<HashMap<String, RuntimeState>>,
}

impl WindowLifecycleManager {
    pub fn new() -> Self {
        Self {
            states: Mutex::new(HashMap::new()),
        }
    }

    fn with_states<R>(&self, f: impl FnOnce(&mut HashMap<String, RuntimeState>) -> R) -> R {
        let mut guard = self.states.lock().unwrap_or_else(|poisoned| {
            log::error!("window lifecycle mutex poisoned, recovering");
            poisoned.into_inner()
        });
        f(&mut guard)
    }

    /// 转移窗口到新阶段：更新状态、广播 `window://lifecycle`，并按需启动空闲销毁计时器。
    ///
    /// `reason` 是触发本次转换的语义来源（如 `"show"` / `"hide"` / `"ready"` /
    /// `"idle-destroy"`），仅用于日志与前端调试，不参与逻辑分支。
    fn transition(&self, app: &AppHandle, label: &str, phase: LifecyclePhase, reason: &str) {
        let Some(descriptor) = descriptor_for(label) else {
            return;
        };

        let policy = (phase == LifecyclePhase::HiddenWarm).then(|| current_policy(app, label));
        let (previous, generation) = self.with_states(|states| {
            let entry = states
                .entry(label.to_owned())
                .or_insert_with(RuntimeState::new);

            let previous = entry.phase;
            let now = Instant::now();

            if let Some(policy) = policy {
                if previous != phase {
                    entry.policy = policy;
                }
            }
            entry.transition_phase(phase, now);

            (previous, entry.generation)
        });

        log::debug!(
            "window lifecycle: {label} {previous:?} -> {phase:?} (gen {generation}, reason {reason})"
        );

        if previous != phase && phase == LifecyclePhase::HiddenWarm {
            schedule_hidden(app, label, generation);
        }

        if !descriptor.emits_lifecycle {
            return;
        }

        let visible = matches!(phase, LifecyclePhase::Visible);
        if let Err(err) = app.emit(
            WINDOW_LIFECYCLE_EVENT,
            LifecyclePayload {
                label,
                phase,
                generation,
                reason,
                visible,
            },
        ) {
            log::error!("emit window lifecycle failed for {label}: {err:?}");
        }
    }
}

impl Default for WindowLifecycleManager {
    fn default() -> Self {
        Self::new()
    }
}

/// 从 `AppHandle` 取 manager；未 `manage` 时返回 `None`（理论上 setup 后恒存在）。
fn manager(app: &AppHandle) -> Option<tauri::State<'_, WindowLifecycleManager>> {
    app.try_state::<WindowLifecycleManager>()
}

/// 异步打开预览或菜单时，在取句柄前预约显示，直到最后一次原生窗口操作完成。
/// 已提交的 destroy 可能仍在事件队列中，此时让后台请求等待旧句柄真正注销。
pub(crate) async fn reserve_show(
    app: &AppHandle,
    label: &'static str,
) -> crate::core::Result<OwnedRwLockReadGuard<()>> {
    let gate = app.state::<WindowLifecycleManager>().with_states(|states| {
        states
            .entry(label.to_owned())
            .or_insert_with(RuntimeState::new)
            .show_gate
            .clone()
    });
    tokio::time::timeout(Duration::from_secs(5), gate.read_owned())
        .await
        .map_err(|_| anyhow::anyhow!("window destruction timed out: {label}").into())
}

/// RunEvent 在窗口从注册表移除后到达，此时才能唤醒正在等待同名窗口的显示请求。
pub(crate) fn on_destroyed(app: &AppHandle, label: &str) {
    let Some(manager) = manager(app) else { return };
    if manager.with_states(|states| {
        states
            .get(label)
            .is_some_and(|state| state.destroying.is_some())
    }) {
        manager.transition(app, label, LifecyclePhase::Destroyed, "idle-destroy");
    }
}

/// 窗口显示成功后记录 `Visible`。
pub fn on_shown(app: &AppHandle, label: &str) {
    if label != super::CLIPBOARD_WINDOW_LABEL {
        if let Some(window) = app.get_webview_window(label) {
            super::webview_memory::set_idle(&window, false);
        }
    }
    if let Some(manager) = manager(app) {
        manager.transition(app, label, LifecyclePhase::Visible, "show");
    }
}

/// 窗口隐藏成功后记录 `HiddenWarm`。
pub fn on_hidden(app: &AppHandle, label: &str, reason: &str) {
    if let Some(manager) = manager(app) {
        manager.transition(app, label, LifecyclePhase::HiddenWarm, reason);
    }
}

/// 设置更新后在主线程重排已有窗口，保留已隐藏时长，并使销毁宽限期内的旧回调失效。
pub(crate) fn reconcile_idle_policy(app: &AppHandle, settings: &Window) {
    let Some(manager_state) = manager(app) else {
        return;
    };
    if !manager_state.with_states(|states| {
        states.iter().any(|(label, state)| {
            matches!(
                state.phase,
                LifecyclePhase::HiddenWarm
                    | LifecyclePhase::Dormant
                    | LifecyclePhase::DestroyPending
            ) && state.policy != idle_policy(label, settings)
        })
    }) {
        return;
    }
    let main = app.clone();
    if let Err(err) = app.run_on_main_thread(move || {
        let Some(manager) = manager(&main) else {
            return;
        };
        let settings = main.state::<SettingsStore>().snapshot().clipboard.window;
        for descriptor in descriptors() {
            let label = descriptor.label;
            let next = idle_policy(label, &settings);
            let update = manager.with_states(|states| {
                let state = states.get_mut(label)?;
                if !matches!(
                    state.phase,
                    LifecyclePhase::HiddenWarm
                        | LifecyclePhase::Dormant
                        | LifecyclePhase::DestroyPending
                ) || state.policy == next
                {
                    return None;
                }
                state.timer.send_replace(());
                state.policy = next;
                Some((state.phase, state.generation))
            });
            if let Some((phase, generation)) = update {
                if phase == LifecyclePhase::HiddenWarm {
                    schedule_hidden(&main, label, generation);
                } else {
                    manager.transition(&main, label, LifecyclePhase::HiddenWarm, "policy-change");
                }
            }
        }
    }) {
        log::warn!("apply idle policy failed: {err}");
    }
}

/// 前端 ready handshake：标记窗口前端已完成基础初始化。
pub fn on_ready(app: &AppHandle, label: &str) {
    if descriptor_for(label).is_none() {
        return;
    }

    if let Some(manager) = manager(app) {
        let should_transition = manager.with_states(|states| {
            let entry = states
                .entry(label.to_owned())
                .or_insert_with(RuntimeState::new);

            !matches!(
                entry.phase,
                LifecyclePhase::Visible
                    | LifecyclePhase::HiddenWarm
                    | LifecyclePhase::Dormant
                    | LifecyclePhase::DestroyPending
            )
        });

        if should_transition {
            manager.transition(app, label, LifecyclePhase::Ready, "ready");
            if label == super::CLIPBOARD_WINDOW_LABEL {
                schedule_webview_idle(app, label, Duration::ZERO);
            }
        } else {
            log::debug!("window ready acknowledged without phase change: {label}");
        }
    }
}

/// 设置窗口 dirty owner；任一 owner 未清除时，空闲销毁会被延后。
pub fn set_dirty(app: &AppHandle, label: &str, owner: &str, dirty: bool) {
    if descriptor_for(label).is_none() {
        return;
    }

    if let Some(manager) = manager(app) {
        manager.with_states(|states| {
            let entry = states
                .entry(label.to_owned())
                .or_insert_with(RuntimeState::new);

            if dirty {
                entry.dirty_owners.insert(owner.to_owned());
            } else {
                entry.dirty_owners.remove(owner);
            }

            log::debug!(
                "window dirty: {label} owner={owner} dirty={dirty} count={}",
                entry.dirty_owners.len()
            );
        });
    }
}

/// 申请窗口保活租约；租约到期会自动失效，前端正常完成后应主动 release。
pub fn acquire_keepalive(
    app: &AppHandle,
    label: &str,
    owner: &str,
    reason: &str,
    timeout_ms: Option<u64>,
) {
    if descriptor_for(label).is_none() {
        return;
    }

    let timeout = timeout_ms
        .unwrap_or(DEFAULT_KEEPALIVE_TIMEOUT_MS)
        .clamp(1_000, MAX_KEEPALIVE_TIMEOUT_MS);
    let lease = KeepaliveLease {
        expires_at: Instant::now() + Duration::from_millis(timeout),
        reason: reason.to_owned(),
    };

    if let Some(manager) = manager(app) {
        manager.with_states(|states| {
            let entry = states
                .entry(label.to_owned())
                .or_insert_with(RuntimeState::new);
            entry.keepalive_leases.insert(owner.to_owned(), lease);

            log::debug!(
                "window keepalive acquired: {label} owner={owner} reason={reason} timeoutMs={timeout}"
            );
        });
    }
}

/// 释放窗口保活租约；不存在时 no-op。
pub fn release_keepalive(app: &AppHandle, label: &str, owner: &str) {
    if descriptor_for(label).is_none() {
        return;
    }

    if let Some(manager) = manager(app) {
        manager.with_states(|states| {
            let Some(entry) = states.get_mut(label) else {
                return;
            };
            entry.keepalive_leases.remove(owner);

            log::debug!(
                "window keepalive released: {label} owner={owner} count={}",
                entry.keepalive_leases.len()
            );
        });
    }
}

/// 返回所有登记窗口的生命周期调试快照。
pub fn snapshot(app: &AppHandle) -> Vec<LifecycleSnapshot> {
    let Some(manager) = manager(app) else {
        return Vec::new();
    };

    let settings = app.state::<SettingsStore>().snapshot().clipboard.window;
    collect_snapshot(&manager, &settings, |label| {
        let window = app.get_webview_window(label)?;
        Some(window.is_visible().unwrap_or(false))
    })
}

/// 原生窗口查询可能同步等待主线程，而主线程显示引导窗口时也要更新生命周期。
/// 先在锁外查询所有窗口，再读状态。None 表示窗口不存在，Some(false) 表示已创建但隐藏。
fn collect_snapshot(
    manager: &WindowLifecycleManager,
    settings: &Window,
    mut window_visibility: impl FnMut(&str) -> Option<bool>,
) -> Vec<LifecycleSnapshot> {
    let windows: Vec<_> = descriptors()
        .iter()
        .map(|descriptor| (descriptor, window_visibility(descriptor.label)))
        .collect();

    let now = Instant::now();
    manager.with_states(|states| {
        windows
            .into_iter()
            .map(|(descriptor, visibility)| {
                let visible = visibility.unwrap_or(false);
                let retain_policy = match idle_policy(descriptor.label, settings) {
                    IdlePolicy::Keep => descriptor::RetainPolicy::Permanent,
                    _ => descriptor.retain_policy,
                }
                .as_str();
                let Some(state) = states.get_mut(descriptor.label) else {
                    return LifecycleSnapshot {
                        dirty_owner_count: 0,
                        generation: 0,
                        hidden_for_ms: None,
                        keepalive_count: 0,
                        label: descriptor.label.to_owned(),
                        last_active_ago_ms: 0,
                        phase: if visibility.is_some() {
                            LifecyclePhase::Created
                        } else {
                            LifecyclePhase::NotCreated
                        },
                        retain_policy,
                        visible,
                    };
                };
                let keepalive_count = state.purge_expired_leases();

                LifecycleSnapshot {
                    dirty_owner_count: state.dirty_owners.len(),
                    generation: state.generation,
                    hidden_for_ms: state
                        .hidden_at
                        .map(|instant| now.saturating_duration_since(instant).as_millis()),
                    keepalive_count,
                    label: descriptor.label.to_owned(),
                    last_active_ago_ms: now
                        .saturating_duration_since(state.last_active_at)
                        .as_millis(),
                    phase: snapshot_phase(state, visibility.is_some()),
                    retain_policy,
                    visible,
                }
            })
            .collect()
    })
}

/// 解析诊断快照展示阶段；`Created` 仅在真实 WebView 存在时表示已创建。
fn snapshot_phase(state: &RuntimeState, has_window: bool) -> LifecyclePhase {
    if !has_window && state.phase == LifecyclePhase::Created && state.generation == 0 {
        return LifecyclePhase::NotCreated;
    }

    state.phase
}

/// 取窗口的按需重建函数；非 `DestroyWhenIdle` 或未登记窗口返回 `None`。
/// 供 `show_window` 在窗口已销毁时重建 WebView。
pub fn rebuild_fn(label: &str) -> Option<fn(&AppHandle) -> crate::core::Result<()>> {
    descriptor_for(label).and_then(|descriptor| descriptor.build)
}

/// 按实际隐藏时长计算剩余时间，缩短超时时间时可立即启动销毁宽限期。
fn schedule_hidden(app: &AppHandle, label: &str, generation: u64) {
    let Some(manager) = manager(app) else { return };
    let Some((policy, elapsed)) = manager.with_states(|states| {
        let state = states.get(label)?;
        Some((state.policy, state.hidden_at?.elapsed()))
    }) else {
        return;
    };
    if policy != IdlePolicy::Dormant {
        schedule_webview_idle(app, label, elapsed);
    }
    match policy {
        IdlePolicy::Keep => {}
        IdlePolicy::Dormant => {
            let name = label.to_owned();
            schedule_main_thread_after(
                app,
                label,
                Duration::from_secs(CLIPBOARD_DORMANT_SECS).saturating_sub(elapsed),
                "enter clipboard dormant",
                move |main| try_enter_dormant(&main, &name, generation),
            );
        }
        IdlePolicy::Destroy(timeout) => {
            schedule_idle_destroy(app, label, generation, timeout.saturating_sub(elapsed))
        }
    }
}

/// 快速开关不反复收缩工作集。阶段切换会使 timer 失效，执行前还需检查真实窗口。
fn schedule_webview_idle(app: &AppHandle, label: &str, elapsed: Duration) {
    let name = label.to_owned();
    schedule_main_thread_after(
        app,
        label,
        Duration::from_secs(CLIPBOARD_DORMANT_SECS).saturating_sub(elapsed),
        "reduce hidden WebView memory",
        move |main| reduce_hidden_webview(&main, &name),
    );
}

/// 主线程执行时原生窗口可能已经显示，但生命周期事件仍在队列中。
fn reduce_hidden_webview(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        if matches!(window.is_visible(), Ok(false)) {
            super::webview_memory::set_idle(&window, true);
        }
    }
}

/// 计时器到点的 dormant 判定：剪贴板窗口仍隐藏且代次未变才进入 dormant。
fn try_enter_dormant(app: &AppHandle, label: &str, generation: u64) {
    if current_policy(app, label) != IdlePolicy::Dormant {
        return;
    }

    let Some(manager) = manager(app) else {
        return;
    };

    let proceed = manager.with_states(|states| match states.get(label) {
        Some(state) => state.generation == generation && state.phase == LifecyclePhase::HiddenWarm,
        None => false,
    });

    if !proceed {
        return;
    }

    manager.transition(app, label, LifecyclePhase::Dormant, "idle-dormant");
    reduce_hidden_webview(app, label);
}

/// 启动一次性空闲销毁计时器。捕获进入隐藏态时的 `generation`，到点回主线程校验后销毁。
/// 计时由 app supervisor 跟踪，退出信号会唤醒并取消等待。
fn schedule_idle_destroy(app: &AppHandle, label: &str, generation: u64, delay: Duration) {
    let name = label.to_owned();

    schedule_main_thread_after(app, label, delay, "idle destroy", move |main_app| {
        try_destroy_idle(&main_app, &name, generation)
    });
}

/// 计时器到点的销毁判定（主线程）：代次未变且仍处于 HiddenWarm 才进入 DestroyPending，
/// 否则说明窗口已被重新显示或已销毁，放弃本次销毁。
fn try_destroy_idle(app: &AppHandle, label: &str, generation: u64) {
    let policy = current_policy(app, label);
    let IdlePolicy::Destroy(timeout) = policy else {
        return;
    };

    let Some(manager) = manager(app) else {
        return;
    };

    let check = manager.with_states(|states| match states.get_mut(label) {
        Some(state) => {
            if state.policy != policy
                || state.generation != generation
                || state.phase != LifecyclePhase::HiddenWarm
            {
                return DestroyCheck::Stale;
            }

            if state.destroy_blocked() {
                DestroyCheck::Protected
            } else {
                DestroyCheck::Proceed
            }
        }
        None => DestroyCheck::Stale,
    });

    match check {
        DestroyCheck::Proceed => {}
        DestroyCheck::Protected => {
            schedule_idle_destroy(app, label, generation, timeout);
            return;
        }
        DestroyCheck::Stale => return,
    }

    manager.transition(app, label, LifecyclePhase::DestroyPending, "before-destroy");
    emit_before_destroy(app, label, generation);
    schedule_destroy_after_deadline(app, label, generation);
}

/// 广播销毁前事件，给前端保存草稿或申请 keepalive 的短暂窗口。
fn emit_before_destroy(app: &AppHandle, label: &str, generation: u64) {
    if let Err(err) = app.emit(
        WINDOW_BEFORE_DESTROY_EVENT,
        BeforeDestroyPayload {
            deadline_ms: BEFORE_DESTROY_DEADLINE_MS,
            generation,
            label,
        },
    ) {
        log::error!("emit window before destroy failed for {label}: {err:?}");
    }
}

/// 销毁前宽限到期后回主线程完成最终校验与释放。
fn schedule_destroy_after_deadline(app: &AppHandle, label: &str, generation: u64) {
    let name = label.to_owned();

    schedule_main_thread_after(
        app,
        label,
        Duration::from_millis(BEFORE_DESTROY_DEADLINE_MS),
        "finish idle destroy",
        move |main_app| finish_destroy_idle(&main_app, &name, generation),
    );
}

fn schedule_main_thread_after(
    app: &AppHandle,
    label: &str,
    delay: Duration,
    operation: &'static str,
    action: impl FnOnce(AppHandle) + Send + 'static,
) {
    let Some(supervisor) = app.try_state::<crate::core::supervisor::AppSupervisor>() else {
        return;
    };
    let Some(mut timer) = manager(app).and_then(|manager| {
        manager.with_states(|states| states.get(label).map(|state| state.timer.subscribe()))
    }) else {
        return;
    };
    let supervisor = supervisor.inner().clone();
    let mut shutdown = supervisor.subscribe();
    let app = app.clone();

    supervisor.spawn(operation, async move {
        if crate::core::supervisor::race_cancelled(&mut shutdown, async {
            tokio::select! {_ = tokio::time::sleep(delay)=>true, _=timer.changed()=>false}
        })
        .await
            != Some(true)
        {
            return;
        }

        if shutdown.is_shutdown_requested() {
            return;
        }

        let main_app = app.clone();
        if let Err(err) = app.run_on_main_thread(move || {
            if timer.has_changed().unwrap_or(true) {
                return;
            }
            if main_app
                .try_state::<crate::core::supervisor::AppSupervisor>()
                .is_some_and(|supervisor| supervisor.is_shutdown_requested())
            {
                return;
            }
            action(main_app);
        }) {
            log::warn!("{operation} main-thread dispatch failed: {err}");
        }
    });
}

/// 最终销毁判定：仍处于 DestroyPending、代次未变且没有 dirty / keepalive 才释放 WebView。
fn finish_destroy_idle(app: &AppHandle, label: &str, generation: u64) {
    let policy = current_policy(app, label);
    let IdlePolicy::Destroy(_) = policy else {
        return;
    };

    let Some(manager) = manager(app) else {
        return;
    };

    let check = manager.with_states(|states| match states.get_mut(label) {
        Some(state) => {
            if state.policy != policy
                || state.generation != generation
                || state.phase != LifecyclePhase::DestroyPending
            {
                return DestroyCheck::Stale;
            }

            if state.destroy_blocked() || !state.begin_destroy() {
                DestroyCheck::Protected
            } else {
                DestroyCheck::Proceed
            }
        }
        None => DestroyCheck::Stale,
    });

    match check {
        DestroyCheck::Proceed => {}
        DestroyCheck::Protected => {
            manager.with_states(|states| {
                if let Some(state) = states.get_mut(label) {
                    state.hidden_at = Some(Instant::now());
                }
            });
            manager.transition(app, label, LifecyclePhase::HiddenWarm, "destroy-protected");
            return;
        }
        DestroyCheck::Stale => return,
    }

    // 销毁前落盘几何，重建时可恢复上次位置与尺寸。
    if let Err(err) = super::state::save_window_state(app, label) {
        log::warn!(
            "save window state before idle destroy failed for {label}: {}",
            crate::core::logging::root_cause(&err)
        );
    }

    if let Some(window) = app.get_webview_window(label) {
        // 用 `destroy` 而非 `close`：close 会触发 `CloseRequested` 被 hide-on-close 拦截，
        // destroy 直接释放 WebView，绕过拦截。
        if let Err(err) = window.destroy() {
            log::error!("idle destroy window failed for {label}: {err}");
            manager.with_states(|states| {
                if let Some(state) = states.get_mut(label) {
                    state.destroying = None;
                    state.hidden_at = Some(Instant::now());
                }
            });
            manager.transition(app, label, LifecyclePhase::HiddenWarm, "destroy-failed");
        }
    } else {
        on_destroyed(app, label);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn performance_keeps_main_and_delays_reclaiming_frequent_secondary_windows() {
        use super::super::{
            CLIPBOARD_PREVIEW_WINDOW_LABEL, CLIPBOARD_WINDOW_LABEL, ONBOARDING_WINDOW_LABEL,
            PREFERENCE_WINDOW_LABEL,
        };
        let mut window = Window::default();
        let timeout = IdlePolicy::Destroy(Duration::from_secs(60));
        assert_eq!(
            idle_policy(CLIPBOARD_WINDOW_LABEL, &window),
            IdlePolicy::Dormant
        );
        assert_eq!(
            idle_policy(CLIPBOARD_PREVIEW_WINDOW_LABEL, &window),
            timeout
        );
        window.lightweight_mode = false;
        let warm = IdlePolicy::Destroy(Duration::from_secs(180));
        assert_eq!(
            idle_policy(CLIPBOARD_WINDOW_LABEL, &window),
            IdlePolicy::Keep
        );
        assert_eq!(idle_policy(CLIPBOARD_PREVIEW_WINDOW_LABEL, &window), warm);
        assert_eq!(
            idle_policy(
                crate::menu::context_window::CONTEXT_MENU_WINDOW_LABEL,
                &window
            ),
            warm
        );
        assert_eq!(idle_policy(PREFERENCE_WINDOW_LABEL, &window), timeout);
        assert_eq!(idle_policy(ONBOARDING_WINDOW_LABEL, &window), timeout);
        window.idle_destroy_seconds = 10;
        assert_eq!(
            idle_policy(PREFERENCE_WINDOW_LABEL, &window),
            IdlePolicy::Destroy(Duration::from_secs(10))
        );
        assert_eq!(idle_policy(CLIPBOARD_PREVIEW_WINDOW_LABEL, &window), warm);
        window.idle_destroy_seconds = 600;
        assert_eq!(
            idle_policy(CLIPBOARD_PREVIEW_WINDOW_LABEL, &window),
            IdlePolicy::Destroy(Duration::from_secs(600))
        );
        window.lightweight_mode = true;
        window.idle_destroy_seconds = 1;
        assert_eq!(
            idle_policy(CLIPBOARD_PREVIEW_WINDOW_LABEL, &window),
            IdlePolicy::Destroy(Duration::from_secs(5))
        );
    }

    #[test]
    fn cancelling_pending_destroy_preserves_hidden_time_and_invalidates_deadline() {
        let mut state = RuntimeState::new();
        let now = Instant::now();
        state.transition_phase(LifecyclePhase::HiddenWarm, now);
        state.transition_phase(
            LifecyclePhase::DestroyPending,
            now + Duration::from_secs(60),
        );
        let timer = state.timer.subscribe();
        state.transition_phase(LifecyclePhase::HiddenWarm, now + Duration::from_secs(61));
        assert!(timer.has_changed().unwrap());
        assert_eq!(state.hidden_at, Some(now));
    }

    #[test]
    fn startup_snapshot_allows_onboarding_to_be_shown_during_visibility_query() {
        use super::super::{CLIPBOARD_WINDOW_LABEL, ONBOARDING_WINDOW_LABEL};

        let manager = WindowLifecycleManager::new();
        let snapshots = collect_snapshot(&manager, &Window::default(), |label| {
            // 用 try_lock 模拟响应可见性查询前必须完成的主线程 on_shown，避免回归时卡住测试。
            let mut states = manager.states.try_lock().expect(
                "window queries must not block the UI thread from updating lifecycle state",
            );
            match label {
                CLIPBOARD_WINDOW_LABEL => {
                    let mut state = RuntimeState::new();
                    state.transition_phase(LifecyclePhase::Visible, Instant::now());
                    states.insert(ONBOARDING_WINDOW_LABEL.to_owned(), state);
                    Some(false)
                }
                ONBOARDING_WINDOW_LABEL => Some(true),
                _ => None,
            }
        });

        let onboarding = snapshots
            .iter()
            .find(|s| s.label == ONBOARDING_WINDOW_LABEL)
            .unwrap();
        assert_eq!(onboarding.phase, LifecyclePhase::Visible);
        assert_eq!(onboarding.generation, 1);
        assert!(onboarding.visible);
        let clipboard = snapshots
            .iter()
            .find(|s| s.label == CLIPBOARD_WINDOW_LABEL)
            .unwrap();
        assert_eq!(clipboard.phase, LifecyclePhase::Created);
        assert!(!clipboard.visible);
        assert!(snapshots
            .iter()
            .filter(|s| s.label != CLIPBOARD_WINDOW_LABEL && s.label != ONBOARDING_WINDOW_LABEL)
            .all(|s| s.phase == LifecyclePhase::NotCreated && !s.visible));
    }

    #[test]
    fn preview_window_is_idle_destroyable_after_hidden_creation() {
        let descriptor = descriptor_for(super::super::CLIPBOARD_PREVIEW_WINDOW_LABEL).unwrap();

        assert_eq!(
            descriptor.retain_policy,
            descriptor::RetainPolicy::DestroyWhenIdle
        );
        assert!(descriptor.build.is_some());
    }

    #[tokio::test]
    async fn showing_and_destroying_never_share_an_old_handle() {
        let mut state = RuntimeState::new();
        state.transition_phase(LifecyclePhase::DestroyPending, Instant::now());
        let gate = state.show_gate.clone();
        let show = gate.clone().read_owned().await;
        let newer = gate.clone().read_owned().await;
        assert!(!state.begin_destroy());
        drop(show);
        assert!(!state.begin_destroy());
        drop(newer);
        assert!(state.begin_destroy());
        assert!(gate.try_read().is_err());
        state.transition_phase(LifecyclePhase::Destroyed, Instant::now());
        assert!(gate.try_read().is_ok());
    }

    #[test]
    fn dirty_owner_blocks_destroy_until_cleared() {
        let mut state = RuntimeState::new();

        state.dirty_owners.insert("draft".to_owned());

        assert!(state.destroy_blocked());

        state.dirty_owners.clear();

        assert!(!state.destroy_blocked());
    }

    #[test]
    fn keepalive_blocks_destroy_until_released() {
        let mut state = RuntimeState::new();

        state.keepalive_leases.insert(
            "dialog".to_owned(),
            KeepaliveLease {
                expires_at: Instant::now() + Duration::from_secs(10),
                reason: "file-dialog".to_owned(),
            },
        );

        assert!(state.destroy_blocked());

        state.keepalive_leases.remove("dialog");

        assert!(!state.destroy_blocked());
    }

    #[test]
    fn expired_keepalive_no_longer_blocks_destroy() {
        let mut state = RuntimeState::new();

        state.keepalive_leases.insert(
            "dialog".to_owned(),
            KeepaliveLease {
                expires_at: Instant::now() - Duration::from_secs(1),
                reason: "file-dialog".to_owned(),
            },
        );

        assert!(!state.destroy_blocked());
        assert!(state.keepalive_leases.is_empty());
    }

    #[test]
    fn repeated_visible_transition_keeps_generation() {
        let mut state = RuntimeState::new();
        let now = Instant::now();

        state.transition_phase(LifecyclePhase::Visible, now);
        state.transition_phase(LifecyclePhase::Visible, now + Duration::from_secs(1));

        assert_eq!(state.generation, 1);

        state.transition_phase(LifecyclePhase::HiddenWarm, now + Duration::from_secs(2));
        state.transition_phase(LifecyclePhase::Visible, now + Duration::from_secs(3));

        assert_eq!(state.generation, 2);
    }

    #[test]
    fn created_state_without_webview_snapshots_as_not_created() {
        let state = RuntimeState::new();

        assert_eq!(snapshot_phase(&state, false), LifecyclePhase::NotCreated);
        assert_eq!(snapshot_phase(&state, true), LifecyclePhase::Created);
    }

    #[test]
    fn destroyed_state_without_webview_stays_destroyed() {
        let mut state = RuntimeState::new();

        state.phase = LifecyclePhase::Destroyed;

        assert_eq!(snapshot_phase(&state, false), LifecyclePhase::Destroyed);
    }
}
