import type { FC } from "react";
import { useTranslation } from "react-i18next";
import type { StorageUsage } from "@/commands";
import { cn } from "@/utils/cn";
import type { PreferenceStorageState } from "../types/preferences";
import {
  formatBytes,
  storageMeterClass,
  storageTargetBytes,
  storageToneClass,
} from "../utils/storageUsage";

interface PreferenceStorageUsagePanelProps {
  onOpen: () => void;
  state: PreferenceStorageState;
  storageUsage: StorageUsage | null;
}

/**
 * 侧栏里的本地存储摘要，展示当前环境数据目录的递归占用。
 */
const PreferenceStorageUsagePanel: FC<PreferenceStorageUsagePanelProps> = (
  props,
) => {
  const { t } = useTranslation("preferences");
  const { onOpen, state, storageUsage } = props;
  const isReady = state === "ready" && storageUsage !== null;
  const totalLabel = storageUsage ? formatBytes(storageUsage.totalBytes) : "--";
  const targetLabel = storageUsage
    ? formatBytes(storageTargetBytes(storageUsage.totalBytes))
    : "--";
  const usageLabel =
    state === "loading"
      ? t("storage.loading")
      : t("storage.usage", { target: targetLabel, total: totalLabel });
  const meterClassName = isReady
    ? storageMeterClass(storageUsage.totalBytes)
    : "w-1/5";
  const storageToneClassName = isReady
    ? storageToneClass(storageUsage.totalBytes)
    : { bg: "bg-ant-success", text: "text-ant-success" };

  return (
    <button
      className="w-full cursor-pointer border-0 bg-transparent p-0 pb-3 text-left"
      onClick={onOpen}
      type="button"
    >
      <span className="rounded-2 border-ant-border-secondary bg-ant-fill-quaternary hover:bg-ant-fill-tertiary block border px-3 py-3">
        <span className="flex min-w-0 items-start gap-2.5">
          <span
            className={cn(
              "flex size-7 shrink-0 items-center justify-center text-lg",
              state === "error" ? "text-ant-error" : storageToneClassName.text,
            )}
          >
            <i aria-hidden="true" className="i-lucide:hard-drive" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="text-ant-text block truncate text-sm leading-tight font-medium">
              {t("storage.title")}
            </span>
            <span
              className={cn(
                "mt-1 block truncate text-xs leading-tight font-medium",
                state === "error" ? "text-ant-error" : "text-ant-secondary",
              )}
            >
              {state === "error" ? t("storage.error") : usageLabel}
            </span>
          </span>
        </span>

        <span className="bg-ant-fill-secondary mt-3 block h-1 overflow-hidden rounded-full">
          <span
            className={cn(
              "block h-full rounded-full transition-all motion-reduce:transition-none",
              state === "error" ? "bg-ant-error" : storageToneClassName.bg,
              meterClassName,
            )}
          />
        </span>
      </span>
    </button>
  );
};

export default PreferenceStorageUsagePanel;
