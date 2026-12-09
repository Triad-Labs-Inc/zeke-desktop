import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  cacheMigrations,
  type CachedChannel,
  deviceMetaKeys,
  metaKeys,
  openCacheDb,
} from "../src/lib/cacheDb.ts";
import { nodeSqliteDriver } from "./fakes.ts";

const place = { accountId: "ada", workspaceId: "w1", channelId: "c1" };

const channel = (id: string, overrides: Partial<CachedChannel> = {}): CachedChannel => ({
  id,
  kind: "channel",
  name: id,
  topic: null,
  unreadCount: 0,
  mentionCount: 0,
  isFavorite: false,
  isSlackLinked: false,
  isExternal: false,
  notify: null,
  payload: null,
  latestSequence: 0,
  lastReadSequence: null,
  isHidden: false,
  ...overrides,
});

const message = (sequence: number, position: number) => ({
  messageId: `m${sequence}`,
  sequence,
  position,
  parentMessageId: null,
  payload: JSON.stringify({ text: `hello ${sequence}` }),
});

describe("cacheDb", () => {
  it("migrates a new file to the latest version once, and refuses a newer file", async () => {
    const database = new DatabaseSync(":memory:");
    const cache = await openCacheDb(nodeSqliteDriver(database));
    expect(await cache.schemaVersion()).toBe(cacheMigrations.length);
    // Opening again runs nothing: the tables already exist and would fail to be made twice.
    const again = await openCacheDb(nodeSqliteDriver(database));
    expect(await again.schemaVersion()).toBe(cacheMigrations.length);
    const indexes = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages'")
      .all()
      .map((row) => row["name"]);
    expect(indexes).toEqual(
      expect.arrayContaining(["messages_position_idx", "messages_message_id_idx"]),
    );
    database.exec(`PRAGMA user_version = ${cacheMigrations.length + 1}`);
    await expect(openCacheDb(nodeSqliteDriver(database))).rejects.toThrow(/newer version/);
  });

  it("keeps each account's workspaces apart, in the server's order", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    await cache.replaceWorkspaces("ada", [
      { id: "w2", name: "Beta", role: "member", iconVersion: null },
      { id: "w1", name: "Acme", role: "owner", iconVersion: 3 },
    ]);
    await cache.replaceWorkspaces("bram", [
      { id: "w1", name: "Acme", role: "guest", iconVersion: 3 },
    ]);
    expect((await cache.listWorkspaces("ada")).map(({ id }) => id)).toEqual(["w2", "w1"]);
    expect(await cache.listWorkspaces("bram")).toEqual([
      { id: "w1", name: "Acme", role: "guest", iconVersion: 3 },
    ]);
    await cache.replaceWorkspaces("ada", [
      { id: "w1", name: "Acme", role: "owner", iconVersion: null },
    ]);
    expect((await cache.listWorkspaces("ada")).map(({ id }) => id)).toEqual(["w1"]);
  });

  it("replaces a workspace's channels with their fields", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    const general = channel("general", {
      topic: "Everything",
      unreadCount: 3,
      mentionCount: 1,
      isFavorite: true,
      notify: "mentions",
    });
    const dm = channel("dm-bram", {
      kind: "dm",
      isSlackLinked: true,
      isExternal: true,
      payload: JSON.stringify({ _tag: "Conversation" }),
      latestSequence: 12,
      lastReadSequence: 9,
      isHidden: true,
    });
    await cache.replaceChannels("ada", "w1", [general, dm]);
    expect(await cache.listChannels("ada", "w1")).toEqual([general, dm]);
    expect(await cache.listChannels("ada", "w2")).toEqual([]);
  });

  it("keys messages by sequence and pages them by position, newest first", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    await cache.saveMessages(place, [
      message(1, 100),
      message(2, 200),
      message(3, 300),
      message(4, 400),
    ]);
    // The same sequence again replaces its row, as an edit does.
    await cache.saveMessages(place, [{ ...message(3, 300), payload: '{"text":"edited"}' }]);
    const newest = await cache.listMessages(place, { limit: 2 });
    expect(newest.map(({ sequence }) => sequence)).toEqual([4, 3]);
    expect(newest[1]?.payload).toBe('{"text":"edited"}');
    const older = await cache.listMessages(place, { limit: 10, before: 300 });
    expect(older.map(({ sequence }) => sequence)).toEqual([2, 1]);
    expect((await cache.getMessage("ada", "m2"))?.position).toBe(200);
    expect(await cache.getMessage("bram", "m2")).toBeUndefined();
    expect(await cache.listMessages({ ...place, channelId: "c2" }, { limit: 10 })).toEqual([]);
  });

  it("refuses a second row with the same message id for an account", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    await cache.saveMessages(place, [message(1, 100)]);
    await expect(
      cache.saveMessages(place, [{ ...message(2, 200), messageId: "m1" }]),
    ).rejects.toThrow(/UNIQUE/);
    // The failed write rolled back whole.
    expect(await cache.listMessages(place, { limit: 10 })).toHaveLength(1);
  });

  it("keeps drafts by the shared draft key, forgetting blank ones", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    const box = { ...place, parentMessageId: null };
    const reply = { ...place, parentMessageId: "m1" };
    await cache.saveDraft(box, "Hello", 1);
    await cache.saveDraft(reply, "In thread", 2);
    expect(await cache.getDraft(box)).toBe("Hello");
    expect(await cache.getDraft(reply)).toBe("In thread");
    await cache.saveDraft(box, "Hello again", 3);
    expect(await cache.getDraft(box)).toBe("Hello again");
    await cache.saveDraft(box, "   ", 4);
    expect(await cache.getDraft(box)).toBeUndefined();
  });

  it("queues messages offline and tracks their attempts", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    const queued = {
      workspaceId: "w1",
      channelId: "c1",
      body: "Sent on the train",
      parentMessageId: null,
      broadcastToChannel: false,
    };
    await cache.enqueueMessage("ada", { ...queued, clientMessageId: "b", createdAt: 2 });
    await cache.enqueueMessage("ada", {
      ...queued,
      clientMessageId: "a",
      createdAt: 1,
      parentMessageId: "m1",
      broadcastToChannel: true,
    });
    await cache.enqueueMessage("ada", {
      ...queued,
      clientMessageId: "c",
      createdAt: 3,
      channelId: "c2",
    });
    await expect(
      cache.enqueueMessage("ada", { ...queued, clientMessageId: "a", createdAt: 9 }),
    ).rejects.toThrow(/UNIQUE/);

    expect(
      (await cache.listQueuedMessages("ada")).map(({ clientMessageId }) => clientMessageId),
    ).toEqual(["a", "b", "c"]);
    const inChannel = await cache.listQueuedMessages("ada", { workspaceId: "w1", channelId: "c1" });
    expect(inChannel.map(({ clientMessageId }) => clientMessageId)).toEqual(["a", "b"]);
    expect(inChannel[0]).toMatchObject({
      parentMessageId: "m1",
      broadcastToChannel: true,
      status: "queued",
      attempts: 0,
    });

    await cache.markQueuedSending("ada", "a");
    await cache.markQueuedFailed("ada", "a", "Zeke isn't available right now.");
    expect((await cache.listQueuedMessages("ada"))[0]).toMatchObject({
      status: "failed",
      error: "Zeke isn't available right now.",
      attempts: 1,
    });
    await cache.requeueMessage("ada", "a");
    expect((await cache.listQueuedMessages("ada"))[0]).toMatchObject({
      status: "queued",
      error: null,
    });
    await cache.removeQueuedMessage("ada", "a");
    expect(await cache.listQueuedMessages("ada")).toHaveLength(2);
    expect(await cache.listQueuedMessages("bram")).toEqual([]);
  });

  it("upgrades a version 1 file in place, keeping its rows", async () => {
    const database = new DatabaseSync(":memory:");
    const [first] = cacheMigrations;
    database.exec(`${first ?? ""}; PRAGMA user_version = 1;`);
    database.exec(
      `INSERT INTO channels (account_id, workspace_id, channel_id, position, kind, name)
       VALUES ('ada', 'w1', 'c1', 0, 'channel', 'general')`,
    );
    const cache = await openCacheDb(nodeSqliteDriver(database));
    expect(await cache.schemaVersion()).toBe(cacheMigrations.length);
    expect(await cache.listChannels("ada", "w1")).toEqual([channel("c1", { name: "general" })]);
  });

  it("keeps a workspace's people per account, in the server's order", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    const grace = { userId: "grace", payload: JSON.stringify({ name: "Grace" }) };
    const bram = { userId: "bram", payload: JSON.stringify({ name: "Bram" }) };
    await cache.replaceMembers("ada", "w1", [grace, bram]);
    expect(await cache.listMembers("ada", "w1")).toEqual([grace, bram]);
    expect(await cache.listMembers("bram", "w1")).toEqual([]);
    await cache.replaceMembers("ada", "w1", [bram]);
    expect(await cache.listMembers("ada", "w1")).toEqual([bram]);
  });

  it("keeps the phone's own settings apart from every account", async () => {
    const database = new DatabaseSync(":memory:");
    const cache = await openCacheDb(nodeSqliteDriver(database));
    expect(await cache.getDeviceMeta(deviceMetaKeys.appearance)).toBeUndefined();
    await cache.setDeviceMeta(deviceMetaKeys.appearance, "dark");
    await cache.setDeviceMeta(deviceMetaKeys.appearance, "light");
    await cache.clearAccountData("ada");
    expect(await cache.getDeviceMeta(deviceMetaKeys.appearance)).toBe("light");
  });

  it("keeps meta values per account", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    await cache.setMeta("ada", metaKeys.lastWorkspaceId, "w1");
    await cache.setMeta("ada", metaKeys.lastWorkspaceId, "w2");
    expect(await cache.getMeta("ada", metaKeys.lastWorkspaceId)).toBe("w2");
    expect(await cache.getMeta("bram", metaKeys.lastWorkspaceId)).toBeUndefined();
    await cache.deleteMeta("ada", metaKeys.lastWorkspaceId);
    expect(await cache.getMeta("ada", metaKeys.lastWorkspaceId)).toBeUndefined();
  });

  it("clears every row of a signed-out account and nothing of another", async () => {
    const database = new DatabaseSync(":memory:");
    const cache = await openCacheDb(nodeSqliteDriver(database));
    for (const accountId of ["ada", "bram"]) {
      const own = { ...place, accountId };
      await cache.replaceWorkspaces(accountId, [
        { id: "w1", name: "Acme", role: "member", iconVersion: null },
      ]);
      await cache.replaceChannels(accountId, "w1", [channel("c1")]);
      await cache.replaceMembers(accountId, "w1", [{ userId: "u1", payload: "{}" }]);
      await cache.saveMessages(own, [message(1, 100)]);
      await cache.saveDraft({ ...own, parentMessageId: null }, "draft", 1);
      await cache.enqueueMessage(accountId, {
        clientMessageId: `q-${accountId}`,
        workspaceId: "w1",
        channelId: "c1",
        body: "x",
        parentMessageId: null,
        broadcastToChannel: false,
        createdAt: 1,
      });
      await cache.setMeta(accountId, metaKeys.lastWorkspaceId, "w1");
    }
    await cache.clearAccountData("ada");
    for (const table of [
      "workspaces",
      "channels",
      "members",
      "messages",
      "drafts",
      "offline_queue",
      "kv_meta",
    ]) {
      const accounts = database
        .prepare(`SELECT DISTINCT account_id FROM ${table}`)
        .all()
        .map((row) => row["account_id"]);
      expect({ table, accounts }).toEqual({ table, accounts: ["bram"] });
    }
  });
});
