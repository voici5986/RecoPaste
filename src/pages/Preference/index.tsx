import { getName, getVersion } from "@tauri-apps/api/app";
import { useMount } from "ahooks";
import { motion, useReducedMotion } from "motion/react";
import type { FC } from "react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useSnapshot } from "valtio";
import ScrollArea from "@/components/ScrollArea";
import { settingsState } from "@/stores/settings";
import type { Settings } from "@/types/settings";
import { log } from "@/utils/log";
import BackupImportModal from "./components/BackupImportModal";
import PreferenceHeader from "./components/PreferenceHeader";
import PreferenceSection from "./components/PreferenceSection";
import PreferenceSidebar from "./components/PreferenceSidebar";
import { usePreferenceEvents } from "./hooks/usePreferenceEvents";
import { usePreferenceNavigation } from "./hooks/usePreferenceNavigation";
import { usePreferenceStorage } from "./hooks/usePreferenceStorage";
import {
  commitSettingChange,
  settingValuesEqual,
} from "./services/preferenceSettings";
import type { PreferenceSetting, SettingValue } from "./types/preferences";

interface AppMetadata {
  name: string;
  version: string;
}

/**
 * RecoPaste 偏好设置：以用户心智组织设置，而非代码模块。
 */
const Preference: FC = () => {
  const { t } = useTranslation("preferences");
  const settings = useSnapshot(settingsState) as Settings;
  const shouldReduceMotion = useReducedMotion();
  const reduceMotion = shouldReduceMotion === true;
  const {
    activeTab,
    activeTabId,
    contentRef,
    handlePickSearchResult,
    handleSearchChange,
    handleTabSelect,
    highlightBackupImport,
    highlightSetting,
    highlightTarget,
    revealedSettingId,
    searchQuery,
    searchResults,
  } = usePreferenceNavigation(t, reduceMotion, settings);
  const [appMetadata, setAppMetadata] = useState<AppMetadata>({
    name: "",
    version: "",
  });
  const {
    handleActionComplete,
    refreshStorage,
    storageLocation,
    storageState,
    storageUsage,
  } = usePreferenceStorage();
  const { backupImportTarget, closeBackupImportModal, handleBackupImported } =
    usePreferenceEvents(
      highlightBackupImport,
      highlightSetting,
      refreshStorage,
    );

  const handleSettingChange = async (
    setting: PreferenceSetting,
    value: SettingValue,
  ) => {
    if (!setting.path) return;

    const currentValue = setting.value?.(settings);
    if (currentValue === void 0) return;
    if (settingValuesEqual(currentValue, value)) return;

    try {
      await commitSettingChange(setting, value);
    } catch {
      // 错误 toast 已由 commands 层统一处理；设置镜像等待 Rust 事件回灌。
    }
  };

  /**
   * 从 Tauri 应用元信息读取展示名称和版本，避免前端手写包信息。
   */
  const initializeAppMetadata = async () => {
    try {
      const [name, version] = await Promise.all([getName(), getVersion()]);

      setAppMetadata({ name, version });
    } catch (error) {
      log.warn("load app metadata failed", error);
    }
  };

  useMount(() => {
    void initializeAppMetadata();
  });

  if (!activeTab) return null;

  return (
    <div className="bg-ant-layout text-ant-text h-screen overflow-hidden">
      <motion.div
        animate={{ opacity: 1, y: 0 }}
        className="bg-ant-layout flex h-full overflow-hidden"
        data-tauri-drag-region
        initial={{ opacity: 0, y: reduceMotion ? 0 : 6 }}
        transition={{ duration: reduceMotion ? 0 : 0.18, ease: "easeOut" }}
      >
        <PreferenceSidebar
          activeTabId={activeTabId}
          appName={appMetadata.name}
          appVersion={appMetadata.version}
          onTabSelect={handleTabSelect}
          storageState={storageState}
          storageUsage={storageUsage}
        />

        <main className="bg-ant-layout flex min-w-0 flex-1 flex-col overflow-hidden">
          <PreferenceHeader
            activeTab={activeTab}
            onChange={handleSettingChange}
            onPickSearchResult={handlePickSearchResult}
            onSearchChange={handleSearchChange}
            searchQuery={searchQuery}
            searchResults={searchResults}
          />

          <ScrollArea
            className="min-h-0 flex-1"
            contentClassName="mx-auto max-w-260 p-6"
            data-tauri-drag-region
            ref={contentRef}
          >
            <motion.div
              animate={{ opacity: 1 }}
              className="flex flex-col gap-5"
              initial={{ opacity: 0 }}
              key={activeTab.id}
              transition={{ duration: reduceMotion ? 0 : 0.12 }}
            >
              {activeTab.sections.map((section) => {
                return (
                  <PreferenceSection
                    highlightedSettingId={highlightTarget?.settingId ?? null}
                    highlightToken={highlightTarget?.token ?? 0}
                    key={section.id}
                    onActionComplete={handleActionComplete}
                    onChange={handleSettingChange}
                    revealedSettingId={revealedSettingId}
                    section={section}
                    settings={settings}
                    shouldReduceMotion={reduceMotion}
                    storageLocation={storageLocation}
                  />
                );
              })}
            </motion.div>
          </ScrollArea>
        </main>
      </motion.div>

      <BackupImportModal
        onCancel={closeBackupImportModal}
        onImported={handleBackupImported}
        open={backupImportTarget !== null}
        target={backupImportTarget}
      />
    </div>
  );
};

export default Preference;
