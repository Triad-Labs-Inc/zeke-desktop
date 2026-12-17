import { DOMSerializer, Fragment, type Mark, type Node, Schema, Slice } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { AddMarkStep, AttrStep, RemoveMarkStep, type Step } from "@tiptap/pm/transform";
import { isValidStudioChartHexColor } from "@zeke/shared/studioCharts";
import {
  deleteStudioSlideText,
  insertStudioSlideText,
  studioSlideParagraphLength,
  type StudioSlidesCommand,
  type StudioSlideTextFormatChange,
  type StudioSlideTextPosition,
  type StudioSlideTextRange,
} from "@zeke/shared/studioSlidesCommands";
import type { StudioSlideTextParagraph, StudioSlideTextRun } from "@zeke/shared/studioSlides";

/**
 * A slide text box as a ProseMirror document, and every change to it as the
 * deck's range commands: inserts, deletes, formats and bullets, never a
 * replacement of the whole text, so typing from two people can be merged.
 * The schema holds only what the deck format holds: paragraphs that may be
 * bullets, and bold, italic, underline and colour on runs.
 */

const boldWeight = /^(?:bold(?:er)?|[6-9]00)$/;

export const slideTextSchema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: {
      content: "text*",
      marks: "_",
      attrs: { bullet: { default: false } },
      // Outside paragraphs, list items and headings all become plain
      // paragraphs; only our own copies carry a bullet.
      parseDOM: [
        {
          tag: "p",
          getAttrs: (dom) => ({ bullet: dom.hasAttribute("data-bullet") }),
        },
        { tag: "li" },
        { tag: "div" },
        { tag: "h1" },
        { tag: "h2" },
        { tag: "h3" },
        { tag: "h4" },
        { tag: "h5" },
        { tag: "h6" },
        { tag: "blockquote" },
        { tag: "pre" },
      ],
      toDOM: (node) => ["p", node.attrs["bullet"] === true ? { "data-bullet": "" } : {}, 0],
    },
    text: {},
  },
  marks: {
    bold: {
      parseDOM: [
        { tag: "strong" },
        // Google Docs wraps a whole copy in <b style="font-weight: normal">.
        { tag: "b", getAttrs: (dom) => dom.style.fontWeight !== "normal" && null },
        { style: "font-weight", getAttrs: (value) => boldWeight.test(value) && null },
      ],
      toDOM: () => ["strong", 0],
    },
    italic: {
      parseDOM: [{ tag: "em" }, { tag: "i" }, { style: "font-style=italic" }],
      toDOM: () => ["em", 0],
    },
    underline: {
      parseDOM: [{ tag: "u" }, { style: "text-decoration-line=underline" }],
      toDOM: () => ["u", 0],
    },
    // Only our own copies keep a colour; text from elsewhere takes the box's.
    color: {
      attrs: { color: {} },
      parseDOM: [
        {
          tag: "span[data-color]",
          getAttrs: (dom) => {
            const color = dom.getAttribute("data-color") ?? "";
            // Only colours the deck accepts, so a paste is never refused for one.
            return isValidStudioChartHexColor(color) ? { color } : false;
          },
        },
      ],
      toDOM: (mark) => {
        const color = String(mark.attrs["color"]);
        return ["span", { "data-color": color, style: `color: ${color}` }, 0];
      },
    },
  },
});

const { bold, italic, underline, color } = slideTextSchema.marks;

/** A run's format: everything but its text. */
export type SlideRunFormat = Omit<StudioSlideTextRun, "text">;

const marksOf = (format: SlideRunFormat): ReadonlyArray<Mark> => [
  ...(format.bold === true ? [bold.create()] : []),
  ...(format.italic === true ? [italic.create()] : []),
  ...(format.underline === true ? [underline.create()] : []),
  ...(format.color !== undefined ? [color.create({ color: format.color })] : []),
];

export const formatOfMarks = (marks: ReadonlyArray<Mark>): SlideRunFormat => {
  const colorMark = marks.find((mark) => mark.type === color);
  return {
    ...(marks.some((mark) => mark.type === bold) ? { bold: true } : {}),
    ...(marks.some((mark) => mark.type === italic) ? { italic: true } : {}),
    ...(marks.some((mark) => mark.type === underline) ? { underline: true } : {}),
    ...(colorMark !== undefined ? { color: String(colorMark.attrs["color"]) } : {}),
  };
};

