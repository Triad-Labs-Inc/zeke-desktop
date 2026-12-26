/**
 * Checks a packaged app that `pnpm --filter @zeke/desktop dist` (or
 * `dist:dir`) built, without starting it:
 *
 * - `Info.plist` names the bundle id of `electron-builder.ts`, the version
 *   of `package.json` and the installed link scheme, not the development
 *   one, carries the hash of `app.asar`'s header that the integrity fuse
 *   compares at start-up, and sets `ElectronSquirrelPreventDowngrades`, so
 *   Squirrel.Mac refuses an update older than the running app.
 * - `Info.plist` names `icon.icns`, and `Resources/icon.icns` is byte for
 *   byte the `build/icon.icns` that `scripts/make-icon.ts` generated, so
 *   the bundle never ships Electron's own icon.
 * - The `package.json` inside `app.asar` has `productName` set to the
 *   installed name (see `installedAppName`).
 * - `app.asar` holds the main process, the runner, the preload and the
 *   window's page; nothing but `out/` and `package.json`; and no source
 *   map, TypeScript or `.env` file in `out/`.
 * - Resources holds the third-party notices, with json-render's licence in them.
 * - The main process holds the production server's address.
 * - Every Electron fuse `electron-builder.ts` sets is set so in the binary.
 * - Only a release build carries an update address: without `--signed`
 *   there is no `Resources/app-update.yml`; with it, that file sends
 *   electron-updater to the generic feed at `macUpdateFeedUrl`, and
 *   nowhere else.
 * - With `--signed`, for a release: the app is signed with a Developer ID
 *   Application certificate, with the hardened runtime, and its
 *   entitlements are exactly `build/entitlements.mac.plist`'s. This reads
 *   the signature with macOS's `codesign`; verifying it, Gatekeeper and the
 *   notarisation ticket are the release job's checks.
 *
 * Run it with one or more `.app` folders, for example
 * `node scripts/packaged-app-check.ts dist/mac-arm64/Zeke.app`, and
 * `--signed` before them for a release. It exits non-zero when any check
 * fails. Without `--signed` it reads the bundle with the libraries
 * electron-builder itself uses (`@electron/asar`, `@electron/fuses`,
 * `plist`), so it runs on macOS and Linux.
 */
import { extractFile, getRawHeader, listPackage, statFile } from "@electron/asar";
import { FuseV1Options, FuseVersion, getCurrentFuseWire } from "@electron/fuses";
// The states `getCurrentFuseWire` reads, which the package's index leaves out.
import { FuseState } from "@electron/fuses/dist/constants.js";
import { macUpdateFeedUrl } from "@zeke/shared/desktopDownloads";
import { desktopLinkScheme } from "@zeke/shared/desktopSignIn";
import { Schema } from "effect";
import type { Configuration } from "electron-builder";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import plist from "plist";
import { parse as parseYaml } from "yaml";
import { packagerConfigFor } from "../electron-builder.ts";
import packageJson from "../package.json" with { type: "json" };
import { installedServerAddress } from "../src/main/accounts/serverAddress.ts";
import { installedAppName } from "../src/main/appIdentity.ts";
import { thirdPartyNoticesFile } from "../src/thirdPartyNotices.ts";
import {
  forbiddenArchiveFileReason,
  forbiddenResourceFileReason,
  ironcalcWasmArchivePath,
  requiredArchiveFiles,
} from "./packaged-app-rules.ts";

/**
 * The settings every build shares. Signing is the only part that depends
 * on the environment, and `--signed` says which build this is.
 */
const packagerConfig = packagerConfigFor({});

const entitlementsFile = path.join(import.meta.dirname, "..", "build", "entitlements.mac.plist");

/** The icon `scripts/make-icon.ts` generated, which the bundle must hold. */
const iconFile = path.join(import.meta.dirname, "..", "build", "icon.icns");

/** WebAssembly binary magic header (`\0asm`). */
const wasmMagicHeader = Buffer.from([0x00, 0x61, 0x73, 0x6d]);

/** The archive's key in `ElectronAsarIntegrity`. */
const asarKey = "Resources/app.asar";

