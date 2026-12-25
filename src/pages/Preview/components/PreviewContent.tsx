import { Empty } from "antd";
import type { TFunction } from "i18next";
import { type FC, memo, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Virtuoso } from "react-virtuoso";
import type {
  ClipboardPreviewFileEntry,
  ClipboardPreviewPayload,
} from "@/commands";
import AssetImage from "@/components/AssetImage";
import RenderedTextPreview from "@/components/RenderedTextPreview";
import ScrollArea from "@/components/ScrollArea";
import VirtuosoScroller, {
  type VirtuosoScrollerChildrenProps,
} from "@/components/VirtuosoScroller";
import type { SavedClipFormat } from "@/types/savedClip";
import { cn } from "@/utils/cn";
import {
  detectTextPreviewMode,
  MAX_RENDERED_PREVIEW_CHARS,
  type TextPreviewSelection,
} from "@/utils/textPreviewMode";
import {
  PREVIEW_PANEL_BORDER_TOTAL,
  PREVIEW_PANEL_HEADER_HEIGHT,
  PREVIEW_PANEL_MAX_HEIGHT,
  PREVIEW_TEXT_FONT_SIZE,
  PREVIEW_TEXT_LINE_HEIGHT,
  PREVIEW_TEXT_VERTICAL_PADDING,
} from "../constants";
import {
  buildTextPreviewRowIndex,
  buildTextPreviewRows,
  getTextPreviewRow,
} from "../textRows";

export interface PreviewContentProps {
  payload: ClipboardPreviewPayload | null;
  textMode?: TextPreviewSelection;
}

export interface PreviewHeaderProps {
  payload: ClipboardPreviewPayload | null;
  textMode?: TextPreviewSelection;
  onTextModeChange?: (mode: TextPreviewSelection) => void;
  showTextModeControls?: boolean;
}

interface PayloadViewerProps {
  payload: ClipboardPreviewPayload;
  textMode?: TextPreviewSelection;
}

interface TextRowProps {
  row: string;
}

interface TextMeasureProps {
  text: string;
  textMode?: TextPreviewSelection;
  canRender?: boolean;
}

interface FilePreviewRowProps {
  file: ClipboardPreviewFileEntry;
}

const TEXT_VIRTUOSO_COMPONENTS = {
  Footer: PreviewTextPadding,
  Header: PreviewTextPadding,
};

const FILES_VIRTUOSO_COMPONENTS = {
  Footer: PreviewFilesPadding,
  Header: PreviewFilesPadding,
};

/**
 * Content Viewer 顶部元信息区。
 */
const PreviewHeaderComponent: FC<PreviewHeaderProps> = (props) => {
  const {
    payload,
    textMode = "auto",
    onTextModeChange,
    showTextModeControls = false,
  } = props;
  const { t } = useTranslation(["preview", "clipboard"]);
  const title = payload ? previewTitle(t, payload) : t("title.loading");
  const meta = payload ? previewMeta(t, payload) : t("meta.contentViewer");
  const typeKey = payload ? (payload.subKind ?? payload.kind) : null;
  const typeLabel = typeKey ? t(`clipboard:types.${typeKey}`) : "";

  return (
    <div className="border-ant-border flex h-12 shrink-0 items-center justify-between gap-3 border-b px-4">
      <div className="min-w-0">
        <div className="truncate text-sm font-medium">{title}</div>
        <div className="text-ant-secondary truncate text-xs">{meta}</div>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {showTextModeControls &&
        payload?.kind === "text" &&
        payload.subKind === null &&
        payload.text &&
        payload.text.length <= MAX_RENDERED_PREVIEW_CHARS ? (
          <TextModeControls mode={textMode} onChange={onTextModeChange} />
        ) : null}
        {payload && (
          <span className="rounded-1 bg-ant-fill-secondary text-ant-secondary px-2 py-0.5 text-xs">
            {typeLabel}
          </span>
        )}
      </div>
    </div>
  );
};

