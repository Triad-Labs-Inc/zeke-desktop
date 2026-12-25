import { macUpdateFeedUrl } from "@zeke/shared/desktopDownloads";
import { desktopLinkScheme } from "@zeke/shared/desktopSignIn";
import type { Configuration } from "electron-builder";
import { resolve } from "node:path";
import { appId, installedAppName } from "./src/main/appIdentity.ts";
import { thirdPartyNoticesFile } from "./src/thirdPartyNotices.ts";

const entitlementsFile = resolve(import.meta.dirname, "build/entitlements.mac.plist");

/** Whether an environment variable holds something, as electron-builder reads it. */
const isSet = (value: string | undefined) => value !== undefined && value.trim() !== "";

/**
 * Whether this build is a release, signed with a Developer ID: exactly
 * when a certificate is supplied the way electron-builder reads one,
 * `CSC_LINK` (a `.p12` file or its base64) or `CSC_NAME` (a certificate
 * already in the keychain). Anything else builds as a developer's build,
 * signed ad hoc.
 */
export const isReleaseBuild = (env: NodeJS.ProcessEnv) =>
  isSet(env["CSC_LINK"]) || isSet(env["CSC_NAME"]);

/**
 * The App Store Connect API key electron-builder notarises with. Without
 * all three it skips notarising with a warning and still succeeds; a
 * release must not ship un-notarised, so the settings refuse to build one.
 */
const notarisationKeys = ["APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"] as const;

/**
 * How `pnpm --filter @zeke/desktop dist` packages the app with
 * electron-builder, for the environment it runs in (see `isReleaseBuild`).
 * The app's identity comes from the code that uses it, so the two cannot
 * disagree, and the release's file names and update address from
 * `@zeke/shared/desktopDownloads`, which the server and the release job
 * read too (`test/packagedApp.test.ts` checks the names). The version is
 * `version` in `package.json`. See `docs/operations/packaged-app.md`.
 */
export const packagerConfigFor = (env: NodeJS.ProcessEnv): Configuration => {
  const release = isReleaseBuild(env);
  const missingKeys = notarisationKeys.filter((name) => !isSet(env[name]));
  if (release && missingKeys.length > 0) {
    throw new Error(
      `A signed build must be notarised, but ${missingKeys.join(", ")} ${missingKeys.length === 1 ? "is" : "are"} not set.`,
    );
  }
  return {
    appId,
    // The bundle's name, and `productName` in the archive's `package.json`
    // only: see `installedAppName`.
    productName: installedAppName,
    extraMetadata: { productName: installedAppName },
    directories: {
      buildResources: "build",
      output: "dist",
    },
    // electron-vite bundles every dependency into `out/` (see
    // `electron.vite.config.ts`), so the app is `out/` and `package.json`,
    // which tells Electron where `out/main/index.js` is. No `node_modules`
    // and no duplicate bundled CLI binaries (such as `@anthropic-ai/claude-agent-sdk-*`
    // native `claude` binaries or vendor `ripgrep`): Studio invokes the user's
    // installed CLI directly via `pathToClaudeCodeExecutable`.
    files: [
      "out/**",
      `!out/${thirdPartyNoticesFile}`,
      "!**/*.map",
      "!**/node_modules/**",
      "!**/claude-agent-sdk-*/**",
      "!**/vendor/ripgrep/**",
      "package.json",
    ],
    // Outside the archive, so that the Help menu can open it in another app.
    // electron-builder puts Electron's and Chromium's own licences beside it.
    extraResources: [{ from: `out/${thirdPartyNoticesFile}`, to: thirdPartyNoticesFile }],
    // Nothing to rebuild: the app has no native module of its own.
    npmRebuild: false,
    // The installed app ignores the switches that would run its executable as
    // plain Node, run code before ours, or open a debugger on the main
    // process: any of them would hand its Keychain item and the sessions it
    // decrypts to whoever starts it. (The runner is a utility process, which
    // needs none of them.) For the same reason it loads only `app.asar`, and
    // only while the archive's header matches the hash electron-builder
    // writes into `Info.plist` (`ElectronAsarIntegrity`): the Keychain trusts
    // the app's signature, not its files, so whoever replaced the archive
    // would otherwise run their code with the app's Keychain access.
    electronFuses: {
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      onlyLoadAppFromAsar: true,
      enableEmbeddedAsarIntegrityValidation: true,
    },
    // The link the sign-in and invite pages open, claimed in `Info.plist`.
    protocols: [{ name: installedAppName, schemes: [desktopLinkScheme.installed] }],
    mac: {
      // Generated from `build/icon.svg` by `scripts/make-icon.ts`, which the
      // `dist` scripts run first; never committed. `packaged-app-check.ts`
      // proves the bundle holds this very file.
      icon: "build/icon.icns",
      // The DMG a person installs from, and the zip an installed app
      // updates itself from: electron-updater installs only from a zip.
      target: [
        { target: "dmg", arch: ["arm64", "x64"] },
        { target: "zip", arch: ["arm64", "x64"] },
      ],
      // The zip's name (`macReleaseFiles.updateArchive`). `${arch}` is
      // written out: electron-builder's default leaves it out for one chip,
      // and electron-updater picks the Apple silicon zip by "arm64" in its
      // name. `test/packagedApp.test.ts` pins both names to the contract.
      artifactName: "${productName}-${version}-${arch}-mac.${ext}",
      category: "public.app-category.productivity",
      // Squirrel.Mac refuses to install an app whose
      // `CFBundleShortVersionString` (here `version`, plain `X.Y.Z`) is
      // lower than the running one's. It checks the bundle it extracted,
      // the very one it installs; see the top of `updateRules.ts`.
      extendInfo: { ElectronSquirrelPreventDowngrades: true },
      // A release is signed with the Developer ID Application certificate
      // electron-builder finds from `CSC_LINK` or `CSC_NAME`, with the
      // hardened runtime, then notarised with notarytool and stapled
      // (`APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`), and fails
      // rather than ship unsigned (`forceCodeSigning` below).
      //
      // Any other build is signed ad hoc: an Apple silicon Mac runs no
      // unsigned code, and packaging changes Electron's bundle, so its own
      // signature no longer holds. Without an identity electron-builder
      // would look for one in the keychain. Hardened runtime stays off with
      // an ad-hoc signature, as electron-builder's docs advise: its library
      // validation would refuse Electron's frameworks. Such a build can
      // never install an update: Squirrel.Mac accepts only an update signed
      // like the running app. So it gets no update address (`publish`).
      ...(release ? {} : { identity: "-" }),
      hardenedRuntime: release,
      notarize: release,
      // The app and its helpers (Squirrel.Mac's ShipIt among them) take
      // ours, not electron-builder's default entitlements, which give up
      // library validation.
      entitlements: entitlementsFile,
      entitlementsInherit: entitlementsFile,
    },
    forceCodeSigning: release,
    dmg: {
      // One DMG per chip, named for it (`macReleaseFiles.diskImage`).
      artifactName: "${productName}-${version}-${arch}.${ext}",
      sign: release,
    },
    // For a release, electron-builder writes this address into the app
    // (`Resources/app-update.yml`) and writes the feed, `latest-mac.yml`,
    // beside the zips. A generic server is never uploaded to, and the
    // `dist` scripts pass `--publish never` besides; the release job
    // uploads the files. Any other build gets `null`, so neither file is
    // written and the app never looks for updates (`updatesItself`); left
    // unset, electron-builder would guess a provider from the environment.
    publish: release ? { provider: "generic", url: macUpdateFeedUrl } : null,
  };
};

export default packagerConfigFor(process.env);
