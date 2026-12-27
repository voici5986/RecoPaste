import { describe, expect, test } from "vitest";
import type {
  ClipboardPreviewLayout,
  ClipboardPreviewPayload,
} from "@/commands";
import { PREVIEW_PANEL_WIDTH } from "@/pages/Preview/constants";
import {
  resolveDynamicPanelRect,
  resolveEffectivePanelSize,
  resolveMeasurePanelStyle,
  resolvePreviewImageEdge,
} from "@/pages/Preview/layout";
import { buildTextPreviewRows } from "@/pages/Preview/textRows";

const layout: ClipboardPreviewLayout = {
  overlayRect: { height: 900, left: 0, top: 0, width: 1600 },
  panelRect: { height: 600, left: 0, top: 0, width: 480 },
  placement: "right",
  sourceRect: { height: 28, left: 100, top: 100, width: 160 },
};

describe("clipboard preview layout", () => {
  test("keeps the preview panel width fixed for text content", () => {
    const size = resolveDynamicPanelRect(layout, { height: 244, width: 372 });

    expect(size.width).toBe(PREVIEW_PANEL_WIDTH);
  });

  test("uses the available width when the work area is narrower", () => {
    const narrowLayout = {
      ...layout,
      panelRect: { ...layout.panelRect, width: 360 },
    };
    const size = resolveDynamicPanelRect(narrowLayout, {
      height: 244,
      width: PREVIEW_PANEL_WIDTH,
    });

    expect(size.width).toBe(360);
  });
});

const payload: ClipboardPreviewPayload = {
  files: [],
  id: "preview",
  imageExists: false,
  imageHeight: 900,
  imagePath: "missing.png",
  imageWidth: 800,
  isSensitive: false,
  kind: "image",
  size: null,
  subKind: null,
  text: "",
  textCharCount: null,
  textState: null,
  totalFiles: 0,
  updatedAt: "",
};

test("uses the measured empty state for empty text and unavailable images with stored dimensions", () => {
  const measured = { height: 146, width: 480 };
  for (const item of [
    payload,
    { ...payload, imageExists: true, imagePath: null },
    { ...payload, kind: "text" as const },
  ]) {
    expect(resolveEffectivePanelSize(layout, measured, item)).toEqual(measured);
  }
  expect(
    resolveEffectivePanelSize(layout, measured, {
      ...payload,
      imageExists: true,
      imageHeight: 32,
      imageWidth: 32,
    }),
  ).toEqual({ height: 114, width: 480 });
});

test("独立图片预览按最终内容区和系统缩放请求长边，普通图和旧记录不重复解码", () => {
  const panel = layout.panelRect;
  const wide = {
    ...payload,
    imageExists: true,
    imageHeight: 2160,
    imageWidth: 3840,
    previewImageFile: "wide.png",
  };
  expect(resolvePreviewImageEdge(panel, payload, 2)).toBe(void 0);
  expect(resolvePreviewImageEdge(panel, wide, 1)).toBe(446);
  expect(resolvePreviewImageEdge(panel, wide, 2.25)).toBe(1004);
  const tall = { ...wide, imageHeight: 3840, imageWidth: 2160 };
  expect(resolvePreviewImageEdge(panel, tall, 1.5)).toBe(777);
  const unknown = { ...wide, imageHeight: null, imageWidth: null };
  expect(
    resolveEffectivePanelSize(layout, { height: 160, width: 320 }, unknown),
  ).toBe(panel);
  expect(resolvePreviewImageEdge(panel, unknown, 2)).toBe(1036);
});

test("keeps measured and visible panel widths identical", () => {
  for (const width of [280, 360, 480, 750]) {
    const current = { ...layout, panelRect: { ...layout.panelRect, width } };
    expect(resolveMeasurePanelStyle(current).width).toBe(
      resolveDynamicPanelRect(current, { height: 146, width: 1 }).width,
    );
  }
});

