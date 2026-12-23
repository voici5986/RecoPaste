import { expect, test } from "vitest";
import {
  detectTextPreviewMode,
  MAX_RENDERED_PREVIEW_CHARS,
} from "@/utils/textPreviewMode";
import {
  renderCodePreview,
  renderMarkdownPreview,
} from "@/utils/textPreviewRenderer";

test("automatic preview recognizes clear Markdown and multi-line code", () => {
  expect(detectTextPreviewMode("# Notes\n\n- one\n- two")).toBe("markdown");
  expect(detectTextPreviewMode("const value = 1;\nconsole.log(value);")).toBe(
    "code",
  );
  expect(detectTextPreviewMode("hello there")).toBe("plainText");
});

test("Markdown preview sanitizes scripts, event handlers, and unsafe links", () => {
  const html = renderMarkdownPreview(
    '<script>alert(1)</script><input value="spoof">\n\n<a href="javascript:alert(2)" onclick="alert(3)">open</a>\n\n![remote](https://example.com/a.png)',
  );

  expect(html).not.toContain("<script");
  expect(html).not.toContain("onclick");
  expect(html).not.toContain("javascript:");
  expect(html).not.toContain("<img");
  expect(html).not.toContain("<input");
  expect(html).toContain("open");
});

test("code preview highlights known languages and escapes source markup", () => {
  const html = renderCodePreview('fn main() { println!("hi"); }', "rust");

  expect(html).toContain("hljs-");
  expect(html).not.toContain("<script");
  expect(renderCodePreview("<script>bad()</script>", "unknown")).not.toContain(
    "<script>",
  );
});

test("large input is left unrendered", () => {
  const text = "x".repeat(MAX_RENDERED_PREVIEW_CHARS + 1);

  expect(detectTextPreviewMode(text)).toBe("plainText");
  expect(renderMarkdownPreview(text)).toBe("");
  expect(renderCodePreview(text)).toBe("");
});
