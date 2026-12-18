import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type { StudioSlidesDeck } from "@zeke/shared/studioSlides";
import {
  isStudioSlidesChartCommand,
  sameStudioSlideChartData,
} from "@zeke/shared/studioSlidesCharts";
import {
  findStudioSlideElement,
  type StudioSlidesCommand,
  type StudioSlidesCommandResult,
} from "@zeke/shared/studioSlidesCommands";

/**
 * Why reapply left out a chart edit: another writer changed or removed its
 * chart, the deck holds as many charts or as much chart data as it can, or
 * the deck can show no more pictures.
 */
export type ChartLeftOut = "changed" | "limit" | "pictures";

const chartLeftOutReasons: ReadonlySet<string> = new Set<ChartLeftOut>([
  "changed",
  "limit",
  "pictures",
]);

/** Whether a reason reapply left an edit out is one the chart tracker keeps. */
export const isChartLeftOut = (why: string): why is ChartLeftOut => chartLeftOutReasons.has(why);

interface ChartTarget {
  readonly slideId: string;
  readonly elementId: string;
}

const chartKey = (chart: ChartTarget): string => `${chart.slideId}\u0000${chart.elementId}`;

/** The chart a command reaches by row, series or slice number, or null for any other command. */
const chartAddressedByIndex = (command: StudioSlidesCommand): ChartTarget | null => {
  switch (command.type) {
    case "edit_chart_cells":
    case "insert_chart_category":
    case "remove_chart_category":
    case "insert_chart_series":
    case "remove_chart_series":
      return command;
    case "colour_chart":
      return command.part.kind === "slice" ? command : null;
    default:
      return null;
  }
};

const inlineChart = (deck: StudioSlidesDeck, chart: ChartTarget): StudioChartSpec | undefined => {
  const element = findStudioSlideElement(deck, chart.slideId, chart.elementId);
  return element?.kind === "chart" ? element.chart : undefined;
};

/**
 * Remembers what left-out commands did to the charts of the person's own
 * deck during one reapply, so that later edits to those charts are left out
 * for the same reason instead of being taken for another writer's change.
 */
export interface ChartReapplyTracker {
  /**
   * Why reapply leaves out `command` before applying it onto `onto`, the
   * deck replayed so far, or null. `mine` is the person's deck as their
   * earlier commands made it. Rows, series and slices have no lasting id, so
   * a command that reaches one by position is left out when another writer
   * changed or removed that chart's data.
   */
  readonly judge: (
    command: StudioSlidesCommand,
    mine: StudioSlidesDeck,
    onto: StudioSlidesDeck,
  ) => ChartLeftOut | null;
  /**
   * Notes the charts a left-out command changed or added in the person's
   * deck, from `mineBefore` to `mineAfter`, keeping the first reason for each.
   */
  readonly leftOut: (
    command: StudioSlidesCommand,
    mineBefore: StudioSlidesDeck,
    mineAfter: StudioSlidesDeck,
    why: ChartLeftOut,
  ) => void;
}

export const chartReapplyTracker = (): ChartReapplyTracker => {
  // Charts whose data a left-out chart edit changed, and why that edit was left out.
  const dataChanged = new Map<string, ChartLeftOut>();
  // Charts a left-out command added, which the replayed deck never got, and why.
  const neverAdded = new Map<string, ChartLeftOut>();

  const judge = (
    command: StudioSlidesCommand,
    mine: StudioSlidesDeck,
    onto: StudioSlidesDeck,
  ): ChartLeftOut | null => {
    if (isStudioSlidesChartCommand(command)) {
      const notAdded = neverAdded.get(chartKey(command));
      if (notAdded !== undefined) {
        return notAdded;
      }
    }
    const byIndex = chartAddressedByIndex(command);
    if (byIndex === null) {
      return null;
    }
    const earlier = dataChanged.get(chartKey(byIndex));
    if (earlier !== undefined) {
      return earlier;
    }
    const own = inlineChart(mine, byIndex);
    if (own !== undefined && !sameStudioSlideChartData(own, inlineChart(onto, byIndex))) {
      return "changed";
    }
    return null;
  };

  const leftOut = (
    command: StudioSlidesCommand,
    mineBefore: StudioSlidesDeck,
    mineAfter: StudioSlidesDeck,
    why: ChartLeftOut,
  ): void => {
    if (
      isStudioSlidesChartCommand(command) &&
      !dataChanged.has(chartKey(command)) &&
      !sameStudioSlideChartData(inlineChart(mineBefore, command), inlineChart(mineAfter, command))
    ) {
      dataChanged.set(chartKey(command), why);
    }
    for (const slide of mineAfter.slides) {
      for (const element of slide.elements) {
        const chart = { slideId: slide.id, elementId: element.id };
        if (
          element.kind === "chart" &&
          !neverAdded.has(chartKey(chart)) &&
          findStudioSlideElement(mineBefore, slide.id, element.id) === undefined
        ) {
          neverAdded.set(chartKey(chart), why);
        }
      }
    }
  };

  return { judge, leftOut };
};

/**
 * The chart reason reapply gives for a command the replayed deck refused, or
 * null when the refusal is not about a chart.
 */
export const chartReasonForRefusal = (
  command: StudioSlidesCommand,
  result: Extract<StudioSlidesCommandResult, { ok: false }>,
): ChartLeftOut | null => {
  if (result.chartLimit === true) {
    return "limit";
  }
  if (isStudioSlidesChartCommand(command)) {
    // Such as a colour for a series another writer removed.
    return "changed";
  }
  return null;
};
