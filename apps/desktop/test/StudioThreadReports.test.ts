import { assert, describe, it } from "@effect/vitest";
import type { StudioRunStatus, StudioTerminalRunStatus } from "@zeke/shared";
import { readStudioReport, studioReportAnswerMaxLength } from "@zeke/shared/studioThreadProgress";
import { studioTalkLimits } from "@zeke/shared/studioThreadTalks";
import { Effect } from "effect";
import {
  type FinishRunInput,
  StudioInvalidInputError,
  StudioInvalidTransitionError,
  type StudioStoreService,
} from "../src/main/studio/store/StudioStore.ts";
import { formatMailPrompt } from "../src/main/studio/studioMailFormat.ts";
import {
  createTempRootTracker,
  defaultTarget,
  runStudioSqlForTests,
  scopeA,
  startTestRun,
  withStudioStore,
} from "./studioStoreTestHelpers.ts";

const makeTempRoot = createTempRootTracker();

/** main > a > a1 > a1x, each with a target to run on. */
const chain = ["a", "a1", "a1x"] as const;
const makeChain = (store: StudioStoreService) =>
  Effect.gen(function* () {
    yield* store.createChat(scopeA, { chatId: "main", title: "Main", lastTarget: defaultTarget });
    let parentChatId = "main";
    for (const chatId of chain) {
      yield* store.createChildChat(scopeA, {
        parentChatId,
        chatId,
        title: chatId,
        lastTarget: defaultTarget,
      });
      parentChatId = chatId;
    }
  });

/** Starts a run that takes what waits for its thread, as a wake does. */
const start = (
  store: StudioStoreService,
  chatId: string,
  runId: string,
  to: "queued" | "starting" | "running" | "waiting_approval" = "running",
) =>
  Effect.gen(function* () {
    yield* startTestRun(store, scopeA, chatId, `req-${runId}`, "", {
      runId,
      origin: "delegation",
    });
    yield* store.claimThreadMessages(scopeA, runId);
    if (to === "queued") return;
    yield* store.transitionRun(scopeA, { runId, to: "starting" });
    if (to === "starting") return;
    yield* store.transitionRun(scopeA, { runId, to: "running" });
    if (to !== "running") yield* store.transitionRun(scopeA, { runId, to });
  });

const end = (
  store: StudioStoreService,
  runId: string,
  status: StudioTerminalRunStatus = "completed",
  extra?: Partial<FinishRunInput>,
) =>
  store
    .finishRun(scopeA, {
      runId,
      status,
      ...(status === "completed" ? { assistantContent: `Answer of ${runId}` } : {}),
      ...extra,
    })
    .pipe(Effect.map(({ reports }) => reports));

const reportsTo = (store: StudioStoreService, chatId: string) =>
  store
    .listThreadMessages(scopeA, chatId)
    .pipe(
      Effect.map((messages) =>
        messages
          .filter(({ kind, toChatId }) => kind === "report" && toChatId === chatId)
          .map((report) => [
            report.fromLabel,
            readStudioReport(report).outcome,
            report.body,
            report.state,
          ]),
      ),
    );

/** `tells` is told how `chatId` is doing, and waits for it if it is not done. */
const tell = (store: StudioStoreService, chatId: string, tells = "main") =>
  store.describeThreads(scopeA, [chatId], { tells });

/** Lets every sub-thread with something to read do so, until none has. */
const drain = (store: StudioStoreService) =>
  Effect.gen(function* () {
    for (let turn = 0; ; turn += 1) {
      const waiting = (yield* store.listChatsWithPendingThreadMessages(scopeA)).find(
        (chatId) => chatId !== "main",
      );
      if (waiting === undefined) return;
      assert.isBelow(turn, 20, "Threads keep waking each other");
      const runId = `drain-${waiting}-${turn}`;
      yield* start(store, waiting, runId);
      yield* end(store, runId);
    }
  });

const sendWork = (store: StudioStoreService, chatId: string) =>
  store.addThreadMessage(scopeA, {
    fromChatId: null,
    toChatId: chatId,
    kind: "message",
    body: "Work",
  });

/** A message of the person's, queued in a thread. */
const mine = (store: StudioStoreService, chatId: string) =>
  startTestRun(store, scopeA, chatId, `req-mine-${chatId}`, "And this", {
    runId: `mine-${chatId}`,
  });

const unread = (store: StudioStoreService, chatId: string) =>
  store
    .listThreadMessages(scopeA, chatId)
    .pipe(
      Effect.map((messages) =>
        messages
          .filter(({ state, toChatId }) => state === "pending" && toChatId === chatId)
          .map(({ body }) => body),
      ),
    );

/** The threads a run is told were stopped along with its own. */
const newsFor = (store: StudioStoreService, runId: string) =>
  store
    .listHeldBackThreads(scopeA, runId)
    .pipe(
      Effect.map((threads) => threads.filter(({ isNews }) => isNews).map(({ title }) => title)),
    );

const stop = (store: StudioStoreService, chatId: string, by: "person" | "thread") =>
  store.stopThreads(scopeA, { chatId, by });

const openInside = (store: StudioStoreService, chatId: string) =>
  store.countThreadsInside(scopeA, [chatId]).pipe(Effect.map((counts) => counts.get(chatId)?.open));

const isStatusOf = (store: StudioStoreService, runId: string, status: StudioRunStatus) =>
  store.getRun(scopeA, runId).pipe(
    Effect.map((run) => {
      assert.strictEqual(run?.status, status, runId);
    }),
  );

/** What must hold once everything inside `a`, and itself, was stopped. */
const checkStopped = (store: StudioStoreService, by: "person" | "thread") =>
  Effect.gen(function* () {
    for (const { runId, status } of yield* store.listActiveRuns(scopeA)) {
      assert.strictEqual(status, "cancelling");
      yield* end(store, runId, "cancelled");
    }
    assert.strictEqual(yield* openInside(store, "main"), 0);
    assert.deepStrictEqual(yield* store.listOpenQuestionsForPerson(scopeA), []);
    // Nothing inside has anything to wake for, and only the thread above is told.
    assert.deepStrictEqual(
      yield* store.listChatsWithPendingThreadMessages(scopeA),
      by === "person" ? ["main"] : [],
    );
    assert.deepStrictEqual(
      (yield* reportsTo(store, "main")).map(([from, outcome, , state]) => [from, outcome, state]),
      [["a", "stopped", by === "person" ? "pending" : "cancelled"]],
    );
    for (const chatId of chain) {
      const status = (yield* store.describeThreads(scopeA, [chatId])).get(chatId)?.status;
      assert.strictEqual(status, "stopped", chatId);
    }
  });

describe("a sub-thread reports to the one directly above it", () => {
  const orders: ReadonlyArray<ReadonlyArray<string>> = [
    ["a", "a1", "a1x"],
    ["a", "a1x", "a1"],
    ["a1", "a", "a1x"],
    ["a1", "a1x", "a"],
    ["a1x", "a", "a1"],
    ["a1x", "a1", "a"],
  ];
  it.effect.each(orders.map((order) => [order.join(", "), order] as const))(
    "once all inside it is done, three levels deep: %s",
    ([, order]) =>
      withStudioStore(makeTempRoot(), (store) =>
        Effect.gen(function* () {
          yield* makeChain(store);
          for (const chatId of order) yield* start(store, chatId, `first-${chatId}`);
          for (const chatId of order) {
            yield* end(store, `first-${chatId}`);
            assert.deepStrictEqual(yield* reportsTo(store, "main"), []);
          }
          yield* drain(store);
          assert.strictEqual(yield* openInside(store, "main"), 0);
          for (const [above, inside] of [
            ["main", "a"],
            ["a", "a1"],
            ["a1", "a1x"],
          ] as const) {
            const reports = yield* reportsTo(store, above);
            assert.lengthOf(reports, 1, above);
            assert.deepStrictEqual(reports[0]?.slice(0, 2), [inside, "finished"]);
          }
          assert.deepStrictEqual(yield* store.saveDueReports(scopeA, "a1"), []);
        }),
      ),
  );

  it.effect("in the transaction that ends its run, or not at all", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* start(store, "a", "run");
        // The assistant message's id is taken, so the end cannot be saved.
        const taken = yield* store.appendUserMessage(scopeA, { chatId: "a", content: "x" });
        yield* end(store, "run", "completed", { assistantMessageId: taken.messageId }).pipe(
          Effect.flip,
        );
        yield* isStatusOf(store, "run", "running");
        assert.deepStrictEqual(yield* reportsTo(store, "main"), []);

        const [report] = yield* end(store, "run");
        assert.deepInclude(report, {
          fromChatId: "a",
          fromRunId: "run",
          toChatId: "main",
          kind: "report",
          state: "pending",
          body: "Answer of run",
          payload: { outcome: "finished", branch: null, more: null },
        });
      }),
    ),
  );

  it.effect("not while it waits for an answer, and once it had that", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* start(store, "a", "asks");
        const asked = yield* store.askQuestion(scopeA, {
          id: "q",
          fromRunId: "asks",
          onlyPerson: true,
          body: "Which one?",
        });
        assert.strictEqual(asked.kind, "asked");
        assert.deepStrictEqual(yield* end(store, "asks"), []);
        yield* store.answerQuestionAsPerson(scopeA, { questionId: "q", body: "This one" });
        assert.deepStrictEqual(yield* store.saveDueReports(scopeA, "a"), []);
        yield* start(store, "a", "goes-on");
        assert.lengthOf(yield* end(store, "goes-on"), 1);
      }),
    ),
  );

  it.effect("again after more work, also when that failed first, and never for the same", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        for (const [runId, status, code] of [
          ["breaks", "failed", "agent_failed"],
          ["retried", "completed", null],
          ["paused", "interrupted", "provider_limit"],
          ["more", "completed", null],
        ] as const) {
          yield* start(store, "a", runId);
          yield* end(store, runId, status, { errorCode: code });
          assert.deepStrictEqual(yield* store.saveDueReports(scopeA, "a"), []);
        }
        // A wake that found nothing to read, and a message taken back, are no work.
        yield* startTestRun(store, scopeA, "a", "req-spent", "", {
          runId: "spent",
          origin: "delegation",
        });
        yield* end(store, "spent", "cancelled", { errorCode: "nothing_to_deliver" });
        yield* startTestRun(store, scopeA, "a", "req-back", "Never mind", { runId: "back" });
        yield* end(store, "back", "cancelled", { errorCode: "user_stop" });
        assert.deepStrictEqual(yield* reportsTo(store, "main"), [
          ["a", "failed", "This thread ended without writing a report.", "pending"],
          ["a", "finished", "Answer of retried", "pending"],
          ["a", "finished", "Answer of more", "pending"],
        ]);
        assert.strictEqual((yield* store.describeThreads(scopeA, ["a"])).get("a")?.status, "done");
      }),
    ),
  );

  it.effect("with its last words, and where the rest of a long answer is", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* start(store, "a", "long");
        const before = "Let me look 🙂. ";
        const answer = "Ab🙂 ".repeat(3_000);
        yield* store.appendRunEvent(scopeA, {
          runId: "long",
          kind: "activity",
          payload: { contentOffset: before.length },
        });
        const [report] = yield* end(store, "long", "completed", {
          assistantContent: before + answer,
        });
        assert.isAtMost(report!.body.length, studioReportAnswerMaxLength);
        assert.isTrue(report!.body.startsWith("Ab🙂"));
        const { more } = readStudioReport(report!);
        const [rest] = yield* store.readThreadMessages(scopeA, "a", {
          limit: 1,
          maxCharacters: 50_000,
          ...more!,
        });
        assert.strictEqual(report!.body + rest!.text, answer);
      }),
    ),
  );
});

