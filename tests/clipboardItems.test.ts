import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { listClipboardItems } from "@/commands";
import { useClipboardItems } from "@/hooks/useClipboardItems";
import { countLeadingPinnedItems } from "@/pages/Clipboard/components/listUtils";
import type { ClipboardItem, ClipboardItemPage } from "@/types/clipboard";
import { deferred } from "./deferred";

vi.mock("@/commands", () => {
  return { listClipboardItems: vi.fn() };
});
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const list = vi.mocked(listClipboardItems);
let root: ReturnType<typeof createRoot>;
let result: ReturnType<typeof useClipboardItems>;
let rows: ClipboardItem[];

function Probe(props: { keyword: string; paused: boolean }) {
  result = useClipboardItems({ keyword: props.keyword }, props.paused);
  return null;
}

async function render(keyword = "", paused = false) {
  await act(async () => {
    root.render(createElement(Probe, { keyword, paused }));
  });
}

function page(offset = 0, limit = 30): ClipboardItemPage {
  return {
    hasMore: offset + limit < rows.length,
    list: rows.slice(offset, offset + limit),
    total: rows.length,
  };
}

beforeEach(async () => {
  root = createRoot(document.createElement("div"));
  rows = Array.from({ length: 300 }, (_, index) => {
    return { id: String(index), isPinned: false } as ClipboardItem;
  });
  list.mockReset().mockImplementation(async (query) => {
    const result = page(query.offset, query.limit);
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
  expect(list).toHaveBeenCalledTimes(1);
  expect(result.total).toBe(300);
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
    expect.objectContaining({ includeTotal: true, offset: 0 }),
  );

  await act(async () => {
    latest.resolve(page(0, 60));
  });

  expect(result.getItem(0)?.id).toBe("latest");
});

test("初始与过滤变化精确计数，滚动范围复用总数缓存", async () => {
  expect(list).toHaveBeenLastCalledWith(
    expect.objectContaining({ includeTotal: true, offset: 0 }),
  );
  expect(result.total).toBe(300);

  await act(async () => {
    result.loadRange(60, 70);
  });
  expect(list).toHaveBeenLastCalledWith(
    expect.objectContaining({ includeTotal: false, offset: 30 }),
  );
  expect(result.total).toBe(300);

  await render("new filter");
  expect(list).toHaveBeenLastCalledWith(
    expect.objectContaining({ includeTotal: true, keyword: "new filter" }),
  );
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

  expect(list).toHaveBeenLastCalledWith(
    expect.objectContaining({ includeTotal: true, limit: 30, offset: 0 }),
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
    expect.objectContaining({ includeTotal: true, offset: 30 }),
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
    expect.objectContaining({ includeTotal: true, offset: 0 }),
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
    expect.objectContaining({ includeTotal: false, offset: 90 }),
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
    expect.objectContaining({ includeTotal: true, offset: 90 }),
  );
  expect(result.getItem(100)?.id).toBe("reused");
  expect(result.total).toBe(300);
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
  expect(list).toHaveBeenCalledTimes(5);
  expect(result.getItem(60)?.id).toBe("61");
  await act(async () => {
    old.resolve(previous);
  });
  expect(result.total).toBe(299);
  expect(result.getItem(60)?.id).toBe("61");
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
