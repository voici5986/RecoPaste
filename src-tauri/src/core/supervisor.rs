//! App-level shutdown signal and one-shot cancellation hooks for blocking workers.

use std::collections::HashMap;
use std::future::{poll_fn, Future};
use std::pin::pin;
use std::sync::{Arc, Mutex};
use std::task::Poll;
use std::time::Duration;

use tokio::sync::{watch, Notify};
use tokio::task::{JoinError, JoinHandle};

type ShutdownHook = Box<dyn FnOnce() + Send + 'static>;

#[derive(Default)]
struct SupervisorState {
    shutdown_requested: bool,
    shutdown_complete: bool,
    hooks: Vec<ShutdownHook>,
    tasks: HashMap<&'static str, usize>,
}

/// Coordinates cancellation across app-owned background tasks.
#[derive(Clone)]
pub struct AppSupervisor {
    inner: Arc<SupervisorInner>,
}

struct SupervisorInner {
    state: Mutex<SupervisorState>,
    shutdown: watch::Sender<bool>,
    completed: Notify,
}

/// Keeps shutdown pending until the owning task or native thread has finished.
pub struct TaskGuard {
    supervisor: AppSupervisor,
    name: &'static str,
}

/// A task-local subscription to the app shutdown signal.
pub struct ShutdownSignal {
    receiver: watch::Receiver<bool>,
}

/// Polls cancellation before the operation, returning `None` when shutdown wins the race.
pub async fn race_cancelled<F: Future>(
    signal: &mut ShutdownSignal,
    operation: F,
) -> Option<F::Output> {
    let cancelled = signal.cancelled();
    let mut cancelled = pin!(cancelled);
    let mut operation = pin!(operation);

    poll_fn(|context| {
        if cancelled.as_mut().poll(context).is_ready() {
            return Poll::Ready(None);
        }

        operation.as_mut().poll(context).map(Some)
    })
    .await
}

impl AppSupervisor {
    pub fn new() -> Self {
        let (shutdown, _) = watch::channel(false);
        Self {
            inner: Arc::new(SupervisorInner {
                state: Mutex::new(SupervisorState::default()),
                shutdown,
                completed: Notify::new(),
            }),
        }
    }

    pub fn subscribe(&self) -> ShutdownSignal {
        ShutdownSignal {
            receiver: self.inner.shutdown.subscribe(),
        }
    }

    pub fn is_shutdown_requested(&self) -> bool {
        *self.inner.shutdown.borrow()
    }

    /// Registers work atomically with the shutdown gate; new work is rejected after shutdown.
    pub fn track(&self, name: &'static str) -> Option<TaskGuard> {
        let mut state = self.inner.state.lock().unwrap_or_else(|poisoned| {
            log::error!("app supervisor mutex poisoned, recovering");
            poisoned.into_inner()
        });
        if state.shutdown_requested {
            return None;
        }

        *state.tasks.entry(name).or_default() += 1;
        Some(TaskGuard {
            supervisor: self.clone(),
            name,
        })
    }

    /// Spawns app-owned async work, retaining its completion lease even if its handle is dropped.
    pub fn spawn(&self, name: &'static str, task: impl Future<Output = ()> + Send + 'static) {
        let Some(guard) = self.track(name) else {
            return;
        };

        tauri::async_runtime::spawn(async move {
            let _guard = guard;
            task.await;
        });
    }

    /// Runs blocking work while retaining its shutdown lease even if the async caller is dropped.
    pub async fn run_blocking<T, F>(
        &self,
        name: &'static str,
        operation: F,
    ) -> std::result::Result<Option<T>, JoinError>
    where
        T: Send + 'static,
        F: FnOnce() -> T + Send + 'static,
    {
        match self.spawn_blocking(name, operation) {
            Some(task) => task.await.map(Some),
            None => Ok(None),
        }
    }

