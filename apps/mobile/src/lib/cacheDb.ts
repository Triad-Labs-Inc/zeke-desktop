import type { UnsentDocUpdate } from "@zeke/doc-sync";
import { draftKeyOf } from "@zeke/shared/draftKeys";
import type { PickedPerson } from "./mentionPicker.ts";
import {
  type Doc,
  type DocFolder,
  type MessageFile,
  readDoc,
  readDocFolder,
  readDraftPick,
  readSpaceList,
  type SpaceSummary,
  readMessageFiles,
} from "./wire.ts";

/**
 * The phone's local cache: what the app last saw from the server, kept so
 * screens open at once and work offline, plus what only the phone has yet
 * (drafts, messages waiting to be sent). Postgres stays the source of
 * truth; anything here can be dropped and fetched again.
 *
 * Every row is keyed by the account it belongs to, so two accounts on one
 * phone never see each other's cache, and signing out clears the account's
 * rows (`clearAccountData`). No session token is ever stored here.
 *
 * The SQL runs through {@link SqliteDriver}: `expo-sqlite` in the app
 * (`platform/expoSqliteDriver.ts`) and `node:sqlite` in the tests, so the
 * tests run the real SQL, constraints and migrations.
 */

/** A bound value; a `Uint8Array` is stored as a BLOB. */
export type SqlValue = string | number | Uint8Array | null;

export type SqlRow = Readonly<Record<string, unknown>>;

/** The few calls the cache needs from a SQLite connection. */
export interface SqliteDriver {
  /** Runs one or more statements without parameters. */
  readonly exec: (sql: string) => Promise<void>;
  readonly run: (
    sql: string,
    params?: ReadonlyArray<SqlValue>,
  ) => Promise<{ readonly changes: number; readonly lastInsertRowId: number }>;
  readonly all: (sql: string, params?: ReadonlyArray<SqlValue>) => Promise<ReadonlyArray<SqlRow>>;
  readonly close: () => Promise<void>;
}

/**
 * The schema, one entry per version. `PRAGMA user_version` holds how many
 * have run; each runs once, in its own transaction. Never edit an entry
 * that has shipped: add the next one.
 */
export const cacheMigrations: ReadonlyArray<string> = [
  `
  CREATE TABLE workspaces (
    account_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    icon_version INTEGER,
    PRIMARY KEY (account_id, workspace_id)
  ) WITHOUT ROWID;

  CREATE TABLE channels (
    account_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    topic TEXT,
    unread_count INTEGER NOT NULL DEFAULT 0,
    mention_count INTEGER NOT NULL DEFAULT 0,
    is_favorite INTEGER NOT NULL DEFAULT 0,
    is_slack_linked INTEGER NOT NULL DEFAULT 0,
    is_external INTEGER NOT NULL DEFAULT 0,
    notify TEXT,
    PRIMARY KEY (account_id, workspace_id, channel_id)
  ) WITHOUT ROWID;

  CREATE TABLE messages (
    account_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    message_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    parent_message_id TEXT,
    payload TEXT NOT NULL,
    PRIMARY KEY (account_id, workspace_id, channel_id, sequence)
  ) WITHOUT ROWID;

  CREATE INDEX messages_position_idx
    ON messages (account_id, workspace_id, channel_id, position);
  CREATE UNIQUE INDEX messages_message_id_idx ON messages (account_id, message_id);

  CREATE TABLE drafts (
    account_id TEXT NOT NULL,
    draft_key TEXT NOT NULL,
    body TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (account_id, draft_key)
  ) WITHOUT ROWID;

  CREATE TABLE offline_queue (
    client_message_id TEXT PRIMARY KEY NOT NULL,
    account_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    body TEXT NOT NULL,
    parent_message_id TEXT,
    broadcast_to_channel INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'failed')),
    error TEXT,
    created_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0
  );

  CREATE INDEX offline_queue_place_idx
    ON offline_queue (account_id, workspace_id, channel_id, created_at);

  CREATE TABLE kv_meta (
    account_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (account_id, key)
  ) WITHOUT ROWID;
  `,
  // The workspace shell: each row's whole server object (a `Channel` or a
  // `Conversation`) and read state, so Home and DMs draw from the cache
  // alone; the workspace's people; and the phone's own settings, which
  // belong to no account.
  `
  ALTER TABLE channels ADD COLUMN payload TEXT;
  ALTER TABLE channels ADD COLUMN latest_sequence INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE channels ADD COLUMN last_read_sequence INTEGER;
  ALTER TABLE channels ADD COLUMN is_hidden INTEGER NOT NULL DEFAULT 0;

  CREATE TABLE members (
    account_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (account_id, workspace_id, user_id)
  ) WITHOUT ROWID;

  CREATE TABLE device_meta (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
  ) WITHOUT ROWID;
  `,
  // A queued message's completed uploads (`MessageFile`s as JSON), sent as
  // its `fileIds` and kept from the removal of unsent uploads. Cached
  // messages are read again: an older app kept files as names alone, which
  // the reader of whole `MessageFile`s would skip.
  `
  ALTER TABLE offline_queue ADD COLUMN files TEXT NOT NULL DEFAULT '[]';
  DELETE FROM messages;
  `,
  // A workspace's settings the phone acts on offline: link previews
  // (1, 0, or NULL for the server's default) and how long its messages
  // are kept (the server's `RetentionChoice` as text); NULL where the
  // server did not say.
  `
  ALTER TABLE workspaces ADD COLUMN link_previews INTEGER;
  ALTER TABLE workspaces ADD COLUMN message_retention TEXT;
  `,
  // Docs, as the desktop app keeps them (`cacheDocs.ts` there). `doc_lists`
  // marks a workspace whose list was saved, so an empty list reads apart
  // from none; `doc_list_docs` and `doc_list_folders` hold each `Doc` and
  // `DocFolder` as the server sent it, in its order. `doc_snapshots` holds
  // the merged Yjs state of a doc opened here, a copy the next sync
  // corrects. `unsent_doc_updates` holds the person's own edits the doc's
  // room has not stored yet, which only this phone has: `seq` travels as
  // the frame's `clientSeq`, so AUTOINCREMENT never gives a number twice.
  `
  CREATE TABLE doc_lists (
    account_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (account_id, workspace_id)
  ) WITHOUT ROWID;

  CREATE TABLE doc_list_docs (
    account_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    doc_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (account_id, workspace_id, doc_id)
  ) WITHOUT ROWID;

  CREATE INDEX doc_list_docs_position_idx ON doc_list_docs (account_id, workspace_id, position);

  CREATE TABLE doc_list_folders (
    account_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    folder_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (account_id, workspace_id, folder_id)
  ) WITHOUT ROWID;

  CREATE INDEX doc_list_folders_position_idx
    ON doc_list_folders (account_id, workspace_id, position);

  CREATE TABLE doc_snapshots (
    account_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    doc_id TEXT NOT NULL,
    snapshot BLOB NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (account_id, workspace_id, doc_id)
  ) WITHOUT ROWID;

  CREATE TABLE unsent_doc_updates (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    doc_id TEXT NOT NULL,
    update_bytes BLOB NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX unsent_doc_updates_doc_idx
    ON unsent_doc_updates (account_id, workspace_id, doc_id, seq);
  `,
  // The Spaces the person is in, per workspace, as the server last listed
  // them (`SpaceList`, its JSON), so the Spaces hub opens at once offline.
  // Their documents are in `doc_list_docs` with the rest (`Doc.spaceId`).
  `
  CREATE TABLE space_lists (
    account_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (account_id, workspace_id)
  ) WITHOUT ROWID;
  `,
  // Pins and "Save for later": a message's pin (`MessagePin` as JSON, NULL
  // when not pinned) and whether the reader saved it (0 or 1, never 1 on a
  // deleted message), and a channel's count of shown pins. They stand beside
  // the payload, which the app before them wrote without these fields, so
  // every row already cached reads as unpinned and unsaved until the server
  // says otherwise; a save changes the row without touching the payload.
  `
  ALTER TABLE messages ADD COLUMN pinned TEXT;
  ALTER TABLE messages ADD COLUMN is_saved INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE channels ADD COLUMN pinned_count INTEGER NOT NULL DEFAULT 0;
  `,
  // Drafts follow the person between their devices (`MessageDrafts.ts` in
  // `@zeke/shared`), so each has the id the server knows it by, what the
  // server last said of it, and the people picked in it (JSON). A draft
  // from before keeps its words and gets an id here (a random version 4
  // uuid): never sent up and changed here, it goes up like one written now.
  // `ended_drafts` holds the ids deleted here that the server was not told
  // of yet, and a queued message the id of the draft it was written as.
  `
  ALTER TABLE drafts ADD COLUMN draft_id TEXT;
  ALTER TABLE drafts ADD COLUMN picked TEXT;
  ALTER TABLE drafts ADD COLUMN server_updated_at TEXT;
  ALTER TABLE drafts ADD COLUMN is_changed INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE drafts ADD COLUMN shared TEXT;
  UPDATE drafts SET draft_id = lower(
    hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) ||
    '-' || substr('89ab', 1 + (random() & 3), 1) || substr(hex(randomblob(2)), 2) ||
    '-' || hex(randomblob(6)));
  ALTER TABLE offline_queue ADD COLUMN draft_id TEXT;

  CREATE TABLE ended_drafts (
    account_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    draft_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    parent_message_id TEXT,
    PRIMARY KEY (account_id, workspace_id, draft_id)
  ) WITHOUT ROWID;
  `,
];

