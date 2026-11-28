import { ChannelView, ConversationView, Message, MessageEvent, WorkspaceView } from "@zeke/shared";
import { DateTime, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { joinRun, spanOfStretch } from "./messageRuns.ts";
import { type UnsentMessage, unsentProblems } from "./unsentMessages.ts";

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
 * run of messages per channel (see `messageRuns.ts`, a history line with
 * its `event`), and the names of the messages' authors. No token ever
 * enters it.
 *
 * Runs: each channel row names its current run (`run_id`, a random id),
 * and every message row belongs to one run. Reads go through the channel's
 * current run only, so messages of two runs can never be read as one. A
 * new stretch that leaves a gap after the run starts a new run; leaving a
 * channel or a workspace takes its rows away. Either way the old run's id
 * goes to `dropped_runs` at once, in the same small transaction, and its
 * messages are deleted later, a chunk at a time (`deleteDroppedChunk`),
 * so no single statement deletes thousands of rows while the main process
 * waits.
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
 * The layout of the tables, kept in SQLite's `user_version`. Raise it with
 * every change to the tables, and add the step that brings the layout
 * before it up to date to {@link migrations}.
 */
export const cacheLayoutVersion = 4;

/**
 * The step from each layout to the next: `migrations[n]` turns layout `n`
 * into `n + 1`, and `migrations[0]` builds the first layout in an empty
 * file. They run in order, each in its own transaction, so a file of any
 * older layout is brought up to date without losing what a step keeps.
 *
 * The tables of the first step are copies of what the server said, so a
 * later step may simply drop and rebuild them (the next catch-up fills
 * them again).
 *
 * `unsent_messages` (the second step) is different: it holds the messages
 * the person wrote that the server has not saved yet, which only this
 * computer has. A later step must migrate it, keeping every row, never
 * drop it; and no recovery path deletes a file whose queue can be read:
 * `keepUnusableCacheFile` in `cacheFiles.ts` moves such a file aside,
 * and `Cache.ts` carries its queue over into the new file with
 * {@link readUnsentFrom}, which reads that one table of a file of any
 * layout from 2 up to this one, whatever else in it is damaged. So a step
 * that changes the table must teach {@link readUnsentFrom} to read the
 * layouts before it too (see {@link unsentQueueQueryFor}).
 */
const migrations: ReadonlyArray<(database: DatabaseSync) => void> = [
  (database) => {
    // `position` keeps the server's order of each list.
    database.exec(`
      CREATE TABLE workspaces (
        workspace_id TEXT PRIMARY KEY,
        position INTEGER NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL
      ) STRICT;

      CREATE TABLE channels (
        channel_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        name TEXT NOT NULL,
        visibility TEXT NOT NULL,
        is_general INTEGER NOT NULL,
        is_in_channel INTEGER NOT NULL,
        is_creator INTEGER NOT NULL,
        member_count INTEGER NOT NULL,
        run_id TEXT NOT NULL UNIQUE
      ) STRICT;
      CREATE INDEX channels_workspace_id_idx ON channels (workspace_id, position);

      CREATE TABLE messages (
        run_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        message_id TEXT NOT NULL,
        client_message_id TEXT NOT NULL,
        author_id TEXT,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (run_id, sequence)
      ) STRICT;
      -- Finds the authors no message names any more, after a clean-up.
      CREATE INDEX messages_author_id_idx ON messages (author_id);

      CREATE TABLE authors (
        user_id TEXT PRIMARY KEY,
        name TEXT NOT NULL
      ) STRICT;

      -- Runs no channel names any more, whose messages are being deleted.
      CREATE TABLE dropped_runs (
        run_id TEXT PRIMARY KEY
      ) STRICT;
    `);
  },
  (database) => {
    // The send queue (`unsentMessages.ts`). `position` is the rowid: each
    // new row gets one more than the largest, so the order of the rows is
    // the order the messages were written. Not tied to `channels`: a
    // message stays queued when its channel leaves the cached list.
    database.exec(`
      CREATE TABLE unsent_messages (
        position INTEGER PRIMARY KEY,
        client_message_id TEXT NOT NULL UNIQUE,
        workspace_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        text TEXT NOT NULL,
        status TEXT NOT NULL,
        problem TEXT
      ) STRICT;
      -- Deletes a channel's or a workspace's unsent messages when the person leaves it.
      CREATE INDEX unsent_messages_channel_idx ON unsent_messages (workspace_id, channel_id);
    `);
  },
  (database) => {
    // The names of a queued message's workspace and channel when it was
    // written, to name them once they are gone ("Messages not sent").
    // Rows from layout 2 keep empty names.
    database.exec(`
      ALTER TABLE unsent_messages ADD COLUMN workspace_name TEXT NOT NULL DEFAULT '';
      ALTER TABLE unsent_messages ADD COLUMN channel_name TEXT NOT NULL DEFAULT '';
    `);
  },
  (database) => {
    // Conversations (direct messages) are channel rows: `conversation`
    // holds a conversation's people and newest entry as the JSON of
    // `ConversationView`, and is NULL for a channel. A history line keeps
    // what it says in `event`, the JSON of `MessageEvent`, NULL for a
    // written message. Rows from layout 3 are channels and written
    // messages (an app of that layout kept no conversation), so NULL is
    // right for every one of them. The send queue is not touched.
    database.exec(`
      ALTER TABLE channels ADD COLUMN conversation TEXT;
      ALTER TABLE messages ADD COLUMN event TEXT;
    `);
  },
];

/**
 * Why a file cannot be used as it is, from this module's own checks. It
 * carries no value from the file.
 */
export class CacheFileUnusable extends Error {
  readonly reason:
    "newer-layout" | "unknown-layout" | "missing-step" | "unexpected-value" | "gap-in-run";

  constructor(reason: CacheFileUnusable["reason"]) {
    super(`The cache file cannot be used (${reason}).`);
    this.name = "CacheFileUnusable";
    this.reason = reason;
  }
}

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

/** A row as `node:sqlite` returns it. */
type Row = Record<string, SQLOutputValue>;

/**
 * `decode`, throwing {@link CacheFileUnusable} in place of the decoder's
 * error, which would quote the value from the file.
 */
const unusableOnFailure =
  <A>(decode: (input: unknown) => A) =>
  (input: unknown): A => {
    try {
      return decode(input);
    } catch {
      throw new CacheFileUnusable("unexpected-value");
    }
  };

const decodeWorkspaces = unusableOnFailure(Schema.decodeUnknownSync(Schema.Array(WorkspaceView)));
const decodeChannels = unusableOnFailure(Schema.decodeUnknownSync(Schema.Array(ChannelView)));
const decodeMessages = unusableOnFailure(Schema.decodeUnknownSync(Schema.Array(Message)));
const encodeConversation = Schema.encodeSync(ConversationView);
const encodeEvent = Schema.encodeSync(MessageEvent);

/**
 * A JSON column's value as it was written: `null` stays `null`, and text
 * that is not JSON makes the file unusable (the error would quote it). The
 * decoder of the row checks its shape.
 */
const jsonColumn = (value: SQLOutputValue | undefined): unknown => {
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new CacheFileUnusable("unexpected-value");
  }
  try {
    return JSON.parse(value);
  } catch {
    throw new CacheFileUnusable("unexpected-value");
  }
};

