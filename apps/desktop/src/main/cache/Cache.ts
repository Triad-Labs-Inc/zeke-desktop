import type { Channel, Message, WorkspaceView } from "@zeke/shared";
import { Clock, Context, Effect, Layer, Ref } from "effect";
import path from "node:path";
import type { ChannelKey } from "../channelKey.ts";
import {
  type CacheDatabase,
  classifyCacheFailure,
  openCacheDatabase,
  readUnsentFrom,
} from "./cacheDatabase.ts";
import {
  accountFileNamesIn,
  cacheFileExists,
  cacheFileName,
  deleteFilesMovedAside,
  discardUnusableCacheFile,
  keptCacheFiles,
  moveAccountFilesAside,
  moveCacheFileAside,
  nextKeptName,
  prepareCacheFile,
  queueFileName,
  replaceWithQueueFile,
  settleQueueFile,
} from "./cacheFiles.ts";
import {
  isSavedIn,
  isUnsentIn,
  makeQueueMemory,
  mergeQueues,
  ownClientIds,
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
 * - `Accounts` deletes an account's file when the account signs out or is
 *   removed, and its server copies (keeping its unsent messages, see
 *   below) when the server rejects its token, when its token answers for
 *   someone else, and, at start-up, for every account that is not saved
 *   with a token. An account whose file was deleted this run gets no new
 *   file, and its file is not opened, until `Accounts` allows it at a new
 *   sign-in (`allowAccount`), so a late answer can never build the file of
 *   someone who signed out.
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
 *   use is moved aside and kept (`discardUnusableCacheFile`, the one
 *   recovery seam), and a new file is built; the next loads fill it. If
 *   building it fails for good, the account has no cache for the rest of
 *   the run: reads find nothing and writes do nothing, and the app works
 *   as it did without a cache. If it fails for a passing reason (a full
 *   disk), nothing is tried again for a minute, so a call does not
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
 * this computer has: it is the person's own writing. So it is kept
 * differently:
 *
 * - Each account's queue is held in memory for the run, read from the file
 *   once (the first call on the file), and every change is written through
 *   to the file. A write that fails leaves the queue marked `queueDirty`
 *   (`unsentNotSaved` says so): the whole queue is written again at the
 *   next call, or by the retry timer, which a failed write starts. While
 *   the account has no usable file, the queue lives in memory only, so
 *   sending still works for the run.
 * - No removal of server copies touches it: a channel or a workspace found
 *   gone keeps its unsent messages (`Messages` marks them "not sent").
 *   Only `deleteUnsent` (sent, or deleted by the person), `deleteUnsentOf`
 *   (the person left), the saved messages the server answered
 *   (`saveMessages`, `saveSentMessage`) and the person signing out or
 *   removing the account (`forgetAccount` without `keepUnsent`) take
 *   messages out.
 * - When an account's cache must go without the person choosing it (a
 *   token rejected or answering for someone else, an account not saved
 *   with a token at start-up), the server copies are deleted and the
 *   queue is kept: the account's file is replaced by a file that holds
 *   only the queue (`reduceToQueue`), or deleted when the queue is empty.
 *   The queue is shown and sent again only once the same account signs in
 *   (the file is named after the account's id, and sending needs a
 *   `signed-in` session of that account); a queue whose account never
 *   signs in again stays on the disk.
 * - A file that cannot be used is moved aside and kept under a name of
 *   its own (`discardUnusableCacheFile`), never deleted and never
 *   replaced: its queue is carried over into the account's file
 *   (`rescueKeptQueues`), and the kept file is deleted only once the
 *   queue that holds its messages is written into the account's file. When
 *   the queue in memory was read from that very file, it is not merged
 *   again (`heldKept`): messages deleted since would come back. A kept file is
 *   also tried at the first open of the account's file in a run, which is
 *   how a newer app reads back the queue of a file an older one kept
 *   after a downgrade. This app never reads, changes or deletes a newer
 *   layout's file (signing out or Remove aside).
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

/**
 * Writes `queue` into a new file in `folder` that holds nothing else, at
 * the queue file name of the account whose file is `fileName`, and closes
 * it. Throws when it cannot; the half-written file is moved aside then.
 */
