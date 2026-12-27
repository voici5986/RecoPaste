import { act, type FC } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import PreferenceHeader from "@/pages/Preference/components/PreferenceHeader";
import PreferenceSection from "@/pages/Preference/components/PreferenceSection";
import { preferenceTabs } from "@/pages/Preference/config/preferenceSchema";
import { usePreferenceNavigation } from "@/pages/Preference/hooks/usePreferenceNavigation";
import type { PreferenceSearchTranslator } from "@/pages/Preference/utils/preferenceSearch";
import type { Settings } from "@/types/settings";

vi.mock("react-i18next", () => {
  return {
    useTranslation: () => {
      return { t: translate };
    },
  };
});
vi.mock(
  "@/pages/Preference/components/settingControls/PreferenceSettingControl",
  () => {
    return {
      default: (props: { disabled: boolean }) => {
        return <button disabled={props.disabled} type="button" />;
      },
    };
  },
);

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const translate = ((key: string) => {
  return key;
}) as PreferenceSearchTranslator;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/**
 * 在 jsdom 中为已显示的弹窗补上浏览器的布局矩形。
 */
function mountDialog() {
  const wrap = document.createElement("div");
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  wrap.append(dialog);
  container.append(wrap);
  vi.spyOn(dialog, "getClientRects").mockImplementation(() => {
    return (wrap.style.display === "none"
      ? []
      : [new DOMRect(0, 0, 300, 200)]) as unknown as DOMRectList;
  });
  return wrap;
}

function pressSearchShortcut() {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ctrlKey: true,
    key: "k",
  });
  document.body.dispatchEvent(event);
  return event.defaultPrevented;
}

test("Ctrl+K 忽略关闭后保留的弹窗，但不能越过另一个打开的弹窗", async () => {
  await act(async () => {
    root.render(
      <PreferenceHeader
        activeTab={preferenceTabs[0]}
        onChange={vi.fn()}
        onPickSearchResult={vi.fn()}
        onSearchChange={vi.fn()}
        searchQuery=""
        searchResults={[]}
      />,
    );
  });
  const input = container.querySelector("input");
  const parent = mountDialog();
  const child = mountDialog();
  expect(pressSearchShortcut()).toBe(false);
  child.style.display = "none";
  expect(pressSearchShortcut()).toBe(false);
  parent.style.display = "none";

  const another = mountDialog();
  expect(pressSearchShortcut()).toBe(false);
  expect(document.activeElement).not.toBe(input);

  another.style.display = "none";
  await act(async () => {
    expect(pressSearchShortcut()).toBe(true);
  });
  expect(document.activeElement).toBe(input);
});

let navigation: ReturnType<typeof usePreferenceNavigation>;
const PreviewSection: FC<{ hover: boolean; reduceMotion: boolean }> = (
  props,
) => {
  const { hover, reduceMotion } = props;
  const settings = {
    clipboard: { preview: { hoverEnabled: hover } },
  } as Settings;
  navigation = usePreferenceNavigation(translate, reduceMotion, settings);
  const section = navigation.activeTab.sections.find((item) => {
    return item.id === "preview";
  });
  if (!section) return null;

  return (
    <PreferenceSection
      highlightedSettingId={navigation.highlightTarget?.settingId ?? null}
      highlightToken={navigation.highlightTarget?.token ?? 0}
      onChange={vi.fn()}
      revealedSettingId={navigation.revealedSettingId}
      section={section}
      settings={settings}
      shouldReduceMotion={reduceMotion}
      storageLocation={null}
    />
  );
};

test.each([
  { delay: 2200, expired: true, reduceMotion: false },
  { delay: 1200, expired: true, reduceMotion: true },
  { delay: 100, expired: false, reduceMotion: false },
])(
  "搜索展开的悬停延迟在 $delay ms 后仍可见且禁用，重新开关父项后恢复折叠",
  async ({ delay, expired, reduceMotion }) => {
    vi.useFakeTimers();
    const render = async (hover: boolean) => {
      await act(async () => {
        root.render(
          <PreviewSection hover={hover} reduceMotion={reduceMotion} />,
        );
      });
    };
    await render(false);
    await act(async () => {
      navigation.handleTabSelect("workflow");
      navigation.handleSearchChange("preview.delay");
    });
    const row = container.querySelector(
      '[data-preference-setting-id="preview.delay"]',
    );
    expect(row?.classList.contains("pointer-events-none")).toBe(true);
    await act(async () => {
      navigation.handlePickSearchResult(navigation.searchResults[0]);
    });
    expect(navigation.highlightTarget?.settingId).toBe("preview.delay");
    expect(row?.classList.contains("pointer-events-none")).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(delay);
    });
    expect(navigation.highlightTarget === null).toBe(expired);
    expect(row?.classList.contains("pointer-events-none")).toBe(false);
    expect(row?.querySelector("button")?.disabled).toBe(true);

    await render(true);
    expect(row?.querySelector("button")?.disabled).toBe(false);
    await render(false);
    expect(row?.classList.contains("pointer-events-none")).toBe(true);
  },
);

test("跳转到同页其它设置或切换页签时结束子项的临时展开", async () => {
  vi.useFakeTimers();
  await act(async () => {
    root.render(<PreviewSection hover={false} reduceMotion />);
  });
  await act(async () => {
    navigation.highlightSetting("preview.delay");
  });
  const row = container.querySelector(
    '[data-preference-setting-id="preview.delay"]',
  );
  expect(row?.classList.contains("pointer-events-none")).toBe(false);

  await act(async () => {
    navigation.highlightSetting("preview.space");
  });
  expect(row?.classList.contains("pointer-events-none")).toBe(true);
  await act(async () => {
    navigation.highlightSetting("preview.delay");
  });
  expect(row?.classList.contains("pointer-events-none")).toBe(false);
  await act(async () => {
    navigation.handleTabSelect("general");
  });
  expect(navigation.revealedSettingId).toBeNull();
});
