import type { FontChoice, ThemeChoice } from "@zeke/shared";
import type { MenuItemConstructorOptions } from "electron";
import type { EditCommand } from "../editMenuIpc.ts";
import { fontChoices, fontLabels } from "../fontChoice.ts";
import { installedAppName } from "./appIdentity.ts";

/** The theme or the font items' part of the menu: which is chosen, and what a click does. */
export interface ChoiceMenu<Choice> {
  readonly chosen: Choice;
  choose(choice: Choice): void;
}

/** The View menu's parts that the appearance gives. */
export interface AppearanceMenus {
  readonly theme: ChoiceMenu<ThemeChoice>;
  readonly font: ChoiceMenu<FontChoice>;
}

/** The Edit menu's part: the commands the window answers itself, and how it is told. */
export interface EditMenu {
  readonly taken: ReadonlyArray<EditCommand>;
  send(command: EditCommand): void;
}

/**
 * Electron's own Edit menu while the window takes no command, so text
 * fields, and the system's panels, keep the system's behaviour whole. Else
 * the same items written out, with the taken ones sent to the window.
 */
const editMenuOf = (edit: EditMenu): MenuItemConstructorOptions => {
  if (edit.taken.length === 0) return { role: "editMenu" };
  const item = (
    role: EditCommand,
    label: string,
    accelerator?: string,
  ): MenuItemConstructorOptions =>
    edit.taken.includes(role)
      ? {
          label,
          click: () => edit.send(role),
          ...(accelerator === undefined ? {} : { accelerator }),
        }
      : { role };
  return {
    label: "Edit",
    submenu: [
      item("undo", "Undo", "CommandOrControl+Z"),
      item("redo", "Redo", "Shift+CommandOrControl+Z"),
      { type: "separator" },
      { role: "cut" },
      { role: "copy" },
      { role: "paste" },
      { role: "pasteAndMatchStyle" },
      item("delete", "Delete"),
      item("selectAll", "Select All", "CommandOrControl+A"),
    ],
  };
};

/**
 * The id of each theme item, so the appearance can check the one chosen
 * in the window too. Adjacent radio items form one group: macOS checks the
 * one clicked.
 */
export const themeMenuItemId: Record<ThemeChoice, string> = {
  system: "theme-system",
  light: "theme-light",
  dark: "theme-dark",
};

/** The id of each font item, like {@link themeMenuItemId}. */
export const fontMenuItemId: Record<FontChoice, string> = {
  default: "font-default",
  opendyslexic: "font-opendyslexic",
  mono: "font-mono",
};

const themeChoices: ReadonlyArray<{ readonly choice: ThemeChoice; readonly label: string }> = [
  { choice: "system", label: "System" },
  { choice: "light", label: "Light" },
  { choice: "dark", label: "Dark" },
];

/**
 * The application menu of an installed build on macOS. A development run
 * keeps Electron's default menu, with Reload and the developer tools.
 *
 * Electron's own role menus, which fill themselves with the system's items,
 * labels and shortcuts: File (Close Window), Edit (see `editMenuOf`) and Window. The app menu
 * is written out instead of taking the `appMenu` role, which cannot take
 * an item of ours: About (with the app's name and version), Check for
 * Updates…, Settings… (⌘,), Services, Hide, Hide Others, Show All and
 * Quit, each by its role but ours. macOS titles the first menu with the
 * app's name. The View menu is written out instead of taking the
 * `viewMenu` role, which would add Reload, Force Reload and Toggle
 * Developer Tools with their shortcuts: it keeps the theme (System,
 * Light, Dark), the font, zoom and full screen.
 *
 * A plain template, without Electron, so tests can read it; `index.ts`
 * builds and sets the menu, with `checkForUpdates`, which opens Settings at
 * Updates in the window and starts a check there (no dialog answers it),
 * and is `undefined` for a build that does not update itself (one signed
 * ad hoc): it gets no Check for Updates…, `theme` and `font` from the appearance, and
 * `openSettings`, which tells the window to open Settings. The window also
 * answers ⌘, itself, for a development run's default menu; both open
 * Settings at General, so a press seen by both acts once. Help holds only
 * the licences of the software in the app (`openNotices`).
 */
export const installedAppMenu = (
  checkForUpdates: (() => void) | undefined,
  { theme, font }: AppearanceMenus,
  openSettings: () => void,
  edit: EditMenu,
  openNotices: () => void,
): Array<MenuItemConstructorOptions> => [
  {
    label: installedAppName,
    submenu: [
      { role: "about" },
      ...(checkForUpdates === undefined
        ? []
        : [{ label: "Check for Updates…", click: checkForUpdates }]),
      { type: "separator" },
      { label: "Settings…", accelerator: "CommandOrControl+,", click: openSettings },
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
  editMenuOf(edit),
  {
    label: "View",
    submenu: [
      ...themeChoices.map(({ choice, label }): MenuItemConstructorOptions => ({
        id: themeMenuItemId[choice],
        label,
        type: "radio",
        checked: theme.chosen === choice,
        click: () => theme.choose(choice),
      })),
      { type: "separator" },
      {
        label: "Font",
        submenu: fontChoices.map((choice): MenuItemConstructorOptions => ({
          id: fontMenuItemId[choice],
          label: fontLabels[choice],
          type: "radio",
          checked: font.chosen === choice,
          click: () => font.choose(choice),
        })),
      },
      { type: "separator" },
      { role: "resetZoom" },
      { role: "zoomIn" },
      { role: "zoomOut" },
      { type: "separator" },
      { role: "togglefullscreen" },
    ],
  },
  { role: "windowMenu" },
  { role: "help", submenu: [{ label: "Third-Party Notices", click: openNotices }] },
];
