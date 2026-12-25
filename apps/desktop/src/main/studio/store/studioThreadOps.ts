import type {
  StudioChat,
  StudioChatAccess,
  StudioChatPlace,
  StudioRunStatus,
  StudioThreadCounts,
  StudioThreadMessage,
  StudioThreadSituation,
  StudioThreadStatus,
} from "@zeke/shared";
import { studioChatRootId } from "@zeke/shared/studioState";
import type { DatabaseSync } from "node:sqlite";
import type { CreateChatInput } from "./studioChatOps.ts";
import {
  decodeChatRow,
  decodeRunStatus,
  inStudioTransaction,
  nonTerminalRunSql,
  readNullableTextColumn,
  readTextColumn,
  requireRow,
  type SqlRow,
} from "./studioRows.ts";
import { StudioInvalidInputError, StudioNotFoundError } from "./studioStoreErrors.ts";
import {
  assertGuard,
  assertNonEmptyId,
  assertNullableId,
  isStudioChatAccess,
} from "./studioValidation.ts";
import { type AddThreadMessageInput, isOpenQuestionSql } from "./studioThreadMessageOps.ts";

/**
 * Threads inside threads, for one scoped Studio SQLite database. A
 * sub-thread is an ordinary chat with a parent; `root_chat_id` repeats the
 * top of its tree so a whole tree is one indexed read. Trees may be any
 * depth, so nothing here recurses in JavaScript. Every write that moves a
 * thread keeps the roots below it right in the same transaction.
 *
 * What happens to a thread's sub-threads: deleting it makes each direct one a
 * top-level thread that keeps its own; settling it or moving it to another
 * project touches only the thread itself, and they stay inside it. A thread
 * that loses its parent, or gets another, asks the person what the old one
 * had not answered.
 */

export interface CreateChildChatInput extends CreateChatInput {
  /** Its `spawnedByRunId`, when an agent starts it, must be one of this thread's runs. */
  readonly parentChatId: string;
  /** Missing means `write`. */
  readonly access?: StudioChatAccess;
  /** The thread whose worktree it reads. The caller checks the parent may let it. */
  readonly readsChatId?: string | null;
  /** What it is asked to do, saved with it as a pending message from the parent. */
  readonly brief?: Pick<AddThreadMessageInput, "id" | "body" | "payload">;
  /**
   * Its worktree starts from the parent's commits, which may hold private files Zeke
   * copied in: they are noted for it too, or it could push one unnoticed.
   */
  readonly startsFromParentCommit?: boolean;
  /** Refuses (`too_many_from_run`) once `spawnedByRunId` started this many. */
  readonly maxFromRun?: number;
}

export interface CreateChildChatResult {
  readonly chat: StudioChat;
  readonly brief: StudioThreadMessage | null;
  /** The same run had made this `chatId` already, so nothing was saved. */
  readonly replayed: boolean;
}

interface PlacedChat {
  readonly chat: StudioChat;
  /** Every thread below it whose root changed with it. */
  readonly descendants: ReadonlyArray<StudioChat>;
}

export interface ReparentChatResult extends PlacedChat {
  /** What it had asked its old parent and still waits to hear, now for the person to answer. */
  readonly questionsForPerson: ReadonlyArray<StudioThreadMessage>;
}

/** Every thread below `?1`, without itself. `UNION` ends even on a damaged, circular tree. */
const insideSql = `WITH RECURSIVE inside(chat_id) AS (
  SELECT chat_id FROM chats WHERE parent_chat_id = ?1
  UNION
  SELECT c.chat_id FROM inside JOIN chats c ON c.parent_chat_id = inside.chat_id
)`;

