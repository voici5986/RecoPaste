import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type {
  ClipboardPreviewPayload,
  ClipboardPreviewState,
} from "@/commands";
import * as commands from "@/commands";
import { TAURI_EVENT } from "@/constants/events";
import Preview from "@/pages/Preview";
import { settingsState } from "@/stores/settings";
import { MAX_AUTO_HIGHLIGHT_CHARS } from "@/utils/textPreviewLimits";
import * as detection from "@/utils/textPreviewMode";
import { MAX_RENDERED_PREVIEW_CHARS } from "@/utils/textPreviewMode";
import { deferred } from "./deferred";

const listeners = new Map<string, (event: { payload: unknown }) => void>();

vi.mock("@/commands", () => {
  return {
    getClipboardPreviewImage: vi.fn(),
    getClipboardPreviewPayload: vi.fn(),
    getClipboardPreviewState: vi.fn(),
    setClipboardPreviewPanelHeight: vi.fn(),
  };
});
vi.mock("@tauri-apps/api/core", () => {
  return {
    convertFileSrc: (file: string) => {
      return `http://asset.localhost/${file}`;
    },
  };
});
vi.mock("@/hooks/useTauriListen", () => {
  return {
    useTauriListen: (
      name: string,
      handler: (event: { payload: unknown }) => void,
    ) => {
      listeners.set(name, handler);
    },
  };
});
vi.mock("@/stores/settings", async () => {
  const { proxy } = await import("valtio");
  return {
    settingsState: proxy({
      clipboard: {
        preview: { textMode: "plainText" },
        sensitive: { redactSecrets: false },
      },
    }),
  };
});
vi.mock("react-i18next", () => {
  return {
    useTranslation: () => {
      return {
        t: (key: string, options?: { count?: number }) => {
          return options?.count === void 0
            ? key
            : [key, options.count].join(" ");
        },
      };
    },
  };
});
vi.mock("@/components/VirtuosoScroller", () => {
  return {
    default: (props: { children: (options: object) => ReactNode }) => {
      return props.children({});
    },
  };
});
vi.mock("react-virtuoso", () => {
  return {
    Virtuoso: (props: { itemContent: (index: number) => ReactNode }) => {
      return <div data-virtual>{props.itemContent(0)}</div>;
    },
  };
});

// jsdom 不做排版，只替换浏览器尺寸通知，保留预览页实际的测量和高度上报。
const resizeCallbacks = new Map<Element, () => void>();
class PreviewResizeObserver {
  constructor(private readonly resize: () => void) {}

  observe(node: Element) {
    resizeCallbacks.set(node, this.resize);
  }

  unobserve(node: Element) {
    resizeCallbacks.delete(node);
  }

