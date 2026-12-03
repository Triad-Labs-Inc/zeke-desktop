import { customEmojiMaxBytes } from "@zeke/shared/customEmojiNames";
import { maxFileSize, maxFilesPerMessage } from "@zeke/shared/messageFileRules";

/**
 * Dropped or pasted `File`s as the main process takes them, in order. Each
 * is its path, read by `pathOf` from the object itself (Electron's
 * `webUtils.getPathForFile`), so the page never passes a path of its own;
 * or, for one with no file behind it (an image pasted from the
 * clipboard), its bytes, read only when within the limit. Only
 * `maxFilesPerMessage` of those are read: one past it is never read (up to
 * 100 MB each for nothing) and goes as `pastCap`, only counted.
 */
export const handedFilesOf = (files: ReadonlyArray<File>, pathOf: (file: File) => string) => {
  // Counted before each read's first await, so in the drop's order.
  let read = 0;
  return Promise.all(
    files.map(async (file) => {
      const path = pathOf(file);
      if (path !== "") {
        return { path };
      }
      if (file.size > maxFileSize) {
        return { name: file.name, size: file.size, bytes: null };
      }
      if (read >= maxFilesPerMessage) {
        return { pastCap: true } as const;
      }
      read += 1;
      return { name: file.name, size: file.size, bytes: new Uint8Array(await file.arrayBuffer()) };
    }),
  );
};

/**
 * A custom emoji's image `File` as the main process takes it: its path,
 * read from the object itself (`pathOf`), or for one with no file behind
 * it (pasted) its bytes, read only when within `customEmojiMaxBytes`, else
 * only its size, which the main process refuses as too large.
 */
export const handedEmojiImageOf = async (file: File, pathOf: (file: File) => string) => {
  const path = pathOf(file);
  if (path !== "") {
    return { path };
  }
  if (file.size > customEmojiMaxBytes) {
    return { size: file.size, bytes: null };
  }
  return { size: file.size, bytes: new Uint8Array(await file.arrayBuffer()) };
};