const sameFormat = (a: SlideRunFormat, b: SlideRunFormat): boolean =>
  a.bold === b.bold && a.italic === b.italic && a.underline === b.underline && a.color === b.color;

/** The box's paragraphs as a document; a box with none is one empty paragraph. */
export const slideTextDoc = (paragraphs: ReadonlyArray<StudioSlideTextParagraph>): Node => {
  const shown = paragraphs.length > 0 ? paragraphs : [{ runs: [] }];
  return slideTextSchema.node(
    "doc",
    null,
    shown.map((paragraph) =>
      slideTextSchema.node(
        "paragraph",
        { bullet: paragraph.bullet === true },
        paragraph.runs
          .filter((run) => run.text.length > 0)
          .map(({ text, ...format }) => slideTextSchema.text(text, marksOf(format))),
      ),
    ),
  );
};

/** The document's paragraphs, with neighbouring runs of one format joined. */
export const slideTextParagraphs = (doc: Node): ReadonlyArray<StudioSlideTextParagraph> => {
  const paragraphs: Array<StudioSlideTextParagraph> = [];
  doc.forEach((paragraph) => {
    const runs: Array<StudioSlideTextRun> = [];
    paragraph.forEach((child) => {
      const format = formatOfMarks(child.marks);
      const last = runs.at(-1);
      if (last !== undefined && sameFormat(last, format)) {
        runs[runs.length - 1] = { ...last, text: last.text + (child.text ?? "") };
      } else {
        runs.push({ ...format, text: child.text ?? "" });
      }
    });
    paragraphs.push(paragraph.attrs["bullet"] === true ? { runs, bullet: true } : { runs });
  });
  return paragraphs;
};

/** The text a box shows, as one comparable string; no paragraphs and one empty paragraph read the same. */
const shownTextKey = (paragraphs: ReadonlyArray<StudioSlideTextParagraph>): string => {
  const read = slideTextParagraphs(slideTextDoc(paragraphs));
  const empty = read.length === 1 && read[0]!.runs.length === 0 && read[0]!.bullet !== true;
  return JSON.stringify(empty ? [] : read);
};

/** Whether two lists of paragraphs show the same text. */
export const sameSlideText = (
  a: ReadonlyArray<StudioSlideTextParagraph>,
  b: ReadonlyArray<StudioSlideTextParagraph>,
): boolean => shownTextKey(a) === shownTextKey(b);

/** A document position as a paragraph and an offset in its text. */
export const textPositionAt = (doc: Node, pos: number): StudioSlideTextPosition => {
  const $pos = doc.resolve(pos);
  if ($pos.depth > 0) {
    return { paragraph: $pos.index(0), offset: $pos.parentOffset };
  }
  const index = $pos.index(0);
  if (index >= doc.childCount) {
    const last = doc.childCount - 1;
    return { paragraph: last, offset: doc.child(last).content.size };
  }
  return { paragraph: index, offset: 0 };
};

/** The document position of a paragraph and offset, clamped to the text. */
export const docPositionOf = (doc: Node, position: StudioSlideTextPosition): number => {
  const paragraph = Math.max(0, Math.min(doc.childCount - 1, position.paragraph));
  let pos = 0;
  for (let i = 0; i < paragraph; i += 1) {
    pos += doc.child(i).nodeSize;
  }
  return pos + 1 + Math.max(0, Math.min(doc.child(paragraph).content.size, position.offset));
};

/**
 * The stretches of a paragraph's whitespace the slide does not draw, as
 * [from, to) offsets: spaces before the first word and after the last, at
 * each line wrap, and all but the first of a run between two words.
 */
export const droppedSpaces = (
  text: string,
  lineStarts: ReadonlyArray<number>,
): ReadonlyArray<readonly [number, number]> => {
  const dropped: Array<readonly [number, number]> = [];
  for (const match of text.matchAll(/\s+/g)) {
    const from = match.index;
    const to = from + match[0].length;
    if (from === 0 || to === text.length || lineStarts.includes(to)) {
      dropped.push([from, to]);
    } else if (to - from > 1) {
      dropped.push([from + 1, to]);
    }
  }
  return dropped;
};

