import type { FC, KeyboardEvent, MouseEvent } from "react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/commands";
import type { SavedClipFormat } from "@/types/savedClip";
import { cn } from "@/utils/cn";
import { log } from "@/utils/log";
import { MAX_RENDERED_PREVIEW_CHARS } from "@/utils/textPreviewMode";

interface RenderedTextPreviewProps {
  text: string;
  format: Exclude<SavedClipFormat, "plainText">;
  language?: string | null;
  compact?: boolean;
}

type RenderedFormat = Exclude<SavedClipFormat, "plainText">;

const pendingRenders = new Map<string, Promise<string>>();
const completedRenders = new Map<string, { html: string; size: number }>();
const MAX_COMPLETED_RENDER_ENTRIES = 8;
const MAX_COMPLETED_RENDER_CHARS = 1_000_000;
let completedRenderChars = 0;

/**
 * 格式化预览只渲染经过清理的 HTML，等待渲染时保留原文。
 */
const RenderedTextPreview: FC<RenderedTextPreviewProps> = (props) => {
  const { text, format, language, compact = false } = props;
  const { t } = useTranslation("preview");

  const [rendered, setRendered] = useState<{
    format: Exclude<SavedClipFormat, "plainText">;
    html: string;
    language?: string | null;
    text: string;
  } | null>(null);

  useEffect(() => {
    if (text.length > MAX_RENDERED_PREVIEW_CHARS) return;

    let cancelled = false;

    async function loadRenderer() {
      try {
        const html = await renderPreviewOnce(format, language, text);
        if (cancelled) return;

        setRendered({ format, html, language, text });
      } catch (error) {
        if (!cancelled) log.warn("load text preview renderer failed", error);
      }
    }

    void loadRenderer();

    return () => {
      cancelled = true;
    };
  }, [format, language, text]);

  const isRendered =
    rendered?.format === format &&
    rendered.language === language &&
    rendered.text === text;

  const openLink = (target: EventTarget | null, preventDefault: () => void) => {
    if (!(target instanceof Element)) return;

    const anchor = target.closest("a");
    const href = anchor?.getAttribute("href");
    if (!href) return;

    preventDefault();
    if (!/^https?:\/\//i.test(href)) return;
    void openExternalUrl(href);
  };

  const handleClick = (event: MouseEvent<HTMLFieldSetElement>) => {
    openLink(event.target, () => {
      event.preventDefault();
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLFieldSetElement>) => {
    if (event.key !== "Enter" || !(event.target instanceof Element)) return;
    if (!event.target.closest("a")) return;

    openLink(event.target, () => {
      event.preventDefault();
    });
  };

  return (
    <fieldset
      aria-label={t("textPreviewLabel")}
      className={cn("rendered-text-preview min-w-0", {
        "rendered-text-preview-compact": compact,
      })}
      onClick={handleClick}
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

/** Reuses pending and recently completed renders for matching preview inputs. */
async function renderPreviewOnce(
  format: RenderedFormat,
  language: string | null | undefined,
  text: string,
): Promise<string> {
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
    const html = await render;
    cacheCompletedRender(key, html);
    return html;
  } finally {
    if (pendingRenders.get(key) === render) pendingRenders.delete(key);
  }
}

/** Keeps completed HTML in a size-bounded LRU so remounted previews can reuse rendered output. */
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
