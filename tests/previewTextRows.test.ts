import { describe, expect, test } from "vitest";
import { PREVIEW_TEXT_SOFT_WRAP_CHARS } from "@/pages/Preview/constants";
import {
  buildTextPreviewRowIndex,
  buildTextPreviewRows,
  getTextPreviewRow,
} from "@/pages/Preview/textRows";

describe("ordinary text preview rows", () => {
  test("counts and reads lines split by LF, CRLF, and CR", () => {
    const text = "first\r\nsecond\rthird\n";
    const expected = ["first", "second", "third", ""];

    const rowIndex = buildTextPreviewRowIndex(text);
    expect(rowIndex.starts).toHaveLength(expected.length);
    expect(
      expected.map((_, index) => {
        return getTextPreviewRow(text, rowIndex, index);
      }),
    ).toEqual(expected);
  });

  test("preserves soft wrapping by Unicode code points", () => {
    const text = "🙂".repeat(PREVIEW_TEXT_SOFT_WRAP_CHARS + 1);
    const expected = buildTextPreviewRows(text);

    expect(expected).toHaveLength(2);
    const rowIndex = buildTextPreviewRowIndex(text);
    expect(rowIndex.starts).toHaveLength(expected.length);
    expect(
      expected.map((_, index) => {
        return getTextPreviewRow(text, rowIndex, index);
      }),
    ).toEqual(expected);
  });

  test("matches the existing splitter for empty lines and bounded measurement", () => {
    const text = `\n${"x".repeat(PREVIEW_TEXT_SOFT_WRAP_CHARS + 1)}\n`;
    const expected = buildTextPreviewRows(text);
    const rowIndex = buildTextPreviewRowIndex(text);

    expect(rowIndex.starts).toHaveLength(expected.length);
    expect(
      expected.map((_, index) => {
        return getTextPreviewRow(text, rowIndex, index);
      }),
    ).toEqual(expected);
    expect(buildTextPreviewRows(text, 2)).toEqual(expected.slice(0, 2));
    expect(getTextPreviewRow(text, rowIndex, expected.length)).toBe("");
  });

  test("matches all randomly selected rows in long mixed-newline text", () => {
    const text = Array.from({ length: 300 }, (_, index) => {
      const line = `${"🙂x".repeat(index % 700)}-${index}`;
      const separator = ["\n", "\r\n", "\r"][index % 3];
      return index === 299 ? line : `${line}${separator}`;
    }).join("");
    const expected = buildTextPreviewRows(text);
    const rowIndex = buildTextPreviewRowIndex(text);
    let seed = 42;

    expect(rowIndex.starts).toBeInstanceOf(Float64Array);
    expect(rowIndex.ends).toHaveLength(expected.length);
    for (let count = 0; count < 100; count += 1) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const row = seed % expected.length;
      expect(getTextPreviewRow(text, rowIndex, row)).toBe(expected[row]);
    }
  });
});
