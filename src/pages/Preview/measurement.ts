import {
  type RefCallback,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { ClipboardPreviewPayload } from "@/commands";
import { PREVIEW_PANEL_FALLBACK_SIZE } from "./constants";

export interface PreviewMeasuredSize {
  height: number;
  width: number;
}

export interface MeasuredPanelSizeState {
  ref: RefCallback<HTMLDivElement>;
  size: PreviewMeasuredSize;
}

/**
 * 监听隐藏测量层尺寸（包括字体替换和宽度变化引起的重排），并把内容自然尺寸同步给动态面板布局。
 */
export function useMeasuredPanelSize(
  payload: ClipboardPreviewPayload | null,
  width: number,
): MeasuredPanelSizeState {
  const nodeRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState<PreviewMeasuredSize>(
    PREVIEW_PANEL_FALLBACK_SIZE,
  );

  const ref = useCallback((nextNode: HTMLDivElement | null) => {
    nodeRef.current = nextNode;
    if (!nextNode) return;

    const node = nextNode;

    const observer = new ResizeObserver(() => {
      syncMeasuredPanelSize(node, setSize);
    });
    observer.observe(node);

    return () => {
      nodeRef.current = null;
      observer.disconnect();
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 内容和宽度提交后须在绘制前读取新布局。
  useLayoutEffect(() => {
    if (nodeRef.current) syncMeasuredPanelSize(nodeRef.current, setSize);
  }, [payload, width]);

  return { ref, size };
}

/**
 * 从测量节点读取自然尺寸，相同尺寸不触发 state 更新。
 */
function syncMeasuredPanelSize(
  node: HTMLDivElement,
  setSize: React.Dispatch<React.SetStateAction<PreviewMeasuredSize>>,
) {
  const rect = node.getBoundingClientRect();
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
