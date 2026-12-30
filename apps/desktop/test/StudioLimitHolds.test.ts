import { assert, describe, it } from "@effect/vitest";
import type {
  RunProviderLimit,
  StudioPermissionMode,
  StudioProvider,
  StudioScope,
} from "@zeke/shared";
import { studioProviderLimitErrorCode } from "@zeke/shared/studioState";
import { readStudioReport } from "@zeke/shared/studioThreadProgress";
import { studioTalkLimits } from "@zeke/shared/studioThreadTalks";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";
import { existsSync, renameSync } from "node:fs";
import { afterEach } from "vitest";
import type {
  StudioAnswer,
  StudioProviderActionRequest,
  StudioProviderActionResult,
} from "../src/studioIpc.ts";
import { RunnerSupervisor } from "../src/main/studio/RunnerSupervisor.ts";
import {
  studioDbPath,
  StudioStore,
  StudioStoreIOError,
  type StudioStoreService,
} from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { pausedWorkErrorCode } from "../src/main/studio/studioLimitHolds.ts";
import { defaultProviderLimitTiming } from "../src/main/studio/studioProviderLimits.ts";
import { makeClaudeCodeAdapter } from "../src/runner/adapters/claudeCodeAdapter.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunInput, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { deskAt, madeDoc, plan } from "./studioDocRunDesk.ts";
import {
  cleanupTempDirs,
  makeBaseTarget,
  makeReadyClaudeDiscoveryDeps,
  makeTempDir,
  waitForEffect,
} from "./studioRunnerTestHelpers.ts";
import {
  filesRecovered,
  makeStudioHarness,
  scopeA,
  scopeB,
  scopeOtherAccount,
} from "./studioServiceTestHelpers.ts";
import { runStudioSqlForTests } from "./studioStoreTestHelpers.ts";

afterEach(cleanupTempDirs);

/**
 * Usage limits through the whole of Main, with a real store and agents the
 * test holds: a run does and says only what the test makes it.
 */
const makeAgents = () => {
  const inputs: Array<AdapterRunInput> = [];
  const settle = new Map<string, () => void>();
  /** How far the app's clock is ahead: only the test ends a wait, however slow the machine. */
  const clock = { ahead: 0 };
  const adapterFor = (provider: StudioProvider): HarnessAdapter => ({
    ...makeFakeAdapter({ provider, generateTitle: null }),
    startRun: async (input) => {
      inputs.push(input);
      input.emitter.emitStarted();
      input.emitter.emitProviderSessionBound({
        providerSessionId: input.providerSessionId ?? `session-${input.chatId}`,
        nativeSessionRef: `native-${input.chatId}`,
        configDir: null,
        credentialGeneration: 0,
      });
      input.emitter.emitPromptHandedOver();
      return {
        cancel: async () => input.emitter.emitTerminal({ status: "cancelled" }),
        done: new Promise<void>((resolve) => settle.set(input.runId, resolve)),
      };
    },
  });
  const inputOf = (runId: string): AdapterRunInput => {
    const input = inputs.find((item) => item.runId === runId);
    if (input === undefined) throw new Error(`No agent works on ${runId}`);
    return input;
  };
  return {
    adapters: (["claude-code", "codex", "antigravity", "opencode", "pi"] as const).map(adapterFor),
    inputs,
    timing: {
      ...defaultProviderLimitTiming,
      tickMillis: 20,
      retryMillis: [10, 10, 10],
      now: () => Date.now() + clock.ahead,
      elapsed: () => performance.now() + clock.ahead,
    },
    pass: (minutes: number) =>
      Effect.sync(() => {
        clock.ahead += minutes * 60_000;
      }),
    inputOf,
    modeOf: (runId: string) => inputOf(runId).target.options.permissionMode,
    startedChats: () => inputs.map(({ chatId }) => chatId),
    say: (runId: string, text: string) => inputOf(runId).emitter.emitTextDelta(text),
    finish: (runId: string) => {
      inputOf(runId).emitter.emitTerminal({ status: "completed" });
      settle.get(runId)?.();
    },
    fail: (runId: string, limit: RunProviderLimit | null, message = "It broke") => {
      inputOf(runId).emitter.emitTerminal({
        status: "failed",
        errorCode: "agent_failed",
        errorMessage: limit === null ? message : "You've hit your session limit",
        ...(limit === null ? {} : { limit }),
      });
      settle.get(runId)?.();
    },
  };
};
type Agents = ReturnType<typeof makeAgents>;

/** The provider named no time, so Studio waits a few minutes. */
const noTime: RunProviderLimit = { resetsAt: null };
const anHour = (): RunProviderLimit => ({
  resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
});
const pause = (millis: number) =>
  Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, millis)));
/** Longer than a wake, and than it takes to see that a wait is over. */
const longEnough = pause(200);

const withApp = <A, E>(
  agents: Agents,
  work: Effect.Effect<A, E, Studio | StudioStore | StudioDirectories | RunnerSupervisor>,
  options?: Parameters<typeof makeStudioHarness>[0],
) => {
  const harness = makeStudioHarness({
    adapters: () => agents.adapters,
    mailboxDelays: { wakeMillis: 5, retryMillis: [5, 5] },
    providerLimitTiming: agents.timing,
    ...options,
  });
  return Effect.gen(function* () {
    const supervisor = yield* RunnerSupervisor;
    yield* supervisor.waitUntilReady();
    yield* filesRecovered();
    return yield* work;
  }).pipe(Effect.provide(harness.layer));
};

const targetOn = (provider: StudioProvider) => ({
  ...makeBaseTarget(),
  provider,
  providerInstanceId: `${provider}:default`,
});

/** A thread another one writes to, as agents start work. */
const wakeThread = (
  name: string,
  provider: StudioProvider = "claude-code",
  scope: StudioScope = scopeA,
  permissionMode: StudioPermissionMode = "supervised",
  more: { readonly model?: string; readonly parentChatId?: string } = {},
) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const store = yield* StudioStore;
    const sender = yield* store.createChat(scope, { title: `From ${name}` });
    const usual = targetOn(provider);
    const lastTarget = { ...usual, model: more.model ?? usual.model, options: { permissionMode } };
    const { chat } =
      more.parentChatId === undefined
        ? { chat: yield* store.createChat(scope, { title: name, titleSource: "user", lastTarget }) }
        : yield* store.createChildChat(scope, {
            parentChatId: more.parentChatId,
            title: name,
            lastTarget,
            brief: { body: "Your brief" },
          });
    yield* studio.mailbox.send(scope, {
      fromChatId: sender.chatId,
      toChatId: chat.chatId,
      kind: "message",
      body: `Please do ${name}`,
    });
    yield* waitForEffect(() => runsOf(chat.chatId, scope).pipe(Effect.map((r) => r.length > 0)));
    return chat.chatId;
  });

const threadOn = (model: string) =>
  wakeThread(`on ${model}`, "claude-code", scopeA, "supervised", { model });

const runsOf = (chatId: string, scope: StudioScope = scopeA) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    return yield* store.listRuns(scope, chatId);
  });

const statusesOf = (chatId: string, scope: StudioScope = scopeA) =>
  runsOf(chatId, scope).pipe(Effect.map((runs) => runs.map(({ status }) => status)));

const waitForStatuses = (
  chatId: string,
  wanted: ReadonlyArray<string>,
  scope: StudioScope = scopeA,
) =>
  waitForEffect(() =>
    statusesOf(chatId, scope).pipe(Effect.map((now) => now.join() === wanted.join())),
  );

/** The thread's newest run, once its agent is at work on it. */
const workingRun = (agents: Agents, chatId: string, scope: StudioScope = scopeA) =>
  Effect.gen(function* () {
    yield* waitForEffect(() =>
      runsOf(chatId, scope).pipe(
        Effect.map((runs) => {
          const run = runs.at(-1);
          return run?.status === "running" && agents.inputs.some((i) => i.runId === run.runId);
        }),
      ),
    );
    return (yield* runsOf(chatId, scope)).at(-1)?.runId ?? "";
  });

const say = (
  chatId: string,
  prompt: string,
  provider: StudioProvider = "claude-code",
  permissionMode: StudioPermissionMode = "supervised",
) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const started = yield* studio.startRun({
      chatId,
      clientRequestId: `req-${prompt}`,
      prompt,
      target: { ...targetOn(provider), options: { permissionMode } },
    });
    if (!started.ok) return yield* Effect.die(new Error(started.message));
    return started.data.run.runId;
  });

const makeChat = (title: string) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const chat = yield* store.createChat(scopeA, { title, titleSource: "user" });
    return chat.chatId;
  });

const runWaits = Effect.gen(function* () {
  const studio = yield* Studio;
  return (yield* studio.getSnapshot).runWaits ?? {};
});
/** What a thread waits for, with `true` for the end the provider gave. */
const waitOf = (chatId: string) =>
  Effect.gen(function* () {
    const wait = (yield* runWaits)[(yield* runsOf(chatId)).at(-1)?.runId ?? ""];
    return typeof wait === "object"
      ? `${wait.provider}${wait.until === null ? "" : " until"}`
      : wait;
  });

/** A thread its limit cut off, and which now waits. */
const cutOffThread = (
  agents: Agents,
  name: string,
  limit: RunProviderLimit,
  provider: StudioProvider = "claude-code",
  permissionMode: StudioPermissionMode = "supervised",
) =>
  Effect.gen(function* () {
    const chatId = yield* wakeThread(name, provider, scopeA, permissionMode);
    const runId = yield* workingRun(agents, chatId);
    agents.say(runId, "Half of it is done.");
    yield* pause(20);
    agents.fail(runId, limit);
    yield* waitForStatuses(chatId, ["interrupted", "queued"]);
    return chatId;
  });

/** A thread its limit cut off right before the app closed, with nothing queued for it yet. */
const cutOffAsAppClosed = Effect.gen(function* () {
  const store = yield* StudioStore;
  const chat = yield* makeChat("Cut off");
  yield* (yield* StudioDirectories).ensureChatWorkDir(scopeA, chat);
  const { run } = yield* store.startRun(scopeA, {
    chatId: chat,
    clientRequestId: "cut-off",
    prompt: "",
    target: targetOn("claude-code"),
    origin: "delegation",
  });
  yield* store.transitionRun(scopeA, { runId: run.runId, to: "starting" });
  yield* store.finishRun(scopeA, {
    runId: run.runId,
    status: "interrupted",
    errorCode: studioProviderLimitErrorCode,
  });
  return chat;
});

