import {
  isStudioPermissionMode,
  type StudioPermissionMode,
  type StudioThreadMessage,
} from "@zeke/shared";
import { isTerminalRunStatus, studioUserStopErrorCode } from "@zeke/shared/studioState";
import {
  mayStudioThreadReach,
  type StudioPausedTalk,
  type StudioTalkDecision,
  type StudioTalkThread,
  studioTalkLimits,
  type StudioThreadReach,
  studioThreadReach,
} from "@zeke/shared/studioThreadTalks";
import type { DatabaseSync } from "node:sqlite";
import {
  decodeChatRow,
  decodeRunRow,
  decodeThreadMessageRow,
  inStudioTransaction,
  nonTerminalRunSql,
  readNullableTextColumn,
  readTextColumn,
  requireRow,
  type SqlRow,
} from "./studioRows.ts";
import { StudioInvalidInputError, StudioNotFoundError } from "./studioStoreErrors.ts";
import { type AddThreadMessageInput, waitsForRunSql } from "./studioThreadMessageOps.ts";
import { assertNonEmptyId } from "./studioValidation.ts";

/**
 * Agents telling each other things: who may tell whom, and for how long
 * without the person. The messages are rows of the mailbox
 * (`studioThreadMessageOps.ts`).
 *
 * Nothing else keeps threads from waking each other for ever, so two things
 * are counted, and saved as numbers, since the person last took part:
 *
 * - `thread_talks`: from how many runs each of two threads wrote to the other.
 *   Each direction counts alone, or a circle of threads, where nobody answers
 *   whom they heard from, would never end.
 * - `thread_wakes`: how many runs of a thread the others started, once they began. Summed over a
 *   tree, and over separate threads that write to each other, it ends what many
 *   pairs keep up together.
 *
 * A thread an agent starts outside its tree is linked with it from the start and counts as such
 * a run, or a tree at its limit could go on in new ones.
 *
 * Only the person's own word takes these numbers down (`personSpokeInTx`).
 * Deleting or moving a thread hands its share on. Stop is a fact of its own, noted on
 * every thread it was for. A tree's holds until the person writes in that thread or one
 * above it, since they speak to a thread and what is under it; that of separate threads
 * until they write in that very one, and a pair's in either. Letting others go on never
 * lifts it. In one tree a Stop of separate threads says nothing, so two it was for that come
 * to be in one are noted as a stopped pair (`keepTreeCountInTx`).
 *
 * `is_tree_stopped` holds two bits, which lift by a tree's rule. `talkStop` is the one above,
 * of a tree, and ends messages. `workStop` says the person stopped the thread itself, in
 * whichever way. Either keeps reports from starting it (`isHeldByStopSql`), and a thread started
 * under a stopped one takes over both. A thread its parent's agent stopped has neither.
 */
const talkStop = 1;
const workStop = 2;

/** `thread_talks.is_linked`, two bits: they wrote to each other, or go on in the place of two that did. */
const linkedByTalk = 1;
/**
 * The newer one was started from the tree of the other, and that still counts as a run of it. It
 * counts once, though both the thread that started it and its main one are linked with it so.
 */
const linkedByStart = 2;

/** `is_group_stopped`, the smaller one kept: the person said Stop to this very thread. */
const ownGroupStop = 1;
/** A main thread took it over from one it had, or gave up. */
const takenGroupStop = 3;

export interface SendThreadMessageInput extends Pick<AddThreadMessageInput, "body" | "payload"> {
  /** The same for every try of one call: it is saved once. */
  readonly id: string;
  /** The run that sends; what it may do at most is read from it. */
  readonly fromRunId: string;
  readonly toChatId: string;
  readonly inReplyTo: string | null;
}

export type SendThreadMessageResult =
  | { readonly kind: "sent"; readonly message: StudioThreadMessage }
  /** An earlier try saved it; nothing changed. */
  | { readonly kind: "sent_before"; readonly message: StudioThreadMessage }
  | {
      readonly kind:
        | "run_ended"
        | "receiver_settled"
        | "too_many_in_run"
        | "too_many_waiting"
        | "too_many_paused"
        /** The person said they should not go on, and has not spoken there since. */
        | "talk_stopped";
    };

export interface DecideTalkInput {
  readonly kind: StudioPausedTalk["kind"];
  /** Every thread the person was shown as asking (`StudioPausedTalk.threads`), a tree's own first. */
  readonly chatIds: ReadonlyArray<string>;
  readonly decision: StudioTalkDecision;
}

export interface RefusedThreadMessages {
  readonly refused: ReadonlyArray<StudioThreadMessage>;
  /** What refused answers were to, now for the person. */
  readonly questionsForPerson: ReadonlyArray<StudioThreadMessage>;
}

/** A turn that was for something the person typed (`listTypedMessages`). */
export interface StudioTypedMessageRun {
  readonly runId: string;
  readonly hasBegun: boolean;
}

interface Pair {
  readonly from: string;
  readonly to: string;
}

/**
 * Whether one thread may tell another something now. `paused`: these two went
 * on for long enough. `full`: their tree, or the threads linked with them, did.
 */
export type ThreadTalkState = "open" | "paused" | "full" | "stopped";

/**
 * Whether the person's Stop keeps what waits for the thread in `chatId` from starting it, until
 * they go on there or above it. More work may start it, and so may its brief once only the tree's
 * messages are stopped and not its work; its run then takes the rest along. Where messages are
 * stopped, one from a thread deleted since is still there, and starts nothing either.
 */
export const isHeldByStopSql = (chatId: string): string => `COALESCE((
  SELECT w.is_tree_stopped <> 0 AND NOT EXISTS (
    SELECT 1 FROM thread_messages starts
     WHERE starts.to_chat_id = w.chat_id AND ${waitsForRunSql}
       AND (starts.from_label = ''
         OR (starts.kind = 'message' AND NOT w.is_tree_stopped & ${talkStop})
         OR (starts.kind = 'brief' AND NOT w.is_tree_stopped & ${workStop}))
  ) FROM thread_wakes w WHERE w.chat_id = ${chatId}
), 0)`;

const isPausedSql = "state = 'pending' AND state_reason = 'paused'";
/**
 * Whether the thread that sent message `alias` waits for the person's word on it. Not once it
 * reported since: that is not taken back, and no other would follow.
 */
export const holdsUpSenderSql = (alias: string): string => `(
  ${alias}.state = 'pending' AND ${alias}.state_reason = 'paused'
  AND NOT EXISTS (
    SELECT 1 FROM thread_messages told
     WHERE told.from_chat_id = ${alias}.from_chat_id AND told.kind = 'report'
       AND told.rowid > ${alias}.rowid
  )
)`;
const pairSql =
  "((from_chat_id = ?1 AND to_chat_id = ?2) OR (from_chat_id = ?2 AND to_chat_id = ?1))";
const treeSql = "(SELECT ?1 UNION ALL SELECT chat_id FROM chats WHERE root_chat_id = ?1)";
const idsSql = "(SELECT value FROM json_each(?1))";
const rootSql = (chatId: string): string =>
  `(SELECT COALESCE(root_chat_id, chat_id) FROM chats WHERE chat_id = ${chatId})`;

const idsOf = (rows: ReadonlyArray<SqlRow>): string => JSON.stringify(rows.map(({ id }) => id));
const sorted = (one: string, other: string): readonly [string, string] =>
  one < other ? [one, other] : [other, one];

const isReach = (value: unknown): value is StudioThreadReach =>
  value === "read_only" || isStudioPermissionMode(value);

