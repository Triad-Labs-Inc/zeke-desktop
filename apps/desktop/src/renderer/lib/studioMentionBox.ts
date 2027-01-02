import {
  studioMentionsIn,
  studioMentionName,
  studioMentionText,
} from "@zeke/shared/studioMentions";
import {
  changedStretch,
  type ChipLook,
  type ComposerChip,
  draftMentionsOf,
  type NamedPerson,
  pickedStillIn,
  picksAfterChange,
  placesOf,
} from "./mentions.ts";
import { studioMentionKey, studioMentionTargetOf } from "./studioMentionChoices.ts";
import { studioReferenceTitleNow } from "./studioReferences.ts";

/**
 * Studio's draft as its message box shows it. A draft is kept, and sent, with a
 * link for each mention (`studioMentions.ts`), while the box shows `@Title` as a
 * chip. The picks and chips are the team message box's own (`mentions.ts`), with
 * the key of what is named where that one has a person's ID.
 */

export interface StudioMentionBox {
  /** The draft it was made from, or last wrote. */
  readonly draft: string;
  readonly text: string;
  readonly picked: ReadonlyArray<NamedPerson>;
}

const noChips: ReadonlyArray<ComposerChip> = [];

/**
 * In the place of a key, for a name the person typed themselves: it stays words. Picks go by the
 * order of a name in the text (`toSentText`), so without one of its own such a name takes that of
 * another, and with two threads of one title a link would lead to the wrong one.
 */
const typedKey = "typed";
const isTyped = ({ userId }: Pick<NamedPerson, "userId">): boolean => userId === typedKey;

const allChips = (text: string, picked: ReadonlyArray<NamedPerson>): ReadonlyArray<ComposerChip> =>
  picked.length === 0 ? noChips : draftMentionsOf(text, picked, false).chips;

export const studioBoxChips = (
  text: string,
  picked: ReadonlyArray<NamedPerson>,
): ReadonlyArray<ComposerChip> => {
  const chips = allChips(text, picked);
  return picked.some(isTyped) ? chips.filter((chip) => !isTyped(chip)) : chips;
};

/** How a chip is drawn: a thread's or project's in a link's colour, the workspace's own in ink. */
export const studioChipLook = ({ userId }: Pick<ComposerChip, "userId">): ChipLook => {
  const kind = studioMentionTargetOf(userId)?.kind;
  if (kind === "channel") return { look: "other", isChannel: true };
  return { look: kind === "thread" || kind === "project" ? "thread" : "other" };
};

/** `picked` with these for `name`, one for each place it is written at, in order. */
const withPicksOf = (
  picked: ReadonlyArray<NamedPerson>,
  name: string,
  keys: ReadonlyArray<string>,
): ReadonlyArray<NamedPerson> => [
  ...picked.filter((pick) => pick.name !== name),
  ...keys.map((userId) => ({ userId, name })),
];

/** Whose each place of `name` is: a pick's that holds it, or that its chip shares; else typed. */
const keysOfPlaces = (
  text: string,
  picked: ReadonlyArray<NamedPerson>,
  name: string,
): ReadonlyArray<{ readonly at: number; readonly key: string }> => {
  const picks = picked.filter((pick) => pick.name === name);
  const isRead = picks.length > 0 ? picked : [...picked, { userId: typedKey, name }];
  return (placesOf(text, isRead).get(`@${name}`) ?? []).map(({ at, counts, holds }) => ({
    at,
    key: (holds === -1 ? (counts ? picks.at(-1) : undefined) : picks[holds])?.userId ?? typedKey,
  }));
};

/** The picks with `pick` at `at`, where it is or is about to be, and every other place as it is now. */
export const withStudioPickAt = (
  text: string,
  at: number,
  picked: ReadonlyArray<NamedPerson>,
  pick: NamedPerson,
): ReadonlyArray<NamedPerson> => {
  const others = keysOfPlaces(text, picked, pick.name).filter((place) => place.at !== at);
  return withPicksOf(picked, pick.name, [
    ...others.filter((place) => place.at < at).map(({ key }) => key),
    pick.userId,
    ...others.filter((place) => place.at > at).map(({ key }) => key),
  ]);
};

/**
 * The picks after the text changed (`picksAfterChange`). One more of a name that has picks is typed
 * until it is picked or pasted as one: it is no link, and leaves the others their own.
 */
export const studioPicksAfterChange = (
  before: string,
  after: string,
  picked: ReadonlyArray<NamedPerson>,
  caret?: number,
): ReadonlyArray<NamedPerson> => {
  let picks: ReadonlyArray<NamedPerson> = pickedStillIn(
    after,
    picksAfterChange(before, after, picked, caret),
  );
  if (picks.length === 0) return picks;
  const written = placesOf(after, picks);
  for (const name of new Set(picks.map((pick) => pick.name))) {
    const keys = picks.filter((pick) => pick.name === name).map(({ userId }) => userId);
    const places = written.get(`@${name}`) ?? [];
    if (places.length <= keys.length) continue;
    const { start, grown } = changedStretch(before, after, caret);
    const wasAt = new Set((placesOf(before, picked).get(`@${name}`) ?? []).map(({ at }) => at));
    const isOld = ({ at }: { readonly at: number }) => wasAt.has(at < start ? at : at - grown);
    if (places.filter(isOld).length !== keys.length) continue;
    const left = keys.values();
    picks = withPicksOf(
      picks,
      name,
      places.map((place) => (isOld(place) ? (left.next().value ?? typedKey) : typedKey)),
    );
  }
  return picks;
};

