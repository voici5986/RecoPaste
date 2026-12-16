import { expect, test } from "vitest";
import {
  getAllowedClipboardActions,
  getNextKeyboardIndex,
  getOpenClipboardAction,
  shouldRefreshDeduplicatedClipboardItem,
} from "@/pages/Clipboard/components/listUtils";
import type { ClipboardAction, ClipboardItem } from "@/types/clipboard";

test("方向键连续按下时从尚未加载的目标索引继续移动", () => {
  const getSelectedIndex = () => null;

  const firstTarget = getNextKeyboardIndex(
    getSelectedIndex,
    4,
    null,
    20,
    "ArrowDown",
  );
  const secondTarget = getNextKeyboardIndex(
    getSelectedIndex,
    4,
    null,
    20,
    "ArrowDown",
    firstTarget,
  );

  expect(firstTarget).toBe(5);
  expect(secondTarget).toBe(6);
});

test("导航索引遵守列表边界并忽略越界的待处理目标", () => {
  const getSelectedIndex = (id: string) => (id === "selected" ? 1 : null);

  expect(
    getNextKeyboardIndex(getSelectedIndex, 1, "selected", 3, "ArrowUp"),
  ).toBe(0);
  expect(
    getNextKeyboardIndex(getSelectedIndex, 1, "selected", 3, "ArrowDown"),
  ).toBe(2);
  expect(
    getNextKeyboardIndex(getSelectedIndex, 1, "selected", 3, "ArrowDown", 3),
  ).toBe(2);
  expect(getNextKeyboardIndex(getSelectedIndex, 0, null, 0, "ArrowDown")).toBe(
    null,
  );
});

test("Windows 菜单保留 Explorer 动作并按保护状态过滤删除", () => {
  const item = { id: "item" } as ClipboardItem;
  const actions: ClipboardAction[] = ["revealInExplorer", "delete"];

  expect(getAllowedClipboardActions(actions, item, () => true)).toEqual([
    "revealInExplorer",
    "delete",
  ]);
  expect(getAllowedClipboardActions(actions, item, () => false)).toEqual([
    "revealInExplorer",
  ]);
  expect(getOpenClipboardAction(actions)).toBe("revealInExplorer");
});

test("去重更新仅刷新可能受影响的分类，未知类型采取保守刷新", () => {
  expect(
    shouldRefreshDeduplicatedClipboardItem("all", "image", null, "image"),
  ).toBe(true);
  expect(
    shouldRefreshDeduplicatedClipboardItem("all", "image", null, "text"),
  ).toBe(false);
  expect(
    shouldRefreshDeduplicatedClipboardItem("favorite", "image", null, "text"),
  ).toBe(true);
  expect(
    shouldRefreshDeduplicatedClipboardItem(
      "all",
      "image",
      "custom-group",
      "text",
    ),
  ).toBe(true);
  expect(shouldRefreshDeduplicatedClipboardItem("all", "image", null)).toBe(
    true,
  );
});
