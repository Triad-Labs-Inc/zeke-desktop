import {
  type EditBoardWithAgentRequest,
  type EditDeckWithAgentRequest,
  type EditDocWithAgentRequest,
  type EditWorkbookWithAgentRequest,
  type StudioThreadMessage,
  zekeMaxSpaceEditsPerRun,
} from "@zeke/shared";
import { personalPlace } from "@zeke/shared/agentSpaceReading";
import { docKinds } from "@zeke/shared/docRules";
import { isTerminalRunStatus } from "@zeke/shared/studioState";
import {
  type StudioSpaceEdit,
  studioSpaceEditQuestion,
  studioSpaceEditQuestionPayload,
  studioSpaceEditReason,
} from "@zeke/shared/studioSpaceEdits";
import { Schema } from "effect";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AskQuestionInput, AskQuestionResult, AskRefusal } from "./studioQuestionOps.ts";
import {
  decodeRunStatus,
  decodeSafe,
  inStudioTransaction,
  nowIso,
  parseJsonColumn,
  readTextColumn,
  type SqlRow,
} from "./studioRows.ts";
import { StudioInvalidTransitionError, StudioNotFoundError } from "./studioStoreErrors.ts";
import { type AddThreadMessageInput, isOpenQuestionSql } from "./studioThreadMessageOps.ts";

/**
 * What agents change in docs of any kind, in Spaces and in Personal, from before it leaves until
 * what became of it is
 * known, and what they asked the person to allow. One that waits is a question of its thread too, with
 * the same id, as a message to send is (`studioWorkspaceSendOps.ts`).
 *
 * The operations are kept only while they may still have to be sent: what a doc said and says
 * is the server's to keep.
 */

export type SpaceDocEditWork = Pick<EditDocWithAgentRequest, "ops" | "seen">;
export type SpaceBoardEditWork = Pick<EditBoardWithAgentRequest, "boardOps" | "title" | "seen">;
export type SpaceDeckEditWork = Pick<EditDeckWithAgentRequest, "slideOps" | "title" | "seen">;
export type SpaceWorkbookEditWork = Pick<
  EditWorkbookWithAgentRequest,
  "sheetOps" | "title" | "seen"
>;

/** What is sent to the server, and has to be the same for every try. */
export type SpaceEditWork =
  SpaceDocEditWork | SpaceBoardEditWork | SpaceDeckEditWork | SpaceWorkbookEditWork;

export interface SpaceEditInput extends Pick<
  StudioSpaceEdit,
  "id" | "chatId" | "runId" | "docId" | "docKind" | "title" | "spaceName" | "agent"
> {
  /** `null` in Personal. */
  readonly spaceId: string | null;
}

export interface SavedSpaceEdit extends StudioSpaceEdit {
  /** `null` in Personal. */
  readonly spaceId: string | null;
  /** The server does a call once, and remembers one it refused: each time it is begun has its own. */
  readonly callId: string;
  /** For one that waited for the person: whether they can still allow or decline it. */
  readonly isOpen: boolean;
}

/**
 * A doc the person tagged in the words that began `runId`, and the Space it was in then; `null`
 * for Personal.
 */
export interface TaggedDoc {
  readonly runId: string;
  readonly docId: string;
  readonly spaceId: string | null;
}

/** `space_id` takes no NULL, and no Space's id is this one: a Space's is a UUID. */
const spaceColumnOf = (spaceId: string | null): string => spaceId ?? personalPlace.id;
const spaceIdIn = (column: string): string | null => (column === personalPlace.id ? null : column);

export type BeginSpaceEditResult =
  | { readonly kind: "begun"; readonly edit: SavedSpaceEdit }
  /** An earlier try of the same call saved it. */
  | { readonly kind: "before"; readonly edit: SavedSpaceEdit }
  | { readonly kind: "too_many_edits" | "run_ended" };

export type AskToEditResult =
  | {
      readonly kind: "asked" | "asked_before";
      readonly edit: SavedSpaceEdit;
      readonly question: StudioThreadMessage | null;
    }
  | { readonly kind: "too_many_edits" | AskRefusal };

/** What became of one. */
export type SpaceEditOutcome =
  | { readonly status: "edited"; readonly title: string }
  | { readonly status: "changed_first"; readonly changedBy: ReadonlyArray<string> }
  | { readonly status: "view_only"; readonly failure: string }
  | { readonly status: "failed"; readonly failure: string }
  | { readonly status: "refused" | "declined" };

