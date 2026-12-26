import { assert, describe, it } from "@effect/vitest";
import { mergedDocState } from "@zeke/doc-sync";
import type { Doc, DocFolder, WorkspaceView } from "@zeke/shared";
import { DateTime, Effect, Layer, Logger } from "effect";
import { existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import * as Y from "yjs";
import { Cache } from "../src/main/cache/Cache.ts";
import { openCacheDatabase, readCarriedFrom } from "../src/main/cache/cacheDatabase.ts";
import { makeDocRows, noCarriedDocs } from "../src/main/cache/cacheDocs.ts";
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
const otherId = "30000000-0000-4000-8000-000000000003";
const folderId = "40000000-0000-4000-8000-000000000001";

/** A Yjs doc whose text is `text`, as one update. */
const textState = (text: string) => {
  const ydoc = new Y.Doc();
  ydoc.getText("t").insert(0, text);
  return { ydoc, state: Y.encodeStateAsUpdate(ydoc) };
};

/** The update that appends `text` to `ydoc`'s text. */
const appendText = (ydoc: Y.Doc, text: string) => {
  const before = Y.encodeStateVector(ydoc);
  const field = ydoc.getText("t");
  field.insert(field.length, text);
  return Y.encodeStateAsUpdate(ydoc, before);
};

/** The text of a merged Yjs state. */
const textOfState = (state: Uint8Array) => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, state);
  return ydoc.getText("t").toJSON();
};

const at = DateTime.makeUnsafe(Date.UTC(2026, 11, 1, 12, 0, 0));

