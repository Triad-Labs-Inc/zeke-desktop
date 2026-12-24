import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

// The tests import only plain TypeScript (`src/lib`, `src/state`), never
// React Native, so they run on Node. The test files of a worker share one
// module graph (`isolate: false`): no test here mocks a module, and only
// the doc editor page's test, in its own jsdom environment, sets globals
// (the WebView's bridge). The board page's tests stub what jsdom lacks, so
// they stay isolated (`isolatedTests`).
//
// `virtual:doc-editor-html` and `virtual:board-editor-html` are the pages Metro
// serves (`metro.config.js`). Each is built lazily on first import, so other
// test runs skip esbuild.
const virtualPage = /^virtual:(?:doc|board)-editor-html$/;

const loadEditorHtml = (name: string): string => {
  // Required, not imported: Vite's config loader would bundle esbuild into it.
  const build: unknown = createRequire(import.meta.url)("./editor-web/build.js");
  const buildEditorHtml: unknown = Reflect.get(Object(build), "buildEditorHtml");
  if (typeof buildEditorHtml !== "function") {
    throw new Error("editor-web/build.js exports no buildEditorHtml.");
  }
  const editorHtmlPath: unknown = Reflect.apply(buildEditorHtml, undefined, [name]);
  if (typeof editorHtmlPath !== "string") {
    throw new Error("buildEditorHtml returned no path.");
  }
  return readFileSync(editorHtmlPath, "utf8");
};

const isolatedTests = ["test/boardCardsPhone.test.ts", "test/boardPhone.test.ts"];

const editorHtmls = new Map<string, string>();

export default defineConfig({
  plugins: [
    {
      name: "zeke-editor-html",
      resolveId(id) {
        return virtualPage.test(id) ? `\0${id}` : undefined;
      },
      load(id) {
        const name = id.slice(1);
        if (!id.startsWith("\0") || !virtualPage.test(name)) return undefined;
        const html = editorHtmls.get(name) ?? loadEditorHtml(name);
        editorHtmls.set(name, html);
        return html;
      },
    },
  ],
  // One React and one Yjs, as `editor-web/build.js` bundles its pages.
  resolve: { dedupe: ["react", "react-dom", "yjs"] },
  test: {
    maxWorkers: Math.min(3, Math.max(2, availableParallelism() - 1)),
    projects: [
      {
        extends: true,
        test: {
          name: "shared",
          include: ["test/**/*.test.ts"],
          exclude: isolatedTests,
          isolate: false,
        },
      },
      { extends: true, test: { name: "isolated", include: isolatedTests, isolate: true } },
    ],
  },
});
