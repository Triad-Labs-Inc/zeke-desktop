import { assert, describe, it } from "@effect/vitest";
import type { StudioRun, StudioScope, ZekeToolResponse } from "@zeke/shared";
import { generatedUiLimits } from "@zeke/shared/generatedUi";
import { studioQuestionStatus } from "@zeke/shared/studioQuestions";
import { studioPermissionModes } from "@zeke/shared/studioState";
import { Effect } from "effect";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { RunnerSupervisor } from "../src/main/studio/RunnerSupervisor.ts";
import { studioQuestionLimits } from "../src/main/studio/store/studioQuestionOps.ts";
import {
  StudioStore,
  type StudioStoreError,
  StudioStoreIOError,
  type StudioStoreService,
} from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeStudioIpcHandlers } from "../src/main/studio/studioIpcHandlers.ts";
import { maxFailedWakes, messagesWaitingErrorCode } from "../src/main/studio/studioWakeRules.ts";
import { StudioIpcChannel, type StudioQuestionReply } from "../src/studioIpc.ts";
import {
  cleanupTempDirs,
  makeBaseTarget,
  makeTempDir,
  waitForEffect,
} from "./studioRunnerTestHelpers.ts";
import { type Agent, makeAgent } from "./studioQuestionTestHelpers.ts";
import {
  makeStudioHarness,
  scopeA,
  scopeB,
  scopeOtherAccount,
  type StudioServiceHarness,
} from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

// Asking and answering through the whole of Main, with a real store and `makeAgent`'s agents.

const pause = (millis: number) =>
  Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, millis)));
const delays = { wakeMillis: 40, retryMillis: [40, 40] };
/** Longer than the mailbox waits before it wakes a thread. */
const settle = pause(160);

const withApp = <A, E>(
  agent: Agent,
  work: (
    harness: StudioServiceHarness,
  ) => Effect.Effect<A, E, Studio | StudioStore | RunnerSupervisor>,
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
/** A store whose next reads fail where `next` says so, by name. */
const makeFailingReads = () => {
  const failing = {
    next: {} as Record<string, Array<boolean>>,
  };
  const flaky =
    <Args extends ReadonlyArray<unknown>, A>(
      name: string,
      read: (...args: Args) => Effect.Effect<A, StudioStoreError>,
    ) =>
    (...args: Args): Effect.Effect<A, StudioStoreError> =>
      Effect.suspend(() =>
        failing.next[name]?.shift() === true
          ? Effect.fail(new StudioStoreIOError({ dbPath: "/x", operation: name }))
          : read(...args),
      );
  const wrapStore = (real: StudioStoreService): Partial<StudioStoreService> => {
    return {
      getThreadMessage: flaky("getThreadMessage", real.getThreadMessage),
      getThreadQuestion: flaky("getThreadQuestion", real.getThreadQuestion),
      listOpenQuestionsForPerson: flaky(
        "listOpenQuestionsForPerson",
        real.listOpenQuestionsForPerson,
      ),
    };
  };
  return Object.assign(failing, { wrapStore });
};

const makeDirs = () => ({
  storageRoot: makeTempDir("zeke-questions-db-"),
  studioRoot: makeTempDir("zeke-questions-root-"),
});

const makeChat = (title: string, parentChatId?: string, scope: StudioScope = scopeA) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const lastTarget = makeBaseTarget();
    if (parentChatId === undefined) {
      return (yield* store.createChat(scope, { title, titleSource: "user", lastTarget })).chatId;
    }
    return (yield* store.createChildChat(scope, { parentChatId, title, lastTarget })).chat.chatId;
  });

const say = (chatId: string, prompt: string, target = makeBaseTarget()) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const started = yield* studio.startRun({
      chatId,
      clientRequestId: `req-${prompt}`,
      prompt,
      target,
    });
    if (!started.ok) return yield* Effect.die(new Error(started.message));
    return started.data.run.runId;
  });

const waitForPrompts = (agent: Agent, count: number) =>
  waitForEffect(() => Effect.sync(() => agent.inputs.length >= count));
const runsOf = (chatId: string, scope: StudioScope = scopeA) =>
  Effect.gen(function* () {
    return yield* (yield* StudioStore).listRuns(scope, chatId);
  });
const waitForRuns = (chatId: string, wanted: (runs: ReadonlyArray<StudioRun>) => boolean) =>
  waitForEffect(() => runsOf(chatId).pipe(Effect.map(wanted)));
/** Ends an agent's turn, once Main has it. */
const finish = (agent: Agent, index: number, chatId: string) =>
  Effect.gen(function* () {
    const { runId } = agent.inputs[index]!;
    agent.finish(index);
    yield* waitForRuns(chatId, (runs) =>
      runs.some((run) => run.runId === runId && run.status === "completed"),
    );
  });

const onePixelPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const simple = { question: "Who first?", options: ["Small teams", "Banks"] };
const layout = {
  root: "card",
  elements: {
    card: { type: "Stack", children: ["when", "goal"] },
    when: { type: "Date", props: { id: "goLive", label: "Go live on" } },
    goal: { type: "Number", props: { id: "goal", label: "Goal", min: 1, optional: true } },
  },
};

const compareWith = (picture: Readonly<Record<string, unknown>>) => ({
  layout: {
    root: "look",
    elements: {
      look: {
        type: "Compare",
        props: {
          id: "look",
          label: "Look",
          options: [
            { label: "A", preview: { kind: "image", ...picture } },
            { label: "B", preview: { kind: "text", text: "b" } },
          ],
        },
      },
    },
  },
});

const dataOf = (answer: ZekeToolResponse): Record<string, unknown> => {
  if (!answer.ok) throw new Error(answer.message);
  return Object.fromEntries(Object.entries(answer.data ?? {}));
};
const errorOf = (answer: ZekeToolResponse) => (answer.ok ? "ok" : answer.error);
const messageOf = (answer: ZekeToolResponse) => (answer.ok ? "" : answer.message);
const ask = (agent: Agent, index: number, args: Record<string, unknown> = simple) =>
  agent
    .call(index, "zeke_ask_user", args)
    .pipe(Effect.map((answer) => String(dataOf(answer).questionId)));

const reply = (questionId: string, given: StudioQuestionReply, expectedScope?: StudioScope) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    return yield* studio.answerQuestion({
      questionId,
      reply: given,
      ...(expectedScope === undefined ? {} : { expectedScope }),
    });
  });
const picked = (answer: string): StudioQuestionReply => ({ kind: "answers", answers: { answer } });

