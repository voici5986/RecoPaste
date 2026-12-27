import { lazy, Suspense } from "react";
import { useSnapshot } from "valtio";
import { useClipboardWindowEditableFocus } from "@/hooks/useClipboardWindowEditableFocus";
import { clipboardWindowState } from "@/stores/clipboardWindow";
import Footer from "./components/Footer";
import Group from "./components/Group";
import Header from "./components/Header";
import List from "./components/List";

const SavedClipsPanel = lazy(() => {
  return import("./components/SavedClipsPanel");
});

const Clipboard = () => {
  const finishEditing = useClipboardWindowEditableFocus();
  const { savedClipsOpen } = useSnapshot(clipboardWindowState);

  const closeSavedClips = () => {
    clipboardWindowState.savedClipsOpen = false;
    finishEditing();
  };

  return (
    <>
      <div
        className="size-screen bg-ant-container flex flex-col overflow-hidden"
        data-tauri-drag-region
        inert={savedClipsOpen}
      >
        <Header />

        <Group />

        <List />

        <Footer />
      </div>
      {savedClipsOpen ? (
        <Suspense fallback={null}>
          <SavedClipsPanel onClose={closeSavedClips} />
        </Suspense>
      ) : null}
    </>
  );
};

export default Clipboard;
