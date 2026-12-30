import { assert, describe, it } from "@effect/vitest";
import type { ChannelView, Message, WorkspaceView } from "@zeke/shared";
import { DateTime, Effect, Layer, Logger } from "effect";
import { TestClock } from "effect/testing";
import type { RetentionChoice } from "@zeke/shared/messageRetention";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import { Cache } from "../src/main/cache/Cache.ts";
import { retentionPositionBelow } from "../src/main/cache/retentionRuns.ts";
import {
  classifyCacheFailure,
  describeCacheError,
  openCacheDatabase,
} from "../src/main/cache/cacheDatabase.ts";
import { cacheLayoutVersion } from "../src/main/cache/cacheMigrations.ts";
import { CacheFileUnusable, inTransaction } from "../src/main/cache/cacheSql.ts";
import { cacheFileName, keptCacheFiles, prepareCacheFile } from "../src/main/cache/cacheFiles.ts";
import {
  beforePageStretch,
  feedPageStretch,
  joinRun,
  newestPageStretch,
  asPosition,
  type PlacedMessage,
  type PositionSpan,
  runAfter,
  sentStretch,
} from "../src/main/cache/messageRuns.ts";
import type { UnsentMessage } from "../src/main/cache/unsentMessages.ts";
import {
  cachedMessages,
  countCachedRows,
  keptFileOf,
  makeCacheFolder,
  removeCacheFolders,
  stretchOf,
  spanOf,
  toLayout24,
} from "./cacheFakes.ts";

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
): PlacedMessage => ({
  _tag: "Message",
  id: uuid(3, sequence + Number(channelId.slice(-1)) * 1_000_000),
  channelId,
  sequence,
  position: sequence,
  clientMessageId: uuid(4, sequence),
  author: author === null ? null : { _tag: "Person", ...author, image: null },
  text: `Message ${sequence} in ${channelId.slice(-1)}`,
  createdAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 27, 12, 0, 0) + sequence * 1000),
  event: null,
  thread: null,
  reply: null,
  mentions: null,
  mentionsReader: false,
  editedAt: null,
  change: null,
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

/**
 * Runs `use` with the cache in `folder`, collecting what it logs.
 * `maxPageCount` makes each file "full" at that many pages.
 */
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

/** Ada's engine workspace with general and design, as the server listed them. */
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
    yield* cache.saveChannels(ada, compilers, [channel(loungeId, "lounge")], [], []);
  });

/** Opens an account's file directly, to look at what is on the disk. */
const rawFile = (folder: string, accountId = ada) =>
  new DatabaseSync(path.join(folder, cacheFileName(accountId)));

const countRows = (folder: string, table: string) => countCachedRows(folder, ada, table);

/**
 * Waits, on the real clock, until `done` holds; fails after ten seconds.
 * Tests that wait for background work run with `it.live`.
 */
const waitUntil = (done: () => boolean, what: string) =>
  Effect.gen(function* () {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (done()) {
        return;
      }
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));
    }
    assert.fail(what);
  });

/**
 * Waits until the background deletion of dropped messages has finished,
 * including the checkpoint that follows it (the `-wal` file is empty).
 */
const waitForDroppedRuns = (folder: string) =>
  waitUntil(() => {
    if (countRows(folder, "dropped_runs") !== 0) {
      return false;
    }
    const wal = path.join(folder, `${cacheFileName(ada)}-wal`);
    return !existsSync(wal) || statSync(wal).size === 0;
  }, "The dropped messages were never deleted.");

