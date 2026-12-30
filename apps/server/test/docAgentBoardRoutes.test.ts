import { assert, describe, it } from "@effect/vitest";
import {
  BoardAgentEditAnswer,
  type Doc,
  DocActionNotAllowed,
  docAgentCallPath,
  type DocAgentRunDetail,
  DocAgentRunNotFound,
  docAgentRunPath,
  docAgentRunsPath,
  DocNotFound,
  docPath,
  DocPlaceChanged,
  InvalidWorkspaceRequest,
  SpaceList,
  WorkspacesUnavailable,
  workspaceSpacesPath,
} from "@zeke/shared";
import { docAgentRunWords, docAgentUndoWords } from "@zeke/shared/docAgentRunWords";
import { Effect } from "effect";
import { deleteUser, type TestSession } from "./testBetterAuth.ts";
import {
  type AgentTeam,
  connect,
  listRuns,
  pressUndo,
  readRun,
  rowsOf,
  runsTold,
  stateOf,
  teamWith,
  undo,
  withAgentTeam,
} from "./testDocAgentRoutes.ts";
import { openBoardCopy, readBoardAs } from "./testDocAgents.ts";
import { createDoc, detailsOf, get, send } from "./testDocRoutes.ts";
import { bearer, expectJson, timeout } from "./testRoutes.ts";
import {
  createSpace,
  createSpaceDoc,
  memberSet,
  movedToSpace,
  removeMember,
} from "./testSpaceRoutes.ts";

/**
 * What agents change on a Space's whiteboard: the same routes, Postgres and
 * room as for its prose docs (`docAgentRunRoutes.test.ts`), which hold for
 * both. Here is what differs on a board, and who may do what there.
 */

type Edited = Extract<BoardAgentEditAnswer, { _tag: "BoardAgentEdited" }>;

interface Options {
  readonly title?: string;
  readonly callId?: string;
  readonly runKey?: string;
  readonly spaceId?: string;
  readonly read?: ReturnType<typeof readBoardAs>;
}

interface Fixture extends AgentTeam {
  readonly board: Doc;
  readonly open: (session: TestSession) => ReturnType<typeof openBoardCopy>;
  /** The board as an agent reads it now, with the title given. */
  readonly read: (title?: string) => ReturnType<typeof readBoardAs>;
  readonly body: (boardOps: ReadonlyArray<object>, options?: Options) => object;
  readonly edit: (
    boardOps: ReadonlyArray<object>,
    options?: Options,
  ) => Effect.Effect<Edited, unknown>;
}

/** A whiteboard in a Space with Maya and Jonah as editors, with a sticky for each of `ids`. */
const withBoard = <A, E>(
  ids: ReadonlyArray<string>,
  use: (fixture: Fixture) => Effect.Effect<A, E>,
) =>
  withAgentTeam((agentTeam) =>
    Effect.gen(function* () {
      const { team, people, spaceId, rooms } = agentTeam;
      const board = yield* createSpaceDoc(team, team.linus, spaceId, {
        title: "Plan",
        kind: "whiteboard",
      });
      const room = rooms.roomOf(board.id);
      const open = (session: TestSession) =>
        openBoardCopy(room.core, connect(room, team, board, session), () => Date.now());
      const linus = open(team.linus);
      for (const [at, id] of ids.entries()) linus.add(id, id, at * 300);
      linus.send();
      const read = (title = "Plan") => readBoardAs(title, room.storage.readSnapshot());
      const body: Fixture["body"] = (boardOps, options = {}) => {
        const { title, items, stateVector } = options.read ?? read();
        return {
          callId: options.callId ?? crypto.randomUUID(),
          runKey: options.runKey ?? "turn-1",
          agent: "Claude Code",
          spaceId: options.spaceId ?? spaceId,
          boardOps,
          ...(options.title === undefined ? {} : { title: options.title }),
          seen: { title, items, stateVector: Buffer.from(stateVector).toString("base64") },
        };
      };
      const edit: Fixture["edit"] = (boardOps, options) =>
        Effect.gen(function* () {
          const path = docAgentRunsPath(team.workspaceId, board.id);
          const answer = yield* expectJson(
            yield* send(team, people.maya, "POST", path, body(boardOps, options)),
            200,
            BoardAgentEditAnswer,
          );
          return "runId" in answer ? answer : assert.fail(JSON.stringify(answer));
        });
      return yield* use({ ...agentTeam, board, open, read, body, edit });
    }),
  );

