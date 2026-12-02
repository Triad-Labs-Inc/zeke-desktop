import { assert, describe, it } from "@effect/vitest";
import {
  channelMessagesPath,
  messageReactionPath,
  type MessagesViewEncoded,
  slackAccountNeededRefusal,
} from "@zeke/shared";
import { Effect, Logger, Random } from "effect";
import { TestClock } from "effect/testing";
import { afterEach } from "vitest";
import type { Accounts } from "../src/main/accounts/Accounts.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import { Channels } from "../src/main/channels/Channels.ts";
import type { Live } from "../src/main/live/Live.ts";
import type { Members } from "../src/main/members/Members.ts";
import { Messages } from "../src/main/messages/Messages.ts";
import type { Unread } from "../src/main/unread/Unread.ts";
import type { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  grace,
  holdRequests,
  makeWorld,
  requestUrl,
  sealForTest,
  settle,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import { makeCacheFolder, removeCacheFolders } from "./cacheFakes.ts";
import { installChannelRoutes, makeChannelsWorld, waitForChannels } from "./channelsFakes.ts";
import { type LiveWorld, liveLayer, makeLiveWorld, waitForLive, waitUntil } from "./liveFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import {
  type FakeMessage,
  installMessageRoutes,
  makeMessagesWorld,
  waitForMessages,
} from "./messagesFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

/**
 * Reactions in the main process (`messageReactions.ts`, and the change
 * path of `changeCatchUp.ts`), with the fake server, the fake room standing
 * in for Grace and for Ada's other computer, and a real local cache: a
 * press shows at once and the answer replaces it with no flicker, the
 * person's own notice costs nothing before or after the answer, others'
 * reactions meanwhile never count twice, a newer press waits behind the
 * one out, a message deleted meanwhile, a channel switched away, a failure
 * with Try again, and the counts that never move.
 */

type Services = Unread | Live | Messages | Channels | Members | Workspaces | Accounts;

/**
 * Ada, signed in here, owns the Analytical Engine, with Grace as a member.
 * Its "general" holds Grace's "Hello" and Ada's "A question"; #plans,
 * private, has both.
 */
const adaWorld = () => {
  const folder = makeCacheFolder();
  const world = makeWorld({ cache: Cache.layer({ folder }) });
  installMemberRoutes(world.server);
  const routes = installChannelRoutes(world.server);
  const messageRoutes = installMessageRoutes(world.server, routes);
  const liveWorld = makeLiveWorld(world);
  const token = world.server.addSession(ada);
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [{ ...ada, encryptedToken: sealForTest(token) }],
  });
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, "owner"],
    [grace, "member"],
  ]);
  const workspace = world.server.workspaces.find((candidate) => candidate.id === engine);
  if (workspace === undefined) throw new Error("No workspace");
  const general = routes.generalOf(workspace);
  const hello = messageRoutes.post(general, grace, "Hello");
  const question = messageRoutes.post(general, ada, "A question");
  const plans = routes.addChannel(engine, "plans", "private", [ada, grace], grace);
  return {
    folder,
    world,
    routes,
    liveWorld,
    room: liveWorld.room,
    messageRoutes,
    token,
    engine,
    general,
    plans,
    hello,
    question,
  };
};

type AdaWorld = ReturnType<typeof adaWorld>;

/** No randomness: every pause is exactly its middle value. */
const middleRandom: Random.Random = { nextDoubleUnsafe: () => 0.5, nextIntUnsafe: () => 0 };

/** Every line logged, to check none holds an id or a name. */
const logged: Array<string> = [];
const captureLogs = Logger.layer([
  Logger.make((options) => {
    logged.push(JSON.stringify(Logger.formatStructured.log(options)));
  }),
]);

/**
 * Holds the answer to the next request to `heldPath`, read when it
 * arrives (the server has saved it), until `release`.
 */
const holdAnswer = (world: TestWorld, heldPath: string) => {
  const answering = world.server.answer;
  const release = Promise.withResolvers<void>();
  let held = 0;
  world.server.answer = async (input, init) => {
    if (requestUrl(input).pathname !== heldPath || held >= 1) {
      return answering(input, init);
    }
    held += 1;
    const answer = await answering(input, init);
    await release.promise;
    return answer;
  };
  return { release: () => release.resolve(), held: () => held };
};

