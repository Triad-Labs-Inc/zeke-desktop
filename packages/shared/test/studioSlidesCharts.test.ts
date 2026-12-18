import { describe, expect, it } from "vitest";
import {
  type StudioChartSpec,
  studioChartDefaultLightPalette,
  studioChartMaxCategories,
} from "../src/studioCharts.ts";
import {
  defaultStudioSlideTheme,
  type StudioSlideChartElement,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
  validateStudioSlidesDeck,
} from "../src/studioSlides.ts";
import {
  countStudioSlideChartNonNumbers,
  newStudioSlideChart,
  parseStudioSlideChartValue,
  sameStudioSlideChartData,
  studioSlideChartCellText,
  type StudioSlideChartPart,
  studioSlideChartShowsLegend,
} from "../src/studioSlidesCharts.ts";
import {
  checkStudioSlidesExportBudget,
  countStudioSlidesChartLoad,
  studioMaxSlidesExportChartInstances,
} from "../src/studioSlidesSvg.ts";
import {
  applyStudioSlidesCommand,
  applyStudioSlidesCommands,
  type StudioSlidesCommand,
  type StudioSlidesCommandResult,
  studioSlidesDeckOnly,
} from "../src/studioSlidesCommands.ts";

const deckWith = (...elements: ReadonlyArray<StudioSlideChartElement>): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [{ id: "s1", elements }],
});

const target = { slideId: "s1", elementId: "c1" } as const;

const applied = (result: StudioSlidesCommandResult): StudioSlidesDeck => {
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.deck;
};

const refusal = (result: StudioSlidesCommandResult): string =>
  result.ok ? "applied" : result.message;

const chartOf = (deck: StudioSlidesDeck, id = "c1"): StudioChartSpec => {
  const el = deck.slides[0]!.elements.find((candidate) => candidate.id === id);
  if (el?.kind !== "chart" || el.chart === undefined) {
    throw new Error(`no inline chart ${id}`);
  }
  return el.chart;
};

/** Each slice's drawn colour, lowercased. */
const drawnSlices = (of: StudioSlidesDeck): ReadonlyArray<string> => {
  const chart = chartOf(of);
  const palette = chart.palette ?? studioChartDefaultLightPalette;
  return chart.categories.map((_, i) => palette[i % palette.length]!.toLowerCase());
};

const slice = (index: number): StudioSlideChartPart => ({ kind: "slice", index });

const cells = (
  row: number,
  column: number,
  block: ReadonlyArray<ReadonlyArray<string>>,
): Extract<StudioSlidesCommand, { type: "edit_chart_cells" }> => ({
  type: "edit_chart_cells",
  ...target,
  row,
  column,
  cells: block,
});

const colour = (
  of: StudioSlidesDeck,
  part: StudioSlideChartPart,
  color: string | null,
): StudioSlidesDeck =>
  applied(
    applyStudioSlidesCommand(
      of,
      { type: "colour_chart", ...target, part, color },
      studioSlidesDeckOnly,
    ),
  );

/** `of` with row `index` of its chart inserted, or removed. */
const withRow = (of: StudioSlidesDeck, inserted: boolean, index: number): StudioSlidesDeck =>
  applied(
    applyStudioSlidesCommand(
      of,
      inserted
        ? { type: "insert_chart_category", ...target, at: index }
        : { type: "remove_chart_category", ...target, index },
      studioSlidesDeckOnly,
    ),
  );

/** The colour the default palette draws for slice `index`. */
const defaultAt = (index: number): string =>
  studioChartDefaultLightPalette[index % studioChartDefaultLightPalette.length]!.toLowerCase();