/** Waits until the files moved to deletion are gone. */
const waitForFilesMovedAside = (folder: string) =>
  waitUntil(
    () => readdirSync(folder).every((name) => !name.endsWith(".deleted")),
    "The files moved aside were never deleted.",
  );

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
          yield* cache.saveMessages(keyOf(generalId), stretchOf(range(generalId, 1, 3)));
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
            yield* cache.saveMessages(
              keyOf(generalId),
              stretchOf([{ ...message(generalId, 1), text: secret }]),
            );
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
              yield* cache.saveMessages(keyOf(generalId), stretchOf(range(generalId, 1, 2)));
              return {
                before,
                messages: sequencesOf(
                  cachedMessages(yield* cache.newestMessages(keyOf(generalId), 50)),
                ),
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
            yield* cache.saveMessages(keyOf(generalId), stretchOf(range(generalId, 1, 2)));
            // Another hand breaks the open file under the cache.
            const database = rawFile(folder);
            database.exec("DROP TABLE messages");
            database.close();
            yield* cache.saveMessages(
              keyOf(generalId),
              stretchOf([{ ...message(generalId, 3), text: secret }]),
            );
            // Empty, and working again.
            const rebuilt = yield* cache.workspaces(ada);
            yield* seed(cache);
            yield* cache.saveMessages(keyOf(generalId), stretchOf(range(generalId, 7, 8)));
            return {
              rebuilt,
              messages: cachedMessages(yield* cache.newestMessages(keyOf(generalId), 50)),
            };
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
          yield* cache.saveMessages(keyOf(generalId), stretchOf(range(generalId, 1, 2)));
          assert.deepStrictEqual(yield* cache.channels(grace, engine), []);
          assert.deepStrictEqual(
            cachedMessages(yield* cache.newestMessages(keyOf(generalId, grace), 50)),
            [],
          );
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
          yield* cache.saveMessages(keyOf(generalId), stretchOf(range(generalId, 1, 3)));
          yield* cache.saveMessages(keyOf(designId), stretchOf(range(designId, 1, 3)));
          yield* cache.saveMessages(
            keyOf(loungeId, ada, compilers),
            stretchOf(range(loungeId, 1, 3)),
          );

          yield* cache.forgetChannel(keyOf(designId));
          assert.deepStrictEqual(
            cachedMessages(yield* cache.newestMessages(keyOf(designId), 50)),
            [],
          );
          assert.deepStrictEqual(
            (yield* cache.channels(ada, engine)).map((entry) => entry.name),
            ["general"],
          );
          // A late page for the forgotten channel writes nothing.
          yield* cache.saveMessages(keyOf(designId), stretchOf(range(designId, 4, 5)));
          assert.deepStrictEqual(
            cachedMessages(yield* cache.newestMessages(keyOf(designId), 50)),
            [],
          );

          // A channel list without general drops its messages.
          yield* cache.saveChannels(ada, engine, [channel(designId, "design")], [], []);
          assert.deepStrictEqual(
            cachedMessages(yield* cache.newestMessages(keyOf(generalId), 50)),
            [],
          );
          // Back in the list, it starts afresh.
          yield* cache.saveChannels(ada, engine, [channel(generalId, "general")], [], []);
          assert.deepStrictEqual(
            cachedMessages(yield* cache.newestMessages(keyOf(generalId), 50)),
            [],
          );

          yield* cache.forgetWorkspace(ada, compilers);
          assert.deepStrictEqual(yield* cache.channels(ada, compilers), []);
          assert.deepStrictEqual(
            cachedMessages(yield* cache.newestMessages(keyOf(loungeId, ada, compilers), 50)),
            [],
          );
          // A channel list for a workspace that is gone writes nothing.
          yield* cache.saveChannels(ada, compilers, [channel(loungeId, "lounge")], [], []);
          assert.deepStrictEqual(yield* cache.channels(ada, compilers), []);

          // A workspace list without engine takes everything of it.
          yield* cache.saveMessages(keyOf(generalId), stretchOf(range(generalId, 1, 3)));
          yield* cache.saveWorkspaces(ada, []);
          assert.deepStrictEqual(yield* cache.channels(ada, engine), []);
          assert.deepStrictEqual(
            cachedMessages(yield* cache.newestMessages(keyOf(generalId), 50)),
            [],
          );
          yield* waitForDroppedRuns(folder);
        }),
      );
      // Deleted from the file, not only hidden, and nobody's name is left.
      assert.strictEqual(countRows(folder, "messages"), 0);
      assert.strictEqual(countRows(folder, "authors"), 0);
    }),
  );

  it.live("deletes an account's file, and the files of accounts that are not kept", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveMessages(keyOf(generalId), stretchOf(range(generalId, 1, 3)));
          yield* cache.saveWorkspaces(grace, [workspace(compilers, "Compilers")]);
          yield* cache.saveWorkspaces("someone", [workspace(compilers, "Compilers")]);

          yield* cache.forgetAccount(ada);
          assert.deepStrictEqual(yield* cache.workspaces(ada), []);
          assert.deepStrictEqual(
            cachedMessages(yield* cache.newestMessages(keyOf(generalId), 50)),
            [],
          );
          assert.isFalse(existsSync(path.join(folder, cacheFileName(ada))));

          yield* cache.keepOnlyAccounts([grace]);
          assert.deepStrictEqual(yield* cache.workspaces("someone"), []);
          assert.strictEqual((yield* cache.workspaces(grace)).length, 1);
          // Deleted in the background, after the calls have returned.
          yield* waitForFilesMovedAside(folder);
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
      database.replaceChannels(engine, [channel(generalId, "general")], []);
      database.saveMessages(engine, generalId, stretchOf(range(generalId, 1, 2500)));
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
          yield* cache.saveMessages(keyOf(generalId), stretchOf(range(generalId, 1, 120)));
          return [
            cachedMessages(yield* cache.newestMessages(keyOf(generalId), 50)),
            cachedMessages(yield* cache.messagesBefore(keyOf(generalId), asPosition(71), 50)),
            // Another workspace's key for the same channel finds nothing.
            cachedMessages(yield* cache.newestMessages(keyOf(generalId, ada, compilers), 50)),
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

  it.effect("keep a channel only the person views out, and rows outside a stretch's span", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const [viewed, inSpan] = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          const viewedKey = keyOf("20000000-0000-4000-8000-000000000009");
          yield* cache.saveMessages(viewedKey, stretchOf(range(viewedKey.channelId, 1, 3)));
          // A stretch claiming 1 to 2 with a row 3: only what it claims enters.
          yield* cache.saveMessages(keyOf(generalId), {
            span: spanOf(1, 2),
            kind: "feed",
            messages: range(generalId, 1, 3),
          });
          return [
            cachedMessages(yield* cache.newestMessages(viewedKey, 50)),
            cachedMessages(yield* cache.newestMessages(keyOf(generalId), 50)),
          ] as const;
        }),
      );
      assert.deepStrictEqual(viewed, []);
      assert.deepStrictEqual(sequencesOf(inSpan), [1, 2]);
    }),
  );

  it.effect("are read only inside the run's span, and older pages only where it reaches", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const seen = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveMessages(keyOf(generalId), stretchOf(range(generalId, 4, 8)));
          // A row put in the run past its span, behind the cache's back.
          const database = rawFile(folder);
          database.exec(`
            INSERT INTO messages (run_id, sequence, message_id, client_message_id, author_id,
              text, created_at)
            SELECT run_id, 20, 'x', 'y', NULL, 'Stray', '2026-11-27T12:00:00.000Z'
            FROM channels WHERE channel_id = '${generalId}'
          `);
          database.close();
          return {
            newest: yield* cache.newestMessages(keyOf(generalId), 50),
            // The run holds 5: the page before 6 is 4 and 5.
            before: yield* cache.messagesBefore(keyOf(generalId), asPosition(6), 50),
            // Neither 9 (past the run) nor 3 (before it) is held.
            pastTheEnd: yield* cache.messagesBefore(keyOf(generalId), asPosition(10), 50),
            beforeTheStart: yield* cache.messagesBefore(keyOf(generalId), asPosition(4), 50),
          };
        }),
      );
      assert.deepStrictEqual(sequencesOf(cachedMessages(seen.newest)), [4, 5, 6, 7, 8]);
      assert.deepStrictEqual(seen.newest?.span, { first: 4, last: 8 });
      assert.deepStrictEqual(sequencesOf(cachedMessages(seen.before)), [4, 5]);
      assert.deepStrictEqual(seen.before?.span, { first: 4, last: 5 });
      assert.isUndefined(seen.pastTheEnd);
      assert.isUndefined(seen.beforeTheStart);
    }),
  );

  it.live("take each author's latest name, and forget authors no message names", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const names = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveMessages(keyOf(generalId), stretchOf(range(generalId, 1, 2)));
          yield* cache.saveMessages(
            keyOf(designId),
            stretchOf([message(designId, 1, { userId: ada, name: "Ada" })]),
          );
          // Grace renamed herself; the next page says so.
          yield* cache.saveMessages(
            keyOf(generalId),
            stretchOf([
              message(generalId, 3, { userId: grace, name: "Grace Hopper" }),
              message(generalId, 4, null),
            ]),
          );
          return cachedMessages(yield* cache.newestMessages(keyOf(generalId), 50)).map(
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

/** Whether sequence `s` of a scenario's channel is a plain reply: every third, past the first. */
const isReply = (s: number) => s > 1 && s % 3 === 0;
/** Message `s`, a plain reply to the message before it when `isReply` says so. */
const scenarioMessage = (channelId: string, s: number): PlacedMessage =>
  isReply(s)
    ? {
        ...message(channelId, s),
        reply: {
          parentMessageId: message(channelId, s - 1).id,
          parentSequence: s - 1,
          parentExcerpt: message(channelId, s - 1).text,
          parentExcerptCut: false,
          alsoInChannel: false,
          thread: {
            replyCount: 1,
            lastReplyAt: message(channelId, s).createdAt,
            lastReplySequence: s,
            recentRepliers: [],
            following: false,
            lastSeenSequence: 0,
          },
        },
      }
    : message(channelId, s);
const sequencesFrom = (from: number, to: number) =>
  Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => from + index);

describe("the run rule", () => {
  it(
    "holds every main-list message of its span, whatever order pages arrive in",
    { timeout: 30_000 },
    () => {
      const folder = makeCacheFolder();
      const filePath = prepareCacheFile(folder, cacheFileName(ada));
      const database = openCacheDatabase(filePath);
      database.replaceWorkspaces([workspace(engine, "Analytical Engine")]);
      for (let scenario = 0; scenario < 40; scenario += 1) {
        const random = randomSource(scenario + 1);
        // Each scenario has its own channel, so they cannot interfere.
        const channelId = uuid(20, scenario);
        database.replaceChannels(engine, [channel(channelId, `c${scenario}`)], []);
        const of = (sequences: ReadonlyArray<number>) =>
          sequences.map((s) => scenarioMessage(channelId, s));
        // The run the cache must hold, kept by the rule alone.
        let expected: PositionSpan | undefined;
        let latest = 1 + random(40);
        for (let step = 0; step < 15; step += 1) {
          // The channel moves on now and then.
          latest += random(4) === 0 ? random(60) : 0;
          const limit = 1 + random(12);
          const kind = random(3);
          const stretch =
            kind === 0
              ? // The newest page: main-list messages only, up to the latest.
                (() => {
                  const shown = sequencesFrom(1, latest).filter((s) => !isReply(s));
                  return newestPageStretch({
                    _tag: "MessagePage",
                    messages: of(shown.slice(-limit)),
                    latestSequence: latest,
                    latestPosition: latest,
                    hasMore: shown.length > limit,
                  });
                })()
              : kind === 1
                ? // A feed page after some sequence: everything.
                  (() => {
                    const after = random(latest + 1);
                    return feedPageStretch(
                      {
                        _tag: "MessagePage",
                        messages: of(sequencesFrom(after + 1, Math.min(latest, after + limit))),
                        latestSequence: latest,
                        latestPosition: latest,
                        hasMore: after + limit < latest,
                      },
                      asPosition(after),
                    );
                  })()
                : // A page before some sequence: main-list messages only.
                  (() => {
                    const before = 1 + random(latest + 1);
                    const shown = sequencesFrom(1, before - 1).filter((s) => !isReply(s));
                    return beforePageStretch(
                      {
                        _tag: "MessagePage",
                        messages: of(shown.slice(-limit)),
                        latestSequence: latest,
                        latestPosition: latest,
                        hasMore: shown.length > limit,
                      },
                      asPosition(before),
                    );
                  })();
          database.saveMessages(engine, channelId, stretch);
          expected = runAfter(expected, stretch.span, joinRun(expected, stretch));
          const cached = cachedMessages(database.newestMessages(engine, channelId, 10_000));
          const run = expected;
          assert.deepStrictEqual(
            sequencesOf(cached),
            run === undefined ? [] : sequencesFrom(run.first, run.last).filter((s) => !isReply(s)),
            `scenario ${scenario}, step ${step}`,
          );
          for (const entry of cached) {
            assert.strictEqual(entry.text, message(channelId, entry.sequence).text);
          }
        }
      }
      database.close();
    },
  );

  it("lets a stretch that leaves a gap after the run replace it, and drops one before it", () => {
    const folder = makeCacheFolder();
    const database = openCacheDatabase(prepareCacheFile(folder, cacheFileName(ada)));
    database.replaceWorkspaces([workspace(engine, "Analytical Engine")]);
    database.replaceChannels(engine, [channel(generalId, "general")], []);
    const run = () => sequencesOf(cachedMessages(database.newestMessages(engine, generalId, 1000)));
    assert.strictEqual(
      database.saveMessages(engine, generalId, stretchOf(range(generalId, 10, 12))),
      "replaced",
    );
    assert.strictEqual(
      database.saveMessages(engine, generalId, stretchOf(range(generalId, 13, 14))),
      "merged",
    );
    assert.strictEqual(
      database.saveMessages(engine, generalId, stretchOf(range(generalId, 8, 9))),
      "merged",
    );
    assert.deepStrictEqual(run(), [8, 9, 10, 11, 12, 13, 14]);
    assert.strictEqual(
      database.saveMessages(engine, generalId, stretchOf(range(generalId, 1, 6))),
      "ignored",
    );
    assert.strictEqual(
      database.saveMessages(engine, generalId, stretchOf(range(generalId, 16, 17))),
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

describe("saving lists", () => {
  it("updates rows in place and deletes only what a list leaves out", () => {
    const folder = makeCacheFolder();
    const database = openCacheDatabase(prepareCacheFile(folder, cacheFileName(ada)));
    database.replaceWorkspaces([workspace(engine, "Analytical Engine"), workspace(compilers, "C")]);
    database.replaceChannels(
      engine,
      [channel(generalId, "general"), channel(designId, "design")],
      [],
    );
    database.saveMessages(engine, generalId, stretchOf(range(generalId, 1, 3)));
    const rowIds = () => {
      const raw = rawFile(folder);
      try {
        return {
          workspaces: raw.prepare("SELECT workspace_id, rowid FROM workspaces").all(),
          channels: raw.prepare("SELECT channel_id, rowid, run_id FROM channels").all(),
        };
      } finally {
        raw.close();
      }
    };
    const before = rowIds();
    // The same lists again, one renamed: every row stays where it was.
    database.replaceWorkspaces([workspace(engine, "Engine"), workspace(compilers, "C")]);
    database.replaceChannels(
      engine,
      [channel(generalId, "general"), channel(designId, "ideas")],
      [],
    );
    assert.deepStrictEqual(rowIds(), before);
    assert.deepStrictEqual(
      database.workspaces().map((entry) => entry.name),
      ["Engine", "C"],
    );
    assert.deepStrictEqual(
      database.channels(engine).map((entry) => entry.name),
      ["general", "ideas"],
    );
    assert.deepStrictEqual(
      sequencesOf(cachedMessages(database.newestMessages(engine, generalId, 50))),
      [1, 2, 3],
    );
    // A list without one deletes that one only, and says so.
    assert.isTrue(database.replaceChannels(engine, [channel(generalId, "general")], []));
    assert.isFalse(database.replaceChannels(engine, [channel(generalId, "general")], []));
    assert.isTrue(database.replaceWorkspaces([workspace(engine, "Engine")]));
    assert.deepStrictEqual(
      rowIds().channels.map((row) => row["channel_id"]),
      [generalId],
    );
    database.close();
  });

  it("never starts or replaces a run with a send's answer", () => {
    const folder = makeCacheFolder();
    const database = openCacheDatabase(prepareCacheFile(folder, cacheFileName(ada)));
    database.replaceWorkspaces([workspace(engine, "Analytical Engine")]);
    database.replaceChannels(engine, [channel(generalId, "general")], []);
    const sent = (sequence: number) =>
      database.saveMessages(engine, generalId, sentStretch(message(generalId, sequence)));
    // No history yet: one message alone is not the channel's history.
    assert.strictEqual(sent(5), "ignored");
    assert.isUndefined(database.newestMessages(engine, generalId, 50));
    assert.strictEqual(
      database.saveMessages(engine, generalId, stretchOf(range(generalId, 1, 5))),
      "replaced",
    );
    assert.strictEqual(sent(6), "merged");
    // Others posted 7 meanwhile: 8 alone would leave a gap, so it waits.
    assert.strictEqual(sent(8), "ignored");
    assert.deepStrictEqual(
      sequencesOf(cachedMessages(database.newestMessages(engine, generalId, 50))),
      [1, 2, 3, 4, 5, 6],
    );
    assert.isFalse(database.hasDroppedRuns());
    database.close();
  });
});

/** Whether `marker` is in any file of the account's cache: the database, `-wal` or `-shm`. */
const markerOnDisk = (folder: string, marker: string) =>
  readdirSync(folder)
    .filter((name) => name.startsWith(cacheFileName(ada)))
    .some((name) => readFileSync(path.join(folder, name)).includes(marker));

describe("what a clean-up leaves on the disk", () => {
  it.live("leaves no deleted text in any file once the clean-up has finished", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const messageMarker = "zq-deleted-message-marker-80417";
      const workspaceMarker = "zq-deleted-workspace-marker-80418";
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveWorkspaces(ada, [
            workspace(engine, "Analytical Engine"),
            workspace(compilers, "Compilers"),
            workspace(uuid(1, 9), workspaceMarker),
          ]);
          yield* cache.saveMessages(
            keyOf(loungeId, ada, compilers),
            stretchOf(
              range(loungeId, 1, 1500).map((entry) => ({
                ...entry,
                text: `${messageMarker} ${entry.sequence}`,
              })),
            ),
          );
          assert.isTrue(markerOnDisk(folder, messageMarker));
          assert.isTrue(markerOnDisk(folder, workspaceMarker));

          // A workspace with no messages: gone from every file at once.
          yield* cache.saveWorkspaces(ada, [
            workspace(engine, "Analytical Engine"),
            workspace(compilers, "Compilers"),
          ]);
          assert.isFalse(markerOnDisk(folder, workspaceMarker));

          // Messages: gone once the chunks are deleted, while the file is open.
          yield* cache.forgetWorkspace(ada, compilers);
          yield* waitForDroppedRuns(folder);
          assert.isFalse(markerOnDisk(folder, messageMarker));
        }),
      );
      assert.isFalse(markerOnDisk(folder, messageMarker));
      assert.isFalse(markerOnDisk(folder, workspaceMarker));
    }),
  );
});

describe("what layout 9 leaves on the disk", () => {
  it.live("leaves no excerpt a plain reply kept in any file, once its dropped run is deleted", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const kept = "zq-kept-plain-excerpt-55120";
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveMessages(keyOf(generalId), stretchOf(range(generalId, 1, 3)));
        }),
      );
      // As an app of layout 8 left it: a plain reply with its excerpt, in the main file.
      const raw = rawFile(folder);
      raw.exec(`
        UPDATE messages SET parent_message_id = 'p', parent_sequence = 1,
          parent_excerpt = '${kept}' WHERE sequence = 3;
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
      raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      raw.close();
      assert.isTrue(markerOnDisk(folder, kept));
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          // Step 9 dropped the run: nothing to read, and the chunked
          // deletion takes the rows, then the log is truncated.
          assert.isUndefined(yield* cache.newestMessages(keyOf(generalId), 50));
          yield* waitUntil(
            () => !markerOnDisk(folder, kept),
            "The excerpt of the dropped run stayed on the disk.",
          );
        }),
      );
    }),
  );
});

/** The size of the account's `-wal` file: 0 right after a truncation. */
const walSize = (folder: string) => {
  const wal = path.join(folder, `${cacheFileName(ada)}-wal`);
  return existsSync(wal) ? statSync(wal).size : 0;
};

/**
 * Saves `count` edits of message 2 one after the other, each over the
 * last's text; the `-wal` file's size after each.
 */
const editsInABurst = (folder: string, cache: Cache["Service"], marker: string, count: number) =>
  Effect.gen(function* () {
    const sizes: Array<number> = [];
    for (let change = 1; change <= count; change += 1) {
      yield* cache.saveChanges(
        keyOf(generalId),
        [{ ...message(generalId, 2), text: `${marker}-${change}`, change }],
        { from: change - 1, reached: change },
      );
      sizes.push(walSize(folder));
    }
    return sizes;
  });

describe("what an edit leaves on the disk", () => {
  it.live(
    "leaves no earlier text of an edited message, nor of its parent's excerpt, in any file",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const earlier = "zq-earlier-edited-text-90311";
        const reread = "zq-earlier-reread-text-90312";
        yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            const parent = { ...message(generalId, 2), text: `${earlier} parent` };
            const other = { ...message(generalId, 3), text: `${reread} other` };
            const alsoSent: PlacedMessage = {
              ...message(generalId, 4),
              reply: {
                parentMessageId: parent.id,
                parentSequence: parent.sequence,
                parentExcerpt: parent.text,
                parentExcerptCut: false,
                alsoInChannel: true,
                thread: {
                  replyCount: 1,
                  lastReplyAt: message(generalId, 4).createdAt,
                  lastReplySequence: 4,
                  recentRepliers: [],
                  following: false,
                  lastSeenSequence: 0,
                },
              },
            };
            yield* cache.saveMessages(
              keyOf(generalId),
              stretchOf([message(generalId, 1), parent, other, alsoSent]),
            );
            // Copied into the main file, as a checkpoint at any time would.
            const raw = rawFile(folder);
            raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
            raw.close();
            assert.isTrue(markerOnDisk(folder, earlier));
            // An edit's answer, or the catch-up of changes: the text and the
            // reply's excerpt are written over, and the log is truncated
            // shortly after, by the retry timer.
            yield* cache.saveChanges(keyOf(generalId), [{ ...parent, text: "Fixed", change: 1 }], {
              from: 0,
              reached: 1,
            });
            yield* waitUntil(
              () => !markerOnDisk(folder, earlier),
              "The edited message's earlier text stayed on the disk.",
            );
            // A page that brings a newer copy writes over the text the same way.
            yield* cache.saveMessages(
              keyOf(generalId),
              stretchOf([{ ...other, text: "Also fixed", change: 2 }]),
            );
            yield* waitUntil(
              () => !markerOnDisk(folder, reread),
              "The re-read message's earlier text stayed on the disk.",
            );
            const newest = cachedMessages(yield* cache.newestMessages(keyOf(generalId), 50));
            assert.deepStrictEqual(newest.map((entry) => entry.text).slice(1, 3), [
              "Fixed",
              "Also fixed",
            ]);
            assert.strictEqual(newest[3]?.reply?.parentExcerpt, "Fixed");
          }),
        );
        assert.isFalse(markerOnDisk(folder, earlier));
        assert.isFalse(markerOnDisk(folder, reread));
      }),
  );

  it.effect("truncates the log once for a burst of edits, a moment after it", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const marker = "zq-burst-edit-30117";
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveMessages(keyOf(generalId), stretchOf(range(generalId, 1, 3)));
          const raw = rawFile(folder);
          raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
          raw.close();
          const sizes = yield* editsInABurst(folder, cache, marker, 5);
          // No truncation during the burst: the log only grows, and holds
          // each text written over.
          for (const [index, size] of sizes.entries()) {
            assert.isAbove(size, 0);
            assert.isAtLeast(size, sizes[index - 1] ?? 0);
          }
          assert.isTrue(markerOnDisk(folder, `${marker}-1`));
          // The timer's pause: one truncation, and the earlier texts are gone.
          yield* TestClock.adjust("1 second");
          assert.strictEqual(walSize(folder), 0);
          for (const change of [1, 2, 3, 4]) {
            assert.isFalse(markerOnDisk(folder, `${marker}-${change}`));
          }
          const newest = cachedMessages(yield* cache.newestMessages(keyOf(generalId), 50));
          assert.strictEqual(newest[1]?.text, `${marker}-5`);
        }),
      );
    }),
  );

  it.effect(
    "truncates the log half a second after an edit, while the retry timer waits a minute",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const marker = "zq-backed-off-edit-30120";
        yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveMessages(keyOf(generalId), stretchOf(range(generalId, 1, 3)));
            // A reader holds the log up: every truncation fails, and the retry
            // timer's pause grows to its longest.
            const reader = rawFile(folder);
            reader.exec("BEGIN");
            reader.prepare("SELECT count(*) AS count FROM workspaces").get();
            yield* editsInABurst(folder, cache, `${marker}-held`, 1);
            for (let second = 0; second < 70; second += 1) {
              yield* TestClock.adjust("1 second");
            }
            assert.isTrue(markerOnDisk(folder, `${marker}-held-1`));
            reader.exec("COMMIT");
            reader.close();
            // An edit now: its own timer truncates the log, well before the
            // retry timer's next try, a minute away.
            yield* cache.saveChanges(
              keyOf(generalId),
              [{ ...message(generalId, 2), text: `${marker}-new`, change: 2 }],
              { from: 1, reached: 2 },
            );
            assert.isAbove(walSize(folder), 0);
            yield* TestClock.adjust("1 second");
            assert.strictEqual(walSize(folder), 0);
            assert.isFalse(markerOnDisk(folder, `${marker}-held-1`));
          }),
        );
      }),
  );

  it.effect("truncates the log a truncation waits for when the cache closes", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const marker = "zq-closing-edit-30118";
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveMessages(keyOf(generalId), stretchOf(range(generalId, 1, 3)));
          yield* editsInABurst(folder, cache, marker, 2);
          // Closed before the timer's pause.
          assert.isTrue(markerOnDisk(folder, `${marker}-1`));
        }),
      );
      assert.strictEqual(walSize(folder), 0);
      assert.isFalse(markerOnDisk(folder, `${marker}-1`));
    }),
  );

  it.effect("truncates the log a truncation waits for when the app quits (truncateDueLogs)", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const marker = "zq-quitting-edit-30119";
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveMessages(keyOf(generalId), stretchOf(range(generalId, 1, 3)));
          yield* editsInABurst(folder, cache, marker, 2);
          assert.isTrue(markerOnDisk(folder, `${marker}-1`));
          yield* cache.truncateDueLogs;
          assert.strictEqual(walSize(folder), 0);
          assert.isFalse(markerOnDisk(folder, `${marker}-1`));
        }),
      );
    }),
  );

  it.effect(
    "gives a queued reply its parent's text after an edit, as cached server rows take it",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const parent = { ...message(generalId, 2), text: "Lunch at noon" };
        const queued: UnsentMessage = {
          accountId: ada,
          workspaceId: engine,
          channelId: generalId,
          clientMessageId: uuid(9, 1),
          text: "Sounds good",
          status: "waiting",
          problem: null,
          workspaceName: "Analytical Engine",
          channelName: "general",
          reply: {
            parentMessageId: parent.id,
            parentExcerpt: parent.text,
            parentExcerptCut: false,
            alsoInChannel: true,
          },
        };
        const queue = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveMessages(keyOf(generalId), stretchOf([message(generalId, 1), parent]));
            yield* cache.queueUnsent(queued);
            yield* cache.saveChanges(keyOf(generalId), [{ ...parent, text: "Fixed", change: 1 }], {
              from: 0,
              reached: 1,
            });
            return yield* cache.unsentMessages(ada);
          }),
        );
        assert.deepStrictEqual(
          queue.map((entry) => entry.reply?.parentExcerpt),
          ["Fixed"],
        );
      }),
  );
});

describe("what a delete leaves on the disk", () => {
  it.effect("leaves no text of a deleted message, nor its excerpt on a reply, in any file", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const parentText = "zq-deleted-parent-text-71540";
      const ownText = "zq-deleted-own-text-71541";
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          const summary = {
            replyCount: 1,
            lastReplyAt: message(generalId, 3).createdAt,
            lastReplySequence: 3,
            recentRepliers: [],
            following: false,
            lastSeenSequence: 0,
          };
          const parent: PlacedMessage = {
            ...message(generalId, 2),
            text: `${parentText} parent`,
            thread: summary,
          };
          const alsoSent: PlacedMessage = {
            ...message(generalId, 3),
            reply: {
              parentMessageId: parent.id,
              parentSequence: parent.sequence,
              parentExcerpt: parent.text,
              parentExcerptCut: false,
              alsoInChannel: true,
              thread: summary,
            },
          };
          const own = { ...message(generalId, 4), text: `${ownText} own` };
          yield* cache.saveMessages(
            keyOf(generalId),
            stretchOf([message(generalId, 1), parent, alsoSent, own]),
          );
          // Copied into the main file, as a checkpoint at any time would.
          const raw = rawFile(folder);
          raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
          raw.close();
          assert.isTrue(markerOnDisk(folder, parentText));
          assert.isTrue(markerOnDisk(folder, ownText));
          // A delete's answer, or the catch-up of changes: the parent stays a
          // tombstone with its reply, the other leaves; the log is truncated
          // a moment later, as after an edit.
          const deletedAt = DateTime.makeUnsafe(Date.UTC(2026, 10, 30));
          const tombstone = (
            of: PlacedMessage,
            change: number,
            thread: Message["thread"],
          ): PlacedMessage => ({
            ...of,
            text: "",
            author: null,
            mentions: null,
            editedAt: null,
            reply: null,
            thread,
            change,
            deletedAt,
          });
          yield* cache.saveChanges(
            keyOf(generalId),
            [tombstone(parent, 1, summary), tombstone(own, 2, null)],
            { from: 0, reached: 2 },
          );
          assert.isTrue(markerOnDisk(folder, parentText));
          yield* TestClock.adjust("1 second");
          assert.strictEqual(walSize(folder), 0);
          assert.isFalse(markerOnDisk(folder, parentText));
          assert.isFalse(markerOnDisk(folder, ownText));
          const newest = cachedMessages(yield* cache.newestMessages(keyOf(generalId), 50));
          assert.deepStrictEqual(
            newest.map((entry) => [entry.sequence, entry.text]),
            [
              [1, message(generalId, 1).text],
              [2, ""],
              [3, message(generalId, 3).text],
            ],
          );
          assert.strictEqual(newest[2]?.reply?.parentExcerpt, "");
        }),
      );
      assert.isFalse(markerOnDisk(folder, parentText));
      assert.isFalse(markerOnDisk(folder, ownText));
    }),
  );
});

/** An error as `node:sqlite` throws it. */
const sqliteError = (errcode: number, errstr: string) =>
  Object.assign(new Error("a message that may hold values"), {
    code: "ERR_SQLITE_ERROR",
    errcode,
    errstr,
  });
/** An error as Node's file system throws it. */
const systemError = (code: string) =>
  Object.assign(new Error(`${code}: a message with a path`), { code });

describe("failures", () => {
  it("refuses a newer app's file before writing anything to it, its journal mode included", () => {
    const folder = makeCacheFolder();
    const filePath = prepareCacheFile(folder, cacheFileName(ada));
    // A newer app's file, in the rollback journal: opening it for writing
    // first would turn it into a write-ahead log, which rewrites its header.
    const newer = new DatabaseSync(filePath);
    newer.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE newer_table (id INTEGER PRIMARY KEY);
      PRAGMA user_version = ${cacheLayoutVersion + 1};
    `);
    newer.close();
    const before = readFileSync(filePath);
    assert.throws(() => openCacheDatabase(filePath), /newer-layout/);
    assert.isTrue(readFileSync(filePath).equals(before));
    assert.isFalse(existsSync(`${filePath}-wal`));
  });

  it("are classified: the file is rebuilt only when it is unusable", () => {
    const cases = [
      [sqliteError(11, "database disk image is malformed"), "unusable"],
      [sqliteError(26, "file is not a database"), "unusable"],
      [sqliteError(1, "SQL logic error"), "unusable"],
      [new CacheFileUnusable("unknown-layout"), "unusable"],
      [new CacheFileUnusable("missing-step"), "unusable"],
      [new CacheFileUnusable("unexpected-value"), "unusable"],
      [new CacheFileUnusable("newer-layout"), "newer"],
      [sqliteError(5, "database is locked"), "passing"],
      // SQLITE_BUSY_SNAPSHOT: an extended code, with BUSY in its low byte.
      [sqliteError(517, "database is locked"), "passing"],
      [sqliteError(6, "database table is locked"), "passing"],
      [sqliteError(13, "database or disk is full"), "passing"],
      [sqliteError(10, "disk I/O error"), "passing"],
      [sqliteError(14, "unable to open database file"), "passing"],
      [systemError("ENOSPC"), "passing"],
      [systemError("EACCES"), "passing"],
      [new TypeError("anything else"), "passing"],
    ] as const;
    for (const [error, kind] of cases) {
      assert.strictEqual(classifyCacheFailure(error), kind, describeCacheError(error));
    }
    // A log line names the failure, never its message.
    assert.strictEqual(describeCacheError(systemError("ENOSPC")), "Error ENOSPC");
    assert.strictEqual(
      describeCacheError(sqliteError(13, "database or disk is full")),
      "database or disk is full",
    );
    assert.strictEqual(
      describeCacheError(Object.assign(new Error("x"), { code: "ERR_SOMETHING_LONG_HERE" })),
      "Error",
    );
  });

  it.effect("keeps the file while it is busy, logs once, and saves again after", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const logs: Array<string> = [];
      const after = yield* withCache(
        folder,
        (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveMessages(keyOf(generalId), stretchOf(range(generalId, 1, 2)));
            // Another connection holds the write lock past the busy timeout.
            const other = rawFile(folder);
            other.exec("BEGIN IMMEDIATE");
            for (let page = 0; page < 3; page += 1) {
              yield* cache.saveMessages(
                keyOf(generalId),
                stretchOf(range(generalId, 3 + page, 3 + page)),
              );
            }
            other.exec("ROLLBACK");
            other.close();
            // Kept, and working again.
            const kept = sequencesOf(
              cachedMessages(yield* cache.newestMessages(keyOf(generalId), 50)),
            );
            yield* cache.saveMessages(keyOf(generalId), stretchOf(range(generalId, 3, 4)));
            return {
              kept,
              saved: sequencesOf(cachedMessages(yield* cache.newestMessages(keyOf(generalId), 50))),
            };
          }),
        logs,
      );
      assert.deepStrictEqual(after.kept, [1, 2]);
      assert.deepStrictEqual(after.saved, [1, 2, 3, 4]);
      const skipped = logs.filter((line) => line.includes("The local cache skipped a call"));
      assert.strictEqual(skipped.length, 1);
      assert.include(skipped[0] ?? "", "database is locked");
      assert.isFalse(logs.some((line) => line.includes("built again")));
    }),
  );

  it.effect("keeps what it cannot open for a passing reason, and tries again later", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      // Where the file should be stands a folder: SQLite cannot open it.
      const filePath = path.join(folder, cacheFileName(ada));
      mkdirSync(filePath, { recursive: true });
      writeFileSync(path.join(filePath, "keep"), "kept");
      const logs: Array<string> = [];
      const found = yield* withCache(
        folder,
        (cache) =>
          Effect.gen(function* () {
            const first = yield* cache.workspaces(ada);
            yield* cache.saveWorkspaces(ada, [workspace(engine, "Analytical Engine")]);
            return first;
          }),
        logs,
      );
      assert.deepStrictEqual(found, []);
      // The cache gave it the file's mode (0600); give it back a folder's to look inside.
      chmodSync(filePath, 0o700);
      assert.isTrue(existsSync(path.join(filePath, "keep")));
      assert.strictEqual(
        logs.filter((line) => line.includes("The local cache skipped a call")).length,
        1,
      );
    }),
  );
});

