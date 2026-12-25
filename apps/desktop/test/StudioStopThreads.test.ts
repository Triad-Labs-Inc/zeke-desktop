import { assert, describe, it } from "@effect/vitest";
import type { StudioThreadStatus, ZekeToolResponse } from "@zeke/shared";
import { Effect, Schema } from "effect";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { RunnerSupervisor } from "../src/main/studio/RunnerSupervisor.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { StudioBoardRun } from "../src/studioIpc.ts";
import type { AdapterRunInput, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { gitBinary, makeGitRepo } from "./studioGitTestHelpers.ts";
import {
  cleanupTempDirs,
  makeBaseTarget,
  makeTempDir,
  waitForEffect,
} from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";
import { runStudioSqlForTests } from "./studioStoreTestHelpers.ts";

afterEach(cleanupTempDirs);

/**
 * Sub-threads that report, and Stop, through the whole of Main with a real
 * store. Every run is held until the test ends it.
 */

const makeAgent = () => {
  const inputs: Array<AdapterRunInput> = [];
  const endings = new Map<string, (status: "completed" | "failed", words: string) => void>();
  /** What a stopped run waits for before it ends. */
  const control: { cancelling: Promise<void> | undefined } = { cancelling: undefined };
  const fake = makeFakeAdapter({ provider: "claude-code", generateTitle: null });
  const adapter: HarnessAdapter = {
    ...fake,
    // One that may work in a repository its parent has nothing to do with (`readOnlyAgents.ts`).
    probeCapability: async () => ({ ...(await fake.probeCapability()), version: "2.1.358" }),
    startRun: async (input) => {
      inputs.push(input);
      input.emitter.emitStarted();
      input.emitter.emitPromptHandedOver();
      const done = new Promise<void>((resolve) => {
        endings.set(input.runId, (status, words) => {
          input.emitter.emitTextDelta(words);
          input.emitter.emitTerminal({ status, errorCode: null, errorMessage: "Secret detail" });
          resolve();
        });
      });
      return {
        cancel: async () => {
          await control.cancelling;
          input.emitter.emitTerminal({ status: "cancelled" });
        },
        done,
      };
    },
  };
  const inputOf = (chatId: string) => inputs.findLast((input) => input.chatId === chatId);
  const end = (status: "completed" | "failed") => (chatId: string, words: string) =>
    endings.get(inputOf(chatId)?.runId ?? "")?.(status, words);
  return {
    adapters: [adapter],
    control,
    inputs,
    inputOf,
    promptOf: (chatId: string) => inputOf(chatId)?.prompt ?? "",
    runsOf: (chatId: string) => inputs.filter((input) => input.chatId === chatId).length,
    finish: end("completed"),
    fail: end("failed"),
  };
};
type Agent = ReturnType<typeof makeAgent>;
type App = Studio | StudioStore | RunnerSupervisor;

const withApp = <A, E>(
  agent: Agent,
  work: Effect.Effect<A, E, App>,
  options?: Parameters<typeof makeStudioHarness>[0],
) =>
  Effect.gen(function* () {
    yield* (yield* RunnerSupervisor).waitUntilReady();
    yield* (yield* Studio).getCapabilities(true);
    return yield* work;
  }).pipe(
    Effect.provide(
      makeStudioHarness({
        adapters: () => agent.adapters,
        mailboxDelays: { wakeMillis: 20, retryMillis: [20, 20] },
        ...options,
      }).layer,
    ),
  );
const makeDirs = () => ({
  storageRoot: makeTempDir("zeke-stop-db-"),
  studioRoot: makeTempDir("zeke-stop-root-"),
});
const pause = (millis: number) =>
  Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, millis)));
/** Longer than any wake takes, for what must not happen. */
const settle = pause(150);

const waitForRun = (agent: Agent, chatId: string, count = 1) =>
  waitForEffect(() => Effect.sync(() => agent.runsOf(chatId) >= count), 15_000);

const say = (agent: Agent, chatId: string, prompt = "Go") =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const before = agent.runsOf(chatId);
    const started = yield* studio.startRun({
      chatId,
      clientRequestId: `say-${chatId}-${agent.inputs.length}`,
      prompt,
      target: makeBaseTarget(),
    });
    if (!started.ok) return yield* Effect.die(new Error(started.message));
    yield* waitForRun(agent, chatId, before + 1);
    return started.data.run.runId;
  });

const makeMain = (
  agent: Agent,
  place?: { readonly projectId: string; readonly codebaseId: string },
  prompt?: string,
) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const chat = yield* studio.createChat({ title: "Main", ...place });
    if (!chat.ok) return yield* Effect.die(new Error(chat.message));
    yield* say(agent, chat.data.chatId, prompt);
    return chat.data.chatId;
  });

const callTool = (
  agent: Agent,
  chatId: string,
  tool: string,
  args: Readonly<Record<string, unknown>>,
) => Effect.promise(() => agent.inputOf(chatId)!.zekeTools!.execute(tool, args));
const Started = Schema.Struct({ threadId: Schema.String });
const idOf = (answer: ZekeToolResponse) =>
  Schema.decodeUnknownSync(Started)(answer.ok ? answer.data : answer).threadId;
/** A thread the agent at work in `chatId` starts, at work once this ends. */
const startIn = (
  agent: Agent,
  chatId: string,
  title: string,
  args: Readonly<Record<string, unknown>> = {},
) =>
  Effect.gen(function* () {
    const id = idOf(
      yield* callTool(agent, chatId, "zeke_start_thread", {
        title,
        brief: `Do ${title}.`,
        ...args,
      }),
    );
    yield* waitForRun(agent, id);
    return id;
  });

const statusOf = (chatId: string) =>
  Effect.gen(function* () {
    return (yield* (yield* StudioStore).describeThreads(scopeA, [chatId])).get(chatId)?.status;
  });
const waitForStatus = (chatId: string, status: StudioThreadStatus) =>
  waitForEffect(() => statusOf(chatId).pipe(Effect.map((now) => now === status)));
const openIn = (chatId: string) =>
  Effect.gen(function* () {
    const counts = yield* (yield* StudioStore).countThreadsInside(scopeA, [chatId]);
    return counts.get(chatId)?.open;
  });
