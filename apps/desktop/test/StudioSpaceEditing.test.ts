import { assert, describe, it } from "@effect/vitest";
import { studioPermissionModes, zekeMaxSpaceEditsPerRun } from "@zeke/shared";
import { Effect, Fiber } from "effect";
import { afterEach } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeStudioIpcHandlers } from "../src/main/studio/studioIpcHandlers.ts";
import { StudioIpcChannel } from "../src/studioIpc.ts";
import type { Agent } from "./studioQuestionTestHelpers.ts";
import { cleanupTempDirs, makeTempDir, waitForEffect } from "./studioRunnerTestHelpers.ts";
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
  startTurn,
  stateOf,
  tag,
  waitingIds,
  wordsOf,
} from "./studioSpaceEditingHelpers.ts";
import { docIds, makeSpaceWorld, spaceIds, type SpaceWorld } from "./studioSpaceWorld.ts";

/**
 * What agents change in docs of Spaces and Personal, and when the person is asked first: through the whole of
 * Main, with a real store, `makeAgent`'s agents and docs in memory.
 */

afterEach(cleanupTempDirs);

/** Reads a doc and gives the ID of the block that starts with `start`. */
const read = (agent: Agent, index: number, doc: string, start: string) =>
  Effect.gen(function* () {
    const answer = yield* agent.call(index, "zeke_read_space_doc", { doc });
    const found = listOf(field(dataOf(answer), "blocks")).find((block) =>
      String(field(block, "markdown")).startsWith(start),
    );
    assert.isDefined(found, JSON.stringify(answer));
    return String(field(found, "id"));
  });
const edit = (agent: Agent, index: number, block: string, markdown: string, doc = docIds.plan) =>
  agent.call(index, "zeke_edit_space_doc", {
    doc,
    ops: [{ op: "replace_blocks", blocks: [block], markdown }],
  });
/** Reads the plan and puts Friday in its first line. */
const toFriday = (agent: Agent, index: number) =>
  Effect.gen(function* () {
    const block = yield* read(agent, index, docIds.plan, "Ship on");
    return yield* edit(agent, index, block, "Ship on Friday.");
  });

/** A thread that asked the person to allow Friday, with its turn over. */
const asked = (agent: Agent) =>
  Effect.gen(function* () {
    const { chatId, index } = yield* begin(agent, "supervised");
    assert.strictEqual(stateOf(yield* toFriday(agent, index)), "waiting");
    yield* finish(agent, index, chatId);
    return { chatId, id: (yield* onlyEdit(chatId)).id };
  });

const before = "Ship on Monday.\n\nTell the team.\n\nCelebrate.";
const after = "Ship on Friday.\n\nTell the team.\n\nCelebrate.";

