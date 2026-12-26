import { allPreferenceSettings } from "../config/preferenceSchema";
import {
  translatePreferenceSection,
  translatePreferenceSetting,
  translatePreferenceTab,
} from "./preferenceI18n";

export type PreferenceSearchResult = (typeof allPreferenceSettings)[number];
export type PreferenceSearchTranslator = Parameters<
  typeof translatePreferenceTab
>[0];

/**
 * 从完整设置 schema 中执行轻量本地搜索，返回最多 8 条可跳转结果。
 */
export function searchPreferenceSettings(
  query: string,
  t: PreferenceSearchTranslator,
): PreferenceSearchResult[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [];

  return allPreferenceSettings
    .map((result) => {
      const { section, setting, tab } = result;
      const title = translatePreferenceSetting(
        t,
        setting,
        "title",
      ).toLowerCase();
      const haystack = [
        translatePreferenceTab(t, tab),
        translatePreferenceSection(t, section, "title"),
        title,
        setting.id,
        translatePreferenceSetting(t, setting, "description"),
        ...(setting.keywords ?? []),
      ]
        .join(" ")
        .toLowerCase();

      return {
        rank:
          title === normalized
            ? 3
            : title.includes(normalized)
              ? 2
              : haystack.includes(normalized)
                ? 1
                : 0,
        result,
      };
    })
    .filter(({ rank }) => {
      return rank > 0;
    })
    .sort((a, b) => {
      return b.rank - a.rank;
    })
    .slice(0, 8)
    .map(({ result }) => {
      return result;
    });
}
