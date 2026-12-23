import { Input, type InputProps, type InputRef } from "antd";
import type { ChangeEvent, CompositionEvent, FC } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import KeyHint from "@/components/KeyHint";
import { prepareClipboardWindowEditableFocus } from "@/hooks/useClipboardWindowEditableFocus";
import { clipboardWindowState } from "@/stores/clipboardWindow";

interface SearchInputProps extends Omit<InputProps, "prefix"> {
  blurToken?: number;
  clearToken?: number;
  focusToken?: number;
  quickPasteToken?: number;
}

/**
 * 带快捷键提示的搜索输入框，支持 Ctrl+F 聚焦。
 * IME 拼音/日文组合输入期间抑制 onChange，待 compositionend 再补发一次，
 * 避免上层防抖/受控逻辑被中间态拼字串污染。
 */
const SearchInput: FC<SearchInputProps> = (props) => {
  const {
    blurToken = 0,
    clearToken = 0,
    focusToken = 0,
    quickPasteToken = 0,
    onChange,
    onCompositionStart,
    onCompositionEnd,
    ...rest
  } = props;

  const inputRef = useRef<InputRef>(null);
  const composingRef = useRef(false);
  const focusRequestRef = useRef(0);
  const quickPastePendingRef = useRef(false);
  const quickPasteTimerRef = useRef<number | null>(null);

  const clearQuickPasteTimer = useCallback(() => {
    if (quickPasteTimerRef.current === null) return;

    window.clearTimeout(quickPasteTimerRef.current);
    quickPasteTimerRef.current = null;
  }, []);

  const cancelQuickPasteHandoff = useCallback(() => {
    focusRequestRef.current += 1;
    quickPastePendingRef.current = false;
    clearQuickPasteTimer();
  }, [clearQuickPasteTimer]);

  /**
   * 原生聚焦返回前可能已隐藏窗口、打开收藏或开始输入，此时不能重新选中搜索内容。
   */
  const focusSearch = useCallback(async () => {
    if (!inputRef.current || clipboardWindowState.savedClipsOpen) return;

    const requestId = ++focusRequestRef.current;
    await prepareClipboardWindowEditableFocus();
    if (
      requestId !== focusRequestRef.current ||
      clipboardWindowState.savedClipsOpen
    )
      return;
    inputRef.current?.focus({ cursor: "all" });
  }, []);

  useLayoutEffect(() => {
    if (blurToken <= 0) return;

    cancelQuickPasteHandoff();
    inputRef.current?.blur();
  }, [blurToken, cancelQuickPasteHandoff]);

  useEffect(() => {
    if (focusToken <= 0 || quickPastePendingRef.current) return;

    const requestId = focusRequestRef.current;
    const frame = requestAnimationFrame(() => {
      if (requestId === focusRequestRef.current) void focusSearch();
    });

    return () => {
      cancelAnimationFrame(frame);
    };
  }, [focusToken, focusSearch]);

  useLayoutEffect(() => {
    if (quickPasteToken <= 0) return;

    quickPastePendingRef.current = true;
    clearQuickPasteTimer();
    quickPasteTimerRef.current = window.setTimeout(() => {
      quickPastePendingRef.current = false;
      quickPasteTimerRef.current = null;
    }, 1500);
    void focusSearch();
  }, [clearQuickPasteTimer, focusSearch, quickPasteToken]);

  useEffect(() => {
    const handleQuickPasteKeyDown = (event: KeyboardEvent) => {
      if (!quickPastePendingRef.current) return;
      if (clipboardWindowState.savedClipsOpen) {
        cancelQuickPasteHandoff();
        return;
      }

      const input = inputRef.current?.input;
      if (!input) {
        cancelQuickPasteHandoff();
        return;
      }

      if (document.activeElement === input) {
        cancelQuickPasteHandoff();
        return;
      }

      if (event.ctrlKey || event.altKey || event.metaKey) return;
      if (event.key.length !== 1) return;

      event.preventDefault();
      event.stopPropagation();
      input.focus();
      replaceSearchInputText(input, event.key);
      cancelQuickPasteHandoff();
    };

    window.addEventListener("keydown", handleQuickPasteKeyDown, true);
    window.addEventListener("pointerdown", cancelQuickPasteHandoff, true);

    return () => {
      window.removeEventListener("keydown", handleQuickPasteKeyDown, true);
      window.removeEventListener("pointerdown", cancelQuickPasteHandoff, true);
      cancelQuickPasteHandoff();
    };
  }, [cancelQuickPasteHandoff]);

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (composingRef.current) return;

    onChange?.(event);
  };

  const handleCompositionStart = (
    event: CompositionEvent<HTMLInputElement>,
  ) => {
    composingRef.current = true;

    onCompositionStart?.(event);
  };

  const handleCompositionEnd = (event: CompositionEvent<HTMLInputElement>) => {
    composingRef.current = false;

    onCompositionEnd?.(event);
    // composition 结束时浏览器已派发最后一次 input，但被上面挡掉了，这里补一次。
    onChange?.(event as unknown as ChangeEvent<HTMLInputElement>);
  };

  return (
    <Input
      autoCapitalize="off"
      autoCorrect="off"
      data-allow-global-keyboard="true"
      key={clearToken}
      onChange={handleChange}
      onCompositionEnd={handleCompositionEnd}
      onCompositionStart={handleCompositionStart}
      prefix={
        <KeyHint
          hintKey="F"
          iconName="i-lucide:search"
          onKeyPress={focusSearch}
        />
      }
      ref={inputRef}
      spellCheck={false}
      {...rest}
    />
  );
};

/** Replaces an unfocused search value and dispatches the native input event for React. */
export function replaceSearchInputText(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;

  setter?.call(input, value);
  input.setSelectionRange(value.length, value.length);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

export default SearchInput;
