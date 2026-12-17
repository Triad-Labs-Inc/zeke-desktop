import { assert, describe, it } from "@effect/vitest";
import {
  defaultStudioSlideTheme,
  formatStudioCompanionPdfMarker,
  replaceSlideInDeck,
  type StudioChartSpec,
  type StudioCompanionPdfProvenance,
  studioDocumentSchemaVersion,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared";
import { Effect } from "effect";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import {
  exportSlidesToPdfEffect,
  isAllowedSlidesPrintRequestUrl,
  readVerifiedCompanionPdfAsync,
  sha256HexBytes,
  studioSlidesPrintProtocolScheme,
  type StudioSlidesPdfPrintRequest,
  verifyCompanionPdfManifestAndBytes,
  writeVerifiedCompanionPdfAsync,
} from "../src/main/studio/studioSlidesPdfExport.ts";
import { exportSlidesToPptxEffect } from "../src/main/studio/studioSlidesPptxExport.ts";
import { openSafeZip } from "../src/office/ooxmlZip.ts";
import { parsePptxDeck } from "../src/office/parsePptx.ts";
import { parseSafeXml } from "../src/office/safeXml.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

// Minimal valid 1x1 PNG raster bytes.
const tinyPngBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

// Minimal valid PDF header bytes for deterministic unit testing of the print pipeline.
const fakePdfBytes = new TextEncoder().encode(
  "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n",
);

const allSevenCharts: ReadonlyArray<StudioChartSpec> = [
  {
    id: "chart-column",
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
  },
  {
    id: "chart-bar",
    kind: "bar",
    title: "Regional Bookings",
    categories: ["NA", "EMEA", "APAC"],
    series: [{ id: "bookings", name: "Bookings", values: [142, 78, 40] }],
    stacked: false,
  },
  {
    id: "chart-line",
    kind: "line",
    title: "Latency Trend",
    categories: ["Jan", "Feb", "Mar", "Apr"],
    series: [{ id: "p50", name: "p50 ms", values: [22, 18, null, 11] }],
  },
  {
    id: "chart-area",
    kind: "area",
    title: "Active Workspaces",
    categories: ["W1", "W2", "W3"],
    series: [{ id: "ws", name: "Workspaces", values: [15, 28, 42] }],
  },
  {
    id: "chart-pie",
    kind: "pie",
    title: "Plan Mix",
    categories: ["Team", "Enterprise", "Self-Hosted"],
    series: [{ id: "mix", name: "Share", values: [45, 35, 20] }],
  },
  {
    id: "chart-doughnut",
    kind: "doughnut",
    title: "Storage Usage",
    categories: ["Files", "Docs", "Cache"],
    series: [{ id: "storage", name: "GB", values: [60, 25, 15] }],
  },
  {
    id: "chart-scatter",
    kind: "scatter",
    title: "Latency vs Size",
    categories: ["A", "B", "C", "D"],
    xValues: [10, 25, 50, 100],
    series: [{ id: "runs", name: "Runs", values: [4, 9, 14, 21] }],
  },
];

const makeExportDeck = (pngAssetId: string, fakeSvgAssetId: string): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    {
      id: "slide-1",
      title: "Executive Summary",
      notes: "Walk the board through Q4 revenue and regional highlights.",
      elements: [
        {
          id: "s1-title",
          kind: "text",
          x: 64,
          y: 48,
          width: 1152,
          height: 80,
          text: "Q4 Operating Review",
          fontSize: 44,
          fontWeight: "bold",
        },
        {
          id: "s1-bullets",
          kind: "text",
          x: 64,
          y: 150,
          width: 600,
          height: 360,
          text: "Highlights:",
          bullets: [
            "Revenue reached $260M in Q4.",
            "All desktop workspaces stayed strictly isolated.",
          ],
          fontSize: 20,
          backgroundColor: "#f7f6f3",
          borderColor: "#e9e9e7",
          borderRadius: 10,
        },
        {
          id: "s1-badge",
          kind: "shape",
          shape: "pill",
          x: 700,
          y: 150,
          width: 240,
          height: 48,
          fill: "#5b6b8c",
          label: {
            text: "VERIFIED EXPORT",
            color: "#ffffff",
            fontSize: 14,
            fontWeight: "semibold",
          },
        },
        {
          id: "s1-img",
          kind: "image",
          x: 700,
          y: 220,
          width: 320,
          height: 200,
          assetId: pngAssetId,
          fit: "contain",
          alt: "Architecture diagram",
        },
        {
          id: "s1-fake-svg",
          kind: "image",
          x: 700,
          y: 440,
          width: 320,
          height: 120,
          assetId: fakeSvgAssetId,
          alt: "Disguised SVG",
        },
      ],
    },
    {
      id: "slide-2",
      title: "Regional Table & Column Chart",
      notes: "Highlight North America growth ($142M) and Q4 beat vs Plan.",
      elements: [
        {
          id: "s2-table",
          kind: "table",
          x: 48,
          y: 80,
          width: 540,
          height: 300,
          headerRow: true,
          columnWidths: [2, 1, 1],
          rows: [
            ["Region", "Q3", "Q4"],
            ["North America", "$110M", "$142M"],
            ["Europe", "$64M", "$78M"],
          ],
        },
        {
          id: "s2-chart-col",
          kind: "chart",
          x: 620,
          y: 80,
          width: 610,
          height: 520,
          chartId: "chart-column",
        },
      ],
    },
    {
      id: "slide-3",
      title: "All Remaining Chart Kinds",
      notes: "Verify bar, line, area, pie, doughnut, and scatter charts export natively.",
      elements: [
        {
          id: "s3-bar",
          kind: "chart",
          x: 32,
          y: 32,
          width: 390,
          height: 310,
          chartId: "chart-bar",
        },
        {
          id: "s3-line",
          kind: "chart",
          x: 445,
          y: 32,
          width: 390,
          height: 310,
          chartId: "chart-line",
        },
        {
          id: "s3-area",
          kind: "chart",
          x: 858,
          y: 32,
          width: 390,
          height: 310,
          chartId: "chart-area",
        },
        {
          id: "s3-pie",
          kind: "chart",
          x: 32,
          y: 376,
          width: 390,
          height: 310,
          chartId: "chart-pie",
        },
        {
          id: "s3-doughnut",
          kind: "chart",
          x: 445,
          y: 376,
          width: 390,
          height: 310,
          chartId: "chart-doughnut",
        },
        {
          id: "s3-scatter",
          kind: "chart",
          x: 858,
          y: 376,
          width: 390,
          height: 310,
          chartId: "chart-scatter",
        },
      ],
    },
  ],
});

