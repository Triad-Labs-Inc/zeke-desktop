import { assert, describe, it } from "@effect/vitest";
import { studioSnippetCloseSentinel, studioSnippetOpenSentinel } from "@zeke/shared";
import { Effect } from "effect";
import {
  StudioInvalidInputError,
  type StudioStoreService,
} from "../src/main/studio/store/StudioStore.ts";
import {
  createTempRootTracker,
  defaultTarget,
  scopeA,
  scopeB,
  withStudioStore,
} from "./studioStoreTestHelpers.ts";

const makeTempRoot = createTempRootTracker();

/** A library file named `relativePath`, indexed with the word "roadmap". */
const addIndexedFile = (studio: StudioStoreService, relativePath: string) =>
  Effect.gen(function* () {
    const file = yield* studio.upsertLibraryFile(scopeA, {
      sourceChatId: null,
      origin: "generated",
      relativePath,
      storagePath: `library/${relativePath}/current/${relativePath}`,
      originalPath: null,
      displayName: relativePath,
      mimeType: "application/json",
      sizeBytes: 10,
    });
    yield* studio.indexLibraryFileContent(scopeA, {
      fileId: file.fileId,
      content: "Quarterly roadmap figures",
    });
    return file;
  });

/** The ids a "roadmap" search finds under one category filter, sorted. */
const searchIdsFor = (
  studio: StudioStoreService,
  filter: "presentation" | "spreadsheet" | "markdown" | "code" | "other" | "whiteboard",
) =>
  studio
    .searchLibraryFiles(scopeA, "roadmap", { filter })
    .pipe(Effect.map((hits) => hits.map((hit) => hit.fileId).toSorted()));

