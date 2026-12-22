import { mobileBundleId, mobileDevelopmentBundleId } from "@zeke/shared/desktopSignIn";
import { maxFilesPerMessage } from "@zeke/shared/messageFileRules";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import rootPackageJson from "../../../package.json" with { type: "json" };
import {
  androidAdaptiveIcon,
  cameraUsage,
  expoConfigFor,
  photoLibraryAddUsage,
  photoLibraryUsage,
  postHogSourceMapsPluginFor,
  shareIntentPluginFor,
  splashScreen,
} from "../app.config.ts";
import easConfig from "../eas.json" with { type: "json" };
import { resolveAppConfig } from "../src/lib/appConfig.ts";
import { failureSentence } from "../src/lib/failureCopy.ts";
import { darkColors, lightColors, splashMarkSize } from "../src/theme/tokens.ts";
import { initialOf } from "../src/ui/initials.ts";

/** The names of the config plugins an installed build gets in `env`. */
const pluginsOf = (env: Readonly<Record<string, string | undefined>>) =>
  (expoConfigFor(undefined, undefined, env).plugins ?? []).map((plugin) =>
    Array.isArray(plugin) ? plugin[0] : plugin,
  );

describe("resolveAppConfig", () => {
  it("always sends an installed build to production", () => {
    expect(resolveAppConfig({ scheme: "zeke-mobile", serverUrl: "http://localhost:1337" })).toEqual(
      {
        build: "installed",
        scheme: "zeke-mobile",
        bundleId: "so.zeke.mobile",
        serverOrigin: "https://work.zeke.so",
      },
    );
    expect(resolveAppConfig({ scheme: ["zeke-mobile"], serverUrl: undefined }).build).toBe(
      "installed",
    );
  });

  it("lets a development build use a valid origin, and says why it ignored one", () => {
    expect(
      resolveAppConfig({ scheme: "zeke-mobile-dev", serverUrl: "http://localhost:1337" }),
    ).toEqual({
      build: "development",
      scheme: "zeke-mobile-dev",
      bundleId: "so.zeke.mobile.dev",
      serverOrigin: "http://localhost:1337",
    });
    const refused = resolveAppConfig({
      scheme: "zeke-mobile-dev",
      serverUrl: "http://example.com/path",
    });
    expect(refused.serverOrigin).toBe("http://localhost:1337");
    expect(refused.serverProblem).toMatch(/EXPO_PUBLIC_ZEKE_SERVER_URL/);
  });

  it("builds the development app under its own bundle ID, with pushes, beside the installed one", () => {
    const development = expoConfigFor("development");
    const installed = expoConfigFor(undefined);
    expect(development.ios?.bundleIdentifier).toBe(mobileDevelopmentBundleId);
    expect(installed.ios?.bundleIdentifier).toBe(mobileBundleId);
    expect(development.android?.package).toBe(mobileDevelopmentBundleId);
    expect(installed.android?.package).toBe(mobileBundleId);
    expect(development.android?.intentFilters).toBeUndefined();
    expect(installed.android?.intentFilters).toEqual([
      {
        action: "VIEW",
        autoVerify: true,
        data: [
          { scheme: "https", host: "work.zeke.so", path: "/invite" },
          { scheme: "https", host: "work.zeke.so", pathPrefix: "/invite/" },
          {
            scheme: "https",
            host: "work.zeke.so",
            pathPattern: "/workspaces/.*/channels/.*/messages/.*",
          },
        ],
        category: ["BROWSABLE", "DEFAULT"],
      },
    ]);
    for (const config of [development, installed]) {
      expect(config.platforms).toEqual(["ios", "android"]);
      expect(config.owner).toBe("triad-labs-inc");
      expect(config.extra?.["eas"]).toEqual({
        projectId: "e165316b-95f8-405f-8174-8b71150b87ef",
      });
      expect(config.ios?.buildNumber).toBeUndefined();
      expect(config.android?.softwareKeyboardLayoutMode).toBe("resize");
      expect(config.android?.blockedPermissions).toEqual(["android.permission.RECORD_AUDIO"]);
      expect(config.android?.adaptiveIcon).toEqual(androidAdaptiveIcon);
      expect(config.plugins).toContain("expo-notifications");
      expect(config.ios?.infoPlist?.["UIBackgroundModes"]).toEqual(["remote-notification"]);
    }
    for (const image of [
      androidAdaptiveIcon.foregroundImage,
      androidAdaptiveIcon.monochromeImage,
    ]) {
      expect(existsSync(new URL(`.${image}`, import.meta.url))).toBe(true);
    }
    expect(expoConfigFor(undefined, "").android?.googleServicesFile).toBeUndefined();
    expect(expoConfigFor(undefined, "   ").android?.googleServicesFile).toBeUndefined();
    expect(expoConfigFor(undefined, "/tmp/google-services.json").android?.googleServicesFile).toBe(
      "/tmp/google-services.json",
    );
    expect(easConfig.build.development.android.buildType).toBe("apk");
    expect(easConfig.build.preview.android.buildType).toBe("apk");
    expect(easConfig.build.production.android.buildType).toBe("app-bundle");
    expect(easConfig.submit.production.android).toEqual({
      track: "internal",
      releaseStatus: "draft",
    });
    expect(`pnpm@${easConfig.build.base.pnpm}`).toBe(rootPackageJson.packageManager);
    // Each variant's scheme reads back as the same build and bundle ID.
    expect(
      resolveAppConfig({ scheme: development.scheme ?? "", serverUrl: undefined }).bundleId,
    ).toBe(mobileDevelopmentBundleId);
    expect(
      resolveAppConfig({ scheme: installed.scheme ?? "", serverUrl: undefined }).bundleId,
    ).toBe(mobileBundleId);
  });

  it("says why it asks for photos and the camera, and never asks for the microphone", () => {
    for (const config of [expoConfigFor("development"), expoConfigFor(undefined)]) {
      const infoPlist = config.ios?.infoPlist ?? {};
      expect(infoPlist["NSPhotoLibraryUsageDescription"]).toBe(photoLibraryUsage);
      expect(infoPlist["NSCameraUsageDescription"]).toBe(cameraUsage);
      // Save Image in the share sheet adds to the library: iOS ends the app without this.
      expect(infoPlist["NSPhotoLibraryAddUsageDescription"]).toBe(photoLibraryAddUsage);
      expect(infoPlist["NSMicrophoneUsageDescription"]).toBeUndefined();
      expect(config.plugins).toContainEqual([
        "expo-image-picker",
        {
          photosPermission: photoLibraryUsage,
          cameraPermission: cameraUsage,
          microphonePermission: false,
        },
      ]);
      // No iCloud entitlement rides along with the pickers.
      expect(config.plugins).not.toContain("expo-document-picker");
      expect(config.plugins).not.toContain("expo-sharing");
      expect(config.ios?.usesIcloudStorage).toBeUndefined();
    }
    for (const sentence of [photoLibraryUsage, cameraUsage, photoLibraryAddUsage]) {
      expect(sentence).toMatch(/^Zeke .+\.$/);
    }
  });

  it("registers isolated iOS Share Extensions and Android share intent filters for both variants", () => {
    const dev = expoConfigFor("development");
    const prod = expoConfigFor(undefined);

    expect(dev.plugins).toContainEqual(shareIntentPluginFor("development"));
    expect(prod.plugins).toContainEqual(shareIntentPluginFor(undefined));
    expect(dev.plugins).toContain("./plugins/withShareExtensionDisplayName.cjs");
    expect(prod.plugins).toContain("./plugins/withShareExtensionDisplayName.cjs");
    expect(
      existsSync(new URL("../plugins/withShareExtensionDisplayName.cjs", import.meta.url)),
    ).toBe(true);

    const [, devOpts] = shareIntentPluginFor("development");
    const [, prodOpts] = shareIntentPluginFor(undefined);
    expect(devOpts.iosAppGroupIdentifier).toBe(`group.${mobileDevelopmentBundleId}`);
    expect(prodOpts.iosAppGroupIdentifier).toBe(`group.${mobileBundleId}`);
    expect(devOpts.iosShareExtensionBundleIdentifier).toBe(
      `${mobileDevelopmentBundleId}.share-extension`,
    );
    expect(prodOpts.iosShareExtensionBundleIdentifier).toBe(`${mobileBundleId}.share-extension`);

    for (const opts of [devOpts, prodOpts]) {
      expect(opts.iosHideView).toBe(true);
      expect(opts.iosActivationRules).toEqual({
        NSExtensionActivationSupportsText: true,
        NSExtensionActivationSupportsWebURLWithMaxCount: 1,
        NSExtensionActivationSupportsWebPageWithMaxCount: 1,
        NSExtensionActivationSupportsImageWithMaxCount: maxFilesPerMessage,
        NSExtensionActivationSupportsMovieWithMaxCount: maxFilesPerMessage,
        NSExtensionActivationSupportsFileWithMaxCount: maxFilesPerMessage,
        NSExtensionActivationSupportsAttachmentsWithMaxCount: maxFilesPerMessage,
      });
      expect(opts.androidIntentFilters).toEqual(["text/*", "image/*", "video/*", "*/*"]);
      expect(opts.androidMultiIntentFilters).toEqual(["image/*", "video/*", "*/*"]);
    }
  });

  it("shows the Zeke mark on each appearance's paper before the JavaScript runs", () => {
    for (const config of [expoConfigFor("development"), expoConfigFor(undefined)]) {
      expect(config.plugins).toContainEqual(["expo-splash-screen", splashScreen]);
    }
    expect(splashScreen).toEqual({
      image: "./assets/splash-icon-light.png",
      imageWidth: splashMarkSize,
      resizeMode: "contain",
      backgroundColor: lightColors.surfacePaper,
      dark: { image: "./assets/splash-icon-dark.png", backgroundColor: darkColors.surfacePaper },
    });
    for (const image of [splashScreen.image, splashScreen.dark.image]) {
      expect(existsSync(new URL(`.${image}`, import.meta.url))).toBe(true);
    }
  });

  it("treats an unknown scheme as the installed build", () => {
    expect(resolveAppConfig({ scheme: "zeke-desktop", serverUrl: undefined }).scheme).toBe(
      "zeke-mobile",
    );
  });
});

