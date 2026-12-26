import { useUnmount } from "ahooks";
import { useCallback, useEffect, useRef, useState } from "react";
import { listClipboardItems, resolveClipboardListFiles } from "@/commands";
import type {
  ClipboardItem,
  ClipboardItemCursor,
  ClipboardItemQuery,
} from "@/types/clipboard";
import { log } from "@/utils/log";

/**
 * 后端分页大小。保持略大于一屏的原有取值，range cache 以此对齐请求边界。
 */
const PAGE_SIZE = 30;
const PRELOAD_ROWS = 30;
const CACHE_MAX_ROWS = 180;
const CACHE_KEEP_RADIUS = 90;
const CURSOR_ANCHOR_LIMIT = 256;

interface ClipboardItemsRange {
  end: number;
  start: number;
}

interface FetchRangeOptions {
  force?: boolean;
  replace?: boolean;
  retryAttempt?: boolean;
  refreshTotal?: boolean;
  token: number;
}

/**
 * 剪贴板列表 range cache：Rust 仍是查询、排序、搜索和 payload 裁剪的唯一真相；
 * 前端只按 Virtuoso 的可视范围缓存少量已加载行，避免无限滚动后持有完整列表。
 * 休眠保留已提交的视口，恢复时只补刷变更或未完成的查询。
 */