/** What the window has open for the person, as a new snapshot gives it. */
const openIds = Effect.gen(function* () {
  const studio = yield* Studio;
  return ((yield* studio.getSnapshot).questionsForPerson ?? []).map(({ id }) => id);
});
/** The same, as only the patches it was sent leave it, from a snapshot on when one is given. */
const openByPatches = (
  harness: StudioServiceHarness,
  snapshot: { readonly ids: ReadonlyArray<string>; readonly at: number } = { ids: [], at: 0 },
): ReadonlyArray<string> => {
  const open = new Set<string>(snapshot.ids);
  for (const patch of harness.changed.slice(snapshot.at).flatMap(({ patches }) => patches)) {
    if (patch.kind === "questions_for_person") patch.questions.forEach(({ id }) => open.add(id));
    if (patch.kind === "questions_closed") patch.questionIds.forEach((id) => open.delete(id));
  }
  return [...open];
};
/** The questions whose own thread the window was told something about. */
const toldOf = (harness: StudioServiceHarness): ReadonlyArray<string> =>
  harness.changed
    .flatMap(({ patches }) => patches)
    .flatMap((patch) =>
      patch.kind === "thread_question_changed" ? [patch.question.question.id] : [],
    );
const statusesOf = (chatId: string) =>
  Effect.gen(function* () {
    const page = yield* (yield* Studio).getChatPage(chatId);
    return page.ok ? (page.data.questions ?? []).map(studioQuestionStatus) : [];
  });

