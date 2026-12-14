// @ts-check
const { withFinalizedMod } = require("expo/config-plugins");
const fs = require("node:fs");
const path = require("node:path");

/**
 * @param {string} value
 * @returns {string}
 */
const escapeXml = (value) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

/**
 * Sets the iOS Share Extension's `CFBundleDisplayName` to the app's own name
 * ("Zeke" or "Zeke Dev"). `expo-share-intent`'s `iosShareExtensionName` option
 * doubles as the Xcode target name, so passing "Zeke" there would collide with
 * the main app target and make prebuild skip the extension target altogether.
 *
 * Uses `withFinalizedMod` so this always runs after `expo-share-intent` writes
 * `ShareExtension-Info.plist` during `withXcodeProject`.
 *
 * @param {import("expo/config").ExpoConfig} config
 */
const withShareExtensionDisplayName = (config) =>
  withFinalizedMod(config, [
    "ios",
    async (modConfig) => {
      const plistPath = path.join(
        modConfig.modRequest.platformProjectRoot,
        "ShareExtension",
        "ShareExtension-Info.plist",
      );
      if (!fs.existsSync(plistPath)) {
        return modConfig;
      }
      const displayName = escapeXml(modConfig.name || "Zeke");
      const current = await fs.promises.readFile(plistPath, "utf8");
      const updated = current.replace(
        /(<key>CFBundleDisplayName<\/key>\s*<string>)[^<]*(<\/string>)/,
        `$1${displayName}$2`,
      );
      if (updated !== current) {
        await fs.promises.writeFile(plistPath, updated, "utf8");
      }
      return modConfig;
    },
  ]);

module.exports = withShareExtensionDisplayName;
