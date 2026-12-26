import { assert, describe, it } from "@effect/vitest";
import type { ChannelView, Message, WorkspaceView } from "@zeke/shared";
import { DateTime, Effect, Layer, Logger } from "effect";
import { TestClock } from "effect/testing";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect } from "vitest";
import { Cache } from "../src/main/cache/Cache.ts";
import { readCarriedFrom } from "../src/main/cache/cacheDatabase.ts";
import { cacheLayoutVersion, migrations } from "../src/main/cache/cacheMigrations.ts";
import {
  cacheFileName,
  keptCacheFiles,
  queueFileName,
  queueWritingFileName,
  renameCacheFile,
} from "../src/main/cache/cacheFiles.ts";
import { maxKeptFileTries, reduceToQueue, writeQueueFile } from "../src/main/cache/queueFiles.ts";
import { noCarriedDocs } from "../src/main/cache/cacheDocs.ts";
import { asPosition, type PlacedMessage, sentStretch } from "../src/main/cache/messageRuns.ts";
import { keptFileRetryPause } from "../src/main/cache/queueKeeper.ts";
import {
  mergeQueues,
  type UnsentMessage,
  withChannelList,
  withGone,
  withWorkspaceList,
} from "../src/main/cache/unsentMessages.ts";
import {
  cachedMessages,
  countCachedRows,
  keptFileOf,
  makeCacheFolder,
  removeCacheFolders,
  stretchOf,
  toLayout4,
  toLayout6,
  toLayout7,
  toLayout9,
  toLayout11,
  toLayout12,
  spanOf,
  migrateKeepingRuns,
} from "./cacheFakes.ts";

/**
 * The send queue in the local cache, on real SQLite files: its order, that
 * it survives closing the file, the layout step that adds it, and that no
 * clean-up of server copies and no recovery path deletes it, while the
 * person's own deletions and signing out do.
 */

afterEach(removeCacheFolders);

const ada = "adaUserId0000000000000000000000a";
const grace = "graceUserId00000000000000000000g";
const engine = "00000000-0000-4000-8000-000000000001";
const compilers = "00000000-0000-4000-8000-000000000002";
const generalId = "20000000-0000-4000-8000-000000000001";
const designId = "20000000-0000-4000-8000-000000000002";

const uuid = (sequence: number) => `30000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`;

const workspace = (id: string, name: string): WorkspaceView => ({ id, name, role: "member" });

const channel = (id: string, name: string): ChannelView => ({
  id,
  name,
  visibility: "public",
  isGeneral: name === "general",
  isInChannel: true,
  isCreator: false,
  memberCount: 3,
  conversation: null,
});

/** Ada's unsent message number `sequence` in `channelId`. */
const unsent = (
  sequence: number,
  channelId = generalId,
  workspaceId = engine,
  accountId = ada,
): UnsentMessage => ({
  accountId,
  workspaceId,
  channelId,
  clientMessageId: uuid(sequence),
  text: `Unsent ${sequence}`,
  status: "waiting",
  problem: null,
  workspaceName: "Analytical Engine",
  channelName: "general",
  reply: null,
});

/** The server's copy of an unsent message: saved at `sequence`, by `author`. */
const savedCopy = (
  entry: UnsentMessage,
  sequence: number,
  author = entry.accountId,
): PlacedMessage => ({
  _tag: "Message",
  id: uuid(sequence + 1000),
  channelId: entry.channelId,
  sequence,
  position: sequence,
  clientMessageId: entry.clientMessageId,
  author: { _tag: "Person", userId: author, name: "Someone", image: null },
  text: entry.text,
  createdAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 27, 12, 0, sequence)),
  event: null,
  thread: null,
  reply: null,
  mentions: null,
  mentionsReader: false,
});

const textsOf = (queue: ReadonlyArray<UnsentMessage>) => queue.map((entry) => entry.text);

const statusesOf = (queue: ReadonlyArray<UnsentMessage>) =>
  queue.map((entry) => `${entry.status} ${entry.problem}`);

/** The parent's excerpt of each queued message, `null` for one that is not a reply. */
const excerptsOf = (queue: ReadonlyArray<UnsentMessage>) =>
  queue.map((entry) => entry.reply?.parentExcerpt ?? null);

/** Unsent message `sequence` of "general", a reply to `parent` with its excerpt. */
const queuedReplyTo = (sequence: number, parent: Message): UnsentMessage => ({
  ...unsent(sequence),
  reply: {
    parentMessageId: parent.id,
    parentExcerpt: parent.text,
    parentExcerptCut: false,
    alsoInChannel: false,
  },
});

/** The cache files in the folder, side files and files moved to deletion left out. */
const liveFilesOf = (folder: string) =>
  existsSync(folder)
    ? readdirSync(folder).filter((name) => !name.endsWith(".deleted") && name.endsWith(".sqlite"))
    : [];

/** Ada's kept files, oldest first, as paths. */
const keptFilesOf = (folder: string) =>
  keptCacheFiles(folder, cacheFileName(ada)).map((name) => path.join(folder, name));

/** The rows of each of Ada's cache tables but the queue. */
const serverCopyCount = (folder: string) =>
  ["workspaces", "channels", "messages", "authors"].reduce(
    (total, table) => total + countCachedRows(folder, ada, table),
    0,
  );

const withCache = <A>(
  folder: string,
  use: (cache: Cache["Service"]) => Effect.Effect<A>,
  logs: Array<string> = [],
  maxPageCount?: number,
) =>
  Effect.gen(function* () {
    return yield* use(yield* Cache);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Cache.layer({ folder, maxPageCount }),
        Logger.layer([
          Logger.make((options) => {
            logs.push(JSON.stringify(Logger.formatStructured.log(options)));
          }),
        ]),
      ),
    ),
    Effect.scoped,
  );

const seed = (cache: Cache["Service"]) =>
  Effect.gen(function* () {
    yield* cache.saveWorkspaces(ada, [
      workspace(engine, "Analytical Engine"),
      workspace(compilers, "Compilers"),
    ]);
    yield* cache.saveChannels(
      ada,
      engine,
      [channel(generalId, "general"), channel(designId, "design")],
      [],
      [],
    );
  });

/** The queue as it is on the disk, read straight from the file, in order. */
const queueOnDisk = (folder: string, accountId = ada) => {
  const database = new DatabaseSync(path.join(folder, cacheFileName(accountId)));
  try {
    return database
      .prepare("SELECT text, status FROM unsent_messages ORDER BY position")
      .all()
      .map((row) => `${String(row["text"])} ${String(row["status"])}`);
  } finally {
    database.close();
  }
};

/** The first layout's tables, as the previous app made them, with a cached workspace. */
const writeLayoutOneFile = (folder: string) => {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(path.join(folder, cacheFileName(ada)));
  database.exec(`
    CREATE TABLE workspaces (workspace_id TEXT PRIMARY KEY, position INTEGER NOT NULL,
      name TEXT NOT NULL, role TEXT NOT NULL) STRICT;
    CREATE TABLE channels (channel_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL,
      position INTEGER NOT NULL, name TEXT NOT NULL, visibility TEXT NOT NULL,
      is_general INTEGER NOT NULL, is_in_channel INTEGER NOT NULL, is_creator INTEGER NOT NULL,
      member_count INTEGER NOT NULL, run_id TEXT NOT NULL UNIQUE) STRICT;
    CREATE INDEX channels_workspace_id_idx ON channels (workspace_id, position);
    CREATE TABLE messages (run_id TEXT NOT NULL, sequence INTEGER NOT NULL,
      message_id TEXT NOT NULL, client_message_id TEXT NOT NULL, author_id TEXT,
      text TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (run_id, sequence)) STRICT;
    CREATE INDEX messages_author_id_idx ON messages (author_id);
    CREATE TABLE authors (user_id TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT;
    CREATE TABLE dropped_runs (run_id TEXT PRIMARY KEY) STRICT;
    INSERT INTO workspaces VALUES ('${engine}', 0, 'Analytical Engine', 'member');
    PRAGMA user_version = 1;
  `);
  database.close();
};

