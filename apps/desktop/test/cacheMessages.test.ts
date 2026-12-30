import { assert, describe, it } from "@effect/vitest";
import type { ChannelView, Message } from "@zeke/shared";
import { DateTime } from "effect";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import {
  changesKnownOfRunsSql,
  heldPastRetentionSql,
  openCacheDatabase,
} from "../src/main/cache/cacheDatabase.ts";
import { cacheFileName, prepareCacheFile } from "../src/main/cache/cacheFiles.ts";
import { messageRowStatements } from "../src/main/cache/cacheMessages.ts";
import { cacheLayoutVersion } from "../src/main/cache/cacheMigrations.ts";
import {
  asPosition,
  beforePageStretch,
  feedPageStretch,
  newestPageStretch,
  type PlacedMessage,
  sentStretch,
  threadCursorOf,
  threadPageClaim,
} from "../src/main/cache/messageRuns.ts";
import {
  cachedMessages,
  makeCacheFolder,
  removeCacheFolders,
  toLayout10,
  toLayout13,
  toLayout14,
  toLayout15,
  toLayout16,
  migrateKeepingRuns,
  toLayout17,
  toLayout18,
  toLayout19,
  toLayout31,
} from "./cacheFakes.ts";

/**
 * The cache's message rows with threads, on a real file: every statement
 * on message rows uses its index (its query plan, checked here), a run
 * whose newest rows are replies reads its main list without them, a
 * thread's replies are read and known by the rule of `messageRuns.ts`, and
 * a parent's summary only moves forward.
 */

afterEach(removeCacheFolders);

const ada = "adaUserId0000000000000000000000a";
const engine = "00000000-0000-4000-8000-000000000001";
const generalId = "20000000-0000-4000-8000-000000000001";

const general: ChannelView = {
  id: generalId,
  name: "general",
  visibility: "public",
  isGeneral: true,
  isInChannel: true,
  isCreator: false,
  memberCount: 3,
  conversation: null,
};

const uuid = (prefix: number, sequence: number) =>
  `${String(prefix).padStart(8, "0")}-0000-4000-8000-${String(sequence).padStart(12, "0")}`;

const written = (sequence: number): PlacedMessage => ({
  _tag: "Message",
  id: uuid(3, sequence),
  channelId: generalId,
  sequence,
  position: sequence,
  clientMessageId: uuid(4, sequence),
  author: { _tag: "Person", userId: "grace", name: "Grace", image: null },
  text: `Message ${sequence}`,
  createdAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 27) + sequence * 1000),
  event: null,
  thread: null,
  reply: null,
  mentions: null,
  mentionsReader: false,
});

/** Reply `sequence` to `parent`, the thread's `count`-th, also in the channel when `also`. */
const replyTo = (
  parent: PlacedMessage,
  sequence: number,
  count: number,
  also = false,
): PlacedMessage => ({
  ...written(sequence),
  reply: {
    parentMessageId: parent.id,
    parentSequence: parent.sequence,
    parentExcerpt: parent.text,
    parentExcerptCut: false,
    alsoInChannel: also,
    thread: {
      replyCount: count,
      lastReplyAt: written(sequence).createdAt,
      lastReplySequence: sequence,
      recentRepliers: [],
      following: false,
      lastSeenSequence: 0,
    },
  },
});

const openFile = () => {
  const folder = makeCacheFolder();
  const filePath = prepareCacheFile(folder, cacheFileName(ada));
  const database = openCacheDatabase(filePath);
  database.replaceWorkspaces([{ id: engine, name: "Analytical Engine", role: "member" }]);
  database.replaceChannels(engine, [general], []);
  return { filePath, database };
};

const feed = (messages: ReadonlyArray<PlacedMessage>, after: number) =>
  feedPageStretch(
    { _tag: "MessagePage", messages, latestSequence: 0, latestPosition: 0, hasMore: false },
    asPosition(after),
  );

/** How many parameters `sql` takes: each `?`, and each numbered `?N` once. */
const parameterCount = (sql: string) =>
  (sql.match(/\?(?!\d)/g) ?? []).length + new Set(sql.match(/\?\d+/g) ?? []).size;

describe("the statements on message rows", () => {
  it("each go through an index, never scanning the messages", () => {
    const { filePath, database } = openFile();
    const raw = new DatabaseSync(filePath);
    try {
      for (const [name, sql] of Object.entries(messageRowStatements)) {
        const plan = raw
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...Array.from({ length: parameterCount(sql) }, () => null))
          .map((row) => String(row["detail"]));
        const text = plan.join(" | ");
        assert.notMatch(text, /SCAN (m|messages)\b(?! USING)/, `${name}: ${text}`);
        if (name === "newestMainList" || name === "mainListBefore") {
          // By position, through the main list's index, never the replies:
          // not the unique key, which holds every row.
          assert.include(
            text,
            "messages_main_list_position_idx (run_id=? AND position>? AND position<?)",
            `${name}: ${text}`,
          );
          assert.notInclude(text, "TEMP B-TREE", `${name}: ${text}`);
        }
        if (name === "threadReplies") {
          // By the thread's sequence cursor, in the order of its positions.
          assert.include(
            text,
            "messages_thread_idx (run_id=? AND parent_message_id=? AND sequence<?)",
            `${name}: ${text}`,
          );
          assert.notInclude(text, "TEMP B-TREE", `${name}: ${text}`);
        }
        if (name === "laterReplies") {
          // One range of the primary key, newest first: what arrived since.
          assert.include(
            text,
            "sqlite_autoindex_messages_1 (run_id=? AND sequence>?)",
            `${name}: ${text}`,
          );
          assert.notInclude(text, "TEMP B-TREE", `${name}: ${text}`);
        }
        if (name === "seenById" || name === "followById") {
          assert.include(text, "messages_thread_parent_idx", `${name}: ${text}`);
        }
        if (name === "replyExcerpts") {
          assert.include(text, "messages_also_sent_idx", `${name}: ${text}`);
          assert.notInclude(text, "messages_thread_idx", `${name}: ${text}`);
        }
        if (
          [
            "parent",
            "summaryForward",
            "seenForward",
            "seenFromServer",
            "setKnownFrom",
            "summaryIn",
            "applyChange",
            "editedIn",
            "rowState",
            "summaryOutright",
          ].includes(name)
        ) {
          assert.include(
            text,
            "sqlite_autoindex_messages_1 (run_id=? AND sequence=?)",
            `${name}: ${text}`,
          );
        }
      }
    } finally {
      raw.close();
      database.close();
    }
  });
});

describe("the channels with a run", () => {
  it("are read through the workspace's index, with how far their changes are known", () => {
    const { filePath, database } = openFile();
    const raw = new DatabaseSync(filePath);
    try {
      const plan = raw
        .prepare(`EXPLAIN QUERY PLAN ${changesKnownOfRunsSql}`)
        .all(null)
        .map((row) => String(row["detail"]))
        .join(" | ");
      assert.include(plan, "channels_workspace_id_idx", plan);
    } finally {
      raw.close();
    }
    // A channel with no message saved has no run to catch up.
    assert.deepStrictEqual(database.changesKnownOfRuns(engine), new Map());
    database.saveMessages(engine, generalId, pageAt([written(1)], 1, 4));
    assert.deepStrictEqual(database.changesKnownOfRuns(engine), new Map([[generalId, 4]]));
    // Emptied, it has none again.
    assert.isTrue(database.emptyRun(engine, generalId));
    assert.deepStrictEqual(database.changesKnownOfRuns(engine), new Map());
    assert.isUndefined(database.newestMessages(engine, generalId, 50));
    assert.isTrue(database.hasDroppedRuns());
    database.close();
  });
});

describe("a run whose newest rows are replies", () => {
  it("reads its newest main-list page without them, and pages back with full pages", () => {
    const { database } = openFile();
    const parents = Array.from({ length: 120 }, (_, index) => written(index + 1));
    const parent = parents.at(-1) ?? written(120);
    const replies = Array.from({ length: 400 }, (_, index) =>
      replyTo(parent, 121 + index, index + 1, index === 199),
    );
    database.saveMessages(engine, generalId, feed([...parents, ...replies], 0));
    const newest = database.newestMessages(engine, generalId, 50);
    // The also-sent reply shows in the main list; the plain ones do not.
    assert.deepStrictEqual(
      cachedMessages(newest).map((entry) => entry.sequence),
      [...Array.from({ length: 49 }, (_, index) => 72 + index), 320],
    );
    // It claims up to the run's end, past its last message.
    assert.deepStrictEqual(newest?.span, { first: 72, last: 520 });
    const older = database.messagesBefore(engine, generalId, asPosition(72), 50);
    assert.strictEqual(older?.messages.length, 50);
    assert.deepStrictEqual(older?.span, { first: 22, last: 71 });
    // The parent carries its thread's newest summary.
    assert.deepStrictEqual(
      cachedMessages(newest).find((entry) => entry.id === parent.id)?.thread?.replyCount,
      400,
    );
    database.close();
  });
});

describe("a thread in the cache", () => {
  it("is known from the first stretch with its replies, and read by its parent with no hole", () => {
    const { database } = openFile();
    const parent = written(1);
    database.saveMessages(
      engine,
      generalId,
      newestPageStretch({
        _tag: "MessagePage",
        messages: [parent, written(2)],
        latestSequence: 2,
        latestPosition: 2,
        hasMore: false,
      }),
    );
    // Nothing known of its replies yet: the parent alone.
    assert.deepStrictEqual(
      database.threadPage(engine, generalId, parent, undefined, 50)?.claim,
      undefined,
    );
    database.saveMessages(engine, generalId, feed([replyTo(parent, 3, 1), written(4)], 2));
    database.saveMessages(
      engine,
      generalId,
      feed([replyTo(parent, 5, 2), replyTo(parent, 6, 3)], 4),
    );
    const page = database.threadPage(engine, generalId, parent, undefined, 50);
    assert.deepStrictEqual(
      page?.replies.map((entry) => entry.sequence),
      [3, 5, 6],
    );
    assert.deepStrictEqual(page?.claim, { first: 3, last: 6 });
    assert.strictEqual(page?.parent.thread?.replyCount, 3);
    // A page of two: the newest, claiming from its first.
    const short = database.threadPage(engine, generalId, parent, undefined, 2);
    assert.deepStrictEqual(
      short?.replies.map((entry) => entry.sequence),
      [5, 6],
    );
    assert.deepStrictEqual(short?.claim, { first: 5, last: 6 });
    const before = database.threadPage(engine, generalId, parent, threadCursorOf(written(5)), 2);
    assert.deepStrictEqual(
      before?.replies.map((entry) => entry.sequence),
      [3],
    );
    assert.deepStrictEqual(before?.claim, { first: 3, last: 4 });
    database.close();
  });

  it("joins a thread page by the rule, and keeps nothing of a late one with nothing known", () => {
    const { database } = openFile();
    const parent = written(1);
    database.saveMessages(
      engine,
      generalId,
      newestPageStretch({
        _tag: "MessagePage",
        messages: [parent, written(3)],
        latestSequence: 5,
        latestPosition: 5,
        hasMore: false,
      }),
    );
    const summary = (count: number, last: number) => ({
      replyCount: count,
      lastReplyAt: parent.createdAt,
      lastReplySequence: last,
      recentRepliers: [],
      following: false,
      lastSeenSequence: 0,
    });
    const pageOf = (latestSequence: number, count: number, last: number) => {
      const page = {
        _tag: "ThreadPage" as const,
        parent: { ...parent, thread: summary(count, last) },
        replies: [replyTo(parent, 2, 1)],
        latestSequence,
        latestPosition: latestSequence,
        hasMore: false,
      };
      return {
        parent: page.parent,
        replies: page.replies,
        claim: threadPageClaim(page, undefined),
      };
    };
    // Read before the run reached 5, with nothing known: a gap after it.
    database.saveThreadPage(engine, generalId, pageOf(3, 1, 2));
    assert.isUndefined(database.threadPage(engine, generalId, parent, undefined, 50)?.claim);
    // One that reaches the run's end is known from the parent on.
    database.saveThreadPage(engine, generalId, pageOf(5, 2, 9));
    const known = database.threadPage(engine, generalId, parent, undefined, 50);
    assert.deepStrictEqual(known?.claim, { first: 2, last: 5 });
    assert.deepStrictEqual(
      known?.replies.map((entry) => entry.sequence),
      [2],
    );
    // An older summary never replaces a newer one.
    database.saveThreadPage(engine, generalId, pageOf(5, 1, 2));
    assert.strictEqual(
      database.threadPage(engine, generalId, parent, undefined, 50)?.parent.thread?.replyCount,
      2,
    );
    database.close();
  });

  it("goes with its run when a page replaces the run", () => {
    const { database } = openFile();
    const parent = written(1);
    database.saveMessages(engine, generalId, feed([parent, replyTo(parent, 2, 1)], 0));
    assert.isDefined(database.threadPage(engine, generalId, parent, undefined, 50)?.claim);
    database.saveMessages(
      engine,
      generalId,
      newestPageStretch({
        _tag: "MessagePage",
        messages: [written(40)],
        latestSequence: 40,
        latestPosition: 40,
        hasMore: true,
      }),
    );
    assert.isUndefined(database.threadPage(engine, generalId, parent, undefined, 50));
    database.close();
  });

  it("keeps a parent older than the run, with its replies, outside the main list and the span", () => {
    const { database } = openFile();
    // The run holds 50 to 60; an also-sent reply at 55 answers message 3.
    const old = written(3);
    const recent = [
      ...Array.from({ length: 5 }, (_, index) => written(50 + index)),
      replyTo(old, 55, 2, true),
      ...Array.from({ length: 5 }, (_, index) => written(56 + index)),
    ];
    database.saveMessages(
      engine,
      generalId,
      newestPageStretch({
        _tag: "MessagePage",
        messages: recent,
        latestSequence: 60,
        latestPosition: 60,
        hasMore: true,
      }),
    );
    const mainListBefore = cachedMessages(database.newestMessages(engine, generalId, 50));
    // Its thread page, read from the server, carries the old parent.
    const page = {
      _tag: "ThreadPage" as const,
      parent: { ...old, thread: replyTo(old, 55, 2, true).reply?.thread ?? null },
      replies: [replyTo(old, 4, 1), replyTo(old, 55, 2, true)],
      latestSequence: 60,
      latestPosition: 60,
      hasMore: false,
    };
    database.saveThreadPage(engine, generalId, {
      parent: page.parent,
      replies: page.replies,
      claim: threadPageClaim(page, undefined),
    });
    // The thread opens from the cache alone, with the reply before the run's span.
    const thread = database.threadPage(engine, generalId, old, undefined, 50);
    assert.strictEqual(thread?.parent.id, old.id);
    assert.deepStrictEqual(
      thread?.replies.map((entry) => entry.sequence),
      [4, 55],
    );
    assert.deepStrictEqual(thread?.claim, { first: 4, last: 60 });
    // The main list and the span are as they were: the parent and the
    // plain reply at 4 are not part of them.
    const newest = database.newestMessages(engine, generalId, 50);
    assert.deepStrictEqual(cachedMessages(newest), mainListBefore);
    assert.deepStrictEqual(newest?.span, { first: 50, last: 60 });
    assert.isUndefined(database.messagesBefore(engine, generalId, asPosition(50), 50));
    // A run replaced takes them along.
    database.saveMessages(
      engine,
      generalId,
      newestPageStretch({
        _tag: "MessagePage",
        messages: [written(200)],
        latestSequence: 200,
        latestPosition: 200,
        hasMore: true,
      }),
    );
    assert.isUndefined(database.threadPage(engine, generalId, old, undefined, 50));
    database.close();
  });
});

