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
  type ChartReplay,
  judgeChartCommand,
  noChartsLeftOut,
  recordChartsLeftOut,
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

const withValues = (element: StudioSlideChartElement, values: ReadonlyArray<number>) => {
  const chart: StudioChartSpec = element.chart!;
  return { ...element, chart: { ...chart, series: [{ ...chart.series[0]!, values }] } };
};

const outcome = (replay: ChartReplay) =>
  replay.kind === "left_out" ? replay.why : replay.result.ok ? "applied" : "refused";

describe("judging a chart command on reapply", () => {
  const chart = newStudioSlideChart("c1", "column");

  it("replays an edit to a chart no one else changed", () => {
    const deck = deckOf(chart);
    const replay = judgeChartCommand({
      command: typeValue("c1", "9"),
      mine: deck,
      onto: deck,
      context: studioSlidesDeckOnly,
      soFar: noChartsLeftOut(),
    });
    expect(outcome(replay)).toBe("applied");
  });

  it("leaves out an edit by position to a chart whose data another writer changed or removed", () => {
    const mine = deckOf(chart);
    for (const onto of [deckOf(withValues(chart, [1, 1, 1, 1])), deckOf()]) {
      const replay = judgeChartCommand({
        command: typeValue("c1", "9"),
        mine,
        onto,
        context: studioSlidesDeckOnly,
        soFar: noChartsLeftOut(),
      });
      expect(outcome(replay)).toBe("changed");
    }
  });

  it("still replays a format change to a chart whose data another writer changed", () => {
    const replay = judgeChartCommand({
      command: { type: "format_chart", slideId: "s1", elementId: "c1", changes: { legend: false } },
      mine: deckOf(chart),
      onto: deckOf(withValues(chart, [1, 1, 1, 1])),
      context: studioSlidesDeckOnly,
      soFar: noChartsLeftOut(),
    });
    expect(outcome(replay)).toBe("applied");
  });

  it("leaves out edits to a chart a left-out command added, for that command's reason", () => {
    const before = deckOf(chart);
    const add: StudioSlidesCommand = {
      type: "add_element",
      slideId: "s1",
      element: newStudioSlideChart("new", "pie"),
    };
    const added = applyStudioSlidesCommand(before, add, studioSlidesDeckOnly);
    if (!added.ok) throw new Error(added.message);
    const soFar = noChartsLeftOut();
    recordChartsLeftOut(soFar, add, before, added.deck, "limit");
    for (const command of [
      typeValue("new", "9"),
      { type: "format_chart", slideId: "s1", elementId: "new", changes: { legend: false } },
    ] satisfies ReadonlyArray<StudioSlidesCommand>) {
      const replay = judgeChartCommand({
        command,
        mine: added.deck,
        onto: before,
        context: studioSlidesDeckOnly,
        soFar,
      });
      expect({ type: command.type, why: outcome(replay) }).toEqual({
        type: command.type,
        why: "limit",
      });
    }
    // The chart that was already there still takes its edits.
    const own = judgeChartCommand({
      command: typeValue("c1", "9"),
      mine: added.deck,
      onto: before,
      context: studioSlidesDeckOnly,
      soFar,
    });
    expect(outcome(own)).toBe("applied");
  });

  it("leaves out later edits by position to a chart a left-out edit changed, for that reason", () => {
    const before = deckOf(chart);
    const first = typeValue("c1", "9");
    const made = applyStudioSlidesCommand(before, first, studioSlidesDeckOnly);
    if (!made.ok) throw new Error(made.message);
    const soFar = noChartsLeftOut();
    recordChartsLeftOut(soFar, first, before, made.deck, "limit");
    const replay = judgeChartCommand({
      command: typeValue("c1", "10"),
      mine: made.deck,
      onto: before,
      context: studioSlidesDeckOnly,
      soFar,
    });
    expect(outcome(replay)).toBe("limit");
  });
});
