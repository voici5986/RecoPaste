/* @unocss-include */
import { CAPTURE_KIND_OPTIONS } from "@/constants/captureKinds";
import { ITEM_ACTION_OPTIONS } from "@/constants/itemActions";
import { LANGUAGE_OPTIONS } from "@/constants/languages";
import {
  WINDOW_OPEN_CATEGORY_OPTIONS,
  WINDOW_OPEN_RANGE_OPTIONS,
} from "@/constants/windowOpenSelection";
import type { PreferenceSetting, PreferenceTab } from "../types/preferences";

const CLICK_ACTION_OPTIONS = [
  { value: "disabled" },
  { value: "singleClickPaste" },
  { value: "doubleClickPaste" },
  { value: "singleClickCopy" },
  { value: "doubleClickCopy" },
];
const MIDDLE_CLICK_ACTION_OPTIONS = [
  { value: "disabled" },
  { value: "singleClickPaste" },
  { value: "singleClickPastePlain" },
  { value: "singleClickCopy" },
  { value: "singleClickCopyPlain" },
];
const PREVIEW_TEXT_MODE_OPTIONS = [{ value: "auto" }, { value: "plainText" }];
export const preferenceTabs: PreferenceTab[] = [
  {
    icon: "i-lucide:settings",
    id: "general",
    sections: [
      {
        icon: "i-lucide:power",
        id: "startup",
        settings: [
          {
            control: { type: "switch" },
            id: "control.autoStart",
            keywords: ["startup", "login", "autostart"],
            path: ["general", "autoStart"],
            value: (settings) => {
              return settings.general.autoStart;
            },
          },
          {
            control: {
              kind: "runAsAdministrator",
              type: "permission",
            },
            id: "permissions.runAsAdministrator",
            keywords: [
              "administrator",
              "admin",
              "permission",
              "windows",
              "uac",
            ],
          },
          {
            control: {
              options: [{ value: "lightweight" }, { value: "performance" }],
              type: "segmented",
            },
            id: "window.lightweightMode",
            keywords: ["system", "performance", "memory", "idle"],
            path: ["clipboard", "window", "lightweightMode"],
            value: (settings) => {
              return settings.clipboard.window.lightweightMode;
            },
          },
          {
            control: {
              max: 86400,
              min: 5,
              suffixKey: "seconds",
              type: "number",
            },
            id: "window.idleDestroySeconds",
            keywords: ["system", "idle", "destroy", "seconds"],
            path: ["clipboard", "window", "idleDestroySeconds"],
            value: (settings) => {
              return settings.clipboard.window.idleDestroySeconds;
            },
          },
        ],
      },
      {
        icon: "i-lucide:monitor",
        id: "control",
        settings: [
          {
            control: { type: "switch" },
            id: "control.trayIcon",
            keywords: ["tray", "taskbar", "system"],
            path: ["general", "trayIcon"],
            value: (settings) => {
              return settings.general.trayIcon;
            },
          },
          {
            control: { type: "switch" },
            id: "control.dockIcon",
            keywords: ["taskbar", "icon"],
            path: ["general", "dockIcon"],
            value: (settings) => {
              return settings.general.dockIcon;
            },
          },
        ],
      },
      {
        icon: "i-lucide:keyboard",
        id: "globalShortcuts",
        settings: [
          {
            control: { type: "shortcutRecorder" },
            id: "shortcuts.openClipboard",
            keywords: ["shortcut", "hotkey", "open"],
            path: ["shortcuts", "openClipboard"],
            value: (settings) => {
              return settings.shortcuts.openClipboard;
            },
          },
          {
            control: { type: "shortcutRecorder" },
            id: "shortcuts.openPreference",
            keywords: ["shortcut", "hotkey", "preference"],
            path: ["shortcuts", "openPreference"],
            value: (settings) => {
              return settings.shortcuts.openPreference;
            },
          },
          {
            control: { type: "switch" },
            id: "shortcuts.winV",
            keywords: ["win", "winv", "windows", "clipboard history", "super"],
            path: ["shortcuts", "winV"],
            value: (settings) => {
              return settings.shortcuts.winV;
            },
          },
        ],
      },
    ],
  },
  {
    icon: "i-lucide:clipboard-plus",
    id: "record",
    sections: [
      {
        icon: "i-lucide:layers",
        id: "capture",
        settings: [
          {
            control: { type: "switch" },
            id: "capture.text",
            keywords: ["text", "plain", "record"],
            path: ["clipboard", "capture", "text"],
            value: (settings) => {
              return settings.clipboard.capture.text;
            },
          },
          {
            control: { type: "switch" },
            id: "capture.html",
            keywords: ["html", "rich text", "format"],
            path: ["clipboard", "capture", "html"],
            value: (settings) => {
              return settings.clipboard.capture.html;
            },
          },
          {
            control: { type: "switch" },
            id: "capture.rtf",
            keywords: ["rtf", "rich text", "format"],
            path: ["clipboard", "capture", "rtf"],
            value: (settings) => {
              return settings.clipboard.capture.rtf;
            },
          },
          {
            control: { type: "switch" },
            id: "capture.image",
            keywords: ["image", "picture", "thumbnail"],
            path: ["clipboard", "capture", "image"],
            value: (settings) => {
              return settings.clipboard.capture.image;
            },
          },
          {
            control: { type: "switch" },
            id: "capture.files",
            keywords: ["file", "folder", "path"],
            path: ["clipboard", "capture", "files"],
            value: (settings) => {
              return settings.clipboard.capture.files;
            },
          },
        ],
      },
      {
        icon: "i-lucide:list-ordered",
        id: "limits",
        settings: [
          {
            control: { min: 0, suffixKey: "mb", type: "number" },
            id: "capture.maxTextMb",
            keywords: ["text", "size", "limit", "mb"],
            path: ["clipboard", "capture", "maxTextMb"],
            value: (settings) => {
              return settings.clipboard.capture.maxTextMb;
            },
          },
          {
            control: { min: 0, suffixKey: "mb", type: "number" },
            id: "capture.maxImageMb",
            keywords: ["image", "picture", "size", "limit", "mb"],
            path: ["clipboard", "capture", "maxImageMb"],
            value: (settings) => {
              return settings.clipboard.capture.maxImageMb;
            },
          },
          {
            control: {
              options: CAPTURE_KIND_OPTIONS,
              type: "sortableTree",
            },
            id: "capture.order",
            keywords: ["priority", "order", "format", "rich text"],
            path: ["clipboard", "capture", "order"],
            value: (settings) => {
              return settings.clipboard.capture.order;
            },
          },
        ],
      },
      {
        icon: "i-lucide:shield-check",
        id: "privacy",
        settings: [
          {
            control: { type: "switch" },
            id: "sensitive.collectSecrets",
            keywords: ["token", "key", "secret", "code"],
            path: ["clipboard", "sensitive", "collectSecrets"],
            value: (settings) => {
              return settings.clipboard.sensitive.collectSecrets;
            },
          },
          {
            control: { type: "switch" },
            id: "sensitive.redactSecrets",
            keywords: ["token", "key", "secret", "redact", "mask"],
            path: ["clipboard", "sensitive", "redactSecrets"],
            value: (settings) => {
              return settings.clipboard.sensitive.redactSecrets;
            },
          },
          {
            control: { type: "appExclusion" },
            id: "source.excludedApps",
            keywords: ["exclude", "ignore", "app", "source"],
            path: ["clipboard", "filters", "excludedAppIds"],
            value: (settings) => {
              return settings.clipboard.filters.excludedAppIds;
            },
          },
        ],
      },
    ],
  },
  {
    icon: "i-lucide:history",
    id: "organize",
    sections: [
      {
        icon: "i-lucide:clock-3",
        id: "history",
        settings: [
          {
            control: { type: "retention" },
            id: "history.retention",
            keywords: ["retention", "cleanup", "history"],
            path: ["clipboard", "history", "retention"],
            value: (settings) => {
              return settings.clipboard.history.retention;
            },
          },
          {
            control: {
              max: 100_000,
              min: 1,
              suffixKey: "items",
              type: "number",
            },
            id: "history.maxCount",
            keywords: ["max", "count", "limit"],
            path: ["clipboard", "history", "maxCount"],
            value: (settings) => {
              return settings.clipboard.history.maxCount;
            },
          },
          {
            control: { min: 0, suffixKey: "hours", type: "number" },
            id: "history.cleanupIntervalHours",
            keywords: ["cleanup", "interval", "schedule"],
            path: ["clipboard", "history", "cleanupIntervalHours"],
            value: (settings) => {
              return settings.clipboard.history.cleanupIntervalHours;
            },
          },
        ],
      },
      {
        icon: "i-lucide:folder-heart",
        id: "organizing",
        settings: [
          {
            control: { type: "switch" },
            id: "organizing.autoFavorite",
            keywords: ["note", "favorite", "auto"],
            path: ["clipboard", "content", "autoFavorite"],
            value: (settings) => {
              return settings.clipboard.content.autoFavorite;
            },
          },
          {
            control: { type: "action" },
            id: "organizing.customGroups",
            keywords: ["group", "folder", "organize"],
          },
        ],
      },
      {
        icon: "i-lucide:search",
        id: "search",
        settings: [
          {
            control: { type: "switch" },
            id: "search.defaultFocus",
            keywords: ["search", "focus", "open"],
            path: ["clipboard", "search", "defaultFocus"],
            value: (settings) => {
              return settings.clipboard.search.defaultFocus;
            },
          },
          {
            control: { type: "switch" },
            id: "search.clearOnHide",
            keywords: ["search", "clear", "hide"],
            path: ["clipboard", "search", "clearOnHide"],
            value: (settings) => {
              return settings.clipboard.search.clearOnHide;
            },
          },
        ],
      },
    ],
  },
  {
    icon: "i-lucide:copy",
    id: "reuse",
    sections: [
      {
        icon: "i-lucide:mouse",
        id: "mouse",
        settings: [
          {
            control: {
              options: CLICK_ACTION_OPTIONS,
              type: "segmented",
            },
            id: "paste.autoPaste",
            keywords: ["paste", "click", "auto"],
            path: ["clipboard", "content", "autoPaste"],
            value: (settings) => {
              return settings.clipboard.content.autoPaste;
            },
          },
          {
            control: {
              options: MIDDLE_CLICK_ACTION_OPTIONS,
              type: "segmented",
            },
            id: "paste.middleClick",
            keywords: ["paste", "middle click", "mouse"],
            path: ["clipboard", "content", "middleClick"],
            value: (settings) => {
              return settings.clipboard.content.middleClick;
            },
          },
        ],
      },
      {
        icon: "i-lucide:clipboard-paste",
        id: "format",
        settings: [
          {
            control: { type: "switch" },
            id: "copy.plainDefault",
            keywords: ["copy", "plain", "format"],
            path: ["clipboard", "content", "copyPlain"],
            value: (settings) => {
              return settings.clipboard.content.copyPlain;
            },
          },
          {
            control: { type: "switch" },
            id: "paste.plainDefault",
            keywords: ["plain", "paste", "format"],
            path: ["clipboard", "content", "pastePlain"],
            value: (settings) => {
              return settings.clipboard.content.pastePlain;
            },
          },
          {
            control: { type: "switch" },
            id: "paste.fileMode",
            keywords: ["file", "path", "paste"],
            path: ["clipboard", "content", "pasteFilesAsPath"],
            value: (settings) => {
              return settings.clipboard.content.pasteFilesAsPath;
            },
          },
        ],
      },
      {
        icon: "i-lucide:volume-2",
        id: "feedback",
        settings: [
          {
            control: { type: "switch" },
            id: "copy.updateOnReuse",
            keywords: ["copy", "paste", "reuse", "recent", "updated"],
            path: ["clipboard", "content", "updateOnReuse"],
            value: (settings) => {
              return settings.clipboard.content.updateOnReuse;
            },
          },
          {
            control: { type: "switch" },
            id: "copy.hideWindow",
            keywords: ["copy", "hide", "window"],
            path: ["clipboard", "content", "copyThenHideWindow"],
            value: (settings) => {
              return settings.clipboard.content.copyThenHideWindow;
            },
          },
          {
            control: { type: "switch" },
            id: "copy.sound",
            keywords: ["sound", "feedback", "copy"],
            path: ["clipboard", "feedback", "copySound"],
            value: (settings) => {
              return settings.clipboard.feedback.copySound;
            },
          },
        ],
      },
    ],
  },
  {
    icon: "i-lucide:zap",
    id: "actions",
    sections: [
      {
        icon: "i-lucide:mouse-pointer-click",
        id: "actions",
        settings: [
          {
            control: {
              options: ITEM_ACTION_OPTIONS,
              orderPath: ["clipboard", "content", "itemActionOrder"],
              type: "sortableCheckboxTree",
            },
            id: "actions.visible",
            keywords: ["action", "hover", "buttons"],
            path: ["clipboard", "content", "itemActions"],
            value: (settings) => {
              return {
                order: settings.clipboard.content.itemActionOrder,
                selected: settings.clipboard.content.itemActions,
              };
            },
          },
          {
            control: { type: "switch" },
            id: "actions.deleteConfirm",
            keywords: ["delete", "confirm"],
            path: ["clipboard", "content", "deleteConfirm"],
            value: (settings) => {
              return settings.clipboard.content.deleteConfirm;
            },
          },
        ],
      },
      {
        icon: "i-lucide:shield-check",
        id: "deletionProtection",
        settings: [
          {
            control: { type: "switch" },
            id: "actions.deleteFavoriteItems",
            keywords: ["delete", "favorite", "allow"],
            path: ["clipboard", "content", "deleteFavoriteItems"],
            value: (settings) => {
              return settings.clipboard.content.deleteFavoriteItems;
            },
          },
          {
            control: { type: "switch" },
            id: "actions.deleteFavoriteConfirm",
            keywords: ["delete", "favorite", "confirm"],
            path: ["clipboard", "content", "deleteFavoriteConfirm"],
            value: (settings) => {
              return settings.clipboard.content.deleteFavoriteConfirm;
            },
          },
          {
            control: { type: "switch" },
            id: "actions.deleteFavoriteItemsOnlyInFavoriteGroup",
            keywords: ["delete", "favorite", "group"],
            path: [
              "clipboard",
              "content",
              "deleteFavoriteItemsOnlyInFavoriteGroup",
            ],
            value: (settings) => {
              return settings.clipboard.content
                .deleteFavoriteItemsOnlyInFavoriteGroup;
            },
          },
          {
            control: { type: "switch" },
            id: "actions.deletePinnedItems",
            keywords: ["delete", "pinned", "pin", "allow"],
            path: ["clipboard", "content", "deletePinnedItems"],
            value: (settings) => {
              return settings.clipboard.content.deletePinnedItems;
            },
          },
          {
            control: { type: "switch" },
            id: "actions.deletePinnedConfirm",
            keywords: ["delete", "pinned", "pin", "confirm"],
            path: ["clipboard", "content", "deletePinnedConfirm"],
            value: (settings) => {
              return settings.clipboard.content.deletePinnedConfirm;
            },
          },
        ],
      },
    ],
  },
  {
    icon: "i-lucide:palette",
    id: "workflow",
    sections: [
      {
        icon: "i-lucide:sun",
        id: "appearance",
        settings: [
          {
            control: {
              options: [
                { value: "auto" },
                { value: "light" },
                { value: "dark" },
              ],
              type: "segmented",
            },
            id: "appearance.theme",
            keywords: ["theme", "dark", "light"],
            path: ["appearance", "theme"],
            value: (settings) => {
              return settings.appearance.theme;
            },
          },
          {
            control: {
              options: [{ value: "bundled" }, { value: "system" }],
              type: "segmented",
            },
            id: "appearance.uiFont",
            keywords: ["font", "MiSans", "system", "memory", "内存"],
            path: ["appearance", "uiFont"],
            value: (settings) => {
              return settings.appearance.uiFont;
            },
          },
          {
            control: {
              options: LANGUAGE_OPTIONS,
              type: "segmented",
            },
            id: "appearance.language",
            keywords: ["language", "locale", "english"],
            path: ["appearance", "language"],
            value: (settings) => {
              return settings.appearance.language;
            },
          },
        ],
      },
      {
        icon: "i-lucide:eye",
        id: "preview",
        settings: [
          {
            control: {
              options: PREVIEW_TEXT_MODE_OPTIONS,
              type: "segmented",
            },
            id: "preview.textMode",
            keywords: [
              "preview",
              "text",
              "automatic",
              "plain",
              "markdown",
              "md",
              "code",
              "html",
              "rtf",
            ],
            path: ["clipboard", "preview", "textMode"],
            value: (settings) => {
              return settings.clipboard.preview.textMode;
            },
          },
          {
            control: { type: "switch" },
            id: "preview.hover",
            keywords: ["preview", "hover"],
            path: ["clipboard", "preview", "hoverEnabled"],
            value: (settings) => {
              return settings.clipboard.preview.hoverEnabled;
            },
          },
          {
            control: {
              options: [
                { value: "ms300" },
                { value: "ms500" },
                { value: "ms1000" },
              ],
              type: "segmented",
            },
            disabledWhen: (settings) => {
              return !settings.clipboard.preview.hoverEnabled;
            },
            id: "preview.delay",
            keywords: ["preview", "delay", "hover"],
            parentId: "preview.hover",
            path: ["clipboard", "preview", "hoverDelayMs"],
            value: (settings) => {
              return settings.clipboard.preview.hoverDelayMs;
            },
          },
          {
            control: { type: "switch" },
            id: "preview.space",
            keywords: ["space", "preview", "keyboard"],
            path: ["clipboard", "preview", "spaceEnabled"],
            value: (settings) => {
              return settings.clipboard.preview.spaceEnabled;
            },
          },
        ],
      },
      {
        icon: "i-lucide:layout-list",
        id: "cards",
        settings: [
          {
            control: { max: 5, min: 1, suffixKey: "lines", type: "number" },
            id: "appearance.textMaxLines",
            keywords: ["density", "text", "line", "compact"],
            path: ["clipboard", "display", "textMaxLines"],
            value: (settings) => {
              return settings.clipboard.display.textMaxLines;
            },
          },
          {
            control: { max: 100, min: 20, suffixKey: "px", type: "number" },
            id: "appearance.imageMaxHeight",
            keywords: ["density", "image", "height", "thumbnail"],
            path: ["clipboard", "display", "imageMaxHeight"],
            value: (settings) => {
              return settings.clipboard.display.imageMaxHeight;
            },
          },
          {
            control: { max: 5, min: 1, suffixKey: "files", type: "number" },
            id: "appearance.fileMaxCount",
            keywords: ["density", "file", "count", "array"],
            path: ["clipboard", "display", "fileMaxCount"],
            value: (settings) => {
              return settings.clipboard.display.fileMaxCount;
            },
          },
          {
            control: { type: "switch" },
            id: "appearance.showOriginalPreview",
            keywords: ["note", "hover", "original", "preview"],
            path: ["clipboard", "content", "showOriginalPreview"],
            value: (settings) => {
              return settings.clipboard.content.showOriginalPreview;
            },
          },
        ],
      },
      {
        icon: "i-lucide:panels-top-left",
        id: "window",
        settings: [
          {
            control: {
              options: [
                { value: "followCursor" },
                { value: "center" },
                { value: "remember" },
              ],
              type: "segmented",
            },
            id: "window.position",
            keywords: ["window", "position", "cursor"],
            path: ["clipboard", "window", "position"],
            value: (settings) => {
              return settings.clipboard.window.position;
            },
          },
          {
            control: { type: "switch" },
            id: "window.scrollToTopOnOpen",
            keywords: ["window", "scroll", "top", "open"],
            path: ["clipboard", "window", "scrollToTopOnOpen"],
            value: (settings) => {
              return settings.clipboard.window.scrollToTopOnOpen;
            },
          },
          {
            control: { options: WINDOW_OPEN_RANGE_OPTIONS, type: "select" },
            id: "window.selectRangeOnOpen",
            keywords: ["window", "range", "all", "favorite", "open"],
            path: ["clipboard", "window", "selectRangeOnOpen"],
            value: (settings) => {
              return settings.clipboard.window.selectRangeOnOpen;
            },
          },
          {
            control: { options: WINDOW_OPEN_CATEGORY_OPTIONS, type: "select" },
            id: "window.selectCategoryOnOpen",
            keywords: ["window", "category", "kind", "all", "open"],
            path: ["clipboard", "window", "selectCategoryOnOpen"],
            value: (settings) => {
              return settings.clipboard.window.selectCategoryOnOpen;
            },
          },
          {
            control: { type: "clipboardGroupSelect" },
            id: "window.selectGroupOnOpen",
            keywords: ["window", "group", "folder", "all", "open"],
            path: ["clipboard", "window", "selectGroupOnOpen"],
            value: (settings) => {
              return settings.clipboard.window.selectGroupOnOpen;
            },
          },
        ],
      },
    ],
  },
  {
    icon: "i-lucide:database",
    id: "data",
    sections: [
      {
        icon: "i-lucide:hard-drive",
        id: "localData",
        settings: [
          {
            control: { type: "action" },
            id: "localData.dataDirectory",
            keywords: ["database", "sqlite", "local", "cache", "image", "icon"],
          },
          {
            control: { type: "action" },
            id: "localData.logDirectory",
            keywords: ["log", "diagnostic"],
          },
          {
            control: { type: "action" },
            id: "localData.cleanCache",
            keywords: ["cache", "clean", "storage"],
          },
        ],
      },
      {
        icon: "i-lucide:archive",
        id: "backup",
        settings: [
          {
            control: { type: "action" },
            id: "backup.exportHistory",
            keywords: ["export", "backup", "history"],
          },
          {
            control: { type: "action" },
            id: "backup.importHistory",
            keywords: ["import", "backup", "history"],
          },
        ],
      },
      {
        icon: "i-lucide:wrench",
        id: "maintenance",
        settings: [
          {
            control: { type: "action" },
            id: "diagnostics.windowLifecycle",
            keywords: ["window", "lifecycle", "debug", "phase"],
          },
          {
            control: { danger: true, type: "action" },
            id: "diagnostics.resetPreferences",
            keywords: ["reset", "preferences"],
          },
        ],
      },
    ],
  },
  {
    icon: "i-lucide:info",
    id: "about",
    sections: [
      {
        icon: "i-lucide:compass",
        id: "onboarding",
        settings: [
          {
            control: { type: "action" },
            id: "control.reopenOnboarding",
            keywords: ["onboarding", "guide", "welcome", "help"],
          },
        ],
      },
      {
        icon: "i-lucide:info",
        id: "about",
        settings: [
          {
            control: { type: "action" },
            id: "about.github",
            keywords: ["github", "source", "repository"],
          },
        ],
      },
    ],
  },
];

