import type { CSSProperties } from "react";
import type {
  ClipboardPreviewPayload,
  ClipboardPreviewRect,
  ClipboardPreviewState,
} from "@/commands";
import {
  PREVIEW_FILE_MORE_FOOTER_HEIGHT,
  PREVIEW_FILE_ROW_HEIGHT,
  PREVIEW_FILE_VERTICAL_PADDING,
  PREVIEW_PANEL_BORDER_TOTAL,
  PREVIEW_PANEL_GAP,
  PREVIEW_PANEL_HEADER_HEIGHT,
  PREVIEW_PANEL_IMAGE_PADDING_X,
  PREVIEW_PANEL_IMAGE_PADDING_Y,
  PREVIEW_PANEL_MARGIN,
  PREVIEW_PANEL_MIN_HEIGHT,
  PREVIEW_PANEL_WIDTH,
} from "./constants";
import type { PreviewMeasuredSize } from "./measurement";

/**
 * 非空文件列表按行计高，可用图片按原始宽高缩放，其余内容使用测量层尺寸。
 */
export function resolveEffectivePanelSize(
  layout: ClipboardPreviewState["layout"],
  measuredSize: PreviewMeasuredSize,
  payload: ClipboardPreviewPayload | null,
  loadedImageSize?: PreviewMeasuredSize,
): PreviewMeasuredSize {
  if (!payload) {
    return measuredSize;
  }

  if (payload.kind === "files" && payload.files.length > 0) {
    return resolveFilesPanelSize(
      layout,
      payload.files.length,
      payload.totalFiles,
    );
  }

  if (payload.kind !== "image" || !payload.imagePath || !payload.imageExists) {
    return measuredSize;
  }

  const size = storedImageSize(payload) ?? loadedImageSize;
  if (size) return resolveImagePanelSize(layout, size);

  // 未知尺寸的候选图在加载完成前占用最大面板，不挂载第二份图片。
  return payload.previewImageFile ? layout.panelRect : measuredSize;
}

/**
 * 旧记录可能只缺一个维度，不能把残留的单边尺寸与原图的自然尺寸混用。
 */
export function storedImageSize(payload: ClipboardPreviewPayload) {
  const { imageWidth: width, imageHeight: height } = payload;
  if (!width || !height || width <= 0 || height <= 0) return null;

  return { height, width };
}

/**
 * 用面板可用上限和 DPI 计算请求长边，避免图片加载后面板收缩改变请求 key。
 */
export function resolvePreviewImageEdge(
  panel: PreviewMeasuredSize,
  payload: ClipboardPreviewPayload | null,
  scaleFactor: number,
) {
  if (!payload?.previewImageFile) return void 0;

  const { width, height } = imageBounds({
    height: panel.height,
    width: resolvePanelWidth(panel.width),
  });
  const size = storedImageSize(payload);
  const edge = size
    ? Math.max(size.width, size.height) *
      Math.min(width / size.width, height / size.height, 1)
    : Math.max(width, height);
  return Math.ceil(edge * scaleFactor);
}

/**
 * 根据内容高度生成实际面板 rect，宽度固定并保留 Rust 给出的 placement 和可用区域。
 */
export function resolveDynamicPanelRect(
  layout: ClipboardPreviewState["layout"],
  measuredSize: PreviewMeasuredSize,
) {
  const width = resolvePanelWidth(layout.panelRect.width);
  const height = clamp(
    measuredSize.height,
    PREVIEW_PANEL_MIN_HEIGHT,
    layout.panelRect.height,
  );
  const raw = rawDynamicPanelRect(layout, width, height);

  return clampRect(raw, insetRect(layout.overlayRect, PREVIEW_PANEL_MARGIN));
}

/**
 * 让隐藏测量层使用和真实面板一致的固定宽度。
 */
export function resolveMeasurePanelStyle(
  layout: ClipboardPreviewState["layout"],
): CSSProperties {
  const width = resolvePanelWidth(layout.panelRect.width);

  return {
    maxWidth: width,
    minWidth: width,
    width,
  };
}

/**
 * 面板宽度受可用空间和设计上限约束，最小保留一个像素。
 */
function resolvePanelWidth(availableWidth: number) {
  return Math.max(1, Math.min(PREVIEW_PANEL_WIDTH, availableWidth));
}

/**
 * 按 placement 把动态面板仍放在列表项对应侧，并围绕 source 中线对齐。
 */
