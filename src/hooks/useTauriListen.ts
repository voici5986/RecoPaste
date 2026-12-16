import {
  type EventCallback,
  type EventName,
  listen,
} from "@tauri-apps/api/event";
import { useMount, useUnmount } from "ahooks";
import { useRef } from "react";
import { log } from "@/utils/log";

/**
 * 订阅 Tauri 事件，组件卸载时自动取消监听。
 * 等价于 `listen(event, handler)` + cleanup，消除样板代码。
 */
export const useTauriListen = <T>(
  event: EventName,
  handler: EventCallback<T>,
) => {
  const unlistenRef = useRef<(() => void) | undefined>(void 0);
  const listenGenerationRef = useRef(0);
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useMount(async () => {
    const listenGeneration = ++listenGenerationRef.current;

    try {
      const unlisten = await listen<T>(event, (payload) => {
        handlerRef.current(payload);
      });

      if (listenGeneration !== listenGenerationRef.current) {
        unlisten();
        return;
      }

      unlistenRef.current = unlisten;
    } catch (error) {
      log.error(`Failed to listen tauri event: ${event}`, error);
    }
  });

  useUnmount(() => {
    listenGenerationRef.current += 1;
    unlistenRef.current?.();
    unlistenRef.current = void 0;
  });
};
