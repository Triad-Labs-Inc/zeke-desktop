import { assert, describe, it } from "@effect/vitest";
import type { StudioRunStatus, StudioThreadCounts } from "@zeke/shared";
import {
  isThreadMessageFromPerson,
  studioThreadMessageBodyMaxLength,
  studioThreadMessagePayloadMaxLength,
} from "@zeke/shared/studioState";
import { Effect } from "effect";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  studioExpectedSchemaAt,
  studioMigrations,
} from "../src/main/studio/store/studioMigrations.ts";
import { makeThreadMessageOps } from "../src/main/studio/store/studioThreadMessageOps.ts";
import {
  makeThreadTalkOps,
  makeThreadTalkRules,
} from "../src/main/studio/store/studioThreadTalkOps.ts";
import { makeThreadOps, makeThreadTreeWrites } from "../src/main/studio/store/studioThreadOps.ts";
import {
  StudioInvalidInputError,
  StudioInvalidTransitionError,
  StudioNotFoundError,
  studioDbPath,
  studioSchemaVersion,
  type StudioStoreService,
} from "../src/main/studio/store/StudioStore.ts";
import {
  assertInvalidInput,
  createTempRootTracker,
  defaultTarget,
  scopeA,
  scopeB,
  startTestRun,
  withStudioStore,
} from "./studioStoreTestHelpers.ts";

const makeTempRoot = createTempRootTracker();
const legacyAt = "2026-01-01T00:00:00.000Z";
const at = (second: number): string => new Date(Date.UTC(2026, 0, 2, 0, 0, second)).toISOString();

const child = (store: StudioStoreService, parentChatId: string, chatId: string) =>
  store.createChildChat(scopeA, { parentChatId, chatId, title: chatId });

/** main > (a > (a1 > a1x), b), and `other` on its own. */
const makeTree = (store: StudioStoreService) =>
  Effect.gen(function* () {
    yield* store.createChat(scopeA, { chatId: "main", title: "Main" });
    yield* store.createChat(scopeA, { chatId: "other", title: "Other" });
    yield* child(store, "main", "a");
    yield* child(store, "main", "b");
    yield* child(store, "a", "a1");
    yield* child(store, "a1", "a1x");
  });

/** Starts a run in a thread and takes it to `status`. */
const runTo = (store: StudioStoreService, chatId: string, runId: string, status: StudioRunStatus) =>
  Effect.gen(function* () {
    yield* startTestRun(store, scopeA, chatId, `req-${runId}`, "Go", { runId });
    if (status === "queued") return;
    yield* store.transitionRun(scopeA, { runId, to: "starting" });
    if (status === "starting") return;
    yield* store.transitionRun(scopeA, { runId, to: "running" });
    if (status === "running") return;
    yield* store.transitionRun(scopeA, { runId, to: status });
  });

const rootsOf = (store: StudioStoreService) =>
  store
    .listChats(scopeA)
    .pipe(
      Effect.map((chats) =>
        Object.fromEntries(
          chats
            .toSorted((a, b) => (a.chatId < b.chatId ? -1 : 1))
            .map((chat) => [chat.chatId, [chat.parentChatId, chat.rootChatId]]),
        ),
      ),
    );

const ask = (
  store: StudioStoreService,
  fromChatId: string,
  fromRunId: string,
  toChatId: string | null,
  createdAt?: string,
) =>
  store.addThreadMessage(scopeA, {
    fromChatId,
    fromRunId,
    toChatId,
    kind: "question",
    body: "Which one?",
    ...(createdAt === undefined ? {} : { createdAt }),
  });

const targetOf = (model: string, permissionMode: "supervised" | "full_access") => ({
  ...defaultTarget,
  model,
  options: { ...defaultTarget.options, permissionMode },
});
const ids = (items: ReadonlyArray<{ readonly chatId: string }>) => items.map((c) => c.chatId);
const bodies = (items: ReadonlyArray<{ readonly body: string }>) => items.map((m) => m.body);
const counts = (some: Partial<StudioThreadCounts>): StudioThreadCounts => ({
  total: 0,
  open: (some.running ?? 0) + (some.queued ?? 0) + (some.waiting ?? 0) + (some.interrupted ?? 0),
  running: 0,
  queued: 0,
  waiting: 0,
  interrupted: 0,
  stopped: 0,
  finished: 0,
  ...some,
});

describe("StudioStore schema v10: threads inside threads", () => {
  it("checks a v9 database against v9's layout", () => {
    assert.notProperty(studioExpectedSchemaAt(9), "thread_messages");
    assert.notInclude(studioExpectedSchemaAt(9).chats ?? [], "parent_chat_id");
    assert.property(studioExpectedSchemaAt(10), "thread_messages");
    assert.includeMembers(
      [...(studioExpectedSchemaAt(10).chats ?? [])],
      [
        "parent_chat_id",
        "root_chat_id",
        "created_by",
        "spawned_by_run_id",
        "access",
        "reads_chat_id",
      ],
    );
  });

  it.effect("upgrades a v9 database with data; its chats become top-level, writing ones", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      const dbPath = studioDbPath(root, scopeA);
      mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
      const legacy = new DatabaseSync(dbPath);
      for (let index = 0; index < 9; index += 1) {
        studioMigrations[index]!(legacy, dbPath);
      }
      legacy.exec(`
        PRAGMA user_version = 9;
        INSERT INTO chats (chat_id, title, status, draft_text, created_at, updated_at)
        VALUES ('old', 'Old chat', 'active', 'draft', '${legacyAt}', '${legacyAt}'),
               ('settled', 'Settled chat', 'archived', '', '${legacyAt}', '${legacyAt}');
        INSERT INTO messages (message_id, chat_id, seq, run_id, role, content, created_at, updated_at)
        VALUES ('m1', 'old', 0, 'r1', 'user', 'Hello', '${legacyAt}', '${legacyAt}');
        INSERT INTO runs (run_id, chat_id, user_message_id, client_request_id, request_hash,
                          target_json, origin, status, created_at)
        VALUES ('r1', 'old', 'm1', 'req-1', 'hash',
                '{"providerInstanceId":"codex:default","provider":"codex","model":"m","options":{"permissionMode":"supervised"}}',
                'studio', 'completed', '${legacyAt}');
      `);
      legacy.close();

      yield* withStudioStore(root, (store) =>
        Effect.gen(function* () {
          yield* store.openScope(scopeA);
          for (const chatId of ["old", "settled"]) {
            const chat = yield* store.getChat(scopeA, chatId);
            assert.isNull(chat?.parentChatId);
            assert.isNull(chat?.rootChatId);
            assert.strictEqual(chat?.createdBy, "user");
            assert.isNull(chat?.spawnedByRunId);
            assert.strictEqual(chat?.access, "write");
            assert.isNull(chat?.readsChatId);
          }
          assert.strictEqual((yield* store.getChat(scopeA, "old"))?.draftText, "draft");
          assert.strictEqual((yield* store.listMessages(scopeA, "old"))[0]?.content, "Hello");
          // An old chat takes sub-threads like a new one.
          yield* store.createChildChat(scopeA, { parentChatId: "old", spawnedByRunId: "r1" });
          assert.strictEqual(
            (yield* store.countThreadsInside(scopeA, ["old"])).get("old")?.total,
            1,
          );
        }),
      );

      const inspect = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.strictEqual(
          inspect.prepare("PRAGMA user_version").get()?.user_version,
          studioSchemaVersion,
        );
        assert.lengthOf(inspect.prepare("PRAGMA foreign_key_check").all(), 0);
      } finally {
        inspect.close();
      }
    }),
  );
});

