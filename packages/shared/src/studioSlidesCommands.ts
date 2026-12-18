import type { StudioChartSpec } from "./studioCharts.ts";
import { validateStudioSlide, validateStudioSlidesDeck } from "./studioSlides.ts";
import {
  applyStudioSlidesChartCommand,
  type StudioSlidesChartCommand,
  studioSlidesChartLimitRefusal,
} from "./studioSlidesCharts.ts";
import { withWholeGroups } from "./studioSlidesGroups.ts";
import { missingStudioSlideLayoutBoxes, newStudioSlideFromLayout } from "./studioSlidesLayouts.ts";
import {
  elementBox,
  elementsBottomUp,
  minElementSize,
  sameBox,
  studioMaxObjectSize,
  withElementBox,
} from "./studioSlidesGeometry.ts";
import {
  alignStudioSlideTableColumn,
  editStudioSlideTableCell,
  fillStudioSlideTableCells,
  insertStudioSlideTableColumn,
  insertStudioSlideTableRow,
  removeStudioSlideTableColumn,
  removeStudioSlideTableRow,
  type StudioSlideTableCell,
} from "./studioSlidesTables.ts";
import { sameStudioSlideTextFormat } from "./studioSlidesTextLayout.ts";
import { rethemeStudioSlidesDeck } from "./studioSlidesThemes.ts";
import {
  type StudioSlide,
  type StudioSlideChartElement,
  type StudioSlideElement,
  type StudioSlideImageElement,
  type StudioSlideLayoutId,
  studioMaxElementsPerSlide,
  studioMaxSlideNotesLength,
  studioMaxSlides,
  studioMaxSlideTextLength,
  studioMaxSlideTextParagraphs,
  studioSlideHeight,
  type StudioSlidesDeck,
  type StudioSlideShapeElement,
  type StudioSlideTableElement,
  type StudioSlideTextAlign,
  type StudioSlideTextElement,
  type StudioSlideTextParagraph,
  type StudioSlideTextRun,
  type StudioSlideTheme,
  studioSlideWidth,
} from "./studioSlidesTypes.ts";

/**
 * Pure, Effect-free edit commands over a deck. Every editor change is one of
 * these, so the Studio session can save and re-apply them and a collaborative
 * session can map them onto a shared document. Each command validates its
 * input and clamps it to the deck's limits; a command that cannot apply
 * returns a message and leaves the deck unchanged.
 */

/** A place in a text box: paragraph index, then UTF-16 offset in its text. */
export interface StudioSlideTextPosition {
  readonly paragraph: number;
  readonly offset: number;
}

export interface StudioSlideTextRange {
  readonly start: StudioSlideTextPosition;
  readonly end: StudioSlideTextPosition;
}

/** Run formats to set on a range; a `color` of `null` returns to the box's colour. */
export interface StudioSlideTextFormatChange {
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
  readonly color?: string | null;
}

/** Changes to an element's properties; a property set to `undefined` is removed. */
type ElementChanges<E> = { readonly [K in keyof E]?: E[K] | undefined };

/** Properties one kind of element can change; text goes through the text commands. */
interface ElementChangesByKind {
  readonly text: ElementChanges<Omit<StudioSlideTextElement, "id" | "kind" | "paragraphs">>;
  readonly shape: ElementChanges<Omit<StudioSlideShapeElement, "id" | "kind">>;
  readonly image: ElementChanges<Omit<StudioSlideImageElement, "id" | "kind">>;
  readonly table: ElementChanges<Omit<StudioSlideTableElement, "id" | "kind">>;
  readonly chart: ElementChanges<Omit<StudioSlideChartElement, "id" | "kind">>;
}

/** Where objects go in the stack: one step, or all the way. */
export type StudioSlideArrangement = "forward" | "backward" | "front" | "back";

/**
 * The objects in their new drawing order, bottom first. One step forward or
 * backward passes the next object that is not moving; several selected
 * objects keep their order among themselves.
 */
export const arrangeStudioSlideElements = (
  elements: ReadonlyArray<StudioSlideElement>,
  ids: ReadonlySet<string>,
  to: StudioSlideArrangement,
): ReadonlyArray<StudioSlideElement> => {
  const order = [...elementsBottomUp(elements)];
  const moving = (el: StudioSlideElement | undefined) => el !== undefined && ids.has(el.id);
  switch (to) {
    case "front":
      return [...order.filter((el) => !moving(el)), ...order.filter(moving)];
    case "back":
      return [...order.filter(moving), ...order.filter((el) => !moving(el))];
    case "forward":
      for (let i = order.length - 2; i >= 0; i -= 1) {
        if (moving(order[i]) && !moving(order[i + 1])) {
          [order[i], order[i + 1]] = [order[i + 1]!, order[i]!];
        }
      }
      return order;
    case "backward":
      for (let i = 1; i < order.length; i += 1) {
        if (moving(order[i]) && !moving(order[i - 1])) {
          [order[i], order[i - 1]] = [order[i - 1]!, order[i]!];
        }
      }
      return order;
    default: {
      const exhaustive: never = to;
      return exhaustive;
    }
  }
};

/** Where one object sits: its position, size and rotation. */
export interface StudioSlideElementGeometry {
  readonly elementId: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly rotation: number;
}

