import { useEffect, useRef } from "react";
import { log } from "@/utils/log";

interface UseFirstVisibleMetricOptions {
  empty: boolean;
  hasFirstItem: boolean;
  ready: boolean;
  visible: boolean;
}

/** Records when a visible clipboard list has laid out its first row or empty state. */
export function useFirstVisibleMetric(options: UseFirstVisibleMetricOptions) {
  const { empty, hasFirstItem, ready, visible } = options;
  const startedAt = useRef<number | null>(null);
  const firstVisibleElementRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    startedAt.current = visible ? performance.now() : null;
  }, [visible]);

  useEffect(() => {
    if (!visible || !ready || (!empty && !hasFirstItem)) return;

    const started = startedAt.current;
    if (
      started === null ||
      typeof window.requestAnimationFrame !== "function"
    ) {
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      if (
        startedAt.current !== started ||
        !firstVisibleElementRef.current?.getClientRects().length
      ) {
        return;
      }

      startedAt.current = null;
      log.info("clipboard.first_visible_ms", {
        elapsedMs: Math.round(performance.now() - started),
        empty,
      });
    });

    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [empty, hasFirstItem, ready, visible]);

  return firstVisibleElementRef;
}
