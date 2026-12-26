import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  cacheMigrations,
  type CachedChannel,
  type CachedDraft,
  deviceMetaKeys,
  metaKeys,
  openCacheDb,
} from "../src/lib/cacheDb.ts";
import { cachedDraft, seedDraft, storedDrafts } from "./chatSamples.ts";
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
  pinnedCount: 0,
  ...overrides,
});

const message = (sequence: number, position: number) => ({
  messageId: `m${sequence}`,
  sequence,
  position,
  parentMessageId: null,
  payload: JSON.stringify({ text: `hello ${sequence}` }),
});

/** Every table's rows of each account, for the clears below. */
const fill = async (cache: Awaited<ReturnType<typeof openCacheDb>>) => {
  for (const accountId of ["ada", "bram"]) {
    for (const workspaceId of ["w1", "w2"]) {
      const own = { accountId, workspaceId, channelId: "c1" };
      await cache.replaceChannels(accountId, workspaceId, [channel("c1")]);
      await cache.replaceMembers(accountId, workspaceId, [{ userId: "u1", payload: "{}" }]);
      await cache.saveMessages(own, [message(workspaceId === "w1" ? 1 : 2, 100)]);
      await cache.enqueueMessage(accountId, {
        clientMessageId: `q-${accountId}-${workspaceId}`,
        workspaceId,
        channelId: "c1",
        body: "x",
        parentMessageId: null,
        broadcastToChannel: false,
        createdAt: 1,
      });
    }
    await cache.replaceWorkspaces(accountId, [
      { id: "w1", name: "Acme", role: "member", iconVersion: null },
      { id: "w2", name: "Beta", role: "member", iconVersion: null },
    ]);
    await seedDraft(cache, accountId, "w1", cachedDraft("draft", { channelId: "c1" }));
    await cache.setMeta(accountId, metaKeys.lastWorkspaceId, "w1");
  }
  await cache.setDeviceMeta(deviceMetaKeys.installationId, "install-1");
  await cache.setDeviceMeta(deviceMetaKeys.appearance, "dark");
};

