import { useMotionValue, useTransform } from "motion/react";
import { useLayoutEffect } from "react";
import { buildConnectorPath, type PreviewConnector } from "./geometry";

interface PreviewPanelRect {
  height: number;
  left: number;
  top: number;
  width: number;
}

/**
 * 直接应用最新预览布局，避免连续锚点更新时面板和连接线持续追赶目标。
 */
export function usePreviewMotion(
  active: boolean,
  panelRect: PreviewPanelRect,
  connector: PreviewConnector,
) {
  const panelX = useMotionValue(panelRect.left);
  const panelY = useMotionValue(panelRect.top);
  const panelWidth = useMotionValue(panelRect.width);
  const panelHeight = useMotionValue(panelRect.height);
  const sourceXValue = useMotionValue(connector.source.x);
  const sourceYValue = useMotionValue(connector.source.y);
  const targetXValue = useMotionValue(connector.target.x);
  const targetYValue = useMotionValue(connector.target.y);
  const sourceDotXValue = useMotionValue(connector.sourceDot.x);
  const sourceDotYValue = useMotionValue(connector.sourceDot.y);
  const targetDotXValue = useMotionValue(connector.targetDot.x);
  const targetDotYValue = useMotionValue(connector.targetDot.y);
  const control1X = useMotionValue(connector.control1.x);
  const control1Y = useMotionValue(connector.control1.y);
  const control2X = useMotionValue(connector.control2.x);
  const control2Y = useMotionValue(connector.control2.y);
  useLayoutEffect(() => {
    if (!active) return;

    const values = [
      [panelX, panelRect.left],
      [panelY, panelRect.top],
      [panelWidth, panelRect.width],
      [panelHeight, panelRect.height],
      [sourceXValue, connector.source.x],
      [sourceYValue, connector.source.y],
      [targetXValue, connector.target.x],
      [targetYValue, connector.target.y],
      [sourceDotXValue, connector.sourceDot.x],
      [sourceDotYValue, connector.sourceDot.y],
      [targetDotXValue, connector.targetDot.x],
      [targetDotYValue, connector.targetDot.y],
      [control1X, connector.control1.x],
      [control1Y, connector.control1.y],
      [control2X, connector.control2.x],
      [control2Y, connector.control2.y],
    ] as const;

    for (const [value, next] of values) {
      value.jump(next);
    }
  }, [
    active,
    connector.control1.x,
    connector.control1.y,
    connector.control2.x,
    connector.control2.y,
    connector.source.x,
    connector.source.y,
    connector.sourceDot.x,
    connector.sourceDot.y,
    connector.target.x,
    connector.target.y,
    connector.targetDot.x,
    connector.targetDot.y,
    control1X,
    control1Y,
    control2X,
    control2Y,
    panelHeight,
    panelRect.height,
    panelRect.left,
    panelRect.top,
    panelRect.width,
    panelWidth,
    panelX,
    panelY,
    sourceDotXValue,
    sourceDotYValue,
    sourceXValue,
    sourceYValue,
    targetDotXValue,
    targetDotYValue,
    targetXValue,
    targetYValue,
  ]);

  const path = useTransform(
    [
      sourceXValue,
      sourceYValue,
      control1X,
      control1Y,
      control2X,
      control2Y,
      targetXValue,
      targetYValue,
    ],
    ([sx, sy, c1xValue, c1yValue, c2xValue, c2yValue, tx, ty]) => {
      return buildConnectorPath(
        { x: toMotionNumber(sx), y: toMotionNumber(sy) },
        { x: toMotionNumber(c1xValue), y: toMotionNumber(c1yValue) },
        { x: toMotionNumber(c2xValue), y: toMotionNumber(c2yValue) },
        { x: toMotionNumber(tx), y: toMotionNumber(ty) },
      );
    },
  );

  return {
    panelStyle: {
      height: panelHeight,
      width: panelWidth,
      x: panelX,
      y: panelY,
    },
    path,
    sourceDotX: sourceDotXValue,
    sourceDotY: sourceDotYValue,
    sourceX: sourceXValue,
    sourceY: sourceYValue,
    targetDotX: targetDotXValue,
    targetDotY: targetDotYValue,
    targetX: targetXValue,
    targetY: targetYValue,
  };
}

/**
 * Motion 的多输入 transform 回调类型为 unknown，这里收窄为数值坐标。
 */
function toMotionNumber(value: unknown) {
  return typeof value === "number" ? value : 0;
}