  disconnect() {
    for (const [node, resize] of resizeCallbacks) {
      if (resize === this.resize) resizeCallbacks.delete(node);
    }
  }
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let requestId = 0;

beforeEach(async () => {
  listeners.clear();
  vi.stubGlobal("ResizeObserver", PreviewResizeObserver);
  vi.mocked(commands.setClipboardPreviewPanelHeight).mockClear();
  vi.mocked(commands.getClipboardPreviewPayload).mockReset();
  vi.mocked(commands.getClipboardPreviewImage).mockReset();
  settingsState.clipboard.preview.textMode = "plainText";
  settingsState.clipboard.sensitive.redactSecrets = false;
  container = document.createElement("div");
  root = createRoot(container);
  await act(async () => {
    await import("@/utils/textPreviewRenderer");
    root.render(<Preview />);
  });
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resizeCallbacks.clear();
});

/**
 * 模拟来自预览窗口的事件，等待当前正文、测量和动画一起更新。
 */
async function emitPreviewUpdated(payload: ClipboardPreviewState | null) {
  await act(async () => {
    listeners.get(TAURI_EVENT.PREVIEW_UPDATED)?.({ payload });
  });
}

/**
 * 使用真实预览页、内容切换动画和渲染器，替换 IPC 与虚拟布局。
 */
async function showText(
  text: string | null,
  subKind: ClipboardPreviewPayload["subKind"] = null,
  options: Partial<ClipboardPreviewPayload> = {},
  panelHeight = 480,
) {
  requestId += 1;
  const id = options.id ?? String(requestId);
  const updatedAt = options.updatedAt ?? "2026-12-23T00:00:00Z";
  const anchor = { height: 70, left: 0, top: 60, width: 300 };
  const state: ClipboardPreviewState = {
    anchor,
    clipboardWindow: null,
    itemId: id,
    itemUpdatedAt: updatedAt,
    layout: {
      overlayRect: { height: 800, left: 0, top: 0, width: 1200 },
      panelRect: { height: panelHeight, left: 340, top: 32, width: 480 },
      placement: "right",
      sourceRect: anchor,
    },
    requestId,
    scaleFactor: 1,
    sessionId: 1,
    workArea: { height: 800, width: 1200, x: 0, y: 0 },
  };
  vi.mocked(commands.getClipboardPreviewPayload).mockResolvedValueOnce({
    files: [],
    id,
    imageExists: false,
    imageHeight: null,
    imagePath: null,
    imageWidth: null,
    isSensitive: false,
    kind: "text",
    size: null,
    subKind,
    text,
    textCharCount: text === null ? null : Array.from(text).length,
    textState: "plain",
    totalFiles: 0,
    updatedAt,
    ...options,
  });
  await emitPreviewUpdated(state);

  return state;
}

const imagePayload = {
  imageExists: true,
  imageHeight: 2160,
  imagePath: "wide.png",
  imageWidth: 3840,
  kind: "image",
  previewImageFile: "wide.png",
} as const;

test("普通预览立即使用原图，候选大图等待二进制结果，切图后释放临时 URL", async () => {
  const create = vi
    .spyOn(URL, "createObjectURL")
    .mockReturnValue("blob:preview");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const request = vi.mocked(commands.getClipboardPreviewImage);
  const { promise, resolve } = deferred<ArrayBuffer>();
  request.mockReturnValueOnce(promise);
  await showText(null, null, {
    ...imagePayload,
    imageHeight: 1080,
    imagePath: "small.png",
    imageWidth: 1920,
    previewImageFile: void 0,
  });
  expect(request).not.toHaveBeenCalled();
  expect(container.querySelector("img")?.src).toContain("small.png");
  const wideState = await showText(null, null, imagePayload);
  expect(container.querySelector("img")).toBeNull();
  expect(request).toHaveBeenCalledWith(
    "wide.png",
    446,
    expect.any(AbortSignal),
  );
  await act(async () => {
    resolve(new ArrayBuffer(12));
  });
  expect(create).toHaveBeenCalledOnce();
  expect(container.querySelector("img")?.src).toBe("blob:preview");
  expect(container.querySelectorAll("img")).toHaveLength(1);
  await emitPreviewUpdated({
    ...wideState,
    anchor: { ...wideState.anchor, top: 90 },
  });
  expect(request).toHaveBeenCalledOnce();
  expect(revoke).not.toHaveBeenCalled();
  await showText("# More");
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:preview");
});

test("切图或 DPI 改变时中止旧图，旧请求晚到不会覆盖新图，退出后临时 URL 被回收", async () => {
  const create = vi
    .spyOn(URL, "createObjectURL")
    .mockReturnValue("blob:scaled");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const request = vi.mocked(commands.getClipboardPreviewImage);
  const { promise, resolve } = deferred<ArrayBuffer>();
  request
    .mockReturnValueOnce(promise)
    .mockResolvedValueOnce(new ArrayBuffer(8));
  const state = await showText(null, null, imagePayload);
  const signal = request.mock.calls[0][2];
  await emitPreviewUpdated({ ...state, scaleFactor: 2 });
  expect(signal.aborted).toBe(true);
  expect(request.mock.calls[1][1]).toBe(892);
  await act(async () => {
    resolve(new ArrayBuffer(32));
  });
  expect(create).toHaveBeenCalledOnce();
  expect(container.querySelector("img")?.src).toBe("blob:scaled");
  await emitPreviewUpdated(null);
  await act(async () => {
    await new Promise((done) => {
      window.setTimeout(done, 170);
    });
  });
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:scaled");
  expect(container.querySelector("img")).toBeNull();
});

/**
 * jsdom 不解码图片，用实际 img 节点触发浏览器的加载完成事件。
 */
async function loadPreviewImage(width: number, height: number) {
  const image = container.querySelector("img") as HTMLImageElement;
  Object.defineProperties(image, {
    naturalHeight: { value: height },
    naturalWidth: { value: width },
  });
  await act(async () => {
    image.dispatchEvent(new Event("load"));
  });
  return image;
}

test("旧记录回退原图后按自然尺寸收缩面板，不重挂图片或重复请求", async () => {
  const request = vi.mocked(commands.getClipboardPreviewImage);
  request.mockResolvedValueOnce(new ArrayBuffer(0));
  const legacy = {
    ...imagePayload,
    imageHeight: null,
    imageWidth: null,
  };
  const state = await showText(null, null, legacy, 600);
  const report = vi.mocked(commands.setClipboardPreviewPanelHeight);
  expect(report).toHaveBeenLastCalledWith(
    state.requestId,
    state.sessionId,
    600,
  );
  expect(request).toHaveBeenCalledWith(
    "wide.png",
    518,
    expect.any(AbortSignal),
  );
  const image = await loadPreviewImage(120, 60);
  expect(image.src).toContain("wide.png");
  expect(report).toHaveBeenLastCalledWith(
    state.requestId,
    state.sessionId,
    142,
  );
  expect(container.querySelectorAll("img")).toHaveLength(1);
  expect(container.querySelector("img")).toBe(image);
  expect(request).toHaveBeenCalledOnce();

  request.mockResolvedValueOnce(new ArrayBuffer(0));
  const next = await showText(null, null, {
    ...legacy,
    imageHeight: 20,
    imageWidth: 0,
  });
  const nextImage = container.querySelector("img") as HTMLImageElement;
  expect(nextImage).not.toBe(image);
  expect(nextImage.hasAttribute("width")).toBe(false);
  expect(nextImage.hasAttribute("height")).toBe(false);
  expect(report).toHaveBeenLastCalledWith(next.requestId, next.sessionId, 480);
  await loadPreviewImage(960, 120);
  expect(report).toHaveBeenLastCalledWith(next.requestId, next.sessionId, 138);
});

test("旧记录收到临时 PNG 后按比例调整面板，保留同一张缩图直到切走", async () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:legacy");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const request = vi.mocked(commands.getClipboardPreviewImage);
  request.mockResolvedValueOnce(new ArrayBuffer(12));
  const state = await showText(
    null,
    null,
    {
      ...imagePayload,
      imageHeight: null,
      imageWidth: null,
    },
    600,
  );
  const image = await loadPreviewImage(777, 437);
  expect(commands.setClipboardPreviewPanelHeight).toHaveBeenLastCalledWith(
    state.requestId,
    state.sessionId,
    333,
  );
  expect(container.querySelector("img")).toBe(image);
  expect(container.querySelectorAll("img")).toHaveLength(1);
  expect(request).toHaveBeenCalledOnce();
  expect(revoke).not.toHaveBeenCalled();
  await showText("# Next");
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:legacy");
});