describe("StudioStore thread tree", () => {
  it.effect("starts sub-threads at any depth, and reads children, ancestors and the tree", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeTree(store);
        assert.deepStrictEqual(yield* rootsOf(store), {
          a: ["main", "main"],
          a1: ["a", "main"],
          a1x: ["a1", "main"],
          b: ["main", "main"],
          main: [null, null],
          other: [null, null],
        });
        assert.deepStrictEqual(ids(yield* store.listChatChildren(scopeA, "main")), ["a", "b"]);
        assert.deepStrictEqual(ids(yield* store.listChatAncestors(scopeA, "a1x")), [
          "a1",
          "a",
          "main",
        ]);
        assert.deepStrictEqual(yield* store.listChatAncestors(scopeA, "main"), []);
        assert.sameMembers(ids(yield* store.listChatDescendants(scopeA, "a")), ["a1", "a1x"]);
        for (const anyId of ["main", "a", "a1x"]) {
          const tree = ids(yield* store.listChatTree(scopeA, anyId));
          assert.strictEqual(tree[0], "main");
          assert.sameMembers(tree, ["main", "a", "b", "a1", "a1x"]);
        }
        assert.deepStrictEqual(ids(yield* store.listChatTree(scopeA, "other")), ["other"]);
        assert.deepStrictEqual(yield* store.listChatTree(scopeA, "missing"), []);
      }),
    ),
  );

  it.effect("saves who started a sub-thread, what it reads, its project, and its brief", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        const project = yield* store.createProject(scopeA, { name: "Launch" });
        yield* store.createChat(scopeA, {
          chatId: "main",
          title: "Main",
          projectId: project.projectId,
        });
        yield* startTestRun(store, scopeA, "main", "req-1", "Go", { runId: "run-1" });

        const builder = yield* store.createChildChat(scopeA, {
          parentChatId: "main",
          spawnedByRunId: "run-1",
          brief: { body: "Build it", payload: { repo: "app" } },
        });
        assert.strictEqual(builder.chat.projectId, project.projectId);
        assert.strictEqual(builder.chat.createdBy, "agent");
        assert.strictEqual(builder.chat.spawnedByRunId, "run-1");
        assert.strictEqual(builder.chat.access, "write");
        assert.deepInclude(builder.brief, {
          kind: "brief",
          state: "pending",
          body: "Build it",
          payload: { repo: "app" },
          fromChatId: "main",
          fromLabel: "Main",
          fromRunId: "run-1",
          toChatId: builder.chat.chatId,
        });

        const reviewer = yield* store.createChildChat(scopeA, {
          parentChatId: "main",
          projectId: null,
          access: "read_only",
          readsChatId: builder.chat.chatId,
        });
        assert.isNull(reviewer.chat.projectId);
        assert.isNull(reviewer.brief);
        assert.strictEqual(reviewer.chat.createdBy, "user");
        assert.strictEqual(reviewer.chat.access, "read_only");
        assert.strictEqual(reviewer.chat.readsChatId, builder.chat.chatId);

        // An agent can also start a thread of its own at the top.
        const separate = yield* store.createChat(scopeA, { spawnedByRunId: "run-1" });
        assert.strictEqual(separate.createdBy, "agent");
        assert.isNull(separate.parentChatId);

        // An archived project takes no new threads, so a sub-thread is in none.
        yield* store.archiveProject(scopeA, project.projectId);
        const late = yield* store.createChildChat(scopeA, { parentChatId: "main" });
        assert.isNull(late.chat.projectId);
      }),
    ),
  );

  it.effect("refuses a missing or deleted parent, another thread's run, and leaves nothing", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* store.createChat(scopeA, { chatId: "main" });
        yield* store.createChat(scopeA, { chatId: "other" });
        yield* store.createChat(scopeA, { chatId: "gone" });
        yield* store.deleteChat(scopeA, "gone");
        yield* startTestRun(store, scopeA, "other", "req-1", "Go", { runId: "run-other" });

        for (const [input, entity] of [
          [{ parentChatId: "missing" }, "chat"],
          [{ parentChatId: "gone" }, "chat"],
          [{ parentChatId: "main", readsChatId: "gone" }, "chat"],
          [{ parentChatId: "main", spawnedByRunId: "run-other" }, "run"],
          [{ parentChatId: "main", spawnedByRunId: "missing" }, "run"],
        ] as const) {
          const error = yield* store.createChildChat(scopeA, input).pipe(Effect.flip);
          assert.instanceOf(error, StudioNotFoundError);
          assert.strictEqual(error.entity, entity);
        }
        yield* assertInvalidInput(
          store.createChildChat(scopeA, { parentChatId: "main", chatId: "main" }),
          "chat",
          "parentChatId",
        );
        assert.lengthOf(yield* store.listChats(scopeA), 2);
      }),
    ),
  );

  it.effect("moves a thread with everything inside it, and refuses cycles", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeTree(store);
        const moved = yield* store.reparentChat(scopeA, "a", "other");
        assert.strictEqual(moved.chat.parentChatId, "other");
        assert.sameMembers(ids(moved.descendants), ["a1", "a1x"]);
        const underOther = {
          a: ["other", "other"],
          a1: ["a", "other"],
          a1x: ["a1", "other"],
          b: ["main", "main"],
          main: [null, null],
          other: [null, null],
        };
        assert.deepStrictEqual(yield* rootsOf(store), underOther);

        for (const parentId of ["a", "a1", "a1x"]) {
          const error = yield* store.reparentChat(scopeA, "a", parentId).pipe(Effect.flip);
          assert.instanceOf(error, StudioInvalidInputError);
          assert.strictEqual(error.reason, "cycle");
        }
        const missing = yield* store.reparentChat(scopeA, "a", "missing").pipe(Effect.flip);
        assert.instanceOf(missing, StudioNotFoundError);
        // The same place again changes nothing.
        assert.deepStrictEqual((yield* store.reparentChat(scopeA, "a", "other")).descendants, []);
        assert.deepStrictEqual(yield* rootsOf(store), underOther);

        yield* store.reparentChat(scopeA, "a1", null);
        assert.deepInclude(yield* rootsOf(store), {
          a: ["other", "other"],
          a1: [null, null],
          a1x: ["a1", "a1"],
        });
        // Its old parent can now go inside it.
        yield* store.reparentChat(scopeA, "a", "a1x");
        assert.deepStrictEqual(ids(yield* store.listChatAncestors(scopeA, "a")), ["a1x", "a1"]);
      }),
    ),
  );

  it.effect("deleting a parent makes its sub-threads top-level and keeps their work", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeTree(store);
        yield* runTo(store, "a", "run-a", "running");
        yield* store.createChildChat(scopeA, {
          chatId: "a2",
          parentChatId: "a",
          spawnedByRunId: "run-a",
          readsChatId: "a",
          access: "read_only",
        });
        yield* startTestRun(store, scopeA, "a1", "req-a1", "Work", {
          runId: "run-a1",
          origin: "delegation",
          parentRunId: "run-a",
        });
        for (const [toChatId, kind, body] of [
          ["main", "report", "Kept report"],
          ["main", "question", "Which one?"],
          ["a1", "brief", "Kept brief"],
          [null, "question", "Asked the person"],
        ] as const) {
          yield* store.addThreadMessage(scopeA, {
            fromChatId: "a",
            fromRunId: "run-a",
            toChatId,
            kind,
            body,
          });
        }
        yield* store.addThreadMessage(scopeA, {
          fromChatId: "main",
          toChatId: "a",
          kind: "message",
          body: "Goes with it",
        });

        const { movedChats } = yield* store.deleteChat(scopeA, "a");
        assert.sameMembers(ids(movedChats), ["a1", "a1x", "a2"]);
        assert.deepStrictEqual(yield* rootsOf(store), {
          a1: [null, null],
          a1x: ["a1", "a1"],
          a2: [null, null],
          b: ["main", "main"],
          main: [null, null],
          other: [null, null],
        });
        assert.strictEqual((yield* store.listMessages(scopeA, "a1"))[0]?.content, "Work");
        assert.isNull((yield* store.getRun(scopeA, "run-a1"))?.parentRunId);
        // A reviewer stays read-only, with nothing left to read.
        const reviewer = yield* store.getChat(scopeA, "a2");
        assert.strictEqual(reviewer?.access, "read_only");
        assert.strictEqual(reviewer?.createdBy, "agent");
        assert.isNull(reviewer?.readsChatId);
        assert.isNull(reviewer?.spawnedByRunId);

        const toMain = yield* store.listThreadMessages(scopeA, "main");
        assert.deepStrictEqual(
          toMain.map((m) => [m.body, m.state, m.fromChatId, m.fromLabel]),
          [
            ["Kept report", "pending", null, "a"],
            ["Which one?", "cancelled", null, "a"],
            // Its sender still shows what became of it.
            ["Goes with it", "cancelled", "main", "Main"],
          ],
        );
        assert.deepStrictEqual(bodies(yield* store.listPendingThreadMessages(scopeA, "a1")), [
          "Kept brief",
        ]);
        assert.deepStrictEqual(yield* store.listOpenQuestionsForPerson(scopeA), []);
      }),
    ),
  );

  it.effect("settling and moving to a project leave the threads inside where they are", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeTree(store);
        const project = yield* store.createProject(scopeA, { name: "Launch" });
        yield* store.moveChatToProject(scopeA, "main", project.projectId);
        assert.isNull((yield* store.getChat(scopeA, "a"))?.projectId);
        yield* store.moveChatToProject(scopeA, "a1", project.projectId);
        assert.strictEqual((yield* store.getChat(scopeA, "a1"))?.parentChatId, "a");

        yield* store.updateChat(scopeA, { chatId: "a", status: "archived" });
        assert.strictEqual((yield* store.getChat(scopeA, "a1"))?.status, "active");
        assert.strictEqual((yield* store.getChat(scopeA, "a1"))?.parentChatId, "a");

        // What is sent to a settled thread waits for it to be reopened.
        yield* store.addThreadMessage(scopeA, {
          fromChatId: "a1",
          toChatId: "a",
          kind: "report",
          body: "Done",
        });
        assert.deepStrictEqual(yield* store.listChatsWithPendingThreadMessages(scopeA), []);
        yield* store.reopenChat(scopeA, "a");
        assert.deepStrictEqual(yield* store.listChatsWithPendingThreadMessages(scopeA), ["a"]);
      }),
    ),
  );

  it.effect("keeps each workspace's threads and messages apart", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeTree(store);
        yield* store.createChat(scopeB, { chatId: "mine" });
        const sent = yield* store.addThreadMessage(scopeA, {
          fromChatId: "main",
          toChatId: "a",
          kind: "message",
          body: "Hi",
        });
        const refused = [
          yield* store.createChildChat(scopeB, { parentChatId: "main" }).pipe(Effect.flip),
          yield* store.reparentChat(scopeB, "mine", "main").pipe(Effect.flip),
          yield* store
            .addThreadMessage(scopeB, {
              fromChatId: "mine",
              toChatId: "a",
              kind: "message",
              body: "Hi",
            })
            .pipe(Effect.flip),
        ];
        for (const error of refused) {
          assert.instanceOf(error, StudioNotFoundError);
        }
        assert.isUndefined(yield* store.getThreadMessage(scopeB, sent.id));
        assert.deepStrictEqual(yield* store.listThreadMessages(scopeB, "a"), []);
        assert.deepStrictEqual(yield* store.listChatTree(scopeB, "main"), []);
        assert.strictEqual((yield* store.countThreadsInside(scopeB, ["main"])).size, 0);
        assert.deepStrictEqual(
          yield* store.cancelPendingThreadMessages(scopeB, { ids: [sent.id] }),
          [],
        );
      }),
    ),
  );
});

