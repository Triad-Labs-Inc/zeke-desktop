/**
 * The character rules the message parser (`messageMarkdown.ts`) and its
 * bare links (`bareLinks.ts`) share, in a file that imports nothing, so
 * the window bundles it without Effect.
 */

/** The characters a backslash makes plain: ASCII punctuation, as in CommonMark. */
export const escapable: ReadonlySet<string> = new Set("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~");

/**
 * A letter or a digit: what the parser counts as part of a word, where a
 * marker such as `_` or `*` is not read. The text box's formatting row
 * goes by it too, so it never writes a marker inside a word.
 */
export const isWordCharacter = (character: string | undefined) =>
  character !== undefined && /[\p{L}\p{N}]/u.test(character);

/** Where a URL, bare or in `(url)`, cannot continue. */
export const endsUrl = (character: string) => /[\s\p{Cc}\p{Cf}]/u.test(character);
