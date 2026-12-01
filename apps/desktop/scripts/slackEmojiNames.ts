/**
 * Slack's standard emoji names from Emojibase's `iamcal` shortcodes (a map
 * of code points to one name or several), sorted by name: what
 * `generate-slack-emoji.ts` writes and its test checks.
 */
export const namesOf = (data: Readonly<Record<string, string | ReadonlyArray<string>>>) => {
  const names: Array<[string, string]> = [];
  for (const [hexcode, value] of Object.entries(data)) {
    for (const name of typeof value === "string" ? [value] : value) {
      names.push([name, hexcode]);
    }
  }
  return names.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
};
