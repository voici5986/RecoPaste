import { act, createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ClipboardPreviewPayload } from "@/commands";
import * as commands from "@/commands";
import RenderedTextPreview from "@/components/RenderedTextPreview";
import { PreviewContent } from "@/pages/Preview/components/PreviewContent";
import { MAX_RENDERED_PREVIEW_CHARS } from "@/utils/textPreviewMode";
import * as textPreviewRenderer from "@/utils/textPreviewRenderer";

vi.mock("@/commands", () => {
  return { openExternalUrl: vi.fn() };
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

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const openExternalUrl = vi.mocked(commands.openExternalUrl);
let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;

beforeEach(() => {
  openExternalUrl.mockReset().mockResolvedValue(void 0);
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
});

test.each(["code", "markdown"] as const)(
  "超长 %s 只显示原文，内容中的标签不会变成可点击元素",
  async (format) => {
    const text = `<b>literal</b>\n${"x".repeat(MAX_RENDERED_PREVIEW_CHARS)}`;
    await act(async () => {
      root.render(<RenderedTextPreview format={format} text={text} />);
    });
    expect(container.querySelector("pre")?.textContent).toBe(text);
    expect(container.querySelector("b,code")).toBeNull();
  },
);

test("renders sanitized Markdown and opens only HTTP links through the system opener", async () => {
  await act(async () => {
    root.render(
      createElement(RenderedTextPreview, {
        format: "markdown",
        text: "# Safe title\n\n[Open](https://example.com)\n\n<script>bad()</script>",
      }),
    );
    await import("@/utils/textPreviewRenderer");
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container.querySelector("h1")?.textContent).toBe("Safe title");
  expect(container.querySelector("script")).toBeNull();

  await act(async () => {
    container
      .querySelector("a")
      ?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true }),
      );
  });

  expect(openExternalUrl).toHaveBeenCalledWith("https://example.com");
});

test("Markdown 只挂载一份可见正文，测量引用指向同一份内容", async () => {
  const ref = { current: null as HTMLDivElement | null };
  const measure = (node: HTMLDivElement | null) => {
    ref.current = node;
  };
  const renderMarkdownPreview = vi.spyOn(
    textPreviewRenderer,
    "renderMarkdownPreview",
  );
  const text = "# Shared";
  const payload: ClipboardPreviewPayload = {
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
    text,
    textCharCount: text.length,
    textState: "plain",
    totalFiles: 0,
    updatedAt: "2026-12-17T00:00:00Z",
  };

  try {
    await act(async () => {
      root.render(
        <PreviewContent
          payload={payload}
          renderedBodyRef={measure}
          textMode="markdown"
        />,
      );
      await import("@/utils/textPreviewRenderer");
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(renderMarkdownPreview).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(ref.current?.querySelector("h1")).toBe(
      container.querySelector("h1"),
    );
  } finally {
    renderMarkdownPreview.mockRestore();
  }
});

test("reuses a completed Markdown render after the preview is remounted", async () => {
  const renderMarkdownPreview = vi.spyOn(
    textPreviewRenderer,
    "renderMarkdownPreview",
  );
  const text = "# Reused after remount";

  try {
    await act(async () => {
      root.render(<RenderedTextPreview format="markdown" text={text} />);
      await import("@/utils/textPreviewRenderer");
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector("h1")?.textContent).toBe(
      "Reused after remount",
    );

    await act(async () => {
      root.render(null);
    });
    await act(async () => {
      root.render(<RenderedTextPreview format="markdown" text={text} />);
      await Promise.resolve();
    });

    expect(renderMarkdownPreview).toHaveBeenCalledTimes(1);
    expect(container.querySelector("h1")?.textContent).toBe(
      "Reused after remount",
    );
  } finally {
    renderMarkdownPreview.mockRestore();
  }
});

test("evicts the oldest completed preview after the cache reaches its entry limit", async () => {
  const renderMarkdownPreview = vi.spyOn(
    textPreviewRenderer,
    "renderMarkdownPreview",
  );
  const prefix = `eviction-${Date.now()}-${Math.random()}`;
  const texts = Array.from({ length: 9 }, (_, index) => {
    return `# ${prefix}-${index}`;
  });

  try {
    for (const text of texts) {
      await act(async () => {
        root.render(<RenderedTextPreview format="markdown" text={text} />);
        await import("@/utils/textPreviewRenderer");
        await Promise.resolve();
        await Promise.resolve();
      });
    }
    expect(renderMarkdownPreview).toHaveBeenCalledTimes(9);

    await act(async () => {
      root.render(<RenderedTextPreview format="markdown" text={texts[0]} />);
      await Promise.resolve();
    });
    expect(renderMarkdownPreview).toHaveBeenCalledTimes(10);

    await act(async () => {
      root.render(<RenderedTextPreview format="markdown" text={texts[8]} />);
      await Promise.resolve();
    });
    expect(renderMarkdownPreview).toHaveBeenCalledTimes(10);
  } finally {
    renderMarkdownPreview.mockRestore();
  }
});

test("shares a code render only when language and text both match", async () => {
  const renderCodePreview = vi.spyOn(textPreviewRenderer, "renderCodePreview");

  try {
    await act(async () => {
      root.render(
        <>
          <RenderedTextPreview
            format="code"
            language="typescript"
            text="const value = 1;"
          />
          <RenderedTextPreview
            format="code"
            language="typescript"
            text="const value = 1;"
          />
          <RenderedTextPreview
            format="code"
            language="javascript"
            text="const value = 1;"
          />
        </>,
      );
      await import("@/utils/textPreviewRenderer");
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(renderCodePreview).toHaveBeenCalledTimes(2);
    expect(container.querySelectorAll("code")).toHaveLength(3);
  } finally {
    renderCodePreview.mockRestore();
  }
});

test("ignores a render result after its preview props change", async () => {
  const renderCodePreview = vi.spyOn(textPreviewRenderer, "renderCodePreview");

  try {
    await act(async () => {
      flushSync(() => {
        root.render(<RenderedTextPreview format="code" text="old source" />);
      });
      flushSync(() => {
        root.render(<RenderedTextPreview format="code" text="new source" />);
      });
      await import("@/utils/textPreviewRenderer");
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(renderCodePreview).toHaveBeenCalledTimes(2);
    expect(
      renderCodePreview.mock.calls.map(([text]) => {
        return text;
      }),
    ).toEqual(["old source", "new source"]);
    expect(container.querySelector("code")?.textContent).toBe("new source");
  } finally {
    renderCodePreview.mockRestore();
  }
});
