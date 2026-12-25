import { assert, describe, it } from "@effect/vitest";
import type { StudioRunStatus } from "@zeke/shared";
import { studioThreadInsideStaysMessage } from "@zeke/shared/studioState";
import { Effect } from "effect";
import { finalizeRunInStore } from "../src/main/studio/runnerEventCommitter.ts";
import { StudioStore, type StudioStoreService } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import {
  buildSingleChatSummary,
  buildStudioScopeData,
  makeStudioProjection,
} from "../src/main/studio/studioProjection.ts";
import { growStudioThreadForest } from "../src/renderer/lib/studioThreadTree.ts";
import type { StudioChangedEvent, StudioChatSummary } from "../src/studioIpc.ts";
import { makeStudioHarness, scopeA as serviceScope } from "./studioServiceTestHelpers.ts";
import {
  createTempRootTracker,
  runStudioSqlForTests,
  scopeA,
  startTestRun,
  withStudioStore,
} from "./studioStoreTestHelpers.ts";

/** What the window learns of a thread besides its chat: its last run, and what its mailbox holds. */

const makeTempRoot = createTempRootTracker();

const child = (
  store: StudioStoreService,
  parentChatId: string,
  chatId: string,
  scope: typeof scopeA = scopeA,
) => store.createChildChat(scope, { parentChatId, chatId, title: chatId });

const runTo = (store: StudioStoreService, chatId: string, status: StudioRunStatus) =>
  Effect.gen(function* () {
    const runId = `run-${chatId}`;
    yield* startTestRun(store, scopeA, chatId, `req-${runId}`, "Go", { runId });
    if (status === "queued") return;
    yield* store.transitionRun(scopeA, { runId, to: "running" });
    if (status !== "running") yield* store.transitionRun(scopeA, { runId, to: status });
  });

const ask = (store: StudioStoreService, fromChatId: string, toChatId: string | null) =>
  store.addThreadMessage(scopeA, {
    fromChatId,
    fromRunId: `run-${fromChatId}`,
    toChatId,
    kind: "question",
    body: "Which one?",
  });

/** The rows a list of scope patches brings up to date, by chat. */
const upsertsIn = (events: ReadonlyArray<StudioChangedEvent>) =>
  new Map(
    events
      .filter((event) => event.stream === "scope")
      .flatMap((event) => event.patches)
      .flatMap((patch): ReadonlyArray<readonly [string, StudioChatSummary]> =>
        patch.kind === "chat_upserted" ? [[patch.summary.chat.chatId, patch.summary]] : [],
      ),
  );

describe("a thread's mailbox, for its row", () => {
  it.effect("counts open questions to the person, and tells what else waits", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* store.createChat(scopeA, { chatId: "main" });
        yield* child(store, "main", "a");
        yield* child(store, "main", "b");
        yield* runTo(store, "a", "running");
        yield* runTo(store, "b", "running");
        assert.strictEqual((yield* store.listThreadMail(scopeA)).size, 0);

        const first = yield* ask(store, "a", null);
        yield* ask(store, "a", null);
        yield* ask(store, "b", "main");
        assert.deepStrictEqual(Object.fromEntries(yield* store.listThreadMail(scopeA)), {
          a: {
            questionsForPerson: 2,
            hasPending: false,
            awaitsThread: false,
            hasPausedMessage: false,
          },
          b: {
            questionsForPerson: 0,
            hasPending: false,
            awaitsThread: true,
            hasPausedMessage: false,
          },
          main: {
            questionsForPerson: 0,
            hasPending: true,
            awaitsThread: false,
            hasPausedMessage: false,
          },
        });

        yield* store.answerQuestionAsPerson(scopeA, { questionId: first.id, body: "This one" });
        // The answer now waits for the thread that asked.
        const mail = {
          questionsForPerson: 1,
          hasPending: true,
          awaitsThread: false,
          hasPausedMessage: false,
        };
        assert.deepStrictEqual(yield* store.getThreadMail(scopeA, "a"), mail);
        assert.deepStrictEqual((yield* store.listThreadMail(scopeA)).get("a"), mail);
        assert.isUndefined(yield* store.getThreadMail(scopeA, "missing"));
      }),
    ),
  );

  it.effect("gives a row the same whether read alone or with the whole list", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* store.createChat(scopeA, { chatId: "main" });
        for (const [chatId, status] of [
          ["done", "completed"],
          ["failed", "failed"],
          ["cut-off", "interrupted"],
          ["working", "running"],
        ] as const) {
          yield* child(store, "main", chatId);
          yield* runTo(store, chatId, status);
        }
        yield* child(store, "main", "new");
        yield* ask(store, "working", null);
        const { chats } = yield* buildStudioScopeData(store, scopeA);
        const statuses = Object.fromEntries(
          chats.map((summary) => [summary.chat.chatId, summary.lastRunStatus]),
        );
        assert.deepStrictEqual(statuses, {
          main: null,
          done: "completed",
          failed: "failed",
          "cut-off": "interrupted",
          working: "running",
          new: null,
        });
        for (const summary of chats) {
          assert.deepStrictEqual(
            yield* buildSingleChatSummary(store, scopeA, summary.chat.chatId),
            summary,
          );
        }
      }),
    ),
  );
});