describe("Usage limits while threads work", () => {
  it.live("leaves the line over a doc open while the work waits, and as it goes on", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const desk = yield* deskAt(yield* madeDoc(plan));
        const chatId = yield* wakeThread("the doc");
        const runId = yield* workingRun(agents, chatId);
        yield* desk.agentOf({ chatId, runId }).rewrite("One", "First");
        agents.say(runId, "Half of it is done.");
        yield* pause(20);
        agents.fail(runId, noTime);
        yield* waitForStatuses(chatId, ["interrupted", "queued"]);
        const isClosed = Effect.map(desk.runs, (runs) => runs[0]?.isClosed);
        assert.isFalse(yield* isClosed);
        yield* agents.pass(3);
        agents.finish(yield* workingRun(agents, chatId));
        yield* waitForStatuses(chatId, ["interrupted", "completed"]);
        assert.isFalse(yield* isClosed);
      }),
    );
  });

  it.live("goes on by itself with work a limit cut off, in the agent's own session", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const chatId = yield* cutOffThread(agents, "the report", noTime);
        assert.strictEqual(yield* waitOf(chatId), "claude-code");
        const [cutOff] = yield* runsOf(chatId);
        assert.strictEqual(cutOff?.errorCode, studioProviderLimitErrorCode);
        yield* agents.pass(3);

        const next = yield* workingRun(agents, chatId);
        const { prompt, nativeSessionRef } = agents.inputOf(next);
        assert.include(prompt, "had reached its usage limit");
        assert.include(prompt, "check what you already did");
        assert.include(prompt, "you may have read them already");
        assert.strictEqual(nativeSessionRef, `native-${chatId}`);
        agents.say(next, "And the other half.");
        agents.finish(next);
        yield* waitForStatuses(chatId, ["interrupted", "completed"]);
        yield* longEnough;
        assert.strictEqual(agents.inputs.length, 2);
        assert.deepStrictEqual(yield* runWaits, {});
      }),
    );
  });

  it.live("goes on with the access it had, unless its thread has less by then", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const parent = yield* store.createChat(scopeA, {
          title: "Parent",
          lastTarget: { ...targetOn("codex"), options: { permissionMode: "allow_edits" } },
        });
        const kept = yield* wakeThread("kept", "claude-code", scopeA, "full_access");
        const lowered = yield* wakeThread("lowered", "codex", scopeA, "full_access");
        const inside = yield* wakeThread("inside", "opencode", scopeA, "full_access", {
          parentChatId: parent.chatId,
        });
        for (const chatId of [kept, lowered, inside]) {
          const runId = yield* workingRun(agents, chatId);
          agents.say(runId, "Half of it is done.");
          agents.fail(runId, noTime);
          yield* waitForStatuses(chatId, ["interrupted", "queued"]);
        }
        // The person takes access away while it waits, and also picks another model.
        const chosen = { ...targetOn("pi"), options: { permissionMode: "supervised" as const } };
        yield* store.updateChat(scopeA, { chatId: lowered, lastTarget: chosen });
        yield* agents.pass(3);

        const goesOn = yield* workingRun(agents, kept);
        assert.strictEqual(agents.modeOf(goesOn), "full_access");
        assert.strictEqual(
          (yield* runsOf(kept)).at(-1)?.recoveryOfRunId,
          (yield* runsOf(kept))[0]?.runId,
        );
        const lower = yield* workingRun(agents, lowered);
        assert.strictEqual(agents.modeOf(lower), "supervised");
        assert.strictEqual(agents.inputOf(lower).target.provider, "codex", "never moved");
        assert.deepStrictEqual((yield* store.getChat(scopeA, lowered))?.lastTarget, chosen);
        assert.strictEqual(
          agents.modeOf(yield* workingRun(agents, inside)),
          "allow_edits",
          "no more than the thread above",
        );
      }),
    );
  });

  it.live("never restarts at once, with a model that does not say which provider it is", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        for (const [provider, model] of [
          ["opencode", "default"],
          ["pi", "default"],
          // An agent may report another provider than the model's name starts with.
          ["opencode", "zen/claude-opus"],
        ] as const) {
          const before = agents.inputs.length;
          const chatId = yield* wakeThread(`${provider} ${model}`, provider, scopeA, "supervised", {
            model,
          });
          agents.fail(yield* workingRun(agents, chatId), {
            ...noTime,
            ...(model === "default" ? {} : { model: "anthropic" }),
          });
          yield* waitForStatuses(chatId, ["interrupted", "queued"]);
          yield* longEnough;
          assert.strictEqual(agents.inputs.length, before + 1, model);
          assert.strictEqual(yield* waitOf(chatId), provider);
          yield* agents.pass(3);
          agents.finish(yield* workingRun(agents, chatId));
          yield* waitForStatuses(chatId, ["interrupted", "completed"]);
        }
      }),
    );
  });

  it.live("holds only the threads on the model a limit is about", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const [opus, opusToo] = ["claude-opus-5-6", "opus"];
        const first = yield* threadOn(opus);
        agents.fail(yield* workingRun(agents, first), { ...anHour(), model: "opus" });
        yield* waitForStatuses(first, ["interrupted", "queued"]);
        const held = yield* threadOn(opusToo);
        assert.strictEqual(yield* waitOf(held), "claude-code until");
        agents.finish(yield* workingRun(agents, yield* threadOn("claude-sonnet-5-6")));
      }),
    );
  });

  it.live("keeps the work when there is no network as a limit ends, and starts no other", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const first = yield* cutOffThread(agents, "first", noTime);
        const second = yield* wakeThread("second");
        for (let round = 1; round <= 3; round += 1) {
          yield* agents.pass(25);
          agents.fail(yield* workingRun(agents, first), null, "getaddrinfo ENOTFOUND");
          yield* waitForEffect(() =>
            statusesOf(first).pipe(
              Effect.map((now) => now.length === round + 2 && now.at(-1) === "queued"),
            ),
          );
          assert.strictEqual(yield* waitOf(second), "claude-code");
        }
        yield* agents.pass(25);
        const online = yield* workingRun(agents, first);
        assert.include(agents.inputOf(online).prompt, "had reached its usage limit");
        assert.deepStrictEqual(new Set(agents.startedChats()), new Set([first]));
        agents.finish(online);
        agents.finish(yield* workingRun(agents, second));
        yield* waitForStatuses(second, ["completed"]);
      }),
    );
  });

  it.live("keeps the work when the computer was not awake yet as a limit ended", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const studio = yield* Studio;
        const supervisor = yield* RunnerSupervisor;
        const first = yield* cutOffThread(agents, "first", noTime);
        yield* supervisor.onSuspend;
        yield* agents.pass(3);
        // Anything that looks through the queue now starts it, and the runner refuses.
        yield* studio.updateSettings({ maxRunningThreads: 5 });
        yield* waitForStatuses(first, ["interrupted", "interrupted", "queued"]);
        yield* supervisor.onResume;
        yield* agents.pass(3);
        const goesOn = yield* workingRun(agents, first);
        assert.include(agents.inputOf(goesOn).prompt, "had reached its usage limit");
        agents.finish(goesOn);
      }),
    );
  });

  it.live(
    "gives up on a thread after a few tries, and at once when only the person can help",
    () => {
      const agents = makeAgents();
      return withApp(
        agents,
        Effect.gen(function* () {
          const first = yield* cutOffThread(agents, "first", noTime);
          for (let tries = 1; tries <= 5; tries += 1) {
            yield* agents.pass(61);
            agents.fail(yield* workingRun(agents, first), null, "getaddrinfo ENOTFOUND");
            yield* waitForEffect(() =>
              runsOf(first).pipe(
                Effect.map((runs) => runs.at(-1)?.status === (tries < 5 ? "queued" : "failed")),
              ),
            );
          }
          const second = yield* wakeThread("second");
          yield* agents.pass(61);
          agents.fail(yield* workingRun(agents, second), null, "Not logged in · Please run /login");
          yield* waitForStatuses(second, ["failed"]);
        }),
      );
    },
  );

  it.live("puts paused work back when the person's message there hits the limit too", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const cutOff = yield* wakeThread("cut off", "claude-code", scopeA, "full_access");
        const first = yield* workingRun(agents, cutOff);
        agents.say(first, "Half of it is done.");
        agents.fail(first, noTime);
        yield* waitForStatuses(cutOff, ["interrupted", "queued"]);
        const waiting = yield* wakeThread("waiting");

        for (const [chatId, statuses] of [
          [cutOff, ["interrupted", "interrupted", "failed", "queued"]],
          [waiting, ["interrupted", "failed", "queued"]],
        ] as const) {
          const typed = yield* say(chatId, `Hello ${chatId}`, "claude-code", "allow_edits");
          yield* workingRun(agents, chatId);
          agents.fail(typed, noTime);
          yield* waitForStatuses(chatId, statuses);
          assert.strictEqual(yield* waitOf(chatId), "claude-code");
        }
        yield* agents.pass(3);
        const goesOn = yield* workingRun(agents, waiting);
        assert.include(agents.inputOf(goesOn).prompt, "Please do waiting");
        assert.notInclude(agents.inputOf(goesOn).prompt, "had reached its usage limit");
        agents.finish(goesOn);
        const again = yield* workingRun(agents, cutOff);
        assert.include(agents.inputOf(again).prompt, "had reached its usage limit");
        assert.strictEqual(agents.modeOf(again), "allow_edits", "what the message was sent with");
        // One that succeeds takes its place for good.
        agents.fail(again, noTime);
        yield* waitForEffect(() =>
          runsOf(cutOff).pipe(Effect.map((runs) => runs.at(-1)?.status === "queued")),
        );
        const last = yield* say(cutOff, "Leave it");
        yield* workingRun(agents, cutOff);
        agents.finish(last);
        yield* longEnough;
        yield* agents.pass(61);
        yield* longEnough;
        assert.strictEqual((yield* runsOf(cutOff)).at(-1)?.runId, last);
      }),
    );
  });

  it.live("leaves an agent's run the person asked for again to them", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const chatId = yield* makeChat("Asked again");
        const { run } = yield* store.startRun(scopeA, {
          chatId,
          clientRequestId: "interrupted",
          prompt: "",
          target: targetOn("claude-code"),
          origin: "delegation",
        });
        yield* store.transitionRun(scopeA, { runId: run.runId, to: "starting" });
        yield* store.finishRun(scopeA, {
          runId: run.runId,
          status: "interrupted",
          errorCode: "app_restarted",
        });
        const sender = yield* store.createChat(scopeA, { title: "Sender" });
        yield* store.addThreadMessage(scopeA, {
          fromChatId: sender.chatId,
          toChatId: chatId,
          kind: "message",
          body: "Some news",
        });
        const asked = yield* studio.recoverRun({
          chatId,
          runId: run.runId,
          mode: "retry",
          clientRequestId: "again",
        });
        assert.isTrue(asked.ok);
        agents.fail(yield* workingRun(agents, chatId), anHour());
        yield* waitForStatuses(chatId, ["interrupted", "failed"]);
        yield* longEnough;
        assert.strictEqual((yield* runsOf(chatId)).length, 2);
      }),
    );
  });

  it.live("reminds it of messages it may never have read", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const chatId = yield* wakeThread("the search");
        agents.fail(yield* workingRun(agents, chatId), noTime);
        yield* waitForStatuses(chatId, ["interrupted", "queued"]);
        yield* agents.pass(3);
        const { prompt } = agents.inputOf(yield* workingRun(agents, chatId));
        assert.include(prompt, "had reached its usage limit");
        assert.include(prompt, "you may have read them already");
        assert.include(prompt, "Please do the search");
        const store = yield* StudioStore;
        assert.strictEqual(
          (yield* store.listDeliveredThreadMessages(scopeA, chatId)).length,
          1,
          "delivered once",
        );
      }),
    );
  });

  it.live("holds the others without a slot, and lets them go one after another", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const studio = yield* Studio;
        yield* studio.updateSettings({ maxRunningThreads: 2 });
        const first = yield* cutOffThread(agents, "first", noTime);
        const second = yield* wakeThread("second");
        const third = yield* wakeThread("third");
        assert.strictEqual(yield* waitOf(second), "claude-code");
        assert.strictEqual(studio.activeRunCount(), 0, "closing the app ends none of them");
        const other = yield* wakeThread("on codex", "codex");
        const otherRun = yield* workingRun(agents, other);
        yield* agents.pass(3);

        const probe = yield* workingRun(agents, first);
        agents.finish(otherRun);
        yield* longEnough;
        assert.deepStrictEqual(agents.startedChats(), [first, other, first]);
        assert.strictEqual(yield* waitOf(second), "claude-code");

        agents.say(probe, "Working again");
        const secondRun = yield* workingRun(agents, second);
        yield* pause(100);
        assert.strictEqual(yield* waitOf(third), "claude-code", "second said nothing yet");
        agents.finish(secondRun);
        agents.finish(yield* workingRun(agents, third));
        agents.finish(probe);
        yield* waitForStatuses(third, ["completed"]);
        assert.deepStrictEqual(yield* runWaits, {});
      }),
    );
  });

  it.live("waits again when the limit is still there, with one try at a time", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const first = yield* cutOffThread(agents, "first", noTime);
        const second = yield* wakeThread("second");
        yield* agents.pass(3);
        agents.fail(yield* workingRun(agents, first), anHour());
        yield* waitForStatuses(first, ["interrupted", "interrupted", "queued"]);
        yield* longEnough;
        assert.deepStrictEqual(agents.startedChats(), [first, first]);
        assert.strictEqual(yield* waitOf(first), "claude-code until");
        assert.strictEqual(yield* waitOf(second), "claude-code until");
      }),
    );
  });

  it.live("lets the person's messages through, and takes one that works as the end of it", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const held = yield* cutOffThread(agents, "held", anHour());
        const other = yield* wakeThread("other");
        // The thread that was cut off has rested, so only the limit holds it.
        yield* agents.pass(2);
        const chat = yield* makeChat("Mine");
        const typed = yield* say(chat, "hello");
        yield* workingRun(agents, chat);
        yield* pause(50);
        assert.strictEqual(yield* waitOf(held), "claude-code until");
        agents.finish(typed);
        const goesOn = yield* workingRun(agents, held);
        assert.strictEqual(yield* waitOf(other), "claude-code");
        agents.finish(goesOn);
        agents.finish(yield* workingRun(agents, other));
        yield* waitForStatuses(other, ["completed"]);
      }),
    );
  });

  it.live("puts the person's message in place of the held run in its own thread", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const held = yield* cutOffThread(agents, "held", anHour());
        const typed = yield* say(held, "What did you find?");
        yield* workingRun(agents, held);
        agents.finish(typed);
        yield* waitForStatuses(held, ["interrupted", "interrupted", "completed"]);
        yield* longEnough;
        assert.strictEqual((yield* runsOf(held)).length, 3);
      }),
    );
  });

  it.live("leaves the person's own run failed, and holds what agents start after it", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const chat = yield* makeChat("Mine");
        const typed = yield* say(chat, "hello");
        yield* workingRun(agents, chat);
        agents.fail(typed, anHour());
        yield* waitForStatuses(chat, ["failed"]);
        assert.strictEqual((yield* runsOf(chat))[0]?.errorCode, "agent_failed");
        const held = yield* wakeThread("held");
        assert.strictEqual(yield* waitOf(held), "claude-code until");
        yield* longEnough;
        assert.deepStrictEqual(yield* statusesOf(chat), ["failed"]);
      }),
    );
  });

  it.live("does not go on with work that failed for another reason", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const chatId = yield* wakeThread("broken");
        agents.fail(yield* workingRun(agents, chatId), null);
        yield* waitForStatuses(chatId, ["failed"]);
        yield* longEnough;
        assert.strictEqual((yield* runsOf(chatId)).length, 1);
      }),
    );
  });

  it.live("goes now when the person asks, and only that thread", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const studio = yield* Studio;
        const first = yield* cutOffThread(agents, "first", anHour());
        const second = yield* wakeThread("second");
        const runId = (yield* runsOf(second)).at(-1)?.runId ?? "";
        const tried = yield* studio.tryHeldRunNow({ runId });
        assert.isTrue(tried.ok && tried.data.tried);
        yield* workingRun(agents, second);
        assert.strictEqual(yield* waitOf(first), "claude-code until");
        agents.fail(runId, anHour());
        yield* waitForStatuses(second, ["interrupted", "queued"]);
        assert.strictEqual(yield* waitOf(second), "claude-code until");
        const unknown = yield* studio.tryHeldRunNow({ runId: "no-such-run" });
        assert.isTrue(unknown.ok && !unknown.data.tried);
      }),
    );
  });

  it.live("keeps two limited accounts apart", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const claude = yield* cutOffThread(agents, "claude", anHour());
        const codex = yield* cutOffThread(agents, "codex", noTime, "codex");
        assert.strictEqual(yield* waitOf(claude), "claude-code until");
        assert.strictEqual(yield* waitOf(codex), "codex");
        yield* agents.pass(3);
        agents.finish(yield* workingRun(agents, codex));
        yield* waitForStatuses(codex, ["interrupted", "completed"]);
        assert.strictEqual(yield* waitOf(claude), "claude-code until");
      }),
    );
  });

  it.live("counts for every workspace, and tells each only of its own threads", () => {
    const agents = makeAgents();
    const harness = makeStudioHarness({
      adapters: () => agents.adapters,
      mailboxDelays: { wakeMillis: 5, retryMillis: [5, 5] },
      providerLimitTiming: agents.timing,
    });
    return Effect.gen(function* () {
      const studio = yield* Studio;
      const supervisor = yield* RunnerSupervisor;
      yield* supervisor.waitUntilReady();
      const inA = yield* cutOffThread(agents, "in A", anHour());
      yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
      yield* waitForEffect(() =>
        studio.getSnapshot.pipe(
          Effect.map(({ scope }) => scope?.workspaceId === scopeB.workspaceId),
        ),
      );
      const inB = yield* wakeThread("in B", "claude-code", scopeB);
      const [runInB] = yield* runsOf(inB, scopeB);
      const [, runInA] = yield* runsOf(inA);
      assert.deepStrictEqual(Object.keys(yield* runWaits), [runInB?.runId]);
      const fromB = yield* studio.tryHeldRunNow({ runId: runInA?.runId ?? "" });
      assert.isTrue(fromB.ok && !fromB.data.tried, "another workspace's run is not found");
      assert.strictEqual(agents.inputs.length, 1);
    }).pipe(Effect.provide(harness.layer));
  });
});

