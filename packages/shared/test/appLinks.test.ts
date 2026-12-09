import { assert, describe, it } from "@effect/vitest";
import {
  appBuildQueryParameter,
  appBuilds,
  appLinkScheme,
  appTrustedOrigins,
  desktopBuildQueryParameter,
  desktopLinkScheme,
  desktopTrustedOrigins,
  mobileBundleId,
  mobileLinkScheme,
} from "../src/index.ts";

describe("app link schemes", () => {
  it("keeps the desktop values and adds the mobile ones", () => {
    assert.deepStrictEqual(desktopLinkScheme, {
      installed: "zeke-desktop",
      development: "zeke-desktop-dev",
    });
    assert.strictEqual(desktopBuildQueryParameter, "desktop_build");
    assert.deepStrictEqual(desktopTrustedOrigins, ["zeke-desktop:/", "zeke-desktop-dev:/"]);
    assert.strictEqual(mobileBundleId, "so.zeke.mobile");
    assert.deepStrictEqual(mobileLinkScheme, {
      installed: "zeke-mobile",
      development: "zeke-mobile-dev",
    });
    assert.strictEqual(appBuildQueryParameter, "app_build");
  });

  it("names exactly four builds, each with its own scheme", () => {
    assert.deepStrictEqual(appLinkScheme, {
      installed: "zeke-desktop",
      development: "zeke-desktop-dev",
      mobile: "zeke-mobile",
      "mobile-development": "zeke-mobile-dev",
    });
    assert.deepStrictEqual([...appBuilds], Object.keys(appLinkScheme));
  });

  it("trusts the origins of every app, and nothing else", () => {
    assert.deepStrictEqual(appTrustedOrigins, [
      "zeke-desktop:/",
      "zeke-desktop-dev:/",
      "zeke-mobile:/",
      "zeke-mobile-dev:/",
    ]);
  });
});
