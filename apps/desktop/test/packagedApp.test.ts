import { desktopLinkScheme, type FontChoice, type ThemeChoice } from "@zeke/shared";
import { macChips, macReleaseFiles, macUpdateFeedUrl } from "@zeke/shared/desktopDownloads";
import type { Configuration, MacConfiguration, TargetConfiguration } from "electron-builder";
import type { MenuItemConstructorOptions } from "electron";
import { readFileSync } from "node:fs";
import path from "node:path";
import plist from "plist";
import { describe, expect, it } from "vitest";
import packagerConfig, { packagerConfigFor } from "../electron-builder.ts";
import packageJson from "../package.json" with { type: "json" };
import {
  forbiddenArchiveFileReason,
  forbiddenResourceFileReason,
  ironcalcWasmArchivePath,
  requiredArchiveFiles,
} from "../scripts/packaged-app-rules.ts";
import { installedAppName } from "../src/main/appIdentity.ts";
import type { EditCommand } from "../src/editMenuIpc.ts";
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

  // Nothing is ever uploaded by electron-builder; the release job uploads.
  it("never lets electron-builder publish", () => {
    for (const script of [
      packageJson.scripts.dist,
      packageJson.scripts["dist:dir"],
      packageJson.scripts["dist:package"],
    ]) {
      expect(script).toContain("--publish never");
    }
  });
});

/** The Mac settings of `config`. */
const macOf = (config: Configuration): MacConfiguration => config.mac ?? {};

/** The file name an artifact name pattern gives one chip's file of `version`. */
const expand = (pattern: string | null | undefined, version: string, chip: string, ext: string) =>
  String(pattern)
    .replaceAll("${productName}", installedAppName)
    .replaceAll("${version}", version)
    .replaceAll("${arch}", chip)
    .replaceAll("${ext}", ext);

/** A release's environment: a certificate and the notarisation key. */
const releaseEnvironment = {
  CSC_LINK: "certificate.p12",
  APPLE_API_KEY: "AuthKey.p8",
  APPLE_API_KEY_ID: "key-id",
  APPLE_API_ISSUER: "issuer-id",
};

