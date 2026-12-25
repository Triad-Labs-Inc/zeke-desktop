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

/** What a draft shows in the box, each mention by today's title. */
export const studioBoxOf = (draft: string): StudioMentionBox => {
  const state = studioStore.getState();
  const picked: Array<NamedPerson> = [];
  let text = "";
  let from = 0;
  for (const { target, name, start, end } of studioMentionsIn(draft)) {
    const title = studioReferenceTitle(state, target);
    const written = (title === undefined ? "" : studioMentionName(title)) || name;
    picked.push({ userId: studioMentionKey(target), name: written });
    text += `${draft.slice(from, start)}@${written}`;
    from = end;
  }
  return { draft, text: text + draft.slice(from), picked };
};

const noChips: ReadonlyArray<ComposerChip> = [];

export const studioBoxChips = (
  text: string,
  picked: ReadonlyArray<NamedPerson>,
): ReadonlyArray<ComposerChip> =>
  picked.length === 0 ? noChips : draftMentionsOf(text, picked, false).chips;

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