describe("StudioStore thread counts", () => {
  it.effect("counts what is inside any thread, at every depth, in one place each", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeTree(store);
        const inside = (chatIds: ReadonlyArray<string>) =>
          store.countThreadsInside(scopeA, chatIds).pipe(Effect.map((map) => [...map]));

        // Nothing ran yet.
        assert.deepStrictEqual(yield* inside(["main", "a", "other", "missing"]), [
          ["main", counts({ total: 4 })],
          ["a", counts({ total: 2 })],
          ["other", counts({})],
        ]);

        yield* runTo(store, "main", "run-main", "running");
        yield* runTo(store, "a", "run-a", "completed");
        yield* runTo(store, "a1", "run-a1", "completed");
        yield* runTo(store, "a1x", "run-a1x", "waiting_approval");
        yield* runTo(store, "b", "run-b", "running");
        // `a` and `a1` finished their own part, but not what is inside them.
        assert.deepStrictEqual(yield* inside(["main", "a", "a1x"]), [
          ["main", counts({ total: 4, running: 1, waiting: 1 })],
          ["a", counts({ total: 2, waiting: 1 })],
          ["a1x", counts({})],
        ]);

        yield* store.transitionRun(scopeA, { runId: "run-a1x", to: "running" });
        yield* startTestRun(store, scopeA, "a1x", "req-next", "Then this");
        assert.deepStrictEqual(yield* inside(["main"]), [
          ["main", counts({ total: 4, running: 2 })],
        ]);

        yield* store.transitionRun(scopeA, { runId: "run-b", to: "failed" });
        yield* store.transitionRun(scopeA, { runId: "run-a1x", to: "completed" });
        assert.deepStrictEqual(yield* inside(["main"]), [
          ["main", counts({ total: 4, queued: 1, stopped: 1 })],
        ]);

        const [next] = (yield* store.listRuns(scopeA, "a1x")).filter((r) => r.status === "queued");
        yield* store.transitionRun(scopeA, { runId: next!.runId, to: "running" });
        yield* store.finishRun(scopeA, { runId: next!.runId, status: "completed" });
        assert.deepStrictEqual(yield* inside(["main"]), [
          ["main", counts({ total: 4, finished: 3, stopped: 1 })],
        ]);

        // A settled thread is out of the counts; what is inside it is not.
        yield* store.updateChat(scopeA, { chatId: "a", status: "archived" });
        assert.deepStrictEqual(yield* inside(["main"]), [
          ["main", counts({ total: 3, finished: 2, stopped: 1 })],
        ]);
      }),
    ),
  );

  it.effect(
    "a completed thread is done over failed or cancelled ones, not an interrupted one",
    () =>
      withStudioStore(makeTempRoot(), (store) =>
        Effect.gen(function* () {
          for (const [end, expected] of [
            ["failed", counts({ total: 2, stopped: 1, finished: 1 })],
            ["cancelled", counts({ total: 2, stopped: 1, finished: 1 })],
            ["interrupted", counts({ total: 2, interrupted: 1 })],
          ] as const) {
            yield* store.createChat(scopeA, { chatId: `top-${end}` });
            yield* child(store, `top-${end}`, `parent-${end}`);
            yield* child(store, `parent-${end}`, `child-${end}`);
            yield* runTo(store, `parent-${end}`, `run-parent-${end}`, "completed");
            yield* runTo(store, `child-${end}`, `run-child-${end}`, end);
            const inside = yield* store.countThreadsInside(scopeA, [`top-${end}`]);
            assert.deepStrictEqual(inside.get(`top-${end}`), expected, end);
          }
        }),
      ),
  );

  it.effect("counts a question as waiting until it is answered or the person goes on", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeTree(store);
        yield* store.reparentChat(scopeA, "other", "b");
        const inB = () =>
          store.countThreadsInside(scopeA, ["b"]).pipe(Effect.map((map) => map.get("b")));
        for (const toChatId of ["b", null]) {
          const asked = `asked-${toChatId}`;
          yield* runTo(store, "other", asked, "running");
          const question = yield* ask(store, "other", asked, toChatId);
          yield* store.finishRun(scopeA, { runId: asked, status: "completed" });
          assert.deepStrictEqual(yield* inB(), counts({ total: 1, waiting: 1 }));

          // Something else wakes it; what it asked still waits after.
          const woken = `woken-${toChatId}`;
          yield* startTestRun(store, scopeA, "other", `req-${woken}`, "News", {
            runId: woken,
            origin: "delegation",
          });
          yield* store.transitionRun(scopeA, { runId: woken, to: "running" });
          assert.deepStrictEqual(yield* inB(), counts({ total: 1, running: 1 }));
          yield* store.finishRun(scopeA, { runId: woken, status: "completed" });
          assert.deepStrictEqual(yield* inB(), counts({ total: 1, waiting: 1 }));

          yield* store.answerQuestionAsPerson(scopeA, { questionId: question.id, body: "This" });
          // The answer waits to wake it.
          assert.deepStrictEqual(yield* inB(), counts({ total: 1, queued: 1 }));
          const answered = `answered-${toChatId}`;
          yield* startTestRun(store, scopeA, "other", `req-${answered}`, "Go", { runId: answered });
          yield* store.claimThreadMessages(scopeA, answered);
          yield* store.transitionRun(scopeA, { runId: answered, to: "running" });
          yield* store.finishRun(scopeA, { runId: answered, status: "completed" });
          assert.deepStrictEqual(yield* inB(), counts({ total: 1, finished: 1 }));
        }
      }),
    ),
  );

  it.effect("only a later run of the person's that starts goes past a question", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeTree(store);
        const start = (runId: string, extra?: Parameters<typeof startTestRun>[5]) =>
          startTestRun(store, scopeA, "a", `req-${runId}`, "Go on", { runId, ...extra });
        const isOpen = (id: string) =>
          store
            .getThreadMessage(scopeA, id)
            .pipe(Effect.map((question) => question?.state !== "cancelled"));
        yield* start("asking");
        yield* store.transitionRun(scopeA, { runId: "asking", to: "running" });
        // Written before the question, so it says nothing about it.
        yield* start("written-before");
        // A clock that jumped ahead changes nothing.
        const ahead = new Date(Date.now() + 86_400_000).toISOString();
        const toPerson = yield* ask(store, "a", "asking", null, ahead);
        const toMain = yield* ask(store, "a", "asking", "main", ahead);
        yield* store.finishRun(scopeA, { runId: "asking", status: "completed" });
        yield* store.transitionRun(scopeA, { runId: "written-before", to: "running" });
        yield* store.finishRun(scopeA, { runId: "written-before", status: "interrupted" });
        yield* start("continued", { recoveryOfRunId: "written-before" });
        yield* store.transitionRun(scopeA, { runId: "continued", to: "running" });
        yield* store.finishRun(scopeA, { runId: "continued", status: "completed" });
        yield* start("woken", { origin: "delegation" });
        yield* store.transitionRun(scopeA, { runId: "woken", to: "running" });
        yield* store.finishRun(scopeA, { runId: "woken", status: "completed" });
        yield* start("never-started");
        yield* store.finishRun(scopeA, { runId: "never-started", status: "failed" });
        yield* start("refused");
        yield* store.transitionRun(scopeA, { runId: "refused", to: "starting" });
        yield* store.finishRun(scopeA, {
          runId: "refused",
          status: "interrupted",
          neverReachedAgent: true,
        });
        assert.isTrue(yield* isOpen(toPerson.id));
        assert.deepStrictEqual(yield* store.listChatsWithPendingThreadMessages(scopeA), ["main"]);

        yield* start("went-on");
        assert.isTrue(yield* isOpen(toPerson.id));
        yield* store.transitionRun(scopeA, { runId: "went-on", to: "running" });
        assert.isFalse(yield* isOpen(toPerson.id));
        assert.isFalse(yield* isOpen(toMain.id));
        // Its parent is not woken for a question that is past.
        assert.deepStrictEqual(yield* store.listChatsWithPendingThreadMessages(scopeA), []);
        // What the same run asks is a new question.
        const next = yield* ask(store, "a", "went-on", null);
        yield* store.transitionRun(scopeA, { runId: "went-on", to: "waiting_approval" });
        yield* store.transitionRun(scopeA, { runId: "went-on", to: "running" });
        yield* store.finishRun(scopeA, { runId: "went-on", status: "completed" });
        assert.deepStrictEqual(yield* store.listOpenQuestionsForPerson(scopeA), [next]);
      }),
    ),
  );

  it.effect("reads, counts and moves a very deep chain", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        const depth = 300;
        yield* store.createChat(scopeA, { chatId: "t0" });
        for (let level = 1; level <= depth; level += 1) {
          yield* child(store, `t${level - 1}`, `t${level}`);
        }
        yield* runTo(store, `t${depth}`, "run-deep", "running");
        const chatIds = Array.from({ length: depth }, (_, level) => `t${level}`);
        const all = yield* store.countThreadsInside(scopeA, chatIds);
        assert.deepStrictEqual(all.get("t0"), counts({ total: depth, running: 1 }));
        assert.deepStrictEqual(all.get("t299"), counts({ total: 1, running: 1 }));
        assert.lengthOf(yield* store.listChatAncestors(scopeA, `t${depth}`), depth);
        yield* store.deleteChat(scopeA, "t0");
        const tree = yield* store.listChatTree(scopeA, `t${depth}`);
        assert.strictEqual(tree[0]?.chatId, "t1");
        assert.lengthOf(tree, depth);
      }),
    ),
  );
});

const sendTo = (store: StudioStoreService, toChatId: string) =>
  store.addThreadMessage(scopeA, { fromChatId: null, toChatId, kind: "message", body: "Hi" });

const send = (store: StudioStoreService, body: string, second: number, toChatId = "a") =>
  store.addThreadMessage(scopeA, {
    fromChatId: "main",
    toChatId,
    kind: "message",
    body,
    createdAt: at(second),
  });