describe("the send queue", () => {
  it.effect("keeps each account's messages in the order written, channels together", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const [adaQueue, graceQueue] = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.queueUnsent(unsent(1));
          yield* cache.queueUnsent(unsent(2, designId));
          yield* cache.queueUnsent(unsent(3));
          yield* cache.queueUnsent(unsent(4, generalId, engine, grace));
          // The same id again only updates it, in place.
          yield* cache.queueUnsent({ ...unsent(1), status: "not-sent", problem: "invalid" });
          return [yield* cache.unsentMessages(ada), yield* cache.unsentMessages(grace)] as const;
        }),
      );
      assert.deepStrictEqual(textsOf(adaQueue), ["Unsent 1", "Unsent 2", "Unsent 3"]);
      assert.deepStrictEqual(
        adaQueue.map((entry) => [entry.status, entry.problem]),
        [
          ["not-sent", "invalid"],
          ["waiting", null],
          ["waiting", null],
        ],
      );
      assert.deepStrictEqual(textsOf(graceQueue), ["Unsent 4"]);
    }),
  );

  it.effect("survives closing the file, and the next start reads it back in order", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.queueUnsent(unsent(1));
          yield* cache.queueUnsent(unsent(2, designId));
          yield* cache.queueUnsent(unsent(3));
          yield* cache.setUnsentStatus(ada, uuid(3), "not-sent", "not-in-channel");
          yield* cache.deleteUnsent(ada, [uuid(2)]);
        }),
      );
      assert.deepStrictEqual(queueOnDisk(folder), ["Unsent 1 waiting", "Unsent 3 not-sent"]);
      const reopened = yield* withCache(folder, (cache) => cache.unsentMessages(ada));
      assert.deepStrictEqual(
        reopened.map((entry) => [entry.text, entry.status, entry.problem]),
        [
          ["Unsent 1", "waiting", null],
          ["Unsent 3", "not-sent", "not-in-channel"],
        ],
      );
    }),
  );

  it.effect("takes a message out once the server's copy is saved, only the account's own", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const queue = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.queueUnsent(unsent(1));
          yield* cache.queueUnsent(unsent(2));
          yield* cache.queueUnsent(unsent(3, designId));
          const key = { accountId: ada, workspaceId: engine, channelId: generalId };
          // Someone else's message with the same id, or another channel's, takes nothing.
          yield* cache.saveMessages(key, stretchOf([savedCopy(unsent(2), 1, grace)]));
          yield* cache.saveMessages(
            key,
            stretchOf([{ ...savedCopy(unsent(3), 1), channelId: generalId }]),
          );
          yield* cache.saveMessages(key, stretchOf([savedCopy(unsent(1), 1)]));
          yield* cache.saveMessages(key, sentStretch(savedCopy(unsent(2), 2)));
          return yield* cache.unsentMessages(ada);
        }),
      );
      assert.deepStrictEqual(textsOf(queue), ["Unsent 3"]);
      assert.deepStrictEqual(queueOnDisk(folder), ["Unsent 3 waiting"]);
    }),
  );

  it.effect("is kept by every clean-up of server copies", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const queue = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.queueUnsent(unsent(1));
          yield* cache.queueUnsent(unsent(2, designId));
          yield* cache.queueUnsent(unsent(3, generalId, compilers));
          // Removed from a channel, a workspace gone, a list without them.
          yield* cache.forgetChannel({ accountId: ada, workspaceId: engine, channelId: designId });
          yield* cache.keepOnlyChannels(ada, engine, [], [], 0);
          yield* cache.forgetWorkspace(ada, compilers);
          yield* cache.saveWorkspaces(ada, []);
          return yield* cache.unsentMessages(ada);
        }),
      );
      assert.deepStrictEqual(textsOf(queue), ["Unsent 1", "Unsent 2", "Unsent 3"]);
      assert.strictEqual(countCachedRows(folder, ada, "workspaces"), 0);
      assert.strictEqual(countCachedRows(folder, ada, "unsent_messages"), 3);
    }),
  );

  it.effect(
    "keeps a conversation's messages waiting when a list leaves it out but names it unlisted",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const [afterList, afterSequences, afterLost] = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            // `designId` stands for a conversation hidden on another computer.
            yield* cache.queueUnsent(unsent(1, designId));
            yield* cache.saveChannels(ada, engine, [channel(generalId, "general")], [designId], []);
            const listed = yield* cache.unsentMessages(ada);
            // No list saved since: these answers count.
            const saves = yield* cache.channelSaves(ada, engine);
            yield* cache.keepOnlyChannels(ada, engine, [generalId], [designId], saves);
            const sequenced = yield* cache.unsentMessages(ada);
            // Neither listed nor unlisted: lost for the person.
            yield* cache.keepOnlyChannels(ada, engine, [generalId], [], saves);
            return [listed, sequenced, yield* cache.unsentMessages(ada)] as const;
          }),
        );
        assert.deepStrictEqual(statusesOf(afterList), ["waiting null"]);
        assert.deepStrictEqual(statusesOf(afterSequences), ["waiting null"]);
        assert.deepStrictEqual(statusesOf(afterLost), ["not-sent gone"]);
      }),
  );

  it.effect("deletes a channel's or a workspace's messages when the person leaves it", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const [afterChannel, afterWorkspace] = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.queueUnsent(unsent(1));
          yield* cache.queueUnsent(unsent(2, designId));
          yield* cache.queueUnsent(unsent(3, generalId, compilers));
          yield* cache.deleteUnsentOf(ada, engine, designId);
          const channelLeft = yield* cache.unsentMessages(ada);
          yield* cache.deleteUnsentOf(ada, engine);
          return [channelLeft, yield* cache.unsentMessages(ada)] as const;
        }),
      );
      assert.deepStrictEqual(textsOf(afterChannel), ["Unsent 1", "Unsent 3"]);
      assert.deepStrictEqual(textsOf(afterWorkspace), ["Unsent 3"]);
      assert.deepStrictEqual(queueOnDisk(folder), ["Unsent 3 waiting"]);
    }),
  );

  it.effect(
    "writes a message the disk could not take once it can, with no other call, and says so meanwhile",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const [notSavedThen, notSavedAfter, followed] = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            let changes = 0;
            yield* cache.followUnsent(Effect.sync(() => (changes += 1)));
            yield* seed(cache);
            yield* cache.queueUnsent(unsent(1));
            // Another program holds the file: the next write fails.
            const raw = new DatabaseSync(path.join(folder, cacheFileName(ada)));
            raw.exec("BEGIN EXCLUSIVE");
            yield* cache.queueUnsent(unsent(2));
            const then = yield* cache.unsentNotSaved;
            raw.exec("ROLLBACK");
            raw.close();
            // No other call: the retry timer writes it.
            yield* TestClock.adjust("1 second");
            return [then, yield* cache.unsentNotSaved, changes] as const;
          }),
        );
        assert.deepStrictEqual([...notSavedThen], [ada]);
        assert.deepStrictEqual([...notSavedAfter], []);
        // Queued twice, not saved, saved: each told to the followers.
        assert.isAtLeast(followed, 4);
        assert.deepStrictEqual(queueOnDisk(folder), ["Unsent 1 waiting", "Unsent 2 waiting"]);
      }),
  );

  it.effect("goes with every file of the account when the person signs out", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const afterSignOut = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.queueUnsent(unsent(1));
          yield* cache.forgetAccount(ada);
          return yield* cache.unsentMessages(ada);
        }),
      );
      assert.deepStrictEqual(afterSignOut, []);
      const left = existsSync(folder)
        ? readdirSync(folder).filter((name) => !name.endsWith(".deleted"))
        : [];
      assert.deepStrictEqual(left, []);
    }),
  );

  it.effect(
    "outlives the start-up sweep of an account not saved: the server copies go, the queue stays",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveMessages(
              { accountId: ada, workspaceId: engine, channelId: generalId },
              stretchOf([savedCopy(unsent(9), 1, grace)]),
            );
            yield* cache.queueUnsent(unsent(1));
            yield* cache.queueUnsent(unsent(2, designId));
            // Grace has nothing unsent: her file goes whole.
            yield* cache.saveWorkspaces(grace, [workspace(engine, "Analytical Engine")]);
          }),
        );
        // The next start knows no account (Linux, or a token it cannot decrypt).
        const swept = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* cache.keepOnlyAccounts([]);
            return yield* cache.allUnsent;
          }),
        );
        // Not read into memory: nothing shows it until the account is listed.
        assert.deepStrictEqual(swept, []);
        assert.deepStrictEqual(queueOnDisk(folder), ["Unsent 1 waiting", "Unsent 2 waiting"]);
        assert.strictEqual(serverCopyCount(folder), 0);
        assert.isFalse(existsSync(path.join(folder, cacheFileName(grace))));
        // A later start sweeps again and keeps it again; the account, once it
        // signs in, finds it in its file.
        const afterSignIn = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* cache.keepOnlyAccounts([]);
            yield* cache.allowAccount(ada);
            yield* seed(cache);
            return yield* cache.unsentMessages(ada);
          }),
        );
        assert.deepStrictEqual(textsOf(afterSignIn), ["Unsent 1", "Unsent 2"]);
        assert.deepStrictEqual(
          afterSignIn.map((entry) => [entry.workspaceName, entry.channelName]),
          [
            ["Analytical Engine", "general"],
            ["Analytical Engine", "general"],
          ],
        );
      }),
  );

  it.effect(
    "stays on the disk alone when the file goes without the person choosing it, and returns at a new sign-in",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const [kept, afterAllow] = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.queueUnsent(unsent(1));
            yield* cache.forgetAccount(ada, { keepUnsent: true });
            const inMemory = yield* cache.unsentMessages(ada);
            // Reduced to its queue on the disk, at once.
            assert.deepStrictEqual(queueOnDisk(folder), ["Unsent 1 waiting"]);
            assert.strictEqual(serverCopyCount(folder), 0);
            // Nothing of it may be written while the account is forgotten.
            yield* cache.saveWorkspaces(ada, [workspace(engine, "Analytical Engine")]);
            assert.strictEqual(serverCopyCount(folder), 0);
            yield* cache.allowAccount(ada);
            return [inMemory, yield* cache.unsentMessages(ada)] as const;
          }),
        );
        assert.deepStrictEqual(textsOf(kept), ["Unsent 1"]);
        assert.deepStrictEqual(textsOf(afterAllow), ["Unsent 1"]);
        // It survives a restart too.
        const reopened = yield* withCache(folder, (cache) => cache.unsentMessages(ada));
        assert.deepStrictEqual(textsOf(reopened), ["Unsent 1"]);
      }),
  );

  it.effect(
    "leaves no file when the file goes without the person choosing it and nothing waits",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.forgetAccount(ada, { keepUnsent: true });
          }),
        );
        assert.isFalse(existsSync(path.join(folder, cacheFileName(ada))));
      }),
  );

  it.effect(
    "keeps the queue of a file this run could not read, and of its kept files, when the token goes",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const filePath = path.join(folder, cacheFileName(ada));
        yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.queueUnsent(unsent(1));
          }),
        );
        // A file kept aside by an earlier recovery holds message 1; the
        // account's file has moved on to message 2.
        const keptPath = path.join(folder, keptFileOf(ada, 1));
        copyFileSync(filePath, keptPath);
        if (existsSync(`${filePath}-wal`)) {
          copyFileSync(`${filePath}-wal`, `${keptPath}-wal`);
        }
        const raw = new DatabaseSync(filePath);
        raw.exec(`DELETE FROM unsent_messages`);
        raw
          .prepare(
            `INSERT INTO unsent_messages (client_message_id, workspace_id, channel_id, text,
               status, problem, workspace_name, channel_name)
             VALUES (?, ?, ?, 'Unsent 2', 'waiting', NULL, '', '')`,
          )
          .run(uuid(2), engine, generalId);
        // Another program holds the file, so this run cannot open it.
        raw.exec("BEGIN EXCLUSIVE");
        const kept = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* cache.forgetAccount(ada, { keepUnsent: true });
            return yield* cache.unsentMessages(ada);
          }),
        );
        raw.exec("ROLLBACK");
        raw.close();
        assert.deepStrictEqual(textsOf(kept), ["Unsent 1", "Unsent 2"]);
        assert.deepStrictEqual(queueOnDisk(folder), ["Unsent 1 waiting", "Unsent 2 waiting"]);
        assert.strictEqual(serverCopyCount(folder), 0);
        assert.deepStrictEqual(keptFilesOf(folder), []);
      }),
  );
});

/**
 * A copy of the account's file at `name` (in `folder`, or a path of its
 * own), taken through SQLite, so it holds what the write-ahead log held
 * too, in the rollback journal mode.
 */
