import { type StudioThreadMessage, zekeMaxChannelMessagesPerRun } from "@zeke/shared";
import { isTerminalRunStatus } from "@zeke/shared/studioState";
import {
  studioSendQuestion,
  studioSendQuestionPayload,
  type StudioWorkspaceSend,
} from "@zeke/shared/studioWorkspaceSends";
import { Schema } from "effect";
import type { DatabaseSync } from "node:sqlite";
import type { AskQuestionInput, AskQuestionResult, AskRefusal } from "./studioQuestionOps.ts";
import {
  decodeRunStatus,
  decodeSafe,
  inStudioTransaction,
  nowIso,
  parseJsonColumn,
  type SqlRow,
} from "./studioRows.ts";
import { StudioInvalidTransitionError, StudioNotFoundError } from "./studioStoreErrors.ts";
import { type AddThreadMessageInput, isOpenQuestionSql } from "./studioThreadMessageOps.ts";

/**
 * What agents send to channels and direct messages as the person, from before it
 * leaves until what became of it is known, and what they asked the person to send.
 *
 * One that waits for the person is a question of its thread too, with the same id, saved in
 * one transaction with it. So a Stop, or the person going on, closes it as any question: it
 * keeps `waiting` then, and nothing can send it any more.
 *
 * Beside them, the private channels, direct messages and items in Personal whose words a thread
 * may hold: what
 * it read, what it was told by a thread that did (a trigger on `thread_messages`), and what it
 * read of such a thread.
 */

export interface StudioPrivateRead {
  readonly placeId: string;
  /** `doc`: an item in the person's Personal. */
  readonly kind: "channel" | "dm" | "doc";
  /** "#eng-leads" or "DM with Priya", as it was called then. */
  readonly label: string;
  readonly isThroughThread: boolean;
}

export interface WorkspaceSendInput extends Pick<
  StudioWorkspaceSend,
  "id" | "chatId" | "runId" | "place" | "text" | "agent" | "reasons"
> {
  /** The same for every try, so the server saves the message once. */
  readonly clientMessageId: string;
}

export interface SavedWorkspaceSend extends StudioWorkspaceSend {
  readonly clientMessageId: string;
  /** For one that waited for the person: whether they can still send or decline it. */
  readonly isOpen: boolean;
}

export type BeginWorkspaceSendResult =
  | { readonly kind: "begun"; readonly send: SavedWorkspaceSend }
  /** An earlier try of the same call saved it. */
  | { readonly kind: "before"; readonly send: SavedWorkspaceSend }
  | { readonly kind: "too_many_sends" | "run_ended" };

export type AskToSendResult =
  | {
      readonly kind: "asked" | "asked_before";
      readonly send: SavedWorkspaceSend;
      readonly question: StudioThreadMessage | null;
    }
  | { readonly kind: "too_many_sends" | AskRefusal };

/** What became of one. */
export type WorkspaceSendOutcome =
  | {
      readonly status: "sent";
      readonly place: StudioWorkspaceSend["place"];
      readonly text: string;
      readonly messageId: string;
      readonly at: string;
    }
  | { readonly status: "failed"; readonly failure: string }
  | { readonly status: "declined" };