/** The parent and root writes, apart from the operations so deleting a chat can use them too. */
export const makeThreadTreeWrites = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
}) => {
  const { db, dbPath } = args;
  const setPlaceStmt = db.prepare(
    "UPDATE chats SET parent_chat_id = ?, root_chat_id = ? WHERE chat_id = ? RETURNING *",
  );
  const setInsideRootStmt = db.prepare(
    `${insideSql}
     UPDATE chats SET root_chat_id = ?2
      WHERE chat_id IN (SELECT chat_id FROM inside)
      RETURNING *`,
  );
  const listChildIdsStmt = db.prepare(
    "SELECT chat_id FROM chats WHERE parent_chat_id = ? ORDER BY created_at ASC, chat_id ASC",
  );

  const placeInTx = (
    chatId: string,
    place: Pick<StudioChatPlace, "parentChatId" | "rootChatId">,
  ): PlacedChat => {
    const row = setPlaceStmt.get(place.parentChatId, place.rootChatId, chatId);
    return {
      chat: decodeChatRow(dbPath, requireRow(dbPath, row, "missing_chat_after_reparent")),
      descendants: setInsideRootStmt
        .all(chatId, place.rootChatId ?? chatId)
        .map((inside) => decodeChatRow(dbPath, inside)),
    };
  };

  return {
    placeInTx,
    /** Makes each direct sub-thread top-level, with its own still inside it. */
    promoteChildrenInTx: (chatId: string): ReadonlyArray<StudioChat> =>
      listChildIdsStmt.all(chatId).flatMap((row) => {
        const childId = readTextColumn(dbPath, row.chat_id, "corrupt_chat_id");
        const moved = placeInTx(childId, { parentChatId: null, rootChatId: null });
        return [moved.chat, ...moved.descendants];
      }),
  };
};

type MutableThreadCounts = { -readonly [K in keyof StudioThreadCounts]: number };

const noStatuses: ReadonlySet<StudioRunStatus> = new Set();

/** One thread's own state, before what is inside it counts. */
type OwnThreadState =
  "settled" | "none" | "running" | "queued" | "waiting" | "interrupted" | "stopped" | "completed";

const noCounts: StudioThreadCounts = {
  total: 0,
  open: 0,
  running: 0,
  queued: 0,
  waiting: 0,
  interrupted: 0,
  stopped: 0,
  finished: 0,
};

/** Counts one thread, with everything inside it, into those of the thread above. */
const addToCountsAbove = (
  above: MutableThreadCounts,
  state: OwnThreadState,
  inside: StudioThreadCounts,
): void => {
  above.total += inside.total;
  above.open += inside.open;
  above.running += inside.running;
  above.queued += inside.queued;
  above.waiting += inside.waiting;
  above.interrupted += inside.interrupted;
  above.stopped += inside.stopped;
  above.finished += inside.finished;
  if (state === "settled") return;
  above.total += 1;
  if (state === "completed") {
    if (inside.open === 0) above.finished += 1;
  } else if (state !== "none") {
    above[state] += 1;
    if (state !== "stopped") above.open += 1;
  }
};

const ownStateOf = (thread: {
  readonly settled: boolean;
  readonly active: ReadonlySet<StudioRunStatus>;
  readonly hasPending: boolean;
  readonly hasOpenQuestion: boolean;
  readonly lastRunStatus: StudioRunStatus | null;
}): OwnThreadState => {
  if (thread.settled) return "settled";
  if (thread.active.has("waiting_approval")) return "waiting";
  if (
    thread.active.has("running") ||
    thread.active.has("starting") ||
    thread.active.has("cancelling")
  ) {
    return "running";
  }
  // Mail never restarts interrupted work: that waits for the person, whatever came for it.
  const readsMail = thread.hasPending && thread.lastRunStatus !== "interrupted";
  if (thread.active.has("queued") || readsMail) return "queued";
  if (thread.hasOpenQuestion) return "waiting";
  if (thread.lastRunStatus === null) return "none";
  if (thread.lastRunStatus === "completed" || thread.lastRunStatus === "interrupted") {
    return thread.lastRunStatus;
  }
  return "stopped";
};

const refuseCycle = (): never => {
  throw new StudioInvalidInputError({ entity: "chat", field: "parentChatId", reason: "cycle" });
};

