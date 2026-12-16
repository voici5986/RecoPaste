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

function Probe(props: { paused: boolean; keyword: string }) {
  result = useClipboardItems({ keyword: props.keyword }, props.paused);
  return null;
}

async function render(paused = false, keyword = "") {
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
    return page(query.offset, query.limit);
  });
  await render();
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
});

test("隐藏期清空后恢复为空列表", async () => {
  await render(true);
  rows = [];
  result.reload();
  expect(list).toHaveBeenCalledTimes(1);
  await render();
  expect(result.total).toBe(0);
  expect(result.getItem(0)).toBeNull();
  expect(result.loadingMore).toBe(false);
});

test("导入后旧范围越界时补拉新首页", async () => {
  await act(async () => {
    result.loadRange(240, 250);
  });
  await render(true);
  rows = rows.slice(50, 55);
  await render();
  expect(result.total).toBe(5);
  expect(result.getItem(0)?.id).toBe("50");
  expect(result.getItem(240)).toBeNull();
});

test("快速显隐与隐藏期筛选变化只接受最新结果", async () => {
  const old = deferred<ClipboardItemPage>();
  await render(true);
  list.mockReturnValueOnce(old.promise);
  await render();
  await render(true, "a");
  await render(true, "b");
  rows = rows.slice(10, 12);
  await render(false, "b");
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
    result.loadRange(90, 100);
  });
  await act(async () => {
    old.resolve(previous);
  });
  expect(result.total).toBe(299);
  expect(result.getItem(90)?.id).toBe("91");
});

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
    result.loadRange(120, 130);
  });
  await act(async () => {
    result.loadRange(60, 70);
  });
  expect(list).toHaveBeenCalledTimes(3);
  expect(result.getItem(60)).toBeNull();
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
  await render(true);
  await render();
  expect(countLeadingPinnedItems(result.getItem)).toBe(32);
  rows.splice(10, 1);
  await act(async () => {
    result.removeItemById("10");
  });
  expect(countLeadingPinnedItems(result.getItem)).toBe(31);
  expect(result.getItem(30)?.id).toBe("31");
  expect(result.getItem(240)?.id).toBe("241");
});
