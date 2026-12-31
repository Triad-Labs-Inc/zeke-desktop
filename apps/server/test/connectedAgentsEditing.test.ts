import { assert, describe, it } from "@effect/vitest";
import {
  createDoc,
  createSpaceFolder,
  deleteDoc,
  endAgentConnection,
  findAgentWorkspace,
  findDocAccess,
  makeDocPrivate,
  moveDocToSpace,
  openDocAgentCall,
  removeSpaceMember,
  renameDoc,
  setAgentConnectionAccess,
  setConnectedAgentsEnabled,
  setDocPublicLink,
  setSpaceMember,
  shareDoc,
  sweepAgentWritesDone,
} from "@zeke/db";
import {
  ageAgentWritesDoneForTests,
  docAgentCallsForTests,
  holdUserForTests,
} from "@zeke/db/testing";
import { DocAgentRunDetail, docAgentRunsPath, docAgentRunUndoPath } from "@zeke/shared";
import { DocAgentRunList } from "@zeke/shared/Server";
import { type DocKind, docKinds, publicDocPath } from "@zeke/shared/docRules";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { makeAgentReads } from "../src/connectedAgents/agentReads.ts";
import { type AgentEdit, makeAgentSpaceWrites } from "../src/connectedAgents/agentSpaceWrites.ts";
import { answerMcp } from "../src/connectedAgents/agentMcpServer.ts";
import { depsOf, listOf, mcpRequest, postMcp, toolAnswerOf, toolCall } from "./testAgentCalls.ts";
import {
  boardOf,
  deckOf,
  type Harbor,
  makeHarbor,
  newCallId,
  paragraph,
  proseOf,
  saying,
  workbookOf,
} from "./testAgentHarbor.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { timeout } from "./testConnectedAgents.ts";
import { connect } from "./testDocAgentRoutes.ts";
import { openBoardCopy, openCopy, openDeckCopy, openWorkbookCopy } from "./testDocAgents.ts";
import { bearer } from "./testRoutes.ts";
import { withAllKinds } from "./testSpaceRoutes.ts";

/**
 * What a connected agent creates and changes in its person's Spaces and Personal, over the Worker's own handler,
 * the real Postgres and the real code of a doc's room. That each tool is closed with its workspace
 * is in `connectedAgentsTools.test.ts`; that the write itself checks again is in `packages/db`.
 */

const tools = {
  doc: { read: "read_doc", edit: "edit_doc", noun: "doc", opsKey: "ops" },
  slides: { read: "read_slides", edit: "edit_slides", noun: "deck", opsKey: "slideOps" },
  sheets: { read: "read_sheets", edit: "edit_sheets", noun: "workbook", opsKey: "sheetOps" },
  whiteboard: {
    read: "read_whiteboard",
    edit: "edit_whiteboard",
    noun: "whiteboard",
    opsKey: "boardOps",
  },
} as const satisfies Record<DocKind, object>;

const editing = makeHarbor("member", { edit: true });

const read = (t: Harbor, kind: DocKind, docId: string, more: object = {}) =>
  Effect.map(
    t.call(tools[kind].read, { [tools[kind].noun]: docId, ...more }),
    ({ refused, text, data }) => {
      assert.isFalse(refused, text);
      return { text, data };
    },
  );

/** `input` sends the operations as `ops`, whatever the tool of the kind calls them. */
const edit = (
  t: Harbor,
  kind: DocKind,
  docId: string,
  {
    ops,
    ...input
  }: {
    readonly ops: ReadonlyArray<object>;
    readonly callId?: string;
    readonly versions?: ReadonlyArray<string>;
  },
) =>
  t.call(tools[kind].edit, {
    [tools[kind].noun]: docId,
    callId: newCallId(),
    ...input,
    [tools[kind].opsKey]: ops,
  });

const isRefused = <A, E>(sharing: Effect.Effect<A, E>) =>
  Effect.match(sharing, { onFailure: () => true, onSuccess: () => false });
const moveFirst = (slide: string | undefined) => ({
  ops: [{ op: "move_slide", slide, after: null }],
});

const done = (answer: Effect.Success<ReturnType<typeof edit>>) => {
  assert.isFalse(answer.refused, answer.text);
  return answer.data;
};
/** What `value`, an object, has at `key`. */
const fieldOf = (value: unknown, key: string) => String(listOf([value])[0]?.[key]);
const refusedOf = (answer: Effect.Success<ReturnType<typeof edit>>) => {
  assert.isTrue(answer.refused, answer.text);
  assert.notInclude(answer.text, "secret");
  return answer.text;
};

/**
 * Reads a doc whose parts each say one thing (blocks, slides with a text, sheets with a word in A1,
 * stickies), and gives what puts `text` in the place of what part `at` says, as an agent asks for it.
 */
const toSay = (t: Harbor, kind: DocKind, docId: string, at = 0) =>
  Effect.gen(function* () {
    const { data } = yield* read(t, kind, docId);
    switch (kind) {
      case "doc": {
        const id = listOf(data["blocks"])[at]?.["id"];
        return (text: string) => ({
          ops: [{ op: "replace_blocks", blocks: [id], markdown: text }],
        });
      }
      case "slides": {
        const id = listOf(listOf(data["slides"])[at]?.["elements"])[0]?.["id"];
        return (text: string) => ({ ops: [{ op: "update_element", element: id, set: { text } }] });
      }
      case "sheets": {
        const sheet = String(listOf(data["sheets"])[at]?.["sheetId"]);
        const page = yield* read(t, kind, docId, { sheet });
        return (input: string) => ({
          ops: [{ op: "set_cell", sheetId: sheet, cell: "A1", input }],
          versions: [String(page.data["version"])],
        });
      }
      case "whiteboard": {
        const ids = [...String(data["text"]).matchAll(/note-\d+~\w+/g)].map(([id]) => id);
        return (text: string) => ({ ops: [{ op: "set_text", item: ids[at], text }] });
      }
    }
    return kind satisfies never;
  });

/** One of `kind` with these parts. */
const withParts = (kind: DocKind, ...texts: ReadonlyArray<string>) => {
  switch (kind) {
    case "doc":
      return proseOf(...texts.map((text) => paragraph(text)));
    case "slides":
      return deckOf(...texts);
    case "sheets":
      return workbookOf(
        Object.fromEntries(texts.map((text, at) => [`Sheet${at + 1}`, { A1: text }])),
      );
    case "whiteboard":
      return boardOf(...texts);
  }
  return kind satisfies never;
};

