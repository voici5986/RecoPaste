import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, test, vi } from "vitest";
import {
  type ClipboardPreviewPayload,
  type ClipboardPreviewState,
  getClipboardPreviewPayload,
} from "@/commands";
import {
  peekCachedPayload,
  readCachedPayload,
  writeCachedPayload,
} from "@/pages/Preview/cache";
import { PREVIEW_EXIT_ANIMATION_MS } from "@/pages/Preview/constants";
import {
  usePreviewPayload,
  usePreviewRenderState,
} from "@/pages/Preview/hooks";
import { deferred } from "./deferred";

vi.mock("@/commands", () => {
  return { getClipboardPreviewPayload: vi.fn() };
});
vi.mock("@/stores/settings", async () => {
  const { proxy } = await import("valtio");
  return {
    settingsState: proxy({
      clipboard: { sensitive: { redactSecrets: false } },
    }),
  };
});
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const payload: ClipboardPreviewPayload = {
  files: [],
  id: "item",
  imageExists: false,
  imageHeight: null,
  imagePath: null,
  imageWidth: null,
  isSensitive: false,
  kind: "text",
  size: null,
  subKind: null,
  text: "content",
  textCharCount: 7,
  textState: "plain",
  totalFiles: 0,
  updatedAt: "2026-12-17T00:00:00Z",
};

describe("clipboard preview payload cache", () => {
  test("UTF-8 单条预算含边界，超限和敏感版本会清理同 ID 旧正文", () => {
    const cache = new Map<string, ClipboardPreviewPayload>();
    const text = "😀".repeat(128 * 1024);
    for (const patch of [
      { text: `${text}a` },
      { isSensitive: true },
      { textState: "redacted" as const },
    ]) {
      writeCachedPayload(cache, { ...payload, text }, false);
      expect(cache.size).toBe(1);
      writeCachedPayload(
        cache,
        { ...payload, updatedAt: "new", ...patch },
        true,
      );
      expect(cache.size).toBe(0);
    }
    writeCachedPayload(cache, payload, false);
    writeCachedPayload(cache, { ...payload, updatedAt: "new" }, true);
    expect(cache.size).toBe(1);
    expect(
      peekCachedPayload(cache, payload.id, payload.updatedAt, false),
    ).toBeNull();
  });

  test("4 MiB 总量及 16 项上限分别按访问顺序淘汰", () => {
    const cache = new Map<string, ClipboardPreviewPayload>();
    for (const [count, text] of [
      [8, "😀".repeat(128 * 1024)],
      [16, "a"],
    ] as const) {
      cache.clear();
      for (let index = 0; index < count; index += 1) {
        writeCachedPayload(
          cache,
          { ...payload, id: String(index), text },
          false,
        );
      }
      expect(cache.size).toBe(count);
      readCachedPayload(cache, "0", payload.updatedAt, false);
      peekCachedPayload(cache, "1", payload.updatedAt, false);
      writeCachedPayload(cache, payload, false);
      expect(cache.size).toBe(count);
      expect(
        peekCachedPayload(cache, "0", payload.updatedAt, false),
      ).not.toBeNull();
      expect(
        peekCachedPayload(cache, "1", payload.updatedAt, false),
      ).toBeNull();
    }
  });

  test("敏感正文和遮蔽后的文本都不进入可复用缓存", () => {
    const cache = new Map<string, ClipboardPreviewPayload>();
    for (const redact of [false, true]) {
      writeCachedPayload(
        cache,
        {
          ...payload,
          isSensitive: true,
          textState: redact ? "redacted" : "plain",
        },
        redact,
      );
    }
    expect(cache.size).toBe(0);
  });

  test("cache version must match the serialized Rust timestamp exactly", () => {
    const cache = new Map<string, ClipboardPreviewPayload>();
    writeCachedPayload(cache, payload, false);

    expect(peekCachedPayload(cache, payload.id, payload.updatedAt, false)).toBe(
      payload,
    );
    expect(
      peekCachedPayload(cache, payload.id, "2026-12-17T00:00:00+00:00", false),
    ).toBeNull();
  });
});

const state = {
  itemId: payload.id,
  itemUpdatedAt: payload.updatedAt,
  requestId: 1,
} as ClipboardPreviewState;

function Probe(props: {
  active: boolean;
  frames: ReturnType<typeof usePreviewPayload>[];
}) {
  const visible = usePreviewRenderState(props.active ? state : null);
  const result = usePreviewPayload(visible, 0, props.active);
  props.frames.push(result);
  return null;
}

test.each([false, true])(
  "隐藏后释放上次正文，敏感状态 %s",
  async (isSensitive) => {
    vi.useFakeTimers();
    const root = createRoot(document.createElement("div"));
    const large = { ...payload, isSensitive, text: "a".repeat(512 * 1024 + 1) };
    const pending = deferred<ClipboardPreviewPayload>();
    vi.mocked(getClipboardPreviewPayload)
      .mockResolvedValueOnce(large)
      .mockReturnValueOnce(pending.promise);
    async function render(active: boolean) {
      const frames: ReturnType<typeof usePreviewPayload>[] = [];
      await act(async () => {
        root.render(createElement(Probe, { active, frames }));
      });
      return frames;
    }
    try {
      const activeFrames = await render(true);
      expect(activeFrames[activeFrames.length - 1].payload).toBe(large);
      expect((await render(false))[0].payload).toBe(isSensitive ? null : large);
      await act(async () => {
        vi.advanceTimersByTime(PREVIEW_EXIT_ANIMATION_MS);
      });
      expect((await render(true))[0]).toEqual({
        loadingItemId: payload.id,
        payload: null,
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
      vi.useRealTimers();
    }
  },
);
