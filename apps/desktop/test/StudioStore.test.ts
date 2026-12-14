import { assert, describe, it } from "@effect/vitest";
import type { RunTarget, StudioScope } from "@zeke/shared";
import { Effect, Layer } from "effect";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import { Cache } from "../src/main/cache/Cache.ts";
import { cacheFolderName } from "../src/main/cache/cacheFiles.ts";
import {
  StudioIdempotencyConflictError,
  StudioInvalidTransitionError,
  StudioNotFoundError,
  StudioStore,
  StudioStoreCorruptError,
  StudioStoreIOError,
  StudioStoreVersionError,
  studioDbPath,
  studioSchemaVersion,
  studioScopeHash,
} from "../src/main/studio/store/StudioStore.ts";

const tempFolders: Array<string> = [];

const makeTempRoot = () => {
  const folder = mkdtempSync(path.join(tmpdir(), "zeke-studio-store-test-"));
  tempFolders.push(folder);
  return folder;
};

afterEach(() => {
  while (tempFolders.length > 0) {
    const folder = tempFolders.pop()!;
    rmSync(folder, { recursive: true, force: true });
  }
});

const defaultTarget: RunTarget = {
  providerInstanceId: "claude-code:default",
  provider: "claude-code",
  model: "claude-sonnet-4-6",
  options: {
    permissionMode: "supervised",
    reasoningEffort: "medium",
  },
};

const scopeA: StudioScope = { accountId: "acct-1", workspaceId: "ws-1" };
const scopeB: StudioScope = { accountId: "acct-1", workspaceId: "ws-2" };
const scopeC: StudioScope = { accountId: "acct-2", workspaceId: "ws-1" };

