import { listen } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { proxy } from "valtio";

import {
  getWindowLifecycleSnapshot,
  type WindowLifecyclePhase,
} from "@/commands";
import { TAURI_EVENT } from "@/constants/events";
import type { WindowLifecycleEventPayload } from "@/types/events";
import { log } from "@/utils/log";

/**
 * 窗口生命周期阶段，与 Rust `LifecyclePhase` 一一对应（camelCase）。
 */
export type LifecyclePhase = WindowLifecyclePhase;

/**
 * 当前 WebView 的生命周期镜像。真相源在 Rust（`WindowLifecycleManager`）。
 *
 * 每个 WebView 只关心自身窗口的阶段，故事件订阅按 `label` 过滤；跨窗口的阶段不进本镜像。
 * 初值 `created` 仅占位，订阅后拉取 Rust 快照以补齐 WebView 重建前错过的状态。
 */
export const windowLifecycleState = proxy<{
  phase: LifecyclePhase;
  visible: boolean;
  generation: number;
}>({
  generation: 0,
  phase: "created",
  visible: false,
});

const currentLabel = getCurrentWebviewWindow().label;

/**
 * 启动期一次性订阅 `window://lifecycle`，只接收当前窗口的阶段更新。
 * 模块导入即开跑，单 WebView 内天然单例。快照请求期间到达的事件优先于快照。
 */
export const windowLifecycleReady: Promise<void> = (async () => {
  try {
    let observedEvents = 0;

    await listen<WindowLifecycleEventPayload>(
      TAURI_EVENT.WINDOW_LIFECYCLE,
      (event) => {
        const { generation, label, phase, visible } = event.payload;

        if (label !== currentLabel) return;

        observedEvents += 1;
        windowLifecycleState.generation = generation;
        windowLifecycleState.phase = phase;
        windowLifecycleState.visible = visible;
      },
    );

    const snapshotVersion = observedEvents;
    const snapshots = await getWindowLifecycleSnapshot();

    if (snapshotVersion !== observedEvents) return;

    const currentWindow = snapshots.find((snapshot) => {
      return snapshot.label === currentLabel;
    });

    if (!currentWindow) return;

    windowLifecycleState.generation = currentWindow.generation;
    windowLifecycleState.phase = currentWindow.phase;
    windowLifecycleState.visible = currentWindow.visible;
  } catch (error) {
    log.error("Failed to listen window lifecycle event", error);
  }
})();
