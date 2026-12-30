import { assert, describe, it } from "@effect/vitest";
import { docAgentCallsForTests } from "@zeke/db/testing";
import {
  type Doc,
  DocActionNotAllowed,
  DocAgentCallCheck,
  docAgentCallPath,
  DocAgentEditAnswer,
  docAgentEditMaxBytes,
  type DocAgentOp,
  DocAgentRunDetail,
  DocAgentRunList,
  DocAgentRunNotFound,
  docAgentRunPath,
  docAgentRunsPath,
  docAgentRunUndoPath,
  DocNotFound,
  docPath,
  DocPlaceChanged,
  InvalidWorkspaceRequest,
  WorkspacesUnavailable,
} from "@zeke/shared";
import { docAgentUndoWords } from "@zeke/shared/docAgentRunWords";
import { newestDocFormatVersionOf } from "@zeke/shared/docRules";
import { Effect } from "effect";
import { makeDocRoomCore } from "../src/docs/docRoomCore.ts";
import { makeDocRoomStorage } from "../src/docs/docRoomStorage.ts";
import type { DocRoomTransport } from "../src/DocRooms.ts";
import { makeTestHandler, type TestSession } from "./testBetterAuth.ts";
import { openCopy, readAs } from "./testDocAgents.ts";
import { type FakeSocket, makeSocket } from "./testDocRoom.ts";
import { makeRecordingDocRooms } from "./testDocRooms.ts";
import { makeSql } from "./testDocRoomSql.ts";
import { createDoc, detailsOf, get, remove, send } from "./testDocRoutes.ts";
import { expectJson, onDatabase, type Team, timeout } from "./testRoutes.ts";
import {
  createSpace,
  createSpaceDoc,
  memberSet,
  movedToSpace,
  removeMember,
  withSpace,
} from "./testSpaceRoutes.ts";

/**
 * What agents change in a Space's prose doc: the routes against the real
 * local Postgres, with a doc room on the real `DocRoomCore` over
 * `node:sqlite` for each doc, and people's open copies of it.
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
  return { storage, sockets, core, forgetCalls };
};

const makeRooms = () => {
  const rooms = new Map<string, ReturnType<typeof makeOne>>();
  const roomOf = (docId: string) => {
    const known = rooms.get(docId) ?? makeOne();
    rooms.set(docId, known);
    return known;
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
  return { roomOf, transport };
};

/** `team` with its requests served by doc rooms that `override` can make fail. */
const teamWith = (team: Team, transport: Partial<DocRoomTransport>): Team => {
  const recordedDocRooms = makeRecordingDocRooms(transport);
  const { docRooms } = recordedDocRooms;
  const handler = makeTestHandler(team.auth, { ...team, docRooms });
  return {
    ...team,
    docRooms,
    recordedDocRooms,
    handler,
    fetch: (path, init) => Effect.promise(() => handler(path, init)),
  };
};

type SpacePeople = Parameters<Parameters<typeof withSpace>[0]>[1];

interface Fixture {
  readonly team: Team;
  readonly people: SpacePeople & { readonly maya: TestSession; readonly jonah: TestSession };
  readonly spaceId: string;
  readonly doc: Doc;
  readonly rooms: ReturnType<typeof makeRooms>;
  /** Someone's open copy of the doc. */
  readonly open: (session: TestSession) => ReturnType<typeof openCopy>;
  readonly read: () => ReturnType<typeof readAs>;
  readonly body: (
    ops: ReadonlyArray<DocAgentOp>,
    options?: {
      readonly callId?: string;
      readonly runKey?: string;
      readonly read?: ReturnType<typeof readAs>;
      readonly spaceId?: string;
    },
  ) => object;
  readonly edit: (
    ops: ReadonlyArray<DocAgentOp>,
    options?: Parameters<Fixture["body"]>[1],
  ) => Effect.Effect<Extract<DocAgentEditAnswer, { _tag: "DocAgentEdited" }>, unknown>;
}

const replace = (id: string | undefined, markdown: string): DocAgentOp => ({
  op: "replace_blocks",
  blocks: [id ?? ""],
  markdown,
});

