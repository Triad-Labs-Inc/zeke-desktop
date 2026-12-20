import { assert, describe, it } from "@effect/vitest";
import {
  defaultStudioSlideTheme,
  extractSheetsWorkbookFromEnvelope,
  extractSlidesDeckFromEnvelope,
  replaceSlideInDeck,
  type StudioChartSpec,
  studioDocumentSchemaVersion,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
  type StudioSheetsWorkbook,
} from "@zeke/shared";
import { Effect } from "effect";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import { StudioStore, studioSchemaVersion } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import {
  buildStudioHandoffPackage,
  maxHandoffChars,
  maxHandoffMessages,
} from "../src/main/studio/studioContextHandoff.ts";
import type { StudioSlidesPdfPrintRequest } from "../src/main/studio/studioSlidesPdfExport.ts";
import { openSafeZip } from "../src/office/ooxmlZip.ts";
import { parseXlsxWorkbook } from "../src/office/parseXlsx.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { HarnessAdapter } from "../src/runner/HarnessAdapter.ts";

type HarnessRunInput = Parameters<HarnessAdapter["startRun"]>[0];
import { makeTestDocumentOps } from "./studioCheckpointTestHelpers.ts";
import { cleanupTempDirs, makeTempDir, waitForEffect } from "./studioRunnerTestHelpers.ts";
import {
  makeStudioHarness,
  scopeA,
  scopeB,
  scopeOtherAccount,
  wsAId,
  wsBId,
  wsOtherId,
} from "./studioServiceTestHelpers.ts";
import { chartEntriesInOrder } from "./studioSlidesFixtures.ts";

afterEach(cleanupTempDirs);

const tinyPngBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);
const fakePdfBytes = new TextEncoder().encode(
  "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n",
);

const makeSlidesFixture = (libraryFileId: string, title: string, token: string) => {
  const assetId = "asset-png";
  const chart: StudioChartSpec = {
    id: "chart-q-rev",
    kind: "column",
    title: "Quarterly Revenue",
    categories: ["Q1", "Q2", "Q3", "Q4"],
    series: [{ id: "actual", name: "Actual", values: [0, 120, 185, 260] }],
    valueAxis: { format: "currency", unit: "$" },
    legendPosition: "bottom",
    showDataLabels: true,
  };
  const deck: StudioSlidesDeck = {
    schemaVersion: studioSlidesSchemaVersion,
    width: studioSlideWidth,
    height: studioSlideHeight,
    theme: { ...defaultStudioSlideTheme },
    slides: [
      {
        id: "slide-1",
        title,
        notes: `Board notes for ${token}`,
        elements: [
          {
            id: "s1-title",
            kind: "text",
            x: 64,
            y: 48,
            width: 1152,
            height: 80,
            paragraphs: [{ runs: [{ text: `${title} (${token})` }] }],
            fontSize: 40,
            fontWeight: "bold",
          },
          {
            id: "s1-img",
            kind: "image",
            x: 64,
            y: 160,
            width: 320,
            height: 200,
            assetId,
            fit: "contain",
            alt: "Quarterly chart visual",
          },
          { id: "s1-chart", kind: "chart", x: 420, y: 160, width: 780, height: 440, chart },
        ],
      },
    ],
  };
  return {
    chart,
    deck,
    initialDocument: {
      schemaVersion: studioDocumentSchemaVersion,
      kind: "slides" as const,
      docId: `doc-${token.toLowerCase()}`,
      title,
      elements: [],
      assets: [{ assetId, libraryFileId, mimeType: "image/png" }],
      charts: [],
      metadata: {},
      body: { deck },
    },
  };
};

const makeBudgetWorkbook = (token: string): StudioSheetsWorkbook => ({
  schemaVersion: 1,
  sheets: [
    {
      sheetId: "sheet-summary",
      name: "Summary",
      index: 0,
      frozenRows: 1,
      cells: {
        A1: { input: "Metric", style: { bold: true } },
        B1: { input: "Amount", style: { bold: true } },
        A2: { input: `Staffing (${token})` },
        B2: { input: "0", numberFormat: "$#,##0" },
        A3: { input: "Cloud" },
        B3: { input: "500", numberFormat: "$#,##0" },
        A4: { input: "Total Budget" },
        B4: { input: "0", numberFormat: "$#,##0" },
      },
    },
    {
      sheetId: "sheet-hiring",
      name: "Hiring",
      index: 1,
      cells: {
        A1: { input: "Role", style: { bold: true } },
        B1: { input: "Headcount", style: { bold: true } },
        A2: { input: "Engineers" },
        B2: { input: "4" },
        A3: { input: "Bonus Pool" },
        B3: { input: "250" },
      },
    },
  ],
  charts: [],
});