describe("chart values", () => {
  it("reads numbers as spreadsheets copy them, and nothing for an empty cell", () => {
    expect(parseStudioSlideChartValue("3.1")).toBe(3.1);
    expect(parseStudioSlideChartValue(" 1,234.5 ")).toBe(1234.5);
    expect(parseStudioSlideChartValue("$2.40")).toBe(2.4);
    expect(parseStudioSlideChartValue("-€5")).toBe(-5);
    expect(parseStudioSlideChartValue("18%")).toBe(18);
    expect(parseStudioSlideChartValue("1.")).toBe(1);
    expect(parseStudioSlideChartValue("")).toBeNull();
    expect(parseStudioSlideChartValue("   ")).toBeNull();
    expect(parseStudioSlideChartValue("-")).toBeUndefined();
    expect(parseStudioSlideChartValue("abc")).toBeUndefined();
    expect(parseStudioSlideChartValue("1e400")).toBeUndefined();
  });

  it("takes plain, no-break and narrow no-break spaces where they group thousands", () => {
    expect(parseStudioSlideChartValue("1 000")).toBe(1000);
    expect(parseStudioSlideChartValue("1\u00A0000")).toBe(1000);
    expect(parseStudioSlideChartValue("12\u202F345\u202F678")).toBe(12_345_678);
    expect(parseStudioSlideChartValue("1 234.5")).toBe(1234.5);
    expect(parseStudioSlideChartValue("(1 234)")).toBe(-1234);
    expect(parseStudioSlideChartValue("-€1 000")).toBe(-1000);
  });

  it("takes commas only where they group thousands, and parentheses as negative", () => {
    expect(parseStudioSlideChartValue("1,234")).toBe(1234);
    expect(parseStudioSlideChartValue("12,345,678.25")).toBe(12_345_678.25);
    expect(parseStudioSlideChartValue("(1,234)")).toBe(-1234);
    expect(parseStudioSlideChartValue("($2.50)")).toBe(-2.5);
    expect(parseStudioSlideChartValue("(5%)")).toBe(-5);
    expect(parseStudioSlideChartValue("$-5")).toBe(-5);
    for (const text of [
      "1,5",
      "1,2345",
      ",123",
      "1,,234",
      "12,34.5",
      "1 234,5",
      "1 23",
      "1 234,567",
      "(-5)",
      "-$-5",
      "()",
      "(1",
    ]) {
      expect({ text, value: parseStudioSlideChartValue(text) }).toEqual({ text, value: undefined });
    }
  });

  it("counts the value cells of a block that are not numbers, leaving out names and labels", () => {
    expect(
      countStudioSlideChartNonNumbers({ row: 0, column: 0 }, [
        ["", "Revenue", "Cost"],
        ["Q1", "1,5", "2"],
        ["Q2", "", "n/a"],
      ]),
    ).toBe(2);
    expect(countStudioSlideChartNonNumbers({ row: 2, column: 1 }, [["x", "1"]])).toBe(1);
  });
});

describe("a new chart", () => {
  it("is a valid deck object of each offered type, in the middle of the slide", () => {
    for (const kind of ["column", "line", "pie", "area"] as const) {
      const chart = newStudioSlideChart("c1", kind);
      expect(chart.x + chart.width / 2).toBe(studioSlideWidth / 2);
      expect(chart.y + chart.height / 2).toBe(studioSlideHeight / 2);
      expect(validateStudioSlidesDeck(deckWith(chart)).ok).toBe(true);
    }
  });
});