/** A prose doc in a Space with Maya and Jonah as editors, with `texts` in it. */
const withAgentDoc = <A, E>(
  texts: ReadonlyArray<string>,
  use: (fixture: Fixture) => Effect.Effect<A, E>,
) =>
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
      const doc = yield* createSpaceDoc(team, team.linus, spaceId, { title: "Plan" });
      const room = rooms.roomOf(doc.id);
      const open = (session: TestSession) => {
        const now = Date.now();
        const request = {
          workspaceId: team.workspaceId,
          docId: doc.id,
          userId: session.user.id,
          userName: session.user.name,
          sessionId: `s-${session.user.id}`,
          sessionExpiresAt: now + 60 * 60_000,
          role: "edit" as const,
          formatVersion: 1,
          readAtMicros: now * 1000,
          spaceId,
        };
        assert.deepStrictEqual(room.core.admit(request, now), { kind: "admitted" });
        const socket = makeSocket();
        room.sockets.push(socket);
        room.core.open(socket, request, now);
        return openCopy(room.core, socket, () => Date.now());
      };
      open(team.linus).write(...texts);
      const read = () => readAs("Plan", room.storage.readSnapshot());
      const body: Fixture["body"] = (ops, options = {}) => {
        const { title, blocks, stateVector } = options.read ?? read();
        return {
          callId: options.callId ?? crypto.randomUUID(),
          runKey: options.runKey ?? "turn-1",
          agent: "Claude Code",
          spaceId: options.spaceId ?? spaceId,
          ops,
          seen: { title, blocks, stateVector: Buffer.from(stateVector).toString("base64") },
        };
      };
      const edit: Fixture["edit"] = (ops, options) =>
        Effect.gen(function* () {
          const answer = yield* expectJson(
            yield* send(
              team,
              maya,
              "POST",
              docAgentRunsPath(team.workspaceId, doc.id),
              body(ops, options),
            ),
            200,
            DocAgentEditAnswer,
          );
          return "runId" in answer ? answer : assert.fail(JSON.stringify(answer));
        });
      return yield* use({
        team,
        people: { ...spacePeople, maya, jonah },
        spaceId,
        doc,
        rooms,
        open,
        read,
        body,
        edit,
      });
    }),
  );

const listRuns = (team: Team, session: TestSession, docId: string) =>
  Effect.flatMap(get(team, session, docAgentRunsPath(team.workspaceId, docId)), (answer) =>
    expectJson(answer, 200, DocAgentRunList),
  );

const readRun = (team: Team, session: TestSession, docId: string, runId: string | null) =>
  Effect.flatMap(
    get(team, session, docAgentRunPath(team.workspaceId, docId, runId ?? "")),
    (answer) => expectJson(answer, 200, DocAgentRunDetail),
  );

const pressUndo = (team: Team, session: TestSession, docId: string, runId: string | null) =>
  send(team, session, "POST", docAgentRunUndoPath(team.workspaceId, docId, runId ?? ""), {});

const undo = (team: Team, session: TestSession, docId: string, runId: string | null) =>
  Effect.flatMap(pressUndo(team, session, docId, runId), (answer) =>
    expectJson(answer, 200, DocAgentRunDetail),
  );

/** What `session` is told became of their call. */
const stateOf = (team: Team, session: TestSession, docId: string, callId: string) =>
  Effect.flatMap(get(team, session, docAgentCallPath(team.workspaceId, docId, callId)), (answer) =>
    Effect.map(expectJson(answer, 200, DocAgentCallCheck), ({ state }) => state),
  );

const runsTold = (team: Team) =>
  team.recordedRooms.told.flatMap(({ command }) =>
    command.kind === "DocAgentRunsChanged" ? [command] : [],
  );

describe("two people in a doc while an agent's run is undone", () => {
  it.live(
    "takes back what nobody touched, live, keeps Jonah's block and names Jonah, and undoes once",
    () =>
      withAgentDoc(["one", "two", "three", "four", "five"], (fixture) =>
        Effect.gen(function* () {
          const { team, people, doc, edit, open, read } = fixture;
          const maya = open(people.maya);
          const jonah = open(people.jonah);
          const { ids } = read();
          const { runId } = yield* edit([
            replace(ids[0], "ONE"),
            replace(ids[1], "TWO"),
            { op: "insert_blocks", after: ids[1] ?? "", markdown: "extra" },
          ]);
          // The same turn goes on: one run.
          const second = yield* edit([{ op: "delete_blocks", blocks: [ids[3] ?? ""] }]);
          assert.strictEqual(second.runId, runId);
          maya.receive();
          jonah.receive();
          assert.deepStrictEqual(jonah.texts(), ["ONE", "TWO", "extra", "three", "five"]);

          jonah.textAt(1).insert(3, " by Jonah");
          jonah.send();
          // Both go on writing in other blocks, not sent before the Undo.
          jonah.textAt(4).insert(4, " more");
          maya.textAt(3).insert(0, "still ");

          // Two people press Undo at once, neither of them the run's own.
          const [first, other] = yield* Effect.all(
            [undo(team, people.creator, doc.id, runId), undo(team, people.editor, doc.id, runId)],
            { concurrency: "unbounded" },
          );
          assert.deepStrictEqual(first, other);
          const { undone } = first.run;
          assert.deepInclude(undone, { restored: 2, removed: 1, edited: 1, tied: 0 });
          assert.deepStrictEqual(undone?.editors, [
            { userId: people.jonah.user.id, name: people.jonah.user.name },
          ]);
          assert.isTrue(
            [people.creator.user.id, people.editor.user.id].includes(undone?.by?.userId ?? ""),
          );
          if (undone !== null) {
            assert.strictEqual(
              docAgentUndoWords(
                undone,
                undone.editors.map(({ name }) => name),
                undone.isEditorUnknown,
              ),
              "3 changes undone. 1 kept, because Jonah edited it.",
            );
          }

          jonah.send();
          maya.send();
          maya.receive();
          jonah.receive();
          const merged = ["one", "TWO by Jonah", "still three", "four", "five more"];
          assert.deepStrictEqual(maya.texts(), merged);
          assert.deepStrictEqual(jonah.texts(), merged);
          assert.deepStrictEqual(read().texts, merged);

          // A third press, later, finds it undone.
          assert.deepStrictEqual(yield* undo(team, people.jonah, doc.id, runId), first);
          assert.deepStrictEqual(read().texts, merged);
          const { runs } = yield* listRuns(team, people.viewer, doc.id);
          assert.lengthOf(runs, 1);
        }),
      ),
    timeout,
  );
});