export const PreviewHeader = memo(PreviewHeaderComponent);

/**
 * 按 payload kind 分发到基础 viewer。
 */
const PreviewContentComponent: FC<PreviewContentProps> = (props) => {
  const { payload, textMode = "auto" } = props;
  const { t } = useTranslation("preview");

  if (!payload) {
    return (
      <div className="flex min-h-24 items-center justify-center">
        <Empty
          description={t("empty.content")}
          image={Empty.PRESENTED_IMAGE_SIMPLE}
        />
      </div>
    );
  }

  if (payload.kind === "image") return <ImageViewer payload={payload} />;

  if (payload.kind === "files") return <FilesViewer payload={payload} />;

  return <TextViewer payload={payload} textMode={textMode} />;
};

export const PreviewContent = memo(PreviewContentComponent);

/**
 * 文本预览：普通文本用虚拟行；纯文本 Markdown/代码按大小限制进行渲染，HTML/RTF 只展示纯文本回退。
 */
const TextViewer: FC<PayloadViewerProps> = (props) => {
  const { payload, textMode = "auto" } = props;
  const { t } = useTranslation("preview");
  const text = payload.text ?? "";
  const renderedMode = resolveRenderedTextMode(text, payload.subKind, textMode);
  const rowIndex = useMemo(() => {
    return renderedMode ? null : buildTextPreviewRowIndex(text);
  }, [renderedMode, text]);

  if (text.length === 0) {
    return (
      <div className="flex min-h-24 items-center justify-center">
        <Empty
          description={t("empty.text")}
          image={Empty.PRESENTED_IMAGE_SIMPLE}
        />
      </div>
    );
  }

  if (renderedMode) {
    return (
      <ScrollArea className="max-h-100 min-h-0" contentClassName="px-4 py-2">
        <RenderedTextPreview format={renderedMode} text={text} />
      </ScrollArea>
    );
  }

  return <VirtuosoScroller>{renderTextVirtuoso}</VirtuosoScroller>;

  function renderTextVirtuoso(props: VirtuosoScrollerChildrenProps) {
    const { scrollerRef } = props;
    if (!rowIndex) return null;
    const activeRowIndex = rowIndex;

    function renderTextRow(index: number) {
      return <TextRow row={getTextPreviewRow(text, activeRowIndex, index)} />;
    }

    return (
      <Virtuoso
        components={TEXT_VIRTUOSO_COMPONENTS}
        computeItemKey={computeTextRowKey}
        itemContent={renderTextRow}
        scrollerRef={scrollerRef}
        totalCount={activeRowIndex.starts.length}
      />
    );
  }

  function computeTextRowKey(index: number) {
    return index;
  }
};

const TextRow: FC<TextRowProps> = (props) => {
  const { row } = props;
  return (
    <div
      className="preview-text min-h-6 px-4"
      style={{
        fontSize: PREVIEW_TEXT_FONT_SIZE,
        lineHeight: `${PREVIEW_TEXT_LINE_HEIGHT}px`,
      }}
    >
      {row.length === 0 ? " " : row}
    </div>
  );
};

const MEASURE_ROW_LIMIT = Math.ceil(
  (PREVIEW_PANEL_MAX_HEIGHT -
    PREVIEW_PANEL_BORDER_TOTAL -
    PREVIEW_PANEL_HEADER_HEIGHT -
    PREVIEW_TEXT_VERTICAL_PADDING) /
    PREVIEW_TEXT_LINE_HEIGHT,
);

/**
 * 复用可见行的排版。每行至少占一个行高，达到面板上限后无需测量剩余文本。
 */
