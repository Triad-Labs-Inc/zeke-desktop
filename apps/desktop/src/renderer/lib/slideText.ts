import { Fragment, type Mark, type Node, Schema, Slice } from "@tiptap/pm/model";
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
 * The commands that turn `before` into `after`: one delete of what changed in
 * the middle, an insert for each stretch of new text with one format, then
 * the bullets that differ.
 */
export const slideTextChangeCommands = (
  before: ReadonlyArray<StudioSlideTextParagraph>,
  after: ReadonlyArray<StudioSlideTextParagraph>,
  target: { readonly slideId: string; readonly elementId: string },
): ReadonlyArray<StudioSlidesCommand> => {
  const old = tokensOf(before);
  const next = tokensOf(after);
  let prefix = 0;
  while (
    prefix < old.tokens.length &&
    prefix < next.tokens.length &&
    sameToken(old.tokens[prefix]!, next.tokens[prefix]!)
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < old.tokens.length - prefix &&
    suffix < next.tokens.length - prefix &&
    sameToken(
      old.tokens[old.tokens.length - 1 - suffix]!,
      next.tokens[next.tokens.length - 1 - suffix]!,
    )
  ) {
    suffix += 1;
  }

  const commands: Array<StudioSlidesCommand> = [];
  let paragraphs = before;
  const start = old.positionAt(prefix);
  if (prefix < old.tokens.length - suffix) {
    const range: StudioSlideTextRange = { start, end: old.positionAt(old.tokens.length - suffix) };
    commands.push({ type: "delete_text", ...target, range });
    paragraphs = deleteStudioSlideText(paragraphs, range);
  }

  // Each stretch of one format is one insert; a paragraph break joins the stretch it sits in.
  const inserted = next.tokens.slice(prefix, next.tokens.length - suffix);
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

  // New paragraphs take the bullet of the one they split from; set the rest.
  for (let i = 0; i < after.length; i += 1) {
    const bullet = after[i]!.bullet === true;
    if (i < paragraphs.length && (paragraphs[i]!.bullet === true) !== bullet) {
      commands.push({
        type: "set_bullets",
        ...target,
        fromParagraph: i,
        toParagraph: i,
        bullet,
      });
    }
  }
  return commands;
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

/** Whether a clipboard holds a copy from a slide text box: ProseMirror marks its own copies. */
export const isSlideTextCopy = (data: DataTransfer | null): boolean =>
  data?.getData("text/html").includes("data-pm-slice") === true;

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
