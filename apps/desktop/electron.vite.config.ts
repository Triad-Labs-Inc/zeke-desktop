import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";
import { copyFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import type { Plugin } from "vite";

// ui-sdk adds a small <style> element at runtime, hence 'unsafe-inline' for
// styles only. Scripts stay 'self'. Images may be `blob:`: the message box
// draws an attached image from an object URL of its own bytes
// (`attachments-provider.tsx`), never a remote address. `zeke-file:` is the
// main process's own scheme for the pictures of message files
// (`messageFileUrls.ts`), which fetches them with the account's token: the
// page never reaches the server. Videos and sounds play from the same scheme
// (`zeke-file://media/…`), the only `media-src` besides `blob:`, which the
// message box uses to read a video's poster and length from the person's own
// file before it is sent; nothing else may play. Workers may start only
// from `blob:`: the PDF worker (`lib/pdf.ts`), built inline so it takes this
// policy, whose `script-src 'self'` then holds inside it.
const contentSecurityPolicy =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: zeke-file:; media-src blob: zeke-file:; worker-src blob:";

/**
 * Adds the Content Security Policy to the built window only. In development,
 * React Fast Refresh injects an inline script and Vite opens a websocket,
 * which this policy would block.
 */
function contentSecurityPolicyForBuild(): Plugin {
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

// The main process, the runner and the preload bundle every dependency
// (`externalizeDeps: false`); only Node's built-ins and `electron` stay
// imports. So the packaged app holds `out/` and no `node_modules`, and
// workspace packages, which ship TypeScript source, are compiled in.
export default defineConfig({
  main: {
    plugins: [copyIronCalcWasmForMain()],
    build: {
      externalizeDeps: false,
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
    build: {
      externalizeDeps: false,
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
    plugins: [react(), tailwindcss(), contentSecurityPolicyForBuild()],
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
      rolldownOptions: {
        input: {
          index: resolve(import.meta.dirname, "src/renderer/index.html"),
          // Presenter view's windows: a page apart from the app's (see `main/slidesPresenter`).
          present: resolve(import.meta.dirname, "src/renderer/present.html"),
        },
      },
    },
  },
});
