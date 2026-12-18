import {
  isValidStudioChartHexColor,
  studioChartDefaultLightPalette,
  type StudioChartKind,
  studioChartMaxCategories,
  studioChartMaxLabelLength,
  studioChartMaxMagnitude,
  studioChartMaxSeries,
  studioChartMaxTitleLength,
  type StudioChartSeries,
  type StudioChartSpec,
} from "./studioChartSpec.ts";
import { studioMaxDocumentCharts } from "./studioDocumentContracts.ts";
import { keepWholeCharacters, oneLineStudioSlideText } from "./studioSlidesPlainText.ts";
import {
  countStudioSlidesChartLoad,
  studioMaxSlidesExportChartDataPoints,
  studioMaxSlidesExportChartInstances,
  studioSlidesChartsById,
} from "./studioSlidesSvg.ts";
import {
  type StudioSlideChartElement,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlideWidth,
} from "./studioSlidesTypes.ts";

/**
 * Pure rules for a chart's data on a slide. The data is a small grid: row 0
 * holds the series names and column 0 the category labels; the corner cell
 * holds nothing. The edit commands, the data grid and paste all go through
 * these, so a chart never takes data its renderers or a save would refuse.
 */

export interface StudioSlideChartGridCell {
  readonly row: number;
  readonly column: number;
}

/** The chart types the editor offers, in the design's order: "Bar" is upright bars. */
export const studioSlideChartPickerKinds = [
  { kind: "column", label: "Bar" },
  { kind: "line", label: "Line" },
  { kind: "pie", label: "Pie" },
  { kind: "area", label: "Area" },
] as const satisfies ReadonlyArray<{ readonly kind: StudioChartKind; readonly label: string }>;

export type StudioSlideChartPickerKind = (typeof studioSlideChartPickerKinds)[number]["kind"];

/** Whether a chart of this kind is round, a pie or a doughnut, showing one series as slices. */
export const isCircularStudioChartKind = (kind: StudioChartKind): boolean =>
  kind === "pie" || kind === "doughnut";

/** The most series a chart of this kind holds: a pie shows one. */
export const studioSlideChartMaxSeries = (kind: StudioChartKind): number =>
  isCircularStudioChartKind(kind) ? 1 : studioChartMaxSeries;

/**
 * Whether the grid can change this chart's data. A scatter chart's points
 * sit at numbers of their own, which the grid does not show.
 */
export const studioSlideChartDataEditable = (chart: StudioChartSpec): boolean =>
  chart.kind !== "scatter";

/** A new chart of sample data in the middle of the slide, selected by its caller. */
export const newStudioSlideChart = (
  id: string,
  kind: StudioSlideChartPickerKind,
): StudioSlideChartElement => {
  const width = 704;
  const height = 400;
  return {
    id,
    kind: "chart",
    x: (studioSlideWidth - width) / 2,
    y: (studioSlideHeight - height) / 2,
    width,
    height,
    chart: {
      id: `${id}-chart`,
      kind,
      categories: ["Q1", "Q2", "Q3", "Q4"],
      series: [{ id: "series-1", name: "Series 1", values: [4, 6, 5, 8] }],
    },
  };
};

/** How many rows and columns the chart's grid has, with its names row and labels column. */
export const studioSlideChartGridSize = (
  chart: StudioChartSpec,
): { readonly rows: number; readonly columns: number } => ({
  rows: chart.categories.length + 1,
  columns: chart.series.length + 1,
});

/** A value as the grid shows it: plain digits, nothing for none. */
export const studioSlideChartValueText = (value: number | null | undefined): string =>
  value === null || value === undefined ? "" : String(value);

/** The text a grid cell shows. */
export const studioSlideChartCellText = (
  chart: StudioChartSpec,
  cell: StudioSlideChartGridCell,
): string => {
  if (cell.row === 0) {
    return cell.column === 0 ? "" : (chart.series[cell.column - 1]?.name ?? "");
  }
  if (cell.column === 0) {
    return chart.categories[cell.row - 1] ?? "";
  }
  return studioSlideChartValueText(chart.series[cell.column - 1]?.values[cell.row - 1]);
};

