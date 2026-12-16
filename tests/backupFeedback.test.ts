import { invoke } from "@tauri-apps/api/core";
import { expect, test, vi } from "vitest";
import { importHistoryBackup } from "@/commands";

const info = vi.fn();
const success = vi.fn();

vi.mock("@tauri-apps/api/core", () => {
  return { invoke: vi.fn() };
});
vi.mock("@/utils/log", () => {
  return { log: { warn: vi.fn() } };
});
vi.mock("@/i18n", () => {
  return {
    default: {
      t(key: string) {
        return key;
      },
    },
  };
});
vi.mock("@/utils/feedback", () => {
  return {
    getMessageApi() {
      return { success };
    },
    getModalApi() {
      return { info };
    },
  };
});
vi.mock("@/commands/confirmClearClipboardItems", () => {
  return { confirmClearClipboardItems: vi.fn() };
});

test.each(["merge", "overwrite"] as const)(
  "导入 %s 按系统设置变化选择重启提示或普通通知",
  async (strategy) => {
    vi.clearAllMocks();
    const input = { path: "sample.recopastebak" };
    const result = { importedItems: 2, skippedItems: 1, strategy };
    const title =
      strategy === "merge"
        ? "commands:messages.backupImported"
        : "commands:messages.backupOverwriteImported";
    vi.mocked(invoke).mockResolvedValueOnce({
      ...result,
      requiresRestart: true,
    });
    await importHistoryBackup(input, { strategy });
    expect(info).toHaveBeenCalledWith({
      content: "commands:messages.backupRestartRequired",
      title,
    });
    expect(success).not.toHaveBeenCalled();

    vi.mocked(invoke).mockResolvedValueOnce({
      ...result,
      requiresRestart: false,
    });
    await importHistoryBackup(input, { strategy });
    expect(info).toHaveBeenCalledTimes(1);
    expect(success).toHaveBeenCalledWith(title);
  },
);
