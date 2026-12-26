import { Spin } from "antd";
import { motion } from "motion/react";
import {
  type FC,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useSnapshot } from "valtio";
import {
  type ClipboardPreviewState,
  getClipboardPreviewState,
  setClipboardPreviewPanelHeight,
} from "@/commands";
import { TAURI_EVENT } from "@/constants/events";
import { WINDOW_LABEL } from "@/constants/windows";
import { useTauriListen } from "@/hooks/useTauriListen";
import { settingsState } from "@/stores/settings";
import type { WindowBeforeDestroyPayload } from "@/types/events";
import { cn } from "@/utils/cn";
import { log } from "@/utils/log";
import type {
  TextPreviewFallback,
  TextPreviewSelection,
} from "@/utils/textPreviewMode";
import {
  PreviewContent,
  PreviewHeader,
  PreviewTextMeasure,
} from "./components/PreviewContent";
import PreviewContentTransition from "./components/PreviewContentTransition";
import {
  PREVIEW_CONNECTOR_VARIANTS,
  PREVIEW_PANEL_TRANSITION,
  PREVIEW_PANEL_VARIANTS,
} from "./constants";
import { resolveConnector } from "./geometry";
import { usePreviewPayload, usePreviewRenderState } from "./hooks";
import {
  resolveDynamicPanelRect,
  resolveEffectivePanelSize,
  resolveMeasurePanelStyle,
  resolvePreviewImageEdge,
} from "./layout";
import { type PreviewMeasuredSize, useMeasuredPanelSize } from "./measurement";
import { usePreviewMotion } from "./motion";
import {
  resolveTextPresentation,
  type TextPresentation,
} from "./textPresentation";

const EMPTY_RECT = {
  height: 1,
  left: 0,
  top: 0,
  width: 1,
};
const EMPTY_POINT = { x: 0, y: 0 };
const EMPTY_CONNECTOR = {
  control1: EMPTY_POINT,
  control2: EMPTY_POINT,
  path: "M 0 0 C 0 0 0 0 0 0",
  source: EMPTY_POINT,
  sourceDot: EMPTY_POINT,
  sourceSide: "right",
  target: EMPTY_POINT,
  targetDot: EMPTY_POINT,
  targetSide: "left",
} as const;

/**
 * 系统级剪贴板预览窗口。
 * 透明 overlay 支持延迟预热和空闲销毁，按条目版本缓存内容并保留退出动画的最后一帧。
 */