interface CountedThread {
  readonly parentId: string | null;
  readonly state: OwnThreadState;
  readonly lastRunStatus: StudioRunStatus | null;
  readonly needsApproval: boolean;
  readonly inside: MutableThreadCounts;
  /** Direct sub-threads not counted yet. */
  childrenLeft: number;
}

const statusOf = (
  { state, lastRunStatus, inside }: CountedThread,
  waitsForParent: boolean,
): StudioThreadStatus => {
  switch (state) {
    case "settled":
    case "interrupted":
      return state;
    case "none":
      return "not_started";
    case "running":
    case "queued":
      return "working";
    case "waiting":
      return waitsForParent ? "waiting_for_parent" : "waiting_for_person";
    case "completed":
      return inside.open > 0 ? "waiting_for_threads" : "done";
    default:
      return lastRunStatus === "failed" ? "failed" : "stopped";
  }
};

export const makeThreadOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
  readonly getChat: (chatId: string) => StudioChat | undefined;
  readonly isActiveProject: (projectId: string) => boolean;
  readonly insertChatInTx: (input: CreateChatInput, place: StudioChatPlace) => StudioChat;
  readonly runSummaryOf: (runId: string) => { readonly chatId: string } | undefined;
  readonly addThreadMessageInTx: (input: AddThreadMessageInput) => StudioThreadMessage;
  readonly handQuestionsToPersonInTx: (
    askedChatId: string,
    fromChatId: string | null,
  ) => ReadonlyArray<StudioThreadMessage>;
  readonly placeInTx: ReturnType<typeof makeThreadTreeWrites>["placeInTx"];
  readonly keepTreeCountInTx: (chatId: string) => () => void;
  readonly takeOverStopInTx: (parentChatId: string, chatId: string) => void;
  readonly inheritPrivateFilesInTx: (
    toChatId: string,
    fromChatId: string,
    codebaseId: string,
  ) => void;
}) => {
  const { db, dbPath, runOp, getChat, addThreadMessageInTx, placeInTx } = args;

  const countFromRunStmt = db.prepare(
    "SELECT count(*) AS count FROM chats WHERE spawned_by_run_id = ?",
  );
  const listChildrenStmt = db.prepare(
    `SELECT * FROM chats WHERE parent_chat_id = ? AND deleted_at IS NULL
      ORDER BY created_at ASC, chat_id ASC`,
  );
  const selectWithAncestorsStmt = db.prepare(
    `WITH RECURSIVE above(chat_id, parent_chat_id) AS (
       SELECT chat_id, parent_chat_id FROM chats WHERE chat_id = ?
       UNION
       SELECT c.chat_id, c.parent_chat_id
         FROM above JOIN chats c ON c.chat_id = above.parent_chat_id
     )
     SELECT c.* FROM above JOIN chats c ON c.chat_id = above.chat_id`,
  );
  // `CROSS JOIN` keeps SQLite starting from the tree, not from every chat there is.
  const listDescendantsStmt = db.prepare(
    `${insideSql}
     SELECT c.* FROM inside CROSS JOIN chats c ON c.chat_id = inside.chat_id
      WHERE c.deleted_at IS NULL
      ORDER BY c.created_at ASC, c.chat_id ASC`,
  );
  const listTreeStmt = db.prepare(
    `WITH top(chat_id) AS (
       SELECT COALESCE(root_chat_id, chat_id) FROM chats WHERE chat_id = ?
     )
     SELECT * FROM chats
      WHERE (chat_id = (SELECT chat_id FROM top) OR root_chat_id = (SELECT chat_id FROM top))
        AND deleted_at IS NULL
      ORDER BY root_chat_id IS NOT NULL, created_at ASC, chat_id ASC`,
  );
  // The last run is the one of the last message that has one, as in
  // `listLatestRunStatusByChat`, read from the end of the thread's messages.
  const listThreadStatesStmt = db.prepare(
    `WITH RECURSIVE inside(chat_id) AS (
       SELECT value FROM json_each(?)
       UNION
       SELECT c.chat_id FROM inside JOIN chats c ON c.parent_chat_id = inside.chat_id
     ),
     threads AS (
       SELECT c.chat_id, c.parent_chat_id, c.status AS chat_status,
              (SELECT m.run_id FROM messages m
                WHERE m.chat_id = c.chat_id AND m.role = 'user' AND m.run_id IS NOT NULL
                ORDER BY m.seq DESC LIMIT 1) AS last_run_id
         FROM inside CROSS JOIN chats c ON c.chat_id = inside.chat_id
        WHERE c.deleted_at IS NULL
     )
     SELECT t.chat_id, t.parent_chat_id, t.chat_status,
            (SELECT r.status FROM runs r WHERE r.run_id = t.last_run_id) AS last_run_status,
            EXISTS (
              SELECT 1 FROM thread_messages p
               WHERE p.to_chat_id = t.chat_id AND p.state = 'pending'
                 AND p.state_reason IS NULL
            ) AS has_pending,
            EXISTS (
              SELECT 1 FROM thread_messages q
               WHERE q.from_chat_id = t.chat_id AND q.kind = 'question'
                 AND ${isOpenQuestionSql("q")}
            ) AS has_open_question
       FROM threads t`,
  );
  // Few runs are unfinished at once, so all of them are cheaper to read than each thread's.
  const listUnfinishedRunsStmt = db.prepare(
    `SELECT DISTINCT chat_id, status FROM runs WHERE status IN (${nonTerminalRunSql})`,
  );

  const selectOpenQuestionStmt = db.prepare(
    `SELECT q.to_chat_id FROM thread_messages q
      WHERE q.from_chat_id = ? AND q.kind = 'question' AND ${isOpenQuestionSql("q")}
      ORDER BY q.created_at DESC, q.rowid DESC LIMIT 1`,
  );

  const decodeChats = (rows: ReadonlyArray<SqlRow>): ReadonlyArray<StudioChat> =>
    rows.map((row) => decodeChatRow(dbPath, row));

  const requireLiveChat = (chatId: string): StudioChat => {
    const chat = getChat(chatId);
    if (chat === undefined || chat.deletedAt !== null) {
      throw new StudioNotFoundError({ entity: "chat", id: chatId });
    }
    return chat;
  };

  const ancestorsOf = (chatId: string): ReadonlyArray<StudioChat> => {
    const byId = new Map(
      decodeChats(selectWithAncestorsStmt.all(chatId)).map((chat) => [chat.chatId, chat]),
    );
    const ancestors: Array<StudioChat> = [];
    let next = byId.get(chatId)?.parentChatId ?? null;
    byId.delete(chatId);
    while (next !== null) {
      const above = byId.get(next);
      if (above === undefined) break;
      ancestors.push(above);
      byId.delete(next);
      next = above.parentChatId;
    }
    return ancestors;
  };

  /** The threads asked about and all inside them, each with how the ones inside it are doing. */
  const readThreads = (chatIds: ReadonlyArray<string>): ReadonlyMap<string, CountedThread> => {
    const activeByChat = new Map<string, Set<StudioRunStatus>>();
    for (const row of listUnfinishedRunsStmt.all()) {
      const chatId = readTextColumn(dbPath, row.chat_id, "corrupt_run_chat_id");
      const statuses = activeByChat.get(chatId) ?? new Set<StudioRunStatus>();
      statuses.add(decodeRunStatus(dbPath, row.status));
      activeByChat.set(chatId, statuses);
    }
    const threads = new Map<string, CountedThread>();
    for (const row of listThreadStatesStmt.all(JSON.stringify(chatIds))) {
      const chatId = readTextColumn(dbPath, row.chat_id, "corrupt_chat_id");
      const active = activeByChat.get(chatId) ?? noStatuses;
      const lastRunStatus =
        row.last_run_status === null ? null : decodeRunStatus(dbPath, row.last_run_status);
      threads.set(chatId, {
        parentId: readNullableTextColumn(dbPath, row.parent_chat_id),
        state: ownStateOf({
          settled: row.chat_status === "archived",
          active,
          hasPending: row.has_pending === 1,
          hasOpenQuestion: row.has_open_question === 1,
          lastRunStatus,
        }),
        lastRunStatus,
        needsApproval: active.has("waiting_approval"),
        inside: { ...noCounts },
        childrenLeft: 0,
      });
    }
    const aboveOf = (thread: CountedThread): CountedThread | undefined =>
      thread.parentId === null ? undefined : threads.get(thread.parentId);
    for (const thread of threads.values()) {
      const above = aboveOf(thread);
      if (above !== undefined) above.childrenLeft += 1;
    }

    // From the deepest up: a thread counts into its parent once all of its own did.
    const ready = [...threads.values()].filter((thread) => thread.childrenLeft === 0);
    for (let thread = ready.pop(); thread !== undefined; thread = ready.pop()) {
      const above = aboveOf(thread);
      if (above === undefined) continue;
      addToCountsAbove(above.inside, thread.state, thread.inside);
      above.childrenLeft -= 1;
      if (above.childrenLeft === 0) ready.push(above);
    }
    return threads;
  };

  return {
    /**
     * Starts a thread inside another, with its brief when one is given, or
     * neither. It sits in the parent's project unless told otherwise. Asked
     * again for a `chatId` the same run made, it answers with that thread.
     */
    createChildChat: (input: CreateChildChatInput): CreateChildChatResult =>
      runOp("create_child_chat", () => {
        assertNonEmptyId("chat", "parentChatId", input.parentChatId);
        assertNullableId("chat", "spawnedByRunId", input.spawnedByRunId);
        assertNullableId("chat", "readsChatId", input.readsChatId);
        const access = input.access ?? "write";
        assertGuard("chat", "access", "invalid_chat_access", isStudioChatAccess, access);
        if (input.chatId === input.parentChatId) {
          refuseCycle();
        }
        return inStudioTransaction(db, () => {
          const parent = requireLiveChat(input.parentChatId);
          const spawnedByRunId = input.spawnedByRunId ?? null;
          if (
            spawnedByRunId !== null &&
            args.runSummaryOf(spawnedByRunId)?.chatId !== parent.chatId
          ) {
            throw new StudioNotFoundError({ entity: "run", id: spawnedByRunId });
          }
          const made = input.chatId === undefined ? undefined : getChat(input.chatId);
          if (
            made !== undefined &&
            spawnedByRunId !== null &&
            made.spawnedByRunId === spawnedByRunId
          ) {
            return { chat: made, brief: null, replayed: true };
          }
          if (
            spawnedByRunId !== null &&
            input.maxFromRun !== undefined &&
            Number(countFromRunStmt.get(spawnedByRunId)?.count) >= input.maxFromRun
          ) {
            throw new StudioInvalidInputError({
              entity: "chat",
              field: "spawnedByRunId",
              reason: "too_many_from_run",
            });
          }
          const readsChatId = input.readsChatId ?? null;
          if (readsChatId !== null) {
            requireLiveChat(readsChatId);
          }
          // An archived project's threads count as in no project, and take no new ones.
          const inheritedProjectId =
            parent.projectId !== null && args.isActiveProject(parent.projectId)
              ? parent.projectId
              : null;
          const chat = args.insertChatInTx(
            {
              ...input,
              projectId: input.projectId === undefined ? inheritedProjectId : input.projectId,
            },
            {
              parentChatId: parent.chatId,
              rootChatId: studioChatRootId(parent),
              createdBy: spawnedByRunId === null ? "user" : "agent",
              spawnedByRunId,
              access,
              readsChatId,
            },
          );
          args.takeOverStopInTx(parent.chatId, chat.chatId);
          if (input.startsFromParentCommit === true && chat.codebaseId !== null) {
            args.inheritPrivateFilesInTx(chat.chatId, parent.chatId, chat.codebaseId);
          }
          const brief =
            input.brief === undefined
              ? null
              : addThreadMessageInTx({
                  ...input.brief,
                  fromChatId: parent.chatId,
                  fromRunId: spawnedByRunId,
                  toChatId: chat.chatId,
                  kind: "brief",
                  createdAt: chat.createdAt,
                });
          return { chat, brief, replayed: false };
        });
      }),

    /** Moves a thread, with everything inside it, under another one or to the top (`null`). */
    reparentChat: (chatId: string, parentChatId: string | null): ReparentChatResult =>
      runOp("reparent_chat", () => {
        assertNonEmptyId("chat", "chatId", chatId);
        assertNullableId("chat", "parentChatId", parentChatId);
        return inStudioTransaction(db, () => {
          const chat = requireLiveChat(chatId);
          const move = (
            place: Pick<StudioChatPlace, "parentChatId" | "rootChatId">,
          ): ReparentChatResult => {
            if (chat.parentChatId === place.parentChatId) {
              return { chat, descendants: [], questionsForPerson: [] };
            }
            const questionsForPerson =
              chat.parentChatId === null
                ? []
                : args.handQuestionsToPersonInTx(chat.parentChatId, chatId);
            const keepTreeCount = args.keepTreeCountInTx(chatId);
            const placed = placeInTx(chatId, place);
            keepTreeCount();
            return { ...placed, questionsForPerson };
          };
          if (parentChatId === null) {
            return move({ parentChatId: null, rootChatId: null });
          }
          const parent = requireLiveChat(parentChatId);
          if (
            parentChatId === chatId ||
            ancestorsOf(parentChatId).some((above) => above.chatId === chatId)
          ) {
            refuseCycle();
          }
          return move({ parentChatId, rootChatId: studioChatRootId(parent) });
        });
      }),

    /** The threads directly inside one, settled ones too, oldest first. */
    listChatChildren: (chatId: string): ReadonlyArray<StudioChat> =>
      runOp("list_chat_children", () => decodeChats(listChildrenStmt.all(chatId))),

    /** The threads above one: its parent first, the top-level thread last. */
    listChatAncestors: (chatId: string): ReadonlyArray<StudioChat> =>
      runOp("list_chat_ancestors", () => ancestorsOf(chatId)),

    /** Every thread inside one at any depth, settled ones too, without itself, oldest first. */
    listChatDescendants: (chatId: string): ReadonlyArray<StudioChat> =>
      runOp("list_chat_descendants", () => decodeChats(listDescendantsStmt.all(chatId))),

    /**
     * The whole tree any of its threads is in: the top-level thread, then
     * the rest oldest first, settled ones too. Empty for an unknown thread.
     */
    listChatTree: (chatId: string): ReadonlyArray<StudioChat> =>
      runOp("list_chat_tree", () => decodeChats(listTreeStmt.all(chatId))),

    /**
     * How the threads inside each of these are doing (`StudioThreadCounts`),
     * in two queries however many are asked about. Any thread may be asked
     * about, not only top-level ones; an unknown one has no entry.
     */
    countThreadsInside: (chatIds: ReadonlyArray<string>): ReadonlyMap<string, StudioThreadCounts> =>
      runOp("count_threads_inside", () => {
        const threads = readThreads(chatIds);
        const counts = new Map<string, StudioThreadCounts>();
        for (const chatId of chatIds) {
          const thread = threads.get(chatId);
          if (thread !== undefined) counts.set(chatId, thread.inside);
        }
        return counts;
      }),

    /** Each of these threads' own status, with how the ones inside it are doing. */
    describeThreads: (chatIds: ReadonlyArray<string>): ReadonlyMap<string, StudioThreadSituation> =>
      runOp("describe_threads", () => {
        const threads = readThreads(chatIds);
        const situations = new Map<string, StudioThreadSituation>();
        for (const chatId of chatIds) {
          const thread = threads.get(chatId);
          if (thread === undefined) continue;
          const waitsForParent =
            thread.state === "waiting" &&
            !thread.needsApproval &&
            typeof selectOpenQuestionStmt.get(chatId)?.to_chat_id === "string";
          situations.set(chatId, {
            status: statusOf(thread, waitsForParent),
            inside: thread.inside,
          });
        }
        return situations;
      }),
  };
};
