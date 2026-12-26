import { motion } from "motion/react";
import type { FC, ReactNode } from "react";
import { PREVIEW_CONTENT_TRANSITION } from "../constants";

interface PreviewContentTransitionProps {
  children: ReactNode;
  contentKey: string;
}

/**
 * 只让新内容淡入。切换时立即卸载旧正文和按钮，避免敏感文本或旧操作留在动画里。
 */
const PreviewContentTransition: FC<PreviewContentTransitionProps> = (props) => {
  const { children, contentKey } = props;

  return (
    <motion.div
      animate={{ opacity: 1, y: 0 }}
      className="flex min-h-0 flex-1 flex-col"
      initial={{ opacity: 0, y: 1 }}
      key={contentKey}
      transition={PREVIEW_CONTENT_TRANSITION}
    >
      {children}
    </motion.div>
  );
};

export default PreviewContentTransition;
