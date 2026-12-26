import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as commands from "@/commands";
import { TAURI_EVENT } from "@/constants/events";
import Header from "@/pages/Clipboard/components/Header";
import { replaceSearchInputText } from "@/pages/Clipboard/components/SearchInput";
import { clipboardViewState } from "@/stores/clipboardView";
import { clipboardWindowState } from "@/stores/clipboardWindow";
import { settingsState } from "@/stores/settings";
import { deferred } from "./deferred";

const mocks = vi.hoisted(() => {
  return {
    lifecycle: { visible: true },
    open: vi.fn<() => void>(),
    settled: vi.fn<(name: string) => void>(),
  };
});

vi.mock("@/commands", () => {
  return {
    getClipboardWindowPinned: vi.fn(),
    setClipboardWindowEditing: vi.fn(),
    takePendingQuickPaste: vi.fn(),
  };
});
vi.mock("@/hooks/useTauriListen", () => {
  return {
    useTauriListen: (
      event: string,
      open: typeof mocks.open,
      settled: typeof mocks.settled,
    ) => {
      if (event !== TAURI_EVENT.QUICK_PASTE_OPEN) return;
      mocks.open = open;
      mocks.settled = settled;
    },
  };
});
vi.mock("@/stores/windowLifecycle", () => {
  return { windowLifecycleState: mocks.lifecycle };
});
vi.mock("@/hooks/useWindowLifecycle", () => {
  return {
    useWindowLifecycle: () => {
      return mocks.lifecycle;
    },
  };
});
vi.mock("@/stores/settings", async () => {
  const { proxy } = await import("valtio");
  return {
    settingsState: proxy({
      clipboard: { search: { clearOnHide: true, defaultFocus: false } },
    }),
  };
});
vi.mock("@/utils/is", () => {
  return {
    isWinClipboardWindow: () => {
      return true;
    },
  };
});
vi.mock("react-i18next", () => {
  return {
    useTranslation: () => {
      return {
        t: (key: string) => {
          return key;
        },
      };
    },
  };
});
vi.mock("@/components/Tooltip", () => {
  return {
    default: (props: { children: ReactNode }) => {
      return props.children;
    },
  };
});
vi.mock("@/components/Dropdown", () => {
  return {
    default: () => {
      return null;
    },
  };
});
vi.mock("@/components/KeyHint", () => {
  return {
    default: (props: { hintKey: string; onKeyPress: () => void }) => {
      return (
        <button
          data-key={props.hintKey}
          onClick={props.onKeyPress}
          type="button"
        >
          Shortcut
        </button>
      );
    },
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function renderHeader(visible: boolean) {
  mocks.lifecycle.visible = visible;
  await act(async () => {
    root.render(<Header />);
  });
}

async function openPanel() {
  await act(async () => {
    container
      .querySelector<HTMLButtonElement>('[aria-label="savedClips.open"]')
      ?.click();
  });
  expect(clipboardWindowState.savedClipsOpen).toBe(true);
}

beforeEach(async () => {
  vi.mocked(commands.getClipboardWindowPinned).mockResolvedValue(false);
  vi.mocked(commands.setClipboardWindowEditing)
    .mockReset()
    .mockResolvedValue(void 0);
  vi.mocked(commands.takePendingQuickPaste)
    .mockReset()
    .mockResolvedValue(false);
  clipboardWindowState.savedClipsOpen = false;
  clipboardViewState.keyword = "";
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await renderHeader(true);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  vi.restoreAllMocks();
  vi.useRealTimers();
  settingsState.clipboard.search.defaultFocus = false;
  container.remove();
  clipboardWindowState.savedClipsOpen = false;
});

test("主窗口恢复且文档已有焦点时，默认搜索不等待首帧和原生回执", async () => {
  await renderHeader(false);
  settingsState.clipboard.search.defaultFocus = true;
  vi.useFakeTimers();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const focus = deferred<void>();
  vi.mocked(commands.setClipboardWindowEditing).mockReturnValueOnce(
    focus.promise,
  );
  await renderHeader(true);
  const input = container.querySelector("input") as HTMLInputElement;
  expect(document.activeElement).toBe(input);
  await act(async () => {
    replaceSearchInputText(input, "r");
  });
  focus.resolve(void 0);
  expect(clipboardViewState.keyword).toBe("r");
  expect(input.selectionStart).toBe(1);
});

test("文档未激活时立即请求原生聚焦，隐藏后忽略回执", async () => {
  await renderHeader(false);
  settingsState.clipboard.search.defaultFocus = true;
  vi.useFakeTimers();
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const focus = deferred<void>();
  vi.mocked(commands.setClipboardWindowEditing).mockReturnValueOnce(
    focus.promise,
  );
  await renderHeader(true);
  expect(commands.setClipboardWindowEditing).toHaveBeenCalledWith(true);
  await renderHeader(false);
  await act(async () => {
    focus.resolve(void 0);
  });
  expect(document.activeElement).not.toBe(container.querySelector("input"));
});

test("打开收藏后不消费迟到的快捷键补领回执，隐藏再快速打开聚焦历史搜索", async () => {
  const pending = deferred<boolean>();
  vi.mocked(commands.takePendingQuickPaste).mockReturnValueOnce(
    pending.promise,
  );
  mocks.settled(TAURI_EVENT.QUICK_PASTE_OPEN);
  await openPanel();
  await act(async () => {
    pending.resolve(true);
  });
  expect(clipboardWindowState.savedClipsOpen).toBe(true);
  expect(document.activeElement).not.toBe(container.querySelector("input"));
  await renderHeader(false);
  expect(clipboardWindowState.savedClipsOpen).toBe(false);
  vi.mocked(commands.takePendingQuickPaste).mockRejectedValueOnce(
    new Error("unavailable"),
  );
  await act(async () => {
    mocks.open();
  });
  await renderHeader(true);
  expect(document.activeElement).toBe(container.querySelector("input"));
});

test("原生聚焦回执晚于窗口隐藏时不能唤醒搜索框或拦截首字符", async () => {
  const focus = deferred<void>();
  vi.mocked(commands.setClipboardWindowEditing).mockReturnValueOnce(
    focus.promise,
  );
  await act(async () => {
    mocks.open();
  });
  await renderHeader(false);
  await act(async () => {
    focus.resolve(void 0);
  });
  await renderHeader(true);
  const event = new KeyboardEvent("keydown", { cancelable: true, key: "x" });
  window.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(false);
  expect(document.activeElement).not.toBe(container.querySelector("input"));
  expect(clipboardViewState.keyword).toBe("");
});

test("手动输入已经接管了首字符时，延迟聚焦不能重新选中它", async () => {
  const focus = deferred<void>();
  vi.mocked(commands.setClipboardWindowEditing).mockReturnValueOnce(
    focus.promise,
  );
  await act(async () => {
    mocks.open();
  });
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { cancelable: true, key: "r" }),
    );
    focus.resolve(void 0);
  });
  const search = container.querySelector("input");
  expect(search?.value).toBe("r");
  expect(search?.selectionStart).toBe(1);
  expect(search?.selectionEnd).toBe(1);
});