const stop = (chatId: string) =>
  Effect.gen(function* () {
    const stopped = yield* (yield* Studio).stopThread({ chatId });
    if (!stopped.ok) return yield* Effect.die(new Error(stopped.message));
    return stopped.data;
  });

/** Main at work, with `outer` inside it and `inner` inside that, all at work. */
const makeThree = (agent: Agent) =>
  Effect.gen(function* () {
    const main = yield* makeMain(agent);
    const outer = yield* startIn(agent, main, "Outer");
    const inner = yield* startIn(agent, outer, "Inner");
    return { main, outer, inner };
  });

describe("a parent and its sub-threads", () => {
  it.live("wakes once for reports that come together, and knows whom it still waits for", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const main = yield* makeMain(agent);
        const [one, two, three] = [
          yield* startIn(agent, main, "One"),
          yield* startIn(agent, main, "Two"),
          yield* startIn(agent, main, "Three"),
        ];
        agent.finish(one, "One is ready.");
        yield* waitForStatus(one, "done");
        // It is at work, so it hears of this after its turn.
        yield* settle;
        assert.strictEqual(agent.runsOf(main), 1);
        agent.finish(two, "Two is ready.");
        yield* waitForStatus(two, "done");
        agent.finish(main, "I wait for the others.");
        yield* waitForRun(agent, main, 2);

        const both = agent.promptOf(main);
        assert.include(both, "One is ready.");
        assert.include(both, "Two is ready.");
        assert.match(both, /kind="report" from_thread="One"[^>]* outcome="finished"/);
        assert.include(both, 'You still wait for 1 thread: "Three" (working).');
        agent.finish(main, "Two of three.");
        yield* waitForStatus(main, "waiting_for_threads");

        agent.finish(three, "Three is ready.");
        yield* waitForRun(agent, main, 3);
        assert.include(agent.promptOf(main), "Three is ready.");
        // Its history has the others, and what is new comes after that.
        const news = agent.promptOf(main).split("<threads_under_this_one>").at(-1);
        assert.notInclude(news, "One is ready.");
        assert.include(agent.promptOf(main), "You wait for no thread under this one.");
        agent.finish(main, "All done.");
        yield* waitForStatus(main, "done");
        yield* settle;
        assert.strictEqual(agent.runsOf(main), 3);
      }),
    );
  });

  it.live("a report climbs one level at a time, and more work is reported again", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const { main, outer, inner } = yield* makeThree(agent);
        agent.finish(main, "Waiting.");
        agent.finish(outer, "Waiting too.");
        yield* waitForStatus(outer, "waiting_for_threads");
        agent.finish(inner, "Inner is ready.");
        yield* waitForRun(agent, outer, 2);
        yield* settle;
        assert.strictEqual(agent.runsOf(main), 1);
        agent.finish(outer, "Outer is ready.");
        yield* waitForRun(agent, main, 2);
        assert.include(agent.promptOf(main), "Outer is ready.");
        assert.notInclude(agent.promptOf(main), "Inner is ready.");

        yield* (yield* Studio).mailbox.send(scopeA, {
          fromChatId: main,
          toChatId: outer,
          kind: "message",
          body: "Now do the footer.",
        });
        yield* waitForRun(agent, outer, 3);
        assert.include(agent.promptOf(outer), "Now do the footer.");
        assert.include(agent.promptOf(outer), "is more work for you");
        agent.finish(main, "Waiting again.");
        agent.finish(outer, "The footer is ready.");
        yield* waitForRun(agent, main, 3);
        assert.include(agent.promptOf(main), "The footer is ready.");
      }),
    );
  });

  it.live("hears plainly of one that failed, without the error itself", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const { main, outer, inner } = yield* makeThree(agent);
        agent.finish(main, "Waiting.");
        agent.fail(outer, "I got as far as the header.");
        yield* waitForRun(agent, main, 2);
        const prompt = agent.promptOf(main);
        assert.include(prompt, 'outcome="failed"');
        assert.include(prompt, "I got as far as the header.");
        assert.include(prompt, "Do not pass over it.");
        assert.notInclude(prompt, "Secret detail");
        assert.strictEqual(yield* statusOf(inner), "working");
      }),
    );
  });

  it.live("hears that its message never reached one that may do more by now", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const main = yield* makeMain(agent);
        const child = yield* startIn(agent, main, "Child");
        agent.finish(child, "The first part is ready.");
        yield* waitForStatus(child, "done");
        const target = makeBaseTarget();
        const typed = yield* (yield* Studio).startRun({
          chatId: child,
          clientRequestId: "with-more-access",
          prompt: "This as well",
          target: { ...target, options: { ...target.options, permissionMode: "full_access" } },
        });
        assert.isTrue(typed.ok);
        yield* waitForRun(agent, child, 2);
        agent.finish(child, "That is ready too.");
        yield* waitForStatus(child, "done");
        agent.finish(main, "Waiting.");
        yield* waitForRun(agent, main, 2);
        assert.include(agent.promptOf(main), "That is ready too.");
        // As one sent right before the person gave the thread more access.
        yield* (yield* Studio).mailbox.send(scopeA, {
          fromChatId: main,
          fromRunId: agent.inputOf(main)!.runId,
          toChatId: child,
          kind: "message",
          body: "Now the footer.",
        });
        agent.finish(main, "Waiting for the footer.");
        yield* waitForRun(agent, main, 3);
        assert.include(agent.promptOf(main), 'never got what "Main" last wrote to it');
        assert.include(agent.promptOf(main), "You wait for no thread under this one.");
        assert.strictEqual(agent.runsOf(child), 2);
        agent.finish(main, "I do it myself.");
        yield* settle;
        assert.strictEqual(agent.runsOf(main), 3);
      }),
    );
  });

  it.live("hears that the person settled or deleted one before it was done", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const studio = yield* Studio;
        const main = yield* makeMain(agent);
        const settled = yield* startIn(agent, main, "Settled one");
        const deleted = yield* startIn(agent, main, "Deleted one");
        agent.finish(main, "Waiting.");
        yield* waitForStatus(main, "waiting_for_threads");
        assert.isTrue((yield* studio.archiveChat(settled)).ok);
        yield* waitForRun(agent, main, 2);
        assert.include(agent.promptOf(main), 'outcome="settled"');
        assert.include(agent.promptOf(main), "You still wait for 1 thread");
        agent.finish(main, "Waiting on.");
        assert.isTrue((yield* studio.deleteChat(deleted)).ok);
        yield* waitForRun(agent, main, 3);
        assert.include(agent.promptOf(main), 'from_thread="Deleted one"');
        assert.include(agent.promptOf(main), 'outcome="deleted"');
      }),
    );
  });

  it.live("counts for the threads above when one between them is settled, and back", () => {
    const agent = makeAgent();
    const harness = makeStudioHarness({
      adapters: () => agent.adapters,
      mailboxDelays: { wakeMillis: 20, retryMillis: [20, 20] },
    });
    return Effect.gen(function* () {
      yield* (yield* RunnerSupervisor).waitUntilReady();
      const studio = yield* Studio;
      const { main, outer, inner } = yield* makeThree(agent);
      const deep = yield* startIn(agent, inner, "Deep");
      const shown = () =>
        harness.changed
          .flatMap(({ patches }) => patches)
          .findLast(
            (patch) => patch.kind === "chat_upserted" && patch.summary.chat.chatId === deep,
          );
      for (const [change, expected] of [
        [studio.archiveChat(inner), outer],
        [studio.archiveChat(outer), main],
        [studio.reopenChat(inner), undefined],
      ] as const) {
        harness.changed.length = 0;
        assert.isTrue((yield* change).ok);
        const patch = shown();
        assert.isTrue(patch?.kind === "chat_upserted", "Its row was not brought up to date");
        const { chats } = yield* studio.getSnapshot;
        const listed = chats.find(({ chat }) => chat.chatId === deep)?.insideChatId;
        assert.strictEqual(listed, expected);
        if (patch?.kind === "chat_upserted") {
          assert.strictEqual(patch.summary.insideChatId, expected);
        }
      }
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("goes on without a parent that is gone, and keeps the report of a settled one", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const { main, outer, inner } = yield* makeThree(agent);
        assert.isTrue((yield* studio.archiveChat(outer)).ok);
        assert.isTrue((yield* studio.deleteChat(main)).ok);
        assert.isNull((yield* store.getChat(scopeA, outer))?.parentChatId);
        agent.finish(inner, "Inner is ready.");
        yield* waitForStatus(inner, "done");
        yield* settle;
        assert.strictEqual(agent.runsOf(outer), 1);
        assert.isTrue((yield* studio.reopenChat(outer)).ok);
        yield* waitForRun(agent, outer, 2);
        assert.include(agent.promptOf(outer), "Inner is ready.");
      }),
    );
  });

  it.live.skipIf(gitBinary === null)(
    "says where the work is, in its own repository or another, which stops and wakes the same",
    () => {
      const agent = makeAgent();
      const [site, api] = [makeGitRepo("site"), makeGitRepo("api")];
      let picked = site;
      return withApp(
        agent,
        Effect.gen(function* () {
          const studio = yield* Studio;
          const project = yield* studio.createProject({ name: "Launch" });
          if (!project.ok) return yield* Effect.die(new Error(project.message));
          const { projectId } = project.data;
          const linked: Array<string> = [];
          for (const folder of [site, api]) {
            picked = folder;
            assert.isTrue((yield* studio.pickCodebaseFolder({ expectedScope: scopeA })).ok);
            const attached = yield* studio.attachProjectCodebase({
              projectId,
              rootPath: folder,
              trustConfirmed: true,
            });
            if (!attached.ok) return yield* Effect.die(new Error(attached.message));
            linked.push(attached.data.codebaseId);
          }
          const main = yield* makeMain(agent, { projectId, codebaseId: linked[0]! });
          const own = yield* startIn(agent, main, "Footer");
          const other = yield* startIn(agent, main, "Endpoint", { repository: "api" });
          writeFileSync(path.join(agent.inputOf(own)!.workDir, "footer.md"), "Foot\n");
          agent.finish(own, "The footer is written.");
          agent.finish(other, "The endpoint is there.");
          yield* waitForStatus(own, "done");
          yield* waitForStatus(other, "done");
          agent.finish(main, "Waiting.");
          yield* waitForRun(agent, main, 2);
          const prompt = agent.promptOf(main);
          assert.match(
            prompt,
            /outcome="finished" repository="site" branch="feat\/footer" uncommitted_files="1"/,
          );
          assert.match(
            prompt,
            /outcome="finished" repository="api" branch="feat\/endpoint" uncommitted_files="0"/,
          );

          const send = (body: string) =>
            studio.mailbox.send(scopeA, {
              fromChatId: main,
              toChatId: other,
              kind: "message",
              body,
            });
          yield* send("Now test it.");
          yield* waitForRun(agent, other, 2);
          assert.isTrue((yield* callTool(agent, main, "zeke_stop_thread", { thread: other })).ok);
          yield* waitForStatus(other, "stopped");
          yield* send("Document it instead.");
          yield* waitForRun(agent, other, 3);
          assert.include(agent.promptOf(other), "The thread above stopped the work");
          assert.strictEqual(
            agent.inputOf(other)?.workDir,
            agent.inputs.find(({ chatId }) => chatId === other)?.workDir,
          );
          agent.finish(main, "Waiting again.");
          agent.finish(other, "It is documented.");
          yield* waitForRun(agent, main, 3);
          return assert.include(agent.promptOf(main), "It is documented.");
        }),
        { pickFolder: () => Effect.succeed(picked) },
      );
    },
    30_000,
  );
});

