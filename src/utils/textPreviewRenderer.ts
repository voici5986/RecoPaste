import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import go from "highlight.js/lib/languages/go";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import { marked } from "marked";
import { MAX_AUTO_HIGHLIGHT_CHARS } from "./textPreviewLimits";
import {
  MAX_RENDERED_PREVIEW_CHARS,
  type TextPreviewFallback,
  tableCells,
} from "./textPreviewMode";

export type TextRenderResult = string | { fallback: TextPreviewFallback };

const MAX_KNOWN_HIGHLIGHT_CHARS = MAX_AUTO_HIGHLIGHT_CHARS * 2;
const MIN_HIGHLIGHT_BLOCK_CHARS = 256;
const MAX_MARKDOWN_OPEN_TAGS = 8_192;

const HIGHLIGHT_BASE = /^hljs(?:-[\w-]+)?$/;
const HIGHLIGHT_SCOPES = new Set([
  "hljs-char escape_",
  "hljs-title class_",
  "hljs-title class_ inherited__",
  "hljs-title function_",
  "hljs-title function_ invoke__",
  "hljs-variable constant_",
  "hljs-variable language_",
]);

const LANGUAGE_ALIASES = new Map([
  ["js", "javascript"],
  ["jsx", "javascript"],
  ["py", "python"],
  ["rs", "rust"],
  ["sh", "bash"],
  ["ts", "typescript"],
  ["tsx", "typescript"],
]);

