import type { FC, ReactNode } from "react";
import { cn } from "@/utils/cn";

interface PreferenceCountTagProps {
  children: ReactNode;
  className?: string;
}

/**
 * 偏好页统一数量标签：用于设置数量、应用数量等轻量状态胶囊。
 */
const PreferenceCountTag: FC<PreferenceCountTagProps> = (props) => {
  const { children, className } = props;

  return (
    <span
      className={cn(
        "border-ant-border-secondary bg-ant-fill-quaternary text-ant-secondary inline-flex shrink-0 items-center rounded-full border px-2 py-1 text-xs leading-none",
        className,
      )}
    >
      {children}
    </span>
  );
};

export default PreferenceCountTag;