function rawDynamicPanelRect(
  layout: ClipboardPreviewState["layout"],
  width: number,
  height: number,
) {
  const sourceRect = layout.sourceRect;
  const centeredTop = sourceRect.top + sourceRect.height / 2 - height / 2;
  const centeredLeft = sourceRect.left + sourceRect.width / 2 - width / 2;

  switch (layout.placement) {
    case "right":
      return {
        height,
        left: sourceRect.left + sourceRect.width + PREVIEW_PANEL_GAP,
        top: centeredTop,
        width,
      };
    case "left":
      return {
        height,
        left: sourceRect.left - PREVIEW_PANEL_GAP - width,
        top: centeredTop,
        width,
      };
    case "bottom":
      return {
        height,
        left: centeredLeft,
        top: sourceRect.top + sourceRect.height + PREVIEW_PANEL_GAP,
        width,
      };
    case "top":
      return {
        height,
        left: centeredLeft,
        top: sourceRect.top - PREVIEW_PANEL_GAP - height,
        width,
      };
  }
}

/**
 * 按图片原始宽高、面板上限和固定内边距计算等比例展示尺寸。
 */
function resolveImagePanelSize(
  layout: ClipboardPreviewState["layout"],
  size: PreviewMeasuredSize,
): PreviewMeasuredSize {
  const { width: imageWidth, height: imageHeight } = size;
  const maxPanelWidth = resolvePanelWidth(layout.panelRect.width);
  const maxPanelHeight = layout.panelRect.height;
  const { width: maxImageWidth, height: maxImageHeight } = imageBounds({
    height: maxPanelHeight,
    width: maxPanelWidth,
  });
  const scale = Math.min(
    1,
    maxImageWidth / imageWidth,
    maxImageHeight / imageHeight,
  );

  return {
    height: clamp(
      Math.ceil(imageHeight * scale) +
        PREVIEW_PANEL_BORDER_TOTAL +
        PREVIEW_PANEL_HEADER_HEIGHT +
        PREVIEW_PANEL_IMAGE_PADDING_Y,
      PREVIEW_PANEL_MIN_HEIGHT,
      maxPanelHeight,
    ),
    width: maxPanelWidth,
  };
}

/**
 * 图片只占面板的内容区，去除标题、边框和内边距。
 */
function imageBounds(panel: PreviewMeasuredSize) {
  return {
    height: Math.max(
      1,
      panel.height -
        PREVIEW_PANEL_BORDER_TOTAL -
        PREVIEW_PANEL_HEADER_HEIGHT -
        PREVIEW_PANEL_IMAGE_PADDING_Y,
    ),
    width: Math.max(
      1,
      panel.width - PREVIEW_PANEL_BORDER_TOTAL - PREVIEW_PANEL_IMAGE_PADDING_X,
    ),
  };
}

/**
 * 文件 viewer 也走虚拟列表；尺寸只按已返回的行数和截断提示估算。
 */
function resolveFilesPanelSize(
  layout: ClipboardPreviewState["layout"],
  shownCount: number,
  totalCount: number,
): PreviewMeasuredSize {
  const maxPanelWidth = resolvePanelWidth(layout.panelRect.width);
  const maxPanelHeight = layout.panelRect.height;
  const contentHeight =
    shownCount * PREVIEW_FILE_ROW_HEIGHT +
    PREVIEW_FILE_VERTICAL_PADDING +
    (totalCount > shownCount ? PREVIEW_FILE_MORE_FOOTER_HEIGHT : 0);

  return {
    height: clamp(
      PREVIEW_PANEL_BORDER_TOTAL + PREVIEW_PANEL_HEADER_HEIGHT + contentHeight,
      PREVIEW_PANEL_MIN_HEIGHT,
      maxPanelHeight,
    ),
    width: maxPanelWidth,
  };
}

/**
 * 把 rect 限制在 bounds 内。
 */
function clampRect(rect: ClipboardPreviewRect, bounds: ClipboardPreviewRect) {
  const maxLeft = Math.max(bounds.left, rectRight(bounds) - rect.width);
  const maxTop = Math.max(bounds.top, rectBottom(bounds) - rect.height);

  return {
    height: rect.height,
    left: clamp(rect.left, bounds.left, maxLeft),
    top: clamp(rect.top, bounds.top, maxTop),
    width: rect.width,
  };
}

/**
 * 生成带安全边距的内部边界。
 */
function insetRect(rect: ClipboardPreviewRect, amount: number) {
  return {
    height: Math.max(1, rect.height - amount * 2),
    left: rect.left + amount,
    top: rect.top + amount,
    width: Math.max(1, rect.width - amount * 2),
  };
}

/**
 * 限制数值范围。
 */
function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

/**
 * 返回 rect 右边界。
 */
function rectRight(rect: { left: number; width: number }) {
  return rect.left + rect.width;
}

/**
 * 返回 rect 下边界。
 */
function rectBottom(rect: { top: number; height: number }) {
  return rect.top + rect.height;
}
