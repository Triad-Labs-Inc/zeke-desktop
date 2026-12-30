import { excerptOfParent, type ParentText } from "@zeke/shared/mentionClaims";
import {
  ChannelRetentionView,
  ChannelView,
  ConversationView,
  type Message,
  WorkspaceView,
} from "@zeke/shared";
import { isRetentionChoice, type RetentionChoice } from "@zeke/shared/messageRetention";
import { Schema } from "effect";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isChangedParent, makeMessageRows } from "./cacheMessages.ts";
import {
  allUnsentDocUpdatesSqlFor,
  type CarriedDocs,
  carriedDocSnapshotsSql,
  noCarriedDocs,
  makeDocRows,
  toCarriedDocSnapshots,
  toCarriedDocUpdates,
} from "./cacheDocs.ts";
import { cacheLayoutVersion, docsLayoutVersion, migrations } from "./cacheMigrations.ts";
import { makeSpaceRows } from "./cacheSpaces.ts";
import { detailsColumnOf, detailsOfColumn } from "./channelDetails.ts";
import {
  CacheFileUnusable,
  inTransaction,
  jsonColumn,
  numberOf,
  textOf,
  unusableOnFailure,
} from "./cacheSql.ts";
import {
  asPosition,
  changesKnownAfter,
  changesKnownAfterFeed,
  joinRun,
  lastSequenceAfter,
  type MessageStretch,
  messagesInSpan,
  type Position,
  type PositionSpan,
  runAfter,
  sentStretchAfter,
  type Sequence,
  asSequence,
  type ThreadCursor,
  type ThreadStretch,
} from "./messageRuns.ts";
import { keepOfCachedChannel, positionAtMillis, retentionLookRows } from "./retentionRuns.ts";
import type { UnsentMessage } from "./unsentMessages.ts";
import { toUnsentMessages, toUnsentRow, unsentQueueQueryFor } from "./unsentRows.ts";

/**
 * One account's local cache file, through the SQLite built into Electron's
 * Node (`node:sqlite`). This file and `cacheFiles.ts` are the only code
 * that touches the file; `Cache.ts` wraps them for the rest of the main
 * process. Everything here is synchronous and throws on any problem:
 * `Cache.ts` decides what a failure means (see {@link classifyCacheFailure}),
 * so nothing here logs.
 *
 * What the file holds is what the server last answered this account: its
 * workspaces, the channels it is in in each (its conversations among them:
 * a row whose `conversation` column holds the conversation's people), one
 * run of messages per channel (see `messageRuns.ts`; a history line with
 * its `event`, a reply with its thread, a parent with its thread's
 * summary), and the names of the messages' authors. No token ever enters
 * it. The tables, layout by layout, are in `cacheMigrations.ts`; the
 * statements on message rows in `cacheMessages.ts`.
 *
 * Runs: each channel row names its current run (`run_id`, a random id) and
 * its span of positions (`run_first`, `run_last`), and how far the channel's
 * changes are known for its rows (`changes_known`, by `changesKnownAfter` and
 * `changesKnownAfterFeed` in `messageRuns.ts`, as in the state), and every
 * message row belongs to one run. Reads go through the channel's current run only, so messages
 * of two runs can never be read as one, and only inside its span. A new
 * stretch that `joinRun` says replaces the run starts a new run; leaving a
 * channel or a workspace takes its rows away. Either way the old run's id
 * goes to `dropped_runs` at once, in the same small transaction, and its
 * messages are deleted later, a chunk at a time (`deleteDroppedChunk`),
 * so no single statement deletes thousands of rows while the main process
 * waits. The rows of a stretch must lie inside the span it claims, and
 * only those are written; nothing else checks a run's rows (its main list
 * has gaps, its plain replies being left out of reads), so a row deleted
 * behind the cache's back reads as missing, as from any copy.
 *
 * Keep every statement small and indexed: the main process waits while
 * one runs. `scripts/cache-benchmark.ts` measures them on a large file;
 * check a new statement with `EXPLAIN QUERY PLAN` (no `SCAN` of
 * `messages`, and no aggregate over a whole run).
 *
 * Never put a value in an error, a log or SQL text: values go in as bound
 * parameters only, so a message's text cannot reach a log through a
 * SQLite error message.
 */

/**
 * What a failure means for the file:
 *
 * - `unusable`: the file is damaged, not a database, or a layout this app
 *   neither made nor can bring up to date. Moved aside and built again;
 *   its unsent messages are carried over when they can be read.
 * - `newer`: a newer app's layout, after a downgrade. Moved aside and
 *   kept as it is, never read or deleted by this app (the newer app reads
 *   it again; see `Cache.ts`), and a new file is built.
 * - `passing`: busy, locked, a full disk, an input/output error, no
 *   permission, out of memory, or anything else this module cannot tell
 *   apart. The call is skipped and the file kept, since nothing says it
 *   is damaged; the next call tries again.
 */
export type CacheFailureKind = "unusable" | "newer" | "passing";

/** SQLite's primary result codes that say the file itself is unusable. */
const unusableSqliteCodes = new Set([
  // SQLITE_ERROR: a statement this module wrote does not fit the file's
  // tables (one is missing, or not as this app made it). The SQL is fixed,
  // so only a file changed by another hand gets here.
  1,
  // SQLITE_CORRUPT
  11,
  // SQLITE_NOTADB
  26,
]);

export const classifyCacheFailure = (error: unknown): CacheFailureKind => {
  if (error instanceof CacheFileUnusable) {
    return error.reason === "newer-layout" ? "newer" : "unusable";
  }
  if (typeof error === "object" && error !== null && "errcode" in error) {
    const { errcode } = error;
    // Extended result codes keep the primary code in the low byte.
    if (typeof errcode === "number" && unusableSqliteCodes.has(errcode & 0xff)) {
      return "unusable";
    }
  }
  return "passing";
};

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

export type Attempt<A> =
  { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: unknown };

/** Runs `work`, and returns its value or what it threw, for callers that classify failures. */
export const attempt = <A>(work: () => A): Attempt<A> => {
  try {
    return { ok: true, value: work() };
  } catch (error) {
    return { ok: false, error };
  }
};

const decodeWorkspaces = unusableOnFailure(Schema.decodeUnknownSync(Schema.Array(WorkspaceView)));
const decodeChannels = unusableOnFailure(Schema.decodeUnknownSync(Schema.Array(ChannelView)));
const decodeChannelRetention = unusableOnFailure(
  Schema.decodeUnknownSync(Schema.NullOr(ChannelRetentionView)),
);
const encodeConversation = Schema.encodeSync(ConversationView);
const encodeChannelView = Schema.encodeSync(ChannelView);

/**
 * Each conversation's preview among `views` by its id: when its newest
 * entry was saved, and the words of its preview. A channel, or a
 * conversation with no preview, is not in it.
 */
const previewsOf = (views: ReadonlyArray<ChannelView>) => {
  const previews = new Map<
    string,
    { readonly lastEntryAt: number | null; readonly text: string }
  >();
  for (const view of views) {
    const preview = view.conversation?.lastEntryPreview;
    if (view.conversation !== null && preview !== undefined && preview !== null) {
      previews.set(view.id, {
        lastEntryAt: view.conversation.lastEntryAt?.epochMilliseconds ?? null,
        text: preview.text,
      });
    }
  }
  return previews;
};

/** Where a view stands in {@link inEntryOrder}: higher first. */
const entryRankOf = ({ conversation }: ChannelView) =>
  conversation === null || conversation.isNotes
    ? Number.POSITIVE_INFINITY
    : (conversation.lastEntryAt?.epochMilliseconds ?? Number.MAX_VALUE);

/**
 * `views`, a list in its saved order, with its conversations by newest
 * entry again, as the server orders them: `saveConversation` moves one on
 * without writing the places of the others. The notes stay first, one with
 * no entry counts as the newest (as in the window), and ties keep the
 * saved order.
 */
const inEntryOrder = (views: ReadonlyArray<ChannelView>): ReadonlyArray<ChannelView> => {
  return views.toSorted((left, right) => {
    const [ofLeft, ofRight] = [entryRankOf(left), entryRankOf(right)];
    return ofLeft === ofRight ? 0 : ofRight - ofLeft;
  });
};

/**
 * Turns "Keep messages" into the position below which a cached message's
 * text must be gone (`retentionPositionBelow`; `undefined`: forever).
 */
type RetentionPositionBelow = (keep: RetentionChoice) => number | undefined;

/**
 * Whether `view`'s preview (a conversation's last entry, in words) is past
 * what it keeps: its newest entry was saved before `positionBelow` says
 * a message's text may stay.
 */