describe("chart data commands", () => {
  const deck = deckWith(newStudioSlideChart("c1", "column"));

  it("types a value, a label and a series name in the grid", () => {
    const next = applied(
      applyStudioSlidesCommands(
        deck,
        [cells(4, 1, [["3.1"]]), cells(1, 0, [["First quarter"]]), cells(0, 1, [["Revenue"]])],
        studioSlidesDeckOnly,
      ),
    );
    const chart = chartOf(next);
    expect(chart.series[0]!.values).toEqual([4, 6, 5, 3.1]);
    expect(chart.categories[0]).toBe("First quarter");
    expect(chart.series[0]!.name).toBe("Revenue");
    expect(studioSlideChartCellText(chart, { row: 4, column: 1 })).toBe("3.1");
    expect(validateStudioSlidesDeck(next).ok).toBe(true);
  });

  it("empties a value and keeps a series name a block leaves blank", () => {
    const chart = chartOf(
      applied(applyStudioSlidesCommand(deck, cells(0, 1, [[""], [""]]), studioSlidesDeckOnly)),
    );
    expect(chart.series[0]!.name).toBe("Series 1");
    expect(chart.series[0]!.values[0]).toBeNull();
  });

  it("pastes a block with its header row, adding the rows and series it reaches", () => {
    const next = applied(
      applyStudioSlidesCommand(
        deck,
        cells(0, 0, [
          ["Quarter", "Revenue", "Cost"],
          ["Q1", "$2.1", "1.2"],
          ["Q2", "2.4", "n/a"],
          ["Q3", "2.6", "1.5"],
          ["Q4", "3.1", "1.6"],
          ["Q5", "3.3", "1.9"],
        ]),
        studioSlidesDeckOnly,
      ),
    );
    const chart = chartOf(next);
    expect(chart.categories).toEqual(["Q1", "Q2", "Q3", "Q4", "Q5"]);
    expect(chart.series.map((s) => [s.id, s.name])).toEqual([
      ["series-1", "Revenue"],
      ["series-2", "Cost"],
    ]);
    expect(chart.series[1]!.values).toEqual([1.2, null, 1.5, 1.6, 1.9]);
    expect(validateStudioSlidesDeck(next).ok).toBe(true);
  });

  it("takes a whole copied table in place of the chart's data", () => {
    const next = applied(
      applyStudioSlidesCommand(
        deck,
        {
          ...cells(0, 0, [
            ["Quarter", "Revenue"],
            ["H1", "4.5"],
            ["H2", "5.7"],
          ]),
          fit: true,
        },
        studioSlidesDeckOnly,
      ),
    );
    const chart = chartOf(next);
    expect(chart.categories).toEqual(["H1", "H2"]);
    expect(chart.series).toEqual([{ id: "series-1", name: "Revenue", values: [4.5, 5.7] }]);
    expect(validateStudioSlidesDeck(next).ok).toBe(true);
  });

  it("refuses a block past a chart's rows or a pie's one series, changing nothing", () => {
    const tall = Array.from({ length: studioChartMaxCategories + 1 }, () => ["x", "1"]);
    expect(refusal(applyStudioSlidesCommand(deck, cells(1, 0, tall), studioSlidesDeckOnly))).toBe(
      `A chart holds at most ${studioChartMaxCategories} rows.`,
    );
    const pie = deckWith(newStudioSlideChart("c1", "pie"));
    expect(
      refusal(applyStudioSlidesCommand(pie, cells(0, 1, [["A", "B"]]), studioSlidesDeckOnly)),
    ).toBe("A pie chart shows one series.");
    expect(
      refusal(applyStudioSlidesCommand(pie, cells(1, 1, [["-2"]]), studioSlidesDeckOnly)),
    ).toBe("A pie chart's values can't be negative.");
  });

  it("adds and removes rows and series, keeping at least one of each", () => {
    const grown = applied(
      applyStudioSlidesCommands(
        deck,
        [
          { type: "insert_chart_category", ...target, at: 4 },
          { type: "insert_chart_series", ...target, at: 1 },
        ],
        studioSlidesDeckOnly,
      ),
    );
    const chart = chartOf(grown);
    expect(chart.categories).toEqual(["Q1", "Q2", "Q3", "Q4", ""]);
    expect(chart.series.map((s) => s.name)).toEqual(["Series 1", "Series 2"]);
    expect(chart.series[1]!.values).toEqual([null, null, null, null, null]);
    expect(validateStudioSlidesDeck(grown).ok).toBe(true);

    const shrunk = applied(
      applyStudioSlidesCommands(
        grown,
        [
          { type: "remove_chart_category", ...target, index: 0 },
          { type: "remove_chart_series", ...target, index: 0 },
        ],
        studioSlidesDeckOnly,
      ),
    );
    expect(chartOf(shrunk).categories).toEqual(["Q2", "Q3", "Q4", ""]);
    expect(chartOf(shrunk).series.map((s) => s.name)).toEqual(["Series 2"]);
    expect(
      refusal(
        applyStudioSlidesCommand(
          shrunk,
          { type: "remove_chart_series", ...target, index: 0 },
          studioSlidesDeckOnly,
        ),
      ),
    ).toBe("A chart keeps at least one series.");
  });

  it("switches type, but to a pie only with one series", () => {
    for (const kind of ["line", "pie", "area", "column"] as const) {
      const next = applied(
        applyStudioSlidesCommand(
          deck,
          { type: "format_chart", ...target, changes: { kind } },
          studioSlidesDeckOnly,
        ),
      );
      expect(chartOf(next).kind).toBe(kind);
    }
    const two = applied(
      applyStudioSlidesCommand(deck, cells(0, 2, [["Cost"]]), studioSlidesDeckOnly),
    );
    expect(
      refusal(
        applyStudioSlidesCommand(
          two,
          {
            type: "format_chart",
            ...target,
            changes: { kind: "pie" },
          },
          studioSlidesDeckOnly,
        ),
      ),
    ).toBe("A pie chart shows one series. Delete the others first.");
  });

  it("sets the title, value labels and legend, and removes a cleared title", () => {
    const next = applied(
      applyStudioSlidesCommand(
        deck,
        {
          type: "format_chart",
          ...target,
          changes: { title: "Revenue by quarter, $M", showDataLabels: true, legend: true },
        },
        studioSlidesDeckOnly,
      ),
    );
    const chart = chartOf(next);
    expect(chart.title).toBe("Revenue by quarter, $M");
    expect(chart.showDataLabels).toBe(true);
    expect(studioSlideChartShowsLegend(chart)).toBe(true);
    const cleared = chartOf(
      applied(
        applyStudioSlidesCommand(
          next,
          {
            type: "format_chart",
            ...target,
            changes: { title: "  ", showDataLabels: false, legend: false },
          },
          studioSlidesDeckOnly,
        ),
      ),
    );
    expect(cleared.title).toBeUndefined();
    expect(cleared.showDataLabels).toBeUndefined();
    expect(studioSlideChartShowsLegend(cleared)).toBe(false);
  });

  it("colours a series by id and a pie's slice by position", () => {
    const series = chartOf(
      applied(
        applyStudioSlidesCommand(
          deck,
          {
            type: "colour_chart",
            ...target,
            part: { kind: "series", seriesId: "series-1" },
            color: "#C2603F",
          },
          studioSlidesDeckOnly,
        ),
      ),
    );
    expect(series.series[0]!.color).toBe("#C2603F");
    const pie = deckWith(newStudioSlideChart("c1", "pie"));
    const sliced = applied(
      applyStudioSlidesCommand(
        pie,
        {
          type: "colour_chart",
          ...target,
          part: { kind: "slice", index: 3 },
          color: "#C2603F",
        },
        studioSlidesDeckOnly,
      ),
    );
    expect(chartOf(sliced).palette?.[3]).toBe("#C2603F");
    expect(validateStudioSlidesDeck(sliced).ok).toBe(true);
  });

  it("returns a series or the last chosen slice to the colour a chart draws when it names none", () => {
    const series = { kind: "series", seriesId: "series-1" } as const;
    const bar = colour(deckWith(newStudioSlideChart("c1", "column")), series, "#C2603F");
    expect(chartOf(colour(bar, series, null)).series[0]).not.toHaveProperty("color");

    const pie = deckWith(newStudioSlideChart("c1", "pie"));
    const two = colour(
      colour(pie, { kind: "slice", index: 1 }, "#C2603F"),
      { kind: "slice", index: 2 },
      "#123456",
    );
    // One slice still has its own colour, so the others keep the palette's.
    const one = colour(two, { kind: "slice", index: 1 }, null);
    expect(chartOf(one).palette?.slice(0, 3)).toEqual([
      studioChartDefaultLightPalette[0],
      studioChartDefaultLightPalette[1],
      "#123456",
    ]);
    expect(chartOf(colour(one, { kind: "slice", index: 2 }, null))).not.toHaveProperty("palette");
  });

  it("keeps the colours later slices repeat from a short palette when one slice returns to its default", () => {
    const [l0, l1] = studioChartDefaultLightPalette;
    const base = newStudioSlideChart("c1", "pie");
    const pie = deckWith({
      ...base,
      chart: {
        ...base.chart!,
        categories: ["A", "B", "C", "D", "E"],
        series: [{ ...base.chart!.series[0]!, values: [1, 2, 3, 4, 5] }],
        palette: [l0!, l1!, "#123456"],
      },
    });
    const reset = chartOf(colour(pie, { kind: "slice", index: 2 }, null));
    // Slices 4 and 5 keep the palette's first two colours they drew before.
    expect(reset.palette).toEqual([l0, l1, studioChartDefaultLightPalette[2], l0, l1]);
  });

  describe("pie slice colours", () => {
    const base = newStudioSlideChart("c1", "pie");
    const pieOf = (count: number, palette?: ReadonlyArray<string>) =>
      deckWith({
        ...base,
        chart: {
          ...base.chart!,
          categories: Array.from({ length: count }, (_, i) => `S${i + 1}`),
          series: [
            { ...base.chart!.series[0]!, values: Array.from({ length: count }, (_, i) => i + 1) },
          ],
          ...(palette === undefined ? {} : { palette }),
        },
      });
    const five = ["#111111", "#222222", "#333333", "#444444", "#555555"];
    const ten = [...five, "#666666", "#777777", "#888888", "#999999", "#AAAAAA"];

    it.each([
      { count: 5, palette: undefined, index: 3 },
      { count: 12, palette: undefined, index: 1 },
      { count: 12, palette: undefined, index: 10 },
      { count: 16, palette: undefined, index: 15 },
      { count: 12, palette: five, index: 2 },
      { count: 12, palette: five, index: 7 },
      { count: 16, palette: five, index: 15 },
      { count: 4, palette: ten, index: 1 },
      { count: 14, palette: ten, index: 4 },
      { count: 14, palette: ten, index: 12 },
    ])(
      "changes only slice $index of $count when the pie holds at most 16 slices",
      ({ count, palette, index }) => {
        const pie = pieOf(count, palette);
        // A colour no default slice draws, so the palette stays.
        const set = colour(pie, slice(index), "#123456");
        expect(drawnSlices(set)).toEqual(
          drawnSlices(pie).map((c, i) => (i === index ? "#123456" : c)),
        );
        // One colour per slice, and any later palette colours kept.
        expect(chartOf(set).palette).toHaveLength(
          Math.max(count, (palette ?? studioChartDefaultLightPalette).length),
        );
        expect(validateStudioSlidesDeck(set).ok).toBe(true);
        // Back to the default colour: that slice draws what the default palette gives it.
        const reset = colour(set, slice(index), null);
        expect(drawnSlices(reset)[index]).toBe(
          studioChartDefaultLightPalette[
            index % studioChartDefaultLightPalette.length
          ]!.toLowerCase(),
        );
        expect(drawnSlices(reset).filter((_, i) => i !== index)).toEqual(
          drawnSlices(pie).filter((_, i) => i !== index),
        );
        expect(validateStudioSlidesDeck(reset).ok).toBe(true);
      },
    );

    it("drops the palette once every slice of a pie draws its default colour again", () => {
      const pie = pieOf(12);
      const reset = colour(colour(pie, slice(9), "#C2603F"), slice(9), null);
      expect(chartOf(reset)).not.toHaveProperty("palette");
      expect(drawnSlices(reset)).toEqual(drawnSlices(pie));
    });

    /** Colours slot `slot` of a large pie, then returns it to its default, checking each step. */
    const colourSlotAndReset = (
      count: number,
      palette: ReadonlyArray<string> | undefined,
      slot: number,
    ): StudioChartSpec => {
      const pie = pieOf(count, palette);
      const length = (palette ?? studioChartDefaultLightPalette).length;
      const set = colour(pie, slice(slot), "#C2603F");
      expect(chartOf(set).palette).toHaveLength(length);
      expect(drawnSlices(set)).toEqual(
        drawnSlices(pie).map((c, i) => (i % length === slot ? "#c2603f" : c)),
      );
      expect(validateStudioSlidesDeck(set).ok).toBe(true);
      const reset = colour(set, slice(slot), null);
      const fallback =
        studioChartDefaultLightPalette[slot % studioChartDefaultLightPalette.length]!;
      expect(drawnSlices(reset)).toEqual(
        drawnSlices(pie).map((c, i) => (i % length === slot ? fallback.toLowerCase() : c)),
      );
      expect(validateStudioSlidesDeck(reset).ok).toBe(true);
      return chartOf(reset);
    };

    it.each([
      { count: 26, slot: 3 },
      { count: 200, slot: 7 },
    ])(
      "on $count slices drawn from the default palette, colouring slot $slot changes exactly the slices that repeat it, and its reset drops the palette",
      ({ count, slot }) => {
        expect(colourSlotAndReset(count, undefined, slot)).not.toHaveProperty("palette");
      },
    );

    it.each([
      { count: 26, slot: 4 },
      { count: 200, slot: 0 },
    ])(
      "on $count slices drawn from a palette of five, colouring slot $slot changes exactly the slices that repeat it, and its reset keeps the palette",
      ({ count, slot }) => {
        expect(colourSlotAndReset(count, five, slot)).toHaveProperty("palette");
      },
    );

    it.each([
      { count: 5, palette: five, index: 2 },
      { count: 5, palette: five, index: 5 },
      { count: 12, palette: five, index: 0 },
      { count: 4, palette: ten, index: 1 },
      { count: 15, palette: ten, index: 15 },
      { count: 15, palette: [...ten, ...five, "#BBBBBB"], index: 3 },
    ])(
      "inserting row $index of a pie of $count slices keeps every slice's colour",
      ({ count, palette, index }) => {
        const pie = colour(pieOf(count, palette), slice(0), "#C2603F");
        const grown = withRow(pie, true, index);
        const before = drawnSlices(pie);
        expect(drawnSlices(grown)).toEqual([
          ...before.slice(0, index),
          defaultAt(index),
          ...before.slice(index),
        ]);
        expect(chartOf(grown).palette!.length).toBeLessThanOrEqual(16);
        expect(validateStudioSlidesDeck(grown).ok).toBe(true);
      },
    );

    it.each([
      { count: 5, palette: five, index: 2 },
      { count: 12, palette: five, index: 11 },
      { count: 14, palette: ten, index: 0 },
      { count: 17, palette: five, index: 4 },
    ])(
      "removing row $index of a pie of $count slices keeps every other slice's colour",
      ({ count, palette, index }) => {
        const pie = pieOf(count, palette);
        const shrunk = withRow(pie, false, index);
        expect(drawnSlices(shrunk)).toEqual(drawnSlices(pie).filter((_, i) => i !== index));
        expect(chartOf(shrunk).palette!.length).toBeLessThanOrEqual(16);
        expect(validateStudioSlidesDeck(shrunk).ok).toBe(true);
      },
    );

    it("leaves the palette of a pie past 16 slices as is when a row is inserted or removed", () => {
      const sixteen = pieOf(16, five);
      expect(chartOf(withRow(sixteen, true, 3)).palette).toEqual(five);
      const twenty = pieOf(20, five);
      expect(chartOf(withRow(twenty, false, 3)).palette).toEqual(five);
      expect(chartOf(withRow(twenty, true, 3)).palette).toEqual(five);
    });

    it("keeps only the colours a pie's slices draw when a row is inserted or removed", () => {
      const pie = pieOf(4, ten);
      expect(chartOf(withRow(pie, true, 1)).palette).toEqual([
        ten[0],
        defaultAt(1),
        ...ten.slice(1, 4),
      ]);
      expect(chartOf(withRow(pie, false, 1)).palette).toEqual([ten[0], ten[2], ten[3]]);
    });

    it("drops a pie's palette when the slice that had its own colour is removed", () => {
      const pie = colour(pieOf(6), slice(5), "#C2603F");
      expect(chartOf(withRow(pie, false, 5))).not.toHaveProperty("palette");
    });

    it("leaves a bar chart's palette as is when a row is inserted", () => {
      const bar = deckWith({
        ...newStudioSlideChart("c1", "column"),
        chart: { ...newStudioSlideChart("c1", "column").chart!, palette: five },
      });
      expect(chartOf(withRow(bar, true, 1)).palette).toEqual(five);
    });

    it("refuses a slice colour on a chart that is not a pie", () => {
      const bar = deckWith(newStudioSlideChart("c1", "column"));
      expect(
        refusal(
          applyStudioSlidesCommand(
            bar,
            { type: "colour_chart", ...target, part: slice(1), color: "#C2603F" },
            studioSlidesDeckOnly,
          ),
        ),
      ).toBe("Only a pie chart's slices have colours of their own.");
    });
  });

  it("refuses data edits on a chart that shows another chart's data", () => {
    const { chart: _inline, ...box } = newStudioSlideChart("c2", "line");
    const pointer: StudioSlideChartElement = { ...box, chartId: "c1-chart" };
    const shared = deckWith(newStudioSlideChart("c1", "column"), pointer);
    expect(
      refusal(
        applyStudioSlidesCommand(
          shared,
          { ...cells(1, 1, [["9"]]), elementId: "c2" },
          studioSlidesDeckOnly,
        ),
      ),
    ).toBe("This chart shows another chart's data. Change that chart instead.");
  });

  it("compares chart data, not settings", () => {
    const chart = chartOf(deck);
    expect(sameStudioSlideChartData(chart, { ...chart, title: "Other" })).toBe(true);
    expect(
      sameStudioSlideChartData(
        chart,
        chartOf(
          applied(applyStudioSlidesCommand(deck, cells(1, 1, [["9"]]), studioSlidesDeckOnly)),
        ),
      ),
    ).toBe(false);
    expect(sameStudioSlideChartData(chart, undefined)).toBe(false);
  });
});

