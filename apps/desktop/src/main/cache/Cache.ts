import type { Channel, Message, WorkspaceView } from "@zeke/shared";
import { Clock, Context, Effect, Layer } from "effect";
import path from "node:path";
import type { ChannelKey } from "../channelKey.ts";
import {
  type CacheDatabase,
  type CacheFailureKind,
  classifyCacheFailure,
  openCacheDatabase,
  readUnsentFrom,
} from "./cacheDatabase.ts";
import {
  cacheFileExists,
  cacheFileName,
  deleteFilesMovedAside,
  deleteKeptCacheFile,
  discardUnusableCacheFile,
  keptCacheFileExists,
  keptCacheFileName,
  moveAccountFilesAside,
  moveCacheFilesAsideExcept,
  prepareCacheFile,
} from "./cacheFiles.ts";
import {
  mergeQueues,
  type UnsentMessage,
  type UnsentProblem,
  type UnsentStatus,
  withoutUnsent,
  withStatus,
  withUnsent,
} from "./unsentMessages.ts";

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
 * and deleted in a background fiber; a move that fails is tried again on
 * a timer, and the file is never opened meanwhile.
 *
 * Nothing here fails. A failure is classified (`classifyCacheFailure`):
 *
 * - A file that is damaged, not a database, or of a layout this app cannot
 *   use is thrown away and built again (`discardUnusableCacheFile`, the
 *   one recovery seam); the next loads fill it. If building it fails for
 *   good, the account has no cache for the rest of the run: reads find
 *   nothing and writes do nothing, and the app works as it did without a
 *   cache. If it fails for a passing reason (the old file could not be
 *   deleted), nothing is tried again for a minute, so a call does not
 *   reopen, fail and log every time.
 * - Anything else (busy, locked, a full disk, an input/output error)
 *   skips that one call and keeps the file, which nothing says is
 *   damaged; the next call tries again. It is logged at most once a
 *   minute per account, so a failing disk does not log every write.
 *
 * A removal (`forgetChannel`, `forgetWorkspace`, `keepOnlyChannels`, and
 * what a saved workspace or channel list leaves out) is not skipped like
 * that: it takes away what the person may no longer
 * read. One that cannot be done yet is remembered for the run
 * (`PendingRemovals`): reads leave out what it names, every call on the
 * account's file tries it again first, and a timer tries it again, with a
 * growing pause, until it is done. So is a truncation of the write-ahead
 * log that another connection held up (see `checkpoint`).
 *
 * The send queue (`unsentMessages.ts`) is the one thing here that only
 * this computer has, so it is kept differently:
 *
 * - Each account's queue is held in memory for the run, read from the file
 *   once (the first call on the file), and every change is written through
 *   to the file. A write that fails leaves the queue marked `queueDirty`:
 *   the whole queue is written again at the next call, or by the timer of
 *   the pending removals. While the account has no usable file, the queue
 *   lives in memory only, so sending still works for the run.
 * - No removal of server copies touches it: a channel or a workspace found
 *   gone keeps its unsent messages (`Messages` marks them "not sent").
 *   Only `deleteUnsent` (sent, or deleted by the person), `deleteUnsentOf`
 *   (the person left), the saved messages the server answered
 *   (`saveMessages`, `saveSentMessage`) and deleting the account's file
 *   (`forgetAccount`, `keepOnlyAccounts`) take messages out.
 * - A file that cannot be used is moved aside and kept
 *   (`discardUnusableCacheFile`), never deleted: the queue in memory is
 *   written into the new file, or, when it was never read, the kept file's
 *   queue is carried over (`rescueKeptQueue`), and the kept file deleted
 *   once that worked. A kept file is also tried at the first open of the
 *   account's file in a run, which is how a newer app reads back the queue
 *   of a file an older one kept after a downgrade. The older app never
 *   reads, changes or deletes a newer layout's file.
 *
 * Logs are fixed sentences with at most SQLite's generic name for the
 * error (`errstr`), or the class of the error and a short system code
 * such as `ENOSPC`; never an id, a value, SQL or the error's message.
 */

export interface CacheSettings {
  /** The folder that holds the files: `cache` in the run's storage folder. */
  readonly folder: string;
  /**
   * For tests only: the most pages a file may grow to, to fill it as a
   * full disk would (see `openCacheDatabase`). The app leaves it unset.
   */
  readonly maxPageCount?: number | undefined;
}

/** An account's file as this run holds it. */
type Connection =
  | { readonly kind: "open"; readonly database: CacheDatabase }
  /** It could not be used, nor built again; the account has no cache until the app starts again. */
  | { readonly kind: "broken" }
  /**
   * It could not be used, and building it again failed for a passing
   * reason: nothing is tried until `until` (milliseconds of the clock).
   */
  | { readonly kind: "paused"; readonly until: number };

/**
 * How often, at most, a failure that skips calls is logged per account, in
 * milliseconds: a full or failing disk fails every write, and a log line
 * per write would flood the log. Also how long a file that could not be
 * built again waits before the next try.
 */
const passingLogInterval = 60_000;

/** The pause between two chunks of deleting dropped messages, so other work runs between. */
const pauseBetweenChunks = "2 millis";

/**
 * The pauses, in milliseconds, before the timer tries a pending removal
 * again: the first, doubled after each failed try up to the last.
 */
const firstRetryPause = 500;
const longestRetryPause = 60_000;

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
  /** A kept file was moved aside to be deleted: delete it in the background. */
  movedAside: boolean;
}

/**
 * The send queues in memory, one per account, and a number that grows with
 * every change, so `Messages` can tell when one changed through another
 * service (a channel or workspace the person left, an account forgotten).
 * Shared by the real cache and `Cache.disabled`.
 */