describe("Stop", () => {
  it.live("ends everything inside at every level, says how many, and nothing starts again", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const { main, outer, inner } = yield* makeThree(agent);
        assert.isTrue((yield* studio.updateSettings({ maxRunningThreads: 3 })).ok);
        // No slot is free for this one.
        const queued = idOf(
          yield* callTool(agent, inner, "zeke_start_thread", { title: "Queued", brief: "Later." }),
        );
        yield* waitForEffect(() =>
          store
            .listRuns(scopeA, queued)
            .pipe(Effect.map((runs) => runs.at(-1)?.status === "queued")),
        );
        assert.deepStrictEqual(yield* stop(main), { stopped: true, stoppedInside: 3 });
        for (const chatId of [outer, inner, queued]) yield* waitForStatus(chatId, "stopped");
        yield* waitForStatus(main, "stopped");
        yield* settle;
        assert.lengthOf(agent.inputs, 3);
        assert.strictEqual(yield* openIn(main), 0);
        assert.deepStrictEqual(yield* store.listChatsWithPendingThreadMessages(scopeA), []);
        assert.deepStrictEqual(yield* stop(main), { stopped: false, stoppedInside: 0 });

        yield* say(agent, main, "What happened?");
        const prompt = agent.promptOf(main);
        assert.include(prompt, 'so they send no report: "Outer".');
        assert.include(prompt, "What happened?");
        yield* say(agent, outer, "You go on, though.");
        agent.finish(outer, "Outer went on.");
        yield* waitForStatus(outer, "done");
        agent.finish(main, "I see.");
        yield* waitForRun(agent, main, 3);
        assert.include(agent.promptOf(main), "Outer went on.");
      }),
    );
  });

  it.live("of a sub-thread tells the one above it, once, and leaves the others at work", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const { main, outer, inner } = yield* makeThree(agent);
        const beside = yield* startIn(agent, main, "Beside");
        agent.finish(main, "Waiting.");
        agent.finish(outer, "Waiting too.");
        yield* waitForStatus(outer, "waiting_for_threads");
        // `outer` has no run of its own now, and is stopped all the same.
        assert.deepStrictEqual(yield* stop(outer), { stopped: false, stoppedInside: 1 });
        yield* waitForRun(agent, main, 2);
        const prompt = agent.promptOf(main);
        assert.match(prompt, /from_thread="Outer"[^>]* outcome="stopped"/);
        assert.include(prompt, "Do not start that work again unless they ask you to.");
        assert.include(prompt, 'You still wait for 1 thread: "Beside" (working).');
        yield* waitForStatus(inner, "stopped");
        yield* settle;
        assert.deepStrictEqual([agent.runsOf(outer), agent.runsOf(main)], [1, 2]);
        assert.strictEqual(yield* statusOf(beside), "working");
      }),
    );
  });

  it.live("says how many messages went undelivered, also in a thread that rested", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const { main, outer } = yield* makeThree(agent);
        agent.finish(main, "Waiting.");
        yield* waitForStatus(main, "waiting_for_threads");
        // Saved, and nobody was told to deliver it yet.
        yield* store.addThreadMessage(scopeA, {
          fromChatId: outer,
          toChatId: main,
          kind: "message",
          body: "Not read yet",
        });
        yield* stop(main);
        const noted = yield* store.countStoppedThreadMessages(scopeA, main);
        assert.deepStrictEqual(Object.values(noted), [1]);
        yield* settle;
        assert.strictEqual(agent.runsOf(main), 1);
      }),
    );
  });

  it.live(
    "catches a thread started in the very moment of it",
    () => {
      const agent = makeAgent();
      return withApp(
        agent,
        Effect.gen(function* () {
          const main = yield* makeMain(agent);
          for (const wait of [0, 0, 1, 2, 4, 8, 15, 25]) {
            const before = agent.runsOf(main);
            const starting = [0, 1, 2].map((index) =>
              agent.inputOf(main)!.zekeTools!.execute("zeke_start_thread", {
                title: `Late ${wait} ${index}`,
                brief: "Work.",
              }),
            );
            yield* pause(wait);
            yield* stop(main);
            yield* Effect.promise(() => Promise.allSettled(starting));
            yield* waitForStatus(main, "stopped");
            yield* pause(60);
            yield* waitForEffect(() => openIn(main).pipe(Effect.map((open) => open === 0)));
            yield* say(agent, main);
            assert.strictEqual(agent.runsOf(main), before + 1);
          }
        }),
      );
    },
    30_000,
  );

  it.live("holds while a folder is still being made, also when the app quits meanwhile", () => {
    const agent = makeAgent();
    const dirs = makeDirs();
    const gate = Promise.withResolvers<void>();
    let isHeld = false;
    return Effect.gen(function* () {
      const [main, child] = yield* withApp(
        agent,
        Effect.gen(function* () {
          const store = yield* StudioStore;
          const id = yield* makeMain(agent);
          isHeld = true;
          const started = idOf(
            yield* callTool(agent, id, "zeke_start_thread", {
              title: "Setting up",
              brief: "Work.",
            }),
          );
          yield* waitForEffect(() =>
            store
              .listRuns(scopeA, started)
              .pipe(Effect.map((runs) => runs.at(-1)?.status === "starting")),
          );
          // It answers at once, though that run can't end yet.
          assert.deepStrictEqual(yield* stop(id), { stopped: true, stoppedInside: 1 });
          assert.strictEqual((yield* store.listRuns(scopeA, started)).at(-1)?.status, "cancelling");
          yield* waitForStatus(id, "stopped");
          isHeld = false;
          gate.resolve();
          return [id, started] as const;
        }),
        {
          ...dirs,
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
      yield* withApp(
        agent,
        Effect.gen(function* () {
          yield* settle;
          assert.strictEqual(agent.runsOf(child), 0);
          assert.strictEqual(yield* statusOf(child), "stopped");
          assert.strictEqual(yield* openIn(main), 0);
        }),
        dirs,
      );
    });
  });

  it.live("an agent stops what it started, and nothing else, without a report of it", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const { main, outer, inner } = yield* makeThree(agent);
        const other = yield* makeMain(agent);
        const stopFrom = (chatId: string, thread: string) =>
          callTool(agent, chatId, "zeke_stop_thread", { thread });
        for (const [from, thread] of [
          [main, inner],
          [main, main],
          [main, other],
          [inner, outer],
          [outer, main],
          [main, "missing"],
        ] as const) {
          assert.isFalse((yield* stopFrom(from, thread)).ok);
        }
        assert.strictEqual(yield* openIn(main), 2);

        const stopped = yield* stopFrom(main, outer);
        assert.deepInclude(stopped.ok ? stopped.data : {}, {
          title: "Outer",
          stopped: true,
          threadsStoppedInside: 1,
        });
        assert.isTrue((yield* stopFrom(main, outer)).ok);
        yield* waitForStatus(inner, "stopped");
        yield* waitForStatus(outer, "stopped");
        agent.finish(main, "Enough.");
        yield* waitForStatus(main, "done");
        yield* settle;
        assert.strictEqual(agent.runsOf(main), 1);
      }),
    );
  });
});

