import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AppRouter } from "@/router";

vi.mock("@/pages/Clipboard", async () => {
  const { createElement } = await import("react");
  return {
    default: () => createElement("main", { "data-route": "clipboard" }),
  };
});

vi.mock("@/pages/Onboarding", async () => {
  const { createElement } = await import("react");
  return {
    default: () => createElement("main", { "data-route": "onboarding" }),
  };
});

vi.mock("@/pages/Preference", async () => {
  const { createElement } = await import("react");
  return {
    default: () => createElement("main", { "data-route": "preference" }),
  };
});

vi.mock("@/pages/Preview", async () => {
  const { createElement } = await import("react");
  return { default: () => createElement("main", { "data-route": "preview" }) };
});

vi.mock("@/pages/ContextMenu", async () => {
  const { createElement } = await import("react");
  return {
    ContextSubmenu: () =>
      createElement("main", { "data-route": "context-submenu" }),
    default: () => createElement("main", { "data-route": "context-menu" }),
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const routes = [
  ["/", "clipboard"],
  ["/preference", "preference"],
  ["/onboarding", "onboarding"],
  ["/context-menu", "context-menu"],
  ["/context-submenu", "context-submenu"],
  ["/preview", "preview"],
] as const;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
});

test.each(routes)(
  "hash route opens %s as the %s route",
  async (path, route) => {
    window.history.replaceState(null, "", `/#${path}`);

    await act(async () => {
      root.render(createElement(AppRouter));
    });
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    });

    expect(container.querySelector(`[data-route="${route}"]`)).not.toBeNull();
  },
);

test("hash changes update the rendered route", async () => {
  window.history.replaceState(null, "", "/#/unknown");

  await act(async () => {
    root.render(createElement(AppRouter));
  });
  expect(container.querySelector("main")).toBeNull();

  await act(async () => {
    window.location.hash = "#/preview";
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  });

  expect(container.querySelector('[data-route="preview"]')).not.toBeNull();
});

test("route matching keeps case-insensitive and trailing-slash behavior", async () => {
  window.history.replaceState(null, "", "/#/PREVIEW/?source=clipboard");

  await act(async () => {
    root.render(createElement(AppRouter));
  });
  await act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  });

  expect(container.querySelector('[data-route="preview"]')).not.toBeNull();
});
