import { Schema } from "effect";

/**
 * The message box's choices that belong to the computer, not to an
 * account: whether its formatting row is shown ("Aa"), and the emoji the
 * person used last. The main process remembers them in `composer.json`
 * at the root of the user-data folder; the window shows them and asks to
 * change them.
 */

/** How many recently used emoji are remembered, newest first. */
export const recentEmojiLimit = 18;

/**
 * One emoji as the window sends it: a short string (the longest emoji, a
 * family with skin tones, is under 40 UTF-16 code units) with no
 * whitespace or control character. The window shows a remembered one only
 * if its own emoji list has it, so this bound only keeps the file small.
 */
export const RecentEmoji = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
  Schema.isPattern(/^[^\s\p{Cc}]+$/u),
);

export const ComposerChoicesView = Schema.TaggedStruct("ComposerChoicesView", {
  /** Whether the formatting row shows above the text. */
  formattingShown: Schema.Boolean,
  /** The emoji picked last, newest first, at most {@link recentEmojiLimit}. */
  recentEmoji: Schema.Array(RecentEmoji),
  /** The last problem the person should hear about, as a plain sentence, or `null`. */
  notice: Schema.NullOr(Schema.String),
});

export type ComposerChoicesView = typeof ComposerChoicesView.Type;
export type ComposerChoicesViewEncoded = typeof ComposerChoicesView.Encoded;
