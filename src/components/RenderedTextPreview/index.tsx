import type { FC, KeyboardEvent, MouseEvent } from "react";
import { useLayoutEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/commands";
import type { SavedClipFormat } from "@/types/savedClip";
import { cn } from "@/utils/cn";
import { log } from "@/utils/log";
import {
  MAX_RENDERED_PREVIEW_CHARS,
  type TextPreviewFallback,
} from "@/utils/textPreviewMode";
import type { TextRenderResult } from "@/utils/textPreviewRenderer";

interface RenderedTextPreviewProps {
  text: string;
  format: Exclude<SavedClipFormat, "plainText">;
  language?: string | null;
  compact?: boolean;
  onRenderFailure?: (reason: TextPreviewFallback) => void;
}

type RenderedFormat = Exclude<SavedClipFormat, "plainText">;

const pendingRenders = new Map<string, Promise<TextRenderResult>>();
const completedRenders = new Map<string, { html: string; size: number }>();
const MAX_COMPLETED_RENDER_ENTRIES = 8;
const MAX_COMPLETED_RENDER_CHARS = 1_000_000;
let completedRenderChars = 0;

/**
 * 格式化预览只渲染经过清理的 HTML，等待渲染时保留原文。
 */
const RenderedTextPreview: FC<RenderedTextPreviewProps> = (props) => {
  const { text, format, language, compact = false, onRenderFailure } = props;
  const { t } = useTranslation("preview");

  const [rendered, setRendered] = useState<{
    format: Exclude<SavedClipFormat, "plainText">;
    html: string;
    language?: string | null;
    text: string;
  } | null>(null);

  // 新正文提交时同步作废旧回调，避免迟到的失败通知切换当前视图。
  useLayoutEffect(() => {
    if (text.length > MAX_RENDERED_PREVIEW_CHARS) return;

    let cancelled = false;

    /**
     * 只为仍在显示的正文应用结果，解析失败或清理后无内容时通知上层改用原文。
     */
    async function loadRenderer() {
      let result: TextRenderResult = "";

      try {
        result = await renderPreviewOnce(format, language, text);
      } catch {
        // 解析器错误可能包含剪贴板原文，日志只记录固定消息。
        if (!cancelled) log.warn("text preview rendering failed");
      }

      if (cancelled) return;

      if (typeof result !== "string" || !result) {
        setRendered(null);
        onRenderFailure?.(
          typeof result === "string" ? "formatFailed" : result.fallback,
        );

        return;
      }

      setRendered({ format, html: result, language, text });
    }

    void loadRenderer();

    return () => {
      cancelled = true;
    };
  }, [format, language, text, onRenderFailure]);

  const isRendered =
    rendered?.format === format &&
    rendered.language === language &&
    rendered.text === text;

  /**
   * 拦截预览中的默认导航，仅处理用户主动点击或首次按回车触发的网页链接。
   */
  const openLink = (
    event: MouseEvent<HTMLFieldSetElement> | KeyboardEvent<HTMLFieldSetElement>,
  ) => {
    if (!(event.target instanceof Element)) return;

    const anchor = event.target.closest("a");
    if (!anchor) return;

    event.preventDefault();
    if ("repeat" in event && event.repeat) return;

    const href = anchor.getAttribute("href");
    if (!href || !/^https?:\/\//i.test(href)) return;

    void openWebLink(href);
  };

  const handleAuxClick = (event: MouseEvent<HTMLFieldSetElement>) => {
    if (event.button === 1) openLink(event);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLFieldSetElement>) => {
    if (event.key === "Enter") openLink(event);
  };

  return (
    <fieldset
      aria-label={t("textPreviewLabel")}
      className={cn("rendered-text-preview min-w-0", {
        "rendered-text-preview-compact": compact,
      })}
      onAuxClick={handleAuxClick}
      onClick={openLink}
      onKeyDown={handleKeyDown}
    >
      {isRendered ? (
        <div dangerouslySetInnerHTML={{ __html: rendered.html }} />
      ) : (
        <pre>{text}</pre>
      )}
    </fieldset>
  );
};

/**
 * 相同文本和格式共用正在处理的任务，重新挂载时优先复用最近成功的结果。
 */
async function renderPreviewOnce(
  format: RenderedFormat,
  language: string | null | undefined,
  text: string,
): Promise<TextRenderResult> {
  const renderLanguage = format === "code" ? (language ?? null) : null;
  const key = JSON.stringify([format, renderLanguage, text]);
  const completed = completedRenders.get(key);

  if (completed) {
    completedRenders.delete(key);
    completedRenders.set(key, completed);

    return completed.html;
  }

  const pending = pendingRenders.get(key);
  if (pending) return pending;

  const render = (async () => {
    const renderer = await import("@/utils/textPreviewRenderer");

    return format === "markdown"
      ? renderer.renderMarkdownPreview(text)
      : renderer.renderCodePreview(text, language);
  })();

  pendingRenders.set(key, render);

  try {
    const result = await render;
    if (typeof result === "string" && result) cacheCompletedRender(key, result);

    return result;
  } finally {
    if (pendingRenders.get(key) === render) pendingRenders.delete(key);
  }
}

/**
 * 只把有效的绝对网页链接交给系统，统一协议的大小写并保留原始路径和查询参数。
 */
async function openWebLink(href: string) {
  try {
    const { protocol } = new URL(href);
    if (protocol !== "https:" && protocol !== "http:") return;

    await openExternalUrl(`${protocol}${href.slice(protocol.length)}`);
  } catch {
    log.warn("open text preview link failed");
  }
}

/**
 * 同时限制缓存条数和字符总量，容量不足时先淘汰最久未访问的渲染结果。
 */
function cacheCompletedRender(key: string, html: string) {
  const size = key.length + html.length;
  if (size > MAX_COMPLETED_RENDER_CHARS) return;

  const existing = completedRenders.get(key);
  if (existing) {
    completedRenderChars -= existing.size;
    completedRenders.delete(key);
  }

  while (
    completedRenders.size >= MAX_COMPLETED_RENDER_ENTRIES ||
    completedRenderChars + size > MAX_COMPLETED_RENDER_CHARS
  ) {
    const oldest = completedRenders.entries().next().value;
    if (!oldest) break;

    completedRenders.delete(oldest[0]);
    completedRenderChars -= oldest[1].size;
  }

  completedRenders.set(key, { html, size });
  completedRenderChars += size;
}

export default RenderedTextPreview;
