/**
 * Checks a packaged app that `pnpm --filter @zeke/desktop dist` (or
 * `dist:dir`) built, without starting it:
 *
 * - `Info.plist` names the bundle id of `electron-builder.ts`, the version
 *   of `package.json` and the installed link scheme, not the development
 *   one, and carries the archive's hash for the integrity fuse.
 * - The `package.json` inside `app.asar` has `productName` set to the
 *   installed name, which Electron names the data folder, the
 *   single-instance lock and the Keychain item after.
 * - `app.asar` holds the main process, the runner, the preload and the
 *   window's page; nothing but `out/` and `package.json`; and no source
 *   map, TypeScript or `.env` file in `out/`.
 * - The main process holds the production server's address.
 * - Every Electron fuse `electron-builder.ts` sets is set so in the binary.
 *
 * Run it with one or more `.app` folders, for example
 * `node scripts/packaged-app-check.mjs dist/mac-arm64/Zeke.app`. It exits
 * non-zero when any check fails. It reads the bundle with the libraries
 * electron-builder itself uses (`@electron/asar`, `@electron/fuses`,
 * `plist`), so it runs on macOS and Linux, and imports the settings it
 * checks against, which Node reads as TypeScript.
 */
import { extractFile, listPackage, statFile } from "@electron/asar";
import { FuseV1Options, FuseVersion, getCurrentFuseWire } from "@electron/fuses";
import { desktopLinkScheme } from "@zeke/shared/desktopSignIn";
import { readFileSync } from "node:fs";
import path from "node:path";
import plist from "plist";
import packagerConfig from "../electron-builder.ts";
import packageJson from "../package.json" with { type: "json" };
import { installedAppName } from "../src/main/appIdentity.ts";
import { installedServerAddress } from "../src/main/accounts/serverAddress.ts";

/** The files the app cannot start without. */
const requiredFiles = [
  "package.json",
  "out/main/index.js",
  "out/main/runner.js",
  "out/preload/index.cjs",
  "out/renderer/index.html",
];

/**
 * Why a file in the archive must not ship, or `undefined` if it may.
 *
 * @param {string} file
 */
const forbiddenReason = (file) => {
  if (file === "package.json") return undefined;
  if (!file.startsWith("out/")) return "is outside out/";
  if (file.endsWith(".map")) return "is a source map";
  if (/\.(ts|tsx|mts|cts)$/.test(file)) return "is TypeScript";
  if (file.split("/").some((part) => part.startsWith(".env"))) return "is an environment file";
  return undefined;
};

/**
 * The value under `key` when `value` is an object that has it, else
 * `undefined`: how the `Info.plist` and `package.json` read here are taken
 * apart, so a wrong shape fails a check rather than the script.
 *
 * @param {unknown} value
 * @param {string} key
 * @returns {unknown}
 */
const field = (value, key) =>
  typeof value === "object" && value !== null && key in value ? Reflect.get(value, key) : undefined;

/**
 * `value` when it is an array, else an empty one.
 *
 * @param {unknown} value
 * @returns {Array<unknown>}
 */
const listOf = (value) => (Array.isArray(value) ? value : []);

/**
 * The byte `@electron/fuses` reads for a fuse in each state.
 *
 * @param {boolean} enabled
 */
const fuseByte = (enabled) => (enabled ? "1" : "0").charCodeAt(0);

/**
 * A fuse's place on the wire, from its name in `electronFuses`, which is
 * the name of `FuseV1Options` with a lowercase first letter (as
 * electron-builder maps them).
 *
 * @param {string} name
 * @returns {number | undefined}
 */
const fuseIndex = (name) => {
  /** @type {Record<string, number | string>} */
  const options = FuseV1Options;
  const index = options[name.charAt(0).toUpperCase() + name.slice(1)];
  return typeof index === "number" ? index : undefined;
};

/**
 * Checks one `.app`; returns the failures.
 *
 * @param {string} appPath
 */
const checkApp = async (appPath) => {
  /** @type {Array<string>} */
  const failures = [];
  /** @param {boolean} condition @param {string} what */
  const check = (condition, what) => {
    console.log(`  ${condition ? "ok" : "FAILED"}: ${what}`);
    if (!condition) failures.push(what);
  };

  /** @type {unknown} */
  const info = plist.parse(readFileSync(path.join(appPath, "Contents", "Info.plist"), "utf8"));
  const schemes = listOf(field(info, "CFBundleURLTypes")).flatMap((type) =>
    listOf(field(type, "CFBundleURLSchemes")),
  );
  const bundleId = field(info, "CFBundleIdentifier");
  const version = field(info, "CFBundleShortVersionString");
  check(
    bundleId === packagerConfig.appId,
    `bundle id is ${packagerConfig.appId} (${String(bundleId)})`,
  );
  check(version === packageJson.version, `version is ${packageJson.version} (${String(version)})`);
  check(
    schemes.includes(desktopLinkScheme.installed),
    `claims ${desktopLinkScheme.installed}:// links`,
  );
  check(
    !schemes.includes(desktopLinkScheme.development),
    `does not claim ${desktopLinkScheme.development}:// links`,
  );
  check(
    typeof field(field(field(info, "ElectronAsarIntegrity"), "Resources/app.asar"), "hash") ===
      "string",
    "Info.plist holds the hash of Resources/app.asar",
  );

  const wire = await getCurrentFuseWire(appPath);
  check(wire.version === FuseVersion.V1, `Electron's fuse wire is version 1 (${wire.version})`);
  for (const [name, enabled] of Object.entries(packagerConfig.electronFuses ?? {})) {
    const index = fuseIndex(name);
    check(
      index !== undefined && wire[index] === fuseByte(enabled === true),
      `the ${name} fuse is ${enabled === true ? "on" : "off"}`,
    );
  }

  const asarPath = path.join(appPath, "Contents", "Resources", "app.asar");
  // `listPackage` lists folders too, each path from the root: `/out/main`.
  const files = listPackage(asarPath, { isPack: false })
    .map((entry) => entry.slice(1))
    .filter((entry) => !("files" in statFile(asarPath, entry)));
  for (const file of requiredFiles) {
    check(files.includes(file), `app.asar holds ${file}`);
  }
  const forbidden = files.flatMap((file) => {
    const reason = forbiddenReason(file);
    return reason === undefined ? [] : [`${file} ${reason}`];
  });
  check(
    forbidden.length === 0,
    `app.asar holds nothing that should not ship${forbidden.length === 0 ? "" : `: ${forbidden.join(", ")}`}`,
  );
  /** @param {string} file */
  const text = (file) => extractFile(asarPath, file).toString("utf8");
  /** @type {unknown} */
  const manifest = JSON.parse(text("package.json"));
  const productName = field(manifest, "productName");
  check(
    productName === installedAppName,
    `app.asar's package.json names the app ${installedAppName} (${String(productName)})`,
  );
  check(
    files.some(
      (file) => file.startsWith("out/main/") && text(file).includes(installedServerAddress),
    ),
    `the main process talks to ${installedServerAddress}`,
  );
  console.log(`  app.asar: ${files.length} files`);
  return failures;
};

const appPaths = process.argv.slice(2);
if (appPaths.length === 0) {
  console.error("Usage: node scripts/packaged-app-check.mjs <path to Zeke.app> [...]");
  process.exit(2);
}
let failed = false;
for (const appPath of appPaths) {
  console.log(`\nChecking ${appPath}:`);
  if ((await checkApp(appPath)).length > 0) failed = true;
}
if (failed) {
  console.error("\nPackaged app check failed.");
  process.exit(1);
}
console.log("\nPackaged app check passed.");