describe("an account deleted this run", () => {
  it.live("gets no new file until it is allowed again", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const filePath = path.join(folder, cacheFileName(ada));
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.forgetAccount(ada);
          // A late answer of a load sent before the sign-out.
          yield* cache.saveWorkspaces(ada, [workspace(engine, "Analytical Engine")]);
          yield* waitForFilesMovedAside(folder);
          assert.isFalse(existsSync(filePath));
          assert.deepStrictEqual(yield* cache.workspaces(ada), []);
          // Signed in again: the cache works as before.
          yield* cache.allowAccount(ada);
          yield* cache.saveWorkspaces(ada, [workspace(engine, "Analytical Engine")]);
          assert.strictEqual((yield* cache.workspaces(ada)).length, 1);
        }),
      );
    }),
  );

  it.live("is never opened while its file cannot be moved aside, and is moved later", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const filePath = path.join(folder, cacheFileName(ada));
      const logs: Array<string> = [];
      const seen = yield* withCache(
        folder,
        (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            // A folder this user cannot write to: renaming the file fails.
            chmodSync(folder, 0o500);
            yield* cache.forgetAccount(ada);
            assert.isTrue(existsSync(filePath));
            // A late read, and a late write, do not reopen the old file.
            const late = yield* cache.workspaces(ada);
            yield* cache.saveWorkspaces(ada, [workspace(uuid(1, 9), "Late")]);
            // Signed in again while the old file is still there: not used yet.
            yield* cache.allowAccount(ada);
            yield* cache.saveWorkspaces(ada, [workspace(uuid(1, 9), "Late")]);
            const afterSignIn = yield* cache.workspaces(ada);
            chmodSync(folder, 0o700);
            // The timer moves it aside and it is deleted, with no other call.
            yield* waitUntil(
              () =>
                !existsSync(filePath) &&
                readdirSync(folder).every((name) => !name.endsWith(".deleted")),
              "The forgotten file was never moved aside.",
            );
            // Allowed now: a new file, with nothing of the old one.
            yield* cache.saveWorkspaces(ada, [workspace(engine, "Analytical Engine")]);
            return { late, afterSignIn, now: yield* cache.workspaces(ada) };
          }).pipe(Effect.ensuring(Effect.sync(() => chmodSync(folder, 0o700)))),
        logs,
      );
      assert.deepStrictEqual(seen.late, []);
      assert.deepStrictEqual(seen.afterSignIn, []);
      assert.deepStrictEqual(
        seen.now.map((entry) => entry.name),
        ["Analytical Engine"],
      );
      assert.isTrue(logs.some((line) => line.includes("could not delete an account's file")));
    }),
  );
});

