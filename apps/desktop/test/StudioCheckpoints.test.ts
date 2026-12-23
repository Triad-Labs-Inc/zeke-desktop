import { assert, describe, it } from "@effect/vitest";
import type { StudioSheetsWorkbook } from "@zeke/shared";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { brotliCompressSync } from "node:zlib";
import { afterEach } from "vitest";
import {
  StudioStore,
  studioDbPath,
  studioSchemaVersion,
} from "../src/main/studio/store/StudioStore.ts";
import {
  studioExpectedSchemaAt,
  studioMigrations,
} from "../src/main/studio/store/studioMigrations.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { captureChatWorkFiles } from "../src/main/studio/studioFileCapture.ts";
import {
  checkpointByteLimitFor,
  compressCheckpointPayload,
  decompressCheckpointPayload,
  isCheckpointEligible,
  readCheckpointBytes,
  studioMaxCheckpointTextBytes,
} from "../src/main/studio/studioLibraryCheckpoints.ts";
import { makeLibraryFileLock } from "../src/main/studio/studioLibraryPromotion.ts";
import { restoreLibraryCheckpoint } from "../src/main/studio/studioVersionHistory.ts";
import type { StudioPatch } from "../src/studioIpc.ts";
import { checkpointTexts, makeTestDocumentOps } from "./studioCheckpointTestHelpers.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";
import { createTempRootTracker, withStudioStore } from "./studioStoreTestHelpers.ts";

afterEach(cleanupTempDirs);

const makeTempRoot = createTempRootTracker();
const legacyAt = "2026-01-01T00:00:00.000Z";
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

const workbook = (b2: string): StudioSheetsWorkbook => ({
  schemaVersion: 1,
  sheets: [
    {
      sheetId: "sheet-1",
      name: "Summary",
      index: 0,
      cells: {
        A1: { input: "Item" },
        B1: { input: "Value" },
        A2: { input: "Alpha" },
        B2: { input: b2 },
      },
    },
  ],
  charts: [],
});

describe("Studio silent checkpoints: schema v6", () => {
  it("checks an earlier database against its own layout, without later tables", () => {
    assert.notProperty(studioExpectedSchemaAt(5), "library_file_checkpoints");
    assert.notProperty(studioExpectedSchemaAt(5), "coding_turn_snapshots");
    assert.property(studioExpectedSchemaAt(6), "library_file_checkpoints");
    assert.property(studioExpectedSchemaAt(6), "coding_turn_snapshots");
    assert.notProperty(studioExpectedSchemaAt(6), "board_run_changes");
    assert.property(studioExpectedSchemaAt(7), "board_run_changes");
    assert.notInclude(studioExpectedSchemaAt(7)["messages"] ?? [], "board_json");
    assert.include(studioExpectedSchemaAt(8)["messages"] ?? [], "board_json");
  });

  it.effect("upgrades a v5 database, keeping its files and adding empty history", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      const dbPath = studioDbPath(root, scopeA);
      mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
      const legacy = new DatabaseSync(dbPath);
      for (let index = 0; index < 5; index += 1) {
        studioMigrations[index]!(legacy, dbPath);
      }
      legacy.exec("PRAGMA user_version = 5;");
      legacy.exec(
        `INSERT INTO library_files (file_id, source_chat_id, source_chat_title, origin, relative_path, storage_path, original_path, display_name, mime_type, size_bytes, latest_version_id, created_at, updated_at, deleted_at, project_id)
         VALUES ('legacy-file', NULL, NULL, 'generated', 'notes.md', 'library/legacy-file/current/notes.md', NULL, 'notes.md', 'text/markdown', 4, NULL, '${legacyAt}', '${legacyAt}', NULL, NULL)`,
      );
      legacy.close();

      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          yield* studio.openScope(scopeA);
          assert.strictEqual(
            (yield* studio.getLibraryFile(scopeA, "legacy-file"))?.displayName,
            "notes.md",
          );
          assert.deepStrictEqual(
            yield* studio.listLibraryCheckpoints(scopeA, "legacy-file", 10),
            [],
          );
        }),
      );
      const inspect = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.strictEqual(
          inspect.prepare("PRAGMA user_version").get()?.user_version,
          studioSchemaVersion,
        );
        const tables = inspect
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((row) => String(row.name));
        assert.includeMembers(tables, ["library_file_checkpoints", "coding_turn_snapshots"]);
      } finally {
        inspect.close();
      }
    }),
  );
});