describe("a few last words after a long account", () => {
  it.effect("are in its report, which says that the beginning is left out", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* start(store, "a", "long");
        const account = "I read 🙂 another file. ".repeat(600);
        const words = "All done, 14 tests pass.";
        assert.isAbove(account.length, 2 * studioReportAnswerMaxLength);
        yield* store.appendRunEvent(scopeA, {
          runId: "long",
          kind: "activity",
          payload: { contentOffset: account.length },
        });
        const written = account + words;
        const [report] = yield* end(store, "long", "completed", { assistantContent: written });
        assert.isAtMost(report!.body.length, studioReportAnswerMaxLength);
        assert.isAbove(report!.body.length, studioReportAnswerMaxLength - 10);
        assert.isTrue(report!.body.endsWith(words));
        assert.isTrue(written.endsWith(report!.body));
        assert.isTrue(report!.body.isWellFormed());

        const prompt = formatMailPrompt({ items: [{ message: report! }], request: null });
        assert.include(prompt, "This is the end of what it wrote; the beginning is left out.");
        assert.include(prompt, `${words}\n</thread_message>`);
        const { from, offset } = readStudioReport(report!).more!;
        assert.include(prompt, `zeke_read_thread ${JSON.stringify({ thread: "a", from, offset })}`);
        const [all] = yield* store.readThreadMessages(scopeA, "a", {
          limit: 1,
          maxCharacters: 50_000,
          from,
          offset,
        });
        assert.strictEqual(all?.text, written);
      }),
    ),
  );
});

