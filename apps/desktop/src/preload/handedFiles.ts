import { maxFilesPerMessage, pastedFileMaxSize } from "@zeke/shared/messageFileRules";

/**
 * Dropped or pasted `File`s as the main process takes them, in order. Each
 * is its path, read by `pathOf` from the object itself (Electron's
 * `webUtils.getPathForFile`), so the page never passes a path of its own;
 * or, for one with no file behind it (an image pasted from the
 * clipboard), its bytes, read only when within `maxBytes`
 * (`pastedFileMaxSize` for a message's file, since pasted bytes are held
 * in memory; a custom emoji's limit), else only its size. Only
 * `maxFilesPerMessage` of those are read: one past it is never read (up to
 * 100 MB each for nothing) and goes as `pastCap`, only counted.
 */
export const handedFilesOf = (
  files: ReadonlyArray<File>,
  pathOf: (file: File) => string,
  maxBytes: number = pastedFileMaxSize,
) => {
  // Counted before each read's first await, so in the drop's order.
  let read = 0;
  return Promise.all(
    files.map(async (file) => {
      const path = pathOf(file);
      if (path !== "") {
        return { path };
      }
      if (file.size > maxBytes) {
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
