import type { FC } from "react";
import type { TopItemListProps } from "react-virtuoso";
import { cn } from "@/utils/cn";

export interface ClipboardListPlaceholderProps {
  index: number;
}

export const ClipboardListPlaceholder: FC<ClipboardListPlaceholderProps> = (
  props,
) => {
  const { index } = props;

  return (
    <div
      aria-hidden="true"
      className={cn("px-3", { "pt-3": index !== 0 })}
      data-clipboard-placeholder
    >
      <div className="rounded-2 border-ant-border-secondary bg-ant-fill-quaternary min-h-24 border p-2">
        <div className="text-ant-secondary flex items-center gap-1 text-xs">
          <span className="rounded-1 bg-ant-fill-secondary size-4" />
          <span className="rounded-1 bg-ant-fill-secondary h-3 w-16" />
        </div>
        <div className="mt-3 flex flex-col gap-2">
          <span className="rounded-1 bg-ant-fill-secondary h-3 w-9/12" />
          <span className="rounded-1 bg-ant-fill-secondary h-3 w-6/12" />
        </div>
      </div>
    </div>
  );
};

/**
 * Virtuoso 的置顶项会 sticky 覆盖滚动内容；这里补实底色避免下方条目透出。
 */
export const ClipboardTopItemList: FC<TopItemListProps> = (props) => {
  const { children, style } = props;

  return (
    <div className="bg-ant-container relative z-10" style={style}>
      {children}
    </div>
  );
};