describe("The packager settings", () => {
  it("claim the installed app's link scheme, and not the development one", () => {
    const protocols = [packagerConfig.protocols ?? []].flat();
    expect(protocols.flatMap((protocol) => protocol.schemes)).toEqual([
      desktopLinkScheme.installed,
    ]);
  });

  it("build a DMG and an update zip for each chip", () => {
    const targets = [macOf(packagerConfig).target ?? []]
      .flat()
      .map((target: string | TargetConfiguration) =>
        typeof target === "string" ? { target } : target,
      );
    expect(targets).toEqual([
      { target: "dmg", arch: [...macChips] },
      { target: "zip", arch: [...macChips] },
    ]);
  });

  // The server serves these names and the release job uploads them.
  it("name each file as @zeke/shared/desktopDownloads does", () => {
    for (const chip of macChips) {
      expect(expand(packagerConfig.dmg?.artifactName, "1.2.3", chip, "dmg")).toBe(
        macReleaseFiles.diskImage("1.2.3", chip),
      );
      expect(expand(macOf(packagerConfig).artifactName, "1.2.3", chip, "zip")).toBe(
        macReleaseFiles.updateArchive("1.2.3", chip),
      );
    }
  });

  it("write the one update address into a release, for a provider that uploads nothing", () => {
    expect(packagerConfigFor(releaseEnvironment).publish).toEqual({
      provider: "generic",
      url: macUpdateFeedUrl,
    });
  });

  // An ad-hoc build could never install an update, so it never looks for one.
  it("write no update address into any other build", () => {
    expect(packagerConfigFor({}).publish).toBeNull();
  });

  // See `extendInfo` in `electron-builder.ts` and the top of `updateRules.ts`.
  it("have Squirrel.Mac refuse to install a lower version", () => {
    expect(macOf(packagerConfig).extendInfo).toEqual({ ElectronSquirrelPreventDowngrades: true });
  });

  it("ship the third-party notices once, where another app can open them", () => {
    expect(packagerConfig.extraResources).toEqual([
      { from: "out/third-party-notices.txt", to: "third-party-notices.txt" },
    ]);
    expect(packagerConfig.files).toContain("!out/third-party-notices.txt");
  });

  // See `electronFuses` in `electron-builder.ts`.
  it("keep every Electron fuse as it is", () => {
    expect(packagerConfig.electronFuses).toEqual({
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      onlyLoadAppFromAsar: true,
      enableEmbeddedAsarIntegrityValidation: true,
    });
  });

  it("sign ad hoc, without the hardened runtime or notarising, with no certificate", () => {
    for (const env of [{}, { CSC_LINK: " ", CSC_NAME: "" }, { APPLE_API_KEY: "AuthKey.p8" }]) {
      const config = packagerConfigFor(env);
      expect(macOf(config)).toMatchObject({
        identity: "-",
        hardenedRuntime: false,
        notarize: false,
      });
      expect(config.dmg?.sign).toBe(false);
      expect(config.forceCodeSigning).toBe(false);
    }
  });

  it("sign a release with the certificate electron-builder finds, hardened and notarised", () => {
    for (const certificate of [{ CSC_LINK: "certificate.p12" }, { CSC_NAME: "Zeke" }]) {
      const config = packagerConfigFor({ ...releaseEnvironment, CSC_LINK: "", ...certificate });
      expect(macOf(config)).not.toHaveProperty("identity");
      expect(macOf(config)).toMatchObject({ hardenedRuntime: true, notarize: true });
      expect(config.dmg?.sign).toBe(true);
      expect(config.forceCodeSigning).toBe(true);
      // Signing changes nothing else but the update address.
      const unsigned = packagerConfigFor({});
      expect({ ...config, mac: {}, dmg: {}, forceCodeSigning: false, publish: null }).toEqual({
        ...unsigned,
        mac: {},
        dmg: {},
        forceCodeSigning: false,
      });
      const { identity: _identity, ...unsignedMac } = macOf(unsigned);
      expect({ ...macOf(config), hardenedRuntime: false, notarize: false }).toEqual(unsignedMac);
    }
  });

  it("refuse a signed build that could not be notarised", () => {
    expect(() =>
      packagerConfigFor({ ...releaseEnvironment, APPLE_API_KEY_ID: "", APPLE_API_ISSUER: " " }),
    ).toThrow("APPLE_API_KEY_ID, APPLE_API_ISSUER are not set");
  });

  // The hardened runtime grants nothing else; see the file's comment.
  it("give the app the one entitlement V8 needs, and nothing else", () => {
    const file = path.join(import.meta.dirname, "..", "build", "entitlements.mac.plist");
    expect(plist.parse(readFileSync(file, "utf8"))).toEqual({
      "com.apple.security.cs.allow-jit": true,
    });
  });

  it("omit node_modules and duplicate bundled Claude CLI binaries from packaged builds", () => {
    const files = [packagerConfig.files ?? []].flat();
    expect(files).toContain("!**/node_modules/**");
    expect(files).toContain("!**/claude-agent-sdk-*/**");
    expect(files).toContain("!**/vendor/ripgrep/**");
    expect(packageJson.devDependencies["@anthropic-ai/claude-agent-sdk"]).toMatch(
      /^\d+\.\d+\.\d+$/,
    );

    expect(requiredArchiveFiles).toEqual([
      "package.json",
      "out/main/index.js",
      "out/main/runner.js",
      "out/main/studioIndexWorker.js",
      "out/main/studioSheetsWorker.js",
      ironcalcWasmArchivePath,
      "out/preload/index.cjs",
      "out/renderer/index.html",
    ]);
    for (const required of requiredArchiveFiles) {
      expect(forbiddenArchiveFileReason(required)).toBeUndefined();
    }
    expect(forbiddenArchiveFileReason("vendor/ironcalc_wasm_bg.wasm")).toBeDefined();
    expect(forbiddenArchiveFileReason("out/main/unexpected.wasm")).toBeDefined();
    expect(forbiddenArchiveFileReason("out/main/native.node")).toBeDefined();
    expect(forbiddenArchiveFileReason("out/main/libfoo.dylib")).toBeDefined();
    expect(forbiddenArchiveFileReason("out/main/agy")).toBeDefined();
    expect(forbiddenArchiveFileReason("out/main/codex")).toBeDefined();
    expect(
      forbiddenArchiveFileReason("node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude"),
    ).toBeDefined();
    expect(forbiddenArchiveFileReason("out/main/cli.js")).toBeDefined();
    expect(forbiddenArchiveFileReason("out/main/claude")).toBeDefined();
    expect(forbiddenArchiveFileReason("out/main/vendor/ripgrep/rg")).toBeDefined();
    expect(forbiddenArchiveFileReason("out/main/index.js.MAP")).toBeDefined();
    expect(forbiddenArchiveFileReason("out/main/helper.TS")).toBeDefined();
    expect(forbiddenArchiveFileReason("out/main/.ENV.local")).toBeDefined();

    expect(forbiddenResourceFileReason("app.asar")).toBeUndefined();
    expect(forbiddenResourceFileReason("icon.icns")).toBeUndefined();
    expect(forbiddenResourceFileReason("en.lproj/InfoPlist.strings")).toBeUndefined();
    expect(
      forbiddenResourceFileReason(
        "app.asar.unpacked/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude",
      ),
    ).toBeDefined();
    expect(
      forbiddenResourceFileReason("app.asar.unpacked/out/main/ironcalc_wasm_bg.wasm"),
    ).toBeDefined();
    expect(forbiddenResourceFileReason("App.asar.unpacked/native.node")).toBeDefined();
    expect(forbiddenResourceFileReason("vendor/extra.WASM")).toBeDefined();
    expect(forbiddenResourceFileReason("libfoo.dylib")).toBeDefined();
    expect(forbiddenResourceFileReason("en.lproj/unexpected.wasm")).toBeDefined();
    expect(forbiddenResourceFileReason("en.lproj/claude")).toBeDefined();
    expect(forbiddenResourceFileReason("bin/claude")).toBeDefined();
    expect(forbiddenResourceFileReason("vendor/ripgrep/rg")).toBeDefined();
  });
});