describe("StudioStore thread mailbox", () => {
  it.effect("lists what waits oldest first, and gives each message to one run only", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeTree(store);
        yield* send(store, "second", 2);
        yield* send(store, "first", 1);
        yield* send(store, "third", 2);
        yield* send(store, "elsewhere", 0, "b");
        assert.deepStrictEqual(bodies(yield* store.listPendingThreadMessages(scopeA, "a")), [
          "first",
          "second",
          "third",
        ]);
        assert.deepStrictEqual(yield* store.listChatsWithPendingThreadMessages(scopeA), ["b", "a"]);

        yield* startTestRun(store, scopeA, "a", "req-1", "Go", { runId: "run-1" });
        yield* startTestRun(store, scopeA, "a", "req-2", "Go", { runId: "run-2" });
        const taken = yield* store.claimThreadMessages(scopeA, "run-1", at(5));
        assert.deepStrictEqual(bodies(taken), ["first", "second", "third"]);
        for (const message of taken) {
          assert.strictEqual(message.state, "delivered");
          assert.strictEqual(message.deliveredRunId, "run-1");
          assert.strictEqual(message.deliveredAt, at(5));
        }
        assert.deepStrictEqual(yield* store.claimThreadMessages(scopeA, "run-2"), []);
        // The same run asking again gets the same ones, and what came since.
        yield* send(store, "fourth", 6);
        assert.deepStrictEqual(bodies(yield* store.claimThreadMessages(scopeA, "run-1")), [
          "first",
          "second",
          "third",
          "fourth",
        ]);

        // A started run has its prompt already.
        yield* store.transitionRun(scopeA, { runId: "run-1", to: "starting" });
        yield* send(store, "late", 7);
        const refused = yield* store.claimThreadMessages(scopeA, "run-1").pipe(Effect.flip);
        assert.instanceOf(refused, StudioInvalidTransitionError);
        assert.strictEqual(refused.reason, "run_not_queued");
        assert.deepStrictEqual(bodies(yield* store.claimThreadMessages(scopeA, "run-2")), ["late"]);
      }),
    ),
  );

  it.effect("gives back what a run took in the transaction that ends it", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        for (const [name, reached, end, errorCode, neverReachedAgent, expected] of [
          ["failed-before", "queued", "failed", null, false, "pending"],
          ["interrupted-before", "queued", "interrupted", null, false, "pending"],
          ["stopped-before", "queued", "cancelled", "user_stop", false, "cancelled"],
          ["settled-before", "queued", "cancelled", "chat_archived", false, "pending"],
          ["disconnected-before", "queued", "cancelled", "provider_disconnected", false, "pending"],
          ["refused", "starting", "interrupted", null, true, "pending"],
          ["refused-stopped", "starting", "cancelled", "user_stop", true, "cancelled"],
          ["refused-settled", "starting", "cancelled", "chat_archived", true, "pending"],
          // The runner gives no reason when it confirms a stop.
          ["stopping", "cancelling", "cancelled", null, true, "cancelled"],
          ["maybe-read", "starting", "interrupted", null, false, "delivered"],
          ["read", "running", "failed", null, false, "delivered"],
          ["done", "running", "completed", null, true, "delivered"],
        ] as const) {
          yield* store.createChat(scopeA, { chatId: name });
          const sent = yield* sendTo(store, name);
          yield* startTestRun(store, scopeA, name, `req-${name}`, "Go", { runId: name });
          yield* store.claimThreadMessages(scopeA, name);
          if (reached !== "queued") {
            yield* store.transitionRun(scopeA, { runId: name, to: reached });
          }
          const { returnedThreadMessages, run } = yield* store.finishRun(scopeA, {
            runId: name,
            status: end,
            errorCode,
            neverReachedAgent,
          });
          assert.strictEqual(run.errorCode, name === "stopping" ? "user_stop" : errorCode);
          assert.strictEqual(run.startedAt === null, expected !== "delivered", name);
          const after = yield* store.getThreadMessage(scopeA, sent.id);
          assert.strictEqual(after?.state, expected, name);
          assert.strictEqual(after?.deliveredRunId, expected === "delivered" ? name : null);
          assert.deepStrictEqual(returnedThreadMessages, expected === "delivered" ? [] : [after!]);
        }
      }),
    ),
  );

  it.effect("keeps what an agent answered as read, whatever the caller says", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* store.createChat(scopeA, { chatId: "read" });
        const sent = yield* sendTo(store, "read");
        yield* startTestRun(store, scopeA, "read", "req-read", "Go", { runId: "read" });
        yield* store.claimThreadMessages(scopeA, "read");
        yield* store.transitionRun(scopeA, { runId: "read", to: "running" });
        const { returnedThreadMessages } = yield* store.finishRun(scopeA, {
          runId: "read",
          status: "failed",
          assistantContent: "I read it",
          neverReachedAgent: true,
        });
        assert.deepStrictEqual(returnedThreadMessages, []);
        const after = yield* store.getThreadMessage(scopeA, sent.id);
        assert.strictEqual(after?.state, "delivered");
      }),
    ),
  );

  it.effect("leaves out of a repeated claim what was cancelled since the first", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        const question = yield* askParent(store);
        const other = yield* sendTo(store, "a");
        assert.lengthOf(yield* claimFor(store, "a", "run-a"), 2);
        yield* store.cancelPendingThreadMessages(scopeA, { ids: [question.id] });
        const again = yield* store.claimThreadMessages(scopeA, "run-a");
        assert.deepStrictEqual(
          again.map(({ id }) => id),
          [other.id],
        );
      }),
    ),
  );

  it.effect("after a restart, delivers again only what no agent can have read", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      // What each run had reached, and how it had ended, when the app went.
      const cases = [
        { chatId: "queued", at: "queued", end: null, expected: "pending" },
        { chatId: "quit", at: "queued", end: "interrupted", expected: "pending" },
        { chatId: "failed", at: "queued", end: "failed", expected: "pending" },
        { chatId: "stopped", at: "queued", end: "cancelled", expected: "cancelled" },
        { chatId: "settled", at: "queued", end: "cancelled", expected: "pending" },
        { chatId: "starting", at: "starting", end: null, expected: "delivered" },
        { chatId: "running", at: "running", end: null, expected: "delivered" },
        { chatId: "completed", at: "running", end: "completed", expected: "delivered" },
      ] as const;
      yield* withStudioStore(root, (store) =>
        Effect.gen(function* () {
          yield* store.createChat(scopeA, { chatId: "main", title: "Main" });
          for (const { chatId, at: reached } of cases) {
            yield* child(store, "main", chatId);
            yield* store.addThreadMessage(scopeA, {
              id: `to-${chatId}`,
              fromChatId: "main",
              toChatId: chatId,
              kind: "brief",
              body: chatId,
            });
            yield* startTestRun(store, scopeA, chatId, `req-${chatId}`, "Go", { runId: chatId });
            yield* store.claimThreadMessages(scopeA, chatId);
            if (reached !== "queued") {
              yield* store.transitionRun(scopeA, { runId: chatId, to: reached });
            }
          }
        }),
      );
      // Ended without `finishRun`, which would have settled its messages itself.
      const raw = new DatabaseSync(studioDbPath(root, scopeA));
      for (const { chatId, end } of cases) {
        if (end !== null) {
          raw
            .prepare("UPDATE runs SET status = ?, error_code = ? WHERE run_id = ?")
            .run(end, chatId === "stopped" ? "user_stop" : `was_${chatId}`, chatId);
        }
      }
      raw.close();

      yield* withStudioStore(root, (store) =>
        Effect.gen(function* () {
          const report = yield* store.openScope(scopeA);
          assert.sameMembers([...report.interruptedRunIds], ["queued", "starting", "running"]);
          assert.sameMembers(
            [...report.releasedThreadMessageIds],
            ["to-queued", "to-quit", "to-failed", "to-settled"],
          );
          assert.deepStrictEqual(report.cancelledThreadMessageIds, ["to-stopped"]);
          for (const { chatId, expected } of cases) {
            const message = yield* store.getThreadMessage(scopeA, `to-${chatId}`);
            assert.strictEqual(message?.state, expected, chatId);
            assert.strictEqual(message?.deliveredRunId, expected === "delivered" ? chatId : null);
          }
          // The next run takes it, once.
          yield* startTestRun(store, scopeA, "queued", "req-again", "Go", { runId: "again" });
          assert.deepStrictEqual(bodies(yield* store.claimThreadMessages(scopeA, "again")), [
            "queued",
          ]);
        }),
      );
      yield* withStudioStore(root, (store) =>
        Effect.gen(function* () {
          const report = yield* store.openScope(scopeA);
          assert.deepStrictEqual([...report.releasedThreadMessageIds], ["to-queued"]);
        }),
      );
    }),
  );

  it.effect("saves a report with the run's end, or neither", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeTree(store);
        yield* runTo(store, "a1", "run-1", "running");
        // The assistant message's id is taken, so the end cannot be saved.
        const taken = yield* store.appendUserMessage(scopeA, { chatId: "a1", content: "x" });
        yield* store
          .finishRun(scopeA, {
            runId: "run-1",
            status: "completed",
            assistantContent: "Done",
            assistantMessageId: taken.messageId,
            report: { body: "Done" },
          })
          .pipe(Effect.flip);
        assert.strictEqual((yield* store.getRun(scopeA, "run-1"))?.status, "running");
        assert.deepStrictEqual(yield* store.listPendingThreadMessages(scopeA, "a"), []);

        const finished = yield* store.finishRun(scopeA, {
          runId: "run-1",
          status: "completed",
          assistantContent: "Done",
          report: { body: "Done", payload: { files: 2 } },
          at: at(9),
        });
        assert.deepInclude(finished.report, {
          kind: "report",
          state: "pending",
          fromChatId: "a1",
          fromLabel: "a1",
          fromRunId: "run-1",
          toChatId: "a",
          payload: { files: 2 },
          createdAt: at(9),
        });
        assert.deepStrictEqual(yield* store.listPendingThreadMessages(scopeA, "a"), [
          finished.report!,
        ]);

        // A thread that lost its parent while it worked has nobody to tell.
        yield* runTo(store, "a1", "run-2", "running");
        yield* store.deleteChat(scopeA, "a");
        const alone = yield* store.finishRun(scopeA, {
          runId: "run-2",
          status: "completed",
          report: { body: "Done" },
        });
        assert.strictEqual(alone.run.status, "completed");
        assert.isNull(alone.report);
      }),
    ),
  );

  it.effect("ends a run whatever its report holds", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeTree(store);
        const reportOf = (runId: string, report: { body: string; payload?: unknown }) =>
          Effect.gen(function* () {
            yield* runTo(store, "a", runId, "running");
            const finished = yield* store.finishRun(scopeA, {
              runId,
              status: "completed",
              report,
            });
            assert.strictEqual(finished.run.status, "completed");
            return finished.report!;
          });
        const long = yield* reportOf("long", { body: "x".repeat(200_000) });
        assert.lengthOf(long.body, studioThreadMessageBodyMaxLength);
        assert.match(
          long.body,
          /x\n\n\[Shortened by Zeke: 150\d{3} more characters were left out\.\]$/,
        );
        assert.match((yield* reportOf("blank", { body: "  \n" })).body, /without writing a report/);
        const circular: Record<string, unknown> = {};
        circular["self"] = circular;
        for (const [runId, payload] of [
          ["circular", circular],
          ["huge", "x".repeat(studioThreadMessagePayloadMaxLength)],
        ] as const) {
          const report = yield* reportOf(runId, { body: "Done", payload });
          assert.isNull(report.payload);
          assert.match(report.body, /^\[Its details could not be saved with it\.\]\n\nDone$/);
        }
      }),
    ),
  );

  it.effect("refuses blank and oversized messages, one to itself, and a wrong sender", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeTree(store);
        yield* runTo(store, "b", "run-b", "running");
        const message = { fromChatId: "a", toChatId: "main", kind: "message", body: "Hi" } as const;
        const tooLong = "x".repeat(studioThreadMessageBodyMaxLength + 1);
        const tooMuch = "x".repeat(studioThreadMessagePayloadMaxLength);
        for (const [input, field, reason] of [
          [{ ...message, body: " \n" }, "body", "empty_body"],
          [{ ...message, body: tooLong }, "body", "body_too_long"],
          [{ ...message, payload: tooMuch }, "payload", "payload_too_large"],
          [{ ...message, toChatId: "a" }, "toChatId", "same_thread"],
          [{ ...message, toChatId: null }, "toChatId", "only_questions_go_to_the_person"],
          [{ ...message, kind: "question" }, "fromRunId", "question_needs_run"],
        ] as const) {
          const error = yield* store.addThreadMessage(scopeA, input).pipe(Effect.flip);
          assert.instanceOf(error, StudioInvalidInputError);
          assert.deepStrictEqual([error.field, error.reason], [field, reason]);
        }
        const notItsRun = yield* store
          .addThreadMessage(scopeA, { ...message, fromRunId: "run-b" })
          .pipe(Effect.flip);
        assert.instanceOf(notItsRun, StudioNotFoundError);
        assert.deepStrictEqual(yield* store.listThreadMessages(scopeA, "a"), []);
        const report = { ...message, kind: "report", body: tooLong } as const;
        assert.match((yield* store.addThreadMessage(scopeA, report)).body, /Shortened by Zeke/);
      }),
    ),
  );

  it.effect("takes one answer for a question, from whoever was asked or the person", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeTree(store);
        yield* runTo(store, "a", "run-a", "running");
        const question = yield* ask(store, "a", "run-a", "main");
        const answer = (fromChatId: string, toChatId: string, inReplyTo: string | null) =>
          store.addThreadMessage(scopeA, {
            fromChatId,
            toChatId,
            kind: "answer",
            body: "The first",
            inReplyTo,
          });
        yield* assertInvalidInput(answer("main", "a", null), "thread_message", "inReplyTo");
        yield* assertInvalidInput(answer("main", "b", question.id), "thread_message", "inReplyTo");
        yield* assertInvalidInput(answer("b", "a", question.id), "thread_message", "fromChatId");
        assert.instanceOf(
          yield* answer("main", "a", "missing").pipe(Effect.flip),
          StudioNotFoundError,
        );
        yield* answer("main", "a", question.id);
        // Answered before the asked thread read it, so it need not wake for it.
        assert.deepStrictEqual(yield* store.listPendingThreadMessages(scopeA, "main"), []);
        const again = yield* store
          .answerQuestionAsPerson(scopeA, { questionId: question.id, body: "The second" })
          .pipe(Effect.flip);
        assert.instanceOf(again, StudioInvalidTransitionError);
        assert.strictEqual(again.reason, "already_answered");
      }),
    ),
  );

  it.effect("asks the person, lists what is open by thread, tree or all, and answers once", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeTree(store);
        for (const chatId of ["a1", "b", "other"]) {
          yield* runTo(store, chatId, `run-${chatId}`, "running");
        }
        // Before any run the person starts, so nothing here counts as going on without answering.
        const fromOther = yield* ask(store, "other", "run-other", null);
        const fromB = yield* ask(store, "b", "run-b", null);
        const fromA1 = yield* ask(store, "a1", "run-a1", null);
        yield* ask(store, "a1", "run-a1", "a");
        const open = (filter?: { chatId: string } | { treeOf: string }) =>
          store.listOpenQuestionsForPerson(scopeA, filter);
        assert.deepStrictEqual(yield* open(), [fromOther, fromB, fromA1]);
        assert.deepStrictEqual(yield* open({ chatId: "a1" }), [fromA1]);
        assert.deepStrictEqual(yield* open({ chatId: "main" }), []);
        for (const treeOf of ["main", "a1x"]) {
          assert.deepStrictEqual(yield* open({ treeOf }), [fromB, fromA1]);
        }
        assert.deepStrictEqual(yield* open({ treeOf: "missing" }), []);

        // No agent may answer what the person was asked.
        yield* assertInvalidInput(
          store.addThreadMessage(scopeA, {
            fromChatId: "main",
            toChatId: "b",
            kind: "answer",
            body: "Me",
            inReplyTo: fromB.id,
          }),
          "thread_message",
          "fromChatId",
        );
        const give = (body: string) =>
          store.answerQuestionAsPerson(scopeA, {
            questionId: fromB.id,
            body,
            payload: { pick: 1 },
          });
        const saved = yield* give("The first");
        assert.deepInclude(saved, {
          kind: "answer",
          state: "pending",
          fromChatId: null,
          toChatId: "b",
          inReplyTo: fromB.id,
          payload: { pick: 1 },
        });
        const again = yield* give("The second").pipe(Effect.flip);
        assert.instanceOf(again, StudioInvalidTransitionError);
        assert.strictEqual(again.reason, "already_answered");
        assert.strictEqual((yield* store.getThreadMessage(scopeA, fromB.id))?.state, "delivered");
        assert.deepStrictEqual(bodies(yield* store.listPendingThreadMessages(scopeA, "b")), [
          "The first",
        ]);
        assert.deepStrictEqual(yield* open(), [fromOther, fromA1]);

        yield* store.cancelPendingThreadMessages(scopeA, { ids: [fromOther.id] });
        const late = yield* store
          .answerQuestionAsPerson(scopeA, { questionId: fromOther.id, body: "Late" })
          .pipe(Effect.flip);
        assert.instanceOf(late, StudioInvalidTransitionError);
        assert.strictEqual(late.reason, "question_cancelled");
        const unknown = yield* store
          .answerQuestionAsPerson(scopeB, { questionId: fromA1.id, body: "Mine" })
          .pipe(Effect.flip);
        assert.instanceOf(unknown, StudioNotFoundError);

        yield* store.updateChat(scopeA, { chatId: "a1", status: "archived" });
        assert.deepStrictEqual(yield* open(), []);
      }),
    ),
  );

  it.effect("keeps a question the person went past when the thread it was for is deleted", () =>
    Effect.gen(function* () {
      // Unread by the parent, and read by it.
      for (const isRead of [false, true]) {
        for (const reachedAgent of [false, true]) {
          yield* withStudioStore(makeTempRoot(), (store) =>
            Effect.gen(function* () {
              const question = yield* askParent(store);
              if (isRead) {
                yield* startTestRun(store, scopeA, "a", "req-a", "", {
                  runId: "run-a",
                  origin: "delegation",
                });
                yield* store.claimThreadMessages(scopeA, "run-a");
                yield* store.transitionRun(scopeA, { runId: "run-a", to: "running" });
              }
              yield* runTo(store, "a1", "go-on", "running");
              const deleted = yield* store.deleteChat(scopeA, "a");
              assert.deepStrictEqual(deleted.questionsForPerson, []);

              // Closed, it asks nobody anything, and can't be answered.
              const closed = yield* store.getThreadMessage(scopeA, question.id);
              assert.deepInclude(closed, {
                toChatId: null,
                state: "cancelled",
                deliveredRunId: null,
                deliveredAt: null,
              });
              const assertQuiet = Effect.gen(function* () {
                assert.deepStrictEqual(yield* store.listOpenQuestionsForPerson(scopeA), []);
                assert.notInclude(yield* store.listChatsWithPendingThreadMessages(scopeA), "a");
                const refused = yield* store
                  .answerQuestionAsPerson(scopeA, { questionId: question.id, body: "Late" })
                  .pipe(Effect.flip);
                assert.instanceOf(refused, StudioInvalidTransitionError);
              });
              yield* assertQuiet;

              const ended = yield* store.finishRun(scopeA, {
                runId: "go-on",
                status: "interrupted",
                ...(reachedAgent ? {} : { neverReachedAgent: true }),
              });
              if (reachedAgent) {
                assert.deepStrictEqual(ended.questionsForPerson, []);
                yield* assertQuiet;
              } else {
                assert.deepStrictEqual(
                  ended.questionsForPerson.map((m) => m.id),
                  [question.id],
                );
                yield* assertPersonAsked(store, question.id);
              }
              yield* store.deleteChat(scopeA, "a1");
              assert.isUndefined(yield* store.getThreadMessage(scopeA, question.id));
            }),
          );
        }
      }
    }),
  );

  it.effect("the person gets what a deleted or former parent never answered", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeTree(store);
        yield* child(store, "a", "a2");
        for (const chatId of ["a1", "a2"]) {
          yield* runTo(store, chatId, `run-${chatId}`, "running");
        }
        const answered = yield* ask(store, "a1", "run-a1", "a");
        yield* store.answerQuestionAsPerson(scopeA, { questionId: answered.id, body: "Yes" });
        const read = yield* ask(store, "a1", "run-a1", "a");
        yield* startTestRun(store, scopeA, "a", "req-a", "Go", { runId: "run-a" });
        yield* store.claimThreadMessages(scopeA, "run-a");
        const unread = yield* ask(store, "a2", "run-a2", "a");
        for (const chatId of ["a1", "a2"]) {
          yield* store.finishRun(scopeA, { runId: `run-${chatId}`, status: "completed" });
        }

        const moved = yield* store.reparentChat(scopeA, "a2", "b");
        assert.deepStrictEqual(
          moved.questionsForPerson.map((m) => [m.id, m.toChatId, m.state]),
          [[unread.id, null, "pending"]],
        );
        const deleted = yield* store.deleteChat(scopeA, "a");
        assert.deepStrictEqual(
          deleted.questionsForPerson.map((m) => [m.id, m.toChatId, m.state, m.deliveredRunId]),
          [[read.id, null, "pending", null]],
        );
        assert.isUndefined(yield* store.getThreadMessage(scopeA, answered.id));

        // The thread still waits, and can still be answered.
        yield* store.reparentChat(scopeA, "a1", "other");
        const [brief] = yield* store.listPendingThreadMessages(scopeA, "a1");
        yield* store.cancelPendingThreadMessages(scopeA, { ids: [brief!.id] });
        assert.deepStrictEqual(
          (yield* store.countThreadsInside(scopeA, ["other"])).get("other"),
          counts({ total: 2, waiting: 1 }),
        );
        yield* store.answerQuestionAsPerson(scopeA, { questionId: read.id, body: "That one" });
        assert.deepStrictEqual(bodies(yield* store.listPendingThreadMessages(scopeA, "a1")), [
          "That one",
        ]);
      }),
    ),
  );

  it.effect("keeps instants in one form, so whole seconds sort before their fractions", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* store.createChat(scopeA, { chatId: "main", createdAt: "2026-01-02T00:00:00Z" });
        assert.strictEqual(
          (yield* store.getChat(scopeA, "main"))?.createdAt,
          "2026-01-02T00:00:00.000Z",
        );
        for (const [body, createdAt] of [
          ["half", "2026-01-02T00:00:00.5Z"],
          ["whole", "2026-01-02T00:00:00Z"],
          ["next", "2026-01-02T00:00:01Z"],
        ] as const) {
          yield* store.addThreadMessage(scopeA, {
            fromChatId: null,
            toChatId: "main",
            kind: "message",
            body,
            createdAt,
          });
        }
        yield* startTestRun(store, scopeA, "main", "req-1", "Go", {
          runId: "run-1",
          createdAt: "2026-01-02T00:00:02Z",
        });
        assert.strictEqual(
          (yield* store.getRun(scopeA, "run-1"))?.createdAt,
          "2026-01-02T00:00:02.000Z",
        );
        const taken = yield* store.claimThreadMessages(scopeA, "run-1", "2026-01-02T00:00:03Z");
        assert.deepStrictEqual(bodies(taken), ["whole", "half", "next"]);
        assert.strictEqual(taken[0]?.deliveredAt, "2026-01-02T00:00:03.000Z");
      }),
    ),
  );

  it.effect("gives a run the oldest that fit, and leaves the rest waiting", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeTree(store);
        yield* send(store, "1".repeat(50), 1);
        yield* send(store, "2".repeat(6), 2);
        yield* send(store, "3".repeat(6), 3);
        yield* send(store, "4", 4);
        yield* startTestRun(store, scopeA, "a", "req-1", "Go", { runId: "run-1" });
        const limit = { maxCount: 3, maxChars: 20, maxCharsEach: 10 };
        const claim = (runId: string) =>
          store.claimThreadMessages(scopeA, runId, undefined, limit).pipe(Effect.map(bodies));
        // The first counts as 10 and the second as 6; the third would be over, so the fourth waits too.
        assert.deepStrictEqual(yield* claim("run-1"), ["1".repeat(50), "222222"]);
        assert.deepStrictEqual(yield* claim("run-1"), ["1".repeat(50), "222222"]);
        assert.deepStrictEqual(bodies(yield* store.listPendingThreadMessages(scopeA, "a")), [
          "333333",
          "4",
        ]);
        yield* startTestRun(store, scopeA, "a", "req-2", "Go", { runId: "run-2" });
        const tiny = { maxCount: 1, maxChars: 1, maxCharsEach: 10 };
        assert.deepStrictEqual(
          bodies(yield* store.claimThreadMessages(scopeA, "run-2", undefined, tiny)),
          ["333333"],
        );
        assert.deepStrictEqual(
          (yield* store.listDeliveredThreadMessages(scopeA, "a")).map((m) => m.deliveredRunId),
          ["run-1", "run-1", "run-2"],
        );
      }),
    ),
  );

  it.effect("gives back the model and access that stand when a message is taken back", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        const made = targetOf("made", "supervised");
        yield* store.createChat(scopeA, { chatId: "chat", title: "Chat", lastTarget: made });
        const sent = (runId: string) =>
          store.startRun(scopeA, {
            chatId: "chat",
            runId,
            clientRequestId: runId,
            prompt: "Go",
            target: targetOf(runId, "full_access"),
          });
        const takeBack = (runId: string) =>
          store.finishRun(scopeA, { runId, status: "cancelled", errorCode: "user_stop" });
        const current = store.getChat(scopeA, "chat").pipe(Effect.map((chat) => chat?.lastTarget));

        // In any order, what stood before the first of them.
        for (const runId of ["one", "two"]) yield* sent(runId);
        yield* takeBack("one");
        assert.deepStrictEqual(yield* current, targetOf("two", "full_access"));
        yield* takeBack("two");
        assert.deepStrictEqual(yield* current, made);

        // One that stands counts as it is now, not as it was sent.
        yield* sent("stands");
        yield* sent("back");
        const narrowed = targetOf("stands", "supervised");
        yield* store.updateRunTarget(scopeA, "stands", narrowed);
        yield* takeBack("back");
        assert.deepStrictEqual(yield* current, narrowed);
        assert.deepStrictEqual(yield* store.getMadeWithTarget(scopeA, "chat"), made);
      }),
    ),
  );

  it.effect("tells the person's messages from those of a thread deleted since", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeTree(store);
        yield* store.createChat(scopeA, { chatId: "untitled", title: " " });
        const add = (fromChatId: string | null, fromLabel?: string) =>
          store.addThreadMessage(scopeA, {
            fromChatId,
            toChatId: "a",
            kind: "message",
            body: "Hi",
            ...(fromLabel === undefined ? {} : { fromLabel }),
          });
        yield* add("untitled");
        yield* add("untitled", "");
        yield* add(null);
        yield* add(null, "Main");
        yield* store.deleteChat(scopeA, "untitled");
        const saved = yield* store.listPendingThreadMessages(scopeA, "a");
        assert.deepStrictEqual(
          saved.map((message) => [message.fromChatId, isThreadMessageFromPerson(message)]),
          [
            [null, false],
            [null, false],
            [null, true],
            [null, true],
          ],
        );
      }),
    ),
  );

  it.effect("cancels only what still waits, and lists a thread's messages both ways", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeTree(store);
        yield* send(store, "read", 1);
        yield* startTestRun(store, scopeA, "a", "req-1", "Go", { runId: "run-1" });
        yield* store.claimThreadMessages(scopeA, "run-1");
        yield* send(store, "to a", 2);
        const toB = yield* send(store, "to b", 3, "b");
        const keep = yield* send(store, "to b too", 4, "b");
        yield* store.addThreadMessage(scopeA, {
          fromChatId: "a",
          toChatId: "main",
          kind: "message",
          body: "from a",
          createdAt: at(5),
        });

        assert.deepStrictEqual(
          bodies(yield* store.cancelPendingThreadMessages(scopeA, { ids: [toB.id] })),
          ["to b"],
        );
        const cancelled = yield* store.cancelPendingThreadMessages(scopeA, {
          toChatIds: ["a", "a1"],
        });
        assert.deepStrictEqual(bodies(cancelled), ["to a"]);
        assert.strictEqual(cancelled[0]?.state, "cancelled");
        assert.deepStrictEqual(yield* store.listPendingThreadMessages(scopeA, "b"), [keep]);

        const listed = yield* store.listThreadMessages(scopeA, "a");
        assert.deepStrictEqual(
          listed.map((m) => [m.body, m.state]),
          [
            ["read", "delivered"],
            ["to a", "cancelled"],
            ["from a", "pending"],
          ],
        );
        assert.deepStrictEqual(bodies(yield* store.listThreadMessages(scopeA, "a", { limit: 2 })), [
          "to a",
          "from a",
        ]);
      }),
    ),
  );
});

