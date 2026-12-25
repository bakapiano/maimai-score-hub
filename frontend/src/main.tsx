import "@fontsource-variable/inter";
import "misans/lib/Normal/MiSans-Regular.min.css";
import "misans/lib/Normal/MiSans-Demibold.min.css";
import "@mantine/core/styles.css";
import "@mantine/notifications/styles.css";
import "./index.css";

import App from "./App.tsx";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { registerServiceWorker } from "./registerServiceWorker";
import { handleVitePreloadError } from "./utils/prefetchChunks";

const LEGACY_HOST = "maimai.bakapiano.com";
const CANONICAL_ORIGIN = "https://maiscorehub.bakapiano.com";

window.addEventListener("vite:preloadError", () => {
  handleVitePreloadError();
});

const APP_MOUNTED_FLAG = "__mshAppMounted";

if (window.location.hostname === LEGACY_HOST) {
  window.location.replace(
    `${CANONICAL_ORIGIN}${window.location.pathname}${window.location.search}${window.location.hash}`,
  );
} else if (!(window as unknown as Record<string, unknown>)[APP_MOUNTED_FLAG]) {
  (window as unknown as Record<string, unknown>)[APP_MOUNTED_FLAG] = true;
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );

  registerServiceWorker();
}
