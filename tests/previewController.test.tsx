import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as commands from "@/commands";
import { HOVER_HIDE_BUFFER_MS } from "@/pages/Clipboard/hooks/previewController";
import { useClipboardPreviewController } from "@/pages/Clipboard/hooks/useClipboardPreviewController";
import { settingsState } from "@/stores/settings";
import { windowLifecycleState } from "@/stores/windowLifecycle";
import type { ClipboardItem } from "@/types/clipboard";
import { log } from "@/utils/log";
import { deferred } from "./deferred";

const mocks = vi.hoisted(() => {
  return {
    lifecycle: { generation: 1, phase: "visible", visible: true },
    listeners: new Map<string, (event: { payload: unknown }) => void>(),
  };
});

vi.mock("@/commands", () => {
  return {
    closeClipboardPreview: vi.fn(async () => {}),
    isClipboardOrPreviewForeground: vi.fn(async () => false),
    showClipboardPreview: vi.fn(async () => ({})),
  };
});

vi.mock("@/utils/log", () => {
  return { log: { error: vi.fn(), warn: vi.fn() } };
});

vi.mock("@/stores/settings", async () => {
  const { proxy } = await import("valtio");

  return {
    settingsState: proxy({
      clipboard: {
        preview: {
          hoverDelayMs: "ms300",
          hoverEnabled: true,
          spaceEnabled: true,
        },
      },
    }),
  };
});

vi.mock("@/stores/windowLifecycle", async () => {
  const { proxy } = await import("valtio");

  return {
    windowLifecycleState: proxy({
      generation: 1,
      phase: "visible",
      visible: true,
    }),
  };
});

vi.mock("@/hooks/useWindowLifecycle", () => {
  return { useWindowLifecycle: () => mocks.lifecycle };
});

vi.mock("@tauri-apps/api/event", () => {
  return {
    listen: vi.fn(
      async (event: string, handler: (event: { payload: unknown }) => void) => {
        mocks.listeners.set(event, handler);

        return () => {
          mocks.listeners.delete(event);
        };
      },
    ),
  };
});

