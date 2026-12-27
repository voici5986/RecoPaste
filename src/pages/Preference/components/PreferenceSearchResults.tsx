import { Empty } from "antd";
import { type FC, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import ScrollArea from "@/components/ScrollArea";
import { cn } from "@/utils/cn";
import type { allPreferenceSettings } from "../config/preferenceSchema";
import {
  translatePreferenceSection,
  translatePreferenceSetting,
  translatePreferenceTab,
} from "../utils/preferenceI18n";

type SearchResult = (typeof allPreferenceSettings)[number];

interface PreferenceSearchResultsProps {
  selectedIndex: number;
  query: string;
  results: SearchResult[];
  onPick: (result: SearchResult) => void;
}

/**
 * 全局设置搜索结果：直接跳转到设置所在位置。
 */
const PreferenceSearchResults: FC<PreferenceSearchResultsProps> = (props) => {
  const { query, results, selectedIndex, onPick } = props;
  const { t } = useTranslation("preferences");
  const selectedRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (query && results[selectedIndex])
      selectedRef.current?.scrollIntoView({ block: "nearest" });
  }, [query, selectedIndex, results]);
  if (!query) return null;
  const renderPanelContent = () => {
    if (results.length === 0) {
      return (
        <div className="w-64 overflow-hidden p-4">
          <Empty
            description={t("search.empty")}
            image={Empty.PRESENTED_IMAGE_SIMPLE}
          />
        </div>
      );
    }

    return (
      <ScrollArea className="max-h-88 w-max max-w-128 min-w-64 overflow-x-hidden overscroll-contain">
        {results.map((result, index) => {
          const handleClick = () => {
            onPick(result);
          };

          return (
            <button
              aria-current={index === selectedIndex}
              className={cn(
                "border-ant-split text-ant-text hover:bg-ant-fill-tertiary focus-visible:bg-ant-fill-tertiary flex w-full min-w-0 cursor-pointer items-center gap-3 border-0 border-b bg-transparent px-3.5 py-3 text-left transition-colors last:border-b-0 motion-reduce:transition-none",
                { "bg-ant-primary-bg": index === selectedIndex },
              )}
              key={result.setting.id}
              onClick={handleClick}
              ref={index === selectedIndex ? selectedRef : void 0}
              type="button"
            >
              <div className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">
                  {translatePreferenceSetting(t, result.setting, "title")}
                </span>
                <small className="text-ant-secondary mt-0.5 block truncate text-xs leading-snug">
                  {translatePreferenceSetting(t, result.setting, "description")}
                </small>
              </div>
              <div className="text-ant-tertiary max-w-56 truncate text-xs">
                {translatePreferenceTab(t, result.tab)} /{" "}
                {translatePreferenceSection(t, result.section, "title")}
              </div>
            </button>
          );
        })}
      </ScrollArea>
    );
  };

  return (
    <div className="rounded-2 border-ant-border-secondary bg-ant-elevated absolute top-full right-0 z-10 mt-2 overflow-hidden border shadow-sm">
      {renderPanelContent()}
    </div>
  );
};

export default PreferenceSearchResults;
