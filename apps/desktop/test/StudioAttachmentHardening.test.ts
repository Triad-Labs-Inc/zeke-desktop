import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Result } from "effect";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import {
  StudioDirectories,
  StudioDirectoriesConfig,
  StudioFileShell,
} from "../src/main/studio/StudioDirectories.ts";
import { captureChatWorkFiles } from "../src/main/studio/studioFileCapture.ts";
import { stageWorkingCopyForChat } from "../src/main/studio/studioFileImport.ts";
import {
  makeLibraryFileLock,
  promoteFileVersionToLibrary,
} from "../src/main/studio/studioLibraryPromotion.ts";
import { recoverInterruptedScopeStorage } from "../src/main/studio/studioScopeRecovery.ts";
import { createStudioPreloadApi, type StudioPreloadIpc } from "../src/preload/studioBridge.ts";
import { applyScopePatches } from "../src/renderer/lib/studioPatches.ts";
import { sha256FileNoFollowAsync } from "../src/studio/fsHelpers.ts";
import { StudioIpcChannel, type StudioPatch } from "../src/studioIpc.ts";
import { makeBaseTarget, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

describe("Studio PR 10 security, concurrency, crash-repair & durability hardening", () => {
  it.effect(
    "does not eagerly stage into workDir on pick/import, binds derived title + emits library_file_upserted on first send, and rejects library/ attachments without fileId",
    () =>
      Effect.gen(function* () {
        const externalDir = makeTempDir("zeke-studio-hardening-ext-");
        const srcA = path.join(externalDir, "brief.md");
        writeFileSync(srcA, "# Launch Brief\nInitial content.");

        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          const chatAns = yield* studio.createChat({ title: "New conversation" });
          assert.isTrue(chatAns.ok);
          if (!chatAns.ok) return;
          const chatId = chatAns.data.chatId;

          // Import without chatId ("New conversation" composer state) -> does NOT stage into workDir.
          const imported = yield* studio.importAttachments({
            chatId: null,
            filePaths: [srcA],
            expectedScope: scopeA,
          });
          assert.isTrue(imported.ok);
          if (!imported.ok) return;
          const ref = imported.data[0]!;
          assert.isDefined(ref.fileId);
          if (!ref.fileId) return;

          const chatPaths = dirs.chatPaths(scopeA, chatId);
          assert.isFalse(existsSync(path.join(chatPaths.workDir, "brief.md")));

          // Omitting fileId for a library/ path MUST be rejected (prevents attaching deleted/historical files).
          const fileRow = yield* store.getLibraryFile(scopeA, ref.fileId);
          assert.isDefined(fileRow);
          if (!fileRow) return;
          const badRun = yield* studio.startRun({
            chatId,
            clientRequestId: "req-missing-fileid",
            prompt: "Read library without fileId",
            target: makeBaseTarget(),
            attachments: [
              {
                name: "spoofed.md",
                relativePath: fileRow.storagePath,
                mimeType: "text/markdown",
                sizeBytes: 1,
              },
            ],
            expectedScope: scopeA,
          });
          assert.isFalse(badRun.ok);
          if (!badRun.ok) {
            assert.strictEqual(badRun.error, "invalid_request");
          }

          // Sending with the valid ref stages into workDir, sets derived sourceChatTitle, and emits library_file_upserted!
          const changedBefore = harness.changed.length;
          const okRun = yield* studio.startRun({
            chatId,
            clientRequestId: "req-valid-new-chat",
            prompt: "Summarize launch brief for Q4",
            target: makeBaseTarget(),
            attachments: [ref],
            expectedScope: scopeA,
          });
          assert.isTrue(okRun.ok);
          assert.isTrue(existsSync(path.join(chatPaths.workDir, "brief.md")));

          const updatedFile = yield* store.getLibraryFile(scopeA, ref.fileId);
          assert.strictEqual(updatedFile?.sourceChatId, chatId);
          assert.strictEqual(updatedFile?.sourceChatTitle, "Summarize launch brief for Q4");

          const newPatches = harness.changed.slice(changedBefore).flatMap((event) => event.patches);
          assert.isTrue(
            newPatches.some(
              (p) =>
                p.kind === "library_file_upserted" &&
                p.file.fileId === ref.fileId &&
                p.file.sourceChatId === chatId &&
                p.file.sourceChatTitle === "Summarize launch brief for Q4",
            ),
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "serializes concurrent captures across two chats editing the same fileId with consistent disk and SQLite SHA-256",
    () =>
      Effect.gen(function* () {
        const externalDir = makeTempDir("zeke-studio-concurrent-ext-");
        const sharedSrc = path.join(externalDir, "shared-spec.md");
        writeFileSync(sharedSrc, "Version 1 baseline");

        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          const imported = yield* studio.importAttachments({
            chatId: null,
            filePaths: [sharedSrc],
            expectedScope: scopeA,
          });
          assert.isTrue(imported.ok);
          if (!imported.ok) return;
          const fileId = imported.data[0]!.fileId!;

          const c1 = yield* studio.startNewChatWithFile({ fileId, expectedScope: scopeA });
          const c2 = yield* studio.startNewChatWithFile({ fileId, expectedScope: scopeA });
          assert.isTrue(c1.ok && c2.ok);
          if (!c1.ok || !c2.ok) return;

          // Neither workDir receives the file until staged at startRun time (Greptile r4946046320).
          const w1 = dirs.chatPaths(scopeA, c1.data.chat.chatId).workDir;
          const w2 = dirs.chatPaths(scopeA, c2.data.chat.chatId).workDir;
          assert.isFalse(existsSync(w1));
          assert.isFalse(existsSync(w2));

          // Stage working copies into both chats (as startRun does) without starting background runs.
          const backing1 = yield* dirs.validateAttachmentRelativePath(
            scopeA,
            c1.data.attachment.relativePath,
          );
          yield* stageWorkingCopyForChat({
            directories: dirs,
            scope: scopeA,
            chatId: c1.data.chat.chatId,
            fileId,
            sourceAbsPath: backing1,
            preferredName: c1.data.attachment.name,
          });
          yield* stageWorkingCopyForChat({
            directories: dirs,
            scope: scopeA,
            chatId: c2.data.chat.chatId,
            fileId,
            sourceAbsPath: backing1,
            preferredName: c2.data.attachment.name,
          });

          writeFileSync(path.join(w1, "shared-spec.md"), "Version edited by chat 1");
          writeFileSync(path.join(w2, "shared-spec.md"), "Version edited by chat 2");

          const sharedFileLock = makeLibraryFileLock();
          const [res1, res2] = yield* Effect.all(
            [
              captureChatWorkFiles(store, dirs, scopeA, c1.data.chat.chatId, {
                strictVerify: true,
                fileLock: sharedFileLock,
              }),
              captureChatWorkFiles(store, dirs, scopeA, c2.data.chat.chatId, {
                strictVerify: true,
                fileLock: sharedFileLock,
              }),
            ],
            { concurrency: "unbounded" },
          );
          assert.strictEqual(res1.captured.length, 1);
          assert.strictEqual(res2.captured.length, 1);

          // One uncompressed copy (v3); every serialized save is a checkpoint.
          const versions = yield* store.listLibraryFileVersions(scopeA, fileId);
          assert.deepStrictEqual(
            versions.map((v) => v.versionNumber),
            [3],
          );
          assert.deepStrictEqual(
            (yield* store.listLibraryCheckpoints(scopeA, fileId, 10)).map((c) => c.seq),
            [3, 2, 1],
          );

          // Disk current/ bytes MUST match latest version v3's SHA-256 in SQLite!
          const fileRow = yield* store.getLibraryFile(scopeA, fileId);
          assert.isDefined(fileRow);
          if (!fileRow) return;
          const currentAbs = yield* dirs.validateAttachmentRelativePath(
            scopeA,
            fileRow.storagePath,
          );
          const currentHash = yield* Effect.promise(() => sha256FileNoFollowAsync(currentAbs));
          assert.strictEqual(currentHash.sha256, versions[0]!.sha256);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "preserves staged provenance across restart (collision-renamed attachments) and keeps archiveChat library ownership intact",
    () =>
      Effect.gen(function* () {
        const externalDir = makeTempDir("zeke-studio-manifest-ext-");
        const src1 = path.join(externalDir, "notes.md");
        const externalDir2 = makeTempDir("zeke-studio-manifest-ext2-");
        const src2 = path.join(externalDir2, "notes.md");
        writeFileSync(src1, "First notes file");
        writeFileSync(src2, "Second colliding notes file");

        const sharedStorageRoot = makeTempDir("zeke-studio-manifest-db-");
        const sharedStudioRoot = makeTempDir("zeke-studio-manifest-root-");

        const harness1 = makeStudioHarness({
          storageRoot: sharedStorageRoot,
          studioRoot: sharedStudioRoot,
        });
        let fileId1 = "";
        let fileId2 = "";
        let seededChatId = "";
        let collisionChatId = "";

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const imp = yield* studio.importAttachments({
            chatId: null,
            filePaths: [src1, src2],
            expectedScope: scopeA,
          });
          assert.isTrue(imp.ok);
          if (!imp.ok) return;
          fileId1 = imp.data[0]!.fileId!;
          fileId2 = imp.data[1]!.fileId!;

          // 1. Start new chat with fileId1 without sending a message before restart.
          const seeded = yield* studio.startNewChatWithFile({
            fileId: fileId1,
            expectedScope: scopeA,
          });
          assert.isTrue(seeded.ok);
          if (!seeded.ok) return;
          seededChatId = seeded.data.chat.chatId;

          // 2. Stage BOTH colliding `notes.md` files into one chat (`notes.md` + `notes-2.md`).
          const c = yield* studio.createChat({ title: "Collision Chat" });
          assert.isTrue(c.ok);
          if (!c.ok) return;
          collisionChatId = c.data.chatId;
          const run = yield* studio.startRun({
            chatId: collisionChatId,
            clientRequestId: "req-collide-stage",
            prompt: "Compare both notes",
            target: makeBaseTarget(),
            attachments: imp.data,
            expectedScope: scopeA,
          });
          assert.isTrue(run.ok);
        }).pipe(Effect.provide(harness1.layer));

        // Restart fresh Studio service (empty in-memory stagedTracker).
        const harness2 = makeStudioHarness({
          storageRoot: sharedStorageRoot,
          studioRoot: sharedStudioRoot,
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          // Startup recovery MUST NOT duplicate either untouched staged file!
          const snap = yield* studio.getSnapshot;
          assert.isTrue(snap.enabled);
          assert.strictEqual((yield* store.listLibraryFiles(scopeA)).length, 2);

          // Deleting seededChatId before any message also produces ZERO duplicates.
          const delSeeded = yield* studio.deleteChat(seededChatId, scopeA);
          assert.isTrue(delSeeded.ok);
          assert.strictEqual((yield* store.listLibraryFiles(scopeA)).length, 2);

          // Editing collision-renamed `notes-2.md` promotes v2 onto `fileId2` (NOT a new generated file!).
          const workDir = dirs.chatPaths(scopeA, collisionChatId).workDir;
          assert.isTrue(readdirSync(workDir).includes("notes-2.md"));
          writeFileSync(path.join(workDir, "notes-2.md"), "Updated second colliding notes");
          const rec = yield* recoverInterruptedScopeStorage(store, dirs, scopeA);
          assert.strictEqual(rec.recoveredOutputFileIds.length, 1);
          assert.strictEqual(rec.recoveredOutputFileIds[0], fileId2);
          assert.strictEqual((yield* store.listLibraryFiles(scopeA)).length, 2);
          assert.deepStrictEqual(
            (yield* store.listLibraryFileVersions(scopeA, fileId2)).map((v) => v.versionNumber),
            [2],
          );

          // Archiving collisionChatId MUST emit detachLibraryFiles: false so renderer preserves sourceChatId!
          const beforeArchive = harness2.changed.length;
          const archived = yield* studio.archiveChat(collisionChatId, scopeA);
          assert.isTrue(archived.ok);
          const archivePatches: ReadonlyArray<StudioPatch> = harness2.changed
            .slice(beforeArchive)
            .flatMap((e) => e.patches);
          const deletePatch = archivePatches.find((p) => p.kind === "chat_deleted");
          assert.isDefined(deletePatch);
          if (deletePatch?.kind === "chat_deleted") {
            assert.strictEqual(deletePatch.detachLibraryFiles, false);
          }

          const allFiles = yield* store.listLibraryFiles(scopeA);
          const patched = applyScopePatches(
            {
              chats: [],
              activeRuns: [],
              pendingApprovals: [],
              capabilities: [],
              runnerPhase: "idle",
              notice: null,
              libraryFiles: allFiles,
            },
            archivePatches,
          );
          assert.strictEqual(patched.next.libraryFiles, allFiles);
        }).pipe(Effect.provide(harness2.layer));
      }),
  );

  it.effect(
    "repairs stale current/ from committed snapshot on crash recovery, tracks onCommitted before publish, handles >500 generated files, and drains uncaptured outputs on Studio.deleteChat",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          // 1. Crash-after-SQLite-commit-before-current-rename repair (Greptile r4946046272 + r4946046289).
          const chat1 = yield* studio.createChat({ title: "Repair Test" });
          assert.isTrue(chat1.ok);
          if (!chat1.ok) return;
          const workDir1 = (yield* dirs.ensureChatWorkDir(scopeA, chat1.data.chatId)).workDir;
          const workFile1 = path.join(workDir1, "status.md");
          writeFileSync(workFile1, "Version 1 stale text");
          const cap1 = yield* captureChatWorkFiles(store, dirs, scopeA, chat1.data.chatId, {
            strictVerify: true,
          });
          assert.strictEqual(cap1.captured.length, 1);
          const fileId = cap1.captured[0]!.file.fileId;

          let committedCallbackFired = false;
          writeFileSync(workFile1, "Version 2 fresh committed text");
          const v2Hash = yield* Effect.promise(() => sha256FileNoFollowAsync(workFile1));
          yield* promoteFileVersionToLibrary({
            store,
            directories: dirs,
            scope: scopeA,
            fileId,
            sourceAbsPath: workFile1,
            expectedSha256: v2Hash.sha256,
            expectedSizeBytes: v2Hash.sizeBytes,
            displayName: "status.md",
            relativePath: "status.md",
            origin: "generated",
            mimeType: "text/markdown",
            sourceChatId: chat1.data.chatId,
            onCommitted: () => {
              committedCallbackFired = true;
            },
          });
          assert.isTrue(committedCallbackFired);

          // Simulate crash between DB commit and current/ rename: overwrite current/ back to v1 stale bytes!
          const fileRow = yield* store.getLibraryFile(scopeA, fileId);
          assert.isDefined(fileRow);
          if (!fileRow) return;
          const currentAbs = yield* dirs.validateAttachmentRelativePath(
            scopeA,
            fileRow.storagePath,
          );
          writeFileSync(currentAbs, "Version 1 stale text");

          // Capture shortcut MUST verify current/ bytes and restore v2 without creating a duplicate v3!
          const capRepair = yield* captureChatWorkFiles(store, dirs, scopeA, chat1.data.chatId, {
            strictVerify: true,
          });
          assert.strictEqual(capRepair.captured.length, 1);
          assert.strictEqual(readFileSync(currentAbs, "utf8"), "Version 2 fresh committed text");
          assert.strictEqual((yield* store.listLibraryFileVersions(scopeA, fileId)).length, 2);

          // Startup recovery ALSO repairs stale current/ (matching historical v1) even if workDir no longer has the file!
          writeFileSync(currentAbs, "Version 1 stale text");
          const rec = yield* recoverInterruptedScopeStorage(store, dirs, scopeA);
          assert.isTrue(rec.repairedFileIds.includes(fileId));
          assert.strictEqual(readFileSync(currentAbs, "utf8"), "Version 2 fresh committed text");

          // 2. Direct indexed lookup handles chats with >500 generated files cleanly (Greptile r4946046305).
          const bigChat = yield* studio.createChat({ title: "Large Chat 505" });
          assert.isTrue(bigChat.ok);
          if (!bigChat.ok) return;
          // Seed 501 committed rows so listLibraryFiles(limit: 500) saturates and excludes item-0000.txt.
          for (let i = 0; i < 501; i += 1) {
            const name = `item-${String(i).padStart(4, "0")}.txt`;
            const fid = `big-file-${String(i).padStart(4, "0")}`;
            yield* store.commitLibraryFileWithVersion(scopeA, {
              file: {
                fileId: fid,
                sourceChatId: bigChat.data.chatId,
                origin: "generated",
                relativePath: name,
                storagePath: `library/${fid}/current/${name}`,
                originalPath: `library/${fid}/original/${name}`,
                displayName: name,
                mimeType: "text/plain",
                sizeBytes: 10,
              },
              version: {
                versionNumber: 1,
                runId: null,
                snapshotPath: `library/${fid}/versions/v1.txt`,
                sha256: `seed-sha-${i}`,
                sizeBytes: 10,
                pinned: true,
              },
            });
          }
          const bigWorkDir = (yield* dirs.ensureChatWorkDir(scopeA, bigChat.data.chatId)).workDir;
          // Update item-0000.txt (outside the 500-row list cap) AND add 4 brand-new files -> deleteChat
          // MUST resolve item-0000.txt via getLibraryFileByChatPath with ZERO UNIQUE constraint errors!
          writeFileSync(path.join(bigWorkDir, "item-0000.txt"), "updated-item-0000-v2");
          for (let i = 501; i < 505; i += 1) {
            writeFileSync(
              path.join(bigWorkDir, `item-${String(i).padStart(4, "0")}.txt`),
              `payload-${i}`,
            );
          }
          const delBig = yield* studio.deleteChat(bigChat.data.chatId, scopeA);
          assert.isTrue(delBig.ok);
          assert.isFalse(existsSync(bigWorkDir));
          const allAfterBig = yield* store.listLibraryFiles(scopeA, { limit: 1_000 });
          assert.strictEqual(allAfterBig.length, 506);
          const item0Versions = yield* store.listLibraryFileVersions(scopeA, "big-file-0000");
          assert.deepStrictEqual(
            item0Versions.map((v) => v.versionNumber),
            [2],
          );

          // 3. Studio.deleteChat directly drains uncaptured outputs and preserves FTS5 search!
          const chat3 = yield* studio.createChat({ title: "Direct Delete Drain" });
          assert.isTrue(chat3.ok);
          if (!chat3.ok) return;
          const workDir3 = (yield* dirs.ensureChatWorkDir(scopeA, chat3.data.chatId)).workDir;
          writeFileSync(path.join(workDir3, "final-deliverable.md"), "Must survive deleteChat!");
          const del3 = yield* studio.deleteChat(chat3.data.chatId, scopeA);
          assert.isTrue(del3.ok);
          assert.isFalse(existsSync(workDir3));
          const hits = yield* store.searchLibraryFiles(scopeA, "survive deleteChat");
          assert.strictEqual(hits.length, 1);
          assert.strictEqual(hits[0]?.displayName, "final-deliverable.md");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "blocks deniedSourceRoots (app storageRoot) and preload bridge only resolves File objects via pathOfFile",
    () =>
      Effect.gen(function* () {
        const storageRoot = makeTempDir("zeke-studio-denied-root-");
        const studioRoot = makeTempDir("zeke-studio-denied-studio-");
        const cacheDb = path.join(storageRoot, "cache.sqlite");
        writeFileSync(cacheDb, "sensitive other-account cache");

        const dirsLayer = StudioDirectories.layer.pipe(
          Layer.provide([
            Layer.succeed(
              StudioDirectoriesConfig,
              StudioDirectoriesConfig.of({
                studioRoot,
                buildServerKey: "dev:test",
                storeDir: path.join(storageRoot, "studio"),
                deniedSourceRoots: [storageRoot],
              }),
            ),
            Layer.succeed(
              StudioFileShell,
              StudioFileShell.of({
                trashItem: () => Effect.void,
                showItemInFolder: () => Effect.void,
                openPath: () => Effect.succeed(""),
                pickFiles: Effect.succeed([]),
                pickFolder: Effect.succeed(null),
                pickSavePath: () => Effect.succeed(null),
                downloadsFolder: Effect.succeed(undefined),
                openInTerminal: () => Effect.void,
                openInEditor: () => Effect.succeed("file_manager" as const),
              }),
            ),
          ]),
        );

        const res = yield* Effect.gen(function* () {
          const dirs = yield* StudioDirectories;
          return yield* Effect.result(dirs.copyAttachmentToImports(scopeA, "imp-denied", cacheDb));
        }).pipe(Effect.provide(dirsLayer));
        assert.isTrue(Result.isFailure(res));
        if (Result.isFailure(res)) {
          assert.strictEqual(res.failure.code, "containment");
        }

        // Preload bridge rejects forged File objects (pathOfFile returns "") and forwards valid dropped paths.
        const invoked: Array<{ readonly channel: string; readonly payload: unknown }> = [];
        const fakeIpc: StudioPreloadIpc = {
          invoke: (channel: string, payload: unknown) => {
            invoked.push({ channel, payload });
            return Promise.resolve({ ok: true, data: [] });
          },
          on: () => undefined,
          off: () => undefined,
        };

        const forgedFile = new File(["secret"], "id_rsa");
        const realFile = new File(["hello"], "notes.txt");
        const preloadApi = createStudioPreloadApi(fakeIpc, (f) =>
          f === realFile ? "/tmp/user/notes.txt" : "",
        );

        const forgedAns = yield* Effect.promise(() =>
          preloadApi.importStudioAttachments({ chatId: null, files: [forgedFile] }),
        );
        assert.isFalse(forgedAns.ok);
        assert.strictEqual(invoked.length, 0);

        const validAns = yield* Effect.promise(() =>
          preloadApi.importStudioAttachments({
            chatId: "chat-1",
            files: [forgedFile, realFile],
            expectedScope: scopeA,
          }),
        );
        assert.isTrue(validAns.ok);
        assert.strictEqual(invoked.length, 1);
        assert.strictEqual(invoked[0]?.channel, StudioIpcChannel.importStudioAttachments);
        assert.deepStrictEqual(invoked[0]?.payload, {
          chatId: "chat-1",
          filePaths: ["/tmp/user/notes.txt"],
          expectedScope: scopeA,
        });
      }),
  );
});