test("preserves whitespace, empty lines and Unicode at soft wrap boundaries", () => {
  expect(buildTextPreviewRows("a\t中\r\n\r最后\n")).toEqual([
    "a\t中",
    "",
    "最后",
    "",
  ]);
  const line = `${"x".repeat(511)}😀`;
  expect(buildTextPreviewRows(`${line}𠀀`)).toEqual([line, "𠀀"]);
  expect(buildTextPreviewRows("中".repeat(512))).toEqual(["中".repeat(512)]);
  expect(buildTextPreviewRows("😀".repeat(4096), 2)).toEqual([
    "😀".repeat(512),
    "😀".repeat(512),
  ]);
});

test("keeps long ASCII runs together and respects limits across CRLF and blank lines", () => {
  const block = "1".repeat(512);
  expect(buildTextPreviewRows("1".repeat(640))).toEqual([
    block,
    "1".repeat(128),
  ]);
  expect(buildTextPreviewRows(`${block}\r\n\r\nend`, 2)).toEqual([block, ""]);
  expect(buildTextPreviewRows(`${block}a\r\nend`, 2)).toEqual([block, "a"]);
  expect(buildTextPreviewRows("a\r\nb\r\nc", 0)).toEqual([]);
});

test("reserves both borders for scaled images and file rows", () => {
  const measured = { height: 184, width: 480 };
  expect(
    resolveEffectivePanelSize(layout, measured, {
      ...payload,
      imageExists: true,
      imageHeight: 400,
      imageWidth: 892,
    }).height,
  ).toBe(282);
  const files = { ...payload, kind: "files" as const };
  expect(resolveEffectivePanelSize(layout, measured, files)).toEqual(measured);
  const file = {
    exists: true,
    isDir: false,
    isImage: false,
    name: "x",
    path: "x",
    size: null,
  };
  expect(
    resolveEffectivePanelSize(layout, measured, {
      ...files,
      files: [file],
      totalFiles: 1,
    }).height,
  ).toBe(106);
});

test.each([360, 600, 720])(
  "长内容跟随面板上限 %i，短内容保留自然高度",
  (height) => {
    const current = { ...layout, panelRect: { ...layout.panelRect, height } };
    expect(
      resolveDynamicPanelRect(current, { height: 1400, width: 480 }).height,
    ).toBe(height);
    expect(
      resolveDynamicPanelRect(current, { height: 164, width: 480 }).height,
    ).toBe(164);
    expect(
      resolveEffectivePanelSize(
        current,
        { height: 100, width: 480 },
        {
          ...payload,
          imageExists: true,
          imageHeight: 2500,
        },
      ).height,
    ).toBe(height);
    const file = {
      exists: true,
      isDir: false,
      isImage: false,
      name: "x",
      path: "x",
      size: null,
    };
    expect(
      resolveEffectivePanelSize(
        current,
        { height: 100, width: 480 },
        {
          ...payload,
          files: Array(30).fill(file),
          kind: "files",
          totalFiles: 30,
        },
      ).height,
    ).toBe(height);
  },
);

test("局部窗口内重新测高时，四个方向仍按显示器边界避让", () => {
  for (const placement of ["right", "left", "bottom", "top"] as const) {
    for (const height of [96, 290, 600]) {
      const screen = {
        ...layout,
        placement,
        sourceRect: { height: 36, left: 900, top: 730, width: 245 },
      };
      const local = {
        ...screen,
        overlayRect: { ...screen.overlayRect, left: -280, top: -150 },
        sourceRect: { ...screen.sourceRect, left: 620, top: 580 },
      };
      const size = { height, width: 480 };
      const expected = resolveDynamicPanelRect(screen, size);
      expect(resolveDynamicPanelRect(local, size)).toEqual({
        ...expected,
        left: expected.left - 280,
        top: expected.top - 150,
      });
    }
  }
});
