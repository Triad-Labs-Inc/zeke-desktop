import type { Message } from "@zeke/shared";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cacheFileName, keptFileName } from "../src/main/cache/cacheFiles.ts";
import { cacheLayoutVersion, migrations } from "../src/main/cache/cacheMigrations.ts";
import {
  asPosition,
  isPlaced,
  type MessageStretch,
  type PlacedMessage,
} from "../src/main/cache/messageRuns.ts";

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
 * `message` with its position: its own, or its sequence when it has none,
 * as a channel's own messages take positions in the order of their
 * sequences (tests that need copied history among them name positions).
 */
export const placed = (message: Message): PlacedMessage =>
  isPlaced(message) ? message : { ...message, position: message.sequence };

/**
 * `messages` as a stretch that holds every message from the first to the
 * last by position, replies included, as a feed page holds them (each
 * placed by {@link placed}): what a list of messages with no gap was
 * before runs had spans.
 */
export const stretchOf = (messages: ReadonlyArray<Message>): MessageStretch => {
  const all = messages.map(placed);
  const positions = all.map((entry) => entry.position);
  return {
    span:
      positions.length === 0
        ? { first: asPosition(1), last: asPosition(0) }
        : {
            first: asPosition(Math.min(...positions)),
            last: asPosition(Math.max(...positions)),
          },
    kind: "feed",
    messages: all,
  };
};

/** The span of positions from `first` to `last`. */
export const spanOf = (first: number, last: number) => ({
  first: asPosition(first),
  last: asPosition(last),
});

/** The messages of a page the cache read, none for no page. */
export const cachedMessages = (stretch: MessageStretch | undefined) => stretch?.messages ?? [];

/**
 * Brings the cache file at `filePath` up to date as opening it does, but
 * keeping its runs through layout 18's step, which drops every run
 * (positions cannot be read off a row of layout 17): each row takes its
 * sequence as its position, which the tests' messages have anyway
 * (`placed`). So a test of an earlier step sees what that step kept.
 */