const copyAccountFile = (folder: string, name: string, accountId = ada) => {
  const source = new DatabaseSync(path.join(folder, cacheFileName(accountId)));
  try {
    source.exec(`VACUUM INTO '${path.resolve(folder, name)}'`);
  } finally {
    source.close();
  }
};

/** Holds `file` locked as another program would, so every read of it is busy; returns the release. */
const holdLocked = (file: string) => {
  const raw = new DatabaseSync(file);
  // A copy is in the rollback journal, where an exclusive lock keeps every reader out.
  raw.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;");
  raw.exec("UPDATE unsent_messages SET status = status");
  return () => {
    raw.exec("COMMIT");
    raw.close();
  };
};

/** Ada's file with the queue `texts` (her messages by number), written by the cache and closed. */
const writeAdaQueue = (folder: string, numbers: ReadonlyArray<number>) =>
  withCache(folder, (cache) =>
    Effect.gen(function* () {
      yield* seed(cache);
      for (const n of numbers) {
        yield* cache.queueUnsent(unsent(n));
      }
    }),
  );

describe("the queue and the account's files", () => {
  it.effect(
    "keeps the queue of a forgotten account whose reduction failed, whatever reaches the account late",
    () =>
      Effect.gen(function* () {
        const written = makeCacheFolder();
        yield* writeAdaQueue(written, [1]);
        // Ada's file, copied into a folder no cache has open yet.
        const folder = makeCacheFolder();
        mkdirSync(folder, { recursive: true });
        copyAccountFile(written, path.join(folder, cacheFileName(ada)));
        const release = holdLocked(path.join(folder, cacheFileName(ada)));
        const [late, kept] = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            // The token is lost while another program holds the file: the
            // queue cannot be read, so the reduction waits for a retry.
            yield* cache.forgetAccount(ada, { keepUnsent: true });
            // A late call for the forgotten account finds no file to use;
            // that does not make the empty memory the whole queue.
            const lateAnswer = yield* cache.unsentMessages(ada);
            release();
            yield* TestClock.adjust("2 seconds");
            yield* TestClock.adjust("2 seconds");
            return [lateAnswer, yield* cache.unsentMessages(ada)] as const;
          }),
        );
        assert.deepStrictEqual(late, []);
        assert.deepStrictEqual(textsOf(kept), ["Unsent 1"]);
        assert.deepStrictEqual(queueOnDisk(folder), ["Unsent 1 waiting"]);
        assert.strictEqual(serverCopyCount(folder), 0);
      }),
  );

  it.effect(
    "finishes a reduction that stopped after the account's file went: the queue-only file takes its place",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        mkdirSync(folder, { recursive: true });
        // A complete queue-only file, and no account's file: the rename
        // into its place failed.
        writeQueueFile(
          folder,
          cacheFileName(ada),
          [unsent(1), unsent(2)],
          undefined,
          noCarriedDocs,
        );
        const queue = yield* withCache(folder, (cache) => cache.unsentMessages(ada));
        assert.deepStrictEqual(textsOf(queue), ["Unsent 1", "Unsent 2"]);
        assert.deepStrictEqual(queueOnDisk(folder), ["Unsent 1 waiting", "Unsent 2 waiting"]);
        assert.isFalse(existsSync(path.join(folder, queueFileName(cacheFileName(ada)))));
      }),
  );

  it("never discards a complete queue-only file when a retry holds only part of the queue", () => {
    const folder = makeCacheFolder();
    mkdirSync(folder, { recursive: true });
    const fileName = cacheFileName(ada);
    writeQueueFile(folder, fileName, [unsent(1), unsent(2)], undefined, noCarriedDocs);
    // The retry has not read the files (memory is not the whole queue) and
    // holds only a message queued meanwhile.
    const { queue } = reduceToQueue({
      folder,
      maxPageCount: undefined,
      now: 0,
      fileName,
      accountId: ada,
      inMemory: [unsent(3)],
      inMemoryIsWhole: false,
      alreadyHeld: new Set(),
      skipBusyKept: false,
    });
    assert.deepStrictEqual(textsOf(queue), ["Unsent 1", "Unsent 2", "Unsent 3"]);
    assert.deepStrictEqual(queueOnDisk(folder), [
      "Unsent 1 waiting",
      "Unsent 2 waiting",
      "Unsent 3 waiting",
    ]);
    assert.isFalse(existsSync(path.join(folder, queueFileName(fileName))));
  });

  it.effect(
    "merges a complete queue-only file found beside a newer account's file, rather than dropping it",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        // A new sign-in started a new file with message 3, while the older
        // queue (1 and 2) still waited in a complete queue-only file.
        yield* writeAdaQueue(folder, [3]);
        writeQueueFile(
          folder,
          cacheFileName(ada),
          [unsent(1), unsent(2)],
          undefined,
          noCarriedDocs,
        );
        const queue = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* cache.keepOnlyAccounts([ada]);
            return yield* cache.unsentMessages(ada);
          }),
        );
        assert.deepStrictEqual(textsOf(queue), ["Unsent 1", "Unsent 2", "Unsent 3"]);
        assert.deepStrictEqual(queueOnDisk(folder), [
          "Unsent 1 waiting",
          "Unsent 2 waiting",
          "Unsent 3 waiting",
        ]);
        assert.deepStrictEqual(keptFilesOf(folder), []);
      }),
  );

  it.effect(
    "takes a queue-only file still being written for a write that stopped, never for the queue",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        mkdirSync(folder, { recursive: true });
        const fileName = cacheFileName(ada);
        // Written to the end, but under the name of a write in progress.
        writeQueueFile(folder, fileName, [unsent(1)], undefined, noCarriedDocs);
        renameSync(
          path.join(folder, queueFileName(fileName)),
          path.join(folder, queueWritingFileName(fileName)),
        );
        const queue = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* cache.keepOnlyAccounts([ada]);
            return yield* cache.unsentMessages(ada);
          }),
        );
        assert.deepStrictEqual(queue, []);
        assert.deepStrictEqual(liveFilesOf(folder), []);
      }),
  );

  it.effect("tries a busy kept file again at the next call, and carries it over then", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      yield* writeAdaQueue(folder, [1]);
      // A kept file holding message 1; the account's file has moved on.
      copyAccountFile(folder, keptFileOf(ada, 1));
      const raw = new DatabaseSync(path.join(folder, cacheFileName(ada)));
      raw.exec("DELETE FROM unsent_messages");
      raw.close();
      const release = holdLocked(path.join(folder, keptFileOf(ada, 1)));
      const [busy, keptThen, after] = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          const whileBusy = yield* cache.unsentMessages(ada);
          const keptWhileBusy = keptFilesOf(folder).length;
          release();
          // The next call on the file, not only the next start.
          yield* cache.workspaces(ada);
          return [whileBusy, keptWhileBusy, yield* cache.unsentMessages(ada)] as const;
        }),
      );
      // A passing failure keeps the file: nothing in it is lost.
      assert.deepStrictEqual(busy, []);
      assert.strictEqual(keptThen, 1);
      assert.deepStrictEqual(textsOf(after), ["Unsent 1"]);
      assert.deepStrictEqual(queueOnDisk(folder), ["Unsent 1 waiting"]);
      assert.deepStrictEqual(keptFilesOf(folder), []);
    }),
  );

  it.effect("truncates the write-ahead log once a queue written whole takes a message out", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const secret = "zq-deleted-unsent-text-81730";
      const filePath = path.join(folder, cacheFileName(ada));
      const [walAfter, fileAfter] = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.queueUnsent({ ...unsent(1), text: secret });
          yield* cache.queueUnsent(unsent(2));
          // The person deletes message 1 while another program holds the
          // file: the queue is written whole later, without it.
          const raw = new DatabaseSync(filePath);
          raw.exec("BEGIN EXCLUSIVE");
          yield* cache.deleteUnsent(ada, [uuid(1)]);
          raw.exec("ROLLBACK");
          raw.close();
          yield* TestClock.adjust("1 second");
          yield* TestClock.adjust("2 seconds");
          // Read while the cache still holds the file open: closing it
          // would fold the log in by itself.
          return [
            existsSync(`${filePath}-wal`) ? readFileSync(`${filePath}-wal`) : Buffer.alloc(0),
            readFileSync(filePath),
          ] as const;
        }),
      );
      assert.strictEqual(walAfter.length, 0);
      assert.isFalse(fileAfter.includes(secret));
      assert.deepStrictEqual(queueOnDisk(folder), ["Unsent 2 waiting"]);
    }),
  );

  it.effect(
    "writes someone only in Slack by name in a queued reply's excerpt, from a parent edited or read again",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const jonah = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
        const key = { accountId: ada, workspaceId: engine, channelId: generalId };
        const parent: Message = { ...savedCopy(unsent(1), 1, grace), text: "Ask someone" };
        const reply: UnsentMessage = {
          ...unsent(2),
          reply: {
            parentMessageId: parent.id,
            parentExcerpt: parent.text,
            parentExcerptCut: false,
            alsoInChannel: false,
          },
        };
        const naming: Message = {
          ...parent,
          text: `Ask <@${jonah}>`,
          change: 2,
          mentions: {
            people: [{ userId: jonah, name: "Jonah Park", slack: true }],
            channel: false,
            here: false,
          },
        };
        const excerpts = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveMessages(key, stretchOf([parent]));
            yield* cache.queueUnsent(reply);
            yield* cache.saveChanges(key, [naming], { from: 0, reached: 2 });
            const afterEdit = excerptsOf(yield* cache.unsentMessages(ada));
            // Read again in a page that replaces the run: the run's copy names him too.
            yield* cache.saveMessages(key, { ...stretchOf([naming]), fresh: true });
            return { afterEdit, afterRead: excerptsOf(yield* cache.unsentMessages(ada)) };
          }),
        );
        assert.deepStrictEqual(excerpts, {
          afterEdit: ["Ask @Jonah Park"],
          afterRead: ["Ask @Jonah Park"],
        });
      }),
  );

  it.effect(
    "gives queued replies their parent's new excerpt after an edit and none after a delete, in memory and on every file",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const earlier = "zq-earlier-parent-of-unsent-52207";
        const edited = "zq-edited-parent-of-unsent-52208";
        const filePath = path.join(folder, cacheFileName(ada));
        const key = { accountId: ada, workspaceId: engine, channelId: generalId };
        const parent: Message = {
          ...savedCopy(unsent(1), 1, grace),
          text: `${earlier} parent`,
        };
        /** Ada's queued reply number `sequence` to `parent`, in `channelId`. */
        const replyOf = (sequence: number, channelId = generalId): UnsentMessage => ({
          ...unsent(sequence, channelId),
          reply: {
            parentMessageId: parent.id,
            parentExcerpt: parent.text,
            parentExcerptCut: false,
            alsoInChannel: sequence % 2 === 0,
          },
        });
        /** The excerpts of the queued replies on the disk, in order. */
        const excerptsOnDisk = () => {
          const database = new DatabaseSync(filePath);
          try {
            return database
              .prepare("SELECT parent_excerpt FROM unsent_messages ORDER BY position")
              .all()
              .map((row) => row["parent_excerpt"]);
          } finally {
            database.close();
          }
        };
        /** Whether `marker` is in the file or its write-ahead log. */
        const onDisk = (marker: string) =>
          [filePath, `${filePath}-wal`].some(
            (file) => existsSync(file) && readFileSync(file).includes(marker),
          );
        const result = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveMessages(key, stretchOf([parent]));
            yield* cache.queueUnsent(replyOf(2));
            yield* cache.queueUnsent(replyOf(3));
            yield* cache.queueUnsent(unsent(4));
            // Another channel's message that names the same id is not touched.
            yield* cache.queueUnsent(replyOf(5, designId));
            const raw = new DatabaseSync(filePath);
            raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
            raw.close();
            const before = onDisk(earlier);
            // The edit's answer, or the catch-up of changes.
            yield* cache.saveChanges(key, [{ ...parent, text: `${edited} parent`, change: 2 }], {
              from: 0,
              reached: 2,
            });
            const afterEdit = excerptsOf(yield* cache.unsentMessages(ada));
            const diskAfterEdit = excerptsOnDisk();
            const earlierAfterEdit = onDisk(earlier);
            // A copy read before that edit takes nothing back.
            yield* cache.saveChanges(key, [{ ...parent, text: "Stale", change: 1 }], undefined);
            const afterStale = excerptsOf(yield* cache.unsentMessages(ada));
            // The delete's answer: no excerpt is left.
            yield* cache.saveChanges(
              key,
              [
                {
                  ...parent,
                  text: "",
                  author: null,
                  change: 3,
                  deletedAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 30)),
                },
              ],
              { from: 2, reached: 3 },
            );
            // The log is truncated a moment later, as after an edit.
            yield* TestClock.adjust("1 second");
            return {
              before,
              afterEdit,
              diskAfterEdit,
              earlierAfterEdit,
              afterStale,
              afterDelete: excerptsOf(yield* cache.unsentMessages(ada)),
              diskAfterDelete: excerptsOnDisk(),
              editedAfterDelete: onDisk(edited),
            };
          }),
        );
        assert.isTrue(result.before);
        const editedExcerpt = `${edited} parent`;
        assert.deepStrictEqual(result.afterEdit, [editedExcerpt, editedExcerpt, null, parent.text]);
        assert.deepStrictEqual(result.diskAfterEdit, [
          editedExcerpt,
          editedExcerpt,
          "",
          parent.text,
        ]);
        assert.deepStrictEqual(result.afterStale, result.afterEdit);
        assert.deepStrictEqual(result.afterDelete, ["", "", null, parent.text]);
        assert.deepStrictEqual(result.diskAfterDelete, ["", "", "", parent.text]);
        assert.isFalse(result.editedAfterDelete);
        // The design channel's reply still holds the earlier text, so it is
        // on the disk: only the general channel's replies took the change.
        assert.isTrue(result.earlierAfterEdit);
      }),
  );

  it.effect(
    "forgets queued replies' excerpts once a run is emptied or replaced fresh, but a parent the page holds, and a thread's parent gone",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const marker = "zq-parent-of-unsent-52210";
        const filePath = path.join(folder, cacheFileName(ada));
        const key = { accountId: ada, workspaceId: engine, channelId: generalId };
        const parents = [1, 2].map((sequence): PlacedMessage => ({
          ...savedCopy(unsent(sequence), sequence, grace),
          text: `${marker} ${sequence}`,
        }));
        const replyTo = (sequence: number, parent: Message, channelId = generalId) => ({
          ...unsent(sequence, channelId),
          reply: {
            parentMessageId: parent.id,
            parentExcerpt: parent.text,
            parentExcerptCut: false,
            alsoInChannel: false,
          },
        });
        const [one, two] = parents;
        if (one === undefined || two === undefined) throw new Error("No parents");
        const excerptsOnDisk = () => {
          const database = new DatabaseSync(filePath);
          try {
            return database
              .prepare("SELECT parent_excerpt FROM unsent_messages ORDER BY position")
              .all()
              .map((row) => row["parent_excerpt"]);
          } finally {
            database.close();
          }
        };
        const onDisk = () =>
          [filePath, `${filePath}-wal`].some(
            (file) => existsSync(file) && readFileSync(file).includes(`${marker} 1`),
          );
        const result = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveMessages(key, stretchOf(parents));
            const queue = () => cache.unsentMessages(ada).pipe(Effect.map(excerptsOf));
            const fill = Effect.gen(function* () {
              yield* cache.queueUnsent(replyTo(3, one));
              yield* cache.queueUnsent(replyTo(4, two));
              // Another channel's reply is not touched.
              yield* cache.queueUnsent(replyTo(5, one, designId));
            });
            yield* fill;
            // A fresh newest page holding only the second parent.
            yield* cache.saveMessages(key, { ...stretchOf([two]), fresh: true });
            const afterFresh = yield* queue();
            const diskAfterFresh = excerptsOnDisk();
            // A run emptied: no parent is known any more.
            yield* cache.emptyRun(key);
            const afterEmpty = yield* queue();
            const diskAfterEmpty = excerptsOnDisk();
            const keptBefore = onDisk();
            // A thread whose parent answered not found, in the other channel.
            yield* cache.parentGone({ ...key, channelId: designId }, one.id);
            const afterGone = yield* queue();
            // The log is truncated a moment later, as after an edit.
            yield* TestClock.adjust("1 second");
            return {
              afterFresh,
              diskAfterFresh,
              afterEmpty,
              diskAfterEmpty,
              keptBefore,
              afterGone,
              diskAfterGone: excerptsOnDisk(),
              keptAfter: onDisk(),
            };
          }),
        );
        assert.deepStrictEqual(result.afterFresh, ["", two.text, one.text]);
        assert.deepStrictEqual(result.diskAfterFresh, ["", two.text, one.text]);
        assert.deepStrictEqual(result.afterEmpty, ["", "", one.text]);
        assert.deepStrictEqual(result.diskAfterEmpty, ["", "", one.text]);
        // Only the other channel's reply kept the first parent's text.
        assert.isTrue(result.keptBefore);
        assert.deepStrictEqual(result.afterGone, ["", "", ""]);
        assert.deepStrictEqual(result.diskAfterGone, ["", "", ""]);
        assert.isFalse(result.keptAfter);
      }),
  );

  it.effect(
    "forgets queued replies' excerpts once an ordinary page replaces the run, reaching past it or lying past it",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const filePath = path.join(folder, cacheFileName(ada));
        const key = { accountId: ada, workspaceId: engine, channelId: generalId };
        const [one, two, ten, twenty] = [1, 2, 10, 20].map((sequence): PlacedMessage => ({
          ...savedCopy(unsent(sequence), sequence, grace),
          text: `zq-parent ${sequence}`,
        }));
        if (one === undefined || two === undefined || ten === undefined || twenty === undefined) {
          throw new Error("No parents");
        }
        const excerptsOnDisk = () => {
          const database = new DatabaseSync(filePath);
          try {
            return database
              .prepare("SELECT parent_excerpt FROM unsent_messages ORDER BY position")
              .all()
              .map((row) => row["parent_excerpt"]);
          } finally {
            database.close();
          }
        };
        const result = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveMessages(key, stretchOf([one, two]));
            yield* cache.queueUnsent(queuedReplyTo(3, one));
            yield* cache.queueUnsent(queuedReplyTo(4, two));
            const queue = () => cache.unsentMessages(ada).pipe(Effect.map(excerptsOf));
            // A newest page reaching past the run, not fresh: the run is
            // replaced, and only the second parent is on it.
            yield* cache.saveMessages(key, {
              ...stretchOf([two, ten]),
              kind: "page",
              span: spanOf(2, 10),
            });
            const afterReaching = yield* queue();
            const diskAfterReaching = excerptsOnDisk();
            // A catch-up's newest page lying past the run, with a gap.
            yield* cache.saveMessages(key, { ...stretchOf([twenty]), kind: "page" });
            return {
              afterReaching,
              diskAfterReaching,
              afterPast: yield* queue(),
              diskAfterPast: excerptsOnDisk(),
            };
          }),
        );
        assert.deepStrictEqual(result.afterReaching, ["", two.text]);
        assert.deepStrictEqual(result.diskAfterReaching, ["", two.text]);
        assert.deepStrictEqual(result.afterPast, ["", ""]);
        assert.deepStrictEqual(result.diskAfterPast, ["", ""]);
      }),
  );

  it.effect(
    "gives a queued reply its parent's excerpt back once a thread page or a page carries the parent, as the run holds it",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const filePath = path.join(folder, cacheFileName(ada));
        const key = { accountId: ada, workspaceId: engine, channelId: generalId };
        const [one, two, ten] = [1, 2, 10].map((sequence): PlacedMessage => ({
          ...savedCopy(unsent(sequence), sequence, grace),
          text: `zq-parent ${sequence}`,
        }));
        if (one === undefined || two === undefined || ten === undefined) {
          throw new Error("No parents");
        }
        const excerptsOnDisk = () => {
          const database = new DatabaseSync(filePath);
          try {
            return database
              .prepare("SELECT parent_excerpt FROM unsent_messages ORDER BY position")
              .all()
              .map((row) => row["parent_excerpt"]);
          } finally {
            database.close();
          }
        };
        const result = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveMessages(key, stretchOf([one, two]));
            yield* cache.queueUnsent(queuedReplyTo(3, one));
            yield* cache.queueUnsent(queuedReplyTo(4, two));
            const queue = () => cache.unsentMessages(ada).pipe(Effect.map(excerptsOf));
            // A fresh newest page holding neither parent: both forgotten.
            yield* cache.saveMessages(key, { ...stretchOf([ten]), kind: "page", fresh: true });
            const afterFresh = yield* queue();
            // The first parent's thread opened: its page carries the parent.
            yield* cache.saveThreadPage(key, { parent: one, replies: [], claim: undefined });
            const afterThread = yield* queue();
            const diskAfterThread = excerptsOnDisk();
            // Scrolling up: a page before the run carries the second parent.
            yield* cache.saveMessages(key, {
              ...stretchOf([two]),
              kind: "page",
              span: spanOf(2, 9),
            });
            const afterBefore = yield* queue();
            const diskAfterBefore = excerptsOnDisk();
            // The first parent deleted, then a thread page read before the
            // delete: the run keeps the tombstone, and so does the reply.
            yield* cache.saveChanges(
              key,
              [
                {
                  ...one,
                  text: "",
                  author: null,
                  change: 3,
                  deletedAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 30)),
                },
              ],
              undefined,
            );
            yield* cache.saveThreadPage(key, { parent: one, replies: [], claim: undefined });
            return {
              afterFresh,
              afterThread,
              diskAfterThread,
              afterBefore,
              diskAfterBefore,
              afterStale: yield* queue(),
              diskAfterStale: excerptsOnDisk(),
            };
          }),
        );
        assert.deepStrictEqual(result.afterFresh, ["", ""]);
        assert.deepStrictEqual(result.afterThread, [one.text, ""]);
        assert.deepStrictEqual(result.diskAfterThread, [one.text, ""]);
        assert.deepStrictEqual(result.afterBefore, [one.text, two.text]);
        assert.deepStrictEqual(result.diskAfterBefore, [one.text, two.text]);
        assert.deepStrictEqual(result.afterStale, ["", two.text]);
        assert.deepStrictEqual(result.diskAfterStale, ["", two.text]);
      }),
  );

  it.effect(
    "leaves no earlier text of an edited parent in any queue file once its replies take the new excerpt",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const earlier = "zq-earlier-parent-of-unsent-52209";
        const filePath = path.join(folder, cacheFileName(ada));
        const key = { accountId: ada, workspaceId: engine, channelId: generalId };
        const parent: Message = { ...savedCopy(unsent(1), 1, grace), text: `${earlier} parent` };
        const onDisk = () =>
          [filePath, `${filePath}-wal`].some(
            (file) => existsSync(file) && readFileSync(file).includes(earlier),
          );
        const [before, overwritten, after] = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            // The parent is not in the cache: only the queue holds its text.
            yield* cache.queueUnsent({
              ...unsent(2),
              reply: {
                parentMessageId: parent.id,
                parentExcerpt: parent.text,
                parentExcerptCut: false,
                alsoInChannel: false,
              },
            });
            const raw = new DatabaseSync(filePath);
            raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
            raw.close();
            const found = onDisk();
            yield* cache.saveChanges(key, [{ ...parent, text: "Rewritten", change: 1 }], {
              from: 0,
              reached: 1,
            });
            // Written over, still in the log until it is truncated a moment
            // later, as after an edit.
            const beforeTimer = onDisk();
            yield* TestClock.adjust("1 second");
            return [found, beforeTimer, onDisk()] as const;
          }),
        );
        assert.isTrue(before);
        assert.isTrue(overwritten);
        assert.isFalse(after);
        assert.isFalse(onDisk());
      }),
  );

  it.effect("reads, and brings up to date, the queue of a file of layout 2", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      yield* writeAdaQueue(folder, [1, 2]);
      const filePath = path.join(folder, cacheFileName(ada));
      // Layout 2 had no names on the queue.
      toLayout4(filePath);
      const raw = new DatabaseSync(filePath);
      raw.exec(`
        ALTER TABLE unsent_messages DROP COLUMN workspace_name;
        ALTER TABLE unsent_messages DROP COLUMN channel_name;
        ALTER TABLE channels DROP COLUMN conversation;
        ALTER TABLE messages DROP COLUMN event;
        PRAGMA user_version = 2;
      `);
      raw.close();
      assert.deepStrictEqual(
        readCarriedFrom(filePath, ada).queue.map((entry) => [entry.text, entry.workspaceName]),
        [
          ["Unsent 1", ""],
          ["Unsent 2", ""],
        ],
      );
      const [workspaces, queue] = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          const cached = yield* cache.workspaces(ada);
          yield* cache.queueUnsent(unsent(3));
          return [cached, yield* cache.unsentMessages(ada)] as const;
        }),
      );
      // The server copies stay; the queue keeps its rows, names empty.
      assert.strictEqual(workspaces.length, 2);
      assert.deepStrictEqual(
        queue.map((entry) => [entry.text, entry.channelName]),
        [
          ["Unsent 1", ""],
          ["Unsent 2", ""],
          ["Unsent 3", "general"],
        ],
      );
      const database = new DatabaseSync(filePath);
      const version = database.prepare("PRAGMA user_version").get()?.["user_version"];
      database.close();
      assert.strictEqual(version, cacheLayoutVersion);
    }),
  );

  it.effect(
    "brings a file of layout 6 up to date: runs dropped for threads' repliers, queue kept",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const key = { accountId: ada, workspaceId: engine, channelId: generalId };
        yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveMessages(
              key,
              stretchOf(
                [1, 2, 3].map((sequence) => savedCopy(unsent(10 + sequence), sequence, "someone")),
              ),
            );
            yield* cache.queueUnsent(unsent(1));
          }),
        );
        const filePath = path.join(folder, cacheFileName(ada));
        toLayout6(filePath);
        const [newest, workspaces, queue] = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            return [
              yield* cache.newestMessages(key, 10),
              yield* cache.workspaces(ada),
              yield* cache.unsentMessages(ada),
            ] as const;
          }),
        );
        // A summary of layout 6 cannot say its repliers: the next load
        // brings the messages back from the server.
        assert.isUndefined(newest);
        assert.strictEqual(workspaces.length, 2);
        assert.deepStrictEqual(
          queue.map((entry) => entry.text),
          ["Unsent 1"],
        );
        const database = new DatabaseSync(filePath);
        const version = database.prepare("PRAGMA user_version").get()?.["user_version"];
        database.close();
        assert.strictEqual(version, cacheLayoutVersion);
      }),
  );

  it.effect(
    "brings a file of layout 7 up to date: edits' columns added, then runs dropped by step 9, a queued reply's excerpt kept",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const key = { accountId: ada, workspaceId: engine, channelId: generalId };
        yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveMessages(
              key,
              stretchOf(
                [1, 2, 3].map((sequence) => savedCopy(unsent(10 + sequence), sequence, "someone")),
              ),
            );
            yield* cache.queueUnsent({
              ...unsent(1),
              reply: {
                parentMessageId: savedCopy(unsent(11), 1, "someone").id,
                parentExcerpt: "Unsent 11",
                parentExcerptCut: false,
                alsoInChannel: false,
              },
            });
          }),
        );
        const filePath = path.join(folder, cacheFileName(ada));
        toLayout7(filePath);
        const [newest, queue] = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            return [
              yield* cache.newestMessages(key, 10),
              yield* cache.unsentMessages(ada),
            ] as const;
          }),
        );
        // Step 9 dropped the run (emptying plain replies' excerpts in place
        // would walk every reply): the next load brings the messages back
        // from the server.
        assert.isUndefined(newest);
        // The queue is not touched, a queued reply's excerpt included.
        assert.deepStrictEqual(
          queue.map((entry) => [entry.text, entry.reply?.parentExcerpt]),
          [["Unsent 1", "Unsent 11"]],
        );
        const database = new DatabaseSync(filePath);
        const version = database.prepare("PRAGMA user_version").get()?.["user_version"];
        // Step 8's columns are there; the channel's new run knows no change.
        assert.deepStrictEqual(
          database
            .prepare("SELECT run_first, run_last, changes_known FROM channels WHERE channel_id = ?")
            .all(generalId)
            .map((row) => ({ ...row })),
          [{ run_first: null, run_last: null, changes_known: 0 }],
        );
        database.prepare("SELECT edited_at, change FROM messages LIMIT 1").all();
        database.close();
        assert.strictEqual(version, cacheLayoutVersion);
      }),
  );

  it.effect(
    "brings a file of layout 9 up to date: runs and rows kept, none deleted, queue kept",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const key = { accountId: ada, workspaceId: engine, channelId: generalId };
        yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveMessages(
              key,
              stretchOf(
                [1, 2].map((sequence) => savedCopy(unsent(10 + sequence), sequence, "someone")),
              ),
            );
            yield* cache.queueUnsent(unsent(1));
          }),
        );
        const filePath = path.join(folder, cacheFileName(ada));
        toLayout9(filePath);
        migrateKeepingRuns(filePath);
        const [newest, queue] = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            return [
              yield* cache.newestMessages(key, 10),
              yield* cache.unsentMessages(ada),
            ] as const;
          }),
        );
        assert.deepStrictEqual(
          newest?.messages.map((message) => [message.sequence, message.deletedAt ?? null]),
          [
            [1, null],
            [2, null],
          ],
        );
        assert.deepStrictEqual(
          queue.map((entry) => entry.text),
          ["Unsent 1"],
        );
        const database = new DatabaseSync(filePath);
        const version = database.prepare("PRAGMA user_version").get()?.["user_version"];
        database.close();
        assert.strictEqual(version, cacheLayoutVersion);
      }),
  );

  it.effect(
    "brings a file of layout 12 up to date: runs and queue kept, then open uploads recorded, read by a new run, and forgotten with a saved message",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const key = { accountId: ada, workspaceId: engine, channelId: generalId };
        yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveMessages(key, stretchOf([savedCopy(unsent(11), 1, "someone")]));
            yield* cache.queueUnsent(unsent(1));
          }),
        );
        const filePath = path.join(folder, cacheFileName(ada));
        toLayout12(filePath);
        migrateKeepingRuns(filePath);
        const upload = (index: number) => ({
          workspaceId: engine,
          channelId: generalId,
          fileId: uuid(600 + index),
        });
        const photo = {
          id: upload(2).fileId,
          name: "photo.png",
          size: 1234,
          kind: "png" as const,
          width: 640,
          height: 480,
          hasPreview: true,
        };
        const [newest, queue, recorded] = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* cache.recordOpenUpload(ada, upload(1));
            yield* cache.recordOpenUpload(ada, upload(2));
            yield* cache.recordOpenUpload(ada, upload(2));
            yield* cache.queueUnsent({ ...unsent(2), files: [photo] });
            return [
              yield* cache.newestMessages(key, 10),
              yield* cache.unsentMessages(ada),
              yield* cache.openUploads(ada),
            ] as const;
          }),
        );
        // The run and the queue of layout 12 are kept.
        assert.deepStrictEqual(
          newest?.messages.map((message) => message.sequence),
          [1],
        );
        assert.deepStrictEqual(
          queue.map((entry) => entry.text),
          ["Unsent 1", "Unsent 2"],
        );
        assert.deepStrictEqual(recorded, [upload(1), upload(2)]);
        // A new run reads them back; the queued message saved takes its file's
        // record with it, and a removal forgets the other.
        const [afterSave, afterForget] = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* cache.unsentMessages(ada);
            yield* cache.saveMessages(
              key,
              stretchOf([savedCopy(unsent(11), 1, "someone"), savedCopy(unsent(2), 2, ada)]),
            );
            const saved = yield* cache.openUploads(ada);
            yield* cache.forgetOpenUploads(ada, [upload(1).fileId]);
            return [saved, yield* cache.openUploads(ada)] as const;
          }),
        );
        assert.deepStrictEqual(afterSave, [upload(1)]);
        assert.deepStrictEqual(afterForget, []);
      }),
  );

  it.effect(
    "brings a file of layout 11 up to date: runs and queue kept, then files kept on both, also once read again",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const key = { accountId: ada, workspaceId: engine, channelId: generalId };
        yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveMessages(key, stretchOf([savedCopy(unsent(11), 1, "someone")]));
            yield* cache.queueUnsent(unsent(1));
          }),
        );
        const filePath = path.join(folder, cacheFileName(ada));
        toLayout11(filePath);
        migrateKeepingRuns(filePath);
        assert.deepStrictEqual(
          readCarriedFrom(filePath, ada).queue.map((entry) => [entry.text, entry.files]),
          [["Unsent 1", undefined]],
        );
        const photo = {
          id: uuid(500),
          name: "photo.png",
          size: 1234,
          kind: "png" as const,
          width: 640,
          height: 480,
          hasPreview: true,
        };
        const notes = {
          ...photo,
          id: uuid(501),
          name: "notes.txt",
          kind: null,
          width: null,
          height: null,
          hasPreview: false,
        };
        const withFiles = { ...savedCopy(unsent(12), 2, "someone"), files: [photo, notes] };
        const [newest, queue] = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* cache.queueUnsent({ ...unsent(2), text: "", files: [photo, notes] });
            yield* cache.saveMessages(key, stretchOf([withFiles]));
            return [
              yield* cache.newestMessages(key, 10),
              yield* cache.unsentMessages(ada),
            ] as const;
          }),
        );
        // The run of layout 11 is kept; its row has no files.
        assert.deepStrictEqual(
          newest?.messages.map((message) => [
            message.sequence,
            message.files?.map((file) => file.name),
          ]),
          [
            [1, undefined],
            [2, ["photo.png", "notes.txt"]],
          ],
        );
        assert.deepStrictEqual(
          queue.map((entry) => [entry.text, entry.files?.map((file) => file.id)]),
          [
            ["Unsent 1", undefined],
            ["", [photo.id, notes.id]],
          ],
        );
        // Read back from the file by a reader of every layout, and by a new run.
        assert.deepStrictEqual(readCarriedFrom(filePath, ada).queue[1]?.files, [photo, notes]);
        const again = yield* withCache(folder, (cache) => cache.newestMessages(key, 10));
        assert.deepStrictEqual(again?.messages[1]?.files, [photo, notes]);
        const database = new DatabaseSync(filePath);
        const version = database.prepare("PRAGMA user_version").get()?.["user_version"];
        database.close();
        assert.strictEqual(version, cacheLayoutVersion);
      }),
  );

  it("leaves out a queued message whose files do not read back, so it never goes without them", () => {
    const folder = makeCacheFolder();
    mkdirSync(folder, { recursive: true });
    const filePath = path.join(folder, "hand-made.sqlite");
    const database = new DatabaseSync(filePath);
    for (const migration of migrations) {
      migration(database);
    }
    database.exec(`
      INSERT INTO unsent_messages (client_message_id, workspace_id, channel_id, text, status, files)
        VALUES ('${uuid(1)}', '${engine}', '${generalId}', 'Broken files', 'waiting', '[{"id":1}]'),
               ('${uuid(2)}', '${engine}', '${generalId}', 'No files', 'waiting', NULL);
      PRAGMA user_version = ${cacheLayoutVersion};
    `);
    database.close();
    assert.deepStrictEqual(
      readCarriedFrom(filePath, ada).queue.map((entry) => entry.text),
      ["No files"],
    );
  });

  it.effect(
    "brings a file of layout 4 up to date: spans from its runs, then runs dropped for mentions, its queue kept, replies then kept too",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const key = { accountId: ada, workspaceId: engine, channelId: generalId };
        yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveMessages(
              key,
              stretchOf(
                [1, 2, 3].map((sequence) => savedCopy(unsent(10 + sequence), sequence, "someone")),
              ),
            );
            yield* cache.queueUnsent(unsent(1));
            yield* cache.queueUnsent(unsent(2, designId));
          }),
        );
        const filePath = path.join(folder, cacheFileName(ada));
        toLayout4(filePath);
        // Layout 4's queue reads as messages of their channels.
        assert.deepStrictEqual(
          readCarriedFrom(filePath, ada).queue.map((entry) => [entry.text, entry.reply]),
          [
            ["Unsent 1", null],
            ["Unsent 2", null],
          ],
        );
        // Step 5 gives each run its first and last message as its span.
        const raw = new DatabaseSync(filePath);
        migrations[4]?.(raw);
        raw.exec("PRAGMA user_version = 5");
        assert.deepStrictEqual(
          {
            ...raw
              .prepare("SELECT run_first, run_last FROM channels WHERE channel_id = ?")
              .get(generalId),
          },
          { run_first: 1, run_last: 3 },
        );
        raw.close();
        const reply = {
          ...unsent(3),
          reply: {
            parentMessageId: uuid(2001),
            parentExcerpt: "Message 1",
            parentExcerptCut: false,
            alsoInChannel: true,
          },
        };
        const [newest, before, queue] = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            const read = [
              yield* cache.newestMessages(key, 10),
              yield* cache.messagesBefore(key, asPosition(3), 10),
            ] as const;
            yield* cache.queueUnsent(reply);
            return [...read, yield* cache.unsentMessages(ada)] as const;
          }),
        );
        // Step 6 dropped every run: rows of layout 5 cannot say what they
        // mention, so the next load brings them back from the server.
        assert.isUndefined(newest);
        assert.isUndefined(before);
        assert.deepStrictEqual(
          queue.map((entry) => [entry.text, entry.reply]),
          [
            ["Unsent 1", null],
            ["Unsent 2", null],
            ["Unsent 3", reply.reply],
          ],
        );
        // Layout 5's queue reads back with the reply's thread and flag.
        assert.deepStrictEqual(
          readCarriedFrom(filePath, ada).queue.map((entry) => entry.reply),
          [null, null, reply.reply],
        );
        const database = new DatabaseSync(filePath);
        const version = database.prepare("PRAGMA user_version").get()?.["user_version"];
        database.close();
        assert.strictEqual(version, cacheLayoutVersion);
      }),
  );

  it.effect(
    "brings a file of layout 3 up to date, keeping its queue and its channels, its runs dropped",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveMessages(
              { accountId: ada, workspaceId: engine, channelId: generalId },
              stretchOf([savedCopy(unsent(7), 1, "someone"), savedCopy(unsent(8), 2, "someone")]),
            );
            yield* cache.queueUnsent(unsent(1));
            yield* cache.queueUnsent(unsent(2, designId));
          }),
        );
        // Layout 3 had no conversations and no history lines.
        const filePath = path.join(folder, cacheFileName(ada));
        toLayout4(filePath);
        const raw = new DatabaseSync(filePath);
        raw.exec(`
          ALTER TABLE channels DROP COLUMN conversation;
          ALTER TABLE messages DROP COLUMN event;
          PRAGMA user_version = 3;
        `);
        raw.close();
        assert.deepStrictEqual(
          readCarriedFrom(filePath, ada).queue.map((entry) => entry.text),
          ["Unsent 1", "Unsent 2"],
        );
        const [channels, messages, queue] = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            return [
              yield* cache.channels(ada, engine),
              yield* cache.newestMessages(
                { accountId: ada, workspaceId: engine, channelId: generalId },
                10,
              ),
              yield* cache.unsentMessages(ada),
            ] as const;
          }),
        );
        assert.deepStrictEqual(
          channels.map((entry) => [entry.name, entry.conversation]),
          [
            ["general", null],
            ["design", null],
          ],
        );
        // Dropped by step 6, as every run of an older layout.
        assert.deepStrictEqual(cachedMessages(messages), []);
        assert.deepStrictEqual(
          queue.map((entry) => [entry.text, entry.channelId, entry.status]),
          [
            ["Unsent 1", generalId, "waiting"],
            ["Unsent 2", designId, "waiting"],
          ],
        );
        const database = new DatabaseSync(filePath);
        const version = database.prepare("PRAGMA user_version").get()?.["user_version"];
        database.close();
        assert.strictEqual(version, cacheLayoutVersion);
      }),
  );
});

