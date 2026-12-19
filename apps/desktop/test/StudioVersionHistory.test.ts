import { assert, describe, it } from "@effect/vitest";
import { Data, Effect, Fiber } from "effect";
import { chmodSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { makeStudioExternalWatchController } from "../src/main/studio/studioExternalWatch.ts";
import {
  captureChatWorkFiles,
  makeStudioFileCaptureController,
} from "../src/main/studio/studioFileCapture.ts";
import { makeStudioIpcHandlers } from "../src/main/studio/studioIpcHandlers.ts";
import { StudioStagedAttachmentTracker } from "../src/main/studio/studioFileImport.ts";
import {
  makeLibraryFileLock,
  StudioPromotionError,
} from "../src/main/studio/studioLibraryPromotion.ts";
import { makeStudioProjection, scopeKeyOf } from "../src/main/studio/studioProjection.ts";
import { recoverInterruptedScopeStorage } from "../src/main/studio/studioScopeRecovery.ts";
import {
  listLibraryFileVersions,
  restoreLibraryFileVersion,
} from "../src/main/studio/studioVersionHistory.ts";
import { applyScopePatches } from "../src/renderer/lib/studioPatches.ts";
import {
  copyFileExclusiveAsync,
  sha256FileNoFollowAsync,
  StudioFileTooLargeError,
} from "../src/studio/fsHelpers.ts";
import { StudioPathContainmentError } from "../src/studio/pathContainment.ts";
import { StudioIpcChannel, type StudioPatch } from "../src/studioIpc.ts";
import { makeTempDir, waitForEffect } from "./studioRunnerTestHelpers.ts";
import {
  makeStudioHarness,
  scopeA,
  scopeB,
  scopeOtherAccount,
} from "./studioServiceTestHelpers.ts";

class TransientScanError extends Data.TaggedError("TransientScanError")<{
  readonly message: string;
}> {}

describe("Studio M1 version history, verified CoW snapshots, external watch & recovery", () => {
  it.effect(
    "stages verified CoW snapshots with mandatory SHA-256 read-back and falls back safely to handle-bound O_NOFOLLOW copy on unsupported filesystems",
    () =>
      Effect.gen(function* () {
        const dir = makeTempDir("zeke-studio-cow-");
        const srcPath = path.join(dir, "deck.md");
        const content = "# Q4 Board Deck\nCopy-on-write verification payload.\n";
        writeFileSync(srcPath, content);
        const hashed = yield* Effect.promise(() => sha256FileNoFollowAsync(srcPath));

        // 1. Verified CoW snapshot (APFS/reflink on macOS, transparent fallback elsewhere).
        const snap1 = path.join(dir, "v1.md");
        const res1 = yield* Effect.promise(() =>
          copyFileExclusiveAsync(srcPath, snap1, {
            mode: 0o400,
            expectedSha256: hashed.sha256,
            verifyReadBack: true,
            preferCoW: true,
          }),
        );
        assert.strictEqual(res1.sha256, hashed.sha256);
        assert.strictEqual(readFileSync(snap1, "utf8"), content);

        // 2. Forced ENOTSUP clone error falls back cleanly to O_NOFOLLOW handle-bound copy.
        const snap2 = path.join(dir, "v2.md");
        const res2 = yield* Effect.promise(() =>
          copyFileExclusiveAsync(srcPath, snap2, {
            mode: 0o400,
            expectedSha256: hashed.sha256,
            verifyReadBack: true,
            preferCoW: true,
            cowCloneFn: async () => {
              const err = Object.assign(new Error("clone not supported"), { code: "ENOTSUP" });
              throw err;
            },
          }),
        );
        assert.isFalse(res2.usedCoW);
        assert.strictEqual(res2.sha256, hashed.sha256);
        assert.strictEqual(readFileSync(snap2, "utf8"), content);

        // 3. Still enforces symlink rejection and maxBytes on CoW requests.
        const linkPath = path.join(dir, "link.md");
        symlinkSync(srcPath, linkPath);
        const symlinkErr = yield* Effect.promise(() =>
          copyFileExclusiveAsync(linkPath, path.join(dir, "v3.md"), {
            expectedSha256: hashed.sha256,
            verifyReadBack: true,
            preferCoW: true,
          }).then(
            () => null,
            (err: unknown) => err,
          ),
        );
        assert.isTrue(symlinkErr instanceof StudioPathContainmentError);

        const tooLargeErr = yield* Effect.promise(() =>
          copyFileExclusiveAsync(srcPath, path.join(dir, "v4.md"), {
            maxBytes: 8,
            expectedSha256: hashed.sha256,
            verifyReadBack: true,
            preferCoW: true,
          }).then(
            () => null,
            (err: unknown) => err,
          ),
        );
        assert.isTrue(tooLargeErr instanceof StudioFileTooLargeError);
      }),
  );

  it.effect(
    "rejects restore cleanly when a historical snapshot is damaged, missing, or symlinked without touching live current/ or SQLite",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          const chat = yield* studio.createChat({ title: "Tamper Test" });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const workDir = (yield* dirs.ensureChatWorkDir(scopeA, chat.data.chatId)).workDir;
          const workFile = path.join(workDir, "report.md");

          writeFileSync(workFile, "# Report v1\nOriginal verified bytes.");
          const c1 = yield* captureChatWorkFiles(store, dirs, scopeA, chat.data.chatId, {
            strictVerify: true,
          });
          assert.strictEqual(c1.captured.length, 1);
          const fileId = c1.captured[0]!.file.fileId;

          writeFileSync(workFile, "# Report v2\nLive current version bytes.");
          const c2 = yield* captureChatWorkFiles(store, dirs, scopeA, chat.data.chatId, {
            strictVerify: true,
          });
          assert.strictEqual(c2.captured.length, 1);

          const fileBefore = (yield* store.getLibraryFile(scopeA, fileId))!;
          const versionsBefore = yield* store.listLibraryFileVersions(scopeA, fileId);
          assert.strictEqual(versionsBefore.length, 2);
          const v1 = versionsBefore.find((v) => v.versionNumber === 1)!;
          const v1Abs = path.join(dirs.scopeDir(scopeA), ...v1.snapshotPath.split("/"));
          const currentAbs = path.join(dirs.scopeDir(scopeA), ...fileBefore.storagePath.split("/"));

          // 1. Tamper v1 snapshot bytes on disk.
          chmodSync(v1Abs, 0o600);
          writeFileSync(v1Abs, "# CORRUPTED SNAPSHOT BYTES");
          chmodSync(v1Abs, 0o400);

          const tamperedRestore = yield* studio.restoreLibraryFileVersion({
            fileId,
            versionNumber: 1,
            expectedScope: scopeA,
          });
          assert.isFalse(tamperedRestore.ok);
          if (!tamperedRestore.ok) {
            assert.strictEqual(tamperedRestore.error, "storage_error");
            assert.isFalse(tamperedRestore.message.includes(dirs.scopeDir(scopeA)));
          }

          // Live current/ bytes and SQLite rows remain 100% untouched.
          assert.strictEqual(
            readFileSync(currentAbs, "utf8"),
            "# Report v2\nLive current version bytes.",
          );
          const fileAfterTamper = (yield* store.getLibraryFile(scopeA, fileId))!;
          assert.strictEqual(fileAfterTamper.latestVersionId, fileBefore.latestVersionId);
          assert.strictEqual((yield* store.listLibraryFileVersions(scopeA, fileId)).length, 2);

          // 2. Replace v1 snapshot with a symlink -> also rejected cleanly.
          chmodSync(v1Abs, 0o600);
          rmSync(v1Abs, { force: true });
          symlinkSync(currentAbs, v1Abs);
          const symlinkRestore = yield* studio.restoreLibraryFileVersion({
            fileId,
            versionNumber: 1,
            expectedScope: scopeA,
          });
          assert.isFalse(symlinkRestore.ok);
          assert.strictEqual(
            readFileSync(currentAbs, "utf8"),
            "# Report v2\nLive current version bytes.",
          );
          assert.strictEqual((yield* store.listLibraryFileVersions(scopeA, fileId)).length, 2);

          // 3. Delete v1 snapshot completely -> also rejected cleanly.
          rmSync(v1Abs, { force: true });
          const missingRestore = yield* studio.restoreLibraryFileVersion({
            fileId,
            versionNumber: 1,
            expectedScope: scopeA,
          });
          assert.isFalse(missingRestore.ok);
          assert.strictEqual(
            readFileSync(currentAbs, "utf8"),
            "# Report v2\nLive current version bytes.",
          );
          assert.strictEqual((yield* store.listLibraryFileVersions(scopeA, fileId)).length, 2);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "protects unsaved external edits before restore (v2 external edit, v3 restored v1, and v2 remains restorable)",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          const chat = yield* studio.createChat({ title: "Preserve External Edit" });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const workDir = (yield* dirs.ensureChatWorkDir(scopeA, chat.data.chatId)).workDir;
          writeFileSync(path.join(workDir, "brief.md"), "Version 1 original token alpha-one.");
          const c1 = yield* captureChatWorkFiles(store, dirs, scopeA, chat.data.chatId, {
            strictVerify: true,
          });
          const fileId = c1.captured[0]!.file.fileId;
          const file = (yield* store.getLibraryFile(scopeA, fileId))!;
          const currentAbs = path.join(dirs.scopeDir(scopeA), ...file.storagePath.split("/"));

          // Externally edit current/ directly WITHOUT capturing first.
          writeFileSync(currentAbs, "Unsaved external edit token beta-two.");

          const beforeRestoreEvents = harness.changed.length;
          const restoredV1 = yield* studio.restoreLibraryFileVersion({
            fileId,
            versionNumber: 1,
            expectedScope: scopeA,
          });
          assert.isTrue(restoredV1.ok);
          if (!restoredV1.ok) return;

          // External edit preserved as v2; restore recorded as v3; current/ equals v1.
          assert.strictEqual(restoredV1.data.preservedExternalEditVersion?.versionNumber, 2);
          assert.strictEqual(restoredV1.data.version.versionNumber, 3);
          assert.strictEqual(
            readFileSync(currentAbs, "utf8"),
            "Version 1 original token alpha-one.",
          );

          // Emitted library_file_upserted patch for the restored file.
          const newPatches = harness.changed.slice(beforeRestoreEvents).flatMap((e) => e.patches);
          assert.isTrue(
            newPatches.some((p) => p.kind === "library_file_upserted" && p.file.fileId === fileId),
          );

          // FTS5 re-indexed with restored v1 content.
          const searchV1 = yield* studio.searchLibraryFiles({
            query: "alpha-one",
            expectedScope: scopeA,
          });
          assert.isTrue(searchV1.ok);
          if (searchV1.ok) {
            assert.strictEqual(searchV1.data.length, 1);
          }

          // Preserved external edit v2 is itself restorable!
          const restoredV2 = yield* studio.restoreLibraryFileVersion({
            fileId,
            versionNumber: 2,
            expectedScope: scopeA,
          });
          assert.isTrue(restoredV2.ok);
          if (!restoredV2.ok) return;
          assert.isNull(restoredV2.data.preservedExternalEditVersion);
          assert.strictEqual(restoredV2.data.version.versionNumber, 4);
          assert.strictEqual(
            readFileSync(currentAbs, "utf8"),
            "Unsaved external edit token beta-two.",
          );

          const versionsAns = yield* studio.listLibraryFileVersions({
            fileId,
            expectedScope: scopeA,
          });
          assert.isTrue(versionsAns.ok);
          if (versionsAns.ok) {
            assert.deepStrictEqual(
              versionsAns.data.map((v) => v.versionNumber),
              [4, 3, 2, 1],
            );
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.live(
    "serializes concurrent external edits, skips identical saves, detects external rename ambiguity without guessing, and disposes watchers cleanly",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;
          const mainContext = yield* Effect.context();
          const runPromise = Effect.runPromiseWith(mainContext);
          const fileLock = makeLibraryFileLock();

          const emittedPatches: Array<StudioPatch> = [];
          const projection = makeStudioProjection({
            store,
            listener: {
              changed: (ev) =>
                Effect.sync(() => {
                  emittedPatches.push(...ev.patches);
                }),
              invalidated: () => Effect.void,
            },
            getCurrentScope: () => scopeA,
            getVisibleChatId: () => null,
            isScopeOpen: () => true,
          });

          const watcher = makeStudioExternalWatchController({
            store,
            directories: dirs,
            fileLock,
            projection,
            isScopeOpen: () => true,
            runPromise,
            settleDelayMs: 40,
            maxWatchers: 4,
          });

          const chat = yield* studio.createChat({ title: "External Watch Test" });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const workDir = (yield* dirs.ensureChatWorkDir(scopeA, chat.data.chatId)).workDir;
          writeFileSync(path.join(workDir, "model.csv"), "k,v\na,1\n");
          const c1 = yield* captureChatWorkFiles(store, dirs, scopeA, chat.data.chatId, {
            strictVerify: true,
          });
          const fileId = c1.captured[0]!.file.fileId;
          const file = (yield* store.getLibraryFile(scopeA, fileId))!;
          const libPaths = dirs.libraryFilePaths(scopeA, fileId);
          const currentAbs = path.join(dirs.scopeDir(scopeA), ...file.storagePath.split("/"));

          // 1. Identical save produces ZERO duplicate versions.
          writeFileSync(currentAbs, "k,v\na,1\n");
          const identical = yield* watcher.captureExternalEditNow(scopeA, fileId);
          assert.strictEqual(identical.status, "unchanged");
          assert.strictEqual((yield* store.listLibraryFileVersions(scopeA, fileId)).length, 1);

          // 2. Concurrent external edits serialize cleanly under fileLock.
          writeFileSync(currentAbs, "k,v\na,2\n");
          const f1 = yield* Effect.forkChild(watcher.captureExternalEditNow(scopeA, fileId));
          const f2 = yield* Effect.forkChild(watcher.captureExternalEditNow(scopeA, fileId));
          const [r1, r2] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2)]);
          const statuses = [r1.status, r2.status].toSorted();
          assert.deepStrictEqual(statuses, ["captured", "unchanged"]);
          const versionsAfterConcurrent = yield* store.listLibraryFileVersions(scopeA, fileId);
          assert.strictEqual(versionsAfterConcurrent.length, 2);
          const diskHash = yield* Effect.promise(() => sha256FileNoFollowAsync(currentAbs));
          assert.strictEqual(versionsAfterConcurrent[0]?.sha256, diskHash.sha256);

          // 3. Live fs.watch watcher captures an external edit and ignores identical re-save.
          assert.isTrue(watcher.watchLibraryFile(scopeA, fileId));
          assert.strictEqual(watcher.activeWatcherCount(), 1);
          // Allow macOS FSEvents stream registration to settle before writing in-place.
          yield* Effect.sleep("25 millis");
          writeFileSync(currentAbs, "k,v\na,3\n");
          yield* waitForEffect(() =>
            Effect.gen(function* () {
              const vers = yield* store.listLibraryFileVersions(scopeA, fileId);
              return vers.length === 3;
            }),
          );
          yield* watcher.awaitInflightForFile(scopeA, fileId);

          // 4. External rename ambiguity: remove current/model.csv and leave candidate files.
          rmSync(currentAbs, { force: true });
          writeFileSync(path.join(libPaths.currentDir, "model-renamed.csv"), "k,v\na,99\n");
          writeFileSync(path.join(libPaths.currentDir, "model-copy.csv"), "k,v\na,100\n");
          // Also plant ignored temp file to prove it is NOT included in candidateNames.
          writeFileSync(path.join(libPaths.currentDir, "~$model.csv"), "lock");

          const ambig = yield* watcher.captureExternalEditNow(scopeA, fileId);
          assert.strictEqual(ambig.status, "rename_ambiguous");
          if (ambig.status === "rename_ambiguous") {
            assert.strictEqual(ambig.ambiguity.expectedName, "model.csv");
            assert.deepStrictEqual(ambig.ambiguity.candidateNames, [
              "model-copy.csv",
              "model-renamed.csv",
            ]);
            assert.isFalse(ambig.ambiguity.message.includes(libPaths.currentDir));
          }
          // library_files and versions are NOT corrupted or mutated!
          const fileAfterAmbig = (yield* store.getLibraryFile(scopeA, fileId))!;
          assert.strictEqual(fileAfterAmbig.storagePath, file.storagePath);
          assert.strictEqual((yield* store.listLibraryFileVersions(scopeA, fileId)).length, 3);
          assert.isDefined(watcher.getRenameAmbiguity(scopeA, fileId));
          assert.isTrue(
            emittedPatches.some(
              (p) => p.kind === "library_file_rename_ambiguous" && p.fileId === fileId,
            ),
          );

          // Restoring v1 recreates current/model.csv and clears ambiguity.
          const restored = yield* restoreLibraryFileVersion(
            {
              store,
              directories: dirs,
              fileLock,
              projection,
              onRestored: (s, id) => watcher.clearAmbiguity(s, id),
            },
            scopeA,
            fileId,
            1,
          );
          assert.isTrue(restored.ok);
          assert.isUndefined(watcher.getRenameAmbiguity(scopeA, fileId));
          assert.strictEqual(readFileSync(currentAbs, "utf8"), "k,v\na,1\n");

          // Clean scope teardown disposes watchers and ambiguity map.
          watcher.closeScope(scopeKeyOf(scopeA));
          assert.strictEqual(watcher.activeWatcherCount(), 0);
          watcher.closeAll();
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.live(
    "retries interrupted post-run capture scans and heals crash-interrupted restores on startup recovery",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;
          const serviceScope = yield* Effect.scope;
          const fileLock = makeLibraryFileLock();
          const stagedTracker = new StudioStagedAttachmentTracker();
          const projection = makeStudioProjection({
            store,
            listener: { changed: () => Effect.void, invalidated: () => Effect.void },
            getCurrentScope: () => scopeA,
            getVisibleChatId: () => null,
            isScopeOpen: () => true,
          });

          const chat = yield* studio.createChat({ title: "Retry & Crash Recovery" });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const chatId = chat.data.chatId;
          const workDir = (yield* dirs.ensureChatWorkDir(scopeA, chatId)).workDir;
          writeFileSync(path.join(workDir, "alpha.md"), "Alpha output v1");
          writeFileSync(path.join(workDir, "beta.md"), "Beta output v1");

          // 1. Transient failure on first 2 post-run capture passes retries and captures ALL files!
          const controller = makeStudioFileCaptureController({
            store,
            directories: dirs,
            projection,
            serviceScope,
            stagedTracker,
            fileLock,
            isScopeOpen: () => true,
            isChatDeleting: () => false,
            hasActiveRunForChat: () => false,
            yieldDelayMs: 5,
            maxRetryAttempts: 3,
            retryDelayMs: 10,
          });

          let betaFailures = 0;
          yield* controller.schedulePostRunCapture(scopeA, chatId, null, {
            onBeforeFile: (rel) => {
              if (rel === "beta.md" && betaFailures < 2) {
                betaFailures += 1;
                return Effect.fail(new TransientScanError({ message: "EBUSY mid-write" }));
              }
              return Effect.void;
            },
          });

          yield* waitForEffect(() =>
            Effect.gen(function* () {
              const files = yield* store.listLibraryFiles(scopeA);
              return files.length === 2;
            }),
          );
          assert.strictEqual(betaFailures, 2);

          // 2. Startup recovery ALSO retries transient scan failures on uncaptured files.
          writeFileSync(path.join(workDir, "gamma.md"), "Gamma output recovered");
          let gammaFailures = 0;
          const rec1 = yield* recoverInterruptedScopeStorage(store, dirs, scopeA, {
            stagedTracker,
            fileLock,
            maxScanRetries: 2,
            retryDelayMs: 5,
            onBeforeFile: (rel) => {
              if (rel === "gamma.md" && gammaFailures < 1) {
                gammaFailures += 1;
                return Effect.fail(new TransientScanError({ message: "transient recovery io" }));
              }
              return Effect.void;
            },
          });
          assert.strictEqual(gammaFailures, 1);
          assert.strictEqual(rec1.recoveredOutputFileIds.length, 1);

          // 3. Crash recovery of interrupted restore (failure AFTER SQLite commit BEFORE rename).
          const alphaFile = (yield* store.listLibraryFiles(scopeA)).find(
            (f) => f.displayName === "alpha.md",
          )!;
          const alphaWork = path.join(workDir, "alpha.md");
          writeFileSync(alphaWork, "Alpha output v2");
          yield* captureChatWorkFiles(store, dirs, scopeA, chatId, { strictVerify: true });

          const alphaCurrentAbs = path.join(
            dirs.scopeDir(scopeA),
            ...alphaFile.storagePath.split("/"),
          );
          assert.strictEqual(readFileSync(alphaCurrentAbs, "utf8"), "Alpha output v2");

          // Simulate crash right after SQLite commits v3 (restore of v1) and before current/ rename!
          const crashedRestore = yield* restoreLibraryFileVersion(
            { store, directories: dirs, fileLock },
            scopeA,
            alphaFile.fileId,
            1,
            {
              beforePublishCurrent: () =>
                Effect.fail(
                  new StudioPromotionError({
                    code: "io_error",
                    message: "Simulated crash before current rename.",
                  }),
                ),
            },
          );
          assert.isFalse(crashedRestore.ok);
          // SQLite committed v3, while live current/ still has stale v2 bytes!
          const versAfterCrash = yield* store.listLibraryFileVersions(scopeA, alphaFile.fileId);
          assert.strictEqual(versAfterCrash[0]?.versionNumber, 3);
          assert.strictEqual(readFileSync(alphaCurrentAbs, "utf8"), "Alpha output v2");

          // Startup recovery heals current/ back to committed v3 (v1 bytes) with ZERO extra versions!
          const rec2 = yield* recoverInterruptedScopeStorage(store, dirs, scopeA, {
            stagedTracker,
            fileLock,
          });
          assert.isTrue(rec2.repairedFileIds.includes(alphaFile.fileId));
          assert.strictEqual(readFileSync(alphaCurrentAbs, "utf8"), "Alpha output v1");
          assert.strictEqual(
            (yield* store.listLibraryFileVersions(scopeA, alphaFile.fileId)).length,
            3,
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "prunes beyond 20 versions retaining v1 (pinned) plus newest 19 (v7..v25) and removes pruned snapshots from disk",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          const chat = yield* studio.createChat({ title: "Pruning 25 Versions" });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const workDir = (yield* dirs.ensureChatWorkDir(scopeA, chat.data.chatId)).workDir;
          const workFile = path.join(workDir, "spec.md");

          let fileId = "";
          for (let n = 1; n <= 25; n += 1) {
            writeFileSync(workFile, `# Spec version ${n}`);
            const cap = yield* captureChatWorkFiles(store, dirs, scopeA, chat.data.chatId, {
              strictVerify: true,
            });
            assert.strictEqual(cap.captured.length, 1);
            if (n === 1) {
              fileId = cap.captured[0]!.file.fileId;
            }
          }

          const versions = yield* store.listLibraryFileVersions(scopeA, fileId);
          assert.strictEqual(versions.length, 20);
          const numbers = versions.map((v) => v.versionNumber);
          assert.strictEqual(numbers[0], 25);
          assert.strictEqual(numbers.at(-1), 1);
          assert.isTrue(versions.at(-1)?.pinned);
          for (let pruned = 2; pruned <= 6; pruned += 1) {
            assert.isFalse(numbers.includes(pruned));
          }
          for (let kept = 7; kept <= 25; kept += 1) {
            assert.isTrue(numbers.includes(kept));
          }

          // Snapshot files on disk match exactly the 20 retained versions: v1 + v7..v25 (v2..v6 deleted).
          const versionsDir = dirs.libraryFilePaths(scopeA, fileId).versionsDir;
          const onDisk = readdirSync(versionsDir).toSorted();
          const expectedOnDisk = versions.map((v) => path.basename(v.snapshotPath)).toSorted();
          assert.deepStrictEqual(onDisk, expectedOnDisk);
          assert.strictEqual(onDisk.length, 20);
          for (let pruned = 2; pruned <= 6; pruned += 1) {
            assert.isFalse(onDisk.some((name) => name.startsWith(`v${pruned}-`)));
          }

          // Restoring v1 after 25 versions records v26 and prunes v7 so total remains 20!
          const restoredV1 = yield* studio.restoreLibraryFileVersion({
            fileId,
            versionNumber: 1,
            expectedScope: scopeA,
          });
          assert.isTrue(restoredV1.ok);
          if (!restoredV1.ok) return;
          assert.strictEqual(restoredV1.data.version.versionNumber, 26);
          const afterRestore = yield* store.listLibraryFileVersions(scopeA, fileId);
          assert.strictEqual(afterRestore.length, 20);
          assert.isFalse(afterRestore.some((v) => v.versionNumber === 7));
          assert.isTrue(afterRestore.some((v) => v.versionNumber === 1));
          assert.isTrue(afterRestore.some((v) => v.versionNumber === 26));
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "enforces strict (accountId, workspaceId) scope isolation and Schema validation on version history IPC handlers",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const handlers = yield* makeStudioIpcHandlers;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          const chatA = yield* handlers[StudioIpcChannel.createStudioChat]({
            title: "Scope A Versions",
            expectedScope: scopeA,
          });
          assert.isTrue(chatA.ok);
          if (!chatA.ok) return;

          const workDirA = (yield* dirs.ensureChatWorkDir(scopeA, chatA.data.chatId)).workDir;
          const docA = path.join(workDirA, "plan.md");
          writeFileSync(docA, "Plan v1");
          const c1 = yield* captureChatWorkFiles(store, dirs, scopeA, chatA.data.chatId, {
            strictVerify: true,
          });
          const fileIdA = c1.captured[0]!.file.fileId;
          writeFileSync(docA, "Plan v2");
          yield* captureChatWorkFiles(store, dirs, scopeA, chatA.data.chatId, {
            strictVerify: true,
          });

          // Scope A lists and restores cleanly via IPC.
          const listA = yield* handlers[StudioIpcChannel.listStudioLibraryFileVersions]({
            fileId: fileIdA,
            expectedScope: scopeA,
          });
          assert.isTrue(listA.ok);
          if (listA.ok) {
            assert.strictEqual(listA.data.length, 2);
          }

          // Invalid inputs rejected by Schema validation.
          const badVer = yield* handlers[StudioIpcChannel.restoreStudioLibraryFileVersion]({
            fileId: fileIdA,
            versionNumber: 0,
            expectedScope: scopeA,
          });
          assert.isFalse(badVer.ok);
          if (!badVer.ok) {
            assert.strictEqual(badVer.error, "invalid_request");
          }

          const badFileId = yield* handlers[StudioIpcChannel.listStudioLibraryFileVersions]({
            fileId: "../escape",
            expectedScope: scopeA,
          });
          assert.isFalse(badFileId.ok);
          if (!badFileId.ok) {
            assert.strictEqual(badFileId.error, "invalid_request");
          }

          // Switch to Workspace B (same account) -> cannot list or restore Scope A's file!
          yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
          const listB = yield* handlers[StudioIpcChannel.listStudioLibraryFileVersions]({
            fileId: fileIdA,
            expectedScope: scopeB,
          });
          assert.isFalse(listB.ok);
          if (!listB.ok) {
            assert.strictEqual(listB.error, "not_found");
          }

          const restoreB = yield* handlers[StudioIpcChannel.restoreStudioLibraryFileVersion]({
            fileId: fileIdA,
            versionNumber: 1,
            expectedScope: scopeB,
          });
          assert.isFalse(restoreB.ok);
          if (!restoreB.ok) {
            assert.strictEqual(restoreB.error, "not_found");
          }

          // Stale expectedScope from Scope A is rejected with scope_mismatch.
          const staleScope = yield* handlers[StudioIpcChannel.restoreStudioLibraryFileVersion]({
            fileId: fileIdA,
            versionNumber: 1,
            expectedScope: scopeA,
          });
          assert.isFalse(staleScope.ok);
          if (!staleScope.ok) {
            assert.strictEqual(staleScope.error, "scope_mismatch");
          }

          // Switch to Account B -> also strictly isolated!
          yield* harness.selectWorkspace(
            scopeOtherAccount.accountId,
            scopeOtherAccount.workspaceId,
          );
          const listOther = yield* handlers[StudioIpcChannel.listStudioLibraryFileVersions]({
            fileId: fileIdA,
            expectedScope: scopeOtherAccount,
          });
          assert.isFalse(listOther.ok);
          if (!listOther.ok) {
            assert.strictEqual(listOther.error, "not_found");
          }

          // Direct helper verification: scopeA still has exact 2 untouched versions.
          const directA = yield* listLibraryFileVersions({ store }, scopeA, fileIdA);
          assert.isTrue(directA.ok);
          if (directA.ok) {
            assert.strictEqual(directA.data.length, 2);
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it("records and clears rename ambiguity patches cleanly in applyScopePatches", () => {
    const now = "2026-12-16T12:00:00.000Z";
    const file = {
      fileId: "file-1",
      sourceChatId: "chat-1",
      projectId: null,
      sourceChatTitle: "Deck",
      origin: "generated" as const,
      relativePath: "deck.md",
      storagePath: "library/file-1/current/deck.md",
      originalPath: "library/file-1/original/deck.md",
      displayName: "deck.md",
      mimeType: "text/markdown",
      sizeBytes: 120,
      latestVersionId: "ver-2",
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    const ambigRes = applyScopePatches(
      {
        chats: [],
        activeRuns: [],
        pendingApprovals: [],
        capabilities: [],
        runnerPhase: "ready",
        notice: null,
        libraryFiles: [file],
        renameAmbiguitiesByFileId: {},
      },
      [
        {
          kind: "library_file_rename_ambiguous",
          fileId: "file-1",
          expectedName: "deck.md",
          candidateNames: ["deck-copy.md"],
          message:
            'Found "deck-copy.md" instead of "deck.md". Your previous saved version is safe.',
        },
      ],
    );
    assert.isDefined(ambigRes.next.renameAmbiguitiesByFileId?.["file-1"]);

    const clearedRes = applyScopePatches(ambigRes.next, [
      { kind: "library_file_upserted", file: { ...file, latestVersionId: "ver-3" } },
    ]);
    assert.isUndefined(clearedRes.next.renameAmbiguitiesByFileId?.["file-1"]);
  });
});
