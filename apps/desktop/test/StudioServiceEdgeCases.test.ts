import type { StudioAttachmentRef } from "@zeke/shared";
import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { RunnerSupervisor } from "../src/main/studio/RunnerSupervisor.ts";
import { finalizeRunInStore } from "../src/main/studio/runnerEventCommitter.ts";
import { StudioStore, StudioStoreIOError } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { makeStudioIpcHandlers } from "../src/main/studio/studioIpcHandlers.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { StudioIpcChannel, studioChatStream } from "../src/studioIpc.ts";
import {
  cleanupTempDirs,
  makeBaseTarget,
  makeTempDir,
  waitForEffect,
} from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

const makeAttachment = (relativePath: string): StudioAttachmentRef => ({
  fileId: "file-1",
  name: "file.txt",
  mimeType: "text/plain",
  sizeBytes: 10,
  relativePath,
});

describe("StudioService reliability & edge-case regressions", () => {
  it.effect(
    "emits updated lastTarget on chat_upserted for named conversations and counts queued runs in activeRunCount",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const created = yield* studio.createChat({ title: "Already named" });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const chatId = created.data.chatId;
          yield* studio.setVisibleChat(chatId);

          const r1 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-named-1",
            prompt: "Hold on approval",
            target: makeBaseTarget({
              permissionMode: "supervised",
              fakeScenario: "approval_allow_and_complete",
              fakeApprovalId: "appr-named-1",
            }),
          });
          assert.isTrue(r1.ok);
          if (!r1.ok) return;

          yield* waitForEffect(() =>
            studio.getSnapshot.pipe(
              Effect.map((s) => s.pendingApprovals.some((a) => a.approvalId === "appr-named-1")),
            ),
          );

          // Queue a 2nd run with updated permission mode while run 1 is active.
          const base2 = makeBaseTarget({ fakeScenario: "normal" });
          const r2 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-named-2",
            prompt: "Follow-up with allow_edits",
            target: {
              ...base2,
              options: { ...base2.options, permissionMode: "allow_edits" },
            },
          });
          assert.isTrue(r2.ok);
          if (!r2.ok) return;

          // activeRunCount MUST include both the dispatched run and the queued run.
          assert.strictEqual(studio.activeRunCount(), 2);

          // chat:<chatId> stream MUST receive chat_upserted with the updated lastTarget
          // even though the chat already had a title (`shouldSetTitle === false`).
          const chatUpserts = harness.changed
            .filter((e) => e.stream === studioChatStream(chatId))
            .flatMap((e) => e.patches)
            .filter((p) => p.kind === "chat_upserted");
          assert.strictEqual(
            chatUpserts.at(-1)?.summary.chat.lastTarget?.options.permissionMode,
            "allow_edits",
          );

          yield* studio.decideApproval({
            runId: r1.data.run.runId,
            approvalId: "appr-named-1",
            decision: "approved",
          });
          yield* waitForEffect(() => Effect.sync(() => studio.activeRunCount() === 0));
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "waits for dispatched task cancellation before trashing workDir during deleteChat",
    () =>
      Effect.gen(function* () {
        let adapterStoppedAt = 0;
        const baseFake = makeFakeAdapter({ provider: "claude-code" });
        const slowStopAdapter: HarnessAdapter = {
          ...baseFake,
          startRun: async (input) => {
            input.emitter.emitStarted();
            let finishRun: (() => void) | undefined;
            const done = new Promise<void>((resolve) => {
              finishRun = resolve;
            });
            return {
              cancel: async (reason) => {
                await new Promise<void>((resolve) => setTimeout(resolve, 60));
                adapterStoppedAt = Date.now();
                input.emitter.emitTerminal({
                  status: "cancelled",
                  errorCode: reason,
                  errorMessage: null,
                });
                finishRun?.();
              },
              done,
            };
          },
        };
        const harness = makeStudioHarness({ adapters: () => [slowStopAdapter] });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const created = yield* studio.createChat({ title: "Delete waits for stop" });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const chatId = created.data.chatId;

          const started = yield* studio.startRun({
            chatId,
            clientRequestId: "req-del-wait",
            prompt: "Run until cancelled",
            target: makeBaseTarget({ fakeScenario: "normal" }),
          });
          assert.isTrue(started.ok);
          yield* waitForEffect(() =>
            studio.getSnapshot.pipe(
              Effect.map((s) => s.activeRuns.some((r) => r.status === "running")),
            ),
          );

          const deleted = yield* studio.deleteChat(chatId);
          assert.isTrue(deleted.ok);
          assert.isTrue(adapterStoppedAt > 0);
          assert.strictEqual(harness.trashedPaths.length, 1);
          assert.strictEqual(studio.activeRunCount(), 0);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "re-queues a queued run at its original FIFO position and returns storage_error when cancelling hits transient SQLITE_BUSY",
    () =>
      Effect.gen(function* () {
        let busyRunId: string | null = null;
        let failedOnce = false;
        const dispatchedOrder: Array<string> = [];
        const baseFake = makeFakeAdapter({ provider: "claude-code" });
        const recordingAdapter: HarnessAdapter = {
          ...baseFake,
          startRun: (input) => {
            dispatchedOrder.push(input.runId);
            return baseFake.startRun(input);
          },
        };
        const harness = makeStudioHarness({
          adapters: () => [recordingAdapter],
          wrapStore: (real) => ({
            finishRun: (scope, input) => {
              if (!failedOnce && busyRunId !== null && input.runId === busyRunId) {
                failedOnce = true;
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
          const created = yield* studio.createChat({ title: "Cancel busy FIFO test" });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const chatId = created.data.chatId;

          const r1 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-qbusy-1",
            prompt: "Block slot",
            target: makeBaseTarget({
              fakeScenario: "approval_allow_and_complete",
              fakeApprovalId: "appr-qbusy-1",
            }),
          });
          assert.isTrue(r1.ok);
          if (!r1.ok) return;
          yield* waitForEffect(() =>
            studio.getSnapshot.pipe(
              Effect.map((s) => s.pendingApprovals.some((a) => a.approvalId === "appr-qbusy-1")),
            ),
          );

          const r2 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-qbusy-2",
            prompt: "Queued second behind run 1",
            target: makeBaseTarget({ fakeScenario: "normal" }),
          });
          assert.isTrue(r2.ok);
          if (!r2.ok) return;

          const r3 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-qbusy-3",
            prompt: "Queued third behind run 2",
            target: makeBaseTarget({ fakeScenario: "normal" }),
          });
          assert.isTrue(r3.ok);
          if (!r3.ok) return;
          busyRunId = r3.data.run.runId;

          const cancelAns = yield* studio.cancelRun({ runId: r3.data.run.runId });
          assert.isFalse(cancelAns.ok);
          if (!cancelAns.ok) {
            assert.strictEqual(cancelAns.error, "storage_error");
          }
          assert.strictEqual(studio.activeRunCount(), 3);

          // Approve run 1; Run 2 MUST still dispatch before re-queued Run 3 (strict FIFO).
          yield* studio.decideApproval({
            runId: r1.data.run.runId,
            approvalId: "appr-qbusy-1",
            decision: "approved",
          });
          yield* waitForEffect(() => Effect.sync(() => studio.activeRunCount() === 0));
          assert.deepStrictEqual(dispatchedOrder, [
            r1.data.run.runId,
            r2.data.run.runId,
            r3.data.run.runId,
          ]);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "waits for dispatchSingleQueued to finish before releasing the chat slot when cancelling a starting run",
    () =>
      Effect.gen(function* () {
        const enteredTransition = yield* Deferred.make<void>();
        const releaseTransition = yield* Deferred.make<void>();
        let startingRunId: string | null = null;
        let releasedTransition = false;
        let run2DispatchedBeforeRelease = false;
        const dispatchedIds: Array<string> = [];

        const baseFake = makeFakeAdapter({ provider: "claude-code" });
        const trackingAdapter: HarnessAdapter = {
          ...baseFake,
          startRun: (input) => {
            dispatchedIds.push(input.runId);
            if (startingRunId !== null && input.runId !== startingRunId && !releasedTransition) {
              run2DispatchedBeforeRelease = true;
            }
            return baseFake.startRun(input);
          },
        };

        const harness = makeStudioHarness({
          adapters: () => [trackingAdapter],
          wrapStore: (real) => ({
            transitionRun: (scope, input) => {
              if (input.to === "starting" && startingRunId === null) {
                startingRunId = input.runId;
                return Effect.gen(function* () {
                  yield* Deferred.succeed(enteredTransition, undefined);
                  yield* Deferred.await(releaseTransition);
                  return yield* real.transitionRun(scope, input);
                });
              }
              return real.transitionRun(scope, input);
            },
          }),
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const created = yield* studio.createChat({ title: "Starting cancel slot test" });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const chatId = created.data.chatId;

          const r1 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-start-cancel-1",
            prompt: "Hold in startup",
            target: makeBaseTarget({ fakeScenario: "normal" }),
          });
          assert.isTrue(r1.ok);
          if (!r1.ok) return;

          // Wait until dispatchSingleQueued(r1) is inside transitionRun (still starting).
          yield* Deferred.await(enteredTransition);

          // Queue a 2nd run in the same chat while r1 is still starting.
          const r2 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-start-cancel-2",
            prompt: "Queued behind starting run",
            target: makeBaseTarget({ fakeScenario: "normal" }),
          });
          assert.isTrue(r2.ok);
          if (!r2.ok) return;

          // Cancel r1 while it is still starting; cancelRun must wait for dispatchSingleQueued
          // to finish and must NOT release the chat slot to r2 early.
          let cancelFinished = false;
          const cancelFiber = yield* Effect.forkChild(
            studio.cancelRun({ runId: r1.data.run.runId }).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  cancelFinished = true;
                }),
              ),
            ),
          );

          yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 40)));
          assert.isFalse(cancelFinished);
          assert.isFalse(run2DispatchedBeforeRelease);
          assert.deepStrictEqual(dispatchedIds, []);

          // Release r1's startup gate; r1 aborts cleanly, cancelRun finishes, and only then r2 runs.
          releasedTransition = true;
          yield* Deferred.succeed(releaseTransition, undefined);

          const cancelAns = yield* Fiber.join(cancelFiber);
          assert.isTrue(cancelAns.ok);
          if (cancelAns.ok) {
            assert.isTrue(cancelAns.data.cancelled);
          }

          yield* waitForEffect(() =>
            studio
              .getChatPage(chatId)
              .pipe(
                Effect.map(
                  (ans) =>
                    ans.ok &&
                    ans.data.runs.some(
                      (r) => r.runId === r1.data.run.runId && r.status === "cancelled",
                    ) &&
                    ans.data.runs.some(
                      (r) => r.runId === r2.data.run.runId && r.status === "completed",
                    ),
                ),
              ),
          );
          assert.isFalse(run2DispatchedBeforeRelease);
          assert.deepStrictEqual(dispatchedIds, [r2.data.run.runId]);
          assert.strictEqual(studio.activeRunCount(), 0);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "releases active scheduler slots and resets activeRunCount when supervisor shuts down so the session can continue",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const supervisor = yield* RunnerSupervisor;
          const created = yield* studio.createChat({ title: "Shutdown recovery chat" });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const chatId = created.data.chatId;

          const r1 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-stop-1",
            prompt: "Hold until shutdown",
            target: makeBaseTarget({
              fakeScenario: "approval_allow_and_complete",
              fakeApprovalId: "appr-stop-1",
            }),
          });
          assert.isTrue(r1.ok);
          if (!r1.ok) return;

          yield* waitForEffect(() =>
            studio.getSnapshot.pipe(
              Effect.map((s) => s.pendingApprovals.some((a) => a.approvalId === "appr-stop-1")),
            ),
          );
          const queuedRun = yield* studio.startRun({
            chatId,
            clientRequestId: "req-stop-queued",
            prompt: "Queued behind active run at shutdown",
            target: makeBaseTarget({ fakeScenario: "normal" }),
          });
          assert.isTrue(queuedRun.ok);
          if (!queuedRun.ok) return;
          assert.strictEqual(studio.activeRunCount(), 2);

          // Simulate a failed update install that ran supervisor.shutdown() before returning to the session.
          yield* supervisor.shutdown(1_000);
          assert.strictEqual(supervisor.state().phase, "stopped");

          yield* waitForEffect(() =>
            Effect.sync(
              () =>
                studio.activeRunCount() === 0 &&
                harness.invalidated.some(
                  (e) => e.stream === "scope" && e.reason === "runner_stopped",
                ),
            ),
          );
          assert.strictEqual(studio.activeRunCount(), 0);
          // Queued run MUST NOT have resurrected the stopped runner.
          assert.strictEqual(supervisor.state().phase, "stopped");
          const pageAfterStop = yield* studio.getChatPage(chatId);
          assert.isTrue(pageAfterStop.ok);
          if (!pageAfterStop.ok) return;
          assert.strictEqual(
            pageAfterStop.data.runs.find((r) => r.runId === queuedRun.data.run.runId)?.status,
            "interrupted",
          );

          // Continuing the session in the same chat MUST NOT be wedged by a ghost active slot.
          const r2 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-stop-2",
            prompt: "Continue after failed update",
            target: makeBaseTarget({ fakeScenario: "normal" }),
          });
          assert.isTrue(r2.ok);
          if (!r2.ok) return;

          yield* waitForEffect(() =>
            studio
              .getChatPage(chatId)
              .pipe(
                Effect.map(
                  (ans) =>
                    ans.ok &&
                    ans.data.runs.some(
                      (r) => r.runId === r2.data.run.runId && r.status === "completed",
                    ),
                ),
              ),
          );
          assert.strictEqual(studio.activeRunCount(), 0);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "recovers finalized assistantMessage and settledApprovals when finalizeRunInStore retries after partial failure",
    () =>
      Effect.gen(function* () {
        let failListApprovalsOnce = true;
        const harness = makeStudioHarness({
          wrapStore: (real) => ({
            listApprovals: (scope, filter) => {
              if (failListApprovalsOnce && filter?.runId !== undefined) {
                failListApprovalsOnce = false;
                return Effect.fail(
                  new StudioStoreIOError({
                    dbPath: "/tmp/test.sqlite",
                    operation: "listApprovals",
                    code: "SQLITE_BUSY",
                  }),
                );
              }
              return real.listApprovals(scope, filter);
            },
          }),
        });
        yield* Effect.gen(function* () {
          const store = yield* StudioStore;
          const chat = yield* store.createChat(scopeA, { title: "Retry finalize" });
          const started = yield* store.startRun(scopeA, {
            chatId: chat.chatId,
            clientRequestId: "req-retry-fin",
            prompt: "Hi",
            target: makeBaseTarget({ fakeScenario: "normal" }),
            origin: "studio",
          });
          yield* store.appendMessageChunk(scopeA, {
            runId: started.run.runId,
            delta: "Partial answer",
            createdAt: "2026-01-01T00:00:01.000Z",
          });
          yield* store.createApproval(scopeA, {
            approvalId: "appr-retry-fin",
            runId: started.run.runId,
            kind: "command",
            title: "Run check",
            plainSummary: "Run check",
            technicalDetails: null,
            targetPath: null,
            requestedAt: "2026-01-01T00:00:02.000Z",
          });

          const firstAttempt = yield* finalizeRunInStore(store, scopeA, {
            runId: started.run.runId,
            status: "cancelled",
            errorCode: "user_stop",
            errorMessage: null,
            finishedAt: "2026-01-01T00:00:03.000Z",
          });
          assert.strictEqual(firstAttempt.outcome, "retryable_error");

          const secondAttempt = yield* finalizeRunInStore(store, scopeA, {
            runId: started.run.runId,
            status: "cancelled",
            errorCode: "user_stop",
            errorMessage: null,
            finishedAt: "2026-01-01T00:00:04.000Z",
          });
          assert.strictEqual(secondAttempt.outcome, "committed");
          assert.strictEqual(secondAttempt.detail?.kind, "run_finished");
          if (secondAttempt.detail?.kind === "run_finished") {
            assert.isNotNull(secondAttempt.detail.assistantMessage);
            assert.strictEqual(secondAttempt.detail.assistantMessage?.content, "Partial answer");
            assert.isTrue(secondAttempt.detail.assistantMessage?.finalized);
            assert.strictEqual(secondAttempt.detail.settledApprovals.length, 1);
            assert.strictEqual(secondAttempt.detail.settledApprovals[0]?.status, "cancelled");
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "rejects traversal, absolute, and backslash attachment relativePath values while accepting valid relative paths at the IPC boundary",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const handlers = yield* makeStudioIpcHandlers;
          const created = yield* studio.createChat({ title: "IPC attachment check" });
          assert.isTrue(created.ok);
          if (!created.ok) return;

          const badPaths = [
            "../secret.txt",
            "imports/../../etc/passwd",
            "/etc/passwd",
            "imports\\sub\\file.txt",
            "C:/windows/system.ini",
            "imports/./file.txt",
          ];
          for (const [index, badPath] of badPaths.entries()) {
            const res = yield* handlers[StudioIpcChannel.startStudioRun]({
              chatId: created.data.chatId,
              clientRequestId: `req-bad-${index}`,
              prompt: "Inspect attachment",
              target: makeBaseTarget({ fakeScenario: "normal" }),
              attachments: [makeAttachment(badPath)],
            });
            assert.isFalse(res.ok, `expected relativePath "${badPath}" to be rejected`);
            if (!res.ok) {
              assert.strictEqual(res.error, "invalid_request");
            }
          }

          // Positive control: a real imported attachment inside scope imports MUST be accepted.
          const directories = yield* StudioDirectories;
          const srcDir = makeTempDir("zeke-att-src-");
          const srcFile = path.join(srcDir, "file.txt");
          writeFileSync(srcFile, "hello attachment");
          const imported = yield* directories.copyAttachmentToImports(scopeA, "imp-1", srcFile);

          const validRes = yield* handlers[StudioIpcChannel.startStudioRun]({
            chatId: created.data.chatId,
            clientRequestId: "req-good-attachment",
            prompt: "Inspect valid attachment",
            target: makeBaseTarget({ fakeScenario: "normal" }),
            attachments: [imported],
          });
          assert.isTrue(validRes.ok);
          yield* waitForEffect(() => Effect.sync(() => studio.activeRunCount() === 0));
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "never re-queues or executes a cancelled queued run when finishRun succeeds before post-finish listApprovals hits SQLITE_BUSY",
    () =>
      Effect.gen(function* () {
        let targetRunId: string | null = null;
        let failListApprovalsOnce = true;
        const dispatchedRunIds: Array<string> = [];
        const baseFake = makeFakeAdapter({ provider: "claude-code" });
        const trackingAdapter: HarnessAdapter = {
          ...baseFake,
          startRun: (input) => {
            dispatchedRunIds.push(input.runId);
            return baseFake.startRun(input);
          },
        };
        const harness = makeStudioHarness({
          adapters: () => [trackingAdapter],
          wrapStore: (real) => ({
            listApprovals: (scope, filter) => {
              if (failListApprovalsOnce && targetRunId !== null && filter?.runId === targetRunId) {
                failListApprovalsOnce = false;
                return Effect.fail(
                  new StudioStoreIOError({
                    dbPath: "/tmp/test.sqlite",
                    operation: "listApprovals",
                    code: "SQLITE_BUSY",
                  }),
                );
              }
              return real.listApprovals(scope, filter);
            },
          }),
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const created = yield* studio.createChat({ title: "Partial cancel test" });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const chatId = created.data.chatId;

          const r1 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-part-cancel-1",
            prompt: "Hold slot",
            target: makeBaseTarget({
              fakeScenario: "approval_allow_and_complete",
              fakeApprovalId: "appr-part-cancel-1",
            }),
          });
          assert.isTrue(r1.ok);
          if (!r1.ok) return;
          yield* waitForEffect(() =>
            studio.getSnapshot.pipe(
              Effect.map((s) =>
                s.pendingApprovals.some((a) => a.approvalId === "appr-part-cancel-1"),
              ),
            ),
          );

          const r2 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-part-cancel-2",
            prompt: "Cancel after finishRun persists",
            target: makeBaseTarget({ fakeScenario: "normal" }),
          });
          assert.isTrue(r2.ok);
          if (!r2.ok) return;
          targetRunId = r2.data.run.runId;

          // `finishRun` persists cancelled, then `listApprovals` fails once -> must NOT re-queue.
          const cancelAns = yield* studio.cancelRun({ runId: r2.data.run.runId });
          assert.isTrue(cancelAns.ok);
          assert.strictEqual(studio.activeRunCount(), 1);

          // Approve r1 and let the chat drain; r2 MUST remain cancelled and NEVER dispatch.
          yield* studio.decideApproval({
            runId: r1.data.run.runId,
            approvalId: "appr-part-cancel-1",
            decision: "approved",
          });
          yield* waitForEffect(() => Effect.sync(() => studio.activeRunCount() === 0));

          assert.deepStrictEqual(dispatchedRunIds, [r1.data.run.runId]);
          const page = yield* studio.getChatPage(chatId);
          assert.isTrue(page.ok);
          if (!page.ok) return;
          assert.strictEqual(
            page.data.runs.find((r) => r.runId === r2.data.run.runId)?.status,
            "cancelled",
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "transmits Main-derived protectedRoots to adapters and rejects attachments outside imports/library",
    () =>
      Effect.gen(function* () {
        let observedProtectedRoots: ReadonlyArray<string> = [];
        const baseFake = makeFakeAdapter({ provider: "claude-code" });
        const inspectingAdapter: HarnessAdapter = {
          ...baseFake,
          startRun: (input) => {
            observedProtectedRoots = input.protectedRoots;
            return baseFake.startRun(input);
          },
        };
        const harness = makeStudioHarness({ adapters: () => [inspectingAdapter] });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const created = yield* studio.createChat({ title: "Protected roots test" });
          assert.isTrue(created.ok);
          if (!created.ok) return;

          // Attachment path pointing outside imports/library MUST be rejected before admission.
          const badAtt = yield* studio.startRun({
            chatId: created.data.chatId,
            clientRequestId: "req-att-outside",
            prompt: "Read other chat",
            target: makeBaseTarget({ fakeScenario: "normal" }),
            attachments: [makeAttachment("chats/other-chat/secret.txt")],
          });
          assert.isFalse(badAtt.ok);
          if (!badAtt.ok) {
            assert.strictEqual(badAtt.error, "invalid_request");
          }

          const started = yield* studio.startRun({
            chatId: created.data.chatId,
            clientRequestId: "req-prot-roots",
            prompt: "Inspect roots",
            target: makeBaseTarget({ fakeScenario: "normal" }),
          });
          assert.isTrue(started.ok);
          yield* waitForEffect(() => Effect.sync(() => studio.activeRunCount() === 0));
          assert.isTrue(observedProtectedRoots.length >= 3);
          assert.isTrue(observedProtectedRoots.some((r) => r.endsWith("imports")));
          assert.isTrue(observedProtectedRoots.some((r) => r.endsWith("library")));
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "downgrades elevated permissions to Supervised when recovering an interrupted full_access run",
    () =>
      Effect.gen(function* () {
        let recoveredPermissionMode: string | null = null;
        const baseFake = makeFakeAdapter({ provider: "claude-code" });
        const trackingAdapter: HarnessAdapter = {
          ...baseFake,
          startRun: (input) => {
            recoveredPermissionMode = input.target.options.permissionMode;
            return baseFake.startRun(input);
          },
        };
        const harness = makeStudioHarness({ adapters: () => [trackingAdapter] });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const created = yield* studio.createChat({ title: "Elevated recovery test" });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const chatId = created.data.chatId;

          const baseTarget = makeBaseTarget({ fakeScenario: "normal" });
          const started = yield* store.startRun(scopeA, {
            chatId,
            clientRequestId: "req-elev-1",
            prompt: "Originally full access",
            target: {
              ...baseTarget,
              options: { ...baseTarget.options, permissionMode: "full_access" },
            },
            origin: "studio",
          });
          yield* store.finishRun(scopeA, {
            runId: started.run.runId,
            status: "interrupted",
            errorCode: "runner_crashed",
            errorMessage: "Interrupted",
            at: "2026-01-01T00:00:05.000Z",
          });

          const recovered = yield* studio.recoverRun({
            chatId,
            runId: started.run.runId,
            mode: "continue",
            clientRequestId: "req-elev-recover",
          });
          assert.isTrue(recovered.ok);
          if (!recovered.ok) return;
          assert.strictEqual(recovered.data.run.target.options.permissionMode, "supervised");

          yield* waitForEffect(() => Effect.sync(() => studio.activeRunCount() === 0));
          assert.strictEqual(recoveredPermissionMode, "supervised");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "refuses to dispatch when durable starting transition fails and rejects non-terminal finalizeRunInStore transitions",
    () =>
      Effect.gen(function* () {
        let adapterDispatched = false;
        const baseFake = makeFakeAdapter({ provider: "claude-code" });
        const trackingAdapter: HarnessAdapter = {
          ...baseFake,
          startRun: (input) => {
            adapterDispatched = true;
            return baseFake.startRun(input);
          },
        };
        const harness = makeStudioHarness({
          adapters: () => [trackingAdapter],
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
          }),
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const created = yield* studio.createChat({ title: "Durable start check" });
          assert.isTrue(created.ok);
          if (!created.ok) return;

          const r1 = yield* studio.startRun({
            chatId: created.data.chatId,
            clientRequestId: "req-start-fail",
            prompt: "Must not dispatch",
            target: makeBaseTarget({ fakeScenario: "normal" }),
          });
          assert.isTrue(r1.ok);
          if (!r1.ok) return;

          yield* waitForEffect(() => Effect.sync(() => studio.activeRunCount() === 0));
          assert.isFalse(adapterDispatched);
          const page = yield* studio.getChatPage(created.data.chatId);
          assert.isTrue(page.ok);
          if (!page.ok) return;
          assert.strictEqual(
            page.data.runs.find((r) => r.runId === r1.data.run.runId)?.status,
            "interrupted",
          );

          // Non-terminal invalid transition (`waiting_approval -> completed`) MUST NOT emit `run_finished`.
          const r2 = yield* store.startRun(scopeA, {
            chatId: created.data.chatId,
            clientRequestId: "req-wait-appr",
            prompt: "Wait approval",
            target: makeBaseTarget({ fakeScenario: "normal" }),
            origin: "studio",
          });
          yield* store.transitionRun(scopeA, { runId: r2.run.runId, to: "running" });
          yield* store.transitionRun(scopeA, { runId: r2.run.runId, to: "waiting_approval" });

          const invalidFinal = yield* finalizeRunInStore(store, scopeA, {
            runId: r2.run.runId,
            status: "completed",
            errorCode: null,
            errorMessage: null,
            finishedAt: "2026-01-01T00:00:10.000Z",
          });
          assert.strictEqual(invalidFinal.outcome, "permanent_error");
          assert.isFalse(invalidFinal.runPersistedTerminal);
          assert.isUndefined(invalidFinal.detail);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "rejects invalid schema and unpaired-surrogate approval requests deterministically even with synchronous abort listeners",
    () =>
      Effect.gen(function* () {
        const approvalErrors: Array<string> = [];
        let runIndex = 0;
        const baseFake = makeFakeAdapter({ provider: "claude-code" });
        const badApprovalAdapter: HarnessAdapter = {
          ...baseFake,
          startRun: async (input) => {
            const idx = runIndex++;
            input.emitter.emitStarted();
            // Synchronous abort listener attempting to hijack terminal status with `cancelled`.
            input.abortSignal.addEventListener("abort", () => {
              input.emitter.emitTerminal({ status: "cancelled", errorCode: "abort_race" });
            });
            const done = (async () => {
              try {
                await input.emitter.requestApproval(
                  idx === 0
                    ? {
                        approvalId: "appr-too-long",
                        kind: "command",
                        title: "x".repeat(501),
                        plainSummary: "Invalid title exceeds schema max length",
                      }
                    : {
                        approvalId: `appr-\uD800-surrogate`,
                        kind: "command",
                        title: "Valid title",
                        plainSummary: "Approval ID has an unpaired UTF-16 surrogate",
                      },
                );
              } catch (error) {
                approvalErrors.push(error instanceof Error ? error.message : String(error));
              }
            })();
            return { cancel: async () => {}, done };
          },
        };
        const harness = makeStudioHarness({ adapters: () => [badApprovalAdapter] });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const created = yield* studio.createChat({ title: "Invalid approval check" });
          assert.isTrue(created.ok);
          if (!created.ok) return;

          for (const reqId of ["req-bad-appr-title", "req-bad-appr-surrogate"]) {
            const started = yield* studio.startRun({
              chatId: created.data.chatId,
              clientRequestId: reqId,
              prompt: "Trigger malformed approval",
              target: makeBaseTarget({ fakeScenario: "normal" }),
            });
            assert.isTrue(started.ok);
            if (!started.ok) return;

            yield* waitForEffect(() => Effect.sync(() => studio.activeRunCount() === 0));
            const page = yield* studio.getChatPage(created.data.chatId);
            assert.isTrue(page.ok);
            if (!page.ok) return;
            const failedRun = page.data.runs.find((r) => r.runId === started.data.run.runId);
            assert.strictEqual(failedRun?.status, "failed");
            assert.strictEqual(failedRun?.errorCode, "invalid_approval_request");
          }
          assert.deepStrictEqual(approvalErrors, [
            "invalid_approval_request",
            "invalid_approval_request",
          ]);
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