    /// Starts tracked blocking work and returns its handle for bounded concurrent batches.
    pub fn spawn_blocking<T, F>(&self, name: &'static str, operation: F) -> Option<JoinHandle<T>>
    where
        T: Send + 'static,
        F: FnOnce() -> T + Send + 'static,
    {
        let guard = self.track(name)?;
        Some(tokio::task::spawn_blocking(move || {
            let _guard = guard;
            operation()
        }))
    }

    /// Registers synchronous cancellation for workers that cannot await a Tokio signal.
    pub fn register_shutdown_hook(&self, hook: impl FnOnce() + Send + 'static) {
        let hook = {
            let mut state = self.inner.state.lock().unwrap_or_else(|poisoned| {
                log::error!("app supervisor mutex poisoned, recovering");
                poisoned.into_inner()
            });

            if state.shutdown_requested {
                Some(Box::new(hook) as ShutdownHook)
            } else {
                state.hooks.push(Box::new(hook));
                None
            }
        };

        if let Some(hook) = hook {
            hook();
        }
    }

    /// Wakes async subscribers and runs all registered blocking-worker cancellation hooks once.
    pub fn request_shutdown(&self) -> bool {
        let hooks = {
            let mut state = self.inner.state.lock().unwrap_or_else(|poisoned| {
                log::error!("app supervisor mutex poisoned, recovering");
                poisoned.into_inner()
            });

            if state.shutdown_requested {
                return false;
            }

            state.shutdown_requested = true;
            std::mem::take(&mut state.hooks)
        };

        self.inner.shutdown.send_replace(true);
        for hook in hooks {
            hook();
        }
        true
    }

    pub fn is_drained(&self) -> bool {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| {
                log::error!("app supervisor mutex poisoned, recovering");
                poisoned.into_inner()
            })
            .tasks
            .is_empty()
    }

    pub fn is_shutdown_complete(&self) -> bool {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .shutdown_complete
    }

    /// Allows the final exit request only after ingest and app-owned work have drained.
    pub fn complete_shutdown(&self) {
        let mut state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert!(state.shutdown_requested);
        if !state.tasks.is_empty() {
            log::error!(
                "app shutdown completed with background work still tracked: {:?}",
                state.tasks
            );
        }
        state.shutdown_complete = true;
    }

    /// Waits for accepted work to finish; slow native/IO work is named in the shutdown log.
    pub async fn drain(&self) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        loop {
            let completed = self.inner.completed.notified();
            tokio::pin!(completed);
            completed.as_mut().enable();
            if self.is_drained() {
                return;
            }

            if tokio::time::Instant::now() >= deadline {
                let state = self
                    .inner
                    .state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                log::error!(
                    "app shutdown drain timed out; continuing with background work: {:?}",
                    state.tasks
                );
                return;
            }

            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if tokio::time::timeout(remaining.min(Duration::from_secs(5)), completed)
                .await
                .is_err()
            {
                let state = self
                    .inner
                    .state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                log::warn!(
                    "app shutdown waiting for background work: {:?}",
                    state.tasks
                );
            }
        }
    }
}

impl Drop for TaskGuard {
    fn drop(&mut self) {
        let mut state = self
            .supervisor
            .inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| {
                log::error!("app supervisor mutex poisoned, recovering");
                poisoned.into_inner()
            });
        if let Some(count) = state.tasks.get_mut(self.name) {
            *count -= 1;
            if *count == 0 {
                state.tasks.remove(self.name);
            }
        }
        self.supervisor.inner.completed.notify_waiters();
    }
}

impl Default for AppSupervisor {
    fn default() -> Self {
        Self::new()
    }
}

impl ShutdownSignal {
    pub fn is_shutdown_requested(&self) -> bool {
        *self.receiver.borrow()
    }