/** Changes for one element, named by the kind they apply to. */
export type StudioSlideElementUpdate = {
  readonly [K in keyof ElementChangesByKind]: {
    readonly kind: K;
    readonly changes: ElementChangesByKind[K];
  };
}[keyof ElementChangesByKind];

export type StudioSlidesCommand =
  | { readonly type: "add_slide"; readonly index: number; readonly slide: StudioSlide }
  | {
      readonly type: "duplicate_slide";
      readonly slideId: string;
      /** The copy's id; its elements get ids made from it. */
      readonly newSlideId: string;
    }
  | {
      /** Adds a slide made from a layout, in the deck's theme as it is when applied. */
      readonly type: "add_layout_slide";
      readonly index: number;
      /** The new slide's id; its starter boxes get ids made from it. */
      readonly slideId: string;
      readonly layout: StudioSlideLayoutId;
    }
  | {
      /**
       * Gives a slide a layout: adds the layout's starter boxes the slide
       * lacks, and never moves or removes what is on it.
       */
      readonly type: "apply_layout";
      readonly slideId: string;
      readonly layout: StudioSlideLayoutId;
      /** Added boxes get ids made from it; it must not be in use. */
      readonly idPrefix: string;
    }
  | {
      /** Sets a slide's background colour; null returns it to the theme's. */
      readonly type: "set_background";
      readonly slideId: string;
      readonly color: string | null;
    }
  | {
      /** Gives the deck a theme, recolouring what follows the theme on every slide. */
      readonly type: "set_theme";
      readonly theme: StudioSlideTheme;
    }
  | { readonly type: "remove_slide"; readonly slideId: string }
  | { readonly type: "move_slide"; readonly slideId: string; readonly toIndex: number }
  | { readonly type: "set_notes"; readonly slideId: string; readonly notes: string }
  | {
      readonly type: "add_element";
      readonly slideId: string;
      readonly element: StudioSlideElement;
      /** Layer position; the top of the stack when omitted. */
      readonly index?: number;
    }
  | {
      readonly type: "remove_elements";
      readonly slideId: string;
      readonly elementIds: ReadonlyArray<string>;
    }
  | {
      /**
       * Makes the objects one group. A group among them joins whole, so
       * there are never groups inside groups.
       */
      readonly type: "group_elements";
      readonly slideId: string;
      readonly elementIds: ReadonlyArray<string>;
      /** The new group's id; it must not be in use. */
      readonly groupId: string;
    }
  | {
      /** Splits every group the objects belong to. */
      readonly type: "ungroup_elements";
      readonly slideId: string;
      readonly elementIds: ReadonlyArray<string>;
    }
  | {
      /** Moves objects up or down the stack. */
      readonly type: "arrange_elements";
      readonly slideId: string;
      readonly elementIds: ReadonlyArray<string>;
      readonly to: StudioSlideArrangement;
    }
  | {
      /** Moves, resizes or turns several objects at once, as one gesture. */
      readonly type: "set_geometry";
      readonly slideId: string;
      readonly boxes: ReadonlyArray<StudioSlideElementGeometry>;
    }
  | ({
      readonly type: "update_element";
      readonly slideId: string;
      readonly elementId: string;
    } & StudioSlideElementUpdate)
  | {
      readonly type: "insert_text";
      readonly slideId: string;
      readonly elementId: string;
      readonly at: StudioSlideTextPosition;
      /** May hold "\n", which starts a new paragraph. */
      readonly text: string;
      /** Format of the new text; it takes the format before `at` when omitted. */
      readonly format?: Omit<StudioSlideTextRun, "text">;
    }
  | {
      readonly type: "delete_text";
      readonly slideId: string;
      readonly elementId: string;
      readonly range: StudioSlideTextRange;
    }
  | {
      readonly type: "format_text";
      readonly slideId: string;
      readonly elementId: string;
      readonly range: StudioSlideTextRange;
      readonly format: StudioSlideTextFormatChange;
    }
  | {
      readonly type: "set_bullets";
      readonly slideId: string;
      readonly elementId: string;
      /** Every paragraph from `fromParagraph` to `toParagraph`, inclusive. */
      readonly fromParagraph: number;
      readonly toParagraph: number;
      readonly bullet: boolean;
    }
  | {
      /**
       * Replaces UTF-16 units `from` to `to` of one cell's text, as typing does.
       * The range carries only the person's change, which a collaborative
       * session (#419) merges with others' edits to the same cell.
       */
      readonly type: "edit_table_cell";
      readonly slideId: string;
      readonly elementId: string;
      readonly row: number;
      readonly column: number;
      readonly from: number;
      readonly to: number;
      readonly text: string;
    }
  | {
      /** Adds a row of empty cells that becomes row `at`. */
      readonly type: "insert_table_row";
      readonly slideId: string;
      readonly elementId: string;
      readonly at: number;
    }
  | {
      readonly type: "remove_table_row";
      readonly slideId: string;
      readonly elementId: string;
      readonly row: number;
    }
  | {
      /** Adds a column of empty cells that becomes column `at`. */
      readonly type: "insert_table_column";
      readonly slideId: string;
      readonly elementId: string;
      readonly at: number;
    }
  | {
      readonly type: "remove_table_column";
      readonly slideId: string;
      readonly elementId: string;
      readonly column: number;
    }
  | {
      /** Sets each cell's own fill; null takes it away. */
      readonly type: "fill_table_cells";
      readonly slideId: string;
      readonly elementId: string;
      readonly cells: ReadonlyArray<StudioSlideTableCell>;
      readonly fill: string | null;
    }
  | {
      /** Lines up one column's text; left is the default. */
      readonly type: "align_table_column";
      readonly slideId: string;
      readonly elementId: string;
      readonly column: number;
      readonly align: StudioSlideTextAlign;
    }
  | StudioSlidesChartCommand;

