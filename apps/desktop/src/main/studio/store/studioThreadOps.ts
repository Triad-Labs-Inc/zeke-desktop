import type {
  RunTarget,
  StudioChat,
  StudioChatAccess,
  StudioChatPlace,
  StudioRunStatus,
  StudioThreadCounts,
  StudioThreadMessage,
  StudioThreadSituation,
} from "@zeke/shared";
import {
  isTerminalRunStatus,
  studioChatRootId,
  topLevelStudioChatPlace,
} from "@zeke/shared/studioState";
import { studioThreadStatusOf } from "@zeke/shared/studioThreadProgress";
import type { DatabaseSync } from "node:sqlite";
import type { CreateChatInput } from "./studioChatOps.ts";
import {
  decodeChatRow,
  decodeRunRow,
  inStudioTransaction,
  nonTerminalRunSql,
  readTextColumn,
  requireRow,
  type SqlRow,
} from "./studioRows.ts";
import type { DueReportsScope } from "./studioReportOps.ts";
import { StudioInvalidInputError, StudioNotFoundError } from "./studioStoreErrors.ts";
import {
  assertGuard,
  assertNonEmptyId,
  assertNullableId,
  isStudioChatAccess,
} from "./studioValidation.ts";
import { type AddThreadMessageInput, isOpenQuestionSql } from "./studioThreadMessageOps.ts";
import type { ReadThreads } from "./studioThreadStates.ts";
import type { ThreadTalkRules } from "./studioThreadTalkOps.ts";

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

