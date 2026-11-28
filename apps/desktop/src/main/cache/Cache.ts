import type { Channel, Message, WorkspaceView } from "@zeke/shared";
import { Clock, Context, Effect, Layer } from "effect";
import type { ChannelKey } from "../channelKey.ts";
import {
  type CacheDatabase,
  type CacheFailureKind,
  classifyCacheFailure,
  openCacheDatabase,
} from "./cacheDatabase.ts";
import {
  cacheFileExists,
  cacheFileName,
  deleteFilesMovedAside,
  discardUnusableCacheFile,
  moveCacheFileAside,
  moveCacheFilesAsideExcept,
  prepareCacheFile,
} from "./cacheFiles.ts";

/**
 * The local cache: what the server last answered each signed-in account
 * (workspaces, channels, messages and their authors), kept on this
 * computer so the window can show it at once, even offline, and the app
 * asks the server only for what it missed. One SQLite file per account,
 * per server (see `cacheFiles.ts` and `cacheDatabase.ts`).
 *
 * Who writes what, and who deletes it:
 *
 * - `Workspaces`, `Channels` and `Messages` save what the server answered
 *   them, and read it back to show before the server answers.
 * - `Accounts` deletes an account's file when the account signs out, when
 *   the server rejects its token, when its token answers for someone else,
 *   and, at start-up, for every account that is not saved with a token.
 *   An account whose file was deleted this run gets no new file until
 *   `Accounts` allows it at a new sign-in (`allowAccount`), so a late
 *   answer can never build the file of someone who signed out.
 * - `Workspaces` and `Channels` take a workspace's or a channel's rows
 *   away when the person leaves it or the server says it is gone for them;
 *   `Messages` does too, after an answer of the latest sequences, which
 *   lists every channel the person is in (`keepOnlyChannels`).
 *
 * Every call is synchronous underneath and small (see the benchmark in
 * `scripts/cache-benchmark.ts`). The one large job, deleting the messages
 * of runs that were dropped, runs in the background a chunk at a time
 * with a pause between chunks (`deleteDroppedRuns`), then truncates the
 * write-ahead log so what was deleted leaves every file (see
 * `openCacheDatabase`). A deleted account's file is moved aside at once,
 * and deleted in a background fiber.
 *
 * Nothing here fails. A failure is classified (`classifyCacheFailure`):
 *
 * - A file that is damaged, not a database, or of a layout this app cannot
 *   use is thrown away and built again (`discardUnusableCacheFile`, the
 *   one recovery seam); the next loads fill it. If even that fails, the
 *   account has no cache for the rest of the run: reads find nothing and
 *   writes do nothing, and the app works as it did without a cache.
 * - Anything else (busy, locked, a full disk, an input/output error)
 *   skips that one call and keeps the file, which nothing says is
 *   damaged; the next call tries again. It is logged at most once a
 *   minute per account, so a failing disk does not log every write.
 *
 * Logs are fixed sentences with at most SQLite's generic name for the
 * error (`errstr`), or the class of the error and a short system code
 * such as `ENOSPC`; never an id, a value, SQL or the error's message.
 */

export interface CacheSettings {
  /** The folder that holds the files: `cache` in the run's storage folder. */
  readonly folder: string;
}

/** An account's file as this run holds it. */
type Connection =
  | { readonly kind: "open"; readonly database: CacheDatabase }
  /** It could not be used, nor built again; the account has no cache until the app starts again. */
  | { readonly kind: "broken" };

/**
 * How often, at most, a failure that skips calls is logged per account, in
 * milliseconds: a full or failing disk fails every write, and a log line
 * per write would flood the log.
 */
const passingLogInterval = 60_000;

/** The pause between two chunks of deleting dropped messages, so other work runs between. */
const pauseBetweenChunks = "2 millis";

/**
 * A failure as a log line may name it: SQLite's generic name for the
 * error, which never holds a value; else the error's class, and its
 * system code when it is a short one such as `ENOSPC`.
 */
export const describeCacheError = (error: unknown) => {
  if (typeof error === "object" && error !== null && "errstr" in error) {
    return String(error.errstr);
  }
  const name = error instanceof Error ? error.name : "unknown error";
  const code =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return typeof code === "string" && /^E[A-Z0-9]{1,15}$/.test(code) ? `${name} ${code}` : name;
};

