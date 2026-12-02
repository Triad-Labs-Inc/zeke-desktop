import { useCallback, useState } from "react";
import {
  clampSidebarWidth,
  sidebarDefaultWidth,
  sidebarMaxWidth,
  sidebarMinWidth,
} from "../../sidebarWidth.ts";

/**
 * The sidebar's width in the window. It starts at the width the main
 * process remembered for this computer (`window.zeke.sidebarWidth`, read
 * before the first paint) and changes as the person drags the sidebar's
 * edge or moves it with the keys (`SidebarResizer`); each finished change
 * is told to the main process, which remembers it. The rules are
 * {@link sidebarWidthAfterKey} and `clampSidebarWidth`.
 */

/** How far one arrow key moves the edge, and with Shift held. */
export const sidebarKeyStep = 8;
export const sidebarShiftKeyStep = 40;

/**
 * The width after `key` on the edge, or `undefined` when the key does
 * nothing there: the arrows move it by {@link sidebarKeyStep} (Shift:
 * {@link sidebarShiftKeyStep}), Home and End go to the narrowest and the
 * widest, Enter goes back to the default.
 */
export const sidebarWidthAfterKey = (
  width: number,
  key: string,
  shiftKey: boolean,
): number | undefined => {
  const step = shiftKey ? sidebarShiftKeyStep : sidebarKeyStep;
  switch (key) {
    case "ArrowLeft":
      return clampSidebarWidth(width - step);
    case "ArrowRight":
      return clampSidebarWidth(width + step);
    case "Home":
      return sidebarMinWidth;
    case "End":
      return sidebarMaxWidth;
    case "Enter":
      return sidebarDefaultWidth;
    default:
      return undefined;
  }
};

export interface SidebarWidth {
  readonly width: number;
  /** Shows `width`, held within the limits, without remembering it (during a drag). */
  readonly show: (width: number) => void;
  /** Shows `width`, held within the limits, and remembers it on this computer. */
  readonly commit: (width: number) => void;
}

/** The sidebar's width for the app shell; see the top of this file. */
export function useSidebarWidth(): SidebarWidth {
  const [width, setWidth] = useState(() => clampSidebarWidth(window.zeke.sidebarWidth));
  const show = useCallback((next: number) => setWidth(clampSidebarWidth(next)), []);
  const commit = useCallback((next: number) => {
    const held = clampSidebarWidth(next);
    setWidth(held);
    // A width the main process could not write still holds for the run.
    void window.zeke.setSidebarWidth(held).catch(() => {});
  }, []);
  return { width, show, commit };
}