describe("an agent's call", () => {
  it.live(
    "is done once however often it is sent, and is listed for everyone who has the doc",
    () =>
      withAgentDoc(["one", "two"], ({ team, people, doc, edit, body, read }) =>
        Effect.gen(function* () {
          const { ids } = read();
          team.recordedRooms.told.length = 0;
          const callId = crypto.randomUUID();
          const request = body([replace(ids[0], "ONE"), { op: "set_title", title: "Plan B" }], {
            callId,
          });
          const path = docAgentRunsPath(team.workspaceId, doc.id);
          const [first, again] = yield* Effect.all(
            [
              send(team, people.maya, "POST", path, request),
              send(team, people.maya, "POST", path, request),
            ],
            { concurrency: "unbounded" },
          );
          const edited = yield* expectJson(first, 200, DocAgentEditAnswer);
          yield* expectJson(again, 200, DocAgentEditAnswer);
          assert.deepInclude(edited, { _tag: "DocAgentEdited", title: "Plan B" });
          assert.deepStrictEqual(read().texts, ["ONE", "two"]);
          assert.strictEqual((yield* detailsOf(team, people.viewer, doc.id)).title, "Plan B");
          const [told, ...more] = runsTold(team);
          assert.deepStrictEqual(more, []);
          assert.strictEqual(told?.docId, doc.id);
          assert.sameMembers(
            [...(told?.userIds ?? [])],
            [
              people.creator,
              people.editor,
              people.commenter,
              people.viewer,
              people.maya,
              people.jonah,
            ].map(({ user }) => user.id),
          );
          assert.isTrue(
            team.recordedRooms.told.some(({ command }) => command.kind === "DocsChanged"),
          );

          // The id is Maya's: someone else's call cannot take it.
          yield* expectJson(
            yield* send(team, people.jonah, "POST", path, request),
            400,
            InvalidWorkspaceRequest,
          );
          // A call that changes nothing leaves no trace.
          const same = yield* edit([replace(ids[1], "two")], { runKey: "turn-2" });
          assert.isNull(same.runId);

          const { runs } = yield* listRuns(team, people.viewer, doc.id);
          assert.lengthOf(runs, 1);
          assert.deepInclude(runs[0], {
            runKey: null,
            agent: "Claude Code",
            person: { userId: people.maya.user.id, name: people.maya.user.name },
            undone: null,
          });
          assert.deepInclude(runs[0]?.summary, { changed: 1, added: 0, renamed: true });
          const mine = yield* listRuns(team, people.maya, doc.id);
          assert.strictEqual(mine.runs[0]?.runKey, "turn-1");

          const undone = yield* undo(team, people.jonah, doc.id, runs[0]?.id ?? "");
          assert.strictEqual(undone.run.undone?.title, "restored");
          assert.strictEqual((yield* detailsOf(team, people.viewer, doc.id)).title, "Plan");
        }),
      ),
    timeout,
  );

  it.live(
    "shows what was there before only to those who may edit the doc",
    () =>
      withAgentDoc(["a secret plan"], ({ team, people, doc, edit, read }) =>
        Effect.gen(function* () {
          const { runId } = yield* edit([replace(read().ids[0], "a plan")]);
          for (const reader of [people.viewer, people.commenter]) {
            const answer = yield* readRun(team, reader, doc.id, runId);
            assert.notInclude(JSON.stringify(answer), "secret");
            assert.deepInclude(answer.marks[0], { kind: "changed", wasKind: "paragraph" });
          }
          const mine = yield* readRun(team, people.jonah, doc.id, runId);
          assert.include(JSON.stringify(mine.marks), "a secret plan");
        }),
      ),
    timeout,
  );

  it.live(
    "is refused when someone changed the block first, and names them",
    () =>
      withAgentDoc(["one", "two"], ({ team, people, doc, open, body, read }) =>
        Effect.gen(function* () {
          const seen = read();
          const jonah = open(people.jonah);
          jonah.textAt(0).insert(3, "!");
          jonah.send();
          const answer = yield* expectJson(
            yield* send(
              team,
              people.maya,
              "POST",
              docAgentRunsPath(team.workspaceId, doc.id),
              body([replace(seen.ids[0], "ONE")], { read: seen }),
            ),
            200,
            DocAgentEditAnswer,
          );
          if (!("problems" in answer)) {
            assert.fail("It was not refused.");
          }
          assert.strictEqual(answer.problems[0]?.code, "version_conflict");
          assert.strictEqual(answer.blocks[0]?.markdown, "one!");
          assert.deepStrictEqual(answer.changedBy, [
            { userId: people.jonah.user.id, name: people.jonah.user.name },
          ]);
          assert.deepStrictEqual((yield* listRuns(team, people.maya, doc.id)).runs, []);
          assert.strictEqual(yield* rowsOf(team, doc.id), 0);
        }),
      ),
    timeout,
  );
});

