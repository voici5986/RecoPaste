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
import { PREVIEW_TEXT_STATE } from "@/constants/preview";
import { cn } from "@/utils/cn";
import type {
  TextPreviewFallback,
  TextPreviewMode,
  TextPreviewSelection,
} from "@/utils/textPreviewMode";
import {
  PREVIEW_PANEL_BORDER_TOTAL,
  PREVIEW_PANEL_HEADER_HEIGHT,
  PREVIEW_TEXT_FONT_SIZE,
  PREVIEW_TEXT_LINE_HEIGHT,
  PREVIEW_TEXT_VERTICAL_PADDING,
} from "../constants";
import type { TextPresentation } from "../textPresentation";
import {
  buildTextPreviewRowIndex,
  buildTextPreviewRows,
  getTextPreviewRow,
} from "../textRows";

export interface PreviewContentProps {
  payload: ClipboardPreviewPayload | null;
  textMode: TextPreviewMode;
  onRenderFailure?: (reason: TextPreviewFallback) => void;
}

export interface PreviewHeaderProps {
  payload: ClipboardPreviewPayload | null;
  presentation: TextPresentation | null;
  onTextModeChange?: (mode: TextPreviewSelection) => void;
  compact: boolean;
  loading: boolean;
}

interface PayloadViewerProps {
  payload: ClipboardPreviewPayload;
}

interface TextRowProps {
  row: string;
}

interface TextMeasureProps {
  maxPanelHeight: number;
  text: string;
  textMode: TextPreviewMode;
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
  const { payload, presentation, onTextModeChange, compact, loading } = props;
  const { t } = useTranslation(["preview", "clipboard"]);
  const title = payload
    ? previewTitle(t, payload, presentation)
    : t(loading ? "title.loading" : "title.unavailable");
  const meta = payload
    ? previewMeta(t, payload, presentation)
    : t("meta.contentViewer");
  const typeKey = payload ? (payload.subKind ?? payload.kind) : null;
  const typeLabel = typeKey ? t(`clipboard:types.${typeKey}`) : "";
  const source = payload?.kind === "text" && payload.subKind && (
    <span
      className="text-ant-secondary shrink-0 text-xs"
      title={t("meta.source", { type: typeLabel })}
    >
      {typeLabel}
    </span>
  );
  const short = compact && !!presentation?.selection;
  const displayTitle = short ? t(`title.short.${presentation.mode}`) : title;
  const notice = presentation?.notice;
  const displayMeta =
    short && payload ? previewMeta(t, payload, presentation, true) : meta;

  return (
    <div
      className={cn(
        "border-ant-border flex h-12 shrink-0 items-center justify-between border-b",
        {
          "gap-1 px-2": short,
          "gap-2 px-3": !short,
        },
      )}
    >
      <div className="min-w-0">
        <div className="flex items-baseline gap-1.5">
          <span className="truncate text-sm font-medium" title={title}>
            {displayTitle}
          </span>
          {notice && source}
        </div>
        <div className="text-ant-secondary flex min-w-0 items-center gap-1.5 text-xs">
          {!notice && source}
          {!notice && source && meta && <span aria-hidden>·</span>}
          <span className="truncate" title={meta}>
            {displayMeta}
          </span>
        </div>
      </div>

      {onTextModeChange && presentation?.selection && (
        <TextModeControls
          compact={compact}
          mode={presentation.selection}
          onChange={onTextModeChange}
        />
      )}
      {payload && payload.kind !== "text" && (
        <span className="rounded-1 bg-ant-fill-secondary text-ant-secondary shrink-0 px-2 py-0.5 text-xs">
          {typeLabel}
        </span>
      )}
    </div>
  );
};

export const PreviewHeader = memo(PreviewHeaderComponent);

/**
 * 按 payload kind 分发到基础 viewer。
 */
const PreviewContentComponent: FC<PreviewContentProps> = (props) => {
  const { payload, textMode, onRenderFailure } = props;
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

  return (
    <TextViewer
      onRenderFailure={onRenderFailure}
      payload={payload}
      textMode={textMode}
    />
  );
};

export const PreviewContent = memo(PreviewContentComponent);

/**
 * 文本预览与测量共用已确定的视图，只有原文建立虚拟行索引。
 */