describe("a message that waits for the person's word, to a thread in another tree", () => {
  /** What the person does to the thread it is for, or to the tree that is in. */
  const endings = {
    "stop that thread": (inner: string) => stop(inner),
    "stop its whole tree": (_inner: string, top: string) => stop(top),
    "settle it": (inner: string) =>
      Effect.flatMap(Studio, (studio) => studio.archiveChat(inner)).pipe(
        Effect.map(({ ok }) => assert.isTrue(ok)),
      ),
    "delete it": (inner: string) =>
      Effect.flatMap(Studio, (studio) => studio.deleteChat(inner)).pipe(
        Effect.map(({ ok }) => assert.isTrue(ok)),
      ),
  };
  it.live.each(Object.entries(endings))(
    "holds back its sender's report only until they %s",
    ([, endIt]) => {
      const agent = makeAgent();
      const dirs = makeDirs();
      return withApp(
        agent,
        Effect.gen(function* () {
          const top = yield* makeMain(agent);
          const receiver = yield* startIn(agent, top, "Receiver");
          const words = "Please ask the other one";
          const main = yield* makeMain(agent, undefined, words);
          const sender = yield* startIn(agent, main, "Sender");
          const write = (message: string) =>
            callTool(agent, sender, "zeke_send_message", {
              thread: receiver,
              message,
              askedFor: words,
            });
          assert.isTrue((yield* write("Look at this.")).ok);
          // It reads that one, so only what is paused still waits for it.
          agent.finish(receiver, "Ready for more.");
          yield* waitForRun(agent, receiver, 2);
          runStudioSqlForTests(
            dirs.storageRoot,
            scopeA,
            "UPDATE thread_talks SET low_runs = 100, high_runs = 100",
          );
          assert.include(JSON.stringify(yield* write("And this.")), "waiting_for_person");
          agent.finish(main, "Waiting.");
          agent.finish(sender, "I asked the other one.");
          yield* waitForStatus(sender, "waiting_for_person");
          yield* settle;
          assert.strictEqual(agent.runsOf(main), 1);
          yield* endIt(receiver, top);
          yield* waitForRun(agent, main, 2);
          assert.include(agent.promptOf(main), "I asked the other one.");
          assert.strictEqual(yield* statusOf(sender), "done");
        }),
        dirs,
      );
    },
  );
});

