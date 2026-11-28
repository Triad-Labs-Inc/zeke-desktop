import { assert, describe, it } from "@effect/vitest";
import type { Channel, Message, WorkspaceView } from "@zeke/shared";
import { DateTime, Effect, Layer, Logger } from "effect";
import { existsSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import { Cache } from "../src/main/cache/Cache.ts";
import { cacheLayoutVersion, openCacheDatabase } from "../src/main/cache/cacheDatabase.ts";
import { cacheFileName, prepareCacheFile } from "../src/main/cache/cacheFiles.ts";
import { countCachedRows, makeCacheFolder, removeCacheFolders } from "./cacheFakes.ts";

/**
 * The local cache on real SQLite files in a temporary folder, as the app
 * runs it: the file's layout and modes, rebuilding a file it cannot use,
 * keeping accounts apart, every clean-up, the rule that a channel's cached
 * messages never hold a gap, and authors.
 */

afterEach(removeCacheFolders);

const ada = "adaUserId0000000000000000000000a";
const grace = "graceUserId00000000000000000000g";
const engine = "00000000-0000-4000-8000-000000000001";
const compilers = "00000000-0000-4000-8000-000000000002";
const generalId = "20000000-0000-4000-8000-000000000001";
const designId = "20000000-0000-4000-8000-000000000002";
const loungeId = "20000000-0000-4000-8000-000000000003";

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

const uuid = (prefix: number, sequence: number) =>
  `${String(prefix).padStart(8, "0")}-0000-4000-8000-${String(sequence).padStart(12, "0")}`;

/** Message `sequence` of `channelId`, by Grace unless `author` says otherwise. */
const message = (
  channelId: string,
  sequence: number,
  author: { readonly userId: string; readonly name: string } | null = {
    userId: grace,
    name: "Grace",
  },
): Message => ({
  _tag: "Message",
  id: uuid(3, sequence + Number(channelId.slice(-1)) * 1_000_000),
  channelId,
  sequence,
  clientMessageId: uuid(4, sequence),
  author: author === null ? null : { _tag: "Person", ...author, image: null },
  text: `Message ${sequence} in ${channelId.slice(-1)}`,
  createdAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 27, 12, 0, 0) + sequence * 1000),
});

const range = (channelId: string, from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => message(channelId, from + index));

const keyOf = (channelId: string, accountId = ada, workspaceId = engine) => ({
  accountId,
  workspaceId,
  channelId,
});

const sequencesOf = (messages: ReadonlyArray<Message>) =>
  messages.map((candidate) => candidate.sequence);

/** Runs `use` with the cache in `folder`, collecting what it logs. */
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

/** Ada's engine workspace with general and design, as the server listed them. */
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
    yield* cache.saveChannels(ada, compilers, [channel(loungeId, "lounge")]);
  });

/** Opens an account's file directly, to look at what is on the disk. */
const rawFile = (folder: string, accountId = ada) =>
  new DatabaseSync(path.join(folder, cacheFileName(accountId)));

const countRows = (folder: string, table: string) => countCachedRows(folder, ada, table);

/**
 * Waits until the background deletion of dropped messages has finished.
 * It pauses between chunks on the real clock, so tests that wait for it
 * run with `it.live`.
 */
const waitForDroppedRuns = (folder: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (countRows(folder, "dropped_runs") === 0) {
        return;
      }
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));
    }
    assert.fail("The dropped messages were never deleted.");
  });