vi.mock("@tauri-apps/api/webviewWindow", () => {
  return {
    getCurrentWebviewWindow: () => ({ label: "clipboard" }),
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const item = { id: "item-1" } as ClipboardItem;
const secondItem = { id: "item-2" } as ClipboardItem;
const closeClipboardPreview = vi.mocked(commands.closeClipboardPreview);
const isClipboardOrPreviewForeground = vi.mocked(
  commands.isClipboardOrPreviewForeground,
);
const showClipboardPreview = vi.mocked(commands.showClipboardPreview);
let controller: ReturnType<typeof useClipboardPreviewController>;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let itemElementMap: Map<string, HTMLDivElement>;
let itemElement: HTMLDivElement;
let itemRect: DOMRect;

function Probe() {
  const itemElementMapRef = useRef(itemElementMap);
  controller = useClipboardPreviewController({
    getActiveItem: () => item,
    itemElementMapRef,
    onHoverSelect: () => {},
  });

  return null;
}

async function openHoverPreview() {
  await act(async () => {
    controller.handleItemPointerEnter(item, {
      clientY: 120,
    } as React.PointerEvent<HTMLDivElement>);
    vi.advanceTimersByTime(300);
  });

  expect(showClipboardPreview).toHaveBeenCalledTimes(1);
  expect(controller.previewSession).toEqual({
    itemId: item.id,
    trigger: "hover",
  });
}

beforeEach(async () => {
  vi.useFakeTimers();
  mocks.listeners.clear();
  mocks.lifecycle.visible = true;
  mocks.lifecycle.phase = "visible";
  windowLifecycleState.visible = true;
  windowLifecycleState.phase = "visible";
  Object.assign(settingsState.clipboard.preview, {
    hoverDelayMs: "ms300",
    hoverEnabled: true,
    spaceEnabled: true,
  });
  closeClipboardPreview.mockReset().mockResolvedValue();
  isClipboardOrPreviewForeground.mockReset().mockResolvedValue(false);
  showClipboardPreview.mockReset().mockResolvedValue({} as never);
  itemElementMap = new Map();
  itemRect = {
    bottom: 140,
    height: 40,
    left: 10,
    right: 310,
    toJSON: () => ({}),
    top: 100,
    width: 300,
    x: 10,
    y: 100,
  } as DOMRect;
  itemElement = document.createElement("div");
  itemElement.getBoundingClientRect = () => itemRect;
  itemElementMap.set(item.id, itemElement);
  const secondItemElement = document.createElement("div");
  secondItemElement.getBoundingClientRect = () => itemRect;
  itemElementMap.set(secondItem.id, secondItemElement);
  container = document.createElement("div");
  root = createRoot(container);

  await act(async () => {
    root.render(createElement(Probe));
  });
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });

  vi.clearAllTimers();
  vi.useRealTimers();
});

test("hover 打开后 window blur 时预览窗口仍在前台则保留预览", async () => {
  await openHoverPreview();
  isClipboardOrPreviewForeground.mockResolvedValue(true);

  await act(async () => {
    window.dispatchEvent(new Event("blur"));
  });

  expect(isClipboardOrPreviewForeground).toHaveBeenCalledTimes(1);
  expect(closeClipboardPreview).not.toHaveBeenCalled();
  expect(controller.previewSession).toEqual({
    itemId: item.id,
    trigger: "hover",
  });
});

test("hover 打开后 window blur 时预览窗口不在前台则关闭预览", async () => {
  await openHoverPreview();
  isClipboardOrPreviewForeground.mockResolvedValue(false);

  await act(async () => {
    window.dispatchEvent(new Event("blur"));
  });

  expect(isClipboardOrPreviewForeground).toHaveBeenCalledTimes(1);
  expect(closeClipboardPreview).toHaveBeenCalledTimes(1);
  expect(controller.previewSession).toBeNull();
});

test("blur 查询期间 hover 重定向改变打开 requestId 仍会关闭后台预览", async () => {
  await openHoverPreview();
  const foregroundCheck = deferred<boolean>();
  isClipboardOrPreviewForeground.mockReturnValue(foregroundCheck.promise);

  await act(async () => {
    window.dispatchEvent(new Event("blur"));
    controller.handleItemPointerEnter(secondItem, {
      clientY: 125,
    } as React.PointerEvent<HTMLDivElement>);
  });

  expect(showClipboardPreview).toHaveBeenCalledTimes(2);

  await act(async () => {
    foregroundCheck.resolve(false);
  });

  expect(closeClipboardPreview).toHaveBeenCalledTimes(1);
  expect(controller.previewSession).toBeNull();
});

test("blur 查询期间结束并重新打开的预览会忽略旧查询结果", async () => {
  await openHoverPreview();
  const foregroundCheck = deferred<boolean>();
  isClipboardOrPreviewForeground.mockReturnValue(foregroundCheck.promise);

  await act(async () => {
    window.dispatchEvent(new Event("blur"));
    controller.closePreview("testClose");
    controller.handleItemPointerEnter(item, {
      clientY: 120,
    } as React.PointerEvent<HTMLDivElement>);
    vi.advanceTimersByTime(300);
  });

  expect(showClipboardPreview).toHaveBeenCalledTimes(2);
  expect(controller.previewSession).toEqual({
    itemId: item.id,
    trigger: "hover",
  });

  await act(async () => {
    foregroundCheck.resolve(false);
  });

  expect(closeClipboardPreview).toHaveBeenCalledTimes(1);
  expect(controller.previewSession).toEqual({
    itemId: item.id,
    trigger: "hover",
  });
});

test("blur 前景查询失败时保留预览并记录警告", async () => {
  await openHoverPreview();
  isClipboardOrPreviewForeground.mockRejectedValue(new Error("IPC failed"));

  await act(async () => {
    window.dispatchEvent(new Event("blur"));
  });

  expect(closeClipboardPreview).not.toHaveBeenCalled();
  expect(controller.previewSession).toEqual({
    itemId: item.id,
    trigger: "hover",
  });
  expect(log.warn).toHaveBeenCalledWith(
    "check clipboard or preview foreground after window blur failed",
    expect.any(Error),
  );
});

test("并发 blur 只允许最后一次前景查询决定是否关闭", async () => {
  await openHoverPreview();
  const earlierCheck = deferred<boolean>();
  const laterCheck = deferred<boolean>();
  isClipboardOrPreviewForeground
    .mockReturnValueOnce(earlierCheck.promise)
    .mockReturnValueOnce(laterCheck.promise);

  await act(async () => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("blur"));
    laterCheck.resolve(true);
    earlierCheck.resolve(false);
  });

  expect(closeClipboardPreview).not.toHaveBeenCalled();
  expect(controller.previewSession).not.toBeNull();
});