describe("work that ends without a run of its own ending", () => {
  it.effect("a thread the person puts away reports that, whatever it was at", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        const settle = (chatId: string) => store.updateChat(scopeA, { chatId, status: "archived" });
        yield* start(store, "a1", "cut-off");
        yield* end(store, "cut-off", "interrupted", { errorCode: "app_restarted" });
        yield* settle("a1");
        yield* settle("a1");
        assert.deepStrictEqual(yield* reportsTo(store, "a"), [
          ["a1", "settled", "This thread ended without writing a report.", "pending"],
        ]);
        const told = (yield* store.listThreadMessages(scopeA, "a")).find(
          ({ kind }) => kind === "report",
        );
        assert.isTrue(told !== undefined && readStudioReport(told).wroteNothing);

        // `a` waits for `a1x`, which goes on inside a settled thread.
        yield* start(store, "a1x", "goes-on");
        yield* start(store, "a", "reads");
        assert.deepStrictEqual(yield* end(store, "reads"), []);
        const reports = yield* end(store, "goes-on");
        // `a1` reads nothing any more, so `a` is done with this.
        assert.deepStrictEqual(
          reports.map(({ fromChatId, toChatId }) => [fromChatId, toChatId]),
          [
            ["a1x", "a1"],
            ["a", "main"],
          ],
        );
        yield* store.reopenChat(scopeA, "a1");
        assert.deepStrictEqual(yield* store.listChatsWithPendingThreadMessages(scopeA), [
          "a1",
          "main",
        ]);
      }),
    ),
  );

  it.effect("one put away with more work still unread reports again, once", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* start(store, "a", "first");
        yield* end(store, "first");
        yield* store.addThreadMessage(scopeA, {
          fromChatId: "main",
          toChatId: "a",
          kind: "message",
          body: "Now this",
        });
        for (let time = 0; time < 2; time += 1) {
          yield* store.updateChat(scopeA, { chatId: "a", status: "archived" });
        }
        const outcomes = (yield* reportsTo(store, "main")).map(([, outcome]) => outcome);
        assert.deepStrictEqual(outcomes, ["finished", "settled"]);
      }),
    ),
  );

  /** What a thread has to do when the one above is told to wait for it, and how that is over. */
  const ends = {
    "the person takes back what they had typed": [
      (store: StudioStoreService) => mine(store, "a"),
      (store: StudioStoreService) => end(store, "mine-a", "cancelled", { errorCode: "user_stop" }),
    ],
    "a run finds nothing left to read": [
      (store: StudioStoreService) => start(store, "a", "spent", "queued"),
      (store: StudioStoreService) =>
        end(store, "spent", "cancelled", { errorCode: "nothing_to_deliver" }),
    ],
    "they take that back in a thread inside it": [
      (store: StudioStoreService) => mine(store, "a1"),
      (store: StudioStoreService) => end(store, "mine-a1", "cancelled", { errorCode: "user_stop" }),
    ],
  } as const;
  it.effect.each(Object.entries(ends))(
    "is told once to a parent that was told to wait, when %s",
    ([, [begin, over]]) =>
      withStudioStore(makeTempRoot(), (store) =>
        Effect.gen(function* () {
          yield* makeChain(store);
          for (const chatId of ["a1", "a"]) {
            yield* start(store, chatId, `first-${chatId}`);
            yield* end(store, `first-${chatId}`);
          }
          assert.lengthOf(yield* reportsTo(store, "main"), 1);
          yield* begin(store);
          yield* tell(store, "a");
          assert.lengthOf(yield* reportsTo(store, "main"), 1);
          yield* over(store);
          assert.deepStrictEqual(
            (yield* reportsTo(store, "main")).slice(1).map(([from, outcome]) => [from, outcome]),
            [["a", "finished"]],
          );
          assert.deepStrictEqual(yield* store.saveDueReports(scopeA, "a"), []);
        }),
      ),
  );

  it.effect("wakes no parent that was told nothing, or that heard of it", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* start(store, "a", "first");
        yield* end(store, "first");
        yield* tell(store, "a");
        for (const time of [1, 2]) {
          const runId = `typed-${time}`;
          yield* startTestRun(store, scopeA, "a", runId, "And this", { runId });
          // The second time, the thread above hears that it waits for this one.
          if (time === 2) yield* tell(store, "a");
          const reports = yield* end(store, runId, "cancelled", { errorCode: "user_stop" });
          assert.lengthOf(reports, time - 1, runId);
          if (time === 2) assert.include(reports[0]?.body, "done nothing itself since");
        }
      }),
    ),
  );

  it.effect.each(["person", "thread"] as const)(
    "tells nobody who was stopped along with it, or did that (%s)",
    (by) => {
      const root = makeTempRoot();
      return withStudioStore(root, (store) =>
        Effect.gen(function* () {
          yield* makeChain(store);
          yield* start(store, "a", "first");
          yield* end(store, "first");
          // A message that is paused leaves it at rest, though it was given more to do.
          const { id } = yield* store.addThreadMessage(scopeA, {
            fromChatId: "main",
            toChatId: "a",
            kind: "message",
            body: "This too",
          });
          runStudioSqlForTests(
            root,
            scopeA,
            "UPDATE thread_messages SET state_reason = 'paused' WHERE id = ?",
            id,
          );
          const { reports } = yield* stop(store, by === "person" ? "main" : "a", by);
          assert.deepStrictEqual(reports, []);
          assert.deepStrictEqual(yield* store.saveDueReports(scopeA, "a"), []);
        }),
      );
    },
  );

  it.effect("is told through the thread directly under it, of one deeper inside", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        for (const chatId of ["a1x", "a1", "a"]) {
          yield* start(store, chatId, `first-${chatId}`);
          yield* end(store, `first-${chatId}`);
        }
        yield* mine(store, "a1x");
        // Only the main thread is told, and `a1` waits for nothing.
        yield* tell(store, "a1x");
        const reports = yield* end(store, "mine-a1x", "cancelled", { errorCode: "user_stop" });
        assert.deepStrictEqual(
          reports.map(({ fromLabel, toChatId }) => [fromLabel, toChatId]),
          [["a", "main"]],
        );
      }),
    ),
  );

  it.effect("is told of none that sends no report of its Stop, also while it still ends", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* start(store, "main", "stops");
        yield* start(store, "a", "at-work");
        yield* stop(store, "a", "thread");
        const situation = (yield* tell(store, "a")).get("a");
        assert.strictEqual(situation?.status, "working");
        assert.deepStrictEqual(yield* end(store, "at-work", "cancelled"), []);
        assert.deepStrictEqual(yield* store.saveDueReports(scopeA, "main"), []);
      }),
    ),
  );

  it.effect("waits with that while the person has yet to say whether to keep going", () => {
    const root = makeTempRoot();
    return withStudioStore(root, (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* start(store, "a", "first");
        yield* end(store, "first");
        yield* start(store, "main", "asks");
        const { id } = yield* store.addThreadMessage(scopeA, {
          fromChatId: "main",
          fromRunId: "asks",
          toChatId: "a",
          kind: "message",
          body: "This too",
        });
        runStudioSqlForTests(
          root,
          scopeA,
          "UPDATE thread_messages SET state_reason = 'paused' WHERE id = ?",
          id,
        );
        assert.deepStrictEqual(yield* store.saveDueReports(scopeA, "a"), []);
        yield* store.cancelPendingThreadMessages(scopeA, { ids: [id] });
        assert.lengthOf(yield* store.saveDueReports(scopeA, "a"), 1);
      }),
    );
  });

  it.effect("one put away, taken up again and put away reports again to one that was told", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* start(store, "a", "cut-off");
        yield* end(store, "cut-off", "interrupted", { errorCode: "app_restarted" });
        for (const isTold of [false, false, true]) {
          yield* store.updateChat(scopeA, { chatId: "a", status: "archived" });
          assert.lengthOf(yield* reportsTo(store, "main"), 1);
          yield* store.reopenChat(scopeA, "a");
          if (isTold) yield* tell(store, "a");
        }
        yield* store.updateChat(scopeA, { chatId: "a", status: "archived" });
        const outcomes = (yield* reportsTo(store, "main")).map(([, outcome]) => outcome);
        assert.deepStrictEqual(outcomes, ["settled", "settled"]);
      }),
    ),
  );

  it.effect("one put away with a question open reports once, whoever answers it then", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* start(store, "main", "run-main");
        yield* start(store, "a", "asks");
        yield* store.askQuestion(scopeA, {
          id: "q",
          fromRunId: "asks",
          onlyPerson: false,
          body: "Which one?",
        });
        yield* end(store, "asks");
        yield* store.updateChat(scopeA, { chatId: "a", status: "archived" });
        const answer = { fromChatId: "main", toChatId: "a", body: "This one" };
        const refused = yield* store.answerQuestionAsThread(scopeA, {
          ...answer,
          id: "tool",
          questionId: "q",
          fromRunId: "run-main",
          readerMode: null,
          payload: null,
        });
        assert.strictEqual(refused.kind, "asker_settled");
        yield* store.addThreadMessage(scopeA, { ...answer, kind: "answer", inReplyTo: "q" });
        assert.deepStrictEqual(yield* store.saveDueReports(scopeA, "a"), []);
        assert.lengthOf(yield* reportsTo(store, "main"), 1);
      }),
    ),
  );

  it.effect("a deleted thread is told of, and one that waited only for it is done", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* start(store, "a1", "at-work");
        yield* start(store, "a", "waits");
        yield* end(store, "waits");
        yield* store.deleteChat(scopeA, "a1");
        assert.deepStrictEqual(
          (yield* reportsTo(store, "a")).map((report) => report.slice(0, 2)),
          [["a1", "deleted"]],
        );
        assert.deepStrictEqual(yield* reportsTo(store, "main"), []);
        yield* drain(store);
        assert.lengthOf(yield* reportsTo(store, "main"), 1);

        // One that had reported leaves nobody waiting.
        yield* store.deleteChat(scopeA, "a");
        assert.lengthOf(yield* reportsTo(store, "main"), 1);
      }),
    ),
  );

  it.effect("a deleted thread's report still says that the beginning of it is left out", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        // What is inside it still goes on, so it has yet to report.
        yield* start(store, "a1", "at-work");
        yield* start(store, "a", "long");
        const account = "I read another file. ".repeat(600);
        yield* store.appendRunEvent(scopeA, {
          runId: "long",
          kind: "activity",
          payload: { contentOffset: account.length },
        });
        const written = `${account}All done.`;
        assert.deepStrictEqual(
          yield* end(store, "long", "completed", { assistantContent: written }),
          [],
        );
        yield* store.deleteChat(scopeA, "a");
        const reports = (yield* store.listThreadMessages(scopeA, "main")).filter(
          ({ kind }) => kind === "report",
        );
        assert.deepStrictEqual(
          reports.map((report) => [
            readStudioReport(report).outcome,
            readStudioReport(report).more?.isEnd,
          ]),
          [["deleted", true]],
        );
        const prompt = formatMailPrompt({ items: [{ message: reports[0]! }], request: null });
        assert.include(prompt, "[This is the end of what it wrote; the beginning is left out.]");
        assert.include(prompt, "All done.\n</thread_message>");
        assert.notInclude(prompt, "Read it from the beginning");
      }),
    ),
  );

  it.effect("a thread that waited only for one moved away reports as that moves", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* store.createChat(scopeA, { chatId: "other", title: "Other" });
        yield* start(store, "a1", "goes-on");
        yield* start(store, "a", "waits");
        assert.deepStrictEqual(yield* end(store, "waits"), []);
        const { reports } = yield* store.reparentChat(scopeA, "a1", "other");
        assert.deepStrictEqual(
          reports.map(({ fromChatId, toChatId }) => [fromChatId, toChatId]),
          [["a", "main"]],
        );
        const later = yield* end(store, "goes-on");
        assert.deepStrictEqual(
          later.map(({ fromChatId, toChatId }) => [fromChatId, toChatId]),
          [["a1", "other"]],
        );
        // Told there already, so not again in its next place.
        assert.deepStrictEqual((yield* store.reparentChat(scopeA, "a1", "main")).reports, []);
      }),
    ),
  );

  it.effect("a restart reports what the app had no time to, once", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (store) =>
        Effect.gen(function* () {
          yield* makeChain(store);
          for (const chatId of chain) yield* start(store, chatId, `run-${chatId}`);
          yield* end(store, "run-a");
          yield* store.transitionRun(scopeA, { runId: "run-a1", to: "cancelling" });
        }),
      );
      for (let opened = 0; opened < 2; opened += 1) {
        yield* withStudioStore(root, (store) =>
          Effect.gen(function* () {
            yield* store.openScope(scopeA);
            yield* isStatusOf(store, "run-a1", "cancelled");
            yield* isStatusOf(store, "run-a1x", "interrupted");
            assert.deepStrictEqual(
              (yield* reportsTo(store, "a")).map((report) => report.slice(0, 2)),
              [["a1", "stopped"]],
            );
            // `a1x` waits for the person, so nothing else is over.
            assert.deepStrictEqual(yield* reportsTo(store, "a1"), []);
            assert.deepStrictEqual(yield* reportsTo(store, "main"), []);
          }),
        );
      }
    }),
  );
});

/** `a` had a task the person saw, which is over, while `a1` and `a1x` inside it are at work. */
const passTask = (store: StudioStoreService) =>
  Effect.gen(function* () {
    yield* makeChain(store);
    yield* start(store, "a", "seen");
    for (const chatId of ["a1", "a1x"]) yield* start(store, chatId, `run-${chatId}`);
    yield* end(store, "seen");
  });
const stopSeen = (store: StudioStoreService, withInside: boolean) =>
  store.stopThreads(scopeA, {
    chatId: "a",
    by: "person",
    seen: { runId: "seen", withInside },
  });