describe("Studio silent checkpoints: store and compression", () => {
  it.effect(
    "records compressed checkpoints, skips identical saves, lists without payloads, and prunes by count and bytes",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            yield* studio.openScope(scopeA);
            yield* studio.upsertLibraryFile(scopeA, {
              fileId: "f1",
              origin: "generated",
              relativePath: "notes.md",
              storagePath: "library/f1/current/notes.md",
              displayName: "notes.md",
              mimeType: "text/markdown",
              sizeBytes: 1,
            });
            const record = (text: string, summary = "Saved") =>
              Effect.gen(function* () {
                const compressed = yield* Effect.promise(() =>
                  compressCheckpointPayload(Buffer.from(text)),
                );
                return yield* studio.recordLibraryCheckpoint(scopeA, {
                  fileId: "f1",
                  sha256: sha256(text),
                  encoding: compressed.encoding,
                  uncompressedBytes: Buffer.byteLength(text),
                  payload: compressed.payload,
                  summary,
                  sourceRunId: null,
                });
              });

            const first = yield* record("one");
            assert.isTrue(first.inserted);
            assert.strictEqual(first.checkpoint.seq, 1);
            assert.strictEqual(first.checkpoint.encoding, "br");
            const again = yield* record("one");
            assert.isFalse(again.inserted);
            assert.strictEqual(again.checkpoint.checkpointId, first.checkpoint.checkpointId);
            yield* record("two");
            const listed = yield* studio.listLibraryCheckpoints(scopeA, "f1", 10);
            assert.deepStrictEqual(
              listed.map((c) => c.seq),
              [2, 1],
            );
            assert.notProperty(listed[0]!, "payload");

            for (let n = 3; n <= 30; n += 1) {
              yield* record(`state ${n}`);
            }
            // Count: keep the newest 25.
            assert.strictEqual(
              yield* studio.pruneLibraryCheckpoints(scopeA, "f1", {
                maxCount: 25,
                maxCompressedBytes: 8 * 1024 * 1024,
                minKeep: 2,
              }),
              5,
            );
            const afterCount = yield* studio.listLibraryCheckpoints(scopeA, "f1", 100);
            assert.strictEqual(afterCount.length, 25);
            assert.strictEqual(afterCount.at(-1)?.seq, 6);
            // Bytes: a tiny budget still keeps the newest two.
            yield* studio.pruneLibraryCheckpoints(scopeA, "f1", {
              maxCount: 25,
              maxCompressedBytes: 1,
              minKeep: 2,
            });
            assert.deepStrictEqual(
              (yield* studio.listLibraryCheckpoints(scopeA, "f1", 100)).map((c) => c.seq),
              [30, 29],
            );
          }),
        );
      }),
  );

  it("checkpoints Studio documents and small text files, never binaries or large files", () => {
    const doc = { relativePath: "Q3 Board Deck.slides.json", mimeType: "application/json" };
    assert.isTrue(isCheckpointEligible(doc, 9 * 1024 * 1024));
    assert.isTrue(
      isCheckpointEligible({ relativePath: "notes.md", mimeType: "text/markdown" }, 100),
    );
    assert.isTrue(isCheckpointEligible({ relativePath: "data.csv", mimeType: "text/csv" }, 100));
    assert.isFalse(
      isCheckpointEligible(
        { relativePath: "notes.md", mimeType: "text/markdown" },
        studioMaxCheckpointTextBytes + 1,
      ),
    );
    for (const file of [
      { relativePath: "photo.png", mimeType: "image/png" },
      { relativePath: "report.pdf", mimeType: "application/pdf" },
      { relativePath: "clip.mp4", mimeType: "video/mp4" },
      { relativePath: "bundle.zip", mimeType: "application/zip" },
      { relativePath: "deck.pptx", mimeType: "application/octet-stream" },
    ]) {
      assert.strictEqual(checkpointByteLimitFor(file), 0, file.relativePath);
      assert.isFalse(isCheckpointEligible(file, 10));
    }
  });

  it("refuses to inflate past the recorded size (decompression bomb cap)", async () => {
    const bomb = brotliCompressSync(Buffer.alloc(4 * 1024 * 1024));
    const refused = await decompressCheckpointPayload("br", bomb, 1024).then(
      () => null,
      (error: unknown) => error,
    );
    assert.instanceOf(refused, Error);
    const ok = await decompressCheckpointPayload("br", brotliCompressSync(Buffer.from("hi")), 2);
    assert.strictEqual(ok.toString(), "hi");
  });

  it.effect("treats a payload that inflates too far or hashes wrong as damaged", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          yield* studio.openScope(scopeA);
          yield* studio.upsertLibraryFile(scopeA, {
            fileId: "f2",
            origin: "generated",
            relativePath: "notes.md",
            storagePath: "library/f2/current/notes.md",
            displayName: "notes.md",
            mimeType: "text/markdown",
            sizeBytes: 1,
          });
          const bomb = yield* studio.recordLibraryCheckpoint(scopeA, {
            fileId: "f2",
            sha256: sha256("tiny"),
            encoding: "br",
            uncompressedBytes: 4,
            payload: brotliCompressSync(Buffer.alloc(2 * 1024 * 1024)),
            summary: null,
            sourceRunId: null,
          });
          const readBomb = yield* readCheckpointBytes(
            studio,
            scopeA,
            "f2",
            bomb.checkpoint.checkpointId,
          );
          assert.deepStrictEqual(readBomb, { ok: false, reason: "damaged" });

          const tampered = yield* studio.recordLibraryCheckpoint(scopeA, {
            fileId: "f2",
            sha256: sha256("what was saved"),
            encoding: "br",
            uncompressedBytes: Buffer.byteLength("something else"),
            payload: brotliCompressSync(Buffer.from("something else")),
            summary: null,
            sourceRunId: null,
          });
          const readTampered = yield* readCheckpointBytes(
            studio,
            scopeA,
            "f2",
            tampered.checkpoint.checkpointId,
          );
          assert.deepStrictEqual(readTampered, { ok: false, reason: "damaged" });
          const missing = yield* readCheckpointBytes(studio, scopeA, "f2", "no-such-point");
          assert.deepStrictEqual(missing, { ok: false, reason: "not_found" });
        }),
      );
    }),
  );
});