/** Runs `use` once start-up has settled and Ada's connection is open. */
const run = <A, E>(world: TestWorld, liveWorld: LiveWorld, use: Effect.Effect<A, E, Services>) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status === "signed-in"));
    yield* waitForWorkspaces((view) =>
      view.accounts.every((account) => account.status !== "loading"),
    );
    yield* waitForChannels((view) => view.workspace?.status === "loaded");
    yield* waitForMessages((view) => view.channel?.status === "loaded");
    yield* waitUntil("the connection open", () => liveWorld.room.openSockets().length > 0);
    yield* waitForLive((view) => view.workspace?.connection === "connected");
    yield* settleALot;
    return yield* use;
  }).pipe(
    Effect.provide([
      liveLayer(
        world,
        makeWorkspacesWorld(),
        makeMembersWorld(),
        makeChannelsWorld(),
        makeMessagesWorld(),
        liveWorld,
      ),
      captureLogs,
    ]),
    Effect.provideService(Random.Random, middleRandom),
  );

/** Lets background work run, without moving the clock. */
const settleALot = Effect.gen(function* () {
  for (let index = 0; index < 20; index += 1) yield* settle;
});

afterEach(() => {
  removeCacheFolders();
  logged.length = 0;
});

/**
 * The room tells Ada's app that messages of `channelId` changed, up to
 * `change`; with `reactionOnly`, as a reaction's notice says.
 */
const tellChanged = (setup: AdaWorld, channelId: string, change: number, reactionOnly = false) => {
  for (const socket of setup.room.openSockets(setup.engine)) {
    socket.notify({
      _tag: "MessagesChanged",
      channelId,
      change,
      ...(reactionOnly ? { reactionOnly: true } : {}),
    });
  }
};

/** The catch-ups of changes Ada's app asked for, as their queries. */
const changeReads = (world: TestWorld) =>
  world.server.requests
    .filter((request) => request.method === "GET" && request.path.includes("changedAfter="))
    .map((request) => request.path.slice(request.path.indexOf("?")));

/**
 * The reactions Ada's app sent, as method and emoji. Each asks its answer
 * by position (`?positions=1`); one that does not shows its query after
 * the emoji, so no test reads it as sent the same.
 */
const reactionsSent = (world: TestWorld) =>
  world.server.requests
    .filter((request) => request.path.includes("/reactions/"))
    .map((request) => {
      const [pathname = "", query = ""] = request.path.split("?");
      const emoji = decodeURIComponent(pathname.slice(pathname.lastIndexOf("/") + 1));
      return [request.method, query === "positions=1" ? emoji : `${emoji}?${query}`];
    });

/** How many times Ada's app asked the Engine's latest sequences (and counts). */
const sequenceReads = (setup: AdaWorld) =>
  setup.world.server.requests.filter(
    (request) =>
      request.method === "GET" &&
      request.path.split("?")[0]?.endsWith(`/${setup.engine}/channel-sequences`),
  ).length;

const reactionPathOf = (setup: AdaWorld, message: FakeMessage, emoji: string) =>
  messageReactionPath(setup.engine, message.channelId, message.id, emoji);

const react = (setup: AdaWorld, message: FakeMessage, emoji: string, on = true) =>
  Effect.gen(function* () {
    const messages = yield* Messages;
    yield* messages
      .setReaction(ada.id, setup.engine, message.channelId, message.id, emoji, on)
      .pipe(Effect.asVoid);
    return yield* messages.view;
  });

const rowOf = (view: MessagesViewEncoded, message: FakeMessage) =>
  view.channel?.messages.find((candidate) => candidate.id === message.id);

/** The pills of `message`'s row as [emoji, count, reacted], `undefined` with no row. */
const pillsOf = (view: MessagesViewEncoded, message: FakeMessage) =>
  rowOf(view, message)?.reactions.map((reaction) => [
    reaction.emoji,
    reaction.count,
    reaction.reacted,
  ]);