describe("editing a Space's doc with Full access", () => {
  it.live("edits at once, as one run of the turn, and goes on from what it wrote", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        const answer = yield* toFriday(agent, index);
        assert.strictEqual(stateOf(answer), "edited", JSON.stringify(answer));
        assert.strictEqual(world.textOf(docIds.plan), after);
        assert.deepInclude(yield* onlyEdit(chatId), {
          status: "edited",
          isAsked: false,
          title: "Launch plan",
          spaceName: "Launch",
          agent: "Claude Code",
        });
        assert.deepStrictEqual(yield* waitingIds, []);
        assert.deepStrictEqual(world.shown, []);

        const written = listOf(field(dataOf(answer), "changed"))[0];
        const again = yield* edit(agent, index, String(field(written, "id")), "Ship on Sunday.");
        assert.strictEqual(stateOf(again), "edited", wordsOf(again));
        const [first, second] = world.tries.map(({ request }) => request);
        assert.strictEqual(first?.runKey, agent.inputs[index]?.runId);
        assert.strictEqual(second?.runKey, first?.runKey);
        assert.notStrictEqual(second?.callId, first?.callId);
        assert.isDefined(first?.seen.stateVector);
      }),
    ),
  );

  it.live("never does the same call twice, whether it was answered or not", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        const block = yield* read(agent, index, docIds.plan, "Ship on");
        world.state.next.push("lost");
        const lost = yield* edit(agent, index, block, "Ship on Friday.");
        assert.strictEqual(stateOf(lost), "outcome_unknown");
        assert.strictEqual((yield* onlyEdit(chatId)).status, "editing");
        const retried = yield* edit(agent, index, block, "Ship on Friday.");
        assert.strictEqual(stateOf(retried), "edited");
        assert.strictEqual(world.tries[0]?.request.callId, world.tries[1]?.request.callId);
        yield* waitForEffect(() =>
          onlyEdit(chatId).pipe(Effect.map(({ status }) => status === "edited")),
        );
        assert.strictEqual(stateOf(yield* edit(agent, index, block, "Ship on Friday.")), "edited");
        assert.lengthOf(world.tries, 2);
        assert.strictEqual(world.textOf(docIds.plan), after);
      }),
    ),
  );

  it.live("does not call a change unmade when its first try may have arrived", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        const block = yield* read(agent, index, docIds.plan, "Ship on");
        world.state.next.push("lost");
        yield* edit(agent, index, block, "Ship on Friday.");
        world.setRole(spaceIds.launch, "view");
        world.state.checksFail = true;
        const refused = yield* edit(agent, index, block, "Ship on Friday.");
        assert.strictEqual(stateOf(refused), "outcome_unknown");
        assert.include(wordsOf(refused), "Don't send it again");
        assert.strictEqual((yield* onlyEdit(chatId)).status, "editing");

        // Once the server can say, it is known for what it was.
        world.state.checksFail = false;
        const told = yield* edit(agent, index, block, "Ship on Friday.");
        assert.strictEqual(stateOf(told), "edited", wordsOf(told));
        assert.strictEqual((yield* onlyEdit(chatId)).status, "edited");
        assert.strictEqual(world.textOf(docIds.plan), after);
      }),
    ),
  );

  it.live("says a change was not made once the server knows that no try of it arrived", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        const block = yield* read(agent, index, docIds.plan, "Ship on");
        yield* edit(agent, index, yield* read(agent, index, docIds.plan, "Tell"), "Tell all.");
        world.state.next.push(failed("unknown"));
        yield* edit(agent, index, block, "Ship on Friday.");
        world.setRole(spaceIds.launch, "view");
        // The turn's other change did arrive: that says nothing of this one.
        const refused = yield* edit(agent, index, block, "Ship on Friday.");
        assert.strictEqual(stateOf(refused), "not_allowed");
        assert.deepStrictEqual(
          (yield* editsOf(chatId)).map(({ status }) => status),
          ["edited", "view_only"],
        );
      }),
    ),
  );

  it.live("never tells the title a teammate gave the doc since it was read", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { index } = yield* begin(agent);
        yield* read(agent, index, docIds.plan, "Ship on");
        world.rename(docIds.plan, "Layoffs");
        const refused = yield* agent.call(index, "zeke_edit_space_doc", {
          doc: docIds.plan,
          ops: [{ op: "set_title", title: "Launch" }],
        });
        assert.isFalse(refused.ok);
        assert.include(wordsOf(refused), "The title changed since you read it");
        assert.notInclude(JSON.stringify(refused), "Layoffs");
      }),
    ),
  );

  it.live("keeps a teammate's words, names them, and tries again once it read them", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        const block = yield* read(agent, index, docIds.plan, "Ship on");
        world.jonahEdits(docIds.plan, "Ship on", "Ship on Tuesday.");
        const stale = yield* edit(agent, index, block, "Ship on Friday.");
        assert.isFalse(stale.ok);
        assert.include(wordsOf(stale), "Jonah changed it first");
        assert.include(world.textOf(docIds.plan), "Ship on Tuesday.");
        assert.deepInclude(yield* onlyEdit(chatId), {
          status: "changed_first",
          changedBy: ["Jonah Reyes"],
        });

        world.state.knowsEditors = false;
        world.jonahEdits(docIds.plan, "Tell", "Tell nobody.");
        const second = yield* agent.call(index, "zeke_edit_space_doc", {
          doc: docIds.plan,
          ops: [{ op: "delete_blocks", blocks: [block] }],
        });
        assert.include(wordsOf(second), "Someone changed it first");

        assert.strictEqual(stateOf(yield* toFriday(agent, index)), "edited");
        assert.strictEqual(
          world.textOf(docIds.plan),
          "Ship on Friday.\n\nTell nobody.\n\nCelebrate.",
        );
      }),
    ),
  );

  it.live("changes nothing it did not read in this thread", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const first = yield* begin(agent);
        const block = yield* read(agent, first.index, docIds.plan, "Ship on");
        const second = yield* begin(agent);
        const refused = yield* edit(agent, second.index, block, "Ship on Friday.");
        assert.strictEqual(stateOf(refused), "invalid_payload");
        assert.include(wordsOf(refused), "zeke_read_space_doc first");
        assert.deepStrictEqual(world.tries, []);
        assert.deepStrictEqual(yield* editsOf(second.chatId), []);
      }),
    ),
  );

  it.live("stops at the most changes of a turn", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        const insert = (n: number) =>
          agent.call(index, "zeke_edit_space_doc", {
            doc: docIds.notes,
            ops: [{ op: "insert_blocks", after: null, markdown: `Line ${n}` }],
          });
        yield* read(agent, index, docIds.notes, "Nothing");
        for (let n = 0; n < zekeMaxSpaceEditsPerRun; n += 1) {
          assert.strictEqual(stateOf(yield* insert(n)), "edited");
        }
        assert.strictEqual(stateOf(yield* insert(-1)), "limit_exceeded");
        assert.lengthOf(world.tries, zekeMaxSpaceEditsPerRun);
        assert.lengthOf(yield* editsOf(chatId), zekeMaxSpaceEditsPerRun);
      }),
    ),
  );

  it.live("asks in a thread that had Full access before the person agreed that it edits", () => {
    const dirs = { storageRoot: makeTempDir(), studioRoot: makeTempDir() };
    const world = makeSpaceWorld();
    return Effect.gen(function* () {
      const chatId = yield* inApp(
        ({ agent }) =>
          Effect.gen(function* () {
            const first = yield* begin(agent);
            // Agreeing that it sends messages is another thing.
            yield* (yield* Studio).updateSettings({ fullAccessMaySend: true });
            assert.strictEqual(stateOf(yield* toFriday(agent, first.index)), "waiting");
            assert.strictEqual(world.textOf(docIds.plan), before);
            yield* finish(agent, first.index, first.chatId);
            return first.chatId;
          }),
        { ...dirs, world, hasAgreed: false },
      );
      yield* inApp(
        ({ agent }) =>
          Effect.gen(function* () {
            const index = yield* say(agent, chatId, "Go on");
            assert.strictEqual(stateOf(yield* toFriday(agent, index)), "edited");
          }),
        { ...dirs, world },
      );
    });
  });
});

