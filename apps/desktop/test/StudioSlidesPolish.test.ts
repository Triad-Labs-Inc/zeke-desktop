import { assert, describe, it } from "@effect/vitest";
import {
  defaultStudioSlideTheme,
  type StudioChartSpec,
  studioCompanionPdfProvenanceVersion,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared";
import { Effect, Layer } from "effect";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { crc32 } from "node:zlib";
import { afterEach } from "vitest";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { makeStudioIpcHandlers } from "../src/main/studio/studioIpcHandlers.ts";
import {
  readVerifiedCompanionPdfAsync,
  sha256HexBytes,
  writeVerifiedCompanionPdfAsync,
} from "../src/main/studio/studioSlidesPdfExport.ts";
import { exportSlidesToPptxEffect } from "../src/main/studio/studioSlidesPptxExport.ts";
import { openSafeZip } from "../src/office/ooxmlZip.ts";
import { parsePptxDeck } from "../src/office/parsePptx.ts";
import { parseSafeXml, xmlChild, xmlChildren } from "../src/office/safeXml.ts";
import { StudioIpcChannel } from "../src/studioIpc.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";
import { chartEntriesInOrder } from "./studioSlidesFixtures.ts";

afterEach(cleanupTempDirs);

const tinyPngBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

const fakePdfBytes = new TextEncoder().encode(
  "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n",
);

/** Builds a valid PNG buffer with custom IHDR width/height for aspect-ratio cover tests. */
const makePngWithDimensions = (width: number, height: number): Buffer => {
  const buf = Buffer.from(tinyPngBytes);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
};

/** Builds a minimal uncompressed ZIP archive (method 0) for unit-testing `parsePptxDeck`. */
const buildStoredZip = (
  files: ReadonlyArray<readonly [string, string | Uint8Array]>,
): Uint8Array => {
  const encoded = files.map(([name, body]) => {
    const nameBytes = Buffer.from(name, "utf8");
    const data = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
    const crc = crc32(data) >>> 0;
    return { nameBytes, data, crc };
  });

  let localSize = 0;
  let cdSize = 0;
  for (const e of encoded) {
    localSize += 30 + e.nameBytes.byteLength + e.data.byteLength;
    cdSize += 46 + e.nameBytes.byteLength;
  }

  const out = new Uint8Array(localSize + cdSize + 22);
  const view = new DataView(out.buffer);
  const offsets: Array<number> = [];
  let cursor = 0;

  for (const e of encoded) {
    offsets.push(cursor);
    view.setUint32(cursor, 0x04034b50, true);
    view.setUint16(cursor + 4, 20, true);
    view.setUint16(cursor + 6, 0, true);
    view.setUint16(cursor + 8, 0, true);
    view.setUint32(cursor + 14, e.crc, true);
    view.setUint32(cursor + 18, e.data.byteLength, true);
    view.setUint32(cursor + 22, e.data.byteLength, true);
    view.setUint16(cursor + 26, e.nameBytes.byteLength, true);
    view.setUint16(cursor + 28, 0, true);
    cursor += 30;
    out.set(e.nameBytes, cursor);
    cursor += e.nameBytes.byteLength;
    out.set(e.data, cursor);
    cursor += e.data.byteLength;
  }

  const cdStart = cursor;
  for (let i = 0; i < encoded.length; i += 1) {
    const e = encoded[i]!;
    view.setUint32(cursor, 0x02014b50, true);
    view.setUint16(cursor + 4, 20, true);
    view.setUint16(cursor + 6, 20, true);
    view.setUint16(cursor + 8, 0, true);
    view.setUint16(cursor + 10, 0, true);
    view.setUint32(cursor + 16, e.crc, true);
    view.setUint32(cursor + 20, e.data.byteLength, true);
    view.setUint32(cursor + 24, e.data.byteLength, true);
    view.setUint16(cursor + 28, e.nameBytes.byteLength, true);
    view.setUint32(cursor + 42, offsets[i]!, true);
    cursor += 46;
    out.set(e.nameBytes, cursor);
    cursor += e.nameBytes.byteLength;
  }

  view.setUint32(cursor, 0x06054b50, true);
  view.setUint16(cursor + 8, encoded.length, true);
  view.setUint16(cursor + 10, encoded.length, true);
  view.setUint32(cursor + 12, cdSize, true);
  view.setUint32(cursor + 16, cdStart, true);
  return out;
};

const buildMinimalPptxWithSlideXml = (slideXml: string): Uint8Array =>
  buildStoredZip([
    [
      "[Content_Types].xml",
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        "</Types>",
    ],
    [
      "_rels/.rels",
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
        "</Relationships>",
    ],
    [
      "ppt/presentation.xml",
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>' +
        '<p:sldSz cx="12192000" cy="6858000"/>' +
        "</p:presentation>",
    ],
    [
      "ppt/_rels/presentation.xml.rels",
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
        "</Relationships>",
    ],
    ["ppt/slides/slide1.xml", slideXml],
  ]);

const makeGroupSlideXml = (groupsXml: string): string =>
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
  `<p:cSld><p:spTree>${groupsXml}</p:spTree></p:cSld></p:sld>`;

const makeGroupXml = (xfrmAttrs: string, label: string): string =>
  `<p:grpSp><p:grpSpPr><a:xfrm ${xfrmAttrs}>` +
  '<a:off x="0" y="0"/><a:ext cx="6000000" cy="3000000"/>' +
  '<a:chOff x="0" y="0"/><a:chExt cx="6000000" cy="3000000"/>' +
  "</a:xfrm></p:grpSpPr>" +
  `<p:sp><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${label}</a:t></a:r></a:p></p:txBody></p:sp>` +
  "</p:grpSp>";

describe("Studio Slides P2 Polish (Companion PDF E2E & PPTX Fidelity)", () => {
  it.effect(
    "caches verified companion PDF on native slides PDF export and serves/rejects .pptx companion PDFs strictly across IPC",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness({
          slidesPdfPrinter: async () => fakePdfBytes,
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const dirs = yield* StudioDirectories;
          const ipcHandlers = yield* makeStudioIpcHandlers;

          // 1. Exporting a native .slides.json deck to PDF automatically caches a verified
          //    companion PDF and immediately surfaces it via `readLibraryFilePreview` IPC
          //    without any manual cache write.
          const created = yield* studio.createDocument({
            kind: "slides",
            title: "Cached Export Deck",
            relativePath: "cached-export.slides.json",
          });
          assert.isTrue(created.ok);
          if (!created.ok) return;

          const beforeExportPreview = yield* ipcHandlers[
            StudioIpcChannel.readStudioLibraryFilePreview
          ]({
            fileId: created.data.file.fileId,
            expectedScope: scopeA,
          });
          assert.isTrue(beforeExportPreview.ok);
          if (!beforeExportPreview.ok) return;
          assert.strictEqual(beforeExportPreview.data.kind, "slides");
          assert.isUndefined(beforeExportPreview.data.companionPdfBytes);

          const pdfExport = yield* studio.exportDocument({
            fileId: created.data.file.fileId,
            format: "pdf",
          });
          assert.isTrue(pdfExport.ok);

          const afterExportPreview = yield* ipcHandlers[
            StudioIpcChannel.readStudioLibraryFilePreview
          ]({
            fileId: created.data.file.fileId,
            expectedScope: scopeA,
          });
          assert.isTrue(afterExportPreview.ok);
          if (!afterExportPreview.ok) return;
          assert.strictEqual(afterExportPreview.data.kind, "slides");
          if (afterExportPreview.data.kind !== "slides") return;
          assert.isDefined(afterExportPreview.data.companionPdfBytes);
          assert.deepStrictEqual(afterExportPreview.data.companionPdfBytes, fakePdfBytes);

          // Advancing the native deck to v2 must NOT serve v1's stale companion PDF on v2,
          // while opening historical v1 still serves v1's verified companion PDF.
          const patchedV2 = yield* studio.patchDocument({
            fileId: created.data.file.fileId,
            expectedBaseVersionNumber: 1,
            ops: [{ op: "set_title", title: "Cached Export Deck v2" }],
          });
          assert.isTrue(patchedV2.ok);
          const v2Preview = yield* ipcHandlers[StudioIpcChannel.readStudioLibraryFilePreview]({
            fileId: created.data.file.fileId,
            expectedScope: scopeA,
          });
          assert.isTrue(v2Preview.ok);
          if (!v2Preview.ok) return;
          assert.strictEqual(v2Preview.data.kind, "slides");
          assert.isUndefined(v2Preview.data.companionPdfBytes);

          const v1HistPreview = yield* ipcHandlers[StudioIpcChannel.readStudioLibraryFilePreview]({
            fileId: created.data.file.fileId,
            versionNumber: 1,
            expectedScope: scopeA,
          });
          assert.isTrue(v1HistPreview.ok);
          if (!v1HistPreview.ok) return;
          assert.strictEqual(v1HistPreview.data.kind, "slides");
          if (v1HistPreview.data.kind !== "slides") return;
          assert.deepStrictEqual(v1HistPreview.data.companionPdfBytes, fakePdfBytes);

          // Editing a referenced live image file invalidates the deck's cached companion PDF
          // even when the `.slides.json` document itself has not changed.
          const imgDir = makeTempDir("studio-slides-img-");
          const imgPath = path.join(imgDir, "hero.png");
          writeFileSync(imgPath, makePngWithDimensions(120, 80));
          const importedImg = yield* studio.importAttachments({
            chatId: null,
            filePaths: [imgPath],
          });
          assert.isTrue(importedImg.ok);
          const imgFileId = importedImg.ok ? importedImg.data[0]?.fileId : undefined;
          assert.isDefined(imgFileId);
          if (imgFileId === undefined) return;

          const imgDeckCreated = yield* studio.createDocument({
            kind: "slides",
            title: "Image Asset Deck",
            relativePath: "img-deck.slides.json",
            initialDocument: {
              schemaVersion: 1,
              kind: "slides",
              docId: "img-deck-doc",
              title: "Image Asset Deck",
              elements: [],
              assets: [
                {
                  assetId: "hero-img",
                  libraryFileId: imgFileId,
                  mimeType: "image/png",
                },
              ],
              charts: [],
              metadata: {},
              body: {
                deck: {
                  schemaVersion: studioSlidesSchemaVersion,
                  width: studioSlideWidth,
                  height: studioSlideHeight,
                  theme: defaultStudioSlideTheme,
                  slides: [
                    {
                      id: "s-hero",
                      elements: [
                        {
                          id: "e-hero",
                          kind: "image",
                          x: 40,
                          y: 40,
                          width: 400,
                          height: 240,
                          assetId: "hero-img",
                        },
                      ],
                    },
                  ],
                },
              },
            },
          });
          assert.isTrue(imgDeckCreated.ok);
          if (!imgDeckCreated.ok) return;

          const imgPdfExport = yield* studio.exportDocument({
            fileId: imgDeckCreated.data.file.fileId,
            format: "pdf",
          });
          assert.isTrue(imgPdfExport.ok);

          const imgPreviewValid = yield* ipcHandlers[StudioIpcChannel.readStudioLibraryFilePreview](
            {
              fileId: imgDeckCreated.data.file.fileId,
              expectedScope: scopeA,
            },
          );
          assert.isTrue(imgPreviewValid.ok);
          if (!imgPreviewValid.ok) return;
          assert.strictEqual(imgPreviewValid.data.kind, "slides");
          assert.deepStrictEqual(imgPreviewValid.data.companionPdfBytes, fakePdfBytes);

          // Overwrite the referenced image's live bytes on disk without changing the slides JSON.
          const imgLiveAbs = path.join(
            dirs.scopeDir(scopeA),
            "library",
            imgFileId,
            "current",
            "hero.png",
          );
          writeFileSync(imgLiveAbs, makePngWithDimensions(240, 120));
          const imgPreviewStale = yield* ipcHandlers[StudioIpcChannel.readStudioLibraryFilePreview](
            {
              fileId: imgDeckCreated.data.file.fileId,
              expectedScope: scopeA,
            },
          );
          assert.isTrue(imgPreviewStale.ok);
          if (!imgPreviewStale.ok) return;
          assert.strictEqual(imgPreviewStale.data.kind, "slides");
          assert.isUndefined(imgPreviewStale.data.companionPdfBytes);

          const previewsDir = yield* dirs.ensurePreviewsDir(scopeA);
          const cachedNative = yield* Effect.promise(() =>
            readVerifiedCompanionPdfAsync({
              previewsDir,
              studioRoot: dirs.studioRoot,
              expected: {
                schemaVersion: studioCompanionPdfProvenanceVersion,
                sourceFileId: created.data.file.fileId,
                sourceVersionId: created.data.version.versionId,
                sourceVersionNumber: created.data.version.versionNumber,
                sourceSha256: created.data.version.sha256,
              },
            }),
          );
          assert.isTrue(cachedNative.ok);
          if (cachedNative.ok) {
            assert.deepStrictEqual(cachedNative.bytes, fakePdfBytes);
          }

          // 2. Import a real .pptx file and bind a verified companion PDF to v1.
          const samplePptx = buildMinimalPptxWithSlideXml(
            '<?xml version="1.0" encoding="UTF-8"?>' +
              '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
              "<p:cSld><p:spTree><p:sp><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Deck v1</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>" +
              "</p:sld>",
          );
          const importDir = makeTempDir("studio-pptx-import-");
          const pptxPath = path.join(importDir, "quarterly.pptx");
          writeFileSync(pptxPath, samplePptx);

          const imported = yield* studio.importAttachments({
            chatId: null,
            filePaths: [pptxPath],
          });
          assert.isTrue(imported.ok);
          if (!imported.ok) return;
          const pptxFileId = imported.data[0]?.fileId;
          assert.isDefined(pptxFileId);
          if (pptxFileId === undefined) return;

          const versionsRes = yield* studio.listLibraryFileVersions({ fileId: pptxFileId });
          assert.isTrue(versionsRes.ok);
          if (!versionsRes.ok) return;
          const v1 = versionsRes.data[0];
          assert.isDefined(v1);
          if (v1 === undefined) return;

          // Before caching companion PDF: preview succeeds without companionPdfBytes.
          const previewBefore = yield* ipcHandlers[StudioIpcChannel.readStudioLibraryFilePreview]({
            fileId: pptxFileId,
            expectedScope: scopeA,
          });
          assert.isTrue(previewBefore.ok);
          if (!previewBefore.ok || previewBefore.data.kind === "slides") return;
          assert.isUndefined(previewBefore.data.companionPdfBytes);

          // Write verified companion PDF for v1.
          yield* Effect.promise(() =>
            writeVerifiedCompanionPdfAsync({
              previewsDir,
              studioRoot: dirs.studioRoot,
              provenance: {
                schemaVersion: studioCompanionPdfProvenanceVersion,
                sourceFileId: pptxFileId,
                sourceVersionId: v1.versionId,
                sourceVersionNumber: v1.versionNumber,
                sourceSha256: v1.sha256,
              },
              pdfBytes: fakePdfBytes,
            }),
          );

          // Verified match flows cleanly through Main + IPC handler.
          const previewMatched = yield* ipcHandlers[StudioIpcChannel.readStudioLibraryFilePreview]({
            fileId: pptxFileId,
            expectedScope: scopeA,
          });
          assert.isTrue(previewMatched.ok);
          if (!previewMatched.ok || previewMatched.data.kind === "slides") return;
          assert.deepStrictEqual(previewMatched.data.companionPdfBytes, fakePdfBytes);

          // 3. Externally modifying live `current/` bytes MUST reject/omit the v1 companion PDF!
          const listRes = yield* studio.listLibraryFiles({});
          assert.isTrue(listRes.ok);
          if (!listRes.ok) return;
          const pptxMeta = listRes.data.find((f) => f.fileId === pptxFileId);
          assert.isDefined(pptxMeta);
          if (pptxMeta === undefined) return;
          const currentAbs = path.join(dirs.scopeDir(scopeA), pptxMeta.storagePath);
          const modifiedPptx = buildMinimalPptxWithSlideXml(
            '<?xml version="1.0" encoding="UTF-8"?>' +
              '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
              "<p:cSld><p:spTree><p:sp><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Externally Modified Live Deck</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>" +
              "</p:sld>",
          );
          assert.notStrictEqual(sha256HexBytes(modifiedPptx), v1.sha256);
          writeFileSync(currentAbs, modifiedPptx);

          const previewExternallyEdited = yield* studio.readLibraryFilePreview({
            fileId: pptxFileId,
          });
          assert.isTrue(previewExternallyEdited.ok);
          if (!previewExternallyEdited.ok || previewExternallyEdited.data.kind === "slides") return;
          assert.isUndefined(previewExternallyEdited.data.companionPdfBytes);

          // Historical v1 snapshot still matches its own verified companion PDF.
          const previewV1 = yield* studio.readLibraryFilePreview({
            fileId: pptxFileId,
            versionNumber: 1,
          });
          assert.isTrue(previewV1.ok);
          if (!previewV1.ok || previewV1.data.kind === "slides") return;
          assert.deepStrictEqual(previewV1.data.companionPdfBytes, fakePdfBytes);

          // 4. Tampering the cached companion PDF bytes MUST reject and omit companionPdfBytes.
          const companionPdfPath = path.join(previewsDir, `${pptxFileId}-v1-companion.pdf`);
          writeFileSync(
            companionPdfPath,
            new TextEncoder().encode("%PDF-1.4\n% TAMPERED\n%%EOF\n"),
          );
          const previewTampered = yield* studio.readLibraryFilePreview({
            fileId: pptxFileId,
            versionNumber: 1,
          });
          assert.isTrue(previewTampered.ok);
          if (!previewTampered.ok || previewTampered.data.kind === "slides") return;
          assert.isUndefined(previewTampered.data.companionPdfBytes);
        }).pipe(Effect.provide(Layer.mergeAll(harness.layer)));
      }),
  );

  it.effect(
    "exports rotated and translucent tables/charts and cover-cropped non-16:9 slide background images",
    () =>
      Effect.gen(function* () {
        const barChart: StudioChartSpec = {
          id: "chart-rot-bar",
          kind: "column",
          title: "Rotated Bar",
          categories: ["Q1", "Q2"],
          series: [{ id: "s1", name: "Rev", values: [10, 20] }],
        };
        const areaChart: StudioChartSpec = {
          id: "chart-rot-area",
          kind: "area",
          title: "Translucent Area",
          categories: ["Q1", "Q2"],
          series: [{ id: "s1", name: "Users", values: [5, 15] }],
        };

        const squareBgUrl = `data:image/png;base64,${makePngWithDimensions(400, 400).toString("base64")}`;
        const ultraWideBgUrl = `data:image/png;base64,${makePngWithDimensions(1600, 400).toString("base64")}`;

        const deck: StudioSlidesDeck = {
          schemaVersion: studioSlidesSchemaVersion,
          width: studioSlideWidth,
          height: studioSlideHeight,
          theme: defaultStudioSlideTheme,
          slides: [
            {
              id: "slide-rot-opacity",
              background: { color: "#F1F5F9", assetId: "bg-square" },
              elements: [
                {
                  id: "tbl-rot",
                  kind: "table",
                  x: 60,
                  y: 60,
                  width: 480,
                  height: 200,
                  rows: [
                    ["Metric", "Value"],
                    ["ARR", "$12M"],
                  ],
                  rotation: 15,
                  opacity: 0.5,
                },
                {
                  id: "chart-rot",
                  kind: "chart",
                  x: 600,
                  y: 60,
                  width: 560,
                  height: 280,
                  chartId: barChart.id,
                  rotation: 22.5,
                  opacity: 0.6,
                },
                {
                  id: "chart-area",
                  kind: "chart",
                  x: 600,
                  y: 380,
                  width: 560,
                  height: 260,
                  chartId: areaChart.id,
                  opacity: 0.5,
                },
              ],
            },
            {
              id: "slide-wide-bg",
              background: { color: "#0F172A", assetId: "bg-wide" },
              elements: [
                {
                  id: "fg-title",
                  kind: "text",
                  x: 80,
                  y: 80,
                  width: 600,
                  height: 80,
                  paragraphs: [{ runs: [{ text: "Foreground over cover background" }] }],
                },
              ],
            },
          ],
        };

        const exported = yield* exportSlidesToPptxEffect({
          title: "Fidelity Gaps Deck",
          deck,
          charts: [barChart, areaChart],
          resolvedAssets: {
            "bg-square": { dataUrl: squareBgUrl, mimeType: "image/png" },
            "bg-wide": { dataUrl: ultraWideBgUrl, mimeType: "image/png" },
          },
        });

        const zip = openSafeZip(exported.bytes);
        const slide1Xml = yield* Effect.promise(() => zip.readEntryText("ppt/slides/slide1.xml"));
        const slide2Xml = yield* Effect.promise(() => zip.readEntryText("ppt/slides/slide2.xml"));

        const slide1Doc = parseSafeXml(slide1Xml);
        const slide2Doc = parseSafeXml(slide2Xml);
        assert.isNotNull(slide1Doc);
        assert.isNotNull(slide2Doc);

        // 1. Table (15° = 900000) and chart (22.5° = 1350000) graphicFrames carry OOXML rot attrs.
        const spTree1 = xmlChild(xmlChild(slide1Doc, "cSld")!, "spTree")!;
        const graphicFrames = xmlChildren(spTree1, "graphicFrame");
        assert.strictEqual(graphicFrames.length, 3);
        const rotValues = graphicFrames.map((gf) => xmlChild(gf, "xfrm")?.attrs.rot ?? null);
        assert.include(rotValues, String(15 * 60_000));
        assert.include(rotValues, String(Math.round(22.5 * 60_000)));
        assert.include(rotValues, null);

        // 2. Translucent table (opacity 0.5 -> transparency 50 -> alpha 50000) on fills and text.
        const tableFrameXml = slide1Xml.slice(
          slide1Xml.indexOf("StudioTable-1-1"),
          slide1Xml.indexOf("</p:graphicFrame>", slide1Xml.indexOf("StudioTable-1-1")),
        );
        assert.include(tableFrameXml, '<a:alpha val="50000"/>');

        // 3. Charts preserve opacity on chartArea/plotArea fills and series alpha.
        const chartEntries = chartEntriesInOrder(zip.entries.keys());
        assert.lengthOf(chartEntries, 2);
        const [barChartEntry = "", areaChartEntry = ""] = chartEntries;
        const barChartXml = yield* Effect.promise(() => zip.readEntryText(barChartEntry));
        const areaChartXml = yield* Effect.promise(() => zip.readEntryText(areaChartEntry));
        assert.isNotNull(parseSafeXml(barChartXml));
        assert.isNotNull(parseSafeXml(areaChartXml));
        // Bar chart opacity 0.6 -> alpha 60000 on series + chartArea/plotArea fill.
        assert.include(barChartXml, '<a:alpha val="60000"/>');
        // Area chart opacity 0.5 -> 35 * 0.5 ≈ 18 -> alpha 18000 on area series and 50000 on chartArea/plotArea.
        assert.include(areaChartXml, '<a:alpha val="18000"/>');
        assert.include(areaChartXml, '<a:alpha val="50000"/>');

        // 4. Square background on slide 1 emits cover-cropped base `<p:pic>` (vertical t/b srcRect)
        //    BEFORE foreground graphicFrames, plus fallback `<p:bg>` color (`F1F5F9`).
        assert.include(slide1Xml, '<a:srgbClr val="F1F5F9"/>');
        assert.isFalse(slide1Xml.includes("<p:bgPr><a:blipFill"));
        const pic1Idx = slide1Xml.indexOf("<p:pic>");
        const firstGraphicIdx = slide1Xml.indexOf("<p:graphicFrame>");
        assert.isAbove(pic1Idx, 0);
        assert.isBelow(pic1Idx, firstGraphicIdx);
        assert.match(slide1Xml, /<a:srcRect[^>]+t="[1-9]\d*"[^>]+b="[1-9]\d*"/);

        // 5. Ultra-wide background on slide 2 emits horizontal cover-crop `<a:srcRect l="..." r="..."/>`
        //    positioned behind the foreground text `<p:sp>`.
        assert.include(slide2Xml, '<a:srgbClr val="0F172A"/>');
        assert.match(slide2Xml, /<a:srcRect[^>]+l="[1-9]\d*"[^>]+r="[1-9]\d*"/);
        assert.isBelow(slide2Xml.indexOf("<p:pic>"), slide2Xml.indexOf("<p:sp>"));

        // 6. Patched Deflate slide ZIP entry strictly declares versionNeeded >= 20 (PKWARE §4.4.3.2).
        const view = new DataView(
          exported.bytes.buffer,
          exported.bytes.byteOffset,
          exported.bytes.byteLength,
        );
        const slide1Name = Buffer.from("ppt/slides/slide1.xml", "utf8");
        let slide1LocalHeaderFound = false;
        for (let off = 0; off + 30 + slide1Name.byteLength <= exported.bytes.byteLength; off += 1) {
          if (
            view.getUint32(off, true) === 0x04034b50 &&
            view.getUint16(off + 26, true) === slide1Name.byteLength &&
            Buffer.compare(
              Buffer.from(exported.bytes.subarray(off + 30, off + 30 + slide1Name.byteLength)),
              slide1Name,
            ) === 0
          ) {
            const versionNeeded = view.getUint16(off + 4, true);
            const method = view.getUint16(off + 8, true);
            assert.strictEqual(method, 8);
            assert.isAtLeast(versionNeeded, 20);
            slide1LocalHeaderFound = true;
            break;
          }
        }
        assert.isTrue(slide1LocalHeaderFound);

        // 7. Rotated subtitled chart rotates header `<p:sp>` and chart `<p:graphicFrame>` rigidly
        //    around the combined box center (90° shifts header center right and chart center left).
        const subtitledChart: StudioChartSpec = {
          id: "chart-rot-sub",
          kind: "column",
          title: "Rigid Title",
          subtitle: "Rigid Subtitle",
          categories: ["Q1", "Q2"],
          series: [{ id: "s1", name: "Rev", values: [12, 24] }],
        };
        const subExported = yield* exportSlidesToPptxEffect({
          title: "Rotated Subtitled Chart",
          deck: {
            schemaVersion: studioSlidesSchemaVersion,
            width: studioSlideWidth,
            height: studioSlideHeight,
            theme: defaultStudioSlideTheme,
            slides: [
              {
                id: "s-sub",
                elements: [
                  {
                    id: "c-sub",
                    kind: "chart",
                    x: 200,
                    y: 200,
                    width: 400,
                    height: 200,
                    chartId: subtitledChart.id,
                    rotation: 90,
                    opacity: 0.7,
                  },
                ],
              },
            ],
          },
          charts: [subtitledChart],
          resolvedAssets: {},
        });
        const subZip = openSafeZip(subExported.bytes);
        const subSlideXml = yield* Effect.promise(() =>
          subZip.readEntryText("ppt/slides/slide1.xml"),
        );
        const subDoc = parseSafeXml(subSlideXml);
        assert.isNotNull(subDoc);
        const subTree = xmlChild(xmlChild(subDoc, "cSld")!, "spTree")!;
        const headerSp = xmlChildren(subTree, "sp")[0];
        const chartGf = xmlChildren(subTree, "graphicFrame")[0];
        assert.isDefined(headerSp);
        assert.isDefined(chartGf);
        const headerXfrm = xmlChild(xmlChild(headerSp, "spPr")!, "xfrm")!;
        const chartXfrm = xmlChild(chartGf, "xfrm")!;
        const rot90 = String(90 * 60_000);
        assert.strictEqual(headerXfrm.attrs.rot, rot90);
        assert.strictEqual(chartXfrm.attrs.rot, rot90);
        // Header center shifted right (`x` > 200px) and chart center shifted left (`x` < 200px) at 90°.
        const headerOffX = Number(xmlChild(headerXfrm, "off")!.attrs.x);
        const chartOffX = Number(xmlChild(chartXfrm, "off")!.attrs.x);
        assert.isAbove(headerOffX, chartOffX);
        assert.include(subSlideXml, '<a:alpha val="70000"/>');
      }),
  );

  it.effect(
    "emits a deduplicated fidelity warning when imported PPTX groups are rotated or flipped, but not for 0°/360°",
    () =>
      Effect.gen(function* () {
        // 1. Rotated group (90°) + flipped group (flipH="1") + flipV="1" -> deduplicated to ONE warning.
        const transformedPptx = buildMinimalPptxWithSlideXml(
          makeGroupSlideXml(
            makeGroupXml('rot="5400000"', "Rotated 90") +
              makeGroupXml('flipH="1"', "Flipped H") +
              makeGroupXml('flipV="1"', "Flipped V"),
          ),
        );
        const parsedTransformed = yield* Effect.promise(() => parsePptxDeck(transformedPptx));
        const transformedWarnings = parsedTransformed.slides[0]?.warnings.filter(
          (w) => w.kind === "unsupported_graphic" && w.label === "Transformed group",
        );
        assert.isDefined(transformedWarnings);
        assert.lengthOf(transformedWarnings, 1);
        assert.include(transformedWarnings[0]!.detail, "Rotated or flipped");

        // 2. Pure flipH without rotation still warns.
        const flippedOnlyPptx = buildMinimalPptxWithSlideXml(
          makeGroupSlideXml(makeGroupXml('flipH="1"', "Only flipped")),
        );
        const parsedFlipped = yield* Effect.promise(() => parsePptxDeck(flippedOnlyPptx));
        assert.isTrue(
          parsedFlipped.warnings.some(
            (w) => w.kind === "unsupported_graphic" && w.label === "Transformed group",
          ),
        );

        // 3. Identity rotation (0° and 360° = 21600000) emits ZERO warnings.
        const identityPptx = buildMinimalPptxWithSlideXml(
          makeGroupSlideXml(
            makeGroupXml('rot="0"', "Zero deg") + makeGroupXml('rot="21600000"', "Full 360 deg"),
          ),
        );
        const parsedIdentity = yield* Effect.promise(() => parsePptxDeck(identityPptx));
        assert.lengthOf(parsedIdentity.warnings, 0);
      }),
  );
});
