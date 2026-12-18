import {
  isValidStudioChartHexColor,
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
import {
  studioMaxSlidesExportChartDataPoints,
  studioMaxSlidesExportChartInstances,
} from "./studioSlidesSvg.ts";
import { keepWholeCharacters } from "./studioSlidesTables.ts";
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

const circular = (kind: StudioChartKind): boolean => kind === "pie" || kind === "doughnut";

/** The most series a chart of this kind holds: a pie shows one. */
export const studioSlideChartMaxSeries = (kind: StudioChartKind): number =>
  circular(kind) ? 1 : studioChartMaxSeries;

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

/**
 * A typed or pasted value: null for an empty cell, undefined for text that is
 * not a number. Thousands separators, a currency sign and a percent sign, as
 * spreadsheets copy them, are left out.
 */
export const parseStudioSlideChartValue = (text: string): number | null | undefined => {
  const plain = text
    .trim()
    .replaceAll(/[\s,]/g, "")
    .replace(/^([+-]?)[$€£¥]/, "$1")
    .replace(/%$/, "");
  if (plain.length === 0) {
    return text.trim().length === 0 ? null : undefined;
  }
  if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(plain)) {
    return undefined;
  }
  const value = Number(plain);
  return Number.isFinite(value) && Math.abs(value) <= studioChartMaxMagnitude ? value : undefined;
};

/** Text for a chart: one line, without the characters a chart cannot hold, cut to `max`. */
const cleanText = (text: string, max: number): string => {
  let out = "";
  for (const char of text.replaceAll(/[\t\r\n]+/g, " ")) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0xfffe && code !== 0xffff) {
      out += char;
    }
  }
  return keepWholeCharacters(out.toWellFormed(), max);
};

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
  circular(kind)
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
        if (circular(chart.kind) && value !== null && value < 0) {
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

/** A row of empty values that becomes category `at`. */
export const insertStudioSlideChartCategory = (
  chart: StudioChartSpec,
  at: number,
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
  return {
    ...chart,
    categories: [...chart.categories.slice(0, index), "", ...chart.categories.slice(index)],
    series: chart.series.map((s) => ({
      ...s,
      values: [...s.values.slice(0, index), null, ...s.values.slice(index)],
    })),
  };
};

export const removeStudioSlideChartCategory = (
  chart: StudioChartSpec,
  index: number,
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
  return {
    ...chart,
    categories: chart.categories.filter((_, i) => i !== index),
    series: chart.series.map((s) => ({ ...s, values: s.values.filter((_, i) => i !== index) })),
  };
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
    (chart.series.length > 1 || circular(chart.kind) ? "bottom" : "none")) !== "none";

export const formatStudioSlideChart = (
  chart: StudioChartSpec,
  changes: StudioSlideChartFormat,
): StudioChartSpec | string => {
  let next: StudioChartSpec = chart;
  if (changes.kind !== undefined && changes.kind !== chart.kind) {
    if (!studioSlideChartDataEditable(chart)) {
      return "A scatter chart's type can't be changed here.";
    }
    if (circular(changes.kind) && chart.series.length > 1) {
      return "A pie chart shows one series. Delete the others first.";
    }
    if (
      circular(changes.kind) &&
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

/** Gives a series or a slice the colour `color`, or the palette's own for null. */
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
  // A palette holds as many colours as a chart holds series; later slices repeat it.
  if (!Number.isInteger(part.index) || part.index < 0 || part.index >= chart.categories.length) {
    return "That slice no longer exists.";
  }
  if (part.index >= studioChartMaxSeries) {
    return `Only the first ${studioChartMaxSeries} slices take their own colour.`;
  }
  const palette = studioSlideChartPalette(chart, fallback);
  const length = Math.max(palette.length, part.index + 1);
  const colours = Array.from(
    { length: Math.min(length, studioChartMaxSeries) },
    (_, i) => palette[i % palette.length]!,
  );
  colours[part.index] = color ?? fallback[part.index % fallback.length]!;
  return { ...chart, palette: colours };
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

interface ChartTotals {
  /** Charts the document holds: the deck's own and ones outside it. */
  readonly charts: number;
  /** Chart objects on slides, each drawn and exported on its own. */
  readonly placements: number;
  /** Data points every chart object draws, as export counts them. */
  readonly points: number;
}

const chartTotals = (
  deck: StudioSlidesDeck,
  otherCharts: ReadonlyArray<StudioChartSpec>,
): ChartTotals => {
  const byId = new Map<string, StudioChartSpec>(otherCharts.map((chart) => [chart.id, chart]));
  let inline = 0;
  for (const slide of deck.slides) {
    for (const el of slide.elements) {
      if (el.kind === "chart" && el.chart !== undefined) {
        inline += 1;
        byId.set(el.chart.id, el.chart);
      }
    }
  }
  let placements = 0;
  let points = 0;
  for (const slide of deck.slides) {
    for (const el of slide.elements) {
      if (el.kind !== "chart") {
        continue;
      }
      placements += 1;
      const spec = el.chart ?? (el.chartId !== undefined ? byId.get(el.chartId) : undefined);
      if (spec !== undefined) {
        const values = spec.series.reduce((sum, s) => sum + s.values.length, 0);
        points += Math.max(values, spec.categories.length);
      }
    }
  }
  return { charts: inline + otherCharts.length, placements, points };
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