const isPreviewPastRetention = (
  view: ChannelView,
  workspaceKeep: RetentionChoice | undefined,
  positionBelow: RetentionPositionBelow,
) => {
  const conversation = view.conversation;
  if (
    conversation === null ||
    conversation.lastEntryPreview === undefined ||
    conversation.lastEntryPreview === null ||
    conversation.lastEntryAt === null
  ) {
    return false;
  }
  const below = positionBelow(keepOfCachedChannel(view.messageRetention?.own, workspaceKeep));
  return (
    below !== undefined && positionAtMillis(conversation.lastEntryAt.epochMilliseconds) < below
  );
};

/** `view` without its conversation's preview. */
const withoutPreview = (view: ChannelView): ChannelView => {
  if (view.conversation === null) {
    return view;
  }
  const { lastEntryPreview: _expired, ...conversation } = view.conversation;
  return { ...view, conversation };
};

/**
 * Reads only what a file holds of the person's own writing, the queue of
 * unsent messages and the unsent doc edits with their docs' snapshots
 * (`cacheDocs.ts`), from the file
 * at `filePath`: a file kept aside because it could not be used, or the
 * file of an account whose cache must go (see `Cache.ts`). It changes
 * nothing in it: it is opened read-only, so not even closing it can write
 * to it (a read-write connection may fold the write-ahead log into the
 * file when it closes). Whatever else in the file is damaged, these may
 * still be readable: a doc table that cannot be read gives no doc edits
 * rather than costing the queue. A layout before a table has none of it (empty); a
 * newer layout than this app's is not read at all (throws
 * {@link CacheFileUnusable} `newer-layout`): its rows may not mean what
 * this app thinks, and the newer app reads them back itself. Throws when
 * the file or a table cannot be read.
 */
export const readCarriedFrom = (filePath: string, accountId: string) => {
  const database = new DatabaseSync(filePath, { readOnly: true });
  try {
    database.exec(`PRAGMA busy_timeout = ${busyTimeoutMillis}`);
    const version = layoutOf(database);
    if (version > cacheLayoutVersion) {
      throw new CacheFileUnusable("newer-layout");
    }
    const queue =
      version < 2
        ? []
        : toUnsentMessages(database.prepare(unsentQueueQueryFor(version)).all(), accountId);
    let docs: CarriedDocs = noCarriedDocs;
    if (version >= docsLayoutVersion) {
      try {
        docs = {
          updates: toCarriedDocUpdates(database.prepare(allUnsentDocUpdatesSqlFor(version)).all()),
          snapshots: toCarriedDocSnapshots(database.prepare(carriedDocSnapshotsSql).all()),
        };
      } catch (error) {
        // A damaged doc table must not cost the queue read above; its rows
        // cannot be recovered. A passing failure is tried again.
        if (classifyCacheFailure(error) !== "unusable") {
          throw error;
        }
      }
    }
    return { queue, docs };
  } finally {
    database.close();
  }
};

/** The layout the file says it has (its `user_version`). */
const layoutOf = (database: DatabaseSync) =>
  numberOf(database.prepare("PRAGMA user_version").get()?.["user_version"]);

/**
 * Throws {@link CacheFileUnusable} `newer-layout` when the file at
 * `filePath` is of a newer layout than this app's, through a read-only
 * connection, which writes nothing, not even when it closes. Opening it
 * for writing first would change a newer app's file before this app knew
 * it must not: setting the journal mode rewrites its header, and a
 * read-write connection may fold the write-ahead log in as it closes.
 */
const resolveBusyTimeoutMillis = (timeoutMillis?: number): number =>
  timeoutMillis !== undefined && Number.isFinite(timeoutMillis)
    ? Math.max(0, Math.trunc(timeoutMillis))
    : busyTimeoutMillis;

const refuseNewerLayout = (filePath: string, timeoutMillis?: number) => {
  const database = new DatabaseSync(filePath, { readOnly: true });
  try {
    database.exec(`PRAGMA busy_timeout = ${resolveBusyTimeoutMillis(timeoutMillis)}`);
    if (layoutOf(database) > cacheLayoutVersion) {
      throw new CacheFileUnusable("newer-layout");
    }
  } finally {
    database.close();
  }
};

/**
 * Brings the file's layout up to date, or throws when it cannot. Returns
 * whether it ran any step: a step may write over text, which the
 * write-ahead log keeps until it is truncated. (Step 9 writes over none:
 * it drops every run, whose rows the chunked deletion takes, and that
 * deletion truncates the log when it ends.)
 */
const migrate = (database: DatabaseSync): boolean => {
  const version = layoutOf(database);
  if (version > cacheLayoutVersion) {
    throw new CacheFileUnusable("newer-layout");
  }
  if (version === 0) {
    const tables = numberOf(
      database.prepare("SELECT count(*) AS tables FROM sqlite_schema").get()?.["tables"],
    );
    if (tables > 0) {
      throw new CacheFileUnusable("unknown-layout");
    }
  }
  for (let from = version; from < cacheLayoutVersion; from += 1) {
    const step = migrations[from];
    if (step === undefined) {
      throw new CacheFileUnusable("missing-step");
    }
    inTransaction(database, () => {
      step(database);
      // A whole number from this file, never from outside.
      database.exec(`PRAGMA user_version = ${from + 1}`);
    });
  }
  return version < cacheLayoutVersion;
};

/** What {@link CacheDatabase.saveMessages} did; for tests and the benchmark. */
export type SaveOutcome = "merged" | "replaced" | "ignored" | "no-channel";

/**
 * How many messages {@link CacheDatabase.deleteDroppedChunk} deletes at a
 * time: about 3 ms on a large file (see the benchmark).
 */
export const droppedChunkSize = 1000;

/**
 * How long a statement waits for another connection's lock before it
 * fails as busy. Only another copy of the app, or a tool, holds one (the
 * app holds the single-instance lock), so it is short: the main process
 * waits while it lasts.
 */
const busyTimeoutMillis = 100;

/**
 * Runs `work`, a write of the send queue, so that what it commits is on
 * the disk when it returns: `synchronous = FULL` makes each commit sync
 * the write-ahead log, and `fullfsync` makes that sync reach the disk
 * itself on macOS (elsewhere SQLite ignores it). Server copies stay at
 * `NORMAL` (see {@link openCacheDatabase}): the chunked deletions and
 * the page saves of a catch-up would each wait for the disk otherwise.
 *
 * The setting can change only between transactions, so `work` must not
 * run inside one. Every queue write sets `FULL` itself before it starts,
 * so a failure that leaves the connection at `FULL` only slows the next
 * server write, and none can leave a queue write at `NORMAL`.
 */
const durably = <A>(database: DatabaseSync, work: () => A): A => {
  database.exec("PRAGMA synchronous = FULL");
  database.exec("PRAGMA fullfsync = ON");
  try {
    return work();
  } finally {
    // Closed by `inTransaction` after a failed rollback, or still in a
    // transaction: left as it is. A failure here is not reported in
    // place of `work`'s.
    if (database.isOpen && !database.isTransaction) {
      try {
        database.exec("PRAGMA fullfsync = OFF");
        database.exec("PRAGMA synchronous = NORMAL");
      } catch {
        // Left at `FULL`, which is safe.
      }
    }
  }
};

/**
 * Opens one account's cache file, which must exist, and brings its layout
 * up to date. Throws when the file is not a SQLite database, holds a
 * layout this app does not know, or cannot be opened at all; the caller
 * decides with {@link classifyCacheFailure}. A newer layout is refused
 * before anything is written ({@link refuseNewerLayout}).
 *
 * The journal is a write-ahead log (`-wal` and `-shm` beside the file
 * while it is open), with `synchronous = NORMAL`: a write of server
 * copies does not wait for the disk, and a power cut can lose only the
 * last of them, which the next catch-up brings back. A write of the send
 * queue, which only this computer has, waits for the disk instead
 * ({@link durably}). `checkpoint_fullfsync` makes every checkpoint (ours,
 * and the one SQLite runs when the last connection closes) reach the disk
 * itself on macOS too, so the `-wal` file is never truncated on the disk
 * before the queue rows it copied into the main file; checkpoints are rare.
 *
 * What is deleted leaves the files in two steps. `secure_delete` makes
 * SQLite overwrite deleted rows with zeros in the pages it writes, but
 * with a write-ahead log the older copies of those pages, still holding
 * the text, stay in the `-wal` file until it is reused. So once a
 * clean-up has deleted everything it dropped, `Cache.ts` runs
 * {@link CacheDatabase.checkpoint}, which copies the zeroed pages into
 * the main file and truncates the `-wal` file to nothing. From then on
 * the deleted text is in none of the cache's files (`-shm` holds only an
 * index). Until then it is still in the `-wal` file, and, as for any
 * deleted file, the file system may keep the freed blocks on the disk
 * until it reuses them. Text written over (an edit, an edited parent's
 * excerpt on its replies) leaves the same way: the older copy of its page
 * stays in the main file and the `-wal` file until that checkpoint, which
 * `Cache.ts` runs after such a write too
 * ({@link CacheDatabase.takeTextOverwritten}).
 *
 * `maxPageCount` and `busyTimeoutMillis` are for tests only: the most pages
 * the file may grow to (to simulate a full disk), and a shorter SQLite lock
 * wait so lock-contention tests finish quickly. The app never passes either.
 */