describe("keeping only the channels the server listed", () => {
  it.live("takes the others away, unless a channel list was saved since", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const result = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveMessages(keyOf(designId), stretchOf(range(designId, 1, 3)));
          // A list saved after the request went out (a channel just
          // joined) wins over the answer.
          const stale = yield* cache.channelSaves(ada, engine);
          yield* cache.saveChannels(
            ada,
            engine,
            [channel(generalId, "general"), channel(designId, "design")],
            [],
            [],
          );
          yield* cache.keepOnlyChannels(ada, engine, [generalId], [], stale);
          const afterStale = (yield* cache.channels(ada, engine)).map((entry) => entry.name);
          // An answer with no list saved since is the truth.
          yield* cache.keepOnlyChannels(
            ada,
            engine,
            [generalId],
            [],
            yield* cache.channelSaves(ada, engine),
          );
          yield* waitForDroppedRuns(folder);
          return {
            afterStale,
            channels: (yield* cache.channels(ada, engine)).map((entry) => entry.name),
            design: cachedMessages(yield* cache.newestMessages(keyOf(designId), 50)),
            // Another workspace is not touched.
            lounge: (yield* cache.channels(ada, compilers)).map((entry) => entry.name),
          };
        }),
      );
      assert.deepStrictEqual(result.afterStale, ["general", "design"]);
      assert.deepStrictEqual(result.channels, ["general"]);
      assert.deepStrictEqual(result.design, []);
      assert.deepStrictEqual(result.lounge, ["lounge"]);
      assert.strictEqual(countRows(folder, "messages"), 0);
    }),
  );
});

/** Messages long enough to fill a small file quickly. */
const longMessages = (channelId: string, from: number, to: number) =>
  range(channelId, from, to).map((entry) => ({ ...entry, text: "y".repeat(4000) }));

/** Whether any log line says the file was, or is being, built again. */
const rebuiltIn = (logs: ReadonlyArray<string>) =>
  logs.some((line) => line.includes("built again") || line.includes("could not be built"));

describe("a full disk", () => {
  it("is reported as a passing failure, not as a damaged file", () => {
    const folder = makeCacheFolder();
    const filePath = prepareCacheFile(folder, cacheFileName(ada));
    // The first open cannot even build the tables.
    let firstOpen: unknown;
    try {
      openCacheDatabase(filePath, { maxPageCount: 1 }).close();
    } catch (error) {
      firstOpen = error;
    }
    assert.strictEqual(describeCacheError(firstOpen), "database or disk is full");
    assert.strictEqual(classifyCacheFailure(firstOpen), "passing");

    // A transaction that fills the file: SQLite rolls it back itself. (The
    // tables and indexes take a page each: the doc tables take twelve, the
    // Space tables ten.)
    const database = openCacheDatabase(filePath, { maxPageCount: 52 });
    database.replaceWorkspaces([workspace(engine, "Analytical Engine")]);
    database.replaceChannels(engine, [channel(generalId, "general")], []);
    let full: unknown;
    try {
      database.saveMessages(engine, generalId, stretchOf(longMessages(generalId, 1, 200)));
    } catch (error) {
      full = error;
    }
    assert.strictEqual(describeCacheError(full), "database or disk is full");
    assert.strictEqual(classifyCacheFailure(full), "passing");
    // Still usable, and nothing of the failed transaction is in it.
    assert.deepStrictEqual(cachedMessages(database.newestMessages(engine, generalId, 50)), []);
    assert.strictEqual(database.workspaces().length, 1);
    database.close();
  });

  it.effect("skips the call and keeps the file, on the first open and later", () =>
    Effect.gen(function* () {
      const empty = makeCacheFolder();
      const firstLogs: Array<string> = [];
      yield* withCache(
        empty,
        (cache) => cache.saveWorkspaces(ada, [workspace(engine, "Analytical Engine")]),
        firstLogs,
        1,
      );
      assert.isFalse(rebuiltIn(firstLogs), firstLogs.join("\n"));
      assert.isTrue(firstLogs.some((line) => line.includes("database or disk is full")));
      assert.isTrue(existsSync(path.join(empty, cacheFileName(ada))));

      const folder = makeCacheFolder();
      yield* withCache(folder, seed);
      const logs: Array<string> = [];
      const after = yield* withCache(
        folder,
        (cache) =>
          Effect.gen(function* () {
            yield* cache.saveMessages(keyOf(generalId), stretchOf(longMessages(generalId, 1, 200)));
            return (yield* cache.channels(ada, engine)).map((entry) => entry.name);
          }),
        logs,
        30,
      );
      assert.isFalse(rebuiltIn(logs), logs.join("\n"));
      assert.isTrue(logs.some((line) => line.includes("database or disk is full")));
      // The file and what it held are still there.
      assert.deepStrictEqual(after, ["general", "design"]);
      assert.strictEqual(countRows(folder, "workspaces"), 2);
    }),
  );
});

