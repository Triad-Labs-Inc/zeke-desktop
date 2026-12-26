import {
  computeStudioChartLayout,
  studioChartMaxHeight,
  studioChartMaxWidth,
  studioChartMinHeight,
  studioChartMinWidth,
  type StudioChartSpec,
} from "@zeke/shared/studioCharts";
import type { CardShape, CardText } from "./cardLayout.ts";
import type { BoardTheme, BoardThemeName } from "./boardTheme.ts";
import type { Bounds } from "./geometry.ts";
import { clamp } from "./geometry.ts";

/** Room for a row of names: of what the colours stand for, or of the columns. */
const legendHeight = 20;
const barNames = 72;
const nameSize = 11.5;
/** With more, their names would run into each other. */
const maxNamedColumns = 8;
/** The most colours named, the last of them "and 3 more". */
const maxNames = 4;

/** The layout whose plot fills `width` by `height`, and how far it lies from that. */
const layoutFilling = (
  spec: StudioChartSpec,
  width: number,
  height: number,
  theme: BoardThemeName,
) => {
  const at = (w: number, h: number) =>
    computeStudioChartLayout(spec, {
      width: clamp(Math.round(w), studioChartMinWidth, studioChartMaxWidth),
      height: clamp(Math.round(h), studioChartMinHeight, studioChartMaxHeight),
      theme,
    });
  const probe = at(width + 160, height + 120);
  return at(
    width + (probe.width - probe.plotArea.width),
    height + (probe.height - probe.plotArea.height),
  );
};

/**
 * A sheet's chart as a card draws it: the app's own chart layout, its marks
 * alone. A card is too small for ticks and gridlines; what tells several
 * series, bars or slices apart keeps its names.
 */
export const chartMarks = (
  chart: StudioChartSpec,
  area: Bounds,
  theme: BoardTheme,
  themeName: BoardThemeName,
): { readonly shapes: ReadonlyArray<CardShape>; readonly texts: ReadonlyArray<CardText> } => {
  const isCircular = chart.kind === "pie" || chart.kind === "doughnut";
  const isBar = chart.kind === "bar";
  const isPlain =
    chart.series.length === 1 &&
    !isCircular &&
    !chart.series[0]?.color &&
    chart.palette === undefined;
  const { title: _title, subtitle: _subtitle, ...marks } = chart;
  const spec: StudioChartSpec = {
    ...marks,
    legendPosition: "none",
    showGridlines: false,
    showDataLabels: false,
    ...(isPlain && theme.soleSeries !== null ? { palette: [theme.soleSeries] } : {}),
  };
  const named = isCircular
    ? computeStudioChartLayout({ ...spec, legendPosition: "bottom" }, { theme: themeName }).legend
    : chart.series.length > 1
      ? computeStudioChartLayout({ ...spec, legendPosition: "bottom" }, { theme: themeName }).legend
      : [];
  const isColumnNamed = chart.kind === "column" && chart.categories.length <= maxNamedColumns;
  const left = area.left + (isBar ? barNames : 0);
  const plotBottom =
    area.bottom - (named.length > 0 ? legendHeight : 0) - (isColumnNamed ? legendHeight : 0);
  const [width, height] = [area.right - left, plotBottom - area.top];
  if (width < 40 || height < 24) return { shapes: [], texts: [] };
  const layout = layoutFilling(spec, width, height, themeName);
  const { plotArea } = layout;
  // Under the smallest size the app lays a chart out at, the whole plot is drawn smaller.
  const scale = Math.min(width / plotArea.width, height / plotArea.height, 1);
  const place = {
    x: left + (width - plotArea.width * scale) / 2 - plotArea.x * scale,
    y: area.top + (height - plotArea.height * scale) / 2 - plotArea.y * scale,
    scale,
  };
  const shapes: Array<CardShape> = [];
  const texts: Array<CardText> = [];
  if (!isCircular) {
    const base = plotArea.y + plotArea.height;
    shapes.push({
      path: isBar
        ? `M${plotArea.x} ${plotArea.y}V${base}`
        : `M${plotArea.x} ${base}h${plotArea.width}`,
      stroke: theme.cardOutline,
      width: 1.2,
      place,
    });
  }
  for (const { x, y, width: across, height: down, color } of layout.bars) {
    shapes.push({ path: `M${x} ${y}h${across}v${down}h${-across}z`, fill: color, place });
  }
  for (const { strokePath, areaPath, points, color } of layout.lines) {
    if (areaPath !== null) shapes.push({ path: areaPath, fill: color, alpha: 0.18, place });
    if (strokePath !== "") shapes.push({ path: strokePath, stroke: color, width: 3, place });
    const last = points.at(-1);
    if (last !== undefined) shapes.push({ path: dot(last.cx, last.cy, 5), fill: color, place });
  }
  for (const { path, color } of layout.slices) {
    shapes.push({ path, fill: color, stroke: theme.cardFill, width: 1.5, place });
  }
  for (const { cx, cy, color } of layout.scatterPoints) {
    shapes.push({ path: dot(cx, cy, 3.5), fill: color, place });
  }
  const quiet = { size: nameSize, weight: 400, color: theme.mutedText } as const;
  const names = isBar ? layout.yTicks : isColumnNamed ? layout.xTicks : [];
  const band = isBar ? barNames - 8 : (plotArea.width * scale) / chart.categories.length - 4;
  for (const { x, y, label } of names) {
    texts.push({
      ...quiet,
      text: label,
      x: isBar ? left - 8 : place.x + x * scale,
      y: isBar ? place.y + y * scale : plotBottom + 14,
      align: isBar ? "right" : "center",
      width: band,
    });
  }
  const isCut = named.length > maxNames;
  const shown = named.slice(0, isCut ? maxNames - 1 : maxNames);
  const share = (area.right - area.left) / Math.max(1, Math.min(named.length, maxNames));
  const name = { ...quiet, y: area.bottom - 3, align: "left" } as const;
  shown.forEach(({ label, color }, index) => {
    const x = area.left + index * share;
    shapes.push({ path: `M${x} ${area.bottom - 11}h9v9h-9z`, fill: color });
    texts.push({ ...name, text: label, x: x + 14, width: share - 20 });
  });
  if (isCut) {
    const text = `and ${named.length - shown.length} more`;
    texts.push({ ...name, text, x: area.left + shown.length * share, width: share });
  }
  return { shapes, texts };
};

const dot = (x: number, y: number, r: number) =>
  `M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0z`;
