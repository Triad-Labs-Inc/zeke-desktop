import { slackAccountNeededRefusal } from "@zeke/shared/workspacePermissions";
import type { MessageReactionView, ReactionFailureView, ReactionProblem } from "@zeke/shared";
import { maxReactionsPerMessage, reactionOf } from "@zeke/shared/reactionEmoji";

/**
 * Reactions in the window, as pure functions: how a row carries its
 * reactions and their failures as one string each (so the memoised rows
 * stay plain values), the words of a pill, its tooltip and a failed
 * press, and what a pick in the emoji picker does. The main process owns
 * every press (`messageReactions.ts` there) and shows it at once in the
 * view: the window keeps no reaction state of its own.
 */

/** One pill's reaction, as a row reads it back from {@link reactionsKeyOf}. */
export type ShownReaction = Pick<MessageReactionView, "emoji" | "count" | "reacted" | "people">;

/** One failed press, as a row reads it back from {@link reactionFailuresOf}. */
export type ShownReactionFailure = Pick<ReactionFailureView, "emoji" | "on" | "problem">;

/**
 * A message's reactions as one string, for a memoised row's props; `null`
 * for none, so a message with no reactions shows no pill row.
 * {@link reactionsFromKey} reads it back.
 */
export const reactionsKeyOf = (reactions: ReadonlyArray<ShownReaction>): string | null =>
  reactions.length === 0
    ? null
    : JSON.stringify(
        reactions.map(({ emoji, count, reacted, people }) => ({
          emoji,
          count,
          reacted,
          people: people.map(({ userId, name }) => ({ userId, name })),
        })),
      );

/** Whether `value` is an object with a string at each of `keys`. */
const hasStrings = <Key extends string>(
  value: unknown,
  keys: ReadonlyArray<Key>,
): value is Record<Key, string> =>
  typeof value === "object" &&
  value !== null &&
  keys.every((key) => typeof Reflect.get(value, key) === "string");

const isShownReaction = (value: unknown): value is ShownReaction =>
  hasStrings(value, ["emoji"]) &&
  "count" in value &&
  typeof value.count === "number" &&
  "reacted" in value &&
  typeof value.reacted === "boolean" &&
  "people" in value &&
  Array.isArray(value.people) &&
  value.people.every((person) => hasStrings(person, ["userId", "name"]));

const isShownFailure = (value: unknown): value is ShownReactionFailure =>
  hasStrings(value, ["emoji", "problem"]) && "on" in value && typeof value.on === "boolean";

/** The list `key` holds, keeping only the entries `isEntry` takes; empty for `null`. */
const readList = <Entry>(
  key: string | null,
  isEntry: (value: unknown) => value is Entry,
): ReadonlyArray<Entry> => {
  if (key === null) {
    return [];
  }
  const value: unknown = JSON.parse(key);
  return Array.isArray(value) ? value.filter(isEntry) : [];
};

/** {@link reactionsKeyOf}'s string read back; empty for `null`. */
export const reactionsFromKey = (key: string | null): ReadonlyArray<ShownReaction> =>
  readList(key, isShownReaction);

/**
 * The failed presses of a view by message, each message's as one string
 * for its row ({@link reactionFailuresOf} reads it back).
 */
export const reactionFailuresByMessage = (
  failures: ReadonlyArray<ReactionFailureView>,
): ReadonlyMap<string, string> => {
  const byMessage = new Map<string, ShownReactionFailure[]>();
  for (const { messageId, emoji, on, problem } of failures) {
    const list = byMessage.get(messageId) ?? [];
    list.push({ emoji, on, problem });
    byMessage.set(messageId, list);
  }
  return new Map([...byMessage].map(([messageId, list]) => [messageId, JSON.stringify(list)]));
};

/** A row's failed presses read back; empty for `null`. */
export const reactionFailuresOf = (key: string | null): ReadonlyArray<ShownReactionFailure> =>
  readList(key, isShownFailure);

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** One piece of {@link reactorsPieces}: a person's name, or the words around the names. */
export interface ReactorsPiece {
  readonly text: string;
  /** A person's name, which the tooltip isolates (`<bdi>`), so a right-to-left name keeps the order. */
  readonly name: boolean;
}

/**
 * Who reacted, for the pill's tooltip after its emoji, in pieces: up to
 * ten names (`people`, never the reader, in the order they reacted), then
 * "you" when the reader did ("You" when it comes first), then the rest as
 * "N others", joined as "Lauren, Varun, Priya and you", "Lauren and 6
 * others", "You". A name is never changed, not even its first letter.
 * With no name to show (the people are not known), "3 people".
 */
export const reactorsPieces = ({
  count,
  reacted,
  people,
}: ShownReaction): ReadonlyArray<ReactorsPiece> => {
  const others = Math.max(0, count - people.length - (reacted ? 1 : 0));
  if (people.length === 0 && !reacted) {
    return [{ text: plural(count, "person", "people"), name: false }];
  }
  const parts: ReadonlyArray<ReactorsPiece> = [
    ...people.map((person) => ({ text: person.name, name: true })),
    ...(reacted ? [{ text: people.length === 0 ? "You" : "you", name: false }] : []),
    ...(others > 0 ? [{ text: plural(others, "other", "others"), name: false }] : []),
  ];
  return parts.flatMap((part, index) => {
    const separator = index === 0 ? null : index === parts.length - 1 ? " and " : ", ";
    return separator === null ? [part] : [{ text: separator, name: false }, part];
  });
};