export interface CachedWorkspace {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly iconVersion: number | null;
  /** `1` on, `0` off, `null` when the server did not say. */
  readonly linkPreviews?: 0 | 1 | null;
  /** The server's retention choice as it names it, read back unchecked; `null` when it did not say. */
  readonly messageRetention?: string | null;
}

export type ChannelKind = "channel" | "dm" | "group";

/** A workspace's docs and the person's folders, as last listed. */
export interface CachedDocList {
  readonly docs: ReadonlyArray<Doc>;
  readonly folders: ReadonlyArray<DocFolder>;
}

/** What the cache holds of one doc: its snapshot, if any, and its unsent edits, oldest first. */
export interface CachedDoc {
  readonly snapshot: Uint8Array | undefined;
  readonly unsent: ReadonlyArray<UnsentDocUpdate>;
}

/** One doc of one account's workspace. */
export interface DocPlace {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly docId: string;
}

export interface CachedChannel {
  readonly id: string;
  readonly kind: ChannelKind;
  readonly name: string;
  readonly topic: string | null;
  readonly unreadCount: number;
  readonly mentionCount: number;
  readonly isFavorite: boolean;
  readonly isSlackLinked: boolean;
  readonly isExternal: boolean;
  /** The channel's notification setting, as the server names it, or `null` for the default. */
  readonly notify: string | null;
  /** The server's `Channel` or `Conversation` as JSON text, or `null` for a row from before it was kept. */
  readonly payload: string | null;
  readonly latestSequence: number;
  readonly lastReadSequence: number | null;
  /** A conversation the person hid from Home, kept for the DMs list. */
  readonly isHidden: boolean;
  /** How many of its messages are pinned and shown; 0 when not said. */
  readonly pinnedCount?: number;
}

export interface CachedMember {
  readonly userId: string;
  /** The server's `Member` as JSON text. */
  readonly payload: string;
}

export interface CachedMessage {
  readonly messageId: string;
  /** The channel's sequence number, issued by Postgres; the row's key. */
  readonly sequence: number;
  /** Where the message sits in the channel's list; pages are read by it. */
  readonly position: number;
  readonly parentMessageId: string | null;
  /** The message as the server sent it, as JSON text. */
  readonly payload: string;
  /** Its pin (`MessagePin`) as JSON text, or `null` when not pinned; read over the payload's. */
  readonly pinned?: string | null;
  /** Whether the reader saved it for later; read over the payload's. */
  readonly isSaved?: boolean;
}

/** `discarding` is never stored: the phone is forgetting the message now. */
export type QueueStatus = "queued" | "sending" | "failed" | "discarding";

export interface QueuedMessage {
  readonly clientMessageId: string;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly body: string;
  readonly parentMessageId: string | null;
  readonly broadcastToChannel: boolean;
  readonly status: QueueStatus;
  readonly error: string | null;
  readonly createdAt: number;
  readonly attempts: number;
  /** Its completed uploads, in the order it shows them; empty for a message of text alone. */
  readonly files: ReadonlyArray<MessageFile>;
  /** The draft it was written as: the send ends it on the server. */
  readonly draftId: string | null;
}

/** One message box of a workspace: a channel's own, or a thread's. */
export interface CachedBox {
  readonly channelId: string;
  readonly parentMessageId: string | null;
}

/** What was written in one message box and not sent, and where it stands with the server. */
export interface CachedDraft extends CachedBox {
  /** Its id for the server. */
  readonly id: string;
  readonly text: string;
  /** The people picked in it, or `null` when an app that did not keep them wrote it. */
  readonly picked: ReadonlyArray<PickedPerson> | null;
  /** When it last changed, in epoch milliseconds. */
  readonly updatedAt: number;
  /** The server's time of its last save there, or `null` before one was answered. */
  readonly serverUpdatedAt: string | null;
  /** Whether the person changed it here since the server took it. */
  readonly isChanged: boolean;
  /**
   * Text shared into it, until the server took a save that has it: it goes
   * after a newer copy of the server's, and stays when that one ends.
   */
  readonly shared: string | null;
}

/** A draft over here that the server is still to be told of, and the box it was in. */
export interface CachedEndedDraft extends CachedBox {
  readonly id: string;
}

export interface ChannelPlace {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly channelId: string;
}

const text = (row: SqlRow, column: string): string => {
  const value = row[column];
  if (typeof value !== "string") {
    throw new Error(`The cache column ${column} is not text.`);
  }
  return value;
};

const textOrNull = (row: SqlRow, column: string): string | null =>
  row[column] === null ? null : text(row, column);

const integer = (row: SqlRow, column: string): number => {
  const value = row[column];
  // `node:sqlite` may answer a bigint for a large integer; positions fit a double.
  const number = typeof value === "bigint" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isInteger(number)) {
    throw new Error(`The cache column ${column} is not an integer.`);
  }
  return number;
};

const integerOrNull = (row: SqlRow, column: string): number | null =>
  row[column] === null ? null : integer(row, column);

const flag = (value: boolean) => (value ? 1 : 0);

/** SQLite bind-parameter budget per batched statement (safely under 999 on all builds). */
const maxParamsPerStatement = 850;

/**
 * Runs a multi-row `INSERT` in chunks sized under {@link maxParamsPerStatement},
 * turning N async native-bridge calls into `ceil(N / chunkSize)`.
 */