/** Shows channel `channelId` of the Engine, and waits until its messages loaded. */
const showChannel = (setup: AdaWorld, channelId: string) =>
  Effect.gen(function* () {
    yield* (yield* Channels).select(ada.id, setup.engine, channelId);
    return yield* waitForMessages(
      (current) => current.channel?.channelId === channelId && current.channel.status === "loaded",
    );
  });

/** Waits until no reaction of the channel on screen is out: the pill is the server's. */
const waitForPills = (message: FakeMessage, pills: ReadonlyArray<unknown>) =>
  waitForMessages((view) => JSON.stringify(pillsOf(view, message)) === JSON.stringify(pills));

describe("Reacting to a message", () => {
  it.effect("shows a press at once, then the server's pill, with no flicker and no read", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, hello, general, plans, messageRoutes } = setup;
      messageRoutes.react(hello, grace, "👍", true);
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          // Grace's reaction came with the page: hers alone.
          const before = yield* (yield* Messages).view;
          assert.deepStrictEqual(rowOf(before, hello)?.reactions, [
            {
              emoji: "👍",
              count: 1,
              reacted: false,
              people: [{ userId: grace.id, name: grace.name }],
            },
          ]);
          const pressed = yield* react(setup, hello, "👍");
          // At once: counted with Ada's, pressed, Grace still named.
          assert.deepStrictEqual(rowOf(pressed, hello)?.reactions, [
            {
              emoji: "👍",
              count: 2,
              reacted: true,
              people: [{ userId: grace.id, name: grace.name }],
            },
          ]);
          // A second emoji, new: last.
          const second = yield* react(setup, hello, "🎉");
          assert.deepStrictEqual(pillsOf(second, hello), [
            ["👍", 2, true],
            ["🎉", 1, true],
          ]);
          const done = yield* waitForPills(hello, [
            ["👍", 2, true],
            ["🎉", 1, true],
          ]);
          assert.deepStrictEqual(done.channel?.reactionFailures, []);
          yield* settleALot;
          assert.deepStrictEqual(reactionsSent(world), [
            ["PUT", "👍"],
            ["PUT", "🎉"],
          ]);
          // The room's notices of both, after the answers, cost nothing.
          tellChanged(setup, general.id, hello.change ?? 0);
          yield* settleALot;
          assert.deepStrictEqual(changeReads(world), []);
          // Away and back: the cached run keeps them.
          yield* showChannel(setup, plans.id);
          const back = yield* showChannel(setup, general.id);
          assert.deepStrictEqual(pillsOf(back, hello), [
            ["👍", 2, true],
            ["🎉", 1, true],
          ]);
          // Taken back: the pill goes at once when it was Ada's alone.
          const off = yield* react(setup, hello, "🎉", false);
          assert.deepStrictEqual(pillsOf(off, hello), [["👍", 2, true]]);
          yield* waitForPills(hello, [["👍", 2, true]]);
          assert.isFalse(
            logged.some((line) => line.includes(hello.id) || line.includes(grace.name)),
          );
        }),
      );
    }),
  );

  it.effect("shows an emoji this runtime does not know, as a newer server may store", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, hello, question, general, plans, messageRoutes } = setup;
      // A ZWJ sequence no Unicode names yet: this app's rule refuses it.
      const unknown = "\u{1F408}\u200D\u{1F984}";
      messageRoutes.react(hello, grace, unknown, true);
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const view = yield* (yield* Messages).view;
          assert.strictEqual(view.channel?.status, "loaded");
          assert.deepStrictEqual(pillsOf(view, hello), [[unknown, 1, false]]);
          // Through a catch-up of changes, and back from the cache.
          messageRoutes.react(question, grace, unknown, true);
          tellChanged(setup, general.id, question.change ?? 0);
          yield* waitForPills(question, [[unknown, 1, false]]);
          yield* showChannel(setup, plans.id);
          world.server.mode = "down";
          yield* (yield* Channels).select(ada.id, setup.engine, general.id);
          const back = yield* waitForMessages(
            (current) =>
              current.channel?.channelId === general.id && pillsOf(current, hello)?.length === 1,
          );
          assert.deepStrictEqual(pillsOf(back, question), [[unknown, 1, false]]);
        }),
      );
    }),
  );

  it.effect("follows a storm of others' reactions one read at a time, never one per notice", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, hello, engine, general, messageRoutes } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const held = holdRequests(world, channelMessagesPath(engine, general.id), { count: 1 });
          messageRoutes.react(hello, grace, "👍", true);
          tellChanged(setup, general.id, hello.change ?? 0);
          yield* waitUntil("the first read out", () => held.held() === 1);
          // Thirty more notices while it is out, as one member toggling fast.
          for (let index = 0; index < 30; index += 1) {
            messageRoutes.react(hello, grace, "👍", index % 2 === 1);
            tellChanged(setup, general.id, hello.change ?? 0);
            yield* settle;
          }
          held.release();
          yield* waitForPills(hello, [["👍", 1, false]]);
          yield* settleALot;
          // The read out, and at most one more for everything heard
          // meanwhile (none here: the answer, read after them all, has them).
          const reads = changeReads(world).length;
          assert.isAtLeast(reads, 1);
          assert.isAtMost(reads, 2);
        }),
      );
    }),
  );

  it.effect(
    "reads a burst of others' reactions once per window: 20 notices in four seconds, 3 reads",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, hello, general, messageRoutes } = setup;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const before = changeReads(world).length;
            // One notice every 200 ms for four seconds, as people react.
            // With every pause at its middle value, each read comes
            // 1.5 seconds after the first notice it covers: at 1.5 s
            // (notices 0 to 1.4 s), 3.1 s (1.6 to 3.0 s) and 4.7 s (3.2 to
            // 3.8 s).
            for (let index = 0; index < 20; index += 1) {
              messageRoutes.react(hello, grace, "👍", index % 2 === 0);
              tellChanged(setup, general.id, hello.change ?? 0, true);
              yield* settleALot;
              if (index === 0) {
                // The read waits: nothing at once.
                assert.strictEqual(changeReads(world).length, before);
              }
              yield* TestClock.adjust("200 millis");
              yield* settleALot;
            }
            yield* TestClock.adjust("2 seconds");
            yield* settleALot;
            yield* waitForPills(hello, []);
            assert.strictEqual(changeReads(world).length - before, 3);
            // An edit's notice still reads at once.
            messageRoutes.react(hello, grace, "👍", true);
            tellChanged(setup, general.id, hello.change ?? 0);
            yield* waitForPills(hello, [["👍", 1, false]]);
            assert.strictEqual(changeReads(world).length - before, 4);
          }),
        );
      }),
  );

  it.effect("costs nothing when its own notice comes before its answer", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, general } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const held = holdAnswer(world, reactionPathOf(setup, question, "🚀"));
          yield* react(setup, question, "🚀");
          yield* waitUntil("the reaction saved, its answer held", () => held.held() === 1);
          tellChanged(setup, general.id, question.change ?? 0);
          yield* settleALot;
          // The catch-up waits for the answer: nothing read, the press shown.
          assert.deepStrictEqual(changeReads(world), []);
          assert.deepStrictEqual(pillsOf(yield* (yield* Messages).view, question), [
            ["🚀", 1, true],
          ]);
          held.release();
          yield* waitForMessages((view) => view.channel !== null);
          yield* settleALot;
          assert.deepStrictEqual(pillsOf(yield* (yield* Messages).view, question), [
            ["🚀", 1, true],
          ]);
          assert.deepStrictEqual(changeReads(world), []);
        }),
      );
    }),
  );

  it.effect("merges someone else's reaction made at the same time by the server's answer", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, general, messageRoutes } = setup;
      const held = holdRequests(world, reactionPathOf(setup, question, "👍"), { count: 1 });
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* react(setup, question, "👍");
          yield* waitUntil("the reaction out", () => held.held() === 1);
          // Grace reacts with the same emoji first; the room tells Ada's app.
          messageRoutes.react(question, grace, "👍", true);
          tellChanged(setup, general.id, question.change ?? 0);
          yield* settleALot;
          assert.deepStrictEqual(pillsOf(yield* (yield* Messages).view, question), [
            ["👍", 1, true],
          ]);
          held.release();
          // Two, never three: the press applies to the server's list again.
          yield* waitForPills(question, [["👍", 2, true]]);
          yield* settleALot;
          assert.deepStrictEqual(pillsOf(yield* (yield* Messages).view, question), [
            ["👍", 2, true],
          ]);
          // Grace's change and Ada's are two numbers: read once, after the answer.
          assert.isAtMost(changeReads(world).length, 1);
        }),
      );
    }),
  );

  it.effect("takes the same reaction made from another computer meanwhile as done", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, messageRoutes } = setup;
      const held = holdRequests(world, reactionPathOf(setup, question, "👀"), { count: 1 });
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* react(setup, question, "👀");
          yield* waitUntil("the reaction out", () => held.held() === 1);
          messageRoutes.react(question, ada, "👀", true);
          held.release();
          const done = yield* waitForPills(question, [["👀", 1, true]]);
          assert.deepStrictEqual(done.channel?.reactionFailures, []);
        }),
      );
    }),
  );

  it.effect("sends a press again quickly after the one out: added, then taken back", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, hello } = setup;
      const held = holdRequests(world, reactionPathOf(setup, hello, "🎉"), { count: 1 });
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* react(setup, hello, "🎉");
          yield* waitUntil("the reaction out", () => held.held() === 1);
          const off = yield* react(setup, hello, "🎉", false);
          // Shown at once, and nothing sent beside the one out.
          assert.deepStrictEqual(pillsOf(off, hello), []);
          // Pressed on again, off again: the wish only changes.
          yield* react(setup, hello, "🎉");
          yield* react(setup, hello, "🎉", false);
          // The one out is held before the server sees it: nothing else sent.
          assert.deepStrictEqual(reactionsSent(world), []);
          held.release();
          yield* waitUntil("the second sent", () => reactionsSent(world).length === 2);
          yield* settleALot;
          assert.deepStrictEqual(reactionsSent(world), [
            ["PUT", "🎉"],
            ["DELETE", "🎉"],
          ]);
          assert.deepStrictEqual(pillsOf(yield* (yield* Messages).view, hello), []);
          assert.deepStrictEqual(hello.reactions, []);
        }),
      );
    }),
  );

  it.effect("takes back a press whose add reached the server but whose answer was lost", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, hello } = setup;
      // The add is saved, then its answer is lost (as a timeout after it arrived).
      const answering = world.server.answer;
      const release = Promise.withResolvers<void>();
      let held = 0;
      world.server.answer = async (input, init) => {
        if (requestUrl(input).pathname !== reactionPathOf(setup, hello, "🎉") || held >= 1) {
          return answering(input, init);
        }
        held += 1;
        await answering(input, init);
        await release.promise;
        throw new TypeError("fetch failed");
      };
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* react(setup, hello, "🎉");
          yield* waitUntil("the add saved, its answer held", () => held === 1);
          assert.lengthOf(hello.reactions, 1);
          yield* react(setup, hello, "🎉", false);
          release.resolve();
          yield* waitUntil("the take-back sent", () => hello.reactions.length === 0);
          const done = yield* waitForPills(hello, []);
          yield* settleALot;
          assert.deepStrictEqual(done.channel?.reactionFailures, []);
          assert.deepStrictEqual(hello.reactions, []);
        }),
      );
    }),
  );

  it.effect("drops a press on a message deleted meanwhile, with no failure", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, hello, messageRoutes } = setup;
      const held = holdRequests(world, reactionPathOf(setup, hello, "👍"), { count: 1 });
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* react(setup, hello, "👍");
          yield* waitUntil("the reaction out", () => held.held() === 1);
          messageRoutes.remove(hello);
          held.release();
          const gone = yield* waitForMessages(
            (view) => view.channel !== null && rowOf(view, hello) === undefined,
          );
          assert.deepStrictEqual(gone.channel?.reactionFailures, []);
          assert.isNull(gone.notice);
          assert.deepStrictEqual(hello.reactions, []);
        }),
      );
    }),
  );

  it.effect("keeps the answer when the channel was switched away meanwhile", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, general, plans } = setup;
      const held = holdRequests(world, reactionPathOf(setup, question, "✅"), { count: 1 });
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* react(setup, question, "✅");
          yield* waitUntil("the reaction out", () => held.held() === 1);
          yield* showChannel(setup, plans.id);
          held.release();
          yield* settleALot;
          // Back from the cache: the server's pill, with no press left out.
          world.server.mode = "down";
          yield* (yield* Channels).select(ada.id, setup.engine, general.id);
          const back = yield* waitForMessages(
            (view) =>
              view.channel?.channelId === general.id && pillsOf(view, question)?.length === 1,
          );
          assert.deepStrictEqual(pillsOf(back, question), [["✅", 1, true]]);
        }),
      );
    }),
  );

  it.effect("needs a connection: fails offline, back as the server has it, Try again works", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, engine, general } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const messages = yield* Messages;
          world.server.mode = "down";
          yield* react(setup, question, "🙏");
          const failed = yield* waitForMessages(
            (view) => (view.channel?.reactionFailures.length ?? 0) > 0,
          );
          assert.deepStrictEqual(failed.channel?.reactionFailures, [
            { messageId: question.id, emoji: "🙏", on: true, problem: "offline" },
          ]);
          assert.deepStrictEqual(pillsOf(failed, question), []);
          assert.strictEqual(failed.channel?.editAvailability, "offline");
          world.server.mode = "up";
          yield* messages.retryReaction(ada.id, engine, general.id, question.id, "🙏");
          yield* waitUntil("the server has it", () => question.reactions.length === 1);
          yield* settleALot;
          const done = yield* waitForPills(question, [["🙏", 1, true]]);
          assert.deepStrictEqual(done.channel?.reactionFailures, []);
          // A failure dismissed leaves the pill as it is.
          world.server.mode = "down";
          yield* react(setup, question, "🙏", false);
          yield* waitForMessages((view) => (view.channel?.reactionFailures.length ?? 0) > 0);
          yield* messages.dismissReactionFailure(ada.id, engine, general.id, question.id, "🙏");
          const dismissed = yield* messages.view;
          assert.deepStrictEqual(dismissed.channel?.reactionFailures, []);
          assert.deepStrictEqual(pillsOf(dismissed, question), [["🙏", 1, true]]);
          assert.isTrue(logged.some((line) => line.includes("A reaction failed")));
          assert.isFalse(logged.some((line) => line.includes(question.id)));
        }),
      );
    }),
  );

  it.effect("says when the message carries the most different emoji", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, hello, messageRoutes } = setup;
      for (const emoji of Array.from("😀😃😄😁😆😅🤣😂🙂🙃😉😊😇🥰😍🤩😘😗😚😙")) {
        messageRoutes.react(hello, grace, emoji, true);
      }
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* react(setup, hello, "🤔");
          const refused = yield* waitForMessages(
            (view) => (view.channel?.reactionFailures.length ?? 0) > 0,
          );
          assert.deepStrictEqual(refused.channel?.reactionFailures, [
            { messageId: hello.id, emoji: "🤔", on: true, problem: "too-many" },
          ]);
          assert.lengthOf(rowOf(refused, hello)?.reactions ?? [], 20);
          // One of the twenty still goes.
          yield* react(setup, hello, "😀");
          const added = yield* waitForMessages(
            (view) => rowOf(view, hello)?.reactions[0]?.count === 2,
          );
          // A newer press of the same emoji would replace the failure; this
          // is another emoji, so it stays until dismissed.
          assert.lengthOf(added.channel?.reactionFailures ?? [], 1);
        }),
      );
    }),
  );

  it.effect(
    "says when the server refuses reacting too fast, and takes a proxy's 429 as offline",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, hello, messageRoutes } = setup;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            messageRoutes.hooks.reactionLimited = "ours";
            yield* react(setup, hello, "🎉");
            const refused = yield* waitForMessages(
              (view) => (view.channel?.reactionFailures.length ?? 0) > 0,
            );
            assert.deepStrictEqual(refused.channel?.reactionFailures, [
              { messageId: hello.id, emoji: "🎉", on: true, problem: "too-fast" },
            ]);
            assert.deepStrictEqual(pillsOf(refused, hello), []);
            messageRoutes.hooks.reactionLimited = "proxy";
            yield* react(setup, hello, "👀");
            const proxied = yield* waitForMessages(
              (view) =>
                view.channel?.reactionFailures.some((failure) => failure.emoji === "👀") === true,
            );
            assert.strictEqual(
              proxied.channel?.reactionFailures.find((failure) => failure.emoji === "👀")?.problem,
              "offline",
            );
          }),
        );
      }),
  );

  it.effect("shows reactions on the open thread's replies, and takes a press there", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, hello, messageRoutes, engine, general } = setup;
      const reply = messageRoutes.reply(hello, grace, "A reply");
      messageRoutes.react(reply, grace, "👀", true);
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const messages = yield* Messages;
          yield* messages.openThread(ada.id, engine, general.id, hello.id);
          yield* waitForMessages((view) => view.channel?.thread?.status === "loaded");
          yield* messages
            .setReaction(ada.id, engine, general.id, reply.id, "👀", true)
            .pipe(Effect.asVoid);
          const shown = yield* messages.view;
          assert.deepStrictEqual(
            shown.channel?.thread?.replies[0]?.reactions.map((reaction) => reaction.count),
            [2],
          );
          const done = yield* waitForMessages(
            (view) =>
              view.channel?.thread?.replies[0]?.reactions[0]?.count === 2 &&
              reactionsSent(world).length === 1,
          );
          yield* settleALot;
          assert.isTrue(done.channel?.thread?.replies[0]?.reactions[0]?.reacted);
          assert.deepStrictEqual(
            reply.reactions.map((reaction) => reaction.person.id),
            [grace.id, ada.id],
          );
        }),
      );
    }),
  );

  it.effect(
    "never asks for counts again, and never takes a history line or a deleted message",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, hello, question, general, messageRoutes } = setup;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const reads = sequenceReads(setup);
            // Grace reacts to Ada's message: the room tells Ada's app.
            messageRoutes.react(question, grace, "❤️", true);
            tellChanged(setup, general.id, question.change ?? 0);
            yield* waitForPills(question, [["❤️", 1, false]]);
            yield* settleALot;
            assert.strictEqual(sequenceReads(setup), reads);
            // A press on a message not on screen does nothing.
            yield* (yield* Messages)
              .setReaction(ada.id, setup.engine, general.id, crypto.randomUUID(), "👍", true)
              .pipe(Effect.asVoid);
            yield* settleALot;
            assert.deepStrictEqual(reactionsSent(world), []);
            assert.isDefined(rowOf(yield* (yield* Messages).view, hello));
          }),
        );
      }),
  );
});

