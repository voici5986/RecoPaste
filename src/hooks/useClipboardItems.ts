import { useCallback, useEffect, useRef, useState } from "react";
import { listClipboardItems } from "@/commands";
import type { ClipboardItem, ClipboardItemQuery } from "@/types/clipboard";

/**
 * 后端分页大小。保持略大于一屏的原有取值，range cache 以此对齐请求边界。
 */
const PAGE_SIZE = 30;
const PRELOAD_ROWS = 30;
const CACHE_MAX_ROWS = 180;
const CACHE_KEEP_RADIUS = 90;

interface ClipboardItemsRange {
  end: number;
  start: number;
}

interface FetchRangeOptions {
  force?: boolean;
  replace?: boolean;
  refreshTotal?: boolean;
  token: number;
}

/**
 * 剪贴板列表 range cache：Rust 仍是查询、排序、搜索和 payload 裁剪的唯一真相；
 * 前端只按 Virtuoso 的可视范围缓存少量已加载行，避免无限滚动后持有完整列表。
 * paused 保留缓存并暂停查询；恢复时合并隐藏期变化，仅补拉最新查询或当前范围。
 */
export const useClipboardItems = (
  query: ClipboardItemQuery,
  paused = false,
) => {
  const queryRef = useRef(query);
  const pausedRef = useRef(paused);
  const pendingResetRef = useRef(false);
  const pendingRefreshRef = useRef(false);
  pausedRef.current = paused;

  const requestTokenRef = useRef(0);
  const requestSequenceRef = useRef(0);
  const committedSequenceRef = useRef(0);
  const itemsRef = useRef(new Map<number, ClipboardItem>());
  const loadedIndicesRef = useRef(new Set<number>());
  const itemsValidRef = useRef(false);
  const totalRef = useRef(0);
  const totalValidRef = useRef(false);
  const loadingRangesRef = useRef<ClipboardItemsRange[]>([]);
  const loadedInitialRef = useRef(false);
  const viewRangeRef = useRef<ClipboardItemsRange>({
    end: PAGE_SIZE - 1,
    start: 0,
  });

  const [items, setItems] = useState(() => new Map<number, ClipboardItem>());
  const [total, setTotal] = useState(0);
  const [totalValid, setTotalValid] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadedInitial, setLoadedInitial] = useState(false);
  const [loadingRangeCount, setLoadingRangeCount] = useState(0);

  const commitItems = useCallback((nextItems: Map<number, ClipboardItem>) => {
    itemsRef.current = nextItems;
    setItems(nextItems);
  }, []);

  const commitTotal = useCallback((nextTotal: number) => {
    totalRef.current = nextTotal;
    setTotal(nextTotal);
  }, []);

  const commitTotalValid = useCallback((nextTotalValid: boolean) => {
    totalValidRef.current = nextTotalValid;
    setTotalValid(nextTotalValid);
  }, []);

  const commitLoadedInitial = useCallback((nextLoadedInitial: boolean) => {
    loadedInitialRef.current = nextLoadedInitial;
    setLoadedInitial(nextLoadedInitial);
  }, []);

  const resetLoadingRanges = useCallback(() => {
    loadingRangesRef.current = [];
    setLoadingRangeCount(0);
  }, []);

  const addLoadingRange = useCallback((range: ClipboardItemsRange) => {
    loadingRangesRef.current = [...loadingRangesRef.current, range];
    setLoadingRangeCount(loadingRangesRef.current.length);
  }, []);

  const removeLoadingRange = useCallback((range: ClipboardItemsRange) => {
    loadingRangesRef.current = loadingRangesRef.current.filter((current) => {
      return current !== range;
    });
    setLoadingRangeCount(loadingRangesRef.current.length);
  }, []);

  const fetchRange = useCallback(
    async function requestRange(
      rawStartIndex: number,
      rawEndIndex: number,
      options: FetchRangeOptions,
    ): Promise<void> {
      if (pausedRef.current) return;

      const range = normalizeFetchRange(
        rawStartIndex,
        rawEndIndex,
        totalValidRef.current ? totalRef.current : 0,
      );
      if (range === null) return;

      if (!options.force) {
        if (
          itemsValidRef.current &&
          isRangeLoaded(loadedIndicesRef.current, range)
        )
          return;
        if (hasCoveringLoadingRange(loadingRangesRef.current, range)) return;
      }

      const sequence = ++requestSequenceRef.current;
      addLoadingRange(range);
      const cacheWasInvalid = !itemsValidRef.current;

      try {
        const query = queryRef.current;
        const isStale = () => {
          return options.token !== requestTokenRef.current || pausedRef.current;
        };
        const includeTotal = options.refreshTotal ?? !totalValidRef.current;
        let page = await listClipboardItems({
          ...query,
          includeTotal,
          limit: range.end - range.start + 1,
          offset: range.start,
        });
        if (isStale()) return;

        // 空深页可能来自清理或导入造成的越界；用一次精确计数校正缓存边界。
        if (
          page.total === null &&
          page.list.length === 0 &&
          range.start > 0 &&
          range.start < totalRef.current
        ) {
          page = await listClipboardItems({
            ...query,
            includeTotal: true,
            limit: range.end - range.start + 1,
            offset: range.start,
          });
          if (isStale()) return;
        }

        const pageTotal = page.total ?? totalRef.current;

        // 深页刷新还需恢复置顶区。导入导致旧页越界时直接使用新首页。
        const outOfBounds = range.start >= pageTotal;
        let head = range.start === 0 ? page : null;
        if (
          range.start > 0 &&
          pageTotal > 0 &&
          (options.replace || outOfBounds || cacheWasInvalid)
        ) {
          head = await listClipboardItems({
            ...query,
            includeTotal: false,
            limit: PAGE_SIZE,
            offset: 0,
          });
          if (isStale()) return;
        }

        // 置顶项可能跨页。只在整页均为置顶时继续读取。
        const leading = head ? [...head.list] : [];
        while (
          head?.hasMore &&
          head.list.length > 0 &&
          head.list.every((item) => {
            return item.isPinned;
          })
        ) {
          head = await listClipboardItems({
            ...query,
            includeTotal: false,
            limit: PAGE_SIZE,
            offset: leading.length,
          });
          if (isStale()) return;
          leading.push(...head.list);
        }

        const nextTotal = Math.max(0, page.total ?? totalRef.current);
        // 同一轮并发分页允许旧响应补齐缺口，但不能覆盖较新行或回退总数。
        const fillOnly = sequence < committedSequenceRef.current;
        if (fillOnly && nextTotal !== totalRef.current) {
          const view = viewRangeRef.current;
          const visible = {
            end: Math.min(view.end, totalRef.current - 1),
            start: view.start,
          };
          if (
            visible.start <= range.end &&
            visible.end >= range.start &&
            visible.start <= visible.end &&
            !isRangeLoaded(loadedIndicesRef.current, visible)
          ) {
            await requestRange(visible.start, visible.end, {
              force: true,
              token: options.token,
            });
          }
          return;
        }
        if (!fillOnly) committedSequenceRef.current = sequence;
        const nextItems =
          !fillOnly && (options.replace || outOfBounds || cacheWasInvalid)
            ? new Map<number, ClipboardItem>()
            : new Map(itemsRef.current);
        const nextLoadedIndices =
          !fillOnly && (options.replace || outOfBounds || cacheWasInvalid)
            ? new Set<number>()
            : new Set(loadedIndicesRef.current);

        if (!fillOnly && range.start >= nextTotal) {
          viewRangeRef.current = { end: PAGE_SIZE - 1, start: 0 };
        }
        if (range.start > 0)
          page.list.forEach((item, offset) => {
            const index = range.start + offset;
            if (index < nextTotal && (!fillOnly || !nextItems.has(index))) {
              nextItems.set(index, item);
              nextLoadedIndices.add(index);
            }
          });
        leading.forEach((item, index) => {
          if (index < nextTotal && (!fillOnly || !nextItems.has(index))) {
            nextItems.set(index, item);
            nextLoadedIndices.add(index);
          }
        });

        trimCache(nextItems, viewRangeRef.current, nextTotal);
        for (const index of nextLoadedIndices) {
          if (!nextItems.has(index)) nextLoadedIndices.delete(index);
        }
        commitItems(nextItems);
        loadedIndicesRef.current = nextLoadedIndices;
        itemsValidRef.current = true;
        if (page.total !== null) {
          commitTotal(nextTotal);
          commitTotalValid(true);
        }
        commitLoadedInitial(true);
      } catch {
        // 命令包装层已统一 log + toast；这里只避免初始请求失败后卡在 loading。
        if (
          options.token === requestTokenRef.current &&
          !loadedInitialRef.current
        ) {
          commitItems(new Map());
          itemsValidRef.current = false;
          commitTotal(0);
          commitTotalValid(false);
          commitLoadedInitial(true);
        }
      } finally {
        if (options.token === requestTokenRef.current) {
          removeLoadingRange(range);
          setLoading(false);
        }
      }
    },
    [
      addLoadingRange,
      commitItems,
      commitLoadedInitial,
      commitTotal,
      commitTotalValid,
      removeLoadingRange,
    ],
  );

  const reload = useCallback(
    (refreshTotal = true) => {
      itemsValidRef.current = false;
      loadedIndicesRef.current.clear();
      if (refreshTotal) {
        commitTotalValid(false);
      }
      if (pausedRef.current) {
        pendingRefreshRef.current = true;
        return;
      }

      const token = requestTokenRef.current + 1;
      requestTokenRef.current = token;
      resetLoadingRanges();
      if (!loadedInitialRef.current) {
        commitItems(new Map());
        commitLoadedInitial(false);
        setLoading(true);
      }
      viewRangeRef.current = {
        end: PAGE_SIZE - 1,
        start: 0,
      };

      void fetchRange(0, PAGE_SIZE - 1, {
        force: true,
        refreshTotal: refreshTotal || !totalValidRef.current,
        replace: true,
        token,
      });
    },
    [
      commitItems,
      commitLoadedInitial,
      commitTotalValid,
      fetchRange,
      resetLoadingRanges,
    ],
  );

  const resetAndReload = useCallback(() => {
    itemsValidRef.current = false;
    commitTotalValid(false);
    loadedIndicesRef.current.clear();
    if (pausedRef.current) {
      pendingResetRef.current = true;
      return;
    }

    pendingResetRef.current = false;
    pendingRefreshRef.current = false;
    const token = requestTokenRef.current + 1;
    requestTokenRef.current = token;
    resetLoadingRanges();
    commitItems(new Map());
    loadedIndicesRef.current.clear();
    commitLoadedInitial(false);
    setLoading(true);
    viewRangeRef.current = {
      end: PAGE_SIZE - 1,
      start: 0,
    };

    void fetchRange(0, PAGE_SIZE - 1, {
      force: true,
      refreshTotal: true,
      replace: true,
      token,
    });
  }, [
    commitItems,
    commitLoadedInitial,
    commitTotalValid,
    fetchRange,
    resetLoadingRanges,
  ]);

  const reloadCurrentRange = useCallback(() => {
    if (pausedRef.current) {
      pendingRefreshRef.current = true;
      return;
    }

    const token = requestTokenRef.current + 1;
    requestTokenRef.current = token;
    resetLoadingRanges();
    itemsValidRef.current = false;
    loadedIndicesRef.current.clear();
    commitItems(new Map());

    const { end, start } = viewRangeRef.current;
    void fetchRange(start - PRELOAD_ROWS, end + PRELOAD_ROWS, {
      force: true,
      refreshTotal: !totalValidRef.current,
      replace: true,
      token,
    });
  }, [commitItems, fetchRange, resetLoadingRanges]);

  const loadRange = useCallback(
    (startIndex: number, endIndex: number) => {
      viewRangeRef.current = {
        end: Math.max(startIndex, endIndex),
        start: Math.max(0, Math.min(startIndex, endIndex)),
      };

      void fetchRange(startIndex - PRELOAD_ROWS, endIndex + PRELOAD_ROWS, {
        token: requestTokenRef.current,
      });
    },
    [fetchRange],
  );

  const invalidateItems = useCallback(() => {
    requestTokenRef.current += 1;
    resetLoadingRanges();
    itemsValidRef.current = false;
    loadedIndicesRef.current.clear();
  }, [resetLoadingRanges]);

  const invalidateTotal = useCallback(() => {
    invalidateItems();
    commitTotalValid(false);
  }, [commitTotalValid, invalidateItems]);

  const getItem = useCallback(
    (index: number) => {
      return items.get(index) ?? null;
    },
    [items],
  );

  const findItemById = useCallback(
    (id: string) => {
      for (const item of items.values()) {
        if (item.id === id) return item;
      }

      return null;
    },
    [items],
  );

  const getItemIndexById = useCallback((id: string) => {
    for (const [index, item] of itemsRef.current) {
      if (item.id === id) return index;
    }

    return null;
  }, []);

  const removeItemById = useCallback(
    (id: string) => {
      const removeIndex = getItemIndexById(id);
      if (removeIndex === null) {
        invalidateTotal();
        reloadCurrentRange();
        return;
      }

      requestTokenRef.current += 1;
      resetLoadingRanges();
      itemsValidRef.current = false;
      loadedIndicesRef.current.clear();

      const nextItems = new Map<number, ClipboardItem>();
      for (const [index, item] of itemsRef.current) {
        if (item.id === id) continue;

        nextItems.set(index > removeIndex ? index - 1 : index, item);
      }

      const nextTotal = Math.max(0, totalRef.current - 1);
      trimCache(nextItems, viewRangeRef.current, nextTotal);
      commitItems(nextItems);
      commitTotal(nextTotal);
      void fetchRange(
        viewRangeRef.current.start - PRELOAD_ROWS,
        viewRangeRef.current.end + PRELOAD_ROWS,
        {
          force: true,
          refreshTotal: !totalValidRef.current,
          token: requestTokenRef.current,
        },
      );
    },
    [
      commitItems,
      commitTotal,
      fetchRange,
      getItemIndexById,
      invalidateTotal,
      reloadCurrentRange,
      resetLoadingRanges,
    ],
  );

  const patchItemById = useCallback(
    (id: string, patch: Partial<ClipboardItem>) => {
      const index = getItemIndexById(id);
      if (index === null) return;

      const current = itemsRef.current.get(index);
      if (!current) return;

      const nextItems = new Map(itemsRef.current);
      nextItems.set(index, { ...current, ...patch });
      commitItems(nextItems);
    },
    [commitItems, getItemIndexById],
  );

  useEffect(() => {
    queryRef.current = {
      favorite: query.favorite,
      group: query.group,
      groupId: query.groupId,
      keyword: query.keyword,
      kind: query.kind,
      pinned: query.pinned,
      sort: query.sort,
    };
    resetAndReload();
  }, [
    resetAndReload,
    query.favorite,
    query.group,
    query.groupId,
    query.keyword,
    query.kind,
    query.pinned,
    query.sort,
  ]);

  // 隐藏时保留缓存并丢弃进行中查询的结果；恢复时只消费最新查询或当前可视范围。
  useEffect(() => {
    if (paused) {
      invalidateTotal();
      pendingRefreshRef.current = true;
      return;
    }

    if (pendingResetRef.current) {
      resetAndReload();
      return;
    }

    if (!pendingRefreshRef.current) return;

    pendingRefreshRef.current = false;
    reloadCurrentRange();
  }, [invalidateTotal, paused, reloadCurrentRange, resetAndReload]);

  return {
    findItemById,
    getItem,
    getItemIndexById,
    invalidateItems,
    invalidateTotal,
    loadedInitial,
    loading,
    loadingMore: loadingRangeCount > 0 && loadedInitial,
    loadRange,
    patchItemById,
    reload,
    reloadCurrentRange,
    removeItemById,
    total,
    totalValid,
  };
};

