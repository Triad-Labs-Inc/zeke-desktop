import { Effect, Ref } from "effect";
import path from "node:path";
import {
  attempt,
  type CacheDatabase,
  classifyCacheFailure,
  describeCacheError,
  readCarriedFrom,
} from "./cacheDatabase.ts";
import { cacheFileName, keptCacheFiles, moveToDeletion } from "./cacheFiles.ts";
import { maxKeptFileTries } from "./queueFiles.ts";
import { mergeQueues, type UnsentMessage } from "./unsentMessages.ts";

/**
 * The send queue of each account as this run holds it: the messages in
 * memory, where they stand against the account's file, the kept files
 * whose queue memory holds already, and who follows the changes. One
 * record per account, so which combinations are possible is written here
 * once ({@link QueueFileState}). `Cache.ts` owns the files and the
 * connections, and calls {@link QueueKeeper.settle} with the open file
 * inside the same write as the change it makes, so a message the server
 * saved leaves the queue, in memory and on the file, in one cache call.
 * `Cache.disabled` uses the memory and the followers alone.
 */

/**
 * Where an account's queue in memory stands against its file:
 *
 * - `unread`: the file may hold a queue this run has not read. Memory
 *   holds only what this run queued meanwhile, none of it on the file yet,
 *   so memory is never taken for the whole queue: a reduction reads the
 *   file, and a saved message's id may be on the file.
 * - `saved`: memory holds the whole queue (read from the file, or the
 *   account had no file), and the file holds the same.
 * - `dirty`: memory holds the whole queue, and the file may hold another
 *   (a write failed, or messages were queued before the file was read):
 *   the whole queue is written at the next chance.
 *
 * Only reading the file ({@link QueueKeeper.settle}), finding there is no
 * file ({@link QueueKeeper.noFile}), a reduction to the queue
 * ({@link QueueKeeper.adoptReduced}) and signing out
 * ({@link QueueKeeper.forget}) leave `unread`.
 */
export type QueueFileState = "unread" | "saved" | "dirty";

interface AccountQueue {
  queue: ReadonlyArray<UnsentMessage>;
  file: QueueFileState;
  /**
   * The kept files whose queue memory holds already: the file the queue
   * was read from, kept aside when it could not be used, or a kept file
   * carried over whose deletion has not happened yet. Never merged again
   * (a message deleted since would come back); moved to deletion once the
   * queue is `saved`.
   */
  readonly held: Set<string>;
  /**
   * Of `held`, the kept files a reduction to the queue left over
   * (`adoptReduced`): their messages are on the account's file already,
   * written by that reduction, so they may be deleted whatever memory
   * says afterwards. A change in memory since (`dirty`) does not take
   * them off the file, and waiting for `saved` would wait for a write a
   * forgotten account's file never gets.
   */
  readonly heldOnFile: Set<string>;
  /**
   * Of the kept files, those whose unsent doc edits are on the account's
   * file (carried over, or written there by a reduction). Memory never
   * holds doc edits, so a held file stays on the disk until it is here
   * too: its doc edits are carried over at a settle even when its queue
   * is held already.
   */
  readonly docsOnFile: Set<string>;
  /** The account's kept files are to be read and carried over at the next settle. */
  rescueDue: boolean;
  /**
   * When a kept file kept failing for a passing reason: the clock's time
   * (milliseconds) from which a settle tries the kept files again, so a
   * stuck file is not opened at every cache call.
   */
  rescueAt: number | undefined;
  /** Passing failures in a row of each kept file being carried over, by name. */
  readonly keptTries: Map<string, number>;
}

/**
 * How long, in milliseconds, a kept file that failed
 * {@link maxKeptFileTries} times in a row for a passing reason waits
 * before it is tried again.
 */
export const keptFileRetryPause = 60_000;

/** What {@link QueueKeeper.settle} reports, for `Cache.ts` to act on and log. */
export interface SettleReport {
  /** Fixed sentences, logged as they are. */
  readonly lines: Array<string>;
  /** A failure that left a kept file to be tried again, if any (logged at most once a minute). */
  passing: unknown;
  /** A file was moved to deletion: delete it in the background. */
  movedToDeletion: boolean;
  /** Rows of the queue were taken off the file: truncate the write-ahead log. */
  rowsRemoved: boolean;
  /** The whole queue was read from the file or written there: every message in memory is on it. */
  queueOnFile: boolean;
}

