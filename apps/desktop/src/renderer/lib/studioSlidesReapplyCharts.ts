import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type { StudioSlidesDeck } from "@zeke/shared/studioSlides";
import {
  isStudioSlidesChartCommand,
  sameStudioSlideChartData,
} from "@zeke/shared/studioSlidesCharts";
import {
  applyStudioSlidesCommand,
  findStudioSlideElement,
  type StudioSlidesCommand,
  type StudioSlidesCommandContext,
  type StudioSlidesCommandResult,
} from "@zeke/shared/studioSlidesCommands";

/** Why a chart edit was left out of a reapply. */
export type ChartLeftOut = "changed" | "limit";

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
 * What earlier left-out commands did to the charts of the person's own deck,
 * so that later edits to those charts are left out for the same reason
 * instead of being taken for another writer's change.
 */
export interface ChartsLeftOutSoFar {
  /** Charts whose data a left-out chart edit changed, and why that edit was left out. */
  readonly dataChanged: Map<string, ChartLeftOut>;
  /** Charts a left-out command added, which the replayed deck never got, and why. */
  readonly neverAdded: Map<string, ChartLeftOut>;
}

export const noChartsLeftOut = (): ChartsLeftOutSoFar => ({
  dataChanged: new Map(),
  neverAdded: new Map(),
});

/** What reapply does with one command, as far as charts decide it. */
export type ChartReplay =
  | { readonly kind: "left_out"; readonly why: ChartLeftOut }
  | { readonly kind: "replay"; readonly result: StudioSlidesCommandResult };

/**
 * Whether reapply leaves out `command` for a chart reason, or else the
 * command applied onto `onto`, the deck replayed so far. `mine` is the
 * person's deck as their earlier commands made it. Rows, series and slices
 * have no lasting id, so a command that reaches one by position is left out
 * when another writer changed or removed that chart's data.
 */
export const judgeChartCommand = ({
  command,
  mine,
  onto,
  context,
  soFar,
}: {
  readonly command: StudioSlidesCommand;
  readonly mine: StudioSlidesDeck;
  readonly onto: StudioSlidesDeck;
  readonly context: StudioSlidesCommandContext;
  readonly soFar: ChartsLeftOutSoFar;
}): ChartReplay => {
  if (isStudioSlidesChartCommand(command)) {
    const notAdded = soFar.neverAdded.get(chartKey(command));
    if (notAdded !== undefined) {
      return { kind: "left_out", why: notAdded };
    }
  }
  const byIndex = chartAddressedByIndex(command);
  if (byIndex !== null) {
    const earlier = soFar.dataChanged.get(chartKey(byIndex));
    if (earlier !== undefined) {
      return { kind: "left_out", why: earlier };
    }
    const own = inlineChart(mine, byIndex);
    if (own !== undefined && !sameStudioSlideChartData(own, inlineChart(onto, byIndex))) {
      return { kind: "left_out", why: "changed" };
    }
  }
  const result = applyStudioSlidesCommand(onto, command, context);
  if (!result.ok && result.chartLimit === true) {
    return { kind: "left_out", why: "limit" };
  }
  if (!result.ok && isStudioSlidesChartCommand(command)) {
    // Such as a colour for a series another writer removed.
    return { kind: "left_out", why: "changed" };
  }
  return { kind: "replay", result };
};

/**
 * Notes the charts a left-out command changed or added in the person's deck,
 * from `mineBefore` to `mineAfter`, keeping the first reason for each.
 */
export const recordChartsLeftOut = (
  soFar: ChartsLeftOutSoFar,
  command: StudioSlidesCommand,
  mineBefore: StudioSlidesDeck,
  mineAfter: StudioSlidesDeck,
  why: ChartLeftOut,
): void => {
  if (
    isStudioSlidesChartCommand(command) &&
    !soFar.dataChanged.has(chartKey(command)) &&
    !sameStudioSlideChartData(inlineChart(mineBefore, command), inlineChart(mineAfter, command))
  ) {
    soFar.dataChanged.set(chartKey(command), why);
  }
  for (const slide of mineAfter.slides) {
    for (const element of slide.elements) {
      const chart = { slideId: slide.id, elementId: element.id };
      if (
        element.kind === "chart" &&
        !soFar.neverAdded.has(chartKey(chart)) &&
        findStudioSlideElement(mineBefore, slide.id, element.id) === undefined
      ) {
        soFar.neverAdded.set(chartKey(chart), why);
      }
    }
  }
};