/** What Claude Code 2.1.358 sends for one turn, as seen with no network and at its limit. */
const claudeTurns = {
  offline: () => {
    const text =
      "API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)";
    return [
      { type: "system", subtype: "init", session_id: "native-claude" },
      { type: "system", subtype: "api_retry", attempt: 1, max_retries: 1, error: "unknown" },
      {
        type: "assistant",
        error: "server_error",
        parent_tool_use_id: null,
        message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text }] },
      },
      { type: "result", subtype: "success", is_error: true, result: text },
    ];
  },
  limited: () => [
    { type: "system", subtype: "init", session_id: "native-claude" },
    { type: "rate_limit_event", rate_limit_info: { status: "rejected" } },
    {
      type: "assistant",
      error: "rate_limit",
      parent_tool_use_id: null,
      message: { content: [{ type: "text", text: "You've hit your session limit" }] },
    },
    { type: "result", subtype: "success", is_error: true, result: "You've hit your session limit" },
  ],
  fine: () => [
    { type: "system", subtype: "init", session_id: "native-claude" },
    {
      type: "assistant",
      parent_tool_use_id: null,
      message: { content: [{ type: "text", text: "Done." }] },
    },
    { type: "result", subtype: "success", is_error: false, result: "Done." },
  ],
};

/** The real Claude Code adapter, whose CLI answers each turn as `state.turn` says. */
const makeClaude = () => {
  const state = { turn: "limited" as keyof typeof claudeTurns, turns: 0 };
  const { generateTitle: _none, ...adapter } = makeClaudeCodeAdapter({
    discoveryDeps: makeReadyClaudeDiscoveryDeps(),
    queryRunner: () => {
      state.turns += 1;
      const messages = claudeTurns[state.turn]();
      return (async function* () {
        yield* messages;
      })();
    },
  });
  return { state, adapter };
};

describe("Claude Code without a network as its limit ends", () => {
  it.live("fails no thread, and lets none start on the first one's error", () => {
    const agents = makeAgents();
    const { state, adapter } = makeClaude();
    return withApp(
      agents,
      Effect.gen(function* () {
        const claude = { model: "claude-sonnet-4-6" };
        const first = yield* wakeThread("first", "claude-code", scopeA, "supervised", claude);
        yield* waitForStatuses(first, ["interrupted", "queued"]);
        const second = yield* wakeThread("second", "claude-code", scopeA, "supervised", claude);
        state.turn = "offline";
        for (let round = 1; round <= 3; round += 1) {
          yield* agents.pass(25);
          yield* waitForEffect(() => Effect.sync(() => state.turns === round + 1));
          yield* waitForEffect(() =>
            statusesOf(first).pipe(
              Effect.map((now) => now.length === round + 2 && now.at(-1) === "queued"),
            ),
          );
          yield* longEnough;
          assert.strictEqual(state.turns, round + 1);
          assert.deepStrictEqual(yield* statusesOf(second), ["queued"]);
        }
        state.turn = "fine";
        yield* agents.pass(25);
        yield* waitForStatuses(second, ["completed"]);
        assert.strictEqual((yield* statusesOf(first)).at(-1), "completed");
        const store = yield* StudioStore;
        const said = (yield* store.listMessages(scopeA, first))
          .filter(({ role }) => role === "assistant")
          .map(({ content }) => content);
        assert.deepStrictEqual(said, ["Done."]);
      }),
      { adapters: () => [adapter] },
    );
  });
});

