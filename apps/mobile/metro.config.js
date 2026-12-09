// Metro in the pnpm workspace. pnpm links every package into the root
// `node_modules/.pnpm`, and `@zeke/shared` is a workspace package served as
// TypeScript source, so Metro must watch both. Only those two: watching the
// whole repository would crawl the desktop app and the server too.
const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, "../..");

const config = getDefaultConfig(projectRoot);

config.watchFolders = [
  path.resolve(workspaceRoot, "node_modules"),
  path.resolve(workspaceRoot, "packages/shared"),
];
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, "node_modules"),
  path.resolve(workspaceRoot, "node_modules"),
];
// `@zeke/shared` names its modules in `exports` only.
config.resolver.unstable_enablePackageExports = true;

module.exports = config;
