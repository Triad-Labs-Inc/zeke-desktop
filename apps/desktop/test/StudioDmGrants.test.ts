import { assert, describe, it } from "@effect/vitest";
import type { ZekeToolResponse } from "@zeke/shared";
import { studioMentionText } from "@zeke/shared/studioMentions";
import { Effect } from "effect";
import { afterEach } from "vitest";
import { RunnerSupervisor } from "../src/main/studio/RunnerSupervisor.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { type Agent, makeAgent } from "./studioQuestionTestHelpers.ts";
import { cleanupTempDirs, makeBaseTarget, waitForEffect } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";
import { noStudioWorkspace } from "./studioStoreTestHelpers.ts";

/**
 * Whether a direct message the person opened stays open in the turns after, which other
 * threads' messages and the person's own answers start: through the whole of Main, with a real
 * store and mailbox. `StudioWorkspaceReading.test.ts` has the rest of the rule.
 */

afterEach(cleanupTempDirs);

const dmId = "00000000-0000-4000-8000-000000000001";
const tagged = `Sum up ${studioMentionText({ kind: "dm", id: dmId }, "DM with Priya") ?? ""}`;
const workspace: typeof noStudioWorkspace = {
  ...noStudioWorkspace,
  channels: () =>
    Effect.succeed({
      _tag: "ChannelList",
      channels: [],
      conversations: [
        { _tag: "Conversation", id: dmId, people: [], lastEntryAt: null, isNotes: false },
      ],
      unlistedConversationIds: [],
    }),
  messages: () => Effect.succeed({ messages: [], hasMore: false }),
};

const withApp = <A, E>(
  agent: Agent,
  work: Effect.Effect<A, E, Studio | StudioStore | RunnerSupervisor>,
) =>
  Effect.gen(function* () {
    yield* (yield* RunnerSupervisor).waitUntilReady();
    return yield* work;
  }).pipe(
    Effect.provide(
      makeStudioHarness({
        adapters: () => agent.adapters,
        mailboxDelays: { wakeMillis: 40, retryMillis: [40, 40] },
        workspace,
      }).layer,
    ),
  );

const makeChat = (title: string, parentChatId?: string) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const input = { title, lastTarget: makeBaseTarget() };
    return parentChatId === undefined
      ? (yield* store.createChat(scopeA, input)).chatId
      : (yield* store.createChildChat(scopeA, { ...input, parentChatId })).chat.chatId;
  });
/** The person writes in a thread; done once its agent has it, as the `count`th turn. */
const say = (agent: Agent, chatId: string, prompt: string, count: number) =>
  Effect.gen(function* () {
    const started = yield* (yield* Studio).startRun({
      chatId,
      clientRequestId: `request-${count}`,
      prompt,
      target: makeBaseTarget(),
    });
    assert.isTrue(started.ok);
    yield* turns(agent, count);
  });
const turns = (agent: Agent, count: number) =>
  waitForEffect(() => Effect.sync(() => agent.inputs.length >= count));
const finish = (agent: Agent, index: number) =>
  Effect.gen(function* () {
    const { runId } = agent.inputs[index]!;
    const store = yield* StudioStore;
    agent.finish(index);
    yield* waitForEffect(() =>
      store.getRun(scopeA, runId).pipe(Effect.map((run) => run?.status === "completed")),
    );
  });
const questionIn = (answer: ZekeToolResponse): string => {
  assert.isTrue(answer.ok, JSON.stringify(answer));
  return String(
    Object.entries((answer.ok ? answer.data : undefined) ?? {}).find(
      ([key]) => key === "questionId",
    )?.[1],
  );
};
const ask = (agent: Agent, index: number) =>
  agent.call(index, "zeke_ask_user", { question: "Who first?" }).pipe(Effect.map(questionIn));
const personAnswers = (questionId: string) =>
  Effect.gen(function* () {
    const answered = yield* (yield* Studio).answerQuestion({
      questionId,
      reply: { kind: "words", text: "Banks" },
    });
    assert.isTrue(answered.ok);
  });
