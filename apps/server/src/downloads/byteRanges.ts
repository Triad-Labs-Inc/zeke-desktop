import type { ByteSpan } from "../Downloads.ts";

/**
 * The one byte range a download request may ask for (RFC 9110, section
 * 14), read from its headers, and checked against the file's size.
 *
 * Only a single range is served. A request for several, a malformed one,
 * and one with `If-Range` (which this server cannot evaluate) get the whole
 * file with 200, as RFC 9110 allows: ignoring `Range` is always correct.
 * The update archives are only ever fetched whole: the app turns off
 * electron-updater's differential downloads, which ask for many ranges.
 */

/** A range as the request wrote it: from an offset, or the last `suffix` bytes. */
export type RequestedRange =
  { readonly from: number; readonly to: number | undefined } | { readonly suffix: number };

const singleRange = /^bytes=[ \t]*(\d*)[ \t]*-[ \t]*(\d*)[ \t]*$/i;

/**
 * A position the range wrote, or `undefined` for none. A position too large
 * to count exactly is also `undefined`: as a last position it means "to the
 * end", which is what it would mean anyway.
 */
const positionOf = (digits: string) => {
  const value = digits === "" ? Number.NaN : Number(digits);
  return Number.isSafeInteger(value) ? value : undefined;
};

/** The single range a request asks for, or `undefined` to send the whole file. */
export const requestedRangeOf = (
  headers: Readonly<Record<string, string | undefined>>,
): RequestedRange | undefined => {
  const header = headers.range;
  if (header === undefined || headers["if-range"] !== undefined) {
    return undefined;
  }
  const [, first = "", last = ""] = singleRange.exec(header) ?? [];
  if (first === "") {
    const suffix = positionOf(last);
    return suffix === undefined ? undefined : { suffix };
  }
  const from = positionOf(first);
  const to = positionOf(last);
  if (from === undefined || (to !== undefined && to < from)) {
    return undefined;
  }
  return { from, to };
};

/**
 * The bytes of a file of `size` bytes that `range` covers, or `undefined`
 * when it covers none, which is 416. A range past the end stops at the end.
 */
export const spanOf = (range: RequestedRange, size: number): ByteSpan | undefined => {
  if ("suffix" in range) {
    const length = Math.min(range.suffix, size);
    return length === 0 ? undefined : { offset: size - length, length };
  }
  if (range.from >= size) {
    return undefined;
  }
  const end = range.to === undefined ? size - 1 : Math.min(range.to, size - 1);
  return { offset: range.from, length: end - range.from + 1 };
};

/** The `content-range` of a 206 answer. */
export const contentRangeOf = (span: ByteSpan, size: number) =>
  `bytes ${span.offset}-${span.offset + span.length - 1}/${size}`;

/** The `content-range` of a 416 answer. */
export const unsatisfiedRangeOf = (size: number) => `bytes */${size}`;
