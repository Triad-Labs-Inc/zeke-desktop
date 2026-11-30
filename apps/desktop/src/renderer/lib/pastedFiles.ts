import { pastedFileName } from "./fileWords.ts";

/**
 * What a paste in a message box adds, as a pure function of the clipboard
 * (`pasteFiles` in `useComposerFiles.ts` acts on it):
 *
 * - Files with a path, as the Finder copies them (it also puts their
 *   names as text): the files, every one of them, as they are.
 * - Plain text (`text/plain`) with files that have no path: the text
 *   alone. Numbers, Excel, Keynote and Office put a rendered picture of
 *   the copied cells or text beside it, which is not a file the person
 *   meant to send.
 * - Only files with no path and no plain text (a screenshot, a picture
 *   copied from a page): the files, each picture with no useful name
 *   given one (`pastedFileName`). A browser's "Copy Image" puts the
 *   picture beside a `text/html` `<img>` tag and no plain text: HTML alone
 *   is nothing a text area can paste, so it never makes a paste text.
 * - No file: the text, as the text area pastes it.
 *
 * Whether a file has a path comes from the preload (`fileHasPath`); the
 * path itself never reaches the window.
 */

/** The one kind that makes a paste of pathless files a paste of text: what a text area pastes. */
const textType = "text/plain";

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
  if (types.includes(textType)) {
    return null;
  }
  return files.map((file) => {
    const name = pastedFileName(file.name, file.type, now);
    return name === file.name ? file : new File([file], name, { type: file.type });
  });
}
