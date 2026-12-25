import { assert, describe, it } from "@effect/vitest";
import type { StudioScope } from "@zeke/shared";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { existsSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  StudioStore,
  studioDbPath,
  studioSchemaVersion,
  type StudioStoreService,
} from "../src/main/studio/store/StudioStore.ts";
import { quoteFtsQuery } from "../src/main/studio/store/studioFtsQuery.ts";
import { studioMigrations } from "../src/main/studio/store/studioMigrations.ts";
import { makeThreadReadOps } from "../src/main/studio/store/studioThreadReadOps.ts";
import { checkThreadSearchFile } from "../src/main/studio/store/studioThreadSearchCheck.ts";
import {
  makeThreadSearchIndex,
  maxRankedMatches,
} from "../src/main/studio/store/studioThreadSearchIndex.ts";
import {
  makeThreadSearchOps,
  type ThreadSearchOptions,
  threadSearchTextLimit,
} from "../src/main/studio/store/studioThreadSearchOps.ts";
import {
  deleteStudioAccountDbFiles,
  hasStudioAccountDbFiles,
  prepareStudioDbFile,
  studioSearchFilePath,
} from "../src/main/studio/store/studioStoreFiles.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { keepThreadSearchUpToDate } from "../src/main/studio/studioThreadSearchBackfill.ts";
import { waitForEffect } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA as serviceScope } from "./studioServiceTestHelpers.ts";
import {
  createTempRootTracker,
  runStudioSqlForTests,
  scopeA,
  scopeB,
  scopeC,
  startTestRun,
  withStudioStore,
} from "./studioStoreTestHelpers.ts";

const makeTempRoot = createTempRootTracker();

const takeInAll = (store: StudioStoreService, scope: StudioScope = scopeA) =>
  Effect.gen(function* () {
    while (yield* store.indexNextThreadMessages(scope)) {
      // Until nothing is left.
    }
  });

/** A search in the index as it is now, which must not be told it goes on from nowhere. */
const searchIn = (
  store: StudioStoreService,
  query: string,
  options: ThreadSearchOptions,
  scope: StudioScope = scopeA,
) =>
  store.searchThreads(scope, query, options).pipe(
    Effect.map((result) => {
      if (result === undefined) throw new Error("That search is not kept.");
      return result;
    }),
  );

/** What a search finds in the index as it is now. */
const foundNow = (store: StudioStoreService, query: string, scope: StudioScope = scopeA) =>
  searchIn(store, query, { limit: 50 }, scope).pipe(
    Effect.map(({ hits }) => hits.map(({ chatId, position }) => `${chatId}:${position}`)),
  );

/** What it finds once everything is in, as an agent's search does. */
const found = (store: StudioStoreService, query: string, scope: StudioScope = scopeA) =>
  takeInAll(store, scope).pipe(Effect.andThen(foundNow(store, query, scope)));

/** One finished turn of a thread. */
const turn = (store: StudioStoreService, chatId: string, prompt: string, answer: string) =>
  Effect.gen(function* () {
    const { run } = yield* startTestRun(store, scopeA, chatId, `${chatId}:${prompt}`, prompt);
    yield* store.transitionRun(scopeA, { runId: run.runId, to: "starting" });
    yield* store.transitionRun(scopeA, { runId: run.runId, to: "running" });
    yield* store.finishRun(scopeA, {
      runId: run.runId,
      status: "completed",
      assistantContent: answer,
    });
    return run.runId;
  });

/** How many threads a search finds, and whether it says a message was searched in part. */
const cut = (store: StudioStoreService, query: string, projectId?: string) =>
  takeInAll(store).pipe(
    Effect.andThen(
      searchIn(store, query, {
        limit: 5,
        ...(projectId === undefined ? {} : { projectId }),
      }),
    ),
    Effect.map(({ hits, isIncomplete, hasCutMessages }) => {
      assert.isFalse(isIncomplete);
      return [hits.length, hasCutMessages];
    }),
  );

const searchFile = (root: string, scope: StudioScope = scopeA): string =>
  studioSearchFilePath(studioDbPath(root, scope));

/** How many texts the index says it has, and how many its full-text part has. */
const indexSize = (root: string, scope: StudioScope = scopeA) => {
  const raw = new DatabaseSync(searchFile(root, scope), { readOnly: true });
  try {
    const count = (table: string) => raw.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n;
    return [count("entries"), count("words_docsize")];
  } finally {
    raw.close();
  }
};

/** Breaks the full-text part in a way SQLite only finds when it reads it. */
const damageIndex = (root: string, scope: StudioScope = scopeA): void => {
  const raw = new DatabaseSync(searchFile(root, scope), { defensive: false });
  try {
    raw.exec("UPDATE words_data SET block = zeroblob(length(block)) WHERE id > 10");
  } finally {
    raw.close();
  }
};

