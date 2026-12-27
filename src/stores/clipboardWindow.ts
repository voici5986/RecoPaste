import { proxy } from "valtio";

/**
 * 剪贴板窗口的前端共享镜像。Pin 的 Rust 状态由唯一的 Header 操作更新。
 */
export const clipboardWindowState = proxy({
  pinned: false,
  savedClipsOpen: false,
});