test("较早 blur 的前台结果不能覆盖较晚 blur 的关闭决定", async () => {
  await openHoverPreview();
  const earlierCheck = deferred<boolean>();
  const laterCheck = deferred<boolean>();
  isClipboardOrPreviewForeground
    .mockReturnValueOnce(earlierCheck.promise)
    .mockReturnValueOnce(laterCheck.promise);

  await act(async () => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("blur"));
    laterCheck.resolve(false);
  });

  expect(closeClipboardPreview).toHaveBeenCalledTimes(1);
  expect(controller.previewSession).toBeNull();

  await act(async () => {
    earlierCheck.resolve(true);
  });

  expect(closeClipboardPreview).toHaveBeenCalledTimes(1);
  expect(controller.previewSession).toBeNull();
});

test("鼠标静止停留时不会被前端定时关闭", async () => {
  await openHoverPreview();

  await act(async () => {
    vi.advanceTimersByTime(10_000);
  });

  expect(closeClipboardPreview).not.toHaveBeenCalled();
  expect(controller.previewSession).toEqual({
    itemId: item.id,
    trigger: "hover",
  });
});

test("document pointerout 的 relatedTarget 为 null 时在 240ms 关闭预览", async () => {
  await openHoverPreview();
  const pointerOut = new Event("pointerout");
  Object.defineProperties(pointerOut, {
    clientX: { value: 400 },
    clientY: { value: 160 },
    relatedTarget: { value: null },
  });

  await act(async () => {
    document.dispatchEvent(pointerOut);
    vi.advanceTimersByTime(HOVER_HIDE_BUFFER_MS - 1);
  });

  expect(closeClipboardPreview).not.toHaveBeenCalled();

  await act(async () => {
    vi.advanceTimersByTime(1);
  });

  expect(closeClipboardPreview).toHaveBeenCalledTimes(1);
  expect(controller.previewSession).toBeNull();
});

test("卡片内的 document pointerout 不关闭 hover 预览", async () => {
  await openHoverPreview();
  const pointerOut = new Event("pointerout");
  Object.defineProperties(pointerOut, {
    clientX: { value: 50 },
    clientY: { value: 120 },
    relatedTarget: { value: null },
  });

  await act(async () => {
    document.dispatchEvent(pointerOut);
    vi.advanceTimersByTime(HOVER_HIDE_BUFFER_MS);
  });

  expect(closeClipboardPreview).not.toHaveBeenCalled();
  expect(controller.previewSession).toEqual({
    itemId: item.id,
    trigger: "hover",
  });
});