/** What reading the direct message comes to in one of the turns. */
const reading = (agent: Agent, index: number) =>
  agent
    .call(index, "zeke_read_channel", { channel: dmId })
    .pipe(Effect.map((answer) => (answer.ok ? "read" : answer.error)));

/** The person writes while the thread is at work, so the message waits. */
const queue = (chatId: string, prompt: string) =>
  Effect.gen(function* () {
    const queued = yield* (yield* Studio).startRun({
      chatId,
      clientRequestId: `queued ${prompt}`,
      prompt,
      target: makeBaseTarget(),
    });
    assert.isTrue(queued.ok);
    return queued.ok ? queued.data.run.runId : "";
  });

/** A message whose turn was cut off before any agent got it, as when the app closes while it waits. */
const cutOff = (chatId: string, prompt: string) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const { run } = yield* store.startRun(scopeA, {
      chatId,
      clientRequestId: `cut off ${prompt}`,
      prompt,
      target: makeBaseTarget(),
    });
    yield* store.finishRun(scopeA, { runId: run.runId, status: "interrupted" });
    // An answer only counts when it is later, and a test can give one within the same millisecond.
    const end = Date.now();
    yield* waitForEffect(() => Effect.sync(() => Date.now() > end));
    return run.runId;
  });
const recover = (chatId: string, runId: string, mode: "retry" | "continue") =>
  Effect.gen(function* () {
    const again = yield* (yield* Studio).recoverRun({
      chatId,
      runId,
      clientRequestId: `${mode} ${runId}`,
      mode,
    });
    assert.isTrue(again.ok);
  });

