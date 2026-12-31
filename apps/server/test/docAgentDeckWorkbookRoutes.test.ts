import { assert, describe, it } from "@effect/vitest";
import {
  DeckAgentEditAnswer,
  type Doc,
  DocActionNotAllowed,
  docAgentCallPath,
  DocAgentRunDetail,
  DocAgentRunNotFound,
  docAgentRunPath,
  docAgentRunsPath,
  DocNotFound,
  docPath,
  DocPlaceChanged,
  InvalidWorkspaceRequest,
  WorkbookAgentEditAnswer,
} from "@zeke/shared";
import { docAgentRunWords, docAgentUndoWords } from "@zeke/shared/docAgentRunWords";
import { docAgentShowWords } from "@zeke/shared/docAgentRunsView";
import { Effect, Schema } from "effect";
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
import {
  openDeckCopy,
  openWorkbookCopy,
  readDeckAs,
  readWorkbookAs,
  type RoomCore,
} from "./testDocAgents.ts";
import type { FakeSocket } from "./testDocRoom.ts";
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
 * What agents change in a Space's decks and workbooks: the same routes,
 * Postgres and room as for its prose docs (`docAgentRunRoutes.test.ts`). Both
 * kinds are asked the same here, of a doc with a few parts that each say one
 * thing: a slide with a text on it, a sheet with a word in A1.
 */

const PartsAnswer = Schema.Union([DeckAgentEditAnswer, WorkbookAgentEditAnswer]);
type Edited = Extract<typeof PartsAnswer.Type, { _tag: "DeckAgentEdited" | "WorkbookAgentEdited" }>;

type Op = Readonly<Record<string, unknown>>;

/** What a kind calls the same thing. */
interface Kind {
  readonly kind: "slides" | "sheets";
  readonly tag: Edited["_tag"];
  readonly opsKey: "slideOps" | "sheetOps";
  readonly open: (
    core: RoomCore,
    socket: FakeSocket,
    now: () => number,
  ) => Omit<ReturnType<typeof openDeckCopy>, "edit">;
  readonly readAs: typeof readDeckAs;
  readonly say: (part: string, text: string) => Op;
  readonly add: (id: string, text: string) => Op;
  readonly remove: (part: string) => Op;
  /** The mark on what `say` changes, its place and what it said before. */
  readonly said: (part: string, before: string) => object;
  /** The part whose mark `say` goes by. */
  readonly partOf: (part: string) => string;
  /** What a run that changed two parts, added one and deleted one is said to have done. */
  readonly line: string;
}

const kinds: ReadonlyArray<Kind> = [
  {
    kind: "slides",
    tag: "DeckAgentEdited",
    opsKey: "slideOps",
    open: openDeckCopy,
    readAs: readDeckAs,
    say: (part, text) => ({ op: "update_element", element: `${part}-text`, set: { text } }),
    add: (id, text) => ({
      op: "add_slide",
      id,
      elements: [{ kind: "text", x: 0, y: 0, width: 400, height: 100, text }],
    }),
    remove: (slide) => ({ op: "delete_slide", slide }),
    said: (part, text) => ({
      key: `${part}#${part}-text`,
      kind: "changed",
      blockId: part,
      elementId: `${part}-text`,
      before: { text },
    }),
    partOf: (part) => `${part}-text`,
    line: "Maya added 1 slide, changed 2 slides and deleted 1 slide with Claude Code",
  },
  {
    kind: "sheets",
    tag: "WorkbookAgentEdited",
    opsKey: "sheetOps",
    open: openWorkbookCopy,
    readAs: readWorkbookAs,
    say: (part, input) => ({ op: "set_cell", sheetId: part, cell: "A1", input }),
    add: (id, text) => ({
      op: "add_sheet",
      sheetId: id,
      name: "Extra",
      cells: { A1: { input: text } },
    }),
    remove: (sheetId) => ({ op: "delete_sheet", sheetId }),
    said: (part, input) => ({
      key: `cell#${part}!A1`,
      kind: "changed",
      blockId: part,
      cell: "A1",
      before: { input },
    }),
    partOf: (part) => `cell#${part}!A1`,
    line: "Maya added 1 sheet, changed 2 cells and deleted 1 sheet with Claude Code",
  },
];