export const openCacheDatabase = (
  filePath: string,
  options: {
    readonly maxPageCount?: number | undefined;
    readonly busyTimeoutMillis?: number | undefined;
  } = {},
) => {
  const effectiveBusyTimeout = resolveBusyTimeoutMillis(options.busyTimeoutMillis);
  refuseNewerLayout(filePath, effectiveBusyTimeout);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`PRAGMA busy_timeout = ${effectiveBusyTimeout}`);
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("PRAGMA synchronous = NORMAL");
    database.exec("PRAGMA checkpoint_fullfsync = ON");
    database.exec("PRAGMA secure_delete = ON");
    if (options.maxPageCount !== undefined) {
      // A whole number from a test, never from outside.
      database.exec(`PRAGMA max_page_count = ${Math.trunc(options.maxPageCount)}`);
    }
    return makeCacheDatabase(database, migrate(database));
  } catch (error) {
    database.close();
    throw error;
  }
};

/**
 * The channels of a workspace whose run holds messages, and how far their
 * changes are known: through `channels_workspace_id_idx`, so only that
 * workspace's channel rows are looked at (`test/cacheMessages.test.ts`
 * checks the plan).
 */
export const changesKnownOfRunsSql = `SELECT channel_id AS id, changes_known AS changesKnown
  FROM channels WHERE workspace_id = ? AND run_first IS NOT NULL`;

/**
 * Whether the run `?` holds a written message (no `event`: never a history
 * line nor a Slack link's line, which the server keeps for ever) not
 * deleted below the position `?`, among the {@link retentionLookRows} rows
 * just below it (`retentionRuns.ts` says why that bound is enough): the
 * server's `isRetentionCandidateRow`. The inner select walks
 * `messages_position_key` backwards from the position, and stops there
 * (`test/cacheMessages.test.ts` checks the plan).
 */
export const heldPastRetentionSql = `SELECT 1 AS found FROM (
    SELECT deleted_at, event FROM messages WHERE run_id = ? AND position < ?
    ORDER BY position DESC LIMIT ${retentionLookRows}
  ) WHERE deleted_at IS NULL AND event IS NULL LIMIT 1`;

/** A stored choice of how long messages are kept, `undefined` for NULL or one not known. */
const retentionChoiceOf = (value: unknown): RetentionChoice | undefined =>
  isRetentionChoice(value) ? value : undefined;

/** `stretch`, read from a run, as fresh as the run's changes are known. */
const asFreshAs = <A extends { readonly latestChange?: number | undefined }>(
  stretch: A | undefined,
  changesKnown: number,
): A | undefined =>
  stretch === undefined ? undefined : { ...stretch, latestChange: changesKnown };

