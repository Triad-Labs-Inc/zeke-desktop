import { assert, describe, it } from "@effect/vitest";
import type { StudioThreadMessage } from "@zeke/shared";
import { studioTalkLimits } from "@zeke/shared/studioThreadTalks";
import { Effect } from "effect";
import { DatabaseSync } from "node:sqlite";
import {
  type SendThreadMessageResult,
  studioDbPath,
  type StudioStoreService,
} from "../src/main/studio/store/StudioStore.ts";
import { makeBaseTarget } from "./studioRunnerTestHelpers.ts";
import { createTempRootTracker, scopeA, withStudioStore } from "./studioStoreTestHelpers.ts";

const makeTempRoot = createTempRootTracker();

/**
 * What the store counts of threads that keep each other going, whatever happens
 * around them: only the person's own word may start it again.
 */

const { rounds, roundsInTree, runsInGroup, runsInTree } = studioTalkLimits;

const talkers = (store: StudioStoreService) => {
  let made = 0;
  const next = (what: string) => `${what}-${(made += 1)}`;
  const chat = (title: string, inside?: string) =>
    inside === undefined
      ? store.createChat(scopeA, { chatId: title, title })
      : store.createChildChat(scopeA, { chatId: title, title, parentChatId: inside });
  /** A run of `from`, nobody's word unless `person`, that does `work`. */
  const inRun = <A>(
    from: string,
    work: (runId: string) => Effect.Effect<A, unknown>,
    person = false,
  ) =>
    Effect.gen(function* () {
      const { run } = yield* store.startRun(scopeA, {
        chatId: from,
        clientRequestId: next("request"),
        prompt: person ? "Go on" : "",
        target: makeBaseTarget(),
        origin: person ? "studio" : "delegation",
      });
      yield* store.transitionRun(scopeA, { runId: run.runId, to: "starting" });
      const result = yield* work(run.runId);
      yield* store.finishRun(scopeA, { runId: run.runId, status: "cancelled", errorCode: "done" });
      return result;
    });
  const sendFrom = (runId: string, to: string) =>
    store.sendThreadMessage(scopeA, {
      id: next("message"),
      fromRunId: runId,
      toChatId: to,
      body: "Hello",
      payload: null,
      inReplyTo: null,
    });
  const send = (from: string, to: string) => inRun(from, (runId) => sendFrom(runId, to));
  /** A run of `chatId` that takes what waits for it. */
  const inWake = (chatId: string) =>
    Effect.gen(function* () {
      const { run } = yield* store.startRun(scopeA, {
        chatId,
        clientRequestId: next("wake"),
        prompt: "",
        target: makeBaseTarget(),
        origin: "delegation",
      });
      yield* store.claimThreadMessages(scopeA, run.runId);
      yield* store.transitionRun(scopeA, { runId: run.runId, to: "starting" });
      yield* store.finishRun(scopeA, { runId: run.runId, status: "cancelled", errorCode: "x" });
    });
  const personIn = (chatId: string) => inRun(chatId, () => Effect.void, true);
  /** `one` writes to `other` until the two are paused; answers from how many runs it could. */
  const untilPaused = (one: string, other: string) =>
    Effect.gen(function* () {
      for (let runs = 0; ; runs += 1) {
        yield* store.cancelPendingThreadMessages(scopeA, { toChatIds: [other] });
        const sent = yield* send(one, other);
        if (stateOf(sent) !== "pending") return runs;
        assert.isBelow(runs, 1_000);
      }
    });
  const talks = store
    .listPausedTalks(scopeA)
    .pipe(
      Effect.map((all) =>
        all.map(({ kind, threads }) => [kind, ...threads.map(({ chatId }) => chatId).toSorted()]),
      ),
    );
  return { chat, inRun, inWake, sendFrom, send, personIn, untilPaused, talks };
};
const stateOf = (sent: SendThreadMessageResult): string =>
  sent.kind === "sent" ? (sent.message.stateReason ?? sent.message.state) : sent.kind;
const pausedIn = (messages: ReadonlyArray<StudioThreadMessage>) =>
  messages.filter(({ state, stateReason }) => state === "pending" && stateReason === "paused");

const withTalkers = <A, E>(
  work: (store: StudioStoreService, talk: ReturnType<typeof talkers>) => Effect.Effect<A, E>,
  root = makeTempRoot(),
) =>
  withStudioStore(root, (store) =>
    Effect.gen(function* () {
      yield* store.openScope(scopeA);
      return yield* work(store, talkers(store));
    }),
  );

describe("two threads that are paused, or stopped", () => {
  it.effect.each([
    ["separate", undefined],
    ["in one tree", "root"],
  ] as const)("%s: stay so when other threads are deleted or moved", ([, inside]) =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        yield* talk.chat("root");
        yield* talk.chat("ping", inside);
        yield* talk.chat("pong", inside);
        yield* talk.chat("third", "root");
        yield* talk.chat("fourth", "third");
        yield* talk.chat("elsewhere");
        for (const chatId of ["root", "third", "fourth", "elsewhere"]) yield* talk.personIn(chatId);
        assert.strictEqual(
          yield* talk.untilPaused("ping", "pong"),
          inside === undefined ? rounds : roundsInTree,
        );
        const isPaused = Effect.gen(function* () {
          assert.deepStrictEqual(yield* store.releasePausedMessages(scopeA), []);
          assert.deepStrictEqual(yield* talk.talks, [["pair", "ping", "pong"]]);
        });
        yield* store.deleteChat(scopeA, "third");
        yield* isPaused;
        yield* store.reparentChat(scopeA, "elsewhere", "root");
        yield* isPaused;
        yield* store.reparentChat(scopeA, "elsewhere", null);
        yield* store.reparentChat(scopeA, "pong", null);
        yield* isPaused;

        const decide = (decision: "stop" | "keep_going") =>
          store.decideTalk(scopeA, { kind: "pair", chatIds: ["pong", "ping"], decision });
        assert.lengthOf((yield* decide("stop")) ?? [], 1);
        yield* store.deleteChat(scopeA, "elsewhere");
        yield* store.deleteChat(scopeA, "root");
        assert.strictEqual(stateOf(yield* talk.send("ping", "pong")), "talk_stopped");
        assert.strictEqual(stateOf(yield* talk.send("pong", "ping")), "talk_stopped");
        // Too late for the other button, and only the person's word opens it.
        assert.isUndefined(yield* decide("keep_going"));
        yield* talk.personIn("pong");
        assert.strictEqual(stateOf(yield* talk.send("ping", "pong")), "pending");
      }),
    ),
  );

  it.effect("send their questions to the person, and an answer to one from before", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        yield* talk.chat("parent");
        yield* talk.chat("child", "parent");
        let asked = 0;
        const ask = (runId: string) =>
          store
            .askQuestion(scopeA, {
              id: `q-${(asked += 1)}`,
              fromRunId: runId,
              onlyPerson: false,
              body: "Which one?",
            })
            .pipe(
              Effect.map((result) =>
                result.kind === "asked" ? result.question.toChatId : result.kind,
              ),
            );
        const answer = (questionId: string) =>
          talk.inRun("parent", (fromRunId) =>
            store.answerQuestionAsThread(scopeA, {
              id: `a-${questionId}`,
              questionId,
              fromChatId: "parent",
              fromRunId,
              toChatId: "child",
              readerMode: "supervised",
              body: "The left one",
            }),
          );
        const holderOf = (id: string) =>
          store
            .getThreadQuestion(scopeA, id)
            .pipe(Effect.map((found) => [found?.question.toChatId, found?.answer?.body ?? null]));

        assert.strictEqual(yield* talk.inRun("child", ask), "parent");
        assert.strictEqual(yield* talk.inRun("child", ask), "parent");
        assert.strictEqual((yield* answer("q-1")).kind, "answered");
        // Only what is paused between them; a stopped run would take its questions back.
        while ((yield* talk.talks).length === 0) {
          const sent = yield* talk.send("child", "parent");
          if (sent.kind === "too_many_waiting") {
            const waiting = yield* store.listPendingThreadMessages(scopeA, "parent");
            yield* store.cancelPendingThreadMessages(scopeA, {
              ids: waiting.filter(({ kind }) => kind === "message").map(({ id }) => id),
            });
          }
        }
        assert.deepStrictEqual(yield* holderOf("q-2"), ["parent", null]);
        assert.isNull(yield* talk.inRun("child", ask));
        yield* store.decideTalk(scopeA, {
          kind: "pair",
          chatIds: ["child", "parent"],
          decision: "stop",
        });
        assert.isNull(yield* talk.inRun("child", ask));
        yield* store.takeChangedQuestions(scopeA);
        assert.strictEqual((yield* answer("q-2")).kind, "talk_paused");
        // The window, and whoever keeps its pictures, hear that the question moved.
        assert.deepStrictEqual(
          (yield* store.takeChangedQuestions(scopeA)).map(({ questionId }) => questionId),
          ["q-2"],
        );
        assert.deepStrictEqual(yield* holderOf("q-2"), [null, null]);
        // The person's answer is their word there, which opens the two again.
        yield* store.answerQuestionAsPerson(scopeA, { questionId: "q-2", body: "The right one" });
        assert.strictEqual(yield* talk.inRun("child", ask), "parent");
      }),
    ),
  );

  it.effect("note a question that is the person's again, once its answer is refused", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        yield* talk.chat("parent");
        yield* talk.chat("child", "parent");
        yield* talk.inRun("child", (fromRunId) =>
          store.askQuestion(scopeA, {
            id: "question",
            fromRunId,
            onlyPerson: false,
            body: "Which one?",
          }),
        );
        yield* talk.inRun("parent", (fromRunId) =>
          store.answerQuestionAsThread(scopeA, {
            id: "answer",
            questionId: "question",
            fromChatId: "parent",
            fromRunId,
            toChatId: "child",
            readerMode: "supervised",
            body: "The left one",
          }),
        );
        yield* store.takeChangedQuestions(scopeA);
        const { refused, questionsForPerson } = yield* store.refuseThreadMessages(scopeA, {
          chatId: "child",
          mode: "full_access",
        });
        assert.deepStrictEqual(
          [refused, questionsForPerson].map((all) => all.map(({ id }) => id)),
          [["answer"], ["question"]],
        );
        assert.deepStrictEqual(yield* store.takeChangedQuestions(scopeA), [
          { questionId: "question", askedBy: "child" },
        ]);
      }),
    ),
  );

  it.effect("keep nobody else out, and hold only a few messages themselves", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        for (const chatId of ["ping", "pong", "other"]) yield* talk.chat(chatId);
        yield* talk.untilPaused("ping", "pong");
        const more: Array<string> = [];
        while (more.at(-1) !== "too_many_paused")
          more.push(stateOf(yield* talk.send("ping", "pong")));
        assert.lengthOf(more, studioTalkLimits.paused);
        for (let count = 0; count < rounds; count += 1) {
          assert.strictEqual(stateOf(yield* talk.send("other", "pong")), "pending");
        }
        const mail = yield* store.listThreadMessages(scopeA, "pong");
        assert.lengthOf(pausedIn(mail), studioTalkLimits.paused);
      }),
    ),
  );
});