describe("Studio silent checkpoints: saves and restores", () => {
  it.effect(
    "keeps one uncompressed copy, checkpoints every save, refuses a tampered checkpoint, and restores through a reversible Before restore point",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;
          const fileLock = makeLibraryFileLock();

          const chat = yield* studio.createChat({ title: "Checkpoints" });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const workDir = (yield* dirs.ensureChatWorkDir(scopeA, chat.data.chatId)).workDir;
          const workFile = path.join(workDir, "brief.md");
          let fileId = "";
          for (const text of ["Brief one", "Brief two", "Brief two", "Brief three"]) {
            writeFileSync(workFile, text);
            const captured = yield* captureChatWorkFiles(store, dirs, scopeA, chat.data.chatId, {
              strictVerify: true,
            });
            fileId = fileId === "" ? captured.captured[0]!.file.fileId : fileId;
          }
          const versionsDir = dirs.libraryFilePaths(scopeA, fileId).versionsDir;
          assert.strictEqual(readdirSync(versionsDir).length, 1);
          assert.deepStrictEqual(yield* checkpointTexts(store, scopeA, fileId), [
            "Brief three",
            "Brief two",
            "Brief one",
          ]);

          const file = (yield* store.getLibraryFile(scopeA, fileId))!;
          const currentAbs = path.join(dirs.scopeDir(scopeA), ...file.storagePath.split("/"));
          const points = yield* store.listLibraryCheckpoints(scopeA, fileId, 10);

          // A checkpoint whose payload no longer matches its hash is refused with nothing changed.
          const raw = new DatabaseSync(store.scopeDbPath(scopeA));
          raw
            .prepare("UPDATE library_file_checkpoints SET payload = ? WHERE checkpoint_id = ?")
            .run(brotliCompressSync(Buffer.from("Brief evil")), points[2]!.checkpointId);
          raw.close();
          const tampered = yield* restoreLibraryCheckpoint(
            { store, directories: dirs, fileLock },
            scopeA,
            fileId,
            points[2]!.checkpointId,
          );
          assert.isFalse(tampered.ok);
          if (!tampered.ok) {
            assert.strictEqual(tampered.error, "storage_error");
            assert.notInclude(tampered.message, dirs.scopeDir(scopeA));
          }
          assert.strictEqual(readFileSync(currentAbs, "utf8"), "Brief three");
          assert.strictEqual(
            (yield* store.getLibraryFile(scopeA, fileId))?.latestVersionId,
            file.latestVersionId,
          );

          // An unsaved edit in another app is kept as "Before restore", then the restore goes in.
          writeFileSync(currentAbs, "Brief edited elsewhere");
          const restored = yield* restoreLibraryCheckpoint(
            { store, directories: dirs, fileLock },
            scopeA,
            fileId,
            points[1]!.checkpointId,
          );
          assert.isTrue(restored.ok);
          if (!restored.ok) return;
          assert.strictEqual(readFileSync(currentAbs, "utf8"), "Brief two");
          const after = yield* store.listLibraryCheckpoints(scopeA, fileId, 10);
          assert.deepStrictEqual(
            after.slice(0, 2).map((c) => c.summary),
            ["Restored an earlier version", "Before restore"],
          );
          assert.strictEqual(readdirSync(versionsDir).length, 1);

          // The restore itself can be undone from its Before restore point.
          const undone = yield* restoreLibraryCheckpoint(
            { store, directories: dirs, fileLock },
            scopeA,
            fileId,
            after[1]!.checkpointId,
          );
          assert.isTrue(undone.ok);
          assert.strictEqual(readFileSync(currentAbs, "utf8"), "Brief edited elsewhere");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "restores Slides and Sheets checkpoints live, keeps version_conflict working, and leaves an import's original untouched",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;
          const patches: Array<StudioPatch> = [];
          const docOps = makeTestDocumentOps(store, dirs, {
            scope: scopeA,
            onPatches: (next) => patches.push(...next),
          });

          // Slides.
          const deck = yield* studio.createDocument({ kind: "slides", title: "Q3 Board Deck" });
          assert.isTrue(deck.ok, deck.ok ? "" : deck.message);
          if (!deck.ok) return;
          const deckId = deck.data.file.fileId;
          const renamed = yield* studio.patchDocument({
            fileId: deckId,
            expectedBaseVersionId: deck.data.version.versionId,
            ops: [{ op: "set_title", title: "Q3 Board Deck Final" }],
          });
          assert.isTrue(renamed.ok);
          if (!renamed.ok) return;
          const deckHistory = yield* docOps.execute(
            { scope: scopeA, caller: "agent" },
            { operation: "history_list", fileId: deckId },
          );
          assert.isTrue(deckHistory.ok && deckHistory.operation === "history_list");
          if (!deckHistory.ok || deckHistory.operation !== "history_list") return;
          assert.deepStrictEqual(
            deckHistory.data.checkpoints.map((c) => c.summary),
            ["Edited in Slides", "Created"],
          );
          const deckRestore = yield* docOps.execute(
            { scope: scopeA, caller: "agent" },
            {
              operation: "history_restore",
              fileId: deckId,
              checkpointId: deckHistory.data.checkpoints[1]!.checkpointId,
            },
          );
          assert.isTrue(deckRestore.ok, deckRestore.ok ? "" : deckRestore.message);
          assert.isTrue(
            patches.some((p) => p.kind === "library_file_upserted" && p.file.fileId === deckId),
          );
          const deckNow = yield* studio.readDocument({ fileId: deckId });
          assert.isTrue(deckNow.ok);
          if (!deckNow.ok) return;
          assert.strictEqual(deckNow.data.document.title, "Q3 Board Deck");
          assert.strictEqual(deckNow.data.version.versionNumber, 3);
          // The editor's stale base is still refused after a restore.
          const stale = yield* studio.patchDocument({
            fileId: deckId,
            expectedBaseVersionId: renamed.data.version.versionId,
            ops: [{ op: "set_title", title: "Stale" }],
          });
          assert.isFalse(stale.ok);
          if (!stale.ok) {
            assert.strictEqual(stale.error, "version_conflict");
          }

          // Sheets.
          const sheet = yield* studio.createDocument({
            kind: "sheets",
            title: "Budget",
            initialBody: { workbook: workbook("100") },
          });
          assert.isTrue(sheet.ok, sheet.ok ? "" : sheet.message);
          if (!sheet.ok) return;
          const sheetId = sheet.data.file.fileId;
          const edited = yield* studio.patchDocument({
            fileId: sheetId,
            expectedBaseVersionId: sheet.data.version.versionId,
            ops: [
              {
                op: "replace_body",
                body: {
                  sheetOps: [
                    { op: "set_cells", sheetId: "sheet-1", cells: { B2: { input: "250" } } },
                  ],
                },
              },
            ],
          });
          assert.isTrue(edited.ok, edited.ok ? "" : edited.message);
          const sheetHistory = yield* docOps.execute(
            { scope: scopeA, caller: "agent" },
            { operation: "history_list", title: "budget" },
          );
          assert.isTrue(sheetHistory.ok && sheetHistory.operation === "history_list");
          if (!sheetHistory.ok || sheetHistory.operation !== "history_list") return;
          assert.strictEqual(sheetHistory.data.kind, "sheets");
          assert.strictEqual(sheetHistory.data.title, "Budget");
          const sheetRestore = yield* docOps.execute(
            { scope: scopeA, caller: "agent" },
            {
              operation: "history_restore",
              title: "Budget",
              checkpointId: sheetHistory.data.checkpoints.at(-1)!.checkpointId,
            },
          );
          assert.isTrue(sheetRestore.ok, sheetRestore.ok ? "" : sheetRestore.message);
          const preview = yield* studio.readLibraryFilePreview({ fileId: sheetId });
          assert.isTrue(preview.ok && preview.data.kind === "sheets");
          if (preview.ok && preview.data.kind === "sheets") {
            assert.strictEqual(preview.data.workbook.sheets[0]?.cells.B2?.input, "100");
          }

          // An imported file keeps its original through a restore.
          const importDir = makeTempDir("zeke-checkpoint-import-");
          const csvPath = path.join(importDir, "numbers.csv");
          writeFileSync(csvPath, "a,b\n1,2\n");
          const imported = yield* studio.importAttachments({ chatId: null, filePaths: [csvPath] });
          assert.isTrue(imported.ok);
          if (!imported.ok) return;
          const csvId = imported.data[0]!.fileId!;
          const csvFile = (yield* store.getLibraryFile(scopeA, csvId))!;
          assert.isNotNull(csvFile.originalPath);
          const originalAbs = path.join(dirs.scopeDir(scopeA), ...csvFile.originalPath.split("/"));
          const originalBytes = readFileSync(originalAbs, "utf8");
          const csvCurrent = path.join(dirs.scopeDir(scopeA), ...csvFile.storagePath.split("/"));
          writeFileSync(csvCurrent, "a,b\n9,9\n");
          const csvHistory = yield* docOps.execute(
            { scope: scopeA, caller: "agent" },
            { operation: "history_list", fileId: csvId },
          );
          assert.isTrue(csvHistory.ok && csvHistory.operation === "history_list");
          if (!csvHistory.ok || csvHistory.operation !== "history_list") return;
          assert.strictEqual(csvHistory.data.kind, "file");
          assert.deepStrictEqual(
            csvHistory.data.checkpoints.map((c) => [c.summary, c.isCurrent]),
            [
              ["Edited in another app", true],
              ["Imported", false],
            ],
          );
          const csvRestore = yield* docOps.execute(
            { scope: scopeA, caller: "agent" },
            {
              operation: "history_restore",
              fileId: csvId,
              checkpointId: csvHistory.data.checkpoints[1]!.checkpointId,
            },
          );
          assert.isTrue(csvRestore.ok, csvRestore.ok ? "" : csvRestore.message);
          assert.strictEqual(readFileSync(csvCurrent, "utf8"), "a,b\n1,2\n");
          assert.strictEqual(
            (yield* store.getLibraryFile(scopeA, csvId))?.originalPath,
            csvFile.originalPath,
          );
          assert.strictEqual(readFileSync(originalAbs, "utf8"), originalBytes);
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
