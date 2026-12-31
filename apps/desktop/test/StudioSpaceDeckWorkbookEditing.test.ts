import { assert, describe, it } from "@effect/vitest";
import { studioPermissionModes } from "@zeke/shared";
import { Effect, Fiber } from "effect";
import { afterEach } from "vitest";
import { Studio } from "../src/main/studio/Studio.ts";
import type { Agent } from "./studioQuestionTestHelpers.ts";
import { cleanupTempDirs, waitForEffect } from "./studioRunnerTestHelpers.ts";
import { scopeA } from "./studioServiceTestHelpers.ts";
import {
  asking,
  begin,
  dataOf,
  editsOf,
  failed,
  field,
  finish,
  inApp,
  makeChat,
  nextPrompt,
  onlyEdit,
  press,
  say,
  type Services,
  stateOf,
  tag,
  waitingIds,
  wordsOf,
} from "./studioSpaceEditingHelpers.ts";
import { docIds, spaceIds, type SpaceWorld } from "./studioSpaceWorld.ts";

/**
 * What agents change in Spaces' decks and workbooks, by the rules of a Space's docs
 * (`StudioSpaceEditing.test.ts`): that each holds for both, and what they have of their own.
 */

afterEach(cleanupTempDirs);

type Op = Readonly<Record<string, unknown>>;

interface Kind {
  readonly docKind: "slides" | "sheets";
  /** What the agent calls one, and what the person does. */
  readonly noun: "deck" | "workbook";
  readonly personsNoun: "deck" | "sheet";
  readonly id: string;
  /** One in Personal that holds the same. */
  readonly privateId: string;
  readonly title: string;
  readonly place: string;
  readonly opsKey: "slideOps" | "sheetOps";
  /** Has the second thing in it, a text or a cell, say something else. */
  readonly rewrite: (words: string) => Op;
  readonly said: (world: SpaceWorld) => string | undefined;
  /** What it says from the start. */
  readonly before: string;
  /** Adds one with an id the agent makes up. */
  readonly add: (id: string) => Op;
  /** The same for something the agent did not read. */
  readonly unread: { readonly ask: Op; readonly op: Op };
  readonly otherTools: ReadonlyArray<readonly [id: string, says: string]>;
}

const deck: Kind = {
  docKind: "slides",
  noun: "deck",
  personsNoun: "deck",
  id: docIds.deck,
  privateId: docIds.myDeck,
  title: "December update",
  place: "Slides in Launch",
  opsKey: "slideOps",
  rewrite: (text) => ({ op: "update_element", element: "second-text", set: { text } }),
  said: (world) => world.wordsOn(docIds.deck)["second-text"],
  before: "We ship when the build passes",
  add: (id) => ({ op: "add_slide", id, title: "More" }),
  unread: {
    ask: { slides: ["second"] },
    op: { op: "update_element", element: "first-text", set: { text: "Hi" } },
  },
  otherTools: [
    [docIds.plan, "zeke_edit_space_doc changes a doc"],
    [docIds.budget, "zeke_edit_space_sheets changes a workbook"],
    [docIds.board, "zeke_edit_space_whiteboard changes a whiteboard"],
  ],
};
const workbook: Kind = {
  docKind: "sheets",
  noun: "workbook",
  personsNoun: "sheet",
  id: docIds.budget,
  privateId: docIds.myBudget,
  title: "Release checklist",
  place: "Sheet in Launch",
  opsKey: "sheetOps",
  rewrite: (input) => ({ op: "set_cell", sheetId: "checks", cell: "B1", input }),
  said: (world) => world.cellsOf(docIds.budget)["checks!B1"],
  before: "To do",
  add: (sheetId) => ({ op: "add_sheet", sheetId, name: "More" }),
  unread: {
    ask: { sheet: "checks" },
    op: { op: "set_cell", sheetId: "later", cell: "A1", input: "Hi" },
  },
  otherTools: [
    [docIds.plan, "zeke_edit_space_doc changes a doc"],
    [docIds.deck, "zeke_edit_space_slides changes a deck"],
    [docIds.board, "zeke_edit_space_whiteboard changes a whiteboard"],
  ],
};

const read = (agent: Agent, index: number, { docKind, noun, id }: Kind, more: Op = {}) =>
  agent.call(index, `zeke_read_space_${docKind}`, { [noun]: id, ...more });
