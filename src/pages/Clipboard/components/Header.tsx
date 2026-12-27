import { useMount } from "ahooks";
import type { MenuProps } from "antd";
import type { ChangeEvent, FC } from "react";
import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSnapshot } from "valtio";
import {
  clearClipboardItems,
  getClipboardWindowPinned,
  setClipboardWindowPinned,
  showWindow,
  takePendingQuickPaste,
} from "@/commands";
import CustomIconButton from "@/components/CustomIconButton";
import Dropdown, {
  type AppDropdownProps,
  type DropdownMenuItems,
} from "@/components/Dropdown";
import KeyHint from "@/components/KeyHint";
import Tooltip from "@/components/Tooltip";
import { TAURI_EVENT } from "@/constants/events";
import { WINDOW_LABEL } from "@/constants/windows";
import { useTauriListen } from "@/hooks/useTauriListen";
import { useWindowLifecycle } from "@/hooks/useWindowLifecycle";
import { clipboardViewState } from "@/stores/clipboardView";
import { clipboardWindowState } from "@/stores/clipboardWindow";
import { settingsState } from "@/stores/settings";
import { formatShortcutDisplay } from "@/utils/shortcut";
import SearchInput from "./SearchInput";

type HeaderMoreMenuKey = "clear" | "preference";

const MORE_ACTION_TRIGGER: AppDropdownProps["trigger"] = ["click"];
const PREFERENCE_SHORTCUT = formatShortcutDisplay("Ctrl+,", " ");

/**
 * 剪贴板窗口顶部条：logo、搜索框（Ctrl+F 聚焦）、固定窗口与更多操作入口。
 */
