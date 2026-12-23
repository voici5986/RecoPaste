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
        const renderer = await import("@/utils/textPreviewRenderer");
        if (cancelled) return;

        const html =
          format === "markdown"
            ? renderer.renderMarkdownPreview(text)
            : renderer.renderCodePreview(text, language);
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

export default RenderedTextPreview;