/** A database as the version before search left it, with `threads` of `messages` each. */
const makeOlderDatabase = (
  root: string,
  threads: number,
  messages: number,
  scope: StudioScope = scopeA,
): void => {
  const { dbPath } = prepareStudioDbFile(root, scope);
  const raw = new DatabaseSync(dbPath);
  const before = studioMigrations.length - 1;
  try {
    for (const migrate of studioMigrations.slice(0, before)) migrate(raw, dbPath);
    raw.exec("BEGIN");
    const at = "2026-01-01T00:00:00.000Z";
    const addChat = raw.prepare(
      "INSERT INTO chats (chat_id, title, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)",
    );
    const addMessage = raw.prepare(
      `INSERT INTO messages (message_id, chat_id, seq, role, content, finalized, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let thread = 0; thread < threads; thread += 1) {
      addChat.run(`old-${thread}`, `Harbour ${thread}`, at, at);
      for (let seq = 0; seq < messages; seq += 1) {
        const role = seq % 2 === 0 ? "user" : "assistant";
        const content = `lighthouse ${thread} word${seq}`;
        addMessage.run(`m-${thread}-${seq}`, `old-${thread}`, seq, role, content, 1, at, at);
      }
    }
    raw.exec(`COMMIT; PRAGMA user_version = ${before};`);
  } finally {
    raw.close();
  }
};

describe("the search index of threads", () => {
  it.effect("follows a title and every message from its first word to its deletion", () => {
    const root = makeTempRoot();
    return withStudioStore(root, (store) =>
      Effect.gen(function* () {
        yield* store.createChat(scopeA, { chatId: "one", title: "Pricing ideas" });
        assert.deepStrictEqual(yield* found(store, "pricing"), ["one:null"]);
        yield* store.renameChat(scopeA, "one", "Launch plan");
        assert.deepStrictEqual(yield* found(store, "pricing"), []);
        yield* store.setGeneratedTitle(scopeA, "one", "Never used");
        assert.deepStrictEqual(yield* found(store, "launch"), ["one:null"]);

        yield* turn(store, "one", "Compare walnut desks", "Oak costs less");
        assert.deepStrictEqual(yield* found(store, "walnut"), ["one:0"]);
        assert.deepStrictEqual(yield* found(store, "oak"), ["one:1"]);

        // An answer counts once it is finished, whole, and never while it streams in.
        const { run } = yield* startTestRun(store, scopeA, "one", "stream", "Go on");
        yield* store.transitionRun(scopeA, { runId: run.runId, to: "starting" });
        yield* store.transitionRun(scopeA, { runId: run.runId, to: "running" });
        yield* takeInAll(store);
        const before = indexSize(root);
        for (const delta of ["Maple", " is", " third"]) {
          yield* store.appendMessageChunk(scopeA, { runId: run.runId, delta });
        }
        assert.deepStrictEqual(yield* found(store, "maple"), []);
        assert.deepStrictEqual(indexSize(root), before);
        yield* store.finishRun(scopeA, { runId: run.runId, status: "completed" });
        assert.deepStrictEqual(yield* found(store, "maple third"), ["one:3"]);

        // What a step did is not something anyone said.
        yield* store.appendRunEvent(scopeA, {
          runId: run.runId,
          kind: "activity",
          payload: { title: "Read birch.txt" },
        });
        assert.deepStrictEqual(yield* found(store, "birch"), []);

        runStudioSqlForTests(
          root,
          scopeA,
          "UPDATE messages SET content = 'Compare teak desks' WHERE chat_id = ? AND seq = 0",
          "one",
        );
        assert.deepStrictEqual(yield* found(store, "walnut"), []);
        assert.deepStrictEqual(yield* found(store, "teak"), ["one:0"]);

        yield* store.updateChat(scopeA, { chatId: "one", status: "archived" });
        assert.deepStrictEqual(yield* found(store, "teak"), ["one:0"]);

        yield* store.createChat(scopeA, { chatId: "two", title: "Launch two" });
        yield* store.deleteChat(scopeA, "one");
        assert.deepStrictEqual(yield* found(store, "launch"), ["two:null"]);
        assert.deepStrictEqual(yield* found(store, "teak"), []);
        assert.deepStrictEqual(indexSize(root), [1, 1]);
      }),
    );
  });

  it.effect("takes in an answer the app was still writing when it went away", () => {
    const root = makeTempRoot();
    return Effect.gen(function* () {
      yield* withStudioStore(root, (store) =>
        Effect.gen(function* () {
          yield* store.createChat(scopeA, { chatId: "one" });
          const { run } = yield* startTestRun(store, scopeA, "one", "stream", "Go");
          yield* store.transitionRun(scopeA, { runId: run.runId, to: "starting" });
          yield* store.transitionRun(scopeA, { runId: run.runId, to: "running" });
          yield* store.appendMessageChunk(scopeA, { runId: run.runId, delta: "Half a cedar" });
        }),
      );
      yield* withStudioStore(root, (store) =>
        Effect.gen(function* () {
          yield* store.openScope(scopeA);
          assert.deepStrictEqual(yield* found(store, "cedar"), ["one:1"]);
        }),
      );
    });
  });

  it.effect("searches only as much of one message as its limit", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* store.createChat(scopeA, { chatId: "one" });
        const filler = "x ".repeat(threadSearchTextLimit / 2);
        yield* store.appendUserMessage(scopeA, {
          chatId: "one",
          content: `start ${filler} beyond`,
        });
        assert.deepStrictEqual(yield* found(store, "start"), ["one:0"]);
        assert.deepStrictEqual(yield* found(store, "beyond"), []);
      }),
    ),
  );

  it.effect("says so wherever a message longer than that was searched in part", () => {
    const root = makeTempRoot();
    return Effect.gen(function* () {
      yield* withStudioStore(root, (store) =>
        Effect.gen(function* () {
          for (const projectId of ["long", "short"]) {
            yield* store.createProject(scopeA, { projectId, name: projectId });
            yield* store.createChat(scopeA, { chatId: projectId, projectId });
          }
          const exact = "x".repeat(threadSearchTextLimit);
          yield* store.appendUserMessage(scopeA, { chatId: "short", content: exact });
          assert.deepStrictEqual(yield* cut(store, "beyond"), [0, false]);
          assert.deepStrictEqual(yield* cut(store, "価格"), [0, false]);
          yield* store.appendUserMessage(scopeA, {
            chatId: "long",
            content: `${exact} beyond 価格`,
          });
          for (const query of ["beyond", "価格"]) {
            assert.deepStrictEqual(yield* cut(store, query), [0, true]);
            assert.deepStrictEqual(yield* cut(store, query, "long"), [0, true]);
            assert.deepStrictEqual(yield* cut(store, query, "short"), [0, false]);
          }
        }),
      );
      // The same once the index is made anew, from messages older than it.
      rmSync(searchFile(root));
      yield* withStudioStore(root, (store) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* cut(store, "beyond"), [0, true]);
          yield* store.deleteChat(scopeA, "long");
          assert.deepStrictEqual(yield* cut(store, "beyond"), [0, false]);
        }),
      );
    });
  });

  it.effect("ranks titles first, answers each thread once, and pages without repeats", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        for (let index = 0; index < 7; index += 1) {
          const chatId = `t${index}`;
          yield* store.createChat(scopeA, { chatId, title: index === 3 ? "Granite" : "Other" });
          for (const suffix of ["first", "second"]) {
            yield* store.appendUserMessage(scopeA, {
              chatId,
              content: `granite ${suffix} ${"filler ".repeat(index)}`,
            });
          }
        }
        yield* takeInAll(store);
        const first = yield* searchIn(store, "granite", { limit: 3 });
        // What comes in between two pages would rank before all there is.
        yield* store.createChat(scopeA, { chatId: "later", title: "Granite granite" });
        yield* takeInAll(store);
        const pages = [first.hits];
        for (let { next } = first; next !== null;) {
          const page = yield* searchIn(store, "granite", { limit: 3, after: next });
          pages.push(page.hits);
          next = page.next;
        }
        assert.deepStrictEqual(
          pages.map((page) => page.length),
          [3, 3, 1],
        );
        const all = pages.flat();
        assert.strictEqual(new Set(all.map(({ chatId }) => chatId)).size, 7);
        assert.deepInclude(all[0], { chatId: "t3", position: null, role: null });
        assert.include(all[1]?.snippet, "granite");
        const again = yield* searchIn(store, "granite", { limit: 1 });
        assert.strictEqual(again.hits[0]?.chatId, "later");
      }),
    ),
  );

  it.effect("goes on only in the same search, and only in the latest few", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* store.createProject(scopeA, { projectId: "p", name: "P" });
        for (const chatId of ["a", "b", "c"]) {
          yield* store.createChat(scopeA, { chatId, title: "Granite walnut" });
        }
        yield* takeInAll(store);
        const { next } = yield* searchIn(store, "granite", { limit: 1 });
        assert.isNotNull(next);
        const goOn = (query: string, more: Partial<ThreadSearchOptions> = {}) =>
          store.searchThreads(scopeA, query, { limit: 1, after: next, ...more });
        assert.isUndefined(yield* goOn("walnut"));
        assert.isUndefined(yield* goOn("granite", { projectId: "p" }));
        assert.isUndefined(
          yield* store.searchThreads(scopeB, "granite", { limit: 1, after: next }),
        );
        for (let count = 0; count < 9; count += 1) yield* searchIn(store, "walnut", { limit: 1 });
        // Going on in it makes it a late one again.
        assert.lengthOf((yield* goOn("granite"))?.hits ?? [], 1);
        for (let count = 0; count < 9; count += 1) yield* searchIn(store, "walnut", { limit: 1 });
        assert.lengthOf((yield* goOn("granite"))?.hits ?? [], 1);
        for (let count = 0; count < 10; count += 1) yield* searchIn(store, "walnut", { limit: 1 });
        assert.isUndefined(yield* goOn("granite"));
      }),
    ),
  );

  it.effect("never lets a query speak FTS5, and finds the words in it", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* store.createChat(scopeA, { chatId: "one", title: "Budget" });
        yield* store.appendUserMessage(scopeA, {
          chatId: "one",
          content: `the "quoted" path/to/file.ts costs 40% NOT more`,
        });
        for (const query of [
          '"quoted"',
          "path/to/file.ts",
          "file.ts*",
          "costs (40%)",
          "NOT more",
          'quoted" OR "x',
          "title:budget",
          "NEAR(the more)",
          "{title body}: budget",
          "^budget",
          "budget\0more",
          '"',
          "*",
          "- - -",
          "'; DROP TABLE messages; --",
          "a".repeat(5_000),
          "more ".repeat(500),
        ]) {
          yield* searchIn(store, query, { limit: 5 });
        }
        assert.deepStrictEqual(yield* found(store, "file.ts costs"), ["one:0"]);
        // As operators these would match; as words nothing holds them all.
        assert.deepStrictEqual(yield* found(store, "title:budget"), []);
        assert.deepStrictEqual(yield* found(store, "budget OR nothing"), []);
        assert.deepStrictEqual(yield* found(store, "- - -"), []);
        // The start of a word is enough from three letters on.
        assert.deepStrictEqual(yield* found(store, "quo"), ["one:0"]);
        assert.deepStrictEqual(yield* found(store, "qu"), []);
      }),
    ),
  );

  it("bounds how many words count, and which may be only a beginning", () => {
    assert.strictEqual(quoteFtsQuery("ab abc", 3), '"ab" "abc"*');
    assert.strictEqual(quoteFtsQuery("ab"), '"ab"*');
    assert.strictEqual(quoteFtsQuery("file.ts", 3), '"file.ts"');
    assert.strictEqual(quoteFtsQuery("word ".repeat(40))?.split(" ").length, 16);
    assert.isUndefined(quoteFtsQuery('"* ()'));
  });

  it.effect("keeps each account's and workspace's threads apart", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        for (const scope of [scopeA, scopeB, scopeC]) {
          yield* store.createChat(scope, { chatId: scope.workspaceId + scope.accountId });
          yield* store.appendUserMessage(scope, {
            chatId: scope.workspaceId + scope.accountId,
            content: "the same secret",
          });
        }
        assert.deepStrictEqual(yield* found(store, "secret", scopeA), ["ws-1acct-1:0"]);
        assert.deepStrictEqual(yield* found(store, "secret", scopeB), ["ws-2acct-1:0"]);
        assert.deepStrictEqual(yield* found(store, "secret", scopeC), ["ws-1acct-2:0"]);
      }),
    ),
  );
});

describe("threads from before the search index", () => {
  it.effect("are indexed a few at a time, and go on after a restart where they stopped", () => {
    const root = makeTempRoot();
    makeOlderDatabase(root, 3, 400);
    return Effect.gen(function* () {
      yield* withStudioStore(root, (store) =>
        Effect.gen(function* () {
          yield* store.openScope(scopeA);
          assert.isTrue(yield* store.isThreadSearchBehind(scopeA));
          assert.deepStrictEqual(yield* foundNow(store, "lighthouse"), []);
          // One written meanwhile goes first, and is only there once later.
          yield* store.appendUserMessage(scopeA, { chatId: "old-1", content: "lighthouse new" });
          assert.isTrue(yield* store.indexNextThreadMessages(scopeA));
          assert.deepStrictEqual(yield* foundNow(store, "lighthouse new"), ["old-1:400"]);
          assert.isTrue((yield* searchIn(store, "new", { limit: 1 })).isIncomplete);
          assert.isTrue(yield* store.indexNextThreadMessages(scopeA));
        }),
      );
      const [halfway] = indexSize(root);
      assert.isAbove(Number(halfway), 100);
      assert.isBelow(Number(halfway), 900);

      yield* withStudioStore(root, (store) =>
        Effect.gen(function* () {
          yield* store.deleteChat(scopeA, "old-2");
          assert.lengthOf(yield* found(store, "word399"), 2);
          assert.isFalse(yield* store.isThreadSearchBehind(scopeA));
          assert.isFalse(yield* store.indexNextThreadMessages(scopeA));
          assert.isFalse((yield* searchIn(store, "new", { limit: 1 })).isIncomplete);
          assert.lengthOf(yield* foundNow(store, "harbour"), 2);
        }),
      );
      // Two titles, two times 400 old messages, and the new one.
      assert.deepStrictEqual(indexSize(root), [803, 803]);
    });
  });

  it.effect("are done in the background, never in a scope that closed", () => {
    const root = makeTempRoot();
    makeOlderDatabase(root, 5, 400);
    return withStudioStore(root, (store) =>
      Effect.gen(function* () {
        yield* store.openScope(scopeA);
        let open = true;
        let batches = 0;
        const keep = keepThreadSearchUpToDate({
          store: {
            cleanUpThreadSearch: store.cleanUpThreadSearch,
            takeUncheckedThreadSearchFile: store.takeUncheckedThreadSearchFile,
            rebuildThreadSearch: store.rebuildThreadSearch,
            indexNextThreadMessages: (scope) => {
              batches += 1;
              return store.indexNextThreadMessages(scope);
            },
          },
          scope: scopeA,
          isScopeOpen: () => open,
          workerFactory: () => {
            throw new Error("A new index needs no check.");
          },
        });
        const first = yield* Effect.forkChild(keep);
        yield* TestClock.adjust(30);
        const reached = batches;
        assert.isAbove(reached, 0);
        assert.isTrue(yield* store.isThreadSearchBehind(scopeA));
        open = false;
        yield* TestClock.adjust(120_000);
        yield* Fiber.join(first);
        assert.strictEqual(batches, reached);

        open = true;
        const second = yield* Effect.forkChild(keep);
        yield* TestClock.adjust(10_000);
        assert.isFalse(yield* store.isThreadSearchBehind(scopeA));
        // What is said later is taken in too, without anyone searching.
        yield* store.appendUserMessage(scopeA, { chatId: "old-1", content: "later" });
        assert.isTrue(yield* store.isThreadSearchBehind(scopeA));
        yield* TestClock.adjust(70_000);
        assert.deepStrictEqual(yield* foundNow(store, "later"), ["old-1:400"]);
        yield* Fiber.interrupt(second);
      }),
    );
  });

  it.live("become searchable by themselves once Studio opens", () => {
    const root = makeTempRoot();
    makeOlderDatabase(root, 2, 200, serviceScope);
    return Effect.gen(function* () {
      const store = yield* StudioStore;
      yield* (yield* Studio).getSnapshot;
      yield* waitForEffect(() =>
        store.isThreadSearchBehind(serviceScope).pipe(Effect.map((behind) => !behind)),
      );
      assert.lengthOf(yield* found(store, "lighthouse", serviceScope), 2);
    }).pipe(Effect.provide(makeStudioHarness({ storageRoot: root }).layer));
  });

  it.effect("start over when the index missed something, or is from another version", () => {
    const root = makeTempRoot();
    const changeIndex = (sql: string) =>
      Effect.sync(() => {
        const raw = new DatabaseSync(searchFile(root));
        raw.exec(sql);
        raw.close();
      });
    const search = withStudioStore(root, (store) => found(store, "lighthouse"));
    return Effect.gen(function* () {
      yield* withStudioStore(root, (store) =>
        Effect.gen(function* () {
          yield* store.createChat(scopeA, { chatId: "one" });
          yield* store.appendUserMessage(scopeA, { chatId: "one", content: "a lighthouse" });
          assert.deepStrictEqual(yield* found(store, "lighthouse"), ["one:0"]);
        }),
      );
      for (const sql of [
        "UPDATE progress SET applied_change = applied_change - 1; DELETE FROM entries",
        "UPDATE progress SET applied_change = 1000; DELETE FROM entries",
        "PRAGMA user_version = 99; DELETE FROM entries",
        "DROP TABLE entries",
        "DELETE FROM progress",
      ]) {
        yield* changeIndex(sql);
        assert.deepStrictEqual(yield* search, ["one:0"], sql);
      }
      writeFileSync(searchFile(root), "not a database at all, but long enough to look at");
      assert.deepStrictEqual(yield* search, ["one:0"]);
      rmSync(searchFile(root));
      symlinkSync("/dev/null", searchFile(root));
      assert.deepStrictEqual(yield* search, ["one:0"]);
      assert.strictEqual(statSync(searchFile(root)).mode & 0o777, 0o600);
      assert.isTrue(hasStudioAccountDbFiles(root, scopeA.accountId));
      deleteStudioAccountDbFiles(root, scopeA.accountId);
      assert.isFalse(existsSync(searchFile(root)));
    });
  });

  it.effect(
    "go in from the last active thread and its newest message on, so those rank first",
    () => {
      const root = makeTempRoot();
      makeOlderDatabase(root, 3, 4);
      for (const [chatId, day] of [
        ["old-1", "03"],
        ["old-0", "02"],
        ["old-2", "01"],
      ] as const) {
        runStudioSqlForTests(
          root,
          scopeA,
          "UPDATE chats SET updated_at = ? WHERE chat_id = ?",
          `2026-02-${day}T00:00:00.000Z`,
          chatId,
        );
      }
      return withStudioStore(root, (store) =>
        Effect.gen(function* () {
          yield* takeInAll(store);
          yield* store.appendUserMessage(scopeA, { chatId: "old-2", content: "just now" });
          yield* takeInAll(store);
          const raw = new DatabaseSync(searchFile(root), { readOnly: true });
          const sources = raw
            .prepare("SELECT chat_id, message_id FROM entries ORDER BY entry_id DESC")
            .all()
            .map((row) => String(row.message_id === "" ? row.chat_id : row.message_id));
          raw.close();
          assert.deepStrictEqual(
            sources.slice(1),
            [1, 0, 2].flatMap((chat) => [
              `old-${chat}`,
              ...[3, 2, 1, 0].map((seq) => `m-${chat}-${seq}`),
            ]),
          );
        }),
      );
    },
  );

  it.effect("leave nothing to do in a new database", () => {
    const root = makeTempRoot();
    return withStudioStore(root, (store) =>
      Effect.gen(function* () {
        yield* store.openScope(scopeA);
        assert.isFalse(yield* store.indexNextThreadMessages(scopeA));
        assert.isUndefined(yield* store.takeUncheckedThreadSearchFile(scopeA));
        assert.strictEqual(studioSchemaVersion, studioMigrations.length);
      }),
    );
  });
});

/** Every statement `prepareAll` prepares, with SQLite's plan for it. */
const plansOf = (
  prepareAll: (args: Parameters<typeof makeThreadReadOps>[0]) => void,
): ReadonlyArray<{ readonly sql: string; readonly plan: ReadonlyArray<string> }> => {
  const raw = new DatabaseSync(":memory:");
  try {
    for (const migrate of studioMigrations) migrate(raw, ":memory:");
    const statements: Array<string> = [];
    const db = new Proxy(raw, {
      get: (target, key) =>
        key === "prepare"
          ? (sql: string) => {
              statements.push(sql);
              return target.prepare(sql);
            }
          : (Reflect.get(target, key) as unknown),
    });
    prepareAll({ db, dbPath: ":memory:", runOp: (_operation, work) => work() });
    return statements.map((sql) => ({
      sql,
      plan: raw
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all()
        .map((row) => String(row.detail)),
    }));
  } finally {
    raw.close();
  }
};

const fill = (store: StudioStoreService, scope: StudioScope) =>
  Effect.gen(function* () {
    yield* store.createChat(scope, { chatId: "one", title: "Harbour" });
    for (let index = 0; index < 300; index += 1) {
      yield* store.appendUserMessage(scope, {
        chatId: "one",
        content: `lighthouse word${index} ${"filler ".repeat(20)}`,
      });
    }
    yield* takeInAll(store, scope);
  });

describe("a damaged search index", () => {
  it.effect("never keeps anyone from their threads, and is made again when it is used", () => {
    const root = makeTempRoot();
    return Effect.gen(function* () {
      yield* withStudioStore(root, (store) => fill(store, scopeA));
      damageIndex(root);
      yield* withStudioStore(root, (store) =>
        Effect.gen(function* () {
          yield* store.openScope(scopeA);
          assert.lengthOf(yield* store.listMessages(scopeA, "one"), 300);
          yield* store.appendUserMessage(scopeA, { chatId: "one", content: "still writing" });
          const first = yield* searchIn(store, "lighthouse", { limit: 5 });
          assert.isTrue(first.isIncomplete);
          assert.deepStrictEqual(yield* found(store, "still writing"), ["one:300"]);
          assert.deepStrictEqual(yield* foundNow(store, "word299"), ["one:299"]);
        }),
      );
      assert.deepStrictEqual(indexSize(root), [302, 302]);
    });
  });

  it.live("is found by the index worker when Studio opens, and made again", () => {
    const root = makeTempRoot();
    return Effect.gen(function* () {
      yield* withStudioStore(root, (store) => fill(store, serviceScope));
      assert.strictEqual(checkThreadSearchFile(searchFile(root, serviceScope)), "ok");
      damageIndex(root, serviceScope);
      assert.strictEqual(checkThreadSearchFile(searchFile(root, serviceScope)), "damaged");
      yield* Effect.gen(function* () {
        const snapshot = yield* (yield* Studio).getSnapshot;
        assert.lengthOf(snapshot.chats, 1);
        // Nobody searches: the check alone brings it back.
        yield* waitForEffect(
          () => Effect.sync(() => checkThreadSearchFile(searchFile(root, serviceScope)) === "ok"),
          20_000,
        );
        const store = yield* StudioStore;
        assert.deepStrictEqual(yield* found(store, "word299", serviceScope), ["one:299"]);
      }).pipe(Effect.provide(makeStudioHarness({ storageRoot: root }).layer));
    });
  });

  it("is not made of a file that merely can't be read just now", () => {
    assert.strictEqual(checkThreadSearchFile("/nowhere/at/all.sqlite"), "unknown");
  });
});

const cleanUpAll = (store: StudioStoreService, onlyDeletions = true) =>
  Effect.gen(function* () {
    let steps = 0;
    while (yield* store.cleanUpThreadSearch(scopeA, { onlyDeletions })) steps += 1;
    return steps;
  });

describe("words of what was deleted", () => {
  /** Begins like no other word, as FTS5 leaves out what a word shares with the one before it. */
  const secretWord = "qxzdeletedword";
  const holdsSecret = (root: string): boolean =>
    ["", "-wal", "-shm"].some(
      (suffix) =>
        existsSync(searchFile(root) + suffix) &&
        readFileSync(searchFile(root) + suffix).includes(secretWord.slice(1)),
    );
  const fillTwo = (store: StudioStoreService) =>
    Effect.gen(function* () {
      for (const chatId of ["kept", "gone"]) {
        yield* store.createChat(scopeA, { chatId, title: chatId });
        for (let index = 0; index < 200; index += 1) {
          yield* store.appendUserMessage(scopeA, {
            chatId,
            content: `${chatId === "gone" ? secretWord : "staying"} number${index} said`,
          });
        }
      }
      yield* takeInAll(store);
    });

  it.effect("are gone from the file and its log, while Studio is still open", () => {
    const root = makeTempRoot();
    return withStudioStore(root, (store) =>
      Effect.gen(function* () {
        yield* fillTwo(store);
        yield* cleanUpAll(store);
        assert.isTrue(holdsSecret(root));
        yield* store.deleteChat(scopeA, "gone");
        yield* takeInAll(store);
        // Nobody finds them any more, but they are still there to read.
        assert.deepStrictEqual(yield* foundNow(store, secretWord), []);
        assert.isTrue(holdsSecret(root));
        yield* cleanUpAll(store);
        assert.isFalse(holdsSecret(root));
        assert.deepStrictEqual(yield* foundNow(store, "number199"), ["kept:199"]);
        assert.isFalse(yield* store.cleanUpThreadSearch(scopeA, { onlyDeletions: false }));
        assert.strictEqual(checkThreadSearchFile(searchFile(root)), "ok");
      }),
    );
  });

  it.effect("are gone too when Studio closed between the deletion and the clean-up", () => {
    const root = makeTempRoot();
    return Effect.gen(function* () {
      yield* withStudioStore(root, (store) =>
        Effect.gen(function* () {
          yield* fillTwo(store);
          yield* store.deleteChat(scopeA, "gone");
          yield* takeInAll(store);
          yield* store.cleanUpThreadSearch(scopeA, { onlyDeletions: true });
        }),
      );
      yield* withStudioStore(root, (store) => cleanUpAll(store));
      assert.isFalse(holdsSecret(root));
    });
  });

  it.effect("wait for the rest of a group, and a replaced title for longer", () => {
    const root = makeTempRoot();
    let cleanUps = 0;
    return withStudioStore(root, (store) =>
      Effect.gen(function* () {
        yield* fillTwo(store);
        const fiber = yield* Effect.forkChild(
          keepThreadSearchUpToDate({
            store: {
              ...store,
              cleanUpThreadSearch: (scope, options) =>
                store.cleanUpThreadSearch(scope, options).pipe(
                  Effect.tap((hasMore) =>
                    Effect.sync(() => {
                      if (hasMore) cleanUps += 1;
                    }),
                  ),
                ),
            },
            scope: scopeA,
            isScopeOpen: () => true,
            workerFactory: () => {
              throw new Error("A new index needs no check.");
            },
          }),
        );
        yield* TestClock.adjust(1_000);
        yield* store.deleteChat(scopeA, "gone");
        yield* TestClock.adjust(65_000);
        assert.isFalse(holdsSecret(root));

        yield* store.renameChat(scopeA, "kept", secretWord);
        yield* TestClock.adjust(65_000);
        yield* store.renameChat(scopeA, "kept", "Something else");
        const before = cleanUps;
        yield* TestClock.adjust(65_000);
        assert.strictEqual(cleanUps, before);
        yield* TestClock.adjust(11 * 60_000);
        assert.isFalse(holdsSecret(root));
        yield* Fiber.interrupt(fiber);
      }),
    );
  });
});

describe("words in languages written without spaces", () => {
  it.effect("are found inside a sentence, in titles and messages, however short", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        const said: Readonly<Record<string, string>> = {
          japanese: "今日は価格の話をします。カタログも見ます",
          chinese: "我们需要讨论产品的价格策略",
          thai: "วันนี้เราจะคุยเรื่องราคาสินค้า",
          korean: "오늘은 가격을 이야기합니다",
          mixed: "The iPhone価格 list",
        };
        for (const [chatId, content] of Object.entries(said)) {
          yield* store.createChat(scopeA, { chatId, title: chatId });
          yield* store.appendUserMessage(scopeA, { chatId, content });
        }
        yield* store.createChat(scopeA, { chatId: "titled", title: "新しい価格表" });
        assert.deepStrictEqual(yield* found(store, "価格"), [
          "titled:null",
          "mixed:0",
          "japanese:0",
        ]);
        assert.deepStrictEqual(yield* found(store, "カタログ"), ["japanese:0"]);
        assert.deepStrictEqual(yield* found(store, "价格"), ["chinese:0"]);
        assert.deepStrictEqual(yield* found(store, "ราคา"), ["thai:0"]);
        assert.deepStrictEqual(yield* found(store, "가격"), ["korean:0"]);
        // Every word counts, of either kind and any case.
        assert.deepStrictEqual(yield* found(store, "iphone 価格"), ["mixed:0"]);
        assert.deepStrictEqual(yield* found(store, "価格 nothing"), []);
        assert.deepStrictEqual(yield* found(store, "「価格」%_"), yield* found(store, "価格"));
        const { next } = yield* searchIn(store, "価格", { limit: 2 });
        assert.isNotNull(next);
        const { hits, isIncomplete } = yield* searchIn(store, "価格", { limit: 1, after: next });
        assert.include(hits[0]?.snippet, "価格の話");
        assert.isFalse(isIncomplete);
      }),
    ),
  );

  it.effect("leave words of other scripts among them to be found, and the other way round", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        const said: Readonly<Record<string, string>> = {
          japanese: "新しいStripe連携を試す",
          long: "サーバーNginxーを",
          thai: "เชื่อมต่อStripeกับร้าน2026ปี",
          korean: "Stripe를 연결",
          accents: "店cafe\u0301店",
          english: "Our 価格 page uses Stripe",
        };
        for (const [chatId, content] of Object.entries(said)) {
          yield* store.createChat(scopeA, { chatId, title: "x" });
          yield* store.appendUserMessage(scopeA, { chatId, content });
        }
        yield* store.createChat(scopeA, { chatId: "titled", title: "決済Stripe移行" });
        assert.sameMembers(
          [...(yield* found(store, "stripe"))],
          ["japanese:0", "thai:0", "korean:0", "english:0", "titled:null"],
        );
        assert.deepStrictEqual(yield* found(store, "nginx"), ["long:0"]);
        assert.deepStrictEqual(yield* found(store, "2026"), ["thai:0"]);
        assert.deepStrictEqual(yield* found(store, "café"), ["accents:0"]);
        assert.deepStrictEqual(yield* found(store, "価格 stripe"), ["english:0"]);
        assert.deepStrictEqual(yield* found(store, "Stripe連携"), ["japanese:0"]);
        const { hits } = yield* searchIn(store, "nginx", { limit: 1 });
        assert.strictEqual(hits[0]?.snippet, "サーバーNginxーを");
      }),
    ),
  );

  it.effect("are looked for from the newest thread on, and no further than the budget", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        yield* store.createProject(scopeA, { projectId: "p", name: "P" });
        const add = (chatId: string, content: string, day: number, projectId?: string) =>
          Effect.gen(function* () {
            const createdAt = new Date(Date.UTC(2026, 0, day)).toISOString();
            yield* store.createChat(scopeA, {
              chatId,
              createdAt,
              ...(projectId === undefined ? {} : { projectId }),
            });
            yield* store.appendUserMessage(scopeA, { chatId, content, createdAt });
          });
        yield* add("oldest", "古い価格", 1, "p");
        for (let index = 0; index < 21; index += 1) {
          yield* add(`long-${index}`, "あ".repeat(100_000), 2);
        }
        yield* add("newest", "新しい価格", 3);
        const all = yield* searchIn(store, "価格", { limit: 5 });
        assert.deepStrictEqual(
          all.hits.map(({ chatId }) => chatId),
          ["newest"],
        );
        assert.isTrue(all.isIncomplete);
        const inProject = yield* searchIn(store, "価格", { limit: 5, projectId: "p" });
        assert.deepStrictEqual(
          inProject.hits.map(({ chatId }) => chatId),
          ["oldest"],
        );
        assert.isFalse(inProject.isIncomplete);
      }),
    ),
  );

  it.effect("count towards the budget when they match too", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        for (let index = 0; index < 25; index += 1) {
          const chatId = `long-${index}`;
          yield* store.createChat(scopeA, { chatId, title: "x" });
          yield* store.appendUserMessage(scopeA, {
            chatId,
            content: `${"あ".repeat(99_998)}価格`,
          });
        }
        const { hits, isIncomplete } = yield* searchIn(store, "価格", { limit: 50 });
        assert.lengthOf(hits, 20);
        assert.isTrue(isIncomplete);
      }),
    ),
  );
});

describe("a word in nearly every message", () => {
  it.effect("says it looked at only some, unless a project narrows it first", () =>
    Effect.sync(() => {
      const root = makeTempRoot();
      const index = makeThreadSearchIndex({
        filePath: path.join(root, "capped.search.sqlite"),
        start: () => ({ appliedChange: 0, chatIds: [] }),
        isInStep: () => true,
      });
      const texts = Array.from({ length: maxRankedMatches + 10 }, (_, id) => ({
        chatId: id < 5 ? "small" : `busy-${id % 50}`,
        messageId: `m-${id}`,
        text: "common",
        isCut: false,
      }));
      index.update(texts, 1);
      assert.isTrue(index.search('"common"').isCapped);
      // The project's messages are the oldest, so a cap put on first would leave them out.
      const small = index.search('"common"', ["small"]);
      assert.deepStrictEqual(
        small.matches.map(({ chatId }) => chatId),
        ["small"],
      );
      assert.isFalse(small.isCapped);
      index.close();
    }),
  );
});

describe("the queries behind finding and reading threads", () => {
  /** The only things read from end to end: what a CTE made already, one row, or given JSON. */
  const mayScan = /^SCAN (?:sqlite_sequence|a|\(subquery-\d+\)|a VIRTUAL.*)$/;

  it("reach everything through an index", () => {
    const after = { at: "2026-01-01T00:00:00.000Z", id: "x" };
    const plans = plansOf((args) => {
      makeThreadSearchOps(args);
      const reads = makeThreadReadOps(args);
      reads.pageThreads({ limit: 5, after });
      reads.pageThreads({ limit: 5, after, chatStatus: "active" });
      reads.pageThreads({ limit: 5, after, projectId: "p" });
      reads.pageThreads({ limit: 5, after, projectId: "p", chatStatus: "active" });
      reads.pageThreads({ limit: 5, after, parentChatId: "c" });
    });
    assert.isAbove(plans.length, 15);
    for (const { sql, plan } of plans) {
      // Every thread once, when an index is made: there is nothing to narrow.
      if (sql === "SELECT chat_id FROM chats ORDER BY updated_at DESC, chat_id DESC") continue;
      for (const step of plan) {
        if (step.startsWith("SCAN")) assert.match(step, mayScan, sql);
      }
    }
    const pages = plans.slice(-5).map(({ plan }) => plan[0]);
    assert.include(pages[0], "chats_updated_idx (deleted_at=? AND updated_at<?)");
    assert.include(pages[1], "idx_chats_status_updated");
    assert.include(pages[2], "idx_chats_project_id");
    assert.include(pages[3], "idx_chats_project_id");
    assert.include(pages[4], "idx_chats_parent");
    // A project's threads are found by project, or an old project would read every newer thread.
    const projects = plans.find(({ sql }) => sql.includes("last_activity_at"))?.plan ?? [];
    assert.lengthOf(
      projects.filter((step) => step.includes("idx_chats_project_id")),
      2,
    );
  });
});
