//! 历史清理后台任务：按 `clipboard.history.retention` + `maxCount` 定期裁剪。
//!
//! 启动即跑一次。数量清理由写入触发，过期清理按用户设置的周期触发。
//! 用户在偏好里调时长 / 上限后不必重启即可生效。置顶与收藏项一律保留（由 [`cleanup_history`] 保证）。

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};

use super::storage::ImageStore;
use super::watcher::CLIPBOARD_UPDATED_EVENT;
use crate::db::items::cleanup_history;
use crate::settings::{Retention, RetentionUnit, SettingsStore};

/// 调度器检查设置与到期状态的频率；真正清理只在用户设置周期到期后执行。
const SCHEDULER_TICK_INTERVAL: Duration = Duration::from_secs(60);

struct CountCleanup {
    notify: tokio::sync::Notify,
    retention_requested: AtomicBool,
}

impl Default for CountCleanup {
    fn default() -> Self {
        Self {
            notify: tokio::sync::Notify::new(),
            retention_requested: AtomicBool::new(false),
        }
    }
}

/// 多次写入合并为一次检查，不在入库任务内等待维护锁。
pub(crate) fn request_count_cleanup(app: &AppHandle) {
    if let Some(signal) = app.try_state::<CountCleanup>() {
        signal.notify.notify_one();
    }
}

pub(crate) fn request_retention_cleanup(app: &AppHandle) {
    if let Some(signal) = app.try_state::<CountCleanup>() {
        signal.retention_requested.store(true, Ordering::Release);
        signal.notify.notify_one();
    }
}

/// 启动历史清理后台任务：启动立即清理一次，之后按设置周期到点清理。
pub fn spawn(app: AppHandle) {
    app.manage(CountCleanup::default());
    let supervisor = app
        .state::<crate::core::supervisor::AppSupervisor>()
        .inner()
        .clone();
    let mut shutdown = supervisor.subscribe();

    supervisor.spawn("history-cleanup", async move {
        let signal = app.state::<CountCleanup>();
        let _ = run_once(&app, &mut shutdown, true).await;
        let mut last_cleanup_at = Instant::now();
        let mut ticker = tokio::time::interval(SCHEDULER_TICK_INTERVAL);
        ticker.tick().await;

        loop {
            tokio::select! {
                _ = shutdown.cancelled() => return,
                _ = signal.notify.notified() => {
                    if crate::core::supervisor::race_cancelled(&mut shutdown, tokio::time::sleep(Duration::from_millis(250))).await.is_none() {
                        return;
                    }
                    let retention_requested = signal.retention_requested.swap(false, Ordering::AcqRel);
                    if run_once(&app, &mut shutdown, retention_requested).await && retention_requested {
                        last_cleanup_at = Instant::now();
                    }
                    continue;
                }
                _ = ticker.tick() => {}
            }
            let timed = cleanup_interval(&app).is_some_and(|interval| last_cleanup_at.elapsed() >= interval);
            if run_once(&app, &mut shutdown, timed).await && timed {
                last_cleanup_at = Instant::now();
            }
        }
    });
}

/// 普通写入先只读检查，确实需要裁剪时才申请维护租约并重新读取当前目录的设置。
async fn run_once(
    app: &AppHandle,
    shutdown: &mut crate::core::supervisor::ShutdownSignal,
    timed: bool,
) -> bool {
    let history = match app.try_state::<SettingsStore>() {
        Some(store) => store.snapshot().clipboard.history,
        None => return false,
    };

    if !timed || retention_cutoff(&history.retention, Utc::now()).is_none() {
        let pool = app.state::<crate::db::DatabaseState>().pool().await;
        match crate::db::items::history_over_limit(&pool, history.max_count).await {
            Ok(false) => return true,
            Ok(true) => {}
            Err(err) => {
                log::warn!("history count check failed: {err}");
                return false;
            }
        }
    }

    // Cancel lock/drain waits, but finish a started cleanup so DB deletion and image removal stay paired.
    let Some(Some(_ingest_guard)) = crate::core::supervisor::race_cancelled(
        shutdown,
        crate::storage::service::reserve_maintenance(app),
    )
    .await
    else {
        return false;
    };
    let pool = app.state::<crate::db::DatabaseState>().pool().await;
    let settings = app.state::<SettingsStore>();
    let settings_guard = settings.lock_updates().await;
    let history = settings.snapshot().clipboard.history;
    let cutoff = if timed {
        retention_cutoff(&history.retention, Utc::now())
    } else {
        None
    };
    let result = cleanup_history(&pool, cutoff, Some(history.max_count)).await;
    drop(settings_guard);
    match result {
        Ok(outcome) if outcome.removed == 0 => true,
        Ok(outcome) => {
            log::info!("history cleanup removed {} item(s)", outcome.removed);
            if let Err(err) = app.emit(
                CLIPBOARD_UPDATED_EVENT,
                json!({ "cleanup": outcome.removed }),
            ) {
                log::warn!("emit cleanup event failed: {err}");
            }
            remove_images(app, &pool, &outcome.image_files).await;
            true
        }
        Err(err) => {
            log::warn!("history cleanup failed: {err}");
            false
        }
    }
}

