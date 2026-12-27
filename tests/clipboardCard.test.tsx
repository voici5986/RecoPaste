import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import ClipboardCard from "@/pages/Clipboard/components/cards/ClipboardCard";
import type { ClipboardItem } from "@/types/clipboard";

vi.mock("react-i18next", () => {
  return {
    useTranslation: () => {
      return {
        t: (key: string) => {
          return key;
        },
      };
    },
  };
});

vi.mock("@/commands", () => {
  return {
    popupClipboardItemMenu: vi.fn(),
    startDragClipboardItem: vi.fn(),
  };
});

vi.mock("@/components/AssetImage", () => {
  return {
    default: () => {
      return null;
    },
  };
});
vi.mock("@/components/KeyHint", () => {
  return {
    default: () => {
      return null;
    },
  };
});
vi.mock("@/pages/Clipboard/components/cards/ClipboardQuickActions", () => {
  return {
    default: (props: { visible: boolean }) => {
      return createElement("div", { "data-hovered": props.visible });
    },
  };
});
vi.mock("@/pages/Clipboard/components/cards/FilesCard", () => {
  return {
    default: () => {
      return null;
    },
  };
});
vi.mock("@/pages/Clipboard/components/cards/ImageCard", () => {
  return {
    default: () => {
      return null;
    },
  };
});
vi.mock("@/pages/Clipboard/components/cards/NoteContentSwitcher", () => {
  return {
    default: (props: { children: ReactNode }) => {
      return props.children;
    },
  };
});
vi.mock("@/pages/Clipboard/components/cards/TextCard", () => {
  return {
    default: () => {
      return null;
    },
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const item = {
  id: "card-1",
  isPinned: false,
  isSensitive: false,
  kind: "text",
  sourceAppIconPath: null,
  sourceAppId: null,
  sourceAppName: "",
  subKind: null,
} as unknown as ClipboardItem;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  container = document.createElement("div");
  root = createRoot(container);

  await act(async () => {
    root.render(createElement(ClipboardCard, { item }));
  });

  const card = container.querySelector<HTMLElement>('[role="option"]');
  if (!card) throw new Error("clipboard card was not rendered");

  card.getBoundingClientRect = () => {
    return {
      bottom: 140,
      height: 40,
      left: 10,
      right: 310,
      toJSON: () => {
        return {};
      },
      top: 100,
      width: 300,
      x: 10,
      y: 100,
    } as DOMRect;
  };
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
});

function dispatchPointerEvent(type: string, clientX: number, clientY: number) {
  const card = container.querySelector<HTMLElement>('[role="option"]');
  if (!card) throw new Error("clipboard card was not rendered");

  const event = new Event(type, { bubbles: true });
  Object.defineProperties(event, {
    clientX: { value: clientX },
    clientY: { value: clientY },
    relatedTarget: { value: null },
  });
  card.dispatchEvent(event);
}

test("伪 pointerleave 坐标仍在可见卡片上时保留 hover 操作", async () => {
  await act(async () => {
    dispatchPointerEvent("pointerover", 50, 120);
  });

  expect(container.querySelector("[data-hovered=true]")).not.toBeNull();

  await act(async () => {
    dispatchPointerEvent("pointerout", 50, 120);
  });

  expect(container.querySelector("[data-hovered=true]")).not.toBeNull();
});

test("pointerleave 坐标离开视口时清除 hover 操作", async () => {
  await act(async () => {
    dispatchPointerEvent("pointerover", 50, 120);
  });

  await act(async () => {
    dispatchPointerEvent("pointerout", 50, window.innerHeight + 1);
  });

  expect(container.querySelector("[data-hovered=true]")).toBeNull();
});
