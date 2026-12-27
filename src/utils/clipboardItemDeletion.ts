import type { ClipboardItem, ClipboardRange } from "@/types/clipboard";
import type { Content } from "@/types/settings";

type DeletionTarget = Pick<ClipboardItem, "isFavorite" | "isPinned">;
type DeletionSettings = Pick<
  Content,
  | "deleteConfirm"
  | "deleteFavoriteConfirm"
  | "deleteFavoriteItems"
  | "deleteFavoriteItemsOnlyInFavoriteGroup"
  | "deletePinnedConfirm"
  | "deletePinnedItems"
>;

/** Determines whether an item can be deleted under content protection settings and the active range. */
export function canDeleteClipboardItem(
  item: DeletionTarget,
  settings: DeletionSettings,
  range: ClipboardRange,
): boolean {
  if (item.isPinned && !settings.deletePinnedItems) return false;

  if (!item.isFavorite) return true;
  if (!settings.deleteFavoriteItems) return false;
  if (!settings.deleteFavoriteItemsOnlyInFavoriteGroup) return true;

  return range === "favorite";
}

/** Selects the confirmation setting for an ordinary, favorite, pinned, or protected item. */
export function requiresClipboardItemDeleteConfirmation(
  item: DeletionTarget,
  settings: DeletionSettings,
): boolean {
  return (
    (item.isFavorite && settings.deleteFavoriteConfirm) ||
    (item.isPinned && settings.deletePinnedConfirm) ||
    (!item.isFavorite && !item.isPinned && settings.deleteConfirm)
  );
}