describe("StudioStore", () => {
  it.effect(
    "opens isolated per-(accountId, workspaceId) 0600 WAL DBs with all tables and FTS5",
    () => {
      const root = makeTempRoot();
      return Effect.gen(function* () {
        const store = yield* StudioStore;

        assert.strictEqual(studioScopeHash("acct-1", "ws-1").length, 32);
        assert.notStrictEqual(studioScopeHash("acct-1", "ws-1"), studioScopeHash("acct-1", "ws-2"));
        assert.notStrictEqual(studioScopeHash("acct-1", "ws-1"), studioScopeHash("acct-2", "ws-1"));

        const chatA = yield* store.createChat(scopeA, { title: "Alpha" });
        const chatB = yield* store.createChat(scopeB, { title: "Beta" });
        const chatC = yield* store.createChat(scopeC, { title: "Gamma" });

        assert.deepStrictEqual(
          (yield* store.listChats(scopeA)).map((c) => c.chatId),
          [chatA.chatId],
        );
        assert.deepStrictEqual(
          (yield* store.listChats(scopeB)).map((c) => c.chatId),
          [chatB.chatId],
        );
        assert.deepStrictEqual(
          (yield* store.listChats(scopeC)).map((c) => c.chatId),
          [chatC.chatId],
        );

        const dbPath = studioDbPath(root, scopeA);
        assert.strictEqual(store.scopeDbPath(scopeA), dbPath);
        assert.strictEqual(statSync(path.dirname(dbPath)).mode & 0o777, 0o700);
        assert.strictEqual(statSync(dbPath).mode & 0o777, 0o600);

        // Verify pragmas and all 10 tables + FTS5 virtual table directly.
        const inspect = new DatabaseSync(dbPath);
        try {
          assert.strictEqual(
            inspect.prepare("PRAGMA user_version").get()?.user_version,
            studioSchemaVersion,
          );
          assert.strictEqual(inspect.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
          const tables = inspect
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .all()
            .map((row) => String(row.name));
          for (const expected of [
            "chats",
            "messages",
            "message_chunks",
            "runs",
            "run_events",
            "approvals",
            "provider_sessions",
            "command_receipts",
            "artifacts",
            "artifact_versions",
            "artifact_search_fts",
          ]) {
            assert.isTrue(tables.includes(expected), `expected table ${expected}`);
          }
        } finally {
          inspect.close();
        }

        // FTS5 indexing & search round-trip.
        const artifact = yield* store.upsertArtifact(scopeA, {
          chatId: chatA.chatId,
          relativePath: "work/q4-report.md",
          displayName: "q4-report.md",
          mimeType: "text/markdown",
          sizeBytes: 120,
        });
        yield* store.recordArtifactVersion(scopeA, {
          artifactId: artifact.artifactId,
          versionNumber: 1,
          snapshotPath: ".zeke-versions/a/v1.md",
          sha256: "abc123",
          sizeBytes: 120,
          pinned: true,
        });
        yield* store.indexArtifactSearch(scopeA, {
          artifactId: artifact.artifactId,
          chatId: chatA.chatId,
          displayName: "q4-report.md",
          relativePath: "work/q4-report.md",
          content: "Quarterly revenue forecast and retention cohort summary.",
        });
        const hits = yield* store.searchArtifacts(scopeA, "forecast");
        assert.strictEqual(hits.length, 1);
        assert.strictEqual(hits[0]?.artifactId, artifact.artifactId);
        assert.deepStrictEqual(yield* store.searchArtifacts(scopeB, "forecast"), []);
      }).pipe(
        Effect.provide(
          StudioStore.layer({
            storageRoot: root,
          }),
        ),
      );
    },
  );

  it.effect("never gets touched by Cache.forgetAccount or cache sweeps", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      const cacheLayer = Cache.layer({ folder: path.join(root, cacheFolderName) });
      const studioLayer = StudioStore.layer({ storageRoot: root });

      yield* Effect.gen(function* () {
        const cache = yield* Cache;
        const studio = yield* StudioStore;

        const chat = yield* studio.createChat(scopeA, { title: "Keep forever" });
        const dbPath = studio.scopeDbPath(scopeA);
        assert.isTrue(existsSync(dbPath));

        yield* cache.forgetAccount(scopeA.accountId);
        yield* cache.keepOnlyAccounts([]);

        assert.isTrue(existsSync(dbPath));
        assert.strictEqual((yield* studio.getChat(scopeA, chat.chatId))?.title, "Keep forever");
      }).pipe(Effect.provide(Layer.mergeAll(cacheLayer, studioLayer)));
    }),
  );

  it.effect(
    "executes startRun atomically with clientRequestId idempotency and hash conflict rejection",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        yield* Effect.gen(function* () {
          const studio = yield* StudioStore;
          const chat = yield* studio.createChat(scopeA, { title: "Runs" });
          yield* studio.updateChat(scopeA, { chatId: chat.chatId, draftText: "Draft text" });

          const first = yield* studio.startRun(scopeA, {
            chatId: chat.chatId,
            clientRequestId: "req-100",
            prompt: "Summarize Q4 numbers",
            target: defaultTarget,
            clearDraft: true,
          });
          assert.strictEqual(first.replayed, false);
          assert.strictEqual(first.run.status, "queued");
          assert.strictEqual(first.userMessage.content, "Summarize Q4 numbers");
          assert.strictEqual((yield* studio.getChat(scopeA, chat.chatId))?.draftText, "");

          // Replaying exact same request returns the original receipt without duplicating rows.
          const replay = yield* studio.startRun(scopeA, {
            chatId: chat.chatId,
            clientRequestId: "req-100",
            prompt: "Summarize Q4 numbers",
            target: {
              options: { reasoningEffort: "medium", permissionMode: "supervised" },
              model: "claude-sonnet-4-6",
              provider: "claude-code",
              providerInstanceId: "claude-code:default",
            },
          });
          assert.strictEqual(replay.replayed, true);
          assert.strictEqual(replay.run.runId, first.run.runId);
          assert.strictEqual(replay.userMessage.messageId, first.userMessage.messageId);
          assert.strictEqual((yield* studio.listRunsForChat(scopeA, chat.chatId)).length, 1);
          assert.strictEqual((yield* studio.listMessages(scopeA, chat.chatId)).length, 1);

          // Same clientRequestId with mismatched payload must fail cleanly.
          const conflict = yield* studio
            .startRun(scopeA, {
              chatId: chat.chatId,
              clientRequestId: "req-100",
              prompt: "Different prompt!",
              target: defaultTarget,
            })
            .pipe(Effect.flip);
          assert.instanceOf(conflict, StudioIdempotencyConflictError);
          assert.strictEqual(conflict.clientRequestId, "req-100");
          assert.strictEqual((yield* studio.listRunsForChat(scopeA, chat.chatId)).length, 1);
        }).pipe(Effect.provide(StudioStore.layer({ storageRoot: root })));
      }),
  );

  it.effect(
    "appends streaming message chunks in order, reconstructs unfinalized text, and enforces transitions",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        yield* Effect.gen(function* () {
          const studio = yield* StudioStore;
          const chat = yield* studio.createChat(scopeA, { title: "Streaming" });
          const { run } = yield* studio.startRun(scopeA, {
            chatId: chat.chatId,
            clientRequestId: "req-stream",
            prompt: "Write a haiku",
            target: defaultTarget,
          });

          yield* studio.transitionRun(scopeA, { runId: run.runId, to: "starting" });
          yield* studio.transitionRun(scopeA, { runId: run.runId, to: "running" });

          const c0 = yield* studio.appendMessageChunk(scopeA, {
            runId: run.runId,
            delta: "Autumn ",
          });
          const c1 = yield* studio.appendMessageChunk(scopeA, {
            runId: run.runId,
            delta: "moonlight ",
          });
          const c2 = yield* studio.appendMessageChunk(scopeA, { runId: run.runId, delta: "falls" });
          assert.strictEqual(c0.chunk.seq, 0);
          assert.strictEqual(c1.chunk.seq, 1);
          assert.strictEqual(c2.chunk.seq, 2);

          const chunks = yield* studio.readMessageChunks(scopeA, c0.messageId);
          assert.deepStrictEqual(
            chunks.map((chunk) => chunk.delta),
            ["Autumn ", "moonlight ", "falls"],
          );
          const tailChunks = yield* studio.readMessageChunks(scopeA, c0.messageId, 0);
          assert.deepStrictEqual(
            tailChunks.map((chunk) => chunk.seq),
            [1, 2],
          );

          // Unfinalized message content is reconstructed seamlessly on read.
          const beforeFinalize = yield* studio.listMessages(scopeA, chat.chatId);
          assert.strictEqual(beforeFinalize[1]?.finalized, false);
          assert.strictEqual(beforeFinalize[1]?.content, "Autumn moonlight falls");

          const finalized = yield* studio.finalizeAssistantMessage(scopeA, c0.messageId);
          assert.strictEqual(finalized.finalized, true);
          assert.strictEqual(finalized.content, "Autumn moonlight falls");

          yield* studio.transitionRun(scopeA, { runId: run.runId, to: "completed" });
          const badTransition = yield* studio
            .transitionRun(scopeA, { runId: run.runId, to: "running" })
            .pipe(Effect.flip);
          assert.instanceOf(badTransition, StudioInvalidTransitionError);
          assert.strictEqual(badTransition.reason, "terminal_immutable");
        }).pipe(Effect.provide(StudioStore.layer({ storageRoot: root })));
      }),
  );

  it.effect(
    "reconciles stale nonterminal runs, unsettled approvals (preserving decisions), and warm/busy sessions on reopen",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        let queuedRunId = "";
        let runningRunId = "";
        let completedRunId = "";
        let pendingApprovalId = "";
        let decidedApprovalId = "";
        let settledApprovalId = "";
        let busySessionId = "";
        let retiredSessionId = "";

        // First app session writes active state and closes without finishing.
        yield* Effect.gen(function* () {
          const studio = yield* StudioStore;
          const chat = yield* studio.createChat(scopeA, { title: "Crash recovery" });

          const q = yield* studio.startRun(scopeA, {
            chatId: chat.chatId,
            clientRequestId: "req-q",
            prompt: "Queued task",
            target: defaultTarget,
          });
          queuedRunId = q.run.runId;

          const r = yield* studio.startRun(scopeA, {
            chatId: chat.chatId,
            clientRequestId: "req-r",
            prompt: "Running task",
            target: defaultTarget,
          });
          runningRunId = r.run.runId;
          yield* studio.transitionRun(scopeA, { runId: runningRunId, to: "running" });

          const done = yield* studio.startRun(scopeA, {
            chatId: chat.chatId,
            clientRequestId: "req-done",
            prompt: "Done task",
            target: defaultTarget,
          });
          completedRunId = done.run.runId;
          yield* studio.transitionRun(scopeA, { runId: completedRunId, to: "starting" });

          const settled = yield* studio.createApproval(scopeA, {
            runId: completedRunId,
            kind: "tool",
            title: "Read file",
            plainSummary: "Read input",
          });
          settledApprovalId = settled.approvalId;
          yield* studio.recordApprovalDecision(scopeA, {
            approvalId: settledApprovalId,
            decision: "approved",
          });
          yield* studio.settleApproval(scopeA, settledApprovalId);
          yield* studio.transitionRun(scopeA, { runId: completedRunId, to: "completed" });

          const pending = yield* studio.createApproval(scopeA, {
            runId: runningRunId,
            kind: "command",
            title: "Run script",
            plainSummary: "Run script.sh",
          });
          pendingApprovalId = pending.approvalId;

          const decided = yield* studio.createApproval(scopeA, {
            runId: runningRunId,
            kind: "file_write",
            title: "Edit report",
            plainSummary: "Update report.md",
          });
          decidedApprovalId = decided.approvalId;
          yield* studio.recordApprovalDecision(scopeA, {
            approvalId: decidedApprovalId,
            decision: "approved",
            decisionNote: "looks good",
          });

          const busy = yield* studio.upsertProviderSession(scopeA, {
            chatId: chat.chatId,
            provider: "claude-code",
            providerInstanceId: "claude-code:default",
            nativeSessionRef: "native-sess-42",
            status: "busy",
          });
          busySessionId = busy.providerSessionId;

          const retired = yield* studio.upsertProviderSession(scopeA, {
            chatId: chat.chatId,
            provider: "codex",
            providerInstanceId: "codex:default",
            nativeSessionRef: "native-old",
            status: "retired",
          });
          retiredSessionId = retired.providerSessionId;
        }).pipe(Effect.provide(StudioStore.layer({ storageRoot: root })));

        // Second app session reopens scopeA: startup reconciliation runs automatically before any dispatch.
        yield* Effect.gen(function* () {
          const studio = yield* StudioStore;
          const report = yield* studio.openScope(scopeA);

          assert.deepStrictEqual(
            report.interruptedRunIds.toSorted(),
            [queuedRunId, runningRunId].toSorted(),
          );
          assert.deepStrictEqual(
            report.orphanedApprovalIds.toSorted(),
            [pendingApprovalId, decidedApprovalId].toSorted(),
          );
          assert.deepStrictEqual(report.idledSessionIds, [busySessionId]);

          assert.strictEqual((yield* studio.getRun(scopeA, queuedRunId))?.status, "interrupted");
          assert.strictEqual((yield* studio.getRun(scopeA, runningRunId))?.status, "interrupted");
          assert.strictEqual((yield* studio.getRun(scopeA, completedRunId))?.status, "completed");

          const orphanedPending = yield* studio.getApproval(scopeA, pendingApprovalId);
          assert.strictEqual(orphanedPending?.status, "orphaned");
          assert.strictEqual(orphanedPending?.decision, null);

          const orphanedDecided = yield* studio.getApproval(scopeA, decidedApprovalId);
          assert.strictEqual(orphanedDecided?.status, "orphaned");
          assert.strictEqual(orphanedDecided?.decision, "approved");
          assert.strictEqual(orphanedDecided?.decisionNote, "looks good");
          assert.isNotNull(orphanedDecided?.decidedAt);

          assert.strictEqual(
            (yield* studio.getApproval(scopeA, settledApprovalId))?.status,
            "settled",
          );

          const idledSession = yield* studio.getProviderSession(scopeA, busySessionId);
          assert.strictEqual(idledSession?.status, "idle");
          assert.strictEqual(idledSession?.nativeSessionRef, "native-sess-42");

          const retiredSession = yield* studio.getProviderSession(scopeA, retiredSessionId);
          assert.strictEqual(retiredSession?.status, "retired");
        }).pipe(Effect.provide(StudioStore.layer({ storageRoot: root })));
      }),
  );

  it.effect("refuses corrupt databases without deleting or modifying the file", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      const dbPath = studioDbPath(root, scopeA);
      mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
      const garbage = Buffer.from("not a valid sqlite database payload!", "utf8");
      writeFileSync(dbPath, garbage, { mode: 0o600 });

      yield* Effect.gen(function* () {
        const studio = yield* StudioStore;
        const failure = yield* studio.openScope(scopeA).pipe(Effect.flip);
        assert.instanceOf(failure, StudioStoreCorruptError);
        assert.strictEqual(failure.dbPath, dbPath);
      }).pipe(Effect.provide(StudioStore.layer({ storageRoot: root })));

      // File stays untouched on disk for user-visible recovery.
      assert.isTrue(existsSync(dbPath));
      assert.deepStrictEqual(readFileSync(dbPath), garbage);
    }),
  );

  it.effect("refuses future user_version databases without deleting or modifying the file", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      const dbPath = studioDbPath(root, scopeA);
      mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });

      const futureDb = new DatabaseSync(dbPath);
      futureDb.exec("CREATE TABLE future_data (id TEXT PRIMARY KEY) STRICT;");
      futureDb.exec("PRAGMA user_version = 999;");
      futureDb.close();
      const beforeBytes = readFileSync(dbPath);

      yield* Effect.gen(function* () {
        const studio = yield* StudioStore;
        const failure = yield* studio.openScope(scopeA).pipe(Effect.flip);
        assert.instanceOf(failure, StudioStoreVersionError);
        assert.strictEqual(failure.dbPath, dbPath);
        assert.strictEqual(failure.foundVersion, 999);
        assert.strictEqual(failure.supportedVersion, studioSchemaVersion);
      }).pipe(Effect.provide(StudioStore.layer({ storageRoot: root })));

      assert.isTrue(existsSync(dbPath));
      assert.deepStrictEqual(readFileSync(dbPath), beforeBytes);
    }),
  );

  it.effect(
    "leaves WAL-mode future user_version databases and uncheckpointed -wal files untouched",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        const dbPath = studioDbPath(root, scopeA);
        mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });

        const futureDb = new DatabaseSync(dbPath);
        futureDb.exec("PRAGMA journal_mode = WAL;");
        futureDb.exec("CREATE TABLE future_data (id TEXT PRIMARY KEY) STRICT;");
        futureDb.exec("PRAGMA user_version = 999;");
        futureDb.exec("INSERT INTO future_data (id) VALUES ('row-1');");
        // Hold a second read connection open while closing writer so `-wal` stays uncheckpointed.
        const reader = new DatabaseSync(dbPath, { readOnly: true });
        reader.exec("BEGIN;");
        reader.prepare("SELECT count(*) FROM future_data").get();
        futureDb.close();
        reader.close();

        const beforeMain = readFileSync(dbPath);
        const walPath = `${dbPath}-wal`;
        const beforeWal = existsSync(walPath) ? readFileSync(walPath) : undefined;

        yield* Effect.gen(function* () {
          const studio = yield* StudioStore;
          const failure = yield* studio.openScope(scopeA).pipe(Effect.flip);
          assert.instanceOf(failure, StudioStoreVersionError);
          assert.strictEqual(failure.foundVersion, 999);
        }).pipe(Effect.provide(StudioStore.layer({ storageRoot: root })));

        assert.deepStrictEqual(readFileSync(dbPath), beforeMain);
        if (beforeWal !== undefined) {
          assert.isTrue(existsSync(walPath));
          assert.deepStrictEqual(readFileSync(walPath), beforeWal);
        }
      }),
  );

  it.effect("refuses foreign non-empty user_version = 0 databases without mutating them", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      const dbPath = studioDbPath(root, scopeA);
      mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });

      const foreignDb = new DatabaseSync(dbPath);
      foreignDb.exec("CREATE TABLE unrelated (id TEXT PRIMARY KEY);");
      foreignDb.close();
      const beforeBytes = readFileSync(dbPath);

      yield* Effect.gen(function* () {
        const studio = yield* StudioStore;
        const failure = yield* studio.openScope(scopeA).pipe(Effect.flip);
        assert.instanceOf(failure, StudioStoreCorruptError);
        assert.strictEqual(failure.reason, "unknown_layout");
      }).pipe(Effect.provide(StudioStore.layer({ storageRoot: root })));

      assert.deepStrictEqual(readFileSync(dbPath), beforeBytes);
    }),
  );

  it.effect("refuses symlinked and dangling-symlink database and side files", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      const dbPath = studioDbPath(root, scopeA);
      const outsidePath = path.join(root, "outside.sqlite");
      writeFileSync(outsidePath, "");
      mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
      symlinkSync(outsidePath, dbPath);

      yield* Effect.gen(function* () {
        const studio = yield* StudioStore;
        const failure = yield* studio.openScope(scopeA).pipe(Effect.flip);
        assert.instanceOf(failure, StudioStoreIOError);
        assert.strictEqual(failure.code, "ELOOP");
      }).pipe(Effect.provide(StudioStore.layer({ storageRoot: root })));

      // Dangling symlink at `-wal` must also be refused before SQLite can follow it.
      const dbPathB = studioDbPath(root, scopeB);
      symlinkSync(path.join(root, "does-not-exist-wal"), `${dbPathB}-wal`);
      yield* Effect.gen(function* () {
        const studio = yield* StudioStore;
        const failure = yield* studio.openScope(scopeB).pipe(Effect.flip);
        assert.instanceOf(failure, StudioStoreIOError);
        assert.strictEqual(failure.code, "ELOOP");
      }).pipe(Effect.provide(StudioStore.layer({ storageRoot: root })));
      assert.isFalse(existsSync(path.join(root, "does-not-exist-wal")));
    }),
  );

  it.effect("sanitizes FTS5 queries with punctuation/quotes and excludes soft-deleted chats", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* Effect.gen(function* () {
        const studio = yield* StudioStore;
        const chat = yield* studio.createChat(scopeA, { title: "Docs" });
        const artifact = yield* studio.upsertArtifact(scopeA, {
          chatId: chat.chatId,
          relativePath: "work/q4-report.md",
          displayName: "q4-report.md",
          mimeType: "text/markdown",
          sizeBytes: 64,
        });
        yield* studio.indexArtifactSearch(scopeA, {
          artifactId: artifact.artifactId,
          chatId: chat.chatId,
          displayName: "q4-report.md",
          relativePath: "work/q4-report.md",
          content: "Revenue forecast for q4-report.md",
        });

        assert.strictEqual((yield* studio.searchArtifacts(scopeA, "q4-report.md")).length, 1);
        assert.deepStrictEqual(yield* studio.searchArtifacts(scopeA, '"unclosed (quote:foo*'), []);
        assert.deepStrictEqual(yield* studio.searchArtifacts(scopeA, "*** ---"), []);
        assert.deepStrictEqual(yield* studio.searchArtifacts(scopeA, "forecast", -5), []);

        yield* studio.softDeleteChat(scopeA, chat.chatId);
        assert.deepStrictEqual(yield* studio.searchArtifacts(scopeA, "forecast"), []);
      }).pipe(Effect.provide(StudioStore.layer({ storageRoot: root })));
    }),
  );

  it.effect(
    "enforces domain invariants on message finalization, approvals, and session binding",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        yield* Effect.gen(function* () {
          const studio = yield* StudioStore;
          const chat1 = yield* studio.createChat(scopeA, { title: "One" });
          const chat2 = yield* studio.createChat(scopeA, { title: "Two" });
          const { run, userMessage } = yield* studio.startRun(scopeA, {
            chatId: chat1.chatId,
            clientRequestId: "req-inv",
            prompt: "Keep my prompt intact",
            target: defaultTarget,
          });

          // Cannot finalize a user message.
          const badFinalize = yield* studio
            .finalizeAssistantMessage(scopeA, userMessage.messageId)
            .pipe(Effect.flip);
          assert.instanceOf(badFinalize, StudioInvalidTransitionError);

          // Cannot bind a provider session from another chat.
          const otherSession = yield* studio.upsertProviderSession(scopeA, {
            chatId: chat2.chatId,
            provider: "claude-code",
            providerInstanceId: "claude-code:default",
            status: "warm",
          });
          const badBind = yield* studio
            .bindRunProviderSession(scopeA, run.runId, otherSession.providerSessionId)
            .pipe(Effect.flip);
          assert.instanceOf(badBind, StudioNotFoundError);

          // Cannot append chunks after finalizing assistant message or create approval on terminal run.
          yield* studio.transitionRun(scopeA, { runId: run.runId, to: "running" });
          const chunk = yield* studio.appendMessageChunk(scopeA, { runId: run.runId, delta: "Hi" });
          yield* studio.finalizeAssistantMessage(scopeA, chunk.messageId);
          const lateChunk = yield* studio
            .appendMessageChunk(scopeA, { runId: run.runId, delta: " more" })
            .pipe(Effect.flip);
          assert.instanceOf(lateChunk, StudioInvalidTransitionError);

          yield* studio.transitionRun(scopeA, { runId: run.runId, to: "completed" });
          const lateApproval = yield* studio
            .createApproval(scopeA, {
              runId: run.runId,
              kind: "command",
              title: "Too late",
              plainSummary: "Should fail",
            })
            .pipe(Effect.flip);
          assert.instanceOf(lateApproval, StudioInvalidTransitionError);
        }).pipe(Effect.provide(StudioStore.layer({ storageRoot: root })));
      }),
  );

  it.effect(
    "orders transcript messages by durable seq regardless of fractional timestamp formatting and keeps latest artifact version monotonic",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        yield* Effect.gen(function* () {
          const studio = yield* StudioStore;
          const chat = yield* studio.createChat(scopeA, { title: "Ordering" });
          const { run, userMessage } = yield* studio.startRun(scopeA, {
            chatId: chat.chatId,
            clientRequestId: "req-order",
            prompt: "Prompt first",
            target: defaultTarget,
            userMessageId: "z-user-msg",
            createdAt: "2026-01-01T00:00:00Z",
          });
          yield* studio.transitionRun(scopeA, { runId: run.runId, to: "running" });
          const { messageId } = yield* studio.appendMessageChunk(scopeA, {
            runId: run.runId,
            delta: "Reply second",
            assistantMessageId: "a-assistant-msg",
            // `.001Z` sorts lexicographically BEFORE `Z`, and `a-` sorts before `z-`.
            createdAt: "2026-01-01T00:00:00.001Z",
          });

          const messages = yield* studio.listMessages(scopeA, chat.chatId);
          assert.deepStrictEqual(
            messages.map((m) => m.messageId),
            [userMessage.messageId, messageId],
          );

          const artifact = yield* studio.upsertArtifact(scopeA, {
            chatId: chat.chatId,
            relativePath: "work/deck.pptx",
            displayName: "deck.pptx",
            mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            sizeBytes: 100,
            at: "2026-01-01T00:00:00Z",
          });
          const v2 = yield* studio.recordArtifactVersion(scopeA, {
            artifactId: artifact.artifactId,
            versionNumber: 2,
            snapshotPath: ".zeke-versions/a/v2.pptx",
            sha256: "hash-v2",
            sizeBytes: 250,
            createdAt: "2026-01-01T00:02:00Z",
          });
          // Delayed insert of version 1 must not move latestVersionId backward.
          yield* studio.recordArtifactVersion(scopeA, {
            artifactId: artifact.artifactId,
            versionNumber: 1,
            snapshotPath: ".zeke-versions/a/v1.pptx",
            sha256: "hash-v1",
            sizeBytes: 100,
            pinned: true,
            createdAt: "2026-01-01T00:01:00Z",
          });
          const [listed] = yield* studio.listArtifacts(scopeA, chat.chatId);
          assert.strictEqual(listed?.latestVersionId, v2.versionId);
          assert.strictEqual(listed?.sizeBytes, 250);
          assert.strictEqual(listed?.updatedAt, "2026-01-01T00:02:00Z");
        }).pipe(Effect.provide(StudioStore.layer({ storageRoot: root })));
      }),
  );
});
