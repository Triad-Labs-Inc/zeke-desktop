import { draftKeyOf, type DraftPlaceFields } from "@zeke/shared/draftKeys";
import { type MessageFile, readMessageFiles } from "./wire.ts";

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

export type SqlValue = string | number | null;

export type SqlRow = Readonly<Record<string, unknown>>;

/** The few calls the cache needs from a SQLite connection. */
export interface SqliteDriver {
  /** Runs one or more statements without parameters. */
  readonly exec: (sql: string) => Promise<void>;
  readonly run: (
    sql: string,
    params?: ReadonlyArray<SqlValue>,
  ) => Promise<{ readonly changes: number }>;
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
}

export type QueueStatus = "queued" | "sending" | "failed";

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
});

const readMessage = (row: SqlRow): CachedMessage => ({
  messageId: text(row, "message_id"),
  sequence: integer(row, "sequence"),
  position: integer(row, "position"),
  parentMessageId: textOrNull(row, "parent_message_id"),
  payload: text(row, "payload"),
});

/** The tables `clearAccountData` empties of an account's rows. */
const accountTables = [
  "workspaces",
  "channels",
  "members",
  "messages",
  "drafts",
  "offline_queue",
  "kv_meta",
];

/**
 * The tables Clear local cache empties: what the server answers again on
 * the next load (channels with their read state, people, messages). The
 * workspaces list stays so the app opens offline; drafts, the queue of
 * unsent messages, `kv_meta` and the phone's own `device_meta` (its
 * installation id) are the phone's alone and stay.
 */
const refetchableTables = ["channels", "members", "messages"];

/**
 * Opens the cache on `driver`: brings the schema up to date, then answers
 * the cache's operations. Writes run one at a time, each in a transaction.
 */