describe("Paused work and what the person says in its thread", () => {
  it.live("puts it back when their message fails for any reason, and drops it on Stop", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const studio = yield* Studio;
        const chatId = yield* cutOffThread(agents, "paused", anHour());
        const typed = yield* say(chatId, "Hello");
        yield* workingRun(agents, chatId);
        agents.fail(typed, null, "getaddrinfo ENOTFOUND");
        yield* waitForStatuses(chatId, ["interrupted", "interrupted", "failed", "queued"]);
        assert.strictEqual(yield* waitOf(chatId), "claude-code until");

        const stopped = yield* say(chatId, "Never mind");
        yield* workingRun(agents, chatId);
        yield* studio.cancelRun({ runId: stopped });
        yield* waitForEffect(() =>
          runsOf(chatId).pipe(Effect.map((runs) => runs.at(-1)?.status === "cancelled")),
        );
        yield* agents.pass(61);
        yield* longEnough;
        assert.strictEqual((yield* runsOf(chatId)).at(-1)?.runId, stopped);
      }),
    );
  });

  it.live("leaves it to the person when the runner went away with their message", () => {
    const agents = makeAgents();
    const harness = makeStudioHarness({
      adapters: () => agents.adapters,
      mailboxDelays: { wakeMillis: 5, retryMillis: [5, 5] },
      providerLimitTiming: agents.timing,
    });
    return Effect.gen(function* () {
      const supervisor = yield* RunnerSupervisor;
      yield* supervisor.waitUntilReady();
      const chatId = yield* cutOffThread(agents, "paused", noTime, "claude-code", "full_access");
      const typed = yield* say(chatId, "Hello", "claude-code", "full_access");
      yield* workingRun(agents, chatId);
      harness.crashRunner();
      yield* waitForStatuses(chatId, ["interrupted", "interrupted", "interrupted"]);
      yield* agents.pass(61);
      yield* longEnough;
      const last = (yield* runsOf(chatId)).at(-1);
      assert.strictEqual(last?.runId, typed, "the thread shows Continue");
      assert.notStrictEqual(last?.errorCode, "provider_limit");
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("goes on supervised when their next message, already waiting then, fails too", () => {
    const agents = makeAgents();
    const harness = makeStudioHarness({
      adapters: () => agents.adapters,
      mailboxDelays: { wakeMillis: 5, retryMillis: [5, 5] },
      providerLimitTiming: agents.timing,
    });
    return Effect.gen(function* () {
      const supervisor = yield* RunnerSupervisor;
      yield* supervisor.waitUntilReady();
      const chatId = yield* cutOffThread(agents, "paused", noTime, "claude-code", "full_access");
      yield* say(chatId, "Hello", "claude-code", "full_access");
      yield* workingRun(agents, chatId);
      const next = yield* say(chatId, "And this", "claude-code", "full_access");
      harness.crashRunner();
      yield* waitForEffect(() => Effect.sync(() => agents.inputs.some((i) => i.runId === next)));
      agents.fail(next, null, "getaddrinfo ENOTFOUND");
      yield* waitForStatuses(chatId, [
        "interrupted",
        "interrupted",
        "interrupted",
        "failed",
        "queued",
      ]);
      yield* agents.pass(3);
      assert.strictEqual(agents.modeOf(yield* workingRun(agents, chatId)), "supervised");
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("starts it with no more access than its thread has by then, held or not", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        yield* studio.updateSettings({ maxRunningThreads: 1 });
        const chatId = yield* cutOffThread(agents, "paused", noTime, "claude-code", "full_access");
        const typed = yield* say(chatId, "Hello", "claude-code", "full_access");
        yield* workingRun(agents, chatId);
        const other = yield* makeChat("Other");
        const busy = yield* say(other, "work", "codex");
        yield* agents.pass(61);
        agents.fail(typed, null, "getaddrinfo ENOTFOUND");
        yield* workingRun(agents, other);
        yield* waitForStatuses(chatId, ["interrupted", "interrupted", "failed", "queued"]);
        assert.strictEqual(yield* waitOf(chatId), "slot", "nothing else holds it");
        yield* store.updateChat(scopeA, { chatId, lastTarget: targetOn("claude-code") });
        agents.finish(busy);
        assert.strictEqual(agents.modeOf(yield* workingRun(agents, chatId)), "supervised");
      }),
    );
  });

  it.live("is over once nothing is left to tell its agent", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const limited = yield* cutOffThread(agents, "limited", noTime);
        const writer = yield* makeChat("Writer");
        const writing = yield* say(writer, "Write to it", "codex");
        const { chatId } = yield* (yield* StudioStore).createChat(scopeA, {
          title: "New",
          lastTarget: targetOn("claude-code"),
        });
        yield* (yield* Studio).mailbox.send(scopeA, {
          fromChatId: writer,
          fromRunId: writing,
          toChatId: chatId,
          kind: "message",
          body: "Look at this",
        });
        yield* waitForEffect(() => waitOf(chatId).pipe(Effect.map((on) => on === "claude-code")));
        // Their run may do more than the thread that wrote, so what that wrote is refused.
        const typed = yield* say(chatId, "Hello", "claude-code", "full_access");
        yield* workingRun(agents, chatId);
        agents.fail(typed, null);
        yield* agents.pass(3);
        agents.say(yield* workingRun(agents, limited), "Going on");
        const ends = ["interrupted", "failed", "cancelled"];
        yield* waitForStatuses(chatId, ends);
        yield* agents.pass(3);
        yield* longEnough;
        assert.deepStrictEqual(yield* statusesOf(chatId), ends);
        assert.strictEqual(yield* statusOf(chatId), "failed");
      }),
    );
  });

  it.live("lets an answer through at once, like a message they type", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const chatId = yield* wakeThread("asking", "claude-code", scopeA, "allow_edits");
        const first = yield* workingRun(agents, chatId);
        const ask = (body: string) =>
          store.addThreadMessage(scopeA, {
            fromChatId: chatId,
            fromRunId: first,
            toChatId: null,
            kind: "question",
            body,
          });
        const questions = [yield* ask("Which colour?"), yield* ask("Which font?")];
        agents.say(first, "I asked.");
        agents.fail(first, anHour());
        yield* waitForStatuses(chatId, ["interrupted", "queued"]);
        const answer = (questionId: string, body: string) =>
          store
            .answerQuestionAsPerson(scopeA, { questionId, body, payload: {} })
            .pipe(Effect.flatMap((message) => studio.mailbox.saved(scopeA, [message])));

        yield* answer(questions[0]?.id ?? "", "Blue");
        const hearing = yield* workingRun(agents, chatId);
        assert.include(agents.inputOf(hearing).prompt, "Blue");
        assert.strictEqual(agents.modeOf(hearing), "allow_edits");
        agents.fail(hearing, anHour());
        // The paused work is back, and the next answer goes through as well.
        yield* waitForStatuses(chatId, ["interrupted", "interrupted", "failed", "queued"]);
        yield* answer(questions[1]?.id ?? "", "Geist");
        const again = yield* workingRun(agents, chatId);
        assert.include(agents.inputOf(again).prompt, "Geist");
        agents.finish(again);
        yield* longEnough;
        yield* agents.pass(61);
        yield* longEnough;
        assert.strictEqual((yield* runsOf(chatId)).at(-1)?.runId, again);
      }),
    );
  });
});

/** Fails the first `failures.left` tries to save a run that goes on with paused work. */
const failing = (failures: { left: number }) => ({
  wrapStore: (real: StudioStoreService): Partial<StudioStoreService> => ({
    startRun: (scope, input) =>
      input.clientRequestId.startsWith("limit:") && failures.left > 0
        ? Effect.suspend(() => {
            failures.left -= 1;
            return Effect.fail(new StudioStoreIOError({ dbPath: "test", operation: "start_run" }));
          })
        : real.startRun(scope, input),
  }),
});

describe("Paused work that cannot be queued", () => {
  it.live("is tried again", () => {
    const agents = makeAgents();
    const failures = { left: 2 };
    return withApp(
      agents,
      Effect.gen(function* () {
        yield* cutOffThread(agents, "paused", anHour());
        assert.strictEqual(failures.left, 0);
      }),
      failing(failures),
    );
  });

  it.live("asks for the person at once when its agent was disconnected meanwhile", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const studio = yield* Studio;
        const chatId = yield* cutOffThread(agents, "paused", anHour());
        // They go on there with another agent, and that fails.
        const typed = yield* say(chatId, "Hello", "codex");
        yield* workingRun(agents, chatId);
        yield* studio.triggerProviderAction({ provider: "claude-code", action: "disconnect" });
        agents.fail(typed, null);
        yield* waitForEffect(() =>
          statusOf(chatId).pipe(Effect.map((status) => status === "interrupted")),
        );
        const asking = (yield* runsOf(chatId)).at(-1);
        assert.strictEqual(asking?.errorCode, pausedWorkErrorCode);
        assert.include(asking?.errorMessage ?? "", "Connect this tool");
      }),
      // The next try would be in an hour.
      { providerLimitTiming: { ...agents.timing, retryMillis: [3_600_000, 3_600_000] } },
    );
  });

  it.live("asks for the person after a few tries, so nothing waits unseen", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const chatId = yield* wakeThread("paused");
        const runId = yield* workingRun(agents, chatId);
        const sender = yield* store.createChat(scopeA, { title: "Sender" });
        yield* studio.mailbox.send(scopeA, {
          fromChatId: sender.chatId,
          toChatId: chatId,
          kind: "message",
          body: "Some news",
        });
        agents.fail(runId, noTime);
        yield* waitForStatuses(chatId, ["interrupted", "interrupted"]);
        const last = (yield* runsOf(chatId)).at(-1);
        assert.strictEqual(last?.errorCode, pausedWorkErrorCode);
        const summary = (yield* studio.getSnapshot).chats.find(
          ({ chat }) => chat.chatId === chatId,
        );
        assert.isTrue(summary?.hasInterruptedRun);
        yield* agents.pass(61);
        yield* longEnough;
        assert.strictEqual((yield* runsOf(chatId)).length, 2);

        // They go on, and the message is read.
        const asked = yield* studio.recoverRun({
          chatId,
          runId: last?.runId ?? "",
          mode: "continue",
          clientRequestId: "go-on",
        });
        assert.isTrue(asked.ok);
        assert.include(agents.inputOf(yield* workingRun(agents, chatId)).prompt, "Some news");
      }),
      failing({ left: Number.POSITIVE_INFINITY }),
    );
  });
});

describe("Threads that wait for a usage limit and are not wanted any more", () => {
  it.live("asks for the person in one that was settled and reopened, also with a message", () => {
    const agents = makeAgents();
    const failures = { left: 1 };
    return withApp(
      agents,
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const chatId = yield* wakeThread("settled");
        agents.fail(yield* workingRun(agents, chatId), noTime);
        yield* waitForEffect(() => Effect.sync(() => failures.left === 0));
        assert.isTrue((yield* studio.archiveChat(chatId)).ok);
        yield* pause(50);
        assert.deepStrictEqual(yield* statusesOf(chatId), ["interrupted"]);
        assert.isTrue((yield* studio.reopenChat(chatId)).ok);
        const sender = yield* store.createChat(scopeA, { title: "Sender" });
        yield* studio.mailbox.send(scopeA, {
          fromChatId: sender.chatId,
          toChatId: chatId,
          kind: "message",
          body: "Some news",
        });
        yield* agents.pass(3);
        yield* longEnough;
        const [cutOff, ...since] = yield* runsOf(chatId);
        assert.deepStrictEqual(since, []);
        assert.strictEqual(cutOff?.errorCode, "chat_archived", "shown as any interrupted one");
        const continued = yield* studio.recoverRun({
          chatId,
          runId: cutOff?.runId ?? "",
          mode: "continue",
          clientRequestId: "continue",
        });
        assert.isTrue(continued.ok);
        assert.include(agents.inputOf(yield* workingRun(agents, chatId)).prompt, "Some news");
      }),
      { ...failing(failures), providerLimitTiming: { ...agents.timing, retryMillis: [30] } },
    );
  });

  it.live("does not go on with a thread that was stopped, settled or deleted", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const studio = yield* Studio;
        const stopped = yield* cutOffThread(agents, "stopped", { ...noTime });
        const settled = yield* wakeThread("settled");
        const deleted = yield* wakeThread("deleted");
        const runId = (yield* runsOf(stopped)).at(-1)?.runId ?? "";
        assert.isTrue((yield* studio.cancelRun({ runId })).ok);
        assert.isTrue((yield* studio.archiveChat(settled)).ok);
        assert.isTrue((yield* studio.deleteChat(deleted)).ok);
        yield* agents.pass(3);
        yield* longEnough;
        assert.deepStrictEqual(agents.startedChats(), [stopped]);
        assert.deepStrictEqual(yield* statusesOf(stopped), ["interrupted", "cancelled"]);
        assert.deepStrictEqual(yield* runWaits, {});
      }),
    );
  });
});

const makeDirs = () => ({
  storageRoot: makeTempDir("zeke-limits-db-"),
  studioRoot: makeTempDir("zeke-limits-root-"),
});

/** Work on Antigravity, cut off inside a thread the person wrote in, with its next run not queued yet. */
const cutOffOnAntigravity = (agents: Agents, hasFailedMessage: boolean) =>
  Effect.gen(function* () {
    const parent = yield* makeParent;
    agents.finish(
      yield* say(parent, "Hello", "codex").pipe(Effect.andThen(workingRun(agents, parent))),
    );
    const inside = yield* wakeThread("inside", "antigravity", scopeA, "supervised", {
      parentChatId: parent,
    });
    agents.fail(yield* workingRun(agents, inside), anHour());
    yield* waitForStatuses(inside, ["interrupted"]);
    if (hasFailedMessage) {
      const typed = yield* say(inside, "And this", "codex");
      yield* workingRun(agents, inside);
      agents.fail(typed, null);
      yield* waitForStatuses(inside, ["interrupted", "failed"]);
    }
    assert.strictEqual(yield* statusOf(inside), "waiting_for_usage_limit");
    return inside;
  });
/** The window, the store and what other agents are told say that it waits for the person. */
const waitsForPerson = (agents: Agents, inside: string) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const started = agents.inputs.length;
    yield* agents.pass(61);
    yield* longEnough;
    assert.strictEqual(agents.inputs.length, started);
    const summaries = (yield* studio.getSnapshot).chats;
    const shown = summaries.find(({ chat }) => chat.chatId === inside);
    assert.isTrue(shown?.hasInterruptedRun);
    assert.strictEqual(yield* statusOf(inside), "interrupted");
    assert.deepStrictEqual(yield* outcomesFrom(inside), [], "it is not over");
    return yield* statusesOf(inside);
  });
