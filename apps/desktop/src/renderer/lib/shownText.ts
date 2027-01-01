/**
 * Characters that take no room or change how the ones around them read. Words that Zeke did not
 * write are shown with a mark for each, so that what the person says yes to is what they read. A
 * tab and a new line stay, and so does what holds an emoji together.
 */
const hidden = /\r\n|[\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800]|[^\P{C}\t\n]/gu;
const kept = new Set(["\u200D", "\uFE0F"]);

const markOf = (character: string): string =>
  `[U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}]`;

export const withHiddenShown = (text: string): string =>
  text.replace(hidden, (found: string, offset: number) => {
    if (found === "\r\n") return "\n";
    if (!kept.has(found)) return markOf(found);
    // Only the characters beside it: a long text may be made of these alone.
    const before = text.slice(Math.max(0, offset - 4), offset);
    const holdsEmoji =
      found === "\uFE0F"
        ? /[\p{Extended_Pictographic}#*0-9]$/u.test(before)
        : /\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\uFE0F)?$/u.test(before) &&
          /^\p{Extended_Pictographic}/u.test(text.slice(offset + 1, offset + 3));
    return holdsEmoji ? found : markOf(found);
  });
