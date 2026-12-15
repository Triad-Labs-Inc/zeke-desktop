import type { StudioScope } from "@zeke/shared";
import { Effect, Layer } from "effect";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { snapshotChatWorkArtifacts } from "../src/main/studio/StudioArtifacts.ts";
import {
  StudioDirectories,
  StudioDirectoriesConfig,
  StudioFileShell,
} from "../src/main/studio/StudioDirectories.ts";
import { readStudioArtifactPreviewBytes } from "../src/main/studio/studioPreviewReader.ts";
import { OfficeParseError, openSafeZip } from "../src/renderer/lib/office/ooxmlZip.ts";
import { parsePptxDeck } from "../src/renderer/lib/office/parsePptx.ts";
import { parseXlsxWorkbook } from "../src/renderer/lib/office/parseXlsx.ts";
import { buildTestZip, makeSamplePptx, makeSampleXlsx } from "./studioOfficeFixtures.ts";

const compressDeflate = (raw: Uint8Array): Uint8Array => new Uint8Array(deflateRawSync(raw));

const tempDirs: Array<string> = [];
const makeTempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "zeke-studio-preview-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Sandboxed OOXML XLSX/PPTX parsers & security caps", () => {
  it("parses real multi-sheet .xlsx workbooks with frozen panes, currency/percent/date formatting, and formulas", async () => {
    const workbook = await parseXlsxWorkbook(makeSampleXlsx(compressDeflate));
    expect(workbook.sheets).toHaveLength(2);
    expect(workbook.truncated).toBe(false);

    const rev = workbook.sheets[0]!;
    expect(rev.name).toBe("Revenue");
    expect(rev.frozenRows).toBe(1);
    expect(rev.frozenCols).toBe(1);

    const byRef = new Map(rev.cells.map((c) => [c.ref, c]));
    expect(byRef.get("A1")?.display).toBe("Quarter");
    expect(byRef.get("B2")?.display).toBe("$1,250.50");
    expect(byRef.get("C2")?.display).toBe("12.50%");
    expect(byRef.get("D2")?.display).toBe("2026-03-15");
    expect(byRef.get("B4")?.formula).toBe("=SUM(B2:B3)");
    expect(byRef.get("B4")?.display).toBe("$3,750.50");

    const assumptions = workbook.sheets[1]!;
    expect(assumptions.name).toBe("Assumptions");
    expect(assumptions.cells.find((c) => c.ref === "A1")?.display).toBe("Active");
    expect(assumptions.cells.find((c) => c.ref === "B1")?.display).toBe("TRUE");
  });

  it("parses real multi-slide .pptx decks with tables, speaker notes, and raster-only PNG images while dropping SVG/HTML", async () => {
    const deck = await parsePptxDeck(makeSamplePptx(compressDeflate));
    expect(deck.slides).toHaveLength(2);
    expect(deck.aspectRatio).toBeCloseTo(16 / 9, 2);

    const slide1 = deck.slides[0]!;
    expect(slide1.title).toBe("Q4 Revenue Review");
    expect(slide1.notes).toBe("Emphasize enterprise momentum.");
    const bullets = slide1.elements.find((e) => e.kind === "text" && e.role === "body");
    expect(bullets?.kind === "text" && bullets.paragraphs).toHaveLength(2);

    const slide2 = deck.slides[1]!;
    const table = slide2.elements.find((e) => e.kind === "table");
    expect(table?.kind === "table" && table.rows).toEqual([
      ["Region", "Revenue"],
      ["NA", "$2.4M"],
    ]);

    // ONLY the magic-byte-verified PNG survives; evil.svg is strictly excluded!
    const images = slide2.elements.filter((e) => e.kind === "image");
    expect(images).toHaveLength(1);
    expect(images[0]?.kind === "image" && images[0].mimeType).toBe("image/png");
    expect(images[0]?.kind === "image" && images[0].alt).toBe("Quarterly chart");
  });

  it("rejects zip bombs (even with forged uncompressed header sizes), entry-count bombs, path traversal, and XXE", async () => {
    // 1. Zip bomb with forged small header size claiming 100 bytes while inflating to 64 KB over a 16 KB cap.
    const rawBomb = new Uint8Array(64 * 1024).fill(0x41);
    const bombArchive = buildTestZip([
      {
        name: "xl/workbook.xml",
        content: rawBomb,
        compressedPayload: compressDeflate(rawBomb),
        forgeUncompressedSize: 100,
      },
    ]);
    await expect(
      parseXlsxWorkbook(bombArchive, {
        zipLimits: {
          maxArchiveBytes: 1024 * 1024,
          maxEntryCount: 64,
          maxEntryUncompressedBytes: 16 * 1024,
          maxTotalUncompressedBytes: 32 * 1024,
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OfficeParseError && err.code === "uncompressed_cap",
    );

    // 2. Entry-count bomb (> 512 entries).
    const tooManyEntries = buildTestZip(
      Array.from({ length: 520 }, (_u, i) => ({ name: `f${i}.txt`, content: "x" })),
    );
    let entryBombError: unknown;
    try {
      openSafeZip(tooManyEntries);
    } catch (err) {
      entryBombError = err;
    }
    expect(entryBombError).toBeInstanceOf(OfficeParseError);
    expect(entryBombError instanceof OfficeParseError ? entryBombError.code : null).toBe(
      "too_many_entries",
    );

    // 3. Path traversal entry.
    const traversalZip = buildTestZip([{ name: "../etc/passwd", content: "nope" }]);
    let traversalError: unknown;
    try {
      openSafeZip(traversalZip);
    } catch (err) {
      traversalError = err;
    }
    expect(traversalError).toBeInstanceOf(OfficeParseError);
    expect(traversalError instanceof OfficeParseError ? traversalError.code : null).toBe(
      "malformed_zip",
    );

    // 4. XXE / Billion Laughs DOCTYPE + ENTITY rejected immediately.
    const xxeXlsx = buildTestZip([
      {
        name: "xl/workbook.xml",
        content: `<?xml version="1.0"?>
          <!DOCTYPE foo [ <!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;"> ]>
          <workbook><sheets><sheet name="&lol2;" sheetId="1"/></sheets></workbook>`,
      },
    ]);
    await expect(parseXlsxWorkbook(xxeXlsx)).rejects.toSatisfy(
      (err: unknown) => err instanceof OfficeParseError && err.code === "xxe_rejected",
    );
  });

  it("reads scoped preview bytes from snapshots and attaches optional companion PDF for .pptx Tier 2", async () => {
    const root = makeTempDir();
    const scope: StudioScope = { accountId: "acct-preview", workspaceId: "ws-preview" };
    const shellLayer = Layer.succeed(StudioFileShell, {
      pickFiles: () => Effect.succeed([]),
      pickSavePath: () => Effect.succeed(null),
      showItemInFolder: () => Effect.void,
      openPath: () => Effect.succeed(""),
      trashItem: () => Effect.void,
    });
    const dirsLayer = StudioDirectories.layer.pipe(
      Layer.provide([
        shellLayer,
        Layer.succeed(StudioDirectoriesConfig, {
          studioRoot: path.join(root, "studio"),
          buildServerKey: "so.zeke.desktop:prod",
        }),
      ]),
    );
    const storeLayer = StudioStore.layer({ storageRoot: path.join(root, "db") });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;
          yield* store.openScope(scope);
          const chat = yield* store.createChat(scope, { title: "Deck Chat" });
          const chatPaths = yield* dirs.ensureChatDirectories(scope, chat.chatId);

          const runTarget = {
            providerInstanceId: "claude-code:local",
            provider: "claude-code" as const,
            model: "claude-sonnet-4-6",
            options: { permissionMode: "supervised" as const, reasoningEffort: "medium" as const },
          };
          const run1 = yield* store.startRun(scope, {
            chatId: chat.chatId,
            clientRequestId: "req-v1",
            prompt: "Build pitch deck v1",
            target: runTarget,
          });
          yield* store.transitionRun(scope, { runId: run1.run.runId, to: "running" });
          yield* store.transitionRun(scope, { runId: run1.run.runId, to: "completed" });

          const pptxBytes = makeSamplePptx(compressDeflate);
          const pdfBytes = new TextEncoder().encode("%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF");
          writeFileSync(path.join(chatPaths.workDir, "pitch.pptx"), pptxBytes);
          writeFileSync(path.join(chatPaths.workDir, "pitch.pdf"), pdfBytes);
          writeFileSync(path.join(chatPaths.workDir, "later-pdf.pptx"), pptxBytes);

          const scan = yield* snapshotChatWorkArtifacts(
            store,
            dirs,
            scope,
            chat.chatId,
            run1.run.runId,
          );
          const pptxArtifact = scan.createdVersions.find(
            (v) => v.artifact.relativePath === "pitch.pptx",
          )?.artifact;
          const laterPdfDeck = scan.createdVersions.find(
            (v) => v.artifact.relativePath === "later-pdf.pptx",
          )?.artifact;
          expect(pptxArtifact).toBeDefined();
          expect(laterPdfDeck).toBeDefined();

          const preview = yield* readStudioArtifactPreviewBytes(
            store,
            dirs,
            scope,
            pptxArtifact!.artifactId,
            1,
          );
          expect(preview.ok).toBe(true);
          expect(preview.ok ? preview.data.bytes.byteLength : -1).toBe(pptxBytes.byteLength);
          expect(preview.ok ? preview.data.companionPdf?.bytes.byteLength : -1).toBe(
            pdfBytes.byteLength,
          );

          // A new `.pptx` v2 from run-2 alongside an updated `pitch.pdf` v2 from run-2:
          // - Historical `pitch.pptx` v1 stays paired with `pitch.pdf` v1 (same runId), never v2.
          // - Historical `later-pdf.pptx` v1 (which had NO PDF in run-1) receives `undefined`
          //   instead of run-2's newer `later-pdf.pdf`, while latest `later-pdf.pptx` v2 receives it.
          const run2 = yield* store.startRun(scope, {
            chatId: chat.chatId,
            clientRequestId: "req-v2",
            prompt: "Update pitch deck v2",
            target: runTarget,
          });
          yield* store.transitionRun(scope, { runId: run2.run.runId, to: "running" });
          yield* store.transitionRun(scope, { runId: run2.run.runId, to: "completed" });
          writeFileSync(
            path.join(chatPaths.workDir, "pitch.pptx"),
            Buffer.concat([pptxBytes, Buffer.from(" ")]),
          );
          writeFileSync(
            path.join(chatPaths.workDir, "pitch.pdf"),
            new TextEncoder().encode("%PDF-1.4\n% v2 companion\n%%EOF"),
          );
          writeFileSync(
            path.join(chatPaths.workDir, "later-pdf.pptx"),
            Buffer.concat([pptxBytes, Buffer.from("  ")]),
          );
          writeFileSync(
            path.join(chatPaths.workDir, "later-pdf.pdf"),
            new TextEncoder().encode("%PDF-1.4\n% run-2 only\n%%EOF"),
          );
          yield* snapshotChatWorkArtifacts(store, dirs, scope, chat.chatId, run2.run.runId);

          const historicalV1 = yield* readStudioArtifactPreviewBytes(
            store,
            dirs,
            scope,
            pptxArtifact!.artifactId,
            1,
          );
          expect(historicalV1.ok).toBe(true);
          expect(historicalV1.ok ? historicalV1.data.companionPdf?.versionNumber : -1).toBe(1);

          const latestV2 = yield* readStudioArtifactPreviewBytes(
            store,
            dirs,
            scope,
            pptxArtifact!.artifactId,
            2,
          );
          expect(latestV2.ok).toBe(true);
          expect(latestV2.ok ? latestV2.data.companionPdf?.versionNumber : -1).toBe(2);

          const historicalUnpairedV1 = yield* readStudioArtifactPreviewBytes(
            store,
            dirs,
            scope,
            laterPdfDeck!.artifactId,
            1,
          );
          expect(historicalUnpairedV1.ok).toBe(true);
          expect(
            historicalUnpairedV1.ok ? historicalUnpairedV1.data.companionPdf : "unexpected",
          ).toBeUndefined();

          const latestPairedV2 = yield* readStudioArtifactPreviewBytes(
            store,
            dirs,
            scope,
            laterPdfDeck!.artifactId,
            2,
          );
          expect(latestPairedV2.ok).toBe(true);
          expect(latestPairedV2.ok ? latestPairedV2.data.companionPdf?.versionNumber : -1).toBe(1);

          // Soft-deleted chat refuses preview byte reads.
          yield* store.softDeleteChat(scope, chat.chatId);
          const deletedPreview = yield* readStudioArtifactPreviewBytes(
            store,
            dirs,
            scope,
            pptxArtifact!.artifactId,
            1,
          );
          expect(deletedPreview.ok).toBe(false);
        }).pipe(Effect.provide(Layer.merge(dirsLayer, storeLayer))),
      ),
    );
  });

  it("keeps parsing subsequent rows after a wide XLSX row exceeding 256 columns", async () => {
    const wideXlsx = buildTestZip([
      {
        name: "xl/workbook.xml",
        content: `<?xml version="1.0"?>
          <workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
            <sheets><sheet name="Wide" sheetId="1" r:id="rId1"/></sheets>
          </workbook>`,
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        content: `<?xml version="1.0"?>
          <Relationships>
            <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
          </Relationships>`,
      },
      {
        name: "xl/worksheets/sheet1.xml",
        content: `<?xml version="1.0"?>
          <worksheet>
            <sheetData>
              <row r="1">
                <c r="A1" t="inlineStr"><is><t>Header</t></is></c>
                <c r="ZZ1" t="inlineStr"><is><t>OutOfRange</t></is></c>
              </row>
              <row r="2">
                <c r="A2" t="inlineStr"><is><t>Row2Survived</t></is></c>
              </row>
            </sheetData>
          </worksheet>`,
      },
    ]);

    const workbook = await parseXlsxWorkbook(wideXlsx);
    expect(workbook.truncated).toBe(true);
    const sheet = workbook.sheets[0]!;
    expect(sheet.cells.find((c) => c.ref === "A1")?.display).toBe("Header");
    expect(sheet.cells.find((c) => c.ref === "ZZ1")).toBeUndefined();
    expect(sheet.cells.find((c) => c.ref === "A2")?.display).toBe("Row2Survived");
  });

  it("caches failed oversized PPTX media so repeated <p:pic> refs never amplify decompression", async () => {
    const bombPng = new Uint8Array(40 * 1024).fill(0x41);
    bombPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const repeatedPics = Array.from(
      { length: 6 },
      (_u, idx) =>
        `<p:pic><p:nvPicPr><p:cNvPr id="${idx + 10}" name="bomb-${idx}"/></p:nvPicPr><p:blipFill><a:blip r:embed="rIdBomb"/></p:blipFill></p:pic>`,
    ).join("");

    const hostilePptx = buildTestZip([
      {
        name: "ppt/presentation.xml",
        content: `<?xml version="1.0"?>
          <p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
            <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
            <p:sldSz cx="12192000" cy="6858000"/>
          </p:presentation>`,
      },
      {
        name: "ppt/_rels/presentation.xml.rels",
        content: `<?xml version="1.0"?>
          <Relationships>
            <Relationship Id="rId1" Target="slides/slide1.xml"/>
          </Relationships>`,
      },
      {
        name: "ppt/slides/slide1.xml",
        content: `<?xml version="1.0"?>
          <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
            <p:cSld><p:spTree>
              <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Safe Title</a:t></a:r></a:p></p:txBody></p:sp>
              ${repeatedPics}
            </p:spTree></p:cSld>
          </p:sld>`,
      },
      {
        name: "ppt/slides/_rels/slide1.xml.rels",
        content: `<?xml version="1.0"?>
          <Relationships>
            <Relationship Id="rIdBomb" Target="../media/bomb.png"/>
          </Relationships>`,
      },
      {
        name: "ppt/media/bomb.png",
        content: bombPng,
        compressedPayload: compressDeflate(bombPng),
        forgeUncompressedSize: 64,
      },
    ]);

    const deck = await parsePptxDeck(hostilePptx, {
      zipLimits: {
        maxArchiveBytes: 1024 * 1024,
        maxEntryCount: 64,
        maxEntryUncompressedBytes: 16 * 1024,
        maxTotalUncompressedBytes: 40 * 1024,
      },
    });
    expect(deck.slides).toHaveLength(1);
    expect(deck.truncated).toBe(true);
    expect(deck.slides[0]?.title).toBe("Safe Title");
    expect(deck.slides[0]?.elements.filter((e) => e.kind === "image")).toHaveLength(0);
  });

  it("formats scientific notation, elapsed durations (>24h), time-of-day, and datetime seconds accurately in XLSX", async () => {
    const specialXlsx = buildTestZip([
      {
        name: "xl/workbook.xml",
        content: `<?xml version="1.0"?>
          <workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
            <sheets><sheet name="Formats" sheetId="1" r:id="rId1"/></sheets>
          </workbook>`,
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        content: `<?xml version="1.0"?>
          <Relationships>
            <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
          </Relationships>`,
      },
      {
        name: "xl/styles.xml",
        content: `<?xml version="1.0"?>
          <styleSheet>
            <numFmts count="2">
              <numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"/>
              <numFmt numFmtId="165" formatCode="[m]:ss"/>
            </numFmts>
            <cellXfs count="6">
              <xf numFmtId="0"/>
              <xf numFmtId="11"/>
              <xf numFmtId="46"/>
              <xf numFmtId="21"/>
              <xf numFmtId="164"/>
              <xf numFmtId="165"/>
            </cellXfs>
          </styleSheet>`,
      },
      {
        name: "xl/worksheets/sheet1.xml",
        content: `<?xml version="1.0"?>
          <worksheet>
            <sheetData>
              <row r="1">
                <c r="A1" s="1"><v>0.000001</v></c>
                <c r="B1" s="1"><v>12345</v></c>
                <c r="C1" s="2"><v>1.5003472222222222</v></c>
                <c r="D1" s="3"><v>0.5208912037037037</v></c>
                <c r="E1" s="4"><v>46096.520891203704</v></c>
                <c r="F1" s="5"><v>0.052083333333333336</v></c>
              </row>
            </sheetData>
          </worksheet>`,
      },
    ]);

    const workbook = await parseXlsxWorkbook(specialXlsx);
    const byRef = new Map(workbook.sheets[0]!.cells.map((c) => [c.ref, c.display]));
    expect(byRef.get("A1")).toBe("1.00E-06");
    expect(byRef.get("B1")).toBe("1.23E+04");
    expect(byRef.get("C1")).toBe("36:00:30");
    expect(byRef.get("D1")).toBe("12:30:05");
    expect(byRef.get("E1")).toBe("2026-03-15 12:30:05");
    expect(byRef.get("F1")).toBe("75:00");
  });

  it("marks PPTX decks truncated when slide count or per-slide element limits drop content", async () => {
    const truncatedBySlides = await parsePptxDeck(makeSamplePptx(compressDeflate), {
      maxSlides: 1,
    });
    expect(truncatedBySlides.slides).toHaveLength(1);
    expect(truncatedBySlides.truncated).toBe(true);

    const manyShapes = Array.from(
      { length: 260 },
      (_u, i) => `<p:sp><p:txBody><a:p><a:r><a:t>Item ${i}</a:t></a:r></a:p></p:txBody></p:sp>`,
    ).join("");
    const densePptx = buildTestZip([
      {
        name: "ppt/presentation.xml",
        content: `<?xml version="1.0"?>
          <p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
            <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
          </p:presentation>`,
      },
      {
        name: "ppt/_rels/presentation.xml.rels",
        content: `<?xml version="1.0"?>
          <Relationships>
            <Relationship Id="rId1" Target="slides/slide1.xml"/>
          </Relationships>`,
      },
      {
        name: "ppt/slides/slide1.xml",
        content: `<?xml version="1.0"?>
          <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
            <p:cSld><p:spTree>${manyShapes}</p:spTree></p:cSld>
          </p:sld>`,
      },
    ]);

    const truncatedByElements = await parsePptxDeck(densePptx);
    expect(truncatedByElements.truncated).toBe(true);
    expect(truncatedByElements.slides[0]?.elements.length).toBe(250);
  });
});