describe("a removal that cannot be done at once", () => {
  it.live("hides what it removes, and is done once the file can be written again", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const seen = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveMessages(keyOf(designId), stretchOf(range(designId, 1, 3)));
          yield* cache.saveMessages(
            keyOf(loungeId, ada, compilers),
            stretchOf(range(loungeId, 1, 3)),
          );
          // Another connection holds the write lock: removals are skipped.
          const other = rawFile(folder);
          other.exec("BEGIN IMMEDIATE");
          yield* cache.forgetChannel(keyOf(designId));
          yield* cache.forgetWorkspace(ada, compilers);
          const whileLocked = {
            design: cachedMessages(yield* cache.newestMessages(keyOf(designId), 50)),
            channels: (yield* cache.channels(ada, engine)).map((entry) => entry.name),
            workspaces: (yield* cache.workspaces(ada)).map((entry) => entry.name),
            lounge: cachedMessages(
              yield* cache.newestMessages(keyOf(loungeId, ada, compilers), 50),
            ),
            // Still in the file.
            rowsLeft: other.prepare("SELECT count(*) AS count FROM channels").get()?.["count"],
          };
          other.exec("ROLLBACK");
          other.close();
          // The timer does them, with no other call needed.
          yield* waitUntil(
            () => countRows(folder, "channels") === 1,
            "The pending removals were never done.",
          );
          return whileLocked;
        }),
      );
      assert.deepStrictEqual(seen.design, []);
      assert.deepStrictEqual(seen.channels, ["general"]);
      assert.deepStrictEqual(seen.workspaces, ["Analytical Engine"]);
      assert.deepStrictEqual(seen.lounge, []);
      assert.strictEqual(seen.rowsLeft, 3);
      assert.strictEqual(countRows(folder, "workspaces"), 1);
    }),
  );

  it.live(
    "takes away what a skipped workspace list leaves out, at once and on the disk later",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const seen = yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveMessages(
              keyOf(loungeId, ada, compilers),
              stretchOf(range(loungeId, 1, 3)),
            );
            // Another connection holds the write lock: the list save is skipped.
            const other = rawFile(folder);
            other.exec("BEGIN IMMEDIATE");
            yield* cache.saveWorkspaces(ada, [workspace(engine, "Analytical Engine")]);
            const whileLocked = {
              workspaces: (yield* cache.workspaces(ada)).map((entry) => entry.name),
              channels: (yield* cache.channels(ada, compilers)).map((entry) => entry.name),
              lounge: cachedMessages(
                yield* cache.newestMessages(keyOf(loungeId, ada, compilers), 50),
              ),
              rowsLeft: other.prepare("SELECT count(*) AS count FROM workspaces").get()?.["count"],
            };
            other.exec("ROLLBACK");
            other.close();
            // The timer removes it once the file can be written again.
            yield* waitUntil(
              () => countRows(folder, "workspaces") === 1,
              "The workspace the list left out was never removed.",
            );
            return whileLocked;
          }),
        );
        assert.deepStrictEqual(seen.workspaces, ["Analytical Engine"]);
        assert.deepStrictEqual(seen.channels, []);
        assert.deepStrictEqual(seen.lounge, []);
        assert.strictEqual(seen.rowsLeft, 2);
        assert.strictEqual(countRows(folder, "channels"), 2);
      }),
  );

  it.live("takes away what a skipped channel list leaves out, at once and on the disk later", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const seen = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveMessages(keyOf(designId), stretchOf(range(designId, 1, 3)));
          const other = rawFile(folder);
          other.exec("BEGIN IMMEDIATE");
          yield* cache.saveChannels(ada, engine, [channel(generalId, "general")], [], []);
          const whileLocked = {
            channels: (yield* cache.channels(ada, engine)).map((entry) => entry.name),
            design: cachedMessages(yield* cache.newestMessages(keyOf(designId), 50)),
            rowsLeft: other.prepare("SELECT count(*) AS count FROM channels").get()?.["count"],
          };
          other.exec("ROLLBACK");
          other.close();
          yield* waitUntil(
            () => countRows(folder, "channels") === 2,
            "The channel the list left out was never removed.",
          );
          // A later list that names it again brings it back.
          yield* cache.saveChannels(
            ada,
            engine,
            [channel(generalId, "general"), channel(designId, "design")],
            [],
            [],
          );
          return {
            ...whileLocked,
            again: (yield* cache.channels(ada, engine)).map((entry) => entry.name),
          };
        }),
      );
      assert.deepStrictEqual(seen.channels, ["general"]);
      assert.deepStrictEqual(seen.design, []);
      assert.strictEqual(seen.rowsLeft, 3);
      assert.deepStrictEqual(seen.again, ["general", "design"]);
    }),
  );

  it.effect("is cancelled, history kept, by a list that names what it removes", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const seen = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveMessages(keyOf(designId), stretchOf(range(designId, 1, 3)));
          yield* cache.saveMessages(
            keyOf(loungeId, ada, compilers),
            stretchOf(range(loungeId, 1, 3)),
          );
          // Another connection holds the write lock: the removals stay pending.
          const other = rawFile(folder);
          other.exec("BEGIN IMMEDIATE");
          yield* cache.forgetWorkspace(ada, compilers);
          other.exec("ROLLBACK");
          // The person was added back: the next list names the workspace.
          yield* cache.saveWorkspaces(ada, [
            workspace(engine, "Analytical Engine"),
            workspace(compilers, "Compilers"),
          ]);
          other.exec("BEGIN IMMEDIATE");
          yield* cache.forgetChannel(keyOf(designId));
          other.exec("ROLLBACK");
          other.close();
          // Likewise for a channel and its workspace's next channel list.
          yield* cache.saveChannels(
            ada,
            engine,
            [channel(generalId, "general"), channel(designId, "design")],
            [],
            [],
          );
          return {
            lounge: sequencesOf(
              cachedMessages(yield* cache.newestMessages(keyOf(loungeId, ada, compilers), 50)),
            ),
            design: sequencesOf(cachedMessages(yield* cache.newestMessages(keyOf(designId), 50))),
          };
        }),
      );
      assert.deepStrictEqual(seen.lounge, [1, 2, 3]);
      assert.deepStrictEqual(seen.design, [1, 2, 3]);
      assert.strictEqual(countRows(folder, "dropped_runs"), 0);
    }),
  );

  it.live("truncates the log once a reader no longer holds it up", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const marker = "zq-pending-checkpoint-marker-61823";
      const wal = path.join(folder, `${cacheFileName(ada)}-wal`);
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveWorkspaces(ada, [
            workspace(engine, "Analytical Engine"),
            workspace(compilers, "Compilers"),
            // No channels, so no messages wait to be deleted: the log is
            // truncated right after the removal, not by the deletion job.
            workspace(uuid(1, 9), marker),
          ]);
          // A reader keeps the log from being truncated.
          const reader = rawFile(folder);
          reader.exec("BEGIN");
          reader.prepare("SELECT count(*) AS count FROM workspaces").get();
          yield* cache.forgetWorkspace(ada, uuid(1, 9));
          assert.isAbove(statSync(wal).size, 0);
          assert.isTrue(markerOnDisk(folder, marker));
          reader.exec("COMMIT");
          reader.close();
          yield* waitUntil(
            () => statSync(wal).size === 0,
            "The write-ahead log was never truncated.",
          );
          assert.isFalse(markerOnDisk(folder, marker));
        }),
      );
    }),
  );

  it.live("deletes the messages of a removal the timer did, with no other call", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const marker = "zq-timer-removal-marker-27154";
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveMessages(
            keyOf(designId),
            stretchOf(
              range(designId, 1, 5).map((entry) => ({
                ...entry,
                text: `${marker} ${entry.sequence}`,
              })),
            ),
          );
          const other = rawFile(folder);
          other.exec("BEGIN IMMEDIATE");
          yield* cache.forgetChannel(keyOf(designId));
          other.exec("ROLLBACK");
          other.close();
          // Only the timer runs from here: it removes the channel, and the
          // messages of its run must be deleted and the log truncated.
          yield* waitUntil(
            () =>
              countRows(folder, "messages") === 0 &&
              countRows(folder, "dropped_runs") === 0 &&
              !markerOnDisk(folder, marker),
            "The removed channel's messages were left on the disk.",
          );
        }),
      );
    }),
  );

  it.live("starts deleting dropped messages again after a chunk fails for a passing reason", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const marker = "zq-failed-chunk-marker-55310";
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveMessages(
            keyOf(designId),
            stretchOf(
              range(designId, 1, 5).map((entry) => ({
                ...entry,
                text: `${marker} ${entry.sequence}`,
              })),
            ),
          );
        }),
      );
      // A run dropped by an earlier run of the app, not deleted before it quit.
      const earlier = openCacheDatabase(path.join(folder, cacheFileName(ada)));
      earlier.forgetChannel(engine, designId);
      earlier.close();
      const logs: Array<string> = [];
      yield* withCache(
        folder,
        (cache) =>
          Effect.gen(function* () {
            // Another connection holds the write lock: the first chunk fails.
            const other = rawFile(folder);
            other.exec("BEGIN IMMEDIATE");
            yield* cache.startDeletingDropped([ada]);
            yield* waitUntil(
              () => logs.some((line) => line.includes("The local cache skipped a call")),
              "The first chunk never failed.",
            );
            other.exec("ROLLBACK");
            other.close();
            yield* waitUntil(
              () =>
                countRows(folder, "messages") === 0 &&
                countRows(folder, "dropped_runs") === 0 &&
                !markerOnDisk(folder, marker),
              "The dropped messages were never deleted after the failed chunk.",
            );
          }),
        logs,
      );
    }),
  );
});

describe("a transaction whose rollback fails", () => {
  it("closes the connection, so the next call opens the file again cleanly", () => {
    const folder = makeCacheFolder();
    const database = new DatabaseSync(prepareCacheFile(folder, cacheFileName(ada)));
    const exec = database.exec.bind(database);
    // Only the rollback fails.
    database.exec = (sql: string) => {
      if (sql === "ROLLBACK") {
        throw sqliteError(10, "disk I/O error");
      }
      exec(sql);
    };
    const failure = sqliteError(13, "database or disk is full");
    let thrown: unknown;
    try {
      inTransaction(database, () => {
        throw failure;
      });
    } catch (error) {
      thrown = error;
    }
    // The real error, not the rollback's, and no transaction left open.
    assert.strictEqual(thrown, failure);
    assert.isFalse(database.isOpen);
  });
});

