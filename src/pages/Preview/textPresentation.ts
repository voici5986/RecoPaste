import type { ClipboardPreviewPayload } from "@/commands";
import { PREVIEW_TEXT_STATE } from "@/constants/preview";
import { MAX_AUTO_HIGHLIGHT_CHARS } from "@/utils/textPreviewLimits";
import {
  detectTextPreviewMode,
  MAX_RENDERED_PREVIEW_CHARS,
  type TextPreviewFallback,
  type TextPreviewMode,
  type TextPreviewSelection,
} from "@/utils/textPreviewMode";

/**
 * selection 是用户选中的按钮，mode 是正文和测量层实际使用的视图。
 * 禁止切换时 selection 为空，避免标题栏重复判断文本来源和限制。
 */
export interface TextPresentation {
  selection: TextPreviewSelection | null;
  mode: TextPreviewMode;
  notice?:
    | "redacted"
    | "sensitive"
    | "tooLong"
    | TextPreviewFallback
    | "noHighlight";
}

const ORIGINAL_ONLY: TextPresentation = { mode: "plainText", selection: null };

/**
 * 只解释 Rust 提供的普通展示文本。富文本的来源标记不影响对纯文本的解释。
 */
export function resolveTextPresentation(
  payload: ClipboardPreviewPayload | null,
  selection: TextPreviewSelection,
): TextPresentation | null {
  if (payload?.kind !== "text") return null;

  const { isSensitive, subKind, text, textState } = payload;
  if (textState === PREVIEW_TEXT_STATE.REDACTED)
    return { ...ORIGINAL_ONLY, notice: "redacted" };
  if (textState === PREVIEW_TEXT_STATE.MISSING || !text) return ORIGINAL_ONLY;
  if (isSensitive) return { ...ORIGINAL_ONLY, notice: "sensitive" };
  if (textState !== PREVIEW_TEXT_STATE.PLAIN) return ORIGINAL_ONLY;
  if (subKind !== null && subKind !== "html" && subKind !== "rtf")
    return ORIGINAL_ONLY;
  if (text.length > MAX_RENDERED_PREVIEW_CHARS) {
    return { ...ORIGINAL_ONLY, notice: "tooLong" };
  }

  const mode = selection === "auto" ? detectTextPreviewMode(text) : selection;
  if (mode === "code" && text.length > MAX_AUTO_HIGHLIGHT_CHARS) {
    return { mode, notice: "noHighlight", selection };
  }

  return { mode, selection };
}
