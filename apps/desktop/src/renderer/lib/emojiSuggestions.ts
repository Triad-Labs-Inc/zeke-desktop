import { formattingSpans } from "@zeke/shared/messageMarkdown";
import { slackEmojiNames } from "@zeke/shared/slackEmojiNames";
import type { CustomEmojiSet, ShownCustomEmoji } from "./customEmoji.ts";

/**
 * Typing `:` and two letters in a message box offers matching emoji, as in
 * Slack (`:sh` offers `:shipit:` and 🚢): the rules, as pure functions.
 * The box's trigger menu (`message-composer.tsx`, over `trigger-menu.tsx`)
 * holds every choice as data and narrows it with {@link emojiFilterFor},
 * which picks the few shown once per query; `composer-emoji-suggestions.tsx`
 * draws them.
 *
 * - The trigger (`emojiTrigger`) starts only where a word may (UI SDK's
 *   `word` boundary: the start, after a space, an opening bracket or a
 *   quote), so `10:30` and `re:fix` offer nothing, and takes Slack's name
 *   characters. Fewer than {@link emojiQueryMinLength} of them, or a colon
 *   inside code (`emojiQueryInCode`), offer nothing, so the menu stays
 *   closed and Enter still sends.
 * - The workspace's custom emoji come first, then the standard ones (by
 *   their Slack shortcode or their name, "ship" or "Ship"), at most
 *   {@link emojiSuggestionLimit}, each kind by name. Only the best match
 *   shows: names that start with what was typed, else names with a word
 *   that does, else names that hold it; the menu keeps its data's order,
 *   so mixing them would put a weaker match first. A query that does not
 *   start with a letter or digit matches only names that start with it,
 *   so `:-1` and `:+1` work and an emoticon (`:-P`, `:-D`) offers
 *   nothing. One emoji shows once, by its own name before an alias.
 * - A custom emoji is written `:name:` (the name it was found by), a
 *   standard one as its character; a space follows, as after a mention.
 *   Only standard emoji the picker offers show (the window's emoji names,
 *   `useEmojiNames`: none newer than the system can draw), so none shows
 *   before those names have loaded.
 * - Per key, the menu asks the filter about each choice (a few thousand at
 *   most: the workspace's 2,000 and about 1,900 standard ones); the search
 *   runs once per match (the menu's own, from its controller), each ask
 *   after it a lookup.
 */

/** How many letters after the colon before anything is offered. */
export const emojiQueryMinLength = 2;

/** At most this many suggestions show. */
export const emojiSuggestionLimit = 8;

/** The trigger's rule for UI SDK's TriggerMenu: Slack's name characters, at most 30. */
export const emojiTrigger = {
  char: ":",
  pattern: /[A-Za-z0-9_+-]/,
  maxLength: 30,
} as const;

/** One emoji the box may offer, under one of its names. */
export interface EmojiChoice {
  /** The menu's value: `c:<name>` for a custom emoji's name, `s:<shortcode>` for a standard one's. */
  readonly key: string;
  /** The name it is offered by, without colons. */
  readonly name: string;
  /** What the menu matches it by: its name, and a standard one's words. */
  readonly words: ReadonlyArray<string>;
  /** What one emoji's names share, so it shows once. */
  readonly identity: string;
  /** What picking it writes, before the space. */
  readonly text: string;
  /** A custom emoji's image, or `undefined` for a standard one. */
  readonly custom?: ShownCustomEmoji;
  /** Whether it is the emoji's own name, not one of its aliases: shown before an alias. */
  readonly primary: boolean;
  /** A standard emoji's character. */
  readonly character?: string;
}

/** Every choice, and each by its key. */
export interface EmojiChoices {
  readonly list: ReadonlyArray<EmojiChoice>;
  readonly byKey: ReadonlyMap<string, EmojiChoice>;
}

const byName = (a: { readonly name: string }, b: { readonly name: string }) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

const characterOf = (codePoints: string) =>
  String.fromCodePoint(...codePoints.split("-").map((hex) => Number.parseInt(hex, 16)));

/**
 * The choices: the workspace's emoji by each of their names, then each
 * standard emoji the picker knows (`names`, the character to its name) by
 * its Slack shortcode, written as the picker writes it (with the emoji
 * presentation selector when that is the form it knows). Built when the
 * workspace's emoji or the names change, never per key.
 */
export function emojiChoicesOf(
  custom: CustomEmojiSet,
  names: ReadonlyMap<string, string> | null,
): EmojiChoices {
  const customChoices: EmojiChoice[] = [];
  for (const emoji of custom.emoji) {
    for (const name of [emoji.name, ...emoji.aliases]) {
      if (custom.byName.get(name) !== emoji) {
        continue;
      }
      customChoices.push({
        key: `c:${name}`,
        name,
        words: [name],
        identity: `c:${emoji.id}`,
        text: `:${name}:`,
        custom: emoji,
        primary: name === emoji.name,
      });
    }
  }
  const standardChoices: EmojiChoice[] = [];
  if (names !== null) {
    for (const [shortcode, codePoints] of Object.entries(slackEmojiNames)) {
      const bare = characterOf(codePoints);
      const character = names.has(bare) ? bare : `${bare}️`;
      const label = names.get(character);
      if (label === undefined) {
        continue;
      }
      standardChoices.push({
        key: `s:${shortcode}`,
        name: shortcode,
        words: [shortcode, label.toLowerCase()],
        identity: `s:${character}`,
        text: character,
        character,
        primary: true,
      });
    }
  }
  const list = [...customChoices.toSorted(byName), ...standardChoices.toSorted(byName)];
  return { list, byKey: new Map(list.map((choice) => [choice.key, choice])) };
}