export const useClipboardItems = (
  query: ClipboardItemQuery,
  paused = false,
  selectedId: string | null = null,
) => {
  const queryKey = buildQueryKey(query);
  const queryRef = useRef(query);
  const queryKeyRef = useRef(queryKey);
  const queryInitializedRef = useRef(false);
  const pausedRef = useRef(paused);
  const pendingResetRef = useRef(false);
  const pendingRefreshRef = useRef(false);
  const pendingRefreshTotalRef = useRef(false);
  pausedRef.current = paused;

  const requestTokenRef = useRef(0);
  const readControllerRef = useRef<AbortController | null>(null);
  const cursorAnchorsRef = useRef(new Map<number, ClipboardItemCursor>());
  const requestSequenceRef = useRef(0);
  const committedSequenceRef = useRef(0);
  const totalRequestsRef = useRef(new Map<number, Promise<number | null>>());
  const fileBatchesRef = useRef(new Set<Map<string, ClipboardItem>>());
  const fileRefreshQueuedRef = useRef(false);
  const fileRetryTimerRef = useRef<number | null>(null);
  const fileRetryScheduledRef = useRef(false);
  const itemsRef = useRef(new Map<number, ClipboardItem>());
  const loadedIndicesRef = useRef(new Set<number>());
  const cacheValidRef = useRef(false);
  const totalRef = useRef(0);
  const totalValidRef = useRef(false);
  const loadingRangesRef = useRef<ClipboardItemsRange[]>([]);
  const failedRangesRef = useRef<ClipboardItemsRange[]>([]);
  const loadedInitialRef = useRef(false);
  const pointIndexRef = useRef<number | null>(null);
  const viewRangeRef = useRef<ClipboardItemsRange>({
    end: PAGE_SIZE - 1,
    start: 0,
  });

  const [items, setItems] = useState(() => new Map<number, ClipboardItem>());
  const [cacheValid, setCacheValid] = useState(false);
  const [total, setTotal] = useState(0);
  const [totalFailed, setTotalFailed] = useState(false);
  const [totalValid, setTotalValid] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadedInitial, setLoadedInitial] = useState(false);
  const [loadingRangeCount, setLoadingRangeCount] = useState(0);
  const [fetchFailureVersion, setFetchFailureVersion] = useState(0);
  const [nonRetryFailureVersion, setNonRetryFailureVersion] = useState(0);
  const [hasFetchFailure, setHasFetchFailure] = useState(false);
  const [hasPendingRefresh, setHasPendingRefresh] = useState(false);
  const [loadedQueryKey, setLoadedQueryKey] = useState<string | null>(null);

  const commitItems = useCallback((nextItems: Map<number, ClipboardItem>) => {
    itemsRef.current = nextItems;
    setItems(nextItems);
  }, []);

  useUnmount(() => {
    advanceReadGeneration(
      requestTokenRef,
      readControllerRef,
      cursorAnchorsRef,
      fileRetryTimerRef,
      fileRetryScheduledRef,
    );
    fileRefreshQueuedRef.current = false;
    cacheValidRef.current = false;
  });

  /**
   * 只补全可见的文件记录。最多保留两批在途请求，滚动积压时只重查最新视口。
   * 用文件数组引用识别刷新后的同 ID 行，同时保留在途期间修改的收藏、备注等字段。
   */
  const refreshVisibleFiles = useCallback(
    async function refreshFiles() {
      if (pausedRef.current || !cacheValidRef.current) return;
      const batches = fileBatchesRef.current;
      if (batches.size >= 2) {
        fileRefreshQueuedRef.current = true;
        return;
      }

      const token = requestTokenRef.current;
      const { start, end } = viewRangeRef.current;
      const batch = new Map<string, ClipboardItem>();
      const pinnedEnd = getLeadingPinnedEnd(itemsRef.current);
      for (const [index, item] of itemsRef.current) {
        if (
          (index > pinnedEnd && (index < start || index > end)) ||
          item.fileEntries?.[0]?.exists !== null
        )
          continue;
        if (
          Array.from(batches).some((active) => {
            const activeItem = active.get(item.id);
            return (
              activeItem !== void 0 &&
              activeItem.contentHash === item.contentHash
            );
          })
        )
          continue;
        batch.set(item.id, item);
        if (batch.size === PAGE_SIZE) break;
      }
      if (!batch.size) return;
      batches.add(batch);

      try {
        readControllerRef.current ??= new AbortController();
        const details = await resolveClipboardListFiles(
          [...batch.keys()],
          readControllerRef.current.signal,
        );
        if (token !== requestTokenRef.current || pausedRef.current) return;

        const updates = new Map(
          details.map((detail) => {
            return [detail.id, detail] as const;
          }),
        );
        const next = new Map(itemsRef.current);
        let changed = false;
        for (const [index, item] of next) {
          const detail = updates.get(item.id);
          if (
            !detail ||
            detail.contentHash !== item.contentHash ||
            batch.get(item.id)?.fileEntries !== item.fileEntries
          )
            continue;
          next.set(index, {
            ...item,
            fileEntries: detail.fileEntries,
            filesPreviewKind: detail.filesPreviewKind,
          });
          changed = true;
        }
        if (changed) {
          commitItems(next);
        }
        fileRetryScheduledRef.current = false;
        // Continue with the next page only when unresolved rows remain outside
        // this batch. Failed rows are retried by the delayed retry path above.
        if (batch.size === PAGE_SIZE) {
          const pinnedEnd = getLeadingPinnedEnd(itemsRef.current);
          fileRefreshQueuedRef.current = [...itemsRef.current].some(
            ([index, item]) => {
              return (
                item.fileEntries?.[0]?.exists === null &&
                !batch.has(item.id) &&
                (index <= pinnedEnd ||
                  (index >= viewRangeRef.current.start &&
                    index <= viewRangeRef.current.end))
              );
            },
          );
        }
      } catch {
        if (token === requestTokenRef.current) {
          log.warn("clipboard file details unavailable", { count: batch.size });
          if (!fileRetryScheduledRef.current) {
            fileRetryScheduledRef.current = true;
            fileRetryTimerRef.current = window.setTimeout(() => {
              fileRetryTimerRef.current = null;
              fileRetryScheduledRef.current = false;
              if (token === requestTokenRef.current) void refreshFiles();
            }, 250);
          }
        }
      } finally {
        batches.delete(batch);
        if (fileRefreshQueuedRef.current || token !== requestTokenRef.current) {
          fileRefreshQueuedRef.current = false;
          void refreshFiles();
        }
      }
    },
    [commitItems],
  );

  const commitCacheValid = useCallback((nextCacheValid: boolean) => {
    cacheValidRef.current = nextCacheValid;
    setCacheValid(nextCacheValid);
  }, []);

  const commitTotal = useCallback((nextTotal: number) => {
    totalRef.current = nextTotal;
    setTotal(nextTotal);
  }, []);

  const commitTotalValid = useCallback((nextTotalValid: boolean) => {
    totalValidRef.current = nextTotalValid;
    setTotalValid(nextTotalValid);
    if (nextTotalValid) setTotalFailed(false);
  }, []);

  /**
   * 同一查询代次共享在途计数。仅当前代次可更新总数并裁剪缓存。
   */
  const requestExactTotal = useCallback(
    (query: ClipboardItemQuery, token: number) => {
      const pending = totalRequestsRef.current.get(token);
      if (pending) return pending;

      const request = (async () => {
        try {
          const page = await listClipboardItems({
            signal: readControllerRef.current?.signal,
            ...query,
            includeTotal: true,
            limit: 0,
            offset: 0,
          });
          if (token !== requestTokenRef.current) return null;
          if (page.total === null) {
            if (!totalValidRef.current) setTotalFailed(true);
            return null;
          }

          const nextTotal = Math.max(0, page.total);
          commitTotal(nextTotal);
          commitTotalValid(true);

          const nextItems = new Map(itemsRef.current);
          trimCache(
            nextItems,
            viewRangeRef.current,
            nextTotal,
            pointIndexRef.current,
          );
          const nextLoadedIndices = new Set(loadedIndicesRef.current);
          for (const index of nextLoadedIndices) {
            if (index >= nextTotal || !nextItems.has(index)) {
              nextLoadedIndices.delete(index);
            }
          }
          if (nextItems.size !== itemsRef.current.size) {
            commitItems(nextItems);
          }
          loadedIndicesRef.current = nextLoadedIndices;

          return nextTotal;
        } catch {
          if (token === requestTokenRef.current && !totalValidRef.current) {
            setTotalFailed(true);
          }
          return null;
        } finally {
          totalRequestsRef.current.delete(token);
        }
      })();

      totalRequestsRef.current.set(token, request);
      return request;
    },
    [commitItems, commitTotal, commitTotalValid],
  );

  const commitLoadedInitial = useCallback((nextLoadedInitial: boolean) => {
    loadedInitialRef.current = nextLoadedInitial;
    setLoadedInitial(nextLoadedInitial);
  }, []);

  const commitPendingRefresh = useCallback((pending: boolean) => {
    if (!pending) pendingRefreshTotalRef.current = false;
    pendingRefreshRef.current = pending;
    setHasPendingRefresh(pending);
  }, []);

  const resetLoadingRanges = useCallback(() => {
    setTotalFailed(false);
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
          cacheValidRef.current &&
          isRangeLoaded(loadedIndicesRef.current, range)
        )
          return;
        if (hasCoveringLoadingRange(loadingRangesRef.current, range)) return;
      }

      const sequence = ++requestSequenceRef.current;
      addLoadingRange(range);
      const cacheWasInvalid = !cacheValidRef.current;
      const startedAt = performance.now();
      let pageRequestCount = 0;
      let returnedRowCount = 0;

      try {
        const query = queryRef.current;
        const requestQueryKey = queryKeyRef.current;
        const isStale = () => {
          return options.token !== requestTokenRef.current || pausedRef.current;
        };
        const refreshTotal = options.refreshTotal ?? !totalValidRef.current;
        const cursorAnchor = findCursorAnchor(
          cursorAnchorsRef.current,
          range.start,
        );
        const cursorOffset = cursorAnchor
          ? range.start - cursorAnchor.index - 1
          : range.start;
        const pageRequest = listClipboardItems({
          signal: readControllerRef.current?.signal,
          ...query,
          after: cursorAnchor?.cursor,
          includeTotal: false,
          limit: range.end - range.start + 1,
          offset: cursorOffset,
        });
        const page = await pageRequest;
        pageRequestCount += 1;
        returnedRowCount += page.list.length;
        if (isStale()) return;
        cacheCursorAnchors(cursorAnchorsRef.current, range.start, page.list);

        let pageTotal = page.total;
        if (pageTotal === null && !page.hasMore) {
          if (range.start === 0 || page.list.length > 0) {
            pageTotal = range.start + page.list.length;
          } else {
            // 空深页说明旧边界不再可靠，不能用 offset 推导实际总数。
            if (sequence < committedSequenceRef.current) return;
            commitTotalValid(false);
            pageTotal = await requestExactTotal(query, options.token);
            if (isStale()) return;
          }
        } else if (refreshTotal && page.hasMore) {
          void requestExactTotal(query, options.token);
        }

        // 深页刷新还需恢复置顶区。导入导致旧页越界时直接使用新首页。
        const knownTotal =
          pageTotal ?? (totalValidRef.current ? totalRef.current : null);
        const outOfBounds =
          (knownTotal !== null && range.start >= knownTotal) ||
          (range.start > 0 && page.list.length === 0);
        let head = range.start === 0 ? page : null;
        if (
          range.start > 0 &&
          (knownTotal ?? totalRef.current) > 0 &&
          (options.replace || outOfBounds || cacheWasInvalid)
        ) {
          head = await listClipboardItems({
            signal: readControllerRef.current?.signal,
            ...query,
            includeTotal: false,
            limit: PAGE_SIZE,
            offset: 0,
          });
          pageRequestCount += 1;
          returnedRowCount += head.list.length;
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
            signal: readControllerRef.current?.signal,
            ...query,
            includeTotal: false,
            limit: PAGE_SIZE,
            offset: leading.length,
          });
          pageRequestCount += 1;
          returnedRowCount += head.list.length;
          if (isStale()) return;
          leading.push(...head.list);
        }
        if (head) cacheCursorAnchors(cursorAnchorsRef.current, 0, leading);

        const repairedHeadTotal =
          outOfBounds && head && !head.hasMore ? leading.length : null;
        // 等待首页和跨页置顶期间，独立计数可能已经完成。
        const committedTotal =
          pageTotal ??
          (totalValidRef.current ? totalRef.current : repairedHeadTotal);
        const estimatedStart = outOfBounds && head ? 0 : range.start;
        const estimatedRows =
          outOfBounds && head ? leading.length : page.list.length;
        const estimatedHasMore =
          outOfBounds && head ? head.hasMore : page.hasMore;
        const nextTotal = Math.max(
          0,
          committedTotal ??
            Math.max(
              outOfBounds ? 0 : totalRef.current,
              estimatedStart +
                estimatedRows +
                (estimatedHasMore ? PAGE_SIZE : 0),
            ),
        );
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
        const shouldResetCache =
          !fillOnly &&
          (options.replace ||
            outOfBounds ||
            (cacheWasInvalid && !cacheValidRef.current));
        const nextItems = shouldResetCache
          ? new Map<number, ClipboardItem>()
          : new Map(itemsRef.current);
        const nextLoadedIndices = shouldResetCache
          ? new Set<number>()
          : new Set(loadedIndicesRef.current);

        if (!fillOnly && range.start >= nextTotal) {
          viewRangeRef.current = { end: PAGE_SIZE - 1, start: 0 };
        }
        const cacheRow = (item: ClipboardItem, index: number) => {
          const cached = nextItems.get(index);
          if (index >= nextTotal || (fillOnly && cached)) return;

          // Keep the pending file-array identity so an in-flight details batch
          // can still commit after an overlapping page refresh replaces the row.
          const nextItem =
            cached &&
            cached.id === item.id &&
            cached.contentHash === item.contentHash &&
            cached.fileEntries?.[0]?.exists === null &&
            item.fileEntries?.[0]?.exists === null
              ? {
                  ...item,
                  fileEntries: cached.fileEntries,
                  filesPreviewKind: cached.filesPreviewKind,
                }
              : item;
          nextItems.set(index, nextItem);
          nextLoadedIndices.add(index);
        };
        if (range.start > 0) {
          page.list.forEach((item, offset) => {
            cacheRow(item, range.start + offset);
          });
        }
        leading.forEach(cacheRow);

        trimCache(
          nextItems,
          viewRangeRef.current,
          nextTotal,
          pointIndexRef.current,
        );
        for (const index of nextLoadedIndices) {
          if (!nextItems.has(index)) nextLoadedIndices.delete(index);
        }
        commitItems(nextItems);
        loadedIndicesRef.current = nextLoadedIndices;
        commitCacheValid(true);
        void refreshVisibleFiles();
        failedRangesRef.current = failedRangesRef.current.filter(
          (failedRange) => {
            return !rangeContains(range, failedRange);
          },
        );
        setHasFetchFailure(failedRangesRef.current.length > 0);
        commitTotal(nextTotal);
        if (committedTotal !== null) {
          commitTotalValid(true);
        }
        commitLoadedInitial(true);
        if (range.start === 0 || head !== null) {
          setLoadedQueryKey(requestQueryKey);
        }
      } catch {
        // 命令包装层已统一 log + toast；这里只避免初始请求失败后卡在 loading。
        if (options.token === requestTokenRef.current) {
          if (
            !failedRangesRef.current.some((failedRange) => {
              return (
                failedRange.start === range.start &&
                failedRange.end === range.end
              );
            })
          ) {
            failedRangesRef.current = [...failedRangesRef.current, range];
          }
          setHasFetchFailure(true);
          setFetchFailureVersion((version) => {
            return version + 1;
          });
          if (!options.retryAttempt) {
            setNonRetryFailureVersion((version) => {
              return version + 1;
            });
          }
        }
        if (
          options.token === requestTokenRef.current &&
          !loadedInitialRef.current
        ) {
          commitItems(new Map());
          commitCacheValid(false);
          commitTotal(0);
          commitTotalValid(false);
          commitLoadedInitial(true);
        }
      } finally {
        const elapsedMs = Math.round(performance.now() - startedAt);
        if (elapsedMs >= 100) {
          log.info("clipboard.load_range_ms", {
            elapsedMs,
            end: range.end,
            pageRequestCount,
            returnedRowCount,
            start: range.start,
          });
        }

        if (options.token === requestTokenRef.current) {
          removeLoadingRange(range);
          setLoading(false);
        }
      }
    },
    [
      addLoadingRange,
      commitItems,
      commitCacheValid,
      commitLoadedInitial,
      commitTotal,
      commitTotalValid,
      removeLoadingRange,
      refreshVisibleFiles,
      requestExactTotal,
    ],
  );

  const reload = useCallback(
    (refreshTotal = true) => {
      const shouldRefreshTotal = refreshTotal || pendingRefreshTotalRef.current;
      commitCacheValid(false);
      loadedIndicesRef.current.clear();
      failedRangesRef.current = [];
      setHasFetchFailure(false);
      if (shouldRefreshTotal) {
        commitTotalValid(false);
      }
      if (pausedRef.current) {
        commitPendingRefresh(true);
        return;
      }
      commitPendingRefresh(false);

      const token = advanceReadGeneration(
        requestTokenRef,
        readControllerRef,
        cursorAnchorsRef,
        fileRetryTimerRef,
        fileRetryScheduledRef,
      );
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
        refreshTotal: shouldRefreshTotal || !totalValidRef.current,
        replace: true,
        token,
      });
    },
    [
      commitItems,
      commitCacheValid,
      commitLoadedInitial,
      commitPendingRefresh,
      commitTotalValid,
      fetchRange,
      resetLoadingRanges,
    ],
  );

  const resetAndReload = useCallback(() => {
    pointIndexRef.current = null;
    commitCacheValid(false);
    commitTotal(0);
    commitTotalValid(false);
    loadedIndicesRef.current.clear();
    failedRangesRef.current = [];
    setHasFetchFailure(false);
    if (pausedRef.current) {
      pendingResetRef.current = true;
      commitPendingRefresh(false);
      commitItems(new Map());
      commitLoadedInitial(false);
      setLoading(true);
      return;
    }

    pendingResetRef.current = false;
    commitPendingRefresh(false);
    const token = advanceReadGeneration(
      requestTokenRef,
      readControllerRef,
      cursorAnchorsRef,
      fileRetryTimerRef,
      fileRetryScheduledRef,
    );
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
    commitCacheValid,
    commitLoadedInitial,
    commitPendingRefresh,
    commitTotal,
    commitTotalValid,
    fetchRange,
    resetLoadingRanges,
  ]);

  /**
   * 重拉当前视口对应的缓存范围，成功前保留已显示条目。
   * 即使调用方要求复用总数，总数已失效时也会重新精确计数。
   */
  const reloadCurrentRange = useCallback(
    (refreshTotal?: boolean) => {
      failedRangesRef.current = [];
      setHasFetchFailure(false);
      if (pausedRef.current) {
        pendingRefreshTotalRef.current ||= refreshTotal !== false;
        commitPendingRefresh(true);
        return;
      }
      const shouldRefreshTotal =
        pendingRefreshTotalRef.current ||
        refreshTotal === true ||
        !totalValidRef.current;
      commitPendingRefresh(false);

      const token = advanceReadGeneration(
        requestTokenRef,
        readControllerRef,
        cursorAnchorsRef,
        fileRetryTimerRef,
        fileRetryScheduledRef,
      );
      resetLoadingRanges();
      commitCacheValid(false);
      loadedIndicesRef.current.clear();
      if (shouldRefreshTotal) commitTotalValid(false);

      const { end, start } = viewRangeRef.current;
      void fetchRange(start - PRELOAD_ROWS, end + PRELOAD_ROWS, {
        force: true,
        refreshTotal: shouldRefreshTotal,
        replace: true,
        token,
      });
    },
    [
      commitCacheValid,
      commitPendingRefresh,
      commitTotalValid,
      fetchRange,
      resetLoadingRanges,
    ],
  );

  /**
   * Retries only ranges whose latest request failed, avoiding a reload of an unrelated viewport.
   */
  const retryFailedRanges = useCallback(() => {
    if (pausedRef.current || failedRangesRef.current.length === 0) return;

    const token = advanceReadGeneration(
      requestTokenRef,
      readControllerRef,
      cursorAnchorsRef,
      fileRetryTimerRef,
      fileRetryScheduledRef,
    );
    resetLoadingRanges();
    const ranges = [...failedRangesRef.current];
    const refreshTotal = !totalValidRef.current;
    setHasFetchFailure(false);

    ranges.forEach((range, index) => {
      void fetchRange(range.start, range.end, {
        force: true,
        refreshTotal: refreshTotal && index === 0,
        replace: false,
        retryAttempt: true,
        token,
      });
    });
  }, [fetchRange, resetLoadingRanges]);

  /**
   * 点取仅额外保留最近的目标行，文件补全和刷新仍跟随实际视口。
   */
  const loadItemAt = useCallback(
    (index: number) => {
      pointIndexRef.current = index;
      void fetchRange(index, index, { token: requestTokenRef.current });
    },
    [fetchRange],
  );

  const loadRange = useCallback(
    (startIndex: number, endIndex: number) => {
      viewRangeRef.current = {
        end: Math.max(startIndex, endIndex),
        start: Math.max(0, Math.min(startIndex, endIndex)),
      };
      fileRetryScheduledRef.current = false;

      void fetchRange(startIndex - PRELOAD_ROWS, endIndex + PRELOAD_ROWS, {
        token: requestTokenRef.current,
      });
      void refreshVisibleFiles();
    },
    [fetchRange, refreshVisibleFiles],
  );

  const invalidateItems = useCallback(() => {
    advanceReadGeneration(
      requestTokenRef,
      readControllerRef,
      cursorAnchorsRef,
      fileRetryTimerRef,
      fileRetryScheduledRef,
    );
    resetLoadingRanges();
    commitCacheValid(false);
    loadedIndicesRef.current.clear();
    failedRangesRef.current = [];
    setHasFetchFailure(false);
    commitPendingRefresh(pausedRef.current);
  }, [commitCacheValid, commitPendingRefresh, resetLoadingRanges]);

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

      advanceReadGeneration(
        requestTokenRef,
        readControllerRef,
        cursorAnchorsRef,
        fileRetryTimerRef,
        fileRetryScheduledRef,
      );
      resetLoadingRanges();
      commitCacheValid(false);
      loadedIndicesRef.current.clear();

      const nextItems = new Map<number, ClipboardItem>();
      for (const [index, item] of itemsRef.current) {
        if (item.id === id) continue;

        nextItems.set(index > removeIndex ? index - 1 : index, item);
      }

      const nextTotal = Math.max(0, totalRef.current - 1);
      trimCache(
        nextItems,
        viewRangeRef.current,
        nextTotal,
        pointIndexRef.current,
      );
      commitItems(nextItems);
      commitTotal(nextTotal);
      if (pausedRef.current) {
        commitPendingRefresh(true);
        return;
      }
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
      commitCacheValid,
      commitPendingRefresh,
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
    queryKeyRef.current = queryKey;
    queryRef.current = {
      favorite: query.favorite,
      group: query.group,
      groupId: query.groupId,
      keyword: query.keyword,
      kind: query.kind,
      pinned: query.pinned,
    };
    setLoadedQueryKey(null);

    if (!queryInitializedRef.current) {
      queryInitializedRef.current = true;
      if (pausedRef.current) {
        commitPendingRefresh(true);
        return;
      }
    }

    resetAndReload();
  }, [
    commitPendingRefresh,
    resetAndReload,
    query.favorite,
    query.group,
    query.groupId,
    query.keyword,
    query.kind,
    query.pinned,
    queryKey,
  ]);

  useEffect(() => {
    if (paused) {
      const hadInflightRange = loadingRangesRef.current.length > 0;
      const hadIncompleteTotal = !totalValidRef.current;
      advanceReadGeneration(
        requestTokenRef,
        readControllerRef,
        cursorAnchorsRef,
        fileRetryTimerRef,
        fileRetryScheduledRef,
      );
      resetLoadingRanges();
      // 精确计数可在范围已提交后独立等待，取消后同样需要补刷。
      if (
        !pendingResetRef.current &&
        (hadInflightRange || hadIncompleteTotal)
      ) {
        pendingRefreshTotalRef.current ||= hadIncompleteTotal;
        commitPendingRefresh(true);
      }
      return;
    }

    if (pendingResetRef.current) {
      pendingResetRef.current = false;
      viewRangeRef.current = { end: PAGE_SIZE - 1, start: 0 };
      commitPendingRefresh(true);
      return;
    }
    if (!pendingRefreshRef.current) void refreshVisibleFiles();
  }, [commitPendingRefresh, paused, refreshVisibleFiles, resetLoadingRanges]);

  useEffect(() => {
    if (!paused || !cacheValidRef.current || !totalValidRef.current) return;

    const { start, end } = viewRangeRef.current;
    const total = totalRef.current;
    // 新视口仍在加载时，旧行是唤醒时唯一可用的画面。
    if (
      start >= total ||
      !isRangeLoaded(loadedIndicesRef.current, {
        end: Math.min(end, total - 1),
        start,
      })
    )
      return;

    // 与 loadRange 的预取边界一致，唤醒后重复报告相同视口无需重新取数。
    const keep = normalizeFetchRange(
      start - PRELOAD_ROWS,
      end + PRELOAD_ROWS,
      total,
    );
    if (!keep) return;

    const items = itemsRef.current;
    const headEnd = Math.max(PAGE_SIZE - 1, getLeadingPinnedEnd(items));
    let next: Map<number, ClipboardItem> | null = null;
    for (const [index, item] of items) {
      if (
        index <= headEnd ||
        (index >= keep.start && index <= keep.end) ||
        index === pointIndexRef.current ||
        item.id === selectedId
      )
        continue;

      next ??= new Map(items);
      next.delete(index);
      loadedIndicesRef.current.delete(index);
    }
    if (next) commitItems(next);
  }, [commitItems, paused, selectedId]);

  return {
    cacheValid,
    fetchFailureVersion,
    fetching: loadingRangeCount > 0,
    findItemById,
    getItem,
    getItemIndexById,
    hasFetchFailure,
    hasPendingRefresh,
    invalidateItems,
    invalidateTotal,
    loadedInitial,
    loadItemAt,
    loading,
    loadingMore: loadingRangeCount > 0 && loadedInitial,
    loadRange,
    nonRetryFailureVersion,
    patchItemById,
    queryReady: loadedQueryKey === queryKey,
    reload,
    reloadCurrentRange,
    removeItemById,
    retryFailedRanges,
    total,
    totalFailed,
    totalValid,
  };
};