/** The next try to queue paused work is far away. */
const notQueued = (agents: Agents) => ({
  ...failing({ left: Number.POSITIVE_INFINITY }),
  providerLimitTiming: { ...agents.timing, retryMillis: [600_000 * 60] },
});

/** The app started again, with the files of the first workspace being checked until `release`. */
const whileRecovering = <A, E>(
  dirs: ReturnType<typeof makeDirs>,
  agents: Agents,
  work: (at: {
    readonly harness: ReturnType<typeof makeStudioHarness>;
    readonly control: { failures: number };
    readonly release: Effect.Effect<unknown>;
  }) => Effect.Effect<A, E, Studio | StudioStore>,
  wrapMore: (real: StudioStoreService) => Partial<StudioStoreService> = () => ({}),
) => {
  const released = Deferred.makeUnsafe<void>();
  const control = { failures: 0 };
  const harness = makeStudioHarness({
    ...dirs,
    adapters: () =>
      agents.adapters.map((adapter) => ({
        ...adapter,
        runSetupStep: async () => ({ outcome: "done" as const, message: null }),
      })),
    providerLimitTiming: agents.timing,
    wrapStore: (real) => ({
      listLibraryFiles: (scope, options) =>
        options?.limit === 500 && scope.workspaceId === scopeA.workspaceId
          ? Deferred.await(released).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  if (control.failures === 0) return real.listLibraryFiles(scope, options);
                  control.failures -= 1;
                  return Effect.die(new Error("recovery broke"));
                }),
              ),
            )
          : real.listLibraryFiles(scope, options),
      ...wrapMore(real),
    }),
  });
  return work({ harness, control, release: Deferred.succeed(released, undefined) }).pipe(
    Effect.provide(harness.layer),
  );
};

const isPending = <A, E>(fiber: Fiber.Fiber<A, E>) => fiber.pollUnsafe() === undefined;

/** A held run, and another workspace that has files to check too. */
const heldBesideAnother = (agents: Agents, other: StudioScope = scopeB) =>
  Effect.gen(function* () {
    yield* (yield* StudioDirectories).ensureChatWorkDir(other, "any");
    return yield* cutOffThread(agents, "held", anHour());
  });

/**
 * The limit of a held run ends, and `request` on its tool is asked for, while
 * both open workspaces are still being checked. The action outlives Studio.
 */
const asLimitEndsMeanwhile = <A, E>(
  after: Agents,
  dirs: ReturnType<typeof makeDirs>,
  request: StudioProviderActionRequest,
  work: (at: {
    readonly acting: Fiber.Fiber<StudioAnswer<StudioProviderActionResult>>;
    readonly release: (scope: StudioScope) => Effect.Effect<unknown>;
    readonly harness: ReturnType<typeof makeStudioHarness>;
  }) => Effect.Effect<A, E, Studio | StudioStore>,
  other: StudioScope = scopeB,
) => {
  const checked = new Map<string, Deferred.Deferred<void>>(
    [scopeA, other].map(({ workspaceId }) => [workspaceId, Deferred.makeUnsafe<void>()]),
  );
  const isChecked = ({ workspaceId }: StudioScope) => checked.get(workspaceId)!;
  return whileRecovering(
    dirs,
    after,
    ({ harness }) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        yield* studio.getSnapshot;
        yield* harness.selectWorkspace(other.accountId, other.workspaceId);
        yield* studio.getSnapshot;
        yield* harness.selectWorkspace(scopeA.accountId, scopeA.workspaceId);
        yield* after.pass(70);
        const acting = yield* Effect.forkDetach(studio.triggerProviderAction(request), {
          startImmediately: true,
        });
        // It had its turn at the lock once this, asked later, has.
        yield* studio.getSnapshot;
        return yield* work({
          acting,
          harness,
          release: (scope) => Deferred.succeed(isChecked(scope), undefined),
        });
      }),
    (real) => ({
      listLibraryFiles: (scope, options) =>
        options?.limit === 500
          ? Deferred.await(isChecked(scope)).pipe(
              Effect.andThen(real.listLibraryFiles(scope, options)),
            )
          : real.listLibraryFiles(scope, options),
    }),
  );
};

/** The limit is long over, and nothing of the thread began again. */
const staysEnded = (agents: Agents, chatId: string) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    assert.deepStrictEqual(yield* store.listHeldRuns(scopeA), []);
    yield* agents.pass(70);
    // Any run that waited is looked at with the next one that starts, and before it.
    const later = yield* wakeThread("later", "codex");
    yield* workingRun(agents, later);
    assert.deepStrictEqual(agents.startedChats(), [later]);
    assert.deepStrictEqual(yield* statusesOf(chatId), ["interrupted", "cancelled"]);
  });

