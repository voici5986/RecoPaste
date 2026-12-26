import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  type ClipboardFileDetails,
  listClipboardItems,
  resolveClipboardListFiles,
} from "@/commands";
import { useClipboardItems } from "@/hooks/useClipboardItems";
import { countLeadingPinnedItems } from "@/pages/Clipboard/components/listUtils";
import type {
  ClipboardItem,
  ClipboardItemPage,
  ClipboardItemQuery,
} from "@/types/clipboard";
import { deferred } from "./deferred";

vi.mock("@/commands", () => {
  return { listClipboardItems: vi.fn(), resolveClipboardListFiles: vi.fn() };
});
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const list = vi.mocked(listClipboardItems);
const files = vi.mocked(resolveClipboardListFiles);
let root: ReturnType<typeof createRoot>;
let result: ReturnType<typeof useClipboardItems>;
let rows: ClipboardItem[];

function Probe(props: {
  keyword: string;
  paused: boolean;
  selectedId: string | null;
}) {
  result = useClipboardItems(
    { keyword: props.keyword },
    props.paused,
    props.selectedId,
  );
  return null;
}

async function render(
  keyword = "",
  paused = false,
  selectedId: string | null = null,
) {
  await act(async () => {
    root.render(createElement(Probe, { keyword, paused, selectedId }));
  });
}

function page(offset = 0, limit = 30): ClipboardItemPage {
  return {
    hasMore: offset + limit < rows.length,
    list: rows.slice(offset, offset + limit),
    total: rows.length,
  };
}

function pageForQuery(query: ClipboardItemQuery): ClipboardItemPage {
  const anchorIndex = query.after
    ? rows.findIndex((item) => {
        return item.id === query.after?.id;
      })
    : -1;
  const offset =
    anchorIndex >= 0
      ? anchorIndex + 1 + (query.offset ?? 0)
      : (query.offset ?? 0);
  return page(offset, query.limit ?? 30);
}

beforeEach(async () => {
  files.mockReset().mockResolvedValue([]);
  root = createRoot(document.createElement("div"));
  rows = Array.from({ length: 300 }, (_, index) => {
    return {
      createdAt: "2026-01-01T00:00:00Z",
      id: String(index),
      isPinned: false,
      updatedAt: "2026-01-01T00:00:00Z",
    } as ClipboardItem;
  });
  list.mockReset().mockImplementation(async (query) => {
    const result = pageForQuery(query);
    if (query.includeTotal === false) result.total = null;

    return result;
  });
  await render();
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
});

function fileRow(id: string): ClipboardItem {
  return {
    contentHash: id,
    fileEntries: [
      { exists: null, isDir: false, isImage: true, name: id, path: id },
    ],
    filesPreviewKind: "list",
    id,
    kind: "files",
  } as ClipboardItem;
}

function resolvedFile(id: string): ClipboardFileDetails {
  return {
    contentHash: id,
    fileEntries: [
      { exists: true, isDir: false, isImage: true, name: id, path: id },
    ],
    filesPreviewKind: "imagePreview",
    id,
  };
}

test("慢文件批次不阻塞首屏，重叠预取不重发，乱序回填保留备注", async () => {
  const pending = deferred<ClipboardFileDetails[]>();
  files.mockReturnValueOnce(pending.promise);
  rows[0] = fileRow("a");
  rows[1] = fileRow("b");
  rows[40] = fileRow("offscreen");
  await render("files");
  expect(result.loadedInitial).toBe(true);
  expect(result.fetching).toBe(false);
  expect(result.getItem(0)?.fileEntries?.[0].exists).toBeNull();
  expect(files).toHaveBeenCalledWith(["a", "b"], expect.any(AbortSignal));

  rows[0] = fileRow("a");
  await act(async () => {
    result.loadRange(0, 10);
  });
  expect(files).toHaveBeenCalledTimes(1);
  await act(async () => {
    result.patchItemById("a", { note: "edited" });
    pending.resolve([resolvedFile("b"), resolvedFile("a")]);
  });
  expect(result.getItem(0)?.note).toBe("edited");
  expect(result.getItem(0)?.fileEntries?.[0].name).toBe("a");
  expect(result.getItem(1)?.filesPreviewKind).toBe("imagePreview");
  expect(result.getItem(40)?.fileEntries?.[0].exists).toBeNull();
  await act(async () => {
    result.loadRange(40, 45);
  });
  expect(files).toHaveBeenLastCalledWith(
    ["offscreen"],
    expect.any(AbortSignal),
  );
});

test("在途文件批次期间重叠分页覆盖同 ID 行后仍能落地", async () => {
  const pending = deferred<ClipboardFileDetails[]>();
  files.mockReturnValueOnce(pending.promise);
  rows[0] = fileRow("overlap");

  await render("overlap");
  expect(files).toHaveBeenCalledWith(["overlap"], expect.any(AbortSignal));

  rows[0] = fileRow("overlap");
  await act(async () => {
    result.loadRange(20, 40);
  });

  expect(list).toHaveBeenCalledWith(
    expect.objectContaining({ includeTotal: false, limit: 90, offset: 0 }),
  );

  await act(async () => {
    pending.resolve([resolvedFile("overlap")]);
  });

  expect(result.getItem(0)?.fileEntries?.[0].exists).toBe(true);
  expect(result.getItem(0)?.filesPreviewKind).toBe("imagePreview");
});

