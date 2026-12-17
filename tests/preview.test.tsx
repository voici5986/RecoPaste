import { act, createElement, type FC, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type {
  ClipboardPreviewPayload,
  ClipboardPreviewState,
} from "@/commands";
import * as commands from "@/commands";
import { TAURI_EVENT } from "@/constants/events";
import { WINDOW_LABEL } from "@/constants/windows";
import Preview from "@/pages/Preview";
import { PREVIEW_EXIT_ANIMATION_MS } from "@/pages/Preview/constants";
import { deferred } from "./deferred";

const mocks = vi.hoisted(() => {
  return {
    eventOrder: [] as string[],
    listeners: new Map<string, (event: { payload: unknown }) => void>(),
    listenGate: null as {
      promise: Promise<void>;
      resolve: () => void;
    } | null,
  };
});

vi.mock("@/commands", () => {
  return {
    getClipboardPreviewPayload: vi.fn(),
    getClipboardPreviewState: vi.fn(),
  };
});

vi.mock("@tauri-apps/api/event", () => {
  return {
    listen: vi.fn(
      async (event: string, handler: (event: { payload: unknown }) => void) => {
        await mocks.listenGate?.promise;
        mocks.eventOrder.push(`listen:${event}`);
        mocks.listeners.set(event, handler);

        return () => {
          mocks.listeners.delete(event);
        };
      },
    ),
  };
});

vi.mock("antd", () => {
  return { Spin: () => null };
});

vi.mock("motion/react", () => {
  const Panel: FC<{ animate: string; children: ReactNode }> = (props) => {
    const { animate, children } = props;

    return createElement("div", { "data-preview-state": animate }, children);
  };

  return {
    motion: {
      circle: () => null,
      div: Panel,
      path: () => null,
      svg: () => null,
    },
  };
});

vi.mock("@/stores/settings", async () => {
  const { proxy } = await import("valtio");

  return {
    settingsState: proxy({
      clipboard: { sensitive: { redactSecrets: false } },
    }),
  };
});

vi.mock("@/utils/log", () => {
  return { log: { error: vi.fn() } };
});

vi.mock("@/pages/Preview/components/PreviewContent", () => {
  const PreviewContent: FC<{ payload: ClipboardPreviewPayload | null }> = (
    props,
  ) => {
    const { payload } = props;

    return createElement("div", null, payload?.text ?? "loading");
  };

  return { PreviewContent, PreviewHeader: () => null };
});

vi.mock("@/pages/Preview/components/PreviewContentTransition", () => {
  const Transition: FC<{ children: ReactNode }> = (props) => {
    const { children } = props;

    return children;
  };

  return { default: Transition };
});

vi.mock("@/pages/Preview/measurement", () => {
  return {
    hasMeasuredPanelSize: () => true,
    useMeasuredPanelSize: () => ({ height: 160, width: 320 }),
  };
});

vi.mock("@/pages/Preview/motion", () => {
  return {
    usePreviewMotion: () => ({
      panelStyle: {},
      path: "",
      sourceDotX: 0,
      sourceDotY: 0,
      targetDotX: 0,
      targetDotY: 0,
    }),
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const previewState: ClipboardPreviewState = {
  anchor: { height: 80, left: 100, top: 100, width: 300 },
  clipboardWindow: null,
  itemId: "preview-item",
  layout: {
    overlayRect: { height: 1080, left: 0, top: 0, width: 1920 },
    panelRect: { height: 480, left: 440, top: 100, width: 480 },
    placement: "right",
    sourceRect: { height: 80, left: 100, top: 100, width: 300 },
  },
  requestId: 2,
  scaleFactor: 1,
  sessionId: 1,
  workArea: { height: 1080, width: 1920, x: 0, y: 0 },
};
const previewPayload: ClipboardPreviewPayload = {
  files: [],
  id: "preview-item",
  imageExists: false,
  imageHeight: null,
  imagePath: null,
  imageWidth: null,
  isSensitive: false,
  kind: "text",
  size: null,
  subKind: null,
  text: "预览内容应保持显示",
  totalFiles: 0,
  updatedAt: "2026-12-17T00:00:00Z",
};
const getClipboardPreviewState = vi.mocked(commands.getClipboardPreviewState);
const getClipboardPreviewPayload = vi.mocked(
  commands.getClipboardPreviewPayload,
);
let initialState: ReturnType<typeof deferred<ClipboardPreviewState | null>>;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  vi.useFakeTimers();
  mocks.eventOrder.length = 0;
  mocks.listeners.clear();
  let resolveListenGate!: () => void;
  const listenGate = new Promise<void>((resolve) => {
    resolveListenGate = resolve;
  });
  mocks.listenGate = { promise: listenGate, resolve: resolveListenGate };
  initialState = deferred<ClipboardPreviewState | null>();
  getClipboardPreviewState.mockReset().mockImplementation(() => {
    mocks.eventOrder.push("snapshot");
    return initialState.promise;
  });
  getClipboardPreviewPayload.mockReset().mockResolvedValue(previewPayload);
  container = document.createElement("div");
  root = createRoot(container);

  await act(async () => {
    root.render(createElement(Preview));
  });

  expect(getClipboardPreviewState).not.toHaveBeenCalled();
  expect(mocks.listeners.size).toBe(0);

  mocks.listenGate.resolve();
  await act(async () => {
    await mocks.listenGate?.promise;
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(getClipboardPreviewState).toHaveBeenCalledTimes(1);
  expect(mocks.eventOrder).toEqual([
    `listen:${TAURI_EVENT.PREVIEW_UPDATED}`,
    `listen:${TAURI_EVENT.WINDOW_BEFORE_DESTROY}`,
    "snapshot",
  ]);
  expect(mocks.listeners.get(TAURI_EVENT.PREVIEW_UPDATED)).toBeTypeOf(
    "function",
  );
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });

  vi.useRealTimers();
});

/**
 * 经真实 Tauri 订阅入口推送状态，并等待真实 payload hook 更新 DOM。
 */
async function emitPreviewUpdated(state: ClipboardPreviewState | null) {
  await act(async () => {
    mocks.listeners.get(TAURI_EVENT.PREVIEW_UPDATED)?.({ payload: state });
  });
}

test("初始 show 正常显示，close 事件在退出动画结束后移除内容", async () => {
  await act(async () => {
    initialState.resolve(previewState);
  });

  expect(
    container.querySelector('[data-preview-state="open"]')?.textContent,
  ).toBe(previewPayload.text);
  expect(getClipboardPreviewPayload).toHaveBeenCalledWith(previewState.itemId);

  await emitPreviewUpdated(null);

  expect(container.querySelector('[data-preview-state="open"]')).toBeNull();

  await act(async () => {
    vi.advanceTimersByTime(PREVIEW_EXIT_ANIMATION_MS);
  });

  expect(container.textContent).toBe("");
});

test("较新的 show 事件先到时，旧 initial null 响应不得清空已显示内容", async () => {
  await emitPreviewUpdated(previewState);

  expect(
    container.querySelector('[data-preview-state="open"]')?.textContent,
  ).toBe(previewPayload.text);

  await act(async () => {
    initialState.resolve(null);
  });

  await act(async () => {
    vi.advanceTimersByTime(PREVIEW_EXIT_ANIMATION_MS);
  });

  expect(container.textContent).toBe(previewPayload.text);
  expect(
    container.querySelector('[data-preview-state="open"]')?.textContent,
  ).toBe(previewPayload.text);
});

test("较新的 close 事件先到时，旧 initial show 响应不得复活预览", async () => {
  await emitPreviewUpdated(null);

  expect(container.querySelector('[data-preview-state="open"]')).toBeNull();

  await act(async () => {
    initialState.resolve(previewState);
  });

  await act(async () => {
    vi.advanceTimersByTime(PREVIEW_EXIT_ANIMATION_MS);
  });

  expect(container.querySelector('[data-preview-state="open"]')).toBeNull();
  expect(container.textContent).toBe("");
});

test("收到 WINDOW_BEFORE_DESTROY 后丢弃旧 initial state 请求", async () => {
  await act(async () => {
    mocks.listeners.get(TAURI_EVENT.WINDOW_BEFORE_DESTROY)?.({
      payload: {
        deadlineMs: 1000,
        generation: 1,
        label: WINDOW_LABEL.PREVIEW,
      },
    });
    initialState.resolve(previewState);
  });

  await act(async () => {
    vi.advanceTimersByTime(PREVIEW_EXIT_ANIMATION_MS);
  });

  expect(container.querySelector('[data-preview-state="open"]')).toBeNull();
  expect(container.textContent).toBe("");
});
