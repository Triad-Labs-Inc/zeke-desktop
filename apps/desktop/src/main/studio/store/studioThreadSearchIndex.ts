import { DatabaseSync, type StatementSync } from "node:sqlite";
import { inStudioTransaction } from "./studioRows.ts";
import { deleteStudioSearchFile, prepareStudioSearchFile } from "./studioStoreFiles.ts";
import { isDamagedSqliteError } from "./studioThreadSearchCheck.ts";

/**
 * The full-text index over one Studio database's threads, in a file of its own
 * beside it. Everything in it can be made again from the database, so a file
 * that is damaged, from another version, or out of step is deleted and started
 * over. The person's messages never depend on it: opening, reading and writing
 * the database goes on whatever state this file is in.
 *
 * The text itself is not kept here (`content = ''`), only which words are
 * where, so a snippet is cut from the message in the database. Words of what
 * was deleted go from the file itself too, see `cleanUp`.
 */

const layoutVersion = 3;

/** How far the index got, saved in the same transaction as what it took in. */
export interface ThreadSearchProgress {
  /** The last of `thread_search_changes` it took in. */
  readonly appliedChange: number;
  /** Whether messages from before the index are still to be taken in. */
  readonly isBackfilling: boolean;
}

/** A thread from before the index, and how far back its messages are in. */
export interface ThreadToBackfill {
  readonly chatId: string;
  /** The oldest position taken in so far; `null` when none is. */
  readonly beforeSeq: number | null;
}

export interface ThreadSearchText {
  readonly chatId: string;
  /** `null` for the thread's title. */
  readonly messageId: string | null;
  /** `null` when there is nothing to find any more. */
  readonly text: string | null;
  /** Whether `text` is only the beginning of what was written. */
  readonly isCut: boolean;
}

export interface ThreadSearchMatch {
  readonly chatId: string;
  readonly messageId: string | null;
}

/**
 * How many matches are ranked: the newest, whether they were said since the
 * index was made or came from before it. A word in nearly every message would
 * otherwise hold up the main process while all of them are scored.
 */
export const maxRankedMatches = 5_000;

const createSql = `
  CREATE TABLE entries (
    entry_id INTEGER PRIMARY KEY,
    chat_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    is_cut INTEGER NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX entries_source_idx ON entries (chat_id, message_id);
  CREATE INDEX entries_cut_idx ON entries (chat_id) WHERE is_cut = 1;
  CREATE VIRTUAL TABLE words USING fts5(
    title,
    body,
    tokenize = 'unicode61',
    content = '',
    contentless_delete = 1
  );
  CREATE TABLE progress (
    only_row INTEGER PRIMARY KEY CHECK (only_row = 1),
    applied_change INTEGER NOT NULL,
    removals INTEGER NOT NULL DEFAULT 0,
    cleaned_removals INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE to_backfill (
    place INTEGER PRIMARY KEY,
    chat_id TEXT NOT NULL UNIQUE,
    before_seq INTEGER
  ) STRICT;
`;

const rankSql = (inChats: boolean): string =>
  `WITH matches AS MATERIALIZED (
     SELECT rowid AS entry_id, bm25(words, 8.0, 1.0) AS score
       FROM words
      WHERE words MATCH ?1
        ${
          inChats
            ? `AND +rowid IN (
                 SELECT entry_id FROM entries WHERE chat_id IN (SELECT value FROM json_each(?4))
               )`
            : ""
        }
      ORDER BY rowid DESC
      LIMIT ${maxRankedMatches + 1}
   )
   SELECT e.chat_id, e.message_id, min(m.score) AS best, (SELECT count(*) FROM matches) AS ranked
     FROM matches m CROSS JOIN entries e ON e.entry_id = m.entry_id
    GROUP BY e.chat_id
    ORDER BY best ASC, e.chat_id ASC
    LIMIT ?2 OFFSET ?3`;

interface OpenIndex {
  readonly db: DatabaseSync;
  readonly rank: StatementSync;
  readonly rankInChats: StatementSync;
  readonly findCut: StatementSync;
  readonly readProgress: StatementSync;
  readonly saveProgress: StatementSync;
  readonly findEntry: StatementSync;
  readonly addEntry: StatementSync;
  readonly addOlderEntry: StatementSync;
  readonly listToBackfill: StatementSync;
  readonly addToBackfill: StatementSync;
  readonly moveBackfill: StatementSync;
  readonly endBackfill: StatementSync;
  readonly countRemovals: StatementSync;
  readonly saveCleaned: StatementSync;
  readonly removeEntries: StatementSync;
  readonly removeWords: StatementSync;
  readonly addWords: StatementSync;
}

