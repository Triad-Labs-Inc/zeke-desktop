import { Channel, Message, WorkspaceView } from "@zeke/shared";
import { DateTime, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { joinRun, spanOfStretch } from "../messages/messageRuns.ts";

/**
 * One account's local cache file, through the SQLite built into Electron's
 * Node (`node:sqlite`). This file and `cacheFiles.ts` are the only code
 * that touches the file; `Cache.ts` wraps them for the rest of the main
 * process. Everything here is synchronous and throws on any problem:
 * `Cache.ts` decides what a failure means (delete the file and start
 * again), so nothing here logs.
 *
 * What the file holds is what the server last answered this account: its
 * workspaces, the channels it is in in each, one run of messages per
 * channel (see `messageRuns.ts`), and the names of the messages' authors.
 * No token ever enters it.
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
 * one runs. `scripts/cache-benchmark.ts` measures them on a large file.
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
export const cacheLayoutVersion = 1;

/**
 * The step from each layout to the next: `migrations[n]` turns layout `n`
 * into `n + 1`, and `migrations[0]` builds the first layout in an empty
 * file. They run in order, each in its own transaction, so a file of any
 * older layout is brought up to date without losing what a step keeps.
 *
 * The tables below are copies of what the server said, so a later step
 * may simply drop and rebuild them (the next catch-up fills them again).
 * A table that holds something only this computer has, such as messages
 * still waiting to be sent, must be migrated by its step, never dropped.
 * A file this list cannot bring up to date (a newer layout, or not ours)
 * is deleted and built again by `Cache.ts`.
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
];

/** A row as `node:sqlite` returns it. */
type Row = Record<string, SQLOutputValue>;

const decodeWorkspaces = Schema.decodeUnknownSync(Schema.Array(WorkspaceView));
const decodeChannels = Schema.decodeUnknownSync(Schema.Array(Channel));
const decodeMessages = Schema.decodeUnknownSync(Schema.Array(Message));

/** Runs `work` in one transaction: all of it is written, or none. */
const inTransaction = <A>(database: DatabaseSync, work: () => A): A => {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
};

const numberOf = (value: SQLOutputValue | undefined) => {
  if (typeof value !== "number") {
    throw new Error("The cache file holds a value of an unexpected type.");
  }
  return value;
};

const textOf = (value: SQLOutputValue | undefined) => {
  if (typeof value !== "string") {
    throw new Error("The cache file holds a value of an unexpected type.");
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
    })),
  );

/** Brings the file's layout up to date, or throws when it cannot. */
const migrate = (database: DatabaseSync) => {
  const version = numberOf(database.prepare("PRAGMA user_version").get()?.["user_version"]);
  if (version > cacheLayoutVersion) {
    throw new Error("The cache file has a newer layout than this app knows.");
  }
  if (version === 0) {
    const tables = numberOf(
      database.prepare("SELECT count(*) AS tables FROM sqlite_schema").get()?.["tables"],
    );
    if (tables > 0) {
      throw new Error("The cache file holds tables this app did not make.");
    }
  }
  for (let from = version; from < cacheLayoutVersion; from += 1) {
    const step = migrations[from];
    if (step === undefined) {
      throw new Error("A cache layout step is missing.");
    }
    inTransaction(database, () => {
      step(database);
      // A whole number from this file, never from outside.
      database.exec(`PRAGMA user_version = ${from + 1}`);
    });
  }
};

/** What {@link CacheDatabase.saveMessages} did; for tests and the benchmark. */
export type SaveOutcome = "merged" | "replaced" | "ignored" | "no-channel" | "not-a-stretch";

/**
 * How many messages {@link CacheDatabase.deleteDroppedChunk} deletes at a
 * time: about 3 ms on a large file (see the benchmark).
 */
export const droppedChunkSize = 1000;

/**
 * Opens one account's cache file, which must exist, and brings its layout
 * up to date. Throws when the file is not a SQLite database, holds a
 * layout this app does not know, or cannot be opened at all: the caller
 * then deletes it and tries once more.
 *
 * The journal is a write-ahead log (`-wal` and `-shm` beside the file
 * while it is open), with `synchronous = NORMAL`: a write does not wait
 * for the disk, and a power cut can lose only the last writes, which the
 * next catch-up brings back. `secure_delete` overwrites what is deleted,
 * so leaving a workspace removes its messages from the disk, not only from
 * the tables.
 */
