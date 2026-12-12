/**
 * The doc editor's WebView page as one self-contained HTML document,
 * built from `editor-web/` by `editor-web/build.js` when Metro starts
 * (`metro.config.js` resolves this name to the file it writes; Vitest
 * aliases it in `vitest.config.mts`).
 */
declare module "virtual:doc-editor-html" {
  const editorHtml: string;
  export default editorHtml;
}