/** The fields of `Info.plist` this script reads; other fields are ignored. */
const InfoPlist = Schema.Struct({
  CFBundleIdentifier: Schema.String,
  CFBundleShortVersionString: Schema.String,
  CFBundleURLTypes: Schema.Array(
    Schema.Struct({ CFBundleURLSchemes: Schema.Array(Schema.String) }),
  ),
  ElectronAsarIntegrity: Schema.Record(
    Schema.String,
    Schema.Struct({ algorithm: Schema.String, hash: Schema.String }),
  ),
  ElectronSquirrelPreventDowngrades: Schema.optional(Schema.Boolean),
  CFBundleIconFile: Schema.optional(Schema.String),
});

/** The fields of `app-update.yml` this script reads; other fields are ignored. */
const UpdateSettings = Schema.Struct({ provider: Schema.String, url: Schema.String });

/** The field of the archive's `package.json` this script reads. */
const ArchiveManifest = Schema.Struct({ productName: Schema.optional(Schema.String) });

type FuseName = Exclude<
  keyof NonNullable<Configuration["electronFuses"]>,
  // electron-builder's option to re-sign, not a fuse.
  "resetAdHocDarwinSignature"
>;

/** Each fuse of `electronFuses`, by its place on Electron's fuse wire. */
const fuseWirePositions = {
  runAsNode: FuseV1Options.RunAsNode,
  enableCookieEncryption: FuseV1Options.EnableCookieEncryption,
  enableNodeOptionsEnvironmentVariable: FuseV1Options.EnableNodeOptionsEnvironmentVariable,
  enableNodeCliInspectArguments: FuseV1Options.EnableNodeCliInspectArguments,
  enableEmbeddedAsarIntegrityValidation: FuseV1Options.EnableEmbeddedAsarIntegrityValidation,
  onlyLoadAppFromAsar: FuseV1Options.OnlyLoadAppFromAsar,
  loadBrowserProcessSpecificV8Snapshot: FuseV1Options.LoadBrowserProcessSpecificV8Snapshot,
  grantFileProtocolExtraPrivileges: FuseV1Options.GrantFileProtocolExtraPrivileges,
} satisfies Record<FuseName, FuseV1Options>;

/** `Object.keys` types its keys as strings; these are the table's own. */
const isFuseName = (name: string): name is FuseName => Object.hasOwn(fuseWirePositions, name);

/** Lists every non-directory path under `rootDir`, relative with POSIX separators. */
const listRelativeFiles = (rootDir: string, prefix = ""): Array<string> => {
  const entries = readdirSync(rootDir, { withFileTypes: true });
  const results: Array<string> = [];
  for (const entry of entries) {
    const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      results.push(...listRelativeFiles(path.join(rootDir, entry.name), rel));
    } else {
      results.push(rel);
    }
  }
  return results;
};

/** What `codesign` prints about the app, run without a shell. */
const codesign = (args: Array<string>, appPath: string) => {
  const result = spawnSync("/usr/bin/codesign", [...args, appPath], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`codesign ${args.join(" ")} failed: ${result.stderr.trim()}`);
  }
  return result;
};

/** Checks the release signature of one `.app`, with `check`. */
const checkReleaseSignature = (appPath: string, check: (ok: boolean, what: string) => void) => {
  // `--display` writes the signature's details to standard error.
  const details = codesign(["--display", "--verbose=2"], appPath).stderr;
  const authority = /^Authority=(.*)$/m.exec(details)?.[1];
  check(
    authority?.startsWith("Developer ID Application: ") === true,
    `signed with a Developer ID Application certificate (${String(authority)})`,
  );
  const flags = /^CodeDirectory .*flags=0x[0-9a-f]+\(([^)]*)\)/m.exec(details)?.[1] ?? "";
  check(flags.split(",").includes("runtime"), `has the hardened runtime (flags: ${flags})`);
  const entitlements: unknown = plist.parse(
    codesign(["--display", "--entitlements", "-", "--xml"], appPath).stdout,
  );
  const expected: unknown = plist.parse(readFileSync(entitlementsFile, "utf8"));
  check(
    isDeepStrictEqual(entitlements, expected),
    `its entitlements are exactly build/entitlements.mac.plist's (${JSON.stringify(entitlements)})`,
  );
};

