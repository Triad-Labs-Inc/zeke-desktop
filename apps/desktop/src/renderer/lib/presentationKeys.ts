import type { SlidesPresenterJump } from "../../slidesPresenterIpc.ts";

/** What a key does while presenting, in the window and in presenter view alike. */
export type PresentationKeyAction = "next" | "previous" | "first" | "last" | "end";

/**
 * Arrow keys, Page Up and Down, Space and Return move between slides; Home
 * and End go to the first and last; Escape ends. A key held with ⌘, ⌃ or
 * ⌥ does nothing here.
 */
export const presentationKeyAction = (
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey">,
): PresentationKeyAction | null => {
  if (event.key === "Escape") {
    return "end";
  }
  if (event.metaKey || event.ctrlKey || event.altKey) {
    return null;
  }
  switch (event.key) {
    case "ArrowRight":
    case "ArrowDown":
    case "PageDown":
    case " ":
    case "Enter":
      return "next";
    case "ArrowLeft":
    case "ArrowUp":
    case "PageUp":
    case "Backspace":
      return "previous";
    case "Home":
      return "first";
    case "End":
      return "last";
    default:
      return null;
  }
};

/** What a presentation does for its keys. */
export interface PresentationMoves {
  /** Forward with 1, back with -1. */
  readonly step: (delta: 1 | -1) => void;
  readonly jump: (to: SlidesPresenterJump) => void;
  readonly end: () => void;
}

/**
 * Does what the key asks of `moves`; true when it asked something, so the
 * caller may stop the key going further. Space and Return on a button or a
 * link press that instead.
 */
export const runPresentationKey = (event: KeyboardEvent, moves: PresentationMoves): boolean => {
  const action = presentationKeyAction(event);
  const onButton = event.target instanceof Element && event.target.closest("button, a") !== null;
  if (action === null || (onButton && (event.key === " " || event.key === "Enter"))) {
    return false;
  }
  event.preventDefault();
  switch (action) {
    case "next":
      moves.step(1);
      break;
    case "previous":
      moves.step(-1);
      break;
    case "first":
      moves.jump("first");
      break;
    case "last":
      moves.jump("last");
      break;
    case "end":
      moves.end();
      break;
  }
  return true;
};