describe("Studio Slides PDF & Editable PPTX Exports (#387)", () => {
  it.effect(
    "exports an editable OOXML .pptx with native charts, text, bullets, tables, PNG media, and speaker notes, plus isolated PDF printing and save dialog flow",
    () =>
      Effect.gen(function* () {
        const externalDir = makeTempDir("zeke-slides-export-");
        const pngPath = path.join(externalDir, "arch.png");
        const fakeSvgPath = path.join(externalDir, "evil.png");
        writeFileSync(pngPath, tinyPngBytes);
        writeFileSync(fakeSvgPath, "<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>");

        const capturedPrintRequests: Array<StudioSlidesPdfPrintRequest> = [];
        let nextSaveDest: string | null = null;

        const harness = makeStudioHarness({
          slidesPdfPrinter: async (request) => {
            capturedPrintRequests.push(request);
            return fakePdfBytes;
          },
          pickSavePath: () => Effect.succeed(nextSaveDest),
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const dirs = yield* StudioDirectories;

          const imp = yield* studio.importAttachments({
            chatId: null,
            filePaths: [pngPath, fakeSvgPath],
          });
          assert.isTrue(imp.ok);
          if (!imp.ok) return;
          const pngFileId = imp.data[0]!.fileId!;
          const fakeSvgFileId = imp.data[1]!.fileId!;

          const deck = makeExportDeck("asset-png", "asset-fake-svg");
          const created = yield* studio.createDocument({
            kind: "slides",
            title: "Q4 Board Deck",
            initialDocument: {
              schemaVersion: studioDocumentSchemaVersion,
              kind: "slides",
              docId: "q4-board-export",
              title: "Q4 Board Deck",
              elements: [],
              assets: [
                { assetId: "asset-png", libraryFileId: pngFileId, mimeType: "image/png" },
                { assetId: "asset-fake-svg", libraryFileId: fakeSvgFileId, mimeType: "image/png" },
              ],
              charts: [...allSevenCharts],
              metadata: {},
              body: { deck },
            },
          });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const { file, version } = created.data;

          // 1. Export editable PPTX and inspect its OOXML archive structure deeply.
          const pptxRes = yield* studio.exportDocument({
            fileId: file.fileId,
            format: "pptx",
          });
          assert.isTrue(pptxRes.ok);
          if (!pptxRes.ok) return;
          assert.strictEqual(pptxRes.data.format, "pptx");
          assert.strictEqual(
            pptxRes.data.mimeType,
            "application/vnd.openxmlformats-officedocument.presentationml.presentation",
          );
          assert.strictEqual(pptxRes.data.fileName, "Q4-Board-Deck.pptx");
          assert.strictEqual(pptxRes.data.encoding, "base64");
          assert.isDefined(pptxRes.data.contentBase64);

          const pptxBytes = new Uint8Array(Buffer.from(pptxRes.data.contentBase64, "base64"));
          assert.strictEqual(pptxBytes.byteLength, pptxRes.data.byteLength);

          const zip = openSafeZip(pptxBytes);
          assert.isTrue(zip.entries.has("ppt/presentation.xml"));
          assert.isTrue(zip.entries.has("ppt/slides/slide1.xml"));
          assert.isTrue(zip.entries.has("ppt/slides/slide2.xml"));
          assert.isTrue(zip.entries.has("ppt/slides/slide3.xml"));

          // Verify 16:9 presentation dimensions.
          const presXml = yield* Effect.promise(() => zip.readEntryText("ppt/presentation.xml"));
          assert.include(presXml, 'cx="12192000"');
          assert.include(presXml, 'cy="6858000"');

          // Slide 1: editable text, bullets, shape label, PNG image (and NO disguised SVG in media!).
          const slide1Xml = yield* Effect.promise(() => zip.readEntryText("ppt/slides/slide1.xml"));
          assert.include(slide1Xml, "Q4 Operating Review");
          assert.include(slide1Xml, "Revenue reached $260M in Q4.");
          assert.include(slide1Xml, "buChar");
          assert.include(slide1Xml, "VERIFIED EXPORT");
          assert.include(slide1Xml, "Image unavailable");

          const mediaEntries = Array.from(zip.entries.keys()).filter((k) =>
            k.startsWith("ppt/media/"),
          );
          assert.strictEqual(mediaEntries.length, 1);
          assert.isTrue(mediaEntries[0]!.endsWith(".png"));
          const embeddedMedia = yield* Effect.promise(() => zip.readEntryBytes(mediaEntries[0]!));
          // Verify PNG magic signature (zero SVG bytes leaked!).
          assert.strictEqual(embeddedMedia[0], 0x89);
          assert.strictEqual(embeddedMedia[1], 0x50);

          // Slide 2: native editable table cells + chart relationship.
          const slide2Xml = yield* Effect.promise(() => zip.readEntryText("ppt/slides/slide2.xml"));
          assert.include(slide2Xml, "<a:tbl>");
          assert.include(slide2Xml, "North America");
          assert.include(slide2Xml, "$142M");
          assert.include(slide2Xml, "Europe");

          // All 7 native OOXML chart XML files + embedded Excel workbooks exist and parse cleanly!
          const chartEntries = Array.from(zip.entries.keys())
            .filter((k) => /^ppt\/charts\/chart\d+\.xml$/.test(k))
            .toSorted();
          assert.strictEqual(chartEntries.length, 7);

          const allChartXml = yield* Effect.promise(async () => {
            const texts: Array<string> = [];
            for (const entry of chartEntries) {
              const xml = await zip.readEntryText(entry);
              parseSafeXml(xml); // Strictly well-formed XML with zero DOCTYPE/XXE.
              texts.push(xml);
            }
            return texts.join("\n");
          });
          assert.include(allChartXml, "<c:barChart>");
          assert.include(allChartXml, 'val="col"');
          assert.include(allChartXml, 'val="bar"');
          assert.include(allChartXml, "<c:lineChart>");
          assert.include(allChartXml, "<c:areaChart>");
          assert.include(allChartXml, "<c:pieChart>");
          assert.include(allChartXml, "<c:doughnutChart>");
          assert.include(allChartXml, "<c:scatterChart>");
          assert.include(allChartXml, "Quarterly Revenue");
          assert.include(allChartXml, "<c:v>260</c:v>");
          assert.include(allChartXml, "<c:v>185</c:v>");
          assert.include(allChartXml, "Latency vs Size");
          assert.include(allChartXml, "<c:v>100</c:v>");
          assert.isFalse(allChartXml.includes("<c:v>null</c:v>"));

          const embeddedSheets = Array.from(zip.entries.keys()).filter((k) =>
            k.startsWith("ppt/embeddings/"),
          );
          assert.strictEqual(embeddedSheets.length, 7);

          // Speaker notes present for all 3 slides.
          const notesEntries = Array.from(zip.entries.keys())
            .filter((k) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(k))
            .toSorted();
          assert.strictEqual(notesEntries.length, 3);
          const allNotesXml = yield* Effect.promise(async () => {
            const parts: Array<string> = [];
            for (const entry of notesEntries) {
              parts.push(await zip.readEntryText(entry));
            }
            return parts.join("\n");
          });
          assert.include(allNotesXml, "Walk the board through Q4 revenue");
          assert.include(allNotesXml, "Highlight North America growth ($142M)");
          assert.include(allNotesXml, "Verify bar, line, area, pie, doughnut, and scatter");

          // Round-trip: parse the exported .pptx with our own sandboxed parser!
          const roundTripped = yield* Effect.promise(() => parsePptxDeck(pptxBytes));
          assert.strictEqual(roundTripped.slides.length, 3);
          assert.strictEqual(roundTripped.slides[0]!.notes, deck.slides[0]!.notes);
          assert.strictEqual(roundTripped.slides[1]!.notes, deck.slides[1]!.notes);
          assert.isTrue(
            roundTripped.slides[1]!.elements.some(
              (el) => el.kind === "table" && el.rows[1]?.[0] === "North America",
            ),
          );
          assert.isTrue(
            roundTripped.slides[0]!.elements.some(
              (el) => el.kind === "image" && el.mimeType === "image/png",
            ),
          );
          // Sandboxed preview flags all 7 native PowerPoint charts as unsupported in preview.
          assert.strictEqual(roundTripped.warnings.filter((w) => w.kind === "chart").length, 7);

          // 2. Export PDF via isolated print route & verify static HTML, CSP, and provenance.
          const pdfRes = yield* studio.exportDocument({
            fileId: file.fileId,
            format: "pdf",
          });
          assert.isTrue(pdfRes.ok);
          if (!pdfRes.ok) return;
          assert.strictEqual(pdfRes.data.format, "pdf");
          assert.strictEqual(pdfRes.data.mimeType, "application/pdf");
          assert.strictEqual(pdfRes.data.fileName, "Q4-Board-Deck.pdf");
          assert.strictEqual(pdfRes.data.encoding, "base64");
          assert.strictEqual(capturedPrintRequests.length, 1);

          const printReq = capturedPrintRequests[0]!;
          assert.strictEqual(printReq.slideCount, 3);
          assert.include(
            printReq.html,
            "default-src 'none'; img-src data: zeke-slides-print:; style-src 'unsafe-inline';",
          );
          assert.include(printReq.html, "@page { size: 13.333333in 7.5in; margin: 0; }");
          assert.include(printReq.html, "Q4 Operating Review");
          assert.include(printReq.html, "North America");
          assert.include(printReq.html, `data-chart-id="chart-column"`);
          assert.isDefined(printReq.assetsByUrl);
          assert.strictEqual(printReq.assetsByUrl.size, 1);
          const firstAsset = Array.from(printReq.assetsByUrl.entries())[0];
          assert.isDefined(firstAsset);
          const [assetUrl, assetEntry] = firstAsset;
          assert.include(printReq.html, assetUrl);
          assert.strictEqual(assetEntry.mimeType, "image/png");
          assert.deepStrictEqual(Array.from(assetEntry.bytes), Array.from(tinyPngBytes));
          assert.include(printReq.html, formatStudioCompanionPdfMarker(printReq.provenance));
          assert.isFalse(printReq.html.includes("<script"));
          assert.isFalse(printReq.html.includes("<foreignObject"));
          assert.isFalse(printReq.html.includes("data:image/svg+xml"));

          // 3. Save exported PPTX and PDF via native save flow, rejecting managed-root writes.
          nextSaveDest = path.join(externalDir, "board-export.pptx");
          const savedPptx = yield* studio.saveDocumentExport({
            fileId: file.fileId,
            format: "pptx",
            expectedScope: scopeA,
          });
          assert.isTrue(savedPptx.ok);
          if (savedPptx.ok) {
            assert.isTrue(savedPptx.data.saved);
            assert.strictEqual(savedPptx.data.fileName, "board-export.pptx");
          }
          const savedDiskZip = openSafeZip(new Uint8Array(readFileSync(nextSaveDest)));
          assert.isTrue(savedDiskZip.entries.has("ppt/presentation.xml"));

          nextSaveDest = path.join(dirs.studioRoot, "forbidden.pdf");
          const blockedSave = yield* studio.saveDocumentExport({
            fileId: file.fileId,
            format: "pdf",
            expectedScope: scopeA,
          });
          assert.isFalse(blockedSave.ok);
          if (!blockedSave.ok) {
            assert.strictEqual(blockedSave.error, "invalid_request");
          }

          // 4. Companion PDF version verification (matching vs stale/mismatched/tampered).
          const previewsDir = yield* dirs.ensurePreviewsDir(scopeA);
          const v1Provenance: StudioCompanionPdfProvenance = {
            schemaVersion: 1,
            sourceFileId: file.fileId,
            sourceVersionId: version.versionId,
            sourceVersionNumber: version.versionNumber,
            sourceSha256: version.sha256,
          };
          const writtenManifest = yield* Effect.promise(() =>
            writeVerifiedCompanionPdfAsync({
              previewsDir,
              studioRoot: dirs.studioRoot,
              provenance: v1Provenance,
              pdfBytes: fakePdfBytes,
            }),
          );
          assert.strictEqual(writtenManifest.pdfSha256, sha256HexBytes(fakePdfBytes));

          // Exact match succeeds.
          const readMatch = yield* Effect.promise(() =>
            readVerifiedCompanionPdfAsync({
              previewsDir,
              studioRoot: dirs.studioRoot,
              expected: v1Provenance,
            }),
          );
          assert.isTrue(readMatch.ok);

          // Patch document to v2 -> checking companion PDF for v2 fails, and stale v1 manifest
          // checked against v2 provenance fails strictly on versionId/versionNumber/sourceSha256!
          const patched = yield* studio.patchDocument({
            fileId: file.fileId,
            expectedBaseVersionId: version.versionId,
            ops: [
              {
                op: "replace_body",
                body: {
                  deck: replaceSlideInDeck(deck, "slide-1", (s) => ({
                    ...s,
                    title: "Executive Summary v2",
                  })),
                },
              },
            ],
          });
          assert.isTrue(patched.ok);
          if (!patched.ok) return;
          const v2Expected: StudioCompanionPdfProvenance = {
            schemaVersion: 1,
            sourceFileId: file.fileId,
            sourceVersionId: patched.data.version.versionId,
            sourceVersionNumber: patched.data.version.versionNumber,
            sourceSha256: patched.data.version.sha256,
          };

          const staleOnV2 = verifyCompanionPdfManifestAndBytes({
            manifest: writtenManifest,
            pdfBytes: fakePdfBytes,
            expected: v2Expected,
          });
          assert.isFalse(staleOnV2.ok);
          if (!staleOnV2.ok) {
            assert.strictEqual(staleOnV2.reason, "version_id_mismatch");
          }

          const staleSha = verifyCompanionPdfManifestAndBytes({
            manifest: { ...writtenManifest, sourceSha256: "f".repeat(64) },
            pdfBytes: fakePdfBytes,
            expected: v1Provenance,
          });
          assert.isFalse(staleSha.ok);
          if (!staleSha.ok) {
            assert.strictEqual(staleSha.reason, "source_sha256_mismatch");
          }

          // Tamper with cached PDF bytes on disk -> rejected with pdf_sha256_mismatch!
          const cachedPdfPath = path.join(previewsDir, `${file.fileId}-v1-companion.pdf`);
          writeFileSync(cachedPdfPath, "%PDF-1.4\n% TAMPERED BYTES\n%%EOF\n", "utf8");
          const readTampered = yield* Effect.promise(() =>
            readVerifiedCompanionPdfAsync({
              previewsDir,
              studioRoot: dirs.studioRoot,
              expected: v1Provenance,
            }),
          );
          assert.isFalse(readTampered.ok);
          if (!readTampered.ok) {
            assert.strictEqual(readTampered.reason, "pdf_sha256_mismatch");
          }

          // Invalid non-PDF header rejected.
          const notPdf = verifyCompanionPdfManifestAndBytes({
            manifest: writtenManifest,
            pdfBytes: new TextEncoder().encode("<html>not a pdf</html>"),
            expected: v1Provenance,
          });
          assert.isFalse(notPdf.ok);
          if (!notPdf.ok) {
            assert.strictEqual(notPdf.reason, "invalid_pdf");
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it("enforces strict URL allowlist for isolated Electron printToPDF requests", () => {
    const expected = `${studioSlidesPrintProtocolScheme}://render/token-123/index.html`;
    const allowedAsset = `${studioSlidesPrintProtocolScheme}://render/token-123/assets/0`;
    const wrongTokenAsset = `${studioSlidesPrintProtocolScheme}://render/other-token/assets/0`;
    const allowedSet = new Set([allowedAsset, wrongTokenAsset, "https://evil.example/leak.png"]);
    const safePng = `data:image/png;base64,${tinyPngBytes.toString("base64")}`;

    assert.isTrue(isAllowedSlidesPrintRequestUrl(expected, expected, allowedSet));
    assert.isTrue(isAllowedSlidesPrintRequestUrl(allowedAsset, expected, allowedSet));
    assert.isTrue(isAllowedSlidesPrintRequestUrl(safePng, expected, allowedSet));

    assert.isFalse(isAllowedSlidesPrintRequestUrl(wrongTokenAsset, expected, allowedSet));
    assert.isFalse(
      isAllowedSlidesPrintRequestUrl("https://evil.example/leak.png", expected, allowedSet),
    );
    assert.isFalse(
      isAllowedSlidesPrintRequestUrl(
        `${studioSlidesPrintProtocolScheme}://render/other-token/index.html`,
        expected,
      ),
    );
    assert.isFalse(isAllowedSlidesPrintRequestUrl("https://evil.example/leak.png", expected));
    assert.isFalse(isAllowedSlidesPrintRequestUrl("http://127.0.0.1:8080/secret", expected));
    assert.isFalse(isAllowedSlidesPrintRequestUrl("file:///etc/passwd", expected));
    assert.isFalse(isAllowedSlidesPrintRequestUrl("blob:null/123", expected));
    assert.isFalse(isAllowedSlidesPrintRequestUrl("zeke-file://studio/f1/1", expected));
    assert.isFalse(isAllowedSlidesPrintRequestUrl("javascript:alert(1)", expected));
    assert.isFalse(isAllowedSlidesPrintRequestUrl("data:image/svg+xml;base64,PHN2Zy8+", expected));
    assert.isFalse(
      isAllowedSlidesPrintRequestUrl("data:text/html;charset=utf-8;base64,PGI+PC9iPg==", expected),
    );
  });

  it.effect(
    "preserves image contain/cover aspect ratio, clamps OOXML rectRadius adj <= 50000, strips XML control chars from title, and rejects swapped PDF+manifest pairs",
    () =>
      Effect.gen(function* () {
        // Build a minimal valid 4x2 PNG (2:1 aspect ratio) by patching IHDR width=4, height=2 + valid CRC not needed for dimension probing.
        const widePng = Buffer.from(tinyPngBytes);
        widePng.writeUInt32BE(4, 16);
        widePng.writeUInt32BE(2, 20);
        const wideDataUrl = `data:image/png;base64,${widePng.toString("base64")}`;

        const deck: StudioSlidesDeck = {
          schemaVersion: studioSlidesSchemaVersion,
          width: studioSlideWidth,
          height: studioSlideHeight,
          theme: defaultStudioSlideTheme,
          slides: [
            {
              id: "slide-geom",
              title: "Geometry",
              elements: [
                {
                  id: "el-pill",
                  kind: "shape",
                  shape: "pill",
                  x: 40,
                  y: 40,
                  width: 240,
                  height: 44,
                  fill: "#DBEAFE",
                },
                {
                  id: "el-contain-img",
                  kind: "image",
                  x: 40,
                  y: 120,
                  width: 200,
                  height: 200,
                  assetId: "wide-asset",
                  fit: "contain",
                },
                {
                  id: "el-cover-img",
                  kind: "image",
                  x: 300,
                  y: 120,
                  width: 200,
                  height: 200,
                  assetId: "wide-asset",
                  fit: "cover",
                },
              ],
            },
          ],
        };

        const exported = yield* exportSlidesToPptxEffect({
          title: "Q4\u000bReview\u0000Control",
          deck,
          charts: [],
          resolvedAssets: { "wide-asset": { dataUrl: wideDataUrl, mimeType: "image/png" } },
        });

        const zip = openSafeZip(exported.bytes);
        // 1. docProps/core.xml must parse cleanly with zero XML-disallowed control chars.
        const coreXml = yield* Effect.promise(() => zip.readEntryText("docProps/core.xml"));
        assert.isFalse(coreXml.includes("\u000b"));
        assert.isFalse(coreXml.includes("\u0000"));
        assert.include(coreXml, "Q4ReviewControl");
        const parsedCore = parseSafeXml(coreXml);
        assert.isNotNull(parsedCore);

        // 2. Pill shape `adj` must stay <= 50000 (OOXML roundRect spec limit).
        const slide1Xml = yield* Effect.promise(() => zip.readEntryText("ppt/slides/slide1.xml"));
        const adjMatches = Array.from(slide1Xml.matchAll(/name="adj"\s+fmla="val\s+(\d+)"/g));
        assert.isAbove(adjMatches.length, 0);
        for (const match of adjMatches) {
          const adjVal = Number(match[1]);
          assert.isAtMost(adjVal, 50_000);
        }

        // 3. Contain image (4x2 in 200x200 box -> 200x100 centered) must have cx ≈ 2 * cy,
        //    and cover image must emit non-zero horizontal srcRect crop.
        assert.match(slide1Xml, /<a:srcRect[^>]+l="[1-9]\d*"/);
        const extMatches = Array.from(slide1Xml.matchAll(/<a:ext cx="(\d+)" cy="(\d+)"/g));
        const hasContain2To1 = extMatches.some((m) => {
          const cx = Number(m[1]);
          const cy = Number(m[2]);
          return cy > 0 && Math.abs(cx / cy - 2) < 0.05;
        });
        assert.isTrue(hasContain2To1);

        // 4. Swapped PDF + manifest pair rejected when caller supplies expected.pdfSha256.
        const altPdfBytes = new TextEncoder().encode("%PDF-1.4\n% ALTERNATE VALID PDF\n%%EOF\n");
        const altSha = sha256HexBytes(altPdfBytes);
        const expectedWithPdfSha: StudioCompanionPdfProvenance = {
          schemaVersion: 1,
          sourceFileId: "file-1",
          sourceVersionId: "ver-1",
          sourceVersionNumber: 1,
          sourceSha256: "a".repeat(64),
          pdfSha256: sha256HexBytes(fakePdfBytes),
        };
        const swappedResult = verifyCompanionPdfManifestAndBytes({
          manifest: { ...expectedWithPdfSha, pdfSha256: altSha },
          pdfBytes: altPdfBytes,
          expected: expectedWithPdfSha,
        });
        assert.isFalse(swappedResult.ok);
        if (!swappedResult.ok) {
          assert.strictEqual(swappedResult.reason, "pdf_sha256_mismatch");
        }

        // 5. Line chart preserves null gaps (no fake 0) and exports chart subtitle as editable text.
        const gapChart: StudioChartSpec = {
          id: "chart-gap-sub",
          kind: "line",
          title: "Monthly Latency",
          subtitle: "Median p50 in milliseconds (FY26)",
          categories: ["Jan", "Feb", "Mar", "Apr"],
          series: [{ id: "p50", name: "p50", values: [22, 18, null, 11] }],
        };
        const gapDeck: StudioSlidesDeck = {
          schemaVersion: studioSlidesSchemaVersion,
          width: studioSlideWidth,
          height: studioSlideHeight,
          theme: defaultStudioSlideTheme,
          slides: [
            {
              id: "slide-gap",
              elements: [
                {
                  id: "el-gap-chart",
                  kind: "chart",
                  x: 40,
                  y: 40,
                  width: 800,
                  height: 450,
                  chartId: gapChart.id,
                },
              ],
            },
          ],
        };
        const gapExported = yield* exportSlidesToPptxEffect({
          title: "Gap & Subtitle Deck",
          deck: gapDeck,
          charts: [gapChart],
          resolvedAssets: {},
        });
        const gapZip = openSafeZip(gapExported.bytes);
        const gapChartEntry = Array.from(gapZip.entries.keys()).find((k) =>
          /^ppt\/charts\/chart\d+\.xml$/.test(k),
        );
        assert.isDefined(gapChartEntry);
        const gapChartXml = yield* Effect.promise(() => gapZip.readEntryText(gapChartEntry));
        assert.include(gapChartXml, '<c:pt idx="2"><c:v></c:v></c:pt>');
        assert.include(gapChartXml, '<c:dispBlanksAs val="gap"/>');
        const gapSlideXml = yield* Effect.promise(() =>
          gapZip.readEntryText("ppt/slides/slide1.xml"),
        );
        assert.include(gapSlideXml, "Monthly Latency");
        assert.include(gapSlideXml, "Median p50 in milliseconds (FY26)");

        // 6. Repeated large background across 10 slides is deduplicated via print protocol URLs
        //    so HTML stays small instead of repeating multi-MB base64 per slide.
        const repeatedDeck: StudioSlidesDeck = {
          schemaVersion: studioSlidesSchemaVersion,
          width: studioSlideWidth,
          height: studioSlideHeight,
          theme: defaultStudioSlideTheme,
          slides: Array.from({ length: 10 }, (_, idx) => ({
            id: `bg-slide-${idx}`,
            background: { assetId: "shared-bg" },
            elements: [],
          })),
        };
        const bigPayload = Buffer.alloc(128 * 1024, 0x41);
        tinyPngBytes.copy(bigPayload, 0);
        const sharedBgDataUrl = `data:image/png;base64,${bigPayload.toString("base64")}`;
        let capturedRepeated: StudioSlidesPdfPrintRequest | undefined;
        const repeatedPdf = yield* exportSlidesToPdfEffect({
          title: "Shared Background Deck",
          file: { fileId: "file-bg-1" },
          version: { versionId: "ver-1", versionNumber: 1, sha256: "b".repeat(64) },
          deck: repeatedDeck,
          charts: [],
          resolvedAssets: { "shared-bg": { dataUrl: sharedBgDataUrl, mimeType: "image/png" } },
          printer: async (req) => {
            capturedRepeated = req;
            return fakePdfBytes;
          },
        });
        assert.strictEqual(repeatedPdf.fileName, "Shared-Background-Deck.pdf");
        assert.isDefined(capturedRepeated);
        assert.strictEqual(capturedRepeated.assetsByUrl?.size, 1);
        assert.isBelow(Buffer.byteLength(capturedRepeated.html, "utf8"), 32 * 1024);
      }),
  );
});