/** Checks one `.app`; returns whether every check passed. */
const checkApp = async (appPath: string, signed: boolean): Promise<boolean> => {
  let passed = true;
  const check = (condition: boolean, what: string) => {
    console.log(`  ${condition ? "ok" : "FAILED"}: ${what}`);
    if (!condition) passed = false;
  };

  const info = Schema.decodeUnknownSync(InfoPlist)(
    plist.parse(readFileSync(path.join(appPath, "Contents", "Info.plist"), "utf8")),
  );
  const schemes = info.CFBundleURLTypes.flatMap((type) => type.CFBundleURLSchemes);
  check(
    info.CFBundleIdentifier === packagerConfig.appId,
    `bundle id is ${String(packagerConfig.appId)} (${info.CFBundleIdentifier})`,
  );
  check(
    info.CFBundleShortVersionString === packageJson.version,
    `version is ${packageJson.version} (${info.CFBundleShortVersionString})`,
  );
  check(
    schemes.includes(desktopLinkScheme.installed),
    `claims ${desktopLinkScheme.installed}:// links`,
  );
  check(
    !schemes.includes(desktopLinkScheme.development),
    `does not claim ${desktopLinkScheme.development}:// links`,
  );
  check(
    info.ElectronSquirrelPreventDowngrades === true,
    `Info.plist sets ElectronSquirrelPreventDowngrades (${String(info.ElectronSquirrelPreventDowngrades)})`,
  );
  check(
    info.CFBundleIconFile === "icon.icns",
    `Info.plist names icon.icns as the icon (${String(info.CFBundleIconFile)})`,
  );
  const bundledIcon = path.join(appPath, "Contents", "Resources", "icon.icns");
  check(
    existsSync(iconFile) &&
      existsSync(bundledIcon) &&
      readFileSync(bundledIcon).equals(readFileSync(iconFile)),
    "Resources/icon.icns is the build/icon.icns that make-icon.ts generated",
  );

  const wire = await getCurrentFuseWire(appPath);
  check(wire.version === FuseVersion.V1, `Electron's fuse wire is version 1 (${wire.version})`);
  const fuses = packagerConfig.electronFuses ?? {};
  for (const name of Object.keys(fuseWirePositions).filter(isFuseName)) {
    const enabled = fuses[name];
    if (enabled === undefined) continue; // Not set: Electron's default stays.
    check(
      wire[fuseWirePositions[name]] === (enabled ? FuseState.ENABLE : FuseState.DISABLE),
      `the ${name} fuse is ${enabled ? "on" : "off"}`,
    );
  }

  const asarPath = path.join(appPath, "Contents", "Resources", "app.asar");
  // What electron-builder writes into `Info.plist` and Electron compares at
  // start-up: the SHA-256 of the archive's header string (see
  // `app-builder-lib/out/asar/integrity.js`).
  const headerHash = createHash("sha256").update(getRawHeader(asarPath).headerString).digest("hex");
  const integrity = info.ElectronAsarIntegrity[asarKey];
  check(
    integrity?.algorithm === "SHA256" && integrity.hash === headerHash,
    `Info.plist holds the SHA-256 of ${asarKey}'s header (${headerHash})`,
  );

  // `listPackage` lists folders too, each path from the root: `/out/main`.
  const archiveFileEntries = listPackage(asarPath, { isPack: false })
    .map((entry) => entry.slice(1))
    .flatMap((entry) => {
      const stat = statFile(asarPath, entry);
      return "files" in stat ? [] : [{ entry, stat }];
    });
  const files = archiveFileEntries.map(({ entry }) => entry);
  const unpackedEntries = archiveFileEntries
    .filter(({ stat }) => "unpacked" in stat && stat.unpacked)
    .map(({ entry }) => entry);
  check(
    unpackedEntries.length === 0,
    `app.asar keeps every entry inside ASAR integrity validation${unpackedEntries.length === 0 ? "" : `: unpacked ${unpackedEntries.join(", ")}`}`,
  );
  for (const file of requiredArchiveFiles) {
    check(files.includes(file), `app.asar holds ${file}`);
  }
  const wasmBytes = files.includes(ironcalcWasmArchivePath)
    ? extractFile(asarPath, ironcalcWasmArchivePath)
    : Buffer.alloc(0);
  check(
    wasmBytes.length >= 4 && wasmBytes.subarray(0, 4).equals(wasmMagicHeader),
    `${ironcalcWasmArchivePath} starts with valid WebAssembly magic bytes (${wasmBytes.length} bytes)`,
  );
  const forbidden = files.flatMap((file) => {
    const reason = forbiddenArchiveFileReason(file);
    return reason === undefined ? [] : [`${file} ${reason}`];
  });
  check(
    forbidden.length === 0,
    `app.asar holds nothing that should not ship${forbidden.length === 0 ? "" : `: ${forbidden.join(", ")}`}`,
  );
  const resourcesDir = path.join(appPath, "Contents", "Resources");
  const forbiddenResources = listRelativeFiles(resourcesDir).flatMap((rel) => {
    const reason = forbiddenResourceFileReason(rel);
    return reason === undefined ? [] : [`${rel} ${reason}`];
  });
  check(
    forbiddenResources.length === 0,
    `Contents/Resources omits duplicate CLI binaries${forbiddenResources.length === 0 ? "" : `: ${forbiddenResources.join(", ")}`}`,
  );
  const noticesFile = path.join(resourcesDir, thirdPartyNoticesFile);
  const notices = existsSync(noticesFile) ? readFileSync(noticesFile, "utf8") : "";
  check(
    notices.includes("@json-render/core ") && notices.includes("Apache License"),
    `Resources/${thirdPartyNoticesFile} holds the bundled packages' licences (${notices.length} characters)`,
  );
  const text = (file: string) => extractFile(asarPath, file).toString("utf8");
  const manifest = Schema.decodeSync(Schema.fromJsonString(ArchiveManifest))(text("package.json"));
  check(
    manifest.productName === installedAppName,
    `app.asar's package.json names the app ${installedAppName} (${String(manifest.productName)})`,
  );
  check(
    files.some(
      (file) => file.startsWith("out/main/") && text(file).includes(installedServerAddress),
    ),
    `the main process talks to ${installedServerAddress}`,
  );
  console.log(`  app.asar: ${files.length} files`);

  const updateSettingsFile = path.join(appPath, "Contents", "Resources", "app-update.yml");
  if (signed) {
    const updateSettings = Schema.decodeUnknownSync(UpdateSettings)(
      parseYaml(readFileSync(updateSettingsFile, "utf8")),
    );
    check(
      updateSettings.provider === "generic",
      `app-update.yml names the generic provider (${updateSettings.provider})`,
    );
    check(
      updateSettings.url === macUpdateFeedUrl,
      `app-update.yml names the feed ${macUpdateFeedUrl} (${updateSettings.url})`,
    );
    checkReleaseSignature(appPath, check);
  } else {
    check(
      !existsSync(updateSettingsFile),
      "has no app-update.yml: only a release build looks for updates",
    );
  }
  return passed;
};

const args = process.argv.slice(2);
const signed = args.includes("--signed");
const appPaths = args.filter((arg) => arg !== "--signed");
if (appPaths.length === 0 || appPaths.some((arg) => arg.startsWith("--"))) {
  console.error("Usage: node scripts/packaged-app-check.ts [--signed] <path to Zeke.app> [...]");
  process.exit(2);
}
let failed = false;
for (const appPath of appPaths) {
  console.log(`\nChecking ${appPath}:`);
  try {
    if (!(await checkApp(appPath, signed))) failed = true;
  } catch (error) {
    // A missing file or a field of the wrong shape.
    console.log(`  FAILED: could not read the app: ${String(error)}`);
    failed = true;
  }
}
if (failed) {
  console.error("\nPackaged app check failed.");
  process.exit(1);
}
console.log("\nPackaged app check passed.");