type Attempt<A> =
  { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: unknown };

const attempt = <A>(work: () => A): Attempt<A> => {
  try {
    return { ok: true, value: work() };
  } catch (error) {
    return { ok: false, error };
  }
};

/** What a call on an account's file reports, for `withFile` to log after it. */
interface Problems {
  /** Fixed sentences, logged as they are. */
  readonly lines: Array<string>;
  /** A failure that skipped the call and kept the file, if any. */
  passing: unknown;
}

/**
 * Throws the account's closed file away (`discardUnusableCacheFile`)
 * and builds a new one. Returns the connection to keep, or `undefined`
 * when building it failed for a passing reason, to try again next call.
 */
const rebuild = (
  folder: string,
  accountId: string,
  kind: Exclude<CacheFailureKind, "passing">,
  problems: Problems,
): Connection | undefined => {
  const fileName = cacheFileName(accountId);
  const built = attempt(() => {
    discardUnusableCacheFile(folder, fileName, kind);
    return openCacheDatabase(prepareCacheFile(folder, fileName));
  });
  if (built.ok) {
    return { kind: "open", database: built.value };
  }
  if (classifyCacheFailure(built.error) === "passing") {
    problems.passing = built.error;
    return undefined;
  }
  problems.lines.push(
    `The local cache could not be built (${describeCacheError(built.error)}); this account has none until Zeke starts again.`,
  );
  return { kind: "broken" };
};

/** The key of a workspace in `channelSaves`. */
const channelSavesKey = (accountId: string, workspaceId: string) => `${accountId} ${workspaceId}`;