const pairOf = (...pair: ReadonlyArray<string>) => pair.toSorted().join(" ");
const isFull = (store: StudioStoreService, chatId: string) => store.isTreeAtLimit(scopeA, chatId);
/** What comes of an agent starting a thread on its own. */
const startsSeparate = (store: StudioStoreService, talk: ReturnType<typeof talkers>) => {
  let made = 0;
  return (from: string) =>
    talk.inRun(from, (runId) =>
      store
        .createSeparateChat(scopeA, {
          chatId: `separate-${(made += 1)}`,
          spawnedByRunId: runId,
          brief: { body: "Do it" },
        })
        .pipe(
          Effect.as("started"),
          Effect.catch((error) => Effect.succeed("reason" in error ? error.reason : error["_tag"])),
        ),
    );
};
const runs = (talk: ReturnType<typeof talkers>, chatId: string, count: number) =>
  Effect.forEach(Array.from({ length: count }), () => talk.inRun(chatId, () => Effect.void), {
    discard: true,
  });

describe("a tree, or separate threads, whose runs were counted together", () => {
  it.effect("keep their count in every tree that comes of theirs", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        yield* talk.chat("root");
        for (const child of ["a", "b", "c"]) yield* talk.chat(child, "root");
        yield* talk.chat("deep", "a");
        yield* talk.chat("alone");
        yield* runs(talk, "a", 60);
        yield* runs(talk, "c", 60);
        yield* runs(talk, "root", runsInTree - 121);
        assert.isFalse(yield* isFull(store, "deep"));
        yield* runs(talk, "b", 1);
        assert.isTrue(yield* isFull(store, "deep"));
        // Its share stays when a thread goes, is moved out, or leaves its own inside behind.
        yield* store.deleteChat(scopeA, "c");
        assert.isTrue(yield* isFull(store, "root"));
        yield* store.reparentChat(scopeA, "b", null);
        assert.deepStrictEqual(
          [yield* isFull(store, "b"), yield* isFull(store, "root")],
          [true, true],
        );
        yield* store.deleteChat(scopeA, "root");
        yield* store.deleteChat(scopeA, "a");
        assert.isTrue(yield* isFull(store, "deep"));
        assert.isFalse(yield* isFull(store, "alone"));

        // Something waits, so it asks; Stop is kept by what comes of the tree as well.
        yield* talk.chat("last", "deep");
        yield* talk.send("deep", "last");
        assert.deepStrictEqual(yield* talk.talks, [["tree", "deep"]]);
        yield* store.decideTalk(scopeA, { kind: "tree", chatIds: ["deep"], decision: "stop" });
        assert.deepStrictEqual(yield* talk.talks, []);
        yield* store.reparentChat(scopeA, "last", null);
        assert.strictEqual(stateOf(yield* talk.send("deep", "last")), "talk_stopped");
        // Whoever writes: only the person's word there opens it.
        assert.strictEqual(stateOf(yield* talk.send("alone", "last")), "talk_stopped");
        // Into another tree it brings its count, and its Stop only for itself: nobody
        // said Stop to that one, so there the person is asked.
        yield* store.reparentChat(scopeA, "last", "alone");
        assert.isTrue(yield* isFull(store, "alone"));
        assert.strictEqual(stateOf(yield* talk.send("deep", "alone")), "paused");
        assert.deepStrictEqual(yield* talk.talks, [["tree", "alone", "deep"]]);
        yield* talk.chat("beside", "alone");
        yield* talk.personIn("beside");
        assert.isFalse(yield* isFull(store, "last"));
        assert.strictEqual(stateOf(yield* talk.send("alone", "last")), "talk_stopped");
        // What the person says in the main thread is for all that is in it now.
        yield* talk.personIn("alone");
        assert.strictEqual(stateOf(yield* talk.send("alone", "last")), "pending");
      }),
    ),
  );

  it.effect("count once what two trees share, however often a thread goes out and back", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        for (const chatId of ["root", "small", "large"]) yield* talk.chat(chatId);
        yield* talk.chat("child", "root");
        yield* talk.chat("deep", "child");
        const shared = Math.ceil(runsInTree / 2) + 5;
        yield* runs(talk, "deep", shared - 10);
        yield* runs(talk, "root", 10);
        for (let trip = 0; trip < 8; trip += 1) {
          yield* store.reparentChat(scopeA, "child", null);
          yield* store.reparentChat(scopeA, "child", "root");
        }
        yield* runs(talk, "root", runsInTree - shared - 1);
        assert.isFalse(yield* isFull(store, "deep"));
        yield* runs(talk, "deep", 1);
        assert.isTrue(yield* isFull(store, "root"));

        // Into another tree it brings its own along, and the larger of the two counts.
        yield* runs(talk, "large", runsInTree - 1);
        yield* runs(talk, "small", 20);
        yield* store.reparentChat(scopeA, "small", "large");
        assert.isFalse(yield* isFull(store, "small"));
        yield* runs(talk, "small", 1);
        assert.isTrue(yield* isFull(store, "large"));
      }),
    ),
  );

  it.effect("close what is moved under a stopped thread as well, until the person goes on", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        for (const chatId of ["root", "own", "writer"]) yield* talk.chat(chatId);
        yield* talk.chat("child", "root");
        yield* talk.chat("inner", "own");
        yield* runs(talk, "root", runsInTree);
        yield* talk.send("root", "child");
        yield* store.decideTalk(scopeA, { kind: "tree", chatIds: ["root"], decision: "stop" });
        assert.strictEqual(stateOf(yield* talk.send("writer", "inner")), "pending");

        yield* store.reparentChat(scopeA, "own", "child");
        // What waited there ends, and nobody is asked about a tree they said Stop to.
        const ended = yield* store.releasePausedMessages(scopeA);
        assert.deepStrictEqual(
          ended.map(({ toChatId, stateReason }) => [toChatId, stateReason]),
          [["inner", "talk_stopped"]],
        );
        for (const [from, to] of [
          ["root", "own"],
          ["own", "inner"],
          ["writer", "inner"],
        ] as const) {
          assert.strictEqual(stateOf(yield* talk.send(from, to)), "talk_stopped", `${from}, ${to}`);
        }
        assert.deepStrictEqual(yield* talk.talks, []);
        assert.isTrue(yield* store.isHeldByStop(scopeA, "inner"));

        // Out again it keeps that, and only the person's word lifts it.
        yield* store.reparentChat(scopeA, "own", null);
        assert.strictEqual(stateOf(yield* talk.send("own", "inner")), "talk_stopped");
        yield* store.reparentChat(scopeA, "own", "root");
        yield* talk.personIn("root");
        assert.strictEqual(stateOf(yield* talk.send("own", "inner")), "pending");
      }),
    ),
  );

  it.effect("stay in the group, and stopped in it, when a thread leaves its main one", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        const start = startsSeparate(store, talk);
        for (const chatId of ["root", "other", "gone"]) yield* talk.chat(chatId);
        for (const chatId of ["one", "two", "three"]) yield* talk.chat(chatId, "root");
        yield* Effect.forEach(Array.from({ length: runsInGroup }), () => start("one"));
        // The one that started them, one that did not, and one that goes under another thread.
        for (const [chatId, to] of [
          ["one", null],
          ["two", null],
          ["three", "other"],
        ] as const) {
          yield* store.reparentChat(scopeA, chatId, to);
          assert.strictEqual(yield* start(chatId), "group_full", chatId);
        }
        assert.strictEqual(yield* start("other"), "group_full");
        yield* talk.personIn("two");
        assert.strictEqual(yield* start("two"), "started");

        yield* talk.chat("four", "gone");
        yield* talk.chat("five", "gone");
        yield* Effect.forEach(Array.from({ length: runsInGroup }), () => start("gone"));
        yield* talk.send("gone", "other");
        const asked = (yield* store.listPausedTalks(scopeA)).flatMap(({ kind, threads }) =>
          kind === "group" ? [threads.map(({ chatId }) => chatId)] : [],
        );
        assert.lengthOf(asked, 1);
        assert.lengthOf((yield* deciding(store)("stop", "group", ...asked[0]!)) ?? [], 1);
        yield* store.reparentChat(scopeA, "four", null);
        assert.strictEqual(yield* start("four"), "talk_stopped");
        // Nor does a thread get away from it by losing the one above.
        yield* store.deleteChat(scopeA, "gone");
        assert.strictEqual(yield* start("five"), "talk_stopped");
        yield* talk.personIn("five");
        assert.strictEqual(yield* start("five"), "started");
      }),
    ),
  );

  it.effect("count the threads a tree starts outside itself, whichever of its threads does", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        const start = startsSeparate(store, talk);
        yield* talk.chat("root");
        for (const chatId of ["one", "two"]) yield* talk.chat(chatId, "root");
        for (let count = 0; count < runsInGroup; count += 1) {
          const from = count % 2 === 0 ? "one" : "two";
          assert.strictEqual(yield* start(from), "started", `${count}`);
        }
        // None of them has run yet, and it is the same for each of the tree and for theirs.
        for (const from of ["one", "two", "root", "separate-1"]) {
          assert.strictEqual(yield* start(from), "group_full", from);
        }
        // Nor does it help to move or delete what was started.
        yield* store.reparentChat(scopeA, "separate-1", "root");
        yield* store.deleteChat(scopeA, "separate-2");
        assert.strictEqual(yield* start("two"), "group_full");
        // The person's word in the thread that starts them is enough.
        yield* talk.personIn("two");
        assert.strictEqual(yield* start("two"), "started");
        // Also in one that had started none of them.
        yield* talk.chat("three", "root");
        yield* Effect.forEach(Array.from({ length: runsInGroup - 1 }), () => start("one"));
        assert.strictEqual(yield* start("three"), "group_full");
        yield* talk.personIn("three");
        assert.strictEqual(yield* start("three"), "started");

        // Wherever the person put what was started, or the one that started it.
        yield* talk.personIn("root");
        yield* Effect.forEach(Array.from({ length: runsInGroup }), () => start("one"));
        const started = (yield* store.listThreadMessages(scopeA, "one"))
          .flatMap(({ kind, toChatId }) =>
            kind === "brief" && toChatId !== null ? [toChatId] : [],
          )
          .slice(-runsInGroup);
        for (const chatId of started) yield* store.reparentChat(scopeA, chatId, "root");
        yield* store.reparentChat(scopeA, "one", "three");
        assert.strictEqual(yield* start("three"), "group_full");
        yield* talk.personIn("two");
        for (const chatId of ["two", "three", "one", started[0]!]) {
          assert.strictEqual(yield* start(chatId), "started", chatId);
        }

        // A tree that did all it may can't go on in new ones, nor one the person stopped.
        yield* talk.chat("other");
        yield* runs(talk, "other", runsInTree);
        assert.strictEqual(yield* start("other"), "group_full");
        yield* talk.chat("below", "other");
        yield* talk.send("other", "below");
        yield* store.decideTalk(scopeA, { kind: "tree", chatIds: ["other"], decision: "stop" });
        assert.strictEqual(yield* start("other"), "talk_stopped");
      }),
    ),
  );

  it.effect("end what waits when the person says Stop, for a busy thread too", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        for (const chatId of ["root", "other"]) yield* talk.chat(chatId);
        for (const chatId of ["busy", "low"]) yield* talk.chat(chatId, "root");
        const before = yield* talk.send("low", "busy");
        yield* runs(talk, "low", runsInTree);
        const after = yield* talk.send("other", "busy");
        assert.deepStrictEqual([before, after].map(stateOf), ["pending", "paused"]);
        // Also where the message is from, for that thread waits with it.
        assert.deepStrictEqual(yield* talk.talks, [["tree", "other", "root"]]);
        const [asking] = yield* store.listPausedTalks(scopeA);
        assert.strictEqual(asking?.threads[0]?.chatId, "root");
        const ended = yield* store.decideTalk(scopeA, {
          kind: "tree",
          chatIds: ["root", "other"],
          decision: "stop",
        });
        assert.deepStrictEqual(
          (ended ?? []).map(({ stateReason }) => stateReason),
          ["talk_stopped", "talk_stopped"],
        );
        assert.deepStrictEqual(yield* store.holdAtLimit(scopeA, "busy"), {
          paused: [],
          ended: [],
          isHeld: true,
          isHeldByStop: true,
        });
      }),
    ),
  );

  it.effect(
    "keep a brief unread that the person stopped, and that of one started under it since",
    () =>
      withTalkers((store, talk) =>
        Effect.gen(function* () {
          yield* talk.chat("root");
          const begin = (chatId: string, parentChatId = "root") =>
            store.createChildChat(scopeA, {
              chatId,
              parentChatId,
              title: chatId,
              brief: { body: "Work" },
            });
          yield* begin("before");
          yield* runs(talk, "root", runsInTree);
          yield* store.decideTalk(scopeA, { kind: "tree", chatIds: ["root"], decision: "stop" });
          yield* talk.personIn("before");
          yield* begin("since");
          yield* begin("beside", "before");
          const areHeld = Effect.forEach(["before", "since", "beside"], (chatId) =>
            store.isHeldByStop(scopeA, chatId),
          );
          assert.deepStrictEqual(yield* areHeld, [false, true, false]);
          const threads = yield* store.describeThreads(scopeA, ["since"]);
          assert.strictEqual(threads.get("since")?.status, "waiting_for_person");
          yield* talk.personIn("root");
          assert.deepStrictEqual(yield* areHeld, [false, false, false]);
        }),
      ),
  );

  it.effect("are not started by a thread deleted since, once the person said Stop", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        yield* talk.chat("root");
        for (const chatId of ["stopped", "sender"]) yield* talk.chat(chatId, "root");
        yield* talk.send("sender", "stopped");
        yield* store.deleteChat(scopeA, "sender");
        yield* runs(talk, "root", runsInTree);
        yield* store.decideTalk(scopeA, { kind: "tree", chatIds: ["root"], decision: "stop" });
        // Nobody is left to hear that it was not delivered, so it stays for them to go on with.
        assert.lengthOf(yield* store.listPendingThreadMessages(scopeA, "stopped"), 1);
        assert.isTrue(yield* store.isHeldByStop(scopeA, "stopped"));
        yield* talk.personIn("root");
        assert.isFalse(yield* store.isHeldByStop(scopeA, "stopped"));
      }),
    ),
  );

  it.effect("ask in their open threads once the main one is settled", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        yield* talk.chat("root");
        for (const chatId of ["one", "two", "done"]) yield* talk.chat(chatId, "root");
        yield* runs(talk, "one", runsInTree);
        yield* talk.send("one", "two");
        assert.deepStrictEqual(yield* talk.talks, [["tree", "one", "root"]]);
        for (const chatId of ["root", "done"]) {
          yield* store.updateChat(scopeA, { chatId, status: "archived" });
        }
        assert.deepStrictEqual(yield* talk.talks, [["tree", "one", "two"]]);
        const released = yield* store.decideTalk(scopeA, {
          kind: "tree",
          chatIds: ["one", "two"],
          decision: "keep_going",
        });
        assert.lengthOf(released ?? [], 1);
        assert.deepStrictEqual(yield* talk.talks, []);
      }),
    ),
  );

  it.effect("ask nobody about a message to a thread that was settled", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        for (const chatId of ["root", "other"]) yield* talk.chat(chatId);
        yield* talk.chat("child", "root");
        yield* runs(talk, "child", runsInTree);
        const { run } = yield* store.startRun(scopeA, {
          chatId: "other",
          clientRequestId: "writes",
          prompt: "Go on",
          target: makeBaseTarget(),
        });
        yield* store.transitionRun(scopeA, { runId: run.runId, to: "running" });
        assert.strictEqual(stateOf(yield* talk.sendFrom(run.runId, "child")), "paused");
        yield* store.finishRun(scopeA, { runId: run.runId, status: "completed" });
        const status = store
          .describeThreads(scopeA, ["other"])
          .pipe(Effect.map((threads) => threads.get("other")?.status));
        assert.strictEqual(yield* status, "waiting_for_person");
        yield* store.updateChat(scopeA, { chatId: "child", status: "archived" });
        const [ended] = yield* store.releasePausedMessages(scopeA);
        assert.deepInclude(ended, { state: "cancelled", stateReason: "thread_settled" });
        // What the main thread is told of it still waits for their word, there alone.
        assert.deepStrictEqual(yield* talk.talks, [["tree", "root"]]);
        assert.strictEqual(yield* status, "done");
      }),
    ),
  );

  it.effect(
    "go on in one tree by the person's word there, and leave its main one's own talks",
    () =>
      withTalkers((store, talk) =>
        Effect.gen(function* () {
          const start = startsSeparate(store, talk);
          yield* talk.chat("root");
          for (const chatId of ["one", "two"]) yield* talk.chat(chatId, "root");
          for (let count = 0; count < 5; count += 1) yield* start("one");
          // As many others as it takes for no two to be asked about by themselves.
          for (let count = 5; count < runsInGroup; count += 1) {
            const from = `outside-${Math.floor((count - 5) / (rounds - 1))}`;
            if ((count - 5) % (rounds - 1) === 0) yield* talk.chat(from);
            assert.strictEqual(stateOf(yield* talk.send(from, "root")), "pending", `${count}`);
            yield* talk.inWake("root");
          }
          assert.strictEqual(stateOf(yield* talk.send("root", "outside-0")), "paused");
          const asked = yield* talk.talks;
          assert.deepStrictEqual(
            asked.map(([kind]) => kind),
            ["group"],
          );
          yield* talk.personIn("two");
          assert.deepStrictEqual(yield* store.releasePausedMessages(scopeA), []);
          assert.strictEqual(stateOf(yield* talk.send("root", "outside-1")), "paused");
          assert.strictEqual(yield* start("two"), "group_full");
          yield* talk.personIn("root");
          assert.lengthOf(yield* store.releasePausedMessages(scopeA), 2);
          assert.strictEqual(yield* start("two"), "started");
        }),
      ),
  );

  it.effect("give the start of a thread back once, whatever was moved or said since", () => {
    const root = makeTempRoot();
    const countedFor = (chatId: string): unknown => {
      const raw = new DatabaseSync(studioDbPath(root, scopeA), { readOnly: true });
      try {
        return raw.prepare("SELECT outside_runs FROM thread_wakes WHERE chat_id = ?").get(chatId)
          ?.outside_runs;
      } finally {
        raw.close();
      }
    };
    return withTalkers(
      (store, talk) =>
        Effect.gen(function* () {
          const start = startsSeparate(store, talk);
          for (const chatId of ["a", "c", "x"]) yield* talk.chat(chatId);
          for (const [chatId, inside] of [
            ["starter", "a"],
            ["in-a", "a"],
            ["in-c", "c"],
          ] as const) {
            yield* talk.chat(chatId, inside);
          }
          // It counts for the tree of the one that started it, and once that moved, for its new one.
          yield* start("starter");
          yield* talk.send("x", "separate-1");
          yield* talk.inWake("separate-1");
          assert.strictEqual(countedFor("separate-1"), 2);
          yield* store.reparentChat(scopeA, "starter", "c");
          yield* talk.personIn("in-c");
          assert.strictEqual(countedFor("separate-1"), 1);
          yield* talk.personIn("in-a");
          assert.strictEqual(countedFor("separate-1"), 1);

          // A trip under the one that started it, or a word between the two, changes nothing.
          yield* start("a");
          yield* start("a");
          yield* store.reparentChat(scopeA, "separate-2", "a");
          yield* store.reparentChat(scopeA, "separate-2", null);
          yield* talk.send("a", "separate-3");
          yield* talk.inWake("separate-3");
          assert.deepStrictEqual(["separate-2", "separate-3"].map(countedFor), [1, 2]);
          for (let word = 0; word < 2; word += 1) {
            yield* talk.personIn("in-a");
            assert.deepStrictEqual(["separate-2", "separate-3"].map(countedFor), [0, 1]);
          }
        }),
      root,
    );
  });

  it.effect("have nothing to do with what one of them started, once the person wrote there", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        const start = startsSeparate(store, talk);
        yield* talk.chat("root");
        for (const chatId of ["starter", "beside"]) yield* talk.chat(chatId, "root");
        yield* start("starter");
        yield* talk.personIn("starter");
        // What was started goes on with others until those may no more.
        for (let count = 0; count < runsInGroup; count += 1) {
          const from = `outside-${Math.floor(count / (rounds - 1))}`;
          if (count % (rounds - 1) === 0) yield* talk.chat(from);
          assert.strictEqual(stateOf(yield* talk.send(from, "separate-1")), "pending", `${count}`);
          yield* talk.inWake("separate-1");
        }
        assert.strictEqual(yield* start("separate-1"), "group_full");
        for (const chatId of ["root", "beside", "starter"]) {
          assert.strictEqual(yield* start(chatId), "started", chatId);
        }
      }),
    ),
  );

  it.effect("count only runs that began, and one about to begin while it is", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        yield* talk.chat("root");
        yield* talk.chat("child", "root");
        yield* runs(talk, "child", runsInTree - 1);
        const start = (name: string) =>
          store
            .startRun(scopeA, {
              chatId: "child",
              clientRequestId: name,
              prompt: "",
              target: makeBaseTarget(),
              origin: "delegation",
            })
            .pipe(Effect.map(({ run }) => run.runId));
        const queued = yield* start("queued");
        assert.isTrue(yield* isFull(store, "root"));
        // Stopped before it began, as a thread that only waited is.
        yield* store.finishRun(scopeA, {
          runId: queued,
          status: "cancelled",
          errorCode: "user_stop",
        });
        assert.isFalse(yield* isFull(store, "root"));
        // Marked as begun, and then its agent never had it.
        const refused = yield* start("refused");
        yield* store.transitionRun(scopeA, { runId: refused, to: "starting" });
        assert.isTrue(yield* isFull(store, "root"));
        yield* store.finishRun(scopeA, {
          runId: refused,
          status: "failed",
          errorCode: "refused",
          neverReachedAgent: true,
        });
        assert.isFalse(yield* isFull(store, "root"));
        yield* runs(talk, "child", 1);
        assert.isTrue(yield* isFull(store, "root"));
      }),
    ),
  );

  it.effect.each(["b", "other", null])(
    "take back a run that began and never reached its agent, moved meanwhile under %s",
    (parentChatId) =>
      withTalkers((store, talk) =>
        Effect.gen(function* () {
          for (const chatId of ["root", "other"]) yield* talk.chat(chatId);
          for (const chatId of ["a", "b"]) yield* talk.chat(chatId, "root");
          yield* talk.chat("child", "a");
          yield* runs(talk, "a", runsInTree - 1);
          const { run } = yield* store.startRun(scopeA, {
            chatId: "child",
            clientRequestId: "refused",
            prompt: "",
            target: makeBaseTarget(),
            origin: "delegation",
          });
          yield* store.transitionRun(scopeA, { runId: run.runId, to: "starting" });
          assert.isTrue(yield* isFull(store, "child"));
          yield* store.reparentChat(scopeA, "child", parentChatId);
          assert.isTrue(yield* isFull(store, "child"));
          yield* store.finishRun(scopeA, {
            runId: run.runId,
            status: "failed",
            errorCode: "refused",
            neverReachedAgent: true,
          });
          assert.isFalse(yield* isFull(store, "child"));
        }),
      ),
  );

  it.effect("take back no run that only waited, whoever ends it", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        yield* talk.chat("root");
        yield* runs(talk, "root", runsInTree - 1);
        const { run } = yield* store.startRun(scopeA, {
          chatId: "root",
          clientRequestId: "queued",
          prompt: "",
          target: makeBaseTarget(),
          origin: "delegation",
        });
        yield* store.finishRun(scopeA, {
          runId: run.runId,
          status: "cancelled",
          errorCode: "user_stop",
          neverReachedAgent: true,
        });
        assert.isFalse(yield* isFull(store, "root"));
        yield* runs(talk, "root", 1);
        assert.isTrue(yield* isFull(store, "root"));
      }),
    ),
  );

  it.effect("stay linked when the thread between them is deleted", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        const outer = ["a", "b", "c", "d", "e"];
        yield* talk.chat("hub");
        for (const chatId of outer) yield* talk.chat(chatId);
        let count = 0;
        const exchange = (from: string, to: string) =>
          Effect.gen(function* () {
            const sent = yield* talk.send(from, to);
            if (stateOf(sent) !== "pending") return stateOf(sent);
            // The one it is for wakes, and has read it.
            const { run } = yield* store.startRun(scopeA, {
              chatId: to,
              clientRequestId: `wake-${(count += 1)}`,
              prompt: "",
              target: makeBaseTarget(),
              origin: "delegation",
            });
            yield* store.claimThreadMessages(scopeA, run.runId);
            yield* store.transitionRun(scopeA, { runId: run.runId, to: "starting" });
            yield* store.finishRun(scopeA, {
              runId: run.runId,
              status: "cancelled",
              errorCode: "x",
            });
            yield* store.cancelPendingThreadMessages(scopeA, { toChatIds: [to] });
            return "pending";
          });
        for (let lap = 0; lap < runsInGroup; lap += 1) {
          const other = outer[lap % outer.length]!;
          yield* exchange(lap % 2 === 0 ? "hub" : other, lap % 2 === 0 ? other : "hub");
        }
        assert.strictEqual(yield* exchange("a", "hub"), "paused");
        assert.deepStrictEqual(yield* talk.talks, [["group", "a", "b", "c", "d", "e", "hub"]]);
        yield* store.deleteChat(scopeA, "hub");
        assert.strictEqual(yield* exchange("a", "e"), "paused");
        assert.deepStrictEqual(yield* talk.talks, [["group", ...outer]]);
        yield* store.decideTalk(scopeA, { kind: "group", chatIds: outer, decision: "stop" });
        assert.strictEqual(yield* exchange("c", "d"), "talk_stopped");
        yield* store.deleteChat(scopeA, "b");
        assert.strictEqual(yield* exchange("c", "d"), "talk_stopped");
        // It opens where the person writes, and nowhere else.
        yield* talk.personIn("e");
        assert.strictEqual(yield* exchange("c", "d"), "talk_stopped");
        assert.strictEqual(yield* exchange("e", "d"), "talk_stopped");
        assert.strictEqual(yield* exchange("c", "e"), "pending");
      }),
    ),
  );

  it.effect("ask in a stopped one too, about what it sent to one that is not", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        for (const chatId of ["a", "b", "c"]) yield* talk.chat(chatId);
        const fill = (...pairs: ReadonlyArray<readonly [string, string]>) =>
          Effect.forEach(pairs, ([from, to]) =>
            Effect.forEach(Array.from({ length: rounds }), () =>
              Effect.gen(function* () {
                assert.strictEqual(stateOf(yield* talk.send(from, to)), "pending");
                yield* talk.inWake(to);
              }),
            ),
          );
        const asked = { kind: "group", chatIds: ["a", "b", "c"] } as const;
        yield* fill(["a", "b"], ["b", "c"], ["c", "a"], ["b", "a"]);
        yield* talk.send("a", "c");
        yield* store.decideTalk(scopeA, { ...asked, decision: "stop" });
        // No report starts one of them either, until the person goes on there.
        const areStopped = Effect.forEach(["a", "b", "c"], (chatId) =>
          store.isHeldByStop(scopeA, chatId),
        );
        assert.deepStrictEqual(yield* areStopped, [true, true, true]);
        for (const chatId of ["a", "c"]) yield* talk.personIn(chatId);
        assert.deepStrictEqual(yield* areStopped, [false, true, false]);
        yield* fill(["a", "c"], ["c", "a"], ["b", "a"], ["b", "c"]);
        assert.strictEqual(stateOf(yield* talk.send("a", "c")), "paused");
        assert.deepStrictEqual(yield* talk.talks, [["group", "a", "c"]]);
        assert.strictEqual(stateOf(yield* talk.send("b", "a")), "paused");
        assert.deepStrictEqual(yield* talk.talks, [["group", "a", "b", "c"]]);
        const released = yield* store.decideTalk(scopeA, { ...asked, decision: "keep_going" });
        assert.lengthOf(released ?? [], 2);
        assert.strictEqual(stateOf(yield* talk.send("a", "b")), "talk_stopped");
      }),
    ),
  );

  it.effect("leave one alone that was stopped before, and is at work again, when others stop", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        yield* talk.chat("top");
        yield* talk.chat("before", "top");
        yield* talk.chat("inside", "before");
        for (const chatId of ["b", "c"]) yield* talk.chat(chatId);
        const fill = Effect.gen(function* () {
          for (let count = 0; count < runsInGroup; count += 1) {
            const [from, to] = count % 2 === 0 ? ["b", "c"] : ["c", "b"];
            yield* store.addThreadMessage(scopeA, {
              fromChatId: from,
              toChatId: to,
              kind: "message",
              body: "More",
            });
            yield* talk.inWake(to);
          }
        });
        yield* talk.send("b", "before");
        yield* talk.inWake("before");
        yield* fill;
        yield* talk.send("b", "c");
        const [first] = yield* store.listPausedTalks(scopeA);
        const shown = (first?.threads ?? []).map(({ chatId }) => chatId);
        assert.sameMembers(shown, ["b", "before", "c"]);
        yield* store.decideTalk(scopeA, { kind: "group", chatIds: shown, decision: "stop" });

        // They go on above it, and in the others.
        yield* talk.personIn("top");
        assert.strictEqual(stateOf(yield* talk.send("c", "before")), "talk_stopped");
        for (const chatId of ["b", "c"]) yield* talk.personIn(chatId);
        yield* talk.send("before", "b");
        yield* talk.inWake("b");
        yield* fill;
        yield* talk.send("b", "c");
        assert.deepStrictEqual(yield* talk.talks, [["group", "b", "c"]]);
        yield* store.decideTalk(scopeA, { kind: "group", chatIds: ["b", "c"], decision: "stop" });
        const areHeld = yield* Effect.forEach(["before", "b", "c"], (chatId) =>
          store.isHeldByStop(scopeA, chatId),
        );
        assert.deepStrictEqual(areHeld, [false, true, true]);
      }),
    ),
  );

  it.effect("keep two of them stopped when the person lets the group go on", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        for (const chatId of ["a", "b", "hub"]) yield* talk.chat(chatId);
        yield* talk.untilPaused("a", "b");
        yield* store.decideTalk(scopeA, { kind: "pair", chatIds: ["a", "b"], decision: "stop" });
        for (const [from, to] of [
          ["a", "hub"],
          ["b", "hub"],
          ["hub", "a"],
          ["hub", "b"],
        ] as const) {
          for (let count = 0; count < rounds; count += 1) {
            assert.strictEqual(stateOf(yield* talk.send(from, to)), "pending");
            yield* talk.inWake(to);
          }
        }
        assert.strictEqual(stateOf(yield* talk.send("hub", "a")), "paused");
        assert.deepStrictEqual(yield* talk.talks, [["group", "a", "b", "hub"]]);
        yield* store.decideTalk(scopeA, {
          kind: "group",
          chatIds: ["a", "b", "hub"],
          decision: "keep_going",
        });
        assert.strictEqual(stateOf(yield* talk.send("hub", "a")), "pending");
        assert.strictEqual(stateOf(yield* talk.send("a", "b")), "talk_stopped");
        assert.strictEqual(stateOf(yield* talk.send("b", "a")), "talk_stopped");
      }),
    ),
  );

  it.effect(
    "stay stopped until the person writes there, or above it in a tree, whatever else goes on",
    () =>
      withTalkers((store, talk) =>
        Effect.gen(function* () {
          let seed = 7_082_027;
          const pick = <A>(items: ReadonlyArray<A>): A => {
            seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
            return items[Math.floor((seed / 2_147_483_648) * items.length)]!;
          };
          const seen = {
            pair: 0,
            tree: 0,
            group: 0,
            goneOnBeside: 0,
            checked: 0,
            startedStopped: 0,
            liftedFromAbove: 0,
            movedTogether: 0,
          };
          for (let round = 0; round < 8; round += 1) {
            const live: Array<string> = [];
            const parentOf = new Map<string, string>();
            const start = (parent: string | undefined) =>
              Effect.gen(function* () {
                const name = `r${round}-${live.length}`;
                yield* talk.chat(name, parent);
                if (parent !== undefined) parentOf.set(name, parent);
                live.push(name);
                return name;
              });
            for (let index = 0; index < 7; index += 1) {
              // Two trees, some of it deep, and one thread alone.
              const inTrees = live.filter((_, place) => place !== 2);
              yield* start(index < 3 ? undefined : pick(inTrees));
            }
            const isUnder = (chatId: string | undefined, above: string): boolean =>
              chatId !== undefined && (chatId === above || isUnder(parentOf.get(chatId), above));
            /** What the person said Stop to and has not spoken to since. */
            const stopped = {
              pair: new Set<string>(),
              tree: new Set<string>(),
              group: new Set<string>(),
            };
            /** Of the group's, those they said it to, and not to one they were moved from or to. */
            const toldThemselves = new Set<string>();
            const treeOf = (chatId: string) =>
              store
                .listChatTree(scopeA, chatId)
                .pipe(Effect.map((tree) => tree.map((chat) => chat.chatId)));
            for (let step = 0; step < 40; step += 1) {
              const [one, other] = [pick(live), pick(live)];
              const what = pick([
                "talk",
                "talk",
                "talk",
                "wake",
                "wake",
                "run",
                "speak",
                "start",
                "start",
                "move",
              ]);
              if (what === "talk" && one !== other) {
                yield* talk.untilPaused(one, other);
              } else if (what === "wake") {
                // Many runs that threads of other trees started.
                for (const to of live) {
                  const inside = yield* treeOf(to);
                  const from = live.find((chatId) => !inside.includes(chatId));
                  if (from === undefined) continue;
                  const sent = yield* talk.send(from, to);
                  if (stateOf(sent) !== "pending") continue;
                  for (let count = 0; count < 8; count += 1) {
                    yield* store.addThreadMessage(scopeA, {
                      fromChatId: from,
                      toChatId: to,
                      kind: "message",
                      body: "More",
                    });
                    yield* talk.inWake(to);
                  }
                }
              } else if (what === "run") {
                yield* runs(talk, one, 100);
              } else if (what === "speak") {
                // Often above one that is stopped, or most of these would change nothing.
                const isAbove = stopped.tree.size > 0 && pick([true, false]);
                const spokenIn = (isAbove && parentOf.get(pick([...stopped.tree]))) || one;
                yield* talk.personIn(spokenIn);
                for (const chatId of stopped.tree) {
                  if (!isUnder(chatId, spokenIn)) continue;
                  stopped.tree.delete(chatId);
                  if (chatId !== spokenIn) seen.liftedFromAbove += 1;
                }
                stopped.group.delete(spokenIn);
                toldThemselves.delete(spokenIn);
                for (const pair of stopped.pair) {
                  if (pair.split(" ").includes(spokenIn)) stopped.pair.delete(pair);
                }
              } else if (what === "start" && live.length < 14) {
                // Under a stopped one whenever there is any, which is rare enough.
                const parent = stopped.tree.size > 0 ? pick([...stopped.tree]) : one;
                const started = yield* start(parent);
                if (stopped.tree.has(parent)) {
                  stopped.tree.add(started);
                  seen.startedStopped += 1;
                }
              } else if (what === "move") {
                // Often two that were stopped apart, which the one tree must not let go on.
                const apart = [...toldThemselves];
                const moving = apart.length > 0 ? pick(apart) : one;
                const under = pick([undefined, other, ...apart]);
                if (moving === under || isUnder(under, moving)) continue;
                if (parentOf.get(moving) === under) continue;
                const before = yield* treeOf(moving);
                const there = under === undefined ? [] : yield* treeOf(under);
                yield* store.reparentChat(scopeA, moving, under ?? null);
                if (under === undefined) parentOf.delete(moving);
                else parentOf.set(moving, under);
                const came = before.filter((chatId) => isUnder(chatId, moving));
                if (under !== undefined && stopped.tree.has(under)) {
                  for (const chatId of came) stopped.tree.add(chatId);
                }
                if (there.includes(moving)) continue;
                for (const mine of came.filter((chatId) => toldThemselves.has(chatId))) {
                  for (const theirs of there.filter((chatId) => toldThemselves.has(chatId))) {
                    stopped.pair.add(pairOf(mine, theirs));
                    seen.movedTogether += 1;
                  }
                }
                // The main thread there goes on in the group of the one it had before.
                if (stopped.group.has(before[0]!)) stopped.group.add(there[0] ?? moving);
              }
              const asking = yield* store.listPausedTalks(scopeA);
              if (asking.length > 0 && pick([true, false])) {
                // A group is the rarest to come about.
                const { kind, threads } =
                  asking.find((talks) => talks.kind === "group") ?? pick(asking);
                const ids = threads.map(({ chatId }) => chatId);
                const decision = pick(["stop", "keep_going"] as const);
                const members = kind === "tree" ? yield* treeOf(ids[0]!) : ids;
                yield* store.decideTalk(scopeA, { kind, chatIds: ids, decision });
                if (decision === "stop") {
                  seen[kind] += 1;
                  if (kind === "pair") stopped.pair.add(pairOf(...ids));
                  else for (const chatId of members) stopped[kind].add(chatId);
                  if (kind === "group") for (const chatId of ids) toldThemselves.add(chatId);
                } else if (stopped.pair.size + stopped.tree.size + stopped.group.size > 0) {
                  seen.goneOnBeside += 1;
                }
              }
              yield* store.releasePausedMessages(scopeA);
              const [from, to] = [pick(live), pick(live)];
              if (from === to) continue;
              const isInside = (yield* treeOf(from)).includes(to);
              const isStopped =
                stopped.pair.has(pairOf(from, to)) ||
                stopped.tree.has(to) ||
                (!isInside && stopped.group.has(to));
              const state = stateOf(yield* talk.send(from, to));
              assert.strictEqual(state === "talk_stopped", isStopped, `${from} to ${to}: ${what}`);
              if (isStopped) seen.checked += 1;
            }
            for (const chatId of live) {
              yield* talk.personIn(chatId);
              yield* store.updateChat(scopeA, { chatId, status: "archived" });
            }
          }
          for (const [what, times] of Object.entries(seen)) assert.isAbove(times, 3, what);
        }),
      ),
    30_000,
  );

  it.effect(
    "are never let go by anything but the person, in whatever order things happen",
    () =>
      withTalkers((store, talk) =>
        Effect.gen(function* () {
          let seed = 20_261_225;
          const pick = <A>(items: ReadonlyArray<A>): A => {
            seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
            return items[Math.floor((seed / 2_147_483_648) * items.length)]!;
          };
          let named = 0;
          let kept = 0;
          let shown = 0;
          for (let round = 0; round < 12; round += 1) {
            const live: Array<string> = [];
            for (let index = 0; index < 7; index += 1) {
              const name = `t${(named += 1)}`;
              yield* talk.chat(name, index < 2 ? undefined : pick([undefined, ...live]));
              live.push(name);
            }
            for (let step = 0; step < 60; step += 1) {
              const [one, other] = [pick(live), pick(live)];
              const before = new Map<string, string>();
              for (const chatId of live) {
                for (const { id } of pausedIn(yield* store.listThreadMessages(scopeA, chatId))) {
                  before.set(id, chatId);
                }
              }
              const what = pick(["talk", "talk", "talk", "run", "delete", "move", "move", "stop"]);
              if (one === other || (what === "delete" && live.length < 4)) continue;
              if (what === "talk") {
                // A burst, so that pairs, groups and trees all come to their ends.
                yield* talk.untilPaused(one, other);
              } else if (what === "run") {
                yield* runs(talk, one, 60);
              } else if (what === "stop") {
                const [asked] = yield* store.listPausedTalks(scopeA);
                if (asked === undefined || pick([true, false])) continue;
                const chatIds = asked.threads.map(({ chatId }) => chatId);
                yield* store.decideTalk(scopeA, { kind: asked.kind, chatIds, decision: "stop" });
              } else if (what === "delete") {
                yield* store.deleteChat(scopeA, one);
                live.splice(live.indexOf(one), 1);
              } else {
                // One of its own can't be above it.
                yield* store
                  .reparentChat(scopeA, one, pick([null, other]))
                  .pipe(Effect.catch(() => Effect.void));
              }
              for (const message of yield* store.releasePausedMessages(scopeA)) {
                if (message.state === "cancelled") continue;
                assert.isNull(message.fromChatId, `Let go after "${what}"`);
              }
              for (const id of before.keys()) {
                const now = yield* store.getThreadMessage(scopeA, id);
                if (now === undefined || now.fromChatId === null) continue;
                // Making more of them talk stops what the other was to read.
                if (what === "talk" && now.state === "cancelled" && !now.stateReason) continue;
                // Paused still, or lost with the thread it was for, and said so.
                assert.include(["paused", "thread_deleted", "talk_stopped"], now.stateReason, what);
                kept += 1;
              }
              // Nothing is held without a question the person can see.
              const asking = yield* store.listPausedTalks(scopeA);
              for (const chatId of live) {
                const mail = yield* store.listThreadMessages(scopeA, chatId);
                for (const { fromChatId } of pausedIn(mail.filter((m) => m.toChatId === chatId))) {
                  const { rootChatId } = (yield* store.getChat(scopeA, chatId))!;
                  const isAsked = asking.some(({ kind, threads }) => {
                    const ids = threads.map((thread) => thread.chatId);
                    return kind === "tree"
                      ? ids.includes(rootChatId ?? chatId)
                      : ids.includes(chatId) &&
                          (kind === "group" || ids.includes(fromChatId ?? ""));
                  });
                  assert.isTrue(isAsked, `${chatId} holds a message nobody asks about: ${what}`);
                  shown += 1;
                }
              }
            }
            for (const chatId of live) {
              yield* talk.personIn(chatId);
              yield* store.updateChat(scopeA, { chatId, status: "archived" });
            }
            yield* store.releasePausedMessages(scopeA);
          }
          assert.isAbove(kept, 300);
          assert.isAbove(shown, 300);
        }),
      ),
    30_000,
  );
});

