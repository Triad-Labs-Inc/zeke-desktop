import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Cache } from "../src/main/cache/Cache.ts";
import { cacheFolderName } from "../src/main/cache/cacheFiles.ts";
import {
  StudioIdempotencyConflictError,
  StudioInvalidTransitionError,
  StudioNotFoundError,
  StudioStore,
  studioDbPath,
  studioSchemaVersion,
  studioScopeHash,
} from "../src/main/studio/store/StudioStore.ts";
import { studioExpectedTables } from "../src/main/studio/store/studioMigrations.ts";
import {
  assertInvalidInput,
  createTempRootTracker,
  scopeA,
  scopeB,
  scopeC,
  startTestRun,
  withStudioStore,
} from "./studioStoreTestHelpers.ts";

const makeTempRoot = createTempRootTracker();

describe("StudioStore", () => {
  it.effect(
    "opens isolated per-(accountId, workspaceId) 0600 WAL DBs with v2 tables and partial indexes",
    () =>
      withStudioStore(makeTempRoot(), (store) =>
        Effect.gen(function* () {
          const hashes = [
            studioScopeHash("acct-1", "ws-1"),
            studioScopeHash("acct-1", "ws-2"),
            studioScopeHash("acct-2", "ws-1"),
          ];
          assert.strictEqual(hashes[0]?.length, 32);
          assert.strictEqual(new Set(hashes).size, 3);

          for (const [scope, title] of [
            [scopeA, "Alpha"],
            [scopeB, "Beta"],
            [scopeC, "Gamma"],
          ] as const) {
            const chat = yield* store.createChat(scope, { title });
            assert.deepStrictEqual(
              (yield* store.listChats(scope)).map((c) => c.chatId),
              [chat.chatId],
            );
          }

          const dbPath = store.scopeDbPath(scopeA);
          assert.strictEqual(statSync(path.dirname(dbPath)).mode & 0o777, 0o700);
          assert.strictEqual(statSync(dbPath).mode & 0o777, 0o600);

          const inspect = new DatabaseSync(dbPath, { readOnly: true });
          try {
            assert.strictEqual(
              inspect.prepare("PRAGMA user_version").get()?.user_version,
              studioSchemaVersion,
            );
            assert.strictEqual(inspect.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
            const tables = new Set(
              inspect
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
                .all()
                .map((row) => String(row.name)),
            );
            for (const name of studioExpectedTables) {
              assert.isTrue(tables.has(name), `expected table ${name}`);
            }
            for (const dropped of [
              "command_receipts",
              "artifacts",
              "artifact_versions",
              "artifact_search_fts",
            ]) {
              assert.isFalse(tables.has(dropped), `unexpected legacy table ${dropped}`);
            }
            const indexes = new Set(
              inspect
                .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
                .all()
                .map((row) => String(row.name)),
            );
            assert.isTrue(indexes.has("messages_unfinalized_idx"));
            assert.isTrue(indexes.has("library_file_versions_run_idx"));
          } finally {
            inspect.close();
          }
        }),
      ),
  );

  it.effect("never gets touched by Cache.forgetAccount or cache sweeps", () => {
    const root = makeTempRoot();
    return Effect.gen(function* () {
      const cache = yield* Cache;
      const studio = yield* StudioStore;
      const chat = yield* studio.createChat(scopeA, { title: "Keep forever" });
      const dbPath = studioDbPath(root, scopeA);
      assert.strictEqual(studio.scopeDbPath(scopeA), dbPath);
      assert.isTrue(existsSync(dbPath));

      yield* cache.forgetAccount(scopeA.accountId);
      yield* cache.keepOnlyAccounts([]);

      assert.isTrue(existsSync(dbPath));
      assert.strictEqual((yield* studio.getChat(scopeA, chat.chatId))?.title, "Keep forever");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Cache.layer({ folder: path.join(root, cacheFolderName) }),
          StudioStore.layer({ storageRoot: root }),
        ),
      ),
    );
  });

  it.effect(
    "deduplicates startRun replays via runs.request_hash and rejects payload conflicts",
    () =>
      withStudioStore(makeTempRoot(), (studio) =>
        Effect.gen(function* () {
          const chat = yield* studio.createChat(scopeA, { title: "Runs" });
          yield* studio.updateChat(scopeA, { chatId: chat.chatId, draftText: "Draft text" });

          const first = yield* startTestRun(studio, scopeA, chat.chatId, "req-100", "Summarize", {
            clearDraft: true,
          });
          assert.strictEqual(first.replayed, false);
          assert.strictEqual(first.run.status, "queued");
          assert.strictEqual(first.run.requestHash.length, 64);
          assert.strictEqual((yield* studio.getChat(scopeA, chat.chatId))?.draftText, "");

          const replay = yield* startTestRun(studio, scopeA, chat.chatId, "req-100", "Summarize", {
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
          assert.strictEqual((yield* studio.listRuns(scopeA, chat.chatId)).length, 1);

          const conflict = yield* startTestRun(
            studio,
            scopeA,
            chat.chatId,
            "req-100",
            "Different!",
          ).pipe(Effect.flip);
          assert.instanceOf(conflict, StudioIdempotencyConflictError);
          assert.strictEqual(conflict.clientRequestId, "req-100");
        }),
      ),
  );

  it.effect(
    "streams chunks, compacts them on finalizeMessage, and commits finishRun atomically",
    () =>
      withStudioStore(makeTempRoot(), (studio) =>
        Effect.gen(function* () {
          const chat = yield* studio.createChat(scopeA, { title: "Streaming" });

          const first = yield* startTestRun(studio, scopeA, chat.chatId, "req-s1", "Haiku");
          yield* studio.transitionRun(scopeA, { runId: first.run.runId, to: "starting" });
          yield* studio.transitionRun(scopeA, { runId: first.run.runId, to: "running" });

          const c0 = yield* studio.appendMessageChunk(scopeA, {
            runId: first.run.runId,
            delta: "Autumn ",
          });
          const c1 = yield* studio.appendMessageChunk(scopeA, {
            runId: first.run.runId,
            delta: "moonlight ",
          });
          const c2 = yield* studio.appendMessageChunk(scopeA, {
            runId: first.run.runId,
            delta: "falls",
          });
          assert.deepStrictEqual([c0.chunk.seq, c1.chunk.seq, c2.chunk.seq], [0, 1, 2]);
          assert.deepStrictEqual(
            (yield* studio.getMessageChunks(scopeA, c0.messageId, 0)).map((c) => c.seq),
            [1, 2],
          );

          const beforeFinalize = yield* studio.listMessages(scopeA, chat.chatId);
          assert.strictEqual(beforeFinalize[1]?.finalized, false);
          assert.strictEqual(beforeFinalize[1]?.content, "Autumn moonlight falls");

          const finalized = yield* studio.finalizeMessage(scopeA, c0.messageId);
          assert.strictEqual(finalized.finalized, true);
          assert.strictEqual(finalized.content, "Autumn moonlight falls");
          assert.deepStrictEqual(yield* studio.getMessageChunks(scopeA, c0.messageId), []);

          yield* studio.transitionRun(scopeA, { runId: first.run.runId, to: "completed" });
          const badTransition = yield* studio
            .transitionRun(scopeA, { runId: first.run.runId, to: "running" })
            .pipe(Effect.flip);
          assert.instanceOf(badTransition, StudioInvalidTransitionError);
          assert.strictEqual(badTransition.reason, "terminal_immutable");

          const second = yield* startTestRun(studio, scopeA, chat.chatId, "req-s2", "Findings");
          yield* studio.transitionRun(scopeA, { runId: second.run.runId, to: "running" });
          const s0 = yield* studio.appendMessageChunk(scopeA, {
            runId: second.run.runId,
            delta: "Part 1. ",
          });
          yield* studio.appendMessageChunk(scopeA, { runId: second.run.runId, delta: "Part 2." });

          const finished = yield* studio.finishRun(scopeA, {
            runId: second.run.runId,
            status: "completed",
            at: "2026-01-01T00:05:00Z",
          });
          assert.strictEqual(finished.run.status, "completed");
          assert.strictEqual(finished.run.finishedAt, "2026-01-01T00:05:00Z");
          assert.strictEqual(finished.assistantMessage?.messageId, s0.messageId);
          assert.strictEqual(finished.assistantMessage?.content, "Part 1. Part 2.");
          assert.strictEqual(finished.compactedChunkCount, 2);
          assert.deepStrictEqual(yield* studio.getMessageChunks(scopeA, s0.messageId), []);

          const third = yield* startTestRun(studio, scopeA, chat.chatId, "req-s3", "Queued");
          const badFinish = yield* studio
            .finishRun(scopeA, {
              runId: third.run.runId,
              status: "completed",
              assistantContent: "Should not be written",
            })
            .pipe(Effect.flip);
          assert.instanceOf(badFinish, StudioInvalidTransitionError);
          assert.strictEqual((yield* studio.getRun(scopeA, third.run.runId))?.status, "queued");
          assert.strictEqual(
            (yield* studio.getRun(scopeA, third.run.runId))?.assistantMessageId,
            null,
          );
        }),
      ),
  );

  it.effect(
    "recovers mid-stream chunks, compacts them, interrupts active runs, orphans approvals, and idles sessions on reopen",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        const ids = yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            const chat = yield* studio.createChat(scopeA, { title: "Crash recovery" });
            const q = yield* startTestRun(studio, scopeA, chat.chatId, "req-q", "Queued");
            const r = yield* startTestRun(studio, scopeA, chat.chatId, "req-r", "Running");
            yield* studio.transitionRun(scopeA, { runId: r.run.runId, to: "running" });
            const partial = yield* studio.appendMessageChunk(scopeA, {
              runId: r.run.runId,
              delta: "Partial answer ",
            });
            yield* studio.appendMessageChunk(scopeA, {
              runId: r.run.runId,
              delta: "before crash...",
            });

            const done = yield* startTestRun(studio, scopeA, chat.chatId, "req-done", "Done");
            yield* studio.transitionRun(scopeA, { runId: done.run.runId, to: "starting" });
            const settled = yield* studio.createApproval(scopeA, {
              runId: done.run.runId,
              kind: "tool",
              title: "Read file",
              plainSummary: "Read input",
            });
            yield* studio.decideApproval(scopeA, {
              approvalId: settled.approvalId,
              decision: "approved",
            });
            yield* studio.settleApproval(scopeA, settled.approvalId);
            yield* studio.finishRun(scopeA, {
              runId: done.run.runId,
              status: "completed",
              assistantContent: "Completed cleanly",
            });

            const pending = yield* studio.createApproval(scopeA, {
              runId: r.run.runId,
              kind: "command",
              title: "Run script",
              plainSummary: "Run script.sh",
            });
            const decided = yield* studio.createApproval(scopeA, {
              runId: r.run.runId,
              kind: "file_write",
              title: "Edit report",
              plainSummary: "Update report.md",
            });
            yield* studio.decideApproval(scopeA, {
              approvalId: decided.approvalId,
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
            const retired = yield* studio.upsertProviderSession(scopeA, {
              chatId: chat.chatId,
              provider: "codex",
              providerInstanceId: "codex:default",
              nativeSessionRef: "native-old",
              status: "retired",
            });
            return {
              queuedRunId: q.run.runId,
              runningRunId: r.run.runId,
              completedRunId: done.run.runId,
              partialMessageId: partial.messageId,
              pendingApprovalId: pending.approvalId,
              decidedApprovalId: decided.approvalId,
              settledApprovalId: settled.approvalId,
              busySessionId: busy.providerSessionId,
              retiredSessionId: retired.providerSessionId,
            };
          }),
        );

        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            const report = yield* studio.openScope(scopeA);
            assert.deepStrictEqual(
              report.interruptedRunIds.toSorted(),
              [ids.queuedRunId, ids.runningRunId].toSorted(),
            );
            assert.deepStrictEqual(report.recoveredMessageIds, [ids.partialMessageId]);
            assert.deepStrictEqual(
              report.orphanedApprovalIds.toSorted(),
              [ids.pendingApprovalId, ids.decidedApprovalId].toSorted(),
            );
            assert.deepStrictEqual(report.idledSessionIds, [ids.busySessionId]);
            assert.strictEqual(
              (yield* studio.getRun(scopeA, ids.completedRunId))?.status,
              "completed",
            );

            const recovered = yield* studio.getMessage(scopeA, ids.partialMessageId);
            assert.strictEqual(recovered?.finalized, true);
            assert.strictEqual(recovered?.content, "Partial answer before crash...");
            assert.deepStrictEqual(
              yield* studio.getMessageChunks(scopeA, ids.partialMessageId),
              [],
            );

            const orphanedDecided = yield* studio.getApproval(scopeA, ids.decidedApprovalId);
            assert.strictEqual(orphanedDecided?.status, "orphaned");
            assert.strictEqual(orphanedDecided?.decision, "approved");
            assert.strictEqual(orphanedDecided?.decisionNote, "looks good");
            assert.strictEqual(
              (yield* studio.getApproval(scopeA, ids.settledApprovalId))?.status,
              "settled",
            );
            assert.strictEqual(
              (yield* studio.getProviderSession(scopeA, ids.busySessionId))?.nativeSessionRef,
              "native-sess-42",
            );
            assert.strictEqual(
              (yield* studio.getProviderSession(scopeA, ids.retiredSessionId))?.status,
              "retired",
            );
          }),
        );
      }),
  );

  it.effect(
    "enforces domain invariants on finalization, approvals, session binding, and durable seq ordering",
    () =>
      withStudioStore(makeTempRoot(), (studio) =>
        Effect.gen(function* () {
          const chat1 = yield* studio.createChat(scopeA, { title: "One" });
          const chat2 = yield* studio.createChat(scopeA, { title: "Two" });
          const { run, userMessage } = yield* startTestRun(
            studio,
            scopeA,
            chat1.chatId,
            "req-inv",
            "Prompt first",
            { userMessageId: "z-user-msg", createdAt: "2026-01-01T00:00:00Z" },
          );

          assert.instanceOf(
            yield* studio.finalizeMessage(scopeA, userMessage.messageId).pipe(Effect.flip),
            StudioInvalidTransitionError,
          );
          const otherSession = yield* studio.upsertProviderSession(scopeA, {
            chatId: chat2.chatId,
            provider: "claude-code",
            providerInstanceId: "claude-code:default",
            status: "warm",
          });
          assert.instanceOf(
            yield* studio
              .bindRunProviderSession(scopeA, run.runId, otherSession.providerSessionId)
              .pipe(Effect.flip),
            StudioNotFoundError,
          );

          yield* studio.transitionRun(scopeA, { runId: run.runId, to: "running" });
          const chunk = yield* studio.appendMessageChunk(scopeA, {
            runId: run.runId,
            delta: "Reply second",
            assistantMessageId: "a-assistant-msg",
            // `.001Z` sorts lexicographically BEFORE `Z`, and `a-` sorts before `z-`.
            createdAt: "2026-01-01T00:00:00.001Z",
          });
          assert.deepStrictEqual(
            (yield* studio.listMessages(scopeA, chat1.chatId)).map((m) => m.messageId),
            [userMessage.messageId, chunk.messageId],
          );

          yield* studio.finalizeMessage(scopeA, chunk.messageId);
          assert.instanceOf(
            yield* studio
              .appendMessageChunk(scopeA, { runId: run.runId, delta: " more" })
              .pipe(Effect.flip),
            StudioInvalidTransitionError,
          );
          yield* studio.transitionRun(scopeA, { runId: run.runId, to: "completed" });
          assert.instanceOf(
            yield* studio
              .createApproval(scopeA, {
                runId: run.runId,
                kind: "command",
                title: "Too late",
                plainSummary: "Should fail",
              })
              .pipe(Effect.flip),
            StudioInvalidTransitionError,
          );
        }),
      ),
  );

  it.effect("rejects invalid write inputs at the store boundary with StudioInvalidInputError", () =>
    withStudioStore(makeTempRoot(), (studio) =>
      Effect.gen(function* () {
        yield* assertInvalidInput(
          studio.createChat({ accountId: "", workspaceId: "ws-1" }),
          "scope",
          "accountId",
        );
        yield* assertInvalidInput(studio.createChat(scopeA, { chatId: "" }), "chat", "chatId");
        yield* assertInvalidInput(
          studio.createChat(scopeA, { createdAt: "2026-02-30T25:00:00Z" }),
          "chat",
          "createdAt",
        );

        const chat = yield* studio.createChat(scopeA, { title: "Valid" });
        const { run } = yield* startTestRun(studio, scopeA, chat.chatId, "req-valid", "Run");
        yield* studio.transitionRun(scopeA, { runId: run.runId, to: "running" });

        yield* assertInvalidInput(
          studio.appendMessageChunk(scopeA, { runId: run.runId, delta: "x", seq: -1 }),
          "message",
          "seq",
        );
        yield* assertInvalidInput(
          studio.appendRunEvent(scopeA, { runId: run.runId, kind: "", payload: {} }),
          "run_event",
          "kind",
        );
        yield* assertInvalidInput(
          studio.createApproval(scopeA, {
            runId: run.runId,
            kind: "command",
            title: "",
            plainSummary: "Empty title",
          }),
          "approval",
          "title",
        );
      }),
    ),
  );
});
