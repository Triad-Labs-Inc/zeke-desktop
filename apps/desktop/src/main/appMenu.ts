import type { MenuItemConstructorOptions } from "electron";
import { installedAppName } from "./appIdentity.ts";

/**
 * The application menu of an installed build on macOS. A development run
 * keeps Electron's default menu, with Reload and the developer tools.
 *
 * Electron's own role menus, which fill themselves with the system's items,
 * labels and shortcuts: File (Close Window), Edit and Window. The app menu
 * is written out instead of taking the `appMenu` role, which cannot take
 * an item of ours: About (with the app's name and version), Check for
 * Updates…, Services, Hide, Hide Others, Show All and Quit, each by its
 * role but ours. macOS titles the first menu with the app's name. The View
 * menu is written out instead of taking the `viewMenu` role, which would
 * add Reload, Force Reload and Toggle Developer Tools with their
 * shortcuts: it keeps only text size and full screen.
 *
 * A plain template, without Electron, so tests can read it; `index.ts`
 * builds and sets the menu, with `checkForUpdates` from the updates, which
 * is `undefined` for a build that does not update itself (one signed ad
 * hoc): it gets no Check for Updates….
 */
export const installedAppMenu = (
  checkForUpdates: (() => void) | undefined,
): Array<MenuItemConstructorOptions> => [
  {
    label: installedAppName,
    submenu: [
      { role: "about" },
      ...(checkForUpdates === undefined
        ? []
        : [{ label: "Check for Updates…", click: checkForUpdates }]),
      { type: "separator" },
      { role: "services" },
      { type: "separator" },
      { role: "hide" },
      { role: "hideOthers" },
      { role: "unhide" },
      { type: "separator" },
      { role: "quit" },
    ],
  },
  { role: "fileMenu" },
  { role: "editMenu" },
  {
    label: "View",
    submenu: [
      { role: "resetZoom" },
      { role: "zoomIn" },
      { role: "zoomOut" },
      { type: "separator" },
      { role: "togglefullscreen" },
    ],
  },
  { role: "windowMenu" },
];