interface ShownMention extends NamedPerson {
  readonly start: number;
  readonly end: number;
}

/** The mentions of a draft that a chip would save as they are, but for today's title. */
const mentionsToShow = (draft: string): ReadonlyArray<ShownMention> => {
  // A text box writes no other line break than "\n", and chips are placed by those.
  if (draft.includes("\r")) return [];
  return studioMentionsIn(draft).flatMap(({ target, name, start, end }) => {
    if (studioMentionText(target, name) !== draft.slice(start, end)) return [];
    const title = studioReferenceTitleNow(target);
    const written = (title === undefined ? "" : studioMentionName(title)) || name;
    return [{ userId: studioMentionKey(target), name: written, start, end }];
  });
};

const boxWith = (
  draft: string,
  mentions: ReadonlyArray<ShownMention>,
): { readonly box: StudioMentionBox; readonly starts: ReadonlyArray<number> } => {
  const starts: Array<number> = [];
  let text = "";
  let from = 0;
  for (const { name, start, end } of mentions) {
    text += draft.slice(from, start);
    starts.push(text.length);
    text += `@${name}`;
    from = end;
  }
  const picked = mentions.map(({ userId, name }) => ({ userId, name }));
  return { box: { draft, text: text + draft.slice(from), picked }, starts };
};

/** The picks of a draft where these names are also written by hand. */
const withTyped = (
  { text, picked }: StudioMentionBox,
  starts: ReadonlyArray<number>,
  names: ReadonlySet<string>,
): ReadonlyArray<NamedPerson> => {
  const keyAt = new Map(starts.map((start, index) => [start, picked[index]?.userId]));
  let picks = picked;
  for (const name of names) {
    const places = placesOf(text, picked).get(`@${name}`) ?? [];
    picks = withPicksOf(
      picks,
      name,
      places.map(({ at }) => keyAt.get(at) ?? typedKey),
    );
  }
  return picks;
};

/**
 * What a draft shows in the box: a mention by today's title where that makes it a
 * chip, and any other link as it is written. In code, or beside a letter, `@Title`
 * would be plain words, and the next edit would save it without its link.
 */
export const studioBoxOf = (draft: string): StudioMentionBox => {
  let mentions = mentionsToShow(draft);
  for (;;) {
    const { box, starts } = boxWith(draft, mentions);
    const chips = new Map(allChips(box.text, box.picked).map((chip) => [chip.start, chip]));
    const chipOf = ({ name }: ShownMention, index: number) => {
      const chip = chips.get(starts[index] ?? -1);
      return chip !== undefined && chip.end - chip.start === name.length + 1 ? chip : undefined;
    };
    // One that is no chip can also give its place among those of its name to another, so it goes first.
    let left = mentions.filter((mention, index) => chipOf(mention, index) !== undefined);
    if (left.length === mentions.length) {
      left = mentions.filter((mention, index) => chipOf(mention, index)?.userId === mention.userId);
    }
    if (left.length === mentions.length && chips.size > mentions.length) {
      // The same words, typed, would become a link.
      const isShown = new Set(starts);
      const typed = new Set(
        [...chips.values()]
          .filter(({ start }) => !isShown.has(start))
          .map(({ start, end }) => box.text.slice(start + 1, end)),
      );
      const picked = withTyped(box, starts, typed);
      if (studioDraftOf(box.text, picked) === draft) return { ...box, picked };
      left = mentions.filter(({ name }) => !typed.has(name));
    }
    if (left.length === mentions.length) return box;
    mentions = left;
  }
};

/** The draft that `text` and its picks stand for: every chip as its link, all else as typed. */
export const studioDraftOf = (text: string, picked: ReadonlyArray<NamedPerson>): string => {
  return draftOfSlice(text, studioBoxChips(text, picked), 0, text.length);
};

/** The draft from `start` to `end` of `text`; a chip cut by either is only its words. */
const draftOfSlice = (
  text: string,
  chips: ReadonlyArray<ComposerChip>,
  start: number,
  end: number,
): string => {
  let draft = "";
  let from = start;
  for (const chip of chips) {
    if (chip.start < start || chip.end > end) continue;
    const target = studioMentionTargetOf(chip.userId);
    const name = text.slice(chip.start + 1, chip.end);
    draft +=
      text.slice(from, chip.start) +
      ((target === undefined ? undefined : studioMentionText(target, name)) ?? `@${name}`);
    from = chip.end;
  }
  return draft + text.slice(from, end);
};

/** The draft before `start` and after `end`, each mention still its own. */
export const studioDraftAround = (
  { text, picked }: Pick<StudioMentionBox, "text" | "picked">,
  start: number,
  end: number,
): readonly [string, string] => {
  const chips = studioBoxChips(text, picked);
  return [draftOfSlice(text, chips, 0, start), draftOfSlice(text, chips, end, text.length)];
};