const deciding =
  (store: StudioStoreService) =>
  (
    decision: "stop" | "keep_going",
    kind: "pair" | "tree" | "group",
    ...chatIds: ReadonlyArray<string>
  ) =>
    store.decideTalk(scopeA, { kind, chatIds, decision });

describe("the person's word on threads that wait", () => {
  type Talkers = ReturnType<typeof talkers>;
  /** Each writes to the other of its pair as often as it may, and wakes it every time. */
  const fill = (talk: Talkers, ...pairs: ReadonlyArray<readonly [string, string]>) =>
    Effect.forEach(
      pairs,
      ([from, to]) =>
        Effect.forEach(Array.from({ length: rounds }), () =>
          Effect.gen(function* () {
            assert.strictEqual(stateOf(yield* talk.send(from, to)), "pending");
            yield* talk.inWake(to);
          }),
        ),
      { discard: true },
    );
  it.effect("lets two go on, and changes nothing for others in their tree", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        const decide = deciding(store);
        yield* talk.chat("root");
        for (const chatId of ["a", "b", "c", "d", "e", "f"]) yield* talk.chat(chatId, "root");
        yield* talk.untilPaused("a", "b");
        assert.lengthOf((yield* decide("stop", "pair", "a", "b")) ?? [], 1);
        yield* talk.untilPaused("c", "d");
        yield* talk.untilPaused("e", "f");
        assert.lengthOf((yield* decide("keep_going", "pair", "c", "d")) ?? [], 1);
        assert.deepStrictEqual(yield* talk.talks, [["pair", "e", "f"]]);
        const isStopped = Effect.gen(function* () {
          assert.strictEqual(stateOf(yield* talk.send("a", "b")), "talk_stopped");
          assert.strictEqual(stateOf(yield* talk.send("b", "a")), "talk_stopped");
        });
        yield* isStopped;

        // What the tree had counted was no hindrance to the two, so it still counts.
        yield* runs(talk, "root", runsInTree - 3 * roundsInTree);
        assert.deepStrictEqual(yield* talk.talks, [["tree", "e", "root"]]);
        assert.lengthOf((yield* decide("keep_going", "tree", "root", "e")) ?? [], 1);
        assert.deepStrictEqual(yield* talk.talks, []);
        yield* isStopped;
        yield* talk.personIn("root");
        yield* isStopped;
        yield* talk.personIn("b");
        assert.strictEqual(stateOf(yield* talk.send("a", "b")), "pending");
      }),
    ),
  );

  /** How many more runs other threads may start in the tree of `chatId`; starts them all. */
  const runsLeft = (store: StudioStoreService, talk: Talkers, chatId: string) =>
    Effect.gen(function* () {
      for (let count = 0; ; count += 1) {
        if (yield* isFull(store, chatId)) return count;
        yield* runs(talk, chatId, 1);
      }
    });

  it.effect("gives two all their rounds again, and their tree no more runs than those", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        yield* talk.chat("root");
        // The count is spread over them, and no one of them has as much as is missing.
        for (const chatId of ["a", "b", "c", "d"]) yield* talk.chat(chatId, "root");
        yield* runs(talk, "c", 80);
        yield* runs(talk, "d", 10);
        yield* runs(talk, "root", runsInTree - 90 - roundsInTree - 10);
        assert.strictEqual(yield* talk.untilPaused("a", "b"), roundsInTree);
        yield* deciding(store)("keep_going", "pair", "a", "b");
        assert.strictEqual(yield* runsLeft(store, talk, "c"), 2 * roundsInTree);
      }),
    ),
  );

  it.effect("lets the two use the rounds it gave them, though their tree had few runs left", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        yield* talk.chat("root");
        for (const chatId of ["a", "b"]) yield* talk.chat(chatId, "root");
        yield* runs(talk, "root", runsInTree - roundsInTree - 10);
        yield* talk.untilPaused("a", "b");
        yield* deciding(store)("keep_going", "pair", "a", "b");
        // The one let go on is the first of them.
        assert.strictEqual(yield* talk.untilPaused("a", "b"), roundsInTree - 1);
        assert.deepStrictEqual(yield* talk.talks, [["pair", "a", "b"]]);
      }),
    ),
  );

  it.effect("gives the trees of two separate threads their rounds, and no more", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        for (const chatId of ["a", "b"]) {
          yield* talk.chat(chatId);
          yield* talk.chat(`inside ${chatId}`, chatId);
        }
        yield* runs(talk, "inside a", runsInTree - rounds - 6);
        yield* runs(talk, "inside b", runsInTree - 5);
        yield* talk.untilPaused("a", "b");
        assert.lengthOf((yield* deciding(store)("keep_going", "pair", "a", "b")) ?? [], 1);
        assert.strictEqual(yield* runsLeft(store, talk, "inside a"), rounds);
        assert.strictEqual(yield* runsLeft(store, talk, "inside b"), rounds);
      }),
    ),
  );

  it.effect("takes nothing off a tree that has room for the two", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        for (const chatId of ["a", "b"]) yield* talk.chat(chatId);
        yield* runs(talk, "b", runsInTree - rounds - 3);
        yield* talk.untilPaused("a", "b");
        yield* deciding(store)("keep_going", "pair", "a", "b");
        assert.strictEqual(yield* runsLeft(store, talk, "b"), rounds + 3);
      }),
    ),
  );

  it.effect("gives separate threads beside the two no more than their rounds", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        const decide = deciding(store);
        for (const chatId of ["a", "b", "c", "d"]) yield* talk.chat(chatId);
        yield* fill(talk, ["c", "a"], ["d", "c"], ["a", "b"]);
        yield* talk.send("a", "b");
        assert.deepStrictEqual(yield* talk.talks, [["pair", "a", "b"]]);
        assert.lengthOf((yield* decide("keep_going", "pair", "a", "b")) ?? [], 1);
        // Two more of the others' rounds are all there is room for.
        yield* fill(talk, ["c", "d"], ["a", "c"]);
        assert.strictEqual(stateOf(yield* talk.send("d", "a")), "paused");
        assert.deepStrictEqual(yield* talk.talks, [["group", "a", "b", "c", "d"]]);
      }),
    ),
  );

  it.effect("leaves a full tree to its own question", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        for (const chatId of ["a", "b"]) yield* talk.chat(chatId);
        yield* talk.untilPaused("a", "b");
        assert.strictEqual(stateOf(yield* talk.send("b", "a")), "paused");
        yield* runs(talk, "a", runsInTree);
        assert.deepStrictEqual(yield* talk.talks, [
          ["pair", "a", "b"],
          ["tree", "a", "b"],
        ]);
        const released = yield* deciding(store)("keep_going", "pair", "a", "b");
        assert.deepStrictEqual(
          (released ?? []).map(({ toChatId }) => toChatId),
          ["b"],
        );
        assert.deepStrictEqual(yield* talk.talks, [["tree", "a", "b"]]);
      }),
    ),
  );

  it.effect("lifts no Stop of separate threads by letting one they wrote to go on", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        const decide = deciding(store);
        for (const chatId of ["a", "b", "c", "d", "e"]) yield* talk.chat(chatId);
        yield* fill(talk, ["a", "b"], ["b", "c"], ["c", "a"], ["b", "a"]);
        yield* talk.send("a", "c");
        yield* decide("stop", "group", "a", "b", "c");
        const areStopped = Effect.gen(function* () {
          for (const [from, to] of [
            ["a", "b"],
            ["b", "c"],
            ["d", "a"],
          ] as const) {
            assert.strictEqual(stateOf(yield* talk.send(from, to)), "talk_stopped");
          }
        });
        yield* areStopped;

        assert.strictEqual(stateOf(yield* talk.send("a", "d")), "paused");
        assert.deepStrictEqual(yield* talk.talks, [["group", "a", "d"]]);
        assert.lengthOf((yield* decide("keep_going", "group", "d", "a")) ?? [], 1);
        yield* areStopped;

        yield* talk.personIn("e");
        yield* fill(talk, ["d", "e"], ["e", "d"]);
        yield* talk.send("d", "e");
        assert.deepStrictEqual(yield* talk.talks, [["pair", "d", "e"]]);
        yield* decide("keep_going", "pair", "d", "e");
        assert.deepStrictEqual(yield* talk.talks, []);
        yield* areStopped;
      }),
    ),
  );

  it.effect.each([
    ["b", "a"],
    ["a", "b"],
  ] as const)("holds between separate threads also once %s is moved under %s", ([moved, under]) =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        for (const chatId of ["a", "b", "c", "free"]) yield* talk.chat(chatId);
        yield* fill(talk, ["a", "b"], ["b", "c"], ["c", "a"], ["b", "a"]);
        yield* talk.send("a", "c");
        yield* deciding(store)("stop", "group", "a", "b", "c");
        const areStopped = (...pairs: ReadonlyArray<readonly [string, string]>) =>
          Effect.forEach(
            pairs.flatMap(([one, other]) => [[one, other] as const, [other, one] as const]),
            ([from, to]) =>
              talk.send(from, to).pipe(
                Effect.map((sent) => {
                  assert.strictEqual(stateOf(sent), "talk_stopped", `${from} to ${to}`);
                }),
              ),
            { discard: true },
          );
        const all = [
          ["a", "b"],
          ["b", "c"],
          ["c", "a"],
        ] as const;
        yield* store.reparentChat(scopeA, moved, under);
        yield* areStopped(...all);
        // Out again, back, and with the third one there as well.
        yield* store.reparentChat(scopeA, moved, null);
        yield* areStopped(...all);
        yield* store.reparentChat(scopeA, moved, under);
        yield* store.reparentChat(scopeA, "c", moved);
        yield* areStopped(...all);
        // Nor does the person's word elsewhere lift it, or the whole tree going somewhere else.
        yield* talk.personIn("free");
        yield* store.reparentChat(scopeA, under, "free");
        yield* areStopped(...all);

        yield* talk.personIn("a");
        assert.strictEqual(stateOf(yield* talk.send("a", "b")), "pending");
        assert.strictEqual(stateOf(yield* talk.send("b", "a")), "pending");
        yield* areStopped(["b", "c"]);
      }),
    ),
  );

  it.effect("holds in a joined tree for the threads it was for, wherever in it, and no other", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        for (const chatId of ["top", "a", "b", "c"]) yield* talk.chat(chatId);
        yield* talk.chat("beside", "top");
        yield* talk.chat("in b", "b");
        yield* talk.chat("deep", "in b");
        // `deep` is of the group by itself, and "in b" between the two is not.
        yield* fill(talk, ["a", "deep"], ["deep", "c"], ["c", "a"], ["b", "a"]);
        yield* talk.send("a", "c");
        yield* deciding(store)("stop", "group", "a", "b", "c", "deep");
        const check = (state: string, ...pairs: ReadonlyArray<readonly [string, string]>) =>
          Effect.forEach(
            pairs,
            ([from, to]) =>
              talk.send(from, to).pipe(
                Effect.map((sent) => {
                  assert.strictEqual(stateOf(sent), state, `${from} to ${to}`);
                }),
              ),
            { discard: true },
          );
        yield* store.reparentChat(scopeA, "a", "beside");
        yield* store.reparentChat(scopeA, "b", "top");
        yield* check("talk_stopped", ["a", "b"], ["b", "a"], ["a", "deep"], ["deep", "a"]);
        // Outside it is each one's own, whoever writes.
        yield* check("talk_stopped", ["c", "b"], ["b", "c"], ["c", "deep"], ["deep", "c"]);
        // Nobody said Stop between these: they were in one tree, or only one of them had it.
        yield* check("pending", ["b", "deep"], ["deep", "b"], ["in b", "a"], ["a", "in b"]);
        yield* check("pending", ["beside", "a"], ["a", "top"], ["top", "b"], ["b", "beside"]);

        // Nor does it come to be between two by a way out and back.
        for (const chatId of ["in b", "b"]) {
          const { parentChatId } = (yield* store.getChat(scopeA, chatId))!;
          yield* store.reparentChat(scopeA, chatId, null);
          yield* store.reparentChat(scopeA, chatId, parentChatId);
        }
        yield* check("pending", ["b", "in b"], ["in b", "b"], ["top", "b"], ["b", "top"]);
        yield* check("talk_stopped", ["a", "b"], ["b", "a"], ["a", "deep"], ["deep", "a"]);

        // The person's word in one of two is enough there, and for no two others.
        yield* talk.personIn("deep");
        yield* check("pending", ["a", "deep"], ["deep", "a"]);
        yield* check("talk_stopped", ["a", "b"], ["b", "a"], ["b", "c"]);
      }),
    ),
  );

  it.effect("lets a group go on, and not two of it that were stopped, or wait in one tree", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        const decide = deciding(store);
        for (const chatId of ["a", "b", "c", "d"]) yield* talk.chat(chatId);
        yield* talk.chat("inside a", "a");
        yield* talk.untilPaused("b", "d");
        yield* decide("stop", "pair", "b", "d");
        yield* talk.untilPaused("a", "inside a");
        yield* talk.send("inside a", "b");
        yield* fill(talk, ["a", "b"], ["b", "a"], ["b", "c"], ["c", "b"]);
        yield* talk.send("a", "b");
        assert.deepStrictEqual(yield* talk.talks, [
          ["pair", "a", "inside a"],
          ["group", "a", "b", "c", "d", "inside a"],
        ]);
        const released = yield* decide("keep_going", "group", "a", "b", "c", "d", "inside a");
        assert.deepStrictEqual(
          (released ?? []).map(({ toChatId }) => toChatId),
          ["b"],
        );
        assert.deepStrictEqual(yield* talk.talks, [["pair", "a", "inside a"]]);
        assert.strictEqual(stateOf(yield* talk.send("b", "d")), "talk_stopped");
      }),
    ),
  );

  it.effect.each(["stop", "keep_going"] as const)(
    "is on the threads they were shown: %s changes nothing once another joined",
    (decision) =>
      withTalkers((store, talk) =>
        Effect.gen(function* () {
          const decide = deciding(store);
          for (const chatId of ["a", "b", "c", "late"]) yield* talk.chat(chatId);
          yield* fill(talk, ["a", "b"], ["b", "c"], ["c", "a"], ["b", "a"]);
          yield* talk.send("a", "c");
          assert.deepStrictEqual(yield* talk.talks, [["group", "a", "b", "c"]]);
          yield* talk.send("late", "a");
          const now = [["group", "a", "b", "c", "late"]];
          assert.isUndefined(yield* decide(decision, "group", "a", "b", "c"));
          assert.isUndefined(yield* decide(decision, "group", "a"));
          assert.deepStrictEqual(yield* talk.talks, now);
          assert.strictEqual(stateOf(yield* talk.send("b", "late")), "paused");
          assert.lengthOf((yield* decide(decision, "group", "late", "c", "b", "a")) ?? [], 3);
          assert.deepStrictEqual(yield* talk.talks, []);
        }),
      ),
  );

  it.effect("is on the tree that asked, of two that wrote to each other", () =>
    withTalkers((store, talk) =>
      Effect.gen(function* () {
        for (const chatId of ["a", "b"]) {
          yield* talk.chat(chatId);
          yield* runs(talk, chatId, runsInTree);
        }
        yield* talk.send("a", "b");
        yield* talk.send("b", "a");
        const both = ["tree", "a", "b"];
        assert.deepStrictEqual(yield* talk.talks, [both, both]);
        const released = yield* deciding(store)("keep_going", "tree", "b", "a");
        assert.deepStrictEqual(
          (released ?? []).map(({ toChatId }) => toChatId),
          ["b"],
        );
        assert.deepStrictEqual(yield* talk.talks, [both]);
        assert.isTrue(yield* isFull(store, "a"));
      }),
    ),
  );

  it.effect.each(["stop", "keep_going"] as const)(
    "is on what they were asked: %s for two changes nothing once their whole tree asks",
    (decision) =>
      withTalkers((store, talk) =>
        Effect.gen(function* () {
          yield* talk.chat("root");
          for (const chatId of ["a", "b"]) yield* talk.chat(chatId, "root");
          yield* talk.untilPaused("a", "b");
          assert.deepStrictEqual(yield* talk.talks, [["pair", "a", "b"]]);
          yield* runs(talk, "root", runsInTree);
          assert.isUndefined(yield* deciding(store)(decision, "pair", "a", "b"));
          assert.deepStrictEqual(yield* talk.talks, [["tree", "a", "root"]]);
          assert.lengthOf((yield* deciding(store)(decision, "tree", "root", "a")) ?? [], 1);
        }),
      ),
  );
});
