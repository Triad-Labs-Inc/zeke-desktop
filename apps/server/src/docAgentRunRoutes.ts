import type {
  DocAccess,
  DocAgentCallDone,
  DocAgentDocRead,
  DocAgentRunDetailRow,
  DocAgentRunRow,
  DocAgentUndoDone,
} from "@zeke/db";
import { shownSpaceDeckChanges } from "@zeke/doc-format/spaceDeckAgents";
import { shownSpaceWorkbookChanges } from "@zeke/doc-format/spaceWorkbookAgents";
import { shownSpaceBoardChanges } from "@zeke/doc-format/studioBoardAgents";
import { shownStudioDocChanges, writtenDocBlocks } from "@zeke/doc-format/studioDocAgents";
import {
  BoardAgentEdited,
  DeckAgentEdited,
  DocAgentCallCheck,
  DocAgentChangeTooLarge,
  DocAgentEdited,
  DocAgentEditRefused,
  docAgentEditMaxBytes,
  type DocAgentRun,
  DocAgentRunDetail,
  DocAgentRunList,
  type DocAgentRunMark,
  EditBoardWithAgentRequest,
  EditDeckWithAgentRequest,
  EditDocWithAgentRequest,
  EditWorkbookWithAgentRequest,
  InvalidWorkspaceRequest,
  WorkbookAgentEdited,
} from "@zeke/shared/Server";
import { docAgentChangeCount } from "@zeke/shared/docAgentRunWords";
import { canEditWithDocRole } from "@zeke/shared/docRules";
import type { StudioDocMark } from "@zeke/shared/studioDocRuns";
import { ByteSize, DateTime, Effect, Result, Schema } from "effect";
import { Base64 } from "effect/encoding";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { DocRooms } from "./DocRooms.ts";
import { docAgentRunNotFound, docNotFound, Docs } from "./Docs.ts";
import {
  type AgentAsked,
  type AgentCallBody,
  type AgentChanges,
  boardMark,
  deckMark,
  followAgentUndo,
  isBoardChanges,
  isDeckChanges,
  isProseChanges,
  isWorkbookChanges,
  workbookMark,
} from "./docs/docRoomAgentKinds.ts";
import type {
  DocAgentCallHeld,
  DocAgentDoc,
  DocAgentUndoBody,
  DocAgentWorkHeld,
} from "./docs/docRoomAgentRuns.ts";
import {
  answerFailures,
  decodeJsonBody,
  decodeSegment,
  privateResponse,
  requireJsonContentType,
} from "./jsonRoutes.ts";
import { liveUnavailable, Rooms } from "./Rooms.ts";
import { signedInDocAccess } from "./signedInRequests.ts";
import { tellDocsChanged } from "./tellRooms.ts";

/**
 * The routes of what agents changed in a Space's doc of any kind, under
 * `/api/workspaces/<id>/docs/<docId>` (the paths are in `DocAgentRuns.ts`
 * of `@zeke/shared`):
 *
 * - `GET agent-runs`: the runs, the latest first, to everyone who has the doc.
 * - `POST agent-runs`: an agent's operations, for a person who may edit it, and
 *   only in the Space they are meant for.
 * - `GET agent-runs/calls/<callId>`: what became of a call of the person's own
 *   whose answer never came.
 * - `GET agent-runs/<runId>`: one run with where its changes are. What a
 *   block, a slide or a cell said before goes only to those who may edit the doc, as its older
 *   versions do (`docVersionRoutes.ts`); what a whiteboard's item was goes to
 *   nobody.
 * - `POST agent-runs/<runId>/undo`: takes a run back, whoever's agent it
 *   was, for anyone who may edit the doc.
 *
 * The doc's room changes the doc and Postgres keeps the record, so a change
 * takes three steps: Postgres notes the call and checks the person may edit
 * the doc, the room does it (once, however often it is asked), and Postgres
 * settles what the room did. A request that dies in between leaves a call
 * the next list settles, and an Undo the next press settles.
 */

const EditAnswer = Schema.Union([
  DocAgentEdited,
  BoardAgentEdited,
  DeckAgentEdited,
  WorkbookAgentEdited,
  DocAgentEditRefused,
]);
type EditAnswer = typeof EditAnswer.Type;

const encodeEditAnswer = HttpServerResponse.schemaJson(EditAnswer);
const encodeCallCheck = HttpServerResponse.schemaJson(DocAgentCallCheck);
const encodeRunList = HttpServerResponse.schemaJson(DocAgentRunList);
const encodeRunDetail = HttpServerResponse.schemaJson(DocAgentRunDetail);