describe("the cache file", () => {
  it.effect("is created with the current layout, readable by this user only", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          // A read creates nothing.
          assert.deepStrictEqual(yield* cache.workspaces(ada), []);
          assert.isFalse(existsSync(path.join(folder, cacheFileName(ada))));
          yield* seed(cache);
          yield* cache.saveMessages(keyOf(generalId), range(generalId, 1, 3));
          const filePath = path.join(folder, cacheFileName(ada));
          if (process.platform !== "win32") {
            assert.strictEqual(statSync(folder).mode & 0o777, 0o700);
            // The write-ahead log's files exist while the file is open.
            for (const name of [filePath, `${filePath}-wal`, `${filePath}-shm`]) {
              assert.strictEqual(statSync(name).mode & 0o777, 0o600, path.basename(name));
            }
          }
        }),
      );
      const database = rawFile(folder);
      assert.strictEqual(
        database.prepare("PRAGMA user_version").get()?.["user_version"],
        cacheLayoutVersion,
      );
      assert.strictEqual(database.prepare("PRAGMA journal_mode").get()?.["journal_mode"], "wal");
      database.close();
      // Named by a hash of the account id: safe on every file system.
      assert.match(cacheFileName(ada), /^[0-9a-f]{32}\.sqlite$/);
      assert.notStrictEqual(cacheFileName(ada), cacheFileName(grace));
    }),
  );

  it.effect("is built again when it is not a database, newer, or not ours", () =>
    Effect.gen(function* () {
      const secret = "zq-distinctive-cached-text-55120";
      for (const spoil of ["garbage", "newer", "not ours"] as const) {
        const folder = makeCacheFolder();
        yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveMessages(keyOf(generalId), [
              { ...message(generalId, 1), text: secret },
            ]);
          }),
        );
        const filePath = path.join(folder, cacheFileName(ada));
        if (spoil === "garbage") {
          for (const suffix of ["-wal", "-shm"]) {
            rmSync(filePath + suffix, { force: true });
          }
          writeFileSync(filePath, `not a database ${"x".repeat(200)}`);
        } else {
          const database = rawFile(folder);
          if (spoil === "newer") {
            database.exec(`PRAGMA user_version = ${cacheLayoutVersion + 1}`);
          } else {
            database.exec("DROP TABLE messages; PRAGMA user_version = 0");
          }
          database.close();
        }
        const logs: Array<string> = [];
        const after = yield* withCache(
          folder,
          (cache) =>
            Effect.gen(function* () {
              const before = yield* cache.workspaces(ada);
              // Rebuilt and working: it saves and reads again.
              yield* seed(cache);
              yield* cache.saveMessages(keyOf(generalId), range(generalId, 1, 2));
              return {
                before,
                messages: sequencesOf(yield* cache.newestMessages(keyOf(generalId), 50)),
              };
            }),
          logs,
        );
        assert.deepStrictEqual(after.before, [], spoil);
        assert.deepStrictEqual(after.messages, [1, 2], spoil);
        assert.isTrue(
          logs.some((line) => line.includes("The local cache could not be opened")),
          spoil,
        );
        for (const line of logs) {
          assert.notInclude(line, secret);
          assert.notInclude(line, generalId);
        }
      }
    }),
  );

  it.effect("is built again when a statement fails mid-run, without logging any value", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const secret = "zq-distinctive-cached-text-77031";
      const logs: Array<string> = [];
      const after = yield* withCache(
        folder,
        (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveMessages(keyOf(generalId), range(generalId, 1, 2));
            // Another hand breaks the open file under the cache.
            const database = rawFile(folder);
            database.exec("DROP TABLE messages");
            database.close();
            yield* cache.saveMessages(keyOf(generalId), [
              { ...message(generalId, 3), text: secret },
            ]);
            // Empty, and working again.
            const rebuilt = yield* cache.workspaces(ada);
            yield* seed(cache);
            yield* cache.saveMessages(keyOf(generalId), range(generalId, 7, 8));
            return { rebuilt, messages: yield* cache.newestMessages(keyOf(generalId), 50) };
          }),
        logs,
      );
      assert.deepStrictEqual(after.rebuilt, []);
      assert.deepStrictEqual(sequencesOf(after.messages), [7, 8]);
      assert.isTrue(logs.some((line) => line.includes("The local cache failed")));
      for (const line of logs) {
        assert.notInclude(line, secret);
        assert.notInclude(line, "INSERT");
      }
    }),
  );
});

