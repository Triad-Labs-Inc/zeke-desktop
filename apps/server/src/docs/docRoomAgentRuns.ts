import { docUpdateClientIds, type StudioDocBlock } from "@zeke/doc-format/studioDocAgents";
import type { DocAgentEditRefused } from "@zeke/shared";
import { newestDocFormatVersionOf } from "@zeke/shared/docRules";
import {
  type AgentApplied,
  type AgentAsked,
  type AgentCallBody,
  type AgentChanges,
  type AgentDocKind,
  type AgentTakenBack,
  applyAgentOps,
  followAgentUndo,
  takeBackAgentRun,
} from "./docRoomAgentKinds.ts";
import type { AgentCallRow } from "./docRoomAgentRows.ts";
import type { AppendResult, DocRoomStorage } from "./docRoomStorage.ts";

/**
 * Agents' changes to a prose doc or a whiteboard, and undoing them, in the
 * doc's room: the one place where a doc's changes happen one after another.
 * What they are for each kind is in `docRoomAgentKinds.ts`. The Worker says
 * who may (`docAgentRunRoutes.ts`), and tells Postgres what came of it. If
 * it cannot, the room still has it (`docRoomAgentRows.ts`) and answers the
 * same to the same call or Undo sent again, so neither is ever done twice.
 */

/** Which doc, as Postgres has it: a room nobody opened yet learns it here. */
export interface DocAgentDoc {
  readonly workspaceId: string;
  readonly docId: string;
  readonly kind: AgentDocKind;
  readonly formatVersion: number;
  readonly title: string;
  /** When Postgres read that the person may edit it (`DocAccess.readAtMicros`). */
  readonly readAtMicros: number;
}

export type DocAgentCallRequest = AgentAsked & {
  readonly doc: DocAgentDoc;
  readonly callId: string;
  readonly runId: string;
  readonly userId: string;
};

export interface DocAgentCallHeld {
  readonly callId: string;
  readonly runId: string;
  readonly seq: number;
  readonly body: AgentCallBody;
}

/** What an Undo made of the doc. */
export interface DocAgentUndoBody extends Pick<
  AgentTakenBack,
  "counts" | "marks" | "renamed" | "places"
> {
  readonly isEditorUnknown: boolean;
  readonly editorIds: ReadonlyArray<string>;
  readonly title: { readonly read: string; readonly back: string } | null;
}

export interface DocAgentUndoHeld {
  readonly runId: string;
  readonly userId: string;
  readonly body: DocAgentUndoBody;
}

/** What Postgres may not have yet, oldest first. The calls come before the Undos. */
export interface DocAgentWorkHeld {
  readonly calls: ReadonlyArray<DocAgentCallHeld>;
  readonly undos: ReadonlyArray<DocAgentUndoHeld>;
}

type NotThere =
  /** The room holds another doc, or its doc was deleted. */
  | { readonly kind: "gone" }
  /** The room heard of the person's role after it was read here: read it again. */
  | { readonly kind: "checkAgain" }
  /** The doc is of a newer format than this server knows, or does not read. */
  | { readonly kind: "unreadable" };

export type DocAgentCallAnswer =
  | NotThere
  | { readonly kind: "done"; readonly call: DocAgentCallHeld }
  /** It was done so long ago that only that is known. */
  | { readonly kind: "doneBefore" }
  /** The doc read like this already. */
  | { readonly kind: "unchanged" }
  /** The run was undone meanwhile: the call belongs to a new one. */
  | { readonly kind: "runUndone"; readonly work: DocAgentWorkHeld }
  | {
      readonly kind: "refused";
      readonly problems: DocAgentEditRefused["problems"];
      readonly blocks: ReadonlyArray<StudioDocBlock>;
      /** Who changed what the problems are about since the agent read it. */
      readonly changedBy: ReadonlyArray<string>;
    };

export interface DocAgentUndoRequest {
  readonly doc: DocAgentDoc;
  readonly runId: string;
  readonly userId: string;
  /** The calls Postgres has, on the doc's every run, oldest first; `changes` as JSON. */
  readonly calls: ReadonlyArray<{
    readonly callId: string;
    readonly runId: string;
    readonly seq: number;
    readonly changes: string;
  }>;
  /** The runs Postgres knows were undone. */
  readonly undoneRunIds: ReadonlyArray<string>;
}

