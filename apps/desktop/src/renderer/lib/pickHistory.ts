import { messageMaxLength } from "@zeke/shared/messageText";
import type { NamedPerson } from "./mentions.ts";

/**
 * What the message box remembers of its recent texts, so the browser's
 * undo and redo bring a chip back with its person.
 *
 * A draft keeps only the picks its text still writes (`pickedStillIn`):
 * deleting or cutting a chip drops its pick. The text area's own undo
 * then puts the name back as words, which would send as plain text and
 * notify nobody. So each text the box held is remembered with its picks,
 * and an undo or a redo (`isHistoryStep`) that brings back a text
 * remembered takes those picks again. Only an undo or a redo does: a
 * name typed again by hand stays words, as it always was.
 *
 * Only texts that carry picks are kept (a text with none forgets its
 * entry), at most `pickHistoryLimit` of them and `pickHistoryMaxCharacters`
 * in all, none longer than `pickHistoryMaxTextLength`, the oldest going
 * first; all forgotten when the box shows another draft (setting the text
 * area's value from code empties its undo too).
 */
export interface PickHistory {
  readonly draftKey: string;
  readonly entries: ReadonlyArray<PickHistoryEntry>;
}

interface PickHistoryEntry {
  readonly text: string;
  readonly picked: ReadonlyArray<NamedPerson>;
}

/** How many texts one draft remembers. */
export const pickHistoryLimit = 100;

/** The longest text remembered: a few messages' worth, past which undo rarely matters. */
export const pickHistoryMaxTextLength = 4 * messageMaxLength;

/** How many characters one draft's remembered texts hold in all. */
export const pickHistoryMaxCharacters = 8 * messageMaxLength;

export const emptyPickHistory = (draftKey: string): PickHistory => ({ draftKey, entries: [] });

/**
 * `history` with `text` remembered with `picked`, the newest last; a text
 * with no picks, or too long, only forgets what was remembered of it.
 */
export const rememberPicks = (
  history: PickHistory,
  draftKey: string,
  text: string,
  picked: ReadonlyArray<NamedPerson>,
): PickHistory => {
  const kept =
    history.draftKey === draftKey ? history.entries.filter((entry) => entry.text !== text) : [];
  if (picked.length === 0 || text.length > pickHistoryMaxTextLength) {
    return kept.length === history.entries.length && history.draftKey === draftKey
      ? history
      : { draftKey, entries: kept };
  }
  const entries = [...kept, { text, picked }].slice(-pickHistoryLimit);
  let characters = entries.reduce((total, entry) => total + entry.text.length, 0);
  let first = 0;
  while (characters > pickHistoryMaxCharacters) {
    characters -= entries[first]!.text.length;
    first += 1;
  }
  return { draftKey, entries: entries.slice(first) };
};

/** The picks `text` had when the draft last held it, if remembered. */
export const recalledPicks = (
  history: PickHistory,
  draftKey: string,
  text: string,
): ReadonlyArray<NamedPerson> | undefined =>
  history.draftKey === draftKey
    ? history.entries.findLast((entry) => entry.text === text)?.picked
    : undefined;

/** Whether an `input` event's `inputType` is the text area's undo or redo. */
export const isHistoryStep = (inputType: string | undefined) =>
  inputType === "historyUndo" || inputType === "historyRedo";
