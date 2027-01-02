import { assert, describe, it } from "@effect/vitest";
import type { StudioPassageSend } from "@zeke/shared/studioPassages";
import { Effect } from "effect";
import { afterEach } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { WorkspaceSendFailed } from "../src/main/studio/StudioSending.ts";
import { makeStudioIpcHandlers } from "../src/main/studio/studioIpcHandlers.ts";
import { StudioIpcChannel, type StudioSendPassageRequest } from "../src/studioIpc.ts";
import { cleanupTempDirs, makeBaseTarget } from "./studioRunnerTestHelpers.ts";
import { startTestRun } from "./studioStoreTestHelpers.ts";
import { ids, makeSendingWorld, type SendingWorld, uuid } from "./studioSendingWorld.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

/** A passage of a reply the person sends on: through the whole of Main, with a real store. */

afterEach(cleanupTempDirs);

interface App {
  readonly world: SendingWorld;
  readonly chatId: string;
  readonly replyId: string;
  readonly askId: string;
  readonly send: (
    more?: Partial<StudioSendPassageRequest>,
  ) => ReturnType<Studio["Service"]["sendPassage"]>;
  readonly noted: Effect.Effect<ReadonlyArray<StudioPassageSend>>;
}

const inApp = <A, E>(work: (app: App) => Effect.Effect<A, E, Studio | StudioStore>) => {
  const world = makeSendingWorld();
  const harness = makeStudioHarness({
    workspace: world.workspace,
    sending: world.sending,
    notices: world.notices,
  });
  return Effect.gen(function* () {
    const studio = yield* Studio;
    const store = yield* StudioStore;
    const { chatId } = yield* store.createChat(scopeA, {
      title: "Support",
      lastTarget: makeBaseTarget(),
    });
    const { run } = yield* startTestRun(store, scopeA, chatId, "ask", "What came up?");
    yield* store.transitionRun(scopeA, { runId: run.runId, to: "starting" });
    yield* store.transitionRun(scopeA, { runId: run.runId, to: "running" });
    const reply = yield* store.appendMessageChunk(scopeA, {
      runId: run.runId,
      delta: "Nine asked. Six had paid.",
    });
    const handlers = yield* makeStudioIpcHandlers;
    return yield* work({
      world,
      chatId,
      replyId: reply.messageId,
      askId: run.userMessageId,
      send: (more) =>
        handlers[StudioIpcChannel.sendStudioPassage]({
          id: uuid(500),
          chatId,
          messageId: reply.messageId,
          passage: "Six had paid.",
          words: "Look",
          to: { kind: "channel", channelId: ids.launch },
          mayHaveArrived: false,
          placeName: "launch",
          expectedScope: scopeA,
          ...more,
        }),
      noted: studio
        .getChatPage(chatId)
        .pipe(Effect.map((page) => (page.ok ? (page.data.passageSends ?? []) : []))),
    });
  }).pipe(Effect.provide(harness.layer));
};

const noAnswer = new WorkspaceSendFailed({ reason: "unknown", message: "No answer." });

describe("sending a passage of a reply", () => {
  it.effect("posts it as the person, and notes where it went", () =>
    inApp(({ world, send, noted, replyId, chatId }) =>
      Effect.gen(function* () {
        const sent = yield* send();
        assert.isTrue(sent.ok);
        assert.lengthOf(world.tries, 1);
        assert.strictEqual(
          world.tries[0]?.text,
          "Look\n\n> Six had paid.\n\n_Quoted from Claude Code_",
        );
        // It is the person's own message, not one an agent sent as them.
        assert.isNull(world.tries[0]?.sentByAgent);
        const [only] = yield* noted;
        assert.deepInclude(only, { id: uuid(500), chatId, sourceMessageId: replyId });
        assert.deepStrictEqual(only?.place, {
          kind: "channel",
          name: "launch",
          channelId: ids.launch,
        });
      }),
    ),
  );

  it.effect("opens a direct message with somebody the person has none with", () =>
    inApp(({ world, send, noted }) =>
      Effect.gen(function* () {
        const to = { kind: "person", userId: "maya" } as const;
        assert.isTrue((yield* send({ to, placeName: "Maya" })).ok);
        assert.strictEqual(world.tries[0]?.channelId, ids.newDm);
        assert.deepInclude((yield* noted)[0]?.place, { kind: "dm", channelId: ids.newDm });
      }),
    ),
  );

  it.effect("finds one that arrived without an answer, and never posts it twice", () =>
    inApp(({ world, send, noted }) =>
      Effect.gen(function* () {
        world.state.next.push("lost");
        assert.isTrue((yield* send()).ok);
        assert.isTrue((yield* send()).ok);
        assert.strictEqual(world.sent().length, 1);
        assert.lengthOf(yield* noted, 1);
      }),
    ),
  );

  it.effect("never calls one not sent that may have arrived", () =>
    inApp(({ world, send, noted }) =>
      Effect.gen(function* () {
        world.state.next.push("lost");
        world.state.readsFail = "unknown";
        assert.deepInclude(yield* send(), { ok: false, error: "outcome_unknown" });
        // Meanwhile they may not post there any more, which says nothing of the first try.
        const refused = new WorkspaceSendFailed({ reason: "refused", message: "No." });
        world.state.next.push(refused);
        assert.deepInclude(yield* send({ mayHaveArrived: true }), {
          ok: false,
          error: "outcome_unknown",
        });
        world.state.next.push(refused);
        world.state.readsFail = undefined;
        assert.isTrue((yield* send({ mayHaveArrived: true })).ok);
        assert.lengthOf(world.sent(), 1);
        assert.lengthOf(yield* noted, 1);
      }),
    ),
  );

  it.effect("says why it could not, and notes nothing", () =>
    inApp(({ world, send, noted }) =>
      Effect.gen(function* () {
        world.state.next.push(noAnswer);
        const unreachable = yield* send();
        // It may still be on its way, though the server has nothing of it yet.
        assert.deepInclude(unreachable, { ok: false, error: "outcome_unknown" });
        world.state.next.push(
          new WorkspaceSendFailed({ reason: "refused", message: "That channel is archived." }),
        );
        assert.deepInclude(yield* send(), { ok: false, message: "That channel is archived." });
        assert.lengthOf(yield* noted, 0);
      }),
    ),
  );

  it.effect("sends nothing but a passage of a reply in this thread", () =>
    inApp(({ world, send, askId }) =>
      Effect.gen(function* () {
        for (const wrong of [
          { messageId: askId },
          { messageId: "gone" },
          { chatId: uuid(77) },
          { passage: "x".repeat(8_001) },
          { passage: "  " },
          { words: "x".repeat(10_000) },
          { id: "not-a-uuid" },
          { to: { kind: "channel", channelId: "../other" } as const },
          { expectedScope: { ...scopeA, workspaceId: "another" } },
        ]) {
          assert.isFalse((yield* send(wrong)).ok, JSON.stringify(wrong).slice(0, 80));
        }
        assert.lengthOf(world.tries, 0);
      }),
    ),
  );
});
