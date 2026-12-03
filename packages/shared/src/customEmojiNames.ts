import { slackEmojiNames } from "./slackEmojiNames.ts";

/**
 * The rules of a workspace's custom emoji that need no image: their names,
 * their limits, and how a reaction names one. The same on the server, in
 * the desktop main process and in the window. This file imports only the
 * generated list of Slack's standard names, so the window can use it
 * without bundling Effect.
 *
 * A custom emoji is written `:name:` everywhere it is used, in a message's
 * text and as a reaction: Zeke keeps the name, never a reference to an
 * image, so an emoji removed (or never imported) still shows as its name,
 * and one added later under that name shows in what was written before.
 */

/** The most custom emoji one workspace may have (an import stops there too). */
export const maxCustomEmoji = 2000;

/** The most bytes of one custom emoji's image. */
export const customEmojiMaxBytes = 256 * 1024;

/**
 * The most pixels of a custom emoji's image a side, by its own header.
 * Emoji are drawn at most at 64 pixels; Slack asks for 128. 512 leaves
 * room for sharp pictures while bounding what every app decodes, an
 * animated GIF's frames included.
 */
export const customEmojiMaxSide = 512;

/**
 * The most characters of a custom emoji's name. A reaction stores the name
 * as `:name:`, and every app since reactions began reads a reaction of at
 * most `maxReactionEmojiLength` (32) characters (`isShownEmoji`): 30 keeps
 * a custom reaction readable by every installed app, as a pill of text.
 */
export const customEmojiNameMaxLength = 30;

/**
 * Why an emoji of Slack's is left out of an import (`SlackEmojiSkipReason`
 * in `CustomEmoji.ts` says each), for the database, the server and the
 * window alike.
 */
export const slackEmojiSkipReasons = [
  "clash",
  "name",
  "too-large",
  "unsupported",
  "limit",
  "failed",
] as const;

export type SlackEmojiSkipReason = (typeof slackEmojiSkipReasons)[number];

/** The most emoji left out that an import of Slack's names (`SlackEmojiImportRun`'s `leftOut`). */
export const slackEmojiLeftOutNamed = 50;

/** The most other names (Slack's aliases) one custom emoji carries. */
export const maxCustomEmojiAliases = 20;

const nameShape = /^[a-z0-9_-]+$/;

/**
 * Why a name cannot be a custom emoji's: `shape`, not 1 to
 * {@link customEmojiNameMaxLength} of lowercase letters, digits, `-` and
 * `_` (Slack's own rule, with its length kept to what a reaction holds);
 * `standard`, the name of a standard emoji (`:smile:` stays the Unicode
 * one, so no custom emoji ever shadows it), skin tones included.
 */
export type CustomEmojiNameProblem = "shape" | "standard";

/** Whether `name` is the name of a standard emoji as Slack writes them. */
export const isStandardEmojiName = (name: string) =>
  Object.hasOwn(slackEmojiNames, name) || /^skin-tone-[1-6]$/.test(name);

/** What is wrong with `name` as a custom emoji's name, or `undefined` when nothing. */
export const customEmojiNameProblem = (name: string): CustomEmojiNameProblem | undefined => {
  if (name.length === 0 || name.length > customEmojiNameMaxLength || !nameShape.test(name)) {
    return "shape";
  }
  return isStandardEmojiName(name) ? "standard" : undefined;
};

/** Whether `name` may be a custom emoji's name. */
export const isCustomEmojiName = (name: string) => customEmojiNameProblem(name) === undefined;

/**
 * `value` as a custom emoji's reaction, `:name:`, or `null` when it is not
 * exactly a colon, a name {@link isCustomEmojiName} takes, and a colon.
 * Nothing is normalised: a name is already lowercase by its rule.
 */
export const customReactionOf = (value: string): string | null => {
  if (value.length < 3 || !value.startsWith(":") || !value.endsWith(":")) {
    return null;
  }
  return isCustomEmojiName(value.slice(1, -1)) ? value : null;
};

/** The name a custom reaction (`:name:`) names, or `null` for any other emoji. */
export const customEmojiNameOfReaction = (value: string): string | null =>
  customReactionOf(value) === null ? null : value.slice(1, -1);