const prepareStatements = (db: DatabaseSync): OpenIndex => ({
  db,
  rank: db.prepare(rankSql(false)),
  rankInChats: db.prepare(rankSql(true)),
  findCut: db.prepare(
    `SELECT 1 FROM entries
      WHERE is_cut = 1 AND (?1 IS NULL OR chat_id IN (SELECT value FROM json_each(?1)))
      LIMIT 1`,
  ),
  readProgress: db.prepare(
    "SELECT *, EXISTS (SELECT 1 FROM to_backfill) AS is_backfilling FROM progress",
  ),
  saveProgress: db.prepare("UPDATE progress SET applied_change = ?"),
  listToBackfill: db.prepare(
    "SELECT chat_id, before_seq FROM to_backfill ORDER BY place ASC LIMIT ?",
  ),
  addToBackfill: db.prepare("INSERT INTO to_backfill (chat_id) VALUES (?)"),
  moveBackfill: db.prepare("UPDATE to_backfill SET before_seq = ? WHERE chat_id = ?"),
  endBackfill: db.prepare("DELETE FROM to_backfill WHERE chat_id = ?"),
  countRemovals: db.prepare("UPDATE progress SET removals = removals + ?"),
  saveCleaned: db.prepare("UPDATE progress SET cleaned_removals = ?"),
  findEntry: db.prepare("SELECT entry_id FROM entries WHERE chat_id = ? AND message_id = ?"),
  addEntry: db.prepare(
    "INSERT INTO entries (chat_id, message_id, is_cut) VALUES (?, ?, ?) RETURNING entry_id",
  ),
  // Counting down, as these are given newest first and the highest IDs are ranked first.
  addOlderEntry: db.prepare(
    `INSERT INTO entries (entry_id, chat_id, message_id, is_cut)
     SELECT COALESCE(min(entry_id), 0) - 1, ?, ?, ? FROM entries RETURNING entry_id`,
  ),
  removeEntries: db.prepare(
    "DELETE FROM entries WHERE chat_id = ?1 AND (?2 IS NULL OR message_id = ?2) RETURNING entry_id",
  ),
  removeWords: db.prepare("DELETE FROM words WHERE rowid = ?"),
  addWords: db.prepare("INSERT INTO words (rowid, title, body) VALUES (?, ?, ?)"),
});

/** A title is saved under no message ID, which no message has. */
const titleKey = "";

/**
 * Letters of scripts written without spaces between words, or, in Korean, with
 * endings joined to them. FTS5 takes a whole phrase of these for one word.
 */
const unspacedLetter =
  "(?=[\\p{L}\\p{M}\\p{N}])[\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}\\p{scx=Hangul}\\p{scx=Thai}\\p{scx=Lao}\\p{scx=Khmer}\\p{scx=Myanmar}]";
const spacedLetter = `(?!${unspacedLetter})[\\p{L}\\p{M}\\p{N}]`;
const scriptBorder = new RegExp(
  `(?<=${unspacedLetter})(?=${spacedLetter})|(?<=${spacedLetter})(?=${unspacedLetter})`,
  "gu",
);
const hasUnspacedLetter = new RegExp(unspacedLetter, "u");

/** Whether `text` has words FTS5 can't tell apart. */
export const isUnspaced = (text: string): boolean => hasUnspacedLetter.test(text);

/** Parts a word like Stripe from the Japanese around it, or FTS5 takes both for one word. */
const withBorders = (text: string): string =>
  isUnspaced(text) ? text.replace(scriptBorder, " ") : text;

/** One step of a clean-up: a few ms, however large the index is. */
const cleanUpPages = 64;

