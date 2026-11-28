import { assert, describe, it } from "@effect/vitest";
import type { ChannelView, Message } from "@zeke/shared";
import { DateTime } from "effect";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import { openCacheDatabase } from "../src/main/cache/cacheDatabase.ts";
import { cacheFileName, prepareCacheFile } from "../src/main/cache/cacheFiles.ts";
import { messageRowStatements } from "../src/main/cache/cacheMessages.ts";
import {
  feedPageStretch,
  newestPageStretch,
  threadPageClaim,
} from "../src/main/cache/messageRuns.ts";
import { cachedMessages, makeCacheFolder, removeCacheFolders } from "./cacheFakes.ts";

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

const written = (sequence: number): Message => ({
  _tag: "Message",
  id: uuid(3, sequence),
  channelId: generalId,
  sequence,
  clientMessageId: uuid(4, sequence),
  author: { _tag: "Person", userId: "grace", name: "Grace", image: null },
  text: `Message ${sequence}`,
  createdAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 27) + sequence * 1000),
  event: null,
  thread: null,
  reply: null,
});

/** Reply `sequence` to `parent`, the thread's `count`-th, also in the channel when `also`. */
const replyTo = (parent: Message, sequence: number, count: number, also = false): Message => ({
  ...written(sequence),
  reply: {
    parentMessageId: parent.id,
    parentSequence: parent.sequence,
    parentExcerpt: parent.text,
    alsoInChannel: also,
    thread: {
      replyCount: count,
      lastReplyAt: written(sequence).createdAt,
      lastReplySequence: sequence,
    },
  },
});

const openFile = () => {
  const folder = makeCacheFolder();
  const filePath = prepareCacheFile(folder, cacheFileName(ada));
  const database = openCacheDatabase(filePath);
  database.replaceWorkspaces([{ id: engine, name: "Analytical Engine", role: "member" }]);
  database.replaceChannels(engine, [general]);
  return { filePath, database };
};

const feed = (messages: ReadonlyArray<Message>, after: number) =>
  feedPageStretch({ _tag: "MessagePage", messages, latestSequence: 0, hasMore: false }, after);

describe("the statements on message rows", () => {
  it("each go through an index, never scanning the messages", () => {
    const { filePath, database } = openFile();
    const raw = new DatabaseSync(filePath);
    try {
      for (const [name, sql] of Object.entries(messageRowStatements)) {
        const plan = raw
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => null))
          .map((row) => String(row["detail"]));
        const text = plan.join(" | ");
        assert.notMatch(text, /SCAN (m|messages)\b(?! USING)/, `${name}: ${text}`);
        if (name === "newestMainList" || name === "mainListBefore") {
          assert.include(text, "messages_main_list_idx", `${name}: ${text}`);
        }
        if (name === "threadReplies") {
          assert.include(text, "messages_thread_idx", `${name}: ${text}`);
        }
        if (name === "parent" || name === "summaryForward" || name === "setKnownFrom") {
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
    const older = database.messagesBefore(engine, generalId, 72, 50);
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
    const before = database.threadPage(engine, generalId, parent, 5, 2);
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
        hasMore: false,
      }),
    );
    const summary = (count: number, last: number) => ({
      replyCount: count,
      lastReplyAt: parent.createdAt,
      lastReplySequence: last,
    });
    const pageOf = (latestSequence: number, count: number, last: number) => {
      const page = {
        _tag: "ThreadPage" as const,
        parent: { ...parent, thread: summary(count, last) },
        replies: [replyTo(parent, 2, 1)],
        latestSequence,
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
        hasMore: true,
      }),
    );
    assert.isUndefined(database.threadPage(engine, generalId, parent, undefined, 50));
    database.close();
  });
});
