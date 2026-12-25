import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as commands from "@/commands";
import { TAURI_EVENT } from "@/constants/events";
import { WINDOW_OPEN_SELECTION_PRESERVE } from "@/constants/windowOpenSelection";
import List from "@/pages/Clipboard/components/List";
import { clipboardStatsState } from "@/stores/clipboardStats";
import { clipboardViewState } from "@/stores/clipboardView";
import { clipboardWindowState } from "@/stores/clipboardWindow";
import { settingsState } from "@/stores/settings";
import type { ClipboardItem, ClipboardItemPage } from "@/types/clipboard";
import { deferred } from "./deferred";

const mocks = vi.hoisted(() => {
  return {
    atTopStateChange: null as ((atTop: boolean) => void) | null,
    keyboardHandlers: new Map<string, (event: KeyboardEvent) => void>(),
    lifecycle: { generation: 1, phase: "visible", visible: true },
    listeners: new Map<string, (event: { payload: unknown }) => void>(),
    rangeChanged: null as
      | ((range: { endIndex: number; startIndex: number }) => void)
      | null,
  };
});

vi.mock("@/commands", () => {
  return {
    deleteClipboardItem: vi.fn(),
    hideWindow: vi.fn(),
    listClipboardGroups: vi.fn(),
    listClipboardItems: vi.fn(),
    openClipboardItemLink: vi.fn(),
    pasteClipboardItem: vi.fn(),
    reservePasteTarget: vi.fn(),
    revealClipboardItem: vi.fn(),
    saveClipboardImageToFile: vi.fn(),
    toggleClipboardItemFavorite: vi.fn(),
    toggleClipboardItemPinned: vi.fn(),
    updateClipboardItemGroup: vi.fn(),
    writeToClipboard: vi.fn(),
  };
});

vi.mock("antd", () => {
  const Empty = Object.assign(() => null, { PRESENTED_IMAGE_SIMPLE: "simple" });
  return { Empty, Spin: () => null };
});

vi.mock("react-i18next", () => {
  return { useTranslation: () => ({ t: (key: string) => key }) };
});

vi.mock("react-virtuoso", () => {
  return {
    Virtuoso: (props: {
      atTopStateChange: (atTop: boolean) => void;
      rangeChanged: (range: { endIndex: number; startIndex: number }) => void;
    }) => {
      mocks.atTopStateChange = props.atTopStateChange;
      mocks.rangeChanged = props.rangeChanged;
      return null;
    },
  };
});

vi.mock("@/components/VirtuosoScroller", () => {
  return {
    default: ({
      children,
    }: {
      children: (props: { scrollerRef: () => void }) => ReactNode;
    }) => children({ scrollerRef: () => {} }),
  };
});

vi.mock("@/hooks/useKeyboardEvent", () => {
  return {
    useKeyboardEvent: (
      type: string,
      handler: (event: KeyboardEvent) => void,
    ) => {
      mocks.keyboardHandlers.set(type, handler);
    },
  };
});

vi.mock("@/hooks/useTauriListen", () => {
  return {
    useTauriListen: (event: string, handler: (event: never) => void) => {
      mocks.listeners.set(event, (payload) => {
        handler(payload as never);
      });
    },
  };
});

vi.mock("@/hooks/useWindowLifecycle", () => {
  return { useWindowLifecycle: () => mocks.lifecycle };
});

vi.mock("@/stores/windowLifecycle", () => {
  return { windowLifecycleState: mocks.lifecycle };
});

vi.mock("@/stores/settings", async () => {
  const { proxy } = await import("valtio");
  return { settingsState: proxy({ clipboard: {} }) };
});

vi.mock("@/pages/Clipboard/hooks/useClipboardPreviewController", () => {
  const noop = () => {};
  return {
    isSpaceKey: () => false,
    useClipboardPreviewController: () => ({
      closeHoverPreviewForScroll: noop,
      closePreview: noop,
      handleItemPointerEnter: noop,
      handleItemPointerLeave: noop,
      handleItemPointerMove: noop,
      handleKeyboardPreviewMove: noop,
      handlePreviewAreaPointerLeave: noop,
      handlePreviewSpaceDown: noop,
      previewSession: null,
    }),
  };
});