/** What a command is judged against besides the deck: charts the document holds outside it. */
export interface StudioSlidesCommandContext {
  readonly otherCharts: ReadonlyArray<StudioChartSpec>;
}

/**
 * The context for a caller whose document holds no charts outside the deck,
 * as tests do. The editor passes its document's own charts instead.
 */
export const studioSlidesDeckOnly: StudioSlidesCommandContext = { otherCharts: [] };

export type StudioSlidesCommandResult =
  | { readonly ok: true; readonly deck: StudioSlidesDeck }
  | {
      readonly ok: false;
      readonly message: string;
      /** Refused for the charts or chart data the deck would hold, not for the command's own target. */
      readonly chartLimit?: true;
    };

const refuse = (message: string): StudioSlidesCommandResult => ({ ok: false, message });

const clamp = (value: number, min: number, max: number): number =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;

const clampIndex = (value: number, length: number): number =>
  Math.trunc(clamp(value, 0, Math.max(0, length)));

/** Keeps position, size, rotation and opacity inside what validation accepts. */
const clampGeometry = <E extends StudioSlideElement>(element: E): E => {
  const minSize = minElementSize(element);
  return {
    ...element,
    x: clamp(element.x, -studioSlideWidth, studioSlideWidth * 2),
    y: clamp(element.y, -studioSlideHeight, studioSlideHeight * 2),
    width: clamp(element.width, minSize, studioMaxObjectSize.width),
    height: clamp(element.height, minSize, studioMaxObjectSize.height),
    ...(element.rotation !== undefined ? { rotation: clamp(element.rotation, -360, 360) } : {}),
    ...(element.opacity !== undefined ? { opacity: clamp(element.opacity, 0, 1) } : {}),
  };
};

const findSlide = (deck: StudioSlidesDeck, slideId: string): StudioSlide | undefined =>
  deck.slides.find((slide) => slide.id === slideId);

/** The element `elementId` on slide `slideId` of the deck, if both are still there. */
export const findStudioSlideElement = (
  deck: StudioSlidesDeck,
  slideId: string,
  elementId: string,
): StudioSlideElement | undefined =>
  findSlide(deck, slideId)?.elements.find((element) => element.id === elementId);

const inlineChartIds = (elements: ReadonlyArray<StudioSlideElement>): Set<string> => {
  const ids = new Set<string>();
  for (const el of elements) {
    if (el.kind === "chart" && el.chart !== undefined) {
      ids.add(el.chart.id);
    }
  }
  return ids;
};

/** Whether any of `chartIds` is already an inline chart id in the deck, where each must be unique. */
const chartIdTaken = (deck: StudioSlidesDeck, chartIds: ReadonlySet<string>): boolean =>
  chartIds.size > 0 &&
  deck.slides.some((slide) => [...inlineChartIds(slide.elements)].some((id) => chartIds.has(id)));

/** Whether a chart element among `slides` shows one of `chartIds` by `chartId` alone. */
const pointsToChart = (
  slides: ReadonlyArray<StudioSlide>,
  chartIds: ReadonlySet<string>,
): boolean =>
  chartIds.size > 0 &&
  slides.some((slide) =>
    slide.elements.some(
      (el) =>
        el.kind === "chart" &&
        el.chart === undefined &&
        el.chartId !== undefined &&
        chartIds.has(el.chartId),
    ),
  );

const sharedChartMessage =
  "Another chart in this deck shows this chart's data. Remove that chart first.";

/** The slide and object ids in a deck; each must be unique. */
const deckIds = (deck: StudioSlidesDeck): Set<string> => {
  const ids = new Set<string>();
  for (const slide of deck.slides) {
    ids.add(slide.id);
    for (const el of slide.elements) {
      ids.add(el.id);
    }
  }
  return ids;
};

/** Replaces one slide after checking it, keeping every other slide by reference. */
const withSlide = (
  deck: StudioSlidesDeck,
  slideId: string,
  update: (slide: StudioSlide) => StudioSlide | string,
): StudioSlidesCommandResult => {
  const index = deck.slides.findIndex((slide) => slide.id === slideId);
  if (index < 0) {
    return refuse("That slide no longer exists.");
  }
  const current = deck.slides[index]!;
  const updated = update(current);
  if (typeof updated === "string") {
    return refuse(updated);
  }
  if (updated === current) {
    return { ok: true, deck };
  }
  // Only chart ids new to this slide can clash with another slide's, and
  // only ones it no longer has can leave another chart pointing at nothing.
  const before = inlineChartIds(current.elements);
  const after = inlineChartIds(updated.elements);
  const added = new Set([...after].filter((id) => !before.has(id)));
  const removed = new Set([...before].filter((id) => !after.has(id)));
  if (chartIdTaken(deck, added)) {
    return refuse("That chart id is already used in this deck.");
  }
  const checked = validateStudioSlide(updated);
  if (!checked.ok) {
    return refuse(checked.message);
  }
  const slides = deck.slides.map((slide, i) => (i === index ? checked.slide : slide));
  if (pointsToChart(slides, removed)) {
    return refuse(sharedChartMessage);
  }
  return { ok: true, deck: { ...deck, slides } };
};