test("生成预览失败时手动加载原图，文件缺失时不提供重试入口", async () => {
  const request = vi.mocked(commands.getClipboardPreviewImage);
  request.mockRejectedValueOnce(new Error("preview frame too large"));
  await showText(null, null, {
    ...imagePayload,
    imageHeight: 1_000,
    imageWidth: 20_000,
  });
  expect(container.textContent).toContain("empty.imageUnavailable");
  expect(container.textContent).not.toContain("empty.imageMissing");
  expect(container.querySelector("img")).toBeNull();
  const button = container.querySelector("button");
  expect(button?.textContent).toBe("image.showOriginal");
  await act(async () => {
    button?.click();
  });
  expect(container.querySelector("img")?.src).toContain("wide.png");
  await showText(null, null, {
    ...imagePayload,
    imageExists: false,
    previewImageFile: void 0,
  });
  expect(container.textContent).toContain("empty.imageMissing");
  expect(container.querySelector("button")).toBeNull();
  expect(request).toHaveBeenCalledOnce();
});

test("临时 PNG 加载失败时立即回收 URL，切走后不会重复回收", async () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:invalid");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.mocked(commands.getClipboardPreviewImage).mockResolvedValueOnce(
    new ArrayBuffer(1),
  );
  await showText(null, null, imagePayload);
  await act(async () => {
    container.querySelector("img")?.dispatchEvent(new Event("error"));
  });
  expect(container.textContent).toContain("image.showOriginal");
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:invalid");
  await showText("Next");
  expect(revoke).toHaveBeenCalledOnce();
});

/**
 * 通过真实按钮切换视图，并验证同一时间只有当前按钮被选中。
 */
async function selectMode(name: string) {
  const button = container.querySelector<HTMLButtonElement>(
    `[aria-label="textMode.${name}"]`,
  );
  expect(button).not.toBeNull();
  await act(async () => {
    button?.click();
  });
  expect(button?.ariaPressed).toBe("true");
  expect(
    container.querySelectorAll('button[aria-pressed="true"]'),
  ).toHaveLength(1);
}