describe("editing in the other permission modes", () => {
  it.live.each(asking)("in %s, saves the change for the person and ends the turn", (mode) =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent, mode);
        const answer = yield* toFriday(agent, index);
        assert.strictEqual(stateOf(answer), "waiting", JSON.stringify(answer));
        assert.deepStrictEqual(world.tries, []);
        const saved = yield* onlyEdit(chatId);
        assert.deepInclude(saved, {
          status: "waiting",
          isAsked: true,
          title: "Launch plan",
          spaceName: "Launch",
        });
        assert.deepStrictEqual(yield* waitingIds, [saved.id]);
        yield* waitForEffect(() => Effect.sync(() => world.shown.length > 0));
        assert.deepStrictEqual(world.shown, [
          {
            id: `agent-edit:${saved.id}`,
            title: "Claude Code wants to edit a doc",
            subtitle: "Launch plan",
            text: "Doc in Launch",
            target: { kind: "thread", chatId },
          },
        ]);
        // The same call again asks nothing twice.
        assert.strictEqual(stateOf(yield* toFriday(agent, index)), "waiting");
        assert.lengthOf(world.shown, 1);
      }),
    ),
  );

  it.live.each(asking)(
    "in %s, edits unasked in a Space the person tagged, and in no other",
    (mode) =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          for (const target of [tag("space", spaceIds.launch), tag("doc", docIds.board)]) {
            const { chatId, index } = yield* begin(agent, mode, `Fix it in ${target}`);
            const block = yield* read(agent, index, docIds.notes, "");
            assert.strictEqual(
              stateOf(yield* edit(agent, index, block, `By ${chatId}`, docIds.notes)),
              "edited",
            );
            const other = yield* read(agent, index, docIds.findings, "People");
            assert.strictEqual(
              stateOf(yield* edit(agent, index, other, "No.", docIds.findings)),
              "waiting",
            );
          }
          assert.strictEqual(world.textOf(docIds.findings), "People like it.");
          assert.lengthOf(world.tries, 2);
        }),
      ),
  );

  it.live("asks in the Space a tagged doc was moved to, for it and for every other doc there", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const moveTo = (spaceId: string) =>
          world.docs.set(docIds.plan, { ...world.docs.get(docIds.plan)!, spaceId });
        const prompt = `Fix ${tag("doc", docIds.plan)}`;
        const { chatId, index } = yield* begin(agent, "supervised", prompt);
        moveTo(spaceIds.research);
        assert.strictEqual(stateOf(yield* toFriday(agent, index)), "waiting");
        const findings = yield* read(agent, index, docIds.findings, "People");
        assert.strictEqual(
          stateOf(yield* edit(agent, index, findings, "No.", docIds.findings)),
          "waiting",
        );
        assert.deepStrictEqual(world.tries, []);
        // The Space it was in stays open: that is the one they meant.
        const notes = yield* read(agent, index, docIds.notes, "Nothing");
        assert.strictEqual(
          stateOf(yield* edit(agent, index, notes, "Soon.", docIds.notes)),
          "edited",
        );
        yield* finish(agent, index, chatId);

        // Nor is it looked up anew in a later turn, or when the person has the same words retried.
        const next = yield* say(agent, chatId, "Go on", "supervised");
        const again = yield* read(agent, next, docIds.findings, "People");
        assert.strictEqual(
          stateOf(yield* edit(agent, next, again, "Nobody.", docIds.findings)),
          "waiting",
        );
        yield* finish(agent, next, chatId);

        // Tagging it where it is now is their word for that Space.
        const here = yield* say(agent, chatId, prompt, "supervised");
        const now = yield* read(agent, here, docIds.findings, "People");
        assert.strictEqual(
          stateOf(yield* edit(agent, here, now, "Some.", docIds.findings)),
          "edited",
        );
      }),
    ),
  );

  it.live("does not open where a tagged doc went when the same words are retried", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const prompt = `Fix ${tag("doc", docIds.plan)}`;
        const { chatId, index } = yield* begin(agent, "supervised", prompt);
        agent.inputs[index]!.emitter.emitTerminal({ status: "interrupted", errorCode: "x" });
        const store = yield* StudioStore;
        yield* waitForEffect(() =>
          store
            .listRuns(scopeA, chatId)
            .pipe(Effect.map((runs) => runs.at(-1)?.status === "interrupted")),
        );
        world.docs.set(docIds.plan, {
          ...world.docs.get(docIds.plan)!,
          spaceId: spaceIds.research,
        });
        const retried = yield* (yield* Studio).recoverRun({
          chatId,
          runId: agent.inputs[index]!.runId,
          clientRequestId: crypto.randomUUID(),
          mode: "retry",
        });
        assert.isTrue(retried.ok, JSON.stringify(retried));
        yield* waitForEffect(() => Effect.sync(() => agent.inputs.length > index + 1));
        assert.strictEqual(stateOf(yield* toFriday(agent, index + 1)), "waiting");
        assert.deepStrictEqual(world.tries, []);
      }),
    ),
  );

  it.live("changes nothing in the Space a doc was moved to while the change was on its way", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const prompt = `Fix ${tag("space", spaceIds.launch)}`;
        const { chatId, index } = yield* begin(agent, "supervised", prompt);
        const block = yield* read(agent, index, docIds.plan, "Ship on");
        const { promise, resolve } = Promise.withResolvers<void>();
        world.state.hold = promise;
        const editing = yield* Effect.forkChild(edit(agent, index, block, "Ship on Friday."));
        yield* waitForEffect(() => Effect.sync(() => world.tries.length === 1));
        world.moveTo(docIds.plan, spaceIds.research);
        resolve();
        const refused = yield* Fiber.join(editing);
        assert.strictEqual(stateOf(refused), "not_allowed");
        assert.include(wordsOf(refused), "moved to another place");
        assert.strictEqual(world.tries[0]?.request.spaceId, spaceIds.launch);
        assert.strictEqual(world.textOf(docIds.plan), before);
        assert.deepInclude(yield* onlyEdit(chatId), {
          status: "failed",
          failure: "It is in another place now",
        });

        // Sent again, it is a question about the Space the doc is in now.
        assert.strictEqual(stateOf(yield* edit(agent, index, block, "Ship on Friday.")), "waiting");
        assert.deepInclude(yield* onlyEdit(chatId), { status: "waiting", spaceName: "Research" });
        assert.strictEqual(world.textOf(docIds.plan), before);
      }),
    ),
  );

  it.live("says a change was made when the doc was moved after it", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const prompt = `Fix ${tag("space", spaceIds.launch)}`;
        const { chatId, index } = yield* begin(agent, "supervised", prompt);
        const block = yield* read(agent, index, docIds.plan, "Ship on");
        world.state.next.push("lost");
        yield* edit(agent, index, block, "Ship on Friday.");
        world.moveTo(docIds.plan, spaceIds.research);
        world.state.next.push(failed("place_changed"));
        assert.strictEqual(stateOf(yield* edit(agent, index, block, "Ship on Friday.")), "edited");
        assert.strictEqual((yield* onlyEdit(chatId)).status, "edited");
      }),
    ),
  );

  it.live("counts only what the person typed there, in a message that began a turn", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const launch = tag("space", spaceIds.launch);
        const quoted = yield* begin(agent, "supervised", `Look\n> ${launch}`);
        assert.strictEqual(stateOf(yield* toFriday(agent, quoted.index)), "waiting");

        const queued = yield* begin(agent, "supervised");
        yield* startTurn(queued.chatId, `And then ${launch}`, "supervised");
        assert.strictEqual(stateOf(yield* toFriday(agent, queued.index)), "waiting");

        // One that began counts in the turns after it.
        const later = yield* begin(agent, "supervised", `Read ${launch}`);
        yield* finish(agent, later.index, later.chatId);
        const next = yield* say(agent, later.chatId, "Now fix it", "supervised");
        assert.strictEqual(stateOf(yield* toFriday(agent, next)), "edited");
        assert.lengthOf(world.tries, 1);
      }),
    ),
  );

  it.live("edits once the person allows it, and tells the agent in its next turn", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, id } = yield* asked(agent);
        const answer = yield* press(id, "allow");
        assert.strictEqual(answer.ok && answer.data.edit.status, "edited");
        assert.strictEqual(world.textOf(docIds.plan), after);
        assert.include(yield* nextPrompt(agent, 1), "allowed your change to the doc “Launch plan”");
        assert.deepStrictEqual(yield* waitingIds, []);
        // Of its own, so that it can be undone by itself.
        assert.include(world.tries[0]?.request.runKey, id);
        assert.isFalse((yield* press(id, "allow")).ok);
        assert.lengthOf(world.tries, 1);

        // Allowing one opens nothing for the next.
        const block = yield* read(agent, 1, docIds.plan, "Celebrate");
        assert.strictEqual(stateOf(yield* edit(agent, 1, block, "Rest.")), "waiting");
        assert.lengthOf(yield* editsOf(chatId), 2);
      }),
    ),
  );

  it.live("edits nothing the person declined, and tells the agent", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, id } = yield* asked(agent);
        const answer = yield* press(id, "decline");
        assert.strictEqual(answer.ok && answer.data.edit.status, "declined");
        assert.include(yield* nextPrompt(agent, 1), "declined your change");
        assert.strictEqual((yield* onlyEdit(chatId)).status, "declined");
        assert.deepStrictEqual(world.tries, []);
        assert.strictEqual(world.textOf(docIds.plan), before);
      }),
    ),
  );

  it.live("asks for nothing that can't be made", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent, "supervised");
        const block = yield* read(agent, index, docIds.plan, "Ship on");
        assert.strictEqual(stateOf(yield* edit(agent, index, "nowhere", "Hi")), "not_found");
        assert.strictEqual(
          stateOf(yield* edit(agent, index, block, "Ship on Monday.")),
          "edited",
          "it says so already",
        );
        assert.deepStrictEqual(yield* editsOf(chatId), []);

        world.jonahEdits(docIds.plan, "Ship on", "Ship on Tuesday.");
        const stale = yield* edit(agent, index, block, "Ship on Friday.");
        assert.include(wordsOf(stale), "changed it first");
        assert.strictEqual((yield* onlyEdit(chatId)).status, "changed_first");
        assert.deepStrictEqual(yield* waitingIds, []);
        assert.deepStrictEqual(world.shown, []);
      }),
    ),
  );
});