const manyCharts = (count: number): StudioSlidesDeck => ({
  ...deckWith(),
  slides: Array.from({ length: Math.ceil(count / 40) }, (_slide, s) => ({
    id: `s${s + 1}`,
    elements: Array.from({ length: Math.min(40, count - s * 40) }, (_element, e) =>
      newStudioSlideChart(`c${s}-${e}`, "column"),
    ),
  })),
});

describe("chart limits across the deck", () => {
  it("refuses a 65th chart, counting charts the document holds outside the deck", () => {
    const full = manyCharts(64);
    const add: StudioSlidesCommand = {
      type: "add_element",
      slideId: "s2",
      element: newStudioSlideChart("extra", "line"),
    };
    expect(refusal(applyStudioSlidesCommand(full, add, studioSlidesDeckOnly))).toBe(
      "A deck holds at most 64 charts.",
    );
    const outside = chartOf(deckWith(newStudioSlideChart("x", "line")), "x");
    const nearlyFull = manyCharts(63);
    expect(applyStudioSlidesCommand(nearlyFull, add, studioSlidesDeckOnly).ok).toBe(true);
    expect(refusal(applyStudioSlidesCommand(nearlyFull, add, { otherCharts: [outside] }))).toBe(
      "A deck holds at most 64 charts.",
    );
  });

  it("refuses data past what export draws, but still lets a full deck shrink", () => {
    // 64 charts of 200 rows and five series hold exactly the 64,000 points export draws.
    const big: StudioChartSpec = {
      id: "big",
      kind: "column",
      categories: Array.from({ length: 200 }, (_, i) => `r${i}`),
      series: Array.from({ length: 5 }, (_, i) => ({
        id: `series-${i + 1}`,
        name: `S${i + 1}`,
        values: Array.from({ length: 200 }, () => 1),
      })),
    };
    const deck = manyCharts(64);
    const filled: StudioSlidesDeck = {
      ...deck,
      slides: deck.slides.map((slide) => ({
        ...slide,
        elements: slide.elements.map((el) =>
          el.kind === "chart" ? { ...el, chart: { ...big, id: `${el.id}-chart` } } : el,
        ),
      })),
    };
    const first = filled.slides[0]!.elements[0]!;
    const at = { slideId: "s1", elementId: first.id } as const;
    expect(
      refusal(
        applyStudioSlidesCommand(
          filled,
          { type: "insert_chart_series", ...at, at: 5 },
          studioSlidesDeckOnly,
        ),
      ),
    ).toBe("This deck's charts hold as much data as they can. Remove some to add more.");
    expect(
      applyStudioSlidesCommand(
        filled,
        { type: "remove_chart_series", ...at, index: 0 },
        studioSlidesDeckOnly,
      ).ok,
    ).toBe(true);
  });
});