describe("the queue when a file keeps failing", () => {
  it.effect(
    "reduces the files without a kept file that stays busy, after a few tries, and carries it over later",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        yield* writeAdaQueue(folder, [1]);
        // A kept file holding message 1; the account's file has moved on to 2.
        copyAccountFile(folder, keptFileOf(ada, 1));
        const raw = new DatabaseSync(path.join(folder, cacheFileName(ada)));
        raw.exec("DELETE FROM unsent_messages");
        raw
          .prepare(
            `INSERT INTO unsent_messages (client_message_id, workspace_id, channel_id, text,
               status, problem, workspace_name, channel_name)
             VALUES (?, ?, ?, 'Unsent 2', 'waiting', NULL, '', '')`,
          )
          .run(uuid(2), engine, generalId);
        raw.close();
        const release = holdLocked(path.join(folder, keptFileOf(ada, 1)));
        const logs: Array<string> = [];
        const [whileBusy, afterRelease] = yield* withCache(
          folder,
          (cache) =>
            Effect.gen(function* () {
              yield* cache.forgetAccount(ada, { keepUnsent: true });
              // The timer tries again, with a growing pause.
              for (let step = 0; step < 2 * maxKeptFileTries; step += 1) {
                yield* TestClock.adjust("4 seconds");
              }
              const queue = yield* cache.unsentMessages(ada);
              // The server copies are gone, so a new sign-in may use the file.
              assert.strictEqual(serverCopyCount(folder), 0);
              assert.deepStrictEqual(queueOnDisk(folder), ["Unsent 2 waiting"]);
              // Left in place, with its queue.
              assert.strictEqual(keptFilesOf(folder).length, 1);
              release();
              yield* cache.allowAccount(ada);
              // The first call on the file carries it over.
              yield* cache.workspaces(ada);
              return [queue, yield* cache.unsentMessages(ada)] as const;
            }),
          logs,
        );
        assert.deepStrictEqual(textsOf(whileBusy), ["Unsent 2"]);
        assert.deepStrictEqual(textsOf(afterRelease), ["Unsent 1", "Unsent 2"]);
        assert.deepStrictEqual(keptFilesOf(folder), []);
        assert.strictEqual(
          logs.filter((line) => line.includes("left a file it kept aside in place")).length,
          1,
        );
      }),
  );

  it.effect(
    "stops opening a kept file that stays busy at every call, and tries it after a pause",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        yield* writeAdaQueue(folder, [1]);
        copyAccountFile(folder, keptFileOf(ada, 1));
        const raw = new DatabaseSync(path.join(folder, cacheFileName(ada)));
        raw.exec("DELETE FROM unsent_messages");
        raw.close();
        const release = holdLocked(path.join(folder, keptFileOf(ada, 1)));
        const [afterRelease, afterPause] = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            for (let call = 0; call < maxKeptFileTries; call += 1) {
              yield* cache.workspaces(ada);
            }
            release();
            // Readable now, but the next calls do not open it again yet.
            yield* cache.workspaces(ada);
            const released = yield* cache.unsentMessages(ada);
            yield* TestClock.adjust(keptFileRetryPause);
            yield* cache.workspaces(ada);
            return [released, yield* cache.unsentMessages(ada)] as const;
          }),
        );
        assert.deepStrictEqual(afterRelease, []);
        assert.deepStrictEqual(textsOf(afterPause), ["Unsent 1"]);
        assert.deepStrictEqual(keptFilesOf(folder), []);
      }),
  );

  it.effect(
    "never brings back what signing out deleted when the token goes before the deletion is done",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        yield* writeAdaQueue(folder, [1]);
        // A kept file holds message 1 too.
        copyAccountFile(folder, keptFileOf(ada, 1));
        const queue = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            // Nothing in the folder can be renamed: signing out cannot
            // delete the files yet.
            chmodSync(folder, 0o500);
            yield* cache.forgetAccount(ada);
            // A new sign-in, a message written, and the new token is
            // dropped, all before the deletion is done.
            yield* cache.allowAccount(ada);
            yield* cache.queueUnsent(unsent(2));
            yield* cache.forgetAccount(ada, { keepUnsent: true });
            chmodSync(folder, 0o700);
            for (let step = 0; step < 4; step += 1) {
              yield* TestClock.adjust("2 seconds");
            }
            return yield* cache.unsentMessages(ada);
          }),
        );
        assert.deepStrictEqual(textsOf(queue), ["Unsent 2"]);
        assert.deepStrictEqual(queueOnDisk(folder), ["Unsent 2 waiting"]);
        assert.deepStrictEqual(keptFilesOf(folder), []);
      }),
  );

  it.effect("carries over a kept file found with no account's file beside it", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      yield* writeAdaQueue(folder, [1]);
      // Zeke stopped after keeping the file aside, before building its
      // replacement.
      renameCacheFile(folder, cacheFileName(ada), keptFileOf(ada, 1));
      const queue = yield* withCache(folder, (cache) => cache.unsentMessages(ada));
      assert.deepStrictEqual(textsOf(queue), ["Unsent 1"]);
      assert.deepStrictEqual(queueOnDisk(folder), ["Unsent 1 waiting"]);
      assert.deepStrictEqual(keptFilesOf(folder), []);
    }),
  );

  it.effect("writes the queue memory holds into a file built in place of a newer layout's", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const filePath = path.join(folder, cacheFileName(ada));
      const queue = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.queueUnsent(unsent(1));
          // Reduced to its queue: memory holds the whole queue.
          yield* cache.forgetAccount(ada, { keepUnsent: true });
          // The file left is then a newer app's.
          const raw = new DatabaseSync(filePath);
          raw.exec(`PRAGMA user_version = ${cacheLayoutVersion + 1}`);
          raw.close();
          yield* cache.allowAccount(ada);
          yield* cache.workspaces(ada);
          return yield* cache.unsentMessages(ada);
        }),
      );
      assert.deepStrictEqual(textsOf(queue), ["Unsent 1"]);
      assert.deepStrictEqual(queueOnDisk(folder), ["Unsent 1 waiting"]);
      // The newer app's file is kept as it was.
      assert.strictEqual(keptFilesOf(folder).length, 1);
    }),
  );
});