const change = (
  agent: Agent,
  index: number,
  { docKind, noun, opsKey, id }: Kind,
  ops: ReadonlyArray<Op>,
  more: Op = {},
) => agent.call(index, `zeke_edit_space_${docKind}`, { [noun]: id, [opsKey]: ops, ...more });
const readAndRewrite = (agent: Agent, index: number, kind: Kind, words = "Done") =>
  Effect.gen(function* () {
    const answer = yield* read(agent, index, kind);
    assert.isTrue(answer.ok, wordsOf(answer));
    return yield* change(agent, index, kind, [kind.rewrite(words)]);
  });

/** A thread that asked the person to allow that, with its turn over. */
const asked = (agent: Agent, kind: Kind, words?: string) =>
  Effect.gen(function* () {
    const { chatId, index } = yield* begin(agent, "supervised");
    assert.strictEqual(stateOf(yield* readAndRewrite(agent, index, kind, words)), "waiting");
    yield* finish(agent, index, chatId);
    return { chatId, id: (yield* onlyEdit(chatId)).id };
  });

const setSupported = (world: SpaceWorld, { docKind }: Kind, isSupported: boolean) => {
  world.state[docKind === "slides" ? "isSlidesSupported" : "isSheetsSupported"] = isSupported;
};

describe.each([
  ["deck", deck],
  ["workbook", workbook],
] as const)("an agent and a Space's %s", (_name, kind) => {
  const { docKind, noun, personsNoun, title, place, rewrite, said } = kind;

  describe("with Full access", () => {
    it.live("edits at once, and goes on from what it made without reading it again", () =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const { chatId, index } = yield* begin(agent);
          yield* read(agent, index, kind);
          const answer = yield* change(agent, index, kind, [rewrite("Done"), kind.add("mine")], {
            title: "Friday",
          });
          assert.strictEqual(stateOf(answer), "edited", wordsOf(answer));
          assert.isString(field(field(dataOf(answer), "ids"), "mine"));
          assert.deepStrictEqual(field(dataOf(answer), noun), { id: kind.id, title: "Friday" });
          assert.deepInclude(yield* onlyEdit(chatId), {
            status: "edited",
            isAsked: false,
            docKind,
            title: "Friday",
            spaceName: "Launch",
          });
          assert.deepStrictEqual(world.shown, []);

          const again = yield* change(agent, index, kind, [rewrite("Really done")], {
            title: "Monday",
          });
          assert.strictEqual(stateOf(again), "edited", wordsOf(again));
          assert.strictEqual(said(world), "Really done");
          const [first, second] = world.tries.map(({ request }) => request);
          assert.strictEqual(first?.runKey, second?.runKey);
          assert.isDefined(first?.seen.stateVector);
        }),
      ),
    );

    it.live("keeps a teammate's change, names them, and tries again once it read it", () =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const { chatId, index } = yield* begin(agent);
          yield* read(agent, index, kind);
          world.jonahChanges(kind.id, [rewrite("Secret plans")]);
          const stale = yield* change(agent, index, kind, [rewrite("Done")]);
          assert.isFalse(stale.ok);
          assert.include(wordsOf(stale), "Jonah changed it first");
          assert.include(wordsOf(stale), `zeke_read_space_${docKind}`);
          assert.notInclude(wordsOf(stale), "Secret plans");
          assert.strictEqual(said(world), "Secret plans");
          assert.deepInclude(yield* onlyEdit(chatId), {
            status: "changed_first",
            docKind,
            title,
            changedBy: ["Jonah Reyes"],
          });
          assert.strictEqual(stateOf(yield* readAndRewrite(agent, index, kind)), "edited");
          assert.strictEqual(said(world), "Done");
        }),
      ),
    );

    it.live("tells nothing of what it did not read, and calls nobody first for it", () =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const { chatId, index } = yield* begin(agent);
          const early = yield* change(agent, index, kind, [rewrite("Done")]);
          assert.include(wordsOf(early), `Read it with zeke_read_space_${docKind} first`);
          yield* read(agent, index, kind, kind.unread.ask);
          const unread = yield* change(agent, index, kind, [kind.unread.op]);
          assert.isFalse(unread.ok);
          assert.notInclude(wordsOf(unread), "changed it first");
          assert.notMatch(wordsOf(unread), /Party|December/);
          assert.deepStrictEqual(yield* editsOf(chatId), []);

          world.rename(kind.id, "Layoffs");
          const refused = yield* change(agent, index, kind, [], { title: "Friday" });
          assert.include(wordsOf(refused), "The title changed since you read it");
          assert.notInclude(JSON.stringify(refused), "Layoffs");
          assert.strictEqual(stateOf(yield* change(agent, index, kind, [])), "invalid_payload");
        }),
      ),
    );

    it.live("never does the same call twice, and asks the server what became of a lost one", () =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const { chatId, index } = yield* begin(agent);
          yield* read(agent, index, kind);
          const add = () => change(agent, index, kind, [kind.add("mine")]);
          const sizes = () => world.docs.get(kind.id)!.update.byteLength;
          world.state.next.push("lost");
          assert.strictEqual(stateOf(yield* add()), "outcome_unknown");
          const made = sizes();
          // Refused now, though the first try did arrive.
          world.setRole(spaceIds.launch, "view");
          world.state.checksFail = true;
          assert.strictEqual(stateOf(yield* add()), "outcome_unknown");
          world.state.checksFail = false;
          assert.strictEqual(stateOf(yield* add()), "edited");
          assert.strictEqual((yield* onlyEdit(chatId)).status, "edited");
          assert.strictEqual(sizes(), made);
          assert.strictEqual(new Set(world.tries.map(({ request }) => request.callId)).size, 1);
        }),
      ),
    );

    it.live("asks until the person agreed that Full access edits their Spaces", () =>
      inApp(
        ({ agent, world }) =>
          Effect.gen(function* () {
            const { index } = yield* begin(agent);
            assert.strictEqual(stateOf(yield* readAndRewrite(agent, index, kind)), "waiting");
            assert.deepStrictEqual(world.tries, []);
          }),
        { hasAgreed: false },
      ),
    );

    it.live("edits one in Personal too, and asks where only Spaces were agreed to", () =>
      Effect.gen(function* () {
        const own = { ...kind, id: kind.privateId };
        for (const [hasAgreed, state] of [
          [true, "edited"],
          ["spaces only", "waiting"],
        ] as const) {
          yield* inApp(
            ({ agent, world }) =>
              Effect.gen(function* () {
                const { chatId, index } = yield* begin(agent);
                assert.strictEqual(stateOf(yield* readAndRewrite(agent, index, own)), state);
                assert.deepInclude(yield* onlyEdit(chatId), { docKind, spaceName: null });
                assert.deepStrictEqual(
                  world.tries.map(({ request }) => request.spaceId),
                  hasAgreed === true ? [null] : [],
                );
              }),
            { hasAgreed },
          );
        }
      }),
    );

    it.live("does not follow it into another Space", () =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const { chatId, index } = yield* begin(agent);
          yield* read(agent, index, kind);
          world.state.next.push(failed("place_changed"));
          const moved = yield* change(agent, index, kind, [rewrite("Done")]);
          assert.include(wordsOf(moved), `The ${noun} was moved to another place`);
          assert.strictEqual((yield* onlyEdit(chatId)).status, "failed");
          assert.strictEqual(said(world), kind.before);
        }),
      ),
    );
  });

  describe("in the other permission modes", () => {
    it.live.each(asking)("in %s, asks the person in a Space they did not tag", (mode) =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          // Another Space is another matter.
          const prompt = `Look at ${tag("space", spaceIds.research)}`;
          const { chatId, index } = yield* begin(agent, mode, prompt);
          const answer = yield* readAndRewrite(agent, index, kind);
          assert.strictEqual(stateOf(answer), "waiting", wordsOf(answer));
          const saved = yield* onlyEdit(chatId);
          assert.deepInclude(saved, { status: "waiting", docKind, title, spaceName: "Launch" });
          assert.deepStrictEqual(yield* waitingIds, [saved.id]);
          yield* waitForEffect(() => Effect.sync(() => world.shown.length > 0));
          assert.deepStrictEqual(world.shown, [
            {
              id: `agent-edit:${saved.id}`,
              title: `Claude Code wants to edit a ${personsNoun}`,
              subtitle: title,
              text: place,
              target: { kind: "thread", chatId },
            },
          ]);
          assert.deepStrictEqual(world.tries, []);
          assert.strictEqual(said(world), kind.before);
        }),
      ),
    );

    it.live.each(asking)("in %s, edits unasked where the person tagged the Space or it", (mode) =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          for (const target of [tag("space", spaceIds.launch), tag("doc", kind.id)]) {
            const { chatId, index } = yield* begin(agent, mode, `Fix ${target}`);
            const answer = yield* readAndRewrite(agent, index, kind, `By ${chatId}`);
            assert.strictEqual(stateOf(answer), "edited", wordsOf(answer));
            assert.strictEqual(said(world), `By ${chatId}`);
          }
          assert.deepStrictEqual(world.shown, []);
        }),
      ),
    );

    it.live("asks for a tagged one that went to a Space the person did not tag", () =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const { index } = yield* begin(agent, "supervised", `Fix ${tag("doc", kind.id)}`);
          world.moveTo(kind.id, spaceIds.research);
          assert.strictEqual(stateOf(yield* readAndRewrite(agent, index, kind)), "waiting");
          assert.deepStrictEqual(world.tries, []);
        }),
      ),
    );

    it.live("asks for nothing that can't be made", () =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const { chatId, index } = yield* begin(agent, "supervised");
          yield* read(agent, index, kind);
          const wrong = yield* change(agent, index, kind, [{ op: "fly" }]);
          assert.strictEqual(stateOf(wrong), "invalid_payload");
          assert.include(wordsOf(wrong), `${kind.opsKey}[0]`);
          const same = yield* change(agent, index, kind, [rewrite(kind.before)]);
          assert.strictEqual(stateOf(same), "edited");
          assert.include(JSON.stringify(dataOf(same)), "so nothing was changed");
          assert.deepStrictEqual(yield* editsOf(chatId), []);

          world.jonahChanges(kind.id, [rewrite("Secret plans")]);
          const stale = yield* change(agent, index, kind, [rewrite("Done")]);
          assert.include(wordsOf(stale), "changed it first");
          assert.strictEqual((yield* onlyEdit(chatId)).status, "changed_first");
          assert.deepStrictEqual(yield* waitingIds, []);
        }),
      ),
    );
  });

  describe("once the person answers", () => {
    it.live("on Allow, edits it as a run of its own and tells the agent", () =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const { id } = yield* asked(agent, kind);
          const answer = yield* press(id, "allow");
          assert.strictEqual(answer.ok && answer.data.edit.status, "edited");
          assert.strictEqual(said(world), "Done");
          assert.include(world.tries[0]?.request.runKey, id);
          assert.include(
            yield* nextPrompt(agent, 1),
            `allowed your change to the ${noun} “${title}”`,
          );
        }),
      ),
    );

    it.live("on Decline, leaves it and tells the agent", () =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const { id } = yield* asked(agent, kind);
          const answer = yield* press(id, "decline");
          assert.strictEqual(answer.ok && answer.data.edit.status, "declined");
          assert.include(yield* nextPrompt(agent, 1), `declined your change to the ${noun}`);
          assert.deepStrictEqual(world.tries, []);
        }),
      ),
    );

    it.live("keeps what a teammate did while it waited", () =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const { id } = yield* asked(agent, kind);
          world.jonahChanges(kind.id, [rewrite("Secret plans")]);
          const answer = yield* press(id, "allow");
          assert.deepInclude(answer.ok ? answer.data.edit : {}, {
            status: "changed_first",
            changedBy: ["Jonah Reyes"],
          });
          assert.strictEqual(said(world), "Secret plans");
        }),
      ),
    );

    it.live("asks once more when it moves just as they press Allow", () =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const { chatId, id } = yield* asked(agent, kind);
          const { promise, resolve } = Promise.withResolvers<void>();
          world.state.hold = promise;
          const pressing = yield* Effect.forkChild(press(id, "allow"));
          yield* waitForEffect(() => Effect.sync(() => world.tries.length === 1));
          world.moveTo(kind.id, spaceIds.research);
          resolve();
          const moved = yield* Fiber.join(pressing);
          assert.include(moved.ok ? "" : moved.message, `This ${personsNoun} is in Research now`);
          assert.strictEqual(said(world), kind.before);
          assert.deepInclude(yield* onlyEdit(chatId), {
            status: "waiting",
            spaceName: "Research",
            isUnsure: false,
          });
          assert.isTrue((yield* press(id, "allow")).ok);
          assert.strictEqual(said(world), "Done");
        }),
      ),
    );

    it.live("never edits twice, nor calls declined what an earlier press did", () =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const { chatId, id } = yield* asked(agent, kind);
          world.state.next.push("lost");
          assert.isFalse((yield* press(id, "allow")).ok);
          assert.deepInclude(yield* onlyEdit(chatId), { status: "waiting", isUnsure: true });
          world.state.checksFail = true;
          assert.isFalse((yield* press(id, "decline")).ok);
          world.state.checksFail = false;
          const answer = yield* press(id, "decline");
          assert.strictEqual(answer.ok && answer.data.edit.status, "edited");

          const never = yield* asked(agent, kind, "Never");
          world.state.next.push(failed("unknown"));
          assert.isFalse((yield* press(never.id, "allow")).ok);
          const declined = yield* press(never.id, "decline");
          assert.strictEqual(declined.ok && declined.data.edit.status, "declined");
        }),
      ),
    );

    it.live("changes nothing once the person may only view it, or a server can't undo it", () =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const { chatId, id } = yield* asked(agent, kind);
          setSupported(world, kind, false);
          assert.isFalse((yield* press(id, "allow")).ok);
          assert.strictEqual((yield* onlyEdit(chatId)).status, "waiting");
          setSupported(world, kind, true);
          world.setRole(spaceIds.launch, "view");
          const answer = yield* press(id, "allow");
          assert.strictEqual(answer.ok && answer.data.edit.status, "view_only");
          assert.deepStrictEqual(world.tries, []);
        }),
      ),
    );

    it.live("can't be allowed any more once the thread was stopped or deleted", () =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const studio = yield* Studio;
          const closers: ReadonlyArray<
            (chatId: string) => Effect.Effect<unknown, unknown, Services>
          > = [
            (chatId) => studio.stopThread({ chatId, expectedScope: scopeA }),
            (chatId) => studio.deleteChat(chatId, scopeA),
          ];
          for (const close of closers) {
            const { chatId, id } = yield* asked(agent, kind);
            yield* close(chatId);
            assert.isFalse((yield* press(id, "allow")).ok);
          }
          assert.deepStrictEqual(world.tries, []);
          assert.strictEqual(said(world), kind.before);
        }),
      ),
    );
  });

  describe("is refused in every permission mode", () => {
    const prompt = `Fix ${tag("space", spaceIds.launch)}`;

    it.live.each(studioPermissionModes)(
      "in %s, in a thread inside another one, and one that only reads",
      (mode) =>
        inApp(({ agent, world }) =>
          Effect.gen(function* () {
            const parentChatId = yield* makeChat();
            for (const more of [{}, { access: "read_only" }] as const) {
              const chatId = yield* makeChat({ parentChatId, ...more });
              const index = yield* say(agent, chatId, prompt, mode);
              assert.strictEqual(stateOf(yield* readAndRewrite(agent, index, kind)), "not_allowed");
              assert.deepStrictEqual(yield* editsOf(chatId), []);
            }
            assert.deepStrictEqual(world.tries, []);
            assert.deepStrictEqual(world.shown, []);
          }),
        ),
    );

    it.live("in a turn another thread's message started", () =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const { chatId, index } = yield* begin(agent, "full_access", prompt);
          yield* finish(agent, index, chatId);
          yield* (yield* Studio).mailbox.send(scopeA, {
            fromChatId: yield* makeChat(),
            toChatId: chatId,
            kind: "message",
            body: "Now change it",
          });
          yield* nextPrompt(agent, 1);
          assert.strictEqual(stateOf(yield* readAndRewrite(agent, 1, kind)), "not_allowed");
          assert.deepStrictEqual(world.tries, []);
        }),
      ),
    );

    it.live.each(studioPermissionModes)("in %s, on a server that can't undo it", (mode) =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          setSupported(world, kind, false);
          const { chatId, index } = yield* begin(agent, mode, prompt);
          const refused = yield* readAndRewrite(agent, index, kind);
          assert.strictEqual(stateOf(refused), "not_allowed");
          assert.include(wordsOf(refused), `can't record what agents change in Spaces' ${noun}s`);
          assert.deepStrictEqual(yield* editsOf(chatId), []);
          assert.deepStrictEqual(world.tries, []);
        }),
      ),
    );

    it.live.each(["view", "comment"] as const)("where the person may only %s", (role) =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          world.setRole(spaceIds.launch, role);
          const { chatId, index } = yield* begin(agent, "full_access", prompt);
          assert.strictEqual(stateOf(yield* readAndRewrite(agent, index, kind)), "not_allowed");
          assert.deepInclude(yield* onlyEdit(chatId), {
            status: "view_only",
            docKind,
            title,
            failure: `You can only ${role} ${role === "view" ? "" : "in "}this Space`,
          });
          assert.deepStrictEqual(world.tries, []);
        }),
      ),
    );

    it.live("for one someone else shared, another kind, and one that never was", () =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const { chatId, index } = yield* begin(agent);
          const tryOn = (id: string) => change(agent, index, { ...kind, id }, [kind.add("mine")]);
          const unknown = yield* tryOn("00000000-0000-4000-8000-000000009999");
          assert.strictEqual(stateOf(unknown), "not_found");
          assert.deepStrictEqual(yield* tryOn(docIds.shared), unknown);
          for (const [other, says] of kind.otherTools) {
            const refused = yield* tryOn(other);
            assert.strictEqual(stateOf(refused), "not_allowed");
            assert.include(wordsOf(refused), says);
          }
          assert.deepStrictEqual(yield* editsOf(chatId), []);
          assert.deepStrictEqual(world.tries, []);
        }),
      ),
    );

    it.live("in a Space the person lost, which they are told of when they tagged it", () =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const { chatId, index } = yield* begin(agent, "supervised", prompt);
          yield* read(agent, index, kind);
          world.setRole(spaceIds.launch, null);
          assert.strictEqual(
            stateOf(yield* change(agent, index, kind, [rewrite("Done")])),
            "not_found",
          );
          assert.deepInclude(yield* onlyEdit(chatId), { status: "no_access", docId: null });
          assert.deepStrictEqual(world.tries, []);
        }),
      ),
    );
  });
});