// ---- Changes as commands -----------------------------------------------------

/** One character or a paragraph break, for comparing two versions of a box. */
type TextToken =
  | { readonly kind: "char"; readonly ch: string; readonly format: SlideRunFormat }
  | { readonly kind: "break" };

/** The tokens of a box, each with the position it starts at. */
const tokensOf = (paragraphs: ReadonlyArray<StudioSlideTextParagraph>) => {
  const tokens: Array<TextToken> = [];
  const starts: Array<StudioSlideTextPosition> = [];
  paragraphs.forEach((paragraph, index) => {
    if (index > 0) {
      starts.push({
        paragraph: index - 1,
        offset: studioSlideParagraphLength(paragraphs[index - 1]!),
      });
      tokens.push({ kind: "break" });
    }
    let offset = 0;
    for (const { text, ...format } of paragraph.runs) {
      // By code point, so a change never splits a character in two.
      for (const ch of text) {
        starts.push({ paragraph: index, offset });
        tokens.push({ kind: "char", ch, format });
        offset += ch.length;
      }
    }
  });
  const end: StudioSlideTextPosition =
    paragraphs.length === 0
      ? { paragraph: 0, offset: 0 }
      : {
          paragraph: paragraphs.length - 1,
          offset: studioSlideParagraphLength(paragraphs.at(-1)!),
        };
  return { tokens, positionAt: (i: number) => starts[i] ?? end };
};

const sameToken = (a: TextToken, b: TextToken): boolean =>
  a.kind === "break"
    ? b.kind === "break"
    : b.kind === "char" && a.ch === b.ch && sameFormat(a.format, b.format);

/** Where `at` ends up after `text` is inserted there. */
const positionAfter = (at: StudioSlideTextPosition, text: string): StudioSlideTextPosition => {
  const lines = text.split("\n");
  return lines.length === 1
    ? { paragraph: at.paragraph, offset: at.offset + text.length }
    : { paragraph: at.paragraph + lines.length - 1, offset: lines.at(-1)!.length };
};

/**
 * How many tokens two lists share at their start (`prefix`) and, after that,
 * at their end (`suffix`), compared by `same`.
 */
const commonEnds = (
  old: ReadonlyArray<TextToken>,
  next: ReadonlyArray<TextToken>,
  same: (a: TextToken, b: TextToken) => boolean,
): { readonly prefix: number; readonly suffix: number } => {
  let prefix = 0;
  while (prefix < old.length && prefix < next.length && same(old[prefix]!, next[prefix]!)) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < old.length - prefix &&
    suffix < next.length - prefix &&
    same(old[old.length - 1 - suffix]!, next[next.length - 1 - suffix]!)
  ) {
    suffix += 1;
  }
  return { prefix, suffix };
};

/**
 * Where two token lists differ: `old` keeps `prefix` tokens at the start and
 * `suffix` at the end, and what lies between is replaced.
 */
const changedSpan = (old: ReadonlyArray<TextToken>, next: ReadonlyArray<TextToken>) => {
  const { prefix, suffix } = commonEnds(old, next, sameToken);
  return {
    from: prefix,
    to: old.length - suffix,
    inserted: next.slice(prefix, next.length - suffix),
  };
};

/**
 * The commands that replace tokens `from` to `to` of `before` with `inserted`:
 * one delete, then an insert for each stretch of new text with one format.
 * Also the paragraphs they make.
 */
