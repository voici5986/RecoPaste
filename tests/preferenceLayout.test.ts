import { expect, test } from "vitest";
import en from "@/locales/en-US/preferences.json";
import zh from "@/locales/zh-CN/preferences.json";
import {
  allPreferenceSettings,
  preferenceTabs,
  requirePreferenceSetting,
} from "@/pages/Preference/config/preferenceSchema";
import {
  type PreferenceSearchTranslator,
  searchPreferenceSettings,
} from "@/pages/Preference/utils/preferenceSearch";

test("设置仅出现一次，导航与同页分组在两种语言下均有标题", () => {
  expect(
    preferenceTabs.map((tab) => {
      return tab.id;
    }),
  ).toEqual([
    "general",
    "record",
    "organize",
    "reuse",
    "actions",
    "workflow",
    "data",
    "about",
  ]);
  const ids = allPreferenceSettings.map(({ setting }) => {
    return setting.id;
  });
  expect(ids).toHaveLength(67);
  expect(new Set(ids).size).toBe(ids.length);
  for (const { tab, section, setting } of allPreferenceSettings) {
    for (const locale of [zh, en]) {
      expect(locale.schema.tabs[tab.id].title).toBeTruthy();
      expect(locale.schema.sections).toHaveProperty([section.id, "title"]);
    }
    if (setting.parentId)
      expect(section.settings).toContain(
        requirePreferenceSetting(setting.parentId),
      );
  }
});

test("同一分类超过八项时，精确标题和设置 ID 仍然能定位", () => {
  const translate = ((key: string) => {
    if (key === "schema.settings.window.selectGroupOnOpen.title")
      return "打开时显示分组";
    return "打开时显示分组的说明";
  }) as PreferenceSearchTranslator;
  expect(
    searchPreferenceSettings("打开时显示分组", translate)[0].setting.id,
  ).toBe("window.selectGroupOnOpen");
  expect(
    searchPreferenceSettings("backup.importHistory", translate)[0].tab.id,
  ).toBe("data");
});

test("操作保护、维护与引导按确认的分组展示，剪贴板窗口仍在外观与预览", () => {
  const groups = (id: string) => {
    return preferenceTabs
      .find((tab) => {
        return tab.id === id;
      })
      ?.sections.map((section) => {
        return section.id;
      });
  };
  expect(groups("general")).toEqual(["startup", "control", "globalShortcuts"]);
  expect(groups("about")).toContain("onboarding");
  expect(groups("actions")).toEqual(["actions", "deletionProtection"]);
  expect(groups("data")).toEqual(["localData", "backup", "maintenance"]);
  expect(groups("workflow")).toContain("window");
});
