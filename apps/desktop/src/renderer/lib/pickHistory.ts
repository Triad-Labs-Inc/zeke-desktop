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
 * Bounded: the last `pickHistoryLimit` texts of one draft, forgotten when
 * the box shows another draft (setting the text area's value from code
 * empties its undo too).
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

export const emptyPickHistory = (draftKey: string): PickHistory => ({ draftKey, entries: [] });

/** `history` with `text` remembered with `picked`, the newest last. */
export const rememberPicks = (
  history: PickHistory,
  draftKey: string,
  text: string,
  picked: ReadonlyArray<NamedPerson>,
): PickHistory => {
  const kept =
    history.draftKey === draftKey ? history.entries.filter((entry) => entry.text !== text) : [];
  return {
    draftKey,
    entries: [...kept, { text, picked }].slice(-pickHistoryLimit),
  };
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