/** How many calls are on record for the doc, settled or not. */
const rowsOf = (team: Team, docId: string) =>
  onDatabase(team.database, docAgentCallsForTests(docId));

describe("when an answer is lost", () => {
  it.live(
    "the room's work is found again by the same call, the next list, and the next Undo",
    () =>
      withAgentDoc(["one", "two"], ({ team, people, doc, rooms, body, edit, read }) =>
        Effect.gen(function* () {
          const { transport } = rooms;
          const { ids } = read();
          const deaf = teamWith(team, {
            ...transport,
            applyAgentCall: (input) =>
              transport.applyAgentCall(input).pipe(Effect.andThen(Effect.fail("lost"))),
            undoAgentRun: (input) =>
              transport.undoAgentRun(input).pipe(Effect.andThen(Effect.fail("lost"))),
          });
          const path = docAgentRunsPath(team.workspaceId, doc.id);
          const lost = body([replace(ids[0], "ONE")]);
          yield* expectJson(
            yield* send(deaf, people.maya, "POST", path, lost),
            503,
            WorkspacesUnavailable,
          );
          assert.deepStrictEqual(read().texts, ["ONE", "two"]);
          // Sent again, it is answered and not done again.
          const answer = yield* expectJson(
            yield* send(team, people.maya, "POST", path, lost),
            200,
            DocAgentEditAnswer,
          );
          assert.property(answer, "runId");
          assert.deepStrictEqual(read().texts, ["ONE", "two"]);

          // Not sent again: the next list asks the room.
          yield* expectJson(
            yield* send(deaf, people.maya, "POST", path, body([replace(ids[1], "TWO")])),
            503,
            WorkspacesUnavailable,
          );
          const changedNow = Effect.map(
            listRuns(team, people.viewer, doc.id),
            ({ runs }) => runs[0]?.summary.changed,
          );
          assert.strictEqual(yield* changedNow, 1);
          yield* onDatabase(team.database, docAgentCallsForTests(doc.id, { agedSeconds: 10 }));
          assert.strictEqual(yield* changedNow, 2);

          const [run] = (yield* listRuns(team, people.maya, doc.id)).runs;
          yield* expectJson(
            yield* pressUndo(deaf, people.jonah, doc.id, run?.id ?? ""),
            503,
            WorkspacesUnavailable,
          );
          assert.deepStrictEqual(read().texts, ["one", "two"]);
          // Maya's agent goes on before anyone presses Undo again: a new run.
          const next = yield* edit([replace(ids[1], "Two")]);
          assert.notStrictEqual(next.runId, run?.id);
          const undone = yield* undo(team, people.creator, doc.id, run?.id ?? "");
          assert.deepInclude(undone.run.undone, { restored: 2, edited: 0 });
          assert.strictEqual(undone.run.undone?.by?.userId, people.jonah.user.id);
          assert.deepStrictEqual(read().texts, ["one", "Two"]);
        }),
      ),
    timeout,
  );
});

