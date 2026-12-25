import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { InputNumber, Space } from "antd";
import type { FC } from "react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { setWindowDirty } from "@/commands";
import type { PreferenceSetting } from "../../types/preferences";
import { translatePreferenceNumberSuffix } from "../../utils/preferenceI18n";
import type { ControlProps } from "./types";

interface NumberControlProps extends ControlProps {
  setting: PreferenceSetting;
  value: number;
}

/**
 * 数字输入失焦保存，避免连续输入时频繁落盘。
 */
const NumberControl: FC<NumberControlProps> = (props) => {
  const { t } = useTranslation("preferences");
  const { disabled, onChange, setting, value } = props;
  const [draft, setDraft] = useState<number | null>(value);
  const dirtyRef = useRef(false);
  const windowLabelRef = useRef(getCurrentWebviewWindow().label);
  const control = setting.control.type === "number" ? setting.control : null;
  const dirtyOwner = `number:${setting.id}`;

  useEffect(() => {
    setDraft(value);
  }, [value]);

  useEffect(() => {
    const dirty = draft !== value;
    if (dirtyRef.current === dirty) return;

    dirtyRef.current = dirty;
    void setWindowDirty(windowLabelRef.current, dirtyOwner, dirty);
  }, [dirtyOwner, draft, value]);

  useEffect(() => {
    return () => {
      if (!dirtyRef.current) return;

      dirtyRef.current = false;
      void setWindowDirty(windowLabelRef.current, dirtyOwner, false);
    };
  }, [dirtyOwner]);

  if (!control) return null;

  const suffix = translatePreferenceNumberSuffix(t, setting);

  // 条数下调会删除历史。让草稿保留越界输入，避免控件失焦时先钳制为 1 再提交旧值。
  const historyCount = setting.id === "history.maxCount";
  const handleChange = (next: number | null) => {
    setDraft(next);
  };

  const commit = async () => {
    const min = control.min ?? 0;
    const max = control.max ?? Number.POSITIVE_INFINITY;
    if (
      historyCount &&
      (draft === null || !Number.isInteger(draft) || draft < min)
    ) {
      setDraft(value);
      return;
    }
    const current = typeof draft === "number" ? draft : min;
    const next = Math.min(max, Math.max(min, current));
    setDraft(next);
    if (next !== value) await onChange(setting, next);
  };

  const handleBlur = async () => {
    await commit();
  };

  const handlePressEnter = async () => {
    await commit();
  };

  if (!suffix) {
    return (
      <InputNumber
        disabled={disabled}
        max={historyCount ? void 0 : control.max}
        min={historyCount ? void 0 : control.min}
        onBlur={handleBlur}
        onChange={handleChange}
        onPressEnter={handlePressEnter}
        value={draft}
      />
    );
  }

  return (
    <Space.Compact>
      <InputNumber
        disabled={disabled}
        max={historyCount ? void 0 : control.max}
        min={historyCount ? void 0 : control.min}
        onBlur={handleBlur}
        onChange={handleChange}
        onPressEnter={handlePressEnter}
        value={draft}
      />
      <Space.Addon>{suffix}</Space.Addon>
    </Space.Compact>
  );
};

export default NumberControl;