/**
 * Runs `work` in one transaction: all of it is written, or none. Always
 * throws the error that stopped it.
 *
 * After some failures (a full disk, an input/output error, out of memory)
 * SQLite rolls the transaction back by itself. A `ROLLBACK` then fails
 * with "no transaction is active", SQLITE_ERROR, which would replace the
 * real error and make a full disk look like a damaged file, which is
 * deleted (see {@link classifyCacheFailure}). So it rolls back only a
 * transaction that is still open, and a failed rollback is not reported
 * in place of the error.
 *
 * A rollback that fails leaves the transaction open, and the next
 * `BEGIN IMMEDIATE` would fail with SQLITE_ERROR ("cannot start a
 * transaction within a transaction"), which reads as a damaged file and
 * gets it deleted. So the connection is closed then: closing ends the
 * transaction without writing it, and `Cache.ts` opens the file again at
 * the next call (see `CacheDatabase.isOpen`). Exported for its test.
 */
export const inTransaction = <A>(database: DatabaseSync, work: () => A): A => {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    if (database.isTransaction) {
      try {
        database.exec("ROLLBACK");
      } catch {
        try {
          database.close();
        } catch {
          // Nothing more can be done here; `error` says what went wrong.
        }
      }
    }
    throw error;
  }
};

const numberOf = (value: SQLOutputValue | undefined) => {
  if (typeof value !== "number") {
    throw new CacheFileUnusable("unexpected-value");
  }
  return value;
};