describe("keeping accounts apart", () => {
  it.effect("keeps each account in its own file, and each server's folder its own", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const otherServer = makeCacheFolder();
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveWorkspaces(grace, [workspace(compilers, "Compilers")]);
          assert.deepStrictEqual(
            (yield* cache.workspaces(grace)).map((entry) => entry.id),
            [compilers],
          );
          // Grace has no channels of Ada's workspace, and no messages.
          yield* cache.saveMessages(keyOf(generalId), range(generalId, 1, 2));
          assert.deepStrictEqual(yield* cache.channels(grace, engine), []);
          assert.deepStrictEqual(yield* cache.newestMessages(keyOf(generalId, grace), 50), []);
        }),
      );
      assert.deepStrictEqual(
        readdirSync(folder).filter((name) => name.endsWith(".sqlite")).length,
        2,
      );
      const elsewhere = yield* withCache(otherServer, (cache) => cache.workspaces(ada));
      assert.deepStrictEqual(elsewhere, []);
    }),
  );
});

describe("cleaning up", () => {
  it.live("forgets a channel, a workspace, and what a newer list leaves out", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveMessages(keyOf(generalId), range(generalId, 1, 3));
          yield* cache.saveMessages(keyOf(designId), range(designId, 1, 3));
          yield* cache.saveMessages(keyOf(loungeId, ada, compilers), range(loungeId, 1, 3));

          yield* cache.forgetChannel(keyOf(designId));
          assert.deepStrictEqual(yield* cache.newestMessages(keyOf(designId), 50), []);
          assert.deepStrictEqual(
            (yield* cache.channels(ada, engine)).map((entry) => entry.name),
            ["general"],
          );
          // A late page for the forgotten channel writes nothing.
          yield* cache.saveMessages(keyOf(designId), range(designId, 4, 5));
          assert.deepStrictEqual(yield* cache.newestMessages(keyOf(designId), 50), []);

          // A channel list without general drops its messages.
          yield* cache.saveChannels(ada, engine, [channel(designId, "design")]);
          assert.deepStrictEqual(yield* cache.newestMessages(keyOf(generalId), 50), []);
          // Back in the list, it starts afresh.
          yield* cache.saveChannels(ada, engine, [channel(generalId, "general")]);
          assert.deepStrictEqual(yield* cache.newestMessages(keyOf(generalId), 50), []);

          yield* cache.forgetWorkspace(ada, compilers);
          assert.deepStrictEqual(yield* cache.channels(ada, compilers), []);
          assert.deepStrictEqual(
            yield* cache.newestMessages(keyOf(loungeId, ada, compilers), 50),
            [],
          );
          // A channel list for a workspace that is gone writes nothing.
          yield* cache.saveChannels(ada, compilers, [channel(loungeId, "lounge")]);
          assert.deepStrictEqual(yield* cache.channels(ada, compilers), []);

          // A workspace list without engine takes everything of it.
          yield* cache.saveMessages(keyOf(generalId), range(generalId, 1, 3));
          yield* cache.saveWorkspaces(ada, []);
          assert.deepStrictEqual(yield* cache.channels(ada, engine), []);
          assert.deepStrictEqual(yield* cache.newestMessages(keyOf(generalId), 50), []);
          yield* waitForDroppedRuns(folder);
        }),
      );
      // Deleted from the file, not only hidden, and nobody's name is left.
      assert.strictEqual(countRows(folder, "messages"), 0);
      assert.strictEqual(countRows(folder, "authors"), 0);
    }),
  );

  it.effect("deletes an account's file, and the files of accounts that are not kept", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveMessages(keyOf(generalId), range(generalId, 1, 3));
          yield* cache.saveWorkspaces(grace, [workspace(compilers, "Compilers")]);
          yield* cache.saveWorkspaces("someone", [workspace(compilers, "Compilers")]);

          yield* cache.forgetAccount(ada);
          assert.deepStrictEqual(yield* cache.workspaces(ada), []);
          assert.deepStrictEqual(yield* cache.newestMessages(keyOf(generalId), 50), []);
          assert.isFalse(existsSync(path.join(folder, cacheFileName(ada))));

          yield* cache.keepOnlyAccounts([grace]);
          assert.deepStrictEqual(yield* cache.workspaces("someone"), []);
          assert.strictEqual((yield* cache.workspaces(grace)).length, 1);
        }),
      );
      // Only Grace's file, with no side file or copy of anyone else's.
      assert.deepStrictEqual(
        readdirSync(folder).filter((name) => !name.startsWith(cacheFileName(grace))),
        [],
      );
    }),
  );

  it.live("finishes, at the next start, deleting what a run dropped before it quit", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      // Dropped with the file closed straight after, so nothing was deleted yet.
      const filePath = prepareCacheFile(folder, cacheFileName(ada));
      const database = openCacheDatabase(filePath);
      database.replaceWorkspaces([workspace(engine, "Analytical Engine")]);
      database.replaceChannels(engine, [channel(generalId, "general")]);
      database.saveMessages(engine, generalId, range(generalId, 1, 2500));
      database.forgetChannel(engine, generalId);
      database.close();
      assert.strictEqual(countRows(folder, "messages"), 2500);
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* cache.startDeletingDropped([ada]);
          yield* waitForDroppedRuns(folder);
        }),
      );
      assert.strictEqual(countRows(folder, "messages"), 0);
    }),
  );
});

