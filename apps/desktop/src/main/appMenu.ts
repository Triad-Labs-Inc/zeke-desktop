import type { MenuItemConstructorOptions } from "electron";

/**
 * The application menu of an installed build on macOS. A development run
 * keeps Electron's default menu, with Reload and the developer tools.
 *
 * There is no View menu: an installed app has no Reload, Force Reload or
 * Toggle Developer Tools item, so it has no shortcut for them either
 * (Electron's default menu binds Command-R and Option-Command-I). Every item
 * is one of Electron's roles, which give it the system's label, shortcut and
 * action; About shows the version from the bundle.
 *
 * A plain template, without Electron, so tests can read it; `index.ts`
 * builds and sets the menu.
 */
export const installedAppMenu = (appName: string): Array<MenuItemConstructorOptions> => [
  {
    label: appName,
    submenu: [
      { role: "about" },
      { type: "separator" },
      { role: "hide" },
      { role: "hideOthers" },
      { role: "unhide" },
      { type: "separator" },
      { role: "quit" },
    ],
  },
  {
    role: "editMenu",
    submenu: [
      { role: "undo" },
      { role: "redo" },
      { type: "separator" },
      { role: "cut" },
      { role: "copy" },
      { role: "paste" },
      { role: "selectAll" },
    ],
  },
  {
    role: "windowMenu",
    submenu: [
      { role: "minimize" },
      { role: "zoom" },
      { type: "separator" },
      { role: "front" },
      { type: "separator" },
      { role: "close" },
    ],
  },
];
