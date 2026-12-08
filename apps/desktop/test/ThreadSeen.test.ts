import { assert, describe, it } from "@effect/vitest";
import type { MessagesViewEncoded } from "@zeke/shared";
import { personToken } from "@zeke/shared/mentionTokens";
import { Effect, Random } from "effect";
import { TestClock } from "effect/testing";
import type { Accounts } from "../src/main/accounts/Accounts.ts";
import { afterEach } from "vitest";
import { Cache } from "../src/main/cache/Cache.ts";
import { Channels } from "../src/main/channels/Channels.ts";
import type { Live } from "../src/main/live/Live.ts";
import type { Members } from "../src/main/members/Members.ts";
import { Messages } from "../src/main/messages/Messages.ts";
import { Unread } from "../src/main/unread/Unread.ts";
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
 * Threads' "New" in the main process (`threadSeen.ts`), with the fake
 * server and the fake room standing in for Grace and for Ada's other
 * computer: a reply by someone else makes a thread Ada follows new, her
 * own never does, opening it with the window focused marks it seen, an
 * unfocused window waits, another computer's notice clears it, and a mark
 * the server refuses is undone without a loop.
 */

type Services = Unread | Live | Messages | Channels | Members | Workspaces | Accounts | Cache;

/**
 * Ada, signed in here, owns the Analytical Engine, with Grace as a
 * member. Its "general" holds Grace's "Hello" and Ada's "A question",
 * whose thread Ada follows as its author; #plans, private, has both. The
 * local cache is real, on SQLite files.
 */
const adaWorld = () => {
  const world = makeWorld({ cache: Cache.layer({ folder: makeCacheFolder() }) });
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
  messageRoutes.post(general, grace, "Hello");
  const question = messageRoutes.post(general, ada, "A question");
  const plans = routes.addChannel(engine, "plans", "private", [ada, grace], grace);
  const key = { accountId: ada.id, workspaceId: engine, channelId: general.id };
  return {
    world,
    liveWorld,
    room: liveWorld.room,
    messageRoutes,
    engine,
    general,
    plans,
    question,
    key,
  };
};

type AdaWorld = ReturnType<typeof adaWorld>;

/** No randomness: every pause is exactly its middle value. */
const middleRandom: Random.Random = { nextDoubleUnsafe: () => 0.5, nextIntUnsafe: () => 0 };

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
    return yield* use;
  }).pipe(
    Effect.provide(
      liveLayer(
        world,
        makeWorkspacesWorld(),
        makeMembersWorld(),
        makeChannelsWorld(),
        makeMessagesWorld(),
        liveWorld,
      ),
    ),
    Effect.provideService(Random.Random, middleRandom),
  );

/** Lets background work run, without moving the clock. */
const settleALot = Effect.gen(function* () {
  for (let index = 0; index < 20; index += 1) yield* settle;
});

/** Grace replies in `parent`'s thread on the server, and the room tells Ada's app. */
const graceReplies = (setup: AdaWorld, parent: FakeMessage, text: string) => {
  const reply = setup.messageRoutes.reply(parent, grace, text);
  for (const socket of setup.room.openSockets(setup.engine)) {
    socket.notify({
      _tag: "ChannelMessage",
      channelId: parent.channelId,
      sequence: reply.sequence,
      authorUserId: grace.id,
      inMainList: false,
    });
  }
  return reply;
};

/** The thread line of `parent` in the main list, as the window gets it. */
const lineOf = (view: MessagesViewEncoded, parent: FakeMessage) =>
  view.channel?.messages.find((message) => message.id === parent.id)?.thread ?? null;

/** The marks of threads Ada's app posted, as `[parentId, body]`. */
const threadMarksPosted = (world: TestWorld) =>
  world.server.requests
    .filter((request) => request.method === "POST" && request.path.endsWith("/thread-read"))
    .map((request) => [request.path.split("/").at(-2), request.body]);

/** The channel read positions Ada's app posted. */
const channelReadsPosted = (world: TestWorld) =>
  world.server.requests.filter(
    (request) => request.method === "POST" && /\/channels\/[^/]+\/read$/.test(request.path),
  );

/** Gives the window focus and shows the channel's page, as Electron and the page would. */
const lookAtTheChannel = Effect.gen(function* () {
  const unread = yield* Unread;
  yield* unread.shownPageChanged("channel");
  yield* unread.windowFocusChanged(true);
});