/**
 * How well `choice` matches `typed` (lower case): 1 when its name starts
 * with it, 2 when a word of its name or of a standard emoji's name does
 * (`ship` in `passenger_ship`, `popper` in "Party popper"), 3 when it only
 * holds it, `undefined` when it does not.
 */
const tierOf = (choice: EmojiChoice, typed: string): 1 | 2 | 3 | undefined => {
  if (choice.name.startsWith(typed)) {
    return 1;
  }
  if (choice.words.some((word) => word.split(/[\s_-]+/).some((part) => part.startsWith(typed)))) {
    return 2;
  }
  return choice.words.some((word) => word.includes(typed)) ? 3 : undefined;
};

const startsWithWordCharacter = (typed: string) => /^[a-z0-9]/.test(typed);

/**
 * The keys of the choices `query` offers (see the top of this file): none
 * below the minimum length; else those of the best match found (a name
 * that starts with it, then a word that does, then any that holds it), at
 * most `limit`, custom ones first, each emoji once, by its own name before
 * an alias. The menu shows them in the data's order (custom, then
 * standard, each by name), so one tier keeps that order the person reads.
 */
export function emojiSuggestionsFor(
  choices: EmojiChoices,
  query: string,
  limit = emojiSuggestionLimit,
): ReadonlySet<string> {
  const typed = query.toLowerCase();
  if (typed.length < emojiQueryMinLength) {
    return new Set();
  }
  const tiers: [EmojiChoice[], EmojiChoice[], EmojiChoice[]] = [[], [], []];
  for (const choice of choices.list) {
    const tier = tierOf(choice, typed);
    if (tier !== undefined) {
      tiers[tier - 1]?.push(choice);
    }
  }
  // `:-1` and `:+1` are names; `:-P` and `:-D` are emoticons, not the
  // start of a word: a query that does not start with a letter or digit
  // matches only a name that starts with it.
  const best = startsWithWordCharacter(typed)
    ? (tiers.find((tier) => tier.length > 0) ?? [])
    : tiers[0];
  // An emoji's own name before its aliases, so it shows by it.
  const ordered = best.toSorted((a, b) => Number(b.primary) - Number(a.primary));
  const identities = new Map<string, string>();
  for (const choice of ordered) {
    if (!identities.has(choice.identity)) {
      identities.set(choice.identity, choice.key);
    }
  }
  const chosen = new Set(identities.values());
  // In the data's order, the custom ones first.
  return new Set(
    best
      .filter((choice) => chosen.has(choice.key))
      .slice(0, limit)
      .map((c) => c.key),
  );
}

/**
 * Whether the colon at `at` in `text` is inside code: a code span or a
 * code block as the message will read (an unclosed fence runs to the end),
 * or after an odd number of backticks on its line, a code span still
 * being typed.
 */
export function emojiQueryInCode(text: string, at: number): boolean {
  const inSpan = formattingSpans(text).some(
    (span) =>
      (span.kind === "code" && span.contentStart <= at && at < span.contentEnd) ||
      (span.kind === "code-block" && span.contentStart <= at && at <= span.contentEnd),
  );
  if (inSpan) {
    return true;
  }
  let backticks = 0;
  for (let index = text.lastIndexOf("\n", at - 1) + 1; index < at; index += 1) {
    if (text[index] === "\\") {
      index += 1;
    } else if (text[index] === "`") {
      backticks += 1;
    }
  }
  return backticks % 2 === 1;
}

/** The choice a menu item's value names, if any (the menu's values are `unknown`). */
export const choiceOf = (choices: EmojiChoices, value: unknown): EmojiChoice | undefined =>
  typeof value === "string" ? choices.byKey.get(value) : undefined;

/** The trigger menu's match, as its controller reads it (`getMatch`). */
export interface EmojiMatch {
  /** Where the colon is. */
  readonly start: number;
  /** The caret: where the query ends. */
  readonly end: number;
  readonly query: string;
}

/**
 * The trigger menu's filter for the emoji's data: whether a choice is
 * among those the query offers. `matchOf` reads the menu's own match (its
 * controller's `getMatch`, the colon's place), `textOf` the box's text,
 * for code. The search runs once per match (its place and query), so the
 * menu's many asks per key cost a lookup each.
 */
export function emojiFilterFor(
  choices: EmojiChoices,
  matchOf: () => EmojiMatch | null,
  textOf: () => string,
): (item: { readonly value: unknown }, query: string) => boolean {
  let lastKey: string | undefined;
  let shown: ReadonlySet<string> = new Set();
  return (item, query) => {
    if (query.length < emojiQueryMinLength) {
      return false;
    }
    const match = matchOf();
    const key = match === null ? `-:${query}` : `${match.start}:${match.end}:${query}`;
    if (key !== lastKey) {
      lastKey = key;
      shown =
        match !== null && emojiQueryInCode(textOf(), match.start)
          ? new Set()
          : emojiSuggestionsFor(choices, query);
    }
    return typeof item.value === "string" && shown.has(item.value);
  };
}