const withTextElement = (
  deck: StudioSlidesDeck,
  slideId: string,
  elementId: string,
  update: (
    paragraphs: ReadonlyArray<StudioSlideTextParagraph>,
  ) => ReadonlyArray<StudioSlideTextParagraph> | string,
): StudioSlidesCommandResult =>
  withSlide(deck, slideId, (slide) => {
    const el = slide.elements.find((candidate) => candidate.id === elementId);
    if (el === undefined) {
      return "That text box no longer exists.";
    }
    if (el.kind !== "text") {
      return "Only a text box holds editable text.";
    }
    const paragraphs = update(el.paragraphs);
    if (typeof paragraphs === "string") {
      return paragraphs;
    }
    if (paragraphs === el.paragraphs) {
      return slide;
    }
    return {
      ...slide,
      elements: slide.elements.map((candidate) =>
        candidate.id === elementId ? { ...el, paragraphs } : candidate,
      ),
    };
  });

const withTableElement = (
  deck: StudioSlidesDeck,
  slideId: string,
  elementId: string,
  update: (table: StudioSlideTableElement) => StudioSlideTableElement | string,
): StudioSlidesCommandResult =>
  withSlide(deck, slideId, (slide) => {
    const el = slide.elements.find((candidate) => candidate.id === elementId);
    if (el === undefined) {
      return "That table no longer exists.";
    }
    if (el.kind !== "table") {
      return "Only a table has cells.";
    }
    const table = update(el);
    if (typeof table === "string") {
      return table;
    }
    if (table === el) {
      return slide;
    }
    return {
      ...slide,
      elements: slide.elements.map((candidate) =>
        candidate.id === elementId ? clampGeometry(table) : candidate,
      ),
    };
  });

const withChartElement = (
  deck: StudioSlidesDeck,
  slideId: string,
  elementId: string,
  update: (chart: StudioChartSpec) => StudioChartSpec | string,
): StudioSlidesCommandResult =>
  withSlide(deck, slideId, (slide) => {
    const el = slide.elements.find((candidate) => candidate.id === elementId);
    if (el === undefined) {
      return "That chart no longer exists.";
    }
    if (el.kind !== "chart") {
      return "Only a chart has chart data.";
    }
    if (el.chart === undefined) {
      return "This chart shows another chart's data. Change that chart instead.";
    }
    const chart = update(el.chart);
    if (typeof chart === "string") {
      return chart;
    }
    if (chart === el.chart) {
      return slide;
    }
    return {
      ...slide,
      elements: slide.elements.map((candidate) =>
        candidate.id === elementId ? { ...el, chart } : candidate,
      ),
    };
  });

// ---- Text editing on paragraphs of runs -------------------------------------

/** A paragraph's length in UTF-16 code units, as text positions count it. */
export const studioSlideParagraphLength = (paragraph: StudioSlideTextParagraph): number =>
  paragraph.runs.reduce((total, run) => total + run.text.length, 0);

const textLength = (paragraphs: ReadonlyArray<StudioSlideTextParagraph>): number =>
  paragraphs.reduce((total, paragraph) => total + studioSlideParagraphLength(paragraph), 0);

/** Drops empty runs and merges neighbours with the same format. */
const normalizeRuns = (
  runs: ReadonlyArray<StudioSlideTextRun>,
): ReadonlyArray<StudioSlideTextRun> => {
  const out: Array<StudioSlideTextRun> = [];
  for (const run of runs) {
    if (run.text.length === 0) {
      continue;
    }
    const last = out.at(-1);
    if (last !== undefined && sameStudioSlideTextFormat(last, run)) {
      out[out.length - 1] = { ...last, text: last.text + run.text };
    } else {
      out.push(run);
    }
  }
  return out;
};

const splitRunsAt = (
  runs: ReadonlyArray<StudioSlideTextRun>,
  offset: number,
): readonly [ReadonlyArray<StudioSlideTextRun>, ReadonlyArray<StudioSlideTextRun>] => {
  const before: Array<StudioSlideTextRun> = [];
  const after: Array<StudioSlideTextRun> = [];
  let position = 0;
  for (const run of runs) {
    const end = position + run.text.length;
    if (end <= offset) {
      before.push(run);
    } else if (position >= offset) {
      after.push(run);
    } else {
      before.push({ ...run, text: run.text.slice(0, offset - position) });
      after.push({ ...run, text: run.text.slice(offset - position) });
    }
    position = end;
  }
  return [before, after];
};

const clampPosition = (
  paragraphs: ReadonlyArray<StudioSlideTextParagraph>,
  position: StudioSlideTextPosition,
): StudioSlideTextPosition => {
  if (paragraphs.length === 0) {
    return { paragraph: 0, offset: 0 };
  }
  const paragraph = clampIndex(position.paragraph, paragraphs.length - 1);
  return {
    paragraph,
    offset: clampIndex(position.offset, studioSlideParagraphLength(paragraphs[paragraph]!)),
  };
};