const makeCache = ({ folder }: CacheSettings) =>
  Effect.gen(function* () {
    // The background deletions run in the layer's scope.
    const scope = yield* Effect.scope;
    const connections = new Map<string, Connection>();
    /** The accounts whose dropped messages are being deleted now. */
    const deleting = new Set<string>();
    /** The accounts whose file was deleted this run, until a new sign-in allows them again. */
    const forgotten = new Set<string>();
    /** When a passing failure was last logged, by account, for {@link passingLogInterval}. */
    const passingLogged = new Map<string, number>();
    /**
     * How many times each workspace's channel list was saved this run, by
     * `accountId workspaceId`: `keepOnlyChannels` acts only when no list
     * was saved since its request was sent.
     */
    const channelSaves = new Map<string, number>();

    /** Closes the account's file, if this run has it open, and forgets the connection. */
    const close = (accountId: string) => {
      const connection = connections.get(accountId);
      connections.delete(accountId);
      if (connection?.kind === "open") {
        attempt(() => connection.database.close());
      }
    };

    /**
     * The account's open file: the one this run holds, else the file on
     * disk opened (and rebuilt if it cannot be used), else a new file when
     * `create` allows it. `undefined` when there is nothing to use.
     */
    const connect = (
      accountId: string,
      create: boolean,
      problems: Problems,
    ): CacheDatabase | undefined => {
      const held = connections.get(accountId);
      if (held !== undefined) {
        return held.kind === "open" ? held.database : undefined;
      }
      const fileName = cacheFileName(accountId);
      // A read never creates a file, so an account that never saved
      // anything leaves none behind; and nothing creates one for an
      // account whose file was deleted this run.
      if (!cacheFileExists(folder, fileName) && (!create || forgotten.has(accountId))) {
        return undefined;
      }
      const opened = attempt(() => openCacheDatabase(prepareCacheFile(folder, fileName)));
      let connection: Connection | undefined;
      if (opened.ok) {
        connection = { kind: "open", database: opened.value };
      } else {
        const kind = classifyCacheFailure(opened.error);
        if (kind === "passing") {
          problems.passing = opened.error;
          return undefined;
        }
        problems.lines.push(
          `The local cache could not be opened (${describeCacheError(opened.error)}); it is built again.`,
        );
        connection = rebuild(folder, accountId, kind, problems);
      }
      if (connection === undefined) {
        return undefined;
      }
      connections.set(accountId, connection);
      return connection.kind === "open" ? connection.database : undefined;
    };

    /**
     * Runs `work` on the account's file and logs what went wrong, if
     * anything; `fallback` is the answer when there is no file to use or
     * the call failed. Only a write that may start the file passes
     * `create: true`.
     */
    const withFile = <A>(
      accountId: string,
      options: { readonly create: boolean; readonly fallback: A },
      work: (database: CacheDatabase) => A,
    ): Effect.Effect<A> =>
      Effect.gen(function* () {
        const problems: Problems = { lines: [], passing: undefined };
        const result = yield* Effect.sync((): A => {
          const database = connect(accountId, options.create, problems);
          if (database === undefined) {
            return options.fallback;
          }
          const done = attempt(() => work(database));
          if (done.ok) {
            return done.value;
          }
          const kind = classifyCacheFailure(done.error);
          if (kind === "passing") {
            problems.passing = done.error;
            return options.fallback;
          }
          // A damaged file, or one changed under the app: start again from
          // an empty file.
          problems.lines.push(
            `The local cache failed (${describeCacheError(done.error)}); it is built again.`,
          );
          close(accountId);
          const rebuilt = rebuild(folder, accountId, kind, problems);
          if (rebuilt !== undefined) {
            connections.set(accountId, rebuilt);
          }
          return options.fallback;
        });
        if (problems.passing !== undefined) {
          const now = yield* Clock.currentTimeMillis;
          const last = passingLogged.get(accountId);
          if (last === undefined || now - last >= passingLogInterval) {
            passingLogged.set(accountId, now);
            problems.lines.push(
              `The local cache skipped a call (${describeCacheError(problems.passing)}); it keeps the file and tries again.`,
            );
          }
        }
        for (const line of problems.lines) {
          yield* Effect.logWarning(line);
        }
        return result;
      });

    /**
     * Deletes the messages of the account's dropped runs, a chunk at a
     * time, pausing between chunks so the main process stays responsive,
     * then truncates the write-ahead log, so the deleted text is in none
     * of the files. One such job per account; it stops when nothing is
     * left, or when the file is gone. It leaves `deleting` in the same
     * step that finds nothing left, so a run dropped right after starts a
     * new job.
     */
    const deleteDroppedRuns = (accountId: string) =>
      Effect.gen(function* () {
        let more = true;
        while (more) {
          more = yield* withFile(accountId, { create: false, fallback: false }, (database) => {
            if (database.deleteDroppedChunk()) {
              return true;
            }
            deleting.delete(accountId);
            database.checkpoint();
            return false;
          });
          if (more) {
            yield* Effect.sleep(pauseBetweenChunks);
          }
        }
      }).pipe(Effect.ensuring(Effect.sync(() => deleting.delete(accountId))));

    /** Starts {@link deleteDroppedRuns} for the account, unless it runs already or nothing waits. */
    const startDeletingIfDropped = (accountId: string) =>
      Effect.gen(function* () {
        if (deleting.has(accountId)) {
          return;
        }
        const waiting = yield* withFile(accountId, { create: false, fallback: false }, (database) =>
          database.hasDroppedRuns(),
        );
        if (waiting) {
          deleting.add(accountId);
          yield* Effect.forkIn(deleteDroppedRuns(accountId), scope);
        }
      });

    /**
     * A write on the account's file, then the deletion of whatever it
     * dropped. `work` returns whether it removed rows: when nothing waits
     * to be deleted after it, the write-ahead log is truncated at once, so
     * what it removed (a workspace's or a channel's name) leaves the
     * files; otherwise the deletion job does that when it ends.
     */
    const write = (
      accountId: string,
      create: boolean,
      work: (database: CacheDatabase) => boolean,
    ) =>
      withFile(accountId, { create, fallback: undefined }, (database) => {
        if (work(database) && !database.hasDroppedRuns()) {
          database.checkpoint();
        }
      }).pipe(Effect.andThen(startDeletingIfDropped(accountId)));

    /** Moves files aside with `move` now, and deletes them in a background fiber. */
    const deleteFiles = (what: string, move: () => void) =>
      Effect.gen(function* () {
        const moved = attempt(move);
        if (!moved.ok) {
          yield* Effect.logWarning(
            `The local cache could not delete ${what} (${describeCacheError(moved.error)}).`,
          );
        }
        // Anything left over (the app quit first) is deleted by the next
        // start's `keepOnlyAccounts`, which deletes every file moved aside.
        yield* Effect.forkIn(
          Effect.tryPromise(() => deleteFilesMovedAside(folder)).pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                `The local cache could not delete ${what} (${describeCacheError(error.cause)}).`,
              ),
            ),
          ),
          scope,
        );
      });

    const read = { create: false } as const;

    return Cache.of({
      workspaces: (accountId) =>
        withFile(accountId, { ...read, fallback: [] }, (database) => database.workspaces()),
      saveWorkspaces: (accountId, workspaces) =>
        write(accountId, true, (database) => database.replaceWorkspaces(workspaces)),
      channels: (accountId, workspaceId) =>
        withFile(accountId, { ...read, fallback: [] }, (database) =>
          database.channels(workspaceId),
        ),
      saveChannels: (accountId, workspaceId, channels) =>
        Effect.gen(function* () {
          const key = channelSavesKey(accountId, workspaceId);
          channelSaves.set(key, (channelSaves.get(key) ?? 0) + 1);
          yield* write(accountId, false, (database) =>
            database.replaceChannels(workspaceId, channels),
          );
        }),
      channelSaves: (accountId, workspaceId) =>
        Effect.sync(() => channelSaves.get(channelSavesKey(accountId, workspaceId)) ?? 0),
      keepOnlyChannels: (accountId, workspaceId, channelIds, savesBefore) =>
        Effect.gen(function* () {
          // A list saved since the request went out can be newer than its
          // answer (a channel just joined), so the answer gives way to it.
          if ((channelSaves.get(channelSavesKey(accountId, workspaceId)) ?? 0) !== savesBefore) {
            return;
          }
          yield* write(accountId, false, (database) =>
            database.keepOnlyChannels(workspaceId, channelIds),
          );
        }),
      newestMessages: (key, limit) =>
        withFile(key.accountId, { ...read, fallback: [] }, (database) =>
          database.newestMessages(key.workspaceId, key.channelId, limit),
        ),
      messagesBefore: (key, before, limit) =>
        withFile(key.accountId, { ...read, fallback: [] }, (database) =>
          database.messagesBefore(key.workspaceId, key.channelId, before, limit),
        ),
      saveMessages: (key, messages) =>
        write(
          key.accountId,
          false,
          (database) =>
            database.saveMessages(key.workspaceId, key.channelId, messages) === "replaced",
        ),
      saveSentMessage: (key, message) =>
        write(key.accountId, false, (database) => {
          database.saveMessages(key.workspaceId, key.channelId, [message], { keepRun: true });
          return false;
        }),
      forgetChannel: (key) =>
        write(key.accountId, false, (database) =>
          database.forgetChannel(key.workspaceId, key.channelId),
        ),
      forgetWorkspace: (accountId, workspaceId) =>
        write(accountId, false, (database) => database.forgetWorkspace(workspaceId)),
      forgetAccount: (accountId) =>
        deleteFiles("an account's file", () => {
          forgotten.add(accountId);
          close(accountId);
          moveCacheFileAside(folder, cacheFileName(accountId));
        }),
      allowAccount: (accountId) =>
        Effect.sync(() => {
          forgotten.delete(accountId);
        }),
      keepOnlyAccounts: (accountIds) =>
        deleteFiles("the files of accounts that are not saved", () => {
          const keep = new Set(accountIds);
          // Deleting the entry being visited is safe while iterating a Map.
          for (const accountId of connections.keys()) {
            if (!keep.has(accountId)) {
              close(accountId);
            }
          }
          moveCacheFilesAsideExcept(folder, new Set(accountIds.map(cacheFileName)));
        }),
      startDeletingDropped: (accountIds) =>
        Effect.forEach(accountIds, startDeletingIfDropped, { discard: true }),
    });
  });