vi.mock("@/pages/Clipboard/components/ClipboardListPrimitives", () => {
  return {
    ClipboardListPlaceholder: () => null,
    ClipboardTopItemList: () => null,
  };
});

vi.mock("@/pages/Clipboard/components/cards/ClipboardCard", () => {
  return { default: () => null };
});

vi.mock("@/pages/Clipboard/components/NoteModal", () => {
  return { default: () => null };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const listClipboardItems = vi.mocked(commands.listClipboardItems);
const listClipboardGroups = vi.mocked(commands.listClipboardGroups);
let root: ReturnType<typeof createRoot>;
let rows: ClipboardItem[];

beforeEach(async () => {
  mocks.atTopStateChange = null;
  Object.assign(mocks.lifecycle, {
    generation: 1,
    phase: "visible",
    visible: true,
  });
  mocks.listeners.clear();
  mocks.keyboardHandlers.clear();
  mocks.rangeChanged = null;
  clipboardStatsState.total = null;
  clipboardWindowState.savedClipsOpen = false;
  vi.mocked(commands.pasteClipboardItem).mockClear();
  vi.mocked(commands.reservePasteTarget).mockReset().mockResolvedValue(17);
  clipboardViewState.category = null;
  clipboardViewState.groupId = null;
  clipboardViewState.keyword = "";
  clipboardViewState.range = "all";
  Object.assign(settingsState, {
    clipboard: {
      content: {
        autoPaste: "none",
        itemActions: [],
        middleClick: "none",
        showOriginalPreview: false,
      },
      display: { fileMaxCount: 10 },
      sensitive: { redactSecrets: false },
      window: {
        scrollToTopOnOpen: false,
        selectCategoryOnOpen: WINDOW_OPEN_SELECTION_PRESERVE,
        selectGroupOnOpen: WINDOW_OPEN_SELECTION_PRESERVE,
        selectRangeOnOpen: WINDOW_OPEN_SELECTION_PRESERVE,
      },
    },
  });

  rows = Array.from({ length: 90 }, (_, index) => {
    return { id: String(index), isPinned: false } as ClipboardItem;
  });
  listClipboardItems.mockReset().mockImplementation(async (query) => {
    const offset = query.offset ?? 0;
    const limit = query.limit ?? rows.length;
    const page = rows.slice(offset, offset + limit);
    return {
      hasMore: offset + page.length < rows.length,
      list: page,
      total: query.includeTotal === false ? null : rows.length,
    };
  });
  listClipboardGroups.mockReset().mockResolvedValue([]);

  root = createRoot(document.createElement("div"));
  await act(async () => {
    root.render(createElement(List));
  });
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  vi.useRealTimers();
});

test("非顶部的普通更新保留总数，回顶后再刷新总数", async () => {
  expect(clipboardStatsState.total).toBe(90);
  expect(mocks.atTopStateChange).toBeTypeOf("function");

  act(() => {
    mocks.atTopStateChange?.(false);
  });
  const callCount = listClipboardItems.mock.calls.length;
  const onUpdated = mocks.listeners.get(TAURI_EVENT.CLIPBOARD_UPDATED);
  expect(onUpdated).toBeTypeOf("function");

  await act(async () => {
    onUpdated?.({ payload: { kind: "text" } });
  });

  expect(listClipboardItems).toHaveBeenCalledTimes(callCount);
  expect(clipboardStatsState.total).toBe(90);

  await act(async () => {
    mocks.rangeChanged?.({ endIndex: 35, startIndex: 30 });
  });

  expect(listClipboardItems.mock.calls.length).toBeGreaterThan(callCount);
  expect(listClipboardItems).toHaveBeenLastCalledWith(
    expect.objectContaining({ includeTotal: false }),
  );
  expect(clipboardStatsState.total).toBe(90);

  await act(async () => {
    mocks.atTopStateChange?.(true);
  });

  expect(listClipboardItems).toHaveBeenLastCalledWith(
    expect.objectContaining({ includeTotal: true, limit: 0, offset: 0 }),
  );
  expect(clipboardStatsState.total).toBe(90);
});

test("非顶部待刷新数据在隐藏时预热，重开不丢失", async () => {
  const onUpdated = mocks.listeners.get(TAURI_EVENT.CLIPBOARD_UPDATED);
  expect(onUpdated).toBeTypeOf("function");
  act(() => {
    mocks.atTopStateChange?.(false);
  });

  const initialCallCount = listClipboardItems.mock.calls.length;
  await act(async () => {
    onUpdated?.({ payload: { kind: "text" } });
  });
  expect(listClipboardItems).toHaveBeenCalledTimes(initialCallCount);

  rows.unshift({ id: "latest", isPinned: false } as ClipboardItem);
  mocks.lifecycle.phase = "hiddenWarm";
  mocks.lifecycle.visible = false;
  await act(async () => {
    root.render(createElement(List));
  });

  expect(listClipboardItems.mock.calls.length).toBeGreaterThan(
    initialCallCount,
  );
  expect(clipboardStatsState.total).toBe(91);

  const callsAfterBackgroundRefresh = listClipboardItems.mock.calls.length;
  mocks.lifecycle.generation += 1;
  mocks.lifecycle.phase = "visible";
  mocks.lifecycle.visible = true;
  await act(async () => {
    root.render(createElement(List));
  });

  expect(listClipboardItems).toHaveBeenCalledTimes(callsAfterBackgroundRefresh);
});

test("目标应用已切换时消化命令层已提示的粘贴错误，允许再次按 Enter", async () => {
  vi.mocked(commands.pasteClipboardItem).mockRejectedValueOnce(
    new Error("paste target changed"),
  );
  const keyDown = mocks.keyboardHandlers.get("keydown");

  for (let index = 0; index < 2; index += 1) {
    await act(async () => {
      keyDown?.(new KeyboardEvent("keydown", { key: "Enter" }));
    });
  }

  expect(commands.pasteClipboardItem).toHaveBeenCalledTimes(2);
});

test("Enter waits for the current search results and pastes the first match", async () => {
  vi.useFakeTimers();
  const pending = deferred<ClipboardItemPage>();
  listClipboardItems.mockImplementation(async (query) => {
    if (query.keyword === "needle") return pending.promise;

    return {
      hasMore: false,
      list: rows,
      total: rows.length,
    };
  });

  await act(async () => {
    clipboardViewState.keyword = "needle";
  });

  await act(async () => {
    vi.advanceTimersByTime(120);
  });

  const keyDown = mocks.keyboardHandlers.get("keydown");
  expect(keyDown).toBeTypeOf("function");
  const event = new KeyboardEvent("keydown", {
    cancelable: true,
    key: "Enter",
  });

  await act(async () => {
    keyDown?.(event);
  });

  expect(event.defaultPrevented).toBe(true);
  expect(commands.reservePasteTarget).toHaveBeenCalledTimes(1);
  expect(commands.pasteClipboardItem).not.toHaveBeenCalled();

  const matchingItem = { id: "needle-match", isPinned: false } as ClipboardItem;
  await act(async () => {
    pending.resolve({ hasMore: false, list: [matchingItem], total: 1 });
    await pending.promise;
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(commands.pasteClipboardItem).toHaveBeenCalledWith(
    matchingItem.id,
    false,
    17,
  );
});

test("等待前台目标时切到收藏，迟到的回执不能再次触发历史粘贴", async () => {
  vi.useFakeTimers();
  const target = deferred<number>();
  vi.mocked(commands.reservePasteTarget).mockReturnValueOnce(target.promise);
  await act(async () => {
    clipboardViewState.keyword = "needle";
    mocks.keyboardHandlers.get("keydown")?.(
      new KeyboardEvent("keydown", { key: "Enter" }),
    );
  });
  expect(commands.reservePasteTarget).toHaveBeenCalledTimes(1);
  await act(async () => {
    vi.advanceTimersByTime(120);
  });
  expect(commands.pasteClipboardItem).not.toHaveBeenCalled();
  await act(async () => {
    clipboardWindowState.savedClipsOpen = true;
  });
  await act(async () => {
    clipboardWindowState.savedClipsOpen = false;
    target.resolve(29);
  });
  expect(commands.pasteClipboardItem).not.toHaveBeenCalled();
});

test("打开收藏面板取消历史列表正在等待的 Enter 粘贴", async () => {
  vi.useFakeTimers();
  const pending = deferred<ClipboardItemPage>();
  listClipboardItems.mockReturnValueOnce(pending.promise);
  await act(async () => {
    clipboardViewState.keyword = "needle";
  });
  await act(async () => {
    vi.advanceTimersByTime(120);
  });
  const event = new KeyboardEvent("keydown", {
    cancelable: true,
    key: "Enter",
  });
  await act(async () => {
    mocks.keyboardHandlers.get("keydown")?.(event);
  });
  expect(event.defaultPrevented).toBe(true);

  await act(async () => {
    clipboardWindowState.savedClipsOpen = true;
  });
  await act(async () => {
    clipboardWindowState.savedClipsOpen = false;
    pending.resolve({ hasMore: false, list: rows.slice(0, 1), total: 1 });
  });
  expect(commands.pasteClipboardItem).not.toHaveBeenCalled();
});

test("并发分页的一处失败不会被另一处成功掩盖", async () => {
  const successfulRange =
    deferred<Awaited<ReturnType<typeof commands.listClipboardItems>>>();
  listClipboardItems
    .mockRejectedValueOnce(new Error("range query failed"))
    .mockReturnValueOnce(successfulRange.promise);

  await act(async () => {
    mocks.rangeChanged?.({ endIndex: 70, startIndex: 60 });
    mocks.rangeChanged?.({ endIndex: 130, startIndex: 120 });
  });

  const initialRangeCalls = listClipboardItems.mock.calls.length;
  await act(async () => {
    successfulRange.resolve({
      hasMore: true,
      list: rows.slice(90, 180),
      total: null,
    });
  });

  expect(listClipboardItems.mock.calls.length).toBeGreaterThan(
    initialRangeCalls,
  );
});

test("非顶部延迟刷新在 Dormant 暂停，并在显示时补拉", async () => {
  const successfulRange =
    deferred<Awaited<ReturnType<typeof commands.listClipboardItems>>>();
  listClipboardItems
    .mockRejectedValueOnce(new Error("range query failed"))
    .mockReturnValueOnce(successfulRange.promise);

  await act(async () => {
    mocks.rangeChanged?.({ endIndex: 70, startIndex: 60 });
    mocks.rangeChanged?.({ endIndex: 130, startIndex: 120 });
  });
  const initialRangeCalls = listClipboardItems.mock.calls.length;

  act(() => {
    mocks.atTopStateChange?.(false);
  });
  await act(async () => {
    mocks.listeners.get(TAURI_EVENT.CLIPBOARD_UPDATED)?.({
      payload: { kind: "text" },
    });
  });

  await act(async () => {
    successfulRange.resolve({
      hasMore: true,
      list: rows.slice(90, 180),
      total: null,
    });
  });

  expect(listClipboardItems).toHaveBeenCalledTimes(initialRangeCalls);

  mocks.lifecycle.phase = "dormant";
  mocks.lifecycle.visible = false;
  await act(async () => {
    root.render(createElement(List));
  });

  expect(listClipboardItems).toHaveBeenCalledTimes(initialRangeCalls);

  mocks.lifecycle.generation += 1;
  mocks.lifecycle.phase = "visible";
  mocks.lifecycle.visible = true;
  await act(async () => {
    root.render(createElement(List));
  });

  expect(listClipboardItems.mock.calls.length).toBeGreaterThan(
    initialRangeCalls,
  );
});

test("隐藏窗口收到剪贴板更新时在后台刷新深页范围", async () => {
  const onUpdated = mocks.listeners.get(TAURI_EVENT.CLIPBOARD_UPDATED);
  expect(onUpdated).toBeTypeOf("function");

  await act(async () => {
    mocks.rangeChanged?.({ endIndex: 70, startIndex: 60 });
  });

  const callCount = listClipboardItems.mock.calls.length;

  mocks.lifecycle.visible = false;
  mocks.lifecycle.phase = "hiddenWarm";
  await act(async () => {
    root.render(createElement(List));
  });

  rows.unshift({ id: "latest", isPinned: false } as ClipboardItem);

  await act(async () => {
    onUpdated?.({ payload: { kind: "text" } });
  });

  expect(listClipboardItems.mock.calls.length).toBeGreaterThan(callCount);
  expect(listClipboardItems).toHaveBeenCalledWith(
    expect.objectContaining({ includeTotal: true, limit: 0, offset: 0 }),
  );
  expect(listClipboardItems).toHaveBeenCalledWith(
    expect.objectContaining({ includeTotal: false, offset: 0 }),
  );
  expect(clipboardStatsState.total).toBe(91);

  const callsAfterBackgroundRefresh = listClipboardItems.mock.calls.length;
  mocks.lifecycle.generation += 1;
  mocks.lifecycle.phase = "visible";
  mocks.lifecycle.visible = true;
  await act(async () => {
    root.render(createElement(List));
  });

  expect(listClipboardItems).toHaveBeenCalledTimes(callsAfterBackgroundRefresh);
});

test("隐藏期后台刷新失败后，重开窗口会重新查询", async () => {
  const onUpdated = mocks.listeners.get(TAURI_EVENT.CLIPBOARD_UPDATED);
  expect(onUpdated).toBeTypeOf("function");

  mocks.lifecycle.phase = "hiddenWarm";
  mocks.lifecycle.visible = false;
  await act(async () => {
    root.render(createElement(List));
  });

  rows.unshift({ id: "latest", isPinned: false } as ClipboardItem);
  listClipboardItems.mockRejectedValueOnce(
    new Error("temporary query failure"),
  );
  await act(async () => {
    onUpdated?.({ payload: { kind: "text" } });
  });

  const callsAfterFailure = listClipboardItems.mock.calls.length;
  mocks.lifecycle.generation += 1;
  mocks.lifecycle.phase = "visible";
  mocks.lifecycle.visible = true;

  await act(async () => {
    root.render(createElement(List));
  });

  expect(listClipboardItems.mock.calls.length).toBeGreaterThan(
    callsAfterFailure,
  );
  expect(listClipboardItems).toHaveBeenLastCalledWith(
    expect.objectContaining({ includeTotal: true, limit: 0, offset: 0 }),
  );
  expect(clipboardStatsState.total).toBe(91);
});

test("可见刷新连续失败后再次显示仍会恢复", async () => {
  const onUpdated = mocks.listeners.get(TAURI_EVENT.CLIPBOARD_UPDATED);
  expect(onUpdated).toBeTypeOf("function");

  listClipboardItems
    .mockRejectedValueOnce(new Error("visible refresh failure"))
    .mockRejectedValueOnce(new Error("automatic retry failure"));
  await act(async () => {
    onUpdated?.({ payload: { kind: "text" } });
  });
  const callsAfterTwoFailures = listClipboardItems.mock.calls.length;
  expect(callsAfterTwoFailures).toBeGreaterThan(0);

  listClipboardItems.mockImplementation(async (query) => {
    const offset = query.offset ?? 0;
    const limit = query.limit ?? rows.length;
    const page = rows.slice(offset, offset + limit);
    return {
      hasMore: offset + page.length < rows.length,
      list: page,
      total: query.includeTotal === false ? null : rows.length,
    };
  });
  mocks.lifecycle.phase = "hiddenWarm";
  mocks.lifecycle.visible = false;
  await act(async () => {
    root.render(createElement(List));
  });
  mocks.lifecycle.generation += 1;
  mocks.lifecycle.phase = "visible";
  mocks.lifecycle.visible = true;
  await act(async () => {
    root.render(createElement(List));
  });

  expect(listClipboardItems.mock.calls.length).toBe(callsAfterTwoFailures + 2);
  expect(clipboardStatsState.total).toBe(90);
});

test("Dormant 恢复时挂起刷新只发起一次查询", async () => {
  const onUpdated = mocks.listeners.get(TAURI_EVENT.CLIPBOARD_UPDATED);
  expect(onUpdated).toBeTypeOf("function");
  listClipboardItems.mockRejectedValueOnce(new Error("warm refresh failure"));

  mocks.lifecycle.visible = false;
  mocks.lifecycle.phase = "hiddenWarm";
  await act(async () => {
    root.render(createElement(List));
  });
  await act(async () => {
    onUpdated?.({ payload: { kind: "text" } });
  });

  mocks.lifecycle.phase = "dormant";
  await act(async () => {
    root.render(createElement(List));
  });
  const callsBeforeShow = listClipboardItems.mock.calls.length;
  listClipboardItems.mockImplementation(async (query) => {
    const offset = query.offset ?? 0;
    const limit = query.limit ?? rows.length;
    const page = rows.slice(offset, offset + limit);
    return {
      hasMore: offset + page.length < rows.length,
      list: page,
      total: query.includeTotal === false ? null : rows.length,
    };
  });

  mocks.lifecycle.generation += 1;
  mocks.lifecycle.visible = true;
  mocks.lifecycle.phase = "visible";
  await act(async () => {
    root.render(createElement(List));
  });

  expect(listClipboardItems).toHaveBeenCalledTimes(callsBeforeShow + 2);
});

test("Dormant 首次不查询，显示后的首次查询失败会重试", async () => {
  await act(async () => {
    root.unmount();
  });
  listClipboardItems.mockClear();
  root = createRoot(document.createElement("div"));
  mocks.lifecycle.phase = "dormant";
  mocks.lifecycle.visible = false;
  await act(async () => {
    root.render(createElement(List));
  });

  const callsBeforeVisible = listClipboardItems.mock.calls.length;
  expect(callsBeforeVisible).toBe(0);
  expect(clipboardStatsState.total).toBe(null);

  listClipboardItems.mockImplementation(async (query) => {
    const offset = query.offset ?? 0;
    const limit = query.limit ?? rows.length;
    const page = rows.slice(offset, offset + limit);
    return {
      hasMore: offset + page.length < rows.length,
      list: page,
      total: query.includeTotal === false ? null : rows.length,
    };
  });
  listClipboardItems.mockRejectedValueOnce(new Error("initial query failure"));

  mocks.lifecycle.generation += 1;
  mocks.lifecycle.phase = "visible";
  mocks.lifecycle.visible = true;
  await act(async () => {
    root.render(createElement(List));
  });

  expect(listClipboardItems).toHaveBeenCalledTimes(callsBeforeVisible + 3);
  expect(clipboardStatsState.total).toBe(90);
});

test("每个可见失败波次最多自动重试一次", async () => {
  const onUpdated = mocks.listeners.get(TAURI_EVENT.CLIPBOARD_UPDATED);
  expect(onUpdated).toBeTypeOf("function");
  const getPageRequestCount = () => {
    return listClipboardItems.mock.calls.filter(([query]) => {
      return (query.limit ?? 0) > 0;
    }).length;
  };

  mocks.lifecycle.phase = "hiddenWarm";
  mocks.lifecycle.visible = false;
  await act(async () => {
    root.render(createElement(List));
  });

  listClipboardItems.mockRejectedValueOnce(new Error("background failure"));
  listClipboardItems.mockRejectedValueOnce(new Error("retry failure"));
  await act(async () => {
    onUpdated?.({ payload: { kind: "text" } });
  });

  const callsBeforeOpen = getPageRequestCount();
  mocks.lifecycle.generation += 1;
  mocks.lifecycle.phase = "visible";
  mocks.lifecycle.visible = true;
  await act(async () => {
    root.render(createElement(List));
  });

  const callsAfterRetry = getPageRequestCount();
  expect(callsAfterRetry).toBe(callsBeforeOpen + 2);

  listClipboardItems.mockRejectedValueOnce(
    new Error("visible refresh failure"),
  );
  await act(async () => {
    onUpdated?.({ payload: { kind: "text" } });
  });

  expect(getPageRequestCount()).toBe(callsAfterRetry + 2);
});

test("Dormant 阶段不查询，显示后补拉一次", async () => {
  const onUpdated = mocks.listeners.get(TAURI_EVENT.CLIPBOARD_UPDATED);
  expect(onUpdated).toBeTypeOf("function");

  mocks.lifecycle.phase = "dormant";
  mocks.lifecycle.visible = false;
  await act(async () => {
    root.render(createElement(List));
  });
  const callsAfterDormant = listClipboardItems.mock.calls.length;
  mocks.lifecycle.phase = "hiddenWarm";
  await act(async () => {
    onUpdated?.({ payload: { kind: "text" } });
  });

  expect(listClipboardItems).toHaveBeenCalledTimes(callsAfterDormant);

  mocks.lifecycle.generation += 1;
  mocks.lifecycle.phase = "visible";
  mocks.lifecycle.visible = true;
  await act(async () => {
    root.render(createElement(List));
  });

  expect(listClipboardItems).toHaveBeenCalledTimes(callsAfterDormant + 2);
});
