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

export interface ShownField {
  readonly key: string;
  readonly label: string;
  /** The whole value. */
  readonly text: string;
  /** Its start, when it is too long to show at once; else `null`. */
  readonly start: string | null;
  /** Not words: a list or an object, as it is sent. */
  readonly isCode: boolean;
}

const maxShownAtOnce = 240;
const maxLinesAtOnce = 4;
const maxLabelLength = 60;

/** Not through the middle of a character. */
const cutAt = (text: string, length: number): string =>
  text
    .slice(0, length)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trimEnd();

const startOf = (text: string): string | null => {
  const lines = text.split("\n");
  const firstLines = lines.slice(0, maxLinesAtOnce).join("\n");
  if (lines.length <= maxLinesAtOnce && firstLines.length <= maxShownAtOnce) return null;
  return cutAt(firstLines, maxShownAtOnce);
};

/** "teamId" and "team_id" as "Team id". The agent names what it sends, at any length. */
const labelOf = (key: string): string => {
  const words = key
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/[_-]+/gu, " ")
    .trim()
    .toLowerCase();
  const label = words === "" ? key : `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
  const shown = withHiddenShown(label === "" ? "No name" : label);
  return shown.length > maxLabelLength ? `${cutAt(shown, maxLabelLength)}…` : shown;
};

const textOf = (value: unknown): string => {
  if (value === null || value === undefined) return "Nothing";
  if (value === "") return "Empty";
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return JSON.stringify(value, null, 2);
};

/** What a call sends, field by field, as text and nothing else. */
export const shownFieldsOf = (sent: Readonly<Record<string, unknown>>): ReadonlyArray<ShownField> =>
  Object.entries(sent).map(([key, value]) => {
    const isCode = typeof value === "object" && value !== null;
    const shown = withHiddenShown(textOf(value));
    return { key, label: labelOf(key), text: shown, start: startOf(shown), isCode };
  });