describe("a call the server settled", () => {
  it.live(
    "is answered from the record when it is sent again, once its room forgot it, and once undone",
    () =>
      withAgentDoc(["one"], ({ team, people, doc, rooms, edit, body, read }) =>
        Effect.gen(function* () {
          const callId = crypto.randomUUID();
          const ops: ReadonlyArray<DocAgentOp> = [
            { op: "insert_blocks", after: null, markdown: "extra" },
          ];
          const first = yield* edit(ops, { callId });
          assert.deepStrictEqual(read().texts, ["extra", "one"]);

          rooms.roomOf(doc.id).forgetCalls();
          assert.deepStrictEqual(yield* edit(ops, { callId }), first);
          assert.deepStrictEqual(read().texts, ["extra", "one"]);

          const noRoom = teamWith(team, {});
          const answer = yield* expectJson(
            yield* send(
              noRoom,
              people.maya,
              "POST",
              docAgentRunsPath(team.workspaceId, doc.id),
              body(ops, { callId }),
            ),
            200,
            DocAgentEditAnswer,
          );
          assert.deepStrictEqual(answer, first);

          yield* undo(team, people.jonah, doc.id, first.runId);
          rooms.roomOf(doc.id).forgetCalls();
          assert.strictEqual((yield* edit(ops, { callId })).runId, first.runId);
          assert.deepStrictEqual(read().texts, ["one"]);
          assert.strictEqual(yield* rowsOf(team, doc.id), 1);
        }),
      ),
    timeout,
  );

  it.live(
    "gives back no title that was someone else's",
    () =>
      withAgentDoc(["one"], ({ team, people, doc, rooms, body, read }) =>
        Effect.gen(function* () {
          const { transport } = rooms;
          // Jonah gives the doc the very title, before the agent's is on record.
          const raced = teamWith(team, {
            ...transport,
            applyAgentCall: (input) =>
              Effect.gen(function* () {
                const answer = yield* transport.applyAgentCall(input);
                const renamed = yield* send(
                  team,
                  people.jonah,
                  "PATCH",
                  docPath(team.workspaceId, doc.id),
                  { title: "Plan B" },
                );
                assert.strictEqual(renamed.status, 200);
                return answer;
              }),
          });
          const answer = yield* expectJson(
            yield* send(
              raced,
              people.maya,
              "POST",
              docAgentRunsPath(team.workspaceId, doc.id),
              body([replace(read().ids[0], "ONE"), { op: "set_title", title: "Plan B" }]),
            ),
            200,
            DocAgentEditAnswer,
          );
          const runId = "runId" in answer ? answer.runId : null;
          const undone = yield* undo(team, people.jonah, doc.id, runId);
          assert.deepInclude(undone.run.undone, { restored: 1, title: null });
          assert.strictEqual((yield* detailsOf(team, people.viewer, doc.id)).title, "Plan B");
          assert.deepStrictEqual(read().texts, ["one"]);
        }),
      ),
    timeout,
  );
});

describe("a call whose run is gone from the record", () => {
  it.live(
    "leaves nothing behind that could never be settled",
    () =>
      withAgentDoc(["one", "two"], ({ team, people, doc, rooms, body, read }) =>
        Effect.gen(function* () {
          const { transport } = rooms;
          const path = docAgentRunsPath(team.workspaceId, doc.id);
          const ofGoneRun = teamWith(team, {
            ...transport,
            applyAgentCall: (input) =>
              transport.applyAgentCall({ ...input, runId: crypto.randomUUID() }),
          });
          const longDone = teamWith(team, {
            ...transport,
            applyAgentCall: () => Effect.succeed({ kind: "doneBefore" as const }),
          });
          for (const [at, each] of [ofGoneRun, longDone].entries()) {
            const answer = yield* expectJson(
              yield* send(
                each,
                people.maya,
                "POST",
                path,
                body([replace(read().ids[at], `new ${at}`)]),
              ),
              200,
              DocAgentEditAnswer,
            );
            assert.deepInclude(answer, { _tag: "DocAgentEdited", runId: null });
            assert.strictEqual(yield* rowsOf(team, doc.id), 0);
          }

          // The same, with the answer lost: the list forgets it, once it can't be on its way.
          const lost = teamWith(team, {
            ...transport,
            applyAgentCall: (input) =>
              transport
                .applyAgentCall({ ...input, runId: crypto.randomUUID() })
                .pipe(Effect.andThen(Effect.fail("lost"))),
          });
          yield* expectJson(
            yield* send(lost, people.maya, "POST", path, body([replace(read().ids[1], "TWO")])),
            503,
            WorkspacesUnavailable,
          );
          for (const [agedSeconds, left] of [
            [10, 1],
            [120, 0],
          ] as const) {
            yield* onDatabase(team.database, docAgentCallsForTests(doc.id, { agedSeconds }));
            yield* listRuns(team, people.maya, doc.id);
            assert.strictEqual(yield* rowsOf(team, doc.id), left);
          }
        }),
      ),
    timeout,
  );
});

