/**
 * Who the app is to the operating system. Plain values, without Electron,
 * so the packager settings (`electron-builder.ts`) and tests can import
 * them.
 */

/** The bundle id on macOS and the Application User Model ID on Windows. */
export const appId = "so.zeke.desktop";

/**
 * The name of the installed app: its bundle, its menu and its data folder.
 *
 * Electron names two things after `productName` in the `package.json` it
 * starts from, else `name`: the user-data folder (on macOS
 * `~/Library/Application Support/<name>`, holding the accounts, the cache
 * and the single-instance lock) and the Keychain item `<name> Safe Storage`
 * that encrypts the saved sessions. So the packager writes this name as
 * `productName` into the copy of `package.json` inside the installed app
 * only (`extraMetadata` in `electron-builder.ts`), and a development run,
 * which reads the repository's `package.json`, stays `@zeke/desktop`, apart
 * from it. Never put `productName` in the repository's `package.json`, nor
 * make its `name` this one: a development run would take it too and share
 * the installed app's data (`test/packagedApp.test.ts` guards both).
 */
export const installedAppName = "Zeke";
