import { assert, describe, it } from "@effect/vitest";
import {
  capPermissionMode,
  isTerminalRunStatus,
  type RunProviderLimit,
  type RunTarget,
  type StudioPermissionMode,
  type StudioProvider,
  type StudioRun,
} from "@zeke/shared";
import { Clock, Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { randomUUID } from "node:crypto";
import { afterEach } from "vitest";
import { RunnerSupervisor } from "../src/main/studio/RunnerSupervisor.ts";
import { StudioStore, StudioStoreIOError } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { defaultProviderLimitTiming } from "../src/main/studio/studioProviderLimits.ts";
import {
  goOnRequestPrefix,
  hadAgent,
  isCutOffByLimit,
} from "../src/main/studio/studioWakeRules.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunInput, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { cleanupTempDirs, makeBaseTarget, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

/**
 * Random orders of what can happen to threads around a usage limit, through the
 * whole of Main with a real store and a clock only the test moves. After every
 * step, and once all has come to rest:
 * - no run an agent started has more access than its thread, or the one above;
 * - a message is given to one run only, and the person's answer never waits for a limit;
 * - a thread that was cut off is not started again at once, and nothing looks at the clock in a loop;
 * - in the end no paused work is lost without the person having been asked.
 *
 * A failure names its seed. `ZEKE_LIMIT_SEEDS=1-300` runs others than the fixed ones.
 */

const stepsEach = 20;
const seedsToRun = ((): ReadonlyArray<number> => {
  const [from, to] = (process.env.ZEKE_LIMIT_SEEDS ?? "").split("-").map(Number);
  return from !== undefined && to !== undefined && from > 0
    ? Array.from({ length: to - from + 1 }, (_, index) => from + index)
    : // One for each of the `openings`, and three that once lost work.
      [1, 2, 3, 4, 5, 6, 8, 12, 16, 525, 566, 968];
})();

/** Mulberry32: small, and the same everywhere. */
const makeRandom = (start: number) => {
  let state = start;
  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  return {
    next,
    pick: <A>(items: ReadonlyArray<A>): A => items[Math.floor(next() * items.length)]!,
  };
};

/** How often each step is taken, among those that make sense at that moment. */
const steps = [
  ["mail", 2],
  ["say", 1],
  ["finish", 1],
  ["limit", 3],
  ["limit with a time", 1],
  ["lose the network", 2],
  ["fail after some words", 2],
  ["ask", 2],
  ["answer", 4],
  ["write", 2],
  ["stop", 0.5],
  ["settle", 0.2],
  ["change access", 1.5],
  ["try now", 0.5],
  ["a minute", 1],
  ["ten minutes", 1.5],
  ["two hours", 0.5],
  ["restart", 0.4],
  ["crash", 0.3],
  ["fail to save", 0.7],
  ["refuse to start", 0.7],
] as const;
type Step = (typeof steps)[number][0];

/** Where a seed begins, so that rare situations come up often: the rest is chance. */
const openings: ReadonlyArray<ReadonlyArray<readonly [thread: 0 | 1 | 2, step: Step]>> = [
  [],
  [
    [1, "mail"],
    [1, "ask"],
    [1, "limit"],
  ],
  // The answer comes while the agent still works.
  [
    [1, "mail"],
    [1, "ask"],
    [1, "answer"],
  ],
  // Work that never began waits.
  [
    [0, "mail"],
    [0, "limit"],
    [1, "mail"],
    [1, "write"],
  ],
  // Paused work that cannot be queued.
  [
    [2, "mail"],
    [2, "ask"],
    [2, "fail to save"],
    [2, "limit"],
  ],
  [
    [1, "mail"],
    [1, "ask"],
    [1, "limit"],
    [1, "restart"],
  ],
  [
    [1, "mail"],
    [1, "ask"],
    [1, "limit"],
    [1, "refuse to start"],
    [1, "answer"],
  ],
  // The person's message takes the brief of work that never began along, and fails.
  [
    [0, "mail"],
    [0, "limit"],
    [1, "mail"],
    [1, "write"],
    [1, "fail after some words"],
    [1, "restart"],
  ],
  // Settled before the paused work could be queued.
  [
    [1, "mail"],
    [1, "fail to save"],
    [1, "limit"],
    [1, "settle"],
    [1, "settle"],
    [1, "mail"],
  ],
];

const minute = 60_000;
const modes: ReadonlyArray<StudioPermissionMode> = ["supervised", "allow_edits", "full_access"];
const targetOn = (provider: StudioProvider, permissionMode: StudioPermissionMode): RunTarget => ({
  ...makeBaseTarget(undefined, provider),
  options: { permissionMode },
});

interface Thread {
  readonly name: string;
  readonly chatId: string;
  readonly parentChatId: string | null;
  readonly provider: StudioProvider;
  /** Work a limit paused that has neither been finished nor given up in the person's sight. */
  isOwed: boolean;
  isSettled: boolean;
  /** Runs whose end was looked at. */
  readonly ended: Set<string>;
  /** Runs that were seen waiting for a limit. */
  readonly held: Set<string>;
}

type AnyEffect<A> = Effect.Effect<A, unknown, Studio | StudioStore | RunnerSupervisor>;

const isWorking = ({ status }: StudioRun): boolean => !isTerminalRunStatus(status);

/** The person sees it: an interrupted thread asks for them. */
const asksPerson = (runs: ReadonlyArray<StudioRun>): boolean => {
  const last = runs.at(-1);
  return last?.status === "interrupted" && !isCutOffByLimit(last);
};

const runSeed = (seed: number) =>
  Effect.gen(function* () {
    const { next, pick } = makeRandom(seed);
    const clock = yield* Clock.Clock;
    const elapsed = () => clock.currentTimeMillisUnsafe();
    const startedAt = Date.now();
    const looks: Array<number> = [];
    const world = {
      inputs: [] as Array<AdapterRunInput>,
      settle: new Map<string, () => void>(),
      failingSaves: 0,
      /** Agents that will not start: their process or sign-in fails before the prompt leaves. */
      refusals: 0,
      /** How often the app was started, and in which life each run was cut off. */
      life: 0,
      cutOffIn: new Map<string, number>(),
      cutOffAt: new Map<string, number>(),
      triedNow: new Set<string>(),
    };
    const adapterFor = (provider: StudioProvider): HarnessAdapter => ({
      ...makeFakeAdapter({ provider, generateTitle: null }),
      startRun: async (input) => {
        input.emitter.emitStarted();
        if (world.refusals > 0) {
          world.refusals -= 1;
          input.emitter.emitTerminal({
            status: "failed",
            errorCode: "agent_failed",
            errorMessage: "It did not start",
          });
          return { cancel: async () => {}, done: Promise.resolve() };
        }
        world.inputs.push(input);
        input.emitter.emitPromptHandedOver();
        return {
          cancel: async () => input.emitter.emitTerminal({ status: "cancelled" }),
          done: new Promise<void>((resolve) => world.settle.set(input.runId, resolve)),
        };
      },
    });
    const dirs = {
      storageRoot: makeTempDir("zeke-limits-random-db-"),
      studioRoot: makeTempDir("zeke-limits-random-"),
    };
    const open = Effect.gen(function* () {
      const harness = makeStudioHarness({
        ...dirs,
        adapters: () => [adapterFor("claude-code"), adapterFor("codex")],
        mailboxDelays: { wakeMillis: 5, retryMillis: [5, 5] },
        providerLimitTiming: {
          ...defaultProviderLimitTiming,
          now: () => startedAt + elapsed(),
          elapsed: () => {
            looks.push(elapsed());
            return elapsed();
          },
        },
        wrapStore: (real) => ({
          startRun: (scope, input) =>
            Effect.suspend(() => {
              if (world.failingSaves === 0 || !/^(?:limit|mail):/.test(input.clientRequestId)) {
                return real.startRun(scope, input);
              }
              world.failingSaves -= 1;
              return Effect.fail(new StudioStoreIOError({ dbPath: "test", operation: "start" }));
            }),
        }),
      });
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(harness.layer, scope);
      return { harness, scope, context };
    });
    let app = yield* open;
    const inApp = <A>(work: AnyEffect<A>) =>
      Effect.suspend(() => work.pipe(Effect.provide(app.context), Effect.orDie));

    const threads: Array<Thread> = [];
    const log: Array<string> = [];
    /** Who got each message, by its ID. */
    const givenTo = new Map<string, string>();
    let checked = 0;

    const runsOf = (thread: Thread) =>
      inApp(StudioStore.pipe(Effect.flatMap((store) => store.listRuns(scopeA, thread.chatId))));
    const snapshot = inApp(Studio.use((studio) => studio.getSnapshot));

    /** Lets everything go on that needs no more time than a moment. */
    const rest = Effect.gen(function* () {
      let before = "";
      for (let calm = 0, round = 0; calm < 3; round += 1) {
        assert.isBelow(round, 600, `It never comes to rest: ${before}`);
        // A moment, or else long enough for the next look at the clock.
        yield* TestClock.adjust(round < 60 ? 6 : 5_000);
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 2)));
        const waits = (yield* snapshot).runWaits ?? {};
        const now: Array<string> = [];
        let isMoving = false;
        for (const thread of threads) {
          const runs = yield* runsOf(thread);
          for (const { runId, status, errorCode } of runs) {
            const wait = JSON.stringify(waits[runId]) ?? "";
            now.push(`${thread.name} ${runId} ${status} ${errorCode ?? ""} ${wait}\n`);
            // One behind its thread's own run at work waits for that, and nothing says so.
            if (status === "queued" && runs.find(isWorking)?.runId !== runId) continue;
            isMoving ||=
              status === "starting" ||
              status === "cancelling" ||
              (status === "queued" && waits[runId] === undefined) ||
              (status === "running" && !world.inputs.some((input) => input.runId === runId));
          }
        }
        const state = `${world.inputs.length}:${now.join()}`;
        calm = !isMoving && state === before ? calm + 1 : 0;
        before = state;
      }
    });

    const checkGiven = Effect.gen(function* () {
      for (; checked < world.inputs.length; checked += 1) {
        const input = world.inputs[checked]!;
        const thread = threads.find(({ chatId }) => chatId === input.chatId)!;
        const runs = yield* runsOf(thread);
        const run = runs.find(({ runId }) => runId === input.runId)!;
        const isGoingOn = run.clientRequestId.startsWith(goOnRequestPrefix);
        const mode = input.target.options.permissionMode;
        if (run.origin === "delegation") {
          for (const chatId of [thread.chatId, thread.parentChatId]) {
            if (chatId === null) continue;
            const chat = yield* inApp(StudioStore.use((store) => store.getChat(scopeA, chatId)));
            const limit = chat?.lastTarget?.options.permissionMode ?? mode;
            assert.strictEqual(
              capPermissionMode(mode, limit),
              mode,
              `${thread.name}: too much access`,
            );
          }
          const from = run.recoveryOfRunId ?? "";
          if ((world.cutOffIn.get(from) ?? world.life) < world.life) {
            assert.strictEqual(mode, "supervised", `${thread.name}: access back after a restart`);
          }
        }
        if (isGoingOn && runs.some((one) => one.runId === run.recoveryOfRunId && hadAgent(one))) {
          assert.include(input.prompt, "had reached its usage limit", thread.name);
        }
        if (isGoingOn && !world.triedNow.has(run.runId)) {
          const since = elapsed() - (world.cutOffAt.get(run.recoveryOfRunId ?? "") ?? -minute);
          assert.isAtLeast(since, minute, `${thread.name}: started again at once`);
        }
        const taken = yield* inApp(
          StudioStore.use((store) => store.listDeliveredThreadMessages(scopeA, thread.chatId)),
        );
        for (const { id, deliveredRunId, kind } of taken) {
          if (deliveredRunId !== run.runId || kind === "question") continue;
          assert.isUndefined(givenTo.get(id), `${id} was delivered twice`);
          givenTo.set(id, run.runId);
          // A report says what its agent answered, and not its own ID.
          const sign = kind === "report" ? `id="${id}"` : `|${id}|`;
          assert.include(input.prompt, sign, `${id} was taken and not given`);
        }
      }
    });

    const check = Effect.gen(function* () {
      const { runWaits: waits = {}, heldMailByChat = {} } = yield* snapshot;
      for (const thread of threads) {
        const runs = yield* runsOf(thread);
        const delivered = yield* inApp(
          StudioStore.use((store) => store.listDeliveredThreadMessages(scopeA, thread.chatId)),
        );
        for (const run of runs) {
          if (isWorking(run)) {
            const wait = waits[run.runId];
            if (typeof wait === "object") thread.held.add(run.runId);
            continue;
          }
          if (thread.ended.has(run.runId)) continue;
          thread.ended.add(run.runId);
          const isPersons =
            run.origin === "studio" ||
            delivered.some(
              ({ deliveredRunId, kind }) => deliveredRunId === run.runId && kind === "answer",
            );
          if (isCutOffByLimit(run)) {
            thread.isOwed = true;
            world.cutOffIn.set(
              run.runId,
              Math.min(world.life, world.cutOffIn.get(run.recoveryOfRunId ?? "") ?? world.life),
            );
            if (hadAgent(run)) world.cutOffAt.set(run.runId, elapsed());
          } else if (run.errorCode === "joined_by_message") {
            thread.isOwed ||= thread.held.has(run.runId);
          } else if (
            run.status === "completed" ||
            run.errorCode === "user_stop" ||
            (run.status === "failed" && !isPersons)
          ) {
            thread.isOwed = false;
          }
        }
        // What they were asked about is theirs from here on.
        const isAsked = asksPerson(runs) || (heldMailByChat[thread.chatId] ?? 0) > 0;
        if (isAsked && !runs.some(isWorking)) thread.isOwed = false;
        const pending = yield* inApp(
          StudioStore.use((store) => store.listPendingThreadMessages(scopeA, thread.chatId)),
        );
        const working = runs.find(isWorking);
        if (
          !thread.isSettled &&
          world.failingSaves === 0 &&
          pending.some(({ kind }) => kind === "answer")
        ) {
          assert.isFalse(
            working !== undefined && typeof waits[working.runId] === "object",
            `${thread.name}: the person's answer waits for a limit`,
          );
          assert.isTrue(
            working !== undefined || isAsked,
            `${thread.name}: the person's answer waits unseen`,
          );
        }
      }
    });

    /** Nothing but time passes: whoever looks at the clock must have a reason to. */
    const pass = (minutes: number) =>
      Effect.gen(function* () {
        looks.length = 0;
        // In steps, so that what happens meanwhile does so in time, as it would.
        for (let left = minutes * minute; left > 0; left -= 20_000) {
          yield* TestClock.adjust(20_000);
          yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
        }
        const times = Array.from(new Set(looks)).toSorted((a, b) => a - b);
        const tooSoon = times.filter(
          (at, index) =>
            index > 0 && at - times[index - 1]! < defaultProviderLimitTiming.tickMillis,
        );
        assert.isAtMost(tooSoon.length, 25, "Something looks at the clock in a loop");
      });

    const working = (thread: Thread) =>
      Effect.map(runsOf(thread), (runs) => {
        const run = runs.findLast(({ status }) => status === "running");
        return run === undefined
          ? undefined
          : world.inputs.find((input) => input.runId === run.runId);
      });
    const end = (input: AdapterRunInput, info: { status: "completed" | "failed" }, more = {}) => {
      input.emitter.emitTerminal({
        ...info,
        ...(info.status === "failed"
          ? { errorCode: "agent_failed", errorMessage: "It broke" }
          : {}),
        ...more,
      });
      world.settle.get(input.runId)?.();
    };
    const limit = (minutes: number | null): RunProviderLimit => ({
      resetsAt:
        minutes === null ? null : new Date(startedAt + elapsed() + minutes * minute).toISOString(),
    });

    const act = (step: Step, thread: Thread) =>
      Effect.gen(function* () {
        const { chatId } = thread;
        const input = yield* working(thread);
        switch (step) {
          case "mail": {
            const id = randomUUID();
            yield* inApp(
              Studio.use((studio) =>
                studio.mailbox.send(scopeA, {
                  id,
                  fromChatId: other,
                  toChatId: chatId,
                  kind: "message",
                  body: `|${id}|`,
                }),
              ).pipe(Effect.ignore),
            );
            return;
          }
          case "say":
            input?.emitter.emitTextDelta("Some words. ");
            return;
          case "finish":
            if (input !== undefined) end(input, { status: "completed" });
            return;
          case "limit":
          case "limit with a time":
            if (input !== undefined) {
              end(input, { status: "failed" }, { limit: limit(step === "limit" ? null : 90) });
            }
            return;
          case "lose the network":
            if (input !== undefined) {
              end(input, { status: "failed" }, { errorMessage: "getaddrinfo ENOTFOUND" });
            }
            return;
          case "fail after some words":
            if (input !== undefined) {
              input.emitter.emitTextDelta("I began. ");
              end(input, { status: "failed" });
            }
            return;
          case "ask":
            if (input !== undefined) {
              yield* inApp(
                StudioStore.use((store) =>
                  store.askQuestion(scopeA, {
                    id: randomUUID(),
                    fromRunId: input.runId,
                    onlyPerson: true,
                    body: "Which one?",
                  }),
                ),
              );
            }
            return;
          case "answer": {
            const [question] = yield* inApp(
              StudioStore.use((store) => store.listOpenQuestionsForPerson(scopeA, { chatId })),
            );
            if (question === undefined || thread.isSettled) return;
            const id = randomUUID();
            const answer = yield* inApp(
              StudioStore.use((store) =>
                store.answerQuestionAsPerson(scopeA, {
                  id,
                  questionId: question.id,
                  body: `|${id}|`,
                }),
              ),
            );
            yield* inApp(Studio.use((studio) => studio.mailbox.saved(scopeA, [answer])));
            return;
          }
          case "write":
            yield* inApp(
              Studio.use((studio) =>
                studio.startRun({
                  chatId,
                  clientRequestId: randomUUID(),
                  prompt: "Go",
                  target: targetOn(thread.provider, pick(modes)),
                }),
              ),
            );
            return;
          case "stop": {
            const run = (yield* runsOf(thread)).findLast(isWorking);
            if (run !== undefined) {
              yield* inApp(Studio.use((studio) => studio.cancelRun({ runId: run.runId })));
            }
            return;
          }
          case "settle":
            if (thread.isSettled) {
              yield* inApp(Studio.use((studio) => studio.reopenChat(chatId)));
            } else {
              yield* inApp(Studio.use((studio) => studio.archiveChat(chatId)));
              thread.isOwed = false;
            }
            thread.isSettled = !thread.isSettled;
            return;
          case "change access":
            yield* inApp(
              Studio.use((studio) =>
                studio.updateDraft({
                  chatId,
                  draftText: "",
                  lastTarget: targetOn(thread.provider, pick(modes)),
                }),
              ),
            );
            return;
          case "try now": {
            const run = (yield* runsOf(thread)).findLast(isWorking);
            if (run !== undefined) {
              world.triedNow.add(run.runId);
              yield* inApp(Studio.use((studio) => studio.tryHeldRunNow({ runId: run.runId })));
            }
            return;
          }
          case "a minute":
            yield* pass(1);
            return;
          case "ten minutes":
            yield* pass(10);
            return;
          case "two hours":
            yield* pass(120);
            return;
          case "restart":
            yield* Scope.close(app.scope, Exit.void);
            world.life += 1;
            app = yield* open;
            yield* inApp(RunnerSupervisor.use((supervisor) => supervisor.waitUntilReady()));
            return;
          case "crash":
            app.harness.crashRunner();
            // The runner comes back after a moment.
            for (let waited = 0; waited < 20; waited += 1) {
              yield* TestClock.adjust(100);
              yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 2)));
            }
            return;
          case "fail to save":
            world.failingSaves = pick([1, 2, 3, 5]);
            return;
          case "refuse to start":
            world.refusals = pick([1, 1, 2, 4]);
        }
      });

    /** Whether a step would do anything in a thread now. */
    const makesSense = (thread: Thread) =>
      Effect.gen(function* () {
        const input = yield* working(thread);
        const run = (yield* runsOf(thread)).findLast(isWorking);
        const wait = run === undefined ? undefined : (yield* snapshot).runWaits?.[run.runId];
        const questions = yield* inApp(
          StudioStore.use((store) =>
            store.listOpenQuestionsForPerson(scopeA, { chatId: thread.chatId }),
          ),
        );
        return (step: Step): boolean => {
          switch (step) {
            case "say":
            case "finish":
            case "limit":
            case "limit with a time":
            case "lose the network":
            case "fail after some words":
            case "ask":
              return input !== undefined;
            case "answer":
              return questions.length > 0 && !thread.isSettled;
            case "stop":
              return run !== undefined;
            case "try now":
              return typeof wait === "object";
            case "write":
            case "mail":
              return !thread.isSettled;
            default:
              return true;
          }
        };
      });
    const choose = (thread: Thread) =>
      Effect.map(makesSense(thread), (makes) => {
        const possible = steps.filter(([step]) => makes(step));
        let left = next() * possible.reduce((sum, [, weight]) => sum + weight, 0);
        return possible.find(([, weight]) => (left -= weight) < 0)?.[0] ?? "ten minutes";
      });

    const other = yield* inApp(
      StudioStore.use((store) => store.createChat(scopeA, { title: "Other" })),
    ).pipe(Effect.map(({ chatId }) => chatId));
    const add = (name: string, provider: StudioProvider, parentChatId: string | null) =>
      Effect.gen(function* () {
        const lastTarget = targetOn(provider, pick(modes));
        const chatId = yield* inApp(
          StudioStore.use((store) =>
            parentChatId === null
              ? store
                  .createChat(scopeA, { title: name, titleSource: "user", lastTarget })
                  .pipe(Effect.map((chat) => chat.chatId))
              : store
                  .createChildChat(scopeA, { parentChatId, title: name, lastTarget })
                  .pipe(Effect.map(({ chat }) => chat.chatId)),
          ),
        );
        threads.push({
          name,
          chatId,
          parentChatId,
          provider,
          isOwed: false,
          isSettled: false,
          ended: new Set(),
          held: new Set(),
        });
        return chatId;
      });
    const main = yield* add("main", "claude-code", null);
    yield* add("inside", "claude-code", main);
    yield* add("alone", pick(["claude-code", "codex"]), null);
    yield* inApp(Studio.use((studio) => studio.updateSettings({ maxRunningThreads: 2 })));

    const attempt = <A, E>(work: Effect.Effect<A, E>) =>
      work.pipe(
        Effect.catchDefect((defect) =>
          Effect.die(new Error(`Seed ${seed}: ${log.join(", ")}\n${String(defect)}`)),
        ),
      );

    const opening = pick(openings);
    let current = pick(threads);
    for (let at = 0; at < stepsEach; at += 1) {
      const given = opening[at];
      // Mostly in the same thread, or nothing much comes together.
      if (given !== undefined) current = threads[given[0]]!;
      else if (next() < 0.35) current = pick(threads);
      const step = given?.[1] ?? (yield* choose(current));
      log.push(`${current.name} ${step}`);
      yield* attempt(
        act(step, current).pipe(
          Effect.andThen(rest),
          Effect.andThen(checkGiven),
          Effect.andThen(check),
        ),
      );
    }

    // In the end all is well: the network, the disk and the limit, and every agent finishes.
    log.push("all is well");
    world.failingSaves = 0;
    world.refusals = 0;
    yield* attempt(
      Effect.gen(function* () {
        for (let round = 0, calm = 0; calm < 2; round += 1) {
          assert.isBelow(round, 60, "Threads never finish");
          let didWork = false;
          for (const thread of threads) {
            const input = yield* working(thread);
            if (input === undefined) continue;
            didWork = true;
            input.emitter.emitTextDelta("Done. ");
            end(input, { status: "completed" });
          }
          yield* rest;
          yield* checkGiven;
          yield* check;
          if (!didWork) {
            yield* pass(130);
            yield* rest;
            yield* checkGiven;
            yield* check;
          }
          const isBusy = (yield* Effect.forEach(threads, runsOf)).flat().some(isWorking);
          calm = didWork || isBusy ? 0 : calm + 1;
        }
        const heldMail = (yield* snapshot).heldMailByChat ?? {};
        for (const thread of threads) {
          if (thread.isSettled) continue;
          const runs = yield* runsOf(thread);
          const isShown = asksPerson(runs) || (heldMail[thread.chatId] ?? 0) > 0;
          const ends = runs.map((run) => `${run.status}/${run.errorCode ?? ""}`).join(" ");
          assert.isTrue(!thread.isOwed || isShown, `${thread.name}: work was lost: ${ends}`);
          const pending = yield* inApp(
            StudioStore.use((store) => store.listPendingThreadMessages(scopeA, thread.chatId)),
          );
          assert.isTrue(pending.length === 0 || isShown, `${thread.name}: mail unseen: ${ends}`);
        }
      }),
    );
    yield* Scope.close(app.scope, Exit.void);
    return world.cutOffIn.size;
  });

describe("Usage limits in any order of events", () => {
  it.effect.each(seedsToRun)("keeps its promises with seed %i", (seed) => runSeed(seed), 30_000);
});
