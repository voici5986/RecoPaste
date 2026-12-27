import { expect, test, vi } from "vitest";
import {
  type ClipboardActionHandlers,
  dispatchClipboardAction,
} from "@/pages/Clipboard/components/clipboardActionDispatcher";
import type { ClipboardItem } from "@/types/clipboard";

const item = { id: "item-1", subKind: "email" } as ClipboardItem;

function createHandlers() {
  return {
    copy: vi.fn(),
    delete: vi.fn(),
    editNote: vi.fn(),
    moveToGroup: vi.fn(),
    openLink: vi.fn(),
    paste: vi.fn(),
    reveal: vi.fn(),
    saveImage: vi.fn(),
    toggleFavorite: vi.fn(),
    togglePinned: vi.fn(),
  } satisfies ClipboardActionHandlers;
}

test("统一把菜单动作映射到对应产品动作", async () => {
  const handlers = createHandlers();

  await dispatchClipboardAction("pasteAsPlainText", item, handlers, {
    reason: "menuPaste",
  });
  await dispatchClipboardAction("sendEmail", item, handlers, {
    reason: "menuEmail",
  });
  await dispatchClipboardAction("moveToGroup", item, handlers, {
    groupId: "group-1",
  });

  expect(handlers.paste).toHaveBeenCalledWith(item, true, "menuPaste");
  expect(handlers.openLink).toHaveBeenCalledWith(item, true, "menuEmail");
  expect(handlers.moveToGroup).toHaveBeenCalledWith(item, "group-1");
});

test("卡片快捷动作与菜单动作共享同一映射", async () => {
  const handlers = createHandlers();

  await dispatchClipboardAction("copyPlain", item, handlers, {
    reason: "quickCopyPlain",
  });
  await dispatchClipboardAction("star", item, handlers);
  await dispatchClipboardAction("pinItem", item, handlers);
  await dispatchClipboardAction("note", item, handlers, {
    reason: "quickNote",
  });

  expect(handlers.copy).toHaveBeenCalledWith(item, true, "quickCopyPlain");
  expect(handlers.toggleFavorite).toHaveBeenCalledWith(item);
  expect(handlers.togglePinned).toHaveBeenCalledWith(item);
  expect(handlers.editNote).toHaveBeenCalledWith(item, "quickNote");
});
