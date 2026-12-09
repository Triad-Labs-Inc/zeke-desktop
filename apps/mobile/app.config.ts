import type { ExpoConfig } from "expo/config";
import { mobileBundleId, mobileLinkScheme } from "@zeke/shared/desktopSignIn";
import { productionServerOrigin } from "@zeke/shared/serverOrigins";

/**
 * `APP_VARIANT=development` builds the development app: its own name and
 * link scheme, so it never takes sign-in or invite links away from an
 * installed copy on the same phone (see `mobileLinkScheme`).
 *
 * The Apple team ID is never written here. EAS or Xcode signing supplies it,
 * and the server names it in its `apple-app-site-association` file.
 */
const isDevelopment = process.env["APP_VARIANT"] === "development";

const universalLinkHost = new URL(productionServerOrigin).host;

const config: ExpoConfig = {
  name: isDevelopment ? "Zeke Dev" : "Zeke",
  slug: "zeke-mobile",
  version: "0.0.0",
  platforms: ["ios"],
  orientation: "portrait",
  userInterfaceStyle: "automatic",
  scheme: isDevelopment ? mobileLinkScheme.development : mobileLinkScheme.installed,
  ios: {
    bundleIdentifier: isDevelopment ? `${mobileBundleId}.dev` : mobileBundleId,
    supportsTablet: false,
    ...(isDevelopment ? {} : { associatedDomains: [`applinks:${universalLinkHost}`] }),
    infoPlist: {
      // Pushes arrive while the app is in the background (the APNs
      // pipeline on the server); registering for them comes in a later PR.
      UIBackgroundModes: ["remote-notification"],
      ITSAppUsesNonExemptEncryption: false,
    },
  },
  plugins: ["expo-router", "expo-sqlite", "expo-secure-store"],
  experiments: {
    typedRoutes: false,
  },
};

export default config;
