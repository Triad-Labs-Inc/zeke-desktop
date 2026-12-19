import { isValidStudioChartHexColor } from "@zeke/shared/studioCharts";
import {
  studioMaxSlideTextLength,
  studioMaxSlideTextParagraphs,
  type StudioSlideTextParagraph,
  type StudioSlideTextRun,
} from "@zeke/shared/studioSlides";
import { isXmlDisallowedCodeUnit } from "@zeke/shared/studioSlidesElementValidation";
import { keepWholeCharacters } from "@zeke/shared/studioSlidesPlainText";
import type * as Y from "yjs";
import { deckTextFormat } from "./deckYjsLayout.ts";
import { toWellFormedText } from "@zeke/shared/wellFormedText";

/**
 * A deck's Y.Texts: a text box's paragraphs ({@link deckTextFormat}) and a
 * slide's notes, read and written. A write changes only what differs, so
 * someone typing elsewhere in the same text keeps their text.
 */

type Attributes = Readonly<Record<string, unknown>>;

/** One formatting of text, as a key to compare and the Yjs attributes that set it exactly. */
interface Formatting {
  readonly key: string;
  readonly attributes: Attributes;
}

const formattingOf = (
  marks: { bold: boolean; italic: boolean; underline: boolean },
  color: string | null,
  bullet: boolean,
): Formatting => ({
  key: `${Number(marks.bold)}${Number(marks.italic)}${Number(marks.underline)}${Number(bullet)}${color ?? ""}`,
  // `null` removes an attribute, so every one is set, never inherited.
  attributes: {
    bold: marks.bold || null,
    italic: marks.italic || null,
    underline: marks.underline || null,
    [deckTextFormat.runColor]: color,
    [deckTextFormat.bullet]: bullet || null,
  },
});

const colorOf = (value: unknown): string | null =>
  isValidStudioChartHexColor(value) ? value : null;

const formattingOfAttributes = (attributes: Attributes | undefined): Formatting =>
  formattingOf(
    {
      bold: attributes?.["bold"] === true,
      italic: attributes?.["italic"] === true,
      underline: attributes?.["underline"] === true,
    },
    colorOf(attributes?.[deckTextFormat.runColor]),
    attributes?.[deckTextFormat.bullet] === true,
  );

const formattingOfRun = (run: StudioSlideTextRun): Formatting =>
  formattingOf(
    { bold: run.bold === true, italic: run.italic === true, underline: run.underline === true },
    run.color ?? null,
    false,
  );

const paragraphEndFormatting = (bullet: boolean): Formatting =>
  formattingOf({ bold: false, italic: false, underline: false }, null, bullet);

const plainFormatting: Formatting = { key: "", attributes: {} };

/**
 * A text as one entry per UTF-16 code unit, as Yjs counts positions: its
 * character (`null` for an embed, which a deck never writes) and formatting.
 */
interface Units {
  readonly chars: Array<string | null>;
  readonly formats: Array<Formatting>;
}

const pushText = (units: Units, text: string, formatting: Formatting) => {
  for (let index = 0; index < text.length; index += 1) {
    units.chars.push(text.charAt(index));
    units.formats.push(formatting);
  }
};

type DeltaOp = { readonly insert?: unknown; readonly attributes?: Attributes };

const isDeltaOp = (op: unknown): op is DeltaOp =>
  typeof op === "object" &&
  op !== null &&
  (!("attributes" in op) || (typeof op.attributes === "object" && op.attributes !== null));

const deltaOf = (text: Y.Text): ReadonlyArray<DeltaOp> => {
  // Yjs types its delta as `any`.
  const delta: unknown = text.toDelta();
  return Array.isArray(delta) ? delta.filter(isDeltaOp) : [];
};

