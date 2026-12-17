import { assert, describe, it } from "@effect/vitest";
import {
  defaultStudioSlideTheme,
  renderStudioSlidesPrintHtml,
  type StudioChartSpec,
  studioSlideHeight,
  type StudioSlidesDeck,
  StudioSlidesPrintLimitError,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared";
import { Effect, Result } from "effect";
import { exportSlidesToPdfEffect } from "../src/main/studio/studioSlidesPdfExport.ts";
import { exportSlidesToPptxEffect } from "../src/main/studio/studioSlidesPptxExport.ts";
import { openSafeZip } from "../src/office/ooxmlZip.ts";

const tinyPngBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);
const fakePdfBytes = new Uint8Array(
  Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "utf8"),
);

describe("Studio slides export regression guards (PR 15 Stage D)", () => {
  it.effect(
    "preserves numeric zero vs null gaps in BOTH chart cache XML and embedded XLSX across all 7 chart kinds",
    () =>
      Effect.gen(function* () {
        const allKinds = ["column", "bar", "line", "area", "pie", "doughnut", "scatter"] as const;
        for (const kind of allKinds) {
          const spec: StudioChartSpec = {
            id: `z-${kind}`,
            kind,
            title: `Zero Test ${kind}`,
            categories: ["A", "B", "C"],
            ...(kind === "scatter" ? { xValues: [0, 1, 2] } : {}),
            series: [{ id: "s1", name: "S1", values: [2, 0, null] }],
          };
          const out = yield* exportSlidesToPptxEffect({
            title: `Zero ${kind}`,
            deck: {
              schemaVersion: studioSlidesSchemaVersion,
              width: studioSlideWidth,
              height: studioSlideHeight,
              theme: defaultStudioSlideTheme,
              slides: [
                {
                  id: "s1",
                  elements: [
                    {
                      id: "c1",
                      kind: "chart",
                      x: 40,
                      y: 40,
                      width: 600,
                      height: 360,
                      chartId: spec.id,
                    },
                  ],
                },
              ],
            },
            charts: [spec],
            resolvedAssets: {},
          });
          const zip = openSafeZip(out.bytes);
          const chartPath = Array.from(zip.entries.keys()).find((k) =>
            /^ppt\/charts\/chart\d+\.xml$/.test(k),
          );
          const xlsxPath = Array.from(zip.entries.keys()).find((k) =>
            /^ppt\/embeddings\/Microsoft_Excel_Worksheet\d+\.xlsx$/.test(k),
          );
          assert.isDefined(chartPath, `missing chart XML for ${kind}`);
          assert.isDefined(xlsxPath, `missing embedded xlsx for ${kind}`);
          const chartXml = yield* Effect.promise(() => zip.readEntryText(chartPath));
          assert.include(chartXml, '<c:pt idx="1"><c:v>0</c:v></c:pt>', `${kind} chart cache zero`);
          assert.include(chartXml, '<c:pt idx="2"><c:v></c:v></c:pt>', `${kind} chart cache null`);
          const xlsxBytes = yield* Effect.promise(() => zip.readEntryBytes(xlsxPath));
          const xlsxZip = openSafeZip(xlsxBytes);
          const sheetXml = yield* Effect.promise(() =>
            xlsxZip.readEntryText("xl/worksheets/sheet1.xml"),
          );
          assert.include(sheetXml, '<c r="B3"><v>0</v></c>', `${kind} xlsx zero`);
          assert.include(sheetXml, '<c r="B4"><v></v></c>', `${kind} xlsx null`);
        }
      }),
  );

  it.effect(
    "enforces pre-materialization expansion budgets on PDF and PPTX exports and keeps compact subtitled charts within bounds",
    () =>
      Effect.gen(function* () {
        // 1. 100-slide x 10-chart-ref deck fails fast BEFORE rendering HTML or instantiating PptxGenJS.
        const denseChart: StudioChartSpec = {
          id: "dense",
          kind: "line",
          categories: Array.from({ length: 200 }, (_c, i) => `C${i}`),
          series: Array.from({ length: 16 }, (_s, s) => ({
            id: `s${s}`,
            name: `S${s}`,
            values: Array.from({ length: 200 }, (_v, i) => i + s),
          })),
        };
        const bombDeck: StudioSlidesDeck = {
          schemaVersion: studioSlidesSchemaVersion,
          width: studioSlideWidth,
          height: studioSlideHeight,
          theme: defaultStudioSlideTheme,
          slides: Array.from({ length: 100 }, (_sl, sIdx) => ({
            id: `b-${sIdx}`,
            elements: Array.from({ length: 10 }, (_el, cIdx) => ({
              id: `c-${sIdx}-${cIdx}`,
              kind: "chart" as const,
              x: 20,
              y: 20,
              width: 400,
              height: 200,
              chartId: denseChart.id,
            })),
          })),
        };
        const pdfBomb = yield* Effect.result(
          exportSlidesToPdfEffect({
            title: "Bomb",
            file: { fileId: "f-bomb" },
            version: { versionId: "v1", versionNumber: 1, sha256: "a".repeat(64) },
            deck: bombDeck,
            charts: [denseChart],
            resolvedAssets: {},
            printer: async () => fakePdfBytes,
          }),
        );
        assert.isTrue(Result.isFailure(pdfBomb) && pdfBomb.failure.code === "limit_exceeded");
        const pptxBomb = yield* Effect.result(
          exportSlidesToPptxEffect({
            title: "Bomb",
            deck: bombDeck,
            charts: [denseChart],
            resolvedAssets: {},
          }),
        );
        assert.isTrue(Result.isFailure(pptxBomb) && pptxBomb.failure.code === "limit_exceeded");

        // 2. Incremental `maxBytes` guard throws before joining oversized HTML.
        assert.throws(
          () =>
            renderStudioSlidesPrintHtml({
              title: "Tiny Cap",
              deck: {
                schemaVersion: studioSlidesSchemaVersion,
                width: studioSlideWidth,
                height: studioSlideHeight,
                theme: defaultStudioSlideTheme,
                slides: [{ id: "s1", elements: [] }],
              },
              charts: [],
              resolvedAssets: {},
              maxBytes: 128,
            }),
          StudioSlidesPrintLimitError,
        );

        // 3. Repeated large raster asset >32 MiB fails fast before instantiating PptxGenJS.
        const hugePng = Buffer.alloc(1024 * 1024, 0x42);
        tinyPngBytes.copy(hugePng, 0);
        const hugeMediaDeck: StudioSlidesDeck = {
          schemaVersion: studioSlidesSchemaVersion,
          width: studioSlideWidth,
          height: studioSlideHeight,
          theme: defaultStudioSlideTheme,
          slides: Array.from({ length: 34 }, (_, idx) => ({
            id: `m-${idx}`,
            background: { assetId: "big-bg" },
            elements: [],
          })),
        };
        const mediaCapErr = yield* Effect.result(
          exportSlidesToPptxEffect({
            title: "Media Cap",
            deck: hugeMediaDeck,
            charts: [],
            resolvedAssets: {
              "big-bg": {
                dataUrl: `data:image/png;base64,${hugePng.toString("base64")}`,
                mimeType: "image/png",
              },
            },
          }),
        );
        assert.isTrue(
          Result.isFailure(mediaCapErr) && mediaCapErr.failure.code === "limit_exceeded",
        );

        // 4. Compact 40px chart with subtitle does not grow beyond its saved 40px height.
        const compactChart: StudioChartSpec = {
          id: "compact",
          kind: "column",
          title: "Tiny",
          subtitle: "Sub",
          categories: ["A"],
          series: [{ id: "s1", name: "S1", values: [1] }],
        };
        const compactOut = yield* exportSlidesToPptxEffect({
          title: "Compact Chart",
          deck: {
            schemaVersion: studioSlidesSchemaVersion,
            width: studioSlideWidth,
            height: studioSlideHeight,
            theme: defaultStudioSlideTheme,
            slides: [
              {
                id: "s1",
                elements: [
                  {
                    id: "c-compact",
                    kind: "chart",
                    x: 40,
                    y: 40,
                    width: 200,
                    height: 40,
                    chartId: compactChart.id,
                  },
                ],
              },
            ],
          },
          charts: [compactChart],
          resolvedAssets: {},
        });
        const compactZip = openSafeZip(compactOut.bytes);
        const slideXml = yield* Effect.promise(() =>
          compactZip.readEntryText("ppt/slides/slide1.xml"),
        );
        // 40px = 0.4167in * 914400 = 381030 EMU (must NOT grow to 56px = 533400 EMU).
        assert.notInclude(slideXml, "Sub");
        assert.include(slideXml, 'cy="381030"');
      }),
  );
});
