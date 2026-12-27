import { act, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { openExternalUrl } from "@/commands";
import RenderedTextPreview from "@/components/RenderedTextPreview";
import { log } from "@/utils/log";
import * as renderer from "@/utils/textPreviewRenderer";

vi.mock("@/commands", () => {
  return { openExternalUrl: vi.fn() };
});

vi.mock("@/utils/log", () => {
  return { log: { warn: vi.fn() } };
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

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;

beforeEach(() => {
  vi.clearAllMocks();
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });

  vi.restoreAllMocks();
});

/**
 * 在同一轮内依次提交视图，确保每次提交都已经发起异步渲染。
 */
async function show(...views: ReactNode[]) {
  await act(async () => {
    for (const view of views) {
      flushSync(() => {
        root.render(view);
      });
    }

    await import("@/utils/textPreviewRenderer");
  });
}

test("图片 Markdown 清理后回退到原文，卡片和可见预览共享渲染", async () => {
  const text = "![示意图](https://example.com/demo.png)";
  const onRenderFailure = vi.fn();
  const render = vi.spyOn(renderer, "renderMarkdownPreview");

  await show(
    <>
      <RenderedTextPreview compact format="markdown" text={text} />
      <RenderedTextPreview
        format="markdown"
        onRenderFailure={onRenderFailure}
        text={text}
      />
    </>,
  );

  expect(render).toHaveBeenCalledTimes(1);
  expect(onRenderFailure).toHaveBeenCalledTimes(1);
  expect(
    Array.from(container.querySelectorAll("pre"), (pre) => {
      return pre.textContent;
    }),
  ).toEqual([text, text]);
  expect(container.querySelector("img, a")).toBeNull();
  expect(openExternalUrl).not.toHaveBeenCalled();
});

test("异常只记录固定消息，保留字面源码且允许下次重试", async () => {
  const text = "<i>synthetic-test-value</i>";
  const onRenderFailure = vi.fn();
  const render = vi
    .spyOn(renderer, "renderCodePreview")
    .mockImplementationOnce(() => {
      throw new Error(text);
    });
  const view = (
    <RenderedTextPreview
      format="code"
      onRenderFailure={onRenderFailure}
      text={text}
    />
  );

  await show(view);
  expect(container.querySelector("pre")?.textContent).toBe(text);
  expect(container.querySelector("i, code")).toBeNull();
  expect(onRenderFailure).toHaveBeenCalledTimes(1);
  expect(vi.mocked(log.warn).mock.calls).toEqual([
    ["text preview rendering failed"],
  ]);

  await show(null, view);
  expect(render).toHaveBeenCalledTimes(2);
  expect(container.querySelector("code")?.textContent).toBe(text);
  expect(onRenderFailure).toHaveBeenCalledTimes(1);
});

test("快速切换或卸载后，过期的空结果和异常都不通知当前视图", async () => {
  const onRenderFailure = vi.fn();
  const render = vi
    .spyOn(renderer, "renderCodePreview")
    .mockImplementationOnce(() => {
      throw new Error("old");
    });
  const old = (
    <RenderedTextPreview
      format="markdown"
      onRenderFailure={onRenderFailure}
      text="![stale](https://example.com/stale)"
    />
  );

  await show(
    old,
    <RenderedTextPreview
      format="code"
      onRenderFailure={onRenderFailure}
      text="old code"
    />,
    <RenderedTextPreview
      format="markdown"
      onRenderFailure={onRenderFailure}
      text="# new content"
    />,
  );
  expect(render).toHaveBeenCalledTimes(1);
  expect(container.querySelector("h1")?.textContent).toBe("new content");
  await show(old, null);
  expect(onRenderFailure).not.toHaveBeenCalled();
  expect(log.warn).not.toHaveBeenCalled();
});

test("只有主动点击或回车才调用网页打开命令，拒绝无效或非网页链接", async () => {
  const text =
    '<a href="HTTPS://example.com/page">安全</a> <a href="file:///x">文件</a> <a href="http://">无效</a>';

  await show(<RenderedTextPreview format="markdown" text={text} />);
  const [web, file, invalid] = container.querySelectorAll("a");
  expect(openExternalUrl).not.toHaveBeenCalled();

  file.click();
  invalid.click();
  web.dispatchEvent(
    new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
      repeat: true,
    }),
  );
  expect(openExternalUrl).not.toHaveBeenCalled();

  const enter = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    key: "Enter",
  });
  web.dispatchEvent(enter);
  expect(enter.defaultPrevented).toBe(true);
  expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith(
    "https://example.com/page",
  );
});