describe("a cache folder that cannot be listed or searched, or is a file", () => {
  // Root reads any folder, whatever its mode.
  const isRoot = process.getuid?.() === 0;

  it.effect.skipIf(isRoot)(
    "starts, deletes nothing, and sends nothing while the folder may hold a queue",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveWorkspaces(grace, [workspace(compilers, "Compilers")]);
          }),
        );
        const before = readdirSync(folder).toSorted();
        const logs: Array<string> = [];
        // No permission to list the folder, as start-up finds it.
        chmodSync(folder, 0o000);
        const seen = yield* withCache(
          folder,
          (cache) =>
            Effect.gen(function* () {
              // Grace is not saved with a token: her file would be reduced.
              yield* cache.keepOnlyAccounts([ada]);
              yield* cache.startDeletingDropped([ada]);
              const workspaces = yield* cache.workspaces(ada);
              return { workspaces, unread: yield* cache.queueUnread(ada) };
            }).pipe(Effect.ensuring(Effect.sync(() => chmodSync(folder, 0o700)))),
          logs,
        );
        assert.deepStrictEqual(seen.workspaces, []);
        // Ada's file may hold unsent messages this run could not read.
        assert.isTrue(seen.unread);
        assert.deepStrictEqual(readdirSync(folder).toSorted(), before);
        const folderLines = logs.filter((line) =>
          line.includes("The local cache could not read its folder"),
        );
        assert.strictEqual(folderLines.length, 1, logs.join("\n"));
        assert.include(folderLines[0] ?? "", "EACCES");
        assert.notInclude(logs.join("\n"), folder);
      }),
  );

  it.effect.skipIf(isRoot)(
    "skips every call, signing out and leaving included, in a folder it cannot search",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* seed(cache);
            yield* cache.saveWorkspaces(grace, [workspace(compilers, "Compilers")]);
          }),
        );
        const before = readdirSync(folder).toSorted();
        const logs: Array<string> = [];
        // It can list the names, but not reach the files behind them.
        chmodSync(folder, 0o600);
        const seen = yield* withCache(
          folder,
          (cache) =>
            Effect.gen(function* () {
              yield* cache.keepOnlyAccounts([ada]);
              const workspaces = yield* cache.workspaces(ada);
              yield* cache.saveWorkspaces(ada, [workspace(engine, "Analytical Engine")]);
              yield* cache.queueUnsent({
                accountId: ada,
                workspaceId: engine,
                channelId: generalId,
                clientMessageId: uuid(5, 1),
                text: "Hello",
                status: "waiting",
                problem: null,
                workspaceName: "Analytical Engine",
                channelName: "general",
                reply: null,
              });
              const unread = yield* cache.queueUnread(ada);
              // Leaving, a lost token and signing out.
              yield* cache.deleteUnsentOf(ada, engine, generalId);
              yield* cache.forgetWorkspace(ada, compilers);
              yield* cache.forgetAccount(grace, { keepUnsent: true });
              yield* cache.forgetAccount(ada);
              return { workspaces, unread };
            }).pipe(Effect.ensuring(Effect.sync(() => chmodSync(folder, 0o700)))),
          logs,
        );
        assert.deepStrictEqual(seen.workspaces, []);
        assert.isTrue(seen.unread);
        assert.deepStrictEqual(readdirSync(folder).toSorted(), before);
        const count = (sentence: string) => logs.filter((line) => line.includes(sentence)).length;
        assert.strictEqual(count("The local cache could not read its folder"), 1, logs.join("\n"));
        // Once per account (Ada's calls, Grace's read before her reduction).
        assert.strictEqual(count("The local cache skipped a call"), 2, logs.join("\n"));
        // Each clearing logs its own failure, and is tried again later.
        assert.strictEqual(count("The local cache could not delete"), 2, logs.join("\n"));
        assert.notInclude(logs.join("\n"), folder);
      }),
  );

  it.effect("starts with a file where the folder should be, and keeps the queue in memory", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      writeFileSync(folder, "not a folder");
      const logs: Array<string> = [];
      const seen = yield* withCache(
        folder,
        (cache) =>
          Effect.gen(function* () {
            yield* cache.keepOnlyAccounts([]);
            yield* cache.saveWorkspaces(ada, [workspace(engine, "Analytical Engine")]);
            yield* cache.queueUnsent({
              accountId: ada,
              workspaceId: engine,
              channelId: generalId,
              clientMessageId: uuid(5, 1),
              text: "Hello",
              status: "waiting",
              problem: null,
              workspaceName: "Analytical Engine",
              channelName: "general",
              reply: null,
            });
            return {
              workspaces: yield* cache.workspaces(ada),
              queue: yield* cache.unsentMessages(ada),
              unread: yield* cache.queueUnread(ada),
              notSaved: yield* cache.unsentNotSaved,
            };
          }),
        logs,
      );
      assert.deepStrictEqual(seen.workspaces, []);
      assert.deepStrictEqual(
        seen.queue.map((entry) => entry.text),
        ["Hello"],
      );
      // No folder holds an older queue, so sending need not wait; but the
      // queue is not on the disk, and the window says so.
      assert.isFalse(seen.unread);
      assert.isTrue(seen.notSaved.has(ada));
      assert.strictEqual(readFileSync(folder, "utf8"), "not a folder");
      assert.isFalse(
        logs.some((line) => line.includes("could not delete")),
        logs.join("\n"),
      );
    }),
  );
});

/** A trigger's statement that notes `what` was written, with the writing connection's settings. */
const noteSettings = (what: string) =>
  `INSERT INTO seen SELECT '${what}', synchronous,
     (SELECT fullfsync FROM pragma_fullfsync),
     (SELECT checkpoint_fullfsync FROM pragma_checkpoint_fullfsync) FROM pragma_synchronous;`;

describe("how a write waits for the disk", () => {
  it("syncs every write of the send queue and every checkpoint, and no write of server copies", () => {
    const folder = makeCacheFolder();
    const filePath = prepareCacheFile(folder, cacheFileName(ada));
    const database = openCacheDatabase(filePath);
    // A power cut cannot be staged here, so triggers note the writing
    // connection's settings at each write. A setting cannot change inside
    // a transaction, so it is the one its commit runs with.
    const watcher = new DatabaseSync(filePath);
    watcher.exec(`
      CREATE TABLE seen (what TEXT, synchronous INTEGER, fullfsync INTEGER, checkpoint INTEGER);
      CREATE TRIGGER refuse BEFORE INSERT ON unsent_messages WHEN NEW.text = 'refuse'
        BEGIN SELECT RAISE(ABORT, 'refused'); END;
      ${["INSERT", "UPDATE", "DELETE"]
        .map(
          (event) =>
            `CREATE TRIGGER unsent_${event} AFTER ${event} ON unsent_messages BEGIN ${noteSettings("queue")} END;`,
        )
        .join("\n")}
      ${["INSERT", "DELETE"]
        .map(
          (event) =>
            `CREATE TRIGGER messages_${event} AFTER ${event} ON messages BEGIN ${noteSettings("copies")} END;`,
        )
        .join("\n")}
      CREATE TRIGGER workspaces_insert AFTER INSERT ON workspaces BEGIN ${noteSettings("copies")} END;
    `);
    watcher.close();
    const unsent = (clientMessageId: string, text = "Hello"): UnsentMessage => ({
      accountId: ada,
      workspaceId: engine,
      channelId: generalId,
      clientMessageId,
      text,
      status: "waiting",
      problem: null,
      workspaceName: "Analytical Engine",
      channelName: "general",
      reply: null,
    });
    const first = uuid(5, 1);
    const second = uuid(5, 2);
    const seen = () => {
      const reader = new DatabaseSync(filePath);
      try {
        return reader
          .prepare("SELECT what, synchronous, fullfsync FROM seen ORDER BY rowid")
          .all()
          .map(
            (row) =>
              `${String(row["what"])} ${String(row["synchronous"])} ${String(row["fullfsync"])}`,
          );
      } finally {
        reader.close();
      }
    };
    try {
      database.replaceWorkspaces([workspace(engine, "Analytical Engine")]);
      database.replaceChannels(engine, [channel(generalId, "general")], []);
      database.saveUnsent(unsent(first));
      database.saveMessages(engine, generalId, stretchOf(range(generalId, 1, 1)));
      database.setUnsentStatuses([{ ...unsent(first), status: "not-sent", problem: "invalid" }]);
      database.deleteUnsent([first]);
      database.saveUnsent(unsent(second));
      database.deleteUnsentOf(engine, generalId);
      database.replaceUnsent([unsent(first)]);
      // A queue write that fails leaves no setting behind that matters.
      assert.throws(() => database.saveUnsent(unsent(second, "refuse")));
      database.saveMessages(engine, generalId, stretchOf(range(generalId, 2, 2)));
      database.saveUnsent(unsent(second));
      // The chunked deletion of a dropped run.
      database.forgetChannel(engine, generalId);
      while (database.deleteDroppedChunk()) {
        // Until nothing is left.
      }
      // `2 1` is `synchronous = FULL` with `fullfsync`; `1 0` is `NORMAL`.
      assert.deepStrictEqual(seen(), [
        "copies 1 0",
        "queue 2 1",
        "copies 1 0",
        "queue 2 1",
        "queue 2 1",
        "queue 2 1",
        "queue 2 1",
        "queue 2 1",
        "copies 1 0",
        "queue 2 1",
        "copies 1 0",
        "copies 1 0",
      ]);
      // Every checkpoint reaches the disk on macOS, the one at close too.
      const reader = new DatabaseSync(filePath);
      try {
        const checkpoints = reader.prepare("SELECT DISTINCT checkpoint FROM seen").all();
        assert.deepStrictEqual(
          checkpoints.map((row) => row["checkpoint"]),
          [1],
        );
      } finally {
        reader.close();
      }
    } finally {
      database.close();
    }
  });
});

describe("a file that cannot be built again", () => {
  it.effect("is tried again only after a pause, and logged once meanwhile", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const filePath = path.join(folder, cacheFileName(ada));
      const spoil = () => writeFileSync(filePath, `not a database ${"x".repeat(200)}`);
      mkdirSync(folder, { recursive: true });
      spoil();
      // A folder where the first kept file's index goes (the test clock
      // starts at 0): moving the damaged file aside fails, at its last step.
      const keptShm = path.join(folder, `${keptFileOf(ada)}-shm`);
      mkdirSync(keptShm);
      writeFileSync(path.join(keptShm, "keep"), "kept");
      const logs: Array<string> = [];
      const opened = (count: number) =>
        logs.filter((line) => line.includes("could not be opened")).length === count;
      yield* withCache(
        folder,
        (cache) =>
          Effect.gen(function* () {
            yield* cache.saveWorkspaces(ada, [workspace(engine, "Analytical Engine")]);
            assert.isTrue(opened(1), logs.join("\n"));
            // A damaged file is there again for the next calls.
            spoil();
            yield* cache.saveWorkspaces(ada, [workspace(engine, "Analytical Engine")]);
            yield* cache.workspaces(ada);
            assert.isTrue(opened(1), logs.join("\n"));
            yield* TestClock.adjust("61 seconds");
            yield* cache.saveWorkspaces(ada, [workspace(engine, "Analytical Engine")]);
            assert.isTrue(opened(2), logs.join("\n"));
            assert.deepStrictEqual(
              (yield* cache.workspaces(ada)).map((listed) => listed.id),
              [engine],
            );
          }),
        logs,
      );
      assert.strictEqual(
        logs.filter((line) => line.includes("The local cache skipped a call")).length,
        1,
      );
      // Both damaged files were kept aside, apart, and deleted once their
      // queue was found unreadable: nothing in them could be recovered.
      assert.deepStrictEqual(keptCacheFiles(folder, cacheFileName(ada)), []);
      assert.strictEqual(
        logs.filter((line) => line.includes("nothing in it can be recovered")).length,
        2,
      );
    }),
  );
});

