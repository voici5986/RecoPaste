export type TextPreviewMode = "plainText" | "markdown" | "code";
export type TextPreviewSelection = "auto" | TextPreviewMode;
export type TextPreviewFallback = "formatFailed" | "tooComplex";

export const MAX_RENDERED_PREVIEW_CHARS = 200_000;

const MARKDOWN_HEADING = /^ {0,3}#{1,6}\s+\S/;

/**
 * 只从预览正文推断展示方式，保留上限内的完整输入供渲染器使用。
 */
export function detectTextPreviewMode(text: string): TextPreviewMode {
  if (text.length > MAX_RENDERED_PREVIEW_CHARS) return "plainText";

  const content = text.trim();
  // 支持的语法都包含可见的 ASCII 标记。纯中文段落、空白和表情不必按行拆分。
  if (!/[\x21-\x7e]/.test(content)) return "plainText";
  if (looksLikeStructuredSource(content)) return "code";

  const lines = text.split(/\r\n?|\n/);
  if (hasMarkdownBlock(lines)) return "markdown";
  if (looksLikeCode(lines)) return "code";
  if (looksLikeMarkdown(lines)) return "markdown";

  return "plainText";
}

/**
 * 先保护脚本、块注释、完整 JSON 和 HTML 源码，避免其中的星号、链接和标题触发 Markdown。
 */
function looksLikeStructuredSource(text: string): boolean {
  if (/^#![ \t]*\/\S/.test(text)) return true;
  if (text.startsWith("/*") && text.endsWith("*/")) return true;

  if (text.startsWith("<") && text.endsWith(">")) {
    const html = stripOuterHtmlComments(text);

    return (
      /^<!doctype\s+html\b/i.test(html) ||
      /^<(?:img|br|hr|input|link|meta)(?:\s[^<>]*)?>$/i.test(html) ||
      (/^<[a-z][\w-]*(?:\s[^<>]*)?\/?>/i.test(html) &&
        (html.endsWith("/>") || /<\/[a-z][\w-]*\s*>$/i.test(html)))
    );
  }

  if (
    !(text.startsWith("{") && text.endsWith("}")) &&
    !(text.startsWith("[") && text.endsWith("]"))
  ) {
    return false;
  }

  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * 只跳过两端完整的 HTML 注释。用游标向内移动，避免连续注释反复复制剩余正文。
 */
function stripOuterHtmlComments(text: string): string {
  let start = 0;
  let end = text.length;

  while (text.startsWith("<!--", start)) {
    const close = text.indexOf("-->", start + 4);
    if (close < 0) return "";

    start = close + 3;
    while (start < end && /\s/.test(text[start])) start++;
  }

  while (end > start && text.endsWith("-->", end)) {
    const open = text.lastIndexOf("<!--", end - 3);
    if (open < start) return "";

    end = open;
    while (end > start && /\s/.test(text[end - 1])) end--;
  }

  return text.slice(start, end);
}

/**
 * 围栏、表格、标题下方的缩进代码块优先于内部代码。围栏须同类且长度足够才能闭合。
 */
function hasMarkdownBlock(lines: string[]): boolean {
  let fence = "";
  let hasHeading = false;
  let firstExample = -1;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!line) continue;

    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) {
        fence = marker;
      } else if (marker.startsWith(fence) && line.trim() === marker) {
        return true;
      }
    }

    if (fence) continue;
    if (MARKDOWN_HEADING.test(line)) hasHeading = true;
    if (index === 0) continue;

    const previous = lines[index - 1];
    if (isMarkdownTable(previous, line)) return true;
    if (
      hasHeading &&
      firstExample < 0 &&
      !previous.trim() &&
      /^(?: {4}|\t)\s*\S/.test(line)
    ) {
      firstExample = index;
    }
  }

  // 只核对首个示例之前的正文，避免把 Python 注释和后续缩进的函数体当成文章。
  return firstExample >= 0 && !looksLikeCode(lines.slice(0, firstExample));
}

/**
 * GFM 的分隔行必须与紧邻表头列数相同，可省略两侧竖线。
 */
function isMarkdownTable(header: string, divider: string): boolean {
  if (
    !divider.includes("|") ||
    !divider.includes("-") ||
    !header.includes("|")
  ) {
    return false;
  }

  const columns = tableCells(divider);

  return (
    columns.every((cell) => {
      return /^:?-+:?$/.test(cell.trim());
    }) && columns.length === tableCells(header).length
  );
}

/**
 * 只将前面有偶数个连续反斜杠的竖线视为列边界，两端可省略的竖线不额外计列。
 */
export function tableCells(row: string): string[] {
  // 与 GFM 表格一致，只忽略边界的空格和制表符，保留不换行空格等单元格内容。
  let left = 0;
  let right = row.length;
  while (left < right && /[ \t]/.test(row[left])) left++;
  while (right > left && /[ \t]/.test(row[right - 1])) right--;
  const text = row.slice(left, right);
  const cells: string[] = [];
  let start = text.startsWith("|") ? 1 : 0;
  let escaped = false;

  for (let index = start; index < text.length; index++) {
    const character = text[index];
    if (character === "\\") {
      escaped = !escaped;
      continue;
    }

    if (character === "|" && !escaped) {
      cells.push(text.slice(start, index));
      start = index + 1;
    }

    escaped = false;
  }

  if (start < text.length) cells.push(text.slice(start));

  return cells;
}