const textOf = (value: SQLOutputValue | undefined) => {
  if (typeof value !== "string") {
    throw new CacheFileUnusable("unexpected-value");
  }
  return value;
};

/** Rows of a messages read, newest first, as messages oldest first. */
const toMessages = (channelId: string, rows: ReadonlyArray<Row>) =>
  decodeMessages(
    rows.toReversed().map((row) => ({
      _tag: "Message",
      id: row["message_id"],
      channelId,
      sequence: row["sequence"],
      clientMessageId: row["client_message_id"],
      author:
        row["author_id"] === null || row["author_name"] === null
          ? null
          : // The picture is not kept: the window draws initials.
            { _tag: "Person", userId: row["author_id"], name: row["author_name"], image: null },
      text: row["text"],
      createdAt: row["created_at"],
      event: jsonColumn(row["event"]),
    })),
  );

/**
 * The query that reads the queue of a file of layout `version` (2 or
 * more), in the order written. Layout 2 has no names; they read as empty.
 */
const unsentQueueQueryFor = (version: number) =>
  version < 3
    ? `SELECT client_message_id, workspace_id, channel_id, text, status, problem,
         '' AS workspace_name, '' AS channel_name
       FROM unsent_messages ORDER BY position`
    : `SELECT client_message_id, workspace_id, channel_id, text, status, problem,
         workspace_name, channel_name
       FROM unsent_messages ORDER BY position`;

/**
 * Rows of the queue as unsent messages of `accountId`. A row that is not
 * as this app writes it (changed by another hand) is left out rather than
 * making the whole file unusable: it could not be sent anyway, and every
 * other row is a message only this computer has. Names no value, so none
 * can reach a log.
 */
const toUnsentMessages = (
  rows: ReadonlyArray<Row>,
  accountId: string,
): ReadonlyArray<UnsentMessage> =>
  rows.flatMap((row): ReadonlyArray<UnsentMessage> => {
    const clientMessageId = row["client_message_id"];
    const workspaceId = row["workspace_id"];
    const channelId = row["channel_id"];
    const text = row["text"];
    const status = row["status"];
    const problem = row["problem"];
    const workspaceName = row["workspace_name"];
    const channelName = row["channel_name"];
    if (
      typeof clientMessageId !== "string" ||
      typeof workspaceId !== "string" ||
      typeof channelId !== "string" ||
      typeof text !== "string" ||
      (status !== "waiting" && status !== "not-sent")
    ) {
      return [];
    }
    const knownProblem = unsentProblems.find((candidate) => candidate === problem) ?? null;
    return [
      {
        accountId,
        workspaceId,
        channelId,
        clientMessageId,
        text,
        status,
        // A refused message always says why; one whose reason is not
        // known reads as "not done".
        problem: status === "not-sent" ? (knownProblem ?? "not-done") : null,
        workspaceName: typeof workspaceName === "string" ? workspaceName : "",
        channelName: typeof channelName === "string" ? channelName : "",
      },
    ];
  });

/**
 * Reads only the queue of unsent messages from the file at `filePath`, a
 * file kept aside because it could not be used, or the file of an account
 * whose cache must go (see `Cache.ts`), and changes nothing in it: it is
 * opened read-only, so not even closing it can write to it (a read-write
 * connection may fold the write-ahead log into the file when it closes).
 * Whatever else in the file is damaged, the queue may still be readable.
 * A file of the first layout has no queue (empty); a newer layout than
 * this app's is not read at all (throws {@link CacheFileUnusable}
 * `newer-layout`): its queue may not mean what this app thinks, and the
 * newer app reads it back itself. Throws when the file or the table
 * cannot be read.
 */