describe("a thread's repliers and what the person has seen of it", () => {
  it("read back as saved; the seen position moves forward on its own, also over a replaced run", () => {
    const { database } = openFile();
    const parent = written(2);
    const withSummary = (last: number, seen: number, following: boolean): PlacedMessage => ({
      ...parent,
      thread: {
        replyCount: last - 2,
        lastReplyAt: written(last).createdAt,
        lastReplySequence: last,
        recentRepliers: [
          { userId: "grace", name: "Grace" },
          { userId: "gone", name: null },
        ],
        following,
        lastSeenSequence: seen,
      },
    });
    const threadNow = () =>
      cachedMessages(database.newestMessages(engine, generalId, 50)).find(
        (entry) => entry.id === parent.id,
      )?.thread;
    database.saveMessages(engine, generalId, feed([written(1), withSummary(5, 0, false)], 0));
    assert.deepInclude(threadNow(), {
      recentRepliers: [
        { userId: "grace", name: "Grace" },
        { userId: "gone", name: null },
      ],
      following: false,
      lastSeenSequence: 0,
    });
    // The same summary, now seen: the seen position moves though the
    // summary itself does not.
    database.saveMessages(engine, generalId, feed([withSummary(5, 5, true)], 1));
    assert.deepInclude(threadNow(), { lastReplySequence: 5, following: true, lastSeenSequence: 5 });
    // A newer reply read before the person saw it: the count moves, the
    // seen position stays.
    database.saveMessages(engine, generalId, feed([withSummary(6, 3, true)], 1));
    assert.deepInclude(threadNow(), { lastReplySequence: 6, lastSeenSequence: 5 });
    // A page that replaces the run, read before both, keeps them.
    database.saveMessages(
      engine,
      generalId,
      newestPageStretch({
        _tag: "MessagePage",
        messages: [withSummary(5, 0, false), written(10)],
        latestSequence: 10,
        latestPosition: 10,
        hasMore: true,
      }),
    );
    assert.deepInclude(threadNow(), {
      lastReplySequence: 6,
      following: true,
      lastSeenSequence: 5,
    });
    // Seen by the parent's id alone (a mark's answer, a notice): forward only.
    database.saveThreadSeen(engine, generalId, parent.id, 6);
    database.saveThreadSeen(engine, generalId, parent.id, 2);
    assert.deepInclude(threadNow(), { lastSeenSequence: 6 });
    database.close();
  });

  it("keeps an unfollow, and a follow again, across reads", () => {
    const { database } = openFile();
    const parent = written(2);
    const withSummary = (seen: number, following: boolean): PlacedMessage => ({
      ...parent,
      thread: {
        replyCount: 3,
        lastReplyAt: written(5).createdAt,
        lastReplySequence: 5,
        recentRepliers: [],
        following,
        lastSeenSequence: seen,
      },
    });
    const threadNow = () =>
      cachedMessages(database.newestMessages(engine, generalId, 50)).find(
        (entry) => entry.id === parent.id,
      )?.thread;
    database.saveMessages(engine, generalId, feed([written(1), withSummary(4, true)], 0));
    assert.deepInclude(threadNow(), { following: true, lastSeenSequence: 4 });
    // Unfollowed here, or on another computer: off, read back off.
    database.saveThreadFollow(engine, generalId, parent.id, false, 0);
    assert.deepInclude(threadNow(), { following: false, lastSeenSequence: 4 });
    // Followed again: on, and seen up to the thread's last reply.
    database.saveThreadFollow(engine, generalId, parent.id, true, 5);
    assert.deepInclude(threadNow(), { following: true, lastSeenSequence: 5 });
    // A server answer says what it says: unfollowed elsewhere is off, the
    // seen position never back.
    database.saveMessages(engine, generalId, feed([withSummary(0, false)], 1));
    assert.deepInclude(threadNow(), { following: false, lastSeenSequence: 5 });
    database.saveMessages(engine, generalId, feed([withSummary(5, true)], 1));
    assert.deepInclude(threadNow(), { following: true, lastSeenSequence: 5 });
    database.close();
  });

  it("never follows again from a seen position that lands after an unfollow", () => {
    const { database } = openFile();
    const parent = written(2);
    const threadNow = () =>
      cachedMessages(database.newestMessages(engine, generalId, 50)).find(
        (entry) => entry.id === parent.id,
      )?.thread;
    database.saveMessages(
      engine,
      generalId,
      feed(
        [
          written(1),
          {
            ...parent,
            thread: {
              replyCount: 3,
              lastReplyAt: written(5).createdAt,
              lastReplySequence: 5,
              recentRepliers: [],
              following: true,
              lastSeenSequence: 3,
            },
          },
        ],
        0,
      ),
    );
    // A mark is in flight when the person unfollows; its answer, and
    // another computer's `ThreadRead`, land after.
    database.saveThreadFollow(engine, generalId, parent.id, false, 0);
    database.saveThreadSeen(engine, generalId, parent.id, 5);
    assert.deepInclude(threadNow(), { following: false, lastSeenSequence: 3 });
    database.close();
  });
});

describe("a run replaced", () => {
  it("keeps a parent's newer summary when the stretch replacing it was read before it", () => {
    const { database } = openFile();
    const parent = written(2);
    const withSummary = (count: number, last: number): PlacedMessage => ({
      ...parent,
      thread: {
        replyCount: count,
        lastReplyAt: written(last).createdAt,
        lastReplySequence: last,
        recentRepliers: [],
        following: false,
        lastSeenSequence: 0,
      },
    });
    database.saveMessages(engine, generalId, feed([written(1), withSummary(3, 9)], 0));
    // A newest page read when the parent had two replies arrives late,
    // reaching past the run: it replaces it.
    assert.strictEqual(
      database.saveMessages(
        engine,
        generalId,
        newestPageStretch({
          _tag: "MessagePage",
          messages: [withSummary(2, 8), written(10)],
          latestSequence: 10,
          latestPosition: 10,
          hasMore: true,
        }),
      ),
      "replaced",
    );
    const newest = cachedMessages(database.newestMessages(engine, generalId, 50));
    assert.deepStrictEqual(
      newest.map((entry) => [entry.sequence, entry.thread?.replyCount ?? null]),
      [
        [2, 3],
        [10, null],
      ],
    );
    // A newer summary on the page wins over the old run's.
    database.saveMessages(
      engine,
      generalId,
      newestPageStretch({
        _tag: "MessagePage",
        messages: [withSummary(4, 11), written(12)],
        latestSequence: 12,
        latestPosition: 12,
        hasMore: true,
      }),
    );
    assert.strictEqual(
      cachedMessages(database.newestMessages(engine, generalId, 50))[0]?.thread?.replyCount,
      4,
    );
    database.close();
  });
});

describe("mentions on message rows", () => {
  it("read back as written, and a value that does not read back makes the file unusable", () => {
    const { filePath, database } = openFile();
    const mentioning: PlacedMessage = {
      ...written(1),
      text: "<@ada> and <!here>",
      mentions: { people: [{ userId: "ada", name: "Ada" }], channel: false, here: true },
      mentionsReader: true,
    };
    database.saveMessages(engine, generalId, feed([mentioning, written(2)], 0));
    const read = cachedMessages(database.newestMessages(engine, generalId, 10));
    assert.deepStrictEqual(
      read.map((entry) => [entry.mentions, entry.mentionsReader]),
      [
        [mentioning.mentions, true],
        [null, false],
      ],
    );
    // Saved again, a message's mentions follow the newest read: a renamed
    // person shows their new name, and nothing else of the row changes.
    const renamed: PlacedMessage = {
      ...mentioning,
      text: "a text the server never changes",
      mentions: { people: [{ userId: "ada", name: "Ada Lovelace" }], channel: false, here: true },
      mentionsReader: false,
    };
    database.saveMessages(engine, generalId, feed([renamed], 0));
    const again = cachedMessages(database.newestMessages(engine, generalId, 10))[0];
    assert.deepStrictEqual(again?.mentions, renamed.mentions);
    assert.isFalse(again?.mentionsReader);
    assert.strictEqual(again?.text, mentioning.text);
    const raw = new DatabaseSync(filePath);
    raw.prepare("UPDATE messages SET mentions = '{\"people\": 3}' WHERE sequence = 1").run();
    raw.close();
    assert.throws(() => database.newestMessages(engine, generalId, 10));
    database.close();
  });

  it("keep someone only in Slack as such, with no new layout", () => {
    const { database } = openFile();
    const fromSlack: PlacedMessage = {
      ...written(1),
      text: "<@0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d> look",
      mentions: {
        people: [
          { userId: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", name: "Jonah Park", slack: true },
        ],
        channel: false,
        here: false,
      },
    };
    database.saveMessages(engine, generalId, feed([fromSlack], 0));
    const [read] = cachedMessages(database.newestMessages(engine, generalId, 10));
    assert.deepStrictEqual(read?.mentions, fromSlack.mentions);
    database.close();
  });
});

/** The newest page of `messages`, read at `latestChange`. */
const pageAt = (
  messages: ReadonlyArray<PlacedMessage>,
  latestSequence: number,
  latestChange: number,
  hasMore = false,
) =>
  newestPageStretch({
    _tag: "MessagePage",
    messages,
    latestSequence,
    latestPosition: latestSequence,
    latestChange,
    hasMore,
  });

/** `message` edited to `text`, taking change `change`. */
const editedTo = (message: PlacedMessage, text: string, change: number): PlacedMessage => ({
  ...message,
  text,
  change,
  editedAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 28) + change * 1000),
});

