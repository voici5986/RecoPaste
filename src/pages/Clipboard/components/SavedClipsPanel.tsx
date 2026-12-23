import { useDebounceFn, useEventListener, useMount, useUnmount } from "ahooks";
import { Empty, Input, type InputRef, Modal, Spin } from "antd";
import type { ChangeEvent, FC } from "react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Virtuoso } from "react-virtuoso";
import { deleteSavedClip, listSavedClips, runSavedClip } from "@/commands";
import CustomIconButton from "@/components/CustomIconButton";
import RenderedTextPreview from "@/components/RenderedTextPreview";
import Tooltip from "@/components/Tooltip";
import VirtuosoScroller, {
  type VirtuosoScrollerChildrenProps,
} from "@/components/VirtuosoScroller";
import { TAURI_EVENT } from "@/constants/events";
import { prepareClipboardWindowEditableFocus } from "@/hooks/useClipboardWindowEditableFocus";
import { useTauriListen } from "@/hooks/useTauriListen";
import type { KeyboardNavEventPayload } from "@/types/events";
import type { SavedClip, SavedClipUseAction } from "@/types/savedClip";
import { getModalApi } from "@/utils/feedback";
import { log } from "@/utils/log";
import { MAX_RENDERED_PREVIEW_CHARS } from "@/utils/textPreviewMode";
import SavedClipEditor from "./SavedClipEditor";

interface SavedClipsPanelProps {
  onClose: () => void;
}

/**
 * 覆盖剪贴板历史的收藏片段与模板面板。
 */