const TextMeasure: FC<TextMeasureProps> = (props) => {
  const { text, textMode = "auto", canRender = true } = props;
  const renderedMode = resolveRenderedTextMode(text, null, textMode);

  if (canRender && renderedMode) {
    return (
      <div className="max-h-100 overflow-hidden px-4 py-2">
        <RenderedTextPreview format={renderedMode} text={text} />
      </div>
    );
  }

  const rows = buildTextPreviewRows(text, MEASURE_ROW_LIMIT);
  return (
    <div>
      <PreviewTextPadding />
      {rows.map((row, index) => {
        // biome-ignore lint/suspicious/noArrayIndexKey: 静态测量行没有交互状态
        return <TextRow key={index} row={row} />;
      })}
      <PreviewTextPadding />
    </div>
  );
};

export const PreviewTextMeasure = memo(TextMeasure);

interface TextModeControlsProps {
  mode: TextPreviewSelection;
  onChange?: (mode: TextPreviewSelection) => void;
}

const TEXT_MODE_OPTIONS: Array<{ mode: TextPreviewSelection; key: string }> = [
  { key: "auto", mode: "auto" },
  { key: "plainText", mode: "plainText" },
  { key: "markdown", mode: "markdown" },
  { key: "code", mode: "code" },
];

const TextModeControls: FC<TextModeControlsProps> = (props) => {
  const { mode, onChange } = props;
  const { t } = useTranslation("preview");

  return (
    <div className="border-ant-border-secondary rounded-1 flex items-center border p-0.5">
      {TEXT_MODE_OPTIONS.map((option) => {
        const selected = option.mode === mode;
        const selectMode = () => {
          onChange?.(option.mode);
        };

        return (
          <button
            aria-label={t(`textMode.${option.key}`)}
            aria-pressed={selected}
            className={cn(
              "rounded-0.5 border-0 px-1 py-0.5 text-xs",
              selected
                ? "bg-ant-fill-secondary text-ant-text"
                : "text-ant-secondary bg-transparent",
            )}
            key={option.mode}
            onClick={selectMode}
            type="button"
          >
            {t(`textMode.short.${option.key}`)}
          </button>
        );
      })}
    </div>
  );
};

function resolveRenderedTextMode(
  text: string,
  subKind: string | null,
  selection: TextPreviewSelection,
): Exclude<SavedClipFormat, "plainText"> | null {
  if (text.length > MAX_RENDERED_PREVIEW_CHARS) return null;
  if (selection === "plainText" || subKind !== null) return null;

  const mode = selection === "auto" ? detectTextPreviewMode(text) : selection;
  return mode === "plainText" ? null : mode;
}

/**
 * 图片预览：使用原图路径渲染，缺失时降级为空状态。
 */