export class Cache extends Context.Service<
  Cache,
  {
    /** The account's workspaces as last saved, in the server's order; empty for none. */
    workspaces(accountId: string): Effect.Effect<ReadonlyArray<WorkspaceView>>;
    /**
     * Makes the account's workspaces a list the server just answered. A
     * workspace no longer in it loses its channels and messages. The one
     * write that creates the account's file, except for an account whose
     * file was deleted this run and not allowed again (`allowAccount`).
     */
    saveWorkspaces(
      accountId: string,
      workspaces: ReadonlyArray<WorkspaceView>,
    ): Effect.Effect<void>;
    /** The person's channels in the workspace as last saved, in the server's order. */
    channels(accountId: string, workspaceId: string): Effect.Effect<ReadonlyArray<Channel>>;
    /**
     * Makes the workspace's channels a list the server just answered; a
     * channel no longer in it loses its messages. Only for a workspace in
     * the saved list, so nothing a clean-up removed comes back.
     */
    saveChannels(
      accountId: string,
      workspaceId: string,
      channels: ReadonlyArray<Channel>,
    ): Effect.Effect<void>;
    /**
     * How many times the workspace's channel list was saved this run: read
     * it before a request whose answer is passed to `keepOnlyChannels`.
     */
    channelSaves(accountId: string, workspaceId: string): Effect.Effect<number>;
    /**
     * The server answered that, in the workspace, the person is in exactly
     * the channels `channelIds` names (the latest sequences): every other
     * cached channel goes, with its messages. Nothing happens when the
     * workspace's channel list was saved since `savesBefore` was read
     * (`channelSaves`), since that list may be newer than this answer.
     */
    keepOnlyChannels(
      accountId: string,
      workspaceId: string,
      channelIds: ReadonlyArray<string>,
      savesBefore: number,
    ): Effect.Effect<void>;
    /** The newest `limit` saved messages of the channel, oldest first. */
    newestMessages(key: ChannelKey, limit: number): Effect.Effect<ReadonlyArray<Message>>;
    /**
     * The `limit` saved messages just before sequence `before`, oldest
     * first, with no gap among them. The caller checks they reach `before`.
     */
    messagesBefore(
      key: ChannelKey,
      before: number,
      limit: number,
    ): Effect.Effect<ReadonlyArray<Message>>;
    /**
     * Adds messages the server answered for the channel, by the rule of
     * `messageRuns.ts`. Only for a channel in the saved list: a channel the
     * person only views is not kept.
     */
    saveMessages(key: ChannelKey, messages: ReadonlyArray<Message>): Effect.Effect<void>;
    /**
     * Adds the message the server answered to a send, like `saveMessages`,
     * except that it never replaces the channel's cached history: when it
     * would leave a gap after it (others posted meanwhile), it is left
     * out, and the next catch-up brings it with the rest.
     */
    saveSentMessage(key: ChannelKey, message: Message): Effect.Effect<void>;
    /** Takes a channel and its messages away: the person left it, or it is gone for them. */
    forgetChannel(key: ChannelKey): Effect.Effect<void>;
    /** Takes a workspace, its channels and their messages away, likewise. */
    forgetWorkspace(accountId: string, workspaceId: string): Effect.Effect<void>;
    /**
     * Deletes the account's file, and creates none for it again until
     * `allowAccount`.
     */
    forgetAccount(accountId: string): Effect.Effect<void>;
    /** The account signed in again: its file may be created again. */
    allowAccount(accountId: string): Effect.Effect<void>;
    /** Deletes the files of every account but these. */
    keepOnlyAccounts(accountIds: ReadonlyArray<string>): Effect.Effect<void>;
    /**
     * Finishes, in the background, deleting what an earlier run dropped
     * and did not delete before it quit. For start-up.
     */
    startDeletingDropped(accountIds: ReadonlyArray<string>): Effect.Effect<void>;
  }
>()("@zeke/desktop/Cache") {
  /** The cache in `settings.folder`. */
  static readonly layer = (settings: CacheSettings) => Layer.effect(Cache, makeCache(settings));

  /**
   * No cache: reads find nothing and writes do nothing, so the app works
   * from the server alone. For tests that are not about the cache.
   */
  static readonly disabled = Layer.succeed(
    Cache,
    Cache.of({
      workspaces: () => Effect.succeed([]),
      saveWorkspaces: () => Effect.void,
      channels: () => Effect.succeed([]),
      saveChannels: () => Effect.void,
      channelSaves: () => Effect.succeed(0),
      keepOnlyChannels: () => Effect.void,
      newestMessages: () => Effect.succeed([]),
      messagesBefore: () => Effect.succeed([]),
      saveMessages: () => Effect.void,
      saveSentMessage: () => Effect.void,
      forgetChannel: () => Effect.void,
      forgetWorkspace: () => Effect.void,
      forgetAccount: () => Effect.void,
      allowAccount: () => Effect.void,
      keepOnlyAccounts: () => Effect.void,
      startDeletingDropped: () => Effect.void,
    }),
  );
}
