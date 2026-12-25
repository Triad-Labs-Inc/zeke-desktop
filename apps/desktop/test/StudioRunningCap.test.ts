import { assert, describe, it } from "@effect/vitest";
import type { StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import { studioDbPath } from "../src/main/studio/store/studioStoreFiles.ts";
import { StudioStore, StudioStoreIOError } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeStudioIpcHandlers } from "../src/main/studio/studioIpcHandlers.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import { StudioIpcChannel } from "../src/studioIpc.ts";
import { cleanupTempDirs, makeBaseTarget, waitForEffect } from "./studioRunnerTestHelpers.ts";
import {
  makeStudioHarness,
  scopeA,
  scopeB,
  scopeOtherAccount,
} from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

const makeHarness = (options?: Parameters<typeof makeStudioHarness>[0]) =>
  makeStudioHarness({ mailboxDelays: { wakeMillis: 5, retryMillis: [5, 5] }, ...options });

/** Starts a run in a new thread; `fakeScenario` says what its agent does. */
const startThread = (name: string, fakeScenario: string, extra: Record<string, unknown> = {}) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const chat = yield* studio.createChat({ title: name });
    if (!chat.ok) return yield* Effect.die(new Error(chat.message));
    const started = yield* studio.startRun({
      chatId: chat.data.chatId,
      clientRequestId: `req-${name}`,
      prompt: name,
      target: makeBaseTarget({ fakeScenario, ...extra }),
    });
    if (!started.ok) return yield* Effect.die(new Error(started.message));
    return { chatId: chat.data.chatId, runId: started.data.run.runId };
  });

/** Wakes a new thread with a message from another one, as agents do, and gives the run it got. */
const wakeThread = (name: string, fakeScenario = "normal", scope: StudioScope = scopeA) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const store = yield* StudioStore;
    const sender = yield* store.createChat(scope, { title: `From ${name}` });
    const chat = yield* store.createChat(scope, {
      title: name,
      lastTarget: makeBaseTarget({ fakeScenario }),
    });
    yield* studio.mailbox.send(scope, {
      fromChatId: sender.chatId,
      toChatId: chat.chatId,
      kind: "message",
      body: name,
    });
    return yield* wokenRun(chat.chatId, scope);
  });

const wokenRun = (chatId: string, scope: StudioScope = scopeA) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    yield* waitForEffect(() =>
      store.listRuns(scope, chatId).pipe(Effect.map((runs) => runs.length > 0)),
    );
    const [run] = yield* store.listRuns(scope, chatId);
    assert.strictEqual(run?.origin, "delegation");
    return { chatId, runId: run?.runId ?? "" };
  });

const setMaxRunning = (maxRunningThreads: number) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const saved = yield* studio.updateSettings({ maxRunningThreads });
    assert.isTrue(saved.ok && saved.data.maxRunningThreads === maxRunningThreads);
  });

const statusOf = (runId: string, scope: StudioScope = scopeA) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    return (yield* store.getRun(scope, runId))?.status;
  });

const waitForStatus = (runId: string, status: string, scope: StudioScope = scopeA) =>
  waitForEffect(() => statusOf(runId, scope).pipe(Effect.map((now) => now === status)));

const runWaits = Effect.gen(function* () {
  const studio = yield* Studio;
  return (yield* studio.getSnapshot).runWaits;
});

