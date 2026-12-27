import { useMount, useUnmount } from "ahooks";
import { useRef, useState } from "react";
import {
  type BackupReceivedPayload,
  takePendingBackup,
  takePendingPreferenceHighlight,
} from "@/commands";
import { TAURI_EVENT } from "@/constants/events";
import { useTauriListen } from "@/hooks/useTauriListen";
import type { PreferenceHighlightSettingPayload } from "@/types/events";

/**
 * 窗口重建时恢复暂存事件，优先保留挂载后收到的实时事件。
 */
export const usePreferenceEvents = (
  highlightBackupImport: () => void,
  highlightSetting: (settingId: string) => void,
  refreshStorage: () => Promise<void>,
) => {
  const [backupImportTarget, setBackupImportTarget] =
    useState<BackupReceivedPayload | null>(null);
  const receivedBackup = useRef(false);
  const receivedHighlight = useRef(false);
  const disposed = useRef(false);

  const closeBackupImportModal = () => {
    setBackupImportTarget(null);
  };

  const handleBackupImported = () => {
    if (disposed.current) return;

    setBackupImportTarget((current) => {
      return current === backupImportTarget ? null : current;
    });
    void refreshStorage();
  };

  useTauriListen<BackupReceivedPayload>(
    TAURI_EVENT.BACKUP_RECEIVED,
    (event) => {
      receivedBackup.current = true;
      highlightBackupImport();
      setBackupImportTarget(event.payload);
    },
  );

  useTauriListen<PreferenceHighlightSettingPayload>(
    TAURI_EVENT.PREFERENCE_HIGHLIGHT_SETTING,
    (event) => {
      receivedHighlight.current = true;
      highlightSetting(event.payload.settingId);
    },
  );

  useMount(async () => {
    disposed.current = false;
    const pendingBackup = await takePendingBackup();
    if (disposed.current) return;

    if (pendingBackup && !receivedBackup.current) {
      if (!receivedHighlight.current) highlightBackupImport();
      setBackupImportTarget(pendingBackup);
    }

    const pendingHighlight = await takePendingPreferenceHighlight();
    if (disposed.current || receivedHighlight.current || receivedBackup.current)
      return;

    if (pendingHighlight) highlightSetting(pendingHighlight);
  });

  useUnmount(() => {
    disposed.current = true;
  });

  return { backupImportTarget, closeBackupImportModal, handleBackupImported };
};