/** Every role in a menu template, submenus included. */
const rolesIn = (items: ReadonlyArray<MenuItemConstructorOptions>): Array<string> =>
  items.flatMap((item) => [
    ...(item.role === undefined ? [] : [item.role]),
    ...(Array.isArray(item.submenu) ? rolesIn(item.submenu) : []),
  ]);

/** What the menu's Check for Updates… runs, here nothing. */
const checkForUpdates = () => {};

/** What the menu's Settings… runs, here nothing. */
const openSettings = () => {};

const openNotices = () => {};

/** The theme and font items' parts, recording each one a click chooses. */
const appearanceMenus = (theme: ThemeChoice, font: FontChoice = "default") => {
  const chosenThemes: Array<ThemeChoice> = [];
  const chosenFonts: Array<FontChoice> = [];
  return {
    theme: { chosen: theme, choose: (choice: ThemeChoice) => void chosenThemes.push(choice) },
    font: { chosen: font, choose: (choice: FontChoice) => void chosenFonts.push(choice) },
    chosenThemes,
    chosenFonts,
  };
};

/** The Edit menu's part while the window answers `taken` itself; `sent` keeps what it was sent. */
const editMenu = (...taken: ReadonlyArray<EditCommand>) => {
  const sent: Array<EditCommand> = [];
  return { taken, send: (command: EditCommand) => void sent.push(command), sent };
};

/** The items of the View menu of `menu`. */
const viewMenuItems = (menu: ReadonlyArray<MenuItemConstructorOptions>) => menuNamed(menu, "View");

const menuNamed = (menu: ReadonlyArray<MenuItemConstructorOptions>, label: string) => {
  const submenu = menu.find((item) => item.label === label)?.submenu;
  return Array.isArray(submenu) ? submenu : [];
};

/** The labels, roles and separators of the app menu (the first) of `menu`. */
const appMenuItems = (menu: ReadonlyArray<MenuItemConstructorOptions>) => {
  const submenu = menu[0]?.submenu;
  return Array.isArray(submenu) ? submenu : [];
};

