import type { DocSql, DocSqlValue } from "./docRoomStorage.ts";

/**
 * What a prose doc's or a whiteboard's room keeps for undoing agents' changes, in tables of
 * its own beside the doc's updates:
 *
 * - `doc_clients`: which person each open copy of the doc was, by the id Yjs
 *   gives it, so a line can say who edited a block. The first person to send
 *   something of a copy has it. It only ever names someone: nothing is
 *   allowed or refused by it, and the oldest go past {@link maxClients}.
 * - `agent_calls`, `agent_undos`: what agents and Undos did to the doc,
 *   written in the transaction of the update itself. The room is where both
 *   happen one after another, so its rows decide whether a call or an Undo
 *   was done already. `body` holds what Postgres is to be told, until it
 *   was told ({@link keepSettledMs} longer, for requests on their way).
 * - `undo_clients`: the Yjs ids an Undo wrote as, kept as long as its row.
 * - `refused_calls`: the last calls that changed nothing, with their answer.
 */

export const maxClients = 5_000;
/** The oldest go this many at a time, so not every new copy costs a delete. */
const clientsAtOnce = 500;
/** Longer than any request to the room takes from its read of Postgres. */
export const keepSettledMs = 10 * 60_000;
/** Rows that only say something was done, kept to answer it sent again. */
export const maxDoneRows = 500;
/** How many calls that changed nothing are remembered, for one sent again. */
const maxRefusedCalls = 50;

export interface AgentCallRow {
  readonly seq: number;
  readonly callId: string;
  readonly runId: string;
  readonly userId: string;
  readonly body: string | null;
  /** The doc's Yjs state vector right after the call. */
  readonly stateVector: Uint8Array;
  /** The Yjs ids the call wrote as. */
  readonly clientIds: ReadonlyArray<number>;
}

export interface AgentUndoRow {
  readonly runId: string;
  readonly userId: string;
  readonly body: string | null;
}

const textOf = (value: DocSqlValue | undefined): string => (typeof value === "string" ? value : "");
const bytesOf = (value: DocSqlValue | undefined): Uint8Array =>
  value instanceof Uint8Array
    ? value
    : value instanceof ArrayBuffer
      ? new Uint8Array(value)
      : new Uint8Array();

const callOf = (row: Record<string, DocSqlValue>): AgentCallRow => ({
  seq: Number(row["seq"]),
  callId: textOf(row["call_id"]),
  runId: textOf(row["run_id"]),
  userId: textOf(row["user_id"]),
  body: typeof row["body"] === "string" ? row["body"] : null,
  stateVector: bytesOf(row["state_vector"]),
  clientIds: textOf(row["client_ids"]).split(",").filter(Boolean).map(Number),
});
const undoOf = (row: Record<string, DocSqlValue>): AgentUndoRow => ({
  runId: textOf(row["run_id"]),
  userId: textOf(row["user_id"]),
  body: typeof row["body"] === "string" ? row["body"] : null,
});

export type DocRoomAgentRows = ReturnType<typeof makeDocRoomAgentRows>;