describe("asking the person", () => {
  it.live(
    "saves the question, ends no turn of its own, and brings the answer as the next run",
    () => {
      const agent = makeAgent();
      return withApp(agent, (harness) =>
        Effect.gen(function* () {
          const studio = yield* Studio;
          const chatId = yield* makeChat("Launch page");
          yield* studio.setVisibleChat(chatId);
          yield* say(chatId, "Write the page");
          yield* waitForPrompts(agent, 1);
          const asked = yield* agent.call(0, "zeke_ask_user", simple);
          const data = dataOf(asked);
          assert.deepStrictEqual(data.asked, { who: "person" });
          assert.include(String(data.next), "End your turn now");
          const questionId = String(data.questionId);
          assert.deepStrictEqual(yield* openIds, [questionId]);
          assert.deepStrictEqual(yield* statusesOf(chatId), ["with_person"]);
          yield* finish(agent, 0, chatId);
          yield* settle;
          assert.lengthOf(yield* runsOf(chatId), 1);

          const answered = yield* reply(questionId, picked("Banks"));
          assert.isTrue(answered.ok);
          assert.strictEqual(answered.ok && answered.data.question.answer?.body, "Banks");
          assert.deepStrictEqual(yield* openIds, []);
          assert.deepStrictEqual(openByPatches(harness), []);
          yield* waitForPrompts(agent, 2);
          const { prompt } = agent.inputs[1]!;
          assert.include(prompt, 'kind="answer"');
          assert.include(prompt, "Who first?");
          assert.include(prompt, '{"answer":"Banks"}');
          assert.deepStrictEqual(yield* statusesOf(chatId), ["answered"]);
          const told = harness.changed
            .flatMap(({ patches }) => patches)
            .flatMap((patch) =>
              patch.kind === "thread_question_changed"
                ? [studioQuestionStatus(patch.question)]
                : [],
            );
          assert.deepStrictEqual(told, ["with_person", "answered"]);
          yield* finish(agent, 1, chatId);
          yield* settle;
          assert.lengthOf(yield* runsOf(chatId), 2);
        }),
      );
    },
  );

  it.live("reads the person's answer before what other agents started earlier", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const [asking, busy, sender, byAgent] = [
          yield* makeChat("Asking"),
          yield* makeChat("Busy"),
          yield* makeChat("Sender"),
          yield* makeChat("Work"),
        ];
        yield* studio.updateSettings({ maxRunningThreads: 1 });
        yield* say(asking, "Go");
        yield* waitForPrompts(agent, 1);
        const questionId = yield* ask(agent, 0);
        yield* finish(agent, 0, asking);
        yield* say(busy, "Keep going");
        yield* waitForPrompts(agent, 2);

        // An agent's message is in the queue first; the answer joins it after.
        yield* studio.mailbox.send(scopeA, {
          fromChatId: sender,
          toChatId: byAgent,
          kind: "message",
          body: "Do this too",
        });
        yield* waitForRuns(byAgent, (runs) => runs.length === 1);
        assert.isTrue((yield* reply(questionId, picked("Banks"))).ok);
        yield* waitForRuns(asking, (runs) => runs.length === 2);
        const [waiting] = yield* runsOf(byAgent);
        assert.strictEqual(waiting?.status, "queued");

        yield* finish(agent, 1, busy);
        yield* waitForPrompts(agent, 3);
        assert.include(agent.inputs[2]!.prompt, '{"answer":"Banks"}');
        yield* finish(agent, 2, asking);
        yield* waitForPrompts(agent, 4);
        assert.include(agent.inputs[3]!.prompt, "Do this too");
      }),
    );
  });

  it.live("takes a layout, gives its answers by id, and hands out the guide when asked", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const chatId = yield* makeChat("Launch");
        yield* say(chatId, "Go");
        yield* waitForPrompts(agent, 1);
        const guide = dataOf(yield* agent.call(0, "zeke_question_guide", {})).guide;
        assert.include(String(guide), "OrderedList");
        const questionId = yield* ask(agent, 0, { layout });
        yield* finish(agent, 0, chatId);

        for (const answers of [{}, { goLive: "soon" }, { goLive: "2027-01-02", goal: 0 }]) {
          const refused = yield* reply(questionId, { kind: "answers", answers });
          assert.strictEqual(refused.ok ? "" : refused.error, "invalid_request");
        }
        assert.deepStrictEqual(yield* openIds, [questionId]);
        const answers = { goLive: "2027-01-02", goal: 50 };
        assert.isTrue((yield* reply(questionId, { kind: "answers", answers })).ok);
        yield* waitForPrompts(agent, 2);
        assert.include(agent.inputs[1]!.prompt, JSON.stringify(answers));
        assert.include(agent.inputs[1]!.prompt, "goLive: Go live on");
      }),
    );
  });

  it.live("is shown and taken away right, though a read of the questions failed", () => {
    const agent = makeAgent();
    const failing = makeFailingReads();
    return withApp(
      agent,
      (harness) =>
        Effect.gen(function* () {
          const chatId = yield* makeChat("Launch");
          yield* (yield* Studio).setVisibleChat(chatId);
          yield* say(chatId, "Go");
          yield* waitForPrompts(agent, 1);
          // The first is asking's own look for an earlier try, the second is the window's.
          failing.next = { getThreadQuestion: [false, true] };
          const first = yield* ask(agent, 0);
          assert.deepStrictEqual(failing.next, { getThreadQuestion: [] });
          const second = yield* ask(agent, 0, { question: "Another?" });
          yield* waitForEffect(() => Effect.sync(() => toldOf(harness).includes(first)));
          assert.include(toldOf(harness), second);
        }),
      { wrapStore: failing.wrapStore },
    );
  });

  it.live("tells the window what closed, though the questions could not be read at first", () => {
    const agent = makeAgent();
    const dirs = makeDirs();
    const failing = makeFailingReads();
    return Effect.gen(function* () {
      const questionId = yield* withApp(
        agent,
        () =>
          Effect.gen(function* () {
            const chatId = yield* makeChat("Launch");
            yield* say(chatId, "Go");
            yield* waitForPrompts(agent, 1);
            const asked = yield* ask(agent, 0);
            yield* finish(agent, 0, chatId);
            return asked;
          }),
        dirs,
      );
      failing.next = { listOpenQuestionsForPerson: [true] };
      yield* withApp(
        agent,
        (harness) =>
          Effect.gen(function* () {
            assert.deepStrictEqual(yield* openIds, [questionId]);
            assert.deepStrictEqual(failing.next, { listOpenQuestionsForPerson: [] });
            const before = harness.changed.length;
            assert.isTrue((yield* reply(questionId, { kind: "skip" })).ok);
            assert.deepStrictEqual(
              harness.changed
                .slice(before)
                .flatMap(({ patches }) => patches)
                .flatMap((patch) => (patch.kind === "questions_closed" ? patch.questionIds : [])),
              [questionId],
            );
          }),
        { ...dirs, wrapStore: failing.wrapStore },
      );
    });
  });

  it.live("says that a question could not be read, rather than give an answer to nothing", () => {
    const agent = makeAgent();
    const failing = makeFailingReads();
    return withApp(
      agent,
      () =>
        Effect.gen(function* () {
          const chatId = yield* makeChat("Launch");
          yield* say(chatId, "Go");
          yield* waitForPrompts(agent, 1);
          const questionId = yield* ask(agent, 0, { layout });
          yield* finish(agent, 0, chatId);
          failing.next = { getThreadMessage: [true] };
          const answers = { goLive: "2027-01-02", goal: 50 };
          assert.isTrue((yield* reply(questionId, { kind: "answers", answers })).ok);
          yield* waitForPrompts(agent, 2);
          assert.include(agent.inputs[1]!.prompt, JSON.stringify(answers));
          assert.include(agent.inputs[1]!.prompt, "could not read the question just now");
        }),
      { wrapStore: failing.wrapStore },
    );
  });

  it.live("says what to fix in a question it refuses, and asks nobody", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const chatId = yield* makeChat("Launch");
        yield* say(chatId, "Go");
        yield* waitForPrompts(agent, 1);
        const refusalOf = (args: Record<string, unknown>) =>
          agent
            .call(0, "zeke_ask_user", args)
            .pipe(Effect.map((answer) => [errorOf(answer), messageOf(answer)] as const));
        const image = { kind: "image", fileId: "nowhere", versionNumber: 1 };
        const options = [
          { label: "A", preview: image },
          { label: "B", preview: { kind: "text", text: "b" } },
        ];
        const compare = {
          root: "look",
          elements: { look: { type: "Compare", props: { id: "look", label: "Look", options } } },
        };
        const cases: ReadonlyArray<readonly [Record<string, unknown>, string, string]> = [
          [{}, "invalid_payload", "either `question`"],
          [{ ...simple, layout }, "invalid_payload", "not both"],
          [{ question: "Who?", options: ["Only one"] }, "invalid_payload", "2 to 20"],
          [
            { layout: { root: "x", elements: { x: { type: "Button", props: {} } } } },
            "invalid_payload",
            "zeke_question_guide",
          ],
          [{ question: "Who?", timeout: 5 }, "invalid_payload", "timeout"],
          [{ layout: compare }, "not_found", 'no image "nowhere"'],
          [
            {
              layout: {
                root: "card",
                elements: {
                  card: {
                    type: "Stack",
                    children: ["q", ...Array.from({ length: 9 }, (_, i) => `t${i}`)],
                  },
                  q: { type: "LongText", props: { id: "q", label: "Well?" } },
                  ...Object.fromEntries(
                    Array.from({ length: 9 }, (_, i) => [
                      `t${i}`,
                      { type: "Text", props: { text: "word ".repeat(399) } },
                    ]),
                  ),
                },
              },
            },
            "limit_exceeded",
            "too many words",
          ],
        ];
        for (const [args, error, words] of cases) {
          const [code, message] = yield* refusalOf(args);
          assert.strictEqual(code, error, message);
          assert.include(message, words);
        }
        assert.deepStrictEqual(yield* openIds, []);
        // Trying again with it fixed works.
        assert.lengthOf(yield* ask(agent, 0), 64);
      }),
    );
  });

  it.live("asks once however often one call is tried, and again only when told to", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const chatId = yield* makeChat("Launch");
        yield* say(chatId, "Go");
        yield* waitForPrompts(agent, 1);
        const tries = yield* Effect.all([ask(agent, 0), ask(agent, 0), ask(agent, 0)], {
          concurrency: "unbounded",
        });
        assert.strictEqual(new Set(tries).size, 1);
        const again = yield* ask(agent, 0, { ...simple, repeat: 2 });
        assert.deepStrictEqual(yield* openIds, [tries[0], again]);
        // Asked before it was answered, and still the same call after.
        assert.isTrue((yield* reply(tries[0], picked("Banks"))).ok);
        assert.strictEqual(yield* ask(agent, 0), tries[0]);
        assert.deepStrictEqual(yield* openIds, [again]);
      }),
    );
  });

  it.live("stops an agent that keeps asking, by thread and by run", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const chatId = yield* makeChat("Launch");
        yield* say(chatId, "Go");
        yield* waitForPrompts(agent, 1);
        const askNumber = (number: number) =>
          agent.call(0, "zeke_ask_user", { question: `Number ${number}?` });
        for (let number = 0; number < studioQuestionLimits.open; number += 1) {
          assert.isTrue((yield* askNumber(number)).ok);
        }
        const open = yield* askNumber(90);
        assert.strictEqual(errorOf(open), "limit_exceeded");
        assert.include(messageOf(open), "still wait");
        for (let asked: number = studioQuestionLimits.open; asked < 10; asked += 1) {
          const [first] = yield* openIds;
          assert.isTrue((yield* reply(first!, { kind: "skip" })).ok);
          assert.isTrue((yield* askNumber(asked)).ok);
        }
        yield* reply((yield* openIds)[0]!, { kind: "skip" });
        const inRun = yield* askNumber(91);
        assert.strictEqual(errorOf(inRun), "limit_exceeded");
        assert.include(messageOf(inRun), "this turn already asked");
      }),
    );
  });

  it.live("works in every permission mode, and changes none", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        for (const [index, permissionMode] of studioPermissionModes.entries()) {
          const chatId = yield* makeChat(permissionMode);
          const target = makeBaseTarget();
          yield* say(chatId, permissionMode, {
            ...target,
            options: { ...target.options, permissionMode },
          });
          yield* waitForPrompts(agent, index * 2 + 1);
          const mode = agent.inputs[index * 2]!.target.options.permissionMode;
          const questionId = yield* ask(agent, index * 2);
          yield* finish(agent, index * 2, chatId);
          yield* reply(questionId, picked("Yes, use full access"));
          yield* waitForPrompts(agent, index * 2 + 2);
          assert.strictEqual(agent.inputs[index * 2 + 1]!.target.options.permissionMode, mode);
          yield* finish(agent, index * 2 + 1, chatId);
        }
      }),
    );
  });
});

