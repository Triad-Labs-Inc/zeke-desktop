import type { SettingsSection, SettingsSubpage } from "./settingsSections.ts";
import type { AccountWorkspace } from "./workspaces.ts";

export interface SettingsController {
  /** The section on screen, or `undefined` while Settings is closed. */
  readonly section: SettingsSection | undefined;
  /** The page inside the section on screen, or `undefined` for the section itself. */
  readonly subpage: SettingsSubpage | undefined;
  /**
   * Opens Settings at `section` (General by default), or moves to it; at
   * its `subpage` when one is named.
   */
  readonly open: (section?: SettingsSection, subpage?: SettingsSubpage) => void;
  /** Shows `subpage` of the section on screen, or the section itself for `undefined`. */
  readonly showSubpage: (subpage: SettingsSubpage | undefined) => void;
  /** Closes the active window overlay (Settings or Help): the window shows what it showed before. */
  readonly close: () => void;
  /**
   * Switches to `entry` from Settings' own workspace switcher while keeping
   * Settings open on it (or the first section its role lists). Clears the
   * pending stay-open target if the switch fails or leaves selection unchanged.
   */
  readonly switchWorkspace: (entry: AccountWorkspace) => void;
}

/**
 * Whether the window runs on macOS. Only macOS has an inset title bar
 * (`windowFrameFor` in the main process), which the preload already
 * hands the page, so no call is needed to ask.
 */
const onMac = () => window.zeke.titleBar === "inset";

/** The shortcut that opens Settings, as the account menu shows it. */
export const settingsShortcutLabel = () => (onMac() ? "⌘," : "Ctrl+,");

/** The View menu's zoom keys, as Settings names them. */
export const zoomShortcutLabels = () =>
  onMac() ? { in: "⌘+", out: "⌘−" } : { in: "Ctrl++", out: "Ctrl+−" };

/** The same shortcut, as `aria-keyshortcuts` names it for screen readers. */
export const settingsShortcutKeys = () => (onMac() ? "Meta+," : "Control+,");

/** Whether `event` is ⌘, on macOS, or Ctrl+, elsewhere, with no other modifier. */
export function isSettingsShortcut(event: KeyboardEvent) {
  const command = onMac() ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  return event.key === "," && command && !event.altKey && !event.shiftKey;
}
