/**
 * The rules for the text of a message, and how the sentences about it
 * write a number of characters, in a file that imports nothing, so the
 * desktop window can check a draft as people type it without bundling
 * Effect. `Messages.ts` builds the `MessageText` Schema from the same
 * function, and the server decodes every message it receives with that
 * Schema.
 *
 * A message is Markdown, stored exactly as typed: nothing is trimmed or
 * normalised, on either side. A text is refused only when:
 *
 * - it is empty or only whitespace (`String.prototype.trim` decides what
 *   whitespace is), unless the message carries a file: a message may be
 *   files with no text, so then an empty text is fine;
 * - it is longer than {@link messageMaxLength}, counted as JavaScript string
 *   length: UTF-16 code units, so an emoji counts as two or more. The
 *   window's counter counts the same way, so it never lets through a text
 *   the server refuses for its length;
 * - Postgres could not store it unchanged: a NUL character (U+0000), which a
 *   Postgres `text` cannot hold, or a string that is not well-formed UTF-16
 *   (a lone surrogate), which has no UTF-8 form. Either would otherwise
 *   fail the insert or be altered on the way in.
 */

/** The longest message, in UTF-16 code units. */
export const messageMaxLength = 10_000;

/**
 * How many characters of a parent's text a reply carries
 * (`MessageReply.parentExcerpt`), counted by code points, so an excerpt
 * never ends in half a surrogate pair.
 */
export const threadExcerptLength = 80;

/**
 * The start of a parent's text that a reply carries, and whether that cut
 * anything off: the first {@link threadExcerptLength} code points, as
 * Postgres' `left()` and `char_length()` count them on the server, so a
 * reply queued on the desktop names its parent as the saved one will.
 */
export const excerptOf = (text: string): { readonly excerpt: string; readonly cut: boolean } => {
  const characters = Array.from(text);
  return {
    excerpt: characters.slice(0, threadExcerptLength).join(""),
    cut: characters.length > threadExcerptLength,
  };
};

/** Why a text cannot be sent: see the top of this file. */
export type MessageTextProblem = "empty" | "too-long" | "not-storable";

/**
 * Whether `text` is well-formed UTF-16 (no lone surrogates). Written out
 * instead of `String.prototype.isWellFormed` (ES2024), which Hermes lacks.
 */
const isWellFormedUtf16 = (text: string): boolean => {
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

/**
 * What is wrong with `text` as a message, or `undefined` when it can be
 * sent. `withFiles`: the message carries at least one file, so its text
 * may be empty.
 */
export const messageTextProblem = (
  text: string,
  options: { readonly withFiles?: boolean } = {},
): MessageTextProblem | undefined => {
  if (text.includes("\u0000") || !isWellFormedUtf16(text)) {
    return "not-storable";
  }
  if (text.trim().length === 0 && options.withFiles !== true) {
    return "empty";
  }
  if (text.length > messageMaxLength) {
    return "too-long";
  }
  return undefined;
};

/**
 * Whether a saved message's text may be edited down to nothing: it carries
 * files, or is a copy whose files were not carried over (a positive
 * `filesNotCopied`), so it stays a message without a caption, as it could
 * be sent with none. The server's edit applies the same rule; any other
 * message saved empty asks to be deleted.
 */
export const savesEmptyText = (message: {
  readonly files?: ReadonlyArray<unknown> | undefined;
  readonly filesNotCopied?: number | undefined;
}): boolean => (message.files?.length ?? 0) > 0 || (message.filesNotCopied ?? 0) > 0;

/**
 * A number of characters as the English sentences about messages write it,
 * with a comma between thousands: "10,000". It does not follow the
 * computer's locale, because the sentence around it is English.
 */
export const formatCharacterCount = (count: number) =>
  String(count).replace(/\B(?=(\d{3})+$)/g, ",");
