import { Empty, Spin } from "antd";
import type {
  FC,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  WheelEvent as ReactWheelEvent,
} from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { useSnapshot } from "valtio";
import type { PreviewAnchorRect } from "@/commands";
import {
  deleteClipboardItem,
  getClipboardItem,
  hideWindow,
  listClipboardGroups,
  openClipboardItemLink,
  pasteClipboardItem,
  prewarmClipboardPreview,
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
import { log } from "@/utils/log";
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
  type ClipboardActionDispatchOptions,
  type ClipboardUserAction,
  dispatchClipboardAction,
} from "./clipboardActionDispatcher";
import {
  computeItemKey,
  countLeadingPinnedItems,
  getAllowedClipboardActions,
  getAllowedItemActions,
  getCurrentGroupName,
  getEmptyDescription,
  getNextKeyboardIndex,
  getNextSelectionIndexAfterDelete,
  getOpenClipboardAction,
  getQuickPasteItem,
  shouldRefreshCurrentGroup,
  shouldRefreshDeduplicatedClipboardItem,
} from "./listUtils";
import NoteModal from "./NoteModal";

/** 前 10 项的快捷键：index 0-8 对应 1-9，index 9 对应 0 */
const KEY_HINTS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"];

const QUICK_ACTION_REASONS: Record<ItemAction, string> = {
  copy: "quickCopy",
  copyPlain: "quickCopyPlain",
  delete: "quickDelete",
  note: "quickNote",
  openLink: "quickOpenLink",
  paste: "quickPaste",
  pastePath: "quickPastePath",
  pastePlain: "quickPastePlain",
  pinItem: "quickPinItem",
  reveal: "quickReveal",
  sendEmail: "quickSendEmail",
  star: "quickStar",
};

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
  const selectedIdRef = useRef<string | null>(null);
  const selectedIndexRef = useRef<number | null>(null);
  const lastKnownSelectedIndexRef = useRef<number | null>(null);
  const selectionOrderInvalidatedRef = useRef(false);
  const resolveActiveItemRef = useRef<() => Promise<ClipboardItem | null>>(
    async () => {
      return null;
    },
  );
  const closePreviewRef = useRef<(reason: string) => void>(() => {});
  const displaySettingsMountedRef = useRef(false);
  const keywordRef = useRef("");
  const pendingKeyboardTargetRef = useRef<{
    afterDelete?: boolean;
    index: number;
    total: number;
    requested: boolean;
  } | null>(null);
  const pendingQuickPasteRef = useRef<{
    firstResultRequested: boolean;
    queryKey: string;
    keyword: string;
    plain: boolean;
    selectedId: string | null;
    target: Promise<number | null>;
    submitting: boolean;
  } | null>(null);
  const reloadCurrentRangeRef = useRef<(refreshTotal?: boolean) => void>(
    () => {},
  );
  const backgroundTimerRef = useRef<number | null>(null);
  const backgroundTotalRef = useRef(false);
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
    loadItemAt,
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
    totalFailed,
    totalValid,
  } = useClipboardItems(
    {
      favorite: range === "favorite" ? true : void 0,
      groupId: groupId ?? void 0,
      keyword: queryKeyword,
      kind: category ?? void 0,
    },
    !lifecycle.visible && lifecycle.phase !== "hiddenWarm",
    selectedId,
  );
  const totalRef = useRef(total);
  totalRef.current = total;

  /**
   * 同步更新选中 ID 与索引，避免渲染前的键盘事件读取旧引用。
   */
  const setSelectedState = useCallback(
    (id: string | null, index?: number | null) => {
      selectedIdRef.current = id;
      selectionOrderInvalidatedRef.current = false;
      selectedIndexRef.current =
        id === null ? null : (index ?? getItemIndexById(id));
      if (id === null) {
        lastKnownSelectedIndexRef.current = null;
      } else if (selectedIndexRef.current !== null) {
        lastKnownSelectedIndexRef.current = selectedIndexRef.current;
      }
      setSelectedId(id);
    },
    [getItemIndexById],
  );

  useEffect(() => {
    selectedIdRef.current = selectedId;
    if (selectedId === null) {
      selectedIndexRef.current = null;
      selectionOrderInvalidatedRef.current = false;
      return;
    }

    const currentIndex = getItemIndexById(selectedId);
    if (
      currentIndex !== null &&
      (!selectionOrderInvalidatedRef.current || (cacheValid && !fetching))
    ) {
      selectedIndexRef.current = currentIndex;
      lastKnownSelectedIndexRef.current = currentIndex;
      selectionOrderInvalidatedRef.current = false;
      return;
    }

    if (selectionOrderInvalidatedRef.current || !cacheValid) {
      selectedIndexRef.current = null;
    }

    if (selectionOrderInvalidatedRef.current && cacheValid && !fetching) {
      setSelectedState(null);
    }
  }, [cacheValid, fetching, getItemIndexById, selectedId, setSelectedState]);

  const performanceMode = !settings.clipboard.window.lightweightMode;
  const previewEnabled =
    settings.clipboard.preview.hoverEnabled ||
    settings.clipboard.preview.spaceEnabled;
  const screenReady =
    loadedInitial &&
    queryReady &&
    (total === 0 || Boolean(getItem(firstVisibleIndex)));
  const warmedRef = useRef(false);

  // 留出一帧让首屏先绘制；滚动、查询刷新不重复预热。
  useEffect(() => {
    if (!lifecycle.visible || !performanceMode || !previewEnabled) {
      warmedRef.current = false;
      return;
    }
    if (!screenReady || warmedRef.current) return;
    let frame = window.requestAnimationFrame(() => {
      frame = window.requestAnimationFrame(() => {
        if (!windowLifecycleState.visible) return;
        warmedRef.current = true;
        void prewarmClipboardPreview(false);
      });
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [lifecycle.visible, performanceMode, previewEnabled, screenReady]);

  const topItemCount = countLeadingPinnedItems(getItem);
  const firstItem = getItem(firstVisibleIndex);
  const firstRow = useFirstVisibleMetric({
    empty: total === 0,
    hasFirstItem: Boolean(firstItem),
    ready: queryReady && loadedInitial,
    visible: lifecycle.visible,
  });
  const {
    cancelWheelHover,
    handlePreviewItemMount,
    handlePreviewWheel,
    closeHoverPreviewForScroll,
    closePreview,
    handleItemPointerEnter,
    handleItemPointerLeave,
    handleItemPointerMove,
    handleKeyboardPreviewMove,
    handlePreviewAreaPointerLeave,
    handlePreviewAreaPointerMove,
    handlePreviewSpaceDown,
    previewSession,
  } = useClipboardPreviewController({
    getActiveItem,
    getFallbackPreviewAnchor: resolveFallbackPreviewAnchor,
    itemElementMapRef,
    onHoverSelect: selectItem,
    resolveActiveItem: () => {
      return resolveActiveItemRef.current();
    },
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
    setSelectedState(null);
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
        setSelectedState(null);
      }
      deferredReloadRef.current = false;
      // cleanup 是全局删除数，当前筛选总数只能由下一次精确查询校正。
      requestReloadAtTop();
      return;
    }

    if (payload.imported) {
      if (windowLifecycleState.visible) {
        closePreview("backupImport");
        setSelectedState(null);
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

    setSelectedState(null);
    virtuosoRef.current?.scrollToIndex({ behavior: "auto", index: 0 });
  };

  /**
   * 性能模式在固定 200ms 窗口内合并后台事件。计时不随连续复制重置，唤起时立即补刷。
   */
  const flushBackgroundRefresh = useCallback(() => {
    if (backgroundTimerRef.current === null) return false;
    window.clearTimeout(backgroundTimerRef.current);
    backgroundTimerRef.current = null;
    const refreshTotal = backgroundTotalRef.current;
    backgroundTotalRef.current = false;
    reloadCurrentRangeRef.current(refreshTotal);
    return true;
  }, []);

  useEffect(() => {
    return () => {
      if (backgroundTimerRef.current !== null)
        window.clearTimeout(backgroundTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!performanceMode || lifecycle.phase === "dormant")
      flushBackgroundRefresh();
  }, [performanceMode, lifecycle.phase, flushBackgroundRefresh]);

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
    if (flushBackgroundRefresh()) return;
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
    if (deferredReloadRef.current || fetching) return;
    if (
      !lifecycle.visible &&
      !(
        performanceMode &&
        lifecycle.phase === "hiddenWarm" &&
        hasPendingRefresh
      )
    )
      return;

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
    lifecycle.phase,
    performanceMode,
    lifecycle.visible,
    nonRetryFailureVersion,
    reloadCurrentRange,
    retryFailedRanges,
  ]);

  // 分页提交后消费最新目标；查询与窗口重置效果会先清理无效目标。
  useEffect(() => {
    const target = pendingKeyboardTargetRef.current;
    if (!target) return;

    if (!windowLifecycleState.visible) {
      pendingKeyboardTargetRef.current = null;
      return;
    }

    if (target.afterDelete && totalFailed) {
      pendingKeyboardTargetRef.current = null;
      return;
    }

    if (!cacheValid) {
      if (!fetching && hasFetchFailure) pendingKeyboardTargetRef.current = null;
      return;
    }
    const targetTotal = totalValid ? total : Math.max(total, target.total);
    if (target.index < 0 || target.index >= targetTotal) {
      pendingKeyboardTargetRef.current = null;
      return;
    }

    const item = getItem(target.index);
    if (!item) {
      // 先等视口刷新提交，避免更快的离屏页抢先替换整份失效缓存。
      if (!target.requested) {
        target.requested = true;
        loadItemAt(target.index);
        return;
      }
      if (fetching) return;
      pendingKeyboardTargetRef.current = null;
      return;
    }

    if (target.afterDelete && !totalValid) return;
    pendingKeyboardTargetRef.current = null;
    setSelectedState(item.id, target.index);
    virtuosoRef.current?.scrollIntoView({
      behavior: "smooth",
      index: target.index,
    });
    handleKeyboardPreviewMove(item);
  }, [
    cacheValid,
    fetching,
    getItem,
    handleKeyboardPreviewMove,
    hasFetchFailure,
    loadItemAt,
    setSelectedState,
    total,
    totalFailed,
    totalValid,
  ]);

  /**
   * 查询已就绪时直接处理 Enter，仍在加载时随查询结果继续。只写 ref 不会触发渲染。
   */
  const consumePendingPaste = useCallback(() => {
    const pending = pendingQuickPasteRef.current;
    if (!pending) return;
    if (clipboardWindowState.savedClipsOpen || pending.keyword !== keyword) {
      pendingQuickPasteRef.current = null;
      return;
    }
    if (queryKeyword !== pending.keyword) return;
    if (hasFetchFailure && !fetching && (!queryReady || !cacheValid)) {
      pendingQuickPasteRef.current = null;
      return;
    }
    if (!queryReady || fetching || pending.submitting) return;
    if (!cacheValid) {
      reloadCurrentRange(deferredRefreshTotalRef.current);
      return;
    }

    const item = getQuickPasteItem(
      pending.keyword,
      pending.selectedId,
      firstVisibleIndex,
      getItem,
      findItemById,
    );
    if (total <= 0) {
      pendingQuickPasteRef.current = null;
      return;
    }

    if (!item && pending.selectedId === null) {
      if (pending.firstResultRequested) {
        pendingQuickPasteRef.current = null;
        return;
      }

      pending.firstResultRequested = true;
      const targetIndex = pending.keyword.length > 0 ? 0 : firstVisibleIndex;
      loadItemAt(targetIndex);
      return;
    }

    /**
     * 前台目标和选中项都可异步返回，提交前重新核对当前请求、筛选与选中身份。
     */
    const submit = async () => {
      pending.submitting = true;
      try {
        const resolved = item ?? (await resolveActiveItemRef.current());
        if (!resolved || pendingQuickPasteRef.current !== pending) return;
        const sequence = await pending.target;
        if (
          pendingQuickPasteRef.current !== pending ||
          sequence === null ||
          !windowLifecycleState.visible ||
          clipboardWindowState.savedClipsOpen ||
          pending.queryKey !== buildQuickPasteQueryKey(clipboardViewState)
        )
          return;
        if (
          pending.selectedId !== null &&
          (resolved.id !== pending.selectedId ||
            selectedIdRef.current !== pending.selectedId ||
            selectionOrderInvalidatedRef.current)
        )
          return;

        pendingQuickPasteRef.current = null;
        closePreview("quickPasteSearchResult");
        await pasteHistoryItem(resolved.id, pending.plain, sequence);
      } catch (error) {
        log.error("resolve pending paste failed", error);
      } finally {
        if (pendingQuickPasteRef.current === pending) {
          pendingQuickPasteRef.current = null;
        }
      }
    };
    void submit();
  }, [
    cacheValid,
    closePreview,
    fetching,
    findItemById,
    hasFetchFailure,
    loadItemAt,
    getItem,
    firstVisibleIndex,
    keyword,
    queryKeyword,
    queryReady,
    reloadCurrentRange,
    total,
  ]);

  useEffect(() => {
    consumePendingPaste();
  }, [consumePendingPaste]);

  /**
   * 删除 / 收藏 / 备注命令均不广播 clipboard://updated，故就地改本地镜像，
   * 避免整页 reload 打断滚动与选中态。
   */
  const removeItem = (id: string) => {
    pendingKeyboardTargetRef.current = null;
    const removedIndex = getItemIndexById(id);
    if (selectedIdRef.current !== null && selectedIdRef.current !== id) {
      if (removedIndex === null) {
        invalidateSelectedIndex();
        selectedIndexRef.current = null;
      } else if (
        selectedIndexRef.current !== null &&
        removedIndex < selectedIndexRef.current
      ) {
        selectedIndexRef.current -= 1;
      }
      if (
        removedIndex !== null &&
        lastKnownSelectedIndexRef.current !== null &&
        removedIndex < lastKnownSelectedIndexRef.current
      ) {
        lastKnownSelectedIndexRef.current -= 1;
      }
    }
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
      clearSelectionForRemovedItem(id);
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
      setSelectedState(null);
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
      clearSelectionForRemovedItem(item.id);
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
    if (selectionOrderInvalidatedRef.current) {
      return getItem(firstVisibleIndex) ?? getItem(0);
    }

    if (selectedId === null) {
      return getItem(firstVisibleIndex) ?? getItem(0);
    }

    return findItemById(selectedId);
  }

  /**
   * 键盘预览可借用已挂载卡片定位，不改变预览的目标条目。
   */
  function resolveFallbackPreviewAnchor(
    pointerY?: number,
  ): PreviewAnchorRect | null {
    const firstVisibleItem = getItem(firstVisibleIndex) ?? getItem(0) ?? null;
    const elements = itemElementMapRef.current;
    const preferred = firstVisibleItem
      ? elements.get(firstVisibleItem.id)
      : null;
    for (const element of new Set([preferred, ...elements.values()])) {
      const rect = element?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) continue;

      return {
        height: rect.height,
        left: rect.left,
        pointerY,
        top: rect.top,
        width: rect.width,
      };
    }
    return null;
  }

  function clearSelectionForRemovedItem(id: string) {
    if (selectedIdRef.current !== id) return;

    setSelectedState(null);
  }

  /**
   * 排序或数据刷新开始后暂时冻结旧索引，直到新缓存完成校正。
   */
  function invalidateSelectedIndex() {
    if (selectedIdRef.current !== null) {
      selectionOrderInvalidatedRef.current = true;
      selectedIndexRef.current = null;
    }
  }

  /**
   * 缓存被裁剪后按稳定 ID 恢复条目，避免快捷键误落到当前视口的另一条记录。
   */
  async function resolveItemById(id: string) {
    const cached = findItemById(id);
    if (cached) return cached;

    try {
      return await getClipboardItem(id);
    } catch {
      return null;
    }
  }

  /**
   * 解析当前快捷键目标。显式选中项优先，缓存缺失时只按该 ID 恢复。
   */
  async function resolveActiveItem() {
    if (selectionOrderInvalidatedRef.current) return null;

    const active = getActiveItem();
    if (active) return active;

    const id = selectedIdRef.current;
    if (!id) return null;

    const item = await resolveItemById(id);
    if (selectedIdRef.current !== id || selectionOrderInvalidatedRef.current)
      return null;
    if (!item || !isItemInCurrentView(item)) return null;

    return item;
  }

  /**
   * 校验单条恢复结果仍符合当前非文本筛选条件。
   */
  function isItemInCurrentView(item: ClipboardItem) {
    if (range === "favorite" && !item.isFavorite) return false;
    if (groupId !== null && item.groupId !== groupId) return false;
    if (category !== null && item.kind !== category) return false;

    return true;
  }

  resolveActiveItemRef.current = resolveActiveItem;

  /**
   * 缓存缺失时异步恢复同一选中 ID，再执行快捷动作。
   */
  function runWithActiveItem(action: (item: ClipboardItem) => void) {
    const active = getActiveItem();
    if (active) {
      action(active);
      return;
    }

    const resolve = async () => {
      try {
        const item = await resolveActiveItem();
        if (item) action(item);
      } catch (error) {
        log.error("resolve keyboard action failed", error);
      }
    };
    void resolve();
  }

  /**
   * 注册虚拟列表项对应的 DOM 节点，预览打开时用它采集 anchor rect。
   */
  const registerItemElement = (id: string) => {
    return (node: HTMLDivElement | null) => {
      if (node) {
        itemElementMapRef.current.set(id, node);
        handlePreviewItemMount();
        return;
      }

      itemElementMapRef.current.delete(id);
    };
  };

  /**
   * 统一删除动作入口：按当前设置决定确认策略，仅在 Rust 删除成功后同步本地镜像。
   */
  const handleDeleteItem = async (target: ClipboardItem) => {
    if (!canDeleteItem(target)) return;

    const id = target.id;

    if (previewSession?.itemId === id) closePreview("delete");

    const deleted = await deleteClipboardItem(
      id,
      requiresClipboardItemDeleteConfirmation(target, contentSettings),
    );

    if (!deleted) return;

    const wasSelected = selectedIdRef.current === id;
    const knownDeletedIndex = selectionOrderInvalidatedRef.current
      ? null
      : (getItemIndexById(id) ??
        (wasSelected
          ? (selectedIndexRef.current ?? lastKnownSelectedIndexRef.current)
          : null));
    const totalBeforeDelete = totalRef.current;
    const nextIndex = getNextSelectionIndexAfterDelete(
      knownDeletedIndex,
      totalBeforeDelete,
    );
    const nextItem =
      nextIndex === null || knownDeletedIndex === null
        ? null
        : nextIndex === knownDeletedIndex
          ? getItem(knownDeletedIndex + 1)
          : getItem(knownDeletedIndex - 1);

    removeItem(id);

    if (!wasSelected) return;

    if (nextIndex === null) {
      setSelectedState(null);
      return;
    }

    if (nextItem) {
      setSelectedState(nextItem.id, nextIndex);
      return;
    }

    setSelectedState(null);
    pendingKeyboardTargetRef.current = {
      afterDelete: true,
      index: nextIndex,
      requested: false,
      total: Math.max(0, totalBeforeDelete - 1),
    };
  };

  /**
   * 统一收藏动作入口：读取当前状态并使用 Rust 返回的新状态更新列表。
   * favorite 分组内取消收藏时会移除条目。
   */
  const handleToggleFavorite = async (current: ClipboardItem) => {
    const next = await toggleClipboardItemFavorite(
      current.id,
      !current.isFavorite,
    );

    handleFavoriteToggled(current.id, next);
  };

  /**
   * 切换条目置顶态；置顶影响排序，成功后刷新当前范围以继续信任后端顺序。
   */
  const handleTogglePinned = async (current: ClipboardItem) => {
    const next = await toggleClipboardItemPinned(current.id, !current.isPinned);

    patchItem(current.id, { isPinned: next });
    pendingKeyboardTargetRef.current = null;
    invalidateSelectedIndex();
    reloadCurrentRange();
  };

  /**
   * 卡片快捷操作可能阻止鼠标事件冒泡，在派发动作时也取消等待中的删除定位。
   */
  const dispatchItemAction = async (
    action: ClipboardUserAction,
    item: ClipboardItem,
    options: ClipboardActionDispatchOptions = {},
  ) => {
    cancelDeleteRecovery();
    pendingQuickPasteRef.current = null;
    try {
      await dispatchClipboardAction(
        action,
        item,
        {
          copy: async (target, plain, reason) => {
            if (previewSession?.itemId === target.id) closePreview(reason);
            await writeToClipboard(target.id, plain);
          },
          delete: (target) => {
            return handleDeleteItem(target);
          },
          editNote: (target, reason) => {
            handleOpenNote(target, reason);
          },
          moveToGroup: (target, groupId) => {
            return handleMoveToGroup(target, groupId);
          },
          openLink: async (target, mailto, reason) => {
            closePreview(reason);
            await openClipboardItemLink(target.id, mailto);
          },
          paste: async (target, plain, reason) => {
            closePreview(reason);
            await pasteHistoryItem(target.id, plain);
          },
          reveal: async (target, reason) => {
            if (previewSession?.itemId === target.id) closePreview(reason);
            await revealClipboardItem(target.id);
          },
          saveImage: async (target, reason) => {
            if (previewSession?.itemId === target.id) closePreview(reason);
            await saveClipboardImageToFile(target.id);
          },
          toggleFavorite: (target) => {
            return handleToggleFavorite(target);
          },
          togglePinned: (target) => {
            return handleTogglePinned(target);
          },
        },
        options,
      );
    } catch (error) {
      log.error("clipboard action failed", { action, error });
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
  handleMenuActionRef.current = async (payload) => {
    const { action, groupId: targetGroupId, itemId } = payload;
    const target = await resolveItemById(itemId);

    if (!target) return;

    void dispatchItemAction(action, target, {
      groupId: targetGroupId,
      reason: action === "pasteAsPath" ? "pastePath" : action,
    });
  };

  const handleMenuActionEvent = (event: { payload: unknown }) => {
    cancelDeleteRecovery();
    pendingQuickPasteRef.current = null;
    handleMenuActionRef.current(event.payload as ClipboardMenuActionPayload);
  };

  useTauriListen(TAURI_EVENT.CLIPBOARD_MENU_ACTION, handleMenuActionEvent);

  /**
   * 新操作优先于仍在等待分页的删除后选中恢复，普通键盘导航可继续。
   */
  function cancelDeleteRecovery() {
    if (pendingKeyboardTargetRef.current?.afterDelete) {
      pendingKeyboardTargetRef.current = null;
    }
  }

  const handleKeyDown = (event: KeyboardEvent) => {
    if (!windowLifecycleState.visible) return;
    if (event.isComposing || event.keyCode === 229) return;

    cancelWheelHover();
    const eventModifierPressed = event.ctrlKey;

    setIsModifierPressed(eventModifierPressed);

    if (event.key === "Escape") {
      event.preventDefault();
      pendingQuickPasteRef.current = null;
      closeTopEscapeLayer();

      return;
    }

    if (event.key === "Enter") {
      event.preventDefault();
      cancelDeleteRecovery();

      const currentKeyword = clipboardViewState.keyword.trim();
      const currentQueryKey = buildQuickPasteQueryKey({
        category: clipboardViewState.category,
        groupId: clipboardViewState.groupId,
        keyword: currentKeyword,
        range: clipboardViewState.range,
      });
      pendingQuickPasteRef.current = null;
      const sameQuery =
        currentKeyword === keyword && currentKeyword === queryKeyword;
      const targetId =
        sameQuery && !selectionOrderInvalidatedRef.current
          ? selectedIdRef.current
          : null;
      if (
        sameQuery &&
        queryReady &&
        !fetching &&
        (cacheValid || !currentKeyword)
      ) {
        if (total === 0) return;
        const activeItem = getQuickPasteItem(
          currentKeyword,
          targetId,
          firstVisibleIndex,
          getItem,
          findItemById,
        );
        if (activeItem) {
          closePreview("enterPaste");
          void pasteHistoryItem(activeItem.id, eventModifierPressed);
          return;
        }
      }

      pendingQuickPasteRef.current = {
        firstResultRequested: false,
        keyword: currentKeyword,
        plain: eventModifierPressed,
        queryKey: currentQueryKey,
        selectedId: targetId,
        submitting: false,
        target: reservePasteTarget(),
      };
      if (sameQuery && queryReady && !cacheValid && !fetching) {
        reloadCurrentRange(deferredRefreshTotalRef.current);
      } else if (sameQuery) {
        consumePendingPaste();
      }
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

      runWithActiveItem((activeItem) => {
        void dispatchItemAction("delete", activeItem, {
          reason: "shortcutDelete",
        });
      });

      return;
    }

    if (
      eventModifierPressed &&
      event.key.toLowerCase() === "c" &&
      !shouldUseNativeCopy(event)
    ) {
      event.preventDefault();
      cancelDeleteRecovery();

      runWithActiveItem((activeItem) => {
        void dispatchItemAction("copy", activeItem, { reason: "shortcutCopy" });
      });

      return;
    }

    if (eventModifierPressed && event.key.toLowerCase() === "o") {
      event.preventDefault();
      runWithActiveItem((activeItem) => {
        const openAction = getOpenClipboardAction(activeItem.availableActions);
        if (!openAction) return;

        void dispatchItemAction(openAction, activeItem, {
          reason: "shortcutOpen",
        });
      });

      return;
    }

    if (eventModifierPressed && event.key.toLowerCase() === "d") {
      event.preventDefault();

      runWithActiveItem((activeItem) => {
        void dispatchItemAction("toggleFavorite", activeItem, {
          reason: "shortcutFavorite",
        });
      });

      return;
    }

    if (eventModifierPressed && event.key.toLowerCase() === "t") {
      event.preventDefault();

      runWithActiveItem((activeItem) => {
        void dispatchItemAction("togglePinned", activeItem, {
          reason: "shortcutPinned",
        });
      });

      return;
    }

    if (eventModifierPressed && event.key.toLowerCase() === "m") {
      event.preventDefault();

      runWithActiveItem((activeItem) => {
        void dispatchItemAction("editNote", activeItem, {
          reason: "shortcutNote",
        });
      });

      return;
    }

    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;

    event.preventDefault();
    pendingQuickPasteRef.current = null;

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

  const handleWheelCapture = (event: ReactWheelEvent<HTMLDivElement>) => {
    cancelDeleteRecovery();
    if (
      event.deltaY &&
      !event.ctrlKey &&
      event.currentTarget.contains(event.target as Node)
    )
      handlePreviewWheel(event.clientX, event.clientY);
  };

  const handlePointerDownCapture = () => {
    cancelWheelHover();
    cancelDeleteRecovery();
  };

  const handleRangeChanged = ({
    endIndex,
    startIndex,
  }: {
    startIndex: number;
    endIndex: number;
  }) => {
    if (!windowLifecycleState.visible) return;

    setFirstVisibleIndex(startIndex);

    loadRange(startIndex, endIndex);
  };

  const handleAtTopStateChange = (atTop: boolean) => {
    isAtTopRef.current = atTop;

    if (!atTop) return;

    consumeDeferredReloadAtTop();
  };

  /**
   * 显示时仅在顶部自动刷新；隐藏期间按运行模式合并或推迟当前范围刷新。
   */
  function requestReloadAtTop(refreshTotal = true) {
    pendingKeyboardTargetRef.current = null;
    invalidateSelectedIndex();

    if (!windowLifecycleState.visible) {
      deferredReloadRef.current = false;
      deferredRefreshTotalRef.current = false;
      if (performanceMode && windowLifecycleState.phase === "hiddenWarm") {
        backgroundTotalRef.current ||= refreshTotal;
        backgroundTimerRef.current ??= window.setTimeout(
          flushBackgroundRefresh,
          200,
        );
      } else {
        reloadCurrentRange(refreshTotal);
      }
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
      onPointerDownCapture={handlePointerDownCapture}
      onPointerLeave={handlePreviewAreaPointerLeave}
      onPointerMoveCapture={handlePreviewAreaPointerMove}
      onScrollCapture={closeHoverPreviewForScroll}
      onWheelCapture={handleWheelCapture}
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
      void dispatchItemAction("paste", item, { reason: "quickPaste" });
    };

    const handleOpenLink = () => {
      void dispatchItemAction(
        item.subKind === "email" ? "sendEmail" : "openLink",
        item,
        { reason: "openLink" },
      );
    };

    const handleQuickAction = (action: ItemAction) => {
      return dispatchItemAction(action, item, {
        reason: QUICK_ACTION_REASONS[action],
      });
    };

    const handleMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
      if (event.button !== 0) {
        if (event.button !== 1) return;

        event.preventDefault();

        if (middleClick === "singleClickPaste") {
          selectItem(item.id);
          void dispatchItemAction("paste", item, {
            reason: "middleClickPaste",
          });
          return;
        }

        if (middleClick === "singleClickPastePlain") {
          selectItem(item.id);
          void dispatchItemAction("pastePlain", item, {
            reason: "middleClickPastePlain",
          });
          return;
        }

        if (middleClick === "singleClickCopy") {
          selectItem(item.id);
          void dispatchItemAction("copy", item, {
            reason: "middleClickCopy",
          });
          return;
        }

        if (middleClick === "singleClickCopyPlain") {
          selectItem(item.id);
          void dispatchItemAction("copyPlain", item, {
            reason: "middleClickCopyPlain",
          });
        }

        return;
      }

      selectItem(item.id);

      if (autoPaste === "singleClickPaste") {
        void dispatchItemAction("paste", item, {
          reason: "singleClickPaste",
        });
        return;
      }

      if (autoPaste === "singleClickCopy") {
        void dispatchItemAction("copy", item, {
          reason: "singleClickCopy",
        });
      }
    };

    const handleAuxClick = (event: ReactMouseEvent<HTMLDivElement>) => {
      if (event.button !== 1) return;

      event.preventDefault();
    };

    const handleDoubleClick = () => {
      if (autoPaste === "doubleClickPaste") {
        void dispatchItemAction("paste", item, {
          reason: "doubleClickPaste",
        });
        return;
      }

      if (autoPaste === "doubleClickCopy") {
        void dispatchItemAction("copy", item, {
          reason: "doubleClickCopy",
        });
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
            selectedId === null || selectionOrderInvalidatedRef.current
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
    const pendingRecovery = pendingKeyboardTargetRef.current;
    if (pendingRecovery?.afterDelete) {
      const recoveryTotal = totalValid ? total : pendingRecovery.total;
      const recoveryNextIndex = getNextKeyboardIndex(
        getItemIndexById,
        firstVisibleIndex,
        null,
        recoveryTotal,
        event.key,
        pendingRecovery.index,
      );
      if (recoveryNextIndex === null) return null;

      const item = cacheValid ? getItem(recoveryNextIndex) : null;
      if (item && totalValid) return { index: recoveryNextIndex, item };

      pendingKeyboardTargetRef.current = {
        afterDelete: true,
        index: recoveryNextIndex,
        requested: cacheValid,
        total: recoveryTotal,
      };
      if (cacheValid && !item) loadItemAt(recoveryNextIndex);
      return null;
    }

    const navigationTotal = totalValid
      ? total
      : Math.max(total, pendingRecovery?.total ?? 0);
    const pendingIndex = pendingRecovery?.index ?? null;
    const activeSelectedId = selectedIdRef.current;
    const selectedIndex = selectionOrderInvalidatedRef.current
      ? null
      : (getItemIndexById(activeSelectedId ?? "") ??
        selectedIndexRef.current ??
        lastKnownSelectedIndexRef.current);
    if (
      activeSelectedId !== null &&
      selectedIndex === null &&
      pendingIndex === null
    ) {
      return null;
    }
    if (
      activeSelectedId !== null &&
      pendingIndex === null &&
      selectedIndex !== null &&
      (selectedIndex < 0 || selectedIndex >= navigationTotal)
    ) {
      return null;
    }

    const nextIndex = getNextKeyboardIndex(
      getItemIndexById,
      firstVisibleIndex,
      activeSelectedId,
      navigationTotal,
      event.key,
      pendingIndex ?? selectedIndex,
    );
    if (nextIndex === null) return null;

    const item = getItem(nextIndex);
    if (!item) {
      pendingKeyboardTargetRef.current = {
        index: nextIndex,
        requested: cacheValid,
        total,
      };
      if (cacheValid) {
        loadItemAt(nextIndex);
      } else if (!fetching) {
        reloadCurrentRange(deferredRefreshTotalRef.current);
      }
      return null;
    }

    return { index: nextIndex, item };
  }

  /**
   * 直接选中条目时取消尚未完成的键盘导航。
   */
  function selectItem(id: string) {
    pendingQuickPasteRef.current = null;
    pendingKeyboardTargetRef.current = null;
    setSelectedState(id);
  }

  /**
   * 统一完成即时或分页加载后的键盘选中、滚动与预览移动。
   */
  function applyKeyboardTarget(index: number, item: ClipboardItem) {
    pendingKeyboardTargetRef.current = null;
    setSelectedState(item.id, index);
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
