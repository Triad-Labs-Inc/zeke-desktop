/**
 * How a file's size reads for people, in a file that imports nothing, so
 * the desktop window can write a tile's size without bundling Effect, and
 * the main process says "312 MB. The most is 100 MB." in the same words.
 *
 * Sizes count in steps of 1024, as the limits in `messageFileRules.ts` are
 * written (100 MiB reads "100 MB"), and say KB, MB and GB, as people know
 * them.
 */

const kilobyte = 1024;
const megabyte = 1024 * kilobyte;
const gigabyte = 1024 * megabyte;

/** One decimal under 10 ("3.4 MB"), none from 10 up ("312 MB"); never "3.0". */
const amount = (value: number) => {
  if (value >= 10) {
    return String(Math.round(value));
  }
  const rounded = Math.round(value * 10) / 10;
  return rounded >= 10 ? "10" : String(rounded);
};

/** `bytes` as people read it: "1 byte", "512 bytes", "12 KB", "3.4 MB", "1.2 GB". */
export const formatFileSize = (bytes: number): string => {
  if (bytes < kilobyte) {
    return bytes === 1 ? "1 byte" : `${bytes} bytes`;
  }
  if (bytes < megabyte) {
    return `${amount(bytes / kilobyte)} KB`;
  }
  if (bytes < gigabyte) {
    return `${amount(bytes / megabyte)} MB`;
  }
  return `${amount(bytes / gigabyte)} GB`;
};
