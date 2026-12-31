import { docAgentCallsForTests } from "@zeke/db/testing";
import {
  type Doc,
  DocAgentCallCheck,
  docAgentCallPath,
  DocAgentRunDetail,
  DocAgentRunList,
  docAgentRunPath,
  docAgentRunsPath,
  docAgentRunUndoPath,
} from "@zeke/shared";
import { Effect } from "effect";
import { makeDocRoomCore } from "../src/docs/docRoomCore.ts";
import { makeDocRoomStorage } from "../src/docs/docRoomStorage.ts";
import type { DocRoomSnapshot } from "../src/docs/docRoomCore.ts";
import type { DocRoomTransport } from "../src/DocRooms.ts";
import { makeTestHandler, type TestSession } from "./testBetterAuth.ts";
import { type FakeSocket, makeSocket } from "./testDocRoom.ts";
import { makeRecordingDocRooms } from "./testDocRooms.ts";
import { makeSql } from "./testDocRoomSql.ts";
import { get, send } from "./testDocRoutes.ts";
import { expectJson, onDatabase, type Team } from "./testRoutes.ts";
import { memberSet, withAllKinds, withSpace } from "./testSpaceRoutes.ts";

/**
 * What the route tests of agents' changes to a Space's docs share: doc rooms
 * on the real `DocRoomCore` over `node:sqlite`, and asking for runs.
 */

type Transport = Pick<
  DocRoomTransport,
  "applyAgentCall" | "agentCallsDone" | "agentCallState" | "undoAgentRun" | "agentWorkSettled"
>;

const makeOne = () => {
  const { sql } = makeSql();
  const storage = makeDocRoomStorage(sql);
  const sockets: Array<FakeSocket> = [];
  const core = makeDocRoomCore({
    storage,
    sockets: () => sockets.filter((socket) => socket.closedWith === undefined),
  });
  /** As the room does once many calls were done since. */
  const forgetCalls = () => sql.exec("delete from agent_calls");
  const forgetRefusals = () => sql.exec("delete from refused_calls");
  return { storage, sockets, core, forgetCalls, forgetRefusals };
};

export type LiveRoom = ReturnType<typeof makeOne>;

/** A room starts with what `heldBy` says its doc holds, and anew once that is another. */
export const makeRooms = (
  heldBy: (docId: string) => DocRoomSnapshot | undefined = () => undefined,
) => {
  const rooms = new Map<
    string,
    { readonly room: LiveRoom; readonly from: DocRoomSnapshot | undefined }
  >();
  /** The room of a doc once something was asked of it. */
  const openRoom = (docId: string) => {
    const known = rooms.get(docId);
    return known !== undefined && known.from === heldBy(docId) ? known.room : undefined;
  };
  const roomOf = (docId: string) => {
    const known = openRoom(docId);
    if (known !== undefined) return known;
    const room = makeOne();
    const from = heldBy(docId);
    if (from !== undefined) room.core.seedSnapshot(from, Date.now());
    rooms.set(docId, { room, from });
    return room;
  };
  const transport: Transport = {
    applyAgentCall: (input) =>
      Effect.sync(() => roomOf(input.doc.docId).core.agentRuns.applyCall(input, Date.now())),
    agentCallsDone: (docId, callIds) =>
      Effect.sync(() => roomOf(docId).core.agentRuns.callsDone(callIds)),
    agentCallState: (docId, callId, userId) =>
      Effect.sync(() => roomOf(docId).core.agentRuns.callState(callId, userId)),
    undoAgentRun: (input) =>
      Effect.sync(() => roomOf(input.doc.docId).core.agentRuns.undoRun(input, Date.now())),
    agentWorkSettled: (docId, work) =>
      Effect.sync(() => roomOf(docId).core.agentRuns.settled(work, Date.now())),
  };
  return { roomOf, openRoom, transport };
};

