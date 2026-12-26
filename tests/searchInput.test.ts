import { expect, test, vi } from "vitest";
import { replaceSearchInputText } from "@/pages/Clipboard/components/SearchInput";

vi.mock("@/stores/windowLifecycle", () => {
  return { windowLifecycleState: { visible: true } };
});

test("quick-paste input handoff writes and emits the first typed character", () => {
  const input = document.createElement("input");
  const observedValues: string[] = [];
  input.addEventListener("input", () => {
    observedValues.push(input.value);
  });

  replaceSearchInputText(input, "r");

  expect(input.value).toBe("r");
  expect(input.selectionStart).toBe(1);
  expect(observedValues).toEqual(["r"]);
});
