import type { StudioScope } from "@zeke/shared";
import { Effect, Layer } from "effect";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync, deflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import {
  restoreStudioArtifactVersion,
  snapshotChatWorkArtifacts,
} from "../src/main/studio/StudioArtifacts.ts";
import {
  extractArtifactIndexText,
  makeStudioArtifactIndexer,
  studioMaxIndexChars,
} from "../src/main/studio/studioArtifactIndexer.ts";
import {
  StudioDirectories,
  StudioDirectoriesConfig,
  StudioFileShell,
} from "../src/main/studio/StudioDirectories.ts";
import { extractPdfTextBounded } from "../src/main/studio/studioPdfText.ts";
import { scopeKeyOf } from "../src/main/studio/studioProjection.ts";
import {
  matchesPrivateFileFilter,
  searchStudioFilesInScope,
} from "../src/main/studio/studioSearchActions.ts";
import { Studio, type StudioService } from "../src/main/studio/Studio.ts";
import { makeStudioIpcHandlers } from "../src/main/studio/studioIpcHandlers.ts";
import {
  type StudioAnswer,
  StudioIpcChannel,
  type StudioSearchFilesRequest,
  studioSnippetCloseSentinel,
  studioSnippetOpenSentinel,
} from "../src/studioIpc.ts";
import { makeSamplePptx, makeSampleXlsx } from "./studioOfficeFixtures.ts";

const compressDeflateRaw = (raw: Uint8Array): Uint8Array => new Uint8Array(deflateRawSync(raw));

const buildFlatePdf = (textLines: ReadonlyArray<string>): Uint8Array => {
  const ops = textLines
    .map((line) => `BT /F1 12 Tf (${line.replaceAll("(", "\\(").replaceAll(")", "\\)")}) Tj ET`)
    .join("\n");
  const compressed = deflateSync(Buffer.from(ops, "latin1"));
  const header = Buffer.from(
    `%PDF-1.4\n1 0 obj << /Length ${compressed.byteLength} /Filter /FlateDecode >>\nstream\n`,
    "latin1",
  );
  const footer = Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1");
  return new Uint8Array(Buffer.concat([header, compressed, footer]));
};

const wrapPdfStream = (body: string, dict = "<< /Length 0 >>") =>
  new Uint8Array(
    Buffer.from(`%PDF-1.4\n1 0 obj ${dict}\nstream\n${body}\nendstream\nendobj\n%%EOF`, "latin1"),
  );

const unsupportedAnswer = <T>(): Effect.Effect<StudioAnswer<T>> =>
  Effect.succeed({ ok: false, error: "internal_error", message: "unused in test" });

const makeSearchStubStudio = (searchCalls: Array<StudioSearchFilesRequest>): StudioService => ({
  getSnapshot: Effect.succeed({
    enabled: true,
    revision: 0,
    scope: null,
    chats: [],
    capabilities: [],
    activeRunIds: [],
    pendingApprovalCount: 0,
    runnerPhase: "idle",
    notice: null,
  }),
  getChatPage: () => unsupportedAnswer(),
  createChat: () => unsupportedAnswer(),
  updateDraft: () => unsupportedAnswer(),
  archiveChat: () => unsupportedAnswer(),
  deleteChat: () => unsupportedAnswer(),
  setVisibleChat: () => Effect.void,
  startRun: () => unsupportedAnswer(),
  cancelRun: () => unsupportedAnswer(),
  decideApproval: () => unsupportedAnswer(),
  recoverRun: () => unsupportedAnswer(),
  getCapabilities: () => Effect.succeed([]),
  triggerProviderAction: () => unsupportedAnswer(),
  pickAttachments: () => unsupportedAnswer(),
  restoreArtifactVersion: () => unsupportedAnswer(),
  saveArtifactCopy: () => unsupportedAnswer(),
  revealArtifact: () => unsupportedAnswer(),
  openArtifactExternal: () => unsupportedAnswer(),
  readArtifactPreview: () => unsupportedAnswer(),
  searchFiles: (req) => {
    searchCalls.push(req);
    return Effect.succeed({ ok: true as const, data: [] });
  },
  rescanChatArtifacts: () => unsupportedAnswer(),
  hasAccountData: () => Effect.succeed(false),
  deleteAccountData: () => unsupportedAnswer(),
  serveArtifact: () => Effect.succeed({ status: "not-found" as const }),
});

