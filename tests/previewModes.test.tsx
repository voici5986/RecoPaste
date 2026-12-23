import { act, type FC, type ReactNode } from "react";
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
        t: (key: string) => {
          return key;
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
vi.mock("@/pages/Preview/components/PreviewContentTransition", () => {
  const Transition: FC<{ children: ReactNode }> = (props) => {
    return props.children;
  };
  return { default: Transition };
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
  settingsState.clipboard.preview.textMode = "plainText";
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
});

/**
 * 使用真实预览页、文本模式控件和渲染器，只替换 IPC、动画过渡与虚拟布局。
 */
async function showText(
  text: string,
  subKind: ClipboardPreviewPayload["subKind"] = null,
) {
  const id = String(++requestId);
  const updatedAt = "2026-12-23T00:00:00Z";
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
    totalFiles: 0,
    updatedAt,
  });
  await act(async () => {
    listeners.get(TAURI_EVENT.PREVIEW_UPDATED)?.({ payload: state });
  });
}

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

test("超长文本、空文本和已有子类型不显示切换按钮，仍可预览纯文本", async () => {
  await showText(`# ${"x".repeat(MAX_RENDERED_PREVIEW_CHARS - 2)}`);
  expect(container.querySelectorAll("button[aria-pressed]")).toHaveLength(4);
  await showText(`# ${"x".repeat(MAX_RENDERED_PREVIEW_CHARS - 1)}`);
  expect(container.querySelector("button[aria-pressed]")).toBeNull();
  expect(container.querySelector("[data-virtual]")?.textContent).toMatch(
    /^# x/,
  );
  await showText("# html fallback", "html");
  expect(container.querySelector("button[aria-pressed]")).toBeNull();
  expect(container.querySelector("[data-virtual]")?.textContent).toBe(
    "# html fallback",
  );
  await showText("");
  expect(container.querySelector("button[aria-pressed]")).toBeNull();
});