const unused = (): never => {
  throw new Error("Only the statements are read here.");
};

/** `a1` has asked its parent `a` and ended its turn. */
const askParent = (store: StudioStoreService) =>
  Effect.gen(function* () {
    yield* makeTree(store);
    yield* runTo(store, "a1", "run-a1", "running");
    const question = yield* ask(store, "a1", "run-a1", "a");
    yield* store.finishRun(scopeA, { runId: "run-a1", status: "completed" });
    return question;
  });
const claimFor = (store: StudioStoreService, chatId: string, runId: string) =>
  startTestRun(store, scopeA, chatId, `req-${runId}`, "", { runId, origin: "delegation" }).pipe(
    Effect.andThen(store.claimThreadMessages(scopeA, runId)),
  );
/** The question waits for the person, who can answer it, and the thread counts as waiting. */
const assertPersonAsked = (store: StudioStoreService, questionId: string) =>
  Effect.gen(function* () {
    const [question, ...others] = yield* store.listOpenQuestionsForPerson(scopeA);
    assert.deepStrictEqual(others, []);
    assert.deepInclude(question, {
      id: questionId,
      toChatId: null,
      state: "pending",
      deliveredRunId: null,
      deliveredAt: null,
    });
    assert.deepStrictEqual(yield* store.listPendingThreadMessages(scopeA, "a"), []);
    const saved = yield* store.answerQuestionAsPerson(scopeA, { questionId, body: "This one" });
    assert.strictEqual(saved.toChatId, "a1");
  });

