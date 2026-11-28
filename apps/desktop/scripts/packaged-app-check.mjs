/**
 * Checks a packaged app that `pnpm --filter @zeke/desktop dist` (or
 * `dist:dir`) built, without starting it:
 *
 * - `Info.plist` names the bundle id of `electron-builder.ts`, the version
 *   of `package.json`, and the installed link scheme, not the development
 *   one.
 * - `app.asar` holds the main process, the runner, the preload and the
 *   window's page; nothing outside `out/` but `package.json`; and no
 *   `node_modules`, source map, TypeScript, test or `.env` file.
 * - The main process holds the production server's address.
 * - Electron's fuses are as `electron-builder.ts` sets them.
 *
 * Run it with one or more `.app` folders, for example
 * `node scripts/packaged-app-check.mjs dist/mac-arm64/Zeke.app`. It exits
 * non-zero when any check fails. Plain Node with no dependency, so it runs
 * on macOS and Linux; it imports the settings it checks against, which
 * Node reads as TypeScript.
 */
import { desktopLinkScheme } from "@zeke/shared/desktopSignIn";
import { execFileSync } from "node:child_process";
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import path from "node:path";
import packagerConfig from "../electron-builder.ts";
import packageJson from "../package.json" with { type: "json" };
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
 * What must never be packaged, as a reason for each path that matches.
 *
 * @param {string} file
 */
const forbiddenReason = (file) => {
  const parts = file.split("/");
  if (parts.includes("node_modules")) return "is in node_modules";
  if (parts.includes("test")) return "is a test";
  if (file.endsWith(".map")) return "is a source map";
  if (/\.(ts|tsx|mts|cts)$/.test(file)) return "is TypeScript";
  if (parts.some((part) => part.startsWith(".env"))) return "is an environment file";
  if (file !== "package.json" && parts[0] !== "out") return "is outside out/";
  return undefined;
};

/**
 * The `Info.plist`, as XML text. electron-builder writes XML; `plutil`
 * (macOS only) turns a binary one into XML, should one ever appear.
 *
 * @param {string} plistPath
 */
const readPlistXml = (plistPath) => {
  const bytes = readFileSync(plistPath);
  return bytes.subarray(0, 6).toString("latin1") === "bplist"
    ? execFileSync("plutil", ["-convert", "xml1", "-o", "-", plistPath], { encoding: "utf8" })
    : bytes.toString("utf8");
};

/**
 * The string value of a top-level key; enough for the plain keys checked here.
 *
 * @param {string} xml
 * @param {string} key
 */
const plistString = (xml, key) =>
  new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(xml)?.[1];

/** @param {string} xml */
const plistUrlSchemes = (xml) =>
  [...xml.matchAll(/<key>CFBundleURLSchemes<\/key>\s*<array>([\s\S]*?)<\/array>/g)].flatMap(
    ([, array]) => [...(array ?? "").matchAll(/<string>([^<]*)<\/string>/g)].map(([, s]) => s),
  );

/**
 * An entry of an asar archive's index: a folder has `files`; a file has its
 * `size` and, unless it was left outside the archive, its `offset`.
 *
 * @typedef {{ files?: Record<string, AsarEntry>; offset?: string; size?: number }} AsarEntry
 */

/**
 * Whether a parsed index is an asar folder. Its entries are taken as
 * electron-builder wrote them; a wrong shape fails a check.
 *
 * @param {unknown} value
 * @returns {value is { files: Record<string, AsarEntry> }}
 */
const isAsarFolder = (value) =>
  typeof value === "object" &&
  value !== null &&
  "files" in value &&
  typeof value.files === "object" &&
  value.files !== null;

/**
 * Reads an asar archive's index and its files' contents. The format: a
 * 16-byte prefix whose bytes 12 to 15 give the length of the JSON index
 * that follows it; files start after the index, at offset 8 plus the
 * size in bytes 4 to 7, each at its own `offset` from there.
 *
 * @param {string} asarPath
 */
const openAsar = (asarPath) => {
  const descriptor = openSync(asarPath, "r");
  /** @param {number} position @param {number} length */
  const read = (position, length) => {
    const buffer = Buffer.alloc(length);
    readSync(descriptor, buffer, 0, length, position);
    return buffer;
  };
  const prefix = read(0, 16);
  const filesStart = 8 + prefix.readUInt32LE(4);
  /** @type {unknown} */
  const index = JSON.parse(read(16, prefix.readUInt32LE(12)).toString("utf8"));
  if (!isAsarFolder(index)) {
    throw new Error(`${asarPath} has no index of files.`);
  }

  /** @type {Map<string, AsarEntry>} */
  const files = new Map();
  /** @param {Record<string, AsarEntry>} entries @param {string} folder */
  const walk = (entries, folder) => {
    for (const [name, entry] of Object.entries(entries)) {
      const file = folder === "" ? name : `${folder}/${name}`;
      if (entry.files !== undefined) walk(entry.files, file);
      else files.set(file, entry);
    }
  };
  walk(index.files, "");

  return {
    files: [...files.keys()],
    /** @param {string} file */
    text: (file) => {
      const entry = files.get(file);
      if (entry?.offset === undefined || entry.size === undefined) return "";
      return read(filesStart + Number(entry.offset), entry.size).toString("utf8");
    },
    close: () => closeSync(descriptor),
  };
};