const instantOf = (time: string) => `2026-01-05T${time}Z`;

describe("how long a thread worked", () => {
  it.effect(
    "adds up its ended runs, the same alone and in the list, without one a quit cut off",
    () =>
      withStudioStore(makeTempRoot(), (store) =>
        Effect.gen(function* () {
          yield* store.createChat(scopeA, { chatId: "main" });
          yield* child(store, "main", "none");
          const run = (
            runId: string,
            ...steps: ReadonlyArray<readonly [StudioRunStatus, string]>
          ) =>
            Effect.gen(function* () {
              yield* startTestRun(store, scopeA, "main", `req-${runId}`, "Go", { runId });
              for (const [to, at] of steps) yield* store.transitionRun(scopeA, { runId, to, at });
            });
          yield* run(
            "a",
            ["running", instantOf("09:00:00.000")],
            ["completed", instantOf("09:12:00.250")],
          );
          yield* run(
            "b",
            ["running", instantOf("10:00:00.000")],
            ["cancelled", instantOf("10:02:00.007")],
          );
          yield* run(
            "c",
            ["running", instantOf("11:00:00.000")],
            ["interrupted", instantOf("23:00:00.000")],
          );
          yield* run("d", ["running", instantOf("23:30:00.000")]);
          const { chats } = yield* buildStudioScopeData(store, scopeA);
          assert.deepStrictEqual(
            Object.fromEntries(chats.map(({ chat, workedMs }) => [chat.chatId, workedMs])),
            { main: 14 * 60_000 + 257, none: undefined },
          );
          for (const summary of chats) {
            assert.deepStrictEqual(
              yield* buildSingleChatSummary(store, scopeA, summary.chat.chatId),
              summary,
            );
          }
        }),
      ),
  );
});

describe("the window's counts and the store's", () => {
  it.effect("agree on every thread, in every state", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        const statuses = [
          "completed",
          "running",
          "failed",
          "completed",
          "interrupted",
          "completed",
          "cancelled",
          "queued",
          "completed",
          "waiting_approval",
          null,
        ] as const;
        yield* store.createChat(scopeA, { chatId: "t0" });
        // Each thread sits inside an earlier one, so there are wide and deep trees of every state.
        for (let index = 1; index < 60; index += 1) {
          const parent = `t${Math.floor(index / (1 + (index % 3)) - (index % 3 === 0 ? 1 : 0))}`;
          yield* child(store, parent, `t${index}`);
          const status = statuses[index % statuses.length] ?? null;
          if (status !== null) yield* runTo(store, `t${index}`, status);
        }
        // Asked the person, asked its parent, and has something to read.
        yield* ask(store, "t3", null);
        yield* ask(store, "t5", (yield* store.getChat(scopeA, "t5"))?.parentChatId ?? null);
        // One of them was interrupted, so it reads nothing until the person goes on.
        for (const toChatId of ["t8", "t15"]) {
          yield* store.addThreadMessage(scopeA, {
            fromChatId: null,
            toChatId,
            kind: "message",
            body: "Hi",
          });
        }

        // Stopped by the person, with a report from inside it to read.
        yield* store.stopThreads(scopeA, { chatId: "t1", by: "person" });
        yield* store.finishRun(scopeA, { runId: "run-t1", status: "cancelled" });
        yield* store.addThreadMessage(scopeA, {
          fromChatId: "t8",
          toChatId: "t1",
          kind: "report",
          body: "Done",
        });

        const { chats } = yield* buildStudioScopeData(store, scopeA);
        const { byId } = growStudioThreadForest(chats);
        const inStore = yield* store.countThreadsInside(
          scopeA,
          chats.map((summary) => summary.chat.chatId),
        );
        assert.strictEqual(byId.size, 60);
        assert.strictEqual(byId.get("t15")?.state, "interrupted");
        assert.strictEqual(byId.get("t1")?.state, "waiting");
        for (const [chatId, counts] of inStore) {
          assert.deepStrictEqual(byId.get(chatId)?.inside, counts, chatId);
        }
      }),
    ),
  );
});

