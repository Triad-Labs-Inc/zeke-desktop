import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import {
  defaultStudioSlideTheme,
  type StudioSlideChartElement,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideChart } from "@zeke/shared/studioSlidesCharts";
import {
  applyStudioSlidesCommand,
  type StudioSlidesCommand,
  studioSlidesDeckOnly,
} from "@zeke/shared/studioSlidesCommands";
import { describe, expect, it } from "vitest";
import {
  type ReapplyLeftOut,
  type ChartReapplyTracker,
  chartReapplyTracker,
  chartReasonForRefusal,
} from "../src/renderer/lib/studioSlidesReapplyCharts.ts";

const deckOf = (...elements: ReadonlyArray<StudioSlideChartElement>): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [{ id: "s1", elements }],
});

const typeValue = (elementId: string, text: string): StudioSlidesCommand => ({
  type: "edit_chart_cells",
  slideId: "s1",
  elementId,
  row: 1,
  column: 1,
  cells: [[text]],
});

const legendOff = (elementId: string): StudioSlidesCommand => ({
  type: "format_chart",
  slideId: "s1",
  elementId,
  changes: { legend: false },
});

const withValues = (element: StudioSlideChartElement, values: ReadonlyArray<number>) => {
  const chart: StudioChartSpec = element.chart!;
  return { ...element, chart: { ...chart, series: [{ ...chart.series[0]!, values }] } };
};

const applied = (deck: StudioSlidesDeck, command: StudioSlidesCommand): StudioSlidesDeck => {
  const result = applyStudioSlidesCommand(deck, command, studioSlidesDeckOnly);
  if (!result.ok) throw new Error(result.message);
  return result.deck;
};

/**
 * What reapply does with `command` made on `mine` and replayed onto `onto`:
 * left out before applying for a chart reason, left out for one after the
 * replayed deck refused it, applied, or refused for another reason. It
 * mirrors the reapply loop in `studioSlidesSession.ts`.
 */
const judge = (
  command: StudioSlidesCommand,
  mine: StudioSlidesDeck,
  onto: StudioSlidesDeck,
  tracker: ChartReapplyTracker = chartReapplyTracker(),
): ReapplyLeftOut | "applied" | "refused" => {
  const before = tracker.judge(command, mine, onto);
  if (before !== null) {
    return before;
  }
  const result = applyStudioSlidesCommand(onto, command, studioSlidesDeckOnly);
  if (result.ok) {
    return "applied";
  }
  return chartReasonForRefusal(command, result) ?? "refused";
};

describe("judging a chart command on reapply", () => {
  const chart = newStudioSlideChart("c1", "column");

  it("replays an edit to a chart no one else changed", () => {
    const deck = deckOf(chart);
    expect(judge(typeValue("c1", "9"), deck, deck)).toBe("applied");
  });

  it("leaves out an edit by position to a chart whose data another writer changed or removed", () => {
    const mine = deckOf(chart);
    for (const onto of [deckOf(withValues(chart, [1, 1, 1, 1])), deckOf()]) {
      expect(judge(typeValue("c1", "9"), mine, onto)).toBe("changed");
    }
  });

  it("still replays a format change to a chart whose data another writer changed", () => {
    expect(judge(legendOff("c1"), deckOf(chart), deckOf(withValues(chart, [1, 1, 1, 1])))).toBe(
      "applied",
    );
  });

  it("leaves out a format change to a chart another writer removed", () => {
    expect(judge(legendOff("c1"), deckOf(chart), deckOf())).toBe("changed");
  });

  it("leaves out edits to a chart a left-out command added, for that command's reason", () => {
    const before = deckOf(chart);
    const add: StudioSlidesCommand = {
      type: "add_element",
      slideId: "s1",
      element: newStudioSlideChart("new", "pie"),
    };
    const added = applied(before, add);
    for (const why of ["limit", "pictures"] as const) {
      const tracker = chartReapplyTracker();
      tracker.leftOut(add, before, added, why);
      for (const command of [typeValue("new", "9"), legendOff("new")]) {
        expect({ type: command.type, why: judge(command, added, before, tracker) }).toEqual({
          type: command.type,
          why,
        });
      }
      // The chart that was already there still takes its edits.
      expect(judge(typeValue("c1", "9"), added, before, tracker)).toBe("applied");
    }
  });

  it("leaves out later edits by position to a chart a left-out edit changed, for that reason", () => {
    const before = deckOf(chart);
    const first = typeValue("c1", "9");
    const made = applied(before, first);
    const tracker = chartReapplyTracker();
    tracker.leftOut(first, before, made, "limit");
    expect(judge(typeValue("c1", "10"), made, before, tracker)).toBe("limit");
  });
});
