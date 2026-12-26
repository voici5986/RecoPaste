import { act, createElement, type FC } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { PreviewTextMeasure } from "@/pages/Preview/components/PreviewContent";
import {
  type MeasuredPanelSizeState,
  useMeasuredPanelSize,
} from "@/pages/Preview/measurement";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const observers: Array<{
  resize: () => void;
  disconnect: ReturnType<typeof vi.fn>;
  observe: ReturnType<typeof vi.fn>;
}> = [];

class ResizeObserverMock {
  disconnect = vi.fn();
  observe = vi.fn();

  constructor(public resize: () => void) {
    observers.push(this);
  }
}

vi.stubGlobal("ResizeObserver", ResizeObserverMock);

const Probe: FC<{ onState: (state: MeasuredPanelSizeState) => void }> = (
  props,
) => {
  const state = useMeasuredPanelSize(null, 360);
  props.onState(state);

  return <div ref={state.ref} />;
};

afterEach(() => {
  vi.restoreAllMocks();
  observers.length = 0;
});

test("attaches ResizeObserver after the measurement node mounts", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const states: MeasuredPanelSizeState[] = [];
  const bounds = vi
    .spyOn(HTMLDivElement.prototype, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 0, 360, 130));

  await act(async () => {
    root.render(
      createElement(Probe, {
        onState: (state) => {
          states.push(state);
        },
      }),
    );
  });

  expect(observers).toHaveLength(1);
  expect(observers[0]?.observe).toHaveBeenCalledTimes(1);

  expect(states[states.length - 1]?.size).toEqual({ height: 130, width: 360 });
  for (const height of [106, 130, 146]) {
    bounds.mockReturnValue(new DOMRect(0, 0, 360, height));
    await act(async () => {
      observers[0]?.resize();
    });
    expect(states[states.length - 1]?.size).toEqual({ height, width: 360 });
  }

  await act(async () => {
    root.unmount();
  });
  expect(observers[0]?.disconnect).toHaveBeenCalledTimes(1);
  expect(states[states.length - 1]?.ref).toBeTypeOf("function");
});

test.each([
  [480, 17],
  [600, 22],
  [720, 27],
])("面板上限 %i 时最多测量 %i 行", async (maxPanelHeight, limit) => {
  const container = document.createElement("div");
  const root = createRoot(container);
  for (const count of [limit - 1, limit, limit + 1, 10000]) {
    const text = Array(count).fill("中").join("\r\n");
    await act(async () => {
      root.render(
        <PreviewTextMeasure
          maxPanelHeight={maxPanelHeight}
          text={text}
          textMode="plainText"
        />,
      );
    });
    expect(container.querySelectorAll(".preview-text")).toHaveLength(
      Math.min(count, limit),
    );
  }
  await act(async () => {
    root.unmount();
  });
});