interface Options {
  readonly title?: string;
  readonly callId?: string;
  readonly runKey?: string;
  readonly spaceId?: string;
  readonly read?: ReturnType<typeof readDeckAs>;
}

interface Fixture extends AgentTeam {
  readonly doc: Doc;
  readonly path: string;
  readonly open: (session: TestSession) => ReturnType<Kind["open"]>;
  /** The doc as an agent reads it now, with the title given. */
  readonly read: (title?: string) => ReturnType<typeof readDeckAs>;
  readonly body: (ops: ReadonlyArray<Op>, options?: Options) => object;
  /** The answer to Maya's agent. */
  readonly ask: (
    ops: ReadonlyArray<Op>,
    options?: Options,
  ) => Effect.Effect<typeof PartsAnswer.Type, unknown>;
  readonly edit: (ops: ReadonlyArray<Op>, options?: Options) => Effect.Effect<Edited, unknown>;
}

const rate = (formula: string) => ({ op: "set_named_range", name: "Rate", formula });

const bars = (id: string, name: string) => ({
  op: "upsert_sheet_chart",
  chart: {
    id,
    sheetId: "one",
    kind: "bar",
    categoriesRange: "A1:A2",
    seriesRanges: [{ id: "s", name, range: "A1:A2" }],
  },
});

const isNothingToShow = (undone: DocAgentRunDetail) => {
  assert.deepInclude(undone.run.undone, { edited: 1, gone: 1 });
  assert.deepStrictEqual(undone.marks, []);
  assert.isNull(docAgentShowWords(Schema.encodeSync(DocAgentRunDetail)(undone).run, false));
};

const personOf = ({ user }: TestSession) => ({ userId: user.id, name: user.name });

const undoLine = ({ run }: DocAgentRunDetail) =>
  run.undone === null
    ? null
    : docAgentUndoWords(
        run.undone,
        run.undone.editors.map(({ name }) => name),
        run.undone.isEditorUnknown,
      );

const refusedIn = (answer: typeof PartsAnswer.Type) =>
  "problems" in answer ? answer : assert.fail("It was not refused.");