describe("after Stop", () => {
  it.live("a thread that was cut off takes more work, but without the access it had", () => {
    const agent = makeAgent();
    const dirs = makeDirs();
    return Effect.gen(function* () {
      const { main, outer } = yield* withApp(
        agent,
        Effect.gen(function* () {
          const store = yield* StudioStore;
          const id = yield* makeMain(agent);
          const target = makeBaseTarget();
          const { chat, brief } = yield* store.createChildChat(scopeA, {
            parentChatId: id,
            title: "Outer",
            lastTarget: {
              ...target,
              options: { ...target.options, permissionMode: "full_access" },
            },
            brief: { body: "Do it." },
          });
          yield* (yield* Studio).mailbox.saved(scopeA, [brief]);
          yield* waitForRun(agent, chat.chatId);
          assert.strictEqual(
            agent.inputOf(chat.chatId)?.target.options.permissionMode,
            "full_access",
          );
          return { main: id, outer: chat.chatId };
        }),
        dirs,
      );
      yield* withApp(
        agent,
        Effect.gen(function* () {
          assert.strictEqual(yield* statusOf(outer), "interrupted");
          assert.deepStrictEqual(yield* stop(main), { stopped: true, stoppedInside: 1 });
          yield* settle;
          assert.lengthOf(agent.inputs, 2);
          yield* (yield* Studio).mailbox.send(scopeA, {
            fromChatId: main,
            toChatId: outer,
            kind: "message",
            body: "Do this instead.",
          });
          yield* waitForRun(agent, outer, 2);
          const input = agent.inputOf(outer);
          assert.include(input?.prompt, "Do this instead.");
          assert.include(input?.prompt, "The person stopped the work this thread was on");
          assert.include(input?.prompt, "Do the new work the thread above gives you");
          assert.strictEqual(input?.target.options.permissionMode, "supervised");
          agent.finish(outer, "Noted.");
          yield* waitForStatus(outer, "done");
        }),
        dirs,
      );
    });
  });

  it.live("a thread its own parent stopped takes up what that asks of it, also at rest", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const { main, outer, inner } = yield* makeThree(agent);
        const beside = yield* startIn(agent, main, "Beside");
        // `outer` rests while `inner` works, and `beside` is at work itself.
        agent.finish(outer, "Waiting.");
        yield* waitForStatus(outer, "waiting_for_threads");
        for (const thread of [outer, beside]) {
          assert.isTrue((yield* callTool(agent, main, "zeke_stop_thread", { thread })).ok);
          yield* waitForStatus(thread, "stopped");
          yield* (yield* Studio).mailbox.send(scopeA, {
            fromChatId: main,
            toChatId: thread,
            kind: "message",
            body: "Go on after all.",
          });
          yield* waitForRun(agent, thread, 2);
          assert.include(agent.promptOf(thread), "Go on after all.");
          assert.include(agent.promptOf(thread), "The thread above stopped the work");
          assert.notInclude(agent.promptOf(thread), "Do not take that work up");
        }
        yield* waitForStatus(inner, "stopped");
      }),
    );
  });

  it.live("a report it had not read comes with the person's next message, and wakes nobody", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const { main, outer, inner } = yield* makeThree(agent);
        agent.finish(inner, "Inner is ready.");
        yield* waitForStatus(inner, "done");
        yield* stop(main);
        yield* waitForStatus(outer, "stopped");
        yield* settle;
        assert.lengthOf(agent.inputs, 3);
        assert.strictEqual(yield* openIn(main), 0);
        yield* say(agent, outer, "Where were you?");
        assert.include(agent.promptOf(outer), "Inner is ready.");
        assert.include(agent.promptOf(outer), "Where were you?");
      }),
    );
  });
});

