import { useSnapshot } from "valtio";

import { windowLifecycleState } from "@/stores/windowLifecycle";

/**
 * 读取当前 WebView 的生命周期镜像（阶段 / 可见性 / 代次）。
 * 页面可据此暂停隐藏/休眠期工作，恢复 visible 后补拉数据。
 */
export const useWindowLifecycle = () => {
  return useSnapshot(windowLifecycleState);
};
