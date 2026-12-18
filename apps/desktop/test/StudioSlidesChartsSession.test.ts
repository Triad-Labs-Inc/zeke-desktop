import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type { StudioSlidesDeck } from "@zeke/shared/studioSlides";
import { newStudioSlideChart } from "@zeke/shared/studioSlidesCharts";
import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import { describe, expect, it, vi } from "vitest";
import type { SlidesSessionProblem } from "../src/renderer/lib/slidesSession.ts";
import {
  chartsOutsideDeck,
  createStudioSlidesSession,
  type StudioSlidesSaveAnswer,
  studioSlidesChartEditsNotReapplied,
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

const expectConflict = (problem: SlidesSessionProblem | null) => {
  if (problem?.kind !== "conflict") {
    throw new Error(`Expected a conflict, got ${problem?.kind ?? "none"}.`);
  }
  return problem;
};

/** A session on the chart deck whose saves wait until `release` is called. */
const openSession = (otherCharts: ReadonlyArray<StudioChartSpec> = []) => {
  const saved: Array<StudioSlidesDeck> = [];
  let release: (() => void) | null = null;
  const session = createStudioSlidesSession({
    deck: makeChartDeck(),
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
  });

  it("finds the charts a document holds outside its deck", () => {
    const deck = makeChartDeck();
    const own = chartIn(deck)!;
    const agents = newStudioSlideChart("agent", "line").chart!;
    expect(chartsOutsideDeck([own, agents], deck)).toEqual([agents]);
  });
});
