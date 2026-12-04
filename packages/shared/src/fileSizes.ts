/**
 * How a file's size reads for people, in a file that imports nothing, so
 * the desktop window can write a tile's size without bundling Effect, and
 * the main process says "1.3 GB. The most is 1 GB." in the same words.
 *
 * Sizes count in steps of 1,000 and say KB, MB and GB, as Finder does: a
 * file of 2,400,077 bytes reads "2.4 MB" here and there.
 *
 * The limit is the one exception ({@link maxFileSizeWords}): it is
 * 1 GiB (1,073,741,824 bytes, `maxFileSize` in `messageFileRules.ts`),
 * slightly above 1 decimal GB, and its words stay "1 GB", so a file the
 * tray shows as "1 GB" or "1.1 GB" is still taken while the words say
 * 1 GB: the limit is never below what its words promise.
 */

const kilobyte = 1000;
const megabyte = 1000 * kilobyte;
const gigabyte = 1000 * megabyte;

/** One decimal under 10 ("3.4"), none from 10 up ("312"); never "3.0". */
const amount = (value: number) =>
  value >= 9.95 ? String(Math.round(value)) : String(Math.round(value * 10) / 10);

/**
 * `bytes` as people read it: "1 byte", "512 bytes", "12 KB", "3.4 MB",
 * "1.2 GB". A size that rounds up to 1,000 of a unit reads as 1 of the
 * next ("1 MB", never "1000 KB").
 */
export const formatFileSize = (bytes: number): string => {
  if (bytes < kilobyte) {
    return bytes === 1 ? "1 byte" : `${bytes} bytes`;
  }
  if (Math.round(bytes / kilobyte) < 1000) {
    return `${amount(bytes / kilobyte)} KB`;
  }
  if (Math.round(bytes / megabyte) < 1000) {
    return `${amount(bytes / megabyte)} MB`;
  }
  return `${amount(bytes / gigabyte)} GB`;
};

/**
 * The limit of a file's size in words: "1 GB", as designed, though the
 * limit itself is 1 GiB, slightly above 1 decimal GB (see the top of this
 * file).
 */
export const maxFileSizeWords = "1 GB";