test("指针仍在来源卡片内时 pointerleave 不关闭 hover 预览", async () => {
  await openHoverPreview();

  await act(async () => {
    controller.handleItemPointerLeave(item, {
      clientX: 50,
      clientY: 120,
    } as React.PointerEvent<HTMLDivElement>);
    vi.advanceTimersByTime(HOVER_HIDE_BUFFER_MS);
  });

  expect(closeClipboardPreview).not.toHaveBeenCalled();
  expect(controller.previewSession).toEqual({
    itemId: item.id,
    trigger: "hover",
  });
});

test("列表区域 pointerleave 时指针仍在来源卡片内会忽略隐藏", async () => {
  await openHoverPreview();

  await act(async () => {
    controller.handlePreviewAreaPointerLeave({
      clientX: 50,
      clientY: 120,
    } as React.PointerEvent<HTMLDivElement>);
    vi.advanceTimersByTime(HOVER_HIDE_BUFFER_MS);
  });

  expect(closeClipboardPreview).not.toHaveBeenCalled();
  expect(controller.previewSession).toEqual({
    itemId: item.id,
    trigger: "hover",
  });
});

test.each(["item", "preview area", "document"] as const)(
  "%s leave 不会因裁剪卡片的完整矩形而误判指针仍在卡片内",
  async (source) => {
    itemRect = {
      bottom: window.innerHeight + 40,
      height: 100,
      left: 10,
      right: 310,
      toJSON: () => ({}),
      top: window.innerHeight - 60,
      width: 300,
      x: 10,
      y: window.innerHeight - 60,
    } as DOMRect;
    await openHoverPreview();
    const pointerY = window.innerHeight + 10;

    await act(async () => {
      if (source === "item") {
        controller.handleItemPointerLeave(item, {
          clientX: 50,
          clientY: pointerY,
        } as React.PointerEvent<HTMLDivElement>);
      } else if (source === "preview area") {
        controller.handlePreviewAreaPointerLeave({
          clientX: 50,
          clientY: pointerY,
        } as React.PointerEvent<HTMLDivElement>);
      } else {
        const pointerOut = new Event("pointerout");
        Object.defineProperties(pointerOut, {
          clientX: { value: 50 },
          clientY: { value: pointerY },
          relatedTarget: { value: null },
        });
        document.dispatchEvent(pointerOut);
      }

      vi.advanceTimersByTime(HOVER_HIDE_BUFFER_MS);
    });

    expect(closeClipboardPreview).toHaveBeenCalledTimes(1);
    expect(controller.previewSession).toBeNull();
  },
);

test("pointerout 后同卡片 pointermove 不取消既有 hide timer", async () => {
  await openHoverPreview();
  const pointerOut = new Event("pointerout");
  Object.defineProperties(pointerOut, {
    clientX: { value: 400 },
    clientY: { value: 160 },
    relatedTarget: { value: null },
  });

  await act(async () => {
    document.dispatchEvent(pointerOut);
    controller.handleItemPointerMove(item, {
      clientY: 125,
    } as React.PointerEvent<HTMLDivElement>);
    vi.advanceTimersByTime(HOVER_HIDE_BUFFER_MS);
  });

  expect(closeClipboardPreview).toHaveBeenCalledTimes(1);
  expect(controller.previewSession).toBeNull();
});

test("Space keydown 打开 keyboard preview，真实 keyup 关闭它", async () => {
  const keyDown = new KeyboardEvent("keydown", {
    cancelable: true,
    code: "Space",
    key: " ",
  });

  await act(async () => {
    controller.handlePreviewSpaceDown(keyDown);
  });

  expect(keyDown.defaultPrevented).toBe(true);
  expect(showClipboardPreview).toHaveBeenCalledTimes(1);
  expect(controller.previewSession).toEqual({
    itemId: item.id,
    trigger: "keyboard",
  });

  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keyup", {
        cancelable: true,
        code: "Space",
        key: " ",
      }),
    );
  });

  expect(closeClipboardPreview).toHaveBeenCalledTimes(1);
  expect(controller.previewSession).toBeNull();
});