describe("Usage limits across a restart", () => {
  it.live("waits for no limit once that is over, though there is no slot for it yet", () => {
    const dirs = makeDirs();
    const before = makeAgents();
    const after = makeAgents();
    return Effect.gen(function* () {
      const waiting = yield* withApp(
        before,
        Effect.gen(function* () {
          const store = yield* StudioStore;
          const studio = yield* Studio;
          yield* studio.updateSettings({ maxRunningThreads: 2 });
          const first = yield* cutOffThread(before, "first", noTime);
          const second = yield* wakeThread("second");
          const third = yield* wakeThread("third");
          const held = (yield* store.listHeldRuns(scopeA)).map(({ run }) => run.chatId);
          assert.sameMembers(held, [first, second, third]);
          yield* workingRun(before, yield* wakeThread("on codex", "codex"));
          yield* before.pass(3);
          before.say(yield* workingRun(before, first), "Working again");

          for (const chatId of [second, third]) {
            yield* waitForEffect(() => waitOf(chatId).pipe(Effect.map((on) => on === "slot")));
            yield* waitForEffect(() =>
              statusOf(chatId).pipe(Effect.map((status) => status === "working")),
            );
          }
          assert.deepStrictEqual(yield* store.listHeldRuns(scopeA), []);
          assert.strictEqual(studio.activeRunCount(), 4, "closing the app ends them all");
          return [second, third];
        }),
        dirs,
      );
      yield* withApp(
        after,
        Effect.gen(function* () {
          // Like any other that was only queued: their messages wake them again.
          for (const chatId of waiting) {
            assert.strictEqual((yield* statusesOf(chatId))[0], "interrupted");
          }
        }),
        dirs,
      );
    });
  });

  it.live.each([
    ["disconnect", true],
    ["sign_out", true],
    ["sign_out", false],
  ] as const)(
    "ends for good, by a %s while its workspace is recovered, work that waits",
    ([action, isQueued]) => {
      const dirs = makeDirs();
      const before = makeAgents();
      const after = makeAgents();
      return Effect.gen(function* () {
        const work = isQueued ? cutOffThread(before, "held", anHour()) : cutOffAsAppClosed;
        const chatId = yield* withApp(before, work, dirs);
        yield* whileRecovering(dirs, after, ({ release }) =>
          Effect.gen(function* () {
            const studio = yield* Studio;
            const ending = yield* Effect.forkChild(
              studio.triggerProviderAction({ provider: "claude-code", action }),
              { startImmediately: true },
            );
            // It had its turn at the lock once this, asked later, has.
            yield* studio.getSnapshot;
            yield* release;
            assert.isTrue((yield* Fiber.join(ending)).ok);
            yield* staysEnded(after, chatId);
          }),
        );
      });
    },
  );

  it.live(
    "ends a held run by a sign-out from another workspace, while its own is recovered",
    () => {
      const dirs = makeDirs();
      const before = makeAgents();
      const after = makeAgents();
      return Effect.gen(function* () {
        const chatId = yield* withApp(before, cutOffThread(before, "held", anHour()), dirs);
        yield* whileRecovering(dirs, after, ({ harness, release }) =>
          Effect.gen(function* () {
            const studio = yield* Studio;
            yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
            const ending = yield* Effect.forkChild(
              studio.triggerProviderAction({ provider: "claude-code", action: "sign_out" }),
              { startImmediately: true },
            );
            yield* studio.getSnapshot;
            yield* release;
            assert.isTrue((yield* Fiber.join(ending)).ok);
            yield* harness.selectWorkspace(scopeA.accountId, scopeA.workspaceId);
            yield* staysEnded(after, chatId);
          }),
        );
      });
    },
  );

  it.live.each(["disconnect", "sign_out"] as const)(
    "starts no agent of a tool once a %s of it waits for another workspace",
    (action) => {
      const dirs = makeDirs();
      const before = makeAgents();
      const after = makeAgents();
      return Effect.gen(function* () {
        const chatId = yield* withApp(before, heldBesideAnother(before), dirs);
        yield* asLimitEndsMeanwhile(
          after,
          dirs,
          { provider: "claude-code", action },
          ({ acting, release, harness }) =>
            Effect.gen(function* () {
              yield* release(scopeA);
              yield* filesRecovered(scopeA);
              // Another tool's work goes on meanwhile, and what was queued before it would be first.
              const later = yield* wakeThread("later", "codex");
              yield* workingRun(after, later);
              // Told of a change, it looks again, and it still applies.
              yield* harness.selectWorkspace(scopeA.accountId, scopeA.workspaceId);
              yield* (yield* Studio).getSnapshot;
              yield* (yield* Studio).getSnapshot;
              assert.isTrue(isPending(acting));
              assert.deepStrictEqual(after.startedChats(), [later]);
              yield* release(scopeB);
              assert.isTrue((yield* Fiber.join(acting)).ok);
              assert.deepStrictEqual(after.startedChats(), [later]);
              assert.deepStrictEqual(yield* statusesOf(chatId), ["interrupted", "cancelled"]);
            }),
        );
      });
    },
  );

  it.live.each(["refused", "interrupted"] as const)(
    "lets a tool's work go on once a sign-out that waited is %s",
    (how) => {
      const dirs = makeDirs();
      const before = makeAgents();
      const after = makeAgents();
      return Effect.gen(function* () {
        const chatId = yield* withApp(before, heldBesideAnother(before), dirs);
        const request = { provider: "claude-code", action: "sign_out" } as const;
        yield* asLimitEndsMeanwhile(
          after,
          dirs,
          how === "refused" ? { ...request, expectedScope: scopeB } : request,
          ({ acting, release }) =>
            Effect.gen(function* () {
              yield* release(scopeA);
              yield* filesRecovered(scopeA);
              assert.deepStrictEqual(after.startedChats(), []);
              if (how === "interrupted") {
                yield* Fiber.interrupt(acting);
              } else {
                yield* release(scopeB);
                assert.isFalse((yield* Fiber.join(acting)).ok);
              }
              yield* workingRun(after, chatId);
              assert.deepStrictEqual(yield* statusesOf(chatId), ["interrupted", "running"]);
            }),
        );
      });
    },
  );

  it.live.each([
    { action: "disconnect", request: { expectedScope: scopeA } },
    { action: "sign_out", request: { expectedScope: scopeA } },
    { action: "disconnect", request: {} },
    { action: "sign_out", request: {} },
  ] as const)(
    "answers a $action that waits as soon as the person goes to another workspace ($request)",
    ({ action, request }) => {
      const dirs = makeDirs();
      const before = makeAgents();
      const after = makeAgents();
      return Effect.gen(function* () {
        const chatId = yield* withApp(before, heldBesideAnother(before), dirs);
        yield* asLimitEndsMeanwhile(
          after,
          dirs,
          { provider: "claude-code", action, ...request },
          ({ acting, release, harness }) =>
            Effect.gen(function* () {
              yield* release(scopeB);
              const other = yield* wakeThread("other", "claude-code", scopeB);
              if (action === "disconnect") {
                // It is about the other workspace only, so nothing here waits for it.
                yield* workingRun(after, other, scopeB);
              } else {
                yield* workingRun(after, yield* wakeThread("on codex", "codex", scopeB), scopeB);
                assert.deepStrictEqual(yield* statusesOf(other, scopeB), ["queued"]);
              }
              assert.isTrue(isPending(acting));

              yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
              const answer = yield* Fiber.join(acting);
              assert.isTrue(!answer.ok && answer.error === "scope_mismatch");
              yield* workingRun(after, other, scopeB);
              assert.deepStrictEqual(yield* statusesOf(chatId), ["interrupted", "queued"]);

              // Back again, nothing is left of it.
              yield* harness.selectWorkspace(scopeA.accountId, scopeA.workspaceId);
              yield* release(scopeA);
              yield* workingRun(after, chatId);
              assert.deepStrictEqual(yield* statusesOf(chatId), ["interrupted", "running"]);
            }),
        );
      });
    },
  );

  it.live("answers a tool's sign-out that waits as soon as the person's account signs out", () => {
    const dirs = makeDirs();
    const before = makeAgents();
    const after = makeAgents();
    return Effect.gen(function* () {
      yield* withApp(before, heldBesideAnother(before, scopeOtherAccount), dirs);
      yield* asLimitEndsMeanwhile(
        after,
        dirs,
        { provider: "claude-code", action: "sign_out", expectedScope: scopeA },
        ({ acting, release, harness }) =>
          Effect.gen(function* () {
            yield* release(scopeA);
            yield* filesRecovered(scopeA);
            assert.isTrue(isPending(acting));
            yield* harness.beginSignOutAccount(scopeA.accountId);
            const answer = yield* Fiber.join(acting);
            assert.isTrue(!answer.ok && answer.error === "not_signed_in");
          }),
        scopeOtherAccount,
      );
    });
  });

  it.live("neither signs a tool out nor ends its runs once Studio closes instead", () => {
    const dirs = makeDirs();
    const before = makeAgents();
    const after = makeAgents();
    const next = makeAgents();
    return Effect.gen(function* () {
      const chatId = yield* withApp(before, heldBesideAnother(before), dirs);
      const acting = yield* asLimitEndsMeanwhile(
        after,
        dirs,
        { provider: "claude-code", action: "sign_out", expectedScope: scopeA },
        ({ acting: waiting }) => Effect.succeed(waiting),
      );
      const exit = yield* Fiber.await(acting);
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
      yield* withApp(
        next,
        Effect.gen(function* () {
          yield* next.pass(70);
          yield* workingRun(next, chatId);
        }),
        dirs,
      );
    });
  });

  it.live("ends a held run by a sign-out that comes right before its recovery's last step", () => {
    const dirs = makeDirs();
    const before = makeAgents();
    const after = makeAgents();
    const lockTaken = Deferred.makeUnsafe<void>();
    const letGo = Deferred.makeUnsafe<void>();
    const filesChecked = Deferred.makeUnsafe<void>();
    const at = { isBlocking: false };
    return Effect.gen(function* () {
      const chatId = yield* withApp(before, cutOffThread(before, "held", anHour()), dirs);
      yield* whileRecovering(
        dirs,
        after,
        ({ harness, release }) =>
          Effect.gen(function* () {
            const studio = yield* Studio;
            yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
            yield* filesRecovered(scopeB);
            at.isBlocking = true;
            const holding = yield* Effect.forkChild(studio.getSnapshot);
            yield* Deferred.await(lockTaken);
            const ending = yield* Effect.forkChild(
              studio.triggerProviderAction({ provider: "claude-code", action: "sign_out" }),
              { startImmediately: true },
            );
            // Now recovery ends, and its last step gets in line for the lock behind the sign-out.
            yield* release;
            yield* Deferred.await(filesChecked);
            yield* Deferred.succeed(letGo, undefined);
            yield* Fiber.join(holding);
            assert.isTrue((yield* Fiber.join(ending)).ok);
            yield* harness.selectWorkspace(scopeA.accountId, scopeA.workspaceId);
            yield* staysEnded(after, chatId);
          }),
        (real) => ({
          listPausedTalks: (scope) =>
            at.isBlocking && scope.workspaceId === scopeB.workspaceId
              ? Deferred.succeed(lockTaken, undefined).pipe(
                  Effect.andThen(Deferred.await(letGo)),
                  Effect.andThen(real.listPausedTalks(scope)),
                )
              : real.listPausedTalks(scope),
          // The last thing recovery reads: without threads it is over in the same step.
          listChats: (scope) =>
            at.isBlocking && scope.workspaceId === scopeA.workspaceId
              ? Deferred.succeed(filesChecked, undefined).pipe(Effect.as([]))
              : real.listChats(scope),
        }),
      );
    });
  });

  it.live.each(["disconnect", "sign_out"] as const)(
    "ends a held run by a %s although its workspace could not be recovered",
    (action) => {
      const dirs = makeDirs();
      const before = makeAgents();
      const after = makeAgents();
      return Effect.gen(function* () {
        const chatId = yield* withApp(before, cutOffThread(before, "held", anHour()), dirs);
        yield* whileRecovering(dirs, after, ({ control, release }) =>
          Effect.gen(function* () {
            const studio = yield* Studio;
            control.failures = 1;
            yield* release;
            yield* waitForEffect(() =>
              studio.getSnapshot.pipe(Effect.map(({ notice }) => notice !== null)),
            );
            const ended = yield* studio.triggerProviderAction({
              provider: "claude-code",
              action,
            });
            assert.isTrue(ended.ok);
            // The next thing asked for tries again, and it works.
            yield* filesRecovered(scopeA);
            yield* staysEnded(after, chatId);
          }),
        );
      });
    },
  );

  it.live("waits for no limit once the person said to try now, though there is no slot", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const studio = yield* Studio;
        yield* studio.updateSettings({ maxRunningThreads: 1 });
        const held = yield* cutOffThread(agents, "held", anHour());
        yield* workingRun(agents, yield* wakeThread("on codex", "codex"));
        yield* studio.tryHeldRunNow({ runId: (yield* runsOf(held)).at(-1)?.runId ?? "" });
        yield* waitForEffect(() => waitOf(held).pipe(Effect.map((on) => on === "slot")));
        yield* waitForEffect(() =>
          statusOf(held).pipe(Effect.map((status) => status === "working")),
        );
        assert.deepStrictEqual(yield* store.listHeldRuns(scopeA), []);
        assert.strictEqual(studio.activeRunCount(), 2);
      }),
    );
  });

  it.live(
    "waits for as long as the provider said, though the app quit before work was queued",
    () => {
      const dirs = makeDirs();
      const before = makeAgents();
      const after = makeAgents();
      return Effect.gen(function* () {
        const chatId = yield* withApp(
          before,
          Effect.gen(function* () {
            const thread = yield* wakeThread("cut off");
            before.fail(yield* workingRun(before, thread), anHour());
            yield* waitForStatuses(thread, ["interrupted"]);
            return thread;
          }),
          { ...dirs, ...notQueued(before) },
        );
        yield* withApp(
          after,
          Effect.gen(function* () {
            yield* waitForStatuses(chatId, ["interrupted", "queued"]);
            assert.strictEqual(yield* waitOf(chatId), "claude-code until");
            yield* after.pass(30);
            yield* longEnough;
            assert.deepStrictEqual(after.startedChats(), []);
            yield* after.pass(31);
            yield* workingRun(after, chatId);
          }),
          dirs,
        );
      });
    },
  );

  it.live(
    "waits for no limit that a message of the person's showed to be over before the quit",
    () => {
      const dirs = makeDirs();
      const before = makeAgents();
      const after = makeAgents();
      return Effect.gen(function* () {
        const chatId = yield* withApp(
          before,
          Effect.gen(function* () {
            const thread = yield* wakeThread("cut off");
            before.fail(yield* workingRun(before, thread), anHour());
            yield* waitForStatuses(thread, ["interrupted"]);
            const other = yield* makeChat("other");
            const typed = yield* say(other, "Does it work again?");
            yield* workingRun(before, other);
            before.say(typed, "Yes");
            before.finish(typed);
            yield* waitForStatuses(other, ["completed"]);
            return thread;
          }),
          { ...dirs, ...notQueued(before) },
        );
        yield* withApp(
          after,
          Effect.gen(function* () {
            yield* waitForStatuses(chatId, ["interrupted", "queued"]);
            assert.strictEqual(yield* waitOf(chatId), "claude-code");
            // Only its short rest is left, as for any thread after a restart.
            yield* after.pass(2);
            yield* workingRun(after, chatId);
          }),
          dirs,
        );
      });
    },
  );

  it.live(
    "still waits when a message of the person's began well and then hit the limit too",
    () => {
      const dirs = makeDirs();
      const before = makeAgents();
      const after = makeAgents();
      return Effect.gen(function* () {
        const chatId = yield* withApp(
          before,
          Effect.gen(function* () {
            const thread = yield* wakeThread("cut off");
            before.fail(yield* workingRun(before, thread), anHour());
            yield* waitForStatuses(thread, ["interrupted"]);
            const other = yield* makeChat("other");
            const typed = yield* say(other, "Does it work again?");
            yield* workingRun(before, other);
            before.say(typed, "Let me see");
            yield* pause(20);
            before.fail(typed, anHour());
            yield* waitForStatuses(other, ["failed"]);
            return thread;
          }),
          { ...dirs, ...notQueued(before) },
        );
        yield* withApp(
          after,
          Effect.gen(function* () {
            yield* waitForStatuses(chatId, ["interrupted", "queued"]);
            assert.strictEqual(yield* waitOf(chatId), "claude-code until");
          }),
          dirs,
        );
      });
    },
  );

  it.live("leaves a closed workspace alone as the limit ends, and tells it once it opens", () => {
    const agents = makeAgents();
    const harness = makeStudioHarness({
      adapters: () => agents.adapters,
      mailboxDelays: { wakeMillis: 5, retryMillis: [5, 5] },
      ...notQueued(agents),
    });
    return Effect.gen(function* () {
      const studio = yield* Studio;
      const store = yield* StudioStore;
      yield* (yield* RunnerSupervisor).waitUntilReady();
      const isOpen = ({ workspaceId }: StudioScope) =>
        waitForEffect(() =>
          studio.getSnapshot.pipe(Effect.map(({ scope }) => scope?.workspaceId === workspaceId)),
        );
      const thread = yield* wakeThread("cut off");
      const cutOff = yield* workingRun(agents, thread);
      agents.fail(cutOff, anHour());
      yield* waitForStatuses(thread, ["interrupted"]);
      assert.isDefined(yield* store.getCutOffLimit(scopeA, cutOff));

      yield* harness.selectWorkspace(scopeOtherAccount.accountId, scopeOtherAccount.workspaceId);
      yield* isOpen(scopeOtherAccount);
      yield* harness.signOutAccount(scopeA.accountId);
      // Whatever writes there now would make it again.
      const file = studioDbPath(harness.storageRoot, scopeA);
      yield* waitForEffect(() => Effect.sync(() => !existsSync(`${file}-wal`)));
      renameSync(file, `${file}.kept`);
      const chat = yield* store.createChat(scopeOtherAccount, { title: "other" });
      const typed = yield* say(chat.chatId, "Does it work again?");
      yield* workingRun(agents, chat.chatId, scopeOtherAccount);
      agents.say(typed, "Yes");
      agents.finish(typed);
      yield* waitForStatuses(chat.chatId, ["completed"], scopeOtherAccount);
      yield* longEnough;
      assert.isFalse(existsSync(file));

      renameSync(`${file}.kept`, file);
      yield* harness.signInAccount(scopeA.accountId);
      yield* harness.selectWorkspace(scopeA.accountId, scopeA.workspaceId);
      yield* isOpen(scopeA);
      yield* filesRecovered(scopeA);
      assert.isUndefined(yield* store.getCutOffLimit(scopeA, cutOff));
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("still waits, for the same reason, and then goes on one at a time", () => {
    const dirs = makeDirs();
    const before = makeAgents();
    const after = makeAgents();
    return Effect.gen(function* () {
      const [first, second] = yield* withApp(
        before,
        Effect.gen(function* () {
          return [
            yield* cutOffThread(before, "first", anHour(), "claude-code", "full_access"),
            yield* wakeThread("second", "claude-code", scopeA, "allow_edits"),
          ] as const;
        }),
        dirs,
      );
      yield* withApp(
        after,
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* statusesOf(first), ["interrupted", "queued"]);
          assert.strictEqual(yield* waitOf(first), "claude-code until");
          assert.strictEqual(yield* waitOf(second), "claude-code until");
          yield* longEnough;
          assert.strictEqual(after.inputs.length, 0);

          yield* after.pass(61);
          const goesOn = yield* workingRun(after, first);
          assert.include(after.inputOf(goesOn).prompt, "had reached its usage limit");
          assert.strictEqual(after.inputOf(goesOn).nativeSessionRef, `native-${first}`);
          yield* pause(100);
          assert.strictEqual(after.inputs.length, 1);
          after.finish(goesOn);
          const secondRun = yield* workingRun(after, second);
          const { prompt } = after.inputOf(secondRun);
          assert.strictEqual(after.modeOf(goesOn), "supervised", "nobody was asked since");
          assert.strictEqual(after.modeOf(secondRun), "allow_edits", "it never began");
          assert.include(prompt, "Please do second");
          assert.notInclude(prompt, "usage limit", "nothing of its work was cut off");
          after.finish(secondRun);
          yield* waitForStatuses(second, ["completed"]);
        }),
        dirs,
      );
    });
  });

  it.live("narrows a restored held Full access run to supervised across restart", () => {
    const dirs = makeDirs();
    const before = makeAgents();
    const after = makeAgents();
    return Effect.gen(function* () {
      const [first, heldFull] = yield* withApp(
        before,
        Effect.gen(function* () {
          return [
            yield* cutOffThread(before, "first", anHour(), "claude-code", "supervised"),
            yield* wakeThread("held-full", "claude-code", scopeA, "full_access"),
          ] as const;
        }),
        dirs,
      );
      yield* withApp(
        after,
        Effect.gen(function* () {
          yield* after.pass(61);
          const firstGo = yield* workingRun(after, first);
          after.finish(firstGo);
          const resumed = yield* workingRun(after, heldFull);
          assert.strictEqual(after.modeOf(resumed), "supervised");
          after.finish(resumed);
          yield* waitForStatuses(heldFull, ["completed"]);
        }),
        dirs,
      );
    });
  });

  it.live("still goes on when the app closed between a failed message and the next try", () => {
    const dirs = makeDirs();
    const before = makeAgents();
    const after = makeAgents();
    return Effect.gen(function* () {
      const chatId = yield* withApp(
        before,
        Effect.gen(function* () {
          const chat = yield* cutOffThread(before, "paused", noTime, "claude-code", "full_access");
          yield* pause(50);
          const typed = yield* say(chat, "Hello");
          yield* workingRun(before, chat);
          before.fail(typed, null, "getaddrinfo ENOTFOUND");
          yield* waitForStatuses(chat, ["interrupted", "interrupted", "failed"]);
          yield* pause(50);
          return chat;
        }),
        {
          ...dirs,
          wrapStore: (real) => {
            let saves = 0;
            return {
              startRun: (scope, input) =>
                input.clientRequestId.startsWith("limit:") && (saves += 1) > 1
                  ? Effect.fail(new StudioStoreIOError({ dbPath: "test", operation: "start_run" }))
                  : real.startRun(scope, input),
            };
          },
          providerLimitTiming: { ...before.timing, retryMillis: [60_000, 60_000, 60_000] },
        },
      );
      yield* withApp(
        after,
        Effect.gen(function* () {
          yield* after.pass(3);
          const goesOn = yield* workingRun(after, chatId);
          assert.include(after.inputOf(goesOn).prompt, "had reached its usage limit");
          assert.strictEqual(after.modeOf(goesOn), "supervised");
        }),
        dirs,
      );
    });
  });

  describe("on Antigravity, which goes on only with the person", () => {
    it.live.each([
      ["right after it was cut off", false],
      ["after a message there failed", true],
    ] as const)("waits for them once the app closed %s", ([, hasFailedMessage]) => {
      const dirs = makeDirs();
      const before = makeAgents();
      const after = makeAgents();
      return Effect.gen(function* () {
        const inside = yield* withApp(before, cutOffOnAntigravity(before, hasFailedMessage), {
          ...dirs,
          ...notQueued(before),
        });
        const saved = yield* withApp(after, waitsForPerson(after, inside), dirs);
        yield* withApp(
          after,
          Effect.gen(function* () {
            assert.deepStrictEqual(yield* waitsForPerson(after, inside), saved, "asked once");
            const studio = yield* Studio;
            const store = yield* StudioStore;
            // The thread above hears of it as of any that was interrupted.
            const parentChatId = (yield* store.getChat(scopeA, inside))?.parentChatId ?? "";
            const other = yield* wakeThread("other", "codex", scopeA, "supervised", {
              parentChatId,
            });
            after.finish(yield* workingRun(after, other));
            const told = yield* workingRun(after, parentChatId);
            assert.include(
              after.inputOf(told).prompt,
              '"inside" (interrupted, until the person goes on',
            );
            after.finish(told);

            const asking = (yield* runsOf(inside)).at(-1);
            const goesOn = yield* studio.recoverRun({
              chatId: inside,
              runId: asking?.runId ?? "",
              clientRequestId: "continue",
              mode: "continue",
            });
            assert.isTrue(goesOn.ok);
            after.finish(yield* workingRun(after, inside));
            yield* waitForEffect(() =>
              outcomesFrom(inside).pipe(Effect.map((all) => all.join() === "finished")),
            );
          }),
          dirs,
        );
      });
    });

    it.live("waits for them once they signed out and in again", () => {
      const agents = makeAgents();
      const harness = makeStudioHarness({
        adapters: () => agents.adapters,
        mailboxDelays: { wakeMillis: 5, retryMillis: [5, 5] },
        ...notQueued(agents),
      });
      return Effect.gen(function* () {
        yield* (yield* RunnerSupervisor).waitUntilReady();
        const inside = yield* cutOffOnAntigravity(agents, false);
        yield* harness.signOutAccount(scopeA.accountId);
        yield* harness.signInAccount(scopeA.accountId, scopeA.workspaceId);
        yield* (yield* Studio).getSnapshot;
        yield* waitsForPerson(agents, inside);
      }).pipe(Effect.provide(harness.layer));
    });
  });

  it.live("interrupts what was at work or only queued, as ever", () => {
    const dirs = makeDirs();
    const before = makeAgents();
    const after = makeAgents();
    return Effect.gen(function* () {
      const chatIds = yield* withApp(
        before,
        Effect.gen(function* () {
          const studio = yield* Studio;
          yield* studio.updateSettings({ maxRunningThreads: 1 });
          const working = yield* wakeThread("working");
          yield* workingRun(before, working);
          return [working, yield* wakeThread("queued")];
        }),
        dirs,
      );
      yield* withApp(
        after,
        Effect.gen(function* () {
          for (const chatId of chatIds) {
            assert.strictEqual((yield* statusesOf(chatId))[0], "interrupted");
          }
        }),
        dirs,
      );
    });
  });

  it.live("does not start Antigravity without the person", () => {
    const dirs = makeDirs();
    const before = makeAgents();
    const after = makeAgents();
    return Effect.gen(function* () {
      const chatId = yield* withApp(
        before,
        Effect.gen(function* () {
          const store = yield* StudioStore;
          const chat = yield* makeChat("On Antigravity");
          const typed = yield* say(chat, "hello", "antigravity");
          yield* workingRun(before, chat);
          before.finish(typed);
          yield* waitForStatuses(chat, ["completed"]);
          const sender = yield* store.createChat(scopeA, { title: "Sender" });
          const studio = yield* Studio;
          yield* studio.mailbox.send(scopeA, {
            fromChatId: sender.chatId,
            toChatId: chat,
            kind: "message",
            body: "More work",
          });
          yield* waitForStatuses(chat, ["completed", "running"]);
          before.fail(yield* workingRun(before, chat), anHour());
          yield* waitForStatuses(chat, ["completed", "interrupted", "queued"]);
          return chat;
        }),
        dirs,
      );
      yield* withApp(
        after,
        Effect.gen(function* () {
          yield* after.pass(61);
          yield* longEnough;
          assert.deepStrictEqual(yield* statusesOf(chatId), [
            "completed",
            "interrupted",
            "interrupted",
          ]);
          assert.strictEqual(after.inputs.length, 0);
        }),
        dirs,
      );
    });
  });

  it.live(
    "holds up no action on a tool when going on with a thread broke, and tries that again",
    () => {
      const dirs = makeDirs();
      const before = makeAgents();
      const after = makeAgents();
      const broke = Deferred.makeUnsafe<void>();
      const fault = { left: 0 };
      return Effect.gen(function* () {
        const chatId = yield* withApp(before, cutOffAsAppClosed, dirs);
        yield* withApp(
          after,
          Effect.gen(function* () {
            const studio = yield* Studio;
            fault.left = 1;
            yield* after.pass(2);
            yield* Deferred.await(broke);
            const ended = yield* studio.triggerProviderAction({
              provider: "codex",
              action: "disconnect",
            });
            assert.isTrue(ended.ok);
            yield* workingRun(after, chatId);
            assert.deepStrictEqual(yield* statusesOf(chatId), ["interrupted", "running"]);
          }),
          {
            ...dirs,
            wrapStore: (real) => ({
              listPendingThreadMessages: (scope, id) =>
                Effect.suspend(() => {
                  if (fault.left === 0 || id !== chatId) {
                    return real.listPendingThreadMessages(scope, id);
                  }
                  fault.left -= 1;
                  Deferred.doneUnsafe(broke, Effect.void);
                  return Effect.die(new Error("going on broke"));
                }),
            }),
          },
        );
      });
    },
  );

  it.live("goes on with work a limit cut off right before the app closed", () => {
    const dirs = makeDirs();
    const before = makeAgents();
    const after = makeAgents();
    return Effect.gen(function* () {
      const chatId = yield* withApp(before, cutOffAsAppClosed, dirs);
      yield* withApp(
        after,
        Effect.gen(function* () {
          yield* longEnough;
          assert.strictEqual(after.inputs.length, 0, "it rests first");
          yield* after.pass(2);
          const goesOn = yield* workingRun(after, chatId);
          assert.include(after.inputOf(goesOn).prompt, "had reached its usage limit");
          after.finish(goesOn);
          yield* waitForStatuses(chatId, ["interrupted", "completed"]);
        }),
        dirs,
      );
    });
  });
});

