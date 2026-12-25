import { useEventListener } from "ahooks";
import type { PointerEvent as ReactPointerEvent } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSnapshot } from "valtio";
import type { PreviewAnchorRect } from "@/commands";
import {
  isClipboardOrPreviewForeground,
  showClipboardPreview,
  updateClipboardPreviewPosition,
} from "@/commands";
import { TAURI_EVENT } from "@/constants/events";
import { useKeyboardEvent } from "@/hooks/useKeyboardEvent";
import { useTauriListen } from "@/hooks/useTauriListen";
import { useWindowLifecycle } from "@/hooks/useWindowLifecycle";
import { settingsState } from "@/stores/settings";
import { windowLifecycleState } from "@/stores/windowLifecycle";
import type { ClipboardItem } from "@/types/clipboard";
import { log } from "@/utils/log";
import { isPointerInsideVisibleElement } from "@/utils/pointer";
import {
  clearHoverTimer,
  closeClipboardPreviewSilently,
  HOVER_DELAY_MS,
  HOVER_HIDE_BUFFER_MS,
  isSpaceKey,
  type PreviewSession,
  type PreviewTrigger,
  type UseClipboardPreviewControllerOptions,
} from "./previewController";

const KEYBOARD_PREVIEW_MAX_FRAMES = 36;
const KEYBOARD_PREVIEW_STABLE_FRAMES = 2;
const KEYBOARD_PREVIEW_RECT_EPSILON = 0.5;