/** A main thread an agent starts, with no place in the tree of the thread that started it. */
export interface CreateSeparateChatInput extends CreateChatInput {
  readonly spawnedByRunId: string;
  readonly brief: Pick<AddThreadMessageInput, "id" | "body" | "payload">;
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

/** A thread as a move finds it, with what its runs at work or in the queue run on. */
export interface ThreadInMove {
  readonly chat: StudioChat;
  readonly unfinished: ReadonlyArray<RunTarget>;
}

export interface ThreadMove {
  /** The thread to move first, then every one inside it, settled ones too. */
  readonly threads: ReadonlyArray<ThreadInMove>;
  readonly parent: ThreadInMove;
  /** Every thread above that parent, the nearest first: each may have been given less since. */
  readonly aboveParent: ReadonlyArray<ThreadInMove>;
}

export interface ReparentChatResult extends PlacedChat {
  /** Why nothing moved, in the words `whyNot` gave. */
  readonly refused?: string;
  /** What it had asked its old parent and still waits to hear, now for the person to answer. */
  readonly questionsForPerson: ReadonlyArray<StudioThreadMessage>;
  /** What is due now: from a thread above that waited only for this one, and in its new place. */
  readonly reports: ReadonlyArray<StudioThreadMessage>;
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

const refuseCycle = (): never => {
  throw new StudioInvalidInputError({ entity: "chat", field: "parentChatId", reason: "cycle" });
};

const refuseStart = (reason: string): never => {
  throw new StudioInvalidInputError({ entity: "chat", field: "spawnedByRunId", reason });
};

export const makeThreadOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
  readonly readThreads: ReadThreads;
  readonly getChat: (chatId: string) => StudioChat | undefined;
  readonly isActiveProject: (projectId: string) => boolean;
  readonly insertChatInTx: (input: CreateChatInput, place: StudioChatPlace) => StudioChat;
  readonly runSummaryOf: (
    runId: string,
  ) => { readonly chatId: string; readonly status: StudioRunStatus } | undefined;
  readonly noteToldInTx: (
    toldId: string,
    threads: ReturnType<ReadThreads>,
    chatIds: ReadonlyArray<string>,
  ) => void;
  readonly addThreadMessageInTx: (input: AddThreadMessageInput) => StudioThreadMessage;
  readonly handQuestionsToPersonInTx: (
    askedChatId: string,
    fromChatId: string | null,
  ) => ReadonlyArray<StudioThreadMessage>;
  readonly placeInTx: ReturnType<typeof makeThreadTreeWrites>["placeInTx"];
  readonly keepTreeCountInTx: (chatId: string) => () => void;
  readonly takeOverStopInTx: (parentChatId: string, chatId: string) => void;
  readonly separateStartStateInTx: ThreadTalkRules["separateStartStateInTx"];
  readonly noteSeparateStartInTx: ThreadTalkRules["noteSeparateStartInTx"];
  readonly saveDueReportsInTx: (scope: DueReportsScope) => ReadonlyArray<StudioThreadMessage>;
  readonly takeHeldBackAlongInTx: (chatId: string, parentChatId: string) => void;
  readonly inheritPrivateFilesInTx: (
    toChatId: string,
    fromChatId: string,
    codebaseId: string,
  ) => void;
  /** Called right after a save that `onThreadLimitsChanged` is about (`StudioStore.ts`). */
  readonly onThreadLimitsChanged: () => void;
}) => {
  const { db, dbPath, runOp, readThreads, getChat, addThreadMessageInTx, placeInTx } = args;

  const countFromRunStmt = db.prepare(
    "SELECT count(*) AS count FROM chats WHERE spawned_by_run_id = ?",
  );
  const listChildrenStmt = db.prepare(
    `SELECT * FROM chats WHERE parent_chat_id = ? AND deleted_at IS NULL
      ORDER BY created_at ASC, chat_id ASC`,
  );
  const listSettledStartedStmt = db.prepare(
    `SELECT spawned_by_run_id AS run_id, chat_id FROM chats
      WHERE spawned_by_run_id IN (SELECT run_id FROM runs WHERE chat_id = ?)
        AND status = 'archived' AND deleted_at IS NULL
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
  const listProvidersAboveStmt = db.prepare(
    `WITH RECURSIVE above(chat_id) AS (
       SELECT parent_chat_id FROM chats WHERE chat_id = ?
       UNION
       SELECT c.parent_chat_id FROM above JOIN chats c ON c.chat_id = above.chat_id
     )
     SELECT json_extract(c.last_target_json, '$.provider') AS provider
       FROM above JOIN chats c ON c.chat_id = above.chat_id
     UNION
     SELECT json_extract(r.target_json, '$.provider')
       FROM above JOIN runs r ON r.chat_id = above.chat_id
      WHERE r.status IN (${nonTerminalRunSql})
         OR r.rowid = (SELECT max(newest.rowid) FROM runs newest WHERE newest.chat_id = r.chat_id)`,
  );
  const listUnfinishedRunsStmt = db.prepare(
    `SELECT * FROM runs
      WHERE status IN (${nonTerminalRunSql}) AND chat_id IN (SELECT value FROM json_each(?))`,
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
  const listStartersStmt = db.prepare(
    `SELECT c.chat_id, r.chat_id AS starter_id
       FROM chats c JOIN runs r ON r.run_id = c.spawned_by_run_id
      WHERE c.spawned_by_run_id IS NOT NULL AND c.parent_chat_id IS NULL
        AND c.deleted_at IS NULL`,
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

  const readMove = (
    chat: StudioChat,
    parent: StudioChat,
    aboveParent: ReadonlyArray<StudioChat>,
  ): ThreadMove => {
    const threads = [chat, ...decodeChats(listDescendantsStmt.all(chat.chatId))];
    const ids = JSON.stringify([...threads, parent, ...aboveParent].map((each) => each.chatId));
    const byChat = Map.groupBy(
      listUnfinishedRunsStmt.all(ids).map((row) => decodeRunRow(dbPath, row)),
      (run) => run.chatId,
    );
    const inMove = (each: StudioChat): ThreadInMove => ({
      chat: each,
      unfinished: (byChat.get(each.chatId) ?? []).map(({ target }) => target),
    });
    return {
      threads: threads.map(inMove),
      parent: inMove(parent),
      aboveParent: aboveParent.map(inMove),
    };
  };

  /** The thread this very run made under that ID before; refuses a run that may start no more. */
  const madeBefore = (
    input: Pick<CreateChildChatInput, "chatId" | "maxFromRun">,
    starter: StudioChat,
    spawnedByRunId: string,
  ): StudioChat | undefined => {
    const run = args.runSummaryOf(spawnedByRunId);
    if (run?.chatId !== starter.chatId) {
      throw new StudioNotFoundError({ entity: "run", id: spawnedByRunId });
    }
    const made = input.chatId === undefined ? undefined : getChat(input.chatId);
    if (made?.spawnedByRunId === spawnedByRunId) return made;
    // Stop has gone through its tree already, or the report that all of it is done: a thread
    // added now would escape the one and belie the other.
    if (run.status === "cancelling" || isTerminalRunStatus(run.status)) refuseStart("run_over");
    if (
      input.maxFromRun !== undefined &&
      Number(countFromRunStmt.get(spawnedByRunId)?.count) >= input.maxFromRun
    ) {
      refuseStart("too_many_from_run");
    }
    return undefined;
  };

  /** A new thread sits in its starter's project unless told otherwise. */
  const projectFor = (input: CreateChatInput, starter: StudioChat): string | null => {
    if (input.projectId !== undefined) return input.projectId;
    // An archived project's threads count as in no project, and take no new ones.
    return starter.projectId !== null && args.isActiveProject(starter.projectId)
      ? starter.projectId
      : null;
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
          const made =
            spawnedByRunId === null ? undefined : madeBefore(input, parent, spawnedByRunId);
          if (made !== undefined) return { chat: made, brief: null, replayed: true };
          const readsChatId = input.readsChatId ?? null;
          if (readsChatId !== null) {
            requireLiveChat(readsChatId);
          }
          const chat = args.insertChatInTx(
            { ...input, projectId: projectFor(input, parent) },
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

    /**
     * Starts a main thread for a run, with its brief. It leaves the tree whose
     * counts and Stop hold the run, so it counts among the separate threads that
     * go on together (`runsInGroup`) instead, and is refused once those are at
     * their limit (`group_full`) or the person stopped them (`talk_stopped`).
     */
    createSeparateChat: (input: CreateSeparateChatInput): CreateChildChatResult =>
      runOp("create_separate_chat", () => {
        assertNonEmptyId("chat", "spawnedByRunId", input.spawnedByRunId);
        return inStudioTransaction(db, () => {
          const { spawnedByRunId } = input;
          const starter = requireLiveChat(args.runSummaryOf(spawnedByRunId)?.chatId ?? "");
          const made = madeBefore(input, starter, spawnedByRunId);
          if (made !== undefined) return { chat: made, brief: null, replayed: true };
          const state = args.separateStartStateInTx(starter.chatId);
          if (state !== "open") refuseStart(state === "full" ? "group_full" : "talk_stopped");
          const chat = args.insertChatInTx(
            { ...input, projectId: projectFor(input, starter) },
            { ...topLevelStudioChatPlace, createdBy: "agent", spawnedByRunId },
          );
          args.noteSeparateStartInTx(starter.chatId, chat.chatId);
          const brief = addThreadMessageInTx({
            ...input.brief,
            fromChatId: starter.chatId,
            fromRunId: spawnedByRunId,
            toChatId: chat.chatId,
            kind: "brief",
            createdAt: chat.createdAt,
          });
          return { chat, brief, replayed: false };
        });
      }),

    /**
     * Moves a thread, with everything inside it, under another one or to the top (`null`).
     * `whyNot` is asked before one goes under another, in the same transaction: a run started or
     * an access raised in between would slip past an earlier look.
     */
    reparentChat: (
      chatId: string,
      parentChatId: string | null,
      whyNot: (move: ThreadMove) => string | null = () => null,
    ): ReparentChatResult =>
      runOp("reparent_chat", () => {
        assertNonEmptyId("chat", "chatId", chatId);
        assertNullableId("chat", "parentChatId", parentChatId);
        let isMoved = false;
        const result = inStudioTransaction(db, () => {
          const chat = requireLiveChat(chatId);
          const move = (
            place: Pick<StudioChatPlace, "parentChatId" | "rootChatId">,
          ): ReparentChatResult => {
            if (chat.parentChatId === place.parentChatId) {
              return { chat, descendants: [], questionsForPerson: [], reports: [] };
            }
            const questionsForPerson =
              chat.parentChatId === null
                ? []
                : args.handQuestionsToPersonInTx(chat.parentChatId, chatId);
            const keepTreeCount = args.keepTreeCountInTx(chatId);
            const placed = placeInTx(chatId, place);
            isMoved = true;
            keepTreeCount();
            if (place.parentChatId !== null) {
              args.takeHeldBackAlongInTx(chatId, place.parentChatId);
              for (const each of [placed.chat, ...placed.descendants]) {
                args.takeOverStopInTx(place.parentChatId, each.chatId);
              }
            }
            const trees = [...new Set([studioChatRootId(chat), studioChatRootId(placed.chat)])];
            const reports = trees.flatMap((treeOf) => args.saveDueReportsInTx({ treeOf }));
            return { ...placed, questionsForPerson, reports };
          };
          if (parentChatId === null) {
            return move({ parentChatId: null, rootChatId: null });
          }
          const parent = requireLiveChat(parentChatId);
          const aboveParent = ancestorsOf(parentChatId);
          if (parentChatId === chatId || aboveParent.some((above) => above.chatId === chatId)) {
            refuseCycle();
          }
          const refused = whyNot(readMove(chat, parent, aboveParent));
          return refused === null
            ? move({ parentChatId, rootChatId: studioChatRootId(parent) })
            : { chat, descendants: [], questionsForPerson: [], reports: [], refused };
        });
        if (isMoved) args.onThreadLimitsChanged();
        return result;
      }),

    /** For each main thread an agent started: the thread whose agent did, while that is there. */
    listSeparateStarters: (): ReadonlyMap<string, string> =>
      runOp(
        "list_separate_starters",
        () =>
          new Map(
            listStartersStmt
              .all()
              .map((row) => [
                readTextColumn(dbPath, row.chat_id, "corrupt_chat_id"),
                readTextColumn(dbPath, row.starter_id, "corrupt_chat_id"),
              ]),
          ),
      ),

    /** The threads directly inside one, settled ones too, oldest first. */
    listChatChildren: (chatId: string): ReadonlyArray<StudioChat> =>
      runOp("list_chat_children", () => decodeChats(listChildrenStmt.all(chatId))),

    /** The settled threads that a thread's runs started, by run, oldest first. */
    listSettledThreadsStartedIn: (
      chatId: string,
    ): Readonly<Record<string, ReadonlyArray<string>>> =>
      runOp("list_settled_threads_started_in", () => {
        const byRun: Record<string, Array<string>> = {};
        for (const row of listSettledStartedStmt.all(chatId)) {
          const runId = readTextColumn(dbPath, row.run_id, "corrupt_run_id");
          (byRun[runId] ??= []).push(readTextColumn(dbPath, row.chat_id, "corrupt_chat_id"));
        }
        return byRun;
      }),

    /** The threads above one: its parent first, the top-level thread last. */
    listChatAncestors: (chatId: string): ReadonlyArray<StudioChat> =>
      runOp("list_chat_ancestors", () => ancestorsOf(chatId)),

    /** What the threads above one run on now: at work, last, and as chosen for the next message. */
    listProvidersAbove: (chatId: string): ReadonlySet<unknown> =>
      runOp(
        "list_providers_above",
        () =>
          new Set(
            listProvidersAboveStmt
              .all(chatId)
              .flatMap(({ provider }) => (provider === null ? [] : [provider])),
          ),
      ),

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

    /**
     * Each of these threads' own status, with how the ones inside it are doing. `tells` is the
     * thread whose agent is given them, and so may wait for those inside it that are not done.
     */
    describeThreads: (
      chatIds: ReadonlyArray<string>,
      options?: { readonly tells: string },
    ): ReadonlyMap<string, StudioThreadSituation> => {
      const describe = () => {
        const threads = readThreads(chatIds);
        const situations = new Map<string, StudioThreadSituation>();
        for (const chatId of chatIds) {
          const thread = threads.get(chatId);
          if (thread === undefined) continue;
          const waitsForParent =
            thread.state === "waiting" &&
            !thread.needsApproval &&
            !thread.isHeldByStop &&
            typeof selectOpenQuestionStmt.get(chatId)?.to_chat_id === "string";
          situations.set(chatId, {
            status: studioThreadStatusOf({
              state: thread.state,
              lastRunStatus: thread.lastRunStatus,
              openInside: thread.inside.open,
              waitsForParent,
              waitsForLimit: thread.waitsForLimit,
            }),
            inside: thread.inside,
          });
        }
        if (options !== undefined) args.noteToldInTx(options.tells, threads, chatIds);
        return situations;
      };
      return runOp("describe_threads", () =>
        options === undefined ? describe() : inStudioTransaction(db, describe),
      );
    },
  };
};