const invalidEdit = new InvalidWorkspaceRequest({
  message:
    "An agent's change needs a call id, a run, the agent's name, the doc's Space, operations and what it read.",
});

const unreadableDoc = new InvalidWorkspaceRequest({
  message: "This doc was saved in a newer format than this server knows, or does not read.",
});

const noRoomToUndo = new DocAgentChangeTooLarge({
  message: "The doc has no room for what was there before. Delete something first.",
});

/** How often a change starts over because an Undo or a new role came in between. */
const maxAttempts = 3;

// JSON this server wrote itself, kept as text in Postgres.
/* oxlint-disable typescript/no-unsafe-type-assertion */
const changesOf = (json: string) => JSON.parse(json) as AgentChanges;
const marksOf = (json: string) => JSON.parse(json) as ReadonlyArray<StudioDocMark>;
const summaryOf = (json: string) => JSON.parse(json) as DocAgentRun["summary"];
type Undone = DocAgentUndoBody["counts"] & Pick<DocAgentUndoBody, "isEditorUnknown">;
const undoneOf = (json: string) => JSON.parse(json) as Undone;
/* oxlint-enable typescript/no-unsafe-type-assertion */

/** What a run's calls changed, all in all, and where. */
const shownChanges = (
  access: DocAccess,
  json: ReadonlyArray<string>,
): {
  readonly summary: DocAgentRun["summary"];
  readonly marks: ReadonlyArray<StudioDocMark>;
} => {
  const changes = json.map(changesOf);
  switch (access.docKind) {
    case "doc":
      return shownStudioDocChanges(changes.filter(isProseChanges));
    case "whiteboard": {
      const { summary, marks } = shownSpaceBoardChanges(changes.filter(isBoardChanges));
      return { summary, marks: marks.map(boardMark) };
    }
    case "slides": {
      const { summary, marks } = shownSpaceDeckChanges(changes.filter(isDeckChanges));
      return { summary, marks: marks.map(deckMark) };
    }
    case "sheets": {
      const { summary, marks } = shownSpaceWorkbookChanges(changes.filter(isWorkbookChanges));
      return { summary, marks: marks.map(workbookMark) };
    }
  }
  return access.docKind satisfies never;
};

const toCallDone = ({ callId, runId, seq, body }: DocAgentCallHeld): DocAgentCallDone => ({
  callId,
  runId,
  seq,
  title: body.changes.title,
  changes: (isRenamed) =>
    JSON.stringify(isRenamed ? body.changes : { ...body.changes, title: null }),
});

const toUndoDone = ({
  runId,
  userId,
  body,
}: DocAgentWorkHeld["undos"][number]): DocAgentUndoDone => {
  const renamed = new Map(body.renamed);
  const idNow = (id: string) => renamed.get(id) ?? id;
  return {
    runId,
    userId,
    title: body.title,
    result: (isTitleBack) => {
      const title =
        body.counts.title === "restored" && body.title !== null && !isTitleBack
          ? "kept"
          : body.counts.title;
      const undone: Undone = { ...body.counts, title, isEditorUnknown: body.isEditorUnknown };
      return JSON.stringify(undone);
    },
    marks: JSON.stringify(body.marks),
    editorIds: body.editorIds,
    followChanges: (json) => {
      const changes = changesOf(json);
      const now = followAgentUndo(changes, body);
      return now === changes ? json : JSON.stringify(now);
    },
    followMarks: (json) =>
      renamed.size === 0
        ? json
        : JSON.stringify(
            marksOf(json).map((mark) => ({
              ...mark,
              blockId: mark.blockId === null ? null : idNow(mark.blockId),
              above: mark.above.map(idNow),
              below: mark.below.map(idNow),
            })),
          ),
  };
};