const runBatchedInsert = async <T>(
  driver: SqliteDriver,
  prefix: string,
  rowPlaceholders: string,
  colsPerRow: number,
  rows: ReadonlyArray<T>,
  paramsOf: (row: T, index: number) => ReadonlyArray<SqlValue>,
  suffix = "",
): Promise<void> => {
  if (rows.length === 0) {
    return;
  }
  const chunkSize = Math.max(1, Math.floor(maxParamsPerStatement / colsPerRow));
  for (let start = 0; start < rows.length; start += chunkSize) {
    const end = Math.min(start + chunkSize, rows.length);
    const count = end - start;
    const placeholders = Array.from({ length: count }, () => rowPlaceholders).join(", ");
    const params: Array<SqlValue> = [];
    for (let index = start; index < end; index += 1) {
      params.push(...paramsOf(rows[index]!, index));
    }
    await driver.run(`${prefix} VALUES ${placeholders}${suffix}`, params);
  }
};

/**
 * A BLOB column's bytes, copied, so nothing outside holds a view of the
 * driver's buffer; `undefined` for an empty or non-BLOB value, which this
 * app never writes there.
 */
const bytesOf = (value: unknown): Uint8Array | undefined => {
  if (value instanceof Uint8Array) {
    return value.length === 0 ? undefined : Uint8Array.from(value);
  }
  if (value instanceof ArrayBuffer) {
    return value.byteLength === 0 ? undefined : new Uint8Array(value.slice(0));
  }
  return undefined;
};

/** A saved list's JSON payloads read back; `undefined` when any no longer reads. */
const readPayloads = <A>(
  rows: ReadonlyArray<SqlRow>,
  read: (body: unknown) => A | undefined,
): ReadonlyArray<A> | undefined => {
  const items: Array<A> = [];
  for (const row of rows) {
    let item: A | undefined;
    try {
      item = read(JSON.parse(text(row, "payload")));
    } catch {
      item = undefined;
    }
    if (item === undefined) {
      return undefined;
    }
    items.push(item);
  }
  return items;
};

const channelKinds: ReadonlyArray<string> = ["channel", "dm", "group"];
const queueStatuses: ReadonlyArray<string> = ["queued", "sending", "failed"];

const channelKindOf = (value: string): ChannelKind => {
  if (!channelKinds.includes(value)) {
    throw new Error("The cache holds a channel of an unknown kind.");
  }
  return value === "dm" ? "dm" : value === "group" ? "group" : "channel";
};

const queueStatusOf = (value: string): QueueStatus => {
  if (!queueStatuses.includes(value)) {
    throw new Error("The cache holds a queued message of an unknown status.");
  }
  return value === "sending" ? "sending" : value === "failed" ? "failed" : "queued";
};

/** The files column of a queued row; one this app can no longer read holds none. */
const queuedFilesOf = (row: SqlRow): ReadonlyArray<MessageFile> => {
  try {
    return readMessageFiles(JSON.parse(text(row, "files"))) ?? [];
  } catch {
    return [];
  }
};

const readQueued = (row: SqlRow): QueuedMessage => ({
  clientMessageId: text(row, "client_message_id"),
  workspaceId: text(row, "workspace_id"),
  channelId: text(row, "channel_id"),
  body: text(row, "body"),
  parentMessageId: textOrNull(row, "parent_message_id"),
  broadcastToChannel: integer(row, "broadcast_to_channel") === 1,
  status: queueStatusOf(text(row, "status")),
  error: textOrNull(row, "error"),
  createdAt: integer(row, "created_at"),
  attempts: integer(row, "attempts"),
  files: queuedFilesOf(row),
  draftId: textOrNull(row, "draft_id"),
});

/** The picked people of a draft's row; `null` where none were kept, or they no longer read. */
const draftPicksOf = (row: SqlRow): ReadonlyArray<PickedPerson> | null => {
  try {
    const parsed: unknown = JSON.parse(textOrNull(row, "picked") ?? "null");
    return Array.isArray(parsed)
      ? parsed.flatMap((each) => {
          const person = readDraftPick(each);
          return person === undefined ? [] : [person];
        })
      : null;
  } catch {
    return null;
  }
};

/** A draft's row, its box read from the end of its key, after `prefix`. */
const readDraftRow = (row: SqlRow, prefix: string): CachedDraft => {
  const [channelId = "", parentMessageId] = text(row, "draft_key").slice(prefix.length).split(" ");
  return {
    channelId,
    parentMessageId: parentMessageId ?? null,
    id: text(row, "draft_id"),
    text: text(row, "body"),
    picked: draftPicksOf(row),
    updatedAt: integer(row, "updated_at"),
    serverUpdatedAt: textOrNull(row, "server_updated_at"),
    isChanged: integer(row, "is_changed") === 1,
    shared: textOrNull(row, "shared"),
  };
};

/**
 * What the keys (`draftKeyOf`) of a workspace's drafts start with: the
 * account, the workspace and a space. Compared as text, never with LIKE,
 * whose `_` and `%` an id could hold.
 */
const draftPrefixOf = (accountId: string, workspaceId: string) =>
  draftKeyOf({ accountId, workspaceId, channelId: "", parentMessageId: null });

const readMessage = (row: SqlRow): CachedMessage => ({
  messageId: text(row, "message_id"),
  sequence: integer(row, "sequence"),
  position: integer(row, "position"),
  parentMessageId: textOrNull(row, "parent_message_id"),
  payload: text(row, "payload"),
  pinned: textOrNull(row, "pinned"),
  isSaved: integer(row, "is_saved") === 1,
});

const messageColumns =
  "message_id, sequence, position, parent_message_id, payload, pinned, is_saved";

/** Whether a message's payload is a tombstone: a deleted message is never marked saved. */
const isDeletedPayload = (payload: string): boolean => {
  try {
    const parsed: unknown = JSON.parse(payload);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      "deletedAt" in parsed &&
      parsed.deletedAt !== null &&
      parsed.deletedAt !== undefined
    );
  } catch {
    return false;
  }
};

/** The tables of a workspace's doc and Space lists, which the server answers again. */
const docListTables = ["doc_lists", "doc_list_docs", "doc_list_folders", "space_lists"];

/** The doc tables, every one keyed by account and workspace. */
const docTables = [...docListTables, "doc_snapshots", "unsent_doc_updates"];

/** The tables of a workspace's channels, people and messages, which the server answers again. */
const messageTables = ["channels", "members", "messages"];

/** The tables `clearAccountData` empties of an account's rows. */
const accountTables = [
  "workspaces",
  "channels",
  "members",
  "messages",
  "drafts",
  "ended_drafts",
  "offline_queue",
  "kv_meta",
  ...docTables,
];

/**
 * The tables Clear local cache empties: what the server answers again on
 * the next load (channels with their read state, people, messages, doc
 * lists). The workspaces list stays so the app opens offline; drafts, the
 * queue of unsent messages, unsent doc edits (with the snapshots they
 * build on), `kv_meta` and the phone's own `device_meta` (its
 * installation id) are the phone's alone and stay.
 */
const refetchableTables = [...messageTables, ...docListTables];

/** The tables `clearWorkspaceData` empties of one workspace's rows. */
const workspaceTables = [...messageTables, "ended_drafts", "offline_queue", ...docTables];

/**
 * Deletes the snapshots no unsent edit builds on, of every account; a
 * caller appends `AND ...` conditions to scope it. A Yjs update may build
 * on items only the snapshot holds, so a snapshot with unsent edits stays
 * for a rescue.
 */
const snapshotsWithoutUnsentSql = `
  DELETE FROM doc_snapshots
  WHERE NOT EXISTS (
    SELECT 1 FROM unsent_doc_updates u
    WHERE u.account_id = doc_snapshots.account_id
      AND u.workspace_id = doc_snapshots.workspace_id
      AND u.doc_id = doc_snapshots.doc_id
  )`;

/**
 * Opens the cache on `driver`: brings the schema up to date, then answers
 * the cache's operations. Writes run one at a time, each in a transaction.
 */
