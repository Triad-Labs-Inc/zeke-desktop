// Metro in the pnpm workspace. pnpm links every package into the root
// `node_modules/.pnpm`, and `@zeke/shared` and `@zeke/doc-sync` are
// workspace packages served as TypeScript source, so Metro must watch them
// too. Only those: watching the whole repository would crawl the desktop
// app and the server too.
const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, "../..");

const config = getDefaultConfig(projectRoot);

config.watchFolders = [
  path.resolve(workspaceRoot, "node_modules"),
  path.resolve(workspaceRoot, "packages/shared"),
  path.resolve(workspaceRoot, "packages/doc-sync"),
];
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, "node_modules"),
  path.resolve(workspaceRoot, "node_modules"),
];
// `@zeke/shared` names its modules in `exports` only.
config.resolver.unstable_enablePackageExports = true;

// lib0's `react-native` build of `lib0/webcrypto` (used by Yjs) loads
// `isomorphic-webcrypto`, which is not installed; Yjs only needs
// `getRandomValues`, which the shim takes from `expo-crypto`.
const lib0Webcrypto = path.resolve(projectRoot, "src/platform/lib0Webcrypto.ts");
/**
 * Typed for the type-aware lint: Metro's `context.resolveRequest` is its default resolver.
 * @param {{ readonly resolveRequest: (context: unknown, moduleName: string, platform: string | null) => unknown }} context
 * @param {string} moduleName
 * @param {string | null} platform
 */
config.resolver.resolveRequest = (context, moduleName, platform) =>
  moduleName === "lib0/webcrypto"
    ? { type: "sourceFile", filePath: lib0Webcrypto }
    : context.resolveRequest(context, moduleName, platform);

module.exports = config;
