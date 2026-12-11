import { assert, describe, it } from "@effect/vitest";
import type { Doc, DocFolder, WorkspaceView } from "@zeke/shared";
import { DateTime, Effect, Layer, Logger } from "effect";
import { existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import { Cache } from "../src/main/cache/Cache.ts";
import { openCacheDatabase, readCarriedFrom } from "../src/main/cache/cacheDatabase.ts";
import { makeDocRows } from "../src/main/cache/cacheDocs.ts";
import {
  cacheFileName,
  keptCacheFiles,
  keptFileName,
  prepareCacheFile,
} from "../src/main/cache/cacheFiles.ts";
import {
  cacheLayoutVersion,
  docsLayoutVersion,
  migrations,
} from "../src/main/cache/cacheMigrations.ts";
import { makeQueueKeeper, type SettleReport } from "../src/main/cache/queueKeeper.ts";
import type { UnsentMessage } from "../src/main/cache/unsentMessages.ts";
import { makeCacheFolder, removeCacheFolders, toLayout26 } from "./cacheFakes.ts";

/**
 * The doc tables of the local cache (layout 27, `cacheDocs.ts`), on real
 * SQLite files: the doc list, a doc's snapshot, the durable unsent edits,
 * and every clean-up: a doc forgotten, a workspace gone, the account
 * signed out, and a token dropped, which keeps the unsent edits.
 */

afterEach(removeCacheFolders);

const ada = "adaUserId0000000000000000000000a";
const engine = "00000000-0000-4000-8000-000000000001";
const compilers = "00000000-0000-4000-8000-000000000002";
const notesId = "30000000-0000-4000-8000-000000000001";
const planId = "30000000-0000-4000-8000-000000000002";
const folderId = "40000000-0000-4000-8000-000000000001";

const at = DateTime.makeUnsafe(Date.UTC(2026, 11, 1, 12, 0, 0));

const doc = (id: string, title: string): Doc => ({
  _tag: "Doc",
  id,
  title,
  ownerId: ada,
  isOwner: true,
  isShared: false,
  role: "edit",
  folderId: null,
  sharedChannelIds: [],
  formatVersion: 1,
  createdAt: at,
  updatedAt: at,
  editedAt: at,
});

const folder = (id: string, name: string): DocFolder => ({
  _tag: "DocFolder",
  id,
  name,
  createdAt: at,
  updatedAt: at,
});

const workspace = (id: string, name: string): WorkspaceView => ({ id, name, role: "member" });

const bytes = (...values: ReadonlyArray<number>) => Uint8Array.from(values);

const newReport = (): SettleReport => ({
  lines: [],
  passing: undefined,
  movedToDeletion: false,
  rowsRemoved: false,
});

const withCache = <A>(folderPath: string, use: (cache: Cache["Service"]) => Effect.Effect<A>) =>
  Effect.gen(function* () {
    return yield* use(yield* Cache);
  }).pipe(
    Effect.provide(Layer.mergeAll(Cache.layer({ folder: folderPath }), Logger.layer([]))),
    Effect.scoped,
  );

const seed = (cache: Cache["Service"]) =>
  cache.saveWorkspaces(ada, [workspace(engine, "Engine"), workspace(compilers, "Compilers")]);

const openFresh = () => {
  const filePath = prepareCacheFile(makeCacheFolder(), cacheFileName(ada));
  return { filePath, database: openCacheDatabase(filePath) };
};

/** The tables of a new database after the first `steps` migrations. */
const tablesAfter = (steps: number) => {
  const database = new DatabaseSync(":memory:");
  try {
    for (const step of migrations.slice(0, steps)) {
      step(database);
    }
    return database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row["name"]);
  } finally {
    database.close();
  }
};