describe("stopping a thread with everything inside it", () => {
  type Setup = (store: StudioStoreService, chatId: string) => Effect.Effect<unknown, unknown>;
  const setups: Readonly<Record<string, Setup>> = {
    "a message it has not read": sendWork,
    "a run in the queue": (store, chatId) =>
      sendWork(store, chatId).pipe(Effect.andThen(start(store, chatId, `run-${chatId}`, "queued"))),
    "a run getting ready": (store, chatId) => start(store, chatId, `run-${chatId}`, "starting"),
    "a run at work": (store, chatId) => start(store, chatId, `run-${chatId}`),
    "an approval": (store, chatId) => start(store, chatId, `run-${chatId}`, "waiting_approval"),
    "an interruption": (store, chatId) =>
      start(store, chatId, `run-${chatId}`).pipe(
        Effect.andThen(end(store, `run-${chatId}`, "interrupted", { errorCode: "provider_limit" })),
      ),
    "a question": (store, chatId) =>
      Effect.gen(function* () {
        const runId = `run-${chatId}`;
        yield* start(store, chatId, runId);
        yield* store.askQuestion(scopeA, {
          id: runId,
          fromRunId: runId,
          onlyPerson: true,
          body: "?",
        });
        yield* end(store, runId);
      }),
  };
  const matrix = Object.keys(setups).flatMap((name) =>
    (["person", "thread"] as const).flatMap((by) =>
      ([false, true] as const).map((restarts) => ({ name, by, restarts })),
    ),
  );

  it.effect.each(matrix)(
    "$name at every level, by the $by, with a restart before the runs end: $restarts",
    ({ name, by, restarts }) =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        const setUp = setups[name]!;
        yield* withStudioStore(root, (store) =>
          Effect.gen(function* () {
            yield* makeChain(store);
            // `a` ended its turn to wait for the others.
            yield* start(store, "a", "waits");
            yield* setUp(store, "a1");
            yield* setUp(store, "a1x");
            yield* end(store, "waits");
            const stopped = yield* store.stopThreads(scopeA, { chatId: "a", by });
            assert.isFalse(stopped.wasOpen);
            assert.strictEqual(stopped.openInside, 2);
            if (!restarts) yield* checkStopped(store, by);
          }),
        );
        if (restarts) {
          yield* withStudioStore(root, (store) =>
            store.openScope(scopeA).pipe(Effect.andThen(checkStopped(store, by))),
          );
        }
      }),
  );

  it.effect.each([true, false])(
    "takes back what the person queued in the thread itself only when it is for all: $0",
    (isForAll) =>
      withStudioStore(makeTempRoot(), (store) =>
        Effect.gen(function* () {
          yield* makeChain(store);
          yield* start(store, "main", "run-main");
          yield* start(store, "a", "run-a");
          yield* mine(store, "main");
          yield* mine(store, "a");
          const { runs } = yield* store.stopThreads(scopeA, {
            chatId: "main",
            by: "person",
            isForAll,
          });
          assert.sameMembers(
            runs.map(({ runId }) => runId),
            ["run-main", "run-a", "mine-a", ...(isForAll ? ["mine-main"] : [])],
          );
          for (const { runId } of runs) yield* end(store, runId, "cancelled");
          yield* isStatusOf(store, "mine-main", isForAll ? "cancelled" : "queued");
          assert.deepStrictEqual(yield* store.listChatsWithPendingThreadMessages(scopeA), []);
        }),
      ),
  );

  it.effect("again changes nothing, and nor does stopping one that is done", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        for (const chatId of chain) yield* start(store, chatId, `run-${chatId}`);
        const first = yield* store.stopThreads(scopeA, { chatId: "main", by: "person" });
        assert.deepStrictEqual([first.wasOpen, first.openInside], [false, 3]);
        for (const { runId } of first.runs) yield* end(store, runId, "cancelled");
        const again = yield* store.stopThreads(scopeA, { chatId: "main", by: "person" });
        assert.deepStrictEqual(again, {
          wasOpen: false,
          openInside: 0,
          runs: [],
          recorded: [],
          messages: [],
          reports: [],
          stillReports: false,
        });
        // The main thread went with them, so it is told when it next has a turn.
        assert.deepStrictEqual(yield* store.listChatsWithPendingThreadMessages(scopeA), []);
        for (const [runId, expected] of [
          ["next", ["a"]],
          ["after", []],
        ] as const) {
          yield* startTestRun(store, scopeA, "main", `req-${runId}`, "Go on", { runId });
          assert.deepStrictEqual(yield* newsFor(store, runId), [...expected]);
          yield* store.transitionRun(scopeA, { runId, to: "running" });
          yield* end(store, runId);
        }
      }),
    ),
  );

  it.effect("counts no approval of a run that has ended, though that is settled only after", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* start(store, "a", "asks", "waiting_approval");
        const { approvalId } = yield* store.createApproval(scopeA, {
          runId: "asks",
          kind: "command",
          title: "Run a command",
          plainSummary: "It wants to run one.",
          technicalDetails: {},
          targetPath: null,
        });
        const open = Effect.gen(function* () {
          const [pending, question] = [
            yield* store.listApprovals(scopeA, { chatId: "a", pendingOnly: true }),
            yield* store.getOpenQuestion(scopeA, "a", 100),
          ];
          return [pending.length, question?.kind];
        });
        assert.deepStrictEqual(yield* open, [1, "approval"]);
        yield* stop(store, "a", "person");
        const reports = yield* end(store, "asks", "cancelled");
        assert.strictEqual((yield* store.getApproval(scopeA, approvalId))?.status, "pending");
        assert.deepStrictEqual(
          reports.map((report) => [report.fromLabel, readStudioReport(report).outcome]),
          [["a", "stopped"]],
        );
        assert.deepStrictEqual(yield* open, [0, undefined]);
      }),
    ),
  );

  const cameAfter = {
    "the next in the queue": (store: StudioStoreService) => mine(store, "a"),
    "one at work": (store: StudioStoreService) =>
      mine(store, "a").pipe(
        Effect.andThen(store.transitionRun(scopeA, { runId: "mine-a", to: "running" })),
      ),
  };
  it.effect.each(
    Object.entries(cameAfter).flatMap(([what, begin]) =>
      [true, false].map((withInside) => ({ what, begin, withInside })),
    ),
  )(
    "leaves $what alone when it was aimed at the task before, threads inside too: $withInside",
    ({ begin, withInside }) =>
      withStudioStore(makeTempRoot(), (store) =>
        Effect.gen(function* () {
          yield* passTask(store);
          yield* begin(store);
          const before = yield* store.getRun(scopeA, "mine-a");
          const stopped = yield* stopSeen(store, withInside);
          assert.isFalse(stopped.wasOpen);
          assert.deepStrictEqual(yield* store.getRun(scopeA, "mine-a"), before);
          assert.isFalse(yield* store.isHeldByStop(scopeA, "a"));
          if (!withInside) {
            assert.strictEqual(stopped.openInside, 0);
            for (const chatId of ["a1", "a1x"]) {
              yield* isStatusOf(store, `run-${chatId}`, "running");
            }
            return;
          }
          assert.strictEqual(stopped.openInside, 2);
          assert.sameMembers(
            stopped.runs.map(({ runId }) => runId),
            ["run-a1", "run-a1x"],
          );
          for (const { runId } of stopped.runs) yield* end(store, runId, "cancelled");
          // It goes on, so it hears that what it waited for was stopped, and not along with it.
          assert.deepStrictEqual(
            (yield* reportsTo(store, "a")).map(([from, outcome, , state]) => [
              from,
              outcome,
              state,
            ]),
            [["a1", "stopped", "pending"]],
          );
          assert.strictEqual(yield* openInside(store, "a1"), 0);
          assert.deepStrictEqual(yield* reportsTo(store, "main"), []);
        }),
      ),
  );

  it.effect("stops the threads inside as ever when the task it was aimed at just ended", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* passTask(store);
        assert.lengthOf((yield* stopSeen(store, false)).runs, 0);
        const { runs, openInside: inside } = yield* stopSeen(store, true);
        assert.strictEqual(inside, 2);
        for (const { runId } of runs) yield* end(store, runId, "cancelled");
        // Nothing starts `a` again: the person stopped what was left of its work.
        assert.deepStrictEqual(yield* store.listChatsWithPendingThreadMessages(scopeA), ["main"]);
        for (const chatId of chain) {
          const status = (yield* store.describeThreads(scopeA, [chatId])).get(chatId)?.status;
          assert.strictEqual(status, "stopped", chatId);
        }
      }),
    ),
  );

  it.effect.each([
    { waits: "a report from inside", isMore: false },
    { waits: "a report from inside and more work", isMore: true },
  ])("when the task it was aimed at just ended and $waits waits, goes on: $isMore", ({ isMore }) =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* passTask(store);
        yield* store.createChildChat(scopeA, {
          parentChatId: "a",
          chatId: "a2",
          title: "a2",
          lastTarget: defaultTarget,
        });
        yield* start(store, "a2", "run-a2");
        yield* end(store, "run-a2");
        if (isMore) yield* sendWork(store, "a");
        assert.include(yield* store.listChatsWithPendingThreadMessages(scopeA), "a");
        const { runs, openInside: inside } = yield* stopSeen(store, true);
        assert.strictEqual(inside, 2);
        for (const { runId } of runs) yield* end(store, runId, "cancelled");
        assert.strictEqual(
          (yield* store.listChatsWithPendingThreadMessages(scopeA)).includes("a"),
          isMore,
        );
        // The report is kept, for when `a` next has a turn.
        yield* start(store, "a", "next");
        const read = (yield* store.listThreadMessages(scopeA, "a")).filter(
          ({ deliveredRunId, kind }) => deliveredRunId === "next" && kind === "report",
        );
        assert.include(
          read.map(({ fromLabel }) => fromLabel),
          "a2",
        );
      }),
    ),
  );

  it.effect(
    "takes back what the task it was aimed at asked, though a wake came and went since",
    () =>
      withStudioStore(makeTempRoot(), (store) =>
        Effect.gen(function* () {
          yield* makeChain(store);
          yield* start(store, "a", "seen");
          yield* start(store, "a1", "run-a1");
          yield* store.askQuestion(scopeA, {
            id: "asked",
            fromRunId: "seen",
            onlyPerson: true,
            body: "?",
          });
          yield* end(store, "seen");
          yield* start(store, "a", "wake");
          yield* end(store, "wake");
          assert.lengthOf(yield* store.listOpenQuestionsForPerson(scopeA), 1);
          for (const { runId } of (yield* stopSeen(store, true)).runs) {
            yield* end(store, runId, "cancelled");
          }
          assert.deepStrictEqual(yield* store.listOpenQuestionsForPerson(scopeA), []);
          assert.deepStrictEqual(yield* store.listChatsWithPendingThreadMessages(scopeA), ["main"]);
        }),
      ),
  );

  it.effect("leaves a task that came since and was interrupted to be continued", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* passTask(store);
        yield* start(store, "a", "later");
        yield* end(store, "later", "interrupted");
        assert.isFalse((yield* stopSeen(store, true)).wasOpen);
        const status = (yield* store.describeThreads(scopeA, ["a"])).get("a")?.status;
        assert.strictEqual(status, "interrupted");
        assert.isFalse(yield* store.isHeldByStop(scopeA, "a"));
      }),
    ),
  );

  it.effect("keeps what a task that came and went since asked the person", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* passTask(store);
        yield* setups["a question"]!(store, "a");
        const stopped = yield* stopSeen(store, true);
        assert.isFalse(stopped.wasOpen);
        assert.sameMembers(
          stopped.runs.map(({ runId }) => runId),
          ["run-a1", "run-a1x"],
        );
        assert.deepStrictEqual(
          (yield* store.listOpenQuestionsForPerson(scopeA)).map(({ id }) => id),
          ["run-a"],
        );
        assert.isFalse(yield* store.isHeldByStop(scopeA, "a"));
      }),
    ),
  );

  it.effect("stops the task it was aimed at with everything inside, seen or not", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* start(store, "a", "seen");
        yield* start(store, "a1", "run-a1");
        yield* mine(store, "a");
        const stopped = yield* stopSeen(store, false);
        assert.isTrue(stopped.wasOpen);
        assert.sameMembers(
          stopped.runs.map(({ runId }) => runId),
          ["seen", "run-a1"],
        );
        yield* isStatusOf(store, "mine-a", "queued");
      }),
    ),
  );

  it.effect("keeps what the person queued behind the task in the thread itself", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        for (const chatId of ["a", "a1"]) {
          yield* start(store, chatId, `run-${chatId}`);
          yield* startTestRun(store, scopeA, chatId, `req-mine-${chatId}`, "Then this", {
            runId: `mine-${chatId}`,
          });
        }
        const { runs } = yield* store.stopThreads(scopeA, { chatId: "a", by: "person" });
        assert.sameMembers(
          runs.map(({ runId }) => runId),
          ["run-a", "run-a1", "mine-a1"],
        );
        for (const { runId } of runs) yield* end(store, runId, "cancelled");
        assert.deepStrictEqual(yield* reportsTo(store, "main"), []);
        const areStopped = Effect.forEach(["a", "a1"], (chatId) =>
          store.isHeldByStop(scopeA, chatId),
        );
        assert.deepStrictEqual(yield* areStopped, [true, true]);
        yield* store.transitionRun(scopeA, { runId: "mine-a", to: "running" });
        // That is them going on there, and with what is inside it.
        assert.deepStrictEqual(yield* areStopped, [false, false]);
        assert.lengthOf(yield* end(store, "mine-a"), 1);
      }),
    ),
  );

  it.effect.each([
    ["done", "completed", "main", "person"],
    ["interrupted", "interrupted", "main", "person"],
    ["done", "completed", "a", "thread"],
    ["interrupted", "interrupted", "a", "thread"],
    ["never at work", null, "main", "person"],
  ] as const)(
    "ends one that is %s, with a message the person queued in it, as stopped (%s, %s, %s)",
    ([, before, stopped, by]) =>
      withStudioStore(makeTempRoot(), (store) =>
        Effect.gen(function* () {
          yield* makeChain(store);
          if (before !== null) {
            yield* start(store, "a", "before");
            yield* end(store, "before", before, { errorCode: "app_restarted" });
            // The main thread read what it was told.
            yield* start(store, "main", "reads");
            yield* end(store, "reads");
          }
          for (const status of ["queued", "starting"] as const) {
            const runId = `mine-${status}`;
            yield* startTestRun(store, scopeA, "a", `req-${runId}`, "And this", { runId });
            if (status === "starting") yield* store.transitionRun(scopeA, { runId, to: status });
            const { runs } = yield* store.stopThreads(scopeA, { chatId: stopped, by });
            assert.lengthOf(runs, 1);
            assert.deepStrictEqual(
              yield* end(store, runId, "cancelled", { neverReachedAgent: true }),
              [],
            );
            assert.strictEqual(yield* openInside(store, "main"), 0);
            assert.deepStrictEqual(yield* store.listChatsWithPendingThreadMessages(scopeA), []);
            const situation = (yield* store.describeThreads(scopeA, ["a"])).get("a");
            assert.strictEqual(situation?.status, "stopped");
          }
        }),
      ),
  );

  const typedRunStops = {
    "it, by the person": ["a", "person"],
    "it, by its parent": ["a", "thread"],
    "all, by the person": ["main", "person"],
  } as const;
  const typedRunEnds = Object.entries(typedRunStops).flatMap(([what, [stopped, by]]) =>
    (["completes", "is cancelled", "never had its agent"] as const).map((how) => ({
      what,
      how,
      stopped,
      by,
    })),
  );
  it.effect.each(typedRunEnds)(
    "stops $what, while a run the person typed is at work and $how",
    ({ how, stopped, by }) =>
      withStudioStore(makeTempRoot(), (store) =>
        Effect.gen(function* () {
          yield* makeChain(store);
          yield* start(store, "a", "before");
          yield* end(store, "before");
          yield* start(store, "main", "reads");
          yield* end(store, "reads");
          yield* mine(store, "a");
          yield* store.transitionRun(scopeA, { runId: "mine-a", to: "running" });
          const messages = store.listMessages(scopeA, "a").pipe(Effect.map(({ length }) => length));
          const before = yield* messages;
          const { recorded } = yield* stop(store, stopped, by);
          assert.deepStrictEqual(recorded, [], "Its own run says that it was stopped");
          assert.strictEqual(yield* messages, before);
          const hasAgent = how !== "never had its agent";
          const { stoppedRun } = yield* store.finishRun(scopeA, {
            runId: "mine-a",
            status: how === "completes" ? "completed" : "cancelled",
            ...(how === "completes" ? { assistantContent: "All ready" } : {}),
            neverReachedAgent: !hasAgent,
          });
          assert.strictEqual(stoppedRun === null, hasAgent);
          assert.strictEqual(yield* messages, before + (how === "is cancelled" ? 0 : 1));
          const status = (yield* store.describeThreads(scopeA, ["a"])).get("a")?.status;
          assert.strictEqual(status, how === "completes" ? "done" : "stopped");

          const told = (yield* reportsTo(store, "main")).slice(1);
          const isTold = stopped === "a" && by === "person";
          const outcome = how === "completes" && isTold ? "finished" : "stopped";
          assert.deepStrictEqual(
            told.map(([, each, , state]) => [each, state]),
            [[outcome, isTold ? "pending" : "cancelled"]],
          );
          assert.deepStrictEqual(yield* store.saveDueReports(scopeA, "main"), []);
          // Whichever run says so, who stopped it stays known, and it is said of no other.
          if (how === "completes") return;
          const last = (yield* store.listRuns(scopeA, "a")).at(-1)!;
          assert.strictEqual((yield* store.whoStopped(scopeA, last.runId)).by, by);
          const again = yield* stop(store, stopped, by);
          assert.deepStrictEqual([again.wasOpen, again.recorded, again.reports], [false, [], []]);
        }),
      ),
  );

  it.effect(
    "asks the person nothing again when the answer was in a run that had yet to begin",
    () =>
      withStudioStore(makeTempRoot(), (store) =>
        Effect.gen(function* () {
          for (const reached of ["queued", "starting"] as const) {
            const chatId = `asks-${reached}`;
            yield* store.createChat(scopeA, { chatId, lastTarget: defaultTarget });
            yield* start(store, chatId, `asking-${reached}`);
            yield* store.askQuestion(scopeA, {
              id: reached,
              fromRunId: `asking-${reached}`,
              onlyPerson: true,
              body: "?",
            });
            yield* end(store, `asking-${reached}`);
            yield* store.answerQuestionAsPerson(scopeA, { questionId: reached, body: "Yes" });
            yield* start(store, chatId, `reads-${reached}`, reached);
            yield* stop(store, chatId, "person");
            yield* end(store, `reads-${reached}`, "cancelled", { neverReachedAgent: true });
            assert.deepStrictEqual(yield* store.listOpenQuestionsForPerson(scopeA), [], reached);
            const status = (yield* store.describeThreads(scopeA, [chatId])).get(chatId)?.status;
            assert.strictEqual(status, "stopped", reached);
          }
        }),
      ),
  );

  it.effect("leaves it to the person's next message when the stopped one never had its agent", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* mine(store, "a");
        yield* store.transitionRun(scopeA, { runId: "mine-a", to: "running" });
        yield* stop(store, "a", "person");
        yield* startTestRun(store, scopeA, "a", "req-next", "Rather this", { runId: "next" });
        const { stoppedRun, reports } = yield* store.finishRun(scopeA, {
          runId: "mine-a",
          status: "cancelled",
          neverReachedAgent: true,
        });
        assert.deepStrictEqual([stoppedRun, reports], [null, []]);
        yield* store.transitionRun(scopeA, { runId: "next", to: "running" });
        assert.lengthOf(yield* end(store, "next"), 1);
      }),
    ),
  );

  it.effect("keeps the reports a stopped thread has not read, for its next run", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (store) =>
        Effect.gen(function* () {
          yield* makeChain(store);
          yield* start(store, "a1", "run-a1");
          yield* end(store, "run-a1");
          yield* sendWork(store, "a");
          // One queued run holds both, and no agent gets them.
          yield* start(store, "a", "holds", "queued");
          yield* store.stopThreads(scopeA, { chatId: "a", by: "person" });
          yield* end(store, "holds", "cancelled");
          assert.deepStrictEqual(yield* unread(store, "a"), ["Answer of run-a1"]);
          const again = yield* store.stopThreads(scopeA, { chatId: "a", by: "person" });
          assert.deepStrictEqual(again.messages, []);
          assert.isFalse(again.wasOpen);
        }),
      );
      yield* withStudioStore(root, (store) =>
        Effect.gen(function* () {
          yield* store.openScope(scopeA);
          // It rests: the thread above was told that it stopped, and nothing wakes it.
          assert.deepStrictEqual(yield* store.listChatsWithPendingThreadMessages(scopeA), ["main"]);
          assert.isUndefined(yield* store.getThreadMail(scopeA, "a"));
          assert.strictEqual(
            (yield* store.describeThreads(scopeA, ["a"])).get("a")?.status,
            "stopped",
          );
          yield* mine(store, "a");
          const taken = yield* store.claimThreadMessages(scopeA, "mine-a");
          assert.deepStrictEqual(
            taken.map(({ body, payload }) => [body, payload]),
            [["Answer of run-a1", { outcome: "finished", branch: null, more: null }]],
          );
          // That run is not stopped, so a report it could not read wakes the thread again.
          yield* store.finishRun(scopeA, { runId: "mine-a", status: "failed" });
          assert.include(yield* store.listChatsWithPendingThreadMessages(scopeA), "a");
        }),
      );
    }),
  );

  it.effect("says once which threads were stopped along, also to a run that waited", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* start(store, "main", "first");
        yield* start(store, "a", "run-a");
        // It waits behind the task that is stopped, and goes next.
        yield* mine(store, "main");
        const { runs } = yield* store.stopThreads(scopeA, { chatId: "main", by: "person" });
        for (const { runId } of runs) yield* end(store, runId, "cancelled");
        assert.deepStrictEqual(yield* newsFor(store, "mine-main"), ["a"]);
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));
        yield* store.transitionRun(scopeA, { runId: "mine-main", to: "running" });
        yield* end(store, "mine-main");
        yield* startTestRun(store, scopeA, "main", "req-later", "Next", { runId: "later" });
        assert.deepStrictEqual(yield* newsFor(store, "later"), []);
      }),
    ),
  );

  it.effect("lets a run that is being stopped start and send nothing more", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* start(store, "a", "run-a");
        yield* store.stopThreads(scopeA, { chatId: "a", by: "person" });
        const started = yield* store
          .createChildChat(scopeA, { parentChatId: "a", chatId: "late", spawnedByRunId: "run-a" })
          .pipe(Effect.flip);
        assert.instanceOf(started, StudioInvalidInputError);
        assert.isUndefined(yield* store.getChat(scopeA, "late"));
        const sent = yield* store
          .addThreadMessage(scopeA, {
            fromChatId: "a",
            fromRunId: "run-a",
            toChatId: "a1",
            kind: "message",
            body: "Go on without me",
          })
          .pipe(Effect.flip);
        assert.instanceOf(sent, StudioInvalidTransitionError);
        // Nor does one that is over, which may have reported that all of it is done.
        yield* start(store, "main", "over");
        yield* end(store, "over");
        const late = yield* store
          .createChildChat(scopeA, { parentChatId: "main", spawnedByRunId: "over" })
          .pipe(Effect.flip);
        assert.instanceOf(late, StudioInvalidInputError);
      }),
    ),
  );

  const presses: ReadonlyArray<ReadonlyArray<readonly ["main" | "a", "person" | "thread"]>> = [
    [
      ["main", "person"],
      ["main", "person"],
    ],
    [
      ["a", "thread"],
      ["main", "person"],
    ],
    [
      ["a", "thread"],
      ["a", "person"],
    ],
    [
      ["main", "person"],
      ["a", "thread"],
    ],
    [
      ["a", "person"],
      ["main", "person"],
    ],
  ];
  it.effect.each(
    presses.flatMap((stops) =>
      (["at work", "at rest"] as const).map((how) => ({
        how,
        stops,
        name: stops.map((each) => each.join(" by ")).join(", then "),
      })),
    ),
  )("holds one report back per thread when stopped again as runs end, $how: $name", (args) =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        for (const chatId of chain) yield* start(store, chatId, `run-${chatId}`);
        // `a` only waits for the others then.
        if (args.how === "at rest") yield* end(store, "run-a");
        for (const [chatId, by] of args.stops) yield* stop(store, chatId, by);
        for (const { runId } of yield* store.listActiveRuns(scopeA)) {
          yield* end(store, runId, "cancelled");
        }
        for (const above of ["main", "a", "a1"]) {
          assert.lengthOf(yield* reportsTo(store, above), 1, above);
        }
        assert.deepStrictEqual(yield* store.listChatsWithPendingThreadMessages(scopeA), []);
        const last = (yield* store.listRuns(scopeA, "a")).at(-1);
        assert.strictEqual((yield* store.whoStopped(scopeA, last!.runId)).by, "person");
        assert.strictEqual(yield* openInside(store, "main"), 0);
      }),
    ),
  );

  it.effect("leaves the person's own Stop to be reported when an agent stops it after them", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* start(store, "main", "run-main");
        yield* start(store, "a", "run-a");
        yield* start(store, "a1", "run-a1");
        yield* stop(store, "a1", "person");
        yield* stop(store, "a", "person");
        const { stillReports } = yield* stop(store, "a", "thread");
        assert.isTrue(stillReports);
        yield* end(store, "run-a1", "cancelled");
        const [report] = yield* end(store, "run-a", "cancelled");
        assert.deepInclude(report, { toChatId: "main", state: "pending" });
        for (const runId of ["run-a", "run-a1"]) {
          assert.strictEqual((yield* store.whoStopped(scopeA, runId)).by, "person");
        }
      }),
    ),
  );

  it.effect("says nobody stopped a thread once the one that may have done it is deleted", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* store.createChat(scopeA, {
          chatId: "main",
          title: "Main",
          lastTarget: defaultTarget,
        });
        yield* start(store, "main", "run-main");
        yield* store.createChildChat(scopeA, {
          parentChatId: "main",
          chatId: "child",
          lastTarget: defaultTarget,
          spawnedByRunId: "run-main",
        });
        yield* start(store, "child", "run-child");
        yield* stop(store, "child", "thread");
        yield* end(store, "run-child", "cancelled");
        const by = store.whoStopped(scopeA, "run-child").pipe(Effect.map((who) => who.by));
        assert.strictEqual(yield* by, "thread");
        yield* store.deleteChat(scopeA, "main");
        assert.isNull(yield* by);
      }),
    ),
  );

  it.effect("names one no longer once it has gone on, or has more to read", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* store.createChat(scopeA, {
          chatId: "main",
          title: "Main",
          lastTarget: defaultTarget,
        });
        const children = ["stays", "goes-on", "waits", "has-mail", "took-back"];
        for (const chatId of children) {
          yield* store.createChildChat(scopeA, {
            parentChatId: "main",
            chatId,
            title: chatId,
            lastTarget: defaultTarget,
          });
          yield* start(store, chatId, `run-${chatId}`);
        }
        yield* stop(store, "main", "person");
        for (const chatId of children) {
          if (chatId !== "stays") yield* end(store, `run-${chatId}`, "cancelled");
        }
        yield* start(store, "goes-on", "more");
        yield* mine(store, "waits");
        yield* sendWork(store, "has-mail");
        yield* mine(store, "took-back");
        yield* end(store, "mine-took-back", "cancelled", { errorCode: "user_stop" });
        yield* startTestRun(store, scopeA, "main", "req-next", "And now?", { runId: "next" });
        assert.sameMembers(yield* newsFor(store, "next"), ["stays", "took-back"]);
      }),
    ),
  );

  it.effect("forgets a Stop that a deleted thread had gone on after", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* store.reparentChat(scopeA, "a1", "main");
        for (const chatId of ["a", "a1"]) yield* start(store, chatId, `run-${chatId}`);
        yield* stop(store, "main", "person");
        for (const chatId of ["a", "a1"]) yield* end(store, `run-${chatId}`, "cancelled");
        yield* start(store, "a", "goes-on");
        for (const chatId of ["a", "a1"]) yield* store.deleteChat(scopeA, chatId);
        yield* startTestRun(store, scopeA, "main", "req-next", "And now?", { runId: "next" });
        assert.deepStrictEqual(yield* newsFor(store, "next"), ["a1"]);
        assert.deepStrictEqual(
          (yield* reportsTo(store, "main"))
            .filter(([, , , state]) => state === "pending")
            .map(([from, outcome]) => [from, outcome]),
          [["a", "deleted"]],
        );
      }),
    ),
  );

  it.effect("goes along with a thread that is moved under another, which doesn't wait for it", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* store.createChat(scopeA, { chatId: "other", title: "Other" });
        for (const chatId of ["a", "a1"]) yield* start(store, chatId, `run-${chatId}`);
        yield* stop(store, "a", "person");
        for (const chatId of ["a", "a1"]) yield* end(store, `run-${chatId}`, "cancelled");
        const stoppedUnder = (chatId: string, runId: string) =>
          Effect.gen(function* () {
            yield* startTestRun(store, scopeA, chatId, `req-${runId}`, "And now?", { runId });
            const threads = yield* store.listHeldBackThreads(scopeA, runId);
            return threads.map((thread) => [thread.chatId, thread.by, thread.isNews]);
          });

        // Out, it still is what was stopped along with `a`, which has yet to hear of that.
        assert.deepStrictEqual((yield* store.reparentChat(scopeA, "a1", null)).reports, []);
        assert.deepStrictEqual(yield* stoppedUnder("a", "a-next"), [["a1", "person", true]]);
        const moved = yield* store.reparentChat(scopeA, "a1", "other");
        assert.deepStrictEqual(moved.reports, []);
        // Its Stop went along too: only the person's word there, or above it now, lets it start.
        assert.isTrue(yield* store.isHeldByStop(scopeA, "a1"));
        assert.deepStrictEqual(yield* stoppedUnder("other", "other-next"), [
          ["a1", "person", false],
        ]);
        assert.isFalse(yield* store.isHeldByStop(scopeA, "a1"));
        assert.deepStrictEqual(yield* store.listHeldBackThreads(scopeA, "a-next"), []);
        assert.strictEqual((yield* store.whoStopped(scopeA, "run-a1")).by, "person");
      }),
    ),
  );

  it.effect("is told once by a thread that was moved, also when its old parent is deleted", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* store.createChat(scopeA, { chatId: "other", title: "Other" });
        for (const chatId of ["a1", "a1x"]) yield* start(store, chatId, `run-${chatId}`);
        yield* store.reparentChat(scopeA, "a1x", "a");
        yield* end(store, "run-a1x");
        // Its parent reads of the one, and is gone before it reads of the other.
        yield* start(store, "a", "run-a");
        yield* end(store, "run-a1");
        for (const chatId of ["a1", "a1x"]) yield* store.reparentChat(scopeA, chatId, "other");
        yield* store.deleteChat(scopeA, "a");
        assert.deepStrictEqual(yield* store.saveDueReports(scopeA, "other"), []);
        const told = yield* reportsTo(store, "other");
        assert.deepStrictEqual(
          told.map(([from, outcome, , state]) => [from, outcome, state]),
          [
            ["a1x", "finished", "delivered"],
            ["a1", "finished", "cancelled"],
          ],
        );
      }),
    ),
  );

  it.effect.each([
    ["had read it", "delivered"],
    ["had yet to read it", "pending"],
    ["was stopped before it read it", "kept"],
    ["was stopped along with the thread", "held back"],
  ])("keeps what a moved thread told its old parent from the new one, when that %s", ([, how]) =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* store.createChat(scopeA, {
          chatId: "other",
          title: "Other",
          lastTarget: defaultTarget,
        });
        yield* start(store, "other", "run-other");
        yield* end(store, "run-other");
        yield* start(store, "a1", "run-a1");
        if (how === "held back") {
          yield* stop(store, "a", "thread");
          yield* end(store, "run-a1", "cancelled");
        } else {
          yield* end(store, "run-a1");
          if (how === "delivered") yield* start(store, "a", "run-a");
          if (how === "kept") yield* stop(store, "a", "person");
        }
        yield* store.reparentChat(scopeA, "a1", "other");
        yield* store.deleteChat(scopeA, "a");

        // It says that this was told, and is nobody's to read.
        assert.lengthOf(yield* reportsTo(store, "other"), 1);
        assert.deepStrictEqual(yield* store.saveDueReports(scopeA, "other"), []);
        assert.deepStrictEqual(yield* store.listPendingThreadMessages(scopeA, "other"), []);
        assert.notInclude(yield* store.listChatsWithPendingThreadMessages(scopeA), "other");
        const { status } = (yield* store.describeThreads(scopeA, ["other"])).get("other")!;
        assert.strictEqual(status, "done");
        yield* startTestRun(store, scopeA, "other", "req-next", "And now?", { runId: "next" });
        assert.deepStrictEqual(yield* store.claimThreadMessages(scopeA, "next"), []);

        // What it does from now on is told there, also after one more parent is gone.
        yield* store.createChat(scopeA, { chatId: "third", title: "Third" });
        yield* store.reparentChat(scopeA, "a1", "third");
        yield* store.deleteChat(scopeA, "other");
        assert.deepStrictEqual(yield* store.saveDueReports(scopeA, "third"), []);
        yield* startTestRun(store, scopeA, "a1", "req-more", "More", { runId: "more" });
        yield* store.transitionRun(scopeA, { runId: "more", to: "starting" });
        yield* store.transitionRun(scopeA, { runId: "more", to: "running" });
        assert.deepStrictEqual(
          (yield* end(store, "more")).map(({ toChatId, body }) => [toChatId, body]),
          [["third", "Answer of more"]],
        );
        assert.deepStrictEqual(yield* unread(store, "third"), ["Answer of more"]);
      }),
    ),
  );

  it.effect.each([
    ["is there still", false],
    ["is deleted", true],
  ])("gives a new parent the words that only the old one had, when that %s", ([, isDeleted]) =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* store.createChat(scopeA, { chatId: "other", title: "Other" });
        yield* start(store, "a1", "run-a1");
        yield* end(store, "run-a1");
        yield* store.reparentChat(scopeA, "a1", "other");
        if (isDeleted) yield* store.deleteChat(scopeA, "a");
        // Work that never began is news, and has no words of its own.
        const failToStart = (runId: string) =>
          start(store, "a1", runId, "queued").pipe(
            Effect.andThen(end(store, runId, "failed", { errorCode: "start_failed" })),
            Effect.map((reports) => reports.map(({ toChatId, body }) => [toChatId, body])),
          );
        assert.deepStrictEqual(yield* failToStart("first"), [["other", "Answer of run-a1"]]);
        assert.deepStrictEqual(yield* failToStart("second"), [
          ["other", "This thread ended without writing a report."],
        ]);
      }),
    ),
  );

  it.effect("doesn't name who stopped a thread once nothing says so, wherever it is moved", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* start(store, "a", "run-a");
        yield* store.createChildChat(scopeA, {
          parentChatId: "a",
          chatId: "child",
          title: "child",
          lastTarget: defaultTarget,
          spawnedByRunId: "run-a",
          brief: { body: "Work" },
        });
        yield* start(store, "child", "run-child");
        yield* stop(store, "child", "thread");
        yield* end(store, "run-child", "cancelled");
        const by = store.whoStopped(scopeA, "run-child").pipe(Effect.map((stopped) => stopped.by));
        assert.strictEqual(yield* by, "thread");
        yield* end(store, "run-a");
        yield* store.deleteChat(scopeA, "a");
        assert.isNull(yield* by);
        yield* store.reparentChat(scopeA, "child", "main");
        assert.isNull(yield* by);
      }),
    ),
  );

  it.effect("holds what is moved under a thread the person stopped, as it holds that one", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* start(store, "main", "run-main");
        yield* stop(store, "main", "person");
        yield* end(store, "run-main", "cancelled");
        for (const [chatId, parentChatId] of [
          ["own", undefined],
          ["inner", "own"],
        ] as const) {
          const chat = { chatId, title: chatId, lastTarget: defaultTarget };
          yield* parentChatId === undefined
            ? store.createChat(scopeA, chat)
            : store.createChildChat(scopeA, { ...chat, parentChatId });
        }
        yield* store.reparentChat(scopeA, "own", "main");
        for (const chatId of ["own", "inner"]) {
          assert.isTrue(yield* store.isHeldByStop(scopeA, chatId), chatId);
        }
        yield* store.notePersonSpoke(scopeA, "own");
        assert.isFalse(yield* store.isHeldByStop(scopeA, "inner"));
      }),
    ),
  );

  it.effect("tells a thread its parent stopped what was stopped along with it, and no other", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        for (const chatId of ["main", "a", "a1"]) yield* start(store, chatId, `run-${chatId}`);
        yield* stop(store, "a", "thread");
        yield* end(store, "run-a", "cancelled");
        yield* end(store, "run-a1", "cancelled");
        yield* start(store, "a", "next", "queued");
        const threads = yield* store.listHeldBackThreads(scopeA, "next");
        assert.deepStrictEqual(threads, [
          { chatId: "a1", title: "a1", by: "thread", isNews: true },
        ]);
        // The thread that stopped it knows, and must not wait for it either.
        yield* end(store, "run-main");
        yield* end(store, "next", "cancelled", { errorCode: "nothing_to_deliver" });
        yield* start(store, "main", "main-next", "queued");
        assert.deepStrictEqual(yield* store.listHeldBackThreads(scopeA, "main-next"), [
          { chatId: "a", title: "a", by: "thread", isNews: false },
        ]);
      }),
    ),
  );
});

