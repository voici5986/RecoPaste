import type { ClipboardAction, ClipboardKind } from "@/types/clipboard";

export interface ClipboardUpdatedPayload {
  cleanup?: number;
  deduplicated?: boolean;
  id?: string;
  imported?: boolean;
  kind?: ClipboardKind;
}

export interface ClipboardMenuActionPayload {
  action: ClipboardAction;
  groupId?: string;
  itemId: string;
}

export interface WindowVisibilityPayload {
  label: string;
  visible: boolean;
}

export interface KeyboardNavEventPayload {
  code?: string;
  ctrlKey?: boolean;
  key: string;
  shiftKey?: boolean;
  type: "keydown" | "keyup";
}

export type WindowLifecyclePhase =
  | "notCreated"
  | "created"
  | "ready"
  | "visible"
  | "hiddenWarm"
  | "dormant"
  | "destroyPending"
  | "destroyed";

export interface WindowLifecycleEventPayload {
  generation: number;
  label: string;
  phase: WindowLifecyclePhase;
  reason: string;
  visible: boolean;
}

export interface WindowBeforeDestroyPayload {
  deadlineMs: number;
  generation: number;
  label: string;
}

export interface PreferenceHighlightSettingPayload {
  settingId: string;
}

export interface BackupReceivedPayload {
  mode: "encrypted" | "plain";
  path: string;
  source: "dragDrop" | "openFile";
}

export interface ShortcutConflictPayload {
  action: string;
  binding: string;
  reason: string;
}
