import { act, type FC, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import NumberControl from "@/pages/Preference/components/settingControls/NumberControl";
import { preferenceTabs } from "@/pages/Preference/config/preferenceSchema";

vi.mock("@/commands", () => {
  return { setWindowDirty: vi.fn() };
});
vi.mock("@tauri-apps/api/webviewWindow", () => {
  return {
    getCurrentWebviewWindow: () => {
      return { label: "preference" };
    },
  };
});
vi.mock("react-i18next", () => {
  return {
    useTranslation: () => {
      return {
        t: () => {
          return "条";
        },
      };
    },
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const historySetting = preferenceTabs
  .flatMap((tab) => {
    return tab.sections;
  })
  .flatMap((section) => {
    return section.settings;
  })
  .find((entry) => {
    return entry.id === "history.maxCount";
  });
if (!historySetting) throw new Error("missing history setting");

interface ProbeProps {
  changes: number[];
}

const Probe: FC<ProbeProps> = (props) => {
  const { changes } = props;
  const [value, setValue] = useState(9999);
  const save = async (_setting: unknown, next: unknown) => {
    if (typeof next !== "number") throw new Error("expected number");
    changes.push(next);
    setValue(next);
  };

  return (
    <NumberControl
      disabled={false}
      onChange={save}
      setting={historySetting}
      value={value}
    />
  );
};

test("历史数量输入不把空值或零误存为 1，超限按 100000 保存", async () => {
  const changes: number[] = [];
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<Probe changes={changes} />);
    });
    const input = container.querySelector("input");
    if (!input) throw new Error("missing input");
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;
    for (const [typed, expected] of [
      ["500", "500"],
      ["", "500"],
      ["0", "500"],
      ["10000", "10000"],
      ["100000", "100000"],
      ["50000", "50000"],
      ["100001", "100000"],
      ["1", "1"],
      ["9999", "9999"],
    ]) {
      await act(async () => {
        input.focus();
        setter?.call(input, typed);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        input.blur();
      });
      expect(input.value).toBe(expected);
    }
    expect(changes).toEqual([500, 10000, 100000, 50000, 100000, 1, 9999]);
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});