const replaceCommands = (
  before: ReadonlyArray<StudioSlideTextParagraph>,
  from: number,
  to: number,
  inserted: ReadonlyArray<TextToken>,
  target: { readonly slideId: string; readonly elementId: string },
) => {
  const { positionAt } = tokensOf(before);
  const commands: Array<StudioSlidesCommand> = [];
  let paragraphs = before;
  const start = positionAt(from);
  if (from < to) {
    const range: StudioSlideTextRange = { start, end: positionAt(to) };
    commands.push({ type: "delete_text", ...target, range });
    paragraphs = deleteStudioSlideText(paragraphs, range);
  }

  // Each stretch of one format is one insert; a paragraph break joins the stretch it sits in.
  let at = start;
  let index = 0;
  while (index < inserted.length) {
    const firstChar = inserted.slice(index).find((token) => token.kind === "char");
    const format = firstChar?.kind === "char" ? firstChar.format : {};
    let text = "";
    while (index < inserted.length) {
      const token = inserted[index]!;
      if (token.kind === "char" && !sameFormat(token.format, format)) {
        break;
      }
      text += token.kind === "char" ? token.ch : "\n";
      index += 1;
    }
    commands.push({ type: "insert_text", ...target, at, text, format });
    const result = insertStudioSlideText(paragraphs, at, text, format);
    if (typeof result !== "string") {
      paragraphs = result;
    }
    at = positionAfter(at, text);
  }
  return { commands, paragraphs };
};

/**
 * The commands that turn `before` into `after`: one delete of what changed in
 * the middle, an insert for each stretch of new text with one format, then
 * the bullets that differ.
 */
export const slideTextChangeCommands = (
  before: ReadonlyArray<StudioSlideTextParagraph>,
  after: ReadonlyArray<StudioSlideTextParagraph>,
  target: { readonly slideId: string; readonly elementId: string },
): ReadonlyArray<StudioSlidesCommand> => {
  const { from, to, inserted } = changedSpan(tokensOf(before).tokens, tokensOf(after).tokens);
  const { commands, paragraphs } = replaceCommands(before, from, to, inserted, target);
  // New paragraphs take the bullet of the one they split from; set the rest.
  const bullets = after.map((paragraph, index) => ({ index, bullet: paragraph.bullet === true }));
  return [...commands, ...bulletCommands(paragraphs, bullets, target)];
};

/** A `set_bullets` for each paragraph whose bullet is not the one wanted. */
const bulletCommands = (
  paragraphs: ReadonlyArray<StudioSlideTextParagraph>,
  wanted: ReadonlyArray<{ readonly index: number; readonly bullet: boolean }>,
  target: { readonly slideId: string; readonly elementId: string },
): ReadonlyArray<StudioSlidesCommand> =>
  wanted
    .filter(
      ({ index, bullet }) =>
        index < paragraphs.length && (paragraphs[index]!.bullet === true) !== bullet,
    )
    .map(({ index, bullet }) => ({
      type: "set_bullets",
      ...target,
      fromParagraph: index,
      toParagraph: index,
      bullet,
    }));

/** A stretch the deck changed: tokens `from` to `to` of the old text became `nextFrom` to `nextTo` of the new. */
interface TextHunk {
  readonly from: number;
  readonly to: number;
  readonly nextFrom: number;
  readonly nextTo: number;
}

/** Past this many compared pairs, what lies between the common start and end is one stretch. */
const maxComparedPairs = 1_000_000;

/**
 * The stretches where two token lists differ by their characters and
 * paragraph breaks, formats ignored: a format change moves no text. The
 * common start and end are skipped, and the rest compared by their longest
 * common subsequence.
 */
const textHunks = (
  old: ReadonlyArray<TextToken>,
  next: ReadonlyArray<TextToken>,
): ReadonlyArray<TextHunk> => {
  const key = (token: TextToken) => (token.kind === "char" ? token.ch : "\n");
  const { prefix, suffix } = commonEnds(old, next, (a, b) => key(a) === key(b));
  const a = old.slice(prefix, old.length - suffix).map(key);
  const b = next.slice(prefix, next.length - suffix).map(key);
  if (a.length === 0 && b.length === 0) {
    return [];
  }
  if (a.length * b.length > maxComparedPairs) {
    return [{ from: prefix, to: prefix + a.length, nextFrom: prefix, nextTo: prefix + b.length }];
  }

  // common[i][j]: the longest common subsequence of a[i..] and b[j..], row by row.
  const width = b.length + 1;
  const common = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      common[i * width + j] =
        a[i] === b[j]
          ? common[(i + 1) * width + j + 1]! + 1
          : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
    }
  }

  const matches = (i: number, j: number) => i < a.length && j < b.length && a[i] === b[j];
  const hunks: Array<TextHunk> = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (matches(i, j)) {
      i += 1;
      j += 1;
      continue;
    }
    const from = i;
    const nextFrom = j;
    while ((i < a.length || j < b.length) && !matches(i, j)) {
      // Step past the token whose skipping keeps the longer common subsequence.
      const skipOld = i < a.length && common[(i + 1) * width + j]! >= common[i * width + j + 1]!;
      if (j >= b.length || skipOld) {
        i += 1;
      } else {
        j += 1;
      }
    }
    hunks.push({
      from: prefix + from,
      to: prefix + i,
      nextFrom: prefix + nextFrom,
      nextTo: prefix + j,
    });
  }
  return hunks;
};