describe("Try again on what did not reach Slack", () => {
  it.effect(
    "asks the server once per press with the account's token, only for a message shown not sent, and says why when it refuses",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, engine, general, question, messageRoutes } = setup;
        const retryPath = `${channelMessagesPath(engine, general.id)}/${question.id}/slack-retry`;
        const asked = () => world.server.requests.filter((request) => request.path === retryPath);
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const messages = yield* Messages;
            // Not shown as not sent: the window is not trusted, nothing goes.
            yield* messages.retrySlackSync(ada.id, engine, general.id, question.id);
            yield* settle;
            assert.strictEqual(asked().length, 0);
            tellChanged(
              setup,
              general.id,
              messageRoutes.markSlackNotSent(question, ada, "unavailable"),
            );
            const marked = yield* waitForMessages(
              (current) => rowOf(current, question)?.slackNotSentReason === "unavailable",
            );
            assert.isTrue(rowOf(marked, question)?.slackNotSent);
            // Another channel's id, or another account's, is refused too.
            yield* messages.retrySlackSync(grace.id, engine, general.id, question.id);
            yield* settle;
            assert.strictEqual(asked().length, 0);
            // Two presses at once send one request, and the view says it is out.
            yield* Effect.all(
              [
                messages.retrySlackSync(ada.id, engine, general.id, question.id),
                messages.retrySlackSync(ada.id, engine, general.id, question.id),
              ],
              { concurrency: "unbounded" },
            );
            yield* settle;
            assert.strictEqual(asked().length, 1);
            assert.strictEqual(asked()[0]?.method, "POST");
            assert.deepStrictEqual((yield* messages.view).channel?.slackRetrying, [question.id]);
            assert.isNull((yield* messages.view).notice);
            // A third press while the outcome is not read yet sends nothing.
            yield* messages.retrySlackSync(ada.id, engine, general.id, question.id);
            yield* settle;
            assert.strictEqual(asked().length, 1);
            // Try again's own stamp: nothing failed, but it is on its way, so
            // the press stays out and nothing says it went.
            messageRoutes.markSlackNotSent(question, null);
            tellChanged(setup, general.id, messageRoutes.markSlackPending(question, ada));
            const onItsWay = yield* waitForMessages(
              (current) => rowOf(current, question)?.slackNotSent === undefined,
            );
            yield* settle;
            assert.deepStrictEqual((yield* messages.view).channel?.slackRetrying, [question.id]);
            assert.isUndefined(onItsWay.channel?.slackSent);
            // The job's end stamps it again with nothing left: "Sent to Slack."
            tellChanged(setup, general.id, messageRoutes.markSlackPending(question, null));
            const sent = yield* waitForMessages(
              (current) => current.channel?.slackSent?.includes(question.id) === true,
            );
            assert.isUndefined(sent.channel?.slackRetrying);
            assert.isUndefined(rowOf(sent, question)?.slackNotSent);
            // Refused: the server's own sentence, and the press ends.
            tellChanged(
              setup,
              general.id,
              messageRoutes.markSlackNotSent(question, ada, "account"),
            );
            yield* waitForMessages((current) => rowOf(current, question)?.slackNotSent === true);
            messageRoutes.slackRetry.refusal = slackAccountNeededRefusal;
            yield* messages.retrySlackSync(ada.id, engine, general.id, question.id);
            yield* settle;
            assert.strictEqual((yield* messages.view).notice, slackAccountNeededRefusal);
            assert.isUndefined((yield* messages.view).channel?.slackRetrying);
          }),
        );
        for (const line of logged) {
          assert.notInclude(line, question.id);
        }
      }),
  );

  it.effect(
    "shows what did not reach Slack from the server's read through to the view: a message's line, and a delete's",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, general, question, messageRoutes } = setup;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            tellChanged(setup, general.id, messageRoutes.markSlackNotSent(question, ada));
            const marked = yield* waitForMessages(
              (current) => rowOf(current, question)?.slackNotSent === true,
            );
            assert.isTrue(rowOf(marked, question)?.slackNotSent);
            // Deleted, and its delete did not reach Slack: listed apart.
            messageRoutes.remove(question);
            tellChanged(setup, general.id, messageRoutes.markSlackNotSent(question, ada));
            const listed = yield* waitForMessages(
              (current) => (current.channel?.slackNotDeleted?.length ?? 0) > 0,
            );
            assert.deepStrictEqual(
              listed.channel?.slackNotDeleted?.map((row) => row.messageId),
              [question.id],
            );
            // Another channel and back: the cache's tombstone brings the line
            // back at once, before any read.
            const channels = yield* Channels;
            yield* channels.select(ada.id, setup.engine, setup.plans.id);
            yield* waitForMessages((current) => current.channel?.channelId === setup.plans.id);
            yield* channels.select(ada.id, setup.engine, general.id);
            const back = yield* waitForMessages(
              (current) =>
                current.channel?.channelId === general.id &&
                (current.channel.slackNotDeleted?.length ?? 0) > 0,
            );
            assert.deepStrictEqual(
              back.channel?.slackNotDeleted?.map((row) => row.messageId),
              [question.id],
            );
            // Try again took: the line goes.
            tellChanged(setup, general.id, messageRoutes.markSlackNotSent(question, null));
            yield* waitForMessages((current) => current.channel?.slackNotDeleted === undefined);
          }),
        );
      }),
  );
});
