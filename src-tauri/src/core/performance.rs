//! 只汇总固定事件和结果，不持有剪贴板内容、路径、搜索词或 ID。
use std::collections::BTreeMap;
use std::sync::{LazyLock, Mutex};

#[derive(Default)]
struct Samples {
    count: u64,
    bins: BTreeMap<(&'static str, &'static str), [u64; 5]>,
}

static SAMPLES: LazyLock<Mutex<Samples>> = LazyLock::new(Mutex::default);

impl Samples {
    fn add(&mut self, event: &'static str, outcome: &'static str, elapsed_ms: u128) {
        let index = [10, 50, 100, 500].partition_point(|limit| elapsed_ms >= *limit);
        self.bins.entry((event, outcome)).or_default()[index] += 1;
        self.count += 1;
    }
}

/// 快路径也计入分母。每 100 个样本汇总一次，避免在 Release 逐条打印。
pub fn record(event: &'static str, outcome: &'static str, elapsed_ms: u128) {
    let mut samples = SAMPLES.lock().unwrap_or_else(|e| e.into_inner());
    samples.add(event, outcome, elapsed_ms);
    if samples.count >= 100 {
        drop(samples);
        flush();
    }
}

/// 关闭时在 supervisor 排空后输出最后一批。
pub fn flush() {
    let samples = std::mem::take(&mut *SAMPLES.lock().unwrap_or_else(|e| e.into_inner()));
    for ((event, outcome), bins) in samples.bins {
        log::info!(target:"performance", "{event} outcome={outcome} samples={} bins_ms=[0,10,50,100,500] counts={bins:?}",bins.iter().sum::<u64>());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn histogram_keeps_outcomes_separate_and_uses_inclusive_lower_bounds() {
        let mut samples = Samples::default();
        for elapsed in [0, 9, 10, 49, 50, 99, 100, 499, 500] {
            samples.add("capture", "empty", elapsed);
        }
        samples.add("capture", "failed", 1);
        assert_eq!(samples.bins[&("capture", "empty")], [2, 2, 2, 2, 1]);
        assert_eq!(samples.count, 10);
    }
}