/** Bob has the doc open: what he sees in it, and types over what part `at` says. */
const openAsBob = (
  t: Harbor,
  kind: DocKind,
  docId: string,
  spaceId: string | null = t.ids.launch,
) => {
  const room = t.liveRoomOf(docId);
  const team = { workspaceId: t.ids.harbor };
  const socket = connect(room, team, { id: docId, kind, spaceId }, t.bob);
  switch (kind) {
    case "doc": {
      const copy = openCopy(room.core, socket, Date.now);
      return {
        texts: () => (copy.receive(), copy.texts()),
        say: (at: number, text: string) => {
          copy.receive();
          const words = copy.textAt(at);
          copy.doc.transact(() => {
            words.delete(0, words.length);
            words.insert(0, text);
          });
          copy.send();
        },
      };
    }
    case "slides": {
      const copy = openDeckCopy(room.core, socket, Date.now);
      return {
        texts: () => (copy.receive(), Object.values(copy.texts())),
        say: (at: number, text: string) => {
          copy.receive();
          copy.say(`slide-${at + 1}`, text);
          copy.send();
        },
      };
    }
    case "sheets": {
      const copy = openWorkbookCopy(room.core, socket, Date.now);
      return {
        texts: () => (copy.receive(), Object.values(copy.texts())),
        say: (at: number, text: string) => {
          copy.receive();
          copy.say(`sheet${at + 1}`, text);
          copy.send();
        },
      };
    }
    case "whiteboard": {
      const copy = openBoardCopy(room.core, socket, Date.now);
      return {
        texts: () => (copy.receive(), Object.values(copy.texts()).map(String)),
        say: (at: number, text: string) => {
          copy.receive();
          copy.say(`note-${at + 1}`, text);
          copy.send();
        },
      };
    }
  }
  return kind satisfies never;
};

const ask = <S extends Schema.Codec<unknown, unknown>>(
  t: Harbor,
  session: TestSession,
  path: string,
  schema: S,
  init: RequestInit = {},
) =>
  Effect.gen(function* () {
    const answer = yield* t.fetch(withAllKinds(path), {
      ...init,
      headers: { ...bearer(session.token), "content-type": "application/json" },
    });
    assert.strictEqual(answer.status, 200, path);
    return yield* Schema.decodeUnknownEffect(schema)(
      yield* Effect.promise((): Promise<unknown> => answer.json()),
    );
  });

const runsOf = (t: Harbor, docId: string, session = t.ada) =>
  Effect.map(
    ask(t, session, docAgentRunsPath(t.ids.harbor, docId), DocAgentRunList),
    ({ runs }) => runs,
  );
const undo = (t: Harbor, docId: string, runId: string, session = t.ada) =>
  ask(t, session, docAgentRunUndoPath(t.ids.harbor, docId, runId), DocAgentRunDetail, {
    method: "POST",
    body: "{}",
  });

const adasDoc = (t: Harbor, docId: string) =>
  Effect.flatMap(t.memberOf(t.adaId), (ada) =>
    t.db(findDocAccess(ada, docId, { kinds: docKinds })),
  );
const bobsDoc = (t: Harbor, docId: string) =>
  Effect.flatMap(t.memberOf(t.bobId), (bob) =>
    t.db(findDocAccess(bob, docId, { kinds: docKinds })),
  );