const SavedClipsPanel: FC<SavedClipsPanelProps> = (props) => {
  const { onClose } = props;
  const { t } = useTranslation("clipboard");
  const [clips, setClips] = useState<SavedClip[]>([]);
  const [keyword, setKeyword] = useState("");
  const [loading, setLoading] = useState(true);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingClip, setEditingClip] = useState<SavedClip | null>(null);
  const [templateClip, setTemplateClip] = useState<SavedClip | null>(null);
  const [templateAction, setTemplateAction] =
    useState<SavedClipUseAction>("paste");
  const searchRef = useRef<InputRef>(null);
  const queryRef = useRef("");
  const requestIdRef = useRef(0);
  const deleteDialogRef = useRef<{ destroy: () => void } | null>(null);

  /**
   * 输入和后台更新共用请求序号，过期响应不能修改列表或结束新查询的加载状态。
   */
  const loadClips = async () => {
    const requestId = ++requestIdRef.current;
    setLoading(true);

    try {
      const results = await listSavedClips(queryRef.current);
      if (requestId === requestIdRef.current) setClips(results);
    } catch {
      // 命令包装层已记录并提示查询错误。
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  };

  const { run: scheduleLoad, cancel: cancelLoad } = useDebounceFn(loadClips, {
    wait: 120,
  });

  const focusSavedClipSearch = async () => {
    try {
      await prepareClipboardWindowEditableFocus();
      const input = searchRef.current?.input;
      if (!input || !document.contains(input)) return;

      input.focus();
    } catch {
      // Keep the panel usable with pointer input if native focus handoff fails.
    }
  };

  useMount(() => {
    void loadClips();
    void focusSavedClipSearch();
  });

  useUnmount(() => {
    requestIdRef.current += 1;
    deleteDialogRef.current?.destroy();
  });

  const closeIfTopmost = (event?: KeyboardEvent) => {
    if (editorOpen || templateClip || deleteDialogRef.current) return;

    event?.preventDefault();
    onClose();
  };

  const handleEscape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing)
      return;

    closeIfTopmost(event);
  };

  useEventListener("keydown", handleEscape);

  useTauriListen<KeyboardNavEventPayload>(TAURI_EVENT.KEYBOARD_NAV, (event) => {
    const { type, key } = event.payload;
    if (type === "keydown" && key === "Escape") closeIfTopmost();
  });

  const handleClipsUpdated = () => {
    cancelLoad();
    void loadClips();
  };

  useTauriListen(TAURI_EVENT.SAVED_CLIPS_UPDATED, handleClipsUpdated);

  const openNewClipEditor = () => {
    setEditingClip(null);
    setEditorOpen(true);
  };

  const openClipEditor = (clip: SavedClip) => {
    setEditingClip(clip);
    setEditorOpen(true);
  };

  const closeEditor = () => {
    setEditorOpen(false);
  };

  const handleDelete = (clip: SavedClip) => {
    if (deleteDialogRef.current) return;

    deleteDialogRef.current = getModalApi().confirm({
      afterClose: () => {
        deleteDialogRef.current = null;
      },
      cancelText: t("savedClips.cancel"),
      content: t("savedClips.deleteDescription", { name: clip.name }),
      okButtonProps: { danger: true },
      okText: t("savedClips.delete"),
      onOk: async () => {
        await deleteSavedClip(clip.id);
      },
      title: t("savedClips.deleteTitle"),
    });
  };

  const handleUse = async (clip: SavedClip, action: SavedClipUseAction) => {
    if (clip.templateVariables.length > 0) {
      setTemplateClip(clip);
      setTemplateAction(action);
      return;
    }

    try {
      await runSavedClip({ action, id: clip.id, values: {} });
    } catch {
      // 命令包装层已提示复制或粘贴失败。
    }
  };

  const handleTemplateSubmit = async (values: Record<string, string>) => {
    if (!templateClip) return;

    await runSavedClip({ action: templateAction, id: templateClip.id, values });
    setTemplateClip(null);
  };

  const handleCloseTemplate = () => {
    setTemplateClip(null);
  };

  const handleSearchChange = (event: ChangeEvent<HTMLInputElement>) => {
    const value = event.target.value;
    const query = value.trim();
    setKeyword(value);
    if (query === queryRef.current) return;

    queryRef.current = query;
    requestIdRef.current += 1;
    setClips([]);
    setLoading(true);
    scheduleLoad();
  };

  return (
    <div className="bg-ant-container fixed inset-0 z-30 flex min-h-0 flex-col p-3">
      <div className="flex h-8 shrink-0 items-center justify-between gap-2">
        <div className="text-base font-semibold">{t("savedClips.title")}</div>
        <div className="flex items-center gap-1">
          <Tooltip title={t("savedClips.create")}>
            <CustomIconButton
              aria-label={t("savedClips.create")}
              icon={<i aria-hidden="true" className="i-lucide:plus size-4" />}
              onClick={openNewClipEditor}
              size="small"
              type="text"
            />
          </Tooltip>
          <Tooltip title={t("savedClips.close")}>
            <CustomIconButton
              aria-label={t("savedClips.close")}
              icon={<i aria-hidden="true" className="i-lucide:x size-4" />}
              onClick={onClose}
              size="small"
              type="text"
            />
          </Tooltip>
        </div>
      </div>

      <Input
        allowClear
        className="mt-2 shrink-0"
        onChange={handleSearchChange}
        placeholder={t("savedClips.searchPlaceholder")}
        ref={searchRef}
        size="small"
        value={keyword}
      />

      <div className="mt-2 min-h-0 flex-1">
        {loading && clips.length === 0 ? (
          <div className="flex h-32 items-center justify-center">
            <Spin size="small" />
          </div>
        ) : clips.length === 0 ? (
          <Empty
            className="mt-12"
            description={
              keyword ? t("savedClips.noSearchResults") : t("savedClips.empty")
            }
            image={Empty.PRESENTED_IMAGE_SIMPLE}
          />
        ) : (
          <VirtuosoScroller>{renderSavedClips}</VirtuosoScroller>
        )}
      </div>

      <SavedClipEditor
        clip={editingClip}
        onCancel={closeEditor}
        onSaved={closeEditor}
        open={editorOpen}
      />

      <TemplateValuesModal
        action={templateAction}
        clip={templateClip}
        key={templateClip?.id ?? "none"}
        onCancel={handleCloseTemplate}
        onSubmit={handleTemplateSubmit}
      />
    </div>
  );

  function renderSavedClips(props: VirtuosoScrollerChildrenProps) {
    return (
      <Virtuoso
        computeItemKey={computeSavedClipKey}
        data={clips}
        itemContent={renderSavedClip}
        scrollerRef={props.scrollerRef}
      />
    );
  }

  function computeSavedClipKey(_index: number, clip: SavedClip) {
    return clip.id;
  }

  function renderSavedClip(_index: number, clip: SavedClip) {
    return (
      <div className="pb-2">
        <SavedClipRow
          clip={clip}
          onDelete={handleDelete}
          onEdit={openClipEditor}
          onUse={handleUse}
        />
      </div>
    );
  }
};

interface SavedClipRowProps {
  clip: SavedClip;
  onDelete: (clip: SavedClip) => void;
  onEdit: (clip: SavedClip) => void;
  onUse: (clip: SavedClip, action: SavedClipUseAction) => Promise<void>;
}