/** Has Postgres settle what the room did, and tells the room and everyone who has the doc. */
const settle = (access: DocAccess, work: DocAgentWorkHeld) =>
  Effect.gen(function* () {
    const settled = yield* (yield* Docs).settleAgentWork(
      access,
      { calls: work.calls.map(toCallDone), undos: work.undos.map(toUndoDone) },
      (changes) => JSON.stringify(shownChanges(access, changes).summary),
    );
    const docRooms = yield* DocRooms;
    yield* docRooms.inBackground(
      docRooms.agentWorkSettled(access.docId, {
        callIds: work.calls.map(({ callId }) => callId),
        runIds: work.undos.map(({ runId }) => runId),
      }),
    );
    if (settled.isChanged) {
      const rooms = yield* Rooms;
      yield* rooms.inBackground(
        rooms.tell(access.workspaceId, {
          kind: "DocAgentRunsChanged",
          docId: access.docId,
          userIds: settled.audienceUserIds,
        }),
      );
    }
    if (settled.isRenamed) {
      yield* tellDocsChanged(access.workspaceId, settled.audienceUserIds);
    }
    return settled;
  });

const docFor = (access: DocAccess, read: DocAgentDocRead): DocAgentDoc => ({
  workspaceId: access.workspaceId,
  docId: access.docId,
  kind: access.docKind,
  title: read.title,
  formatVersion: read.formatVersion,
  readAtMicros: read.readAtMicros,
});

const editedTags = {
  whiteboard: "BoardAgentEdited",
  slides: "DeckAgentEdited",
  sheets: "WorkbookAgentEdited",
} as const;

const edited = (
  access: DocAccess,
  runId: string | null,
  title: string,
  body: AgentCallBody | null,
): EditAnswer => {
  const changes = body?.changes;
  const kind = access.docKind;
  if (kind === "doc") {
    return {
      _tag: "DocAgentEdited",
      runId,
      title,
      written: changes !== undefined && isProseChanges(changes) ? writtenDocBlocks(changes) : [],
      leftOut: body?.leftOut ?? { pictures: 0, links: false, tables: false },
      lostComments: body?.lostComments ?? 0,
    };
  }
  const { ids, written } =
    changes !== undefined && !isProseChanges(changes) ? changes : { ids: {}, written: [] };
  return { _tag: editedTags[kind], runId, title, ids, written };
};

type EditRequest =
  | EditDocWithAgentRequest
  | EditBoardWithAgentRequest
  | EditDeckWithAgentRequest
  | EditWorkbookWithAgentRequest;

const editLimits = { maxBodySize: ByteSize.bytes(docAgentEditMaxBytes) };

/** Reads the body of a request to change a doc of each kind. */
const editBodies = {
  doc: decodeJsonBody(EditDocWithAgentRequest, invalidEdit, editLimits),
  whiteboard: decodeJsonBody(EditBoardWithAgentRequest, invalidEdit, editLimits),
  slides: decodeJsonBody(EditDeckWithAgentRequest, invalidEdit, editLimits),
  sheets: decodeJsonBody(EditWorkbookWithAgentRequest, invalidEdit, editLimits),
} as const;

const askedOf = (request: EditRequest, stateVector: Uint8Array | null): AgentAsked => {
  const { title } = request.seen;
  if ("ops" in request) {
    return { ops: request.ops, seen: { title, blocks: request.seen.blocks, stateVector } };
  }
  if ("boardOps" in request) {
    const { boardOps, seen } = request;
    return { boardOps, title: request.title, seen: { title, items: seen.items, stateVector } };
  }
  const parts = { title: request.title, seen: { title, parts: request.seen.parts, stateVector } };
  return "slideOps" in request
    ? { slideOps: request.slideOps, ...parts }
    : { sheetOps: request.sheetOps, ...parts };
};

/** One try at the call; `null` when it has to start over. */
const tryEdit = (access: DocAccess, request: EditRequest, asked: AgentAsked) =>
  Effect.gen(function* () {
    const docs = yield* Docs;
    const callId = request.callId.toLowerCase();
    const opened = yield* docs.openAgentCall(access, {
      callId,
      runKey: request.runKey,
      agent: request.agent,
      spaceId: request.spaceId,
    });
    if (opened.settledChanges !== null) {
      const changes = changesOf(opened.settledChanges);
      return edited(access, opened.runId, opened.title, { changes });
    }
    const answer = yield* (yield* DocRooms).applyAgentCall({
      doc: docFor(access, opened),
      callId,
      runId: opened.runId,
      userId: access.userId,
      ...asked,
    });
    switch (answer.kind) {
      case "done": {
        const { title } = yield* settle(access, { calls: [answer.call], undos: [] });
        const isKept = answer.call.runId === opened.runId;
        // Its run is gone from the record, so the one just opened for it holds nothing.
        if (!isKept) yield* docs.dropAgentCalls(access, [callId]);
        return edited(access, isKept ? opened.runId : null, title, answer.call.body);
      }
      case "doneBefore":
        yield* docs.dropAgentCalls(access, [callId]);
        return edited(access, null, opened.title, null);
      case "runUndone":
        yield* settle(access, answer.work);
        return null;
      case "checkAgain":
        return null;
      default:
        yield* docs.dropAgentCalls(access, [callId]);
    }
    switch (answer.kind) {
      case "unchanged":
        return edited(access, null, opened.title, null);
      case "gone":
        return yield* docNotFound;
      case "unreadable":
        return yield* unreadableDoc;
      default: {
        const { problems, blocks, changedBy } = answer;
        const refused: EditAnswer = {
          _tag: "DocAgentEditRefused",
          problems,
          blocks,
          changedBy: changedBy.length === 0 ? [] : yield* docs.agentPeople(access, changedBy),
        };
        return refused;
      }
    }
  });