/** A parent and a child, whose agent has asked `args` and ended its turn; the parent was woken. */
const askParent = (agent: Agent, args: Record<string, unknown> = simple) =>
  Effect.gen(function* () {
    const parent = yield* makeChat("Parent");
    const child = yield* makeChat("Child", parent);
    yield* say(child, "Work");
    yield* waitForPrompts(agent, 1);
    const answer = dataOf(yield* agent.call(0, "zeke_ask_user", args));
    yield* finish(agent, 0, child);
    return { parent, child, questionId: String(answer.questionId), asked: answer.asked };
  });

describe("asking the thread above", () => {
  it.live("lets it answer in the turn that read the question, once", () => {
    const agent = makeAgent();
    return withApp(agent, (harness) =>
      Effect.gen(function* () {
        const { parent, child, questionId, asked } = yield* askParent(agent);
        assert.deepStrictEqual(asked, { who: "thread_above", id: parent, title: "Parent" });
        assert.deepStrictEqual(yield* openIds, []);
        assert.deepStrictEqual(yield* statusesOf(child), ["with_parent"]);
        yield* waitForPrompts(agent, 2);
        assert.include(agent.inputs[1]!.prompt, `id="${questionId}"`);
        assert.include(agent.inputs[1]!.prompt, "- Small teams");

        const args = { questionId, answer: "Small teams; the brief says so." };
        const first = yield* agent.call(1, "zeke_answer_question", args);
        assert.deepStrictEqual(dataOf(first).askedBy, { id: child, title: "Child" });
        // The same call again is a retry; another answer comes too late.
        assert.isTrue((yield* agent.call(1, "zeke_answer_question", args)).ok);
        const other = yield* agent.call(1, "zeke_answer_question", { questionId, answer: "Banks" });
        assert.strictEqual(errorOf(other), "not_found");
        const passed = yield* agent.call(1, "zeke_pass_question_to_person", { questionId });
        assert.strictEqual(errorOf(passed), "not_found");
        const late = yield* reply(questionId, picked("Banks"));
        assert.strictEqual(
          late.ok ? "" : late.message,
          "This question was already answered. Nothing was sent.",
        );

        yield* waitForPrompts(agent, 3);
        const { prompt, chatId } = agent.inputs[2]!;
        assert.strictEqual(chatId, child);
        assert.include(prompt, "Small teams; the brief says so.");
        assert.include(prompt, 'from_thread="Parent"');
        assert.notInclude(prompt, "A <from_person>");
        assert.deepStrictEqual(yield* statusesOf(child), ["answered"]);
        assert.deepStrictEqual(openByPatches(harness), []);
      }),
    );
  });

  it.live("sends no answer to a thread that was settled, which reported once", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const { parent, child, questionId } = yield* askParent(agent);
        yield* waitForPrompts(agent, 2);
        assert.isTrue((yield* (yield* Studio).archiveChat(child)).ok);
        const answer = yield* agent.call(1, "zeke_answer_question", {
          questionId,
          answer: "Banks",
        });
        assert.strictEqual(errorOf(answer), "not_allowed");
        assert.include(messageOf(answer), "is settled, and only the person can reopen it");
        const reports = (yield* store.listThreadMessages(scopeA, parent)).filter(
          ({ kind }) => kind === "report",
        );
        assert.lengthOf(reports, 1);
      }),
    );
  });

  it.live("lets it pass the question on, and takes no answer from it after", () => {
    const agent = makeAgent();
    return withApp(agent, (harness) =>
      Effect.gen(function* () {
        const { child, questionId } = yield* askParent(agent);
        yield* waitForPrompts(agent, 2);
        for (let time = 0; time < 2; time += 1) {
          const passed = yield* agent.call(1, "zeke_pass_question_to_person", { questionId });
          assert.strictEqual(dataOf(passed).state, "with_person");
        }
        const late = yield* agent.call(1, "zeke_answer_question", { questionId, answer: "Banks" });
        assert.include(messageOf(late), "The person has this question now");
        assert.deepStrictEqual(yield* openIds, [questionId]);
        assert.deepStrictEqual(openByPatches(harness), [questionId]);
        assert.isTrue((yield* reply(questionId, picked("Banks"))).ok);
        // Straight to the thread that asked, not back up the tree.
        yield* waitForPrompts(agent, 3);
        assert.strictEqual(agent.inputs[2]!.chatId, child);
      }),
    );
  });

  it.live("asks the person when it forgets, or when only they can say", () => {
    const agent = makeAgent();
    return withApp(agent, (harness) =>
      Effect.gen(function* () {
        const { parent, child, questionId } = yield* askParent(agent);
        yield* waitForPrompts(agent, 2);
        yield* finish(agent, 1, parent);
        yield* waitForEffect(() => Effect.sync(() => openByPatches(harness).includes(questionId)));
        assert.deepStrictEqual(yield* openIds, [questionId]);
        yield* reply(questionId, { kind: "skip" });
        yield* waitForPrompts(agent, 3);
        assert.include(agent.inputs[2]!.prompt, "The person skipped this");
        assert.deepStrictEqual(yield* statusesOf(child), ["skipped"]);

        const only = yield* agent.call(2, "zeke_ask_user", { ...simple, onlyPerson: true });
        assert.deepStrictEqual(dataOf(only).asked, { who: "person" });
        yield* finish(agent, 2, child);
        yield* settle;
        assert.lengthOf(yield* runsOf(parent), 1);
      }),
    );
  });

  it.live("knows only questions asked of this thread", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const { child, questionId } = yield* askParent(agent);
        yield* waitForPrompts(agent, 2);
        const stranger = yield* makeChat("Stranger");
        yield* say(stranger, "Meddle");
        yield* waitForPrompts(agent, 3);
        for (const id of [questionId, "made-up", child]) {
          for (const [tool, more] of [
            ["zeke_answer_question", { answer: "Mine" }],
            ["zeke_pass_question_to_person", {}],
          ] as const) {
            const answer = yield* agent.call(2, tool, { questionId: id, ...more });
            assert.strictEqual(errorOf(answer), "not_found");
          }
        }
        assert.deepStrictEqual(yield* statusesOf(child), ["with_parent"]);
      }),
    );
  });

  it.live("asks the person when the thread above cannot take it up", () => {
    const agent = makeAgent();
    const dirs = makeDirs();
    return Effect.gen(function* () {
      const ids = yield* withApp(
        agent,
        () =>
          Effect.gen(function* () {
            const parent = yield* makeChat("Parent");
            const child = yield* makeChat("Child", parent);
            yield* say(parent, "Lead");
            yield* say(child, "Work");
            yield* waitForPrompts(agent, 2);
            const index = agent.inputs.findIndex(({ chatId }) => chatId === child);
            const questionId = yield* ask(agent, index);
            yield* finish(agent, index, child);
            assert.deepStrictEqual(yield* openIds, []);
            return { questionId };
          }),
        dirs,
      );
      // The parent was at work when the app went, so now it waits for the person too.
      yield* withApp(
        makeAgent(),
        () =>
          waitForEffect(() => openIds.pipe(Effect.map((ids_) => ids_.includes(ids.questionId)))),
        dirs,
      );
    });
  });
});

