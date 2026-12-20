import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { makeStudioExternalWatchController } from "../src/main/studio/studioExternalWatch.ts";
import { captureChatWorkFiles } from "../src/main/studio/studioFileCapture.ts";
import {
  makeLibraryFileLock,
  promoteFileVersionToLibrary,
  readStagedManifest,
  recordStagedManifestEntries,
} from "../src/main/studio/studioLibraryPromotion.ts";
import { makeStudioProjection, scopeKeyOf } from "../src/main/studio/studioProjection.ts";
import { recoverInterruptedScopeStorage } from "../src/main/studio/studioScopeRecovery.ts";
import { readCheckpointBytes } from "../src/main/studio/studioLibraryCheckpoints.ts";
import { restoreLibraryCheckpoint } from "../src/main/studio/studioVersionHistory.ts";
import { sha256FileNoFollowAsync } from "../src/studio/fsHelpers.ts";
import type { StudioPatch } from "../src/studioIpc.ts";
import { waitForEffect } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA, scopeB } from "./studioServiceTestHelpers.ts";

describe("Studio PR 11 version history, external watch & recovery hardening", () => {
  it.live(
    "preserves unsaved external edits during startup recovery and skipIfLatestMatches without overwriting current/",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;
          const fileLock = makeLibraryFileLock();

          const chat = yield* studio.createChat({ title: "Unsaved External Edit Safety" });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const workDir = (yield* dirs.ensureChatWorkDir(scopeA, chat.data.chatId)).workDir;
          const workFile = path.join(workDir, "draft.md");
          writeFileSync(workFile, "Version 1 original");

          const cap1 = yield* captureChatWorkFiles(store, dirs, scopeA, chat.data.chatId, {
            strictVerify: true,
            fileLock,
          });
          assert.strictEqual(cap1.captured.length, 1);
          const fileId = cap1.captured[0]!.file.fileId;
          const currentAbs = yield* dirs.validateAttachmentRelativePath(
            scopeA,
            cap1.captured[0]!.file.storagePath,
          );

          // User edits current/ externally while Zeke is closed (bytes match NO committed version).
          writeFileSync(currentAbs, "Unsaved user edit while Zeke closed");
          const inodeBefore = lstatSync(currentAbs).ino;

          // 1. skipIfLatestMatches with old v1 bytes MUST NOT clobber the unsaved external edit!
          const v1Hash = yield* Effect.promise(() => sha256FileNoFollowAsync(workFile));
          const skipRes = yield* promoteFileVersionToLibrary({
            store,
            directories: dirs,
            scope: scopeA,
            fileId,
            sourceAbsPath: workFile,
            expectedSha256: v1Hash.sha256,
            expectedSizeBytes: v1Hash.sizeBytes,
            displayName: "draft.md",
            relativePath: "draft.md",
            origin: "generated",
            mimeType: "text/markdown",
            sourceChatId: chat.data.chatId,
            skipIfLatestMatches: true,
            fileLock,
          });
          assert.isTrue(skipRes.skipped);
          assert.strictEqual(
            readFileSync(currentAbs, "utf8"),
            "Unsaved user edit while Zeke closed",
          );

          // 2. Startup recovery preserves the unsaved external edit as v2 without overwriting current/ or swapping its inode!
          const rec = yield* recoverInterruptedScopeStorage(store, dirs, scopeA, { fileLock });
          assert.isTrue(rec.repairedFileIds.includes(fileId));
          assert.strictEqual(
            readFileSync(currentAbs, "utf8"),
            "Unsaved user edit while Zeke closed",
          );
          assert.strictEqual(lstatSync(currentAbs).ino, inodeBefore);

          // Only the latest copy stays uncompressed; v1 lives on as a checkpoint.
          const versions = yield* store.listLibraryFileVersions(scopeA, fileId);
          assert.strictEqual(versions.length, 1);
          assert.strictEqual(versions[0]?.versionNumber, 2);
          const checkpoints = yield* store.listLibraryCheckpoints(scopeA, fileId, 10);
          assert.deepStrictEqual(
            checkpoints.map((checkpoint) => checkpoint.seq),
            [2, 1],
          );
          const v2SnapAbs = yield* dirs.validateAttachmentRelativePath(
            scopeA,
            versions[0]!.snapshotPath,
          );
          assert.strictEqual(
            readFileSync(v2SnapAbs, "utf8"),
            "Unsaved user edit while Zeke closed",
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.live(
    "preserves current/ inode on external edit capture, clears ambiguity on unchanged rename-back, restores when current/ dir is deleted, and awaits closeScopeAndAwait cleanly",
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

          let scopeOpen = true;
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
            isScopeOpen: () => scopeOpen,
          });

          const watcher = makeStudioExternalWatchController({
            store,
            directories: dirs,
            fileLock,
            projection,
            isScopeOpen: () => scopeOpen,
            runPromise,
            settleDelayMs: 25,
          });

          const chat = yield* studio.createChat({ title: "Hardening Watch" });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const workDir = (yield* dirs.ensureChatWorkDir(scopeA, chat.data.chatId)).workDir;
          writeFileSync(path.join(workDir, "notes.md"), "Notes v1");

          const cap1 = yield* captureChatWorkFiles(store, dirs, scopeA, chat.data.chatId, {
            strictVerify: true,
            fileLock,
          });
          const fileId = cap1.captured[0]!.file.fileId;
          const currentAbs = yield* dirs.validateAttachmentRelativePath(
            scopeA,
            cap1.captured[0]!.file.storagePath,
          );
          const libPaths = dirs.libraryFilePaths(scopeA, fileId);

          // 1. In-place external edit capture keeps the exact same inode (publishCurrent: false).
          writeFileSync(currentAbs, "Notes v2 external");
          const inodeBeforeCapture = lstatSync(currentAbs).ino;
          const extCap = yield* watcher.captureExternalEditNow(scopeA, fileId);
          assert.strictEqual(extCap.status, "captured");
          assert.strictEqual(lstatSync(currentAbs).ino, inodeBeforeCapture);

          // 2. Rename away -> ambiguity emitted; rename back with UNCHANGED bytes -> ambiguity cleared AND library_file_upserted emitted!
          const renamedPath = path.join(libPaths.currentDir, "notes-renamed.md");
          writeFileSync(renamedPath, "Notes v2 external");
          rmSync(currentAbs, { force: true });
          const ambigRes = yield* watcher.captureExternalEditNow(scopeA, fileId);
          assert.strictEqual(ambigRes.status, "rename_ambiguous");
          assert.isDefined(watcher.getRenameAmbiguity(scopeA, fileId));

          emittedPatches.length = 0;
          writeFileSync(currentAbs, "Notes v2 external");
          rmSync(renamedPath, { force: true });
          const renameBack = yield* watcher.captureExternalEditNow(scopeA, fileId);
          assert.strictEqual(renameBack.status, "unchanged");
          assert.isUndefined(watcher.getRenameAmbiguity(scopeA, fileId));
          assert.isTrue(
            emittedPatches.some(
              (p) => p.kind === "library_file_upserted" && p.file.fileId === fileId,
            ),
          );

          // 3. Delete entire current/ directory -> restoring v1's checkpoint recreates current/ cleanly!
          rmSync(libPaths.currentDir, { recursive: true, force: true });
          const firstPoint = (yield* store.listLibraryCheckpoints(scopeA, fileId, 10)).at(-1)!;
          const restored = yield* restoreLibraryCheckpoint(
            { store, directories: dirs, fileLock, projection },
            scopeA,
            fileId,
            firstPoint.checkpointId,
          );
          assert.isTrue(restored.ok);
          assert.strictEqual(readFileSync(currentAbs, "utf8"), "Notes v1");

          // 4. Stale work/ copy matching v1 does NOT regress current/ (v3) or create a duplicate version!
          writeFileSync(currentAbs, "Notes v4 external");
          const extCap4 = yield* watcher.captureExternalEditNow(scopeA, fileId);
          assert.strictEqual(extCap4.status, "captured");
          const staleCap = yield* captureChatWorkFiles(store, dirs, scopeA, chat.data.chatId, {
            strictVerify: true,
            fileLock,
          });
          assert.strictEqual(staleCap.captured.length, 0);
          assert.strictEqual(readFileSync(currentAbs, "utf8"), "Notes v4 external");

          // 5. Closing scope marks scope closed, awaits in-flight captures, and blocks post-close capture.
          scopeOpen = false;
          yield* watcher.closeScopeAndAwait(scopeKeyOf(scopeA));
          const afterClose = yield* watcher.captureExternalEditNow(scopeA, fileId);
          assert.strictEqual(afterClose.status, "missing_file");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.live(
    "starts external watchers from Studio.openLibraryFile, bounds staged-manifest byte size <= 256 KiB, and preserves concurrent external saves during restore",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;
          const fileLock = makeLibraryFileLock();

          const chat = yield* studio.createChat({ title: "Greptile Hardening" });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const chatPaths = yield* dirs.ensureChatWorkDir(scopeA, chat.data.chatId);
          writeFileSync(path.join(chatPaths.workDir, "report.md"), "Report v1");

          const cap1 = yield* captureChatWorkFiles(store, dirs, scopeA, chat.data.chatId, {
            strictVerify: true,
            fileLock,
          });
          assert.strictEqual(cap1.captured.length, 1);
          const fileId = cap1.captured[0]!.file.fileId;
          const currentAbs = yield* dirs.validateAttachmentRelativePath(
            scopeA,
            cap1.captured[0]!.file.storagePath,
          );

          // 1. Studio.openLibraryFile starts the production external watcher so live edits auto-capture.
          const openWrongScope = yield* studio.openLibraryFile({
            fileId,
            expectedScope: scopeB,
          });
          assert.isFalse(openWrongScope.ok);
          if (!openWrongScope.ok) {
            assert.strictEqual(openWrongScope.error, "scope_mismatch");
          }
          const opened = yield* studio.openLibraryFile({
            fileId,
            expectedScope: scopeA,
          });
          assert.isTrue(opened.ok);
          if (opened.ok) {
            assert.isTrue(opened.data.watched);
          }
          // Allow macOS FSEvents stream registration to settle, then edit externally.
          yield* Effect.sleep("25 millis");
          writeFileSync(currentAbs, "Report v2 via opened external app");
          yield* waitForEffect(
            () =>
              Effect.gen(function* () {
                const vers = yield* store.listLibraryFileVersions(scopeA, fileId);
                return (vers[0]?.versionNumber ?? 0) >= 2;
              }),
            8_000,
          );

          // 2. Large staged-manifest batch with long relative paths stays <= 256 KiB and readable after restart.
          const longPrefix = "nested/".repeat(45);
          const largeEntries = Array.from({ length: 1_024 }, (_, idx) => ({
            fileId: `file-${idx}`,
            stagedWorkRelPath: `${longPrefix}document-${String(idx).padStart(4, "0")}.md`,
            stagedSha256: `${"a".repeat(56)}${String(idx).padStart(8, "0")}`,
          }));
          yield* recordStagedManifestEntries(chatPaths.chatDir, largeEntries);
          const manifestPath = path.join(chatPaths.chatDir, "staged-manifest.json");
          assert.isAtMost(lstatSync(manifestPath).size, 256 * 1024);
          const readBack = yield* readStagedManifest(chatPaths.chatDir);
          assert.isAbove(readBack.length, 100);
          assert.strictEqual(
            readBack[readBack.length - 1]?.stagedWorkRelPath,
            largeEntries[1_023]?.stagedWorkRelPath,
          );

          // 3. Concurrent external save during restore (before commit AND before publish) is preserved, never lost!
          // Use a dedicated unwatched file so Studio's live production watcher from Step 1 never races this harness.
          writeFileSync(path.join(chatPaths.workDir, "restore-race.md"), "Race v1");
          const capRace = yield* captureChatWorkFiles(store, dirs, scopeA, chat.data.chatId, {
            strictVerify: true,
            fileLock,
          });
          const raceEntry = capRace.captured.find((e) => e.file.displayName === "restore-race.md");
          assert.isDefined(raceEntry);
          if (!raceEntry) return;
          const raceFileId = raceEntry.file.fileId;
          const raceCurrentAbs = yield* dirs.validateAttachmentRelativePath(
            scopeA,
            raceEntry.file.storagePath,
          );
          writeFileSync(raceCurrentAbs, "Race v2 initial");

          const racePoints = yield* store.listLibraryCheckpoints(scopeA, raceFileId, 10);
          const raceV1Point = racePoints.at(-1)!;
          const checkpointTexts = (targetFileId: string) =>
            Effect.gen(function* () {
              const points = yield* store.listLibraryCheckpoints(scopeA, targetFileId, 50);
              const texts: Array<string> = [];
              for (const point of points) {
                const read = yield* readCheckpointBytes(
                  store,
                  scopeA,
                  targetFileId,
                  point.checkpointId,
                );
                if (read.ok) {
                  texts.push(read.bytes.toString("utf8"));
                }
              }
              return texts;
            });

          let injectedBeforeCommit = false;
          let injectedBeforePublish = false;
          const restored = yield* restoreLibraryCheckpoint(
            { store, directories: dirs, fileLock },
            scopeA,
            raceFileId,
            raceV1Point.checkpointId,
            {
              beforeCommit: () =>
                Effect.sync(() => {
                  if (!injectedBeforeCommit) {
                    injectedBeforeCommit = true;
                    writeFileSync(raceCurrentAbs, "Concurrent external edit during staging");
                  }
                }),
              beforePublishCurrent: () =>
                Effect.sync(() => {
                  if (injectedBeforeCommit && !injectedBeforePublish) {
                    injectedBeforePublish = true;
                    writeFileSync(raceCurrentAbs, "Concurrent external edit right before rename");
                  }
                }),
            },
          );
          assert.isTrue(restored.ok);
          assert.strictEqual(readFileSync(raceCurrentAbs, "utf8"), "Race v1");

          // Every concurrent save survives as a checkpoint; only one uncompressed copy remains.
          const preservedTexts = yield* checkpointTexts(raceFileId);
          assert.isTrue(preservedTexts.includes("Race v2 initial"));
          assert.isTrue(preservedTexts.includes("Concurrent external edit during staging"));
          assert.isTrue(preservedTexts.includes("Concurrent external edit right before rename"));
          assert.strictEqual((yield* store.listLibraryFileVersions(scopeA, raceFileId)).length, 1);

          // 4. Exhausted concurrent-save retries keep the live bytes and checkpoint them.
          writeFileSync(raceCurrentAbs, "Race pre-exhausted edit");
          let writeCounter = 0;
          const exhausted = yield* restoreLibraryCheckpoint(
            { store, directories: dirs, fileLock },
            scopeA,
            raceFileId,
            raceV1Point.checkpointId,
            {
              beforePublishCurrent: () =>
                Effect.sync(() => {
                  writeCounter += 1;
                  writeFileSync(raceCurrentAbs, `Continuous external writer #${writeCounter}`);
                }),
            },
          );
          assert.isFalse(exhausted.ok);
          assert.isAbove(writeCounter, 0);
          if (!exhausted.ok) {
            assert.strictEqual(exhausted.error, "invalid_state");
          }
          assert.strictEqual(
            readFileSync(raceCurrentAbs, "utf8"),
            `Continuous external writer #${writeCounter}`,
          );
          const exhaustedTexts = yield* checkpointTexts(raceFileId);
          assert.strictEqual(exhaustedTexts[0], `Continuous external writer #${writeCounter}`);
          assert.isTrue(exhaustedTexts.includes("Race pre-exhausted edit"));
          assert.strictEqual((yield* store.listLibraryFileVersions(scopeA, raceFileId)).length, 1);
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