export const makeThreadSearchIndex = (args: {
  readonly filePath: string;
  /** Where a new index starts, with the threads there are, the last active first. */
  readonly start: () => {
    readonly appliedChange: number;
    readonly chatIds: ReadonlyArray<string>;
  };
  /** Whether an index that got to `progress` missed nothing since. */
  readonly isInStep: (progress: ThreadSearchProgress) => boolean;
}) => {
  const { filePath } = args;
  let current: OpenIndex | undefined;
  let isUnchecked = false;
  /** How many removals the clean-up at work covers; `undefined` when none is. */
  let cleaning: number | undefined;
  /** Whether something was deleted, not only replaced; after a start nobody knows. */
  let hasDeletions = true;

  const close = (): void => {
    const db = current?.db;
    current = undefined;
    cleaning = undefined;
    if (db?.isOpen === true) db.close();
  };

  const progressOf = (index: OpenIndex): ThreadSearchProgress | undefined => {
    const row = index.readProgress.get();
    return row === undefined
      ? undefined
      : {
          appliedChange: Number(row.applied_change),
          isBackfilling: row.is_backfilling === 1,
        };
  };

  const openFile = (): DatabaseSync => {
    const db = new DatabaseSync(filePath);
    try {
      db.exec(
        `PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;
         PRAGMA secure_delete = ON;`,
      );
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  };

  const startOver = (): OpenIndex => {
    close();
    deleteStudioSearchFile(filePath);
    prepareStudioSearchFile(filePath);
    const db = openFile();
    try {
      const index = inStudioTransaction(db, () => {
        db.exec(createSql);
        const made = prepareStatements(db);
        const { appliedChange, chatIds } = args.start();
        db.prepare("INSERT INTO progress (only_row, applied_change) VALUES (1, ?)").run(
          appliedChange,
        );
        for (const chatId of chatIds) made.addToBackfill.run(chatId);
        db.exec(`PRAGMA user_version = ${layoutVersion};`);
        return made;
      });
      current = index;
      isUnchecked = false;
      return index;
    } catch (error) {
      if (db.isOpen) db.close();
      throw error;
    }
  };

  /** The index as it is on disk, or `undefined` when it can't be used. */
  const openExisting = (): OpenIndex | undefined => {
    const db = openFile();
    let index: OpenIndex | undefined;
    try {
      if (db.prepare("PRAGMA user_version").get()?.user_version === layoutVersion) {
        const found = prepareStatements(db);
        const progress = progressOf(found);
        if (progress !== undefined && args.isInStep(progress)) index = found;
      }
      return index;
    } finally {
      if (index === undefined) db.close();
    }
  };

  const open = (): OpenIndex => {
    if (current?.db.isOpen === true) return current;
    let index: OpenIndex | undefined;
    try {
      index = prepareStudioSearchFile(filePath) ? openExisting() : undefined;
    } catch {
      // Whatever is wrong with the file, a new one is as good.
    }
    if (index === undefined) return startOver();
    isUnchecked = true;
    current = index;
    return index;
  };

  /**
   * Works on the index. When it turns out damaged it is started over, and the
   * answer is `undefined`: nothing found yet, or nothing taken in.
   */
  const withIndex = <A>(work: (index: OpenIndex) => A): A | undefined => {
    const index = open();
    try {
      return work(index);
    } catch (error) {
      if (!isDamagedSqliteError(error)) throw error;
      startOver();
      return undefined;
    }
  };

  const remove = (index: OpenIndex, chatId: string, messageId: string | null): number => {
    const removed = index.removeEntries.all(chatId, messageId);
    for (const row of removed) index.removeWords.run(row.entry_id ?? null);
    return removed.length;
  };

  const addWords = (
    index: OpenIndex,
    entry: ReturnType<StatementSync["get"]>,
    messageId: string | null,
    text: string,
  ): void => {
    const words = withBorders(text);
    index.addWords.run(
      entry?.entry_id ?? null,
      messageId === null ? words : "",
      messageId === null ? "" : words,
    );
  };

  /** Moves a clean-up on by one step, and answers whether it has more to merge. */
  const merge = (index: OpenIndex, isFirst: boolean): boolean => {
    const changes = () => Number(index.db.prepare("SELECT total_changes() AS n").get()?.n);
    const before = changes();
    // FTS5's `optimize`, in steps: a negative number starts it, positive ones go on with it.
    index.db.exec(
      `INSERT INTO words (words, rank) VALUES ('merge', ${isFirst ? -cleanUpPages : cleanUpPages})`,
    );
    // The statement itself counts as one, so fewer than two means nothing was merged.
    return changes() - before >= 2;
  };

  return {
    close,
    startOver: (): void => void startOver(),

    /** The file, once, when it is one from before that nobody has checked yet. */
    takeUncheckedFile: (): string | undefined => {
      open();
      const file = isUnchecked ? filePath : undefined;
      isUnchecked = false;
      return file;
    },

    progress: (): ThreadSearchProgress | undefined => withIndex(progressOf),

    /** Takes in texts, replacing what it had of each, with the last change that brings it to. */
    update: (texts: ReadonlyArray<ThreadSearchText>, appliedChange: number): void => {
      withIndex((index) =>
        inStudioTransaction(index.db, () => {
          let removals = 0;
          for (const { chatId, messageId, text, isCut } of texts) {
            // A thread that is gone takes everything said in it along.
            const removed = remove(index, chatId, messageId ?? (text === null ? null : titleKey));
            removals += removed;
            if (text !== null) {
              const entry = index.addEntry.get(chatId, messageId ?? titleKey, isCut ? 1 : 0);
              addWords(index, entry, messageId, text);
            } else if (removed > 0) {
              hasDeletions = true;
            }
          }
          if (removals > 0) index.countRemovals.run(removals);
          index.saveProgress.run(appliedChange);
        }),
      );
    },

    /** The next threads from before the index to take in, the last active first. */
    toBackfill: (limit: number): ReadonlyArray<ThreadToBackfill> =>
      withIndex((index) =>
        index.listToBackfill.all(limit).map((row) => ({
          chatId: String(row.chat_id),
          beforeSeq: typeof row.before_seq === "number" ? row.before_seq : null,
        })),
      ) ?? [],

    /** Takes in texts from before the index, but for any it has already. */
    backfill: (
      texts: ReadonlyArray<ThreadSearchText>,
      reached: { readonly done: ReadonlyArray<string>; readonly partly: ThreadToBackfill | null },
    ): void => {
      withIndex((index) =>
        inStudioTransaction(index.db, () => {
          for (const { chatId, messageId, text, isCut } of texts) {
            const key = messageId ?? titleKey;
            if (text === null || index.findEntry.get(chatId, key) !== undefined) continue;
            const entry = index.addOlderEntry.get(chatId, key, isCut ? 1 : 0);
            addWords(index, entry, messageId, text);
          }
          for (const chatId of reached.done) index.endBackfill.run(chatId);
          if (reached.partly !== null) {
            index.moveBackfill.run(reached.partly.beforeSeq, reached.partly.chatId);
          }
        }),
      );
    },

    /**
     * Takes what was deleted or replaced out of the file. SQLite only marks a
     * deleted text, and its words stay readable in the index and its log: this
     * merges the index without them, over pages `secure_delete` blanks, and
     * then empties the log. Does one short step, and answers whether to call
     * again. Until it is through the file remembers, also over a restart.
     */
    cleanUp: (options: { readonly onlyDeletions: boolean }): boolean =>
      withIndex((index) => {
        const isFirst = cleaning === undefined;
        if (isFirst) {
          const row = index.readProgress.get();
          const removals = Number(row?.removals ?? 0);
          if (removals === Number(row?.cleaned_removals ?? 0)) return false;
          if (options.onlyDeletions && !hasDeletions) return false;
          cleaning = removals;
          hasDeletions = false;
        }
        if (merge(index, isFirst)) return true;
        const covered = cleaning ?? 0;
        cleaning = undefined;
        // Someone reading the file, such as the check of it, keeps the log: then next time.
        if (index.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy !== 0) {
          hasDeletions = true;
          return false;
        }
        index.saveCleaned.run(covered);
        return false;
      }) ?? false,

    /** The best match of each thread, best first; `chatIds` narrows it before anything is capped. */
    search: (
      match: string,
      options: {
        readonly limit: number;
        readonly offset: number;
        readonly chatIds?: ReadonlyArray<string>;
      },
    ): {
      readonly matches: ReadonlyArray<ThreadSearchMatch>;
      readonly isCapped: boolean;
      /** Whether only the beginning of some text is in, be it a match or not. */
      readonly hasCut: boolean;
    } =>
      withIndex((index) => {
        const { limit, offset, chatIds } = options;
        const inChats = chatIds === undefined ? null : JSON.stringify(chatIds);
        const rows =
          inChats === null
            ? index.rank.all(match, limit, offset)
            : index.rankInChats.all(match, limit, offset, inChats);
        return {
          matches: rows.map((row) => ({
            chatId: String(row.chat_id),
            messageId: row.message_id === titleKey ? null : String(row.message_id),
          })),
          isCapped: Number(rows[0]?.ranked ?? 0) > maxRankedMatches,
          hasCut: index.findCut.get(inChats) !== undefined,
        };
      }) ?? { matches: [], isCapped: true, hasCut: false },
  };
};
