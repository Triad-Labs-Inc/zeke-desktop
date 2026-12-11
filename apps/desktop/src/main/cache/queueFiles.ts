import path from "node:path";
import {
  attempt,
  classifyCacheFailure,
  openCacheDatabase,
  readCarriedFrom,
} from "./cacheDatabase.ts";
import { type CarriedDocs, joinCarriedDocs, noCarriedDocs } from "./cacheDocs.ts";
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
 * them, with the unsent doc edits (`cacheDocs.ts`), which are the
 * person's own writing too, and the snapshots of their docs only (the
 * edits may build on what a snapshot holds). Synchronous and closure-free; `Cache.ts` calls it and decides what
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
  docs: CarriedDocs,
) => {
  const writing = queueWritingFileName(fileName);
  // Left over from a write that stopped: not finished, so not needed.
  moveToDeletion(folder, writing);
  const written = attempt(() => {
    const database = openCacheDatabase(prepareCacheFile(folder, writing), { maxPageCount });
    try {
      database.replaceUnsent(queue);
      database.docs.replaceCarried(docs);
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
  /** The unsent doc edits, and their docs' snapshots, now on the disk beside the queue. */
  readonly docs: CarriedDocs;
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
  // Oldest first, as the kept files are older than the account's file.
  let keptDocs: CarriedDocs = noCarriedDocs;
  for (const kept of keptCacheFiles(folder, fileName)) {
    // Memory holds an `alreadyHeld` file's queue, never its doc edits,
    // which live on the file only: those are read all the same.
    const held = alreadyHeld.has(kept);
    const read = attempt(() => readCarriedFrom(path.join(folder, kept), accountId));
    if (read.ok) {
      if (!held) {
        queue = mergeQueues(queue, read.value.queue);
      }
      keptDocs = joinCarriedDocs(keptDocs, read.value.docs);
      toDelete.push(kept);
      continue;
    }
    const kind = classifyCacheFailure(read.error);
    if (kind === "passing") {
      if (!skipBusyKept) {
        throw read.error;
      }
      // Left in place, which is carried over later.
      stuck.push(kept);
    }
    if (kind === "unusable") {
      // Nothing in it can be read, so nothing of the person's is lost.
      toDelete.push(kept);
    }
  }
  let mainIsNewer = false;
  let fromFile: ReadonlyArray<UnsentMessage> = [];
  let mainDocs: CarriedDocs = noCarriedDocs;
  if (cacheFileExists(folder, fileName)) {
    const read = attempt(() => readCarriedFrom(path.join(folder, fileName), accountId));
    if (read.ok) {
      fromFile = read.value.queue;
      // The doc edits live on the file only: read whatever memory holds.
      mainDocs = read.value.docs;
    } else {
      const kind = classifyCacheFailure(read.error);
      if (kind === "passing") {
        throw read.error;
      }
      // An unusable file is replaced below, like any other; nothing in it
      // can be read, so nothing of the person's is lost with it.
      mainIsNewer = kind === "newer";
    }
  }
  // When memory holds the whole queue, the file's is in it already.
  queue = mergeQueues(queue, inMemoryIsWhole ? inMemory : mergeQueues(fromFile, inMemory));
  if (mainIsNewer) {
    // Kept as it is, under a kept name, for the newer app.
    keepUnusableCacheFile(folder, fileName, nextKeptName(folder, fileName, now));
  }
  // The account's own edits first, so they keep their `seq`s; a kept
  // file's edit whose `seq` is taken gets a new one (`replaceCarried`).
  const docs = joinCarriedDocs(mainDocs, keptDocs);
  if (queue.length > 0 || docs.updates.length > 0) {
    writeQueueFile(folder, fileName, queue, maxPageCount, docs);
    installQueueFile(folder, fileName);
  } else {
    moveToDeletion(folder, fileName);
  }
  // From here on the disk holds `queue`, and the kept files read are in
  // it: a failure to move one must not throw, or the caller would keep
  // its old memory and a retry would write over this queue without them.
  const leftover = toDelete.filter((kept) => !attempt(() => moveToDeletion(folder, kept)).ok);
  return { queue, docs, leftover, stuck };
};
