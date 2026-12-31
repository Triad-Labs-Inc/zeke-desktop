import { assert, describe, it } from "@effect/vitest";
import { type StudioPermissionMode, studioPermissionModes } from "@zeke/shared";
import { Effect, Fiber } from "effect";
import { afterEach } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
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
  listOf,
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
 * What agents change on Spaces' whiteboards, by the rules of a Space's docs
 * (`StudioSpaceEditing.test.ts`): here what a board has of its own, and that each rule holds.
 */

afterEach(cleanupTempDirs);

type Op = Readonly<Record<string, unknown>>;
const readBoard = (agent: Agent, index: number, whiteboard: string = docIds.ideas) =>
  agent.call(index, "zeke_read_space_whiteboard", { whiteboard });
const draw = (
  agent: Agent,
  index: number,
  boardOps: ReadonlyArray<Op>,
  { whiteboard = docIds.ideas, ...more }: { whiteboard?: string; title?: string } = {},
) => agent.call(index, "zeke_edit_space_whiteboard", { whiteboard, boardOps, ...more });

const rewrite = (text: string): Op => ({ op: "set_text", item: "tour", text });
/** Reads the board, and has its second note say something else. */
const rewriteTour = (agent: Agent, index: number, text = "Show a template") =>
  Effect.gen(function* () {
    const read = yield* readBoard(agent, index);
    assert.isTrue(read.ok, wordsOf(read));
    return yield* draw(agent, index, [rewrite(text)]);
  });

/** A thread that asked the person to allow that, with its turn over. */
const asked = (agent: Agent, text?: string) =>
  Effect.gen(function* () {
    const { chatId, index } = yield* begin(agent, "supervised");
    assert.strictEqual(stateOf(yield* rewriteTour(agent, index, text)), "waiting");
    yield* finish(agent, index, chatId);
    return { chatId, id: (yield* onlyEdit(chatId)).id };
  });

const before = { hello: "Say hello", tour: "Show a tour" };
const after = { hello: "Say hello", tour: "Show a template" };