/** `POST /api/workspaces/<id>/docs/<docId>/agent-runs`. */
const editWithAgent = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInDocAccess(rawWorkspaceId, rawDocId);
    // Before the body is read, so what is wrong with it tells nobody of the doc.
    if (access.spaceId === null) return yield* docNotFound;
    const request: EditRequest = yield* editBodies[access.docKind];
    const given = request.seen.stateVector;
    const stateVector = given === undefined ? null : Result.getOrNull(Base64.decode(given));
    if (given !== undefined && stateVector === null) {
      return yield* invalidEdit;
    }
    const asked = askedOf(request, stateVector);
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const answer = yield* tryEdit(access, request, asked);
      if (answer !== null) return yield* encodeEditAnswer(answer, privateResponse);
    }
    return yield* liveUnavailable;
  });

const toRun = (access: DocAccess, row: DocAgentRunRow): DocAgentRun => {
  const { undone } = row;
  return {
    _tag: "DocAgentRun",
    id: row.id,
    runKey: row.person?.userId === access.userId ? row.runKey : null,
    agent: row.agent,
    person: row.person,
    summary: summaryOf(row.summary),
    changedAt: DateTime.fromDateUnsafe(row.changedAt),
    undone:
      undone === null
        ? null
        : {
            ...undoneOf(undone.result),
            editors: undone.editors,
            isEditorUnknown: undoneOf(undone.result).isEditorUnknown || undone.hasMissingEditor,
            by: undone.by,
            at: DateTime.fromDateUnsafe(undone.at),
          },
  };
};

const kindOf = (node: unknown): string | null => {
  const kind: unknown =
    typeof node === "object" && node !== null ? Reflect.get(node, "type") : undefined;
  return typeof kind === "string" ? kind : null;
};

const toDetail = (access: DocAccess, row: DocAgentRunDetailRow): DocAgentRunDetail => {
  const marks =
    row.run.undone === null
      ? shownChanges(access, row.changes).marks
      : marksOf(row.undoneMarks ?? "[]");
  const mayReadBefore = canEditWithDocRole(access.docRole);
  return {
    _tag: "DocAgentRunDetail",
    run: toRun(access, row.run),
    marks: marks.map((mark): DocAgentRunMark => ({
      ...mark,
      before: mayReadBefore ? (mark.before ?? null) : null,
      wasKind: kindOf(mark.before),
    })),
  };
};

/**
 * Settles calls whose answer was lost on the way back from the room. An old
 * one that is still not settled then has nothing left to settle it: it never
 * reached the room, or the run it was of is gone. What goes wrong here is
 * tried again at the next list.
 */
const settleLate = (access: DocAccess, callIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const done = yield* (yield* DocRooms).agentCallsDone(access.docId, callIds);
    if (done.length > 0) yield* settle(access, { calls: done, undos: [] });
    yield* (yield* Docs).dropAgentCalls(access, callIds, { onlyOld: true });
    return done.length > 0;
  }).pipe(Effect.catch(() => Effect.succeed(false)));

/** `GET /api/workspaces/<id>/docs/<docId>/agent-runs`. */
const listRuns = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInDocAccess(rawWorkspaceId, rawDocId);
    const docs = yield* Docs;
    let { runs, lateCallIds } = yield* docs.listAgentRuns(access);
    if (lateCallIds.length > 0 && (yield* settleLate(access, lateCallIds))) {
      ({ runs } = yield* docs.listAgentRuns(access));
    }
    return yield* encodeRunList(
      {
        _tag: "DocAgentRunList",
        // A run that put everything back itself changed nothing to show.
        runs: runs
          .map((row) => toRun(access, row))
          .filter(({ summary, undone }) => undone !== null || docAgentChangeCount(summary) > 0),
      },
      privateResponse,
    );
  });