const tempDirs: Array<string> = [];
const makeTempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "zeke-studio-fts-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Off-thread bounded FTS5 indexing & scoped Private Files search", () => {
  it("extracts text from Flate-compressed PDFs, PPTX slides+notes, XLSX cells, and Markdown capped at 256 KB", async () => {
    const root = makeTempDir();

    // 1. Flate-compressed PDF
    const pdfBytes = buildFlatePdf([
      "Annual Operating Plan 2026",
      "Enterprise ARR target is $14.2M",
    ]);
    const pdfText = await extractPdfTextBounded(pdfBytes);
    expect(pdfText).toContain("Annual Operating Plan 2026");
    expect(pdfText).toContain("Enterprise ARR target is $14.2M");

    // 2. Oversized Markdown strictly capped at 256 KB
    const hugeMdPath = path.join(root, "huge.md");
    writeFileSync(hugeMdPath, `${"alpha ".repeat(80_000)}TAIL_MARKER_PAST_256KB`);
    const mdText = await extractArtifactIndexText(hugeMdPath, "huge.md", "text/markdown");
    expect(mdText.length).toBeLessThanOrEqual(studioMaxIndexChars);
    expect(mdText).toContain("alpha");
    expect(mdText).not.toContain("TAIL_MARKER_PAST_256KB");
  });

  it("handles hostile/adversarial PDFs in linear time with strict caps and rejects encrypted PDFs", async () => {
    // 1. Repeated BT without matching ET (previously polynomial regex risk)
    const t0 = performance.now();
    expect(await extractPdfTextBounded(wrapPdfStream(`ET ${"BT ".repeat(50_000)}`))).toBe("");
    // 2. Repeated unclosed `<a` inside BT..ET
    expect(await extractPdfTextBounded(wrapPdfStream(`BT ${"<a".repeat(50_000)} ET`))).toBe("");
    // 3. Repeated unclosed `[` inside BT..ET
    expect(await extractPdfTextBounded(wrapPdfStream(`BT ${"[".repeat(50_000)} ET`))).toBe("");
    // 4. Oversized CMap expansion bomb (dst hex > 16 chars ignored)
    const cmapBomb = `beginbfchar\n<01> <${"0041".repeat(500)}>\nendbfchar\nBT <${"01".repeat(5_000)}> Tj ET`;
    const bombResult = await extractPdfTextBounded(wrapPdfStream(cmapBomb), 1024);
    expect(bombResult.length).toBeLessThanOrEqual(1024);
    // 5. Large prefix before 256 streams stays O(N) (no backward scan to index 0)
    const bigPrefixPdf = new Uint8Array(
      Buffer.from(
        `%PDF-1.4\n${"A".repeat(250_000)}\n${"stream\na\nendstream\n".repeat(256)}%%EOF`,
        "latin1",
      ),
    );
    expect(await extractPdfTextBounded(bigPrefixPdf)).toBe("");
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(350);

    // 6. Encrypted PDF returns empty string
    const encrypted = new Uint8Array(
      Buffer.from(
        "%PDF-1.4\n1 0 obj << /Encrypt 2 0 R >>\nstream\nBT (Secret) Tj ET\nendstream\n",
        "latin1",
      ),
    );
    expect(await extractPdfTextBounded(encrypted)).toBe("");

    // 7. Nested dictionary (/DecodeParms << ... >>) still detects /FlateDecode
    const compressed = deflateSync(Buffer.from("BT (Nested Flate Text) Tj ET", "latin1"));
    const nestedPdf = new Uint8Array(
      Buffer.concat([
        Buffer.from(
          `%PDF-1.4\n1 0 obj << /Filter /FlateDecode /DecodeParms << /Predictor 12 >> /Length ${compressed.byteLength} >>\nstream\n`,
          "latin1",
        ),
        compressed,
        Buffer.from("\nendstream\nendobj\n%%EOF", "latin1"),
      ]),
    );
    expect(await extractPdfTextBounded(nestedPdf)).toContain("Nested Flate Text");

    // 8. Word ending in `stream` (`upstream\n`) does not swallow a real content stream
    const strayWordPdf = new Uint8Array(
      Buffer.from(
        "%PDF-1.4\n% upstream\n1 0 obj << /Length 28 >>\nstream\nBT (Real Stream Text) Tj ET\nendstream\nendobj\n%%EOF",
        "latin1",
      ),
    );
    expect(await extractPdfTextBounded(strayWordPdf)).toContain("Real Stream Text");

    // 9. Multi-font PDFs keep ToUnicode CMaps isolated per font and follow `Tf` selection
    const multiFontPdf = new Uint8Array(
      Buffer.from(
        [
          "%PDF-1.4",
          "2 0 obj << /Type /Page /Resources << /Font << /F1 5 0 R /F2 7 0 R >> >> >> endobj",
          "5 0 obj << /Type /Font /Subtype /Type0 /ToUnicode 6 0 R >> endobj",
          "6 0 obj << /Length 48 >>\nstream\nbeginbfchar\n<01> <0041>\n<02> <004C>\nendbfchar\nendstream\nendobj",
          "7 0 obj << /Type /Font /Subtype /Type0 /ToUnicode 8 0 R >> endobj",
          "8 0 obj << /Length 48 >>\nstream\nbeginbfchar\n<01> <005A>\n<02> <0045>\nendbfchar\nendstream\nendobj",
          "9 0 obj << /Length 46 >>\nstream\nBT /F1 12 Tf <0102> Tj /F2 12 Tf <0102> Tj ET\nendstream\nendobj",
          "%%EOF",
        ].join("\n"),
        "latin1",
      ),
    );
    const multiFontText = await extractPdfTextBounded(multiFontPdf);
    expect(multiFontText).toContain("AL");
    expect(multiFontText).toContain("ZE");

    // 10. Hostile `/ToUnicode` flood stays strictly bounded & fast
    const tToUnicode = performance.now();
    const toUnicodeFlood = new Uint8Array(
      Buffer.from(
        `%PDF-1.4\n6 0 obj << /Length 36 >>\nstream\nbeginbfchar\n<01> <0041>\nendbfchar\nendstream\nendobj\n${"/ToUnicode 6 0 R\n".repeat(40_000)}%%EOF`,
        "latin1",
      ),
    );
    expect(await extractPdfTextBounded(toUnicodeFlood)).toBe("");
    expect(performance.now() - tToUnicode).toBeLessThan(250);
  });

  it("maps .csv/.tsv to spreadsheet filter and rejects malformed search IPC requests", async () => {
    expect(matchesPrivateFileFilter("csv", "spreadsheet")).toBe(true);
    expect(matchesPrivateFileFilter("csv", "other")).toBe(false);
    expect(matchesPrivateFileFilter("csv", "all")).toBe(true);

    const searchCalls: Array<StudioSearchFilesRequest> = [];
    const stubStudio = makeSearchStubStudio(searchCalls);

    const handlers = await Effect.runPromise(
      makeStudioIpcHandlers.pipe(Effect.provide(Layer.succeed(Studio, stubStudio))),
    );

    const validAccountId = "acct-1";
    const validWorkspaceId = "11111111-1111-4111-8111-111111111111";

    const badFilter = await Effect.runPromise(
      handlers[StudioIpcChannel.searchStudioFiles]({
        accountId: validAccountId,
        workspaceId: validWorkspaceId,
        query: "hello",
        filter: "bogus",
      }),
    );
    expect(badFilter.ok).toBe(false);
    expect(!badFilter.ok ? badFilter.error : "").toBe("invalid_request");

    const badQuery = await Effect.runPromise(
      handlers[StudioIpcChannel.searchStudioFiles]({
        accountId: validAccountId,
        workspaceId: validWorkspaceId,
        query: 123,
        filter: "all",
      }),
    );
    expect(badQuery.ok).toBe(false);
    expect(!badQuery.ok ? badQuery.error : "").toBe("invalid_request");
    expect(searchCalls).toHaveLength(0);

    const valid = await Effect.runPromise(
      handlers[StudioIpcChannel.searchStudioFiles]({
        accountId: validAccountId,
        workspaceId: validWorkspaceId,
        query: "cohort",
        filter: "spreadsheet",
      }),
    );
    expect(valid.ok).toBe(true);
    expect(searchCalls).toHaveLength(1);
  });

  it("indexes .pptx, .xlsx, .pdf, and .md deliverables off-thread, searches <100ms locally, isolates scopes, re-indexes on restore, and removes on chat delete", async () => {
    const root = makeTempDir();
    const scopeA: StudioScope = { accountId: "acct-alpha", workspaceId: "ws-alpha" };
    const scopeB: StudioScope = { accountId: "acct-beta", workspaceId: "ws-beta" };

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
          const serviceScope = yield* Effect.scope;
          const mainCtx = yield* Effect.context();
          const runFork = Effect.runForkWith(mainCtx);
          const openScopeKeys = new Set<string>([scopeKeyOf(scopeA), scopeKeyOf(scopeB)]);

          yield* store.openScope(scopeA);
          yield* store.openScope(scopeB);

          const indexedBatchNotifications: Array<StudioScope> = [];
          const indexer = makeStudioArtifactIndexer({
            store,
            directories: dirs,
            serviceScope,
            isScopeOpen: (key) => openScopeKeys.has(key),
            runFork,
            backfillBatchSize: 2,
            onIndexedBatch: (scope) =>
              Effect.sync(() => {
                indexedBatchNotifications.push(scope);
              }),
          });

          const target = {
            providerInstanceId: "claude-code:local",
            provider: "claude-code" as const,
            model: "claude-sonnet-4-6",
            options: { permissionMode: "supervised" as const, reasoningEffort: "medium" as const },
          };

          // Chat 1 in Scope A: PPTX + XLSX
          const chat1 = yield* store.createChat(scopeA, { title: "Board Deck Prep" });
          const run1 = yield* store.startRun(scopeA, {
            chatId: chat1.chatId,
            clientRequestId: "req-1",
            prompt: "Build Q4 deck and revenue sheet",
            target,
          });
          yield* store.transitionRun(scopeA, { runId: run1.run.runId, to: "running" });
          yield* store.transitionRun(scopeA, { runId: run1.run.runId, to: "completed" });
          const chat1Paths = yield* dirs.ensureChatDirectories(scopeA, chat1.chatId);
          writeFileSync(
            path.join(chat1Paths.workDir, "pitch.pptx"),
            makeSamplePptx(compressDeflateRaw),
          );
          writeFileSync(
            path.join(chat1Paths.workDir, "model.xlsx"),
            makeSampleXlsx(compressDeflateRaw),
          );
          writeFileSync(
            path.join(chat1Paths.workDir, "cohorts.csv"),
            "month,retention_rate,segment\n2026-01,94.2,helios_enterprise\n",
          );

          const scan1 = yield* snapshotChatWorkArtifacts(
            store,
            dirs,
            scopeA,
            chat1.chatId,
            run1.run.runId,
          );
          for (const created of scan1.createdVersions) {
            indexer.enqueue(scopeA, created.artifact, created.version);
          }

          // Chat 2 in Scope A: PDF + Markdown
          const chat2 = yield* store.createChat(scopeA, { title: "Pricing Memo" });
          const run2 = yield* store.startRun(scopeA, {
            chatId: chat2.chatId,
            clientRequestId: "req-2",
            prompt: "Draft pricing memo and PDF",
            target,
          });
          yield* store.transitionRun(scopeA, { runId: run2.run.runId, to: "running" });
          yield* store.transitionRun(scopeA, { runId: run2.run.runId, to: "completed" });
          const chat2Paths = yield* dirs.ensureChatDirectories(scopeA, chat2.chatId);
          writeFileSync(
            path.join(chat2Paths.workDir, "pricing.pdf"),
            buildFlatePdf(["Zeke Enterprise Pricing Tier", "Custom volumetric discount schedule"]),
          );
          writeFileSync(
            path.join(chat2Paths.workDir, "summary.md"),
            "# Q4 Executive Summary\n\nHighlighting **quantum-cohort** retention metrics.\n",
          );

          const scan2 = yield* snapshotChatWorkArtifacts(
            store,
            dirs,
            scopeA,
            chat2.chatId,
            run2.run.runId,
          );
          for (const created of scan2.createdVersions) {
            indexer.enqueue(scopeA, created.artifact, created.version);
          }

          yield* Effect.promise(() => indexer.whenIdle());

          // 1. Search inside PPTX speaker notes ("momentum") — finds pitch.pptx in <100ms
          const t0 = performance.now();
          const pptxRes = yield* searchStudioFilesInScope(store, scopeA, {
            query: "momentum",
            filter: "all",
          });
          const elapsedMs = performance.now() - t0;
          expect(elapsedMs).toBeLessThan(100);
          expect(pptxRes.ok).toBe(true);
          expect(pptxRes.ok ? pptxRes.data.map((e) => e.artifact.displayName) : []).toEqual([
            "pitch.pptx",
          ]);
          expect(pptxRes.ok ? pptxRes.data[0]?.chatTitle : "").toBe("Board Deck Prep");
          expect(pptxRes.ok ? pptxRes.data[0]?.producingRunId : null).toBe(run1.run.runId);
          expect(pptxRes.ok ? pptxRes.data[0]?.snippet : "").toContain(
            `${studioSnippetOpenSentinel}momentum${studioSnippetCloseSentinel}`,
          );

          // 1b. NUL bytes and oversized token counts never trigger FTS5 syntax errors.
          const nulRes = yield* searchStudioFilesInScope(store, scopeA, {
            query: "momentum\0",
            filter: "all",
          });
          expect(nulRes.ok).toBe(true);
          expect(nulRes.ok ? nulRes.data.map((e) => e.artifact.displayName) : []).toEqual([
            "pitch.pptx",
          ]);

          // 2. Search inside XLSX sheet/cell text ("Assumptions") AND CSV under "spreadsheet" filter
          const xlsxRes = yield* searchStudioFilesInScope(store, scopeA, {
            query: "Assumptions",
            filter: "spreadsheet",
          });
          expect(xlsxRes.ok).toBe(true);
          expect(xlsxRes.ok ? xlsxRes.data.map((e) => e.artifact.displayName) : []).toEqual([
            "model.xlsx",
          ]);
          const csvRes = yield* searchStudioFilesInScope(store, scopeA, {
            query: "helios",
            filter: "spreadsheet",
          });
          expect(csvRes.ok).toBe(true);
          expect(csvRes.ok ? csvRes.data.map((e) => e.artifact.displayName) : []).toEqual([
            "cohorts.csv",
          ]);

          // 3. Search inside Flate-compressed PDF ("volumetric")
          const pdfRes = yield* searchStudioFilesInScope(store, scopeA, {
            query: "volumetric",
            filter: "pdf",
          });
          expect(pdfRes.ok).toBe(true);
          expect(pdfRes.ok ? pdfRes.data.map((e) => e.artifact.displayName) : []).toEqual([
            "pricing.pdf",
          ]);

          // 4. Prefix search inside Markdown ("quantum")
          const mdRes = yield* searchStudioFilesInScope(store, scopeA, {
            query: "quant",
            filter: "markdown",
          });
          expect(mdRes.ok).toBe(true);
          expect(mdRes.ok ? mdRes.data.map((e) => e.artifact.displayName) : []).toEqual([
            "summary.md",
          ]);

          // 5. Scope B NEVER sees any of Scope A's deliverables or FTS hits!
          const crossScope = yield* searchStudioFilesInScope(store, scopeB, {
            query: "momentum",
            filter: "all",
          });
          expect(crossScope.ok).toBe(true);
          expect(crossScope.ok ? crossScope.data : null).toEqual([]);
          const crossScopeAll = yield* searchStudioFilesInScope(store, scopeB, {
            query: "",
            filter: "all",
          });
          expect(crossScopeAll.ok).toBe(true);
          expect(crossScopeAll.ok ? crossScopeAll.data : null).toEqual([]);

          // 6. Re-index on v2 snapshot + non-destructive restore back to v1
          writeFileSync(
            path.join(chat2Paths.workDir, "summary.md"),
            "# Revised Summary\n\nReplaced with **aurora-benchmark** numbers.\n",
          );
          const scan2v2 = yield* snapshotChatWorkArtifacts(
            store,
            dirs,
            scopeA,
            chat2.chatId,
            run2.run.runId,
          );
          const mdArtifact = scan2v2.createdVersions.find(
            (v) => v.artifact.relativePath === "summary.md",
          )!;
          indexer.enqueue(scopeA, mdArtifact.artifact, mdArtifact.version);
          yield* Effect.promise(() => indexer.whenIdle());

          const afterV2Old = yield* searchStudioFilesInScope(store, scopeA, {
            query: "quantum",
            filter: "all",
          });
          expect(afterV2Old.ok ? afterV2Old.data : null).toEqual([]);
          const afterV2New = yield* searchStudioFilesInScope(store, scopeA, {
            query: "aurora",
            filter: "all",
          });
          expect(afterV2New.ok ? afterV2New.data.map((e) => e.artifact.displayName) : []).toEqual([
            "summary.md",
          ]);

          const restored = yield* restoreStudioArtifactVersion(
            store,
            dirs,
            scopeA,
            mdArtifact.artifact.artifactId,
            1,
          );
          indexer.enqueue(scopeA, restored.artifact, restored.version);
          yield* Effect.promise(() => indexer.whenIdle());

          const afterRestore = yield* searchStudioFilesInScope(store, scopeA, {
            query: "quantum",
            filter: "all",
          });
          expect(
            afterRestore.ok ? afterRestore.data.map((e) => e.artifact.displayName) : [],
          ).toEqual(["summary.md"]);

          // 7. Deleting Chat 2 immediately removes its entries from `artifact_search_fts`
          indexer.cancelChat(scopeKeyOf(scopeA), chat2.chatId);
          yield* store.softDeleteChat(scopeA, chat2.chatId);
          const afterDelete = yield* searchStudioFilesInScope(store, scopeA, {
            query: "volumetric",
            filter: "all",
          });
          expect(afterDelete.ok ? afterDelete.data : null).toEqual([]);

          // Stale index attempt on deleted chat's artifact is refused transactionally.
          yield* store.indexArtifactSearch(scopeA, {
            artifactId: mdArtifact.artifact.artifactId,
            chatId: chat2.chatId,
            displayName: "summary.md",
            relativePath: "summary.md",
            content: "quantum zombie text",
          });
          const zombieCheck = yield* searchStudioFilesInScope(store, scopeA, {
            query: "zombie",
            filter: "all",
          });
          expect(zombieCheck.ok ? zombieCheck.data : null).toEqual([]);

          // 8. Continuous multi-batch backfill (> backfillBatchSize=2), batched notification,
          //    stale-version FTS invalidation on restart, and SQL-level type filtering before LIMIT.
          for (let i = 1; i <= 5; i += 1) {
            writeFileSync(
              path.join(chat1Paths.workDir, `batch-${i}.md`),
              `# Batch Note ${i}\n\nContains **zephyr-batch-${i}** marker.\n`,
            );
          }
          yield* snapshotChatWorkArtifacts(store, dirs, scopeA, chat1.chatId, run1.run.runId);
          // Not yet enqueued manually -> search misses before backfill
          const beforeBackfill = yield* searchStudioFilesInScope(store, scopeA, {
            query: "zephyr",
            filter: "all",
          });
          expect(beforeBackfill.ok ? beforeBackfill.data : null).toEqual([]);

          const notificationsBefore = indexedBatchNotifications.length;
          yield* indexer.enqueueBackfill(scopeA);
          yield* Effect.promise(() => indexer.whenIdle());
          // Batched notification fired after indexing completed
          expect(indexedBatchNotifications.length).toBeGreaterThan(notificationsBefore);
          // All 5 files across 3 batches (2 + 2 + 1) were backfilled
          const afterBackfill = yield* searchStudioFilesInScope(store, scopeA, {
            query: "zephyr",
            filter: "markdown",
          });
          expect(
            afterBackfill.ok
              ? afterBackfill.data.map((e) => e.artifact.displayName).toSorted()
              : [],
          ).toEqual(["batch-1.md", "batch-2.md", "batch-3.md", "batch-4.md", "batch-5.md"]);

          // 9. Saving a new version invalidates stale FTS row immediately so restart backfill
          //    re-indexes the new version instead of serving old contents.
          writeFileSync(
            path.join(chat1Paths.workDir, "batch-1.md"),
            "# Batch Note 1 v2\n\nReplaced with **solstice-v2-content**.\n",
          );
          const v2Scan = yield* snapshotChatWorkArtifacts(
            store,
            dirs,
            scopeA,
            chat1.chatId,
            run1.run.runId,
          );
          const batch1Updated = v2Scan.createdVersions.find(
            (v) => v.artifact.relativePath === "batch-1.md",
          )!;
          // Old v1 keyword is immediately gone even before indexer runs
          const staleOldSearch = yield* searchStudioFilesInScope(store, scopeA, {
            query: "zephyr-batch-1",
            filter: "all",
          });
          expect(staleOldSearch.ok ? staleOldSearch.data : null).toEqual([]);
          // Stale v1 job attempting to write with outdated expectedVersionId is refused
          yield* store.indexArtifactSearch(scopeA, {
            artifactId: batch1Updated.artifact.artifactId,
            chatId: chat1.chatId,
            displayName: "batch-1.md",
            relativePath: "batch-1.md",
            content: "stale v1 write attempt",
            expectedVersionId: "stale-v1-id",
          });
          const staleRefused = yield* searchStudioFilesInScope(store, scopeA, {
            query: "stale",
            filter: "all",
          });
          expect(staleRefused.ok ? staleRefused.data : null).toEqual([]);
          // Backfill picks up batch-1.md v2 and indexes the new version
          yield* indexer.enqueueBackfill(scopeA);
          yield* Effect.promise(() => indexer.whenIdle());
          const freshV2Search = yield* searchStudioFilesInScope(store, scopeA, {
            query: "solstice",
            filter: "markdown",
          });
          expect(
            freshV2Search.ok ? freshV2Search.data.map((e) => e.artifact.displayName) : [],
          ).toEqual(["batch-1.md"]);

          // 10. Type filter applies in SQLite BEFORE LIMIT so older PDFs are never hidden by newer spreadsheets.
          writeFileSync(
            path.join(chat1Paths.workDir, "archive-report.pdf"),
            buildFlatePdf(["SharedFilterKeyword PDF Archive"]),
          );
          const pdfAdded = yield* snapshotChatWorkArtifacts(
            store,
            dirs,
            scopeA,
            chat1.chatId,
            run1.run.runId,
          );
          indexer.enqueueVersions(scopeA, pdfAdded.createdVersions);
          for (let i = 1; i <= 4; i += 1) {
            writeFileSync(
              path.join(chat1Paths.workDir, `newer-sheet-${i}.csv`),
              `col\nSharedFilterKeyword row ${i}\n`,
            );
          }
          const csvAdded = yield* snapshotChatWorkArtifacts(
            store,
            dirs,
            scopeA,
            chat1.chatId,
            run1.run.runId,
          );
          indexer.enqueueVersions(scopeA, csvAdded.createdVersions);
          yield* Effect.promise(() => indexer.whenIdle());

          const filteredBrowse = yield* searchStudioFilesInScope(store, scopeA, {
            query: "",
            filter: "pdf",
            limit: 1,
          });
          expect(
            filteredBrowse.ok ? filteredBrowse.data.map((e) => e.artifact.displayName) : [],
          ).toEqual(["archive-report.pdf"]);
          const filteredSearch = yield* searchStudioFilesInScope(store, scopeA, {
            query: "SharedFilterKeyword",
            filter: "pdf",
            limit: 1,
          });
          expect(
            filteredSearch.ok ? filteredSearch.data.map((e) => e.artifact.displayName) : [],
          ).toEqual(["archive-report.pdf"]);

          // 11. Unreadable/missing snapshots (>= backfillBatchSize) never spin infinitely
          //     and never block older valid unindexed artifacts behind them.
          writeFileSync(
            path.join(chat1Paths.workDir, "older-valid-backfill.md"),
            "# Older Valid\n\nContains **obsidian-survivor** text.\n",
          );
          yield* snapshotChatWorkArtifacts(store, dirs, scopeA, chat1.chatId, run1.run.runId);
          for (let i = 1; i <= 3; i += 1) {
            writeFileSync(
              path.join(chat1Paths.workDir, `missing-snap-${i}.md`),
              `Missing snapshot ${i}\n`,
            );
          }
          const missingScan = yield* snapshotChatWorkArtifacts(
            store,
            dirs,
            scopeA,
            chat1.chatId,
            run1.run.runId,
          );
          for (const created of missingScan.createdVersions) {
            rmSync(created.version.snapshotPath, { force: true });
          }
          yield* indexer.enqueueBackfill(scopeA);
          yield* Effect.promise(() => indexer.whenIdle());
          const survivorSearch = yield* searchStudioFilesInScope(store, scopeA, {
            query: "obsidian",
            filter: "markdown",
          });
          expect(
            survivorSearch.ok ? survivorSearch.data.map((e) => e.artifact.displayName) : [],
          ).toEqual(["older-valid-backfill.md"]);

          // 12. Worker spawn/crash failure NEVER poisons artifact_search_fts with empty rows,
          //     while per-file timeout still indexes filename metadata and moves on cleanly.
          writeFileSync(
            path.join(chat1Paths.workDir, "healthy-after-worker-crash.md"),
            "# Healthy\n\nContains **cobalt-intact** body.\n",
          );
          const crashScan = yield* snapshotChatWorkArtifacts(
            store,
            dirs,
            scopeA,
            chat1.chatId,
            run1.run.runId,
          );
          const crashArtifact = crashScan.createdVersions.find(
            (v) => v.artifact.relativePath === "healthy-after-worker-crash.md",
          )!;
          const brokenIndexer = makeStudioArtifactIndexer({
            store,
            directories: dirs,
            serviceScope,
            isScopeOpen: (key) => openScopeKeys.has(key),
            runFork,
            spawnWorker: () => {
              throw new Error("simulated worker spawn failure");
            },
          });
          brokenIndexer.enqueue(scopeA, crashArtifact.artifact, crashArtifact.version);
          yield* Effect.promise(() => brokenIndexer.whenIdle());
          brokenIndexer.dispose();

          // Row must NOT have been poisoned as indexed; normal indexer still backfills full body!
          const stillUnindexed = yield* store.listUnindexedArtifacts(scopeA, 50);
          expect(
            stillUnindexed.some(
              (item) => item.artifact.artifactId === crashArtifact.artifact.artifactId,
            ),
          ).toBe(true);
          indexer.enqueue(scopeA, crashArtifact.artifact, crashArtifact.version);
          yield* Effect.promise(() => indexer.whenIdle());
          const recoveredSearch = yield* searchStudioFilesInScope(store, scopeA, {
            query: "cobalt",
            filter: "markdown",
          });
          expect(
            recoveredSearch.ok ? recoveredSearch.data.map((e) => e.artifact.displayName) : [],
          ).toEqual(["healthy-after-worker-crash.md"]);

          // Per-file timeout records filename metadata so backfill progresses without hanging.
          writeFileSync(
            path.join(chat1Paths.workDir, "slow-timeout-file.md"),
            "Never finishes in fake worker\n",
          );
          const timeoutScan = yield* snapshotChatWorkArtifacts(
            store,
            dirs,
            scopeA,
            chat1.chatId,
            run1.run.runId,
          );
          const timeoutArtifact = timeoutScan.createdVersions.find(
            (v) => v.artifact.relativePath === "slow-timeout-file.md",
          )!;
          let terminatedOnTimeout = false;
          const timeoutIndexer = makeStudioArtifactIndexer({
            store,
            directories: dirs,
            serviceScope,
            isScopeOpen: (key) => openScopeKeys.has(key),
            runFork,
            extractTimeoutMs: 60,
            spawnWorker: () => ({
              send: () => undefined,
              onMessage: () => () => undefined,
              onExit: () => () => undefined,
              terminate: () => {
                terminatedOnTimeout = true;
              },
            }),
          });
          timeoutIndexer.enqueue(scopeA, timeoutArtifact.artifact, timeoutArtifact.version);
          yield* Effect.promise(() => timeoutIndexer.whenIdle());
          timeoutIndexer.dispose();
          expect(terminatedOnTimeout).toBe(true);
          const timeoutByName = yield* searchStudioFilesInScope(store, scopeA, {
            query: "slow-timeout-file",
            filter: "markdown",
          });
          expect(
            timeoutByName.ok ? timeoutByName.data.map((e) => e.artifact.displayName) : [],
          ).toEqual(["slow-timeout-file.md"]);

          indexer.dispose();
        }).pipe(Effect.provide(Layer.merge(dirsLayer, storeLayer))),
      ),
    );
  });
});