function normalizeFetchRange(
  rawStartIndex: number,
  rawEndIndex: number,
  total: number,
): ClipboardItemsRange | null {
  if (rawEndIndex < 0) return null;

  const maxKnownIndex = total > 0 ? total - 1 : Math.max(0, rawEndIndex);
  const clampedStart = Math.max(0, Math.min(rawStartIndex, maxKnownIndex));
  const clampedEnd = Math.max(
    clampedStart,
    Math.min(rawEndIndex, maxKnownIndex),
  );
  const start = Math.floor(clampedStart / PAGE_SIZE) * PAGE_SIZE;
  const end = Math.ceil((clampedEnd + 1) / PAGE_SIZE) * PAGE_SIZE - 1;

  return {
    end: total > 0 ? Math.min(end, total - 1) : end,
    start,
  };
}

function isRangeLoaded(loadedIndices: Set<number>, range: ClipboardItemsRange) {
  for (let index = range.start; index <= range.end; index += 1) {
    if (!loadedIndices.has(index)) return false;
  }

  return true;
}

function hasCoveringLoadingRange(
  ranges: ClipboardItemsRange[],
  target: ClipboardItemsRange,
) {
  return ranges.some((range) => {
    return range.start <= target.start && range.end >= target.end;
  });
}

function trimCache(
  items: Map<number, ClipboardItem>,
  viewRange: ClipboardItemsRange,
  total: number,
) {
  for (const index of items.keys()) {
    if (index >= total) items.delete(index);
  }
  if (items.size <= CACHE_MAX_ROWS) return;

  const center = Math.floor((viewRange.start + viewRange.end) / 2);
  const keepStart = Math.max(0, center - CACHE_KEEP_RADIUS);
  const keepEnd = Math.min(total - 1, center + CACHE_KEEP_RADIUS);
  const leadingPinnedEnd = getLeadingPinnedEnd(items);

  for (const [index] of items) {
    if (index <= leadingPinnedEnd) continue;
    if (index < keepStart || index > keepEnd) items.delete(index);
  }
}

function getLeadingPinnedEnd(items: Map<number, ClipboardItem>) {
  let index = 0;
  let lastPinnedIndex = -1;

  while (true) {
    const item = items.get(index);
    if (!item?.isPinned) return lastPinnedIndex;

    lastPinnedIndex = index;
    index += 1;
  }
}
