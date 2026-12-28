/**
 * The window's zoom, as Settings › Appearance changes it. Chromium keeps the
 * level itself, over a restart too, and the View menu's Zoom In, Zoom Out
 * and Actual Size move the same one: nothing here is stored, so the two can
 * never disagree. The steps are the menu's own.
 *
 * No imports, so main, the window and the tests share it.
 */

/** Which way Settings moves the zoom; `reset` is the menu's Actual Size. */
export type ZoomStep = "in" | "out" | "reset";

/** What Settings shows of the zoom. */
export interface ZoomView {
  /** The size of everything, as a whole percentage of the usual one. */
  readonly percent: number;
  readonly canZoomIn: boolean;
  readonly canZoomOut: boolean;
}

/** One step of Electron's `zoomIn` and `zoomOut` menu roles. */
const levelStep = 0.5;
/** 83%: under it, the smallest text is too small to read. */
const lowestLevel = -1;
/** 173%: past it, Settings itself has no room for these buttons in the smallest window. */
const highestLevel = 3;

/** `level`, Electron's zoom level, as Settings shows it: each whole level is 1.2 times the last. */
export const zoomViewOf = (level: number): ZoomView => ({
  percent: Math.round(1.2 ** level * 100),
  canZoomIn: level < highestLevel,
  canZoomOut: level > lowestLevel,
});

/** The level one step from `level`. The menu goes further than Settings: from there, only back. */
export const zoomLevelAfter = (level: number, step: ZoomStep): number => {
  if (step === "reset") {
    return 0;
  }
  if (step === "in") {
    return level < highestLevel ? Math.min(highestLevel, level + levelStep) : level;
  }
  return level > lowestLevel ? Math.max(lowestLevel, level - levelStep) : level;
};

/** The step the window sent, or `null` for anything else. */
export const zoomStepOf = (input: unknown): ZoomStep | null =>
  input === "in" || input === "out" || input === "reset" ? input : null;