const orderedRange = (
  paragraphs: ReadonlyArray<StudioSlideTextParagraph>,
  range: StudioSlideTextRange,
): StudioSlideTextRange => {
  const a = clampPosition(paragraphs, range.start);
  const b = clampPosition(paragraphs, range.end);
  const aFirst = a.paragraph < b.paragraph || (a.paragraph === b.paragraph && a.offset <= b.offset);
  return aFirst ? { start: a, end: b } : { start: b, end: a };
};

const formatBefore = (
  paragraph: StudioSlideTextParagraph | undefined,
  offset: number,
): Omit<StudioSlideTextRun, "text"> => {
  if (paragraph === undefined || paragraph.runs.length === 0) {
    return {};
  }
  const [before, after] = splitRunsAt(paragraph.runs, offset);
  const source = before.at(-1) ?? after[0];
  if (source === undefined) {
    return {};
  }
  const { text: _text, ...format } = source;
  return format;
};

const isAllowedCodeUnit = (code: number): boolean =>
  code === 0x09 ||
  code === 0x0a ||
  code === 0x0d ||
  (code >= 0x20 && code !== 0xfffe && code !== 0xffff);

/** Drops the control characters a text box cannot hold, keeping tab and line breaks. */
const stripDisallowed = (text: string): string => {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    if (isAllowedCodeUnit(text.charCodeAt(i))) {
      out += text[i];
    }
  }
  return out.toWellFormed();
};

export const insertStudioSlideText = (
  paragraphs: ReadonlyArray<StudioSlideTextParagraph>,
  at: StudioSlideTextPosition,
  rawText: string,
  format?: Omit<StudioSlideTextRun, "text">,
): ReadonlyArray<StudioSlideTextParagraph> | string => {
  const room = studioMaxSlideTextLength - textLength(paragraphs);
  const lines = stripDisallowed(rawText).replaceAll(/\r\n?/g, "\n").split("\n");
  let remaining = room;
  const fitted = lines.map((line) => {
    const kept = line.slice(0, Math.max(0, remaining));
    remaining -= kept.length;
    return kept;
  });
  if (fitted.every((line) => line.length === 0) && lines.length === 1) {
    return rawText.length === 0 ? paragraphs : "This text box is full.";
  }
  const base = paragraphs.length > 0 ? paragraphs : [{ runs: [] }];
  if (base.length + fitted.length - 1 > studioMaxSlideTextParagraphs) {
    return "This text box has too many paragraphs.";
  }
  const position = clampPosition(base, at);
  const target = base[position.paragraph]!;
  const runFormat = format ?? formatBefore(target, position.offset);
  const [before, after] = splitRunsAt(target.runs, position.offset);
  const bullet = target.bullet === true ? { bullet: true as const } : {};
  const created: Array<StudioSlideTextParagraph> = fitted.map((line, index) => {
    const runs: Array<StudioSlideTextRun> = [];
    if (index === 0) {
      runs.push(...before);
    }
    runs.push({ ...runFormat, text: line });
    if (index === fitted.length - 1) {
      runs.push(...after);
    }
    return { runs: normalizeRuns(runs), ...bullet };
  });
  return [...base.slice(0, position.paragraph), ...created, ...base.slice(position.paragraph + 1)];
};

export const deleteStudioSlideText = (
  paragraphs: ReadonlyArray<StudioSlideTextParagraph>,
  range: StudioSlideTextRange,
): ReadonlyArray<StudioSlideTextParagraph> => {
  if (paragraphs.length === 0) {
    return paragraphs;
  }
  const { start, end } = orderedRange(paragraphs, range);
  if (start.paragraph === end.paragraph && start.offset === end.offset) {
    return paragraphs;
  }
  const first = paragraphs[start.paragraph]!;
  const last = paragraphs[end.paragraph]!;
  const [keptBefore] = splitRunsAt(first.runs, start.offset);
  const [, keptAfter] = splitRunsAt(last.runs, end.offset);
  const joined: StudioSlideTextParagraph = {
    runs: normalizeRuns([...keptBefore, ...keptAfter]),
    ...(first.bullet === true ? { bullet: true } : {}),
  };
  return [...paragraphs.slice(0, start.paragraph), joined, ...paragraphs.slice(end.paragraph + 1)];
};

const applyFormat = (
  run: StudioSlideTextRun,
  change: StudioSlideTextFormatChange,
): StudioSlideTextRun => {
  const { bold, italic, underline, color, ...rest } = run;
  const nextBold = change.bold ?? bold === true;
  const nextItalic = change.italic ?? italic === true;
  const nextUnderline = change.underline ?? underline === true;
  const nextColor = change.color === undefined ? color : (change.color ?? undefined);
  return {
    ...rest,
    ...(nextBold ? { bold: true } : {}),
    ...(nextItalic ? { italic: true } : {}),
    ...(nextUnderline ? { underline: true } : {}),
    ...(nextColor !== undefined ? { color: nextColor } : {}),
  };
};