type Setup = (store: StudioStoreService, questionId: string) => Effect.Effect<unknown, unknown>;

const answerAsPerson = (store: StudioStoreService, questionId: string) =>
  store.answerQuestionAsPerson(scopeA, { questionId, body: "Yes" });

const stopRuns = (store: StudioStoreService) =>
  Effect.gen(function* () {
    for (const run of yield* store.listActiveRuns(scopeA)) {
      const stop = { runId: run.runId, status: "cancelled", errorCode: "user_stop" } as const;
      yield* store.finishRun(scopeA, stop);
    }
  });

const cancelTreeMail = (store: StudioStoreService) =>
  store.cancelPendingThreadMessages(scopeA, { toChatIds: ["main", "a", "b", "a1", "a1x"] });

const assertAnsweredInHistory = (store: StudioStoreService) =>
  Effect.gen(function* () {
    const history = yield* store.listThreadMessages(scopeA, "a");
    assert.deepStrictEqual(
      history.map((m) => [m.kind, m.state, m.fromChatId, m.fromLabel, m.toChatId]),
      [["question", "delivered", null, "a1", "a"]],
    );
    assert.deepStrictEqual(yield* store.listOpenQuestionsForPerson(scopeA), []);
    assert.deepStrictEqual(yield* store.listPendingThreadMessages(scopeA, "a"), []);
  });