describe("messages in the cache", () => {
  it.effect("are read newest first a page at a time, and older pages before a sequence", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const [newest, older, none] = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveMessages(keyOf(generalId), range(generalId, 1, 120));
          return [
            yield* cache.newestMessages(keyOf(generalId), 50),
            yield* cache.messagesBefore(keyOf(generalId), 71, 50),
            // Another workspace's key for the same channel finds nothing.
            yield* cache.newestMessages(keyOf(generalId, ada, compilers), 50),
          ] as const;
        }),
      );
      assert.deepStrictEqual(
        sequencesOf(newest),
        range(generalId, 71, 120).map((m) => m.sequence),
      );
      assert.deepStrictEqual(
        sequencesOf(older),
        range(generalId, 21, 70).map((m) => m.sequence),
      );
      assert.deepStrictEqual(none, []);
      // Read back exactly as saved, but for the author's picture.
      assert.deepStrictEqual(newest[0], message(generalId, 71));
    }),
  );

  it.effect("keep a channel only the person views out, and a stretch with a hole", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const [viewed, holed] = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          const viewedKey = keyOf("20000000-0000-4000-8000-000000000009");
          yield* cache.saveMessages(viewedKey, range(viewedKey.channelId, 1, 3));
          yield* cache.saveMessages(keyOf(generalId), [
            message(generalId, 1),
            message(generalId, 3),
          ]);
          return [
            yield* cache.newestMessages(viewedKey, 50),
            yield* cache.newestMessages(keyOf(generalId), 50),
          ] as const;
        }),
      );
      assert.deepStrictEqual(viewed, []);
      assert.deepStrictEqual(holed, []);
    }),
  );

  it.live("take each author's latest name, and forget authors no message names", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const names = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveMessages(keyOf(generalId), range(generalId, 1, 2));
          yield* cache.saveMessages(keyOf(designId), [
            message(designId, 1, { userId: ada, name: "Ada" }),
          ]);
          // Grace renamed herself; the next page says so.
          yield* cache.saveMessages(keyOf(generalId), [
            message(generalId, 3, { userId: grace, name: "Grace Hopper" }),
            message(generalId, 4, null),
          ]);
          return (yield* cache.newestMessages(keyOf(generalId), 50)).map(
            (entry) => entry.author?.name ?? null,
          );
        }),
      );
      assert.deepStrictEqual(names, ["Grace Hopper", "Grace Hopper", "Grace Hopper", null]);
      assert.strictEqual(countRows(folder, "authors"), 2);
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* cache.forgetChannel(keyOf(designId));
          yield* waitForDroppedRuns(folder);
        }),
      );
      assert.strictEqual(countRows(folder, "authors"), 1);
    }),
  );
});

