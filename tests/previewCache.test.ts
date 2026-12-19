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
  totalFiles: 0,
  updatedAt: "2026-12-17T00:00:00Z",
};

describe("clipboard preview payload cache", () => {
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