    /// Resolves as soon as shutdown is requested, including when subscribed after shutdown.
    pub async fn cancelled(&mut self) {
        loop {
            if self.is_shutdown_requested() || self.receiver.changed().await.is_err() {
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    #[tokio::test]
    async fn shutdown_wakes_subscribers_and_runs_hooks_once() {
        let supervisor = AppSupervisor::new();
        let mut signal = supervisor.subscribe();
        let hook_calls = std::sync::Arc::new(AtomicUsize::new(0));
        let hook_calls_clone = hook_calls.clone();
        supervisor.register_shutdown_hook(move || {
            hook_calls_clone.fetch_add(1, Ordering::SeqCst);
        });

        let waiter = tokio::spawn(async move { signal.cancelled().await });
        supervisor.request_shutdown();
        supervisor.request_shutdown();
        waiter.await.unwrap();

        assert_eq!(hook_calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn drain_waits_for_tracked_work() {
        let supervisor = AppSupervisor::new();
        let task = supervisor.track("test-worker").unwrap();
        supervisor.request_shutdown();

        let drain = {
            let supervisor = supervisor.clone();
            tokio::spawn(async move { supervisor.drain().await })
        };
        assert!(!drain.is_finished());

        drop(task);
        drain.await.unwrap();
        assert!(supervisor.is_drained());
    }

    #[tokio::test]
    async fn shutdown_waits_for_each_concurrent_command_and_its_native_worker() {
        let supervisor = AppSupervisor::new();
        let first = supervisor.track("write").unwrap();
        let second = supervisor.track("write").unwrap();
        let worker = supervisor.track("copy-sound").unwrap();
        let shutdown = supervisor.subscribe();

        supervisor.request_shutdown();
        assert!(shutdown.is_shutdown_requested());
        assert!(supervisor.track("write").is_none());
        drop(first);
        drop(worker);
        assert!(!supervisor.is_drained());

        drop(second);
        supervisor.drain().await;
        assert!(supervisor.is_drained());
    }

    #[tokio::test]
    async fn drain_waits_for_blocking_work_after_its_async_caller_is_dropped() {
        let supervisor = AppSupervisor::new();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let caller = {
            let supervisor = supervisor.clone();
            tokio::spawn(async move {
                supervisor
                    .run_blocking("test-blocking-worker", move || {
                        let _ = started_tx.send(());
                        release_rx.recv().unwrap();
                    })
                    .await
                    .unwrap()
            })
        };

        started_rx.await.unwrap();
        caller.abort();
        assert!(matches!(caller.await, Err(error) if error.is_cancelled()));

        supervisor.request_shutdown();
        let drain = {
            let supervisor = supervisor.clone();
            tokio::spawn(async move { supervisor.drain().await })
        };
        tokio::task::yield_now().await;
        assert!(!drain.is_finished());

        release_tx.send(()).unwrap();
        drain.await.unwrap();
        assert!(supervisor.is_drained());
    }

    #[tokio::test]
    async fn blocking_work_is_rejected_after_shutdown_starts() {
        let supervisor = AppSupervisor::new();
        supervisor.request_shutdown();

        let result = supervisor.run_blocking("late-blocking-worker", || 42).await;

        assert!(matches!(result, Ok(None)));
        assert!(supervisor.is_drained());
    }

    #[tokio::test]
    async fn repeated_exit_requests_wait_for_explicit_shutdown_completion() {
        let supervisor = AppSupervisor::new();
        let task = supervisor.track("native-worker").unwrap();

        assert!(supervisor.request_shutdown());
        assert!(!supervisor.request_shutdown());
        assert!(supervisor.track("late-worker").is_none());
        assert!(!supervisor.is_shutdown_complete());

        drop(task);
        supervisor.drain().await;

        // Ingest may still own permits even after tracked workers have finished.
        assert!(!supervisor.is_shutdown_complete());
        supervisor.complete_shutdown();
        assert!(supervisor.is_shutdown_complete());
    }

    #[tokio::test]
    async fn cancellation_wakes_a_pending_operation_race() {
        let supervisor = AppSupervisor::new();
        let mut signal = supervisor.subscribe();
        let race =
            tokio::spawn(
                async move { race_cancelled(&mut signal, std::future::pending::<()>()).await },
            );

        supervisor.request_shutdown();

        assert_eq!(race.await.unwrap(), None);
    }

    #[test]
    fn shutdown_hook_registered_after_shutdown_runs_immediately() {
        let supervisor = AppSupervisor::new();
        let calls = std::sync::Arc::new(AtomicUsize::new(0));
        let calls_for_hook = calls.clone();
        supervisor.request_shutdown();
        supervisor.register_shutdown_hook(move || {
            calls_for_hook.fetch_add(1, Ordering::SeqCst);
        });

        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }
}