describe("the queue and recovery", () => {
  it.effect(
    `brings a file of layout 1 up to layout ${cacheLayoutVersion}, keeping what it holds`,
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        writeLayoutOneFile(folder);
        const [workspaces, queue] = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            const cached = yield* cache.workspaces(ada);
            yield* cache.queueUnsent(unsent(1));
            return [cached, yield* cache.unsentMessages(ada)] as const;
          }),
        );
        assert.deepStrictEqual(
          workspaces.map((listed) => listed.name),
          ["Analytical Engine"],
        );
        assert.deepStrictEqual(textsOf(queue), ["Unsent 1"]);
        const database = new DatabaseSync(path.join(folder, cacheFileName(ada)));
        const version = database.prepare("PRAGMA user_version").get()?.["user_version"];
        database.close();
        assert.strictEqual(version, cacheLayoutVersion);
      }),
  );

  it.effect("moves a damaged file aside and carries its queue over into the new one", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.queueUnsent(unsent(1));
          yield* cache.queueUnsent(unsent(2, designId));
        }),
      );
      // Another hand breaks a server copy: a table the cache reads is gone.
      const raw = new DatabaseSync(path.join(folder, cacheFileName(ada)));
      raw.exec("DROP TABLE channels");
      raw.close();
      const logs: Array<string> = [];
      const [queue, workspaces] = yield* withCache(
        folder,
        (cache) =>
          Effect.gen(function* () {
            // The first read of the server copies finds the file unusable.
            yield* cache.channels(ada, engine);
            return [yield* cache.unsentMessages(ada), yield* cache.workspaces(ada)] as const;
          }),
        logs,
      );
      assert.deepStrictEqual(textsOf(queue), ["Unsent 1", "Unsent 2"]);
      // The server copies start again; the queue is in the new file.
      assert.deepStrictEqual(workspaces, []);
      assert.deepStrictEqual(queueOnDisk(folder), ["Unsent 1 waiting", "Unsent 2 waiting"]);
      assert.isTrue(logs.some((line) => line.includes("it is built again")));
      // Carried over, so the kept file is gone.
      assert.deepStrictEqual(keptFilesOf(folder), []);
    }),
  );

  it.effect("writes the queue it holds into a file built again during the run", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const queue = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.queueUnsent(unsent(1));
          // The file is damaged under the running app.
          const raw = new DatabaseSync(path.join(folder, cacheFileName(ada)));
          raw.exec("DROP TABLE channels");
          raw.close();
          yield* cache.channels(ada, engine);
          yield* cache.queueUnsent(unsent(2));
          return yield* cache.unsentMessages(ada);
        }),
      );
      assert.deepStrictEqual(textsOf(queue), ["Unsent 1", "Unsent 2"]);
      assert.deepStrictEqual(queueOnDisk(folder), ["Unsent 1 waiting", "Unsent 2 waiting"]);
    }),
  );

  it.effect(
    "deletes a file that is not a database once its queue cannot be read, and builds a new one",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        mkdirSync(folder, { recursive: true });
        const filePath = path.join(folder, cacheFileName(ada));
        writeFileSync(filePath, `not a database ${"x".repeat(200)}`);
        const logs: Array<string> = [];
        yield* withCache(folder, (cache) => seed(cache), logs);
        // Nothing in it could be recovered: it is not kept, now or at the
        // next start.
        assert.deepStrictEqual(keptFilesOf(folder), []);
        assert.isTrue(logs.some((line) => line.includes("nothing in it can be recovered")));
        assert.deepStrictEqual(liveFilesOf(folder), [cacheFileName(ada)]);
        // The new file works.
        assert.strictEqual(countCachedRows(folder, ada, "workspaces"), 2);
      }),
  );

  it.effect(
    "never deletes, changes or replaces a newer app's file, and a newer app reads its queue back",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.queueUnsent(unsent(1));
          }),
        );
        // A newer app wrote the file (a later layout), then this one started.
        const filePath = path.join(folder, cacheFileName(ada));
        const raw = new DatabaseSync(filePath);
        raw.exec(`PRAGMA user_version = ${cacheLayoutVersion + 1}`);
        raw.close();
        const before = readFileSync(filePath);
        const queue = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.queueUnsent(unsent(2));
            // The file this app built in its place breaks too: kept apart,
            // never over the newer app's file.
            const rebuilt = new DatabaseSync(filePath);
            rebuilt.exec("DROP TABLE channels");
            rebuilt.close();
            yield* cache.channels(ada, engine);
            return yield* cache.unsentMessages(ada);
          }),
        );
        // This app does not read the newer file's queue, and keeps the file as it was.
        assert.deepStrictEqual(textsOf(queue), ["Unsent 2"]);
        const kept = keptFilesOf(folder);
        assert.strictEqual(kept.length, 1);
        assert.isTrue(readFileSync(kept[0] ?? "").equals(before));
        // Even a sweep at start-up leaves it alone.
        yield* withCache(folder, (cache) => cache.keepOnlyAccounts([]));
        assert.isTrue(readFileSync(keptFilesOf(folder)[0] ?? "").equals(before));

        // The newer app, started again, reads the queue back: here, the
        // kept file's layout made current again stands in for it.
        const keptRaw = new DatabaseSync(kept[0] ?? "");
        keptRaw.exec(`PRAGMA user_version = ${cacheLayoutVersion}`);
        keptRaw.close();
        const rescued = yield* withCache(folder, (cache) => cache.unsentMessages(ada));
        assert.deepStrictEqual(textsOf(rescued), ["Unsent 1", "Unsent 2"]);
        assert.deepStrictEqual(keptFilesOf(folder), []);
      }),
  );

  it.effect("deletes a kept file only once its queue is on the new file", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const big = { ...unsent(1), text: "x".repeat(100_000) };
      // Written while the disk had room.
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.queueUnsent(big);
          yield* cache.queueUnsent(unsent(2));
        }),
      );
      const filePath = path.join(folder, cacheFileName(ada));
      // Now the disk is nearly full: a new file can hold the tables, not
      // the long message.
      const [afterFailure, afterDelete, keptAfterFailure] = yield* withCache(
        folder,
        (cache) =>
          Effect.gen(function* () {
            assert.deepStrictEqual((yield* cache.unsentMessages(ada)).length, 2);
            // The file breaks under the running app: it is kept aside,
            // and writing the queue into the new file fails.
            const raw = new DatabaseSync(filePath);
            raw.exec("DROP TABLE channels");
            raw.close();
            yield* cache.channels(ada, engine);
            const failed = yield* cache.unsentMessages(ada);
            const keptNow = keptFilesOf(folder);
            // The person deletes the long message; the rest fits.
            yield* cache.deleteUnsent(ada, [big.clientMessageId]);
            return [failed, yield* cache.unsentMessages(ada), keptNow] as const;
          }),
        [],
        // The tables take a page each (the doc tables twelve of them, the
        // Space tables about ten more).
        52,
      );
      assert.strictEqual(afterFailure.length, 2);
      // Kept while its queue was nowhere else on the disk.
      assert.strictEqual(keptAfterFailure.length, 1);
      // The deleted message did not come back from the kept file, which
      // is gone now that the queue is written.
      assert.deepStrictEqual(textsOf(afterDelete), ["Unsent 2"]);
      assert.deepStrictEqual(queueOnDisk(folder), ["Unsent 2 waiting"]);
      assert.deepStrictEqual(keptFilesOf(folder), []);
    }),
  );

  it.effect(
    "never merges again a kept file whose queue memory holds, so a deleted message stays deleted",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const filePath = path.join(folder, cacheFileName(ada));
        // Where the first kept file's index goes (the test clock starts at
        // 0): keeping the file aside stops halfway, with the file renamed.
        const keptShm = path.join(folder, `${keptFileOf(ada)}-shm`);
        const [queue] = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.queueUnsent(unsent(1));
            yield* cache.queueUnsent(unsent(2));
            mkdirSync(keptShm);
            writeFileSync(path.join(keptShm, "in the way"), "");
            const raw = new DatabaseSync(filePath);
            raw.exec("DROP TABLE channels");
            raw.close();
            yield* cache.channels(ada, engine);
            // The file is aside, holding messages 1 and 2; the person
            // deletes message 1 meanwhile, in memory only for now.
            yield* cache.deleteUnsent(ada, [uuid(1)]);
            rmSync(keptShm, { recursive: true });
            yield* TestClock.adjust("61 seconds");
            yield* cache.queueUnsent(unsent(3));
            return [yield* cache.unsentMessages(ada)] as const;
          }),
        );
        assert.deepStrictEqual(textsOf(queue), ["Unsent 2", "Unsent 3"]);
        assert.deepStrictEqual(queueOnDisk(folder), ["Unsent 2 waiting", "Unsent 3 waiting"]);
        assert.deepStrictEqual(keptFilesOf(folder), []);
      }),
  );

  it("reads a kept file's queue without changing it, its write-ahead log included", () => {
    const folder = makeCacheFolder();
    mkdirSync(folder, { recursive: true });
    const writer = new DatabaseSync(path.join(folder, "writer.sqlite"));
    writer.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE unsent_messages (position INTEGER PRIMARY KEY,
        client_message_id TEXT NOT NULL UNIQUE, workspace_id TEXT NOT NULL,
        channel_id TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, problem TEXT,
        workspace_name TEXT NOT NULL DEFAULT '', channel_name TEXT NOT NULL DEFAULT '',
        parent_message_id TEXT, parent_excerpt TEXT NOT NULL DEFAULT '',
        parent_excerpt_cut INTEGER NOT NULL DEFAULT 0, also_in_channel INTEGER NOT NULL DEFAULT 0,
        files TEXT, draft_id TEXT);
      INSERT INTO unsent_messages (client_message_id, workspace_id, channel_id, text, status)
        VALUES ('${uuid(1)}', '${engine}', '${generalId}', 'Only in the log', 'waiting');
      PRAGMA user_version = ${cacheLayoutVersion};
    `);
    // A copy taken with its queue still in the write-ahead log, as a file
    // kept aside while open would be.
    const kept = path.join(folder, "kept.sqlite");
    copyFileSync(path.join(folder, "writer.sqlite"), kept);
    copyFileSync(path.join(folder, "writer.sqlite-wal"), `${kept}-wal`);
    writer.close();
    const fileBefore = readFileSync(kept);
    const logBefore = readFileSync(`${kept}-wal`);
    assert.deepStrictEqual(
      readCarriedFrom(kept, ada).queue.map((entry) => entry.text),
      ["Only in the log"],
    );
    // A read-write connection would have folded the log into the file as it closed.
    assert.isTrue(readFileSync(kept).equals(fileBefore));
    assert.isTrue(readFileSync(`${kept}-wal`).equals(logBefore));

    // A newer app's file is not read at all, and not changed either.
    const newer = new DatabaseSync(kept);
    newer.exec(`PRAGMA user_version = ${cacheLayoutVersion + 1}`);
    const newerFile = path.join(folder, "newer.sqlite");
    copyFileSync(kept, newerFile);
    copyFileSync(`${kept}-wal`, `${newerFile}-wal`);
    newer.close();
    const newerLog = readFileSync(`${newerFile}-wal`);
    assert.throws(() => readCarriedFrom(newerFile, ada).queue, /newer-layout/);
    assert.isTrue(readFileSync(`${newerFile}-wal`).equals(newerLog));
  });

  it.effect("never logs a queued message's text, also when the file fails", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const secret = "zq-distinctive-unsent-text-55120";
      const logs: Array<string> = [];
      yield* withCache(
        folder,
        (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.queueUnsent({ ...unsent(1), text: secret });
            const raw = new DatabaseSync(path.join(folder, cacheFileName(ada)));
            raw.exec("DROP TABLE unsent_messages");
            raw.close();
            yield* cache.setUnsentStatus(ada, uuid(1), "not-sent", "invalid");
            yield* cache.queueUnsent({ ...unsent(2), text: secret });
          }),
        logs,
      );
      assert.isAbove(logs.length, 0);
      for (const line of logs) {
        assert.notInclude(line, secret);
      }
    }),
  );
});

describe("the queue's pure rules", () => {
  const gone = { status: "not-sent", problem: "gone" } as const;

  it.each([
    [
      "the older's first, then the newer's new ones",
      [1, 2],
      [2, 3],
      ["1 waiting", "2 not-sent", "3 not-sent"],
    ],
    ["each id once, the newer's copy winning", [1], [1], ["1 not-sent"]],
    ["an empty older", [], [4], ["4 not-sent"]],
    ["an empty newer", [5], [], ["5 waiting"]],
  ])("merges %s", (_case, older, newer, expected) => {
    const merged = mergeQueues(
      older.map((n) => unsent(n)),
      newer.map((n) => ({ ...unsent(n), status: "not-sent", problem: "invalid" }) as const),
    );
    expect(merged.map((entry) => `${entry.clientMessageId.slice(-1)} ${entry.status}`)).toEqual(
      expected,
    );
  });

  it("marks every message of a channel or a workspace gone, whatever its status", () => {
    const queue = [
      unsent(1),
      { ...unsent(2), status: "not-sent", problem: "invalid" } as const,
      unsent(3, designId),
      unsent(4, generalId, compilers),
    ];
    expect(withGone(queue, engine, generalId).map((entry) => entry.problem)).toEqual([
      "gone",
      "gone",
      null,
      null,
    ]);
    expect(withGone(queue, engine).map((entry) => entry.problem)).toEqual([
      "gone",
      "gone",
      "gone",
      null,
    ]);
    // Nothing to mark: the very same list.
    expect(withGone(queue, "elsewhere")).toBe(queue);
  });

  it("marks gone what a workspace list leaves out", () => {
    const queue = [unsent(1), unsent(2, generalId, compilers)];
    expect(withWorkspaceList(queue, new Set([engine])).map((entry) => entry.problem)).toEqual([
      null,
      "gone",
    ]);
    expect(withWorkspaceList(queue, new Set([engine, compilers]))).toBe(queue);
  });

  it("marks gone what a channel list leaves out, and brings back what it names", () => {
    const queue = [
      unsent(1),
      { ...unsent(2, designId), ...gone },
      { ...unsent(3, designId), status: "not-sent", problem: "invalid" } as const,
      // A 403 said the person can still see its channel: left as it is.
      { ...unsent(4, generalId), status: "not-sent", problem: "not-in-channel" } as const,
      unsent(5, generalId, compilers),
    ];
    expect(
      withChannelList(queue, engine, new Set([designId]), new Set()).map(
        (entry) => `${entry.status} ${entry.problem}`,
      ),
    ).toEqual([
      "not-sent gone",
      "not-sent was-gone",
      "not-sent invalid",
      "not-sent not-in-channel",
      "waiting null",
    ]);
    expect(withChannelList([unsent(1)], engine, new Set([generalId]), new Set())).toEqual([
      unsent(1),
    ]);
  });

  it("leaves the messages of a conversation out of the list but reachable as they are", () => {
    // `designId` stands for a conversation the person hid: unlisted, not lost.
    const queue = [unsent(1, designId), { ...unsent(2, designId), ...gone }, unsent(3)];
    const next = withChannelList(queue, engine, new Set([generalId]), new Set([designId]));
    expect(next.map((entry) => `${entry.status} ${entry.problem}`)).toEqual([
      "waiting null",
      "not-sent gone",
      "waiting null",
    ]);
    expect(next).toBe(queue);
  });
});