describe("editing a Space's whiteboard with Full access", () => {
  it.live("edits at once, and goes on from what it made without reading it again", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        yield* readBoard(agent, index);
        const answer = yield* draw(
          agent,
          index,
          [{ op: "add_sticky", id: "mine", text: "Start from a template" }],
          { title: "First day" },
        );
        assert.strictEqual(stateOf(answer), "edited", wordsOf(answer));
        const id = String(field(field(dataOf(answer), "ids"), "mine"));
        assert.deepStrictEqual(listOf(field(dataOf(answer), "changed")), [id]);
        assert.deepStrictEqual(field(dataOf(answer), "whiteboard"), {
          id: docIds.ideas,
          title: "First day",
        });
        assert.deepInclude(yield* onlyEdit(chatId), {
          status: "edited",
          isAsked: false,
          docKind: "whiteboard",
          title: "First day",
          spaceName: "Research",
        });
        assert.deepStrictEqual(world.shown, []);

        const again = yield* draw(agent, index, [{ op: "set_text", item: id, text: "Begin" }], {
          title: "Day one",
        });
        assert.strictEqual(stateOf(again), "edited", wordsOf(again));
        assert.deepStrictEqual(world.notesOn(docIds.ideas), { ...before, [id]: "Begin" });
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
        yield* readBoard(agent, index);
        world.jonahDraws(docIds.ideas, [rewrite("Skip the tour")]);
        const stale = yield* draw(agent, index, [rewrite("Show a template")]);
        assert.isFalse(stale.ok);
        assert.include(wordsOf(stale), "Jonah changed it first");
        assert.include(wordsOf(stale), "zeke_read_space_whiteboard");
        assert.notInclude(wordsOf(stale), "Skip the tour");
        assert.deepInclude(yield* onlyEdit(chatId), {
          status: "changed_first",
          docKind: "whiteboard",
          changedBy: ["Jonah Reyes"],
        });
        // What it did not read of the board stands in nobody's way.
        world.jonahDraws(docIds.ideas, [{ op: "move", items: ["hello"], by: [0, 300] }]);
        assert.strictEqual(stateOf(yield* rewriteTour(agent, index)), "edited");
        assert.deepStrictEqual(world.notesOn(docIds.ideas), after);
      }),
    ),
  );

  it.live("never tells the title a teammate gave the whiteboard since it was read", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { index } = yield* begin(agent);
        yield* readBoard(agent, index);
        world.rename(docIds.ideas, "Layoffs");
        const refused = yield* draw(agent, index, [], { title: "First day" });
        assert.isFalse(refused.ok);
        assert.include(wordsOf(refused), "The title changed since you read it");
        assert.notInclude(JSON.stringify(refused), "Layoffs");
      }),
    ),
  );

  it.live("says someone was first when what it read is gone, but not of what it never read", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        yield* agent.call(index, "zeke_read_space_whiteboard", {
          whiteboard: docIds.ideas,
          itemIds: ["tour"],
        });
        const unread = yield* draw(agent, index, [{ op: "delete", items: ["hello"] }]);
        assert.include(wordsOf(unread), "you have not read hello yet");
        assert.notInclude(wordsOf(unread), "changed it first");
        assert.deepStrictEqual(yield* editsOf(chatId), []);

        world.state.knowsEditors = false;
        world.jonahDraws(docIds.ideas, [{ op: "delete", items: ["tour"] }]);
        const gone = yield* draw(agent, index, [rewrite("Show a template")]);
        assert.include(wordsOf(gone), "Someone changed it first");
        assert.strictEqual((yield* onlyEdit(chatId)).status, "changed_first");
      }),
    ),
  );

  it.live("changes nothing it did not read in this thread, and takes no empty call", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        const unread = yield* draw(agent, index, [{ op: "add_sticky", text: "Hi" }]);
        assert.include(wordsOf(unread), "zeke_read_space_whiteboard first");
        yield* readBoard(agent, index);
        assert.strictEqual(stateOf(yield* draw(agent, index, [])), "invalid_payload");
        assert.deepStrictEqual(world.tries, []);
        assert.deepStrictEqual(yield* editsOf(chatId), []);
      }),
    ),
  );

  it.live("never does the same call twice, and asks the server what became of a lost one", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        yield* readBoard(agent, index);
        const add = () => draw(agent, index, [{ op: "add_sticky", id: "mine", text: "One" }]);
        world.state.next.push("lost");
        assert.strictEqual(stateOf(yield* add()), "outcome_unknown");
        assert.strictEqual((yield* onlyEdit(chatId)).status, "editing");
        // Refused now, though the first try did arrive.
        world.setRole(spaceIds.research, "view");
        world.state.checksFail = true;
        assert.strictEqual(stateOf(yield* add()), "outcome_unknown");
        world.state.checksFail = false;
        assert.strictEqual(stateOf(yield* add()), "edited");
        assert.strictEqual((yield* onlyEdit(chatId)).status, "edited");
        assert.lengthOf(Object.keys(world.notesOn(docIds.ideas)), 3);
        assert.strictEqual(new Set(world.tries.map(({ request }) => request.callId)).size, 1);
      }),
    ),
  );

  it.live("asks until the person agreed that Full access edits their Spaces", () =>
    inApp(
      ({ agent, world }) =>
        Effect.gen(function* () {
          const { index } = yield* begin(agent);
          assert.strictEqual(stateOf(yield* rewriteTour(agent, index)), "waiting");
          assert.deepStrictEqual(world.tries, []);
        }),
      { hasAgreed: false },
    ),
  );
});

describe("editing a whiteboard in the other permission modes", () => {
  it.live.each(asking)("in %s, asks the person in a Space they did not tag", (mode) =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        // Another Space is another matter.
        const prompt = `Look at ${tag("space", spaceIds.launch)}`;
        const { chatId, index } = yield* begin(agent, mode, prompt);
        const answer = yield* rewriteTour(agent, index);
        assert.strictEqual(stateOf(answer), "waiting", wordsOf(answer));
        const saved = yield* onlyEdit(chatId);
        assert.deepInclude(saved, {
          status: "waiting",
          docKind: "whiteboard",
          title: "Onboarding ideas",
          spaceName: "Research",
        });
        assert.deepStrictEqual(yield* waitingIds, [saved.id]);
        yield* waitForEffect(() => Effect.sync(() => world.shown.length > 0));
        assert.deepStrictEqual(world.shown, [
          {
            id: `agent-edit:${saved.id}`,
            title: "Claude Code wants to edit a whiteboard",
            subtitle: "Onboarding ideas",
            text: "Whiteboard in Research",
            target: { kind: "thread", chatId },
          },
        ]);
        assert.deepStrictEqual(world.tries, []);
        assert.deepStrictEqual(world.notesOn(docIds.ideas), before);
      }),
    ),
  );

  it.live.each(asking)(
    "in %s, edits unasked where the person tagged the Space or the board",
    (mode) =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          for (const target of [tag("space", spaceIds.research), tag("doc", docIds.ideas)]) {
            const { chatId, index } = yield* begin(agent, mode, `Fix ${target}`);
            yield* readBoard(agent, index);
            const answer = yield* draw(agent, index, [rewrite(`By ${chatId}`)]);
            assert.strictEqual(stateOf(answer), "edited", wordsOf(answer));
            assert.strictEqual(world.notesOn(docIds.ideas)["tour"], `By ${chatId}`);
          }
          assert.deepStrictEqual(world.shown, []);
        }),
      ),
  );

  it.live("asks for a tagged board that went to a Space the person did not tag", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const prompt = `Fix ${tag("doc", docIds.ideas)}`;
        const { index } = yield* begin(agent, "supervised", prompt);
        world.moveTo(docIds.ideas, spaceIds.launch);
        assert.strictEqual(stateOf(yield* rewriteTour(agent, index)), "waiting");
        assert.deepStrictEqual(world.tries, []);
      }),
    ),
  );

  it.live("asks for nothing that can't be made", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent, "supervised");
        yield* readBoard(agent, index);
        const wrong = yield* draw(agent, index, [{ op: "fly" }]);
        assert.strictEqual(stateOf(wrong), "invalid_payload");
        const same = yield* draw(agent, index, [rewrite("Show a tour")]);
        assert.strictEqual(stateOf(same), "edited");
        assert.include(JSON.stringify(dataOf(same)), "looked like this already");
        assert.deepStrictEqual(yield* editsOf(chatId), []);

        world.jonahDraws(docIds.ideas, [rewrite("Skip the tour")]);
        const stale = yield* draw(agent, index, [rewrite("Show a template")]);
        assert.include(wordsOf(stale), "changed it first");
        assert.strictEqual((yield* onlyEdit(chatId)).status, "changed_first");
        assert.deepStrictEqual(yield* waitingIds, []);
      }),
    ),
  );
});

