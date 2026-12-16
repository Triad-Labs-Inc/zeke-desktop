import { assert, describe, it } from "@effect/vitest";
import { Data, Effect, Exit, Fiber } from "effect";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import {
  captureChatWorkFiles,
  makeStudioFileCaptureController,
} from "../src/main/studio/studioFileCapture.ts";
import {
  importAttachmentsToLibrary,
  StudioStagedAttachmentTracker,
} from "../src/main/studio/studioFileImport.ts";
import { makeStudioIpcHandlers } from "../src/main/studio/studioIpcHandlers.ts";
import {
  migrateLegacyChatDirectories,
  recoverInterruptedScopeStorage,
} from "../src/main/studio/studioLegacyMigration.ts";
import { makeStudioProjection, scopeKeyOf } from "../src/main/studio/studioProjection.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { evaluateStudioFileWritePolicy } from "../src/studio/fileWritePolicy.ts";
import { sha256FileNoFollowAsync } from "../src/studio/fsHelpers.ts";
import { StudioIpcChannel } from "../src/studioIpc.ts";
import { makeBaseTarget, makeTempDir, waitForEffect } from "./studioRunnerTestHelpers.ts";
import {
  makeStudioHarness,
  scopeA,
  scopeB,
  scopeOtherAccount,
} from "./studioServiceTestHelpers.ts";

class SimulatedFaultError extends Data.TaggedError("SimulatedFaultError")<{
  readonly message: string;
}> {}

