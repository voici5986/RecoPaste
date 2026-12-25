import { type FC, lazy, useSyncExternalStore } from "react";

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

const subscribeToHash = (onStoreChange: () => void) => {
  window.addEventListener("hashchange", onStoreChange);

  return () => {
    window.removeEventListener("hashchange", onStoreChange);
  };
};

const getRouteFromHash = () => {
  const hash = window.location.hash;
  if (!hash.startsWith("#/")) return "/";

  const path = hash.slice(1).split("?", 1)[0].toLowerCase();
  return path.replace(/\/+$/, "") || "/";
};

export const AppRouter: FC = () => {
  const path = useSyncExternalStore(subscribeToHash, getRouteFromHash);
  const Route = resolveRoute(path);
  if (!Route) return null;

  return <Route />;
};

function resolveRoute(path: string): FC | null {
  switch (path) {
    case "/":
      return Clipboard;
    case "/context-menu":
      return ContextMenu;
    case "/context-submenu":
      return ContextSubmenu;
    case "/onboarding":
      return Onboarding;
    case "/preference":
      return Preference;
    case "/preview":
      return Preview;
    default:
      return null;
  }
}
