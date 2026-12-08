import { assert, describe, it } from "@effect/vitest";
import {
  channelUnreadPath,
  leaveChannelPath,
  MarkChannelUnreadRequest,
  type UnreadView,
} from "@zeke/shared";
import { hereToken, personToken } from "@zeke/shared/mentionTokens";
import { Effect, Fiber, Random, Schema } from "effect";
import { TestClock } from "effect/testing";
import type { Accounts } from "../src/main/accounts/Accounts.ts";
import { Channels } from "../src/main/channels/Channels.ts";
import type { Live } from "../src/main/live/Live.ts";
import type { Members } from "../src/main/members/Members.ts";
import { Messages } from "../src/main/messages/Messages.ts";
import { Unread } from "../src/main/unread/Unread.ts";
import { markTrailingAfter } from "../src/main/unread/unreadLists.ts";
import { encodeUnreadView, makeUnreadIpcHandlers } from "../src/main/unread/unreadIpc.ts";
import { IpcChannel } from "../src/ipc.ts";
import type { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  grace,
  holdRequests,
  makeWorld,
  requestUrl,
  sealForTest,
  settle,
  type TestUser,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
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
 * Unread marks in the main process, with the fake server and the fake room
 * standing in for the other person: Grace writes on the fake server, the
 * room tells Ada's app, and Ada's app counts, marks read and clears.
 */

type Services = Unread | Live | Messages | Channels | Members | Workspaces | Accounts;

/**
 * Ada, signed in here, owns the Analytical Engine, with Grace as a member,
 * and is a member of Compilers. The Engine has "general" (Grace's message,
 * then Ada's, neither read), and #plans, private, with both, empty.
 * Compilers has its "general", empty.
 */
const adaWorld = () => {
  const world = makeWorld();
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
  const compilers = world.server.addWorkspace("Compilers", [
    [grace, "owner"],
    [ada, "member"],
  ]);
  const workspaceOf = (id: string) => {
    const found = world.server.workspaces.find((candidate) => candidate.id === id);
    if (found === undefined) throw new Error("No workspace");
    return found;
  };
  const general = routes.generalOf(workspaceOf(engine));
  const compilersGeneral = routes.generalOf(workspaceOf(compilers));
  const plans = routes.addChannel(engine, "plans", "private", [ada, grace], grace);
  messageRoutes.post(general, grace, "Hello from Grace");
  messageRoutes.post(general, ada, "Hello from Ada");
  return {
    world,
    liveWorld,
    room: liveWorld.room,
    messageRoutes,
    engine,
    compilers,
    general,
    compilersGeneral,
    plans,
  };
};

type AdaWorld = ReturnType<typeof adaWorld>;

/** No randomness: every pause is exactly its middle value. */
const middleRandom: Random.Random = { nextDoubleUnsafe: () => 0.5, nextIntUnsafe: () => 0 };

/** Runs `use` once start-up has settled and both of Ada's connections are open. */
const run = <A, E>(
  world: TestWorld,
  liveWorld: LiveWorld,
  use: (unread: Unread["Service"]) => Effect.Effect<A, E, Services>,
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces((view) =>
      view.accounts.every((account) => account.status !== "loading"),
    );
    yield* waitForChannels((view) => view.workspace?.status === "loaded");
    yield* waitForMessages((view) => view.channel?.status === "loaded");
    yield* waitUntil("both connections open", () => liveWorld.room.openSockets().length === 2);
    yield* waitForLive((view) => view.workspace?.connection === "connected");
    return yield* use(yield* Unread);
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
  for (let index = 0; index < 10; index += 1) yield* settle;
});

/** Waits until the unread view satisfies `done`. */
const waitForUnread = (done: (view: UnreadView) => boolean) =>
  Effect.gen(function* () {
    const unread = yield* Unread;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = yield* unread.view;
      if (done(view)) return view;
      yield* settle;
    }
    return yield* Effect.die(
      new Error(`The unread view never got there: ${JSON.stringify(yield* unread.view)}`),
    );
  });

/** The unread count of `channelId` in `workspaceId`, 0 when read, from `view`. */
const countIn = (view: UnreadView, workspaceId: string, channelId: string) =>
  view.workspaces
    .find((workspace) => workspace.workspaceId === workspaceId)
    ?.channels.find((channel) => channel.channelId === channelId)?.unreadCount ?? 0;

const hasUnreadIn = (view: UnreadView, workspaceId: string) =>
  (view.workspaces.find((workspace) => workspace.workspaceId === workspaceId)?.channels.length ??
    0) > 0;

/** The read marks Ada's app posted, as `[channelId, sequence]`. */
const marksPosted = (world: TestWorld) =>
  world.server.requests
    .filter((request) => request.method === "POST" && request.path.endsWith("/read"))
    .map((request) => [request.path.split("/").at(-2), request.body]);

/** Grace writes `text` in `channel` on the server, and the room tells Ada's app of it. */
const graceWrites = (
  { messageRoutes, room }: AdaWorld,
  workspaceId: string,
  channel: Parameters<AdaWorld["messageRoutes"]["post"]>[0],
  text: string,
): FakeMessage => {
  const message = messageRoutes.post(channel, grace, text);
  tell(room, workspaceId, channel.id, message.sequence, grace);
  return message;
};

/** The room tells Ada's app that `author` wrote message `sequence` in the main list. */
const tell = (
  room: AdaWorld["room"],
  workspaceId: string,
  channelId: string,
  sequence: number,
  author: TestUser,
  inMainList = true,
) => {
  for (const socket of room.openSockets(workspaceId)) {
    socket.notify({
      _tag: "ChannelMessage",
      channelId,
      sequence,
      authorUserId: author.id,
      inMainList,
    });
  }
};

