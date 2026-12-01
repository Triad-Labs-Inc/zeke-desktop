/**
 * Slack's standard emoji names from Emojibase's `iamcal` shortcodes (a map
 * of code points to one name or several), sorted by name: what
 * `generate-slack-emoji.ts` writes and its test checks.
 */
/** Emojibase's shortcodes file, checked: a map of code points to a name or names. */
export const shortcodesOf = (value: unknown): Record<string, string | ReadonlyArray<string>> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("The shortcodes file is not a map.");
  }
  const shortcodes: Record<string, string | ReadonlyArray<string>> = {};
  for (const [hexcode, names] of Object.entries(value)) {
    if (
      typeof names === "string" ||
      (Array.isArray(names) && names.every((name) => typeof name === "string"))
    ) {
      shortcodes[hexcode] = names;
    } else {
      throw new Error("A shortcode is not a name.");
    }
  }
  return shortcodes;
};

export const namesOf = (data: Readonly<Record<string, string | ReadonlyArray<string>>>) => {
  const names: Array<[string, string]> = [];
  for (const [hexcode, value] of Object.entries(data)) {
    for (const name of typeof value === "string" ? [value] : value) {
      names.push([name, hexcode]);
    }
  }
  return names.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
};