const writeQueueFile = (
  folder: string,
  fileName: string,
  queue: ReadonlyArray<UnsentMessage>,
  maxPageCount: number | undefined,
) => {
  const queueFile = queueFileName(fileName);
  // Left over from a write that stopped: not finished, so not needed.
  moveCacheFileAside(folder, queueFile);
  const written = attempt(() => {
    const database = openCacheDatabase(prepareCacheFile(folder, queueFile), { maxPageCount });
    try {
      database.replaceUnsent(queue);
    } finally {
      database.close();
    }
  });
  if (!written.ok) {
    attempt(() => moveCacheFileAside(folder, queueFile));
    throw written.error;
  }
};

/**
 * Reduces the closed files of the account whose file is `fileName` to
 * its queue: the server copies go, the unsent messages stay. The queue
 * is that of every file it has (its file, and its kept files, oldest
 * first), merged with `inMemory`: when `inMemoryIsWhole`, memory holds
 * the file's queue and the `alreadyHeld` kept files' already, so those
 * are not read. When the queue is not empty, a file holding only it
 * takes the place of the account's file; otherwise the file is moved
 * aside. Either way the kept files it read go too; a newer layout's
 * file (kept, or the account's own, which is kept then) stays as it is,
 * for the newer app. Returns the queue now on the disk. Throws on a
 * passing failure, before anything was deleted; the caller tries again.
 *
 * `accountId` only labels the messages it returns: a start-up sweep
 * passes none, since it knows files by their hash alone. `now` is the
 * clock's time, for a kept file's name; `maxPageCount` is the tests'
 * (see `CacheSettings`).
 */