const doc = (id: string, title: string): Doc => ({
  _tag: "Doc",
  id,
  kind: "doc",
  spaceId: null,
  title,
  ownerId: ada,
  ownerName: "Ada",
  isOwner: true,
  isShared: false,
  hasPublicLink: false,
  role: "edit",
  folderId: null,
  sharedChannelIds: [],
  sharedChannels: [],
  sharedPeople: [],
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
  queueOnFile: false,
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
    assert.isAtMost(docsLayoutVersion, cacheLayoutVersion);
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

  it("read a list saved before docs carried who they are shared with as never saved", () => {
    const { filePath, database } = openFresh();
    database.replaceWorkspaces([workspace(engine, "Engine")]);
    database.docs.saveDocList(engine, { docs: [doc(notesId, "Notes")], folders: [] }, 1);
    database.close();
    const raw = new DatabaseSync(filePath);
    const saved = raw.prepare("SELECT doc FROM doc_list_docs").get()?.["doc"];
    const parsed: unknown = JSON.parse(String(saved));
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error("A saved doc is a JSON object.");
    }
    const newer = new Set(["ownerName", "sharedChannels", "sharedPeople"]);
    const older = Object.fromEntries(Object.entries(parsed).filter(([key]) => !newer.has(key)));
    raw.prepare("UPDATE doc_list_docs SET doc = ?").run(JSON.stringify(older));
    raw.close();

    const after = openCacheDatabase(filePath);
    assert.isUndefined(after.docs.docList(engine));
    // The file is still in use: nothing else of it was dropped.
    assert.deepStrictEqual(
      after.workspaces().map((each) => each.id),
      [engine],
    );
    after.close();
  });

  it("read a list saved before docs carried whether they have a public link as never saved", () => {
    const { filePath, database } = openFresh();
    database.replaceWorkspaces([workspace(engine, "Engine")]);
    database.docs.saveDocList(engine, { docs: [doc(notesId, "Notes")], folders: [] }, 1);
    database.close();
    const raw = new DatabaseSync(filePath);
    const saved = raw.prepare("SELECT doc FROM doc_list_docs").get()?.["doc"];
    const parsed: unknown = JSON.parse(String(saved));
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error("A saved doc is a JSON object.");
    }
    const older = Object.fromEntries(
      Object.entries(parsed).filter(([key]) => key !== "hasPublicLink"),
    );
    raw.prepare("UPDATE doc_list_docs SET doc = ?").run(JSON.stringify(older));
    raw.close();

    const after = openCacheDatabase(filePath);
    assert.isUndefined(after.docs.docList(engine));
    assert.deepStrictEqual(
      after.workspaces().map((each) => each.id),
      [engine],
    );
    after.close();
  });

  it("number unsent edits in the order written, and take out only those acknowledged", () => {
    const { database } = openFresh();
    const first = database.docs.appendUnsent(engine, notesId, bytes(1, 2), 10, "doc");
    const second = database.docs.appendUnsent(engine, notesId, bytes(3), 11, "doc");
    const other = database.docs.appendUnsent(engine, planId, bytes(4), 12, "doc");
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

  it("write removals and carries durably, and keep hot edit appends/acks off per-call fullfsync", () => {
    const { filePath, database } = openFresh();
    database.close();
    const raw = new DatabaseSync(filePath);
    const durable: Array<string> = [];
    const rows = makeDocRows(raw, (work) => {
      durable.push("durably");
      return work();
    });
    rows.forgetDoc(engine, notesId);
    rows.replaceCarried(noCarriedDocs);
    assert.strictEqual(durable.length, 2);
    // High-frequency keystroke appends and idempotent Acks write at NORMAL;
    // `Cache.ts` coalesces their disk sync via `truncateSoon` (`checkpoint_fullfsync`).
    const seq = rows.appendUnsent(engine, notesId, bytes(1), 1, "doc");
    rows.deleteUnsent(engine, notesId, [seq]);
    rows.saveSnapshot(engine, notesId, bytes(2), 2);
    rows.saveDocList(engine, { docs: [], folders: [] }, 3);
    assert.strictEqual(durable.length, 2);
    raw.close();
  });

  it("go with their workspace, and come back after an empty list", () => {
    const { database } = openFresh();
    database.replaceWorkspaces([workspace(engine, "Engine"), workspace(compilers, "Compilers")]);
    database.docs.saveDocList(engine, { docs: [doc(notesId, "Notes")], folders: [] }, 1);
    database.docs.saveSnapshot(engine, notesId, bytes(5), 1);
    database.docs.appendUnsent(engine, notesId, bytes(6), 1, "doc");
    database.docs.appendUnsent(compilers, planId, bytes(7), 1, "doc");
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
          const first = yield* cache.appendUnsentDocUpdate(ada, engine, notesId, bytes(2), "doc");
          const second = yield* cache.appendUnsentDocUpdate(ada, engine, notesId, bytes(3), "doc");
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
          yield* cache.appendUnsentDocUpdate(ada, engine, notesId, bytes(2), "doc");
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
          yield* cache.appendUnsentDocUpdate(ada, engine, notesId, bytes(2), "doc");
          yield* cache.forgetAccount(ada);
        }),
      );
      assert.isFalse(existsSync(path.join(folderPath, cacheFileName(ada))));
    }),
  );

  it.effect(
    "keeps unsent doc edits and their docs' snapshots, and nothing else, when a token is dropped",
    () =>
      Effect.gen(function* () {
        const folderPath = makeCacheFolder();
        yield* withCache(folderPath, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveDocList(ada, engine, {
              docs: [doc(notesId, "Notes"), doc(otherId, "Other")],
              folders: [],
            });
            yield* cache.saveDocSnapshot(ada, engine, notesId, bytes(1));
            yield* cache.saveDocSnapshot(ada, engine, otherId, bytes(5));
            yield* cache.appendUnsentDocUpdate(ada, engine, notesId, bytes(2, 2), "doc");
            yield* cache.appendUnsentDocUpdate(ada, compilers, planId, bytes(3), "doc");
            // A 401: server copies go, the person's own writing stays.
            yield* cache.forgetAccount(ada, { keepUnsent: true });
          }),
        );
        const filePath = path.join(folderPath, cacheFileName(ada));
        assert.deepStrictEqual(
          readCarriedFrom(filePath, "").docs.updates.map((each) => [each.docId, each.update]),
          [
            [notesId, bytes(2, 2)],
            [planId, bytes(3)],
          ],
        );
        // Signed in again: the edits are there to send, with the snapshot they
        // may build on; the other copies are not.
        const back = yield* withCache(folderPath, (cache) =>
          Effect.gen(function* () {
            yield* cache.allowAccount(ada);
            return {
              list: yield* cache.docList(ada, engine),
              doc: yield* cache.cachedDoc(ada, engine, notesId),
              other: yield* cache.cachedDoc(ada, engine, otherId),
            };
          }),
        );
        assert.isUndefined(back.list);
        assert.deepStrictEqual(back.doc.snapshot, bytes(1));
        assert.deepStrictEqual(back.other, { snapshot: undefined, unsent: [] });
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
          // An open doc holds seqs 2 and 3, sent; 1 was stored by the room.
          yield* cache.appendUnsentDocUpdate(ada, engine, notesId, bytes(1), "doc");
          yield* cache.appendUnsentDocUpdate(ada, engine, notesId, bytes(2, 2), "doc");
          yield* cache.appendUnsentDocUpdate(ada, engine, notesId, bytes(3, 3), "doc");
          yield* cache.deleteUnsentDocUpdates(ada, engine, notesId, [1]);
          // Memory holds the file's whole queue, so the file kept aside is held.
          yield* cache.unsentMessages(ada);
          // The file is damaged under the running app: kept aside, built again.
          const raw = new DatabaseSync(path.join(folderPath, cacheFileName(ada)));
          raw.exec("DROP TABLE channels");
          raw.close();
          yield* cache.channels(ada, engine);
          const carried = yield* cache.cachedDoc(ada, engine, notesId);
          return {
            ...carried,
            next: yield* cache.appendUnsentDocUpdate(ada, engine, notesId, bytes(4, 4), "doc"),
          };
        }),
      );
      // The same seqs on the new file, so the open doc's acks still name them.
      assert.deepStrictEqual(after.unsent, [
        { seq: 2, update: bytes(2, 2) },
        { seq: 3, update: bytes(3, 3) },
      ]);
      assert.strictEqual(after.next, 4);
      // On the new file, so the kept file could go.
      assert.deepStrictEqual(keptCacheFiles(folderPath, cacheFileName(ada)), []);
      const reopened = yield* withCache(folderPath, (cache) =>
        cache.cachedDoc(ada, engine, notesId),
      );
      assert.deepStrictEqual(
        reopened.unsent.map((each) => each.update),
        [bytes(2, 2), bytes(3, 3), bytes(4, 4)],
      );
    }),
  );

  it.effect("carries unsent doc edits over from a file found damaged at start-up", () =>
    Effect.gen(function* () {
      const folderPath = makeCacheFolder();
      yield* withCache(folderPath, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.appendUnsentDocUpdate(ada, engine, notesId, bytes(3), "doc");
          yield* cache.appendUnsentDocUpdate(ada, compilers, planId, bytes(4, 4), "doc");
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
          database.docs.appendUnsent(engine, notesId, edit, 1, "doc");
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
            carryDocs: (docs: Parameters<typeof database.docs.carryDocs>[0]) => {
              carries += 1;
              if (carries === 2) {
                throw Object.assign(new Error("database or disk is full"), {
                  code: "ERR_SQLITE_ERROR",
                  errcode: 13,
                });
              }
              database.docs.carryDocs(docs);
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

  it.effect("rebuilds unsent text that builds on its snapshot after a token is dropped", () =>
    Effect.gen(function* () {
      const folderPath = makeCacheFolder();
      // "A" is in the snapshot (the room has it); "B", typed after it, is unsent.
      const { ydoc, state } = textState("A");
      const typedB = appendText(ydoc, "B");
      yield* withCache(folderPath, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveDocSnapshot(ada, engine, notesId, state);
          yield* cache.appendUnsentDocUpdate(ada, engine, notesId, typedB, "doc");
          // Another doc's copy, with nothing unsent: a server copy.
          yield* cache.saveDocSnapshot(ada, engine, otherId, textState("Secret").state);
          // A 401: the file is reduced to the queue (`reduceToQueue`).
          yield* cache.forgetAccount(ada, { keepUnsent: true });
        }),
      );
      // The other doc's snapshot is gone from the reduced file itself.
      const raw = new DatabaseSync(path.join(folderPath, cacheFileName(ada)), { readOnly: true });
      const kept = raw
        .prepare("SELECT doc_id FROM doc_snapshots ORDER BY doc_id")
        .all()
        .map((row) => row["doc_id"]);
      raw.close();
      assert.deepStrictEqual(kept, [notesId]);
      const [notes, other] = yield* withCache(folderPath, (cache) =>
        Effect.gen(function* () {
          yield* cache.allowAccount(ada);
          return [
            yield* cache.cachedDoc(ada, engine, notesId),
            yield* cache.cachedDoc(ada, engine, otherId),
          ] as const;
        }),
      );
      assert.strictEqual(textOfState(mergedDocState(notes.snapshot, notes.unsent)), "AB");
      assert.deepStrictEqual(other, { snapshot: undefined, unsent: [] });
    }),
  );

  it("carry unsent edits over under their own seqs, once, and the next edit after them", () => {
    const from = openFresh();
    from.database.docs.appendUnsent(engine, notesId, bytes(1), 1, "doc");
    const second = from.database.docs.appendUnsent(engine, notesId, bytes(2), 2, "doc");
    const third = from.database.docs.appendUnsent(engine, notesId, bytes(3), 3, "doc");
    from.database.docs.deleteUnsent(engine, notesId, [1]);
    from.database.close();
    assert.deepStrictEqual([second, third], [2, 3]);
    const carried = readCarriedFrom(from.filePath, ada).docs;

    const to = openFresh();
    to.database.docs.carryDocs(carried);
    // A carry tried again (its kept file did not go) adds nothing twice.
    to.database.docs.carryDocs(carried);
    assert.deepStrictEqual(to.database.docs.cachedDoc(engine, notesId).unsent, [
      { seq: 2, update: bytes(2) },
      { seq: 3, update: bytes(3) },
    ]);
    assert.strictEqual(to.database.docs.appendUnsent(engine, notesId, bytes(4), 4, "doc"), 4);

    // Into a file that holds another edit under seq 2: that one keeps it.
    const busy = openFresh();
    busy.database.docs.appendUnsent(engine, planId, bytes(9), 1, "doc");
    busy.database.docs.appendUnsent(engine, planId, bytes(9, 9), 1, "doc");
    busy.database.docs.carryDocs(carried);
    assert.deepStrictEqual(busy.database.docs.cachedDoc(engine, planId).unsent, [
      { seq: 1, update: bytes(9) },
      { seq: 2, update: bytes(9, 9) },
    ]);
    assert.deepStrictEqual(busy.database.docs.cachedDoc(engine, notesId).unsent, [
      { seq: 3, update: bytes(2) },
      { seq: 4, update: bytes(3) },
    ]);
    to.database.close();
    busy.database.close();
  });

  it("carry a kind this app does not know as it is, and read it as none", () => {
    const from = openFresh();
    from.database.docs.appendUnsent(engine, notesId, bytes(1), 1, "sheets");
    from.database.close();
    // A newer app's kind, written behind this one's back.
    const raw = new DatabaseSync(from.filePath);
    raw.exec("UPDATE unsent_doc_updates SET kind = 'canvas'");
    raw.close();
    const carried = readCarriedFrom(from.filePath, ada).docs;
    assert.deepStrictEqual(
      carried.updates.map((each) => each.kind),
      ["canvas"],
    );

    const to = openFresh();
    to.database.docs.carryDocs(carried);
    assert.strictEqual(to.database.docs.unsentKind(engine, notesId), undefined);
    // Carried on again, it is still that kind.
    to.database.close();
    assert.deepStrictEqual(
      readCarriedFrom(to.filePath, ada).docs.updates.map((each) => each.kind),
      ["canvas"],
    );
  });

  it("give the unsent edits of each listed doc the kind its list names, in one write", () => {
    const { filePath, database } = openFresh();
    database.docs.appendUnsent(engine, notesId, bytes(1), 1, "doc");
    database.docs.appendUnsent(engine, notesId, bytes(2), 2, "doc");
    database.docs.appendUnsent(engine, planId, bytes(3), 3, "doc");
    database.docs.appendUnsent(engine, otherId, bytes(4), 4, "doc");
    database.docs.appendUnsent(compilers, notesId, bytes(5), 5, "doc");
    const listed = new Map([
      [notesId, "sheets" as const],
      [planId, "doc" as const],
    ]);

    // Another connection holds the write lock: a list that changes no kind
    // writes nothing, so it never waits for it; one that does fails busy.
    const other = new DatabaseSync(filePath);
    other.exec("BEGIN IMMEDIATE");
    database.docs.setUnsentKinds(engine, new Map([[notesId, "doc"]]));
    assert.throws(() => database.docs.setUnsentKinds(engine, listed));
    other.exec("ROLLBACK");
    other.close();

    database.docs.setUnsentKinds(engine, listed);
    assert.strictEqual(database.docs.unsentKind(engine, notesId), "sheets");
    assert.strictEqual(database.docs.unsentKind(engine, planId), "doc");
    // A doc the list does not name, or another workspace's, keeps its kind.
    assert.strictEqual(database.docs.unsentKind(engine, otherId), "doc");
    assert.strictEqual(database.docs.unsentKind(compilers, notesId), "doc");
    // Its oldest edit too, so the latest is not the only one of the kind.
    database.docs.deleteUnsent(engine, notesId, [2]);
    assert.strictEqual(database.docs.unsentKind(engine, notesId), "sheets");
    database.close();
  });

  it("drop the snapshots of docs a refreshed list no longer has, unless they have unsent edits", () => {
    const { database } = openFresh();
    database.docs.saveDocList(
      engine,
      { docs: [doc(notesId, "Notes"), doc(planId, "Plan"), doc(otherId, "Other")], folders: [] },
      1,
    );
    database.docs.saveSnapshot(engine, notesId, bytes(1), 1);
    database.docs.saveSnapshot(engine, planId, bytes(2), 1);
    database.docs.saveSnapshot(engine, otherId, bytes(3), 1);
    database.docs.saveSnapshot(compilers, notesId, bytes(4), 1);
    const unsent = database.docs.appendUnsent(engine, planId, bytes(5), 1, "doc");
    // Notes and Plan were unshared from Ada: neither is listed now.
    const removed = database.docs.saveDocList(
      engine,
      { docs: [doc(otherId, "Other")], folders: [] },
      2,
    );
    assert.isTrue(removed);
    assert.deepStrictEqual(database.docs.cachedDoc(engine, notesId), {
      snapshot: undefined,
      unsent: [],
    });
    // Plan keeps its copy and its edit, for a rescue.
    assert.deepStrictEqual(database.docs.cachedDoc(engine, planId), {
      snapshot: bytes(2),
      unsent: [{ seq: unsent, update: bytes(5) }],
    });
    assert.deepStrictEqual(database.docs.cachedDoc(engine, otherId).snapshot, bytes(3));
    // Another workspace's copies are not this list's.
    assert.deepStrictEqual(database.docs.cachedDoc(compilers, notesId).snapshot, bytes(4));
    assert.isFalse(
      database.docs.saveDocList(engine, { docs: [doc(otherId, "Other")], folders: [] }, 3),
    );
    database.close();
  });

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
