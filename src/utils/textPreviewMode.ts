export type TextPreviewMode = "plainText" | "markdown" | "code";
export type TextPreviewSelection = "auto" | TextPreviewMode;

export const MAX_RENDERED_PREVIEW_CHARS = 200_000;

/** Suggests a rendered mode for clearly marked Markdown or multi-line source code. */
export function detectTextPreviewMode(text: string): TextPreviewMode {
  if (text.length > MAX_RENDERED_PREVIEW_CHARS) return "plainText";

  if (looksLikeMarkdown(text)) return "markdown";
  if (looksLikeCode(text)) return "code";

  return "plainText";
}

function looksLikeMarkdown(text: string): boolean {
  if (/^\s{0,3}(?:```|~~~)/m.test(text)) return true;
  if (/^\s{0,3}#{1,6}\s+\S/m.test(text)) return true;
  if (/^\s{0,3}(?:[-*+]\s+|\d+[.)]\s+)/m.test(text)) return true;
  if (/^\s{0,3}>\s+\S/m.test(text)) return true;
  return /\[[^\]]+\]\(https?:\/\/[^)]+\)/.test(text);
}

function looksLikeCode(text: string): boolean {
  if (!text.includes("\n")) return false;

  const hasCodeKeyword =
    /^\s*(?:async\s+)?(?:const|let|var|function|class|interface|type|import|export|return|fn|def|struct|enum|SELECT|FROM)\b/m.test(
      text,
    );
  const hasCodePunctuation = /(?:=>|\{[^\n]*\}|;\s*$)/m.test(text);

  return hasCodeKeyword || hasCodePunctuation;
}
