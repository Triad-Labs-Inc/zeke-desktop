import { noParentText, type ParentText, parentTextOf } from "@zeke/shared/mentionClaims";
import type { ChannelView, ConversationView, Message, WorkspaceView } from "@zeke/shared";
import { filePreviewMaxSize, type PreviewKind } from "@zeke/shared/messageFileRules";
import { Clock, Context, Effect, Layer } from "effect";
import { readFile } from "node:fs/promises";
import type { ChannelKey } from "../channelKey.ts";
import {
  attempt,
  type Attempt,
  type CacheDatabase,
  classifyCacheFailure,
  describeCacheError,
  type OpenUpload,
  openCacheDatabase,
} from "./cacheDatabase.ts";
import { isChangedParent } from "./cacheMessages.ts";
import {
  accountFileNamesIn,
  cacheFileExists,
  checkCacheFolder,
  cacheFileName,
  deleteFilesMovedToDeletion,
  keepUnusableCacheFile,
  keptCacheFiles,
  moveAccountFilesToDeletion,
  moveToDeletion,
  nextKeptName,
  prepareCacheFile,
  previewsFolderName,
  previewsFolderNamesIn,
  settleStagedQueue,
} from "./cacheFiles.ts";
import type {
  MessageStretch,
  Position,
  PositionSpan,
  ThreadCursor,
  ThreadStretch,
} from "./messageRuns.ts";
import { withQueue } from "../drafts/draftBook.ts";
import { type DraftKeeper, makeDraftKeeper } from "./draftKeeper.ts";
import { disabledDocCache, type DocCacheMethods, makeDocCache } from "./docCache.ts";
import { disabledSpaceCache, makeSpaceCache, type SpaceCacheMethods } from "./spaceCache.ts";
import { maxKeptFileTries, reduceToQueue } from "./queueFiles.ts";
import { makePendingRemovals } from "./pendingRemovals.ts";
import { makePreviewStore, previewCacheMaxBytes } from "./previewFiles.ts";
import { makeQueueKeeper, type SettleReport } from "./queueKeeper.ts";
import { retentionPositionBelow } from "./retentionRuns.ts";
import {
  hasOlderExcerpt,
  isSavedIn,
  isUnsentIn,
  mergeQueues,
  ownClientIds,
  type UnsentMessage,
  type UnsentProblem,
  type UnsentStatus,
  withChannelList,
  withGone,
  withoutUnsent,
  queuedParentTexts,
  withParentTexts,
  withStatus,
  withUnsent,
  withWorkspaceList,
} from "./unsentMessages.ts";

/** A parent of queued replies, by id, with what their excerpt is built from. */
type QueuedParent = { readonly id: string } & ParentText;

/** `texts` (by id) as the parents' list `updateQueuedExcerpts` takes. */
const asParents = (texts: ReadonlyMap<string, ParentText>): ReadonlyArray<QueuedParent> =>
  [...texts].map(([id, parent]) => ({ id, ...parent }));

/** The texts of `messages` of channel `key` with their Slack names, by id, as read. */
const textsAsRead = (
  key: ChannelKey,
  messages: ReadonlyArray<Message>,
): ReadonlyMap<string, ParentText> =>
  new Map(
    messages
      .filter((message) => message.channelId === key.channelId)
      .map((message) => [message.id, parentTextOf(message)] as const),
  );

/**
 * The local cache: what the server last answered each signed-in account
 * (workspaces, channels, messages and their authors), kept on this
 * computer so the window can show it at once, even offline, and the app
 * asks the server only for what it missed; and the send queue, the
 * messages the person wrote that the server has not saved yet. The files,
 * and every state each can be in, are in the table at the top of
 * `cacheFiles.ts`; what one file holds is in `cacheDatabase.ts`.
 *
 * Who writes what, and who deletes it:
 *
 * - `Workspaces`, `Channels` and `Messages` save what the server answered
 *   them, and read it back to show before the server answers.
 * - `Accounts` deletes an account's files when the account signs out or
 *   is removed, and reduces them to the send queue when the server
 *   rejects its token, when its token answers for someone else, and, at
 *   start-up, for every account that is not saved with a token. An
 *   account forgotten this run gets no new file, and its file is not
 *   opened, until `Accounts` allows it at a new sign-in (`allowAccount`),
 *   so a late answer can never build the file of someone who signed out.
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
 * `openCacheDatabase`). A file to delete is moved to deletion at once,
 * and deleted in a background fiber; a move that fails is tried again on
 * a timer, and the file is never opened meanwhile.
 *
 * Nothing here fails. A failure is classified (`classifyCacheFailure`):
 *
 * - A file that is damaged, not a database, or of a layout this app cannot
 *   use is kept aside (`keepUnusableCacheFile`, the one recovery seam),
 *   and a new file is built; the next loads fill it. If building it fails
 *   for good, the account has no cache for the rest of the run: reads
 *   find nothing and writes do nothing, and the app works as it did
 *   without a cache. If it fails for a passing reason (a full disk),
 *   nothing is tried again for a minute, so a call does not reopen, fail
 *   and log every time.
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
 * this computer has: it is the person's own writing. The queue keeper
 * (`queueKeeper.ts`) holds it in memory for the run, says where it stands
 * against the file, and is settled with the open file before any other
 * work on it; every change is made in memory at once and written through
 * in the same call (`changeQueue`). No removal of server copies deletes
 * it: a channel or a workspace the server says is gone marks its messages
 * gone (`withGone`, `withChannelList`, `withWorkspaceList`), and a channel
 * the person has again brings them back. Only the person's Delete
 * (`deleteUnsent`), leaving (`deleteUnsentOf`), the saved messages the
 * server answered (`saveMessages`, a send's answer among them), and signing out or
 * Remove (`forgetAccount` without `keepUnsent`) take messages out. When
 * the cache must go without the person choosing it, the files are reduced
 * to the queue (`reduceToQueue` in `queueFiles.ts`), which is shown and
 * sent again only once the same account signs in.
 *
 * The image previews of messages (`previewFiles.ts`) are server copies
 * kept beside the account's file, under the same rules: kept only for a
 * message of a cached run (`savePreview`), deleted with a deleted message,
 * with a run no channel names any more (after its rows are deleted), and
 * with the account's server copies. Whole files are never kept.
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
  /**
   * For tests only: overrides SQLite's `busy_timeout` in milliseconds
   * (see `openCacheDatabase`). The app leaves it unset.
   */
  readonly busyTimeoutMillis?: number | undefined;
  /** The most bytes of image previews an account keeps; `previewCacheMaxBytes` when unset. */
  readonly previewsMaxBytes?: number | undefined;
}

