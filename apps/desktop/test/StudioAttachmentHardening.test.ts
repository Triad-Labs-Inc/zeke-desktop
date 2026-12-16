import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Result } from "effect";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import {
  StudioDirectories,
  StudioDirectoriesConfig,
  StudioFileShell,
} from "../src/main/studio/StudioDirectories.ts";
import { captureChatWorkFiles } from "../src/main/studio/studioFileCapture.ts";
import { makeLibraryFileLock } from "../src/main/studio/studioLibraryPromotion.ts";
import {
  migrateLegacyChatDirectories,
  recoverInterruptedScopeStorage,
} from "../src/main/studio/studioLegacyMigration.ts";
import { createStudioPreloadApi, type StudioPreloadIpc } from "../src/preload/studioBridge.ts";
import { applyScopePatches } from "../src/renderer/lib/studioPatches.ts";
import { sha256FileNoFollowAsync } from "../src/studio/fsHelpers.ts";
import { StudioIpcChannel, type StudioPatch } from "../src/studioIpc.ts";
import { makeBaseTarget, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

describe("Studio PR 10 security, concurrency, migration & durability hardening", () => {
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

          const w1 = dirs.chatPaths(scopeA, c1.data.chat.chatId).workDir;
          const w2 = dirs.chatPaths(scopeA, c2.data.chat.chatId).workDir;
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

          const versions = yield* store.listLibraryFileVersions(scopeA, fileId);
          assert.strictEqual(versions.length, 3);
          assert.deepStrictEqual(
            versions.map((v) => v.versionNumber),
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
    "preserves staged provenance across restart (startNewChatWithFile + basename collisions) and keeps archiveChat library ownership intact",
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

          // 1. Start new chat with fileId1 (never send a message before restart).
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
          assert.strictEqual((yield* store.listLibraryFileVersions(scopeA, fileId2)).length, 2);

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
          // Referential identity preserved when archiveChat does not detach files!
          assert.strictEqual(patched.next.libraryFiles, allFiles);
        }).pipe(Effect.provide(harness2.layer));
      }),
  );

  it.effect(
    "legacy migration handles artifacts+work same-path v1->v2 without corruption, refuses cleanup on unrecognized entries, and Studio.deleteChat drains uncaptured outputs",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          // 1. Legacy chat with BOTH artifacts/report.md and edited work/report.md -> v1 + v2 on ONE fileId!
          const chat1 = yield* studio.createChat({ title: "Dual Legacy" });
          assert.isTrue(chat1.ok);
          if (!chat1.ok) return;
          const legacyDir1 = path.join(dirs.scopeDir(scopeA), chat1.data.chatId);
          mkdirSync(path.join(legacyDir1, "artifacts"), { recursive: true });
          mkdirSync(path.join(legacyDir1, "work"), { recursive: true });
          writeFileSync(path.join(legacyDir1, "artifacts", "report.md"), "Artifact v1");
          writeFileSync(path.join(legacyDir1, "work", "report.md"), "Edited work v2");

          // 2. Legacy chat with an unrecognized file -> cleanup MUST be refused so user data is preserved!
          const chat2 = yield* studio.createChat({ title: "Unknown Entry Legacy" });
          assert.isTrue(chat2.ok);
          if (!chat2.ok) return;
          const legacyDir2 = path.join(dirs.scopeDir(scopeA), chat2.data.chatId);
          mkdirSync(path.join(legacyDir2, "artifacts"), { recursive: true });
          writeFileSync(path.join(legacyDir2, "artifacts", "ok.txt"), "Migrated ok");
          writeFileSync(path.join(legacyDir2, "custom-notes.txt"), "Do not delete me!");

          const mig = yield* migrateLegacyChatDirectories(store, dirs, scopeA);
          assert.isTrue(mig.cleanedLegacyDirs.includes(legacyDir1));
          assert.isFalse(existsSync(legacyDir1));
          assert.isTrue(mig.skippedOrFailedDirs.includes(legacyDir2));
          assert.isTrue(existsSync(path.join(legacyDir2, "custom-notes.txt")));

          const chat1Files = yield* store.listLibraryFiles(scopeA, {
            sourceChatId: chat1.data.chatId,
          });
          assert.strictEqual(chat1Files.length, 1);
          const vers = yield* store.listLibraryFileVersions(scopeA, chat1Files[0]!.fileId);
          assert.strictEqual(vers.length, 2);
          const currentAbs = yield* dirs.validateAttachmentRelativePath(
            scopeA,
            chat1Files[0]!.storagePath,
          );
          assert.strictEqual(readFileSync(currentAbs, "utf8"), "Edited work v2");

          // 3. Studio.deleteChat directly drains uncaptured outputs before trashing workDir!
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
                pickSavePath: () => Effect.succeed(null),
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
