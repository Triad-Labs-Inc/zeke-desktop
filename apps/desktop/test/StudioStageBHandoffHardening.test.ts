import { assert, describe, it } from "@effect/vitest";
import { type RunTarget, type StudioMessage, type StudioRun } from "@zeke/shared";
import { Effect } from "effect";
import { afterEach } from "vitest";
import { StudioStore, StudioStoreIOError } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import {
  buildStudioHandoffPackage,
  maxHandoffChars,
  maxHandoffMessageChars,
} from "../src/main/studio/studioContextHandoff.ts";
import { scopeKeyOf } from "../src/main/studio/studioProjection.ts";
import { persistAndEmitHandoffReceipt } from "../src/main/studio/studioSessionHandoff.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunHandle, AdapterRunInput } from "../src/runner/HarnessAdapter.ts";
import { cleanupTempDirs, waitForEffect } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

const isoAt = (minute: number): string =>
  `2026-12-16T08:${String(minute).padStart(2, "0")}:00.000Z`;

const makeRunFixture = (runId: string, overrides: Partial<StudioRun> = {}): StudioRun => ({
  runId,
  chatId: "chat-1",
  userMessageId: `u-${runId}`,
  assistantMessageId: `a-${runId}`,
  clientRequestId: `req-${runId}`,
  requestHash: `hash-${runId}`,
  target: {
    providerInstanceId: "claude-code:default",
    provider: "claude-code",
    model: "claude-sonnet-4-6",
    options: { permissionMode: "supervised", reasoningEffort: "medium" },
  },
  origin: "studio",
  parentRunId: null,
  recoveryOfRunId: null,
  providerSessionId: "ps-claude-1",
  status: "completed",
  plan: null,
  errorCode: null,
  errorMessage: null,
  createdAt: isoAt(1),
  startedAt: isoAt(1),
  finishedAt: isoAt(2),
  suspendedAt: null,
  ...overrides,
});

const makeMsgFixture = (
  messageId: string,
  role: StudioMessage["role"],
  content: string,
  runId: string | null,
  minute = 1,
): StudioMessage => ({
  messageId,
  chatId: "chat-1",
  runId,
  role,
  content,
  attachments: [],
  finalized: true,
  createdAt: isoAt(minute),
  updatedAt: isoAt(minute),
});

const makeCustomFake = (
  provider: "claude-code" | "codex",
  models: ReadonlyArray<string>,
  handler: (input: AdapterRunInput) => Promise<void>,
) => {
  const base = makeFakeAdapter({ provider, models });
  return {
    ...base,
    startRun: async (input: AdapterRunInput): Promise<AdapterRunHandle> => {
      const done = handler(input);
      return {
        cancel: async () => {},
        done,
      };
    },
  };
};