/** What other mailbox operations ask and note, in their own transactions. */
export const makeThreadTalkRules = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
}) => {
  const { db, dbPath } = args;
  const selectRootStmt = db.prepare(
    "SELECT COALESCE(root_chat_id, chat_id) AS root FROM chats WHERE chat_id = ?",
  );
  const listTreeStmt = db.prepare(`SELECT chat_id FROM chats WHERE chat_id IN ${treeSql}`);
  const selectReaderStmt = db.prepare(
    `SELECT c.access, json_extract(r.target_json, '$.options.permissionMode') AS mode
       FROM runs r JOIN chats c ON c.chat_id = r.chat_id
      WHERE r.run_id = ?`,
  );
  const noteAwaitedStmt = db.prepare(
    `UPDATE thread_messages
        SET payload_json = json_patch(COALESCE(payload_json, '{}'), json_object('awaitedBy', ?2))
      WHERE from_chat_id = ?1 AND kind = 'report'
        AND ?2 = (SELECT parent_chat_id FROM chats WHERE chat_id = ?1)`,
  );
  const setReachStmt = db.prepare("UPDATE thread_messages SET sent_reach = ? WHERE id = ?");

  const selectTalkStmt = db.prepare(
    "SELECT * FROM thread_talks WHERE low_chat_id = ? AND high_chat_id = ?",
  );
  // `?3` is whether the lower ID sends, `?4` its run, `?5` whether the two are in separate trees.
  const countTalkStmt = db.prepare(
    `INSERT INTO thread_talks AS t
       (low_chat_id, high_chat_id, low_runs, high_runs, low_run_id, high_run_id, is_linked)
     VALUES (?1, ?2, ?3, 1 - ?3, iif(?3, ?4, NULL), iif(?3, NULL, ?4), ?5)
     ON CONFLICT (low_chat_id, high_chat_id) DO UPDATE SET
       low_runs = t.low_runs + (?3 AND t.low_run_id IS NOT ?4),
       high_runs = t.high_runs + (NOT ?3 AND t.high_run_id IS NOT ?4),
       low_run_id = iif(?3, ?4, t.low_run_id),
       high_run_id = iif(?3, t.high_run_id, ?4),
       is_linked = t.is_linked | iif(?5, ${linkedByTalk}, 0)`,
  );
  const setTalkStateStmt = db.prepare(
    "UPDATE thread_talks SET state = ?3 WHERE low_chat_id = ?1 AND high_chat_id = ?2",
  );
  const stopPairStmt = db.prepare(
    `INSERT INTO thread_talks (low_chat_id, high_chat_id, state) VALUES (?, ?, 'stopped')
     ON CONFLICT (low_chat_id, high_chat_id) DO UPDATE SET state = 'stopped'`,
  );
  const freshSql =
    "low_runs = 0, high_runs = 0, low_run_id = NULL, high_run_id = NULL, state = 'open'";
  const resetTalksOfStmt = db.prepare(
    `UPDATE thread_talks SET ${freshSql} WHERE low_chat_id = ?1 OR high_chat_id = ?1`,
  );
  const resetTalkStmt = db.prepare(
    `UPDATE thread_talks SET ${freshSql} WHERE low_chat_id = ? AND high_chat_id = ?`,
  );
  const resetTalksInTreeStmt = db.prepare(
    `UPDATE thread_talks SET ${freshSql}
      WHERE low_chat_id IN ${treeSql} AND high_chat_id IN ${treeSql} AND state <> 'stopped'`,
  );
  // Two of one tree ask for themselves, or with their tree.
  const resetTalksAmongStmt = db.prepare(
    `UPDATE thread_talks SET ${freshSql}
      WHERE low_chat_id IN ${idsSql} AND high_chat_id IN ${idsSql} AND state <> 'stopped'
        AND ${rootSql("low_chat_id")} <> ${rootSql("high_chat_id")}`,
  );
  const unlinkStmt = db.prepare(
    `UPDATE thread_talks SET is_linked = 0
      WHERE low_chat_id IN ${idsSql} AND high_chat_id IN ${idsSql} AND is_linked <> 0`,
  );
  const linkStmt = db.prepare(
    `INSERT INTO thread_talks (low_chat_id, high_chat_id, is_linked) VALUES (?, ?, ${linkedByTalk})
     ON CONFLICT (low_chat_id, high_chat_id) DO UPDATE SET is_linked = is_linked | ${linkedByTalk}`,
  );
  const linkStartStmt = db.prepare(
    `INSERT INTO thread_talks (low_chat_id, high_chat_id, is_linked)
     VALUES (?, ?, ${linkedByStart})
     ON CONFLICT (low_chat_id, high_chat_id) DO UPDATE SET is_linked = is_linked | ${linkedByStart}`,
  );
  // The one that was started is the newer of the two.
  const startsSql = (from: "low" | "high", started: "low" | "high"): string =>
    `SELECT s.chat_id FROM chats f CROSS JOIN thread_talks t ON t.${from}_chat_id = f.chat_id
       CROSS JOIN chats s ON s.chat_id = t.${started}_chat_id
      WHERE f.chat_id IN ${treeSql} AND t.is_linked & ${linkedByStart} AND s.rowid > f.rowid`;
  const listStartsStmt = db.prepare(
    `${startsSql("low", "high")} UNION ${startsSql("high", "low")}`,
  );
  /** The links of `started` with those it was started from, not with what it started itself. */
  const linksOfStartSql = (started: string, others = ""): string =>
    `is_linked & ${linkedByStart} AND (${(["low", "high"] as const)
      .map((side) => {
        const from = `${side === "low" ? "high" : "low"}_chat_id`;
        return `(${side}_chat_id = ${started} ${others === "" ? "" : `AND ${from} IN ${others}`}
          AND (SELECT f.rowid < s.rowid FROM chats f, chats s
                WHERE f.chat_id = ${from} AND s.chat_id = ${started}))`;
      })
      .join(" OR ")})`;
  const unlinkStartStmt = db.prepare(
    `UPDATE thread_talks SET is_linked = is_linked & ~${linkedByStart}
      WHERE ${linksOfStartSql("?2", treeSql)}`,
  );
  /** Once it is given back it is so for all it was started from. They stay in one group. */
  const settleStartStmt = db.prepare(
    `UPDATE thread_talks SET is_linked = (is_linked & ~${linkedByStart}) | ${linkedByTalk}
      WHERE ${linksOfStartSql("?1")}`,
  );
  const asksInGroupStmt = db.prepare(
    `SELECT 1 FROM thread_messages
      WHERE ${isPausedSql} AND from_chat_id IN ${idsSql} AND to_chat_id IN ${idsSql}
        AND ${rootSql("from_chat_id")} <> ${rootSql("to_chat_id")}
      LIMIT 1`,
  );
  const forgetStartStmt = db.prepare(
    "UPDATE thread_wakes SET outside_runs = max(0, outside_runs - 1) WHERE chat_id = ?",
  );
  const listLinkedStmt = db.prepare(
    `SELECT high_chat_id AS chat_id FROM thread_talks WHERE low_chat_id = ?1 AND is_linked <> 0
     UNION
     SELECT low_chat_id FROM thread_talks WHERE high_chat_id = ?1 AND is_linked <> 0`,
  );

  const selectWakesStmt = db.prepare("SELECT * FROM thread_wakes WHERE chat_id = ?");
  const sumTreeStmt = db.prepare(
    `SELECT COALESCE(SUM(runs), 0) AS runs FROM thread_wakes WHERE chat_id IN ${treeSql}`,
  );
  const sumGroupStmt = db.prepare(
    `SELECT COALESCE(SUM(outside_runs), 0) AS runs FROM thread_wakes WHERE chat_id IN ${idsSql}`,
  );
  const sumRunsStmt = db.prepare(
    `SELECT COALESCE(SUM(runs), 0) AS runs FROM thread_wakes WHERE chat_id IN ${idsSql}`,
  );
  const listChildrenStmt = db.prepare("SELECT chat_id FROM chats WHERE parent_chat_id = ?");
  const addWakesStmt = db.prepare(
    `INSERT INTO thread_wakes AS w (chat_id, runs, outside_runs) VALUES (?, ?, ?)
     ON CONFLICT (chat_id) DO UPDATE SET
       runs = w.runs + excluded.runs, outside_runs = w.outside_runs + excluded.outside_runs`,
  );
  const takeBackWakeStmt = db.prepare(
    `UPDATE thread_wakes SET runs = max(0, runs - 1), outside_runs = max(0, outside_runs - ?)
      WHERE chat_id = ?`,
  );
  // A brief from outside is not looked for: starting the thread counted it (`noteSeparateStartInTx`).
  const selectWakeRunStmt = db.prepare(
    `SELECT r.origin, r.chat_id,
            EXISTS (
              SELECT 1 FROM thread_messages m JOIN chats f ON f.chat_id = m.from_chat_id
               WHERE m.delivered_run_id = r.run_id AND m.kind <> 'brief'
                 AND COALESCE(f.root_chat_id, f.chat_id) <> COALESCE(c.root_chat_id, c.chat_id)
            ) AS is_from_outside
       FROM runs r JOIN chats c ON c.chat_id = r.chat_id
      WHERE r.run_id = ?`,
  );
  // Runs about to begin, and whether another tree's words wait for them. They count as begun
  // until they do or don't, or several at once would go past a limit together.
  const listQueuedWakesStmt = db.prepare(
    `SELECT r.chat_id, COALESCE(c.root_chat_id, c.chat_id) AS root,
            EXISTS (
              SELECT 1 FROM thread_messages m JOIN chats f ON f.chat_id = m.from_chat_id
               WHERE m.to_chat_id = r.chat_id AND m.kind <> 'brief'
                 AND ((m.state = 'pending' AND m.state_reason IS NULL)
                   OR m.delivered_run_id = r.run_id)
                 AND COALESCE(f.root_chat_id, f.chat_id) <> COALESCE(c.root_chat_id, c.chat_id)
            ) AS is_from_outside
       FROM runs r JOIN chats c ON c.chat_id = r.chat_id
      WHERE r.status IN (${nonTerminalRunSql}) AND r.origin = 'delegation'
        AND r.started_at IS NULL`,
  );
  /** Takes `?2` off what these threads counted together: from one after another, as far as each has. */
  const takeOffSql = (column: "runs" | "outside_runs"): string =>
    `UPDATE thread_wakes AS w SET ${column} = w.${column} - min(w.${column}, max(0, ?2 - before))
       FROM (
         SELECT chat_id AS id, SUM(${column}) OVER (ORDER BY chat_id) - ${column} AS before
           FROM thread_wakes WHERE chat_id IN ${idsSql}
       )
      WHERE id = w.chat_id`;
  const takeOffTreeStmt = db.prepare(takeOffSql("runs"));
  const takeOffGroupStmt = db.prepare(takeOffSql("outside_runs"));
  const resetTreeStmt = db.prepare(`UPDATE thread_wakes SET runs = 0 WHERE chat_id IN ${treeSql}`);
  const resetGroupStmt = db.prepare(
    `UPDATE thread_wakes SET outside_runs = 0 WHERE chat_id IN ${idsSql}`,
  );
  const liftTreeStopStmt = db.prepare(
    `WITH RECURSIVE inside(chat_id) AS (
       SELECT ?1
       UNION
       SELECT c.chat_id FROM inside JOIN chats c ON c.parent_chat_id = inside.chat_id
     )
     UPDATE thread_wakes SET is_tree_stopped = is_tree_stopped & ~?2
      WHERE is_tree_stopped & ?2 AND chat_id IN (SELECT chat_id FROM inside)`,
  );
  const liftGroupStopStmt = db.prepare(
    "UPDATE thread_wakes SET is_group_stopped = 0 WHERE chat_id = ?",
  );
  const selectHeldByStopStmt = db.prepare(`SELECT ${isHeldByStopSql("?1")} AS is_held`);
  const selectNotStoppedInTreeStmt = db.prepare(
    `SELECT 1 FROM chats c LEFT JOIN thread_wakes w ON w.chat_id = c.chat_id
      WHERE c.chat_id IN ${treeSql} AND c.deleted_at IS NULL
        AND NOT COALESCE(w.is_tree_stopped & ${talkStop}, 0)
      LIMIT 1`,
  );
  const stopStmt = db.prepare(
    `INSERT INTO thread_wakes AS w (chat_id, is_tree_stopped, is_group_stopped) VALUES (?, ?, ?)
     ON CONFLICT (chat_id) DO UPDATE SET
       is_tree_stopped = w.is_tree_stopped | excluded.is_tree_stopped,
       is_group_stopped = CASE WHEN 0 IN (w.is_group_stopped, excluded.is_group_stopped)
         THEN max(w.is_group_stopped, excluded.is_group_stopped)
         ELSE min(w.is_group_stopped, excluded.is_group_stopped) END`,
  );

  const idIn = (row: SqlRow, column = "chat_id"): string =>
    readTextColumn(dbPath, row[column], "corrupt_thread_message_chat");

  const findRoot = (chatId: string): string | undefined => {
    const row = selectRootStmt.get(chatId);
    return row === undefined ? undefined : idIn(row, "root");
  };
  const rootOf = (chatId: string): string => {
    const root = findRoot(chatId);
    if (root === undefined) throw new StudioNotFoundError({ entity: "chat", id: chatId });
    return root;
  };
  const isOneTree = ({ from, to }: Pair): boolean => rootOf(from) === rootOf(to);
  const treeOf = (root: string): ReadonlyArray<string> =>
    listTreeStmt.all(root).map((row) => idIn(row));

  const isToldItself = (chatId: string): boolean => groupStopOf(chatId) === ownGroupStop;
  /** After threads came into a tree: Stop still holds between each two that it was for. */
  const keepStoppedApartInTx = (root: string, came: ReadonlyArray<string>): void => {
    const stopped = came.filter(isToldItself);
    if (stopped.length === 0) return;
    const others = treeOf(root).filter((each) => !came.includes(each) && isToldItself(each));
    for (const one of stopped) {
      for (const other of others) stopPairStmt.run(...sorted(one, other));
    }
  };

  /** The separate threads these wrote to or heard from since the person took part, themselves included. */
  const groupOf = (...chatIds: ReadonlyArray<string>): ReadonlyArray<string> =>
    groupBut(undefined, ...chatIds);
  const groupBut = (
    but: string | undefined,
    ...chatIds: ReadonlyArray<string>
  ): ReadonlyArray<string> => {
    const group = new Set(chatIds);
    for (const chatId of group) {
      for (const linked of listLinkedStmt.all(chatId).map((row) => idIn(row))) {
        if (linked !== but) group.add(linked);
      }
    }
    return [...group];
  };

  const runsInTree = (root: string): number =>
    Number(sumTreeStmt.get(root)?.runs) +
    listQueuedWakesStmt.all().filter((row) => row.root === root).length;
  const isTreeFull = (root: string): boolean => runsInTree(root) >= studioTalkLimits.runsInTree;
  const runsInGroup = (group: ReadonlyArray<string>): number =>
    Number(sumGroupStmt.get(JSON.stringify(group))?.runs) +
    listQueuedWakesStmt
      .all()
      .filter((row) => row.is_from_outside === 1 && group.includes(idIn(row))).length;
  const isGroupFull = (group: ReadonlyArray<string>): boolean =>
    runsInGroup(group) >= studioTalkLimits.runsInGroup;
  const groupStopOf = (chatId: string): number =>
    Number(selectWakesStmt.get(chatId)?.is_group_stopped ?? 0);
  const isStopped = (chatId: string, what: "tree" | "group"): boolean =>
    what === "group"
      ? groupStopOf(chatId) !== 0
      : (Number(selectWakesStmt.get(chatId)?.is_tree_stopped ?? 0) & talkStop) !== 0;
  const isHeldByStop = (chatId: string): boolean => selectHeldByStopStmt.get(chatId)?.is_held === 1;
  /** Whether the person's Stop still holds for every thread of a tree. */
  const isTreeStopped = (root: string): boolean =>
    selectNotStoppedInTreeStmt.get(root) === undefined;

  /** Whether a message between two threads would start a run past what its tree or group may. */
  const isFull = (pair: Pair): boolean =>
    isTreeFull(rootOf(pair.to)) || (!isOneTree(pair) && isGroupFull(groupOf(pair.from, pair.to)));

  const talkOf = ({ from, to }: Pair): SqlRow | undefined =>
    selectTalkStmt.get(...sorted(from, to));

  /**
   * Whether the person said Stop to what would reach `to`: it goes by the thread
   * that would be woken, whoever writes, since only their word there opens it.
   */
  const isStoppedFor = (pair: Pair): boolean =>
    talkOf(pair)?.state === "stopped" ||
    isStopped(pair.to, "tree") ||
    (!isOneTree(pair) && isStopped(pair.to, "group"));

  /**
   * The start of a thread counts no more. The tree whose person spoke has nothing left to do with
   * it unless they wrote to each other; any other it was started from stays in its group.
   */
  const settleStartInTx = (root: string, started: string): void => {
    unlinkStartStmt.run(root, started);
    settleStartStmt.run(started);
  };
  /** The main thread `but` is left as it is, with those that only it links to this one. */
  const resetGroupInTx = (chatId: string, withTalks: boolean, but?: string): void => {
    const members = groupBut(but, chatId);
    const group = JSON.stringify(members);
    resetGroupStmt.run(group);
    unlinkStmt.run(group);
    if (but !== undefined) for (const member of members) settleStartInTx(but, member);
    if (withTalks) resetTalksAmongStmt.run(group);
  };
  /**
   * What the threads of a tree started outside it counts from new, wherever that is now. Not while
   * others there wait to go on: the room it makes is theirs too, and the person said nothing to them.
   */
  const forgetStartsInTx = (root: string): void => {
    if (asksInGroupStmt.get(JSON.stringify(groupOf(root))) !== undefined) return;
    for (const row of listStartsStmt.all(root)) {
      forgetStartStmt.run(idIn(row));
      settleStartInTx(root, idIn(row));
    }
  };
  const resetTreeInTx = (root: string): void => {
    resetTreeStmt.run(root);
    resetTalksInTreeStmt.run(root);
  };

  return {
    rootOf,
    isOneTree,
    treeOf,
    groupOf,
    isTreeFull,
    isGroupFull,
    isStopped,
    isHeldByStop,
    isTreeStopped,
    isFull,
    isStoppedFor,
    /** Two separate threads with something paused between them belong to one group. */
    linkInTx: ({ from, to }: Pair): void => {
      if (!isOneTree({ from, to })) linkStmt.run(...sorted(from, to));
    },
    resetGroupInTx,
    resetTreeInTx,
    /**
     * Two threads count from new. Where their trees or group have fewer runs left than the two
     * may now start there, only what is missing is made up for: the person said nothing of the
     * others, who share those runs. A tree that is full already asks for itself.
     */
    resetTalkInTx: (pair: Pair): void => {
      resetTalkStmt.run(...sorted(pair.from, pair.to));
      const { rounds, roundsInTree } = studioTalkLimits;
      const isInTree = isOneTree(pair);
      // Each round starts a run of the one written to, which counts in the tree that one is in.
      const more = isInTree ? 2 * roundsInTree : rounds;
      for (const root of new Set([rootOf(pair.from), rootOf(pair.to)])) {
        const missing = runsInTree(root) + more - studioTalkLimits.runsInTree;
        if (!isTreeFull(root) && missing > 0) {
          takeOffTreeStmt.run(JSON.stringify(treeOf(root)), missing);
        }
      }
      if (isInTree) return;
      const group = groupOf(pair.from, pair.to);
      const missing = runsInGroup(group) + 2 * rounds - studioTalkLimits.runsInGroup;
      if (missing > 0) takeOffGroupStmt.run(JSON.stringify(group), missing);
    },
    setTalkStateInTx: ({ from, to }: Pair, state: "paused" | "stopped"): void => {
      setTalkStateStmt.run(...sorted(from, to), state);
    },
    isTalkPaused: (pair: Pair): boolean => talkOf(pair)?.state === "paused",
    stopInTx: (chatIds: ReadonlyArray<string>, what: "tree" | "group"): void => {
      for (const chatId of chatIds) {
        stopStmt.run(
          chatId,
          what === "tree" ? talkStop | workStop : workStop,
          what === "group" ? ownGroupStop : 0,
        );
      }
    },
    /** The person stopped what these threads were at. */
    noteWorkStoppedInTx: (chatIds: ReadonlyArray<string>): void => {
      for (const chatId of chatIds) stopStmt.run(chatId, workStop, 0);
    },

    /**
     * The one rule for messages, questions and answers alike. `runId` is the
     * run that would send: what it sent before counts once.
     */
    talkStateInTx: (pair: Pair, runId: string): ThreadTalkState => {
      if (isStoppedFor(pair)) return "stopped";
      if (isFull(pair)) return "full";
      const talk = talkOf(pair);
      const isInTree = isOneTree(pair);
      const side = pair.from < pair.to ? "low" : "high";
      const before =
        Number(talk?.[`${side}_runs`] ?? 0) - (talk?.[`${side}_run_id`] === runId ? 1 : 0);
      const { rounds, roundsInTree } = studioTalkLimits;
      return talk?.state === "paused" || before >= (isInTree ? roundsInTree : rounds)
        ? "paused"
        : "open";
    },

    /**
     * Whether a run in `from` may start a thread outside its tree. It goes by the
     * tree's main thread as well, or every thread in a tree could start as many.
     */
    separateStartStateInTx: (from: string): "open" | "full" | "stopped" => {
      const root = rootOf(from);
      if (isStopped(from, "tree") || isStopped(root, "group") || isStopped(from, "group")) {
        return "stopped";
      }
      return isTreeFull(root) || isGroupFull(groupOf(from, root)) ? "full" : "open";
    },
    /** Counts the thread at once, though its first run may only come later, and joins it to those. */
    noteSeparateStartInTx: (from: string, started: string): void => {
      for (const chatId of new Set([from, rootOf(from)])) {
        linkStartStmt.run(...sorted(chatId, started));
      }
      addWakesStmt.run(started, 0, 1);
    },

    /** Notes what a message just saved says about its two threads and its sender's run. */
    noteMessageInTx: (
      message: Pick<StudioThreadMessage, "id" | "fromChatId" | "fromRunId" | "toChatId" | "kind">,
    ): void => {
      const { id, fromChatId, fromRunId, toChatId, kind } = message;
      if (fromChatId === null || fromRunId === null || toChatId === null) return;
      setReachStmt.run(reachOfRun(fromRunId), id);
      // A brief starts a thread and a report ends its turn; the runs they start count (`noteRunStartedInTx`).
      if (kind === "brief" || kind === "report") return;
      const isLow = fromChatId < toChatId ? 1 : 0;
      const isLinked = isOneTree({ from: fromChatId, to: toChatId }) ? 0 : 1;
      countTalkStmt.run(...sorted(fromChatId, toChatId), isLow, fromRunId, isLinked);
    },

    /**
     * `from` may take it from now on that the thread `to`, when that is directly under it, is at
     * work or about to be: it was told so, or gave it more. So what that thread reported is not
     * its last word (`studioReportOps.ts`). Call it in the transaction that makes it so, or the
     * work could be over in between and nobody hear of it.
     */
    noteAwaitedInTx: ({ from, to }: Pair): void => {
      noteAwaitedStmt.run(to, from);
    },

    /**
     * Counts a run nobody typed as its agent begins (`runs.started_at`): another
     * thread's words start it, or work goes on by itself. One of the person's goes on in the thread.
     */
    noteRunStartedInTx: (runId: string): void => {
      const run = selectWakeRunStmt.get(runId);
      if (run?.origin === "delegation") addWakesStmt.run(idIn(run), 1, Number(run.is_from_outside));
      // What they had queued before they stopped the work goes on after it.
      if (run?.origin === "studio") liftTreeStopStmt.run(idIn(run), workStop);
    },
    /** Its agent never got anything after all. Call it while the run still holds its messages. */
    noteRunForgottenInTx: (runId: string): void => {
      const run = selectWakeRunStmt.get(runId);
      if (run?.origin !== "delegation") return;
      const chatId = idIn(run);
      const hasOwn = Number(selectWakesStmt.get(chatId)?.runs ?? 0) > 0;
      takeBackWakeStmt.run(Number(run.is_from_outside), chatId);
      // Moved since it began, its count can be with another thread of the tree it is in now.
      if (!hasOwn) takeOffTreeStmt.run(JSON.stringify(treeOf(rootOf(chatId))), 1);
    },

    /** The person wrote, answered or went on in a thread: what it takes part in counts from new. */
    personSpokeInTx: (chatId: string): void => {
      liftTreeStopStmt.run(chatId, talkStop | workStop);
      liftGroupStopStmt.run(chatId);
      resetTalksOfStmt.run(chatId);
      const root = rootOf(chatId);
      resetTreeInTx(root);
      // What any thread of the tree started outside it counts at the main thread. That one's own
      // talks with others go on only by the person's word there.
      resetGroupInTx(chatId, false, chatId === root ? undefined : root);
      forgetStartsInTx(root);
    },

    /** A thread just started or moved inside another is part of whatever the person stopped there. */
    takeOverStopInTx: (parentChatId: string, chatId: string): void => {
      const stopped = Number(selectWakesStmt.get(parentChatId)?.is_tree_stopped ?? 0);
      if (stopped !== 0) stopStmt.run(chatId, stopped, 0);
    },

    /**
     * Call before threads change place, and what it answers right after: every
     * tree they are in then has what theirs had counted, or what it had itself
     * when that is more. Not the sum: moving out and back would count the same
     * runs twice, and only the person can move a thread. The main thread over a
     * moved one goes on in the group of the one it had before. A Stop on a tree
     * goes along with each thread, and one of separate threads holds between those
     * in one tree now. Deleting or moving a thread is not the person taking part.
     */
    keepTreeCountInTx: (chatId: string): (() => void) => {
      const root = rootOf(chatId);
      const runs = Number(sumTreeStmt.get(root)?.runs);
      const wasGroupStopped = isStopped(root, "group");
      const members = treeOf(root);
      return () => {
        const membersIn = Map.groupBy(
          members.filter((member) => findRoot(member) !== undefined),
          rootOf,
        );
        for (const [next, came] of membersIn) {
          const theirs = JSON.stringify(came);
          const now = Number(sumTreeStmt.get(next)?.runs);
          const more = Math.max(runs, now - Number(sumRunsStmt.get(theirs)?.runs)) - now;
          // As far as it can each keeps its own, which a run that never began is taken back from.
          if (more > 0) addWakesStmt.run(next, more, 0);
          else takeOffTreeStmt.run(theirs, -more);
        }
        const now = findRoot(chatId);
        if (now === undefined || now === root) return;
        keepStoppedApartInTx(now, membersIn.get(now) ?? []);
        linkStmt.run(...sorted(root, now));
        if (wasGroupStopped) stopStmt.run(now, 0, takenGroupStop);
      };
    },

    /**
     * Hands what a thread about to be deleted counts in its group to those it is linked with, and
     * its Stop there; for a main thread, that includes the ones that take its place.
     */
    keepGroupCountInTx: (chatId: string): void => {
      const wasStopped = isStopped(chatId, "group");
      if (rootOf(chatId) === chatId && (wasStopped || listLinkedStmt.get(chatId) !== undefined)) {
        for (const row of listChildrenStmt.all(chatId)) {
          linkStmt.run(...sorted(chatId, idIn(row)));
          if (wasStopped) stopStmt.run(idIn(row), 0, takenGroupStop);
        }
      }
      const [heir, ...others] = listLinkedStmt.all(chatId).map((row) => idIn(row));
      if (heir === undefined) return;
      addWakesStmt.run(heir, 0, Number(selectWakesStmt.get(chatId)?.outside_runs ?? 0));
      for (const other of others) linkStmt.run(...sorted(heir, other));
    },

    /** Whether a run that can do `reader` may be given a message. Questions and reports go up. */
    mayRead: (row: SqlRow, reader: StudioThreadReach): boolean =>
      row.sent_reach === null ||
      row.kind === "question" ||
      row.kind === "report" ||
      row.kind === "brief" ||
      (isReach(row.sent_reach) && mayStudioThreadReach(row.sent_reach, reader)),

    reachOfRun,
  };

  function reachOfRun(runId: string): StudioThreadReach {
    const row = selectReaderStmt.get(runId);
    if (row === undefined) throw new StudioNotFoundError({ entity: "run", id: runId });
    return studioThreadReach(
      row.access === "read_only" ? "read_only" : "write",
      // One that can't be read counts as able to do anything, so nothing slips through to it.
      isStudioPermissionMode(row.mode) ? row.mode : "full_access",
    );
  }
};