export const makeQueueKeeper = Effect.gen(function* () {
  const records = new Map<string, AccountQueue>();
  const followers = yield* Ref.make<ReadonlyArray<Effect.Effect<void>>>([]);
  /** Whether a queue, or what `waitsForFile` says, changed since the followers last heard. */
  let changed = false;

  const recordOf = (accountId: string): AccountQueue => {
    const known = records.get(accountId);
    if (known !== undefined) {
      return known;
    }
    const created: AccountQueue = {
      queue: [],
      file: "unread",
      held: new Set(),
      heldOnFile: new Set(),
      docsOnFile: new Set(),
      rescueDue: false,
      rescueAt: undefined,
      keptTries: new Map(),
    };
    records.set(accountId, created);
    return created;
  };

  const waits = (record: AccountQueue) =>
    record.file === "dirty" || (record.file === "unread" && record.queue.length > 0);

  const setQueue = (record: AccountQueue, queue: ReadonlyArray<UnsentMessage>) => {
    if (queue === record.queue) {
      return;
    }
    record.queue = queue;
    changed = true;
  };

  const setFile = (record: AccountQueue, file: QueueFileState) => {
    const waitedBefore = waits(record);
    record.file = file;
    if (waits(record) !== waitedBefore) {
      changed = true;
    }
  };

  /**
   * Reads the account's kept files: merges their queues into memory,
   * older first (kept files are older than the account's file), and adds
   * their unsent doc edits (under their own `seq`s, which an open doc may
   * hold) and those docs' snapshots to the account's open file, durably,
   * so they are on it before the kept file goes. A kept file whose queue memory
   * holds already gives only its doc edits; one whose doc edits are on the
   * file already is skipped. One whose rows cannot be read at all
   * (damaged, not a database) holds nothing that can be recovered and does
   * hold copies of server text, so it is moved to deletion; one that fails
   * for a passing reason is kept and tried again at the next settle, and
   * after {@link maxKeptFileTries} such failures in a row only after
   * {@link keptFileRetryPause}; a newer layout's file is left alone. One
   * whose doc edits the open file cannot take is kept and tried again at
   * the next settle.
   */
  const carryOverKeptFiles = (
    accountId: string,
    record: AccountQueue,
    database: CacheDatabase,
    folder: string,
    now: number,
    report: SettleReport,
  ) => {
    let tryAgain = false;
    let pause = false;
    let carried: ReadonlyArray<UnsentMessage> = [];
    for (const kept of keptCacheFiles(folder, cacheFileName(accountId))) {
      if (record.docsOnFile.has(kept)) {
        continue;
      }
      const read = attempt(() => readCarriedFrom(path.join(folder, kept), accountId));
      if (read.ok) {
        // Not on the open file: the kept file stays, and earlier ones' queues still merge below.
        const wrote = attempt(() => database.docs.carryDocs(read.value.docs));
        if (!wrote.ok) {
          report.passing = wrote.error;
          tryAgain = true;
          continue;
        }
        record.docsOnFile.add(kept);
        if (!record.held.has(kept)) {
          carried = mergeQueues(carried, read.value.queue);
          record.held.add(kept);
        }
        record.keptTries.delete(kept);
        continue;
      }
      const kind = classifyCacheFailure(read.error);
      if (kind === "passing") {
        report.passing = read.error;
        const tries = (record.keptTries.get(kept) ?? 0) + 1;
        record.keptTries.set(kept, tries);
        if (tries < maxKeptFileTries) {
          tryAgain = true;
        } else {
          pause = true;
          if (tries === maxKeptFileTries) {
            report.lines.push(
              `The local cache could not read a file it kept aside (${describeCacheError(read.error)}); it leaves it in place and tries it again later.`,
            );
          }
        }
      } else if (kind === "unusable") {
        const moved = attempt(() => moveToDeletion(folder, kept));
        if (moved.ok) {
          record.held.delete(kept);
          record.heldOnFile.delete(kept);
          report.movedToDeletion = true;
          report.lines.push(
            `The local cache could not read a file it kept aside (${describeCacheError(read.error)}); nothing in it can be recovered, so it deletes it.`,
          );
        } else {
          report.passing = moved.error;
          tryAgain = true;
        }
      }
    }
    record.rescueDue = tryAgain;
    record.rescueAt = !tryAgain && pause ? now + keptFileRetryPause : undefined;
    if (carried.length > 0) {
      setQueue(record, mergeQueues(carried, record.queue));
      setFile(record, "dirty");
    }
  };

  /**
   * Moves the held kept files to deletion; one that cannot be moved stays
   * held, for the next try. Only once their queue is on the account's
   * file: all of them when the file holds memory's whole queue (`all`),
   * else only those a reduction wrote there (`heldOnFile`); and only once
   * their doc edits are on the file too (`docsOnFile`). Returns whether
   * one was moved.
   */
  const deleteHeld = (record: AccountQueue, folder: string, which: "all" | "on-file") => {
    let moved = false;
    for (const kept of record.held) {
      if (!record.docsOnFile.has(kept) || (which === "on-file" && !record.heldOnFile.has(kept))) {
        continue;
      }
      if (attempt(() => moveToDeletion(folder, kept)).ok) {
        record.held.delete(kept);
        record.heldOnFile.delete(kept);
        record.docsOnFile.delete(kept);
        moved = true;
      }
    }
    return moved;
  };

  const keeper = {
    /** The account's queue in memory, in the order written. */
    queueOf: (accountId: string): ReadonlyArray<UnsentMessage> =>
      records.get(accountId)?.queue ?? [],

    /** Every account's queue in memory. */
    all: (): ReadonlyArray<UnsentMessage> =>
      [...records.values()].flatMap((record) => record.queue),

    /** The accounts whose queue in memory holds a message. */
    accounts: (): ReadonlyArray<string> =>
      [...records.entries()]
        .filter(([, record]) => record.queue.length > 0)
        .map(([accountId]) => accountId),

    /** Whether memory holds the account's whole queue (not `unread`). */
    isWhole: (accountId: string) => recordOf(accountId).file !== "unread",

    /**
     * Whether memory holds messages the account's file does not, or may
     * not: they wait to be written (`dirty`, or queued while `unread`).
     */
    waitsForFile: (accountId: string) => waits(recordOf(accountId)),

    /**
     * Changes the account's queue in memory. Returns whether it changed.
     * `Cache.ts` runs the same change again on the file's turn, after
     * {@link QueueKeeper.settle} may have merged the file's queue in, so
     * a change must give the same result when run twice.
     */
    change: (
      accountId: string,
      update: (queue: ReadonlyArray<UnsentMessage>) => ReadonlyArray<UnsentMessage>,
    ) => {
      const record = recordOf(accountId);
      const before = record.queue;
      setQueue(record, update(before));
      return record.queue !== before;
    },

    /**
     * A write of the account's queue did not reach its file: the whole
     * queue is written at the next chance. While `unread` nothing changes:
     * what memory holds waits already, and memory is not the whole queue.
     */
    markDirty: (accountId: string) => {
      const record = recordOf(accountId);
      if (record.file === "saved") {
        setFile(record, "dirty");
      }
    },

    /**
     * The account has no file on the disk (`Cache.ts` checked, after
     * finishing any reduction left halfway): memory is the whole queue.
     * Never for an account whose file is there but was not opened (one
     * forgotten, one skipped), which keeps its state.
     */
    noFile: (accountId: string) => {
      const record = recordOf(accountId);
      if (record.file === "unread") {
        setFile(record, record.queue.length > 0 ? "dirty" : "saved");
      }
    },

    /** The account's file was opened: its kept files are carried over at the next settle. */
    opened: (accountId: string) => {
      recordOf(accountId).rescueDue = true;
    },

    /**
     * The account's file is about to be kept aside as `kept`, and a new
     * one built. When memory holds the whole queue and the file is of this
     * app's layout (`unusable`, not `newer`), the kept file's queue is in
     * memory already: held, written into the new file, then deleted.
     * Otherwise it is carried over at the next settle. Called before the
     * move, which can stop halfway with the file renamed already.
     */
    keptAside: (accountId: string, kept: string, kind: "unusable" | "newer") => {
      const record = recordOf(accountId);
      if (record.file !== "unread") {
        if (kind === "unusable") {
          record.held.add(kept);
        }
        // The new file starts empty: the whole queue memory holds goes
        // into it, also when the old file is a newer layout's.
        setFile(record, "dirty");
      }
      record.rescueDue = true;
    },

    /**
     * Brings the account's open file and memory in line, before any other
     * work on the file: reads the file's queue the first time (merged with
     * what this run queued meanwhile), carries over the kept files when
     * due, writes the whole queue when the file may differ, then moves the
     * held kept files to deletion once the queue is on the file. Throws
     * when the file fails; the state then says what is left to do. `now`
     * is the clock's time, in milliseconds.
     */
    settle: (
      accountId: string,
      database: CacheDatabase,
      folder: string,
      now: number,
      report: SettleReport,
    ) => {
      const record = recordOf(accountId);
      if (record.file === "unread") {
        const fromFile = database.unsentMessages(accountId);
        const queuedMeanwhile = record.queue.length > 0;
        setQueue(record, mergeQueues(fromFile, record.queue));
        setFile(record, queuedMeanwhile ? "dirty" : "saved");
        report.queueOnFile = !queuedMeanwhile;
      }
      if (record.rescueDue || (record.rescueAt !== undefined && now >= record.rescueAt)) {
        carryOverKeptFiles(accountId, record, database, folder, now, report);
      }
      if (record.file === "dirty") {
        if (database.replaceUnsent(record.queue)) {
          report.rowsRemoved = true;
        }
        setFile(record, "saved");
        report.queueOnFile = true;
      }
      if (deleteHeld(record, folder, "all")) {
        report.movedToDeletion = true;
      }
    },

    /**
     * Moves the account's held kept files to deletion: all of them when
     * memory and the disk hold the same whole queue (`saved`), else those
     * whose queue a reduction wrote to the file (`heldOnFile`). For a
     * forgotten account, whose file is not opened, so no settle does it.
     * Returns whether one was moved, and how many are left.
     */
    deleteHeldKeptFiles: (accountId: string, folder: string) => {
      const record = recordOf(accountId);
      const moved = deleteHeld(record, folder, record.file === "saved" ? "all" : "on-file");
      return { moved, left: record.held.size };
    },

    /** Whether kept files whose queue memory holds wait to be deleted. */
    holdsKeptFiles: (accountId: string) => (records.get(accountId)?.held.size ?? 0) > 0,

    /** What a reduction to the queue (`reduceToQueue`) needs to know of memory. */
    reductionInputs: (accountId: string) => {
      const record = recordOf(accountId);
      const alreadyHeld: ReadonlySet<string> = new Set(record.held);
      return { inMemory: record.queue, inMemoryIsWhole: record.file !== "unread", alreadyHeld };
    },

    /**
     * The account's files were reduced to `queue`, which the disk holds
     * now. `leftover` names the kept files whose queue is in it but which
     * are still on the disk: held, so never merged again, and deleted
     * later. `stuck` names the kept files it left in place: one whose
     * queue memory held stays held, its doc edits carried over at a later
     * settle.
     */
    adoptReduced: (
      accountId: string,
      queue: ReadonlyArray<UnsentMessage>,
      leftover: ReadonlyArray<string>,
      stuck: ReadonlyArray<string>,
    ) => {
      const record = recordOf(accountId);
      setQueue(record, queue);
      setFile(record, "saved");
      const stuckHeld = stuck.filter((kept) => record.held.has(kept));
      record.held.clear();
      record.heldOnFile.clear();
      record.docsOnFile.clear();
      for (const kept of leftover) {
        record.held.add(kept);
        record.heldOnFile.add(kept);
        record.docsOnFile.add(kept);
      }
      for (const kept of stuckHeld) {
        record.held.add(kept);
      }
      record.rescueDue = stuckHeld.length > 0;
      record.rescueAt = undefined;
      record.keptTries.clear();
    },

    /** The person signed out or removed the account: its queue goes, and a new file starts empty. */
    forget: (accountId: string) => {
      const record = recordOf(accountId);
      setQueue(record, []);
      setFile(record, "saved");
      record.held.clear();
      record.heldOnFile.clear();
      record.docsOnFile.clear();
      record.rescueDue = false;
      record.rescueAt = undefined;
      record.keptTries.clear();
    },

    /**
     * Runs `follower` after every change to a queue, or to what
     * `waitsForFile` says, once per change (see `Cache.followUnsent`).
     */
    follow: (follower: Effect.Effect<void>) =>
      Ref.update(followers, (current) => [...current, follower]),

    /** Tells the followers, when something changed since they last heard. */
    tell: Effect.gen(function* () {
      if (!changed) {
        return;
      }
      changed = false;
      for (const follower of yield* Ref.get(followers)) {
        yield* follower;
      }
    }),
  };
  return keeper;
});

export type QueueKeeper = Effect.Success<typeof makeQueueKeeper>;