/** Why one could not even be tried. */
export type SpaceEditNote =
  | Extract<SpaceEditOutcome, { status: "view_only" | "changed_first" }>
  | { readonly status: "no_access" };

const decodeColumns = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.String,
    chat_id: Schema.String,
    run_id: Schema.String,
    status: Schema.Literals([
      "editing",
      "waiting",
      "edited",
      "declined",
      "changed_first",
      "view_only",
      "no_access",
      "refused",
      "failed",
    ]),
    is_asked: Schema.Literals([0, 1]),
    is_unsure: Schema.Literals([0, 1]),
    call_id: Schema.String,
    agent: Schema.String,
    doc_id: Schema.NullOr(Schema.String),
    doc_kind: Schema.Literals(docKinds),
    title: Schema.String,
    space_id: Schema.String,
    space_name: Schema.String,
    failure: Schema.NullOr(Schema.String),
    created_at: Schema.String,
    settled_at: Schema.NullOr(Schema.String),
    is_open: Schema.Literals([0, 1]),
  }),
);
const decodeNames = Schema.decodeUnknownSync(Schema.Array(Schema.String));

/** The person's answer to one is the last word on it; else nothing was changed, and trying is safe. */
const mayBeginAgain = ({ status, isAsked }: SavedSpaceEdit): boolean =>
  !isAsked &&
  (status === "changed_first" ||
    status === "view_only" ||
    status === "refused" ||
    status === "failed");

const changedByOf = (outcome: SpaceEditOutcome | SpaceEditNote): string | null =>
  outcome.status === "changed_first" ? JSON.stringify(outcome.changedBy) : null;
const failureOf = (outcome: SpaceEditOutcome | SpaceEditNote): string | null =>
  outcome.status === "view_only" || outcome.status === "failed" ? outcome.failure : null;

