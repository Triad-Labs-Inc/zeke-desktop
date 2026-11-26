import { registerHooks } from "node:module";

/**
 * THROWAWAY first-days check helper, not product code.
 *
 * Electron cannot start on a machine without a display and its system
 * libraries, but the sign-in code of `@better-auth/electron/client` only
 * needs a few Electron calls. Load this file with `node --import` to make
 * `import ... from "electron"` load a small stand-in:
 *
 * - `shell.openExternal(url)` records the URL instead of opening a browser.
 * - `safeStorage` reports encryption as unavailable, so the plugin keeps its
 *   (unused) cookie jar in memory.
 * - `process.type` is set to "browser", the value Electron's main process
 *   has, because the plugin refuses to run anywhere else.
 *
 * Nothing here is used by the app itself.
 */

/** URLs the plugin asked the "system browser" to open, in order. */
export const openedUrls: Array<string> = [];

const stubApp = {
  userAgentFallback: "ZekeDesktopFirstDaysCheck",
  getPath: () => process.cwd(),
  getName: () => "zeke-desktop-check",
  getVersion: () => "0.0.0",
};

const shell = {
  openExternal: async (url: string) => {
    openedUrls.push(url);
  },
};

/** What `import electron from "electron"` returns under this stub. */
export default {
  app: stubApp,
  shell,
  safeStorage: { isEncryptionAvailable: () => false },
  webContents: { getFocusedWebContents: () => null },
  BrowserWindow: { getAllWindows: () => [] },
  net: { fetch },
};

export { shell };

Object.defineProperty(process, "type", { value: "browser" });

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") {
      return { url: import.meta.url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