/** A small deterministic random source, so a failure can be replayed. */
const randomSource = (seedValue: number) => {
  let state = seedValue;
  return (below: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state % below;
  };
};

describe("the no-gap rule", () => {
  it("never leaves a run with a hole, whatever order pages arrive in", { timeout: 30_000 }, () => {
    const folder = makeCacheFolder();
    const filePath = prepareCacheFile(folder, cacheFileName(ada));
    const database = openCacheDatabase(filePath);
    database.replaceWorkspaces([workspace(engine, "Analytical Engine")]);
    for (let scenario = 0; scenario < 150; scenario += 1) {
      const random = randomSource(scenario + 1);
      // Each scenario has its own channel, so they cannot interfere.
      const channelId = uuid(20, scenario);
      database.replaceChannels(engine, [channel(channelId, `c${scenario}`)]);
      let latest = 1 + random(40);
      for (let step = 0; step < 25; step += 1) {
        // The channel moves on now and then.
        latest += random(4) === 0 ? random(60) : 0;
        const limit = 1 + random(12);
        const kind = random(3);
        const page: ReadonlyArray<Message> =
          kind === 0
            ? // The newest page.
              range(channelId, Math.max(1, latest - limit + 1), latest)
            : kind === 1
              ? // A page after some sequence.
                (() => {
                  const after = random(latest + 1);
                  return range(channelId, after + 1, Math.min(latest, after + limit));
                })()
              : // A page before some sequence.
                (() => {
                  const before = 1 + random(latest + 1);
                  return range(channelId, Math.max(1, before - limit), before - 1);
                })();
        database.saveMessages(engine, channelId, page);
        const cached = database.newestMessages(engine, channelId, 10_000);
        const first = cached[0]?.sequence ?? 0;
        assert.deepStrictEqual(
          sequencesOf(cached),
          Array.from({ length: cached.length }, (_, index) => first + index),
          `scenario ${scenario}, step ${step}`,
        );
        for (const entry of cached) {
          assert.strictEqual(entry.text, message(channelId, entry.sequence).text);
        }
      }
    }
    database.close();
  });

  it("lets a stretch that leaves a gap after the run replace it, and drops one before it", () => {
    const folder = makeCacheFolder();
    const database = openCacheDatabase(prepareCacheFile(folder, cacheFileName(ada)));
    database.replaceWorkspaces([workspace(engine, "Analytical Engine")]);
    database.replaceChannels(engine, [channel(generalId, "general")]);
    const run = () => sequencesOf(database.newestMessages(engine, generalId, 1000));
    assert.strictEqual(
      database.saveMessages(engine, generalId, range(generalId, 10, 12)),
      "replaced",
    );
    assert.strictEqual(
      database.saveMessages(engine, generalId, range(generalId, 13, 14)),
      "merged",
    );
    assert.strictEqual(database.saveMessages(engine, generalId, range(generalId, 8, 9)), "merged");
    assert.deepStrictEqual(run(), [8, 9, 10, 11, 12, 13, 14]);
    assert.strictEqual(database.saveMessages(engine, generalId, range(generalId, 1, 6)), "ignored");
    assert.strictEqual(
      database.saveMessages(engine, generalId, range(generalId, 16, 17)),
      "replaced",
    );
    assert.deepStrictEqual(run(), [16, 17]);
    // The dropped run's messages wait to be deleted, and are never read.
    assert.isTrue(database.hasDroppedRuns());
    assert.isFalse(database.deleteDroppedChunk());
    assert.isFalse(database.hasDroppedRuns());
    assert.deepStrictEqual(run(), [16, 17]);
    database.close();
  });
});