interface PreviewRectSnapshot {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface KeyboardPreviewTarget {
  frames: number;
  item: ClipboardItem;
  lastRect: PreviewRectSnapshot | null;
  stableFrames: number;
}

interface ShownPreviewIdentity {
  itemId: string;
  requestId: number;
  sessionId: number;
}

interface PreviewPointerPayload {
  inside: boolean;
  requestId: number;
  sessionId: number;
}

/**
 * 管理剪贴板预览的 hover / keyboard 生命周期和窗口隐藏兜底。
 */
export function useClipboardPreviewController(
  options: UseClipboardPreviewControllerOptions,
) {
  const {
    getActiveItem,
    getFallbackPreviewAnchor,
    itemElementMapRef,
    onHoverSelect,
    resolveActiveItem,
  } = options;
  const lifecycle = useWindowLifecycle();
  const previousWindowVisibleRef = useRef(lifecycle.visible);
  const [previewSession, setPreviewSession] = useState<PreviewSession | null>(
    null,
  );
  const hoverTimerRef = useRef<number | null>(null);
  const hoverHideTimerRef = useRef<number | null>(null);
  const pointerInPanelRef = useRef(false);
  const pendingPanelPointerRef = useRef<PreviewPointerPayload | null>(null);
  const previewSessionRef = useRef<PreviewSession | null>(null);
  const previewShownRef = useRef<ShownPreviewIdentity | null>(null);
  const previewSessionGenerationRef = useRef(0);
  const previewOpenRequestIdRef = useRef(0);
  const blurCheckRequestIdRef = useRef(0);
  const previewMoveFrameRef = useRef<number | null>(null);
  const previewMoveInFlightRef = useRef(false);
  const keyboardPreviewResolvePendingRef = useRef(false);
  const keyboardPreviewResolveTokenRef = useRef(0);
  const previewMoveTargetRef = useRef<{
    item: ClipboardItem;
    pointerY?: number;
  } | null>(null);
  const keyboardPreviewFrameRef = useRef<number | null>(null);
  const keyboardPreviewTargetRef = useRef<KeyboardPreviewTarget | null>(null);
  const pendingHoverTargetRef = useRef<{
    item: ClipboardItem;
    pointerY: number;
  } | null>(null);
  const settingsSnapshot = useSnapshot(settingsState);
  const previewSettings = settingsSnapshot.clipboard.preview;

  /**
   * 同步预览会话 state 与 ref，供 hover 定时器和快速切换时读取最新会话。
   */
  const commitPreviewSession = useCallback((session: PreviewSession | null) => {
    const previousSession = previewSessionRef.current;
    if (
      (previousSession === null) !== (session === null) ||
      (previousSession !== null &&
        session !== null &&
        previousSession.trigger !== session.trigger)
    ) {
      previewSessionGenerationRef.current += 1;
    }

    previewSessionRef.current = session;
    if (session?.itemId !== previousSession?.itemId) {
      pointerInPanelRef.current = false;
      pendingPanelPointerRef.current = null;
    }
    setPreviewSession(session);
  }, []);

  useEffect(() => {
    if (!previewSettings.hoverEnabled && previewSession?.trigger === "hover") {
      clearHoverTimer(hoverTimerRef);
      clearHoverTimer(hoverHideTimerRef);
      commitPreviewSession(null);
      closeClipboardPreviewSilently("hoverDisabled");
      return;
    }

    if (
      !previewSettings.spaceEnabled &&
      previewSession?.trigger === "keyboard"
    ) {
      clearHoverTimer(hoverTimerRef);
      clearHoverTimer(hoverHideTimerRef);
      commitPreviewSession(null);
      closeClipboardPreviewSilently("spaceDisabled");
    }
  }, [
    previewSettings.hoverEnabled,
    previewSettings.spaceEnabled,
    previewSession?.trigger,
    commitPreviewSession,
  ]);

  useEffect(() => {
    return () => {
      clearHoverTimer(hoverTimerRef);
      clearHoverTimer(hoverHideTimerRef);
      pendingHoverTargetRef.current = null;
      if (keyboardPreviewFrameRef.current !== null) {
        window.cancelAnimationFrame(keyboardPreviewFrameRef.current);
        keyboardPreviewFrameRef.current = null;
      }
      keyboardPreviewTargetRef.current = null;
      previewShownRef.current = null;
      if (previewMoveFrameRef.current !== null) {
        window.cancelAnimationFrame(previewMoveFrameRef.current);
        previewMoveFrameRef.current = null;
        previewMoveTargetRef.current = null;
      }
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 生命周期隐藏/休眠时取消预览定时器、动画帧和进行中的打开请求
  useEffect(() => {
    const wasVisible = previousWindowVisibleRef.current;
    previousWindowVisibleRef.current = lifecycle.visible;

    if (lifecycle.visible || (!wasVisible && lifecycle.phase !== "dormant")) {
      return;
    }

    closePreview(lifecycle.phase);
  }, [lifecycle.phase, lifecycle.visible]);

  const handleWindowBlur = async () => {
    if (keyboardPreviewResolvePendingRef.current) {
      keyboardPreviewResolveTokenRef.current += 1;
      keyboardPreviewResolvePendingRef.current = false;
    }

    if (!previewSessionRef.current) return;

    const previewSessionGeneration = previewSessionGenerationRef.current;
    const blurCheckRequestId = blurCheckRequestIdRef.current + 1;
    blurCheckRequestIdRef.current = blurCheckRequestId;

    try {
      const applicationWindowIsForeground =
        await isClipboardOrPreviewForeground();
      if (blurCheckRequestId !== blurCheckRequestIdRef.current) return;
      if (previewSessionGeneration !== previewSessionGenerationRef.current)
        return;
      if (applicationWindowIsForeground) return;
    } catch (error) {
      if (blurCheckRequestId !== blurCheckRequestIdRef.current) return;

      log.warn(
        "check clipboard or preview foreground after window blur failed",
        error,
      );
      return;
    }

    if (blurCheckRequestId !== blurCheckRequestIdRef.current) return;
    if (previewSessionGeneration !== previewSessionGenerationRef.current)
      return;
    if (!previewSessionRef.current) return;

    closePreview("windowBlur");
  };

  useEventListener("blur", handleWindowBlur, { target: window });

  const handleWindowResize = () => {
    closePreview("windowResize");
  };

  useEventListener("resize", handleWindowResize, { target: window });

  /**
   * 关闭预览窗口并清理本地预览会话。
   */
  const closePreview = (reason: string) => {
    keyboardPreviewResolveTokenRef.current += 1;
    keyboardPreviewResolvePendingRef.current = false;
    previewOpenRequestIdRef.current += 1;
    previewShownRef.current = null;
    cancelHoverPreview();
    cancelHoverHide();
    cancelPreviewMoveFrame();
    cancelKeyboardPreviewFrame();
    commitPreviewSession(null);
    closeClipboardPreviewSilently(reason);
  };

  /**
   * 卡片指针进入：keyboard 预览直接复用键盘重定向；hover 预览按延迟打开或重定向。
   */
  const handleItemPointerEnter = (
    item: ClipboardItem,
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    if (!windowLifecycleState.visible) return;

    const pointerY = event.clientY;

    pointerInPanelRef.current = false;
    onHoverSelect(item.id);

    if (previewSessionRef.current?.itemId !== item.id) {
      cancelPreviewMoveFrame();
    }

    if (previewSessionRef.current?.trigger === "keyboard") {
      cancelHoverPreview();
      cancelHoverHide();

      if (previewSessionRef.current.itemId === item.id) {
        cancelKeyboardPreviewFrame();
        return;
      }

      scheduleKeyboardPreviewMove(item);
      return;
    }
    if (!previewSettings.hoverEnabled) return;

    cancelHoverPreview();
    cancelHoverHide();
    pendingHoverTargetRef.current = { item, pointerY };

    if (previewSessionRef.current?.trigger === "hover") {
      if (previewSessionRef.current.itemId === item.id) return;

      void openPreviewForItem(item, "hover", pointerY);
      return;
    }

    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;

      if (!windowLifecycleState.visible) return;
      if (!settingsState.clipboard.preview.hoverEnabled) return;

      const target = pendingHoverTargetRef.current;

      if (!target || target.item.id !== item.id) return;

      void openPreviewForItem(target.item, "hover", target.pointerY);
    }, HOVER_DELAY_MS[previewSettings.hoverDelayMs]);
  };

  /**
   * Hover 预览打开后，同一卡片内移动鼠标会持续重定向锚点和预览卡片。
   */
  const handleItemPointerMove = (
    item: ClipboardItem,
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    if (!windowLifecycleState.visible) return;

    const pointerY = event.clientY;

    if (hoverTimerRef.current !== null) {
      pendingHoverTargetRef.current = { item, pointerY };
    }

    if (previewSessionRef.current?.trigger !== "hover") return;
    if (previewSessionRef.current.itemId !== item.id) return;

    previewMoveTargetRef.current = {
      item,
      pointerY,
    };
    requestPreviewMoveFrame();
  };

  /**
   * Hover 离开单个卡片时进入准备隐藏状态；进入新卡片会取消隐藏。
   */
  const handleItemPointerLeave = (
    item: ClipboardItem,
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    if (isPointerInsideItem(item.id, event.clientX, event.clientY)) return;

    scheduleHoverHide("itemPointerLeave");
  };

  /**
   * 指针离开列表区域时结束 hover preview，卡片间移动只做 retarget。
   */
  const handlePreviewAreaPointerLeave = (
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    const session = previewSessionRef.current;
    if (
      session?.trigger === "hover" &&
      isPointerInsideItem(session.itemId, event.clientX, event.clientY)
    ) {
      return;
    }

    scheduleHoverHide("hoverAreaLeave");
  };

  /**
   * 指针离开当前 document/window 时兜底关闭，避免 webview 边界漏掉元素级 leave。
   */
  const handleDocumentPointerOut = (event: PointerEvent) => {
    if (event.relatedTarget !== null) return;

    const session = previewSessionRef.current;
    if (
      session?.trigger === "hover" &&
      isPointerInsideItem(session.itemId, event.clientX, event.clientY)
    ) {
      return;
    }

    scheduleHoverHide("documentPointerOut");
  };

  useEventListener("pointerout", handleDocumentPointerOut, {
    target: document,
  });

  /**
   * 浏览器取消后续指针事件时关闭 hover preview，避免预览残留。
   */
  const handleDocumentPointerCancel = () => {
    scheduleHoverHide("documentPointerCancel");
  };

  useEventListener("pointercancel", handleDocumentPointerCancel, {
    target: document,
  });

  /**
   * Space 按下打开当前 active item；忽略重复 keydown，避免重复 IPC。
   */
  const handlePreviewSpaceDown = (event: KeyboardEvent) => {
    if (!windowLifecycleState.visible) return;

    event.preventDefault();

    if (!previewSettings.spaceEnabled) return;
    if (
      event.repeat &&
      (previewSessionRef.current?.trigger === "keyboard" ||
        keyboardPreviewResolvePendingRef.current)
    )
      return;

    cancelHoverPreview();
    cancelHoverHide();
    cancelPreviewMoveFrame();

    const resolveToken = keyboardPreviewResolveTokenRef.current + 1;
    keyboardPreviewResolveTokenRef.current = resolveToken;
    keyboardPreviewResolvePendingRef.current = true;

    /**
     * 按键松开或会话切换会使本次恢复失效，旧回执不能重开预览或清除新请求。
     */
    const openResolvedItem = async () => {
      try {
        const activeItem = getActiveItem();
        const resolvedItem = activeItem ?? (await resolveActiveItem());
        if (
          resolveToken !== keyboardPreviewResolveTokenRef.current ||
          !windowLifecycleState.visible ||
          !settingsState.clipboard.preview.spaceEnabled
        )
          return;
        if (resolvedItem) await openPreviewForItem(resolvedItem, "keyboard");
      } catch (error) {
        if (resolveToken === keyboardPreviewResolveTokenRef.current) {
          log.error("resolve keyboard preview failed", error);
        }
      } finally {
        if (resolveToken === keyboardPreviewResolveTokenRef.current) {
          keyboardPreviewResolvePendingRef.current = false;
        }
      }
    };
    void openResolvedItem();
  };

  /**
   * Space 松开关闭 keyboard preview。
   */
  const handlePreviewSpaceUp = (event: KeyboardEvent) => {
    if (!isSpaceKey(event)) return;

    event.preventDefault();

    keyboardPreviewResolveTokenRef.current += 1;
    keyboardPreviewResolvePendingRef.current = false;
    cancelKeyboardPreviewFrame();

    if (previewSessionRef.current?.trigger !== "keyboard") return;

    closePreview("spaceUp");
  };

  useKeyboardEvent("keyup", handlePreviewSpaceUp);

  /**
   * 方向键移动到新 active item 时同步 keyboard preview。
   */
  const handleKeyboardPreviewMove = (item: ClipboardItem) => {
    if (!windowLifecycleState.visible) return;

    if (previewSessionRef.current?.trigger !== "keyboard") return;

    scheduleKeyboardPreviewMove(item);
  };

  /**
   * 取消等待中的 hover preview。
   */
  const cancelHoverPreview = () => {
    clearHoverTimer(hoverTimerRef);
    pendingHoverTargetRef.current = null;
  };

  /**
   * 滚动列表时关闭 hover preview，保留 keyboard preview。
   */
  const closeHoverPreviewForScroll = () => {
    if (previewSession?.trigger === "hover") {
      closePreview("scroll");
      return;
    }

    cancelHoverPreview();
  };

  /**
   * 打开或重定向指定条目的预览 overlay。
   */
  const openPreviewForItem = async (
    item: ClipboardItem,
    trigger: PreviewTrigger,
    pointerY?: number,
  ) => {
    if (!windowLifecycleState.visible) return;

    const anchor = resolvePreviewAnchor(
      item.id,
      pointerY,
      trigger === "keyboard",
    );
    if (!anchor) return;

    const previousSession = previewSessionRef.current;
    const sameItemSession = previousSession?.itemId === item.id;
    let requestId = previewOpenRequestIdRef.current;

    if (!sameItemSession) {
      requestId += 1;
      previewOpenRequestIdRef.current = requestId;
      previewShownRef.current = null;
      cancelPreviewMoveFrame();
    }

    commitPreviewSession({ itemId: item.id, trigger });

    if (sameItemSession) {
      previewMoveTargetRef.current = { item, pointerY };
      requestPreviewMoveFrame();
      return;
    }

    try {
      if (!windowLifecycleState.visible) return;

      const state = await showClipboardPreview(item.id, anchor);

      if (requestId !== previewOpenRequestIdRef.current) return;
      if (!state || !windowLifecycleState.visible) {
        closePreview("previewShowSuppressed");
        return;
      }

      previewShownRef.current = {
        itemId: state.itemId,
        requestId: state.requestId,
        sessionId: state.sessionId,
      };
      const pendingPointer = pendingPanelPointerRef.current;
      pendingPanelPointerRef.current = null;
      if (pendingPointer) applyPreviewPointer(pendingPointer);
      requestPreviewMoveFrame();
    } catch (error) {
      if (requestId === previewOpenRequestIdRef.current) {
        log.error("show clipboard preview failed", { error, trigger });
        previewShownRef.current = null;
        cancelPreviewMoveFrame();
        commitPreviewSession(null);
        closeClipboardPreviewSilently("previewShowFailed");
      }
      return;
    }
  };

  /**
   * 取消等待中的 hover 隐藏缓冲。
   */
  const cancelHoverHide = () => {
    clearHoverTimer(hoverHideTimerRef);
  };

  /**
   * 结束 hover preview；keyboard preview 不受指针离开影响。
   */
  const closeHoverPreview = (reason: string) => {
    cancelHoverPreview();
    cancelHoverHide();

    if (previewSessionRef.current?.trigger !== "hover") return;

    closePreview(reason);
  };

  /**
   * 鼠标离开剪贴板项后进入准备隐藏状态，短时间内进入新项会取消隐藏。
   */
  const scheduleHoverHide = (reason: string) => {
    cancelHoverPreview();
    cancelHoverHide();

    if (
      previewSessionRef.current?.trigger !== "hover" ||
      pointerInPanelRef.current
    )
      return;

    hoverHideTimerRef.current = window.setTimeout(() => {
      hoverHideTimerRef.current = null;
      closeHoverPreview(reason);
    }, HOVER_HIDE_BUFFER_MS);
  };

  /**
   * 主窗口与预览是独立 WebView，面板进入事件需要抵消来源卡片的延迟隐藏。
   */
  const handlePreviewPointer = (event: { payload: PreviewPointerPayload }) => {
    if (previewSessionRef.current?.trigger !== "hover") return;

    // 原生窗口可能在 show 命令返回之前完成测量并上报首次命中。
    if (!previewShownRef.current) {
      pendingPanelPointerRef.current = event.payload;
      return;
    }

    applyPreviewPointer(event.payload);
  };

  function applyPreviewPointer(payload: PreviewPointerPayload) {
    const { inside, requestId, sessionId } = payload;
    const shown = previewShownRef.current;
    if (
      !shown ||
      shown.requestId !== requestId ||
      shown.sessionId !== sessionId
    )
      return;
    if (
      previewSessionRef.current?.trigger !== "hover" ||
      pointerInPanelRef.current === inside
    )
      return;

    pointerInPanelRef.current = inside;
    if (inside) {
      cancelHoverHide();
      return;
    }

    scheduleHoverHide("panelPointerLeave");
  }

  useTauriListen<PreviewPointerPayload>(
    TAURI_EVENT.PREVIEW_POINTER,
    handlePreviewPointer,
  );

  /**
   * 取消等待中的 mousemove retarget 帧。
   */
  function cancelPreviewMoveFrame() {
    if (previewMoveFrameRef.current !== null) {
      window.cancelAnimationFrame(previewMoveFrameRef.current);
      previewMoveFrameRef.current = null;
    }

    previewMoveTargetRef.current = null;
  }

  /**
   * 合并同一帧内的锚点变化，并串行发送位置命令，只保留在途期间的最新目标。
   */
  function requestPreviewMoveFrame() {
    if (previewMoveFrameRef.current !== null) return;
    if (previewMoveInFlightRef.current) return;

    previewMoveFrameRef.current = window.requestAnimationFrame(() => {
      previewMoveFrameRef.current = null;

      const target = previewMoveTargetRef.current;
      if (!target) return;
      const shown = previewShownRef.current;
      if (!shown || shown.itemId !== target.item.id) return;
      if (previewSessionRef.current?.itemId !== target.item.id) {
        previewMoveTargetRef.current = null;
        return;
      }

      previewMoveTargetRef.current = null;

      void sendPreviewPositionUpdate(target.item, shown, target.pointerY);
    });
  }

  /**
   * 将当前位置发送给 Rust；失败只记录日志，不影响已显示的预览。
   */
  async function sendPreviewPositionUpdate(
    item: ClipboardItem,
    shown: ShownPreviewIdentity,
    pointerY?: number,
  ) {
    const session = previewSessionRef.current;
    if (session?.itemId !== item.id) return;
    if (previewShownRef.current !== shown) return;

    const anchor = resolvePreviewAnchor(item.id, pointerY);
    if (!anchor) return;

    previewMoveInFlightRef.current = true;

    try {
      const applied = await updateClipboardPreviewPosition(
        item.id,
        shown.requestId,
        shown.sessionId,
        anchor,
      );
      if (!applied && previewShownRef.current === shown) {
        closePreview("previewPositionExpired");
      }
    } catch (error) {
      log.warn("update clipboard preview position failed", error);
    } finally {
      previewMoveInFlightRef.current = false;
      if (previewMoveTargetRef.current) requestPreviewMoveFrame();
    }
  }

  /**
   * 从列表项 DOMRect 构造预览命令使用的 anchor。
   */
  function resolvePreviewAnchor(
    itemId: string,
    pointerY?: number,
    allowFallback = false,
  ): PreviewAnchorRect | null {
    const rect = itemElementMapRef.current.get(itemId)?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      if (!allowFallback) return null;

      return getFallbackPreviewAnchor(pointerY);
    }

    return {
      height: rect.height,
      left: rect.left,
      pointerY,
      top: rect.top,
      width: rect.width,
    };
  }

  /**
   * 方向键会先触发虚拟列表滚动，等待目标卡片位置稳定后再重定向预览。
   */
  function scheduleKeyboardPreviewMove(item: ClipboardItem) {
    cancelKeyboardPreviewFrame();
    keyboardPreviewTargetRef.current = {
      frames: 0,
      item,
      lastRect: null,
      stableFrames: 0,
    };
    requestKeyboardPreviewFrame();
  }

  /**
   * 请求下一帧键盘预览位置采样。
   */
  function requestKeyboardPreviewFrame() {
    keyboardPreviewFrameRef.current = window.requestAnimationFrame(
      handleKeyboardPreviewFrame,
    );
  }

  /**
   * 等待目标卡片 DOMRect 在滚动后稳定，再用最新位置打开预览。
   */
  function handleKeyboardPreviewFrame() {
    keyboardPreviewFrameRef.current = null;

    const target = keyboardPreviewTargetRef.current;

    if (!target) return;

    if (previewSessionRef.current?.trigger !== "keyboard") {
      keyboardPreviewTargetRef.current = null;
      return;
    }

    target.frames += 1;

    const rect = resolveItemRect(target.item.id);

    if (!rect) {
      retryKeyboardPreviewFrame(target);
      return;
    }

    if (
      target.lastRect &&
      isPreviewRectStable(target.lastRect, rect, KEYBOARD_PREVIEW_RECT_EPSILON)
    ) {
      target.stableFrames += 1;
    } else {
      target.stableFrames = 0;
    }

    target.lastRect = rect;

    if (
      target.stableFrames >= KEYBOARD_PREVIEW_STABLE_FRAMES ||
      target.frames >= KEYBOARD_PREVIEW_MAX_FRAMES
    ) {
      keyboardPreviewTargetRef.current = null;
      void openPreviewForItem(target.item, "keyboard");
      return;
    }

    requestKeyboardPreviewFrame();
  }

  /**
   * 目标卡片尚未挂载或滚动仍在进行时继续等待，超过上限后放弃旧目标。
   */
  function retryKeyboardPreviewFrame(target: KeyboardPreviewTarget) {
    if (target.frames >= KEYBOARD_PREVIEW_MAX_FRAMES) {
      keyboardPreviewTargetRef.current = null;
      return;
    }

    requestKeyboardPreviewFrame();
  }

  /**
   * 取消等待中的键盘预览位置采样。
   */
  function cancelKeyboardPreviewFrame() {
    if (keyboardPreviewFrameRef.current !== null) {
      window.cancelAnimationFrame(keyboardPreviewFrameRef.current);
      keyboardPreviewFrameRef.current = null;
    }

    keyboardPreviewTargetRef.current = null;
  }

  /**
   * 读取列表项当前 DOMRect，并转成可比较的普通对象。
   */
  function resolveItemRect(id: string): PreviewRectSnapshot | null {
    const element = itemElementMapRef.current.get(id);
    const rect = element?.getBoundingClientRect();

    if (!rect || rect.width <= 0 || rect.height <= 0) return null;

    return {
      height: rect.height,
      left: rect.left,
      top: rect.top,
      width: rect.width,
    };
  }

  /**
   * 原生预览 overlay 偶尔会在指针仍位于来源卡片可见区域时触发 leave。
   */
  function isPointerInsideItem(id: string, x: number, y: number) {
    const element = itemElementMapRef.current.get(id);
    if (!element) return false;

    return isPointerInsideVisibleElement(element, x, y);
  }

  return {
    closeHoverPreviewForScroll,
    closePreview,
    handleItemPointerEnter,
    handleItemPointerLeave,
    handleItemPointerMove,
    handleKeyboardPreviewMove,
    handlePreviewAreaPointerLeave,
    handlePreviewSpaceDown,
    previewSession,
  };
}

/**
 * 判断两帧 DOMRect 是否已经稳定，避免 smooth scroll 中途采样旧坐标。
 */
function isPreviewRectStable(
  prev: PreviewRectSnapshot,
  next: PreviewRectSnapshot,
  epsilon: number,
) {
  return (
    Math.abs(prev.left - next.left) <= epsilon &&
    Math.abs(prev.top - next.top) <= epsilon &&
    Math.abs(prev.width - next.width) <= epsilon &&
    Math.abs(prev.height - next.height) <= epsilon
  );
}

/**
 * 判断 Space 键。
 */
export { isSpaceKey } from "./previewController";