const TextViewer: FC<PreviewContentProps & PayloadViewerProps> = (props) => {
  const { payload, textMode, onRenderFailure } = props;
  const { t } = useTranslation("preview");
  const text = payload.text ?? "";
  const rowIndex = useMemo(() => {
    return textMode === "plainText" ? buildTextPreviewRowIndex(text) : null;
  }, [textMode, text]);

  if (text.length === 0) {
    return (
      <div className="flex min-h-24 items-center justify-center">
        <Empty
          description={t(
            payload.textState === PREVIEW_TEXT_STATE.MISSING ||
              payload.text === null
              ? "empty.noPlainText"
              : "empty.text",
          )}
          image={Empty.PRESENTED_IMAGE_SIMPLE}
        />
      </div>
    );
  }

  if (textMode !== "plainText") {
    return (
      <ScrollArea className="h-full min-h-0" contentClassName="px-4 py-2">
        <RenderedTextPreview
          format={textMode}
          onRenderFailure={onRenderFailure}
          text={text}
        />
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

/**
 * 复用可见行的排版。每行至少占一个行高，达到面板上限后无需测量剩余文本。
 */
const TextMeasure: FC<TextMeasureProps> = (props) => {
  const { maxPanelHeight, text, textMode } = props;
  const bodyHeight = Math.max(
    1,
    maxPanelHeight - PREVIEW_PANEL_HEADER_HEIGHT - PREVIEW_PANEL_BORDER_TOTAL,
  );

  if (textMode !== "plainText") {
    return (
      <div
        className="overflow-hidden px-4 py-2"
        style={{ maxHeight: bodyHeight }}
      >
        <RenderedTextPreview format={textMode} text={text} />
      </div>
    );
  }

  const rowLimit = Math.max(
    1,
    Math.ceil(
      (bodyHeight - PREVIEW_TEXT_VERTICAL_PADDING) / PREVIEW_TEXT_LINE_HEIGHT,
    ),
  );
  const rows = buildTextPreviewRows(text, rowLimit);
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
  compact: boolean;
  mode: TextPreviewSelection;
  onChange: (mode: TextPreviewSelection) => void;
}

const TEXT_MODE_OPTIONS = ["auto", "plainText", "markdown", "code"] as const;

const TextModeControls: FC<TextModeControlsProps> = (props) => {
  const { compact, mode, onChange } = props;
  const { t } = useTranslation("preview");

  return (
    <div className="bg-ant-fill-tertiary rounded-1.5 flex shrink-0 items-center gap-0.5 p-0.5">
      {TEXT_MODE_OPTIONS.map((option) => {
        const selected = option === mode;
        const label = t(`textMode.${option}`);
        const selectMode = () => {
          onChange(option);
        };

        return (
          <button
            aria-label={label}
            aria-pressed={selected}
            className={cn(
              "rounded-1 focus-visible:ring-ant-primary h-6 cursor-pointer border-0 text-xs whitespace-nowrap transition-colors focus-visible:ring-1 motion-reduce:transition-none",
              {
                "bg-ant-container text-ant-primary font-medium shadow-sm":
                  selected,
                "px-1": compact,
                "px-1.5": !compact,
                "text-ant-secondary hover:text-ant-text hover:bg-ant-fill-tertiary bg-transparent":
                  !selected,
              },
            )}
            key={option}
            onClick={selectMode}
            title={label}
            type="button"
          >
            {t(`textMode.short.${option}`)}
          </button>
        );
      })}
    </div>
  );
};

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
  presentation: TextPresentation | null,
) {
  if (payload.kind === "files") {
    return t("title.files", { count: payload.totalFiles });
  }

  if (payload.kind === "image") {
    return t("title.image");
  }

  if (presentation?.mode === "markdown") return t("title.markdown");
  if (presentation?.mode === "code") return t("title.code");

  return t("title.text");
}

/**
 * 生成 Content Viewer 元信息。
 */
function previewMeta(
  t: TFunction<"preview">,
  payload: ClipboardPreviewPayload,
  presentation: TextPresentation | null,
  compact = false,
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

  const notice = presentation?.notice;
  if (
    compact &&
    (notice === "formatFailed" ||
      notice === "noHighlight" ||
      notice === "tooComplex")
  ) {
    return t(`meta.short.${notice}`);
  }
  if (notice) return t(`meta.${notice}`);
  if (payload.textCharCount === null) return "";

  return t(compact ? "meta.short.characters" : "meta.characters", {
    count: payload.textCharCount,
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
