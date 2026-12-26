import { act } from "react";
import { createRoot } from "react-dom/client";
import { compile } from "sass";
import { afterEach, expect, test, vi } from "vitest";
import { useAppTheme } from "@/hooks/useAppTheme";
import type { Theme, UiFont } from "@/types/settings";

vi.mock("@tauri-apps/api/webviewWindow", () => {
  return {
    getCurrentWebviewWindow: () => {
      return {
        onThemeChanged: vi.fn().mockResolvedValue(vi.fn()),
        setTheme: vi.fn(),
        theme: vi.fn().mockResolvedValue("light"),
      };
    },
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const html = document.documentElement;
const style = document.createElement("style");
const root = createRoot(document.createElement("div"));

function Probe(props: { mode: Theme; font: UiFont }) {
  const theme = useAppTheme(props.mode, props.font);
  expect(theme.token?.fontFamily).toBe("var(--app-font-family)");
  return null;
}

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  style.remove();
  html.classList.remove("dark", "light");
  delete html.dataset.uiFont;
});

test("设置加载前和系统字体模式不引用内置字体，明暗切换保留字体选择", async () => {
  style.textContent = compile("src/styles/fonts.scss").css;
  document.head.append(style);
  const family = () => {
    return getComputedStyle(html).getPropertyValue("--app-font-family");
  };

  expect(family()).toContain("Segoe UI");
  expect(family()).not.toContain("RecoPaste");
  await act(async () => {
    root.render(<Probe font="system" mode="light" />);
  });
  expect(family()).toContain("Segoe UI");
  expect(family()).not.toContain("RecoPaste");

  await act(async () => {
    root.render(<Probe font="bundled" mode="light" />);
  });
  expect(family()).toContain("RecoPaste MiSans");
  await act(async () => {
    root.render(<Probe font="bundled" mode="dark" />);
  });
  expect(html.classList.contains("dark")).toBe(true);
  expect(family()).toContain("RecoPaste MiSans");

  await act(async () => {
    root.render(<Probe font="system" mode="dark" />);
  });
  expect(family()).not.toContain("RecoPaste");
  expect(html.classList.contains("dark")).toBe(true);
});