const heldIn = (chatId: string) =>
  Effect.gen(function* () {
    return (yield* (yield* Studio).getSnapshot).heldMailByChat?.[chatId] ?? 0;
  });

describe("a report to a thread that was stopped", () => {
  it.live("waits for the person when they stopped it, and those above it are told so", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const { main, outer, inner } = yield* makeThree(agent);
        const beside = yield* startIn(agent, main, "Beside");
        yield* stop(outer);
        yield* waitForStatus(outer, "stopped");
        yield* waitForStatus(inner, "stopped");
        // On its own, a thread inside it is gone on with, and has something to report.
        yield* say(agent, inner, "You go on, though.");
        agent.finish(inner, "Inner is ready.");
        yield* waitForEffect(() => heldIn(outer).pipe(Effect.map((held) => held === 1)));
        assert.strictEqual(yield* statusOf(outer), "waiting_for_person");
        yield* settle;
        assert.strictEqual(agent.runsOf(outer), 1);

        const before = agent.runsOf(main);
        agent.finish(main, "Waiting.");
        yield* waitForRun(agent, main, before + 1);
        agent.finish(beside, "Beside is ready.");
        agent.finish(main, "Waiting.");
        yield* waitForRun(agent, main, before + 2);
        assert.include(agent.promptOf(main), '"Outer" (waits for the person)');

        assert.isTrue((yield* (yield* Studio).continueWithMail({ chatId: outer })).ok);
        yield* waitForRun(agent, outer, 2);
        assert.include(agent.promptOf(outer), "Inner is ready.");
        assert.strictEqual(yield* heldIn(outer), 0);
        // They went on with it, so the next one wakes it as usual.
        agent.finish(outer, "Going on.");
        yield* say(agent, inner, "One more thing.");
        agent.finish(inner, "That too.");
        yield* waitForRun(agent, outer, 3);
      }),
    );
  });

  it.live("waits until they write above it too, also over a restart", () => {
    const agent = makeAgent();
    const dirs = makeDirs();
    return Effect.gen(function* () {
      const { main, outer } = yield* withApp(
        agent,
        Effect.gen(function* () {
          const made = yield* makeThree(agent);
          yield* stop(made.main);
          yield* waitForStatus(made.main, "stopped");
          yield* waitForStatus(made.inner, "stopped");
          yield* say(agent, made.inner, "You go on, though.");
          agent.finish(made.inner, "Inner is ready.");
          yield* waitForEffect(() => heldIn(made.outer).pipe(Effect.map((held) => held === 1)));
          return made;
        }),
        dirs,
      );
      yield* withApp(
        agent,
        Effect.gen(function* () {
          yield* waitForEffect(() => heldIn(outer).pipe(Effect.map((held) => held === 1)));
          yield* settle;
          assert.strictEqual(agent.runsOf(outer), 1);
          yield* say(agent, main, "Go on, all of you.");
          yield* waitForRun(agent, outer, 2);
          assert.include(agent.promptOf(outer), "Inner is ready.");
        }),
        dirs,
      );
    });
  });

  it.live("wakes one that only its parent's agent stopped", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const { main, outer, inner } = yield* makeThree(agent);
        yield* stopFrom(agent, main, outer);
        yield* waitForStatus(outer, "stopped");
        yield* waitForStatus(inner, "stopped");
        yield* say(agent, inner, "You go on, though.");
        agent.finish(inner, "Inner is ready.");
        yield* waitForRun(agent, outer, 2);
      }),
    );
  });
});

const stopFrom = (agent: Agent, chatId: string, thread: string) =>
  callTool(agent, chatId, "zeke_stop_thread", { thread }).pipe(
    Effect.map((answer) => assert.isTrue(answer.ok)),
  );
/** `main`'s agent sends `outer` new work while that ends, and hears when it is read. */
const sendWork = (agent: Agent, main: string, outer: string) =>
  callTool(agent, main, "zeke_send_message", { thread: outer, message: "Do this instead." }).pipe(
    Effect.map((answer) => {
      assert.include(JSON.stringify(answer), "reads this next");
    }),
  );
const checkRead = (agent: Agent, outer: string, count: number) =>
  Effect.gen(function* () {
    yield* waitForRun(agent, outer, count);
    assert.include(agent.promptOf(outer), "Do this instead.");
    assert.include(agent.promptOf(outer), "The thread above stopped the work");
    assert.strictEqual(yield* statusOf(outer), "working");
  });

/** The board lists the runs of these chats as they were, and then `meanwhile` happens. */
const makeBoard = (agent: Agent) => {
  const board: { listed: ReadonlyArray<StudioBoardRun>; meanwhile: Effect.Effect<void> } = {
    listed: [],
    meanwhile: Effect.void,
  };
  const list = (runs: ReadonlyArray<readonly [chatId: string, runId: string]>) =>
    Effect.gen(function* () {
      const store = yield* StudioStore;
      board.listed = yield* Effect.forEach(runs, ([chatId, runId]) =>
        Effect.map(store.getRun(scopeA, runId), (run): StudioBoardRun => ({
          runId,
          chatId,
          provider: "claude-code",
          status: run!.status,
          asked: null,
          problem: null,
          wasRefused: false,
          made: [],
          isActive: true,
          summary: { added: {}, moved: {}, changed: {}, deleted: {}, renamed: false },
          shownIds: [],
        })),
      );
    });
  const stopAll = Effect.gen(function* () {
    const answer = yield* (yield* Studio).stopBoardRuns({ fileId: "board" });
    assert.deepStrictEqual(answer, { ok: true, data: { left: 0 } });
  });
  const run = <A, E>(work: Effect.Effect<A, E, App>) =>
    withApp(agent, work, {
      wrapStore: () => ({
        listBoardRuns: () =>
          Effect.suspend(() => board.meanwhile).pipe(
            Effect.andThen(Effect.sync(() => board.listed)),
          ),
      }),
    });
  return { board, list, stopAll, run };
};
const queue = (chatId: string, clientRequestId: string) =>
  Effect.gen(function* () {
    const started = yield* (yield* Studio).startRun({
      chatId,
      clientRequestId,
      prompt: "Then this",
      target: makeBaseTarget(),
    });
    if (!started.ok) return yield* Effect.die(new Error(started.message));
    return started.data.run.runId;
  });
