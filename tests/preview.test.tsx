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
import { settingsState } from "@/stores/settings";
import { deferred } from "./deferred";

const mocks = vi.hoisted(() => {
  return {
    eventOrder: [] as string[],
    lastMotionInput: null as {
      active: boolean;
      panelRect: { height: number; left: number; top: number; width: number };
    } | null,
    listeners: new Map<string, (event: { payload: unknown }) => void>(),
    listenGate: null as {
      promise: Promise<void>;
      resolve: () => void;
    } | null,
    previewRenderCount: 0,
  };
});

vi.mock("@/commands", () => {
  return {
    getClipboardPreviewPayload: vi.fn(),
    getClipboardPreviewState: vi.fn(),
    setClipboardPreviewPanelHeight: vi.fn(),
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
  const PreviewContent: FC<{
    payload: ClipboardPreviewPayload | null;
  }> = (props) => {
    const { payload } = props;

    return createElement(
      "div",
      null,
      payload?.text ?? payload?.kind ?? "loading",
    );
  };

  return {
    PreviewContent,
    PreviewHeader: () => null,
    PreviewTextMeasure: () => null,
  };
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
    useMeasuredPanelSize: () => ({
      ref: () => {},
      size: { height: 160, width: 320 },
    }),
  };
});

vi.mock("@/pages/Preview/motion", () => {
  return {
    usePreviewMotion: (
      active: boolean,
      panelRect: { height: number; left: number; top: number; width: number },
    ) => {
      mocks.previewRenderCount += 1;
      mocks.lastMotionInput = { active, panelRect };

      return {
        panelStyle: {},
        path: "",
        sourceDotX: 0,
        sourceDotY: 0,
        targetDotX: 0,
        targetDotY: 0,
      };
    },
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const previewState: ClipboardPreviewState = {
  anchor: { height: 80, left: 100, top: 100, width: 300 },
  clipboardWindow: null,
  itemId: "preview-item",
  itemUpdatedAt: "2026-12-17T00:00:00Z",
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
  textCharCount: 9,
  textState: "plain",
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
  settingsState.clipboard.sensitive.redactSecrets = false;
  vi.useFakeTimers();
  mocks.previewRenderCount = 0;
  mocks.lastMotionInput = null;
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
  vi.mocked(commands.setClipboardPreviewPanelHeight)
    .mockReset()
    .mockResolvedValue();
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
  expect(getClipboardPreviewPayload).toHaveBeenCalledWith(
    previewState.itemId,
    expect.any(AbortSignal),
  );

  await emitPreviewUpdated(null);

  expect(container.querySelector('[data-preview-state="open"]')).toBeNull();
  expect(
    container.querySelector('[data-preview-state="closed"]')?.textContent,
  ).toBe(previewPayload.text);

  await act(async () => {
    vi.advanceTimersByTime(PREVIEW_EXIT_ANIMATION_MS);
  });

  expect(container.textContent).toBe("");
});

test("切换和关闭预览时立即取消未完成的读取，不等待退出动画", async () => {
  const pending = deferred<ClipboardPreviewPayload | null>();
  getClipboardPreviewPayload.mockReturnValue(pending.promise);
  await emitPreviewUpdated(previewState);
  const first = getClipboardPreviewPayload.mock.calls[0][1];
  expect(first.aborted).toBe(false);
  await emitPreviewUpdated({
    ...previewState,
    itemId: "another",
    requestId: 3,
  });
  expect(first.aborted).toBe(true);
  const second = getClipboardPreviewPayload.mock.calls[1][1];
  expect(second.aborted).toBe(false);
  await emitPreviewUpdated(null);
  expect(second.aborted).toBe(true);
  await act(async () => {
    pending.resolve(previewPayload);
  });
  expect(container.textContent).not.toContain(previewPayload.text);
});

test("同一条记录的位置更新不会重新读取预览内容", async () => {
  const pendingPayload = deferred<ClipboardPreviewPayload | null>();
  getClipboardPreviewPayload.mockReturnValue(pendingPayload.promise);

  await emitPreviewUpdated(previewState);

  expect(getClipboardPreviewPayload).toHaveBeenCalledTimes(1);

  await emitPreviewUpdated({
    ...previewState,
    anchor: { ...previewState.anchor, pointerY: 124 },
    layout: {
      ...previewState.layout,
      sourceRect: { ...previewState.layout.sourceRect, top: 124 },
    },
  });

  expect(getClipboardPreviewPayload).toHaveBeenCalledTimes(1);

  await act(async () => {
    pendingPayload.resolve(previewPayload);
  });
});

test("上报当前请求的实测高度，移动锚点和退出动画不重复上报", async () => {
  await emitPreviewUpdated(previewState);
  expect(commands.setClipboardPreviewPanelHeight).toHaveBeenCalledWith(
    2,
    1,
    160,
  );
  await emitPreviewUpdated({
    ...previewState,
    layout: {
      ...previewState.layout,
      sourceRect: { ...previewState.layout.sourceRect, top: 144 },
    },
  });
  await emitPreviewUpdated(null);
  expect(commands.setClipboardPreviewPanelHeight).toHaveBeenCalledTimes(1);
});

test("payload 加载期间先上报空状态命中高度", async () => {
  const pendingPayload = deferred<ClipboardPreviewPayload | null>();
  getClipboardPreviewPayload.mockReturnValue(pendingPayload.promise);

  await emitPreviewUpdated(previewState);

  expect(commands.setClipboardPreviewPanelHeight).toHaveBeenCalledWith(
    2,
    1,
    160,
  );

  await act(async () => {
    pendingPayload.resolve(previewPayload);
  });
});

test("同条目位置事件只渲染一次，并在关闭时保留最新位置", async () => {
  await emitPreviewUpdated(previewState);
  const rendersBeforeMove = mocks.previewRenderCount;
  const movedState: ClipboardPreviewState = {
    ...previewState,
    anchor: { ...previewState.anchor, pointerY: 180 },
    layout: {
      ...previewState.layout,
      sourceRect: { ...previewState.layout.sourceRect, left: 180, top: 180 },
    },
  };

  await emitPreviewUpdated(movedState);

  expect(mocks.previewRenderCount - rendersBeforeMove).toBe(1);
  const movedPanelRect = mocks.lastMotionInput?.panelRect;

  await emitPreviewUpdated(null);

  expect(
    container.querySelector('[data-preview-state="closed"]')?.textContent,
  ).toBe(previewPayload.text);
  expect(mocks.lastMotionInput).toEqual({
    active: false,
    panelRect: movedPanelRect,
  });
});

test("同条目版本变化后重新读取 payload，不复用旧版本缓存", async () => {
  await emitPreviewUpdated(previewState);
  const updatedPayload: ClipboardPreviewPayload = {
    ...previewPayload,
    text: "更新后的内容",
    updatedAt: "2026-12-19T00:00:00Z",
  };
  getClipboardPreviewPayload.mockResolvedValueOnce(updatedPayload);

  await emitPreviewUpdated({
    ...previewState,
    itemUpdatedAt: updatedPayload.updatedAt,
    requestId: previewState.requestId + 1,
  });

  expect(getClipboardPreviewPayload).toHaveBeenCalledTimes(2);
  expect(
    container.querySelector('[data-preview-state="open"]')?.textContent,
  ).toBe(updatedPayload.text);
});

test("响应与请求的条目或版本不一致时，不显示也不写入其他条目的缓存", async () => {
  const moved = { ...previewPayload, id: "another", text: "其他条目" };
  const stale = {
    ...previewPayload,
    text: "错误版本",
    updatedAt: "2026-12-18T00:00:00Z",
  };
  getClipboardPreviewPayload
    .mockResolvedValueOnce(moved)
    .mockResolvedValueOnce(stale);
  await emitPreviewUpdated(previewState);
  expect(container.textContent).not.toContain(moved.text);
  await emitPreviewUpdated({ ...previewState, requestId: 3 });
  expect(container.textContent).not.toContain(stale.text);
  await emitPreviewUpdated({ ...previewState, itemId: moved.id, requestId: 4 });
  await emitPreviewUpdated({
    ...previewState,
    itemUpdatedAt: stale.updatedAt,
    requestId: 5,
  });
  expect(getClipboardPreviewPayload).toHaveBeenCalledTimes(4);
});

test("隐私设置变化会移除旧正文，拒收迟到或遮蔽状态不符的敏感结果", async () => {
  const full = {
    ...previewPayload,
    isSensitive: true,
    text: "PRIVATE PREVIEW",
  };
  const masked = {
    ...full,
    text: "****",
    textCharCount: null,
    textState: "redacted" as const,
  };
  getClipboardPreviewPayload
    .mockResolvedValueOnce(full)
    .mockResolvedValueOnce(full)
    .mockResolvedValueOnce(masked);
  await emitPreviewUpdated(previewState);
  expect(container.textContent).toContain(full.text);
  await act(async () => {
    settingsState.clipboard.sensitive.redactSecrets = true;
  });
  expect(container.textContent).not.toContain(full.text);
  await emitPreviewUpdated({ ...previewState, requestId: 3 });
  expect(container.textContent).toContain(masked.text);
  const pending = deferred<ClipboardPreviewPayload | null>();
  getClipboardPreviewPayload
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(masked);
  await act(async () => {
    settingsState.clipboard.sensitive.redactSecrets = false;
  });
  expect(container.textContent).not.toContain(full.text);
  await act(async () => {
    settingsState.clipboard.sensitive.redactSecrets = true;
  });
  await act(async () => {
    pending.resolve(full);
  });
  expect(container.textContent).toContain(masked.text);
  expect(container.textContent).not.toContain(full.text);
});

test.each(["image", "files"] as const)(
  "文本遮蔽设置不会拒收没有文本状态的敏感 %s，也不让它进入缓存",
  async (kind) => {
    await act(async () => {
      settingsState.clipboard.sensitive.redactSecrets = true;
    });
    getClipboardPreviewPayload.mockResolvedValue({
      ...previewPayload,
      isSensitive: true,
      kind,
      text: null,
      textCharCount: null,
      textState: null,
    });
    await emitPreviewUpdated(previewState);
    expect(container.textContent).toContain(kind);
    await emitPreviewUpdated(null);
    expect(container.textContent).not.toContain(kind);
    await emitPreviewUpdated({ ...previewState, requestId: 3, sessionId: 2 });
    expect(getClipboardPreviewPayload).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain(kind);
  },
);

test("切换到已缓存条目时当前内容同步保留且不闪 loading", async () => {
  await emitPreviewUpdated(previewState);

  expect(
    container.querySelector('[data-preview-state="open"]')?.textContent,
  ).toBe(previewPayload.text);

  await emitPreviewUpdated({
    ...previewState,
    requestId: previewState.requestId + 1,
  });

  expect(
    container.querySelector('[data-preview-state="open"]')?.textContent,
  ).toBe(previewPayload.text);
  expect(getClipboardPreviewPayload).toHaveBeenCalledTimes(1);
});

test("快速切换时旧条目的迟到内容不会替换当前预览", async () => {
  const firstPayload = deferred<ClipboardPreviewPayload | null>();
  const secondPayload = deferred<ClipboardPreviewPayload | null>();
  const nextItemState: ClipboardPreviewState = {
    ...previewState,
    itemId: "next-item",
    requestId: previewState.requestId + 1,
  };
  const nextItemPayload: ClipboardPreviewPayload = {
    ...previewPayload,
    id: nextItemState.itemId,
    text: "最新条目内容",
  };
  getClipboardPreviewPayload
    .mockReturnValueOnce(firstPayload.promise)
    .mockReturnValueOnce(secondPayload.promise);

  await emitPreviewUpdated(previewState);
  await emitPreviewUpdated(nextItemState);

  await act(async () => {
    firstPayload.resolve(previewPayload);
  });

  expect(
    container.querySelector('[data-preview-state="open"]')?.textContent,
  ).toBe("loading");

  await act(async () => {
    secondPayload.resolve(nextItemPayload);
  });

  expect(
    container.querySelector('[data-preview-state="open"]')?.textContent,
  ).toBe(nextItemPayload.text);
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

test("空文本在隐藏测量层和可见面板都渲染空状态", async () => {
  getClipboardPreviewPayload.mockResolvedValue({ ...previewPayload, text: "" });
  await emitPreviewUpdated(previewState);
  expect(
    container.querySelector('[aria-hidden="true"].invisible')
      ?.firstElementChild,
  ).toBeTruthy();
  expect(
    container.querySelector('[data-preview-state="open"]')?.textContent,
  ).toBe("");
});
