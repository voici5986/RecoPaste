import { useEventListener } from "ahooks";
import { Button, Input, type InputRef } from "antd";
import {
  type ChangeEvent,
  type FC,
  type KeyboardEvent,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { requirePreferenceSetting } from "../config/preferenceSchema";
import type {
  PreferenceSettingChangeHandler,
  PreferenceTab,
} from "../types/preferences";
import { translatePreferenceTab } from "../utils/preferenceI18n";
import type { PreferenceSearchResult } from "../utils/preferenceSearch";
import PreferenceSearchResults from "./PreferenceSearchResults";

interface PreferenceHeaderProps {
  activeTab: PreferenceTab;
  searchQuery: string;
  searchResults: PreferenceSearchResult[];
  onChange: PreferenceSettingChangeHandler;
  onPickSearchResult: (result: PreferenceSearchResult) => void;
  onSearchChange: (query: string) => void;
}

const themeSetting = requirePreferenceSetting("appearance.theme");

/**
 * 弹窗关闭后可能只隐藏外层容器，仍留在 DOM 中的对话框不应拦截搜索。
 */
function hasVisibleDialog() {
  for (const dialog of document.querySelectorAll('[role="dialog"]')) {
    if (dialog.closest('[aria-hidden="true"]')) continue;
    if (
      dialog.getClientRects().length > 0 &&
      getComputedStyle(dialog).visibility === "visible"
    ) {
      return true;
    }
  }

  return false;
}

/**
 * 固定标题与全局搜索。输入法选词和快捷键录制优先于搜索快捷键。
 */
const PreferenceHeader: FC<PreferenceHeaderProps> = (props) => {
  const {
    activeTab,
    searchQuery,
    searchResults,
    onChange,
    onPickSearchResult,
    onSearchChange,
  } = props;
  const { t } = useTranslation("preferences");
  const input = useRef<InputRef>(null);
  const search = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(0);
  const selectedIndex = index < searchResults.length ? index : 0;

  useEventListener("keydown", (event) => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      !event.ctrlKey ||
      event.key.toLowerCase() !== "k" ||
      event.altKey ||
      event.shiftKey
    )
      return;
    if (
      hasVisibleDialog() ||
      (event.target instanceof HTMLInputElement &&
        event.target !== input.current?.input)
    )
      return;
    event.preventDefault();
    input.current?.focus();
    input.current?.select();
  });
  useEventListener("pointerdown", (event) => {
    if (
      searchQuery &&
      event.target instanceof Node &&
      !search.current?.contains(event.target)
    )
      onSearchChange("");
  });
  const handleInput = (event: ChangeEvent<HTMLInputElement>) => {
    setIndex(0);
    onSearchChange(event.target.value);
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      onSearchChange("");
      return;
    }
    const count = searchResults.length;
    if (!count) return;
    if (event.key === "Enter") {
      onPickSearchResult(searchResults[selectedIndex]);
      input.current?.blur();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setIndex(
        (selectedIndex + (event.key === "ArrowDown" ? 1 : -1) + count) % count,
      );
    }
  };
  const toggleTheme = () => {
    const dark = document.documentElement.classList.contains("dark");
    void onChange(themeSetting, dark ? "light" : "dark");
  };

  return (
    <header
      className="border-ant-border-secondary bg-ant-container relative z-3 shrink-0 border-b"
      data-tauri-drag-region
    >
      <div
        className="mx-auto flex h-16 max-w-260 items-center gap-3 px-6"
        data-tauri-drag-region
      >
        <h1
          className="m-0 mr-auto truncate text-lg font-semibold"
          data-tauri-drag-region
        >
          {translatePreferenceTab(t, activeTab)}
        </h1>
        <div className="relative w-64" ref={search}>
          <Input
            allowClear
            autoCapitalize="off"
            autoCorrect="off"
            onChange={handleInput}
            onKeyDown={handleKeyDown}
            placeholder={t("search.placeholder")}
            prefix={
              <i
                aria-hidden="true"
                className="i-lucide:search text-ant-secondary text-base"
              />
            }
            ref={input}
            spellCheck={false}
            suffix={<kbd className="text-ant-secondary text-xs">Ctrl K</kbd>}
            value={searchQuery}
          />
          <PreferenceSearchResults
            onPick={onPickSearchResult}
            query={searchQuery.trim()}
            results={searchResults}
            selectedIndex={selectedIndex}
          />
        </div>
        <Button
          aria-label={t("toggleTheme")}
          icon={
            <i
              aria-hidden="true"
              className="i-lucide:moon dark:i-lucide:sun text-ant-secondary text-lg"
            />
          }
          onClick={toggleTheme}
          title={t("toggleTheme")}
          type="text"
        />
      </div>
    </header>
  );
};
export default PreferenceHeader;
