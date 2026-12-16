import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as commands from "@/commands";
import { TAURI_EVENT } from "@/constants/events";
import { WINDOW_OPEN_SELECTION_PRESERVE } from "@/constants/windowOpenSelection";
import List from "@/pages/Clipboard/components/List";
import { clipboardStatsState } from "@/stores/clipboardStats";
import { clipboardViewState } from "@/stores/clipboardView";
import { settingsState } from "@/stores/settings";
import type { ClipboardItem } from "@/types/clipboard";

const mocks = vi.hoisted(() => {
  return {
    atTopStateChange: null as ((atTop: boolean) => void) | null,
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
  return { useKeyboardEvent: () => {} };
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
  mocks.listeners.clear();
  mocks.rangeChanged = null;
  clipboardStatsState.total = null;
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
        sort: "updatedAt",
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
    expect.objectContaining({ includeTotal: true, offset: 0 }),
  );
  expect(clipboardStatsState.total).toBe(90);
});