export const openCacheDb = async (driver: SqliteDriver) => {
  /**
   * Runs writes one at a time. The connection is shared, so a write made
   * while another write's transaction is open would join it, and roll back
   * with it. Reads of several queries that must agree run here too, so
   * none sees a transaction half done.
   */
  let queue: Promise<unknown> = Promise.resolve();

  const serial = <A>(work: () => Promise<A>): Promise<A> => {
    const next = queue.then(work);
    queue = next.catch(() => undefined);
    return next;
  };

  const write = (sql: string, params: ReadonlyArray<SqlValue>) =>
    serial(async () => {
      await driver.run(sql, params);
    });

  /** Runs one write alone, answering its result. */
  const runAlone = (sql: string, params: ReadonlyArray<SqlValue>) =>
    serial(() => driver.run(sql, params));

  const transaction = <A>(work: () => Promise<A>): Promise<A> =>
    serial(async () => {
      await driver.exec("BEGIN IMMEDIATE");
      try {
        const result = await work();
        await driver.exec("COMMIT");
        return result;
      } catch (error) {
        await driver.exec("ROLLBACK");
        throw error;
      }
    });

  await driver.exec("PRAGMA journal_mode = WAL");
  const [versionRow] = await driver.all("PRAGMA user_version");
  const version = versionRow === undefined ? 0 : integer(versionRow, "user_version");
  if (version > cacheMigrations.length) {
    // A newer app wrote this cache; an older one cannot read it safely.
    throw new Error("The cache was written by a newer version of the app.");
  }
  for (const [index, migration] of cacheMigrations.entries()) {
    if (index < version) {
      continue;
    }
    await transaction(async () => {
      await driver.exec(migration);
      // PRAGMA takes no parameters; the number is ours.
      await driver.exec(`PRAGMA user_version = ${index + 1}`);
    });
  }

  return {
    schemaVersion: async () => {
      const [row] = await driver.all("PRAGMA user_version");
      return row === undefined ? 0 : integer(row, "user_version");
    },

    /** The account's workspaces in the server's order. */
    listWorkspaces: async (accountId: string): Promise<ReadonlyArray<CachedWorkspace>> => {
      const rows = await driver.all(
        `SELECT workspace_id, name, role, icon_version, link_previews, message_retention
         FROM workspaces WHERE account_id = ? ORDER BY position`,
        [accountId],
      );
      return rows.map((row) => {
        const linkPreviews = integerOrNull(row, "link_previews");
        return {
          id: text(row, "workspace_id"),
          name: text(row, "name"),
          role: text(row, "role"),
          iconVersion: integerOrNull(row, "icon_version"),
          linkPreviews: linkPreviews === null ? null : linkPreviews === 0 ? 0 : 1,
          messageRetention: textOrNull(row, "message_retention"),
        };
      });
    },

    /** Replaces the account's workspaces with `workspaces`, in their order. */
    replaceWorkspaces: (accountId: string, workspaces: ReadonlyArray<CachedWorkspace>) =>
      transaction(async () => {
        await driver.run("DELETE FROM workspaces WHERE account_id = ?", [accountId]);
        for (const [position, workspace] of workspaces.entries()) {
          await driver.run(
            `INSERT INTO workspaces (account_id, workspace_id, position, name, role, icon_version,
               link_previews, message_retention)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              accountId,
              workspace.id,
              position,
              workspace.name,
              workspace.role,
              workspace.iconVersion,
              workspace.linkPreviews ?? null,
              workspace.messageRetention ?? null,
            ],
          );
        }
      }),

    /** A workspace's channels in the server's order. */
    listChannels: async (
      accountId: string,
      workspaceId: string,
    ): Promise<ReadonlyArray<CachedChannel>> => {
      const rows = await driver.all(
        `SELECT channel_id, kind, name, topic, unread_count, mention_count, is_favorite,
                is_slack_linked, is_external, notify, payload, latest_sequence,
                last_read_sequence, is_hidden, pinned_count
         FROM channels WHERE account_id = ? AND workspace_id = ? ORDER BY position`,
        [accountId, workspaceId],
      );
      return rows.map((row) => ({
        id: text(row, "channel_id"),
        kind: channelKindOf(text(row, "kind")),
        name: text(row, "name"),
        topic: textOrNull(row, "topic"),
        unreadCount: integer(row, "unread_count"),
        mentionCount: integer(row, "mention_count"),
        isFavorite: integer(row, "is_favorite") === 1,
        isSlackLinked: integer(row, "is_slack_linked") === 1,
        isExternal: integer(row, "is_external") === 1,
        notify: textOrNull(row, "notify"),
        payload: textOrNull(row, "payload"),
        latestSequence: integer(row, "latest_sequence"),
        lastReadSequence: integerOrNull(row, "last_read_sequence"),
        isHidden: integer(row, "is_hidden") === 1,
        pinnedCount: integer(row, "pinned_count"),
      }));
    },

    /** Replaces a workspace's channels with `channels`, in their order. */
    replaceChannels: (
      accountId: string,
      workspaceId: string,
      channels: ReadonlyArray<CachedChannel>,
    ) =>
      transaction(async () => {
        await driver.run("DELETE FROM channels WHERE account_id = ? AND workspace_id = ?", [
          accountId,
          workspaceId,
        ]);
        await runBatchedInsert(
          driver,
          `INSERT INTO channels (account_id, workspace_id, channel_id, position, kind, name,
             topic, unread_count, mention_count, is_favorite, is_slack_linked, is_external, notify,
             payload, latest_sequence, last_read_sequence, is_hidden, pinned_count)`,
          "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          18,
          channels,
          (channel, position) => [
            accountId,
            workspaceId,
            channel.id,
            position,
            channel.kind,
            channel.name,
            channel.topic,
            channel.unreadCount,
            channel.mentionCount,
            flag(channel.isFavorite),
            flag(channel.isSlackLinked),
            flag(channel.isExternal),
            channel.notify,
            channel.payload,
            channel.latestSequence,
            channel.lastReadSequence,
            flag(channel.isHidden),
            channel.pinnedCount ?? 0,
          ],
        );
      }),

    /** Updates one channel's cached read counts and sequences in place without rewriting the table. */
    updateChannelReadState: (
      accountId: string,
      workspaceId: string,
      channelId: string,
      state: {
        readonly latestSequence: number;
        readonly lastReadSequence: number | null;
        readonly unreadCount: number;
        readonly mentionCount: number;
      },
    ) =>
      write(
        `UPDATE channels
         SET latest_sequence = ?, last_read_sequence = ?, unread_count = ?, mention_count = ?
         WHERE account_id = ? AND workspace_id = ? AND channel_id = ?`,
        [
          state.latestSequence,
          state.lastReadSequence,
          state.unreadCount,
          state.mentionCount,
          accountId,
          workspaceId,
          channelId,
        ],
      ),

    /**
     * Saves a conversation whose newest entry changed. Its place stays the
     * one the last whole save gave: whoever reads the rows orders
     * conversations by that entry's time.
     */
    updateConversationPayload: (
      accountId: string,
      workspaceId: string,
      channelId: string,
      payload: string,
    ) =>
      write(
        `UPDATE channels SET payload = ?
         WHERE account_id = ? AND workspace_id = ? AND channel_id = ?`,
        [payload, accountId, workspaceId, channelId],
      ),

    /** Updates one channel's cached count of shown pins in place, as `PinsChanged` says it. */
    updateChannelPinnedCount: (
      accountId: string,
      workspaceId: string,
      channelId: string,
      pinnedCount: number,
    ) =>
      write(
        `UPDATE channels SET pinned_count = ?
         WHERE account_id = ? AND workspace_id = ? AND channel_id = ?`,
        [pinnedCount, accountId, workspaceId, channelId],
      ),

    /** Updates one channel's cached notification setting in place without rewriting the table. */
    updateChannelNotify: (
      accountId: string,
      workspaceId: string,
      channelId: string,
      notify: string | null,
    ) =>
      write(
        `UPDATE channels SET notify = ?
         WHERE account_id = ? AND workspace_id = ? AND channel_id = ?`,
        [notify, accountId, workspaceId, channelId],
      ),

    /** Updates cached read states (and optional notify settings) for many channels in place. */
    updateChannelReadStates: (
      accountId: string,
      workspaceId: string,
      entries: ReadonlyArray<{
        readonly channelId: string;
        readonly latestSequence: number;
        readonly lastReadSequence: number | null;
        readonly unreadCount: number;
        readonly mentionCount: number;
        readonly notify: string | null;
      }>,
    ) =>
      entries.length === 0
        ? Promise.resolve()
        : transaction(async () => {
            for (const entry of entries) {
              await driver.run(
                `UPDATE channels
                 SET latest_sequence = ?, last_read_sequence = ?, unread_count = ?,
                     mention_count = ?, notify = ?
                 WHERE account_id = ? AND workspace_id = ? AND channel_id = ?`,
                [
                  entry.latestSequence,
                  entry.lastReadSequence,
                  entry.unreadCount,
                  entry.mentionCount,
                  entry.notify,
                  accountId,
                  workspaceId,
                  entry.channelId,
                ],
              );
            }
          }),

    /** A workspace's people in the server's order. */
    listMembers: async (
      accountId: string,
      workspaceId: string,
    ): Promise<ReadonlyArray<CachedMember>> => {
      const rows = await driver.all(
        `SELECT user_id, payload FROM members
         WHERE account_id = ? AND workspace_id = ? ORDER BY position`,
        [accountId, workspaceId],
      );
      return rows.map((row) => ({ userId: text(row, "user_id"), payload: text(row, "payload") }));
    },

    /** Replaces a workspace's people with `members`, in their order. */
    replaceMembers: (
      accountId: string,
      workspaceId: string,
      members: ReadonlyArray<CachedMember>,
    ) =>
      transaction(async () => {
        await driver.run("DELETE FROM members WHERE account_id = ? AND workspace_id = ?", [
          accountId,
          workspaceId,
        ]);
        await runBatchedInsert(
          driver,
          "INSERT INTO members (account_id, workspace_id, user_id, position, payload)",
          "(?, ?, ?, ?, ?)",
          5,
          members,
          (member, position) => [accountId, workspaceId, member.userId, position, member.payload],
        );
      }),

    /** Saves messages of one channel; a message seen again replaces its row. */
    saveMessages: (place: ChannelPlace, messages: ReadonlyArray<CachedMessage>) =>
      messages.length === 0
        ? Promise.resolve()
        : transaction(async () => {
            await runBatchedInsert(
              driver,
              `INSERT INTO messages (account_id, workspace_id, channel_id, sequence, message_id,
                 position, parent_message_id, payload, pinned, is_saved)`,
              "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
              10,
              messages,
              (message) => [
                place.accountId,
                place.workspaceId,
                place.channelId,
                message.sequence,
                message.messageId,
                message.position,
                message.parentMessageId,
                message.payload,
                message.pinned ?? null,
                flag(message.isSaved === true && !isDeletedPayload(message.payload)),
              ],
              ` ON CONFLICT (account_id, workspace_id, channel_id, sequence) DO UPDATE SET
                  message_id = excluded.message_id, position = excluded.position,
                  parent_message_id = excluded.parent_message_id, payload = excluded.payload,
                  pinned = excluded.pinned, is_saved = excluded.is_saved`,
            );
          }),

    /**
     * Up to `limit` messages of a channel just before position `before`
     * (or the newest without it), newest first, through
     * `messages_position_idx`.
     */
    listMessages: async (
      place: ChannelPlace,
      page: { readonly limit: number; readonly before?: number },
    ): Promise<ReadonlyArray<CachedMessage>> => {
      const rows = await driver.all(
        `SELECT ${messageColumns} FROM messages
         WHERE account_id = ? AND workspace_id = ? AND channel_id = ? AND position < ?
         ORDER BY position DESC LIMIT ?`,
        [
          place.accountId,
          place.workspaceId,
          place.channelId,
          page.before ?? Number.MAX_SAFE_INTEGER,
          page.limit,
        ],
      );
      return rows.map(readMessage);
    },

    /** The cached replies of one thread, oldest first. */
    listReplies: async (
      place: ChannelPlace,
      parentMessageId: string,
    ): Promise<ReadonlyArray<CachedMessage>> => {
      const rows = await driver.all(
        `SELECT ${messageColumns} FROM messages
         WHERE account_id = ? AND workspace_id = ? AND channel_id = ? AND parent_message_id = ?
         ORDER BY sequence`,
        [place.accountId, place.workspaceId, place.channelId, parentMessageId],
      );
      return rows.map(readMessage);
    },

    /** Forgets messages of the account that are gone (deleted, or dropped from a page). */
    removeMessages: (accountId: string, messageIds: ReadonlyArray<string>) =>
      messageIds.length === 0
        ? Promise.resolve()
        : transaction(async () => {
            const chunkSize = maxParamsPerStatement - 1;
            for (let start = 0; start < messageIds.length; start += chunkSize) {
              const chunk = messageIds.slice(start, start + chunkSize);
              const placeholders = chunk.map(() => "?").join(", ");
              await driver.run(
                `DELETE FROM messages WHERE account_id = ? AND message_id IN (${placeholders})`,
                [accountId, ...chunk],
              );
            }
          }),

    /**
     * Marks the account's cached copy of `messageId` saved for later or not,
     * whether or not its channel is open (an unsave from the Saved list, a save on
     * another screen). A deleted message is never marked saved. Answers
     * whether a row changed.
     */
    setMessageSaved: (accountId: string, messageId: string, saved: boolean): Promise<boolean> =>
      transaction(async () => {
        const [row] = await driver.all(
          "SELECT payload, is_saved FROM messages WHERE account_id = ? AND message_id = ?",
          [accountId, messageId],
        );
        if (row === undefined || (integer(row, "is_saved") === 1) === saved) {
          return false;
        }
        if (saved && isDeletedPayload(text(row, "payload"))) {
          return false;
        }
        const result = await driver.run(
          "UPDATE messages SET is_saved = ? WHERE account_id = ? AND message_id = ?",
          [flag(saved), accountId, messageId],
        );
        return result.changes > 0;
      }),

    /** One cached message of the account, by its id. */
    getMessage: async (
      accountId: string,
      messageId: string,
    ): Promise<CachedMessage | undefined> => {
      const [row] = await driver.all(
        `SELECT ${messageColumns} FROM messages
         WHERE account_id = ? AND message_id = ?`,
        [accountId, messageId],
      );
      return row === undefined ? undefined : readMessage(row);
    },

    /**
     * The workspace's drafts, those over that the server is still to be
     * told of, and the ids that wait with a queued message.
     */
    loadDrafts: (accountId: string, workspaceId: string) =>
      // Behind the writes, and its three reads agree.
      serial(async () => {
        const prefix = draftPrefixOf(accountId, workspaceId);
        const drafts = await driver.all(
          "SELECT * FROM drafts WHERE account_id = ? AND substr(draft_key, 1, length(?)) = ?",
          [accountId, prefix, prefix],
        );
        const ended = await driver.all(
          `SELECT draft_id, channel_id, parent_message_id FROM ended_drafts
           WHERE account_id = ? AND workspace_id = ?`,
          [accountId, workspaceId],
        );
        const sent = await driver.all(
          `SELECT draft_id FROM offline_queue
           WHERE account_id = ? AND workspace_id = ? AND draft_id IS NOT NULL`,
          [accountId, workspaceId],
        );
        return {
          drafts: drafts.map((row) => readDraftRow(row, prefix)),
          ended: ended.map((row): CachedEndedDraft => ({
            id: text(row, "draft_id"),
            channelId: text(row, "channel_id"),
            parentMessageId: textOrNull(row, "parent_message_id"),
          })),
          sent: sent.map((row) => text(row, "draft_id")),
        };
      }),

    /**
     * Makes each of `boxes` hold its `draft`, or nothing, and remembers the
     * `ended` ones the server is to be told of: all of it, or none.
     */
    writeDrafts: (
      accountId: string,
      workspaceId: string,
      changes: {
        readonly boxes: ReadonlyArray<CachedBox & { readonly draft: CachedDraft | null }>;
        readonly ended: ReadonlyArray<CachedEndedDraft>;
      },
    ): Promise<void> =>
      transaction(async () => {
        for (const { channelId, parentMessageId, draft } of changes.boxes) {
          const key = draftKeyOf({ accountId, workspaceId, channelId, parentMessageId });
          if (draft === null) {
            await driver.run("DELETE FROM drafts WHERE account_id = ? AND draft_key = ?", [
              accountId,
              key,
            ]);
            continue;
          }
          await driver.run(
            `INSERT OR REPLACE INTO drafts (account_id, draft_key, body, updated_at, draft_id,
               picked, server_updated_at, is_changed, shared)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              accountId,
              key,
              draft.text,
              draft.updatedAt,
              draft.id,
              draft.picked === null ? null : JSON.stringify(draft.picked),
              draft.serverUpdatedAt,
              flag(draft.isChanged),
              draft.shared,
            ],
          );
        }
        for (const { id, channelId, parentMessageId } of changes.ended) {
          await driver.run(
            `INSERT OR IGNORE INTO ended_drafts (account_id, workspace_id, draft_id, channel_id,
               parent_message_id)
             VALUES (?, ?, ?, ?, ?)`,
            [accountId, workspaceId, id, channelId, parentMessageId],
          );
        }
      }),

    /** The server knows now that the draft is over. */
    forgetEndedDraft: async (
      accountId: string,
      workspaceId: string,
      draftId: string,
    ): Promise<void> => {
      await write(
        "DELETE FROM ended_drafts WHERE account_id = ? AND workspace_id = ? AND draft_id = ?",
        [accountId, workspaceId, draftId],
      );
    },

    /** Drops the drafts, and what is left to say of them, of all the account's workspaces but `workspaceIds`. */
    keepDraftsOf: (accountId: string, workspaceIds: ReadonlyArray<string>) =>
      transaction(async () => {
        await driver.run(
          `DELETE FROM ended_drafts WHERE account_id = ?${workspaceIds
            .map(() => " AND workspace_id <> ?")
            .join("")}`,
          [accountId, ...workspaceIds],
        );
        const kept = workspaceIds.map((id) => draftPrefixOf(accountId, id));
        await driver.run(
          `DELETE FROM drafts WHERE account_id = ?${kept
            .map(() => " AND substr(draft_key, 1, length(?)) <> ?")
            .join("")}`,
          [accountId, ...kept.flatMap((prefix) => [prefix, prefix])],
        );
      }),

    /**
     * Adds a message to send when the server can be reached. The draft it
     * was written as leaves its box in the same transaction: closed at any
     * moment, the app has the words once.
     */
    enqueueMessage: (
      accountId: string,
      message: Pick<
        QueuedMessage,
        | "clientMessageId"
        | "workspaceId"
        | "channelId"
        | "body"
        | "parentMessageId"
        | "broadcastToChannel"
        | "createdAt"
      > & { readonly files?: ReadonlyArray<MessageFile>; readonly draftId?: string | null },
    ): Promise<void> =>
      transaction(async () => {
        await driver.run(
          `INSERT INTO offline_queue (client_message_id, account_id, workspace_id, channel_id, body,
             parent_message_id, broadcast_to_channel, created_at, files, draft_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            message.clientMessageId,
            accountId,
            message.workspaceId,
            message.channelId,
            message.body,
            message.parentMessageId,
            flag(message.broadcastToChannel),
            message.createdAt,
            JSON.stringify(message.files ?? []),
            message.draftId ?? null,
          ],
        );
        if (typeof message.draftId === "string") {
          const prefix = draftPrefixOf(accountId, message.workspaceId);
          await driver.run(
            `DELETE FROM drafts
             WHERE account_id = ? AND substr(draft_key, 1, length(?)) = ? AND draft_id = ?`,
            [accountId, prefix, prefix, message.draftId],
          );
        }
      }),

    /** The account's queued messages, oldest first; only one channel's with `place`. */
    listQueuedMessages: async (
      accountId: string,
      place?: Omit<ChannelPlace, "accountId">,
    ): Promise<ReadonlyArray<QueuedMessage>> => {
      // Behind the writes: a message being put in line now is in it.
      const rows = await serial(() =>
        place === undefined
          ? driver.all(
              "SELECT * FROM offline_queue WHERE account_id = ? ORDER BY created_at, client_message_id",
              [accountId],
            )
          : driver.all(
              `SELECT * FROM offline_queue
               WHERE account_id = ? AND workspace_id = ? AND channel_id = ?
               ORDER BY created_at, client_message_id`,
              [accountId, place.workspaceId, place.channelId],
            ),
      );
      return rows.map(readQueued);
    },

    /** Marks a queued message as being sent, counting the attempt. */
    markQueuedSending: async (accountId: string, clientMessageId: string): Promise<void> => {
      await write(
        `UPDATE offline_queue SET status = 'sending', error = NULL, attempts = attempts + 1
         WHERE account_id = ? AND client_message_id = ?`,
        [accountId, clientMessageId],
      );
    },

    /** Marks a queued message as failed, with what went wrong in plain words. */
    markQueuedFailed: async (
      accountId: string,
      clientMessageId: string,
      error: string,
    ): Promise<void> => {
      await write(
        `UPDATE offline_queue SET status = 'failed', error = ?
         WHERE account_id = ? AND client_message_id = ?`,
        [error, accountId, clientMessageId],
      );
    },

    /** Puts a failed or interrupted message back in line. */
    requeueMessage: async (accountId: string, clientMessageId: string): Promise<void> => {
      await write(
        `UPDATE offline_queue SET status = 'queued', error = NULL
         WHERE account_id = ? AND client_message_id = ?`,
        [accountId, clientMessageId],
      );
    },

    /** Gives up a queued message, and the draft it was written as: the server is to delete it. */
    discardQueuedMessage: (accountId: string, clientMessageId: string) =>
      transaction(async () => {
        await driver.run(
          `INSERT OR IGNORE INTO ended_drafts (account_id, workspace_id, draft_id, channel_id,
             parent_message_id)
           SELECT account_id, workspace_id, draft_id, channel_id, parent_message_id FROM offline_queue
           WHERE account_id = ? AND client_message_id = ? AND draft_id IS NOT NULL`,
          [accountId, clientMessageId],
        );
        await driver.run(
          "DELETE FROM offline_queue WHERE account_id = ? AND client_message_id = ?",
          [accountId, clientMessageId],
        );
      }),

    /** Forgets a queued message once it is sent. */
    removeQueuedMessage: async (accountId: string, clientMessageId: string): Promise<void> => {
      await write("DELETE FROM offline_queue WHERE account_id = ? AND client_message_id = ?", [
        accountId,
        clientMessageId,
      ]);
    },

    getMeta: async (accountId: string, key: string): Promise<string | undefined> => {
      const [row] = await driver.all("SELECT value FROM kv_meta WHERE account_id = ? AND key = ?", [
        accountId,
        key,
      ]);
      return row === undefined ? undefined : text(row, "value");
    },

    setMeta: async (accountId: string, key: string, value: string): Promise<void> => {
      await write(
        `INSERT INTO kv_meta (account_id, key, value) VALUES (?, ?, ?)
         ON CONFLICT (account_id, key) DO UPDATE SET value = excluded.value`,
        [accountId, key, value],
      );
    },

    deleteMeta: async (accountId: string, key: string): Promise<void> => {
      await write("DELETE FROM kv_meta WHERE account_id = ? AND key = ?", [accountId, key]);
    },

    /** One of the phone's own settings (`deviceMetaKeys`), kept whoever is signed in. */
    getDeviceMeta: async (key: string): Promise<string | undefined> => {
      const [row] = await driver.all("SELECT value FROM device_meta WHERE key = ?", [key]);
      return row === undefined ? undefined : text(row, "value");
    },

    setDeviceMeta: async (key: string, value: string): Promise<void> => {
      await write(
        `INSERT INTO device_meta (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        [key, value],
      );
    },

    /** Sets several of the phone's own settings together: all of them, or none. */
    setDeviceMetaEntries: async (entries: Readonly<Record<string, string>>): Promise<void> => {
      const rows = Object.entries(entries);
      if (rows.length === 0) {
        return;
      }
      await write(
        `INSERT INTO device_meta (key, value) VALUES ${rows.map(() => "(?, ?)").join(", ")}
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        rows.flat(),
      );
    },

    /** Drops every row of the account, for signing out: nothing of it stays on the phone. */
    clearAccountData: (accountId: string) =>
      transaction(async () => {
        for (const table of accountTables) {
          await driver.run(`DELETE FROM ${table} WHERE account_id = ?`, [accountId]);
        }
      }),

    /** Clear local cache: drops what the server answers again, for every account (`refetchableTables`). */
    clearRefetchable: () =>
      transaction(async () => {
        for (const table of refetchableTables) {
          await driver.run(`DELETE FROM ${table}`);
        }
        await driver.run(snapshotsWithoutUnsentSql);
      }),

    /**
     * Drops what the account kept of one workspace it left: its channels,
     * people, messages, drafts, docs, the number of saved messages, and the
     * messages and doc edits waiting to be sent there, which could never be sent now.
     */
    clearWorkspaceData: (accountId: string, workspaceId: string) =>
      transaction(async () => {
        for (const table of workspaceTables) {
          await driver.run(`DELETE FROM ${table} WHERE account_id = ? AND workspace_id = ?`, [
            accountId,
            workspaceId,
          ]);
        }
        await driver.run("DELETE FROM kv_meta WHERE account_id = ? AND key IN (?, ?)", [
          accountId,
          metaKeys.savedInProgress(workspaceId),
          metaKeys.closedDocAgentRuns(workspaceId),
        ]);
        const prefix = draftPrefixOf(accountId, workspaceId);
        await driver.run(
          `DELETE FROM drafts
           WHERE account_id = ? AND substr(draft_key, 1, length(?)) = ?`,
          [accountId, prefix, prefix],
        );
      }),

    /** The workspace's docs and folders as last saved, or `undefined` when none was (or it no longer reads). */
    loadDocList: (accountId: string, workspaceId: string): Promise<CachedDocList | undefined> =>
      // Behind the writes, so its three reads never see half of a `saveDocList`.
      serial(async () => {
        const [saved] = await driver.all(
          "SELECT 1 AS found FROM doc_lists WHERE account_id = ? AND workspace_id = ?",
          [accountId, workspaceId],
        );
        if (saved === undefined) {
          return undefined;
        }
        const docs = readPayloads(
          await driver.all(
            `SELECT payload FROM doc_list_docs
           WHERE account_id = ? AND workspace_id = ? ORDER BY position`,
            [accountId, workspaceId],
          ),
          readDoc,
        );
        const folders = readPayloads(
          await driver.all(
            `SELECT payload FROM doc_list_folders
           WHERE account_id = ? AND workspace_id = ? ORDER BY position`,
            [accountId, workspaceId],
          ),
          readDocFolder,
        );
        // A list an older app saved reads as never saved: the server's next answer replaces it.
        return docs === undefined || folders === undefined ? undefined : { docs, folders };
      }),

    /**
     * Makes the workspace's list exactly `list`, in its order, and takes
     * away the snapshots of docs no longer in it (the person lost them, or
     * they were deleted), unless unsent edits still build on them. Answers
     * whether it took any.
     */
    saveDocList: (accountId: string, workspaceId: string, list: CachedDocList, now: number) =>
      transaction(async () => {
        const scope = [accountId, workspaceId];
        await driver.run(
          "DELETE FROM doc_list_docs WHERE account_id = ? AND workspace_id = ?",
          scope,
        );
        await driver.run(
          "DELETE FROM doc_list_folders WHERE account_id = ? AND workspace_id = ?",
          scope,
        );
        await runBatchedInsert(
          driver,
          "INSERT INTO doc_list_docs (account_id, workspace_id, position, doc_id, payload)",
          "(?, ?, ?, ?, ?)",
          5,
          list.docs,
          (doc, position) => [accountId, workspaceId, position, doc.id, JSON.stringify(doc)],
        );
        await runBatchedInsert(
          driver,
          "INSERT INTO doc_list_folders (account_id, workspace_id, position, folder_id, payload)",
          "(?, ?, ?, ?, ?)",
          5,
          list.folders,
          (folder, position) => [
            accountId,
            workspaceId,
            position,
            folder.id,
            JSON.stringify(folder),
          ],
        );
        await driver.run(
          `INSERT INTO doc_lists (account_id, workspace_id, updated_at) VALUES (?, ?, ?)
           ON CONFLICT (account_id, workspace_id) DO UPDATE SET updated_at = excluded.updated_at`,
          [accountId, workspaceId, now],
        );
        const removed = await driver.run(
          `${snapshotsWithoutUnsentSql}
             AND account_id = ? AND workspace_id = ?
             AND doc_id NOT IN (
               SELECT doc_id FROM doc_list_docs WHERE account_id = ? AND workspace_id = ?
             )`,
          [accountId, workspaceId, accountId, workspaceId],
        );
        return removed.changes > 0;
      }),

    /** The workspace's Spaces as last saved, or `undefined` when none was (or it no longer reads). */
    loadSpaceList: (
      accountId: string,
      workspaceId: string,
    ): Promise<ReadonlyArray<SpaceSummary> | undefined> =>
      serial(async () => {
        const [row] = await driver.all(
          "SELECT payload FROM space_lists WHERE account_id = ? AND workspace_id = ?",
          [accountId, workspaceId],
        );
        if (row === undefined) {
          return undefined;
        }
        try {
          return readSpaceList(JSON.parse(text(row, "payload")))?.spaces;
        } catch {
          return undefined;
        }
      }),

    /** Makes the workspace's saved Spaces exactly `spaces`, in their order. */
    saveSpaceList: (
      accountId: string,
      workspaceId: string,
      spaces: ReadonlyArray<SpaceSummary>,
      now: number,
    ) =>
      serial(() =>
        driver.run(
          `INSERT INTO space_lists (account_id, workspace_id, payload, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (account_id, workspace_id)
           DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
          [accountId, workspaceId, JSON.stringify({ _tag: "SpaceList", spaces }), now],
        ),
      ),

    /**
     * One doc as the phone last heard of it (its title, role and format),
     * from a saved list or from opening it; `undefined` when none was kept
     * (or it no longer reads). Read without the list's `doc_lists` mark, so
     * a doc opened here reopens offline before any list was saved.
     */
    loadCachedDocMeta: (place: DocPlace): Promise<Doc | undefined> =>
      // Behind the writes, so a doc saved just before reads back.
      serial(async () => {
        const rows = await driver.all(
          `SELECT payload FROM doc_list_docs
           WHERE account_id = ? AND workspace_id = ? AND doc_id = ?`,
          [place.accountId, place.workspaceId, place.docId],
        );
        return readPayloads(rows, readDoc)?.[0];
      }),

    /**
     * Keeps one doc as the server just answered it, leaving every other
     * listed doc as it was: a listed doc keeps its place, a new one goes
     * last. The next `saveDocList` replaces it with the server's list.
     */
    saveCachedDocMeta: (place: DocPlace, doc: Doc) =>
      write(
        `INSERT INTO doc_list_docs (account_id, workspace_id, position, doc_id, payload)
         VALUES (?, ?, (
           SELECT COALESCE(MAX(position) + 1, 0) FROM doc_list_docs
           WHERE account_id = ? AND workspace_id = ?
         ), ?, ?)
         ON CONFLICT (account_id, workspace_id, doc_id) DO UPDATE SET payload = excluded.payload`,
        [
          place.accountId,
          place.workspaceId,
          place.accountId,
          place.workspaceId,
          place.docId,
          JSON.stringify(doc),
        ],
      ),

    /** The doc's snapshot and its unsent edits, oldest first; the bytes are copies. */
    loadCachedDoc: (place: DocPlace): Promise<CachedDoc> =>
      // Behind the writes, so the snapshot and the edits read as one moment's.
      serial(async () => {
        const scope = [place.accountId, place.workspaceId, place.docId];
        const [row] = await driver.all(
          `SELECT snapshot FROM doc_snapshots
         WHERE account_id = ? AND workspace_id = ? AND doc_id = ?`,
          scope,
        );
        const rows = await driver.all(
          `SELECT seq, update_bytes FROM unsent_doc_updates
         WHERE account_id = ? AND workspace_id = ? AND doc_id = ? ORDER BY seq`,
          scope,
        );
        return {
          snapshot: row === undefined ? undefined : bytesOf(row["snapshot"]),
          // A row not as this app writes it is left out; the room corrects the copy.
          unsent: rows.flatMap((each) => {
            const update = bytesOf(each["update_bytes"]);
            return update === undefined ? [] : [{ seq: integer(each, "seq"), update }];
          }),
        };
      }),

    /** Replaces the doc's snapshot. */
    saveDocSnapshot: (place: DocPlace, snapshot: Uint8Array, now: number) =>
      write(
        `INSERT INTO doc_snapshots (account_id, workspace_id, doc_id, snapshot, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (account_id, workspace_id, doc_id)
         DO UPDATE SET snapshot = excluded.snapshot, updated_at = excluded.updated_at`,
        [place.accountId, place.workspaceId, place.docId, snapshot, now],
      ),

    /** Adds an unsent edit at the end; answers its `seq`, the frame's `clientSeq`. */
    appendUnsentDocUpdate: async (
      place: DocPlace,
      update: Uint8Array,
      now: number,
    ): Promise<number> => {
      const result = await runAlone(
        `INSERT INTO unsent_doc_updates (account_id, workspace_id, doc_id, update_bytes, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [place.accountId, place.workspaceId, place.docId, update, now],
      );
      return result.lastInsertRowId;
    },

    /**
     * Takes out the doc's unsent edits `seqs` (the room stored them, or
     * refused them as unreadable), in one transaction. Answers whether it
     * took any.
     */
    deleteUnsentDocUpdates: async (place: DocPlace, seqs: ReadonlyArray<number>) => {
      if (seqs.length === 0) {
        return false;
      }
      return transaction(async () => {
        let removed = false;
        for (const seq of seqs) {
          const result = await driver.run(
            `DELETE FROM unsent_doc_updates
             WHERE seq = ? AND account_id = ? AND workspace_id = ? AND doc_id = ?`,
            [seq, place.accountId, place.workspaceId, place.docId],
          );
          removed = removed || result.changes > 0;
        }
        return removed;
      });
    },

    /** Takes away the doc's snapshot and unsent edits. Answers whether there were any. */
    forgetDoc: (place: DocPlace) =>
      transaction(async () => {
        const scope = [place.accountId, place.workspaceId, place.docId];
        const snapshots = await driver.run(
          "DELETE FROM doc_snapshots WHERE account_id = ? AND workspace_id = ? AND doc_id = ?",
          scope,
        );
        const unsent = await driver.run(
          "DELETE FROM unsent_doc_updates WHERE account_id = ? AND workspace_id = ? AND doc_id = ?",
          scope,
        );
        return snapshots.changes + unsent.changes > 0;
      }),

    /** The docs of the workspace with unsent edits. */
    docIdsWithUnsentUpdates: async (
      accountId: string,
      workspaceId: string,
    ): Promise<ReadonlyArray<string>> => {
      const rows = await driver.all(
        `SELECT DISTINCT doc_id FROM unsent_doc_updates
         WHERE account_id = ? AND workspace_id = ? ORDER BY doc_id`,
        [accountId, workspaceId],
      );
      return rows.map((row) => text(row, "doc_id"));
    },

    close: () => queue.then(() => driver.close()),
  };
};

export type CacheDb = Awaited<ReturnType<typeof openCacheDb>>;

/**
 * `device_meta` keys: the phone's settings. Only `telemetryAccounts` and
 * `sessionReplayAccountId` are about accounts, by opaque id.
 */
export const deviceMetaKeys = {
  /** The appearance chosen in Account & Workspace: `system`, `light` or `dark`. */
  appearance: "appearance",
  /**
   * `0` once the person turned off "Send usage and crash diagnostics"
   * (`1` when they turned it back on). A privacy choice of the phone: Clear
   * local cache and signing out keep it.
   */
  telemetryEnabled: "telemetry_enabled",
  /**
   * What the phone knows of each account's own choice on the server, as
   * JSON (`readAccountConsents` in `@zeke/shared/analyticsConsent`). Signing
   * out forgets an account's, unless the server still has to hear it.
   */
  telemetryAccounts: "telemetry_accounts",
  /** `1` while the person asks for masked session replay; off when missing. */
  sessionReplayEnabled: "session_replay_enabled",
  /** The account that asked for it, or `""` for nobody signed in: it holds for no other. */
  sessionReplayAccountId: "session_replay_account_id",
  /** `1` once the person chose "Not now" on the Inbox's push prompt. */
  pushPromptDismissed: "push_prompt_dismissed",
  /**
   * This installation's id (`InstallationId` in `MessageFiles.ts`): a random
   * UUID made once, never derived from the phone, that scopes the removal
   * of unsent uploads to the ones this installation started.
   */
  installationId: "installation_id",
} as const;

/** `kv_meta` keys. */
export const metaKeys = {
  /** The workspace the account last entered, to open it again next time. */
  lastWorkspaceId: "last_workspace_id",
  /** How many saved messages of the workspace were in progress when the server last said. */
  savedInProgress: (workspaceId: string) => `saved_in_progress:${workspaceId}`,
  /** The lines about agents' changes the account closed in each doc of the workspace (`closedDocAgentRuns.ts`). */
  closedDocAgentRuns: (workspaceId: string) => `closed_doc_agent_runs:${workspaceId}`,
} as const;
