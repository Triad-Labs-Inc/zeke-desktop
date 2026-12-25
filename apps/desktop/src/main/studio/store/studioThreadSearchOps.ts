import { randomUUID } from "node:crypto";
import { withPlainStudioMentions } from "@zeke/shared/studioMentions";
import type { DatabaseSync } from "node:sqlite";
import { quoteFtsQuery } from "./studioFtsQuery.ts";
import { clampSqlLimit, readNullableTextColumn, readTextColumn } from "./studioRows.ts";
import { studioSearchFilePath } from "./studioStoreFiles.ts";
import {
  isUnspaced,
  makeThreadSearchIndex,
  type ThreadSearchMatch,
  type ThreadSearchProgress,
  type ThreadSearchText,
} from "./studioThreadSearchIndex.ts";

/**
 * Search over thread titles, the person's messages and agents' finished
 * answers, for one scoped Studio SQLite database. The database only logs what
 * changed (migration 12's triggers); this brings the index, which is a file of
 * its own (`studioThreadSearchIndex.ts`), up to that, a little at a time.
 */

export interface ThreadSearchOptions {
  /** Only threads of this project; the caller checks it is one. */
  readonly projectId?: string;
  readonly limit: number;
  /** Where to go on in an earlier search with the same words and project. */
  readonly after?: ThreadSearchPlace;
}

/** A place in what an earlier search found (`ThreadSearchResult.next`). */
export interface ThreadSearchPlace {
  readonly searchId: string;
  readonly offset: number;
}

/** A thread that matched, with its best match. */
export interface ThreadSearchHit {
  readonly chatId: string;
  /** Which message matched best, by its position; `null` when its title did. */
  readonly position: number | null;
  readonly role: "user" | "assistant" | null;
  /** Whether a thread, and not the person, started the run that message is from. */
  readonly fromThread: boolean;
  readonly snippet: string;
}

export interface ThreadSearchResult {
  readonly hits: ReadonlyArray<ThreadSearchHit>;
  /** Where the rest begins, if there is more. */
  readonly next: ThreadSearchPlace | null;
  /** Whether a match may be missing, because not every message was looked at. */
  readonly isIncomplete: boolean;
  /** Whether one may be missing past `threadSearchTextLimit`, in a message longer than that. */
  readonly hasCutMessages: boolean;
}

/** Everything a search found, the best match first. */
interface FoundThreads extends Pick<ThreadSearchResult, "isIncomplete" | "hasCutMessages"> {
  readonly matches: ReadonlyArray<ThreadSearchMatch>;
}

interface KeptSearch extends FoundThreads {
  readonly query: string;
  readonly projectId: string | undefined;
}

/** How much of one message is searchable, in characters. */
export const threadSearchTextLimit = 100_000;

/** A shorter word must match whole: too many words begin with one or two letters. */
const minPrefixLength = 3;

const maxBatchRows = 200;
/**
 * One batch blocks the main process: about 4 ms of work for this much text on
 * an M-series Mac, and up to some 30 ms when SQLite merges parts of the index.
 */
const maxBatchCharacters = 25_000;

/**
 * How much text a search in a script without spaces looks through, itself and
 * not the index (`isUnspaced`), from the thread last active on.
 */
const maxScannedMessages = 5_000;
const maxScannedCharacters = 2_000_000;

/**
 * How many searches with more than one page can be gone on with. Each keeps its
 * matches in their order, since that changes as the index takes in more.
 */
const maxKeptSearches = 10;

const snippetBefore = 60;
const snippetLength = 180;

const wordsOf = (query: string): ReadonlyArray<string> =>
  query
    .toLowerCase()
    .split(/[^\p{L}\p{N}\p{M}]+/u)
    .filter((word) => word !== "")
    .slice(0, 16);

/** The part of `text` around the first of `words` in it, else its beginning. */
const snippetOf = (text: string, words: ReadonlyArray<string>): string => {
  const lower = text.toLowerCase();
  const found = words.map((word) => lower.indexOf(word)).filter((index) => index !== -1);
  const near = found.length === 0 ? 0 : Math.min(...found);
  let start = Math.max(0, near - snippetBefore);
  if (start > 0) {
    // From the start of a word, where the text has words apart.
    const space = text.slice(start, near).search(/\s/);
    if (space !== -1) start += space + 1;
  }
  const part = text.slice(start, start + snippetLength).trim();
  return `${start > 0 ? "…" : ""}${part}${start + snippetLength < text.length ? "…" : ""}`;
};