export const makeSpaceEditOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
  readonly askQuestionInTx: (input: AskQuestionInput) => AskQuestionResult;
  readonly addThreadMessageInTx: (input: AddThreadMessageInput) => StudioThreadMessage;
}) => {
  const { db, dbPath, runOp } = args;

  const selectSql = `
    SELECT e.id, e.chat_id, e.run_id, e.status, e.is_asked, e.is_unsure, e.call_id, e.agent,
           e.doc_id, e.doc_kind, e.title, e.space_id, e.space_name, e.changed_by_json, e.failure,
           e.created_at, e.settled_at,
           EXISTS (
             SELECT 1 FROM thread_messages q WHERE q.id = e.id AND ${isOpenQuestionSql("q")}
           ) AS is_open
      FROM space_edits e`;
  const selectStmt = db.prepare(`${selectSql} WHERE e.id = ?`);
  const listStmt = db.prepare(
    `${selectSql} WHERE e.chat_id = ? AND e.status <> 'refused'
      ORDER BY e.created_at ASC, e.rowid ASC`,
  );
  const selectWorkStmt = db.prepare("SELECT work_json FROM space_edits WHERE id = ?");
  // One that changed nothing takes nobody's attention from the rest.
  const countStmt = db.prepare(
    `SELECT count(*) AS count FROM space_edits
      WHERE run_id = ? AND id <> ? AND status IN ('editing', 'waiting', 'edited', 'declined')`,
  );
  const selectRunStmt = db.prepare("SELECT status FROM runs WHERE run_id = ? AND chat_id = ?");
  // Only by the same call, for one that changed nothing (`mayBeginAgain`).
  const insertStmt = db.prepare(`
    INSERT INTO space_edits
      (id, chat_id, run_id, status, is_asked, call_id, agent, doc_id, title, space_id, space_name,
       work_json, created_at, settled_at, doc_kind)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      status = excluded.status, is_asked = excluded.is_asked, call_id = excluded.call_id,
      title = excluded.title, space_id = excluded.space_id, space_name = excluded.space_name,
      work_json = excluded.work_json, changed_by_json = NULL, failure = NULL,
      created_at = excluded.created_at, settled_at = excluded.settled_at
    WHERE space_edits.is_asked = 0
      AND space_edits.status IN ('changed_first', 'view_only', 'no_access', 'refused', 'failed')`);
  const updateStmt = db.prepare(
    `UPDATE space_edits SET title = ?, space_id = ?, space_name = ?, is_unsure = ?
      WHERE id = ? AND status = 'waiting'`,
  );
  const whyStmt = db.prepare(
    `UPDATE space_edits SET changed_by_json = ?, failure = ?
      WHERE id = ? AND status IN ('changed_first', 'view_only', 'no_access')`,
  );
  const settleStmt = db.prepare(`
    UPDATE space_edits
       SET status = ?, title = coalesce(?, title), changed_by_json = ?, failure = ?,
           settled_at = ?, is_unsure = 0, work_json = NULL
     WHERE id = ? AND status IN ('editing', 'waiting')`);

  const insertTaggedStmt = db.prepare(
    "INSERT OR IGNORE INTO tagged_docs (run_id, doc_id, space_id) VALUES (?, ?, ?)",
  );
  const listTaggedStmt = db.prepare(
    `SELECT t.run_id, t.doc_id, t.space_id FROM tagged_docs t JOIN runs r ON r.run_id = t.run_id
      WHERE r.chat_id = ?`,
  );

  const decode = (row: SqlRow): SavedSpaceEdit => {
    const columns = decodeSafe(dbPath, "corrupt_space_edit_row", decodeColumns, row);
    const spaceId = spaceIdIn(columns.space_id);
    return {
      id: columns.id,
      chatId: columns.chat_id,
      runId: columns.run_id,
      status: columns.status,
      isAsked: columns.is_asked === 1,
      isUnsure: columns.is_unsure === 1,
      callId: columns.call_id,
      agent: columns.agent,
      docId: columns.doc_id,
      docKind: columns.doc_kind,
      title: columns.title,
      spaceId,
      spaceName: spaceId === null ? null : columns.space_name,
      changedBy:
        row.changed_by_json === null
          ? []
          : decodeSafe(
              dbPath,
              "corrupt_space_edit_changed_by",
              decodeNames,
              parseJsonColumn(dbPath, row.changed_by_json),
            ),
      failure: columns.failure,
      createdAt: columns.created_at,
      settledAt: columns.settled_at,
      isOpen: columns.is_open === 1,
    };
  };
  const find = (id: string): SavedSpaceEdit | undefined => {
    const row = selectStmt.get(id);
    return row === undefined ? undefined : decode(row);
  };
  const get = (id: string): SavedSpaceEdit => {
    const edit = find(id);
    if (edit === undefined) throw new StudioNotFoundError({ entity: "space_edit", id });
    return edit;
  };

  const insertInTx = (
    input: SpaceEditInput,
    status: "editing" | "waiting" | SpaceEditNote["status"],
    work: SpaceEditWork | null,
  ) => {
    const at = nowIso();
    insertStmt.run(
      input.id,
      input.chatId,
      input.runId,
      status,
      status === "waiting" ? 1 : 0,
      randomUUID(),
      input.agent,
      input.docId,
      input.title,
      spaceColumnOf(input.spaceId),
      input.spaceName ?? "",
      work === null ? null : JSON.stringify(work),
      at,
      work === null ? at : null,
      input.docKind,
    );
  };

  /** Why this run may change nothing more, or nothing at all. */
  const refusalInTx = ({ id, runId, chatId }: SpaceEditInput) => {
    const run = selectRunStmt.get(runId, chatId);
    const status = run === undefined ? undefined : decodeRunStatus(dbPath, run.status);
    if (status === undefined || isTerminalRunStatus(status) || status === "cancelling") {
      return "run_ended" as const;
    }
    return Number(countStmt.get(runId, id)?.count) >= zekeMaxSpaceEditsPerRun
      ? ("too_many_edits" as const)
      : null;
  };

  return {
    /** Written down once: where the doc went since changes nothing. */
    noteTaggedDoc: ({ runId, docId, spaceId }: TaggedDoc): void =>
      runOp("note_tagged_doc", () => {
        insertTaggedStmt.run(runId, docId, spaceColumnOf(spaceId));
      }),

    listTaggedDocs: (chatId: string): ReadonlyArray<TaggedDoc> =>
      runOp("list_tagged_docs", () =>
        listTaggedStmt.all(chatId).map((row) => ({
          runId: readTextColumn(dbPath, row.run_id, "corrupt_run_id"),
          docId: readTextColumn(dbPath, row.doc_id, "corrupt_tagged_doc"),
          spaceId: spaceIdIn(readTextColumn(dbPath, row.space_id, "corrupt_tagged_doc")),
        })),
      ),

    getSpaceEdit: (id: string): SavedSpaceEdit | undefined =>
      runOp("get_space_edit", () => find(id)),

    /** What one that is not settled sends; `null` for any other. */
    getSpaceEditWork: (id: string): SpaceEditWork | null =>
      runOp("get_space_edit_work", () => {
        const value = selectWorkStmt.get(id)?.work_json ?? null;
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written by `insertInTx` alone
        return value === null ? null : (parseJsonColumn(dbPath, value) as SpaceEditWork);
      }),

    /** What a thread's agent changed or asked to, oldest first, for the person. */
    listSpaceEdits: (chatId: string): ReadonlyArray<SavedSpaceEdit> =>
      runOp("list_space_edits", () => listStmt.all(chatId).map(decode)),

    /** Saves one that is made without asking, before it leaves. */
    beginSpaceEdit: (input: SpaceEditInput, work: SpaceEditWork): BeginSpaceEditResult =>
      runOp("begin_space_edit", () =>
        inStudioTransaction(db, (): BeginSpaceEditResult => {
          const before = find(input.id);
          if (before !== undefined && !mayBeginAgain(before)) {
            return { kind: "before", edit: before };
          }
          const refusal = refusalInTx(input);
          if (refusal !== null) return { kind: refusal };
          insertInTx(input, "editing", work);
          return { kind: "begun", edit: get(input.id) };
        }),
      ),

    /** Saves one for the person to allow or decline, with the question that shows it. */
    askToEdit: (input: SpaceEditInput, work: SpaceEditWork): AskToEditResult =>
      runOp("ask_to_edit", () =>
        inStudioTransaction(db, (): AskToEditResult => {
          const before = find(input.id);
          if (before !== undefined && !mayBeginAgain(before)) {
            return { kind: "asked_before", edit: before, question: null };
          }
          const refusal = refusalInTx(input);
          if (refusal !== null) return { kind: refusal };
          const asked = args.askQuestionInTx({
            id: input.id,
            fromRunId: input.runId,
            onlyPerson: true,
            body: `${studioSpaceEditQuestion(input)}\n\n${studioSpaceEditReason(input)}`,
            payload: studioSpaceEditQuestionPayload,
          });
          if (asked.kind === "picture_gone") return { kind: "run_ended" };
          if (asked.kind !== "asked" && asked.kind !== "asked_before") return { kind: asked.kind };
          insertInTx(input, "waiting", work);
          return { kind: "asked", edit: get(input.id), question: asked.question };
        }),
      ),

    /** Saves that one could not even be tried, for the person to see. */
    noteSpaceEdit: (input: SpaceEditInput, note: SpaceEditNote): SavedSpaceEdit =>
      runOp("note_space_edit", () =>
        inStudioTransaction(db, () => {
          insertInTx(input, note.status, null);
          whyStmt.run(changedByOf(note), failureOf(note), input.id);
          return get(input.id);
        }),
      ),

    /** What changed about one that still waits. */
    updateSpaceEdit: (
      input: Pick<SavedSpaceEdit, "id" | "title" | "spaceId" | "spaceName" | "isUnsure">,
    ): SavedSpaceEdit =>
      runOp("update_space_edit", () => {
        updateStmt.run(
          input.title,
          spaceColumnOf(input.spaceId),
          input.spaceName ?? "",
          input.isUnsure ? 1 : 0,
          input.id,
        );
        return get(input.id);
      }),

    /**
     * Records what became of one, once, and gives its thread the person's `answer`. A question
     * closed meanwhile takes none; one that was made is recorded all the same, because it was.
     */
    settleSpaceEdit: (input: {
      readonly id: string;
      readonly outcome: SpaceEditOutcome;
      /** For one the person was asked about: what its agent is told. */
      readonly answer?: string;
    }): { readonly edit: SavedSpaceEdit; readonly answer: StudioThreadMessage | null } =>
      runOp("settle_space_edit", () =>
        inStudioTransaction(db, () => {
          const { id, outcome } = input;
          const before = get(id);
          const isLate = before.isAsked && !before.isOpen;
          if (
            (before.status !== "editing" && before.status !== "waiting") ||
            (isLate && outcome.status !== "edited")
          ) {
            throw new StudioInvalidTransitionError({
              entity: "space_edit",
              id,
              from: isLate ? "closed" : before.status,
              to: outcome.status,
              reason: "already_settled",
            });
          }
          // Before the edit is settled, which closes its question.
          const answer =
            before.isOpen && input.answer !== undefined
              ? args.addThreadMessageInTx({
                  fromChatId: null,
                  toChatId: before.chatId,
                  kind: "answer",
                  body: input.answer,
                  payload: { outcome: "edit" },
                  inReplyTo: id,
                })
              : null;
          settleStmt.run(
            outcome.status,
            outcome.status === "edited" ? outcome.title : null,
            changedByOf(outcome),
            failureOf(outcome),
            nowIso(),
            id,
          );
          return { edit: get(id), answer };
        }),
      ),
  };
};
