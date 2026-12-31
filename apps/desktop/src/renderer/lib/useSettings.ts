import type { WorkspacesViewEncoded } from "@zeke/shared";
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { focusSidebarToggle } from "./sidebarHidden.ts";
import { modalDialogIsOpen } from "./modalDialog.ts";
import {
  isSettingsSection,
  sectionAfterSwitch,
  type SettingsSection,
  settingsSectionOf,
  type SettingsSubpage,
} from "./settingsSections.ts";
import type { WorkspacesController } from "./useWorkspaces.ts";
import { type AccountWorkspace, entryKey, findSelectedEntry } from "./workspaces.ts";
import { pausePlayback } from "./mediaPlayback.ts";
import { selectWorkspaceAfterStudioSaves } from "./studioWorkspaceSwitch.ts";

/** Whether it can take the focus: not in a column that is hidden. */
const isInSight = (element: Element): boolean => element.closest("[hidden]") === null;

export interface SettingsController {
  /** The section on screen, or `undefined` while Settings is closed. */
  readonly section: SettingsSection | undefined;
  /** The page inside the section on screen, or `undefined` for the section itself. */
  readonly subpage: SettingsSubpage | undefined;
  /**
   * Opens Settings at `section` (General by default), or moves to it; at
   * its `subpage` when one is named. Closing gives the focus back to
   * `returnTo`, for an opener whose own focus is about to go (the quick
   * switcher's box); else to what has it now.
   */
  readonly open: (
    section?: SettingsSection,
    subpage?: SettingsSubpage,
    returnTo?: HTMLElement | null,
  ) => void;
  /** Shows `subpage` of the section on screen, or the section itself for `undefined`. */
  readonly showSubpage: (subpage: SettingsSubpage | undefined) => void;
  /** Closes Settings: the window shows what it showed before. */
  readonly close: () => void;
  /**
   * Switches to `entry` from Settings' own workspace switcher while keeping
   * Settings open on it (or the first section its role lists). Clears the
   * pending stay-open target if the switch fails or leaves selection unchanged.
   */
  readonly switchWorkspace: (entry: AccountWorkspace) => void;
}

/** Before the main process first answers with the workspaces. */
const notLoadedYet = "not-loaded-yet";

/**
 * Which workspace is selected, as one value: `${accountId}/${workspaceId}`,
 * `null` for none, or `notLoadedYet`.
 */
type SelectionKey = string | null;

const selectionKeyOf = (view: WorkspacesViewEncoded | undefined): SelectionKey => {
  if (view === undefined) {
    return notLoadedYet;
  }
  const selected = findSelectedEntry(view);
  return selected === undefined ? null : entryKey(selected);
};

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

/** The title of the page of Settings on screen, which takes the focus when Settings opens. */
export const settingsTitle = (): HTMLElement | null =>
  document.querySelector<HTMLElement>("main[data-settings-page] h1");

/**
 * Window state for Settings, which is a page of the window, not a dialog.
 * Like `useWorkspacePage`, it only says what is on screen: the section,
 * and a page of that section shown in its place (`subpage`, Updates'
 * release notes), which moving to a section or closing leaves. The workspace's
 * sidebar and page stay mounted, hidden, underneath, so closing Settings
 * shows them exactly as they were. Settings closes by itself when the
 * selected workspace changes for any reason (a click in the rail, a
 * workspace created or joined), so it never hides a workspace the person
 * did not open it from; except on Accounts, where signing out is what
 * moves the selection, and after Settings' own workspace switcher
 * (`switchWorkspace`), which stays on the section or the first one that
 * workspace's role lists.
 *
 * It opens from the account menu, from ⌘, (Ctrl+, elsewhere), which the
 * window answers itself because a development run keeps Electron's default
 * menu, and from the installed Mac app's Settings…, which the main process
 * passes on (`onOpenSettings`). The menu and the key both open General and
 * never toggle, so a press both of them see acts once. Neither opens it
 * while a modal dialog is open (`modalDialogIsOpen`): hiding the page
 * would hide the dialog and what was typed in it.
 *
 * Escape closes it, unless something on top used the key first: ui-sdk's
 * dialogs, menus, lists and popovers close on Escape from a listener on
 * the document, and mark the event handled (`preventDefault`). This
 * listener is on the window, which hears the key after the document, so
 * Escape that closed a confirmation never also closes Settings.
 *
 * Closing, for any reason, gives the focus back to what had it when
 * Settings opened, such as the message box or the account menu's button,
 * when the focus was in Settings and so dropped to `<body>` with it; if
 * that element is gone, to `fallbackFocus`. A click in the rail leaves
 * the focus on the rail.
 */
