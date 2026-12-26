// Builds the app's two WebView pages, the doc editor (`editor-web/src/main.tsx`)
// and the whiteboard (`editor-web/src/boardMain.tsx`), each into one
// self-contained HTML document, its script, styles and fonts inline, and
// writes it as a JavaScript module whose default export is that HTML, which
// Metro serves by a virtual name (metro.config.js). Nothing on a page loads
// from the network: its Content-Security-Policy refuses every request, and
// runs only the page's own script, named by its SHA-256.
//
// Synchronous (`buildSync`), so Metro's config builds it before it starts,
// on a fresh checkout, in `expo export`, in Xcode and on EAS alike. Run it
// again (restart Metro) after changing `editor-web/`, `@zeke/doc-editor` or
// `@zeke/board-editor`.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const mobileRoot = path.resolve(__dirname, "..");

/** Each page by the name the app imports it by: its entry, and the module it is written as. */
const pages = {
  "virtual:doc-editor-html": {
    entry: path.join(__dirname, "src/main.tsx"),
    htmlPath: path.join(mobileRoot, "out/doc-editor/editorHtml.js"),
  },
  "virtual:board-editor-html": {
    entry: path.join(__dirname, "src/boardMain.tsx"),
    htmlPath: path.join(mobileRoot, "out/board-editor/editorHtml.js"),
  },
};

// Every copy of these resolves from apps/mobile, so the page holds one
// React (the app's 19.3.0, matching its react-dom) and one Yjs, however
// `@zeke/doc-editor` and Tiptap would resolve them on their own.
const singletons = ["react", "react-dom", "yjs"];

/**
 * The page's policy: nothing loads, no form or `<base>` goes anywhere,
 * and the one script that runs is the one whose SHA-256 is `scriptHash`.
 * @param {string} scriptHash
 */
const contentSecurityPolicyOf = (scriptHash) =>
  [
    "default-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    `script-src 'sha256-${scriptHash}'`,
    "style-src 'unsafe-inline'",
    "img-src data:",
    "font-src data:",
  ].join("; ");

/**
 * `text` placed inside a `<style>` element, unable to close it early.
 * @param {string} text
 */
const inlinedStyle = (text) => text.replace(/<\/style/gi, "<\\/style");

/**
 * `text` placed inside a `<script>` element: unable to close it early
 * (`</script`), or to put the HTML parser in the escaped states where a
 * `</script>` no longer closes it (`<!--`, `<script`). Each `<` of those
 * becomes `\x3C`, the same character in a string, a template or a regular
 * expression, where esbuild's output holds them.
 * @param {string} text
 */
const inlinedScript = (text) => text.replace(/<(?=!--|\/?script)/gi, "\\x3C");

/**
 * The page of `entry` as one HTML string.
 * @param {string} entry
 */
const buildPage = (entry) => {
  const result = esbuild.buildSync({
    entryPoints: [entry],
    absWorkingDir: mobileRoot,
    bundle: true,
    write: false,
    // Never written: it only names the stylesheet beside the script.
    outdir: path.join(mobileRoot, "out/editor-assets"),
    format: "iife",
    platform: "browser",
    // WKWebView on the iOS versions the app supports runs far beyond this.
    target: "es2022",
    minify: true,
    legalComments: "none",
    jsx: "automatic",
    loader: { ".woff2": "dataurl" },
    define: { "process.env.NODE_ENV": '"production"' },
    alias: Object.fromEntries(singletons.map((name) => [name, name])),
    logLevel: "silent",
  });
  const script = result.outputFiles.find((file) => file.path.endsWith(".js"));
  const styles = result.outputFiles.find((file) => file.path.endsWith(".css"));
  if (script === undefined || styles === undefined) {
    throw new Error("A WebView page built without its script or its styles.");
  }
  const scriptText = inlinedScript(script.text);
  // The hash of the `<script>` element's exact text, as UTF-8.
  const scriptHash = crypto.createHash("sha256").update(scriptText, "utf8").digest("base64");
  return [
    "<!DOCTYPE html>",
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">',
    `<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicyOf(scriptHash)}">`,
    `<style>${inlinedStyle(styles.text)}</style>`,
    '</head><body><div id="root"></div>',
    `<script>${scriptText}</script>`,
    "</body></html>",
  ].join("");
};

/**
 * Builds the page the app imports as `name` and writes its module; answers the file's path.
 * @param {keyof typeof pages} name
 */
const buildEditorHtml = (name) => {
  const { entry, htmlPath } = pages[name];
  const html = buildPage(entry);
  fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
  // Every character past ASCII as a `\u` escape: the same string, but Hermes
  // stores an ASCII string one byte a character instead of two.
  const literal = JSON.stringify(html).replace(
    /[\u007f-\uffff]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  const source = `// Generated by editor-web/build.js. Do not edit.\nexport default ${literal};\n`;
  // Written only when it changed, so Metro's watcher does not reload for nothing.
  const before = fs.existsSync(htmlPath) ? fs.readFileSync(htmlPath, "utf8") : "";
  if (before !== source) {
    fs.writeFileSync(htmlPath, source);
  }
  return htmlPath;
};

/** The names the app imports its pages by. */
const editorPageNames = /** @type {const} */ ([
  "virtual:doc-editor-html",
  "virtual:board-editor-html",
]);

module.exports = { buildEditorHtml, editorPageNames };
