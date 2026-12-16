import { assert, describe, it } from "@effect/vitest";
import {
  defaultStudioSlideTheme,
  extractSlidesDeckFromEnvelope,
  hashStudioSlide,
  replaceSlideInDeck,
  type StudioChartSpec,
  studioDocumentSchemaVersion,
  studioMaxDocumentCharts,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared";
import { Effect } from "effect";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA, scopeB } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

// Minimal valid 1x1 transparent PNG bytes.
const tinyPngBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

const revenueChart: StudioChartSpec = {
  id: "q4-revenue-chart",
  kind: "column",
  title: "Quarterly Revenue",
  categories: ["Q1", "Q2", "Q3", "Q4"],
  series: [
    { id: "actual", name: "Actual", values: [120, 185, 210, 260] },
    { id: "plan", name: "Plan", values: [110, 170, 195, 245] },
  ],
  valueAxis: { format: "currency", unit: "$" },
  legendPosition: "bottom",
  showDataLabels: true,
};

const makeFiveSlideDeck = (assetId: string): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    {
      id: "slide-1",
      title: "Executive Summary",
      notes: "Introduce the quarterly review.",
      elements: [
        {
          id: "el-s1-title",
          kind: "text",
          x: 64,
          y: 64,
          width: 1152,
          height: 88,
          text: "Q4 Operating Review",
          fontSize: 44,
          fontWeight: "bold",
        },
        {
          id: "el-s1-bullets",
          kind: "text",
          x: 64,
          y: 184,
          width: 1152,
          height: 400,
          text: "Highlights:",
          bullets: [
            "Revenue reached $260M in Q4.",
            "All desktop workspaces stayed isolated on SQLite.",
          ],
          fontSize: 22,
        },
      ],
    },
    {
      id: "slide-2",
      title: "Brand & Architecture",
      notes: "Show the local PNG asset and shape badge.",
      elements: [
        {
          id: "el-s2-pill",
          kind: "shape",
          shape: "pill",
          x: 64,
          y: 48,
          width: 240,
          height: 44,
          fill: "#5b6b8c",
          label: { text: "LOCAL ASSET", color: "#ffffff", fontSize: 14, fontWeight: "semibold" },
        },
        {
          id: "el-s2-img",
          kind: "image",
          x: 64,
          y: 120,
          width: 640,
          height: 480,
          assetId,
          fit: "contain",
          alt: "Workspace logo",
        },
      ],
    },
    {
      id: "slide-3",
      title: "Regional Table",
      notes: "Slide 3 original notes.",
      elements: [
        {
          id: "el-s3-table",
          kind: "table",
          x: 64,
          y: 120,
          width: 1152,
          height: 360,
          headerRow: true,
          rows: [
            ["Region", "Q3", "Q4"],
            ["North America", "$110M", "$142M"],
            ["Europe", "$64M", "$78M"],
          ],
        },
      ],
    },
    {
      id: "slide-4",
      title: "Revenue Chart",
      notes: "Vector chart backed by StudioChartSpec.",
      elements: [
        {
          id: "el-s4-chart",
          kind: "chart",
          x: 80,
          y: 80,
          width: 1120,
          height: 540,
          chartId: revenueChart.id,
        },
      ],
    },
    {
      id: "slide-5",
      title: "Overflow Check Slide",
      notes: "Includes a deliberately tight text box to surface overflow diagnostics.",
      elements: [
        {
          id: "el-s5-tight-text",
          kind: "text",
          x: 64,
          y: 80,
          width: 260,
          height: 56,
          fontSize: 22,
          text: "This long note intentionally wraps across multiple lines inside a compact box so preview overflow diagnostics are emitted.",
        },
      ],
    },
  ],
});