test("从原文点击自动、代码、Markdown 和原文，切换条目后仅保留默认选择", async () => {
  const markdown = "# Notes\n\n**Hello**";
  await showText(markdown);
  expect(container.querySelector('[aria-pressed="true"]')?.ariaLabel).toBe(
    "textMode.plainText",
  );
  expect(container.querySelector("[data-virtual]")?.textContent).toBe(
    "# Notes",
  );
  await selectMode("auto");
  expect(
    container.querySelector("[aria-label=textPreviewLabel] h1")?.textContent,
  ).toBe("Notes");
  await selectMode("code");
  expect(container.querySelector("fieldset pre code")?.textContent).toBe(
    markdown,
  );
  await selectMode("markdown");
  expect(container.querySelector("fieldset strong")?.textContent).toBe("Hello");
  await selectMode("plainText");
  expect(container.querySelector("fieldset")).toBeNull();
  await selectMode("markdown");
  const code = "const answer = 42;\n  const label = 'ready';";
  await showText(code);
  expect(container.querySelector('[aria-pressed="true"]')?.ariaLabel).toBe(
    "textMode.plainText",
  );
  await selectMode("auto");
  expect(container.querySelector("fieldset pre code")?.textContent).toBe(code);
  expect(container.querySelector("fieldset .hljs-keyword")).not.toBeNull();
  await showText("ordinary sentence");
  await selectMode("auto");
  expect(container.querySelector("[data-virtual]")?.textContent).toBe(
    "ordinary sentence",
  );
});

test("可见 Markdown 正文变化后重新上报命中高度，切换条目时断开旧观察", async () => {
  await act(async () => {
    settingsState.clipboard.preview.textMode = "auto";
  });
  const { requestId, sessionId } = await showText("# 短文\n\n**正文**");
  const body = container.querySelector("fieldset")?.parentElement;
  if (!body) throw new Error("missing formatted preview body");
  expect(body.closest('[aria-hidden="true"]')).toBeNull();
  const resize = resizeCallbacks.get(body);
  if (!resize) throw new Error("missing formatted preview observer");
  const offsetHeight = vi.spyOn(body, "offsetHeight", "get");
  const report = vi.mocked(commands.setClipboardPreviewPanelHeight);

  for (const [height, panel] of [
    [97, 147],
    [2651, 480],
    [124, 174],
  ]) {
    offsetHeight.mockReturnValue(height);
    await act(async () => {
      resize();
    });
    expect(report).toHaveBeenLastCalledWith(requestId, sessionId, panel);
  }

  await showText("一条普通文本");
  expect(resizeCallbacks.has(body)).toBe(false);
  report.mockClear();
  await act(async () => {
    resize();
  });
  expect(report).not.toHaveBeenCalled();
});

test("预览初始模式跟随偏好设置", async () => {
  await act(async () => {
    settingsState.clipboard.preview.textMode = "auto";
  });

  await showText("# Notes\n\n**Hello**");
  expect(container.querySelector('[aria-pressed="true"]')?.ariaLabel).toBe(
    "textMode.auto",
  );
  expect(
    container.querySelector("[aria-label=textPreviewLabel] h1")?.textContent,
  ).toBe("Notes");

  await act(async () => {
    settingsState.clipboard.preview.textMode = "plainText";
  });
  await showText("const answer = 42;");
  expect(container.querySelector('[aria-pressed="true"]')?.ariaLabel).toBe(
    "textMode.plainText",
  );
});

test("超长文本、空文本和特殊语义类型不显示切换按钮，仍可预览纯文本", async () => {
  await showText(`# ${"x".repeat(MAX_RENDERED_PREVIEW_CHARS - 2)}`);
  expect(container.querySelectorAll("button[aria-pressed]")).toHaveLength(4);
  await showText(`# ${"x".repeat(MAX_RENDERED_PREVIEW_CHARS - 1)}`);
  expect(container.querySelector("button[aria-pressed]")).toBeNull();
  expect(container.querySelector("[data-virtual]")?.textContent).toMatch(
    /^# x/,
  );
  expect(container.textContent).toContain("meta.tooLong");
  for (const kind of ["url", "color", "email", "path"] as const) {
    await showText("# Special", kind);
    expect(container.querySelector("button[aria-pressed]")).toBeNull();
    expect(container.querySelector("[data-virtual]")?.textContent).toBe(
      "# Special",
    );
  }
  await showText("");
  expect(container.querySelector("button[aria-pressed]")).toBeNull();
});