/// 读取当前清理周期。`0` 表示关闭周期性清理。
fn cleanup_interval(app: &AppHandle) -> Option<Duration> {
    let store = app.try_state::<SettingsStore>()?;
    let hours = store.snapshot().clipboard.history.cleanup_interval_hours;

    if hours == 0 {
        return None;
    }

    Some(Duration::from_secs(u64::from(hours) * 60 * 60))
}

/// 删除被清理图片记录的落盘文件（原图 + 缩略图）。`ImageStore` 未注册或单个文件删除失败
/// 都只记日志、不阻断——清理本身已成功，残留文件最坏只是占用磁盘，不影响功能。
async fn remove_images(app: &AppHandle, pool: &sqlx::SqlitePool, file_names: &[String]) {
    if file_names.is_empty() {
        return;
    }
    let Some(store) = app.try_state::<ImageStore>() else {
        log::warn!(
            "image store unavailable; skip removing {} image file(s)",
            file_names.len()
        );
        return;
    };
    store.mark_cleanup_candidates(file_names);
    app.state::<super::watcher::IngestCoordinator>()
        .drain()
        .await;
    let referenced = match crate::db::items::referenced_image_files(pool).await {
        Ok(files) => files,
        Err(err) => {
            store.mark_cleanup_candidates(&[]);
            log::warn!("cannot verify images after history cleanup: {err}");
            return;
        }
    };
    let store = store.inner().clone();
    let fallback_store = store.clone();
    let files = file_names.to_vec();
    let worker_files = files.clone();
    let worker_referenced = referenced.clone();
    let result = app
        .state::<crate::core::supervisor::AppSupervisor>()
        .run_blocking("history-image-cleanup", move || {
            for file_name in &worker_files {
                if worker_referenced.contains(file_name) {
                    continue;
                }
                if let Err(err) = store.remove_candidate(file_name) {
                    log::warn!(
                        "remove cleaned image {} failed: {}",
                        crate::core::logging::safe_path_basename(std::path::Path::new(file_name)),
                        crate::core::logging::root_cause(&err)
                    );
                }
            }
            store.mark_cleanup_candidates(&[]);
        })
        .await;
    match result {
        Ok(Some(())) => {}
        Ok(None) => {
            log::warn!(
                "history image cleanup worker was rejected during shutdown; deleting inline"
            );
            for file_name in &files {
                if !referenced.contains(file_name) {
                    let _ = fallback_store.remove_candidate(file_name);
                }
            }
            fallback_store.mark_cleanup_candidates(&[]);
        }
        Err(err) => {
            fallback_store.mark_cleanup_candidates(&[]);
            log::warn!("history image cleanup incomplete: {err}");
        }
    }
}

/// `Retention` → 绝对截止时间。`Forever` 或 `value == 0` 表示禁用。
/// 月份近似按 30 天处理（与前端展示口径一致，不引日历库）。
fn retention_cutoff(r: &Retention, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    if r.value == 0 {
        return None;
    }
    let value = i64::from(r.value);
    let duration = match r.unit {
        RetentionUnit::Forever => return None,
        RetentionUnit::Hours => ChronoDuration::try_hours(value),
        RetentionUnit::Days => ChronoDuration::try_days(value),
        RetentionUnit::Weeks => value.checked_mul(7).and_then(ChronoDuration::try_days),
        RetentionUnit::Months => value.checked_mul(30).and_then(ChronoDuration::try_days),
    }?;
    now.checked_sub_signed(duration)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now() -> DateTime<Utc> {
        DateTime::from_timestamp(1_700_000_000, 0).unwrap()
    }

    #[test]
    fn retention_cutoff_returns_none_when_disabled() {
        assert!(retention_cutoff(
            &Retention {
                value: 0,
                unit: RetentionUnit::Days
            },
            now()
        )
        .is_none());
        assert!(retention_cutoff(
            &Retention {
                value: 7,
                unit: RetentionUnit::Forever
            },
            now()
        )
        .is_none());
    }

    #[test]
    fn retention_cutoff_subtracts_by_unit() {
        let n = now();
        assert_eq!(
            retention_cutoff(
                &Retention {
                    value: 2,
                    unit: RetentionUnit::Hours
                },
                n
            ),
            Some(n - ChronoDuration::hours(2))
        );
        assert_eq!(
            retention_cutoff(
                &Retention {
                    value: 3,
                    unit: RetentionUnit::Days
                },
                n
            ),
            Some(n - ChronoDuration::days(3))
        );
        assert_eq!(
            retention_cutoff(
                &Retention {
                    value: 1,
                    unit: RetentionUnit::Weeks
                },
                n
            ),
            Some(n - ChronoDuration::weeks(1))
        );
        assert_eq!(
            retention_cutoff(
                &Retention {
                    value: 1,
                    unit: RetentionUnit::Months
                },
                n
            ),
            Some(n - ChronoDuration::days(30))
        );
    }

    #[test]
    fn retention_cutoff_returns_none_for_unrepresentable_large_values() {
        assert!(retention_cutoff(
            &Retention {
                value: u32::MAX,
                unit: RetentionUnit::Days,
            },
            now(),
        )
        .is_none());
        assert!(retention_cutoff(
            &Retention {
                value: u32::MAX,
                unit: RetentionUnit::Months,
            },
            now(),
        )
        .is_none());
    }
}