const runIdIn = (agent: Agent, chatId: string) => agent.inputOf(chatId)!.runId;

describe("Stop all on a whiteboard", () => {
  it.live("stops the listed run with everything inside, and not what came after it", () => {
    const agent = makeAgent();
    const { board, list, stopAll, run } = makeBoard(agent);
    return run(
      Effect.gen(function* () {
        const [past, inPast] = yield* makeMain(agent).pipe(
          Effect.flatMap((main) =>
            startIn(agent, main, "Inside").pipe(Effect.map((inside) => [main, inside] as const)),
          ),
        );
        const { main: current, outer, inner } = yield* makeThree(agent);
        const next = yield* queue(past, "next");
        yield* list([
          [past, runIdIn(agent, past)],
          [current, runIdIn(agent, current)],
        ]);
        board.meanwhile = Effect.sync(() => agent.finish(past, "Sorted.")).pipe(
          Effect.andThen(waitForRun(agent, past, 2)),
        );
        yield* stopAll;
        for (const chatId of [current, outer, inner]) yield* waitForStatus(chatId, "stopped");
        yield* settle;
        assert.strictEqual(runIdIn(agent, past), next);
        assert.strictEqual(yield* statusOf(past), "working");
        assert.strictEqual(yield* statusOf(inPast), "working");
      }),
    );
  });

  it.live("only takes back one that waits behind a task that is not listed", () => {
    const agent = makeAgent();
    const { list, stopAll, run } = makeBoard(agent);
    return run(
      Effect.gen(function* () {
        const main = yield* makeMain(agent);
        const inside = yield* startIn(agent, main, "Inside");
        const waits = yield* queue(main, "waits");
        yield* list([[main, waits]]);
        yield* stopAll;
        assert.strictEqual(
          (yield* (yield* StudioStore).getRun(scopeA, waits))?.status,
          "cancelled",
        );
        assert.strictEqual(yield* statusOf(main), "working");
        assert.strictEqual(yield* statusOf(inside), "working");
      }),
    );
  });
});

describe("a task that finishes anyway as it is stopped", () => {
  const stops = {
    "it, by the person": { ends: 2, wakes: true },
    "all, by the person": { ends: 1, wakes: false },
    "it, by its parent": { ends: 1, wakes: false },
  } as const;
  it.live.each(Object.entries(stops))(
    "wakes the thread above only if that is still at it (%s)",
    ([what, { ends, wakes }]) => {
      const agent = makeAgent();
      return withApp(
        agent,
        Effect.gen(function* () {
          const main = yield* makeMain(agent);
          const outer = yield* startIn(agent, main, "Outer");
          const gate = Promise.withResolvers<void>();
          agent.control.cancelling = gate.promise;
          if (what === "it, by its parent") yield* stopFrom(agent, main, outer);
          else yield* stop(what === "it, by the person" ? outer : main);
          agent.finish(outer, "I was done already.");
          yield* waitForStatus(outer, "done");
          if (what !== "all, by the person") agent.finish(main, "Waiting.");
          gate.resolve();
          if (wakes) {
            yield* waitForRun(agent, main, ends);
            assert.match(
              agent.promptOf(main),
              /kind="report" from_thread="Outer"[^>]* outcome="finished"/,
            );
            assert.include(agent.promptOf(main), "I was done already.");
          }
          yield* settle;
          assert.strictEqual(agent.runsOf(main), ends);
          assert.strictEqual(agent.runsOf(outer), 1);
        }),
      );
    },
  );
});

describe("while stopped runs still end", () => {
  it.live("a thread reads what its parent sends it then", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const main = yield* makeMain(agent);
        const outer = yield* startIn(agent, main, "Outer");
        const gate = Promise.withResolvers<void>();
        agent.control.cancelling = gate.promise;
        yield* stopFrom(agent, main, outer);
        yield* sendWork(agent, main, outer);
        gate.resolve();
        yield* checkRead(agent, outer, 2);
        agent.finish(main, "Waiting.");
        agent.finish(outer, "Did that instead.");
        yield* waitForRun(agent, main, 2);
        assert.include(agent.promptOf(main), "Did that instead.");
      }),
    );
  });

  it.live("so does one whose folder was still being made", () => {
    const agent = makeAgent();
    const gate = Promise.withResolvers<void>();
    let isHeld = false;
    return withApp(
      agent,
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const main = yield* makeMain(agent);
        isHeld = true;
        const outer = idOf(
          yield* callTool(agent, main, "zeke_start_thread", { title: "Outer", brief: "Work." }),
        );
        yield* waitForEffect(() =>
          store
            .listRuns(scopeA, outer)
            .pipe(Effect.map((runs) => runs.at(-1)?.status === "starting")),
        );
        yield* stopFrom(agent, main, outer);
        yield* sendWork(agent, main, outer);
        isHeld = false;
        gate.resolve();
        yield* checkRead(agent, outer, 1);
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
  });

  it.live("its parent waits for no report from it", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const main = yield* makeMain(agent);
        const outer = yield* startIn(agent, main, "Outer");
        const beside = yield* startIn(agent, main, "Beside");
        const gate = Promise.withResolvers<void>();
        agent.control.cancelling = gate.promise;
        yield* stopFrom(agent, main, outer);
        agent.finish(main, "Waiting.");
        agent.finish(beside, "Beside is ready.");
        yield* waitForRun(agent, main, 2);
        assert.strictEqual(yield* statusOf(outer), "working");
        assert.include(agent.promptOf(main), "You wait for no thread under this one.");
        gate.resolve();
        yield* waitForStatus(outer, "stopped");
      }),
    );
  });
});