describe("counting a deck's chart load", () => {
  it("counts placements and data points as the export budget does", () => {
    const shared: StudioChartSpec = {
      id: "doc-chart",
      kind: "line",
      categories: ["a", "b", "c", "d", "e", "f"],
      series: [{ id: "s", name: "S", values: [1, 2] }],
    };
    const { chart: _inline, ...box } = newStudioSlideChart("p", "column");
    const pointing: StudioSlideChartElement = { ...box, chartId: "doc-chart" };
    const missing: StudioSlideChartElement = { ...pointing, id: "m", chartId: "gone" };
    const deck = deckWith(newStudioSlideChart("c1", "column"), pointing, missing);
    // Four points inline, six (its categories) for the document's chart, none for the missing one.
    expect(countStudioSlidesChartLoad(deck, [shared])).toEqual({ placements: 3, points: 10 });
    expect(checkStudioSlidesExportBudget(deck, [shared])).toEqual({ ok: true });

    const atBudget = manyCharts(studioMaxSlidesExportChartInstances);
    expect(countStudioSlidesChartLoad(atBudget, []).placements).toBe(
      studioMaxSlidesExportChartInstances,
    );
    expect(checkStudioSlidesExportBudget(atBudget, []).ok).toBe(true);
    const past = manyCharts(studioMaxSlidesExportChartInstances + 1);
    expect(countStudioSlidesChartLoad(past, []).placements).toBe(
      studioMaxSlidesExportChartInstances + 1,
    );
    expect(checkStudioSlidesExportBudget(past, []).ok).toBe(false);
  });
});