describe("edits in the cache", () => {
  it("keep the copy with the larger change, from a page or a change read", () => {
    const { database } = openFile();
    const first = written(1);
    database.saveMessages(engine, generalId, pageAt([first, written(2)], 2, 0));
    // An edit's answer: the row takes it, and the run knows change 1.
    database.saveChanges(engine, generalId, [editedTo(first, "Fixed", 1)], { from: 0, reached: 1 });
    // A page read before the edit merges, and never puts the older text back,
    // but what the run knows is lowered to what that page knew.
    database.saveMessages(engine, generalId, pageAt([first, written(2)], 2, 0));
    const newest = database.newestMessages(engine, generalId, 50);
    assert.strictEqual(newest?.messages[0]?.text, "Fixed");
    assert.strictEqual(newest?.messages[0]?.change, 1);
    assert.isDefined(newest?.messages[0]?.editedAt ?? undefined);
    assert.strictEqual(newest?.latestChange, 0);
    // An older change read changes nothing; a newer one wins.
    database.saveChanges(engine, generalId, [editedTo(first, "Older", 1)], undefined);
    database.saveChanges(engine, generalId, [editedTo(first, "Newest", 3)], {
      from: 0,
      reached: 3,
    });
    const after = database.newestMessages(engine, generalId, 50);
    assert.strictEqual(after?.messages[0]?.text, "Newest");
    assert.strictEqual(after?.latestChange, 3);
    // An answer that does not reach from what is known moves nothing.
    database.saveChanges(engine, generalId, [], { from: 5, reached: 9 });
    assert.strictEqual(database.newestMessages(engine, generalId, 50)?.latestChange, 3);
    database.close();
  });

  it("give a changed parent's replies its new excerpt, and keep the newer copy when a run is replaced", () => {
    const { database } = openFile();
    const parent = written(1);
    database.saveMessages(engine, generalId, pageAt([parent], 1, 0));
    database.saveMessages(engine, generalId, feed([replyTo(parent, 2, 1, true)], 1));
    database.saveChanges(engine, generalId, [editedTo(parent, "Parent, fixed", 1)], {
      from: 0,
      reached: 1,
    });
    const newest = database.newestMessages(engine, generalId, 50);
    assert.strictEqual(newest?.messages[1]?.reply?.parentExcerpt, "Parent, fixed");
    // A newest page read before the edit replaces the run: the edit stays.
    database.saveMessages(
      engine,
      generalId,
      newestPageStretch(
        {
          _tag: "MessagePage",
          messages: [parent, replyTo(parent, 2, 1, true)],
          latestSequence: 2,
          latestPosition: 2,
          latestChange: 0,
          hasMore: false,
        },
        true,
      ),
    );
    const replaced = database.newestMessages(engine, generalId, 50);
    assert.strictEqual(replaced?.messages[0]?.text, "Parent, fixed");
    assert.strictEqual(replaced?.latestChange, 0);
    database.close();
  });

  it("keep a parent's earlier text in no row once it is edited, also after the file is opened again", () => {
    const { filePath, database } = openFile();
    const earlier = "zq-earlier-parent-text-41207";
    const parent = { ...written(1), text: `${earlier} and more` };
    // Sixty replies shown in the main list, more than a page, and plain ones.
    const replies = Array.from({ length: 120 }, (_, index) =>
      replyTo(parent, index + 2, index + 1, index % 2 === 0),
    );
    database.saveMessages(engine, generalId, pageAt([parent], 1, 0));
    database.saveMessages(engine, generalId, feed(replies, 1));
    /** The rows of the file, every column, that hold `marker` anywhere. */
    const rowsHolding = (marker: string) => {
      const raw = new DatabaseSync(filePath);
      try {
        return raw
          .prepare("SELECT * FROM messages")
          .all()
          .filter((row) => Object.values(row).some((value) => String(value).includes(marker)));
      } finally {
        raw.close();
      }
    };
    // A plain reply keeps no excerpt; one shown in the main list does.
    assert.lengthOf(rowsHolding(earlier), 1 + 60);
    database.saveChanges(engine, generalId, [editedTo(parent, "Rewritten", 1)], {
      from: 0,
      reached: 1,
    });
    assert.deepStrictEqual(rowsHolding(earlier), []);
    const newest = database.newestMessages(engine, generalId, 200);
    assert.isTrue(
      cachedMessages(newest)
        .filter((message) => message.reply !== null)
        .every((message) => message.reply?.parentExcerpt === "Rewritten"),
    );
    database.close();
    const reopened = openCacheDatabase(filePath);
    assert.deepStrictEqual(rowsHolding(earlier), []);
    // A reply read again takes the excerpt it was read with.
    const [shown] = replies;
    if (shown === undefined || shown.reply === null) {
      assert.fail("no reply");
    }
    reopened.saveMessages(
      engine,
      generalId,
      feed([{ ...shown, reply: { ...shown.reply, parentExcerpt: "Read again" } }], 1),
    );
    const reread = cachedMessages(reopened.newestMessages(engine, generalId, 200)).find(
      (message) => message.id === shown.id,
    );
    assert.strictEqual(reread?.reply?.parentExcerpt, "Read again");
    reopened.close();
  });

  it("drop every run of a file of layout 8, whose plain replies kept their excerpt", () => {
    const { filePath, database } = openFile();
    const parent = written(1);
    database.saveMessages(engine, generalId, pageAt([parent], 1, 0));
    database.saveMessages(
      engine,
      generalId,
      feed([replyTo(parent, 2, 1), replyTo(parent, 3, 2, true)], 1),
    );
    database.close();
    // As an app of layout 8 left it: every reply with its excerpt.
    const raw = new DatabaseSync(filePath);
    raw.exec(`
      UPDATE messages SET parent_excerpt = 'Message 1' WHERE parent_message_id IS NOT NULL;
      ALTER TABLE unsent_messages DROP COLUMN draft_id;
      ALTER TABLE messages DROP COLUMN sent_by_agent;
      ALTER TABLE messages DROP COLUMN pinned;
      ALTER TABLE messages DROP COLUMN is_saved;
      DROP TABLE space_lists;
      DROP TABLE space_homes;
      DROP TABLE doc_lists;
      DROP TABLE doc_list_docs;
      DROP TABLE doc_list_folders;
      DROP TABLE doc_snapshots;
      DROP TABLE unsent_doc_updates;
      ALTER TABLE channels DROP COLUMN details;
      DROP TABLE hidden_conversations;
      ALTER TABLE channels DROP COLUMN is_favorite;
      ALTER TABLE workspaces DROP COLUMN icon_version;
      ALTER TABLE channels DROP COLUMN slack;
      ALTER TABLE messages DROP COLUMN only_in_zeke;
      ALTER TABLE workspaces DROP COLUMN message_retention;
      ALTER TABLE channels DROP COLUMN message_retention;
      ALTER TABLE messages DROP COLUMN link_previews;
      ALTER TABLE workspaces DROP COLUMN link_previews;
      ALTER TABLE messages DROP COLUMN reactions;
      ALTER TABLE messages DROP COLUMN deleted_at;
      ALTER TABLE messages DROP COLUMN files;
      ALTER TABLE messages DROP COLUMN files_not_copied;
      ALTER TABLE unsent_messages DROP COLUMN files;
      DROP INDEX messages_main_list_position_idx;
      DROP INDEX messages_position_key;
      ALTER TABLE messages DROP COLUMN position;
      ALTER TABLE channels DROP COLUMN run_last_sequence;
      CREATE INDEX messages_main_list_idx ON messages (run_id, sequence)
        WHERE parent_message_id IS NULL OR also_in_channel = 1;
      ALTER TABLE messages DROP COLUMN slack_files;
      DROP INDEX messages_slack_not_sent_idx;
      ALTER TABLE messages DROP COLUMN slack_not_sent;
      ALTER TABLE messages DROP COLUMN slack_history;
      ALTER TABLE messages DROP COLUMN copied_from_slack;
      ALTER TABLE messages DROP COLUMN slack_author;
      ALTER TABLE messages DROP COLUMN open_in_slack;
      ALTER TABLE messages DROP COLUMN from_slack;
      DROP TABLE open_uploads;
      PRAGMA user_version = 8;
    `);
    const [before] = raw
      .prepare("SELECT run_id FROM channels WHERE channel_id = ?")
      .all(generalId)
      .map((row) => row["run_id"]);
    raw.close();
    const reopened = openCacheDatabase(filePath);
    // Nothing is read from the old run: the next load fills the channel.
    assert.isUndefined(reopened.newestMessages(engine, generalId, 50));
    reopened.close();
    const check = new DatabaseSync(filePath);
    const dropped = check
      .prepare("SELECT run_id FROM dropped_runs")
      .all()
      .map((row) => row["run_id"]);
    const [after] = check
      .prepare("SELECT run_id FROM channels WHERE channel_id = ?")
      .all(generalId)
      .map((row) => row["run_id"]);
    check.close();
    // The old run waits for the chunked deletion (`Cache.ts`); no
    // statement walked its replies. Layout 18's step drops the empty run
    // step 9 started too.
    assert.strictEqual(dropped[0], before);
    assert.lengthOf(dropped, 2);
    assert.notStrictEqual(after, before);
  });
});

/** Message `sequence` at `position`, Slack's history copied in when `copied`. */
const writtenAt = (sequence: number, position: number, copied = false): PlacedMessage => ({
  ...written(sequence),
  position,
  ...(copied ? { copiedFromSlack: true as const, slackHistory: true as const } : {}),
});

/** Each cached message of "general" with its previews and whether some were removed. */
const previewsOf = (database: ReturnType<typeof openCacheDatabase>) =>
  cachedMessages(database.newestMessages(engine, generalId, 50)).map((message) => [
    message.sequence,
    message.linkPreviews ?? null,
    message.linkPreviewsRemoved ?? null,
  ]);