/** A message that may have a preview kept: its id and its place in the channel. */
export interface PreviewMessage {
  readonly id: string;
  readonly sequence: number;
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
 * The pause before the log is truncated after a text was written over
 * (`truncateSoon`), whatever the retry timer's pause is by then: long
 * enough to take a burst of edits in one truncation.
 */
const overwrittenTruncatePause = "500 millis";

/** What a call on an account's file reports, for `withFile` to act on and log after it. */
type Problems = SettleReport;

/**
 * An account forgotten this run (`forgetAccount`): its file is never
 * opened or created until a new sign-in allows it (`allowAccount`) and its
 * old files are cleared.
 */
interface Forgotten {
  /**
   * What becomes of its files: all of them deleted (the person signed out
   * or removed the account), or reduced to the queue (the cache went
   * without the person choosing it: `reduceToQueue`).
   */
  clear: "delete" | "reduce";
  /**
   * A deletion not done yet was followed by a reduction (signed out, then
   * signed in again and the token dropped): the old files are deleted
   * first, then what memory holds now is reduced to the disk, so nothing
   * the person deleted by signing out comes back.
   */
  reduceAfterDelete: boolean;
  /** Whether that is done; until then a timer tries again (`clearAccountFiles`). */
  cleared: boolean;
  /** How many tries to clear the files failed, for `maxKeptFileTries`. */
  failedTries: number;
  /** A new sign-in allowed the account meanwhile: it is allowed once the files are cleared. */
  allowWhenCleared: boolean;
}

/** The ids of a list the server answered (workspaces or channels). */
const idsOf = (rows: ReadonlyArray<{ readonly id: string }>): ReadonlySet<string> =>
  new Set(rows.map((row) => row.id));

/** The key of a workspace in `channelSaves`. */
const channelSavesKey = (accountId: string, workspaceId: string) => `${accountId} ${workspaceId}`;

const makeCache = ({ folder, maxPageCount, busyTimeoutMillis, previewsMaxBytes }: CacheSettings) =>
  Effect.gen(function* () {
    // The background deletions and retries run in the layer's scope.
    const scope = yield* Effect.scope;
    const keeper = yield* makeQueueKeeper;
    const connections = new Map<string, Connection>();
    /** The accounts whose dropped messages are being deleted now. */
    const deleting = new Set<string>();
    /** The accounts forgotten this run (see {@link Forgotten}), until a new sign-in allows them again. */
    const forgotten = new Map<string, Forgotten>();
    // Of a sign-in lost by itself, the drafts stay as the queue does (`Forgotten`).
    const drafts = yield* makeDraftKeeper(
      folder,
      (accountId) => forgotten.get(accountId)?.clear === "delete",
    );
    /** When a passing failure was last logged, by account, for {@link passingLogInterval}. */
    const passingLogged = new Map<string, number>();
    /**
     * How many times each workspace's channel list was saved this run, by
     * `accountId workspaceId`: `keepOnlyChannels` acts only when no list
     * was saved since its request was sent.
     */
    const channelSaves = new Map<string, number>();
    /** Removals not done yet, by account. */
    const pending = makePendingRemovals();
    /** The accounts whose pending removals a timer is trying again. */
    const retrying = new Set<string>();
    /** The forgotten accounts whose files a timer is trying to clear. */
    const retryingClear = new Set<string>();
    /** The accounts whose log `truncateSoon` will truncate. */
    const truncatingSoon = new Set<string>();
    const previews = makePreviewStore({
      folder,
      maxBytes: previewsMaxBytes ?? previewCacheMaxBytes,
    });
    /** The accounts whose previews folder was swept of runs no channel names, this run. */
    const previewsSwept = new Set<string>();
    /** The accounts whose background preview walk + sweep is currently in flight. */
    const previewsStarting = new Set<string>();
    /**
     * The messages read deleted this run, per account: `savePreview` keeps
     * none of their previews, even when the write of the delete was
     * skipped (a busy file), and so the row does not say it yet.
     */
    const deletedMessages = new Map<string, Set<string>>();

    /**
     * Whether the account's queue waits to be written to its file
     * (`QueueKeeper.waitsForFile`), while the account may have a file
     * (not forgotten, not broken for the run).
     */
    const queueWaits = (accountId: string) =>
      keeper.waitsForFile(accountId) &&
      !forgotten.has(accountId) &&
      connections.get(accountId)?.kind !== "broken";

    const hasPending = (accountId: string) => queueWaits(accountId) || pending.waits(accountId);

    /**
     * Truncates the write-ahead log when a removal asked for it and
     * nothing waits to be deleted (the deletion job truncates it when it
     * ends). It stays pending while another connection holds it up.
     */
    const checkpointIfDue = (accountId: string, database: CacheDatabase) => {
      if (
        !pending.checkpointDue(accountId) ||
        deleting.has(accountId) ||
        database.hasDroppedRuns()
      ) {
        return;
      }
      if (database.checkpoint()) {
        pending.checkpointDone(accountId);
      }
    };

    /**
     * Keeps the account's closed file aside (`keepUnusableCacheFile`), and
     * builds a new one. Returns the connection to keep: when building it
     * failed for a passing reason, one paused until a minute from `now`.
     * The unsent messages are not lost with the old file: the keeper holds
     * them or carries them over (`QueueKeeper.keptAside`).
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
        keeper.keptAside(accountId, kept, kind);
        keepUnusableCacheFile(folder, fileName, kept);
        return openCacheDatabase(prepareCacheFile(folder, fileName), {
          maxPageCount,
          busyTimeoutMillis,
        });
      });
      if (built.ok) {
        // A new, empty file: nothing is left to remove.
        pending.delete(accountId);
        const settled = attempt(() => keeper.settle(accountId, built.value, folder, now, problems));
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
     * there is no file to use, and why (the account is forgotten, its file
     * is broken for the run, or it has no file on the disk); `skipped`
     * when a file may be there but cannot be used now.
     */
    type Target =
      | { readonly kind: "open"; readonly database: CacheDatabase }
      | { readonly kind: "none"; readonly reason: "forgotten" | "broken" | "no-file" }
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
      // not be cleared yet: a late answer or a timer must not read it, or
      // write into it (see `forgetAccount`).
      if (forgotten.has(accountId)) {
        return { kind: "none", reason: "forgotten" };
      }
      // A folder that cannot be listed and searched: no call touches it,
      // so the queue stays unread and nothing sends (`checkCacheFolder`).
      // It is checked on every call, so a folder that stops being usable
      // mid-run turns the cache off too, and one that becomes usable
      // again turns it back on.
      const usable = attempt(() => checkCacheFolder(folder));
      if (!usable.ok) {
        problems.passing = usable.error;
        return { kind: "skipped" };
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
        return { kind: "none", reason: "broken" };
      }
      if (held?.kind === "paused") {
        if (now < held.until) {
          return { kind: "skipped" };
        }
        connections.delete(accountId);
      }
      const fileName = cacheFileName(accountId);
      // A reduction to the queue that stopped halfway is finished first,
      // so its queue is neither missed nor shadowed by a new file.
      const settled = attempt(() => settleStagedQueue(folder, fileName, now));
      if (!settled.ok) {
        problems.passing = settled.error;
        return { kind: "skipped" };
      }
      // A read never creates a file, so an account that never saved
      // anything leaves none behind. But a kept file may be the only copy
      // of a queue (Zeke stopped after keeping a file aside and before
      // building its replacement): then the file is built, and the kept
      // files are carried over into it at the settle.
      if (!create && !cacheFileExists(folder, fileName)) {
        const kept = attempt(() => keptCacheFiles(folder, fileName));
        if (!kept.ok) {
          problems.passing = kept.error;
          return { kind: "skipped" };
        }
        if (kept.value.length === 0) {
          return { kind: "none", reason: "no-file" };
        }
      }
      const opened = attempt(() =>
        openCacheDatabase(prepareCacheFile(folder, fileName), {
          maxPageCount,
          busyTimeoutMillis,
        }),
      );
      let connection: Connection;
      if (opened.ok) {
        connection = { kind: "open", database: opened.value };
        // A file kept aside earlier (in this run or an earlier one) may
        // hold unsent messages: carried over at the settle.
        keeper.opened(accountId);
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
      return connection.kind === "broken"
        ? { kind: "none", reason: "broken" }
        : { kind: "skipped" };
    };

    /**
     * The one place a draft leaves its file for the message it became
     * (`withQueue`). Asked whenever the queue changed, or was read from its
     * file or written there, a crash just after its write included, before
     * anything of it is sent.
     */
    const queueBesideDrafts = (accountId: string, isOnFile: boolean) =>
      drafts.change(accountId, (book) => withQueue(book, keeper.queueOf(accountId), isOnFile));

    /** The accounts whose messages an earlier run left beside the drafts are in the queue again. */
    const putBack = new Set<string>();
    const putBackMessages = (accountId: string) =>
      Effect.gen(function* () {
        if (putBack.has(accountId)) {
          return;
        }
        putBack.add(accountId);
        const { messages } = yield* drafts.of(accountId);
        if (messages.length > 0) {
          // As if queued just now: the queue's file, read next, may have some of them, older.
          keeper.change(accountId, (queue) => mergeQueues(messages, queue));
          keeper.markDirty(accountId);
        }
      });

    /**
     * Runs `work` on the account's file, after the queue is settled with
     * it (`QueueKeeper.settle`) and its pending removals are done, and
     * logs what went wrong, if anything; `fallback` is the answer when
     * there is no file to use or the call failed. Only a write that may
     * start the file passes `create: true`. A pending removal that fails
     * for a passing reason does not stop `work`: reads leave out what it
     * names, so the rest of the cache still shows.
     */
    const withFile = <A>(
      accountId: string,
      options: { readonly create: boolean; readonly fallback: A },
      work: (
        database: CacheDatabase,
        /** Whether a pending removal done before `work` took rows away. */
        applied: { readonly removed: boolean },
      ) => A,
    ): Effect.Effect<A> =>
      Effect.gen(function* () {
        yield* putBackMessages(accountId);
        const now = yield* Clock.currentTimeMillis;
        const problems: Problems = {
          lines: [],
          passing: undefined,
          movedToDeletion: false,
          rowsRemoved: false,
          queueOnFile: false,
        };
        const outcome = { removed: false, textOverwritten: false };
        const result = yield* Effect.sync((): A => {
          const target = connect(accountId, options.create, now, problems);
          if (target.kind === "none") {
            // No file holds anything to remove.
            pending.delete(accountId);
            // Only a file that is not there makes memory the whole queue:
            // a forgotten account's file may hold one this run never read.
            if (target.reason === "no-file") {
              keeper.noFile(accountId);
            }
            return options.fallback;
          }
          if (target.kind === "skipped") {
            return options.fallback;
          }
          const { database } = target;
          const applied = attempt(() => {
            keeper.settle(accountId, database, folder, now, problems);
            pending.apply(accountId, database, outcome);
          });
          let done: Attempt<A>;
          if (applied.ok) {
            done = attempt(() => work(database, outcome));
          } else if (classifyCacheFailure(applied.error) === "passing") {
            problems.passing = applied.error;
            done = attempt(() => work(database, outcome));
          } else {
            done = applied;
          }
          // A text written over and not taken by `write` (a step that
          // brought the layout up to date when the file opened, for a read).
          outcome.textOverwritten = database.takeTextOverwritten();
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
        if (problems.rowsRemoved || outcome.textOverwritten) {
          // Queued text left the file, or older text was written over: it
          // leaves the write-ahead log too (the retry timer truncates it).
          pending.markCheckpointDue(accountId);
        }
        if (outcome.textOverwritten) {
          yield* truncateSoon(accountId);
        }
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
        if (problems.movedToDeletion) {
          yield* deleteInBackground("a file it kept aside");
        }
        // A pending removal done here, by a read or the timer as much as
        // by a write, may have dropped runs: their messages must be
        // deleted, or the truncation that waits for that never runs.
        if (outcome.removed) {
          yield* startDeletingIfDropped(accountId);
        }
        yield* retryIfPending(accountId);
        if (problems.queueOnFile) {
          yield* queueBesideDrafts(accountId, true);
        }
        yield* keeper.tell;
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
     * Truncates the account's log once, {@link overwrittenTruncatePause}
     * from now, after a text was written over: one truncation for a burst
     * (a call while one waits adds nothing), apart from the retry timer,
     * whose pause may have grown to {@link longestRetryPause} meanwhile and
     * would leave the earlier text in the `-wal` file that long. A
     * truncation it cannot do (a reader holds the log up) stays due, for
     * the retry timer; quitting truncates what is due (`truncateDueLogs`).
     */
    const truncateSoon = (accountId: string) =>
      Effect.gen(function* () {
        if (truncatingSoon.has(accountId)) {
          return;
        }
        truncatingSoon.add(accountId);
        yield* Effect.forkIn(
          Effect.sleep(overwrittenTruncatePause).pipe(
            Effect.andThen(Effect.sync(() => truncatingSoon.delete(accountId))),
            Effect.andThen(
              withFile(accountId, { create: false, fallback: undefined }, (database) =>
                checkpointIfDue(accountId, database),
              ),
            ),
            Effect.ensuring(Effect.sync(() => truncatingSoon.delete(accountId))),
          ),
          scope,
        );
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
            // Noted before the chunk, so a chunk that fails for a passing
            // reason (this job then stops) leaves the truncation pending,
            // and the retry timer starts this job again (`retryPending`).
            pending.markCheckpointDue(accountId);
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
        // The rows are gone: so do the previews of runs no channel names.
        yield* sweepPreviews(accountId);
      }).pipe(Effect.ensuring(Effect.sync(() => deleting.delete(accountId))));

    /**
     * Deletes the account's preview folders of runs no channel of its file
     * names any more (`PreviewStore.keepOnlyRuns`): a channel left or gone,
     * a run replaced or emptied. Nothing when the file cannot be read now.
     */
    const sweepPreviews = (accountId: string) =>
      Effect.gen(function* () {
        const runIds = yield* withFile(
          accountId,
          { create: false, fallback: undefined },
          (database): ReadonlySet<string> | undefined => database.runIds(),
        );
        if (runIds === undefined) {
          // Not read (a busy file): the next use sweeps.
          return;
        }
        previewsSwept.add(accountId);
        yield* Effect.promise(() => previews.ready(accountId));
        yield* Effect.promise(() => previews.keepOnlyRuns(accountId, runIds));
      });

    /** Before the first use of the account's previews this run: their folder is swept once. */
    const previewsReady = (accountId: string) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => previews.ready(accountId));
        if (!previewsSwept.has(accountId)) {
          yield* sweepPreviews(accountId);
        }
      });

    /**
     * Kicks off the background preview folder walk + initial sweep without
     * blocking image reads or writes on cold start. Clears `previewsStarting`
     * when finished so a sweep skipped due to a busy SQLite file retries on
     * the next use.
     */
    const startPreviewsInBackground = (accountId: string) =>
      Effect.gen(function* () {
        if (
          forgotten.has(accountId) ||
          previewsSwept.has(accountId) ||
          previewsStarting.has(accountId)
        ) {
          return;
        }
        previewsStarting.add(accountId);
        yield* Effect.forkIn(
          previewsReady(accountId).pipe(
            Effect.ignoreCause,
            Effect.ensuring(
              Effect.sync(() => {
                previewsStarting.delete(accountId);
              }),
            ),
          ),
          scope,
        );
      });

    /**
     * The previews of the deleted messages among `messages` leave the disk
     * (whatever the write of the messages does: a busy file skips that, not
     * this), so a deleted message's files go from this computer too. Run
     * before the write of the messages and again after it, so a preview
     * renamed into place between the two goes too; and the messages are
     * noted deleted for the run ({@link deletedMessages}), so none is kept
     * after.
     */
    const dropDeletedPreviews = (accountId: string, messages: ReadonlyArray<Message>) =>
      Effect.gen(function* () {
        const deleted = new Set(
          messages
            .filter((message) => message.deletedAt !== undefined && message.deletedAt !== null)
            .map((message) => message.id),
        );
        if (deleted.size === 0) {
          return;
        }
        const noted = deletedMessages.get(accountId) ?? new Set<string>();
        for (const id of deleted) {
          noted.add(id);
        }
        deletedMessages.set(accountId, noted);
        yield* Effect.promise(() => previews.ready(accountId));
        previews.removeMessages(accountId, deleted);
      });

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
     *
     * A write that put a newer text over an older one
     * (`takeTextOverwritten`: an edit, a delete, an edited or deleted
     * parent's excerpt) only marks the truncation due, for a timer of its
     * own (`truncateSoon`, about half a second): a truncation syncs the
     * whole file with `checkpoint_fullfsync`, about 8 milliseconds on a
     * Mac's disk, on the main process, and a burst of edits by others
     * would pay that once per edit. The timer truncates once for the
     * burst, and quitting truncates whatever is still due
     * (`truncateDueLogs`).
     */
    const write = (
      accountId: string,
      create: boolean,
      work: (database: CacheDatabase) => boolean,
    ) =>
      withFile(accountId, { create, fallback: false }, (database, applied) => {
        const removed = work(database);
        const overwritten = database.takeTextOverwritten();
        if (overwritten) {
          pending.markCheckpointDue(accountId);
        }
        if (removed || applied.removed) {
          pending.markCheckpointDue(accountId);
          checkpointIfDue(accountId, database);
        }
        return overwritten;
      }).pipe(
        Effect.flatMap((overwritten) => (overwritten ? truncateSoon(accountId) : Effect.void)),
        Effect.andThen(startDeletingIfDropped(accountId)),
      );

    /**
     * Truncates now every open file's write-ahead log that a truncation
     * waits for, so no text written over or removed is left in a `-wal`
     * file when the app quits before the timer comes. Also while rows of
     * dropped runs wait to be deleted: their deletion does not finish
     * after a quit, and what was written over still leaves the log.
     */
    const truncateDueLogs = Effect.sync(() => {
      for (const [accountId, connection] of connections) {
        if (connection.kind !== "open" || !pending.checkpointDue(accountId)) {
          continue;
        }
        const truncated = attempt(() => connection.database.checkpoint());
        if (truncated.ok && truncated.value) {
          pending.checkpointDone(accountId);
        }
      }
    });
    // Closing the cache (its layer's scope) truncates too.
    yield* Effect.addFinalizer(() => truncateDueLogs);

    /**
     * A removal: remembered as pending first (`note`), then done by the
     * write that follows, which does every pending removal before its own
     * work. If it cannot be done now, it stays pending (see
     * `PendingRemovals`).
     */
    const remove = (accountId: string, note: () => void) =>
      Effect.gen(function* () {
        note();
        yield* write(accountId, false, () => false);
      });

    /**
     * Deletes, in a background fiber, every file moved to deletion (`what`
     * names them in the log line when that fails). Anything left over (the
     * app quit first) is deleted at the next start (`keepOnlyAccounts`).
     */
    const deleteInBackground = (what: string) =>
      Effect.forkIn(
        Effect.tryPromise(() => deleteFilesMovedToDeletion(folder)).pipe(
          Effect.catch((error) =>
            Effect.logWarning(
              `The local cache could not delete ${what} (${describeCacheError(error.cause)}).`,
            ),
          ),
        ),
        scope,
      ).pipe(Effect.asVoid);

    /**
     * Runs `move`, which moves files to deletion, now, and deletes what it
     * moved in the background. Returns whether `move` worked; when it did
     * not, logs it, with `what` naming the files.
     */
    const deleteFiles = (what: string, move: () => void) =>
      Effect.gen(function* () {
        const moved = attempt(move);
        if (!moved.ok) {
          yield* Effect.logWarning(
            `The local cache could not delete ${what} (${describeCacheError(moved.error)}).`,
          );
        }
        yield* deleteInBackground(what);
        return moved.ok;
      });

    /**
     * Clears a forgotten account's closed files (see {@link Forgotten}):
     * deletes them all, or reduces them to the queue (`reduceToQueue`),
     * and then memory holds the queue the disk holds. When that fails, a
     * timer tries again, with a growing pause, until it works. Once done,
     * an account a new sign-in allowed meanwhile may use its file again.
     */
    const clearAccountFiles = (accountId: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const entry = forgotten.get(accountId);
        if (entry === undefined) {
          return;
        }
        if (!entry.cleared) {
          yield* clearOnce(accountId, entry);
        }
        if (entry.cleared && forgotten.get(accountId) === entry) {
          // Kept files whose queue the reduction wrote but could not move
          // to deletion: never opened for a forgotten account, so deleted
          // from here (`QueueKeeper.deleteHeldKeptFiles`).
          if (keeper.deleteHeldKeptFiles(accountId, folder).moved) {
            yield* deleteInBackground("a file it kept aside");
          }
        }
        if (needsClearing(accountId) && !retryingClear.has(accountId)) {
          retryingClear.add(accountId);
          yield* Effect.forkIn(retryClearing(accountId), scope);
        }
        yield* keeper.tell;
      });

    /**
     * Whether a forgotten account's files are still to be cleared, or kept
     * files the reduction read are still to be deleted. Once a new sign-in
     * allowed the account, its file's settle deletes those.
     */
    const needsClearing = (accountId: string) => {
      const entry = forgotten.get(accountId);
      return entry !== undefined && (!entry.cleared || keeper.holdsKeptFiles(accountId));
    };

    /** One try of {@link clearAccountFiles} at deleting or reducing the files. */
    const clearOnce = (accountId: string, entry: Forgotten) =>
      Effect.gen(function* () {
        const fileName = cacheFileName(accountId);
        const now = yield* Clock.currentTimeMillis;
        let stuck: ReadonlyArray<string> = [];
        const moved = yield* deleteFiles(
          entry.clear === "reduce" ? "the server copies of an account's file" : "an account's file",
          () => {
            // Nothing is deleted or reduced from a folder it cannot read.
            checkCacheFolder(folder);
            if (entry.clear === "delete") {
              moveAccountFilesToDeletion(folder, fileName);
              if (!entry.reduceAfterDelete) {
                return;
              }
              // The old files are gone: what memory holds now (written
              // since the sign-in) is reduced to the disk.
              entry.clear = "reduce";
              entry.reduceAfterDelete = false;
            }
            // Server copies, like the file's: the queue alone stays.
            moveToDeletion(folder, previewsFolderName(fileName));
            const reduced = reduceToQueue({
              folder,
              maxPageCount,
              now,
              fileName,
              accountId,
              ...keeper.reductionInputs(accountId),
              skipBusyKept: entry.failedTries >= maxKeptFileTries,
            });
            // At once: the disk holds this queue now (see `reduceToQueue`).
            keeper.adoptReduced(accountId, reduced.queue, reduced.leftover, reduced.stuck);
            stuck = reduced.stuck;
          },
        );
        if (stuck.length > 0) {
          yield* Effect.logWarning(
            "The local cache left a file it kept aside in place, since it could not read it; it tries it again later.",
          );
        }
        if (!moved) {
          entry.failedTries += 1;
          return;
        }
        entry.cleared = true;
        if (entry.allowWhenCleared) {
          forgotten.delete(accountId);
        }
      });

    /**
     * The timer of {@link clearAccountFiles}. One per account; it leaves
     * `retryingClear` in the same step that finds nothing left to clear
     * (`needsClearing`), so a clearing that fails right after starts a new
     * one.
     */
    const retryClearing = (accountId: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        let pause = firstRetryPause;
        while (true) {
          yield* Effect.sleep(pause);
          const done = yield* Effect.sync(() => {
            if (needsClearing(accountId)) {
              return false;
            }
            retryingClear.delete(accountId);
            return true;
          });
          if (done) {
            return;
          }
          yield* clearAccountFiles(accountId);
          pause = Math.min(pause * 2, longestRetryPause);
        }
      }).pipe(Effect.ensuring(Effect.sync(() => retryingClear.delete(accountId))));

    const read = { create: false } as const;

    /** A read of `key`'s messages, which a pending removal of it hides. */
    const readMessages = <A>(key: ChannelKey, work: (database: CacheDatabase) => A | undefined) =>
      withFile(key.accountId, { ...read, fallback: undefined }, work).pipe(
        Effect.map((found) =>
          pending.isHidden(key.accountId, key.workspaceId, key.channelId) ? undefined : found,
        ),
      );

    /**
     * A change to the account's queue: made in memory at once, then on the
     * file by `onFile` in one write, which returns whether it removed rows
     * (so the write-ahead log is truncated). `update` runs again on the
     * file's turn, after the keeper's settle may have merged the file's
     * queue in, so it must give the same result when run twice. When the
     * file could not take it, the queue waits to be written whole
     * (`QueueKeeper.markDirty`) and the retry timer starts, so it is
     * written once the disk recovers, even if no other call comes. Every
     * change to a queue on a real file goes through here.
     */
    const changeQueue = (
      accountId: string,
      options: { readonly create: boolean },
      update: (queue: ReadonlyArray<UnsentMessage>) => ReadonlyArray<UnsentMessage>,
      onFile: (database: CacheDatabase) => boolean,
    ) =>
      Effect.gen(function* () {
        // Before the change, or it would miss what an earlier run left there.
        yield* putBackMessages(accountId);
        keeper.change(accountId, update);
        if ((yield* drafts.of(accountId)).messages.length > 0) {
          // First there, or a crash after the queue's write would bring back a message the person
          // discarded. It loses none: one just added is in it, and one taken out of it was
          // discarded, or is on the server, which keeps it once should the queue's file send it again.
          yield* queueBesideDrafts(accountId, false);
        }
        let written = false;
        yield* write(accountId, options.create, (database) => {
          keeper.change(accountId, update);
          const removed = onFile(database);
          written = true;
          return removed;
        });
        if (!written) {
          keeper.markDirty(accountId);
          yield* retryIfPending(accountId);
        }
        // Not `written` alone: the file may have taken this change and still lack earlier ones.
        yield* queueBesideDrafts(accountId, !keeper.waitsForFile(accountId));
        yield* keeper.tell;
      });

    /**
     * Writes the statuses of the queued messages `update` changed: for
     * marking messages gone, or back, after the server said what the person
     * is in. Nothing is written when it changes nothing in memory. A row
     * the file lacks (a write that failed before) gets the whole queue
     * written, once memory is the whole queue; while the file is unread,
     * its own rows are left as they are, and a send of one finds out.
     */
    const changeStatuses = (
      accountId: string,
      update: (queue: ReadonlyArray<UnsentMessage>) => ReadonlyArray<UnsentMessage>,
    ) =>
      Effect.gen(function* () {
        // A late answer for a forgotten account changes nothing of it.
        if (forgotten.has(accountId)) {
          return;
        }
        const before = new Set(keeper.queueOf(accountId));
        if (update(keeper.queueOf(accountId)) === keeper.queueOf(accountId)) {
          return;
        }
        yield* changeQueue(accountId, { create: false }, update, (database) => {
          const queue = keeper.queueOf(accountId);
          const changed = queue.filter((entry) => !before.has(entry));
          if (!database.setUnsentStatuses(changed) && keeper.isWhole(accountId)) {
            return database.replaceUnsent(queue);
          }
          return false;
        });
      });

    /**
     * The ids of the account's queued messages of `key` that `messages`
     * (from the server) show saved: written by the account, in that
     * channel, with the same `clientMessageId`. While the file's queue has
     * not been read, any of the account's own ids may be on the file.
     */
    const savedIds = (key: ChannelKey, messages: ReadonlyArray<Message>) => {
      const saved = ownClientIds(key, messages);
      if (saved.size === 0 || !keeper.isWhole(key.accountId)) {
        return saved;
      }
      return new Set(
        keeper
          .queueOf(key.accountId)
          .filter((entry) => isSavedIn(entry, key, saved))
          .map((entry) => entry.clientMessageId),
      );
    };

    /**
     * A write of messages the server answered (`work`), which also takes
     * the queued messages they show saved out of the queue, in memory at
     * once and on the file in the same write (`changeQueue`).
     */
    const writeSaved = (
      key: ChannelKey,
      messages: ReadonlyArray<Message>,
      work: (database: CacheDatabase) => boolean,
    ) =>
      Effect.gen(function* () {
        yield* dropDeletedPreviews(key.accountId, messages);
        const ids = savedIds(key, messages);
        if (ids.size === 0) {
          yield* write(key.accountId, false, work);
          yield* dropDeletedPreviews(key.accountId, messages);
          return;
        }
        // Their files are sent: no longer open uploads to remove.
        const sentFiles = keeper
          .queueOf(key.accountId)
          .filter((entry) => ids.has(entry.clientMessageId))
          .flatMap((entry) => (entry.files ?? []).map((file) => file.id));
        yield* changeQueue(
          key.accountId,
          { create: false },
          (queue) => withoutUnsent(queue, (entry) => isSavedIn(entry, key, ids)),
          (database) => {
            database.deleteUnsent([...ids]);
            database.forgetOpenUploads(sentFiles);
            return work(database);
          },
        );
        yield* dropDeletedPreviews(key.accountId, messages);
      });

    /**
     * After parents of `key` were edited or deleted (`parents`, copies whose
     * text is the one now: see `saveChanges` in `cacheDatabase.ts`), the
     * queued replies to them take the excerpt of that text, empty for a
     * deleted one, in memory and on the file in one durable write
     * (`changeQueue`), so the parent's earlier text is kept nowhere on this
     * computer; the write-ahead log is then truncated a moment later, as
     * after an edit (`truncateSoon`). Nothing is written when no queued
     * reply of the channel needs it, unless the file's queue is not read
     * yet (its rows may). The statement looks only at the channel's queued
     * messages (`unsent_messages_channel_idx`): at most
     * `maxUnsentPerChannel` that count toward the caps, plus any marked
     * gone.
     */
    const updateQueuedExcerpts = (key: ChannelKey, parents: ReadonlyArray<QueuedParent>) =>
      Effect.gen(function* () {
        if (parents.length === 0 || forgotten.has(key.accountId)) {
          return;
        }
        const texts: ReadonlyMap<string, ParentText> = new Map(
          parents.map((parent) => [parent.id, parent] as const),
        );
        if (
          keeper.isWhole(key.accountId) &&
          !keeper.queueOf(key.accountId).some((entry) => hasOlderExcerpt(entry, key, texts))
        ) {
          return;
        }
        yield* changeQueue(
          key.accountId,
          { create: false },
          (queue) => withParentTexts(queue, key, texts),
          (database) => {
            database.setUnsentExcerpts(key.workspaceId, key.channelId, parents);
            return false;
          },
        );
      });

    /**
     * The messages of `messages` in channel `key` that a reply in the
     * account's queue (as memory holds it) answers: those whose excerpt a
     * read may give back.
     */
    const queuedParentsIn = (key: ChannelKey, messages: ReadonlyArray<Message>) => {
      const parentIds = new Set(
        keeper
          .queueOf(key.accountId)
          .flatMap((entry) =>
            entry.reply !== null &&
            entry.accountId === key.accountId &&
            isUnsentIn(entry, key.workspaceId, key.channelId)
              ? [entry.reply.parentMessageId]
              : [],
          ),
      );
      return parentIds.size === 0
        ? []
        : messages.filter(
            (message) => message.channelId === key.channelId && parentIds.has(message.id),
          );
    };

    /**
     * The app no longer knows which parents of `key` were deleted: its
     * saved run was emptied, or replaced (by a fresh newest page, or a
     * page that reaches past it or lies past it), so the tombstones of the
     * part dropped were never read. Every queued reply of the channel
     * takes the excerpt of its parent's text in `knownTexts` (by id: as
     * the run holds it after the read, or as read when the file said
     * nothing), else none, as for a deleted parent, in memory and on the file
     * in one durable write, with the write-ahead log truncated after, as in
     * {@link updateQueuedExcerpts}. Nothing is written when no queued reply
     * changes, unless the file's queue is not read yet.
     */
    const resetQueuedExcerpts = (key: ChannelKey, knownTexts: ReadonlyMap<string, ParentText>) =>
      Effect.gen(function* () {
        if (forgotten.has(key.accountId)) {
          return;
        }
        const update = (queue: ReadonlyArray<UnsentMessage>) =>
          withParentTexts(queue, key, queuedParentTexts(queue, key, knownTexts));
        if (
          keeper.isWhole(key.accountId) &&
          update(keeper.queueOf(key.accountId)) === keeper.queueOf(key.accountId)
        ) {
          return;
        }
        yield* changeQueue(key.accountId, { create: false }, update, (database) => {
          database.resetUnsentExcerpts(key.workspaceId, key.channelId, asParents(knownTexts));
          return false;
        });
      });

    /** Marks the WAL checkpoint due and schedules a debounced truncation (flushed at quit). */
    const scheduleCheckpoint = (accountId: string) =>
      Effect.suspend(() => {
        if (forgotten.has(accountId)) {
          return Effect.void;
        }
        pending.markCheckpointDue(accountId);
        return truncateSoon(accountId);
      });

    return Cache.of({
      drafts,
      // The doc list, snapshots and unsent doc edits (`docCache.ts`).
      ...makeDocCache({
        withFile,
        write,
        scheduleCheckpoint,
        isHidden: (accountId, workspaceId) => pending.isHidden(accountId, workspaceId),
      }),
      // The Space list and Space homes (`spaceCache.ts`).
      ...makeSpaceCache({
        withFile,
        write,
        isHidden: (accountId, workspaceId) => pending.isHidden(accountId, workspaceId),
      }),
      workspaces: (accountId) =>
        withFile(accountId, { ...read, fallback: [] }, (database) => database.workspaces()).pipe(
          Effect.map((workspaces) =>
            workspaces.filter((workspace) => !pending.isHidden(accountId, workspace.id)),
          ),
        ),
      saveWorkspaces: (accountId, workspaces) =>
        Effect.gen(function* () {
          // Noted first, like a removal: if the save is skipped (a busy or
          // full disk), a workspace the list leaves out must not stay
          // readable: reads leave it out at once, and the timer takes the
          // rows away later (see `PendingRemovals`).
          const kept: ReadonlySet<string> = new Set(workspaces.map((workspace) => workspace.id));
          pending.noteWorkspaceList(accountId, kept);
          yield* write(accountId, true, (database) => {
            const removed = database.replaceWorkspaces(workspaces);
            pending.workspaceListSaved(accountId, kept);
            return removed;
          });
          // The messages of a workspace the list leaves out cannot be sent.
          yield* changeStatuses(accountId, (queue) => withWorkspaceList(queue, kept));
          yield* drafts.keepOnlyWorkspaces(accountId, kept);
        }),
      channels: (accountId, workspaceId) =>
        Effect.gen(function* () {
          const nowMillis = yield* Clock.currentTimeMillis;
          // A preview past "Keep messages" never shows, though the disk
          // holds it until `dropRunsPastRetention` runs.
          const channels = yield* withFile(accountId, { ...read, fallback: [] }, (database) =>
            database.channels(workspaceId, (keep) => retentionPositionBelow(keep, nowMillis)),
          );
          return channels.filter(
            (channel) => !pending.isHidden(accountId, workspaceId, channel.id),
          );
        }),
      hiddenConversations: (accountId, workspaceId) =>
        Effect.gen(function* () {
          const nowMillis = yield* Clock.currentTimeMillis;
          const conversations = yield* withFile(accountId, { ...read, fallback: [] }, (database) =>
            database.hiddenConversations(workspaceId, (keep) =>
              retentionPositionBelow(keep, nowMillis),
            ),
          );
          return conversations.filter(
            (conversation) =>
              !pending.isHiddenConversationGone(accountId, workspaceId, conversation.id),
          );
        }),
      saveChannels: (accountId, workspaceId, channels, unlistedIds, hiddenConversations) =>
        Effect.gen(function* () {
          const key = channelSavesKey(accountId, workspaceId);
          channelSaves.set(key, (channelSaves.get(key) ?? 0) + 1);
          // Noted first, as for the workspaces: a skipped save still takes
          // away the channels and hidden conversations the list leaves out.
          const kept: ReadonlySet<string> = new Set(channels.map((channel) => channel.id));
          const keptHidden: ReadonlySet<string> = new Set(
            hiddenConversations.map((conversation) => conversation.id),
          );
          pending.noteChannelList(accountId, workspaceId, kept, keptHidden);
          yield* write(accountId, false, (database) => {
            const removed = database.replaceChannels(workspaceId, channels, hiddenConversations);
            pending.channelListSaved(accountId, workspaceId, kept, keptHidden);
            return removed;
          });
          // The messages of a channel the list leaves out cannot be sent,
          // unless it is a conversation the person can still reach; those
          // of a channel it names are the person's again.
          yield* changeStatuses(accountId, (queue) =>
            withChannelList(queue, workspaceId, kept, new Set(unlistedIds)),
          );
        }),
      saveConversation: ({ accountId, workspaceId, channelId }, conversation) =>
        write(accountId, false, (database) => {
          database.saveConversation(workspaceId, channelId, conversation);
          return false;
        }),
      channelSaves: (accountId, workspaceId) =>
        Effect.sync(() => channelSaves.get(channelSavesKey(accountId, workspaceId)) ?? 0),
      keepOnlyChannels: (accountId, workspaceId, channelIds, unlistedIds, savesBefore) =>
        Effect.gen(function* () {
          // A list saved since the request went out can be newer than its
          // answer (a channel just joined), so the answer gives way to it.
          if ((channelSaves.get(channelSavesKey(accountId, workspaceId)) ?? 0) !== savesBefore) {
            return;
          }
          const kept: ReadonlySet<string> = new Set(channelIds);
          yield* remove(accountId, () =>
            pending.keepOnlyChannels(accountId, workspaceId, kept, new Set(unlistedIds)),
          );
          yield* changeStatuses(accountId, (queue) =>
            withChannelList(queue, workspaceId, kept, new Set(unlistedIds)),
          );
        }),
      newestMessages: (key, limit) =>
        readMessages(key, (database) =>
          database.newestMessages(key.workspaceId, key.channelId, limit),
        ),
      messagesBefore: (key, before, limit) =>
        readMessages(key, (database) =>
          database.messagesBefore(key.workspaceId, key.channelId, before, limit),
        ),
      slackNotDeleted: (key, limit) =>
        readMessages(key, (database) =>
          database.slackNotDeleted(key.workspaceId, key.channelId, limit),
        ).pipe(Effect.map((found) => found ?? [])),
      threadPage: (key, parent, before, limit) =>
        readMessages(key, (database) =>
          database.threadPage(key.workspaceId, key.channelId, parent, before, limit),
        ),
      saveMessages: (key, stretch) =>
        Effect.gen(function* () {
          let replaced = false;
          // The texts the run now holds of the queued replies' parents the
          // stretch carries: the newer copy by `change`, never a stale read's.
          let held: ReadonlyMap<string, ParentText> | undefined;
          yield* writeSaved(key, stretch.messages, (database) => {
            replaced =
              database.saveMessages(key.workspaceId, key.channelId, stretch) === "replaced";
            held = database.heldTexts(
              key.workspaceId,
              key.channelId,
              queuedParentsIn(key, stretch.messages),
            );
            return replaced;
          });
          // A run replaced (a fresh page, or any page reaching past it or
          // lying past it) takes the tombstones of the part dropped with
          // it, never read. A fresh stretch resets even when the write was
          // skipped (no file, a busy or full disk): the app's own run was
          // replaced all the same.
          if (replaced || stretch.fresh === true) {
            yield* resetQueuedExcerpts(key, held ?? textsAsRead(key, stretch.messages));
            return;
          }
          // A parent the stretch carries gives its queued replies its
          // excerpt back (one a reset blanked only for being older than the
          // page that replaced the run).
          if (held !== undefined) {
            yield* updateQueuedExcerpts(key, asParents(held));
          }
        }),
      saveThreadPage: (key, page) =>
        Effect.gen(function* () {
          let held: ReadonlyMap<string, ParentText> | undefined;
          yield* writeSaved(key, [page.parent, ...page.replies], (database) => {
            database.saveThreadPage(key.workspaceId, key.channelId, page);
            held = database.heldTexts(
              key.workspaceId,
              key.channelId,
              queuedParentsIn(key, [page.parent]),
            );
            return false;
          });
          // The thread's parent gives its queued replies its excerpt back,
          // as the run now holds it (never a stale read's text).
          if (held !== undefined) {
            yield* updateQueuedExcerpts(key, asParents(held));
          }
        }),
      readPreview: (key, message, fileId) =>
        Effect.gen(function* () {
          const runId = yield* withFile(
            key.accountId,
            { ...read, fallback: undefined },
            (database) =>
              pending.isHidden(key.accountId, key.workspaceId, key.channelId) ||
              deletedMessages.get(key.accountId)?.has(message.id) === true
                ? undefined
                : database.previewRunOf(key.workspaceId, key.channelId, message, fileId),
          );
          if (runId === undefined) {
            return undefined;
          }
          yield* startPreviewsInBackground(key.accountId);
          const found = yield* Effect.promise(() =>
            previews.lookupDirect(key.accountId, runId, message.id, fileId),
          );
          if (found === undefined) {
            return undefined;
          }
          const bytes = yield* Effect.promise(() =>
            readFile(found.path).then(
              (contents): Uint8Array | undefined => new Uint8Array(contents),
              () => undefined,
            ),
          );
          if (forgotten.has(key.accountId)) {
            return undefined;
          }
          if (
            bytes === undefined ||
            bytes.length === 0 ||
            bytes.length > filePreviewMaxSize ||
            deletedMessages.get(key.accountId)?.has(message.id) === true
          ) {
            previews.forgetMissing(key.accountId, runId, message.id, fileId);
            return undefined;
          }
          return { kind: found.kind, bytes };
        }),
      savePreview: (key, message, fileId, kind, bytes) =>
        Effect.gen(function* () {
          if (bytes.length === 0 || bytes.length > filePreviewMaxSize) {
            return;
          }
          /**
           * The run the preview belongs to, now: checked again before the
           * rename. None for a message read deleted this run.
           */
          const runNow = (database: CacheDatabase) =>
            pending.isHidden(key.accountId, key.workspaceId, key.channelId) ||
            deletedMessages.get(key.accountId)?.has(message.id) === true
              ? undefined
              : database.previewRunOf(key.workspaceId, key.channelId, message, fileId);
          const temporary = yield* withFile(
            key.accountId,
            { create: false, fallback: undefined },
            (database) =>
              runNow(database) === undefined ? undefined : previews.prepareWrite(key.accountId),
          );
          if (temporary === undefined) {
            return;
          }
          yield* startPreviewsInBackground(key.accountId);
          const written = yield* Effect.promise(() => previews.writeTemporary(temporary, bytes));
          // Renamed into place in one synchronous step with the check, so
          // nothing (a sign-out, a dropped run, the delete of the message)
          // can come between them.
          const kept =
            written &&
            (yield* withFile(key.accountId, { create: false, fallback: false }, (database) => {
              const runId = runNow(database);
              return (
                runId !== undefined &&
                previews.finishWrite(
                  key.accountId,
                  temporary,
                  { runId, messageId: message.id, fileId },
                  kind,
                  bytes.length,
                )
              );
            }));
          if (!kept) {
            previews.discard(key.accountId, temporary);
          }
        }),
      saveSummaries: (key, messages) =>
        write(key.accountId, false, (database) => {
          database.saveSummaries(key.workspaceId, key.channelId, messages);
          return false;
        }),
      saveChanges: (key, messages, covered, deletedBefore) =>
        Effect.gen(function* () {
          // Every edited or deleted parent, when the file did not say which:
          // no file, or a write that was skipped (busy, locked, a full
          // disk), so the queued replies' excerpts follow all the same.
          yield* dropDeletedPreviews(key.accountId, messages);
          let current: ReadonlyArray<Message> = messages.filter(
            (message) => message.channelId === key.channelId && isChangedParent(message),
          );
          yield* write(key.accountId, false, (database) => {
            current = database.saveChanges(
              key.workspaceId,
              key.channelId,
              messages,
              covered,
              deletedBefore,
            );
            return false;
          });
          yield* dropDeletedPreviews(key.accountId, messages);
          yield* updateQueuedExcerpts(
            key,
            current.map((message) => ({ id: message.id, ...parentTextOf(message) })),
          );
        }),
      changesKnownOfRuns: (accountId, workspaceId) =>
        withFile(
          accountId,
          { ...read, fallback: new Map<string, number>() },
          (database): ReadonlyMap<string, number> => {
            const known = database.changesKnownOfRuns(workspaceId);
            // A channel whose removal waits is not there to catch up.
            return new Map(
              [...known].filter(
                ([channelId]) => !pending.isHidden(accountId, workspaceId, channelId),
              ),
            );
          },
        ),
      runSpanOf: (key) =>
        withFile(
          key.accountId,
          { ...read, fallback: undefined },
          (database): PositionSpan | undefined =>
            pending.isHidden(key.accountId, key.workspaceId, key.channelId)
              ? undefined
              : database.runSpanOf(key.workspaceId, key.channelId),
        ),
      emptyRun: (key) =>
        Effect.gen(function* () {
          yield* write(key.accountId, false, (database) => {
            database.emptyRun(key.workspaceId, key.channelId);
            // Its rows are deleted with the dropped runs, which truncates after.
            return false;
          });
          yield* resetQueuedExcerpts(key, new Map());
        }),
      dropRunsPastRetention: (accountId, workspaceId, nowMillis) =>
        Effect.gen(function* () {
          let dropped: ReadonlyArray<string> = [];
          yield* write(accountId, false, (database) => {
            dropped = database.dropRunsPastRetention(workspaceId, (keep) =>
              retentionPositionBelow(keep, nowMillis),
            );
            // Their rows are deleted with the dropped runs, which truncates after.
            return false;
          });
          for (const channelId of dropped) {
            yield* resetQueuedExcerpts({ accountId, workspaceId, channelId }, new Map());
          }
          return dropped;
        }),
      parentGone: (key, parentMessageId) =>
        updateQueuedExcerpts(key, [{ id: parentMessageId, ...noParentText }]),
      saveThreadSeen: (key, parentMessageId, sequence) =>
        write(key.accountId, false, (database) => {
          database.saveThreadSeen(key.workspaceId, key.channelId, parentMessageId, sequence);
          return false;
        }),
      saveMessageSaved: (key, sequence, messageId, saved) =>
        write(key.accountId, false, (database) => {
          database.saveMessageSaved(key.workspaceId, key.channelId, sequence, messageId, saved);
          return false;
        }),
      saveThreadFollow: (key, parentMessageId, following, lastSeenSequence) =>
        write(key.accountId, false, (database) => {
          database.saveThreadFollow(
            key.workspaceId,
            key.channelId,
            parentMessageId,
            following,
            lastSeenSequence,
          );
          return false;
        }),
      unsentMessages: (accountId) =>
        keeper.isWhole(accountId)
          ? Effect.sync(() => keeper.queueOf(accountId))
          : // A call on the file reads its queue (`QueueKeeper.settle`).
            withFile(accountId, { ...read, fallback: undefined }, () => undefined).pipe(
              Effect.map(() => keeper.queueOf(accountId)),
            ),
      allUnsent: Effect.sync(() => keeper.all()),
      // A broken file has nothing more to read this run.
      queueUnread: (accountId) =>
        Effect.sync(
          () => !keeper.isWhole(accountId) && connections.get(accountId)?.kind !== "broken",
        ),
      unsentNotSaved: Effect.sync(
        (): ReadonlySet<string> =>
          new Set(
            keeper
              .accounts()
              .filter(
                (accountId) =>
                  keeper.waitsForFile(accountId) || connections.get(accountId)?.kind === "broken",
              ),
          ),
      ),
      followUnsent: keeper.follow,
      recordOpenUpload: (accountId, upload) =>
        write(accountId, true, (database) => {
          database.recordOpenUpload(upload);
          return false;
        }),
      forgetOpenUploads: (accountId, fileIds) =>
        fileIds.length === 0
          ? Effect.void
          : write(accountId, false, (database) => {
              database.forgetOpenUploads(fileIds);
              return false;
            }),
      openUploads: (accountId) =>
        withFile(accountId, { ...read, fallback: [] as ReadonlyArray<OpenUpload> }, (database) =>
          database.openUploads(),
        ),
      queueUnsent: (message) =>
        changeQueue(
          message.accountId,
          { create: true },
          (queue) => withUnsent(queue, message),
          (database) => {
            database.saveUnsent(message);
            return false;
          },
        ),
      setUnsentStatus: (accountId, clientMessageId, status, problem) =>
        changeQueue(
          accountId,
          { create: true },
          (queue) => withStatus(queue, clientMessageId, status, problem),
          (database) => {
            const entry = keeper
              .queueOf(accountId)
              .find((candidate) => candidate.clientMessageId === clientMessageId);
            if (
              entry !== undefined &&
              !database.setUnsentStatuses([entry]) &&
              keeper.isWhole(accountId)
            ) {
              // Not on the file (a write that failed before): the whole
              // queue is written, so it keeps its place. While the file is
              // unread, memory is not the whole queue, so it waits for the
              // file to be read, which merges it in.
              return database.replaceUnsent(keeper.queueOf(accountId));
            }
            return false;
          },
        ),
      deleteUnsent: (accountId, clientMessageIds) =>
        changeQueue(
          accountId,
          { create: true },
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
          { create: true },
          (queue) => withoutUnsent(queue, (entry) => isUnsentIn(entry, workspaceId, channelId)),
          (database) => database.deleteUnsentOf(workspaceId, channelId),
        ),
      forgetChannel: (key) =>
        Effect.gen(function* () {
          yield* remove(key.accountId, () =>
            pending.removeChannel(key.accountId, key.workspaceId, key.channelId),
          );
          yield* changeStatuses(key.accountId, (queue) =>
            withGone(queue, key.workspaceId, key.channelId),
          );
        }),
      forgetWorkspace: (accountId, workspaceId) =>
        Effect.gen(function* () {
          yield* remove(accountId, () => pending.removeWorkspace(accountId, workspaceId));
          yield* changeStatuses(accountId, (queue) => withGone(queue, workspaceId));
          yield* drafts.leaveWorkspace(accountId, workspaceId);
        }),
      forgetAccount: (accountId, options) =>
        Effect.gen(function* () {
          const keepUnsent = options?.keepUnsent === true;
          if (keepUnsent) {
            // Read the file's queue first, if this run has not, and carry
            // over its kept files, so memory holds the queue the files are
            // reduced to. When that is skipped (a busy file), the reduction
            // reads the files itself.
            yield* withFile(accountId, { ...read, fallback: undefined }, () => undefined);
          } else {
            keeper.forget(accountId);
          }
          // All of this before the files are cleared, which can fail: from
          // here on nothing opens the file (`connect`) and nothing is
          // pending for it.
          pending.delete(accountId);
          previews.forget(accountId);
          previewsSwept.delete(accountId);
          previewsStarting.delete(accountId);
          deletedMessages.delete(accountId);
          const before = forgotten.get(accountId);
          if (keepUnsent && before !== undefined && !before.cleared && before.clear === "delete") {
            // The files of a sign-out are not deleted yet: they go first,
            // or the reduction would read back what signing out deleted.
            before.reduceAfterDelete = true;
            before.allowWhenCleared = false;
          } else {
            forgotten.set(accountId, {
              clear: keepUnsent ? "reduce" : "delete",
              reduceAfterDelete: false,
              cleared: false,
              failedTries: 0,
              allowWhenCleared: false,
            });
          }
          if (!keepUnsent) {
            yield* drafts.forget(accountId);
          }
          close(accountId);
          yield* clearAccountFiles(accountId);
        }),
      allowAccount: (accountId) =>
        Effect.gen(function* () {
          const entry = forgotten.get(accountId);
          if (entry !== undefined && !entry.cleared) {
            // The old files must be cleared before the name is used again:
            // try now, else the timer allows the account once it has.
            entry.allowWhenCleared = true;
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
          // A folder that is there but cannot be listed and searched (no
          // permission) may hold files: nothing is deleted, and every call
          // on an account's file is skipped while it stays so (`connect`),
          // so each queue there stays unread and nothing sends. Calls use
          // the folder again once it can be used, but this clean-up is not
          // run again that run.
          const listed = attempt(() => {
            checkCacheFolder(folder);
            return {
              files: accountFileNamesIn(folder),
              previews: previewsFolderNamesIn(folder),
            };
          });
          if (!listed.ok) {
            yield* Effect.logWarning(
              `The local cache could not read its folder (${describeCacheError(listed.error)}); it leaves every file as it is.`,
            );
            return;
          }
          const failed = yield* Effect.sync(() => {
            // Accounts this run knows by id (none at start-up, usually).
            const known = new Map<string, string>();
            for (const accountId of [...connections.keys(), ...keeper.accounts()]) {
              known.set(cacheFileName(accountId), accountId);
            }
            let failures = 0;
            let lastError: unknown;
            // The previews of an account not saved are server copies: they
            // go, even when no other file of it is left.
            for (const fileName of listed.value.previews) {
              if (!keep.has(fileName)) {
                const moved = attempt(() => moveToDeletion(folder, previewsFolderName(fileName)));
                if (!moved.ok) {
                  failures += 1;
                  lastError = moved.error;
                }
              }
            }
            for (const fileName of listed.value.files) {
              if (keep.has(fileName)) {
                // Its file opens at its first call, which finishes a
                // reduction left halfway too; done here as well, so a
                // queue-only file waits on the disk under one name only.
                const settled = attempt(() => settleStagedQueue(folder, fileName, now));
                if (!settled.ok) {
                  failures += 1;
                  lastError = settled.error;
                }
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
                  ...(accountId === undefined
                    ? { inMemory: [], inMemoryIsWhole: false, alreadyHeld: new Set<string>() }
                    : keeper.reductionInputs(accountId)),
                  // One try per start: a busy kept file waits for the next.
                  skipBusyKept: false,
                }),
              );
              if (!reduced.ok) {
                // Its server copies stay until a later start manages it;
                // nothing shows them for an account with no token.
                failures += 1;
                lastError = reduced.error;
                continue;
              }
              // Kept files left over: for an account this run knows, held
              // (never merged again) and deleted at its file's next
              // settle; for one known by its hash alone, read again by
              // the next reduction or carry-over, which only finds copies
              // of messages in this queue, since nothing changes it before.
              if (accountId !== undefined) {
                keeper.adoptReduced(
                  accountId,
                  reduced.value.queue,
                  reduced.value.leftover,
                  reduced.value.stuck,
                );
              }
            }
            return failures === 0 ? undefined : lastError;
          });
          if (failed !== undefined) {
            yield* Effect.logWarning(
              `The local cache could not delete the files of accounts that are not saved (${describeCacheError(failed)}).`,
            );
          }
          yield* deleteInBackground("the files of accounts that are not saved");
          yield* keeper.tell;
        }),
      startDeletingDropped: (accountIds) =>
        Effect.forEach(accountIds, startDeletingIfDropped, { discard: true }),
      truncateDueLogs,
    });
  });