/**
 * 同类列表至少要有两项。行内标记不跨行，也不越过下一个起始符反复搜索闭合符。
 */
function looksLikeMarkdown(lines: string[]): boolean {
  let previousMarker = "";
  for (const line of lines) {
    if (!line.trim()) continue;
    if (
      MARKDOWN_HEADING.test(line) ||
      /^ {0,3}>\s+\S/.test(line) ||
      /^ {0,3}[-*+]\s+\[[ xX]\]\s+\S/.test(line) ||
      /\[[^[\]]+\]\(https?:\/\/[^\s()[\]]+\)/i.test(line) ||
      /\*\*[^*\s](?:[^*]*[^*\s])?\*\*/.test(line) ||
      /(?:^|\W)__[^_\s](?:[^_]*[^_\s])?__(?!\w)/.test(line)
    ) {
      return true;
    }

    const marker = /^ {0,3}(?:\d{1,9}([.)])|([-*+]))\s+\S/.exec(line);
    const current = marker?.[1] ?? marker?.[2] ?? "";
    if (current && current === previousMarker) return true;
    previousMarker = current;
  }

  return false;
}

/**
 * 逐项校验 Python 的模块名和可选别名，忽略行尾注释。单条导入还需其它代码佐证。
 */
function isPythonImport(source: string): boolean {
  const modules = /^import\s+([^#]+)/.exec(source)?.[1];
  if (!modules) return false;

  return modules.split(",").every((entry) => {
    return /^[a-z_]\w*(?:\.[a-z_]\w*)*(?:\s+as\s+[a-z_]\w*)?$/i.test(
      entry.trim(),
    );
  });
}

/**
 * 仅检查 SELECT 后有限几行的投影和表名，避免把后文中无关的 from 拼成查询。
 */
function isSelectQuery(lines: string[], start: number): boolean {
  const query = lines
    .slice(start, start + 8)
    .map((line) => {
      return line.slice(0, 512).trim();
    })
    .join(" ")
    .replace(/\s+/g, " ");
  const match = /^select\s+(.+?)\s+from\s+([\w.$]+)(.*)$/i.exec(query);
  if (!match) return false;

  const fields = match[1].replace(/^distinct\s+/i, "");
  const tail = match[3]
    .trim()
    .replace(
      /^[\w$]+(?=\s+(?:where|join|order|group|limit|left|right|inner)\b|;)/i,
      "",
    )
    .trimStart();
  if (/^(?:one|the|this|that|your)$/i.test(fields)) return false;

  return (
    fields.split(",").every((field) => {
      return /^(?:[\w$]+\.)*(?:\*|[\w$]+(?:\([^()]*\))?)(?:\s+as\s+[\w$]+)?$/i.test(
        field.trim(),
      );
    }) &&
    (!tail ||
      /^(?:;|--|[\w$]+$|(?:as|where|group|order|limit|offset|join|inner|left|right|full|cross|having|union|on|fetch)\b)/i.test(
        tail,
      ))
  );
}

/**
 * 识别完整的声明或调用结构。单独的花括号、分号和 return 等也常出现在话术中。
 */
function looksLikeCode(lines: string[]): boolean {
  let hasPythonImport = false;

  for (const [index, line] of lines.entries()) {
    const source = line.trimStart();
    if (
      hasPythonImport &&
      (/^[a-z_]\w*\s*=\s*[^\s#=>]/i.test(source) ||
        /^[a-z_]\w*(?:\.[a-z_]\w*)+\s*\(.*\)\s*(?:#.*)?$/i.test(source))
    ) {
      return true;
    }
    if (source.length < 4 || !/^[a-z]/i.test(source)) continue;

    if (isPythonImport(source)) {
      if (hasPythonImport) return true;
      hasPythonImport = true;
    }

    if (/^select(?:\s|$)/i.test(source) && isSelectQuery(lines, index))
      return true;

    if (
      /^func\s+(?:\([^()]+\)\s+)?[a-z_]\w*\s*\(/i.test(source) ||
      (/^(?:(?:public|private|protected|internal|abstract|final|static|sealed|partial)\s+)+(?:class|interface|struct|enum|record)\s+\w+(?:<[^<>]+>)?(?:\s+(?:extends|implements)\s+[\w.<>]+)?\s*(?:[:{]|$)/.test(
        source,
      ) &&
        (/[{:]/.test(source) ||
          lines[index + 1]?.trimStart().startsWith("{"))) ||
      /^(?:public|private|protected|internal)\s+(?:(?:static|async|final|virtual|override)\s+)*[\w.]+(?:<[^<>]+>)?(?:\[\])?\s+\w+\s*\(/.test(
        source,
      ) ||
      /^(?:export\s+)?(?:const|let|var|type)\s+[\w$]+\s*[:=]/.test(source) ||
      /^(?:export\s+|pub\s+)?(?:async\s+)?(?:function|fn|def)\s+[\w$]+\s*\(/.test(
        source,
      ) ||
      /^(?:export\s+|pub\s+)?(?:class|interface|struct|enum)\s+\w+\s*[:{]/.test(
        source,
      ) ||
      /^(?:console\.\w+|print|println!)\(/.test(source) ||
      /^(?:if|while|for)\s*\(.*\)\s*\{/.test(source) ||
      /^from\s+[\w.]+\s+import\s+[\w*]/.test(source) ||
      /^import\s.+\bfrom\s+["']/.test(source)
    ) {
      return true;
    }
  }

  return false;
}
