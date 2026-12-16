import { useMount, useUnmount } from "ahooks";
import { useRef, useState } from "react";
import {
  type ChangeStorageLocationResult,
  type CleanCacheResult,
  type ExportHistoryBackupResult,
  getStorageLocation,
  getStorageUsage,
  type StorageLocation,
  type StorageUsage,
} from "@/commands";
import { log } from "@/utils/log";
import type {
  PreferenceSetting,
  PreferenceStorageState,
} from "../types/preferences";

/**
 * 汇总存储统计与设置操作结果，避免较早的扫描覆盖最新操作。
 */
export const usePreferenceStorage = () => {
  const [storageState, setStorageState] =
    useState<PreferenceStorageState>("loading");
  const [storageUsage, setStorageUsage] = useState<StorageUsage | null>(null);
  const [storageLocation, setStorageLocation] =
    useState<StorageLocation | null>(null);
  const revision = useRef(0);
  const disposed = useRef(false);

  const handleActionComplete = (
    setting: PreferenceSetting,
    result?:
      | ChangeStorageLocationResult
      | CleanCacheResult
      | ExportHistoryBackupResult,
  ) => {
    if (disposed.current) return;

    if (result && "storageUsage" in result) {
      revision.current += 1;
      if ("location" in result) {
        setStorageLocation(result.location);
      }
      setStorageUsage(result.storageUsage);
      setStorageState("ready");
      return;
    }

    if (
      setting.id.startsWith("localData.") ||
      setting.id.startsWith("backup.")
    ) {
      void refreshStorage();
    }
  };

  /**
   * 加载当前环境数据目录的递归占用，用于侧栏低频状态展示。
   */
  const refreshStorage = async () => {
    const request = ++revision.current;
    setStorageState("loading");

    try {
      const [usage, location] = await Promise.all([
        getStorageUsage(),
        getStorageLocation(),
      ]);

      if (disposed.current) return;

      // 清理缓存只返回占用，首次扫描仍可补齐尚未加载的目录。
      if (request !== revision.current) {
        setStorageLocation((current) => {
          return current ?? location;
        });
        return;
      }

      setStorageUsage(usage);
      setStorageLocation(location);
      setStorageState("ready");
    } catch (error) {
      if (request !== revision.current) return;

      log.warn("load storage usage failed", error);
      setStorageState("error");
    }
  };

  useMount(() => {
    disposed.current = false;
    void refreshStorage();
  });

  useUnmount(() => {
    disposed.current = true;
    revision.current += 1;
  });

  return {
    handleActionComplete,
    refreshStorage,
    storageLocation,
    storageState,
    storageUsage,
  };
};