/**
 * Each fuse's place on Electron's fuse wire, version 1, by its name in
 * `electronFuses` (https://github.com/electron/fuses).
 */
const fuseIndex = new Map([
  ["runAsNode", 0],
  ["enableCookieEncryption", 1],
  ["enableNodeOptionsEnvironmentVariable", 2],
  ["enableNodeCliInspectArguments", 3],
  ["enableEmbeddedAsarIntegrityValidation", 4],
  ["onlyLoadAppFromAsar", 5],
  ["loadBrowserProcessSpecificV8Snapshot", 6],
  ["grantFileProtocolExtraPrivileges", 7],
]);

/**
 * The fuse wire of the app's Electron framework: after a fixed sentinel, a
 * version byte, a length byte, then one byte per fuse, "0" for off and
 * "1" for on.
 *
 * @param {string} appPath
 */
const readFuseWire = (appPath) => {
  const framework = readFileSync(
    path.join(appPath, "Contents/Frameworks/Electron Framework.framework/Electron Framework"),
  );
  const sentinel = "dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX";
  const start = framework.indexOf(sentinel);
  if (start === -1) return { version: undefined, fuses: "" };
  const wire = start + sentinel.length;
  const length = framework[wire + 1] ?? 0;
  return {
    version: framework[wire],
    fuses: framework.subarray(wire + 2, wire + 2 + length).toString("latin1"),
  };
};

/**
 * Checks one `.app`; returns the failures.
 *
 * @param {string} appPath
 */
const checkApp = (appPath) => {
  /** @type {Array<string>} */
  const failures = [];
  /** @param {boolean} condition @param {string} what */
  const check = (condition, what) => {
    console.log(`  ${condition ? "ok" : "FAILED"}: ${what}`);
    if (!condition) failures.push(what);
  };

  const plist = readPlistXml(path.join(appPath, "Contents", "Info.plist"));
  const bundleId = plistString(plist, "CFBundleIdentifier");
  const version = plistString(plist, "CFBundleShortVersionString");
  const schemes = plistUrlSchemes(plist);
  check(bundleId === packagerConfig.appId, `bundle id is ${packagerConfig.appId} (${bundleId})`);
  check(version === packageJson.version, `version is ${packageJson.version} (${version})`);
  check(
    schemes.includes(desktopLinkScheme.installed),
    `claims ${desktopLinkScheme.installed}:// links`,
  );
  check(
    !schemes.includes(desktopLinkScheme.development),
    `does not claim ${desktopLinkScheme.development}:// links`,
  );

  const fuseWire = readFuseWire(appPath);
  check(fuseWire.version === 1, `Electron's fuse wire is version 1 (${fuseWire.version})`);
  for (const [name, enabled] of Object.entries(packagerConfig.electronFuses ?? {})) {
    const index = fuseIndex.get(name);
    const state = enabled === true ? "1" : "0";
    check(
      index !== undefined && fuseWire.fuses[index] === state,
      `the ${name} fuse is ${enabled === true ? "on" : "off"}`,
    );
  }

  const asar = openAsar(path.join(appPath, "Contents", "Resources", "app.asar"));
  try {
    for (const file of requiredFiles) {
      check(asar.files.includes(file), `app.asar holds ${file}`);
    }
    const forbidden = asar.files.flatMap((file) => {
      const reason = forbiddenReason(file);
      return reason === undefined ? [] : [`${file} ${reason}`];
    });
    check(
      forbidden.length === 0,
      `app.asar holds nothing else that should not ship${forbidden.length === 0 ? "" : `: ${forbidden.join(", ")}`}`,
    );
    const mainFiles = asar.files.filter((file) => file.startsWith("out/main/"));
    check(
      mainFiles.some((file) => asar.text(file).includes(installedServerAddress)),
      `the main process talks to ${installedServerAddress}`,
    );
    console.log(`  app.asar: ${asar.files.length} files`);
  } finally {
    asar.close();
  }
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
  if (checkApp(appPath).length > 0) failed = true;
}
if (failed) {
  console.error("\nPackaged app check failed.");
  process.exit(1);
}
console.log("\nPackaged app check passed.");
