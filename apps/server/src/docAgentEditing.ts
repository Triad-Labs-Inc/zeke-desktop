import type {
  DocAccess,
  DocAgentCallDone,
  DocAgentCallOpened,
  DocAgentDocRead,
  DocAgentUndoDone,
} from "@zeke/db";
import { shownSpaceDeckChanges } from "@zeke/doc-format/spaceDeckAgents";
import { shownSpaceWorkbookChanges } from "@zeke/doc-format/spaceWorkbookAgents";
import { shownSpaceBoardChanges } from "@zeke/doc-format/studioBoardAgents";
import { shownStudioDocChanges, writtenDocBlocks } from "@zeke/doc-format/studioDocAgents";
import {
  BoardAgentEdited,
  DeckAgentEdited,
  DocAgentEdited,
  DocAgentEditRefused,
  type DocAgentRun,
  InvalidWorkspaceRequest,
  WorkbookAgentEdited,
} from "@zeke/shared/Server";
import type { StudioDocMark } from "@zeke/shared/studioDocRuns";
import { Effect, Schema } from "effect";
import { DocRooms } from "./DocRooms.ts";
import { docNotFound, Docs } from "./Docs.ts";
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
import { liveUnavailable, Rooms } from "./Rooms.ts";
import { tellDocsChanged } from "./tellRooms.ts";

/**
 * An agent's change to a Space's doc, and what the room did put on record:
 * for Studio's agents (`docAgentRunRoutes.ts`) and connected ones
 * (`connectedAgents/agentSpaceWrites.ts`).
 *
 * The doc's room changes the doc and Postgres keeps the record, so a change
 * takes three steps: Postgres notes the call and checks the person may edit
 * the doc, the room does it (once, however often it is asked), and Postgres
 * settles what the room did. A request that dies in between leaves a call
 * the next list settles, and an Undo the next press settles.
 */

export const DocEditAnswer = Schema.Union([
  DocAgentEdited,
  BoardAgentEdited,
  DeckAgentEdited,
  WorkbookAgentEdited,
  DocAgentEditRefused,
]);
export type DocEditAnswer = typeof DocEditAnswer.Type;

export const unreadableDoc = new InvalidWorkspaceRequest({
  message: "This doc was saved in a newer format than this server knows, or does not read.",
});

/** How often a change starts over because an Undo or a new role came in between. */
export const maxAttempts = 3;

// JSON this server wrote itself, kept as text in Postgres.
/* oxlint-disable typescript/no-unsafe-type-assertion */
export const changesOf = (json: string) => JSON.parse(json) as AgentChanges;
export const marksOf = (json: string) => JSON.parse(json) as ReadonlyArray<StudioDocMark>;
export const summaryOf = (json: string) => JSON.parse(json) as DocAgentRun["summary"];
export type Undone = DocAgentUndoBody["counts"] & Pick<DocAgentUndoBody, "isEditorUnknown">;
export const undoneOf = (json: string) => JSON.parse(json) as Undone;
/* oxlint-enable typescript/no-unsafe-type-assertion */

/** What a run's calls changed, all in all, and where. */
export const shownChanges = (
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
export const settle = (access: DocAccess, work: DocAgentWorkHeld) =>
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

export const docFor = (access: DocAccess, read: DocAgentDocRead): DocAgentDoc => ({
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
): DocEditAnswer => {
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

/** A change to make, by the call's id, a lowercase uuid: the same one is made once. */
interface AgentEdit {
  readonly callId: string;
  readonly asked: AgentAsked;
}

/** One try at the call; `null` when it has to start over. */
const tryEdit = <E, R>(
  access: DocAccess,
  { callId, asked }: AgentEdit,
  open: Effect.Effect<DocAgentCallOpened, E, R>,
) =>
  Effect.gen(function* () {
    const docs = yield* Docs;
    const opened = yield* open;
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
        if (!isKept) yield* docs.dropAgentCalls(access, [callId], { areDone: true });
        return edited(access, isKept ? opened.runId : null, title, answer.call.body);
      }
      case "doneBefore":
        // Once that is noted, opening the call again says so.
        return (yield* docs.dropAgentCalls(access, [callId], { areDone: true }))
          ? null
          : edited(access, null, opened.title, null);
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
        const refused: DocEditAnswer = {
          _tag: "DocAgentEditRefused",
          problems,
          blocks,
          changedBy: changedBy.length === 0 ? [] : yield* docs.agentPeople(access, changedBy),
        };
        return refused;
      }
    }
  });

/**
 * Makes a change. `open` writes the call down in Postgres once the person, and
 * whoever acts for them, may make it; it runs again whenever that may have
 * changed before the room did it.
 */
export const editAsAgent = <E, R>(
  access: DocAccess,
  edit: AgentEdit,
  open: Effect.Effect<DocAgentCallOpened, E, R>,
) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const answer = yield* tryEdit(access, edit, open);
      if (answer !== null) return answer;
    }
    return yield* liveUnavailable;
  });