describe("StudioStore questions nobody else will answer", () => {
  it.effect("the asked thread is stopped before it read the question", () =>
    Effect.gen(function* () {
      const stops = [
        // Its queued run is cancelled.
        (store: StudioStoreService) =>
          Effect.gen(function* () {
            yield* sendTo(store, "a");
            yield* claimFor(store, "a", "run-a");
            const ended = yield* store.finishRun(scopeA, {
              runId: "run-a",
              status: "cancelled",
              errorCode: "user_stop",
            });
            assert.deepStrictEqual(
              ended.returnedThreadMessages.map((m) => [m.kind, m.state, m.toChatId]),
              [
                ["question", "pending", null],
                ["message", "cancelled", "a"],
              ],
            );
            assert.lengthOf(ended.questionsForPerson, 1);
          }),
        // What waits for it is cancelled.
        (store: StudioStoreService) =>
          Effect.gen(function* () {
            yield* sendTo(store, "a");
            const changed = yield* store.cancelPendingThreadMessages(scopeA, { toChatIds: ["a"] });
            assert.deepStrictEqual(
              changed.map((m) => [m.kind, m.state, m.toChatId]),
              [
                ["question", "pending", null],
                ["message", "cancelled", "a"],
              ],
            );
          }),
      ];
      for (const stop of stops) {
        yield* withStudioStore(makeTempRoot(), (store) =>
          Effect.gen(function* () {
            const question = yield* askParent(store);
            yield* stop(store);
            const inA = yield* store.countThreadsInside(scopeA, ["a"]);
            assert.deepStrictEqual(inA.get("a"), counts({ total: 2, waiting: 1 }));
            yield* assertPersonAsked(store, question.id);
          }),
        );
      }
    }),
  );

  it.effect("stopping a whole tree leaves none of its questions open", () =>
    Effect.gen(function* () {
      const setups: Record<string, Setup> = {
        "waits for its parent": () => Effect.void,
        "claimed by its parent": (store) => claimFor(store, "a", "run-a"),
        "read by its parent": (store) =>
          claimFor(store, "a", "run-a").pipe(
            Effect.andThen(store.transitionRun(scopeA, { runId: "run-a", to: "running" })),
          ),
        "for the person": (store, questionId) =>
          store.handQuestionToPerson(scopeA, { questionId, askedChatId: "a" }),
        "answered but unread": answerAsPerson,
        "answer claimed by its queued run": (store, questionId) =>
          answerAsPerson(store, questionId).pipe(
            Effect.andThen(claimFor(store, "a1", "run-answer")),
          ),
      };
      for (const [name, setUp] of Object.entries(setups)) {
        for (const runsFirst of [true, false]) {
          yield* withStudioStore(makeTempRoot(), (store) =>
            Effect.gen(function* () {
              const question = yield* askParent(store);
              yield* setUp(store, question.id);
              if (runsFirst) yield* stopRuns(store);
              yield* cancelTreeMail(store);
              if (!runsFirst) yield* stopRuns(store);
              const after = yield* store.getThreadMessage(scopeA, question.id);
              assert.strictEqual(after?.state, "cancelled", name);
              assert.deepStrictEqual(yield* store.listOpenQuestionsForPerson(scopeA), [], name);
              const inside = yield* store.countThreadsInside(scopeA, ["main"]);
              assert.strictEqual(inside.get("main")?.open, 0, name);
            }),
          );
        }
      }
    }),
  );

  it.effect("keeps a question whose answer was read when its thread is stopped later", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        const question = yield* askParent(store);
        yield* store.answerQuestionAsPerson(scopeA, { questionId: question.id, body: "Yes" });
        yield* claimFor(store, "a1", "run-answer");
        yield* store.transitionRun(scopeA, { runId: "run-answer", to: "running" });
        const changed = yield* store.cancelPendingThreadMessages(scopeA, { toChatIds: ["a1"] });
        assert.deepStrictEqual(changed, []);
        const after = yield* store.getThreadMessage(scopeA, question.id);
        assert.strictEqual(after?.state, "delivered");
      }),
    ),
  );

  it.effect("an answered question stays in the parent's history when its asker is deleted", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (store) =>
        Effect.gen(function* () {
          const question = yield* askParent(store);
          yield* claimFor(store, "a", "run-a");
          yield* store.transitionRun(scopeA, { runId: "run-a", to: "running" });
          yield* store.addThreadMessage(scopeA, {
            fromChatId: "a",
            toChatId: "a1",
            kind: "answer",
            body: "Yes",
            inReplyTo: question.id,
          });
          yield* store.deleteChat(scopeA, "a1");
          const ended = yield* store.finishRun(scopeA, { runId: "run-a", status: "completed" });
          assert.deepStrictEqual(ended.questionsForPerson, []);
          yield* assertAnsweredInHistory(store);
        }),
      );
      yield* withStudioStore(root, (store) =>
        Effect.gen(function* () {
          const report = yield* store.openScope(scopeA);
          assert.deepStrictEqual(report.questionForPersonIds, []);
          yield* assertAnsweredInHistory(store);
          yield* store.updateChat(scopeA, { chatId: "a", status: "archived" });
          yield* assertAnsweredInHistory(store);
        }),
      );
    }),
  );

  it.effect("opens a question again when the person's message never reached the agent", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        const toParent = yield* askParent(store);
        yield* startTestRun(store, scopeA, "a1", "req-more", "", {
          runId: "more",
          origin: "delegation",
        });
        const toPerson = yield* ask(store, "a1", "more", null);
        yield* store.transitionRun(scopeA, { runId: "more", to: "running" });
        yield* store.finishRun(scopeA, { runId: "more", status: "completed" });
        const goOn = (runId: string) =>
          Effect.gen(function* () {
            yield* startTestRun(store, scopeA, "a1", `req-${runId}`, "Go on", { runId });
            yield* store.transitionRun(scopeA, { runId, to: "running" });
            assert.strictEqual(
              (yield* store.getThreadMessage(scopeA, toPerson.id))?.state,
              "cancelled",
            );
          });
        const fail = (runId: string) =>
          store.finishRun(scopeA, { runId, status: "interrupted", neverReachedAgent: true });

        yield* goOn("first");
        const first = yield* fail("first");
        assert.deepStrictEqual(first.reopenedQuestions, [toParent, toPerson]);
        assert.deepStrictEqual(first.questionsForPerson, [toPerson]);
        assert.deepStrictEqual(yield* store.listOpenQuestionsForPerson(scopeA), [toPerson]);
        assert.deepStrictEqual(yield* store.listPendingThreadMessages(scopeA, "a"), [toParent]);

        // Its parent was settled in the meantime, so the person is asked.
        yield* goOn("second");
        yield* store.updateChat(scopeA, { chatId: "a", status: "archived" });
        const second = yield* fail("second");
        assert.deepStrictEqual(
          second.questionsForPerson.map((m) => [m.id, m.toChatId, m.state]),
          [
            [toParent.id, null, "pending"],
            [toPerson.id, null, "pending"],
          ],
        );

        // One cancelled on purpose in the meantime stays so, and a run that got there closes both.
        yield* goOn("third");
        yield* store.cancelPendingThreadMessages(scopeA, { ids: [toPerson.id] });
        assert.lengthOf((yield* fail("third")).reopenedQuestions, 1);
        yield* startTestRun(store, scopeA, "a1", "req-last", "Go on", { runId: "last" });
        yield* store.transitionRun(scopeA, { runId: "last", to: "running" });
        const last = yield* store.finishRun(scopeA, { runId: "last", status: "failed" });
        assert.deepStrictEqual(last.reopenedQuestions, []);
        assert.deepStrictEqual(yield* store.listOpenQuestionsForPerson(scopeA), []);
      }),
    ),
  );

  it.effect("remembers a stop when the runner dies while it stops", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeTree(store);
        for (const [chatId, status, errorCode] of [
          ["a", "interrupted", "runner_crashed"],
          ["b", "failed", null],
          ["a1", "completed", null],
        ] as const) {
          const runId = `run-${chatId}`;
          yield* runTo(store, chatId, runId, "running");
          yield* ask(store, chatId, runId, null);
          yield* store.transitionRun(scopeA, { runId, to: "cancelling" });
          const { run } = yield* store.finishRun(scopeA, { runId, status, errorCode });
          const isStopped = status !== "completed";
          assert.strictEqual(run.status, status);
          assert.strictEqual(run.errorCode, isStopped ? "user_stop" : null);
          assert.lengthOf(
            yield* store.listOpenQuestionsForPerson(scopeA, { chatId }),
            isStopped ? 0 : 1,
          );
        }
      }),
    ),
  );

  it.effect("the startup report calls a cancelled question cancelled", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (store) =>
        Effect.gen(function* () {
          yield* makeTree(store);
          yield* runTo(store, "a1", "run-a1", "running");
          yield* store.addThreadMessage(scopeA, {
            id: "asked",
            fromChatId: "a1",
            fromRunId: "run-a1",
            toChatId: "a",
            kind: "question",
            body: "Which one?",
          });
          yield* claimFor(store, "a", "run-a");
          yield* store.transitionRun(scopeA, { runId: "run-a1", to: "cancelling" });
        }),
      );
      yield* withStudioStore(root, (store) =>
        Effect.gen(function* () {
          const report = yield* store.openScope(scopeA);
          assert.deepStrictEqual(report.releasedThreadMessageIds, []);
          assert.deepStrictEqual(report.questionForPersonIds, []);
          assert.deepStrictEqual(report.cancelledThreadMessageIds, ["asked"]);
          assert.strictEqual((yield* store.getThreadMessage(scopeA, "asked"))?.state, "cancelled");
        }),
      );
    }),
  );

  it.effect("cancels it when the thread that asked is stopped too, or by its id", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        const question = yield* askParent(store);
        const both = yield* store.cancelPendingThreadMessages(scopeA, { toChatIds: ["a", "a1"] });
        assert.deepStrictEqual(
          both.map((m) => [m.id, m.state]),
          [[question.id, "cancelled"]],
        );
        yield* runTo(store, "a1", "run-again", "running");
        const read = yield* ask(store, "a1", "run-again", "a");
        yield* claimFor(store, "a", "run-a");
        yield* store.transitionRun(scopeA, { runId: "run-a", to: "running" });
        yield* store.cancelPendingThreadMessages(scopeA, { ids: [read.id] });
        yield* store.finishRun(scopeA, { runId: "run-a", status: "completed" });
        assert.deepStrictEqual(yield* store.listOpenQuestionsForPerson(scopeA), []);
      }),
    ),
  );

  it.effect("the run that read it ends without answering, however it ends", () =>
    Effect.gen(function* () {
      for (const status of ["completed", "failed", "cancelled", "interrupted"] as const) {
        yield* withStudioStore(makeTempRoot(), (store) =>
          Effect.gen(function* () {
            const question = yield* askParent(store);
            yield* claimFor(store, "a", "run-a");
            yield* store.transitionRun(scopeA, { runId: "run-a", to: "running" });
            assert.deepStrictEqual(yield* store.listOpenQuestionsForPerson(scopeA), []);
            const ended = yield* store.finishRun(scopeA, { runId: "run-a", status });
            assert.deepStrictEqual(ended.returnedThreadMessages, []);
            assert.deepStrictEqual(
              ended.questionsForPerson.map((m) => m.id),
              [question.id],
            );
            yield* assertPersonAsked(store, question.id);
          }),
        );
      }
    }),
  );

  it.effect("the asked thread is settled, before or after it is asked", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        const question = yield* askParent(store);
        yield* store.updateChat(scopeA, { chatId: "a", status: "archived" });
        yield* assertPersonAsked(store, question.id);
        yield* runTo(store, "a1", "run-later", "running");
        const later = yield* ask(store, "a1", "run-later", "a");
        assert.isNull(later.toChatId);
        assert.deepStrictEqual(yield* store.listOpenQuestionsForPerson(scopeA), [later]);
      }),
    ),
  );

  it.effect("the answer is cancelled before the thread that asked read it", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        const question = yield* askParent(store);
        const answer = () =>
          store.answerQuestionAsPerson(scopeA, { questionId: question.id, body: "Yes" });
        yield* answer();
        assert.deepStrictEqual(yield* store.listOpenQuestionsForPerson(scopeA), []);
        yield* claimFor(store, "a1", "run-answer");
        const ended = yield* store.finishRun(scopeA, {
          runId: "run-answer",
          status: "cancelled",
          errorCode: "user_stop",
        });
        assert.deepStrictEqual(
          ended.returnedThreadMessages.map((m) => [m.kind, m.state]),
          [["answer", "cancelled"]],
        );
        assert.deepStrictEqual(
          ended.questionsForPerson.map((m) => m.id),
          [question.id],
        );
        const second = yield* answer();
        yield* store.cancelPendingThreadMessages(scopeA, { ids: [second.id] });
        yield* assertPersonAsked(store, question.id);
        // Both at once leaves nothing to answer.
        const [third] = yield* store.listPendingThreadMessages(scopeA, "a1");
        yield* store.cancelPendingThreadMessages(scopeA, { ids: [third!.id, question.id] });
        assert.deepStrictEqual(yield* store.listOpenQuestionsForPerson(scopeA), []);
      }),
    ),
  );

  it.effect("the asked thread passes it on, and nobody else can", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        const question = yield* askParent(store);
        yield* claimFor(store, "a", "run-a");
        yield* store.transitionRun(scopeA, { runId: "run-a", to: "running" });
        const hand = (askedChatId: string, questionId = question.id) =>
          store.handQuestionToPerson(scopeA, { questionId, askedChatId });
        yield* assertInvalidInput(hand("main"), "thread_message", "askedChatId");
        assert.instanceOf(yield* hand("a", "missing").pipe(Effect.flip), StudioNotFoundError);
        assert.deepInclude(yield* hand("a"), { id: question.id, toChatId: null, state: "pending" });
        yield* assertInvalidInput(hand("a"), "thread_message", "askedChatId");
        const ended = yield* store.finishRun(scopeA, { runId: "run-a", status: "completed" });
        assert.deepStrictEqual(ended.questionsForPerson, []);
        yield* assertPersonAsked(store, question.id);

        yield* runTo(store, "a1", "run-more", "running");
        const answered = yield* ask(store, "a1", "run-more", "a");
        yield* store.answerQuestionAsPerson(scopeA, { questionId: answered.id, body: "Yes" });
        const late = yield* hand("a", answered.id).pipe(Effect.flip);
        assert.instanceOf(late, StudioInvalidTransitionError);
        assert.strictEqual(late.reason, "already_answered");
      }),
    ),
  );

  it.effect("a question answered while its reader was starting does not come back", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        const question = yield* askParent(store);
        yield* claimFor(store, "a", "run-a");
        yield* store.answerQuestionAsPerson(scopeA, { questionId: question.id, body: "Yes" });
        const ended = yield* store.finishRun(scopeA, { runId: "run-a", status: "failed" });
        assert.deepStrictEqual(ended.returnedThreadMessages, []);
        assert.deepStrictEqual(ended.questionsForPerson, []);
        assert.strictEqual(
          (yield* store.getThreadMessage(scopeA, question.id))?.state,
          "delivered",
        );
        assert.deepStrictEqual(yield* store.listPendingThreadMessages(scopeA, "a"), []);
      }),
    ),
  );

  it.effect("a run stopped on purpose takes back what it asked, and no other end does", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeTree(store);
        for (const [chatId, status, isStopping, errorCode, isOpen] of [
          ["a", "cancelled", false, "user_stop", false],
          // The runner confirms a stop without a reason.
          ["b", "cancelled", true, null, false],
          ["a1", "cancelled", false, "provider_disconnected", true],
          ["a1x", "interrupted", false, null, true],
        ] as const) {
          const runId = `run-${chatId}`;
          yield* runTo(store, chatId, runId, "running");
          const question = yield* ask(store, chatId, runId, null);
          if (isStopping) yield* store.transitionRun(scopeA, { runId, to: "cancelling" });
          yield* store.finishRun(scopeA, { runId, status, errorCode });
          const open = yield* store.listOpenQuestionsForPerson(scopeA, { chatId });
          assert.deepStrictEqual(open, isOpen ? [question] : [], chatId);
        }
        const inside = yield* store.countThreadsInside(scopeA, ["main"]);
        assert.deepStrictEqual(inside.get("main"), counts({ total: 4, stopped: 2, waiting: 2 }));
      }),
    ),
  );

  it.effect("a restart settles what the app left behind the same way", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      // Each asker asked its own parent, whose run then was at `reached` when the app went.
      const cases = [
        { name: "unread", reached: "queued", raw: null, asked: "parent" },
        { name: "reading", reached: "running", raw: null, asked: "person" },
        { name: "read", reached: "running", raw: ["completed", null], asked: "person" },
        { name: "stopped", reached: "queued", raw: ["cancelled", "user_stop"], asked: "person" },
        {
          name: "settled",
          reached: "queued",
          raw: ["cancelled", "chat_archived"],
          asked: "parent",
        },
      ] as const;
      yield* withStudioStore(root, (store) =>
        Effect.gen(function* () {
          for (const { name, reached } of cases) {
            const parent = `parent-${name}`;
            yield* store.createChat(scopeA, { chatId: parent });
            yield* child(store, parent, `asker-${name}`);
            yield* runTo(store, `asker-${name}`, `asking-${name}`, "running");
            yield* store.addThreadMessage(scopeA, {
              id: name,
              fromChatId: `asker-${name}`,
              fromRunId: `asking-${name}`,
              toChatId: parent,
              kind: "question",
              body: "Which one?",
            });
            yield* store.finishRun(scopeA, { runId: `asking-${name}`, status: "completed" });
            yield* claimFor(store, parent, name);
            if (reached === "running") {
              yield* store.transitionRun(scopeA, { runId: name, to: "running" });
            }
          }
          // Asked by a run the person was stopping.
          yield* store.createChat(scopeA, { chatId: "stopping" });
          yield* runTo(store, "stopping", "stopping", "running");
          yield* ask(store, "stopping", "stopping", null);
          yield* store.transitionRun(scopeA, { runId: "stopping", to: "cancelling" });
          // An answer in a run that was stopped as the app went.
          yield* store.createChat(scopeA, { chatId: "answered" });
          yield* runTo(store, "answered", "asked", "running");
          const question = yield* ask(store, "answered", "asked", null);
          yield* store.finishRun(scopeA, { runId: "asked", status: "completed" });
          yield* store.answerQuestionAsPerson(scopeA, { questionId: question.id, body: "Yes" });
          yield* claimFor(store, "answered", "with-answer");
        }),
      );
      const raw = new DatabaseSync(studioDbPath(root, scopeA));
      const end = raw.prepare("UPDATE runs SET status = ?, error_code = ? WHERE run_id = ?");
      for (const { name, raw: ended } of cases) {
        if (ended !== null) end.run(ended[0], ended[1], name);
      }
      end.run("cancelled", "user_stop", "with-answer");
      raw.close();

      for (const isFirst of [true, false]) {
        yield* withStudioStore(root, (store) =>
          Effect.gen(function* () {
            const report = yield* store.openScope(scopeA);
            assert.lengthOf(report.questionForPersonIds, isFirst ? 4 : 0);
            for (const { name, asked } of cases) {
              const question = yield* store.getThreadMessage(scopeA, name);
              assert.strictEqual(question?.state, "pending", name);
              assert.strictEqual(question?.toChatId, asked === "person" ? null : `parent-${name}`);
            }
            const forPerson = yield* store.listOpenQuestionsForPerson(scopeA);
            assert.sameMembers(
              forPerson.map((m) => m.fromChatId),
              ["asker-reading", "asker-read", "asker-stopped", "answered"],
            );
            assert.strictEqual((yield* store.getRun(scopeA, "stopping"))?.status, "interrupted");
          }),
        );
      }
    }),
  );
});

