import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";
import {
  StudioStore,
  studioAccountDbPrefix,
  studioDbPath,
  studioFolderName,
} from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { makeFileStudioModelCache } from "../src/main/studio/studioCapabilityCache.ts";
import { makeStudioIpcHandlers } from "../src/main/studio/studioIpcHandlers.ts";
import {
  type ExtractionWorkerFactory,
  makeStudioLibraryIndexer,
} from "../src/main/studio/studioLibraryIndexer.ts";
import { studioMaxTextPreviewBytes } from "../src/main/studio/studioPreviewReader.ts";
import { scopeKeyOf } from "../src/main/studio/studioProjection.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import { StudioIpcChannel } from "../src/studioIpc.ts";
import { makeTempDir, waitForEffect } from "./studioRunnerTestHelpers.ts";
import {
  makeStudioHarness,
  scopeA,
  scopeB,
  scopeOtherAccount,
  wsAId,
  wsBId,
  wsOtherId,
} from "./studioServiceTestHelpers.ts";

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

describe("Studio M1 PR 12 · Sandboxed preview, off-thread FTS5 indexing & complete account removal", () => {
  it.effect(
    "reads live current/ and historical version previews with containment, rejects symlinks, oversized files, cross-scope requests, and never leaks raw host paths",
    () =>
      Effect.gen(function* () {
        const externalDir = makeTempDir("zeke-studio-preview-src-");
        const exportDir = makeTempDir("zeke-studio-preview-export-");
        const reportSrc = path.join(externalDir, "board-report.md");
        writeFileSync(reportSrc, "# Board Report v1\nInitial revenue snapshot.\n");

        const oversizedSrc = path.join(externalDir, "huge.txt");
        writeFileSync(oversizedSrc, "x".repeat(studioMaxTextPreviewBytes + 2048));

        const svgSrc = path.join(externalDir, "diagram.svg");
        writeFileSync(svgSrc, '<svg><script>alert("xss")</script><circle r="4"/></svg>');

        let saveTarget: string | null = path.join(exportDir, "exported-v1.md");
        const harness = makeStudioHarness({
          pickSavePath: () => Effect.succeed(saveTarget),
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;
          const handlers = yield* makeStudioIpcHandlers;

          const imported = yield* studio.importAttachments({
            chatId: null,
            filePaths: [reportSrc, oversizedSrc, svgSrc],
            expectedScope: scopeA,
          });
          assert.isTrue(imported.ok);
          if (!imported.ok) return;

          const reportFileId = imported.data[0]?.fileId;
          const oversizedFileId = imported.data[1]?.fileId;
          const svgFileId = imported.data[2]?.fileId;
          assert.isDefined(reportFileId);
          assert.isDefined(oversizedFileId);
          assert.isDefined(svgFileId);
          if (!reportFileId || !oversizedFileId || !svgFileId) return;

          // Create v2 by writing a new version snapshot and updating current/.
          const libPaths = dirs.libraryFilePaths(scopeA, reportFileId);
          const v2Body = "# Board Report v2\nUpdated executive forecast.\n";
          const v2Snap = path.join(libPaths.versionsDir, "v2.md");
          writeFileSync(v2Snap, v2Body, { mode: 0o400 });
          const currentFile = path.join(libPaths.currentDir, "board-report.md");
          writeFileSync(currentFile, v2Body, { mode: 0o600 });
          yield* store.recordLibraryFileVersion(scopeA, {
            fileId: reportFileId,
            versionNumber: 2,
            snapshotPath: `library/${reportFileId}/versions/v2.md`,
            sha256: "sha-v2",
            sizeBytes: Buffer.byteLength(v2Body),
          });

          // 1. Live current/ preview reads v2.
          const livePreview = yield* studio.readLibraryFilePreview({
            fileId: reportFileId,
            expectedScope: scopeA,
          });
          assert.isTrue(livePreview.ok);
          if (!livePreview.ok) return;
          assert.isTrue(livePreview.data.isLatest);
          assert.strictEqual(livePreview.data.versionNumber, 2);
          assert.strictEqual(new TextDecoder().decode(livePreview.data.bytes), v2Body);

          // 2. Historical versionNumber=1 reads immutable v1 snapshot.
          const v1Preview = yield* studio.readLibraryFilePreview({
            fileId: reportFileId,
            versionNumber: 1,
            expectedScope: scopeA,
          });
          assert.isTrue(v1Preview.ok);
          if (!v1Preview.ok) return;
          assert.isFalse(v1Preview.data.isLatest);
          assert.strictEqual(v1Preview.data.versionNumber, 1);
          assert.strictEqual(
            new TextDecoder().decode(v1Preview.data.bytes),
            "# Board Report v1\nInitial revenue snapshot.\n",
          );

          // 3. SVG MIME is downgraded away from active image/svg+xml.
          const svgPreview = yield* studio.readLibraryFilePreview({
            fileId: svgFileId,
            expectedScope: scopeA,
          });
          assert.isTrue(svgPreview.ok);
          if (!svgPreview.ok) return;
          assert.strictEqual(svgPreview.data.mimeType, "application/octet-stream");

          // 4. Oversized text file returns calm invalid_state without host path leak.
          const hugePreview = yield* studio.readLibraryFilePreview({
            fileId: oversizedFileId,
            expectedScope: scopeA,
          });
          assert.isFalse(hugePreview.ok);
          if (!hugePreview.ok) {
            assert.strictEqual(hugePreview.error, "invalid_state");
            assert.isFalse(hugePreview.message.includes(harness.studioRoot));
            assert.isFalse(hugePreview.message.includes(externalDir));
          }

          // 5. IPC validation rejects traversal fileIds and mismatched expectedScope.
          const badTraversal = yield* handlers[StudioIpcChannel.readStudioLibraryFilePreview]({
            fileId: "../escape",
            expectedScope: scopeA,
          });
          assert.isFalse(badTraversal.ok);
          if (!badTraversal.ok) {
            assert.strictEqual(badTraversal.error, "invalid_request");
          }

          const wrongScope = yield* studio.readLibraryFilePreview({
            fileId: reportFileId,
            expectedScope: scopeB,
          });
          assert.isFalse(wrongScope.ok);
          if (!wrongScope.ok) {
            assert.strictEqual(wrongScope.error, "scope_mismatch");
          }

          // 6. Opening and revealing historical v1 stages read-only preview copies inside <scopeDir>/previews/.
          const openedV1 = yield* studio.openLibraryFile({
            fileId: reportFileId,
            versionNumber: 1,
            expectedScope: scopeA,
          });
          assert.isTrue(openedV1.ok);
          if (openedV1.ok) {
            assert.isFalse(openedV1.data.watched);
          }
          assert.strictEqual(harness.openedPaths.length, 1);
          const canonicalPreviewsDir = realpathSync.native(dirs.previewsRootDir(scopeA));
          assert.isTrue(harness.openedPaths[0]?.startsWith(canonicalPreviewsDir) === true);

          const revealedV1 = yield* studio.revealLibraryFile({
            fileId: reportFileId,
            versionNumber: 1,
            expectedScope: scopeA,
          });
          assert.isTrue(revealedV1.ok);
          assert.strictEqual(harness.revealedPaths.length, 1);
          assert.isTrue(harness.revealedPaths[0]?.startsWith(canonicalPreviewsDir) === true);

          // 7. Save copy succeeds outside managed storage and refuses saving inside managed Studio root.
          const savedV1 = yield* studio.saveLibraryFileCopy({
            fileId: reportFileId,
            versionNumber: 1,
            expectedScope: scopeA,
          });
          assert.isTrue(savedV1.ok);
          if (savedV1.ok) {
            assert.isTrue(savedV1.data.saved);
            assert.strictEqual(savedV1.data.fileName, "exported-v1.md");
          }
          assert.strictEqual(
            readFileSync(path.join(exportDir, "exported-v1.md"), "utf8"),
            "# Board Report v1\nInitial revenue snapshot.\n",
          );

          saveTarget = path.join(dirs.scopeDir(scopeA), "sneaky-export.md");
          const deniedSave = yield* studio.saveLibraryFileCopy({
            fileId: reportFileId,
            versionNumber: 1,
            expectedScope: scopeA,
          });
          assert.isFalse(deniedSave.ok);
          if (!deniedSave.ok) {
            assert.strictEqual(deniedSave.error, "invalid_request");
            assert.isFalse(deniedSave.message.includes(harness.studioRoot));
          }

          // 8. Symlink planted in current/ is rejected without leaking host paths.
          const secretOutside = path.join(externalDir, "secret.txt");
          writeFileSync(secretOutside, "TOP SECRET");
          unlinkSync(currentFile);
          symlinkSync(secretOutside, currentFile);
          const symlinkPreview = yield* studio.readLibraryFilePreview({
            fileId: reportFileId,
            expectedScope: scopeA,
          });
          assert.isFalse(symlinkPreview.ok);
          if (!symlinkPreview.ok) {
            assert.strictEqual(symlinkPreview.error, "not_found");
            assert.isFalse(symlinkPreview.message.includes(secretOutside));
            assert.isFalse(symlinkPreview.message.includes(harness.studioRoot));
          }

          // 9. Missing file on disk returns calm not_found without host path leak.
          unlinkSync(currentFile);
          const missingPreview = yield* studio.readLibraryFilePreview({
            fileId: reportFileId,
            expectedScope: scopeA,
          });
          assert.isFalse(missingPreview.ok);
          if (!missingPreview.ok) {
            assert.strictEqual(missingPreview.error, "not_found");
            assert.isFalse(missingPreview.message.includes(harness.studioRoot));
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "backfills unindexed library files off-thread in worker (including Flate PDFs), isolates scopes, excludes soft-deleted files, and searches non-blockingly during active streaming",
    () =>
      Effect.gen(function* () {
        const storageRoot = makeTempDir("zeke-studio-idx-db-");
        const studioRoot = makeTempDir("zeke-studio-idx-root-");

        // Pre-populate an unindexed Flate PDF and an unindexed TypeScript code file in Scope A
        // BEFORE Studio opens Scope A, verifying automatic startup backfill!
        const seedHarness = makeStudioHarness({ storageRoot, studioRoot });
        yield* Effect.gen(function* () {
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          yield* store.openScope(scopeA);
          const pdfId = "file-backfill-pdf";
          const pdfPaths = yield* dirs.ensureLibraryFileDirectories(scopeA, pdfId);
          const pdfBytes = buildFlatePdf(["Quarterly Helios Architecture Brief"]);
          writeFileSync(path.join(pdfPaths.currentDir, "helios.pdf"), pdfBytes, { mode: 0o600 });
          writeFileSync(path.join(pdfPaths.versionsDir, "v1.pdf"), pdfBytes, { mode: 0o400 });
          yield* store.commitLibraryFileWithVersion(scopeA, {
            file: {
              fileId: pdfId,
              origin: "generated",
              relativePath: "helios.pdf",
              storagePath: `library/${pdfId}/current/helios.pdf`,
              displayName: "helios.pdf",
              mimeType: "application/pdf",
              sizeBytes: pdfBytes.byteLength,
            },
            version: {
              versionNumber: 1,
              snapshotPath: `library/${pdfId}/versions/v1.pdf`,
              sha256: "pdf-v1",
              sizeBytes: pdfBytes.byteLength,
              pinned: true,
            },
          });

          const codeId = "file-backfill-code";
          const codePaths = yield* dirs.ensureLibraryFileDirectories(scopeA, codeId);
          const codeText = "export const auroraMetric = 98765;\n";
          writeFileSync(path.join(codePaths.currentDir, "metrics.ts"), codeText, { mode: 0o600 });
          writeFileSync(path.join(codePaths.versionsDir, "v1.ts"), codeText, { mode: 0o400 });
          yield* store.commitLibraryFileWithVersion(scopeA, {
            file: {
              fileId: codeId,
              origin: "imported",
              relativePath: "metrics.ts",
              storagePath: `library/${codeId}/current/metrics.ts`,
              displayName: "metrics.ts",
              mimeType: "text/typescript",
              sizeBytes: Buffer.byteLength(codeText),
            },
            version: {
              versionNumber: 1,
              snapshotPath: `library/${codeId}/versions/v1.ts`,
              sha256: "code-v1",
              sizeBytes: Buffer.byteLength(codeText),
              pinned: true,
            },
          });

          // Confirm neither file is in FTS5 yet.
          assert.strictEqual((yield* store.searchLibraryFiles(scopeA, "Helios")).length, 0);
          assert.strictEqual((yield* store.searchLibraryFiles(scopeA, "auroraMetric")).length, 0);
          assert.strictEqual((yield* store.listUnindexedLibraryFiles(scopeA)).length, 2);
          yield* store.closeScope(scopeA);
        }).pipe(Effect.provide(seedHarness.layer));

        // Now boot Studio with a streaming run adapter so we can verify BOTH automatic backfill
        // AND fast non-blocking search during active streaming!
        let releaseStream: (() => void) | null = null;
        const streamReady = new Promise<void>((resolve) => {
          releaseStream = resolve;
        });
        const harness = makeStudioHarness({
          storageRoot,
          studioRoot,
          adapters: () => [
            {
              ...makeFakeAdapter({ provider: "claude-code" }),
              startRun: async (input) => {
                input.emitter.emitStarted();
                input.emitter.emitTextDelta("Streaming live response ");
                await streamReady;
                input.emitter.emitTextDelta("finished.");
                input.emitter.emitTerminal({ status: "completed" });
                return { cancel: async () => {}, done: Promise.resolve() };
              },
            },
          ],
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;

          // Opening Studio snapshot opens Scope A and automatically triggers off-thread backfill.
          const snapshot = yield* studio.getSnapshot;
          assert.strictEqual(snapshot.scope?.workspaceId, wsAId);
          yield* Effect.promise(() => studio.whenIndexIdle());

          // Start an active streaming run and query FTS5 while streaming is in flight!
          const chatAns = yield* studio.createChat({ title: "Streaming search test" });
          assert.isTrue(chatAns.ok);
          if (!chatAns.ok) return;
          const runAns = yield* studio.startRun({
            chatId: chatAns.data.chatId,
            clientRequestId: "stream-search-req",
            prompt: "Stream while I search",
            target: {
              providerInstanceId: "claude-code:local",
              provider: "claude-code",
              model: "claude-sonnet-4-6",
              options: { permissionMode: "supervised" },
            },
            expectedScope: scopeA,
          });
          assert.isTrue(runAns.ok);

          const pdfHits = yield* studio.searchLibraryFiles({
            query: "Helios",
            filter: "pdf",
            expectedScope: scopeA,
          });
          assert.isTrue(pdfHits.ok);
          if (pdfHits.ok) {
            assert.strictEqual(pdfHits.data.length, 1);
            assert.strictEqual(pdfHits.data[0]?.fileId, "file-backfill-pdf");
          }

          const codeHits = yield* studio.searchLibraryFiles({
            query: "auroraMetric",
            filter: "code",
            expectedScope: scopeA,
          });
          assert.isTrue(codeHits.ok);
          if (codeHits.ok) {
            assert.strictEqual(codeHits.data.length, 1);
            assert.strictEqual(codeHits.data[0]?.fileId, "file-backfill-code");
          }

          // Cross-filter excludes non-matching category.
          const wrongFilter = yield* studio.searchLibraryFiles({
            query: "auroraMetric",
            filter: "pdf",
            expectedScope: scopeA,
          });
          assert.isTrue(wrongFilter.ok);
          if (wrongFilter.ok) {
            assert.strictEqual(wrongFilter.data.length, 0);
          }

          // Finish stream cleanly.
          releaseStream?.();

          // Soft-deleted file is immediately excluded from search.
          yield* store.deleteLibraryFile(scopeA, "file-backfill-code");
          const afterDelete = yield* studio.searchLibraryFiles({
            query: "auroraMetric",
            expectedScope: scopeA,
          });
          assert.isTrue(afterDelete.ok);
          if (afterDelete.ok) {
            assert.strictEqual(afterDelete.data.length, 0);
          }

          // Scope isolation: Scope B and Account B see zero hits from Scope A.
          yield* harness.selectWorkspace("acct-a", wsBId);
          const scopeBHits = yield* studio.searchLibraryFiles({
            query: "Helios",
            expectedScope: scopeB,
          });
          assert.isTrue(scopeBHits.ok);
          if (scopeBHits.ok) {
            assert.strictEqual(scopeBHits.data.length, 0);
          }

          yield* harness.selectWorkspace("acct-b", wsOtherId);
          const otherAcctHits = yield* studio.searchLibraryFiles({
            query: "Helios",
            expectedScope: scopeOtherAccount,
          });
          assert.isTrue(otherAcctHits.ok);
          if (otherAcctHits.ok) {
            assert.strictEqual(otherAcctHits.data.length, 0);
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "guards stale off-thread worker results with expectedVersionId so an older version never overwrites a newer version",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        const pendingReplies: Array<{ readonly id: number; readonly text: string }> = [];
        let messageHandler: ((msg: unknown) => void) | null = null;
        let sendCount = 0;
        let onSent: (() => void) | null = null;

        const waitForSend = () =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                if (pendingReplies.length > 0) {
                  resolve();
                  return;
                }
                onSent = resolve;
              }),
          );

        const controlledFactory: ExtractionWorkerFactory = () => ({
          send: (raw) => {
            sendCount += 1;
            const id =
              typeof raw === "object" && raw !== null && "id" in raw && typeof raw.id === "number"
                ? raw.id
                : sendCount;
            pendingReplies.push({
              id,
              text: sendCount === 1 ? "STALE_V1_TOKEN" : "FRESH_V2_TOKEN",
            });
            onSent?.();
            onSent = null;
          },
          onMessage: (handler) => {
            messageHandler = handler;
            return () => {
              messageHandler = null;
            };
          },
          onExit: () => () => undefined,
          terminate: () => undefined,
        });

        yield* Effect.gen(function* () {
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;
          const serviceScope = yield* Effect.scope;
          const ctx = yield* Effect.context();
          const runFork = Effect.runForkWith(ctx);

          yield* store.openScope(scopeA);
          const fileId = "file-stale-guard";
          const libPaths = yield* dirs.ensureLibraryFileDirectories(scopeA, fileId);
          writeFileSync(path.join(libPaths.versionsDir, "v1.md"), "v1", { mode: 0o400 });
          writeFileSync(path.join(libPaths.currentDir, "doc.md"), "v1", { mode: 0o600 });
          const v1 = yield* store.commitLibraryFileWithVersion(scopeA, {
            file: {
              fileId,
              origin: "generated",
              relativePath: "doc.md",
              storagePath: `library/${fileId}/current/doc.md`,
              displayName: "doc.md",
              mimeType: "text/markdown",
              sizeBytes: 2,
            },
            version: {
              versionNumber: 1,
              snapshotPath: `library/${fileId}/versions/v1.md`,
              sha256: "v1-hash",
              sizeBytes: 2,
              pinned: true,
            },
          });

          const openScopes = new Set([scopeKeyOf(scopeA)]);
          const indexer = makeStudioLibraryIndexer({
            store,
            directories: dirs,
            serviceScope,
            isScopeOpen: (k) => openScopes.has(k),
            runFork: (eff) => {
              runFork(eff);
            },
            workerFactory: controlledFactory,
          });

          // Enqueue v1, let it enter the worker.
          indexer.enqueue(scopeA, v1.file, v1.version);
          yield* waitForSend();
          assert.strictEqual(pendingReplies.length, 1);

          // While v1 is still extracting, commit v2 to SQLite!
          writeFileSync(path.join(libPaths.versionsDir, "v2.md"), "v2", { mode: 0o400 });
          const v2Version = yield* store.recordLibraryFileVersion(scopeA, {
            fileId,
            versionNumber: 2,
            snapshotPath: `library/${fileId}/versions/v2.md`,
            sha256: "v2-hash",
            sizeBytes: 2,
          });
          const v2File = yield* store.getLibraryFile(scopeA, fileId);
          assert.isDefined(v2File);
          if (!v2File) return;

          // Release the stale v1 worker response — expectedVersionId MUST reject it!
          const staleReply = pendingReplies.shift();
          if (staleReply !== undefined) {
            messageHandler?.(staleReply);
          }
          yield* Effect.promise(() => indexer.whenIdle());
          assert.strictEqual((yield* store.searchLibraryFiles(scopeA, "STALE_V1_TOKEN")).length, 0);

          // Now index v2 and verify FRESH_V2_TOKEN lands cleanly.
          indexer.enqueue(scopeA, v2File, v2Version);
          yield* waitForSend();
          const freshReply = pendingReplies.shift();
          if (freshReply !== undefined) {
            messageHandler?.(freshReply);
          }
          yield* Effect.promise(() => indexer.whenIdle());
          assert.strictEqual((yield* store.searchLibraryFiles(scopeA, "FRESH_V2_TOKEN")).length, 1);
          assert.strictEqual((yield* store.searchLibraryFiles(scopeA, "STALE_V1_TOKEN")).length, 0);

          indexer.dispose();
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "separates sign-out (preserves DBs & files) from complete account removal (deletes SQLite DBs, -wal/-shm sidecars, FTS5, preview cache, and studio folders with zero residuals)",
    () =>
      Effect.gen(function* () {
        const storageRoot = makeTempDir("zeke-studio-rm-db-");
        const studioRoot = makeTempDir("zeke-studio-rm-root-");
        const externalDir = makeTempDir("zeke-studio-rm-ext-");
        const modelCachePath = path.join(storageRoot, "studio-model-cache.json");
        const modelCache = makeFileStudioModelCache(modelCachePath);

        const docA = path.join(externalDir, "ada-notes.md");
        writeFileSync(docA, "Ada confidential quarterly notes token-alpha.");
        const docB = path.join(externalDir, "grace-notes.md");
        writeFileSync(docB, "Grace private roadmap token-beta.");

        const harness = makeStudioHarness({
          storageRoot,
          studioRoot,
          modelCache,
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          // Populate Account A across TWO workspaces (wsA and wsB) + staged preview copy.
          const chatA = yield* studio.createChat({ title: "Ada Chat", expectedScope: scopeA });
          assert.isTrue(chatA.ok);
          const impA = yield* studio.importAttachments({
            chatId: chatA.ok ? chatA.data.chatId : null,
            filePaths: [docA],
            expectedScope: scopeA,
          });
          assert.isTrue(impA.ok);
          if (!impA.ok) return;
          const fileIdA = impA.data[0]?.fileId;
          assert.isDefined(fileIdA);
          if (!fileIdA) return;

          // Stage a preview copy inside scopeA's previews directory to verify preview cache cleanup.
          const previewsDirA = yield* dirs.ensurePreviewsDir(scopeA);
          writeFileSync(path.join(previewsDirA, "staged-v1.md"), "cached preview", { mode: 0o400 });

          // Also create a second workspace DB for Account A (wsB) with WAL/SHM sidecars.
          yield* harness.selectWorkspace("acct-a", wsBId);
          const chatAB = yield* studio.createChat({
            title: "Ada WS-B Chat",
            expectedScope: scopeB,
          });
          assert.isTrue(chatAB.ok);

          // Populate Account B so we verify complete isolation.
          yield* harness.selectWorkspace("acct-b", wsOtherId);
          const chatB = yield* studio.createChat({
            title: "Grace Chat",
            expectedScope: scopeOtherAccount,
          });
          assert.isTrue(chatB.ok);
          const impB = yield* studio.importAttachments({
            chatId: chatB.ok ? chatB.data.chatId : null,
            filePaths: [docB],
            expectedScope: scopeOtherAccount,
          });
          assert.isTrue(impB.ok);

          // Switch back to Account A, then SIGN OUT Account A.
          yield* harness.selectWorkspace("acct-a", wsAId);
          const dbPathA1 = studioDbPath(storageRoot, scopeA);
          const dbPathA2 = studioDbPath(storageRoot, scopeB);
          const dbPathB = studioDbPath(storageRoot, scopeOtherAccount);
          assert.isTrue(existsSync(dbPathA1));
          assert.isTrue(existsSync(dbPathA2));
          assert.isTrue(existsSync(dbPathB));

          // Deleting account data while STILL signed in must be refused.
          const deniedWhileSignedIn = yield* studio.deleteAccountData("acct-a");
          assert.isFalse(deniedWhileSignedIn.ok);
          if (!deniedWhileSignedIn.ok) {
            assert.strictEqual(deniedWhileSignedIn.error, "invalid_state");
          }

          // Sign out Account A: DBs and library files MUST stay intact on disk!
          yield* harness.signOutAccount("acct-a");
          assert.isTrue(existsSync(dbPathA1));
          assert.isTrue(existsSync(dbPathA2));
          assert.isTrue(existsSync(dirs.accountDir("acct-a")));
          assert.isTrue(yield* studio.hasAccountData("acct-a"));

          // Signing back in restores Account A's chats, library files, and FTS5 search!
          yield* harness.signInAccount("acct-a", wsAId);
          const restoredSnap = yield* studio.getSnapshot;
          assert.strictEqual(restoredSnap.chats.length, 1);
          assert.strictEqual(restoredSnap.chats[0]?.chat.title, "Ada Chat");
          const restoredHits = yield* studio.searchLibraryFiles({
            query: "token-alpha",
            expectedScope: scopeA,
          });
          assert.isTrue(restoredHits.ok);
          if (restoredHits.ok) {
            assert.strictEqual(restoredHits.data.length, 1);
          }

          // Now sign out Account A again and place explicit -wal, -shm, -journal sidecars
          // next to its DBs to verify ZERO residual sidecars remain after explicit removal.
          yield* harness.signOutAccount("acct-a");
          writeFileSync(`${dbPathA1}-wal`, "wal-bytes");
          writeFileSync(`${dbPathA1}-shm`, "shm-bytes");
          writeFileSync(`${dbPathA1}-journal`, "journal-bytes");
          writeFileSync(`${dbPathA2}-wal`, "wal-bytes-2");
          writeFileSync(`${dbPathA2}-shm`, "shm-bytes-2");

          // Explicit complete account removal!
          const deleted = yield* studio.deleteAccountData("acct-a");
          assert.isTrue(deleted.ok);
          if (deleted.ok) {
            assert.isTrue(deleted.data.trashedAccount);
          }

          // ZERO residual files for Account A in <storageRoot>/studio/ OR <studioRoot>!
          const studioDbFolder = path.join(storageRoot, studioFolderName);
          const remainingDbEntries = readdirSync(studioDbFolder);
          const acctAPrefix = studioAccountDbPrefix("acct-a");
          assert.deepStrictEqual(
            remainingDbEntries.filter((name) => name.startsWith(acctAPrefix)),
            [],
          );
          assert.isFalse(existsSync(dbPathA1));
          assert.isFalse(existsSync(`${dbPathA1}-wal`));
          assert.isFalse(existsSync(`${dbPathA1}-shm`));
          assert.isFalse(existsSync(`${dbPathA1}-journal`));
          assert.isFalse(existsSync(dbPathA2));
          assert.isFalse(existsSync(`${dbPathA2}-wal`));
          assert.isFalse(existsSync(`${dbPathA2}-shm`));
          assert.isFalse(existsSync(dirs.accountDir("acct-a")));
          assert.isFalse(existsSync(previewsDirA));

          // hasAccountData must now return false for both Studio and StudioStore!
          assert.isFalse(yield* studio.hasAccountData("acct-a"));
          assert.isFalse(yield* store.hasAccountData("acct-a"));
          assert.isFalse(yield* dirs.hasAccountDirectories("acct-a"));

          // Account B remains 100% intact and searchable!
          assert.isTrue(existsSync(dbPathB));
          assert.isTrue(existsSync(dirs.accountDir("acct-b")));
          yield* harness.selectWorkspace("acct-b", wsOtherId);
          const graceHits = yield* studio.searchLibraryFiles({
            query: "token-beta",
            expectedScope: scopeOtherAccount,
          });
          assert.isTrue(graceHits.ok);
          if (graceHits.ok) {
            assert.strictEqual(graceHits.data.length, 1);
          }
          // Account A's folder is not recreated by reading Account B.
          assert.isFalse(existsSync(dirs.accountDir("acct-a")));
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "rejects ancestor-symlink library roots, skips body bytes for unsupported binaries, aborts in-flight worker extraction on cancelScopeAndAwait, and indexes agent-captured and externally-edited PDFs off-thread",
    () =>
      Effect.gen(function* () {
        // 1. Ancestor symlink replacing `<scopeDir>/library` must be rejected by BOTH preview reader and indexer.
        const outsideTarget = makeTempDir("zeke-studio-outside-lib-");
        const zipSrcDir = makeTempDir("zeke-studio-zip-src-");
        const zipSrc = path.join(zipSrcDir, "bundle.zip");
        writeFileSync(zipSrc, Buffer.from("PK\x03\x04dummy-zip-payload-bytes"));

        const symHarness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;
          const serviceScope = yield* Effect.scope;
          const ctx = yield* Effect.context();
          const runFork = Effect.runForkWith(ctx);

          const imported = yield* studio.importAttachments({
            chatId: null,
            filePaths: [zipSrc],
            expectedScope: scopeA,
          });
          assert.isTrue(imported.ok);
          if (!imported.ok) return;
          const zipFileId = imported.data[0]?.fileId;
          assert.isDefined(zipFileId);
          if (!zipFileId) return;

          // Unsupported binary preview skips reading file bytes while returning real stat size.
          const zipPreview = yield* studio.readLibraryFilePreview({
            fileId: zipFileId,
            expectedScope: scopeA,
          });
          assert.isTrue(zipPreview.ok);
          if (zipPreview.ok) {
            assert.strictEqual(zipPreview.data.bytes.byteLength, 0);
            assert.strictEqual(
              zipPreview.data.sizeBytes,
              Buffer.byteLength("PK\x03\x04dummy-zip-payload-bytes"),
            );
          }

          // Replace `<scopeDir>/library` with a symlink pointing outside `studioRoot`.
          const fakeFileId = "file-ancestor-symlink";
          const outsideFileDir = path.join(outsideTarget, fakeFileId);
          mkdirSync(path.join(outsideFileDir, "current"), { recursive: true });
          mkdirSync(path.join(outsideFileDir, "versions"), { recursive: true });
          writeFileSync(path.join(outsideFileDir, "current", "secret.md"), "SECRET_OUTSIDE_TOKEN");
          writeFileSync(path.join(outsideFileDir, "versions", "v1.md"), "SECRET_OUTSIDE_TOKEN");
          const committed = yield* store.commitLibraryFileWithVersion(scopeA, {
            file: {
              fileId: fakeFileId,
              origin: "generated",
              relativePath: "secret.md",
              storagePath: `library/${fakeFileId}/current/secret.md`,
              displayName: "secret.md",
              mimeType: "text/markdown",
              sizeBytes: 20,
            },
            version: {
              versionNumber: 1,
              snapshotPath: `library/${fakeFileId}/versions/v1.md`,
              sha256: "sym-sha",
              sizeBytes: 20,
              pinned: true,
            },
          });

          const libRoot = dirs.libraryRootDir(scopeA);
          rmSync(libRoot, { recursive: true, force: true });
          symlinkSync(outsideTarget, libRoot);

          const symPreview = yield* studio.readLibraryFilePreview({
            fileId: fakeFileId,
            expectedScope: scopeA,
          });
          assert.isFalse(symPreview.ok);
          if (!symPreview.ok) {
            assert.strictEqual(symPreview.error, "not_found");
          }

          let workerSent = false;
          const idx = makeStudioLibraryIndexer({
            store,
            directories: dirs,
            serviceScope,
            isScopeOpen: () => true,
            runFork: (eff) => {
              runFork(eff);
            },
            workerFactory: () => ({
              send: () => {
                workerSent = true;
              },
              onMessage: () => () => undefined,
              onExit: () => () => undefined,
              terminate: () => undefined,
            }),
          });
          idx.enqueue(scopeA, committed.file, committed.version);
          yield* Effect.promise(() => idx.whenIdle());
          assert.isFalse(workerSent);
          idx.dispose();
        }).pipe(Effect.provide(symHarness.layer));

        // 2. cancelScopeAndAwait aborts a wedged in-flight worker immediately (never stalling 15s).
        const abortHarness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;
          const serviceScope = yield* Effect.scope;
          const ctx = yield* Effect.context();
          const runFork = Effect.runForkWith(ctx);
          yield* store.openScope(scopeA);

          const fileId = "file-abort-worker";
          const libPaths = yield* dirs.ensureLibraryFileDirectories(scopeA, fileId);
          writeFileSync(path.join(libPaths.versionsDir, "v1.pdf"), buildFlatePdf(["Hang"]), {
            mode: 0o400,
          });
          writeFileSync(path.join(libPaths.currentDir, "hang.pdf"), buildFlatePdf(["Hang"]), {
            mode: 0o600,
          });
          const committed = yield* store.commitLibraryFileWithVersion(scopeA, {
            file: {
              fileId,
              origin: "generated",
              relativePath: "hang.pdf",
              storagePath: `library/${fileId}/current/hang.pdf`,
              displayName: "hang.pdf",
              mimeType: "application/pdf",
              sizeBytes: 32,
            },
            version: {
              versionNumber: 1,
              snapshotPath: `library/${fileId}/versions/v1.pdf`,
              sha256: "hang-v1",
              sizeBytes: 32,
              pinned: true,
            },
          });

          let resolveSent!: () => void;
          const sentPromise = new Promise<void>((resolve) => {
            resolveSent = resolve;
          });
          let terminatedCount = 0;
          const idx = makeStudioLibraryIndexer({
            store,
            directories: dirs,
            serviceScope,
            isScopeOpen: () => true,
            runFork: (eff) => {
              runFork(eff);
            },
            workerTimeoutMs: 15_000,
            workerFactory: () => ({
              send: () => {
                resolveSent();
              },
              onMessage: () => () => undefined,
              onExit: () => () => undefined,
              terminate: () => {
                terminatedCount += 1;
              },
            }),
          });

          idx.enqueue(scopeA, committed.file, committed.version);
          yield* Effect.promise(() => sentPromise);
          const startedAt = Date.now();
          yield* idx.cancelScopeAndAwait(scopeKeyOf(scopeA));
          const elapsedMs = Date.now() - startedAt;
          assert.isAtLeast(terminatedCount, 1);
          assert.isBelow(elapsedMs, 2_000);
          idx.dispose();
        }).pipe(Effect.provide(abortHarness.layer));

        // 3. Agent-captured PDF (via post-run capture) is automatically indexed off-thread into FTS5.
        const captureHarness = makeStudioHarness({
          adapters: () => [
            {
              ...makeFakeAdapter({ provider: "claude-code" }),
              startRun: async (input) => {
                input.emitter.emitStarted();
                writeFileSync(
                  path.join(input.workDir, "agent-brief.pdf"),
                  buildFlatePdf(["AgentCapturedQuantumToken"]),
                );
                input.emitter.emitTextDelta("Generated PDF.");
                input.emitter.emitTerminal({ status: "completed" });
                return { cancel: async () => {}, done: Promise.resolve() };
              },
            },
          ],
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const chatAns = yield* studio.createChat({ title: "PDF Capture", expectedScope: scopeA });
          assert.isTrue(chatAns.ok);
          if (!chatAns.ok) return;
          const runAns = yield* studio.startRun({
            chatId: chatAns.data.chatId,
            clientRequestId: "pdf-capture-req",
            prompt: "Create agent-brief.pdf",
            target: {
              providerInstanceId: "claude-code:local",
              provider: "claude-code",
              model: "claude-sonnet-4-6",
              options: { permissionMode: "supervised" },
            },
            expectedScope: scopeA,
          });
          assert.isTrue(runAns.ok);

          // Capture commits the PDF and only then queues it for indexing, so
          // neither the file list nor an idle indexer says the text is
          // searchable yet. Wait for the search itself to find it.
          const searchCaptured = studio.searchLibraryFiles({
            query: "AgentCapturedQuantumToken",
            filter: "pdf",
            expectedScope: scopeA,
          });
          yield* waitForEffect(() =>
            searchCaptured.pipe(Effect.map((answer) => answer.ok && answer.data.length > 0)),
          );

          const hits = yield* studio.searchLibraryFiles({
            query: "AgentCapturedQuantumToken",
            filter: "pdf",
            expectedScope: scopeA,
          });
          assert.isTrue(hits.ok);
          if (hits.ok) {
            assert.strictEqual(hits.data.length, 1);
            assert.strictEqual(hits.data[0]?.displayName, "agent-brief.pdf");
          }
        }).pipe(Effect.provide(captureHarness.layer));
      }),
  );
});