/**
 * Where token `at` of the old text is in the new. A place where the new text
 * inserted stays before the insert, or goes after it when `side` is "after";
 * a place inside changed text moves after the change.
 */
const mapThroughHunks = (
  hunks: ReadonlyArray<TextHunk>,
  at: number,
  side: "before" | "after" = "before",
): number => {
  let shift = 0;
  for (const hunk of hunks) {
    if (at < hunk.from) {
      return at + shift;
    }
    if (at === hunk.from) {
      return side === "after" ? hunk.nextTo : hunk.nextFrom;
    }
    if (at < hunk.to) {
      return hunk.nextTo;
    }
    shift = hunk.nextTo - hunk.to;
  }
  return at + shift;
};

/** The paragraph token `at` sits in. */
const paragraphOfToken = (tokens: ReadonlyArray<TextToken>, at: number): number =>
  tokens.slice(0, at).filter((token) => token.kind === "break").length;

/** The token each paragraph starts at. */
const paragraphStartTokens = (tokens: ReadonlyArray<TextToken>): ReadonlyArray<number> => [
  0,
  ...tokens.flatMap((token, index) => (token.kind === "break" ? [index + 1] : [])),
];

/**
 * The commands that make in `deck` the change `edited` made to `start`, for
 * a change held while the deck moved on, as an input method's composition
 * is: its text and its bullets. The changed range moves with the deck's text
 * by characters: what the deck changed before or after it shifts it, and a
 * format the deck changed moves nothing. Where the deck changed text the held
 * change deleted or typed inside, the deck's change stays: the typed text goes
 * after it and the overlapping deletion is dropped.
 */
export const rebasedChangeCommands = (
  start: ReadonlyArray<StudioSlideTextParagraph>,
  edited: ReadonlyArray<StudioSlideTextParagraph>,
  deck: ReadonlyArray<StudioSlideTextParagraph>,
  target: { readonly slideId: string; readonly elementId: string },
): ReadonlyArray<StudioSlidesCommand> => {
  if (sameSlideText(start, deck)) {
    return slideTextChangeCommands(start, edited, target);
  }
  const startTokens = tokensOf(start).tokens;
  const editedTokens = tokensOf(edited).tokens;
  const ours = changedSpan(startTokens, editedTokens);
  const hunks = textHunks(startTokens, tokensOf(deck).tokens);
  const overlapping = hunks.filter((hunk) => hunk.from < ours.to && hunk.to > ours.from);

  let from: number;
  let to: number;
  if (overlapping.length > 0) {
    // The deck changed text the held change touches: type after the deck's change, delete nothing.
    from = overlapping.at(-1)!.nextTo;
    to = from;
  } else {
    // Otherwise each end moves with the deck's text before it. A deletion
    // starts after text the deck inserted where it starts, so it keeps that text.
    from = mapThroughHunks(hunks, ours.from, ours.from < ours.to ? "after" : "before");
    to = mapThroughHunks(hunks, ours.to);
  }
  const { commands, paragraphs } = replaceCommands(deck, from, to, ours.inserted, target);

  // The bullets the held change set, on the paragraphs they moved to.
  const own = replaceCommands(start, ours.from, ours.to, ours.inserted, target).paragraphs;
  const rebasedTokens = tokensOf(paragraphs).tokens;
  const editedStarts = paragraphStartTokens(editedTokens);
  const removed = ours.to - ours.from;
  const added = ours.inserted.length;
  /** Where token `editedAt` of the edited text is in the rebased text. */
  const rebasedTokenOf = (editedAt: number): number => {
    // Where our change starts: where the rebased change starts.
    if (editedAt === ours.from) {
      return from;
    }
    // Before our change: it moves with the deck's text.
    if (editedAt < ours.from) {
      return mapThroughHunks(hunks, editedAt);
    }
    // Inside our insert: it keeps its place in the inserted text.
    if (editedAt < ours.from + added) {
      return from + (editedAt - ours.from);
    }
    // After our change: it moves with the deck's text, then by what our change removed and added.
    const deckAt = mapThroughHunks(hunks, editedAt - added + removed);
    return deckAt >= to ? deckAt - (to - from) + added : deckAt;
  };
  const bullets = edited.flatMap((paragraph, index) => {
    const bullet = paragraph.bullet === true;
    if (index >= own.length || (own[index]!.bullet === true) === bullet) {
      return [];
    }
    return [
      { index: paragraphOfToken(rebasedTokens, rebasedTokenOf(editedStarts[index]!)), bullet },
    ];
  });
  return [...commands, ...bulletCommands(paragraphs, bullets, target)];
};