const ImageViewer: FC<PayloadViewerProps> = (props) => {
  const { payload } = props;
  const { t } = useTranslation("preview");
  const imageWidth = payload.imageWidth ?? void 0;
  const imageHeight = payload.imageHeight ?? void 0;

  if (!payload.imagePath || !payload.imageExists) {
    return (
      <div className="flex min-h-24 items-center justify-center">
        <Empty
          description={t("empty.imageMissing")}
          image={Empty.PRESENTED_IMAGE_SIMPLE}
        />
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 items-center justify-center p-4">
      <AssetImage
        alt={t("image.alt")}
        className="h-auto max-h-full max-w-full object-contain"
        draggable={false}
        height={imageHeight}
        src={payload.imagePath}
        width={imageWidth}
      />
    </div>
  );
};

/**
 * 文件预览：虚拟列表展示路径、文件名、存在状态与基础大小。
 */
const FilesViewer: FC<PayloadViewerProps> = (props) => {
  const { payload } = props;
  const { t } = useTranslation("preview");

  if (payload.files.length === 0) {
    return (
      <div className="flex min-h-24 items-center justify-center">
        <Empty
          description={t("empty.files")}
          image={Empty.PRESENTED_IMAGE_SIMPLE}
        />
      </div>
    );
  }

  return <VirtuosoScroller>{renderFilesVirtuoso}</VirtuosoScroller>;

  function renderFilesVirtuoso(props: VirtuosoScrollerChildrenProps) {
    const { scrollerRef } = props;
    const components =
      payload.totalFiles > payload.files.length
        ? {
            Footer: renderFilesFooter,
            Header: PreviewFilesPadding,
          }
        : FILES_VIRTUOSO_COMPONENTS;

    return (
      <Virtuoso
        components={components}
        computeItemKey={computeFileRowKey}
        itemContent={renderFileRow}
        scrollerRef={scrollerRef}
        totalCount={payload.files.length}
      />
    );
  }

  function computeFileRowKey(index: number) {
    return payload.files[index]?.path ?? index;
  }

  function renderFileRow(index: number) {
    const file = payload.files[index];
    if (!file) return <div className="h-10" />;

    return (
      <div className="px-2">
        <FilePreviewRow file={file} />
      </div>
    );
  }

  function renderFilesFooter() {
    return (
      <div className="text-ant-secondary flex h-10 items-center px-4 text-xs">
        {t("file.shownCount", {
          shown: payload.files.length,
          total: payload.totalFiles,
        })}
      </div>
    );
  }
};

/**
 * 虚拟文本列表上下留白。
 */
function PreviewTextPadding() {
  return (
    <div
      data-preview-text-padding=""
      style={{ height: PREVIEW_TEXT_VERTICAL_PADDING / 2 }}
    />
  );
}

/**
 * 虚拟文件列表顶部留白。
 */
function PreviewFilesPadding() {
  return <div className="h-2" />;
}

/**
 * 文件 viewer 的单行展示。
 */
const FilePreviewRow: FC<FilePreviewRowProps> = (props) => {
  const { file } = props;
  const { t } = useTranslation("preview");
  const kindLabel = file.isDir ? t("file.folder") : t("file.item");
  const sizeLabel = file.size === null ? kindLabel : formatBytes(file.size);

  return (
    <div
      className={cn("rounded-1.5 flex min-h-10 items-center gap-2 px-2 py-1", {
        "opacity-50": !file.exists,
      })}
      title={file.path}
    >
      {file.iconPath ? (
        <AssetImage className="size-6 shrink-0" src={file.iconPath} />
      ) : (
        <i
          aria-hidden
          className="i-lucide:file text-ant-secondary size-5 shrink-0"
        />
      )}

      <div className="min-w-0 flex-1">
        <div
          className={cn("truncate text-xs", {
            "line-through": !file.exists,
          })}
        >
          {file.name}
        </div>
        <div className="text-ant-secondary truncate text-xs">
          {file.exists ? file.path : t("file.missingPath")}
        </div>
      </div>

      <span className="text-ant-secondary shrink-0 text-xs">{sizeLabel}</span>
    </div>
  );
};

/**
 * 生成 Content Viewer 标题。
 */
function previewTitle(
  t: TFunction<"preview">,
  payload: ClipboardPreviewPayload,
) {
  if (payload.kind === "files") {
    return t("title.files", { count: payload.totalFiles });
  }

  if (payload.kind === "image") {
    return t("title.image");
  }

  return t("title.text");
}

/**
 * 生成 Content Viewer 元信息。
 */
function previewMeta(
  t: TFunction<"preview">,
  payload: ClipboardPreviewPayload,
) {
  if (payload.kind === "files") {
    return t("meta.filesLoaded", { count: payload.files.length });
  }

  if (payload.kind === "image") {
    const dimensions =
      payload.imageWidth && payload.imageHeight
        ? `${payload.imageWidth} x ${payload.imageHeight}`
        : t("meta.unknownSize");
    const size = payload.size === null ? "" : ` · ${formatBytes(payload.size)}`;

    return `${dimensions}${size}`;
  }

  return t("meta.characters", {
    count: payload.size ?? payload.text?.length ?? 0,
  });
}

/**
 * 格式化字节大小为紧凑文本。
 */
function formatBytes(value: number) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let unitIndex = 0;

  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }

  const fractionDigits = unitIndex === 0 || size >= 10 ? 0 : 1;

  return `${size.toFixed(fractionDigits)} ${units[unitIndex]}`;
}
