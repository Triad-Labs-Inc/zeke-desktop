import { desktopLinkScheme } from "@zeke/shared";
import type { MenuItemConstructorOptions } from "electron";
import { describe, expect, it } from "vitest";
import packagerConfig from "../electron-builder.ts";
import packageJson from "../package.json" with { type: "json" };
import { installedAppName } from "../src/main/appIdentity.ts";
import { installedAppMenu } from "../src/main/appMenu.ts";

describe("The repository's package.json", () => {
  // See `installedAppName`.
  it("never carries the installed app's name", () => {
    expect(packageJson).not.toHaveProperty("productName");
    expect(packageJson).not.toHaveProperty("name", installedAppName);
  });

  // electron-builder copies everything under `dependencies` into the app's
  // `node_modules`; the app bundles its code into `out/` and ships none.
  it("has no dependencies, only devDependencies", () => {
    expect(packageJson).not.toHaveProperty("dependencies");
  });
});

describe("The packager settings", () => {
  it("claim the installed app's link scheme, and not the development one", () => {
    const protocols = [packagerConfig.protocols ?? []].flat();
    expect(protocols.flatMap((protocol) => protocol.schemes)).toEqual([
      desktopLinkScheme.installed,
    ]);
  });
});

/** Every role in a menu template, submenus included. */
const rolesIn = (items: ReadonlyArray<MenuItemConstructorOptions>): Array<string> =>
  items.flatMap((item) => [
    ...(item.role === undefined ? [] : [item.role]),
    ...(Array.isArray(item.submenu) ? rolesIn(item.submenu) : []),
  ]);

describe("The installed app's menu", () => {
  const roles = rolesIn(installedAppMenu);

  it("has no reload or developer tools", () => {
    for (const role of ["viewMenu", "reload", "forceReload", "toggleDevTools"]) {
      expect(roles).not.toContain(role);
    }
  });

  it("keeps text size and full screen", () => {
    expect(roles).toEqual(
      expect.arrayContaining(["resetZoom", "zoomIn", "zoomOut", "togglefullscreen"]),
    );
  });
});
