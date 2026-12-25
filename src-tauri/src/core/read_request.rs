//! 只读 IPC 的协作取消。不会中断写事务或其他调用共用的连接。
use super::{AppError, Result};
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use uuid::Uuid;

#[derive(Default)]
struct Registry {
    closed: bool,
    active: HashMap<Uuid, ReadFlag>,
    early: VecDeque<Uuid>,
}

#[derive(Default)]
pub struct ReadRequests(Mutex<Registry>);

#[derive(Clone, Default)]
pub struct ReadFlag(Arc<AtomicBool>);

tokio::task_local! {
    static CURRENT: ReadFlag;
}

impl ReadFlag {
    pub fn current() -> Self {
        CURRENT.try_with(Clone::clone).unwrap_or_default()
    }

    pub fn cancelled(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }

    pub fn check(&self) -> Result<()> {
        if self.cancelled() {
            return Err(AppError::Clipboard("read cancelled".into()));
        }
        Ok(())
    }
}

struct Registration<'a> {
    reads: &'a ReadRequests,
    id: Uuid,
}

impl Drop for Registration<'_> {
    fn drop(&mut self) {
        let mut registry = self.reads.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(flag) = registry.active.remove(&self.id) {
            flag.0.store(true, Ordering::Relaxed);
        }
    }
}

impl ReadRequests {
    /// 同步取消命令有可能先于异步读取开始。只保留有限数量的早到或迟到通知。
    pub fn cancel(&self, id: Uuid) {
        let mut registry = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(flag) = registry.active.get(&id) {
            flag.0.store(true, Ordering::Relaxed);
        } else {
            if registry.early.len() >= 256 {
                registry.early.pop_front();
            }
            registry.early.push_back(id);
        }
    }

    pub fn cancel_all(&self) {
        let mut registry = self.0.lock().unwrap_or_else(|e| e.into_inner());
        registry.closed = true;
        for flag in registry.active.values() {
            flag.0.store(true, Ordering::Relaxed);
        }
    }

    /// 标记只在本次 IPC 的 future 内生效。阻塞线程显式持有克隆，调用方丢弃时也能观察取消。
    pub async fn run<T>(
        &self,
        id: Option<String>,
        work: impl Future<Output = Result<T>>,
    ) -> Result<T> {
        let id = match id {
            Some(id) => {
                Uuid::parse_str(&id).map_err(|_| AppError::Clipboard("invalid read id".into()))?
            }
            None => Uuid::new_v4(),
        };
        let flag = ReadFlag::default();
        {
            let mut registry = self.0.lock().unwrap_or_else(|e| e.into_inner());
            if registry.closed {
                return Err(AppError::Clipboard("application is shutting down".into()));
            }
            if let Some(index) = registry.early.iter().position(|key| *key == id) {
                registry.early.remove(index);
                return Err(AppError::Clipboard("read cancelled".into()));
            }
            if registry.active.contains_key(&id) {
                return Err(AppError::Clipboard("duplicate read id".into()));
            }
            registry.active.insert(id, flag.clone());
        }
        let _registration = Registration { reads: self, id };
        flag.check()?;
        let result = CURRENT.scope(flag.clone(), work).await;
        flag.check()?;
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn shutdown_rejects_late_registrations_and_cancels_unlabelled_reads() {
        let reads = ReadRequests::default();
        let result = reads
            .run(None, async {
                reads.cancel_all();
                assert!(ReadFlag::current().cancelled());
                Ok(())
            })
            .await;
        assert!(result.is_err());
        for id in [None, Some(Uuid::new_v4().to_string())] {
            let late: Result<()> = reads.run(id, async { panic!("late work") }).await;
            assert!(late.is_err());
        }
    }

    #[tokio::test]
    async fn early_cancel_does_not_start_work() {
        let reads = ReadRequests::default();
        let id = Uuid::new_v4();
        reads.cancel(id);
        let result: Result<()> = reads
            .run(Some(id.to_string()), async { panic!("unexpected work") })
            .await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn cancellation_is_scoped_and_releases_registration() {
        let reads = ReadRequests::default();
        let id = Uuid::new_v4();
        let result = reads
            .run(Some(id.to_string()), async {
                let flag = ReadFlag::current();
                reads.cancel(id);
                assert!(flag.cancelled());
                reads
                    .run(Some(Uuid::new_v4().to_string()), async {
                        ReadFlag::current().check()
                    })
                    .await
            })
            .await;
        assert!(result.is_err());
        assert!(reads.0.lock().unwrap().active.is_empty());
    }
}
