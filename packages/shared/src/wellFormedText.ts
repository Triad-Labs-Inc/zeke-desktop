/**
 * UTF-16 well-formedness (no lone surrogates), written out instead of
 * ES2024 `String.prototype.isWellFormed` / `toWellFormed`: the Studio
 * slides and sheets modules run on the iPhone app's Hermes (ES2022) too.
 */

/** Whether `text` holds no lone surrogate, as `isWellFormed` answers. */
export const isWellFormedText = (text: string): boolean => {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
        continue;
      }
      return false;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
};

/** `text` with every lone surrogate replaced by U+FFFD, as `toWellFormed` answers. */
export const toWellFormedText = (text: string): string => {
  let result = "";
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
        continue;
      }
      result += `${text.slice(start, index)}\uFFFD`;
      start = index + 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      result += `${text.slice(start, index)}\uFFFD`;
      start = index + 1;
    }
  }
  return start === 0 ? text : result + text.slice(start);
};