describe("layout 19: link previews", () => {
  const ledger = {
    position: 0,
    url: "https://ledger.example/billing",
    state: "ready",
    source: "page",
    siteName: "The Daily Ledger",
    title: "Why small teams move to annual billing",
    hasImage: true,
    hasIcon: true,
    imageWidth: 1200,
    imageHeight: 630,
  } as const;
  const loading = {
    position: 1,
    url: "https://fernhill.example/",
    state: "loading",
    source: "page",
    hasImage: false,
    hasIcon: false,
  } as const;
  it("keeps a message's previews and whether some were removed, moving with its change; gone with a delete", () => {
    const { database } = openFile();
    database.saveMessages(
      engine,
      generalId,
      pageAt(
        [
          { ...written(1), change: 1, linkPreviews: [ledger, loading] },
          { ...written(2), change: 1, linkPreviewsRemoved: true },
          written(3),
        ],
        3,
        1,
      ),
    );
    assert.deepStrictEqual(previewsOf(database), [
      [1, [ledger, loading], null],
      [2, null, true],
      [3, null, null],
    ]);
    // A copy of the same change (read while the switch was off) changes nothing.
    database.saveMessages(engine, generalId, pageAt([{ ...written(1), change: 1 }], 3, 1));
    // The page read and a preview removed each stamp the message.
    database.saveChanges(
      engine,
      generalId,
      [
        { ...written(1), change: 2, linkPreviews: [ledger], linkPreviewsRemoved: true },
        { ...written(2), change: 2, deletedAt: DateTime.makeUnsafe("2026-12-03T10:00:00Z") },
      ],
      { from: 1, reached: 2 },
    );
    assert.deepStrictEqual(previewsOf(database), [
      [1, [ledger], true],
      [3, null, null],
    ]);
    // A preview's page texts written over leave the files as an edit's text does.
    database.takeTextOverwritten();
    database.saveChanges(
      engine,
      generalId,
      [{ ...written(3), change: 3, linkPreviews: [loading] }],
      { from: 2, reached: 3 },
    );
    assert.isFalse(database.takeTextOverwritten());
    database.saveChanges(
      engine,
      generalId,
      [{ ...written(1), change: 4, linkPreviewsRemoved: true }],
      { from: 3, reached: 4 },
    );
    assert.isTrue(database.takeTextOverwritten());
    database.close();
  });

  it("brings a file of layout 18 up keeping its runs and its send queue, and keeps the workspace's switch", () => {
    const { filePath, database } = openFile();
    database.saveMessages(engine, generalId, pageAt([written(1), written(2)], 2, 0));
    database.close();
    toLayout18(filePath);
    const raw = new DatabaseSync(filePath);
    raw
      .prepare(
        `INSERT INTO unsent_messages
          (client_message_id, workspace_id, channel_id, text, status, workspace_name, channel_name)
          VALUES (?, ?, ?, 'Queued', 'waiting', 'Analytical Engine', 'general')`,
      )
      .run(uuid(9, 1), engine, generalId);
    raw.close();
    const reopened = openCacheDatabase(filePath);
    // The run is kept, its rows with no previews.
    assert.deepStrictEqual(previewsOf(reopened), [
      [1, null, null],
      [2, null, null],
    ]);
    // A workspace of layout 18 says nothing of its switch.
    assert.deepStrictEqual(reopened.workspaces(), [
      { id: engine, name: "Analytical Engine", role: "member" },
    ]);
    reopened.replaceWorkspaces([
      { id: engine, name: "Analytical Engine", role: "member", linkPreviews: false },
    ]);
    assert.deepStrictEqual(reopened.workspaces(), [
      { id: engine, name: "Analytical Engine", role: "member", linkPreviews: false },
    ]);
    reopened.saveChanges(
      engine,
      generalId,
      [{ ...written(1), change: 2, linkPreviews: [ledger] }],
      { from: 0, reached: 2 },
    );
    assert.deepStrictEqual(previewsOf(reopened), [
      [1, [ledger], null],
      [2, null, null],
    ]);
    reopened.close();
    const check = new DatabaseSync(filePath);
    try {
      assert.strictEqual(
        check.prepare("PRAGMA user_version").get()?.["user_version"],
        cacheLayoutVersion,
      );
      assert.deepStrictEqual(
        check
          .prepare("SELECT text FROM unsent_messages")
          .all()
          .map((row) => row["text"]),
        ["Queued"],
      );
      assert.deepStrictEqual(
        check
          .prepare("SELECT run_id FROM dropped_runs")
          .all()
          .map((row) => row["run_id"]),
        [],
      );
    } finally {
      check.close();
    }
  });
});

describe("layout 18: messages by time", () => {
  it("drops every run of a file of layout 17 once, keeps the send queue, and builds the indexes by position", () => {
    const { filePath, database } = openFile();
    database.saveMessages(engine, generalId, pageAt([written(1), written(2)], 2, 0));
    database.close();
    toLayout17(filePath);
    const raw = new DatabaseSync(filePath);
    raw
      .prepare(
        `INSERT INTO unsent_messages
          (client_message_id, workspace_id, channel_id, text, status, workspace_name, channel_name)
          VALUES (?, ?, ?, 'Queued', 'waiting', 'Analytical Engine', 'general')`,
      )
      .run(uuid(9, 1), engine, generalId);
    const before = raw.prepare("SELECT run_id FROM channels WHERE channel_id = ?").get(generalId)?.[
      "run_id"
    ];
    raw.close();
    const reopened = openCacheDatabase(filePath);
    // A row of layout 17 has no position: nothing is read from the old run.
    assert.isUndefined(reopened.newestMessages(engine, generalId, 50));
    reopened.saveMessages(
      engine,
      generalId,
      newestPageStretch({
        _tag: "MessagePage",
        messages: [writtenAt(1, 110), writtenAt(2, 130)],
        latestSequence: 2,
        latestPosition: 130,
        hasMore: false,
      }),
    );
    reopened.close();
    // Opened again: the new run stays (the step ran once).
    const again = openCacheDatabase(filePath);
    assert.deepStrictEqual(
      cachedMessages(again.newestMessages(engine, generalId, 50)).map((entry) => entry.position),
      [110, 130],
    );
    again.close();
    const check = new DatabaseSync(filePath);
    try {
      assert.strictEqual(
        check.prepare("PRAGMA user_version").get()?.["user_version"],
        cacheLayoutVersion,
      );
      assert.deepStrictEqual(
        check
          .prepare("SELECT run_id FROM dropped_runs")
          .all()
          .map((row) => row["run_id"]),
        [before],
      );
      assert.deepStrictEqual(
        check
          .prepare("SELECT text FROM unsent_messages")
          .all()
          .map((row) => row["text"]),
        ["Queued"],
      );
      const indexes = check
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages'",
        )
        .all()
        .map((row) => [String(row["name"]), String(row["sql"])] as const);
      const names = indexes.map(([name]) => name);
      assert.include(names, "messages_position_key");
      assert.include(names, "messages_main_list_position_idx");
      assert.notInclude(names, "messages_main_list_idx");
      assert.match(
        indexes.find(([name]) => name === "messages_position_key")?.[1] ?? "",
        /UNIQUE INDEX messages_position_key ON messages \(run_id, position\)/,
      );
      // The run's span is by position, from the start: nothing is older.
      assert.deepStrictEqual(
        check
          .prepare("SELECT run_first, run_last FROM channels WHERE channel_id = ?")
          .get(generalId),
        { run_first: 1, run_last: 130 },
      );
    } finally {
      check.close();
    }
  });

  it("reads the main list in order of position, with Slack's history among the channel's own", () => {
    const { database } = openFile();
    // Sequences 1 to 3 are the channel's own; 7 and 8 were copied later,
    // newest first, among them by time.
    database.saveMessages(
      engine,
      generalId,
      feed(
        [
          writtenAt(1, 100),
          writtenAt(2, 200),
          writtenAt(8, 150, true),
          writtenAt(7, 250, true),
          writtenAt(3, 300),
        ],
        99,
      ),
    );
    const newest = database.newestMessages(engine, generalId, 50);
    assert.deepStrictEqual(
      cachedMessages(newest).map((entry) => entry.sequence),
      [1, 8, 2, 7, 3],
    );
    assert.deepStrictEqual(newest?.span, { first: 100, last: 300 });
    // Pages back by position, the last two before 250.
    const older = database.messagesBefore(engine, generalId, asPosition(250), 2);
    assert.deepStrictEqual(
      cachedMessages(older).map((entry) => entry.sequence),
      [8, 2],
    );
    assert.deepStrictEqual(older?.span, { first: 150, last: 249 });
    database.close();
  });

  it("writes a copy read late inside the run in its place, and only says older ones exist below it", () => {
    const { database } = openFile();
    database.saveMessages(
      engine,
      generalId,
      feed([writtenAt(1, 100), writtenAt(2, 200), writtenAt(3, 300)], 99),
    );
    database.saveChanges(
      engine,
      generalId,
      [
        { ...writtenAt(9, 250, true), change: 1 },
        { ...writtenAt(10, 50, true), change: 2 },
      ],
      { from: 0, reached: 2 },
    );
    assert.deepStrictEqual(
      cachedMessages(database.newestMessages(engine, generalId, 50)).map((entry) => entry.sequence),
      [1, 2, 9, 3],
    );
    // A copy read with no position (an edit's answer) is never written new.
    const { position: _position, ...noPosition } = { ...writtenAt(11, 260, true), change: 3 };
    database.saveChanges(engine, generalId, [noPosition], { from: 2, reached: 3 });
    assert.deepStrictEqual(
      cachedMessages(database.newestMessages(engine, generalId, 50)).map((entry) => entry.sequence),
      [1, 2, 9, 3],
    );
    database.close();
  });

  it("takes a send's answer that took the sequence after the run's end, and leaves out one after someone else's", () => {
    const { filePath, database } = openFile();
    // Read with the channel's latest sequence, 2, at the run's end, 130.
    database.saveMessages(
      engine,
      generalId,
      newestPageStretch({
        _tag: "MessagePage",
        messages: [writtenAt(1, 110), writtenAt(2, 130)],
        latestSequence: 2,
        latestPosition: 130,
        hasMore: false,
      }),
    );
    assert.strictEqual(
      database.saveMessages(engine, generalId, sentStretch(writtenAt(3, 4_000))),
      "merged",
    );
    // Sequence 5 is not the next after 3: someone posted between.
    assert.strictEqual(
      database.saveMessages(engine, generalId, sentStretch(writtenAt(5, 6_000))),
      "ignored",
    );
    assert.deepStrictEqual(
      cachedMessages(database.newestMessages(engine, generalId, 50)).map((entry) => entry.sequence),
      [1, 2, 3],
    );
    database.close();
    const raw = new DatabaseSync(filePath);
    assert.deepStrictEqual(
      raw
        .prepare("SELECT run_last, run_last_sequence FROM channels WHERE channel_id = ?")
        .get(generalId),
      { run_last: 4_000, run_last_sequence: 3 },
    );
    raw.close();
  });

  it("leaves out a row at a position another row of the run holds, keeping the rest of the write", () => {
    const { database } = openFile();
    database.saveMessages(engine, generalId, feed([writtenAt(1, 100), writtenAt(2, 200)], 99));
    // A later write with another row at 200: that row is left out, the rest written.
    database.saveMessages(engine, generalId, feed([writtenAt(3, 200), writtenAt(4, 300)], 199));
    assert.deepStrictEqual(
      cachedMessages(database.newestMessages(engine, generalId, 50)).map((entry) => entry.sequence),
      [1, 2, 4],
    );
    database.close();
  });

  it("keeps a row's position when an edit's answer, read with none, writes over it", () => {
    const { database } = openFile();
    database.saveMessages(
      engine,
      generalId,
      feed([writtenAt(1, 100), writtenAt(2, 200), writtenAt(3, 300)], 99),
    );
    const { position: _position, ...edited } = editedTo(writtenAt(2, 200), "Fixed", 1);
    database.saveChanges(engine, generalId, [edited], { from: 0, reached: 1 });
    assert.deepStrictEqual(
      cachedMessages(database.newestMessages(engine, generalId, 50)).map((entry) => [
        entry.position,
        entry.text,
      ]),
      [
        [100, "Message 1"],
        [200, "Fixed"],
        [300, "Message 3"],
      ],
    );
    database.close();
  });
});

/** `message` deleted, as the server reads it after, taking change `change`. */
const deletedCopy = (
  message: PlacedMessage,
  change: number,
  thread: Message["thread"] = null,
): PlacedMessage => ({
  ...message,
  text: "",
  author: null,
  mentions: null,
  editedAt: null,
  reply: null,
  thread,
  change,
  deletedAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 29) + change * 1000),
});

/** Thread summary of `count` replies, the last at `last`. */
const threadOf = (count: number, last: number): NonNullable<Message["thread"]> => ({
  replyCount: count,
  lastReplyAt: written(last).createdAt,
  lastReplySequence: last,
  recentRepliers: [],
  following: false,
  lastSeenSequence: 0,
});

/** The text and `deleted_at` of every row of the file, by sequence. */
const rawRows = (filePath: string) => {
  const raw = new DatabaseSync(filePath);
  try {
    return raw
      .prepare("SELECT sequence, text, deleted_at, author_id FROM messages ORDER BY sequence")
      .all()
      .map((row) => [row["sequence"], row["text"], row["deleted_at"] !== null, row["author_id"]]);
  } finally {
    raw.close();
  }
};

