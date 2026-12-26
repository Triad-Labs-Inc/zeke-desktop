import { PanelLeftIcon } from "lucide-react";
import { createContext, type RefObject, use, useEffect, useMemo, useRef, useState } from "react";
import { focusSidebarToggle } from "../lib/sidebarHidden.ts";
import { Notice } from "./notice.tsx";

/**
 * The Docs sidebar folded away in a narrow window (#455, board F31b):
 * whether it shows over the page now, and the toggle's ways to open and
 * close it.
 */
export interface DocsSidebarOverlay {
  readonly open: boolean;
  readonly toggle: () => void;
  /** Closes it from a click beside it. */
  readonly close: () => void;
  readonly toggleRef: RefObject<HTMLButtonElement | null>;
}

/** `null` unless a narrow window folds the Docs sidebar. */
export const DocsSidebarOverlayContext = createContext<DocsSidebarOverlay | null>(null);

/**
 * The app shell's side of the folded Docs sidebar: `null` unless `folded`.
 * It opens over the page from the toggle, takes focus (`sidebar`), and
 * closes on Escape, on another `place` (a doc, a Space, the Spaces page) and
 * when the window widens; folding again starts it closed.
 */
export function useDocsSidebarOverlay(
  folded: boolean,
  place: string,
  sidebar: RefObject<HTMLElement | null>,
): DocsSidebarOverlay | null {
  const [open, setOpen] = useState(false);
  const [shownPlace, setShownPlace] = useState(place);
  const [wasFolded, setWasFolded] = useState(folded);
  if (place !== shownPlace) {
    setShownPlace(place);
    setOpen(false);
  }
  if (folded !== wasFolded) {
    setWasFolded(folded);
    setOpen(false);
  }
  const shown = folded && open;
  const toggleRef = useRef<HTMLButtonElement>(null);
  const wasShown = useRef(false);
  useEffect(() => {
    if (!shown) {
      // Once closed, the toggle takes the focus back, unless the page it led to took it.
      const { activeElement } = document;
      const isLost =
        activeElement === null ||
        activeElement === document.body ||
        sidebar.current?.contains(activeElement) === true;
      if (wasShown.current && isLost) {
        // A wider window has no such toggle, and may have the sidebar hidden.
        if (toggleRef.current === null) focusSidebarToggle();
        else toggleRef.current.focus();
      }
      wasShown.current = false;
      return undefined;
    }
    wasShown.current = true;
    sidebar.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      // A menu or dialog over the sidebar takes its own Escape first.
      const inLayer =
        event.target instanceof Element &&
        event.target.closest('[role="menu"], [role="dialog"], [role="alertdialog"]') !== null;
      if (event.key !== "Escape" || event.defaultPrevented || inLayer) {
        return;
      }
      setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [shown, sidebar]);
  return useMemo(
    () =>
      folded
        ? {
            open: shown,
            toggle: () => setOpen((was) => !was),
            close: () => setOpen(false),
            toggleRef,
          }
        : null,
    [folded, shown],
  );
}

/**
 * The page bar's toggle for the folded Docs sidebar (F31b): 28 square,
 * at the bar's left. Nothing where the sidebar has its column.
 */
export function DocsSidebarToggle() {
  const overlay = use(DocsSidebarOverlayContext);
  if (overlay === null) {
    return null;
  }
  return (
    <button
      ref={overlay.toggleRef}
      type="button"
      aria-label={overlay.open ? "Hide Spaces sidebar" : "Show Spaces sidebar"}
      aria-expanded={overlay.open}
      onClick={overlay.toggle}
      className="flex size-7 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
    >
      <PanelLeftIcon aria-hidden="true" className="size-4" strokeWidth={2} />
    </button>
  );
}

/**
 * Why the last docs action failed (`DocsController.notice`), on a page whose
 * sidebar, which says it, is folded away. It outlives the page the action began on.
 */
export function DocsNoticeWhileFolded({ notice }: { notice: string | null }) {
  const overlay = use(DocsSidebarOverlayContext);
  return overlay === null || notice === null ? null : (
    <div className="pb-3 text-detail">
      <Notice text={notice} />
    </div>
  );
}

/** A page with no bar of its own (Docs with no doc open) gets one for the toggle, only while folded. */
export function DocsSidebarToggleBar() {
  const overlay = use(DocsSidebarOverlayContext);
  if (overlay === null) {
    return null;
  }
  return (
    <div className="flex h-11 shrink-0 items-center px-4">
      <DocsSidebarToggle />
    </div>
  );
}