/**
 * 按稳定 setting id 查找偏好设置项，供其它窗口复用偏好 schema。
 */
export function findPreferenceSetting(
  settingId: string,
): PreferenceSetting | null {
  for (const tab of preferenceTabs) {
    for (const section of tab.sections) {
      const setting = section.settings.find((item) => {
        return item.id === settingId;
      });

      if (setting) return setting;
    }
  }

  return null;
}

/**
 * 按稳定 section id 取偏好设置项；平台条件已由 schema 自身处理。
 */
export function findPreferenceSectionSettings(
  sectionId: string,
): PreferenceSetting[] {
  for (const tab of preferenceTabs) {
    const section = tab.sections.find((item) => {
      return item.id === sectionId;
    });

    if (section) return section.settings;
  }

  return [];
}

/**
 * 必需设置缺失属于 schema 维护错误，调用方无需静默降级。
 */
export function requirePreferenceSetting(settingId: string): PreferenceSetting {
  const setting = findPreferenceSetting(settingId);
  if (!setting) {
    throw new Error(`Preference setting not found: ${settingId}`);
  }

  return setting;
}

export const allPreferenceSettings = preferenceTabs.flatMap((tab) => {
  return tab.sections.flatMap((section) => {
    return section.settings.map((setting) => {
      return { section, setting, tab };
    });
  });
});