export const makeDocRoomAgentRows = (sql: DocSql) => {
  sql.exec(
    `create table if not exists doc_clients (
      client_id integer primary key,
      user_id text not null,
      seen_at integer not null
    )`,
  );
  sql.exec(
    `create table if not exists agent_calls (
      seq integer primary key autoincrement,
      call_id text not null unique,
      run_id text not null,
      user_id text not null,
      body text,
      state_vector blob not null,
      client_ids text not null,
      settled_at integer
    )`,
  );
  sql.exec(
    `create table if not exists agent_undos (
      seq integer primary key autoincrement,
      run_id text not null unique,
      user_id text not null,
      body text,
      settled_at integer
    )`,
  );
  sql.exec(
    `create table if not exists undo_clients (
      client_id integer primary key,
      run_id text not null
    )`,
  );
  sql.exec(
    `create table if not exists refused_calls (
      seq integer primary key autoincrement,
      call_id text not null unique,
      user_id text not null,
      answer text not null
    )`,
  );

  // Read from SQLite at the first update of a wake.
  let clients: Map<number, string> | undefined;

  const readClients = (): Map<number, string> =>
    (clients ??= new Map(
      sql
        .exec("select client_id, user_id from doc_clients order by seen_at, client_id")
        .map((row) => [Number(row["client_id"]), textOf(row["user_id"])]),
    ));

  return {
    /** Remembers that `userId` writes as `clientIds`; writes nothing for ids it knows. */
    noteClients: (clientIds: ReadonlyArray<number>, userId: string, now: number) => {
      const known = readClients();
      for (const clientId of clientIds) {
        if (known.has(clientId)) continue;
        sql.exec(
          "insert or ignore into doc_clients (client_id, user_id, seen_at) values (?, ?, ?)",
          clientId,
          userId,
          now,
        );
        known.set(clientId, userId);
      }
      if (known.size <= maxClients + clientsAtOnce) return;
      sql.exec(
        `delete from doc_clients where client_id not in (
           select client_id from doc_clients order by seen_at desc, client_id desc limit ?)`,
        maxClients,
      );
      clients = undefined;
    },

    userOfClient: (clientId: number): string | undefined => readClients().get(clientId),

    call: (callId: string): AgentCallRow | undefined => {
      const [row] = sql.exec("select * from agent_calls where call_id = ?", callId);
      return row === undefined ? undefined : callOf(row);
    },

    /** The calls whose bodies are still held, oldest first. */
    heldCalls: (): ReadonlyArray<AgentCallRow> =>
      sql.exec("select * from agent_calls where body is not null order by seq").map(callOf),

    addCall: (call: Omit<AgentCallRow, "seq">) => {
      sql.exec(
        `insert into agent_calls (call_id, run_id, user_id, body, state_vector, client_ids)
         values (?, ?, ?, ?, ?, ?)`,
        call.callId,
        call.runId,
        call.userId,
        call.body,
        call.stateVector,
        call.clientIds.join(","),
      );
    },

    /** Whether calls were done that no row tells of any more. */
    hasForgottenCalls: (): boolean => {
      const [row] = sql.exec("select count(*) as kept, max(seq) as last from agent_calls");
      return Number(row?.["last"] ?? 0) > Number(row?.["kept"] ?? 0);
    },

    /** The answer, as JSON, of a call that changed nothing. */
    refusedCall: (
      callId: string,
    ): { readonly userId: string; readonly answer: string } | undefined => {
      const [row] = sql.exec("select user_id, answer from refused_calls where call_id = ?", callId);
      return row === undefined
        ? undefined
        : { userId: textOf(row["user_id"]), answer: textOf(row["answer"]) };
    },

    addRefusedCall: (callId: string, userId: string, answer: string) => {
      sql.exec(
        "insert or ignore into refused_calls (call_id, user_id, answer) values (?, ?, ?)",
        callId,
        userId,
        answer,
      );
      sql.exec(
        `delete from refused_calls where seq <=
           (select seq from refused_calls order by seq desc limit 1 offset ?)`,
        maxRefusedCalls,
      );
    },

    rewriteCall: (callId: string, body: string) => {
      sql.exec("update agent_calls set body = ? where call_id = ?", body, callId);
    },

    undo: (runId: string): AgentUndoRow | undefined => {
      const [row] = sql.exec("select * from agent_undos where run_id = ?", runId);
      return row === undefined ? undefined : undoOf(row);
    },

    /** The Undos whose bodies are still held, oldest first. */
    heldUndos: (): ReadonlyArray<AgentUndoRow> =>
      sql.exec("select * from agent_undos where body is not null order by seq").map(undoOf),

    /** The Yjs ids that runs which were undone wrote as, and their Undos. */
    undoneClients: (): ReadonlySet<number> =>
      new Set([
        ...sql
          .exec("select * from agent_calls where run_id in (select run_id from agent_undos)")
          .flatMap((row) => callOf(row).clientIds),
        ...sql.exec("select client_id from undo_clients").map((row) => Number(row["client_id"])),
      ]),

    addUndo: ({
      runId,
      userId,
      body,
      clientIds,
    }: AgentUndoRow & { readonly clientIds: ReadonlyArray<number> }) => {
      sql.exec(
        "insert into agent_undos (run_id, user_id, body) values (?, ?, ?)",
        runId,
        userId,
        body,
      );
      for (const clientId of clientIds) {
        sql.exec(
          "insert or replace into undo_clients (client_id, run_id) values (?, ?)",
          clientId,
          runId,
        );
      }
    },

    /** Postgres has these: their bodies go once nothing on its way can still ask for them. */
    settled: (callIds: ReadonlyArray<string>, runIds: ReadonlyArray<string>, now: number) => {
      for (const callId of callIds) {
        sql.exec(
          "update agent_calls set settled_at = ? where call_id = ? and settled_at is null",
          now,
          callId,
        );
      }
      for (const runId of runIds) {
        sql.exec(
          "update agent_undos set settled_at = ? where run_id = ? and settled_at is null",
          now,
          runId,
        );
      }
      for (const table of ["agent_calls", "agent_undos"] as const) {
        sql.exec(
          `update ${table} set body = null where body is not null and settled_at <= ?`,
          now - keepSettledMs,
        );
        sql.exec(
          `delete from ${table} where body is null and seq <=
             (select seq from ${table} order by seq desc limit 1 offset ?)`,
          maxDoneRows,
        );
      }
      sql.exec("delete from undo_clients where run_id not in (select run_id from agent_undos)");
    },

    /** Forgets all of it, inside the transaction that forgets the doc. */
    clear: () => {
      sql.exec("delete from doc_clients");
      sql.exec("delete from agent_calls");
      sql.exec("delete from agent_undos");
      sql.exec("delete from undo_clients");
      sql.exec("delete from refused_calls");
      clients = undefined;
    },
  };
};
