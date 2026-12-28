import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { loadAnalyticsWhenEnabled } from "./lib/loadAnalytics.ts";
import { followChosenFont } from "./lib/chosenFont.ts";
import { followSystemAppearance } from "./lib/systemAppearance.ts";
import { followTitleBar } from "./lib/titleBar.ts";
import "./styles.css";

// Set the light or dark class before the first render, so the window never flashes the wrong theme.
followSystemAppearance();
followChosenFont();
// Mark the title bar before the first render too, so the strip for macOS's
// traffic lights is there from the first paint.
followTitleBar();

// The build's PostHog token, compiled in by `electron.vite.config.ts`'s
// `define` (see `telemetryBuild.ts`). Read here as the bare constant, not
// through `builtTelemetrySettings`, so the bundler folds the check below:
// a build without a token drops the branch, and with it PostHog's chunk.
declare const ZEKE_BUILD_POSTHOG_TOKEN: string;

// Only a build with a token holds PostHog at all, and it loads PostHog only
// once the person has diagnostics on (`lib/startAnalytics.ts`).
if (typeof ZEKE_BUILD_POSTHOG_TOKEN === "string" && ZEKE_BUILD_POSTHOG_TOKEN !== "") {
  const token = ZEKE_BUILD_POSTHOG_TOKEN;
  loadAnalyticsWhenEnabled(window.zeke, () => {
    void import("./lib/startAnalytics.ts").then(
      ({ startAnalytics }) => startAnalytics(token),
      (error: unknown) => console.error("Could not start diagnostics", error),
    );
  });
}

const root = document.getElementById("root");
if (root === null) {
  throw new Error("The page has no #root element");
}

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