const statusOf = (chatId: string) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    return (yield* store.describeThreads(scopeA, [chatId])).get(chatId)?.status;
  });

/** How the reports a thread sent say its work ended. */
const outcomesFrom = (chatId: string) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    return (yield* store.listThreadMessages(scopeA, chatId))
      .filter(({ kind, fromChatId }) => kind === "report" && fromChatId === chatId)
      .map((report) => readStudioReport(report).outcome);
  });

/** A thread inside another, cut off and held. */
const cutOffInside = (agents: Agents, parentChatId: string, name = "inside") =>
  Effect.gen(function* () {
    const chatId = yield* wakeThread(name, "claude-code", scopeA, "supervised", { parentChatId });
    agents.fail(yield* workingRun(agents, chatId), noTime);
    yield* waitForStatuses(chatId, ["interrupted", "queued"]);
    return chatId;
  });

const makeParent = Effect.gen(function* () {
  const store = yield* StudioStore;
  const { chatId } = yield* store.createChat(scopeA, {
    title: "Parent",
    titleSource: "user",
    lastTarget: targetOn("codex"),
  });
  return chatId;
});

describe("Usage limits among threads inside threads", () => {
  it.live("keeps the parent waiting, tells it why, and reports once the work is done", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const parent = yield* makeParent;
        const held = yield* cutOffInside(agents, parent, "held");
        assert.strictEqual(yield* statusOf(held), "waiting_for_usage_limit");
        assert.deepStrictEqual(yield* outcomesFrom(held), []);

        const other = yield* wakeThread("other", "codex", scopeA, "supervised", {
          parentChatId: parent,
        });
        agents.finish(yield* workingRun(agents, other));
        const told = yield* workingRun(agents, parent);
        assert.include(
          agents.inputOf(told).prompt,
          `You still wait for 1 thread: "held" (waits for its AI account's usage limit to end`,
        );
        agents.finish(told);

        yield* agents.pass(3);
        agents.finish(yield* workingRun(agents, held));
        yield* waitForEffect(() =>
          outcomesFrom(held).pipe(Effect.map((all) => all.join() === "finished")),
        );
        assert.strictEqual(yield* statusOf(held), "done");
      }),
    );
  });

  it.live("reports no failure when only the person's message there failed", () => {
    const agents = makeAgents();
    const failures = { left: 0 };
    return withApp(
      agents,
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const studio = yield* Studio;
        const held = yield* cutOffInside(agents, yield* makeParent);
        yield* say(held, "And this?");
        const theirs = yield* workingRun(agents, held);
        failures.left = 2;
        agents.fail(theirs, null);
        yield* waitForEffect(() =>
          store.getRun(scopeA, theirs).pipe(Effect.map((run) => run?.status === "failed")),
        );
        // Also between that and the run that goes on.
        assert.strictEqual(yield* statusOf(held), "waiting_for_usage_limit");
        const shown = (yield* studio.getSnapshot).chats.find(({ chat }) => chat.chatId === held);
        assert.strictEqual(shown?.lastRunStatus, "interrupted");
        yield* agents.pass(3);
        agents.finish(yield* workingRun(agents, held));
        yield* waitForEffect(() =>
          outcomesFrom(held).pipe(Effect.map((all) => all.join() === "finished")),
        );
      }),
      failing(failures),
    );
  });

  it.live("starts nothing the person stopped, held in the queue or not queued yet", () => {
    const agents = makeAgents();
    const failures = { left: 0 };
    return withApp(
      agents,
      Effect.gen(function* () {
        const studio = yield* Studio;
        const main = yield* wakeThread("main", "claude-code");
        const run = yield* workingRun(agents, main);
        const inside = yield* wakeThread("inside", "claude-code", scopeA, "supervised", {
          parentChatId: main,
        });
        agents.fail(yield* workingRun(agents, inside), noTime);
        yield* waitForStatuses(inside, ["interrupted", "queued"]);
        failures.left = Number.POSITIVE_INFINITY;
        agents.fail(run, noTime);
        yield* waitForStatuses(main, ["interrupted"]);

        const answer = yield* studio.stopThread({ chatId: main });
        assert.deepStrictEqual(answer, { ok: true, data: { stopped: true, stoppedInside: 1 } });
        failures.left = 0;
        yield* waitForStatuses(inside, ["interrupted", "cancelled"]);
        yield* agents.pass(120);
        yield* longEnough;
        assert.strictEqual(agents.inputs.length, 2);
        assert.deepStrictEqual(yield* statusesOf(main), ["interrupted", "cancelled"]);
        assert.deepStrictEqual(
          [yield* statusOf(main), yield* statusOf(inside)],
          ["stopped", "stopped"],
        );
        // Nor does it come back when a message of theirs there fails.
        agents.fail(yield* say(main, "Hello").pipe(Effect.andThen(workingRun(agents, main))), null);
        yield* agents.pass(120);
        yield* longEnough;
        assert.strictEqual(agents.inputs.length, 3);
      }),
      {
        ...failing(failures),
        providerLimitTiming: { ...agents.timing, retryMillis: [10, 60_000] },
      },
    );
  });

  it.live.each(["a move", "Stop on “Keep going?”"] as const)(
    "waits for the person, and says so, once their Stop reaches it by %s",
    (way) => {
      const agents = makeAgents();
      const storageRoot = makeTempDir("zeke-studio-limit-kept-");
      return withApp(
        agents,
        Effect.gen(function* () {
          const store = yield* StudioStore;
          const studio = yield* Studio;
          const isMoved = way === "a move";
          const parent = yield* makeParent;
          const place = isMoved ? yield* makeParent : parent;
          const cutOff = yield* cutOffInside(agents, place);
          // Its agent had nothing yet.
          const { chat, brief } = yield* store.createChildChat(scopeA, {
            parentChatId: place,
            title: "New",
            lastTarget: targetOn("claude-code"),
            brief: { body: "Do it." },
          });
          yield* studio.mailbox.saved(scopeA, [brief]);
          const held = [cutOff, chat.chatId];
          for (const each of held) {
            yield* waitForEffect(() => waitOf(each).pipe(Effect.map((on) => on === "claude-code")));
          }

          if (isMoved) {
            agents.fail(
              yield* say(parent, "Hello", "codex").pipe(Effect.andThen(workingRun(agents, parent))),
              null,
            );
            const other = yield* wakeThread("other", "codex", scopeA, "supervised", {
              parentChatId: parent,
            });
            yield* workingRun(agents, other);
            yield* studio.stopThread({ chatId: parent });
            for (const each of held) {
              const moved = yield* studio.moveThread({ chatId: each, parentChatId: parent });
              assert.deepStrictEqual(moved, { ok: true, data: { moved: true } });
            }
          } else {
            runStudioSqlForTests(
              storageRoot,
              scopeA,
              `UPDATE thread_wakes SET runs = ${studioTalkLimits.runsInTree} WHERE runs > 0`,
            );
            const decided = yield* studio.decideTalk({
              kind: "tree",
              chatIds: [parent],
              decision: "stop",
            });
            assert.deepStrictEqual(decided, { ok: true, data: { decided: true } });
          }
          const before = agents.inputs.length;
          for (const each of held) {
            yield* waitForEffect(() =>
              statusOf(each).pipe(Effect.map((status) => status === "interrupted")),
            );
            assert.isUndefined(yield* waitOf(each));
          }
          yield* agents.pass(120);
          yield* longEnough;
          assert.strictEqual(agents.inputs.length, before);

          const wentOn = () =>
            agents.inputs.slice(before).filter((run) => held.includes(run.chatId));
          if (isMoved) {
            // More work from an agent may start one that only their Stop above it kept.
            yield* studio.mailbox.send(scopeA, {
              fromChatId: parent,
              toChatId: cutOff,
              kind: "message",
              body: "This too",
            });
            yield* waitForEffect(() => Effect.sync(() => wentOn().length === 1));
          }
          // Their word above lets both go on, the second once the first shows that the limit is over.
          yield* say(parent, "Go on", "codex");
          for (const count of [1, 2]) {
            yield* waitForEffect(() => Effect.sync(() => wentOn().length >= count));
            agents.say(wentOn()[count - 1]?.runId ?? "", "Going on");
          }
          assert.sameMembers(
            wentOn().map(({ chatId }) => chatId),
            held,
          );
        }),
        { storageRoot },
      );
    },
  );

  it.live("waits for the person once its thread was settled, also after a restart", () => {
    const dirs = {
      storageRoot: makeTempDir("zeke-studio-limit-settled-"),
      studioRoot: makeTempDir("zeke-studio-limit-settled-files-"),
    };
    const before = makeAgents();
    const after = makeAgents();
    return Effect.gen(function* () {
      const held = yield* withApp(
        before,
        Effect.gen(function* () {
          const studio = yield* Studio;
          const parent = yield* makeParent;
          const chatId = yield* wakeThread("inside", "claude-code", scopeA, "supervised", {
            parentChatId: parent,
          });
          before.fail(yield* workingRun(before, chatId), noTime);
          yield* waitForStatuses(chatId, ["interrupted"]);
          yield* studio.archiveChat(chatId);
          assert.deepStrictEqual(yield* outcomesFrom(chatId), ["settled"]);
          yield* studio.reopenChat(chatId);
          yield* before.pass(120);
          yield* longEnough;
          assert.deepStrictEqual(yield* statusesOf(chatId), ["interrupted"]);
          assert.strictEqual(yield* statusOf(chatId), "interrupted");
          return chatId;
        }),
        {
          ...dirs,
          ...failing({ left: Number.POSITIVE_INFINITY }),
          providerLimitTiming: { ...before.timing, retryMillis: [600_000 * 60] },
        },
      );
      yield* withApp(
        after,
        Effect.gen(function* () {
          yield* after.pass(120);
          yield* longEnough;
          assert.deepStrictEqual(yield* statusesOf(held), ["interrupted"]);
        }),
        dirs,
      );
    });
  });

  it.live("waits on wherever it is moved, with the access and the parent it has by then", () => {
    const agents = makeAgents();
    return withApp(
      agents,
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const studio = yield* Studio;
        const grandparent = yield* store.createChat(scopeA, {
          title: "Grandparent",
          lastTarget: { ...targetOn("codex"), options: { permissionMode: "full_access" } },
        });
        const { chat: parent } = yield* store.createChildChat(scopeA, {
          parentChatId: grandparent.chatId,
          title: "Parent",
          lastTarget: { ...targetOn("codex"), options: { permissionMode: "full_access" } },
        });
        const held = yield* wakeThread("held", "claude-code", scopeA, "full_access");
        agents.fail(yield* workingRun(agents, held), noTime);
        yield* waitForStatuses(held, ["interrupted", "queued"]);

        const moved = yield* studio.moveThread({ chatId: held, parentChatId: parent.chatId });
        assert.deepStrictEqual(moved, { ok: true, data: { moved: true } });
        assert.strictEqual(yield* statusOf(held), "waiting_for_usage_limit");
        assert.strictEqual(yield* waitOf(held), "claude-code");
        yield* store.updateChat(scopeA, {
          chatId: grandparent.chatId,
          lastTarget: { ...targetOn("codex"), options: { permissionMode: "allow_edits" } },
        });
        yield* agents.pass(3);
        const goesOn = yield* workingRun(agents, held);
        assert.strictEqual(agents.modeOf(goesOn), "allow_edits", "no more than any above it");
        agents.finish(goesOn);
        const told = yield* workingRun(agents, parent.chatId);
        assert.include(agents.inputOf(told).prompt, 'outcome="finished"');
      }),
    );
  });

  it.live("counts towards what threads may start by themselves only once it begins", () => {
    const agents = makeAgents();
    const storageRoot = makeTempDir("zeke-studio-limit-count-");
    return withApp(
      agents,
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const held = yield* cutOffInside(agents, yield* makeParent);
        // One more run fits, and the one that waits is it.
        runStudioSqlForTests(
          storageRoot,
          scopeA,
          `UPDATE thread_wakes SET runs = ${studioTalkLimits.runsInTree - 2} WHERE runs > 0`,
        );
        assert.isFalse(yield* store.isTreeAtLimit(scopeA, held));
        yield* agents.pass(3);
        const goesOn = yield* workingRun(agents, held);
        assert.isFalse(yield* store.isTreeAtLimit(scopeA, held));
        assert.strictEqual((yield* runsOf(held)).at(-1)?.runId, goesOn);
      }),
      { storageRoot },
    );
  });
});