describe("checking again when the person presses Allow", () => {
  it.live("keeps what a teammate wrote while it waited", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { id } = yield* asked(agent);
        world.jonahEdits(docIds.plan, "Ship on", "Ship on Tuesday.");
        const answer = yield* press(id, "allow");
        assert.deepInclude(answer.ok ? answer.data.edit : {}, {
          status: "changed_first",
          changedBy: ["Jonah Reyes"],
        });
        assert.include(world.textOf(docIds.plan), "Ship on Tuesday.");
        const prompt = yield* nextPrompt(agent, 1);
        assert.include(prompt, "nothing was changed: Jonah changed it first.");
      }),
    ),
  );

  for (const [how, change, status] of [
    [
      "may only view it",
      (world: SpaceWorld) => world.setRole(spaceIds.launch, "view"),
      "view_only",
    ],
    ["left the Space", (world: SpaceWorld) => world.setRole(spaceIds.launch, null), "failed"],
    [
      "has it only as one its owner took into their own Personal and shared",
      (world: SpaceWorld) => {
        const plan = world.docs.get(docIds.plan)!;
        world.docs.set(docIds.plan, { ...plan, spaceId: null, isJonahs: true });
      },
      "failed",
    ],
  ] as const) {
    it.live(`changes nothing once the person ${how}`, () =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const { id } = yield* asked(agent);
          change(world);
          const answer = yield* press(id, "allow");
          assert.strictEqual(answer.ok && answer.data.edit.status, status);
          assert.deepStrictEqual(world.tries, []);
          assert.include(yield* nextPrompt(agent, 1), "but nothing was changed");
        }),
      ),
    );
  }

  it.live("asks once more when the doc moved to another Space", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, id } = yield* asked(agent);
        const plan = world.docs.get(docIds.plan)!;
        world.docs.set(docIds.plan, { ...plan, spaceId: spaceIds.research });
        const moved = yield* press(id, "allow");
        assert.include(moved.ok ? "" : moved.message, "in Research now");
        assert.deepStrictEqual(world.tries, []);
        assert.deepInclude(yield* onlyEdit(chatId), { status: "waiting", spaceName: "Research" });
        assert.isTrue((yield* press(id, "allow")).ok);
        assert.strictEqual(world.textOf(docIds.plan), after);
      }),
    ),
  );

  it.live("asks once more when it moves just as they press Allow", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, id } = yield* asked(agent);
        const { promise, resolve } = Promise.withResolvers<void>();
        world.state.hold = promise;
        const pressing = yield* Effect.forkChild(press(id, "allow"));
        yield* waitForEffect(() => Effect.sync(() => world.tries.length === 1));
        world.moveTo(docIds.plan, spaceIds.research);
        resolve();
        const moved = yield* Fiber.join(pressing);
        assert.include(moved.ok ? "" : moved.message, "in Research now");
        assert.strictEqual(world.textOf(docIds.plan), before);
        assert.deepInclude(yield* onlyEdit(chatId), {
          status: "waiting",
          spaceName: "Research",
          isUnsure: false,
        });
        assert.isTrue((yield* press(id, "allow")).ok);
        assert.deepStrictEqual(
          world.tries.map(({ request }) => request.spaceId),
          [spaceIds.launch, spaceIds.research],
        );
        assert.strictEqual(world.textOf(docIds.plan), after);
      }),
    ),
  );

  it.live("keeps waiting while nobody can be asked", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, id } = yield* asked(agent);
        for (const [reason, error] of [
          ["unreachable", "invalid_state"],
          ["signed_out", "not_signed_in"],
        ] as const) {
          world.state.readsFail = reason;
          const answer = yield* press(id, "allow");
          assert.strictEqual(answer.ok ? "" : answer.error, error);
          assert.deepStrictEqual(yield* waitingIds, [id]);
        }
        world.state.readsFail = undefined;
        world.state.next.push(failed("signed_out"));
        assert.isFalse((yield* press(id, "allow")).ok);
        assert.deepInclude(yield* onlyEdit(chatId), { status: "waiting", isUnsure: false });
        assert.isTrue((yield* press(id, "allow")).ok);
      }),
    ),
  );

  it.live("never edits twice, nor calls declined what an earlier press did", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const twice = yield* asked(agent);
        world.state.next.push("lost");
        assert.isFalse((yield* press(twice.id, "allow")).ok);
        assert.deepInclude(yield* onlyEdit(twice.chatId), { status: "waiting", isUnsure: true });
        assert.isTrue((yield* press(twice.id, "allow")).ok);
        assert.strictEqual(world.tries[0]?.request.callId, world.tries[1]?.request.callId);
        assert.strictEqual(world.textOf(docIds.plan), after);
        yield* nextPrompt(agent, 1);

        const { chatId, index } = yield* begin(agent, "supervised");
        const block = yield* read(agent, index, docIds.plan, "Celebrate");
        yield* edit(agent, index, block, "Rest.");
        const { id } = yield* onlyEdit(chatId);
        world.state.next.push("lost");
        yield* press(id, "allow");
        world.state.checksFail = true;
        assert.isFalse((yield* press(id, "decline")).ok);
        assert.strictEqual((yield* onlyEdit(chatId)).status, "waiting");
        world.state.checksFail = false;
        const answer = yield* press(id, "decline");
        assert.strictEqual(answer.ok && answer.data.edit.status, "edited");
      }),
    ),
  );

  it.live("says it was declined when an earlier press never arrived", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { id } = yield* asked(agent);
        world.state.next.push(failed("unknown"));
        assert.isFalse((yield* press(id, "allow")).ok);
        const answer = yield* press(id, "decline");
        assert.strictEqual(answer.ok && answer.data.edit.status, "declined");
        assert.strictEqual(world.textOf(docIds.plan), before);
      }),
    ),
  );

  it.live("takes one press at a time", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { id } = yield* asked(agent);
        const { promise, resolve } = Promise.withResolvers<void>();
        world.state.hold = promise;
        const [first, second] = yield* Effect.all(
          [
            press(id, "allow"),
            Effect.gen(function* () {
              yield* waitForEffect(() => Effect.sync(() => world.tries.length === 1));
              const answer = yield* press(id, "decline");
              resolve();
              return answer;
            }),
          ],
          { concurrency: 2 },
        );
        assert.isTrue(first.ok);
        assert.isFalse(second.ok);
      }),
    ),
  );
});

