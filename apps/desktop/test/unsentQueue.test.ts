import { assert, describe, it } from "@effect/vitest";
import type { Channel, Message, WorkspaceView } from "@zeke/shared";
import { DateTime, Effect, Layer, Logger } from "effect";
import { TestClock } from "effect/testing";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import { Cache } from "../src/main/cache/Cache.ts";
import { cacheLayoutVersion, readUnsentFrom } from "../src/main/cache/cacheDatabase.ts";
import { cacheFileName, keptCacheFiles } from "../src/main/cache/cacheFiles.ts";
import type { UnsentMessage } from "../src/main/cache/unsentMessages.ts";
import { countCachedRows, makeCacheFolder, removeCacheFolders } from "./cacheFakes.ts";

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

const channel = (id: string, name: string): Channel => ({
  _tag: "Channel",
  id,
  name,
  visibility: "public",
  isGeneral: name === "general",
  isInChannel: true,
  isCreator: false,
  memberCount: 3,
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
});

/** The server's copy of an unsent message: saved at `sequence`, by `author`. */
const savedCopy = (entry: UnsentMessage, sequence: number, author = entry.accountId): Message => ({
  _tag: "Message",
  id: uuid(sequence + 1000),
  channelId: entry.channelId,
  sequence,
  clientMessageId: entry.clientMessageId,
  author: { _tag: "Person", userId: author, name: "Someone", image: null },
  text: entry.text,
  createdAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 27, 12, 0, sequence)),
});

const textsOf = (queue: ReadonlyArray<UnsentMessage>) => queue.map((entry) => entry.text);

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
    yield* cache.saveChannels(ada, engine, [
      channel(generalId, "general"),
      channel(designId, "design"),
    ]);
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
          yield* cache.saveMessages(key, [savedCopy(unsent(2), 1, grace)]);
          yield* cache.saveMessages(key, [{ ...savedCopy(unsent(3), 1), channelId: generalId }]);
          yield* cache.saveMessages(key, [savedCopy(unsent(1), 1)]);
          yield* cache.saveSentMessage(key, savedCopy(unsent(2), 2));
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
          yield* cache.keepOnlyChannels(ada, engine, [], 0);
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
              [savedCopy(unsent(9), 1, grace)],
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
        const keptPath = path.join(
          folder,
          `${cacheFileName(ada).replace(".sqlite", "")}.kept-0000000000001-0.sqlite`,
        );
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

  it.effect("keeps a file that is not a database aside instead of deleting it", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      mkdirSync(folder, { recursive: true });
      const filePath = path.join(folder, cacheFileName(ada));
      writeFileSync(filePath, `not a database ${"x".repeat(200)}`);
      const logs: Array<string> = [];
      yield* withCache(folder, (cache) => seed(cache), logs);
      const [kept] = keptFilesOf(folder);
      assert.isTrue(kept !== undefined && readFileSync(kept, "utf8").startsWith("not a database"));
      assert.isTrue(logs.some((line) => line.includes("could not read a file it kept aside")));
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
        24,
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
        const keptShm = path.join(
          folder,
          `${cacheFileName(ada).replace(".sqlite", "")}.kept-0000000000000-0.sqlite-shm`,
        );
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
        workspace_name TEXT NOT NULL DEFAULT '', channel_name TEXT NOT NULL DEFAULT '');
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
      readUnsentFrom(kept, ada).map((entry) => entry.text),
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
    assert.throws(() => readUnsentFrom(newerFile, ada), /newer-layout/);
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