describe("conversations in the cache", () => {
  const conversationId = "20000000-0000-4000-8000-000000000009";

  /** Ada's one-to-one with Grace, as `Channels` keeps it. */
  const conversation: ChannelView = {
    id: conversationId,
    name: "",
    visibility: "private",
    isGeneral: false,
    isInChannel: true,
    isCreator: false,
    memberCount: 2,
    conversation: {
      people: [
        { userId: ada, name: "Ada", isYou: true, isInWorkspace: true },
        { userId: grace, name: "Grace", isYou: false, isInWorkspace: false },
      ],
      isNotes: false,
      lastEntryAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 28, 9, 30, 0)),
    },
  };

  /** A history line: Ada added Linus, sharing the history. */
  const historyLine = (channelId: string, sequence: number): PlacedMessage => ({
    ...message(channelId, sequence, { userId: ada, name: "Ada" }),
    text: "",
    event: {
      _tag: "PeopleAdded",
      people: [{ userId: "linusUserId0000000000000000000l", name: "Linus" }],
      sharedHistory: true,
    },
  });

  it.effect("keeps a conversation as a channel row, with its people, after the channels", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      yield* withCache(folder, seed);
      const channels = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* cache.saveChannels(
            ada,
            engine,
            [channel(generalId, "general"), channel(designId, "design"), conversation],
            [],
            [],
          );
          return yield* cache.channels(ada, engine);
        }),
      );
      assert.deepStrictEqual(channels, [
        channel(generalId, "general"),
        channel(designId, "design"),
        conversation,
      ]);
      // Read back by another start, from the file.
      const reread = yield* withCache(folder, (cache) => cache.channels(ada, engine));
      assert.deepStrictEqual(reread.at(-1), conversation);
    }),
  );

  it.effect("keeps a history line with what it says", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const key = keyOf(conversationId);
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveChannels(
            ada,
            engine,
            [channel(generalId, "general"), conversation],
            [],
            [],
          );
          yield* cache.saveMessages(
            key,
            stretchOf([message(conversationId, 1), historyLine(conversationId, 2)]),
          );
        }),
      );
      const messages = yield* withCache(folder, (cache) => cache.newestMessages(key, 10));
      assert.deepStrictEqual(
        cachedMessages(messages).map((entry) => [entry.sequence, entry.text, entry.event]),
        [
          [1, "Message 1 in 9", null],
          [2, "", historyLine(conversationId, 2).event],
        ],
      );
    }),
  );

  it.effect("keeps the same clientMessageId in two channels apart, for the queue too", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      // Ada's message 1 was copied, with its id, into the conversation of
      // the larger set; a message of hers with that id waits in the first.
      const queued: UnsentMessage = {
        accountId: ada,
        workspaceId: engine,
        channelId: conversationId,
        clientMessageId: uuid(4, 1),
        text: "Waiting in the first",
        status: "waiting",
        problem: null,
        workspaceName: "Analytical Engine",
        channelName: "@Grace",
        reply: null,
      };
      const larger = "20000000-0000-4000-8000-000000000008";
      const own = { userId: ada, name: "Ada" };
      const [afterCopy, afterOwn, inLarger, inFirst] = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveChannels(
            ada,
            engine,
            [
              channel(generalId, "general"),
              conversation,
              { ...conversation, id: larger, memberCount: 3 },
            ],
            [],
            [],
          );
          yield* cache.queueUnsent(queued);
          yield* cache.saveMessages(keyOf(larger), stretchOf([message(larger, 1, own)]));
          const copied = yield* cache.unsentMessages(ada);
          yield* cache.saveMessages(
            keyOf(conversationId),
            stretchOf([message(conversationId, 1, own)]),
          );
          return [
            copied,
            yield* cache.unsentMessages(ada),
            cachedMessages(yield* cache.newestMessages(keyOf(larger), 10)),
            cachedMessages(yield* cache.newestMessages(keyOf(conversationId), 10)),
          ] as const;
        }),
      );
      // The copy in the other channel says nothing about the queued one.
      assert.deepStrictEqual(
        afterCopy.map((entry) => entry.text),
        ["Waiting in the first"],
      );
      // Its own channel's saved copy takes it out of the queue.
      assert.deepStrictEqual(afterOwn, []);
      assert.strictEqual(inLarger[0]?.clientMessageId, inFirst[0]?.clientMessageId);
      assert.notStrictEqual(inLarger[0]?.id, inFirst[0]?.id);
    }),
  );

  it.effect("takes a reply a thread page shows saved out of the queue, waiting or not sent", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const own = { userId: ada, name: "Ada" };
      const parent = message(generalId, 1);
      // Ada's reply was saved at 2, but the answer to its send was lost:
      // it is still queued, waiting, or not sent after unexpected answers.
      const saved = (sequence: number): PlacedMessage => ({
        ...message(generalId, sequence, own),
        reply: {
          parentMessageId: parent.id,
          parentSequence: 1,
          parentExcerpt: parent.text,
          parentExcerptCut: false,
          alsoInChannel: false,
          thread: {
            replyCount: sequence - 1,
            lastReplyAt: message(generalId, sequence).createdAt,
            lastReplySequence: sequence,
            recentRepliers: [],
            following: false,
            lastSeenSequence: 0,
          },
        },
      });
      const queued = (sequence: number, status: UnsentMessage["status"]): UnsentMessage => ({
        accountId: ada,
        workspaceId: engine,
        channelId: generalId,
        clientMessageId: saved(sequence).clientMessageId,
        text: saved(sequence).text,
        status,
        problem: status === "waiting" ? null : "not-done",
        workspaceName: "Analytical Engine",
        channelName: "general",
        reply: {
          parentMessageId: parent.id,
          parentExcerpt: parent.text,
          parentExcerptCut: false,
          alsoInChannel: false,
        },
      });
      const [before, after] = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveMessages(keyOf(generalId), stretchOf([parent]));
          yield* cache.queueUnsent(queued(2, "waiting"));
          yield* cache.queueUnsent(queued(3, "not-sent"));
          const queue = yield* cache.unsentMessages(ada);
          // The thread opens: its page shows both replies saved.
          yield* cache.saveThreadPage(keyOf(generalId), {
            parent: { ...parent, thread: saved(3).reply?.thread ?? null },
            replies: [saved(2), saved(3)],
            claim: spanOf(2, 3),
          });
          return [queue, yield* cache.unsentMessages(ada)] as const;
        }),
      );
      assert.deepStrictEqual(
        before.map((entry) => entry.status),
        ["waiting", "not-sent"],
      );
      assert.deepStrictEqual(after, []);
      // Gone from the file too, not only from memory.
      const raw = rawFile(folder);
      try {
        assert.strictEqual(
          Number(raw.prepare("SELECT count(*) AS n FROM unsent_messages").get()?.["n"]),
          0,
        );
      } finally {
        raw.close();
      }
    }),
  );

  it.effect("takes a hidden conversation away with its messages, as a channel left", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const [listed, queue] = yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveChannels(
            ada,
            engine,
            [channel(generalId, "general"), conversation],
            [],
            [],
          );
          yield* cache.saveMessages(keyOf(conversationId), stretchOf([message(conversationId, 1)]));
          yield* cache.queueUnsent({
            accountId: ada,
            workspaceId: engine,
            channelId: conversationId,
            clientMessageId: uuid(5, 1),
            text: "Written before it was hidden",
            status: "waiting",
            problem: null,
            workspaceName: "Analytical Engine",
            channelName: "@Grace",
            reply: null,
          });
          // The latest sequences no longer name it: hidden elsewhere.
          yield* cache.keepOnlyChannels(
            ada,
            engine,
            [generalId],
            [],
            yield* cache.channelSaves(ada, engine),
          );
          return [yield* cache.channels(ada, engine), yield* cache.unsentMessages(ada)] as const;
        }),
      );
      assert.deepStrictEqual(
        listed.map((entry) => entry.id),
        [generalId],
      );
      assert.deepStrictEqual(
        queue.map((entry) => [entry.status, entry.problem]),
        [["not-sent", "gone"]],
      );
      const rows = yield* withCache(folder, (cache) =>
        cache.newestMessages(keyOf(conversationId), 10),
      );
      assert.deepStrictEqual(cachedMessages(rows), []);
    }),
  );
});

/** A conversation hidden from Home, as the DMs list caches it. */
const hiddenConversationView = (id: string, text: string, lastEntryAt: string): ChannelView => ({
  id,
  name: "",
  visibility: "private",
  isGeneral: false,
  isInChannel: true,
  isCreator: false,
  memberCount: 2,
  conversation: {
    people: [
      { userId: ada, name: "Ada", isYou: true, isInWorkspace: true },
      { userId: grace, name: "Grace", isYou: false, isInWorkspace: true },
    ],
    isNotes: false,
    lastEntryAt: DateTime.makeUnsafe(lastEntryAt),
    lastEntryPreview: { kind: "message", text, authorName: "Grace", isSelf: false },
  },
});

/** The words of each conversation's preview among `views`. */
const previews = (views: ReadonlyArray<ChannelView>) =>
  views.map((view) => view.conversation?.lastEntryPreview?.text);

/** Every channel row of the cache file, as text, in the order of their ids. */
const rowsWithPositions = (file: string) => {
  const raw = new DatabaseSync(file, { readOnly: true });
  try {
    return raw
      .prepare("SELECT * FROM channels ORDER BY channel_id")
      .all()
      .map((row) => JSON.stringify(row));
  } finally {
    raw.close();
  }
};

