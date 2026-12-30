import {
  applyStudioDocOps,
  docUpdateClientIds,
  readDocBlockEditors,
  readDocStateVector,
  renameStudioDocChanges,
  type StudioDocBlock,
  type StudioDocChanges,
  type StudioDocKeptChange,
  type StudioDocOpProblem,
  type StudioDocOpsAnswer,
  type StudioDocPlace,
  takeBackStudioDocRun,
} from "@zeke/doc-format/studioDocAgents";
import type { DocAgentOp } from "@zeke/shared";
import type { DocAgentUndoCounts } from "@zeke/shared/docAgentRunWords";
import { newestDocFormatVersionOf } from "@zeke/shared/docRules";
import type { StudioDocBlockNoun, StudioDocMark } from "@zeke/shared/studioDocRuns";
import * as Y from "yjs";
import type { AgentCallRow } from "./docRoomAgentRows.ts";
import type { AppendResult, DocRoomStorage } from "./docRoomStorage.ts";

/**
 * Agents' changes to a prose doc, and undoing them, in the doc's room: the
 * one place where a doc's changes happen one after another. The Worker says
 * who may (`docAgentRunRoutes.ts`), and tells Postgres what came of it. If
 * it cannot, the room still has it (`docRoomAgentRows.ts`) and answers the
 * same to the same call or Undo sent again, so neither is ever done twice.
 */

/** Which doc, as Postgres has it: a room nobody opened yet learns it here. */
export interface DocAgentDoc {
  readonly workspaceId: string;
  readonly docId: string;
  readonly formatVersion: number;
  readonly title: string;
  /** When Postgres read that the person may edit it (`DocAccess.readAtMicros`). */
  readonly readAtMicros: number;
}

export interface DocAgentCallRequest {
  readonly doc: DocAgentDoc;
  readonly callId: string;
  readonly runId: string;
  readonly userId: string;
  readonly ops: ReadonlyArray<DocAgentOp>;
  readonly seen: {
    readonly title: string | null;
    readonly blocks: ReadonlyArray<{ readonly id: string; readonly mark: string }>;
    readonly stateVector: Uint8Array | null;
  };
}

/** What a call made of the doc: JSON, kept until Postgres has it. */
export interface DocAgentCallBody {
  readonly changes: StudioDocChanges;
  readonly leftOut: Extract<StudioDocOpsAnswer, { ok: true }>["leftOut"];
  readonly lostComments: number;
}

export interface DocAgentCallHeld {
  readonly callId: string;
  readonly runId: string;
  readonly seq: number;
  readonly body: DocAgentCallBody;
}

/** What an Undo made of the doc. */
export interface DocAgentUndoBody {
  readonly counts: DocAgentUndoCounts & { readonly noun: StudioDocBlockNoun };
  readonly isEditorUnknown: boolean;
  readonly editorIds: ReadonlyArray<string>;
  readonly marks: ReadonlyArray<StudioDocMark>;
  readonly title: { readonly read: string; readonly back: string } | null;
  readonly renamed: ReadonlyArray<readonly [string, string]>;
  readonly places: ReadonlyArray<readonly [string, StudioDocPlace]>;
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
      readonly problems: ReadonlyArray<StudioDocOpProblem>;
      readonly blocks: ReadonlyArray<StudioDocBlock>;
      /** Who changed those blocks since the agent read them. */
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

/** `calls` on record as they read after an Undo that made blocks anew. */
export const followDocAgentUndo = (
  changes: StudioDocChanges,
  { renamed, places }: Pick<DocAgentUndoBody, "renamed" | "places">,
): StudioDocChanges =>
  renameStudioDocChanges([changes], new Map(renamed), new Map(places))[0] ?? changes;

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
const callBodyOf = (json: string) => JSON.parse(json) as DocAgentCallBody;
const undoBodyOf = (json: string) => JSON.parse(json) as DocAgentUndoBody;
const answerOf = (json: string) => JSON.parse(json) as DocAgentCallAnswer;
const changesOf = (json: string) => JSON.parse(json) as StudioDocChanges;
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
    return formatVersion > newestDocFormatVersionOf("doc") ? { kind: "unreadable" } : null;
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

  const changedBy = (
    snapshot: Uint8Array,
    blocks: ReadonlyArray<StudioDocBlock>,
    stateVector: Uint8Array | null,
  ): ReadonlyArray<string> => {
    const since = stateVector === null ? null : readDocStateVector(stateVector);
    if (since === null || blocks.length === 0) return [];
    const editors = readDocBlockEditors(snapshot, new Map(blocks.map(({ id }) => [id, since])));
    return [...usersOf([...editors.values()].flatMap((clientIds) => [...clientIds])).users];
  };