describe("what the person answers about a whiteboard", () => {
  it.live("on Allow, edits it as a run of its own and tells the agent", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { id } = yield* asked(agent);
        const answer = yield* press(id, "allow");
        assert.strictEqual(answer.ok && answer.data.edit.status, "edited");
        assert.deepStrictEqual(world.notesOn(docIds.ideas), after);
        assert.include(world.tries[0]?.request.runKey, id);
        assert.include(
          yield* nextPrompt(agent, 1),
          "allowed your change to the whiteboard “Onboarding ideas”",
        );
      }),
    ),
  );

  it.live("on Decline, leaves it and tells the agent", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { id } = yield* asked(agent);
        const answer = yield* press(id, "decline");
        assert.strictEqual(answer.ok && answer.data.edit.status, "declined");
        assert.include(yield* nextPrompt(agent, 1), "declined your change to the whiteboard");
        assert.deepStrictEqual(world.tries, []);
      }),
    ),
  );

  it.live("keeps what a teammate did while it waited", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { id } = yield* asked(agent);
        world.jonahDraws(docIds.ideas, [rewrite("Skip the tour")]);
        const answer = yield* press(id, "allow");
        assert.deepInclude(answer.ok ? answer.data.edit : {}, {
          status: "changed_first",
          changedBy: ["Jonah Reyes"],
        });
        assert.strictEqual(world.notesOn(docIds.ideas)["tour"], "Skip the tour");
      }),
    ),
  );

  it.live("asks once more when the board moves just as they press Allow", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, id } = yield* asked(agent);
        const { promise, resolve } = Promise.withResolvers<void>();
        world.state.hold = promise;
        const pressing = yield* Effect.forkChild(press(id, "allow"));
        yield* waitForEffect(() => Effect.sync(() => world.tries.length === 1));
        world.moveTo(docIds.ideas, spaceIds.launch);
        resolve();
        const moved = yield* Fiber.join(pressing);
        assert.include(moved.ok ? "" : moved.message, "This whiteboard is in Launch now");
        assert.deepStrictEqual(world.notesOn(docIds.ideas), before);
        assert.deepInclude(yield* onlyEdit(chatId), {
          status: "waiting",
          spaceName: "Launch",
          isUnsure: false,
        });
        assert.isTrue((yield* press(id, "allow")).ok);
        assert.deepStrictEqual(world.notesOn(docIds.ideas), after);
      }),
    ),
  );

  it.live("never edits twice, nor calls declined what an earlier press did", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, id } = yield* asked(agent);
        world.state.next.push("lost");
        assert.isFalse((yield* press(id, "allow")).ok);
        assert.deepInclude(yield* onlyEdit(chatId), { status: "waiting", isUnsure: true });
        world.state.checksFail = true;
        assert.isFalse((yield* press(id, "decline")).ok);
        world.state.checksFail = false;
        const answer = yield* press(id, "decline");
        assert.strictEqual(answer.ok && answer.data.edit.status, "edited");

        const never = yield* asked(agent, "Show nothing");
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
        const { chatId, id } = yield* asked(agent);
        world.state.isBoardSupported = false;
        assert.isFalse((yield* press(id, "allow")).ok);
        assert.strictEqual((yield* onlyEdit(chatId)).status, "waiting");
        world.state.isBoardSupported = true;
        world.setRole(spaceIds.research, "view");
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
          const { chatId, id } = yield* asked(agent);
          yield* close(chatId);
          assert.isFalse((yield* press(id, "allow")).ok);
        }
        assert.deepStrictEqual(world.tries, []);
        assert.deepStrictEqual(world.notesOn(docIds.ideas), before);
      }),
    ),
  );
});