/** `a` and `b` in main, and a message from `a` to `b` that is paused. */
const pauseOne = (store: StudioStoreService) =>
  Effect.gen(function* () {
    yield* store.createChat(scopeA, { chatId: "main", title: "Main", lastTarget: defaultTarget });
    for (const chatId of ["a", "b"]) {
      yield* store.createChildChat(scopeA, {
        parentChatId: "main",
        chatId,
        title: chatId,
        lastTarget: defaultTarget,
      });
    }
    const { roundsInTree, perRun } = studioTalkLimits;
    assert.isAbove(perRun, 1);
    for (let turn = 0; turn <= roundsInTree; turn += 1) {
      const runId = `turn-${turn}`;
      yield* startTestRun(store, scopeA, "a", `req-${runId}`, "", {
        runId,
        origin: "delegation",
      });
      yield* store.transitionRun(scopeA, { runId, to: "running" });
      const sent = yield* store.sendThreadMessage(scopeA, {
        id: `mail-${turn}`,
        fromRunId: runId,
        toChatId: "b",
        body: "Over to you",
        payload: null,
        inReplyTo: null,
      });
      assert.strictEqual(sent.kind, "sent");
      if (turn < roundsInTree) {
        yield* store.cancelPendingThreadMessages(scopeA, { toChatIds: ["b"] });
        yield* end(store, runId);
      }
    }
    const before = (yield* reportsTo(store, "main")).length;
    assert.deepStrictEqual(yield* end(store, `turn-${roundsInTree}`), []);
    const statusOf = (chatId: string) =>
      store
        .describeThreads(scopeA, [chatId])
        .pipe(Effect.map((threads) => threads.get(chatId)?.status));
    assert.strictEqual(yield* statusOf("a"), "waiting_for_person");
    assert.strictEqual(yield* openInside(store, "main"), 1);
    const [talk] = yield* store.listPausedTalks(scopeA);
    assert.isTrue(talk?.threads.some(({ chatId }) => chatId === "a"));
    return { before, statusOf };
  });

