import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type { StudioSlideChartElement, StudioSlidesDeck } from "@zeke/shared/studioSlides";
import { newStudioSlideChart } from "@zeke/shared/studioSlidesCharts";
import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import { describe, expect, it, vi } from "vitest";
import type { SlidesSessionProblem } from "../src/renderer/lib/slidesSession.ts";
import {
  chartsOutsideDeck,
  createStudioSlidesSession,
  type StudioSlidesSaveAnswer,
  studioSlidesChartEditsNotReapplied,
  studioSlidesChartLimitNotReapplied,
} from "../src/renderer/lib/studioSlidesSession.ts";
import { makeRichDeck, refuseSlidesImages, savedAnswer } from "./studioSlidesFixtures.ts";

/** The rich deck with a bar chart of four quarters on its second slide. */
const makeChartDeck = (): StudioSlidesDeck => {
  const deck = makeRichDeck();
  return {
    ...deck,
    slides: deck.slides.map((slide) =>
      slide.id === "slide-2"
        ? { ...slide, elements: [...slide.elements, newStudioSlideChart("rev", "column")] }
        : slide,
    ),
  };
};

const chartIn = (deck: StudioSlidesDeck): StudioChartSpec | undefined => {
  const el = deck.slides[1]!.elements.find((candidate) => candidate.id === "rev");
  return el?.kind === "chart" ? el.chart : undefined;
};

const withChart = (
  deck: StudioSlidesDeck,
  change: (chart: StudioChartSpec) => StudioChartSpec | null,
): StudioSlidesDeck => ({
  ...deck,
  slides: deck.slides.map((slide) =>
    slide.id === "slide-2"
      ? {
          ...slide,
          elements: slide.elements.flatMap((el) => {
            if (el.kind !== "chart" || el.chart === undefined) return [el];
            const chart = change(el.chart);
            return chart === null ? [] : [{ ...el, chart }];
          }),
        }
      : slide,
  ),
});

const target = { slideId: "slide-2", elementId: "rev" } as const;

const typeValue = (row: number, column: number, text: string): StudioSlidesCommand => ({
  type: "edit_chart_cells",
  ...target,
  row,
  column,
  cells: [[text]],
});

/** Charts an agent declared in the document outside the deck. */
const agentCharts = (count: number): ReadonlyArray<StudioChartSpec> =>
  Array.from({ length: count }, (_, i) => newStudioSlideChart(`agent-${i}`, "line").chart!);

/** A chart object of `categories` rows and `series` series of ones. */
const placedChart = (id: string, categories: number, series: number): StudioSlideChartElement => ({
  ...newStudioSlideChart(id, "column"),
  chart: {
    id: `${id}-chart`,
    kind: "column",
    categories: Array.from({ length: categories }, (_, i) => `r${i}`),
    series: Array.from({ length: series }, (_, i) => ({
      id: `series-${i + 1}`,
      name: `S${i + 1}`,
      values: Array.from({ length: categories }, () => 1),
    })),
  },
});

const expectConflict = (problem: SlidesSessionProblem | null) => {
  if (problem?.kind !== "conflict") {
    throw new Error(`Expected a conflict, got ${problem?.kind ?? "none"}.`);
  }
  return problem;
};

/** A session on the chart deck whose saves wait until `release` is called. */
const openSession = (
  otherCharts: ReadonlyArray<StudioChartSpec> = [],
  startDeck: StudioSlidesDeck = makeChartDeck(),
) => {
  const saved: Array<StudioSlidesDeck> = [];
  let release: (() => void) | null = null;
  const session = createStudioSlidesSession({
    deck: startDeck,
    assets: [],
    otherCharts,
    versionId: "v1",
    versionNumber: 1,
    canEdit: true,
    saveDelayMs: 60_000,
    save: (deck) =>
      new Promise<StudioSlidesSaveAnswer>((resolve) => {
        saved.push(deck);
        release = () => resolve(savedAnswer(10 + saved.length, [], `mine-${saved.length}`));
      }),
    requestLatest: () => undefined,
    importImage: refuseSlidesImages,
  });
  return { session, saved, release: () => release?.() };
};