const reduceToQueue = ({
  folder,
  maxPageCount,
  now,
  fileName,
  accountId,
  inMemory,
  inMemoryIsWhole,
  alreadyHeld,
}: {
  readonly folder: string;
  readonly maxPageCount: number | undefined;
  readonly now: number;
  readonly fileName: string;
  readonly accountId: string;
  readonly inMemory: ReadonlyArray<UnsentMessage>;
  readonly inMemoryIsWhole: boolean;
  readonly alreadyHeld: ReadonlySet<string>;
}): ReadonlyArray<UnsentMessage> => {
  const toDelete: Array<string> = [];
  let queue: ReadonlyArray<UnsentMessage> = [];
  for (const kept of keptCacheFiles(folder, fileName)) {
    if (alreadyHeld.has(kept)) {
      toDelete.push(kept);
      continue;
    }
    const read = attempt(() => readUnsentFrom(path.join(folder, kept), accountId));
    if (read.ok) {
      queue = mergeQueues(queue, read.value);
      toDelete.push(kept);
      continue;
    }
    const kind = classifyCacheFailure(read.error);
    if (kind === "passing") {
      throw read.error;
    }
    if (kind === "unusable") {
      // Nothing in it can be read, so nothing of the person's is lost.
      toDelete.push(kept);
    }
  }
  let mainIsNewer = false;
  if (inMemoryIsWhole) {
    queue = mergeQueues(queue, inMemory);
  } else {
    let fromFile: ReadonlyArray<UnsentMessage> = [];
    if (cacheFileExists(folder, fileName)) {
      const read = attempt(() => readUnsentFrom(path.join(folder, fileName), accountId));
      if (read.ok) {
        fromFile = read.value;
      } else {
        const kind = classifyCacheFailure(read.error);
        if (kind === "passing") {
          throw read.error;
        }
        mainIsNewer = kind === "newer";
      }
    }
    queue = mergeQueues(queue, mergeQueues(fromFile, inMemory));
  }
  if (mainIsNewer) {
    // Kept as it is, under a kept name, for the newer app.
    discardUnusableCacheFile(folder, fileName, nextKeptName(folder, fileName, now));
  }
  if (queue.length > 0) {
    writeQueueFile(folder, fileName, queue, maxPageCount);
    replaceWithQueueFile(folder, fileName);
  } else {
    moveCacheFileAside(folder, fileName);
  }
  for (const kept of toDelete) {
    moveCacheFileAside(folder, kept);
  }
  return queue;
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
    /** Whether a queue changed since the followers last heard (`followUnsent`). */
    let unsentChanged = false;
    const unsentFollowers = yield* Ref.make<ReadonlyArray<Effect.Effect<void>>>([]);
    /** The send queues in memory (see `Cache` above). */
    const memory = makeQueueMemory(() => {
      unsentChanged = true;
    });
    /** The accounts whose file's queue was read into `memory` this run, or that have no file to read. */
    const queueLoaded = new Set<string>();
    /** The accounts whose file may hold another queue than `memory`: written whole at the next chance. */
    const queueDirty = new Set<string>();
    /**
     * The kept files whose queue `memory` holds already, by account: the
     * file the queue was read from, moved aside when it could not be used,
     * or a kept file merged in whose deletion has not happened yet. Never
     * merged again; deleted once `memory` is on the account's file.
     */
    const heldKept = new Map<string, Set<string>>();
    /** The accounts whose kept files are to be read and carried over at the next call. */
    const rescueDue = new Set<string>();
    /**
     * The forgotten accounts whose files are reduced to their queue
     * (`reduceToQueue`) rather than deleted: the cache went without the
     * person choosing it.
     */
    const keepQueueOf = new Set<string>();

    /** Marks the account's queue as not all on its file, or all on it, and notes a change for the followers. */
    const setDirty = (accountId: string, dirty: boolean) => {
      if (queueDirty.has(accountId) === dirty) {
        return;
      }
      if (dirty) {
        queueDirty.add(accountId);
      } else {
        queueDirty.delete(accountId);
      }
      unsentChanged = true;
    };

    /** Tells the followers (`followUnsent`) when a queue changed, once per change. */
    const tellUnsentFollowers = Effect.gen(function* () {
      if (!unsentChanged) {
        return;
      }
      unsentChanged = false;
      for (const follower of yield* Ref.get(unsentFollowers)) {
        yield* follower;
      }
    });

    const heldOf = (accountId: string) => {
      const known = heldKept.get(accountId);
      if (known !== undefined) {
        return known;
      }
      const created = new Set<string>();
      heldKept.set(accountId, created);
      return created;
    };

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
          setDirty(accountId, true);
        }
      }
      if (queueDirty.has(accountId)) {
        database.replaceUnsent(memory.queueOf(accountId));
        setDirty(accountId, false);
      }
    };

    /**
     * Carries the queues of the account's kept files over into `memory`
     * (read already: see `prepareQueue`), and from there into `database`,
     * the account's file. Kept files are older than the account's file, so
     * their messages go first, oldest file first. A kept file whose queue
     * `memory` holds already (`heldKept`) is not merged again; one this app
     * cannot read is left as it is: a newer app's layout always (the newer
     * app reads it back), a damaged one with a log line, a busy one until
     * the next time the file is opened. Throws when writing the queue
     * fails: the kept files then stay, and the queue is written later.
     */
    const rescueKeptQueues = (accountId: string, database: CacheDatabase, problems: Problems) => {
      rescueDue.delete(accountId);
      const alreadyHeld = heldOf(accountId);
      let carried: ReadonlyArray<UnsentMessage> = [];
      for (const kept of keptCacheFiles(folder, cacheFileName(accountId))) {
        if (alreadyHeld.has(kept)) {
          continue;
        }
        const read = attempt(() => readUnsentFrom(path.join(folder, kept), accountId));
        if (read.ok) {
          carried = mergeQueues(carried, read.value);
          alreadyHeld.add(kept);
        } else if (classifyCacheFailure(read.error) !== "newer") {
          problems.lines.push(
            `The local cache could not read a file it kept aside (${describeCacheError(read.error)}); it keeps it.`,
          );
        }
      }
      if (carried.length > 0) {
        memory.setQueue(accountId, mergeQueues(carried, memory.queueOf(accountId)));
        setDirty(accountId, true);
        prepareQueue(accountId, database);
      }
    };

    /**
     * Deletes the kept files whose queue is on the account's file now: all
     * of `heldKept`, once the queue in memory is written (`queueDirty` clear).
     */
    const deleteHeldKeptFiles = (accountId: string, problems: Problems) => {
      const files = heldKept.get(accountId);
      if (files === undefined || queueDirty.has(accountId)) {
        return;
      }
      for (const kept of files) {
        if (attempt(() => moveCacheFileAside(folder, kept)).ok) {
          files.delete(kept);
          problems.movedAside = true;
        }
      }
      if (files.size === 0) {
        heldKept.delete(accountId);
      }
    };

    /**
     * Brings the queue on the account's open file in line with memory:
     * reads it the first time, writes what memory holds that the file
     * does not, carries over kept files when due, then deletes the kept
     * files that are no longer needed. Throws when the file fails.
     */
    const settleQueue = (accountId: string, database: CacheDatabase, problems: Problems) => {
      prepareQueue(accountId, database);
      if (rescueDue.has(accountId)) {
        rescueKeptQueues(accountId, database, problems);
      }
      deleteHeldKeptFiles(accountId, problems);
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
     * Moves the account's closed file aside and keeps it
     * (`discardUnusableCacheFile`), and builds a new one. Returns the
     * connection to keep: when building it failed for a passing reason,
     * one paused until a minute from `now`.
     *
     * The unsent messages must not be lost with the old file. When this
     * run read its queue (and it is of this app's layout, not a newer
     * one's), memory holds all of it, so the kept file is `heldKept`: deleted
     * once memory is written into the new file, never merged again.
     * Otherwise the kept file's queue is carried over (`rescueKeptQueues`).
     */
    const rebuild = (
      accountId: string,
      kind: "unusable" | "newer",
      now: number,
      problems: Problems,
    ): Connection => {
      const fileName = cacheFileName(accountId);
      const built = attempt(() => {
        // Noted before the move, which can stop halfway with the file
        // renamed already: a kept file memory holds is never merged again.
        const kept = nextKeptName(folder, fileName, now);
        if (queueLoaded.has(accountId) && kind === "unusable") {
          heldOf(accountId).add(kept);
          setDirty(accountId, true);
        }
        rescueDue.add(accountId);
        discardUnusableCacheFile(folder, fileName, kept);
        return openCacheDatabase(prepareCacheFile(folder, fileName), { maxPageCount });
      });
      if (built.ok) {
        // A new, empty file: nothing is left to remove.
        pending.delete(accountId);
        const settled = attempt(() => settleQueue(accountId, built.value, problems));
        if (!settled.ok) {
          problems.passing = settled.error;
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
        // hold unsent messages: carried over by the call (`settleQueue`).
        rescueDue.add(accountId);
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
            settleQueue(accountId, database, problems);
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
        yield* retryIfPending(accountId);
        yield* tellUnsentFollowers;
        return result;
      });

    /** Starts the retry timer of the account (`retryPending`) when something waits and none runs. */
    const retryIfPending = (accountId: string) =>
      Effect.gen(function* () {
        if (hasPending(accountId) && !retrying.has(accountId)) {
          retrying.add(accountId);
          yield* Effect.forkIn(retryPending(accountId), scope);
        }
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
     * Deletes, in a background fiber, every file moved aside to be deleted
     * (`what` names them in the log line when that fails). Anything left
     * over (the app quit first) is deleted at the next start
     * (`keepOnlyAccounts`).
     */
    const deleteMovedAsideInBackground = (what: string) =>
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

    /**
     * Runs `move`, which moves files aside, now, and deletes what it moved
     * in the background. Returns whether `move` worked; when it did not,
     * logs it, with `what` naming the files.
     */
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
     * Clears a forgotten account's closed files: deletes them all when the
     * person signed out or removed the account; reduces them to the queue
     * (`reduceToQueue`) when the cache went without the person choosing it
     * (`keepQueueOf`), and then memory holds the queue the disk holds.
     * When that fails, the account stays in `unmoved` and a timer tries
     * again, with a growing pause, until it works. Once done, an account a
     * new sign-in allowed meanwhile (`allowWhenMoved`) may use its file
     * again.
     */
    const clearAccountFiles = (accountId: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const fileName = cacheFileName(accountId);
        const keepQueue = keepQueueOf.has(accountId);
        const now = yield* Clock.currentTimeMillis;
        const moved = yield* deleteFiles(
          keepQueue ? "the server copies of an account's file" : "an account's file",
          () => {
            if (!keepQueue) {
              moveAccountFilesAside(folder, fileName);
              return;
            }
            const queue = reduceToQueue({
              folder,
              maxPageCount,
              now,
              fileName,
              accountId,
              inMemory: memory.queueOf(accountId),
              inMemoryIsWhole: queueLoaded.has(accountId),
              alreadyHeld: heldKept.get(accountId) ?? new Set(),
            });
            memory.setQueue(accountId, queue);
            queueLoaded.add(accountId);
            setDirty(accountId, false);
            heldKept.delete(accountId);
            rescueDue.delete(accountId);
          },
        );
        if (moved) {
          unmoved.delete(accountId);
          keepQueueOf.delete(accountId);
          if (allowWhenMoved.delete(accountId)) {
            forgotten.delete(accountId);
          }
          yield* tellUnsentFollowers;
          return;
        }
        unmoved.add(accountId);
        if (!retryingMove.has(accountId)) {
          retryingMove.add(accountId);
          yield* Effect.forkIn(retryMovingAside(accountId), scope);
        }
        yield* tellUnsentFollowers;
      });

    /**
     * The timer of {@link clearAccountFiles}. One per account; it leaves
     * `retryingMove` in the same step that finds the files cleared, so a
     * clearing that fails right after starts a new one.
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
          yield* clearAccountFiles(accountId);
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
     * take it, the queue is marked `queueDirty` and the retry timer starts,
     * so the whole queue is written once the disk recovers, even if no
     * other call comes.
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
          setDirty(accountId, true);
          yield* retryIfPending(accountId);
        }
        yield* tellUnsentFollowers;
      });

    /**
     * The ids of the account's queued messages of `key` that `messages`
     * (from the server) show saved: written by the account, in that
     * channel, with the same `clientMessageId`. While the file's queue has
     * not been read, any of the account's own ids may be on the file.
     */
    const savedIds = (key: ChannelKey, messages: ReadonlyArray<Message>) => {
      const saved = ownClientIds(key, messages);
      if (saved.size === 0 || !queueLoaded.has(key.accountId)) {
        return saved;
      }
      return new Set(
        memory
          .queueOf(key.accountId)
          .filter((entry) => isSavedIn(entry, key, saved))
          .map((entry) => entry.clientMessageId),
      );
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
        if (ids.size === 0) {
          yield* write(key.accountId, false, work);
          return;
        }
        const leaves = (entry: UnsentMessage) => isSavedIn(entry, key, ids);
        memory.setQueue(key.accountId, withoutUnsent(memory.queueOf(key.accountId), leaves));
        let written = false;
        yield* write(key.accountId, false, (database) => {
          // Again, after `prepareQueue` may have read the file's queue in.
          memory.setQueue(key.accountId, withoutUnsent(memory.queueOf(key.accountId), leaves));
          database.deleteUnsent([...ids]);
          written = true;
          return work(database);
        });
        if (!written) {
          setDirty(key.accountId, true);
          yield* retryIfPending(key.accountId);
        }
        yield* tellUnsentFollowers;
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
      unsentNotSaved: Effect.sync(
        (): ReadonlySet<string> =>
          new Set(
            memory
              .accounts()
              .filter(
                (accountId) =>
                  queueDirty.has(accountId) || connections.get(accountId)?.kind === "broken",
              ),
          ),
      ),
      followUnsent: (follower) => Ref.update(unsentFollowers, (current) => [...current, follower]),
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
          (queue) => withoutUnsent(queue, (entry) => isUnsentIn(entry, workspaceId, channelId)),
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
          const keepUnsent = options?.keepUnsent === true;
          if (keepUnsent) {
            // Read the file's queue first, if this run has not, and carry
            // over its kept files, so memory holds the queue the files are
            // reduced to. When that is skipped (a busy file), the reduction
            // reads the files itself.
            yield* withFile(accountId, { ...read, fallback: undefined }, () => undefined);
            keepQueueOf.add(accountId);
          } else {
            memory.forget(accountId);
            setDirty(accountId, false);
            keepQueueOf.delete(accountId);
            heldKept.delete(accountId);
            rescueDue.delete(accountId);
            // The new file, if any, starts with nothing to read.
            queueLoaded.add(accountId);
          }
          // All of this before the files are cleared, which can fail: from
          // here on nothing opens the file (`connect`) and nothing is
          // pending for it.
          pending.delete(accountId);
          allowWhenMoved.delete(accountId);
          forgotten.add(accountId);
          close(accountId);
          yield* clearAccountFiles(accountId);
        }),
      allowAccount: (accountId) =>
        Effect.gen(function* () {
          if (unmoved.has(accountId)) {
            // The old files must be cleared before the name is used again:
            // try now, else the timer allows the account once it has.
            allowWhenMoved.add(accountId);
            yield* clearAccountFiles(accountId);
          } else {
            forgotten.delete(accountId);
          }
          // Unsent messages that memory holds and the file does not (changed
          // while the account was forgotten) go into its file now.
          if (!forgotten.has(accountId) && queueWaits(accountId)) {
            yield* withFile(accountId, { create: true, fallback: undefined }, () => undefined);
          }
        }),
      keepOnlyAccounts: (accountIds) =>
        Effect.gen(function* () {
          const keep = new Set(accountIds.map(cacheFileName));
          const now = yield* Clock.currentTimeMillis;
          const failed = yield* Effect.sync(() => {
            // Accounts this run knows by id (none at start-up, usually).
            const known = new Map<string, string>();
            for (const accountId of [...connections.keys(), ...memory.accounts()]) {
              known.set(cacheFileName(accountId), accountId);
            }
            let failures = 0;
            let lastError: unknown;
            for (const fileName of accountFileNamesIn(folder)) {
              const settled = attempt(() => settleQueueFile(folder, fileName));
              if (!settled.ok || keep.has(fileName)) {
                failures += settled.ok ? 0 : 1;
                lastError = settled.ok ? lastError : settled.error;
                continue;
              }
              const accountId = known.get(fileName);
              if (accountId !== undefined) {
                close(accountId);
                pending.delete(accountId);
              }
              const reduced = attempt(() =>
                reduceToQueue({
                  folder,
                  maxPageCount,
                  now,
                  fileName,
                  accountId: accountId ?? "",
                  inMemory: accountId === undefined ? [] : memory.queueOf(accountId),
                  inMemoryIsWhole: accountId !== undefined && queueLoaded.has(accountId),
                  alreadyHeld:
                    (accountId === undefined ? undefined : heldKept.get(accountId)) ?? new Set(),
                }),
              );
              if (!reduced.ok) {
                // Its server copies stay until a later start manages it;
                // nothing shows them for an account with no token.
                failures += 1;
                lastError = reduced.error;
                continue;
              }
              if (accountId !== undefined) {
                memory.setQueue(accountId, reduced.value);
                queueLoaded.add(accountId);
                setDirty(accountId, false);
                heldKept.delete(accountId);
              }
            }
            return failures === 0 ? undefined : lastError;
          });
          if (failed !== undefined) {
            yield* Effect.logWarning(
              `The local cache could not delete the files of accounts that are not saved (${describeCacheError(failed)}).`,
            );
          }
          yield* deleteMovedAsideInBackground("the files of accounts that are not saved");
          yield* tellUnsentFollowers;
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
     * The accounts whose queue in memory is not all on the disk: a write
     * failed (a full disk) and waits to be tried again, or the account has
     * no usable file this run. Quitting now would lose what is not saved.
     */
    readonly unsentNotSaved: Effect.Effect<ReadonlySet<string>>;
    /**
     * Runs `follower` after every change to a queue, or to what
     * `unsentNotSaved` says, whoever made it (a message queued, sent or
     * deleted, a channel left, an account forgotten, a write that failed or
     * came through), like `Workspaces.follow`: for `Messages`, which tells
     * the window. It runs inside the change, so it must not wait for the
     * server.
     */
    followUnsent(follower: Effect.Effect<void>): Effect.Effect<void>;
    /**
     * Adds a message to the end of its account's queue (or updates the one
     * with its id), in memory at once and on the file. While the account
     * has no usable file it lives in memory for the run.
     */
    queueUnsent(message: UnsentMessage): Effect.Effect<void>;
    /** Changes a queued message's status: not sent (`not-sent`), or waiting again (Try again). */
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
     * Deletes the account's files (its file, and every file kept aside for
     * it), and opens or creates none for it again until `allowAccount`,
     * and until the old files are out of the way: the person signed out,
     * or removed the account. With `keepUnsent`, for a token the app
     * dropped without the person choosing it (see `Accounts`), only the
     * server copies go: a non-empty queue stays on the disk, in a file
     * that holds only it, and in memory, until the same account signs in
     * again (`reduceToQueue`).
     */
    forgetAccount(
      accountId: string,
      options?: { readonly keepUnsent: boolean },
    ): Effect.Effect<void>;
    /** The account signed in again: its file may be created again. */
    allowAccount(accountId: string): Effect.Effect<void>;
    /**
     * For start-up, before anything reads a file: deletes the server
     * copies of every account but these (the accounts saved with a token),
     * keeping each one's unsent messages in a file that holds only them,
     * or no file when it has none (`reduceToQueue`). Also finishes what a
     * run that stopped midway left behind, and deletes what was moved
     * aside to be deleted.
     */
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
  static readonly disabled = Layer.effect(
    Cache,
    Effect.gen(function* () {
      let changed = false;
      const followers = yield* Ref.make<ReadonlyArray<Effect.Effect<void>>>([]);
      const memory = makeQueueMemory(() => {
        changed = true;
      });
      const tell = Effect.gen(function* () {
        if (!changed) {
          return;
        }
        changed = false;
        for (const follower of yield* Ref.get(followers)) {
          yield* follower;
        }
      });
      const change =
        (accountId: string) =>
        (update: (queue: ReadonlyArray<UnsentMessage>) => ReadonlyArray<UnsentMessage>) =>
          Effect.sync(() => memory.setQueue(accountId, update(memory.queueOf(accountId)))).pipe(
            Effect.andThen(tell),
          );
      const removeSaved = (key: ChannelKey, messages: ReadonlyArray<Message>) => {
        const saved = ownClientIds(key, messages);
        return change(key.accountId)((queue) =>
          withoutUnsent(queue, (entry) => isSavedIn(entry, key, saved)),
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
        // Nothing is ever on a disk here, but that is the test's choice, not
        // a failure to tell the person about.
        unsentNotSaved: Effect.succeed(new Set<string>()),
        followUnsent: (follower) => Ref.update(followers, (current) => [...current, follower]),
        queueUnsent: (message) => change(message.accountId)((queue) => withUnsent(queue, message)),
        setUnsentStatus: (accountId, clientMessageId, status, problem) =>
          change(accountId)((queue) => withStatus(queue, clientMessageId, status, problem)),
        deleteUnsent: (accountId, clientMessageIds) =>
          change(accountId)((queue) =>
            withoutUnsent(queue, (entry) => clientMessageIds.includes(entry.clientMessageId)),
          ),
        deleteUnsentOf: (accountId, workspaceId, channelId) =>
          change(accountId)((queue) =>
            withoutUnsent(queue, (entry) => isUnsentIn(entry, workspaceId, channelId)),
          ),
        forgetChannel: () => Effect.void,
        forgetWorkspace: () => Effect.void,
        // Kept in memory with `keepUnsent`, as the real cache keeps it on the disk.
        forgetAccount: (accountId, options) =>
          options?.keepUnsent === true ? Effect.void : change(accountId)(() => []),
        allowAccount: () => Effect.void,
        keepOnlyAccounts: () => Effect.void,
        startDeletingDropped: () => Effect.void,
      });
    }),
  );
}