const Header: FC = () => {
  const { t } = useTranslation("clipboard");
  const lifecycle = useWindowLifecycle();
  const clipboardWindow = useSnapshot(clipboardWindowState);
  const settings = useSnapshot(settingsState);
  const [searchBlurToken, setSearchBlurToken] = useState(0);
  const [searchClearToken, setSearchClearToken] = useState(0);
  const [searchFocusToken, setSearchFocusToken] = useState(0);
  const [quickPasteToken, setQuickPasteToken] = useState(0);
  const previousWindowVisibleRef = useRef(false);
  const quickPasteRequestRef = useRef(0);

  /**
   * 统一处理偏好设置入口（按钮点击/快捷键）。
   */
  const handleOpenPreference = () => {
    return showWindow(WINDOW_LABEL.PREFERENCE);
  };

  /**
   * 清空剪贴板历史；确认、toast 与后端调用统一收口在命令包装内。
   */
  const handleClearClipboardItems = async () => {
    await clearClipboardItems();
  };

  /**
   * 更多操作菜单分发：危险操作走确认弹窗，偏好设置打开独立窗口。
   */
  const handleMoreMenuClick: MenuProps["onClick"] = async (info) => {
    const key = info.key as HeaderMoreMenuKey;

    if (key === "clear") {
      await handleClearClipboardItems();

      return;
    }

    await handleOpenPreference();
  };

  /**
   * Rust 更新成功后同步共享 Pin 镜像，组件重新挂载时继续复用当前窗口状态。
   */
  const handleTogglePinned = async () => {
    const next = !clipboardWindow.pinned;

    await setClipboardWindowPinned(next);
    clipboardWindowState.pinned = next;
  };

  useMount(async () => {
    try {
      clipboardWindowState.pinned = await getClipboardWindowPinned();
    } catch {
      // 命令包装层已统一记录读取失败；保留当前镜像，后续点击仍以该值切换。
    }
  });

  /**
   * 同步更新列表查询状态，快速粘贴时 Enter 可以等待与当前输入匹配的搜索结果。
   * 搜索框保持非受控，避免 IME composition 期回灌导致重复字符。
   */
  const handleKeywordChange = (event: ChangeEvent<HTMLInputElement>) => {
    clipboardViewState.keyword = event.target.value.trim();
  };

  /**
   * 递增 token 触发搜索框清空，同时同步查询状态回到完整列表。
   */
  const clearSearch = () => {
    clipboardViewState.keyword = "";

    setSearchClearToken((current) => {
      return current + 1;
    });
  };

  /**
   * 递增 token 让搜索框失焦，避免窗口重新打开时保留上一次 activeElement。
   */
  const blurSearch = () => {
    quickPasteRequestRef.current += 1;
    setSearchBlurToken((current) => {
      return current + 1;
    });
  };

  /**
   * 递增 token，让搜索框在显示后的首次绘制前尝试聚焦。
   */
  const focusSearch = () => {
    setSearchFocusToken((current) => {
      return current + 1;
    });
  };

  const openSavedClips = () => {
    clipboardWindowState.savedClipsOpen = true;
    blurSearch();
  };

  const focusQuickPaste = () => {
    quickPasteRequestRef.current += 1;
    clipboardWindowState.savedClipsOpen = false;
    setQuickPasteToken((current) => {
      return current + 1;
    });
  };

  /**
   * 首次监听完成后补领重建期间的快捷键。隐藏、打开收藏或收到新快捷键都会作废旧回执。
   */
  const consumePendingQuickPaste = async (focusIfPending: boolean) => {
    const requestId = quickPasteRequestRef.current;
    try {
      const pending = await takePendingQuickPaste();
      if (
        pending &&
        focusIfPending &&
        requestId === quickPasteRequestRef.current
      ) {
        focusQuickPaste();
      }
    } catch {
      // 命令层已提示读取失败，已收到的快捷键事件仍然生效。
    }
  };

  const handleQuickPasteOpened = () => {
    focusQuickPaste();
    void consumePendingQuickPaste(false);
  };

  const handleQuickPasteListenerSettled = (event: string) => {
    if (event === TAURI_EVENT.QUICK_PASTE_OPEN) {
      void consumePendingQuickPaste(true);
    }
  };

  useTauriListen(
    TAURI_EVENT.QUICK_PASTE_OPEN,
    handleQuickPasteOpened,
    handleQuickPasteListenerSettled,
  );

  /**
   * 在隐藏时完成失焦和清空，避免显示事件晚于快速粘贴时重建或移走已聚焦的输入框。
   */
  const handleWindowVisibility = (visible: boolean) => {
    if (!visible) {
      clipboardWindowState.savedClipsOpen = false;
      blurSearch();

      if (settings.clipboard.search.clearOnHide) {
        clearSearch();
      }

      return;
    }

    if (settings.clipboard.search.defaultFocus) focusSearch();
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: 仅在生命周期可见性变化时执行搜索框打开/隐藏偏好
  useLayoutEffect(() => {
    if (previousWindowVisibleRef.current === lifecycle.visible) return;

    previousWindowVisibleRef.current = lifecycle.visible;
    handleWindowVisibility(lifecycle.visible);
  }, [lifecycle.visible]);

  const moreMenuItems: DropdownMenuItems = [
    {
      extra: PREFERENCE_SHORTCUT,
      icon: "i-lucide:settings",
      key: "preference",
      label: t("header.openPreference"),
    },
    {
      danger: true,
      icon: "i-lucide:trash-2",
      key: "clear",
      label: t("header.clearRecords"),
    },
  ];

  return (
    <div
      className="flex items-center justify-between p-3 pb-2"
      data-tauri-drag-region
    >
      <img alt={t("header.logoAlt")} className="size-5" src="/logo.png" />

      <div className="flex items-center gap-1">
        <SearchInput
          allowClear
          blurToken={searchBlurToken}
          className="w-40"
          clearToken={searchClearToken}
          focusToken={searchFocusToken}
          onChange={handleKeywordChange}
          placeholder={t("header.searchPlaceholder")}
          quickPasteToken={quickPasteToken}
          size="small"
        />

        <Tooltip title={t("savedClips.open")}>
          <CustomIconButton
            aria-label={t("savedClips.open")}
            icon={<i aria-hidden="true" className="i-lucide:bookmark size-4" />}
            onClick={openSavedClips}
            size="small"
            type="text"
          />
        </Tooltip>

        <Tooltip
          title={t(clipboardWindow.pinned ? "header.unpin" : "header.pin")}
        >
          <CustomIconButton
            icon={
              <KeyHint
                hintKey="P"
                iconName="i-lets-icons:pin"
                onKeyPress={handleTogglePinned}
              />
            }
            onClick={handleTogglePinned}
            size="small"
            type={clipboardWindow.pinned ? "primary" : "text"}
          />
        </Tooltip>

        <Dropdown
          menu={{ items: moreMenuItems, onClick: handleMoreMenuClick }}
          tooltip={t("header.moreActions")}
          trigger={MORE_ACTION_TRIGGER}
        >
          <CustomIconButton
            icon={
              <KeyHint
                hintKey=","
                iconName="i-lets-icons:meatballs-menu"
                onKeyPress={handleOpenPreference}
              />
            }
            size="small"
            type="text"
          />
        </Dropdown>
      </div>
    </div>
  );
};

export default Header;
