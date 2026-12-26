import { assert, describe, it } from "@effect/vitest";
import type { StudioProvider, StudioRun, StudioScope, StudioThreadMessageKind } from "@zeke/shared";
import { Effect, Fiber } from "effect";
import { afterEach } from "vitest";
import { RunnerSupervisor } from "../src/main/studio/RunnerSupervisor.ts";
import {
  StudioStore,
  type StudioStoreError,
  StudioStoreIOError,
  type StudioStoreService,
} from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import {
  goOnRequestPrefix,
  isGoingOnForNothing,
  lastWordStop,
  maxFailedWakes,
  mayWake,
  messagesWaitingErrorCode,
  pausedRunOf,
  readWakeHistory,
  unansweredRunsBefore,
  wakeTargetOf,
} from "../src/main/studio/studioWakeRules.ts";
import { studioMailLimit } from "../src/main/studio/studioMailFormat.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunInput, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { deskAt, madeDoc, plan } from "./studioDocRunDesk.ts";
import {
  cleanupTempDirs,
  makeBaseTarget,
  makeTempDir,
  waitForEffect,
} from "./studioRunnerTestHelpers.ts";
import {
  makeStudioHarness,
  scopeA,
  scopeB,
  scopeOtherAccount,
  type StudioServiceHarness,
} from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

/**
 * Delivery between threads through the whole of Main, with a real store and
 * an agent the test holds: a run ends only when the test says so.
 */
const makeAgent = () => {
  const inputs: Array<AdapterRunInput> = [];
  const endings = new Map<string, () => void>();
  const control = {
    refuse: false,
    /** How many of the next runs it refuses. */
    refusals: 0,
    /** Its runs start, and get no further than that. */
    isSettingUp: false,
  };
  const adapterFor = (provider: StudioProvider): HarnessAdapter => ({
    ...makeFakeAdapter({ provider, generateTitle: null }),
    startRun: async (input) => {
      inputs.push(input);
      if (control.refuse || control.refusals > 0) {
        control.refusals = Math.max(0, control.refusals - 1);
        // As a harness does whose process or sign-in fails: it started, but gave no prompt to anyone.
        input.emitter.emitStarted();
        input.emitter.emitTerminal({
          status: "failed",
          errorCode: "provider_signed_out",
          errorMessage: "Sign in to go on.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }
      input.emitter.emitStarted();
      if (!control.isSettingUp) input.emitter.emitPromptHandedOver();
      const done = new Promise<void>((resolve) => {
        endings.set(input.runId, () => {
          input.emitter.emitTextDelta("Done");
          input.emitter.emitTerminal({ status: "completed" });
          resolve();
        });
      });
      return {
        cancel: async () => {
          input.emitter.emitTerminal({ status: "cancelled" });
        },
        done,
      };
    },
  });
  return {
    adapters: [adapterFor("claude-code"), adapterFor("antigravity")],
    inputs,
    control,
    prompts: () => inputs.map(({ prompt }) => prompt),
    finish: (index: number) => endings.get(inputs[index]!.runId)?.(),
  };
};

const pause = (millis: number) =>
  Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, millis)));
const delays = { wakeMillis: 60, retryMillis: [60, 60] };
/** Longer than the mailbox waits before it wakes a thread. */
const settle = pause(220);

const makeChat = (title: string, scope: StudioScope = scopeA) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const chat = yield* store.createChat(scope, {
      title,
      titleSource: "user",
      lastTarget: makeBaseTarget(),
    });
    return chat.chatId;
  });

const send = (
  toChatId: string,
  body: string,
  options?: {
    readonly from?: string | null;
    readonly kind?: StudioThreadMessageKind;
    readonly inReplyTo?: string;
    readonly scope?: StudioScope;
  },
) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    return yield* studio.mailbox.send(options?.scope ?? scopeA, {
      fromChatId: options?.from ?? null,
      toChatId,
      kind: options?.kind ?? "message",
      body,
      ...(options?.inReplyTo === undefined ? {} : { inReplyTo: options.inReplyTo }),
    });
  });

const say = (chatId: string, prompt: string) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const started = yield* studio.startRun({
      chatId,
      clientRequestId: `req-${prompt}`,
      prompt,
      target: makeBaseTarget(),
    });
    if (!started.ok) return yield* Effect.die(new Error(started.message));
    return started.data.run.runId;
  });

const setMaxRunning = (maxRunningThreads: number) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const saved = yield* studio.updateSettings({ maxRunningThreads });
    assert.isTrue(saved.ok);
  });

const runsOf = (chatId: string, scope: StudioScope = scopeA) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    return yield* store.listRuns(scope, chatId);
  });

const pendingOf = (chatId: string, scope: StudioScope = scopeA) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    return (yield* store.listPendingThreadMessages(scope, chatId)).map(({ body }) => body);
  });

const waitForRuns = (chatId: string, wanted: (runs: ReadonlyArray<StudioRun>) => boolean) =>
  waitForEffect(() => runsOf(chatId).pipe(Effect.map(wanted)));

const waitForPrompts = (agent: ReturnType<typeof makeAgent>, count: number) =>
  waitForEffect(() => Effect.sync(() => agent.inputs.length >= count));

/** The app with the runner ready, and what it is given to keep across a restart. */
const withApp = <A, E>(
  agent: ReturnType<typeof makeAgent>,
  work: (
    harness: StudioServiceHarness,
  ) => Effect.Effect<A, E, Studio | StudioStore | StudioDirectories | RunnerSupervisor>,
  options?: Parameters<typeof makeStudioHarness>[0],
) => {
  const harness = makeStudioHarness({
    adapters: () => agent.adapters,
    mailboxDelays: delays,
    ...options,
  });
  return Effect.gen(function* () {
    const supervisor = yield* RunnerSupervisor;
    yield* supervisor.waitUntilReady();
    return yield* work(harness);
  }).pipe(Effect.provide(harness.layer));
};

/** A store whose reads fail as often as `left` says, by name. */
const makeFailingReads = () => {
  const failing = {
    left: {} as Record<string, number>,
  };
  const flaky = <Args extends ReadonlyArray<unknown>, A>(
    name: string,
    read: (...args: Args) => Effect.Effect<A, StudioStoreError>,
  ) => {
    return (...args: Args): Effect.Effect<A, StudioStoreError> =>
      Effect.suspend(() => {
        const left = failing.left[name] ?? 0;
        if (left === 0) return read(...args);
        failing.left[name] = left - 1;
        return Effect.fail(new StudioStoreIOError({ dbPath: "/x", operation: name }));
      });
  };
  const wrapStore = (real: StudioStoreService): Partial<StudioStoreService> => {
    return {
      getChat: flaky("getChat", real.getChat),
      listRuns: flaky("listRuns", real.listRuns),
      getMadeWithTarget: flaky("getMadeWithTarget", real.getMadeWithTarget),
      listPendingThreadMessages: flaky("listPendingThreadMessages", real.listPendingThreadMessages),
      listChatsWithPendingThreadMessages: flaky(
        "listChatsWithPendingThreadMessages",
        real.listChatsWithPendingThreadMessages,
      ),
    };
  };
  return Object.assign(failing, { wrapStore });
};

const makeDirs = () => ({
  storageRoot: makeTempDir("zeke-mailbox-db-"),
  studioRoot: makeTempDir("zeke-mailbox-root-"),
});

/** Runs `end` right after the run was marked as starting, before its agent has the prompt. */
const endWhileStarting = <E>(
  end: (
    chatId: string,
    runId: string,
    harness: StudioServiceHarness,
  ) => Effect.Effect<unknown, E, Studio | StudioStore | RunnerSupervisor>,
  check: (
    agent: ReturnType<typeof makeAgent>,
    chatId: string,
    harness: StudioServiceHarness,
  ) => Effect.Effect<void, E, Studio | StudioStore | RunnerSupervisor>,
) => {
  const agent = makeAgent();
  let isHeld = true;
  const gate = Promise.withResolvers<void>();
  return withApp(
    agent,
    (harness) =>
      Effect.gen(function* () {
        const chatId = yield* makeChat("Starting");
        yield* send(chatId, "Taken");
        yield* waitForRuns(chatId, (runs) => runs[0]?.status === "starting");
        assert.deepStrictEqual(yield* pendingOf(chatId), []);
        const [run] = yield* runsOf(chatId);
        const ending = yield* Effect.forkChild(end(chatId, run!.runId, harness));
        yield* pause(40);
        isHeld = false;
        gate.resolve();
        yield* Fiber.join(ending);
        yield* check(agent, chatId, harness);
      }),
    {
      wrapStore: (real) => ({
        transitionRun: (scope, input) =>
          real
            .transitionRun(scope, input)
            .pipe(
              Effect.tap(() =>
                isHeld && input.to === "starting"
                  ? Effect.promise(() => gate.promise)
                  : Effect.void,
              ),
            ),
      }),
    },
  );
};

const heldIn = (chatId: string) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    return (yield* studio.getSnapshot).heldMailByChat?.[chatId] ?? 0;
  });
const waitForHeld = (chatId: string, count: number) =>
  waitForEffect(() => heldIn(chatId).pipe(Effect.map((held) => held === count)));
const makeFamily = Effect.gen(function* () {
  const store = yield* StudioStore;
  const root = yield* makeChat("Root");
  const lastTarget = makeBaseTarget(undefined, "antigravity");
  const child = (title: string) =>
    store.createChildChat(scopeA, { parentChatId: root, title, lastTarget });
  const { chat: first } = yield* child("First");
  const { chat: second } = yield* child("Second");
  return { root, first: first.chatId, second: second.chatId };
});

/** Three other threads at work, so whatever comes next stays queued. */
const fillSlots = (agent: ReturnType<typeof makeAgent>) =>
  Effect.gen(function* () {
    yield* setMaxRunning(3);
    const count = agent.inputs.length;
    for (const name of ["a", "b", "c"]) {
      yield* say(yield* makeChat(name), `Fill ${name}`);
    }
    yield* waitForPrompts(agent, count + 3);
  });