/** `team` with its requests served by `transport`'s doc rooms, from an app that opens every kind of doc. */
export const teamWith = (team: Team, transport: Partial<DocRoomTransport>): Team => {
  const recordedDocRooms = makeRecordingDocRooms(transport);
  const { docRooms } = recordedDocRooms;
  const handler = makeTestHandler(team.auth, { ...team, docRooms });
  return {
    ...team,
    docRooms,
    recordedDocRooms,
    handler,
    fetch: (path, init) =>
      Effect.promise(() => handler(path.includes("/docs/") ? withAllKinds(path) : path, init)),
  };
};

type SpacePeople = Parameters<Parameters<typeof withSpace>[0]>[1];

export interface AgentTeam {
  readonly team: Team;
  readonly people: SpacePeople & { readonly maya: TestSession; readonly jonah: TestSession };
  readonly spaceId: string;
  readonly rooms: ReturnType<typeof makeRooms>;
}

/** A Space with Maya and Jonah as editors too, its docs' rooms at hand. */
export const withAgentTeam = <A, E>(use: (agentTeam: AgentTeam) => Effect.Effect<A, E>) =>
  withSpace((plainTeam, spacePeople, spaceId) =>
    Effect.gen(function* () {
      const maya = yield* plainTeam.signIn("Maya");
      const jonah = yield* plainTeam.signIn("Jonah");
      for (const session of [maya, jonah]) {
        yield* plainTeam.add(session, "member");
        yield* memberSet(plainTeam, plainTeam.linus, spaceId, session.user.id, "edit");
      }
      const rooms = makeRooms();
      const team = teamWith(plainTeam, rooms.transport);
      return yield* use({ team, people: { ...spacePeople, maya, jonah }, spaceId, rooms });
    }),
  );

/** `session`'s app connected to the room of `doc`, as an editor. */
export const connect = (
  room: ReturnType<typeof makeOne>,
  team: Pick<Team, "workspaceId">,
  doc: Pick<Doc, "id" | "kind" | "spaceId">,
  session: TestSession,
): FakeSocket => {
  const now = Date.now();
  const request = {
    workspaceId: team.workspaceId,
    docId: doc.id,
    kind: doc.kind,
    userId: session.user.id,
    userName: session.user.name,
    sessionId: `s-${session.user.id}`,
    sessionExpiresAt: now + 60 * 60_000,
    role: "edit" as const,
    formatVersion: 1,
    readAtMicros: now * 1000,
    spaceId: doc.spaceId,
  };
  const admitted = room.core.admit(request, now);
  if (admitted.kind !== "admitted") throw new Error(`The room said ${admitted.kind}.`);
  const socket = makeSocket();
  room.sockets.push(socket);
  room.core.open(socket, request, now);
  return socket;
};

export const listRuns = (team: Team, session: TestSession, docId: string) =>
  Effect.flatMap(get(team, session, docAgentRunsPath(team.workspaceId, docId)), (answer) =>
    expectJson(answer, 200, DocAgentRunList),
  );

export const readRun = (team: Team, session: TestSession, docId: string, runId: string | null) =>
  Effect.flatMap(
    get(team, session, docAgentRunPath(team.workspaceId, docId, runId ?? "")),
    (answer) => expectJson(answer, 200, DocAgentRunDetail),
  );

export const pressUndo = (team: Team, session: TestSession, docId: string, runId: string | null) =>
  send(team, session, "POST", docAgentRunUndoPath(team.workspaceId, docId, runId ?? ""), {});

export const undo = (team: Team, session: TestSession, docId: string, runId: string | null) =>
  Effect.flatMap(pressUndo(team, session, docId, runId), (answer) =>
    expectJson(answer, 200, DocAgentRunDetail),
  );

/** What `session` is told became of their call. */
export const stateOf = (team: Team, session: TestSession, docId: string, callId: string) =>
  Effect.flatMap(get(team, session, docAgentCallPath(team.workspaceId, docId, callId)), (answer) =>
    Effect.map(expectJson(answer, 200, DocAgentCallCheck), ({ state }) => state),
  );

export const runsTold = (team: Team) =>
  team.recordedRooms.told.flatMap(({ command }) =>
    command.kind === "DocAgentRunsChanged" ? [command] : [],
  );

/** How many calls are on record for the doc, settled or not. */
export const rowsOf = (team: Team, docId: string) =>
  onDatabase(team.database, docAgentCallsForTests(docId));
