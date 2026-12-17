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
 * 可选回调在监听注册尝试结束后执行，供需要依赖订阅时序的初始化逻辑使用。
 */
export const useTauriListen = <T>(
  event: EventName,
  handler: EventCallback<T>,
  onListenSettled?: (event: EventName) => void,
) => {
  const unlistenRef = useRef<(() => void) | undefined>(void 0);
  const listenGenerationRef = useRef(0);
  const handlerRef = useRef(handler);
  const onListenSettledRef = useRef(onListenSettled);
  handlerRef.current = handler;
  onListenSettledRef.current = onListenSettled;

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
    } finally {
      if (listenGeneration === listenGenerationRef.current) {
        onListenSettledRef.current?.(event);
      }
    }
  });

  useUnmount(() => {
    listenGenerationRef.current += 1;
    unlistenRef.current?.();
    unlistenRef.current = void 0;
  });
};
