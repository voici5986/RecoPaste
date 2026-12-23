import { expect, test, vi } from "vitest";
import { commitSettingChange } from "@/pages/Preference/services/preferenceSettings";
import type { PreferenceSetting } from "@/pages/Preference/types/preferences";
import { updateSettings } from "@/stores/settings";

vi.mock("@/stores/settings", () => {
  return { updateSettings: vi.fn() };
});

test("文本预览模式通过偏好设置路径提交到 Rust", async () => {
  const setting: PreferenceSetting = {
    control: {
      options: [{ value: "auto" }, { value: "plainText" }],
      type: "segmented",
    },
    id: "preview.textMode",
    path: ["clipboard", "preview", "textMode"],
  };

  await commitSettingChange(setting, "auto");

  expect(updateSettings).toHaveBeenCalledWith({
    clipboard: { preview: { textMode: "auto" } },
  });
});
