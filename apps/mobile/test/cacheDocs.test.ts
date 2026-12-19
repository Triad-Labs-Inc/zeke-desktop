import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { cacheMigrations, type DocPlace, openCacheDb } from "../src/lib/cacheDb.ts";
import type { Doc, DocFolder } from "../src/lib/wire.ts";
import { nodeSqliteDriver } from "./fakes.ts";

const docOf = (id: string, title: string): Doc => ({
  _tag: "Doc",
  kind: "doc",
  spaceId: null,
  id,
  title,
  ownerId: "adaUser01",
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
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-02T10:00:00.000Z",
  editedAt: "2026-12-02T10:00:00.000Z",
});

const folderOf = (id: string, name: string): DocFolder => ({
  _tag: "DocFolder",
  id,
  name,
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
});

const place = (docId: string, accountId = "ada", workspaceId = "w1"): DocPlace => ({
  accountId,
  workspaceId,
  docId,
});

const bytes = (...values: ReadonlyArray<number>) => Uint8Array.from(values);

const countRows = (database: DatabaseSync, table: string) =>
  Number(database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.["n"] ?? -1);

describe("cacheDb docs", () => {
  it("creates the doc tables and their indexes, and upgrades an older file in place", async () => {
    const database = new DatabaseSync(":memory:");
    const older = cacheMigrations.slice(0, cacheMigrations.length - 1);
    database.exec(`${older.join(";\n")}; PRAGMA user_version = ${older.length};`);
    database.exec(
      `INSERT INTO workspaces (account_id, workspace_id, position, name, role, icon_version)
       VALUES ('ada', 'w1', 0, 'Acme', 'member', NULL)`,
    );
    const cache = await openCacheDb(nodeSqliteDriver(database));
    expect(await cache.schemaVersion()).toBe(cacheMigrations.length);
    expect((await cache.listWorkspaces("ada")).map(({ id }) => id)).toEqual(["w1"]);
    const indexes = database
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'index' AND (name LIKE 'doc%' OR name LIKE 'unsent_doc%')`,
      )
      .all()
      .map((row) => row["name"]);
    expect(indexes).toEqual(
      expect.arrayContaining([
        "doc_list_docs_position_idx",
        "doc_list_folders_position_idx",
        "unsent_doc_updates_doc_idx",
      ]),
    );
  });

  it("saves a workspace's doc list in the server's order, and tells an empty list from none", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    expect(await cache.loadDocList("ada", "w1")).toBeUndefined();
    await cache.saveDocList("ada", "w1", { docs: [], folders: [] }, 1);
    expect(await cache.loadDocList("ada", "w1")).toEqual({ docs: [], folders: [] });
    const list = {
      docs: [docOf("d2", "Plans"), docOf("d1", "Notes")],
      folders: [folderOf("f2", "Work"), folderOf("f1", "Home")],
    };
    await cache.saveDocList("ada", "w1", list, 2);
    expect(await cache.loadDocList("ada", "w1")).toEqual(list);
    await cache.saveDocList("ada", "w1", { docs: [docOf("d1", "Notes 2")], folders: [] }, 3);
    expect(await cache.loadDocList("ada", "w1")).toEqual({
      docs: [docOf("d1", "Notes 2")],
      folders: [],
    });
    // Another account and another workspace see none of it.
    expect(await cache.loadDocList("bram", "w1")).toBeUndefined();
    expect(await cache.loadDocList("ada", "w2")).toBeUndefined();
  });

  it("reads a saved list that no longer reads as never saved", async () => {
    const database = new DatabaseSync(":memory:");
    const cache = await openCacheDb(nodeSqliteDriver(database));
    await cache.saveDocList("ada", "w1", { docs: [docOf("d1", "Notes")], folders: [] }, 1);
    database.exec(`UPDATE doc_list_docs SET payload = '{"_tag":"Doc","id":"d1"}'`);
    expect(await cache.loadDocList("ada", "w1")).toBeUndefined();
  });

  it("keeps one doc's details without a saved list, in place within a saved one", async () => {
    const database = new DatabaseSync(":memory:");
    const cache = await openCacheDb(nodeSqliteDriver(database));
    expect(await cache.loadCachedDocMeta(place("d1"))).toBeUndefined();
    // Opened before any list was saved: it reads back, and no list reads as saved.
    await cache.saveCachedDocMeta(place("d1"), docOf("d1", "Notes"));
    expect(await cache.loadCachedDocMeta(place("d1"))).toEqual(docOf("d1", "Notes"));
    expect(await cache.loadDocList("ada", "w1")).toBeUndefined();
    expect(await cache.loadCachedDocMeta(place("d1", "bram"))).toBeUndefined();

    // Within a saved list: a listed doc keeps its place, a new one goes last.
    const list = { docs: [docOf("d2", "Plans"), docOf("d1", "Notes")], folders: [] };
    await cache.saveDocList("ada", "w1", list, 1);
    await cache.saveCachedDocMeta(place("d2"), docOf("d2", "Plans v2"));
    await cache.saveCachedDocMeta(place("d3"), docOf("d3", "Shared with me"));
    expect((await cache.loadDocList("ada", "w1"))?.docs.map(({ title }) => title)).toEqual([
      "Plans v2",
      "Notes",
      "Shared with me",
    ]);

    database.exec(`UPDATE doc_list_docs SET payload = '{"_tag":"Doc","id":"d1"}'`);
    expect(await cache.loadCachedDocMeta(place("d1"))).toBeUndefined();
  });

  it("round-trips snapshots and unsent edits as BLOBs, copied, in seq order", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    expect(await cache.loadCachedDoc(place("d1"))).toEqual({ snapshot: undefined, unsent: [] });
    const snapshot = bytes(1, 0, 255, 7);
    await cache.saveDocSnapshot(place("d1"), snapshot, 1);
    const first = await cache.appendUnsentDocUpdate(place("d1"), bytes(10), 2);
    const second = await cache.appendUnsentDocUpdate(place("d1"), bytes(20, 21), 3);
    const other = await cache.appendUnsentDocUpdate(place("d2"), bytes(30), 4);
    const third = await cache.appendUnsentDocUpdate(place("d1"), bytes(40), 5);
    expect(first).toBeLessThan(second);
    expect(second).toBeLessThan(other);
    expect(other).toBeLessThan(third);
    const cached = await cache.loadCachedDoc(place("d1"));
    expect(cached).toEqual({
      snapshot,
      unsent: [
        { seq: first, update: bytes(10) },
        { seq: second, update: bytes(20, 21) },
        { seq: third, update: bytes(40) },
      ],
    });
    // Copies: changing what was read changes nothing stored.
    cached.snapshot?.fill(0);
    expect((await cache.loadCachedDoc(place("d1"))).snapshot).toEqual(snapshot);
    await cache.saveDocSnapshot(place("d1"), bytes(9, 9), 6);
    expect((await cache.loadCachedDoc(place("d1"))).snapshot).toEqual(bytes(9, 9));
  });

  it("never gives a seq twice, even after the newest unsent edit is taken out", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    const first = await cache.appendUnsentDocUpdate(place("d1"), bytes(1), 1);
    const second = await cache.appendUnsentDocUpdate(place("d1"), bytes(2), 2);
    expect(await cache.deleteUnsentDocUpdates(place("d1"), [first, second])).toBe(true);
    const third = await cache.appendUnsentDocUpdate(place("d1"), bytes(3), 3);
    expect(third).toBeGreaterThan(second);
  });

  it("takes out only the acked seqs of the doc named", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    const a = await cache.appendUnsentDocUpdate(place("d1"), bytes(1), 1);
    const b = await cache.appendUnsentDocUpdate(place("d1"), bytes(2), 2);
    const c = await cache.appendUnsentDocUpdate(place("d1"), bytes(3), 3);
    const elsewhere = await cache.appendUnsentDocUpdate(place("d2"), bytes(4), 4);
    expect(await cache.deleteUnsentDocUpdates(place("d1"), [])).toBe(false);
    // Another doc's seq is not this doc's to take out.
    expect(await cache.deleteUnsentDocUpdates(place("d1"), [elsewhere])).toBe(false);
    expect(await cache.deleteUnsentDocUpdates(place("d1"), [a, c])).toBe(true);
    expect((await cache.loadCachedDoc(place("d1"))).unsent).toEqual([{ seq: b, update: bytes(2) }]);
    expect((await cache.loadCachedDoc(place("d2"))).unsent).toEqual([
      { seq: elsewhere, update: bytes(4) },
    ]);
    expect(await cache.docIdsWithUnsentUpdates("ada", "w1")).toEqual(["d1", "d2"]);
  });

  it("forgets one doc's snapshot and unsent edits, and nothing else", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    await cache.saveDocSnapshot(place("d1"), bytes(1), 1);
    await cache.appendUnsentDocUpdate(place("d1"), bytes(2), 1);
    await cache.saveDocSnapshot(place("d2"), bytes(3), 1);
    await cache.saveDocSnapshot(place("d1", "bram"), bytes(4), 1);
    expect(await cache.forgetDoc(place("d1"))).toBe(true);
    expect(await cache.forgetDoc(place("d1"))).toBe(false);
    expect(await cache.loadCachedDoc(place("d1"))).toEqual({ snapshot: undefined, unsent: [] });
    expect((await cache.loadCachedDoc(place("d2"))).snapshot).toEqual(bytes(3));
    expect((await cache.loadCachedDoc(place("d1", "bram"))).snapshot).toEqual(bytes(4));
    expect(await cache.docIdsWithUnsentUpdates("ada", "w1")).toEqual([]);
  });

  it("drops the snapshots of docs no longer listed, unless unsent edits build on them", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    await cache.saveDocList(
      "ada",
      "w1",
      { docs: [docOf("d1", "A"), docOf("d2", "B")], folders: [] },
      1,
    );
    await cache.saveDocSnapshot(place("d1"), bytes(1), 1);
    await cache.saveDocSnapshot(place("d2"), bytes(2), 1);
    await cache.saveDocSnapshot(place("d3"), bytes(3), 1);
    await cache.appendUnsentDocUpdate(place("d3"), bytes(30), 1);
    await cache.saveDocSnapshot(place("d2", "bram"), bytes(4), 1);
    expect(await cache.saveDocList("ada", "w1", { docs: [docOf("d1", "A")], folders: [] }, 2)).toBe(
      true,
    );
    expect((await cache.loadCachedDoc(place("d1"))).snapshot).toEqual(bytes(1));
    expect((await cache.loadCachedDoc(place("d2"))).snapshot).toBeUndefined();
    // Kept for a rescue: its unsent edit may build on items only the snapshot holds.
    expect((await cache.loadCachedDoc(place("d3"))).snapshot).toEqual(bytes(3));
    expect((await cache.loadCachedDoc(place("d2", "bram"))).snapshot).toEqual(bytes(4));
    expect(await cache.saveDocList("ada", "w1", { docs: [docOf("d1", "A")], folders: [] }, 3)).toBe(
      false,
    );
  });

  it("clears every doc row of a signed-out account, and nothing of another", async () => {
    const database = new DatabaseSync(":memory:");
    const cache = await openCacheDb(nodeSqliteDriver(database));
    for (const accountId of ["ada", "bram"]) {
      await cache.saveDocList(
        accountId,
        "w1",
        { docs: [docOf("d1", "A")], folders: [folderOf("f1", "F")] },
        1,
      );
      await cache.saveDocSnapshot(place("d1", accountId), bytes(1), 1);
      await cache.appendUnsentDocUpdate(place("d1", accountId), bytes(2), 1);
    }
    await cache.clearAccountData("ada");
    for (const table of [
      "doc_lists",
      "doc_list_docs",
      "doc_list_folders",
      "doc_snapshots",
      "unsent_doc_updates",
    ]) {
      expect({ table, rows: countRows(database, table) }).toEqual({ table, rows: 1 });
    }
    expect(await cache.loadDocList("ada", "w1")).toBeUndefined();
    expect(await cache.loadCachedDoc(place("d1"))).toEqual({ snapshot: undefined, unsent: [] });
    expect((await cache.loadDocList("bram", "w1"))?.docs).toHaveLength(1);
    expect((await cache.loadCachedDoc(place("d1", "bram"))).unsent).toHaveLength(1);
  });

  it("drops a left workspace's docs and keeps unsent edits through Clear local cache", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    let kept = 0;
    for (const workspaceId of ["w1", "w2"]) {
      await cache.saveDocList("ada", workspaceId, { docs: [docOf("d1", "A")], folders: [] }, 1);
      await cache.saveDocSnapshot(place("d1", "ada", workspaceId), bytes(1), 1);
      await cache.saveDocSnapshot(place("d2", "ada", workspaceId), bytes(2), 1);
      kept = await cache.appendUnsentDocUpdate(place("d2", "ada", workspaceId), bytes(3), 1);
    }
    await cache.clearWorkspaceData("ada", "w1");
    expect(await cache.loadDocList("ada", "w1")).toBeUndefined();
    expect(await cache.loadCachedDoc(place("d2", "ada", "w1"))).toEqual({
      snapshot: undefined,
      unsent: [],
    });
    expect((await cache.loadDocList("ada", "w2"))?.docs).toHaveLength(1);

    await cache.clearRefetchable();
    expect(await cache.loadDocList("ada", "w2")).toBeUndefined();
    expect((await cache.loadCachedDoc(place("d1", "ada", "w2"))).snapshot).toBeUndefined();
    expect(await cache.loadCachedDoc(place("d2", "ada", "w2"))).toEqual({
      snapshot: bytes(2),
      unsent: [{ seq: kept, update: bytes(3) }],
    });
  });
});
