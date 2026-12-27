import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { setClipboardWindowEditing } from "@/commands";
import { TAURI_EVENT } from "@/constants/events";
import { useClipboardWindowEditableFocus } from "@/hooks/useClipboardWindowEditableFocus";
import { useKeyboardEvent } from "@/hooks/useKeyboardEvent";
import { clipboardWindowState } from "@/stores/clipboardWindow";
import type { KeyboardNavEventPayload } from "@/types/events";

const mocks = vi.hoisted(() => {
  return {
    keyDown: vi.fn(),
    nativeKey: vi.fn<(event: { payload: KeyboardNavEventPayload }) => void>(),
  };
});

vi.mock("@/commands", () => {
  return { setClipboardWindowEditing: vi.fn() };
});
vi.mock("@/utils/is", () => {
  return {
    isWinClipboardWindow: () => {
      return true;
    },
  };
});
vi.mock("@/hooks/useTauriListen", () => {
  return {
    useTauriListen: (event: string, handler: typeof mocks.nativeKey) => {
      if (event === TAURI_EVENT.KEYBOARD_NAV) mocks.nativeKey = handler;
    },
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function Probe() {
  useKeyboardEvent("keydown", mocks.keyDown);
  useClipboardWindowEditableFocus();

  return (
    <>
      <input />
      <button type="button">Copy</button>
    </>
  );
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  clipboardWindowState.savedClipsOpen = false;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<Probe />);
  });
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  clipboardWindowState.savedClipsOpen = false;
  vi.useRealTimers();
});

test("收藏面板隔离浏览器及原生导航键，关闭后重新交给历史列表", () => {
  const button = container.querySelector("button") as HTMLButtonElement;
  clipboardWindowState.savedClipsOpen = true;
  button.focus();
  for (const key of [
    "Enter",
    "Escape",
    "ArrowDown",
    "ArrowRight",
    "Tab",
    " ",
    "f",
  ]) {
    const input = { ctrlKey: key === "f", key };
    const event = new KeyboardEvent("keydown", {
      ...input,
      bubbles: true,
      cancelable: true,
    });
    button.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    mocks.nativeKey({ payload: { ...input, type: "keydown" } });
  }
  expect(mocks.keyDown).not.toHaveBeenCalled();
  clipboardWindowState.savedClipsOpen = false;
  button.dispatchEvent(
    new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }),
  );
  mocks.nativeKey({ payload: { key: "ArrowRight", type: "keydown" } });
  expect(mocks.keyDown).toHaveBeenCalledTimes(2);
});

test("面板从搜索框切到按钮后仍能接收键盘输入", async () => {
  await act(async () => {
    clipboardWindowState.savedClipsOpen = true;
    container.querySelector("input")?.focus();
    container.querySelector("button")?.focus();
    vi.advanceTimersByTime(100);
  });
  expect(setClipboardWindowEditing).toHaveBeenCalledWith(true);
  expect(setClipboardWindowEditing).not.toHaveBeenCalledWith(false);
});

test("输入法组合输入期间不把 Enter 或方向键交给列表快捷键", () => {
  const input = container.querySelector("input") as HTMLInputElement;
  input.setAttribute("data-allow-global-keyboard", "true");
  input.focus();

  for (const key of ["Enter", "ArrowDown"]) {
    const event = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      isComposing: true,
      key,
    });
    input.dispatchEvent(event);
  }

  expect(mocks.keyDown).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(input);
});

test("IME 兼容 keyCode 229 时不触发全局快捷键", () => {
  const input = container.querySelector("input") as HTMLInputElement;
  input.setAttribute("data-allow-global-keyboard", "true");
  input.focus();

  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    key: "Enter",
  });
  Object.defineProperty(event, "keyCode", { configurable: true, value: 229 });
  input.dispatchEvent(event);

  expect(mocks.keyDown).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(input);
});