export const readUnsentFrom = (filePath: string, accountId: string) => {
  const database = new DatabaseSync(filePath, { readOnly: true });
  try {
    database.exec(`PRAGMA busy_timeout = ${busyTimeoutMillis}`);
    const version = layoutOf(database);
    if (version > cacheLayoutVersion) {
      throw new CacheFileUnusable("newer-layout");
    }
    if (version < 2) {
      return [];
    }
    return toUnsentMessages(database.prepare(unsentQueueQueryFor(version)).all(), accountId);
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
const refuseNewerLayout = (filePath: string) => {
  const database = new DatabaseSync(filePath, { readOnly: true });
  try {
    database.exec(`PRAGMA busy_timeout = ${busyTimeoutMillis}`);
    if (layoutOf(database) > cacheLayoutVersion) {
      throw new CacheFileUnusable("newer-layout");
    }
  } finally {
    database.close();
  }
};

/** Brings the file's layout up to date, or throws when it cannot. */
const migrate = (database: DatabaseSync) => {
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
};

/**
 * What {@link CacheDatabase.saveMessages} did; for tests and the benchmark.
 * `kept-run` is a stretch that would have replaced the run, refused
 * because the caller asked to keep it (see `keepRun`).
 */
export type SaveOutcome =
  "merged" | "replaced" | "ignored" | "kept-run" | "no-channel" | "not-a-stretch";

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
 * until it reuses them.
 *
 * `maxPageCount` is for tests only: the most pages the file may grow to,
 * so a test can fill it as a full disk would. The app never passes it.
 */
export const openCacheDatabase = (
  filePath: string,
  options: { readonly maxPageCount?: number | undefined } = {},
) => {
  refuseNewerLayout(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`PRAGMA busy_timeout = ${busyTimeoutMillis}`);
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("PRAGMA synchronous = NORMAL");
    database.exec("PRAGMA checkpoint_fullfsync = ON");
    database.exec("PRAGMA secure_delete = ON");
    if (options.maxPageCount !== undefined) {
      // A whole number from a test, never from outside.
      database.exec(`PRAGMA max_page_count = ${Math.trunc(options.maxPageCount)}`);
    }
    migrate(database);
    return makeCacheDatabase(database);
  } catch (error) {
    database.close();
    throw error;
  }
};

const makeCacheDatabase = (database: DatabaseSync) => {
  const statements = {
    workspaces: database.prepare(
      "SELECT workspace_id AS id, name, role FROM workspaces ORDER BY position",
    ),
    workspaceIds: database.prepare("SELECT workspace_id AS id FROM workspaces"),
    hasWorkspace: database.prepare("SELECT 1 AS found FROM workspaces WHERE workspace_id = ?"),
    saveWorkspace: database.prepare(
      `INSERT INTO workspaces (workspace_id, position, name, role) VALUES (?, ?, ?, ?)
       ON CONFLICT (workspace_id) DO UPDATE SET
         position = excluded.position, name = excluded.name, role = excluded.role`,
    ),
    deleteWorkspace: database.prepare("DELETE FROM workspaces WHERE workspace_id = ?"),

    channels: database.prepare(
      `SELECT channel_id AS id, name, visibility, is_general AS isGeneral,
         is_in_channel AS isInChannel, is_creator AS isCreator, member_count AS memberCount,
         conversation
       FROM channels WHERE workspace_id = ? ORDER BY position`,
    ),
    runsOf: database.prepare(
      "SELECT channel_id AS id, run_id AS runId FROM channels WHERE workspace_id = ?",
    ),
    runOf: database.prepare(
      "SELECT run_id AS runId FROM channels WHERE channel_id = ? AND workspace_id = ?",
    ),
    deleteChannelsOf: database.prepare("DELETE FROM channels WHERE workspace_id = ?"),
    deleteChannel: database.prepare(
      "DELETE FROM channels WHERE channel_id = ? AND workspace_id = ?",
    ),
    // A new row gets a new run; a row already there keeps its run, so its
    // messages stay. The `WHERE` keeps one workspace's list from touching
    // a row filed under another (a channel belongs to one workspace).
    saveChannel: database.prepare(
      `INSERT INTO channels (channel_id, workspace_id, position, name, visibility, is_general,
         is_in_channel, is_creator, member_count, run_id, conversation)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (channel_id) DO UPDATE SET
         position = excluded.position, name = excluded.name, visibility = excluded.visibility,
         is_general = excluded.is_general, is_in_channel = excluded.is_in_channel,
         is_creator = excluded.is_creator, member_count = excluded.member_count,
         conversation = excluded.conversation
       WHERE channels.workspace_id = excluded.workspace_id`,
    ),
    setRun: database.prepare("UPDATE channels SET run_id = ? WHERE channel_id = ?"),

    // The two ends of a run, each one step down the primary key's index.
    // One `min()` and `max()` together would walk the whole run.
    runFirst: database.prepare(
      "SELECT sequence FROM messages WHERE run_id = ? ORDER BY sequence ASC LIMIT 1",
    ),
    runLast: database.prepare(
      "SELECT sequence FROM messages WHERE run_id = ? ORDER BY sequence DESC LIMIT 1",
    ),
    newestMessages: database.prepare(
      `SELECT m.sequence, m.message_id, m.client_message_id, m.author_id, a.name AS author_name,
         m.text, m.created_at, m.event
       FROM messages m LEFT JOIN authors a ON a.user_id = m.author_id
       WHERE m.run_id = ? ORDER BY m.sequence DESC LIMIT ?`,
    ),
    messagesBefore: database.prepare(
      `SELECT m.sequence, m.message_id, m.client_message_id, m.author_id, a.name AS author_name,
         m.text, m.created_at, m.event
       FROM messages m LEFT JOIN authors a ON a.user_id = m.author_id
       WHERE m.run_id = ? AND m.sequence < ? ORDER BY m.sequence DESC LIMIT ?`,
    ),
    insertMessage: database.prepare(
      `INSERT OR IGNORE INTO messages
         (run_id, sequence, message_id, client_message_id, author_id, text, created_at, event)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ),

    saveAuthor: database.prepare(
      `INSERT INTO authors (user_id, name) VALUES (?, ?)
       ON CONFLICT (user_id) DO UPDATE SET name = excluded.name WHERE name <> excluded.name`,
    ),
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

    checkpoint: database.prepare("PRAGMA wal_checkpoint(TRUNCATE)"),

    // The send queue is small (its caps are in `@zeke/shared/unsentMessages`)
    // and read whole only once per account and run, so reading it all in
    // order is fine.
    unsentMessages: database.prepare(unsentQueueQueryFor(cacheLayoutVersion)),
    // A message already queued keeps its place and gets the new status.
    saveUnsent: database.prepare(
      `INSERT INTO unsent_messages
         (client_message_id, workspace_id, channel_id, text, status, problem,
          workspace_name, channel_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (client_message_id) DO UPDATE SET
         status = excluded.status, problem = excluded.problem`,
    ),
    setUnsentStatus: database.prepare(
      "UPDATE unsent_messages SET status = ?, problem = ? WHERE client_message_id = ?",
    ),
    deleteUnsent: database.prepare("DELETE FROM unsent_messages WHERE client_message_id = ?"),
    deleteUnsentOfChannel: database.prepare(
      "DELETE FROM unsent_messages WHERE workspace_id = ? AND channel_id = ?",
    ),
    deleteUnsentOfWorkspace: database.prepare("DELETE FROM unsent_messages WHERE workspace_id = ?"),
    deleteAllUnsent: database.prepare("DELETE FROM unsent_messages"),
    unsentIds: database.prepare("SELECT client_message_id AS id FROM unsent_messages"),
  };

  /** Inserts or updates one queued message. Inside a transaction or alone. */
  const saveUnsentRow = (message: UnsentMessage) => {
    statements.saveUnsent.run(
      message.clientMessageId,
      message.workspaceId,
      message.channelId,
      message.text,
      message.status,
      message.problem,
      message.workspaceName,
      message.channelName,
    );
  };

  /** The channel's current run, when the channel is in the workspace's cached list. */
  const runOf = (workspaceId: string, channelId: string) => {
    const row = statements.runOf.get(channelId, workspaceId);
    return row === undefined ? undefined : textOf(row["runId"]);
  };

  /** The first and last sequence of a run, or `undefined` while it is empty. */
  const spanOfRun = (runId: string) => {
    const first = statements.runFirst.get(runId);
    const last = statements.runLast.get(runId);
    return first === undefined || last === undefined
      ? undefined
      : { first: numberOf(first["sequence"]), last: numberOf(last["sequence"]) };
  };

  /**
   * `messages`, a page of a run read oldest first, after checking it has no
   * hole: every write keeps a run free of gaps (see `messageRuns.ts`), and
   * the window shows a page as one stretch and catches up only after its
   * newest message, so a hole would never be filled. Only a file changed
   * by another hand, or damaged, has one: it is thrown away and built
   * again like any unusable file. When the page was read before a
   * sequence (`before`) and the run reaches that far, the page must end
   * just before it. Names no value, so none can reach a log.
   */
  const continuousPage = (
    messages: ReadonlyArray<Message>,
    runId: string,
    before?: number,
  ): ReadonlyArray<Message> => {
    const first = messages[0]?.sequence;
    if (first === undefined) {
      return messages;
    }
    for (const [index, message] of messages.entries()) {
      if (message.sequence !== first + index) {
        throw new CacheFileUnusable("gap-in-run");
      }
    }
    const newest = first + messages.length - 1;
    if (before !== undefined && newest !== before - 1) {
      const last = statements.runLast.get(runId);
      if (last !== undefined && numberOf(last["sequence"]) >= before) {
        throw new CacheFileUnusable("gap-in-run");
      }
    }
    return messages;
  };

  /** Deletes a workspace's channels and its row, and drops their runs. Inside a transaction. */
  const deleteWorkspaceRows = (workspaceId: string) => {
    for (const row of statements.runsOf.all(workspaceId)) {
      statements.dropRun.run(textOf(row["runId"]));
    }
    statements.deleteChannelsOf.run(workspaceId);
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

  return {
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

    /** The account's workspaces, in the server's order; empty when none are cached. */
    workspaces: (): ReadonlyArray<WorkspaceView> => decodeWorkspaces(statements.workspaces.all()),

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
          statements.saveWorkspace.run(workspace.id, position, workspace.name, workspace.role);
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
     * server's order; empty when none are cached.
     */
    channels: (workspaceId: string): ReadonlyArray<ChannelView> =>
      decodeChannels(
        statements.channels.all(workspaceId).map((row) => ({
          ...row,
          isGeneral: row["isGeneral"] === 1,
          isInChannel: row["isInChannel"] === 1,
          isCreator: row["isCreator"] === 1,
          conversation: jsonColumn(row["conversation"]),
        })),
      ),

    /**
     * Makes the channels of `workspaceId` `channels`, a list the server
     * just answered: each row is updated in place (keeping its run) or
     * added, and a channel no longer in it goes with its messages. Nothing
     * happens when the workspace is not cached: it is gone, or its list
     * has not been saved yet, and a channel list must not bring back what
     * a clean-up removed. Returns whether it removed anything.
     */
    replaceChannels: (workspaceId: string, channels: ReadonlyArray<ChannelView>) =>
      inTransaction(database, () => {
        if (statements.hasWorkspace.get(workspaceId) === undefined) {
          return false;
        }
        const removed = deleteChannelsNotIn(
          workspaceId,
          new Set(channels.map((channel) => channel.id)),
        );
        for (const [position, channel] of channels.entries()) {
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
          );
        }
        return removed;
      }),

    /**
     * Takes away the workspace's cached channels that `channelIds` does
     * not name, with their messages: the server just said the person is
     * in only those. Adds nothing (the ids carry no channel's fields).
     * Returns whether it removed anything.
     */
    keepOnlyChannels: (workspaceId: string, channelIds: ReadonlyArray<string>) =>
      inTransaction(database, () => deleteChannelsNotIn(workspaceId, new Set(channelIds))),

    /** The newest `limit` cached messages of the channel, oldest first. */
    newestMessages: (workspaceId: string, channelId: string, limit: number) => {
      const runId = runOf(workspaceId, channelId);
      return runId === undefined
        ? []
        : continuousPage(toMessages(channelId, statements.newestMessages.all(runId, limit)), runId);
    },

    /**
     * The `limit` cached messages just before sequence `before`, oldest
     * first. They are part of the channel's one run, so they have no gap
     * among them, nor between them and `before` when the run reaches it
     * (both checked: {@link continuousPage}); whether they reach `before`
     * is the caller's to check, since the run may end earlier.
     */
    messagesBefore: (workspaceId: string, channelId: string, before: number, limit: number) => {
      const runId = runOf(workspaceId, channelId);
      return runId === undefined
        ? []
        : continuousPage(
            toMessages(channelId, statements.messagesBefore.all(runId, before, limit)),
            runId,
            before,
          );
    },

    /**
     * Adds messages of one channel that the server answered, by the rule
     * of `messageRuns.ts`: they join the channel's run, start a new run in
     * its place when they leave a gap after it, and are left out when they
     * leave a gap before it. Only messages that are a stretch with no gap
     * enter, and only for a channel in the cached list, so a channel the
     * person only views, or one a clean-up removed, is never written.
     *
     * With `keepRun`, a stretch that would replace a run that has
     * messages is left out instead (`kept-run`): for the answer to a send,
     * one message that would otherwise throw away the cached history when
     * others posted meanwhile. The next catch-up brings it with the rest.
     */
    saveMessages: (
      workspaceId: string,
      channelId: string,
      messages: ReadonlyArray<Message>,
      options: { readonly keepRun: boolean } = { keepRun: false },
    ): SaveOutcome =>
      inTransaction(database, () => {
        const currentRun = runOf(workspaceId, channelId);
        if (currentRun === undefined) {
          return "no-channel";
        }
        const sorted = [
          ...new Map(
            messages
              .filter((message) => message.channelId === channelId)
              .map((message) => [message.sequence, message] as const),
          ).values(),
        ].toSorted((left, right) => left.sequence - right.sequence);
        const span = spanOfStretch(sorted.map((message) => message.sequence));
        if (span === undefined) {
          return "not-a-stretch";
        }
        const run = spanOfRun(currentRun);
        const change = joinRun(run, span);
        if (change === "ignore") {
          return "ignored";
        }
        if (change === "replace" && run !== undefined && options.keepRun) {
          return "kept-run";
        }
        // An empty run is simply filled; a run with messages is dropped.
        let runId = currentRun;
        if (change === "replace" && run !== undefined) {
          runId = randomUUID();
          statements.setRun.run(runId, channelId);
          statements.dropRun.run(currentRun);
        }
        for (const message of sorted) {
          statements.insertMessage.run(
            runId,
            message.sequence,
            message.id,
            message.clientMessageId,
            message.author?.userId ?? null,
            message.text,
            DateTime.formatIso(message.createdAt),
            message.event === null ? null : JSON.stringify(encodeEvent(message.event)),
          );
          if (message.author !== null) {
            statements.saveAuthor.run(message.author.userId, message.author.name);
          }
        }
        return change === "replace" ? "replaced" : "merged";
      }),

    /**
     * Takes a channel's row away and drops its run: it is gone for the
     * person. Returns whether there was a row.
     */
    forgetChannel: (workspaceId: string, channelId: string) =>
      inTransaction(database, () => {
        const runId = runOf(workspaceId, channelId);
        if (runId === undefined) {
          return false;
        }
        statements.dropRun.run(runId);
        statements.deleteChannel.run(channelId, workspaceId);
        return true;
      }),

    /**
     * Takes a workspace and its channels away, and drops their runs: it is
     * gone for the person. Returns whether there was a row.
     */
    forgetWorkspace: (workspaceId: string) =>
      inTransaction(database, () => deleteWorkspaceRows(workspaceId)),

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