const formatChangeOf = (mark: Mark, on: boolean): StudioSlideTextFormatChange | null => {
  switch (mark.type) {
    case bold:
      return { bold: on };
    case italic:
      return { italic: on };
    case underline:
      return { underline: on };
    case color:
      return { color: on ? String(mark.attrs["color"]) : null };
    default:
      return null;
  }
};

/** The commands for one step, read against the document before it. */
const stepCommands = (
  step: Step,
  doc: Node,
  docAfter: Node,
  target: { readonly slideId: string; readonly elementId: string },
): ReadonlyArray<StudioSlidesCommand> => {
  if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) {
    const format = formatChangeOf(step.mark, step instanceof AddMarkStep);
    if (format === null) {
      return [];
    }
    const range = { start: textPositionAt(doc, step.from), end: textPositionAt(doc, step.to) };
    return [{ type: "format_text", ...target, range, format }];
  }
  if (step instanceof AttrStep && step.attr === "bullet") {
    const paragraph = doc.resolve(step.pos).index(0);
    return [
      {
        type: "set_bullets",
        ...target,
        fromParagraph: paragraph,
        toParagraph: paragraph,
        bullet: step.value === true,
      },
    ];
  }
  return slideTextChangeCommands(slideTextParagraphs(doc), slideTextParagraphs(docAfter), target);
};

export interface SlideTextTransactionCommands {
  readonly commands: ReadonlyArray<StudioSlidesCommand>;
  /** Only text typed or deleted, which joins the undo step of the typing before it. */
  readonly typing: boolean;
}

/** A transaction's changes as the deck's commands, step by step. */
export const slideTextTransactionCommands = (
  tr: Transaction,
  target: { readonly slideId: string; readonly elementId: string },
): SlideTextTransactionCommands => {
  const commands = tr.steps.flatMap((step, i) =>
    stepCommands(step, tr.docs[i]!, tr.docs[i + 1] ?? tr.doc, target),
  );
  return {
    commands,
    typing: commands.every(
      (command) => command.type === "insert_text" || command.type === "delete_text",
    ),
  };
};

// ---- Format of a selection ----------------------------------------------------

/** What the toolbar shows for the text it acts on. */
export interface SlideTextFormatState {
  readonly bold: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
  /** The colour all of it shares; undefined for the box's own; null when it differs. */
  readonly color: string | undefined | null;
  readonly bullets: boolean;
}

/** Whether every run has a format, and the colour they share. */
export const runsFormatState = (
  runs: ReadonlyArray<SlideRunFormat>,
  bullets: boolean,
): SlideTextFormatState => {
  const colors = new Set(runs.map((run) => run.color));
  return {
    bold: runs.length > 0 && runs.every((run) => run.bold === true),
    italic: runs.length > 0 && runs.every((run) => run.italic === true),
    underline: runs.length > 0 && runs.every((run) => run.underline === true),
    color: colors.size > 1 ? null : runs[0]?.color,
    bullets,
  };
};

