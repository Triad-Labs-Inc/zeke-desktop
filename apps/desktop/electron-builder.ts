import { desktopLinkScheme } from "@zeke/shared/desktopSignIn";
import type { Configuration } from "electron-builder";
import { resolve } from "node:path";
import { appId, installedAppName } from "./src/main/appIdentity.ts";

const entitlementsFile = resolve(import.meta.dirname, "build/entitlements.mac.plist");

/**
 * How `pnpm --filter @zeke/desktop dist` packages the app with
 * electron-builder, which finds this file by its name. The app's identity
 * comes from the code that uses it, so the two cannot disagree. The version
 * is `version` in `package.json`. See `docs/operations/packaged-app.md`.
 */
const config: Configuration = {
  appId,
  // The bundle's name. `extraMetadata` writes it into the copy of
  // `package.json` inside `app.asar` only, where Electron reads it to name
  // the data folder, the single-instance lock and the Keychain item; the
  // repository's `package.json` never has it (see `installedAppName`).
  productName: installedAppName,
  extraMetadata: { productName: installedAppName },
  directories: {
    buildResources: "build",
    output: "dist",
  },
  // electron-vite bundles every dependency into `out/` (see
  // `electron.vite.config.ts`), so the app is `out/` and `package.json`,
  // which tells Electron where `out/main/index.js` is. No `node_modules`.
  files: ["out/**", "!**/*.map", "package.json"],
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
    target: [{ target: "dmg", arch: ["arm64", "x64"] }],
    category: "public.app-category.productivity",
    // Ad-hoc signed, with no Developer ID yet: an Apple silicon Mac runs no
    // unsigned code, and packaging changes Electron's bundle, so its own
    // signature no longer holds. Without an identity electron-builder would
    // skip signing. Hardened runtime stays off with an ad-hoc signature, as
    // electron-builder's docs advise: its library validation would refuse
    // Electron's frameworks. A Developer ID turns it back on.
    identity: "-",
    hardenedRuntime: false,
    // The app and its helpers take ours, not electron-builder's default
    // entitlements, which give up library validation.
    entitlements: entitlementsFile,
    entitlementsInherit: entitlementsFile,
  },
  dmg: {
    // One DMG per chip, named for it.
    artifactName: "${productName}-${version}-${arch}.${ext}",
  },
  // Nothing is published yet.
  publish: null,
};

export default config;