describe("asking what became of a call", () => {
  it.live(
    "finds one that was done at once, and never denies one it can't be sure of",
    () =>
      withAgentDoc(["one", "two", "three"], ({ team, people, doc, rooms, body, read }) =>
        Effect.gen(function* () {
          const { transport } = rooms;
          const { ids } = read();
          const path = docAgentRunsPath(team.workspaceId, doc.id);
          const state = (at: Team, callId: string) => stateOf(at, people.maya, doc.id, callId);
          const lose = (at: Team, callId: string, op: DocAgentOp) =>
            Effect.flatMap(send(at, people.maya, "POST", path, body([op], { callId })), (answer) =>
              expectJson(answer, 503, WorkspacesUnavailable),
            );
          const deaf = teamWith(team, {
            ...transport,
            applyAgentCall: (input) =>
              transport.applyAgentCall(input).pipe(Effect.andThen(Effect.fail("lost"))),
          });
          const roomDown = teamWith(team, {
            ...transport,
            applyAgentCall: () => Effect.fail("down"),
            agentCallState: () => Effect.fail("down"),
          });

          const lost = crypto.randomUUID();
          yield* lose(deaf, lost, replace(ids[0], "ONE"));
          assert.strictEqual(yield* state(roomDown, lost), "unknown");
          assert.strictEqual(yield* state(team, lost), "applied");

          // It may still be on its way to the room.
          const early = crypto.randomUUID();
          yield* lose(roomDown, early, replace(ids[1], "TWO"));
          assert.strictEqual(yield* state(team, early), "unknown");
          yield* onDatabase(team.database, docAgentCallsForTests(doc.id, { agedSeconds: 120 }));
          assert.strictEqual(yield* state(team, early), "never");

          const refused = crypto.randomUUID();
          const answer = yield* send(
            team,
            people.maya,
            "POST",
            path,
            body([replace("gone.1", "X")], { callId: refused }),
          );
          yield* expectJson(answer, 200, DocAgentEditAnswer);
          assert.strictEqual(yield* state(team, refused), "never");
          assert.strictEqual(yield* state(team, crypto.randomUUID()), "never");

          // The room forgot calls since: this one may have been among them.
          rooms.roomOf(doc.id).forgetCalls();
          yield* lose(deaf, crypto.randomUUID(), replace(ids[2], "THREE"));
          assert.strictEqual(yield* state(team, lost), "unknown");
          assert.strictEqual(yield* state(team, early), "unknown");
          assert.strictEqual(yield* state(team, refused), "never");
        }),
      ),
    timeout,
  );

  it.live(
    "answers only the person whose call it is, on the doc it is of",
    () =>
      withAgentDoc(["one"], ({ team, people, spaceId, doc, edit, read }) =>
        Effect.gen(function* () {
          const callId = crypto.randomUUID();
          yield* edit([replace(read().ids[0], "ONE")], { callId });
          const state = (session: TestSession) => stateOf(team, session, doc.id, callId);
          assert.strictEqual(yield* state(people.maya), "applied");
          assert.strictEqual(
            yield* stateOf(team, people.maya, doc.id, callId.toUpperCase()),
            "applied",
          );
          // As one that never was.
          for (const other of [people.jonah, people.viewer, team.linus]) {
            assert.strictEqual(yield* state(other), "never");
          }
          for (const stranger of [team.eve, people.outsider, team.ada]) {
            const answer = yield* get(
              team,
              stranger,
              docAgentCallPath(team.workspaceId, doc.id, callId),
            );
            assert.strictEqual(answer.status, 404);
          }

          const second = yield* createSpaceDoc(team, team.linus, spaceId, { title: "Second" });
          assert.strictEqual(yield* stateOf(team, people.maya, second.id, callId), "never");
          const board = yield* createSpaceDoc(team, team.linus, spaceId, {
            title: "Board",
            kind: "whiteboard",
          });
          const own = yield* createDoc(team, people.maya, { title: "Mine" });
          for (const { id } of [board, own]) {
            yield* expectJson(
              yield* get(team, people.maya, docAgentCallPath(team.workspaceId, id, callId)),
              404,
              DocNotFound,
            );
          }

          // Who may only view it now still hears of what they did.
          yield* memberSet(team, team.linus, spaceId, people.maya.user.id, "view");
          assert.strictEqual(yield* state(people.maya), "applied");
          yield* removeMember(team, team.linus, spaceId, people.maya.user.id);
          yield* expectJson(
            yield* get(team, people.maya, docAgentCallPath(team.workspaceId, doc.id, callId)),
            404,
            DocNotFound,
          );
        }),
      ),
    timeout,
  );
});