const makeQueueMemory = () => {
  const queues = new Map<string, ReadonlyArray<UnsentMessage>>();
  let revision = 0;
  const queueOf = (accountId: string): ReadonlyArray<UnsentMessage> => queues.get(accountId) ?? [];
  const setQueue = (accountId: string, queue: ReadonlyArray<UnsentMessage>) => {
    if (queue === queueOf(accountId)) {
      return;
    }
    revision += 1;
    if (queue.length === 0) {
      queues.delete(accountId);
    } else {
      queues.set(accountId, queue);
    }
  };
  return {
    queueOf,
    setQueue,
    forget: (accountId: string) => setQueue(accountId, []),
    all: (): ReadonlyArray<UnsentMessage> => [...queues.values()].flat(),
    accounts: () => [...queues.keys()],
    revision: () => revision,
  };
};

/** The ids of `messages` that `accountId` wrote: those whose queued copy is saved now. */
const ownClientIds = (accountId: string, channelId: string, messages: ReadonlyArray<Message>) =>
  new Set(
    messages
      .filter((message) => message.channelId === channelId && message.author?.userId === accountId)
      .map((message) => message.clientMessageId),
  );

/**
 * Removals of one account that could not be done yet, kept in memory for
 * the run (see `Cache` above). Each entry leaves only once its own
 * transaction has committed, or once the whole file is gone.
 *
 * What survives a restart: nothing here is written down, since the disk
 * that failed the removal would likely fail that write too. If the disk
 * stays broken until the app quits, the rows are still in the file at the
 * next start and can show again offline until the first load from the
 * server replaces them, or a removal there succeeds. That is accepted:
 * they are what the server showed this same person, on their own
 * computer, and the window treats the cache as a copy the server corrects.
 */
interface PendingRemovals {
  /**
   * The only workspaces to keep: the server's latest list, noted by
   * `saveWorkspaces` before it writes, so a list save that is skipped
   * still takes away what the list leaves out.
   */
  keepOnlyWorkspaces: ReadonlySet<string> | undefined;
  readonly workspaces: Set<string>;
  /** Channels to take away, by workspace. */
  readonly channels: Map<string, Set<string>>;
  /**
   * The only channels to keep, by workspace: from `keepOnlyChannels`, and
   * noted by `saveChannels` before it writes, as for the workspaces.
   */
  readonly keepOnly: Map<string, ReadonlySet<string>>;
  /** Removed rows may still be in the write-ahead log: truncate it. */
  checkpoint: boolean;
}

/** The key of a workspace in `channelSaves`. */
const channelSavesKey = (accountId: string, workspaceId: string) => `${accountId} ${workspaceId}`;

