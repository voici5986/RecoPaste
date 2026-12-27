/**
 * 与 Rust 的 PreviewTextState 枚举同步，表示预览命令实际返回的文本状态。
 */
export const PREVIEW_TEXT_STATE = {
  MISSING: "missing",
  PLAIN: "plain",
  REDACTED: "redacted",
  WHITESPACE: "whitespace",
} as const;

export type PreviewTextState =
  (typeof PREVIEW_TEXT_STATE)[keyof typeof PREVIEW_TEXT_STATE];
