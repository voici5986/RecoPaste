import { expect, test } from "vitest";
import {
  buildShortcutFromEvent,
  formatRecordedShortcut,
  formatShortcutDisplay,
  getShortcutKeyDisplays,
} from "@/utils/shortcut";

test("快捷键展示固定使用 Windows 按键文案", () => {
  expect(getShortcutKeyDisplays("Ctrl+Enter")).toEqual(["Ctrl", "Enter"]);
  expect(getShortcutKeyDisplays("CmdOrCtrl+Enter")).toEqual(["Ctrl", "Enter"]);
  expect(getShortcutKeyDisplays("Super+V")).toEqual(["Win", "V"]);
  expect(formatShortcutDisplay("Ctrl+Enter")).toBe("Ctrl + Enter");
  expect(formatRecordedShortcut("Control+Shift+KeyA")).toBe("Ctrl+Shift+A");
});

test("录入时将 Ctrl 和 Windows 键映射为 Windows 快捷键", () => {
  const controlEvent = new KeyboardEvent("keydown", {
    code: "KeyV",
    ctrlKey: true,
    key: "v",
  });
  const windowsKeyEvent = new KeyboardEvent("keydown", {
    code: "KeyV",
    key: "v",
    metaKey: true,
  });

  expect(buildShortcutFromEvent(controlEvent)).toBe("Control+V");
  expect(buildShortcutFromEvent(windowsKeyEvent)).toBe("Super+V");
});
