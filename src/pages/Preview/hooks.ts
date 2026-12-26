import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSnapshot } from "valtio";
import {
  type ClipboardPreviewPayload,
  type ClipboardPreviewState,
  getClipboardPreviewPayload,
} from "@/commands";
import { PREVIEW_TEXT_STATE } from "@/constants/preview";
import { settingsState } from "@/stores/settings";
import { log } from "@/utils/log";
import {
  peekCachedPayload,
  readCachedPayload,
  writeCachedPayload,
} from "./cache";
import { PREVIEW_EXIT_ANIMATION_MS } from "./constants";

/**
 * 保留退出动画期间的最后一帧 preview state，动画结束后再清空渲染树。
 */
export function usePreviewRenderState(
  previewState: ClipboardPreviewState | null,
) {
  const [renderState, setRenderState] = useState<ClipboardPreviewState | null>(
    null,
  );
  const lastActiveStateRef = useRef<ClipboardPreviewState | null>(null);

  useLayoutEffect(() => {
    if (previewState) {
      lastActiveStateRef.current = previewState;
      return;
    }

    const lastActiveState = lastActiveStateRef.current;
    if (!lastActiveState) return;

    setRenderState(lastActiveState);

    const timer = window.setTimeout(() => {
      lastActiveStateRef.current = null;
      setRenderState(null);
    }, PREVIEW_EXIT_ANIMATION_MS);

    return () => {
      window.clearTimeout(timer);
    };
  }, [previewState]);

  return previewState ?? lastActiveStateRef.current ?? renderState;
}

/**
 * 按预览状态加载 payload，并用 LRU cache 复用最近内容。
 */
export function usePreviewPayload(
  previewState: ClipboardPreviewState | null,
  resetToken = 0,
  active = true,
) {
  const [payloadResult, setPayloadResult] = useState<{
    itemId: string;
    itemUpdatedAt: string | null;
    requestId: number;
    redactSecrets: boolean;
    payload: ClipboardPreviewPayload | null;
  } | null>(null);
  const latestRequestIdRef = useRef(0);
  const cacheRef = useRef(new Map<string, ClipboardPreviewPayload>());
  const { clipboard } = useSnapshot(settingsState);
  const redactSecrets = clipboard.sensitive.redactSecrets;
  const itemId = previewState?.itemId ?? null;
  const itemUpdatedAt = previewState?.itemUpdatedAt ?? null;
  const requestId = previewState?.requestId ?? null;

  useLayoutEffect(() => {
    latestRequestIdRef.current = requestId ?? -1;
  }, [requestId]);

  const resultMatchesRequest =
    payloadResult?.itemId === itemId &&
    payloadResult.itemUpdatedAt === itemUpdatedAt &&
    payloadResult.requestId === requestId &&
    payloadResult.redactSecrets === redactSecrets;
  const cachedPayload = itemId
    ? peekCachedPayload(cacheRef.current, itemId, itemUpdatedAt, redactSecrets)
    : null;
  const payload = resultMatchesRequest ? payloadResult.payload : cachedPayload;
  const loadingItemId =
    active && itemId !== null && payload === null && !resultMatchesRequest
      ? itemId
      : null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: resetToken 是销毁前清缓存的纯触发器。
  useEffect(() => {
    cacheRef.current.clear();
    latestRequestIdRef.current += 1;
    setPayloadResult(null);
  }, [resetToken]);

  useEffect(() => {
    if (!active || itemId === null || requestId === null) {
      setPayloadResult((current) => {
        // 退出动画结束后 renderState 也会清空，释放未进入 LRU 的大正文。
        return itemId === null ||
          requestId === null ||
          current?.payload?.isSensitive
          ? null
          : current;
      });
      return;
    }

    const requestedItemId = itemId;
    const requestedRequestId = requestId;
    const controller = new AbortController();
    latestRequestIdRef.current = requestedRequestId;

    const cached = readCachedPayload(
      cacheRef.current,
      requestedItemId,
      itemUpdatedAt,
      redactSecrets,
    );
    if (cached) {
      setPayloadResult({
        itemId: requestedItemId,
        itemUpdatedAt,
        payload: cached,
        redactSecrets,
        requestId: requestedRequestId,
      });
      return;
    }

    setPayloadResult((current) => {
      return current?.itemId === itemId &&
        current.itemUpdatedAt === itemUpdatedAt &&
        current.requestId === requestId &&
        current.redactSecrets === redactSecrets
        ? current
        : null;
    });

    async function loadPayload() {
      try {
        const nextPayload = await getClipboardPreviewPayload(
          requestedItemId,
          controller.signal,
        );

        if (
          controller.signal.aborted ||
          latestRequestIdRef.current !== requestedRequestId
        ) {
          return;
        }

        if (
          !nextPayload ||
          nextPayload.id !== requestedItemId ||
          nextPayload.updatedAt !== itemUpdatedAt ||
          (nextPayload.kind === "text" &&
            nextPayload.isSensitive &&
            (nextPayload.textState === PREVIEW_TEXT_STATE.REDACTED) !==
              redactSecrets)
        ) {
          setPayloadResult({
            itemId: requestedItemId,
            itemUpdatedAt,
            payload: null,
            redactSecrets,
            requestId: requestedRequestId,
          });
          return;
        }

        writeCachedPayload(cacheRef.current, nextPayload, redactSecrets);
        setPayloadResult({
          itemId: requestedItemId,
          itemUpdatedAt,
          payload: nextPayload,
          redactSecrets,
          requestId: requestedRequestId,
        });
      } catch (error) {
        if (
          controller.signal.aborted ||
          latestRequestIdRef.current !== requestedRequestId
        ) {
          return;
        }

        if (!active) return;

        log.error("load preview payload failed", error);
        setPayloadResult({
          itemId: requestedItemId,
          itemUpdatedAt,
          payload: null,
          redactSecrets,
          requestId: requestedRequestId,
        });
      }
    }

    void loadPayload();

    return () => {
      controller.abort();
    };
  }, [active, itemId, itemUpdatedAt, requestId, redactSecrets]);

  return {
    loadingItemId,
    payload: !active && payload?.isSensitive ? null : payload,
  };
}