test.each([null, "html", "rtf"] as const)(
  "%s 使用同一份纯文本做自动、手选和测量，来源与实际视图分开显示",
  async (kind) => {
    await act(async () => {
      settingsState.clipboard.preview.textMode = "auto";
    });
    const detect = vi.spyOn(detection, "detectTextPreviewMode");
    const source = "# 标题😀";
    const state = await showText(source, kind, { size: 199 });
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(container.querySelector("[aria-pressed=true]")?.ariaLabel).toBe(
      "textMode.auto",
    );
    expect(container.textContent).toContain("title.markdown");
    expect(container.textContent).toContain("meta.characters 5");
    expect(container.textContent).not.toContain("199");
    if (kind)
      expect(container.textContent).toContain(`clipboard:types.${kind}`);
    await emitPreviewUpdated({
      ...state,
      anchor: { ...state.anchor, top: 85 },
    });
    expect(detect).toHaveBeenCalledTimes(1);
    await selectMode("plainText");
    expect(container.querySelector("[data-virtual]")?.textContent).toBe(source);
    expect(container.querySelector("h1")).toBeNull();
    await selectMode("code");
    expect(container.querySelectorAll("pre code")).toHaveLength(1);
    await selectMode("markdown");
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(detect).toHaveBeenCalledTimes(1);
    const code = "const start = 1;\nconst end = 2;";
    await showText(code, kind);
    expect(container.querySelector("fieldset pre code")?.textContent).toBe(
      code,
    );
    expect(container.textContent).toContain("title.code");
    await showText("已经排版的标题", kind);
    expect(container.querySelector("[data-virtual]")?.textContent).toBe(
      "已经排版的标题",
    );
  },
);

test("原文偏好也能为 HTML 临时选择 MD，移动保留选择，版本变化和关闭后恢复默认", async () => {
  const state = await showText("# 初版", "html");
  await selectMode("markdown");
  await emitPreviewUpdated({
    ...state,
    anchor: { ...state.anchor, top: 90 },
  });
  expect(container.querySelector("h1")?.textContent).toBe("初版");
  const next = await showText("# 新版", "html", {
    id: state.itemId,
    updatedAt: "2026-12-23T01:00:00Z",
  });
  expect(container.querySelector("[data-virtual]")?.textContent).toBe("# 新版");
  await selectMode("code");
  await emitPreviewUpdated(null);
  await emitPreviewUpdated({ ...next, requestId: ++requestId, sessionId: 2 });
  expect(container.querySelector("[aria-pressed=true]")?.ariaLabel).toBe(
    "textMode.plainText",
  );
});

test("缺回退、纯空白和敏感文本不解析，也不保留切换入口", async () => {
  await act(async () => {
    settingsState.clipboard.preview.textMode = "auto";
  });
  const detect = vi.spyOn(detection, "detectTextPreviewMode");
  await showText(null, "html", { textState: "missing" });
  expect(container.textContent).toContain("empty.noPlainText");
  await showText("␠⇥↵", "rtf", { textState: "whitespace" });
  expect(container.querySelector("[data-virtual]")?.textContent).toBe("␠⇥↵");
  expect(container.querySelector("button[aria-pressed]")).toBeNull();
  await showText("# 私密", null, { isSensitive: true });
  expect(container.querySelector("[data-virtual]")?.textContent).toBe("# 私密");
  expect(container.querySelector("button[aria-pressed]")).toBeNull();
  await act(async () => {
    settingsState.clipboard.sensitive.redactSecrets = true;
  });
  await showText("# ****", null, {
    isSensitive: true,
    textCharCount: null,
    textState: "redacted",
  });
  expect(container.querySelector("[data-virtual]")?.textContent).toBe("# ****");
  expect(container.textContent).not.toContain("meta.characters");
  expect(container.querySelector("button[aria-pressed]")).toBeNull();
  expect(detect).not.toHaveBeenCalled();
});

test.each([false, true])(
  "敏感富文本没有纯文本时说明缺失，遮蔽设置为 %s",
  async (redact) => {
    await act(async () => {
      settingsState.clipboard.sensitive.redactSecrets = redact;
    });
    await showText(null, redact ? null : "rtf", {
      isSensitive: true,
      textState: redact ? "redacted" : "missing",
    });

    expect(container.textContent).toContain("empty.noPlainText");
    expect(container.textContent).not.toContain("meta.sensitive");
    expect(container.textContent).not.toContain("meta.characters");
    expect(container.textContent?.includes("meta.redacted")).toBe(redact);
    expect(container.querySelector("button[aria-pressed],fieldset")).toBeNull();
  },
);