describe("the doc tables", () => {
  it("bring a file of layout 26 up to date, keeping its queue and workspaces", () => {
    const { filePath, database } = openFresh();
    database.replaceWorkspaces([workspace(engine, "Engine")]);
    database.close();
    toLayout26(filePath);

    const after = openCacheDatabase(filePath);
    assert.deepStrictEqual(
      after.workspaces().map((each) => each.id),
      [engine],
    );
    assert.isUndefined(after.docs.docList(engine));
    assert.deepStrictEqual(after.docs.cachedDoc(engine, notesId), {
      snapshot: undefined,
      unsent: [],
    });
    after.close();
    const raw = new DatabaseSync(filePath);
    assert.strictEqual(
      raw.prepare("PRAGMA user_version").get()?.["user_version"],
      cacheLayoutVersion,
    );
    assert.strictEqual(docsLayoutVersion, cacheLayoutVersion);
    raw.close();
  });

  it("start at the layout `docsLayoutVersion` names", () => {
    assert.notInclude(tablesAfter(docsLayoutVersion - 1), "unsent_doc_updates");
    assert.include(tablesAfter(docsLayoutVersion), "unsent_doc_updates");
  });

  it("keep a saved list apart from none, in the server's order", () => {
    const { database } = openFresh();
    assert.isUndefined(database.docs.docList(engine));
    database.docs.saveDocList(engine, { docs: [], folders: [] }, 1);
    assert.deepStrictEqual(database.docs.docList(engine), { docs: [], folders: [] });
    const list = {
      docs: [doc(planId, "Plan"), doc(notesId, "Notes")],
      folders: [folder(folderId, "Drafts")],
    };
    database.docs.saveDocList(engine, list, 2);
    assert.deepStrictEqual(database.docs.docList(engine), list);
    // Another workspace's list is its own.
    assert.isUndefined(database.docs.docList(compilers));
    database.docs.saveDocList(engine, { docs: [doc(notesId, "Notes")], folders: [] }, 3);
    assert.deepStrictEqual(database.docs.docList(engine)?.docs, [doc(notesId, "Notes")]);
    database.close();
  });

  it("number unsent edits in the order written, and take out only those acknowledged", () => {
    const { database } = openFresh();
    const first = database.docs.appendUnsent(engine, notesId, bytes(1, 2), 10);
    const second = database.docs.appendUnsent(engine, notesId, bytes(3), 11);
    const other = database.docs.appendUnsent(engine, planId, bytes(4), 12);
    assert.isTrue(first < second && second < other);
    database.docs.saveSnapshot(engine, notesId, bytes(9, 9), 13);
    assert.deepStrictEqual(database.docs.cachedDoc(engine, notesId), {
      snapshot: bytes(9, 9),
      unsent: [
        { seq: first, update: bytes(1, 2) },
        { seq: second, update: bytes(3) },
      ],
    });
    assert.deepStrictEqual(database.docs.docIdsWithUnsent(engine), [notesId, planId].toSorted());
    // A seq of another doc is not taken out under this one.
    assert.isFalse(database.docs.deleteUnsent(engine, notesId, [other]));
    assert.isTrue(database.docs.deleteUnsent(engine, notesId, [first]));
    assert.deepStrictEqual(
      database.docs.cachedDoc(engine, notesId).unsent.map((each) => each.seq),
      [second],
    );
    assert.isTrue(database.docs.forgetDoc(engine, notesId));
    assert.deepStrictEqual(database.docs.cachedDoc(engine, notesId), {
      snapshot: undefined,
      unsent: [],
    });
    assert.deepStrictEqual(database.docs.docIdsWithUnsent(engine), [planId]);
    database.close();
  });

  it("write unsent edits durably, and server copies not", () => {
    const { filePath, database } = openFresh();
    database.close();
    const raw = new DatabaseSync(filePath);
    const durable: Array<string> = [];
    const rows = makeDocRows(raw, (work) => {
      durable.push("durably");
      return work();
    });
    const seq = rows.appendUnsent(engine, notesId, bytes(1), 1);
    rows.deleteUnsent(engine, notesId, [seq]);
    rows.forgetDoc(engine, notesId);
    rows.replaceUnsent([]);
    assert.strictEqual(durable.length, 4);
    rows.saveSnapshot(engine, notesId, bytes(2), 2);
    rows.saveDocList(engine, { docs: [], folders: [] }, 3);
    assert.strictEqual(durable.length, 4);
    raw.close();
  });

  it("go with their workspace, and come back after an empty list", () => {
    const { database } = openFresh();
    database.replaceWorkspaces([workspace(engine, "Engine"), workspace(compilers, "Compilers")]);
    database.docs.saveDocList(engine, { docs: [doc(notesId, "Notes")], folders: [] }, 1);
    database.docs.saveSnapshot(engine, notesId, bytes(5), 1);
    database.docs.appendUnsent(engine, notesId, bytes(6), 1);
    database.docs.appendUnsent(compilers, planId, bytes(7), 1);
    database.forgetWorkspace(engine);
    assert.isUndefined(database.docs.docList(engine));
    assert.deepStrictEqual(database.docs.cachedDoc(engine, notesId), {
      snapshot: undefined,
      unsent: [],
    });
    assert.deepStrictEqual(database.docs.docIdsWithUnsent(compilers), [planId]);
    // A workspace list that leaves one out takes its docs too.
    database.replaceWorkspaces([workspace(engine, "Engine")]);
    assert.deepStrictEqual(database.docs.docIdsWithUnsent(compilers), []);
    database.close();
  });
});

