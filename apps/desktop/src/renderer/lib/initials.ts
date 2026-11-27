/**
 * The letters drawn in place of a picture, for a person or a workspace.
 * There are two on purpose, and only two:
 *
 * - {@link initials}, two letters, is a message's avatar in the channel's
 *   messages: the Chat design draws "AL" for Ada Lovelace there.
 * - {@link initialOf}, one letter, is a workspace's square in the rail and
 *   a person's circle on the Members page and in a channel's People list,
 *   as those screens were designed.
 *
 * Use one of these for any new avatar; do not add a third.
 */

/**
 * Up to two letters: the first letters of the first and last words of
 * `name` ("Ada Lovelace" is "AL"), or "?" for an empty name. Letters
 * outside the basic plane, such as an emoji, stay whole.
 */
export function initials(name: string): string {
  const words = name
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  const first = words[0];
  if (first === undefined) {
    return "?";
  }
  const last = words.length > 1 ? words.at(-1) : undefined;
  const letters = [first, last].map((word) => (word === undefined ? "" : Array.from(word)[0]));
  return letters.join("").toUpperCase();
}

/**
 * One letter: the name's first character, upper-cased. Taken by code
 * point, so an accented letter or an emoji is not cut in half.
 */
export function initialOf(name: string) {
  const [first = "?"] = name;
  return first.toLocaleUpperCase();
}
