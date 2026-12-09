import type { ExpoConfig } from "expo/config";
import {
  mobileBundleId,
  mobileDevelopmentBundleId,
  mobileLinkScheme,
} from "@zeke/shared/desktopSignIn";
import { productionServerOrigin } from "@zeke/shared/serverOrigins";

/**
 * `APP_VARIANT=development` builds the development app: its own name and
 * link scheme, so it never takes sign-in or invite links away from an
 * installed copy on the same phone (see `mobileLinkScheme`).
 *
 * The Apple team ID is never written here. EAS or Xcode signing supplies it,
 * and the server names it in its `apple-app-site-association` file.
 */
const universalLinkHost = new URL(productionServerOrigin).host;

/** The Expo config of one variant; `APP_VARIANT` picks the one built. */
export const expoConfigFor = (variant: string | undefined): ExpoConfig => {
  const isDevelopment = variant === "development";
  return {
    name: isDevelopment ? "Zeke Dev" : "Zeke",
    slug: "zeke-mobile",
    version: "0.1.0",
    icon: "./assets/icon.png",
    platforms: ["ios"],
    orientation: "portrait",
    userInterfaceStyle: "automatic",
    scheme: isDevelopment ? mobileLinkScheme.development : mobileLinkScheme.installed,
    ios: {
      // The server takes push devices of both bundle IDs and sends each to its own topic.
      bundleIdentifier: isDevelopment ? mobileDevelopmentBundleId : mobileBundleId,
      buildNumber: "1",
      supportsTablet: false,
      ...(isDevelopment ? {} : { associatedDomains: [`applinks:${universalLinkHost}`] }),
      infoPlist: {
        // Pushes arrive while the app is in the background, straight from
        // the server through APNs (`apps/server/src/push`).
        UIBackgroundModes: ["remote-notification"],
        ITSAppUsesNonExemptEncryption: false,
      },
    },
    plugins: ["expo-router", "expo-sqlite", "expo-secure-store", "expo-notifications"],
    experiments: {
      typedRoutes: false,
    },
  };
};

export default expoConfigFor(process.env["APP_VARIANT"]);