describe("Stage B Handoff, Idempotency & Renderer Sync Hardening", () => {
  it("Greptile #1 + Astra P1-3: narrows queued full-access handoff when an intermediate same-provider run fails empty", async () => {
    const dispatchedTargets: Array<{ readonly runId: string; readonly mode: string }> = [];
    const seenPrompts: Array<string> = [];
    let releaseFirstCodex!: () => void;
    let firstCodexEntered!: () => void;
    const firstCodexEnteredPromise = new Promise<void>((r) => {
      firstCodexEntered = r;
    });
    const firstCodexReleasePromise = new Promise<void>((r) => {
      releaseFirstCodex = r;
    });
    let codexCount = 0;

    const harness = makeStudioHarness({
      adapters: () => [
        makeCustomFake("claude-code", ["claude-sonnet-4-6"], async (input) => {
          input.emitter.emitStarted();
          input.emitter.emitProviderSessionBound({
            providerSessionId: "ps-claude-1",
            nativeSessionRef: "claude-native-1",
            configDir: null,
            credentialGeneration: 0,
          });
          input.emitter.emitTextDelta("Claude supervised answer");
          input.emitter.emitTerminal({ status: "completed" });
        }),
        makeCustomFake("codex", ["gpt-5.3-codex"], async (input) => {
          codexCount += 1;
          dispatchedTargets.push({
            runId: input.runId,
            mode: input.target.options.permissionMode,
          });
          seenPrompts.push(input.prompt);
          input.emitter.emitStarted();
          if (codexCount === 1) {
            firstCodexEntered();
            await firstCodexReleasePromise;
            // Fail empty with zero assistant output/activity.
            input.emitter.emitTerminal({
              status: "failed",
              errorCode: "codex_failed_empty",
              errorMessage: "Failed before producing output",
            });
            return;
          }
          input.emitter.emitTextDelta("Codex narrowed answer");
          input.emitter.emitTerminal({ status: "completed" });
        }),
      ],
    });

    const claudeSupervised: RunTarget = {
      providerInstanceId: "claude-code:default",
      provider: "claude-code",
      model: "claude-sonnet-4-6",
      options: { permissionMode: "supervised", reasoningEffort: "medium" },
    };
    const codexSupervised: RunTarget = {
      providerInstanceId: "codex:default",
      provider: "codex",
      model: "gpt-5.3-codex",
      options: { permissionMode: "supervised", reasoningEffort: "medium" },
    };
    const codexFullAccess: RunTarget = {
      providerInstanceId: "codex:default",
      provider: "codex",
      model: "gpt-5.3-codex",
      options: { permissionMode: "full_access", reasoningEffort: "medium" },
    };

    await Effect.runPromise(
      Effect.gen(function* () {
        const studio = yield* Studio;
        const created = yield* studio.createChat({ title: "Queued ceiling" });
        assert.isTrue(created.ok);
        if (!created.ok) return;
        const chatId = created.data.chatId;

        // 1. Claude completes a supervised run.
        const r1 = yield* studio.startRun({
          chatId,
          prompt: "First supervised turn",
          target: claudeSupervised,
          clientRequestId: "req-1",
        });
        assert.isTrue(r1.ok);
        if (!r1.ok) return;
        yield* waitForEffect(() =>
          studio
            .getChatPage(chatId)
            .pipe(
              Effect.map(
                (ans) =>
                  ans.ok &&
                  ans.data.runs.find((r) => r.runId === r1.data.run.runId)?.status === "completed",
              ),
            ),
        );

        // 2. Codex #1 starts in supervised mode (holds the lane).
        const r2 = yield* studio.startRun({
          chatId,
          prompt: "Codex attempt 1",
          target: codexSupervised,
          clientRequestId: "req-2",
        });
        assert.isTrue(r2.ok);
        if (!r2.ok) return;
        yield* Effect.promise(() => firstCodexEnteredPromise);

        // 3. Codex #2 queues with full_access while Codex #1 is still running.
        const r3 = yield* studio.startRun({
          chatId,
          prompt: "Codex attempt 2",
          target: codexFullAccess,
          clientRequestId: "req-3",
        });
        assert.isTrue(r3.ok);
        if (!r3.ok) return;

        // 4. Codex #1 fails without output; Codex #2 must inherit Claude's supervised ceiling.
        releaseFirstCodex();
        yield* waitForEffect(() =>
          studio
            .getChatPage(chatId)
            .pipe(
              Effect.map(
                (ans) =>
                  ans.ok &&
                  ans.data.runs.find((r) => r.runId === r3.data.run.runId)?.status === "completed",
              ),
            ),
        );

        const dispatchedR3 = dispatchedTargets.find((entry) => entry.runId === r3.data.run.runId);
        assert.strictEqual(
          dispatchedR3?.mode,
          "supervised",
          "queued run must be narrowed to supervised at dispatch time",
        );
        const page = yield* studio.getChatPage(chatId);
        assert.isTrue(page.ok);
        if (!page.ok) return;
        const storedR3 = page.data.runs.find((r) => r.runId === r3.data.run.runId);
        assert.strictEqual(
          storedR3?.target.options.permissionMode,
          "supervised",
          "narrowed target must be durably persisted in SQLite",
        );
        const receipt = page.data.handoffReceipts[r3.data.run.runId];
        assert.isDefined(receipt);
        assert.strictEqual(receipt?.effectivePermissionMode, "supervised");
        assert.isTrue(receipt?.permissionNarrowed);
        assert.include(seenPrompts[1] ?? "", "Claude supervised answer");
      }).pipe(Effect.provide(harness.layer), Effect.scoped),
    );
  });

  it("Greptile #2: unchanged clientRequestId retry replays cleanly after admission narrowed permissions and predecessor was cancelled", async () => {
    let claudeEntered!: () => void;
    let releaseClaude!: () => void;
    const claudeEnteredPromise = new Promise<void>((r) => {
      claudeEntered = r;
    });
    const claudeReleasePromise = new Promise<void>((r) => {
      releaseClaude = r;
    });

    const harness = makeStudioHarness({
      adapters: () => [
        makeCustomFake("claude-code", ["claude-sonnet-4-6"], async (input) => {
          input.emitter.emitStarted();
          claudeEntered();
          await claudeReleasePromise;
          input.emitter.emitTerminal({ status: "cancelled" });
        }),
        makeCustomFake("codex", ["gpt-5.3-codex"], async (input) => {
          input.emitter.emitStarted();
          input.emitter.emitTextDelta("Codex done");
          input.emitter.emitTerminal({ status: "completed" });
        }),
      ],
    });

    const claudeSupervised: RunTarget = {
      providerInstanceId: "claude-code:default",
      provider: "claude-code",
      model: "claude-sonnet-4-6",
      options: { permissionMode: "supervised", reasoningEffort: "medium" },
    };
    const codexFullAccess: RunTarget = {
      providerInstanceId: "codex:default",
      provider: "codex",
      model: "gpt-5.3-codex",
      options: { permissionMode: "full_access", reasoningEffort: "medium" },
    };

    await Effect.runPromise(
      Effect.gen(function* () {
        const studio = yield* Studio;
        const created = yield* studio.createChat({ title: "Retry idempotency" });
        assert.isTrue(created.ok);
        if (!created.ok) return;
        const chatId = created.data.chatId;

        const r1 = yield* studio.startRun({
          chatId,
          prompt: "Running claude turn",
          target: claudeSupervised,
          clientRequestId: "req-claude-1",
        });
        assert.isTrue(r1.ok);
        if (!r1.ok) return;
        yield* Effect.promise(() => claudeEnteredPromise);

        // Queued Codex full_access is admitted as supervised against running Claude.
        const firstSubmit = yield* studio.startRun({
          chatId,
          prompt: "Follow up in Codex",
          target: codexFullAccess,
          clientRequestId: "req-codex-retry",
        });
        assert.isTrue(firstSubmit.ok);
        if (!firstSubmit.ok) return;
        assert.strictEqual(firstSubmit.data.run.target.options.permissionMode, "supervised");

        // Cancel Claude without output, then retry the EXACT unchanged clientRequestId payload.
        releaseClaude();
        yield* waitForEffect(() =>
          studio
            .getChatPage(chatId)
            .pipe(
              Effect.map(
                (ans) =>
                  ans.ok &&
                  ans.data.runs.find((r) => r.runId === r1.data.run.runId)?.status === "cancelled",
              ),
            ),
        );

        const retrySubmit = yield* studio.startRun({
          chatId,
          prompt: "Follow up in Codex",
          target: codexFullAccess,
          clientRequestId: "req-codex-retry",
        });
        assert.isTrue(retrySubmit.ok, "unchanged retry must replay cleanly without conflict");
        if (!retrySubmit.ok) return;
        assert.isTrue(retrySubmit.data.replayed);
        assert.strictEqual(retrySubmit.data.run.runId, firstSubmit.data.run.runId);
      }).pipe(Effect.provide(harness.layer), Effect.scoped),
    );
  });

  it("Greptile #4 + Astra P2-2: enforces strict <= maxHandoffChars and <= maxHandoffMessageChars bounds including frames & notices", () => {
    const runs: Array<StudioRun> = [];
    const messages: Array<StudioMessage> = [];
    for (let i = 1; i <= 14; i += 1) {
      const runId = `run-${i}`;
      runs.push(makeRunFixture(runId, { createdAt: isoAt(i) }));
      messages.push(
        makeMsgFixture(
          `u-${i}`,
          "user",
          `User ${i} ${"u".repeat(maxHandoffMessageChars + 500)}`,
          runId,
          i,
        ),
        makeMsgFixture(
          `a-${i}`,
          "assistant",
          `Assistant ${i} ${"a".repeat(maxHandoffMessageChars + 500)}`,
          runId,
          i,
        ),
      );
    }

    const pkg = buildStudioHandoffPackage({
      currentRunId: "run-next",
      reusableProviderSessionId: null,
      runs,
      messages,
      activitiesByRun: {},
    });

    assert.isNotNull(pkg.promptBlock);
    assert.isAtMost(
      (pkg.promptBlock ?? "").length,
      maxHandoffChars,
      `promptBlock (${(pkg.promptBlock ?? "").length}) must never exceed maxHandoffChars (${maxHandoffChars})`,
    );
    assert.isAbove(pkg.omittedMessageCount, 0);
    // Verify individual truncated message bodies never exceed maxHandoffMessageChars.
    const singleRun = [makeRunFixture("run-single", { createdAt: isoAt(1) })];
    const singleMsgs = [
      makeMsgFixture("u-s", "user", "x".repeat(maxHandoffMessageChars + 500), "run-single", 1),
    ];
    const singlePkg = buildStudioHandoffPackage({
      currentRunId: "run-next",
      reusableProviderSessionId: null,
      runs: singleRun,
      messages: singleMsgs,
      activitiesByRun: {},
    });
    assert.isNotNull(singlePkg.promptBlock);
    const xRunMatch = (singlePkg.promptBlock ?? "").match(/x+\n\[truncated\]/);
    assert.isNotNull(xRunMatch, "oversized message must be truncated with suffix");
    assert.isAtMost((xRunMatch?.[0] ?? "").length, maxHandoffMessageChars);
  });

  it("Astra P1-8: return-to-earlier-provider previews full fallback transfer, classifies runtime fallback as resume_fallback, and reports receipt save failure", async () => {
    let claudeCalls = 0;
    const harness = makeStudioHarness({
      adapters: () => [
        makeCustomFake("claude-code", ["claude-sonnet-4-6"], async (input) => {
          claudeCalls += 1;
          input.emitter.emitStarted();
          if (claudeCalls === 1) {
            input.emitter.emitProviderSessionBound({
              providerSessionId: "ps-claude-orig",
              nativeSessionRef: "claude-native-orig",
              configDir: null,
              credentialGeneration: 0,
            });
            input.emitter.emitTextDelta("Turn 1 from Claude");
            input.emitter.emitTerminal({ status: "completed" });
            return;
          }
          // Simulate runtime resume failure -> adapter falls back to fresh session.
          input.emitter.emitProviderSessionBound({
            providerSessionId: "ps-claude-fresh",
            nativeSessionRef: "claude-native-fresh",
            configDir: null,
            credentialGeneration: 0,
          });
          input.emitter.emitTextDelta("Turn 3 resumed via fallback");
          input.emitter.emitTerminal({ status: "completed" });
        }),
        makeCustomFake("codex", ["gpt-5.3-codex"], async (input) => {
          input.emitter.emitStarted();
          input.emitter.emitTextDelta("Turn 2 from Codex");
          input.emitter.emitTerminal({ status: "completed" });
        }),
      ],
    });

    const claudeTarget: RunTarget = {
      providerInstanceId: "claude-code:default",
      provider: "claude-code",
      model: "claude-sonnet-4-6",
      options: { permissionMode: "supervised", reasoningEffort: "medium" },
    };
    const codexTarget: RunTarget = {
      providerInstanceId: "codex:default",
      provider: "codex",
      model: "gpt-5.3-codex",
      options: { permissionMode: "supervised", reasoningEffort: "medium" },
    };

    await Effect.runPromise(
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const created = yield* studio.createChat({ title: "Return fallback" });
        assert.isTrue(created.ok);
        if (!created.ok) return;
        const chatId = created.data.chatId;

        // Turn 1: Claude (2 messages)
        const r1 = yield* studio.startRun({
          chatId,
          prompt: "Message 1",
          target: claudeTarget,
          clientRequestId: "ret-1",
        });
        assert.isTrue(r1.ok);
        if (!r1.ok) return;
        yield* waitForEffect(() =>
          studio
            .getChatPage(chatId)
            .pipe(
              Effect.map(
                (ans) =>
                  ans.ok &&
                  ans.data.runs.find((r) => r.runId === r1.data.run.runId)?.status === "completed",
              ),
            ),
        );

        // Turn 2: Codex (2 more messages = 4 total)
        const r2 = yield* studio.startRun({
          chatId,
          prompt: "Message 2",
          target: codexTarget,
          clientRequestId: "ret-2",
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
                  ans.data.runs.find((r) => r.runId === r2.data.run.runId)?.status === "completed",
              ),
            ),
        );

        // Preview returning to Claude MUST report worst-case fallback count (all 4 messages, not just 2 delta).
        const preview = yield* studio.previewHandoff({
          chatId,
          target: claudeTarget,
          prompt: "Message 3",
        });
        assert.isTrue(preview.ok);
        if (!preview.ok) return;
        assert.isTrue(preview.data.required);
        assert.strictEqual(preview.data.includedMessageCount, 4);

        // Turn 3: Claude falls back at runtime -> receipt MUST be `resume_fallback`.
        const r3 = yield* studio.startRun({
          chatId,
          prompt: "Message 3",
          target: claudeTarget,
          clientRequestId: "ret-3",
        });
        assert.isTrue(r3.ok);
        if (!r3.ok) return;
        yield* waitForEffect(() =>
          studio
            .getChatPage(chatId)
            .pipe(
              Effect.map(
                (ans) =>
                  ans.ok &&
                  ans.data.runs.find((r) => r.runId === r3.data.run.runId)?.status === "completed",
              ),
            ),
        );
        const r3Events = yield* store.listRunEvents(scopeA, r3.data.run.runId);
        const receiptEvents = r3Events.filter((e) => e.kind === "handoff_receipt");
        assert.strictEqual(
          receiptEvents.length,
          1,
          "runtime fallback must persist exactly one resume_fallback receipt (no stale cross_provider_handoff)",
        );
        const pageAfterR3 = yield* studio.getChatPage(chatId);
        assert.isTrue(pageAfterR3.ok);
        if (!pageAfterR3.ok) return;
        const receipt = pageAfterR3.data.handoffReceipts[r3.data.run.runId];
        assert.strictEqual(receipt?.kind, "resume_fallback");
        assert.strictEqual(receipt?.includedMessageCount, 4);
      }).pipe(Effect.provide(harness.layer), Effect.scoped),
    );

    // Receipt persistence failure must emit a visible `handoff_receipt_persist_failed` error on
    // BOTH chat and scope streams so `applyScopePatches` surfaces it in `state.notice`.
    const emittedChatErrors: Array<string> = [];
    const emittedScopeErrors: Array<string> = [];
    let appendAttempts = 0;
    await Effect.runPromise(
      persistAndEmitHandoffReceipt({
        store: {
          appendRunEvent: () => {
            appendAttempts += 1;
            return Effect.fail(
              new StudioStoreIOError({
                dbPath: "/tmp/studio.sqlite",
                operation: "appendRunEvent",
                code: "SQLITE_BUSY",
              }),
            );
          },
        },
        projection: {
          emitChatPatchesOrInvalidate: (_scope, _chatId, patches) => {
            for (const patch of patches) {
              if (patch.kind === "runner_error") {
                emittedChatErrors.push(patch.code);
              }
            }
            return Effect.void;
          },
          emitScopePatches: (_scope, patches) => {
            for (const patch of patches) {
              if (patch.kind === "runner_error") {
                emittedScopeErrors.push(patch.code);
              }
            }
            return Effect.void;
          },
        },
        knownOpenScopes: new Map([[scopeKeyOf(scopeA), scopeA]]),
        scope: scopeA,
        chatId: "chat-err",
        receipt: {
          receiptId: "rcpt-err-1",
          runId: "run-err",
          kind: "cross_provider_handoff",
          fromProvider: "claude-code",
          toProvider: "codex",
          fromModel: "claude-sonnet-4-6",
          toModel: "gpt-5.3-codex",
          previousPermissionMode: "supervised",
          effectivePermissionMode: "supervised",
          permissionNarrowed: false,
          includedMessageCount: 2,
          omittedMessageCount: 0,
          truncatedMessageCount: 0,
          includedCharCount: 40,
          omittedDetails: [],
          createdAt: isoAt(1),
        },
      }),
    );
    assert.strictEqual(appendAttempts, 4);
    assert.deepStrictEqual(emittedChatErrors, ["handoff_receipt_persist_failed"]);
    assert.deepStrictEqual(emittedScopeErrors, ["handoff_receipt_persist_failed"]);
  });
});