const makeCache = ({ folder, maxPageCount }: CacheSettings) =>
  Effect.gen(function* () {
    // The background deletions and retries run in the layer's scope.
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
    /** Removals not done yet, by account. */
    const pending = new Map<string, PendingRemovals>();
    /** The accounts whose pending removals a timer is trying again. */
    const retrying = new Set<string>();
    /** The forgotten accounts whose file could not be moved aside yet: a timer tries again. */
    const unmoved = new Set<string>();
    /** Of those, the ones a new sign-in allowed meanwhile: allowed once their old file is moved. */
    const allowWhenMoved = new Set<string>();
    /** The accounts whose file a timer is trying to move aside. */
    const retryingMove = new Set<string>();
    /** The send queues in memory (see `Cache` above). */
    const memory = makeQueueMemory();
    /** The accounts whose file's queue was read into `memory` this run, or that have no file to read. */
    const queueLoaded = new Set<string>();
    /** The accounts whose file may hold another queue than `memory`: written whole at the next chance. */
    const queueDirty = new Set<string>();

    const pendingOf = (accountId: string): PendingRemovals => {
      const known = pending.get(accountId);
      if (known !== undefined) {
        return known;
      }
      const created: PendingRemovals = {
        keepOnlyWorkspaces: undefined,
        workspaces: new Set(),
        channels: new Map(),
        keepOnly: new Map(),
        checkpoint: false,
      };
      pending.set(accountId, created);
      return created;
    };

    /**
     * Whether the account's queue waits to be written whole: only while
     * the account may have a file (not forgotten, not broken for the run).
     */
    const queueWaits = (accountId: string) =>
      queueDirty.has(accountId) &&
      !forgotten.has(accountId) &&
      connections.get(accountId)?.kind !== "broken";

    const hasPending = (accountId: string) => {
      const removals = pending.get(accountId);
      return (
        queueWaits(accountId) ||
        (removals !== undefined &&
          (removals.keepOnlyWorkspaces !== undefined ||
            removals.workspaces.size > 0 ||
            removals.channels.size > 0 ||
            removals.keepOnly.size > 0 ||
            removals.checkpoint))
      );
    };

    /**
     * Reads the file's queue into memory the first time, merged with what
     * this run queued meanwhile (`mergeQueues`); then writes the whole
     * queue when the file may differ (`queueDirty`). Throws when the file
     * fails; the queue in memory stays as it was.
     */
    const prepareQueue = (accountId: string, database: CacheDatabase) => {
      if (!queueLoaded.has(accountId)) {
        const inMemory = memory.queueOf(accountId);
        memory.setQueue(accountId, mergeQueues(database.unsentMessages(accountId), inMemory));
        queueLoaded.add(accountId);
        if (inMemory.length > 0) {
          // Queued while the file could not be read: not in it yet.
          queueDirty.add(accountId);
        }
      }
      if (queueDirty.has(accountId)) {
        database.replaceUnsent(memory.queueOf(accountId));
        queueDirty.delete(accountId);
      }
    };

    /**
     * Carries the queue of the account's kept file (`discardUnusableCacheFile`)
     * over into `database`, its new or current file, then moves the kept
     * file aside to be deleted. Its messages were written before those
     * now in the file, so they go first. Nothing happens when there is no
     * kept file; when it cannot be read (damaged, or a newer app's layout,
     * which this app must not change), it is kept for a later try.
     */
    const rescueKeptQueue = (accountId: string, database: CacheDatabase, problems: Problems) => {
      const fileName = cacheFileName(accountId);
      if (!keptCacheFileExists(folder, fileName)) {
        return;
      }
      const read = attempt(() =>
        readUnsentFrom(path.join(folder, keptCacheFileName(fileName)), accountId),
      );
      if (!read.ok) {
        problems.lines.push(
          `The local cache could not read a file it kept aside (${describeCacheError(read.error)}); it keeps it.`,
        );
        return;
      }
      if (queueLoaded.has(accountId)) {
        memory.setQueue(accountId, mergeQueues(read.value, memory.queueOf(accountId)));
        queueDirty.add(accountId);
      } else {
        database.replaceUnsent(mergeQueues(read.value, database.unsentMessages(accountId)));
      }
      deleteKeptCacheFile(folder, fileName);
      problems.movedAside = true;
    };

    /** Whether a pending removal names the workspace, or the channel in it. */
    const isHidden = (accountId: string, workspaceId: string, channelId?: string) => {
      const removals = pending.get(accountId);
      if (removals === undefined) {
        return false;
      }
      if (
        removals.workspaces.has(workspaceId) ||
        (removals.keepOnlyWorkspaces !== undefined && !removals.keepOnlyWorkspaces.has(workspaceId))
      ) {
        return true;
      }
      if (channelId === undefined) {
        return false;
      }
      const kept = removals.keepOnly.get(workspaceId);
      return (
        removals.channels.get(workspaceId)?.has(channelId) === true ||
        (kept !== undefined && !kept.has(channelId))
      );
    };

    /**
     * Does the account's pending removals, each in its own transaction,
     * and forgets each once done. Throws at the first that fails; the
     * rest stay pending. Sets `outcome.removed` when one took rows away,
     * even if a later one throws: its channels' messages then wait to be
     * deleted (see `withFile`).
     */
    const applyPending = (
      accountId: string,
      database: CacheDatabase,
      outcome: { removed: boolean },
    ) => {
      const removals = pending.get(accountId);
      if (removals === undefined) {
        return;
      }
      const removed = () => {
        removals.checkpoint = true;
        outcome.removed = true;
      };
      if (removals.keepOnlyWorkspaces !== undefined) {
        if (database.keepOnlyWorkspaces(Array.from(removals.keepOnlyWorkspaces))) {
          removed();
        }
        removals.keepOnlyWorkspaces = undefined;
      }
      // Deleting the entry being visited is safe while iterating a Set or a Map.
      for (const workspaceId of removals.workspaces) {
        if (database.forgetWorkspace(workspaceId)) {
          removed();
        }
        removals.workspaces.delete(workspaceId);
      }
      for (const [workspaceId, channelIds] of removals.channels) {
        for (const channelId of channelIds) {
          if (database.forgetChannel(workspaceId, channelId)) {
            removed();
          }
          channelIds.delete(channelId);
        }
        removals.channels.delete(workspaceId);
      }
      for (const [workspaceId, channelIds] of removals.keepOnly) {
        if (database.keepOnlyChannels(workspaceId, Array.from(channelIds))) {
          removed();
        }
        removals.keepOnly.delete(workspaceId);
      }
    };

    /**
     * Truncates the write-ahead log when a removal asked for it and
     * nothing waits to be deleted (the deletion job truncates it when it
     * ends). It stays pending while another connection holds it up.
     */
    const checkpointIfDue = (accountId: string, database: CacheDatabase) => {
      const removals = pending.get(accountId);
      if (
        removals === undefined ||
        !removals.checkpoint ||
        deleting.has(accountId) ||
        database.hasDroppedRuns()
      ) {
        return;
      }
      if (database.checkpoint()) {
        removals.checkpoint = false;
      }
    };

    /**
     * Throws the account's closed file away (`discardUnusableCacheFile`)
     * and builds a new one. Returns the connection to keep: when building
     * it failed for a passing reason, one paused until a minute from
     * `now`.
     */
    const rebuild = (
      accountId: string,
      kind: Exclude<CacheFailureKind, "passing">,
      now: number,
      problems: Problems,
    ): Connection => {
      const fileName = cacheFileName(accountId);
      const built = attempt(() => {
        discardUnusableCacheFile(folder, fileName, kind);
        return openCacheDatabase(prepareCacheFile(folder, fileName), { maxPageCount });
      });
      if (built.ok) {
        // A new, empty file: nothing is left to remove.
        pending.delete(accountId);
        // The unsent messages must not be lost with the old file. When the
        // queue was read this run, memory holds all of it: it is written
        // into the new file, and a damaged old file is needed no more (a
        // newer app's is never deleted). Otherwise the kept file's queue is
        // carried over, if it can be read.
        if (queueLoaded.has(accountId)) {
          queueDirty.add(accountId);
          const written = attempt(() => prepareQueue(accountId, built.value));
          if (!written.ok) {
            problems.passing = written.error;
          }
          if (kind === "unusable") {
            const deleted = attempt(() => deleteKeptCacheFile(folder, fileName));
            problems.movedAside ||= deleted.ok;
          }
        } else if (kind === "unusable") {
          const rescued = attempt(() => rescueKeptQueue(accountId, built.value, problems));
          if (!rescued.ok) {
            problems.passing = rescued.error;
          }
        }
        return { kind: "open", database: built.value };
      }
      if (classifyCacheFailure(built.error) === "passing") {
        problems.passing = built.error;
        return { kind: "paused", until: now + passingLogInterval };
      }
      pending.delete(accountId);
      problems.lines.push(
        `The local cache could not be built (${describeCacheError(built.error)}); this account has none until Zeke starts again.`,
      );
      return { kind: "broken" };
    };

    /** Closes the account's file, if this run has it open, and forgets the connection. */
    const close = (accountId: string) => {
      const connection = connections.get(accountId);
      connections.delete(accountId);
      if (connection?.kind === "open") {
        attempt(() => connection.database.close());
      }
    };

    /**
     * What there is to work on for an account: its open file; `none` when
     * it has no file (nothing on the disk to read or remove); `skipped`
     * when a file may be there but cannot be used now.
     */
    type Target =
      | { readonly kind: "open"; readonly database: CacheDatabase }
      | { readonly kind: "none" }
      | { readonly kind: "skipped" };

    /**
     * The account's file: the one this run holds, else the file on disk
     * opened (and rebuilt if it cannot be used), else a new file when
     * `create` allows it.
     */
    const connect = (
      accountId: string,
      create: boolean,
      now: number,
      problems: Problems,
    ): Target => {
      // A forgotten account's file is never opened, even while it could
      // not be moved aside yet: a late answer or a timer must not read
      // it, or write into it (see `forgetAccount`).
      if (forgotten.has(accountId)) {
        return { kind: "none" };
      }
      const held = connections.get(accountId);
      if (held?.kind === "open") {
        if (held.database.isOpen()) {
          return held;
        }
        // Closed after a rollback that failed (`inTransaction`): opened
        // again below, with nothing of that transaction in it.
        connections.delete(accountId);
      }
      if (held?.kind === "broken") {
        return { kind: "none" };
      }
      if (held?.kind === "paused") {
        if (now < held.until) {
          return { kind: "skipped" };
        }
        connections.delete(accountId);
      }
      const fileName = cacheFileName(accountId);
      // A read never creates a file, so an account that never saved
      // anything leaves none behind.
      if (!create && !cacheFileExists(folder, fileName)) {
        return { kind: "none" };
      }
      const opened = attempt(() =>
        openCacheDatabase(prepareCacheFile(folder, fileName), { maxPageCount }),
      );
      let connection: Connection;
      if (opened.ok) {
        connection = { kind: "open", database: opened.value };
        // A file kept aside earlier (in this run or an earlier one) may
        // hold unsent messages: carried over now, if it can be read.
        const rescued = attempt(() => rescueKeptQueue(accountId, opened.value, problems));
        if (!rescued.ok) {
          problems.passing = rescued.error;
        }
      } else {
        const kind = classifyCacheFailure(opened.error);
        if (kind === "passing") {
          problems.passing = opened.error;
          return { kind: "skipped" };
        }
        problems.lines.push(
          `The local cache could not be opened (${describeCacheError(opened.error)}); it is built again.`,
        );
        connection = rebuild(accountId, kind, now, problems);
      }
      connections.set(accountId, connection);
      if (connection.kind === "open") {
        return connection;
      }
      return connection.kind === "broken" ? { kind: "none" } : { kind: "skipped" };
    };

    /**
     * Runs `work` on the account's file, after its pending removals, and
     * logs what went wrong, if anything; `fallback` is the answer when
     * there is no file to use or the call failed. Only a write that may
     * start the file passes `create: true`. A pending removal that fails
     * for a passing reason does not stop `work`: reads leave out what it
     * names, so the rest of the cache still shows.
     */
    const withFile = <A>(
      accountId: string,
      options: { readonly create: boolean; readonly fallback: A },
      work: (database: CacheDatabase) => A,
    ): Effect.Effect<A> =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const problems: Problems = { lines: [], passing: undefined, movedAside: false };
        const outcome = { removed: false };
        const result = yield* Effect.sync((): A => {
          const target = connect(accountId, options.create, now, problems);
          if (target.kind === "none") {
            // No file holds anything to remove, nor a queue to read.
            pending.delete(accountId);
            queueLoaded.add(accountId);
            return options.fallback;
          }
          if (target.kind === "skipped") {
            return options.fallback;
          }
          const { database } = target;
          const applied = attempt(() => {
            prepareQueue(accountId, database);
            applyPending(accountId, database, outcome);
          });
          let done: Attempt<A>;
          if (applied.ok) {
            done = attempt(() => work(database));
          } else if (classifyCacheFailure(applied.error) === "passing") {
            problems.passing = applied.error;
            done = attempt(() => work(database));
          } else {
            done = applied;
          }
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
          connections.set(accountId, rebuild(accountId, kind, now, problems));
          return options.fallback;
        });
        if (problems.passing !== undefined) {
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
        if (problems.movedAside) {
          yield* deleteMovedAsideInBackground("a file it kept aside");
        }
        // A pending removal done here, by a read or the timer as much as
        // by a write, may have dropped runs: their messages must be
        // deleted, or the truncation that waits for that never runs.
        if (outcome.removed) {
          yield* startDeletingIfDropped(accountId);
        }
        if (hasPending(accountId) && !retrying.has(accountId)) {
          retrying.add(accountId);
          yield* Effect.forkIn(retryPending(accountId), scope);
        }
        return result;
      });

    /**
     * Tries the account's pending removals again, and the truncation of
     * the log, after a pause that doubles after each try, until nothing is
     * pending. One such timer per account; it leaves `retrying` in the
     * same step that finds nothing pending, so a removal that fails right
     * after starts a new one.
     *
     * It also starts the deletion of dropped messages again when that job
     * stopped on a passing failure: the job leaves the truncation pending
     * (see `deleteDroppedRuns`), which keeps this timer going until the
     * messages are deleted and the log truncated.
     */
    const retryPending = (accountId: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        let pause = firstRetryPause;
        while (true) {
          yield* Effect.sleep(pause);
          // A queue that waits to be written may need the file made again.
          yield* withFile(
            accountId,
            { create: queueWaits(accountId), fallback: undefined },
            (database) => checkpointIfDue(accountId, database),
          );
          yield* startDeletingIfDropped(accountId);
          const done = yield* Effect.sync(() => {
            if (hasPending(accountId)) {
              return false;
            }
            retrying.delete(accountId);
            return true;
          });
          if (done) {
            return;
          }
          pause = Math.min(pause * 2, longestRetryPause);
        }
      }).pipe(Effect.ensuring(Effect.sync(() => retrying.delete(accountId))));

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
            // Noted before the chunk, so a chunk that fails for a passing
            // reason (this job then stops) leaves the truncation pending,
            // and the retry timer starts this job again (`retryPending`).
            pendingOf(accountId).checkpoint = true;
            if (database.deleteDroppedChunk()) {
              return true;
            }
            deleting.delete(accountId);
            checkpointIfDue(accountId, database);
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
     * A write on the account's file, then the deletion of whatever it, or
     * a pending removal, dropped. `work` returns whether it removed rows:
     * when nothing waits to be deleted after it, the write-ahead log is
     * truncated at once, so what it removed (a workspace's or a channel's
     * name) leaves the files; otherwise the deletion job does that when it
     * ends.
     */
    const write = (
      accountId: string,
      create: boolean,
      work: (database: CacheDatabase) => boolean,
    ) =>
      withFile(accountId, { create, fallback: undefined }, (database) => {
        if (work(database)) {
          pendingOf(accountId).checkpoint = true;
        }
        checkpointIfDue(accountId, database);
      }).pipe(Effect.andThen(startDeletingIfDropped(accountId)));

    /**
     * A removal: remembered as pending first (`note`), then done by the
     * write that follows, which does every pending removal before its own
     * work. If it cannot be done now, it stays pending (see
     * `PendingRemovals`).
     */
    const remove = (accountId: string, note: (removals: PendingRemovals) => void) =>
      Effect.gen(function* () {
        note(pendingOf(accountId));
        yield* write(accountId, false, () => false);
      });

    /**
     * Moves files aside with `move` now, and deletes them in a background
     * fiber. Returns whether the move worked.
     */
    const deleteMovedAsideInBackground = (what: string) =>
      // Anything left over (the app quit first) is deleted by the next
      // start's `keepOnlyAccounts`, which deletes every file moved aside.
      Effect.forkIn(
        Effect.tryPromise(() => deleteFilesMovedAside(folder)).pipe(
          Effect.catch((error) =>
            Effect.logWarning(
              `The local cache could not delete ${what} (${describeCacheError(error.cause)}).`,
            ),
          ),
        ),
        scope,
      ).pipe(Effect.asVoid);

    const deleteFiles = (what: string, move: () => void) =>
      Effect.gen(function* () {
        const moved = attempt(move);
        if (!moved.ok) {
          yield* Effect.logWarning(
            `The local cache could not delete ${what} (${describeCacheError(moved.error)}).`,
          );
        }
        yield* deleteMovedAsideInBackground(what);
        return moved.ok;
      });

    /**
     * Moves a forgotten account's closed file aside. When that fails, the
     * account stays in `unmoved` and a timer tries again, with a growing
     * pause, until it works. Once moved, an account a new sign-in allowed
     * meanwhile (`allowWhenMoved`) may have a file again.
     */
    const moveAccountFileAside = (accountId: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const moved = yield* deleteFiles("an account's file", () =>
          moveAccountFilesAside(folder, cacheFileName(accountId)),
        );
        if (moved) {
          unmoved.delete(accountId);
          if (allowWhenMoved.delete(accountId)) {
            forgotten.delete(accountId);
          }
          return;
        }
        unmoved.add(accountId);
        if (!retryingMove.has(accountId)) {
          retryingMove.add(accountId);
          yield* Effect.forkIn(retryMovingAside(accountId), scope);
        }
      });

    /**
     * The timer of {@link moveAccountFileAside}. One per account; it
     * leaves `retryingMove` in the same step that finds the file moved,
     * so a move that fails right after starts a new one.
     */
    const retryMovingAside = (accountId: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        let pause = firstRetryPause;
        while (true) {
          yield* Effect.sleep(pause);
          const done = yield* Effect.sync(() => {
            if (unmoved.has(accountId)) {
              return false;
            }
            retryingMove.delete(accountId);
            return true;
          });
          if (done) {
            return;
          }
          yield* moveAccountFileAside(accountId);
          pause = Math.min(pause * 2, longestRetryPause);
        }
      }).pipe(Effect.ensuring(Effect.sync(() => retryingMove.delete(accountId))));

    const read = { create: false } as const;

    /**
     * A change to the account's queue: made in memory at once, then on the
     * file by `onFile`, which returns whether it removed rows (so the
     * write-ahead log is truncated). `change` runs again on the file's
     * turn, after `prepareQueue` may have merged the file's queue in, so it
     * must give the same result when run twice. When the file could not
     * take it, the whole queue is written at the next chance.
     */
    const changeQueue = (
      accountId: string,
      change: (queue: ReadonlyArray<UnsentMessage>) => ReadonlyArray<UnsentMessage>,
      onFile: (database: CacheDatabase) => boolean,
    ) =>
      Effect.gen(function* () {
        memory.setQueue(accountId, change(memory.queueOf(accountId)));
        let written = false;
        yield* write(accountId, true, (database) => {
          memory.setQueue(accountId, change(memory.queueOf(accountId)));
          const removed = onFile(database);
          written = true;
          return removed;
        });
        if (!written) {
          queueDirty.add(accountId);
        }
      });

    /**
     * The ids of the account's queued messages of `key` that `messages`
     * (from the server) show saved: written by the account, in that
     * channel, with the same `clientMessageId`. While the file's queue has
     * not been read, any of the account's own ids may be on the file.
     */
    const savedIds = (key: ChannelKey, messages: ReadonlyArray<Message>) => {
      const saved = ownClientIds(key.accountId, key.channelId, messages);
      if (saved.size === 0 || !queueLoaded.has(key.accountId)) {
        return [...saved];
      }
      return memory
        .queueOf(key.accountId)
        .filter(
          (entry) =>
            entry.workspaceId === key.workspaceId &&
            entry.channelId === key.channelId &&
            saved.has(entry.clientMessageId),
        )
        .map((entry) => entry.clientMessageId);
    };

    /**
     * A write of messages the server answered (`work`), which also takes
     * the queued messages they show saved out of the queue, in memory at
     * once and on the file in the same write.
     */
    const writeSaved = (
      key: ChannelKey,
      messages: ReadonlyArray<Message>,
      work: (database: CacheDatabase) => boolean,
    ) =>
      Effect.gen(function* () {
        const ids = savedIds(key, messages);
        if (ids.length === 0) {
          yield* write(key.accountId, false, work);
          return;
        }
        const leaves = (entry: UnsentMessage) =>
          entry.workspaceId === key.workspaceId &&
          entry.channelId === key.channelId &&
          ids.includes(entry.clientMessageId);
        memory.setQueue(key.accountId, withoutUnsent(memory.queueOf(key.accountId), leaves));
        let written = false;
        yield* write(key.accountId, false, (database) => {
          // Again, after `prepareQueue` may have read the file's queue in.
          memory.setQueue(key.accountId, withoutUnsent(memory.queueOf(key.accountId), leaves));
          database.deleteUnsent(ids);
          written = true;
          return work(database);
        });
        if (!written) {
          queueDirty.add(key.accountId);
        }
      });

    return Cache.of({
      workspaces: (accountId) =>
        withFile(accountId, { ...read, fallback: [] }, (database) => database.workspaces()).pipe(
          Effect.map((workspaces) =>
            workspaces.filter((workspace) => !isHidden(accountId, workspace.id)),
          ),
        ),
      saveWorkspaces: (accountId, workspaces) =>
        Effect.gen(function* () {
          // Noted first, like a removal: if the save is skipped (a busy or
          // full disk), a workspace the list leaves out must not stay
          // readable: reads leave it out at once, and the timer takes the
          // rows away later (see `PendingRemovals`).
          const kept: ReadonlySet<string> = new Set(workspaces.map((workspace) => workspace.id));
          const noted = pendingOf(accountId);
          noted.keepOnlyWorkspaces = kept;
          // A workspace this list names is the person's again: a removal
          // still pending for it is cancelled now, before the write does
          // the pending removals, or it would take away the history of a
          // workspace the list confirms.
          for (const workspaceId of kept) {
            noted.workspaces.delete(workspaceId);
          }
          yield* write(accountId, true, (database) => {
            const removed = database.replaceWorkspaces(workspaces);
            const removals = pending.get(accountId);
            // The server's newer list: a workspace it names is the person's
            // again, and one it leaves out was just removed. A list noted
            // by a later save stays: it is newer than this one.
            removals?.workspaces.clear();
            if (removals?.keepOnlyWorkspaces === kept) {
              removals.keepOnlyWorkspaces = undefined;
            }
            return removed;
          });
        }),
      channels: (accountId, workspaceId) =>
        withFile(accountId, { ...read, fallback: [] }, (database) =>
          database.channels(workspaceId),
        ).pipe(
          Effect.map((channels) =>
            channels.filter((channel) => !isHidden(accountId, workspaceId, channel.id)),
          ),
        ),
      saveChannels: (accountId, workspaceId, channels) =>
        Effect.gen(function* () {
          const key = channelSavesKey(accountId, workspaceId);
          channelSaves.set(key, (channelSaves.get(key) ?? 0) + 1);
          // Noted first, as for the workspaces: a skipped save still takes
          // away the channels the list leaves out.
          const kept: ReadonlySet<string> = new Set(channels.map((channel) => channel.id));
          const noted = pendingOf(accountId);
          noted.keepOnly.set(workspaceId, kept);
          // Likewise, a channel this list names is the person's again.
          const removedHere = noted.channels.get(workspaceId);
          for (const channelId of kept) {
            removedHere?.delete(channelId);
          }
          if (removedHere?.size === 0) {
            noted.channels.delete(workspaceId);
          }
          yield* write(accountId, false, (database) => {
            const removed = database.replaceChannels(workspaceId, channels);
            const removals = pending.get(accountId);
            // Likewise for the workspace's channels: a removal still
            // pending would otherwise take away a channel this list
            // names, the person's again.
            removals?.channels.delete(workspaceId);
            if (removals?.keepOnly.get(workspaceId) === kept) {
              removals.keepOnly.delete(workspaceId);
            }
            return removed;
          });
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
          yield* remove(accountId, (removals) =>
            removals.keepOnly.set(workspaceId, new Set(channelIds)),
          );
        }),
      newestMessages: (key, limit) =>
        withFile(key.accountId, { ...read, fallback: [] }, (database) =>
          database.newestMessages(key.workspaceId, key.channelId, limit),
        ).pipe(
          Effect.map((messages) =>
            isHidden(key.accountId, key.workspaceId, key.channelId) ? [] : messages,
          ),
        ),
      messagesBefore: (key, before, limit) =>
        withFile(key.accountId, { ...read, fallback: [] }, (database) =>
          database.messagesBefore(key.workspaceId, key.channelId, before, limit),
        ).pipe(
          Effect.map((messages) =>
            isHidden(key.accountId, key.workspaceId, key.channelId) ? [] : messages,
          ),
        ),
      saveMessages: (key, messages) =>
        writeSaved(
          key,
          messages,
          (database) =>
            database.saveMessages(key.workspaceId, key.channelId, messages) === "replaced",
        ),
      saveSentMessage: (key, message) =>
        writeSaved(key, [message], (database) => {
          database.saveMessages(key.workspaceId, key.channelId, [message], { keepRun: true });
          return false;
        }),
      unsentMessages: (accountId) =>
        queueLoaded.has(accountId)
          ? Effect.sync(() => memory.queueOf(accountId))
          : // The first call on the file reads its queue (`prepareQueue`).
            withFile(accountId, { ...read, fallback: undefined }, () => undefined).pipe(
              Effect.map(() => memory.queueOf(accountId)),
            ),
      allUnsent: Effect.sync(() => memory.all()),
      unsentRevision: Effect.sync(() => memory.revision()),
      queueUnsent: (message) =>
        changeQueue(
          message.accountId,
          (queue) => withUnsent(queue, message),
          (database) => {
            database.saveUnsent(message);
            return false;
          },
        ),
      setUnsentStatus: (accountId, clientMessageId, status, problem) =>
        changeQueue(
          accountId,
          (queue) => withStatus(queue, clientMessageId, status, problem),
          (database) => {
            if (!database.setUnsentStatus(clientMessageId, status, problem)) {
              // Not on the file (a write that failed before): write it all,
              // so it keeps its place.
              database.replaceUnsent(memory.queueOf(accountId));
            }
            return false;
          },
        ),
      deleteUnsent: (accountId, clientMessageIds) =>
        changeQueue(
          accountId,
          (queue) =>
            withoutUnsent(queue, (entry) => clientMessageIds.includes(entry.clientMessageId)),
          (database) => {
            database.deleteUnsent(clientMessageIds);
            // Deleted text leaves the write-ahead log too.
            return true;
          },
        ),
      deleteUnsentOf: (accountId, workspaceId, channelId) =>
        changeQueue(
          accountId,
          (queue) =>
            withoutUnsent(
              queue,
              (entry) =>
                entry.workspaceId === workspaceId &&
                (channelId === undefined || entry.channelId === channelId),
            ),
          (database) => database.deleteUnsentOf(workspaceId, channelId),
        ),
      forgetChannel: (key) =>
        remove(key.accountId, (removals) => {
          const channelIds = removals.channels.get(key.workspaceId) ?? new Set<string>();
          channelIds.add(key.channelId);
          removals.channels.set(key.workspaceId, channelIds);
        }),
      forgetWorkspace: (accountId, workspaceId) =>
        remove(accountId, (removals) => removals.workspaces.add(workspaceId)),
      forgetAccount: (accountId, options) =>
        Effect.gen(function* () {
          if (options?.keepUnsent === true) {
            // Read the file's queue first, if this run has not: it is about
            // to be deleted, and memory keeps the queue until the app quits.
            // A new file gets it once the account is allowed again.
            yield* withFile(accountId, { ...read, fallback: undefined }, () => undefined);
            if (memory.queueOf(accountId).length > 0) {
              queueDirty.add(accountId);
            }
          } else {
            memory.forget(accountId);
            queueDirty.delete(accountId);
          }
          // The new file, if any, starts with nothing to read.
          queueLoaded.add(accountId);
          // All of this before the move, which can fail: from here on
          // nothing opens the file (`connect`) and nothing is pending for it.
          pending.delete(accountId);
          allowWhenMoved.delete(accountId);
          forgotten.add(accountId);
          close(accountId);
          yield* moveAccountFileAside(accountId);
        }),
      allowAccount: (accountId) =>
        Effect.gen(function* () {
          if (unmoved.has(accountId)) {
            // The old file must be gone before the name is used again: try
            // now, else the timer allows the account once it has moved it.
            allowWhenMoved.add(accountId);
            yield* moveAccountFileAside(accountId);
          } else {
            forgotten.delete(accountId);
          }
          // Unsent messages kept in memory when the file was deleted (see
          // `forgetAccount`) go into the new file now.
          if (!forgotten.has(accountId) && queueWaits(accountId)) {
            yield* withFile(accountId, { create: true, fallback: undefined }, () => undefined);
          }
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
          for (const accountId of pending.keys()) {
            if (!keep.has(accountId)) {
              pending.delete(accountId);
            }
          }
          for (const accountId of memory.accounts()) {
            if (!keep.has(accountId)) {
              memory.forget(accountId);
              queueDirty.delete(accountId);
            }
          }
        }).pipe(Effect.asVoid),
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
     * person only views is not kept. Whatever the channel, an unsent
     * message of the account that one of them shows saved (same channel,
     * same `clientMessageId`, written by the account) leaves the queue, so
     * one whose send's answer was lost leaves it at the next load.
     */
    saveMessages(key: ChannelKey, messages: ReadonlyArray<Message>): Effect.Effect<void>;
    /**
     * Adds the message the server answered to a send, like `saveMessages`
     * (it leaves the queue too), except that it never replaces the
     * channel's cached history: when it would leave a gap after it (others
     * posted meanwhile), it is left out, and the next catch-up brings it
     * with the rest.
     */
    saveSentMessage(key: ChannelKey, message: Message): Effect.Effect<void>;
    /**
     * The account's unsent messages, in the order written. The first call
     * for an account reads them from its file; later calls answer from
     * memory.
     */
    unsentMessages(accountId: string): Effect.Effect<ReadonlyArray<UnsentMessage>>;
    /** Every account's unsent messages this run has read or queued, from memory. */
    readonly allUnsent: Effect.Effect<ReadonlyArray<UnsentMessage>>;
    /**
     * A number that changes with every change to any queue, whoever made
     * it: `Messages` compares it to tell the window about changes it did
     * not make itself (the person left a channel, an account was
     * forgotten).
     */
    readonly unsentRevision: Effect.Effect<number>;
    /**
     * Adds a message to the end of its account's queue (or updates the one
     * with its id), in memory at once and on the file. While the account
     * has no usable file it lives in memory for the run.
     */
    queueUnsent(message: UnsentMessage): Effect.Effect<void>;
    /** Changes a queued message's status: refused (`not-sent`), or waiting again (Retry). */
    setUnsentStatus(
      accountId: string,
      clientMessageId: string,
      status: UnsentStatus,
      problem: UnsentProblem | null,
    ): Effect.Effect<void>;
    /** Takes messages out of the account's queue: sent, or deleted by the person. */
    deleteUnsent(accountId: string, clientMessageIds: ReadonlyArray<string>): Effect.Effect<void>;
    /**
     * Takes a channel's unsent messages out of the queue, or a whole
     * workspace's without `channelId`: the person left it, after the
     * window warned them. Not for a channel or workspace found gone: those
     * keep theirs.
     */
    deleteUnsentOf(accountId: string, workspaceId: string, channelId?: string): Effect.Effect<void>;
    /** Takes a channel and its messages away: the person left it, or it is gone for them. */
    forgetChannel(key: ChannelKey): Effect.Effect<void>;
    /** Takes a workspace, its channels and their messages away, likewise. */
    forgetWorkspace(accountId: string, workspaceId: string): Effect.Effect<void>;
    /**
     * Deletes the account's file (and its kept file), and opens or creates
     * none for it again until `allowAccount`, and until the old file is
     * out of the way. Its unsent messages go too, unless `keepUnsent`:
     * then they stay in memory until the app quits, and a new file gets
     * them once the account is allowed again. For a token the app dropped
     * without the person asking (see `Accounts`).
     */
    forgetAccount(
      accountId: string,
      options?: { readonly keepUnsent: boolean },
    ): Effect.Effect<void>;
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
   * No cache file: reads find nothing and writes do nothing, so the app
   * works from the server alone, and the send queue lives in memory for
   * the run, as when an account's file cannot be used. For tests that are
   * not about the cache.
   */
  static readonly disabled = Layer.sync(Cache, () => {
    const memory = makeQueueMemory();
    const change =
      (accountId: string) =>
      (update: (queue: ReadonlyArray<UnsentMessage>) => ReadonlyArray<UnsentMessage>) =>
        Effect.sync(() => memory.setQueue(accountId, update(memory.queueOf(accountId))));
    const removeSaved = (key: ChannelKey, messages: ReadonlyArray<Message>) => {
      const saved = ownClientIds(key.accountId, key.channelId, messages);
      return change(key.accountId)((queue) =>
        withoutUnsent(
          queue,
          (entry) =>
            entry.workspaceId === key.workspaceId &&
            entry.channelId === key.channelId &&
            saved.has(entry.clientMessageId),
        ),
      );
    };
    return Cache.of({
      workspaces: () => Effect.succeed([]),
      saveWorkspaces: () => Effect.void,
      channels: () => Effect.succeed([]),
      saveChannels: () => Effect.void,
      channelSaves: () => Effect.succeed(0),
      keepOnlyChannels: () => Effect.void,
      newestMessages: () => Effect.succeed([]),
      messagesBefore: () => Effect.succeed([]),
      saveMessages: removeSaved,
      saveSentMessage: (key, message) => removeSaved(key, [message]),
      unsentMessages: (accountId) => Effect.sync(() => memory.queueOf(accountId)),
      allUnsent: Effect.sync(() => memory.all()),
      unsentRevision: Effect.sync(() => memory.revision()),
      queueUnsent: (message) => change(message.accountId)((queue) => withUnsent(queue, message)),
      setUnsentStatus: (accountId, clientMessageId, status, problem) =>
        change(accountId)((queue) => withStatus(queue, clientMessageId, status, problem)),
      deleteUnsent: (accountId, clientMessageIds) =>
        change(accountId)((queue) =>
          withoutUnsent(queue, (entry) => clientMessageIds.includes(entry.clientMessageId)),
        ),
      deleteUnsentOf: (accountId, workspaceId, channelId) =>
        change(accountId)((queue) =>
          withoutUnsent(
            queue,
            (entry) =>
              entry.workspaceId === workspaceId &&
              (channelId === undefined || entry.channelId === channelId),
          ),
        ),
      forgetChannel: () => Effect.void,
      forgetWorkspace: () => Effect.void,
      forgetAccount: (accountId, options) =>
        options?.keepUnsent === true ? Effect.void : Effect.sync(() => memory.forget(accountId)),
      allowAccount: () => Effect.void,
      keepOnlyAccounts: (accountIds) =>
        Effect.sync(() => {
          for (const accountId of memory.accounts()) {
            if (!accountIds.includes(accountId)) {
              memory.forget(accountId);
            }
          }
        }),
      startDeletingDropped: () => Effect.void,
    });
  });
}