test("换筛选后拒绝旧文件批次和内容哈希不匹配的结果", async () => {
  const pending = deferred<ClipboardFileDetails[]>();
  files.mockReturnValueOnce(pending.promise);
  rows = [fileRow("same")];
  await render("old");
  rows = [fileRow("same")];
  files.mockResolvedValueOnce([
    { ...resolvedFile("same"), contentHash: "changed" },
  ]);
  await render("new");
  await act(async () => {
    pending.resolve([resolvedFile("same")]);
  });
  expect(result.getItem(0)?.fileEntries?.[0].exists).toBeNull();
  expect(result.getItem(0)?.filesPreviewKind).toBe("list");
});

test("补全失败保留文件名，再次进入可见范围可以重试", async () => {
  rows = [fileRow("retry")];
  files.mockRejectedValueOnce(new Error("offline"));
  await render("files");
  expect(result.getItem(0)?.fileEntries?.[0].name).toBe("retry");
  expect(result.hasFetchFailure).toBe(false);
  files.mockResolvedValueOnce([resolvedFile("retry")]);
  await act(async () => {
    result.loadRange(0, 0);
  });
  expect(result.getItem(0)?.fileEntries?.[0].exists).toBe(true);
});

test("文件补全失败的重试标记会随代次切换复位", async () => {
  vi.useFakeTimers();
  try {
    rows = [fileRow("first")];
    files.mockRejectedValueOnce(new Error("first failure"));
    await render("first");
    expect(files).toHaveBeenCalledTimes(1);

    rows = [fileRow("second")];
    files.mockRejectedValueOnce(new Error("second failure"));
    await render("second");
    expect(files).toHaveBeenCalledTimes(2);

    files.mockResolvedValueOnce([resolvedFile("second")]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });

    expect(files).toHaveBeenCalledTimes(3);
    expect(result.getItem(0)?.fileEntries?.[0].exists).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test("快速滚动最多同时补全两批，释放后只处理最新视口", async () => {
  const first = deferred<ClipboardFileDetails[]>();
  const second = deferred<ClipboardFileDetails[]>();
  files.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  for (const index of [0, 60, 120, 180]) {
    rows[index] = fileRow(String(index));
  }
  await render("scroll");
  for (const index of [60, 120, 180]) {
    await act(async () => {
      result.loadRange(index, index);
    });
  }
  expect(
    files.mock.calls.map(([ids]) => {
      return ids;
    }),
  ).toEqual([["0"], ["60"]]);
  await act(async () => {
    first.resolve([resolvedFile("0")]);
  });
  expect(files).toHaveBeenCalledTimes(3);
  expect(files).toHaveBeenLastCalledWith(["180"], expect.any(AbortSignal));
  expect(result.getItem(0)).toBeNull();
  await act(async () => {
    second.resolve([resolvedFile("60")]);
  });
});

test("分页重试保留的置顶文件会在旧批次释放后重新补全", async () => {
  const pending = deferred<ClipboardFileDetails[]>();
  files
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce([resolvedFile("pinned")]);
  rows[0] = { ...fileRow("pinned"), isPinned: true };
  await render("pinned");
  list.mockRejectedValueOnce(new Error("page failed"));
  await act(async () => {
    result.loadRange(90, 100);
  });
  await act(async () => {
    result.retryFailedRanges();
  });
  expect(result.hasFetchFailure).toBe(false);
  await act(async () => {
    pending.resolve([]);
  });
  expect(files).toHaveBeenCalledTimes(2);
  expect(result.getItem(0)?.fileEntries?.[0].exists).toBe(true);
});

test("当前范围刷新后可更新为空列表", async () => {
  rows = [];
  await act(async () => {
    result.reloadCurrentRange(true);
  });

  expect(result.total).toBe(0);
  expect(result.getItem(0)).toBeNull();
  expect(result.loadingMore).toBe(false);
});

test("paused 时不查询且恢复后只补查一次", async () => {
  await act(async () => {
    root.unmount();
  });
  list.mockClear();
  root = createRoot(document.createElement("div"));

  await render("", true);
  expect(list).not.toHaveBeenCalled();

  await act(async () => {
    result.reloadCurrentRange(true);
  });
  expect(list).not.toHaveBeenCalled();

  await render();
  expect(list).not.toHaveBeenCalled();
  expect(result.hasPendingRefresh).toBe(true);

  await act(async () => {
    result.reloadCurrentRange();
  });
  expect(list).toHaveBeenCalledTimes(2);
  expect(result.total).toBe(300);
});

test("休眠保留已加载视口和总数，恢复后重复报告视口不查询", async () => {
  await act(async () => {
    result.loadRange(60, 70);
  });
  const row = result.getItem(65);
  expect(row?.id).toBe("65");
  list.mockClear();

  await render("", true);
  expect(result.cacheValid).toBe(true);
  expect(result.totalValid).toBe(true);
  expect(result.hasPendingRefresh).toBe(false);
  await render();
  await act(async () => {
    result.loadRange(60, 70);
  });
  expect(result.getItem(65)).toBe(row);
  expect(list).not.toHaveBeenCalled();
});

test("深页休眠保留首页、跨页置顶、选中与点取行，裁掉的行回滚时重新加载", async () => {
  for (const row of rows.slice(0, 35)) row.isPinned = true;
  await render("pins");
  await act(async () => {
    result.loadRange(60, 70);
  });
  await act(async () => {
    result.loadRange(120, 130);
  });
  await act(async () => {
    result.loadItemAt(55);
  });
  const visible = result.getItem(120);
  expect(result.getItem(56)?.id).toBe("56");
  list.mockClear();

  await render("pins", true, "53");
  expect(countLeadingPinnedItems(result.getItem)).toBe(35);
  expect(result.findItemById("53")).toBe(rows[53]);
  expect(result.getItem(55)).toBe(rows[55]);
  expect(result.getItem(56)).toBeNull();
  expect(result.getItem(89)).toBeNull();
  expect(result.getItem(90)).toBe(rows[90]);
  expect(result.getItem(179)).toBe(rows[179]);
  expect(result.hasPendingRefresh).toBe(false);

  await render("pins", false, "53");
  await act(async () => {
    result.loadRange(120, 130);
  });
  expect(result.getItem(120)).toBe(visible);
  expect(list).not.toHaveBeenCalled();
  await act(async () => {
    result.loadRange(60, 70);
  });
  expect(list).toHaveBeenCalledTimes(1);
  expect(result.getItem(56)).toBe(rows[56]);
});

test("回顶休眠裁掉远端缓存，首屏和预取页原样恢复", async () => {
  await act(async () => {
    result.loadRange(90, 100);
  });
  await act(async () => {
    result.loadRange(0, 10);
  });
  expect(result.getItem(90)).toBe(rows[90]);
  list.mockClear();
  await render("", true);
  expect(result.getItem(90)).toBeNull();
  expect(result.getItem(0)).toBe(rows[0]);
  expect(result.getItem(59)).toBe(rows[59]);
  await render();
  await act(async () => {
    result.loadRange(0, 10);
  });
  expect(list).not.toHaveBeenCalled();
});

test("休眠取消文件详情后恢复补全，不重查列表或覆盖备注", async () => {
  const stale = deferred<ClipboardFileDetails[]>();
  files
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValueOnce([resolvedFile("a")]);
  rows[0] = fileRow("a");
  await render("files");
  list.mockClear();
  await render("files", true);
  await act(async () => {
    result.patchItemById("a", { note: "edited" });
    stale.resolve([]);
  });
  await render("files");
  expect(result.getItem(0)?.note).toBe("edited");
  expect(result.getItem(0)?.fileEntries?.[0].exists).toBe(true);
  expect(list).not.toHaveBeenCalled();
});

test("休眠时删除缓存行后恢复补齐视口，复用已修正总数", async () => {
  await render("", true);
  list.mockClear();
  rows.shift();
  await act(async () => {
    result.removeItemById("0");
  });
  expect(result.hasPendingRefresh).toBe(true);
  expect(list).not.toHaveBeenCalled();
  await render();
  await act(async () => {
    result.reloadCurrentRange();
  });
  expect(result.total).toBe(299);
  expect(result.getItem(29)?.id).toBe("30");
  expect(list).toHaveBeenCalledTimes(1);
});

test("休眠取消在途视口，恢复补齐并忽略旧响应", async () => {
  const stale = deferred<ClipboardItemPage>();
  list.mockReturnValueOnce(stale.promise);
  await act(async () => {
    result.loadRange(90, 95);
  });
  const signal = list.mock.calls[list.mock.calls.length - 1]?.[0].signal;
  await render("", true);
  expect(signal?.aborted).toBe(true);
  expect(result.hasPendingRefresh).toBe(true);
  expect(result.fetching).toBe(false);
  expect(result.getItem(0)?.id).toBe("0");
  list.mockClear();
  await render();
  await act(async () => {
    result.reloadCurrentRange();
  });
  await act(async () => {
    stale.resolve(page(0, 90));
  });
  expect(result.getItem(90)?.id).toBe("90");
  expect(result.hasPendingRefresh).toBe(false);
  expect(list).not.toHaveBeenCalledWith(
    expect.objectContaining({ includeTotal: true }),
  );
});

test("休眠时单独在途的精确计数取消后补查", async () => {
  const stale = deferred<ClipboardItemPage>();
  list
    .mockResolvedValueOnce({ ...page(), total: null })
    .mockReturnValueOnce(stale.promise);
  await act(async () => {
    result.reloadCurrentRange(true);
  });
  expect(result.fetching).toBe(false);
  expect(result.totalValid).toBe(false);
  await render("", true);
  expect(result.hasPendingRefresh).toBe(true);
  await render();
  await act(async () => {
    result.reloadCurrentRange(false);
  });
  await act(async () => {
    stale.resolve({ ...page(), total: 999 });
  });
  expect(result.totalValid).toBe(true);
  expect(result.total).toBe(300);
});

test("休眠时的去重不覆盖计数需求，补刷后不重复计数", async () => {
  await render("", true);
  list.mockClear();
  await act(async () => {
    result.reloadCurrentRange(true);
    result.reloadCurrentRange(false);
  });
  expect(result.cacheValid).toBe(true);
  expect(result.totalValid).toBe(true);
  expect(result.hasPendingRefresh).toBe(true);
  expect(list).not.toHaveBeenCalled();
  rows.pop();
  await render();
  await act(async () => {
    result.reloadCurrentRange();
  });
  expect(result.total).toBe(299);
  expect(list).toHaveBeenCalledTimes(2);
  await act(async () => {
    result.reloadCurrentRange();
  });
  expect(list).toHaveBeenCalledTimes(3);
});

test("休眠切换筛选清空旧行，恢复后从新筛选首页查询", async () => {
  list.mockClear();
  await render("", true);
  await render("new", true);
  expect(result.getItem(0)).toBeNull();
  expect(result.queryReady).toBe(false);
  await render("new");
  expect(result.hasPendingRefresh).toBe(true);
  expect(list).not.toHaveBeenCalled();
  await act(async () => {
    result.reloadCurrentRange();
  });
  expect(list).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({ keyword: "new", offset: 0 }),
  );
  expect(result.queryReady).toBe(true);
});

test("当前范围刷新完成前保留缓存，成功后替换为最新内容", async () => {
  const latest = deferred<ClipboardItemPage>();
  rows[0] = { ...rows[0], id: "latest" };
  list.mockReturnValueOnce(latest.promise);

  await act(async () => {
    result.reloadCurrentRange(true);
  });

  expect(result.getItem(0)?.id).toBe("0");
  expect(list).toHaveBeenLastCalledWith(
    expect.objectContaining({ includeTotal: false, limit: 60, offset: 0 }),
  );

  await act(async () => {
    latest.resolve(page(0, 60));
  });

  expect(result.getItem(0)?.id).toBe("latest");
  expect(list).toHaveBeenLastCalledWith(
    expect.objectContaining({ includeTotal: true, limit: 0, offset: 0 }),
  );
});

test("首屏数据与精确计数分开请求，滚动范围复用总数缓存", async () => {
  expect(list).toHaveBeenCalledWith(
    expect.objectContaining({ includeTotal: false, limit: 30, offset: 0 }),
  );
  expect(list).toHaveBeenLastCalledWith(
    expect.objectContaining({ includeTotal: true, limit: 0, offset: 0 }),
  );
  expect(result.total).toBe(300);

  await act(async () => {
    result.loadRange(60, 70);
  });
  expect(list).toHaveBeenLastCalledWith(
    expect.objectContaining({
      after: expect.objectContaining({ id: "29" }),
      includeTotal: false,
      offset: 0,
    }),
  );
  expect(result.total).toBe(300);

  await render("new filter");
  expect(list).toHaveBeenLastCalledWith(
    expect.objectContaining({
      includeTotal: true,
      keyword: "new filter",
      limit: 0,
    }),
  );
});

test("未知的深页范围继续使用 OFFSET 回退", async () => {
  rows = Array.from({ length: 1200 }, (_, index) => {
    return {
      createdAt: "2026-01-01T00:00:00Z",
      id: String(index),
      isPinned: false,
      updatedAt: "2026-01-01T00:00:00Z",
    } as ClipboardItem;
  });
  await render("deep jump");
  list.mockClear();

  await act(async () => {
    result.loadRange(600, 610);
  });

  expect(list).toHaveBeenCalledWith(
    expect.objectContaining({
      after: void 0,
      includeTotal: false,
      offset: 570,
    }),
  );
});

test("首屏不等待精确计数返回", async () => {
  const pendingTotal = deferred<ClipboardItemPage>();
  list.mockImplementation(async (query) => {
    if (query.includeTotal) return pendingTotal.promise;

    return {
      hasMore: true,
      list: pageForQuery(query).list,
      total: null,
    };
  });

  await render("deferred total");

  expect(result.loadedInitial).toBe(true);
  expect(result.getItem(0)?.id).toBe("0");
  expect(result.totalValid).toBe(false);
  expect(result.total).toBeGreaterThan(0);

  await act(async () => {
    pendingTotal.resolve({ hasMore: true, list: [], total: rows.length });
    await pendingTotal.promise;
  });

  expect(result.total).toBe(rows.length);
  expect(result.totalValid).toBe(true);
});

test.each(["异常", "空值"])(
  "精确计数返回%s不阻塞分页，重新计数成功后清除失败",
  async (failure) => {
    list.mockResolvedValueOnce({ ...page(0, 60), total: null });
    if (failure === "异常")
      list.mockRejectedValueOnce(new Error("count failed"));
    else list.mockResolvedValueOnce({ hasMore: true, list: [], total: null });
    await act(async () => {
      result.reloadCurrentRange(true);
    });

    expect(result.totalFailed).toBe(true);
    expect(result.totalValid).toBe(false);
    expect(result.hasFetchFailure).toBe(false);
    expect(result.getItem(0)?.id).toBe("0");
    await act(async () => {
      result.loadRange(90, 100);
    });
    expect(result.totalFailed).toBe(false);
    expect(result.totalValid).toBe(true);
    expect(result.getItem(90)?.id).toBe("90");
  },
);

test("查询切换清除计数失败并忽略迟到的旧计数空值", async () => {
  const old = deferred<ClipboardItemPage>();
  const current = deferred<ClipboardItemPage>();
  list.mockImplementation(async (query) => {
    if (!query.includeTotal) return { ...pageForQuery(query), total: null };
    if (query.keyword === "failed") throw new Error("count failed");
    return query.keyword === "old" ? old.promise : current.promise;
  });
  await render("failed");
  expect(result.totalFailed).toBe(true);
  await render("old");
  expect(result.totalFailed).toBe(false);
  await render("current");
  await act(async () => {
    old.resolve({ hasMore: true, list: [], total: null });
  });
  expect(result.totalFailed).toBe(false);
  expect(result.totalValid).toBe(false);
  await act(async () => {
    current.resolve(page(0, 0));
  });
  expect(result.totalValid).toBe(true);
  expect(result.totalFailed).toBe(false);
});

test("筛选切换同时取消旧分页与旧计数的读取信号", async () => {
  const original = list.mock.calls[0][0].signal;
  expect(original?.aborted).toBe(false);
  expect(list.mock.calls[1][0].signal).toBe(original);
  await render("next");
  expect(original?.aborted).toBe(true);
  expect(list.mock.calls[list.mock.calls.length - 1][0].signal?.aborted).toBe(
    false,
  );
});

test("空首屏可直接确认总数为零", async () => {
  list.mockClear();
  rows = [];
  await act(async () => {
    result.reloadCurrentRange(true);
  });

  expect(list).toHaveBeenCalledTimes(1);
  expect(list).toHaveBeenCalledWith(
    expect.objectContaining({ includeTotal: false, offset: 0 }),
  );
  expect(result.total).toBe(0);
  expect(result.totalValid).toBe(true);
});

test("过滤切换后忽略迟到的旧总数", async () => {
  const pendingTotal = deferred<ClipboardItemPage>();
  list.mockImplementation(async (query) => {
    if (query.keyword === "slow" && query.includeTotal) {
      return pendingTotal.promise;
    }
    if (query.keyword === "slow") {
      return {
        hasMore: true,
        list: pageForQuery(query).list,
        total: null,
      };
    }

    return { hasMore: false, list: rows.slice(0, 2), total: null };
  });

  await render("slow");
  rows = rows.slice(0, 2);
  await render("fast");

  expect(result.total).toBe(2);
  expect(result.totalValid).toBe(true);

  await act(async () => {
    pendingTotal.resolve({ hasMore: true, list: [], total: 300 });
    await pendingTotal.promise;
  });

  expect(result.total).toBe(2);
  expect(result.totalValid).toBe(true);
});

test("过滤结果未加载完成前不标记当前查询为可执行", async () => {
  const pending = deferred<ClipboardItemPage>();
  list.mockReturnValueOnce(pending.promise);

  await render("pending search");

  expect(result.queryReady).toBe(false);

  await act(async () => {
    pending.resolve(page());
  });

  expect(result.queryReady).toBe(true);
});

test("过滤变化的首页不受旧过滤总数限制", async () => {
  rows = rows.slice(0, 5);
  await act(async () => {
    result.reloadCurrentRange(true);
  });
  expect(result.total).toBe(5);

  rows = Array.from({ length: 300 }, (_, index) => {
    return { id: `next-${index}`, isPinned: false } as ClipboardItem;
  });
  await render("expanded filter");

  expect(list).toHaveBeenCalledWith(
    expect.objectContaining({
      includeTotal: false,
      keyword: "expanded filter",
      limit: 30,
      offset: 0,
    }),
  );
  expect(list).toHaveBeenLastCalledWith(
    expect.objectContaining({
      includeTotal: true,
      keyword: "expanded filter",
      limit: 0,
      offset: 0,
    }),
  );
  expect(result.total).toBe(300);
  expect(result.getItem(29)?.id).toBe("next-29");
});

test("精确总数失效后下一次范围请求会刷新总数", async () => {
  rows = rows.slice(0, 250);
  await act(async () => {
    result.invalidateTotal();
  });
  expect(result.totalValid).toBe(false);
  expect(result.total).toBe(300);

  await act(async () => {
    result.loadRange(60, 70);
  });

  expect(list).toHaveBeenCalledWith(
    expect.objectContaining({ includeTotal: true, limit: 0, offset: 0 }),
  );
  expect(list).toHaveBeenCalledWith(
    expect.objectContaining({ includeTotal: false, offset: 30 }),
  );
  expect(result.total).toBe(250);
  expect(result.totalValid).toBe(true);
});

test("总数已失效时不刷新总数的当前范围重拉仍会精确计数", async () => {
  rows = rows.slice(0, 250);
  await act(async () => {
    result.invalidateTotal();
  });

  await act(async () => {
    result.reloadCurrentRange(false);
  });

  expect(list).toHaveBeenLastCalledWith(
    expect.objectContaining({ includeTotal: true, limit: 0, offset: 0 }),
  );
  expect(result.total).toBe(250);
  expect(result.totalValid).toBe(true);
});

test("精确计数刷新后，返回旧缓存范围会重新读取数据", async () => {
  await act(async () => {
    result.loadRange(120, 130);
  });
  rows[100] = { ...rows[100], id: "updated" };
  await act(async () => {
    result.invalidateTotal();
    result.loadRange(240, 250);
  });
  expect(result.totalValid).toBe(true);

  await act(async () => {
    result.loadRange(120, 130);
  });

  expect(list).toHaveBeenLastCalledWith(
    expect.objectContaining({
      after: expect.objectContaining({ id: "29" }),
      includeTotal: false,
      offset: 60,
    }),
  );
  expect(result.getItem(100)?.id).toBe("updated");
});

test("总数失效期间重拉深页会替换旧缓存范围", async () => {
  await act(async () => {
    result.loadRange(120, 130);
  });
  const callCount = list.mock.calls.length;
  rows[100] = { ...rows[100], id: "reused" };

  await act(async () => {
    result.invalidateTotal();
    result.loadRange(120, 130);
  });

  expect(list.mock.calls.length).toBeGreaterThan(callCount);
  expect(list).toHaveBeenCalledWith(
    expect.objectContaining({ includeTotal: true, limit: 0, offset: 0 }),
  );
  expect(list).toHaveBeenCalledWith(
    expect.objectContaining({ includeTotal: false, offset: 90 }),
  );
  expect(result.getItem(100)?.id).toBe("reused");
  expect(result.total).toBe(300);
  expect(result.totalValid).toBe(true);
});

test("深页刷新等待首页期间返回的精确总数不会被估算覆盖", async () => {
  await act(async () => {
    result.loadRange(90, 100);
  });
  rows = rows.slice(0, 155);
  const head = deferred<ClipboardItemPage>();
  list.mockImplementation(async (query) => {
    if (query.includeTotal) return page(0, 0);
    if (query.offset === 0) return head.promise;

    return { ...pageForQuery(query), total: null };
  });

  await act(async () => {
    result.reloadCurrentRange(true);
  });
  expect(result.total).toBe(155);
  expect(result.totalValid).toBe(true);
  expect(result.fetching).toBe(true);

  await act(async () => {
    head.resolve({ ...page(), total: null });
  });
  expect(result.total).toBe(155);
  expect(result.totalValid).toBe(true);
  expect(result.getItem(90)?.id).toBe("90");
  expect(result.fetching).toBe(false);
});

test("缓存总数仍有效时滚动到空深页会重新计数并恢复首页", async () => {
  list.mockClear();
  rows = rows.slice(50, 65);
  await act(async () => {
    result.loadRange(180, 190);
  });

  expect(result.total).toBe(15);
  expect(result.totalValid).toBe(true);
  expect(result.getItem(0)?.id).toBe("50");
  expect(result.getItem(15)).toBeNull();
  expect(list).toHaveBeenCalledWith(
    expect.objectContaining({ includeTotal: true, limit: 0 }),
  );
});

test("非空末页直接校正过大的缓存总数，无需再次计数", async () => {
  list.mockClear();
  rows = rows.slice(0, 200);
  await act(async () => {
    result.loadRange(180, 190);
  });

  expect(result.total).toBe(200);
  expect(result.totalValid).toBe(true);
  expect(result.getItem(199)?.id).toBe("199");
  expect(list).toHaveBeenCalledTimes(1);
});

test("空深页重新计数失败时恢复首页并保持估算总数无效", async () => {
  rows = rows.slice(50, 120);
  list.mockResolvedValueOnce({ hasMore: false, list: [], total: null });
  list.mockRejectedValueOnce(new Error("count failed"));

  await act(async () => {
    result.loadRange(180, 190);
  });
  expect(result.getItem(0)?.id).toBe("50");
  expect(result.totalValid).toBe(false);
  expect(result.total).toBeLessThan(300);

  await act(async () => {
    result.loadRange(30, 40);
  });
  expect(result.total).toBe(70);
  expect(result.totalValid).toBe(true);
});

test("导入后旧范围越界时补拉新首页", async () => {
  await act(async () => {
    result.loadRange(240, 250);
  });
  rows = rows.slice(50, 55);
  await act(async () => {
    result.reloadCurrentRange(true);
  });
  expect(result.total).toBe(5);
  expect(result.getItem(0)?.id).toBe("50");
  expect(result.getItem(240)).toBeNull();
});

test("快速过滤变化只接受最新结果", async () => {
  const old = deferred<ClipboardItemPage>();
  list.mockReturnValueOnce(old.promise);
  await render("a");
  rows = rows.slice(10, 12);
  await render("b");
  expect(list).toHaveBeenLastCalledWith(
    expect.objectContaining({ keyword: "b" }),
  );
  await act(async () => {
    old.resolve({ hasMore: false, list: [], total: 0 });
  });
  expect(result.total).toBe(2);
  expect(result.loadingMore).toBe(false);
});

test("同一查询的重叠范围乱序返回不会回退总数和内容", async () => {
  const old = deferred<ClipboardItemPage>();
  const previous = page(30, 90);
  list.mockReturnValueOnce(old.promise);
  await act(async () => {
    result.loadRange(60, 70);
  });
  rows = rows.slice(1);
  await act(async () => {
    result.invalidateTotal();
  });
  await act(async () => {
    result.loadRange(90, 100);
  });
  await act(async () => {
    old.resolve(previous);
  });
  expect(result.total).toBe(299);
  expect(result.getItem(90)?.id).toBe("91");
});

test("并发分页成功不会掩盖另一个范围的失败", async () => {
  const successfulRange = deferred<ClipboardItemPage>();
  list
    .mockRejectedValueOnce(new Error("range query failed"))
    .mockReturnValueOnce(successfulRange.promise);

  await act(async () => {
    result.loadRange(60, 70);
    result.loadRange(120, 130);
  });

  await act(async () => {
    successfulRange.resolve(page(90, 90));
  });

  expect(result.cacheValid).toBe(true);
  expect(result.fetchFailureVersion).toBe(1);
  expect(result.hasFetchFailure).toBe(true);
});

test("重试失败分页会保留已成功范围并恢复失败范围", async () => {
  const successfulRange = deferred<ClipboardItemPage>();
  list
    .mockRejectedValueOnce(new Error("range query failed"))
    .mockReturnValueOnce(successfulRange.promise);

  await act(async () => {
    result.loadRange(60, 70);
    result.loadRange(120, 130);
  });
  await act(async () => {
    successfulRange.resolve(page(90, 90));
  });

  const beforeRetry = list.mock.calls.length;
  await act(async () => {
    result.retryFailedRanges();
  });

  expect(list.mock.calls.length).toBe(beforeRetry + 1);
  expect(list).toHaveBeenLastCalledWith(
    expect.objectContaining({ includeTotal: false, limit: 90, offset: 30 }),
  );
  expect(result.hasFetchFailure).toBe(false);
  expect(result.fetchFailureVersion).toBe(1);
});

test("失效并重新加载时清除过期的失败范围", async () => {
  list.mockRejectedValueOnce(new Error("range query failed"));
  await act(async () => {
    result.loadRange(60, 70);
  });
  expect(result.hasFetchFailure).toBe(true);

  const callsBeforeInvalidate = list.mock.calls.length;
  await act(async () => {
    result.invalidateItems();
    result.retryFailedRanges();
  });
  expect(result.hasFetchFailure).toBe(false);
  expect(list).toHaveBeenCalledTimes(callsBeforeInvalidate);

  list.mockRejectedValueOnce(new Error("reload query failed"));
  await act(async () => {
    result.reloadCurrentRange();
  });
  expect(result.hasFetchFailure).toBe(true);
  expect(result.fetchFailureVersion).toBe(2);
});

test("自动重试失败不会吞掉后续独立请求失败", async () => {
  list
    .mockRejectedValueOnce(new Error("initial range failure"))
    .mockRejectedValueOnce(new Error("automatic retry failure"))
    .mockRejectedValueOnce(new Error("independent range failure"));

  await act(async () => {
    result.loadRange(60, 70);
  });
  expect(result.nonRetryFailureVersion).toBe(1);

  await act(async () => {
    result.retryFailedRanges();
  });
  expect(result.fetchFailureVersion).toBe(2);
  expect(result.nonRetryFailureVersion).toBe(1);

  await act(async () => {
    result.loadRange(120, 130);
  });
  expect(result.nonRetryFailureVersion).toBe(2);
});

test.each([
  ["按请求顺序", false],
  ["逆请求顺序", true],
])(
  "缓存失效后并发重试多个失败范围不会互相覆盖（%s）",
  async (_, reverseOrder) => {
    list.mockClear();
    await act(async () => {
      result.invalidateItems();
    });
    list
      .mockRejectedValueOnce(new Error("first range failure"))
      .mockRejectedValueOnce(new Error("second range failure"));

    await act(async () => {
      result.loadRange(60, 70);
      result.loadRange(120, 130);
    });
    expect(result.cacheValid).toBe(false);
    expect(result.hasFetchFailure).toBe(true);

    const firstRetry = deferred<ClipboardItemPage>();
    const secondRetry = deferred<ClipboardItemPage>();
    const callsBeforeRetry = list.mock.calls.length;
    list
      .mockReturnValueOnce(firstRetry.promise)
      .mockReturnValueOnce(secondRetry.promise);
    await act(async () => {
      result.retryFailedRanges();
    });
    expect(list).toHaveBeenCalledTimes(callsBeforeRetry + 2);

    const firstResponse = {
      hasMore: true,
      list: rows.slice(30, 120),
      total: null,
    };
    const secondResponse = {
      hasMore: true,
      list: rows.slice(90, 180),
      total: null,
    };
    const responses = reverseOrder
      ? ([
          [secondRetry, secondResponse],
          [firstRetry, firstResponse],
        ] as const)
      : ([
          [firstRetry, firstResponse],
          [secondRetry, secondResponse],
        ] as const);

    for (const [pending, response] of responses) {
      await act(async () => {
        pending.resolve(response);
      });
    }

    expect(result.hasFetchFailure).toBe(false);
    expect(result.cacheValid).toBe(true);
    expect(result.getItem(35)?.id).toBe("35");
    expect(result.getItem(150)?.id).toBe("150");

    const callsAfterRetries = list.mock.calls.length;
    await act(async () => {
      result.loadRange(60, 70);
      result.loadRange(120, 130);
    });
    expect(list).toHaveBeenCalledTimes(callsAfterRetries);
  },
);

test("连续删除使用最新索引并忽略首次回填", async () => {
  const old = deferred<ClipboardItemPage>();
  const current = deferred<ClipboardItemPage>();
  list.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  rows.splice(1, 1);
  const previous = page();
  rows.splice(1, 1);
  await act(async () => {
    result.removeItemById("1");
    result.removeItemById("2");
  });
  expect(result.getItem(1)?.id).toBe("3");
  await act(async () => {
    current.resolve(page());
  });
  await act(async () => {
    old.resolve(previous);
  });
  expect(result.total).toBe(298);
  expect(result.getItem(1)?.id).toBe("3");
});

test("深页置顶后按后端顺序恢复顶部和当前范围", async () => {
  await act(async () => {
    result.loadRange(240, 250);
  });
  const [item] = rows.splice(245, 1);
  rows.unshift({ ...item, isPinned: true });
  await act(async () => {
    result.reloadCurrentRange();
  });
  expect(countLeadingPinnedItems(result.getItem)).toBe(1);
  expect(result.getItem(0)?.id).toBe("245");
  expect(result.getItem(245)?.id).toBe("244");
});

test("同一总数下旧分页只补齐缺口", async () => {
  const old = deferred<ClipboardItemPage>();
  const previous = page(30, 90);
  list.mockReturnValueOnce(old.promise);
  await act(async () => {
    result.loadRange(60, 70);
  });
  rows[90] = { ...rows[90], id: "new" };
  await act(async () => {
    result.loadRange(90, 100);
  });
  await act(async () => {
    old.resolve(previous);
  });
  expect(result.getItem(45)?.id).toBe("45");
  expect(result.getItem(90)?.id).toBe("new");
});

test("回滚到被旧请求覆盖的范围后，总数变化仍补齐可见缺口", async () => {
  const old = deferred<ClipboardItemPage>();
  const previous = page(30, 90);
  list.mockReturnValueOnce(old.promise);
  await act(async () => {
    result.loadRange(60, 70);
  });
  rows.shift();
  await act(async () => {
    result.invalidateTotal();
  });
  await act(async () => {
    result.loadRange(120, 130);
  });
  await act(async () => {
    result.loadRange(60, 70);
  });
  expect(
    list.mock.calls.filter(([query]) => {
      return query.includeTotal === true && query.limit === 0;
    }),
  ).toHaveLength(2);
  expect(result.getItem(60)?.id).toBe("61");
  await act(async () => {
    old.resolve(previous);
  });
  expect(result.total).toBe(299);
  expect(result.getItem(60)?.id).toBe("61");
});

test("深页刷新期间新增记录时忽略旧响应并保留新范围", async () => {
  const old = deferred<ClipboardItemPage>();
  const previous = page(30, 90);
  list.mockReturnValueOnce(old.promise);

  await act(async () => {
    result.loadRange(60, 70);
  });

  rows.unshift({ ...rows[0], id: "inserted" });
  await act(async () => {
    result.invalidateTotal();
    result.loadRange(60, 70);
  });

  expect(result.getItem(60)?.id).toBe("59");
  await act(async () => {
    old.resolve(previous);
  });

  expect(result.getItem(60)?.id).toBe("59");
});

test("点加载索引零不会裁剪实际视口缓存", async () => {
  rows = Array.from({ length: 700 }, (_, index) => {
    return { id: String(index), isPinned: false } as ClipboardItem;
  });

  await render("deep");
  await act(async () => {
    result.loadRange(390, 509);
  });
  await act(async () => {
    result.loadRange(450, 479);
  });
  expect(result.getItem(0)).toBeFalsy();
  expect(result.getItem(450)?.id).toBe("450");

  const point = deferred<ClipboardItemPage>();
  list.mockReturnValueOnce(point.promise);
  await act(async () => {
    result.loadItemAt(0);
    result.loadRange(451, 480);
  });
  await act(async () => {
    point.resolve({ ...page(0), total: null });
  });

  expect(result.getItem(0)?.id).toBe("0");
  expect(result.getItem(1)).toBeFalsy();
  for (let index = 450; index <= 480; index += 1) {
    expect(result.getItem(index)?.id).toBe(String(index));
  }
  list.mockClear();
  await act(async () => {
    result.reloadCurrentRange();
  });
  expect(list.mock.calls[0][0]).toMatchObject({ limit: 120, offset: 420 });
  expect(result.getItem(479)?.id).toBe("479");
});

test("跨页置顶在深页恢复与删除后保持完整", async () => {
  for (const row of rows.slice(0, 32)) row.isPinned = true;
  await act(async () => {
    result.loadRange(240, 250);
  });
  await act(async () => {
    result.reloadCurrentRange(true);
  });
  expect(countLeadingPinnedItems(result.getItem)).toBe(32);
  rows.splice(10, 1);
  await act(async () => {
    result.removeItemById("10");
  });
  expect(countLeadingPinnedItems(result.getItem)).toBe(31);
  expect(result.getItem(30)?.id).toBe("31");
  expect(result.getItem(240)?.id).toBe("241");
});
