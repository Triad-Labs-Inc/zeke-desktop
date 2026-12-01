import type { Message } from "@zeke/shared";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cacheFileName, keptFileName } from "../src/main/cache/cacheFiles.ts";
import type { MessageStretch } from "../src/main/cache/messageRuns.ts";

/**
 * Temporary folders for tests that run the real local cache (`Cache.ts`)
 * on real SQLite files. Call {@link removeCacheFolders} after each test.
 */

const folders: Array<string> = [];

/** A new empty storage folder; the cache lives in `cache` inside it, as in the app. */
export const makeCacheFolder = () => {
  const storage = mkdtempSync(path.join(tmpdir(), "zeke-cache-test-"));
  folders.push(storage);
  return path.join(storage, "cache");
};

/** Deletes every folder {@link makeCacheFolder} made. */
export const removeCacheFolders = () => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
};

/** How many rows `table` holds in the account's cache file, read straight from the disk. */
export const countCachedRows = (folder: string, accountId: string, table: string) => {
  const database = new DatabaseSync(path.join(folder, cacheFileName(accountId)));
  try {
    return Number(database.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.["count"]);
  } finally {
    database.close();
  }
};

/**
 * The name of the account's kept file number `n` of the time `time` (the
 * test clock's milliseconds; it starts at 0), as the cache names it.
 */
export const keptFileOf = (accountId: string, time = 0, n = 0) =>
  keptFileName(cacheFileName(accountId), time, n);

/**
 * `messages` as a stretch that holds every message from the first to the
 * last, replies included, as a feed page holds them: what a list of
 * messages with no gap was before runs had spans.
 */
export const stretchOf = (messages: ReadonlyArray<Message>): MessageStretch => {
  const sequences = messages.map((entry) => entry.sequence);
  return {
    span:
      sequences.length === 0
        ? { first: 1, last: 0 }
        : { first: Math.min(...sequences), last: Math.max(...sequences) },
    kind: "feed",
    messages,
  };
};

/** The messages of a page the cache read, none for no page. */
export const cachedMessages = (stretch: MessageStretch | undefined) => stretch?.messages ?? [];

/**
 * Takes the cache file at `filePath` back to layout 16, as an app before
 * files from and to Slack left it: no `slack_files`.
 */
export const toLayout16 = (filePath: string) => {
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      ALTER TABLE messages DROP COLUMN slack_files;
      PRAGMA user_version = 16;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 15, as an app before
 * Zeke posted to Slack left it: no `slack_not_sent`.
 */
export const toLayout15 = (filePath: string) => {
  toLayout16(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      DROP INDEX messages_slack_not_sent_idx;
      ALTER TABLE messages DROP COLUMN slack_not_sent;
      PRAGMA user_version = 15;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 14, as an app before
 * the Slack history copy left it: no `slack_history` nor `copied_from_slack`.
 */
export const toLayout14 = (filePath: string) => {
  toLayout15(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      ALTER TABLE messages DROP COLUMN slack_history;
      ALTER TABLE messages DROP COLUMN copied_from_slack;
      PRAGMA user_version = 14;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 13, as an app before
 * messages from Slack left it: no `slack_author`, `open_in_slack` or `from_slack`.
 */
export const toLayout13 = (filePath: string) => {
  toLayout14(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      ALTER TABLE messages DROP COLUMN slack_author;
      ALTER TABLE messages DROP COLUMN open_in_slack;
      ALTER TABLE messages DROP COLUMN from_slack;
      PRAGMA user_version = 13;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 12, as an app before
 * the record of open uploads left it: no `open_uploads`.
 */
export const toLayout12 = (filePath: string) => {
  toLayout13(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      DROP TABLE open_uploads;
      PRAGMA user_version = 12;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 11, as an app before
 * files left it: no `files` on the messages or the queue.
 */
export const toLayout11 = (filePath: string) => {
  toLayout12(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      ALTER TABLE messages DROP COLUMN files;
      ALTER TABLE messages DROP COLUMN files_not_copied;
      ALTER TABLE unsent_messages DROP COLUMN files;
      PRAGMA user_version = 11;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 10, as an app before
 * reactions left it: no `reactions` on the messages.
 */
export const toLayout10 = (filePath: string) => {
  toLayout11(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      ALTER TABLE messages DROP COLUMN reactions;
      PRAGMA user_version = 10;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 9, as an app before
 * deletes left it: no `deleted_at` on the messages.
 */
export const toLayout9 = (filePath: string) => {
  toLayout10(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      ALTER TABLE messages DROP COLUMN deleted_at;
      PRAGMA user_version = 9;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 7, as an app before
 * edits left it: no edit columns on the messages, no known change on the
 * channels.
 */
export const toLayout7 = (filePath: string) => {
  toLayout9(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      DROP INDEX messages_also_sent_idx;
      ALTER TABLE messages DROP COLUMN edited_at;
      ALTER TABLE messages DROP COLUMN change;
      ALTER TABLE channels DROP COLUMN changes_known;
      PRAGMA user_version = 7;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 6, as an app before
 * threads' repliers and seen positions left it.
 */
export const toLayout6 = (filePath: string) => {
  toLayout7(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      DROP INDEX messages_thread_parent_idx;
      ALTER TABLE messages DROP COLUMN recent_repliers;
      ALTER TABLE messages DROP COLUMN thread_following;
      ALTER TABLE messages DROP COLUMN thread_seen;
      PRAGMA user_version = 6;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 5, as an app before
 * mentions left it: no mention columns on the messages.
 */
export const toLayout5 = (filePath: string) => {
  toLayout6(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      ALTER TABLE messages DROP COLUMN mentions;
      ALTER TABLE messages DROP COLUMN mentions_reader;
      PRAGMA user_version = 5;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 4, as an app before
 * threads left it: no run spans, no thread columns, no queued replies.
 */
export const toLayout4 = (filePath: string) => {
  toLayout5(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      DROP INDEX messages_main_list_idx;
      DROP INDEX messages_thread_idx;
      ALTER TABLE channels DROP COLUMN run_first;
      ALTER TABLE channels DROP COLUMN run_last;
      ALTER TABLE messages DROP COLUMN parent_message_id;
      ALTER TABLE messages DROP COLUMN parent_sequence;
      ALTER TABLE messages DROP COLUMN parent_excerpt;
      ALTER TABLE messages DROP COLUMN parent_excerpt_cut;
      ALTER TABLE messages DROP COLUMN also_in_channel;
      ALTER TABLE messages DROP COLUMN reply_count;
      ALTER TABLE messages DROP COLUMN last_reply_at;
      ALTER TABLE messages DROP COLUMN last_reply_sequence;
      ALTER TABLE messages DROP COLUMN thread_known_from;
      ALTER TABLE unsent_messages DROP COLUMN parent_message_id;
      ALTER TABLE unsent_messages DROP COLUMN parent_excerpt;
      ALTER TABLE unsent_messages DROP COLUMN parent_excerpt_cut;
      ALTER TABLE unsent_messages DROP COLUMN also_in_channel;
      PRAGMA user_version = 4;
    `);
  } finally {
    database.close();
  }
};
