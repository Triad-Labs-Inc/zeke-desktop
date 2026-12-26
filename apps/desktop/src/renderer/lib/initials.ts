/**
 * The letter drawn in place of a picture, for a person or a workspace.
 * There is one, everywhere: a message's avatar, a person on the Members
 * page or in a channel's people, an account in the rail and a workspace's
 * square. Use it for any new avatar; do not add a second kind. A Space is
 * drawn by `SpaceTile`, whose letter the phone shares (`spaceLetter`).
 */

/**
 * One letter: the name's first character, upper-cased. Taken by code
 * point, so an accented letter or an emoji is not cut in half.
 */
export function initialOf(name: string) {
  const [first = "?"] = name;
  return first.toLocaleUpperCase();
}
