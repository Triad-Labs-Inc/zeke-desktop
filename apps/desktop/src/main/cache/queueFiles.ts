import path from "node:path";
import {
  attempt,
  classifyCacheFailure,
  openCacheDatabase,
  readUnsentFrom,
} from "./cacheDatabase.ts";
import {
  cacheFileExists,
  installQueueFile,
  keepUnusableCacheFile,
  keptCacheFiles,
  moveToDeletion,
  nextKeptName,
  prepareCacheFile,
  queueFileName,
  queueWritingFileName,
  renameCacheFile,
  settleStagedQueue,
} from "./cacheFiles.ts";
import { mergeQueues, type UnsentMessage } from "./unsentMessages.ts";

/**
 * Reducing an account's closed files to its send queue, for when its cache
 * must go without the person choosing it (a token rejected or answering
 * for someone else, an account not saved with a token at start-up): the
 * server copies go, the unsent messages stay, in a file that holds only
 * them. Synchronous and closure-free; `Cache.ts` calls it and decides what
 * a failure means. The names and states of the files involved are in the
 * table at the top of `cacheFiles.ts`.
 */

/**
 * Writes `queue` into a new file that holds nothing else, for the account
 * whose file is `fileName`, and closes it: written under the name of a
 * write in progress, then renamed to the name of a complete queue-only
 * file, so a write that stopped halfway is never taken for a complete one.
 * Throws when it cannot; the half-written file is moved to deletion then.
 * Run {@link settleStagedQueue} first: the rename replaces a complete
 * queue-only file that is still there.
 */
export const writeQueueFile = (
  folder: string,
  fileName: string,
  queue: ReadonlyArray<UnsentMessage>,
  maxPageCount: number | undefined,
) => {
  const writing = queueWritingFileName(fileName);
  // Left over from a write that stopped: not finished, so not needed.
  moveToDeletion(folder, writing);
  const written = attempt(() => {
    const database = openCacheDatabase(prepareCacheFile(folder, writing), { maxPageCount });
    try {
      database.replaceUnsent(queue);
    } finally {
      database.close();
    }
  });
  if (!written.ok) {
    attempt(() => moveToDeletion(folder, writing));
    throw written.error;
  }
  renameCacheFile(folder, writing, queueFileName(fileName));
};

/**
 * How many times in a row a reduction may stop on a kept file that fails
 * for a passing reason (busy, an input/output error) before it carries on
 * without it: a few, since such a failure usually passes, but not forever,
 * or one stuck file would keep the account's server copies on the disk,
 * and its new file away, for the rest of the run. The file is left in
 * place, with its queue, and carried over later (`queueKeeper.ts`).
 */
export const maxKeptFileTries = 3;

/** What {@link reduceToQueue} did. */
export interface ReducedQueue {
  /** The queue now on the disk. */
  readonly queue: ReadonlyArray<UnsentMessage>;
  /**
   * Kept files whose queue is in `queue` but which could not be moved to
   * deletion: never to be merged again, and deleted later.
   */
  readonly leftover: ReadonlyArray<string>;
  /**
   * Kept files skipped for a passing failure (`skipBusyKept`): left in
   * place, their queue not in `queue`.
   */
  readonly stuck: ReadonlyArray<string>;
}

/**
 * Reduces the closed files of the account whose file is `fileName` to
 * its queue: the server copies go, the unsent messages stay. First it
 * finishes what an earlier reduction left halfway (`settleStagedQueue`).
 * The queue is that of every file it has (its file, and its kept files,
 * oldest first), merged with `inMemory`: when `inMemoryIsWhole`, memory
 * holds the file's queue and the `alreadyHeld` kept files' already, so
 * those are not read. When the queue is not empty, a file holding only it
 * takes the place of the account's file; otherwise the file is moved to
 * deletion. Either way the kept files it read go too, and so does any
 * file whose queue cannot be read at all (damaged, not a database): it
 * holds nothing of the person's that can be recovered. A newer layout's
 * file (kept, or the account's own, which is renamed to a kept name)
 * stays as it is, for the newer app.
 *
 * Throws on a passing failure until the queue is on the disk; whatever
 * step it stopped at, the next try finishes it without losing a message.
 * A kept file that fails for a passing reason stops it too, unless
 * `skipBusyKept` (after {@link maxKeptFileTries} tries): then it is left
 * in place and named in `stuck`. Once the queue is on the disk, nothing
 * throws: the caller must adopt that queue, since a retry that trusts its
 * memory would write over it. The kept files it read are moved to
 * deletion as best it can; those that stay are named in `leftover`.
 *
 * `accountId` only labels the messages it returns: a start-up sweep
 * passes none, since it knows files by their hash alone. `now` is the
 * clock's time, for a kept file's name; `maxPageCount` is the tests' (see
 * `CacheSettings`).
 */
export const reduceToQueue = ({
  folder,
  maxPageCount,
  now,
  fileName,
  accountId,
  inMemory,
  inMemoryIsWhole,
  alreadyHeld,
  skipBusyKept,
}: {
  readonly folder: string;
  readonly maxPageCount: number | undefined;
  readonly now: number;
  readonly fileName: string;
  readonly accountId: string;
  readonly inMemory: ReadonlyArray<UnsentMessage>;
  readonly inMemoryIsWhole: boolean;
  readonly alreadyHeld: ReadonlySet<string>;
  readonly skipBusyKept: boolean;
}): ReducedQueue => {
  // A complete queue-only file from a reduction that stopped is now the
  // account's file, or a kept file read below.
  settleStagedQueue(folder, fileName, now);
  const toDelete: Array<string> = [];
  const stuck: Array<string> = [];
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
      if (!skipBusyKept) {
        throw read.error;
      }
      // Left in place with its queue, which is carried over later.
      stuck.push(kept);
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
        // An unusable file is replaced below, like any other; its queue
        // cannot be read, so nothing of the person's is lost with it.
        mainIsNewer = kind === "newer";
      }
    }
    queue = mergeQueues(queue, mergeQueues(fromFile, inMemory));
  }
  if (mainIsNewer) {
    // Kept as it is, under a kept name, for the newer app.
    keepUnusableCacheFile(folder, fileName, nextKeptName(folder, fileName, now));
  }
  if (queue.length > 0) {
    writeQueueFile(folder, fileName, queue, maxPageCount);
    installQueueFile(folder, fileName);
  } else {
    moveToDeletion(folder, fileName);
  }
  // From here on the disk holds `queue`, and the kept files read are in
  // it: a failure to move one must not throw, or the caller would keep
  // its old memory and a retry would write over this queue without them.
  const leftover = toDelete.filter((kept) => !attempt(() => moveToDeletion(folder, kept)).ok);
  return { queue, leftover, stuck };
};