describe("a change in one thread that reaches others", () => {
  it.effect("deleting a thread with thousands inside is one event, read in bulk", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const made = yield* studio.createChat({ title: "Main" });
        assert.isTrue(made.ok);
        if (!made.ok) return;
        const mainId = made.data.chatId;
        const count = 3_000;
        runStudioSqlForTests(
          harness.storageRoot,
          serviceScope,
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
           INSERT INTO chats (chat_id, title, status, draft_text, created_at, updated_at, parent_chat_id, root_chat_id)
           SELECT 'sub-' || i, 'Sub', 'active', '', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ?1, ?1
             FROM n`,
          mainId,
        );
        harness.changed.length = 0;
        harness.invalidated.length = 0;
        harness.storeReadCounts.getChat = 0;
        assert.isTrue((yield* studio.deleteChat(mainId)).ok);
        const events = harness.changed.filter((event) =>
          event.patches.some((patch) => patch.kind === "chat_upserted"),
        );
        assert.lengthOf(events, 1);
        assert.strictEqual(upsertsIn(events).size, count);
        assert.lengthOf(harness.invalidated, 0);
        assert.isBelow(harness.storeReadCounts.getChat, 20);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("a run that ends without answering hands its asker's row a question", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* store.createChat(scopeA, { chatId: "main" });
        yield* child(store, "main", "a");
        yield* runTo(store, "a", "completed");
        yield* ask(store, "a", "main");
        yield* startTestRun(store, scopeA, "main", "req-main", "Go", { runId: "run-main" });
        yield* store.claimThreadMessages(scopeA, "run-main");
        yield* store.transitionRun(scopeA, { runId: "run-main", to: "running" });

        const finalize = finalizeRunInStore(store, scopeA, {
          runId: "run-main",
          status: "completed",
          errorCode: null,
          errorMessage: null,
          finishedAt: new Date().toISOString(),
        });
        // Only the first of two tries learns what the end did; the rows must not depend on it.
        yield* finalize;
        const ended = yield* finalize;
        assert.strictEqual(ended.detail?.kind, "run_finished");
        const changed: Array<StudioChangedEvent> = [];
        const projection = makeStudioProjection({
          store,
          listener: {
            changed: (event) => Effect.sync(() => void changed.push(event)),
            invalidated: () => Effect.void,
          },
          getCurrentScope: () => scopeA,
          getVisibleChatId: () => null,
          isScopeOpen: () => true,
        });
        yield* projection.emitCommittedDetail(scopeA, "main", "run-main", ended.detail);
        const rows = upsertsIn(changed);
        assert.strictEqual(rows.get("a")?.mail?.questionsForPerson, 1);
        assert.strictEqual(rows.get("main")?.lastRunStatus, "completed");
      }),
    ),
  );

  it.effect("deleting or settling a thread brings the rows of the ones inside up to date", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const made = yield* studio.createChat({ title: "Main" });
        assert.isTrue(made.ok);
        if (!made.ok) return;
        const mainId = made.data.chatId;
        yield* child(store, mainId, "a", serviceScope);
        yield* child(store, "a", "a1", serviceScope);
        yield* startTestRun(store, serviceScope, "a1", "req-a1", "Go", { runId: "run-a1" });
        yield* store.transitionRun(serviceScope, { runId: "run-a1", to: "running" });
        yield* store.finishRun(serviceScope, { runId: "run-a1", status: "completed" });
        yield* store.addThreadMessage(serviceScope, {
          fromChatId: "a1",
          fromRunId: "run-a1",
          toChatId: "a",
          kind: "question",
          body: "Which one?",
        });

        // One inside another has no project of its own to move to.
        const project = yield* studio.createProject({ name: "Launch" });
        assert.isTrue(project.ok);
        if (!project.ok) return;
        const refused = yield* studio.moveChatToProject({
          chatId: "a",
          projectId: project.data.projectId,
        });
        assert.isFalse(refused.ok);
        if (!refused.ok) assert.strictEqual(refused.message, studioThreadInsideStaysMessage);

        harness.changed.length = 0;
        assert.isTrue((yield* studio.archiveChat("a")).ok);
        assert.strictEqual(upsertsIn(harness.changed).get("a1")?.mail?.questionsForPerson, 1);

        assert.isTrue((yield* studio.reopenChat("a")).ok);
        harness.changed.length = 0;
        assert.isTrue((yield* studio.deleteChat(mainId)).ok);
        const rows = upsertsIn(harness.changed);
        assert.isNull(rows.get("a")?.chat.parentChatId);
        assert.strictEqual(rows.get("a1")?.chat.rootChatId, "a");
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
