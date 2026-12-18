import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type {
  StudioSlideChartElement,
  StudioSlideElement,
  StudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import { studioSlidesInlineCharts } from "@zeke/shared/studioSlidesCharts";
import { useMemo, useState } from "react";
import {
  StudioSlidesChartData,
  type StudioSlidesChartDataProps,
} from "./studio-slides-chart-data.tsx";

/** What the Format panel's Chart section needs to open the data grid and describe a chart. */
export interface SlideChartPanelTools {
  /** Whether the data grid is open for the selected chart. */
  readonly dataOpen: boolean;
  /** Opens or closes the data grid for the selected chart. */
  readonly onToggleData: () => void;
  /** The ids of the charts placed on the deck's slides with their own data. */
  readonly inlineChartIds: ReadonlySet<string>;
}

/**
 * The charts a deck draws, and which chart's data grid is open. The grid
 * closes when its chart is no longer the only object selected, as after an
 * undo, a reload or another writer removes it.
 */
export const useSlidesChartData = ({
  deck,
  charts,
  selected,
}: {
  readonly deck: StudioSlidesDeck;
  /** The document's charts, which a chart object may show by id. */
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly selected: ReadonlyArray<StudioSlideElement>;
}) => {
  const inlineCharts = useMemo(() => studioSlidesInlineCharts(deck), [deck]);
  // The document's charts with the deck's own as they are now, so a chart
  // that shows another's data follows its edits.
  const liveCharts = useMemo(() => {
    const byId = new Map(charts.map((chart) => [chart.id, chart]));
    for (const chart of inlineCharts) {
      byId.set(chart.id, chart);
    }
    return [...byId.values()];
  }, [charts, inlineCharts]);
  const chartIds = useMemo(() => new Set(liveCharts.map((chart) => chart.id)), [liveCharts]);
  const inlineChartIds = useMemo(
    () => new Set(inlineCharts.map((chart) => chart.id)),
    [inlineCharts],
  );

  const [openFor, setOpenFor] = useState<string | null>(null);
  const only = selected.length === 1 ? selected[0] : undefined;
  const open: {
    readonly element: StudioSlideChartElement;
    readonly chart: StudioChartSpec;
  } | null =
    only?.kind === "chart" && only.id === openFor && only.chart !== undefined
      ? { element: only, chart: only.chart }
      : null;
  if (openFor !== null && open === null) {
    setOpenFor(null);
  }

  const panel: SlideChartPanelTools = {
    dataOpen: open !== null,
    onToggleData: () =>
      setOpenFor((current) => (current === null && only?.kind === "chart" ? only.id : null)),
    inlineChartIds,
  };
  return { liveCharts, chartIds, open, panel, close: () => setOpenFor(null) };
};

/**
 * The open chart data grid, beside the Format panel over the slide's corner;
 * on the left in a narrow pane, where the Format drawer covers the right.
 */
export function SlidesChartDataOverlay({
  compact,
  ...grid
}: StudioSlidesChartDataProps & { readonly compact: boolean }) {
  return (
    <div
      className={
        compact
          ? "absolute left-3 top-3 z-20 flex max-h-full"
          : "absolute right-3 top-3 z-20 flex max-h-full"
      }
    >
      <StudioSlidesChartData key={grid.elementId} {...grid} />
    </div>
  );
}