export const migrateKeepingRuns = (filePath: string) => {
  const database = new DatabaseSync(filePath);
  try {
    const from = Number(database.prepare("PRAGMA user_version").get()?.["user_version"]);
    for (let step = from; step < cacheLayoutVersion; step += 1) {
      const runs = database
        .prepare("SELECT channel_id, run_id, run_first, run_last, changes_known FROM channels")
        .all();
      migrations[step]?.(database);
      if (step === 17) {
        for (const run of runs) {
          database.prepare("DELETE FROM dropped_runs WHERE run_id = ?").run(run["run_id"] ?? null);
          database
            .prepare(
              "UPDATE channels SET run_id = ?, run_first = ?, run_last = ?, changes_known = ? WHERE channel_id = ?",
            )
            .run(
              run["run_id"] ?? null,
              run["run_first"] ?? null,
              run["run_last"] ?? null,
              run["changes_known"] ?? 0,
              run["channel_id"] ?? null,
            );
        }
        database.exec("UPDATE messages SET position = sequence");
      }
      database.exec(`PRAGMA user_version = ${step + 1}`);
    }
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 31, as an app before
 * messages named the agent that sent them (`sent_by_agent`) left it.
 */
export const toLayout31 = (filePath: string) => {
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      ALTER TABLE messages DROP COLUMN sent_by_agent;
      PRAGMA user_version = 31;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 30, as an app before
 * drafts were kept (`draft_id` on queued messages) left it.
 */
export const toLayout30 = (filePath: string) => {
  toLayout31(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      ALTER TABLE unsent_messages DROP COLUMN draft_id;
      PRAGMA user_version = 30;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 29, as an app before
 * pins and saved messages (`pinned`, `is_saved` on messages) left it.
 */
export const toLayout29 = (filePath: string) => {
  toLayout30(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      ALTER TABLE messages DROP COLUMN pinned;
      ALTER TABLE messages DROP COLUMN is_saved;
      PRAGMA user_version = 29;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 27, as an app before
 * Spaces (`space_lists`, `space_homes`) left it.
 */
export const toLayout27 = (filePath: string) => {
  toLayout29(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      DROP TABLE space_lists;
      DROP TABLE space_homes;
      PRAGMA user_version = 27;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 26, as an app before
 * docs (`doc_lists`, `doc_list_docs`, `doc_list_folders`, `doc_snapshots`,
 * `unsent_doc_updates`) left it.
 */
export const toLayout26 = (filePath: string) => {
  toLayout27(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      DROP TABLE doc_lists;
      DROP TABLE doc_list_docs;
      DROP TABLE doc_list_folders;
      DROP TABLE doc_snapshots;
      DROP TABLE unsent_doc_updates;
      PRAGMA user_version = 26;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 25, as an app before
 * channel details (`channels.details`) left it.
 */
export const toLayout25 = (filePath: string) => {
  toLayout26(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      ALTER TABLE channels DROP COLUMN details;
      PRAGMA user_version = 25;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 24, as an app before
 * the DMs list's hidden conversations (`hidden_conversations`) left it.
 */
export const toLayout24 = (filePath: string) => {
  toLayout25(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      DROP TABLE hidden_conversations;
      PRAGMA user_version = 24;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 23, as an app before
 * favorites (`channels.is_favorite`) left it.
 */
export const toLayout23 = (filePath: string) => {
  toLayout24(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      ALTER TABLE channels DROP COLUMN is_favorite;
      PRAGMA user_version = 23;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 22, as an app before
 * workspace pictures (`workspaces.icon_version`) left it.
 */
export const toLayout22 = (filePath: string) => {
  toLayout23(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      ALTER TABLE workspaces DROP COLUMN icon_version;
      PRAGMA user_version = 22;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 21, as an app before
 * caching linked Slack channel metadata (`channels.slack`) left it.
 */
export const toLayout21 = (filePath: string) => {
  toLayout22(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      ALTER TABLE channels DROP COLUMN slack;
      PRAGMA user_version = 21;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 20, as an app before
 * Slack DM sync ("Only in Zeke") left it: no `only_in_zeke` on messages.
 */
export const toLayout20 = (filePath: string) => {
  toLayout21(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      ALTER TABLE messages DROP COLUMN only_in_zeke;
      PRAGMA user_version = 20;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 19, as an app before
 * "Keep messages" left it: no `message_retention` on workspaces and
 * channels.
 */
export const toLayout19 = (filePath: string) => {
  toLayout20(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      ALTER TABLE workspaces DROP COLUMN message_retention;
      ALTER TABLE channels DROP COLUMN message_retention;
      PRAGMA user_version = 19;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 18, as an app before
 * link previews left it: no `link_previews` on messages or workspaces.
 */
export const toLayout18 = (filePath: string) => {
  toLayout19(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      ALTER TABLE messages DROP COLUMN link_previews;
      ALTER TABLE workspaces DROP COLUMN link_previews;
      PRAGMA user_version = 18;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 17, as an app before
 * messages by time left it: no `position` and its indexes, and the main
 * list's index by sequence.
 */
export const toLayout17 = (filePath: string) => {
  toLayout18(filePath);
  const database = new DatabaseSync(filePath);
  try {
    database.exec(`
      DROP INDEX messages_main_list_position_idx;
      DROP INDEX messages_position_key;
      ALTER TABLE messages DROP COLUMN position;
      ALTER TABLE channels DROP COLUMN run_last_sequence;
      CREATE INDEX messages_main_list_idx ON messages (run_id, sequence)
        WHERE parent_message_id IS NULL OR also_in_channel = 1;
      PRAGMA user_version = 17;
    `);
  } finally {
    database.close();
  }
};

/**
 * Takes the cache file at `filePath` back to layout 16, as an app before
 * files from and to Slack left it: no `slack_files`.
 */
export const toLayout16 = (filePath: string) => {
  toLayout17(filePath);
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
