import { PREVIEW_TEXT_SOFT_WRAP_CHARS } from "./constants";

const ROW_PATTERN = new RegExp(
  `[^\\r\\n]{1,${PREVIEW_TEXT_SOFT_WRAP_CHARS}}`,
  "gu",
);

/**
 * 按 Unicode 码点软切行。每个码点最多两个 UTF-16 单元，测量前只取有限前缀。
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
