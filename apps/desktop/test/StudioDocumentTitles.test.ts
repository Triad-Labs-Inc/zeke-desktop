import { assert, describe, it } from "@effect/vitest";
import { studioDisplayTitle } from "@zeke/shared/studioDisplayNames";
import { Effect } from "effect";
import { afterEach } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { buildStudioChatPage } from "../src/main/studio/studioProjection.ts";
import { cleanupTempDirs } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA, scopeB } from "./studioServiceTestHelpers.ts";
import {
  createTempRootTracker,
  defaultTarget,
  startTestRun,
  withStudioStore,
} from "./studioStoreTestHelpers.ts";

afterEach(cleanupTempDirs);

const makeTempRoot = createTempRootTracker();

describe("Studio document titles and the files of a run", () => {
  it.effect(
    "a new title becomes the file's library name and search name, while its path, disk name and old name still find it",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;

          const created = yield* studio.createDocument({
            kind: "slides",
            title: "Q1 review",
            relativePath: "decks/q1-review.slides.json",
          });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const fileId = created.data.file.fileId;
          assert.strictEqual(created.data.file.displayName, "q1-review.slides.json");
          const storagePath = created.data.file.storagePath;
          assert.isTrue(storagePath.endsWith("/current/q1-review.slides.json"));

          const renamed = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionNumber: 1,
            ops: [{ op: "set_title", title: "Board  review\nFY27" }],
          });
          assert.isTrue(renamed.ok);
          if (!renamed.ok) return;
          assert.strictEqual(renamed.data.file.displayName, "Board review FY27.slides.json");
          // The file keeps its path and its name on disk.
          assert.strictEqual(renamed.data.file.relativePath, "decks/q1-review.slides.json");
          assert.strictEqual(renamed.data.file.storagePath, storagePath);

          const stored = yield* store.getLibraryFile(scopeA, fileId);
          assert.strictEqual(stored?.displayName, "Board review FY27.slides.json");

          // The window hears of the new name at once.
          const upserts = harness.changed.flatMap((event) =>
            event.patches.flatMap((patch) =>
              patch.kind === "library_file_upserted" && patch.file.fileId === fileId
                ? [patch.file.displayName]
                : [],
            ),
          );
          assert.strictEqual(upserts.at(-1), "Board review FY27.slides.json");

          // Search finds it by its new name.
          const hits = yield* store.searchLibraryFiles(scopeA, "FY27");
          assert.deepStrictEqual(
            hits.map((hit) => [hit.fileId, hit.displayName]),
            [[fileId, "Board review FY27.slides.json"]],
          );

          // A later save without a new title keeps the name and the disk name.
          const again = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionNumber: 2,
            ops: [{ op: "set_title", title: "Board review FY27" }],
          });
          assert.isTrue(again.ok);
          if (!again.ok) return;
          assert.strictEqual(again.data.file.displayName, "Board review FY27.slides.json");
          assert.strictEqual(again.data.file.storagePath, storagePath);

          // An agent's earlier name, the path, and the new name all still find it.
          for (const ref of [
            "q1-review.slides.json",
            "decks/q1-review.slides.json",
            "Board review FY27.slides.json",
          ]) {
            const read = yield* studio.readDocument({ fileId: ref });
            assert.isTrue(read.ok, ref);
            if (read.ok) {
              assert.strictEqual(read.data.file.fileId, fileId);
              assert.strictEqual(read.data.document.title, "Board review FY27");
            }
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("a chat page lists the live files each of its runs made, newest first", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        const chat = yield* store.createChat(scopeA, { title: "Board prep" });
        const started = yield* store.startRun(scopeA, {
          chatId: chat.chatId,
          clientRequestId: "req-files-1",
          prompt: "Build the deck",
          target: defaultTarget,
        });
        const runId = started.run.runId;
        const addVersion = (name: string, createdAt: string) =>
          Effect.gen(function* () {
            const file = yield* store.upsertLibraryFile(scopeA, {
              sourceChatId: chat.chatId,
              origin: "generated",
              relativePath: name,
              storagePath: `library/${name}/current/${name}`,
              originalPath: null,
              displayName: name,
              mimeType: "application/json",
              sizeBytes: 10,
            });
            yield* store.recordLibraryFileVersion(scopeA, {
              fileId: file.fileId,
              versionNumber: 1,
              runId,
              snapshotPath: `library/${name}/versions/v1`,
              sha256: `sha-${name}`,
              sizeBytes: 10,
              createdAt,
            });
            return file;
          });
        const deck = yield* addVersion("q3-board-deck.slides.json", "2026-04-01T10:00:00.000Z");
        const sheet = yield* addVersion("model.sheets.json", "2026-04-01T10:05:00.000Z");
        const gone = yield* addVersion("draft.doc.json", "2026-04-01T10:06:00.000Z");
        yield* store.deleteLibraryFile(scopeA, gone.fileId);

        const page = yield* buildStudioChatPage(store, scopeA, chat.chatId, 1);
        assert.deepStrictEqual(
          page?.filesByRun?.[runId]?.map((file) => file.fileId),
          [sheet.fileId, deck.fileId],
        );
      }),
    ),
  );

  it.effect(
    "sanitizes path separators and bidi overrides in set_title without changing storagePath",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const created = yield* studio.createDocument({
            kind: "slides",
            title: "Initial",
            relativePath: "decks/initial.slides.json",
          });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const fileId = created.data.file.fileId;
          const initialStoragePath = created.data.file.storagePath;

          const patched = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionNumber: 1,
            ops: [{ op: "set_title", title: "Q3/Q4\\Board \u202eReview" }],
          });
          assert.isTrue(patched.ok);
          if (!patched.ok) return;
          assert.strictEqual(patched.data.file.storagePath, initialStoragePath);
          assert.strictEqual(patched.data.file.displayName, "Q3 Q4 Board Review.slides.json");
          assert.strictEqual(studioDisplayTitle(patched.data.file), "Q3 Q4 Board Review");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "deleteLibraryFile validates scope, removes the file from listing/search/filesByRun, and emits patches",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;

          const createdChat = yield* studio.createChat({ title: "Board work" });
          assert.isTrue(createdChat.ok);
          if (!createdChat.ok) return;
          const chatId = createdChat.data.chatId;

          const created = yield* studio.createDocument({
            kind: "doc",
            title: "Launch brief",
            relativePath: "launch-brief.doc.json",
          });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const fileId = created.data.file.fileId;

          // Reject mismatched expectedScope cleanly.
          const mismatch = yield* studio.deleteLibraryFile({
            fileId,
            expectedScope: scopeB,
          });
          assert.isFalse(mismatch.ok);
          if (!mismatch.ok) {
            assert.strictEqual(mismatch.error, "scope_mismatch");
          }

          // Attach a run version so filesByRun references the file, then delete via Studio service.
          const run = yield* startTestRun(store, scopeA, chatId, "req-del-file", "Update brief");
          yield* store.recordLibraryFileVersion(scopeA, {
            fileId,
            versionNumber: 2,
            runId: run.run.runId,
            snapshotPath: "library/launch-brief/versions/v2",
            sha256: "sha-del-2",
            sizeBytes: 12,
            createdAt: "2026-04-01T10:10:00.000Z",
          });

          const beforeEvents = harness.changed.length;
          const deleted = yield* studio.deleteLibraryFile({
            fileId,
            expectedScope: scopeA,
          });
          assert.isTrue(deleted.ok);
          if (!deleted.ok) return;
          assert.isNotNull(deleted.data.deletedAt);

          // Removed from active listing, FTS5 search, and chat page filesByRun.
          const listed = yield* store.listLibraryFiles(scopeA);
          assert.isFalse(listed.some((entry) => entry.fileId === fileId));
          const hits = yield* store.searchLibraryFiles(scopeA, "Launch");
          assert.isFalse(hits.some((hit) => hit.fileId === fileId));
          const page = yield* buildStudioChatPage(store, scopeA, chatId, 1);
          assert.deepStrictEqual(page?.filesByRun?.[run.run.runId] ?? [], []);

          // Scope patch carries the soft-deleted file so open renderer caches prune it.
          const newEvents = harness.changed.slice(beforeEvents);
          assert.isTrue(
            newEvents.some(
              (ev) =>
                ev.stream === "scope" &&
                ev.patches.some(
                  (p) =>
                    p.kind === "library_file_upserted" &&
                    p.file.fileId === fileId &&
                    p.file.deletedAt !== null,
                ),
            ),
          );

          // A subsequent patchDocument against the deleted file fails with not_found and
          // never resurrects the file in library_files.
          const afterDelete = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionNumber: 1,
            ops: [{ op: "set_title", title: "Should not resurrect" }],
          });
          assert.isFalse(afterDelete.ok);
          if (!afterDelete.ok) {
            assert.strictEqual(afterDelete.error, "not_found");
          }
          const stillDeleted = yield* store.getLibraryFile(scopeA, fileId, {
            includeDeleted: true,
          });
          assert.isNotNull(stillDeleted?.deletedAt);
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