export class Cache extends Context.Service<
  Cache,
  DocCacheMethods &
    SpaceCacheMethods & {
      /** What the person typed and has not sent, in a file of its own (`draftKeeper.ts`). */
      readonly drafts: DraftKeeper;
      /** The account's workspaces as last saved, in the server's order; empty for none. */
      workspaces(accountId: string): Effect.Effect<ReadonlyArray<WorkspaceView>>;
      /**
       * Makes the account's workspaces a list the server just answered. A
       * workspace no longer in it loses its channels and messages, and its
       * unsent messages are marked gone. The one
       * write that creates the account's file, except for an account whose
       * file was deleted this run and not allowed again (`allowAccount`).
       */
      saveWorkspaces(
        accountId: string,
        workspaces: ReadonlyArray<WorkspaceView>,
      ): Effect.Effect<void>;
      /**
       * The person's channels in the workspace as last saved, their
       * conversations among them, in the server's order (those by newest
       * entry, `saveConversation`'s included).
       */
      channels(accountId: string, workspaceId: string): Effect.Effect<ReadonlyArray<ChannelView>>;
      /**
       * The conversations the person hid in the workspace that the DMs list
       * shows, as last saved with the channels, newest entry first.
       */
      hiddenConversations(
        accountId: string,
        workspaceId: string,
      ): Effect.Effect<ReadonlyArray<ChannelView>>;
      /**
       * Makes the workspace's channels a list the server just answered; a
       * channel no longer in it loses its messages, and its unsent messages
       * are marked gone unless it is one of the conversations the person can
       * still reach out of the list (`unlistedIds`), while those of a listed
       * channel marked gone are the person's again (`withChannelList`).
       * `hiddenConversations` replaces the hidden conversations the DMs
       * list shows. Only for a workspace in the saved
       * list, so nothing a clean-up removed comes back.
       */
      saveChannels(
        accountId: string,
        workspaceId: string,
        channels: ReadonlyArray<ChannelView>,
        unlistedIds: ReadonlyArray<string>,
        hiddenConversations: ReadonlyArray<ChannelView>,
      ): Effect.Effect<void>;
      /**
       * Saves `conversation` on the row of `key`, a listed conversation
       * whose last entry moved on since its list was saved, and nothing
       * else; nothing for a conversation the cache does not hold.
       */
      saveConversation(key: ChannelKey, conversation: ConversationView): Effect.Effect<void>;
      /**
       * How many times the workspace's channel list was saved this run: read
       * it before a request whose answer is passed to `keepOnlyChannels`.
       */
      channelSaves(accountId: string, workspaceId: string): Effect.Effect<number>;
      /**
       * The server answered that, in the workspace, the person is in exactly
       * the channels `channelIds` names (the latest sequences): every other
       * cached channel goes, with its messages, and so do the unsent
       * messages of a channel in neither that nor `unlistedIds` (as for
       * `saveChannels`), and a cached hidden conversation `unlistedIds`
       * leaves out. Nothing happens when the workspace's channel list
       * was saved since `savesBefore` was read (`channelSaves`), since that
       * list may be newer than this answer.
       */
      keepOnlyChannels(
        accountId: string,
        workspaceId: string,
        channelIds: ReadonlyArray<string>,
        unlistedIds: ReadonlyArray<string>,
        savesBefore: number,
      ): Effect.Effect<void>;
      /**
       * The newest `limit` saved main-list messages of the channel, as a
       * stretch read without replies (`messageRuns.ts`); `undefined` for none.
       */
      newestMessages(key: ChannelKey, limit: number): Effect.Effect<MessageStretch | undefined>;
      /**
       * The newest `limit` saved messages of the channel deleted in Zeke
       * whose delete did not reach Slack, so "Not deleted in Slack" shows
       * again when the channel opens, after a restart too; none for none.
       */
      slackNotDeleted(key: ChannelKey, limit: number): Effect.Effect<ReadonlyArray<Message>>;
      /**
       * The `limit` saved main-list messages just before position `before`,
       * as a stretch ending at `before - 1`; `undefined` when the saved run
       * does not reach `before - 1`, so they would not continue the list.
       */
      messagesBefore(
        key: ChannelKey,
        before: Position,
        limit: number,
      ): Effect.Effect<MessageStretch | undefined>;
      /**
       * The thread of `parent` as the saved run holds it: the parent and up
       * to `limit` of the newest replies known, or those just before the
       * reply `before` names, with the span they claim; the parent alone
       * when nothing is known of its replies; `undefined` when the run does
       * not hold it.
       */
      threadPage(
        key: ChannelKey,
        parent: { readonly id: string; readonly sequence: number },
        before: ThreadCursor | undefined,
        limit: number,
      ): Effect.Effect<ThreadStretch | undefined>;
      /**
       * Adds a stretch the server answered for the channel, by the rule of
       * `messageRuns.ts`. Only for a channel in the saved list: a channel the
       * person only views is not kept. Whatever the channel, an unsent
       * message of the account that one of them shows saved (same channel,
       * same `clientMessageId`, written by the account) leaves the queue, so
       * one whose send's answer was lost leaves it at the next load. A send's
       * answer is saved here too (`sentStretch`), and leaves the queue the same way.
       * The queued replies of the channel take their parents' excerpts as
       * the run then holds them: every one when the run was replaced (none
       * for a parent the stretch does not carry, since a delete in the part
       * dropped is never read), else those whose parent the stretch carries.
       */
      saveMessages(key: ChannelKey, stretch: MessageStretch): Effect.Effect<void>;
      /**
       * Adds a page of a thread the server answered to the saved run, its
       * parent with it, by the rule of `messageRuns.ts`
       * (`knowledgeAfterThreadPage`); like `saveMessages`, the person's
       * replies it shows saved leave the queue in the same write; the queued
       * replies to its parent take its excerpt as the run then holds it.
       */
      saveThreadPage(key: ChannelKey, page: ThreadStretch): Effect.Effect<void>;
      /**
       * The person has seen the thread of `parentMessageId` in channel `key`
       * up to `sequence` (the mark's answer, another computer's notice):
       * moved forward on its parent in the channel's saved run, whether or
       * not the channel is on screen, so a channel opened from the cache
       * does not show the thread "New" again. Never back; nothing when the
       * run does not hold the parent.
       */
      saveThreadSeen(
        key: ChannelKey,
        parentMessageId: string,
        sequence: number,
      ): Effect.Effect<void>;
      /**
       * The person saved or unsaved message `messageId` at `sequence` of
       * channel `key` on this computer: written on its row in the channel's
       * saved run, so the channel opened from the cache shows it at once.
       * Nothing when the run does not hold it.
       */
      saveMessageSaved(
        key: ChannelKey,
        sequence: number | undefined,
        messageId: string,
        saved: boolean,
      ): Effect.Effect<void>;
      /**
       * The person followed or unfollowed the thread of `parentMessageId` in
       * channel `key` (their own answer, another computer's notice): written
       * on its parent in the channel's saved run as said, on screen or not,
       * so an unfollow stays off when the channel opens from the cache; a
       * follow moves the seen position forward to `lastSeenSequence`.
       * Nothing when the run does not hold the parent.
       */
      saveThreadFollow(
        key: ChannelKey,
        parentMessageId: string,
        following: boolean,
        lastSeenSequence: number,
      ): Effect.Effect<void>;
      /**
       * The image preview of `fileId` kept on this computer for `message` of
       * channel `key`, with its kind as the server answered it; `undefined`
       * when none is kept, or the channel's saved run does not hold the
       * message sent with that file (a channel only viewed keeps none).
       */
      readPreview(
        key: ChannelKey,
        message: PreviewMessage,
        fileId: string,
      ): Effect.Effect<{ readonly kind: PreviewKind; readonly bytes: Uint8Array } | undefined>;
      /**
       * Keeps the preview of `fileId` the server answered, for `message` of
       * channel `key`, only while the saved run holds the message, not
       * deleted, sent with that file; least recently used previews go past
       * the limit (`previewFiles.ts`).
       */
      savePreview(
        key: ChannelKey,
        message: PreviewMessage,
        fileId: string,
        kind: PreviewKind,
        bytes: Uint8Array,
      ): Effect.Effect<void>;
      /**
       * Moves forward, on the parents the channel's saved run holds, every
       * thread summary `messages` tell of (and what the person has seen of
       * each), by the forward-only rules of `cacheMessages.ts`. No message is
       * added and the run is never replaced: for a page read only for what
       * moves without a `change`.
       */
      saveSummaries(key: ChannelKey, messages: ReadonlyArray<Message>): Effect.Effect<void>;
      /**
       * Messages of channel `key` read again after a change (an edit's or a
       * delete's answer, a page of the catch-up of changes): each row of the
       * saved run takes the newer copy by `change` (a deleted one keeps no
       * text, and the write-ahead log is truncated after it, so the text
       * leaves the files), a changed parent's replies their new excerpt (its
       * queued replies in the send queue too, `updateQueuedExcerpts`),
       * and, with `covered` (every change after `from` up to `reached`), what
       * the run knows of its changes moves forward by the rule of
       * `messageRuns.ts`. Nothing is added, but a tombstone for a dropped
       * message inside the run's span (`cacheMessages.ts`). `deletedBefore`
       * are sequences of the channel read deleted earlier in the same
       * catch-up: a page can end between a deleted reply and its parent's
       * copy, and a reply outside the span leaves no tombstone to tell the
       * parent's summary is out of date.
       */
      saveChanges(
        key: ChannelKey,
        messages: ReadonlyArray<Message>,
        covered: { readonly from: number; readonly reached: number } | undefined,
        deletedBefore?: ReadonlySet<number>,
      ): Effect.Effect<void>;
      /**
       * How far the changes are known of each saved channel of the
       * workspace whose run holds messages, by channel id (none when the file
       * cannot be read): for the catch-up of changes of the channels not on
       * screen, so a delete's text leaves the file there too.
       */
      changesKnownOfRuns(
        accountId: string,
        workspaceId: string,
      ): Effect.Effect<ReadonlyMap<string, number>>;
      /**
       * The span of channel `key`'s saved run, `undefined` with none (or when
       * the file cannot be read): the catch-up of changes of a channel not on
       * screen tells the Slack history copy's rows below it (`pageBelowRun`).
       */
      runSpanOf(key: ChannelKey): Effect.Effect<PositionSpan | undefined>;
      /**
       * Drops the saved run of channel `key` for an empty one, its rows
       * deleted in the background with the write-ahead log truncated after:
       * its changes are too far behind to catch up, so the next open loads it
       * from the server.
       */
      emptyRun(key: ChannelKey): Effect.Effect<void>;
      /**
       * Drops, as {@link emptyRun} does, the saved run of every channel of
       * the workspace that still holds a message with its text older than
       * what the channel keeps ("Keep messages", by the rules of
       * `retentionRuns.ts`, seen from `nowMillis`), so its text leaves the
       * disk although the catch-up has not reached it. Answers the channels
       * whose runs it dropped (none when the file cannot be used).
       */
      dropRunsPastRetention(
        accountId: string,
        workspaceId: string,
        nowMillis: number,
      ): Effect.Effect<ReadonlyArray<string>>;
      /**
       * Message `parentMessageId` of `key` is gone (its thread answered
       * `MessageNotFound`): the queued replies to it keep no excerpt of it,
       * as for a deleted parent (`updateQueuedExcerpts`).
       */
      parentGone(key: ChannelKey, parentMessageId: string): Effect.Effect<void>;
      /**
       * The account's unsent messages, in the order written. The first call
       * for an account reads them from its file; later calls answer from
       * memory.
       */
      unsentMessages(accountId: string): Effect.Effect<ReadonlyArray<UnsentMessage>>;
      /** Every account's unsent messages this run has read or queued, from memory. */
      readonly allUnsent: Effect.Effect<ReadonlyArray<UnsentMessage>>;
      /**
       * Whether the account's file may hold unsent messages this run has
       * not read yet (it was busy, the cache folder cannot be listed and
       * searched, or its account is forgotten and not cleared): its queue
       * in memory is not the whole queue. Sending waits meanwhile, so the
       * older messages go first, and the window does not say there is
       * nothing unsent.
       *
       * Only the account's own file counts. A kept file that is busy while
       * its queue is carried over (`QueueKeeper.settle`) does not stop
       * sending: it is read again later, so its older messages can go after
       * newer ones of the same channel. Accepted: one stuck kept file would
       * otherwise hold up every message of the account.
       */
      queueUnread(accountId: string): Effect.Effect<boolean>;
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
       * Records an upload of the account's just started on the server
       * (`open_uploads`, layout 12), so a later start can remove it if
       * nothing sends it: each holds one of the person's open-upload slots.
       * A saved message's files are forgotten with it (`saveMessages`).
       */
      recordOpenUpload(accountId: string, upload: OpenUpload): Effect.Effect<void>;
      /** Forgets recorded uploads the server removed or no longer holds. */
      forgetOpenUploads(accountId: string, fileIds: ReadonlyArray<string>): Effect.Effect<void>;
      /** The account's recorded open uploads, oldest first; none without a usable file. */
      openUploads(accountId: string): Effect.Effect<ReadonlyArray<OpenUpload>>;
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
      /**
       * Takes messages out of the account's queue: the person deleted them
       * (a message the server saved leaves through `saveMessages`).
       */
      deleteUnsent(accountId: string, clientMessageIds: ReadonlyArray<string>): Effect.Effect<void>;
      /**
       * Takes a channel's unsent messages out of the queue, or a whole
       * workspace's without `channelId`: the person left it, after the
       * window warned them. Not for a channel or workspace found gone: those
       * keep theirs, marked gone (`forgetChannel`, `forgetWorkspace`).
       */
      deleteUnsentOf(
        accountId: string,
        workspaceId: string,
        channelId?: string,
      ): Effect.Effect<void>;
      /**
       * Takes a channel and its messages away: the person left it, or it is
       * gone for them. Its unsent messages stay, marked gone (`withGone`),
       * and come back to the channel if a later list names it.
       */
      forgetChannel(key: ChannelKey): Effect.Effect<void>;
      /** Takes a workspace, its channels and their messages away, likewise, marking its unsent messages gone. */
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
       * run that stopped midway left behind, and deletes what was moved to
       * deletion.
       */
      keepOnlyAccounts(accountIds: ReadonlyArray<string>): Effect.Effect<void>;
      /**
       * Finishes, in the background, deleting what an earlier run dropped
       * and did not delete before it quit. For start-up.
       */
      startDeletingDropped(accountIds: ReadonlyArray<string>): Effect.Effect<void>;
      /**
       * For quitting, synchronous: truncates now each write-ahead log a
       * truncation waits for (a text written over waits about half a
       * second, longer while a reader holds the log up), so no earlier text
       * is left in a `-wal` file.
       */
      readonly truncateDueLogs: Effect.Effect<void>;
    }