export type DocAgentUndoAnswer =
  | NotThere
  | { readonly kind: "undone"; readonly work: DocAgentWorkHeld }
  /** It was undone before, and Postgres has it. */
  | { readonly kind: "undoneBefore" }
  /** Nothing the run changed is on record. */
  | { readonly kind: "noRun" }
  | { readonly kind: "tooLarge" };

export interface DocAgentWorkSettledNotice {
  readonly callIds: ReadonlyArray<string>;
  /** The runs whose Undo it has. */
  readonly runIds: ReadonlyArray<string>;
}

/**
 * What the room knows of one call of a person: `refused` was turned down and stays so, `absent`
 * never came yet, and `unknown` may be one of those it forgot.
 */
export type DocAgentCallState = "applied" | "refused" | "absent" | "unknown";

/** Most of one row's text in the room's SQLite, which takes 2 MB. */
const maxBodyBytes = 1_500_000;

const isTooLong = (json: string) =>
  json.length > maxBodyBytes ||
  (json.length * 3 > maxBodyBytes && new TextEncoder().encode(json).length > maxBodyBytes);

const wholeProblem = (message: string): DocAgentCallAnswer => ({
  kind: "refused",
  problems: [{ index: null, op: null, code: "limit_exceeded", message }],
  blocks: [],
  changedBy: [],
});

/** What an Undo keeps for Postgres, without the older words where they are too many for a row. */
const undoJson = (body: DocAgentUndoBody): string => {
  const json = JSON.stringify(body);
  if (!isTooLong(json)) return json;
  const marks = body.marks.map((mark) => ({ ...mark, before: null }));
  const short = JSON.stringify({ ...body, marks });
  return isTooLong(short) ? JSON.stringify({ ...body, marks: [] }) : short;
};

// What the room wrote itself, so it reads as it was written.
/* oxlint-disable typescript/no-unsafe-type-assertion */
const callBodyOf = (json: string) => JSON.parse(json) as AgentCallBody;
const undoBodyOf = (json: string) => JSON.parse(json) as DocAgentUndoBody;
const answerOf = (json: string) => JSON.parse(json) as DocAgentCallAnswer;
const changesOf = (json: string) => JSON.parse(json) as AgentChanges;
/* oxlint-enable typescript/no-unsafe-type-assertion */

const heldCall = ({ callId, runId, seq, body }: AgentCallRow): DocAgentCallHeld | null =>
  body === null ? null : { callId, runId, seq, body: callBodyOf(body) };

/** An answer to remember, without the doc's words where they are too many for a row. */
const answerJson = (answer: DocAgentCallAnswer): string => {
  const json = JSON.stringify(answer);
  return isTooLong(json) ? JSON.stringify({ ...answer, blocks: [] }) : json;
};