export const makeThreadSearchOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
}) => {
  const { db, dbPath, runOp } = args;

  const bodySql = `substr(content, 1, ${threadSearchTextLimit}) AS body,
            length(content) > ${threadSearchTextLimit} AS is_cut`;
  const searchableSql = "finalized = 1 AND role IN ('user', 'assistant') AND content <> ''";
  const selectLastChangeStmt = db.prepare(
    "SELECT seq FROM sqlite_sequence WHERE name = 'thread_search_changes'",
  );
  const countChangesStmt = db.prepare(
    "SELECT count(*) AS count FROM thread_search_changes WHERE change_id > ?",
  );
  const listChangesStmt = db.prepare(
    `SELECT change_id, chat_id, message_id FROM thread_search_changes
      WHERE change_id > ? ORDER BY change_id ASC LIMIT ${maxBatchRows}`,
  );
  const forgetChangesStmt = db.prepare("DELETE FROM thread_search_changes WHERE change_id <= ?");
  const listChatIdsStmt = db.prepare(
    "SELECT chat_id FROM chats ORDER BY updated_at DESC, chat_id DESC",
  );
  const selectTitleStmt = db.prepare("SELECT title FROM chats WHERE chat_id = ?");
  const selectTextStmt = db.prepare(
    `SELECT ${bodySql} FROM messages
      WHERE message_id = ? AND ${searchableSql}`,
  );
  const listMessagesBeforeStmt = db.prepare(
    `SELECT seq, message_id, ${bodySql}, ${searchableSql} AS searchable
       FROM messages
      WHERE chat_id = ? AND seq < ?
      ORDER BY seq DESC LIMIT ${maxBatchRows}`,
  );
  const selectHitStmt = db.prepare(
    `SELECT m.seq, m.role, r.origin, substr(m.content, 1, ${threadSearchTextLimit}) AS body
       FROM messages m LEFT JOIN runs r ON r.run_id = m.run_id
      WHERE m.message_id = ?`,
  );
  const listProjectChatIdsStmt = db.prepare("SELECT chat_id FROM chats WHERE project_id = ?");
  const listChatsStmt = db.prepare(
    `SELECT chat_id, title FROM chats
      WHERE deleted_at IS NULL AND (?1 IS NULL OR project_id = ?1)
      ORDER BY updated_at DESC, chat_id DESC`,
  );
  const listNewestTextsStmt = db.prepare(
    `SELECT message_id, ${bodySql}
       FROM messages WHERE chat_id = ? AND ${searchableSql} ORDER BY seq DESC`,
  );

  const lastChange = (): number => Number(selectLastChangeStmt.get()?.seq ?? 0);

  const index = makeThreadSearchIndex({
    filePath: studioSearchFilePath(dbPath),
    start: () => ({
      appliedChange: lastChange(),
      chatIds: listChatIdsStmt.all().map((row) => readTextColumn(dbPath, row.chat_id)),
    }),
    // IDs are given out without gaps, so all changes since are still logged, or some were missed.
    isInStep: ({ appliedChange }) =>
      Number(countChangesStmt.get(appliedChange)?.count) === lastChange() - appliedChange,
  });

  /** What a change left behind: the text as it is now, or `null`. */
  const textNow = (chatId: string, messageId: string | null): ThreadSearchText => {
    const row = messageId === null ? selectTitleStmt.get(chatId) : selectTextStmt.get(messageId);
    const text = messageId === null ? row?.title : row?.body;
    return {
      chatId,
      messageId,
      text: typeof text === "string" ? withPlainStudioMentions(text) : null,
      isCut: row?.is_cut === 1,
    };
  };

  const takeInChanges = (progress: ThreadSearchProgress): boolean => {
    const texts = new Map<string, ThreadSearchText>();
    let { appliedChange } = progress;
    let characters = 0;
    for (const row of listChangesStmt.all(appliedChange)) {
      const chatId = readTextColumn(dbPath, row.chat_id);
      const messageId = readNullableTextColumn(dbPath, row.message_id);
      const now = textNow(chatId, messageId);
      texts.set(JSON.stringify([chatId, messageId]), now);
      appliedChange = Number(row.change_id);
      characters += now.text?.length ?? 0;
      if (characters >= maxBatchCharacters) break;
    }
    if (appliedChange === progress.appliedChange) return false;
    index.update([...texts.values()], appliedChange);
    // What the index has saved, not what it was given: a damaged one has started over.
    forgetChangesStmt.run(index.progress()?.appliedChange ?? 0);
    return true;
  };

  const takeInOlder = (): void => {
    const texts: Array<ThreadSearchText> = [];
    const done: Array<string> = [];
    let characters = 0;
    let rows = 0;
    const isFull = () => rows >= maxBatchRows || characters >= maxBatchCharacters;
    for (const { chatId, beforeSeq } of index.toBackfill(maxBatchRows)) {
      if (beforeSeq === null) {
        const title = textNow(chatId, null);
        rows += 1;
        characters += title.text?.length ?? 0;
        texts.push(title);
      }
      let reached = beforeSeq ?? Number.MAX_SAFE_INTEGER;
      for (const row of listMessagesBeforeStmt.iterate(chatId, reached)) {
        reached = Number(row.seq);
        rows += 1;
        if (row.searchable === 1) {
          const text = withPlainStudioMentions(readTextColumn(dbPath, row.body));
          texts.push({
            chatId,
            messageId: readTextColumn(dbPath, row.message_id),
            text,
            isCut: row.is_cut === 1,
          });
          characters += text.length;
        }
        if (isFull()) break;
      }
      if (isFull()) {
        // Perhaps it was the last of this thread; the next batch finds out.
        index.backfill(texts, { done, partly: { chatId, beforeSeq: reached } });
        return;
      }
      done.push(chatId);
    }
    index.backfill(texts, { done, partly: null });
  };

  const isBehind = (progress: ThreadSearchProgress | undefined): boolean =>
    progress === undefined || progress.isBackfilling || progress.appliedChange < lastChange();

  /** `undefined` when the message was deleted since it was found. */
  const hitOf = (
    { chatId, messageId }: ThreadSearchMatch,
    words: ReadonlyArray<string>,
  ): ThreadSearchHit | undefined => {
    const message = messageId === null ? undefined : selectHitStmt.get(messageId);
    if (messageId !== null && message === undefined) return undefined;
    return {
      chatId,
      position: message === undefined ? null : Number(message.seq),
      role: message === undefined ? null : message.role === "user" ? "user" : "assistant",
      fromThread: message?.origin === "delegation",
      snippet:
        message === undefined
          ? ""
          : snippetOf(withPlainStudioMentions(readTextColumn(dbPath, message.body)), words),
    };
  };

  /** Looks for `words` anywhere in the text: every title, and messages while the budget lasts. */
  const scan = (words: ReadonlyArray<string>, projectId: string | undefined): FoundThreads => {
    const holdsAll = (text: string): boolean => {
      const lower = text.toLowerCase();
      return words.every((word) => lower.includes(word));
    };
    const chats = listChatsStmt.all(projectId ?? null).map((row) => ({
      chatId: readTextColumn(dbPath, row.chat_id),
      isTitled: holdsAll(readTextColumn(dbPath, row.title)),
    }));
    const inMessages: Array<ThreadSearchMatch> = [];
    let messages = 0;
    let characters = 0;
    let hasCutMessages = false;
    const isSpent = () => messages >= maxScannedMessages || characters >= maxScannedCharacters;
    for (const { chatId, isTitled } of chats) {
      if (isTitled) continue;
      if (isSpent()) break;
      let hasCutHere = false;
      for (const row of listNewestTextsStmt.iterate(chatId)) {
        const text = withPlainStudioMentions(readTextColumn(dbPath, row.body));
        messages += 1;
        characters += text.length;
        if (holdsAll(text)) {
          inMessages.push({ chatId, messageId: readTextColumn(dbPath, row.message_id) });
          hasCutHere = false;
          break;
        }
        hasCutHere ||= row.is_cut === 1;
        if (isSpent()) break;
      }
      hasCutMessages ||= hasCutHere;
    }
    return {
      matches: [
        ...chats.flatMap(({ chatId, isTitled }) => (isTitled ? [{ chatId, messageId: null }] : [])),
        ...inMessages,
      ],
      isIncomplete: isSpent(),
      hasCutMessages,
    };
  };

  const findAll = (
    query: string,
    match: string,
    words: ReadonlyArray<string>,
    projectId: string | undefined,
  ): FoundThreads => {
    if (isUnspaced(query)) return scan(words, projectId);
    const chatIds =
      projectId === undefined
        ? undefined
        : listProjectChatIdsStmt.all(projectId).map((row) => readTextColumn(dbPath, row.chat_id));
    const { matches, isCapped, hasCut } = index.search(match, chatIds);
    return {
      matches,
      isIncomplete: isCapped || isBehind(index.progress()),
      hasCutMessages: hasCut,
    };
  };

  /** Searches that found more than their first page, the one used last at the end. */
  const kept = new Map<string, KeptSearch>();

  const keep = (searchId: string, search: KeptSearch): void => {
    kept.delete(searchId);
    kept.set(searchId, search);
    for (const oldest of kept.keys()) {
      if (kept.size <= maxKeptSearches) break;
      kept.delete(oldest);
    }
  };

  return {
    closeThreadSearch: index.close,

    ops: {
      /**
       * Brings the index a little closer to what the database holds: first
       * what changed, then messages from before the index. Answers whether
       * anything is left. Short enough to run between other work of the main
       * process; the caller waits between two calls.
       */
      indexNextThreadMessages: (): boolean =>
        runOp("index_next_thread_messages", () => {
          const progress = index.progress();
          if (progress !== undefined && !takeInChanges(progress) && progress.isBackfilling) {
            takeInOlder();
          }
          return isBehind(index.progress());
        }),

      /** Whether something said is not searchable yet. */
      isThreadSearchBehind: (): boolean =>
        runOp("is_thread_search_behind", () => isBehind(index.progress())),

      /** The index's file when it is from an earlier start and unchecked, once each start. */
      takeUncheckedThreadSearchFile: (): string | undefined =>
        runOp("take_unchecked_thread_search_file", index.takeUncheckedFile),

      /**
       * Takes the words of what was deleted out of the index's file, one short
       * step a call; answers whether there are more. `onlyDeletions` leaves
       * texts that were merely replaced, such as a title, for later.
       */
      cleanUpThreadSearch: (options: { readonly onlyDeletions: boolean }): boolean =>
        runOp("clean_up_thread_search", () => index.cleanUp(options)),

      /** Starts the index over, from the messages in the database. */
      rebuildThreadSearch: (): void => runOp("rebuild_thread_search", index.startOver),

      /**
       * The threads whose title or one of whose messages holds every word of
       * `query`, the best match first. `query` is plain text: none of FTS5's own
       * syntax gets through. Nothing is found when it holds no word. `undefined`
       * when `after` is of no search still kept with this query and project.
       */
      searchThreads: (
        query: string,
        { projectId, after, ...options }: ThreadSearchOptions,
      ): ThreadSearchResult | undefined =>
        runOp("search_threads", () => {
          const match = quoteFtsQuery(query, minPrefixLength);
          const limit = clampSqlLimit(options.limit, 0, 100);
          if (match === undefined || limit === 0) {
            return { hits: [], next: null, isIncomplete: false, hasCutMessages: false };
          }
          const earlier = after === undefined ? undefined : kept.get(after.searchId);
          if (
            after !== undefined &&
            (earlier?.query !== query || earlier.projectId !== projectId)
          ) {
            return undefined;
          }
          const words = wordsOf(query);
          const { matches, isIncomplete, hasCutMessages } =
            earlier ?? findAll(query, match, words, projectId);
          const { searchId, offset } = after ?? { searchId: randomUUID(), offset: 0 };
          const end = offset + limit;
          const hasMore = end < matches.length;
          if (hasMore || earlier !== undefined) {
            keep(searchId, { query, projectId, matches, isIncomplete, hasCutMessages });
          }
          return {
            hits: matches.slice(offset, end).flatMap((found) => hitOf(found, words) ?? []),
            next: hasMore ? { searchId, offset: end } : null,
            isIncomplete,
            hasCutMessages,
          };
        }),
    },
  };
};