/** {@link reactorsPieces} as one string: "Lauren, Varun, Priya and you". */
export const reactorsWords = (reaction: ShownReaction): string =>
  reactorsPieces(reaction)
    .map((piece) => piece.text)
    .join("");

/**
 * How an emoji is named in words: its name from the emoji data, from
 * `names` (`useEmojiNames`), with a small first letter, as it reads inside
 * a sentence ("thumbs up"); the emoji itself while the names are not
 * loaded, or for one the data does not know.
 */
export const emojiWords = (emoji: string, names: ReadonlyMap<string, string> | null): string => {
  const name = names?.get(emoji);
  return name === undefined ? emoji : name.charAt(0).toLowerCase() + name.slice(1);
};

/**
 * A pill's accessible name: what it shows, its emoji's name and count, and
 * whether the reader is among them ("thumbs up, 3 reactions, including
 * yours"). It is a toggle (`aria-pressed`), so a screen reader also says
 * whether it is pressed; the tooltip (who reacted) describes it.
 */
export const reactionPillLabel = (
  { emoji, count, reacted }: ShownReaction,
  names: ReadonlyMap<string, string> | null,
): string =>
  `${emojiWords(emoji, names)}, ${plural(count, "reaction", "reactions")}${
    reacted ? ", including yours" : ""
  }`;

/**
 * Where the focus goes when the pill of `pressed`, which the person
 * pressed in the row of pills `before` (its emoji in order), is gone from
 * `after`: the index of the button in the new row, its pills then Add
 * reaction (`after.length`): the next pill of `before` still there, else
 * the previous one, else Add reaction. `null` while `pressed` is still
 * there.
 */
export const focusAfterPillGone = (
  before: ReadonlyArray<string>,
  after: ReadonlyArray<string>,
  pressed: string,
): number | null => {
  if (after.includes(pressed)) {
    return null;
  }
  const at = before.indexOf(pressed);
  const next = before.slice(at + 1).find((emoji) => after.includes(emoji));
  const previous = before.slice(0, Math.max(0, at)).findLast((emoji) => after.includes(emoji));
  const target = next ?? previous;
  return target === undefined ? after.length : after.indexOf(target);
};

/**
 * A quick reaction's name in the bar, by its emoji's name ("React with
 * thumbs up"): the same in both states, as a toggle's should be.
 */
export const quickReactionLabel = (emoji: string, names: ReadonlyMap<string, string> | null) =>
  `React with ${emojiWords(emoji, names)}`;

/** Why Add reaction is off on a message that carries the most different emoji. */
export const reactionsFullReason = `A message holds up to ${maxReactionsPerMessage} different emoji`;

/** Whether `reactions` hold the most different emoji a message may carry. */
const isFull = (reactions: ReadonlyArray<ShownReaction>) =>
  reactions.length >= maxReactionsPerMessage;

/**
 * Why reacting with `emoji` on a message with `reactions` is off now, or
 * `null`: `blocked` (no connection, the sign-in being checked: the reason
 * Edit and Delete give), else, for an emoji the message does not carry
 * yet, a message that carries the most already. An emoji it carries can
 * always be pressed.
 */
export const reactBlockedReason = (
  reactions: ReadonlyArray<ShownReaction>,
  emoji: string | null,
  blocked: string | null,
): string | null => {
  if (blocked !== null) {
    return blocked;
  }
  const carried = emoji !== null && reactions.some((reaction) => reaction.emoji === emoji);
  return !carried && isFull(reactions) ? reactionsFullReason : null;
};

/**
 * What a pick of `picked` in the emoji picker does on a message with
 * `reactions`: the press of its canonical form (`reactionOf`: a Unicode
 * emoji by `reactionEmojiOf`, so the same heart from two pickers is one
 * reaction, or a workspace's custom emoji as `:name:`), adding it, or taking it
 * back when the reader already reacted with it; `full` for a new emoji on
 * a message that carries the most already (the picker says so:
 * {@link reactionsFullReason}); `null` when it is no reaction's emoji.
 */
export const pickedReaction = (
  reactions: ReadonlyArray<ShownReaction>,
  picked: string,
): { readonly emoji: string; readonly on: boolean } | "full" | null => {
  const emoji = reactionOf(picked);
  if (emoji === null) {
    return null;
  }
  const held = reactions.find((reaction) => reaction.emoji === emoji);
  if (held === undefined && isFull(reactions)) {
    return "full";
  }
  return { emoji, on: held?.reacted !== true };
};

/** What a failed press says after "Reaction not added." or "Reaction not removed." */
const problemSentences: Readonly<Record<Exclude<ReactionProblem, "not-done">, string>> = {
  offline: "You are offline.",
  "sign-in": "Zeke is checking your sign-in.",
  "not-allowed": "You cannot react to messages here.",
  "person-left": "This person is no longer in the workspace.",
  "too-many": `${reactionsFullReason}.`,
  "too-fast": "You are reacting too fast. Try again in a moment.",
  "slack-account": `${slackAccountNeededRefusal}.`,
};

/**
 * The line under a message whose press of a reaction did not take:
 * "Reaction not added. You are offline.", "Reaction not removed. …".
 */
export const reactionProblemLine = ({ on, problem }: Omit<ShownReactionFailure, "emoji">) =>
  `Reaction not ${on ? "added" : "removed"}. ${
    problem === "not-done"
      ? `Zeke could not ${on ? "add" : "remove"} it.`
      : problemSentences[problem]
  }`;