describe("The installed app's menu", () => {
  const menu = installedAppMenu(
    checkForUpdates,
    appearanceMenus("system"),
    openSettings,
    editMenu(),
    openNotices,
  );
  const roles = rolesIn(menu);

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

  it("offers Check for Updates… under About, beside the app menu's usual items", () => {
    const items = appMenuItems(menu);
    expect(items.map((item) => item.role ?? item.label ?? item.type)).toEqual([
      "about",
      "Check for Updates…",
      "separator",
      "Settings…",
      "separator",
      "services",
      "separator",
      "hide",
      "hideOthers",
      "unhide",
      "separator",
      "quit",
    ]);
    expect(items[1]?.click).toBe(checkForUpdates);
  });

  it("holds the licences of the software in the app in Help, and nothing else", () => {
    const help = menu.find((item) => item.role === "help")?.submenu;
    expect(help).toEqual([{ label: "Third-Party Notices", click: openNotices }]);
  });

  it("offers Settings… with ⌘, after Check for Updates…, as macOS apps do", () => {
    const items = appMenuItems(menu);
    expect(items[3]?.label).toBe("Settings…");
    expect(items[3]?.accelerator).toBe("CommandOrControl+,");
    expect(items[3]?.click).toBe(openSettings);
  });

  it("starts View with the three themes, the chosen one checked", () => {
    const theme = appearanceMenus("dark");
    const items = viewMenuItems(
      installedAppMenu(checkForUpdates, theme, openSettings, editMenu(), openNotices),
    );
    expect(
      items.slice(0, 4).map(({ id, label, type, checked }) => ({ id, label, type, checked })),
    ).toEqual([
      { id: "theme-system", label: "System", type: "radio", checked: false },
      { id: "theme-light", label: "Light", type: "radio", checked: false },
      { id: "theme-dark", label: "Dark", type: "radio", checked: true },
      { id: undefined, label: undefined, type: "separator", checked: undefined },
    ]);
    expect(items.slice(4).map((item) => item.role ?? item.label ?? item.type)).toEqual([
      "Font",
      "separator",
      "resetZoom",
      "zoomIn",
      "zoomOut",
      "separator",
      "togglefullscreen",
    ]);
  });

  it("offers the fonts in View, the chosen one checked, and chooses the one clicked", () => {
    const menus = appearanceMenus("system", "mono");
    const fonts = viewMenuItems(
      installedAppMenu(checkForUpdates, menus, openSettings, editMenu(), openNotices),
    ).find((item) => item.label === "Font")?.submenu;
    const items = Array.isArray(fonts) ? fonts : [];
    expect(items.map(({ id, label, type, checked }) => ({ id, label, type, checked }))).toEqual([
      { id: "font-default", label: "Default", type: "radio", checked: false },
      { id: "font-opendyslexic", label: "OpenDyslexic", type: "radio", checked: false },
      { id: "font-mono", label: "Mono", type: "radio", checked: true },
    ]);
    const click = items[1]?.click;
    if (click !== undefined) Reflect.apply(click, undefined, []);
    expect(menus.chosenFonts).toEqual(["opendyslexic"]);
  });

  it("chooses the theme of the item clicked", () => {
    const theme = appearanceMenus("system");
    const items = viewMenuItems(
      installedAppMenu(checkForUpdates, theme, openSettings, editMenu(), openNotices),
    );
    const click = items[1]?.click;
    expect(click).toBeTypeOf("function");
    // Electron passes the item, the window and the event; the click needs none of them.
    if (click !== undefined) Reflect.apply(click, undefined, []);
    expect(theme.chosenThemes).toEqual(["light"]);
  });

  it("leaves Edit to the system while the window takes none of its commands", () => {
    expect(menu.some((item) => item.role === "editMenu")).toBe(true);
  });

  it("sends the window only the Edit commands it takes, under their usual keys", () => {
    const edit = editMenu("undo", "redo");
    const items = menuNamed(
      installedAppMenu(checkForUpdates, appearanceMenus("system"), openSettings, edit, openNotices),
      "Edit",
    );
    expect(
      items.map((item) => item.role ?? `${item.label ?? item.type} ${item.accelerator ?? ""}`),
    ).toEqual([
      "Undo CommandOrControl+Z",
      "Redo Shift+CommandOrControl+Z",
      "separator ",
      "cut",
      "copy",
      "paste",
      "pasteAndMatchStyle",
      "delete",
      "selectAll",
    ]);
    for (const { click } of items) {
      if (click !== undefined) Reflect.apply(click, undefined, []);
    }
    expect(edit.sent).toEqual(["undo", "redo"]);
  });

  // A build signed ad hoc never updates itself: the item would do nothing.
  it("has no Check for Updates… in a build that does not update itself", () => {
    const items = appMenuItems(
      installedAppMenu(undefined, appearanceMenus("system"), openSettings, editMenu(), openNotices),
    );
    expect(items.map((item) => item.role ?? item.label ?? item.type)).toEqual([
      "about",
      "separator",
      "Settings…",
      "separator",
      "services",
      "separator",
      "hide",
      "hideOthers",
      "unhide",
      "separator",
      "quit",
    ]);
  });
});
