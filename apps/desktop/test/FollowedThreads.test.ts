import { assert, describe, it } from "@effect/vitest";
import {
  type FollowedThreadItem,
  type FollowedThreadsView,
  type LiveNotice,
  publicChannelsPath,
  threadFollowPath,
} from "@zeke/shared";
import { Effect, Fiber, Layer, Random } from "effect";
import { TestClock } from "effect/testing";
import { afterEach } from "vitest";
import type { Accounts } from "../src/main/accounts/Accounts.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import type { Channels } from "../src/main/channels/Channels.ts";
import type { Live } from "../src/main/live/Live.ts";
import type { Members } from "../src/main/members/Members.ts";
import { Messages } from "../src/main/messages/Messages.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import {
  FollowedThreads,
  FollowedThreadsListener,
  followedThreadsNotices,
} from "../src/main/threads/FollowedThreads.ts";
import type { Unread } from "../src/main/unread/Unread.ts";
import type { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  grace,
  holdRequests,
  makeWorld,
  scheme,
  sealForTest,
  settle,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import { makeCacheFolder, removeCacheFolders } from "./cacheFakes.ts";
import { installChannelRoutes, makeChannelsWorld, waitForChannels } from "./channelsFakes.ts";
import { installFollowedThreadRoutes } from "./followedThreadsFakes.ts";
import { type LiveWorld, liveLayer, makeLiveWorld, waitForLive, waitUntil } from "./liveFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import {
  type FakeMessage,
  installMessageRoutes,
  makeMessagesWorld,
  waitForMessages,
} from "./messagesFakes.ts";
import { makeWorkspacesWorld, serverAddressOf, waitForWorkspaces } from "./workspacesFakes.ts";

/**
 * The followed threads in the main process (`FollowedThreads.ts`), over
 * the fake server and the fake room: the list loads by itself for the
 * selected workspace, the Unreads switch and "Show older threads" ask the
 * server, following and unfollowing changes the open thread and the list
 * at once, and what Ada's other computers or Grace do arrives live.
 */

type Services =
  FollowedThreads | Unread | Live | Messages | Channels | Members | Workspaces | Accounts;

/**
 * Ada, signed in here, owns the Analytical Engine with Grace. In
 * "general", Ada asked "A question" and Grace wrote "A plan", which Ada
 * follows (she holds a seen position there); each has one reply by Grace.
 */
const adaWorld = () => {
  const world = makeWorld({ cache: Cache.layer({ folder: makeCacheFolder() }) });
  installMemberRoutes(world.server);
  const routes = installChannelRoutes(world.server);
  const messageRoutes = installMessageRoutes(world.server, routes);
  const threadRoutes = installFollowedThreadRoutes(world.server, messageRoutes);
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
  const question = messageRoutes.post(general, ada, "A question");
  const plan = messageRoutes.post(general, grace, "A plan");
  messageRoutes.reply(question, grace, "An answer");
  const planReply = messageRoutes.reply(plan, grace, "First step");
  messageRoutes.setSeen(plan.id, ada.id, 0);
  const key = { accountId: ada.id, workspaceId: engine, channelId: general.id };
  threadRoutes.threads = [
    itemOf(plan, general.id, { lastSeenSequence: 0, lastReplySequence: planReply.sequence }),
    itemOf(question, general.id, { hasNew: false }),
  ];
  return {
    world,
    liveWorld,
    routes,
    messageRoutes,
    threadRoutes,
    engine,
    general,
    question,
    plan,
    key,
  };
};

type AdaWorld = ReturnType<typeof adaWorld>;

/** How the server lists the thread of `parent`. */
const itemOf = (
  parent: FakeMessage,
  channelId: string,
  extra: Partial<typeof FollowedThreadItem.Encoded> = {},
): typeof FollowedThreadItem.Encoded => ({
  channelId,
  channelKind: "channel",
  channelName: "general",
  channelVisibility: "public",
  people: [],
  slackPeople: [],
  parentMessageId: parent.id,
  parentSequence: parent.sequence,
  parentAuthor: null,
  parentSlackAuthor: null,
  parentExcerpt: parent.text,
  parentExcerptCut: false,
  parentCreatedAt: parent.createdAt,
  parentFileCount: 0,
  replyCount: 1,
  lastReplyAt: parent.createdAt,
  lastReplySequence: parent.sequence + 2,
  lastSeenSequence: parent.sequence,
  following: true,
  hasNew: true,
  recentRepliers: [{ userId: grace.id, name: grace.name }],
  latestReply: null,
  ...extra,
});