export const formatStudioSlideText = (
  paragraphs: ReadonlyArray<StudioSlideTextParagraph>,
  range: StudioSlideTextRange,
  change: StudioSlideTextFormatChange,
): ReadonlyArray<StudioSlideTextParagraph> => {
  if (paragraphs.length === 0) {
    return paragraphs;
  }
  const { start, end } = orderedRange(paragraphs, range);
  return paragraphs.map((paragraph, index) => {
    if (index < start.paragraph || index > end.paragraph) {
      return paragraph;
    }
    const from = index === start.paragraph ? start.offset : 0;
    const to = index === end.paragraph ? end.offset : studioSlideParagraphLength(paragraph);
    if (from >= to) {
      return paragraph;
    }
    const [head, rest] = splitRunsAt(paragraph.runs, from);
    const [middle, tail] = splitRunsAt(rest, to - from);
    return {
      ...paragraph,
      runs: normalizeRuns([...head, ...middle.map((run) => applyFormat(run, change)), ...tail]),
    };
  });
};

export const setStudioSlideBullets = (
  paragraphs: ReadonlyArray<StudioSlideTextParagraph>,
  fromParagraph: number,
  toParagraph: number,
  bullet: boolean,
): ReadonlyArray<StudioSlideTextParagraph> => {
  // An empty box shows one empty paragraph, as insertStudioSlideText treats it.
  if (paragraphs.length === 0) {
    return bullet ? [{ runs: [], bullet: true }] : paragraphs;
  }
  const from = clampIndex(Math.min(fromParagraph, toParagraph), paragraphs.length - 1);
  const to = clampIndex(Math.max(fromParagraph, toParagraph), paragraphs.length - 1);
  return paragraphs.map((paragraph, index) => {
    if (index < from || index > to || (paragraph.bullet === true) === bullet) {
      return paragraph;
    }
    return bullet ? { ...paragraph, bullet: true } : { runs: paragraph.runs };
  });
};

/** `element` with `changes` applied, leaving out every property set to `undefined`. */
const withChanges = <E extends StudioSlideElement>(element: E, changes: object): E => {
  const merged: E = { ...element };
  for (const [key, value] of Object.entries(changes)) {
    // `id` and `kind` are not among the changes a command can name.
    if (key === "id" || key === "kind") {
      continue;
    }
    if (value === undefined) {
      Reflect.deleteProperty(merged, key);
    } else {
      Reflect.set(merged, key, value);
    }
  }
  return merged;
};

/** Applies changes of the element's own kind, or null for another kind; `id` and `kind` never change. */
const mergeElementChanges = (
  el: StudioSlideElement,
  update: StudioSlideElementUpdate,
): StudioSlideElement | null => (el.kind === update.kind ? withChanges(el, update.changes) : null);

// ---- Commands ----------------------------------------------------------------

const addSlide = (
  deck: StudioSlidesDeck,
  at: number,
  slide: StudioSlide,
): StudioSlidesCommandResult => {
  if (deck.slides.length >= studioMaxSlides) {
    return refuse(`A deck holds at most ${studioMaxSlides} slides.`);
  }
  const taken = deckIds(deck);
  if (taken.has(slide.id) || slide.elements.some((el) => taken.has(el.id))) {
    return refuse("That slide reuses an id already in the deck.");
  }
  if (chartIdTaken(deck, inlineChartIds(slide.elements))) {
    return refuse("That chart id is already used in this deck.");
  }
  const checked = validateStudioSlide(slide);
  if (!checked.ok) {
    return refuse(checked.message);
  }
  const index = clampIndex(at, deck.slides.length);
  return {
    ok: true,
    deck: {
      ...deck,
      slides: [...deck.slides.slice(0, index), checked.slide, ...deck.slides.slice(index)],
    },
  };
};

/** Copies a slide after itself; every element and inline chart gets an id made from `newSlideId`. */
const duplicateSlide = (
  deck: StudioSlidesDeck,
  slideId: string,
  newSlideId: string,
): StudioSlidesCommandResult => {
  const index = deck.slides.findIndex((slide) => slide.id === slideId);
  if (index < 0) {
    return refuse("That slide no longer exists.");
  }
  const original = deck.slides[index]!;
  const elements = original.elements.map((el, elementIndex): StudioSlideElement => {
    const id = `${newSlideId}-${elementIndex + 1}`;
    if (el.kind !== "chart" || el.chart === undefined) {
      return { ...el, id };
    }
    const chartId = `${id}-chart`;
    return {
      ...el,
      id,
      chart: { ...el.chart, id: chartId },
      ...(el.chartId !== undefined ? { chartId } : {}),
    };
  });
  return addSlide(deck, index + 1, { ...original, id: newSlideId, elements });
};

/** Commands that can add charts or chart data, so they are held to the deck's chart limits. */
const addsChartData: ReadonlySet<StudioSlidesCommand["type"]> = new Set([
  "add_slide",
  "add_layout_slide",
  "apply_layout",
  "duplicate_slide",
  "add_element",
  "update_element",
  "edit_chart_cells",
  "insert_chart_category",
  "insert_chart_series",
]);

export const applyStudioSlidesCommand = (
  deck: StudioSlidesDeck,
  command: StudioSlidesCommand,
  context: StudioSlidesCommandContext,
): StudioSlidesCommandResult => {
  const result = applyCommand(deck, command);
  if (!result.ok || result.deck === deck || !addsChartData.has(command.type)) {
    return result;
  }
  const refusal = studioSlidesChartLimitRefusal(result.deck, deck, context.otherCharts);
  return refusal === null ? result : { ok: false, message: refusal, chartLimit: true };
};

