import type { WorkspacesViewEncoded } from "@zeke/shared";
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { HelpViewId } from "./helpTopics.ts";
import { pausePlayback } from "./mediaPlayback.ts";
import { modalDialogIsOpen } from "./modalDialog.ts";
import {
  isSettingsSection,
  sectionAfterSwitch,
  type SettingsSection,
  settingsSectionOf,
  type SettingsSubpage,
} from "./settingsSections.ts";
import { focusSidebarToggle } from "./sidebarHidden.ts";
import { selectWorkspaceAfterStudioSaves } from "./studioWorkspaceSwitch.ts";
import { isSettingsShortcut, type SettingsController } from "./useSettings.ts";
import type { WorkspacesController } from "./useWorkspaces.ts";
import { type AccountWorkspace, entryKey, findSelectedEntry } from "./workspaces.ts";

/** Whether it can take the focus: not in a column that is hidden. */
const isInSight = (element: Element): boolean => element.closest("[hidden]") === null;

export interface HelpController {
  /** Whether the Help Center is open over the workspace. */
  readonly isOpen: boolean;
  /** Active view: `"overview"` (all topics & quick tasks) or a specific guide id. */
  readonly topic: HelpViewId;
  /** Optional section anchor to scroll into view when jumping from Overview or Search. */
  readonly sectionId: string | undefined;
  /** Monotonic counter so re-clicking the same section anchor still scrolls it into view. */
  readonly jumpToken: number;
  /** Current search query inside Help; cleared automatically when Help closes or navigates. */
  readonly searchQuery: string;
  /** Opens Help at `topic` (defaults to `"overview"` when closed, or keeps current topic when open). */
  readonly open: (topic?: HelpViewId, sectionId?: string) => void;
  /** Updates the Help search query while Help is open. */
  readonly setSearchQuery: (query: string) => void;
  /** Closes Help: the window shows what it showed before. */
  readonly close: () => void;
}