describe("deletes in the cache", () => {
  it("keep a dropped message as a tombstone no read shows, which a page read before cannot bring back", () => {
    const { filePath, database } = openFile();
    const gone = written(2);
    database.saveMessages(engine, generalId, pageAt([written(1), gone, written(3)], 3, 0));
    database.takeTextOverwritten();
    database.saveChanges(engine, generalId, [deletedCopy(gone, 1)], { from: 0, reached: 1 });
    assert.isTrue(database.takeTextOverwritten());
    assert.isFalse(database.takeTextOverwritten());
    const shown = () =>
      cachedMessages(database.newestMessages(engine, generalId, 50)).map((entry) => entry.sequence);
    assert.deepStrictEqual(shown(), [1, 3]);
    // No text and no author left in the row.
    assert.deepStrictEqual(
      rawRows(filePath).find(([sequence]) => sequence === 2),
      [2, "", true, null],
    );
    // A page read before the delete: the tombstone stays.
    database.saveMessages(engine, generalId, pageAt([written(1), gone, written(3)], 3, 0));
    assert.deepStrictEqual(shown(), [1, 3]);
    assert.isFalse(database.takeTextOverwritten());
    // Applying the same delete again removes nothing more.
    database.saveChanges(engine, generalId, [deletedCopy(gone, 1)], undefined);
    assert.isFalse(database.takeTextOverwritten());
    database.close();
  });

  it("keep a message's files with it, an edit's copy too, and take them away with its delete", () => {
    const { filePath, database } = openFile();
    const file = {
      id: uuid(9, 1),
      name: "photo.png",
      size: 1234,
      kind: "png" as const,
      width: 640,
      height: 480,
      hasPreview: true,
    };
    const withFile: PlacedMessage = { ...written(2), files: [file] };
    database.saveMessages(engine, generalId, pageAt([written(1), withFile], 2, 0));
    const filesOf = () =>
      cachedMessages(database.newestMessages(engine, generalId, 50)).map((entry) => [
        entry.sequence,
        entry.files?.map((one) => one.name),
      ]);
    assert.deepStrictEqual(filesOf(), [
      [1, undefined],
      [2, ["photo.png"]],
    ]);
    // An edit keeps them: the server's copy still carries them.
    database.saveChanges(engine, generalId, [editedTo(withFile, "Fixed", 1)], {
      from: 0,
      reached: 1,
    });
    assert.deepStrictEqual(filesOf(), [
      [1, undefined],
      [2, ["photo.png"]],
    ]);
    // A delete takes them away; a page read before it cannot bring them back.
    database.saveChanges(engine, generalId, [{ ...deletedCopy(withFile, 2), files: [] }], {
      from: 1,
      reached: 2,
    });
    database.saveMessages(engine, generalId, pageAt([written(1), withFile], 2, 0));
    const raw = new DatabaseSync(filePath);
    const row = raw.prepare("SELECT files FROM messages WHERE sequence = 2").get();
    raw.close();
    assert.strictEqual(row?.["files"], null);
    database.close();
  });

  it("take a video's media from a copy of the same change when the row an older app saved says none", () => {
    const { database } = openFile();
    const file = {
      id: uuid(9, 2),
      name: "clip.mp4",
      size: 4096,
      kind: null,
      width: 1280,
      height: 720,
      hasPreview: true,
    };
    const media = { kind: "mp4", durationMillis: 12_000 };
    const mediaOf = () =>
      cachedMessages(database.newestMessages(engine, generalId, 50)).map(
        (entry) => entry.files?.[0]?.media?.kind ?? null,
      );
    // Saved without media, as 0.1.13 kept it.
    database.saveMessages(engine, generalId, pageAt([{ ...written(1), files: [file] }], 1, 0));
    assert.deepStrictEqual(mediaOf(), [null]);
    // The same message read again, saying its media: it is taken.
    const withMedia: PlacedMessage = { ...written(1), files: [{ ...file, media }] };
    database.saveMessages(engine, generalId, pageAt([withMedia], 1, 0));
    assert.deepStrictEqual(mediaOf(), ["mp4"]);
    // A copy of the same change saying none never takes it away.
    database.saveMessages(engine, generalId, pageAt([{ ...written(1), files: [file] }], 1, 0));
    assert.deepStrictEqual(mediaOf(), ["mp4"]);
    database.close();
  });

  it("take why a Slack file stays in Slack from a copy of the same change when the row an older app saved says none", () => {
    const { database } = openFile();
    const file = {
      position: 0,
      name: "setup.exe",
      size: 300,
      state: "in-slack",
      link: null,
    } as const;
    const reasonOf = () =>
      cachedMessages(database.newestMessages(engine, generalId, 50)).map(
        (entry) => entry.slackFiles?.[0]?.reason ?? null,
      );
    const saidNone: PlacedMessage = { ...written(1), fromSlack: true, slackFiles: [file] };
    // Saved without a reason, as an app before it kept it.
    database.saveMessages(engine, generalId, pageAt([saidNone], 1, 0));
    assert.deepStrictEqual(reasonOf(), [null]);
    // The same message read again, saying why: it is taken.
    const withReason: PlacedMessage = { ...saidNone, slackFiles: [{ ...file, reason: "blocked" }] };
    database.saveMessages(engine, generalId, pageAt([withReason], 1, 0));
    assert.deepStrictEqual(reasonOf(), ["blocked"]);
    // A copy of the same change saying none never takes it away.
    database.saveMessages(engine, generalId, pageAt([saidNone], 1, 0));
    assert.deepStrictEqual(reasonOf(), ["blocked"]);
    database.close();
  });

  it("show a deleted parent with replies as deleted, and empty its replies' excerpts", () => {
    const { database } = openFile();
    const parent = { ...written(1), thread: threadOf(1, 2) };
    database.saveMessages(engine, generalId, pageAt([parent], 1, 0));
    database.saveMessages(engine, generalId, feed([replyTo(parent, 2, 1, true)], 1));
    database.saveChanges(engine, generalId, [deletedCopy(parent, 1, threadOf(1, 2))], {
      from: 0,
      reached: 1,
    });
    const [tombstone, reply] = cachedMessages(database.newestMessages(engine, generalId, 50));
    assert.strictEqual(tombstone?.text, "");
    assert.isNull(tombstone?.author);
    assert.isDefined(tombstone?.deletedAt ?? undefined);
    assert.strictEqual(tombstone?.thread?.replyCount, 1);
    assert.strictEqual(reply?.reply?.parentExcerpt, "");
    // Its thread still opens, with its reply.
    assert.deepStrictEqual(
      database.threadPage(engine, generalId, parent, undefined, 50)?.replies.map((r) => r.sequence),
      [2],
    );
    database.close();
  });

  it("keep a deleted message's text, and a deleted parent's excerpt, in no row, also after the file is opened again", () => {
    const { filePath, database } = openFile();
    const parentText = "zq-deleted-parent-text-63018";
    const replyText = "zq-deleted-reply-text-63019";
    const parent = { ...written(1), text: `${parentText} and more` };
    // Sixty replies shown in the main list, more than a page, and plain ones.
    const replies = Array.from({ length: 120 }, (_, index) =>
      replyTo(parent, index + 2, index + 1, index % 2 === 0),
    );
    const own = { ...written(122), text: `${replyText} too` };
    database.saveMessages(engine, generalId, pageAt([parent], 1, 0));
    database.saveMessages(engine, generalId, feed([...replies, own], 1));
    /** The rows of the file, every column, that hold `marker` anywhere. */
    const rowsHolding = (marker: string) => {
      const raw = new DatabaseSync(filePath);
      try {
        return raw
          .prepare("SELECT * FROM messages")
          .all()
          .filter((row) => Object.values(row).some((value) => String(value).includes(marker)));
      } finally {
        raw.close();
      }
    };
    assert.lengthOf(rowsHolding(parentText), 1 + 60);
    assert.lengthOf(rowsHolding(replyText), 1);
    database.takeTextOverwritten();
    database.saveChanges(
      engine,
      generalId,
      [deletedCopy(parent, 1, threadOf(120, 121)), deletedCopy(own, 2)],
      { from: 0, reached: 2 },
    );
    // Written over: `Cache.ts` truncates the write-ahead log after it.
    assert.isTrue(database.takeTextOverwritten());
    assert.deepStrictEqual(rowsHolding(parentText), []);
    assert.deepStrictEqual(rowsHolding(replyText), []);
    database.close();
    const reopened = openCacheDatabase(filePath);
    assert.deepStrictEqual(rowsHolding(parentText), []);
    assert.deepStrictEqual(rowsHolding(replyText), []);
    reopened.close();
  });

  it("take a deleted reply out of its thread, and its parent's summary back, which a stale page cannot move forward again", () => {
    const { database } = openFile();
    const parent = { ...written(1), thread: threadOf(2, 3) };
    const first = replyTo(parent, 2, 1);
    const last = replyTo(parent, 3, 2);
    database.saveMessages(engine, generalId, feed([parent, first, last], 0));
    // The delete's answer: the reply, then its parent with the summary back.
    database.saveChanges(
      engine,
      generalId,
      [deletedCopy(last, 1), { ...parent, change: 2, thread: threadOf(1, 2) }],
      { from: 0, reached: 2 },
    );
    const thread = () => database.threadPage(engine, generalId, parent, undefined, 50);
    assert.deepStrictEqual(
      thread()?.replies.map((entry) => entry.sequence),
      [2],
    );
    assert.strictEqual(thread()?.parent.thread?.replyCount, 1);
    // A feed page read before the delete carries the reply and the old summary.
    database.saveMessages(engine, generalId, feed([first, last], 1));
    assert.deepStrictEqual(
      thread()?.replies.map((entry) => entry.sequence),
      [2],
    );
    assert.strictEqual(thread()?.parent.thread?.replyCount, 1);
    database.close();
  });

  it("keep a dropped message the run did not hold as a tombstone, when inside the span", () => {
    const { database } = openFile();
    const parent = { ...written(1), thread: threadOf(2, 3) };
    // The newest page holds no plain reply: 2 and 3 are not rows.
    database.saveMessages(engine, generalId, pageAt([parent, written(4)], 4, 0));
    const plain = replyTo(parent, 3, 2);
    database.saveChanges(
      engine,
      generalId,
      [deletedCopy(plain, 1), { ...parent, change: 2, thread: threadOf(1, 2) }],
      { from: 0, reached: 2 },
    );
    const parentNow = () =>
      cachedMessages(database.newestMessages(engine, generalId, 50)).find(
        (entry) => entry.id === parent.id,
      );
    assert.strictEqual(parentNow()?.thread?.replyCount, 1);
    // A page read before the delete brings an also-sent reply carrying the
    // old summary, whose last reply is the deleted one: it moves nothing.
    const also: PlacedMessage = {
      ...written(2),
      reply: {
        parentMessageId: parent.id,
        parentSequence: parent.sequence,
        parentExcerpt: parent.text,
        parentExcerptCut: false,
        alsoInChannel: true,
        thread: threadOf(2, 3),
      },
    };
    database.saveMessages(engine, generalId, feed([also, plain, written(4)], 1));
    assert.strictEqual(parentNow()?.thread?.replyCount, 1);
    assert.deepStrictEqual(
      cachedMessages(database.newestMessages(engine, generalId, 50)).map((entry) => entry.sequence),
      [1, 2, 4],
    );
    database.close();
  });

  it("take the parent's summary back from a later page when its deleted reply, past the run, came on the page before", () => {
    const { database } = openFile();
    const parent = { ...written(1), thread: threadOf(1, 2) };
    database.saveMessages(engine, generalId, pageAt([parent, replyTo(parent, 2, 1, true)], 2, 0));
    // Reply 5, past the run's end, read edited: the parent's summary names it.
    database.saveChanges(engine, generalId, [editedTo(replyTo(parent, 5, 2), "Fixed", 1)], {
      from: 0,
      reached: 1,
    });
    const summary = () =>
      database.threadPage(engine, generalId, parent, undefined, 50)?.parent.thread;
    assert.strictEqual(summary()?.lastReplySequence, 5);
    // Its delete: the page ends on its tombstone, outside the span, so no
    // row of the run says it is deleted; the parent comes on the next page.
    const tombstone = deletedCopy(replyTo(parent, 5, 2), 2);
    database.saveChanges(engine, generalId, [tombstone], { from: 1, reached: 2 });
    const later = { ...parent, change: 3, thread: threadOf(1, 2) };
    // Alone, the next page's copy names an earlier last reply: not enough.
    database.saveChanges(engine, generalId, [later], { from: 2, reached: 3 });
    assert.strictEqual(summary()?.lastReplySequence, 5);
    // With the sequence the page before read deleted, it comes whole.
    database.saveChanges(engine, generalId, [later], { from: 2, reached: 3 }, new Set([5]));
    assert.strictEqual(summary()?.replyCount, 1);
    assert.strictEqual(summary()?.lastReplySequence, 2);
    database.close();
  });

  it("take the parent's summary back when a reply a stale page brought is deleted again", () => {
    const { database } = openFile();
    const parent = { ...written(1), thread: threadOf(1, 2) };
    database.saveMessages(engine, generalId, pageAt([parent], 1, 0));
    // The parent read after the delete of reply 3 (its change 2), before
    // the reply itself was ever held.
    database.saveChanges(engine, generalId, [{ ...parent, change: 2 }], undefined);
    // A feed page read before the delete brings reply 3, and its summary.
    const stale = replyTo(parent, 3, 2);
    database.saveMessages(engine, generalId, feed([replyTo(parent, 2, 1), stale], 1));
    // The catch-up of changes reads the delete again, from what that page knew.
    database.saveChanges(
      engine,
      generalId,
      [deletedCopy(stale, 1), { ...parent, change: 2, thread: threadOf(1, 2) }],
      { from: 0, reached: 2 },
    );
    const page = database.threadPage(engine, generalId, parent, undefined, 50);
    assert.strictEqual(page?.parent.thread?.replyCount, 1);
    assert.deepStrictEqual(
      page?.replies.map((entry) => entry.sequence),
      [2],
    );
    database.close();
  });

  it("never take a parent's summary back to an edit's copy read before a reply the feed brought first", () => {
    const { database } = openFile();
    const parent = { ...written(1), thread: threadOf(2, 3) };
    database.saveMessages(
      engine,
      generalId,
      feed([parent, replyTo(parent, 2, 1), replyTo(parent, 3, 2)], 0),
    );
    // Reply 4 comes in the feed; then the catch-up of changes reads the
    // parent's edit (change 5), read before reply 4.
    database.saveMessages(engine, generalId, feed([replyTo(parent, 4, 3)], 3));
    database.saveChanges(engine, generalId, [editedTo(parent, "Fixed", 5)], {
      from: 0,
      reached: 5,
    });
    const parentNow = () => database.threadPage(engine, generalId, parent, undefined, 50)?.parent;
    assert.strictEqual(parentNow()?.text, "Fixed");
    assert.strictEqual(parentNow()?.thread?.replyCount, 3);
    assert.strictEqual(parentNow()?.thread?.lastReplySequence, 4);
    // The same from a page carrying that copy.
    database.saveMessages(engine, generalId, feed([editedTo(parent, "Fixed", 5)], 0));
    assert.strictEqual(parentNow()?.thread?.replyCount, 3);
    // A delete of a reply that is not the last lowers the count all the same.
    database.saveChanges(
      engine,
      generalId,
      [
        deletedCopy(replyTo(parent, 2, 1), 6),
        { ...editedTo(parent, "Fixed", 7), thread: threadOf(2, 4) },
      ],
      { from: 5, reached: 7 },
    );
    assert.strictEqual(parentNow()?.thread?.replyCount, 2);
    database.close();
  });

  it("keep a parent's newer summary when an older page read before a live reply is saved after it (#38)", () => {
    const parent = { ...written(10), thread: threadOf(2, 40) };
    const savedWith = (olderPageReadAt: number) => {
      const { database } = openFile();
      // The run holds 51 to 60.
      database.saveMessages(
        engine,
        generalId,
        newestPageStretch({
          _tag: "MessagePage",
          messages: Array.from({ length: 10 }, (_, index) => written(51 + index)),
          latestSequence: 60,
          latestPosition: 60,
          hasMore: true,
        }),
      );
      // A reply to message 10, older than the run, comes in the feed: the third.
      database.saveMessages(engine, generalId, feed([replyTo(parent, 61, 3)], 60));
      // Then the older page, with the parent as it was when it was read.
      database.saveMessages(
        engine,
        generalId,
        beforePageStretch(
          {
            _tag: "MessagePage",
            messages: [
              ...Array.from({ length: 9 }, (_, index) => written(1 + index)),
              parent,
              ...Array.from({ length: 40 }, (_, index) => written(11 + index)),
            ],
            latestSequence: olderPageReadAt,
            latestPosition: olderPageReadAt,
            hasMore: false,
          },
          asPosition(51),
        ),
      );
      const thread = database.messagesBefore(engine, generalId, asPosition(11), 1)?.messages[0]
        ?.thread;
      database.close();
      return thread;
    };
    // Read before the reply: the reply's count stands.
    assert.strictEqual(savedWith(60)?.replyCount, 3);
    assert.strictEqual(savedWith(60)?.lastReplySequence, 61);
    // Read after it, the page's copy knew of the reply: its own count
    // stands, even a lower one (as a delete of the reply would leave it).
    assert.strictEqual(savedWith(62)?.replyCount, 2);
  });

  it("never put a parent's earlier text back when its edit is answered before a delete of its reply", () => {
    const { database } = openFile();
    const parent = { ...written(1), thread: threadOf(2, 3) };
    const last = replyTo(parent, 3, 2);
    database.saveMessages(engine, generalId, feed([parent, replyTo(parent, 2, 1), last], 0));
    // The person deletes reply 3 (changes 1 and 2), then edits the parent
    // (change 3); the edit's answer comes first.
    database.saveChanges(
      engine,
      generalId,
      [{ ...editedTo(parent, "Newest", 3), thread: threadOf(1, 2) }],
      { from: 2, reached: 3 },
    );
    database.saveChanges(
      engine,
      generalId,
      [deletedCopy(last, 1), { ...parent, change: 2, thread: threadOf(1, 2) }],
      { from: 0, reached: 2 },
    );
    const page = database.threadPage(engine, generalId, parent, undefined, 50);
    assert.strictEqual(page?.parent.text, "Newest");
    assert.strictEqual(page?.parent.change, 3);
    assert.strictEqual(page?.parent.thread?.replyCount, 1);
    database.close();
  });

  it("read a run whose newest sequences are hidden tombstones, and take the next send into it", () => {
    const { filePath, database } = openFile();
    database.saveMessages(engine, generalId, pageAt([written(1), written(2)], 2, 0));
    // 3 and 4 were deleted with no reply left: a feed page leaves them out,
    // with nothing more after it.
    database.saveMessages(
      engine,
      generalId,
      feedPageStretch(
        {
          _tag: "MessagePage",
          messages: [],
          latestSequence: 4,
          latestPosition: 4,
          latestChange: 2,
          hasMore: false,
        },
        asPosition(2),
      ),
    );
    const shown = () =>
      cachedMessages(database.newestMessages(engine, generalId, 50)).map((entry) => entry.sequence);
    assert.deepStrictEqual(shown(), [1, 2]);
    assert.deepStrictEqual(database.newestMessages(engine, generalId, 50)?.span, {
      first: 1,
      last: 4,
    });
    assert.strictEqual(database.saveMessages(engine, generalId, sentStretch(written(5))), "merged");
    assert.deepStrictEqual(shown(), [1, 2, 5]);
    // A page read across the gap is no hole: the file stays usable.
    database.close();
    const reopened = openCacheDatabase(filePath);
    assert.deepStrictEqual(
      cachedMessages(reopened.messagesBefore(engine, generalId, asPosition(6), 50)).map(
        (entry) => entry.sequence,
      ),
      [1, 2, 5],
    );
    reopened.close();
  });

  it("keep the tombstone when a page read before the delete replaces the run", () => {
    const { database } = openFile();
    const gone = written(2);
    database.saveMessages(engine, generalId, pageAt([written(1), gone], 2, 0));
    database.saveChanges(engine, generalId, [deletedCopy(gone, 1)], { from: 0, reached: 1 });
    database.saveMessages(
      engine,
      generalId,
      newestPageStretch(
        {
          _tag: "MessagePage",
          messages: [written(1), gone],
          latestSequence: 2,
          latestPosition: 2,
          latestChange: 0,
          hasMore: false,
        },
        true,
      ),
    );
    assert.deepStrictEqual(
      cachedMessages(database.newestMessages(engine, generalId, 50)).map((entry) => entry.sequence),
      [1],
    );
    database.close();
  });
});