const cell = (at: string, input: string): Op => ({
  op: "set_cell",
  sheetId: "checks",
  cell: at,
  input,
});

const rate = (formula: string): Op => ({ op: "set_named_range", name: "Rate", formula });

const freeze = (frozenRows: number): Op => ({ op: "set_freeze", sheetId: "later", frozenRows });
const width = (size: number): Op => ({
  op: "set_column_width",
  sheetId: "later",
  column: "A",
  width: size,
});
const height = (size: number): Op => ({
  op: "set_row_height",
  sheetId: "later",
  row: 1,
  height: size,
});
const inOrder = (...sheetIds: ReadonlyArray<string>): Op => ({ op: "reorder_sheets", sheetIds });

describe("what an agent knows of a workbook's cells", () => {
  it.live("lets it fill in again a cell it emptied itself", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { index } = yield* begin(agent);
        yield* read(agent, index, workbook);
        for (const input of ["", "Done", "", "Done again"]) {
          const answer = yield* change(agent, index, workbook, [cell("B1", input)]);
          assert.strictEqual(stateOf(answer), "edited", wordsOf(answer));
        }
        // One it wrote as it was is still one it knows.
        yield* change(agent, index, workbook, [cell("A1", "Signed build"), cell("C1", "New")]);
        const last = yield* change(agent, index, workbook, [cell("A1", "Build")]);
        assert.strictEqual(stateOf(last), "edited", wordsOf(last));
        assert.deepInclude(world.cellsOf(docIds.budget), {
          "checks!A1": "Build",
          "checks!B1": "Done again",
          "checks!C1": "New",
        });
      }),
    ),
  );

  it.live.each([
    { how: "no input", clear: { op: "set_cell", sheetId: "checks", cell: "B1", input: null } },
    {
      how: "no input among cells",
      clear: { op: "set_cells", sheetId: "checks", cells: { B1: { input: null } } },
    },
    {
      how: "nothing for the cell",
      clear: { op: "set_cells", sheetId: "checks", cells: { b1: null } },
    },
  ])("lets it fill in again a cell it cleared with $how", ({ clear }) =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { index } = yield* begin(agent);
        yield* read(agent, index, workbook);
        for (const op of [clear, cell("B1", "Done")]) {
          const answer = yield* change(agent, index, workbook, [op]);
          assert.strictEqual(stateOf(answer), "edited", wordsOf(answer));
        }
        assert.strictEqual(world.cellsOf(docIds.budget)["checks!B1"], "Done");
      }),
    ),
  );

  it.live("still knows a cell whose format it set as it was", () =>
    inApp(({ agent }) =>
      Effect.gen(function* () {
        const { index } = yield* begin(agent);
        yield* read(agent, index, workbook);
        const bold: Op = { op: "set_cell", sheetId: "checks", cell: "B1", style: { bold: true } };
        const same = { ...bold, numberFormat: null };
        for (const op of [bold, same, cell("B1", "Done")]) {
          const answer = yield* change(agent, index, workbook, [op]);
          assert.isTrue(answer.ok, wordsOf(answer));
        }
      }),
    ),
  );

  it.live.each([
    { what: "frozen rows", ops: [freeze(1), freeze(2), freeze(3)] },
    { what: "column widths", ops: [width(100), width(200), width(300)] },
    { what: "row heights", ops: [height(30), height(40), height(50)] },
    {
      what: "order of sheets",
      ops: [inOrder("later", "checks"), inOrder("checks", "later"), inOrder("later", "checks")],
    },
  ] as const)("keeps a teammate's $what until it read them", ({ ops: [first, second, jonahs] }) =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { index } = yield* begin(agent);
        yield* read(agent, index, workbook, { sheet: "later" });
        for (const op of [first, second]) {
          const answer = yield* change(agent, index, workbook, [op]);
          assert.strictEqual(stateOf(answer), "edited", wordsOf(answer));
        }
        world.jonahChanges(docIds.budget, [jonahs]);
        // The same call twice is done once, so each has something of its own.
        const stale = yield* change(agent, index, workbook, [first, cell("D1", "one")]);
        assert.include(wordsOf(stale), "Jonah changed it first");
        yield* read(agent, index, workbook, { sheet: "later" });
        const answer = yield* change(agent, index, workbook, [second, cell("D1", "two")]);
        assert.strictEqual(stateOf(answer), "edited", wordsOf(answer));
      }),
    ),
  );

  it.live("goes on in a cell a teammate emptied, once it read that", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { index } = yield* begin(agent);
        yield* read(agent, index, workbook);
        world.jonahChanges(docIds.budget, [cell("B1", "")]);
        const stale = yield* change(agent, index, workbook, [cell("B1", "Done")]);
        assert.include(wordsOf(stale), "Jonah changed it first");
        assert.strictEqual(stateOf(yield* readAndRewrite(agent, index, workbook)), "edited");
        assert.strictEqual(world.cellsOf(docIds.budget)["checks!B1"], "Done");
      }),
    ),
  );

  it.live.each([
    { since: "another sheet", more: { sheet: "later" } },
    { since: "a range beside it", more: { sheet: "checks", range: "A1:A9" } },
    { since: "another page", more: { sheet: "checks", page: 2 } },
  ])("never writes over what a teammate emptied when it read only $since since", ({ more }) =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { index } = yield* begin(agent);
        world.jonahChanges(docIds.budget, [rate("=1")]);
        yield* read(agent, index, workbook);
        world.jonahChanges(docIds.budget, [
          cell("B1", ""),
          { op: "remove_named_range", name: "Rate" },
        ]);
        const other = yield* read(agent, index, workbook, more);
        assert.isTrue(other.ok, wordsOf(other));
        const ops = "page" in more ? [cell("B1", "Done"), rate("=2")] : [cell("B1", "Done")];
        for (const op of ops) {
          const stale = yield* change(agent, index, workbook, [op]);
          assert.include(wordsOf(stale), "Jonah changed it first");
        }
        assert.notProperty(world.cellsOf(docIds.budget), "checks!B1");
        // Once it read that very place, it knows.
        yield* read(agent, index, workbook, { sheet: "checks", range: "B1:B1" });
        const answer = yield* change(agent, index, workbook, ops);
        assert.strictEqual(stateOf(answer), "edited", wordsOf(answer));
      }),
    ),
  );

  it.live("deletes a long sheet once it read every page of it", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { index } = yield* begin(agent);
        const cells = Object.fromEntries(
          Array.from({ length: 900 }, (_, at) => [`A${at + 1}`, { input: `row ${at}` }]),
        );
        world.jonahChanges(docIds.budget, [{ op: "set_cells", sheetId: "later", cells }]);
        const remove = { op: "delete_sheet", sheetId: "later" };
        const pages = Number(
          field(dataOf(yield* read(agent, index, workbook, { sheet: "later" })), "pages"),
        );
        assert.isAbove(pages, 1);
        const early = yield* change(agent, index, workbook, [remove]);
        assert.notStrictEqual(stateOf(early), "edited");
        for (let page = 2; page <= pages; page += 1) {
          yield* read(agent, index, workbook, { sheet: "later", page });
        }
        const answer = yield* change(agent, index, workbook, [remove]);
        assert.strictEqual(stateOf(answer), "edited", wordsOf(answer));
      }),
    ),
  );

  it.live("deletes a long sheet also where a teammate emptied a cell between two pages", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { index } = yield* begin(agent);
        const cells = Object.fromEntries(
          Array.from({ length: 900 }, (_, at) => [`A${at + 1}`, { input: `row ${at}` }] as const),
        );
        world.jonahChanges(docIds.budget, [{ op: "set_cells", sheetId: "later", cells }]);
        const readPage = (page: number) => read(agent, index, workbook, { sheet: "later", page });
        const remove = () =>
          change(agent, index, workbook, [{ op: "delete_sheet", sheetId: "later" }]);
        const lastOf = (answer: Effect.Success<ReturnType<typeof readPage>>) => {
          const shown = field(dataOf(answer), "cells");
          return String(field(Array.isArray(shown) ? shown.at(-1) : null, "cell"));
        };
        const first = yield* readPage(1);
        const pages = Number(field(dataOf(first), "pages"));
        assert.isAbove(pages, 1);
        for (let page = 2; page <= pages; page += 1) yield* readPage(page);

        // The row after the first page's last takes its place there, unless that is too long.
        const last = lastOf(first);
        const next = `A${Number(last.slice(1)) + 1}`;
        world.jonahChanges(docIds.budget, [
          { op: "set_cell", sheetId: "later", cell: next, input: "x".repeat(3_000) },
          { op: "set_cell", sheetId: "later", cell: last, input: "" },
        ]);
        const refused = [yield* remove()];
        // Neither page alone shows that nothing is between them.
        const before = lastOf(yield* readPage(1));
        assert.strictEqual(before, `A${Number(last.slice(1)) - 1}`);
        refused.push(yield* remove());
        // What it read of the sheet as it was before counts for nothing.
        world.jonahChanges(docIds.budget, [
          { op: "set_cell", sheetId: "later", cell: "A900", input: "last" },
        ]);
        for (let page = 2; page <= pages; page += 1) yield* readPage(page);
        refused.push(yield* remove());
        refused.push(
          yield* change(agent, index, workbook, [
            { op: "set_cell", sheetId: "later", cell: last, input: "Mine" },
          ]),
        );
        for (const answer of refused) assert.include(wordsOf(answer), "Jonah changed it first");
        yield* readPage(1);
        const answer = yield* remove();
        assert.strictEqual(stateOf(answer), "edited", wordsOf(answer));
      }),
    ),
  );

  it.live("forgets the cells of a sheet a teammate deleted, once it read that", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { index } = yield* begin(agent);
        yield* read(agent, index, workbook, { sheet: "later" });
        world.jonahChanges(docIds.budget, [{ op: "delete_sheet", sheetId: "later" }]);
        const onLater = () =>
          change(agent, index, workbook, [
            { op: "set_cell", sheetId: "later", cell: "A1", input: "Cake" },
          ]);
        assert.include(wordsOf(yield* onLater()), "Jonah changed it first");
        yield* read(agent, index, workbook);
        const answer = yield* onLater();
        assert.strictEqual(stateOf(answer), "not_found", wordsOf(answer));
        assert.notInclude(wordsOf(answer), "Jonah");
      }),
    ),
  );

  it.live.each([
    {
      what: "types on it",
      jonahs: { op: "set_cell", sheetId: "later", cell: "B1", input: "Cake" },
      isBeside: false,
    },
    {
      what: "types beside what the agent does",
      jonahs: { op: "set_cell", sheetId: "later", cell: "B1", input: "Cake" },
      isBeside: true,
    },
    { what: "names a range of it", jonahs: rate("=Later!$A$1"), isBeside: false },
    { what: "sizes a column", jonahs: width(200), isBeside: true },
  ])("deletes a sheet only as it was read, not once a teammate $what", ({ jonahs, isBeside }) =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { index } = yield* begin(agent);
        yield* read(agent, index, workbook, { sheet: "later" });
        world.jonahChanges(docIds.budget, [jonahs]);
        if (isBeside) {
          const own = { op: "set_cell", sheetId: "later", cell: "A1", input: "Mine" };
          assert.strictEqual(stateOf(yield* change(agent, index, workbook, [own])), "edited");
        }
        const remove = { op: "delete_sheet", sheetId: "later" };
        assert.include(
          wordsOf(yield* change(agent, index, workbook, [remove])),
          "Jonah changed it first",
        );
        yield* read(agent, index, workbook, { sheet: "later" });
        assert.strictEqual(stateOf(yield* change(agent, index, workbook, [remove])), "edited");
        assert.notProperty(world.cellsOf(docIds.budget), "later!A1");
      }),
    ),
  );
});

