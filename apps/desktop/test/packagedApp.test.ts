import { desktopLinkScheme } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import packagerConfig from "../electron-builder.ts";
import packageJson from "../package.json" with { type: "json" };
import { appId, appNameFor, installedAppName } from "../src/main/appIdentity.ts";
import { installedAppMenu } from "../src/main/appMenu.ts";

describe("The app's name", () => {
  it("is Zeke in an installed build, and Electron's own in a development run", () => {
    expect(appNameFor("installed")).toBe("Zeke");
    expect(appNameFor("development")).toBeUndefined();
  });

  // Electron names the data folder and the Keychain item after `productName`
  // in package.json, else `name`. A `productName` there would rename a
  // development run to the installed app's name, so both would share their
  // saved sessions; and a package name equal to it would do the same.
  it("comes only from the code, never from package.json", () => {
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
  const allItems = (items: ReturnType<typeof installedAppMenu>): typeof items =>
    items.flatMap((item) => [item, ...(Array.isArray(item.submenu) ? allItems(item.submenu) : [])]);
  const roles = allItems(installedAppMenu(installedAppName)).map((item) => item.role);

  it("has no reload and no developer tools", () => {
    for (const role of ["reload", "forceReload", "toggleDevTools", "viewMenu"] as const) {
      expect(roles).not.toContain(role);
    }
  });

  it("has About, Quit and the editing commands", () => {
    for (const role of ["about", "quit", "undo", "redo", "cut", "copy", "paste"] as const) {
      expect(roles).toContain(role);
    }
  });
});
