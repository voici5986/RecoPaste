import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as commands from "@/commands";
import { TAURI_EVENT } from "@/constants/events";
import Header from "@/pages/Clipboard/components/Header";
import { clipboardViewState } from "@/stores/clipboardView";
import { clipboardWindowState } from "@/stores/clipboardWindow";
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
    default: () => {
      return null;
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
  container.remove();
  clipboardWindowState.savedClipsOpen = false;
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