export interface WindowOverlayController {
  readonly settings: SettingsController;
  readonly help: HelpController;
  readonly isOpen: boolean;
  /** Closes whichever overlay (Settings or Help) is open. */
  readonly close: () => void;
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

type OverlayState =
  | {
      readonly kind: "settings";
      readonly section: SettingsSection;
      readonly key: SelectionKey;
      readonly subpage?: SettingsSubpage | undefined;
      readonly staysFor?: SelectionKey | undefined;
    }
  | {
      readonly kind: "help";
      readonly topic: HelpViewId;
      readonly sectionId?: string | undefined;
      readonly jumpToken: number;
      readonly searchQuery: string;
      readonly key: SelectionKey;
    };

/**
 * Shared window-overlay state for Settings and Help. Only one overlay can be
 * open at a time, mounted in place of the workspace sidebar and main column
 * while the workspace stays mounted and `hidden` underneath so scroll
 * position, drafts, and open threads survive.
 */
export function useWindowOverlay(
  workspaces: WorkspacesController,
  fallbackFocus: RefObject<HTMLElement | null>,
): WindowOverlayController {
  const { view: workspacesView, actView: actWorkspacesView } = workspaces;
  const selectedKey = selectionKeyOf(workspacesView);
  const [overlay, setOverlay] = useState<OverlayState>();

  if (overlay !== undefined && overlay.key !== selectedKey) {
    if (overlay.kind === "settings") {
      if (overlay.key === notLoadedYet || overlay.section === "accounts") {
        setOverlay({ ...overlay, key: selectedKey });
      } else if (overlay.staysFor !== undefined && overlay.staysFor === selectedKey) {
        const selected = findSelectedEntry(workspacesView);
        if (selected === undefined) {
          setOverlay(undefined);
        } else {
          const section = sectionAfterSwitch(overlay.section, selected.workspace.role);
          setOverlay({
            kind: "settings",
            section,
            key: selectedKey,
            subpage: section === overlay.section ? overlay.subpage : undefined,
          });
        }
      } else {
        setOverlay(undefined);
      }
    } else if (overlay.key === notLoadedYet) {
      setOverlay({ ...overlay, key: selectedKey });
    } else {
      setOverlay(undefined);
    }
  }

  const settingsState = overlay?.kind === "settings" ? overlay : undefined;
  const helpState = overlay?.kind === "help" ? overlay : undefined;

  const settingsSection =
    settingsState !== undefined &&
    settingsSectionOf(settingsState.section).group === "workspace" &&
    selectedKey === null
      ? "general"
      : settingsState?.section;

  const isOpen = overlay !== undefined;
  const returnFocusTo = useRef<Element | null>(null);

  const close = useCallback(() => setOverlay(undefined), []);

  const openSettings = useCallback(
    (next: SettingsSection = "general", subpage?: SettingsSubpage) =>
      setOverlay((current) => ({
        kind: "settings",
        section: next,
        key: selectedKey,
        subpage,
        staysFor: current?.kind === "settings" ? current.staysFor : undefined,
      })),
    [selectedKey],
  );

  const showSubpage = useCallback(
    (subpage: SettingsSubpage | undefined) =>
      setOverlay((current) => (current?.kind === "settings" ? { ...current, subpage } : current)),
    [],
  );

  const switchWorkspace = useCallback(
    (entry: AccountWorkspace) => {
      const targetKey = entryKey(entry);
      setOverlay((current) =>
        current?.kind === "settings" ? { ...current, staysFor: targetKey } : current,
      );
      void actWorkspacesView(() =>
        selectWorkspaceAfterStudioSaves(entry.accountId, entry.workspace.id),
      ).then((next) => {
        if (next === undefined || selectionKeyOf(next) !== targetKey) {
          setOverlay((current) =>
            current?.kind === "settings" && current.staysFor === targetKey
              ? { ...current, staysFor: undefined }
              : current,
          );
        }
      });
    },
    [actWorkspacesView],
  );

  const openHelp = useCallback(
    (next?: HelpViewId, nextSectionId?: string) =>
      setOverlay((current) => {
        const previousHelp = current?.kind === "help" ? current : undefined;
        const topic = next ?? previousHelp?.topic ?? "overview";
        return {
          kind: "help",
          topic,
          sectionId: nextSectionId,
          jumpToken: (previousHelp?.jumpToken ?? 0) + 1,
          searchQuery: next === undefined ? (previousHelp?.searchQuery ?? "") : "",
          key: selectedKey,
        };
      }),
    [selectedKey],
  );

  const setHelpSearchQuery = useCallback(
    (query: string) =>
      setOverlay((current) =>
        current?.kind === "help" ? { ...current, searchQuery: query } : current,
      ),
    [],
  );

  useLayoutEffect(() => {
    if (isOpen) {
      returnFocusTo.current = document.activeElement;
      pausePlayback();
      return;
    }
    const stored = returnFocusTo.current;
    returnFocusTo.current = null;
    const focused = document.activeElement;
    if (stored === null || (focused !== null && focused !== document.body && isInSight(focused))) {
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
          openSettings(name);
        }
      }),
    [openSettings],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) {
        return;
      }
      if (isSettingsShortcut(event)) {
        event.preventDefault();
        if (!modalDialogIsOpen()) {
          openSettings("general");
        }
      } else if (event.key === "Escape" && isOpen && !modalDialogIsOpen()) {
        event.preventDefault();
        close();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, openSettings, close]);

  return {
    isOpen,
    close,
    settings: {
      section: settingsSection,
      subpage: settingsState?.subpage,
      open: openSettings,
      showSubpage,
      close,
      switchWorkspace,
    },
    help: {
      isOpen: helpState !== undefined,
      topic: helpState?.topic ?? "overview",
      sectionId: helpState?.sectionId,
      jumpToken: helpState?.jumpToken ?? 0,
      searchQuery: helpState?.searchQuery ?? "",
      open: openHelp,
      setSearchQuery: setHelpSearchQuery,
      close,
    },
  };
}