export const makeDocRoomAgentRuns = (room: {
  readonly storage: DocRoomStorage;
  /** Whether the room holds this doc, or now does. */
  readonly admit: (doc: DocAgentDoc, now: number) => boolean;
  /** Whether the room heard of the person's role since it was read at `readAtMicros`. */
  readonly isStale: (userId: string, readAtMicros: number, now: number) => boolean;
  /** Stores an edit with what belongs to it, and sends it to everyone who has the doc open. */
  readonly store: (
    update: Uint8Array,
    now: number,
    options: { readonly editedBy: string; readonly alongside: () => void },
  ) => AppendResult["kind"];
}) => {
  const { storage } = room;
  const rows = storage.agentRows;
  const notThere = (doc: DocAgentDoc, userId: string, now: number): NotThere | null => {
    if (!room.admit(doc, now)) return { kind: "gone" };
    if (room.isStale(userId, doc.readAtMicros, now)) return { kind: "checkAgain" };
    const formatVersion = storage.readMeta()?.formatVersion ?? doc.formatVersion;
    return formatVersion > newestDocFormatVersionOf(doc.kind) ? { kind: "unreadable" } : null;
  };

  const heldWork = (
    knownCalls: ReadonlySet<string>,
    knownUndos: ReadonlySet<string>,
  ): DocAgentWorkHeld => ({
    calls: rows
      .heldCalls()
      .flatMap((row) => (knownCalls.has(row.callId) ? [] : (heldCall(row) ?? []))),
    undos: rows
      .heldUndos()
      .flatMap(({ runId, userId, body }) =>
        body === null || knownUndos.has(runId) ? [] : [{ runId, userId, body: undoBodyOf(body) }],
      ),
  });

  const usersOf = (clientIds: Iterable<number>) => {
    const users = new Set<string>();
    let isUnknown = false;
    for (const clientId of clientIds) {
      const userId = rows.userOfClient(clientId);
      if (userId === undefined) isUnknown = true;
      else users.add(userId);
    }
    return { users, isUnknown };
  };

  /** Whose the copies in `editors` were that are not the run's own, and whether anyone stays unnamed. */
  const editorsOf = (editors: AgentTakenBack["editors"], own: ReadonlySet<number>) => {
    const users = new Set<string>();
    let isEditorUnknown = false;
    for (const copies of editors) {
      const found = usersOf([...(copies ?? [])].filter((clientId) => !own.has(clientId)));
      isEditorUnknown ||= found.isUnknown || found.users.size === 0;
      for (const userId of found.users) users.add(userId);
    }
    return { editorIds: [...users], isEditorUnknown };
  };

  /** `applyCall`, for a call the room may do and has neither done nor refused. */
  const apply = (request: DocAgentCallRequest, now: number): DocAgentCallAnswer => {
    const { doc, callId, runId, userId } = request;
    if (rows.undo(runId) !== undefined) {
      return { kind: "runUndone", work: heldWork(new Set(), new Set()) };
    }

    let applied: AgentApplied;
    try {
      applied = applyAgentOps({ title: doc.title, update: storage.readSnapshot() }, request);
    } catch {
      return { kind: "unreadable" };
    }
    if (applied.kind === "unchanged") return applied;
    if (applied.kind === "refused") {
      return { ...applied, changedBy: [...usersOf(applied.changedBy).users] };
    }
    const { change, stateVector } = applied;
    const json = JSON.stringify(applied.body);
    if (isTooLong(json)) {
      return wholeProblem(
        "This changes more at once than can be undone. Nothing was changed: send it in parts.",
      );
    }
    const clientIds = change === null ? [] : docUpdateClientIds(change);
    const addCall = () =>
      rows.addCall({ callId, runId, userId, body: json, stateVector, clientIds });
    if (change === null) {
      storage.transaction(addCall);
    } else {
      const stored = room.store(change, now, { editedBy: userId, alongside: addCall });
      if (stored === "invalid") return { kind: "unreadable" };
      if (stored === "too_large") {
        return wholeProblem("The doc has no room for this. Delete something first.");
      }
      rows.noteClients(clientIds, userId, now);
    }
    const call = heldCall(rows.call(callId)!);
    return call === null ? { kind: "doneBefore" } : { kind: "done", call };
  };

  return {
    /** Applies an agent's operations to the doc as it is: all of them, or none and why. */
    applyCall: (request: DocAgentCallRequest, now: number): DocAgentCallAnswer => {
      const missing = notThere(request.doc, request.userId, now);
      if (missing !== null && missing.kind !== "unreadable") return missing;
      const { callId, userId } = request;
      const known = rows.call(callId);
      if (known !== undefined) {
        const call = heldCall(known);
        return call === null ? { kind: "doneBefore" } : { kind: "done", call };
      }
      const refused = rows.refusedCall(callId);
      if (refused !== undefined) return answerOf(refused.answer);
      const answer = missing ?? apply(request, now);
      if (
        answer.kind === "refused" ||
        answer.kind === "unchanged" ||
        answer.kind === "unreadable"
      ) {
        // One sent again must stay so, also once the room slept: the first answer may have
        // taken it off Postgres's record, and a change with no record could never be undone.
        rows.addRefusedCall(callId, userId, answerJson(answer));
      }
      return answer;
    },

    /** Of calls whose answer was lost, those Postgres can still be told of, oldest first. */
    callsDone: (callIds: ReadonlyArray<string>): ReadonlyArray<DocAgentCallHeld> =>
      storage.readMeta() === undefined
        ? []
        : callIds
            .flatMap((callId) => {
              const row = rows.call(callId);
              return row === undefined ? [] : (heldCall(row) ?? []);
            })
            .toSorted((a, b) => a.seq - b.seq),

    /** What became of one call of `userId`; anyone else's is as unknown here as one that never came. */
    callState: (callId: string, userId: string): DocAgentCallState => {
      if (storage.readMeta() === undefined) return "absent";
      if (rows.call(callId)?.userId === userId) return "applied";
      if (rows.refusedCall(callId)?.userId === userId) return "refused";
      return rows.hasForgottenCalls() ? "unknown" : "absent";
    },

    /** Takes back what a run changed, as far as nobody edited it since; once only. */
    undoRun: (request: DocAgentUndoRequest, now: number): DocAgentUndoAnswer => {
      const { doc, runId, userId } = request;
      const missing = notThere(doc, userId, now);
      if (missing !== null) return missing;
      const knownCalls = new Set(request.calls.map(({ callId }) => callId));
      const knownUndos = new Set(request.undoneRunIds);
      storage.transaction(() => rows.settled([...knownCalls], request.undoneRunIds, now));
      const known = rows.undo(runId);
      if (known !== undefined) {
        return known.body === null
          ? { kind: "undoneBefore" }
          : { kind: "undone", work: heldWork(knownCalls, knownUndos) };
      }

      // Postgres may lack the last calls, and the ids that the last Undos gave.
      const held = rows.heldCalls();
      const heldUndos = heldWork(knownCalls, knownUndos).undos;
      const calls = new Map(
        request.calls.map(({ callId, runId: of, seq, changes }) => [
          callId,
          {
            callId,
            runId: of,
            seq,
            changes: heldUndos.reduce(
              (now_, { body }) => followAgentUndo(now_, body),
              changesOf(changes),
            ),
          },
        ]),
      );
      for (const row of held) {
        // What is settled says whether its title became the doc's.
        if (knownCalls.has(row.callId)) continue;
        const call = heldCall(row);
        if (call !== null) calls.set(call.callId, { ...call, changes: call.body.changes });
      }
      // Postgres settles what it lacks before this Undo. So the title to take back is the one it
      // has then, by the rule of `settleDocAgentWork`: what a call read must be what is there.
      let { title } = doc;
      const ordered: Array<
        Pick<DocAgentCallHeld, "callId" | "runId"> & {
          readonly changes: AgentChanges;
        }
      > = [];
      for (const call of [...calls.values()].toSorted((a, b) => a.seq - b.seq)) {
        const named = knownCalls.has(call.callId) ? null : call.changes.title;
        const isRenamed = named?.before === title;
        ordered.push(
          named === null || isRenamed
            ? call
            : { ...call, changes: { ...call.changes, title: null } },
        );
        if (named !== null && isRenamed) title = named.after;
      }
      for (const { body } of heldUndos) if (body.title?.read === title) title = body.title.back;
      const own = ordered.filter((call) => call.runId === runId);
      if (own.length === 0) return { kind: "noRun" };
      const others = Map.groupBy(
        ordered.filter((call) => call.runId !== runId),
        (call) => call.runId,
      );

      const ownClients = new Set(own.flatMap(({ callId }) => rows.call(callId)?.clientIds ?? []));
      let back: AgentTakenBack | null;
      try {
        back = takeBackAgentRun(
          doc.kind,
          { title, update: storage.readSnapshot() },
          own.map(({ callId, changes }) => ({
            changes,
            stateVector: rows.call(callId)?.stateVector ?? null,
          })),
          [...others.values()].map((run) => run.map(({ changes }) => changes)),
          { own: ownClients, undone: rows.undoneClients() },
        );
      } catch {
        return { kind: "unreadable" };
      }
      if (back === null) return { kind: "tooLarge" };
      const { change, counts, marks, renamed, places } = back;
      const body: DocAgentUndoBody = {
        counts,
        ...editorsOf(back.editors, ownClients),
        marks,
        title: back.title === title ? null : { read: title, back: back.title },
        renamed,
        places,
      };
      const clientIds = change === null ? [] : docUpdateClientIds(change);
      const alongside = () => {
        rows.addUndo({ runId, userId, body: undoJson(body), clientIds });
        for (const row of held) {
          const call = row.runId === runId ? null : heldCall(row);
          if (call === null) continue;
          const changes = followAgentUndo(call.body.changes, body);
          if (changes !== call.body.changes) {
            rows.rewriteCall(row.callId, JSON.stringify({ ...call.body, changes }));
          }
        }
      };
      if (change === null) {
        storage.transaction(alongside);
      } else {
        const stored = room.store(change, now, { editedBy: userId, alongside });
        if (stored === "invalid") return { kind: "unreadable" };
        if (stored === "too_large") return { kind: "tooLarge" };
        rows.noteClients(clientIds, userId, now);
      }
      return { kind: "undone", work: heldWork(knownCalls, knownUndos) };
    },

    /** Postgres has these calls and Undos now. */
    settled: (work: DocAgentWorkSettledNotice, now: number) => {
      if (storage.readMeta() === undefined) return;
      storage.transaction(() => rows.settled(work.callIds, work.runIds, now));
    },
  };
};
