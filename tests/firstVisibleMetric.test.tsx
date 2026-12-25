import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useFirstVisibleMetric } from "@/hooks/useFirstVisibleMetric";
import { log } from "@/utils/log";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;
const frames: FrameRequestCallback[] = [];

function Probe(props: {
  empty: boolean;
  hasFirstItem: boolean;
  ready: boolean;
  visible: boolean;
}) {
  const firstVisibleElementRef = useFirstVisibleMetric(props);
  return createElement("div", { ref: firstVisibleElementRef });
}

beforeEach(() => {
  frames.length = 0;
  container = document.createElement("div");
  root = createRoot(container);
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frames.push(callback);
    return frames.length;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([
    {} as DOMRect,
  ] as unknown as DOMRectList);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  vi.restoreAllMocks();
});

test("records the visible first row once after layout", async () => {
  const info = vi.spyOn(log, "info").mockImplementation(() => {});

  await act(async () => {
    root.render(<Probe empty={false} hasFirstItem ready visible={false} />);
  });
  expect(frames).toHaveLength(0);
  expect(info).not.toHaveBeenCalled();

  await act(async () => {
    root.render(<Probe empty={false} hasFirstItem ready visible />);
  });
  expect(frames).toHaveLength(1);

  await act(async () => {
    frames.shift()?.(performance.now());
  });
  expect(info).toHaveBeenCalledTimes(1);
  expect(info).toHaveBeenCalledWith("clipboard.first_visible_ms", {
    elapsedMs: expect.any(Number),
    empty: false,
  });

  await act(async () => {
    root.render(<Probe empty={false} hasFirstItem ready visible />);
  });
  expect(info).toHaveBeenCalledTimes(1);
});

test("records an empty state after its layout is visible", async () => {
  const info = vi.spyOn(log, "info").mockImplementation(() => {});

  await act(async () => {
    root.render(<Probe empty hasFirstItem={false} ready visible />);
  });
  await act(async () => {
    frames.shift()?.(performance.now());
  });

  expect(info).toHaveBeenCalledWith("clipboard.first_visible_ms", {
    elapsedMs: expect.any(Number),
    empty: true,
  });
});

test("does not record a queued frame after the window becomes hidden", async () => {
  const info = vi.spyOn(log, "info").mockImplementation(() => {});

  await act(async () => {
    root.render(<Probe empty={false} hasFirstItem ready visible />);
  });
  const queuedFrame = frames.shift();
  expect(queuedFrame).toBeDefined();

  await act(async () => {
    root.render(<Probe empty={false} hasFirstItem ready visible={false} />);
  });
  await act(async () => {
    queuedFrame?.(performance.now());
  });

  expect(info).not.toHaveBeenCalled();
});
