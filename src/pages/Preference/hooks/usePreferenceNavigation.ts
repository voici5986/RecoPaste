import type { ChangeEvent } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { preferenceTabs } from "../config/preferenceSchema";
import type { PreferenceTabId } from "../types/preferences";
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
) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [activeTabId, setActiveTabId] = useState<PreferenceTabId>("record");
  const [activeSectionId, setActiveSectionId] = useState("capture");
  const [searchQuery, setSearchQuery] = useState("");
  const [highlightTarget, setHighlightTarget] =
    useState<PreferenceHighlightTarget | null>(null);

  const activeTab =
    preferenceTabs.find((tab) => {
      return tab.id === activeTabId;
    }) ?? preferenceTabs[0];
  const searchResults = useMemo(() => {
    return searchPreferenceSettings(searchQuery, t);
  }, [searchQuery, t]);
  const totalSettings = activeTab.sections.reduce((total, section) => {
    return total + section.settings.length;
  }, 0);
  const activeSection =
    activeTab.sections.find((section) => {
      return section.id === activeSectionId;
    }) ?? activeTab.sections[0];
  const isSourceSection = activeSection?.id === "source";

  const handleSearchChange = (event: ChangeEvent<HTMLInputElement>) => {
    setSearchQuery(event.target.value);
  };

  const handleTabSelect = (nextTabId: PreferenceTabId) => {
    const nextTab =
      preferenceTabs.find((tab) => {
        return tab.id === nextTabId;
      }) ?? preferenceTabs[0];
    const nextSectionId = nextTab.sections[0]?.id ?? "";

    setActiveTabId(nextTabId);
    setActiveSectionId(nextSectionId);
    resetContentScroll(contentRef.current);
  };

  const handleSectionSelect = (sectionId: string) => {
    setActiveSectionId(sectionId);
    resetContentScroll(contentRef.current);
  };

  const handlePickSearchResult = (result: PreferenceSearchResult) => {
    setActiveTabId(result.tab.id);
    setActiveSectionId(result.section.id);
    setSearchQuery("");
    highlightSetting(result.setting.id);
  };

  /**
   * 切换到指定设置项所属分类，并触发滚动高亮。
   */
  const highlightSetting = (settingId: string) => {
    const target = findPreferenceSetting(settingId);
    if (!target) return;

    setActiveTabId(target.tab.id);
    setActiveSectionId(target.section.id);
    setSearchQuery("");
    setHighlightTarget((currentTarget) => {
      return {
        settingId,
        token: (currentTarget?.token ?? 0) + 1,
      };
    });
  };

  const highlightBackupImport = () => {
    setActiveTabId("data");
    setActiveSectionId("backup");
    setHighlightTarget((currentTarget) => {
      return {
        settingId: "backup.importHistory",
        token: (currentTarget?.token ?? 0) + 1,
      };
    });
  };

  useEffect(() => {
    if (!highlightTarget) return;

    const scrollTimer = window.setTimeout(
      () => {
        scrollHighlightedSetting(
          contentRef.current,
          highlightTarget.settingId,
          reduceMotion,
        );
      },
      reduceMotion ? 0 : 140,
    );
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
    activeSection,
    activeSectionId,
    activeTab,
    activeTabId,
    contentRef,
    handlePickSearchResult,
    handleSearchChange,
    handleSectionSelect,
    handleTabSelect,
    highlightBackupImport,
    highlightSetting,
    highlightTarget,
    isSourceSection,
    searchQuery,
    searchResults,
    totalSettings,
  };
}

/**
 * 从完整偏好设置 schema 中找到指定设置项及其所属层级。
 */
function findPreferenceSetting(settingId: string) {
  for (const tab of preferenceTabs) {
    for (const section of tab.sections) {
      const setting = section.settings.find((item) => {
        return item.id === settingId;
      });
      if (!setting) continue;

      return { section, setting, tab };
    }
  }

  return null;
}