describe("undoing over what someone wrote", () => {
  it.live(
    "keeps words and a title that are Jonah's, though the agent had written them before",
    () =>
      withAgentDoc(["one", "two"], ({ team, people, doc, open, edit, read }) =>
        Effect.gen(function* () {
          const { ids } = read();
          const first = yield* edit([
            replace(ids[0], "ONE"),
            replace(ids[1], "TWO"),
            { op: "set_title", title: "Draft" },
          ]);
          const seen = { ...read(), title: "Draft" };
          yield* edit([replace(seen.ids[0], "First"), { op: "set_title", title: "Final" }], {
            read: seen,
          });
          const jonah = open(people.jonah);
          jonah.textAt(0).delete(0, "First".length);
          jonah.textAt(0).insert(0, "ONE");
          jonah.send();
          const path = docPath(team.workspaceId, doc.id);
          const renamed = yield* send(team, people.jonah, "PATCH", path, { title: "Draft" });
          assert.strictEqual(renamed.status, 200);

          const undone = yield* undo(team, people.creator, doc.id, first.runId);
          assert.deepInclude(undone.run.undone, { restored: 1, edited: 1, title: "kept" });
          assert.deepStrictEqual(undone.run.undone?.editors, [
            { userId: people.jonah.user.id, name: people.jonah.user.name },
          ]);
          assert.deepStrictEqual(read().texts, ["ONE", "two"]);
          assert.strictEqual((yield* detailsOf(team, people.viewer, doc.id)).title, "Draft");
        }),
      ),
    timeout,
  );
});

/** Has the agent rename the doc, and the answer lost on the way back from its room. */
const loseRename = ({ team, people, doc, rooms, body }: Fixture, title: string) =>
  Effect.gen(function* () {
    const deaf = teamWith(team, {
      ...rooms.transport,
      applyAgentCall: (input) =>
        rooms.transport.applyAgentCall(input).pipe(Effect.andThen(Effect.fail("lost"))),
    });
    const ops: ReadonlyArray<DocAgentOp> = [{ op: "set_title", title }];
    yield* expectJson(
      yield* send(deaf, people.maya, "POST", docAgentRunsPath(team.workspaceId, doc.id), body(ops)),
      503,
      WorkspacesUnavailable,
    );
  });

describe("undoing a run whose last call is not on record yet", () => {
  it.live(
    "gives the doc its old title back, and never the one of the run that was undone",
    () =>
      withAgentDoc(["one"], (fixture) =>
        Effect.gen(function* () {
          const { team, people, doc, edit, read } = fixture;
          const { runId } = yield* edit([replace(read().ids[0], "ONE")]);
          yield* loseRename(fixture, "Proposal");
          const undone = yield* undo(team, people.jonah, doc.id, runId);
          assert.deepInclude(undone.run.undone, { restored: 1, title: "restored" });
          assert.strictEqual((yield* detailsOf(team, people.viewer, doc.id)).title, "Plan");
          assert.deepStrictEqual(read().texts, ["one"]);
        }),
      ),
    timeout,
  );

  it.live(
    "leaves the title that another run gave it since",
    () =>
      withAgentDoc(["one"], (fixture) =>
        Effect.gen(function* () {
          const { team, people, doc, edit, read } = fixture;
          const { runId } = yield* edit([replace(read().ids[0], "ONE")]);
          yield* loseRename(fixture, "Proposal");
          yield* edit([{ op: "set_title", title: "Final" }], { runKey: "turn-2" });
          yield* undo(team, people.jonah, doc.id, runId);
          assert.strictEqual((yield* detailsOf(team, people.viewer, doc.id)).title, "Final");
        }),
      ),
    timeout,
  );
});