describe.each(kinds)("a Space's $kind", (each) => {
  const { kind, tag, opsKey, readAs, say, add, remove, said, partOf, line } = each;

  /** One in a Space with Maya and Jonah as editors, with a part for each of `ids`. */
  const withParts = <A, E>(
    ids: ReadonlyArray<string>,
    use: (fixture: Fixture) => Effect.Effect<A, E>,
  ) =>
    withAgentTeam((agentTeam) =>
      Effect.gen(function* () {
        const { team, people, spaceId, rooms } = agentTeam;
        const doc = yield* createSpaceDoc(team, team.linus, spaceId, { title: "Plan", kind });
        const room = rooms.roomOf(doc.id);
        const open = (session: TestSession) =>
          each.open(room.core, connect(room, team, doc, session), () => Date.now());
        const linus = open(team.linus);
        linus.start(ids);
        linus.send();
        const read = (title = "Plan") => readAs(title, room.storage.readSnapshot());
        const body: Fixture["body"] = (ops, options = {}) => {
          const { title, parts, stateVector } = options.read ?? read();
          return {
            callId: options.callId ?? crypto.randomUUID(),
            runKey: options.runKey ?? "turn-1",
            agent: "Claude Code",
            spaceId: options.spaceId ?? spaceId,
            [opsKey]: ops,
            ...(options.title === undefined ? {} : { title: options.title }),
            seen: { title, parts, stateVector: Buffer.from(stateVector).toString("base64") },
          };
        };
        const path = docAgentRunsPath(team.workspaceId, doc.id);
        const ask: Fixture["ask"] = (ops, options) =>
          Effect.flatMap(send(team, people.maya, "POST", path, body(ops, options)), (answer) =>
            expectJson(answer, 200, PartsAnswer),
          );
        const edit: Fixture["edit"] = (ops, options) =>
          Effect.map(ask(ops, options), (answer) =>
            "runId" in answer ? answer : assert.fail(JSON.stringify(answer)),
          );
        return yield* use({ ...agentTeam, doc, path, open, read, body, ask, edit });
      }),
    );

  it.live(
    "takes back what nobody touched, live, keeps what Jonah edited and names Jonah, and undoes once",
    () =>
      withParts(["one", "two", "three", "four"], (fixture) =>
        Effect.gen(function* () {
          const { team, people, doc, edit, open, read } = fixture;
          const maya = open(people.maya);
          const jonah = open(people.jonah);
          const { runId, ids } = yield* edit([
            say("one", "ONE"),
            say("two", "TWO"),
            add("n", "extra"),
          ]);
          // The same turn goes on: one run.
          const second = yield* edit([remove("four")]);
          assert.strictEqual(second.runId, runId);
          for (const copy of [maya, jonah]) copy.receive();
          const extra = ids["n"] ?? "";
          const edited = { one: "ONE", two: "TWO", three: "three", [extra]: "extra" };
          assert.deepStrictEqual(jonah.texts(), edited);
          const { runs } = yield* listRuns(team, people.viewer, doc.id);
          assert.strictEqual(docAgentRunWords("Maya", "Claude Code", runs[0]!.summary), line);

          jonah.say("two", "TWO by Jonah");
          jonah.send();
          // Both go on, and none of it is sent before the Undo.
          jonah.say("three", "three more");
          jonah.add("mine", "Jonah's own");
          maya.add("hers", "Maya's own");

          // Two people press Undo at once, neither of them the run's own.
          const [first, other] = yield* Effect.all(
            [undo(team, people.creator, doc.id, runId), undo(team, people.editor, doc.id, runId)],
            { concurrency: "unbounded" },
          );
          assert.deepStrictEqual(first, other);
          assert.deepInclude(first.run.undone, { restored: 2, removed: 1, edited: 1, gone: 0 });
          assert.deepStrictEqual(first.run.undone?.editors, [personOf(people.jonah)]);
          assert.strictEqual(undoLine(first), "3 changes undone. 1 kept, because Jonah edited it.");
          assert.deepStrictEqual(
            first.marks.map(({ blockId, kind: what }) => [blockId, what]),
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
          assert.deepStrictEqual(yield* undo(team, people.jonah, doc.id, runId), first);
          assert.deepStrictEqual(read().texts, merged);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps words and a title that are Jonah's, though the agent had written them before",
    () =>
      withParts(["one", "two"], ({ team, people, doc, open, edit, read }) =>
        Effect.gen(function* () {
          const first = yield* edit([say("one", "Draft"), say("two", "TWO")], { title: "Draft" });
          yield* edit([say("one", "Final")], { title: "Final", read: read("Draft") });
          const jonah = open(people.jonah);
          jonah.say("one", "Draft");
          // And one Jonah changed and put back just as the agent had it.
          jonah.say("two", "two by Jonah");
          jonah.send();
          jonah.say("two", "TWO");
          jonah.send();
          const path = docPath(team.workspaceId, doc.id);
          const renamed = yield* send(team, people.jonah, "PATCH", path, { title: "Draft" });
          assert.strictEqual(renamed.status, 200);

          const undone = yield* undo(team, people.creator, doc.id, first.runId);
          assert.deepInclude(undone.run.undone, { restored: 0, edited: 2, title: "kept" });
          assert.deepStrictEqual(undone.run.undone?.editors, [personOf(people.jonah)]);
          assert.isFalse(undone.run.undone?.isEditorUnknown);
          assert.deepStrictEqual(read().texts, { one: "Draft", two: "TWO" });
          assert.strictEqual((yield* detailsOf(team, people.viewer, doc.id)).title, "Draft");
        }),
      ),
    timeout,
  );

  it.live(
    "brings back Jonah's words where the agent deleted them, and keeps Jonah's part of what it added",
    () =>
      withParts(["one", "two"], ({ team, people, doc, open, edit, read }) =>
        Effect.gen(function* () {
          const { runId, ids } = yield* edit([say("one", "ONE"), add("n", "extra")]);
          const extra = ids["n"] ?? "";
          const jonah = open(people.jonah);
          jonah.say("one", "one by Jonah");
          jonah.say(extra, "extra by Jonah");
          jonah.send();
          const again = kind === "slides" ? read().parts.map(({ id }) => id) : [];
          const text = again.find((id) => id.startsWith("el-"));
          yield* edit([
            remove("one"),
            text === undefined
              ? say(extra, "extra again")
              : { op: "update_element", element: text, set: { text: "extra again" } },
          ]);

          const undone = yield* undo(team, people.creator, doc.id, runId);
          assert.deepInclude(undone.run.undone, { restored: 1, removed: 0, edited: 1, gone: 0 });
          assert.deepStrictEqual(undone.run.undone?.editors, [personOf(people.jonah)]);
          assert.strictEqual(undoLine(undone), "1 change undone. 1 kept, because Jonah edited it.");
          assert.deepStrictEqual(
            undone.marks.map(({ blockId, kind: what }) => [blockId, what]),
            [[extra, "added"]],
          );
          assert.deepInclude(read().texts, { one: "one by Jonah", two: "two" });
          assert.property(read().texts, extra);
        }),
      ),
    timeout,
  );

  it.live(
    "goes back to how it was when two runs are undone, one after the other",
    () =>
      withParts(["one", "two", "three"], ({ team, people, doc, edit, read }) =>
        Effect.gen(function* () {
          const first = yield* edit([say("one", "ONE"), remove("three")]);
          const second = yield* edit([say("one", "ONE!"), say("two", "TWO"), add("n", "extra")], {
            runKey: "turn-2",
          });
          assert.notStrictEqual(first.runId, second.runId);
          for (const [{ runId }, back] of [
            [second, { restored: 2, removed: 1, edited: 0 }],
            [first, { restored: 2, removed: 0, edited: 0 }],
          ] as const) {
            const undone = yield* undo(team, people.jonah, doc.id, runId);
            assert.deepInclude(undone.run.undone, back);
            assert.deepStrictEqual(undone.marks, []);
          }
          assert.deepStrictEqual(read().texts, { one: "one", two: "two", three: "three" });
        }),
      ),
    timeout,
  );

  it.live.runIf(kind === "sheets")(
    "has nothing to show when only a named range stays, or a chart someone deleted",
    () =>
      withParts(["one"], ({ team, people, doc, edit }) =>
        Effect.gen(function* () {
          const first = yield* edit([say("one", "ONE"), rate("=1")]);
          yield* edit([rate("=2")], { runKey: "turn-2" });
          isNothingToShow(yield* undo(team, people.creator, doc.id, first.runId));

          const { ids } = yield* edit([bars("c", "One")], { runKey: "turn-3" });
          const chartId = ids["c"] ?? "";
          const changed = yield* edit([bars(chartId, "Two")], { runKey: "turn-4" });
          yield* edit([{ op: "remove_sheet_chart", chartId }], { runKey: "turn-5" });
          isNothingToShow(yield* undo(team, people.creator, doc.id, changed.runId));
        }),
      ),
    timeout,
  );

  it.live(
    "leaves gone what someone deleted, and names nobody once their account is deleted",
    () =>
      withParts(["one", "two", "three"], ({ team, people, doc, open, edit, read }) =>
        Effect.gen(function* () {
          const { runId } = yield* edit([say("one", "ONE"), say("two", "TWO")]);
          const jonah = open(people.jonah);
          jonah.say("one", "ONE by Jonah");
          jonah.send();
          const maya = open(people.maya);
          maya.remove("two");
          maya.send();
          const left = yield* undo(team, people.creator, doc.id, runId);
          assert.deepInclude(left.run.undone, { edited: 2, gone: 1, isEditorUnknown: true });
          assert.deepStrictEqual(read().texts, { one: "ONE by Jonah", three: "three" });

          const next = yield* edit([say("three", "THREE")], { runKey: "turn-2" });
          jonah.receive();
          jonah.say("three", "THREE by Jonah");
          jonah.send();
          const known = yield* undo(team, people.creator, doc.id, next.runId);
          assert.isFalse(known.run.undone?.isEditorUnknown);
          yield* deleteUser(team.betterAuth, people.jonah.user.id);
          const gone = yield* readRun(team, people.viewer, doc.id, next.runId);
          assert.deepStrictEqual(gone.run.undone?.editors, []);
          assert.isTrue(gone.run.undone?.isEditorUnknown);
          assert.strictEqual(
            undoLine(gone),
            "No changes undone. 1 kept, because it was edited since.",
          );
        }),
      ),
    timeout,
  );

  it.live(
    "takes a call once however often it is sent, and tells everyone there live",
    () =>
      withParts(["one"], ({ team, people, doc, path, rooms, edit, body, read }) =>
        Effect.gen(function* () {
          team.recordedRooms.told.length = 0;
          const request = body([add("n", "extra")]);
          const both = yield* Effect.all(
            [
              send(team, people.maya, "POST", path, request),
              send(team, people.maya, "POST", path, request),
            ],
            { concurrency: "unbounded" },
          );
          const first = yield* expectJson(both[0], 200, PartsAnswer);
          assert.deepStrictEqual(first, yield* expectJson(both[1], 200, PartsAnswer));
          assert.deepInclude(first, { _tag: tag });
          assert.lengthOf(Object.keys(read().texts), 2);
          const told = runsTold(team);
          assert.lengthOf(told, 1);
          assert.include(told[0]?.userIds ?? [], people.viewer.user.id);

          // Answered from the record, once the room forgot it and cannot be reached.
          rooms.roomOf(doc.id).forgetCalls();
          const late = yield* send(teamWith(team, {}), people.maya, "POST", path, request);
          assert.deepStrictEqual(yield* expectJson(late, 200, PartsAnswer), first);

          const { runs } = yield* listRuns(team, people.viewer, doc.id);
          assert.lengthOf(runs, 1);
          assert.deepInclude(runs[0], { runKey: null, person: personOf(people.maya) });

          // The agent goes on with what the answer said, and nothing new to read.
          const made = "written" in first ? first.written : [];
          const id = ("ids" in first ? first.ids["n"] : undefined) ?? "";
          yield* edit([remove(id)], { read: { ...read(), parts: [...made] } });
          assert.deepStrictEqual(read().texts, { one: "one" });
          assert.isNull((yield* edit([say("one", "one")], { runKey: "turn-2" })).runId);
          assert.isNull((yield* edit([], { runKey: "turn-2", title: "Plan" })).runId);

          const { runId } = yield* edit([say("one", "ONE")], { runKey: "turn-3" });
          team.recordedRooms.told.length = 0;
          yield* undo(team, people.jonah, doc.id, runId);
          assert.lengthOf(runsTold(team), 1);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a change of what someone changed first, without a word of it, and names them",
    () =>
      withParts(["one", "two"], ({ team, people, doc, open, ask, read }) =>
        Effect.gen(function* () {
          const seen = read();
          const jonah = open(people.jonah);
          jonah.say("one", "the secret");
          jonah.send();
          const callId = crypto.randomUUID();
          const ops = [say("two", "TWO"), say("one", "ONE")];
          const answer = refusedIn(yield* ask(ops, { read: seen, callId }));
          assert.deepInclude(answer.problems[0], {
            index: 1,
            code: "version_conflict",
            changedIds: [partOf("one")],
          });
          assert.notInclude(JSON.stringify(answer), "secret");
          assert.deepStrictEqual(answer.blocks, []);
          assert.deepStrictEqual(answer.changedBy, [personOf(people.jonah)]);
          assert.strictEqual(yield* stateOf(team, people.maya, doc.id, callId), "never");

          // Nor of what it never read, or of a title it read as another.
          const unread = refusedIn(yield* ask(ops, { read: { ...seen, parts: [] } }));
          assert.notInclude(JSON.stringify(unread), "secret");
          const title = refusedIn(yield* ask([], { title: "Mine", read: read("Old") }));
          assert.strictEqual(title.problems[0]?.code, "version_conflict");
          assert.notInclude(JSON.stringify(title), "Plan");
          assert.deepStrictEqual(read().texts, { one: "the secret", two: "two" });
          assert.strictEqual(yield* rowsOf(team, doc.id), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "takes a change of one without a title, that nobody opened yet, and leaves it without",
    () =>
      withAgentTeam(({ team, people, spaceId, rooms }) =>
        Effect.gen(function* () {
          const untitled = yield* createSpaceDoc(team, team.linus, spaceId, { kind });
          const request = {
            callId: crypto.randomUUID(),
            runKey: "turn-1",
            agent: "Claude Code",
            spaceId,
            [opsKey]: [add("n", "first")],
            seen: { title: null, parts: [] },
          };
          const path = docAgentRunsPath(team.workspaceId, untitled.id);
          const answer = yield* expectJson(
            yield* send(team, people.maya, "POST", path, request),
            200,
            PartsAnswer,
          );
          assert.deepInclude(answer, { _tag: tag, title: "" });
          const id = "ids" in answer ? answer.ids["n"] : undefined;
          const update = rooms.roomOf(untitled.id).storage.readSnapshot();
          assert.deepInclude(readAs("", update).texts, { [id ?? ""]: "first" });
        }),
      ),
    timeout,
  );

  it.live(
    "tells what was there before only to those who may edit",
    () =>
      withParts(["one", "two"], ({ team, people, doc, open, edit }) =>
        Effect.gen(function* () {
          const linus = open(team.linus);
          linus.say("one", "the secret");
          linus.send();
          const { runId } = yield* edit([say("one", "public")]);
          const check = (isUndone: boolean) =>
            Effect.gen(function* () {
              const common = { wasKind: null, above: [], below: [] };
              const mark = { ...said("one", "the secret"), ...common };
              for (const [readers, marks] of [
                [[people.jonah, people.maya], [mark]],
                [[people.viewer, people.commenter], [{ ...mark, before: null }]],
              ] as const) {
                for (const reader of readers) {
                  const detail = yield* readRun(team, reader, doc.id, runId);
                  assert.strictEqual(detail.run.undone !== null, isUndone);
                  assert.deepStrictEqual<ReadonlyArray<object>>(detail.marks, marks);
                  const list = yield* listRuns(team, reader, doc.id);
                  assert.notInclude(JSON.stringify(list), "secret");
                }
              }
            });
          yield* check(false);
          const jonah = open(people.jonah);
          jonah.say("one", "public, by Jonah");
          jonah.send();
          yield* undo(team, people.jonah, doc.id, runId);
          yield* check(true);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses everyone without the right, and every one that is not a Space's",
    () =>
      withParts(["one"], ({ team, people, spaceId, doc, path, body, edit, read }) =>
        Effect.gen(function* () {
          const callId = crypto.randomUUID();
          const { runId } = yield* edit([say("one", "ONE")], { callId });
          const request = body([say("one", "MINE")]);
          const callPath = docAgentCallPath(team.workspaceId, doc.id, callId);

          // Not of the workspace, or of the workspace and not of the Space.
          for (const session of [team.eve, people.outsider, team.ada]) {
            for (const answer of [
              yield* get(team, session, path),
              yield* get(team, session, docAgentRunPath(team.workspaceId, doc.id, runId ?? "")),
              yield* get(team, session, callPath),
              yield* send(team, session, "POST", path, request),
              // Told before what is wrong with the body.
              yield* send(team, session, "POST", path, {}),
              yield* pressUndo(team, session, doc.id, runId),
            ]) {
              assert.strictEqual(answer.status, 404);
            }
          }
          assert.strictEqual(yield* stateOf(team, people.maya, doc.id, callId), "applied");
          for (const other of [people.jonah, people.viewer]) {
            assert.strictEqual(yield* stateOf(team, other, doc.id, callId), "never");
          }
          // An app that opens none of the kind finds none.
          const headers = bearer(people.maya.token);
          const older = yield* Effect.promise(() => team.handler(path, { headers }));
          assert.strictEqual(older.status, 404);
          for (const session of [people.viewer, people.commenter]) {
            for (const answer of [
              yield* send(team, session, "POST", path, request),
              yield* pressUndo(team, session, doc.id, runId),
            ]) {
              yield* expectJson(answer, 403, DocActionNotAllowed);
            }
          }
          yield* memberSet(team, team.linus, spaceId, people.maya.user.id, "view");
          const asViewer = yield* send(team, people.maya, "POST", path, request);
          yield* expectJson(asViewer, 403, DocActionNotAllowed);
          yield* removeMember(team, team.linus, spaceId, people.maya.user.id);
          const asOutsider = yield* send(team, people.maya, "POST", path, request);
          yield* expectJson(asOutsider, 404, DocNotFound);

          const own = yield* createDoc(team, team.linus, { title: "Mine", kind });
          const at = docAgentRunsPath(team.workspaceId, own.id);
          // Their own takes changes too, but none that is meant for a Space, and has its own runs.
          assert.deepStrictEqual((yield* listRuns(team, team.linus, own.id)).runs, []);
          yield* expectJson(
            yield* send(team, team.linus, "POST", at, request),
            409,
            DocPlaceChanged,
          );
          yield* expectJson(
            yield* pressUndo(team, team.linus, own.id, runId),
            404,
            DocAgentRunNotFound,
          );

          const second = yield* createSpaceDoc(team, team.linus, spaceId, { kind });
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
    "changes nothing once it is in another Space than the change is meant for, or malformed",
    () =>
      withParts(["one"], ({ team, people, doc, path, body, read }) =>
        Effect.gen(function* () {
          const post = (request: object) => send(team, people.maya, "POST", path, request);
          const ops = [say("one", "ONE")];
          const good = body(ops);
          for (const bad of [
            {},
            { ...good, callId: "call" },
            { ...good, runKey: "turn\u0000" },
            { ...good, runKey: "turn\n1" },
            { ...good, agent: "Claude\nCode" },
            { ...good, spaceId: undefined },
            { ...good, [opsKey]: [] },
            { ...good, [opsKey]: Array.from({ length: 201 }, () => ops[0]) },
            { ...good, seen: { title: null, parts: [], stateVector: "not base64!" } },
            // Another kind's request.
            { ...good, [opsKey]: undefined, boardOps: ops },
            {
              ...good,
              [opsKey]: undefined,
              [opsKey === "slideOps" ? "sheetOps" : "slideOps"]: ops,
            },
          ]) {
            yield* expectJson(yield* post(bad), 400, InvalidWorkspaceRequest);
          }

          const other = yield* createSpace(team, team.linus, "Everyone");
          yield* memberSet(team, team.linus, other.id, people.maya.user.id, "edit");
          const elsewhere = yield* post(body(ops, { spaceId: other.id }));
          yield* expectJson(elsewhere, 409, DocPlaceChanged);
          yield* movedToSpace(team, team.linus, doc.id, other.id);
          yield* expectJson(yield* post(body(ops)), 409, DocPlaceChanged);
          assert.deepStrictEqual(read().texts, { one: "one" });
          assert.strictEqual(yield* rowsOf(team, doc.id), 0);
        }),
      ),
    timeout,
  );

  if (kind === "slides") {
    it.live(
      "takes no picture that the deck does not show already",
      () =>
        withParts(["one"], ({ team, people, doc, ask, read }) =>
          Effect.gen(function* () {
            const picture = { kind: "image", x: 0, y: 0, width: 90, height: 90 };
            for (const assetId of [crypto.randomUUID(), "../secrets", ""]) {
              const op = { op: "add_element", slide: "one", element: { ...picture, assetId } };
              const { problems } = refusedIn(yield* ask([op]));
              assert.strictEqual(problems[0]?.code, "invalid_payload");
              const background = { op: "add_slide", background: { kind: "image", assetId } };
              refusedIn(yield* ask([background]));
            }
            assert.deepStrictEqual(read().texts, { one: "one" });
            assert.strictEqual(yield* rowsOf(team, doc.id), 0);
            assert.deepStrictEqual((yield* listRuns(team, people.maya, doc.id)).runs, []);
          }),
        ),
      timeout,
    );
  }
});
