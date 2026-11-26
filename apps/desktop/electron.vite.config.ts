import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";
import { resolve } from "node:path";
import type { Plugin } from "vite";

// Workspace packages ship TypeScript source, so they are bundled rather than
// left as runtime imports like other dependencies.
const bundledWorkspacePackages = ["@zeke/shared"];

// ui-sdk adds a small <style> element at runtime, hence 'unsafe-inline' for
// styles only. Scripts stay 'self'.
const contentSecurityPolicy =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:";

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

export default defineConfig({
  main: {
    build: {
      externalizeDeps: { exclude: bundledWorkspacePackages },
      rolldownOptions: {
        input: {
          index: resolve(import.meta.dirname, "src/main/index.ts"),
          runner: resolve(import.meta.dirname, "src/runner/index.ts"),
        },
      },
    },
  },
  preload: {
    build: {
      externalizeDeps: { exclude: bundledWorkspacePackages },
      rolldownOptions: {
        // A sandboxed preload script must be CommonJS.
        output: { format: "cjs", entryFileNames: "[name].cjs" },
      },
    },
  },
  renderer: {
    plugins: [react(), tailwindcss(), contentSecurityPolicyForBuild()],
    build: {
      // Vite inlines small files as data: URLs, which the policy blocks for
      // fonts. The window loads from disk, so separate files cost nothing.
      assetsInlineLimit: 0,
    },
  },
});
