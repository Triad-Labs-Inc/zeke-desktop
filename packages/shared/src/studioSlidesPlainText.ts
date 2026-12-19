import { toWellFormedText } from "./wellFormedText.ts";
/** Small text rules the slides editor's tables and charts share. */

/**
 * At most `length` UTF-16 units of `text`, never ending halfway through a
 * character such as an emoji, whose lone half a deck refuses.
 */
export const keepWholeCharacters = (text: string, length: number): string => {
  if (text.length <= length) {
    return text;
  }
  const last = text.charCodeAt(length - 1);
  const endsOnHighSurrogate = last >= 0xd800 && last <= 0xdbff;
  return text.slice(0, endsOnHighSurrogate ? length - 1 : length);
};

/**
 * `text` on one line, without control characters or the noncharacters
 * U+FFFE and U+FFFF, and with no lone surrogate halves: tabs and line breaks
 * become one space each run.
 */
export const oneLineStudioSlideText = (text: string): string => {
  let out = "";
  for (const char of text.replaceAll(/[\t\r\n]+/g, " ")) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0xfffe && code !== 0xffff) {
      out += char;
    }
  }
  return toWellFormedText(out);
};