>()("@zeke/desktop/Cache") {
  /** The cache in `settings.folder`. */
  static readonly layer = (settings: CacheSettings) => Layer.effect(Cache, makeCache(settings));

  /**
   * No cache file: reads find nothing and writes do nothing, so the app
   * works from the server alone, and the send queue lives in memory for
   * the run, in the same keeper as the real cache's (`queueKeeper.ts`),
   * with the same rules for what the server says. For tests that are not
   * about the cache.
   */
  static readonly disabled = Layer.effect(
    Cache,
    Effect.gen(function* () {
      const keeper = yield* makeQueueKeeper;
      const signedOut = new Set<string>();
      const drafts = yield* makeDraftKeeper(undefined, (accountId) => signedOut.has(accountId));
      const change = (
        accountId: string,
        update: (queue: ReadonlyArray<UnsentMessage>) => ReadonlyArray<UnsentMessage>,
      ) =>
        Effect.sync(() => keeper.change(accountId, update)).pipe(
          // Memory is all the disk there is.
          Effect.andThen(
            drafts.change(accountId, (book) => withQueue(book, keeper.queueOf(accountId), true)),
          ),
          Effect.andThen(keeper.tell),
        );
      const removeSaved = (key: ChannelKey, messages: ReadonlyArray<Message>) => {
        const saved = ownClientIds(key, messages);
        return change(key.accountId, (queue) =>
          withoutUnsent(queue, (entry) => isSavedIn(entry, key, saved)),
        );
      };
      return Cache.of({
        drafts,
        ...disabledDocCache,
        ...disabledSpaceCache,
        workspaces: () => Effect.succeed([]),
        saveWorkspaces: (accountId, workspaces) => {
          const kept = idsOf(workspaces);
          return change(accountId, (queue) => withWorkspaceList(queue, kept)).pipe(
            Effect.andThen(drafts.keepOnlyWorkspaces(accountId, kept)),
          );
        },
        channels: () => Effect.succeed([]),
        hiddenConversations: () => Effect.succeed([]),
        saveChannels: (accountId, workspaceId, channels, unlistedIds) =>
          change(accountId, (queue) =>
            withChannelList(queue, workspaceId, idsOf(channels), new Set(unlistedIds)),
          ),
        saveConversation: () => Effect.void,
        channelSaves: () => Effect.succeed(0),
        keepOnlyChannels: (accountId, workspaceId, channelIds, unlistedIds) =>
          change(accountId, (queue) =>
            withChannelList(queue, workspaceId, new Set(channelIds), new Set(unlistedIds)),
          ),
        newestMessages: () => Effect.succeed(undefined),
        messagesBefore: () => Effect.succeed(undefined),
        slackNotDeleted: () => Effect.succeed([]),
        threadPage: () => Effect.succeed(undefined),
        saveMessages: (key, stretch) => removeSaved(key, stretch.messages),
        saveThreadPage: () => Effect.void,
        saveThreadSeen: () => Effect.void,
        saveThreadFollow: () => Effect.void,
        saveMessageSaved: () => Effect.void,
        readPreview: () => Effect.succeed(undefined),
        savePreview: () => Effect.void,
        saveSummaries: () => Effect.void,
        saveChanges: () => Effect.void,
        changesKnownOfRuns: () => Effect.succeed(new Map<string, number>()),
        runSpanOf: () => Effect.succeed(undefined),
        emptyRun: () => Effect.void,
        dropRunsPastRetention: () => Effect.succeed([]),
        parentGone: (key, parentMessageId) =>
          change(key.accountId, (queue) =>
            withParentTexts(queue, key, new Map([[parentMessageId, noParentText]])),
          ),
        unsentMessages: (accountId) => Effect.sync(() => keeper.queueOf(accountId)),
        allUnsent: Effect.sync(() => keeper.all()),
        queueUnread: () => Effect.succeed(false),
        // Nothing is ever on a disk here, but that is the test's choice, not
        // a failure to tell the person about.
        unsentNotSaved: Effect.succeed(new Set<string>()),
        followUnsent: keeper.follow,
        // Nothing is kept for a later start here.
        recordOpenUpload: () => Effect.void,
        forgetOpenUploads: () => Effect.void,
        openUploads: () => Effect.succeed([]),
        queueUnsent: (message) => change(message.accountId, (queue) => withUnsent(queue, message)),
        setUnsentStatus: (accountId, clientMessageId, status, problem) =>
          change(accountId, (queue) => withStatus(queue, clientMessageId, status, problem)),
        deleteUnsent: (accountId, clientMessageIds) =>
          change(accountId, (queue) =>
            withoutUnsent(queue, (entry) => clientMessageIds.includes(entry.clientMessageId)),
          ),
        deleteUnsentOf: (accountId, workspaceId, channelId) =>
          change(accountId, (queue) =>
            withoutUnsent(queue, (entry) => isUnsentIn(entry, workspaceId, channelId)),
          ),
        forgetChannel: (key) =>
          change(key.accountId, (queue) => withGone(queue, key.workspaceId, key.channelId)),
        forgetWorkspace: (accountId, workspaceId) =>
          change(accountId, (queue) => withGone(queue, workspaceId)).pipe(
            Effect.andThen(drafts.leaveWorkspace(accountId, workspaceId)),
          ),
        // Kept in memory with `keepUnsent`, as the real cache keeps it on the disk.
        forgetAccount: (accountId, options) =>
          options?.keepUnsent === true
            ? Effect.void
            : Effect.sync(() => {
                keeper.forget(accountId);
                signedOut.add(accountId);
              }).pipe(Effect.andThen(keeper.tell), Effect.andThen(drafts.forget(accountId))),
        allowAccount: (accountId) => Effect.sync(() => void signedOut.delete(accountId)),
        keepOnlyAccounts: () => Effect.void,
        startDeletingDropped: () => Effect.void,
        truncateDueLogs: Effect.void,
      });
    }),
  );
}