export function useSettings(
  workspaces: WorkspacesController,
  fallbackFocus: RefObject<HTMLElement | null>,
): SettingsController {
  const { view: workspacesView, actView: actWorkspacesView } = workspaces;
  const selectedKey = selectionKeyOf(workspacesView);
  // The section shown, with the selection when it was opened, and the
  // workspace Settings' own switcher is moving to, if any.
  const [opened, setOpened] = useState<{
    section: SettingsSection;
    key: SelectionKey;
    subpage?: SettingsSubpage | undefined;
    staysFor?: SelectionKey | undefined;
  }>();
  // React's way to adjust state from a change of what it depends on.
  if (opened !== undefined && opened.key !== selectedKey) {
    if (opened.key === notLoadedYet || opened.section === "accounts") {
      // The workspaces' first answer is not a move: it stays open. So does
      // Accounts, where signing out moves the selection itself and the
      // notice about it must stay on screen.
      setOpened({ section: opened.section, key: selectedKey, subpage: opened.subpage });
    } else if (opened.staysFor !== undefined && opened.staysFor === selectedKey) {
      // Settings' own switcher moved here: the same section, unless this
      // workspace's role does not list it.
      const selected = findSelectedEntry(workspacesView);
      if (selected === undefined) {
        setOpened(undefined);
      } else {
        const section = sectionAfterSwitch(opened.section, selected.workspace.role);
        setOpened({
          section,
          key: selectedKey,
          subpage: section === opened.section ? opened.subpage : undefined,
        });
      }
    } else {
      // The selection moved: closed, and forgotten at once, so moving back
      // to that workspace does not open Settings again.
      setOpened(undefined);
    }
  }
  // A render that sets the state above is thrown away and run again, so
  // it never reaches the screen with a stale section. A section of the
  // selected workspace's, with no workspace selected (the first answer
  // named none, or the selection went on Accounts), shows General: it has
  // nothing to show.
  const section =
    opened !== undefined &&
    settingsSectionOf(opened.section).group === "workspace" &&
    selectedKey === null
      ? "general"
      : opened?.section;
  const isOpen = section !== undefined;
  const returnFocusTo = useRef<Element | null>(null);
  const openedFrom = useRef<HTMLElement | null>(null);

  const open = useCallback(
    (
      next: SettingsSection = "general",
      subpage?: SettingsSubpage,
      returnTo: HTMLElement | null = null,
    ) => {
      openedFrom.current = returnTo;
      setOpened((current) => ({
        section: next,
        key: selectedKey,
        subpage,
        staysFor: current?.staysFor,
      }));
    },
    [selectedKey],
  );

  const showSubpage = useCallback(
    (subpage: SettingsSubpage | undefined) =>
      setOpened((current) => (current === undefined ? current : { ...current, subpage })),
    [],
  );

  const close = useCallback(() => setOpened(undefined), []);

  const switchWorkspace = useCallback(
    (entry: AccountWorkspace) => {
      const targetKey = entryKey(entry);
      setOpened((current) =>
        current === undefined ? current : { ...current, staysFor: targetKey },
      );
      void actWorkspacesView(() =>
        selectWorkspaceAfterStudioSaves(entry.accountId, entry.workspace.id),
      ).then((next) => {
        if (next === undefined || selectionKeyOf(next) !== targetKey) {
          setOpened((current) =>
            current?.staysFor === targetKey ? { ...current, staysFor: undefined } : current,
          );
        }
      });
    },
    [actWorkspacesView],
  );

  // The focus, once per opening and closing. A layout effect, so that:
  // on opening, it reads what had the focus before the page's title
  // takes the focus in a passive effect, and after the account menu's
  // popover gave the focus back to its button (the popover does so just
  // after asking to open, which is why `open` does not read the focus);
  // on closing, it runs right after Settings left the page, when focus
  // that was inside Settings has dropped to `<body>`, and what Settings
  // covered is shown again.
  useLayoutEffect(() => {
    if (isOpen) {
      returnFocusTo.current = openedFrom.current ?? document.activeElement;
      // The main column stays mounted, hidden, under Settings: a video or a
      // sound playing there would go on with no control in sight.
      pausePlayback();
      return;
    }
    const stored = returnFocusTo.current;
    returnFocusTo.current = null;
    openedFrom.current = null;
    const focused = document.activeElement;
    if (stored === null || (focused !== null && focused !== document.body && isInSight(focused))) {
      // Never opened, or the focus is somewhere on purpose (the rail).
      return;
    }
    const wanted =
      stored instanceof HTMLElement && stored !== document.body && stored.isConnected
        ? stored
        : fallbackFocus.current;
    if (wanted !== null && isInSight(wanted)) {
      wanted.focus();
    } else {
      focusSidebarToggle();
    }
  }, [isOpen, fallbackFocus]);

  useEffect(
    () =>
      window.zeke.onOpenSettings((name) => {
        if (isSettingsSection(name) && !modalDialogIsOpen()) {
          open(name);
        }
      }),
    [open],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) {
        return;
      }
      if (isSettingsShortcut(event)) {
        event.preventDefault();
        if (!modalDialogIsOpen()) {
          open("general");
        }
      } else if (event.key === "Escape" && isOpen) {
        event.preventDefault();
        close();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, open, close]);

  return { section, subpage: opened?.subpage, open, showSubpage, close, switchWorkspace };
}