/** `message` with `reactions`, taking change `change`, as a reaction's answer reads it. */
const reactedTo = (
  message: PlacedMessage,
  reactions: NonNullable<Message["reactions"]>,
  change: number,
): PlacedMessage => ({ ...message, reactions, change });

const grace = { userId: "grace", name: "Grace" };

describe("reactions in the cache", () => {
  it("move with the change, the names follow the newest read, and taking back leaves none", () => {
    const { filePath, database } = openFile();
    const first = written(1);
    database.saveMessages(engine, generalId, pageAt([first, written(2)], 2, 0));
    const thumbs = { emoji: "👍", count: 2, reacted: true, people: [grace] };
    database.saveChanges(engine, generalId, [reactedTo(first, [thumbs], 1)], {
      from: 0,
      reached: 1,
    });
    const read = () => cachedMessages(database.newestMessages(engine, generalId, 50));
    assert.deepStrictEqual(read()[0]?.reactions, [thumbs]);
    // Never on the row with none: left out, as a server from before them.
    assert.isUndefined(read()[1]?.reactions);
    // A page read before the reaction never takes it back.
    database.saveMessages(engine, generalId, pageAt([first, written(2)], 2, 0));
    assert.deepStrictEqual(read()[0]?.reactions, [thumbs]);
    // The same change read again: the newest names.
    const renamed = { ...thumbs, people: [{ userId: "grace", name: "Grace Hopper" }] };
    database.saveMessages(
      engine,
      generalId,
      pageAt([reactedTo(first, [renamed], 1), written(2)], 2, 1),
    );
    assert.deepStrictEqual(read()[0]?.reactions, [renamed]);
    // Taken back (change 2): none.
    database.saveChanges(engine, generalId, [reactedTo(first, [], 2)], { from: 1, reached: 2 });
    assert.isUndefined(read()[0]?.reactions);
    // A value that does not read back makes the file unusable.
    const raw = new DatabaseSync(filePath);
    raw.prepare(`UPDATE messages SET reactions = '[{"emoji": "no"}]' WHERE sequence = 2`).run();
    raw.close();
    assert.throws(() => database.newestMessages(engine, generalId, 50));
    database.close();
  });

  it("read back an emoji this runtime does not know", () => {
    const { database } = openFile();
    const first = written(1);
    database.saveMessages(engine, generalId, pageAt([first], 1, 0));
    // A ZWJ sequence no Unicode names yet, which a newer server may store.
    const unknown = {
      emoji: "\u{1F408}\u200D\u{1F984}",
      count: 1,
      reacted: false,
      people: [grace],
    };
    database.saveChanges(engine, generalId, [reactedTo(first, [unknown], 1)], {
      from: 0,
      reached: 1,
    });
    assert.deepStrictEqual(
      cachedMessages(database.newestMessages(engine, generalId, 50))[0]?.reactions,
      [unknown],
    );
    database.close();
  });

  it("keep the runs of a file of layout 10: its rows had no reactions", () => {
    const { filePath, database } = openFile();
    database.saveMessages(engine, generalId, pageAt([written(1), written(2)], 2, 0));
    database.close();
    toLayout10(filePath);
    migrateKeepingRuns(filePath);
    const reopened = openCacheDatabase(filePath);
    const kept = cachedMessages(reopened.newestMessages(engine, generalId, 50));
    assert.deepStrictEqual(
      kept.map((message) => [message.text, message.reactions]),
      [
        ["Message 1", undefined],
        ["Message 2", undefined],
      ],
    );
    reopened.close();
  });
});

describe("messages from Slack in the cache", () => {
  const dana = {
    slackPersonId: "50000000-0000-4000-8000-000000000001",
    name: "Dana Okafor",
    kind: "person",
    company: null,
    hasPicture: true,
  } as const;
  const permalink = "https://example-team.slack.com/archives/C0000GEN01/p1700000100000100";

  it("keep someone only in Slack and an app's Slack address, and a file of layout 13 keeps its runs", () => {
    const { filePath, database } = openFile();
    const fromSlack: PlacedMessage = {
      ...written(1),
      author: null,
      slackAuthor: dana,
      openInSlack: permalink,
      fromSlack: true,
    };
    database.saveMessages(engine, generalId, pageAt([fromSlack, written(2)], 2, 0));
    const [read, member] = cachedMessages(database.newestMessages(engine, generalId, 50));
    assert.deepStrictEqual(read?.slackAuthor, dana);
    assert.strictEqual(read?.openInSlack, permalink);
    assert.isTrue(read?.fromSlack);
    assert.isNull(read?.author);
    assert.isUndefined(member?.slackAuthor);
    assert.isUndefined(member?.fromSlack);
    database.close();
    toLayout13(filePath);
    migrateKeepingRuns(filePath);
    const reopened = openCacheDatabase(filePath);
    assert.deepStrictEqual(
      cachedMessages(reopened.newestMessages(engine, generalId, 50)).map((message) => [
        message.sequence,
        message.slackAuthor,
      ]),
      [
        [1, undefined],
        [2, undefined],
      ],
    );
    reopened.close();
  });

  const renamed = (name: string, change: number): PlacedMessage => ({
    ...written(1),
    author: null,
    slackAuthor: { ...dana, name },
    fromSlack: true,
    change,
  });

  it("take a Slack author's new name from a copy of the same change, never from an older one", () => {
    const { database } = openFile();
    const nameRead = () =>
      cachedMessages(database.newestMessages(engine, generalId, 50))[0]?.slackAuthor?.name;
    database.saveMessages(engine, generalId, pageAt([renamed("Dana Okafor", 1)], 1, 0));
    // A copy of the same change brings the newest name, as it does a mention's.
    database.saveMessages(engine, generalId, pageAt([renamed("Dana Okafor-Reyes", 1)], 1, 0));
    assert.strictEqual(nameRead(), "Dana Okafor-Reyes");
    // An older copy (a smaller change) changes nothing.
    database.saveMessages(engine, generalId, pageAt([renamed("Old name", 0)], 1, 0));
    assert.strictEqual(nameRead(), "Dana Okafor-Reyes");
    database.close();
  });
});

