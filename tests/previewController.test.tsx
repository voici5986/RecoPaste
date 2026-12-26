import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ClipboardPreviewState } from "@/commands";
import * as commands from "@/commands";
import { TAURI_EVENT } from "@/constants/events";
import { HOVER_HIDE_BUFFER_MS } from "@/pages/Clipboard/hooks/previewController";
import { useClipboardPreviewController } from "@/pages/Clipboard/hooks/useClipboardPreviewController";
import { settingsState } from "@/stores/settings";
import { windowLifecycleState } from "@/stores/windowLifecycle";
import type { ClipboardItem } from "@/types/clipboard";
import { log } from "@/utils/log";
import { deferred } from "./deferred";

const mocks = vi.hoisted(() => {
  return {
    activeItemAvailable: true,
    lifecycle: { generation: 1, phase: "visible", visible: true },
    listeners: new Map<string, (event: { payload: unknown }) => void>(),
  };
});

vi.mock("@/commands", () => {
  return {
    closeClipboardPreview: vi.fn(async () => {}),
    isClipboardOrPreviewForeground: vi.fn(async () => false),
    prewarmClipboardPreview: vi.fn(async () => {}),
    showClipboardPreview: vi.fn(async () => ({})),
    updateClipboardPreviewPosition: vi.fn(async () => true),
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
        window: { idleDestroySeconds: 60, lightweightMode: true },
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
const updateClipboardPreviewPosition = vi.mocked(
  commands.updateClipboardPreviewPosition,
);
const hoverSelect = vi.fn();
let controller: ReturnType<typeof useClipboardPreviewController>;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let itemElementMap: Map<string, HTMLDivElement>;
let itemElement: HTMLDivElement;
let itemRect: DOMRect;
let showRequestId: number;
let resolvedItem: ClipboardItem | null;
let resolveActiveItem: ReturnType<
  typeof vi.fn<() => Promise<ClipboardItem | null>>
>;

function Probe() {
  const itemElementMapRef = useRef(itemElementMap);
  controller = useClipboardPreviewController({
    getActiveItem: () => {
      return mocks.activeItemAvailable ? item : null;
    },
    getFallbackPreviewAnchor: (pointerY) => {
      return {
        height: 40,
        left: 10,
        pointerY,
        top: 100,
        width: 300,
      };
    },
    itemElementMapRef,
    onHoverSelect: hoverSelect,
    resolveActiveItem,
  });

  return null;
}

function previewStateFor(
  itemId: string,
  requestId: number,
  sessionId: number,
): ClipboardPreviewState {
  const anchor = { height: 40, left: 10, top: 100, width: 300 };
  const rect = { height: 480, left: 350, top: 100, width: 480 };

  return {
    anchor,
    clipboardWindow: null,
    itemId,
    itemUpdatedAt: "2026-12-17T00:00:00Z",
    layout: {
      overlayRect: { height: 1080, left: 0, top: 0, width: 1920 },
      panelRect: rect,
      placement: "right",
      sourceRect: anchor,
    },
    requestId,
    scaleFactor: 1,
    sessionId,
    workArea: { height: 1080, width: 1920, x: 0, y: 0 },
  };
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

test("首次 show 在途时保存最新指针位置，show 成功后再更新锚点", async () => {
  const pendingShow = deferred<ClipboardPreviewState | null>();
  showClipboardPreview.mockReturnValueOnce(pendingShow.promise);

  await act(async () => {
    controller.handleItemPointerEnter(item, {
      clientY: 120,
    } as React.PointerEvent<HTMLDivElement>);
    vi.advanceTimersByTime(300);
    await Promise.resolve();
  });

  await act(async () => {
    controller.handleItemPointerMove(item, {
      clientY: 142,
    } as React.PointerEvent<HTMLDivElement>);
    vi.advanceTimersToNextFrame();
  });

  expect(updateClipboardPreviewPosition).not.toHaveBeenCalled();

  await act(async () => {
    pendingShow.resolve(previewStateFor(item.id, 42, 9));
    await pendingShow.promise;
    await Promise.resolve();
  });

  await act(async () => {
    vi.advanceTimersToNextFrame();
    await Promise.resolve();
  });

  expect(controller.previewSession).toEqual({
    itemId: item.id,
    trigger: "hover",
  });
  expect(updateClipboardPreviewPosition).toHaveBeenCalledWith(
    item.id,
    42,
    9,
    expect.objectContaining({ pointerY: 142 }),
  );
});

test("show 在途时 Space 接管同条目会话不会使 show 结果失效", async () => {
  const pendingShow = deferred<ClipboardPreviewState | null>();
  showClipboardPreview.mockReturnValueOnce(pendingShow.promise);

  await act(async () => {
    controller.handleItemPointerEnter(item, {
      clientY: 120,
    } as React.PointerEvent<HTMLDivElement>);
    vi.advanceTimersByTime(300);
    await Promise.resolve();
  });

  await act(async () => {
    controller.handlePreviewSpaceDown(
      new KeyboardEvent("keydown", {
        cancelable: true,
        code: "Space",
        key: " ",
      }),
    );
  });

  expect(updateClipboardPreviewPosition).not.toHaveBeenCalled();
  expect(showClipboardPreview).toHaveBeenCalledTimes(1);

  await act(async () => {
    pendingShow.resolve(previewStateFor(item.id, 42, 9));
    await pendingShow.promise;
    await Promise.resolve();
  });

  await act(async () => {
    vi.advanceTimersToNextFrame();
    await Promise.resolve();
  });

  expect(controller.previewSession).toEqual({
    itemId: item.id,
    trigger: "keyboard",
  });
  expect(updateClipboardPreviewPosition).toHaveBeenCalledWith(
    item.id,
    42,
    9,
    expect.objectContaining({ left: 10 }),
  );
});

test("同条目会话切换后 show 被抑制时会清理预览会话", async () => {
  const pendingShow = deferred<ClipboardPreviewState | null>();
  showClipboardPreview.mockReturnValueOnce(pendingShow.promise);

  await act(async () => {
    controller.handleItemPointerEnter(item, {
      clientY: 120,
    } as React.PointerEvent<HTMLDivElement>);
    vi.advanceTimersByTime(300);
    await Promise.resolve();
  });

  await act(async () => {
    controller.handlePreviewSpaceDown(
      new KeyboardEvent("keydown", {
        cancelable: true,
        code: "Space",
        key: " ",
      }),
    );
    pendingShow.resolve(null);
    await pendingShow.promise;
    await Promise.resolve();
  });

  expect(controller.previewSession).toBeNull();
  expect(closeClipboardPreview).toHaveBeenCalledTimes(1);
});

test("show 抛错时关闭已提交的预览状态", async () => {
  showClipboardPreview.mockRejectedValueOnce(new Error("show failed"));

  await act(async () => {
    controller.handleItemPointerEnter(item, {
      clientY: 120,
    } as React.PointerEvent<HTMLDivElement>);
    vi.advanceTimersByTime(300);
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(controller.previewSession).toBeNull();
  expect(closeClipboardPreview).toHaveBeenCalledTimes(1);
});

beforeEach(async () => {
  vi.useFakeTimers();
  vi.mocked(commands.prewarmClipboardPreview).mockClear();
  settingsState.clipboard.window.lightweightMode = true;
  hoverSelect.mockClear();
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
  showRequestId = 0;
  mocks.activeItemAvailable = true;
  resolvedItem = item;
  resolveActiveItem = vi.fn(async () => {
    return resolvedItem;
  });
  showClipboardPreview.mockReset().mockImplementation(async (itemId) => {
    return {
      itemId,
      requestId: ++showRequestId,
      sessionId: 1,
    } as never;
  });
  updateClipboardPreviewPosition.mockReset().mockResolvedValue(true);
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

  Reflect.deleteProperty(document, "elementFromPoint");
  vi.clearAllTimers();
  vi.useRealTimers();
});

test("window blur 会取消尚未完成的 Space active item 恢复", async () => {
  mocks.activeItemAvailable = false;
  const pending = deferred<ClipboardItem | null>();
  resolveActiveItem.mockReturnValueOnce(pending.promise);
  isClipboardOrPreviewForeground.mockResolvedValue(true);

  await act(async () => {
    controller.handlePreviewSpaceDown(
      new KeyboardEvent("keydown", {
        cancelable: true,
        code: "Space",
        key: " ",
      }),
    );
    window.dispatchEvent(new Event("blur"));
  });

  await act(async () => {
    pending.resolve(item);
    await pending.promise;
    await Promise.resolve();
  });

  expect(isClipboardOrPreviewForeground).not.toHaveBeenCalled();
  expect(showClipboardPreview).not.toHaveBeenCalled();
  expect(closeClipboardPreview).not.toHaveBeenCalled();
  expect(controller.previewSession).toBeNull();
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

test("同一条记录内移动鼠标只更新位置，不重新执行完整 show", async () => {
  await openHoverPreview();

  await act(async () => {
    controller.handleItemPointerMove(item, {
      clientY: 128,
    } as React.PointerEvent<HTMLDivElement>);
    vi.advanceTimersToNextFrame();
    await Promise.resolve();
  });

  expect(showClipboardPreview).toHaveBeenCalledTimes(1);
  expect(updateClipboardPreviewPosition).toHaveBeenCalledTimes(1);
  expect(updateClipboardPreviewPosition).toHaveBeenCalledWith(
    item.id,
    1,
    1,
    expect.objectContaining({ pointerY: 128 }),
  );
});

test("位置更新在途时合并为最新指针坐标", async () => {
  await openHoverPreview();
  const firstUpdate = deferred<boolean>();
  updateClipboardPreviewPosition
    .mockReturnValueOnce(firstUpdate.promise)
    .mockResolvedValue(true);

  await act(async () => {
    controller.handleItemPointerMove(item, {
      clientY: 126,
    } as React.PointerEvent<HTMLDivElement>);
    vi.advanceTimersToNextFrame();
    await Promise.resolve();
  });

  expect(updateClipboardPreviewPosition).toHaveBeenCalledTimes(1);

  await act(async () => {
    controller.handleItemPointerMove(item, {
      clientY: 131,
    } as React.PointerEvent<HTMLDivElement>);
    controller.handleItemPointerMove(item, {
      clientY: 137,
    } as React.PointerEvent<HTMLDivElement>);
    vi.advanceTimersToNextFrame();
  });

  expect(updateClipboardPreviewPosition).toHaveBeenCalledTimes(1);

  await act(async () => {
    firstUpdate.resolve(true);
    await Promise.resolve();
  });

  await act(async () => {
    vi.advanceTimersToNextFrame();
    await Promise.resolve();
  });

  expect(updateClipboardPreviewPosition).toHaveBeenCalledTimes(2);
  expect(updateClipboardPreviewPosition).toHaveBeenLastCalledWith(
    item.id,
    1,
    1,
    expect.objectContaining({ pointerY: 137 }),
  );
});

test("Rust 拒绝过期位置更新时结束本地预览会话", async () => {
  await openHoverPreview();
  updateClipboardPreviewPosition.mockResolvedValueOnce(false);

  await act(async () => {
    controller.handleItemPointerMove(item, {
      clientY: 132,
    } as React.PointerEvent<HTMLDivElement>);
    vi.advanceTimersToNextFrame();
    await Promise.resolve();
  });

  expect(closeClipboardPreview).toHaveBeenCalledTimes(1);
  expect(controller.previewSession).toBeNull();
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

test("从卡片移入实际面板可持续交互，移出面板后才延迟收起", async () => {
  await openHoverPreview();
  const panel = mocks.listeners.get(TAURI_EVENT.PREVIEW_POINTER);
  const leave = {
    clientX: 335,
    clientY: 120,
  } as React.PointerEvent<HTMLDivElement>;
  await act(async () => {
    controller.handleItemPointerLeave(item, leave);
    vi.advanceTimersByTime(HOVER_HIDE_BUFFER_MS - 1);
    panel?.({ payload: { inside: true, requestId: 1, sessionId: 1 } });
    controller.handlePreviewAreaPointerLeave(leave);
    vi.advanceTimersByTime(2000);
  });
  expect(closeClipboardPreview).not.toHaveBeenCalled();
  await act(async () => {
    panel?.({ payload: { inside: false, requestId: 1, sessionId: 1 } });
    vi.advanceTimersByTime(HOVER_HIDE_BUFFER_MS);
  });
  expect(closeClipboardPreview).toHaveBeenCalledTimes(1);
});

test("面板进入事件早于 show 响应时，匹配到当前会话后保留预览", async () => {
  const pending = deferred<ClipboardPreviewState | null>();
  showClipboardPreview.mockReturnValueOnce(pending.promise);
  await openHoverPreview();

  await act(async () => {
    controller.handleItemPointerLeave(item, {
      clientX: 335,
      clientY: 120,
    } as React.PointerEvent<HTMLDivElement>);
    const panel = mocks.listeners.get(TAURI_EVENT.PREVIEW_POINTER);
    panel?.({ payload: { inside: true, requestId: 7, sessionId: 2 } });
    pending.resolve(previewStateFor(item.id, 7, 2));
    await pending.promise;
    vi.advanceTimersByTime(HOVER_HIDE_BUFFER_MS);
  });

  expect(closeClipboardPreview).not.toHaveBeenCalled();
});

test("过期面板事件不能阻止当前预览关闭", async () => {
  await openHoverPreview();
  await act(async () => {
    controller.handleItemPointerLeave(item, {
      clientX: 335,
      clientY: 120,
    } as React.PointerEvent<HTMLDivElement>);
    const panel = mocks.listeners.get(TAURI_EVENT.PREVIEW_POINTER);
    panel?.({ payload: { inside: true, requestId: 1, sessionId: 0 } });
    panel?.({ payload: { inside: true, requestId: 0, sessionId: 1 } });
    vi.advanceTimersByTime(HOVER_HIDE_BUFFER_MS);
  });
  expect(closeClipboardPreview).toHaveBeenCalledTimes(1);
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

test("缓存外选中项恢复后使用可见卡片锚点打开预览", async () => {
  mocks.activeItemAvailable = false;
  itemElementMap.delete(item.id);
  resolveActiveItem.mockResolvedValueOnce(item);

  await act(async () => {
    controller.handlePreviewSpaceDown(
      new KeyboardEvent("keydown", {
        cancelable: true,
        code: "Space",
        key: " ",
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(resolveActiveItem).toHaveBeenCalledTimes(1);
  expect(showClipboardPreview).toHaveBeenCalledWith(
    item.id,
    expect.objectContaining({ left: 10, top: 100 }),
  );
  expect(controller.previewSession).toEqual({
    itemId: item.id,
    trigger: "keyboard",
  });
});

test("缓存外选中项恢复期间忽略 Space 重复键", async () => {
  mocks.activeItemAvailable = false;
  const pending = deferred<ClipboardItem | null>();
  resolveActiveItem.mockReturnValueOnce(pending.promise);

  await act(async () => {
    controller.handlePreviewSpaceDown(
      new KeyboardEvent("keydown", {
        cancelable: true,
        code: "Space",
        key: " ",
      }),
    );
    controller.handlePreviewSpaceDown(
      new KeyboardEvent("keydown", {
        cancelable: true,
        code: "Space",
        key: " ",
        repeat: true,
      }),
    );
  });

  expect(resolveActiveItem).toHaveBeenCalledTimes(1);

  await act(async () => {
    pending.resolve(item);
    await pending.promise;
    await Promise.resolve();
  });

  expect(showClipboardPreview).toHaveBeenCalledTimes(1);
});

test("Space 松开会取消尚未完成的缓存外选中项恢复", async () => {
  mocks.activeItemAvailable = false;
  const pending = deferred<ClipboardItem | null>();
  resolveActiveItem.mockReturnValueOnce(pending.promise);

  await act(async () => {
    controller.handlePreviewSpaceDown(
      new KeyboardEvent("keydown", {
        cancelable: true,
        code: "Space",
        key: " ",
      }),
    );
    window.dispatchEvent(
      new KeyboardEvent("keyup", {
        cancelable: true,
        code: "Space",
        key: " ",
      }),
    );
  });

  await act(async () => {
    pending.resolve(item);
    await pending.promise;
    await Promise.resolve();
  });

  expect(showClipboardPreview).not.toHaveBeenCalled();
  expect(controller.previewSession).toBeNull();
});

test("Space 恢复选中项失败后记录错误，下一次按键仍能打开预览", async () => {
  mocks.activeItemAvailable = false;
  const error = new Error("preview lookup failed");
  resolveActiveItem.mockRejectedValueOnce(error);

  await act(async () => {
    controller.handlePreviewSpaceDown(
      new KeyboardEvent("keydown", { key: " " }),
    );
  });

  expect(log.error).toHaveBeenCalledWith(
    "resolve keyboard preview failed",
    error,
  );
  expect(showClipboardPreview).not.toHaveBeenCalled();
  expect(controller.previewSession).toBeNull();

  await act(async () => {
    controller.handlePreviewSpaceDown(
      new KeyboardEvent("keydown", { key: " " }),
    );
  });

  expect(controller.previewSession).toEqual({
    itemId: item.id,
    trigger: "keyboard",
  });
});

test("Space 松开后前端忽略迟到的显示回执并保持会话关闭", async () => {
  const pendingShow = deferred<ClipboardPreviewState | null>();
  showClipboardPreview.mockReturnValueOnce(pendingShow.promise);

  await act(async () => {
    controller.handlePreviewSpaceDown(
      new KeyboardEvent("keydown", {
        cancelable: true,
        code: "Space",
        key: " ",
      }),
    );
    await Promise.resolve();
  });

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

  await act(async () => {
    pendingShow.resolve(previewStateFor(item.id, 42, 9));
    await pendingShow.promise;
    await Promise.resolve();
  });

  expect(closeClipboardPreview).toHaveBeenCalledTimes(1);
  expect(controller.previewSession).toBeNull();
});

test("Space 接管同条目的 hover 预览时只更新锚点，不重开窗口", async () => {
  await openHoverPreview();

  await act(async () => {
    controller.handlePreviewSpaceDown(
      new KeyboardEvent("keydown", {
        cancelable: true,
        code: "Space",
        key: " ",
      }),
    );
    vi.advanceTimersToNextFrame();
    await Promise.resolve();
  });

  expect(showClipboardPreview).toHaveBeenCalledTimes(1);
  expect(updateClipboardPreviewPosition).toHaveBeenCalledTimes(1);
  expect(controller.previewSession).toEqual({
    itemId: item.id,
    trigger: "keyboard",
  });
});

function hoverEvent(x = 60, y = 120) {
  return { clientX: x, clientY: y } as React.PointerEvent<HTMLDivElement>;
}

async function advanceHover(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function changeVisibility(visible: boolean) {
  mocks.lifecycle.visible = visible;
  mocks.lifecycle.phase = visible ? "visible" : "hiddenWarm";
  windowLifecycleState.visible = visible;
  await act(async () => {
    root.render(createElement(Probe));
  });
}

function mockPointerHit(element: Element | null) {
  const hit = vi.fn((_x: number, _y: number) => {
    return element;
  });
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: hit,
  });
  return hit;
}

test("悬停显示中直接切换，关闭后等待 100ms，主窗口隐藏后重新使用设置延迟", async () => {
  await openHoverPreview();
  await act(async () => {
    controller.handleItemPointerEnter(secondItem, hoverEvent());
  });
  expect(showClipboardPreview).toHaveBeenCalledTimes(2);
  act(() => {
    controller.closePreview("escape");
  });
  controller.handleItemPointerEnter(item, hoverEvent());
  await advanceHover(99);
  expect(showClipboardPreview).toHaveBeenCalledTimes(2);
  await advanceHover(1);
  expect(showClipboardPreview).toHaveBeenCalledTimes(3);
  await changeVisibility(false);
  await changeVisibility(true);
  controller.handleItemPointerEnter(item, hoverEvent());
  await advanceHover(299);
  expect(showClipboardPreview).toHaveBeenCalledTimes(3);
  await advanceHover(1);
  expect(showClipboardPreview).toHaveBeenCalledTimes(4);
});

test("首次悬停被抑制时，下次仍等待设置延迟", async () => {
  showClipboardPreview.mockResolvedValueOnce(null);
  controller.handleItemPointerEnter(item, hoverEvent());
  await advanceHover(300);
  controller.handleItemPointerEnter(secondItem, hoverEvent());
  await advanceHover(299);
  expect(showClipboardPreview).toHaveBeenCalledTimes(1);
  await advanceHover(1);
  expect(showClipboardPreview).toHaveBeenCalledTimes(2);
});

test("多页滚动时指针不动，停滚 100ms 后只预览最终命中的卡片", async () => {
  await openHoverPreview();
  const child = document.createElement("span");
  itemElementMap.get(secondItem.id)?.append(child);
  const hit = mockPointerHit(child);
  act(() => {
    controller.handlePreviewWheel(60, 120);
    controller.closeHoverPreviewForScroll();
  });
  await advanceHover(75);
  controller.closeHoverPreviewForScroll();
  await advanceHover(99);
  expect(hit).not.toHaveBeenCalled();
  await advanceHover(1);
  expect(hit).toHaveBeenCalledWith(60, 120);
  expect(hoverSelect).toHaveBeenLastCalledWith(secondItem.id);
  expect(showClipboardPreview).toHaveBeenCalledTimes(2);
  expect(showClipboardPreview).toHaveBeenLastCalledWith(
    secondItem.id,
    expect.objectContaining({ pointerY: 120 }),
  );
});

test("首次滚轮悬停等待设定延迟，命中占位后在虚拟行挂载时重新定位", async () => {
  const placeholder = document.createElement("div");
  placeholder.dataset.clipboardPlaceholder = "";
  const hit = mockPointerHit(placeholder);
  controller.handlePreviewWheel(60, 120);
  controller.closeHoverPreviewForScroll();
  await advanceHover(299);
  expect(hit).not.toHaveBeenCalled();
  await advanceHover(500);
  expect(hit).toHaveBeenCalledTimes(1);
  expect(showClipboardPreview).not.toHaveBeenCalled();
  hit.mockReturnValue(itemElement);
  controller.handlePreviewItemMount();
  controller.handlePreviewItemMount();
  await advanceHover(1);
  expect(hit).toHaveBeenCalledTimes(2);
  expect(showClipboardPreview).toHaveBeenCalledTimes(1);
});

test("停滚时指针移到间隙、离开列表、主窗口隐藏和程序滚动都不打开预览", async () => {
  const hit = mockPointerHit(null);
  controller.handlePreviewWheel(60, 120);
  controller.handlePreviewAreaPointerMove(hoverEvent(88, 155));
  await advanceHover(300);
  expect(hit).toHaveBeenCalledWith(88, 155);
  hit.mockReturnValue(itemElement);
  controller.handlePreviewWheel(60, 120);
  controller.handlePreviewAreaPointerLeave(hoverEvent(0, 0));
  controller.closeHoverPreviewForScroll();
  await advanceHover(400);
  controller.handlePreviewWheel(60, 120);
  await changeVisibility(false);
  await changeVisibility(true);
  await advanceHover(400);
  expect(hit).toHaveBeenCalledTimes(1);
  expect(showClipboardPreview).not.toHaveBeenCalled();
});

test("滚动换行立即更新键盘操作目标，按键取消等待中的预览", async () => {
  controller.handleItemPointerEnter(item, hoverEvent());
  controller.handlePreviewWheel(60, 120);
  controller.closeHoverPreviewForScroll();
  controller.handleItemPointerEnter(secondItem, hoverEvent());
  expect(hoverSelect).toHaveBeenLastCalledWith(secondItem.id);
  controller.cancelWheelHover();
  await advanceHover(400);
  expect(showClipboardPreview).not.toHaveBeenCalled();
});

test("Space 预览不受滚轮恢复影响，松开后首次悬停仍等待设定时间", async () => {
  const hit = mockPointerHit(itemElement);
  await act(async () => {
    controller.handlePreviewSpaceDown(
      new KeyboardEvent("keydown", { code: "Space", key: " " }),
    );
  });
  controller.handlePreviewWheel(60, 120);
  controller.closeHoverPreviewForScroll();
  await advanceHover(400);
  expect(hit).not.toHaveBeenCalled();
  expect(controller.previewSession?.trigger).toBe("keyboard");
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keyup", { code: "Space", key: " " }),
    );
  });
  expect(controller.previewSession).toBeNull();
  controller.handleItemPointerEnter(secondItem, hoverEvent());
  await advanceHover(299);
  expect(showClipboardPreview).toHaveBeenCalledTimes(1);
  await advanceHover(1);
  expect(showClipboardPreview).toHaveBeenCalledTimes(2);
});

test("轻量模式在首次悬停计时开始时预热，快速切换不重复请求", async () => {
  controller.handleItemPointerEnter(item, hoverEvent());
  controller.handleItemPointerEnter(secondItem, hoverEvent());
  expect(commands.prewarmClipboardPreview).toHaveBeenCalledTimes(1);
  expect(commands.prewarmClipboardPreview).toHaveBeenCalledWith(true);
  expect(showClipboardPreview).not.toHaveBeenCalled();
  await changeVisibility(false);
  await changeVisibility(true);
  settingsState.clipboard.window.lightweightMode = false;
  controller.handleItemPointerEnter(item, hoverEvent());
  expect(commands.prewarmClipboardPreview).toHaveBeenCalledTimes(1);
});