describe("what an agent knows of a deck's slides", () => {
  const onSecond: Op = { op: "update_element", element: "second-text", set: { text: "Hi" } };

  it.live("still tells who deleted a slide when it read only another since", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { index } = yield* begin(agent);
        yield* read(agent, index, deck);
        world.jonahChanges(docIds.deck, [{ op: "delete_slide", slide: "second" }]);
        yield* read(agent, index, deck, { slides: [1] });
        for (const op of [onSecond, { op: "delete_slide", slide: "second" }]) {
          const stale = yield* change(agent, index, deck, [op]);
          assert.include(wordsOf(stale), "Jonah changed it first");
        }
        // It asked for that slide and was told there is none.
        yield* read(agent, index, deck, { slides: ["second"] });
        const answer = yield* change(agent, index, deck, [onSecond]);
        assert.include(wordsOf(answer), "There is no object");
      }),
    ),
  );

  it.live("forgets an object once it read the slide without it", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { index } = yield* begin(agent);
        yield* read(agent, index, deck);
        world.jonahChanges(docIds.deck, [{ op: "delete_element", element: "second-text" }]);
        yield* read(agent, index, deck, { slides: [1] });
        assert.include(
          wordsOf(yield* change(agent, index, deck, [onSecond])),
          "Jonah changed it first",
        );
        yield* read(agent, index, deck, { slides: [2] });
        assert.include(
          wordsOf(yield* change(agent, index, deck, [onSecond])),
          "There is no object",
        );
      }),
    ),
  );
});
