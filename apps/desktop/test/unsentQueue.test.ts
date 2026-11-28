import { assert, describe, it } from "@effect/vitest";
import type { Channel, Message, WorkspaceView } from "@zeke/shared";
import { DateTime, Effect, Layer, Logger } from "effect";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import { Cache } from "../src/main/cache/Cache.ts";
import { cacheLayoutVersion } from "../src/main/cache/cacheDatabase.ts";
import { cacheFileName, keptCacheFileName } from "../src/main/cache/cacheFiles.ts";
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

const withCache = <A>(
  folder: string,
  use: (cache: Cache["Service"]) => Effect.Effect<A>,
  logs: Array<string> = [],
) =>
  Effect.gen(function* () {
    return yield* use(yield* Cache);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Cache.layer({ folder }),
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
    "goes with the account's file at sign-out, and at start-up for an account not saved",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const [afterSignOut, afterSweep] = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveWorkspaces(grace, [workspace(engine, "Analytical Engine")]);
            yield* cache.queueUnsent(unsent(1));
            yield* cache.queueUnsent(unsent(2, generalId, engine, grace));
            yield* cache.forgetAccount(ada);
            const signedOut = yield* cache.unsentMessages(ada);
            yield* cache.keepOnlyAccounts([]);
            return [signedOut, yield* cache.allUnsent] as const;
          }),
        );
        assert.deepStrictEqual(afterSignOut, []);
        assert.deepStrictEqual(afterSweep, []);
        const left = existsSync(folder)
          ? readdirSync(folder).filter((name) => !name.endsWith(".deleted"))
          : [];
        assert.deepStrictEqual(left, []);
      }),
  );

  it.effect(
    "stays in memory when the file goes without the person asking, and returns at a new sign-in",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const [kept, afterAllow] = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.queueUnsent(unsent(1));
            yield* cache.forgetAccount(ada, { keepUnsent: true });
            const inMemory = yield* cache.unsentMessages(ada);
            assert.isFalse(existsSync(path.join(folder, cacheFileName(ada))));
            yield* cache.allowAccount(ada);
            return [inMemory, yield* cache.unsentMessages(ada)] as const;
          }),
        );
        assert.deepStrictEqual(textsOf(kept), ["Unsent 1"]);
        assert.deepStrictEqual(textsOf(afterAllow), ["Unsent 1"]);
        // Written into the new file.
        assert.deepStrictEqual(queueOnDisk(folder), ["Unsent 1 waiting"]);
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
      assert.isFalse(existsSync(path.join(folder, keptCacheFileName(cacheFileName(ada)))));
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
      const kept = path.join(folder, keptCacheFileName(cacheFileName(ada)));
      assert.isTrue(existsSync(kept));
      assert.isTrue(readFileSync(kept, "utf8").startsWith("not a database"));
      assert.isTrue(logs.some((line) => line.includes("could not read a file it kept aside")));
      // The new file works.
      assert.strictEqual(countCachedRows(folder, ada, "workspaces"), 2);
    }),
  );

  it.effect(
    "never deletes or changes a newer app's file, and a newer app reads its queue back",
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
            return yield* cache.unsentMessages(ada);
          }),
        );
        // This app does not read the newer file's queue, and keeps the file as it was.
        assert.deepStrictEqual(queue, []);
        const kept = path.join(folder, keptCacheFileName(cacheFileName(ada)));
        assert.isTrue(readFileSync(kept).equals(before));

        // The newer app, started again, reads the queue back: here, the
        // kept file's layout made current again stands in for it.
        const keptRaw = new DatabaseSync(kept);
        keptRaw.exec(`PRAGMA user_version = ${cacheLayoutVersion}`);
        keptRaw.close();
        const rescued = yield* withCache(folder, (cache) => cache.unsentMessages(ada));
        assert.deepStrictEqual(textsOf(rescued), ["Unsent 1"]);
        assert.isFalse(existsSync(kept));
      }),
  );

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
