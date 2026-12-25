import {
  studioMentionsIn,
  studioMentionName,
  studioMentionText,
} from "@zeke/shared/studioMentions";
import { type ComposerChip, draftMentionsOf, type NamedPerson } from "./mentions.ts";
import { studioMentionKey, studioMentionTargetOf } from "./studioMentionChoices.ts";
import { studioReferenceTitle } from "./studioReferences.ts";
import { studioStore } from "./studioStore.ts";

/**
 * Studio's draft as its message box shows it. A draft is kept, and sent, with a
 * link for each mention (`studioMentions.ts`), while the box shows `@Title` as a
 * chip. The picks and chips are the team message box's own (`mentions.ts`), with
 * a thread's or project's key where that one has a person's ID.
 */

export interface StudioMentionBox {
  /** The draft it was made from, or last wrote. */
  readonly draft: string;
  readonly text: string;
  readonly picked: ReadonlyArray<NamedPerson>;
}

const noChips: ReadonlyArray<ComposerChip> = [];

export const studioBoxChips = (
  text: string,
  picked: ReadonlyArray<NamedPerson>,
): ReadonlyArray<ComposerChip> =>
  picked.length === 0 ? noChips : draftMentionsOf(text, picked, false).chips;

interface ShownMention extends NamedPerson {
  readonly start: number;
  readonly end: number;
}

/** The mentions of a draft that a chip would save as they are, but for today's title. */
const mentionsToShow = (draft: string): ReadonlyArray<ShownMention> => {
  // A text box writes no other line break than "\n", and chips are placed by those.
  if (draft.includes("\r")) return [];
  const state = studioStore.getState();
  return studioMentionsIn(draft).flatMap(({ target, name, start, end }) => {
    if (studioMentionText(target, name) !== draft.slice(start, end)) return [];
    const title = studioReferenceTitle(state, target);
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

/**
 * What a draft shows in the box: a mention by today's title where that makes it a
 * chip, and any other link as it is written. In code, or beside a letter, `@Title`
 * would be plain words, and the next edit would save it without its link.
 */
export const studioBoxOf = (draft: string): StudioMentionBox => {
  let mentions = mentionsToShow(draft);
  for (;;) {
    const { box, starts } = boxWith(draft, mentions);
    const chips = new Map(studioBoxChips(box.text, box.picked).map((chip) => [chip.start, chip]));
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
      left = mentions.filter(({ name }) => !typed.has(name));
    }
    if (left.length === mentions.length) return box;
    mentions = left;
  }
};

/** The draft that `text` and its picks stand for: every chip as its link, all else as typed. */
export const studioDraftOf = (text: string, picked: ReadonlyArray<NamedPerson>): string => {
  let draft = "";
  let from = 0;
  for (const { start, end, userId } of studioBoxChips(text, picked)) {
    const target = studioMentionTargetOf(userId);
    const mention =
      target === undefined ? undefined : studioMentionText(target, text.slice(start + 1, end));
    draft += text.slice(from, start) + (mention ?? text.slice(start, end));
    from = end;
  }
  return draft + text.slice(from);
};