/** Digits whose commas group thousands, such as 1,234.5. */
const commaGrouped = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d*)?`;
/** Digits whose spaces (plain, no-break or narrow no-break) group thousands, such as 1 234.5. */
const spaceGrouped = String.raw`\d{1,3}(?:[ \u00A0\u202F]\d{3})+(?:\.\d*)?`;
/** Digits with no grouping, such as 1234.5, 12. or .5. */
const plain = String.raw`\d+\.?\d*|\.\d+`;

/**
 * A number as spreadsheets copy one: a sign, a currency sign, digits, an
 * exponent and a percent sign.
 */
const numberPattern = new RegExp(
  String.raw`^([+-]?)\s*[$€£¥]?\s*([+-]?)(${commaGrouped}|${spaceGrouped}|${plain})(e[+-]?\d+)?\s*%?$`,
  "i",
);

/**
 * A typed or pasted value: null for an empty cell, undefined for text that is
 * not a number. Commas and spaces count only where they group thousands, so
 * "1,5" and "1 234,5" are not numbers; an accounting value in parentheses,
 * such as "(1,234)", is negative. A currency sign and a percent sign are left
 * out.
 */
export const parseStudioSlideChartValue = (text: string): number | null | undefined => {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const bracketed = /^\((.*)\)$/.exec(trimmed);
  const inner = bracketed === null ? trimmed : bracketed[1]!.trim();
  const match = numberPattern.exec(inner);
  if (match === null) {
    return undefined;
  }
  const [, before = "", after = "", digits = "", exponent = ""] = match;
  // One sign at most, and none inside parentheses, which already say negative.
  if ((before !== "" && after !== "") || (bracketed !== null && before + after !== "")) {
    return undefined;
  }
  const magnitude = Number(`${digits.replace(/[, \u00A0\u202F]/g, "")}${exponent}`);
  const negative = bracketed !== null || before === "-" || after === "-";
  const value = negative ? -magnitude : magnitude;
  return Number.isFinite(value) && Math.abs(value) <= studioChartMaxMagnitude ? value : undefined;
};

/**
 * How many value cells of a block written from `at` hold text that is not a
 * number, which writing leaves empty.
 */
export const countStudioSlideChartNonNumbers = (
  at: StudioSlideChartGridCell,
  cells: ReadonlyArray<ReadonlyArray<string>>,
): number => {
  let count = 0;
  for (const [r, row] of cells.entries()) {
    for (const [c, text] of row.entries()) {
      if (at.row + r > 0 && at.column + c > 0 && parseStudioSlideChartValue(text) === undefined) {
        count += 1;
      }
    }
  }
  return count;
};

/** Text for a chart: one line, without the characters a chart cannot hold, cut to `max`. */
const cleanText = (text: string, max: number): string =>
  keepWholeCharacters(oneLineStudioSlideText(text), max);

const cleanLabel = (text: string): string => cleanText(text, studioChartMaxLabelLength);

/** A series id the chart does not use yet, the same every time for the same chart. */
const newSeriesId = (series: ReadonlyArray<StudioChartSeries>): string => {
  const taken = new Set(series.map((s) => s.id));
  let n = series.length + 1;
  while (taken.has(`series-${n}`)) {
    n += 1;
  }
  return `series-${n}`;
};

const newSeries = (
  series: ReadonlyArray<StudioChartSeries>,
  points: number,
): StudioChartSeries => ({
  id: newSeriesId(series),
  name: `Series ${series.length + 1}`,
  values: Array.from({ length: points }, () => null),
});

const tooManyRows = `A chart holds at most ${studioChartMaxCategories} rows.`;
const tooManySeries = (kind: StudioChartKind) =>
  isCircularStudioChartKind(kind)
    ? "A pie chart shows one series."
    : `A chart holds at most ${studioChartMaxSeries} series.`;
const notEditable = "This chart's data can't be edited here.";
const negativeInPie = "A pie chart's values can't be negative.";

/**
 * Writes a block of cells from `at`, as typing one cell or pasting many does,
 * adding rows and series the block reaches past. A value that is not a
 * number is left empty; an empty series name keeps the name it had. With
 * `fit` the chart keeps only the rows and series the block reaches, as pasting
 * a whole table in place of the chart's data does.
 */
export const writeStudioSlideChartCells = (
  chart: StudioChartSpec,
  at: StudioSlideChartGridCell,
  cells: ReadonlyArray<ReadonlyArray<string>>,
  fit = false,
): StudioChartSpec | string => {
  if (!studioSlideChartDataEditable(chart)) {
    return notEditable;
  }
  const top = Math.trunc(at.row);
  const left = Math.trunc(at.column);
  if (!Number.isFinite(top) || !Number.isFinite(left) || top < 0 || left < 0) {
    return "That cell no longer exists.";
  }
  const width = Math.max(0, ...cells.map((row) => row.length));
  if (cells.length === 0 || width === 0) {
    return chart;
  }
  const reachedRows = Math.max(1, top + cells.length - 1);
  const reachedSeries = Math.max(1, left + width - 1);
  const categoryCount = fit ? reachedRows : Math.max(chart.categories.length, reachedRows);
  const seriesCount = fit ? reachedSeries : Math.max(chart.series.length, reachedSeries);
  if (categoryCount > studioChartMaxCategories) {
    return tooManyRows;
  }
  if (seriesCount > studioSlideChartMaxSeries(chart.kind)) {
    return tooManySeries(chart.kind);
  }
  const categories = chart.categories.slice(0, categoryCount);
  while (categories.length < categoryCount) {
    categories.push("");
  }
  const series: Array<StudioChartSeries> = chart.series.slice(0, seriesCount).map((s) => ({
    ...s,
    values: Array.from({ length: categoryCount }, (_, i) => s.values[i] ?? null),
  }));
  while (series.length < seriesCount) {
    series.push(newSeries(series, categoryCount));
  }
  for (const [r, row] of cells.entries()) {
    for (const [c, text] of row.entries()) {
      const gridRow = top + r;
      const gridColumn = left + c;
      if (gridRow === 0 && gridColumn === 0) {
        continue;
      }
      if (gridRow === 0) {
        const name = cleanLabel(text);
        if (name.trim().length > 0) {
          series[gridColumn - 1] = { ...series[gridColumn - 1]!, name };
        }
      } else if (gridColumn === 0) {
        categories[gridRow - 1] = cleanLabel(text);
      } else {
        const value = parseStudioSlideChartValue(text) ?? null;
        if (isCircularStudioChartKind(chart.kind) && value !== null && value < 0) {
          return negativeInPie;
        }
        const target = series[gridColumn - 1]!;
        const values = [...target.values];
        values[gridRow - 1] = value;
        series[gridColumn - 1] = { ...target, values };
      }
    }
  }
  return { ...chart, categories, series };
};

/**
 * A pie's palette with one colour for each slice, each the colour that slice
 * draws now, followed by any later palette colours no slice draws.
 */
const sliceColours = (chart: StudioChartSpec, fallback: ReadonlyArray<string>): Array<string> => {
  const palette = studioSlideChartPalette(chart, fallback);
  const length = Math.max(palette.length, chart.categories.length);
  return Array.from({ length }, (_, i) => palette[i % palette.length]!);
};

/**
 * `chart` drawing its slices from `colours`, or with no palette when every
 * slice then draws its default colour. A palette shorter than the slices
 * repeats over the later ones, so each slice is checked, not each colour.
 */
const withSlicePalette = (
  chart: StudioChartSpec,
  colours: ReadonlyArray<string>,
  fallback: ReadonlyArray<string>,
): StudioChartSpec => {
  const sliceCount = Math.max(chart.categories.length, colours.length);
  const allDefault = Array.from({ length: sliceCount }, (_, i) =>
    studioSlideChartSliceDrawsDefault(colours, i, fallback),
  ).every(Boolean);
  if (allDefault) {
    const { palette: _old, ...rest } = chart;
    return rest;
  }
  return { ...chart, palette: colours };
};

/**
 * Keeps each slice's drawn colour when row `index` of a pie with its own
 * palette is inserted or removed, so a colour stays with its slice; an
 * inserted slice draws its default colour. `before` is the chart before the
 * edit and `after` already holds the new rows. A pie that has more than
 * studioChartMaxSeries slices after the edit repeats its palette by position,
 * so its palette is left as is: inserting a row into a 16-slice pie shifts
 * the colours of the slices after it.
 */
const keepSliceColours = (
  before: StudioChartSpec,
  after: StudioChartSpec,
  index: number,
  edit: "insert" | "remove",
  fallback: ReadonlyArray<string>,
): StudioChartSpec => {
  if (
    !isCircularStudioChartKind(after.kind) ||
    before.palette === undefined ||
    before.palette.length === 0 ||
    after.categories.length > studioChartMaxSeries
  ) {
    return after;
  }
  // A pie draws one series, so colours past its last slice draw nothing and
  // would keep a reset from dropping the palette: they are not carried over.
  const colours = sliceColours(before, fallback).slice(0, before.categories.length);
  if (edit === "insert") {
    colours.splice(index, 0, fallback[index % fallback.length]!);
  } else {
    colours.splice(index, 1);
  }
  return withSlicePalette(after, colours, fallback);
};

/** A row of empty values that becomes category `at`. */
export const insertStudioSlideChartCategory = (
  chart: StudioChartSpec,
  at: number,
  fallback: ReadonlyArray<string>,
): StudioChartSpec | string => {
  if (!studioSlideChartDataEditable(chart)) {
    return notEditable;
  }
  if (chart.categories.length >= studioChartMaxCategories) {
    return tooManyRows;
  }
  const index = Number.isFinite(at)
    ? Math.min(chart.categories.length, Math.max(0, Math.trunc(at)))
    : chart.categories.length;
  const next = {
    ...chart,
    categories: [...chart.categories.slice(0, index), "", ...chart.categories.slice(index)],
    series: chart.series.map((s) => ({
      ...s,
      values: [...s.values.slice(0, index), null, ...s.values.slice(index)],
    })),
  };
  return keepSliceColours(chart, next, index, "insert", fallback);
};

export const removeStudioSlideChartCategory = (
  chart: StudioChartSpec,
  index: number,
  fallback: ReadonlyArray<string>,
): StudioChartSpec | string => {
  if (!studioSlideChartDataEditable(chart)) {
    return notEditable;
  }
  if (!Number.isInteger(index) || index < 0 || index >= chart.categories.length) {
    return "That row no longer exists.";
  }
  if (chart.categories.length <= 1) {
    return "A chart keeps at least one row.";
  }
  const next = {
    ...chart,
    categories: chart.categories.filter((_, i) => i !== index),
    series: chart.series.map((s) => ({ ...s, values: s.values.filter((_, i) => i !== index) })),
  };
  return keepSliceColours(chart, next, index, "remove", fallback);
};

/** A series of empty values that becomes series `at`. */
export const insertStudioSlideChartSeries = (
  chart: StudioChartSpec,
  at: number,
): StudioChartSpec | string => {
  if (!studioSlideChartDataEditable(chart)) {
    return notEditable;
  }
  if (chart.series.length >= studioSlideChartMaxSeries(chart.kind)) {
    return tooManySeries(chart.kind);
  }
  const index = Number.isFinite(at)
    ? Math.min(chart.series.length, Math.max(0, Math.trunc(at)))
    : chart.series.length;
  const added = newSeries(chart.series, chart.categories.length);
  return {
    ...chart,
    series: [...chart.series.slice(0, index), added, ...chart.series.slice(index)],
  };
};

export const removeStudioSlideChartSeries = (
  chart: StudioChartSpec,
  index: number,
): StudioChartSpec | string => {
  if (!studioSlideChartDataEditable(chart)) {
    return notEditable;
  }
  if (!Number.isInteger(index) || index < 0 || index >= chart.series.length) {
    return "That series no longer exists.";
  }
  if (chart.series.length <= 1) {
    return "A chart keeps at least one series.";
  }
  return { ...chart, series: chart.series.filter((_, i) => i !== index) };
};

/** The chart's own settings the Format panel changes; a title of null removes it. */
export interface StudioSlideChartFormat {
  readonly kind?: StudioSlideChartPickerKind;
  readonly title?: string | null;
  readonly showDataLabels?: boolean;
  readonly legend?: boolean;
}

/** Whether the chart shows a legend when it does not say: for several series or slices. */
export const studioSlideChartShowsLegend = (chart: StudioChartSpec): boolean =>
  (chart.legendPosition ??
    (chart.series.length > 1 || isCircularStudioChartKind(chart.kind) ? "bottom" : "none")) !==
  "none";

export const formatStudioSlideChart = (
  chart: StudioChartSpec,
  changes: StudioSlideChartFormat,
): StudioChartSpec | string => {
  let next: StudioChartSpec = chart;
  if (changes.kind !== undefined && changes.kind !== chart.kind) {
    if (!studioSlideChartDataEditable(chart)) {
      return "A scatter chart's type can't be changed here.";
    }
    if (isCircularStudioChartKind(changes.kind) && chart.series.length > 1) {
      return "A pie chart shows one series. Delete the others first.";
    }
    if (
      isCircularStudioChartKind(changes.kind) &&
      chart.series.some((s) => s.values.some((v) => v !== null && v < 0))
    ) {
      return negativeInPie;
    }
    next = { ...next, kind: changes.kind };
  }
  if (changes.title !== undefined) {
    const { title: _old, ...rest } = next;
    const title = changes.title === null ? "" : cleanText(changes.title, studioChartMaxTitleLength);
    next = title.trim().length > 0 ? { ...rest, title } : rest;
  }
  if (changes.showDataLabels !== undefined) {
    const { showDataLabels: _old, ...rest } = next;
    next = changes.showDataLabels ? { ...rest, showDataLabels: true } : rest;
  }
  if (changes.legend !== undefined && changes.legend !== studioSlideChartShowsLegend(next)) {
    next = { ...next, legendPosition: changes.legend ? "bottom" : "none" };
  }
  return next;
};

/** A part of a chart with a colour: a series, or one slice of a pie. */
export type StudioSlideChartPart =
  | { readonly kind: "series"; readonly seriesId: string }
  | { readonly kind: "slice"; readonly index: number };

/** The palette a chart's colours come from when it names none: Zeke's chart colours. */
export const studioSlideChartPalette = (chart: StudioChartSpec, fallback: ReadonlyArray<string>) =>
  chart.palette !== undefined && chart.palette.length > 0 ? chart.palette : fallback;

/** Whether slice `index` of a pie coloured from `palette` draws the colour `fallback` gives it. */
export const studioSlideChartSliceDrawsDefault = (
  palette: ReadonlyArray<string>,
  index: number,
  fallback: ReadonlyArray<string>,
): boolean =>
  palette[index % palette.length]!.toLowerCase() ===
  fallback[index % fallback.length]!.toLowerCase();

/**
 * The colour slots a pie's Format panel offers. A pie with no more slices
 * than a palette may hold offers one per slice; a larger pie offers one per
 * palette colour, and each slot colours every slice that repeats it.
 */
export const studioSlideChartSliceSlots = (
  chart: StudioChartSpec,
  fallback: ReadonlyArray<string>,
): number =>
  chart.categories.length <= studioChartMaxSeries
    ? chart.categories.length
    : studioSlideChartPalette(chart, fallback).length;

/**
 * Gives a series or a slice the colour `color`, or for null its default
 * colour from `fallback`, the palette a chart draws when it names none.
 * Slice i draws palette entry i modulo the palette's length. On a pie with
 * at most studioChartMaxSeries slices only the slice changes; on a larger
 * pie its palette entry changes, so every slice that repeats it changes too.
 * A chart that is not a pie has no slices, so a slice colour on it is refused.
 */
export const colourStudioSlideChart = (
  chart: StudioChartSpec,
  part: StudioSlideChartPart,
  color: string | null,
  fallback: ReadonlyArray<string>,
): StudioChartSpec | string => {
  if (color !== null && !isValidStudioChartHexColor(color)) {
    return "A chart colour must be a colour such as #C2603F.";
  }
  if (part.kind === "series") {
    const index = chart.series.findIndex((s) => s.id === part.seriesId);
    if (index < 0) {
      return "That series no longer exists.";
    }
    const { color: _old, ...rest } = chart.series[index]!;
    const series = chart.series.map((s, i) =>
      i === index ? (color === null ? rest : { ...rest, color }) : s,
    );
    return { ...chart, series };
  }
  if (!isCircularStudioChartKind(chart.kind)) {
    return "Only a pie chart's slices have colours of their own.";
  }
  if (!Number.isInteger(part.index) || part.index < 0 || part.index >= chart.categories.length) {
    return "That slice no longer exists.";
  }
  let colours: Array<string>;
  let entry: number;
  if (chart.categories.length <= studioChartMaxSeries) {
    colours = sliceColours(chart, fallback);
    entry = part.index;
  } else {
    colours = [...studioSlideChartPalette(chart, fallback)];
    entry = part.index % colours.length;
  }
  colours[entry] = color ?? fallback[entry % fallback.length]!;
  return withSlicePalette(chart, colours, fallback);
};

/** Whether two charts hold the same data, so an edit made by position still lands where it was made. */
export const sameStudioSlideChartData = (
  a: StudioChartSpec | undefined,
  b: StudioChartSpec | undefined,
): boolean =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.categories.length === b.categories.length &&
    a.categories.every((label, i) => label === b.categories[i]) &&
    a.series.length === b.series.length &&
    a.series.every((s, i) => {
      const other = b.series[i]!;
      return (
        s.id === other.id &&
        s.name === other.name &&
        s.values.length === other.values.length &&
        s.values.every((v, j) => v === other.values[j])
      );
    }));

// ---- Limits across the deck --------------------------------------------------

/** The charts a deck holds inline, each placed on a slide with its own data. */
export const studioSlidesInlineCharts = (deck: StudioSlidesDeck): ReadonlyArray<StudioChartSpec> =>
  deck.slides.flatMap((slide) =>
    slide.elements.flatMap((el) =>
      el.kind === "chart" && el.chart !== undefined ? [el.chart] : [],
    ),
  );

/** `inline` charts, then those of `charts` with an id none of `inline` has. */
const drawnCharts = (
  inline: ReadonlyArray<StudioChartSpec>,
  charts: ReadonlyArray<StudioChartSpec>,
): ReadonlyArray<StudioChartSpec> => [...studioSlidesChartsById([...inline, ...charts]).values()];

/**
 * The charts a deck's chart objects draw from: the deck's own as they are
 * now, then those of `charts` the deck holds no chart of the same id for, so
 * a chart object that shows another's data follows its edits.
 */
export const studioSlidesDrawnCharts = (
  deck: StudioSlidesDeck,
  charts: ReadonlyArray<StudioChartSpec>,
): ReadonlyArray<StudioChartSpec> => drawnCharts(studioSlidesInlineCharts(deck), charts);

/**
 * What a deck's charts add up to: the charts the document holds, the deck's
 * own and `otherCharts` outside it, and the chart objects and data points
 * export counts.
 */
const chartTotals = (deck: StudioSlidesDeck, otherCharts: ReadonlyArray<StudioChartSpec>) => {
  const inline = studioSlidesInlineCharts(deck);
  const load = countStudioSlidesChartLoad(deck, drawnCharts(inline, otherCharts));
  return { charts: inline.length + otherCharts.length, ...load };
};

/**
 * Why `after` holds more charts or chart data than a document saves and
 * exports, or null. A deck already past a limit may still change in ways
 * that do not add to it.
 */
export const studioSlidesChartLimitRefusal = (
  after: StudioSlidesDeck,
  before: StudioSlidesDeck,
  otherCharts: ReadonlyArray<StudioChartSpec>,
): string | null => {
  const next = chartTotals(after, otherCharts);
  const now = chartTotals(before, otherCharts);
  if (next.charts > studioMaxDocumentCharts && next.charts > now.charts) {
    return `A deck holds at most ${studioMaxDocumentCharts} charts.`;
  }
  if (next.placements > studioMaxSlidesExportChartInstances && next.placements > now.placements) {
    return `A deck shows at most ${studioMaxSlidesExportChartInstances} charts.`;
  }
  if (next.points > studioMaxSlidesExportChartDataPoints && next.points > now.points) {
    return "This deck's charts hold as much data as they can. Remove some to add more.";
  }
  return null;
};

// ---- Edit commands -----------------------------------------------------------

/** The slide commands that change an inline chart, each naming the chart object it changes. */
export type StudioSlidesChartCommand =
  | {
      /**
       * Writes a block of a chart's data grid from `row`, `column`, as typing
       * a value or pasting cells does. Row 0 holds the series names and
       * column 0 the category labels; the block adds the rows and series it
       * reaches past.
       */
      readonly type: "edit_chart_cells";
      readonly slideId: string;
      readonly elementId: string;
      readonly row: number;
      readonly column: number;
      readonly cells: ReadonlyArray<ReadonlyArray<string>>;
      /** The chart keeps only the rows and series the block reaches. */
      readonly fit?: true;
    }
  | {
      /** Adds a row of empty values that becomes category `at`. */
      readonly type: "insert_chart_category";
      readonly slideId: string;
      readonly elementId: string;
      readonly at: number;
    }
  | {
      readonly type: "remove_chart_category";
      readonly slideId: string;
      readonly elementId: string;
      readonly index: number;
    }
  | {
      /** Adds a series of empty values that becomes series `at`. */
      readonly type: "insert_chart_series";
      readonly slideId: string;
      readonly elementId: string;
      readonly at: number;
    }
  | {
      readonly type: "remove_chart_series";
      readonly slideId: string;
      readonly elementId: string;
      readonly index: number;
    }
  | {
      /** Sets the chart's type, title, value labels or legend. */
      readonly type: "format_chart";
      readonly slideId: string;
      readonly elementId: string;
      readonly changes: StudioSlideChartFormat;
    }
  | {
      /** Gives a series or a slice its own colour; null returns it to the default colour. */
      readonly type: "colour_chart";
      readonly slideId: string;
      readonly elementId: string;
      readonly part: StudioSlideChartPart;
      readonly color: string | null;
    };

// A Record, so a chart command type missing here fails to compile.
const chartCommandTypes: Record<StudioSlidesChartCommand["type"], true> = {
  edit_chart_cells: true,
  insert_chart_category: true,
  remove_chart_category: true,
  insert_chart_series: true,
  remove_chart_series: true,
  format_chart: true,
  colour_chart: true,
};

/** Whether a slide command changes an inline chart. */
export const isStudioSlidesChartCommand = (command: {
  readonly type: string;
}): command is StudioSlidesChartCommand => Object.hasOwn(chartCommandTypes, command.type);

/** The chart a chart command makes of `chart`, or why it is refused. */
export const applyStudioSlidesChartCommand = (
  chart: StudioChartSpec,
  command: StudioSlidesChartCommand,
): StudioChartSpec | string => {
  switch (command.type) {
    case "edit_chart_cells":
      return writeStudioSlideChartCells(
        chart,
        { row: command.row, column: command.column },
        command.cells,
        command.fit === true,
      );
    case "insert_chart_category":
      return insertStudioSlideChartCategory(chart, command.at, studioChartDefaultLightPalette);
    case "remove_chart_category":
      return removeStudioSlideChartCategory(chart, command.index, studioChartDefaultLightPalette);
    case "insert_chart_series":
      return insertStudioSlideChartSeries(chart, command.at);
    case "remove_chart_series":
      return removeStudioSlideChartSeries(chart, command.index);
    case "format_chart":
      return formatStudioSlideChart(chart, command.changes);
    case "colour_chart":
      return colourStudioSlideChart(
        chart,
        command.part,
        command.color,
        studioChartDefaultLightPalette,
      );
    default: {
      const exhaustive: never = command;
      return exhaustive;
    }
  }
};