/** A UUID none of the fake's messages has, from a small number. */
const strayId = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`;

/** The views the window would have been sent. */
const makeThreadsListener = () => {
  const views: Array<FollowedThreadsView> = [];
  const layer = Layer.succeed(
    FollowedThreadsListener,
    FollowedThreadsListener.of({ changed: (view) => Effect.sync(() => views.push(view)) }),
  );
  return Object.assign(views, { layer });
};

const middleRandom: Random.Random = { nextDoubleUnsafe: () => 0.5, nextIntUnsafe: () => 0 };

/**
 * Runs `use` once start-up has settled, Ada's connection is open and her
 * threads loaded (or, with `loaded` false, done loading either way).
 */
const run = <A, E>(
  world: TestWorld,
  liveWorld: LiveWorld,
  use: Effect.Effect<A, E, Services>,
  { loaded = true }: { loaded?: boolean } = {},
) => {
  const threadViews = makeThreadsListener();
  const server = ServerApi.layer({
    serverAddress: serverAddressOf(),
    scheme,
    fetch: world.server.fetch,
  });
  return Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status === "signed-in"));
    yield* waitForWorkspaces((view) =>
      view.accounts.every((account) => account.status !== "loading"),
    );
    yield* waitForChannels((view) => view.workspace?.status === "loaded");
    yield* waitForMessages((view) => view.channel?.status === "loaded");
    yield* waitUntil("the connection open", () => liveWorld.room.openSockets().length > 0);
    yield* waitForLive((view) => view.workspace?.connection === "connected");
    yield* waitForThreads((view) =>
      loaded
        ? view.workspace?.status === "loaded"
        : view.workspace?.status === "loaded" || view.workspace?.status === "error",
    );
    return yield* use;
  }).pipe(
    Effect.provide(
      FollowedThreads.layer.pipe(
        Layer.provide([server, threadViews.layer]),
        Layer.provideMerge(
          liveLayer(
            world,
            makeWorkspacesWorld(),
            makeMembersWorld(),
            makeChannelsWorld(),
            makeMessagesWorld(),
            liveWorld,
          ),
        ),
      ),
    ),
    Effect.provideService(Random.Random, middleRandom),
  );
};

/** Waits until the followed threads' view satisfies `done`, letting background work run. */
const waitForThreads = (done: (view: FollowedThreadsView) => boolean) =>
  Effect.gen(function* () {
    const threads = yield* FollowedThreads;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = yield* threads.view;
      if (done(view)) return view;
      yield* settle;
    }
    return yield* Effect.die(new Error("The followed threads never got there"));
  });

const shownIds = (view: FollowedThreadsView) =>
  view.workspace?.items.map((item) => item.parentMessageId) ?? [];

/** Lets background work run, without moving the clock. */
const settleALot = Effect.gen(function* () {
  for (let index = 0; index < 20; index += 1) yield* settle;
});

/** The room tells Ada's app `notice`, as from another computer or from Grace. */
const roomSays = (setup: AdaWorld, notice: LiveNotice) => {
  for (const socket of setup.liveWorld.room.openSockets(setup.engine)) socket.notify(notice);
};

/** The follow requests Ada's app sent, as `[parentId, body]`. */
const followsSent = (world: TestWorld) =>
  world.server.requests
    .filter((request) => request.method === "PUT" && request.path.endsWith("/follow"))
    .map((request) => [request.path.split("/").at(-2), request.body]);

afterEach(removeCacheFolders);

describe("The followed threads' list", () => {
  it.effect("loads by itself for the selected workspace, newest reply first, with its dot", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          const view = yield* (yield* FollowedThreads).view;
          assert.deepStrictEqual(shownIds(view), [setup.plan.id, setup.question.id]);
          assert.deepInclude(view.workspace, {
            accountId: ada.id,
            workspaceId: setup.engine,
            hasUnread: true,
            hasMore: false,
            unreadsOnly: false,
            loadingMore: false,
            error: null,
          });
          assert.strictEqual(setup.threadRoutes.listQueries[0]?.get("limit"), "30");
        }),
      );
    }),
  );

  it.effect("asks the server with Unreads on, and for the page after the last shown", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.threadRoutes.threads = Array.from({ length: 31 }, (_, index) =>
        itemOf(setup.plan, setup.general.id, {
          parentMessageId: strayId(index),
          hasNew: index % 2 === 0,
        }),
      );
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          const threads = yield* FollowedThreads;
          const first = yield* threads.view;
          assert.strictEqual(shownIds(first).length, 30);
          assert.strictEqual(first.workspace?.hasMore, true);

          yield* threads.loadMore(ada.id, setup.engine);
          const all = yield* threads.view;
          assert.strictEqual(shownIds(all).length, 31);
          assert.strictEqual(all.workspace?.hasMore, false);
          assert.strictEqual(
            setup.threadRoutes.listQueries.at(-1)?.get("beforeParentId"),
            strayId(29),
          );

          yield* threads.setUnreadsOnly(ada.id, setup.engine, true);
          const unreads = yield* threads.view;
          assert.strictEqual(setup.threadRoutes.listQueries.at(-1)?.get("unreadsOnly"), "1");
          assert.strictEqual(unreads.workspace?.unreadsOnly, true);
          assert.strictEqual(shownIds(unreads).length, 16);
          assert.isTrue(unreads.workspace?.items.every((item) => item.hasNew));
        }),
      );
    }),
  );

  it.effect("says so when it cannot load, and Try again loads it", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.threadRoutes.fail = true;
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          const threads = yield* FollowedThreads;
          const failed = yield* waitForThreads((view) => view.workspace?.status === "error");
          assert.strictEqual(failed.workspace?.error, followedThreadsNotices.notLoaded);
          setup.threadRoutes.fail = false;
          yield* threads.refresh(ada.id, setup.engine);
          const view = yield* threads.view;
          assert.strictEqual(view.workspace?.status, "loaded");
          assert.strictEqual(shownIds(view).length, 2);
        }),
        { loaded: false },
      );
    }),
  );
});

describe("Following a thread", () => {
  it.effect("unfollows and follows again: the server, the open thread and the list follow", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, plan, key } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const threads = yield* FollowedThreads;
          const messages = yield* Messages;
          yield* messages.openThread(ada.id, setup.engine, key.channelId, plan.id);
          yield* waitForMessages((view) => view.channel?.thread?.following === true);

          assert.isTrue(yield* threads.setThreadFollow(key, plan.id, false));
          assert.deepStrictEqual(followsSent(world), [[plan.id, '{"following":false}']]);
          const unfollowed = yield* waitForMessages(
            (view) => view.channel?.thread?.following === false,
          );
          const line = unfollowed.channel?.messages.find((each) => each.id === plan.id)?.thread;
          assert.strictEqual(line?.following, false);
          assert.deepStrictEqual(shownIds(yield* threads.view), [setup.question.id]);
          assert.isFalse((yield* threads.view).workspace?.hasUnread);

          const queries = setup.threadRoutes.listQueries.length;
          assert.isTrue(yield* threads.setThreadFollow(key, plan.id, true));
          yield* waitForMessages((view) => view.channel?.thread?.following === true);
          // The list is read again a moment later, where the thread shows in its place.
          yield* settleALot;
          assert.strictEqual(setup.threadRoutes.listQueries.length, queries);
          yield* TestClock.adjust("300 millis");
          yield* waitUntil(
            "the list read again",
            () => setup.threadRoutes.listQueries.length === queries + 1,
          );
        }),
      );
    }),
  );

  it.effect("changes nothing when the server refuses, and says so calmly", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          const threads = yield* FollowedThreads;
          assert.isFalse(yield* threads.setThreadFollow(setup.key, strayId(1), false));
          const view = yield* waitForMessages(
            (current) => current.notice === followedThreadsNotices.followNotChanged,
          );
          assert.isNotNull(view.notice);
          assert.strictEqual(shownIds(yield* threads.view).length, 2);
        }),
      );
    }),
  );

  it.effect(
    "flips the thread button and removes from the list immediately while in flight, and rolls back on failure",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, plan, key } = setup;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const threads = yield* FollowedThreads;
            const messages = yield* Messages;
            yield* messages.openThread(ada.id, setup.engine, key.channelId, plan.id);
            yield* waitForMessages((view) => view.channel?.thread?.following === true);

            const held = holdRequests(
              world,
              threadFollowPath(setup.engine, key.channelId, plan.id),
              {
                count: 1,
              },
            );
            const unfollowing = yield* Effect.forkChild(
              threads.setThreadFollow(key, plan.id, false),
            );
            yield* waitUntil("follow request held", () => held.held() === 1);

            // Already unfollowed in the thread panel and removed from the Threads list before server answers.
            const midMessages = yield* messages.view;
            assert.isFalse(midMessages.channel?.thread?.following);
            assert.deepStrictEqual(shownIds(yield* threads.view), [setup.question.id]);

            held.release();
            assert.isTrue(yield* Fiber.join(unfollowing));

            // Now fail follow on the server: optimistic flip rolls back cleanly with a notice.
            const failFollow = holdRequests(
              world,
              threadFollowPath(setup.engine, key.channelId, plan.id),
              { count: 1 },
            );
            const failingFollow = yield* Effect.forkChild(
              threads.setThreadFollow(key, plan.id, true),
            );
            yield* waitUntil("failing follow held", () => failFollow.held() === 1);
            assert.isTrue((yield* messages.view).channel?.thread?.following);
            failFollow.release("fail");
            assert.isFalse(yield* Fiber.join(failingFollow));
            const afterFailedFollow = yield* messages.view;
            assert.isFalse(afterFailedFollow.channel?.thread?.following);
            assert.strictEqual(afterFailedFollow.notice, followedThreadsNotices.followNotChanged);

            // Re-follow with server up, then fail unfollow: list item and button both roll back.
            assert.isTrue(yield* threads.setThreadFollow(key, plan.id, true));
            yield* TestClock.adjust("300 millis");
            yield* waitForThreads((view) => shownIds(view).includes(plan.id));

            const failUnfollow = holdRequests(
              world,
              threadFollowPath(setup.engine, key.channelId, plan.id),
              { count: 1 },
            );
            const failingUnfollow = yield* Effect.forkChild(
              threads.setThreadFollow(key, plan.id, false),
            );
            yield* waitUntil("failing unfollow held", () => failUnfollow.held() === 1);
            assert.isFalse((yield* messages.view).channel?.thread?.following);
            assert.notInclude(shownIds(yield* threads.view), plan.id);
            failUnfollow.release("fail");
            assert.isFalse(yield* Fiber.join(failingUnfollow));
            assert.isTrue((yield* messages.view).channel?.thread?.following);
            assert.include(shownIds(yield* threads.view), plan.id);
          }),
        );
      }),
  );

  it.effect(
    "serializes rapid Unfollow → Follow toggles on the wire and restores the original confirmed state if both fail",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, plan, key } = setup;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const threads = yield* FollowedThreads;
            const messages = yield* Messages;
            yield* messages.openThread(ada.id, setup.engine, key.channelId, plan.id);
            yield* waitForMessages((view) => view.channel?.thread?.following === true);

            const path = threadFollowPath(setup.engine, key.channelId, plan.id);
            const firstHold = holdRequests(world, path, { count: 1 });
            const unfollowing = yield* Effect.forkChild(
              threads.setThreadFollow(key, plan.id, false),
            );
            yield* waitUntil("first unfollow held", () => firstHold.held() === 1);
            assert.isFalse((yield* messages.view).channel?.thread?.following);

            // Second toggle starts while first is still on the wire: UI flips back immediately,
            // and the second HTTP request waits until the first finishes.
            const refollowing = yield* Effect.forkChild(
              threads.setThreadFollow(key, plan.id, true),
            );
            yield* waitForMessages((view) => view.channel?.thread?.following === true);
            assert.include(shownIds(yield* threads.view), plan.id);
            assert.strictEqual(firstHold.held(), 1);

            // First succeeds (server now has following=false), then hold and fail the second toggle:
            // rollback reconciles to the server's confirmed state (following=false) with one notice.
            const secondHold = holdRequests(world, path, { count: 1 });
            firstHold.release();
            assert.isTrue(yield* Fiber.join(unfollowing));
            yield* waitUntil("second follow held", () => secondHold.held() === 1);
            secondHold.release("fail");
            assert.isFalse(yield* Fiber.join(refollowing));

            const after = yield* waitForMessages(
              (view) => view.channel?.thread?.following === false,
            );
            assert.strictEqual(after.notice, followedThreadsNotices.followNotChanged);
            assert.notInclude(shownIds(yield* threads.view), plan.id);
          }),
        );
      }),
  );

  it.effect(
    "preserves confirmed threadRead progress heard while an unfollow fails and rolls back",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, plan, key } = setup;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const threads = yield* FollowedThreads;
            const messages = yield* Messages;
            const parentBefore = (yield* messages.view).channel?.messages.find(
              (m) => m.id === plan.id,
            );
            assert.isTrue(parentBefore?.thread?.following);
            assert.isTrue(parentBefore?.thread?.hasNew);

            const path = threadFollowPath(setup.engine, key.channelId, plan.id);
            const held = holdRequests(world, path, { count: 1 });
            const unfollowing = yield* Effect.forkChild(
              threads.setThreadFollow(key, plan.id, false),
            );
            yield* waitUntil("unfollow held", () => held.held() === 1);

            // Another computer reads the thread up through its latest reply while unfollow is in flight.
            const latestReplySeq = parentBefore.thread.lastReplySequence;
            yield* messages.threadRead(key, plan.id, latestReplySeq);

            // Unfollow fails: rollback restores following=true WITHOUT regressing lastSeenSequence.
            held.release("fail");
            assert.isFalse(yield* Fiber.join(unfollowing));
            const parentAfter = (yield* messages.view).channel?.messages.find(
              (m) => m.id === plan.id,
            );
            assert.isTrue(parentAfter?.thread?.following);
            assert.strictEqual(parentAfter?.thread?.lastSeenSequence, latestReplySeq);
            assert.isFalse(parentAfter?.thread?.hasNew);
          }),
        );
      }),
  );
});

describe("Opening a followed thread", () => {
  it.effect("lets only the latest pick act: an older one still on its way stops, quietly", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, routes, messageRoutes, engine, plan, key } = setup;
      // A public channel Ada only reads: opening its thread browses first.
      const lounge = routes.addChannel(engine, "lounge", "public", [grace], grace);
      const talk = messageRoutes.post(lounge, grace, "Lounge talk");
      messageRoutes.reply(talk, grace, "Indeed");
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const threads = yield* FollowedThreads;
          const held = holdRequests(world, publicChannelsPath(engine), { count: 1 });
          const first = yield* Effect.forkChild(
            threads.openThread({ ...key, channelId: lounge.id }, talk.id),
          );
          yield* waitUntil("the browse held", () => held.held() === 1);
          // Ada picks another thread before the first one got there.
          yield* threads.openThread(key, plan.id);
          yield* waitForMessages((view) => view.channel?.thread?.parentMessageId === plan.id);
          held.release();
          yield* Fiber.join(first);
          yield* settleALot;
          const view = yield* (yield* Messages).view;
          assert.strictEqual(view.channel?.channelId, key.channelId);
          assert.strictEqual(view.channel?.thread?.parentMessageId, plan.id);
          assert.isNull(view.notice);
        }),
      );
    }),
  );
});

describe("What arrives live", () => {
  it.effect("takes out a thread unfollowed on another computer, and moves one read there", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { plan, question, general } = setup;
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          roomSays(setup, {
            _tag: "ThreadRead",
            channelId: general.id,
            parentMessageId: plan.id,
            lastSeenSequence: plan.sequence + 2,
          });
          const read = yield* waitForThreads((view) => view.workspace?.items[0]?.hasNew === false);
          assert.strictEqual(read.workspace?.items[0]?.lastSeenSequence, plan.sequence + 2);
          assert.isFalse(read.workspace?.hasUnread);

          roomSays(setup, {
            _tag: "ThreadFollow",
            channelId: general.id,
            parentMessageId: question.id,
            following: false,
            lastSeenSequence: 0,
          });
          const unfollowed = yield* waitForThreads((view) => shownIds(view).length === 1);
          assert.deepStrictEqual(shownIds(unfollowed), [plan.id]);
        }),
      );
    }),
  );

  it.effect("reads the list again once for a burst of new messages and changes", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { general, plan } = setup;
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          const queries = setup.threadRoutes.listQueries.length;
          const reply = setup.messageRoutes.reply(plan, grace, "Second step");
          setup.threadRoutes.threads = [
            itemOf(plan, general.id, { replyCount: 2, lastReplySequence: reply.sequence }),
          ];
          roomSays(setup, {
            _tag: "ChannelMessage",
            channelId: general.id,
            sequence: reply.sequence,
            authorUserId: grace.id,
            inMainList: false,
          });
          // The parent deleted: a change, which may take a thread out.
          roomSays(setup, { _tag: "MessagesChanged", channelId: general.id, change: 1 });
          yield* settleALot;
          assert.strictEqual(setup.threadRoutes.listQueries.length, queries);
          yield* TestClock.adjust("300 millis");
          const view = yield* waitForThreads((current) => shownIds(current).length === 1);
          assert.strictEqual(view.workspace?.items[0]?.replyCount, 2);
          yield* settleALot;
          yield* TestClock.adjust("300 millis");
          yield* settleALot;
          assert.isAtMost(setup.threadRoutes.listQueries.length, queries + 2);
        }),
      );
    }),
  );
});