const applyCommand = (
  deck: StudioSlidesDeck,
  command: StudioSlidesCommand,
): StudioSlidesCommandResult => {
  switch (command.type) {
    case "add_slide":
      return addSlide(deck, command.index, command.slide);
    case "duplicate_slide":
      return duplicateSlide(deck, command.slideId, command.newSlideId);
    case "add_layout_slide":
      return addSlide(
        deck,
        command.index,
        newStudioSlideFromLayout(command.layout, command.slideId, deck.theme),
      );
    case "apply_layout":
      return withSlide(deck, command.slideId, (slide) => {
        const missing = missingStudioSlideLayoutBoxes(
          slide,
          command.layout,
          command.idPrefix,
          deck.theme,
        );
        if (missing.length === 0) {
          return slide.layout === command.layout ? slide : { ...slide, layout: command.layout };
        }
        if (slide.elements.length + missing.length > studioMaxElementsPerSlide) {
          return `This slide has no room for that layout's boxes. A slide holds at most ${studioMaxElementsPerSlide} objects.`;
        }
        const taken = deckIds(deck);
        if (missing.some((el) => taken.has(el.id))) {
          return "That object id is already in use.";
        }
        return { ...slide, layout: command.layout, elements: [...slide.elements, ...missing] };
      });
    case "set_background":
      return withSlide(deck, command.slideId, (slide) => {
        const { color: _color, ...rest } = slide.background ?? {};
        const background = command.color === null ? rest : { ...rest, color: command.color };
        if ((slide.background?.color ?? null) === command.color) {
          return slide;
        }
        const { background: _old, ...withoutBackground } = slide;
        return Object.keys(background).length > 0
          ? { ...withoutBackground, background }
          : withoutBackground;
      });
    case "set_theme": {
      const checked = validateStudioSlidesDeck({
        ...deck,
        theme: command.theme,
        slides: [{ id: "theme-check", elements: [] }],
      });
      if (!checked.ok) {
        return refuse("That theme is not valid.");
      }
      return { ok: true, deck: rethemeStudioSlidesDeck(deck, checked.value.theme) };
    }
    case "remove_slide": {
      const removing = findSlide(deck, command.slideId);
      if (removing === undefined) {
        return refuse("That slide no longer exists.");
      }
      if (deck.slides.length <= 1) {
        return refuse("A deck keeps at least one slide.");
      }
      const slides = deck.slides.filter((s) => s.id !== command.slideId);
      if (pointsToChart(slides, inlineChartIds(removing.elements))) {
        return refuse(sharedChartMessage);
      }
      return { ok: true, deck: { ...deck, slides } };
    }
    case "move_slide": {
      const from = deck.slides.findIndex((slide) => slide.id === command.slideId);
      if (from < 0) {
        return refuse("That slide no longer exists.");
      }
      const to = clampIndex(command.toIndex, deck.slides.length - 1);
      if (from === to) {
        return { ok: true, deck };
      }
      const slides = [...deck.slides];
      const [moved] = slides.splice(from, 1);
      slides.splice(to, 0, moved!);
      return { ok: true, deck: { ...deck, slides } };
    }
    case "set_notes":
      return withSlide(deck, command.slideId, (slide) => {
        const notes = stripDisallowed(command.notes).slice(0, studioMaxSlideNotesLength);
        if ((slide.notes ?? "") === notes) {
          return slide;
        }
        const { notes: _old, ...rest } = slide;
        return notes.length > 0 ? { ...rest, notes } : rest;
      });
    case "add_element":
      return withSlide(deck, command.slideId, (slide) => {
        if (slide.elements.length >= studioMaxElementsPerSlide) {
          return `A slide holds at most ${studioMaxElementsPerSlide} objects.`;
        }
        if (deckIds(deck).has(command.element.id)) {
          return "That object id is already in use.";
        }
        const element = clampGeometry(command.element);
        const index = clampIndex(command.index ?? slide.elements.length, slide.elements.length);
        return {
          ...slide,
          elements: [...slide.elements.slice(0, index), element, ...slide.elements.slice(index)],
        };
      });
    case "remove_elements":
      return withSlide(deck, command.slideId, (slide) => {
        const removing = new Set(command.elementIds);
        const elements = slide.elements.filter((el) => !removing.has(el.id));
        return elements.length === slide.elements.length ? slide : { ...slide, elements };
      });
    case "group_elements":
      return withSlide(deck, command.slideId, (slide) => {
        const members = new Set(withWholeGroups(slide.elements, command.elementIds));
        if (members.size < 2) {
          return "Select two or more objects to group them.";
        }
        // A group lives on one slide; the same id on another slide is another group.
        const inUse = slide.elements.some(
          (el) => el.groupId === command.groupId && !members.has(el.id),
        );
        if (inUse) {
          return "That group id is already in use.";
        }
        return {
          ...slide,
          elements: slide.elements.map((el) =>
            members.has(el.id) ? { ...el, groupId: command.groupId } : el,
          ),
        };
      });
    case "ungroup_elements":
      return withSlide(deck, command.slideId, (slide) => {
        const members = new Set(withWholeGroups(slide.elements, command.elementIds));
        let changed = false;
        const elements = slide.elements.map((el) => {
          if (!members.has(el.id) || el.groupId === undefined) {
            return el;
          }
          changed = true;
          const { groupId: _groupId, ...rest } = el;
          return rest;
        });
        return changed ? { ...slide, elements } : slide;
      });
    case "arrange_elements":
      return withSlide(deck, command.slideId, (slide) => {
        const arranged = arrangeStudioSlideElements(
          slide.elements,
          new Set(command.elementIds),
          command.to,
        );
        // The same drawing order is no change, even if layers came from zIndex.
        const before = elementsBottomUp(slide.elements);
        const unchanged = arranged.every((el, i) => el === before[i]);
        if (unchanged) {
          return slide;
        }
        // The list order becomes the stacking order in every renderer.
        return {
          ...slide,
          elements: arranged.map((el) => {
            const { zIndex: _zIndex, ...rest } = el;
            return rest;
          }),
        };
      });
    case "set_geometry":
      return withSlide(deck, command.slideId, (slide) => {
        const byId = new Map(command.boxes.map((box) => [box.elementId, box]));
        // Objects someone else removed are skipped; the rest still move.
        if (!slide.elements.some((el) => byId.has(el.id))) {
          return "That object no longer exists.";
        }
        let changed = false;
        const elements = slide.elements.map((el) => {
          const box = byId.get(el.id);
          if (box === undefined) {
            return el;
          }
          const moved = clampGeometry(withElementBox(el, box));
          if (sameBox(elementBox(moved), elementBox(el))) {
            return el;
          }
          changed = true;
          return moved;
        });
        return changed ? { ...slide, elements } : slide;
      });
    case "update_element":
      return withSlide(deck, command.slideId, (slide) => {
        const el = slide.elements.find((candidate) => candidate.id === command.elementId);
        if (el === undefined) {
          return "That object no longer exists.";
        }
        const merged = mergeElementChanges(el, command);
        if (merged === null) {
          return "That change does not fit this object.";
        }
        return {
          ...slide,
          elements: slide.elements.map((candidate) =>
            candidate.id === command.elementId ? clampGeometry(merged) : candidate,
          ),
        };
      });
    case "insert_text":
      return withTextElement(deck, command.slideId, command.elementId, (paragraphs) =>
        insertStudioSlideText(paragraphs, command.at, command.text, command.format),
      );
    case "delete_text":
      return withTextElement(deck, command.slideId, command.elementId, (paragraphs) =>
        deleteStudioSlideText(paragraphs, command.range),
      );
    case "format_text":
      return withTextElement(deck, command.slideId, command.elementId, (paragraphs) =>
        formatStudioSlideText(paragraphs, command.range, command.format),
      );
    case "set_bullets":
      return withTextElement(deck, command.slideId, command.elementId, (paragraphs) =>
        setStudioSlideBullets(
          paragraphs,
          command.fromParagraph,
          command.toParagraph,
          command.bullet,
        ),
      );
    case "edit_table_cell":
      return withTableElement(deck, command.slideId, command.elementId, (table) =>
        editStudioSlideTableCell(
          table,
          { row: command.row, column: command.column },
          { from: command.from, to: command.to },
          stripDisallowed(command.text).replaceAll(/\r\n?/g, "\n"),
        ),
      );
    case "insert_table_row":
      return withTableElement(deck, command.slideId, command.elementId, (table) =>
        insertStudioSlideTableRow(table, command.at),
      );
    case "remove_table_row":
      return withTableElement(deck, command.slideId, command.elementId, (table) =>
        removeStudioSlideTableRow(table, command.row),
      );
    case "insert_table_column":
      return withTableElement(deck, command.slideId, command.elementId, (table) =>
        insertStudioSlideTableColumn(table, command.at),
      );
    case "remove_table_column":
      return withTableElement(deck, command.slideId, command.elementId, (table) =>
        removeStudioSlideTableColumn(table, command.column),
      );
    case "fill_table_cells":
      return withTableElement(deck, command.slideId, command.elementId, (table) =>
        fillStudioSlideTableCells(table, command.cells, command.fill),
      );
    case "align_table_column":
      return withTableElement(deck, command.slideId, command.elementId, (table) =>
        alignStudioSlideTableColumn(table, command.column, command.align),
      );
    case "edit_chart_cells":
    case "insert_chart_category":
    case "remove_chart_category":
    case "insert_chart_series":
    case "remove_chart_series":
    case "format_chart":
    case "colour_chart":
      return withChartElement(deck, command.slideId, command.elementId, (chart) =>
        applyStudioSlidesChartCommand(chart, command),
      );
    default: {
      const exhaustive: never = command;
      return exhaustive;
    }
  }
};

/** Applies commands in order, stopping at the first one that cannot apply. */
export const applyStudioSlidesCommands = (
  deck: StudioSlidesDeck,
  commands: ReadonlyArray<StudioSlidesCommand>,
  context: StudioSlidesCommandContext,
): StudioSlidesCommandResult => {
  let current = deck;
  for (const command of commands) {
    const result = applyStudioSlidesCommand(current, command, context);
    if (!result.ok) {
      return result;
    }
    current = result.deck;
  }
  return { ok: true, deck: current };
};