describe("StudioStore library & search", () => {
  it.effect(
    "indexes and searches scoped library files across isolated scopes without cross-scope leaks",
    () =>
      withStudioStore(makeTempRoot(), (studio) =>
        Effect.gen(function* () {
          const chatA = yield* studio.createChat(scopeA, { title: "Alpha" });
          const file = yield* studio.upsertLibraryFile(scopeA, {
            sourceChatId: chatA.chatId,
            origin: "generated",
            relativePath: "work/q4-report.md",
            storagePath: "library/f1/current/q4-report.md",
            originalPath: "library/f1/original/q4-report.md",
            displayName: "q4-report.md",
            mimeType: "text/markdown",
            sizeBytes: 120,
          });
          assert.strictEqual(file.sourceChatTitle, "Alpha");
          yield* studio.recordLibraryFileVersion(scopeA, {
            fileId: file.fileId,
            versionNumber: 1,
            snapshotPath: "library/f1/versions/v1.md",
            sha256: "abc123",
            sizeBytes: 120,
            pinned: true,
          });
          yield* studio.indexLibraryFileContent(scopeA, {
            fileId: file.fileId,
            content: "Quarterly revenue forecast and retention cohort summary.",
          });

          const hits = yield* studio.searchLibraryFiles(scopeA, "forecast");
          assert.strictEqual(hits.length, 1);
          assert.strictEqual(hits[0]?.fileId, file.fileId);
          assert.strictEqual(hits[0]?.sourceChatId, chatA.chatId);
          assert.strictEqual(hits[0]?.displayName, "q4-report.md");
          assert.strictEqual(hits[0]?.relativePath, "work/q4-report.md");
          assert.isTrue(
            hits[0]?.snippet.includes(
              `${studioSnippetOpenSentinel}forecast${studioSnippetCloseSentinel}`,
            ),
          );
          assert.deepStrictEqual(yield* studio.searchLibraryFiles(scopeB, "forecast"), []);
        }),
      ),
  );

  it.effect(
    "preserves library files, originals, versions, and FTS5 search when deleting a source chat, while explicit file deletion removes only the file",
    () =>
      withStudioStore(makeTempRoot(), (studio) =>
        Effect.gen(function* () {
          const chat = yield* studio.createChat(scopeA, { title: "Board Deck Prep" });
          const run1 = yield* studio.startRun(scopeA, {
            chatId: chat.chatId,
            clientRequestId: "req-del-1",
            prompt: "Build deck",
            target: defaultTarget,
          });
          yield* studio.transitionRun(scopeA, { runId: run1.run.runId, to: "running" });
          yield* studio.appendRunEvent(scopeA, {
            runId: run1.run.runId,
            kind: "activity",
            payload: { label: "Drafting slides" },
          });
          yield* studio.createApproval(scopeA, {
            runId: run1.run.runId,
            kind: "file_write",
            title: "Write deck",
            plainSummary: "Create board-deck.pptx",
          });
          yield* studio.upsertProviderSession(scopeA, {
            chatId: chat.chatId,
            provider: "claude-code",
            providerInstanceId: "claude-code:default",
            status: "idle",
          });
          const run2 = yield* studio.startRun(scopeA, {
            chatId: chat.chatId,
            clientRequestId: "req-del-2",
            prompt: "Retry deck",
            target: defaultTarget,
            recoveryOfRunId: run1.run.runId,
          });

          const file = yield* studio.upsertLibraryFile(scopeA, {
            sourceChatId: chat.chatId,
            origin: "attachment",
            relativePath: "inputs/board-deck.pptx",
            storagePath: "library/deck-1/current/board-deck.pptx",
            originalPath: "library/deck-1/original/board-deck.pptx",
            displayName: "board-deck.pptx",
            mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            sizeBytes: 4096,
          });
          const v1 = yield* studio.recordLibraryFileVersion(scopeA, {
            fileId: file.fileId,
            versionNumber: 1,
            runId: run1.run.runId,
            snapshotPath: "library/deck-1/versions/v1.pptx",
            sha256: "sha-v1",
            sizeBytes: 4096,
            pinned: true,
          });
          const v2 = yield* studio.recordLibraryFileVersion(scopeA, {
            fileId: file.fileId,
            versionNumber: 2,
            runId: run2.run.runId,
            snapshotPath: "library/deck-1/versions/v2.pptx",
            sha256: "sha-v2",
            sizeBytes: 8192,
          });
          yield* studio.indexLibraryFileContent(scopeA, {
            fileId: file.fileId,
            content: "Board quarterly guidance and net dollar retention forecast.",
          });

          yield* studio.deleteChat(scopeA, chat.chatId);

          assert.isUndefined(yield* studio.getChat(scopeA, chat.chatId));
          assert.deepStrictEqual(yield* studio.listMessages(scopeA, chat.chatId), []);
          assert.deepStrictEqual(yield* studio.listRuns(scopeA, chat.chatId), []);
          assert.deepStrictEqual(yield* studio.listApprovals(scopeA, { chatId: chat.chatId }), []);
          assert.deepStrictEqual(
            yield* studio.listProviderSessionsForChat(scopeA, chat.chatId),
            [],
          );

          const surviving = yield* studio.getLibraryFile(scopeA, file.fileId);
          assert.strictEqual(surviving?.fileId, file.fileId);
          assert.strictEqual(surviving?.sourceChatId, null);
          assert.strictEqual(surviving?.sourceChatTitle, "Board Deck Prep");
          assert.strictEqual(surviving?.storagePath, "library/deck-1/current/board-deck.pptx");
          assert.strictEqual(surviving?.originalPath, "library/deck-1/original/board-deck.pptx");
          assert.strictEqual(surviving?.latestVersionId, v2.versionId);

          const versions = yield* studio.listLibraryFileVersions(scopeA, file.fileId);
          assert.deepStrictEqual(
            versions.map((v) => ({ id: v.versionId, num: v.versionNumber, runId: v.runId })),
            [
              { id: v2.versionId, num: 2, runId: null },
              { id: v1.versionId, num: 1, runId: null },
            ],
          );

          // Private FTS5 search STILL finds the detached file across the scope and via `sourceChatId: null`.
          const searchAll = yield* studio.searchLibraryFiles(scopeA, "retention");
          assert.strictEqual(searchAll.length, 1);
          assert.strictEqual(searchAll[0]?.fileId, file.fileId);
          assert.strictEqual(searchAll[0]?.sourceChatId, null);
          assert.strictEqual(searchAll[0]?.sourceChatTitle, "Board Deck Prep");

          const searchDetached = yield* studio.searchLibraryFiles(scopeA, "retention", {
            sourceChatId: null,
          });
          assert.deepStrictEqual(
            searchDetached.map((m) => m.fileId),
            [file.fileId],
          );

          assert.strictEqual(
            (yield* studio.listLibraryFiles(scopeA, { sourceChatId: null })).length,
            1,
          );
          yield* studio.indexLibraryFileContent(scopeA, {
            fileId: file.fileId,
            content: "Updated executive summary after chat deletion.",
          });
          assert.strictEqual((yield* studio.searchLibraryFiles(scopeA, "executive")).length, 1);

          // Explicit file deletion removes only the file, never its source chat.
          const chat2 = yield* studio.createChat(scopeA, { title: "Keep This Chat" });
          const file2 = yield* studio.upsertLibraryFile(scopeA, {
            sourceChatId: chat2.chatId,
            origin: "generated",
            relativePath: "work/memo.md",
            storagePath: "library/memo-1/current/memo.md",
            displayName: "memo.md",
            mimeType: "text/markdown",
            sizeBytes: 300,
          });
          yield* studio.indexLibraryFileContent(scopeA, {
            fileId: file2.fileId,
            content: "Confidential executive memo contents.",
          });

          // `sourceChatId: null` excludes chat-linked files; string matches only that chat.
          assert.deepStrictEqual(
            (yield* studio.searchLibraryFiles(scopeA, "executive", { sourceChatId: null })).map(
              (m) => m.fileId,
            ),
            [file.fileId],
          );
          assert.deepStrictEqual(
            (yield* studio.searchLibraryFiles(scopeA, "executive", {
              sourceChatId: chat2.chatId,
            })).map((m) => m.fileId),
            [file2.fileId],
          );

          const deletedFile = yield* studio.deleteLibraryFile(scopeA, file2.fileId);
          assert.isNotNull(deletedFile.deletedAt);
          assert.isUndefined(yield* studio.getLibraryFile(scopeA, file2.fileId));
          assert.deepStrictEqual(yield* studio.searchLibraryFiles(scopeA, "Confidential"), []);
          assert.deepStrictEqual(
            (yield* studio.listLibraryFiles(scopeA)).map((f) => f.fileId),
            [file.fileId],
          );
          assert.strictEqual(
            (yield* studio.getChat(scopeA, chat2.chatId))?.title,
            "Keep This Chat",
          );
        }),
      ),
  );

  it.effect(
    "syncs FTS5 metadata on upsertLibraryFile rename and returns canonical displayName and relativePath",
    () =>
      withStudioStore(makeTempRoot(), (studio) =>
        Effect.gen(function* () {
          const file = yield* studio.upsertLibraryFile(scopeA, {
            origin: "imported",
            relativePath: "imports/old-budget.md",
            storagePath: "library/f-ren/current/old-budget.md",
            displayName: "old-budget.md",
            mimeType: "text/markdown",
            sizeBytes: 256,
          });
          yield* studio.indexLibraryFileContent(scopeA, {
            fileId: file.fileId,
            content: "Annual operating expenditure breakdown.",
          });

          // Rename displayName and relativePath via upsertLibraryFile without re-indexing content.
          yield* studio.upsertLibraryFile(scopeA, {
            fileId: file.fileId,
            origin: "imported",
            relativePath: "imports/fy26-forecast.md",
            storagePath: "library/f-ren/current/fy26-forecast.md",
            displayName: "fy26-forecast.md",
            mimeType: "text/markdown",
            sizeBytes: 256,
          });

          // Old name no longer matches; new name and preserved body content both match with canonical fields.
          assert.deepStrictEqual(yield* studio.searchLibraryFiles(scopeA, "old-budget"), []);
          const byNewName = yield* studio.searchLibraryFiles(scopeA, "fy26-forecast");
          assert.strictEqual(byNewName.length, 1);
          assert.strictEqual(byNewName[0]?.displayName, "fy26-forecast.md");
          assert.strictEqual(byNewName[0]?.relativePath, "imports/fy26-forecast.md");

          const byBody = yield* studio.searchLibraryFiles(scopeA, "expenditure");
          assert.strictEqual(byBody.length, 1);
          assert.strictEqual(byBody[0]?.displayName, "fy26-forecast.md");
          assert.strictEqual(byBody[0]?.relativePath, "imports/fy26-forecast.md");
          assert.isTrue(
            byBody[0]?.snippet.includes(
              `${studioSnippetOpenSentinel}expenditure${studioSnippetCloseSentinel}`,
            ),
          );
        }),
      ),
  );

  it.effect(
    "sanitizes FTS5 queries, honors expectedVersionId guard, keeps latest version monotonic, and protects the latest version on delete",
    () =>
      withStudioStore(makeTempRoot(), (studio) =>
        Effect.gen(function* () {
          const chat = yield* studio.createChat(scopeA, { title: "Docs" });
          const file = yield* studio.upsertLibraryFile(scopeA, {
            sourceChatId: chat.chatId,
            origin: "generated",
            relativePath: "work/q4-report.md",
            storagePath: "library/q4/current/q4-report.md",
            displayName: "q4-report.md",
            mimeType: "text/markdown",
            sizeBytes: 64,
            at: "2026-01-01T00:00:00Z",
          });
          const v1 = yield* studio.recordLibraryFileVersion(scopeA, {
            fileId: file.fileId,
            versionNumber: 1,
            snapshotPath: "library/q4/versions/v1.md",
            sha256: "sha1",
            sizeBytes: 64,
            createdAt: "2026-01-01T00:01:00Z",
          });
          yield* studio.indexLibraryFileContent(scopeA, {
            fileId: file.fileId,
            content: `Revenue ${studioSnippetOpenSentinel}forecast${studioSnippetCloseSentinel} for\0q4-report.md`,
            expectedVersionId: v1.versionId,
          });

          const hits = yield* studio.searchLibraryFiles(scopeA, "q4-report.md");
          assert.strictEqual(hits.length, 1);
          assert.strictEqual(
            (yield* studio.searchLibraryFiles(scopeA, "forecast", { filter: "markdown" })).length,
            1,
          );
          assert.deepStrictEqual(
            yield* studio.searchLibraryFiles(scopeA, "forecast", { filter: "pdf" }),
            [],
          );
          assert.deepStrictEqual(
            yield* studio.searchLibraryFiles(scopeA, '"unclosed (quote:foo*'),
            [],
          );
          assert.deepStrictEqual(yield* studio.searchLibraryFiles(scopeA, "*** ---"), []);
          assert.deepStrictEqual(
            yield* studio.searchLibraryFiles(scopeA, "forecast", { limit: -5 }),
            [],
          );

          // Recording newer versions invalidates stale FTS and rejects stale expectedVersionId writes.
          const v4Latest = yield* studio.recordLibraryFileVersion(scopeA, {
            fileId: file.fileId,
            versionNumber: 4,
            snapshotPath: "library/q4/versions/v4.md",
            sha256: "sha4",
            sizeBytes: 256,
            createdAt: "2026-01-01T00:04:00Z",
          });
          // Out-of-order older version inserts must not regress latestVersionId or sizeBytes.
          const v2 = yield* studio.recordLibraryFileVersion(scopeA, {
            fileId: file.fileId,
            versionNumber: 2,
            snapshotPath: "library/q4/versions/v2.md",
            sha256: "sha2",
            sizeBytes: 128,
            createdAt: "2026-01-01T00:02:00Z",
          });
          const v3Pinned = yield* studio.recordLibraryFileVersion(scopeA, {
            fileId: file.fileId,
            versionNumber: 3,
            snapshotPath: "library/q4/versions/v3.md",
            sha256: "sha3",
            sizeBytes: 192,
            pinned: true,
            createdAt: "2026-01-01T00:03:00Z",
          });
          assert.deepStrictEqual(yield* studio.searchLibraryFiles(scopeA, "forecast"), []);
          yield* studio.indexLibraryFileContent(scopeA, {
            fileId: file.fileId,
            content: "Stale forecast from v1",
            expectedVersionId: v1.versionId,
          });
          assert.deepStrictEqual(yield* studio.searchLibraryFiles(scopeA, "Stale"), []);

          const [listed] = yield* studio.listLibraryFiles(scopeA, { sourceChatId: chat.chatId });
          assert.strictEqual(listed?.latestVersionId, v4Latest.versionId);
          assert.strictEqual(listed?.sizeBytes, 256);

          // deleteLibraryFileVersions deletes every version except the latest: earlier
          // states live on as compressed checkpoints, not uncompressed copies.
          const removed = yield* studio.deleteLibraryFileVersions(scopeA, file.fileId, [
            v1.versionId,
            v2.versionId,
            v3Pinned.versionId,
            v4Latest.versionId,
          ]);
          assert.sameMembers(
            removed.map((v) => v.versionId),
            [v1.versionId, v2.versionId, v3Pinned.versionId],
          );
          assert.deepStrictEqual(
            (yield* studio.listLibraryFileVersions(scopeA, file.fileId)).map((v) => v.versionId),
            [v4Latest.versionId],
          );

          // Write-boundary validation on library files & versions returns StudioInvalidInputError.
          const badPath = yield* studio
            .upsertLibraryFile(scopeA, {
              origin: "generated",
              relativePath: "",
              storagePath: "library/q4/current/a.md",
              displayName: "a.md",
              mimeType: "text/markdown",
              sizeBytes: 10,
            })
            .pipe(Effect.flip);
          assert.instanceOf(badPath, StudioInvalidInputError);
          assert.strictEqual(badPath.field, "relativePath");

          const badSize = yield* studio
            .upsertLibraryFile(scopeA, {
              origin: "generated",
              relativePath: "work/a.md",
              storagePath: "library/q4/current/a.md",
              displayName: "a.md",
              mimeType: "text/markdown",
              sizeBytes: -5,
            })
            .pipe(Effect.flip);
          assert.instanceOf(badSize, StudioInvalidInputError);
          assert.strictEqual(badSize.field, "sizeBytes");

          const badVer = yield* studio
            .recordLibraryFileVersion(scopeA, {
              fileId: file.fileId,
              versionNumber: 0,
              snapshotPath: "library/q4/versions/v0.md",
              sha256: "abc",
              sizeBytes: 10,
            })
            .pipe(Effect.flip);
          assert.instanceOf(badVer, StudioInvalidInputError);
          assert.strictEqual(badVer.field, "versionNumber");
        }),
      ),
  );

  it.effect("lists and searches an archived project's files under No project", () =>
    withStudioStore(makeTempRoot(), (studio) =>
      Effect.gen(function* () {
        const archived = yield* studio.createProject(scopeA, { name: "Old launch" });
        const active = yield* studio.createProject(scopeA, { name: "Board" });
        const addFile = (name: string, projectId: string | null) =>
          Effect.gen(function* () {
            const file = yield* studio.upsertLibraryFile(scopeA, {
              projectId,
              origin: "generated",
              relativePath: name,
              storagePath: `library/${name}/current/${name}`,
              originalPath: null,
              displayName: name,
              mimeType: "text/markdown",
              sizeBytes: 10,
            });
            yield* studio.indexLibraryFileContent(scopeA, {
              fileId: file.fileId,
              content: `Launch checklist for ${name}`,
            });
            return file;
          });
        const loose = yield* addFile("loose.md", null);
        const fromArchived = yield* addFile("archived.md", archived.projectId);
        const fromActive = yield* addFile("active.md", active.projectId);
        yield* studio.archiveProject(scopeA, archived.projectId);

        const noProject = yield* studio.listLibraryFiles(scopeA, { projectId: null });
        assert.sameMembers(
          noProject.map((file) => file.fileId),
          [loose.fileId, fromArchived.fileId],
        );
        const inActive = yield* studio.listLibraryFiles(scopeA, { projectId: active.projectId });
        assert.deepStrictEqual(
          inActive.map((file) => file.fileId),
          [fromActive.fileId],
        );
        const hits = yield* studio.searchLibraryFiles(scopeA, "checklist", { projectId: null });
        assert.sameMembers(
          hits.map((hit) => hit.fileId),
          [loose.fileId, fromArchived.fileId],
        );
      }),
    ),
  );

  it.effect("preserves an explicit move to No project when the file is updated later", () =>
    withStudioStore(makeTempRoot(), (studio) =>
      Effect.gen(function* () {
        const project = yield* studio.createProject(scopeA, { name: "Board" });
        const chat = yield* studio.createChat(scopeA, {
          title: "Draft deck",
          projectId: project.projectId,
        });
        const created = yield* studio.upsertLibraryFile(scopeA, {
          sourceChatId: chat.chatId,
          origin: "generated",
          relativePath: "brief.md",
          storagePath: "library/brief/current/brief.md",
          originalPath: null,
          displayName: "brief.md",
          mimeType: "text/markdown",
          sizeBytes: 20,
        });
        assert.strictEqual(created.projectId, project.projectId);

        const moved = yield* studio.moveLibraryFileToProject(scopeA, created.fileId, null);
        assert.strictEqual(moved.projectId, null);

        // A later update from the same project-owned chat without an explicit projectId
        // must keep the user's explicit `null` ("No project") assignment.
        const updated = yield* studio.upsertLibraryFile(scopeA, {
          fileId: created.fileId,
          sourceChatId: chat.chatId,
          origin: "generated",
          relativePath: "brief.md",
          storagePath: "library/brief/current/brief.md",
          originalPath: null,
          displayName: "brief.md",
          mimeType: "text/markdown",
          sizeBytes: 42,
        });
        assert.strictEqual(updated.projectId, null);
      }),
    ),
  );
  it.effect(
    "files Studio's own documents under slides, sheets, docs and whiteboards in search filters, never code, while plain JSON stays code",
    () =>
      withStudioStore(makeTempRoot(), (studio) =>
        Effect.gen(function* () {
          const deck = yield* addIndexedFile(studio, "q3-board-deck.slides.json");
          const sheet = yield* addIndexedFile(studio, "variance-model.sheets.json");
          const doc = yield* addIndexedFile(studio, "launch-brief.doc.json");
          const board = yield* addIndexedFile(studio, "week-one.board.json");
          const config = yield* addIndexedFile(studio, "config.json");

          assert.deepStrictEqual(yield* searchIdsFor(studio, "presentation"), [deck.fileId]);
          assert.deepStrictEqual(yield* searchIdsFor(studio, "spreadsheet"), [sheet.fileId]);
          assert.deepStrictEqual(yield* searchIdsFor(studio, "markdown"), [doc.fileId]);
          assert.deepStrictEqual(yield* searchIdsFor(studio, "whiteboard"), [board.fileId]);
          assert.deepStrictEqual(yield* searchIdsFor(studio, "code"), [config.fileId]);
          assert.deepStrictEqual(yield* searchIdsFor(studio, "other"), []);
        }),
      ),
  );
});