describe("what the threads are told once they go on", () => {
  it.live("a main thread waits for the one the person went on in, and not for the others", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const main = yield* makeMain(agent);
        const outer = yield* startIn(agent, main, "Outer");
        const beside = yield* startIn(agent, main, "Beside");
        yield* stop(main);
        for (const chatId of [main, outer, beside]) yield* waitForStatus(chatId, "stopped");
        yield* say(agent, outer, "You go on, though.");
        yield* say(agent, main, "Where are we?");
        const prompt = agent.promptOf(main);
        assert.include(prompt, 'so they send no report: "Beside".');
        assert.include(prompt, 'You still wait for 1 thread: "Outer" (working).');
      }),
    );
  });

  it.live("one its parent stopped hears that the threads inside it were stopped too", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const { main, outer, inner } = yield* makeThree(agent);
        assert.isTrue((yield* callTool(agent, main, "zeke_stop_thread", { thread: outer })).ok);
        yield* waitForStatus(inner, "stopped");
        yield* callTool(agent, main, "zeke_send_message", { thread: outer, message: "Go on." });
        yield* waitForRun(agent, outer, 2);
        assert.include(
          agent.promptOf(outer),
          'The thread above stopped these along with this thread, so they send no report: "Inner".',
        );
      }),
    );
  });

  it.live("a stopped thread goes on only for what the person said after that", () => {
    const agent = makeAgent();
    const askedFor = "Please finish the footer soon";
    return withApp(
      agent,
      Effect.gen(function* () {
        const main = yield* makeMain(agent);
        agent.finish(main, "What shall I do?");
        yield* waitForStatus(main, "done");
        yield* say(agent, main, askedFor);
        const outer = yield* startIn(agent, main, "Outer");
        const inner = yield* startIn(agent, outer, "Inner");
        const stopAll = Effect.gen(function* () {
          yield* stop(main);
          for (const chatId of [main, outer]) yield* waitForStatus(chatId, "stopped");
        });
        const send = callTool(agent, main, "zeke_send_message", {
          thread: outer,
          message: "Finish the footer.",
          askedFor,
        }).pipe(Effect.map((answer) => assert.isTrue(answer.ok)));

        yield* stopAll;
        yield* say(agent, main, "What happened there?");
        assert.include(agent.promptOf(main), "quote their words in `askedFor`");
        yield* send;
        yield* waitForRun(agent, outer, 2);
        assert.include(agent.promptOf(outer), "Do not take that work up again");

        yield* stopAll;
        yield* say(agent, main, `${askedFor}, after all.`);
        yield* send;
        yield* waitForRun(agent, outer, 3);
        const prompt = agent.promptOf(outer);
        assert.include(prompt, "after they stopped this thread's work");
        assert.include(prompt, "Take that work up again as far as those words ask for it.");
        assert.notInclude(prompt, "Do not take that work up again");

        // Nor is it sent home when a thread inside it reports.
        agent.finish(outer, "Waiting for Inner.");
        yield* say(agent, inner, "Go on");
        agent.finish(inner, "Inner is ready.");
        yield* waitForRun(agent, outer, 4);
        const later = agent.promptOf(outer).split("<thread_messages>").at(-1);
        assert.include(later, "Inner is ready.");
        assert.include(later, "Go on with your work in this thread");
        assert.notInclude(later, "Do not take that work up again");
      }),
    );
  });

  it.live("a sender hears that a thread was stopped, and not by whom", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const { main, outer, inner } = yield* makeThree(agent);
        const sent = yield* callTool(agent, inner, "zeke_send_message", {
          thread: outer,
          message: "Look at this.",
        });
        const { messageId } = Schema.decodeUnknownSync(Schema.Struct({ messageId: Schema.String }))(
          sent.ok ? sent.data : undefined,
        );
        // Out of the tree, or it would be stopped along.
        yield* (yield* StudioStore).reparentChat(scopeA, inner, main);
        assert.isTrue((yield* callTool(agent, main, "zeke_stop_thread", { thread: outer })).ok);
        const read = yield* callTool(agent, inner, "zeke_read_thread", {
          thread: outer,
          message: messageId,
        });
        assert.include(JSON.stringify(read), "That thread was stopped before it read this.");
      }),
    );
  });

  it.live("waking a thread reads no tree for a harness that may always start", () => {
    const agent = makeAgent();
    let trees = 0;
    return withApp(
      agent,
      Effect.gen(function* () {
        const { main, outer, inner } = yield* makeThree(agent);
        agent.finish(main, "Waiting.");
        agent.finish(outer, "Waiting too.");
        agent.finish(inner, "Inner is ready.");
        yield* waitForRun(agent, outer, 2);
        assert.strictEqual(trees, 0);
      }),
      {
        wrapStore: (real) => ({
          listChatTree: (scope, chatId) =>
            real
              .listChatTree(scope, chatId)
              .pipe(Effect.tap(() => Effect.sync(() => (trees += 1)))),
        }),
      },
    );
  });
});

describe("across a restart", () => {
  it.live("a report saved as the app went is given once the person is back", () => {
    const agent = makeAgent();
    const dirs = makeDirs();
    return Effect.gen(function* () {
      const { main, outer, inner } = yield* withApp(
        agent,
        Effect.gen(function* () {
          const three = yield* makeThree(agent);
          agent.finish(three.main, "Waiting.");
          yield* waitForStatus(three.main, "waiting_for_threads");
          agent.finish(three.inner, "Inner is ready.");
          yield* waitForStatus(three.inner, "done");
          return three;
        }),
        dirs,
      );
      yield* withApp(
        agent,
        Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          yield* settle;
          // `outer` was at work, so it waits for the person, and the main thread for it.
          assert.lengthOf(agent.inputs, 3);
          assert.strictEqual(yield* statusOf(main), "waiting_for_threads");
          const cutOff = (yield* store.listRuns(scopeA, outer)).at(-1);
          assert.strictEqual(cutOff?.status, "interrupted");
          const going = yield* studio.recoverRun({
            chatId: outer,
            runId: cutOff!.runId,
            clientRequestId: "go-on",
            mode: "continue",
          });
          assert.isTrue(going.ok);
          yield* waitForRun(agent, outer, 2);
          assert.include(agent.promptOf(outer), "Inner is ready.");
          agent.finish(outer, "Outer is ready.");
          yield* waitForRun(agent, main, 2);
          assert.include(agent.promptOf(main), "Outer is ready.");
          assert.strictEqual(yield* statusOf(inner), "done");
        }),
        dirs,
      );
    });
  });
});