const unitsOfText = (text: Y.Text, formatted: boolean): Units => {
  const units: Units = { chars: [], formats: [] };
  for (const op of deltaOf(text)) {
    const formatting = formatted ? formattingOfAttributes(op.attributes) : plainFormatting;
    if (typeof op.insert === "string") {
      pushText(units, op.insert, formatting);
    } else {
      units.chars.push(null);
      units.formats.push(formatting);
    }
  }
  return units;
};

const unitsOfParagraphs = (paragraphs: ReadonlyArray<StudioSlideTextParagraph>): Units => {
  const units: Units = { chars: [], formats: [] };
  for (const paragraph of paragraphs) {
    for (const run of paragraph.runs) {
      pushText(units, run.text, formattingOfRun(run));
    }
    pushText(units, deckTextFormat.paragraphEnd, paragraphEndFormatting(paragraph.bullet === true));
  }
  return units;
};

const isHighSurrogate = (char: string | null) => {
  const code = char?.charCodeAt(0) ?? 0;
  return code >= 0xd800 && code <= 0xdbff;
};

const isLowSurrogate = (char: string | null) => {
  const code = char?.charCodeAt(0) ?? 0;
  return code >= 0xdc00 && code <= 0xdfff;
};

/** Sets, at `at` in `text`, the formatting of `target` where `current` differs, for `length` units. */
const formatWhereDifferent = (
  text: Y.Text,
  at: number,
  current: Units,
  currentStart: number,
  target: Units,
  targetStart: number,
  length: number,
) => {
  let index = 0;
  while (index < length) {
    const wanted = target.formats[targetStart + index]!;
    if (current.formats[currentStart + index]!.key === wanted.key) {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (
      end < length &&
      target.formats[targetStart + end]!.key === wanted.key &&
      current.formats[currentStart + end]!.key !== wanted.key
    ) {
      end += 1;
    }
    text.format(at + index, end - index, wanted.attributes);
    index = end;
  }
};

/**
 * Makes `text` hold `target`: the characters both share at the start and
 * the end stay (their formatting is set where it differs), and only the
 * middle is deleted and inserted. Never splits a surrogate pair, which
 * Yjs would store as U+FFFD.
 */
const writeUnits = (text: Y.Text, current: Units, target: Units) => {
  const shortest = Math.min(current.chars.length, target.chars.length);
  let start = 0;
  while (start < shortest && current.chars[start] === target.chars[start]) start += 1;
  if (start > 0 && isHighSurrogate(current.chars[start - 1]!)) start -= 1;
  let end = 0;
  while (
    end < shortest - start &&
    current.chars[current.chars.length - 1 - end] === target.chars[target.chars.length - 1 - end]
  ) {
    end += 1;
  }
  if (end > 0 && isLowSurrogate(current.chars[current.chars.length - end]!)) end -= 1;

  formatWhereDifferent(text, 0, current, 0, target, 0, start);
  const deleted = current.chars.length - start - end;
  if (deleted > 0) text.delete(start, deleted);
  let at = start;
  let index = start;
  const insertedEnd = target.chars.length - end;
  while (index < insertedEnd) {
    const formatting = target.formats[index]!;
    let piece = "";
    while (index < insertedEnd && target.formats[index]!.key === formatting.key) {
      piece += target.chars[index]!;
      index += 1;
    }
    text.insert(at, piece, { ...formatting.attributes });
    at += piece.length;
  }
  formatWhereDifferent(
    text,
    insertedEnd,
    current,
    current.chars.length - end,
    target,
    insertedEnd,
    end,
  );
};

/** Makes a text box's `text` hold `paragraphs`, changing only what differs. */
export const writeDeckParagraphs = (
  text: Y.Text,
  paragraphs: ReadonlyArray<StudioSlideTextParagraph>,
): void => writeUnits(text, unitsOfText(text, true), unitsOfParagraphs(paragraphs));

/** Makes a slide's `notes` text hold `notes`, changing only what differs. */
export const writeDeckNotes = (text: Y.Text, notes: string): void => {
  const target: Units = { chars: [], formats: [] };
  pushText(target, notes, plainFormatting);
  writeUnits(text, unitsOfText(text, false), target);
};

const isXmlDisallowed = (code: number, keepLineBreaks: boolean) =>
  isXmlDisallowedCodeUnit(code) || (!keepLineBreaks && (code === 0x0a || code === 0x0d));

/**
 * `text` as a deck holds it: no character Studio refuses (control
 * characters, line breaks unless `keepLineBreaks`, U+FFFE, U+FFFF), and
 * no lone surrogate half.
 */
const storableText = (text: string, keepLineBreaks: boolean): string => {
  let kept = "";
  for (let index = 0; index < text.length; index += 1) {
    if (!isXmlDisallowed(text.charCodeAt(index), keepLineBreaks)) {
      kept += text.charAt(index);
    }
  }
  return toWellFormedText(kept);
};

/**
 * A text box's paragraphs as Studio would store them, read from `text`
 * without writing to it: characters Studio refuses are left out, empty
 * runs dropped and neighbouring runs of one format merged. Reading keeps
 * within Studio's limits (`studioMaxSlideTextLength` characters,
 * `studioMaxSlideTextParagraphs` paragraphs), the same text on every client:
 * characters past the first limit are left out, paragraph ends are not.
 */
export const readDeckParagraphs = (text: Y.Text): Array<StudioSlideTextParagraph> => {
  const paragraphs: Array<StudioSlideTextParagraph> = [];
  let runs: Array<StudioSlideTextRun> = [];
  let budget = studioMaxSlideTextLength;
  const addRun = (raw: string, attributes: Attributes | undefined) => {
    const cut = keepWholeCharacters(storableText(raw, false), budget);
    if (cut.length === 0) return;
    budget -= cut.length;
    const color = colorOf(attributes?.[deckTextFormat.runColor]);
    const run: StudioSlideTextRun = {
      text: cut,
      ...(attributes?.["bold"] === true ? { bold: true } : {}),
      ...(attributes?.["italic"] === true ? { italic: true } : {}),
      ...(attributes?.["underline"] === true ? { underline: true } : {}),
      ...(color !== null ? { color } : {}),
    };
    const last = runs.at(-1);
    if (
      last !== undefined &&
      last.bold === run.bold &&
      last.italic === run.italic &&
      last.underline === run.underline &&
      last.color === run.color
    ) {
      runs[runs.length - 1] = { ...last, text: last.text + run.text };
    } else {
      runs.push(run);
    }
  };
  reading: for (const op of deltaOf(text)) {
    if (typeof op.insert !== "string") continue;
    const pieces = op.insert.split(deckTextFormat.paragraphEnd);
    for (let index = 0; index < pieces.length; index += 1) {
      if (index > 0) {
        paragraphs.push({
          runs,
          ...(op.attributes?.[deckTextFormat.bullet] === true ? { bullet: true } : {}),
        });
        runs = [];
        if (paragraphs.length >= studioMaxSlideTextParagraphs) break reading;
      }
      // Past the character budget only paragraph ends are read, so the
      // last paragraph keeps its bullet and the empty ones after it stay.
      if (budget > 0) addRun(pieces[index]!, op.attributes);
    }
  }
  if (runs.length > 0 && paragraphs.length < studioMaxSlideTextParagraphs) {
    paragraphs.push({ runs });
  }
  return paragraphs;
};

/**
 * A slide's notes read from `text`, characters Studio refuses left out,
 * cut at `maxLength`; `undefined` when empty, as Studio stores no notes.
 */
export const readDeckNotes = (text: Y.Text, maxLength: number): string | undefined => {
  const plain = deltaOf(text)
    .map((op) => (typeof op.insert === "string" ? op.insert : ""))
    .join("");
  const notes = keepWholeCharacters(storableText(plain, true), maxLength);
  return notes.length > 0 ? notes : undefined;
};