describe("plain copy", () => {
  it("says offline and timeouts differently, and never quotes a server body", () => {
    expect(failureSentence({ kind: "offline", reason: "network" })).toMatch(/offline/);
    expect(failureSentence({ kind: "offline", reason: "timeout" })).toMatch(/too long/);
    expect(
      failureSentence({
        kind: "refused",
        tag: "WorkspaceActionNotAllowed",
        status: 403,
        message: "Only owners can do that.",
      }),
    ).toBe("Only owners can do that.");
    expect(failureSentence({ kind: "refused", tag: "InviteNotFound", status: 404 })).toMatch(
      /not valid any more/,
    );
  });

  it("takes a name's first letter or digit for its avatar", () => {
    expect(initialOf("acme")).toBe("A");
    expect(initialOf("  ñandú")).toBe("Ñ");
    expect(initialOf("#42")).toBe("4");
    expect(initialOf("🎉")).toBe("?");
  });

  it("adds PostHog's source map upload only to a build with every credential it needs", () => {
    const credentials = {
      EXPO_PUBLIC_POSTHOG_TOKEN: "phc_test",
      HOG_PERSONAL_API_KEY: "phx_test",
      HOG_PROJECT_ID: "12345",
    };
    expect(pluginsOf({})).not.toContain("posthog-react-native/expo");
    for (const missing of Object.keys(credentials)) {
      expect(postHogSourceMapsPluginFor({ ...credentials, [missing]: " " })).toBeUndefined();
    }
    expect(pluginsOf(credentials)).toContain("posthog-react-native/expo");
    expect(postHogSourceMapsPluginFor(credentials)).toEqual([
      "posthog-react-native/expo",
      { patchMainActivityNewIntent: false },
    ]);
  });
});