describe("the person's answer", () => {
  it.live("counts once, however often and from wherever it is sent", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const chatId = yield* makeChat("Launch");
        yield* say(chatId, "Go");
        yield* waitForPrompts(agent, 1);
        const questionId = yield* ask(agent, 0);
        yield* finish(agent, 0, chatId);
        const answers = yield* Effect.all(
          [picked("Banks"), picked("Banks"), picked("Small teams"), { kind: "skip" } as const].map(
            (given) => reply(questionId, given),
          ),
          { concurrency: "unbounded" },
        );
        assert.lengthOf(
          answers.filter(({ ok }) => ok),
          1,
        );
        for (const answer of answers) {
          if (!answer.ok) assert.include(answer.message, "already answered");
        }
        yield* waitForPrompts(agent, 2);
        yield* settle;
        assert.lengthOf(yield* runsOf(chatId), 2);
      }),
    );
  });

  it.live("is refused when it does not fit, is for another scope, or its thread is settled", () => {
    const agent = makeAgent();
    return withApp(agent, (harness) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const chatId = yield* makeChat("Launch");
        yield* say(chatId, "Go");
        yield* waitForPrompts(agent, 1);
        const questionId = yield* ask(agent, 0, { ...simple, other: false });
        yield* finish(agent, 0, chatId);
        const codeOf = (given: StudioQuestionReply, id = questionId, scope?: StudioScope) =>
          reply(id, given, scope).pipe(Effect.map((answer) => (answer.ok ? "ok" : answer.error)));
        assert.strictEqual(yield* codeOf(picked("Someone else")), "invalid_request");
        assert.strictEqual(yield* codeOf({ kind: "words", text: " " }), "invalid_request");
        assert.strictEqual(yield* codeOf(picked("Banks"), "made-up"), "not_found");
        assert.strictEqual(
          yield* codeOf(picked("Banks"), questionId, scopeOtherAccount),
          "scope_mismatch",
        );

        yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
        assert.strictEqual(yield* codeOf(picked("Banks")), "not_found");
        assert.deepStrictEqual(yield* openIds, []);
        yield* harness.selectWorkspace(scopeOtherAccount.accountId, scopeOtherAccount.workspaceId);
        assert.strictEqual(yield* codeOf(picked("Banks")), "not_found");
        yield* harness.selectWorkspace(scopeA.accountId, scopeA.workspaceId);
        assert.deepStrictEqual(yield* openIds, [questionId]);

        yield* studio.archiveChat(chatId);
        assert.deepStrictEqual(yield* openIds, []);
        assert.deepStrictEqual(openByPatches(harness), []);
        assert.strictEqual(yield* codeOf(picked("Banks")), "invalid_state");
        yield* studio.reopenChat(chatId);
        assert.deepStrictEqual(openByPatches(harness), [questionId]);
        // Typed under a question the window could not draw: no option to fit.
        assert.strictEqual(yield* codeOf({ kind: "words", text: "Someone else" }), "ok");
        assert.deepStrictEqual(yield* statusesOf(chatId), ["answered"]);
      }),
    );
  });

  it.live("needs the pictures it was asked with, but can always be skipped", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const chatId = yield* makeChat("Launch");
        yield* say(chatId, "Go");
        yield* waitForPrompts(agent, 1);
        writeFileSync(path.join(agent.inputs[0]!.workDir, "look.png"), onePixelPng);
        const questionId = yield* ask(agent, 0, compareWith({ file: "look.png" }));
        const { fileId } = (yield* store.getLibraryFileByChatPath(scopeA, chatId, "look.png"))!;
        const wrong = compareWith({ fileId, versionNumber: 7 });
        const refusal = messageOf(yield* agent.call(0, "zeke_ask_user", wrong));
        assert.include(refusal, "has no version 7");
        yield* store.deleteLibraryFile(scopeA, fileId);
        const refused = yield* reply(questionId, { kind: "answers", answers: { look: "A" } });
        assert.include(refused.ok ? "" : refused.message, "picture in this question was deleted");
        assert.isTrue((yield* reply(questionId, { kind: "skip" })).ok);
      }),
    );
  });

  it.live("may be a message in the thread instead: the agent is told not to wait", () => {
    const agent = makeAgent();
    return withApp(agent, (harness) =>
      Effect.gen(function* () {
        const chatId = yield* makeChat("Launch");
        yield* say(chatId, "Go");
        yield* waitForPrompts(agent, 1);
        const questionId = yield* ask(agent, 0);
        yield* finish(agent, 0, chatId);
        yield* say(chatId, "Do the footer first");
        yield* waitForPrompts(agent, 2);
        const { prompt } = agent.inputs[1]!;
        assert.include(prompt, "so do not wait for it");
        assert.include(prompt, "Who first?");
        assert.include(prompt, "Do the footer first");
        yield* waitForEffect(() => Effect.sync(() => openByPatches(harness).length === 0));
        assert.deepStrictEqual(yield* statusesOf(chatId), ["closed"]);
        const late = yield* reply(questionId, picked("Banks"));
        assert.strictEqual(
          late.ok ? "" : late.message,
          "This question is closed. Nothing was sent.",
        );
        yield* finish(agent, 1, chatId);
        yield* say(chatId, "And the header");
        yield* waitForPrompts(agent, 3);
        assert.notInclude(agent.inputs[2]!.prompt, "do not wait for it");
      }),
    );
  });

  it.live("is checked at the window's door", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const handlers = yield* makeStudioIpcHandlers;
        const send = handlers[StudioIpcChannel.answerStudioQuestion];
        const chatId = yield* makeChat("Launch");
        yield* say(chatId, "Go");
        yield* waitForPrompts(agent, 1);
        const questionId = yield* ask(agent, 0);
        const tooLong = "x".repeat(generatedUiLimits.answerLength + 1);
        for (const input of [
          { questionId },
          { questionId, reply: { kind: "approve" } },
          { questionId, reply: { kind: "answers", answers: { answer: { deep: true } } } },
          { questionId, reply: { kind: "words", text: tooLong } },
          { reply: { kind: "skip" } },
        ]) {
          const refused = yield* send(input);
          assert.strictEqual(refused.ok ? "" : refused.error, "invalid_request");
        }
        assert.isTrue((yield* send({ questionId, reply: { kind: "skip" } })).ok);
      }),
    );
  });
});