describe("Unread marks", () => {
  it.effect("count what someone else wrote in any workspace, from the server's answer on", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, engine, compilers, general, compilersGeneral, plans } = setup;
      yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          // The catch-up's answer: Grace's message in general is unread.
          let view = yield* waitForUnread((current) => countIn(current, engine, general.id) === 1);
          assert.isTrue(hasUnreadIn(view, engine));
          assert.isFalse(hasUnreadIn(view, compilers));

          graceWrites(setup, engine, plans, "In plans");
          view = yield* waitForUnread((current) => countIn(current, engine, plans.id) === 1);
          // A workspace not on screen gets its mark too.
          graceWrites(setup, compilers, compilersGeneral, "Over here");
          view = yield* waitForUnread((current) => hasUnreadIn(current, compilers));
          assert.strictEqual(countIn(view, compilers, compilersGeneral.id), 1);
          // The window has no focus here: nothing was marked read.
          assert.deepStrictEqual(marksPosted(world), []);
          // The window gets the same view, whatever it sends, and the
          // pushes carried it too; none holds a token.
          const handlers = yield* makeUnreadIpcHandlers;
          const answer = yield* handlers[IpcChannel.getUnread]({ accountId: "someone else" });
          assert.deepStrictEqual(answer, encodeUnreadView(view));
          assert.deepStrictEqual(liveWorld.unreadViews.at(-1), view);
          assert.notInclude(
            JSON.stringify(liveWorld.unreadViews),
            world.server.sessions.keys().next().value ?? "-",
          );
        }),
      );
    }),
  );

  it.effect("never count Ada's own messages, plain replies, history lines or a notice twice", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, engine, plans, messageRoutes } = setup;
      yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          yield* waitForUnread((current) => current.workspaces.length === 2);
          const own = messageRoutes.post(plans, ada, "Mine");
          tell(setup.room, engine, plans.id, own.sequence, ada);
          const parent = graceWrites(setup, engine, plans, "Parent");
          yield* waitForUnread((current) => countIn(current, engine, plans.id) === 1);
          const reply = messageRoutes.reply(parent, grace, "A plain reply");
          tell(setup.room, engine, plans.id, reply.sequence, grace, false);
          // A history line's notice says nothing about who wrote it.
          const line = messageRoutes.post(plans, grace, "", crypto.randomUUID(), {
            people: [ada],
            sharedHistory: false,
          });
          for (const socket of setup.room.openSockets(engine)) {
            socket.notify({ _tag: "ChannelMessage", channelId: plans.id, sequence: line.sequence });
          }
          // The same notice again, and one older.
          tell(setup.room, engine, plans.id, parent.sequence, grace);
          tell(setup.room, engine, plans.id, reply.sequence, grace);
          yield* settleALot;
          assert.strictEqual(countIn(yield* (yield* Unread).view, engine, plans.id), 1);
          // The history line's notice, which says nothing about who wrote
          // it, asked the server once; the next message counts.
          const next = messageRoutes.post(plans, grace, "Next");
          tell(setup.room, engine, plans.id, next.sequence, grace);
          yield* waitForUnread((current) => countIn(current, engine, plans.id) === 2);
          assert.deepStrictEqual(
            world.server.requests.filter((request) =>
              request.path.split("?")[0]?.endsWith(`/${engine}/channel-sequences`),
            ).length,
            2,
            "the catch-up's, and one for the history line",
          );
        }),
      );
    }),
  );

  it.effect("count mentions of Ada from notices, and ask the server about <!here>", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, engine, plans, messageRoutes, room } = setup;
      const mentionsIn = (view: UnreadView) =>
        view.workspaces
          .find((workspace) => workspace.workspaceId === engine)
          ?.channels.find((channel) => channel.channelId === plans.id)?.mentionCount ?? 0;
      const notify = (sequence: number, mentions: { userIds: Array<string>; here: boolean }) => {
        for (const socket of room.openSockets(engine)) {
          socket.notify({
            _tag: "ChannelMessage",
            channelId: plans.id,
            sequence,
            authorUserId: grace.id,
            inMainList: true,
            mentions: { channel: false, ...mentions },
          });
        }
      };
      const sequencesAsked = () =>
        world.server.requests.filter((request) =>
          request.path.split("?")[0]?.endsWith(`/${engine}/channel-sequences`),
        ).length;
      yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          yield* waitForUnread((current) => current.workspaces.length === 2);
          const asked = sequencesAsked();
          const named = messageRoutes.post(plans, grace, `Look ${personToken(ada.id)}`);
          notify(named.sequence, { userIds: [ada.id], here: false });
          yield* waitForUnread((current) => mentionsIn(current) === 1);
          assert.strictEqual(sequencesAsked(), asked);
          const here = messageRoutes.post(plans, grace, `${hereToken} lunch`);
          notify(here.sequence, { userIds: [], here: true });
          // The server says whether she was online; this one counts her.
          yield* waitForUnread((current) => mentionsIn(current) === 2);
          assert.strictEqual(sequencesAsked(), asked + 1);
        }),
      );
    }),
  );

  it.effect("mark the channel on screen read only while the window has focus", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, engine, general, plans, messageRoutes } = setup;
      yield* run(world, liveWorld, (unread) =>
        Effect.gen(function* () {
          yield* waitForUnread((current) => countIn(current, engine, general.id) === 1);
          // General is on screen, its page shown: focus marks it read, up to what was counted.
          yield* unread.shownPageChanged("channel");
          yield* unread.windowFocusChanged(true);
          let view = yield* waitForUnread((current) => countIn(current, engine, general.id) === 0);
          // The "NEW" line follows the read position from before.
          assert.deepStrictEqual(view.newLine, {
            accountId: ada.id,
            workspaceId: engine,
            channelId: general.id,
            afterSequence: 0,
          });
          yield* waitUntil("the mark is posted", () => marksPosted(world).length === 1);
          assert.deepStrictEqual(marksPosted(world), [
            [general.id, JSON.stringify({ sequence: 2 })],
          ]);
          assert.strictEqual(messageRoutes.readPositionOf(general.id, ada.id), 2);

          // A message that arrives while she looks is read at once, with no new line.
          graceWrites(setup, engine, general, "While you look");
          yield* waitUntil("marked at once", () => marksPosted(world).length === 2);
          view = yield* unread.view;
          assert.strictEqual(countIn(view, engine, general.id), 0);
          assert.strictEqual(view.newLine?.afterSequence, 0);

          // Without focus, plans stays unread on screen until focus comes back.
          yield* unread.windowFocusChanged(false);
          graceWrites(setup, engine, plans, "Plans one");
          yield* waitForUnread((current) => countIn(current, engine, plans.id) === 1);
          yield* (yield* Channels).select(ada.id, engine, plans.id);
          yield* waitForMessages((current) => current.channel?.channelId === plans.id);
          yield* settleALot;
          view = yield* unread.view;
          assert.strictEqual(countIn(view, engine, plans.id), 1);
          // Another channel ended general's line, and none is drawn without focus.
          assert.isNull(view.newLine);
          assert.lengthOf(marksPosted(world), 2);
          yield* unread.windowFocusChanged(true);
          view = yield* waitForUnread((current) => countIn(current, engine, plans.id) === 0);
          assert.deepStrictEqual(view.newLine?.channelId, plans.id);
          assert.strictEqual(view.newLine?.afterSequence, 0);
          yield* waitUntil("plans is posted", () => marksPosted(world).length === 3);

          // Back to general, which is read: no line this time.
          yield* (yield* Channels).select(ada.id, engine, general.id);
          yield* settleALot;
          assert.isNull((yield* unread.view).newLine);

          // With Members shown in place of the channel, nothing is marked.
          yield* unread.shownPageChanged("other");
          graceWrites(setup, engine, general, "While on Members");
          yield* waitForUnread((current) => countIn(current, engine, general.id) === 1);
          yield* settleALot;
          assert.lengthOf(marksPosted(world), 3);
          yield* unread.shownPageChanged("channel");
          yield* waitForUnread((current) => countIn(current, engine, general.id) === 0);
          yield* waitUntil("general is posted again", () => marksPosted(world).length === 4);
        }),
      );
    }),
  );

  it.effect("clear what another of Ada's computers read, and ask again for what it leaves", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, engine, plans, messageRoutes, room } = setup;
      const sequencesAsked = () =>
        world.server.requests.filter((request) =>
          request.path.split("?")[0]?.endsWith(`/${engine}/channel-sequences`),
        ).length;
      yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          yield* waitForUnread((current) => current.workspaces.length === 2);
          graceWrites(setup, engine, plans, "One");
          graceWrites(setup, engine, plans, "Two");
          graceWrites(setup, engine, plans, "Three");
          yield* waitForUnread((current) => countIn(current, engine, plans.id) === 3);
          const askedBefore = sequencesAsked();

          // Read up to the second elsewhere: how many that leaves is the server's to say.
          messageRoutes.setReadPosition(plans.id, ada.id, 2);
          for (const socket of room.openSockets(engine)) {
            socket.notify({ _tag: "ChannelRead", channelId: plans.id, lastReadSequence: 2 });
          }
          yield* waitForUnread((current) => countIn(current, engine, plans.id) === 1);
          assert.strictEqual(sequencesAsked(), askedBefore + 1);

          // Read to the end elsewhere: cleared here with no request.
          messageRoutes.setReadPosition(plans.id, ada.id, 3);
          for (const socket of room.openSockets(engine)) {
            socket.notify({ _tag: "ChannelRead", channelId: plans.id, lastReadSequence: 3 });
          }
          yield* waitForUnread((current) => countIn(current, engine, plans.id) === 0);
          yield* settleALot;
          assert.strictEqual(sequencesAsked(), askedBefore + 1);
          assert.deepStrictEqual(marksPosted(world), []);
        }),
      );
    }),
  );

  it.effect("put a count right from the next answer when notices were lost", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, engine, plans, messageRoutes, room } = setup;
      yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          yield* waitForUnread((current) => current.workspaces.length === 2);
          // Two messages whose notices never arrived.
          messageRoutes.post(plans, grace, "Lost one");
          messageRoutes.post(plans, grace, "Lost two");
          yield* settleALot;
          assert.strictEqual(countIn(yield* (yield* Unread).view, engine, plans.id), 0);
          // The connection drops and opens again: its catch-up brings both.
          room.openSockets(engine)[0]?.close(1001);
          yield* settleALot;
          yield* TestClock.adjust(1_000);
          yield* waitForUnread((current) => countIn(current, engine, plans.id) === 2);
        }),
      );
    }),
  );

  it.effect("undo a mark that fails, and post it again at the next trigger, not before", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, engine, general, messageRoutes } = setup;
      const reads = holdRequests(world, `/api/workspaces/${engine}/channels/${general.id}/read`, {
        count: 1,
      });
      yield* run(world, liveWorld, (unread) =>
        Effect.gen(function* () {
          yield* waitForUnread((current) => countIn(current, engine, general.id) === 1);
          yield* unread.shownPageChanged("channel");
          yield* unread.windowFocusChanged(true);
          // Shown read at once, while the mark is out.
          yield* waitForUnread((current) => countIn(current, engine, general.id) === 0);
          yield* waitUntil("the mark is out", () => reads.held() === 1);
          reads.release("fail");
          // Undone: the count comes back, and nothing is posted again by itself.
          yield* waitForUnread((current) => countIn(current, engine, general.id) === 1);
          yield* settleALot;
          assert.deepStrictEqual(marksPosted(world), []);
          assert.strictEqual(messageRoutes.readPositionOf(general.id, ada.id), 0);
          // Focus coming back is a trigger.
          yield* unread.windowFocusChanged(false);
          yield* unread.windowFocusChanged(true);
          yield* waitUntil("posted again", () => marksPosted(world).length === 1);
          yield* waitForUnread((current) => countIn(current, engine, general.id) === 0);
          assert.strictEqual(messageRoutes.readPositionOf(general.id, ada.id), 2);
        }),
      );
    }),
  );

  it.effect(`mark a position trailing by ${markTrailingAfter} with nothing unread`, () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, engine, plans, messageRoutes, room } = setup;
      yield* run(world, liveWorld, (unread) =>
        Effect.gen(function* () {
          yield* waitForUnread((current) => current.workspaces.length === 2);
          yield* (yield* Channels).select(ada.id, engine, plans.id);
          yield* waitForMessages((current) => current.channel?.channelId === plans.id);
          yield* settleALot;
          yield* unread.shownPageChanged("channel");
          yield* unread.windowFocusChanged(true);
          // Ada writes in plans, from another computer: nothing is unread.
          for (let index = 0; index < markTrailingAfter; index += 1) {
            const own = messageRoutes.post(plans, ada, `Mine ${index}`);
            tell(room, engine, plans.id, own.sequence, ada);
            yield* settle;
          }
          yield* waitUntil("plans is marked", () => marksPosted(world).length === 1);
          assert.deepStrictEqual(marksPosted(world), [
            [plans.id, JSON.stringify({ sequence: markTrailingAfter })],
          ]);
          assert.strictEqual(countIn(yield* unread.view, engine, plans.id), 0);
        }),
      );
    }),
  );

  it.effect("stop counting a channel Ada leaves, at once", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, engine, plans } = setup;
      yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          yield* waitForUnread((current) => current.workspaces.length === 2);
          graceWrites(setup, engine, plans, "In plans");
          yield* waitForUnread((current) => countIn(current, engine, plans.id) === 1);
          yield* (yield* Channels).leave(ada.id, engine, plans.id);
          yield* waitForUnread((current) => countIn(current, engine, plans.id) === 0);
        }),
      );
    }),
  );
});

