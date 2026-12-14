import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { defineConfig } from "vitest/config";

// The tests import only plain TypeScript (`src/lib`, `src/state`), never
// React Native, so they run on Node. The test files of a worker share one
// module graph (`isolate: false`): no test here mocks a module, and only
// the doc editor page's test, in its own jsdom environment, sets globals
// (the WebView's bridge).
//
// `virtual:doc-editor-html` is the page Metro serves (`metro.config.js`).
// Built lazily on first import so non-editor test runs skip esbuild.
const virtualEditorHtmlId = "virtual:doc-editor-html";
const resolvedEditorHtmlId = `\0${virtualEditorHtmlId}`;

const loadEditorHtml = (): string => {
  // Required, not imported: Vite's config loader would bundle esbuild into it.
  const build: unknown = createRequire(import.meta.url)("./editor-web/build.js");
  const buildEditorHtml: unknown = Reflect.get(Object(build), "buildEditorHtml");
  if (typeof buildEditorHtml !== "function") {
    throw new Error("editor-web/build.js exports no buildEditorHtml.");
  }
  const editorHtmlPath: unknown = Reflect.apply(buildEditorHtml, undefined, []);
  if (typeof editorHtmlPath !== "string") {
    throw new Error("buildEditorHtml returned no path.");
  }
  return readFileSync(editorHtmlPath, "utf8");
};

let cachedEditorHtml: string | undefined;

export default defineConfig({
  plugins: [
    {
      name: "zeke-doc-editor-html",
      resolveId(id) {
        return id === virtualEditorHtmlId ? resolvedEditorHtmlId : undefined;
      },
      load(id) {
        if (id !== resolvedEditorHtmlId) return undefined;
        cachedEditorHtml ??= loadEditorHtml();
        return cachedEditorHtml;
      },
    },
  ],
  test: {
    isolate: false,
    include: ["test/**/*.test.ts"],
  },
});
