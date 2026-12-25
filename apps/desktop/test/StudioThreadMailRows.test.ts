import { assert, describe, it } from "@effect/vitest";
import type { StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import { afterEach } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { buildStudioScopeData } from "../src/main/studio/studioProjection.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunInput } from "../src/runner/HarnessAdapter.ts";
import type { StudioChatSummary } from "../src/studioIpc.ts";
import { cleanupTempDirs, makeBaseTarget, waitForEffect } from "./studioRunnerTestHelpers.ts";
import {
  makeStudioHarness,
  scopeA,
  type StudioServiceHarness,
} from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

/**
 * What the window shows of every thread stays what the database says, however
 * mail changed it: through the whole of Main, with the real store and mailbox
 * and an agent whose runs end only when the test says so.
 */
const makeAgent = () => {
  const inputs: Array<AdapterRunInput> = [];
  const endings = new Map<string, () => void>();
  const adapter = {
    ...makeFakeAdapter({ provider: "claude-code", generateTitle: null }),
    startRun: async (input: AdapterRunInput) => {
      inputs.push(input);
      input.emitter.emitStarted();
      input.emitter.emitPromptHandedOver();
      const done = new Promise<void>((resolve) => {
        endings.set(input.runId, () => {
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
  };
  return { adapter, inputs, finish: (runId: string) => endings.get(runId)?.() };
};

/** The rows as the window has them, from every scope patch so far. */
const rowsOf = (harness: StudioServiceHarness): ReadonlyMap<string, StudioChatSummary> => {
  const rows = new Map<string, StudioChatSummary>();
  for (const event of harness.changed) {
    if (event.stream !== "scope") continue;
    for (const patch of event.patches) {
      if (patch.kind === "chat_upserted") rows.set(patch.summary.chat.chatId, patch.summary);
      if (patch.kind === "chat_deleted") rows.delete(patch.chatId);
    }
  }
  return rows;
};

const setUp = <E>(
  work: (test: {
    readonly studio: Studio["Service"];
    readonly store: StudioStore["Service"];
    readonly agent: ReturnType<typeof makeAgent>;
    /** Starts a thread, inside another if told so, known to the window. */
    readonly thread: (chatId: string, parentChatId?: string) => Effect.Effect<void, unknown>;
    /** The person's message in a thread; answers its run once the agent has it. */
    readonly run: (chatId: string, clientRequestId?: string) => Effect.Effect<string, unknown>;
    readonly ask: (
      from: string,
      runId: string,
      to: string | null,
    ) => Effect.Effect<string, unknown>;
    readonly finish: (runId: string) => Effect.Effect<void, unknown>;
    /** Waits until the window's rows say what the database does, then answers their mail. */
    readonly mail: Effect.Effect<Readonly<Record<string, StudioChatSummary["mail"]>>, unknown>;
  }) => Effect.Effect<void, E>,
) =>
  Effect.gen(function* () {
    const agent = makeAgent();
    const harness = makeStudioHarness({
      adapters: () => [agent.adapter],
      mailboxDelays: { wakeMillis: 20, retryMillis: [20, 20] },
    });
    yield* Effect.gen(function* () {
      const studio = yield* Studio;
      const store = yield* StudioStore;
      const scope: StudioScope = scopeA;
      yield* studio.getSnapshot;
      const thread = (chatId: string, parentChatId?: string) =>
        Effect.gen(function* () {
          const input = {
            chatId,
            title: chatId,
            titleSource: "user",
            lastTarget: makeBaseTarget(),
          } as const;
          yield* parentChatId === undefined
            ? store.createChat(scope, input)
            : store.createChildChat(scope, { ...input, parentChatId });
          yield* studio.renameChat({ chatId, title: `Thread ${chatId}` });
        });
      const statusOf = (runId: string) =>
        store.getRun(scope, runId).pipe(Effect.map((found) => found?.status));
      const run = (chatId: string, clientRequestId = `req-${chatId}`) =>
        Effect.gen(function* () {
          const started = yield* studio.startRun({
            chatId,
            clientRequestId,
            prompt: "Go",
            target: makeBaseTarget(),
          });
          if (!started.ok) return yield* Effect.die(started.message);
          const { runId } = started.data.run;
          yield* waitForEffect(() => statusOf(runId).pipe(Effect.map((s) => s === "running")));
          return runId;
        });
      const finish = (runId: string) =>
        Effect.gen(function* () {
          agent.finish(runId);
          yield* waitForEffect(() => statusOf(runId).pipe(Effect.map((s) => s === "completed")));
        });
      const ask = (from: string, runId: string, to: string | null) =>
        studio.mailbox
          .send(scope, {
            fromChatId: from,
            fromRunId: runId,
            toChatId: to,
            kind: "question",
            body: "Which one?",
          })
          .pipe(Effect.map(({ id }) => id));
      const compare = Effect.gen(function* () {
        const { chats } = yield* buildStudioScopeData(store, scope);
        const rows = rowsOf(harness);
        return {
          shown: Object.fromEntries([...rows].map(([id, row]) => [id, row.mail])),
          stored: Object.fromEntries(chats.map((row) => [row.chat.chatId, row.mail])),
        };
      });
      const mail = Effect.gen(function* () {
        // What the window has must catch up by itself, without another change to push it.
        yield* waitForEffect(() =>
          compare.pipe(
            Effect.map(({ shown, stored }) => {
              const byId = (rows: typeof shown) =>
                JSON.stringify(
                  Object.entries(rows).toSorted(([one], [other]) => (one < other ? -1 : 1)),
                );
              return byId(shown) === byId(stored);
            }),
          ),
        );
        return (yield* compare).shown;
      });
      yield* work({ studio, store, agent, thread, run, ask, finish, mail });
    }).pipe(Effect.provide(harness.layer));
  });

const asksPerson = {
  questionsForPerson: 1,
  hasPending: false,
  awaitsThread: false,
  hasPausedMessage: false,
};
const awaitsThread = {
  questionsForPerson: 0,
  hasPending: false,
  awaitsThread: true,
  hasPausedMessage: false,
};
const pending = {
  questionsForPerson: 0,
  hasPending: true,
  awaitsThread: false,
  hasPausedMessage: false,
};

describe("the rows a change to the mailbox reaches", () => {
  it.live("saving, delivering and answering a question", () =>
    setUp(({ studio, thread, run, ask, finish, mail }) =>
      Effect.gen(function* () {
        yield* thread("main");
        yield* thread("a", "main");
        const mainRun = yield* run("main");
        const aRun = yield* run("a");
        // The one asked is busy, so the question waits for it.
        const question = yield* ask("a", aRun, "main");
        assert.deepStrictEqual(yield* mail, { main: pending, a: awaitsThread });
        yield* finish(aRun);
        yield* finish(mainRun);
        // Its next run takes the question.
        yield* waitForEffect(() => mail.pipe(Effect.map((rows) => rows["main"] === undefined)));
        assert.deepStrictEqual(yield* mail, { main: undefined, a: awaitsThread });

        yield* studio.mailbox.send(scopeA, {
          fromChatId: "main",
          toChatId: "a",
          kind: "answer",
          body: "This one",
          inReplyTo: question,
        });
        yield* waitForEffect(() => mail.pipe(Effect.map((rows) => rows["a"] === undefined)));
      }),
    ),
  );

  it.live("a run that ends without answering hands the question to the person", () =>
    setUp(({ agent, thread, run, ask, finish, mail }) =>
      Effect.gen(function* () {
        yield* thread("main");
        yield* thread("a", "main");
        const aRun = yield* run("a");
        yield* ask("a", aRun, "main");
        yield* finish(aRun);
        yield* waitForEffect(() => Effect.sync(() => agent.inputs.length === 2));
        yield* finish(agent.inputs[1]!.runId);
        assert.deepStrictEqual(yield* mail, { main: undefined, a: asksPerson });
      }),
    ),
  );

  it.live("the thread asked passing the question on hands it to the person", () =>
    setUp(({ studio, store, thread, run, ask, mail }) =>
      Effect.gen(function* () {
        yield* thread("main");
        yield* thread("a", "main");
        yield* run("main");
        const aRun = yield* run("a");
        const questionId = yield* ask("a", aRun, "main");
        assert.deepStrictEqual(yield* mail, { main: pending, a: awaitsThread });
        const handed = yield* store.handQuestionToPerson(scopeA, {
          questionId,
          askedChatId: "main",
        });
        yield* studio.mailbox.saved(scopeA, [handed]);
        assert.deepStrictEqual(yield* mail, { main: undefined, a: asksPerson });
      }),
    ),
  );

  it.live("an answer of the person's reaches the thread that asked", () =>
    setUp(({ studio, store, thread, run, ask, finish, mail }) =>
      Effect.gen(function* () {
        yield* thread("a");
        const aRun = yield* run("a");
        const question = yield* ask("a", aRun, null);
        assert.deepStrictEqual(yield* mail, { a: asksPerson });
        const answer = yield* store.answerQuestionAsPerson(scopeA, {
          questionId: question,
          body: "This one",
        });
        yield* studio.mailbox.saved(scopeA, [answer]);
        assert.deepStrictEqual(yield* mail, { a: pending });
        yield* finish(aRun);
      }),
    ),
  );

  it.live("stopping the thread that asked takes the question from the one asked", () =>
    setUp(({ studio, thread, run, ask, mail }) =>
      Effect.gen(function* () {
        yield* thread("main");
        yield* thread("a", "main");
        yield* run("main");
        const aRun = yield* run("a");
        yield* ask("a", aRun, "main");
        assert.deepStrictEqual((yield* mail)["main"], pending);
        yield* studio.cancelRun({ runId: aRun });
        yield* waitForEffect(() => mail.pipe(Effect.map((rows) => rows["main"] === undefined)));
        assert.deepStrictEqual(yield* mail, { main: undefined, a: undefined });
      }),
    ),
  );

  it.live("deleting the thread that asked does too, with a report of that instead", () =>
    setUp(({ studio, thread, run, ask, finish, mail }) =>
      Effect.gen(function* () {
        yield* thread("main");
        yield* thread("a", "main");
        yield* run("main");
        const aRun = yield* run("a");
        yield* ask("a", aRun, "main");
        yield* finish(aRun);
        assert.deepStrictEqual((yield* mail)["main"], pending);
        assert.isTrue((yield* studio.deleteChat("a")).ok);
        assert.deepStrictEqual(yield* mail, { main: pending });
      }),
    ),
  );

  it.live("the person going on in the thread that asked does too", () =>
    setUp(({ thread, run, ask, finish, mail }) =>
      Effect.gen(function* () {
        yield* thread("main");
        yield* thread("a", "main");
        yield* run("main");
        const aRun = yield* run("a");
        yield* ask("a", aRun, "main");
        yield* finish(aRun);
        assert.deepStrictEqual((yield* mail)["main"], pending);
        yield* run("a", "req-a-again");
        assert.deepStrictEqual(yield* mail, { main: undefined, a: undefined });
      }),
    ),
  );

  it.live("deleting or settling the thread asked hands the question to the person", () =>
    setUp(({ studio, thread, run, ask, finish, mail }) =>
      Effect.gen(function* () {
        for (const [asked, asker, leave] of [
          ["one", "one-a", studio.deleteChat],
          ["two", "two-a", studio.archiveChat],
        ] as const) {
          yield* thread(asked);
          yield* thread(asker, asked);
          yield* run(asked);
          const askerRun = yield* run(asker);
          yield* ask(asker, askerRun, asked);
          yield* finish(askerRun);
          assert.deepStrictEqual((yield* mail)[asker], awaitsThread);
          assert.isTrue((yield* leave(asked)).ok);
          assert.deepStrictEqual((yield* mail)[asker], asksPerson);
        }
      }),
    ),
  );
});
