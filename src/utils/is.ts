import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { WINDOW_LABEL } from "@/constants/windows";

/**
 * 当前是否为 Vite dev 构建（开发模式）。生产构建为 false。
 */
export const isDev = import.meta.env.DEV;

/**
 * 当前是否为剪贴板窗口（focusable=false，需要低级键盘钩子）。
 */
export const isWinClipboardWindow = () => {
  return getCurrentWebviewWindow().label === WINDOW_LABEL.CLIPBOARD;
};

/**
 * 判断路径/文件名是否为常见图片类型（按扩展名匹配，大小写不敏感）。
 */
export const isImage = (value: string) => {
  const regex = /\.(jpe?g|png|webp|avif|gif|svg|bmp|ico|tiff?|heic|apng)$/i;

  return regex.test(value);
};