export const openCacheDatabase = (filePath: string) => {
  const database = new DatabaseSync(filePath);
  try {
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("PRAGMA synchronous = NORMAL");
    database.exec("PRAGMA secure_delete = ON");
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
    deleteWorkspaces: database.prepare("DELETE FROM workspaces"),
    insertWorkspace: database.prepare(
      "INSERT INTO workspaces (workspace_id, position, name, role) VALUES (?, ?, ?, ?)",
    ),
    deleteWorkspace: database.prepare("DELETE FROM workspaces WHERE workspace_id = ?"),

    channels: database.prepare(
      `SELECT channel_id AS id, name, visibility, is_general AS isGeneral,
         is_in_channel AS isInChannel, is_creator AS isCreator, member_count AS memberCount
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
    insertChannel: database.prepare(
      `INSERT INTO channels (channel_id, workspace_id, position, name, visibility, is_general,
         is_in_channel, is_creator, member_count, run_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    setRun: database.prepare("UPDATE channels SET run_id = ? WHERE channel_id = ?"),

    runSpan: database.prepare(
      "SELECT min(sequence) AS first, max(sequence) AS last FROM messages WHERE run_id = ?",
    ),
    newestMessages: database.prepare(
      `SELECT m.sequence, m.message_id, m.client_message_id, m.author_id, a.name AS author_name,
         m.text, m.created_at
       FROM messages m LEFT JOIN authors a ON a.user_id = m.author_id
       WHERE m.run_id = ? ORDER BY m.sequence DESC LIMIT ?`,
    ),
    messagesBefore: database.prepare(
      `SELECT m.sequence, m.message_id, m.client_message_id, m.author_id, a.name AS author_name,
         m.text, m.created_at
       FROM messages m LEFT JOIN authors a ON a.user_id = m.author_id
       WHERE m.run_id = ? AND m.sequence < ? ORDER BY m.sequence DESC LIMIT ?`,
    ),
    insertMessage: database.prepare(
      `INSERT OR IGNORE INTO messages
         (run_id, sequence, message_id, client_message_id, author_id, text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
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
  };

  /** The channel's current run, when the channel is in the workspace's cached list. */
  const runOf = (workspaceId: string, channelId: string) => {
    const row = statements.runOf.get(channelId, workspaceId);
    return row === undefined ? undefined : textOf(row["runId"]);
  };

  /** Deletes a workspace's channels and its row, and drops their runs. Inside a transaction. */
  const deleteWorkspaceRows = (workspaceId: string) => {
    for (const row of statements.runsOf.all(workspaceId)) {
      statements.dropRun.run(textOf(row["runId"]));
    }
    statements.deleteChannelsOf.run(workspaceId);
    statements.deleteWorkspace.run(workspaceId);
  };

  return {
    close: () => database.close(),

    /** The account's workspaces, in the server's order; empty when none are cached. */
    workspaces: (): ReadonlyArray<WorkspaceView> => decodeWorkspaces(statements.workspaces.all()),

    /**
     * Replaces the account's workspaces with `workspaces`, a list the
     * server just answered. A workspace no longer in it is gone for the
     * person, so its channels and messages go too.
     */
    replaceWorkspaces: (workspaces: ReadonlyArray<WorkspaceView>) =>
      inTransaction(database, () => {
        const kept = new Set(workspaces.map((workspace) => workspace.id));
        for (const row of statements.workspaceIds.all()) {
          const workspaceId = textOf(row["id"]);
          if (!kept.has(workspaceId)) {
            deleteWorkspaceRows(workspaceId);
          }
        }
        statements.deleteWorkspaces.run();
        for (const [position, workspace] of workspaces.entries()) {
          statements.insertWorkspace.run(workspace.id, position, workspace.name, workspace.role);
        }
      }),

    /** The channels the person is in, in the server's order; empty when none are cached. */
    channels: (workspaceId: string): ReadonlyArray<Channel> =>
      decodeChannels(
        statements.channels.all(workspaceId).map((row) => ({
          _tag: "Channel",
          ...row,
          isGeneral: row["isGeneral"] === 1,
          isInChannel: row["isInChannel"] === 1,
          isCreator: row["isCreator"] === 1,
        })),
      ),

    /**
     * Replaces the channels of `workspaceId` with `channels`, a list the
     * server just answered; a channel no longer in it goes with its
     * messages, and one that stays keeps its run. Nothing happens when the
     * workspace is not cached: it is gone, or its list has not been saved
     * yet, and a channel list must not bring back what a clean-up removed.
     * Returns whether it saved.
     */
    replaceChannels: (workspaceId: string, channels: ReadonlyArray<Channel>) =>
      inTransaction(database, () => {
        if (statements.hasWorkspace.get(workspaceId) === undefined) {
          return false;
        }
        const runs = new Map(
          statements.runsOf
            .all(workspaceId)
            .map((row) => [textOf(row["id"]), textOf(row["runId"])] as const),
        );
        const kept = new Set(channels.map((channel) => channel.id));
        for (const [channelId, runId] of runs) {
          if (!kept.has(channelId)) {
            statements.dropRun.run(runId);
          }
        }
        statements.deleteChannelsOf.run(workspaceId);
        for (const [position, channel] of channels.entries()) {
          statements.insertChannel.run(
            channel.id,
            workspaceId,
            position,
            channel.name,
            channel.visibility,
            channel.isGeneral ? 1 : 0,
            channel.isInChannel ? 1 : 0,
            channel.isCreator ? 1 : 0,
            channel.memberCount,
            runs.get(channel.id) ?? randomUUID(),
          );
        }
        return true;
      }),

    /** The newest `limit` cached messages of the channel, oldest first. */
    newestMessages: (workspaceId: string, channelId: string, limit: number) => {
      const runId = runOf(workspaceId, channelId);
      return runId === undefined
        ? []
        : toMessages(channelId, statements.newestMessages.all(runId, limit));
    },

    /**
     * The `limit` cached messages just before sequence `before`, oldest
     * first. They are part of the channel's one run, so they have no gap
     * among them; whether they reach `before` is the caller's to check.
     */
    messagesBefore: (workspaceId: string, channelId: string, before: number, limit: number) => {
      const runId = runOf(workspaceId, channelId);
      return runId === undefined
        ? []
        : toMessages(channelId, statements.messagesBefore.all(runId, before, limit));
    },

    /**
     * Adds messages of one channel that the server answered, by the rule
     * of `messageRuns.ts`: they join the channel's run, start a new run in
     * its place when they leave a gap after it, and are left out when they
     * leave a gap before it. Only messages that are a stretch with no gap
     * enter, and only for a channel in the cached list, so a channel the
     * person only views, or one a clean-up removed, is never written.
     */
    saveMessages: (
      workspaceId: string,
      channelId: string,
      messages: ReadonlyArray<Message>,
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
        const stored = statements.runSpan.get(currentRun);
        const first = stored?.["first"];
        const last = stored?.["last"];
        const run =
          typeof first === "number" && typeof last === "number" ? { first, last } : undefined;
        const change = joinRun(run, span);
        if (change === "ignore") {
          return "ignored";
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
          );
          if (message.author !== null) {
            statements.saveAuthor.run(message.author.userId, message.author.name);
          }
        }
        return change === "replace" ? "replaced" : "merged";
      }),

    /** Takes a channel's row away and drops its run: it is gone for the person. */
    forgetChannel: (workspaceId: string, channelId: string) =>
      inTransaction(database, () => {
        const runId = runOf(workspaceId, channelId);
        if (runId !== undefined) {
          statements.dropRun.run(runId);
          statements.deleteChannel.run(channelId, workspaceId);
        }
      }),

    /** Takes a workspace and its channels away, and drops their runs: it is gone for the person. */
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
  };
};

export type CacheDatabase = ReturnType<typeof makeCacheDatabase>;
