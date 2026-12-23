import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as commands from "@/commands";
import RenderedTextPreview from "@/components/RenderedTextPreview";
import { MAX_RENDERED_PREVIEW_CHARS } from "@/utils/textPreviewMode";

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