const countRows = (database: DatabaseSync, table: string) =>
  Number(database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.["n"] ?? -1);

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
      {
        id: "w1",
        name: "Acme",
        role: "guest",
        iconVersion: 3,
        linkPreviews: null,
        messageRetention: null,
      },
    ]);
    await cache.replaceWorkspaces("ada", [
      { id: "w1", name: "Acme", role: "owner", iconVersion: null },
    ]);
    expect((await cache.listWorkspaces("ada")).map(({ id }) => id)).toEqual(["w1"]);
  });

  it("keeps a workspace's link previews and message retention, and reads an older row as unsaid", async () => {
    const database = new DatabaseSync(":memory:");
    const [first, second, third] = cacheMigrations;
    database.exec(`${first ?? ""}; ${second ?? ""}; ${third ?? ""}; PRAGMA user_version = 3;`);
    database.exec(
      `INSERT INTO workspaces (account_id, workspace_id, position, name, role, icon_version)
       VALUES ('ada', 'w0', 0, 'Old', 'member', NULL)`,
    );
    const cache = await openCacheDb(nodeSqliteDriver(database));
    expect(await cache.listWorkspaces("ada")).toEqual([
      {
        id: "w0",
        name: "Old",
        role: "member",
        iconVersion: null,
        linkPreviews: null,
        messageRetention: null,
      },
    ]);
    await cache.replaceWorkspaces("ada", [
      { id: "w1", name: "Acme", role: "owner", iconVersion: null, linkPreviews: 0 },
      { id: "w2", name: "Beta", role: "member", iconVersion: null, messageRetention: "30d" },
      { id: "w3", name: "Gamma", role: "member", iconVersion: null, linkPreviews: 1 },
    ]);
    const again = await openCacheDb(nodeSqliteDriver(database));
    expect(
      (await again.listWorkspaces("ada")).map(({ id, linkPreviews, messageRetention }) => ({
        id,
        linkPreviews,
        messageRetention,
      })),
    ).toEqual([
      { id: "w1", linkPreviews: 0, messageRetention: null },
      { id: "w2", linkPreviews: null, messageRetention: "30d" },
      { id: "w3", linkPreviews: 1, messageRetention: null },
    ]);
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

  it("keeps one draft per box with where it stands, and forgets it", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    const own = cachedDraft("Hello", { channelId: "c1", id: "d1" });
    const reply: CachedDraft = {
      ...cachedDraft("In thread", { channelId: "c1", parentMessageId: "m1", id: "d2" }),
      picked: [{ userId: "u1", name: "Bram" }],
      serverUpdatedAt: "2026-12-26T10:00:00.000Z",
      leftPhone: true,
      isChanged: false,
    };
    await seedDraft(cache, "ada", "w1", own);
    await seedDraft(cache, "ada", "w1", reply);
    await seedDraft(cache, "ada", "w1", { ...own, text: "Hello again", updatedAt: 3 });
    const kept = await storedDrafts(cache, "ada", "w1");
    expect(kept).toHaveLength(2);
    expect(kept).toEqual(
      expect.arrayContaining([{ ...own, text: "Hello again", updatedAt: 3 }, reply]),
    );
    expect(await storedDrafts(cache, "bram", "w1")).toEqual([]);
    await cache.writeDrafts("ada", "w1", {
      boxes: [{ channelId: "c1", parentMessageId: null, draft: null }],
      ended: [],
    });
    expect(await storedDrafts(cache, "ada", "w1")).toEqual([reply]);
  });

  it("keeps the drafts an older app wrote, to be sent up like new ones", async () => {
    const database = new DatabaseSync(":memory:");
    database.exec(`${cacheMigrations.slice(0, 7).join(";")}; PRAGMA user_version = 7;`);
    database.exec(
      `INSERT INTO drafts (account_id, draft_key, body, updated_at)
       VALUES ('ada', 'ada w1 c1', 'Half a thought', 5), ('ada', 'ada w1 c1 m1', 'A reply', 6);
       INSERT INTO offline_queue (client_message_id, account_id, workspace_id, channel_id, body, created_at)
       VALUES ('q1', 'ada', 'w1', 'c1', 'Unsent', 1);`,
    );
    const cache = await openCacheDb(nodeSqliteDriver(database));
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const older = { picked: null, channelId: "c1" };
    const kept = await storedDrafts(cache, "ada", "w1");
    const [first = "", second = ""] = kept.map(({ id }) => id);
    expect(first).toMatch(uuid);
    expect(second).toMatch(uuid);
    expect(second).not.toBe(first);
    expect(kept).toEqual([
      cachedDraft("Half a thought", { ...older, id: first, updatedAt: 5 }),
      cachedDraft("A reply", { ...older, id: second, updatedAt: 6, parentMessageId: "m1" }),
    ]);
    expect(await cache.listQueuedMessages("ada")).toMatchObject([
      { body: "Unsent", draftId: null },
    ]);
  });

  it("moves a draft into the queue as one step, and ends it with a message given up", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    const queued = {
      clientMessageId: "q1",
      workspaceId: "w1",
      channelId: "c1",
      body: "Hello",
      parentMessageId: null,
      broadcastToChannel: false,
      createdAt: 1,
      draftId: "d1",
    };
    await seedDraft(cache, "ada", "w1", cachedDraft("Hello", { channelId: "c1", id: "d1" }));
    await seedDraft(cache, "ada", "w2", cachedDraft("Elsewhere", { channelId: "c1", id: "d1" }));
    await cache.enqueueMessage("ada", queued, "d1");
    expect(await storedDrafts(cache, "ada", "w2")).toHaveLength(1);
    expect(await storedDrafts(cache, "ada", "w1")).toEqual([]);
    expect(await cache.listQueuedMessages("ada")).toMatchObject([{ draftId: "d1" }]);
    // The same message cannot be kept twice: then its box keeps its words.
    await seedDraft(cache, "ada", "w1", cachedDraft("More", { channelId: "c1", id: "d2" }));
    await expect(cache.enqueueMessage("ada", queued, "d2")).rejects.toThrow(/UNIQUE/);
    expect(await storedDrafts(cache, "ada", "w1")).toHaveLength(1);

    await cache.discardQueuedMessage("ada", "q1");
    expect(await cache.listQueuedMessages("ada")).toEqual([]);
    expect(await cache.loadDrafts("ada", "w1")).toMatchObject({
      ended: [{ id: "d1", channelId: "c1", parentMessageId: null }],
    });
    await cache.forgetEndedDraft("ada", "w1", "d1");
    expect(await cache.loadDrafts("ada", "w1")).toMatchObject({ ended: [] });
  });

  it("drops the drafts of workspaces the account is no longer in", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    for (const workspaceId of ["w1", "w1x", "w2"]) {
      await seedDraft(cache, "ada", workspaceId, cachedDraft("a", { channelId: "c1" }));
      await seedDraft(cache, "bram", workspaceId, cachedDraft("b", { channelId: "c1" }));
    }
    for (const workspaceId of ["w1", "w1x"]) {
      await cache.writeDrafts("ada", workspaceId, {
        boxes: [],
        ended: [{ id: "d9", channelId: "c1", parentMessageId: null }],
      });
    }
    await cache.keepDraftsOf("ada", ["w1", "w2"]);
    expect(await cache.loadDrafts("ada", "w1x")).toMatchObject({ ended: [] });
    expect((await cache.loadDrafts("ada", "w1")).ended).toHaveLength(1);
    expect(await storedDrafts(cache, "ada", "w1x")).toEqual([]);
    expect(await storedDrafts(cache, "ada", "w1")).toHaveLength(1);
    expect(await storedDrafts(cache, "ada", "w2")).toHaveLength(1);
    expect(await storedDrafts(cache, "bram", "w1x")).toHaveLength(1);
    await cache.keepDraftsOf("ada", []);
    expect(await storedDrafts(cache, "ada", "w1")).toEqual([]);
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
    await cache.setDeviceMetaEntries({
      [deviceMetaKeys.appearance]: "system",
      [deviceMetaKeys.sessionReplayEnabled]: "1",
    });
    expect(await cache.getDeviceMeta(deviceMetaKeys.appearance)).toBe("system");
    expect(await cache.getDeviceMeta(deviceMetaKeys.sessionReplayEnabled)).toBe("1");
    await expect(cache.setDeviceMetaEntries({})).resolves.toBeUndefined();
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
      await seedDraft(cache, accountId, "w1", cachedDraft("draft", { channelId: "c1" }));
      await cache.writeDrafts(accountId, "w1", {
        boxes: [],
        ended: [{ id: "d9", channelId: "c1", parentMessageId: null }],
      });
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
      "ended_drafts",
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

  it("clears what the server answers again, keeping the queue, drafts, workspaces and the installation id", async () => {
    const database = new DatabaseSync(":memory:");
    const cache = await openCacheDb(nodeSqliteDriver(database));
    await fill(cache);
    await cache.clearRefetchable();
    const counts = Object.fromEntries(
      [
        "channels",
        "members",
        "messages",
        "offline_queue",
        "drafts",
        "workspaces",
        "kv_meta",
        "device_meta",
      ].map((table) => [table, countRows(database, table)]),
    );
    expect(counts).toEqual({
      channels: 0,
      members: 0,
      messages: 0,
      offline_queue: 4,
      drafts: 2,
      workspaces: 4,
      kv_meta: 2,
      device_meta: 2,
    });
    expect(await cache.getDeviceMeta(deviceMetaKeys.installationId)).toBe("install-1");
    expect(
      (await cache.listQueuedMessages("ada")).map(({ clientMessageId }) => clientMessageId),
    ).toEqual(["q-ada-w1", "q-ada-w2"]);
    // The cache keeps working after it.
    await cache.replaceChannels("ada", "w1", [channel("c2")]);
    expect((await cache.listChannels("ada", "w1")).map(({ id }) => id)).toEqual(["c2"]);
  });

  it("drops one left workspace's rows, drafts and unsent messages, and nothing of another workspace or account", async () => {
    const database = new DatabaseSync(":memory:");
    const cache = await openCacheDb(nodeSqliteDriver(database));
    await fill(cache);
    // A thread's draft in the left workspace, one in another workspace, and
    // one in a workspace whose id starts with the left one's.
    await seedDraft(
      cache,
      "ada",
      "w1",
      cachedDraft("reply", { channelId: "c1", parentMessageId: "m1" }),
    );
    await seedDraft(cache, "ada", "w2", cachedDraft("other", { channelId: "c1" }));
    await seedDraft(cache, "ada", "w1x", cachedDraft("near", { channelId: "c1" }));
    for (const [accountId, workspaceId] of [
      ["ada", "w1"],
      ["ada", "w1x"],
      ["bram", "w1"],
    ] as const) {
      await cache.setMeta(accountId, metaKeys.savedInProgress(workspaceId), "4");
    }
    await cache.clearWorkspaceData("ada", "w1");
    expect(await cache.getMeta("ada", metaKeys.savedInProgress("w1"))).toBeUndefined();
    expect(await cache.getMeta("ada", metaKeys.savedInProgress("w1x"))).toBe("4");
    expect(await cache.getMeta("bram", metaKeys.savedInProgress("w1"))).toBe("4");
    for (const table of ["channels", "members", "messages", "offline_queue"]) {
      const places = database
        .prepare(`SELECT account_id, workspace_id FROM ${table} ORDER BY account_id, workspace_id`)
        .all()
        .map((row) => `${String(row["account_id"])}/${String(row["workspace_id"])}`);
      expect({ table, places }).toEqual({ table, places: ["ada/w2", "bram/w1", "bram/w2"] });
    }
    expect(await storedDrafts(cache, "ada", "w1")).toEqual([]);
    expect(await storedDrafts(cache, "ada", "w2")).toMatchObject([{ text: "other" }]);
    expect(await storedDrafts(cache, "ada", "w1x")).toMatchObject([{ text: "near" }]);
    expect(await storedDrafts(cache, "bram", "w1")).toMatchObject([{ text: "draft" }]);
    expect(countRows(database, "drafts")).toBe(3);
    expect(await cache.getDeviceMeta(deviceMetaKeys.installationId)).toBe("install-1");
  });

  it("updates channel read state and notify in place scoped to account and workspace", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    const c1 = {
      ...channel("c1"),
      isFavorite: true,
      payload: JSON.stringify({ id: "c1", name: "general" }),
      latestSequence: 1,
      lastReadSequence: 1,
      unreadCount: 0,
      mentionCount: 0,
      notify: "usual",
    };
    const c2 = {
      ...channel("c2"),
      payload: JSON.stringify({ id: "c2", name: "random" }),
      latestSequence: 5,
      lastReadSequence: 3,
      unreadCount: 2,
      mentionCount: 1,
      notify: "all",
    };
    await cache.replaceChannels("ada", "w1", [c1, c2]);
    await cache.replaceChannels("bram", "w1", [c1]);

    await cache.updateChannelReadState("ada", "w1", "c1", {
      latestSequence: 10,
      lastReadSequence: 4,
      unreadCount: 6,
      mentionCount: 2,
    });
    await cache.updateChannelNotify("ada", "w1", "c1", "nothing");

    const adaAfterSingle = await cache.listChannels("ada", "w1");
    expect(adaAfterSingle).toEqual([
      {
        ...c1,
        latestSequence: 10,
        lastReadSequence: 4,
        unreadCount: 6,
        mentionCount: 2,
        notify: "nothing",
      },
      c2,
    ]);
    // Other account untouched.
    expect(await cache.listChannels("bram", "w1")).toEqual([c1]);

    await cache.updateChannelReadStates("ada", "w1", [
      {
        channelId: "c1",
        latestSequence: 11,
        lastReadSequence: 11,
        unreadCount: 0,
        mentionCount: 0,
        notify: "mentions",
      },
      {
        channelId: "c2",
        latestSequence: 5,
        lastReadSequence: 5,
        unreadCount: 0,
        mentionCount: 0,
        notify: null,
      },
    ]);
    expect(await cache.listChannels("ada", "w1")).toEqual([
      {
        ...c1,
        latestSequence: 11,
        lastReadSequence: 11,
        unreadCount: 0,
        mentionCount: 0,
        notify: "mentions",
      },
      {
        ...c2,
        latestSequence: 5,
        lastReadSequence: 5,
        unreadCount: 0,
        mentionCount: 0,
        notify: null,
      },
    ]);
  });

  it("batches multi-chunk inserts for channels, members, and messages under SQLite param limits", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    const manyChannels = Array.from({ length: 120 }, (_, i) => channel(`c-${i}`));
    await cache.replaceChannels("ada", "w1", manyChannels);
    const listedChannels = await cache.listChannels("ada", "w1");
    expect(listedChannels).toHaveLength(120);
    expect(listedChannels[0]?.id).toBe("c-0");
    expect(listedChannels[119]?.id).toBe("c-119");

    const manyMembers = Array.from({ length: 200 }, (_, i) => ({
      userId: `u-${i}`,
      payload: JSON.stringify({ userId: `u-${i}` }),
    }));
    await cache.replaceMembers("ada", "w1", manyMembers);
    expect(await cache.listMembers("ada", "w1")).toHaveLength(200);

    const manyMessages = Array.from({ length: 150 }, (_, i) => message(i + 1, (i + 1) * 10));
    await cache.saveMessages(place, manyMessages);
    expect(await cache.listMessages(place, { limit: 200 })).toHaveLength(150);

    await cache.removeMessages(
      "ada",
      Array.from({ length: 150 }, (_, i) => `m${i + 1}`),
    );
    expect(await cache.listMessages(place, { limit: 200 })).toEqual([]);
  });
});
