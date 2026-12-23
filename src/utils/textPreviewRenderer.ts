import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import { marked } from "marked";
import { MAX_RENDERED_PREVIEW_CHARS } from "./textPreviewMode";

const LANGUAGE_ALIASES: Record<string, string> = {
  js: "javascript",
  jsx: "javascript",
  py: "python",
  rs: "rust",
  sh: "bash",
  ts: "typescript",
  tsx: "typescript",
};

const SUPPORTED_LANGUAGES = [
  "bash",
  "css",
  "javascript",
  "json",
  "markdown",
  "python",
  "rust",
  "sql",
  "typescript",
  "xml",
];

hljs.registerLanguage("bash", bash);
hljs.registerLanguage("css", css);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("python", python);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("xml", xml);

/** Renders Markdown and code blocks, then removes unsafe HTML and remote media. */
export function renderMarkdownPreview(text: string): string {
  if (text.length > MAX_RENDERED_PREVIEW_CHARS) return "";

  const renderer = new marked.Renderer();
  renderer.code = ({ lang, text: code }) => {
    const highlighted = highlightCodePreview(code, lang);
    return `<pre><code class="hljs">${highlighted}</code></pre>\n`;
  };

  const html = marked.parse(text, {
    gfm: true,
    renderer,
  });

  return sanitizeRenderedHtml(typeof html === "string" ? html : "");
}

/** Highlights a code block with a known language or a conservative language subset. */
export function renderCodePreview(
  text: string,
  language?: string | null,
): string {
  if (text.length > MAX_RENDERED_PREVIEW_CHARS) return "";

  const highlighted = highlightCodePreview(text, language);
  return sanitizeRenderedHtml(
    `<pre><code class="hljs">${highlighted}</code></pre>`,
  );
}

function highlightCodePreview(text: string, language?: string | null): string {
  const normalizedLanguage = normalizeLanguage(language);
  if (normalizedLanguage && hljs.getLanguage(normalizedLanguage)) {
    return hljs.highlight(text, { language: normalizedLanguage }).value;
  }

  return hljs.highlightAuto(text, SUPPORTED_LANGUAGES).value;
}

function normalizeLanguage(language?: string | null): string | null {
  const normalized = language?.trim().toLowerCase();
  if (!normalized) return null;

  return LANGUAGE_ALIASES[normalized] ?? normalized;
}

function sanitizeRenderedHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    ALLOWED_ATTR: ["class", "href", "title"],
    ALLOWED_TAGS: [
      "a",
      "blockquote",
      "br",
      "code",
      "del",
      "em",
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "h6",
      "hr",
      "i",
      "li",
      "ol",
      "p",
      "pre",
      "strong",
      "span",
      "table",
      "tbody",
      "td",
      "th",
      "thead",
      "tr",
      "ul",
    ],
    ALLOWED_URI_REGEXP: /^https?:\/\//i,
    FORBID_ATTR: ["srcset", "style"],
  });
}
