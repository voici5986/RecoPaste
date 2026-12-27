import { act, createElement, isValidElement, type ReactNode } from "react";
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
import type {
  ClipboardItem,
  ClipboardItemPage,
  ClipboardItemQuery,
} from "@/types/clipboard";
import { deferred } from "./deferred";

const mocks = vi.hoisted(() => {
  return {
    atTopStateChange: null as ((atTop: boolean) => void) | null,
    fallbackAnchor: null as
      | ((pointerY?: number) => commands.PreviewAnchorRect | null)
      | null,
    itemContent: null as ((index: number) => unknown) | null,
    keyboardHandlers: new Map<string, (event: KeyboardEvent) => void>(),
    lifecycle: { generation: 1, phase: "visible", visible: true },
    listeners: new Map<string, (event: { payload: unknown }) => void>(),
    rangeChanged: null as
      | ((range: { endIndex: number; startIndex: number }) => void)
      | null,
    scrollIntoView: vi.fn(),
  };
});

vi.mock("@/commands", () => {
  return {
    deleteClipboardItem: vi.fn(),
    getClipboardItem: vi.fn(),
    hideWindow: vi.fn(),
    listClipboardGroups: vi.fn(),
    listClipboardItems: vi.fn(),
    openClipboardItemLink: vi.fn(),
    pasteClipboardItem: vi.fn(),
    prewarmClipboardPreview: vi.fn(async () => {}),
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
      itemContent: (index: number) => ReactNode;
      rangeChanged: (range: { endIndex: number; startIndex: number }) => void;
      ref: { current: { scrollIntoView: typeof mocks.scrollIntoView } };
    }) => {
      props.ref.current = { scrollIntoView: mocks.scrollIntoView };
      mocks.atTopStateChange = props.atTopStateChange;
      mocks.itemContent = props.itemContent;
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
    useClipboardPreviewController: (options: {
      getFallbackPreviewAnchor: typeof mocks.fallbackAnchor;
    }) => {
      mocks.fallbackAnchor = options.getFallbackPreviewAnchor;
      return {
        cancelWheelHover: noop,
        closeHoverPreviewForScroll: noop,
        closePreview: noop,
        handleItemPointerEnter: noop,
        handleItemPointerLeave: noop,
        handleItemPointerMove: noop,
        handleKeyboardPreviewMove: noop,
        handlePreviewAreaPointerLeave: noop,
        handlePreviewItemMount: noop,
        handlePreviewSpaceDown: noop,
        handlePreviewWheel: noop,
        previewSession: null,
      };
    },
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
let container: HTMLDivElement;
let rows: ClipboardItem[];

/**
 * 按与后端一致的顺序先定位游标，再应用页内偏移，避免深页测试误读首页。
 */
async function listPage(query: ClipboardItemQuery): Promise<ClipboardItemPage> {
  const anchor = rows.findIndex((row) => {
    return row.id === query.after?.id;
  });
  const offset = anchor + 1 + (query.offset ?? 0);
  const limit = query.limit ?? rows.length;
  const page = rows.slice(offset, offset + limit);
  return {
    hasMore: offset + page.length < rows.length,
    list: page,
    total: query.includeTotal === false ? null : rows.length,
  };
}

beforeEach(async () => {
  mocks.atTopStateChange = null;
  mocks.itemContent = null;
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
  vi.mocked(commands.getClipboardItem).mockReset();
  vi.mocked(commands.deleteClipboardItem).mockReset();
  vi.mocked(commands.writeToClipboard).mockReset();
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
      preview: { hoverEnabled: false, spaceEnabled: false },
      sensitive: { redactSecrets: false },
      window: {
        lightweightMode: true,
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
  listClipboardItems.mockReset().mockImplementation(listPage);
  listClipboardGroups.mockReset().mockResolvedValue([]);

  container = document.createElement("div");
  root = createRoot(container);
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

test("List 在 IME 组合输入期间不处理 Enter 或方向键", async () => {
  const keyDown = mocks.keyboardHandlers.get("keydown");
  const enter = new KeyboardEvent("keydown", {
    cancelable: true,
    isComposing: true,
    key: "Enter",
  });
  const arrow = new KeyboardEvent("keydown", {
    cancelable: true,
    isComposing: true,
    key: "ArrowDown",
  });

  await act(async () => {
    keyDown?.(enter);
    keyDown?.(arrow);
  });

  expect(enter.defaultPrevented).toBe(false);
  expect(arrow.defaultPrevented).toBe(false);
  expect(commands.reservePasteTarget).not.toHaveBeenCalled();
  expect(commands.pasteClipboardItem).not.toHaveBeenCalled();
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

/**
 * 读取虚拟行实际交给卡片的属性，无内容的骨架行不应通过断言。
 */
function cardAt(index: number) {
  const wrapper = mocks.itemContent?.(index);
  if (!isValidElement<{ children: ReactNode }>(wrapper))
    throw new Error("缺少行");
  const card = wrapper.props.children;
  if (
    !isValidElement<{
      isSelected: boolean;
      onQuickAction: (action: "copy" | "paste") => Promise<void>;
      onQuickPaste: () => void;
      rootRef: (node: HTMLDivElement | null) => void;
    }>(card)
  )
    throw new Error("缺少卡片");
  return card.props;
}

/**
 * 显式选择 start 后一行，再移动两次视口使选中条目离开缓存。
 */
async function selectAndScrollAway(start = 0) {
  rows = Array.from({ length: 500 }, (_, index) => {
    return {
      id: String(index),
      isPinned: false,
      kind: "text",
    } as ClipboardItem;
  });
  await act(async () => {
    clipboardViewState.category = "text";
  });
  await act(async () => {
    mocks.rangeChanged?.({ endIndex: start + 29, startIndex: start });
  });
  await act(async () => {
    mocks.keyboardHandlers.get("keydown")?.(
      new KeyboardEvent("keydown", { key: "ArrowDown" }),
    );
  });
  expect(cardAt(start + 1).isSelected).toBe(true);
  for (const startIndex of [240, 390]) {
    await act(async () => {
      mocks.rangeChanged?.({ endIndex: startIndex + 29, startIndex });
    });
  }
}

test("选中项离开缓存后不误高亮视口首行", async () => {
  await selectAndScrollAway();
  expect(cardAt(390).isSelected).toBe(false);
});

test("未在加载时按 Enter 立即恢复缓存外的显式选中项，无需额外渲染", async () => {
  await selectAndScrollAway(90);
  vi.mocked(commands.getClipboardItem).mockResolvedValueOnce(rows[91]);
  await act(async () => {
    mocks.keyboardHandlers.get("keydown")?.(
      new KeyboardEvent("keydown", { key: "Enter" }),
    );
  });
  expect(commands.getClipboardItem).toHaveBeenCalledWith("91");
  expect(commands.pasteClipboardItem).toHaveBeenCalledWith("91", false, 17);
});

test.each(["Escape", "ArrowDown"])(
  "按 Enter 后仍在等粘贴目标时，%s 会取消旧请求",
  async (key) => {
    await selectAndScrollAway(90);
    const target = deferred<number>();
    vi.mocked(commands.reservePasteTarget).mockReturnValueOnce(target.promise);
    vi.mocked(commands.getClipboardItem).mockResolvedValueOnce(rows[91]);
    await act(async () => {
      mocks.keyboardHandlers.get("keydown")?.(
        new KeyboardEvent("keydown", { key: "Enter" }),
      );
    });
    expect(commands.getClipboardItem).toHaveBeenCalledWith("91");
    await act(async () => {
      mocks.keyboardHandlers.get("keydown")?.(
        new KeyboardEvent("keydown", { key }),
      );
      target.resolve(17);
    });
    expect(commands.pasteClipboardItem).not.toHaveBeenCalled();
  },
);

test("显示设置刷新未改变排序时方向键从缓存外的原选中位置继续", async () => {
  await selectAndScrollAway(90);
  await act(async () => {
    settingsState.clipboard.display.fileMaxCount = 12;
  });
  await act(async () => {
    mocks.keyboardHandlers.get("keydown")?.(
      new KeyboardEvent("keydown", { key: "ArrowDown" }),
    );
  });
  expect(cardAt(92).isSelected).toBe(true);
});

test("显示设置刷新和重试都失败后，方向键可主动恢复视口并继续导航", async () => {
  await selectAndScrollAway(90);
  listClipboardItems
    .mockRejectedValueOnce(new Error("refresh failed"))
    .mockRejectedValueOnce(new Error("retry failed"));
  await act(async () => {
    settingsState.clipboard.display.fileMaxCount = 12;
  });
  listClipboardItems.mockClear();
  await act(async () => {
    mocks.keyboardHandlers.get("keydown")?.(
      new KeyboardEvent("keydown", { key: "ArrowDown" }),
    );
  });
  expect(listClipboardItems.mock.calls[0]?.[0]).toMatchObject({ offset: 360 });
  expect(cardAt(92).isSelected).toBe(true);
});

test("删除后的视口刷新仍在等待时，不被离屏邻居覆盖，取消后也不回滚", async () => {
  await selectAndScrollAway(90);
  vi.mocked(commands.getClipboardItem).mockResolvedValueOnce(rows[91]);
  vi.mocked(commands.deleteClipboardItem).mockResolvedValueOnce(true);
  rows.splice(91, 1);
  const viewport = deferred<ClipboardItemPage>();
  listClipboardItems.mockReturnValueOnce(viewport.promise);
  mocks.scrollIntoView.mockClear();
  await act(async () => {
    mocks.keyboardHandlers.get("keydown")?.(
      new KeyboardEvent("keydown", { ctrlKey: true, key: "Delete" }),
    );
  });
  expect(cardAt(390).isSelected).toBe(true);
  expect(mocks.scrollIntoView).not.toHaveBeenCalled();
  await act(async () => {
    mocks.keyboardHandlers.get("keydown")?.(
      new KeyboardEvent("keydown", { ctrlKey: true, key: "c" }),
    );
    viewport.resolve({
      hasMore: true,
      list: rows.slice(360, 450),
      total: null,
    });
  });
  expect(cardAt(390).isSelected).toBe(true);
  expect(mocks.scrollIntoView).not.toHaveBeenCalled();
});

test.each([
  "Enter",
  "Ctrl+C",
  "滚动",
  "鼠标按下",
  "小幅滚轮",
  "快捷复制",
  "快捷粘贴",
  "菜单复制",
  "Escape",
])("删除后等待相邻页期间%s取消旧恢复目标", async (action) => {
  await selectAndScrollAway(90);
  vi.mocked(commands.getClipboardItem).mockResolvedValueOnce(rows[91]);
  vi.mocked(commands.deleteClipboardItem).mockResolvedValueOnce(true);
  rows.splice(91, 1);
  const pending = deferred<ClipboardItemPage>();
  const list = listClipboardItems.getMockImplementation();
  if (!list) throw new Error("缺少分页查询");
  listClipboardItems.mockImplementation(async (query) => {
    const first = query.after ? Number(query.after.id) : -1;
    if (first + (query.offset ?? 0) + 1 === 90) return pending.promise;
    return list(query);
  });
  await act(async () => {
    mocks.keyboardHandlers.get("keydown")?.(
      new KeyboardEvent("keydown", { ctrlKey: true, key: "Delete" }),
    );
  });
  expect(commands.deleteClipboardItem).toHaveBeenCalledWith("91", void 0);
  expect(cardAt(390).isSelected).toBe(true);
  mocks.scrollIntoView.mockClear();
  await act(async () => {
    if (action === "快捷复制") {
      await cardAt(390).onQuickAction("copy");
      return;
    }
    if (action === "快捷粘贴") {
      cardAt(390).onQuickPaste();
      return;
    }
    if (action === "菜单复制") {
      mocks.listeners.get(TAURI_EVENT.CLIPBOARD_MENU_ACTION)?.({
        payload: { action: "copy", itemId: "391" },
      });
      return;
    }
    if (action === "滚动") {
      container
        .querySelector('[role="listbox"]')
        ?.dispatchEvent(
          new WheelEvent("wheel", { bubbles: true, deltaY: 400 }),
        );
      mocks.rangeChanged?.({ endIndex: 424, startIndex: 395 });
      return;
    }
    if (action === "小幅滚轮" || action === "鼠标按下") {
      const listbox = container.querySelector('[role="listbox"]');
      expect(listbox).toBeTruthy();
      listbox?.dispatchEvent(
        action === "小幅滚轮"
          ? new WheelEvent("wheel", { bubbles: true, deltaY: 1 })
          : new Event("pointerdown", { bubbles: true }),
      );
      return;
    }
    mocks.keyboardHandlers.get("keydown")?.(
      new KeyboardEvent("keydown", {
        ctrlKey: action === "Ctrl+C",
        key: action === "Ctrl+C" ? "c" : action,
      }),
    );
  });
  await act(async () => {
    pending.resolve({
      hasMore: true,
      list: rows.slice(90, 120),
      total: null,
    });
  });
  expect(mocks.scrollIntoView).not.toHaveBeenCalled();
  if (action === "Escape") {
    expect(clipboardViewState.category).toBeNull();
    return;
  }
  expect(cardAt(action === "滚动" ? 395 : 390).isSelected).toBe(true);
});

test("精确总数未就绪且估算增长时方向键跨未缓存页不丢目标", async () => {
  vi.useFakeTimers();
  rows = Array.from({ length: 500 }, (_, index) => {
    return {
      id: String(index),
      isPinned: false,
      kind: "text",
    } as ClipboardItem;
  });
  const pendingTotal = deferred<ClipboardItemPage>();
  const list = listClipboardItems.getMockImplementation();
  if (!list) throw new Error("缺少分页查询");
  listClipboardItems.mockImplementation(async (query) => {
    if (query.limit === 0) return pendingTotal.promise;
    return list(query);
  });

  await act(async () => {
    clipboardViewState.keyword = "needle";
    await vi.advanceTimersByTimeAsync(120);
  });
  expect(clipboardStatsState.total).toBeNull();

  const pressArrowDown = () => {
    mocks.keyboardHandlers.get("keydown")?.(
      new KeyboardEvent("keydown", { key: "ArrowDown" }),
    );
  };
  await act(async () => {
    for (let index = 0; index < 29; index += 1) {
      pressArrowDown();
    }
  });
  expect(cardAt(29).isSelected).toBe(true);

  await act(async () => {
    pressArrowDown();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(cardAt(30).isSelected).toBe(true);
  expect(mocks.scrollIntoView).toHaveBeenLastCalledWith({
    behavior: "smooth",
    index: 30,
  });

  await act(async () => {
    pendingTotal.resolve({ hasMore: true, list: [], total: rows.length });
    await pendingTotal.promise;
  });
});

test.each(["计数失败", "空计数", "Enter", "Ctrl+C", "滚动", "继续等待"])(
  "删除相邻页已加载而精确总数延迟时处理%s",
  async (action) => {
    await selectAndScrollAway(90);
    vi.mocked(commands.getClipboardItem).mockResolvedValueOnce(rows[91]);
    vi.mocked(commands.deleteClipboardItem).mockResolvedValueOnce(true);
    rows.splice(91, 1);
    const count = deferred<ClipboardItemPage>();
    const list = listClipboardItems.getMockImplementation();
    if (!list) throw new Error("缺少分页查询");
    listClipboardItems.mockImplementation(async (query) => {
      if (query.limit === 0) {
        const result = await count.promise;
        if (action === "计数失败") throw new Error("count failed");
        return result;
      }
      return list(query);
    });
    const press = (key: string, ctrlKey = false) => {
      mocks.keyboardHandlers.get("keydown")?.(
        new KeyboardEvent("keydown", { ctrlKey, key }),
      );
    };
    await act(async () => {
      press("Delete", true);
    });
    expect(clipboardStatsState.total).toBeNull();
    expect(cardAt(390).isSelected).toBe(true);
    expect(cardAt(91).isSelected).toBe(false);
    mocks.scrollIntoView.mockClear();
    await act(async () => {
      if (action === "Enter") press("Enter");
      if (action === "Ctrl+C") press("c", true);
      if (action === "滚动") {
        container
          .querySelector('[role="listbox"]')
          ?.dispatchEvent(
            new WheelEvent("wheel", { bubbles: true, deltaY: 400 }),
          );
        mocks.rangeChanged?.({ endIndex: 424, startIndex: 395 });
      }
      if (action === "继续等待") {
        mocks.rangeChanged?.({ endIndex: 420, startIndex: 390 });
      }
    });
    await act(async () => {
      count.resolve({
        hasMore: true,
        list: [],
        total: action === "空计数" ? null : rows.length,
      });
    });
    if (action === "计数失败" || action === "空计数") {
      await act(async () => {
        press("ArrowDown");
      });
      expect(cardAt(391).isSelected).toBe(true);
      return;
    }
    if (action === "继续等待") {
      expect(mocks.scrollIntoView).toHaveBeenCalledWith({
        behavior: "smooth",
        index: 91,
      });
      expect(cardAt(91).isSelected).toBe(true);
      return;
    }
    expect(mocks.scrollIntoView).not.toHaveBeenCalled();
    if (action === "Enter") {
      expect(commands.pasteClipboardItem).toHaveBeenCalledWith(
        "391",
        false,
        void 0,
      );
    }
    if (action === "Ctrl+C") {
      expect(commands.writeToClipboard).toHaveBeenCalledWith("391", false);
    }
    expect(cardAt(action === "滚动" ? 395 : 390).isSelected).toBe(true);
  },
);

test("首选预览锚点已卸载时跳过空矩形并使用其他已挂载卡片", () => {
  const element = document.createElement("div");
  const rect = { height: 45, left: 10, top: 30, width: 280 };
  element.getBoundingClientRect = () => {
    return rect as DOMRect;
  };
  cardAt(0).rootRef(null);
  cardAt(1).rootRef(document.createElement("div"));
  cardAt(2).rootRef(element);
  expect(mocks.fallbackAnchor?.(42)).toEqual({ ...rect, pointerY: 42 });
});

test.each([false, true])(
  "搜索首项被裁剪后 Enter 粘贴首项并保持深页，延迟刷新 %s",
  async (deferredRefresh) => {
    vi.useFakeTimers();
    rows = Array.from({ length: 500 }, (_, index) => {
      return { id: String(index), isPinned: false } as ClipboardItem;
    });

    await act(async () => {
      clipboardViewState.keyword = "needle";
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });
    await act(async () => {
      mocks.rangeChanged?.({ endIndex: 329, startIndex: 300 });
    });
    await act(async () => {
      mocks.rangeChanged?.({ endIndex: 479, startIndex: 450 });
    });

    if (deferredRefresh) {
      mocks.atTopStateChange?.(false);
      rows.unshift({ id: "new", isPinned: false } as ClipboardItem);
      await act(async () => {
        mocks.listeners.get(TAURI_EVENT.CLIPBOARD_UPDATED)?.({
          payload: { kind: "text" },
        });
      });
    }
    const callsBeforeEnter = listClipboardItems.mock.calls.length;
    await act(async () => {
      mocks.keyboardHandlers.get("keydown")?.(
        new KeyboardEvent("keydown", { cancelable: true, key: "Enter" }),
      );
    });

    expect(
      listClipboardItems.mock.calls.slice(callsBeforeEnter),
    ).toContainEqual([
      expect.objectContaining({ includeTotal: false, offset: 0 }),
    ]);
    expect(commands.pasteClipboardItem).toHaveBeenCalledWith(
      deferredRefresh ? "new" : "0",
      false,
      17,
    );
    for (let index = 450; index <= 479; index += 1) {
      expect(cardAt(index).isSelected).toBe(index === 450);
    }
  },
);

test("排序刷新后旧选中项不在缓存时方向键可重新导航", async () => {
  vi.useFakeTimers();
  rows = Array.from({ length: 500 }, (_, index) => {
    return { id: String(index), isPinned: index === 5 } as ClipboardItem;
  });

  await act(async () => {
    clipboardViewState.keyword = "needle";
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(120);
  });
  vi.useRealTimers();

  const keyDown = mocks.keyboardHandlers.get("keydown");
  await act(async () => {
    for (let index = 0; index < 5; index += 1) {
      keyDown?.(new KeyboardEvent("keydown", { key: "ArrowDown" }));
    }
  });

  const [selectedItem] = rows.splice(5, 1);
  rows.push({ ...selectedItem, isPinned: false });
  const pinResult = deferred<boolean>();
  const refreshPage = deferred<ClipboardItemPage>();
  const callsBeforeRefresh = listClipboardItems.mock.calls.length;
  listClipboardItems.mockImplementationOnce(async () => {
    return refreshPage.promise;
  });
  vi.mocked(commands.toggleClipboardItemPinned).mockReturnValueOnce(
    pinResult.promise,
  );
  await act(async () => {
    mocks.keyboardHandlers.get("keydown")?.(
      new KeyboardEvent("keydown", {
        ctrlKey: true,
        key: "t",
      }),
    );
  });
  await act(async () => {
    pinResult.resolve(false);
    await pinResult.promise;
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  });
  expect(commands.toggleClipboardItemPinned).toHaveBeenCalledWith("5", false);
  expect(listClipboardItems).toHaveBeenCalledTimes(callsBeforeRefresh + 1);

  await act(async () => {
    refreshPage.resolve({
      hasMore: true,
      list: rows.slice(0, 60),
      total: null,
    });
    await refreshPage.promise;
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  await act(async () => {
    mocks.keyboardHandlers.get("keydown")?.(
      new KeyboardEvent("keydown", { key: "ArrowDown" }),
    );
  });
  const nextItemWrapper = mocks.itemContent?.(1);
  expect(isValidElement<{ children: ReactNode }>(nextItemWrapper)).toBe(true);
  if (isValidElement<{ children: ReactNode }>(nextItemWrapper)) {
    const nextItemCard = nextItemWrapper.props.children;
    expect(isValidElement<{ isSelected: boolean }>(nextItemCard)).toBe(true);
    if (isValidElement<{ isSelected: boolean }>(nextItemCard)) {
      expect(nextItemCard.props.isSelected).toBe(true);
    }
  }
  await act(async () => {
    mocks.keyboardHandlers.get("keydown")?.(
      new KeyboardEvent("keydown", { key: "Enter" }),
    );
  });

  expect(commands.pasteClipboardItem).toHaveBeenCalledWith("1", false, void 0);
});

test("删除恢复加载期间方向键尊重预计删除后的列表边界", async () => {
  vi.useFakeTimers();
  rows = Array.from({ length: 500 }, (_, index) => {
    return { id: String(index), isPinned: false } as ClipboardItem;
  });

  await act(async () => {
    clipboardViewState.keyword = "needle";
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(120);
  });
  vi.useRealTimers();
  await act(async () => {
    mocks.rangeChanged?.({ endIndex: 499, startIndex: 497 });
  });
  await act(async () => {
    mocks.keyboardHandlers.get("keydown")?.(
      new KeyboardEvent("keydown", { key: "ArrowDown" }),
    );
  });
  await act(async () => {
    mocks.rangeChanged?.({ endIndex: 29, startIndex: 0 });
  });
  await act(async () => {
    mocks.rangeChanged?.({ endIndex: 229, startIndex: 200 });
  });

  const deletedItem = rows[498];
  vi.mocked(commands.getClipboardItem).mockResolvedValueOnce(deletedItem);
  const deleteResult = deferred<boolean>();
  vi.mocked(commands.deleteClipboardItem).mockReturnValueOnce(
    deleteResult.promise,
  );
  await act(async () => {
    mocks.keyboardHandlers.get("keydown")?.(
      new KeyboardEvent("keydown", {
        ctrlKey: true,
        key: "Delete",
      }),
    );
  });
  await act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  });
  expect(commands.deleteClipboardItem).toHaveBeenCalledWith("498", void 0);

  rows = rows.filter((item) => {
    return item.id !== deletedItem.id;
  });
  const viewport = deferred<void>();
  listClipboardItems.mockClear().mockImplementationOnce(async (query) => {
    await viewport.promise;
    return listPage(query);
  });

  await act(async () => {
    deleteResult.resolve(true);
    await deleteResult.promise;
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  });
  expect(listClipboardItems).toHaveBeenCalledTimes(1);

  await act(async () => {
    mocks.keyboardHandlers.get("keydown")?.(
      new KeyboardEvent("keydown", { key: "ArrowDown" }),
    );
  });

  await act(async () => {
    viewport.resolve();
  });
  expect(cardAt(498).isSelected).toBe(true);

  await act(async () => {
    mocks.keyboardHandlers.get("keydown")?.(
      new KeyboardEvent("keydown", { key: "Enter" }),
    );
  });
  expect(commands.pasteClipboardItem).toHaveBeenCalledWith(
    "499",
    false,
    void 0,
  );
});

test("删除确认期间总数变化不丢弃相邻项恢复目标", async () => {
  vi.useFakeTimers();
  rows = Array.from({ length: 500 }, (_, index) => {
    return { id: String(index), isPinned: false } as ClipboardItem;
  });
  await act(async () => {
    clipboardViewState.keyword = "needle";
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(120);
  });
  vi.useRealTimers();
  await act(async () => {
    for (let index = 0; index < 5; index += 1) {
      mocks.keyboardHandlers.get("keydown")?.(
        new KeyboardEvent("keydown", { key: "ArrowDown" }),
      );
    }
  });
  await act(async () => {
    mocks.rangeChanged?.({ endIndex: 229, startIndex: 200 });
  });
  await act(async () => {
    mocks.rangeChanged?.({ endIndex: 379, startIndex: 350 });
  });

  vi.mocked(commands.getClipboardItem).mockResolvedValueOnce({
    id: "5",
    isPinned: false,
  } as ClipboardItem);
  const deleteResult = deferred<boolean>();
  vi.mocked(commands.deleteClipboardItem).mockReturnValueOnce(
    deleteResult.promise,
  );
  await act(async () => {
    mocks.keyboardHandlers.get("keydown")?.(
      new KeyboardEvent("keydown", {
        ctrlKey: true,
        key: "Delete",
      }),
    );
  });
  await act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  });

  rows.unshift({ id: "new", isPinned: false } as ClipboardItem);
  rows = rows.filter((item) => {
    return item.id !== "5";
  });
  await act(async () => {
    deleteResult.resolve(true);
    await deleteResult.promise;
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  const neighborWrapper = mocks.itemContent?.(5);
  expect(isValidElement<{ children: ReactNode }>(neighborWrapper)).toBe(true);
  if (isValidElement<{ children: ReactNode }>(neighborWrapper)) {
    const neighborCard = neighborWrapper.props.children;
    expect(
      isValidElement<{ isSelected: boolean; item: ClipboardItem }>(
        neighborCard,
      ),
    ).toBe(true);
    if (
      isValidElement<{ isSelected: boolean; item: ClipboardItem }>(neighborCard)
    ) {
      expect(neighborCard.props.item.id).toBe("4");
      expect(neighborCard.props.isSelected).toBe(true);
    }
  }
});

test("列表顺序失效后删除缓存外选中项不使用过期索引恢复相邻项", async () => {
  vi.useFakeTimers();
  rows = Array.from({ length: 500 }, (_, index) => {
    return { id: String(index), isPinned: false } as ClipboardItem;
  });
  await act(async () => {
    clipboardViewState.keyword = "needle";
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(120);
  });
  vi.useRealTimers();

  await act(async () => {
    mocks.rangeChanged?.({ endIndex: 29, startIndex: 0 });
  });
  await act(async () => {
    for (let index = 0; index < 5; index += 1) {
      mocks.keyboardHandlers.get("keydown")?.(
        new KeyboardEvent("keydown", { key: "ArrowDown" }),
      );
    }
  });
  await act(async () => {
    mocks.rangeChanged?.({ endIndex: 229, startIndex: 200 });
  });
  await act(async () => {
    mocks.rangeChanged?.({ endIndex: 379, startIndex: 350 });
  });
  act(() => {
    mocks.atTopStateChange?.(false);
  });

  rows.unshift(
    ...Array.from({ length: 10 }, (_, index) => {
      return { id: `new-${index}`, isPinned: false } as ClipboardItem;
    }),
  );
  await act(async () => {
    mocks.listeners.get(TAURI_EVENT.CLIPBOARD_UPDATED)?.({
      payload: { kind: "text" },
    });
  });
  vi.mocked(commands.getClipboardItem).mockResolvedValueOnce({
    id: "5",
    isPinned: false,
  } as ClipboardItem);

  const callsBeforeDelete = listClipboardItems.mock.calls.length;
  await act(async () => {
    mocks.listeners.get(TAURI_EVENT.CLIPBOARD_MENU_ACTION)?.({
      payload: { action: "delete", itemId: "5" },
    });
  });
  await act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  });

  expect(commands.deleteClipboardItem).toHaveBeenCalledWith("5", void 0);
  const pageReloads = listClipboardItems.mock.calls
    .slice(callsBeforeDelete)
    .filter(([query]) => {
      return (query.limit ?? 0) > 0;
    });
  expect(
    pageReloads.every(([query]) => {
      return query.offset !== 0;
    }),
  ).toBe(true);

  const firstVisibleWrapper = mocks.itemContent?.(350);
  expect(isValidElement<{ children: ReactNode }>(firstVisibleWrapper)).toBe(
    true,
  );
  if (isValidElement<{ children: ReactNode }>(firstVisibleWrapper)) {
    const firstVisibleCard = firstVisibleWrapper.props.children;
    expect(isValidElement<{ isSelected: boolean }>(firstVisibleCard)).toBe(
      true,
    );
    if (isValidElement<{ isSelected: boolean }>(firstVisibleCard)) {
      expect(firstVisibleCard.props.isSelected).toBe(true);
    }
  }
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

  listClipboardItems.mockImplementation(listPage);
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
  listClipboardItems.mockImplementation(listPage);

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

  listClipboardItems.mockImplementation(listPage);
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

test("性能模式合并隐藏期间的更新，连续复制不会延长 200ms 窗口，唤醒时立即补刷", async () => {
  vi.useFakeTimers();
  mocks.lifecycle.visible = false;
  mocks.lifecycle.phase = "hiddenWarm";
  await act(async () => {
    settingsState.clipboard.window.lightweightMode = false;
    root.render(createElement(List));
  });
  const updated = mocks.listeners.get(TAURI_EVENT.CLIPBOARD_UPDATED);
  listClipboardItems.mockClear();
  await act(async () => {
    updated?.({ payload: { kind: "text" } });
    await vi.advanceTimersByTimeAsync(150);
    updated?.({ payload: { deduplicated: true, kind: "text" } });
    await vi.advanceTimersByTimeAsync(49);
  });
  expect(listClipboardItems).not.toHaveBeenCalled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(listClipboardItems).toHaveBeenCalledTimes(2);
  listClipboardItems.mockClear();
  await act(async () => {
    updated?.({ payload: { kind: "text" } });
  });
  expect(listClipboardItems).not.toHaveBeenCalled();
  mocks.lifecycle.visible = true;
  mocks.lifecycle.phase = "visible";
  await act(async () => {
    root.render(createElement(List));
  });
  expect(listClipboardItems).toHaveBeenCalledTimes(2);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(listClipboardItems).toHaveBeenCalledTimes(2);
});

test("轻量模式无变更休眠后重开复用列表，不发出列表和计数请求", async () => {
  mocks.lifecycle.visible = false;
  mocks.lifecycle.phase = "dormant";
  await act(async () => {
    root.render(createElement(List));
  });
  listClipboardItems.mockClear();
  mocks.lifecycle.visible = true;
  mocks.lifecycle.phase = "visible";
  await act(async () => {
    root.render(createElement(List));
  });
  expect(listClipboardItems).not.toHaveBeenCalled();
  expect(clipboardStatsState.total).toBe(90);
});

test("休眠期间有更新时切到性能模式立即补刷，无需再复制或打开窗口", async () => {
  mocks.lifecycle.visible = false;
  mocks.lifecycle.phase = "dormant";
  await act(async () => {
    root.render(createElement(List));
  });
  listClipboardItems.mockClear();
  await act(async () => {
    mocks.listeners.get(TAURI_EVENT.CLIPBOARD_UPDATED)?.({
      payload: { kind: "text" },
    });
  });
  expect(listClipboardItems).not.toHaveBeenCalled();
  mocks.lifecycle.phase = "hiddenWarm";
  await act(async () => {
    settingsState.clipboard.window.lightweightMode = false;
    root.render(createElement(List));
  });
  expect(listClipboardItems).toHaveBeenCalledTimes(2);
});
test("性能模式在首屏就绪后预热，关闭全部预览入口时跳过", async () => {
  vi.useFakeTimers();
  vi.mocked(commands.prewarmClipboardPreview).mockClear();
  await act(async () => {
    settingsState.clipboard.window.lightweightMode = false;
    root.render(createElement(List));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60);
  });
  expect(commands.prewarmClipboardPreview).not.toHaveBeenCalled();
  await act(async () => {
    settingsState.clipboard.preview.spaceEnabled = true;
    root.render(createElement(List));
  });
  expect(commands.prewarmClipboardPreview).not.toHaveBeenCalled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60);
  });
  expect(commands.prewarmClipboardPreview).toHaveBeenCalledTimes(1);
});