/** One failed try, then one that works: both from the same interruption, both supervised. */
const expectSupervised = (agent: ReturnType<typeof makeAgent>, chatId: string, firstTry: number) =>
  Effect.gen(function* () {
    yield* waitForPrompts(agent, firstTry + 2);
    assert.deepStrictEqual(
      agent.inputs.slice(firstTry).map(({ target }) => target.options.permissionMode),
      ["supervised", "supervised"],
    );
    const runs = yield* runsOf(chatId);
    assert.deepStrictEqual(
      runs.slice(-2).map(({ status, recoveryOfRunId }) => [status, recoveryOfRunId]),
      [
        ["failed", runs[0]!.runId],
        [runs.at(-1)!.status, runs[0]!.runId],
      ],
    );
    assert.include(agent.prompts().at(-1), "Waiting mail");
  });

describe("StudioMailbox", () => {
  it.live("leaves the line over a doc open: only the person's own message closes it", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const chatId = yield* makeChat("Writer");
        const desk = yield* deskAt(yield* madeDoc(plan));
        const runId = yield* say(chatId, "Write");
        yield* waitForPrompts(agent, 1);
        yield* desk.agentOf({ chatId, runId }).rewrite("One", "First");
        agent.finish(0);
        yield* waitForRuns(chatId, ([run]) => run?.status === "completed");
        const isClosed = Effect.map(desk.runs, (runs) => runs[0]?.isClosed);

        yield* send(chatId, "News from another thread");
        yield* waitForPrompts(agent, 2);
        agent.finish(1);
        yield* waitForRuns(chatId, (runs) => runs[1]?.status === "completed");
        assert.isFalse(yield* isClosed);

        yield* say(chatId, "Next");
        assert.isTrue(yield* isClosed);
      }),
    );
  });

  it.live("wakes an idle thread once for a burst, and never in the person's name", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      () =>
        Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const parent = yield* makeChat("Parent");
          const chatId = yield* makeChat("Child");
          const fromRunId = yield* say(parent, "Start something");
          yield* store.updateChat(scopeA, { chatId, draftText: "Half a thou" });
          yield* studio.mailbox.send(scopeA, {
            fromChatId: parent,
            fromRunId,
            toChatId: chatId,
            kind: "brief",
            body: "First",
          });
          yield* send(chatId, "Second", { from: parent });
          yield* send(chatId, "Third", { from: parent, kind: "report" });
          yield* waitForPrompts(agent, 2);
          yield* settle;

          const [run, ...others] = yield* runsOf(chatId);
          assert.deepStrictEqual(others, []);
          assert.deepInclude(run, { origin: "delegation", parentRunId: fromRunId });
          const prompt = agent.prompts()[1]!;
          assert.isBelow(prompt.indexOf("First"), prompt.indexOf("Second"));
          assert.isBelow(prompt.indexOf("Second"), prompt.indexOf("Third"));
          assert.include(prompt, `kind="brief" from_thread="Parent" from_thread_id="${parent}"`);
          assert.include(prompt, "not by the person you work for");
          assert.include(prompt, "The person has written nothing for this turn.");
          assert.notInclude(prompt, "Current user request");

          const page = yield* studio.getChatPage(chatId);
          assert.isTrue(page.ok);
          if (!page.ok) return;
          // Nothing typed: the message is empty, and what other threads wrote sits beside it.
          assert.strictEqual(page.data.messages[0]?.content, "");
          assert.deepStrictEqual(
            page.data.threadMessagesByRun?.[run!.runId]?.map(({ body }) => body),
            ["First", "Second", "Third"],
          );
          assert.deepInclude(page.data.chat, { title: "Child", draftText: "Half a thou" });
          assert.deepStrictEqual(yield* pendingOf(chatId), []);
        }),
      // Room for a slow machine to save all three before the thread wakes.
      { mailboxDelays: { ...delays, wakeMillis: 400 } },
    );
  });

  it.live("waits for a busy thread, then delivers in order in one run", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const other = yield* makeChat("Other");
        const chatId = yield* makeChat("Busy");
        yield* say(chatId, "Long work");
        yield* waitForPrompts(agent, 1);
        yield* send(chatId, "One", { from: other });
        yield* settle;
        yield* send(chatId, "Two", { from: other });
        yield* settle;
        assert.lengthOf(yield* runsOf(chatId), 1);
        assert.deepStrictEqual(yield* pendingOf(chatId), ["One", "Two"]);

        agent.finish(0);
        yield* waitForPrompts(agent, 2);
        const prompt = agent.prompts()[1]!;
        assert.isBelow(prompt.indexOf("One"), prompt.indexOf("Two"));
        agent.finish(1);
        yield* waitForRuns(chatId, (runs) => runs[1]?.status === "completed");
        yield* settle;
        assert.lengthOf(yield* runsOf(chatId), 2);
      }),
    );
  });

  it.live("goes along with the person's own message, theirs set apart", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const other = yield* makeChat("Other");
        const chatId = yield* makeChat("Mine");
        yield* say(chatId, "Begin");
        yield* waitForPrompts(agent, 1);
        yield* send(chatId, "From the other", { from: other });
        yield* say(chatId, "Also do this");
        agent.finish(0);
        yield* waitForPrompts(agent, 2);
        yield* settle;

        const runs = yield* runsOf(chatId);
        assert.deepStrictEqual(
          runs.map(({ origin }) => origin),
          ["studio", "studio"],
        );
        const prompt = agent.prompts()[1]!;
        assert.isBelow(
          prompt.indexOf("From the other"),
          prompt.indexOf("The person's own message for this turn:\nAlso do this"),
        );
        const messages = yield* store.listMessages(scopeA, chatId);
        assert.deepStrictEqual(
          messages.filter(({ role }) => role === "user").map(({ content }) => content),
          ["Begin", "Also do this"],
        );
      }),
    );
  });

  it.live("lets the person's message take over a wake still in the queue", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const other = yield* makeChat("Other");
        yield* setMaxRunning(3);
        for (const name of ["a", "b", "c"]) {
          yield* say(yield* makeChat(name), `Fill ${name}`);
        }
        yield* waitForPrompts(agent, 3);
        const chatId = yield* makeChat("Waits for a slot");
        yield* send(chatId, "Mail", { from: other });
        yield* waitForRuns(chatId, (runs) => runs[0]?.status === "queued");
        assert.deepStrictEqual(yield* pendingOf(chatId), ["Mail"]);
        yield* say(chatId, "My words");
        agent.finish(0);
        yield* waitForPrompts(agent, 4);
        assert.include(agent.prompts()[3], "Mail");
        assert.include(agent.prompts()[3], "My words");
        const runs = yield* runsOf(chatId);
        assert.deepStrictEqual(
          runs.map(({ origin, status }) => [origin, status === "cancelled"]),
          [
            ["delegation", true],
            ["studio", false],
          ],
        );
      }),
    );
  });

  it.live("runs on the thread's last model and access, not on one picked since", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const chatId = yield* makeChat("Mine");
        yield* say(chatId, "Begin");
        yield* waitForPrompts(agent, 1);
        agent.finish(0);
        yield* waitForRuns(chatId, (runs) => runs[0]?.status === "completed");
        const picked = makeBaseTarget(undefined, "codex", "gpt-picked");
        yield* store.updateChat(scopeA, { chatId, lastTarget: picked });
        yield* send(chatId, "Go on", { from: yield* makeChat("Other") });
        yield* waitForPrompts(agent, 2);
        assert.deepInclude(agent.inputs[1]?.target, {
          provider: "claude-code",
          model: "fake-model-v1",
        });
        const chat = yield* store.getChat(scopeA, chatId);
        assert.deepStrictEqual(chat?.lastTarget, picked);
      }),
    );
  });

  it.live("puts messages back when the agent never started, and stops trying", () => {
    const agent = makeAgent();
    agent.control.refuse = true;
    return withApp(agent, () =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const chatId = yield* makeChat("Signed out");
        yield* send(chatId, "Keep me", { from: yield* makeChat("Other") });
        yield* waitForEffect(() =>
          runsOf(chatId).pipe(
            Effect.map((runs) => runs.at(-1)?.errorCode === messagesWaitingErrorCode),
          ),
        );
        const runs = yield* runsOf(chatId);
        assert.lengthOf(agent.inputs, maxFailedWakes);
        assert.lengthOf(runs, maxFailedWakes + 1);
        assert.strictEqual(runs.at(-1)?.status, "interrupted");
        assert.include(runs.at(-1)?.errorMessage, "Sign in to go on.");
        assert.deepStrictEqual(yield* pendingOf(chatId), ["Keep me"]);
        const snapshot = yield* studio.getSnapshot;
        const row = snapshot.chats.find(({ chat }) => chat.chatId === chatId);
        assert.isTrue(row?.hasInterruptedRun);

        // More mail is no reason to try again; the person is.
        yield* send(chatId, "Me too", { from: null, kind: "message" });
        yield* settle;
        assert.lengthOf(agent.inputs, maxFailedWakes);
        agent.control.refuse = false;
        const recovered = yield* studio.recoverRun({
          chatId,
          runId: runs.at(-1)!.runId,
          clientRequestId: "again",
          mode: "retry",
        });
        assert.isTrue(recovered.ok && recovered.data.run.origin === "delegation");
        yield* waitForPrompts(agent, maxFailedWakes + 1);
        assert.include(agent.prompts().at(-1), "Keep me");
        assert.include(agent.prompts().at(-1), "Me too");
        const [message] = (yield* store.listMessages(scopeA, chatId)).slice(-1);
        assert.strictEqual(message?.content, "");
      }),
    );
  });

  it.live("does not resend what a failed agent may have read, but tells the next run of it", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const chatId = yield* makeChat("Fails late");
        yield* send(chatId, "Read or not");
        yield* waitForRuns(chatId, (runs) => runs[0]?.status === "running");
        agent.inputs[0]!.emitter.emitTerminal({ status: "failed", errorCode: "claude_sdk_error" });
        yield* waitForRuns(chatId, (runs) => runs[0]?.status === "failed");
        yield* settle;
        assert.lengthOf(agent.inputs, 1);
        assert.deepStrictEqual(yield* pendingOf(chatId), []);
        yield* say(chatId, "Try again");
        yield* waitForPrompts(agent, 2);
        const prompt = agent.prompts()[1]!;
        assert.isBelow(prompt.indexOf("may have read them already"), prompt.indexOf("Read or not"));
        assert.isBelow(prompt.indexOf("Read or not"), prompt.indexOf("Try again"));
      }),
    );
  });

  it.live("asks for the person when a wake is refused outright", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const chatId = yield* makeChat("Disconnected");
        const off = yield* studio.triggerProviderAction({
          provider: "claude-code",
          action: "disconnect",
        });
        assert.isTrue(off.ok);
        yield* send(chatId, "Keep me", { from: yield* makeChat("Other") });
        yield* waitForRuns(chatId, (runs) => runs[0]?.status === "interrupted");
        assert.include((yield* runsOf(chatId))[0]?.errorMessage, "Connect this tool in Studio");
        assert.deepStrictEqual(yield* pendingOf(chatId), ["Keep me"]);
        assert.lengthOf(agent.inputs, 0);
      }),
    );
  });

  it.live("keeps messages for the next try when the store cannot start a run", () => {
    const agent = makeAgent();
    let failures = 1;
    return withApp(
      agent,
      () =>
        Effect.gen(function* () {
          const chatId = yield* makeChat("Flaky");
          yield* send(chatId, "Keep me", { from: yield* makeChat("Other") });
          yield* waitForEffect(() => Effect.sync(() => agent.inputs.length === 1));
          assert.lengthOf(yield* runsOf(chatId), 1);
          assert.include(agent.prompts()[0], "Keep me");
        }),
      {
        wrapStore: (real) => ({
          startRun: (scope, input) =>
            Effect.suspend(() => {
              failures -= 1;
              return failures >= 0
                ? Effect.fail(
                    new StudioStoreIOError({
                      dbPath: "/x",
                      operation: "start_run",
                    }),
                  )
                : real.startRun(scope, input);
            }),
        }),
      },
    );
  });

  for (const read of [
    "getChat",
    "listPendingThreadMessages",
    "listRuns",
    "getMadeWithTarget",
  ] as const) {
    it.live(`wakes a thread after ${read} failed once`, () => {
      const agent = makeAgent();
      const failing = makeFailingReads();
      return withApp(
        agent,
        () =>
          Effect.gen(function* () {
            const other = yield* makeChat("Other");
            const chatId = yield* makeChat("Unread");
            failing.left = { [read]: 1 };
            yield* send(chatId, "Keep me", { from: other });
            yield* waitForPrompts(agent, 1);
            assert.include(agent.prompts()[0], "Keep me");
            assert.deepStrictEqual(failing.left, { [read]: 0 });
          }),
        { wrapStore: failing.wrapStore },
      );
    });
  }

  it.live("goes on after Continue though the run could not be saved at first", () => {
    const agent = makeAgent();
    let failures = 0;
    return withApp(
      agent,
      () =>
        Effect.gen(function* () {
          const studio = yield* Studio;
          const chatId = yield* makeChat("Mine");
          yield* say(chatId, "Work");
          yield* waitForPrompts(agent, 1);
          agent.inputs[0]!.emitter.emitTerminal({ status: "interrupted", errorCode: "x" });
          yield* waitForRuns(chatId, (runs) => runs[0]?.status === "interrupted");
          yield* send(chatId, "Waiting mail", { from: yield* makeChat("Other") });
          failures = 2;
          yield* studio.continueWithMail({ chatId });
          yield* waitForPrompts(agent, 2);
          assert.strictEqual(failures, 0);
          assert.include(agent.prompts()[1], "Waiting mail");
        }),
      {
        wrapStore: (real) => ({
          startRun: (scope, input) =>
            Effect.suspend(() => {
              if (failures === 0) return real.startRun(scope, input);
              failures -= 1;
              return Effect.fail(new StudioStoreIOError({ dbPath: "/x", operation: "start_run" }));
            }),
        }),
      },
    );
  });

  it.live("forgets a Continue that still rested when its workspace was closed", () => {
    const agent = makeAgent();
    let failures = 0;
    const restMillis = 800;
    return withApp(
      agent,
      (harness) =>
        Effect.gen(function* () {
          const studio = yield* Studio;
          const chatId = yield* makeChat("Mine");
          yield* say(chatId, "Work");
          yield* waitForPrompts(agent, 1);
          agent.inputs[0]!.emitter.emitTerminal({ status: "interrupted", errorCode: "x" });
          yield* waitForRuns(chatId, (runs) => runs[0]?.status === "interrupted");
          yield* send(chatId, "Waiting mail", { from: yield* makeChat("Other") });
          failures = 1;
          yield* studio.continueWithMail({ chatId });
          yield* waitForEffect(() => Effect.sync(() => failures === 0));
          yield* harness.signOutAccount(scopeA.accountId);
          yield* harness.signInAccount(scopeA.accountId, scopeA.workspaceId);
          yield* Effect.promise(
            () => new Promise((resolve) => setTimeout(resolve, restMillis + 200)),
          );
          assert.lengthOf(agent.inputs, 1);
          yield* studio.continueWithMail({ chatId });
          yield* waitForPrompts(agent, 2);
          assert.include(agent.prompts()[1], "Waiting mail");
        }),
      {
        mailboxDelays: { ...delays, retryMillis: [restMillis, restMillis] },
        wrapStore: (real) => ({
          startRun: (scope, input) =>
            Effect.suspend(() => {
              if (failures === 0) return real.startRun(scope, input);
              failures -= 1;
              return Effect.fail(new StudioStoreIOError({ dbPath: "/x", operation: "start_run" }));
            }),
        }),
      },
    );
  });

  it.live("shows waiting mail when neither its run nor the reason can be saved", () => {
    const agent = makeAgent();
    let isFull = false;
    return withApp(
      agent,
      () =>
        Effect.gen(function* () {
          const studio = yield* Studio;
          const other = yield* makeChat("Other");
          const chatId = yield* makeChat("Unread");
          isFull = true;
          yield* send(chatId, "Keep me", { from: other });
          yield* waitForHeld(chatId, 1);
          assert.deepStrictEqual(yield* runsOf(chatId), []);
          isFull = false;
          yield* studio.continueWithMail({ chatId });
          yield* waitForPrompts(agent, 1);
          assert.include(agent.prompts()[0], "Keep me");
          assert.strictEqual(yield* heldIn(chatId), 0);
        }),
      {
        wrapStore: (real) => ({
          startRun: (scope, input) =>
            Effect.suspend(() =>
              isFull
                ? Effect.fail(new StudioStoreIOError({ dbPath: "/x", operation: "start_run" }))
                : real.startRun(scope, input),
            ),
        }),
      },
    );
  });

  it.live("rests between failed reads, gives up after a few, and looks at the next chance", () => {
    const agent = makeAgent();
    const failing = makeFailingReads();
    return withApp(
      agent,
      () =>
        Effect.gen(function* () {
          const other = yield* makeChat("Other");
          const chatId = yield* makeChat("Unread");
          failing.left = { getMadeWithTarget: 1_000 };
          yield* send(chatId, "Keep me", { from: other });
          const tries = () => 1_000 - failing.left["getMadeWithTarget"]!;
          yield* waitForEffect(() => Effect.sync(() => tries() === maxFailedWakes + 1));
          yield* settle;
          yield* settle;
          assert.strictEqual(tries(), maxFailedWakes + 1);
          assert.deepStrictEqual(yield* runsOf(chatId), []);
          failing.left = {};
          // Any run that ends lets the threads that wait be looked at.
          yield* say(other, "Something else");
          yield* waitForPrompts(agent, 1);
          agent.finish(0);
          yield* waitForPrompts(agent, 2);
          assert.include(agent.prompts()[1], "Keep me");
        }),
      { wrapStore: failing.wrapStore },
    );
  });

  it.live("cancels what waits when the person stops the thread", () => {
    const agent = makeAgent();
    return withApp(agent, (harness) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const other = yield* makeChat("Other");
        const chatId = yield* makeChat("Stopped");
        const runId = yield* say(chatId, "Work");
        yield* waitForRuns(chatId, (runs) => runs[0]?.status === "running");
        yield* studio.mailbox.send(scopeA, {
          fromChatId: chatId,
          fromRunId: runId,
          toChatId: null,
          kind: "question",
          body: "Which one?",
        });
        yield* studio.setVisibleChat(chatId);
        const tooLate = yield* send(chatId, "Too late", { from: other });
        assert.strictEqual(yield* studio.mailbox.deliveryOf(scopeA, other, tooLate.id), "waiting");
        yield* studio.cancelRun({ runId });
        yield* waitForRuns(chatId, (runs) => runs[0]?.status === "cancelled");
        yield* settle;
        assert.lengthOf(yield* runsOf(chatId), 1);
        const all = yield* store.listThreadMessages(scopeA, chatId);
        assert.deepStrictEqual(
          all.map(({ state }) => state),
          ["cancelled", "cancelled"],
        );
        assert.deepStrictEqual(yield* store.listOpenQuestionsForPerson(scopeA), []);
        // The thread says so under the stopped run, and the sender can find out.
        const page = yield* studio.getChatPage(chatId);
        assert.deepStrictEqual(page.ok && page.data.stoppedMessagesByRun, { [runId]: 1 });
        assert.isTrue(
          harness.changed.some(({ patches }) =>
            patches.some((patch) => patch.kind === "thread_messages_stopped" && patch.count === 1),
          ),
        );
        assert.strictEqual(
          yield* studio.mailbox.deliveryOf(scopeA, other, tooLate.id),
          "not_delivered",
        );
        assert.isUndefined(yield* studio.mailbox.deliveryOf(scopeA, chatId, tooLate.id));
        // What comes later is new work.
        yield* send(chatId, "New", { from: other });
        yield* waitForPrompts(agent, 2);
        assert.notInclude(agent.prompts()[1], "Too late");
        assert.include(agent.prompts()[1], "The person stopped the work this thread was on");
        assert.notInclude(agent.prompts()[1], "Go on with your work");
      }),
    );
  });

  describe("while a run that took messages is still starting", () => {
    it.live("cancels them when the person stops it", () =>
      endWhileStarting(
        (_chatId, runId) => Effect.flatMap(Studio, (studio) => studio.cancelRun({ runId })),
        (agent, chatId) =>
          Effect.gen(function* () {
            const store = yield* StudioStore;
            yield* settle;
            assert.lengthOf(agent.inputs, 0);
            assert.strictEqual((yield* runsOf(chatId))[0]?.status, "cancelled");
            const [message] = yield* store.listThreadMessages(scopeA, chatId);
            assert.strictEqual(message?.state, "cancelled");
          }).pipe(Effect.orDie),
      ),
    );

    it.live("keeps them when the thread is settled", () =>
      endWhileStarting(
        (chatId) => Effect.flatMap(Studio, (studio) => studio.archiveChat(chatId)),
        (agent, chatId) =>
          Effect.gen(function* () {
            const studio = yield* Studio;
            yield* settle;
            assert.lengthOf(agent.inputs, 0);
            assert.deepStrictEqual(yield* pendingOf(chatId), ["Taken"]);
            yield* studio.reopenChat(chatId);
            yield* waitForPrompts(agent, 1);
            assert.include(agent.prompts()[0], "Taken");
          }).pipe(Effect.orDie),
      ),
    );

    it.live("keeps them when the account signs out", () =>
      endWhileStarting(
        (_chatId, _runId, harness) => harness.signOutAccount(scopeA.accountId),
        (agent, chatId, harness) =>
          Effect.gen(function* () {
            yield* settle;
            assert.lengthOf(agent.inputs, 0);
            yield* harness.signInAccount(scopeA.accountId, scopeA.workspaceId);
            yield* waitForPrompts(agent, 1);
            assert.include(agent.prompts()[0], "Taken");
            assert.lengthOf(yield* runsOf(chatId), 2);
          }).pipe(Effect.orDie),
      ),
    );
  });

  it.live("does not take over the model and access of a message the person took back", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const chatId = yield* makeChat("Mine");
        yield* say(chatId, "Work");
        yield* waitForPrompts(agent, 1);
        const target = makeBaseTarget(undefined, "claude-code", "bigger-model");
        const queued = yield* studio.startRun({
          chatId,
          clientRequestId: "wider",
          prompt: "With everything open",
          target: { ...target, options: { ...target.options, permissionMode: "full_access" } },
        });
        assert.isTrue(queued.ok);
        if (!queued.ok) return;
        yield* studio.cancelRun({ runId: queued.data.run.runId });
        agent.finish(0);
        yield* waitForRuns(chatId, (runs) => runs[0]?.status === "completed");
        yield* send(chatId, "Mail");
        yield* waitForPrompts(agent, 2);
        assert.strictEqual(agent.inputs[1]?.target.model, "fake-model-v1");
        assert.strictEqual(agent.inputs[1]?.target.options.permissionMode, "supervised");
      }),
    );
  });

  it.live("leaves no trace of a message taken back in a thread that never ran", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        yield* fillSlots(agent);
        const root = yield* makeChat("Root");
        const { chat } = yield* store.createChildChat(scopeA, {
          parentChatId: root,
          title: "Child",
          lastTarget: makeBaseTarget(),
        });
        yield* send(chat.chatId, "Brief", { from: root, kind: "brief" });
        yield* waitForRuns(chat.chatId, (runs) => runs[0]?.status === "queued");
        const wide = makeBaseTarget(undefined, "claude-code", "bigger-model");
        const mine = yield* studio.startRun({
          chatId: chat.chatId,
          clientRequestId: "wider",
          prompt: "Open",
          target: { ...wide, options: { ...wide.options, permissionMode: "full_access" } },
        });
        assert.isTrue(mine.ok);
        if (!mine.ok) return;
        yield* studio.cancelRun({ runId: mine.data.run.runId });
        // The composer opens on this, so it is back to what the thread was made with.
        const page = yield* studio.getChatPage(chat.chatId);
        assert.deepStrictEqual(page.ok && page.data.chat.lastTarget, makeBaseTarget());
        agent.finish(0);
        yield* waitForPrompts(agent, 4);
        assert.deepInclude(agent.inputs[3]?.target, makeBaseTarget());
      }),
    );
  });

  it.live(
    "leaves mail behind an interruption to its own Continue, also after a message taken back",
    () => {
      const agent = makeAgent();
      return withApp(agent, () =>
        Effect.gen(function* () {
          const studio = yield* Studio;
          const chatId = yield* makeChat("Mine");
          yield* say(chatId, "Work");
          yield* waitForPrompts(agent, 1);
          agent.inputs[0]!.emitter.emitTerminal({ status: "interrupted", errorCode: "x" });
          yield* waitForRuns(chatId, (runs) => runs[0]?.status === "interrupted");
          yield* send(chatId, "Waiting mail", { from: yield* makeChat("Other") });
          yield* fillSlots(agent);
          const runId = yield* say(chatId, "Never mind");
          yield* studio.cancelRun({ runId });
          for (const index of [1, 2, 3]) agent.finish(index);
          yield* waitForRuns(chatId, (runs) => runs.at(-1)?.status === "cancelled");
          yield* settle;
          assert.lengthOf(agent.inputs, 4);
          // The thread says that it was interrupted, so it need not ask about the mail beside that.
          assert.strictEqual(yield* heldIn(chatId), 0);
          const [interrupted] = yield* runsOf(chatId);
          yield* studio.recoverRun({
            chatId,
            runId: interrupted!.runId,
            clientRequestId: "continue",
            mode: "continue",
          });
          yield* waitForPrompts(agent, 5);
          assert.include(agent.prompts()[4], "Waiting mail");
          const last = (yield* runsOf(chatId)).at(-1);
          assert.strictEqual(last?.recoveryOfRunId, (yield* runsOf(chatId))[0]?.runId);
          assert.strictEqual(yield* heldIn(chatId), 0);
        }),
      );
    },
  );

  describe("after work with Full access was interrupted", () => {
    const fullAccess = {
      ...makeBaseTarget(),
      options: { ...makeBaseTarget().options, permissionMode: "full_access" as const },
    };
    /** Mail waits behind the interruption, and the harness refuses the next run only. */
    const interruptedWork = (agent: ReturnType<typeof makeAgent>) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const chatId = yield* makeChat("Mine");
        const started = yield* studio.startRun({
          chatId,
          clientRequestId: "wide",
          prompt: "Work",
          target: fullAccess,
        });
        assert.isTrue(started.ok);
        yield* waitForPrompts(agent, 1);
        agent.inputs[0]!.emitter.emitTerminal({ status: "interrupted", errorCode: "x" });
        yield* waitForRuns(chatId, (runs) => runs[0]?.status === "interrupted");
        yield* send(chatId, "Waiting mail", { from: yield* makeChat("Other") });
        yield* settle;
        assert.lengthOf(agent.inputs, 1);
        return chatId;
      });
    it.live("Continue goes on supervised, also when its first try fails", () => {
      const agent = makeAgent();
      return withApp(agent, () =>
        Effect.gen(function* () {
          const studio = yield* Studio;
          const chatId = yield* interruptedWork(agent);
          yield* fillSlots(agent);
          yield* studio.cancelRun({ runId: yield* say(chatId, "Never mind") });
          for (const index of [1, 2, 3]) agent.finish(index);
          yield* settle;
          agent.control.refusals = 1;
          const continued = yield* studio.continueWithMail({ chatId });
          assert.isTrue(continued.ok);
          yield* expectSupervised(agent, chatId, 4);
        }),
      );
    });

    it.live("Retry goes on supervised, also when its first try fails", () => {
      const agent = makeAgent();
      return withApp(agent, () =>
        Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const chatId = yield* makeChat("Woken");
          yield* store.updateChat(scopeA, { chatId, lastTarget: fullAccess });
          const other = yield* makeChat("Other");
          yield* send(chatId, "Work", { from: other });
          yield* waitForPrompts(agent, 1);
          assert.strictEqual(agent.inputs[0]?.target.options.permissionMode, "full_access");
          agent.inputs[0]!.emitter.emitTerminal({ status: "interrupted", errorCode: "x" });
          yield* waitForRuns(chatId, (runs) => runs[0]?.status === "interrupted");
          yield* send(chatId, "Waiting mail", { from: other });
          agent.control.refusals = 1;
          const [run] = yield* runsOf(chatId);
          const retried = yield* studio.recoverRun({
            chatId,
            runId: run!.runId,
            clientRequestId: "retry",
            mode: "retry",
          });
          assert.isTrue(retried.ok);
          yield* expectSupervised(agent, chatId, 1);
        }),
      );
    });
  });

  it.live("asks for a model when Continue has none to go on with", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const { chatId } = yield* store.createChat(scopeA, { title: "No model" });
        yield* send(chatId, "Mail");
        yield* waitForHeld(chatId, 1);
        const continued = yield* studio.continueWithMail({ chatId });
        assert.deepStrictEqual(continued, {
          ok: false,
          error: "invalid_state",
          message: "Choose a model and send a message to go on.",
        });
        assert.strictEqual(yield* heldIn(chatId), 1);
      }),
    );
  });

  it.live("keeps what a run at work was given when Studio ends that run itself", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const chatId = yield* makeChat("At work");
        yield* send(chatId, "Given");
        yield* waitForRuns(chatId, (runs) => runs[0]?.status === "running");
        yield* studio.triggerProviderAction({ provider: "claude-code", action: "disconnect" });
        yield* waitForRuns(chatId, (runs) => runs[0]?.status === "cancelled");
        yield* settle;
        const runs = yield* runsOf(chatId);
        assert.lengthOf(runs, 1);
        assert.isNotNull(runs[0]?.startedAt);
        assert.deepStrictEqual(yield* pendingOf(chatId), []);
      }),
    );
  });

  it.live("gives the open page its model back when Stop comes before the prompt left", () => {
    const agent = makeAgent();
    agent.control.isSettingUp = true;
    return withApp(agent, (harness) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const chatId = yield* makeChat("Open");
        yield* studio.setVisibleChat(chatId);
        const wide = makeBaseTarget(undefined, "claude-code", "bigger-model");
        const started = yield* studio.startRun({
          chatId,
          clientRequestId: "wide",
          prompt: "Open",
          target: { ...wide, options: { ...wide.options, permissionMode: "full_access" } },
        });
        assert.isTrue(started.ok);
        yield* waitForRuns(chatId, (runs) => runs[0]?.status === "running");
        const [run] = yield* runsOf(chatId);
        harness.changed.length = 0;
        yield* studio.cancelRun({ runId: run!.runId });
        yield* waitForRuns(chatId, (runs) => runs[0]?.status === "cancelled");
        yield* settle;
        assert.isNull((yield* runsOf(chatId))[0]?.startedAt);
        const shown = harness.changed
          .filter(({ stream }) => stream !== "scope")
          .flatMap(({ patches }) =>
            patches.flatMap((patch) =>
              patch.kind === "chat_upserted" ? [patch.summary.chat.lastTarget] : [],
            ),
          );
        assert.deepStrictEqual(shown.at(-1), makeBaseTarget());
      }),
    );
  });

  it.live("still tells of unread mail after a message was taken back", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const chatId = yield* makeChat("Fails");
        yield* send(chatId, "UNREAD", { from: yield* makeChat("Other") });
        yield* waitForRuns(chatId, (runs) => runs[0]?.status === "running");
        agent.inputs[0]!.emitter.emitTerminal({ status: "failed", errorCode: "claude_sdk_error" });
        yield* waitForRuns(chatId, (runs) => runs[0]?.status === "failed");
        yield* fillSlots(agent);
        yield* studio.cancelRun({ runId: yield* say(chatId, "Typo") });
        agent.finish(1);
        yield* say(chatId, "Go again");
        yield* waitForPrompts(agent, 5);
        assert.include(agent.prompts()[4], "UNREAD");
      }),
    );
  });

  it.live("tells again of all one run took, and counts what no longer fits", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      () =>
        Effect.gen(function* () {
          const other = yield* makeChat("Other");
          const failNext = (chatId: string, at: number, index: number) =>
            Effect.gen(function* () {
              yield* waitForRuns(chatId, (runs) => runs[index]?.status === "running");
              agent.inputs[at]!.emitter.emitTerminal({ status: "failed", errorCode: "sdk" });
              yield* waitForRuns(chatId, (runs) => runs[index]?.status === "failed");
            });
          const big = yield* makeChat("Big");
          yield* send(big, `OLDER ${"x".repeat(10_000)}`, { from: other });
          yield* send(big, `NEWER ${"y".repeat(10_000)}`, { from: other });
          yield* failNext(big, 0, 0);
          yield* say(big, "Again");
          yield* waitForPrompts(agent, 2);
          assert.include(agent.prompts()[1], "OLDER");
          assert.include(agent.prompts()[1], "NEWER");
          assert.notInclude(agent.prompts()[1], "not shown");

          const many = yield* makeChat("Many");
          for (let index = 0; index < studioMailLimit.maxCount; index += 1) {
            yield* send(many, `MSG-${index}-`, { from: other });
          }
          yield* failNext(many, 2, 0);
          yield* send(many, "MSG-last-", { from: other });
          yield* failNext(many, 3, 1);
          yield* say(many, "Once more");
          yield* waitForPrompts(agent, 5);
          assert.notInclude(agent.prompts()[4], "MSG-0-");
          assert.include(agent.prompts()[4], "MSG-1-");
          assert.include(
            agent.prompts()[4],
            "[1 older ones are not shown. Read all of it with zeke_read_thread",
          );
        }),
      { mailboxDelays: { ...delays, wakeMillis: 500 } },
    );
  });

  it.live("lets an answer of the person's lift their Stop", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const other = yield* makeChat("Other");
        const chatId = yield* makeChat("Stopped");
        const runId = yield* say(chatId, "Work");
        yield* waitForRuns(chatId, (runs) => runs[0]?.status === "running");
        yield* studio.cancelRun({ runId });
        yield* waitForRuns(chatId, (runs) => runs[0]?.status === "cancelled");
        yield* send(chatId, "News", { from: other });
        yield* waitForPrompts(agent, 2);
        agent.finish(1);
        yield* waitForRuns(chatId, (runs) => runs[1]?.status === "completed");
        yield* send(chatId, "Yes, carry on");
        yield* waitForPrompts(agent, 3);
        agent.finish(2);
        yield* waitForRuns(chatId, (runs) => runs[2]?.status === "completed");
        yield* send(chatId, "Later report", { from: other });
        yield* waitForPrompts(agent, 4);
        assert.deepStrictEqual(
          agent.prompts().map((prompt) => prompt.includes("The person stopped the work")),
          [false, true, false, false],
        );
      }),
    );
  });

  it.live("wakes the asked thread again when what closed its question never started", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const asked = yield* makeChat("Asked");
        const { chat: asker } = yield* store.createChildChat(scopeA, {
          parentChatId: asked,
          title: "Asker",
          lastTarget: makeBaseTarget(),
        });
        const askerRun = yield* say(asker.chatId, "Work");
        yield* say(asked, "Other work");
        yield* waitForPrompts(agent, 2);
        const question = yield* studio.mailbox.send(scopeA, {
          fromChatId: asker.chatId,
          fromRunId: askerRun,
          toChatId: asked,
          kind: "question",
          body: "Which one?",
        });
        const askerAt = agent.inputs.findIndex((input) => input.chatId === asker.chatId);
        agent.finish(askerAt);
        yield* waitForRuns(asker.chatId, (runs) => runs[0]?.status === "completed");
        // The person goes on in the asking thread, so the question closes; then their run fails unread.
        agent.control.refuse = true;
        yield* say(asker.chatId, "Never mind the question");
        yield* waitForRuns(asker.chatId, (runs) => runs[1]?.status === "failed");
        agent.control.refuse = false;
        assert.strictEqual((yield* store.getThreadMessage(scopeA, question.id))?.state, "pending");
        agent.finish(1 - askerAt);
        yield* waitForRuns(asked, (runs) => runs[1]?.status === "running");
        assert.include(agent.prompts().at(-1), "Which one?");
      }),
    );
  });

  it.live("goes on with a thread whose deletion failed, though its runs are hard to read", () => {
    const agent = makeAgent();
    const failing = makeFailingReads();
    return withApp(
      agent,
      () =>
        Effect.gen(function* () {
          const studio = yield* Studio;
          yield* setMaxRunning(3);
          for (const name of ["a", "b", "c"]) {
            yield* say(yield* makeChat(name), `Fill ${name}`);
          }
          yield* waitForPrompts(agent, 3);
          const chatId = yield* makeChat("Kept");
          yield* send(chatId, "Still wanted");
          yield* waitForRuns(chatId, (runs) => runs[0]?.status === "queued");
          const deleted = yield* studio.deleteChat(chatId);
          assert.isFalse(deleted.ok);
          const [dropped] = yield* runsOf(chatId);
          assert.deepInclude(dropped, { status: "interrupted", errorCode: "delete_failed" });
          agent.finish(0);
          yield* waitForPrompts(agent, 4);
          assert.include(agent.prompts()[3], "Still wanted");
        }),
      {
        wrapStore: (real) => ({
          ...failing.wrapStore(real),
          deleteChat: () =>
            Effect.suspend(() => {
              failing.left = { listRuns: 1 };
              return Effect.fail(
                new StudioStoreIOError({ dbPath: "/x", operation: "delete_chat" }),
              );
            }),
        }),
      },
    );
  });

  it.live("hands the person a question whose thread was stopped, and tells the window", () => {
    const agent = makeAgent();
    return withApp(agent, (harness) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const asked = yield* makeChat("Asked");
        const { chat: asker } = yield* store.createChildChat(scopeA, {
          parentChatId: asked,
          title: "Asker",
          lastTarget: makeBaseTarget(),
        });
        const askerRun = yield* say(asker.chatId, "Work");
        const askedRun = yield* say(asked, "Other work");
        yield* waitForPrompts(agent, 2);
        const question = yield* studio.mailbox.send(scopeA, {
          fromChatId: asker.chatId,
          fromRunId: askerRun,
          toChatId: asked,
          kind: "question",
          body: "Which one?",
        });
        yield* studio.cancelRun({ runId: askedRun });
        assert.deepStrictEqual(
          (yield* store.listOpenQuestionsForPerson(scopeA)).map(({ id }) => id),
          [question.id],
        );
        const told = harness.changed.flatMap(({ patches }) =>
          patches.flatMap((patch) =>
            patch.kind === "questions_for_person" ? patch.questions : [],
          ),
        );
        assert.deepStrictEqual(
          told.map(({ id }) => id),
          [question.id],
        );
        // It is not undelivered: somebody still has it.
        const page = yield* studio.getChatPage(asked);
        assert.deepStrictEqual(page.ok && page.data.stoppedMessagesByRun, {});
      }),
    );
  });

  it.live("keeps mail when the person takes back a message it would have gone along with", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const chatId = yield* makeChat("Mine");
        yield* say(chatId, "Work");
        yield* waitForPrompts(agent, 1);
        const second = yield* say(chatId, "Never mind");
        yield* send(chatId, "Still here", { from: yield* makeChat("Other") });
        yield* studio.cancelRun({ runId: second });
        assert.deepStrictEqual(yield* pendingOf(chatId), ["Still here"]);
        agent.finish(0);
        yield* waitForPrompts(agent, 2);
        assert.include(agent.prompts()[1], "Still here");
        assert.notInclude(agent.prompts()[1], "Never mind");
      }),
    );
  });

  it.live("keeps mail for a settled thread until it is reopened", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const other = yield* makeChat("Other");
        const chatId = yield* makeChat("Settled");
        yield* say(chatId, "Work");
        yield* waitForPrompts(agent, 1);
        yield* send(chatId, "Before", { from: other });
        yield* studio.archiveChat(chatId);
        yield* send(chatId, "After", { from: other });
        yield* settle;
        assert.lengthOf(agent.inputs, 1);
        assert.deepStrictEqual(yield* pendingOf(chatId), ["Before", "After"]);
        yield* studio.reopenChat(chatId);
        yield* waitForPrompts(agent, 2);
        assert.include(agent.prompts()[1], "Before");
        assert.include(agent.prompts()[1], "After");
      }),
    );
  });

  it.live("never wakes a deleted thread, and shows its sub-threads at the top", () => {
    const agent = makeAgent();
    return withApp(agent, (harness) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const parent = yield* makeChat("Parent");
        const { chat: child, brief } = yield* store.createChildChat(scopeA, {
          parentChatId: parent,
          title: "Child",
          lastTarget: makeBaseTarget(),
          brief: { body: "Look into it" },
        });
        const { chat: inner } = yield* store.createChildChat(scopeA, {
          parentChatId: child.chatId,
          title: "Inner",
        });
        yield* studio.setVisibleChat(child.chatId);
        yield* send(parent, "Too late", { from: child.chatId });
        harness.changed.length = 0;
        const deleted = yield* studio.deleteChat(parent);
        assert.isTrue(deleted.ok);
        yield* settle;
        assert.deepStrictEqual(yield* runsOf(parent), []);

        const moved = harness.changed.flatMap(({ stream, patches }) =>
          patches.flatMap((patch) =>
            patch.kind === "chat_upserted"
              ? [[stream === "scope", patch.summary.chat.chatId, patch.summary.chat.parentChatId]]
              : [],
          ),
        );
        assert.deepInclude(moved, [true, child.chatId, null]);
        assert.deepInclude(moved, [false, child.chatId, null]);
        assert.deepInclude(moved, [true, inner.chatId, child.chatId]);

        // A brief wakes its thread whatever became of the one it is from, and only once.
        yield* studio.mailbox.saved(scopeA, [brief]);
        yield* waitForPrompts(agent, 1);
        assert.lengthOf(agent.inputs, 1);
        assert.include(agent.prompts()[0], "Look into it");
        assert.include(agent.prompts()[0], 'kind="brief" from_thread="Parent"');
      }),
    );
  });

  it.live("wakes only the thread's own scope, and none once it closed", () => {
    const agent = makeAgent();
    return withApp(agent, (harness) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const chatId = yield* makeChat("In A");
        yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
        yield* waitForEffect(() =>
          studio.getSnapshot.pipe(
            Effect.map(({ scope }) => scope?.workspaceId === scopeB.workspaceId),
          ),
        );
        // The same ID in another workspace is another thread.
        yield* store.createChat(scopeB, { chatId, title: "In B", lastTarget: makeBaseTarget() });
        yield* send(chatId, "For B", { scope: scopeB });
        yield* waitForPrompts(agent, 1);
        assert.lengthOf(yield* runsOf(chatId, scopeA), 0);
        assert.lengthOf(yield* runsOf(chatId, scopeB), 1);

        const closed = yield* send(chatId, "Nowhere", { scope: scopeOtherAccount }).pipe(
          Effect.flip,
        );
        assert.strictEqual(closed["_tag"], "StudioNotFoundError");

        // Signing out right after a message is saved keeps it for the next time.
        const other = yield* makeChat("Also in A");
        yield* send(other, "Later");
        yield* harness.signOutAccount(scopeA.accountId);
        yield* settle;
        assert.lengthOf(agent.inputs, 1);
        yield* harness.signInAccount(scopeA.accountId, scopeA.workspaceId);
        yield* waitForPrompts(agent, 2);
        assert.include(agent.prompts()[1], "Later");
      }),
    );
  });

  it.live("takes what fits, and the rest in the next run", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const other = yield* makeChat("Other");
        const chatId = yield* makeChat("Flooded");
        const long = "x".repeat(studioMailLimit.maxCharsEach + 5_000);
        yield* send(chatId, `One ${long}`, { from: other });
        yield* send(chatId, `Two ${long}`, { from: other });
        const third = yield* send(chatId, "Three", { from: other });
        yield* waitForPrompts(agent, 1);
        const [first] = agent.prompts();
        assert.isBelow(first!.length, studioMailLimit.maxChars + 8_000);
        assert.include(first, "more characters are not shown.");
        assert.include(first, "1 more message waits for this thread.");
        assert.notInclude(first, third.id);
        agent.finish(0);
        yield* waitForPrompts(agent, 2);
        assert.include(agent.prompts()[1], third.id);
      }),
    );
  });

  describe("across a restart", () => {
    it.live("delivers what was saved, and what a wake took but never started with", () => {
      const agent = makeAgent();
      const dirs = makeDirs();
      return Effect.gen(function* () {
        const [idle, taken] = yield* withApp(
          agent,
          () =>
            Effect.gen(function* () {
              const store = yield* StudioStore;
              const saved = yield* makeChat("Saved, not woken");
              yield* store.addThreadMessage(scopeA, {
                fromChatId: null,
                toChatId: saved,
                kind: "message",
                body: "Saved before the crash",
              });
              const claimed = yield* makeChat("Taken, not started");
              yield* store.addThreadMessage(scopeA, {
                fromChatId: null,
                toChatId: claimed,
                kind: "message",
                body: "Taken before the crash",
              });
              const { run } = yield* store.startRun(scopeA, {
                chatId: claimed,
                clientRequestId: "wake",
                prompt: "",
                target: makeBaseTarget(),
                origin: "delegation",
              });
              yield* store.claimThreadMessages(scopeA, run.runId);
              return [saved, claimed] as const;
            }),
          dirs,
        );
        yield* withApp(
          agent,
          () =>
            Effect.gen(function* () {
              yield* waitForPrompts(agent, 2);
              yield* settle;
              assert.lengthOf(agent.inputs, 2);
              assert.deepStrictEqual(yield* pendingOf(idle), []);
              assert.deepStrictEqual(yield* pendingOf(taken), []);
              assert.lengthOf(yield* runsOf(taken), 2);
            }),
          dirs,
        );
      });
    });

    it.live("delivers what was saved when the first looks for it failed", () => {
      const agent = makeAgent();
      const dirs = makeDirs();
      const failing = makeFailingReads();
      return Effect.gen(function* () {
        yield* withApp(
          agent,
          () =>
            Effect.gen(function* () {
              const store = yield* StudioStore;
              yield* store.addThreadMessage(scopeA, {
                fromChatId: null,
                toChatId: yield* makeChat("Saved, not woken"),
                kind: "message",
                body: "Saved before the crash",
              });
            }),
          dirs,
        );
        failing.left = { listChatsWithPendingThreadMessages: maxFailedWakes };
        yield* withApp(
          agent,
          () =>
            Effect.gen(function* () {
              yield* waitForPrompts(agent, 1);
              assert.include(agent.prompts()[0], "Saved before the crash");
              assert.strictEqual(failing.left["listChatsWithPendingThreadMessages"], 0);
            }),
          { ...dirs, wrapStore: failing.wrapStore },
        );
      });
    });

    it.live("leaves an interrupted thread to the person, and never sends twice", () => {
      const agent = makeAgent();
      const dirs = makeDirs();
      return Effect.gen(function* () {
        const chatId = yield* withApp(
          agent,
          () =>
            Effect.gen(function* () {
              const id = yield* makeChat("Interrupted");
              const other = yield* makeChat("Other");
              yield* send(id, "Read already", { from: other });
              yield* waitForRuns(id, (runs) => runs[0]?.status === "running");
              yield* send(id, "Came later", { from: other });
              return id;
            }),
          dirs,
        );
        yield* withApp(
          agent,
          () =>
            Effect.gen(function* () {
              const studio = yield* Studio;
              yield* settle;
              yield* send(chatId, "Newer still");
              yield* settle;
              assert.lengthOf(agent.inputs, 1);
              const [run] = yield* runsOf(chatId);
              assert.strictEqual(run?.status, "interrupted");
              assert.deepStrictEqual(yield* pendingOf(chatId), ["Came later", "Newer still"]);
              yield* studio.recoverRun({
                chatId,
                runId: run!.runId,
                clientRequestId: "go-on",
                mode: "continue",
              });
              yield* waitForPrompts(agent, 2);
              const prompt = agent.prompts()[1]!;
              const before = prompt.indexOf("so you may have read them already");
              const fresh = prompt.indexOf("These are new:");
              assert.isBelow(before, prompt.indexOf("Read already"));
              assert.isBelow(prompt.indexOf("Read already"), fresh);
              assert.isBelow(fresh, prompt.indexOf("Came later"));
            }),
          dirs,
        );
      });
    });
  });

  describe("on Antigravity, which may not run unattended", () => {
    it.live("waits until the person writes anywhere in the thread's tree", () => {
      const agent = makeAgent();
      return withApp(agent, (harness) =>
        Effect.gen(function* () {
          const { root, first, second } = yield* makeFamily;
          const elsewhere = yield* makeChat("Elsewhere");
          yield* send(first, "Mail", { from: root });
          yield* waitForHeld(first, 1);
          yield* send(first, "More", { from: root });
          yield* waitForHeld(first, 2);
          assert.isTrue(
            harness.changed.some(({ stream, patches }) =>
              patches.some((p) => stream === "scope" && p.kind === "thread_mail_held"),
            ),
          );
          // A message in another tree says nothing about this one.
          yield* say(elsewhere, "Hello");
          yield* waitForPrompts(agent, 1);
          yield* settle;
          assert.lengthOf(yield* runsOf(first), 0);
          assert.deepStrictEqual(yield* pendingOf(first), ["Mail", "More"]);

          yield* say(second, "I am here");
          yield* waitForPrompts(agent, 3);
          assert.isTrue(agent.prompts().some((prompt) => prompt.includes("More")));
          assert.strictEqual(yield* heldIn(first), 0);
        }),
      );
    });

    it.live("asks the person at once what such a thread was asked", () => {
      const agent = makeAgent();
      return withApp(agent, (harness) =>
        Effect.gen(function* () {
          const store = yield* StudioStore;
          const { root } = yield* makeFamily;
          const lead = yield* store.createChildChat(scopeA, {
            parentChatId: root,
            title: "Lead",
            lastTarget: makeBaseTarget(undefined, "antigravity"),
          });
          const asker = yield* store.createChildChat(scopeA, {
            parentChatId: lead.chat.chatId,
            title: "Asker",
            lastTarget: makeBaseTarget(),
          });
          const { run } = yield* store.startRun(scopeA, {
            chatId: asker.chat.chatId,
            clientRequestId: "req-ask",
            prompt: "Work",
            target: makeBaseTarget(),
          });
          const question = yield* (yield* Studio).mailbox.send(scopeA, {
            fromChatId: asker.chat.chatId,
            fromRunId: run.runId,
            toChatId: lead.chat.chatId,
            kind: "question",
            body: "Which one?",
          });
          yield* waitForEffect(() =>
            store
              .listOpenQuestionsForPerson(scopeA)
              .pipe(Effect.map((open) => open.some(({ id }) => id === question.id))),
          );
          assert.strictEqual(yield* heldIn(lead.chat.chatId), 0);
          assert.lengthOf(agent.inputs, 0);
          assert.isTrue(
            harness.changed.some(({ patches }) =>
              patches.some(({ kind }) => kind === "questions_for_person"),
            ),
          );
        }),
      );
    });

    it.live("wakes nothing at app start, until the person presses Continue", () => {
      const agent = makeAgent();
      const dirs = makeDirs();
      return Effect.gen(function* () {
        const family = yield* withApp(
          agent,
          () =>
            Effect.gen(function* () {
              const store = yield* StudioStore;
              const made = yield* makeFamily;
              yield* say(made.root, "Started by me");
              yield* waitForPrompts(agent, 1);
              agent.finish(0);
              yield* waitForRuns(made.root, (runs) => runs[0]?.status === "completed");
              yield* store.addThreadMessage(scopeA, {
                fromChatId: made.root,
                toChatId: made.first,
                kind: "brief",
                body: "Left over",
              });
              return made;
            }),
          dirs,
        );
        yield* withApp(
          agent,
          () =>
            Effect.gen(function* () {
              const studio = yield* Studio;
              yield* waitForHeld(family.first, 1);
              yield* settle;
              assert.lengthOf(yield* runsOf(family.first), 0);
              assert.lengthOf(agent.inputs, 1);
              const continued = yield* studio.continueWithMail({ chatId: family.first });
              assert.isTrue(continued.ok);
              yield* waitForPrompts(agent, 2);
              assert.include(agent.prompts()[1], "Left over");
              assert.strictEqual(yield* heldIn(family.first), 0);
              const [run] = yield* runsOf(family.first);
              assert.strictEqual(run?.origin, "delegation");
            }),
          dirs,
        );
      });
    });
  });

  it.live("does not go on with an interrupted retry when mail comes after a second quit", () => {
    const agent = makeAgent();
    const dirs = makeDirs();
    return Effect.gen(function* () {
      const [chatId, other] = yield* withApp(
        agent,
        () =>
          Effect.gen(function* () {
            const id = yield* makeChat("Interrupted");
            const from = yield* makeChat("Other");
            yield* send(id, "First", { from });
            yield* waitForRuns(id, (runs) => runs[0]?.status === "running");
            return [id, from] as const;
          }),
        dirs,
      );
      yield* withApp(
        agent,
        () =>
          Effect.gen(function* () {
            const studio = yield* Studio;
            const [run] = yield* runsOf(chatId);
            yield* studio.recoverRun({
              chatId,
              runId: run!.runId,
              clientRequestId: "retry",
              mode: "retry",
            });
            yield* waitForRuns(chatId, (runs) => runs[1]?.status === "running");
          }),
        dirs,
      );
      yield* withApp(
        agent,
        () =>
          Effect.gen(function* () {
            yield* send(chatId, "Second", { from: other });
            yield* settle;
            assert.lengthOf(agent.inputs, 2);
            assert.deepStrictEqual(yield* pendingOf(chatId), ["Second"]);
            assert.strictEqual((yield* runsOf(chatId)).at(-1)?.status, "interrupted");
          }),
        dirs,
      );
    });
  });

  it.live("wakes again after sleep, not during it", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const supervisor = yield* RunnerSupervisor;
        const chatId = yield* makeChat("Asleep");
        yield* supervisor.onSuspend;
        yield* send(chatId, "Good night");
        yield* settle;
        assert.lengthOf(yield* runsOf(chatId), 0);
        yield* supervisor.onResume;
        yield* waitForPrompts(agent, 1);
        assert.lengthOf(yield* runsOf(chatId), 1);
      }),
    );
  });
});

