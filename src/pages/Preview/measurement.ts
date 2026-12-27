import {
  type RefCallback,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { ClipboardPreviewPayload } from "@/commands";
import {
  PREVIEW_PANEL_BORDER_TOTAL,
  PREVIEW_PANEL_FALLBACK_SIZE,
  PREVIEW_PANEL_HEADER_HEIGHT,
} from "./constants";

export interface PreviewMeasuredSize {
  height: number;
  width: number;
}

export interface MeasuredPanelSizeState {
  ref: RefCallback<HTMLDivElement>;
  size: PreviewMeasuredSize;
}

/**
 * 格式化文本直接观察滚动区内正文的自然高度，避免同时挂载两份 Markdown 或代码 DOM。
 * 原文虚拟列表和空状态仍使用隐藏测量层。
 */
export function useMeasuredPanelSize(
  payload: ClipboardPreviewPayload | null,
  width: number,
  renderedBody = false,
): MeasuredPanelSizeState {
  const nodeRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState<PreviewMeasuredSize>(
    PREVIEW_PANEL_FALLBACK_SIZE,
  );

  const ref = useCallback(
    (nextNode: HTMLDivElement | null) => {
      nodeRef.current = nextNode;
      if (!nextNode) return;

      const node = nextNode;

      const observer = new ResizeObserver(() => {
        if (nodeRef.current === node)
          syncMeasuredPanelSize(node, setSize, renderedBody);
      });
      observer.observe(node);

      return () => {
        nodeRef.current = null;
        observer.disconnect();
      };
    },
    [renderedBody],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: 内容和宽度提交后须在绘制前读取新布局。
  useLayoutEffect(() => {
    if (nodeRef.current)
      syncMeasuredPanelSize(nodeRef.current, setSize, renderedBody);
  }, [payload, width, renderedBody]);

  return { ref, size };
}

/**
 * 从测量节点读取自然尺寸，相同尺寸不触发 state 更新。
 */
function syncMeasuredPanelSize(
  node: HTMLDivElement,
  setSize: React.Dispatch<React.SetStateAction<PreviewMeasuredSize>>,
  renderedBody: boolean,
) {
  // 可见面板有缩放动画。offsetHeight 不受祖先 transform 影响。
  const rect = renderedBody
    ? {
        height:
          node.offsetHeight +
          PREVIEW_PANEL_HEADER_HEIGHT +
          PREVIEW_PANEL_BORDER_TOTAL,
        width: node.offsetWidth + PREVIEW_PANEL_BORDER_TOTAL,
      }
    : node.getBoundingClientRect();
  const nextSize = {
    height: Math.ceil(rect.height),
    width: Math.ceil(rect.width),
  };

  setSize((currentSize) => {
    if (
      currentSize.height === nextSize.height &&
      currentSize.width === nextSize.width
    ) {
      return currentSize;
    }

    return nextSize;
  });
}
