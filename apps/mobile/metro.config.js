// Metro in the pnpm workspace. pnpm links every package into the root
// `node_modules/.pnpm`, and `@zeke/shared`, `@zeke/doc-sync`, `@zeke/doc-format`
// and what `@zeke/board-editor` has for a card's content are workspace packages served as TypeScript source, so Metro must watch them
// too. Only those: watching the whole repository would crawl the desktop
// app and the server too.
const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, "../..");

// With PostHog's upload credentials (an EAS release build, as `uploadsPostHogSourceMaps`
// in app.config.ts decides), the bundle gets the debug ids its uploaded
// source maps are matched by. Without them it is Expo's config as it is.
const uploadsPostHogSourceMaps = [
  "EXPO_PUBLIC_POSTHOG_TOKEN",
  "HOG_PERSONAL_API_KEY",
  "HOG_PROJECT_ID",
].every((name) => (process.env[name] ?? "").trim() !== "");

const config = uploadsPostHogSourceMaps
  ? require("posthog-react-native/metro").getPostHogExpoConfig(projectRoot)
  : getDefaultConfig(projectRoot);

config.watchFolders = [
  path.resolve(workspaceRoot, "node_modules"),
  path.resolve(workspaceRoot, "packages/shared"),
  path.resolve(workspaceRoot, "packages/doc-sync"),
  path.resolve(workspaceRoot, "packages/doc-format"),
  path.resolve(workspaceRoot, "packages/board-editor"),
];
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, "node_modules"),
  path.resolve(workspaceRoot, "node_modules"),
];
// `@zeke/shared` names its modules in `exports` only.
config.resolver.unstable_enablePackageExports = true;

// The WebView pages of the doc editor and the whiteboard (`editor-web/`),
// each built into one HTML string before Metro starts, on every machine that
// bundles the app: a fresh checkout, `expo export`, Xcode and EAS.
const { buildEditorHtml, editorPageNames } = require("./editor-web/build.js");

// lib0's `react-native` build of `lib0/webcrypto` (used by Yjs) loads
// `isomorphic-webcrypto`, which is not installed; Yjs only needs
// `getRandomValues`, which the shim takes from `expo-crypto`.
const lib0Webcrypto = path.resolve(projectRoot, "src/platform/lib0Webcrypto.ts");

/** Modules Metro takes from these files instead of resolving them. */
const sourceFiles = new Map([["lib0/webcrypto", lib0Webcrypto]]);
for (const name of editorPageNames) {
  sourceFiles.set(name, buildEditorHtml(name));
}

/**
 * Typed for the type-aware lint: Metro's `context.resolveRequest` is its default resolver.
 * @param {{ readonly resolveRequest: (context: unknown, moduleName: string, platform: string | null) => unknown }} context
 * @param {string} moduleName
 * @param {string | null} platform
 */
config.resolver.resolveRequest = (context, moduleName, platform) => {
  const filePath = sourceFiles.get(moduleName);
  return filePath === undefined
    ? context.resolveRequest(context, moduleName, platform)
    : { type: "sourceFile", filePath };
};

module.exports = config;