describe("who may, and where", () => {
  it.live(
    "changes nothing once the doc is in another Space than the change is meant for",
    () =>
      withAgentDoc(["one"], ({ team, people, spaceId, doc, rooms, body, read }) =>
        Effect.gen(function* () {
          const { transport } = rooms;
          const other = yield* createSpace(team, team.linus, "Everyone");
          yield* memberSet(team, team.linus, other.id, people.maya.user.id, "edit");
          const path = docAgentRunsPath(team.workspaceId, doc.id);
          const request = body([replace(read().ids[0], "ONE")]);
          const refused = (at: Team) =>
            Effect.flatMap(send(at, people.maya, "POST", path, request), (answer) =>
              expectJson(answer, 409, DocPlaceChanged),
            );

          // Moved after Postgres was asked: the room heard of it, and has Postgres asked again.
          const raced = teamWith(team, {
            ...transport,
            applyAgentCall: (input) =>
              Effect.gen(function* () {
                if ((yield* detailsOf(team, people.maya, doc.id)).spaceId === spaceId) {
                  yield* movedToSpace(team, team.linus, doc.id, other.id);
                  for (const { changes } of team.recordedDocRooms.accessChanges) {
                    rooms.roomOf(doc.id).core.accessChanged(changes, Date.now());
                  }
                }
                return yield* transport.applyAgentCall(input);
              }).pipe(Effect.orDie),
          });
          yield* refused(raced);
          yield* refused(team);
          assert.deepStrictEqual(read().texts, ["one"]);

          const there = body([replace(read().ids[0], "ONE")], { spaceId: other.id });
          yield* expectJson(
            yield* send(team, people.maya, "POST", path, there),
            200,
            DocAgentEditAnswer,
          );
          assert.deepStrictEqual(read().texts, ["ONE"]);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses everyone without the right, and every doc that is not a Space's prose doc",
    () =>
      withAgentDoc(["one"], ({ team, people, spaceId, doc, body, edit, read }) =>
        Effect.gen(function* () {
          const { ids } = read();
          const { runId } = yield* edit([replace(ids[0], "ONE")]);
          const ops = [replace(ids[0], "MINE")];
          const path = docAgentRunsPath(team.workspaceId, doc.id);

          // Not of the workspace, or of the workspace and not of the Space.
          for (const session of [team.eve, people.outsider, team.ada]) {
            for (const answer of [
              yield* get(team, session, path),
              yield* get(team, session, docAgentRunPath(team.workspaceId, doc.id, runId ?? "")),
              yield* send(team, session, "POST", path, body(ops)),
              yield* pressUndo(team, session, doc.id, runId),
            ]) {
              assert.strictEqual(answer.status, 404);
            }
          }
          for (const session of [people.viewer, people.commenter]) {
            yield* expectJson(
              yield* send(team, session, "POST", path, body(ops)),
              403,
              DocActionNotAllowed,
            );
            yield* expectJson(
              yield* pressUndo(team, session, doc.id, runId),
              403,
              DocActionNotAllowed,
            );
          }

          // The same person, once they lost the right.
          yield* memberSet(team, team.linus, spaceId, people.maya.user.id, "view");
          yield* expectJson(
            yield* send(team, people.maya, "POST", path, body(ops)),
            403,
            DocActionNotAllowed,
          );
          yield* removeMember(team, team.linus, spaceId, people.maya.user.id);
          yield* expectJson(
            yield* send(team, people.maya, "POST", path, body(ops)),
            404,
            DocNotFound,
          );

          const own = yield* createDoc(team, team.linus, { title: "Mine" });
          const others = [own];
          for (const kind of ["whiteboard", "slides", "sheets"] as const) {
            others.push(yield* createSpaceDoc(team, team.linus, spaceId, { title: kind, kind }));
          }
          for (const other of others) {
            const at = docAgentRunsPath(team.workspaceId, other.id);
            for (const answer of [
              yield* get(team, team.linus, at),
              yield* send(team, team.linus, "POST", at, body(ops)),
              yield* pressUndo(team, team.linus, other.id, runId),
            ]) {
              yield* expectJson(answer, 404, DocNotFound);
            }
          }

          // A run is only of its own doc.
          const second = yield* createSpaceDoc(team, team.linus, spaceId, { title: "Second" });
          for (const id of [runId, crypto.randomUUID(), "not-an-id"]) {
            yield* expectJson(
              yield* pressUndo(team, team.linus, second.id, id),
              404,
              DocAgentRunNotFound,
            );
          }
          assert.deepStrictEqual(read().texts, ["ONE"]);

          yield* remove(team, team.linus, docPath(team.workspaceId, doc.id));
          yield* expectJson(yield* pressUndo(team, team.linus, doc.id, runId), 404, DocNotFound);
          assert.strictEqual(yield* rowsOf(team, doc.id), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses what is malformed or too large, and a doc of a newer format, and records nothing",
    () =>
      withAgentDoc(["one"], ({ team, people, doc, rooms, body, read }) =>
        Effect.gen(function* () {
          const ops = [replace(read().ids[0], "ONE")];
          const good = body(ops);
          const path = docAgentRunsPath(team.workspaceId, doc.id);
          const seen = { title: null, blocks: [] };
          for (const bad of [
            {},
            { ...good, callId: "call" },
            { ...good, agent: "" },
            { ...good, agent: "Claude\nCode" },
            { ...good, agent: "a".repeat(200) },
            { ...good, runKey: "" },
            { ...good, spaceId: undefined },
            { ...good, spaceId: "engineering" },
            { ...good, runKey: "turn\u0000" },
            { ...good, ops: [] },
            { ...good, ops: Array.from({ length: 201 }, () => ops[0]) },
            { ...good, ops: [{ op: "drop_doc" }] },
            { ...good, seen: { ...seen, stateVector: "not base64!" } },
            { ...good, ops: [replace("a.1", "x".repeat(docAgentEditMaxBytes))] },
          ]) {
            yield* expectJson(
              yield* send(team, people.maya, "POST", path, bad),
              400,
              InvalidWorkspaceRequest,
            );
          }

          rooms.roomOf(doc.id).core.formatVersionChanged({
            workspaceId: team.workspaceId,
            docId: doc.id,
            formatVersion: newestDocFormatVersionOf("doc") + 1,
          });
          yield* expectJson(
            yield* send(team, people.maya, "POST", path, good),
            400,
            InvalidWorkspaceRequest,
          );
          assert.deepStrictEqual(read().texts, ["one"]);
          assert.strictEqual(yield* rowsOf(team, doc.id), 0);
        }),
      ),
    timeout,
  );
});
