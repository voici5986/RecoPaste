import type { FC } from "react";
import { useTranslation } from "react-i18next";
import type { StorageUsage } from "@/commands";
import { cn } from "@/utils/cn";
import { preferenceTabs } from "../config/preferenceSchema";
import { APP_NAME_PLACEHOLDER } from "../constants";
import type {
  PreferenceStorageState,
  PreferenceTabId,
} from "../types/preferences";
import { translatePreferenceTab } from "../utils/preferenceI18n";
import PreferenceStorageUsagePanel from "./PreferenceStorageUsagePanel";

interface PreferenceSidebarProps {
  activeTabId: PreferenceTabId;
  appName: string;
  appVersion: string;
  storageState: PreferenceStorageState;
  storageUsage: StorageUsage | null;
  onTabSelect: (tabId: PreferenceTabId) => void;
}

/**
 * 偏好窗口左侧导航栏：展示应用身份、一级分类和本地存储概览。
 */
const PreferenceSidebar: FC<PreferenceSidebarProps> = (props) => {
  const { t } = useTranslation("preferences");
  const {
    activeTabId,
    appName,
    appVersion,
    storageState,
    storageUsage,
    onTabSelect,
  } = props;
  const appNameLabel = appName.length > 0 ? appName : APP_NAME_PLACEHOLDER;
  const appVersionLabel = appVersion.length > 0 ? `v${appVersion}` : "";

  const handleOpenStorage = () => {
    onTabSelect("data");
  };
  return (
    <aside
      className="border-ant-border-secondary bg-ant-container flex w-56 shrink-0 flex-col overflow-y-auto border-r"
      data-tauri-drag-region
    >
      <div className="flex items-center gap-2 px-4 py-4">
        <img
          alt=""
          className="size-10 shrink-0 object-contain"
          draggable={false}
          src="/logo.png"
        />
        <div className="flex h-full flex-col justify-between">
          <div className="text-ant-text text-base leading-none font-semibold">
            {appNameLabel}
          </div>
          {appVersionLabel.length > 0 && (
            <div className="text-ant-tertiary text-xs">{appVersionLabel}</div>
          )}
        </div>
      </div>

      <nav
        className="flex flex-1 flex-col gap-0.5 px-3 pb-3"
        data-tauri-drag-region
      >
        {preferenceTabs.map((tab) => {
          const selected = tab.id === activeTabId;
          const handleClick = () => {
            onTabSelect(tab.id);
          };

          const button = (
            <button
              aria-current={selected ? "page" : void 0}
              className={cn(
                "group rounded-1.75 focus-visible:ring-ant-primary relative flex h-10 w-full shrink-0 cursor-pointer items-center gap-2 border-0 bg-transparent px-2 text-left transition-colors focus-visible:ring-1 motion-reduce:transition-none",
                selected
                  ? "bg-ant-primary-bg text-ant-primary"
                  : "text-ant-secondary hover:bg-ant-fill-tertiary hover:text-ant-text",
              )}
              key={tab.id}
              onClick={handleClick}
              type="button"
            >
              <span
                className={cn(
                  "flex size-7.5 shrink-0 items-center justify-center text-lg transition-colors motion-reduce:transition-none",
                  selected
                    ? "text-ant-primary"
                    : "text-ant-tertiary group-hover:text-ant-secondary",
                )}
              >
                <i aria-hidden="true" className={tab.icon} />
              </span>
              <span className="min-w-0 flex-1 truncate text-sm leading-tight font-medium">
                {translatePreferenceTab(t, tab)}
              </span>
            </button>
          );
          if (tab.id !== "about") return button;
          return (
            <div className="mt-auto pt-3" key={tab.id}>
              <PreferenceStorageUsagePanel
                onOpen={handleOpenStorage}
                state={storageState}
                storageUsage={storageUsage}
              />
              {button}
            </div>
          );
        })}
      </nav>
    </aside>
  );
};

export default PreferenceSidebar;
