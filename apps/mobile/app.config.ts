import type { ExpoConfig } from "expo/config";
import {
  mobileBundleId,
  mobileDevelopmentBundleId,
  mobileLinkScheme,
} from "@zeke/shared/desktopSignIn";
import { maxFilesPerMessage } from "@zeke/shared/messageFileRules";
import { productionServerOrigin } from "@zeke/shared/serverOrigins";
import { darkColors, lightColors, splashMarkSize } from "./src/theme/tokens.ts";

/**
 * `APP_VARIANT=development` builds the development app: its own name and
 * link scheme, so it never takes sign-in or invite links away from an
 * installed copy on the same phone (see `mobileLinkScheme`).
 *
 * The Apple team ID and Android signing fingerprints are never written here.
 * EAS supplies them at build time, and the server serves them from
 * `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json`.
 */
const universalLinkHost = new URL(productionServerOrigin).host;

/** Android adaptive icon assets matching the Zeke "Two of us" mark. */
export const androidAdaptiveIcon = {
  foregroundImage: "./assets/adaptive-icon.png",
  monochromeImage: "./assets/adaptive-icon-monochrome.png",
  backgroundColor: "#37352F",
} as const;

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

/**
 * Incoming share targets on iOS (Share Extension + App Group) and Android
 * (`ACTION_SEND` / `ACTION_SEND_MULTIPLE` intent filters). Both bundle IDs
 * keep their own App Group and extension bundle ID so a development build
 * stays isolated beside the installed copy.
 *
 * `iosShareExtensionName` is intentionally omitted: `expo-share-intent` uses
 * it for the Xcode target name as well as `CFBundleDisplayName`, so setting it
 * to "Zeke" would collide with the main app target. `./plugins/withShareExtensionDisplayName.cjs`
 * rewrites `CFBundleDisplayName` after prebuild writes the extension plist.
 */
export const shareIntentPluginFor = (variant: string | undefined) => {
  const bundleId = variant === "development" ? mobileDevelopmentBundleId : mobileBundleId;
  return [
    "expo-share-intent",
    {
      iosAppGroupIdentifier: `group.${bundleId}`,
      iosShareExtensionBundleIdentifier: `${bundleId}.share-extension`,
      iosHideView: true,
      iosActivationRules: {
        NSExtensionActivationSupportsText: true,
        NSExtensionActivationSupportsWebURLWithMaxCount: 1,
        NSExtensionActivationSupportsWebPageWithMaxCount: 1,
        NSExtensionActivationSupportsImageWithMaxCount: maxFilesPerMessage,
        NSExtensionActivationSupportsMovieWithMaxCount: maxFilesPerMessage,
        NSExtensionActivationSupportsFileWithMaxCount: maxFilesPerMessage,
        NSExtensionActivationSupportsAttachmentsWithMaxCount: maxFilesPerMessage,
      },
      androidIntentFilters: ["text/*", "image/*", "video/*", "*/*"],
      androidMultiIntentFilters: ["image/*", "video/*", "*/*"],
    },
  ] satisfies [string, Record<string, unknown>];
};

/**
 * Whether a build uploads its Hermes source maps to PostHog error tracking:
 * only an EAS build given the app's project token and PostHog's CLI
 * credentials (`docs/operations/posthog-analytics.md`). `metro.config.js`
 * and `eas-build-post-install` (which installs `hog`) ask the same.
 */
export const uploadsPostHogSourceMaps = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean =>
  ["EXPO_PUBLIC_POSTHOG_TOKEN", "HOG_PERSONAL_API_KEY", "HOG_PROJECT_ID"].every(
    (name) => (env[name] ?? "").trim() !== "",
  );

/**
 * `posthog-react-native/expo` adds a build step to Xcode and Gradle that
 * uploads the source maps with `hog`, and fails the build when `hog` is
 * missing; so a build without the credentials (a fork, a local build, a
 * `expo export`) leaves it out. It leaves Android's `MainActivity` alone:
 * the app captures no push opens.
 */
export const postHogSourceMapsPluginFor = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): [string, Record<string, unknown>] | undefined =>
  uploadsPostHogSourceMaps(env)
    ? ["posthog-react-native/expo", { patchMainActivityNewIntent: false }]
    : undefined;

/** The Expo config of one variant; `APP_VARIANT` picks the one built. */
export const expoConfigFor = (
  variant: string | undefined,
  googleServicesFile: string | undefined = process.env["GOOGLE_SERVICES_JSON"],
  env: Readonly<Record<string, string | undefined>> = process.env,
): ExpoConfig => {
  const isDevelopment = variant === "development";
  const postHogSourceMaps = postHogSourceMapsPluginFor(env);
  const resolvedGoogleServicesFile = googleServicesFile?.trim() || undefined;
  return {
    name: isDevelopment ? "Zeke Dev" : "Zeke",
    slug: "zeke-mobile",
    owner: "triad-labs-inc",
    version: "0.1.0",
    icon: "./assets/icon.png",
    platforms: ["ios", "android"],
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
    android: {
      package: isDevelopment ? mobileDevelopmentBundleId : mobileBundleId,
      adaptiveIcon: androidAdaptiveIcon,
      // Edge-to-edge is always enabled in Expo SDK 58.
      softwareKeyboardLayoutMode: "resize",
      ...(resolvedGoogleServicesFile === undefined
        ? {}
        : { googleServicesFile: resolvedGoogleServicesFile }),
      blockedPermissions: ["android.permission.RECORD_AUDIO"],
      ...(isDevelopment
        ? {}
        : {
            intentFilters: [
              {
                action: "VIEW",
                autoVerify: true,
                data: [
                  { scheme: "https", host: universalLinkHost, path: "/invite" },
                  { scheme: "https", host: universalLinkHost, pathPrefix: "/invite/" },
                  {
                    scheme: "https",
                    host: universalLinkHost,
                    pathPattern: "/workspaces/.*/channels/.*/messages/.*",
                  },
                ],
                category: ["BROWSABLE", "DEFAULT"],
              },
            ],
          }),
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
      shareIntentPluginFor(variant),
      "./plugins/withShareExtensionDisplayName.cjs",
      ...(postHogSourceMaps === undefined ? [] : [postHogSourceMaps]),
    ],
    experiments: {
      typedRoutes: false,
    },
  };
};

export default expoConfigFor(process.env["APP_VARIANT"]);