describe("hidden conversations for the DMs list", () => {
  const hiddenId = "20000000-0000-4000-8000-000000000009";

  it.effect("round-trips with their previews, and leaves with the workspace or when gone", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const hidden = hiddenConversationView(hiddenId, "see you", "2026-11-02T00:00:00.000Z");
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* seed(cache);
          yield* cache.saveChannels(
            ada,
            engine,
            [channel(generalId, "general")],
            [hiddenId],
            [hidden],
          );
          assert.deepStrictEqual(yield* cache.hiddenConversations(ada, engine), [hidden]);
          // Not among the channels, whose list Home shows.
          assert.deepStrictEqual(
            (yield* cache.channels(ada, engine)).map((entry) => entry.id),
            [generalId],
          );
          assert.deepStrictEqual(yield* cache.hiddenConversations(ada, compilers), []);
          yield* cache.forgetChannel(keyOf(hiddenId));
          assert.deepStrictEqual(yield* cache.hiddenConversations(ada, engine), []);
          yield* cache.saveChannels(
            ada,
            engine,
            [channel(generalId, "general")],
            [hiddenId],
            [hidden],
          );
          yield* cache.saveWorkspaces(ada, [workspace(compilers, "Compilers")]);
          assert.deepStrictEqual(yield* cache.hiddenConversations(ada, engine), []);
        }),
      );
    }),
  );

  it.effect("counts a preview whose words changed with no newer entry as text put over", () =>
    Effect.sync(() => {
      const folder = makeCacheFolder();
      const database = openCacheDatabase(prepareCacheFile(folder, cacheFileName(ada)));
      database.replaceWorkspaces([workspace(engine, "Analytical Engine")]);
      database.takeTextOverwritten();
      const at = "2026-11-02T00:00:00.000Z";
      database.replaceChannels(engine, [hiddenConversationView(hiddenId, "first words", at)], []);
      assert.isFalse(database.takeTextOverwritten());
      // A newer message: no older words to clear.
      const later = "2026-11-03T00:00:00.000Z";
      database.replaceChannels(
        engine,
        [hiddenConversationView(hiddenId, "newer words", later)],
        [],
      );
      assert.isFalse(database.takeTextOverwritten());
      // The same newest entry with other words: edited or deleted.
      database.replaceChannels(
        engine,
        [],
        [hiddenConversationView(hiddenId, "Message deleted", later)],
      );
      assert.isTrue(database.takeTextOverwritten());
      database.close();
    }),
  );

  it.effect("counts a preview or a hidden conversation that is gone as text to clear", () =>
    Effect.sync(() => {
      const folder = makeCacheFolder();
      const database = openCacheDatabase(prepareCacheFile(folder, cacheFileName(ada)));
      database.replaceWorkspaces([workspace(engine, "Analytical Engine")]);
      database.takeTextOverwritten();
      const at = "2026-11-02T00:00:00.000Z";
      const hidden = hiddenConversationView(hiddenId, "secret words", at);
      database.replaceChannels(engine, [], [hidden]);
      assert.isFalse(database.takeTextOverwritten());
      // Its preview went (its last message expired): the old words are to clear.
      const { lastEntryPreview: _gone, ...withoutPreview } = hidden.conversation ?? {
        people: [],
        isNotes: false,
        lastEntryAt: null,
      };
      database.replaceChannels(engine, [], [{ ...hidden, conversation: withoutPreview }]);
      assert.isTrue(database.takeTextOverwritten());
      // The hidden row itself goes: so do its people's names.
      database.replaceChannels(engine, [], []);
      assert.isTrue(database.takeTextOverwritten());
      // Forgotten, a hidden row counts as a removal.
      database.replaceChannels(engine, [], [hidden]);
      database.takeTextOverwritten();
      assert.isTrue(database.forgetChannel(engine, hiddenId));
      assert.isFalse(database.forgetChannel(engine, hiddenId));
      database.close();
    }),
  );

  it.effect("moves one conversation on by its own row alone, in its new place when read", () =>
    Effect.sync(() => {
      const folder = makeCacheFolder();
      const file = prepareCacheFile(folder, cacheFileName(ada));
      const database = openCacheDatabase(file);
      database.replaceWorkspaces([workspace(engine, "Analytical Engine")]);
      const ids = [1, 2, 3].map((index) => `20000000-0000-4000-8000-00000000002${index}`);
      const [notesId = "", firstId = "", lastId = ""] = ids;
      const notes = hiddenConversationView(notesId, "a note", "2026-11-01T00:00:00.000Z");
      if (notes.conversation === null) throw new Error("No conversation");
      const last = hiddenConversationView(lastId, "old words", "2026-11-02T00:00:00.000Z");
      database.replaceChannels(
        engine,
        [
          channel(generalId, "general"),
          { ...notes, conversation: { ...notes.conversation, isNotes: true } },
          hiddenConversationView(firstId, "first", "2026-11-03T00:00:00.000Z"),
          last,
        ],
        [],
      );
      const moved = hiddenConversationView(
        lastId,
        "new words",
        "2026-11-04T00:00:00.000Z",
      ).conversation;
      if (moved === null) throw new Error("No conversation");
      const before = rowsWithPositions(file);
      database.saveConversation(engine, lastId, moved);
      const changed = rowsWithPositions(file).filter((row, index) => row !== before[index]);
      assert.lengthOf(changed, 1);
      // Another workspace's, or one the cache lacks: nothing.
      database.saveConversation(compilers, firstId, moved);
      database.saveConversation(engine, "20000000-0000-4000-8000-000000000099", moved);
      const listed = database.channels(engine);
      assert.deepStrictEqual(
        listed.map((view) => view.id),
        [generalId, notesId, lastId, firstId],
      );
      assert.deepStrictEqual(previews(listed), [undefined, "a note", "new words", "first"]);
      database.close();
    }),
  );

  it.effect(
    "takes previews past Keep messages off the disk, listed and hidden, and keeps the newer ones",
    () =>
      Effect.sync(() => {
        const folder = makeCacheFolder();
        const database = openCacheDatabase(prepareCacheFile(folder, cacheFileName(ada)));
        database.replaceWorkspaces([
          { ...workspace(engine, "Analytical Engine"), messageRetention: "30d" },
        ]);
        const listedId = "20000000-0000-4000-8000-000000000010";
        const freshListedId = "20000000-0000-4000-8000-000000000011";
        const freshHiddenId = "20000000-0000-4000-8000-000000000012";
        const old = "2026-09-01T00:00:00.000Z";
        const fresh = "2026-11-05T00:00:00.000Z";
        const nowMillis = Date.parse("2026-11-10T00:00:00.000Z");
        const positionBelow = (keep: RetentionChoice) => retentionPositionBelow(keep, nowMillis);
        database.replaceChannels(
          engine,
          [
            hiddenConversationView(freshListedId, "fresh listed words", fresh),
            hiddenConversationView(listedId, "expired listed words", old),
          ],
          [
            hiddenConversationView(hiddenId, "expired hidden words", old),
            hiddenConversationView(freshHiddenId, "fresh hidden words", fresh),
          ],
        );
        database.takeTextOverwritten();

        // Read before the drop ran: the expired words never show, though
        // the disk still holds them.
        assert.deepStrictEqual(previews(database.channels(engine, positionBelow)), [
          "fresh listed words",
          undefined,
        ]);
        assert.deepStrictEqual(previews(database.hiddenConversations(engine, positionBelow)), [
          undefined,
          "fresh hidden words",
        ]);
        assert.deepStrictEqual(previews(database.channels(engine)), [
          "fresh listed words",
          "expired listed words",
        ]);

        database.dropRunsPastRetention(engine, positionBelow);
        // Their words are still in the write-ahead log: it is to be truncated.
        assert.isTrue(database.takeTextOverwritten());
        assert.deepStrictEqual(previews(database.channels(engine)), [
          "fresh listed words",
          undefined,
        ]);
        assert.deepStrictEqual(previews(database.hiddenConversations(engine)), [
          undefined,
          "fresh hidden words",
        ]);
        // The conversations themselves stay, with their newest entry.
        assert.deepStrictEqual(
          database.hiddenConversations(engine).map((view) => view.id),
          [hiddenId, freshHiddenId],
        );
        assert.strictEqual(database.channels(engine)[1]?.conversation?.lastEntryAt?.toJSON(), old);
        // Nothing left to take: no truncation asked for again.
        database.dropRunsPastRetention(engine, positionBelow);
        assert.isFalse(database.takeTextOverwritten());
        database.close();
      }),
  );

  it.effect("keeps every preview of a workspace that keeps messages forever", () =>
    Effect.sync(() => {
      const folder = makeCacheFolder();
      const database = openCacheDatabase(prepareCacheFile(folder, cacheFileName(ada)));
      database.replaceWorkspaces([workspace(engine, "Analytical Engine")]);
      const hidden = hiddenConversationView(hiddenId, "old words", "2020-01-01T00:00:00.000Z");
      database.replaceChannels(engine, [], [hidden]);
      database.takeTextOverwritten();
      const nowMillis = Date.parse("2026-11-10T00:00:00.000Z");
      const positionBelow = (keep: RetentionChoice) => retentionPositionBelow(keep, nowMillis);
      assert.deepStrictEqual(database.hiddenConversations(engine, positionBelow), [hidden]);
      database.dropRunsPastRetention(engine, positionBelow);
      assert.isFalse(database.takeTextOverwritten());
      assert.deepStrictEqual(database.hiddenConversations(engine), [hidden]);
      database.close();
    }),
  );

  it.effect(
    "leaves no expired preview in any file once the drop past Keep messages ran, and none shows meanwhile",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const listedMarker = "zq-expired-listed-preview-61201";
        const hiddenMarker = "zq-expired-hidden-preview-61202";
        const listedId = "20000000-0000-4000-8000-000000000010";
        const old = "2026-09-01T00:00:00.000Z";
        const nowMillis = Date.parse("2026-11-10T00:00:00.000Z");
        yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* cache.saveWorkspaces(ada, [
              { ...workspace(engine, "Analytical Engine"), messageRetention: "30d" },
            ]);
            yield* cache.saveChannels(
              ada,
              engine,
              [hiddenConversationView(listedId, listedMarker, old)],
              [hiddenId],
              [hiddenConversationView(hiddenId, hiddenMarker, old)],
            );
            const raw = rawFile(folder);
            raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
            raw.close();
            assert.isTrue(markerOnDisk(folder, listedMarker));
            assert.isTrue(markerOnDisk(folder, hiddenMarker));

            // Offline, past what the workspace keeps: no expired words show.
            yield* TestClock.setTime(nowMillis);
            const listed = yield* cache.channels(ada, engine);
            const hidden = yield* cache.hiddenConversations(ada, engine);
            assert.isUndefined(listed[0]?.conversation?.lastEntryPreview);
            assert.isUndefined(hidden[0]?.conversation?.lastEntryPreview);
            assert.deepStrictEqual(
              hidden.map((view) => view.id),
              [hiddenId],
            );

            yield* cache.dropRunsPastRetention(ada, engine, nowMillis);
            // The truncation's timer: the words leave the log too.
            yield* TestClock.adjust("1 second");
            assert.strictEqual(walSize(folder), 0);
            assert.isFalse(markerOnDisk(folder, listedMarker));
            assert.isFalse(markerOnDisk(folder, hiddenMarker));
          }),
        );
        assert.isFalse(markerOnDisk(folder, listedMarker));
        assert.isFalse(markerOnDisk(folder, hiddenMarker));
      }),
  );

  it.effect("keeps only the hidden conversations the server still says are reachable", () =>
    Effect.sync(() => {
      const folder = makeCacheFolder();
      const database = openCacheDatabase(prepareCacheFile(folder, cacheFileName(ada)));
      database.replaceWorkspaces([workspace(engine, "Analytical Engine")]);
      const hidden = hiddenConversationView(hiddenId, "see you", "2026-11-02T00:00:00.000Z");
      database.replaceChannels(engine, [channel(generalId, "general")], [hidden]);
      // Without the reachable ones, the hidden conversations stay.
      assert.isFalse(database.keepOnlyChannels(engine, [generalId]));
      assert.deepStrictEqual(database.hiddenConversations(engine), [hidden]);
      assert.isFalse(database.keepOnlyChannels(engine, [generalId], [hiddenId]));
      assert.deepStrictEqual(database.hiddenConversations(engine), [hidden]);
      assert.isTrue(database.keepOnlyChannels(engine, [generalId], []));
      assert.deepStrictEqual(database.hiddenConversations(engine), []);
      database.close();
    }),
  );

  it.effect("brings a file of layout 24 up with no hidden ones, keeping its list", () =>
    Effect.sync(() => {
      const folder = makeCacheFolder();
      const filePath = prepareCacheFile(folder, cacheFileName(ada));
      const before = openCacheDatabase(filePath);
      before.replaceWorkspaces([workspace(engine, "Analytical Engine")]);
      const listed = hiddenConversationView(hiddenId, "see you", "2026-11-02T00:00:00.000Z");
      before.replaceChannels(engine, [listed], []);
      before.close();
      toLayout24(filePath);

      const after = openCacheDatabase(filePath);
      assert.deepStrictEqual(
        after.channels(engine).map((entry) => entry.id),
        [hiddenId],
      );
      assert.deepStrictEqual(after.hiddenConversations(engine), []);
      after.close();
      const raw = new DatabaseSync(filePath);
      assert.strictEqual(
        raw.prepare("PRAGMA user_version").get()?.["user_version"],
        cacheLayoutVersion,
      );
      raw.close();
    }),
  );
});