const openThread = (setup: AdaWorld, parent: FakeMessage) =>
  Effect.gen(function* () {
    yield* (yield* Messages).openThread(ada.id, setup.engine, parent.channelId, parent.id);
  });

afterEach(removeCacheFolders);

/** Shows channel `channelId` of the Engine, and waits until its messages loaded. */
const showChannel = (setup: AdaWorld, channelId: string) =>
  Effect.gen(function* () {
    yield* (yield* Channels).select(ada.id, setup.engine, channelId);
    return yield* waitForMessages(
      (current) => current.channel?.channelId === channelId && current.channel.status === "loaded",
    );
  });

describe("A thread's New", () => {
  it.effect("shows for someone else's reply in a thread Ada follows, never for her own", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, messageRoutes } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const reply = graceReplies(setup, question, "An answer");
          const view = yield* waitForMessages(
            (current) => lineOf(current, question)?.replyCount === 1,
          );
          assert.deepInclude(lineOf(view, question), {
            hasNew: true,
            recentRepliers: [{ userId: grace.id, name: grace.name }],
          });
          assert.strictEqual(reply.sequence, 3);

          // Ada's own reply, sent from another computer: seen, never new.
          const own = messageRoutes.reply(question, ada, "Thanks");
          for (const socket of setup.room.openSockets(setup.engine)) {
            socket.notify({
              _tag: "ChannelMessage",
              channelId: question.channelId,
              sequence: own.sequence,
              authorUserId: ada.id,
              inMainList: false,
            });
          }
          const after = yield* waitForMessages(
            (current) => lineOf(current, question)?.replyCount === 2,
          );
          assert.deepInclude(lineOf(after, question), { hasNew: false, lastSeenSequence: 4 });
          // Nothing was marked: the window never had focus.
          assert.deepStrictEqual(threadMarksPosted(world), []);
        }),
      );
    }),
  );

  it.effect("is marked seen once the thread is open and the window focused, not before", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, messageRoutes } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          graceReplies(setup, question, "An answer");
          yield* waitForMessages((current) => lineOf(current, question)?.hasNew === true);
          yield* openThread(setup, question);
          yield* waitForMessages((current) => current.channel?.thread?.status === "loaded");
          yield* settleALot;
          // Unfocused: it waits.
          assert.deepStrictEqual(threadMarksPosted(world), []);
          assert.isTrue(lineOf(yield* (yield* Messages).view, question)?.hasNew);

          yield* lookAtTheChannel;
          const seen = yield* waitForMessages(
            (current) => lineOf(current, question)?.hasNew === false,
          );
          assert.isFalse(seen.channel?.thread?.parent?.thread?.hasNew);
          yield* waitUntil("the mark posted", () => threadMarksPosted(world).length === 1);
          assert.deepStrictEqual(threadMarksPosted(world), [
            [question.id, JSON.stringify({ sequence: 3 })],
          ]);

          // A reply that comes while Ada looks is seen at once.
          graceReplies(setup, question, "And another");
          yield* waitUntil("the second mark posted", () => threadMarksPosted(world).length === 2);
          assert.deepStrictEqual(threadMarksPosted(world)[1], [
            question.id,
            JSON.stringify({ sequence: 4 }),
          ]);
          yield* settleALot;
          const latest = yield* (yield* Messages).view;
          assert.deepInclude(lineOf(latest, question), {
            replyCount: 2,
            hasNew: false,
            lastSeenSequence: 4,
          });
          assert.strictEqual(
            messageRoutes.seenPositions.get(JSON.stringify([question.id, ada.id])),
            4,
          );
          // Nothing more to mark: no loop.
          assert.strictEqual(threadMarksPosted(world).length, 2);
        }),
      );
    }),
  );

  it.effect("in the Threads view marks the thread only, its NEW line where Ada had read", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          graceReplies(setup, question, "An answer");
          const before = yield* waitForMessages(
            (current) => lineOf(current, question)?.hasNew === true,
          );
          const seenBefore = lineOf(before, question)?.lastSeenSequence;
          // The Threads view: the thread alone on screen, the window focused.
          const unread = yield* Unread;
          yield* unread.shownPageChanged("thread");
          yield* unread.windowFocusChanged(true);
          yield* openThread(setup, question);
          yield* waitUntil("the mark posted", () => threadMarksPosted(world).length === 1);
          const seen = yield* waitForMessages(
            (current) => lineOf(current, question)?.hasNew === false,
          );
          // Decided once, before the mark moved what Ada has seen.
          assert.strictEqual(seen.channel?.thread?.newAfterSequence, seenBefore);
          assert.isTrue(seen.channel?.thread?.following);
          yield* settleALot;
          assert.deepStrictEqual(channelReadsPosted(world), []);

          // Back in Chats, the channel's page reads the channel.
          yield* unread.shownPageChanged("channel");
          yield* waitUntil("the channel read", () => channelReadsPosted(world).length > 0);
        }),
      );
    }),
  );

  it.effect("clears when another of Ada's computers saw the thread", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, messageRoutes, room, engine } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          graceReplies(setup, question, "An answer");
          yield* waitForMessages((current) => lineOf(current, question)?.hasNew === true);
          messageRoutes.setSeen(question.id, ada.id, 3);
          // An older notice changes nothing; the newer one clears it.
          for (const socket of room.openSockets(engine)) {
            socket.notify({
              _tag: "ThreadRead",
              channelId: question.channelId,
              parentMessageId: question.id,
              lastSeenSequence: 1,
            });
          }
          yield* settleALot;
          assert.isTrue(lineOf(yield* (yield* Messages).view, question)?.hasNew);
          for (const socket of room.openSockets(engine)) {
            socket.notify({
              _tag: "ThreadRead",
              channelId: question.channelId,
              parentMessageId: question.id,
              lastSeenSequence: 3,
            });
          }
          const cleared = yield* waitForMessages(
            (current) => lineOf(current, question)?.hasNew === false,
          );
          assert.strictEqual(lineOf(cleared, question)?.lastSeenSequence, 3);
          assert.deepStrictEqual(threadMarksPosted(world), []);
        }),
      );
    }),
  );

  it.effect("shows a mark at once, and undoes one the server could not take, with no loop", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, engine, general } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          graceReplies(setup, question, "An answer");
          yield* waitForMessages((current) => lineOf(current, question)?.hasNew === true);
          const held = holdRequests(
            world,
            `/api/workspaces/${engine}/channels/${general.id}/messages/${question.id}/thread-read`,
            { count: 1 },
          );
          yield* openThread(setup, question);
          yield* waitForMessages((current) => current.channel?.thread?.status === "loaded");
          yield* lookAtTheChannel;
          // Shown seen before the server answers.
          yield* waitForMessages((current) => lineOf(current, question)?.hasNew === false);
          yield* waitUntil("the mark held", () => held.held() === 1);
          held.release("fail");
          // Undone, and not posted again by itself (a request that failed
          // on the way never reached the server's record).
          yield* waitForMessages((current) => lineOf(current, question)?.hasNew === true);
          yield* settleALot;
          assert.strictEqual(held.held(), 1);
          assert.strictEqual(threadMarksPosted(world).length, 0);

          // The next trigger (focus back) tries again.
          const unread = yield* Unread;
          yield* unread.windowFocusChanged(false);
          yield* unread.windowFocusChanged(true);
          yield* waitForMessages((current) => lineOf(current, question)?.hasNew === false);
          yield* waitUntil("the mark posted again", () => threadMarksPosted(world).length === 1);
          yield* settleALot;
          assert.isFalse(lineOf(yield* (yield* Messages).view, question)?.hasNew);
        }),
      );
    }),
  );

  it.effect("stays seen when the channel opens again from the cache", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, plans, general } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          graceReplies(setup, question, "An answer");
          yield* waitForMessages((current) => lineOf(current, question)?.hasNew === true);
          yield* openThread(setup, question);
          yield* waitForMessages((current) => current.channel?.thread?.status === "loaded");
          yield* lookAtTheChannel;
          yield* waitUntil("the mark posted", () => threadMarksPosted(world).length === 1);
          yield* settleALot;
          yield* showChannel(setup, plans.id);
          const back = yield* showChannel(setup, general.id);
          assert.deepInclude(lineOf(back, question), { hasNew: false, lastSeenSequence: 3 });
        }),
      );
    }),
  );

  it.effect("stays seen when another computer saw it while the channel was not on screen", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, plans, general, messageRoutes, room, engine } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          graceReplies(setup, question, "An answer");
          yield* waitForMessages((current) => lineOf(current, question)?.hasNew === true);
          yield* showChannel(setup, plans.id);
          messageRoutes.setSeen(question.id, ada.id, 3);
          for (const socket of room.openSockets(engine)) {
            socket.notify({
              _tag: "ThreadRead",
              channelId: general.id,
              parentMessageId: question.id,
              lastSeenSequence: 3,
            });
          }
          yield* settleALot;
          const back = yield* showChannel(setup, general.id);
          assert.deepInclude(lineOf(back, question), { hasNew: false, lastSeenSequence: 3 });
          assert.deepStrictEqual(threadMarksPosted(world), []);
        }),
      );
    }),
  );

  it.effect("waits for the thread's replies before marking it seen, not the parent alone", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, engine, general } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          graceReplies(setup, question, "An answer");
          yield* waitForMessages((current) => lineOf(current, question)?.hasNew === true);
          yield* lookAtTheChannel;
          const held = holdRequests(
            world,
            `/api/workspaces/${engine}/channels/${general.id}/messages/${question.id}/replies`,
            { count: 1 },
          );
          // Opening waits for the page: in its own fiber.
          yield* Effect.forkChild(openThread(setup, question));
          yield* waitUntil("the thread's page held", () => held.held() === 1);
          yield* settleALot;
          // The parent is on screen, its replies are not: nothing marked.
          assert.deepStrictEqual(threadMarksPosted(world), []);
          assert.isTrue(lineOf(yield* (yield* Messages).view, question)?.hasNew);
          held.release();
          yield* waitUntil("the mark posted", () => threadMarksPosted(world).length === 1);
        }),
      );
    }),
  );

  it.effect("does not ask again when the server's answer stops short of the mark", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, engine, general } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          graceReplies(setup, question, "An answer");
          yield* waitForMessages((current) => lineOf(current, question)?.hasNew === true);
          // The server answers every mark of the thread with an older position.
          const path = `/api/workspaces/${engine}/channels/${general.id}/messages/${question.id}/thread-read`;
          const answering = world.server.answer;
          world.server.answer = async (input, init) => {
            if (requestUrl(input).pathname !== path) {
              return answering(input, init);
            }
            world.server.requests.push({
              method: "POST",
              path,
              headers: {},
              body: typeof init?.body === "string" ? init.body : undefined,
            });
            return Response.json({
              _tag: "ThreadReadPosition",
              channelId: general.id,
              parentMessageId: question.id,
              lastSeenSequence: 1,
            });
          };
          yield* openThread(setup, question);
          yield* waitForMessages((current) => current.channel?.thread?.status === "loaded");
          yield* lookAtTheChannel;
          yield* waitUntil("the mark posted", () => threadMarksPosted(world).length === 1);
          yield* settleALot;
          assert.strictEqual(threadMarksPosted(world).length, 1);
          assert.isTrue(lineOf(yield* (yield* Messages).view, question)?.hasNew);
        }),
      );
    }),
  );

  it.effect("heals a seen position changed elsewhere while asleep, at the next live open", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, messageRoutes, room, engine } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          graceReplies(setup, question, "An answer");
          yield* waitForMessages((current) => lineOf(current, question)?.hasNew === true);
          // Seen on the laptop while this app slept: its notice never came.
          messageRoutes.setSeen(question.id, ada.id, 3);
          room.openSockets(engine)[0]?.close(1001);
          yield* settleALot;
          yield* TestClock.adjust(1_000);
          const healed = yield* waitForMessages(
            (current) => lineOf(current, question)?.hasNew === false,
          );
          assert.strictEqual(lineOf(healed, question)?.lastSeenSequence, 3);
          assert.deepStrictEqual(threadMarksPosted(world), []);
        }),
      );
    }),
  );

  it.effect("drops a newer mark shown while an older one failed: it never reached the server", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, engine, general } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          graceReplies(setup, question, "An answer");
          yield* waitForMessages((current) => lineOf(current, question)?.hasNew === true);
          const held = holdRequests(
            world,
            `/api/workspaces/${engine}/channels/${general.id}/messages/${question.id}/thread-read`,
            { count: 1 },
          );
          yield* openThread(setup, question);
          yield* waitForMessages((current) => current.channel?.thread?.status === "loaded");
          yield* lookAtTheChannel;
          // Mark 1 (up to reply 3) is out.
          yield* waitUntil("the first mark held", () => held.held() === 1);
          // A reply arrives while Ada looks: mark 2 (up to reply 4) is shown
          // and waits for the first post.
          graceReplies(setup, question, "And another");
          yield* waitForMessages(
            (current) =>
              lineOf(current, question)?.replyCount === 2 &&
              lineOf(current, question)?.hasNew === false,
          );
          held.release("fail");
          // Both undone: the line shows New again, as the server still says.
          yield* waitForMessages((current) => lineOf(current, question)?.hasNew === true);
          yield* settleALot;
          assert.isTrue(lineOf(yield* (yield* Messages).view, question)?.hasNew);
          // Mark 2 was never posted (the held request failed on the way).
          assert.deepStrictEqual(threadMarksPosted(world), []);
        }),
      );
    }),
  );

  it.effect(
    "opening a thread Ada does not follow marks nothing; a reply naming her follows it",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, messageRoutes, general } = setup;
        const hello = messageRoutes.messagesOf(general.id)[0];
        if (hello === undefined) throw new Error("No message");
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            graceReplies(setup, hello, "Talking to myself");
            const notFollowed = yield* waitForMessages(
              (current) => lineOf(current, hello)?.replyCount === 1,
            );
            assert.deepInclude(lineOf(notFollowed, hello), { following: false, hasNew: false });
            yield* lookAtTheChannel;
            yield* openThread(setup, hello);
            yield* waitForMessages((current) => current.channel?.thread?.status === "loaded");
            yield* settleALot;
            assert.deepStrictEqual(threadMarksPosted(world), []);
            yield* (yield* Messages).closeThread(ada.id, setup.engine, general.id);

            // Grace names Ada in a reply: Ada follows the thread, and it is new.
            graceReplies(setup, hello, `${personToken(ada.id)}, what do you think?`);
            const named = yield* waitForMessages(
              (current) => lineOf(current, hello)?.replyCount === 2,
            );
            assert.deepInclude(lineOf(named, hello), {
              following: true,
              lastSeenSequence: 0,
              hasNew: true,
            });
          }),
        );
      }),
  );

  it.effect(
    "stays unfollowed when a mark answers, or another computer saw it, after an unfollow",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, messageRoutes, general, room, engine, key } = setup;
        const hello = messageRoutes.messagesOf(general.id)[0];
        if (hello === undefined) throw new Error("No message");
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            // Grace names Ada in a reply: Ada follows Grace's thread, and it is new.
            graceReplies(setup, hello, `${personToken(ada.id)}, what do you think?`);
            yield* waitForMessages((current) => lineOf(current, hello)?.hasNew === true);
            // The server takes the mark at once, but its answer is held.
            const path = `/api/workspaces/${engine}/channels/${general.id}/messages/${hello.id}/thread-read`;
            const answering = world.server.answer;
            const release = Promise.withResolvers<void>();
            let marksTaken = 0;
            world.server.answer = async (input, init) => {
              if (requestUrl(input).pathname !== path) {
                return answering(input, init);
              }
              marksTaken += 1;
              const answer = await answering(input, init);
              await release.promise;
              return answer;
            };
            yield* openThread(setup, hello);
            yield* waitForMessages((current) => current.channel?.thread?.status === "loaded");
            yield* lookAtTheChannel;
            yield* waitUntil("the mark taken", () => marksTaken === 1);
            const seenByTheMark = messageRoutes.seenPositions.get(
              JSON.stringify([hello.id, ada.id]),
            );
            assert.isDefined(seenByTheMark);

            // Ada unfollows before the mark's answer lands.
            messageRoutes.seenPositions.delete(JSON.stringify([hello.id, ada.id]));
            const messages = yield* Messages;
            yield* messages.threadFollowed(key, hello.id, false, 0);
            yield* waitForMessages((current) => lineOf(current, hello)?.following === false);

            release.resolve();
            for (const socket of room.openSockets(engine)) {
              socket.notify({
                _tag: "ThreadRead",
                channelId: hello.channelId,
                parentMessageId: hello.id,
                lastSeenSequence: seenByTheMark ?? 0,
              });
            }
            yield* settleALot;
            const view = yield* messages.view;
            assert.isFalse(lineOf(view, hello)?.following);
            assert.isFalse(view.channel?.thread?.following);
            assert.isFalse(view.channel?.thread?.parent?.thread?.following);
            const cached = yield* (yield* Cache).newestMessages(key, 50);
            const cachedParent = cached?.messages.find((message) => message.id === hello.id);
            assert.isFalse(cachedParent?.thread?.following);
          }),
        );
      }),
  );

  it.effect(
    "remembers explicit follow and unfollow choices when closing and reopening a 0-reply parent",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, messageRoutes, general, question, key } = setup;
        // Grace wrote message 0 (`Hello`), and `question` is Ada's own 0-reply parent.
        const gracesParent = messageRoutes.messagesOf(general.id)[0];
        if (gracesParent === undefined) throw new Error("No message");
        const adasParent = question;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const messages = yield* Messages;
            // Follow Grace's 0-reply message, close it, and reopen it.
            yield* openThread(setup, gracesParent);
            yield* waitForMessages((current) => current.channel?.thread?.status === "loaded");
            assert.isFalse((yield* messages.view).channel?.thread?.following);
            yield* messages.threadFollowed(key, gracesParent.id, true, 0);
            assert.isTrue((yield* messages.view).channel?.thread?.following);
            yield* messages.closeThread(key.accountId, key.workspaceId, key.channelId);
            yield* openThread(setup, gracesParent);
            yield* waitForMessages((current) => current.channel?.thread?.status === "loaded");
            assert.isTrue((yield* messages.view).channel?.thread?.following);

            // Unfollow Ada's own 0-reply message, close it, and reopen it.
            yield* messages.closeThread(key.accountId, key.workspaceId, key.channelId);
            yield* openThread(setup, adasParent);
            yield* waitForMessages((current) => current.channel?.thread?.status === "loaded");
            assert.isTrue((yield* messages.view).channel?.thread?.following);
            yield* messages.threadFollowed(key, adasParent.id, false, 0);
            assert.isFalse((yield* messages.view).channel?.thread?.following);
            yield* messages.closeThread(key.accountId, key.workspaceId, key.channelId);
            yield* openThread(setup, adasParent);
            yield* waitForMessages((current) => current.channel?.thread?.status === "loaded");
            assert.isFalse((yield* messages.view).channel?.thread?.following);
          }),
        );
      }),
  );

  it.effect(
    "keeps the history scrolled back to across a reconnect, and still heals a seen position",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, messageRoutes, room, engine, general } = setup;
        // A long channel, with Ada's thread near its end.
        messageRoutes.postMany(general, grace, 120);
        const late = messageRoutes.post(general, ada, "A late question");
        const path = `/api/workspaces/${engine}/channels/${general.id}/messages`;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const reply = graceReplies(setup, late, "An answer");
            yield* waitForMessages((current) => lineOf(current, late)?.hasNew === true);
            // Ada scrolls back: an older page joins the run.
            const messages = yield* Messages;
            yield* messages.loadOlder(ada.id, engine, general.id);
            const scrolledBack = yield* waitForMessages(
              (current) => (current.channel?.messages.length ?? 0) > 50,
            );
            const firstBefore = scrolledBack.channel?.messages[0]?.sequence;
            // While the app sleeps: three messages, and the thread seen elsewhere.
            messageRoutes.postMany(general, grace, 3);
            messageRoutes.setSeen(late.id, ada.id, reply.sequence);
            room.openSockets(engine)[0]?.close(1001);
            yield* settleALot;
            yield* TestClock.adjust(1_000);
            const healed = yield* waitForMessages(
              (current) =>
                lineOf(current, late)?.hasNew === false &&
                current.channel?.messages.at(-1)?.sequence === reply.sequence + 3,
            );
            // The older rows stay, the missed messages came by the feed page.
            assert.strictEqual(healed.channel?.messages[0]?.sequence, firstBefore);
            assert.strictEqual(
              healed.channel?.messages.length,
              (scrolledBack.channel?.messages.length ?? 0) + 3,
            );
            const queries = world.server.requests
              .filter((request) => request.method === "GET" && request.path.split("?")[0] === path)
              .map((request) => request.path.split("?")[1] ?? "");
            assert.include(queries, `positions=1&afterPosition=${reply.position}&limit=100`);
          }),
        );
      }),
  );
});
