import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import {
  type BackupReceivedPayload,
  getStorageLocation,
  getStorageUsage,
  type StorageUsage,
  takePendingBackup,
} from "@/commands";
import { TAURI_EVENT } from "@/constants/events";
import { usePreferenceEvents } from "@/pages/Preference/hooks/usePreferenceEvents";
import { usePreferenceStorage } from "@/pages/Preference/hooks/usePreferenceStorage";
import { deferred } from "./deferred";

vi.mock("@/commands", () => {
  return {
    getStorageLocation: vi.fn(),
    getStorageUsage: vi.fn(),
    takePendingBackup: vi.fn(),
    takePendingPreferenceHighlight: vi.fn(),
  };
});
vi.mock("@/utils/log", () => {
  return { log: { warn: vi.fn() } };
});
vi.mock("@/hooks/useTauriListen", () => {
  return {
    useTauriListen(event: string, handler: typeof receive) {
      if (event === TAURI_EVENT.BACKUP_RECEIVED) receive = handler;
    },
  };
});
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: ReturnType<typeof createRoot>;
let receive: (event: { payload: BackupReceivedPayload }) => void;
let storage: ReturnType<typeof usePreferenceStorage>;
let events: ReturnType<typeof usePreferenceEvents>;
const refresh = vi.fn(async () => {});
function Probe() {
  storage = usePreferenceStorage();
  events = usePreferenceEvents(vi.fn(), vi.fn(), refresh);
  return null;
}
async function mount() {
  root = createRoot(document.createElement("div"));
  await act(async () => {
    root.render(createElement(Probe));
  });
}
afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  vi.resetAllMocks();
});
test("较慢的首次扫描不会覆盖后续存储结果", async () => {
  const old = deferred<StorageUsage>();
  const usage = {
    databaseBytes: 1,
    resourcesBytes: 2,
    settingsBytes: 1,
    totalBytes: 4,
  };
  vi.mocked(getStorageUsage)
    .mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce(usage);
  vi.mocked(getStorageLocation)
    .mockResolvedValueOnce({
      currentPath: "a",
      defaultPath: "a",
      isCustom: false,
    })
    .mockResolvedValueOnce({
      currentPath: "b",
      defaultPath: "a",
      isCustom: true,
    });
  await mount();
  await act(async () => {
    await storage.refreshStorage();
  });
  await act(async () => {
    old.resolve({ ...usage, totalBytes: 9 });
  });
  expect(storage.storageUsage).toEqual(usage);
  expect(storage.storageLocation?.currentPath).toBe("b");
  expect(storage.storageState).toBe("ready");
});
test("暂存备份与先前导入的完成通知均不能覆盖新请求", async () => {
  const old = deferred<BackupReceivedPayload>();
  vi.mocked(takePendingBackup).mockReturnValueOnce(old.promise);
  const first: BackupReceivedPayload = {
    mode: "plain",
    path: "first",
    source: "openFile",
  };
  await mount();
  await act(async () => {
    receive({ payload: first });
  });
  const complete = events.handleBackupImported;
  await act(async () => {
    receive({ payload: { ...first, path: "latest" } });
  });
  await act(async () => {
    old.resolve({ ...first, path: "pending" });
    complete();
  });
  expect(events.backupImportTarget?.path).toBe("latest");
  expect(refresh).toHaveBeenCalledTimes(1);
  await act(async () => {
    events.handleBackupImported();
  });
  expect(events.backupImportTarget).toBeNull();
});