describe("the doc cache, through Cache", () => {
  it.effect("keeps the list, snapshot and unsent edits across a restart", () =>
    Effect.gen(function* () {
      const folderPath = makeCacheFolder();
      const seqs = yield* withCache(folderPath, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveDocList(ada, engine, { docs: [doc(notesId, "Notes")], folders: [] });
          yield* cache.saveDocSnapshot(ada, engine, notesId, bytes(1, 1));
          const first = yield* cache.appendUnsentDocUpdate(ada, engine, notesId, bytes(2));
          const second = yield* cache.appendUnsentDocUpdate(ada, engine, notesId, bytes(3));
          return [first, second] as const;
        }),
      );
      assert.isDefined(seqs[0]);
      const read = yield* withCache(folderPath, (cache) =>
        Effect.gen(function* () {
          return {
            list: yield* cache.docList(ada, engine),
            doc: yield* cache.cachedDoc(ada, engine, notesId),
            unsentIds: yield* cache.docIdsWithUnsent(ada, engine),
          };
        }),
      );
      assert.deepStrictEqual(read.list?.docs, [doc(notesId, "Notes")]);
      assert.deepStrictEqual(read.doc.snapshot, bytes(1, 1));
      assert.deepStrictEqual(
        read.doc.unsent.map((each) => each.update),
        [bytes(2), bytes(3)],
      );
      assert.deepStrictEqual(read.unsentIds, [notesId]);
      // Acknowledged edits leave the disk.
      yield* withCache(folderPath, (cache) =>
        cache.deleteUnsentDocUpdates(ada, engine, notesId, [seqs[0] ?? 0]),
      );
      const left = yield* withCache(folderPath, (cache) => cache.cachedDoc(ada, engine, notesId));
      assert.deepStrictEqual(
        left.unsent.map((each) => each.update),
        [bytes(3)],
      );
    }),
  );

  it.effect("forgets a workspace's docs with the workspace", () =>
    Effect.gen(function* () {
      const folderPath = makeCacheFolder();
      const after = yield* withCache(folderPath, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveDocList(ada, engine, { docs: [doc(notesId, "Notes")], folders: [] });
          yield* cache.appendUnsentDocUpdate(ada, engine, notesId, bytes(2));
          yield* cache.forgetWorkspace(ada, engine);
          return {
            list: yield* cache.docList(ada, engine),
            doc: yield* cache.cachedDoc(ada, engine, notesId),
          };
        }),
      );
      assert.isUndefined(after.list);
      assert.deepStrictEqual(after.doc, { snapshot: undefined, unsent: [] });
    }),
  );

  it.effect("deletes everything on sign-out", () =>
    Effect.gen(function* () {
      const folderPath = makeCacheFolder();
      yield* withCache(folderPath, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.appendUnsentDocUpdate(ada, engine, notesId, bytes(2));
          yield* cache.forgetAccount(ada);
        }),
      );
      assert.isFalse(existsSync(path.join(folderPath, cacheFileName(ada))));
    }),
  );

  it.effect("keeps unsent doc edits, and nothing else of docs, when a token is dropped", () =>
    Effect.gen(function* () {
      const folderPath = makeCacheFolder();
      yield* withCache(folderPath, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveDocList(ada, engine, { docs: [doc(notesId, "Notes")], folders: [] });
          yield* cache.saveDocSnapshot(ada, engine, notesId, bytes(1));
          yield* cache.appendUnsentDocUpdate(ada, engine, notesId, bytes(2, 2));
          yield* cache.appendUnsentDocUpdate(ada, compilers, planId, bytes(3));
          // A 401: server copies go, the person's own writing stays.
          yield* cache.forgetAccount(ada, { keepUnsent: true });
        }),
      );
      const filePath = path.join(folderPath, cacheFileName(ada));
      assert.deepStrictEqual(
        readCarriedFrom(filePath, "").docUpdates.map((each) => [each.docId, each.update]),
        [
          [notesId, bytes(2, 2)],
          [planId, bytes(3)],
        ],
      );
      // Signed in again: the edits are there to send, the copies are not.
      const back = yield* withCache(folderPath, (cache) =>
        Effect.gen(function* () {
          yield* cache.allowAccount(ada);
          return {
            list: yield* cache.docList(ada, engine),
            doc: yield* cache.cachedDoc(ada, engine, notesId),
          };
        }),
      );
      assert.isUndefined(back.list);
      assert.isUndefined(back.doc.snapshot);
      assert.deepStrictEqual(
        back.doc.unsent.map((each) => each.update),
        [bytes(2, 2)],
      );
    }),
  );

  it.effect("carries unsent doc edits over when a damaged file is built again during the run", () =>
    Effect.gen(function* () {
      const folderPath = makeCacheFolder();
      const after = yield* withCache(folderPath, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.appendUnsentDocUpdate(ada, engine, notesId, bytes(2, 2));
          // Memory holds the file's whole queue, so the file kept aside is held.
          yield* cache.unsentMessages(ada);
          // The file is damaged under the running app: kept aside, built again.
          const raw = new DatabaseSync(path.join(folderPath, cacheFileName(ada)));
          raw.exec("DROP TABLE channels");
          raw.close();
          yield* cache.channels(ada, engine);
          return yield* cache.cachedDoc(ada, engine, notesId);
        }),
      );
      assert.deepStrictEqual(
        after.unsent.map((each) => each.update),
        [bytes(2, 2)],
      );
      // On the new file, so the kept file could go.
      assert.deepStrictEqual(keptCacheFiles(folderPath, cacheFileName(ada)), []);
      const reopened = yield* withCache(folderPath, (cache) =>
        cache.cachedDoc(ada, engine, notesId),
      );
      assert.deepStrictEqual(
        reopened.unsent.map((each) => each.update),
        [bytes(2, 2)],
      );
    }),
  );

  it.effect("carries unsent doc edits over from a file found damaged at start-up", () =>
    Effect.gen(function* () {
      const folderPath = makeCacheFolder();
      yield* withCache(folderPath, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.appendUnsentDocUpdate(ada, engine, notesId, bytes(3));
          yield* cache.appendUnsentDocUpdate(ada, compilers, planId, bytes(4, 4));
        }),
      );
      const raw = new DatabaseSync(path.join(folderPath, cacheFileName(ada)));
      raw.exec("DROP TABLE channels");
      raw.close();
      const [notes, plan] = yield* withCache(folderPath, (cache) =>
        Effect.gen(function* () {
          yield* cache.channels(ada, engine);
          return [
            yield* cache.cachedDoc(ada, engine, notesId),
            yield* cache.cachedDoc(ada, compilers, planId),
          ] as const;
        }),
      );
      assert.deepStrictEqual(
        notes.unsent.map((each) => each.update),
        [bytes(3)],
      );
      assert.deepStrictEqual(
        plan.unsent.map((each) => each.update),
        [bytes(4, 4)],
      );
      assert.deepStrictEqual(keptCacheFiles(folderPath, cacheFileName(ada)), []);
    }),
  );

  it.effect(
    "saves an earlier kept file's queue when a later one's doc edits cannot be written",
    () =>
      Effect.gen(function* () {
        const folderPath = makeCacheFolder();
        const fileName = cacheFileName(ada);
        const unsent = (clientMessageId: string, text: string): UnsentMessage => ({
          accountId: ada,
          workspaceId: engine,
          channelId: "50000000-0000-4000-8000-000000000001",
          clientMessageId,
          text,
          status: "waiting",
          problem: null,
          workspaceName: "Engine",
          channelName: "general",
          reply: null,
        });
        const keep = (n: number, message: UnsentMessage, edit: Uint8Array) => {
          const kept = keptFileName(fileName, 1_000, n);
          const database = openCacheDatabase(prepareCacheFile(folderPath, kept));
          database.saveUnsent(message);
          database.docs.appendUnsent(engine, notesId, edit, 1);
          database.close();
          return kept;
        };
        const first = unsent("60000000-0000-4000-8000-000000000001", "From the first");
        const second = unsent("60000000-0000-4000-8000-000000000002", "From the second");
        keep(0, first, bytes(1));
        const secondKept = keep(1, second, bytes(2));

        const database = openCacheDatabase(prepareCacheFile(folderPath, fileName));
        let carries = 0;
        // The second kept file's doc edits cannot be written: the disk is full, say.
        const failing = {
          ...database,
          docs: {
            ...database.docs,
            carryUnsent: (updates: Parameters<typeof database.docs.carryUnsent>[0]) => {
              carries += 1;
              if (carries === 2) {
                throw Object.assign(new Error("database or disk is full"), {
                  code: "ERR_SQLITE_ERROR",
                  errcode: 13,
                });
              }
              database.docs.carryUnsent(updates);
            },
          },
        };
        const keeper = yield* makeQueueKeeper;
        keeper.opened(ada);
        const report = newReport();
        keeper.settle(ada, failing, folderPath, 0, report);
        assert.isDefined(report.passing);
        // The first kept file's message is saved, and it could go; the second waits.
        assert.deepStrictEqual(
          database.unsentMessages(ada).map((entry) => entry.text),
          ["From the first"],
        );
        assert.deepStrictEqual(keptCacheFiles(folderPath, fileName), [secondKept]);

        // The next settle carries the second over (older first, as any kept file tried again).
        keeper.settle(ada, database, folderPath, 1, newReport());
        assert.sameMembers(
          database.unsentMessages(ada).map((entry) => entry.text),
          ["From the first", "From the second"],
        );
        assert.deepStrictEqual(
          database.docs.cachedDoc(engine, notesId).unsent.map((each) => each.update),
          [bytes(1), bytes(2)],
        );
        assert.deepStrictEqual(keptCacheFiles(folderPath, fileName), []);
        database.close();
      }),
  );

  it.effect("leaves no file behind when a token is dropped with nothing unsent", () =>
    Effect.gen(function* () {
      const folderPath = makeCacheFolder();
      yield* withCache(folderPath, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveDocSnapshot(ada, engine, notesId, bytes(1));
          yield* cache.forgetAccount(ada, { keepUnsent: true });
        }),
      );
      assert.isFalse(existsSync(path.join(folderPath, cacheFileName(ada))));
    }),
  );
});