const SUPPORTED_LANGUAGES = [
  "bash",
  "csharp",
  "css",
  "go",
  "java",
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
hljs.registerLanguage("csharp", csharp);
hljs.registerLanguage("css", css);
hljs.registerLanguage("go", go);
hljs.registerLanguage("java", java);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("python", python);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("xml", xml);

class TableBudgetExceeded extends Error {}

/**
 * 复用 marked 当前块的 GFM 规则，在补齐稀疏行之前检查整篇文章的单元格预算。
 * 引用和列表递归使用同一 tokenizer，围栏和缩进代码则不会进入表格分支。
 */
class PreviewTokenizer extends marked.Tokenizer {
  private remainingCells = MAX_MARKDOWN_OPEN_TAGS;

  override table(source: string) {
    const header = this.rules.other.tableHeader.exec(source);
    if (!header || !this.rules.other.tableDelimiter.test(header[2])) {
      return super.table(source);
    }

    // 表头与分隔行列数不匹配时按普通段落处理，避免误计后面的正文。
    const columns = tableCells(header[2]).length;
    if (tableCells(header[1]).length !== columns) return void 0;

    // marked 的 GFM 规则第 3 组是表体，首行表头另计。
    const match = this.rules.block.table.exec(source);
    if (match) {
      const body = match[3] ?? "";
      let cells = columns;
      if (cells > this.remainingCells) throw new TableBudgetExceeded();

      for (let index = 0; index < body.length; index++) {
        if (index !== 0 && body[index - 1] !== "\n") continue;
        cells += columns;
        if (cells > this.remainingCells) throw new TableBudgetExceeded();
      }
    }

    const table = super.table(source);
    if (table)
      this.remainingCells -= table.header.length * (table.rows.length + 1);

    return table;
  }
}

/**
 * 单独的未知标签常是命令参数。只转义无属性的占位符，保留标准 HTML 供最终净化。
 * 在独立文档中判断标签类型，避免触发应用注册的自定义元素。
 */
function createHtmlRenderer() {
  let inert: Document;

  return (token: { text: string }) => {
    return token.text.replace(
      /<\/?([a-z][\w-]*)>/gi,
      (tag: string, name: string) => {
        inert ??= document.implementation.createHTMLDocument();
        if (
          name.includes("-") ||
          inert.createElement(name) instanceof HTMLUnknownElement
        ) {
          return tag.replace("<", "&lt;").replace(">", "&gt;");
        }

        return tag;
      },
    );
  };
}

/**
 * 每篇 Markdown 使用独立的围栏高亮限额和只读任务标记，最后统一清理 HTML。
 */
export function renderMarkdownPreview(text: string): TextRenderResult {
  if (text.length > MAX_RENDERED_PREVIEW_CHARS) return "";

  const renderer = new marked.Renderer();
  const highlight = createCodeHighlighter();

  renderer.html = createHtmlRenderer();

  renderer.checkbox = ({ checked }) => {
    return checked
      ? '<span class="preview-task-marker">☑</span> '
      : '<span class="preview-task-marker">☐</span> ';
  };

  renderer.code = ({ lang, text: code }) => {
    const highlighted = highlight(code, lang);

    return `<pre><code class="hljs">${highlighted}</code></pre>\n`;
  };

  let html: string | Promise<string>;
  try {
    html = marked.parse(text, {
      gfm: true,
      renderer,
      tokenizer: new PreviewTokenizer(),
    });
  } catch (error) {
    if (error instanceof TableBudgetExceeded) return { fallback: "tooComplex" };
    throw error;
  }

  if (typeof html !== "string") return "";
  if (exceedsMarkdownLayoutBudget(html)) return { fallback: "tooComplex" };

  return sanitizeRenderedHtml(html);
}

/**
 * 短表格也可能展开成数万单元格。净化前粗计起始标签，避免测量层与可见层同时建立大树。
 * 只决定是否回退到完整原文，不截断标签，也不替代最终的 DOMPurify 清理。
 */
function exceedsMarkdownLayoutBudget(html: string): boolean {
  const tag = /<[a-z]/gi;
  let count = 0;

  while (tag.test(html)) {
    count += 1;
    if (count > MAX_MARKDOWN_OPEN_TAGS) return true;
  }

  return false;
}

/**
 * 按指定语言或自动探测结果展示代码，并对最终 HTML 统一做安全清理。
 */
export function renderCodePreview(
  text: string,
  language?: string | null,
): string {
  if (text.length > MAX_RENDERED_PREVIEW_CHARS) return "";

  const highlight = createCodeHighlighter();
  const highlighted = highlight(text, language);

  return sanitizeRenderedHtml(
    `<pre><code class="hljs">${highlighted}</code></pre>`,
  );
}

/**
 * 同一篇 Markdown 的围栏共享限额。自动探测会运行多套语法，短块也有固定开销。
 * 超出限额时整块转义，保留所有字符、换行与代码排版。
 */
function createCodeHighlighter() {
  let remaining = MAX_KNOWN_HIGHLIGHT_CHARS;

  return (text: string, language?: string | null): string => {
    const normalized = normalizeLanguage(language);
    const known = normalized && hljs.getLanguage(normalized);
    const cost =
      Math.max(text.length, MIN_HIGHLIGHT_BLOCK_CHARS) * (known ? 1 : 2);

    if (cost > remaining) {
      return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
    }

    remaining -= cost;

    if (known) return hljs.highlight(text, { language: normalized }).value;

    // 短声明容易被自动探测判成 C#。仅在未指定语言时使用明确语法，仍按自动探测预算计费。
    if (!normalized) {
      const hint = inferDeclarationLanguage(text);
      if (hint) return hljs.highlight(text, { language: hint }).value;
    }

    return hljs.highlightAuto(text, SUPPORTED_LANGUAGES).value;
  };
}

/**
 * 只处理开头的 Rust 函数和 JS/TS 大写常量声明，其余交给完整语言探测。
 */
function inferDeclarationLanguage(text: string) {
  const source = text.trimStart();
  if (/^(?:pub\s+)?(?:async\s+)?fn\s+\w+\s*\(/.test(source)) return "rust";

  // Go 等语言也有 const 声明，多行片段保留完整上下文供自动探测。
  const constant =
    /^(?:export[ \t]+)?const[ \t]+[A-Z][A-Z0-9_]*[ \t]*(?::[ \t]*(number|string|boolean)[ \t]*)?=[^\r\n]+$/.exec(
      source.trimEnd(),
    );
  if (!constant) return null;

  return constant[1] ? "typescript" : "javascript";
}

/**
 * 逐级保留 highlight.js 的作用域。遇到未识别的修饰类时，基础颜色仍然有效。
 */
function sanitizeHighlightClass(className: string): string {
  if (HIGHLIGHT_BASE.test(className)) return className;

  const [base, ...modifiers] = className.split(/\s+/, 3);
  if (!HIGHLIGHT_BASE.test(base)) return "";

  let scope = base;
  for (const modifier of modifiers) {
    const next = `${scope} ${modifier}`;
    if (!HIGHLIGHT_SCOPES.has(next)) break;
    scope = next;
  }

  return scope;
}

/**
 * 围栏可包含任意语言名称，只替换显式注册的别名，其他名称交给高亮器判断。
 */
function normalizeLanguage(language?: string | null): string | null {
  const normalized = language?.trim().toLowerCase();
  if (!normalized) return null;

  return LANGUAGE_ALIASES.get(normalized) ?? normalized;
}

/**
 * 在清理后的 DOM 上检查正文，避免图片、脚本或空容器把可读原文替换成空白页。
 */
function sanitizeRenderedHtml(html: string): string {
  const clean = DOMPurify.sanitize(html, {
    ADD_URI_SAFE_ATTR: ["start"],
    ALLOW_ARIA_ATTR: false,
    ALLOW_DATA_ATTR: false,
    ALLOWED_ATTR: ["class", "href", "start", "title"],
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
    RETURN_DOM: true,
  });

  if (!clean || !/[^\s\p{Cf}\p{Cc}]/u.test(clean.textContent ?? "")) return "";

  // 有序列表的起始序号是数字，不适用网页链接的协议过滤。
  for (const element of clean.querySelectorAll("[start]")) {
    if (
      element.localName !== "ol" ||
      !/^\d{1,9}$/.test(element.getAttribute("start") ?? "")
    ) {
      element.removeAttribute("start");
    }
  }

  // 手写 HTML 不能借用应用内的布局、隐藏或定位类。
  for (const element of clean.querySelectorAll("[class]")) {
    if (
      element.localName === "span" &&
      element.className === "preview-task-marker" &&
      element.childElementCount === 0 &&
      /^[☑☐]$/.test(element.textContent ?? "")
    ) {
      continue;
    }

    const scope = sanitizeHighlightClass(element.className);
    if (!scope) element.removeAttribute("class");
    else if (scope !== element.className) element.className = scope;
  }

  return clean.innerHTML;
}