export type ThreadTalkRules = ReturnType<typeof makeThreadTalkRules>;

export const makeThreadTalkOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
  readonly rules: ThreadTalkRules;
  readonly addThreadMessageInTx: (input: AddThreadMessageInput) => StudioThreadMessage;
  /** Gives the person the questions these cancelled answers were to. */
  readonly askAgainFor: (rows: ReadonlyArray<SqlRow>) => ReadonlyArray<SqlRow>;
}) => {
  const { db, dbPath, runOp, rules, addThreadMessageInTx } = args;

  const selectMessageStmt = db.prepare("SELECT * FROM thread_messages WHERE id = ?");
  const selectRunStmt = db.prepare("SELECT * FROM runs WHERE run_id = ?");
  const selectChatStmt = db.prepare("SELECT * FROM chats WHERE chat_id = ? AND deleted_at IS NULL");
  const countStmt = db.prepare(
    `SELECT (SELECT count(*) FROM thread_messages
              WHERE from_run_id = ?1 AND kind = 'message') AS in_run,
            (SELECT count(*) FROM thread_messages
              WHERE to_chat_id = ?2 AND state = 'pending' AND state_reason IS NULL
                AND kind = 'message') AS waiting`,
  );
  const listPausedPairStmt = db.prepare(
    `SELECT id FROM thread_messages WHERE ${isPausedSql} AND ${pairSql}`,
  );
  const markSentStmt = db.prepare(
    "UPDATE thread_messages SET to_label = ?, state_reason = ? WHERE id = ? RETURNING *",
  );
  const listSentStmt = db.prepare(
    `SELECT * FROM thread_messages
      WHERE from_chat_id = ? AND kind = 'message'
      ORDER BY created_at ASC, rowid ASC`,
  );
  const listPendingWithReachStmt = db.prepare(
    `SELECT id, kind, sent_reach FROM thread_messages
      WHERE to_chat_id = ? AND state = 'pending' AND sent_reach IS NOT NULL`,
  );
  const listReadWithReachStmt = db.prepare(
    `SELECT id, kind, sent_reach FROM thread_messages
      WHERE to_chat_id = ? AND state = 'delivered' AND sent_reach IS NOT NULL`,
  );
  const refuseStmt = db.prepare(
    `UPDATE thread_messages SET state = 'cancelled', state_reason = 'more_access'
      WHERE id IN (SELECT value FROM json_each(?)) RETURNING *`,
  );
  const listPausedStmt = db.prepare(
    `SELECT id, from_chat_id, to_chat_id,
            EXISTS (
              SELECT 1 FROM chats c WHERE c.chat_id = to_chat_id AND c.status = 'archived'
            ) AS is_settled
       FROM thread_messages
      WHERE ${isPausedSql} ORDER BY created_at ASC, rowid ASC`,
  );
  // `state` is set though it stays: what follows whose mail changed goes by that column.
  const setReasonStmt = db.prepare(
    `UPDATE thread_messages SET state = 'pending', state_reason = ?2
      WHERE id IN (SELECT value FROM json_each(?1)) RETURNING *`,
  );
  const endStmt = db.prepare(
    `UPDATE thread_messages SET state = 'cancelled', state_reason = ?2
      WHERE id IN (SELECT value FROM json_each(?1)) RETURNING *`,
  );
  const listUnreadStmt = db.prepare(
    `SELECT id, from_chat_id, to_chat_id FROM thread_messages
      WHERE state = 'pending' AND to_chat_id IS NOT NULL
        AND kind = 'message' AND from_chat_id IS NOT NULL`,
  );
  const listActiveInTreeStmt = db.prepare(
    `SELECT chat_id, title FROM chats
      WHERE chat_id IN ${treeSql} AND status = 'active' AND deleted_at IS NULL
      ORDER BY created_at ASC, chat_id ASC`,
  );
  const listWaitingMessagesStmt = db.prepare(
    `SELECT id, from_chat_id, to_chat_id FROM thread_messages
      WHERE to_chat_id = ? AND state = 'pending' AND state_reason IS NULL
        AND kind = 'message' AND from_chat_id IS NOT NULL`,
  );
  // A settled thread reads nothing, whatever the person says.
  const countWaitingInTreeStmt = db.prepare(
    `SELECT count(*) AS count FROM thread_messages
      WHERE to_chat_id IN (
              SELECT chat_id FROM chats WHERE chat_id IN ${treeSql} AND status = 'active'
            )
        AND state = 'pending' AND from_label <> ''
        AND state_reason IS NOT 'reader_stopped'`,
  );
  const listCountedStmt = db.prepare(
    `SELECT w.chat_id, w.runs, w.outside_runs, COALESCE(c.root_chat_id, c.chat_id) AS root
       FROM thread_wakes w JOIN chats c ON c.chat_id = w.chat_id
      WHERE w.runs > 0 OR w.outside_runs > 0
      ORDER BY c.created_at ASC, c.chat_id ASC`,
  );
  // Zeke writes the words of a run that goes on from another, and one stopped before its agent
  // had it was taken back.
  const typedInChat = `FROM messages m JOIN runs r ON r.run_id = m.run_id
      WHERE m.chat_id = ? AND m.role = 'user' AND m.content <> ''
        AND r.origin = 'studio' AND r.recovery_of_run_id IS NULL
        AND NOT (r.started_at IS NULL AND r.error_code IS '${studioUserStopErrorCode}')`;
  const listTypedStmt = db.prepare(
    `SELECT m.content, m.created_at, m.seq, m.run_id ${typedInChat} ORDER BY m.seq DESC`,
  );
  const listTypedTextsStmt = db.prepare(
    `SELECT m.content ${typedInChat} AND m.created_at >= ? ORDER BY m.seq DESC LIMIT ?`,
  );
  // Only the person's: a turn that messages woke, or a limit's end, can go on from one whose
  // agent never got the words, and nobody asked for those again.
  const listTurnsStmt = db.prepare(
    `SELECT run_id, recovery_of_run_id, started_at IS NOT NULL AS has_begun
       FROM runs WHERE chat_id = ? AND origin = 'studio' ORDER BY rowid ASC`,
  );
  // What the thread that sent it still shows. Other kinds go with the thread they were for.
  const keepSentStmt = db.prepare(
    `UPDATE thread_messages
        SET to_chat_id = NULL,
            state_reason = iif(state = 'cancelled', COALESCE(state_reason, 'thread_deleted'), 'thread_deleted'),
            state = iif(state = 'pending', 'cancelled', state)
      WHERE to_chat_id = ? AND kind = 'message' AND from_chat_id IS NOT NULL
      RETURNING *`,
  );
  const forgetSentStmt = db.prepare(
    "DELETE FROM thread_messages WHERE from_chat_id = ? AND to_chat_id IS NULL AND kind = 'message'",
  );

  const decode = (row: SqlRow): StudioThreadMessage => decodeThreadMessageRow(dbPath, row);
  const pairIn = (row: SqlRow): Pair | undefined =>
    row.from_chat_id === null
      ? undefined
      : {
          from: readTextColumn(dbPath, row.from_chat_id, "corrupt_thread_message_chat"),
          to: readTextColumn(dbPath, row.to_chat_id, "corrupt_thread_message_chat"),
        };
  const threadOf = (chatId: string) => {
    const row = selectChatStmt.get(chatId);
    return row === undefined
      ? []
      : [{ chatId, title: readTextColumn(dbPath, row.title, "corrupt_chat_title") }];
  };
  const activeThreadOf = (chatId: string): ReadonlyArray<StudioTalkThread> =>
    selectChatStmt.get(chatId)?.status === "active" ? threadOf(chatId) : [];
  /** Where a tree asks: at its top, or in each thread still open once that is settled. */
  const askingIn = (root: string): ReadonlyArray<StudioTalkThread> => {
    const active = listActiveInTreeStmt.all(root).map((row) => ({
      chatId: readTextColumn(dbPath, row.chat_id, "corrupt_chat_id"),
      title: readTextColumn(dbPath, row.title, "corrupt_chat_title"),
    }));
    const top = active.filter(({ chatId }) => chatId === root);
    return top.length > 0 ? top : active;
  };
  const readerWith = (
    chatId: string,
    mode: StudioPermissionMode,
  ): StudioThreadReach | undefined => {
    const row = selectChatStmt.get(chatId);
    return row === undefined
      ? undefined
      : studioThreadReach(decodeChatRow(dbPath, row).access, mode);
  };

  /** One that is paused gives nobody work yet. */
  const noteMoreWorkInTx = ({ fromChatId, toChatId }: StudioThreadMessage): void => {
    if (fromChatId === null || toChatId === null) return;
    rules.noteAwaitedInTx({ from: fromChatId, to: toChatId });
  };

  /** Ends the messages to threads the person said Stop to, waiting for a run or for them. */
  const endStoppedInTx = (): ReadonlyArray<StudioThreadMessage> => {
    const stopped = listUnreadStmt.all().filter((row) => {
      const pair = pairIn(row);
      return pair !== undefined && rules.isStoppedFor(pair);
    });
    return stopped.length === 0 ? [] : endStmt.all(idsOf(stopped), "talk_stopped").map(decode);
  };

  /**
   * Lets go on what is paused and has no reason to be any more, its sender's
   * deletion included, and ends what a Stop reached by a move, or what is for a
   * settled thread, which reads nothing. What stays paused is always in a talk
   * that is shown (`listTalks`).
   */
  const releaseInTx = (): ReadonlyArray<StudioThreadMessage> => {
    const paused = listPausedStmt.all();
    // Under a stopped thread, a move leaves messages that wait for a run and may not start one.
    if (paused.length === 0) return endStoppedInTx();
    const forSettled = paused.filter((row) => row.is_settled === 1);
    const ended = [
      ...(forSettled.length === 0
        ? []
        : endStmt.all(idsOf(forSettled), "thread_settled").map(decode)),
      ...endStoppedInTx(),
    ];
    const endedIds = new Set<unknown>(ended.map(({ id }) => id));
    const free = paused.filter((row) => {
      if (endedIds.has(row.id)) return false;
      const pair = pairIn(row);
      if (pair === undefined) return true;
      rules.linkInTx(pair);
      return !(rules.isTalkPaused(pair) || rules.isFull(pair));
    });
    const released = free.length === 0 ? [] : setReasonStmt.all(idsOf(free), null).map(decode);
    // They are the first of the new count.
    for (const message of released) {
      rules.noteMessageInTx(message);
      noteMoreWorkInTx(message);
    }
    return [...ended, ...released];
  };

  const saveSentInTx = (input: SendThreadMessageInput): SendThreadMessageResult => {
    const { id, fromRunId, toChatId } = input;
    const before = selectMessageStmt.get(id);
    if (before !== undefined) {
      const message = decode(before);
      if (message.kind !== "message" || message.fromRunId !== fromRunId) {
        throw new StudioInvalidInputError({
          entity: "thread_message",
          field: "id",
          reason: "id_taken",
        });
      }
      return { kind: "sent_before", message };
    }
    const runRow = selectRunStmt.get(fromRunId);
    if (runRow === undefined) throw new StudioNotFoundError({ entity: "run", id: fromRunId });
    const run = decodeRunRow(dbPath, runRow);
    if (isTerminalRunStatus(run.status) || run.status === "cancelling") {
      return { kind: "run_ended" };
    }
    const receiverRow = selectChatStmt.get(toChatId);
    if (receiverRow === undefined) throw new StudioNotFoundError({ entity: "chat", id: toChatId });
    const receiver = decodeChatRow(dbPath, receiverRow);
    if (receiver.status !== "active") return { kind: "receiver_settled" };

    const pair = { from: run.chatId, to: toChatId };
    const state = rules.talkStateInTx(pair, fromRunId);
    if (state === "stopped") return { kind: "talk_stopped" };
    const counts = countStmt.get(fromRunId, toChatId);
    if (Number(counts?.in_run) >= studioTalkLimits.perRun) return { kind: "too_many_in_run" };
    if (state === "open" && Number(counts?.waiting) >= studioTalkLimits.waiting) {
      return { kind: "too_many_waiting" };
    }
    if (
      state !== "open" &&
      listPausedPairStmt.all(pair.from, pair.to).length >= studioTalkLimits.paused
    ) {
      return { kind: "too_many_paused" };
    }

    addThreadMessageInTx({
      id,
      fromChatId: pair.from,
      fromRunId,
      toChatId,
      kind: "message",
      body: input.body,
      payload: input.payload,
      inReplyTo: input.inReplyTo,
    });
    if (state === "paused") rules.setTalkStateInTx(pair, "paused");
    if (state === "open") rules.noteAwaitedInTx(pair);
    const row = markSentStmt.get(receiver.title, state === "open" ? null : "paused", id);
    return {
      kind: "sent",
      message: decode(requireRow(dbPath, row, "missing_thread_message_after_insert")),
    };
  };

  const decideInTx = ({
    kind,
    chatIds,
    decision,
  }: DecideTalkInput): ReadonlyArray<StudioThreadMessage> | undefined => {
    // Their word is on what they were shown. Once that is not so any more, a thread that came
    // since would be stopped or let go on unseen, and one pressed twice would count anew.
    const talk = listTalks().find(
      ({ kind: asked, threads }) =>
        asked === kind &&
        threads.length === new Set(chatIds).size &&
        threads.every(({ chatId }) => chatIds.includes(chatId)) &&
        // Two trees that wrote to each other name the same threads.
        (kind !== "tree" || threads[0]?.chatId === chatIds[0]),
    );
    const [from, to] = talk?.threads.map(({ chatId }) => chatId) ?? [];
    if (from === undefined) return undefined;
    const isStop = decision === "stop";
    if (kind === "pair") {
      if (to === undefined) return undefined;
      const pair = { from, to };
      if (isStop) rules.setTalkStateInTx(pair, "stopped");
      else rules.resetTalkInTx(pair);
    } else if (kind === "tree") {
      const root = rules.rootOf(from);
      if (isStop) rules.stopInTx(rules.treeOf(root), "tree");
      else rules.resetTreeInTx(root);
    } else if (isStop) {
      // One they said Stop to before is not asked about. It may be at work again since, on what
      // they wrote above it, and this is no Stop of that.
      const asked = rules.groupOf(from).filter((each) => !rules.isStopped(each, "group"));
      rules.stopInTx(asked, "group");
    } else {
      rules.resetGroupInTx(from, true);
    }
    return isStop ? endStoppedInTx() : releaseInTx();
  };

  const listTalks = (): ReadonlyArray<StudioPausedTalk> => {
    const paused = listPausedStmt.all().flatMap((row) => pairIn(row) ?? []);
    /** The top asks for its whole tree, and beside it whoever waits to hear about a message to it. */
    const askingFor = (root: string): ReadonlyArray<StudioTalkThread> => {
      const asking = askingIn(root);
      const senders = new Set(
        paused.flatMap(({ from, to }) => (rules.rootOf(to) === root ? [from] : [])),
      );
      for (const { chatId } of asking) senders.delete(chatId);
      return [...asking, ...[...senders].flatMap(activeThreadOf)];
    };
    const counted = listCountedStmt.all().map((row) => ({
      chatId: readTextColumn(dbPath, row.chat_id, "corrupt_thread_message_chat"),
      root: readTextColumn(dbPath, row.root, "corrupt_root_chat_id"),
      isLinked: Number(row.outside_runs) > 0,
    }));

    const trees = [...new Set(counted.map(({ root }) => root))]
      .filter((root) => rules.isTreeFull(root) && !rules.isTreeStopped(root))
      .map((root): StudioPausedTalk => ({
        kind: "tree",
        threads: askingFor(root),
        waiting: Number(countWaitingInTreeStmt.get(root)?.count),
      }));

    const groups: Array<StudioPausedTalk> = [];
    const seen = new Set<string>();
    for (const { chatId, isLinked } of counted) {
      if (!isLinked || seen.has(chatId)) continue;
      const group = rules.groupOf(chatId);
      for (const each of group) seen.add(each);
      if (!rules.isGroupFull(group) || group.every((each) => rules.isStopped(each, "group")))
        continue;
      const waiting = paused.filter((pair) => group.includes(pair.to) && !rules.isOneTree(pair));
      const senders = new Set(waiting.map(({ from }) => from));
      const isOut = (each: string): boolean => rules.isStopped(each, "group");
      groups.push({
        kind: "group",
        // One they said Stop to stays out of it, whatever they say to the others, and asks
        // only while it waits to hear about a message of its own.
        threads: [
          ...group.filter((each) => !isOut(each)),
          ...group.filter((each) => isOut(each) && senders.has(each)),
        ].flatMap(threadOf),
        waiting: waiting.length,
      });
    }

    const pairs = new Map<string, { readonly pair: Pair; waiting: number }>();
    for (const pair of paused) {
      if (!rules.isTalkPaused(pair) || rules.isFull(pair)) continue;
      const key = sorted(pair.from, pair.to).join(" ");
      const talk = pairs.get(key) ?? { pair, waiting: 0 };
      talk.waiting += 1;
      pairs.set(key, talk);
    }
    return [
      ...[...pairs.values()].map(({ pair, waiting }): StudioPausedTalk => ({
        kind: "pair",
        threads: sorted(pair.from, pair.to).flatMap(threadOf),
        waiting,
      })),
      ...trees,
      ...groups,
    ].filter(({ waiting }) => waiting > 0);
  };

  return {
    helpers: {
      /** Before a thread is deleted: its share of what was counted stays, and what others sent it. */
      keepTalksOfDeletedInTx: (chatId: string): ReadonlyArray<StudioThreadMessage> => {
        rules.keepGroupCountInTx(chatId);
        forgetSentStmt.run(chatId);
        return keepSentStmt.all(chatId).map(decode);
      },
    },

    ops: {
      /** Saves what a run sends to another thread, paused when they have gone on for long enough. */
      sendThreadMessage: (input: SendThreadMessageInput): SendThreadMessageResult =>
        runOp("send_thread_message", () => {
          assertNonEmptyId("thread_message", "id", input.id);
          assertNonEmptyId("thread_message", "fromRunId", input.fromRunId);
          assertNonEmptyId("thread_message", "toChatId", input.toChatId);
          return inStudioTransaction(db, () => saveSentInTx(input));
        }),

      /** What a thread's agent sent to others, in any state, oldest first. */
      listSentThreadMessages: (chatId: string): ReadonlyArray<StudioThreadMessage> =>
        runOp("list_sent_thread_messages", () => listSentStmt.all(chatId).map(decode)),

      /**
       * Cancels what waits for a thread from any that may do less than its next
       * run. The person is asked what a refused answer was to.
       * `claimThreadMessages` takes none of them either way.
       */
      refuseThreadMessages: (input: {
        readonly chatId: string;
        readonly mode: StudioPermissionMode;
      }): RefusedThreadMessages =>
        runOp("refuse_thread_messages", () =>
          inStudioTransaction(db, () => {
            const pending = listPendingWithReachStmt.all(input.chatId);
            const reader = pending.length === 0 ? undefined : readerWith(input.chatId, input.mode);
            const over =
              reader === undefined ? [] : pending.filter((row) => !rules.mayRead(row, reader));
            const refused = over.length === 0 ? [] : refuseStmt.all(idsOf(over));
            return {
              refused: refused.map(decode),
              questionsForPerson: args.askAgainFor(refused).map(decode),
            };
          }),
        ),

      /** Of what a thread was given or waits for, what came from threads that may do less than this mode. */
      listMessagesFromBelow: (input: {
        readonly chatId: string;
        readonly mode: StudioPermissionMode;
      }): ReadonlySet<string> =>
        runOp("list_messages_from_below", () => {
          const reader = readerWith(input.chatId, input.mode);
          const rows = [
            ...listReadWithReachStmt.all(input.chatId),
            ...listPendingWithReachStmt.all(input.chatId),
          ];
          return new Set(
            rows
              .filter(
                ({ sent_reach: sent }) =>
                  reader !== undefined && !(isReach(sent) && mayStudioThreadReach(sent, reader)),
              )
              .map((row) => readTextColumn(dbPath, row.id, "corrupt_thread_message_id")),
          );
        }),

      /**
       * Pauses what waits for a thread from others that together started as many
       * runs as they may, or ends it when the person said Stop to them. `isHeld`
       * when its whole tree did: no other thread's words start a run of it then. `isHeldByStop`
       * when nothing is left that may start it before the person goes on (`isHeldByStopSql`).
       */
      holdAtLimit: (
        chatId: string,
      ): {
        readonly paused: ReadonlyArray<StudioThreadMessage>;
        readonly ended: ReadonlyArray<StudioThreadMessage>;
        readonly isHeld: boolean;
        readonly isHeldByStop: boolean;
      } =>
        runOp("hold_at_limit", () =>
          inStudioTransaction(db, () => {
            const waiting = listWaitingMessagesStmt.all(chatId);
            const which = (matches: (pair: Pair) => boolean) =>
              waiting.filter((row) => {
                const pair = pairIn(row);
                return pair !== undefined && matches(pair);
              });
            const stopped = which(rules.isStoppedFor);
            const full = which((pair) => !rules.isStoppedFor(pair) && rules.isFull(pair));
            const paused =
              full.length === 0 ? [] : setReasonStmt.all(idsOf(full), "paused").map(decode);
            const ended =
              stopped.length === 0 ? [] : endStmt.all(idsOf(stopped), "talk_stopped").map(decode);
            return {
              paused,
              ended,
              isHeld: rules.isTreeFull(rules.rootOf(chatId)),
              isHeldByStop: rules.isHeldByStop(chatId),
            };
          }),
        ),

      /** Whether nothing may start a thread before the person goes on, who stopped it. */
      isHeldByStop: (chatId: string): boolean =>
        runOp("is_held_by_stop", () => rules.isHeldByStop(chatId)),

      isTreeAtLimit: (chatId: string): boolean =>
        runOp("is_tree_at_limit", () => rules.isTreeFull(rules.rootOf(chatId))),

      /** Everything that waits for the person to say whether to keep going. */
      listPausedTalks: (): ReadonlyArray<StudioPausedTalk> => runOp("list_paused_talks", listTalks),

      /** Lets paused messages go on that have no reason to wait any more, and answers them. */
      releasePausedMessages: (): ReadonlyArray<StudioThreadMessage> =>
        runOp("release_paused_messages", () => inStudioTransaction(db, releaseInTx)),

      /**
       * Everything the person typed in a thread, the newest first, what still waits for its turn
       * too. `runs` are the turns each was for: its own, and those the person's Continue or Retry
       * made of it. One has begun once its agent was given the words, and not when that failed.
       */
      listTypedMessages: (
        chatId: string,
      ): ReadonlyArray<{
        readonly text: string;
        readonly at: string;
        readonly position: number;
        readonly runs: ReadonlyArray<StudioTypedMessageRun>;
      }> =>
        runOp("list_typed_messages", () => {
          const firstOf = new Map<string, string>();
          const runsOf = new Map<string, Array<StudioTypedMessageRun>>();
          for (const row of listTurnsStmt.all(chatId)) {
            const runId = readTextColumn(dbPath, row.run_id, "corrupt_run_id");
            const before = readNullableTextColumn(dbPath, row.recovery_of_run_id);
            const first = (before === null ? undefined : firstOf.get(before)) ?? runId;
            firstOf.set(runId, first);
            const runs = runsOf.get(first) ?? [];
            runs.push({ runId, hasBegun: row.has_begun === 1 });
            runsOf.set(first, runs);
          }
          return listTypedStmt.all(chatId).map((row) => ({
            text: readTextColumn(dbPath, row.content, "corrupt_message_content"),
            at: readTextColumn(dbPath, row.created_at, "corrupt_message_created_at"),
            position: Number(row.seq),
            runs: runsOf.get(readTextColumn(dbPath, row.run_id, "corrupt_run_id")) ?? [],
          }));
        }),

      /** Of `listTypedMessages` only the words, `since` a moment on (ISO), and `limit` at most. */
      listTypedTexts: (
        chatId: string,
        { since, limit }: { readonly since: string; readonly limit: number },
      ): ReadonlyArray<string> =>
        runOp("list_typed_texts", () =>
          listTypedTextsStmt
            .all(chatId, since, limit)
            .map((row) => readTextColumn(dbPath, row.content, "corrupt_message_content")),
        ),

      /** The person went on in a thread without typing: Continue, or Retry. */
      notePersonSpoke: (chatId: string): void =>
        runOp("note_person_spoke", () => {
          inStudioTransaction(db, () => rules.personSpokeInTx(chatId));
        }),

      /**
       * The person's word on what is paused; answers the messages it let go on or cancelled, or
       * `undefined` when that is not what waits for it now, and then nothing changed.
       */
      decideTalk: (input: DecideTalkInput): ReadonlyArray<StudioThreadMessage> | undefined =>
        runOp("decide_talk", () => inStudioTransaction(db, () => decideInTx(input))),
    },
  };
};