describe("a direct message the person opened", () => {
  it.live("opens with the turn of the message that tags it, not while that waits", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const main = yield* makeChat("Launch");
        yield* say(agent, main, "Look around", 1);
        yield* queue(main, tagged);
        assert.strictEqual(yield* reading(agent, 0), "not_allowed");
        const listed = yield* agent.call(0, "zeke_list_channels", {});
        assert.notInclude(JSON.stringify(listed), dmId);
        yield* finish(agent, 0);
        yield* turns(agent, 2);
        // What it is told as it begins agrees with what it can do.
        assert.include(agent.inputs[1]!.prompt, dmId);
        assert.notInclude(agent.inputs[1]!.prompt, "you can't read it here");
        assert.strictEqual(yield* reading(agent, 1), "read");
        yield* finish(agent, 1);
        yield* say(agent, main, "Go on", 3);
        assert.strictEqual(yield* reading(agent, 2), "read");
      }),
    );
  });

  it.live("is never open when they took the message back while it waited", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const main = yield* makeChat("Launch");
        yield* say(agent, main, "Look around", 1);
        const runId = yield* queue(main, tagged);
        assert.strictEqual(yield* reading(agent, 0), "not_allowed");
        yield* (yield* Studio).cancelRun({ runId });
        assert.strictEqual(yield* reading(agent, 0), "not_allowed");
        yield* finish(agent, 0);
        yield* say(agent, main, "Go on", 2);
        assert.strictEqual(yield* reading(agent, 1), "not_allowed");
      }),
    );
  });

  it.live("is not open to later turns when no agent got the message", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const main = yield* makeChat("Launch");
        agent.control.refuse = true;
        const runId = yield* queue(main, tagged);
        yield* waitForEffect(() =>
          store.getRun(scopeA, runId).pipe(Effect.map((run) => run?.status === "failed")),
        );
        agent.control.refuse = false;
        yield* say(agent, main, "Go on", 1);
        assert.strictEqual(yield* reading(agent, 0), "not_allowed");
      }),
    );
  });

  for (const mode of ["retry", "continue"] as const) {
    it.live(`opens when they press ${mode} on a message no agent got, and stays open`, () => {
      const agent = makeAgent();
      return withApp(
        agent,
        Effect.gen(function* () {
          const main = yield* makeChat("Launch");
          yield* recover(main, yield* cutOff(main, tagged), mode);
          yield* turns(agent, 1);
          assert.strictEqual(yield* reading(agent, 0), "read");
          yield* finish(agent, 0);
          yield* say(agent, main, "Go on", 2);
          assert.strictEqual(yield* reading(agent, 1), "read");
        }),
      );
    });
  }

  it.live("is not opened by a turn that goes on from a message no agent got unasked", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const main = yield* makeChat("Launch");
        yield* say(agent, main, "Look around", 1);
        const questionId = yield* ask(agent, 0);
        yield* finish(agent, 0);
        const runId = yield* cutOff(main, tagged);
        // Their answer is to the turn before, and says nothing of the message.
        yield* personAnswers(questionId);
        yield* turns(agent, 2);
        const woken = (yield* (yield* StudioStore).listRuns(scopeA, main)).at(-1);
        assert.strictEqual(woken?.origin, "delegation");
        assert.strictEqual(woken?.recoveryOfRunId, runId);
        assert.strictEqual(yield* reading(agent, 1), "not_allowed");
        yield* finish(agent, 1);
        yield* say(agent, main, "Go on", 3);
        assert.strictEqual(yield* reading(agent, 2), "not_allowed");
        yield* finish(agent, 2);
        yield* recover(main, runId, "retry");
        yield* turns(agent, 4);
        assert.strictEqual(yield* reading(agent, 3), "read");
      }),
    );
  });

  it.live("stays open when they answer the agent's question", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const main = yield* makeChat("Launch");
        yield* say(agent, main, tagged, 1);
        assert.strictEqual(yield* reading(agent, 0), "read");
        const questionId = yield* ask(agent, 0);
        yield* finish(agent, 0);
        yield* personAnswers(questionId);
        yield* turns(agent, 2);
        const runs = yield* (yield* StudioStore).listRuns(scopeA, main);
        assert.strictEqual(runs.at(-1)?.origin, "delegation");
        assert.strictEqual(yield* reading(agent, 1), "read");
      }),
    );
  });

  it.live("is closed in a turn a sub-thread's report starts, until they write again", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const main = yield* makeChat("Launch");
        yield* say(agent, main, tagged, 1);
        const started = yield* agent.call(0, "zeke_start_thread", { title: "Look", brief: "Go" });
        assert.isTrue(started.ok, JSON.stringify(started));
        yield* finish(agent, 0);
        yield* turns(agent, 2);
        assert.strictEqual(yield* reading(agent, 1), "not_allowed");
        yield* finish(agent, 1);
        yield* turns(agent, 3);
        assert.strictEqual(agent.inputs[2]!.chatId, main);
        assert.strictEqual(yield* reading(agent, 2), "not_allowed");
        yield* finish(agent, 2);
        yield* say(agent, main, "Go on", 4);
        assert.strictEqual(yield* reading(agent, 3), "read");
      }),
    );
  });

  it.live(
    "is closed when another thread's words come with their answer, whatever becomes of those",
    () => {
      const agent = makeAgent();
      return withApp(
        agent,
        Effect.gen(function* () {
          const main = yield* makeChat("Launch");
          const inside = yield* makeChat("Inside", main);
          yield* say(agent, main, tagged, 1);
          const mine = yield* ask(agent, 0);
          yield* say(agent, inside, "Work", 2);
          const theirs = yield* ask(agent, 1);
          // Both wait for the thread, which is still at work.
          yield* personAnswers(mine);
          yield* finish(agent, 0);
          yield* turns(agent, 3);
          const { chatId, prompt } = agent.inputs[2]!;
          assert.strictEqual(chatId, main);
          assert.include(prompt, "Banks");
          assert.include(prompt, `id="${theirs}"`);
          assert.strictEqual(yield* reading(agent, 2), "not_allowed");
          // It is no longer among what the turn was given, but the agent has read it.
          const passed = yield* agent.call(2, "zeke_pass_question_to_person", {
            questionId: theirs,
          });
          assert.isTrue(passed.ok, JSON.stringify(passed));
          assert.strictEqual(yield* reading(agent, 2), "not_allowed");
        }),
      );
    },
  );
});