/** A thread that asked and whose work the app then cut off, in a new start of the app. */
const afterCutOff = <A, E>(
  work: (
    agent: Agent,
    asked: { readonly chatId: string; readonly questionId: string },
  ) => Effect.Effect<A, E, Studio | StudioStore | RunnerSupervisor>,
  dirs = makeDirs(),
) =>
  Effect.gen(function* () {
    const first = makeAgent();
    const asked = yield* withApp(
      first,
      () =>
        Effect.gen(function* () {
          const chatId = yield* makeChat("Launch");
          yield* say(chatId, "Go");
          yield* waitForPrompts(first, 1);
          return { chatId, questionId: yield* ask(first, 0) };
        }),
      dirs,
    );
    const agent = makeAgent();
    return yield* withApp(agent, () => work(agent, asked), dirs);
  });

describe("a question left open", () => {
  it.live("survives a restart at every step, and is answered once", () => {
    const dirs = makeDirs();
    const step = <A, E>(
      work: (agent: Agent) => Effect.Effect<A, E, Studio | StudioStore | RunnerSupervisor>,
    ) => {
      const agent = makeAgent();
      return withApp(agent, () => work(agent), dirs);
    };
    return Effect.gen(function* () {
      const { chatId, questionId } = yield* step((agent) =>
        Effect.gen(function* () {
          const made = yield* makeChat("Launch");
          yield* say(made, "Go");
          yield* waitForPrompts(agent, 1);
          // The app goes while the agent that asked is still in its turn.
          return { chatId: made, questionId: yield* ask(agent, 0) };
        }),
      );
      yield* step((agent) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* openIds, [questionId]);
          yield* settle;
          assert.lengthOf(agent.inputs, 0);
          // Saved, and the app goes again before the thread is woken.
          yield* (yield* StudioStore).answerQuestionAsPerson(scopeA, {
            questionId,
            body: "Banks",
            payload: { outcome: "answered", answers: { answer: "Banks" } },
          });
        }),
      );
      yield* step((agent) =>
        Effect.gen(function* () {
          yield* waitForPrompts(agent, 1);
          assert.include(agent.inputs[0]!.prompt, '{"answer":"Banks"}');
          assert.isFalse((yield* reply(questionId, picked("Banks"))).ok);
          yield* finish(agent, 0, chatId);
        }),
      );
      yield* step((agent) =>
        Effect.gen(function* () {
          yield* settle;
          assert.lengthOf(agent.inputs, 0);
          assert.deepStrictEqual(yield* statusesOf(chatId), ["answered"]);
        }),
      );
    });
  });

  it.live("has its answer tried again when the thread could not start for it", () =>
    afterCutOff((agent, { questionId }) =>
      Effect.gen(function* () {
        agent.control.refuse = true;
        assert.isTrue((yield* reply(questionId, picked("Banks"))).ok);
        yield* waitForEffect(() => Effect.sync(() => agent.refused.length === 1));
        agent.control.refuse = false;
        yield* waitForPrompts(agent, 1);
        assert.include(agent.inputs[0]!.prompt, '{"answer":"Banks"}');
      }),
    ),
  );

  it.live("has its answer tried three times, and then the person is asked for", () =>
    afterCutOff((agent, { chatId, questionId }) =>
      Effect.gen(function* () {
        agent.control.refuse = true;
        assert.isTrue((yield* reply(questionId, picked("Banks"))).ok);
        yield* waitForRuns(chatId, (runs) => runs.at(-1)?.errorCode === messagesWaitingErrorCode);
        yield* settle;
        assert.lengthOf(agent.refused, maxFailedWakes);
        agent.control.refuse = false;
        yield* settle;
        assert.lengthOf(agent.inputs, 0);
        const pending = yield* (yield* StudioStore).listPendingThreadMessages(scopeA, chatId);
        assert.deepStrictEqual(
          pending.map(({ body }) => body),
          ["Banks"],
        );
      }),
    ),
  );

  it.live("keeps its answer going when the app quits with the thread still in the queue", () => {
    const dirs = makeDirs();
    return Effect.gen(function* () {
      const chatId = yield* afterCutOff(
        (agent, asked) =>
          Effect.gen(function* () {
            const limited = yield* (yield* Studio).updateSettings({ maxRunningThreads: 3 });
            assert.isTrue(limited.ok);
            for (const name of ["a", "b", "c"]) {
              yield* say(yield* makeChat(name), `Fill ${name}`);
            }
            yield* waitForPrompts(agent, 3);
            assert.isTrue((yield* reply(asked.questionId, picked("Banks"))).ok);
            yield* waitForRuns(asked.chatId, (runs) => runs.at(-1)?.status === "queued");
            return asked.chatId;
          }),
        dirs,
      );
      const agent = makeAgent();
      yield* withApp(
        agent,
        () =>
          Effect.gen(function* () {
            yield* waitForPrompts(agent, 1);
            yield* settle;
            assert.lengthOf(agent.inputs, 1);
            assert.strictEqual(agent.inputs[0]!.chatId, chatId);
            assert.include(agent.inputs[0]!.prompt, '{"answer":"Banks"}');
          }),
        dirs,
      );
    });
  });

  it.live("does not take up interrupted work for an answer from before", () => {
    const dirs = makeDirs();
    const agent = makeAgent();
    return Effect.gen(function* () {
      yield* withApp(
        agent,
        () =>
          Effect.gen(function* () {
            yield* say(yield* makeChat("Launch"), "Go");
            yield* waitForPrompts(agent, 1);
            // Answered while its agent is still at work, and then the app goes.
            assert.isTrue((yield* reply(yield* ask(agent, 0), picked("Banks"))).ok);
          }),
        dirs,
      );
      const later = makeAgent();
      yield* withApp(
        later,
        () =>
          Effect.gen(function* () {
            yield* settle;
            assert.lengthOf(later.inputs, 0);
          }),
        dirs,
      );
    });
  });

  it.live("goes with the run that is stopped, and its agent hears of it next time", () => {
    const agent = makeAgent();
    return withApp(agent, (harness) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const chatId = yield* makeChat("Launch");
        const runId = yield* say(chatId, "Go");
        yield* waitForPrompts(agent, 1);
        const questionId = yield* ask(agent, 0);
        yield* studio.cancelRun({ runId });
        yield* waitForRuns(chatId, ([run]) => run?.status === "cancelled");
        yield* waitForEffect(() => Effect.sync(() => openByPatches(harness).length === 0));
        assert.deepStrictEqual(yield* openIds, []);
        assert.isFalse((yield* reply(questionId, picked("Banks"))).ok);
        // A call that was on its way when the run ended leaves nothing behind.
        const late = yield* (yield* StudioStore).askQuestion(scopeA, {
          id: "late",
          fromRunId: runId,
          onlyPerson: true,
          body: "Too late?",
        });
        assert.deepStrictEqual(late, { kind: "run_ended" });
        yield* say(chatId, "Something else");
        yield* waitForPrompts(agent, 2);
        assert.include(agent.inputs[1]!.prompt, "do not wait for it");
      }),
    );
  });

  it.live("says what closed it: the person going on, or Stop", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const reasonOf = (chatId: string) =>
          studio
            .getChatPage(chatId)
            .pipe(Effect.map((page) => (page.ok ? page.data.questions?.[0]?.closedBy : undefined)));
        const stopRun = (chatId: string, place: number) =>
          Effect.gen(function* () {
            yield* waitForRuns(chatId, (runs) => runs.length > place);
            yield* studio.cancelRun({ runId: (yield* runsOf(chatId))[place]!.runId });
            yield* waitForRuns(chatId, (runs) => runs[place]?.status === "cancelled");
            yield* settle;
          });
        const wake = (chatId: string) =>
          Effect.gen(function* () {
            yield* studio.mailbox.send(scopeA, {
              fromChatId: yield* makeChat("Other"),
              toChatId: chatId,
              kind: "message",
              body: "By the way",
            });
          });

        // They went on, and stopped that later: a Stop after the fact changes nothing.
        const wentOn = yield* makeChat("Went on");
        yield* say(wentOn, "One");
        yield* waitForPrompts(agent, 1);
        yield* ask(agent, 0);
        assert.isNull(yield* reasonOf(wentOn));
        yield* finish(agent, 0, wentOn);
        yield* say(wentOn, "Never mind");
        yield* waitForPrompts(agent, 2);
        assert.strictEqual(yield* reasonOf(wentOn), "went_on");
        yield* stopRun(wentOn, 1);
        assert.strictEqual(yield* reasonOf(wentOn), "went_on");

        // Their message was stopped before it started, and then Stop closed the question.
        const stopped = yield* makeChat("Stopped");
        yield* say(stopped, "Two");
        yield* waitForPrompts(agent, 3);
        yield* ask(agent, 2);
        yield* finish(agent, 2, stopped);
        yield* studio.updateSettings({ maxRunningThreads: 1 });
        const busy = yield* makeChat("Busy");
        yield* say(busy, "Keep going");
        yield* waitForPrompts(agent, 4);
        yield* say(stopped, "Never mind that");
        yield* stopRun(stopped, 1);
        assert.deepStrictEqual(yield* statusesOf(stopped), ["with_person"]);
        assert.isNull(yield* reasonOf(stopped));
        yield* wake(stopped);
        yield* stopRun(stopped, 2);
        assert.deepStrictEqual(yield* statusesOf(stopped), ["closed"]);
        assert.strictEqual(yield* reasonOf(stopped), "stopped");
        // What they write next did not close it either.
        yield* finish(agent, 3, busy);
        yield* say(stopped, "Something new");
        yield* waitForPrompts(agent, 5);
        assert.strictEqual(yield* reasonOf(stopped), "stopped");
      }),
    );
  });

  it.live("leaves the asking thread's page with the thread that answered it", () => {
    const agent = makeAgent();
    return withApp(agent, (harness) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const { parent, child, questionId } = yield* askParent(agent);
        yield* waitForPrompts(agent, 2);
        const answer = { questionId, answer: "Small teams." };
        assert.isTrue((yield* agent.call(1, "zeke_answer_question", answer)).ok);
        yield* studio.setVisibleChat(child);
        yield* finish(agent, 1, parent);
        assert.deepStrictEqual(yield* statusesOf(child), ["answered"]);
        const before = harness.changed.length;
        assert.isTrue((yield* studio.deleteChat(parent)).ok);
        assert.deepStrictEqual(yield* statusesOf(child), []);
        const told = harness.changed
          .slice(before)
          .flatMap(({ patches }) => patches)
          .filter((patch) => patch.kind === "thread_question_removed");
        assert.deepStrictEqual(told, [
          { kind: "thread_question_removed", chatId: child, questionId },
        ]);
      }),
    );
  });

  it.live("tells the thread that asked when an answer is dropped with the run that held it", () => {
    const agent = makeAgent();
    return withApp(agent, (harness) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const [asking, busy] = [yield* makeChat("Asking"), yield* makeChat("Busy")];
        yield* studio.updateSettings({ maxRunningThreads: 1 });
        yield* studio.setVisibleChat(asking);
        yield* say(asking, "Go");
        yield* waitForPrompts(agent, 1);
        const questionId = yield* ask(agent, 0);
        yield* finish(agent, 0, asking);
        yield* say(busy, "Keep going");
        yield* waitForPrompts(agent, 2);
        assert.isTrue((yield* reply(questionId, picked("Banks"))).ok);
        yield* waitForRuns(asking, (runs) => runs[1]?.status === "queued");
        assert.deepStrictEqual(yield* statusesOf(asking), ["answered"]);

        yield* studio.cancelRun({ runId: (yield* runsOf(asking))[1]!.runId });
        yield* waitForRuns(asking, (runs) => runs[1]?.status === "cancelled");
        yield* settle;
        assert.deepStrictEqual(yield* statusesOf(asking), ["closed"]);
        const told = harness.changed
          .flatMap(({ patches }) => patches)
          .flatMap((patch) =>
            patch.kind === "thread_question_changed" ? [studioQuestionStatus(patch.question)] : [],
          );
        assert.deepStrictEqual(told, ["with_person", "answered", "closed"]);
      }),
    );
  });

  it.live("goes with a later run that is stopped too, and is told of once", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const chatId = yield* makeChat("Launch");
        yield* say(chatId, "Go");
        yield* waitForPrompts(agent, 1);
        yield* ask(agent, 0);
        yield* finish(agent, 0, chatId);
        // Another thread's message wakes it, and the person stops that run.
        yield* studio.mailbox.send(scopeA, {
          fromChatId: yield* makeChat("Other"),
          toChatId: chatId,
          kind: "message",
          body: "By the way",
        });
        yield* waitForPrompts(agent, 2);
        yield* studio.cancelRun({ runId: agent.inputs[1]!.runId });
        yield* waitForRuns(chatId, (runs) => runs[1]?.status === "cancelled");
        assert.deepStrictEqual(yield* openIds, []);
        yield* say(chatId, "Next");
        yield* waitForPrompts(agent, 3);
        assert.include(agent.inputs[2]!.prompt, "do not wait for it");
        yield* finish(agent, 2, chatId);
        yield* say(chatId, "And then");
        yield* waitForPrompts(agent, 4);
        assert.notInclude(agent.inputs[3]!.prompt, "do not wait for it");
      }),
    );
  });

  it.live("is told of by the next in the queue, though one after it was taken back", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const chatId = yield* makeChat("Launch");
        yield* say(chatId, "Go");
        yield* waitForPrompts(agent, 1);
        yield* ask(agent, 0);
        yield* say(chatId, "Second");
        yield* say(chatId, "Third");
        const [, , third] = yield* store.listRuns(scopeA, chatId);
        yield* studio.cancelRun({ runId: third!.runId });
        yield* waitForRuns(chatId, (runs) => runs[2]?.status === "cancelled");
        yield* studio.cancelRun({ runId: agent.inputs[0]!.runId });
        yield* waitForPrompts(agent, 2);
        assert.include(agent.inputs[1]!.prompt, "Second");
        assert.include(agent.inputs[1]!.prompt, "do not wait for it");
      }),
    );
  });

  it.live("is told of by the first run after the Stop that closed it, and by no later one", () => {
    const agent = makeAgent();
    const told = "do not wait for it";
    return withApp(agent, () =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        // The thread above has read the first one, and has a run of its own on it.
        const { child, questionId } = yield* askParent(agent);
        yield* waitForPrompts(agent, 2);
        const stop = (index: number) =>
          Effect.gen(function* () {
            const { runId } = agent.inputs[index]!;
            yield* studio.cancelRun({ runId });
            yield* waitForRuns(child, (runs) =>
              runs.some((run) => run.runId === runId && run.status === "cancelled"),
            );
          });
        const next = (prompt: string) =>
          Effect.gen(function* () {
            const index = agent.inputs.length;
            yield* say(child, prompt);
            yield* waitForPrompts(agent, index + 1);
            return index;
          });
        yield* studio.mailbox.send(scopeA, {
          fromChatId: yield* makeChat("Other"),
          toChatId: child,
          kind: "message",
          body: "By the way",
        });
        yield* waitForPrompts(agent, 3);
        yield* stop(2);
        assert.deepStrictEqual(yield* statusesOf(child), ["closed"]);
        const first = yield* next("First");
        assert.include(agent.inputs[first]!.prompt, told);
        // Another question, closed by another Stop: only that one is news.
        yield* ask(agent, first, { question: "And the colour?", onlyPerson: true });
        yield* stop(first);
        const second = yield* next("Second");
        assert.include(agent.inputs[second]!.prompt, "And the colour?");
        assert.notInclude(agent.inputs[second]!.prompt, "Who first?");
        yield* stop(second);
        const third = yield* next("Third");
        assert.notInclude(agent.inputs[third]!.prompt, told);

        // One the person's message passed over was told of then, and is not by a Stop after it.
        yield* ask(agent, third, { question: "And the font?", onlyPerson: true });
        yield* finish(agent, third, child);
        const passing = yield* next("Never mind");
        assert.include(agent.inputs[passing]!.prompt, "And the font?");
        yield* stop(passing);
        assert.notInclude(agent.inputs[yield* next("Last")]!.prompt, told);
        assert.isFalse((yield* reply(questionId, picked("Banks"))).ok);
      }),
    );
  });

  it.live.each([
    ["crashed", (harness: StudioServiceHarness) => Effect.sync(harness.crashRunner)],
    // Such as for an update that then can't be installed: these runs end without a word.
    ["was stopped", () => Effect.flatMap(RunnerSupervisor, (supervisor) => supervisor.shutdown(0))],
  ] as const)("leaves the window once answered, though the runner %s before it came", ([, end]) => {
    const agent = makeAgent();
    return withApp(agent, (harness) =>
      Effect.gen(function* () {
        const { questionId } = yield* askParent(agent);
        yield* waitForPrompts(agent, 2);
        assert.deepStrictEqual(yield* openIds, []);
        // The thread above goes down with the question, which is the person's now.
        yield* end(harness);
        yield* waitForEffect(() => openIds.pipe(Effect.map((open) => open.length === 1)));
        const snapshot = { ids: yield* openIds, at: harness.changed.length };
        assert.deepStrictEqual(snapshot.ids, [questionId]);
        assert.isTrue((yield* reply(questionId, picked("Banks"))).ok);
        assert.deepStrictEqual(openByPatches(harness, snapshot), []);
      }),
    );
  });

  it.live("goes with its thread, and outlives the thread that was asked", () => {
    const agent = makeAgent();
    return withApp(agent, (harness) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const { parent, child, questionId } = yield* askParent(agent);
        yield* waitForPrompts(agent, 2);
        assert.isTrue((yield* studio.deleteChat(parent)).ok);
        assert.deepStrictEqual(yield* openIds, [questionId]);
        assert.deepStrictEqual(openByPatches(harness), [questionId]);
        assert.isTrue((yield* studio.deleteChat(child)).ok);
        assert.deepStrictEqual(yield* openIds, []);
        assert.deepStrictEqual(openByPatches(harness), []);
        const late = yield* reply(questionId, picked("Banks"));
        assert.strictEqual(late.ok ? "" : late.error, "not_found");
      }),
    );
  });

  it.live("waits through a sign-out, answered by nobody else", () => {
    const agent = makeAgent();
    return withApp(agent, (harness) =>
      Effect.gen(function* () {
        const chatId = yield* makeChat("Launch");
        yield* say(chatId, "Go");
        yield* waitForPrompts(agent, 1);
        const questionId = yield* ask(agent, 0);
        yield* finish(agent, 0, chatId);
        yield* harness.signOutAccount(scopeA.accountId);
        const out = yield* reply(questionId, picked("Banks"));
        assert.strictEqual(out.ok ? "" : out.error, "not_signed_in");
        yield* harness.signInAccount(scopeA.accountId, scopeA.workspaceId);
        assert.deepStrictEqual(yield* openIds, [questionId]);
        assert.isTrue((yield* reply(questionId, picked("Banks"))).ok);
        yield* waitForPrompts(agent, 2);
      }),
    );
  });
});