/** What became of the person's own call, as far as it can be proven now. */
const callStateOf = (access: DocAccess, callId: string) =>
  Effect.gen(function* () {
    const docs = yield* Docs;
    if ((yield* docs.readAgentCall(access, callId)).kind === "settled") return "applied" as const;
    const inRoom = yield* (yield* DocRooms)
      .agentCallState(access.docId, callId, access.userId)
      .pipe(Effect.orElseSucceed(() => "unknown" as const));
    if (inRoom === "refused") return "never" as const;
    if (inRoom !== "absent") return inRoom;
    // Read again after the room: a call that came in between is on record by now, and one on
    // record may still be on its way there.
    const record = yield* docs.readAgentCall(access, callId);
    if (record.kind === "settled") return "applied" as const;
    return record.kind === "unsettled" && record.isInFlight
      ? ("unknown" as const)
      : ("never" as const);
  });

/** `GET /api/workspaces/<id>/docs/<docId>/agent-runs/calls/<callId>`. */
const checkCall = (rawWorkspaceId: string, rawDocId: string, rawCallId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInDocAccess(rawWorkspaceId, rawDocId);
    const state = yield* callStateOf(access, rawCallId.toLowerCase());
    return yield* encodeCallCheck({ _tag: "DocAgentCallCheck", state }, privateResponse);
  });

const answerRun = (access: DocAccess, runId: string) =>
  Effect.gen(function* () {
    const row = yield* (yield* Docs).getAgentRun(access, runId);
    return yield* encodeRunDetail(toDetail(access, row), privateResponse);
  });

/** `GET /api/workspaces/<id>/docs/<docId>/agent-runs/<runId>`. */
const readRun = (rawWorkspaceId: string, rawDocId: string, rawRunId: string) =>
  Effect.flatMap(signedInDocAccess(rawWorkspaceId, rawDocId), (access) =>
    answerRun(access, rawRunId),
  );

/** `POST /api/workspaces/<id>/docs/<docId>/agent-runs/<runId>/undo`. */
const undoRun = (rawWorkspaceId: string, rawDocId: string, rawRunId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInDocAccess(rawWorkspaceId, rawDocId);
    yield* requireJsonContentType;
    const runId = rawRunId.toLowerCase();
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const read = yield* (yield* Docs).readAgentUndo(access, runId);
      if (read.isUndone) return yield* answerRun(access, runId);
      const answer = yield* (yield* DocRooms).undoAgentRun({
        doc: docFor(access, read),
        runId,
        userId: access.userId,
        calls: read.calls,
        undoneRunIds: read.undoneRunIds,
      });
      switch (answer.kind) {
        case "undone":
          yield* settle(access, answer.work);
          return yield* answerRun(access, runId);
        case "undoneBefore":
          return yield* answerRun(access, runId);
        case "checkAgain":
          break;
        case "noRun":
          return yield* docAgentRunNotFound;
        case "tooLarge":
          return yield* noRoomToUndo;
        case "unreadable":
          return yield* unreadableDoc;
        case "gone":
          return yield* docNotFound;
      }
    }
    return yield* liveUnavailable;
  });

/**
 * The route for `rest`, the segments after `docs/<docId>/agent-runs`, with
 * its failures answered, or `undefined` when there is none.
 */
export const routeDocAgentRuns = (
  method: string,
  workspaceId: string,
  docId: string,
  rest: ReadonlyArray<string>,
) => {
  const [rawRunId, action, ...more] = rest;
  if (rawRunId === undefined) {
    if (method === "GET") return answerFailures(listRuns(workspaceId, docId));
    return method === "POST" ? answerFailures(editWithAgent(workspaceId, docId)) : undefined;
  }
  if (rawRunId === "calls") {
    return method === "GET" && action !== undefined && more.length === 0
      ? answerFailures(checkCall(workspaceId, docId, decodeSegment(action)))
      : undefined;
  }
  const runId = decodeSegment(rawRunId);
  if (action === undefined) {
    return method === "GET" ? answerFailures(readRun(workspaceId, docId, runId)) : undefined;
  }
  return action === "undo" && more.length === 0 && method === "POST"
    ? answerFailures(undoRun(workspaceId, docId, runId))
    : undefined;
};
