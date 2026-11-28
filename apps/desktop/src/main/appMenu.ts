import type { MenuItemConstructorOptions } from "electron";

/**
 * The application menu of an installed build on macOS. A development run
 * keeps Electron's default menu, with Reload and the developer tools.
 *
 * Electron's own role menus, which fill themselves with the system's items,
 * labels and shortcuts: the app menu (About with the app's name and version,
 * Services, Hide, Quit), File (Close Window), Edit and Window. There is no
 * View menu: only that one holds Reload, Force Reload and Toggle Developer
 * Tools, so the installed app has neither the items nor their shortcuts.
 *
 * A plain template, without Electron, so tests can read it; `index.ts`
 * builds and sets the menu.
 */
export const installedAppMenu: Array<MenuItemConstructorOptions> = [
  { role: "appMenu" },
  { role: "fileMenu" },
  { role: "editMenu" },
  { role: "windowMenu" },
];
