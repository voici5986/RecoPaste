import type { ClipboardAction, ClipboardItem } from "@/types/clipboard";
import type { ItemAction } from "@/types/settings";

export type ClipboardUserAction = ClipboardAction | ItemAction;

export interface ClipboardActionHandlers {
  copy: (
    item: ClipboardItem,
    plain: boolean,
    reason: string,
  ) => Promise<void> | void;
  delete: (item: ClipboardItem) => Promise<void> | void;
  editNote: (item: ClipboardItem, reason: string) => void;
  moveToGroup: (item: ClipboardItem, groupId: string) => Promise<void> | void;
  openLink: (
    item: ClipboardItem,
    mailto: boolean,
    reason: string,
  ) => Promise<void> | void;
  paste: (
    item: ClipboardItem,
    plain: boolean,
    reason: string,
  ) => Promise<void> | void;
  reveal: (item: ClipboardItem, reason: string) => Promise<void> | void;
  saveImage: (item: ClipboardItem, reason: string) => Promise<void> | void;
  toggleFavorite: (item: ClipboardItem) => Promise<void> | void;
  togglePinned: (item: ClipboardItem) => Promise<void> | void;
}

export interface ClipboardActionDispatchOptions {
  groupId?: string;
  reason?: string;
}

/**
 * 将快捷动作、右键动作和卡片动作映射到同一组产品动作回调。
 * 该层只处理动作语义，不保存列表数据，也不直接调用 Rust command。
 */
export async function dispatchClipboardAction(
  action: ClipboardUserAction,
  item: ClipboardItem,
  handlers: ClipboardActionHandlers,
  options: ClipboardActionDispatchOptions = {},
) {
  const reason = options.reason ?? action;

  switch (action) {
    case "paste":
      await handlers.paste(item, false, reason);
      return;
    case "pasteAsPlainText":
    case "pasteAsPath":
    case "pastePlain":
    case "pastePath":
      await handlers.paste(item, true, reason);
      return;
    case "copy":
      await handlers.copy(item, false, reason);
      return;
    case "copyPlain":
      await handlers.copy(item, true, reason);
      return;
    case "openLink":
      await handlers.openLink(item, false, reason);
      return;
    case "sendEmail":
      await handlers.openLink(item, true, reason);
      return;
    case "revealInExplorer":
    case "reveal":
      await handlers.reveal(item, reason);
      return;
    case "saveImage":
      await handlers.saveImage(item, reason);
      return;
    case "toggleFavorite":
    case "star":
      await handlers.toggleFavorite(item);
      return;
    case "togglePinned":
    case "pinItem":
      await handlers.togglePinned(item);
      return;
    case "moveToGroup":
      if (options.groupId) await handlers.moveToGroup(item, options.groupId);
      return;
    case "editNote":
    case "note":
      handlers.editNote(item, reason);
      return;
    case "delete":
      await handlers.delete(item);
      return;
  }
}
