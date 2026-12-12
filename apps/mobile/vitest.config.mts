import { createRequire } from "node:module";
import { defineConfig } from "vitest/config";

// The tests import only plain TypeScript (`src/lib`, `src/state`), never
// React Native, so they run on Node. The test files of a worker share one
// module graph (`isolate: false`): no test here mocks a module, and only
// the doc editor page's test, in its own jsdom environment, sets globals
// (the WebView's bridge).
//
// `virtual:doc-editor-html` is the page Metro serves (`metro.config.js`):
// `test/buildEditorHtml.ts` builds it before the tests, as Metro does, and
// the page's test runs that very bundle.
// Required, not imported: Vite's config loader would bundle esbuild into it.
const build: unknown = createRequire(import.meta.url)("./editor-web/build.js");
const editorHtmlPath: unknown = Reflect.get(Object(build), "editorHtmlPath");
if (typeof editorHtmlPath !== "string") {
  throw new Error("editor-web/build.js names no editorHtmlPath.");
}

export default defineConfig({
  resolve: { alias: { "virtual:doc-editor-html": editorHtmlPath } },
  test: {
    isolate: false,
    include: ["test/**/*.test.ts"],
    globalSetup: ["test/buildEditorHtml.ts"],
  },
});