describe("Threads running at once", () => {
  it.effect("takes only whole numbers from 1 to 12, and reads a damaged one as 6", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const studio = yield* Studio;
      const handlers = yield* makeStudioIpcHandlers;
      const saved = yield* studio.getSettings();
      assert.isTrue(saved.ok && saved.data.maxRunningThreads === 6);
      for (const maxRunningThreads of [0, 13, 2.5, -1, "4", null, Number.NaN]) {
        const answer = yield* handlers[StudioIpcChannel.updateStudioSettings]({
          maxRunningThreads,
        });
        assert.isFalse(answer.ok, String(maxRunningThreads));
      }
      // The store checks too, for callers that do not come through the window.
      const store = yield* StudioStore;
      const refused = yield* Effect.exit(store.updateSettings(scopeA, { maxRunningThreads: 13 }));
      assert.strictEqual(refused["_tag"], "Failure");
      for (const maxRunningThreads of [1, 12]) {
        const answer = yield* handlers[StudioIpcChannel.updateStudioSettings]({
          maxRunningThreads,
        });
        assert.isTrue(answer.ok && answer.data.maxRunningThreads === maxRunningThreads);
      }
      assert.strictEqual((yield* store.getSettings(scopeA)).maxRunningThreads, 12);

      for (const damaged of ["99", "0", '"4"', "not json"]) {
        const raw = new DatabaseSync(studioDbPath(harness.storageRoot, scopeA));
        try {
          raw
            .prepare(
              "UPDATE studio_settings SET value_json = ? WHERE setting_key = 'max_running_threads'",
            )
            .run(damaged);
        } finally {
          raw.close();
        }
        assert.strictEqual((yield* store.getSettings(scopeA)).maxRunningThreads, 6, damaged);
      }
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "starts waiting threads when raised, stops none when lowered, and says who waits",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const studio = yield* Studio;
        yield* setMaxRunning(1);
        const first = yield* startThread("first", "stall_for_cancel");
        const second = yield* startThread("second", "stall_for_cancel");
        const third = yield* startThread("third", "normal");
        yield* waitForStatus(first.runId, "running");
        assert.strictEqual(yield* statusOf(second.runId), "queued");
        assert.deepStrictEqual(yield* runWaits, { [second.runId]: "slot", [third.runId]: "slot" });

        yield* setMaxRunning(2);
        yield* waitForStatus(second.runId, "running");
        assert.deepStrictEqual(yield* runWaits, { [third.runId]: "slot" });
        const waitPatches = harness.changed
          .flatMap(({ patches }) => patches)
          .filter((patch) => patch.kind === "run_waits_changed");
        assert.deepStrictEqual(waitPatches.at(-1)?.runWaits, { [third.runId]: "slot" });
        // The number counted before the window heard of it.
        const kinds = harness.changed.flatMap(({ patches }) => patches.map(({ kind }) => kind));
        assert.isBelow(
          kinds.lastIndexOf("run_waits_changed"),
          kinds.lastIndexOf("settings_changed"),
        );

        yield* setMaxRunning(1);
        assert.strictEqual(yield* statusOf(first.runId), "running");
        assert.strictEqual(yield* statusOf(second.runId), "running");
        yield* studio.cancelRun({ runId: first.runId });
        yield* waitForStatus(first.runId, "cancelled");
        assert.strictEqual(yield* statusOf(third.runId), "queued");
        yield* studio.cancelRun({ runId: second.runId });
        yield* waitForStatus(third.runId, "completed");
        assert.deepStrictEqual(yield* runWaits, {});
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "lets another thread work while one waits for an approval, which then goes on at once",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const studio = yield* Studio;
        yield* setMaxRunning(1);
        const asking = yield* startThread("asking", "approval_allow_and_complete", {
          fakeApprovalId: "approval-1",
        });
        const working = yield* startThread("working", "stall_for_cancel");
        const last = yield* startThread("last", "normal");
        yield* waitForStatus(asking.runId, "waiting_approval");
        yield* waitForStatus(working.runId, "running");
        assert.strictEqual(yield* statusOf(last.runId), "queued");

        // `working` has the only slot, and the answered run finishes all the same.
        const decided = yield* studio.decideApproval({
          runId: asking.runId,
          approvalId: "approval-1",
          decision: "approved",
        });
        assert.isTrue(decided.ok);
        yield* waitForStatus(asking.runId, "completed");
        assert.strictEqual(yield* statusOf(working.runId), "running");
        assert.strictEqual(yield* statusOf(last.runId), "queued");
        yield* studio.cancelRun({ runId: working.runId });
        yield* waitForStatus(last.runId, "completed");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.live("frees the slot of a run that ended to wait for an answer or for its sub-thread", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const store = yield* StudioStore;
      yield* setMaxRunning(1);
      const parent = yield* startThread("parent", "normal");
      yield* waitForStatus(parent.runId, "completed");
      const question = yield* store.addThreadMessage(scopeA, {
        fromChatId: parent.chatId,
        fromRunId: parent.runId,
        toChatId: null,
        kind: "question",
        body: "Which repo is this for?",
      });
      const { chat: child, brief } = yield* store.createChildChat(scopeA, {
        parentChatId: parent.chatId,
        title: "Child",
        lastTarget: makeBaseTarget({ fakeScenario: "stall_for_cancel" }),
        brief: { body: "Look into it" },
      });
      assert.strictEqual(question.state, "pending");

      // The question is open and the sub-thread unfinished, yet the only slot is free for the child.
      const studio = yield* Studio;
      yield* studio.mailbox.saved(scopeA, [brief]);
      const childRun = yield* wokenRun(child.chatId);
      yield* waitForStatus(childRun.runId, "running");
      assert.deepStrictEqual(yield* runWaits, {});
      yield* studio.cancelRun({ runId: childRun.runId });
      yield* waitForStatus(childRun.runId, "cancelled");
      const other = yield* startThread("other", "normal");
      yield* waitForStatus(other.runId, "completed");
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("starts what the person sent before what an agent started earlier", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const studio = yield* Studio;
      yield* setMaxRunning(1);
      const busy = yield* startThread("busy", "stall_for_cancel");
      const byAgent = yield* wakeThread("work");
      const byPerson = yield* startThread("typed", "stall_for_cancel");
      yield* waitForStatus(busy.runId, "running");
      yield* studio.cancelRun({ runId: busy.runId });
      yield* waitForStatus(byPerson.runId, "running");
      assert.strictEqual(yield* statusOf(byAgent.runId), "queued");
      yield* studio.cancelRun({ runId: byPerson.runId });
      yield* waitForStatus(byAgent.runId, "completed");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("keeps the limit after a restart, and starts nothing by itself", () => {
    const before = makeHarness();
    return Effect.gen(function* () {
      const left = yield* Effect.gen(function* () {
        yield* setMaxRunning(1);
        const working = yield* startThread("working", "stall_for_cancel");
        const waiting = yield* startThread("waiting", "normal");
        yield* waitForStatus(working.runId, "running");
        return [working, waiting];
      }).pipe(Effect.provide(before.layer));

      const after = makeHarness({
        storageRoot: before.storageRoot,
        studioRoot: before.studioRoot,
      });
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        yield* studio.getSnapshot;
        for (const { runId } of left) {
          assert.strictEqual(yield* statusOf(runId), "interrupted");
        }
        const first = yield* startThread("first", "stall_for_cancel");
        const second = yield* startThread("second", "normal");
        yield* waitForStatus(first.runId, "running");
        assert.deepStrictEqual(yield* runWaits, { [second.runId]: "slot" });
        yield* studio.cancelRun({ runId: first.runId });
        yield* waitForStatus(second.runId, "completed");
      }).pipe(Effect.provide(after.layer));
    });
  });

  it.effect("sends the next message's wait after a Stop whose clean-up failed", () => {
    let failingRunId: string | null = null;
    const harness = makeHarness({
      wrapStore: (real) => ({
        listApprovals: (scope, filter) =>
          filter?.runId !== undefined && filter.runId === failingRunId
            ? Effect.fail(new StudioStoreIOError({ dbPath: "test", operation: "list_approvals" }))
            : real.listApprovals(scope, filter),
      }),
    });
    return Effect.gen(function* () {
      const studio = yield* Studio;
      yield* setMaxRunning(1);
      const busy = yield* startThread("busy", "stall_for_cancel");
      const waiting = yield* startThread("waiting", "normal");
      const next = yield* studio.startRun({
        chatId: waiting.chatId,
        clientRequestId: "req-next",
        prompt: "next",
        target: makeBaseTarget({ fakeScenario: "normal" }),
      });
      assert.isTrue(next.ok);
      if (!next.ok) return;
      failingRunId = waiting.runId;
      const stopped = yield* studio.cancelRun({ runId: waiting.runId });
      failingRunId = null;
      assert.isTrue(stopped.ok && stopped.data.cancelled);
      const told = harness.changed
        .flatMap(({ patches }) => patches)
        .findLast((patch) => patch.kind === "run_waits_changed");
      assert.deepStrictEqual(told?.runWaits, { [next.data.run.runId]: "slot" });
      yield* studio.cancelRun({ runId: busy.runId });
      yield* waitForStatus(next.data.run.runId, "completed");
    }).pipe(Effect.provide(harness.layer));
  });
});

/** Agents that work until the test ends them, whichever workspace is open in the window. */
const makeGatedHarness = () => {
  const endings = new Map<string, () => void>();
  const harness = makeHarness({
    adapters: () => [
      {
        ...makeFakeAdapter({ provider: "claude-code" }),
        startRun: async (input) => {
          input.emitter.emitStarted();
          const done = new Promise<void>((resolve) => {
            endings.set(input.runId, () => {
              input.emitter.emitTerminal({ status: "completed" });
              resolve();
            });
          });
          return { cancel: async () => endings.get(input.runId)?.(), done };
        },
      },
    ],
  });
  const end = (runId: string, scope: StudioScope) =>
    Effect.suspend(() => {
      endings.get(runId)?.();
      return waitForStatus(runId, "completed", scope);
    });
  const open = (scope: StudioScope) => harness.selectWorkspace(scope.accountId, scope.workspaceId);
  return { harness, end, open };
};

describe("a wake the person asks for again", () => {
  it.live("goes before what other agents started earlier", () => {
    const { harness, end } = makeGatedHarness();
    return Effect.gen(function* () {
      const studio = yield* Studio;
      yield* setMaxRunning(1);
      const crashed = yield* wakeThread("crashed");
      yield* waitForStatus(crashed.runId, "running");
      harness.crashRunner();
      yield* waitForStatus(crashed.runId, "interrupted");
      const busy = yield* startThread("busy", "normal");
      yield* waitForStatus(busy.runId, "running");
      const earlier = yield* wakeThread("earlier");
      const retried = yield* studio.recoverRun({
        chatId: crashed.chatId,
        runId: crashed.runId,
        mode: "retry",
        clientRequestId: "req-retry",
      });
      assert.isTrue(retried.ok && retried.data.run.origin === "delegation");
      if (!retried.ok) return;
      yield* end(busy.runId, scopeA);
      yield* waitForStatus(retried.data.run.runId, "running");
      assert.strictEqual(yield* statusOf(earlier.runId), "queued");
    }).pipe(Effect.provide(harness.layer));
  });
});

describe("Threads running at once, with several workspaces open", () => {
  it.live(
    "starts the person's message although another workspace has a higher number and more queued",
    () => {
      const { harness, end, open } = makeGatedHarness();
      return Effect.gen(function* () {
        yield* setMaxRunning(1);
        yield* open(scopeB);
        yield* setMaxRunning(2);
        const first = yield* wakeThread("1", "normal", scopeB);
        const second = yield* wakeThread("2", "normal", scopeB);
        const third = yield* wakeThread("3", "normal", scopeB);
        const fourth = yield* wakeThread("4", "normal", scopeB);
        yield* waitForStatus(second.runId, "running", scopeB);
        yield* open(scopeA);
        const mine = yield* startThread("mine", "normal");
        assert.deepStrictEqual(yield* runWaits, { [mine.runId]: "slot" });

        yield* open(scopeB);
        yield* end(first.runId, scopeB);
        yield* waitForStatus(mine.runId, "running", scopeA);
        assert.strictEqual(yield* statusOf(third.runId, scopeB), "queued");
        yield* end(second.runId, scopeB);
        yield* waitForStatus(third.runId, "running", scopeB);
        assert.strictEqual(yield* statusOf(fourth.runId, scopeB), "queued");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "goes by the number of the workspace just opened, up and down, for the runs of both",
    () => {
      const { harness, end, open } = makeGatedHarness();
      return Effect.gen(function* () {
        const studio = yield* Studio;
        yield* open(scopeB);
        yield* setMaxRunning(2);
        yield* open(scopeA);
        yield* setMaxRunning(1);
        const first = yield* startThread("first", "normal");
        const second = yield* startThread("second", "normal");
        const third = yield* startThread("third", "normal");
        const fourth = yield* startThread("fourth", "normal");
        yield* waitForStatus(first.runId, "running");
        yield* open(scopeB);
        yield* waitForStatus(second.runId, "running");

        // Down to 1: both go on, and the next waits until neither works.
        yield* open(scopeA);
        const settings = yield* studio.getSettings();
        assert.isTrue(settings.ok && settings.data.maxRunningThreads === 1);
        assert.strictEqual(yield* statusOf(first.runId), "running");
        assert.strictEqual(yield* statusOf(second.runId), "running");
        yield* end(first.runId, scopeA);
        assert.deepStrictEqual(yield* runWaits, {
          [third.runId]: "slot",
          [fourth.runId]: "slot",
        });
        assert.strictEqual(yield* statusOf(third.runId), "queued");

        // Up to 2: opening the workspace is enough.
        yield* open(scopeB);
        yield* waitForStatus(third.runId, "running");
        assert.strictEqual(yield* statusOf(fourth.runId), "queued");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "starts what another workspace has queued when one is signed out, by its last number",
    () => {
      const { harness, end, open } = makeGatedHarness();
      return Effect.gen(function* () {
        yield* setMaxRunning(1);
        const working = yield* startThread("working", "normal");
        yield* waitForStatus(working.runId, "running");
        yield* open(scopeOtherAccount);
        yield* setMaxRunning(1);
        const first = yield* startThread("first", "normal");
        const second = yield* startThread("second", "normal");
        yield* open(scopeA);
        yield* setMaxRunning(1);
        assert.strictEqual(yield* statusOf(first.runId, scopeOtherAccount), "queued");

        // Nothing is open in the window after this.
        yield* harness.signOutAccount(scopeA.accountId);
        yield* waitForStatus(first.runId, "running", scopeOtherAccount);
        assert.strictEqual(yield* statusOf(second.runId, scopeOtherAccount), "queued");
        yield* end(first.runId, scopeOtherAccount);
        yield* waitForStatus(second.runId, "running", scopeOtherAccount);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "never starts more than another workspace allows when the open one is signed out",
    () => {
      const { harness, open } = makeGatedHarness();
      return Effect.gen(function* () {
        yield* setMaxRunning(2);
        const working = [yield* startThread("one", "normal"), yield* startThread("two", "normal")];
        for (const { runId } of working) yield* waitForStatus(runId, "running");
        yield* open(scopeOtherAccount);
        yield* setMaxRunning(1);
        const first = yield* startThread("first", "normal");
        const second = yield* startThread("second", "normal");
        yield* open(scopeA);
        assert.isTrue((yield* (yield* Studio).getSettings()).ok);

        yield* harness.signOutAccount(scopeA.accountId);
        yield* waitForStatus(first.runId, "running", scopeOtherAccount);
        yield* open(scopeOtherAccount);
        assert.strictEqual(yield* statusOf(second.runId, scopeOtherAccount), "queued");
      }).pipe(Effect.provide(harness.layer));
    },
  );
});