  /** Who edited the blocks of `kept` after the call that last changed them. */
  const editorsOf = (
    snapshot: Uint8Array,
    kept: ReadonlyArray<StudioDocKeptChange>,
    callIdOf: ReadonlyMap<unknown, string>,
    own: ReadonlySet<number>,
  ) => {
    const edited = kept.filter(({ reason }) => reason === "edited");
    const sinceOf = new Map<string, ReadonlyMap<number, number>>();
    let isUnknown = false;
    for (const { step, blockId } of edited) {
      const call = rows.call(callIdOf.get(step) ?? "");
      const since = call === undefined ? null : readDocStateVector(call.stateVector);
      if (blockId === null || since === null) isUnknown = true;
      else sinceOf.set(blockId, since);
    }
    const editors = readDocBlockEditors(snapshot, sinceOf);
    const users = new Set<string>();
    for (const blockId of sinceOf.keys()) {
      const wrote = [...(editors.get(blockId) ?? [])].filter((clientId) => !own.has(clientId));
      const found = usersOf(wrote);
      isUnknown ||= found.isUnknown || found.users.size === 0;
      for (const userId of found.users) users.add(userId);
    }
    return { editorIds: [...users], isEditorUnknown: isUnknown };
  };

  /** `applyCall`, for a call the room may do and has neither done nor refused. */
  const apply = (request: DocAgentCallRequest, now: number): DocAgentCallAnswer => {
    const { doc, callId, runId, userId } = request;
    if (rows.undo(runId) !== undefined) {
      return { kind: "runUndone", work: heldWork(new Set(), new Set()) };
    }

    const snapshot = storage.readSnapshot();
    let answer: StudioDocOpsAnswer;
    try {
      answer = applyStudioDocOps({ title: doc.title, update: snapshot }, request.ops, {
        title: request.seen.title,
        blocks: new Map(request.seen.blocks.map(({ id, mark }) => [id, mark])),
      });
    } catch {
      return { kind: "unreadable" };
    }
    if (!answer.ok) {
      return {
        kind: "refused",
        problems: answer.problems,
        blocks: answer.blocks,
        changedBy: answer.problems.some(({ code }) => code === "version_conflict")
          ? changedBy(snapshot, answer.blocks, request.seen.stateVector)
          : [],
      };
    }
    const { changes, change } = answer;
    if (changes.blocks.length === 0 && changes.title === null) return { kind: "unchanged" };
    const body: DocAgentCallBody = {
      changes,
      leftOut: answer.leftOut,
      lostComments: answer.lostCommentIds.length,
    };
    const json = JSON.stringify(body);
    if (isTooLong(json)) {
      return wholeProblem(
        "This changes more at once than can be undone. Nothing was changed: send it in parts.",
      );
    }
    const clientIds = docUpdateClientIds(change);
    const addCall = () =>
      rows.addCall({
        callId,
        runId,
        userId,
        body: json,
        stateVector: Y.encodeStateVectorFromUpdate(answer.doc.update),
        clientIds,
      });
    if (changes.blocks.length === 0) {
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
              (now_, { body }) => followDocAgentUndo(now_, body),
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
          readonly changes: StudioDocChanges;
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

      const snapshot = storage.readSnapshot();
      let back: ReturnType<typeof takeBackStudioDocRun>;
      try {
        back = takeBackStudioDocRun(
          { title, update: snapshot },
          own.map(({ changes }) => changes),
          [...others.values()].map((run) => run.map(({ changes }) => changes)),
        );
      } catch {
        return { kind: "unreadable" };
      }
      const callIdOf = new Map<unknown, string>(
        own.flatMap(({ callId, changes }) => changes.blocks.map((step) => [step, callId] as const)),
      );
      const ownClients = new Set(own.flatMap(({ callId }) => rows.call(callId)?.clientIds ?? []));
      const count = (reason: StudioDocKeptChange["reason"]) =>
        back.kept.filter((each) => each.reason === reason).length;
      const body: DocAgentUndoBody = {
        counts: {
          restored: back.restored,
          removed: back.removed,
          edited: count("edited"),
          tied: count("tied"),
          onlyCopy: count("onlyCopy"),
          stillThere: count("stillThere"),
          noun: back.noun,
          title: back.renaming,
        },
        ...editorsOf(snapshot, back.kept, callIdOf, ownClients),
        marks: back.kept.map(({ mark }) => mark),
        title: back.title === title ? null : { read: title, back: back.title },
        renamed: [...back.renamed],
        places: [...back.places],
      };
      const alongside = () => {
        rows.addUndo({ runId, userId, body: undoJson(body) });
        for (const row of held) {
          const call = row.runId === runId ? null : heldCall(row);
          if (call === null) continue;
          const changes = followDocAgentUndo(call.body.changes, body);
          if (changes !== call.body.changes) {
            rows.rewriteCall(row.callId, JSON.stringify({ ...call.body, changes }));
          }
        }
      };
      if (back.restored + back.removed === 0 && isEmptyUpdate(back.change)) {
        storage.transaction(alongside);
      } else {
        const stored = room.store(back.change, now, { editedBy: userId, alongside });
        if (stored === "invalid") return { kind: "unreadable" };
        if (stored === "too_large") return { kind: "tooLarge" };
        rows.noteClients(docUpdateClientIds(back.change), userId, now);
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

const isEmptyUpdate = (update: Uint8Array): boolean => {
  const { structs, ds } = Y.decodeUpdate(update);
  return structs.length === 0 && ds.clients.size === 0;
};
