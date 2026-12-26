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

const listeners = new Map<string, (event: { payload: unknown }) => void>();

vi.mock("@/commands", () => {
  return {
    getClipboardPreviewPayload: vi.fn(),
    getClipboardPreviewState: vi.fn(),
    setClipboardPreviewPanelHeight: vi.fn(),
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
vi.mock("@/pages/Preview/measurement", () => {
  return {
    useMeasuredPanelSize: () => {
      return { ref: null, size: { height: 160, width: 480 } };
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

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let requestId = 0;

beforeEach(async () => {
  listeners.clear();
  vi.mocked(commands.getClipboardPreviewPayload).mockReset();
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
 * 使用真实预览页、文本模式控件、内容切换动画和渲染器，替换 IPC 与虚拟布局。
 */
async function showText(
  text: string | null,
  subKind: ClipboardPreviewPayload["subKind"] = null,
  options: Partial<ClipboardPreviewPayload> = {},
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
      panelRect: { height: 480, left: 340, top: 32, width: 480 },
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
    expect(container.querySelectorAll("h1")).toHaveLength(2);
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
    expect(container.querySelectorAll("pre code")).toHaveLength(2);
    await selectMode("markdown");
    expect(container.querySelectorAll("h1")).toHaveLength(2);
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
