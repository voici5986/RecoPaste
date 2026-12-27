import { Suspense } from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./i18n";

import "overlayscrollbars/overlayscrollbars.css";
import "virtual:uno.css";
import "./styles/fonts.scss";
import "./styles/global.scss";
import "./styles/textPreview.scss";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <Suspense
    fallback={
      <div
        aria-busy="true"
        className="size-screen flex items-center justify-center"
      >
        <i
          aria-hidden="true"
          className="i-lucide:loader-circle text-ant-secondary size-5 animate-spin"
        />
      </div>
    }
  >
    <App />
  </Suspense>,
);