const say = (item: string | undefined, text: string) => ({ op: "set_text", item, text });

const personOf = ({ user }: TestSession) => ({ userId: user.id, name: user.name });

const undoLine = ({ run }: DocAgentRunDetail) =>
  run.undone === null
    ? null
    : docAgentUndoWords(
        run.undone,
        run.undone.editors.map(({ name }) => name),
        run.undone.isEditorUnknown,
      );

describe("two people on a whiteboard while an agent's run is undone", () => {
  it.live(
    "takes back what nobody touched, live, keeps Jonah's note and names Jonah, and undoes once",
    () =>
      withBoard(["one", "two", "three", "four"], (fixture) =>
        Effect.gen(function* () {
          const { team, people, board, edit, open, read } = fixture;
          const maya = open(people.maya);
          const jonah = open(people.jonah);
          const { runId, ids } = yield* edit([
            say("one", "ONE"),
            say("two", "TWO"),
            { op: "add_sticky", id: "n", text: "extra", at: [0, 900] },
          ]);
          // The same turn goes on: one run.
          const second = yield* edit([{ op: "delete", items: ["four"] }]);
          assert.strictEqual(second.runId, runId);
          for (const copy of [maya, jonah]) copy.receive();
          const extra = ids["n"] ?? "";
          assert.deepStrictEqual(jonah.texts(), {
            one: "ONE",
            two: "TWO",
            three: "three",
            [extra]: "extra",
          });

          jonah.say("two", "TWO by Jonah");
          jonah.send();
          // Both go on, and none of it is sent before the Undo.
          jonah.say("three", "three more");
          jonah.add("mine", "Jonah's own", 2_000);
          jonah.move("one", 0, 700);
          maya.add("hers", "Maya's own", 2_500);

          // Two people press Undo at once, neither of them the run's own.
          const [first, other] = yield* Effect.all(
            [
              undo(team, people.creator, board.id, runId),
              undo(team, people.editor, board.id, runId),
            ],
            { concurrency: "unbounded" },
          );
          assert.deepStrictEqual(first, other);
          assert.deepInclude(first.run.undone, { restored: 2, removed: 1, edited: 1, gone: 0 });
          assert.deepStrictEqual(first.run.undone?.editors, [personOf(people.jonah)]);
          assert.strictEqual(undoLine(first), "3 changes undone. 1 kept, because Jonah edited it.");
          assert.deepStrictEqual(
            first.marks.map(({ blockId, kind }) => [blockId, kind]),
            [["two", "changed"]],
          );

          // It is live before anyone sends more.
          maya.receive();
          assert.deepInclude(maya.texts(), { one: "one", two: "TWO by Jonah", four: "four" });
          assert.notProperty(maya.texts(), extra);

          for (const copy of [jonah, maya]) copy.send();
          for (const copy of [jonah, maya]) copy.receive();
          const merged = {
            one: "one",
            two: "TWO by Jonah",
            three: "three more",
            four: "four",
            mine: "Jonah's own",
            hers: "Maya's own",
          };
          for (const copy of [maya, jonah, { texts: () => read().texts }]) {
            assert.deepStrictEqual(copy.texts(), merged);
          }

          // A third press, later, finds it undone.
          assert.deepStrictEqual(yield* undo(team, people.jonah, board.id, runId), first);
          assert.deepStrictEqual(read().texts, merged);
          assert.lengthOf((yield* listRuns(team, people.viewer, board.id)).runs, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps words and a title that are Jonah's, though the agent had written them before",
    () =>
      withBoard(["one", "two"], ({ team, people, board, open, edit, read }) =>
        Effect.gen(function* () {
          const first = yield* edit([say("one", "Draft"), say("two", "TWO")], { title: "Draft" });
          yield* edit([say("one", "Final")], { title: "Final", read: read("Draft") });
          const jonah = open(people.jonah);
          jonah.say("one", "Draft");
          jonah.send();
          const path = docPath(team.workspaceId, board.id);
          const renamed = yield* send(team, people.jonah, "PATCH", path, { title: "Draft" });
          assert.strictEqual(renamed.status, 200);

          const undone = yield* undo(team, people.creator, board.id, first.runId);
          assert.deepInclude(undone.run.undone, { restored: 1, edited: 1, title: "kept" });
          assert.deepStrictEqual(undone.run.undone?.editors, [personOf(people.jonah)]);
          assert.deepStrictEqual(read().texts, { one: "Draft", two: "two" });
          assert.strictEqual((yield* detailsOf(team, people.viewer, board.id)).title, "Draft");
        }),
      ),
    timeout,
  );

  it.live(
    "brings back Jonah's words on a note the agent deleted, and names Jonah for one it added",
    () =>
      withBoard(["one"], ({ team, people, board, open, edit, read }) =>
        Effect.gen(function* () {
          const { runId, ids } = yield* edit([
            say("one", "ONE"),
            { op: "add_sticky", id: "n", text: "extra" },
          ]);
          const extra = ids["n"] ?? "";
          const jonah = open(people.jonah);
          jonah.say("one", "one by Jonah");
          jonah.say(extra, "extra by Jonah");
          jonah.send();
          yield* edit([{ op: "delete", items: ["one"] }, say(extra, "extra again")]);

          const undone = yield* undo(team, people.creator, board.id, runId);
          assert.deepInclude(undone.run.undone, { restored: 1, removed: 0, edited: 1, gone: 0 });
          assert.deepStrictEqual(undone.run.undone?.editors, [personOf(people.jonah)]);
          assert.strictEqual(undoLine(undone), "1 change undone. 1 kept, because Jonah edited it.");
          assert.deepStrictEqual(
            undone.marks.map(({ blockId, kind }) => [blockId, kind]),
            [[extra, "added"]],
          );
          assert.deepStrictEqual(read().texts, { one: "one by Jonah", [extra]: "extra again" });
        }),
      ),
    timeout,
  );

  it.live(
    "keeps notes Jonah changed and then put back as the agent had them, and names Jonah",
    () =>
      withBoard(["one", "two"], ({ team, people, board, open, edit, read }) =>
        Effect.gen(function* () {
          const jonah = open(people.jonah);
          const changesAndPutsBack = (item: string, text: string) => {
            jonah.receive();
            jonah.say(item, `${text} by Jonah`);
            jonah.send();
            jonah.say(item, text);
            jonah.send();
          };
          const changed = yield* edit([say("one", "ONE"), say("two", "TWO")]);
          changesAndPutsBack("one", "ONE");
          const first = yield* undo(team, people.creator, board.id, changed.runId);
          assert.deepInclude(first.run.undone, { restored: 1, removed: 0, edited: 1, gone: 0 });
          assert.deepStrictEqual(first.run.undone?.editors, [personOf(people.jonah)]);
          assert.isFalse(first.run.undone?.isEditorUnknown);
          assert.deepStrictEqual(read().texts, { one: "ONE", two: "two" });

          const added = yield* edit([{ op: "add_sticky", id: "n", text: "extra" }], {
            runKey: "turn-2",
          });
          const extra = added.ids["n"] ?? "";
          changesAndPutsBack(extra, "extra");
          const second = yield* undo(team, people.creator, board.id, added.runId);
          assert.deepInclude(second.run.undone, { restored: 0, removed: 0, edited: 1, gone: 0 });
          assert.strictEqual(
            undoLine(second),
            "No changes undone. 1 kept, because Jonah edited it.",
          );
          assert.deepStrictEqual(read().texts, { one: "ONE", two: "two", [extra]: "extra" });
        }),
      ),
    timeout,
  );

  it.live(
    "names nobody once the account of who edited is deleted, or when an item was deleted",
    () =>
      withBoard(["one", "two"], ({ team, people, board, open, edit }) =>
        Effect.gen(function* () {
          const { runId } = yield* edit([say("one", "ONE")]);
          const jonah = open(people.jonah);
          jonah.say("one", "ONE by Jonah");
          jonah.send();
          const known = yield* undo(team, people.creator, board.id, runId);
          assert.isFalse(known.run.undone?.isEditorUnknown);
          yield* deleteUser(team.betterAuth, people.jonah.user.id);
          const gone = yield* readRun(team, people.viewer, board.id, runId);
          assert.deepStrictEqual(gone.run.undone?.editors, []);
          assert.isTrue(gone.run.undone?.isEditorUnknown);
          assert.strictEqual(
            undoLine(gone),
            "No changes undone. 1 kept, because it was edited since.",
          );

          const next = yield* edit([say("two", "TWO")], { runKey: "turn-2" });
          const maya = open(people.maya);
          maya.remove("two");
          maya.send();
          const left = yield* undo(team, people.creator, board.id, next.runId);
          assert.deepInclude(left.run.undone, { edited: 1, gone: 1, isEditorUnknown: true });
          assert.deepStrictEqual(left.marks, []);
        }),
      ),
    timeout,
  );
});

describe("an agent's call on a whiteboard", () => {
  it.live(
    "is done once however often it is sent, told live, and listed by the kinds of items",
    () =>
      withBoard(["one"], ({ team, people, board, rooms, edit, body, read }) =>
        Effect.gen(function* () {
          team.recordedRooms.told.length = 0;
          const callId = crypto.randomUUID();
          const ops = [{ op: "add_sticky", id: "n", text: "extra" }];
          const path = docAgentRunsPath(team.workspaceId, board.id);
          const request = body(ops, { callId });
          const both = yield* Effect.all(
            [
              send(team, people.maya, "POST", path, request),
              send(team, people.maya, "POST", path, request),
            ],
            { concurrency: "unbounded" },
          );
          const first = yield* expectJson(both[0], 200, BoardAgentEditAnswer);
          const again = yield* expectJson(both[1], 200, BoardAgentEditAnswer);
          assert.deepStrictEqual(first, again);
          assert.lengthOf(Object.keys(read().texts), 2);
          const told = runsTold(team);
          assert.lengthOf(told, 1);
          assert.include(told[0]?.userIds ?? [], people.viewer.user.id);

          // Answered from the record, once the room forgot it and cannot be reached.
          rooms.roomOf(board.id).forgetCalls();
          const late = yield* send(teamWith(team, {}), people.maya, "POST", path, request);
          assert.deepStrictEqual(yield* expectJson(late, 200, BoardAgentEditAnswer), first);

          const { runs } = yield* listRuns(team, people.viewer, board.id);
          assert.lengthOf(runs, 1);
          assert.deepInclude(runs[0], { runKey: null, person: personOf(people.maya) });
          assert.strictEqual(
            docAgentRunWords("Maya", "Claude Code", runs[0]!.summary),
            "Maya added 1 note with Claude Code",
          );

          // The agent goes on with what the answer said, and nothing new to read.
          const made = "written" in first ? first.written : [];
          const goesOn = { ...read(), items: [...made] };
          const id = "ids" in first ? first.ids["n"] : undefined;
          yield* edit([say(id, "extra, reworded")], { read: goesOn });
          assert.deepInclude(read().texts, { [id ?? ""]: "extra, reworded" });
          assert.isNull((yield* edit([say("one", "one")], { runKey: "turn-2" })).runId);
          assert.isNull((yield* edit([], { runKey: "turn-2", title: "Plan" })).runId);

          team.recordedRooms.told.length = 0;
          yield* undo(team, people.jonah, board.id, runs[0]?.id ?? "");
          assert.lengthOf(runsTold(team), 1);
          assert.deepStrictEqual(read().texts, { one: "one" });
        }),
      ),
    timeout,
  );

  it.live(
    "is refused when someone changed the item first, and names them",
    () =>
      withBoard(["one", "two"], ({ team, people, board, open, body, read }) =>
        Effect.gen(function* () {
          const seen = read();
          const jonah = open(people.jonah);
          jonah.say("one", "one by Jonah");
          jonah.send();
          const callId = crypto.randomUUID();
          const answer = yield* expectJson(
            yield* send(
              team,
              people.maya,
              "POST",
              docAgentRunsPath(team.workspaceId, board.id),
              body([say("two", "TWO"), say("one", "ONE")], { read: seen, callId }),
            ),
            200,
            BoardAgentEditAnswer,
          );
          if (!("problems" in answer)) assert.fail("It was not refused.");
          assert.deepInclude(answer.problems[0], {
            index: 1,
            code: "version_conflict",
            changedIds: ["one"],
          });
          // What it says now is only told by a read.
          assert.notInclude(answer.problems[0]?.message, "one by Jonah");
          assert.deepStrictEqual(answer.blocks, []);
          assert.deepStrictEqual(answer.changedBy, [personOf(people.jonah)]);
          assert.deepStrictEqual(read().texts, { one: "one by Jonah", two: "two" });
          assert.strictEqual(yield* rowsOf(team, board.id), 0);
          assert.strictEqual(yield* stateOf(team, people.maya, board.id, callId), "never");
        }),
      ),
    timeout,
  );

  it.live(
    "is refused when the title is another, without telling it, and needs none to change the rest",
    () =>
      withBoard(["one"], ({ team, people, spaceId, board, body, read }) =>
        Effect.gen(function* () {
          const path = docAgentRunsPath(team.workspaceId, board.id);
          const request = body([say("one", "ONE")], { title: "Mine", read: read("Old") });
          const refused = yield* expectJson(
            yield* send(team, people.maya, "POST", path, request),
            200,
            BoardAgentEditAnswer,
          );
          if (!("problems" in refused)) assert.fail("It was not refused.");
          assert.strictEqual(refused.problems[0]?.code, "version_conflict");
          assert.notInclude(JSON.stringify(refused), "Plan");

          const untitled = yield* createSpaceDoc(team, team.linus, spaceId, { kind: "whiteboard" });
          const ops = [{ op: "add_sticky", text: "first" }];
          const answer = yield* expectJson(
            yield* send(
              team,
              people.maya,
              "POST",
              docAgentRunsPath(team.workspaceId, untitled.id),
              { ...body(ops), seen: { title: null, items: [] } },
            ),
            200,
            BoardAgentEditAnswer,
          );
          assert.deepInclude(answer, { _tag: "BoardAgentEdited", title: "" });
        }),
      ),
    timeout,
  );

  it.live(
    "whose answer was lost is found again by the next list",
    () =>
      withBoard(["one"], ({ team, people, board, rooms, body, read }) =>
        Effect.gen(function* () {
          const { transport } = rooms;
          const deaf = teamWith(team, {
            ...transport,
            applyAgentCall: (input) =>
              transport.applyAgentCall(input).pipe(Effect.andThen(Effect.fail("lost"))),
          });
          const path = docAgentRunsPath(team.workspaceId, board.id);
          const request = body([say("one", "ONE")], { title: "Final" });
          const lost = yield* send(deaf, people.maya, "POST", path, request);
          yield* expectJson(lost, 503, WorkspacesUnavailable);
          assert.deepStrictEqual(read().texts, { one: "ONE" });
          const again = yield* send(team, people.maya, "POST", path, request);
          const answer = yield* expectJson(again, 200, BoardAgentEditAnswer);
          assert.deepInclude(answer, { _tag: "BoardAgentEdited", title: "Final" });
          const { runs } = yield* listRuns(team, people.maya, board.id);
          const undone = yield* undo(team, people.jonah, board.id, runs[0]?.id ?? "");
          assert.deepInclude(undone.run.undone, { restored: 1, title: "restored" });
          assert.strictEqual((yield* detailsOf(team, people.viewer, board.id)).title, "Plan");
        }),
      ),
    timeout,
  );
});

describe("who may, and where, on a whiteboard", () => {
  it.live(
    "tells nobody what an item said before, only which of those there changed",
    () =>
      withBoard(["s0", "s1"], (fixture) =>
        Effect.gen(function* () {
          const { team, people, board, open, edit } = fixture;
          const linus = open(team.linus);
          linus.say("s0", "the first secret");
          linus.say("s1", "the second secret");
          linus.send();
          const { runId } = yield* edit([say("s0", "public"), { op: "delete", items: ["s1"] }]);
          const readers = [people.viewer, people.commenter, people.jonah, people.maya];
          const check = (undone: boolean) =>
            Effect.forEach(readers, (reader) =>
              Effect.gen(function* () {
                const detail = yield* readRun(team, reader, board.id, runId);
                const list = yield* listRuns(team, reader, board.id);
                assert.notInclude(JSON.stringify([detail, list]), "secret");
                assert.strictEqual(detail.run.undone !== null, undone);
                assert.deepStrictEqual(detail.marks, [
                  {
                    key: "s0",
                    kind: "changed",
                    blockId: "s0",
                    before: null,
                    wasKind: null,
                    above: [],
                    below: [],
                  },
                ]);
              }),
            );
          yield* check(false);
          const jonah = open(people.jonah);
          jonah.say("s0", "public, by Jonah");
          jonah.send();
          yield* undo(team, people.jonah, board.id, runId);
          yield* check(true);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses everyone without the right, and every doc that is not a Space's",
    () =>
      withBoard(["one"], ({ team, people, spaceId, board, body, edit, read }) =>
        Effect.gen(function* () {
          const callId = crypto.randomUUID();
          const { runId } = yield* edit([say("one", "ONE")], { callId });
          const request = body([say("one", "MINE")]);
          const path = docAgentRunsPath(team.workspaceId, board.id);
          const callPath = docAgentCallPath(team.workspaceId, board.id, callId);

          // Not of the workspace, or of the workspace and not of the Space.
          for (const session of [team.eve, people.outsider, team.ada]) {
            for (const answer of [
              yield* get(team, session, path),
              yield* get(team, session, docAgentRunPath(team.workspaceId, board.id, runId ?? "")),
              yield* get(team, session, callPath),
              yield* send(team, session, "POST", path, request),
              yield* pressUndo(team, session, board.id, runId),
            ]) {
              assert.strictEqual(answer.status, 404);
            }
          }
          assert.strictEqual(yield* stateOf(team, people.maya, board.id, callId), "applied");
          // An app that opens no whiteboards finds none.
          const headers = bearer(people.maya.token);
          const older = yield* Effect.promise(() => team.handler(path, { headers }));
          assert.strictEqual(older.status, 404);
          for (const other of [people.jonah, people.viewer]) {
            assert.strictEqual(yield* stateOf(team, other, board.id, callId), "never");
          }
          for (const session of [people.viewer, people.commenter]) {
            for (const answer of [
              yield* send(team, session, "POST", path, request),
              yield* pressUndo(team, session, board.id, runId),
            ]) {
              yield* expectJson(answer, 403, DocActionNotAllowed);
            }
          }
          yield* memberSet(team, team.linus, spaceId, people.maya.user.id, "view");
          yield* expectJson(
            yield* send(team, people.maya, "POST", path, request),
            403,
            DocActionNotAllowed,
          );
          yield* removeMember(team, team.linus, spaceId, people.maya.user.id);
          yield* expectJson(
            yield* send(team, people.maya, "POST", path, request),
            404,
            DocNotFound,
          );

          const others = [
            yield* createDoc(team, team.linus, { title: "Mine", kind: "whiteboard" }),
          ];
          for (const kind of ["slides", "sheets"] as const) {
            others.push(yield* createSpaceDoc(team, team.linus, spaceId, { title: kind, kind }));
          }
          const asDoc = {
            ...request,
            ops: [{ op: "insert_blocks", after: null, markdown: "MINE" }],
            seen: { title: null, blocks: [] },
          };
          for (const { id } of others) {
            const at = docAgentRunsPath(team.workspaceId, id);
            for (const answer of [
              yield* get(team, team.linus, at),
              yield* send(team, team.linus, "POST", at, request),
              yield* send(team, team.linus, "POST", at, asDoc),
              yield* pressUndo(team, team.linus, id, runId),
            ]) {
              yield* expectJson(answer, 404, DocNotFound);
            }
          }

          const second = yield* createSpaceDoc(team, team.linus, spaceId, { kind: "whiteboard" });
          yield* expectJson(
            yield* pressUndo(team, team.linus, second.id, runId),
            404,
            DocAgentRunNotFound,
          );
          assert.deepStrictEqual(read().texts, { one: "ONE" });
        }),
      ),
    timeout,
  );

  it.live(
    "changes nothing once the board is in another Space than the change is meant for",
    () =>
      withBoard(["one"], ({ team, people, board, body, read }) =>
        Effect.gen(function* () {
          const other = yield* createSpace(team, team.linus, "Everyone");
          yield* memberSet(team, team.linus, other.id, people.maya.user.id, "edit");
          const path = docAgentRunsPath(team.workspaceId, board.id);
          const ops = [say("one", "ONE")];
          const elsewhere = body(ops, { spaceId: other.id });
          yield* expectJson(
            yield* send(team, people.maya, "POST", path, elsewhere),
            409,
            DocPlaceChanged,
          );
          yield* movedToSpace(team, team.linus, board.id, other.id);
          yield* expectJson(
            yield* send(team, people.maya, "POST", path, body(ops)),
            409,
            DocPlaceChanged,
          );
          assert.deepStrictEqual(read().texts, { one: "one" });
          assert.strictEqual(yield* rowsOf(team, board.id), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses what is malformed, and what no agent may do, and records nothing",
    () =>
      withBoard(["one"], ({ team, people, board, body, read }) =>
        Effect.gen(function* () {
          const path = docAgentRunsPath(team.workspaceId, board.id);
          const good = body([say("one", "ONE")]);
          const post = (request: object) => send(team, people.maya, "POST", path, request);
          for (const bad of [
            {},
            { ...good, callId: "call" },
            { ...good, runKey: "turn\u0000" },
            { ...good, runKey: "turn\n1" },
            { ...good, agent: "Claude\nCode" },
            { ...good, spaceId: undefined },
            { ...good, boardOps: [] },
            { ...good, boardOps: Array.from({ length: 201 }, () => say("one", "ONE")) },
            { ...good, boardOps: ["delete"] },
            { ...good, seen: { title: null, items: [], stateVector: "not base64!" } },
            { ...good, seen: { title: null, items: [{ id: "__proto__", mark: "x" }] } },
            // A prose doc's request.
            { ...good, boardOps: undefined, ops: [{ op: "set_title", title: "x" }] },
          ]) {
            yield* expectJson(yield* post(bad), 400, InvalidWorkspaceRequest);
          }

          // No operation makes a card, so none says what a doc holds under its name.
          const target = { kind: "doc", docId: crypto.randomUUID() };
          for (const op of [
            { op: "add_card", target },
            { op: "add_sticky", text: "x", target },
            { op: "replace_body", body: {} },
          ]) {
            const answer = yield* expectJson(yield* post(body([op])), 200, BoardAgentEditAnswer);
            if (!("problems" in answer)) assert.fail("It was not refused.");
            assert.strictEqual(answer.problems[0]?.code, "invalid_payload");
          }
          assert.deepStrictEqual(read().texts, { one: "one" });
          assert.strictEqual(yield* rowsOf(team, board.id), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "says that this server takes agents' changes of whiteboards",
    () =>
      withAgentTeam(({ team, people }) =>
        Effect.gen(function* () {
          const answer = yield* get(team, people.maya, workspaceSpacesPath(team.workspaceId));
          assert.deepInclude(yield* expectJson(answer, 200, SpaceList), {
            agentDocEditsSupported: true,
            agentBoardEditsSupported: true,
          });
        }),
      ),
    timeout,
  );
});