export const openCacheDb = async (driver: SqliteDriver) => {
  /**
   * Runs writes one at a time. The connection is shared, so a write made
   * while another write's transaction is open would join it, and roll back
   * with it.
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
                last_read_sequence, is_hidden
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
        for (const [position, channel] of channels.entries()) {
          await driver.run(
            `INSERT INTO channels (account_id, workspace_id, channel_id, position, kind, name,
               topic, unread_count, mention_count, is_favorite, is_slack_linked, is_external, notify,
               payload, latest_sequence, last_read_sequence, is_hidden)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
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
        for (const [position, member] of members.entries()) {
          await driver.run(
            `INSERT INTO members (account_id, workspace_id, user_id, position, payload)
             VALUES (?, ?, ?, ?, ?)`,
            [accountId, workspaceId, member.userId, position, member.payload],
          );
        }
      }),

    /** Saves messages of one channel; a message seen again replaces its row. */
    saveMessages: (place: ChannelPlace, messages: ReadonlyArray<CachedMessage>) =>
      transaction(async () => {
        for (const message of messages) {
          await driver.run(
            `INSERT INTO messages (account_id, workspace_id, channel_id, sequence, message_id,
               position, parent_message_id, payload)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (account_id, workspace_id, channel_id, sequence) DO UPDATE SET
               message_id = excluded.message_id, position = excluded.position,
               parent_message_id = excluded.parent_message_id, payload = excluded.payload`,
            [
              place.accountId,
              place.workspaceId,
              place.channelId,
              message.sequence,
              message.messageId,
              message.position,
              message.parentMessageId,
              message.payload,
            ],
          );
        }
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
        `SELECT message_id, sequence, position, parent_message_id, payload FROM messages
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
        `SELECT message_id, sequence, position, parent_message_id, payload FROM messages
         WHERE account_id = ? AND workspace_id = ? AND channel_id = ? AND parent_message_id = ?
         ORDER BY sequence`,
        [place.accountId, place.workspaceId, place.channelId, parentMessageId],
      );
      return rows.map(readMessage);
    },

    /** Forgets messages of the account that are gone (deleted, or dropped from a page). */
    removeMessages: (accountId: string, messageIds: ReadonlyArray<string>) =>
      transaction(async () => {
        for (const messageId of messageIds) {
          await driver.run("DELETE FROM messages WHERE account_id = ? AND message_id = ?", [
            accountId,
            messageId,
          ]);
        }
      }),

    /** One cached message of the account, by its id. */
    getMessage: async (
      accountId: string,
      messageId: string,
    ): Promise<CachedMessage | undefined> => {
      const [row] = await driver.all(
        `SELECT message_id, sequence, position, parent_message_id, payload FROM messages
         WHERE account_id = ? AND message_id = ?`,
        [accountId, messageId],
      );
      return row === undefined ? undefined : readMessage(row);
    },

    /** The draft of one message box, keyed as on desktop (`draftKeyOf`). */
    getDraft: async (place: DraftPlaceFields): Promise<string | undefined> => {
      const [row] = await driver.all(
        "SELECT body FROM drafts WHERE account_id = ? AND draft_key = ?",
        [place.accountId, draftKeyOf(place)],
      );
      return row === undefined ? undefined : text(row, "body");
    },

    /** Keeps a box's draft; an empty or blank one is forgotten instead. */
    saveDraft: async (place: DraftPlaceFields, body: string, updatedAt: number): Promise<void> => {
      if (body.trim() === "") {
        await write("DELETE FROM drafts WHERE account_id = ? AND draft_key = ?", [
          place.accountId,
          draftKeyOf(place),
        ]);
        return;
      }
      await write(
        `INSERT INTO drafts (account_id, draft_key, body, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (account_id, draft_key) DO UPDATE SET
           body = excluded.body, updated_at = excluded.updated_at`,
        [place.accountId, draftKeyOf(place), body, updatedAt],
      );
    },

    /** Adds a message to send when the server can be reached. */
    enqueueMessage: async (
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
      > & { readonly files?: ReadonlyArray<MessageFile> },
    ): Promise<void> => {
      await write(
        `INSERT INTO offline_queue (client_message_id, account_id, workspace_id, channel_id, body,
           parent_message_id, broadcast_to_channel, created_at, files)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        ],
      );
    },

    /** The account's queued messages, oldest first; only one channel's with `place`. */
    listQueuedMessages: async (
      accountId: string,
      place?: Omit<ChannelPlace, "accountId">,
    ): Promise<ReadonlyArray<QueuedMessage>> => {
      const rows =
        place === undefined
          ? await driver.all(
              "SELECT * FROM offline_queue WHERE account_id = ? ORDER BY created_at, client_message_id",
              [accountId],
            )
          : await driver.all(
              `SELECT * FROM offline_queue
               WHERE account_id = ? AND workspace_id = ? AND channel_id = ?
               ORDER BY created_at, client_message_id`,
              [accountId, place.workspaceId, place.channelId],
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

    /** Forgets a queued message once it is sent, or given up. */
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
      }),

    /**
     * Drops what the account kept of one workspace it left: its channels,
     * people, messages, drafts and the messages waiting to be sent there,
     * which could never be sent now.
     */
    clearWorkspaceData: (accountId: string, workspaceId: string) =>
      transaction(async () => {
        for (const table of [...refetchableTables, "offline_queue"]) {
          await driver.run(`DELETE FROM ${table} WHERE account_id = ? AND workspace_id = ?`, [
            accountId,
            workspaceId,
          ]);
        }
        // Drafts are keyed by `draftKeyOf`, which starts with the account and
        // workspace and a space; compared as text, never with LIKE, whose
        // `_` and `%` an id could hold.
        const prefix = draftKeyOf({ accountId, workspaceId, channelId: "", parentMessageId: null });
        await driver.run(
          `DELETE FROM drafts
           WHERE account_id = ? AND substr(draft_key, 1, length(?)) = ?`,
          [accountId, prefix, prefix],
        );
      }),

    close: () => queue.then(() => driver.close()),
  };
};

export type CacheDb = Awaited<ReturnType<typeof openCacheDb>>;

/** `device_meta` keys: the phone's settings, never anything about an account. */
export const deviceMetaKeys = {
  /** The appearance chosen in the You tab: `system`, `light` or `dark`. */
  appearance: "appearance",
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
} as const;
