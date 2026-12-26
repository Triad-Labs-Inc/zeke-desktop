import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";
import { copyFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import type { Plugin } from "vite";
import { thirdPartyNotices } from "./scripts/third-party-notices.ts";
import { telemetryBuildSettingsFrom } from "./src/telemetryBuild.ts";
import { contentSecurityPolicyFor } from "./src/windowContentSecurityPolicy.ts";

/**
 * Adds the Content Security Policy to the built window only. In development,
 * React Fast Refresh injects an inline script and Vite opens a websocket,
 * which this policy would block.
 */
function contentSecurityPolicyForBuild(contentSecurityPolicy: string): Plugin {
  return {
    name: "zeke:content-security-policy",
    apply: "build",
    transformIndexHtml: () => [
      {
        tag: "meta",
        attrs: { "http-equiv": "Content-Security-Policy", content: contentSecurityPolicy },
        injectTo: "head-prepend",
      },
    ],
  };
}

/**
 * Copies `@ironcalc/wasm-xlsx`'s pinned WASM binary next to `out/main/studioSheetsWorker.js`
 * so the isolated IronCalc utility process loads it offline from disk (and inside
 * packaged `app.asar`) via `readFileSync` + `initSync` with zero renderer CSP impact.
 */
function copyIronCalcWasmForMain(): Plugin {
  const require = createRequire(import.meta.url);
  const wasmSource = require.resolve("@ironcalc/wasm-xlsx/wasm_bg.wasm");
  let outDir = resolve(import.meta.dirname, "out/main");
  return {
    name: "zeke:copy-ironcalc-wasm",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    writeBundle() {
      const target = resolve(outDir, "ironcalc_wasm_bg.wasm");
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(wasmSource, target);
    },
  };
}

// Checked here, so a misconfigured token stops the build (see `telemetryBuild.ts`).
const telemetry = telemetryBuildSettingsFrom(process.env);

// Compiled into the main process and the window; `builtTelemetrySettings` reads them.
const telemetryDefine = {
  ZEKE_BUILD_POSTHOG_TOKEN: JSON.stringify(telemetry.token),
  ZEKE_BUILD_POSTHOG_INGEST_URL: JSON.stringify(telemetry.ingestUrl),
};

// Source maps only for a build with telemetry, the release's: its job
// uploads them to PostHog for error tracking, which strips the
// `sourceMappingURL` comments that pair each file with its map, then
// deletes every map before packaging (`.github/workflows/release.yml`);
// `electron-builder.ts` and `scripts/packaged-app-rules.ts` keep any left
// out of the app all the same. Other builds skip them, which keeps them fast.
const sourcemap = telemetry.token !== "";

const notices = thirdPartyNotices(import.meta.dirname);

// The main process, the runner and the preload bundle every dependency
// (`externalizeDeps: false`); only Node's built-ins and `electron` stay
// imports. So the packaged app holds `out/` and no `node_modules`, and
// workspace packages, which ship TypeScript source, are compiled in.
export default defineConfig({
  main: {
    plugins: [copyIronCalcWasmForMain(), notices.collect("main")],
    define: telemetryDefine,
    build: {
      externalizeDeps: false,
      sourcemap,
      rolldownOptions: {
        input: {
          index: resolve(import.meta.dirname, "src/main/index.ts"),
          runner: resolve(import.meta.dirname, "src/runner/index.ts"),
          studioIndexWorker: resolve(import.meta.dirname, "src/main/studio/studioIndexWorker.ts"),
          studioSheetsWorker: resolve(import.meta.dirname, "src/main/studio/studioSheetsWorker.ts"),
        },
      },
    },
  },
  preload: {
    plugins: [notices.collect("preload")],
    build: {
      externalizeDeps: false,
      sourcemap,
      rolldownOptions: {
        // Presenter view's windows each have their own. A sandboxed preload
        // can require only `electron`, so no two may share a module: each
        // presentation window's channels are a module of their own.
        input: {
          index: resolve(import.meta.dirname, "src/preload/index.ts"),
          slidesPresenter: resolve(import.meta.dirname, "src/preload/slidesPresenter.ts"),
          slidesAudience: resolve(import.meta.dirname, "src/preload/slidesAudience.ts"),
        },
        // A sandboxed preload script must be CommonJS.
        output: { format: "cjs", entryFileNames: "[name].cjs" },
      },
    },
  },
  renderer: {
    plugins: [
      react(),
      tailwindcss(),
      contentSecurityPolicyForBuild(contentSecurityPolicyFor(telemetry)),
      notices.collect("renderer"),
      notices.write(),
    ],
    // The PDF reader's worker is a build of its own.
    worker: { plugins: () => [notices.collect("worker")] },
    define: telemetryDefine,
    optimizeDeps: {
      // pdf.js is imported only when the first PDF opens (`lib/pdf.ts`, and
      // its worker's entry `lib/pdfWorker.ts`). Found then, Vite would
      // optimize it mid-session and reload the page, which then loads a
      // second copy of React ("Invalid hook call"): optimize it up front.
      include: ["pdfjs-dist", "pdfjs-dist/build/pdf.worker.mjs"],
    },
    build: {
      // Vite inlines small files as data: URLs, which the policy blocks for
      // fonts. The window loads from disk, so separate files cost nothing.
      assetsInlineLimit: 0,
      sourcemap,
      rolldownOptions: {
        input: {
          index: resolve(import.meta.dirname, "src/renderer/index.html"),
          // Presenter view's windows: a page apart from the app's (see `main/slidesPresenter`).
          present: resolve(import.meta.dirname, "src/renderer/present.html"),
          // Draws a whiteboard for an agent, hidden (see `main/studio/studioBoardPreview.ts`).
          boardPreview: resolve(import.meta.dirname, "src/renderer/board-preview.html"),
        },
      },
    },
  },
});