/** A message the history copy wrote, read in the catch-up of changes with change `change`. */
const copied = (message: PlacedMessage, change: number): PlacedMessage => ({
  ...message,
  change,
  slackHistory: true,
});

describe("the line of a Slack link in the cache", () => {
  it("keeps the line with its Slack channel's name, as any history line", () => {
    const { database } = openFile();
    const line = {
      ...written(2),
      author: null,
      text: "",
      event: { _tag: "SlackLinked" as const, slackChannelName: "general" },
    };
    database.saveMessages(engine, generalId, feed([written(1), line, written(3)], 0));
    const read = cachedMessages(database.newestMessages(engine, generalId, 50));
    assert.deepStrictEqual(
      read.map((message) => message.event),
      [null, { _tag: "SlackLinked", slackChannelName: "general" }, null],
    );
    database.close();
  });
});

describe("late inserts in the cache (the Slack history copy)", () => {
  it("add a changed message the run does not hold inside its span, leave one below it, and keep it a copy", () => {
    const { database } = openFile();
    // Older messages exist: the run starts at its first message.
    database.saveMessages(engine, generalId, pageAt([written(10), written(100)], 100, 0, true));
    database.saveChanges(
      engine,
      generalId,
      [copied(written(60), 1), copied(written(40), 2), copied(written(5), 3)],
      { from: 0, reached: 3 },
    );
    const read = cachedMessages(database.newestMessages(engine, generalId, 50));
    assert.deepStrictEqual(
      read.map((message) => [message.sequence, message.slackHistory === true]),
      [
        [10, false],
        [40, true],
        [60, true],
        [100, false],
      ],
    );
    // A stale page read before them brings nothing back over them.
    database.saveMessages(engine, generalId, pageAt([written(10), written(100)], 100, 0, true));
    assert.strictEqual(cachedMessages(database.newestMessages(engine, generalId, 50)).length, 4);
    database.close();
  });

  it("add a plain reply only to a thread the run knows", () => {
    const { database } = openFile();
    const parent = { ...written(20), thread: threadOf(1, 21) };
    const other = { ...written(30), thread: threadOf(1, 31) };
    // The feed carries the first thread's reply, so the run knows that thread.
    database.saveMessages(
      engine,
      generalId,
      feed([parent, replyTo(parent, 21, 1), other, written(40)], 19),
    );
    database.saveMessages(engine, generalId, pageAt([written(19), written(40)], 40, 0));
    database.saveChanges(
      engine,
      generalId,
      [copied(replyTo(parent, 25, 2), 1), copied(replyTo(other, 35, 2), 2)],
      { from: 0, reached: 2 },
    );
    assert.deepStrictEqual(
      database
        .threadPage(engine, generalId, parent, undefined, 50)
        ?.replies.map((entry) => entry.sequence),
      [21, 25],
    );
    assert.deepStrictEqual(
      database
        .threadPage(engine, generalId, other, undefined, 50)
        ?.replies.map((entry) => entry.sequence) ?? [],
      [],
    );
    database.close();
  });

  it("keep the runs of a file of layout 14: its rows were no copies", () => {
    const { filePath, database } = openFile();
    database.saveMessages(engine, generalId, pageAt([copied(written(1), 1), written(2)], 2, 1));
    assert.isTrue(cachedMessages(database.newestMessages(engine, generalId, 50))[0]?.slackHistory);
    database.close();
    toLayout14(filePath);
    migrateKeepingRuns(filePath);
    const reopened = openCacheDatabase(filePath);
    assert.deepStrictEqual(
      cachedMessages(reopened.newestMessages(engine, generalId, 50)).map((message) => [
        message.sequence,
        message.slackHistory,
      ]),
      [
        [1, undefined],
        [2, undefined],
      ],
    );
    reopened.close();
  });
});

describe("what did not reach Slack, in the cache", () => {
  it("keeps the line with the message, moving with its change, and a file of layout 15 keeps its runs", () => {
    const { filePath, database } = openFile();
    database.saveMessages(
      engine,
      generalId,
      pageAt([{ ...written(1), change: 1, slackNotSent: true }, written(2)], 2, 1),
    );
    const shown = () =>
      cachedMessages(database.newestMessages(engine, generalId, 50)).map((message) => [
        message.sequence,
        message.slackNotSent ?? false,
      ]);
    assert.deepStrictEqual(shown(), [
      [1, true],
      [2, false],
    ]);
    // Try again took it back to the queue: the message's next change says so.
    database.saveChanges(engine, generalId, [{ ...written(1), change: 2 }], {
      from: 1,
      reached: 2,
    });
    assert.deepStrictEqual(shown(), [
      [1, false],
      [2, false],
    ]);
    database.close();
    toLayout15(filePath);
    migrateKeepingRuns(filePath);
    const reopened = openCacheDatabase(filePath);
    assert.deepStrictEqual(
      cachedMessages(reopened.newestMessages(engine, generalId, 50)).map(
        (message) => message.sequence,
      ),
      [1, 2],
    );
    reopened.close();
  });

  it("keeps why, and a delete Slack did not take, from a file brought up from layout 13", () => {
    const { filePath, database } = openFile();
    database.saveMessages(engine, generalId, pageAt([written(1), written(2), written(3)], 3, 1));
    database.close();
    toLayout13(filePath);
    migrateKeepingRuns(filePath);
    const upgraded = openCacheDatabase(filePath);
    upgraded.saveChanges(
      engine,
      generalId,
      [
        { ...written(1), change: 2, slackNotSent: true, slackNotSentReason: "not-in-channel" },
        {
          ...written(2),
          text: "",
          change: 3,
          deletedAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 27, 13)),
          slackNotSent: true,
          slackNotSentReason: "unavailable",
        },
        { ...written(3), change: 4, slackNotSent: true, slackNotSentReason: "from-a-newer-server" },
      ],
      { from: 1, reached: 4 },
    );
    const shown = cachedMessages(upgraded.newestMessages(engine, generalId, 50));
    assert.deepStrictEqual(
      shown.map((message) => [message.sequence, message.slackNotSentReason ?? null]),
      [
        [1, "not-in-channel"],
        [3, null],
      ],
    );
    assert.isTrue(shown[1]?.slackNotSent);
    assert.deepStrictEqual(
      upgraded
        .slackNotDeleted(engine, generalId, 20)
        .map((message) => [message.sequence, message.slackNotSentReason]),
      [[2, "unavailable"]],
    );
    upgraded.close();
  });
});

describe("files from and to Slack, in the cache", () => {
  const inSlack = {
    position: 1,
    name: "plan.key",
    size: 300_000_000,
    state: "in-slack",
    link: "https://acme.slack.com/files/U1/F1/plan.key",
  } as const;
  const copying = {
    position: 0,
    name: "photo.png",
    size: null,
    state: "copying",
    link: null,
  } as const;

  it("keeps a message's Slack files and why it did not reach Slack, moving with its change, and a file of layout 16 keeps its runs", () => {
    const { filePath, database } = openFile();
    database.saveMessages(
      engine,
      generalId,
      pageAt(
        [
          { ...written(1), change: 1, fromSlack: true, slackFiles: [copying, inSlack] },
          { ...written(2), change: 1, slackNotSent: true, slackNotSentReason: "file-refused" },
          written(3),
        ],
        3,
        1,
      ),
    );
    const shown = () =>
      cachedMessages(database.newestMessages(engine, generalId, 50)).map((message) => [
        message.sequence,
        message.slackFiles ?? null,
        message.slackNotSentReason ?? null,
      ]);
    assert.deepStrictEqual(shown(), [
      [1, [copying, inSlack], null],
      [2, null, "file-refused"],
      [3, null, null],
    ]);
    // An older copy changes nothing; the copy that landed stamps the message.
    database.saveMessages(engine, generalId, pageAt([{ ...written(1), change: 1 }], 3, 1));
    database.saveChanges(
      engine,
      generalId,
      [
        { ...written(1), change: 2, fromSlack: true, slackFiles: [inSlack] },
        { ...written(2), change: 2 },
      ],
      { from: 1, reached: 2 },
    );
    assert.deepStrictEqual(shown(), [
      [1, [inSlack], null],
      [2, null, null],
      [3, null, null],
    ]);
    database.close();
    toLayout16(filePath);
    migrateKeepingRuns(filePath);
    const reopened = openCacheDatabase(filePath);
    assert.deepStrictEqual(
      cachedMessages(reopened.newestMessages(engine, generalId, 50)).map((message) => [
        message.sequence,
        message.slackFiles ?? null,
      ]),
      [
        [1, null],
        [2, null],
        [3, null],
      ],
    );
    reopened.close();
  });

  it("keeps Slack files and a refused file in a file brought up from layout 13 to 17", () => {
    const { filePath, database } = openFile();
    database.saveMessages(engine, generalId, pageAt([written(1), written(2), written(3)], 3, 1));
    database.close();
    toLayout13(filePath);
    migrateKeepingRuns(filePath);
    const upgraded = openCacheDatabase(filePath);
    // The rows written before the upgrade carry no Slack files.
    assert.deepStrictEqual(
      cachedMessages(upgraded.newestMessages(engine, generalId, 50)).map(
        (message) => message.slackFiles ?? null,
      ),
      [null, null, null],
    );
    upgraded.saveChanges(
      engine,
      generalId,
      [
        { ...written(1), change: 2, fromSlack: true, slackFiles: [copying, inSlack] },
        { ...written(2), change: 3, slackNotSent: true, slackNotSentReason: "file-refused" },
      ],
      { from: 1, reached: 3 },
    );
    upgraded.close();
    const reopened = openCacheDatabase(filePath);
    assert.deepStrictEqual(
      cachedMessages(reopened.newestMessages(engine, generalId, 50)).map((message) => [
        message.sequence,
        message.slackFiles ?? null,
        message.slackNotSentReason ?? null,
      ]),
      [
        [1, [copying, inSlack], null],
        [2, null, "file-refused"],
        [3, null, null],
      ],
    );
    reopened.close();
  });

  it("finds a file whose Slack files do not read back unusable", () => {
    const { filePath, database } = openFile();
    database.saveMessages(
      engine,
      generalId,
      pageAt([{ ...written(1), change: 1, slackFiles: [inSlack] }], 1, 1),
    );
    database.close();
    const raw = new DatabaseSync(filePath);
    raw.exec(`UPDATE messages SET slack_files = '[{"position":12}]'`);
    raw.close();
    const reopened = openCacheDatabase(filePath);
    assert.throws(() => reopened.newestMessages(engine, generalId, 50));
    reopened.close();
  });
});

describe('layout 20: "Keep messages"', () => {
  it("keeps every run and the queue, and reads what each workspace and channel keeps", () => {
    const { filePath, database } = openFile();
    database.saveMessages(engine, generalId, pageAt([written(1)], 1, 0));
    database.close();
    toLayout19(filePath);
    const reopened = openCacheDatabase(filePath);
    // The run is kept; a row of layout 19 says nothing of retention.
    assert.lengthOf(cachedMessages(reopened.newestMessages(engine, generalId, 50)), 1);
    assert.deepStrictEqual(reopened.workspaces(), [
      { id: engine, name: "Analytical Engine", role: "member" },
    ]);
    reopened.replaceWorkspaces([
      { id: engine, name: "Analytical Engine", role: "member", messageRetention: "1y" },
    ]);
    reopened.replaceChannels(
      engine,
      [{ ...general, messageRetention: { own: "30d", keep: "30d" } }],
      [],
    );
    assert.deepStrictEqual(reopened.workspaces(), [
      { id: engine, name: "Analytical Engine", role: "member", messageRetention: "1y" },
    ]);
    assert.deepStrictEqual(
      reopened.channels(engine).map((channel) => channel.messageRetention),
      [{ own: "30d", keep: "30d" }],
    );
    reopened.close();
  });
});