const makeRun = (fields: Partial<StudioRun>): StudioRun => ({
  runId: "r",
  chatId: "c",
  userMessageId: "m",
  assistantMessageId: null,
  clientRequestId: "q",
  requestHash: "h",
  target: makeBaseTarget(),
  origin: "delegation",
  parentRunId: null,
  recoveryOfRunId: null,
  providerSessionId: null,
  status: "failed",
  plan: null,
  errorCode: "runner_unavailable",
  errorMessage: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  startedAt: null,
  finishedAt: null,
  suspendedAt: null,
  ...fields,
});
const startedAt = "2026-01-01T00:00:00.000Z";
const historyOf = (runs: ReadonlyArray<StudioRun>) => {
  const { interrupted, failedWakes } = readWakeHistory(runs);
  return { waitsForPerson: interrupted !== null, failedWakes };
};

const before = (runs: ReadonlyArray<StudioRun>) => [...unansweredRunsBefore(runs, "next")];

describe("waking rules", () => {
  it("finds work a usage limit paused until something comes of what the person says", () => {
    const cutOff = makeRun({
      runId: "cut-off",
      status: "interrupted",
      errorCode: "provider_limit",
      startedAt,
      finishedAt: "2026-01-01T00:01:00.000Z",
    });
    const persons = (fields: Partial<StudioRun>) =>
      makeRun({
        runId: "typed",
        origin: "studio",
        startedAt,
        finishedAt: "2026-01-01T00:02:00.000Z",
        ...fields,
      });
    const pausedAfter = (...runs: ReadonlyArray<StudioRun>) =>
      pausedRunOf([cutOff, ...runs])?.runId ?? null;

    assert.strictEqual(pausedAfter(), "cut-off");
    assert.strictEqual(pausedAfter(persons({ status: "failed" })), "cut-off");
    assert.strictEqual(
      pausedAfter(persons({ status: "cancelled", errorCode: "joined_by_message" })),
      "cut-off",
    );
    assert.isNull(pausedAfter(persons({ status: "completed" })));
    assert.isNull(pausedAfter(persons({ status: "cancelled", errorCode: "user_stop" })));
    assert.strictEqual(
      pausedAfter(
        persons({
          status: "cancelled",
          errorCode: "user_stop",
          startedAt: null,
          finishedAt: "2026-01-01T00:00:30.000Z",
        }),
      ),
      "cut-off",
      "they took it back before the limit",
    );
    const interrupted = persons({
      status: "interrupted",
      errorCode: "runner_crashed",
      finishedAt: "2026-01-01T00:02:00.000Z",
    });
    assert.isNull(pausedAfter(interrupted), "the thread asks for them");
    const nextAt = (createdAt: string) => persons({ status: "failed", createdAt });
    assert.isNull(pausedAfter(interrupted, nextAt("2026-01-01T00:03:00.000Z")), "it did ask");
    assert.strictEqual(
      pausedAfter(interrupted, nextAt("2026-01-01T00:01:00.000Z")),
      "cut-off",
      "their next message was waiting already",
    );
    // The run that went on with it failed, so it is over.
    assert.isNull(
      pausedAfter(
        makeRun({
          status: "failed",
          clientRequestId: `${goOnRequestPrefix}cut-off`,
          finishedAt: "2026-01-01T00:02:00.000Z",
        }),
        persons({ status: "failed" }),
      ),
    );

    // One that never began, for a Stop kept it, changes nothing; settling the thread ends it all.
    const goesOn = (fields: Partial<StudioRun>) =>
      makeRun({
        runId: "goes-on",
        clientRequestId: `${goOnRequestPrefix}cut-off`,
        finishedAt: "2026-01-01T00:02:00.000Z",
        ...fields,
      });
    assert.strictEqual(
      pausedAfter(goesOn({ status: "cancelled", errorCode: "kept_by_stop" })),
      "cut-off",
    );
    // One with nothing left to tell its agent would end so every time, and at once.
    assert.isNull(pausedAfter(goesOn({ status: "cancelled", errorCode: "nothing_to_deliver" })));
    const settled = goesOn({ status: "interrupted", errorCode: "chat_archived" });
    const waiting = persons({
      status: "cancelled",
      errorCode: "chat_archived",
      createdAt: startedAt,
    });
    assert.isNull(pausedAfter(settled, waiting));

    // An agent stopped the thread just before the run that was to go on was saved.
    const stopped = makeRun({ runId: "stopped", status: "cancelled", errorCode: "user_stop" });
    const queued = goesOn({ status: "queued", errorCode: null, finishedAt: null });
    const late = { ...stopped, finishedAt: "2026-01-01T00:01:30.000Z" };
    assert.isTrue(isGoingOnForNothing([cutOff, late, queued], "goes-on"));
    assert.isFalse(isGoingOnForNothing([cutOff, queued], "goes-on"));

    // Their failed message may have taken its messages, whatever its agent said.
    const spoke = persons({ status: "failed", assistantMessageId: "a" });
    assert.deepStrictEqual(
      before([cutOff, spoke, makeRun({ runId: "next", recoveryOfRunId: "cut-off" })]),
      ["cut-off", "typed"],
    );
    assert.deepStrictEqual(before([cutOff, spoke, makeRun({ runId: "next" })]), []);
  });

  it("counts wakes that never had an agent, back to the last run that did", () => {
    const done = makeRun({ origin: "studio", status: "completed", startedAt });
    assert.deepStrictEqual(historyOf([]), { waitsForPerson: false, failedWakes: 0 });
    assert.deepStrictEqual(historyOf([makeRun({}), done, makeRun({}), makeRun({})]), {
      waitsForPerson: false,
      failedWakes: 2,
    });
    const crashed = makeRun({ status: "interrupted", errorCode: "app_restarted" });
    assert.strictEqual(historyOf([crashed, crashed]).failedWakes, 2);
    // Quitting says nothing against the thread.
    const quit = makeRun({ status: "interrupted", errorCode: "app_shutdown" });
    assert.deepStrictEqual(historyOf([done, quit]), { waitsForPerson: false, failedWakes: 0 });
  });

  it("waits for the person behind interrupted work, until they go on", () => {
    const cutOff = makeRun({ status: "interrupted", errorCode: "app_shutdown", startedAt });
    assert.isTrue(historyOf([cutOff]).waitsForPerson);
    assert.isTrue(historyOf([cutOff, makeRun({})]).waitsForPerson);
    // A message taken back, or one that never started, is not going on.
    const takenBack = makeRun({ origin: "studio", status: "cancelled", errorCode: "user_stop" });
    const unstarted = makeRun({ origin: "studio" });
    assert.isTrue(historyOf([cutOff, takenBack, unstarted]).waitsForPerson);
    // A message of theirs the app quit on waits for them too, started or not.
    const mine = makeRun({ origin: "studio", status: "interrupted", errorCode: "app_restarted" });
    assert.isTrue(historyOf([mine]).waitsForPerson);
    const held = makeRun({ status: "interrupted", errorCode: messagesWaitingErrorCode });
    assert.isTrue(historyOf([held]).waitsForPerson);
    assert.deepStrictEqual(historyOf([held, makeRun({ recoveryOfRunId: "held" })]), {
      waitsForPerson: false,
      failedWakes: 1,
    });
    // Tries for the same interruption count together, and go on from it.
    const retry = makeRun({ recoveryOfRunId: "held" });
    const { goesOnFrom, failedWakes } = readWakeHistory([makeRun({}), held, retry, retry]);
    assert.deepStrictEqual([goesOnFrom, failedWakes], ["held", 2]);
    // A retry the app quit on before it began leaves things as they were.
    const quitRetry = makeRun({
      status: "interrupted",
      errorCode: "app_shutdown",
      recoveryOfRunId: "held",
    });
    assert.isTrue(historyOf([held, quitRetry]).waitsForPerson);
    assert.isTrue(historyOf([held, retry, quitRetry]).waitsForPerson);
  });

  it("no longer waits behind interrupted work that was stopped since, with the least access", () => {
    const cutOff = makeRun({ status: "interrupted", errorCode: "app_restarted", startedAt });
    const stopped = makeRun({ status: "cancelled", errorCode: "user_stop" });
    const goesOn = { interrupted: null, goesOnFrom: null, failedWakes: 0 };
    assert.deepStrictEqual(readWakeHistory([cutOff, stopped]), {
      ...goesOn,
      needsLeastAccess: true,
    });
    const done = makeRun({ status: "completed", startedAt });
    assert.deepStrictEqual(readWakeHistory([cutOff, done, stopped]), {
      ...goesOn,
      needsLeastAccess: false,
    });
    // Wakes that failed before the stop say nothing about the ones since.
    assert.strictEqual(historyOf([makeRun({}), makeRun({}), stopped]).failedWakes, 0);
    assert.isTrue(historyOf([stopped, cutOff]).waitsForPerson);
  });

  it("tells the next run of what earlier ones ended with, back to the last that answered", () => {
    const ran = (fields: Partial<StudioRun>) => makeRun({ startedAt, ...fields });
    const answered = ran({ runId: "answered", status: "completed", assistantMessageId: "a" });
    const failed = ran({ runId: "failed" });
    const next = makeRun({ runId: "next", status: "queued" });
    assert.deepStrictEqual(before([failed, answered, next]), []);
    assert.deepStrictEqual(before([answered, failed, next]), ["failed"]);
    // What an agent was stopped at is not brought back.
    const stopped = ran({ runId: "stopped", status: "cancelled", errorCode: "user_stop" });
    assert.deepStrictEqual(before([failed, stopped, next]), []);
    // Runs that never had an agent hide nothing, whatever ended them.
    for (const errorCode of [
      "joined_by_message",
      "chat_archived",
      "provider_disconnected",
      "nothing_to_deliver",
      "kept_by_stop",
    ]) {
      const passed = makeRun({ runId: errorCode, status: "cancelled", errorCode });
      assert.deepStrictEqual(before([failed, passed, next]), ["failed"], errorCode);
    }
    // But a thread stopped at rest is stopped, and a message taken back is not that.
    const stop = { status: "cancelled", errorCode: "user_stop" } as const;
    assert.deepStrictEqual(before([failed, makeRun(stop), next]), []);
    assert.deepStrictEqual(before([failed, makeRun({ ...stop, origin: "studio" }), next]), [
      "failed",
    ]);
    const goesOn = makeRun({ runId: "next", status: "queued", recoveryOfRunId: "cut-off" });
    const cutOff = ran({
      runId: "cut-off",
      status: "interrupted",
      assistantMessageId: "half",
      recoveryOfRunId: "first",
    });
    assert.deepStrictEqual(before([cutOff, goesOn]), ["cut-off", "first"]);
  });

  it("uses the model of the last run that had an agent, with the narrowest access", () => {
    const wide = makeBaseTarget();
    const withMode = (permissionMode: "supervised" | "full_access", model = wide.model) => ({
      ...wide,
      model,
      options: { ...wide.options, permissionMode },
    });
    const supervised = withMode("supervised");
    const full = withMode("full_access", "other");
    const takenBack = makeRun({ origin: "studio", target: full, status: "cancelled" });
    const failed = makeRun({ origin: "studio", target: full });
    assert.deepStrictEqual(
      wakeTargetOf({ lastTarget: full, madeWith: supervised }, [takenBack, failed]),
      supervised,
    );
    assert.isNull(wakeTargetOf({ lastTarget: full, madeWith: null }, [failed]));
    assert.deepStrictEqual(
      wakeTargetOf({ lastTarget: full, madeWith: full }, [
        makeRun({ target: supervised, startedAt }),
        takenBack,
      ]),
      supervised,
    );
    assert.strictEqual(
      wakeTargetOf({ lastTarget: supervised, madeWith: full }, [
        makeRun({ target: full, startedAt }),
      ])?.options.permissionMode,
      "supervised",
    );
  });

  it("knows Stop as the last word, until the person is heard again", () => {
    const stop = { status: "cancelled", errorCode: "user_stop" } as const;
    const stopped = makeRun({ origin: "studio", ...stop, startedAt });
    const woken = makeRun({ runId: "woken", status: "completed", startedAt });
    const takenBack = makeRun({ origin: "studio", ...stop });
    const settled = makeRun({ status: "cancelled", errorCode: "chat_archived", startedAt });
    const mine = makeRun({ origin: "studio", status: "completed", startedAt });
    const next = makeRun({ runId: "next", status: "queued" });
    const isStop = (runs: ReadonlyArray<StudioRun>, hearing: ReadonlyArray<string> = []) =>
      lastWordStop([...runs, next], "next", new Set(hearing)) !== null;
    assert.isTrue(isStop([stopped]));
    assert.isTrue(isStop([mine, stopped, woken, takenBack]));
    assert.isFalse(isStop([stopped, mine]));
    assert.isFalse(isStop([mine, takenBack, settled]));
    // Stopped while it rested, with no agent at work.
    assert.isTrue(isStop([mine, makeRun(stop)]));
    assert.isFalse(isStop([makeRun(stop), mine]));
    // An answer of theirs is being heard, whoever's run took it.
    assert.isFalse(isStop([stopped, woken], ["woken"]));
  });

  it("lets only Antigravity wait for the person", () => {
    assert.isTrue(mayWake("claude-code", false));
    assert.isTrue(mayWake("codex", false));
    assert.isFalse(mayWake("antigravity", false));
    assert.isTrue(mayWake("antigravity", true));
  });
});
