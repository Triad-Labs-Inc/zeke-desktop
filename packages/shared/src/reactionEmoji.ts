/**
 * The rules of a reaction's emoji, the same on the server, in the desktop
 * main process and in the window.
 *
 * This file imports only `customEmojiNames.ts`, so the desktop window can
 * use it without bundling Effect.
 *
 * A reaction is exactly one emoji as Unicode's RGI set names them
 * (`\p{RGI_Emoji}`, a property of strings that the `v` flag reads, in
 * Node 24, Workers and Chromium alike): one picture, a skin tone, a flag, a
 * keycap or a ZWJ sequence included; never two emoji or text. One more
 * rule than RGI's: a skin-tone swatch alone (U+1F3FB to U+1F3FF), which
 * RGI lists as a component, is refused: nobody means one as a reaction,
 * and no picker offers one.
 *
 * The one thing normalised is U+FE0F, the variation selector that asks
 * for the emoji picture. Pickers and keyboards differ on it ("❤" and
 * "❤️" are the same heart to a person), so {@link reactionEmojiOf} keeps
 * the fully qualified form, the one RGI lists: every FE0F is taken out,
 * then one is put after each character that is an emoji drawn as text by
 * default (`\p{Emoji}` without `\p{Emoji_Presentation}`), unless a skin
 * tone follows it. Every RGI emoji is its own canonical form (a test walks
 * Emojibase's whole list), so the same heart from two pickers is one
 * reaction. Nothing else is changed: two skin tones, or a sequence and
 * its parts, are different emoji.
 */

import { customReactionOf } from "./customEmojiNames.ts";

/**
 * The most UTF-16 code units a reaction's emoji may take, before anything
 * else is looked at. The longest RGI emoji (a tag-sequence flag, a family
 * or a couple with two skin tones) takes 14 or fewer, so this bounds the
 * work on any string a request carries.
 */
export const maxReactionEmojiLength = 32;

/** The most different emoji one message may carry; one more is refused (`TooManyReactions`). */
export const maxReactionsPerMessage = 20;

/**
 * The most people a message's reaction names, beside its exact `count`:
 * the tooltip's "Lauren, Varun, Priya and you", then "and 6 others".
 */
export const maxReactionPeopleNamed = 10;

const variationSelector = "\uFE0F";
const rgiEmoji = /^\p{RGI_Emoji}$/v;
const emoji = /^\p{Emoji}$/u;
const emojiPresentation = /^\p{Emoji_Presentation}$/u;
const emojiModifier = /^\p{Emoji_Modifier}$/u;

/** Whether `character` (one code point) is an emoji drawn as text unless FE0F follows. */
const drawnAsText = (character: string) =>
  emoji.test(character) && !emojiPresentation.test(character) && !emojiModifier.test(character);

/**
 * `value` as the reaction it names, in its canonical form (see the top of
 * this file), or `null` when it is not exactly one RGI emoji.
 */
export const reactionEmojiOf = (value: string): string | null => {
  if (value.length === 0 || value.length > maxReactionEmojiLength) {
    return null;
  }
  // Code points, on purpose: the rule reads each character of the sequence.
  const characters = Array.from(value.replaceAll(variationSelector, ""));
  let canonical = "";
  for (const [index, character] of characters.entries()) {
    canonical += character;
    const next = characters[index + 1];
    if (drawnAsText(character) && (next === undefined || !emojiModifier.test(next))) {
      canonical += variationSelector;
    }
  }
  return canonical.length <= maxReactionEmojiLength &&
    rgiEmoji.test(canonical) &&
    !emojiModifier.test(canonical)
    ? canonical
    : null;
};

/** Whether `value` is a reaction's emoji exactly as stored: valid and already canonical. */
export const isReactionEmoji = (value: string) => reactionEmojiOf(value) === value;

/**
 * `value` as a reaction, the input rule since custom emoji: one Unicode
 * emoji in its canonical form ({@link reactionEmojiOf}), or a workspace's
 * custom emoji by its name, `:name:` (`customReactionOf`); `null` for
 * anything else. A custom reaction is at most 32 characters (the name's
 * limit), so an app from before custom emoji reads it with
 * {@link isShownEmoji} and shows its name as a pill of text. Whether the
 * workspace has that emoji is the server's to check, at the press.
 */
export const reactionOf = (value: string): string | null =>
  reactionEmojiOf(value) ?? customReactionOf(value);

/** Whether `value` is a reaction exactly as stored: {@link reactionOf} answers it unchanged. */
export const isReaction = (value: string) => reactionOf(value) === value;

/**
 * A control character, or a bidirectional control, which could turn the
 * text around a pill or a tooltip. Not every format character (`\p{Cf}`):
 * ZWJ and the tag characters of a flag are parts of emoji.
 */
const controlCharacter = /[\p{Cc}\p{Bidi_Control}]/u;

/**
 * Whether `value` can be shown as a reaction's emoji that someone else
 * already stored: a well-formed (no lone surrogate, which could not be
 * percent-encoded into a path) non-empty string of at most
 * {@link maxReactionEmojiLength} UTF-16 code units with no control
 * character and no bidirectional control. Only its shape, on purpose: {@link isReactionEmoji} reads
 * the runtime's Unicode tables, and a server whose runtime knows an emoji
 * newer than an installed app's would otherwise store a reaction that
 * makes that app refuse every page holding it. Input (a request, a press,
 * a saved choice) takes the strict rule; what is read takes this one.
 */
export const isShownEmoji = (value: string) =>
  value.length > 0 &&
  value.length <= maxReactionEmojiLength &&
  value.isWellFormed() &&
  !controlCharacter.test(value);
