import { Empty, Spin } from "antd";
import type {
  FC,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from "react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { useSnapshot } from "valtio";
import {
  deleteClipboardItem,
  hideWindow,
  listClipboardGroups,
  openClipboardItemLink,
  pasteClipboardItem,
  reservePasteTarget,
  revealClipboardItem,
  saveClipboardImageToFile,
  toggleClipboardItemFavorite,
  toggleClipboardItemPinned,
  updateClipboardItemGroup,
  writeToClipboard,
} from "@/commands";
import VirtuosoScroller, {
  type VirtuosoScrollerChildrenProps,
} from "@/components/VirtuosoScroller";
import { TAURI_EVENT } from "@/constants/events";
import { buildItemActionLabels } from "@/constants/itemActions";
import {
  parseWindowOpenGroupId,
  WINDOW_OPEN_SELECTION_ALL,
  WINDOW_OPEN_SELECTION_PRESERVE,
} from "@/constants/windowOpenSelection";
import { WINDOW_LABEL } from "@/constants/windows";
import { useClipboardItems } from "@/hooks/useClipboardItems";
import { useFirstVisibleMetric } from "@/hooks/useFirstVisibleMetric";
import { useKeyboardEvent } from "@/hooks/useKeyboardEvent";
import { useTauriListen } from "@/hooks/useTauriListen";
import { useWindowLifecycle } from "@/hooks/useWindowLifecycle";
import { clipboardStatsState } from "@/stores/clipboardStats";
import { clipboardViewState } from "@/stores/clipboardView";
import { clipboardWindowState } from "@/stores/clipboardWindow";
import { settingsState } from "@/stores/settings";
import { windowLifecycleState } from "@/stores/windowLifecycle";
import type {
  ClipboardAction,
  ClipboardGroupRecord,
  ClipboardItem,
  ClipboardKind,
} from "@/types/clipboard";
import type { ItemAction } from "@/types/settings";
import {
  canDeleteClipboardItem,
  requiresClipboardItemDeleteConfirmation,
} from "@/utils/clipboardItemDeletion";
import { cn } from "@/utils/cn";
import {
  isSpaceKey,
  useClipboardPreviewController,
} from "../hooks/useClipboardPreviewController";
import {
  ClipboardListPlaceholder,
  ClipboardTopItemList,
} from "./ClipboardListPrimitives";
import ClipboardCard from "./cards/ClipboardCard";
import {
  computeItemKey,
  countLeadingPinnedItems,
  getAllowedClipboardActions,
  getAllowedItemActions,
  getCurrentGroupName,
  getEmptyDescription,
  getNextKeyboardIndex,
  getOpenClipboardAction,
  getSelectedIdAfterDelete,
  shouldRefreshCurrentGroup,
  shouldRefreshDeduplicatedClipboardItem,
} from "./listUtils";
import NoteModal from "./NoteModal";

/** 前 10 项的快捷键：index 0-8 对应 1-9，index 9 对应 0 */
const KEY_HINTS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"];

interface ClipboardUpdatedPayload {
  cleanup?: number;
  deduplicated?: boolean;
  id?: string;
  imported?: boolean;
  kind?: ClipboardKind;
}

interface ClipboardMenuActionPayload {
  action: ClipboardAction;
  groupId?: string;
  itemId: string;
}

/**
 * 所有列表粘贴入口都在此结束已由命令层提示的失败，避免事件处理产生未捕获的拒绝。
 */
async function pasteHistoryItem(
  id: string,
  plain: boolean,
  targetSequence?: number,
) {
  try {
    await pasteClipboardItem(id, plain, targetSequence);
  } catch {
    // 目标应用切换或关闭时保留列表，供用户重试。
  }
}

/**
 * 剪贴板历史列表：虚拟滚动 + 分类型卡片 + 可视范围分页加载，
 * 跟随关键词检索，并在快速粘贴时等待已防抖的当前结果。
 */
const List: FC = () => {
  const { t } = useTranslation("clipboard");
  const lifecycle = useWindowLifecycle();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [firstVisibleIndex, setFirstVisibleIndex] = useState(0);
  const [isModifierPressed, setIsModifierPressed] = useState(false);
  const [queryKeyword, setQueryKeyword] = useState(clipboardViewState.keyword);
  const [customGroups, setCustomGroups] = useState<ClipboardGroupRecord[]>([]);
  const [noteTarget, setNoteTarget] = useState<ClipboardItem | null>(null);
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const isAtTopRef = useRef(true);
  const itemElementMapRef = useRef(new Map<string, HTMLDivElement>());
  const closePreviewRef = useRef<(reason: string) => void>(() => {});
  const displaySettingsMountedRef = useRef(false);
  const keywordRef = useRef("");
  const pendingKeyboardTargetRef = useRef<{
    index: number;
    total: number;
  } | null>(null);
  const pendingQuickPasteRef = useRef<{
    queryKey: string;
    keyword: string;
    plain: boolean;
    target: Promise<number | null>;
    submitting: boolean;
  } | null>(null);
  const reloadCurrentRangeRef = useRef<(refreshTotal?: boolean) => void>(
    () => {},
  );
  const deferredReloadRef = useRef(false);
  const deferredRefreshTotalRef = useRef(false);
  const pendingGroupsReloadRef = useRef(true);
  const observedNonRetryFailureVersionRef = useRef(0);
  const previousVisibilityRef = useRef(lifecycle.visible);

  const snapshot = useSnapshot(clipboardViewState);
  const { savedClipsOpen } = useSnapshot(clipboardWindowState);
  const settings = useSnapshot(settingsState);
  const { category, keyword, groupId, range } = snapshot;
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQueryKeyword(keyword);
    }, 120);

    return () => {
      window.clearTimeout(timer);
    };
  }, [keyword]);
  const autoPaste = settings.clipboard.content.autoPaste;
  const middleClick = settings.clipboard.content.middleClick;
  const display = settings.clipboard.display;
  const redactSecrets = settings.clipboard.sensitive.redactSecrets;
  const quickActions = settings.clipboard.content.itemActions;
  const contentSettings = settings.clipboard.content;
  const { fileMaxCount } = display;
  const showOriginalPreview = settings.clipboard.content.showOriginalPreview;
  const quickActionLabels = buildItemActionLabels(t);
  const currentGroupName = getCurrentGroupName(customGroups, groupId);

  const {
    cacheValid,
    findItemById,
    getItem,
    getItemIndexById,
    invalidateItems,
    invalidateTotal,
    queryReady,
    fetching,
    hasFetchFailure,
    hasPendingRefresh,
    loadRange,
    loadedInitial,
    loading,
    nonRetryFailureVersion,
    patchItemById,
    reload,
    reloadCurrentRange,
    retryFailedRanges,
    removeItemById,
    total,
    totalValid,
  } = useClipboardItems(
    {
      favorite: range === "favorite" ? true : void 0,
      groupId: groupId ?? void 0,
      keyword: queryKeyword,
      kind: category ?? void 0,
    },
    !lifecycle.visible && lifecycle.phase !== "hiddenWarm",
  );
  const topItemCount = countLeadingPinnedItems(getItem);
  const firstItem = getItem(firstVisibleIndex);
  const firstRow = useFirstVisibleMetric({
    empty: total === 0,
    hasFirstItem: Boolean(firstItem),
    ready: queryReady && loadedInitial,
    visible: lifecycle.visible,
  });
  const {
    closeHoverPreviewForScroll,
    closePreview,
    handleItemPointerEnter,
    handleItemPointerLeave,
    handleItemPointerMove,
    handleKeyboardPreviewMove,
    handlePreviewAreaPointerLeave,
    handlePreviewSpaceDown,
    previewSession,
  } = useClipboardPreviewController({
    getActiveItem,
    itemElementMapRef,
    onHoverSelect: selectItem,
  });
  closePreviewRef.current = closePreview;
  reloadCurrentRangeRef.current = reloadCurrentRange;

  useEffect(() => {
    if (!savedClipsOpen) return;

    pendingKeyboardTargetRef.current = null;
    pendingQuickPasteRef.current = null;
    setIsModifierPressed(false);
    closePreviewRef.current("savedClipsOpen");
  }, [savedClipsOpen]);

  // 把 Rust 返回的同过滤下精确总数同步给 Footer（共享 store）。
  useEffect(() => {
    if (!loadedInitial || !totalValid) {
      clipboardStatsState.total = null;
      return;
    }

    clipboardStatsState.total = total;
  }, [loadedInitial, total, totalValid]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: snapshot 作查询变化触发器
  useEffect(() => {
    pendingKeyboardTargetRef.current = null;
    if (
      pendingQuickPasteRef.current?.queryKey !==
      buildQuickPasteQueryKey({ category, groupId, keyword, range })
    ) {
      pendingQuickPasteRef.current = null;
    }
    setSelectedId(null);
    clipboardStatsState.total = null;
    if (keywordRef.current !== keyword) keywordRef.current = keyword;
    deferredReloadRef.current = false;
    deferredRefreshTotalRef.current = false;
    closePreview("filterChange");
  }, [snapshot]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 仅按影响列表 payload 的展示设置触发重拉，函数引用用 ref 读取最新值
  useEffect(() => {
    if (!displaySettingsMountedRef.current) {
      displaySettingsMountedRef.current = true;
      return;
    }

    if (!windowLifecycleState.visible) {
      reloadCurrentRangeRef.current();
      return;
    }

    closePreviewRef.current("displaySettingChange");
    pendingKeyboardTargetRef.current = null;
    reloadCurrentRangeRef.current();
  }, [fileMaxCount, redactSecrets]);

  /**
   * 从 Rust 拉取自定义分组，用于空状态展示当前分组名称。
   */
  const loadGroups = async () => {
    const groups = await listClipboardGroups();

    setCustomGroups(groups);
  };

  /**
   * 自定义分组变化后同步刷新空状态文案可用的分组名。
   */
  const handleGroupsUpdated = () => {
    if (!windowLifecycleState.visible) {
      pendingGroupsReloadRef.current = true;
      return;
    }

    void loadGroups();
  };

  useTauriListen(TAURI_EVENT.CLIPBOARD_GROUPS_UPDATED, handleGroupsUpdated);

  /**
   * 收到剪贴板更新：显示时仅在列表位于顶部时刷新，避免打断当前浏览位置；
   * 隐藏时刷新当前范围，为下次显示预热缓存。
   * 用 ref 读取最新滚动位置，规避闭包陷旧值（事件订阅只挂载一次）。
   */
  const handleClipboardUpdated = (payload: ClipboardUpdatedPayload) => {
    if (payload.cleanup !== void 0) {
      if (windowLifecycleState.visible) {
        closePreview("cleanup");
        setSelectedId(null);
      }
      deferredReloadRef.current = false;
      // cleanup 是全局删除数，当前筛选总数只能由下一次精确查询校正。
      requestReloadAtTop();
      return;
    }

    if (payload.imported) {
      if (windowLifecycleState.visible) {
        closePreview("backupImport");
        setSelectedId(null);
      }
      requestReloadAtTop();
      return;
    }

    if (payload.deduplicated) {
      // 复用会改变排序；收藏与自定义组也需刷新，但成员总数保持有效。
      if (
        !shouldRefreshDeduplicatedClipboardItem(
          clipboardViewState.range,
          clipboardViewState.category,
          clipboardViewState.groupId,
          payload.kind,
        )
      ) {
        return;
      }

      if (windowLifecycleState.visible && !isAtTopRef.current) {
        invalidateItems();
      }
      requestReloadAtTop(false);
      return;
    }

    if (
      !shouldRefreshCurrentGroup(
        clipboardViewState.range,
        clipboardViewState.category,
        clipboardViewState.groupId,
        payload.kind,
      )
    ) {
      return;
    }

    requestReloadAtTop();
  };

  useTauriListen<ClipboardUpdatedPayload>(
    TAURI_EVENT.CLIPBOARD_UPDATED,
    (event) => {
      handleClipboardUpdated(event.payload);
    },
  );

  /**
   * 显示时按偏好重置分组与滚动位置；隐藏期由剪贴板事件更新列表缓存。
   */
  const handleWindowShown = () => {
    pendingKeyboardTargetRef.current = null;
    deferredReloadRef.current = false;
    deferredRefreshTotalRef.current = false;
    if (pendingGroupsReloadRef.current) {
      pendingGroupsReloadRef.current = false;
      void loadGroups();
    }

    const {
      scrollToTopOnOpen,
      selectCategoryOnOpen,
      selectGroupOnOpen,
      selectRangeOnOpen,
    } = settings.clipboard.window;
    const shouldResetSelection =
      selectRangeOnOpen !== WINDOW_OPEN_SELECTION_PRESERVE ||
      selectCategoryOnOpen !== WINDOW_OPEN_SELECTION_PRESERVE ||
      selectGroupOnOpen !== WINDOW_OPEN_SELECTION_PRESERVE;
    if (!scrollToTopOnOpen && !shouldResetSelection) return;

    closePreview("windowOpenReset");

    if (selectRangeOnOpen !== WINDOW_OPEN_SELECTION_PRESERVE) {
      clipboardViewState.range = selectRangeOnOpen;
    }

    if (selectCategoryOnOpen === WINDOW_OPEN_SELECTION_ALL) {
      clipboardViewState.category = null;
    } else if (selectCategoryOnOpen !== WINDOW_OPEN_SELECTION_PRESERVE) {
      clipboardViewState.category = selectCategoryOnOpen;
    }

    const openGroupId = parseWindowOpenGroupId(selectGroupOnOpen);
    if (selectGroupOnOpen === WINDOW_OPEN_SELECTION_ALL) {
      clipboardViewState.groupId = null;
    } else if (openGroupId) {
      clipboardViewState.groupId = openGroupId;
    }

    if (!scrollToTopOnOpen) return;

    setSelectedId(null);
    virtuosoRef.current?.scrollToIndex({ behavior: "auto", index: 0 });
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在窗口恢复 visible 时应用打开偏好，使用当前 render 的处理函数
  useEffect(() => {
    const wasVisible = previousVisibilityRef.current;
    previousVisibilityRef.current = lifecycle.visible;
    pendingKeyboardTargetRef.current = null;
    if (!lifecycle.visible) {
      pendingQuickPasteRef.current = null;
      if (!deferredReloadRef.current) return;

      const refreshTotal = deferredRefreshTotalRef.current;
      deferredReloadRef.current = false;
      deferredRefreshTotalRef.current = false;
      reloadCurrentRangeRef.current(refreshTotal);
      return;
    }

    handleWindowShown();
    if (
      !wasVisible &&
      !fetching &&
      !hasPendingRefresh &&
      (hasFetchFailure || !cacheValid || !totalValid) &&
      !deferredReloadRef.current
    ) {
      observedNonRetryFailureVersionRef.current = nonRetryFailureVersion;
      reloadCurrentRangeRef.current();
    }
  }, [lifecycle.visible]);

  // 普通查询失败触发一轮失败范围重试；重试失败不会递归，后续普通失败仍可再次重试。
  useEffect(() => {
    if (!lifecycle.visible || deferredReloadRef.current || fetching) return;

    if (hasPendingRefresh) {
      observedNonRetryFailureVersionRef.current = nonRetryFailureVersion;
      reloadCurrentRange();
      return;
    }

    if (!hasFetchFailure) {
      observedNonRetryFailureVersionRef.current = nonRetryFailureVersion;
      return;
    }

    if (nonRetryFailureVersion <= observedNonRetryFailureVersionRef.current) {
      return;
    }

    observedNonRetryFailureVersionRef.current = nonRetryFailureVersion;
    retryFailedRanges();
  }, [
    fetching,
    hasFetchFailure,
    hasPendingRefresh,
    lifecycle.visible,
    nonRetryFailureVersion,
    reloadCurrentRange,
    retryFailedRanges,
  ]);

  // 分页提交后消费最新目标；查询与窗口重置效果会先清理无效目标。
  useEffect(() => {
    const target = pendingKeyboardTargetRef.current;
    if (!target) return;

    if (
      !windowLifecycleState.visible ||
      target.total !== total ||
      target.index < 0 ||
      target.index >= total
    ) {
      pendingKeyboardTargetRef.current = null;
      return;
    }

    const item = getItem(target.index);
    if (!item) return;

    pendingKeyboardTargetRef.current = null;
    setSelectedId(item.id);
    virtuosoRef.current?.scrollIntoView({
      behavior: "smooth",
      index: target.index,
    });
    handleKeyboardPreviewMove(item);
  }, [getItem, handleKeyboardPreviewMove, total]);

  useEffect(() => {
    const pending = pendingQuickPasteRef.current;
    if (!pending) return;
    if (clipboardWindowState.savedClipsOpen || pending.keyword !== keyword) {
      pendingQuickPasteRef.current = null;
      return;
    }
    if (queryKeyword !== pending.keyword) return;
    if (hasFetchFailure && !fetching && !queryReady) {
      pendingQuickPasteRef.current = null;
      return;
    }
    if (!queryReady || fetching || pending.submitting) return;

    const item = pending.keyword
      ? getItem(0)
      : (getItem(firstVisibleIndex) ?? getItem(0));
    if (total <= 0 || !item) {
      pendingQuickPasteRef.current = null;
      return;
    }

    // 捕获前台与等待搜索并行完成。等待 IPC 的间隙仍允许隐藏窗口、取消或替换这次请求。
    pending.submitting = true;
    const submit = async () => {
      const sequence = await pending.target;
      if (pendingQuickPasteRef.current !== pending) return;
      pendingQuickPasteRef.current = null;
      if (
        sequence === null ||
        !windowLifecycleState.visible ||
        clipboardWindowState.savedClipsOpen
      )
        return;
      if (pending.queryKey !== buildQuickPasteQueryKey(clipboardViewState))
        return;

      closePreview("quickPasteSearchResult");
      await pasteHistoryItem(item.id, pending.plain, sequence);
    };
    void submit();
  }, [
    closePreview,
    fetching,
    hasFetchFailure,
    getItem,
    firstVisibleIndex,
    keyword,
    queryKeyword,
    queryReady,
    total,
  ]);

  /**
   * 删除 / 收藏 / 备注命令均不广播 clipboard://updated，故就地改本地镜像，
   * 避免整页 reload 打断滚动与选中态。
   */
  const removeItem = (id: string) => {
    pendingKeyboardTargetRef.current = null;
    removeItemById(id);
  };

  const patchItem = (id: string, patch: Partial<ClipboardItem>) => {
    patchItemById(id, patch);
  };

  /**
   * 收藏切换后：favorite 分组下取消收藏的条目应即时移出列表，其余分组仅更新标记。
   */
  const handleFavoriteToggled = (id: string, isFavorite: boolean) => {
    if (range === "favorite" && !isFavorite) {
      removeItem(id);
      return;
    }

    patchItem(id, { isFavorite });
  };

  /**
   * 备注保存后同步本地镜像；后端可能因 autoFavorite 设置联动收藏，故一并回填。
   */
  const handleNoteSaved = (
    id: string,
    note: string | null,
    autoFavorited: boolean,
  ) => {
    if (keyword.trim().length > 0) {
      pendingKeyboardTargetRef.current = null;
      setSelectedId(null);
      invalidateTotal();
      reloadCurrentRange();
      return;
    }

    patchItem(id, autoFavorited ? { isFavorite: true, note } : { note });
  };

  const handleCloseNote = () => {
    setNoteTarget(null);
  };

  /**
   * 打开条目备注编辑框；若该条正在预览，先关闭预览避免窗口层级互相遮挡。
   */
  const handleOpenNote = (item: ClipboardItem, reason: string) => {
    if (previewSession?.itemId === item.id) closePreview(reason);

    setNoteTarget(item);
  };

  /**
   * 右键菜单移动分组后同步本地镜像；当前分组视图下移出其它分组时直接移除。
   */
  const handleMoveToGroup = async (
    item: ClipboardItem,
    nextGroupId: string,
  ) => {
    if (previewSession?.itemId === item.id) closePreview("moveToGroup");

    await updateClipboardItemGroup(item.id, nextGroupId);

    if (groupId !== null && groupId !== nextGroupId) {
      removeItem(item.id);
      return;
    }

    patchItem(item.id, { groupId: nextGroupId });
  };

  /**
   * 读取当前选中项。无显式选中时，优先取当前可视范围第一项。
   */
  function getActiveItem() {
    if (total === 0) return null;

    if (selectedId === null) {
      return getItem(firstVisibleIndex) ?? getItem(0);
    }

    return findItemById(selectedId);
  }

  /**
   * 注册虚拟列表项对应的 DOM 节点，预览打开时用它采集 anchor rect。
   */
  const registerItemElement = (id: string) => {
    return (node: HTMLDivElement | null) => {
      if (node) {
        itemElementMapRef.current.set(id, node);
        return;
      }

      itemElementMapRef.current.delete(id);
    };
  };

  /**
   * 快捷键触发的删除：由当前设置决定确认策略，仅在 Rust 删除成功后同步本地镜像。
   */
  const handleShortcutDelete = async (id: string) => {
    const target = findItemById(id);

    if (!target || !canDeleteItem(target)) return;

    if (previewSession?.itemId === id) closePreview("delete");

    const deleted = await deleteClipboardItem(
      id,
      requiresClipboardItemDeleteConfirmation(target, contentSettings),
    );

    if (!deleted) return;

    setSelectedId(
      getSelectedIdAfterDelete(
        getItem,
        getItemIndexById,
        firstVisibleIndex,
        selectedId,
        id,
      ),
    );
    removeItem(id);
  };

  /**
   * 快捷键触发的收藏切换：读当前项的 isFavorite 计算下一态，
   * Rust 返回真实状态后走统一的 `handleFavoriteToggled`（favorite 分组内取消会移除）。
   */
  const handleShortcutToggleFavorite = async (id: string) => {
    const current = findItemById(id);

    if (!current) return;

    const next = await toggleClipboardItemFavorite(id, !current.isFavorite);

    handleFavoriteToggled(id, next);
  };

  /**
   * 切换条目置顶态；置顶影响排序，成功后刷新当前范围以继续信任后端顺序。
   */
  const handleTogglePinned = async (id: string) => {
    const current = findItemById(id);

    if (!current) return;

    const next = await toggleClipboardItemPinned(id, !current.isPinned);

    patchItem(id, { isPinned: next });
    pendingKeyboardTargetRef.current = null;
    reloadCurrentRange();
  };

  /**
   * 按当前条目后端声明的可用动作执行“打开”：链接 / 邮箱 / 定位文件共用 Ctrl+O。
   */
  const handleShortcutOpen = async (
    item: ClipboardItem,
    action: ClipboardAction,
  ) => {
    if (previewSession?.itemId === item.id) closePreview("shortcutOpen");

    switch (action) {
      case "openLink":
        await openClipboardItemLink(item.id, false);
        return;
      case "sendEmail":
        await openClipboardItemLink(item.id, true);
        return;
      case "revealInExplorer":
        await revealClipboardItem(item.id);
        return;
      default:
        return;
    }
  };

  /**
   * Rust 右键菜单点击事件：携带 `{action, itemId}`。
   * 用 ref 持续指向「当前 render 的派发函数」，规避 `useTauriListen` 只在挂载时
   * 抓一次闭包导致的状态过期（同款做法见 `handleClipboardUpdated`）。
   */
  const handleMenuActionRef = useRef<
    (payload: ClipboardMenuActionPayload) => void
  >(() => {});
  handleMenuActionRef.current = (payload) => {
    const { action, groupId: targetGroupId, itemId } = payload;
    const target = findItemById(itemId);

    if (!target) return;

    switch (action) {
      case "paste":
        closePreview("paste");
        void pasteHistoryItem(target.id, false);
        return;
      case "pasteAsPlainText":
      case "pasteAsPath":
        closePreview("pastePlain");
        void pasteHistoryItem(target.id, true);
        return;
      case "copy":
        if (previewSession?.itemId === target.id) closePreview("copy");
        writeToClipboard(target.id, false);
        return;
      case "saveImage":
        if (previewSession?.itemId === target.id) closePreview("saveImage");
        saveClipboardImageToFile(target.id);
        return;
      case "openLink":
        if (previewSession?.itemId === target.id) closePreview("openLink");
        openClipboardItemLink(target.id, false);
        return;
      case "sendEmail":
        if (previewSession?.itemId === target.id) closePreview("sendEmail");
        openClipboardItemLink(target.id, true);
        return;
      case "revealInExplorer":
        if (previewSession?.itemId === target.id) closePreview("reveal");
        revealClipboardItem(target.id);
        return;
      case "toggleFavorite":
        handleShortcutToggleFavorite(target.id);
        return;
      case "togglePinned":
        handleTogglePinned(target.id);
        return;
      case "moveToGroup":
        if (!targetGroupId) return;

        void handleMoveToGroup(target, targetGroupId);
        return;
      case "editNote":
        handleOpenNote(target, "editNote");
        return;
      case "delete":
        if (!canDeleteItem(target)) return;

        handleShortcutDelete(target.id);
        return;
    }
  };

  const handleMenuActionEvent = (event: { payload: unknown }) => {
    handleMenuActionRef.current(event.payload as ClipboardMenuActionPayload);
  };

  useTauriListen(TAURI_EVENT.CLIPBOARD_MENU_ACTION, handleMenuActionEvent);

  const handleKeyDown = (event: KeyboardEvent) => {
    if (!windowLifecycleState.visible) return;

    const eventModifierPressed = event.ctrlKey;

    setIsModifierPressed(eventModifierPressed);

    if (event.key === "Escape") {
      event.preventDefault();
      closeTopEscapeLayer();

      return;
    }

    if (event.key === "Enter") {
      event.preventDefault();

      const currentKeyword = clipboardViewState.keyword.trim();
      const currentQueryKey = buildQuickPasteQueryKey({
        category: clipboardViewState.category,
        groupId: clipboardViewState.groupId,
        keyword: currentKeyword,
        range: clipboardViewState.range,
      });
      if (
        currentKeyword !== keyword ||
        currentKeyword !== queryKeyword ||
        !queryReady ||
        fetching
      ) {
        pendingQuickPasteRef.current = {
          keyword: currentKeyword,
          plain: eventModifierPressed,
          queryKey: currentQueryKey,
          submitting: false,
          target: reservePasteTarget(),
        };
        return;
      }

      pendingQuickPasteRef.current = null;
      if (total === 0) return;

      const activeItem = currentKeyword ? getItem(0) : getActiveItem();

      if (!activeItem) return;

      closePreview("enterPaste");
      void pasteHistoryItem(activeItem.id, eventModifierPressed);

      return;
    }

    if (total === 0) return;

    if (isSpaceKey(event)) {
      handlePreviewSpaceDown(event);
      return;
    }

    if (
      eventModifierPressed &&
      (event.key === "Backspace" || event.key === "Delete")
    ) {
      event.preventDefault();

      const activeItem = getActiveItem();

      if (!activeItem) return;

      handleShortcutDelete(activeItem.id);

      return;
    }

    if (
      eventModifierPressed &&
      event.key.toLowerCase() === "c" &&
      !shouldUseNativeCopy(event)
    ) {
      event.preventDefault();

      const activeItem = getActiveItem();

      if (!activeItem) return;

      if (previewSession?.itemId === activeItem.id)
        closePreview("shortcutCopy");

      writeToClipboard(activeItem.id, false);

      return;
    }

    if (eventModifierPressed && event.key.toLowerCase() === "o") {
      const activeItem = getActiveItem();

      if (!activeItem) return;

      const openAction = getOpenClipboardAction(activeItem.availableActions);

      if (!openAction) return;

      event.preventDefault();
      void handleShortcutOpen(activeItem, openAction);

      return;
    }

    if (eventModifierPressed && event.key.toLowerCase() === "d") {
      event.preventDefault();

      const activeItem = getActiveItem();

      if (!activeItem) return;

      handleShortcutToggleFavorite(activeItem.id);

      return;
    }

    if (eventModifierPressed && event.key.toLowerCase() === "t") {
      event.preventDefault();

      const activeItem = getActiveItem();

      if (!activeItem) return;

      handleTogglePinned(activeItem.id);

      return;
    }

    if (eventModifierPressed && event.key.toLowerCase() === "m") {
      event.preventDefault();

      const activeItem = getActiveItem();

      if (!activeItem) return;

      handleOpenNote(activeItem, "shortcutNote");

      return;
    }

    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;

    event.preventDefault();

    const next = getNextKeyboardTarget(event);

    if (!next) return;

    applyKeyboardTarget(next.index, next.item);
  };

  useKeyboardEvent("keydown", handleKeyDown);

  const handleKeyUp = (event: KeyboardEvent) => {
    const eventModifierPressed = event.ctrlKey;

    setIsModifierPressed(eventModifierPressed);
  };

  useKeyboardEvent("keyup", handleKeyUp);

  const handleRangeChanged = ({
    endIndex,
    startIndex,
  }: {
    startIndex: number;
    endIndex: number;
  }) => {
    if (!windowLifecycleState.visible) return;

    setFirstVisibleIndex(startIndex);

    closeHoverPreviewForScroll();
    loadRange(startIndex, endIndex);
  };

  const handleAtTopStateChange = (atTop: boolean) => {
    isAtTopRef.current = atTop;

    if (!atTop) return;

    consumeDeferredReloadAtTop();
  };

  /**
   * 显示时仅在顶部自动刷新；隐藏期间直接刷新当前范围作为下次显示用缓存。
   */
  function requestReloadAtTop(refreshTotal = true) {
    pendingKeyboardTargetRef.current = null;

    if (!windowLifecycleState.visible) {
      deferredReloadRef.current = false;
      deferredRefreshTotalRef.current = false;
      reloadCurrentRange(refreshTotal);
      return;
    }

    if (!isAtTopRef.current) {
      if (refreshTotal) invalidateItems();
      deferredReloadRef.current = true;
      deferredRefreshTotalRef.current ||= refreshTotal;
      return;
    }

    if (refreshTotal) invalidateTotal();

    deferredReloadRef.current = false;
    deferredRefreshTotalRef.current = false;
    reload(refreshTotal);
  }

  /**
   * 消费已有 pending；用于窗口回顶偏好或用户手动回到顶部后的补刷。
   */
  function consumeDeferredReloadAtTop() {
    if (!deferredReloadRef.current) return;

    const refreshTotal = deferredRefreshTotalRef.current;
    deferredReloadRef.current = false;
    deferredRefreshTotalRef.current = false;
    requestReloadAtTop(refreshTotal);
  }

  if (loading && !loadedInitial) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <Spin />
      </div>
    );
  }

  if (loadedInitial && total === 0) {
    const description = getEmptyDescription(
      t,
      keyword,
      range,
      category,
      groupId,
      currentGroupName,
    );

    return (
      <div
        className="flex flex-1 flex-col items-center justify-center"
        data-tauri-drag-region
        ref={firstRow}
      >
        <Empty description={description} image={Empty.PRESENTED_IMAGE_SIMPLE} />
      </div>
    );
  }

  return (
    <div
      className="relative flex-1 overflow-hidden"
      onPointerLeave={handlePreviewAreaPointerLeave}
      role="listbox"
    >
      <VirtuosoScroller>{renderVirtuoso}</VirtuosoScroller>

      <NoteModal
        item={noteTarget}
        onClose={handleCloseNote}
        onSaved={handleNoteSaved}
      />
    </div>
  );

  function renderVirtuoso(props: VirtuosoScrollerChildrenProps) {
    const { scrollerRef } = props;

    return (
      <Virtuoso
        atTopStateChange={handleAtTopStateChange}
        components={{ TopItemList: ClipboardTopItemList }}
        computeItemKey={computeItemKey}
        itemContent={renderItemContent}
        rangeChanged={handleRangeChanged}
        ref={virtuosoRef}
        scrollerRef={scrollerRef}
        topItemCount={topItemCount}
        totalCount={total}
      />
    );
  }

  function renderItemContent(index: number) {
    const item = getItem(index);
    if (!item) return renderPlaceholderItem(index);

    const handlePointerEnter = (event: ReactPointerEvent<HTMLDivElement>) => {
      handleItemPointerEnter(item, event);
    };

    const handlePointerLeave = (event: ReactPointerEvent<HTMLDivElement>) => {
      handleItemPointerLeave(item, event);
    };

    const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
      handleItemPointerMove(item, event);
    };

    const relativeIndex = index - firstVisibleIndex;
    const hintKey =
      relativeIndex >= 0 && relativeIndex < 10
        ? KEY_HINTS[relativeIndex]
        : void 0;

    const handleQuickPaste = () => {
      closePreview("quickPaste");
      void pasteHistoryItem(item.id, false);
    };

    const handleOpenLink = () => {
      closePreview("openLink");
      openClipboardItemLink(item.id, item.subKind === "email");
    };

    const handleEditNote = () => {
      handleOpenNote(item, "editNote");
    };

    const handleQuickAction = async (action: ItemAction) => {
      if (action === "delete" && !canDeleteItem(item)) return;

      switch (action) {
        case "paste":
          closePreview("quickPaste");
          await pasteHistoryItem(item.id, false);
          return;
        case "pastePlain":
          closePreview("quickPastePlain");
          await pasteHistoryItem(item.id, true);
          return;
        case "pastePath":
          closePreview("quickPastePath");
          await pasteHistoryItem(item.id, true);
          return;
        case "copy":
          if (previewSession?.itemId === item.id) closePreview("quickCopy");
          await writeToClipboard(item.id, false);
          return;
        case "copyPlain":
          if (previewSession?.itemId === item.id) {
            closePreview("quickCopyPlain");
          }
          await writeToClipboard(item.id, true);
          return;
        case "openLink":
          if (previewSession?.itemId === item.id) {
            closePreview("quickOpenLink");
          }
          await openClipboardItemLink(item.id, false);
          return;
        case "sendEmail":
          if (previewSession?.itemId === item.id) {
            closePreview("quickSendEmail");
          }
          await openClipboardItemLink(item.id, true);
          return;
        case "reveal":
          if (previewSession?.itemId === item.id) closePreview("quickReveal");
          await revealClipboardItem(item.id);
          return;
        case "note":
          handleEditNote();
          return;
        case "pinItem":
          await handleTogglePinned(item.id);
          return;
        case "star":
          await handleShortcutToggleFavorite(item.id);
          return;
        case "delete":
          await handleShortcutDelete(item.id);
          return;
      }
    };

    const handleMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
      if (event.button !== 0) {
        if (event.button !== 1) return;

        event.preventDefault();

        if (middleClick === "singleClickPaste") {
          selectItem(item.id);
          closePreview("middleClickPaste");
          void pasteHistoryItem(item.id, false);
          return;
        }

        if (middleClick === "singleClickPastePlain") {
          selectItem(item.id);
          closePreview("middleClickPastePlain");
          void pasteHistoryItem(item.id, true);
          return;
        }

        if (middleClick === "singleClickCopy") {
          selectItem(item.id);
          closePreview("middleClickCopy");
          writeToClipboard(item.id, false);
          return;
        }

        if (middleClick === "singleClickCopyPlain") {
          selectItem(item.id);
          closePreview("middleClickCopyPlain");
          writeToClipboard(item.id, true);
        }

        return;
      }

      selectItem(item.id);

      if (autoPaste === "singleClickPaste") {
        closePreview("singleClickPaste");
        void pasteHistoryItem(item.id, false);
        return;
      }

      if (autoPaste === "singleClickCopy") {
        closePreview("singleClickCopy");
        writeToClipboard(item.id, false);
      }
    };

    const handleAuxClick = (event: ReactMouseEvent<HTMLDivElement>) => {
      if (event.button !== 1) return;

      event.preventDefault();
    };

    const handleDoubleClick = () => {
      if (autoPaste === "doubleClickPaste") {
        closePreview("doubleClickPaste");
        void pasteHistoryItem(item.id, false);
        return;
      }

      if (autoPaste === "doubleClickCopy") {
        closePreview("doubleClickCopy");
        writeToClipboard(item.id, false);
      }
    };

    const availableActions = getAllowedClipboardActions(
      item.availableActions,
      item,
      canDeleteItem,
    );
    const visibleQuickActions = getAllowedItemActions(
      quickActions,
      item,
      canDeleteItem,
    );

    return (
      <div
        className={cn("px-3", { "pt-3": index !== 0 })}
        ref={index === firstVisibleIndex ? firstRow : void 0}
      >
        <ClipboardCard
          availableActions={availableActions}
          hintKey={hintKey}
          isLinkActive={isModifierPressed}
          isSelected={
            selectedId === null
              ? index === firstVisibleIndex
              : item.id === selectedId
          }
          item={item}
          onAuxClick={handleAuxClick}
          onDoubleClick={handleDoubleClick}
          onMouseDown={handleMouseDown}
          onOpenLink={handleOpenLink}
          onPointerEnter={handlePointerEnter}
          onPointerLeave={handlePointerLeave}
          onPointerMove={handlePointerMove}
          onQuickAction={handleQuickAction}
          onQuickPaste={hintKey ? handleQuickPaste : void 0}
          quickActionLabels={quickActionLabels}
          quickActions={visibleQuickActions}
          rootRef={registerItemElement(item.id)}
          showOriginalOnHover={showOriginalPreview}
        />
      </div>
    );
  }

  function renderPlaceholderItem(index: number) {
    return <ClipboardListPlaceholder index={index} />;
  }

  /**
   * 根据方向键计算下一项。
   */
  function getNextKeyboardTarget(event: KeyboardEvent) {
    const nextIndex = getNextKeyboardIndex(
      getItemIndexById,
      firstVisibleIndex,
      selectedId,
      total,
      event.key,
      pendingKeyboardTargetRef.current?.total === total
        ? pendingKeyboardTargetRef.current.index
        : null,
    );
    if (nextIndex === null) return null;

    const item = getItem(nextIndex);
    if (!item) {
      pendingKeyboardTargetRef.current = { index: nextIndex, total };
      loadRange(nextIndex, nextIndex);
      return null;
    }

    return { index: nextIndex, item };
  }

  /**
   * 直接选中条目时取消尚未完成的键盘导航。
   */
  function selectItem(id: string) {
    pendingKeyboardTargetRef.current = null;
    setSelectedId(id);
  }

  /**
   * 统一完成即时或分页加载后的键盘选中、滚动与预览移动。
   */
  function applyKeyboardTarget(index: number, item: ClipboardItem) {
    selectItem(item.id);
    virtuosoRef.current?.scrollIntoView({ behavior: "smooth", index });
    handleKeyboardPreviewMove(item);
  }

  /**
   * 判断当前条目是否允许删除：收藏 / 置顶条目分别受各自保护开关约束。
   */
  function canDeleteItem(item: ClipboardItem) {
    return canDeleteClipboardItem(item, contentSettings, range);
  }

  /**
   * ESC 按预览、分组、分类、窗口的顺序逐层退出。
   */
  function closeTopEscapeLayer() {
    pendingKeyboardTargetRef.current = null;

    if (previewSession !== null) {
      closePreview("escape");
      return;
    }

    if (clipboardViewState.groupId !== null) {
      clipboardViewState.groupId = null;
      return;
    }

    if (clipboardViewState.category !== null) {
      clipboardViewState.category = null;
      return;
    }

    void hideWindow(WINDOW_LABEL.CLIPBOARD);
  }
};

/**
 * 判断 Cmd/Ctrl+C 是否应交给浏览器原生复制，避免覆盖输入框或文本选区复制。
 */
function shouldUseNativeCopy(event: KeyboardEvent) {
  const target = event.target;
  if (target instanceof HTMLElement) {
    const tagName = target.tagName.toLowerCase();
    if (target.isContentEditable) return true;
    if (tagName === "input" || tagName === "textarea") return true;
  }

  const selection = window.getSelection();

  return Boolean(selection && !selection.isCollapsed);
}

function buildQuickPasteQueryKey(input: {
  category: ClipboardKind | null;
  groupId: string | null;
  keyword: string;
  range: "all" | "favorite";
}) {
  return JSON.stringify([
    input.category,
    input.groupId,
    input.keyword,
    input.range,
  ]);
}

export default List;