describe("closing a change that waits", () => {
  type Close = (chatId: string, agent: Agent) => Effect.Effect<unknown, unknown, Services>;
  const closers: ReadonlyArray<Close> = [
    (chatId) =>
      Effect.flatMap(Studio, (studio) => studio.stopThread({ chatId, expectedScope: scopeA })),
    (chatId, agent) => say(agent, chatId, "Never mind", "supervised"),
    (chatId) => Effect.flatMap(Studio, (studio) => studio.archiveChat(chatId, scopeA)),
    (chatId) => Effect.flatMap(Studio, (studio) => studio.deleteChat(chatId, scopeA)),
  ];

  it.live("can't be allowed any more after Stop, going on, settling, deleting or signing out", () =>
    inApp(({ agent, world, signOut }) =>
      Effect.gen(function* () {
        for (const close of [...closers, () => signOut]) {
          const { id } = yield* asked(agent);
          yield* close((yield* (yield* StudioStore).getSpaceEdit(scopeA, id))!.chatId, agent);
          assert.isFalse((yield* press(id, "allow")).ok);
          assert.isFalse((yield* press(id, "decline")).ok);
        }
        assert.deepStrictEqual(world.tries, []);
      }),
    ),
  );

  it.live("changes nothing when it closes while Zeke still looks where the doc is", () =>
    inApp(({ agent, world, signOut }) =>
      Effect.gen(function* () {
        const services = yield* Effect.context<Services>();
        for (const close of [...closers, () => signOut]) {
          const { chatId, id } = yield* asked(agent);
          let hasClosed = false;
          world.state.onSpaces = Effect.suspend(() => {
            world.state.onSpaces = undefined;
            hasClosed = true;
            return close(chatId, agent).pipe(Effect.provide(services), Effect.orDie, Effect.asVoid);
          });
          // Were closing to wait for the press, neither would end for long.
          const answer = yield* press(id, "allow").pipe(Effect.timeout(5_000));
          assert.isFalse(answer.ok);
          assert.isTrue(hasClosed);
        }
        assert.deepStrictEqual(world.tries, []);
      }),
    ),
  );

  it.live("lets a thread be deleted while its change is on its way, by the agent or a press", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        for (const isPressed of [false, true]) {
          const { promise, resolve } = Promise.withResolvers<void>();
          const tries = world.tries.length;
          const waiting = isPressed ? yield* asked(agent) : undefined;
          const working = waiting === undefined ? yield* begin(agent) : undefined;
          const chatId = (waiting ?? working)!.chatId;
          const leave =
            waiting === undefined
              ? toFriday(agent, working!.index).pipe(Effect.exit, Effect.asVoid)
              : press(waiting.id, "allow").pipe(Effect.exit, Effect.asVoid);
          world.state.hold = promise;
          yield* Effect.forkChild(leave);
          yield* waitForEffect(() => Effect.sync(() => world.tries.length > tries));
          const deleting = yield* Effect.forkChild(studio.deleteChat(chatId, scopeA));
          yield* Effect.sleep(50);
          resolve();
          world.state.hold = undefined;
          const deleted = yield* Fiber.join(deleting).pipe(Effect.timeout(5_000));
          assert.isTrue(deleted.ok);
          yield* waitForEffect(() =>
            Effect.sync(() => world.textOf(docIds.plan).includes("Friday")),
          );
          world.jonahEdits(docIds.plan, "Ship on", "Ship on Monday.");
        }
      }),
    ),
  );

  it.live("still says it was edited when a Stop came while it was on its way", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const { chatId, id } = yield* asked(agent);
        const { promise, resolve } = Promise.withResolvers<void>();
        world.state.hold = promise;
        yield* Effect.all(
          [
            Effect.exit(press(id, "allow")),
            Effect.gen(function* () {
              yield* waitForEffect(() => Effect.sync(() => world.tries.length === 1));
              yield* studio.stopThread({ chatId, expectedScope: scopeA });
              resolve();
            }),
          ],
          { concurrency: 2 },
        );
        yield* waitForEffect(() =>
          onlyEdit(chatId).pipe(Effect.map(({ status }) => status === "edited")),
        );
      }),
    ),
  );

  it.live("takes only Allow and Decline, and none the window can't have meant", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { id } = yield* asked(agent);
        const answer = (yield* makeStudioIpcHandlers)[StudioIpcChannel.answerStudioSpaceEdit];
        for (const request of [
          undefined,
          { editId: id },
          { editId: id, action: "maybe" },
          { editId: id, action: "allow", expectedScope: { accountId: "acct-b" } },
          { editId: id, action: "allow", expectedScope: { ...scopeA, accountId: "acct-b" } },
        ]) {
          assert.isFalse((yield* answer(request)).ok);
        }
        const words = { kind: "words", text: "Yes, do it" } as const;
        const studio = yield* Studio;
        assert.isFalse((yield* studio.answerQuestion({ questionId: id, reply: words })).ok);
        assert.deepStrictEqual(world.tries, []);
        assert.isTrue((yield* answer({ editId: id, action: "decline" })).ok);
      }),
    ),
  );
});

