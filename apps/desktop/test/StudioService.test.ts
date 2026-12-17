import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { existsSync } from "node:fs";
import { afterEach, expect } from "vitest";
import { closeActionFor, quitsWhenLastWindowCloses } from "../src/main/macOptions/windowClosing.ts";
import { makeShutdownCoordinator } from "../src/main/studio/ShutdownCoordinator.ts";
import { StudioNotFoundError, StudioStoreIOError } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeStudioIpcHandlers } from "../src/main/studio/studioIpcHandlers.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { studioChatStream, StudioIpcChannel } from "../src/studioIpc.ts";
import { cleanupTempDirs, makeBaseTarget, waitForEffect } from "./studioRunnerTestHelpers.ts";
import {
  makeStudioHarness,
  manyTokensAdapter,
  scopeA,
  scopeB,
  scopeOtherAccount,
} from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

describe("StudioService full private-chat desktop loop", () => {
  it.effect(
    "streams incremental revisioned patches, provisions private workDir automatically, and deduplicates double-sends",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const created = yield* studio.createChat();
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const chatId = created.data.chatId;

          yield* studio.setVisibleChat(chatId);
          const initialPage = yield* studio.getChatPage(chatId);
          assert.isTrue(initialPage.ok);
          if (!initialPage.ok) return;
          assert.strictEqual(initialPage.data.chatRevision, 0);

          const target = makeBaseTarget({ fakeScenario: "normal" });
          const req = {
            chatId,
            clientRequestId: "req-idem-1",
            prompt: "Summarize the architecture",
            target,
          };
          const first = yield* studio.startRun(req);
          assert.isTrue(first.ok);
          if (!first.ok) return;
          assert.isFalse(first.data.replayed);

          // Duplicate send with same clientRequestId & payload replays without spawning a 2nd run.
          const replay = yield* studio.startRun(req);
          assert.isTrue(replay.ok);
          if (!replay.ok) return;
          assert.isTrue(replay.data.replayed);
          assert.strictEqual(replay.data.run.runId, first.data.run.runId);

          // Same clientRequestId with different prompt returns idempotency_conflict.
          const conflict = yield* studio.startRun({
            ...req,
            prompt: "Different prompt text",
          });
          assert.isFalse(conflict.ok);
          if (!conflict.ok) {
            assert.strictEqual(conflict.error, "idempotency_conflict");
          }

          // Wait for completion.
          yield* waitForEffect(() =>
            studio
              .getChatPage(chatId)
              .pipe(
                Effect.map((ans) => ans.ok && ans.data.runs.some((r) => r.status === "completed")),
              ),
          );

          const finalPage = yield* studio.getChatPage(chatId);
          assert.isTrue(finalPage.ok);
          if (!finalPage.ok) return;
          assert.isNotNull(finalPage.data.chat.workDir);
          assert.isTrue(existsSync(finalPage.data.chat.workDir));
          assert.strictEqual(finalPage.data.chat.title, "Summarize the architecture");
          assert.strictEqual(finalPage.data.runs.length, 1);
          assert.strictEqual(finalPage.data.messages.length, 2);
          assert.isTrue(finalPage.data.messages[1]!.finalized);
          assert.strictEqual(
            finalPage.data.messages[1]!.content,
            "Echo: Summarize the architecture",
          );

          // Verify contiguous revisioned incremental patches arrived on chat stream.
          const chatEvents = harness.changed.filter((e) => e.stream === studioChatStream(chatId));
          assert.isTrue(chatEvents.length >= 2);
          for (let i = 0; i < chatEvents.length; i += 1) {
            const ev = chatEvents[i]!;
            assert.strictEqual(ev.accountId, scopeA.accountId);
            assert.strictEqual(ev.workspaceId, scopeA.workspaceId);
            assert.strictEqual(ev.nextRevision, ev.baseRevision + 1);
            if (i > 0) {
              assert.strictEqual(ev.baseRevision, chatEvents[i - 1]!.nextRevision);
            }
          }
          const deltaText = chatEvents
            .flatMap((e) => e.patches)
            .filter((p) => p.kind === "text_delta")
            .map((p) => p.delta)
            .join("");
          assert.strictEqual(deltaText, finalPage.data.messages[1]!.content);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("handles approval allow/deny and run cancellation cleanly", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const created = yield* studio.createChat();
        assert.isTrue(created.ok);
        if (!created.ok) return;
        const chatId = created.data.chatId;
        yield* studio.setVisibleChat(chatId);

        // 1. Approval allow flow.
        const started = yield* studio.startRun({
          chatId,
          clientRequestId: "req-approve-allow",
          prompt: "Run command with approval",
          target: makeBaseTarget({
            fakeScenario: "approval_allow_and_complete",
            fakeApprovalId: "appr-allow-1",
          }),
        });
        assert.isTrue(started.ok);
        if (!started.ok) return;

        yield* waitForEffect(() =>
          studio.getSnapshot.pipe(
            Effect.map((snap) =>
              snap.pendingApprovals.some((a) => a.approvalId === "appr-allow-1"),
            ),
          ),
        );

        const decided = yield* studio.decideApproval({
          runId: started.data.run.runId,
          approvalId: "appr-allow-1",
          decision: "approved",
        });
        assert.isTrue(decided.ok);

        yield* waitForEffect(() =>
          studio
            .getChatPage(chatId)
            .pipe(
              Effect.map(
                (ans) =>
                  ans.ok &&
                  ans.data.runs.some(
                    (r) => r.runId === started.data.run.runId && r.status === "completed",
                  ),
              ),
            ),
        );

        const afterAllow = yield* studio.getChatPage(chatId);
        assert.isTrue(afterAllow.ok);
        if (!afterAllow.ok) return;
        const appr = afterAllow.data.approvals.find((a) => a.approvalId === "appr-allow-1");
        assert.strictEqual(appr?.decision, "approved");
        assert.strictEqual(appr?.status, "settled");

        // 2. Approval deny flow.
        const startedDeny = yield* studio.startRun({
          chatId,
          clientRequestId: "req-approve-deny",
          prompt: "Run denied command",
          target: makeBaseTarget({
            fakeScenario: "approval_allow_and_complete",
            fakeApprovalId: "appr-deny-1",
          }),
        });
        assert.isTrue(startedDeny.ok);
        if (!startedDeny.ok) return;

        yield* waitForEffect(() =>
          studio.getSnapshot.pipe(
            Effect.map((snap) => snap.pendingApprovals.some((a) => a.approvalId === "appr-deny-1")),
          ),
        );

        const denied = yield* studio.decideApproval({
          runId: startedDeny.data.run.runId,
          approvalId: "appr-deny-1",
          decision: "denied",
        });
        assert.isTrue(denied.ok);

        yield* waitForEffect(() =>
          studio
            .getChatPage(chatId)
            .pipe(
              Effect.map(
                (ans) =>
                  ans.ok &&
                  ans.data.runs.some(
                    (r) => r.runId === startedDeny.data.run.runId && r.status === "completed",
                  ),
              ),
            ),
        );

        // 3. Active run cancel flow.
        const startedCancel = yield* studio.startRun({
          chatId,
          clientRequestId: "req-cancel-1",
          prompt: "Stall until stopped",
          target: makeBaseTarget({ fakeScenario: "stall_for_cancel" }),
        });
        assert.isTrue(startedCancel.ok);
        if (!startedCancel.ok) return;

        yield* waitForEffect(() =>
          studio
            .getChatPage(chatId)
            .pipe(
              Effect.map(
                (ans) =>
                  ans.ok &&
                  ans.data.runs.some(
                    (r) => r.runId === startedCancel.data.run.runId && r.status === "running",
                  ),
              ),
            ),
        );

        const cancelled = yield* studio.cancelRun({ runId: startedCancel.data.run.runId });
        assert.isTrue(cancelled.ok && cancelled.data.cancelled);

        yield* waitForEffect(() =>
          studio
            .getChatPage(chatId)
            .pipe(
              Effect.map(
                (ans) =>
                  ans.ok &&
                  ans.data.runs.some(
                    (r) => r.runId === startedCancel.data.run.runId && r.status === "cancelled",
                  ),
              ),
            ),
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "enforces 1 active run per chat and 3 active runs overall, promoting queued runs cleanly",
    () =>
      Effect.gen(function* () {
        const gates = new Map<string, () => void>();
        let concurrentNow = 0;
        let maxConcurrentObserved = 0;
        const concurrentPerChat = new Map<string, number>();
        let maxPerChatObserved = 0;

        const gatedAdapter = (): HarnessAdapter => ({
          ...makeFakeAdapter({ provider: "claude-code" }),
          startRun: async (input) => {
            concurrentNow += 1;
            maxConcurrentObserved = Math.max(maxConcurrentObserved, concurrentNow);
            const chatCount = (concurrentPerChat.get(input.chatId) ?? 0) + 1;
            concurrentPerChat.set(input.chatId, chatCount);
            maxPerChatObserved = Math.max(maxPerChatObserved, chatCount);

            input.emitter.emitStarted();
            const done = new Promise<void>((resolve) => {
              const finish = () => {
                concurrentNow -= 1;
                concurrentPerChat.set(
                  input.chatId,
                  Math.max(0, (concurrentPerChat.get(input.chatId) ?? 1) - 1),
                );
                input.emitter.emitTextDelta(`Done ${input.runId}`);
                input.emitter.emitTerminal({ status: "completed" });
                resolve();
              };
              gates.set(input.runId, finish);
            });
            return {
              cancel: async () => {
                gates.get(input.runId)?.();
              },
              done,
            };
          },
        });

        const harness = makeStudioHarness({ adapters: () => [gatedAdapter()] });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const chatIds: Array<string> = [];
          for (let i = 0; i < 4; i += 1) {
            const c = yield* studio.createChat({ title: `Chat ${i}` });
            assert.isTrue(c.ok);
            if (!c.ok) return;
            chatIds.push(c.data.chatId);
          }

          // Start 4 runs across 4 chats + a 2nd run in chat 0 (total 5 runs).
          const startedRunIds: Array<string> = [];
          for (let i = 0; i < 4; i += 1) {
            const res = yield* studio.startRun({
              chatId: chatIds[i]!,
              clientRequestId: `req-sched-${i}`,
              prompt: `Task ${i}`,
              target: makeBaseTarget(),
            });
            assert.isTrue(res.ok);
            if (!res.ok) return;
            startedRunIds.push(res.data.run.runId);
          }
          const secondInChat0 = yield* studio.startRun({
            chatId: chatIds[0]!,
            clientRequestId: "req-sched-chat0-second",
            prompt: "Second in chat 0",
            target: makeBaseTarget(),
          });
          assert.isTrue(secondInChat0.ok);
          if (!secondInChat0.ok) return;
          startedRunIds.push(secondInChat0.data.run.runId);

          // Wait until exactly 3 runs are dispatched and running.
          yield* waitForEffect(() => Effect.sync(() => gates.size === 3));
          assert.strictEqual(maxConcurrentObserved, 3);
          assert.strictEqual(maxPerChatObserved, 1);
          assert.isFalse(gates.has(startedRunIds[3]!));
          assert.isFalse(gates.has(startedRunIds[4]!));

          // Release the 1st run (chat 0) -> chat 3 should promote, while chat 0's 2nd stays queued or promotes next.
          gates.get(startedRunIds[0]!)?.();
          yield* waitForEffect(() => Effect.sync(() => gates.has(startedRunIds[3]!)));
          assert.isAtMost(maxConcurrentObserved, 3);
          assert.strictEqual(maxPerChatObserved, 1);

          // Release remaining runs one by one and confirm all 5 finish cleanly.
          for (const runId of [startedRunIds[1]!, startedRunIds[2]!, startedRunIds[3]!]) {
            gates.get(runId)?.();
          }
          yield* waitForEffect(() => Effect.sync(() => gates.has(startedRunIds[4]!)));
          gates.get(startedRunIds[4]!)?.();

          yield* waitForEffect(() =>
            studio.getSnapshot.pipe(Effect.map((snap) => snap.activeRuns.length === 0)),
          );
          assert.isAtMost(maxConcurrentObserved, 3);
          assert.strictEqual(maxPerChatObserved, 1);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "does NOT repeatedly read SQLite for hidden chats and coalesces background invalidation to ONE event",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness({ adapters: () => [manyTokensAdapter()] });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const visibleChat = yield* studio.createChat({ title: "Visible" });
          const hiddenChat = yield* studio.createChat({ title: "Hidden" });
          assert.isTrue(visibleChat.ok && hiddenChat.ok);
          if (!visibleChat.ok || !hiddenChat.ok) return;

          // Keep `visibleChat` visible while running a 15-chunk stream in `hiddenChat`.
          yield* studio.setVisibleChat(visibleChat.data.chatId);
          harness.storeReadCounts.listMessages = 0;
          harness.storeReadCounts.listRunEvents = 0;
          harness.invalidated.length = 0;

          const started = yield* studio.startRun({
            chatId: hiddenChat.data.chatId,
            clientRequestId: "req-hidden-stream",
            prompt: "Stream in hidden chat",
            target: makeBaseTarget(),
          });
          assert.isTrue(started.ok);

          yield* waitForEffect(() =>
            studio.getSnapshot.pipe(Effect.map((snap) => snap.activeRuns.length === 0)),
          );

          // ZERO listMessages / listRunEvents reads while hidden!
          assert.strictEqual(harness.storeReadCounts.listMessages, 0);
          assert.strictEqual(harness.storeReadCounts.listRunEvents, 0);
          // ZERO incremental chat patches emitted for the hidden chat!
          const hiddenPatches = harness.changed.filter(
            (e) => e.stream === studioChatStream(hiddenChat.data.chatId),
          );
          assert.strictEqual(hiddenPatches.length, 0);
          // Exactly ONE coalesced background invalidation for the hidden chat!
          const hiddenInvalidations = harness.invalidated.filter(
            (e) => e.reason === "background_chat_changed" && e.chatId === hiddenChat.data.chatId,
          );
          assert.strictEqual(hiddenInvalidations.length, 1);

          // Returning to hidden chat reads once and has the complete response.
          const page = yield* studio.getChatPage(hiddenChat.data.chatId);
          assert.isTrue(page.ok);
          if (!page.ok) return;
          assert.strictEqual(harness.storeReadCounts.listMessages, 1);
          assert.isTrue(page.data.messages[1]!.content.includes("chunk-14"));
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "handles runner crash without auto-restart and supports explicit Continue / Retry recovery",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const created = yield* studio.createChat({ title: "Crash test" });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const chatId = created.data.chatId;
          yield* studio.setVisibleChat(chatId);

          const started = yield* studio.startRun({
            chatId,
            clientRequestId: "req-crash-1",
            prompt: "Crash mid-flight",
            target: makeBaseTarget({ fakeScenario: "stall_for_cancel" }),
          });
          assert.isTrue(started.ok);
          if (!started.ok) return;

          yield* waitForEffect(() =>
            studio
              .getChatPage(chatId)
              .pipe(
                Effect.map(
                  (ans) =>
                    ans.ok &&
                    ans.data.runs.some(
                      (r) => r.runId === started.data.run.runId && r.status === "running",
                    ),
                ),
              ),
          );

          // Simulate abrupt runner crash -> run becomes `interrupted` and is NOT auto-restarted.
          harness.crashRunner();
          yield* waitForEffect(() =>
            studio
              .getChatPage(chatId)
              .pipe(
                Effect.map(
                  (ans) =>
                    ans.ok &&
                    ans.data.runs.some(
                      (r) => r.runId === started.data.run.runId && r.status === "interrupted",
                    ),
                ),
              ),
          );
          assert.isTrue(harness.invalidated.some((e) => e.reason === "runner_crashed"));

          const afterCrash = yield* studio.getChatPage(chatId);
          assert.isTrue(afterCrash.ok);
          if (!afterCrash.ok) return;
          assert.strictEqual(afterCrash.data.runs.length, 1);

          // Explicit recovery creates a new run linked via `recoveryOfRunId`.
          const recovered = yield* studio.recoverRun({
            chatId,
            runId: started.data.run.runId,
            mode: "continue",
            clientRequestId: "req-recover-1",
          });
          assert.isTrue(recovered.ok);
          if (!recovered.ok) return;
          assert.strictEqual(recovered.data.run.recoveryOfRunId, started.data.run.runId);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "derives scope authoritatively from Accounts+Workspaces, isolates workspaces, and cleans up on sign-out",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const handlers = yield* makeStudioIpcHandlers;

          const chatA = yield* studio.createChat({ title: "Only in WS A" });
          assert.isTrue(chatA.ok);
          if (!chatA.ok) return;

          // Provision a working folder in WS A via a run.
          const started = yield* studio.startRun({
            chatId: chatA.data.chatId,
            clientRequestId: "req-scope-a",
            prompt: "Run in WS A",
            target: makeBaseTarget({ fakeScenario: "stall_for_cancel" }),
          });
          assert.isTrue(started.ok);

          // Passing a spoofed expectedScope for another account/workspace is rejected cleanly!
          const spoofed = yield* handlers[StudioIpcChannel.getStudioChatPage]({
            chatId: chatA.data.chatId,
            expectedScope: scopeOtherAccount,
          });
          assert.isFalse(spoofed.ok);
          if (!spoofed.ok) {
            assert.strictEqual(spoofed.error, "scope_mismatch");
          }

          // Switch to WS B -> WS A chats are completely invisible.
          yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
          const snapB = yield* studio.getSnapshot;
          assert.deepStrictEqual(snapB.scope, scopeB);
          assert.strictEqual(snapB.chats.length, 0);

          // Unknown account IDs are rejected by both existence probe and removal.
          assert.isFalse(yield* studio.hasAccountData("acct-unknown"));
          const unknownDelete = yield* studio.deleteAccountData("acct-unknown");
          assert.isFalse(unknownDelete.ok);
          if (!unknownDelete.ok) {
            assert.strictEqual(unknownDelete.error, "not_found");
          }

          // While signed in, hasAccountData reports true (so the Sign Out confirmation dialog can
          // offer the opt-in Trash checkbox), while deleteAccountData refuses until signed out.
          const refusedDelete = yield* studio.deleteAccountData("acct-a");
          assert.isFalse(refusedDelete.ok);
          if (!refusedDelete.ok) {
            assert.strictEqual(refusedDelete.error, "invalid_state");
          }
          assert.isTrue(yield* studio.hasAccountData("acct-a"));

          // Sign out acct-a -> active runs forgotten, scope closed, invalidation emitted, files retained until explicit delete.
          yield* harness.signOutAccount("acct-a");
          const snapSignedOut = yield* studio.getSnapshot;
          assert.isNull(snapSignedOut.scope);
          assert.isTrue(yield* studio.hasAccountData("acct-a"));

          // Explicit account data removal trashes folders once signed out.
          const trashed = yield* studio.deleteAccountData("acct-a");
          assert.isTrue(trashed.ok && trashed.data.trashedAccount);
          assert.isFalse(yield* studio.hasAccountData("acct-a"));
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it("keeps Studio runs alive on window close while warning on quit and update install", async () => {
    // Window close on macOS hides even when keepRunning is false if Studio has active runs.
    expect(
      closeActionFor({
        onMac: true,
        keepRunning: false,
        hasActiveRuns: true,
        quitting: false,
        installingUpdate: false,
      }),
    ).toBe("hide");
    expect(
      quitsWhenLastWindowCloses({
        onMac: true,
        keepRunning: false,
        hasActiveRuns: true,
        installingUpdate: false,
      }),
    ).toBe(false);

    // Quit warns when active runs exist; cancelling keeps quitting = false; confirming shuts down cleanly.
    let activeRuns = 2;
    let confirmAnswer = false;
    let runnerShutDown = false;
    let studioCheckpointed = false;
    let quitCalled = false;
    let quittingFlag = false;

    const coord = makeShutdownCoordinator({
      getActiveRunCount: () => activeRuns,
      needsDocSave: () => false,
      confirmActiveRuns: async () => confirmAnswer,
      saveDocSync: async () => {},
      shutdownRunner: async () => {
        runnerShutDown = true;
        activeRuns = 0;
      },
      checkpointStudio: async () => {
        studioCheckpointed = true;
      },
      quit: () => {
        quitCalled = true;
      },
      onQuittingChanged: (next) => {
        quittingFlag = next;
      },
      withinMillis: 500,
    });

    let prevented = false;
    coord.onBeforeQuit({
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(prevented).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(quittingFlag).toBe(false);
    expect(runnerShutDown).toBe(false);
    expect(quitCalled).toBe(false);

    // Confirm quit -> shuts down runner, checkpoints SQLite, sets quitting, and re-quits.
    confirmAnswer = true;
    coord.onBeforeQuit({ preventDefault: () => {} });
    await new Promise((r) => setTimeout(r, 30));
    expect(quittingFlag).toBe(true);
    expect(runnerShutDown).toBe(true);
    expect(studioCheckpointed).toBe(true);
    expect(quitCalled).toBe(true);
  });

  it.effect("cancels active runs and settles pending approvals when archiving a chat", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const created = yield* studio.createChat({ title: "Archive while active" });
        assert.isTrue(created.ok);
        if (!created.ok) return;
        const chatId = created.data.chatId;

        const started = yield* studio.startRun({
          chatId,
          clientRequestId: "req-archive-active-1",
          prompt: "Wait for approval then archive",
          target: makeBaseTarget({
            fakeScenario: "approval_allow_and_complete",
            fakeApprovalId: "appr-archive-1",
          }),
        });
        assert.isTrue(started.ok);
        if (!started.ok) return;

        yield* waitForEffect(() =>
          studio.getSnapshot.pipe(
            Effect.map(
              (snap) =>
                snap.activeRuns.some((r) => r.runId === started.data.run.runId) &&
                snap.pendingApprovals.some((a) => a.approvalId === "appr-archive-1"),
            ),
          ),
        );

        const archived = yield* studio.archiveChat(chatId);
        assert.isTrue(archived.ok);
        if (!archived.ok) return;
        assert.strictEqual(archived.data.status, "archived");

        const snapAfter = yield* studio.getSnapshot;
        assert.strictEqual(snapAfter.activeRuns.length, 0);
        assert.strictEqual(snapAfter.pendingApprovals.length, 0);
        assert.isFalse(snapAfter.chats.some((entry) => entry.chat.chatId === chatId));

        const page = yield* studio.getChatPage(chatId);
        assert.isTrue(page.ok);
        if (!page.ok) return;
        assert.strictEqual(page.data.runs[0]?.status, "cancelled");
        assert.strictEqual(page.data.approvals[0]?.status, "cancelled");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("releases scheduler concurrency slot on permanent RunTerminal store error", () =>
    Effect.gen(function* () {
      let failingRunId: string | null = null;
      const harness = makeStudioHarness({
        wrapStore: (real) => ({
          finishRun: (scope, input) => {
            if (failingRunId !== null && input.runId === failingRunId) {
              return Effect.fail(new StudioNotFoundError({ entity: "run", id: input.runId }));
            }
            return real.finishRun(scope, input);
          },
        }),
      });

      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const chat = yield* studio.createChat({ title: "Slot release test" });
        assert.isTrue(chat.ok);
        if (!chat.ok) return;
        const chatId = chat.data.chatId;

        const first = yield* studio.startRun({
          chatId,
          clientRequestId: "req-perm-err-1",
          prompt: "Trigger permanent terminal error",
          target: makeBaseTarget({ fakeScenario: "normal" }),
        });
        assert.isTrue(first.ok);
        if (!first.ok) return;
        failingRunId = first.data.run.runId;

        // Enqueue a 2nd run in the SAME chat: it can only dispatch if the 1st run's
        // per-chat scheduler slot is released when RunTerminal hits a permanent error!
        const second = yield* studio.startRun({
          chatId,
          clientRequestId: "req-perm-err-2",
          prompt: "Follow-up after permanent error",
          target: makeBaseTarget({ fakeScenario: "normal" }),
        });
        assert.isTrue(second.ok);
        if (!second.ok) return;

        yield* waitForEffect(() =>
          studio
            .getChatPage(chatId)
            .pipe(
              Effect.map(
                (ans) =>
                  ans.ok &&
                  ans.data.runs.some(
                    (r) => r.runId === second.data.run.runId && r.status === "completed",
                  ),
              ),
            ),
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "prevents getSnapshot and IPC writes from reopening closed scope while beforeSignOut is in flight",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const created = yield* studio.createChat({ title: "Before sign-out" });
          assert.isTrue(created.ok);

          // Begin sign-out (`beforeSignOut` runs while `Accounts.view` still lists acct-a as signed-in).
          yield* harness.beginSignOutAccount("acct-a");
          harness.storeReadCounts.openScope = 0;
          harness.storeReadCounts.listChats = 0;

          // Concurrent IPC calls arriving between `beforeSignOut` and `accounts.follow` MUST NOT reopen SQLite!
          const snapDuringSignOut = yield* studio.getSnapshot;
          assert.isNull(snapDuringSignOut.scope);
          assert.strictEqual(snapDuringSignOut.chats.length, 0);

          const createDuringSignOut = yield* studio.createChat({ title: "Should fail" });
          assert.isFalse(createDuringSignOut.ok);
          if (!createDuringSignOut.ok) {
            assert.strictEqual(createDuringSignOut.error, "not_signed_in");
          }

          assert.strictEqual(harness.storeReadCounts.openScope, 0);
          assert.strictEqual(harness.storeReadCounts.listChats, 0);

          // Finish sign-out cleanly.
          yield* harness.finishSignOutAccount("acct-a");
          const snapAfter = yield* studio.getSnapshot;
          assert.isNull(snapAfter.scope);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "keeps retrying failed startup finalization in the background until SQLite recovers instead of stranding a queued run",
    () =>
      Effect.gen(function* () {
        let remainingFinishFailures = 7; // Exceeds all 5 inline fast retries + initial attempt.
        const harness = makeStudioHarness({
          wrapStore: (real) => ({
            transitionRun: (scope, input) => {
              if (input.to === "starting") {
                return Effect.fail(
                  new StudioStoreIOError({
                    dbPath: "/tmp/test.sqlite",
                    operation: "transitionRun",
                    code: "SQLITE_BUSY",
                  }),
                );
              }
              return real.transitionRun(scope, input);
            },
            finishRun: (scope, input) => {
              if (remainingFinishFailures > 0) {
                remainingFinishFailures -= 1;
                return Effect.fail(
                  new StudioStoreIOError({
                    dbPath: "/tmp/test.sqlite",
                    operation: "finishRun",
                    code: "SQLITE_BUSY",
                  }),
                );
              }
              return real.finishRun(scope, input);
            },
          }),
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const created = yield* studio.createChat({ title: "Background finalize retry" });
          assert.isTrue(created.ok);
          if (!created.ok) return;

          const started = yield* studio.startRun({
            chatId: created.data.chatId,
            clientRequestId: "req-bg-fin-retry",
            prompt: "Fail start then recover storage",
            target: makeBaseTarget({ fakeScenario: "normal" }),
          });
          assert.isTrue(started.ok);
          if (!started.ok) return;

          yield* waitForEffect(
            () =>
              TestClock.adjust("500 millis").pipe(
                Effect.andThen(studio.getChatPage(created.data.chatId)),
                Effect.map(
                  (ans) =>
                    ans.ok &&
                    ans.data.runs.some(
                      (r) => r.runId === started.data.run.runId && r.status === "interrupted",
                    ),
                ),
              ),
            5_000,
          );
          assert.strictEqual(remainingFinishFailures, 0);
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