describe("favorites and Shared channels in the cache", () => {
  it("keeps each channel's star and Slack Connect mark across a reopen", () => {
    const { filePath, database } = openFile();
    database.replaceChannels(
      engine,
      [
        {
          ...general,
          isFavorite: true,
          slack: { channelName: "general", shared: true, synced: true },
        },
      ],
      [],
    );
    database.close();
    const reopened = openCacheDatabase(filePath);
    const [cached] = reopened.channels(engine);
    assert.isTrue(cached?.isFavorite);
    assert.isTrue(cached?.slack?.shared);
    // Unstarred: saved as 0, read as not starred.
    reopened.replaceChannels(engine, [{ ...general, isFavorite: false }], []);
    assert.isFalse(reopened.channels(engine)[0]?.isFavorite);
    // Not said (an older list): left out of the view.
    reopened.replaceChannels(engine, [general], []);
    assert.notProperty(reopened.channels(engine)[0] ?? {}, "isFavorite");
    reopened.close();
  });
});

/** A rule that drops rows below position 100 for every choice but forever. */
const below100 = (keep: string) => (keep === "forever" ? undefined : 100);
/** The newest page of `messages`, the channel's latest at the last one. */
const newestOf = (messages: ReadonlyArray<PlacedMessage>, latestChange = 0) =>
  newestPageStretch({
    _tag: "MessagePage",
    messages,
    latestSequence: messages.at(-1)?.sequence ?? 0,
    latestPosition: messages.at(-1)?.position ?? 0,
    latestChange,
    hasMore: false,
  });

describe("a cached run past its channel's retention", () => {
  const conversationId = "20000000-0000-4000-8000-000000000002";
  const notes: ChannelView = {
    ...general,
    id: conversationId,
    name: "",
    visibility: "private",
    isGeneral: false,
    memberCount: 1,
    conversation: { people: [], isNotes: true, lastEntryAt: null },
  };

  it("is looked for through the unique key of positions, bounded", () => {
    const { filePath, database } = openFile();
    const raw = new DatabaseSync(filePath);
    try {
      const plan = raw
        .prepare(`EXPLAIN QUERY PLAN ${heldPastRetentionSql}`)
        .all(null, null)
        .map((row) => String(row["detail"]))
        .join(" | ");
      assert.include(plan, "messages_position_key (run_id=? AND position<?)", plan);
      assert.notMatch(plan, /SCAN messages\b(?! USING)/, plan);
    } finally {
      raw.close();
      database.close();
    }
  });

  it("is dropped whole while it holds a message past the cutoff, and kept for forever", () => {
    const { database } = openFile();
    database.replaceChannels(engine, [general, notes], []);
    database.saveMessages(engine, generalId, newestOf([writtenAt(1, 50), writtenAt(2, 150)]));
    database.saveMessages(
      engine,
      conversationId,
      newestOf([{ ...writtenAt(1, 60), channelId: conversationId }]),
    );
    // Everything is kept forever: the workspace and the channel say nothing.
    assert.deepStrictEqual(database.dropRunsPastRetention(engine, below100), []);
    // The channel keeps 30 days; the notes follow the workspace, forever.
    database.replaceChannels(
      engine,
      [{ ...general, messageRetention: { own: "30d", keep: "30d" } }, notes],
      [],
    );
    assert.deepStrictEqual(database.dropRunsPastRetention(engine, below100), [generalId]);
    assert.isUndefined(database.newestMessages(engine, generalId, 50));
    assert.isTrue(database.hasDroppedRuns());
    assert.lengthOf(cachedMessages(database.newestMessages(engine, conversationId, 50)), 1);
    // The workspace keeps 90 days now: the notes follow it.
    database.replaceWorkspaces([
      { id: engine, name: "Analytical Engine", role: "member", messageRetention: "90d" },
    ]);
    assert.deepStrictEqual(database.dropRunsPastRetention(engine, below100), [conversationId]);
    // Nothing is left to drop.
    assert.deepStrictEqual(database.dropRunsPastRetention(engine, below100), []);
    database.close();
  });

  it("follows its workspace's choice now, not the keep its channel list said", () => {
    const { database } = openFile();
    // The channel list was read while the workspace kept 30 days.
    database.replaceWorkspaces([
      { id: engine, name: "Analytical Engine", role: "member", messageRetention: "30d" },
    ]);
    database.replaceChannels(
      engine,
      [{ ...general, messageRetention: { own: null, keep: "30d" } }],
      [],
    );
    database.saveMessages(engine, generalId, newestOf([writtenAt(1, 50), writtenAt(2, 150)]));
    // The workspace keeps them forever now; its channels were not listed again.
    database.replaceWorkspaces([
      { id: engine, name: "Analytical Engine", role: "member", messageRetention: "forever" },
    ]);
    assert.deepStrictEqual(database.dropRunsPastRetention(engine, below100), []);
    assert.lengthOf(cachedMessages(database.newestMessages(engine, generalId, 50)), 2);
    // Shorter again: the run goes, whatever the stale keep says.
    database.replaceChannels(
      engine,
      [{ ...general, messageRetention: { own: null, keep: "forever" } }],
      [],
    );
    database.replaceWorkspaces([
      { id: engine, name: "Analytical Engine", role: "member", messageRetention: "7d" },
    ]);
    assert.deepStrictEqual(database.dropRunsPastRetention(engine, below100), [generalId]);
    database.close();
  });

  it("is kept while what is past the cutoff is deleted, or newer than it", () => {
    const { database } = openFile();
    database.replaceChannels(
      engine,
      [{ ...general, messageRetention: { own: "7d", keep: "7d" } }],
      [],
    );
    const parent = writtenAt(1, 50);
    database.saveMessages(
      engine,
      generalId,
      newestOf(
        [
          // A tombstone past the cutoff, which holds no text.
          { ...parent, text: "", change: 3, deletedAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 1)) },
          { ...writtenAt(2, 150), text: "Newer than the cutoff" },
        ],
        3,
      ),
    );
    assert.deepStrictEqual(database.dropRunsPastRetention(engine, below100), []);
    // The run stays: its newer message is still read from it.
    assert.deepStrictEqual(
      cachedMessages(database.newestMessages(engine, generalId, 50)).map((entry) => entry.text),
      ["Newer than the cutoff"],
    );
    database.close();
  });

  it("is kept while what is past the cutoff is a history line, which the server keeps", () => {
    const { database } = openFile();
    database.replaceChannels(engine, [general, notes], []);
    database.replaceWorkspaces([
      { id: engine, name: "Analytical Engine", role: "member", messageRetention: "7d" },
    ]);
    const line: PlacedMessage = {
      ...writtenAt(1, 50),
      channelId: conversationId,
      author: null,
      text: "",
      event: { _tag: "PeopleAdded", people: [], sharedHistory: false },
    };
    database.saveMessages(
      engine,
      conversationId,
      newestOf([line, { ...writtenAt(2, 150), channelId: conversationId }]),
    );
    assert.deepStrictEqual(database.dropRunsPastRetention(engine, below100), []);
    assert.lengthOf(cachedMessages(database.newestMessages(engine, conversationId, 50)), 2);
    database.close();
  });

  it("is kept while what is past the cutoff is a Slack link's line, which the server keeps", () => {
    const { database } = openFile();
    database.replaceChannels(
      engine,
      [{ ...general, messageRetention: { own: "7d", keep: "7d" } }],
      [],
    );
    const line: PlacedMessage = {
      ...writtenAt(1, 50),
      author: null,
      text: "",
      event: { _tag: "SlackLinked", slackChannelName: "general" },
    };
    database.saveMessages(engine, generalId, newestOf([line, writtenAt(2, 150)]));
    assert.deepStrictEqual(database.dropRunsPastRetention(engine, below100), []);
    assert.lengthOf(cachedMessages(database.newestMessages(engine, generalId, 50)), 2);
    database.close();
  });
});

describe("pins and saved messages in the cache", () => {
  it("keeps a message's pin with its change, and whether it is saved by the newest read", () => {
    const { filePath, database } = openFile();
    const pinnedAt = DateTime.makeUnsafe(Date.UTC(2026, 11, 20, 9));
    const pinned: PlacedMessage = {
      ...written(2),
      change: 4,
      pinned: { pinnedByUserId: ada, pinnedByName: "Ada", pinnedAt },
      isSaved: true,
    };
    const shown = () =>
      cachedMessages(database.newestMessages(engine, generalId, 50)).find(
        (entry) => entry.id === pinned.id,
      );
    database.saveMessages(engine, generalId, feed([written(1), pinned], 0));
    assert.strictEqual(shown()?.pinned?.pinnedByName, "Ada");
    assert.isTrue(shown()?.isSaved);

    // An older copy (a page read before the pin) never takes the pin away,
    // but says it is no longer saved: saving takes no change.
    database.saveMessages(engine, generalId, feed([written(1), { ...written(2), change: 3 }], 0));
    assert.strictEqual(shown()?.pinned?.pinnedByName, "Ada");
    assert.isUndefined(shown()?.isSaved);

    // Saved here: written at once.
    database.saveMessageSaved(engine, generalId, 2, pinned.id, true);
    assert.isTrue(shown()?.isSaved);

    // Unpinned: the newer change brings no pin.
    database.saveMessages(engine, generalId, feed([written(1), { ...written(2), change: 5 }], 0));
    assert.isUndefined(shown()?.pinned);

    // Background unsave without sequence still clears is_saved in SQLite.
    database.saveMessageSaved(engine, generalId, undefined, pinned.id, true);
    assert.isTrue(shown()?.isSaved);
    database.saveMessageSaved(engine, generalId, undefined, pinned.id, false);
    assert.isUndefined(shown()?.isSaved);

    // Tombstone rows never take is_saved = 1 from a stale pre-delete page.
    const deletedAt = DateTime.makeUnsafe(Date.UTC(2026, 11, 20, 10));
    database.saveMessages(
      engine,
      generalId,
      feed([written(1), { ...written(2), change: 6, deletedAt, text: "" }], 0),
    );
    database.saveMessages(
      engine,
      generalId,
      feed([written(1), { ...written(2), change: 3, isSaved: true }], 0),
    );
    const raw = new DatabaseSync(filePath);
    try {
      const savedOnTombstone = raw
        .prepare("SELECT is_saved FROM messages WHERE message_id = ?")
        .get(pinned.id);
      assert.strictEqual(savedOnTombstone?.["is_saved"], 0);
    } finally {
      raw.close();
    }
  });
});

const namesOf = (database: ReturnType<typeof openCacheDatabase>) =>
  cachedMessages(database.newestMessages(engine, generalId, 50)).map(
    (message) => message.sentByAgent,
  );

describe("the agent that sent a message as its author, in the cache", () => {
  it("is kept through an edit, and goes with a delete", () => {
    const { database } = openFile();
    const sent = { ...written(2), sentByAgent: "Claude Code" };
    database.saveMessages(engine, generalId, pageAt([written(1), sent, written(3)], 3, 0));
    assert.deepStrictEqual(namesOf(database), [undefined, "Claude Code", undefined]);
    database.saveChanges(engine, generalId, [{ ...sent, text: "Edited", change: 1 }], {
      from: 0,
      reached: 1,
    });
    assert.deepStrictEqual(namesOf(database), [undefined, "Claude Code", undefined]);
    database.saveChanges(engine, generalId, [deletedCopy(sent, 2)], { from: 1, reached: 2 });
    assert.deepStrictEqual(namesOf(database), [undefined, undefined]);
    database.close();
  });

  it("is taken from a copy of the same change when the row an older app saved has none", () => {
    const { filePath, database } = openFile();
    database.saveMessages(engine, generalId, pageAt([written(1), written(2)], 2, 0));
    database.close();
    toLayout31(filePath);
    const reopened = openCacheDatabase(filePath);
    assert.deepStrictEqual(namesOf(reopened), [undefined, undefined]);
    const sent = { ...written(2), sentByAgent: "Codex" };
    reopened.saveMessages(engine, generalId, pageAt([written(1), sent], 2, 0));
    assert.deepStrictEqual(namesOf(reopened), [undefined, "Codex"]);
    reopened.close();
  });
});