describe("what is refused in every permission mode", () => {
  it.live.each(studioPermissionModes)(
    "in %s, a thread inside another one, and one that only reads",
    (mode) =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const parentChatId = yield* makeChat();
          for (const access of [undefined, "read_only"] as const) {
            const chatId = yield* makeChat({
              parentChatId,
              ...(access === undefined ? {} : { access }),
            });
            const prompt = `Fix ${tag("space", spaceIds.launch)}`;
            const index = yield* say(agent, chatId, prompt, mode);
            assert.strictEqual(stateOf(yield* toFriday(agent, index)), "not_allowed");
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
        const prompt = `Look at ${tag("space", spaceIds.launch)}`;
        const { chatId, index } = yield* begin(agent, "full_access", prompt);
        yield* finish(agent, index, chatId);
        yield* (yield* Studio).mailbox.send(scopeA, {
          fromChatId: yield* makeChat(),
          toChatId: chatId,
          kind: "message",
          body: "Now change the plan",
        });
        yield* nextPrompt(agent, 1);
        assert.strictEqual(stateOf(yield* toFriday(agent, 1)), "not_allowed");
        assert.deepStrictEqual(world.tries, []);
      }),
    ),
  );

  it.live.each(studioPermissionModes)("in %s, a server that records no agent's changes", (mode) =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        world.state.isSupported = false;
        const prompt = `Fix ${tag("space", spaceIds.launch)}`;
        const { chatId, index } = yield* begin(agent, mode, prompt);
        const refused = yield* toFriday(agent, index);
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
        world.setRole(spaceIds.launch, role);
        const { chatId, index } = yield* begin(agent);
        assert.strictEqual(stateOf(yield* toFriday(agent, index)), "not_allowed");
        assert.deepInclude(yield* onlyEdit(chatId), {
          status: "view_only",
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
        const change = (doc: string) => edit(agent, index, "1:0", "Hi", doc);
        const unknown = yield* change("00000000-0000-4000-8000-000000009999");
        assert.strictEqual(stateOf(unknown), "not_found");
        assert.deepStrictEqual(yield* change(docIds.shared), unknown);
        for (const [other, says] of [
          [docIds.board, "zeke_edit_space_whiteboard changes a whiteboard"],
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
});

/** Reads a doc and puts `markdown` in the place of the block that starts with `start`. */
const rewrite = (agent: Agent, index: number, doc: string, start: string, markdown: string) =>
  Effect.gen(function* () {
    return yield* edit(agent, index, yield* read(agent, index, doc, start), markdown, doc);
  });

describe("editing in Personal", () => {
  const { mine, diary, plan } = docIds;

  it.live("edits at once with Full access once the person agreed to that for Personal", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        const answer = yield* rewrite(agent, index, mine, "Private", "New words.");
        assert.strictEqual(stateOf(answer), "edited", wordsOf(answer));
        assert.strictEqual(world.textOf(mine), "New words.");
        assert.isNull(world.tries[0]?.request.spaceId);
        assert.deepInclude(yield* onlyEdit(chatId), { status: "edited", spaceName: null });
      }),
    ),
  );

  it.live("asks with Full access that was agreed to for Spaces only, and edits once allowed", () =>
    inApp(
      ({ agent, world }) =>
        Effect.gen(function* () {
          const { chatId, index } = yield* begin(agent);
          assert.strictEqual(stateOf(yield* toFriday(agent, index)), "edited");
          const answer = yield* rewrite(agent, index, mine, "Private", "New words.");
          assert.strictEqual(stateOf(answer), "waiting", wordsOf(answer));
          assert.strictEqual(world.textOf(mine), "Private words.");
          const id = (yield* editsOf(chatId)).find(({ status }) => status === "waiting")!.id;
          yield* waitForEffect(() => Effect.sync(() => world.shown.length > 0));
          assert.deepInclude(world.shown[0], { subtitle: "Mine", text: "Doc in Personal" });
          assert.isTrue((yield* press(id, "allow")).ok);
          assert.strictEqual(world.textOf(mine), "New words.");
          // Allowing one opens nothing for the next.
          assert.strictEqual(
            stateOf(yield* rewrite(agent, index, mine, "New", "Newer words.")),
            "waiting",
          );
        }),
      { hasAgreed: "spaces only" },
    ),
  );

  it.live("edits the item the person tagged, and asks for any other", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { index } = yield* begin(agent, "supervised", `Fix ${tag("doc", mine)}`);
        const tagged = yield* rewrite(agent, index, mine, "Private", "New words.");
        assert.strictEqual(stateOf(tagged), "edited", wordsOf(tagged));
        for (const answer of [
          yield* rewrite(agent, index, diary, "Dear", "Hello."),
          yield* toFriday(agent, index),
        ]) {
          assert.strictEqual(stateOf(answer), "waiting");
        }
        assert.lengthOf(world.tries, 1);
      }),
    ),
  );

  it.live("asks where a tagged item was moved to, into a Space or out of one", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const prompt = `Fix ${tag("doc", mine)} and ${tag("doc", plan)}`;
        const { index } = yield* begin(agent, "supervised", prompt);
        world.moveTo(mine, spaceIds.research);
        world.moveTo(plan, null);
        for (const answer of [
          yield* rewrite(agent, index, mine, "Private", "New words."),
          yield* toFriday(agent, index),
        ]) {
          assert.strictEqual(stateOf(answer), "waiting");
        }
        assert.deepStrictEqual(world.tries, []);
      }),
    ),
  );

  it.live.each([
    ["into a Space", mine, "Private", spaceIds.launch, "Launch"],
    ["out of one", plan, "Ship on", null, null],
  ] as const)(
    "changes nothing in one that goes %s while the change is on its way",
    ([, doc, start, to, spaceName]) =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const { chatId, index } = yield* begin(agent, "supervised", `Fix ${tag("doc", doc)}`);
          const block = yield* read(agent, index, doc, start);
          const text = world.textOf(doc);
          const { promise, resolve } = Promise.withResolvers<void>();
          world.state.hold = promise;
          const editing = yield* Effect.forkChild(edit(agent, index, block, "New.", doc));
          yield* waitForEffect(() => Effect.sync(() => world.tries.length === 1));
          world.moveTo(doc, to);
          resolve();
          const refused = yield* Fiber.join(editing);
          assert.strictEqual(stateOf(refused), "not_allowed");
          assert.include(wordsOf(refused), "moved to another place");
          assert.strictEqual(world.textOf(doc), text);
          assert.strictEqual(stateOf(yield* edit(agent, index, block, "New.", doc)), "waiting");
          assert.deepInclude(yield* onlyEdit(chatId), { status: "waiting", spaceName });
          assert.strictEqual(world.textOf(doc), text);
        }),
      ),
  );

  it.live.each([
    ["into a Space", mine, "Private", spaceIds.launch, "Launch", "in Launch now"],
    ["out of one", plan, "Ship on", null, null, "in Personal now"],
  ] as const)(
    "asks once more for one that went %s before they allow it, or as they do",
    ([, doc, start, to, spaceName, words]) => {
      const check = (isLate: boolean) =>
        inApp(({ agent, world }) =>
          Effect.gen(function* () {
            const { chatId, index } = yield* begin(agent, "supervised");
            const text = world.textOf(doc);
            assert.strictEqual(
              stateOf(yield* rewrite(agent, index, doc, start, "All new.")),
              "waiting",
            );
            yield* finish(agent, index, chatId);
            const { id } = yield* onlyEdit(chatId);
            const { promise, resolve } = Promise.withResolvers<void>();
            if (isLate) world.state.hold = promise;
            else world.moveTo(doc, to);
            const pressing = yield* Effect.forkChild(press(id, "allow"));
            if (isLate) {
              yield* waitForEffect(() => Effect.sync(() => world.tries.length === 1));
              world.moveTo(doc, to);
              resolve();
            }
            const moved = yield* Fiber.join(pressing);
            assert.include(moved.ok ? "" : moved.message, words);
            assert.strictEqual(world.textOf(doc), text);
            assert.deepInclude(yield* onlyEdit(chatId), { status: "waiting", spaceName });
            assert.isTrue((yield* press(id, "allow")).ok);
            assert.include(world.textOf(doc), "All new.");
            assert.strictEqual(world.tries.at(-1)?.request.spaceId, to);
          }),
        );
      return Effect.andThen(check(false), check(true));
    },
  );

  it.live("is refused in words on a server that can't undo it there, which Spaces are not", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        world.state.isPersonalSupported = false;
        const { chatId, index } = yield* begin(agent);
        const refused = yield* rewrite(agent, index, mine, "Private", "New words.");
        assert.strictEqual(stateOf(refused), "not_allowed");
        assert.include(wordsOf(refused), "in Personal yet");
        assert.deepStrictEqual(yield* editsOf(chatId), []);
        assert.deepStrictEqual(world.tries, []);
        assert.strictEqual(stateOf(yield* toFriday(agent, index)), "edited");
      }),
    ),
  );
});

describe("a Space the person lost", () => {
  it.live("is said once a turn, and only of one they tagged", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const prompt = `Fix ${tag("space", spaceIds.launch)}`;
        const { chatId, index } = yield* begin(agent, "supervised", prompt);
        const block = yield* read(agent, index, docIds.plan, "Ship on");
        const other = yield* read(agent, index, docIds.findings, "People");
        world.setRole(spaceIds.launch, null);
        world.setRole(spaceIds.research, null);
        assert.strictEqual(
          stateOf(yield* edit(agent, index, block, "Ship on Friday.")),
          "not_found",
        );
        yield* agent.call(index, "zeke_list_space_items", { space: spaceIds.launch });
        yield* edit(agent, index, other, "No.", docIds.findings);
        assert.deepInclude(yield* onlyEdit(chatId), {
          status: "no_access",
          docId: null,
          title: "",
          spaceName: "",
        });
        assert.deepStrictEqual(world.tries, []);
      }),
    ),
  );
});
