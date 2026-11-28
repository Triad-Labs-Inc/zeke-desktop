import type { DesktopBuild } from "@zeke/shared/desktopSignIn";

/**
 * Who the app is to the operating system. Plain values, without Electron,
 * so the packager settings (`electron-builder.ts`) and tests can import
 * them; `index.ts` applies them.
 */

/** The bundle id on macOS and the Application User Model ID on Windows. */
export const appId = "so.zeke.desktop";

/** The name of the installed app: its bundle, its menu and its data folder. */
export const installedAppName = "Zeke";

/**
 * The name this run gives itself before anything touches its data, or
 * `undefined` to keep the one Electron took from `package.json`.
 *
 * Electron names three things after the app's name: the user-data folder
 * (on macOS `~/Library/Application Support/<name>`, which holds the
 * accounts, the cache and the single-instance lock), and the Keychain item
 * `<name> Safe Storage` that encrypts the saved sessions. Electron takes
 * the name from `productName` in `package.json`, else `name`. Ours has no
 * `productName` (`@zeke/desktop` is the name), and the packager copies it
 * into the installed app as it is, so without this an installed app would
 * share a development run's folder and Keychain item.
 *
 * - An installed build is `Zeke`.
 * - A development run keeps `@zeke/desktop`, where maintainers' development
 *   data already is.
 */
export const appNameFor = (build: DesktopBuild): string | undefined =>
  build === "installed" ? installedAppName : undefined;