/**
 * 模拟原生窗口已激活但 WebView 尚未接受首次 DOM 聚焦。
 */
async function delayDocumentFocus() {
  vi.useFakeTimers();
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const input = container.querySelector("input") as HTMLInputElement;
  const focus = vi.spyOn(input, "focus").mockImplementationOnce(() => {});
  await act(async () => {
    mocks.open();
  });
  expect(focus).toHaveBeenCalledTimes(1);
  input.value = "search";
  return { focus, input };
}

test("窗口延迟获得焦点时仅补选一次搜索内容", async () => {
  const { focus, input } = await delayDocumentFocus();
  window.dispatchEvent(new Event("focus"));
  expect(document.activeElement).toBe(input);
  expect(input.selectionStart).toBe(0);
  expect(input.selectionEnd).toBe(input.value.length);
  input.blur();
  vi.advanceTimersByTime(350);
  window.dispatchEvent(new Event("focus"));
  expect(focus).toHaveBeenCalledTimes(2);
});

test("补偿聚焦不会重选已接管输入的搜索框", async () => {
  const { focus, input } = await delayDocumentFocus();
  await act(async () => {
    input.focus();
  });
  input.value = "new";
  input.setSelectionRange(2, 2);
  window.dispatchEvent(new Event("focus"));
  expect(focus).toHaveBeenCalledTimes(2);
  expect(input.selectionStart).toBe(2);
  expect(input.selectionEnd).toBe(2);
});

test.each(["hidden", "pointerdown", "timeout"])(
  "%s 后不响应迟到的窗口焦点",
  async (reason) => {
    const { focus, input } = await delayDocumentFocus();
    if (reason === "hidden") mocks.lifecycle.visible = false;
    if (reason === "pointerdown")
      window.dispatchEvent(new Event("pointerdown"));
    if (reason === "timeout") {
      vi.advanceTimersByTime(300);
      expect(focus).toHaveBeenCalledTimes(2);
      input.blur();
    }
    window.dispatchEvent(new Event("focus"));
    vi.advanceTimersByTime(350);
    expect(focus).toHaveBeenCalledTimes(reason === "timeout" ? 2 : 1);
  },
);

test("搜索框已聚焦时再次按搜索快捷键全选已有搜索词", async () => {
  await renderHeader(true);
  const input = container.querySelector("input");
  if (!input) throw new Error("missing search field");
  await act(async () => {
    input.focus();
    replaceSearchInputText(input, "search");
  });
  await act(async () => {
    input.setSelectionRange(6, 6);
    container.querySelector<HTMLButtonElement>('[data-key="F"]')?.click();
  });
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, 6]);
});