const sendTo = (store: StudioStoreService, fromRunId: string, toChatId: string) =>
  store.sendThreadMessage(scopeA, {
    id: `to-${toChatId}-${fromRunId}`,
    fromRunId,
    toChatId,
    body: "This too",
    payload: null,
    inReplyTo: null,
  });
const refuse = (store: StudioStoreService, chatId: string) =>
  store
    .refuseThreadMessages(scopeA, { chatId, mode: "full_access" })
    .pipe(Effect.map(({ refused }) => assert.lengthOf(refused, 1)));
const refusedNote = (sender: string) =>
  `[This thread never got what "${sender}" last wrote to it, and has done nothing for it`;

describe("a message refused as it is delivered, for its thread may do more by then", () => {
  it.effect.each(["completed", "failed"] as const)(
    "is told of once to its parent, which waits for a thread that had %s",
    (status) =>
      withStudioStore(makeTempRoot(), (store) =>
        Effect.gen(function* () {
          yield* makeChain(store);
          yield* start(store, "main", "asks");
          yield* start(store, "a", "first");
          yield* end(store, "first", status);
          yield* sendTo(store, "asks", "a");
          const now = store
            .describeThreads(scopeA, ["a"])
            .pipe(Effect.map((threads) => threads.get("a")?.status));
          assert.strictEqual(yield* now, "working");
          yield* refuse(store, "a");
          assert.strictEqual(yield* now, status === "completed" ? "done" : "failed");
          for (const count of [1, 0]) {
            assert.lengthOf(yield* store.saveDueReports(scopeA, "a"), count);
          }
          const [, again] = yield* reportsTo(store, "main");
          assert.strictEqual(again?.[1], status === "completed" ? "finished" : "failed");
          assert.include(again?.[2], refusedNote("Main"));
          assert.notInclude(again?.[2], "Answer of first");
        }),
      ),
  );

  it.effect("is told of with the next report, beside what the thread did instead", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeChain(store);
        yield* start(store, "main", "asks");
        yield* start(store, "a", "first");
        yield* sendTo(store, "asks", "a");
        yield* end(store, "first");
        yield* mine(store, "a");
        yield* refuse(store, "a");
        yield* store.transitionRun(scopeA, { runId: "mine-a", to: "running" });
        const [report] = yield* end(store, "mine-a");
        assert.include(report?.body, refusedNote("Main"));
        assert.include(report?.body, "Answer of mine-a");
        yield* start(store, "a", "later");
        assert.strictEqual((yield* end(store, "later"))[0]?.body, "Answer of later");
      }),
    ),
  );

  it.effect(
    "keeps its sender in another tree waiting no longer, and wakes nobody above its thread",
    () => {
      const root = makeTempRoot();
      return withStudioStore(root, (store) =>
        Effect.gen(function* () {
          yield* makeChain(store);
          yield* store.createChat(scopeA, { chatId: "other", title: "Other" });
          yield* store.createChildChat(scopeA, {
            parentChatId: "other",
            chatId: "b",
            title: "b",
            lastTarget: defaultTarget,
          });
          yield* start(store, "a", "first");
          yield* end(store, "first");
          yield* start(store, "b", "writes");
          yield* sendTo(store, "writes", "a");
          runStudioSqlForTests(
            root,
            scopeA,
            "UPDATE thread_messages SET state_reason = 'paused' WHERE id = 'to-a-writes'",
          );
          assert.deepStrictEqual(yield* end(store, "writes"), []);
          yield* tell(store, "a");
          yield* refuse(store, "a");
          yield* store.saveDueReports(scopeA, "b");
          assert.deepStrictEqual(
            (yield* reportsTo(store, "other")).map(([from, outcome, body]) => [
              from,
              outcome,
              body,
            ]),
            [["b", "finished", "Answer of writes"]],
          );
          yield* store.saveDueReports(scopeA, "a");
          // A message that was paused gave nobody work, so nothing is awaited there.
          assert.lengthOf(yield* reportsTo(store, "main"), 1);
        }),
      );
    },
  );
});