/** The format of a whole box. */
export const boxFormatState = (
  paragraphs: ReadonlyArray<StudioSlideTextParagraph>,
): SlideTextFormatState =>
  runsFormatState(
    paragraphs.flatMap((paragraph) => paragraph.runs.filter((run) => run.text.length > 0)),
    paragraphs.length > 0 && paragraphs.every((paragraph) => paragraph.bullet === true),
  );

/**
 * The commands that give a box with no paragraphs the one empty paragraph the
 * editor shows; none for a box that has paragraphs. The editor reads its
 * changes against that paragraph, so a bullet set on it needs it in the deck.
 */
export const firstParagraphCommands = (
  paragraphs: ReadonlyArray<StudioSlideTextParagraph>,
  target: { readonly slideId: string; readonly elementId: string },
): ReadonlyArray<StudioSlidesCommand> =>
  paragraphs.length > 0
    ? []
    : [
        // A line break makes two empty paragraphs, and deleting it joins them into one.
        { type: "insert_text", ...target, at: { paragraph: 0, offset: 0 }, text: "\n" },
        {
          type: "delete_text",
          ...target,
          range: { start: { paragraph: 0, offset: 0 }, end: { paragraph: 1, offset: 0 } },
        },
      ];

/** The whole text of a box, as one range. */
export const wholeTextRange = (
  paragraphs: ReadonlyArray<StudioSlideTextParagraph>,
): StudioSlideTextRange => ({
  start: { paragraph: 0, offset: 0 },
  end: {
    paragraph: Math.max(0, paragraphs.length - 1),
    offset: studioSlideParagraphLength(paragraphs.at(-1) ?? { runs: [] }),
  },
});

/** The text of a paste as paragraphs: every line break starts one, blank lines kept. */
export const pastedTextDoc = (text: string): Fragment =>
  Fragment.fromArray(
    text
      .replaceAll(/\r\n?/g, "\n")
      .split("\n")
      .map((line) =>
        slideTextSchema.node(
          "paragraph",
          null,
          line.length > 0 ? [slideTextSchema.text(line)] : [],
        ),
      ),
  );

/** Set on the HTML of each copy from a slide text box, which is what keeps its formatting. */
const slideTextCopyAttribute = "data-zeke-slide-text";

/** Writes a copy or drag from a slide text box as HTML marked as ours. */
class SlideTextClipboardSerializer extends DOMSerializer {
  override serializeFragment(
    fragment: Fragment,
    options?: { document?: Document },
    target?: HTMLElement | DocumentFragment,
  ): HTMLElement | DocumentFragment {
    const dom = super.serializeFragment(fragment, options, target);
    // ProseMirror's clipboard passes no target only for a copy's top level;
    // a node's content is serialized into the node, its target. So these are the paragraphs.
    if (target === undefined) {
      for (const child of dom.children) {
        child.setAttribute(slideTextCopyAttribute, "");
      }
    }
    return dom;
  }
}

export const slideTextClipboardSerializer = new SlideTextClipboardSerializer(
  DOMSerializer.nodesFromSchema(slideTextSchema),
  DOMSerializer.marksFromSchema(slideTextSchema),
);

/** Whether a clipboard or drag holds a copy from a slide text box. */
export const isSlideTextCopy = (data: DataTransfer | null): boolean =>
  data?.getData("text/html").includes(slideTextCopyAttribute) === true;

const plainFragment = (fragment: Fragment): Fragment => {
  const nodes: Array<Node> = [];
  fragment.forEach((node) => {
    nodes.push(node.isText ? node.mark([]) : node.type.create(null, plainFragment(node.content)));
  });
  return Fragment.fromArray(nodes);
};

/** A paste from elsewhere keeps its paragraphs and line breaks; its formatting and bullets go. */
export const withoutFormatting = (slice: Slice): Slice =>
  new Slice(plainFragment(slice.content), slice.openStart, slice.openEnd);

/** A copy as plain text: one line per paragraph, without the blank line ProseMirror puts between. */
export const slideTextPlainCopy = (slice: Slice): string =>
  slice.content.textBetween(0, slice.content.size, "\n");
