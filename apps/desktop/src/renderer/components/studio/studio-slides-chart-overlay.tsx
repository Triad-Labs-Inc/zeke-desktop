import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type {
  StudioSlideChartElement,
  StudioSlideElement,
  StudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import { studioSlidesInlineCharts } from "@zeke/shared/studioSlidesCharts";
import { useCallback, useMemo, useState } from "react";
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
 * Which chart's data grid is open, and what the Format panel needs to open
 * it. The grid closes when its chart is no longer the only object selected,
 * as after an undo, a reload or another writer removes it.
 */
export const useChartDataGrid = ({
  deck,
  selected,
}: {
  readonly deck: StudioSlidesDeck;
  readonly selected: ReadonlyArray<StudioSlideElement>;
}) => {
  const inlineChartIds = useMemo(
    () => new Set(studioSlidesInlineCharts(deck).map((chart) => chart.id)),
    [deck],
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

  const selectedChartId = only?.kind === "chart" ? only.id : null;
  const onToggleData = useCallback(
    () => setOpenFor((current) => (current === null ? selectedChartId : null)),
    [selectedChartId],
  );
  const close = useCallback(() => setOpenFor(null), []);
  const dataOpen = open !== null;
  const panel: SlideChartPanelTools = useMemo(
    () => ({ dataOpen, onToggleData, inlineChartIds }),
    [dataOpen, onToggleData, inlineChartIds],
  );
  return { open, panel, close };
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