describe("chart edits in the Studio slides session", () => {
  it("types, adds and pastes data, each an undo step that redo brings back", () => {
    const { session } = openSession();
    const values = () => chartIn(session.getSnapshot().deck)!.series[0]!.values;

    // Typing one value is one step, however many keys it takes.
    expect(session.apply([typeValue(4, 1, "3")], { mergeKey: "cell" })).toBeNull();
    expect(session.apply([typeValue(4, 1, "3.1")], { mergeKey: "cell" })).toBeNull();
    expect(session.apply([{ type: "insert_chart_category", ...target, at: 4 }])).toBeNull();
    expect(
      session.apply([
        {
          type: "edit_chart_cells",
          ...target,
          row: 0,
          column: 1,
          cells: [
            ["Revenue", "Cost"],
            ["2.1", "1.2"],
          ],
        },
      ]),
    ).toBeNull();
    expect(chartIn(session.getSnapshot().deck)!.series.map((s) => s.name)).toEqual([
      "Revenue",
      "Cost",
    ]);

    session.undo();
    expect(chartIn(session.getSnapshot().deck)!.series).toHaveLength(1);
    expect(values()).toEqual([4, 6, 5, 3.1, null]);
    session.undo();
    expect(values()).toEqual([4, 6, 5, 3.1]);
    session.undo();
    expect(values()).toEqual([4, 6, 5, 8]);
    session.redo();
    session.redo();
    session.redo();
    expect(chartIn(session.getSnapshot().deck)!.series[1]!.values).toEqual([
      1.2,
      null,
      null,
      null,
      null,
    ]);
  });

  it("saves what an undo made while an earlier save was in flight", async () => {
    const { session, saved, release } = openSession();
    session.apply([typeValue(1, 1, "9")]);
    const firstSave = session.whenSaved();
    expect(saved).toHaveLength(1);
    session.undo();
    release();
    // The undo waits for the first save, then saves on the version it made.
    await vi.waitFor(() => expect(saved).toHaveLength(2));
    release();
    expect(await firstSave).toBe(true);
    expect(chartIn(saved[0]!)!.series[0]!.values[0]).toBe(9);
    expect(chartIn(saved[1]!)!.series[0]!.values[0]).toBe(4);
  });

  it("reapplies a value edit when an agent changed only the chart's title", () => {
    const { session } = openSession();
    expect(session.apply([typeValue(2, 1, "7.5")])).toBeNull();
    const theirs = withChart(makeChartDeck(), (chart) => ({ ...chart, title: "By quarter" }));
    session.receiveVersion({ deck: theirs, assets: [], versionId: "a2", versionNumber: 2 });
    expectConflict(session.getSnapshot().problem).reapply?.();

    const after = session.getSnapshot();
    expect(chartIn(after.deck)!.title).toBe("By quarter");
    expect(chartIn(after.deck)!.series[0]!.values).toEqual([4, 7.5, 5, 8]);
    expect(after.notice).toBeNull();
  });

  const agentChanges = [
    {
      name: "adds a row above",
      change: (chart: StudioChartSpec) => ({
        ...chart,
        categories: ["Q0", ...chart.categories],
        series: chart.series.map((s) => ({ ...s, values: [1, ...s.values] })),
      }),
    },
    {
      name: "changes a value",
      change: (chart: StudioChartSpec) => ({
        ...chart,
        series: chart.series.map((s) => ({ ...s, values: [...s.values.slice(0, 3), 10] })),
      }),
    },
    { name: "removes the chart", change: () => null },
  ];

  for (const { name, change } of agentChanges) {
    it(`leaves the person's value edit out with a notice when an agent ${name}`, () => {
      const { session } = openSession();
      expect(session.apply([typeValue(2, 1, "7.5")])).toBeNull();
      const theirs = withChart(makeChartDeck(), change);
      session.receiveVersion({ deck: theirs, assets: [], versionId: "a2", versionNumber: 2 });
      expectConflict(session.getSnapshot().problem).reapply?.();

      const after = session.getSnapshot();
      expect(after.deck).toEqual(theirs);
      expect(after.notice?.message).toBe(studioSlidesChartEditsNotReapplied);
    });
  }

  it("counts charts the document holds outside the deck toward its chart limit", () => {
    const outside = Array.from({ length: 63 }, (_, i) => ({
      ...newStudioSlideChart(`agent-${i}`, "line").chart!,
    }));
    const { session } = openSession(outside);
    expect(
      session.apply([
        { type: "add_element", slideId: "slide-1", element: newStudioSlideChart("new", "pie") },
      ]),
    ).toBe("A deck holds at most 64 charts.");
    // Changing the deck's own chart adds no chart, so it still applies.
    expect(session.apply([typeValue(1, 1, "2")])).toBeNull();
  });

  it("counts the latest version's charts outside the deck when it reapplies an edit", () => {
    // The deck's own chart and 62 of the agent's leave room for one more.
    const { session } = openSession(agentCharts(62));
    const added = newStudioSlideChart("new", "pie");
    expect(session.apply([{ type: "add_element", slideId: "slide-1", element: added }])).toBeNull();
    // Meanwhile the agent declared a 64th chart outside the deck.
    session.receiveVersion({
      deck: makeChartDeck(),
      assets: [],
      otherCharts: agentCharts(63),
      versionId: "a2",
      versionNumber: 2,
    });
    expectConflict(session.getSnapshot().problem).reapply?.();
    const after = session.getSnapshot();
    expect(after.deck.slides[0]!.elements.some((el) => el.id === "new")).toBe(false);
    expect(after.notice?.message).toBe(studioSlidesChartLimitNotReapplied);
  });

  it("leaves out edits to a chart the limit kept from being added, for the limit alone", () => {
    const { session } = openSession(agentCharts(62));
    const added = newStudioSlideChart("new", "pie");
    expect(session.apply([{ type: "add_element", slideId: "slide-1", element: added }])).toBeNull();
    const intoAdded: StudioSlidesCommand = {
      type: "edit_chart_cells",
      slideId: "slide-1",
      elementId: "new",
      row: 1,
      column: 1,
      cells: [["9"]],
    };
    expect(session.apply([intoAdded])).toBeNull();
    session.receiveVersion({
      deck: makeChartDeck(),
      assets: [],
      otherCharts: agentCharts(63),
      versionId: "a2",
      versionNumber: 2,
    });
    expectConflict(session.getSnapshot().problem).reapply?.();
    const after = session.getSnapshot();
    expect(after.deck).toEqual(makeChartDeck());
    expect(after.notice?.message).toBe(studioSlidesChartLimitNotReapplied);
  });

  it("says why it left out chart edits another writer's version refuses", () => {
    const refusedBy = [
      {
        name: "a colour for a series the agent replaced",
        mine: {
          type: "colour_chart",
          ...target,
          part: { kind: "series", seriesId: "series-1" },
          color: "#C2603F",
        },
        theirs: (chart: StudioChartSpec) => ({
          ...chart,
          series: [{ id: "agent", name: "Agent", values: [1, 2, 3, 4] }],
        }),
      },
      {
        name: "a switch to a pie after the agent added a series",
        mine: { type: "format_chart", ...target, changes: { kind: "pie" } },
        theirs: (chart: StudioChartSpec) => ({
          ...chart,
          series: [...chart.series, { id: "agent", name: "Agent", values: [1, 1, 1, 1] }],
        }),
      },
    ] satisfies ReadonlyArray<{
      readonly name: string;
      readonly mine: StudioSlidesCommand;
      readonly theirs: (chart: StudioChartSpec) => StudioChartSpec;
    }>;
    for (const { name, mine, theirs } of refusedBy) {
      const { session } = openSession();
      expect(session.apply([mine])).toBeNull();
      const latest = withChart(makeChartDeck(), theirs);
      session.receiveVersion({ deck: latest, assets: [], versionId: "a2", versionNumber: 2 });
      expectConflict(session.getSnapshot().problem).reapply?.();
      const after = session.getSnapshot();
      expect({ name, deck: after.deck, notice: after.notice?.message }).toEqual({
        name,
        deck: latest,
        notice: studioSlidesChartEditsNotReapplied,
      });
    }
  });

  it("leaves out a slice colour when another writer switched the pie to a bar chart", () => {
    const pie = withChart(makeChartDeck(), (chart) => ({ ...chart, kind: "pie" }));
    const { session } = openSession([], pie);
    expect(
      session.apply([
        { type: "colour_chart", ...target, part: { kind: "slice", index: 1 }, color: "#123456" },
      ]),
    ).toBeNull();
    const latest = withChart(pie, (chart) => ({ ...chart, kind: "column" }));
    session.receiveVersion({ deck: latest, assets: [], versionId: "a2", versionNumber: 2 });
    expectConflict(session.getSnapshot().problem).reapply?.();
    const after = session.getSnapshot();
    expect(after.deck).toEqual(latest);
    expect(after.notice?.message).toBe(studioSlidesChartEditsNotReapplied);
  });

  it("leaves out later edits to a chart an earlier left-out edit changed, for that same reason", () => {
    // The deck's own chart of four points and 31 charts of 2,000 each.
    const placed = Array.from({ length: 31 }, (_, i) => placedChart(`big-${i}`, 200, 10));
    const withCharts = (deck: StudioSlidesDeck, extra: ReadonlyArray<StudioSlideChartElement>) => ({
      ...deck,
      slides: [
        ...deck.slides,
        { id: "full-1", elements: placed.slice(0, 16) },
        { id: "full-2", elements: [...placed.slice(16), ...extra] },
      ],
    });
    const session = createStudioSlidesSession({
      deck: withCharts(makeChartDeck(), []),
      assets: [],
      otherCharts: [],
      versionId: "v1",
      versionNumber: 1,
      canEdit: true,
      saveDelayMs: 60_000,
      save: async () => savedAnswer(2, [], "mine"),
      requestLatest: () => undefined,
      importImage: refuseSlidesImages,
    });
    expect(session.apply([{ type: "insert_chart_series", ...target, at: 1 }])).toBeNull();
    expect(session.apply([typeValue(1, 2, "3")])).toBeNull();
    // The agent's two new charts fill the 64,000 points export draws, leaving
    // the deck's own chart as it was.
    const theirs = withCharts(makeChartDeck(), [
      placedChart("agent-1", 200, 9),
      placedChart("agent-2", 196, 1),
    ]);
    session.receiveVersion({ deck: theirs, assets: [], versionId: "a2", versionNumber: 2 });
    expectConflict(session.getSnapshot().problem).reapply?.();
    const after = session.getSnapshot();
    expect(after.deck).toEqual(theirs);
    // The value went into the series that was left out, not a chart another writer changed.
    expect(after.notice?.message).toBe(studioSlidesChartLimitNotReapplied);
  });

  it("finds the charts a document holds outside its deck", () => {
    const deck = makeChartDeck();
    const own = chartIn(deck)!;
    const agents = newStudioSlideChart("agent", "line").chart!;
    expect(chartsOutsideDeck([own, agents], deck)).toEqual([agents]);
  });
});
