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
} from "../src/main/studio/studioLibraryPromotion.ts";
import { makeStudioProjection, scopeKeyOf } from "../src/main/studio/studioProjection.ts";
import { recoverInterruptedScopeStorage } from "../src/main/studio/studioScopeRecovery.ts";
import { restoreLibraryFileVersion } from "../src/main/studio/studioVersionHistory.ts";
import { sha256FileNoFollowAsync } from "../src/studio/fsHelpers.ts";
import type { StudioPatch } from "../src/studioIpc.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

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

          const versions = yield* store.listLibraryFileVersions(scopeA, fileId);
          assert.strictEqual(versions.length, 2);
          assert.strictEqual(versions[0]?.versionNumber, 2);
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

          // 3. Delete entire current/ directory -> restoreLibraryFileVersion recreates current/ and restores v1 cleanly!
          rmSync(libPaths.currentDir, { recursive: true, force: true });
          const restored = yield* restoreLibraryFileVersion(
            { store, directories: dirs, fileLock, projection },
            scopeA,
            fileId,
            1,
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
});