describe("an edit", () => {
  it.live(
    "shows at once to who has it open, names the agent and the person, and can be undone",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        for (const kind of docKinds) {
          const docId = yield* t.addDoc(t.ids.launch, kind, "Plan", {
            update: withParts(kind, "First", "Second"),
          });
          const say = yield* toSay(t, kind, docId, 1);
          const bob = openAsBob(t, kind, docId);
          assert.deepStrictEqual(bob.texts(), ["First", "Second"], kind);
          t.live.told.length = 0;
          const data = done(yield* edit(t, kind, docId, say("From the agent")));
          assert.deepStrictEqual(bob.texts(), ["First", "From the agent"], kind);
          assert.deepInclude(data[tools[kind].noun], { id: docId, title: "Plan" });
          assert.include(JSON.stringify(data[tools[kind].noun]), `/docs/${docId}`);
          assert.isTrue(
            t.live.told.some(({ command }) => command.kind === "DocAgentRunsChanged"),
            "the people in the Space hear that there is a run",
          );

          const [run, ...others] = yield* runsOf(t, docId, t.bob);
          assert.deepStrictEqual(others, []);
          assert.strictEqual(run?.agent, "Notes (not verified)");
          assert.strictEqual(run?.person?.userId, t.adaId);
          // One undo for all it did within a while.
          const next = yield* toSay(t, kind, docId, 0);
          done(yield* edit(t, kind, docId, next("And the first")));
          assert.lengthOf(yield* runsOf(t, docId), 1);
          assert.deepStrictEqual(bob.texts(), ["And the first", "From the agent"], kind);
          const undone = yield* undo(t, docId, run?.id ?? "");
          assert.strictEqual(undone.run.undone?.by?.userId, t.adaId);
          assert.deepStrictEqual(bob.texts(), ["First", "Second"], kind);
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "keeps what someone wrote since, when it is undone",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        for (const kind of docKinds) {
          const docId = yield* t.addDoc(t.ids.launch, kind, "Plan", {
            update: withParts(kind, "One", "Two"),
          });
          for (const at of [0, 1]) {
            const say = yield* toSay(t, kind, docId, at);
            done(yield* edit(t, kind, docId, say(`Agent ${at}`)));
          }
          const bob = openAsBob(t, kind, docId);
          bob.say(1, "Bob's words");
          const [run] = yield* runsOf(t, docId);
          yield* undo(t, docId, run?.id ?? "");
          assert.deepStrictEqual(bob.texts(), ["One", "Bob's words"], kind);
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "of what someone changed since it was read is refused, until it is read again",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        for (const kind of docKinds) {
          const { read: readTool } = tools[kind];
          const docId = yield* t.addDoc(t.ids.launch, kind, "Plan", {
            update: withParts(kind, "One", "Two"),
          });
          const [first, second] = [
            yield* toSay(t, kind, docId, 0),
            yield* toSay(t, kind, docId, 1),
          ];
          const bob = openAsBob(t, kind, docId);
          bob.say(0, "Bob's secret");
          const refusal = refusedOf(yield* edit(t, kind, docId, first("Over it")));
          assert.match(refusal, /^Nothing was changed\. /);
          assert.include(refusal, `Read it again with ${readTool}`);
          assert.include(refusal, "keep what others wrote");
          assert.deepStrictEqual(bob.texts(), ["Bob's secret", "Two"], kind);
          assert.deepStrictEqual(yield* runsOf(t, docId), [], "nothing is on record of it");
          assert.strictEqual(yield* t.db(docAgentCallsForTests(docId)), 0);
          // What nobody touched can still be changed by what was read before.
          done(yield* edit(t, kind, docId, second("Two by the agent")));
          const again = yield* toSay(t, kind, docId, 0);
          done(yield* edit(t, kind, docId, again("Bob's words, and more")));
          assert.deepStrictEqual(bob.texts(), ["Bob's words, and more", "Two by the agent"], kind);
        }
        assert.notInclude(t.logLines.join("\n"), "secret");
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "of what the agent never read is refused, and an ID it made up opens nothing",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        for (const kind of docKinds) {
          const docId = t.ids.docs[kind];
          const say = yield* toSay(t, kind, docId);
          const given = JSON.stringify(say("Over it"));
          for (const [what, forged] of [
            [
              "no version",
              given.replace(/~\w+(?=")/g, "").replace(/"versions":\[[^\]]*\]/, '"versions":[]'),
            ],
            ["another version", given.replace(/~\w+(?=["~])/g, "~zzz")],
          ] as const) {
            const parsed: unknown = JSON.parse(forged);
            const asked = { ops: [], ...listOf([parsed])[0] };
            const refusal = refusedOf(yield* edit(t, kind, docId, asked));
            assert.include(refusal, `Read it again with ${tools[kind].read}`, `${kind}: ${what}`);
          }
          assert.include((yield* read(t, kind, docId)).text, "secret", "it is as it was");
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "sent again is made once, also at the same time and after an undo",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        const adding = {
          doc: { op: "insert_blocks", after: null, markdown: "Added" },
          slides: {
            op: "add_slide",
            elements: [{ kind: "text", x: 0, y: 0, width: 400, height: 100, text: "Added" }],
          },
          sheets: { op: "add_sheet", name: "Extra", cells: { A1: { input: "Added" } } },
          whiteboard: { op: "add_sticky", text: "Added" },
        } as const;
        for (const kind of docKinds) {
          const docId = yield* t.addDoc(t.ids.launch, kind, "Plan", {
            update: withParts(kind, "One"),
          });
          const bob = openAsBob(t, kind, docId);
          const added = () => bob.texts().filter((text) => text === "Added").length;
          const same = { ops: [adding[kind]], callId: "call-1" };
          const answers = yield* Effect.all(
            [edit(t, kind, docId, same), edit(t, kind, docId, same)],
            { concurrency: "unbounded" },
          );
          const [first, twin] = answers.map(done);
          assert.deepStrictEqual(twin, first, kind);
          assert.strictEqual(added(), 1, kind);
          // Its answer is the same later on, though the doc is another by now.
          bob.say(kind === "doc" ? 1 : 0, "Bob's words");
          assert.deepStrictEqual(done(yield* edit(t, kind, docId, same)), first, kind);
          assert.strictEqual(added(), 1, kind);
          // The same name for another change is another call.
          done(
            yield* edit(t, kind, docId, {
              ...same,
              ops: [adding[kind], adding[kind]].map((op, at) =>
                "name" in op ? { ...op, name: `More ${at}` } : op,
              ),
            }),
          );
          assert.strictEqual(added(), 3, kind);

          const [run] = yield* runsOf(t, docId);
          yield* undo(t, docId, run?.id ?? "");
          assert.strictEqual(added(), 0, kind);
          done(yield* edit(t, kind, docId, same));
          assert.strictEqual(added(), 0, `${kind}: what was undone does not come back`);
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "whose answer was lost is found done when it is sent again",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        for (const kind of docKinds) {
          const docId = yield* t.addDoc(t.ids.launch, kind, "Plan", {
            update: withParts(kind, "One"),
          });
          const say = (yield* toSay(t, kind, docId))("By the agent");
          const same = { ...say, callId: "lost" };
          t.lostAnswers.current = 1;
          assert.strictEqual(
            refusedOf(yield* edit(t, kind, docId, same)),
            'Zeke could not answer now. It may have been done. Make the very same call again with callId "lost": it is never done twice.',
          );
          const bob = openAsBob(t, kind, docId);
          assert.deepStrictEqual(bob.texts(), ["By the agent"], kind);
          bob.say(0, "Bob's words");
          // What it read is not so any more, and it is not refused for that: it was done.
          done(yield* edit(t, kind, docId, same));
          assert.deepStrictEqual(bob.texts(), ["Bob's words"], kind);
          assert.lengthOf(yield* runsOf(t, docId), 1);
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "of one part by two at once is made by one, and of two parts by both",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        for (const kind of docKinds) {
          const docId = yield* t.addDoc(t.ids.launch, kind, "Plan", {
            update: withParts(kind, "One", "Two"),
          });
          const [first, second] = [
            yield* toSay(t, kind, docId, 0),
            yield* toSay(t, kind, docId, 1),
          ];
          const race = yield* Effect.all(
            [
              edit(t, kind, docId, first("Left")),
              edit(t, kind, docId, first("Right")),
              edit(t, kind, docId, second("Both")),
            ],
            { concurrency: "unbounded" },
          );
          const [left, right, both] = race.map(({ refused }) => refused);
          assert.notStrictEqual(left, right, `${kind}: one of them wins`);
          assert.isFalse(both, kind);
          assert.deepStrictEqual(
            openAsBob(t, kind, docId).texts(),
            [left === false ? "Left" : "Right", "Both"],
            kind,
          );
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "deletes a sheet of many pages once all of them were read",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        const long = Object.fromEntries(
          Array.from({ length: 1_200 }, (_, at) => [`A${at + 1}`, "long ".repeat(100)]),
        );
        const docId = yield* t.addDoc(t.ids.launch, "sheets", "Plan", {
          update: workbookOf({ Long: long, Kept: { A1: "Kept" } }),
        });
        const first = yield* read(t, "sheets", docId, { sheet: "long" });
        const pages = Number(first.data["pages"]);
        assert.isAbove(pages, 20);
        const versions = yield* Effect.forEach(
          Array.from({ length: pages }, (_, at) => at + 1),
          (page) =>
            Effect.map(read(t, "sheets", docId, { sheet: "long", page }), ({ data }) =>
              String(data["version"]),
            ),
          { concurrency: 4 },
        );
        const ops = [{ op: "delete_sheet", sheetId: "long" }];
        const most = { ops, versions: versions.slice(1) };
        refusedOf(yield* edit(t, "sheets", docId, most));
        done(yield* edit(t, "sheets", docId, { ops, versions }));
        assert.deepStrictEqual(openAsBob(t, "sheets", docId).texts(), ["Kept"]);

        const ranges = yield* Effect.forEach(
          Array.from({ length: 21 }, (_, at) => `A1:B${at + 1}`),
          (range) =>
            Effect.map(read(t, "sheets", docId, { range }), ({ data }) => String(data["version"])),
        );
        const cell = [{ op: "set_cell", sheetId: "kept", cell: "A1", input: "New" }];
        const tooMany = { ops: cell, versions: ranges };
        assert.include(refusedOf(yield* edit(t, "sheets", docId, tooMany)), "at most 20 ranges");
        done(yield* edit(t, "sheets", docId, { ops: cell, versions: ranges.slice(1) }));
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "of a slide's place or a frame goes by what was read, in the room too",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        const deck = yield* t.addDoc(t.ids.launch, "slides", "Plan", {
          update: withParts("slides", "One", "Two"),
        });
        const bob = openAsBob(t, "slides", deck);
        const slides = listOf((yield* read(t, "slides", deck)).data["slides"]);
        const [one, two] = slides.map(({ id }) => String(id));
        refusedOf(yield* edit(t, "slides", deck, moveFirst("slide-2")));
        refusedOf(yield* edit(t, "slides", deck, moveFirst("slide-2~0")));
        done(yield* edit(t, "slides", deck, moveFirst(two)));
        assert.deepStrictEqual(bob.texts().length, 2);
        const after = listOf((yield* read(t, "slides", deck)).data["slides"]);
        assert.deepStrictEqual(
          after.map(({ id }) => id),
          [two, one],
        );

        const board = yield* t.addDoc(t.ids.launch, "whiteboard", "Plan", {
          update: withParts("whiteboard", "One"),
        });
        const made = done(
          yield* edit(t, "whiteboard", board, {
            ops: [{ op: "add_frame", id: "f", title: "Group", at: [2_000, 0], size: [900, 900] }],
          }),
        );
        const frame = fieldOf(made["ids"], "f");
        const note = /note-1~\w+/.exec((yield* read(t, "whiteboard", board)).text)?.[0];
        const put = (into: string) => ({
          ops: [{ op: "put_in_frame", frame: into, items: [note] }],
        });
        refusedOf(yield* edit(t, "whiteboard", board, put(frame.replace(/~.*/, ""))));
        refusedOf(yield* edit(t, "whiteboard", board, put(frame.replace(/~.*/, "~0"))));
        done(yield* edit(t, "whiteboard", board, put(frame)));
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "goes on from its own answer without reading again",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        const { doc, slides, whiteboard, sheets } = t.ids.docs;
        const made = done(
          yield* edit(t, "doc", doc, {
            ops: [{ op: "insert_blocks", after: null, markdown: "Draft" }],
          }),
        );
        const [block] = listOf(made["changed"]);
        assert.strictEqual(block?.["start"], "Draft");
        done(
          yield* edit(t, "doc", doc, {
            ops: [{ op: "replace_blocks", blocks: [block?.["id"]], markdown: "Final" }],
          }),
        );
        assert.include((yield* read(t, "doc", doc)).text, "Final");

        const slide = done(
          yield* edit(t, "slides", slides, { ops: [{ op: "add_slide", id: "s", title: "Draft" }] }),
        );
        const s = fieldOf(slide["ids"], "s");
        done(
          yield* edit(t, "slides", slides, {
            ops: [{ op: "update_slide", slide: s, title: "Final" }],
          }),
        );
        const board = done(
          yield* edit(t, "whiteboard", whiteboard, {
            ops: [{ op: "add_sticky", id: "a", text: "Draft" }],
          }),
        );
        const a = fieldOf(board["ids"], "a");
        done(
          yield* edit(t, "whiteboard", whiteboard, {
            ops: [{ op: "set_text", item: a, text: "Final" }],
          }),
        );
        assert.include((yield* read(t, "whiteboard", whiteboard)).text, "Final");
        // A cell has no ID to go on with.
        const say = yield* toSay(t, "sheets", sheets);
        const sheet = done(yield* edit(t, "sheets", sheets, say("Draft")));
        assert.include(JSON.stringify(sheet["notes"]), "read them again first");
        refusedOf(yield* edit(t, "sheets", sheets, say("Final")));
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "is not made again once the doc's record and its room forgot it",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        const adding = {
          doc: { op: "insert_blocks", after: null, markdown: "Added" },
          slides: {
            op: "add_slide",
            elements: [{ kind: "text", x: 0, y: 0, width: 400, height: 100, text: "Added" }],
          },
          sheets: { op: "add_sheet", name: "Extra", cells: { A1: { input: "Added" } } },
          whiteboard: { op: "add_sticky", text: "Added" },
        } as const;
        for (const kind of docKinds) {
          const docId = yield* t.addDoc(t.ids.launch, kind, "Plan", {
            update: withParts(kind, "One"),
          });
          const bob = openAsBob(t, kind, docId);
          const added = () => bob.texts().filter((text) => text === "Added").length;
          const same = { ops: [adding[kind]], callId: "old" };
          const rename = { ops: [], rename: { from: "Roadmap", to: "Goals" }, callId: "refused" };
          done(yield* edit(t, kind, docId, same));
          refusedOf(yield* edit(t, kind, docId, rename));

          const bobs = yield* bobsDoc(t, docId);
          const forgetRuns = Effect.forEach(Array.from({ length: 30 }), () =>
            t.db(
              openDocAgentCall(bobs, {
                callId: crypto.randomUUID(),
                runKey: crypto.randomUUID(),
                agent: "Codex",
                spaceId: t.ids.launch,
              }),
            ),
          );
          yield* forgetRuns;
          if (kind === "doc") {
            // Nothing is noted, and the room still knows: that is noted then.
            assert.strictEqual(yield* t.db(ageAgentWritesDoneForTests(t.connection.id, 31)), 1);
            yield* t.db(sweepAgentWritesDone);
            done(yield* edit(t, kind, docId, same));
          }
          t.liveRoomOf(docId).forgetCalls();
          t.liveRoomOf(docId).forgetRefusals();
          const calls = yield* t.db(docAgentCallsForTests(docId));
          const again = yield* edit(t, kind, docId, same);
          done(again);
          assert.include(again.text, "You made this very change before");
          assert.include(again.text, tools[kind].read);
          assert.strictEqual(added(), 1, kind);
          assert.strictEqual(yield* t.db(docAgentCallsForTests(docId)), calls);

          // What was refused was not done, so it can be once it fits.
          yield* t.db(renameDoc(bobs, { title: "Roadmap" }));
          assert.deepInclude(done(yield* edit(t, kind, docId, rename))[tools[kind].noun], {
            title: "Goals",
          });
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "of the title goes by the title the agent read",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        for (const kind of docKinds) {
          const docId = yield* t.addDoc(t.ids.launch, kind, "Plan");
          const rename = (from: string, to: string) => {
            const input = { ops: [], rename: { from, to } };
            return edit(t, kind, docId, input);
          };
          const data = done(yield* rename("Plan", "Roadmap"));
          assert.deepInclude(data[tools[kind].noun], { title: "Roadmap" });
          const refusal = refusedOf(yield* rename("Plan", "Other"));
          assert.include(refusal, "Nothing was changed.");
          assert.include(refusal, `Read it again with ${tools[kind].read}`);
          assert.notInclude(refusal, "set_title");
          assert.deepInclude((yield* read(t, kind, docId)).data[tools[kind].noun], {
            title: "Roadmap",
          });
          const nothing = refusedOf(yield* edit(t, kind, docId, { ops: [] }));
          assert.include(nothing, `\`${tools[kind].opsKey}\``);
          const [run] = yield* runsOf(t, docId);
          yield* undo(t, docId, run?.id ?? "");
          assert.deepInclude((yield* read(t, kind, docId)).data[tools[kind].noun], {
            title: "Plan",
          });
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "that is no such operation is refused in words, with the doc as it was",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        for (const kind of docKinds) {
          const docId = t.ids.docs[kind];
          const refusal = refusedOf(yield* edit(t, kind, docId, { ops: [{ op: "explode" }] }));
          assert.isAbove(refusal.length, 20);
          // Not through the back door of another kind's tool either.
          const other = kind === "doc" ? "slides" : "doc";
          const wrong = refusedOf(yield* edit(t, other, docId, { ops: [] }));
          assert.strictEqual(
            wrong,
            `That is a ${tools[kind].noun}, not a ${tools[other].noun}: ${tools[kind].read} reads it.`,
          );
          assert.deepStrictEqual(yield* runsOf(t, docId), []);
        }
        yield* t.cleanUp;
      }),
    timeout,
  );
});

describe("a new item", () => {
  it.live(
    "is empty in its Space, is the person's, and can be filled at once",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        const { launch } = t.ids;
        const space = yield* t.spaceOf(t.bobId, launch);
        const { folder } = yield* t.db(createSpaceFolder(space, { name: "Q1" }));
        const filling = {
          doc: { op: "insert_blocks", after: null, markdown: "# Hello" },
          slides: { op: "add_slide", title: "Hello" },
          sheets: { op: "add_sheet", name: "Hello", cells: { A1: { input: "Hello" } } },
          whiteboard: { op: "add_sticky", text: "Hello" },
        } as const;
        for (const kind of docKinds) {
          t.live.told.length = 0;
          const input = { space: launch, kind, title: "Made", callId: "one" };
          const made = yield* Effect.all(
            [t.call("create_item", input), t.call("create_item", input)],
            { concurrency: "unbounded" },
          );
          const [first, twin] = made.map(done);
          assert.deepStrictEqual(twin, first, kind);
          const item = first?.[tools[kind].noun];
          const itemId = fieldOf(item, "id");
          assert.deepInclude(listOf([item])[0], { title: "Made", kind, spaceId: launch });
          assert.include(fieldOf(item, "url"), `/docs/${itemId}`);
          assert.include(JSON.stringify(first?.["notes"]), tools[kind].edit);
          const told = t.live.told.flatMap(({ command }) =>
            command.kind === "DocsChanged" ? [command.userIds.toSorted()] : [],
          );
          assert.deepStrictEqual(told, [[t.adaId, t.bobId].toSorted()], "told once");

          done(yield* edit(t, kind, itemId, { ops: [filling[kind]] }));
          assert.include((yield* read(t, kind, itemId)).text, "Hello");
          const [run] = yield* runsOf(t, itemId, t.bob);
          assert.deepStrictEqual(
            [run?.agent, run?.person?.userId],
            ["Notes (not verified)", t.adaId],
          );
          // The same again, late: the one made before, and not another.
          assert.deepStrictEqual(done(yield* t.call("create_item", input)), first);
          const inFolder = done(
            yield* t.call("create_item", { ...input, callId: "two", folder: folder.id }),
          );
          assert.notStrictEqual(fieldOf(inFolder[tools[kind].noun], "id"), itemId);
        }
        const { data } = yield* t.call("list_space_items", { space: launch });
        const items = listOf(data["items"]).filter(({ title }) => title === "Made");
        assert.lengthOf(items, docKinds.length * 2);
        assert.lengthOf(
          items.filter(({ folderId }) => folderId === folder.id),
          docKinds.length,
        );
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "asked for again after the person can open it no more is not made again, and nothing is told of it",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        const ada = yield* t.memberOf(t.adaId);
        const words =
          "That very call made it already, and it can't be opened now: it was deleted or moved since. Nothing more was made. To make another, use a new `callId`.";
        const lose: ReadonlyArray<(docId: string) => Effect.Effect<unknown, unknown>> = [
          (docId: string) =>
            Effect.gen(function* () {
              // Only its owner moves a doc, so she is in the other Space until it is there.
              const other = yield* t.makeSpace("Other", [t.adaId]);
              const access = yield* adasDoc(t, docId);
              yield* t.db(moveDocToSpace(access, yield* t.spaceOf(t.adaId, other)));
              const bobs = yield* t.spaceOf(t.bobId, other);
              yield* t.db(removeSpaceMember(bobs, { userId: t.adaId }));
            }),
          (docId: string) => t.db(deleteDoc(ada, docId, { kinds: docKinds })),
        ];
        for (const [at, kind] of docKinds.entries()) {
          for (const [how, change] of lose.entries()) {
            const input = { space: t.ids.launch, kind, title: "Made", callId: `${kind} ${how}` };
            const made = done(yield* t.call("create_item", input));
            const docId = fieldOf(made[tools[kind].noun], "id");
            yield* change(docId);
            t.live.told.length = 0;
            for (const more of [input, input]) {
              assert.strictEqual(refusedOf(yield* t.call("create_item", more)), words, `${how}`);
            }
            assert.deepStrictEqual(t.live.told, []);
          }
          const { data } = yield* t.call("list_space_items", { space: t.ids.launch });
          assert.notInclude(JSON.stringify(data), "Made", `${at}`);
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "goes to Personal once, is the person's alone, and is answered again wherever it is by then",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        const launch = yield* t.spaceOf(t.adaId, t.ids.launch);
        for (const kind of docKinds) {
          t.live.told.length = 0;
          const input = { space: "personal", kind, title: "Mine", callId: "one" };
          const make = Effect.map(t.call("create_item", input), done);
          const [first, twin] = yield* Effect.all([make, make], { concurrency: "unbounded" });
          assert.deepStrictEqual(twin, first, kind);
          const item = first[tools[kind].noun];
          const itemId = fieldOf(item, "id");
          assert.deepInclude(listOf([item])[0], { title: "Mine", kind, spaceId: "personal" });
          const told = t.live.told.flatMap(({ command }) =>
            command.kind === "DocsChanged" ? [command.userIds] : [],
          );
          assert.deepStrictEqual(told, [[t.adaId]], "told once, and nobody else");
          assert.isTrue(yield* isRefused(bobsDoc(t, itemId)));

          const access = yield* adasDoc(t, itemId);
          yield* t.db(moveDocToSpace(access, launch));
          yield* t.db(renameDoc(yield* adasDoc(t, itemId), { title: "Moved" }));
          const again = (yield* make)[tools[kind].noun];
          assert.deepInclude(listOf([again])[0], {
            id: itemId,
            title: "Moved",
            spaceId: t.ids.launch,
          });
          // The same call for another place is another call.
          const other = done(yield* t.call("create_item", { ...input, space: t.ids.launch }));
          assert.notStrictEqual(fieldOf(other[tools[kind].noun], "id"), itemId);
        }
        const folder = { folder: crypto.randomUUID(), callId: newCallId() };
        const inFolder = { space: "personal", kind: "doc", title: "No", ...folder };
        assert.include(refusedOf(yield* t.call("create_item", inFolder)), "folders in Personal");
        const { data } = yield* t.call("list_space_items", { space: "personal" });
        assert.deepStrictEqual(listOf(data["items"]), []);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "is not made in a folder of another Space, or without a title",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        const other = yield* t.makeSpace("Other", [t.adaId]);
        const space = yield* t.spaceOf(t.bobId, other);
        const { folder } = yield* t.db(createSpaceFolder(space, { name: "Elsewhere" }));
        for (const more of [{ folder: folder.id }, { folder: "not an id" }, { title: "" }]) {
          refusedOf(
            yield* t.call("create_item", {
              space: t.ids.launch,
              kind: "doc",
              title: "Made",
              callId: newCallId(),
              ...more,
            }),
          );
        }
        const { data } = yield* t.call("list_space_items", {});
        assert.notInclude(JSON.stringify(data), "Made");
        yield* t.cleanUp;
      }),
    timeout,
  );
});

/** One of Ada's own in no Space. */
const makeOwn = (t: Harbor, kind: DocKind) =>
  Effect.gen(function* () {
    const ada = yield* t.memberOf(t.adaId);
    const doc = yield* t.db(createDoc(ada, { title: "Own", kind }));
    t.fillRoom(doc, withParts(kind, "First", "Second"));
    return doc.id;
  });

describe("an edit in Personal", () => {
  it.live(
    "is made and undone as in a Space, live for whoever the person shared it with",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        for (const kind of docKinds) {
          const docId = yield* makeOwn(t, kind);
          if (kind === "doc") {
            // The only kind that can be shared one by one.
            const target = { kind: "user", userId: t.bobId } as const;
            yield* t.db(shareDoc(yield* adasDoc(t, docId), { target, role: "edit" }));
          }
          const bob = kind === "doc" ? openAsBob(t, kind, docId, null) : undefined;
          const say = yield* toSay(t, kind, docId);
          const data = done(yield* edit(t, kind, docId, say("From the agent")));
          assert.deepInclude(data[tools[kind].noun], { id: docId, title: "Own" });
          assert.include((yield* read(t, kind, docId)).text, "From the agent");
          const [run, ...others] = yield* runsOf(t, docId);
          assert.deepStrictEqual(others, []);
          assert.deepStrictEqual(
            [run?.agent, run?.person?.userId],
            ["Notes (not verified)", t.adaId],
          );
          if (bob !== undefined) {
            assert.deepStrictEqual(bob.texts(), ["From the agent", "Second"]);
            assert.lengthOf(yield* runsOf(t, docId, t.bob), 1);
          }
          yield* undo(t, docId, run?.id ?? "", bob === undefined ? t.ada : t.bob);
          const after = (yield* read(t, kind, docId)).text;
          assert.include(after, "First");
          assert.notInclude(after, "From the agent");
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "never lands once the doc went into a Space, or out of one, while the call runs",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        const workspace = yield* t.db(findAgentWorkspace(t.connection, t.ids.harbor));
        const launch = yield* t.spaceOf(t.adaId, t.ids.launch);
        const toSpace = (docId: string) =>
          Effect.flatMap(adasDoc(t, docId), (access) => t.db(moveDocToSpace(access, launch)));
        const toPersonal = (docId: string) =>
          Effect.flatMap(adasDoc(t, docId), (access) => t.db(makeDocPrivate(access)));
        for (const kind of docKinds) {
          for (const [before, during] of [
            [() => Effect.void, toSpace],
            [toSpace, toPersonal],
          ] as const) {
            const docId = yield* makeOwn(t, kind);
            yield* before(docId);
            const say = (yield* toSay(t, kind, docId))("Over it");
            const reads = makeAgentReads(depsOf(t));
            const writes = makeAgentSpaceWrites(depsOf(t), {
              ...reads,
              // After every check but the write's own.
              spaceDoc: (...asked) =>
                Effect.tap(reads.spaceDoc(...asked), () => during(docId).pipe(Effect.orDie)),
            });
            const told = yield* writes
              .edit(workspace, yield* adasDoc(t, docId), newCallId(), { input: say, ...say })
              .pipe(
                Effect.as("done"),
                Effect.catchTag("AgentToolRefusal", ({ message }) => Effect.succeed(message)),
              );
            assert.include(told, "was moved to another place meanwhile", kind);
            assert.strictEqual(yield* t.db(docAgentCallsForTests(docId)), 0);
          }
        }
        yield* t.cleanUp;
      }),
    30_000,
  );
});

describe("a write", () => {
  it.live(
    "reaches only what the person can edit, with the same words for all that is closed",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        const { launch, elsewhere, docs } = t.ids;
        const vault = yield* t.makeSpace("Vault", []);
        const far = yield* t.makeSpace("Far", [], { workspaceId: elsewhere });
        const create = (space: string) =>
          t.call("create_item", { space, kind: "doc", title: "Made", callId: newCallId() });
        const noSpace = refusedOf(yield* create(crypto.randomUUID()));
        for (const space of [vault, far, "Launch", "not an id"]) {
          assert.strictEqual(refusedOf(yield* create(space)), noSpace, space);
        }
        for (const kind of docKinds) {
          const blind = { ops: [], rename: { from: "Closed", to: "Taken" } };
          const noSuch = refusedOf(yield* edit(t, kind, crypto.randomUUID(), blind));
          assert.include(noSuch, `There is no ${tools[kind].noun} with that ID or link`);
          const gone = yield* t.addDoc(launch, kind, "Closed");
          yield* t.db(deleteDoc(yield* t.memberOf(t.bobId), gone, { kinds: docKinds }));
          for (const docId of [
            gone,
            yield* t.addDoc(vault, kind, "Closed"),
            yield* t.addDoc(far, kind, "Closed"),
          ]) {
            assert.strictEqual(refusedOf(yield* edit(t, kind, docId, blind)), noSuch);
            assert.strictEqual(yield* t.db(docAgentCallsForTests(docId)), 0);
          }
        }

        // Shared with her to edit, or open to everyone by a link: no agent's all the same.
        const bob = yield* t.memberOf(t.bobId);
        const shared = yield* t.db(createDoc(bob, { title: "Closed", kind: "doc" }));
        const open = yield* t.db(createDoc(bob, { title: "Closed", kind: "doc" }));
        for (const doc of [shared, open]) t.fillRoom(doc, saying("doc", "secret of one person"));
        const target = { kind: "user", userId: t.adaId } as const;
        yield* t.db(shareDoc(yield* bobsDoc(t, shared.id), { target, role: "edit" }));
        assert.strictEqual((yield* adasDoc(t, shared.id)).docRole, "edit");
        const { doc: linked } = yield* t.db(setDocPublicLink(yield* bobsDoc(t, open.id), true));
        const token = linked.publicLink?.token ?? assert.fail("It has a public link.");
        for (const kind of docKinds) {
          const blind = { ops: [], rename: { from: "Closed", to: "Taken" } };
          const noSuch = refusedOf(yield* edit(t, kind, crypto.randomUUID(), blind));
          for (const given of [shared.id, open.id, token, publicDocPath(token)]) {
            assert.strictEqual(refusedOf(yield* edit(t, kind, given, blind)), noSuch, kind);
          }
          if (kind === "doc") continue;
          // One of another kind outside a Space is its owner's alone.
          const own = yield* t.db(createDoc(bob, { title: "Closed", kind }));
          const access = yield* bobsDoc(t, own.id);
          assert.isTrue(yield* isRefused(t.db(shareDoc(access, { target, role: "edit" }))), kind);
          assert.isTrue(yield* isRefused(t.db(setDocPublicLink(access, true))), kind);
          assert.strictEqual(refusedOf(yield* edit(t, kind, own.id, blind)), noSuch, kind);
        }
        for (const { id } of [shared, open]) {
          assert.strictEqual(yield* t.db(docAgentCallsForTests(id)), 0);
        }

        // Who can only read or comment is told so.
        const space = yield* t.spaceOf(t.bobId, launch);
        for (const role of ["view", "comment"] as const) {
          const says = yield* Effect.forEach(docKinds, (kind) =>
            Effect.map(toSay(t, kind, docs[kind]), (say) => [kind, say("Over it")] as const),
          );
          yield* t.db(setSpaceMember(space, { userId: t.adaId, role }));
          assert.include(refusedOf(yield* create(launch)), "can read that Space but not add to it");
          for (const [kind, input] of says) {
            const refusal = refusedOf(yield* edit(t, kind, docs[kind], input));
            assert.include(refusal, `can read that ${tools[kind].noun} but not edit it`);
            assert.include((yield* read(t, kind, docs[kind])).text, "secret");
          }
          yield* t.db(setSpaceMember(space, { userId: t.adaId, role: "edit" }));
        }
        const { data } = yield* t.call("list_space_items", {});
        assert.notInclude(JSON.stringify(data), "Made");
        yield* t.cleanUp;
      }),
    30_000,
  );

  it.live(
    "of a guest's agent reaches only the Spaces the guest may edit in, and their Personal",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor("guest", { edit: true });
        const looking = yield* t.makeSpace("Looking", [t.adaId], { role: "view" });
        const closed = yield* t.makeSpace("Closed", []);
        for (const kind of docKinds) {
          const say = yield* toSay(t, kind, t.ids.docs[kind]);
          done(yield* edit(t, kind, t.ids.docs[kind], say("By the guest's agent")));
          const seen = yield* t.addDoc(looking, kind, "Seen");
          const sayThere = yield* toSay(t, kind, seen);
          assert.include(refusedOf(yield* edit(t, kind, seen, sayThere("No"))), "but not edit it");
          const hidden = yield* t.addDoc(closed, kind, "Hidden");
          const refusal = refusedOf(yield* edit(t, kind, hidden, say("No")));
          assert.include(refusal, `There is no ${tools[kind].noun}`);
        }
        const create = (space: string) =>
          t.call("create_item", { space, kind: "doc", title: "Made", callId: newCallId() });
        done(yield* create(t.ids.launch));
        done(yield* create("personal"));
        refusedOf(yield* create(looking));
        refusedOf(yield* create(closed));
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "does nothing while the person has it off, and says where to turn it on",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const words =
          "Nothing was done. Notes can't edit Spaces and Personal yet. To let it, the person opens Zeke, goes to Settings › Connected agents › Notes and turns on Create and edit in Spaces and Personal.";
        const create = { space: t.ids.launch, kind: "doc", title: "Made", callId: newCallId() };
        for (const space of [t.ids.launch, "personal"]) {
          assert.strictEqual(refusedOf(yield* t.call("create_item", { ...create, space })), words);
        }
        for (const kind of docKinds) {
          const docId = t.ids.docs[kind];
          const say = yield* toSay(t, kind, docId);
          assert.strictEqual(refusedOf(yield* edit(t, kind, docId, say("No"))), words);
          // On from the next call, and off again too.
          yield* t.turnOn({ canEdit: true });
          done(yield* edit(t, kind, docId, say("Yes")));
          yield* t.db(setAgentConnectionAccess(t.connection, { canEdit: false }));
          const next = yield* toSay(t, kind, docId);
          assert.strictEqual(refusedOf(yield* edit(t, kind, docId, next("No"))), words);
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "is refused when what allowed it ends while the call runs",
    () =>
      Effect.gen(function* () {
        const cases: ReadonlyArray<{
          readonly lose: (t: Harbor, docId: string) => Effect.Effect<unknown, unknown>;
          readonly words: string;
        }> = [
          {
            lose: (t) => t.db(setAgentConnectionAccess(t.connection, { canEdit: false })),
            words: "Notes can't edit Spaces and Personal yet",
          },
          { lose: (t) => t.db(endAgentConnection(t.connection)), words: "ended" },
          {
            lose: (t) =>
              Effect.flatMap(t.memberOf(t.bobId), (bob) =>
                t.db(setConnectedAgentsEnabled(bob, false)),
              ),
            words: "An admin turned off connected agents",
          },
          {
            lose: (t) =>
              Effect.flatMap(t.spaceOf(t.bobId, t.ids.launch), (space) =>
                t.db(setSpaceMember(space, { userId: t.adaId, role: "comment" })),
              ),
            words: "but not edit it",
          },
          {
            lose: (t) =>
              Effect.flatMap(t.spaceOf(t.bobId, t.ids.launch), (space) =>
                t.db(removeSpaceMember(space, { userId: t.adaId })),
              ),
            words: "can't open that",
          },
          {
            lose: (t, docId) =>
              Effect.gen(function* () {
                const other = yield* t.makeSpace("Other", [t.adaId]);
                const space = yield* t.spaceOf(t.bobId, other);
                yield* t.db(moveDocToSpace(yield* bobsDoc(t, docId), space));
              }),
            words: "was moved to another place meanwhile",
          },
          {
            lose: (t, docId) =>
              Effect.flatMap(t.memberOf(t.bobId), (bob) =>
                t.db(deleteDoc(bob, docId, { kinds: docKinds })),
              ),
            words: "can't open that",
          },
        ];
        for (const [index, { lose, words }] of cases.entries()) {
          const t = yield* editing;
          const kind = docKinds[index % docKinds.length] ?? "doc";
          const docId = t.ids.docs[kind];
          const say = (yield* toSay(t, kind, docId))("Over it");
          const workspace = yield* t.db(findAgentWorkspace(t.connection, t.ids.harbor));
          const access = yield* adasDoc(t, docId);
          const reads = makeAgentReads(depsOf(t));
          const writes = makeAgentSpaceWrites(depsOf(t), {
            ...reads,
            // After every check but the write's own.
            spaceDoc: (...asked) =>
              Effect.tap(reads.spaceDoc(...asked), () => lose(t, docId).pipe(Effect.orDie)),
          });
          const asked: AgentEdit = { input: say, ...say };
          const told = yield* writes.edit(workspace, access, "late", asked).pipe(
            Effect.as("done"),
            Effect.catchTags({
              AgentToolRefusal: ({ message }) => Effect.succeed(message),
              NoAgentConnection: () => Effect.succeed("ended"),
            }),
          );
          assert.include(told, words);
          assert.strictEqual(yield* t.db(docAgentCallsForTests(docId)), 0);
          const kept = yield* t.rooms.docRooms.readSnapshot(docId);
          assert.include(Buffer.from(kept?.update ?? []).toString("latin1"), "secret");
          yield* t.cleanUp;
        }
      }),
    60_000,
  );

  it.live(
    "is answered and told however long it takes once it began",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        const workspace = yield* t.db(findAgentWorkspace(t.connection, t.ids.harbor));
        const space = yield* t.spaceOf(t.adaId, t.ids.launch);
        const access = yield* adasDoc(t, t.ids.docs.doc);
        const { ops } = (yield* toSay(t, "doc", t.ids.docs.doc))("By the agent");
        const deps = depsOf(t);
        const writes = makeAgentSpaceWrites(deps, makeAgentReads(deps));
        /** It may, and waits for what it saves first; then more time goes by than any limit. */
        const slowly = <A, E>(work: Effect.Effect<A, E>) =>
          t
            .db(
              Effect.gen(function* () {
                const clock = yield* TestClock.testClockWith(Effect.succeed);
                const onceWaiting = clock.adjust("1 minute");
                return yield* holdUserForTests({ userId: t.adaId, work, onceWaiting });
              }),
            )
            .pipe(Effect.provide(TestClock.layer()));
        t.live.told.length = 0;
        const item = { kind: "doc", title: "Made", folderId: null } as const;
        const made = yield* slowly(writes.create(workspace, space, "slow", item));
        assert.strictEqual(made.title, "Made");
        assert.deepStrictEqual(
          t.live.told.map(({ command }) => command.kind),
          ["DocsChanged"],
        );
        yield* slowly(writes.edit(workspace, access, "slow", { input: ops, ops }));
        assert.include((yield* read(t, "doc", t.ids.docs.doc)).text, "By the agent");
        assert.lengthOf(yield* runsOf(t, t.ids.docs.doc), 1);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "that began is made and told though its request ends",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        const docId = t.ids.docs.doc;
        const { ops } = (yield* toSay(t, "doc", docId))("By the agent");
        for (const [name, input, told] of [
          ["create_item", { space: t.ids.launch, kind: "doc", title: "Made" }, "DocsChanged"],
          ["edit_doc", { doc: docId, ops }, "DocAgentRunsChanged"],
        ] as const) {
          t.live.told.length = 0;
          const stop = new AbortController();
          const work = answerMcp({
            ...depsOf(t),
            connection: t.connection,
            request: mcpRequest(),
            body: toolCall(name, { workspace: t.ids.harbor, callId: newCallId(), ...input }),
          });
          const ended = yield* t.db(
            holdUserForTests({
              userId: t.adaId,
              work: Effect.promise(() =>
                Effect.runPromise(work, { signal: stop.signal }).then(
                  () => "answered",
                  () => "ended",
                ),
              ),
              onceWaiting: Effect.sync(() => stop.abort()),
            }),
          );
          assert.strictEqual(ended, "ended", name);
          for (let tries = 0; t.live.told.length === 0 && tries < 200; tries += 1) {
            yield* Effect.sleep("10 millis");
          }
          assert.deepStrictEqual(
            t.live.told.map(({ command }) => command.kind),
            [told],
            name,
          );
        }
        const { data } = yield* t.call("list_space_items", { space: t.ids.launch });
        assert.lengthOf(
          listOf(data["items"]).filter(({ title }) => title === "Made"),
          1,
        );
        assert.include((yield* read(t, "doc", docId)).text, "By the agent");
        assert.lengthOf(yield* runsOf(t, docId), 1);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "is taken one at a time from a batch, and the rest can be sent again",
    () =>
      Effect.gen(function* () {
        const t = yield* editing;
        const { doc } = t.ids.docs;
        const adding = (word: string) => ({
          doc,
          ops: [{ op: "insert_blocks", after: null, markdown: word }],
          callId: word,
        });
        const words = ["Oak", "Elm", "Ash"];
        const answer = yield* postMcp(
          t,
          t.token,
          words.map((word, at) =>
            toolCall("edit_doc", { workspace: t.ids.harbor, ...adding(word) }, at + 1),
          ),
        );
        const said = yield* Effect.promise((): Promise<unknown> => answer.json());
        const answers = listOf(said).map(({ result }) => toolAnswerOf(result));
        assert.lengthOf(answers, 3);
        assert.lengthOf(
          answers.filter(({ refused }) => !refused),
          1,
        );
        for (const { text } of answers.filter(({ refused }) => refused)) {
          assert.include(text, "this one was not tried");
        }
        for (const word of words) done(yield* t.call("edit_doc", adding(word)));
        const { text } = yield* read(t, "doc", doc);
        for (const word of words) assert.lengthOf(text.split(word), 2, word);
        yield* t.cleanUp;
      }),
    timeout,
  );
});