describe("a message that waits for the person's word", () => {
  const words: Readonly<
    Record<string, (store: StudioStoreService) => Effect.Effect<unknown, unknown>>
  > = {
    "they say keep going": (store) =>
      store.decideTalk(scopeA, { kind: "pair", chatIds: ["a", "b"], decision: "keep_going" }),
    "they say stop": (store) =>
      store.decideTalk(scopeA, { kind: "pair", chatIds: ["a", "b"], decision: "stop" }),
    "they settle the other thread": (store) =>
      store
        .updateChat(scopeA, { chatId: "b", status: "archived" })
        .pipe(Effect.andThen(store.releasePausedMessages(scopeA))),
    "they stop the other thread": (store) =>
      store.stopThreads(scopeA, { chatId: "b", by: "person" }),
    "they delete the other thread": (store) => store.deleteChat(scopeA, "b"),
  };
  it.effect.each(Object.entries(words))("keeps its sender from reporting until %s", ([, say]) =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        const { before, statusOf } = yield* pauseOne(store);
        yield* say(store);
        yield* store.saveDueReports(scopeA, "a");
        assert.strictEqual(yield* statusOf("a"), "done");
        const reports = (yield* reportsTo(store, "main")).filter(([from]) => from === "a");
        assert.lengthOf(reports, before + 1);
        assert.strictEqual(reports.at(-1)?.[1], "finished");
      }),
    ),
  );

  it.effect("ends with a Stop of its sender, and opens no thread that reported", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        const { before, statusOf } = yield* pauseOne(store);
        yield* stop(store, "a", "person");
        assert.strictEqual(yield* statusOf("a"), "stopped");
        assert.lengthOf(yield* reportsTo(store, "main"), before + 1);
        yield* start(store, "a", "later");
        yield* end(store, "later");
        // It told of that message's turn already, so it may tell of this one.
        assert.strictEqual(yield* statusOf("a"), "done");
        assert.lengthOf(yield* reportsTo(store, "main"), before + 2);
      }),
    ),
  );
});