describe("what is refused of a whiteboard in every permission mode", () => {
  const modes: ReadonlyArray<StudioPermissionMode> = studioPermissionModes;
  const prompt = `Fix ${tag("space", spaceIds.research)}`;

  it.live.each(modes)("in %s, a thread inside another one, and one that only reads", (mode) =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const parentChatId = yield* makeChat();
        for (const more of [{}, { access: "read_only" }] as const) {
          const chatId = yield* makeChat({ parentChatId, ...more });
          const index = yield* say(agent, chatId, prompt, mode);
          assert.strictEqual(stateOf(yield* rewriteTour(agent, index)), "not_allowed");
          assert.deepStrictEqual(yield* editsOf(chatId), []);
        }
        assert.deepStrictEqual(world.tries, []);
        assert.deepStrictEqual(world.shown, []);
      }),
    ),
  );

  it.live("a turn another thread's message started", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent, "full_access", prompt);
        yield* finish(agent, index, chatId);
        yield* (yield* Studio).mailbox.send(scopeA, {
          fromChatId: yield* makeChat(),
          toChatId: chatId,
          kind: "message",
          body: "Now change the board",
        });
        yield* nextPrompt(agent, 1);
        assert.strictEqual(stateOf(yield* rewriteTour(agent, 1)), "not_allowed");
        assert.deepStrictEqual(world.tries, []);
      }),
    ),
  );

  it.live.each(modes)("in %s, a server that only records what agents change in docs", (mode) =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        world.state.isBoardSupported = false;
        const { chatId, index } = yield* begin(agent, mode, prompt);
        const refused = yield* rewriteTour(agent, index);
        assert.strictEqual(stateOf(refused), "not_allowed");
        assert.include(wordsOf(refused), "can't record");
        assert.deepStrictEqual(yield* editsOf(chatId), []);
        assert.deepStrictEqual(world.tries, []);
      }),
    ),
  );

  it.live.each(["view", "comment"] as const)("a Space where the person may only %s", (role) =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        world.setRole(spaceIds.research, role);
        const { chatId, index } = yield* begin(agent, "full_access", prompt);
        assert.strictEqual(stateOf(yield* rewriteTour(agent, index)), "not_allowed");
        assert.deepInclude(yield* onlyEdit(chatId), {
          status: "view_only",
          docKind: "whiteboard",
          title: "Onboarding ideas",
          failure: `You can only ${role} ${role === "view" ? "" : "in "}this Space`,
        });
        assert.deepStrictEqual(world.tries, []);
      }),
    ),
  );

  it.live("a doc someone else shared, another kind, and one that never was", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        const change = (whiteboard: string) =>
          draw(agent, index, [{ op: "add_sticky", text: "Hi" }], { whiteboard });
        const unknown = yield* change("00000000-0000-4000-8000-000000009999");
        assert.strictEqual(stateOf(unknown), "not_found");
        assert.deepStrictEqual(yield* change(docIds.shared), unknown);
        for (const [other, says] of [
          [docIds.plan, "zeke_edit_space_doc changes a doc"],
          [docIds.deck, "zeke_edit_space_slides changes a deck"],
          [docIds.budget, "zeke_edit_space_sheets changes a workbook"],
        ] as const) {
          const refused = yield* change(other);
          assert.strictEqual(stateOf(refused), "not_allowed");
          assert.include(wordsOf(refused), says);
        }
        assert.deepStrictEqual(yield* editsOf(chatId), []);
        assert.deepStrictEqual(world.tries, []);
      }),
    ),
  );

  it.live("a Space the person lost, which they are told of when they tagged it", () =>
    inApp(({ agent, world }: { readonly agent: Agent; readonly world: SpaceWorld }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent, "supervised", prompt);
        yield* readBoard(agent, index);
        world.setRole(spaceIds.research, null);
        assert.strictEqual(
          stateOf(yield* draw(agent, index, [rewrite("Show a template")])),
          "not_found",
        );
        assert.deepInclude(yield* onlyEdit(chatId), { status: "no_access", docId: null });
        const saved = yield* (yield* StudioStore).listSpaceEdits(scopeA, chatId);
        assert.lengthOf(saved, 1);
        assert.deepStrictEqual(world.tries, []);
      }),
    ),
  );
});