const decodeMarkUnread = Schema.decodeUnknownSync(Schema.fromJsonString(MarkChannelUnreadRequest));

/** The marks unread Ada's app posted, as `[channelId, messageId]`. */
const unreadMarksPosted = (world: TestWorld) =>
  unreadBodies(world).map(({ channelId, body }) => [channelId, body.messageId]);

const unreadBodies = (world: TestWorld) =>
  world.server.requests
    .filter((request) => request.method === "POST" && request.path.endsWith("/unread"))
    .map((request) => ({
      channelId: request.path.split("/").at(-2),
      body: decodeMarkUnread(request.body),
    }));

/** The `markId` of the latest mark unread Ada's app posted. */
const lastMarkId = (world: TestWorld) => {
  const markId = unreadBodies(world).at(-1)?.body.markId;
  assert.isString(markId);
  return markId ?? "";
};

/**
 * Holds the answers to Ada's marks unread of `channelId` until released:
 * the fake server stores each mark at once, as the real one does before
 * its answer reaches the app, so the room's echo can come first.
 */
const delayUnreadAnswers = (world: TestWorld, workspaceId: string, channelId: string) => {
  const answering = world.server.answer;
  const release = Promise.withResolvers<void>();
  let delayed = 0;
  world.server.answer = async (input, init) => {
    if (
      requestUrl(input).pathname !== `/api/workspaces/${workspaceId}/channels/${channelId}/unread`
    ) {
      return answering(input, init);
    }
    const answer = await answering(input, init);
    delayed += 1;
    await release.promise;
    return answer;
  };
  return { release: () => release.resolve(), delayed: () => delayed };
};

