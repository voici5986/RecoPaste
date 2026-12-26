import { useEffect, useMemo, useRef, useState } from "react";
import type { Settings } from "@/types/settings";
import {
  allPreferenceSettings,
  preferenceTabs,
} from "../config/preferenceSchema";
import type { PreferenceSetting, PreferenceTabId } from "../types/preferences";
import {
  resetContentScroll,
  scrollHighlightedSetting,
} from "../utils/preferenceScroll";
import {
  type PreferenceSearchResult,
  type PreferenceSearchTranslator,
  searchPreferenceSettings,
} from "../utils/preferenceSearch";

type PreferenceHighlightTarget = {
  settingId: string;
  token: number;
};

/**
 * 管理偏好页的分类导航、搜索结果和定位高亮状态。
 */
export function usePreferenceNavigation(
  t: PreferenceSearchTranslator,
  reduceMotion: boolean,
  settings: Settings,
) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [activeTabId, setActiveTabId] = useState<PreferenceTabId>("general");
  const [searchQuery, setSearchQuery] = useState("");
  const [highlightTarget, setHighlightTarget] =
    useState<PreferenceHighlightTarget | null>(null);
  const [revealedChild, setRevealedChild] = useState<PreferenceSetting | null>(
    null,
  );

  const activeTab =
    preferenceTabs.find((tab) => {
      return tab.id === activeTabId;
    }) ?? preferenceTabs[0];
  const searchResults = useMemo(() => {
    return searchPreferenceSettings(searchQuery, t);
  }, [searchQuery, t]);
  const handleTabSelect = (nextTabId: PreferenceTabId) => {
    setActiveTabId(nextTabId);
    setHighlightTarget(null);
    setRevealedChild(null);
    setSearchQuery("");
    resetContentScroll(contentRef.current);
  };

  const handlePickSearchResult = (result: PreferenceSearchResult) => {
    highlightSetting(result.setting.id);
  };

  /**
   * 切换到指定设置项所属分类，并触发滚动高亮。
   */
  const highlightSetting = (settingId: string) => {
    const target = allPreferenceSettings.find((item) => {
      return item.setting.id === settingId;
    });
    if (!target) return;

    setActiveTabId(target.tab.id);
    setSearchQuery("");
    setRevealedChild(target.setting.parentId ? target.setting : null);
    setHighlightTarget((currentTarget) => {
      return {
        settingId,
        token: (currentTarget?.token ?? 0) + 1,
      };
    });
  };

  const highlightBackupImport = () => {
    highlightSetting("backup.importHistory");
  };

  // 高亮结束后保留定位的子项。父项启用后，恢复由父开关控制折叠。
  useEffect(() => {
    if (revealedChild && !revealedChild.disabledWhen?.(settings)) {
      setRevealedChild(null);
    }
  }, [revealedChild, settings]);

  useEffect(() => {
    if (!highlightTarget) return;

    const scrollTimer = window.setTimeout(() => {
      scrollHighlightedSetting(
        contentRef.current,
        highlightTarget.settingId,
        reduceMotion,
      );
    }, 0);
    const clearTimer = window.setTimeout(
      () => {
        setHighlightTarget((currentTarget) => {
          if (!currentTarget) return currentTarget;
          if (currentTarget.token !== highlightTarget.token) {
            return currentTarget;
          }

          return null;
        });
      },
      reduceMotion ? 1200 : 2200,
    );

    return () => {
      window.clearTimeout(scrollTimer);
      window.clearTimeout(clearTimer);
    };
  }, [highlightTarget, reduceMotion]);

  return {
    activeTab,
    activeTabId,
    contentRef,
    handlePickSearchResult,
    handleSearchChange: setSearchQuery,
    handleTabSelect,
    highlightBackupImport,
    highlightSetting,
    highlightTarget,
    revealedSettingId: revealedChild?.id ?? null,
    searchQuery,
    searchResults,
  };
}