/**
 * 先推进代次，确保取消引发的拒绝不会被当作当前查询失败。
 */
function advanceReadGeneration(
  token: { current: number },
  controller: { current: AbortController | null },
  anchors: { current: Map<number, ClipboardItemCursor> },
  retryTimer: { current: number | null },
  retryScheduled: { current: boolean },
) {
  token.current += 1;
  controller.current?.abort();
  controller.current = new AbortController();
  anchors.current.clear();
  if (retryTimer.current !== null) {
    window.clearTimeout(retryTimer.current);
    retryTimer.current = null;
  }
  retryScheduled.current = false;
  return token.current;
}

/** Finds the nearest earlier cached row when it keeps the request within the bounded keyset window. */
function findCursorAnchor(
  anchors: Map<number, ClipboardItemCursor>,
  start: number,
) {
  let nearest: { cursor: ClipboardItemCursor; index: number } | null = null;
  for (const [index, cursor] of anchors) {
    if (index < start && (!nearest || index > nearest.index)) {
      nearest = { cursor, index };
    }
  }

  if (!nearest || start - nearest.index > CACHE_MAX_ROWS) return null;
  return nearest;
}

/** Stores row cursors and evicts the lowest indexes when the per-generation cache exceeds its limit. */
function cacheCursorAnchors(
  anchors: Map<number, ClipboardItemCursor>,
  start: number,
  items: ClipboardItem[],
) {
  items.forEach((item, offset) => {
    anchors.set(start + offset, {
      createdAt: item.createdAt,
      id: item.id,
      isPinned: item.isPinned,
      updatedAt: item.updatedAt,
    });
  });

  while (anchors.size > CURSOR_ANCHOR_LIMIT) {
    let oldestIndex: number | null = null;
    for (const index of anchors.keys()) {
      if (oldestIndex === null || index < oldestIndex) oldestIndex = index;
    }
    if (oldestIndex === null) return;
    anchors.delete(oldestIndex);
  }
}

function buildQueryKey(query: ClipboardItemQuery) {
  return JSON.stringify([
    query.favorite ?? null,
    query.group ?? null,
    query.groupId ?? null,
    query.keyword ?? null,
    query.kind ?? null,
    query.pinned ?? null,
  ]);
}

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

function rangeContains(outer: ClipboardItemsRange, inner: ClipboardItemsRange) {
  return outer.start <= inner.start && outer.end >= inner.end;
}

function trimCache(
  items: Map<number, ClipboardItem>,
  viewRange: ClipboardItemsRange,
  total: number,
  pointIndex: number | null,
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
    if (index <= leadingPinnedEnd || index === pointIndex) continue;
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
