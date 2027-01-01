import { assert, describe, it } from "@effect/vitest";
import type { ConnectionToolResponse } from "@zeke/shared";
import { Effect } from "effect";
import { afterEach } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunInput, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { agentNameOf, answered, makeApp, makeOutside } from "./connectionWorld.ts";
import { cleanupTempDirs, makeBaseTarget, waitForEffect } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

/** Connected apps in the whole of Studio: slots, the thread's yes, and signing out. */

afterEach(cleanupTempDirs);

const start = (name: string) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const chat = yield* studio.createChat({ title: name });
    if (!chat.ok) return yield* Effect.die(new Error(chat.message));
    const started = yield* studio.startRun({
      chatId: chat.data.chatId,
      clientRequestId: `request-${name}`,
      prompt: name,
      target: makeBaseTarget(),
    });
    if (!started.ok) return yield* Effect.die(new Error(started.message));
    return started.data.run.runId;
  });

const makeWorld = (hasApps = true) => {
  const runs: Array<AdapterRunInput> = [];
  const adapter: HarnessAdapter = {
    ...makeFakeAdapter({ provider: "claude-code" }),
    startRun: async (input) => {
      runs.push(input);
      input.emitter.emitStarted();
      return {
        cancel: async () => {},
        done: new Promise<void>((resolve) => {
          input.abortSignal.addEventListener("abort", () => resolve());
        }),
      };
    },
  };
  const outside = makeOutside();
  outside.state.apps = [makeApp("linear", { workspaceIds: [scopeA.workspaceId] })];
  const harness = makeStudioHarness({
    adapters: () => [adapter],
    ...(hasApps
      ? {
          connections: {
            ...outside.ports,
            directory: {
              ...outside.ports.directory,
              list: (accountId) =>
                Effect.succeed(accountId === scopeA.accountId ? outside.state.apps : []),
            },
          },
        }
      : {}),
  });
  const toolsOf = (runId: string) =>
    waitForEffect(() => Effect.sync(() => runs.some((run) => run.runId === runId))).pipe(
      Effect.map(() => {
        const tools = runs.find((run) => run.runId === runId)?.connectionTools;
        return tools === undefined
          ? undefined
          : {
              ...tools,
              call: (tool: string, args: unknown, signal: AbortSignal) =>
                tools.call(agentNameOf(tool), args, signal),
            };
      }),
    );
  return { harness, outside, runs, toolsOf };
};

const openQuestion = (runId: string) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const open = store.listApprovals(scopeA, { runId, pendingOnly: true });
    yield* waitForEffect(() => open.pipe(Effect.map(({ length }) => length === 1)));
    const [question] = yield* open;
    return question?.approvalId ?? "";
  });

describe("connected apps in Studio", () => {
  it.live("gives its slot to another thread while a run asks, and allows a tool for it", () => {
    const { harness, outside, runs, toolsOf } = makeWorld();
    outside.state.reply = () => answered("made");
    return Effect.gen(function* () {
      const studio = yield* Studio;
      yield* studio.updateSettings({ maxRunningThreads: 1 });
      const asking = yield* start("asking");
      const tools = yield* toolsOf(asking);
      const waiting = yield* start("waiting");
      assert.isFalse(runs.some(({ runId }) => runId === waiting));
      let response: ConnectionToolResponse | undefined;
      void tools
        ?.call("linear_create", {}, new AbortController().signal)
        .then((answer) => (response = answer));
      const approvalId = yield* openQuestion(asking);
      yield* toolsOf(waiting);
      const allowed = yield* studio.allowConnectionToolForThread({ runId: asking, approvalId });
      assert.isTrue(allowed.ok && allowed.data.isAllowedForThread);
      yield* waitForEffect(() => Effect.sync(() => response?.ok === true));
      assert.strictEqual(outside.state.allowances.length, 1);
      const again = yield* studio.allowConnectionToolForThread({ runId: asking, approvalId });
      assert.isFalse(again.ok);
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("ends the question and the call under way when the person signs out", () => {
    const { harness, outside, toolsOf } = makeWorld();
    return Effect.gen(function* () {
      const runId = yield* start("leaving");
      const tools = yield* toolsOf(runId);
      const { signal } = new AbortController();
      tools?.call("linear_create", {}, signal).catch(() => undefined);
      tools?.call("linear_find", {}, signal).catch(() => undefined);
      yield* openQuestion(runId);
      yield* waitForEffect(() => Effect.sync(() => outside.state.sent.length === 1));
      yield* harness.signOutAccount(scopeA.accountId);
      assert.isTrue(outside.state.sent[0]?.signal.aborted);
      assert.deepStrictEqual(outside.outcomes().toSorted(), ["expired", "unknown"]);
      assert.isTrue(
        Array.from(outside.state.activity.values()).every(({ finishedAt }) => finishedAt !== null),
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("has no apps, and answers so, unless they are given to it", () => {
    const { harness, toolsOf } = makeWorld(false);
    return Effect.gen(function* () {
      const studio = yield* Studio;
      const tools = yield* toolsOf(yield* start("plain"));
      const catalog = yield* Effect.promise(async () => tools?.catalog());
      assert.deepStrictEqual(catalog, { tools: [], notice: null });
      const answer = yield* Effect.promise(async () =>
        tools?.call("linear_find", {}, new AbortController().signal),
      );
      assert.isTrue(answer?.ok === false && answer.error === "unavailable");
      yield* studio.connectionsChanged(scopeA.accountId);
    }).pipe(Effect.provide(harness.layer));
  });
});
