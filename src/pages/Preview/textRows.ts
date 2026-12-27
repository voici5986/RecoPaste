import { PREVIEW_TEXT_SOFT_WRAP_CHARS } from "./constants";

const ROW_PATTERN = new RegExp(
  `[^\\r\\n]{1,${PREVIEW_TEXT_SOFT_WRAP_CHARS}}`,
  "gu",
);

export interface TextPreviewRowIndex {
  /** Float64 keeps JavaScript string offsets exact beyond the uint32 range. */
  starts: Float64Array;
  ends: Float64Array;
}

/**
 * 按 Unicode 码点软切行。测量时只读取有限前缀。
 */
export function buildTextPreviewRows(text: string, limit = Infinity) {
  const rows: string[] = [];
  if (limit <= 0) return rows;

  const prefix = text.slice(0, limit * PREVIEW_TEXT_SOFT_WRAP_CHARS * 2);
  for (const line of prefix.split(/\r\n?|\n/)) {
    if (line.length <= PREVIEW_TEXT_SOFT_WRAP_CHARS) {
      rows.push(line);
    } else {
      for (const match of line.matchAll(ROW_PATTERN)) {
        rows.push(match[0]);
        if (rows.length >= limit) return rows;
      }
    }
    if (rows.length >= limit) break;
  }
  return rows;
}

/**
 * 建立软换行后的行边界索引，只存储每行的 UTF-16 起止偏移。
 */
export function buildTextPreviewRowIndex(text: string): TextPreviewRowIndex {
  const starts: number[] = [];
  const ends: number[] = [];
  let lineStart = 0;

  for (let index = 0; index <= text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (index < text.length && code !== 10 && code !== 13) continue;

    addLineRows(text, lineStart, index, starts, ends);
    if (index === text.length) break;

    if (code === 13 && text.charCodeAt(index + 1) === 10) index += 1;
    lineStart = index + 1;
  }

  return { ends: Float64Array.from(ends), starts: Float64Array.from(starts) };
}

/**
 * 通过预建边界索引读取单行，不扫描前面的文本。
 */
export function getTextPreviewRow(
  text: string,
  index: TextPreviewRowIndex,
  row: number,
) {
  const start = index.starts[row];
  const end = index.ends[row];
  if (start === void 0 || end === void 0) return "";

  return text.slice(start, end);
}

/** Appends the visual row ranges for one newline-delimited line. */
function addLineRows(
  text: string,
  lineStart: number,
  lineEnd: number,
  starts: number[],
  ends: number[],
) {
  const line = text.slice(lineStart, lineEnd);
  if (line.length <= PREVIEW_TEXT_SOFT_WRAP_CHARS) {
    starts.push(lineStart);
    ends.push(lineEnd);
    return;
  }

  let offset = lineStart;
  for (const match of line.matchAll(ROW_PATTERN)) {
    starts.push(offset);
    offset += match[0].length;
    ends.push(offset);
  }
}