describe("Studio M1 attachment import, file capture, migration & recovery", () => {
  it.effect(
    "copies originals into protected imports/, stages working copies in workDir, promotes generated outputs into scope-owned library/, and never duplicates untouched attachments",
    () =>
      Effect.gen(function* () {
        const externalDir = makeTempDir("zeke-studio-ext-");
        const budgetSrc = path.join(externalDir, "q4-budget.csv");
        const notesSrc = path.join(externalDir, "notes.md");
        writeFileSync(budgetSrc, "dept,amount\neng,120000\n");
        writeFileSync(notesSrc, "# Original Notes\nKeep original safe.");

        const baseFake = makeFakeAdapter({ provider: "claude-code" });
        const outputWriterAdapter: HarnessAdapter = {
          ...baseFake,
          startRun: async (input) => {
            input.emitter.emitStarted();
            // Modify staged notes.md working copy, leave q4-budget.csv untouched, and create a new output + symlink.
            writeFileSync(
              path.join(input.workDir, "notes.md"),
              "# Revised Notes\nUpdated inside workDir with forecast alpha.",
            );
            writeFileSync(
              path.join(input.workDir, "executive-summary.md"),
              "# Q4 Executive Summary\nRevenue grew 42 percent year over year.",
            );
            symlinkSync(budgetSrc, path.join(input.workDir, "escaped-link.csv"));
            input.emitter.emitTextDelta("Generated executive-summary.md and updated notes.md.");
            input.emitter.emitTerminal({ status: "completed" });
            return { cancel: async () => {}, done: Promise.resolve() };
          },
        };

        const harness = makeStudioHarness({
          adapters: () => [outputWriterAdapter],
          pickFiles: () => Effect.succeed([budgetSrc, notesSrc]),
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          const chatAns = yield* studio.createChat({ title: "Q4 Planning" });
          assert.isTrue(chatAns.ok);
          if (!chatAns.ok) return;
          const chatId = chatAns.data.chatId;

          const picked = yield* studio.pickAttachments({ chatId, expectedScope: scopeA });
          assert.isTrue(picked.ok);
          if (!picked.ok) return;
          assert.strictEqual(picked.data.length, 2);

          const budgetRef = picked.data.find((a) => a.name === "q4-budget.csv");
          const notesRef = picked.data.find((a) => a.name === "notes.md");
          assert.isDefined(budgetRef?.fileId);
          assert.isDefined(notesRef?.fileId);
          if (!budgetRef?.fileId || !notesRef?.fileId) return;

          // Originals live under protected imports/<fileId>/ outside workDir.
          const budgetImportPath = yield* dirs.validateAttachmentRelativePath(
            scopeA,
            budgetRef.relativePath,
          );
          const notesImportPath = yield* dirs.validateAttachmentRelativePath(
            scopeA,
            notesRef.relativePath,
          );
          assert.isTrue(budgetRef.relativePath.startsWith(`imports/${budgetRef.fileId}/`));
          assert.isTrue(notesRef.relativePath.startsWith(`imports/${notesRef.fileId}/`));

          // Even in full_access mode, protectedRoots deny agent writes to imports/ and library/.
          const chatPaths = dirs.chatPaths(scopeA, chatId);
          const protectedRoots = dirs.protectedRootsForScope(scopeA);
          for (const target of [budgetImportPath, notesImportPath, dirs.libraryRootDir(scopeA)]) {
            const decision = evaluateStudioFileWritePolicy({
              workDir: chatPaths.workDir,
              targetPath: target,
              mode: "full_access",
              protectedRoots,
              allowCreateInSupervised: true,
            });
            assert.strictEqual(decision.decision, "deny");
          }

          // Run agent with the attached files.
          const runAns = yield* studio.startRun({
            chatId,
            clientRequestId: "req-capture-1",
            prompt: "Summarize budget and update notes",
            target: makeBaseTarget(),
            attachments: picked.data,
            expectedScope: scopeA,
          });
          assert.isTrue(runAns.ok);

          // Wait for run completion and post-run capture to finish promoting BOTH executive-summary.md and notes.md v2.
          yield* waitForEffect(() =>
            Effect.gen(function* () {
              const files = yield* store.listLibraryFiles(scopeA);
              if (!files.some((f) => f.displayName === "executive-summary.md")) {
                return false;
              }
              const notesVers = yield* store.listLibraryFileVersions(scopeA, notesRef.fileId!);
              return notesVers.length === 2;
            }),
          );

          const allFiles = yield* store.listLibraryFiles(scopeA);
          // Exactly 3 library files: q4-budget.csv (untouched, NOT duplicated), notes.md (updated v2), executive-summary.md (generated).
          // Symlink escaped-link.csv MUST be ignored.
          assert.strictEqual(allFiles.length, 3);
          assert.isFalse(allFiles.some((f) => f.displayName === "escaped-link.csv"));

          // Untouched q4-budget.csv has only v1.
          const budgetVersions = yield* store.listLibraryFileVersions(scopeA, budgetRef.fileId);
          assert.strictEqual(budgetVersions.length, 1);

          // Modified notes.md promoted to v2 on the SAME stable fileId while imports/ original and v1 remain untouched!
          const notesVersions = yield* store.listLibraryFileVersions(scopeA, notesRef.fileId);
          assert.strictEqual(notesVersions.length, 2);
          assert.strictEqual(notesVersions[0]?.versionNumber, 2);
          assert.strictEqual(notesVersions[1]?.versionNumber, 1);
          assert.isTrue(notesVersions[1]?.pinned);
          assert.strictEqual(
            readFileSync(notesImportPath, "utf8"),
            "# Original Notes\nKeep original safe.",
          );
          assert.strictEqual(
            readFileSync(notesSrc, "utf8"),
            "# Original Notes\nKeep original safe.",
          );
          const notesLibFile = yield* store.getLibraryFile(scopeA, notesRef.fileId);
          assert.isDefined(notesLibFile);
          if (!notesLibFile) return;
          const notesCurrentAbs = yield* dirs.validateAttachmentRelativePath(
            scopeA,
            notesLibFile.storagePath,
          );
          assert.isTrue(readFileSync(notesCurrentAbs, "utf8").includes("forecast alpha"));

          // Generated executive-summary.md lives under library/<fileId>/ with original + current + v1 and FTS5 search hit.
          const summaryFile = allFiles.find((f) => f.displayName === "executive-summary.md");
          assert.isDefined(summaryFile);
          if (!summaryFile) return;
          assert.strictEqual(summaryFile.origin, "generated");
          assert.isTrue(
            summaryFile.storagePath.startsWith(`library/${summaryFile.fileId}/current/`),
          );
          assert.isTrue(
            summaryFile.originalPath?.startsWith(`library/${summaryFile.fileId}/original/`) ===
              true,
          );
          const searchAns = yield* studio.searchLibraryFiles({
            query: "42 percent",
            expectedScope: scopeA,
          });
          assert.isTrue(searchAns.ok);
          if (!searchAns.ok) return;
          assert.strictEqual(searchAns.data.length, 1);
          assert.strictEqual(searchAns.data[0]?.fileId, summaryFile.fileId);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "migrates legacy chat-owned directories with verified copies BEFORE cleanup and aborts cleanup on mid-migration failure so retry is safe and idempotent",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          const chatAns = yield* studio.createChat({ title: "Legacy Chat" });
          assert.isTrue(chatAns.ok);
          if (!chatAns.ok) return;
          const chatId = chatAns.data.chatId;

          // Seed a legacy v1 chat-owned folder directly under <scopeDir>/<chatId>/ with inputs/ and artifacts/.
          const scopeDir = dirs.scopeDir(scopeA);
          const legacyChatDir = path.join(scopeDir, chatId);
          const legacyInputsDir = path.join(legacyChatDir, "inputs");
          const legacyArtifactsDir = path.join(legacyChatDir, "artifacts");
          mkdirSync(legacyInputsDir, { recursive: true });
          mkdirSync(legacyArtifactsDir, { recursive: true });

          const inputFileA = path.join(legacyInputsDir, "alpha.txt");
          const inputFileB = path.join(legacyInputsDir, "beta.txt");
          const artifactFile = path.join(legacyArtifactsDir, "report.md");
          writeFileSync(inputFileA, "Alpha input content");
          writeFileSync(inputFileB, "Beta input content");
          writeFileSync(artifactFile, "# Legacy Report\nQuarterly migration verification token.");

          const alphaHash = (yield* Effect.promise(() => sha256FileNoFollowAsync(inputFileA)))
            .sha256;
          const reportHash = (yield* Effect.promise(() => sha256FileNoFollowAsync(artifactFile)))
            .sha256;

          // 1. Inject failure on the second legacy file: cleanup MUST be aborted!
          const failedReport = yield* migrateLegacyChatDirectories(store, dirs, scopeA, {
            onBeforeMigrateFile: (src) =>
              src.endsWith("beta.txt")
                ? Effect.fail(new SimulatedFaultError({ message: "simulated disk hiccup" }))
                : Effect.void,
          });
          assert.strictEqual(failedReport.cleanedLegacyDirs.length, 0);
          assert.strictEqual(failedReport.skippedOrFailedDirs.length, 1);
          // Legacy directory MUST STILL EXIST untouched because verification did not complete!
          assert.isTrue(existsSync(legacyChatDir));
          assert.isTrue(existsSync(inputFileB));
          assert.isTrue(existsSync(artifactFile));

          // 2. Retry migration cleanly: succeeds, verifies bytes+hashes+SQLite, cleans up legacy dir, and avoids duplicating alpha.txt!
          const okReport = yield* migrateLegacyChatDirectories(store, dirs, scopeA);
          assert.strictEqual(okReport.skippedOrFailedDirs.length, 0);
          assert.isTrue(okReport.cleanedLegacyDirs.includes(legacyChatDir));
          assert.isFalse(existsSync(legacyChatDir));

          const files = yield* store.listLibraryFiles(scopeA);
          assert.strictEqual(files.length, 3);

          const migratedAlpha = files.find((f) => f.displayName === "alpha.txt");
          const migratedReport = files.find((f) => f.displayName === "report.md");
          assert.isDefined(migratedAlpha);
          assert.isDefined(migratedReport);
          if (!migratedAlpha || !migratedReport) return;

          assert.strictEqual(migratedAlpha.origin, "attachment");
          assert.strictEqual(migratedReport.origin, "generated");
          const alphaVersions = yield* store.listLibraryFileVersions(scopeA, migratedAlpha.fileId);
          assert.strictEqual(alphaVersions[0]?.sha256, alphaHash);
          const reportVersions = yield* store.listLibraryFileVersions(
            scopeA,
            migratedReport.fileId,
          );
          assert.strictEqual(reportVersions[0]?.sha256, reportHash);

          // Migrated files are immediately searchable in private FTS5.
          const hits = yield* store.searchLibraryFiles(scopeA, "migration verification token");
          assert.strictEqual(hits.length, 1);
          assert.strictEqual(hits[0]?.fileId, migratedReport.fileId);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "handles chat deletion during a pending capture scan, preserves library files + protected imports + private search visibility, and deletes ONLY scratch workDir",
    () =>
      Effect.gen(function* () {
        const externalDir = makeTempDir("zeke-studio-del-ext-");
        const contractSrc = path.join(externalDir, "vendor-contract.md");
        writeFileSync(contractSrc, "Confidential vendor renewal clause gamma-99.");

        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          const chatAns = yield* studio.createChat({ title: "Vendor Negotiation" });
          assert.isTrue(chatAns.ok);
          if (!chatAns.ok) return;
          const chatId = chatAns.data.chatId;

          const imported = yield* studio.importAttachments({
            chatId,
            filePaths: [contractSrc],
            expectedScope: scopeA,
          });
          assert.isTrue(imported.ok);
          if (!imported.ok) return;
          const contractFileId = imported.data[0]!.fileId!;

          // Create two uncaptured generated outputs in workDir and start a slow in-flight capture scan.
          const chatPaths = yield* dirs.ensureChatWorkDir(scopeA, chatId);
          writeFileSync(
            path.join(chatPaths.workDir, "redlines.md"),
            "Recommended redlines for clause omega-77.",
          );
          writeFileSync(
            path.join(chatPaths.workDir, "summary.txt"),
            "Executive redline brief delta-55.",
          );

          // Simulate a pending scan by calling controller directly while concurrently invoking deleteChat on Studio.
          const serviceScope = yield* Effect.scope;
          const stagedTracker = new StudioStagedAttachmentTracker();
          const projection = makeStudioProjection({
            store,
            listener: { changed: () => Effect.void, invalidated: () => Effect.void },
            getCurrentScope: () => scopeA,
            getVisibleChatId: () => chatId,
            isScopeOpen: () => true,
          });
          const controller = makeStudioFileCaptureController({
            store,
            directories: dirs,
            projection,
            serviceScope,
            stagedTracker,
            isScopeOpen: () => true,
            isChatDeleting: () => false,
            hasActiveRunForChat: () => false,
          });

          let scanStartedResolve!: () => void;
          const scanStarted = new Promise<void>((resolve) => {
            scanStartedResolve = resolve;
          });
          let releaseScanResolve!: () => void;
          const releaseScan = new Promise<void>((resolve) => {
            releaseScanResolve = resolve;
          });

          yield* controller.schedulePostRunCapture(scopeA, chatId, null, {
            onBeforeFile: () =>
              Effect.promise(async () => {
                scanStartedResolve();
                await releaseScan;
              }),
          });

          yield* Effect.promise(() => scanStarted);
          assert.isTrue(controller.hasPendingCapture(scopeKeyOf(scopeA), chatId));

          // Trigger drainAndVerifyBeforeDelete while the scan is paused, wait until queued behind the scan, then release.
          const drainFiber = yield* Effect.forkChild(
            controller.drainAndVerifyBeforeDelete(scopeA, chatId),
          );
          yield* Effect.yieldNow;
          releaseScanResolve();
          const drainRes = yield* Fiber.join(drainFiber);
          assert.isTrue(drainRes.ok);

          // Now delete the chat via Studio service: deletes ONLY chats/<chatId>/ while keeping ALL library files & FTS5 search!
          const deleted = yield* studio.deleteChat(chatId, scopeA);
          assert.isTrue(deleted.ok);
          if (!deleted.ok) return;
          assert.isTrue(deleted.data.trashedFolder);
          assert.isFalse(existsSync(chatPaths.chatDir));

          // Protected imports/ original is STILL intact on disk!
          const contractImportPath = yield* dirs.validateAttachmentRelativePath(
            scopeA,
            imported.data[0]!.relativePath,
          );
          assert.strictEqual(
            readFileSync(contractImportPath, "utf8"),
            "Confidential vendor renewal clause gamma-99.",
          );

          // All 3 files survive in library_files with sourceChatId detached and sourceChatTitle preserved!
          const surviving = yield* store.listLibraryFiles(scopeA);
          assert.strictEqual(surviving.length, 3);
          for (const file of surviving) {
            assert.isNull(file.sourceChatId);
            assert.strictEqual(file.sourceChatTitle, "Vendor Negotiation");
            const abs = yield* dirs.validateAttachmentRelativePath(scopeA, file.storagePath);
            assert.isTrue(existsSync(abs));
          }

          // Private FTS5 search STILL finds both imported and captured files after originating chat deletion!
          const contractHits = yield* studio.searchLibraryFiles({
            query: "gamma-99",
            expectedScope: scopeA,
          });
          assert.isTrue(contractHits.ok);
          if (!contractHits.ok) return;
          assert.strictEqual(contractHits.data.length, 1);
          assert.strictEqual(contractHits.data[0]?.fileId, contractFileId);
          assert.isNull(contractHits.data[0]?.sourceChatId);
          assert.strictEqual(contractHits.data[0]?.sourceChatTitle, "Vendor Negotiation");

          const redlineHits = yield* studio.searchLibraryFiles({
            query: "omega-77",
            expectedScope: scopeA,
          });
          assert.isTrue(redlineHits.ok);
          if (!redlineHits.ok) return;
          assert.strictEqual(redlineHits.data.length, 1);
          assert.strictEqual(redlineHits.data[0]?.displayName, "redlines.md");
          assert.isNull(redlineHits.data[0]?.sourceChatId);
          assert.strictEqual(redlineHits.data[0]?.sourceChatTitle, "Vendor Negotiation");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "recovers safely from interrupted multi-file import and interrupted final capture across restart with unchanged originals and zero lost outputs",
    () =>
      Effect.gen(function* () {
        const externalDir = makeTempDir("zeke-studio-interrupt-ext-");
        const src1 = path.join(externalDir, "doc-1.txt");
        const src2 = path.join(externalDir, "doc-2.txt");
        const src3 = path.join(externalDir, "doc-3.txt");
        writeFileSync(src1, "Original payload one");
        writeFileSync(src2, "Original payload two");
        writeFileSync(src3, "Original payload three");

        const sharedStorageRoot = makeTempDir("zeke-studio-restart-db-");
        const sharedStudioRoot = makeTempDir("zeke-studio-restart-root-");
        const harness1 = makeStudioHarness({
          storageRoot: sharedStorageRoot,
          studioRoot: sharedStudioRoot,
        });

        let savedChatId = "";
        let workDirPath = "";

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          const chatAns = yield* studio.createChat({ title: "Interrupt Recovery" });
          assert.isTrue(chatAns.ok);
          if (!chatAns.ok) return;
          savedChatId = chatAns.data.chatId;

          // 1. Interrupt multi-file import on the 2nd file.
          const interruptedImport = yield* importAttachmentsToLibrary({
            store,
            directories: dirs,
            scope: scopeA,
            chatId: savedChatId,
            filePaths: [src1, src2, src3],
            onBeforeFile: (index) =>
              index === 1
                ? Effect.fail(new SimulatedFaultError({ message: "interrupted mid-import" }))
                : Effect.void,
          });
          assert.isFalse(interruptedImport.ok);
          // File 1 committed cleanly; all 3 external originals are unchanged.
          assert.strictEqual((yield* store.listLibraryFiles(scopeA)).length, 1);
          assert.strictEqual(readFileSync(src1, "utf8"), "Original payload one");
          assert.strictEqual(readFileSync(src2, "utf8"), "Original payload two");
          assert.strictEqual(readFileSync(src3, "utf8"), "Original payload three");

          // Safe retry of remaining files succeeds with zero lost files.
          const retryImport = yield* importAttachmentsToLibrary({
            store,
            directories: dirs,
            scope: scopeA,
            chatId: savedChatId,
            filePaths: [src2, src3],
          });
          assert.isTrue(retryImport.ok);
          assert.strictEqual((yield* store.listLibraryFiles(scopeA)).length, 3);

          // 2. Write 3 agent outputs in workDir and interrupt final capture after the 1st file.
          const chatPaths = yield* dirs.ensureChatWorkDir(scopeA, savedChatId);
          workDirPath = chatPaths.workDir;
          writeFileSync(path.join(workDirPath, "out-1.md"), "Output one verified");
          writeFileSync(path.join(workDirPath, "out-2.md"), "Output two survives crash");
          writeFileSync(path.join(workDirPath, "out-3.md"), "Output three survives crash");
          // Plant orphaned .tmp-* and .stage-* files simulating a hard kill mid-copy.
          writeFileSync(path.join(dirs.libraryRootDir(scopeA), ".tmp-orphan-crash"), "junk");
          writeFileSync(path.join(workDirPath, ".stage-orphan-crash"), "junk");

          const interruptedCapture = yield* Effect.exit(
            captureChatWorkFiles(store, dirs, scopeA, savedChatId, {
              strictVerify: true,
              onBeforeFile: (rel) =>
                rel === "out-2.md"
                  ? Effect.fail(new SimulatedFaultError({ message: "crash during final capture" }))
                  : Effect.void,
            }),
          );
          assert.isTrue(Exit.isFailure(interruptedCapture));
          // out-1.md captured, out-2/out-3 still safely sitting in workDir (NOT deleted!).
          assert.isTrue(existsSync(path.join(workDirPath, "out-2.md")));
          assert.isTrue(existsSync(path.join(workDirPath, "out-3.md")));
        }).pipe(Effect.provide(harness1.layer));

        // 3. Simulate full restart with a fresh Studio service pointing at the same storageRoot + studioRoot!
        const harness2 = makeStudioHarness({
          storageRoot: sharedStorageRoot,
          studioRoot: sharedStudioRoot,
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          // Opening scope triggers startup recovery: sweeps orphaned .tmp/.stage files and captures out-2.md + out-3.md without duplicating out-1.md!
          const snapshot = yield* studio.getSnapshot;
          assert.isTrue(snapshot.enabled);
          assert.isFalse(existsSync(path.join(dirs.libraryRootDir(scopeA), ".tmp-orphan-crash")));
          assert.isFalse(existsSync(path.join(workDirPath, ".stage-orphan-crash")));

          const filesAfterRestart = yield* store.listLibraryFiles(scopeA);
          const names = filesAfterRestart.map((f) => f.displayName).toSorted();
          assert.deepStrictEqual(names, [
            "doc-1.txt",
            "doc-2.txt",
            "doc-3.txt",
            "out-1.md",
            "out-2.md",
            "out-3.md",
          ]);

          // Verify out-1.md was NOT duplicated (still exactly 1 version).
          const out1 = filesAfterRestart.find((f) => f.displayName === "out-1.md")!;
          assert.strictEqual((yield* store.listLibraryFileVersions(scopeA, out1.fileId)).length, 1);

          // Idempotent recovery call produces zero extra temp files or duplicate entries.
          const secondRecovery = yield* recoverInterruptedScopeStorage(store, dirs, scopeA);
          assert.strictEqual(secondRecovery.removedTempFiles, 0);
          assert.strictEqual(secondRecovery.recoveredOutputFileIds.length, 0);
          assert.strictEqual((yield* store.listLibraryFiles(scopeA)).length, 6);
        }).pipe(Effect.provide(harness2.layer));
      }),
  );

  it.effect(
    "enforces strict (accountId, workspaceId) isolation and supports Start new chat with file end-to-end via IPC",
    () =>
      Effect.gen(function* () {
        const externalDir = makeTempDir("zeke-studio-iso-ext-");
        const secretSrc = path.join(externalDir, "secret-plan.md");
        writeFileSync(secretSrc, "# Workspace A Secret\nTop secret launch timeline.");

        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const handlers = yield* makeStudioIpcHandlers;
          const dirs = yield* StudioDirectories;

          // Import file in Scope A.
          const chatA = yield* handlers[StudioIpcChannel.createStudioChat]({
            title: "Workspace A Chat",
            expectedScope: scopeA,
          });
          assert.isTrue(chatA.ok);
          if (!chatA.ok) return;

          const imported = yield* handlers[StudioIpcChannel.importStudioAttachments]({
            chatId: chatA.data.chatId,
            filePaths: [secretSrc],
            expectedScope: scopeA,
          });
          assert.isTrue(imported.ok);
          if (!imported.ok) return;
          const fileRef = imported.data[0]!;
          assert.isDefined(fileRef.fileId);
          if (fileRef.fileId === undefined) return;
          const importedFileId = fileRef.fileId;

          // Start new chat with file in Scope A succeeds and stages a working copy in the new chat's workDir.
          const newChatWithFile = yield* handlers[StudioIpcChannel.startNewStudioChatWithFile]({
            fileId: importedFileId,
            expectedScope: scopeA,
          });
          assert.isTrue(newChatWithFile.ok);
          if (!newChatWithFile.ok) return;
          assert.notStrictEqual(newChatWithFile.data.chat.chatId, chatA.data.chatId);
          assert.strictEqual(newChatWithFile.data.attachment.fileId, importedFileId);
          const newChatWorkDir = dirs.chatPaths(scopeA, newChatWithFile.data.chat.chatId).workDir;
          assert.isTrue(readdirSync(newChatWorkDir).includes("secret-plan.md"));

          // Switch to Workspace B (same account, different workspace).
          yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);

          // Workspace B CANNOT list, search, start a chat with, or attach Workspace A's library file!
          const listB = yield* handlers[StudioIpcChannel.listStudioLibraryFiles]({
            expectedScope: scopeB,
          });
          assert.isTrue(listB.ok);
          if (listB.ok) {
            assert.strictEqual(listB.data.length, 0);
          }

          const searchB = yield* handlers[StudioIpcChannel.searchStudioLibraryFiles]({
            query: "launch timeline",
            expectedScope: scopeB,
          });
          assert.isTrue(searchB.ok);
          if (searchB.ok) {
            assert.strictEqual(searchB.data.length, 0);
          }

          const crossScopeStart = yield* handlers[StudioIpcChannel.startNewStudioChatWithFile]({
            fileId: importedFileId,
            expectedScope: scopeB,
          });
          assert.isFalse(crossScopeStart.ok);
          if (!crossScopeStart.ok) {
            assert.strictEqual(crossScopeStart.error, "not_found");
          }

          const chatB = yield* handlers[StudioIpcChannel.createStudioChat]({
            title: "Workspace B Chat",
            expectedScope: scopeB,
          });
          assert.isTrue(chatB.ok);
          if (!chatB.ok) return;

          const crossScopeAttach = yield* handlers[StudioIpcChannel.startStudioRun]({
            chatId: chatB.data.chatId,
            clientRequestId: "req-cross-scope-att",
            prompt: "Steal file from Workspace A",
            target: makeBaseTarget(),
            attachments: [fileRef],
            expectedScope: scopeB,
          });
          assert.isFalse(crossScopeAttach.ok);

          // Switch to another account (Account B, Workspace Other) and confirm isolation too.
          yield* harness.selectWorkspace(
            scopeOtherAccount.accountId,
            scopeOtherAccount.workspaceId,
          );
          const crossAcctStart = yield* handlers[StudioIpcChannel.startNewStudioChatWithFile]({
            fileId: importedFileId,
            expectedScope: scopeOtherAccount,
          });
          assert.isFalse(crossAcctStart.ok);
          if (!crossAcctStart.ok) {
            assert.strictEqual(crossAcctStart.error, "not_found");
          }

          // Stale expectedScope from Workspace A is rejected with scope_mismatch.
          const staleScopeStart = yield* handlers[StudioIpcChannel.startNewStudioChatWithFile]({
            fileId: importedFileId,
            expectedScope: scopeA,
          });
          assert.isFalse(staleScopeStart.ok);
          if (!staleScopeStart.ok) {
            assert.strictEqual(staleScopeStart.error, "scope_mismatch");
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "rejects pickAttachments with scope_mismatch when active workspace switches while the native picker is open and migrates legacy subdirectories inside chats/<chatId>/",
    () =>
      Effect.gen(function* () {
        const externalDir = makeTempDir("zeke-studio-picker-race-");
        const pickedSrc = path.join(externalDir, "confidential.txt");
        writeFileSync(pickedSrc, "Workspace A only secret");

        let onPickerOpen: (() => Effect.Effect<void>) | undefined;
        const harness = makeStudioHarness({
          pickFiles: () =>
            Effect.gen(function* () {
              if (onPickerOpen !== undefined) {
                yield* onPickerOpen();
              }
              return [pickedSrc];
            }),
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          // 1. Switch workspace mid-dialog -> pickAttachments MUST fail with scope_mismatch and import 0 files into Workspace B!
          onPickerOpen = () => harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
          const racedPick = yield* studio.pickAttachments({ chatId: null, expectedScope: scopeA });
          assert.isFalse(racedPick.ok);
          if (!racedPick.ok) {
            assert.strictEqual(racedPick.error, "scope_mismatch");
          }
          assert.strictEqual((yield* store.listLibraryFiles(scopeB)).length, 0);

          // 2. Migrate legacy inputs/ and artifacts/ subdirectories inside chats/<chatId>/ while keeping work/.
          const chatB = yield* studio.createChat({ title: "Nested Legacy Chat" });
          assert.isTrue(chatB.ok);
          if (!chatB.ok) return;
          const chatPaths = yield* dirs.ensureChatWorkDir(scopeB, chatB.data.chatId);
          const nestedInputs = path.join(chatPaths.chatDir, "inputs");
          const nestedArtifacts = path.join(chatPaths.chatDir, "artifacts");
          mkdirSync(nestedInputs, { recursive: true });
          mkdirSync(nestedArtifacts, { recursive: true });
          writeFileSync(path.join(nestedInputs, "input.csv"), "k,v\na,1\n");
          writeFileSync(path.join(nestedArtifacts, "deck-notes.md"), "Slide deck outline");
          writeFileSync(path.join(chatPaths.workDir, "scratch.txt"), "keep work dir");

          const mig = yield* migrateLegacyChatDirectories(store, dirs, scopeB);
          assert.strictEqual(mig.skippedOrFailedDirs.length, 0);
          assert.isFalse(existsSync(nestedInputs));
          assert.isFalse(existsSync(nestedArtifacts));
          assert.isTrue(existsSync(path.join(chatPaths.workDir, "scratch.txt")));

          const filesB = yield* store.listLibraryFiles(scopeB);
          assert.deepStrictEqual(filesB.map((f) => f.displayName).toSorted(), [
            "deck-notes.md",
            "input.csv",
          ]);
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
