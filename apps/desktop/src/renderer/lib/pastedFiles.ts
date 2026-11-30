import { pastedFileName } from "./fileWords.ts";

/**
 * What a paste in a message box adds, as a pure function of the clipboard
 * (`pasteFiles` in `useComposerFiles.ts` acts on it):
 *
 * - Files with a path, as the Finder copies them (it also puts their
 *   names as text): the files, every one of them, as they are.
 * - Text (`text/plain` or `text/html`) with files that have no path: the
 *   text alone. Numbers, Excel, Keynote and Office put a rendered picture
 *   of the copied cells or text beside it, which is not a file the person
 *   meant to send.
 * - Only files with no path and no text (a screenshot, a picture copied
 *   from a page): the files, each picture with no useful name given one
 *   (`pastedFileName`).
 * - No file: the text, as the text area pastes it.
 *
 * Whether a file has a path comes from the preload (`fileHasPath`); the
 * path itself never reaches the window.
 */

/** The text kinds that make a paste of pathless files a paste of text. */
const textTypes = new Set(["text/plain", "text/html"]);

/**
 * The files a paste adds, in order, or `null` when it is a paste of text
 * the text area takes. `now` names a picture with no useful name.
 */
export function filesOfPaste(
  types: ReadonlyArray<string>,
  files: ReadonlyArray<File>,
  hasPath: (file: File) => boolean,
  now: Date,
): ReadonlyArray<File> | null {
  if (files.length === 0) {
    return null;
  }
  if (files.some(hasPath)) {
    return files;
  }
  if (types.some((type) => textTypes.has(type))) {
    return null;
  }
  return files.map((file) => {
    const name = pastedFileName(file.name, file.type, now);
    return name === file.name ? file : new File([file], name, { type: file.type });
  });
}
