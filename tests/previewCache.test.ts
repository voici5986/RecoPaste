import { describe, expect, test } from "vitest";
import type { ClipboardPreviewPayload } from "@/commands";
import { peekCachedPayload, writeCachedPayload } from "@/pages/Preview/cache";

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
