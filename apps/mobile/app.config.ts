import type { ExpoConfig } from "expo/config";
import {
  mobileBundleId,
  mobileDevelopmentBundleId,
  mobileLinkScheme,
} from "@zeke/shared/desktopSignIn";
import { productionServerOrigin } from "@zeke/shared/serverOrigins";
import { darkColors, lightColors, splashMarkSize } from "./src/theme/tokens.ts";

/**
 * `APP_VARIANT=development` builds the development app: its own name and
 * link scheme, so it never takes sign-in or invite links away from an
 * installed copy on the same phone (see `mobileLinkScheme`).
 *
 * The Apple team ID is never written here. EAS or Xcode signing supplies it,
 * and the server names it in its `apple-app-site-association` file.
 */
const universalLinkHost = new URL(productionServerOrigin).host;

/**
 * Why Zeke asks for the photo library and the camera, as iOS shows it the
 * first time. Only photos are taken, so the microphone is never asked for.
 */
export const photoLibraryUsage = "Zeke opens your photos so you can send them in messages.";
export const cameraUsage = "Zeke uses the camera so you can take a photo and send it in a message.";
/** Why the share sheet's Save Image may add to the photo library; iOS ends the app without it. */
export const photoLibraryAddUsage = "Zeke saves the pictures you choose to your photo library.";

/**
 * The native launch screen iOS shows before the app's JavaScript runs: the
 * "Two of us" mark on the paper of each appearance, centred like the
 * JavaScript splash (`app/index.tsx`). `assets/splash-icon-*.png` are
 * `src/ui/ZekeMark.tsx` drawn at 1024 pixels on a transparent canvas.
 */
export const splashScreen = {
  image: "./assets/splash-icon-light.png",
  imageWidth: splashMarkSize,
  resizeMode: "contain",
  backgroundColor: lightColors.surfacePaper,
  dark: { image: "./assets/splash-icon-dark.png", backgroundColor: darkColors.surfacePaper },
} as const;

/** The Expo config of one variant; `APP_VARIANT` picks the one built. */
export const expoConfigFor = (variant: string | undefined): ExpoConfig => {
  const isDevelopment = variant === "development";
  return {
    name: isDevelopment ? "Zeke Dev" : "Zeke",
    slug: "zeke-mobile",
    owner: "triad-labs-inc",
    version: "0.1.0",
    icon: "./assets/icon.png",
    platforms: ["ios"],
    orientation: "portrait",
    userInterfaceStyle: "automatic",
    scheme: isDevelopment ? mobileLinkScheme.development : mobileLinkScheme.installed,
    ios: {
      // The server takes push devices of both bundle IDs and sends each to its own topic.
      // `buildNumber` is intentionally omitted: `eas.json` manages it remotely (`appVersionSource: "remote"`).
      bundleIdentifier: isDevelopment ? mobileDevelopmentBundleId : mobileBundleId,
      supportsTablet: false,
      ...(isDevelopment ? {} : { associatedDomains: [`applinks:${universalLinkHost}`] }),
      infoPlist: {
        // Pushes arrive while the app is in the background, straight from
        // the server through APNs (`apps/server/src/push`).
        UIBackgroundModes: ["remote-notification"],
        ITSAppUsesNonExemptEncryption: false,
        NSPhotoLibraryUsageDescription: photoLibraryUsage,
        NSPhotoLibraryAddUsageDescription: photoLibraryAddUsage,
        NSCameraUsageDescription: cameraUsage,
      },
    },
    extra: {
      eas: {
        projectId: "e165316b-95f8-405f-8174-8b71150b87ef",
      },
    },
    plugins: [
      "expo-router",
      "expo-sqlite",
      "expo-secure-store",
      "expo-notifications",
      ["expo-splash-screen", splashScreen],
      // The same words as `infoPlist`, and no microphone: Zeke takes photos only.
      [
        "expo-image-picker",
        {
          photosPermission: photoLibraryUsage,
          cameraPermission: cameraUsage,
          microphonePermission: false,
        },
      ],
    ],
    experiments: {
      typedRoutes: false,
    },
  };
};

export default expoConfigFor(process.env["APP_VARIANT"]);