const decodePlace = Schema.decodeUnknownSync(
  Schema.Struct({
    kind: Schema.Literals(["channel", "dm"]),
    channelId: Schema.NullOr(Schema.String),
    personId: Schema.NullOr(Schema.String),
    name: Schema.String,
    replyTo: Schema.NullOr(Schema.Struct({ messageId: Schema.String, author: Schema.String })),
    alsoInChannel: Schema.Boolean,
    people: Schema.NullOr(Schema.Int),
    slackChannel: Schema.NullOr(Schema.String),
    isExternal: Schema.Boolean,
    companies: Schema.Array(Schema.String),
    sharedChangedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);
const decodeReasons = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Union([
      Schema.Struct({ kind: Schema.Literal("external") }),
      Schema.Struct({ kind: Schema.Literal("everyone") }),
      Schema.Struct({
        kind: Schema.Literal("private_read"),
        place: Schema.Literals(["channel", "dm", "doc"]),
        label: Schema.String,
        isThroughThread: Schema.Boolean,
      }),
    ]),
  ),
);
const decodeColumns = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.String,
    chat_id: Schema.String,
    run_id: Schema.String,
    status: Schema.Literals(["sending", "waiting", "sent", "declined", "failed"]),
    is_asked: Schema.Literals([0, 1]),
    is_unsure: Schema.Literals([0, 1]),
    client_message_id: Schema.String,
    agent: Schema.String,
    body: Schema.String,
    failure: Schema.NullOr(Schema.String),
    message_id: Schema.NullOr(Schema.String),
    created_at: Schema.String,
    settled_at: Schema.NullOr(Schema.String),
    is_open: Schema.Literals([0, 1]),
  }),
);
const decodePrivateRead = Schema.decodeUnknownSync(
  Schema.Struct({
    place_id: Schema.String,
    kind: Schema.Literals(["channel", "dm", "doc"]),
    label: Schema.String,
    is_through_thread: Schema.Literals([0, 1]),
  }),
);

/** The person's answer to one is the last word on it; else nothing was sent, and trying is safe. */
const mayBeginAgain = ({ status, isAsked }: SavedWorkspaceSend) => status === "failed" && !isAsked;

