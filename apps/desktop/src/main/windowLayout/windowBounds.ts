import { sidebarDefaultWidth } from "../../sidebarWidth.ts";

/**
 * Where the window opens, as pure rules over the displays Electron reports
 * (`screen` in `electronServices.ts`), so tests need no Electron.
 *
 * - The first time, with nothing remembered, the window fills the primary
 *   display's work area (the screen without the menu bar and the Dock),
 *   as Slack does. It is an ordinary window, never macOS full screen.
 * - After that it opens where it was last: the same size and place on the
 *   same display, held inside that display's work area.
 * - When that display is gone (a monitor unplugged), it opens on the
 *   primary display at its remembered size, held inside the work area
 *   there.
 *
 * "Held inside" never makes the window smaller than its minimum size,
 * unless the work area itself is smaller; Electron then keeps the minimum.
 */

/** A rectangle in screen coordinates, as Electron's `Rectangle`. */
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** One display: Electron's id for it and its work area. */
export interface DisplayArea {
  readonly id: number;
  readonly workArea: Rect;
}

/** What is remembered of the window: its normal bounds and the display they were on. */
export interface SavedBounds extends Rect {
  readonly displayId: number;
}

/** The window's `minWidth` and `minHeight`. */
export interface MinimumSize {
  readonly width: number;
  readonly height: number;
}

/**
 * The narrowest and shortest window: the rail (60), the sidebar at its
 * default (`sidebarDefaultWidth`, 300), a message list of 324 and an open
 * thread's panel (400) side by side. A sidebar dragged wider takes from
 * the message list.
 */
export const windowMinimumSize: MinimumSize = {
  width: 60 + sidebarDefaultWidth + 324 + 400,
  height: 600,
};

const within = (value: number, low: number, high: number) =>
  Math.min(Math.max(value, low), Math.max(low, high));

/**
 * `bounds` held inside `area`: no wider or taller than the area (but at
 * least `minimum` where the area allows it), then moved so it lies wholly
 * inside.
 */
export const clampToWorkArea = (bounds: Rect, area: Rect, minimum: MinimumSize): Rect => {
  const width = Math.min(Math.max(bounds.width, minimum.width), area.width);
  const height = Math.min(Math.max(bounds.height, minimum.height), area.height);
  return {
    x: within(bounds.x, area.x, area.x + area.width - width),
    y: within(bounds.y, area.y, area.y + area.height - height),
    width,
    height,
  };
};

/** The bounds the window opens with; see the rules at the top of this file. */
export const initialWindowBounds = ({
  saved,
  displays,
  primary,
  minimum,
}: {
  readonly saved: SavedBounds | undefined;
  readonly displays: ReadonlyArray<DisplayArea>;
  readonly primary: DisplayArea;
  readonly minimum: MinimumSize;
}): Rect => {
  if (saved === undefined) {
    return primary.workArea;
  }
  const display = displays.find((candidate) => candidate.id === saved.displayId) ?? primary;
  return clampToWorkArea(saved, display.workArea, minimum);
};
