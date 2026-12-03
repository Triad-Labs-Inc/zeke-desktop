import { isTokenUserId, maxMentionedPeople } from "@zeke/shared/mentionTokens";
import { type ComposerChip, type NamedPerson, writtenName } from "./mentions.ts";

/**
 * The mention chips of the message box, as pure functions: how the caret
 * and the keys treat a chip, and how a copy carries one to a paste.
 *
 * The box stays a plain text area (AGENTS.md, "Mentions"): a chip is the
 * stretch of its text where a picked name is written (`ComposerChip`,
 * from `draftMentionsOf` in `lib/mentions.ts`), which the box draws as one
 * chip behind the text (`composer-chips.tsx`). To the caret it is one
 * character: the arrow keys step over it, a click inside it puts the
 * caret at its nearer edge, and Backspace just after it (Delete just
 * before it) selects it first, so the next press deletes it whole through
 * the text area's own delete, which keeps the browser's undo.
 */

/** The text area's selection, as its own three properties give it. */
export interface BoxSelection {
  readonly start: number;
  readonly end: number;
  readonly direction: "forward" | "backward" | "none";
}

/** The chip `position` is strictly inside, if any. */
const chipAround = (chips: ReadonlyArray<ComposerChip>, position: number) =>
  chips.find((chip) => chip.start < position && position < chip.end);

/**
 * Where an arrow key (`left` or `right`, `extend` with Shift) puts the
 * selection when a chip is in its way, or `undefined` to leave the key to
 * the text area. Without Shift, a caret at a chip's edge moves past the
 * whole chip; a selection that is not collapsed is left alone (the key
 * collapses it, as always). With Shift, the moving end (the focus) steps
 * over a chip whole, so a selection never ends inside one.
 */
export const arrowOverChip = (
  chips: ReadonlyArray<ComposerChip>,
  selection: BoxSelection,
  key: "left" | "right",
  extend: boolean,
): BoxSelection | undefined => {
  if (chips.length === 0) {
    return undefined;
  }
  const collapsed = selection.start === selection.end;
  if (!extend && !collapsed) {
    return undefined;
  }
  const backward = selection.direction === "backward";
  const focus = backward ? selection.start : selection.end;
  const anchor = backward ? selection.end : selection.start;
  const chip =
    chipAround(chips, focus) ??
    chips.find((other) => (key === "right" ? other.start === focus : other.end === focus));
  if (chip === undefined) {
    return undefined;
  }
  const to = key === "right" ? chip.end : chip.start;
  if (!extend) {
    return { start: to, end: to, direction: "none" };
  }
  return to < anchor
    ? { start: to, end: anchor, direction: "backward" }
    : { start: anchor, end: to, direction: to === anchor ? "none" : "forward" };
};

/**
 * The chip Backspace (just after it) or Delete (just before it) selects
 * on its first press, or `undefined` to leave the key to the text area: a
 * chip already selected, or anything else, is deleted by the key as any
 * selection is.
 */
export const chipToSelect = (
  chips: ReadonlyArray<ComposerChip>,
  selection: BoxSelection,
  key: "Backspace" | "Delete",
): ComposerChip | undefined => {
  if (selection.start !== selection.end) {
    return undefined;
  }
  const at = selection.start;
  return chips.find((chip) => (key === "Backspace" ? chip.end === at : chip.start === at));
};

/**
 * Where a collapsed caret that landed inside a chip (a click, Up or Down
 * arrow) goes: the chip's nearer edge, its end on a tie. `undefined` when
 * it is not inside one.
 */
export const caretOutOfChip = (
  chips: ReadonlyArray<ComposerChip>,
  caret: number,
): number | undefined => {
  const chip = chipAround(chips, caret);
  if (chip === undefined) {
    return undefined;
  }
  return caret - chip.start < chip.end - caret ? chip.start : chip.end;
};

/** Whether the selection is exactly one chip: the box draws it selected. */
export const selectedChipOf = (
  chips: ReadonlyArray<ComposerChip>,
  selection: { readonly start: number; readonly end: number },
): ComposerChip | undefined =>
  selection.start === selection.end
    ? undefined
    : chips.find((chip) => chip.start === selection.start && chip.end === selection.end);

/**
 * The clipboard type a copy from the message box writes beside its plain
 * text, so a paste into a message box keeps its chips as mentions. Electron
 * keeps a custom type for pages of the app; anywhere else only the plain
 * text (`@Name`) arrives.
 */
export const mentionsClipboardType = "application/x-zeke-mentions";

/** A chip of copied text: where it is in that text, and whose it is. */
interface CopiedChip {
  readonly start: number;
  readonly end: number;
  readonly userId: string;
}

/**
 * What {@link mentionsClipboardType} holds for the text `start`–`end` of
 * `text`: that text and the chips wholly inside it, by place in it, as
 * JSON; `undefined` when it holds no whole chip (the plain text is then
 * all a paste needs).
 */
export const copiedMentions = (
  text: string,
  start: number,
  end: number,
  chips: ReadonlyArray<ComposerChip>,
): string | undefined => {
  const inside = chips.filter((chip) => chip.start >= start && chip.end <= end);
  if (inside.length === 0) {
    return undefined;
  }
  return JSON.stringify({
    text: text.slice(start, end),
    chips: inside.map((chip): CopiedChip => ({
      start: chip.start - start,
      end: chip.end - start,
      userId: chip.userId,
    })),
  });
};

/** A pasted chip: where its name goes in the pasted text, and the person as picked. */
export interface PastedChip {
  readonly start: number;
  readonly person: NamedPerson;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * The chips of a paste: {@link copiedMentions}'s JSON read back. The
 * clipboard is not trusted, so the paste's chips are only those where all
 * of this holds, and none at all when the JSON does not read:
 *
 * - its text is the paste's plain text (`plain`; another program may have
 *   put other text beside an old copy);
 * - each chip lies in order inside that text, on `@` and a name;
 * - its id is one a person's token holds whole (`isTokenUserId`), so
 *   nothing but a person's token can ever be written into the sent text;
 * - it names someone the box may mention (`candidates`, whom the picker
 *   offers), under the very name the picker would write
 *   (`writtenName`), so a paste picks only what picking could;
 * - at most `maxMentionedPeople` of them.
 *
 * A chip that fails stays plain words in the pasted text.
 */
export const pastedMentions = (
  data: string,
  plain: string,
  candidates: ReadonlyArray<NamedPerson>,
): ReadonlyArray<PastedChip> => {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return [];
  }
  if (!isRecord(value) || value["text"] !== plain || !Array.isArray(value["chips"])) {
    return [];
  }
  const writtenNames = new Map(
    candidates.map((candidate) => [candidate.userId, writtenName(candidate.name)]),
  );
  const pasted: Array<PastedChip> = [];
  let after = 0;
  for (const chip of value["chips"] as ReadonlyArray<unknown>) {
    if (!isRecord(chip)) {
      return [];
    }
    const { start, end, userId } = chip;
    if (
      typeof start !== "number" ||
      typeof end !== "number" ||
      typeof userId !== "string" ||
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < after ||
      end > plain.length ||
      end - start < 2 ||
      plain[start] !== "@"
    ) {
      return [];
    }
    after = end;
    const name = plain.slice(start + 1, end);
    if (
      isTokenUserId(userId) &&
      writtenNames.get(userId) === name &&
      pasted.length < maxMentionedPeople
    ) {
      pasted.push({ start, person: { userId, name } });
    }
  }
  return pasted;
};