export const makeWorkspaceSendOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
  readonly askQuestionInTx: (input: AskQuestionInput) => AskQuestionResult;
  readonly addThreadMessageInTx: (input: AddThreadMessageInput) => StudioThreadMessage;
}) => {
  const { db, dbPath, runOp } = args;

  const selectSql = `
    SELECT s.*, EXISTS (
      SELECT 1 FROM thread_messages q WHERE q.id = s.id AND ${isOpenQuestionSql("q")}
    ) AS is_open
    FROM workspace_sends s`;
  const selectStmt = db.prepare(`${selectSql} WHERE s.id = ?`);
  const listStmt = db.prepare(
    `${selectSql} WHERE s.chat_id = ? ORDER BY s.created_at ASC, s.rowid ASC`,
  );
  // One that failed sent nothing, so it takes nobody's attention from the rest.
  const countStmt = db.prepare(
    `SELECT count(*) AS count FROM workspace_sends
      WHERE run_id = ? AND id <> ? AND status <> 'failed'`,
  );
  const selectRunStmt = db.prepare("SELECT status FROM runs WHERE run_id = ? AND chat_id = ?");
  // Only by the same call, for one that failed (`mayBeginAgain`).
  const insertStmt = db.prepare(`
    INSERT INTO workspace_sends
      (id, chat_id, run_id, status, is_asked, client_message_id, agent, place_json, reasons_json,
       body, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      status = excluded.status, is_asked = excluded.is_asked, place_json = excluded.place_json,
      reasons_json = excluded.reasons_json, body = excluded.body, failure = NULL,
      created_at = excluded.created_at, settled_at = NULL
    WHERE workspace_sends.status = 'failed'`);
  const updateStmt = db.prepare(
    "UPDATE workspace_sends SET place_json = ?, is_unsure = ? WHERE id = ? AND status = 'waiting'",
  );
  const settleStmt = db.prepare(`
    UPDATE workspace_sends
       SET status = ?, place_json = coalesce(?, place_json), body = coalesce(?, body),
           failure = ?, message_id = ?, settled_at = ?, is_unsure = 0
     WHERE id = ? AND status IN ('sending', 'waiting')`);
  const noteReadStmt = db.prepare(`
    INSERT INTO private_reads (chat_id, place_id, kind, label, is_through_thread, read_at)
    VALUES (?, ?, ?, ?, 0, ?)
    ON CONFLICT (chat_id, place_id) DO UPDATE SET label = excluded.label, is_through_thread = 0`);
  const inheritStmt = db.prepare(`
    INSERT INTO private_reads (chat_id, place_id, kind, label, is_through_thread, read_at)
    SELECT ?1, r.place_id, r.kind, r.label, 1, r.read_at FROM private_reads r
     WHERE r.chat_id IN (SELECT value FROM json_each(?2)) AND r.chat_id <> ?1
    ON CONFLICT (chat_id, place_id) DO NOTHING`);
  const listReadsStmt = db.prepare(
    `SELECT place_id, kind, label, is_through_thread FROM private_reads
      WHERE chat_id = ? ORDER BY is_through_thread ASC, read_at DESC`,
  );

  const decode = (row: SqlRow): SavedWorkspaceSend => {
    const columns = decodeSafe(dbPath, "corrupt_workspace_send_row", decodeColumns, row);
    return {
      id: columns.id,
      chatId: columns.chat_id,
      runId: columns.run_id,
      status: columns.status,
      isAsked: columns.is_asked === 1,
      isUnsure: columns.is_unsure === 1,
      clientMessageId: columns.client_message_id,
      agent: columns.agent,
      text: columns.body,
      failure: columns.failure,
      messageId: columns.message_id,
      createdAt: columns.created_at,
      settledAt: columns.settled_at,
      isOpen: columns.is_open === 1,
      place: decodeSafe(
        dbPath,
        "corrupt_workspace_send_place",
        decodePlace,
        parseJsonColumn(dbPath, row.place_json),
      ),
      reasons: decodeSafe(
        dbPath,
        "corrupt_workspace_send_reasons",
        decodeReasons,
        parseJsonColumn(dbPath, row.reasons_json),
      ),
    };
  };
  const find = (id: string): SavedWorkspaceSend | undefined => {
    const row = selectStmt.get(id);
    return row === undefined ? undefined : decode(row);
  };
  const get = (id: string): SavedWorkspaceSend => {
    const send = find(id);
    if (send === undefined) throw new StudioNotFoundError({ entity: "workspace_send", id });
    return send;
  };

  const insertInTx = (input: WorkspaceSendInput, status: "sending" | "waiting") => {
    insertStmt.run(
      input.id,
      input.chatId,
      input.runId,
      status,
      status === "waiting" ? 1 : 0,
      input.clientMessageId,
      input.agent,
      JSON.stringify(input.place),
      JSON.stringify(input.reasons),
      input.text,
      nowIso(),
    );
  };

  /** Why this run may send nothing more, or nothing at all. */
  const refusalInTx = ({ id, runId, chatId }: WorkspaceSendInput) => {
    const run = selectRunStmt.get(runId, chatId);
    const status = run === undefined ? undefined : decodeRunStatus(dbPath, run.status);
    if (status === undefined || isTerminalRunStatus(status) || status === "cancelling") {
      return "run_ended" as const;
    }
    return Number(countStmt.get(runId, id)?.count) >= zekeMaxChannelMessagesPerRun
      ? ("too_many_sends" as const)
      : null;
  };

  return {
    getWorkspaceSend: (id: string): SavedWorkspaceSend | undefined =>
      runOp("get_workspace_send", () => find(id)),

    /** All a thread's agent sent or asked to, oldest first. */
    listWorkspaceSends: (chatId: string): ReadonlyArray<StudioWorkspaceSend> =>
      runOp("list_workspace_sends", () => listStmt.all(chatId).map(decode)),

    /** Saves one that goes out by itself, before it does. */
    beginWorkspaceSend: (input: WorkspaceSendInput): BeginWorkspaceSendResult =>
      runOp("begin_workspace_send", () =>
        inStudioTransaction(db, (): BeginWorkspaceSendResult => {
          const before = find(input.id);
          if (before !== undefined && !mayBeginAgain(before)) {
            return { kind: "before", send: before };
          }
          const refusal = refusalInTx(input);
          if (refusal !== null) return { kind: refusal };
          insertInTx(input, "sending");
          return { kind: "begun", send: get(input.id) };
        }),
      ),

    /** Saves one for the person to send, change or decline, with the question that shows it. */
    askToSend: (input: WorkspaceSendInput): AskToSendResult =>
      runOp("ask_to_send", () =>
        inStudioTransaction(db, (): AskToSendResult => {
          const before = find(input.id);
          if (before !== undefined && !mayBeginAgain(before)) {
            return { kind: "asked_before", send: before, question: null };
          }
          const refusal = refusalInTx(input);
          if (refusal !== null) return { kind: refusal };
          const asked = args.askQuestionInTx({
            id: input.id,
            fromRunId: input.runId,
            onlyPerson: true,
            body: `${studioSendQuestion(input.place)}\n\n${input.text}`,
            payload: studioSendQuestionPayload,
          });
          if (asked.kind === "picture_gone") return { kind: "run_ended" };
          if (asked.kind !== "asked" && asked.kind !== "asked_before") return { kind: asked.kind };
          insertInTx(input, "waiting");
          return { kind: "asked", send: get(input.id), question: asked.question };
        }),
      ),

    /** What changed about one that still waits. */
    updateWorkspaceSend: (input: {
      readonly id: string;
      readonly place: StudioWorkspaceSend["place"];
      readonly isUnsure: boolean;
    }): SavedWorkspaceSend =>
      runOp("update_workspace_send", () => {
        updateStmt.run(JSON.stringify(input.place), input.isUnsure ? 1 : 0, input.id);
        return get(input.id);
      }),

    /**
     * Records what became of one, once, and gives its thread the person's `answer`. A question
     * closed meanwhile takes none; one that was sent is recorded all the same, because it was.
     */
    settleWorkspaceSend: (input: {
      readonly id: string;
      readonly outcome: WorkspaceSendOutcome;
      /** For one the person was asked about: what its agent is told. */
      readonly answer?: string;
    }): { readonly send: SavedWorkspaceSend; readonly answer: StudioThreadMessage | null } =>
      runOp("settle_workspace_send", () =>
        inStudioTransaction(db, () => {
          const { id, outcome } = input;
          const before = get(id);
          const isLate = before.isAsked && !before.isOpen;
          if (
            (before.status !== "sending" && before.status !== "waiting") ||
            (isLate && outcome.status !== "sent")
          ) {
            throw new StudioInvalidTransitionError({
              entity: "workspace_send",
              id,
              from: isLate ? "closed" : before.status,
              to: outcome.status,
              reason: "already_settled",
            });
          }
          // Before the send is settled, which closes its question.
          const answer =
            before.isOpen && input.answer !== undefined
              ? args.addThreadMessageInTx({
                  fromChatId: null,
                  toChatId: before.chatId,
                  kind: "answer",
                  body: input.answer,
                  payload: { outcome: "send" },
                  inReplyTo: id,
                })
              : null;
          const sent = outcome.status === "sent" ? outcome : null;
          settleStmt.run(
            outcome.status,
            sent === null ? null : JSON.stringify(sent.place),
            sent?.text ?? null,
            outcome.status === "failed" ? outcome.failure : null,
            sent?.messageId ?? null,
            sent?.at ?? nowIso(),
            id,
          );
          return { send: get(id), answer };
        }),
      ),

    /** Before its agent is told a word of a private place. */
    notePrivateRead: (input: {
      readonly chatId: string;
      readonly placeId: string;
      readonly kind: StudioPrivateRead["kind"];
      readonly label: string;
    }): void =>
      runOp("note_private_read", () => {
        noteReadStmt.run(input.chatId, input.placeId, input.kind, input.label, nowIso());
      }),

    /** Before its agent is told what was said in these threads. */
    inheritPrivateReads: (chatId: string, fromChatIds: ReadonlyArray<string>): void =>
      runOp("inherit_private_reads", () => {
        if (fromChatIds.length > 0) inheritStmt.run(chatId, JSON.stringify(fromChatIds));
      }),

    /** Its own reads first, the newest first. */
    listPrivateReads: (chatId: string): ReadonlyArray<StudioPrivateRead> =>
      runOp("list_private_reads", () =>
        listReadsStmt.all(chatId).map((row) => {
          const read = decodeSafe(dbPath, "corrupt_private_read_row", decodePrivateRead, row);
          return {
            placeId: read.place_id,
            kind: read.kind,
            label: read.label,
            isThroughThread: read.is_through_thread === 1,
          };
        }),
      ),
  };
};