const Preview: FC = () => {
  const settings = useSnapshot(settingsState);
  const defaultTextMode: TextPreviewSelection =
    settings.clipboard?.preview?.textMode === "auto" ? "auto" : "plainText";
  const [previewState, setPreviewState] =
    useState<ClipboardPreviewState | null>(null);
  const [payloadResetToken, setPayloadResetToken] = useState(0);
  const [loadedImageSize, setLoadedImageSize] = useState<
    (PreviewMeasuredSize & { key: string }) | null
  >(null);
  const [manualView, setManualView] = useState<{
    key: string;
    selection: TextPreviewSelection;
    minHeight: number;
  } | null>(null);
  const [failedView, setFailedView] = useState<{
    key: string;
    reason: TextPreviewFallback;
    selection: TextPreviewSelection;
  } | null>(null);
  const previewStateEventVersionRef = useRef(0);
  const previewListenerEventsRef = useRef(new Set<string>());
  const initialStateRequestStartedRef = useRef(false);
  const renderState = usePreviewRenderState(previewState);
  const visibleState = previewState ?? renderState;
  const { loadingItemId, payload } = usePreviewPayload(
    visibleState,
    payloadResetToken,
    previewState !== null,
  );
  const viewKey = visibleState
    ? `${visibleState.sessionId}:${visibleState.itemId}:${visibleState.itemUpdatedAt}`
    : "";
  const handleImageSize = useCallback(
    (size: PreviewMeasuredSize) => {
      setLoadedImageSize({ ...size, key: viewKey });
    },
    [viewKey],
  );
  const currentView = manualView?.key === viewKey ? manualView : null;
  const selection = currentView?.selection ?? defaultTextMode;
  const requestedPresentation = useMemo(() => {
    return resolveTextPresentation(payload, selection);
  }, [payload, selection]);
  const formatFailed =
    failedView?.key === viewKey && failedView.selection === selection;
  const presentation: TextPresentation | null =
    requestedPresentation?.selection && formatFailed
      ? {
          ...requestedPresentation,
          mode: "plainText",
          notice: failedView.reason,
        }
      : requestedPresentation;
  const textMode = presentation?.mode ?? "plainText";

  const measureRenderedBody = textMode !== "plainText";
  const { ref: panelMeasureRef, size: measuredPanelSize } =
    useMeasuredPanelSize(
      payload,
      visibleState?.layout.panelRect.width ?? 0,
      measureRenderedBody,
    );
  const active = previewState !== null;
  const effectivePanelSize = visibleState
    ? resolveEffectivePanelSize(
        visibleState.layout,
        measuredPanelSize,
        payload,
        loadedImageSize?.key === viewKey ? loadedImageSize : void 0,
      )
    : measuredPanelSize;
  const panelRect = visibleState
    ? resolveDynamicPanelRect(visibleState.layout, {
        ...effectivePanelSize,
        height: Math.max(
          effectivePanelSize.height,
          currentView?.minHeight ?? 0,
        ),
      })
    : EMPTY_RECT;
  const panelMeasureStyle = visibleState
    ? resolveMeasurePanelStyle(visibleState.layout)
    : void 0;
  const connector = visibleState
    ? resolveConnector(visibleState.layout.sourceRect, panelRect)
    : EMPTY_CONNECTOR;
  const motionLayout = usePreviewMotion(active, panelRect, connector);
  const requestId = previewState?.requestId;
  const sessionId = previewState?.sessionId;
  const height = panelRect.height;

  useLayoutEffect(() => {
    if (requestId === void 0 || sessionId === void 0) return;

    const reportHeight = async () => {
      try {
        await setClipboardPreviewPanelHeight(requestId, sessionId, height);
      } catch (error) {
        log.warn("update preview hit area failed", error);
      }
    };

    void reportHeight();
  }, [requestId, sessionId, height]);

  useLayoutEffect(() => {
    // 返回缓存条目或在退出动画内重开时，手选模式和格式化失败都不能沿用。
    if (manualView && manualView.key !== viewKey) setManualView(null);
    if (failedView && !formatFailed) setFailedView(null);
  }, [manualView, viewKey, failedView, formatFailed]);

  const handleRenderFailure = useCallback(
    (reason: TextPreviewFallback) => {
      setFailedView({ key: viewKey, reason, selection });
    },
    [viewKey, selection],
  );

  /**
   * 同一条目切换视图时保留已展开的高度，避免内容缩短后标题栏移出鼠标并触发悬停关闭。
   */
  const handleTextModeChange = useCallback(
    (mode: TextPreviewSelection) => {
      if (!viewKey) return;

      setFailedView(null);
      setManualView({ key: viewKey, minHeight: height, selection: mode });
    },
    [height, viewKey],
  );

  const handlePreviewUpdated = (event: {
    payload: ClipboardPreviewState | null;
  }) => {
    previewStateEventVersionRef.current += 1;
    setPreviewState(event.payload);
  };

  const loadInitialPreviewState = async () => {
    if (initialStateRequestStartedRef.current) return;

    initialStateRequestStartedRef.current = true;
    const requestVersion = previewStateEventVersionRef.current;

    try {
      const state = await getClipboardPreviewState();
      if (previewStateEventVersionRef.current !== requestVersion) return;

      setPreviewState(state);
    } catch (error) {
      log.error("load preview state failed", error);
    }
  };

  const handlePreviewListenerSettled = (event: string) => {
    previewListenerEventsRef.current.add(event);

    if (previewListenerEventsRef.current.size !== 2) return;

    void loadInitialPreviewState();
  };

  useTauriListen<ClipboardPreviewState | null>(
    TAURI_EVENT.PREVIEW_UPDATED,
    handlePreviewUpdated,
    handlePreviewListenerSettled,
  );

  const handleBeforeDestroy = (event: {
    payload: WindowBeforeDestroyPayload;
  }) => {
    if (event.payload.label !== WINDOW_LABEL.PREVIEW) return;

    previewStateEventVersionRef.current += 1;
    setPreviewState(null);
    setPayloadResetToken((current) => {
      return current + 1;
    });
  };

  useTauriListen<WindowBeforeDestroyPayload>(
    TAURI_EVENT.WINDOW_BEFORE_DESTROY,
    handleBeforeDestroy,
    handlePreviewListenerSettled,
  );

  if (!visibleState) {
    return <div className="fixed inset-0 overflow-hidden bg-transparent" />;
  }

  const isLoading = loadingItemId !== null;
  const headerProps = {
    compact: panelRect.width < 360,
    loading: isLoading,
    payload,
    presentation,
  };
  const { layout } = visibleState;

  return (
    <div className="fixed inset-0 overflow-hidden bg-transparent">
      <motion.svg
        animate={active ? "open" : "closed"}
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-10 overflow-visible"
        height="100%"
        initial="closed"
        role="presentation"
        transition={PREVIEW_PANEL_TRANSITION}
        variants={PREVIEW_CONNECTOR_VARIANTS}
        width="100%"
      >
        <motion.path
          className="stroke-ant-primary"
          d={motionLayout.path}
          fill="none"
          strokeLinecap="round"
          strokeWidth="2"
        />
        <motion.circle
          className="fill-ant-container stroke-ant-primary"
          cx={motionLayout.sourceDotX}
          cy={motionLayout.sourceDotY}
          r="4"
          strokeWidth="2.5"
        />
        <motion.circle
          className="fill-ant-container stroke-ant-primary"
          cx={motionLayout.targetDotX}
          cy={motionLayout.targetDotY}
          r="4"
          strokeWidth="2.5"
        />
      </motion.svg>

      {!measureRenderedBody && (
        <div
          aria-hidden="true"
          className="rounded-2 border-ant-border bg-ant-container pointer-events-none invisible absolute top-0 left-0 z-0 flex w-fit max-w-120 min-w-0 flex-col overflow-visible border shadow-lg"
          ref={panelMeasureRef}
          style={panelMeasureStyle}
        >
          <PreviewHeader {...headerProps} />

          {payload?.kind === "text" && payload.text ? (
            <PreviewTextMeasure
              maxPanelHeight={layout.panelRect.height}
              text={payload.text}
            />
          ) : (
            shouldRenderMeasuredContent(payload) && (
              <div className="min-h-0">
                <PreviewContent payload={payload} textMode={textMode} />
              </div>
            )
          )}
        </div>
      )}

      <motion.div
        animate={active ? "open" : "closed"}
        className="rounded-2 border-ant-border bg-ant-container absolute z-5 flex max-w-120 min-w-0 flex-col overflow-hidden border shadow-lg"
        initial="closed"
        style={motionLayout.panelStyle}
        transition={PREVIEW_PANEL_TRANSITION}
        variants={PREVIEW_PANEL_VARIANTS}
      >
        <PreviewContentTransition
          contentKey={viewKey}
          key={String(settings.clipboard.sensitive.redactSecrets)}
        >
          <PreviewHeader
            {...headerProps}
            onTextModeChange={handleTextModeChange}
          />

          <div
            className={cn("min-h-0 flex-1 overflow-hidden transition-opacity", {
              "opacity-60": isLoading && payload !== null,
            })}
          >
            <PreviewContent
              imageEdge={resolvePreviewImageEdge(
                layout.panelRect,
                payload,
                visibleState.scaleFactor,
              )}
              onImageSize={handleImageSize}
              onRenderFailure={handleRenderFailure}
              payload={payload}
              renderedBodyRef={measureRenderedBody ? panelMeasureRef : void 0}
              textMode={textMode}
            />
          </div>
        </PreviewContentTransition>

        {isLoading && (
          <div className="bg-ant-mask/10 pointer-events-none absolute inset-0 flex items-center justify-center">
            <Spin size="small" />
          </div>
        )}
      </motion.div>
    </div>
  );
};

function shouldRenderMeasuredContent(
  payload: ReturnType<typeof usePreviewPayload>["payload"],
) {
  if (!payload || payload.kind === "text") return true;
  if (payload.kind === "files") return payload.files.length === 0;
  if (payload.previewImageFile) return false;

  return (
    payload.kind === "image" &&
    (!payload.imageWidth ||
      !payload.imageHeight ||
      !payload.imagePath ||
      !payload.imageExists)
  );
}

export default Preview;
