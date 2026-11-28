import { desktopLinkScheme } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import packagerConfig from "../electron-builder.ts";
import packageJson from "../package.json" with { type: "json" };
import { appId, installedAppName } from "../src/main/appIdentity.ts";
import { installedAppMenu } from "../src/main/appMenu.ts";

describe("The app's name", () => {
  it("is written into the installed app's package.json by the packager", () => {
    expect(packagerConfig.extraMetadata).toEqual({ productName: installedAppName });
  });

  // Electron names the data folder and the Keychain item after `productName`
  // in package.json, else `name`. A `productName` there would rename a
  // development run to the installed app's name, so both would share their
  // saved sessions; and a package name equal to it would do the same.
  it("is never in the repository's package.json", () => {
    expect(packageJson).not.toHaveProperty("productName");
    expect(packageJson).not.toHaveProperty("name", installedAppName);
  });
});

describe("The packager settings", () => {
  it("give the installed app the identity the code uses", () => {
    expect(packagerConfig.appId).toBe(appId);
    expect(packagerConfig.productName).toBe(installedAppName);
  });

  it("claim the installed app's link scheme, and not the development one", () => {
    const protocols = [packagerConfig.protocols ?? []].flat();
    expect(protocols.flatMap((protocol) => protocol.schemes)).toEqual([
      desktopLinkScheme.installed,
    ]);
  });
});

describe("The installed app's menu", () => {
  // Only Electron's View menu holds Reload, Force Reload and the developer tools.
  it("is Electron's app, File, Edit and Window menus, with no View menu", () => {
    expect(installedAppMenu.map((item) => item.role)).toEqual([
      "appMenu",
      "fileMenu",
      "editMenu",
      "windowMenu",
    ]);
  });
});
