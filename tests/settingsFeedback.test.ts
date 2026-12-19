import { invoke } from "@tauri-apps/api/core";
import { beforeEach, expect, test, vi } from "vitest";
import { resetSettings, updateSettings } from "@/commands";
import { TAURI_COMMAND } from "@/constants/commands";

const feedback = vi.hoisted(() => {
  return { error: vi.fn(), logError: vi.fn(), success: vi.fn() };
});

vi.mock("@tauri-apps/api/core", () => {
  return { invoke: vi.fn() };
});
vi.mock("@/utils/log", () => {
  return { log: { error: feedback.logError } };
});
vi.mock("@/i18n", () => {
  return {
    default: {
      t(key: string, values?: { label: string; message: string }) {
        if (key === "commands:error" && values) {
          return `${values.label}: ${values.message}`;
        }

        return key;
      },
    },
  };
});
vi.mock("@/utils/feedback", () => {
  return {
    getMessageApi() {
      return { error: feedback.error, success: feedback.success };
    },
    getModalApi: vi.fn(),
  };
});
vi.mock("@/commands/confirmClearClipboardItems", () => {
  return { confirmClearClipboardItems: vi.fn() };
});

beforeEach(() => {
  vi.resetAllMocks();
});

test.each(["autoStart", "dockIcon"] as const)(
  "%s 的系统副作用失败会显示错误并拒绝设置提交",
  async (field) => {
    const error = { kind: "Other", message: "permission denied" };
    vi.mocked(invoke).mockRejectedValueOnce(error);

    await expect(
      updateSettings({ general: { [field]: true } }),
    ).rejects.toEqual(error);

    expect(invoke).toHaveBeenCalledWith(TAURI_COMMAND.UPDATE_SETTINGS, {
      patch: { general: { [field]: true } },
    });
    expect(feedback.error).toHaveBeenCalledExactlyOnceWith(
      "commands:labels.saveSettings: permission denied",
    );
    expect(feedback.success).not.toHaveBeenCalled();
  },
);

test("重置的系统副作用失败时显示错误且不提示重置成功", async () => {
  const error = { kind: "Other", message: "permission denied" };
  vi.mocked(invoke).mockRejectedValueOnce(error);

  await expect(resetSettings()).rejects.toEqual(error);

  expect(feedback.error).toHaveBeenCalledExactlyOnceWith(
    "commands:labels.resetSettings: permission denied",
  );
  expect(feedback.success).not.toHaveBeenCalled();
});
