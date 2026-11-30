import { isFileDrag } from "./fileWords.ts";

/**
 * Whether a drag brings files from outside the window. Chromium lists
 * "Files" in the types of a drag of a picture on the page too, so a drag
 * that starts inside the window (a `dragstart` in the document) is never a
 * drag of files, until it ends. `AttachmentsProvider` follows the
 * document's drags ({@link followInsideDrags}); the window's file drag
 * listener and the drop areas ask {@link isOutsideFileDrag}.
 */

/** Whether a drag that started inside the window is going on. */
let insideDrag = false;

const insideDragStarted = () => {
  insideDrag = true;
};

const insideDragEnded = () => {
  insideDrag = false;
};

/**
 * Follows the drags that start inside `target`, until their `dragend`
 * (which the source gets after a drop too); returns the way to stop.
 */
export function followInsideDrags(target: Document): () => void {
  target.addEventListener("dragstart", insideDragStarted, true);
  target.addEventListener("dragend", insideDragEnded, true);
  return () => {
    target.removeEventListener("dragstart", insideDragStarted, true);
    target.removeEventListener("dragend", insideDragEnded, true);
    insideDrag = false;
  };
}

/** Whether a drag with these `dataTransfer.types` carries files from outside the window. */
export function isOutsideFileDrag(types: ReadonlyArray<string> | undefined | null): boolean {
  return !insideDrag && isFileDrag(types);
}
