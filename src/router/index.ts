import { lazy } from "react";
import { createHashRouter } from "react-router";

const Clipboard = lazy(() => {
  return import("@/pages/Clipboard");
});
const Onboarding = lazy(() => {
  return import("@/pages/Onboarding");
});
const Preference = lazy(() => {
  return import("@/pages/Preference");
});
const Preview = lazy(() => {
  return import("@/pages/Preview");
});

const loadContextMenu = () => {
  return import("@/pages/ContextMenu");
};
const ContextMenu = lazy(async () => {
  const module = await loadContextMenu();

  return { default: module.default };
});
const ContextSubmenu = lazy(async () => {
  const module = await loadContextMenu();

  return { default: module.ContextSubmenu };
});

export const router = createHashRouter([
  {
    Component: Clipboard,
    path: "/",
  },
  {
    Component: Preference,
    path: "/preference",
  },
  {
    Component: Onboarding,
    path: "/onboarding",
  },
  {
    Component: ContextMenu,
    path: "/context-menu",
  },
  {
    Component: ContextSubmenu,
    path: "/context-submenu",
  },
  {
    Component: Preview,
    path: "/preview",
  },
]);
