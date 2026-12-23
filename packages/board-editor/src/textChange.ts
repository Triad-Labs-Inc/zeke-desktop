/** Whether a cut before the unit at `index` would part the two halves of a character. */
const splits = (index: number, text: string) => {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff;
};

/** How many units two texts share at their start and at their end, never half a character. */
export const sameEnds = (
  before: string,
  after: string,
): { readonly start: number; readonly end: number } => {
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && before[start] === after[start]) start += 1;
  let end = 0;
  while (
    end < shorter - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  ) {
    end += 1;
  }
  if (start > 0 && (splits(start, before) || splits(start, after))) start -= 1;
  if (end > 0 && (splits(before.length - end, before) || splits(after.length - end, after))) {
    end -= 1;
  }
  return { start, end };
};

const encoder = new TextEncoder();
const bytesOf = (text: string) => encoder.encode(text).byteLength;

/**
 * What a change of `before` into `after` puts in, and by how many bytes the
 * text then grows: letters alone do not tell, as one takes one to four.
 */
export const textChange = (
  before: string,
  after: string,
): { readonly inserted: string; readonly grownBy: number } => {
  const { start, end } = sameEnds(before, after);
  const inserted = after.slice(start, after.length - end);
  const removed = before.slice(start, before.length - end);
  return { inserted, grownBy: bytesOf(inserted) - bytesOf(removed) };
};
