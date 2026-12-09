import { mobileBundleId, mobileDevelopmentBundleId } from "@zeke/shared/desktopSignIn";
import { describe, expect, it } from "vitest";
import rootPackageJson from "../../../package.json" with { type: "json" };
import { expoConfigFor } from "../app.config.ts";
import easConfig from "../eas.json" with { type: "json" };
import { resolveAppConfig } from "../src/lib/appConfig.ts";
import { failureSentence } from "../src/lib/failureCopy.ts";
import { initialOf } from "../src/ui/initials.ts";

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
    for (const config of [development, installed]) {
      expect(config.owner).toBe("triad-labs-inc");
      expect(config.extra?.["eas"]).toEqual({
        projectId: "e165316b-95f8-405f-8174-8b71150b87ef",
      });
      expect(config.ios?.buildNumber).toBeUndefined();
      expect(config.plugins).toContain("expo-notifications");
      expect(config.ios?.infoPlist?.["UIBackgroundModes"]).toEqual(["remote-notification"]);
    }
    expect(`pnpm@${easConfig.build.base.pnpm}`).toBe(rootPackageJson.packageManager);
    // Each variant's scheme reads back as the same build and bundle ID.
    expect(
      resolveAppConfig({ scheme: development.scheme ?? "", serverUrl: undefined }).bundleId,
    ).toBe(mobileDevelopmentBundleId);
    expect(
      resolveAppConfig({ scheme: installed.scheme ?? "", serverUrl: undefined }).bundleId,
    ).toBe(mobileBundleId);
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
});