describe("StudioStore thread query plans", () => {
  it("reads trees, counts and the mailbox through indexes, never whole tables", () => {
    const db = new DatabaseSync(":memory:");
    for (const migrate of studioMigrations) migrate(db, ":memory:");
    const statements: Array<string> = [];
    const prepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      statements.push(sql);
      return prepare(sql);
    };
    const deps = { db, dbPath: ":memory:", runOp: unused };
    const talks = makeThreadTalkRules(deps);
    makeThreadMessageOps({ ...deps, talks });
    makeThreadTalkOps({ ...deps, rules: talks, addThreadMessageInTx: unused, askAgainFor: unused });
    const { placeInTx } = makeThreadTreeWrites(deps);
    makeThreadOps({
      ...deps,
      placeInTx,
      getChat: unused,
      isActiveProject: unused,
      insertChatInTx: unused,
      runSummaryOf: unused,
      addThreadMessageInTx: unused,
      handQuestionsToPersonInTx: unused,
      keepTreeCountInTx: unused,
      takeOverStopInTx: unused,
      inheritPrivateFilesInTx: unused,
    });
    assert.isAbove(statements.length, 20);
    for (const sql of statements) {
      const scans = prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all()
        .map((row) => String(row.detail))
        // Recursive steps, subqueries and the asked ids are the query's own small tables.
        .filter((step) => /^SCAN (?!inside|above|top|heard|json_each|\(subquery)\S+$/.test(step));
      assert.deepStrictEqual(scans, [], sql);
    }
    db.close();
  });
});