const SavedClipRow: FC<SavedClipRowProps> = (props) => {
  const { clip, onDelete, onEdit, onUse } = props;
  const { t } = useTranslation("clipboard");
  const format =
    clip.format === "plainText" ||
    clip.content.length > MAX_RENDERED_PREVIEW_CHARS
      ? null
      : clip.format;

  const copy = () => {
    void onUse(clip, "copy");
  };
  const paste = () => {
    void onUse(clip, "paste");
  };
  const edit = () => {
    onEdit(clip);
  };
  const requestDelete = () => {
    onDelete(clip);
  };

  return (
    <article className="rounded-2 border-ant-border-secondary min-w-0 border p-2">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-sm font-medium">{clip.name}</div>
          <div className="text-ant-secondary flex items-center gap-1 text-xs">
            <span>{t(`savedClips.formats.${clip.format}`)}</span>
            {clip.isSensitive ? (
              <span className="text-ant-warning">
                · {t("savedClips.sensitive")}
              </span>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <Tooltip title={t("savedClips.copy")}>
            <CustomIconButton
              aria-label={t("savedClips.copy")}
              icon={<i aria-hidden="true" className="i-lucide:copy size-3.5" />}
              onClick={copy}
              size="small"
              type="text"
            />
          </Tooltip>
          <Tooltip title={t("savedClips.paste")}>
            <CustomIconButton
              aria-label={t("savedClips.paste")}
              icon={
                <i
                  aria-hidden="true"
                  className="i-lucide:corner-down-left size-3.5"
                />
              }
              onClick={paste}
              size="small"
              type="text"
            />
          </Tooltip>
          <Tooltip title={t("savedClips.edit")}>
            <CustomIconButton
              aria-label={t("savedClips.edit")}
              icon={
                <i aria-hidden="true" className="i-lucide:pencil size-3.5" />
              }
              onClick={edit}
              size="small"
              type="text"
            />
          </Tooltip>
          <Tooltip title={t("savedClips.delete")}>
            <CustomIconButton
              aria-label={t("savedClips.delete")}
              icon={
                <i aria-hidden="true" className="i-lucide:trash-2 size-3.5" />
              }
              onClick={requestDelete}
              size="small"
              type="text"
            />
          </Tooltip>
        </div>
      </div>

      {clip.isSensitive ? (
        <div className="text-ant-secondary rounded-1.5 bg-ant-fill-quaternary mt-2 px-2 py-1 text-xs">
          {t("savedClips.sensitivePreview")}
        </div>
      ) : format ? (
        <RenderedTextPreview
          compact
          format={format}
          language={clip.language}
          text={clip.content}
        />
      ) : (
        <div className="text-ant-secondary mt-2 max-h-16 overflow-hidden text-xs whitespace-pre-wrap">
          {clip.content.slice(0, 512)}
          {clip.content.length > 512 ? "…" : ""}
        </div>
      )}
    </article>
  );
};

interface TemplateValuesModalProps {
  action: SavedClipUseAction;
  clip: SavedClip | null;
  onCancel: () => void;
  onSubmit: (values: Record<string, string>) => Promise<void>;
}

const TemplateValuesModal: FC<TemplateValuesModalProps> = (props) => {
  const { action, clip, onCancel, onSubmit } = props;
  const { t } = useTranslation("clipboard");
  const [values, setValues] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const handleValueChange = (event: ChangeEvent<HTMLInputElement>) => {
    const { name, value } = event.target;
    setValues((current) => {
      return { ...current, [name]: value };
    });
  };

  const handleSubmit = async () => {
    if (!clip) return;

    setSubmitting(true);
    try {
      await onSubmit(values);
    } catch (error) {
      log.warn("use saved clip template failed", error);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      cancelText={t("savedClips.cancel")}
      confirmLoading={submitting}
      destroyOnHidden
      okText={t(`savedClips.${action}`)}
      onCancel={onCancel}
      onOk={handleSubmit}
      open={clip !== null}
      title={t("savedClips.templateTitle", { name: clip?.name ?? "" })}
      width={332}
    >
      <div className="flex flex-col gap-2">
        {clip?.templateVariables.map((name) => {
          return (
            <label
              className="flex flex-col gap-1 text-xs"
              htmlFor={`saved-clip-variable-${name}`}
              key={name}
            >
              <span>{name}</span>
              <Input
                autoFocus={name === clip.templateVariables[0]}
                id={`saved-clip-variable-${name}`}
                name={name}
                onChange={handleValueChange}
                value={values[name] ?? ""}
              />
            </label>
          );
        })}
      </div>
    </Modal>
  );
};

export default SavedClipsPanel;
