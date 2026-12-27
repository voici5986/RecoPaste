import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { getClipboardImagePath } from "@/commands";
import FilesCard from "@/pages/Clipboard/components/cards/FilesCard";
import ImageCard, {
  calculateImageLayout,
} from "@/pages/Clipboard/components/cards/ImageCard";
import type { ClipboardItem } from "@/types/clipboard";
import { deferred } from "./deferred";

vi.mock("@/commands", () => {
  return { getClipboardImagePath: vi.fn() };
});
vi.mock("@/stores/settings", () => {
  return { settingsState: {} };
});
vi.mock("@/stores/clipboardView", () => {
  return { clipboardViewState: {} };
});
vi.mock("valtio", () => {
  return {
    useSnapshot: () => ({ clipboard: { display: { imageMaxHeight: 300 } } }),
  };
});
vi.mock("@tauri-apps/api/core", () => {
  return { convertFileSrc: (path: string) => path };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const getImagePath = vi.mocked(getClipboardImagePath);
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const imageItem = (overrides: Partial<ClipboardItem> = {}): ClipboardItem => {
  return {
    content: "clipboard-image",
    contentHash: "hash",
    createdAt: "2026-01-01T00:00:00Z",
    fileTypes: null,
    groupId: null,
    height: 400,
    id: "image-1",
    isFavorite: false,
    isPinned: false,
    isSensitive: false,
    kind: "image",
    note: null,
    platform: "windows",
    searchText: null,
    size: null,
    sourceAppId: null,
    subKind: null,
    summary: null,
    updatedAt: "2026-01-01T00:00:00Z",
    useCount: 0,
    width: 800,
    ...overrides,
  };
};

async function mount(item: ClipboardItem) {
  await act(async () => {
    root.render(createElement(ImageCard, item));
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function failCurrentImage() {
  await act(async () => {
    container.querySelector("img")?.dispatchEvent(new Event("error"));
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  container = document.createElement("div");
  root = createRoot(container);
  getImagePath.mockReset();
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
});

test("图片布局按高度上限保留原始比例", () => {
  expect(calculateImageLayout(800, 400, 300)).toEqual({
    aspectRatio: 2,
    width: 600,
  });
});

test("未达到高度上限时保留原始宽度", () => {
  expect(calculateImageLayout(320, 240, 300)).toEqual({
    aspectRatio: 4 / 3,
    width: 320,
  });
});

test("缺失或无效尺寸不预留图片布局", () => {
  expect(calculateImageLayout(null, 400, 300)).toBeNull();
  expect(calculateImageLayout(800, 0, 300)).toBeNull();
  expect(calculateImageLayout(800, 400, 0)).toBeNull();
});

test("初次获取缩略图失败时改取原图并保留布局尺寸", async () => {
  getImagePath
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce("original.png");

  await mount(imageItem());

  expect(getImagePath).toHaveBeenNthCalledWith(
    1,
    "clipboard-image",
    true,
    expect.any(AbortSignal),
  );
  expect(getImagePath).toHaveBeenNthCalledWith(
    2,
    "clipboard-image",
    false,
    expect.any(AbortSignal),
  );
  expect(container.querySelector("img")?.getAttribute("src")).toBe(
    "original.png",
  );
  expect(
    (container.firstElementChild as HTMLDivElement).style.aspectRatio,
  ).toBe("2 / 1");
});

test("缩略图加载失败时只刷新一次，再回退原图且不循环重试", async () => {
  getImagePath
    .mockResolvedValueOnce("thumbnail.png")
    .mockResolvedValueOnce("repaired-thumbnail.png")
    .mockResolvedValueOnce("original.png");

  await mount(imageItem());
  expect(container.querySelector("img")?.getAttribute("src")).toBe(
    "thumbnail.png",
  );

  await failCurrentImage();
  expect(container.querySelector("img")?.getAttribute("src")).toBe(
    "repaired-thumbnail.png",
  );

  await failCurrentImage();
  expect(container.querySelector("img")?.getAttribute("src")).toBe(
    "original.png",
  );

  await failCurrentImage();
  expect(getImagePath).toHaveBeenCalledTimes(3);
  expect(getImagePath).toHaveBeenNthCalledWith(
    2,
    "clipboard-image",
    true,
    expect.any(AbortSignal),
  );
  expect(getImagePath).toHaveBeenNthCalledWith(
    3,
    "clipboard-image",
    false,
    expect.any(AbortSignal),
  );
});

test("文件卡片检查前显示正常文件名，缺失时划线，确认存在后才加载图片", async () => {
  const render = async (exists: boolean | null) => {
    const item = imageItem({
      fileEntries: [
        {
          exists,
          isDir: false,
          isImage: true,
          name: "photo.png",
          path: "C:/photo.png",
        },
      ],
      filesPreviewKind: exists ? "imagePreview" : "list",
      kind: "files",
    });
    await act(async () => {
      root.render(createElement(FilesCard, item));
    });
  };

  await render(null);
  expect(container.textContent).toBe("photo.png");
  expect(container.querySelector(".line-through")).toBeNull();
  expect(container.querySelector("img")).toBeNull();
  await render(false);
  expect(container.querySelector(".line-through")?.textContent).toBe(
    "photo.png",
  );
  await render(true);
  expect(container.querySelector("img")?.getAttribute("src")).toBe(
    "C:/photo.png",
  );
  expect(getImagePath).not.toHaveBeenCalled();
});

test("图片移出列表时取消尚未完成的缩略图，避免请求原图", async () => {
  const path = deferred<string | null>();
  getImagePath.mockReturnValueOnce(path.promise);
  await mount(imageItem());
  const signal = getImagePath.mock.calls[0][2];
  expect(signal?.aborted).toBe(false);
  await act(async () => {
    root.render(null);
  });
  expect(signal?.aborted).toBe(true);
  await act(async () => {
    path.resolve(null);
  });
  expect(getImagePath).toHaveBeenCalledTimes(1);
});

test("文件条目的图片预览沿用原路径且不请求剪贴板图片资源", async () => {
  await mount(
    imageItem({
      content: "file-preview",
      imageThumbnailPath: "file:///preview.png",
      kind: "files",
    }),
  );

  expect(container.querySelector("img")?.getAttribute("src")).toBe(
    "file:///preview.png",
  );
  expect(getImagePath).not.toHaveBeenCalled();
});
