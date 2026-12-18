import { assert, describe, it } from "@effect/vitest";
import {
  defaultStudioSlideTheme,
  renderStudioSlideSvg,
  type StudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import {
  newStudioSlideChart,
  type StudioSlideChartPickerKind,
} from "@zeke/shared/studioSlidesCharts";
import {
  applyStudioSlidesCommands,
  type StudioSlidesCommand,
  studioSlidesDeckOnly,
} from "@zeke/shared/studioSlidesCommands";
import { Effect } from "effect";
import { exportSlidesToPptxEffect } from "../src/main/studio/studioSlidesPptxExport.ts";
import { openSafeZip } from "../src/office/ooxmlZip.ts";
import { chartEntriesInOrder } from "./studioSlidesFixtures.ts";

const target = { slideId: "s1", elementId: "c1" } as const;

/**
 * A chart made in the editor: data pasted with its header row, a value typed,
 * a title, value labels and a colour. A pie keeps one series.
 */
const editedDeck = (kind: StudioSlideChartPickerKind): StudioSlidesDeck => {
  const pie = kind === "pie";
  const commands: ReadonlyArray<StudioSlidesCommand> = [
    {
      type: "edit_chart_cells",
      ...target,
      row: 0,
      column: 0,
      cells: pie
        ? [
            ["Quarter", "Revenue"],
            ["Q1", "2.1"],
            ["Q2", "2.4"],
            ["Q3", "2.6"],
          ]
        : [
            ["Quarter", "Revenue", "Cost"],
            ["Q1", "2.1", "1.2"],
            ["Q2", "2.4", "1.4"],
            ["Q3", "2.6", "1.5"],
          ],
      fit: true,
    },
    { type: "edit_chart_cells", ...target, row: 3, column: 1, cells: [["2.75"]] },
    {
      type: "format_chart",
      ...target,
      changes: { title: "Revenue by quarter, $M", showDataLabels: true },
    },
    {
      type: "colour_chart",
      ...target,
      part: pie ? { kind: "slice", index: 0 } : { kind: "series", seriesId: "series-1" },
      color: "#C2603F",
    },
  ];
  const result = applyStudioSlidesCommands(
    {
      schemaVersion: 2,
      width: 1280,
      height: 720,
      theme: defaultStudioSlideTheme,
      slides: [{ id: "s1", elements: [newStudioSlideChart("c1", kind)] }],
    },
    commands,
    studioSlidesDeckOnly,
  );
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.deck;
};

const kinds = [
  { kind: "column", ooxml: "c:barChart" },
  { kind: "line", ooxml: "c:lineChart" },
  { kind: "area", ooxml: "c:areaChart" },
  { kind: "pie", ooxml: "c:pieChart" },
] as const;

describe("a chart made in the editor", () => {
  for (const { kind, ooxml } of kinds) {
    it(`draws a ${kind} chart's data in the slide SVG that PDF prints`, () => {
      const deck = editedDeck(kind);
      const svg = renderStudioSlideSvg({
        slide: deck.slides[0]!,
        theme: deck.theme,
        charts: [],
        resolvedAssets: {},
        slideIndex: 0,
      });
      assert.include(svg, `data-chart-kind="${kind}"`);
      for (const value of ["2.1", "2.4", "2.75"]) {
        assert.include(svg, `data-value="${value}"`);
      }
      assert.include(svg, "Revenue by quarter, $M");
      assert.include(svg.toLowerCase(), "#c2603f");
    });

    it.effect(`exports a ${kind} chart to PowerPoint as a native chart with the same data`, () =>
      Effect.gen(function* () {
        const exported = yield* exportSlidesToPptxEffect({
          title: "Charts",
          deck: editedDeck(kind),
          charts: [],
          resolvedAssets: {},
        });
        const zip = openSafeZip(exported.bytes);
        const entries = [...zip.entries.keys()];
        // PptxGenJS numbers charts across the process, so the chart is found by order.
        const charts = chartEntriesInOrder(entries);
        assert.lengthOf(charts, 1);
        const chartXml = yield* Effect.promise(() => zip.readEntryText(charts[0]!));
        assert.include(chartXml, `<${ooxml}>`);
        assert.include(chartXml, "Revenue by quarter, $M");
        assert.include(chartXml, "<c:v>Revenue</c:v>");
        for (const label of ["Q1", "Q2", "Q3"]) {
          assert.include(chartXml, `<c:v>${label}</c:v>`);
        }
        for (const value of ["2.1", "2.4", "2.75"]) {
          assert.include(chartXml, `<c:v>${value}</c:v>`);
        }
        if (kind !== "pie") {
          assert.include(chartXml, "<c:v>Cost</c:v>");
          assert.include(chartXml, "<c:v>1.5</c:v>");
        }
        assert.include(chartXml, '<c:showVal val="1"/>');
        assert.include(chartXml, '<a:srgbClr val="C2603F"');

        // The chart's own workbook holds the same data, so PowerPoint edits it.
        const workbook = entries.find((name) =>
          /^ppt\/embeddings\/Microsoft_Excel_Worksheet\d+\.xlsx$/.test(name),
        );
        assert.isDefined(workbook);
        const xlsx = openSafeZip(yield* Effect.promise(() => zip.readEntryBytes(workbook)));
        const sheet = yield* Effect.promise(() => xlsx.readEntryText("xl/worksheets/sheet1.xml"));
        const strings = yield* Effect.promise(() => xlsx.readEntryText("xl/sharedStrings.xml"));
        for (const value of ["2.1", "2.4", "2.75"]) {
          assert.include(sheet, `<v>${value}</v>`);
        }
        for (const label of ["Revenue", "Q1", "Q2", "Q3"]) {
          assert.include(strings, `<t>${label}</t>`);
        }
      }),
    );
  }
});