const claudeTarget = (
  permissionMode: "supervised" | "allow_edits" | "full_access",
  extra?: Record<string, unknown>,
) => ({
  providerInstanceId: "claude-code:default",
  provider: "claude-code" as const,
  model: "claude-sonnet-4-6",
  options: { permissionMode, ...(extra !== undefined ? { extra } : {}) },
});

const requireOk = <A>(res: { readonly ok: true; readonly data: A } | { readonly ok: false }): A => {
  assert.isTrue(res.ok);
  if (!res.ok) throw new Error("Expected ok result");
  return res.data;
};

const waitForRunCompleted = (studio: Studio["Service"], chatId: string, runId: string) =>
  waitForEffect(() =>
    studio
      .getChatPage(chatId)
      .pipe(
        Effect.map(
          (ans) =>
            ans.ok && ans.data.runs.some((r) => r.runId === runId && r.status === "completed"),
        ),
      ),
  );

describe("Studio M1 combined end-to-end workflow regression suite", () => {
  it.effect(
    "Journey 1: 3-provider handoff (Claude -> Antigravity -> Codex) preserves fileId isolation, scoped relativePath patching, version restore, and permission narrowing",
    () =>
      Effect.gen(function* () {
        const agyInputs: Array<HarnessRunInput> = [];
        const codexInputs: Array<HarnessRunInput> = [];
        let claudeFixture: ReturnType<typeof makeSlidesFixture> | null = null;
        let claudeCreatedFileId: string | null = null;
        let claudeCreatedVersionId: string | null = null;
        let agyPatchedFileId: string | null = null;
        let agyPatchedVersionNumber: number | null = null;

        const baseClaude = makeFakeAdapter({
          provider: "claude-code",
          models: ["claude-sonnet-4-6"],
        });
        const baseAgy = makeFakeAdapter({ provider: "antigravity", models: ["gemini-3.1-pro"] });
        const baseCodex = makeFakeAdapter({ provider: "codex", models: ["gpt-5.4"] });

        const adapters: ReadonlyArray<HarnessAdapter> = [
          {
            ...baseClaude,
            startRun: async (input) => {
              if (claudeFixture !== null && input.documentOps !== undefined) {
                const res = await input.documentOps.create({
                  kind: "slides",
                  title: "Quarterly Review",
                  initialDocument: claudeFixture.initialDocument,
                });
                assert.isTrue(res.ok, "Claude documentOps.create should succeed inside Turn 1");
                if (res.ok && "file" in res.data && "version" in res.data) {
                  claudeCreatedFileId = res.data.file.fileId;
                  claudeCreatedVersionId = res.data.version.versionId;
                }
              }
              return baseClaude.startRun(input);
            },
          },
          {
            ...baseAgy,
            startRun: async (input) => {
              agyInputs.push(input);
              if (
                claudeFixture !== null &&
                claudeCreatedVersionId !== null &&
                input.documentOps !== undefined
              ) {
                const v2Deck = replaceSlideInDeck(claudeFixture.deck, "slide-1", (s) => ({
                  ...s,
                  title: "Quarterly Review v2 (Patched by Antigravity)",
                }));
                const res = await input.documentOps.patch({
                  fileId: "Quarterly-Review.slides.json",
                  expectedBaseVersionId: claudeCreatedVersionId,
                  ops: [{ op: "replace_body", body: { deck: v2Deck } }],
                });
                assert.isTrue(
                  res.ok,
                  "Antigravity documentOps.patch via scoped relativePath should succeed inside Turn 2",
                );
                if (res.ok && "file" in res.data && "version" in res.data) {
                  agyPatchedFileId = res.data.file.fileId;
                  agyPatchedVersionNumber = res.data.version.versionNumber;
                }
              }
              return baseAgy.startRun(input);
            },
          },
          {
            ...baseCodex,
            startRun: (input) => {
              codexInputs.push(input);
              return baseCodex.startRun(input);
            },
          },
        ];

        const dropDir = makeTempDir("zeke-e2e-j1-drop-");
        const pngPath = path.join(dropDir, "brand-mark.png");
        writeFileSync(pngPath, tinyPngBytes);
        const harness = makeStudioHarness({ adapters: () => adapters });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const chatA = yield* studio.createChat({ title: "Quarterly Review Chat" });
          const chatB = yield* studio.createChat({ title: "Confidential Strategy" });
          assert.isTrue(chatA.ok && chatB.ok);
          if (!chatA.ok || !chatB.ok) return;

          // Secret document in unrelated Chat B must never leak into Chat A's handoff.
          const secretDoc = requireOk(
            yield* studio.createDocument({
              kind: "slides",
              title: "Secret Chat B",
              chatId: chatB.data.chatId,
              expectedScope: scopeA,
            }),
          );
          assert.strictEqual(secretDoc.file.relativePath, "Secret-Chat-B.slides.json");

          const importedImg = requireOk(
            yield* studio.importAttachments({
              chatId: chatA.data.chatId,
              filePaths: [pngPath],
              expectedScope: scopeA,
            }),
          );
          const pngFileId = importedImg[0]!.fileId!;

          // Turn 1: Claude (`allow_edits`) creates Quarterly-Review.slides.json via runner `documentOps` bridge.
          claudeFixture = makeSlidesFixture(pngFileId, "Quarterly Review", "J1Token");
          const turn1 = requireOk(
            yield* studio.startRun({
              chatId: chatA.data.chatId,
              clientRequestId: "e2e-j1-turn-1",
              prompt: "Draft the Quarterly Review deck with our brand mark and revenue chart.",
              target: claudeTarget("allow_edits", { fakeScenario: "normal" }),
            }),
          );
          yield* waitForRunCompleted(studio, chatA.data.chatId, turn1.run.runId);
          assert.isNotNull(claudeCreatedFileId);
          const slideFileId = claudeCreatedFileId;

          // Turn 2: Antigravity (`supervised`) receives Chat A's exact fileId (not Chat B's secret doc)
          // and patches `Quarterly-Review.slides.json` via scoped relativePath INSIDE the run's `documentOps` bridge.
          const turn2 = requireOk(
            yield* studio.startRun({
              chatId: chatA.data.chatId,
              clientRequestId: "e2e-j1-turn-2",
              prompt: "Refine the Quarterly Review slides without modifying unrelated chats.",
              target: {
                providerInstanceId: "antigravity:default",
                provider: "antigravity",
                model: "gemini-3.1-pro",
                options: { permissionMode: "supervised", extra: { fakeScenario: "normal" } },
              },
            }),
          );
          yield* waitForRunCompleted(studio, chatA.data.chatId, turn2.run.runId);

          assert.strictEqual(agyInputs.length, 1);
          const agyPrompt = agyInputs[0]!.prompt;
          assert.include(agyPrompt, "[Studio documents:");
          assert.include(agyPrompt, `Quarterly-Review.slides.json (fileId: ${slideFileId})`);
          assert.isFalse(agyPrompt.includes("Secret-Chat-B.slides.json"));
          assert.isFalse(agyPrompt.includes(secretDoc.file.fileId));
          assert.strictEqual(agyPatchedFileId, slideFileId);
          assert.strictEqual(agyPatchedVersionNumber, 2);

          // Runner-attributed history (turn 1 made the first point, turn 2 the second), then
          // restore the first point as v3; only the latest copy stays uncompressed.
          const store = yield* StudioStore;
          const directories = yield* StudioDirectories;
          const points = yield* store.listLibraryCheckpoints(scopeA, slideFileId, 10);
          assert.deepStrictEqual(
            points.map((point) => point.sourceRunId),
            [turn2.run.runId, turn1.run.runId],
          );
          const docOps = makeTestDocumentOps(store, directories);
          const restoredPoint = yield* docOps.execute(
            { scope: scopeA, chatId: chatA.data.chatId, caller: "agent" },
            {
              operation: "history_restore",
              fileId: slideFileId,
              checkpointId: points[1]!.checkpointId,
            },
          );
          assert.isTrue(restoredPoint.ok, restoredPoint.ok ? "" : restoredPoint.message);

          const versions = requireOk(
            yield* studio.listLibraryFileVersions({ fileId: slideFileId, expectedScope: scopeA }),
          );
          assert.deepStrictEqual(
            versions.map((v) => v.versionNumber),
            [3],
          );
          const readRestored = requireOk(
            yield* studio.readDocument({ fileId: slideFileId, expectedScope: scopeA }),
          );
          assert.strictEqual(
            extractSlidesDeckFromEnvelope(readRestored.document)!.slides[0]!.title,
            "Quarterly Review",
          );

          // Turn 3: Codex requesting `full_access` after `supervised` is narrowed and durably persisted.
          const codexTarget = {
            providerInstanceId: "codex:default",
            provider: "codex" as const,
            model: "gpt-5.4",
            options: { permissionMode: "full_access" as const, extra: { fakeScenario: "normal" } },
          };
          const preview = requireOk(
            yield* studio.previewHandoff({
              chatId: chatA.data.chatId,
              target: codexTarget,
              expectedScope: scopeA,
            }),
          );
          assert.isTrue(preview.required && preview.permissionNarrowed);
          assert.strictEqual(preview.effectivePermissionMode, "supervised");

          const turn3 = requireOk(
            yield* studio.startRun({
              chatId: chatA.data.chatId,
              clientRequestId: "e2e-j1-turn-3",
              prompt: "Audit the restored slides deck.",
              target: codexTarget,
            }),
          );
          yield* waitForRunCompleted(studio, chatA.data.chatId, turn3.run.runId);

          assert.strictEqual(codexInputs.length, 1);
          assert.strictEqual(codexInputs[0]!.target.options.permissionMode, "supervised");

          const page = requireOk(yield* studio.getChatPage(chatA.data.chatId));
          const persistedTurn3 = page.runs.find((r) => r.runId === turn3.run.runId);
          assert.strictEqual(persistedTurn3?.target.options.permissionMode, "supervised");
          assert.strictEqual(
            page.handoffReceipts[turn3.run.runId]?.effectivePermissionMode,
            "supervised",
          );
          assert.strictEqual(page.handoffReceipts[turn3.run.runId]?.permissionNarrowed, true);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "Journey 2: offline Native Slides + Native Sheets round-trip (JSON/SVG/PPTX/PDF + companion cache + IronCalc/XLSX/CSV + FTS5)",
    () =>
      Effect.gen(function* () {
        const dropDir = makeTempDir("zeke-e2e-j2-drop-");
        const pngPath = path.join(dropDir, "chart-diagram.png");
        writeFileSync(pngPath, tinyPngBytes);

        const capturedPrints: Array<StudioSlidesPdfPrintRequest> = [];
        const harness = makeStudioHarness({
          slidesPdfPrinter: async (req) => {
            capturedPrints.push(req);
            return fakePdfBytes;
          },
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;

          // 1. Native Slides with numeric 0 chart + image asset -> JSON, SVG, PPTX, PDF + companion cache reuse.
          const imgImport = requireOk(
            yield* studio.importAttachments({
              chatId: null,
              filePaths: [pngPath],
              expectedScope: scopeA,
            }),
          );
          const fixture = makeSlidesFixture(
            imgImport[0]!.fileId!,
            "Board Operating Deck",
            "HeliosSlidesToken",
          );
          const createdSlides = requireOk(
            yield* studio.createDocument({
              kind: "slides",
              title: "Board Operating Deck",
              initialDocument: fixture.initialDocument,
              expectedScope: scopeA,
            }),
          );
          const slidesFileId = createdSlides.file.fileId;

          const jsonExp = requireOk(
            yield* studio.exportDocument({
              fileId: slidesFileId,
              format: "json",
              expectedScope: scopeA,
            }),
          );
          assert.include(jsonExp.contentUtf8 ?? "", "HeliosSlidesToken");

          const svgExp = requireOk(
            yield* studio.exportDocument({
              fileId: slidesFileId,
              format: "svg",
              chartId: fixture.chart.id,
              expectedScope: scopeA,
            }),
          );
          assert.strictEqual(svgExp.mimeType, "image/svg+xml");
          assert.include(svgExp.contentUtf8 ?? "", `data-chart-id="${fixture.chart.id}"`);

          const pptxExp = requireOk(
            yield* studio.exportDocument({
              fileId: slidesFileId,
              format: "pptx",
              expectedScope: scopeA,
            }),
          );
          const pptxZip = openSafeZip(
            new Uint8Array(Buffer.from(pptxExp.contentBase64!, "base64")),
          );
          assert.isTrue(pptxZip.entries.has("ppt/slides/slide1.xml"));
          const chartEntries = chartEntriesInOrder(pptxZip.entries.keys());
          assert.lengthOf(chartEntries, 1);
          const chartXml = yield* Effect.promise(() =>
            pptxZip.readEntryText(chartEntries[0] ?? ""),
          );
          assert.include(chartXml, "<c:v>0</c:v>");
          assert.include(chartXml, "<c:v>260</c:v>");

          const embeddedXlsxKey = Array.from(pptxZip.entries.keys()).find((k) =>
            k.startsWith("ppt/embeddings/"),
          );
          assert.isDefined(embeddedXlsxKey);
          const embeddedBytes = yield* Effect.promise(() =>
            pptxZip.readEntryBytes(embeddedXlsxKey),
          );
          const parsedEmbedded = yield* Effect.promise(() => parseXlsxWorkbook(embeddedBytes));
          assert.isTrue(
            parsedEmbedded.sheets.some((s) =>
              s.cells.some((c) => c.kind === "number" && c.display === "0"),
            ),
            "embedded chart XLSX must preserve numeric 0",
          );

          const pdfExp = requireOk(
            yield* studio.exportDocument({
              fileId: slidesFileId,
              format: "pdf",
              expectedScope: scopeA,
            }),
          );
          assert.strictEqual(capturedPrints.length, 1);
          assert.deepStrictEqual(
            Array.from(Buffer.from(pdfExp.contentBase64!, "base64")),
            Array.from(fakePdfBytes),
          );

          const preview = requireOk(
            yield* studio.readLibraryFilePreview({ fileId: slidesFileId, expectedScope: scopeA }),
          );
          assert.strictEqual(preview.kind, "slides");
          assert.strictEqual(capturedPrints.length, 1);
          if (preview.kind === "slides") {
            assert.isDefined(preview.companionPdfBytes);
            assert.deepStrictEqual(Array.from(preview.companionPdfBytes), Array.from(fakePdfBytes));
          }

          // 2. Native Sheets: create, patch cross-sheet formula + named range + SUM via IronCalc, export/re-import XLSX & CSV.
          const initialWb = makeBudgetWorkbook("AuroraSheetsToken");
          const createdSheets = requireOk(
            yield* studio.createDocument({
              kind: "sheets",
              title: "Headcount Budget",
              initialBody: { workbook: initialWb },
              expectedScope: scopeA,
            }),
          );
          const sheetsFileId = createdSheets.file.fileId;

          const patchedWb: StudioSheetsWorkbook = {
            ...initialWb,
            sheets: [
              {
                ...initialWb.sheets[0]!,
                cells: {
                  ...initialWb.sheets[0]!.cells,
                  B2: { input: "=Hiring!B2*100", numberFormat: "$#,##0" },
                  B4: { input: "=SUM(B2:B3)+BonusPool", numberFormat: "$#,##0" },
                },
              },
              initialWb.sheets[1]!,
            ],
            namedRanges: [{ name: "BonusPool", formula: "Hiring!$B$3" }],
          };
          const patchedSheets = requireOk(
            yield* studio.patchDocument({
              fileId: sheetsFileId,
              expectedBaseVersionId: createdSheets.version.versionId,
              ops: [{ op: "replace_body", body: { workbook: patchedWb } }],
              expectedScope: scopeA,
            }),
          );
          const evalWb = extractSheetsWorkbookFromEnvelope(patchedSheets.document)!;
          assert.strictEqual(evalWb.sheets[0]!.cells.B2?.value, 400);
          assert.strictEqual(evalWb.sheets[0]!.cells.B2?.formatted, "$400");
          assert.strictEqual(evalWb.sheets[0]!.cells.B4?.value, 1150);
          assert.strictEqual(evalWb.sheets[0]!.cells.B4?.formatted, "$1,150");

          const xlsxExp = requireOk(
            yield* studio.exportDocument({
              fileId: sheetsFileId,
              format: "xlsx",
              expectedScope: scopeA,
            }),
          );
          const csvExp = requireOk(
            yield* studio.exportDocument({
              fileId: sheetsFileId,
              format: "csv",
              expectedScope: scopeA,
            }),
          );

          const xlsxDiskPath = path.join(dropDir, "Headcount-Budget.xlsx");
          const csvDiskPath = path.join(dropDir, "Headcount-Budget.csv");
          writeFileSync(xlsxDiskPath, Buffer.from(xlsxExp.contentBase64!, "base64"));
          writeFileSync(csvDiskPath, csvExp.contentUtf8!, "utf8");

          const reattached = requireOk(
            yield* studio.importAttachments({
              chatId: null,
              filePaths: [xlsxDiskPath, csvDiskPath],
              expectedScope: scopeA,
            }),
          );
          const importedXlsxCopy = requireOk(
            yield* studio.importSpreadsheetCopy({
              fileId: reattached[0]!.fileId!,
              expectedScope: scopeA,
            }),
          );
          const importedCsvCopy = requireOk(
            yield* studio.importSpreadsheetCopy({
              fileId: reattached[1]!.fileId!,
              expectedScope: scopeA,
            }),
          );
          const readCsvCopy = requireOk(
            yield* studio.readDocument({
              fileId: importedCsvCopy.file.fileId,
              expectedScope: scopeA,
            }),
          );
          const csvWb = extractSheetsWorkbookFromEnvelope(readCsvCopy.document)!;
          assert.strictEqual(csvWb.sheets[0]!.cells.A4?.value, "Total Budget");
          assert.strictEqual(csvWb.sheets[0]!.cells.B4?.value, 1150);

          const readXlsxCopy = requireOk(
            yield* studio.readDocument({
              fileId: importedXlsxCopy.file.fileId,
              expectedScope: scopeA,
            }),
          );
          const rtWb = extractSheetsWorkbookFromEnvelope(readXlsxCopy.document)!;
          assert.strictEqual(rtWb.sheets[0]!.cells.B2?.input, "=Hiring!B2*100");
          assert.strictEqual(rtWb.sheets[0]!.cells.B2?.value, 400);
          assert.strictEqual(rtWb.sheets[0]!.cells.B4?.value, 1150);

          // 3. FTS5 search finds content in BOTH Slides and Sheets.
          yield* Effect.promise(() => studio.whenIndexIdle());
          const slideMatches = requireOk(
            yield* studio.searchLibraryFiles({ query: "HeliosSlidesToken", expectedScope: scopeA }),
          );
          const sheetMatches = requireOk(
            yield* studio.searchLibraryFiles({ query: "AuroraSheetsToken", expectedScope: scopeA }),
          );
          assert.isTrue(slideMatches.some((m) => m.fileId === slidesFileId));
          assert.isTrue(sheetMatches.some((m) => m.fileId === sheetsFileId));
        }).pipe(Effect.provide(harness.layer));
      }),
    { timeout: 25_000 },
  );

  it.effect(
    "Journey 3: 60-message long chat produces strictly bounded handoff package and accurate omission metadata",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const chat = yield* studio.createChat({ title: "Long Architecture Discussion" });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const chatId = chat.data.chatId;

          for (let turn = 1; turn <= 30; turn += 1) {
            const started = yield* store.startRun(scopeA, {
              chatId,
              clientRequestId: `long-turn-${turn}`,
              prompt:
                turn === 1
                  ? "Initial goal: build offline-first Studio workspace with strict isolation."
                  : `Turn ${turn} user follow-up ${"detail ".repeat(turn % 5 === 0 ? 120 : 8)}`,
              target: claudeTarget("supervised"),
              createdAt: new Date(Date.UTC(2026, 11, 17, 1, turn, 0)).toISOString(),
            });
            yield* store.transitionRun(scopeA, { runId: started.run.runId, to: "running" });
            yield* store.finishRun(scopeA, {
              runId: started.run.runId,
              status: "completed",
              assistantContent: `Turn ${turn} assistant analysis covering module ${turn}.`,
              at: new Date(Date.UTC(2026, 11, 17, 1, turn, 30)).toISOString(),
            });
          }

          const runs = yield* store.listRuns(scopeA, chatId);
          const messages = yield* store.listMessages(scopeA, chatId);
          assert.strictEqual(runs.length, 30);
          assert.strictEqual(messages.length, 60);

          const pkg = buildStudioHandoffPackage({
            currentRunId: null,
            reusableProviderSessionId: null,
            runs,
            messages,
          });
          const expectedOmitted = 60 - maxHandoffMessages;
          assert.isNotNull(pkg.promptBlock);
          assert.isAtMost(pkg.promptBlock.length, maxHandoffChars);
          assert.strictEqual(pkg.totalMessageCount, 60);
          assert.strictEqual(pkg.includedMessageCount, maxHandoffMessages);
          assert.strictEqual(pkg.omittedMessageCount, expectedOmitted);
          assert.include(pkg.promptBlock, "[Middle turns omitted for length.]");

          const preview = requireOk(
            yield* studio.previewHandoff({
              chatId,
              target: {
                providerInstanceId: "codex:default",
                provider: "codex",
                model: "gpt-5.4",
                options: { permissionMode: "supervised" },
              },
              expectedScope: scopeA,
            }),
          );
          assert.isTrue(preview.required);
          assert.isTrue(
            preview.omittedDetails.some((line) =>
              line.includes(`${expectedOmitted} earlier messages`),
            ),
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "Journey 4: cold restart reconciles interrupted run, compacts partial chunks, orphans approval, idles busy session, and accepts follow-up run",
    () =>
      Effect.gen(function* () {
        const storageRoot = makeTempDir("zeke-e2e-j4-db-");
        const studioRoot = makeTempDir("zeke-e2e-j4-root-");

        const crashedIds = yield* Effect.gen(function* () {
          const store = yield* StudioStore;
          yield* store.openScope(scopeA);

          const inspect = new DatabaseSync(store.scopeDbPath(scopeA), { readOnly: true });
          try {
            assert.strictEqual(
              inspect.prepare("PRAGMA user_version").get()?.user_version,
              studioSchemaVersion,
            );
            assert.strictEqual(inspect.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
          } finally {
            inspect.close();
          }

          const chat = yield* store.createChat(scopeA, { title: "Crash Recovery Chat" });
          const started = yield* store.startRun(scopeA, {
            chatId: chat.chatId,
            clientRequestId: "crash-run-1",
            prompt: "Summarize Q4 metrics",
            target: claudeTarget("supervised"),
          });
          yield* store.transitionRun(scopeA, { runId: started.run.runId, to: "running" });
          const chunk0 = yield* store.appendMessageChunk(scopeA, {
            runId: started.run.runId,
            delta: "Drafting Q4 ",
          });
          yield* store.appendMessageChunk(scopeA, {
            runId: started.run.runId,
            delta: "executive summary...",
          });
          const approval = yield* store.createApproval(scopeA, {
            runId: started.run.runId,
            kind: "command",
            title: "Run report script",
            plainSummary: "Run python build_report.py",
          });
          const session = yield* store.upsertProviderSession(scopeA, {
            chatId: chat.chatId,
            provider: "claude-code",
            providerInstanceId: "claude-code:default",
            nativeSessionRef: "claude-native-777",
            status: "busy",
          });
          yield* store.bindRunProviderSession(scopeA, started.run.runId, session.providerSessionId);
          return {
            chatId: chat.chatId,
            runId: started.run.runId,
            partialMessageId: chunk0.messageId,
            approvalId: approval.approvalId,
            sessionId: session.providerSessionId,
          };
        }).pipe(Effect.provide(StudioStore.layer({ storageRoot })));

        const reopened = makeStudioHarness({ storageRoot, studioRoot });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;

          const snap = yield* studio.getSnapshot;
          assert.deepStrictEqual(snap.scope, scopeA);
          assert.strictEqual(
            (yield* store.getRun(scopeA, crashedIds.runId))?.status,
            "interrupted",
          );

          const recoveredMsg = yield* store.getMessage(scopeA, crashedIds.partialMessageId);
          assert.strictEqual(recoveredMsg?.finalized, true);
          assert.strictEqual(recoveredMsg?.content, "Drafting Q4 executive summary...");
          assert.deepStrictEqual(
            yield* store.getMessageChunks(scopeA, crashedIds.partialMessageId),
            [],
          );

          assert.strictEqual(
            (yield* store.getApproval(scopeA, crashedIds.approvalId))?.status,
            "orphaned",
          );
          const recoveredSession = yield* store.getProviderSession(scopeA, crashedIds.sessionId);
          assert.strictEqual(recoveredSession?.status, "idle");
          assert.strictEqual(recoveredSession?.nativeSessionRef, "claude-native-777");

          const followUp = requireOk(
            yield* studio.startRun({
              chatId: crashedIds.chatId,
              clientRequestId: "post-crash-run-2",
              prompt: "Please finish the executive summary.",
              target: claudeTarget("supervised", { fakeScenario: "normal" }),
            }),
          );
          yield* waitForRunCompleted(studio, crashedIds.chatId, followUp.run.runId);
        }).pipe(Effect.provide(reopened.layer));
      }),
  );

  it.effect(
    "Journey 5: multi-account isolation & complete Account A removal leaves zero SQLite/WAL/file residuals while keeping Account B 100% intact",
    () =>
      Effect.gen(function* () {
        const dropDir = makeTempDir("zeke-e2e-j5-drop-");
        const notePath = path.join(dropDir, "attachment-note.txt");
        writeFileSync(notePath, "Account isolation verification attachment.", "utf8");
        const harness = makeStudioHarness();

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          const dbPathWs1 = store.scopeDbPath(scopeA);
          const dbPathWs2 = store.scopeDbPath(scopeB);
          const dbPathAcctB = store.scopeDbPath(scopeOtherAccount);
          const acctADir = dirs.accountDir("acct-a");
          const acctBDir = dirs.accountDir("acct-b");

          // Account A, Workspace 1: chat, slides v1->v2, attachment, previews dir.
          yield* harness.selectWorkspace("acct-a", wsAId);
          const chatA1 = requireOk(yield* studio.createChat({ title: "Acct A WS1 Chat" }));
          const docA1 = requireOk(
            yield* studio.createDocument({
              kind: "slides",
              title: "Acct A Deck",
              chatId: chatA1.chatId,
              expectedScope: scopeA,
            }),
          );
          requireOk(
            yield* studio.patchDocument({
              fileId: docA1.file.fileId,
              expectedBaseVersionId: docA1.version.versionId,
              ops: [{ op: "set_title", title: "Acct A Deck v2" }],
              expectedScope: scopeA,
            }),
          );
          requireOk(
            yield* studio.importAttachments({
              chatId: chatA1.chatId,
              filePaths: [notePath],
              expectedScope: scopeA,
            }),
          );
          yield* dirs.ensurePreviewsDir(scopeA);

          // Account A, Workspace 2: chat + sheets doc.
          yield* harness.selectWorkspace("acct-a", wsBId);
          const chatA2 = requireOk(yield* studio.createChat({ title: "Acct A WS2 Chat" }));
          requireOk(
            yield* studio.createDocument({
              kind: "sheets",
              title: "Acct A Model",
              chatId: chatA2.chatId,
              expectedScope: scopeB,
            }),
          );
          yield* Effect.promise(() => studio.whenIndexIdle());

          // Account B, Workspace 3: chat + slides v1->v2 + sheets + FTS5 tokens.
          yield* harness.selectWorkspace("acct-b", wsOtherId);
          const chatB = requireOk(yield* studio.createChat({ title: "Acct B Persistent Chat" }));
          const docBSlides = requireOk(
            yield* studio.createDocument({
              kind: "slides",
              title: "Acct B Sovereign Deck",
              chatId: chatB.chatId,
              expectedScope: scopeOtherAccount,
            }),
          );
          requireOk(
            yield* studio.patchDocument({
              fileId: docBSlides.file.fileId,
              expectedBaseVersionId: docBSlides.version.versionId,
              ops: [{ op: "set_title", title: "Acct B Sovereign Deck ZenithBToken" }],
              expectedScope: scopeOtherAccount,
            }),
          );
          const docBSheets = requireOk(
            yield* studio.createDocument({
              kind: "sheets",
              title: "Acct B Ledger",
              chatId: chatB.chatId,
              initialBody: { workbook: makeBudgetWorkbook("ZenithBSheetToken") },
              expectedScope: scopeOtherAccount,
            }),
          );
          yield* Effect.promise(() => studio.whenIndexIdle());

          assert.isTrue(
            existsSync(dbPathWs1) &&
              existsSync(dbPathWs2) &&
              existsSync(acctADir) &&
              existsSync(dbPathAcctB) &&
              existsSync(acctBDir),
          );

          // Sign out Account A and delete all Account A local Studio data.
          yield* harness.signOutAccount("acct-a");
          const deleted = requireOk(yield* studio.deleteAccountData("acct-a"));
          assert.isTrue(deleted.trashedAccount);
          assert.isFalse(yield* studio.hasAccountData("acct-a"));

          for (const base of [dbPathWs1, dbPathWs2]) {
            assert.isFalse(existsSync(base), `residual sqlite file: ${base}`);
            assert.isFalse(existsSync(`${base}-wal`), `residual wal file: ${base}-wal`);
            assert.isFalse(existsSync(`${base}-shm`), `residual shm file: ${base}-shm`);
          }
          assert.isFalse(existsSync(acctADir), `residual account dir: ${acctADir}`);

          const remainingDbFiles = readdirSync(path.dirname(dbPathWs1));
          assert.isFalse(
            remainingDbFiles.some(
              (name) =>
                name.startsWith(path.basename(dbPathWs1, ".sqlite")) ||
                name.startsWith(path.basename(dbPathWs2, ".sqlite")),
            ),
          );

          // Account B remains 100% intact across chats, versions, and FTS5 search.
          yield* harness.selectWorkspace("acct-b", wsOtherId);
          const snapB = yield* studio.getSnapshot;
          assert.deepStrictEqual(snapB.scope, scopeOtherAccount);
          assert.isTrue(snapB.chats.some((c) => c.chat.chatId === chatB.chatId));

          const bVersions = requireOk(
            yield* studio.listLibraryFileVersions({
              fileId: docBSlides.file.fileId,
              expectedScope: scopeOtherAccount,
            }),
          );
          assert.deepStrictEqual(
            bVersions.map((v) => v.versionNumber),
            [2],
          );

          const bSlideSearch = requireOk(
            yield* studio.searchLibraryFiles({
              query: "ZenithBToken",
              expectedScope: scopeOtherAccount,
            }),
          );
          const bSheetSearch = requireOk(
            yield* studio.searchLibraryFiles({
              query: "ZenithBSheetToken",
              expectedScope: scopeOtherAccount,
            }),
          );
          assert.isTrue(bSlideSearch.some((m) => m.fileId === docBSlides.file.fileId));
          assert.isTrue(bSheetSearch.some((m) => m.fileId === docBSheets.file.fileId));
        }).pipe(Effect.provide(harness.layer));
      }),
    { timeout: 25_000 },
  );
});
