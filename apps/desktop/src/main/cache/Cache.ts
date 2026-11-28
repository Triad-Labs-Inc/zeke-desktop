import type { Channel, Message, WorkspaceView } from "@zeke/shared";
import { Context, Effect, Layer } from "effect";
import { existsSync } from "node:fs";
import path from "node:path";
import type { ChannelKey } from "../channels/channelLists.ts";
import { type CacheDatabase, openCacheDatabase } from "./cacheDatabase.ts";
import {
  cacheFileName,
  deleteCacheFile,
  deleteFilesMovedAside,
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
 * - `Workspaces` and `Channels` take a workspace's or a channel's rows
 *   away when the person leaves it or the server says it is gone for them.
 *
 * Every call is synchronous underneath and small (see the benchmark in
 * `scripts/cache-benchmark.ts`). The one large job, deleting the messages
 * of runs that were dropped, runs in the background a chunk at a time
 * with a pause between chunks (`deleteDroppedRuns`), and a deleted
 * account's file is moved aside at once and deleted without blocking.
 *
 * Nothing here fails. A file that cannot be opened, is not a SQLite
 * database, or has a layout this app does not know is deleted and built
 * again (the next loads fill it); a statement that fails does the same.
 * If even that fails, the account has no cache for the rest of the run:
 * reads find nothing and writes do nothing, and the app works as it did
 * without a cache.
 *
 * Logs are fixed sentences with at most SQLite's generic name for the
 * error (`errstr`), never an id, a value, SQL or the error's message.
 */

export interface CacheSettings {
  /** The folder that holds the files: `cache` in the run's storage folder. */
  readonly folder: string;
}

/** An account's file as this run holds it. */
type Connection =
  | { readonly kind: "open"; readonly database: CacheDatabase }
  /** It failed twice this run; the account has no cache until the app starts again. */
  | { readonly kind: "broken" };

/** The pause between two chunks of deleting dropped messages, so other work runs between. */
const pauseBetweenChunks = "2 millis";

/** SQLite's generic name for an error, which never holds a value; else the error's class. */
const describeCacheError = (error: unknown) => {
  if (typeof error === "object" && error !== null && "errstr" in error) {
    return String(error.errstr);
  }
  return error instanceof Error ? error.name : "unknown error";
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

/** Opens the account's file, deleting it and trying once more when it will not open. */
const openAccountFile = (
  folder: string,
  accountId: string,
): { connection: Connection; problems: Array<string> } => {
  const fileName = cacheFileName(accountId);
  const problems: Array<string> = [];
  const first = attempt(() => openCacheDatabase(prepareCacheFile(folder, fileName)));
  if (first.ok) {
    return { connection: { kind: "open", database: first.value }, problems };
  }
  problems.push(
    `The local cache could not be opened (${describeCacheError(first.error)}); it is built again.`,
  );
  const second = attempt(() => {
    deleteCacheFile(folder, fileName);
    return openCacheDatabase(prepareCacheFile(folder, fileName));
  });
  if (second.ok) {
    return { connection: { kind: "open", database: second.value }, problems };
  }
  problems.push(
    `The local cache could not be built (${describeCacheError(second.error)}); this account has none until Zeke starts again.`,
  );
  return { connection: { kind: "broken" }, problems };
};

/** Moves files aside with `move`, then deletes them without blocking, logging a failure. */
const deleteFiles = (folder: string, what: string, move: () => void) =>
  Effect.gen(function* () {
    const moved = yield* Effect.sync(() => attempt(move));
    const deleted = yield* Effect.promise(() =>
      deleteFilesMovedAside(folder).then(
        () => undefined,
        (error: unknown) => error,
      ),
    );
    const error = moved.ok ? deleted : moved.error;
    if (error !== undefined) {
      yield* Effect.logWarning(
        `The local cache could not delete ${what} (${describeCacheError(error)}).`,
      );
    }
  });

const makeCache = ({ folder }: CacheSettings) =>
  Effect.gen(function* () {
    // The background deletions run in the layer's scope.
    const scope = yield* Effect.scope;
    const connections = new Map<string, Connection>();
    /** The accounts whose dropped messages are being deleted now. */
    const deleting = new Set<string>();

    /** Closes the account's file, if this run has it open, and forgets the connection. */
    const close = (accountId: string) => {
      const connection = connections.get(accountId);
      connections.delete(accountId);
      if (connection?.kind === "open") {
        attempt(() => connection.database.close());
      }
    };

    /**
     * Runs `work` on the account's file and logs what went wrong, if
     * anything; `fallback` is the answer when there is no file to use. A
     * read never creates a file (`create: false`), so an account that never
     * saved anything leaves none behind.
     */
    const withFile = <A>(
      accountId: string,
      options: { readonly create: boolean; readonly fallback: A },
      work: (database: CacheDatabase) => A,
    ): Effect.Effect<A> =>
      Effect.gen(function* () {
        const problems: Array<string> = [];
        const result = yield* Effect.sync((): A => {
          let connection = connections.get(accountId);
          if (connection === undefined) {
            if (!options.create && !existsSync(path.join(folder, cacheFileName(accountId)))) {
              return options.fallback;
            }
            const opened = openAccountFile(folder, accountId);
            problems.push(...opened.problems);
            connection = opened.connection;
            connections.set(accountId, connection);
          }
          if (connection.kind === "broken") {
            return options.fallback;
          }
          const done = attempt(() => work(connection.database));
          if (done.ok) {
            return done.value;
          }
          // A statement that fails means a damaged file, or a disk that
          // refuses it: start again from an empty file.
          problems.push(
            `The local cache failed (${describeCacheError(done.error)}); it is built again.`,
          );
          close(accountId);
          const deleted = attempt(() => deleteCacheFile(folder, cacheFileName(accountId)));
          if (!deleted.ok) {
            connections.set(accountId, { kind: "broken" });
            problems.push(
              "The local cache could not be deleted; this account has none until Zeke starts again.",
            );
            return options.fallback;
          }
          const reopened = openAccountFile(folder, accountId);
          problems.push(...reopened.problems);
          connections.set(accountId, reopened.connection);
          return options.fallback;
        });
        for (const problem of problems) {
          yield* Effect.logWarning(problem);
        }
        return result;
      });

    /**
     * Deletes the messages of the account's dropped runs, a chunk at a
     * time, pausing between chunks so the main process stays responsive.
     * One such job per account; it stops when nothing is left, or when the
     * file is gone.
     */
    const deleteDroppedRuns = (accountId: string) =>
      Effect.gen(function* () {
        let more = true;
        while (more) {
          more = yield* withFile(accountId, { create: false, fallback: false }, (database) =>
            database.deleteDroppedChunk(),
          );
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

    /** A write on the account's file, then the deletion of whatever it dropped. */
    const write = (
      accountId: string,
      create: boolean,
      work: (database: CacheDatabase) => unknown,
    ) =>
      withFile(accountId, { create, fallback: undefined }, (database) => {
        work(database);
      }).pipe(Effect.andThen(startDeletingIfDropped(accountId)));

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
        write(accountId, false, (database) => database.replaceChannels(workspaceId, channels)),
      newestMessages: (key, limit) =>
        withFile(key.accountId, { ...read, fallback: [] }, (database) =>
          database.newestMessages(key.workspaceId, key.channelId, limit),
        ),
      messagesBefore: (key, before, limit) =>
        withFile(key.accountId, { ...read, fallback: [] }, (database) =>
          database.messagesBefore(key.workspaceId, key.channelId, before, limit),
        ),
      saveMessages: (key, messages) =>
        write(key.accountId, false, (database) =>
          database.saveMessages(key.workspaceId, key.channelId, messages),
        ),
      forgetChannel: (key) =>
        write(key.accountId, false, (database) =>
          database.forgetChannel(key.workspaceId, key.channelId),
        ),
      forgetWorkspace: (accountId, workspaceId) =>
        write(accountId, false, (database) => database.forgetWorkspace(workspaceId)),
      forgetAccount: (accountId) =>
        deleteFiles(folder, "an account's file", () => {
          close(accountId);
          moveCacheFileAside(folder, cacheFileName(accountId));
        }),
      keepOnlyAccounts: (accountIds) =>
        deleteFiles(folder, "the files of accounts that are not saved", () => {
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
     * Replaces the account's workspaces with a list the server just
     * answered. A workspace no longer in it loses its channels and messages.
     * The one write that creates the account's file.
     */
    saveWorkspaces(
      accountId: string,
      workspaces: ReadonlyArray<WorkspaceView>,
    ): Effect.Effect<void>;
    /** The person's channels in the workspace as last saved, in the server's order. */
    channels(accountId: string, workspaceId: string): Effect.Effect<ReadonlyArray<Channel>>;
    /**
     * Replaces the workspace's channels with a list the server just
     * answered; a channel no longer in it loses its messages. Only for a
     * workspace in the saved list, so nothing a clean-up removed comes back.
     */
    saveChannels(
      accountId: string,
      workspaceId: string,
      channels: ReadonlyArray<Channel>,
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
    /** Takes a channel and its messages away: the person left it, or it is gone for them. */
    forgetChannel(key: ChannelKey): Effect.Effect<void>;
    /** Takes a workspace, its channels and their messages away, likewise. */
    forgetWorkspace(accountId: string, workspaceId: string): Effect.Effect<void>;
    /** Deletes the account's file. */
    forgetAccount(accountId: string): Effect.Effect<void>;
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
      newestMessages: () => Effect.succeed([]),
      messagesBefore: () => Effect.succeed([]),
      saveMessages: () => Effect.void,
      forgetChannel: () => Effect.void,
      forgetWorkspace: () => Effect.void,
      forgetAccount: () => Effect.void,
      keepOnlyAccounts: () => Effect.void,
      startDeletingDropped: () => Effect.void,
    }),
  );
}