/** The room tells Ada's app that she marked `channelId` unread, as mark `markId`, at `position`. */
const tellUnread = (
  room: AdaWorld["room"],
  workspaceId: string,
  channelId: string,
  markId: string,
  position: {
    readonly lastReadSequence: number;
    readonly latestSequence: number;
    readonly unreadCount: number;
    readonly mentionCount: number;
  },
) => {
  for (const socket of room.openSockets(workspaceId)) {
    socket.notify({ _tag: "ChannelUnread", channelId, markId, ...position });
  }
};

describe("Mark unread", () => {
  it.effect(
    "moves the channel on screen back, and keeps it unread until Ada sends there or leaves",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, engine, general, plans, messageRoutes, room } = setup;
        const key = { accountId: ada.id, workspaceId: engine, channelId: general.id };
        yield* run(world, liveWorld, (unread) =>
          Effect.gen(function* () {
            yield* waitForUnread((current) => countIn(current, engine, general.id) === 1);
            yield* unread.shownPageChanged("channel");
            yield* unread.windowFocusChanged(true);
            yield* waitForUnread((current) => countIn(current, engine, general.id) === 0);
            const three = graceWrites(setup, engine, general, "Three");
            graceWrites(setup, engine, general, "Four");
            yield* waitUntil("both read at once", () =>
              marksPosted(world).some(
                ([, body]) => body === JSON.stringify({ sequence: three.sequence + 1 }),
              ),
            );
            yield* settleALot;
            const readMarks = marksPosted(world).length;

            // Through the window's call, as More's "Mark unread" and U send it.
            const handlers = yield* makeUnreadIpcHandlers;
            yield* handlers[IpcChannel.markUnread]({ ...key, messageId: three.id });
            let view = yield* waitForUnread(
              (current) => countIn(current, engine, general.id) === 2,
            );
            assert.deepStrictEqual(view.newLine, { ...key, afterSequence: three.sequence - 1 });
            yield* waitUntil(
              "the mark unread is posted",
              () => unreadMarksPosted(world).length === 1,
            );
            assert.deepStrictEqual(unreadMarksPosted(world), [[general.id, three.id]]);
            assert.strictEqual(
              messageRoutes.readPositionOf(general.id, ada.id),
              three.sequence - 1,
            );
            // The window's push carried it too (the sidebar and the Dock follow it).
            assert.strictEqual(countIn(liveWorld.unreadViews.at(-1)!, engine, general.id), 2);

            // Watching it, with focus coming back and a new message, marks nothing.
            yield* unread.windowFocusChanged(false);
            yield* unread.windowFocusChanged(true);
            graceWrites(setup, engine, general, "Five");
            view = yield* waitForUnread((current) => countIn(current, engine, general.id) === 3);
            yield* settleALot;
            assert.lengthOf(marksPosted(world), readMarks);
            assert.strictEqual(view.newLine?.afterSequence, three.sequence - 1);

            // Ada's own message there reads it.
            const mine = messageRoutes.post(general, ada, "Mine");
            tell(room, engine, general.id, mine.sequence, ada);
            yield* waitForUnread((current) => countIn(current, engine, general.id) === 0);
            yield* waitUntil("read again", () => marksPosted(world).length === readMarks + 1);

            // Marked again, then left and opened again: read.
            yield* unread.markUnread(key, three.id);
            yield* waitForUnread((current) => countIn(current, engine, general.id) > 0);
            yield* (yield* Channels).select(ada.id, engine, plans.id);
            yield* waitForMessages((current) => current.channel?.channelId === plans.id);
            yield* settleALot;
            assert.isTrue(countIn(yield* unread.view, engine, general.id) > 0);
            yield* (yield* Channels).select(ada.id, engine, general.id);
            yield* waitForUnread((current) => countIn(current, engine, general.id) === 0);
            yield* waitUntil("read on return", () => marksPosted(world).length === readMarks + 2);
          }),
        );
      }),
  );

  it.effect("does nothing for a channel not on screen, or a call that is not valid", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, engine, general, plans } = setup;
      yield* run(world, liveWorld, (unread) =>
        Effect.gen(function* () {
          yield* waitForUnread((current) => current.workspaces.length === 2);
          const planned = graceWrites(setup, engine, plans, "In plans");
          yield* waitForUnread((current) => countIn(current, engine, plans.id) === 1);
          const handlers = yield* makeUnreadIpcHandlers;
          // Plans is not on screen (general is).
          yield* handlers[IpcChannel.markUnread]({
            accountId: ada.id,
            workspaceId: engine,
            channelId: plans.id,
            messageId: planned.id,
          });
          for (const input of [
            undefined,
            { accountId: ada.id, workspaceId: engine, channelId: general.id },
            { accountId: ada.id, workspaceId: engine, channelId: general.id, messageId: "x" },
            { accountId: ada.id, workspaceId: "x", channelId: general.id, messageId: planned.id },
            { accountId: ada.id, workspaceId: engine, channelId: "x", messageId: planned.id },
            { accountId: "a b", workspaceId: engine, channelId: general.id, messageId: planned.id },
          ]) {
            yield* handlers[IpcChannel.markUnread](input);
          }
          yield* settleALot;
          assert.deepStrictEqual(unreadMarksPosted(world), []);
          assert.strictEqual(countIn(yield* unread.view, engine, plans.id), 1);
        }),
      );
    }),
  );

  it.effect("lets the channel be read again when the server refuses the mark", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, engine, general } = setup;
      const key = { accountId: ada.id, workspaceId: engine, channelId: general.id };
      yield* run(world, liveWorld, (unread) =>
        Effect.gen(function* () {
          yield* unread.shownPageChanged("channel");
          yield* unread.windowFocusChanged(true);
          yield* waitForUnread((current) => countIn(current, engine, general.id) === 0);
          // Not a message of general: the server's one 404.
          yield* unread.markUnread(key, crypto.randomUUID());
          yield* waitUntil("the mark is posted", () => unreadMarksPosted(world).length === 1);
          yield* settleALot;
          graceWrites(setup, engine, general, "After");
          yield* waitUntil("read at once again", () =>
            marksPosted(world).some(([, body]) => body === JSON.stringify({ sequence: 3 })),
          );
          assert.strictEqual(countIn(yield* unread.view, engine, general.id), 0);
        }),
      );
    }),
  );

  it.effect(
    "takes another computer's mark unread, with its counts, asking the server nothing",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, engine, plans, room } = setup;
        const sequencesAsked = () =>
          world.server.requests.filter((request) =>
            request.path.split("?")[0]?.endsWith(`/${engine}/channel-sequences`),
          ).length;
        yield* run(world, liveWorld, () =>
          Effect.gen(function* () {
            yield* waitForUnread((current) => current.workspaces.length === 2);
            graceWrites(setup, engine, plans, "One");
            graceWrites(setup, engine, plans, "Two");
            yield* waitForUnread((current) => countIn(current, engine, plans.id) === 2);
            for (const socket of room.openSockets(engine)) {
              socket.notify({ _tag: "ChannelRead", channelId: plans.id, lastReadSequence: 2 });
            }
            yield* waitForUnread((current) => countIn(current, engine, plans.id) === 0);
            const asked = sequencesAsked();
            for (const socket of room.openSockets(engine)) {
              socket.notify({
                _tag: "ChannelUnread",
                channelId: plans.id,
                markId: crypto.randomUUID(),
                lastReadSequence: 0,
                latestSequence: 2,
                unreadCount: 2,
                mentionCount: 0,
              });
            }
            yield* waitForUnread((current) => countIn(current, engine, plans.id) === 2);
            yield* settleALot;
            assert.strictEqual(sequencesAsked(), asked);
          }),
        );
      }),
  );

  it.effect("drops the late answer of a mark whose echo came first, once Ada wrote there", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, engine, general, messageRoutes, room } = setup;
      const key = { accountId: ada.id, workspaceId: engine, channelId: general.id };
      yield* run(world, liveWorld, (unread) =>
        Effect.gen(function* () {
          yield* unread.shownPageChanged("channel");
          yield* unread.windowFocusChanged(true);
          yield* waitForUnread((current) => countIn(current, engine, general.id) === 0);
          const three = graceWrites(setup, engine, general, "Three");
          yield* waitUntil("read at once", () =>
            marksPosted(world).some(
              ([, body]) => body === JSON.stringify({ sequence: three.sequence }),
            ),
          );
          yield* settleALot;
          const answers = delayUnreadAnswers(world, engine, general.id);
          yield* unread.markUnread(key, three.id);
          yield* waitUntil("the mark is stored", () => answers.delayed() === 1);
          // The room's echo comes before the answer.
          tellUnread(room, engine, general.id, lastMarkId(world), {
            lastReadSequence: three.sequence - 1,
            latestSequence: three.sequence,
            unreadCount: 1,
            mentionCount: 0,
          });
          const marked = yield* waitForUnread(
            (current) => countIn(current, engine, general.id) === 1,
          );
          assert.strictEqual(marked.newLine?.afterSequence, three.sequence - 1);
          // Ada writes there: read again, its mark waiting behind the mark unread.
          const mine = messageRoutes.post(general, ada, "Mine");
          tell(room, engine, general.id, mine.sequence, ada);
          yield* waitForUnread((current) => countIn(current, engine, general.id) === 0);
          const readMarks = marksPosted(world).length;
          answers.release();
          yield* waitUntil("the read mark goes after it", () =>
            marksPosted(world).some(
              ([, body]) => body === JSON.stringify({ sequence: mine.sequence }),
            ),
          );
          yield* settleALot;
          assert.strictEqual(countIn(yield* unread.view, engine, general.id), 0);
          assert.strictEqual(messageRoutes.readPositionOf(general.id, ada.id), mine.sequence);
          // Not held: Grace's next message is read as it comes.
          const four = graceWrites(setup, engine, general, "Four");
          yield* waitUntil("read at once again", () =>
            marksPosted(world).some(
              ([, body]) => body === JSON.stringify({ sequence: four.sequence }),
            ),
          );
          assert.isAbove(marksPosted(world).length, readMarks);
          assert.strictEqual(countIn(yield* unread.view, engine, general.id), 0);
        }),
      );
    }),
  );

  it.effect("never holds the channel again when Ada left and came back before the answer", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, engine, general, plans, messageRoutes, room } = setup;
      const key = { accountId: ada.id, workspaceId: engine, channelId: general.id };
      yield* run(world, liveWorld, (unread) =>
        Effect.gen(function* () {
          yield* unread.shownPageChanged("channel");
          yield* unread.windowFocusChanged(true);
          yield* waitForUnread((current) => countIn(current, engine, general.id) === 0);
          const three = graceWrites(setup, engine, general, "Three");
          yield* waitUntil("read at once", () =>
            marksPosted(world).some(
              ([, body]) => body === JSON.stringify({ sequence: three.sequence }),
            ),
          );
          yield* settleALot;
          const answers = delayUnreadAnswers(world, engine, general.id);
          yield* unread.markUnread(key, three.id);
          yield* waitUntil("the mark is stored", () => answers.delayed() === 1);
          yield* (yield* Channels).select(ada.id, engine, plans.id);
          yield* waitForMessages((current) => current.channel?.channelId === plans.id);
          yield* settleALot;
          yield* (yield* Channels).select(ada.id, engine, general.id);
          yield* waitForMessages((current) => current.channel?.channelId === general.id);
          yield* settleALot;
          // Back on general: Grace's message is read at once, its mark
          // waiting behind the mark unread.
          const four = graceWrites(setup, engine, general, "Four");
          yield* settleALot;
          assert.strictEqual(countIn(yield* unread.view, engine, general.id), 0);
          answers.release();
          yield* waitUntil("the read mark goes after it", () =>
            marksPosted(world).some(
              ([, body]) => body === JSON.stringify({ sequence: four.sequence }),
            ),
          );
          // The echo comes last: the same mark, dropped.
          tellUnread(room, engine, general.id, lastMarkId(world), {
            lastReadSequence: three.sequence - 1,
            latestSequence: three.sequence,
            unreadCount: 1,
            mentionCount: 0,
          });
          yield* settleALot;
          const view = yield* unread.view;
          assert.strictEqual(countIn(view, engine, general.id), 0);
          assert.strictEqual(messageRoutes.readPositionOf(general.id, ada.id), four.sequence);
          // Not held: Grace's next message is read as it comes.
          const five = graceWrites(setup, engine, general, "Five");
          yield* waitUntil("read at once again", () =>
            marksPosted(world).some(
              ([, body]) => body === JSON.stringify({ sequence: five.sequence }),
            ),
          );
          assert.strictEqual(countIn(yield* unread.view, engine, general.id), 0);
        }),
      );
    }),
  );

  it.effect("holds the channel on screen when another computer marks it unread", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, engine, general, room } = setup;
      yield* run(world, liveWorld, (unread) =>
        Effect.gen(function* () {
          yield* unread.shownPageChanged("channel");
          yield* unread.windowFocusChanged(true);
          yield* waitForUnread((current) => countIn(current, engine, general.id) === 0);
          const three = graceWrites(setup, engine, general, "Three");
          yield* waitUntil("read at once", () =>
            marksPosted(world).some(
              ([, body]) => body === JSON.stringify({ sequence: three.sequence }),
            ),
          );
          yield* settleALot;
          const readMarks = marksPosted(world).length;
          tellUnread(room, engine, general.id, crypto.randomUUID(), {
            lastReadSequence: three.sequence - 1,
            latestSequence: three.sequence,
            unreadCount: 1,
            mentionCount: 0,
          });
          const view = yield* waitForUnread(
            (current) => countIn(current, engine, general.id) === 1,
          );
          assert.deepStrictEqual(view.newLine, {
            accountId: ada.id,
            workspaceId: engine,
            channelId: general.id,
            afterSequence: three.sequence - 1,
          });
          graceWrites(setup, engine, general, "Four");
          yield* waitForUnread((current) => countIn(current, engine, general.id) === 2);
          yield* settleALot;
          assert.lengthOf(marksPosted(world), readMarks);
        }),
      );
    }),
  );

  it.effect("drops the late echo of a mark whose answer came first, once Ada wrote there", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, engine, general, messageRoutes, room } = setup;
      const key = { accountId: ada.id, workspaceId: engine, channelId: general.id };
      yield* run(world, liveWorld, (unread) =>
        Effect.gen(function* () {
          yield* unread.shownPageChanged("channel");
          yield* unread.windowFocusChanged(true);
          yield* waitForUnread((current) => countIn(current, engine, general.id) === 0);
          const three = graceWrites(setup, engine, general, "Three");
          yield* waitUntil("read at once", () =>
            marksPosted(world).some(
              ([, body]) => body === JSON.stringify({ sequence: three.sequence }),
            ),
          );
          yield* settleALot;
          yield* unread.markUnread(key, three.id);
          yield* waitForUnread((current) => countIn(current, engine, general.id) === 1);
          const markId = lastMarkId(world);
          const mine = messageRoutes.post(general, ada, "Mine");
          tell(room, engine, general.id, mine.sequence, ada);
          yield* waitForUnread((current) => countIn(current, engine, general.id) === 0);
          yield* waitUntil("read again", () =>
            marksPosted(world).some(
              ([, body]) => body === JSON.stringify({ sequence: mine.sequence }),
            ),
          );
          yield* settleALot;
          const readMarks = marksPosted(world).length;
          const before = yield* unread.view;
          // The echo comes last: the same mark, dropped, so nothing moves back.
          tellUnread(room, engine, general.id, markId, {
            lastReadSequence: three.sequence - 1,
            latestSequence: three.sequence,
            unreadCount: 1,
            mentionCount: 0,
          });
          yield* settleALot;
          const view = yield* unread.view;
          assert.strictEqual(countIn(view, engine, general.id), 0);
          assert.deepStrictEqual(view.newLine, before.newLine);
          assert.lengthOf(marksPosted(world), readMarks);
          assert.strictEqual(messageRoutes.readPositionOf(general.id, ada.id), mine.sequence);
        }),
      );
    }),
  );

  it.effect("holds the channel for another computer's mark while Ada's own is out", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, engine, general, plans, room } = setup;
      const key = { accountId: ada.id, workspaceId: engine, channelId: general.id };
      yield* run(world, liveWorld, (unread) =>
        Effect.gen(function* () {
          yield* unread.shownPageChanged("channel");
          yield* unread.windowFocusChanged(true);
          yield* waitForUnread((current) => countIn(current, engine, general.id) === 0);
          const three = graceWrites(setup, engine, general, "Three");
          yield* waitUntil("read at once", () =>
            marksPosted(world).some(
              ([, body]) => body === JSON.stringify({ sequence: three.sequence }),
            ),
          );
          yield* settleALot;
          const answers = delayUnreadAnswers(world, engine, general.id);
          yield* unread.markUnread(key, three.id);
          yield* waitUntil("the mark is stored", () => answers.delayed() === 1);
          const own = lastMarkId(world);
          // Away from the window, Ada leaves general and comes back: a new
          // visit, so the hold of her mark is over, and nothing is read.
          yield* unread.windowFocusChanged(false);
          yield* (yield* Channels).select(ada.id, engine, plans.id);
          yield* waitForMessages((current) => current.channel?.channelId === plans.id);
          yield* settleALot;
          yield* (yield* Channels).select(ada.id, engine, general.id);
          yield* waitForMessages((current) => current.channel?.channelId === general.id);
          yield* settleALot;
          // Another computer marks it unread: not taken for her own mark's echo.
          tellUnread(room, engine, general.id, crypto.randomUUID(), {
            lastReadSequence: three.sequence - 1,
            latestSequence: three.sequence,
            unreadCount: 1,
            mentionCount: 0,
          });
          yield* waitForUnread((current) => countIn(current, engine, general.id) === 1);
          yield* unread.windowFocusChanged(true);
          graceWrites(setup, engine, general, "Four");
          yield* waitForUnread((current) => countIn(current, engine, general.id) === 2);
          yield* settleALot;
          const readMarks = marksPosted(world).length;
          // Her own answer, then its echo: the hold stays, nothing is read.
          answers.release();
          yield* settleALot;
          tellUnread(room, engine, general.id, own, {
            lastReadSequence: three.sequence - 1,
            latestSequence: three.sequence,
            unreadCount: 1,
            mentionCount: 0,
          });
          yield* settleALot;
          const view = yield* unread.view;
          assert.strictEqual(countIn(view, engine, general.id), 2);
          assert.strictEqual(view.newLine?.afterSequence, three.sequence - 1);
          assert.lengthOf(marksPosted(world), readMarks);
        }),
      );
    }),
  );

  it.effect("still holds for another computer's mark after a read replaced a waiting mark", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, engine, general, messageRoutes, room } = setup;
      const key = { accountId: ada.id, workspaceId: engine, channelId: general.id };
      yield* run(world, liveWorld, (unread) =>
        Effect.gen(function* () {
          yield* unread.shownPageChanged("channel");
          yield* unread.windowFocusChanged(true);
          yield* waitForUnread((current) => countIn(current, engine, general.id) === 0);
          const three = graceWrites(setup, engine, general, "Three");
          yield* waitUntil("read at once", () =>
            marksPosted(world).some(
              ([, body]) => body === JSON.stringify({ sequence: three.sequence }),
            ),
          );
          yield* settleALot;
          const answers = delayUnreadAnswers(world, engine, general.id);
          yield* unread.markUnread(key, three.id);
          yield* waitUntil("the mark is stored", () => answers.delayed() === 1);
          const first = lastMarkId(world);
          // A second mark waits behind the first. Ada's message there ends
          // the hold, and Grace's next one is read at once: that read takes
          // the waiting mark's place, so the second mark is never posted.
          yield* unread.markUnread(key, three.id);
          const mine = messageRoutes.post(general, ada, "Mine");
          tell(room, engine, general.id, mine.sequence, ada);
          yield* settleALot;
          const four = graceWrites(setup, engine, general, "Four");
          yield* settleALot;
          answers.release();
          tellUnread(room, engine, general.id, first, {
            lastReadSequence: three.sequence - 1,
            latestSequence: three.sequence,
            unreadCount: 1,
            mentionCount: 0,
          });
          yield* waitUntil(
            "read again",
            () => messageRoutes.readPositionOf(general.id, ada.id) === four.sequence,
          );
          yield* settleALot;
          assert.lengthOf(unreadMarksPosted(world), 1);
          assert.strictEqual(countIn(yield* unread.view, engine, general.id), 0);
          const readMarks = marksPosted(world).length;
          // Another computer marks it unread: it holds the channel on screen.
          tellUnread(room, engine, general.id, crypto.randomUUID(), {
            lastReadSequence: three.sequence - 1,
            latestSequence: four.sequence,
            unreadCount: 2,
            mentionCount: 0,
          });
          const view = yield* waitForUnread(
            (current) => countIn(current, engine, general.id) === 2,
          );
          assert.strictEqual(view.newLine?.afterSequence, three.sequence - 1);
          graceWrites(setup, engine, general, "Five");
          yield* waitForUnread((current) => countIn(current, engine, general.id) === 3);
          yield* settleALot;
          assert.lengthOf(marksPosted(world), readMarks);
        }),
      );
    }),
  );

  it.effect(
    "shows the unread count and NEW line immediately while POST /unread is held, and rolls back on failure",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, engine, general } = setup;
        const key = { accountId: ada.id, workspaceId: engine, channelId: general.id };
        yield* run(world, liveWorld, (unread) =>
          Effect.gen(function* () {
            yield* unread.shownPageChanged("channel");
            yield* unread.windowFocusChanged(true);
            yield* waitForUnread((current) => countIn(current, engine, general.id) === 0);
            const three = graceWrites(setup, engine, general, "Three");
            yield* waitForMessages((current) =>
              (current.channel?.messages ?? []).some((m) => m.id === three.id),
            );
            yield* waitForUnread((current) => countIn(current, engine, general.id) === 0);
            yield* settleALot;

            const before = yield* unread.view;
            // Hold POST /unread so we verify immediate optimistic update before the server responds.
            const held = holdRequests(world, channelUnreadPath(engine, general.id), { count: 1 });
            const handlers = yield* makeUnreadIpcHandlers;
            yield* handlers[IpcChannel.markUnread]({ ...key, messageId: three.id });
            yield* waitUntil("unread mark held", () => held.held() === 1);

            const mid = yield* unread.view;
            assert.strictEqual(countIn(mid, engine, general.id), 1);
            assert.deepStrictEqual(mid.newLine, { ...key, afterSequence: three.sequence - 1 });

            // Server rejects: optimistic unread count and NEW line roll back to pre-mark state.
            held.release("fail");
            yield* waitForUnread((current) => countIn(current, engine, general.id) === 0);
            assert.deepStrictEqual((yield* unread.view).newLine, before.newLine);
          }),
        );
      }),
  );

  it.effect(
    "reloads unread counts when a channel is restored after a failed optimistic leave",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, engine, plans } = setup;
        yield* run(world, liveWorld, () =>
          Effect.gen(function* () {
            graceWrites(setup, engine, plans, "Unread in plans");
            yield* waitForUnread((current) => countIn(current, engine, plans.id) === 1);

            const channels = yield* Channels;
            const held = holdRequests(world, leaveChannelPath(engine, plans.id), { count: 1 });
            const leaving = yield* Effect.forkChild(channels.leave(ada.id, engine, plans.id));
            yield* waitUntil("leave held", () => held.held() === 1);
            // Leaving optimistically drops plans' unread count immediately.
            yield* waitForUnread((current) => countIn(current, engine, plans.id) === 0);

            // Server rejects leave: channel is restored and Unread reloads its count back to 1.
            held.release("fail");
            yield* Fiber.join(leaving);
            yield* waitForUnread((current) => countIn(current, engine, plans.id) === 1);
          }),
        );
      }),
  );
});