describe("Studio Native Slides Main Operations & Scoped Preview (#386)", () => {
  it.effect(
    "creates a 5-slide deck, patches only slide 3 preserving untouched hashes, rejects malformed/unauthorized edits preserving v2, and resolves scoped PNG preview assets without host paths",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        const externalDir = makeTempDir("zeke-slides-assets-");
        const scopeAPng = path.join(externalDir, "diagram-a.png");
        const scopeBPng = path.join(externalDir, "diagram-b.png");
        writeFileSync(scopeAPng, tinyPngBytes);
        writeFileSync(scopeBPng, tinyPngBytes);

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          // Import a real PNG in scopeA and a cross-scope PNG in scopeB.
          const impA = yield* studio.importAttachments({ chatId: null, filePaths: [scopeAPng] });
          assert.isTrue(impA.ok);
          if (!impA.ok) return;
          const assetFileIdA = impA.data[0]!.fileId!;

          yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
          const impB = yield* studio.importAttachments({ chatId: null, filePaths: [scopeBPng] });
          assert.isTrue(impB.ok);
          if (!impB.ok) return;
          const crossScopeFileId = impB.data[0]!.fileId!;

          yield* harness.selectWorkspace(scopeA.accountId, scopeA.workspaceId);

          // 1. Omitting `body.deck` synthesizes a clean valid 1-slide title deck.
          const synthesized = yield* studio.createDocument({
            kind: "slides",
            title: "Quick Kickoff",
          });
          assert.isTrue(synthesized.ok);
          if (!synthesized.ok) return;
          const synthDeck = extractSlidesDeckFromEnvelope(synthesized.data.document);
          assert.isNotNull(synthDeck);
          assert.strictEqual(synthDeck.slides.length, 1);
          assert.strictEqual(synthDeck.slides[0]!.title, "Quick Kickoff");

          // 2. Create the 5-slide fixture with local PNG asset + chart -> v1.
          const initialDeck = makeFiveSlideDeck("asset-diagram-a");
          const v1Hashes = initialDeck.slides.map(hashStudioSlide);

          const created = yield* studio.createDocument({
            kind: "slides",
            title: "Q4 Board Deck",
            initialDocument: {
              schemaVersion: 1,
              kind: "slides",
              docId: "q4-board-deck",
              title: "Q4 Board Deck",
              elements: [],
              assets: [
                {
                  assetId: "asset-diagram-a",
                  libraryFileId: assetFileIdA,
                  mimeType: "image/png",
                },
              ],
              charts: [revenueChart],
              metadata: { quarter: "Q4" },
              body: { deck: initialDeck },
            },
          });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          assert.strictEqual(created.data.version.versionNumber, 1);
          const fileId = created.data.file.fileId;
          const v1VersionId = created.data.version.versionId;

          // 3. Patch ONLY slide 3 -> v2, verifying slides 1, 2, 4, 5 hashes are byte-identical.
          const updatedDeck = replaceSlideInDeck(initialDeck, "slide-3", (slide) => ({
            ...slide,
            title: "Regional Table (Updated)",
            notes: "Slide 3 updated with final Europe revenue.",
          }));
          const patched = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: v1VersionId,
            expectedBaseVersionNumber: 1,
            ops: [{ op: "replace_body", body: { deck: updatedDeck } }],
          });
          assert.isTrue(patched.ok);
          if (!patched.ok) return;
          assert.strictEqual(patched.data.version.versionNumber, 2);

          const v2Deck = extractSlidesDeckFromEnvelope(patched.data.document);
          assert.isNotNull(v2Deck);
          const v2Hashes = v2Deck.slides.map(hashStudioSlide);
          assert.strictEqual(v2Hashes[0], v1Hashes[0]);
          assert.strictEqual(v2Hashes[1], v1Hashes[1]);
          assert.notStrictEqual(v2Hashes[2], v1Hashes[2]);
          assert.strictEqual(v2Hashes[3], v1Hashes[3]);
          assert.strictEqual(v2Hashes[4], v1Hashes[4]);
          assert.strictEqual(v2Deck.slides[2]!.title, "Regional Table (Updated)");

          // Capture v2 on-disk bytes and version metadata to assert strict preservation.
          const currentPath = path.join(
            dirs.scopeDir(scopeA),
            ...patched.data.file.storagePath.split("/"),
          );
          const v2DiskBytes = readFileSync(currentPath, "utf8");
          const v2VersionId = patched.data.version.versionId;

          const assertV2Preserved = Effect.gen(function* () {
            const versions = yield* store.listLibraryFileVersions(scopeA, fileId);
            assert.strictEqual(versions.length, 2);
            assert.strictEqual(versions[0]!.versionId, v2VersionId);
            assert.strictEqual(versions[0]!.versionNumber, 2);
            assert.strictEqual(readFileSync(currentPath, "utf8"), v2DiskBytes);
          });

          // 4. Reject malformed/unauthorized edits and verify v2 is strictly preserved:
          // 4a. Duplicate slide ID -> invalid_payload
          const dupSlidePatch = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: v2VersionId,
            ops: [
              {
                op: "replace_body",
                body: {
                  deck: {
                    ...updatedDeck,
                    slides: [updatedDeck.slides[0]!, { ...updatedDeck.slides[1]!, id: "slide-1" }],
                  },
                },
              },
            ],
          });
          assert.isFalse(dupSlidePatch.ok);
          if (!dupSlidePatch.ok) {
            assert.strictEqual(dupSlidePatch.error, "invalid_payload");
          }
          yield* assertV2Preserved;

          // 4b. Undeclared image assetId -> unauthorized_asset
          const undeclaredAssetPatch = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: v2VersionId,
            ops: [
              {
                op: "replace_body",
                body: {
                  deck: replaceSlideInDeck(updatedDeck, "slide-2", (s) => ({
                    ...s,
                    elements: [
                      {
                        id: "el-bad-img",
                        kind: "image",
                        x: 40,
                        y: 40,
                        width: 200,
                        height: 200,
                        assetId: "missing-asset-id",
                      },
                    ],
                  })),
                },
              },
            ],
          });
          assert.isFalse(undeclaredAssetPatch.ok);
          if (!undeclaredAssetPatch.ok) {
            assert.strictEqual(undeclaredAssetPatch.error, "unauthorized_asset");
          }
          yield* assertV2Preserved;

          // 4c. Cross-scope image asset -> unauthorized_asset
          const crossScopePatch = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: v2VersionId,
            ops: [
              {
                op: "upsert_asset",
                asset: { assetId: "cross-asset", libraryFileId: crossScopeFileId },
              },
            ],
          });
          assert.isFalse(crossScopePatch.ok);
          if (!crossScopePatch.ok) {
            assert.strictEqual(crossScopePatch.error, "unauthorized_asset");
          }
          yield* assertV2Preserved;

          // 4d. Host path inside slide -> unauthorized_asset
          const hostPathPatch = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: v2VersionId,
            ops: [
              {
                op: "replace_body",
                body: {
                  deck: replaceSlideInDeck(updatedDeck, "slide-2", (s) => ({
                    ...s,
                    elements: [
                      {
                        id: "el-host-img",
                        kind: "image",
                        x: 40,
                        y: 40,
                        width: 200,
                        height: 200,
                        assetId: "/etc/passwd",
                      },
                    ],
                  })),
                },
              },
            ],
          });
          assert.isFalse(hostPathPatch.ok);
          if (!hostPathPatch.ok) {
            assert.strictEqual(hostPathPatch.error, "unauthorized_asset");
          }
          yield* assertV2Preserved;

          // 4e. Broken inline chart spec -> invalid_payload
          const brokenChartPatch = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: v2VersionId,
            ops: [
              {
                op: "replace_body",
                body: {
                  deck: replaceSlideInDeck(updatedDeck, "slide-4", (s) => ({
                    ...s,
                    elements: [
                      {
                        id: "el-broken-chart",
                        kind: "chart",
                        x: 80,
                        y: 80,
                        width: 640,
                        height: 360,
                        chart: {
                          ...revenueChart,
                          id: "broken-inline-chart",
                          series: [],
                        },
                      },
                    ],
                  })),
                },
              },
            ],
          });
          assert.isFalse(brokenChartPatch.ok);
          if (!brokenChartPatch.ok) {
            assert.strictEqual(brokenChartPatch.error, "invalid_payload");
          }
          yield* assertV2Preserved;

          // 4f. Inline slide charts + doc.charts > 64 -> limit_exceeded
          const tooManyChartsPatch = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: v2VersionId,
            ops: [
              {
                op: "replace_body",
                body: {
                  deck: replaceSlideInDeck(updatedDeck, "slide-4", (s) => ({
                    ...s,
                    elements: Array.from({ length: studioMaxDocumentCharts }, (_, i) => ({
                      id: `el-c-${i}`,
                      kind: "chart" as const,
                      x: 10,
                      y: 10,
                      width: 200,
                      height: 150,
                      chart: { ...revenueChart, id: `inline-slide-chart-${i}` },
                    })),
                  })),
                },
              },
            ],
          });
          assert.isFalse(tooManyChartsPatch.ok);
          if (!tooManyChartsPatch.ok) {
            assert.strictEqual(tooManyChartsPatch.error, "limit_exceeded");
          }
          yield* assertV2Preserved;

          // 5. Read preview via `studio.readLibraryFilePreview` -> kind: "slides", resolved data URL, charts, overflow.
          const preview = yield* studio.readLibraryFilePreview({
            fileId,
            expectedScope: scopeA,
          });
          assert.isTrue(preview.ok);
          if (!preview.ok) return;
          assert.strictEqual(preview.data.kind, "slides");
          if (preview.data.kind !== "slides") return;

          assert.isTrue(preview.data.isLatest);
          assert.strictEqual(preview.data.version?.versionNumber, 2);
          assert.strictEqual(preview.data.deck.slides.length, 5);
          assert.strictEqual(preview.data.charts.length, 1);
          assert.strictEqual(preview.data.charts[0]!.id, revenueChart.id);

          const resolvedImg = preview.data.resolvedAssets["asset-diagram-a"];
          assert.isDefined(resolvedImg);
          assert.strictEqual(resolvedImg.mimeType, "image/png");
          assert.strictEqual(
            resolvedImg.dataUrl,
            `data:image/png;base64,${tinyPngBytes.toString("base64")}`,
          );
          // Zero raw host paths anywhere in serialized preview payload.
          const serializedPreview = JSON.stringify({
            deck: preview.data.deck,
            resolvedAssets: preview.data.resolvedAssets,
            overflowIssues: preview.data.overflowIssues,
          });
          assert.isFalse(serializedPreview.includes(harness.studioRoot));
          assert.isFalse(serializedPreview.includes(externalDir));

          // Overflow diagnostic reported for slide-5 tight text box.
          assert.isTrue(
            preview.data.overflowIssues.some(
              (issue) =>
                issue.slideId === "slide-5" &&
                issue.elementId === "el-s5-tight-text" &&
                issue.kind === "text_overflow",
            ),
          );

          // 6. Malformed `.slides.json` degrades gracefully to `kind: "text"` with calm notice.
          const brokenSlidesPath = path.join(externalDir, "corrupt.slides.json");
          writeFileSync(brokenSlidesPath, "{ not valid json", "utf8");
          const impBroken = yield* studio.importAttachments({
            chatId: null,
            filePaths: [brokenSlidesPath],
          });
          assert.isTrue(impBroken.ok);
          if (!impBroken.ok) return;
          const brokenPreview = yield* studio.readLibraryFilePreview({
            fileId: impBroken.data[0]!.fileId!,
            expectedScope: scopeA,
          });
          assert.isTrue(brokenPreview.ok);
          if (!brokenPreview.ok) return;
          assert.strictEqual(brokenPreview.data.kind, "text");
          if (brokenPreview.data.kind !== "slides") {
            assert.isDefined(brokenPreview.data.notice);
            assert.include(brokenPreview.data.notice, "not valid JSON");
          }

          // 7. Inline slide chart SVG export, envelope element chart + cross-slide inline chart preview,
          //    and magic-byte sniffing rejection of SVG disguised as .png.
          const fakePngPath = path.join(externalDir, "disguised-svg.png");
          writeFileSync(fakePngPath, "<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>");
          const impFakePng = yield* studio.importAttachments({
            chatId: null,
            filePaths: [fakePngPath],
          });
          assert.isTrue(impFakePng.ok);
          if (!impFakePng.ok) return;
          const fakePngFileId = impFakePng.data[0]!.fileId!;

          const inlineSlideChart: StudioChartSpec = {
            ...revenueChart,
            id: "chart-inline-only",
            title: "Inline Margin",
          };
          const envElementChart: StudioChartSpec = {
            ...revenueChart,
            id: "chart-env-element",
            title: "Envelope Element Chart",
          };
          const createdInline = yield* studio.createDocument({
            kind: "slides",
            title: "Inline Chart & Sniff Deck",
            relativePath: "inline-sniff.slides.json",
            initialDocument: {
              schemaVersion: studioDocumentSchemaVersion,
              kind: "slides",
              docId: "deck-inline-sniff",
              title: "Inline Chart & Sniff Deck",
              charts: [],
              metadata: {},
              assets: [
                { assetId: "asset-fake-png", libraryFileId: fakePngFileId, mimeType: "image/png" },
              ],
              elements: [{ id: "env-chart-el", kind: "chart", chart: envElementChart }],
              body: {
                deck: {
                  schemaVersion: studioSlidesSchemaVersion,
                  width: studioSlideWidth,
                  height: studioSlideHeight,
                  slides: [
                    {
                      id: "slide-a",
                      elements: [
                        {
                          id: "el-inline",
                          kind: "chart",
                          x: 40,
                          y: 40,
                          width: 560,
                          height: 320,
                          chart: inlineSlideChart,
                        },
                        {
                          id: "el-fake-img",
                          kind: "image",
                          x: 640,
                          y: 40,
                          width: 400,
                          height: 280,
                          assetId: "asset-fake-png",
                        },
                      ],
                    },
                    {
                      id: "slide-b",
                      elements: [
                        {
                          id: "el-cross-ref-inline",
                          kind: "chart",
                          x: 40,
                          y: 40,
                          width: 560,
                          height: 320,
                          chartId: inlineSlideChart.id,
                        },
                        {
                          id: "el-ref-env-el-chart",
                          kind: "chart",
                          x: 640,
                          y: 40,
                          width: 560,
                          height: 320,
                          chartId: envElementChart.id,
                        },
                      ],
                    },
                  ],
                },
              },
            },
          });
          assert.isTrue(createdInline.ok);
          if (!createdInline.ok) return;

          // Inline slide chart exports to SVG cleanly.
          const inlineSvgExport = yield* studio.exportDocument({
            fileId: createdInline.data.file.fileId,
            format: "svg",
            chartId: inlineSlideChart.id,
          });
          assert.isTrue(inlineSvgExport.ok);
          if (inlineSvgExport.ok) {
            assert.strictEqual(inlineSvgExport.data.mimeType, "image/svg+xml");
            assert.include(inlineSvgExport.data.contentUtf8 ?? "", "<svg");
            assert.include(inlineSvgExport.data.contentUtf8 ?? "", "Inline Margin");
          }

          // Preview includes envelope.elements[*].chart + inline slide chart,
          // and skips the SVG-disguised-as-PNG asset after magic-byte sniffing.
          const inlinePreview = yield* studio.readLibraryFilePreview({
            fileId: createdInline.data.file.fileId,
            expectedScope: scopeA,
          });
          assert.isTrue(inlinePreview.ok);
          if (!inlinePreview.ok || inlinePreview.data.kind !== "slides") return;
          const previewChartIds = inlinePreview.data.charts.map((c) => c.id);
          assert.include(previewChartIds, envElementChart.id);
          assert.include(previewChartIds, inlineSlideChart.id);
          assert.isUndefined(inlinePreview.data.resolvedAssets["asset-fake-png"]);

          // 8. Imported `.slides.json` exceeding combined `studioMaxDocumentCharts` across
          //    envelope.charts + envelope.elements + inline slide charts falls back to text.
          const oversizedChartsPath = path.join(externalDir, "too-many-charts.slides.json");
          const topCharts = Array.from({ length: 40 }, (_, i) => ({
            ...revenueChart,
            id: `top-chart-${i}`,
          }));
          const inlineElements = Array.from({ length: studioMaxDocumentCharts - 39 }, (_, i) => ({
            id: `el-inline-chart-${i}`,
            kind: "chart" as const,
            x: 40,
            y: 40,
            width: 300,
            height: 200,
            chart: { ...revenueChart, id: `inline-chart-${i}` },
          }));
          writeFileSync(
            oversizedChartsPath,
            JSON.stringify({
              schemaVersion: studioDocumentSchemaVersion,
              kind: "slides",
              docId: "deck-too-many-charts",
              title: "Too Many Charts",
              elements: [],
              assets: [],
              charts: topCharts,
              metadata: {},
              body: {
                deck: {
                  schemaVersion: studioSlidesSchemaVersion,
                  width: studioSlideWidth,
                  height: studioSlideHeight,
                  slides: [{ id: "slide-overload", elements: inlineElements }],
                },
              },
            }),
            "utf8",
          );
          const impTooMany = yield* studio.importAttachments({
            chatId: null,
            filePaths: [oversizedChartsPath],
          });
          assert.isTrue(impTooMany.ok);
          if (!impTooMany.ok) return;
          const tooManyPreview = yield* studio.readLibraryFilePreview({
            fileId: impTooMany.data[0]!.fileId!,
            expectedScope: scopeA,
          });
          assert.isTrue(tooManyPreview.ok);
          if (!tooManyPreview.ok) return;
          assert.strictEqual(tooManyPreview.data.kind, "text");
          if (tooManyPreview.data.kind !== "slides") {
            assert.include(tooManyPreview.data.notice ?? "", "chart limits");
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