const makeCacheDatabase = (database: DatabaseSync, migrated: boolean) => {
  // Whether a write since the last `takeTextOverwritten` put a newer text
  // over an older one (see `makeMessageRows`); a step that brought the
  // layout up to date counts too.
  let textOverwritten = migrated;

  const statements = {
    workspaces: database.prepare(
      `SELECT workspace_id AS id, name, role, link_previews, message_retention, icon_version
       FROM workspaces ORDER BY position`,
    ),
    workspaceIds: database.prepare("SELECT workspace_id AS id FROM workspaces"),
    hasWorkspace: database.prepare("SELECT 1 AS found FROM workspaces WHERE workspace_id = ?"),
    saveWorkspace: database.prepare(
      `INSERT INTO workspaces
         (workspace_id, position, name, role, link_previews, message_retention, icon_version)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id) DO UPDATE SET
         position = excluded.position, name = excluded.name, role = excluded.role,
         link_previews = excluded.link_previews, message_retention = excluded.message_retention,
         icon_version = excluded.icon_version`,
    ),
    deleteWorkspace: database.prepare("DELETE FROM workspaces WHERE workspace_id = ?"),

    channels: database.prepare(
      `SELECT channel_id AS id, name, visibility, is_general AS isGeneral,
         is_in_channel AS isInChannel, is_creator AS isCreator, member_count AS memberCount,
         is_favorite AS isFavorite, conversation, slack, message_retention AS messageRetention,
         details
       FROM channels WHERE workspace_id = ? ORDER BY position`,
    ),
    runsOf: database.prepare(
      "SELECT channel_id AS id, run_id AS runId FROM channels WHERE workspace_id = ?",
    ),
    changesKnownOfRuns: database.prepare(changesKnownOfRunsSql),
    runOf: database.prepare(
      `SELECT run_id AS runId, run_first AS first, run_last AS last, changes_known AS changesKnown,
         run_last_sequence AS lastSequence
       FROM channels WHERE channel_id = ? AND workspace_id = ?`,
    ),
    deleteChannelsOf: database.prepare("DELETE FROM channels WHERE workspace_id = ?"),
    hiddenConversations: database.prepare(
      "SELECT channel FROM hidden_conversations WHERE workspace_id = ? ORDER BY position",
    ),
    saveHiddenConversation: database.prepare(
      `INSERT INTO hidden_conversations (workspace_id, channel_id, position, channel)
       VALUES (?, ?, ?, ?)`,
    ),
    deleteHiddenConversationsOf: database.prepare(
      "DELETE FROM hidden_conversations WHERE workspace_id = ?",
    ),
    deleteHiddenConversation: database.prepare(
      "DELETE FROM hidden_conversations WHERE workspace_id = ? AND channel_id = ?",
    ),
    setHiddenConversation: database.prepare(
      "UPDATE hidden_conversations SET channel = ? WHERE workspace_id = ? AND channel_id = ?",
    ),
    setConversation: database.prepare(
      "UPDATE channels SET conversation = ? WHERE channel_id = ? AND workspace_id = ?",
    ),
    deleteChannel: database.prepare(
      "DELETE FROM channels WHERE channel_id = ? AND workspace_id = ?",
    ),
    // A new row gets a new run; a row already there keeps its run, so its
    // messages stay. The `WHERE` keeps one workspace's list from touching
    // a row filed under another (a channel belongs to one workspace).
    saveChannel: database.prepare(
      `INSERT INTO channels (channel_id, workspace_id, position, name, visibility, is_general,
         is_in_channel, is_creator, member_count, run_id, conversation, slack, message_retention,
         is_favorite, details)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (channel_id) DO UPDATE SET
         position = excluded.position, name = excluded.name, visibility = excluded.visibility,
         is_general = excluded.is_general, is_in_channel = excluded.is_in_channel,
         is_creator = excluded.is_creator, member_count = excluded.member_count,
         conversation = excluded.conversation, slack = excluded.slack,
         message_retention = excluded.message_retention, is_favorite = excluded.is_favorite,
         details = excluded.details
       WHERE channels.workspace_id = excluded.workspace_id`,
    ),
    setRun: database.prepare(
      `UPDATE channels SET run_id = ?, run_first = ?, run_last = ?, changes_known = ?,
         run_last_sequence = ?
       WHERE channel_id = ?`,
    ),
    setChangesKnown: database.prepare("UPDATE channels SET changes_known = ? WHERE channel_id = ?"),
    // "Keep messages" (`retentionRuns.ts`): the workspace's choice, its
    // channels with a run and what each keeps (a few rows, through
    // `channels_workspace_id_idx`), and whether a run holds a message not
    // deleted below a position, read through `messages_position_key` from
    // the position down, at most `retentionLookRows` rows.
    workspaceRetention: database.prepare(
      "SELECT message_retention FROM workspaces WHERE workspace_id = ?",
    ),
    retentionOfRuns: database.prepare(
      `SELECT channel_id AS id, message_retention AS messageRetention
       FROM channels WHERE workspace_id = ? AND run_first IS NOT NULL`,
    ),
    heldPastRetention: database.prepare(heldPastRetentionSql),

    pruneAuthors: database.prepare(
      `DELETE FROM authors
       WHERE NOT EXISTS (SELECT 1 FROM messages WHERE messages.author_id = authors.user_id)`,
    ),

    dropRun: database.prepare("INSERT OR IGNORE INTO dropped_runs (run_id) VALUES (?)"),
    firstDroppedRun: database.prepare("SELECT run_id AS runId FROM dropped_runs LIMIT 1"),
    deleteChunk: database.prepare(
      `DELETE FROM messages WHERE rowid IN
         (SELECT rowid FROM messages WHERE run_id = ? LIMIT ${droppedChunkSize})`,
    ),
    forgetDroppedRun: database.prepare("DELETE FROM dropped_runs WHERE run_id = ?"),

    // The previews kept on the disk (`previewFiles.ts`) belong to a run's
    // message: found by the primary key, so one row is read.
    messageFiles: database.prepare(
      `SELECT message_id AS messageId, deleted_at AS deletedAt, files
       FROM messages WHERE run_id = ? AND sequence = ?`,
    ),
    // Every channel's run: the channels table is small (one row per channel).
    runIds: database.prepare("SELECT run_id AS runId FROM channels"),

    checkpoint: database.prepare("PRAGMA wal_checkpoint(TRUNCATE)"),

    // The send queue is small (its caps are in `@zeke/shared/unsentMessages`)
    // and read whole only once per account and run, so reading it all in
    // order is fine.
    unsentMessages: database.prepare(unsentQueueQueryFor(cacheLayoutVersion)),
    // A message already queued keeps its place and gets the new status.
    saveUnsent: database.prepare(
      `INSERT INTO unsent_messages
         (client_message_id, workspace_id, channel_id, text, status, problem,
          workspace_name, channel_name, parent_message_id, parent_excerpt, parent_excerpt_cut,
          also_in_channel, files, draft_id)
       VALUES (:client_message_id, :workspace_id, :channel_id, :text, :status, :problem,
          :workspace_name, :channel_name, :parent_message_id, :parent_excerpt,
          :parent_excerpt_cut, :also_in_channel, :files, :draft_id)
       ON CONFLICT (client_message_id) DO UPDATE SET
         status = excluded.status, problem = excluded.problem`,
    ),
    setUnsentStatus: database.prepare(
      "UPDATE unsent_messages SET status = ?, problem = ? WHERE client_message_id = ?",
    ),
    // The parent's excerpt on a channel's queued replies to it, after the
    // parent was edited or deleted: through `unsent_messages_channel_idx`,
    // so only that channel's queued messages are looked at (at most
    // `maxUnsentPerChannel` that count, see `Cache.ts`).
    setUnsentExcerpts: database.prepare(
      `UPDATE unsent_messages SET parent_excerpt = ?, parent_excerpt_cut = ?
       WHERE workspace_id = ? AND channel_id = ? AND parent_message_id = ?
         AND (parent_excerpt <> ? OR parent_excerpt_cut <> ?)`,
    ),
    // Every queued reply of a channel without its parent's excerpt, once
    // the app no longer knows which parents were deleted: through
    // `unsent_messages_channel_idx`, as above.
    blankUnsentExcerpts: database.prepare(
      `UPDATE unsent_messages SET parent_excerpt = '', parent_excerpt_cut = 0
       WHERE workspace_id = ? AND channel_id = ? AND parent_message_id IS NOT NULL
         AND (parent_excerpt <> '' OR parent_excerpt_cut <> 0)`,
    ),
    deleteUnsent: database.prepare("DELETE FROM unsent_messages WHERE client_message_id = ?"),
    deleteUnsentOfChannel: database.prepare(
      "DELETE FROM unsent_messages WHERE workspace_id = ? AND channel_id = ?",
    ),
    deleteUnsentOfWorkspace: database.prepare("DELETE FROM unsent_messages WHERE workspace_id = ?"),
    deleteAllUnsent: database.prepare("DELETE FROM unsent_messages"),
    unsentIds: database.prepare("SELECT client_message_id AS id FROM unsent_messages"),

    // The open uploads (`OpenUpload`): a handful at a time, at most the
    // person's open-upload slots on the server, so reading them all is fine.
    recordOpenUpload: database.prepare(
      `INSERT INTO open_uploads (file_id, workspace_id, channel_id) VALUES (?, ?, ?)
       ON CONFLICT (file_id) DO NOTHING`,
    ),
    forgetOpenUpload: database.prepare("DELETE FROM open_uploads WHERE file_id = ?"),
    openUploads: database.prepare(
      "SELECT file_id, workspace_id, channel_id FROM open_uploads ORDER BY rowid",
    ),
  };

  /** Inserts or updates one queued message. Inside a transaction or alone. */
  const saveUnsentRow = (message: UnsentMessage) => {
    statements.saveUnsent.run(toUnsentRow(message));
  };

  const rows = makeMessageRows(database, () => {
    textOverwritten = true;
  });

  /**
   * The channel's current run, its span (`undefined` while it is empty),
   * how far its changes are known, and the latest sequence beside its end
   * (`run_last_sequence`), when the channel is in the workspace's cached
   * list.
   */
  const runOf = (
    workspaceId: string,
    channelId: string,
  ):
    | {
        readonly runId: string;
        readonly span: PositionSpan | undefined;
        readonly changesKnown: number;
        readonly lastSequence: Sequence | undefined;
      }
    | undefined => {
    const row = statements.runOf.get(channelId, workspaceId);
    if (row === undefined) {
      return undefined;
    }
    const runId = textOf(row["runId"]);
    const changesKnown = numberOf(row["changesKnown"]);
    return row["first"] === null || row["last"] === null
      ? { runId, span: undefined, changesKnown, lastSequence: undefined }
      : {
          runId,
          span: {
            first: asPosition(numberOf(row["first"])),
            last: asPosition(numberOf(row["last"])),
          },
          changesKnown,
          lastSequence:
            row["lastSequence"] === null ? undefined : asSequence(numberOf(row["lastSequence"])),
        };
  };

  /** The statements on the doc tables (`cacheDocs.ts`). */
  const docs = makeDocRows(database, (work) => durably(database, work));
  /** The statements on the Space tables (`cacheSpaces.ts`). */
  const spaces = makeSpaceRows(database);

  /**
   * Deletes a workspace's channels and its row, and drops their runs; and
   * its docs' list, snapshots and unsent edits, which cannot reach a room
   * of a workspace gone for the person. Inside a transaction.
   */
  const deleteWorkspaceRows = (workspaceId: string) => {
    docs.deleteWorkspaceDocs(workspaceId);
    spaces.deleteWorkspaceSpaces(workspaceId);
    for (const row of statements.runsOf.all(workspaceId)) {
      statements.dropRun.run(textOf(row["runId"]));
    }
    statements.deleteChannelsOf.run(workspaceId);
    statements.deleteHiddenConversationsOf.run(workspaceId);
    return Number(statements.deleteWorkspace.run(workspaceId).changes) > 0;
  };

  /**
   * Deletes the workspaces that `kept` does not name, with their channels,
   * and drops their runs. Inside a transaction. Returns whether it deleted
   * any.
   */
  const deleteWorkspacesNotIn = (kept: ReadonlySet<string>) => {
    let removed = false;
    for (const row of statements.workspaceIds.all()) {
      const workspaceId = textOf(row["id"]);
      if (!kept.has(workspaceId)) {
        deleteWorkspaceRows(workspaceId);
        removed = true;
      }
    }
    return removed;
  };

  /**
   * Deletes the workspace's channel rows that `kept` does not name, and
   * drops their runs. Inside a transaction. Returns whether it deleted any.
   */
  const deleteChannelsNotIn = (workspaceId: string, kept: ReadonlySet<string>) => {
    let removed = false;
    for (const row of statements.runsOf.all(workspaceId)) {
      const channelId = textOf(row["id"]);
      if (!kept.has(channelId)) {
        statements.dropRun.run(textOf(row["runId"]));
        statements.deleteChannel.run(channelId, workspaceId);
        removed = true;
      }
    }
    return removed;
  };

  /** The person's cached channels in the workspace (`channels`). */
  const readChannels = (workspaceId: string): ReadonlyArray<ChannelView> =>
    decodeChannels(
      statements.channels
        .all(workspaceId)
        .map(({ slack, messageRetention, isFavorite, details, ...row }) => ({
          ...row,
          // NULL: a conversation, or not said; the view leaves them out.
          ...detailsOfColumn(jsonColumn(details)),
          // NULL: not said (a row from before favorites); the view leaves it out.
          ...(isFavorite === null || isFavorite === undefined
            ? {}
            : { isFavorite: isFavorite === 1 }),
          isGeneral: row["isGeneral"] === 1,
          isInChannel: row["isInChannel"] === 1,
          isCreator: row["isCreator"] === 1,
          conversation: jsonColumn(row["conversation"]),
          // NULL: unlinked channel, conversation, or not said; the view leaves it out.
          ...(slack === null || slack === undefined ? {} : { slack: jsonColumn(slack) }),
          // NULL: a conversation, or not said; the view leaves it out.
          ...(messageRetention === null || messageRetention === undefined
            ? {}
            : { messageRetention: jsonColumn(messageRetention) }),
        })),
    );

  /** The workspace's cached hidden conversations (`hiddenConversations`). */
  const readHiddenConversations = (workspaceId: string): ReadonlyArray<ChannelView> =>
    decodeChannels(
      statements.hiddenConversations.all(workspaceId).map((row) => jsonColumn(row["channel"])),
    );

  /** What the workspace keeps, as its row says it now. */
  const workspaceKeepOf = (workspaceId: string) =>
    retentionChoiceOf(statements.workspaceRetention.get(workspaceId)?.["message_retention"]);

  /**
   * `views` without the previews past what each keeps, seen through
   * `positionBelow`, for a read before `dropRunsPastRetention` took them
   * off the disk; all of them as they are without `positionBelow`.
   */
  const withoutExpiredPreviews = (
    workspaceId: string,
    views: ReadonlyArray<ChannelView>,
    positionBelow: RetentionPositionBelow | undefined,
  ): ReadonlyArray<ChannelView> => {
    if (positionBelow === undefined) {
      return views;
    }
    const workspaceKeep = workspaceKeepOf(workspaceId);
    return views.map((view) =>
      isPreviewPastRetention(view, workspaceKeep, positionBelow) ? withoutPreview(view) : view,
    );
  };

  /**
   * Takes off the disk the previews of the workspace's conversations,
   * listed and hidden, past what each keeps. Answers whether it took any:
   * their words are still in the write-ahead log (`textOverwritten`).
   */
  const scrubExpiredPreviews = (workspaceId: string, positionBelow: RetentionPositionBelow) => {
    const workspaceKeep = workspaceKeepOf(workspaceId);
    let scrubbed = false;
    for (const view of readChannels(workspaceId)) {
      if (
        view.conversation !== null &&
        isPreviewPastRetention(view, workspaceKeep, positionBelow)
      ) {
        const kept = withoutPreview(view).conversation;
        statements.setConversation.run(
          kept === null ? null : JSON.stringify(encodeConversation(kept)),
          view.id,
          workspaceId,
        );
        scrubbed = true;
      }
    }
    for (const view of readHiddenConversations(workspaceId)) {
      if (isPreviewPastRetention(view, workspaceKeep, positionBelow)) {
        statements.setHiddenConversation.run(
          JSON.stringify(encodeChannelView(withoutPreview(view))),
          workspaceId,
          view.id,
        );
        scrubbed = true;
      }
    }
    return scrubbed;
  };

  return {
    /** The doc list, snapshots and unsent doc edits (`cacheDocs.ts`). */
    docs,
    /** The Space list and Space homes (`cacheSpaces.ts`). */
    spaces,

    close: () => database.close(),

    /** Whether the connection is still open: `inTransaction` closes it after a failed rollback. */
    isOpen: () => database.isOpen,

    /**
     * Copies everything written into the main file and truncates the
     * write-ahead log to nothing, so what was deleted is in none of the
     * files (see {@link openCacheDatabase}). Outside any transaction.
     * Returns whether it did: while another connection reads the file,
     * SQLite cannot truncate the log and answers `busy = 1` without
     * throwing, and the caller tries again later.
     */
    checkpoint: (): boolean => numberOf(statements.checkpoint.get()?.["busy"]) === 0,

    /**
     * Whether a write since the last call put a newer text over an older
     * one: an edit or a delete of a message, an excerpt of an edited or
     * deleted parent (a queued reply's too), or a step that brought the
     * layout up to date. The older text is still in the
     * write-ahead log, and in the main file's pages it replaced until the
     * log is copied back, so the caller truncates the log as after a
     * removal ({@link openCacheDatabase} says why that is enough). Resets.
     */
    takeTextOverwritten: (): boolean => {
      const taken = textOverwritten;
      textOverwritten = false;
      return taken;
    },

    /** The account's workspaces, in the server's order; empty when none are cached. */
    workspaces: (): ReadonlyArray<WorkspaceView> =>
      decodeWorkspaces(
        statements.workspaces
          .all()
          .map(
            ({
              link_previews: linkPreviews,
              message_retention: messageRetention,
              icon_version: iconVersion,
              ...workspace
            }) => ({
              ...workspace,
              // NULL is "not said" (rows of an older layout, a server from
              // before link previews or "Keep messages"), which the view
              // leaves out.
              ...(linkPreviews === null || linkPreviews === undefined
                ? {}
                : { linkPreviews: linkPreviews === 1 }),
              ...(messageRetention === null || messageRetention === undefined
                ? {}
                : { messageRetention }),
              ...(iconVersion === null || iconVersion === undefined ? {} : { iconVersion }),
            }),
          ),
      ),

    /**
     * Makes the account's workspaces `workspaces`, a list the server just
     * answered: each row is updated in place or added, and a workspace no
     * longer in it is gone for the person, so its channels and messages go
     * too. Returns whether it removed anything.
     */
    replaceWorkspaces: (workspaces: ReadonlyArray<WorkspaceView>) =>
      inTransaction(database, () => {
        const removed = deleteWorkspacesNotIn(new Set(workspaces.map((workspace) => workspace.id)));
        for (const [position, workspace] of workspaces.entries()) {
          statements.saveWorkspace.run(
            workspace.id,
            position,
            workspace.name,
            workspace.role,
            workspace.linkPreviews === undefined ? null : workspace.linkPreviews ? 1 : 0,
            workspace.messageRetention ?? null,
            workspace.iconVersion ?? null,
          );
        }
        return removed;
      }),

    /**
     * Takes away the cached workspaces that `workspaceIds` does not name,
     * with their channels and messages: the removal half of
     * `replaceWorkspaces`, for when that could not be saved (see
     * `Cache.ts`). Adds nothing. Returns whether it removed anything.
     */
    keepOnlyWorkspaces: (workspaceIds: ReadonlyArray<string>) =>
      inTransaction(database, () => deleteWorkspacesNotIn(new Set(workspaceIds))),

    /**
     * The channels the person is in, and their conversations, in the
     * server's order ({@link inEntryOrder}); empty when none are cached.
     * With `positionBelow` (see `dropRunsPastRetention`), a conversation's
     * preview past what it keeps is left out, though the disk may hold it until that drop runs.
     */
    channels: (workspaceId: string, positionBelow?: RetentionPositionBelow) =>
      withoutExpiredPreviews(workspaceId, inEntryOrder(readChannels(workspaceId)), positionBelow),

    /**
     * The conversations the person hid that the DMs list shows, as last
     * saved with the channels, in the server's order; empty when none are
     * cached. `positionBelow` leaves out expired previews, as for `channels`.
     */
    hiddenConversations: (workspaceId: string, positionBelow?: RetentionPositionBelow) =>
      withoutExpiredPreviews(workspaceId, readHiddenConversations(workspaceId), positionBelow),

    /**
     * Makes the channels of `workspaceId` `channels`, a list the server
     * just answered: each row is updated in place (keeping its run) or
     * added, and a channel no longer in it goes with its messages; and its
     * hidden conversations `hiddenConversations`, in their own table. A
     * conversation's preview whose words changed while its newest entry
     * did not (its last message was edited or deleted), or that is gone,
     * and a hidden conversation that is gone count as text put over older
     * text (`takeTextOverwritten`). Nothing happens when the
     * workspace is not cached: it is gone, or its list has not been saved
     * yet, and a channel list must not bring back what a clean-up removed.
     * Returns whether it removed anything.
     */
    replaceChannels: (
      workspaceId: string,
      channels: ReadonlyArray<ChannelView>,
      hiddenConversations: ReadonlyArray<ChannelView>,
    ) =>
      inTransaction(database, () => {
        if (statements.hasWorkspace.get(workspaceId) === undefined) {
          return false;
        }
        const hiddenBefore = readHiddenConversations(workspaceId);
        const previewsBefore = previewsOf([...readChannels(workspaceId), ...hiddenBefore]);
        const previewsAfter = previewsOf([...channels, ...hiddenConversations]);
        for (const [channelId, before] of previewsBefore) {
          const after = previewsAfter.get(channelId);
          if (
            after === undefined ||
            (after.lastEntryAt === before.lastEntryAt && after.text !== before.text)
          ) {
            textOverwritten = true;
          }
        }
        const hiddenIds = new Set(hiddenConversations.map((conversation) => conversation.id));
        // A hidden conversation that leaves the table leaves its people's
        // names in the write-ahead log too.
        if (hiddenBefore.some((conversation) => !hiddenIds.has(conversation.id))) {
          textOverwritten = true;
        }
        statements.deleteHiddenConversationsOf.run(workspaceId);
        for (const [position, conversation] of hiddenConversations.entries()) {
          statements.saveHiddenConversation.run(
            workspaceId,
            conversation.id,
            position,
            JSON.stringify(encodeChannelView(conversation)),
          );
        }
        const removed = deleteChannelsNotIn(
          workspaceId,
          new Set(channels.map((channel) => channel.id)),
        );
        for (const [position, channel] of channels.entries()) {
          const cachedSlack =
            channel.slack === undefined || channel.slack === null
              ? null
              : JSON.stringify({
                  channelName: channel.slack.channelName,
                  ...(channel.slack.shared === undefined ? {} : { shared: channel.slack.shared }),
                  ...(channel.slack.synced === undefined ? {} : { synced: channel.slack.synced }),
                  ...(channel.slack.botPosts === undefined
                    ? {}
                    : { botPosts: channel.slack.botPosts }),
                  ...(channel.slack.sharedInvite === undefined
                    ? {}
                    : { sharedInvite: channel.slack.sharedInvite }),
                });
          statements.saveChannel.run(
            channel.id,
            workspaceId,
            position,
            channel.name,
            channel.visibility,
            channel.isGeneral ? 1 : 0,
            channel.isInChannel ? 1 : 0,
            channel.isCreator ? 1 : 0,
            channel.memberCount,
            randomUUID(),
            channel.conversation === null
              ? null
              : JSON.stringify(encodeConversation(channel.conversation)),
            cachedSlack,
            channel.messageRetention === undefined
              ? null
              : JSON.stringify(channel.messageRetention),
            channel.isFavorite === undefined ? null : channel.isFavorite ? 1 : 0,
            detailsColumnOf(channel),
          );
        }
        return removed;
      }),

    /**
     * Puts `conversation` in place on the cached row of conversation
     * `channelId`, whose last entry moved on: nothing when there is no such
     * row. Its place in the list follows its last entry ({@link inEntryOrder}),
     * so no other row is written.
     */
    saveConversation: (
      workspaceId: string,
      channelId: string,
      conversation: ConversationView,
    ): void => {
      statements.setConversation.run(
        JSON.stringify(encodeConversation(conversation)),
        channelId,
        workspaceId,
      );
    },

    /**
     * Takes away the workspace's cached channels that `channelIds` does
     * not name, with their messages: the server just said the person is
     * in only those. With `hiddenIds`, the conversations the server says
     * they can still reach out of the list, a cached hidden conversation
     * it does not name goes too. Adds nothing (the ids carry no channel's
     * fields). Returns whether it removed anything.
     */
    keepOnlyChannels: (
      workspaceId: string,
      channelIds: ReadonlyArray<string>,
      hiddenIds?: ReadonlyArray<string>,
    ) =>
      inTransaction(database, () => {
        let removed = deleteChannelsNotIn(workspaceId, new Set(channelIds));
        if (hiddenIds !== undefined) {
          const kept = new Set(hiddenIds);
          for (const conversation of readHiddenConversations(workspaceId)) {
            if (!kept.has(conversation.id)) {
              statements.deleteHiddenConversation.run(workspaceId, conversation.id);
              removed = true;
            }
          }
        }
        return removed;
      }),

    /** The newest `limit` cached messages of the channel, oldest first. */
    /**
     * The newest `limit` cached main-list messages of the channel, as a
     * stretch read without replies (see `messageRuns.ts`); `undefined`
     * when none are cached.
     */
    newestMessages: (workspaceId: string, channelId: string, limit: number) => {
      const run = runOf(workspaceId, channelId);
      if (run === undefined) {
        return undefined;
      }
      const page = asFreshAs(
        rows.newestPage(channelId, run.runId, run.span, limit),
        run.changesKnown,
      );
      // The latest sequence beside the run's end comes with a page that ends
      // there.
      return page === undefined ||
        run.lastSequence === undefined ||
        page.span.last !== run.span?.last
        ? page
        : { ...page, lastSequence: run.lastSequence };
    },

    /**
     * The newest `limit` cached messages of the channel deleted in Zeke
     * whose delete did not reach Slack; none when the channel has no run.
     */
    slackNotDeleted: (workspaceId: string, channelId: string, limit: number) => {
      const run = runOf(workspaceId, channelId);
      return run === undefined ? [] : rows.slackNotDeleted(channelId, run.runId, limit);
    },

    /**
     * The `limit` cached main-list messages just before position `before`,
     * as a stretch ending at `before - 1`; `undefined` when the cached run
     * does not hold `before - 1`, so they would not continue a list that
     * starts at `before`.
     */
    messagesBefore: (workspaceId: string, channelId: string, before: Position, limit: number) => {
      const run = runOf(workspaceId, channelId);
      return run === undefined
        ? undefined
        : asFreshAs(
            rows.pageBefore(channelId, run.runId, run.span, before, limit),
            run.changesKnown,
          );
    },

    /**
     * Adds a stretch of one channel's messages that the server answered,
     * by the rule of `messageRuns.ts`: it joins the channel's run, starts a
     * new run in its place, or is left out, as `joinRun` says; only its
     * messages inside the span it claims are written. Whatever it does,
     * the thread summaries it tells of move forward on the parents the run
     * holds. Only for a channel in the cached list, so a channel the
     * person only views, or one a clean-up removed, is never written.
     * A send's answer is never more than merged (`joinRun`): left out, the
     * next load brings it with the rest.
     */
    saveMessages: (workspaceId: string, channelId: string, asked: MessageStretch): SaveOutcome =>
      inTransaction(database, () => {
        const current = runOf(workspaceId, channelId);
        if (current === undefined) {
          return "no-channel";
        }
        // A send's answer that took the sequence after the run's end joins it
        // (`sentStretchAfter`), as in the state.
        const sent = asked.kind === "sent" ? asked.messages[0] : undefined;
        const stretch =
          sent === undefined ? asked : sentStretchAfter(current.span, current.lastSequence, sent);
        const messages = messagesInSpan(stretch, channelId);
        const change = joinRun(current.span, stretch);
        if (change === "ignore") {
          rows.moveSummariesForward(current.runId, messages);
          return "ignored";
        }
        const span = runAfter(current.span, stretch.span, change) ?? stretch.span;
        // An empty run is simply filled; a run with a span is dropped.
        const runId =
          change === "replace" && current.span !== undefined ? randomUUID() : current.runId;
        const changesKnown =
          changesKnownAfter(
            current.span === undefined ? undefined : current.changesKnown,
            change,
            stretch,
          ) ?? 0;
        const lastSequence = lastSequenceAfter(
          current.span,
          current.lastSequence,
          stretch,
          change,
          span,
        );
        statements.setRun.run(
          runId,
          span.first,
          span.last,
          changesKnown,
          lastSequence ?? null,
          channelId,
        );
        rows.write(runId, span, stretch, messages, runId !== current.runId);
        if (runId !== current.runId) {
          rows.keepNewerSummaries(current.runId, runId, messages);
          statements.dropRun.run(current.runId);
        }
        return change === "replace" ? "replaced" : "merged";
      }),

    /**
     * The thread of `parent` as the channel's cached run holds it (see
     * `threadPage` in `cacheMessages.ts`); `undefined` when the run does
     * not hold the parent.
     */
    threadPage: (
      workspaceId: string,
      channelId: string,
      parent: { readonly id: string; readonly sequence: number },
      before: ThreadCursor | undefined,
      limit: number,
    ): ThreadStretch | undefined => {
      const run = runOf(workspaceId, channelId);
      return run === undefined
        ? undefined
        : asFreshAs(
            rows.threadPage(channelId, run.runId, run.span, parent, before, limit),
            run.changesKnown,
          );
    },

    /**
     * The text (with its Slack names) each of `messages` of the channel
     * has in its cached run, by id (`textsHeld` in `cacheMessages.ts`: the
     * newer copy by `change`);
     * `undefined` when the channel has no run, so the caller knows the
     * file said nothing. For the send queue's replies (`Cache.ts`).
     */
    heldTexts: (
      workspaceId: string,
      channelId: string,
      messages: ReadonlyArray<Message>,
    ): ReadonlyMap<string, ParentText> | undefined => {
      const run = runOf(workspaceId, channelId);
      return run === undefined
        ? undefined
        : rows.textsHeld(
            run.runId,
            messages.filter((message) => message.channelId === channelId),
          );
    },

    /**
     * Adds a page of a thread that the server answered to the channel's
     * cached run, its parent with it (see `writeThreadPage` in
     * `cacheMessages.ts`).
     */
    saveThreadPage: (workspaceId: string, channelId: string, page: ThreadStretch) =>
      inTransaction(database, () => {
        const run = runOf(workspaceId, channelId);
        if (run?.span !== undefined) {
          rows.writeThreadPage(run.runId, run.span, page);
          const changesKnown = changesKnownAfter(run.changesKnown, "merge", page) ?? 0;
          if (changesKnown !== run.changesKnown) {
            statements.setChangesKnown.run(changesKnown, channelId);
          }
        }
      }),

    /**
     * Copies of messages of the channel read after a change (an edit's or
     * a delete's answer, a page of the catch-up of changes): each row the
     * run holds takes the newer one by `change` (see `applyChanges` in
     * `cacheMessages.ts`); one it does not hold is left out, but for a
     * dropped one inside the run's span, kept as a tombstone. The thread
     * summaries they tell of move forward on the parents the run holds,
     * as from any read (`moveSummariesForward`). With
     * `covered`, the copies hold every change after `from` up to
     * `reached`, and what the run knows moves by `changesKnownAfterFeed`.
     * Returns the edited or deleted copies whose text is the one the
     * replies of each take (`applyChanges`; every such copy when the
     * channel has no run), for the send queue's replies (`Cache.ts`).
     * `deletedBefore`: sequences of the channel read deleted before, on
     * the earlier pages of the same catch-up (see `applyChanges`).
     */
    saveChanges: (
      workspaceId: string,
      channelId: string,
      messages: ReadonlyArray<Message>,
      covered: { readonly from: number; readonly reached: number } | undefined,
      deletedBefore: ReadonlySet<number> = new Set(),
    ): ReadonlyArray<Message> =>
      inTransaction(database, () => {
        const ofChannel = messages.filter((message) => message.channelId === channelId);
        const run = runOf(workspaceId, channelId);
        if (run === undefined) {
          return ofChannel.filter(isChangedParent);
        }
        const current = rows.applyChanges(run.runId, run.span, ofChannel, deletedBefore);
        // The summaries they tell of move forward too: a reply an edit made
        // name someone tells, in its parent's summary, that they follow it.
        rows.moveSummariesForward(run.runId, ofChannel);
        if (covered !== undefined && run.span !== undefined) {
          const changesKnown = changesKnownAfterFeed(
            run.changesKnown,
            covered.from,
            covered.reached,
          );
          if (changesKnown !== run.changesKnown) {
            statements.setChangesKnown.run(changesKnown, channelId);
          }
        }
        return current;
      }),

    /** The span of channel `channelId`'s saved run, `undefined` with none (one primary-key read). */
    runSpanOf: (workspaceId: string, channelId: string): PositionSpan | undefined =>
      runOf(workspaceId, channelId)?.span,

    /**
     * How far the changes are known (`changes_known`) of each channel of
     * `workspaceId` whose run holds messages, by channel id: one small
     * statement over the workspace's channel rows, for the catch-up of
     * changes of the channels not on screen (`changeCatchUp.ts`).
     */
    changesKnownOfRuns: (workspaceId: string): ReadonlyMap<string, number> =>
      new Map(
        statements.changesKnownOfRuns
          .all(workspaceId)
          .map((row) => [textOf(row["id"]), numberOf(row["changesKnown"])] as const),
      ),

    /**
     * Drops the channel's run, if it holds messages, for an empty one that
     * knows nothing: its rows are deleted in the background (`dropped_runs`),
     * and the next open loads the channel from the server. For a run whose
     * changes are too far behind to catch up. Returns whether it dropped one.
     */
    emptyRun: (workspaceId: string, channelId: string) =>
      inTransaction(database, () => {
        const run = runOf(workspaceId, channelId);
        if (run?.span === undefined) {
          return false;
        }
        statements.setRun.run(randomUUID(), null, null, 0, null, channelId);
        statements.dropRun.run(run.runId);
        return true;
      }),

    /**
     * Drops the run of every channel of `workspaceId` that still holds a
     * message with its text older than what the channel keeps
     * (`retentionRuns.ts`): the channel's own choice, else the workspace's
     * as its row says it now (`keepOfCachedChannel` says why never the
     * channel row's `keep`).
     * `positionBelow` turns a choice into the position below which a run
     * must hold none (`undefined`: forever). Each run goes as `emptyRun`
     * drops one. Answers the channels whose runs it dropped.
     *
     * A conversation's preview (its last entry's words, listed or hidden)
     * whose newest entry is past what it keeps goes too, as text put over
     * older text (`takeTextOverwritten`), so it leaves the write-ahead log.
     */
    dropRunsPastRetention: (
      workspaceId: string,
      positionBelow: RetentionPositionBelow,
    ): ReadonlyArray<string> =>
      inTransaction(database, () => {
        if (scrubExpiredPreviews(workspaceId, positionBelow)) {
          textOverwritten = true;
        }
        const workspaceKeep = workspaceKeepOf(workspaceId);
        const dropped: Array<string> = [];
        for (const row of statements.retentionOfRuns.all(workspaceId)) {
          const channelId = textOf(row["id"]);
          // NULL: a conversation, or not said; read as `channels()` reads it.
          const own = decodeChannelRetention(jsonColumn(row["messageRetention"] ?? null));
          const keep = keepOfCachedChannel(own?.own, workspaceKeep);
          const below = positionBelow(keep);
          const run = below === undefined ? undefined : runOf(workspaceId, channelId);
          if (
            below === undefined ||
            run?.span === undefined ||
            statements.heldPastRetention.get(run.runId, below) === undefined
          ) {
            continue;
          }
          statements.setRun.run(randomUUID(), null, null, 0, null, channelId);
          statements.dropRun.run(run.runId);
          dropped.push(channelId);
        }
        return dropped;
      }),

    /**
     * A page read again for what moves without a `change`: its thread
     * summaries, moved forward on the parents the channel's cached run
     * holds (`moveSummariesForward` in `cacheMessages.ts`). Nothing is
     * added; the queue is not touched.
     */
    saveSummaries: (workspaceId: string, channelId: string, messages: ReadonlyArray<Message>) =>
      inTransaction(database, () => {
        const run = runOf(workspaceId, channelId);
        if (run !== undefined) {
          rows.moveSummariesForward(run.runId, messages);
        }
      }),

    /**
     * The person has seen the thread of `parentMessageId` in the channel up
     * to `sequence`: moved forward on its parent in the channel's cached
     * run, if the run holds it (see `moveSeenForward` in
     * `cacheMessages.ts`). One small statement; the queue is not touched.
     */
    saveThreadSeen: (
      workspaceId: string,
      channelId: string,
      parentMessageId: string,
      sequence: number,
    ) => {
      const run = runOf(workspaceId, channelId);
      if (run !== undefined) {
        rows.moveSeenForward(run.runId, parentMessageId, sequence);
      }
    },

    /**
     * The person saved or unsaved message `messageId` at `sequence` in the
     * channel: written on its row in the channel's cached run, if it holds it.
     */
    saveMessageSaved: (
      workspaceId: string,
      channelId: string,
      sequence: number | undefined,
      messageId: string,
      saved: boolean,
    ) => {
      const run = runOf(workspaceId, channelId);
      if (run !== undefined) {
        rows.setSaved(run.runId, sequence, messageId, saved);
      }
    },

    /**
     * The person followed or unfollowed the thread of `parentMessageId` in
     * the channel: written on its parent in the channel's cached run, if
     * the run holds it (see `setThreadFollow` in `cacheMessages.ts`).
     */
    saveThreadFollow: (
      workspaceId: string,
      channelId: string,
      parentMessageId: string,
      following: boolean,
      lastSeenSequence: number,
    ) => {
      const run = runOf(workspaceId, channelId);
      if (run !== undefined) {
        rows.setThreadFollow(run.runId, parentMessageId, following, lastSeenSequence);
      }
    },

    /**
     * Takes a channel's row away and drops its run: it is gone for the
     * person. Returns whether there was a row.
     */
    forgetChannel: (workspaceId: string, channelId: string) =>
      inTransaction(database, () => {
        const hiddenRemoved =
          Number(statements.deleteHiddenConversation.run(workspaceId, channelId).changes) > 0;
        const run = runOf(workspaceId, channelId);
        if (run === undefined) {
          return hiddenRemoved;
        }
        statements.dropRun.run(run.runId);
        statements.deleteChannel.run(channelId, workspaceId);
        return true;
      }),

    /**
     * Takes a workspace and its channels away, and drops their runs: it is
     * gone for the person. Returns whether there was a row.
     */
    forgetWorkspace: (workspaceId: string) =>
      inTransaction(database, () => deleteWorkspaceRows(workspaceId)),

    /**
     * The run a preview of `fileId` belongs to: the channel's current run,
     * when it holds the message at `sequence` with that id, not deleted,
     * sent with that file; `undefined` otherwise (`previewFiles.ts`).
     */
    previewRunOf: (
      workspaceId: string,
      channelId: string,
      message: { readonly id: string; readonly sequence: number },
      fileId: string,
    ): string | undefined => {
      const run = runOf(workspaceId, channelId);
      if (run === undefined) {
        return undefined;
      }
      const row = statements.messageFiles.get(run.runId, message.sequence);
      if (
        row === undefined ||
        textOf(row["messageId"]) !== message.id ||
        row["deletedAt"] !== null ||
        row["files"] === null
      ) {
        return undefined;
      }
      const files = jsonColumn(row["files"]);
      const holdsFile =
        Array.isArray(files) &&
        files.some(
          (file: unknown) =>
            typeof file === "object" && file !== null && "id" in file && file.id === fileId,
        );
      return holdsFile ? run.runId : undefined;
    },

    /** The run every channel of the file names now. */
    runIds: (): ReadonlySet<string> =>
      new Set(statements.runIds.all().map((row) => textOf(row["runId"]))),

    /** Whether some dropped run still has messages to delete. */
    hasDroppedRuns: () => statements.firstDroppedRun.get() !== undefined,

    /**
     * Deletes up to {@link droppedChunkSize} messages of one dropped run;
     * once a run has none left it is forgotten, and once no run is left,
     * the authors no message names. Returns whether work remains.
     */
    deleteDroppedChunk: () =>
      inTransaction(database, () => {
        const row = statements.firstDroppedRun.get();
        if (row === undefined) {
          return false;
        }
        const runId = textOf(row["runId"]);
        const { changes } = statements.deleteChunk.run(runId);
        if (Number(changes) < droppedChunkSize) {
          statements.forgetDroppedRun.run(runId);
        }
        if (statements.firstDroppedRun.get() !== undefined) {
          return true;
        }
        statements.pruneAuthors.run();
        return false;
      }),

    /** The account's queue of unsent messages (`unsentMessages.ts`), in the order written. */
    unsentMessages: (accountId: string): ReadonlyArray<UnsentMessage> =>
      toUnsentMessages(statements.unsentMessages.all(), accountId),

    /** Adds a message to the end of the queue, or updates the one with its id in place. */
    saveUnsent: (message: UnsentMessage) => {
      durably(database, () => saveUnsentRow(message));
    },

    /**
     * Gives each of `messages` its status and problem on the file, in one
     * transaction; one that is not on the file is skipped. Returns whether
     * every one of them was there.
     */
    setUnsentStatuses: (messages: ReadonlyArray<UnsentMessage>): boolean =>
      durably(database, () =>
        inTransaction(database, () => {
          let allThere = true;
          for (const message of messages) {
            const { changes } = statements.setUnsentStatus.run(
              message.status,
              message.problem,
              message.clientMessageId,
            );
            if (Number(changes) === 0) {
              allThere = false;
            }
          }
          return allThere;
        }),
      ),

    /**
     * Gives the channel's queued replies to each of `parents` (by id) the
     * excerpt of its text now, empty for a deleted one, in one transaction:
     * the parent's earlier text stays in no row. A row it changes is a text
     * written over ({@link takeTextOverwritten}): its earlier excerpt may
     * still be in the write-ahead log, which `Cache.ts` then truncates a
     * moment later, as after an edit.
     */
    setUnsentExcerpts: (
      workspaceId: string,
      channelId: string,
      parents: ReadonlyArray<{ readonly id: string } & ParentText>,
    ): void =>
      durably(database, () =>
        inTransaction(database, () => {
          for (const parent of parents) {
            const { excerpt, cut } = excerptOfParent(parent);
            const cutColumn = cut ? 1 : 0;
            const { changes } = statements.setUnsentExcerpts.run(
              excerpt,
              cutColumn,
              workspaceId,
              channelId,
              parent.id,
              excerpt,
              cutColumn,
            );
            if (Number(changes) > 0) {
              textOverwritten = true;
            }
          }
        }),
      ),

    /**
     * Gives every queued reply of the channel the excerpt of its parent's
     * text in `known` (messages just read), else none, in one transaction:
     * for when the app no longer knows which of the channel's parents were
     * deleted (`Cache.ts`). A row it changes is a text written over, as for
     * {@link setUnsentExcerpts}.
     */
    resetUnsentExcerpts: (
      workspaceId: string,
      channelId: string,
      known: ReadonlyArray<{ readonly id: string } & ParentText>,
    ): void =>
      durably(database, () =>
        inTransaction(database, () => {
          const { changes } = statements.blankUnsentExcerpts.run(workspaceId, channelId);
          if (Number(changes) > 0) {
            textOverwritten = true;
          }
          for (const parent of known) {
            const { excerpt, cut } = excerptOfParent(parent);
            const cutColumn = cut ? 1 : 0;
            statements.setUnsentExcerpts.run(
              excerpt,
              cutColumn,
              workspaceId,
              channelId,
              parent.id,
              excerpt,
              cutColumn,
            );
          }
        }),
      ),

    /** Takes messages out of the queue; an id that is not there is skipped. */
    deleteUnsent: (clientMessageIds: ReadonlyArray<string>) =>
      durably(database, () =>
        inTransaction(database, () => {
          for (const clientMessageId of clientMessageIds) {
            statements.deleteUnsent.run(clientMessageId);
          }
        }),
      ),

    /**
     * Takes a channel's queued messages out, or a whole workspace's when
     * `channelId` is left out: the person left it. Returns whether it took
     * any.
     */
    deleteUnsentOf: (workspaceId: string, channelId?: string): boolean =>
      durably(
        database,
        () =>
          Number(
            (channelId === undefined
              ? statements.deleteUnsentOfWorkspace.run(workspaceId)
              : statements.deleteUnsentOfChannel.run(workspaceId, channelId)
            ).changes,
          ) > 0,
      ),

    /** Records an upload just started on the server; one recorded already stays as it is. */
    recordOpenUpload: (upload: OpenUpload) => {
      durably(database, () =>
        statements.recordOpenUpload.run(upload.fileId, upload.workspaceId, upload.channelId),
      );
    },

    /** Forgets uploads sent, removed, or gone on the server; an id not recorded is skipped. */
    forgetOpenUploads: (fileIds: ReadonlyArray<string>) => {
      if (fileIds.length === 0) {
        return;
      }
      durably(database, () =>
        inTransaction(database, () => {
          for (const fileId of fileIds) {
            statements.forgetOpenUpload.run(fileId);
          }
        }),
      );
    },

    /** Every recorded open upload, oldest first; a row not as this app writes it is left out. */
    openUploads: (): ReadonlyArray<OpenUpload> =>
      statements.openUploads.all().flatMap((row) => {
        const fileId = row["file_id"];
        const workspaceId = row["workspace_id"];
        const channelId = row["channel_id"];
        return typeof fileId === "string" &&
          typeof workspaceId === "string" &&
          typeof channelId === "string"
          ? [{ fileId, workspaceId, channelId }]
          : [];
      }),

    /**
     * Makes the file's queue exactly `queue`, in its order, in one
     * transaction: for when the file may differ from what `Cache.ts` holds
     * in memory (a write that failed, or a new file built in place of an
     * unusable one). Returns whether it took away a message `queue` does
     * not hold: its text may still be in the write-ahead log, which
     * `Cache.ts` then truncates.
     */
    replaceUnsent: (queue: ReadonlyArray<UnsentMessage>): boolean =>
      durably(database, () =>
        inTransaction(database, () => {
          const kept = new Set(queue.map((message) => message.clientMessageId));
          const removed = statements.unsentIds
            .all()
            .some((row) => typeof row["id"] !== "string" || !kept.has(row["id"]));
          statements.deleteAllUnsent.run();
          for (const message of queue) {
            saveUnsentRow(message);
          }
          return removed;
        }),
      ),
  };
};

export type CacheDatabase = ReturnType<typeof makeCacheDatabase>;

/**
 * An upload this app started on the server and has not seen sent or
 * removed (`open_uploads`): the ids to remove it with, nothing more.
 */
export interface OpenUpload {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly fileId: string;
}