test("清理后没有正文的 Markdown 保留原文和切换入口", async () => {
  const source = "![海报](https://example.com/poster.png)";
  await showText(source, "html");
  await selectMode("markdown");
  expect(container.querySelector("img")).toBeNull();
  expect(container.textContent).toContain(source);
  expect(container.textContent).toContain("meta.formatFailed");
  await selectMode("code");
  expect(container.querySelector("pre code")?.textContent).toBe(source);
});

test("格式化临时失败后，在退出动画结束前重新打开同一条目也能重试", async () => {
  await act(async () => {
    settingsState.clipboard.preview.textMode = "auto";
  });
  const renderer = await import("@/utils/textPreviewRenderer");
  const render = vi
    .spyOn(renderer, "renderMarkdownPreview")
    .mockReturnValueOnce("");
  const state = await showText("# 重试预览", "html");
  expect(container.textContent).toContain("meta.formatFailed");
  expect(render).toHaveBeenCalledTimes(1);
  await emitPreviewUpdated(null);
  await emitPreviewUpdated({ ...state, requestId: ++requestId, sessionId: 2 });

  expect(commands.getClipboardPreviewPayload).toHaveBeenCalledTimes(1);
  expect(render).toHaveBeenCalledTimes(2);
  expect(container.querySelector("h1")?.textContent).toBe("重试预览");
  expect(container.textContent).not.toContain("meta.formatFailed");
});

test("密集表格超过排版预算时保留完整原文，仍能切换到代码", async () => {
  await act(async () => {
    settingsState.clipboard.preview.textMode = "auto";
  });
  const header = `${"|item".repeat(40)}|`;
  const divider = `${"|---".repeat(40)}|`;
  const rows = `${"|val".repeat(40)}|\n`.repeat(250);
  const source = [header, divider, rows, "末尾"].join("\n");
  await showText(source, "html");

  expect(container.querySelectorAll("table").length).toBe(0);
  expect(container.textContent).toContain("meta.tooComplex");
  expect(container.textContent).not.toContain("meta.formatFailed");
  expect(container.querySelector("[data-virtual]")?.textContent).toBe(header);
  await selectMode("code");
  expect(container.querySelector("pre code")?.textContent).toBe(source);
});

test("切换记录和关闭时立即移除敏感正文，不等待淡出动画", async () => {
  const secret = "# synthetic-private";
  await showText(secret, "html", { isSensitive: true });
  expect(container.textContent).toContain(secret);
  await showText("# 下一条", "html");
  expect(container.textContent).not.toContain(secret);
  expect(container.querySelectorAll("button[aria-pressed]")).toHaveLength(4);

  await showText(secret, null, { isSensitive: true });
  await emitPreviewUpdated(null);
  expect(container.textContent).not.toContain(secret);
});

test("返回缓存条目时重置覆盖值，不保留上一个视图的按钮与正文", async () => {
  const first = await showText("# 条目 A", "html");
  await selectMode("markdown");
  await showText("# 条目 B", "rtf");
  await emitPreviewUpdated({ ...first, requestId: ++requestId });
  expect(commands.getClipboardPreviewPayload).toHaveBeenCalledTimes(2);
  expect(container.querySelector("[aria-pressed=true]")?.ariaLabel).toBe(
    "textMode.plainText",
  );
  expect(container.querySelectorAll("button[aria-pressed]")).toHaveLength(4);
  expect(container.textContent).not.toContain("条目 B");
  expect(container.querySelector("[data-virtual]")?.textContent).toBe(
    "# 条目 A",
  );
});

test("手选代码按高亮边界显示提示，超过限额时保留完整源码", async () => {
  const source = "const value = 1;".padEnd(MAX_AUTO_HIGHLIGHT_CHARS);
  await showText(source, "rtf");
  await selectMode("code");
  expect(container.textContent).not.toContain("meta.noHighlight");
  expect(container.querySelector("pre code span")).not.toBeNull();
  await showText(`${source}终`, "html");
  await selectMode("code");
  expect(container.textContent).toContain("meta.noHighlight");
  expect(container.querySelector("pre code span")).toBeNull();
  expect(container.querySelector("pre code")?.textContent).toBe(`${source}终`);
});
