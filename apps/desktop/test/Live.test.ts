import { readdirSync } from "node:fs";
import { join } from "node:path";
import { StatementSync } from "node:sqlite";
import { assert, describe, it, vi } from "@effect/vitest";
import {
  type ChannelsView,
  type ConversationView,
  type LiveNotice,
  livePing,
  type LiveView,
} from "@zeke/shared";
import { reconnectDelayMillis } from "@zeke/shared/reconnectTimings";
import { Clock, Effect, type Layer, Logger, Random } from "effect";
import { TestClock } from "effect/testing";
// The room's own rules: pure, and nothing of the Worker comes with them.
import {
  connect,
  emptyRoom,
  expire,
  heartbeatSilenceMilliseconds,
  type RoomConnection,
  type RoomMember,
} from "../../server/src/live/roomRouting.ts";
import { CustomEmoji } from "../src/main/customEmoji/CustomEmoji.ts";
import { Accounts } from "../src/main/accounts/Accounts.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import { openCacheDatabase } from "../src/main/cache/cacheDatabase.ts";
import { Channels, notices as channelNotices } from "../src/main/channels/Channels.ts";
import { Live } from "../src/main/live/Live.ts";
import { networkReturnPongMillis, networkReturnReadMillis } from "../src/main/live/liveLists.ts";
import { stateChangeGapMillis } from "../src/main/live/ownSignals.ts";
import type { Members } from "../src/main/members/Members.ts";
import { Messages } from "../src/main/messages/Messages.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  contentsOf,
  grace,
  holdRequests,
  requestUrl,
  makeWorld,
  sealForTest,
  settle,
  type TestUser,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import { makeCacheFolder } from "./cacheFakes.ts";
import {
  type FakeChannel,
  installChannelRoutes,
  makeChannelsWorld,
  waitForChannels,
} from "./channelsFakes.ts";
import {
  clientMessagesOn,
  type LiveWorld,
  liveLayer,
  makeLiveWorld,
  waitForLive,
  waitUntil,
} from "./liveFakes.ts";
import { Slack } from "../src/main/slack/Slack.ts";
import { waitForSlack } from "./slackFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import { installMessageRoutes, makeMessagesWorld, waitForMessages } from "./messagesFakes.ts";
import { type AccountsOptions, makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

type Services = Live | Messages | Channels | Members | Slack | CustomEmoji | Workspaces | Accounts;

/** Signs `users` in on this computer, each with a session the fake server knows. */
const signedIn = (world: TestWorld, users: ReadonlyArray<TestUser>) => {
  const tokens = users.map((user) => world.server.addSession(user));
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: users.map((user, index) => ({
      ...user,
      encryptedToken: sealForTest(tokens[index] ?? ""),
    })),
  });
  return tokens;
};

/**
 * Ada, signed in here, owns the Analytical Engine, with Grace as a member,
 * and is a member of Compilers. The Engine has "general" (two messages),
 * #lounge, public, with Grace only, and #plans, private, with both.
 * With `users`, those are signed in here instead (Grace's token second).
 */
const adaWorld = (users: ReadonlyArray<TestUser> = [ada], cache?: Layer.Layer<Cache>) => {
  const world = makeWorld(cache === undefined ? {} : { cache });
  installMemberRoutes(world.server);
  const routes = installChannelRoutes(world.server);
  const messageRoutes = installMessageRoutes(world.server, routes);
  const liveWorld = makeLiveWorld(world);
  const [adaToken = "", graceToken = ""] = signedIn(world, users);
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, "owner"],
    [grace, "member"],
  ]);
  const compilers = world.server.addWorkspace("Compilers", [
    [grace, "owner"],
    [ada, "member"],
  ]);
  const workspace = world.server.workspaces.find((candidate) => candidate.id === engine);
  if (workspace === undefined) throw new Error("No workspace");
  const general = routes.generalOf(workspace);
  const lounge = routes.addChannel(engine, "lounge", "public", [grace], grace);
  const plans = routes.addChannel(engine, "plans", "private", [ada, grace], grace);
  messageRoutes.post(general, grace, "Hello from Grace");
  messageRoutes.post(general, ada, "Hello from Ada");
  const { room } = liveWorld;
  return {
    world,
    liveWorld,
    room,
    routes,
    messageRoutes,
    adaToken,
    graceToken,
    engine,
    compilers,
    workspace,
    general,
    lounge,
    plans,
  };
};

/** No randomness: every pause is exactly its middle value. */
const middleRandom: Random.Random = { nextDoubleUnsafe: () => 0.5, nextIntUnsafe: () => 0 };

/**
 * Runs `use` with the services over the worlds, once start-up has settled
 * and both of Ada's connections are open (unless `ready` is false).
 */
const run = <A, E>(
  world: TestWorld,
  liveWorld: LiveWorld,
  use: (live: Live["Service"]) => Effect.Effect<A, E, Services>,
  options: { ready?: boolean; accounts?: AccountsOptions } = {},
) =>
  Effect.gen(function* () {
    if (options.ready !== false) {
      yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
      yield* waitForWorkspaces((view) =>
        view.accounts.every((account) => account.status !== "loading"),
      );
      yield* waitForChannels((view) => view.workspace?.status === "loaded");
      yield* waitForMessages((view) => view.channel?.status === "loaded");
      yield* waitUntil("both connections open", () => liveWorld.room.openSockets().length === 2);
      yield* waitForLive((view) => view.workspace?.connection === "connected");
    }
    return yield* use(yield* Live);
  }).pipe(
    Effect.provide(
      liveLayer(
        world,
        makeWorkspacesWorld(),
        makeMembersWorld(),
        makeChannelsWorld(),
        makeMessagesWorld(),
        liveWorld,
        options.accounts === undefined ? {} : { accounts: options.accounts },
      ),
    ),
    Effect.provideService(Random.Random, middleRandom),
  );

/** Moves the test clock on by `millis`, letting what wakes up run. */
const advance = (millis: number) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(millis);
    for (let index = 0; index < 5; index += 1) yield* settle;
  });

/** The live notice of a message `sequence` in the main list of `channelId`. */
const newMessage = (channelId: string, sequence: number) =>
  ({ _tag: "ChannelMessage", channelId, sequence, inMainList: true }) as const;

/** Waits until conversation `channelId` of the list shows `text` as its preview. */
const waitForChannelsText = (channelId: string, text: string) =>
  waitForChannels(
    (view) =>
      view.workspace?.channels.find((channel) => channel.id === channelId)?.conversation
        ?.lastEntryPreview?.text === text,
  );

/** Counts the rows SQLite statements write, in every open database, until `stop`. */
const watchRowsWritten = () => {
  const writes = vi.spyOn(StatementSync.prototype, "run");
  return {
    count: () =>
      writes.mock.results.reduce(
        (written, { type, value }) => written + (type === "return" ? Number(value.changes) : 0),
        0,
      ),
    reset: () => writes.mockClear(),
    stop: () => writes.mockRestore(),
  };
};

/** Lets background work run, without moving the clock. */
const settleALot = Effect.gen(function* () {
  for (let index = 0; index < 10; index += 1) yield* settle;
});

describe("Connecting", () => {
  it.effect(
    "connects every workspace of a signed-in account, with the token in a header only",
    () =>
      Effect.gen(function* () {
        const { world, liveWorld, room, adaToken, engine, compilers } = adaWorld();
        const view = yield* run(world, liveWorld, (live) => live.view);
        assert.deepStrictEqual(
          room.sockets.map((socket) => socket.url).toSorted(),
          [
            `ws://localhost:1337/api/workspaces/${engine}/live`,
            `ws://localhost:1337/api/workspaces/${compilers}/live`,
          ].toSorted(),
        );
        for (const socket of room.sockets) {
          assert.strictEqual(socket.headers["authorization"], `Bearer ${adaToken}`);
          assert.notInclude(socket.url, adaToken);
        }
        assert.deepStrictEqual(view.workspace, {
          accountId: ada.id,
          workspaceId: engine,
          connection: "connected",
          // No `Hello` yet: no dots.
          presence: null,
          othersOffline: false,
          typing: { channelId: view.workspace?.typing?.channelId ?? "", userIds: [], threads: [] },
        });
        assert.notInclude(JSON.stringify(liveWorld.liveViews), adaToken);
      }),
  );

  it.effect("opens nothing for an account the server has not confirmed yet", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room } = adaWorld();
      const checks = holdRequests(world, "/api/me");
      yield* run(
        world,
        liveWorld,
        () =>
          Effect.gen(function* () {
            yield* waitUntil("the check is out", () => checks.held() === 1);
            yield* settleALot;
            assert.lengthOf(room.sockets, 0);
            checks.release();
            yield* waitUntil("connected", () => room.openSockets().length === 2);
          }),
        { ready: false },
      );
    }),
  );

  it.effect("opens nothing in a run with no server", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room } = adaWorld();
      const view = yield* run(
        world,
        liveWorld,
        (live) => settleALot.pipe(Effect.andThen(live.view)),
        { ready: false, accounts: { serverAddress: undefined } },
      );
      assert.lengthOf(room.sockets, 0);
      assert.isNull(view.workspace);
    }),
  );

  it.effect("opens new sockets with the new token when the account signs in again", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, adaToken, engine, compilers } = adaWorld();
      const withNewToken = () =>
        room
          .openSockets()
          .filter((socket) => socket.headers["authorization"] !== `Bearer ${adaToken}`);
      yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          const accounts = yield* Accounts;
          yield* accounts.startSignIn;
          yield* accounts.completeSignIn(
            contentsOf(world.server.issueCode(world.browser.opened.at(-1) ?? "", ada)),
          );
          yield* waitUntil("new sockets", () => withNewToken().length === 2);
          // Long after: nothing stopped the new connections meanwhile.
          yield* advance(60_000);
          for (const workspaceId of [engine, compilers]) {
            assert.lengthOf(room.openSockets(workspaceId), 1);
          }
          assert.lengthOf(withNewToken(), 2);
          assert.strictEqual((yield* live.view).workspace?.connection, "connected");
        }),
      );
    }),
  );

  it.effect("closes an account's connections when it signs out", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room } = adaWorld();
      yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          yield* (yield* Accounts).signOut(ada.id);
          yield* waitUntil("closed", () => room.sockets.every((socket) => socket.closedByApp));
        }),
      );
      assert.lengthOf(room.openSockets(), 0);
    }),
  );
});

describe("Losing the connection", () => {
  it.effect("reconnects after pauses that grow, and says so only after the grace", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      const views = yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          const seen: Array<LiveView["workspace"]> = [];
          const live = yield* Live;
          world.server.mode = "down";
          room.openSockets(engine)[0]?.close(1006);
          yield* settleALot;
          const engineTries = () => room.sockets.filter((socket) => socket.url.includes(engine));
          // The first pause is one second; the try then fails (the server is down).
          yield* advance(999);
          assert.lengthOf(engineTries(), 1);
          seen.push((yield* live.view).workspace);
          yield* advance(1);
          assert.lengthOf(engineTries(), 2);
          // The next pause is two seconds.
          yield* advance(1999);
          assert.lengthOf(engineTries(), 2);
          yield* advance(1);
          assert.lengthOf(engineTries(), 3);
          seen.push((yield* live.view).workspace);
          yield* advance(3000);
          seen.push((yield* live.view).workspace);
          world.server.mode = "up";
          yield* advance(1000);
          yield* waitForLive((view) => view.workspace?.connection === "connected");
          assert.lengthOf(room.openSockets(engine), 1);
          return seen;
        }),
      );
      assert.strictEqual(views[0]?.connection, "connecting");
      assert.isNull(views[0]?.presence);
      // Three seconds down: still within the grace, though it failed twice.
      assert.strictEqual(views[1]?.connection, "connecting");
      // Six seconds down.
      assert.strictEqual(views[2]?.connection, "reconnecting");
    }),
  );

  it.effect("reloads what is on screen every time a socket opens, the first one included", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine, compilers, general } = adaWorld();
      const loadsOf = (path: string) =>
        world.server.requests.filter(
          (request) => request.method === "GET" && request.path.split("?")[0] === path,
        ).length;
      const channelsPath = `/api/workspaces/${engine}/channels`;
      const membersPath = `/api/workspaces/${engine}/members`;
      const messagesPath = `/api/workspaces/${engine}/channels/${general.id}/messages`;
      const counts = () => [
        loadsOf(channelsPath),
        loadsOf(membersPath),
        loadsOf(messagesPath),
        loadsOf(`/api/workspaces/${engine}/channel-sequences`),
        loadsOf(`/api/workspaces/${compilers}/channel-sequences`),
      ];
      const [first, afterReconnect, otherWorkspace] = yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          yield* settleALot;
          const atStart = counts();
          room.openSockets(engine)[0]?.close(1001);
          yield* settleALot;
          yield* advance(1000);
          yield* waitUntil("reloaded", () => loadsOf(channelsPath) > (atStart[0] ?? 0));
          yield* settleALot;
          const second = counts();
          // A workspace not on screen loads only its channels' latest
          // sequences again; the rest loads when it is selected.
          room.openSockets(compilers)[0]?.close(1001);
          yield* advance(1000);
          yield* waitUntil("reconnected", () => room.openSockets(compilers).length === 1);
          yield* settleALot;
          return [atStart, second, counts()] as const;
        }),
      );
      // The screen's own first loads, and once more when the socket opened.
      // Messages: the first page, and the newest page of the channel on
      // screen again at each open (for its threads' seen positions); one
      // request per workspace says how far each channel has got.
      assert.deepStrictEqual(first, [2, 2, 2, 1, 1]);
      assert.deepStrictEqual(afterReconnect, [3, 3, 3, 2, 1]);
      assert.deepStrictEqual(otherWorkspace, [3, 3, 3, 2, 2]);
    }),
  );

  it.effect("shows a message saved before the first socket opened, with no notice for it", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine, general, messageRoutes } = adaWorld();
      // The handshake hangs, so the first socket opens only on a later try.
      room.hang = true;
      const shown = yield* run(
        world,
        liveWorld,
        () =>
          Effect.gen(function* () {
            yield* waitForMessages(
              (view) => view.channel?.status === "loaded" && view.channel.messages.length === 2,
            );
            messageRoutes.post(general, grace, "Sent in the gap");
            room.hang = false;
            // The hung try gives up, the check route says why, and the
            // next try opens after the first pause.
            yield* advance(15_000);
            yield* advance(1000);
            yield* waitUntil("open", () => room.openSockets(engine).length === 1);
            return yield* waitForMessages((view) => view.channel?.messages.length === 3);
          }),
        { ready: false },
      );
      assert.strictEqual(shown.channel?.messages.at(-1)?.text, "Sent in the gap");
    }),
  );

  it.effect("catches up a message whose notice was lost at the next check", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine, general, messageRoutes } = adaWorld();
      const shown = yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          yield* settleALot;
          messageRoutes.post(general, grace, "Its notice was lost");
          yield* advance(539_999);
          assert.strictEqual((yield* (yield* Messages).view).channel?.messages.length, 2);
          yield* advance(1);
          // The socket stayed open the whole time.
          assert.lengthOf(
            room.sockets.filter((socket) => socket.url.includes(engine)),
            1,
          );
          return yield* waitForMessages((view) => view.channel?.messages.length === 3);
        }),
      );
      assert.strictEqual(shown.channel?.messages.at(-1)?.text, "Its notice was lost");
    }),
  );

  it.effect("loads the channels, the channel's people and the members again at every check", () =>
    Effect.gen(function* () {
      const { world, liveWorld, engine, plans } = adaWorld();
      const loadsOf = (path: string) =>
        world.server.requests.filter((request) => request.method === "GET" && request.path === path)
          .length;
      const paths = [
        `/api/workspaces/${engine}/channels`,
        `/api/workspaces/${engine}/channels/${plans.id}/members`,
        `/api/workspaces/${engine}/members`,
        "/api/workspaces",
      ];
      const [before, after] = yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          const channels = yield* Channels;
          yield* channels.select(ada.id, engine, plans.id);
          yield* channels.loadPeople(ada.id, engine, plans.id);
          yield* settleALot;
          const first = paths.map(loadsOf);
          // The first check, with no notice at all meanwhile.
          yield* advance(540_000);
          yield* waitUntil("reloaded", () =>
            paths.every((path, index) => loadsOf(path) > (first[index] ?? 0)),
          );
          yield* settleALot;
          return [first, paths.map(loadsOf)] as const;
        }),
      );
      const more = after.map((count, index) => count - (before[index] ?? 0));
      // What is on screen, once more: only the selected workspace's check loads it.
      assert.deepStrictEqual(more.slice(0, 3), [1, 1, 1]);
      // The workspaces, for each connection's check, coalesced: once or twice.
      assert.include([1, 2], more[3]);
    }),
  );

  it.effect("counts a connection lost when no pong comes after a ping", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          const [first] = room.openSockets(engine);
          yield* advance(30_000);
          assert.deepStrictEqual(first?.sent, ["ping"]);
          yield* advance(10_000);
          // It answered: still open.
          assert.isFalse(first?.closedByApp);
          room.silent = true;
          yield* advance(30_000);
          yield* advance(10_000);
          assert.isTrue(first?.closedByApp);
          room.silent = false;
          yield* advance(1000);
          yield* waitUntil("reconnected", () => room.openSockets(engine).length === 1);
          assert.notStrictEqual(room.openSockets(engine)[0], first);
        }),
      );
    }),
  );

  it.effect("pings every thirty seconds exactly, the wait for the pong included", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          const [first] = room.openSockets(engine);
          const pings = () => (first?.sent ?? []).filter((text) => text === "ping").length;
          yield* advance(30_000);
          assert.strictEqual(pings(), 1);
          yield* advance(29_999);
          assert.strictEqual(pings(), 1);
          yield* advance(1);
          assert.strictEqual(pings(), 2);
          yield* advance(30_000);
          assert.strictEqual(pings(), 3);
        }),
      );
    }),
  );

  it.effect("reconnects at once when the room's check deadline passed", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          // Up for longer than `stableAfterMillis`, so the pauses start afresh.
          yield* advance(30_000);
          yield* advance(10_000);
          room.openSockets(engine)[0]?.close(4002);
          yield* waitUntil("reconnected", () => room.openSockets(engine).length === 1);
        }),
      );
      assert.lengthOf(
        room.sockets.filter((socket) => socket.url.includes(engine)),
        2,
      );
    }),
  );

  it.effect(
    "stays stopped when the room closes it to make room for another, until the window gets focus",
    () =>
      Effect.gen(function* () {
        const { world, liveWorld, room, engine } = adaWorld();
        yield* run(world, liveWorld, (live) =>
          Effect.gen(function* () {
            room.openSockets(engine)[0]?.close(4004);
            yield* settleALot;
            // Not by itself, however long: two apps would push each other out.
            yield* advance(120_000);
            assert.lengthOf(room.openSockets(engine), 0);
            // Nothing is trying, so the window never says "Reconnecting…".
            assert.strictEqual((yield* live.view).workspace?.connection, "connecting");
            assert.lengthOf(
              room.sockets.filter((socket) => socket.url.includes(engine)),
              1,
            );
            yield* live.refresh;
            yield* waitUntil("reconnected", () => room.openSockets(engine).length === 1);
          }),
        );
      }),
  );

  it.effect("tries again at once when the window gets focus", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          world.server.mode = "down";
          room.openSockets(engine)[0]?.close(1006);
          yield* settleALot;
          world.server.mode = "up";
          yield* live.refresh;
          yield* waitUntil("reconnected", () => room.openSockets(engine).length === 1);
        }),
      );
    }),
  );
  it.effect("checks an unreachable account again when the window gets focus, then connects", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room } = adaWorld();
      world.server.mode = "down";
      yield* run(
        world,
        liveWorld,
        (live) =>
          Effect.gen(function* () {
            yield* waitForView((view) => view.accounts[0]?.status === "unreachable");
            assert.lengthOf(room.sockets, 0);
            world.server.mode = "up";
            // No time passes: the focus, not the pause, checks it again.
            yield* live.refresh;
            yield* waitUntil("connected", () => room.openSockets().length === 2);
          }),
        { ready: false },
      );
    }),
  );
});

/** Every connection drops, and each try fails at once for `outageMillis`. */
const loseNetwork = (at: ReturnType<typeof adaWorld>, outageMillis: number) =>
  Effect.gen(function* () {
    at.world.server.mode = "down";
    for (const socket of at.room.openSockets()) socket.close(1006);
    yield* settleALot;
    yield* advance(outageMillis);
    assert.lengthOf(at.room.openSockets(), 0);
  });
const triesFor = (room: LiveWorld["room"], workspaceId: string) =>
  room.sockets.filter((socket) => socket.url.includes(workspaceId)).length;
const pingsOn = (socket: LiveWorld["room"]["sockets"][number] | undefined) =>
  socket?.sent.filter((text) => text === livePing).length;

/** The most of the times in `opened` that fall within the 90 seconds a room holds a silent socket. */
const mostInRoomSilence = (opened: ReadonlyArray<number>) =>
  Math.max(
    0,
    ...opened.map(
      (at) =>
        opened.filter((other) => other >= at && other < at + heartbeatSilenceMilliseconds).length,
    ),
  );

/**
 * How often the pauses alone let an app open in that time, on the worst
 * network: one that always works for the try and drops it at once.
 */
const opensByPausesAlone = (() => {
  let [opens, at] = [0, 0];
  for (; at < heartbeatSilenceMilliseconds; opens += 1) at += reconnectDelayMillis(opens, 0.5);
  return opens;
})();

/** One of Ada's connections as a room holds it, opened and checked at `now`. */
const roomConnectionAt = (connectionId: string, now: number): RoomConnection => ({
  connectionId,
  userId: ada.id,
  sessionId: connectionId,
  sessionExpiresAt: now + 86_400_000,
  connectedAt: now,
  checkedAt: now,
  viewing: null,
  presence: "online",
  client: "desktop",
});

describe("The network comes back", () => {
  it.effect("reconnects within half a second, whatever the pause had grown to", () =>
    Effect.gen(function* () {
      const at = adaWorld();
      const { world, liveWorld, room, engine, compilers } = at;
      yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          // Tries at 1, 3, 7, 15, 31 and 61 seconds: the next is at 91.
          yield* loseNetwork(at, 62_000);
          const before = [triesFor(room, engine), triesFor(room, compilers)];
          world.server.mode = "up";
          yield* live.networkReturned;
          yield* advance(249);
          assert.lengthOf(room.openSockets(), 0);
          yield* advance(1);
          assert.lengthOf(room.openSockets(), 2);
          assert.deepStrictEqual(
            [triesFor(room, engine), triesFor(room, compilers)],
            before.map((tries) => tries + 1),
          );
          yield* waitForLive((view) => view.workspace?.connection === "connected");
        }),
      );
    }),
  );

  it.effect("starts again a try that hangs, begun before the network came back", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          room.hang = true;
          room.openSockets(engine)[0]?.close(1006);
          yield* settleALot;
          // The try begins after one second, and would hang for fifteen.
          yield* advance(1300);
          const hung = room.sockets.at(-1);
          room.hang = false;
          yield* live.networkReturned;
          yield* advance(250);
          assert.isTrue(hung?.closedByApp);
          assert.lengthOf(room.openSockets(engine), 1);
          assert.strictEqual(triesFor(room, engine), 3);
        }),
      );
    }),
  );

  it.effect("only pings a healthy connection: nothing reconnects or loads again", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          yield* advance(1000);
          const socket = room.openSockets(engine)[0];
          const requests = world.server.requests.length;
          // Three windows say so.
          yield* live.networkReturned;
          yield* live.networkReturned;
          yield* live.networkReturned;
          yield* advance(250);
          assert.strictEqual(pingsOn(socket), 1);
          yield* advance(networkReturnPongMillis + networkReturnReadMillis);
          assert.lengthOf(room.sockets, 2);
          assert.lengthOf(room.openSockets(), 2);
          assert.strictEqual(world.server.requests.length, requests);
          // The heartbeat keeps its own rhythm, half a minute after the opening.
          yield* advance(30_000 - 1000 - 250 - networkReturnPongMillis - networkReturnReadMillis);
          assert.strictEqual(pingsOn(socket), 2);
        }),
      );
    }),
  );

  it.effect("replaces an open connection that no longer answers", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          yield* advance(1000);
          const dead = room.openSockets(engine)[0];
          room.silent = true;
          yield* live.networkReturned;
          yield* advance(networkReturnPongMillis + 299);
          assert.isFalse(dead?.closedByApp);
          yield* advance(1);
          assert.isTrue(dead?.closedByApp);
          assert.lengthOf(room.openSockets(engine), 1);
          assert.strictEqual(triesFor(room, engine), 2);
        }),
      );
    }),
  );

  it.effect("leaves alone a connection that closed and came back while its ping was out", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          room.silent = true;
          yield* live.networkReturned;
          yield* advance(250);
          room.openSockets(engine)[0]?.close(1006);
          yield* settleALot;
          yield* advance(1000);
          assert.strictEqual(triesFor(room, engine), 2);
          yield* advance(networkReturnPongMillis + networkReturnReadMillis);
          assert.strictEqual(triesFor(room, engine), 2);
        }),
      );
    }),
  );

  it.effect("leaves a connection stopped when the room closed it to make room for another", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          yield* advance(10_000);
          room.openSockets(engine)[0]?.close(4004);
          yield* settleALot;
          yield* live.networkReturned;
          yield* advance(120_000);
          assert.strictEqual(triesFor(room, engine), 1);
        }),
      );
    }),
  );

  it.effect("does not use a refused token again, nor ask about a signed-out account", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine, adaToken } = adaWorld();
      yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          yield* advance(10_000);
          room.openSockets(engine)[0]?.close(4003);
          yield* settleALot;
          yield* waitForView((view) =>
            view.accounts.every((account) => account.status === "signed-in"),
          );
          yield* live.networkReturned;
          yield* advance(60_000);
          assert.strictEqual(triesFor(room, engine), 1);
          // Now the server ends the session: the account needs a new sign-in.
          world.server.sessions.delete(adaToken);
          yield* (yield* Accounts).checkAccounts;
          yield* waitForView((view) =>
            view.accounts.every((account) => account.status === "signed-out"),
          );
          yield* settleALot;
          const [requests, sockets] = [world.server.requests.length, room.sockets.length];
          yield* live.networkReturned;
          yield* advance(120_000);
          assert.strictEqual(world.server.requests.length, requests);
          assert.strictEqual(room.sockets.length, sockets);
        }),
      );
    }),
  );

  it.effect("tries with the shortest pauses while the network does not work yet", () =>
    Effect.gen(function* () {
      const at = adaWorld();
      const { world, liveWorld, room, engine } = at;
      yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          yield* loseNetwork(at, 100_000);
          const before = triesFor(room, engine);
          yield* live.networkReturned;
          // Tries at 0.25 and 1.25 seconds fail; the network works from 2.
          yield* advance(250);
          yield* advance(1000);
          assert.strictEqual(triesFor(room, engine), before + 2);
          yield* advance(750);
          world.server.mode = "up";
          yield* advance(1250);
          assert.strictEqual(triesFor(room, engine), before + 3);
          assert.lengthOf(room.openSockets(engine), 1);
        }),
      );
    }),
  );

  it.effect("makes one attempt of several windows, the computer waking and the focus", () =>
    Effect.gen(function* () {
      const at = adaWorld();
      const { world, liveWorld, room, engine } = at;
      yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          yield* loseNetwork(at, 62_000);
          world.server.mode = "up";
          const before = triesFor(room, engine);
          yield* live.networkReturned;
          yield* live.networkReturned;
          yield* live.refresh;
          yield* live.networkReturned;
          yield* live.refresh;
          yield* advance(1000);
          yield* advance(10_000);
          assert.strictEqual(triesFor(room, engine), before + 1);
          assert.lengthOf(room.openSockets(engine), 1);

          // Again with the focus' own try still on its way.
          yield* loseNetwork(at, 62_000);
          world.server.mode = "up";
          room.hang = true;
          const again = triesFor(room, engine);
          yield* live.refresh;
          yield* live.networkReturned;
          yield* advance(1000);
          assert.strictEqual(triesFor(room, engine), again + 1);
        }),
      );
    }),
  );

  it.effect("cuts the pauses short at most twice in half a minute, however it flaps", () =>
    Effect.gen(function* () {
      const at = adaWorld();
      const { world, liveWorld, room, engine } = at;
      // For a minute the network says every `everySeconds` that it is back, and never works.
      const triesWhileFlapping = (live: Live["Service"], everySeconds: number) =>
        Effect.gen(function* () {
          yield* loseNetwork(at, 100_000);
          const before = triesFor(room, engine);
          for (let second = 0; second < 60; second += 1) {
            if (second % everySeconds === 0) yield* live.networkReturned;
            yield* advance(1000);
          }
          return triesFor(room, engine) - before;
        });
      yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          // Ten flaps: four are acted on. Between them fit three tries (at
          // 0, 1 and 3 seconds), or five while the limit holds the next back.
          assert.strictEqual(yield* triesWhileFlapping(live, 6), 2 * (3 + 5));
          // The last return is not dropped: once it works, the app is back.
          world.server.mode = "up";
          yield* advance(30_500);
          assert.lengthOf(room.openSockets(engine), 1);
          // Sixty flaps cost no more than ten.
          assert.isAtMost(yield* triesWhileFlapping(live, 1), 16);
        }),
      );
    }),
  );

  for (const drops of [10, 60]) {
    it.effect(`keeps the person's idle computer connected through ${drops} drops a minute`, () =>
      Effect.gen(function* () {
        const { world, liveWorld, room, engine } = adaWorld();
        const minutes = 3;
        const half = 30_000 / drops;
        /** When a socket reached the room, while the network drops and comes back for three minutes. */
        const flap = (returned: Effect.Effect<void>) =>
          Effect.gen(function* () {
            yield* advance(200_000);
            const opened: Array<number> = [];
            for (let drop = 0; drop < drops * minutes; drop += 1) {
              world.server.mode = "down";
              for (const socket of room.openSockets()) socket.close(1006);
              yield* advance(half);
              world.server.mode = "up";
              yield* returned;
              const before = triesFor(room, engine);
              yield* advance(half);
              const now = yield* Clock.currentTimeMillis;
              const reached = room.sockets
                .filter((socket) => socket.url.includes(engine))
                .slice(before)
                .filter((socket) => socket.accepted).length;
              for (let index = 0; index < reached; index += 1) opened.push(now);
            }
            return opened;
          });
        const opened = yield* run(world, liveWorld, (live) => flap(live.networkReturned));
        assert.isAtLeast(opened.length, 3);
        assert.isAtMost(mostInRoomSilence(opened), opensByPausesAlone);

        // The room hears of none of the drops: only silence tells it.
        const start = opened[0] ?? 0;
        const member: RoomMember = {
          userId: ada.id,
          role: "owner",
          accessEndsAt: null,
          channelIds: [],
          conversationIds: [],
          spaceIds: [],
          readAtMicros: 1,
        };
        let state = connect(
          emptyRoom,
          { connection: roomConnectionAt("idle", start - 60_000), member },
          start - 60_000,
        ).state;
        for (const [index, now] of [start - 1000, ...opened].entries()) {
          const swept = expire(state, new Map([["idle", now]]), now);
          const next = connect(
            swept.state,
            { connection: roomConnectionAt(`flapping ${index}`, now), member },
            now,
          );
          assert.deepStrictEqual(next.closings, []);
          state = next.state;
        }
        assert.isTrue(state.connections.has("idle"));
      }),
    );
  }

  it.effect("reads an answer that arrived while the main thread was blocked", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          room.silent = true;
          yield* live.networkReturned;
          yield* advance(250);
          yield* advance(networkReturnPongMillis);
          // The timer ran first; the answer is read right after it.
          room.openSockets(engine)[0]?.notify({
            _tag: "Presence",
            userId: grace.id,
            presence: "online",
          });
          yield* advance(networkReturnReadMillis);
          assert.strictEqual(triesFor(room, engine), 1);
        }),
      );
    }),
  );

  it.effect("gives an open connection its whole wait again when the network returns later", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          // The computer wakes, its Wi-Fi is back four seconds later, and
          // the answer comes after six: too late for the first ping alone.
          room.silent = true;
          yield* live.networkReturned;
          yield* advance(4000);
          yield* live.networkReturned;
          yield* advance(250);
          yield* advance(1750);
          room.silent = false;
          room.openSockets(engine)[0]?.notify({
            _tag: "Presence",
            userId: grace.id,
            presence: "online",
          });
          yield* advance(10_000);
          assert.strictEqual(triesFor(room, engine), 1);
        }),
      );
    }),
  );

  it.effect("lets a try go on that began after the network came back, with short pauses", () =>
    Effect.gen(function* () {
      const at = adaWorld();
      const { world, liveWorld, room, engine } = at;
      yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          // The next try comes at 121 seconds by itself, and hangs.
          yield* loseNetwork(at, 120_900);
          room.hang = true;
          const before = triesFor(room, engine);
          yield* live.networkReturned;
          yield* advance(250);
          assert.strictEqual(triesFor(room, engine), before + 1);
          assert.isFalse(room.sockets.at(-1)?.closedByApp);
          // It gives up after 15 seconds; the next follows after one.
          yield* advance(14_850);
          yield* advance(1000);
          assert.strictEqual(triesFor(room, engine), before + 2);
        }),
      );
    }),
  );

  it.effect("checks an unreachable account again, then connects", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room } = adaWorld();
      world.server.mode = "down";
      yield* run(
        world,
        liveWorld,
        (live) =>
          Effect.gen(function* () {
            yield* waitForView((view) => view.accounts[0]?.status === "unreachable");
            world.server.mode = "up";
            yield* live.networkReturned;
            yield* advance(250);
            yield* waitUntil("connected", () => room.openSockets().length === 2);
          }),
        { ready: false },
      );
    }),
  );

  it.effect("still waits before reconnecting when the server closes, right after a return", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          yield* live.networkReturned;
          yield* advance(250);
          room.openSockets(engine)[0]?.close(1012);
          yield* settleALot;
          yield* advance(999);
          assert.strictEqual(triesFor(room, engine), 1);
          yield* advance(1);
          assert.strictEqual(triesFor(room, engine), 2);
        }),
      );
    }),
  );

  it.effect("sends what was written offline once, and catches up what was missed", () =>
    Effect.gen(function* () {
      const at = adaWorld();
      const { world, liveWorld, engine, general, messageRoutes } = at;
      const posts = () =>
        world.server.requests.filter(
          (request) =>
            request.method === "POST" && request.path.split("?")[0]?.endsWith("/messages"),
        );
      const shown = yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          const messages = yield* Messages;
          yield* loseNetwork(at, 62_000);
          yield* messages.send(ada.id, engine, general.id, "First, offline", null);
          yield* messages.send(ada.id, engine, general.id, "Second, offline", null);
          yield* settleALot;
          messageRoutes.post(general, grace, "Missed by Ada");
          const failed = posts().length;
          world.server.mode = "up";
          yield* live.networkReturned;
          yield* live.refresh;
          yield* live.networkReturned;
          yield* advance(250);
          const view = yield* waitForMessages((next) => next.channel?.messages.length === 5);
          yield* advance(120_000);
          assert.strictEqual(posts().length, failed + 2);
          return view;
        }),
      );
      assert.deepStrictEqual(
        shown.channel?.messages.slice(-3).map((message) => message.text),
        ["Missed by Ada", "First, offline", "Second, offline"],
      );
    }),
  );
});

describe("Checking and refusals", () => {
  it.effect("calls the check route regularly, with JSON and the token", () =>
    Effect.gen(function* () {
      const { world, liveWorld, adaToken, engine } = adaWorld();
      const checksOf = () =>
        world.server.requests.filter(
          (request) => request.path === `/api/workspaces/${engine}/live/check`,
        );
      yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          yield* advance(539_999);
          assert.lengthOf(checksOf(), 0);
          yield* advance(1);
          yield* waitUntil("checked", () => checksOf().length === 1);
        }),
      );
      const [check] = checksOf();
      assert.strictEqual(check?.method, "POST");
      assert.strictEqual(check?.headers["authorization"], `Bearer ${adaToken}`);
      assert.strictEqual(check?.headers["content-type"], "application/json");
      assert.isUndefined(check?.body);
    }),
  );

  it.effect("hands a 401 from the check to Accounts, and does not reconnect by itself", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, adaToken, engine } = adaWorld();
      const meChecks = () => world.server.requests.filter((request) => request.path === "/api/me");
      yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          const before = meChecks().length;
          world.server.sessions.delete(adaToken);
          yield* advance(540_000);
          yield* waitUntil("Accounts checked", () => meChecks().length > before);
          yield* waitUntil("closed", () => room.openSockets(engine).length === 0);
          // Accounts dropped the token, so the account needs a new sign-in.
          yield* waitForView((view) =>
            view.accounts.every((account) => account.status !== "signed-in"),
          );
          yield* advance(120_000);
          assert.lengthOf(room.openSockets(), 0);
        }),
      );
    }),
  );

  it.effect("keeps the connections of a confirmed account while Accounts checks it again", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, adaToken, graceToken } = adaWorld([ada, grace]);
      const socketsOf = (token: string) =>
        room.sockets.filter((socket) => socket.headers["authorization"] === `Bearer ${token}`);
      const openSocketsOf = (token: string) =>
        room
          .openSockets()
          .filter((socket) => socket.headers["authorization"] === `Bearer ${token}`);
      yield* run(
        world,
        liveWorld,
        () =>
          Effect.gen(function* () {
            yield* waitForView((view) =>
              view.accounts.every((account) => account.status === "signed-in"),
            );
            // Switch active account to Grace so Grace holds the 2 open connections.
            yield* (yield* Workspaces).selectAccount(grace.id);
            yield* waitUntil(
              "Grace's connections open",
              () => openSocketsOf(graceToken).length === 2 && openSocketsOf(adaToken).length === 0,
            );
            const graceSockets = socketsOf(graceToken);
            assert.lengthOf(graceSockets, 2);
            // Ada's session ended on the server; Grace's check is held back.
            world.server.sessions.delete(adaToken);
            const graceCheck = holdRequests(world, "/api/me", { token: graceToken });
            // As after a 401 on any call, or the window's "check accounts".
            yield* Effect.forkChild((yield* Accounts).checkAccounts);
            yield* waitUntil("Grace's check is out", () => graceCheck.held() === 1);
            yield* waitForView((view) =>
              view.accounts.some(
                (account) => account.id === ada.id && account.status === "signed-out",
              ),
            );
            yield* settleALot;
            assert.deepStrictEqual(openSocketsOf(graceToken), graceSockets);
            assert.lengthOf(socketsOf(graceToken), 2);
            graceCheck.release();
            yield* waitForView((view) =>
              view.accounts.some(
                (account) => account.id === grace.id && account.status === "signed-in",
              ),
            );
            yield* advance(60_000);
            assert.deepStrictEqual(openSocketsOf(graceToken), graceSockets);
            assert.lengthOf(socketsOf(graceToken), 2);
            assert.lengthOf(openSocketsOf(adaToken), 0);
          }),
        { ready: false },
      );
    }),
  );

  it.effect(
    "opens connections only for the active account when two accounts share two workspaces, and swaps on switch",
    () =>
      Effect.gen(function* () {
        const { world, liveWorld, room, adaToken, graceToken } = adaWorld([ada, grace]);
        const openSocketsOf = (token: string) =>
          room
            .openSockets()
            .filter((socket) => socket.headers["authorization"] === `Bearer ${token}`);
        yield* run(
          world,
          liveWorld,
          () =>
            Effect.gen(function* () {
              yield* waitForView((view) =>
                view.accounts.every((account) => account.status === "signed-in"),
              );
              yield* waitUntil("Ada's two connections open", () => room.openSockets().length === 2);
              yield* settleALot;
              assert.lengthOf(room.openSockets(), 2);
              assert.lengthOf(openSocketsOf(adaToken), 2);
              assert.lengthOf(openSocketsOf(graceToken), 0);

              // Switching to Grace closes Ada's 2 sockets and opens Grace's 2 sockets.
              const workspaces = yield* Workspaces;
              yield* workspaces.selectAccount(grace.id);
              yield* waitUntil(
                "Grace's two connections open and Ada's closed",
                () =>
                  openSocketsOf(graceToken).length === 2 && openSocketsOf(adaToken).length === 0,
              );
              assert.lengthOf(room.openSockets(), 2);

              // Switching back to Ada closes Grace's 2 sockets and opens Ada's 2 sockets.
              yield* workspaces.selectAccount(ada.id);
              yield* waitUntil(
                "Ada's two connections open again",
                () =>
                  openSocketsOf(adaToken).length === 2 && openSocketsOf(graceToken).length === 0,
              );
              assert.lengthOf(room.openSockets(), 2);
            }),
          { ready: false },
        );
      }),
  );

  it.effect("closes a connection whose own token's check again answers 401", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, adaToken } = adaWorld();
      yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          const adaCheck = holdRequests(world, "/api/me", { token: adaToken });
          world.server.sessions.delete(adaToken);
          yield* Effect.forkChild((yield* Accounts).checkAccounts);
          yield* waitUntil("Ada's check is out", () => adaCheck.held() === 1);
          yield* settleALot;
          // Confirmed this run: kept while the check is out.
          assert.lengthOf(room.openSockets(), 2);
          adaCheck.release();
          yield* waitUntil("closed", () => room.openSockets().length === 0);
          yield* waitForView((view) => view.accounts[0]?.status === "signed-out");
          yield* advance(120_000);
          assert.lengthOf(room.openSockets(), 0);
        }),
      );
    }),
  );

  it.effect("closes a connection whose own token's check again answers for someone else", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, adaToken } = adaWorld();
      yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          const adaCheck = holdRequests(world, "/api/me", { token: adaToken });
          world.server.sessions.set(adaToken, grace);
          yield* Effect.forkChild((yield* Accounts).checkAccounts);
          yield* waitUntil("Ada's check is out", () => adaCheck.held() === 1);
          yield* settleALot;
          // Confirmed this run: kept while the check is out.
          assert.lengthOf(room.openSockets(), 2);
          adaCheck.release();
          yield* waitUntil("closed", () => room.openSockets().length === 0);
          yield* advance(120_000);
          assert.lengthOf(room.openSockets(), 0);
        }),
      );
    }),
  );

  it.effect("checks the account after the room says the session ended, and does not loop", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      const meChecks = () => world.server.requests.filter((request) => request.path === "/api/me");
      yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          const before = meChecks().length;
          // The server still accepts the token: it disagrees with itself.
          room.openSockets(engine)[0]?.close(4003);
          yield* waitUntil("Accounts checked", () => meChecks().length > before);
          yield* waitForView((view) =>
            view.accounts.every((account) => account.status === "signed-in"),
          );
          yield* advance(120_000);
          // The refused token is not used again by itself, for any workspace.
          assert.lengthOf(room.openSockets(engine), 0);
          // The window's focus does.
          yield* live.refresh;
          yield* waitUntil("reconnected", () => room.openSockets(engine).length === 1);
        }),
      );
    }),
  );

  it.effect(
    "loads the workspaces after the room says access ended, and stays away once it is gone",
    () =>
      Effect.gen(function* () {
        const { world, liveWorld, room, engine, workspace } = adaWorld();
        const [channelsView, workspacesView] = yield* run(world, liveWorld, () =>
          Effect.gen(function* () {
            workspace.roles.delete(ada.id);
            room.openSockets(engine)[0]?.close(4001);
            const workspaces = yield* Workspaces;
            yield* waitForWorkspaces((view) =>
              view.accounts.every((list) => list.workspaces.every((entry) => entry.id !== engine)),
            );
            yield* advance(120_000);
            return [yield* (yield* Channels).view, yield* workspaces.view] as const;
          }),
        );
        assert.lengthOf(
          room.sockets.filter((socket) => socket.url.includes(engine)),
          1,
        );
        assert.strictEqual(channelsView.notice, channelNotices.noLongerIn("Analytical Engine"));
        assert.notStrictEqual(workspacesView.selected?.workspaceId, engine);
      }),
  );

  it.effect("finds out why a connection did not open through the check route", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, compilers } = adaWorld();
      yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          const target = world.server.workspaces.find((candidate) => candidate.id === compilers);
          target?.roles.delete(ada.id);
          room.openSockets(compilers)[0]?.close(1006);
          // The handshake now fails; the check says the workspace is gone.
          yield* advance(1000);
          yield* waitForWorkspaces((view) =>
            view.accounts.every((list) => list.workspaces.every((entry) => entry.id !== compilers)),
          );
          yield* advance(120_000);
        }),
      );
      const checks = world.server.requests.filter(
        (request) => request.path === `/api/workspaces/${compilers}/live/check`,
      );
      assert.lengthOf(checks, 1);
      assert.lengthOf(
        room.sockets.filter((socket) => socket.url.includes(compilers)),
        2,
      );
    }),
  );
});

/**
 * Ada's list with a conversation with Grace ("Hello Ada"). `use` gets what
 * each message cost: whole lists loaded, messages read in Grace's, and
 * views told to the window.
 */
const withGraceListed = <A, E>(
  use: (
    setup: ReturnType<typeof adaWorld> & {
      readonly withGrace: FakeChannel;
      readonly notify: (notice: LiveNotice) => void;
      readonly costs: () => { lists: number; reads: number; views: number };
      readonly graces: Effect.Effect<ConversationView | null | undefined, never, Channels>;
    },
  ) => Effect.Effect<A, E, Services>,
  cache?: Layer.Layer<Cache>,
) =>
  Effect.gen(function* () {
    const setup = adaWorld([ada], cache);
    const { world, liveWorld, room, engine, routes, messageRoutes } = setup;
    const withGrace = routes.addConversation(engine, [grace, ada], grace).conversation;
    messageRoutes.post(withGrace, grace, "Hello Ada");
    const count = (route: string) =>
      world.server.requests.filter(
        (request) => request.method === "GET" && request.path.split("?")[0] === route,
      ).length;
    return yield* run(world, liveWorld, () =>
      Effect.gen(function* () {
        const channels = yield* Channels;
        yield* settleALot;
        let views = 0;
        yield* channels.follow(
          Effect.sync(() => {
            views += 1;
          }),
        );
        const taken = { lists: 0, reads: 0, views: 0 };
        const costs = () => {
          const now = {
            lists: count(`/api/workspaces/${engine}/channels`),
            reads: count(`/api/workspaces/${engine}/channels/${withGrace.id}/messages`),
            views,
          };
          const since = {
            lists: now.lists - taken.lists,
            reads: now.reads - taken.reads,
            views: now.views - taken.views,
          };
          Object.assign(taken, now);
          return since;
        };
        costs();
        return yield* use({
          ...setup,
          withGrace,
          notify: (notice) => room.openSockets(engine)[0]?.notify(notice),
          costs,
          graces: Effect.map(
            channels.view,
            (view) =>
              view.workspace?.channels.find((channel) => channel.id === withGrace.id)?.conversation,
          ),
        });
      }),
    );
  });

/**
 * Grace edits her "Hello Ada" to "Edited", and the list load that brings
 * the new words is held, to fail. Then she answers in the thread: a plain
 * reply, read alone, that says nothing of the edit.
 */
const editWithListHeld = ({
  world,
  engine,
  messageRoutes,
  withGrace,
  notify,
}: Pick<ReturnType<typeof adaWorld>, "world" | "engine" | "messageRoutes"> & {
  readonly withGrace: FakeChannel;
  readonly notify: (notice: LiveNotice) => void;
}) =>
  Effect.gen(function* () {
    const hello = messageRoutes.messages.find((message) => message.channelId === withGrace.id);
    if (hello === undefined) throw new Error("No message");
    const held = holdRequests(world, `/api/workspaces/${engine}/channels`, { count: 1 });
    messageRoutes.edit(hello, "Edited");
    notify({
      _tag: "MessagesChanged",
      channelId: withGrace.id,
      change: messageRoutes.latestChangeOf(withGrace.id),
    });
    yield* waitUntil("the list's load is out", () => held.held() === 1);
    const reply = () => {
      const { sequence } = messageRoutes.reply(hello, grace, "An aside");
      notify({
        ...newMessage(withGrace.id, sequence),
        authorUserId: grace.id,
        inMainList: false,
      });
    };
    return { fail: () => held.release("fail"), reply };
  });

describe("What the room says", () => {
  it.effect(
    "keeps presence from Hello and each change, and drops it when the connection drops",
    () =>
      Effect.gen(function* () {
        const { world, liveWorld, room, engine } = adaWorld();
        const [connected, changed, dropped] = yield* run(world, liveWorld, () =>
          Effect.gen(function* () {
            const socket = room.openSockets(engine)[0];
            socket?.notify({
              _tag: "Hello",
              protocolVersion: 1,
              people: [
                { userId: ada.id, presence: "online" },
                { userId: grace.id, presence: "away" },
              ],
            });
            const first = yield* waitForLive((view) => view.workspace?.presence !== null);
            socket?.notify({ _tag: "Presence", userId: grace.id, presence: "online" });
            const second = yield* waitForLive((view) =>
              (view.workspace?.presence ?? []).some(
                (person) => person.userId === grace.id && person.presence === "online",
              ),
            );
            socket?.close(1006);
            const third = yield* waitForLive((view) => view.workspace?.presence === null);
            return [first, second, third] as const;
          }),
        );
        assert.deepStrictEqual(connected.workspace?.presence, [
          { userId: ada.id, presence: "online" },
          { userId: grace.id, presence: "away" },
        ]);
        assert.isTrue(connected.workspace?.othersOffline);
        assert.lengthOf(changed.workspace?.presence ?? [], 2);
        assert.isFalse(dropped.workspace?.othersOffline);
      }),
  );

  it.effect("replaces presence with a later Hello, so a lost offline or hidden heals", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      const healed = yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          const socket = room.openSockets(engine)[0];
          socket?.notify({
            _tag: "Hello",
            protocolVersion: 1,
            people: [{ userId: ada.id, presence: "online" }],
          });
          yield* waitForLive((view) => view.workspace?.presence?.length === 1);
          // Grace and Alan come online; the notices that they went offline
          // (Grace) and out of sight (Alan) are lost.
          socket?.notify({ _tag: "Presence", userId: grace.id, presence: "online" });
          socket?.notify({ _tag: "Presence", userId: "alan", presence: "away" });
          yield* waitForLive((view) => view.workspace?.presence?.length === 3);
          // The room's Hello after the next check.
          socket?.notify({
            _tag: "Hello",
            protocolVersion: 1,
            people: [{ userId: ada.id, presence: "away" }],
          });
          return yield* waitForLive((view) => view.workspace?.presence?.length === 1);
        }),
      );
      assert.deepStrictEqual(healed.workspace?.presence, [{ userId: ada.id, presence: "away" }]);
    }),
  );

  it.effect("forgets someone the room says the person may no longer see", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      const hidden = yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          const socket = room.openSockets(engine)[0];
          socket?.notify({
            _tag: "Hello",
            protocolVersion: 1,
            people: [
              { userId: ada.id, presence: "online" },
              { userId: grace.id, presence: "online" },
            ],
          });
          yield* waitForLive((view) => view.workspace?.presence?.length === 2);
          socket?.notify({ _tag: "Presence", userId: grace.id, presence: "hidden" });
          return yield* waitForLive((view) => view.workspace?.presence?.length === 1);
        }),
      );
      assert.deepStrictEqual(hidden.workspace?.presence, [{ userId: ada.id, presence: "online" }]);
    }),
  );

  it.effect("fetches a new message of the channel on screen, and ends its author's typing", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine, general, messageRoutes } = adaWorld();
      const [typing, after] = yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          const socket = room.openSockets(engine)[0];
          socket?.notify({ _tag: "Typing", channelId: general.id, userId: grace.id, typing: true });
          const typingView = yield* waitForLive(
            (view) => (view.workspace?.typing?.userIds.length ?? 0) > 0,
          );
          const hello = messageRoutes.post(general, grace, "Live hello");
          // The channel's largest position goes to `Messages`, which pages by it.
          socket?.notify({
            _tag: "ChannelMessage",
            channelId: general.id,
            sequence: 3,
            position: hello.position,
          });
          yield* waitForMessages((view) => view.channel?.messages.length === 3);
          return [
            typingView,
            yield* waitForLive((view) => view.workspace?.typing?.userIds.length === 0),
          ] as const;
        }),
      );
      assert.deepStrictEqual(typing.workspace?.typing, {
        channelId: general.id,
        userIds: [grace.id],
        threads: [],
      });
      assert.deepStrictEqual(after.workspace?.typing?.userIds, []);
    }),
  );

  it.effect("keeps typing in a thread apart from the channel's, and drops it with the socket", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine, general } = adaWorld();
      const parentMessageId = crypto.randomUUID();
      const linus = "linusUserId0000000000000000000l";
      const [both, threadOnly, dropped] = yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          const socket = room.openSockets(engine)[0];
          socket?.notify({ _tag: "Typing", channelId: general.id, userId: grace.id, typing: true });
          socket?.notify({
            _tag: "ThreadTyping",
            channelId: general.id,
            parentMessageId,
            userId: linus,
            typing: true,
          });
          const typingBoth = yield* waitForLive(
            (view) => (view.workspace?.typing?.threads.length ?? 0) > 0,
          );
          // Grace stops in the channel; Linus types on in the thread.
          socket?.notify({
            _tag: "Typing",
            channelId: general.id,
            userId: grace.id,
            typing: false,
          });
          const inThread = yield* waitForLive(
            (view) => view.workspace?.typing?.userIds.length === 0,
          );
          socket?.close(4000);
          return [
            typingBoth,
            inThread,
            yield* waitForLive((view) => view.workspace?.connection !== "connected"),
          ] as const;
        }),
      );
      assert.deepStrictEqual(both.workspace?.typing, {
        channelId: general.id,
        userIds: [grace.id],
        threads: [{ parentMessageId, userIds: [linus] }],
      });
      assert.deepStrictEqual(threadOnly.workspace?.typing, {
        channelId: general.id,
        userIds: [],
        threads: [{ parentMessageId, userIds: [linus] }],
      });
      assert.deepStrictEqual(dropped.workspace?.typing, {
        channelId: general.id,
        userIds: [],
        threads: [],
      });
    }),
  );

  it.effect("lets typing expire six seconds after the last typing: true", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine, general } = adaWorld();
      yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          const socket = room.openSockets(engine)[0];
          const typing = {
            _tag: "Typing",
            channelId: general.id,
            userId: grace.id,
            typing: true,
          } as const;
          socket?.notify(typing);
          yield* waitForLive((view) => view.workspace?.typing?.userIds.length === 1);
          yield* advance(4000);
          socket?.notify(typing);
          yield* settleALot;
          yield* advance(4000);
          assert.deepStrictEqual((yield* live.view).workspace?.typing?.userIds, [grace.id]);
          yield* advance(2000);
          assert.deepStrictEqual((yield* live.view).workspace?.typing?.userIds, []);
          // The person's own typing, from another computer, never shows.
          socket?.notify({ ...typing, userId: ada.id });
          yield* settleALot;
          assert.deepStrictEqual((yield* live.view).workspace?.typing?.userIds, []);
        }),
      );
    }),
  );

  it.effect("loads the channels again for a burst of changes at most twice", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      const channelsPath = `/api/workspaces/${engine}/channels`;
      const loads = () =>
        world.server.requests.filter(
          (request) => request.method === "GET" && request.path === channelsPath,
        ).length;
      const [before, after] = yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          const first = loads();
          const held = holdRequests(world, channelsPath, { count: 1 });
          const socket = room.openSockets(engine)[0];
          for (let index = 0; index < 5; index += 1) socket?.notify({ _tag: "ChannelsChanged" });
          yield* waitUntil("one load out", () => held.held() === 1);
          for (let index = 0; index < 5; index += 1) socket?.notify({ _tag: "ChannelsChanged" });
          yield* settleALot;
          held.release();
          yield* settleALot;
          return [first, loads()] as const;
        }),
      );
      assert.strictEqual(after - before, 2);
    }),
  );

  it.effect("loads the people of the channel on screen again when the channels changed", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine, plans } = adaWorld();
      const peoplePath = `/api/workspaces/${engine}/channels/${plans.id}/members`;
      const loads = () =>
        world.server.requests.filter(
          (request) => request.method === "GET" && request.path === peoplePath,
        ).length;
      const [before, after] = yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          const channels = yield* Channels;
          yield* channels.select(ada.id, engine, plans.id);
          yield* channels.loadPeople(ada.id, engine, plans.id);
          yield* settleALot;
          const first = loads();
          room.openSockets(engine)[0]?.notify({ _tag: "ChannelsChanged" });
          yield* waitUntil("reloaded", () => loads() > first);
          yield* settleALot;
          return [first, loads()] as const;
        }),
      );
      assert.strictEqual(after - before, 1);
    }),
  );

  it.effect(
    "loads the people of a public channel viewed without joining when the channels changed",
    () =>
      Effect.gen(function* () {
        const { world, liveWorld, room, engine, lounge } = adaWorld();
        const peoplePath = `/api/workspaces/${engine}/channels/${lounge.id}/members`;
        const loads = () =>
          world.server.requests.filter(
            (request) => request.method === "GET" && request.path === peoplePath,
          ).length;
        const [before, after] = yield* run(world, liveWorld, () =>
          Effect.gen(function* () {
            const channels = yield* Channels;
            yield* channels.browse(ada.id, engine);
            yield* channels.viewChannel(ada.id, engine, lounge.id);
            yield* channels.loadPeople(ada.id, engine, lounge.id);
            yield* settleALot;
            const first = loads();
            room.openSockets(engine)[0]?.notify({ _tag: "ChannelsChanged" });
            yield* waitUntil("reloaded", () => loads() > first);
            yield* settleALot;
            return [first, loads()] as const;
          }),
        );
        assert.strictEqual(after - before, 1);
      }),
  );

  it.effect("loads the members, and the workspaces, when the members changed", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      const count = (path: string) =>
        world.server.requests.filter((request) => request.method === "GET" && request.path === path)
          .length;
      const membersPath = `/api/workspaces/${engine}/members`;
      const [before, after] = yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          const first = [count(membersPath), count("/api/workspaces")];
          room.openSockets(engine)[0]?.notify({ _tag: "MembersChanged" });
          yield* waitUntil("reloaded", () => count(membersPath) > (first[0] ?? 0));
          yield* settleALot;
          return [first, [count(membersPath), count("/api/workspaces")]] as const;
        }),
      );
      assert.strictEqual((after[0] ?? 0) - (before[0] ?? 0), 1);
      assert.strictEqual((after[1] ?? 0) - (before[1] ?? 0), 1);
    }),
  );

  it.effect("loads the Slack connection and the channels again when the room says it changed", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      const slackPath = `/api/workspaces/${engine}/slack`;
      const count = (path = slackPath) =>
        world.server.requests.filter((request) => request.method === "GET" && request.path === path)
          .length;
      const channelsPath = `/api/workspaces/${engine}/channels`;
      const view = yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          yield* settleALot;
          const before = count();
          const channelsBefore = count(channelsPath);
          liveWorld.slackRoutes.connections.set(engine, {
            teamName: "Example Team",
            status: "connected",
            connectedByName: "Grace",
            disconnectedBy: null,
          });
          room.openSockets(engine)[0]?.notify({ _tag: "SlackChanged" });
          yield* waitUntil("reloaded", () => count() > before);
          // A link or an unlink changes a channel's Slack mark.
          yield* waitUntil("channels reloaded", () => count(channelsPath) > channelsBefore);
          return yield* waitForSlack(
            (current) => current.workspace?.connection?.workspace?.status === "connected",
          );
        }),
      );
      assert.strictEqual(view.workspace?.connection?.workspace?.connectedByName, "Grace");
    }),
  );

  it.effect("loads the custom emoji again when the room says they changed", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      const emojiPath = `/api/workspaces/${engine}/emoji`;
      const count = () =>
        world.server.requests.filter(
          (request) => request.method === "GET" && request.path === emojiPath,
        ).length;
      yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          yield* settleALot;
          const before = count();
          room.openSockets(engine)[0]?.notify({ _tag: "CustomEmojiChanged" });
          yield* waitUntil("emoji reloaded", () => count() > before);
        }),
      );
    }),
  );

  it.effect("reads only the emoji import again on a Slack change, and only while it is shown", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      const count = (path: string) =>
        world.server.requests.filter((request) => request.method === "GET" && request.path === path)
          .length;
      const listPath = `/api/workspaces/${engine}/emoji`;
      const importPath = `/api/workspaces/${engine}/emoji/import`;
      const slackPath = `/api/workspaces/${engine}/slack`;
      const counts = yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          yield* settleALot;
          const notify = Effect.gen(function* () {
            const slackBefore = count(slackPath);
            room.openSockets(engine)[0]?.notify({ _tag: "SlackChanged", linksChanged: false });
            yield* waitUntil("Slack reloaded", () => count(slackPath) > slackBefore);
            yield* settleALot;
          });
          const listBefore = count(listPath);
          yield* notify;
          const hidden = { list: count(listPath) - listBefore, import: count(importPath) };
          yield* (yield* CustomEmoji).showSettings(true);
          const importShown = count(importPath);
          yield* notify;
          return { hidden, shownImport: count(importPath) - importShown };
        }),
      );
      assert.deepStrictEqual(counts.hidden, { list: 0, import: 0 });
      assert.strictEqual(counts.shownImport, 1);
    }),
  );

  it.effect(
    "loads the channels again on a Slack change only when it says a link changed, or does not say",
    () =>
      Effect.gen(function* () {
        const { world, liveWorld, room, engine } = adaWorld();
        const count = (path: string) =>
          world.server.requests.filter(
            (request) => request.method === "GET" && request.path === path,
          ).length;
        const slackPath = `/api/workspaces/${engine}/slack`;
        const channelsPath = `/api/workspaces/${engine}/channels`;
        const loads = yield* run(world, liveWorld, () =>
          Effect.gen(function* () {
            yield* settleALot;
            const notify = (notice: { readonly _tag: "SlackChanged"; linksChanged?: boolean }) =>
              Effect.gen(function* () {
                const slackBefore = count(slackPath);
                const channelsBefore = count(channelsPath);
                room.openSockets(engine)[0]?.notify(notice);
                yield* waitUntil("Slack reloaded", () => count(slackPath) > slackBefore);
                yield* settleALot;
                return count(channelsPath) - channelsBefore;
              });
            return {
              quiet: yield* notify({ _tag: "SlackChanged", linksChanged: false }),
              linked: yield* notify({ _tag: "SlackChanged", linksChanged: true }),
              older: yield* notify({ _tag: "SlackChanged" }),
            };
          }),
        );
        assert.deepStrictEqual(loads, { quiet: 0, linked: 1, older: 1 });
      }),
  );

  it.effect(
    "loads the channels again when Zeke Sync's state changes, even on a notice that says no link changed",
    () =>
      Effect.gen(function* () {
        const { world, liveWorld, room, engine } = adaWorld();
        const count = (path: string) =>
          world.server.requests.filter(
            (request) => request.method === "GET" && request.path === path,
          ).length;
        const slackPath = `/api/workspaces/${engine}/slack`;
        const channelsPath = `/api/workspaces/${engine}/channels`;
        const connected = {
          teamName: "Example Team",
          status: "connected" as const,
          connectedByName: "Grace",
          disconnectedBy: null,
        };
        const loads = yield* run(world, liveWorld, () =>
          Effect.gen(function* () {
            liveWorld.slackRoutes.connections.set(engine, { ...connected, bot: { state: "none" } });
            const notify = (bot: "none" | "ready" | "revoked") =>
              Effect.gen(function* () {
                liveWorld.slackRoutes.connections.set(engine, {
                  ...connected,
                  bot: { state: bot },
                });
                const slackBefore = count(slackPath);
                const channelsBefore = count(channelsPath);
                room.openSockets(engine)[0]?.notify({ _tag: "SlackChanged", linksChanged: false });
                yield* waitUntil("Slack reloaded", () => count(slackPath) > slackBefore);
                yield* settleALot;
                return count(channelsPath) - channelsBefore;
              });
            // The first answer with the bot: then each change of its state.
            yield* notify("none");
            return {
              approved: yield* notify("ready"),
              same: yield* notify("ready"),
              revoked: yield* notify("revoked"),
            };
          }),
        );
        assert.deepStrictEqual(loads, { approved: 1, same: 0, revoked: 1 });
      }),
  );

  it.effect(
    "reloads held channel people on SlackChanged and on a live Slack-only ChannelMessage",
    () =>
      Effect.gen(function* () {
        const { world, liveWorld, room, engine, general } = adaWorld();
        const membersPath = `/api/workspaces/${engine}/channels/${general.id}/members`;
        const count = () =>
          world.server.requests.filter(
            (request) => request.method === "GET" && request.path === membersPath,
          ).length;
        const counts = yield* run(world, liveWorld, () =>
          Effect.gen(function* () {
            const channels = yield* Channels;
            yield* channels.loadPeopleQuietly(ada.id, engine, general.id);
            yield* waitUntil("people loaded", () => count() >= 1);
            yield* settleALot;

            const beforeSlack = count();
            room.openSockets(engine)[0]?.notify({ _tag: "SlackChanged", linksChanged: false });
            yield* waitUntil("reloaded after SlackChanged", () => count() > beforeSlack);
            const afterSlack = count() - beforeSlack;

            yield* settleALot;
            const beforeZekeMsg = count();
            room.openSockets(engine)[0]?.notify({
              _tag: "ChannelMessage",
              channelId: general.id,
              sequence: 1,
              authorUserId: grace.id,
            });
            yield* settleALot;
            const afterZekeMsg = count() - beforeZekeMsg;

            const beforeSlackMsg = count();
            room.openSockets(engine)[0]?.notify({
              _tag: "ChannelMessage",
              channelId: general.id,
              sequence: 2,
              authorUserId: null,
            });
            yield* waitUntil("reloaded after Slack message", () => count() > beforeSlackMsg);
            const afterSlackMsg = count() - beforeSlackMsg;

            return { afterSlack, afterZekeMsg, afterSlackMsg };
          }),
        );
        assert.deepStrictEqual(counts, { afterSlack: 1, afterZekeMsg: 0, afterSlackMsg: 1 });
      }),
  );

  it.effect("loads the channels again when the members changed, for a person who left", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine, workspace, routes } = adaWorld();
      const withGrace = routes.addConversation(engine, [grace, ada], ada).conversation;
      const view = yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          yield* waitForChannels((current) =>
            (current.workspace?.channels ?? []).some((channel) => channel.id === withGrace.id),
          );
          workspace.roles.delete(grace.id);
          room.openSockets(engine)[0]?.notify({ _tag: "MembersChanged" });
          return yield* waitForChannels(
            (current) =>
              current.workspace?.channels
                .find((channel) => channel.id === withGrace.id)
                ?.conversation?.people.find((person) => person.userId === grace.id)
                ?.isInWorkspace === false,
          );
        }),
      );
      assert.isNotNull(view.workspace);
    }),
  );

  it.effect(
    "brings a conversation someone else started into the list at its first message, then moves it up with each message, read alone",
    () =>
      Effect.gen(function* () {
        const { world, liveWorld, room, engine, general, messageRoutes, routes } = adaWorld();
        const channelsPath = `/api/workspaces/${engine}/channels`;
        const loads = () =>
          world.server.requests.filter(
            (request) => request.method === "GET" && request.path === channelsPath,
          ).length;
        const [view, afterChannelMessage, afterConversationMessage, before, after, preview] =
          yield* run(world, liveWorld, () =>
            Effect.gen(function* () {
              yield* settleALot;
              const socket = room.openSockets(engine)[0];
              // A message in a channel of the list loads no list.
              const beforeChannel = loads();
              messageRoutes.post(general, grace, "In general");
              socket?.notify({ _tag: "ChannelMessage", channelId: general.id, sequence: 3 });
              yield* waitForMessages((current) => current.channel?.messages.length === 3);
              yield* settleALot;
              const afterChannel = loads() - beforeChannel;
              // Grace starts a conversation with Ada: its first message is
              // the only notice of it.
              const started = routes.addConversation(engine, [grace, ada], grace).conversation;
              messageRoutes.post(started, grace, "Hello Ada");
              socket?.notify({ _tag: "ChannelMessage", channelId: started.id, sequence: 1 });
              const listed = yield* waitForChannels((current) =>
                (current.workspace?.channels ?? []).some((channel) => channel.id === started.id),
              );
              yield* settleALot;
              const conversationOf = (current: ChannelsView) =>
                current.workspace?.channels.find((channel) => channel.id === started.id)
                  ?.conversation;
              const entryBefore = conversationOf(listed)?.lastEntryAt;
              // A message in a conversation of the list moves it to the
              // top with its words, and loads no list.
              const listedLoads = loads();
              messageRoutes.post(started, grace, "Again");
              socket?.notify({ ...newMessage(started.id, 2), authorUserId: grace.id });
              const bumped = yield* waitForChannels(
                (current) => conversationOf(current)?.lastEntryPreview?.text === "Again",
              );
              yield* settleALot;
              return [
                listed,
                afterChannel,
                loads() - listedLoads,
                entryBefore,
                conversationOf(bumped)?.lastEntryAt,
                conversationOf(bumped)?.lastEntryPreview,
              ] as const;
            }),
          );
        assert.isNotNull(view.workspace);
        assert.strictEqual(afterChannelMessage, 0);
        assert.strictEqual(afterConversationMessage, 0);
        assert.notDeepEqual(after, before);
        assert.deepStrictEqual(preview, {
          kind: "message",
          text: "Again",
          authorName: grace.name,
          isSelf: false,
        });
      }),
  );

  it.effect(
    "shows a conversation's new message from one read, shared with its notification, one view and one cached row, and keeps it for a start offline",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const rows = watchRowsWritten();
        yield* withGraceListed(
          ({ liveWorld, messageRoutes, withGrace, notify, costs, graces }) =>
            Effect.gen(function* () {
              const { createdAt } = messageRoutes.post(withGrace, grace, "Lunch, <@user_ada>?");
              rows.reset();
              notify({ ...newMessage(withGrace.id, 2), authorUserId: grace.id });
              yield* settleALot;
              assert.deepStrictEqual(costs(), { lists: 0, reads: 1, views: 1 });
              assert.strictEqual(rows.count(), 1);
              assert.lengthOf(liveWorld.notifier.shown, 1);
              const shown = yield* graces;
              assert.strictEqual(shown?.lastEntryPreview?.isSelf, false);
              assert.strictEqual(shown?.lastEntryPreview?.authorName, grace.name);
              assert.strictEqual(shown?.lastEntryAt?.epochMilliseconds, Date.parse(createdAt));
              // The room says it again: nothing more.
              notify({ ...newMessage(withGrace.id, 2), authorUserId: grace.id });
              yield* settleALot;
              assert.deepStrictEqual(costs(), { lists: 0, reads: 0, views: 0 });
            }),
          Cache.layer({ folder }),
        ).pipe(Effect.ensuring(Effect.sync(rows.stop)));
        const file = readdirSync(folder).find((name) => name.endsWith(".sqlite")) ?? "";
        const kept = openCacheDatabase(join(folder, file));
        const words = kept
          .workspaces()
          .flatMap(({ id }) => kept.channels(id))
          .map((channel) => channel.conversation?.lastEntryPreview?.text);
        kept.close();
        assert.isTrue(words.some((text) => text?.startsWith("Lunch, ") === true));
      }),
  );

  it.effect("takes the message the channel on screen just read, with no read of its own", () =>
    withGraceListed(({ engine, messageRoutes, withGrace, notify, costs, graces }) =>
      Effect.gen(function* () {
        yield* (yield* Channels).select(ada.id, engine, withGrace.id);
        yield* waitForMessages((view) => view.channel?.messages.length === 1);
        yield* settleALot;
        costs();
        const { position } = messageRoutes.post(withGrace, grace, "On screen");
        // An own message, from another computer: it notifies nobody.
        notify({ ...newMessage(withGrace.id, 2), position, authorUserId: ada.id });
        yield* settleALot;
        const { lists, reads } = costs();
        assert.deepStrictEqual({ lists, reads }, { lists: 0, reads: 1 });
        assert.strictEqual((yield* graces)?.lastEntryPreview?.text, "On screen");
      }),
    ),
  );

  it.effect("moves a conversation for a plain reply, and keeps its preview", () =>
    withGraceListed(({ messageRoutes, withGrace, notify, costs, graces }) =>
      Effect.gen(function* () {
        const parent = messageRoutes.post(withGrace, grace, "Parent");
        notify({ ...newMessage(withGrace.id, 2), authorUserId: grace.id });
        yield* settleALot;
        const reply = messageRoutes.reply(parent, grace, "An aside");
        notify({
          ...newMessage(withGrace.id, reply.sequence),
          authorUserId: grace.id,
          inMainList: false,
        });
        yield* settleALot;
        assert.strictEqual(costs().lists, 0);
        const shown = yield* graces;
        assert.strictEqual(shown?.lastEntryPreview?.text, "Parent");
        assert.strictEqual(shown?.lastEntryAt?.epochMilliseconds, Date.parse(reply.createdAt));
      }),
    ),
  );

  const listStatus = Effect.flatMap(Channels, (channels) =>
    Effect.map(channels.view, (view) => view.workspace?.status),
  );

  it.effect("repairs a list whose load failed at the next message, though it was read", () =>
    withGraceListed((setup) =>
      Effect.gen(function* () {
        const { fail, reply } = yield* editWithListHeld(setup);
        fail();
        yield* settleALot;
        assert.strictEqual(yield* listStatus, "unreachable");
        assert.strictEqual((yield* setup.graces)?.lastEntryPreview?.text, "Hello Ada");
        setup.costs();
        reply();
        yield* settleALot;
        assert.strictEqual((yield* setup.graces)?.lastEntryPreview?.text, "Edited");
        assert.strictEqual(yield* listStatus, "loaded");
        assert.strictEqual(setup.costs().lists, 1);
        // Repaired: the next message loads no list.
        reply();
        yield* settleALot;
        assert.strictEqual(setup.costs().lists, 0);
      }),
    ),
  );

  it.effect("loads the list once more when its load fails after a message came meanwhile", () =>
    withGraceListed((setup) =>
      Effect.gen(function* () {
        const { fail, reply } = yield* editWithListHeld(setup);
        reply();
        yield* settleALot;
        setup.costs();
        fail();
        yield* settleALot;
        assert.strictEqual((yield* setup.graces)?.lastEntryPreview?.text, "Edited");
        assert.strictEqual(yield* listStatus, "loaded");
        assert.strictEqual(setup.costs().lists, 1);
      }),
    ),
  );

  it.effect("asks a server whose list keeps failing once per message, and never by itself", () =>
    withGraceListed((setup) =>
      Effect.gen(function* () {
        const { world, engine } = setup;
        const { fail, reply } = yield* editWithListHeld(setup);
        const listPath = `/api/workspaces/${engine}/channels`;
        fail();
        yield* settleALot;
        const answering = world.server.answer;
        let asked = 0;
        world.server.answer = async (input, init) => {
          if (requestUrl(input).pathname !== listPath) return answering(input, init);
          asked += 1;
          throw new TypeError("fetch failed");
        };
        for (const expected of [1, 2, 3]) {
          reply();
          yield* settleALot;
          assert.strictEqual(asked, expected);
        }
        world.server.answer = answering;
        // Three messages while one load is out: that load, and one after it.
        const out = holdRequests(world, listPath, { count: 1 });
        reply();
        yield* waitUntil("the list's load is out", () => out.held() === 1);
        const failing = holdRequests(world, listPath);
        failing.release("fail");
        reply();
        reply();
        yield* settleALot;
        out.release("fail");
        yield* settleALot;
        assert.strictEqual(out.held() + failing.held(), 2);
        assert.strictEqual(yield* listStatus, "unreachable");
      }),
    ),
  );

  it.effect(
    "loads the whole list when the message cannot be read, is gone, or the notice says nothing of it",
    () =>
      withGraceListed(({ world, engine, messageRoutes, withGrace, notify, costs, graces }) =>
        Effect.gen(function* () {
          const textNow = Effect.map(graces, (shown) => shown?.lastEntryPreview?.text);
          const messagesPath = `/api/workspaces/${engine}/channels/${withGrace.id}/messages`;
          // The connection drops between the notice and the read.
          const dropped = holdRequests(world, messagesPath, { count: 1 });
          messageRoutes.post(withGrace, grace, "Dropped");
          notify({ ...newMessage(withGrace.id, 2), authorUserId: grace.id });
          yield* waitUntil("the read is out", () => dropped.held() === 1);
          assert.strictEqual(costs().lists, 0);
          dropped.release("fail");
          yield* waitForChannelsText(withGrace.id, "Dropped");
          yield* settleALot;
          assert.strictEqual(costs().lists, 1);

          // No answer for three seconds: the list, once, and the late answer changes nothing.
          const slow = holdRequests(world, messagesPath, { count: 1 });
          messageRoutes.post(withGrace, grace, "Slow");
          notify({ ...newMessage(withGrace.id, 3), authorUserId: grace.id });
          yield* waitUntil("the read is out", () => slow.held() === 1);
          yield* advance(3_000);
          yield* waitForChannelsText(withGrace.id, "Slow");
          yield* settleALot;
          assert.strictEqual(costs().lists, 1);
          slow.release();
          yield* settleALot;
          assert.strictEqual(costs().lists, 0);

          // The read fails after a plain reply behind it was placed.
          const behind = holdRequests(world, messagesPath, { count: 1 });
          const parent = messageRoutes.post(withGrace, grace, "Behind a reply");
          notify({ ...newMessage(withGrace.id, 4), authorUserId: grace.id });
          yield* waitUntil("the read is out", () => behind.held() === 1);
          messageRoutes.reply(parent, grace, "An aside");
          notify({ ...newMessage(withGrace.id, 5), authorUserId: grace.id, inMainList: false });
          yield* settleALot;
          assert.strictEqual(costs().lists, 0);
          assert.strictEqual(yield* textNow, "Slow");
          behind.release("fail");
          yield* waitForChannelsText(withGrace.id, "Behind a reply");
          yield* settleALot;
          assert.strictEqual(costs().lists, 1);

          // Deleted before it was read.
          messageRoutes.remove(messageRoutes.post(withGrace, grace, "Gone"));
          notify({ ...newMessage(withGrace.id, 6), authorUserId: grace.id });
          yield* settleALot;
          assert.strictEqual(costs().lists, 1);

          // An older server, or a history line: no `inMainList`, and no read.
          messageRoutes.post(withGrace, grace, "Said nothing of");
          notify({ _tag: "ChannelMessage", channelId: withGrace.id, sequence: 7 });
          yield* settleALot;
          const { lists, reads } = costs();
          assert.deepStrictEqual({ lists, reads }, { lists: 1, reads: 0 });
          assert.strictEqual(yield* textNow, "Said nothing of");
        }),
      ),
  );

  it.effect(
    "loads the list again when a conversation's message is edited or deleted, never for a reaction, so its preview never keeps old words",
    () =>
      Effect.gen(function* () {
        const { world, liveWorld, room, engine, messageRoutes, routes } = adaWorld();
        const channelsPath = `/api/workspaces/${engine}/channels`;
        const loads = () =>
          world.server.requests.filter(
            (request) => request.method === "GET" && request.path === channelsPath,
          ).length;
        const withGrace = routes.addConversation(engine, [grace, ada], grace).conversation;
        const last = messageRoutes.post(withGrace, grace, "Meet at noon");
        const previewOf = (current: ChannelsView) =>
          current.workspace?.channels.find((channel) => channel.id === withGrace.id)?.conversation
            ?.lastEntryPreview?.text;
        const [listed, edited, deleted, reactionLoads] = yield* run(world, liveWorld, () =>
          Effect.gen(function* () {
            const first = yield* waitForChannels(
              (current) => previewOf(current) === "Meet at noon",
            );
            yield* settleALot;
            const socket = room.openSockets(engine)[0];
            messageRoutes.edit(last, "Meet at one");
            socket?.notify({
              _tag: "MessagesChanged",
              channelId: withGrace.id,
              change: messageRoutes.latestChangeOf(withGrace.id),
            });
            const afterEdit = yield* waitForChannels(
              (current) => previewOf(current) === "Meet at one",
            );
            yield* settleALot;
            messageRoutes.remove(last);
            socket?.notify({
              _tag: "MessagesChanged",
              channelId: withGrace.id,
              change: messageRoutes.latestChangeOf(withGrace.id),
              deletedSequence: last.sequence,
            });
            const afterDelete = yield* waitForChannels(
              (current) => previewOf(current) === "Message deleted",
            );
            yield* settleALot;
            const beforeReaction = loads();
            socket?.notify({
              _tag: "MessagesChanged",
              channelId: withGrace.id,
              change: messageRoutes.latestChangeOf(withGrace.id) + 1,
              reactionOnly: true,
            });
            yield* settleALot;
            return [first, afterEdit, afterDelete, loads() - beforeReaction] as const;
          }),
        );
        assert.strictEqual(previewOf(listed), "Meet at noon");
        assert.strictEqual(previewOf(edited), "Meet at one");
        assert.strictEqual(previewOf(deleted), "Message deleted");
        assert.strictEqual(reactionLoads, 0);
      }),
  );

  it.effect("loads the list when the catch-up after a check names a channel it lacks", () =>
    Effect.gen(function* () {
      const { world, liveWorld, engine, messageRoutes, routes } = adaWorld();
      const channelsPath = `/api/workspaces/${engine}/channels`;
      const sequencesPath = `/api/workspaces/${engine}/channel-sequences`;
      const loads = () =>
        world.server.requests.filter(
          (request) => request.method === "GET" && request.path === channelsPath,
        ).length;
      const view = yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          yield* settleALot;
          const before = loads();
          // The check's own reload of the list runs before the catch-up
          // answers, which is held until the conversation exists.
          const held = holdRequests(world, sequencesPath, { count: 1 });
          yield* advance(540_000);
          yield* waitUntil("catch-up held", () => held.held() === 1);
          yield* waitUntil("list reloaded", () => loads() > before);
          yield* settleALot;
          const started = routes.addConversation(engine, [grace, ada], grace).conversation;
          messageRoutes.post(started, grace, "While the list loaded");
          held.release();
          return yield* waitForChannels((current) =>
            (current.workspace?.channels ?? []).some((channel) => channel.id === started.id),
          );
        }),
      );
      assert.isNotNull(view.workspace);
    }),
  );
});

describe("What the app tells the room", () => {
  it.effect("says Away after five minutes without use, and Active when used again", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room } = adaWorld();
      yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          room.silent = false;
          yield* advance(299_000);
          for (const socket of room.openSockets()) {
            assert.deepStrictEqual(clientMessagesOn(socket), []);
          }
          yield* advance(1000);
          yield* live.reportUse;
          yield* live.reportUse;
          yield* advance(60_000);
          for (const socket of room.openSockets()) {
            assert.deepStrictEqual(clientMessagesOn(socket), [
              { _tag: "Away" },
              { _tag: "Active" },
            ]);
          }
        }),
      );
    }),
  );

  it.effect("waits out the room's interval before saying Active right after Away", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine } = adaWorld();
      const [early, late] = yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          yield* advance(300_000);
          yield* advance(1000);
          yield* live.reportUse;
          yield* advance(stateChangeGapMillis - 1001);
          const before = clientMessagesOn(room.openSockets(engine)[0]);
          yield* advance(1);
          return [before, clientMessagesOn(room.openSockets(engine)[0])] as const;
        }),
      );
      assert.deepStrictEqual(early, [{ _tag: "Away" }]);
      assert.deepStrictEqual(late, [{ _tag: "Away" }, { _tag: "Active" }]);
    }),
  );

  it.effect("says which public channel the person views without having joined it", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine, general, lounge } = adaWorld();
      const sent = yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          const channels = yield* Channels;
          yield* channels.browse(ada.id, engine);
          yield* channels.viewChannel(ada.id, engine, lounge.id);
          yield* advance(300);
          yield* channels.select(ada.id, engine, general.id);
          yield* advance(300);
          // Within the room's interval after the first: it waits.
          assert.deepStrictEqual(clientMessagesOn(room.openSockets(engine)[0]), [
            { _tag: "Viewing", channelId: lounge.id },
          ]);
          yield* advance(stateChangeGapMillis);
          return room.openSockets(engine)[0];
        }),
      );
      assert.deepStrictEqual(clientMessagesOn(sent), [
        { _tag: "Viewing", channelId: lounge.id },
        { _tag: "Viewing", channelId: null },
      ]);
    }),
  );

  it.effect("says its presence and the channel it views again after every passed check", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine, lounge } = adaWorld();
      const [before, after] = yield* run(world, liveWorld, () =>
        Effect.gen(function* () {
          const channels = yield* Channels;
          yield* channels.browse(ada.id, engine);
          yield* channels.viewChannel(ada.id, engine, lounge.id);
          // Away after five minutes; the first check comes at nine.
          yield* advance(539_000);
          const first = clientMessagesOn(room.openSockets(engine)[0]);
          yield* advance(1000);
          // The room may have dropped either, arriving too soon after the
          // one before: they go out again, though nothing changed.
          yield* waitUntil(
            "said again",
            () => clientMessagesOn(room.openSockets(engine)[0]).length >= first.length + 2,
          );
          yield* settleALot;
          return [first, clientMessagesOn(room.openSockets(engine)[0])] as const;
        }),
      );
      assert.deepStrictEqual(before, [{ _tag: "Viewing", channelId: lounge.id }, { _tag: "Away" }]);
      assert.deepStrictEqual(after, [
        ...before,
        { _tag: "Away" },
        { _tag: "Viewing", channelId: lounge.id },
      ]);
    }),
  );

  it.effect("says typing at most every three seconds, and stopped once", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine, general, plans } = adaWorld();
      const socket = yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          yield* live.reportTyping(ada.id, engine, general.id, null, true);
          yield* live.reportTyping(ada.id, engine, general.id, null, true);
          yield* advance(2999);
          yield* live.reportTyping(ada.id, engine, general.id, null, true);
          yield* advance(1);
          yield* live.reportTyping(ada.id, engine, general.id, null, true);
          yield* live.reportTyping(ada.id, engine, general.id, null, false);
          yield* live.reportTyping(ada.id, engine, general.id, null, false);
          // Not the channel on screen: nothing.
          yield* advance(5000);
          yield* live.reportTyping(ada.id, engine, plans.id, null, true);
          return room.openSockets(engine)[0];
        }),
      );
      assert.deepStrictEqual(clientMessagesOn(socket), [
        { _tag: "Typing", channelId: general.id, typing: true },
        { _tag: "Typing", channelId: general.id, typing: true },
        { _tag: "Typing", channelId: general.id, typing: false },
      ]);
    }),
  );

  it.effect("stops typing only for the text box it was said for", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine, general } = adaWorld();
      const parentMessageId = crypto.randomUUID();
      const socket = yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          yield* live.reportTyping(ada.id, engine, general.id, parentMessageId, true);
          // The channel's own box emptied says nothing of the thread's.
          yield* live.reportTyping(ada.id, engine, general.id, null, false);
          yield* live.reportTyping(ada.id, engine, general.id, parentMessageId, false);
          return room.openSockets(engine)[0];
        }),
      );
      assert.deepStrictEqual(clientMessagesOn(socket), [
        { _tag: "ThreadTyping", channelId: general.id, parentMessageId, typing: true },
        { _tag: "ThreadTyping", channelId: general.id, parentMessageId, typing: false },
      ]);
    }),
  );

  it.effect("says the person stopped typing in a thread once it closes, however it closed", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine, general } = adaWorld();
      const first = crypto.randomUUID();
      const second = crypto.randomUUID();
      const socket = yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          const messages = yield* Messages;
          yield* messages.openThread(ada.id, engine, general.id, first);
          yield* live.reportTyping(ada.id, engine, general.id, first, true);
          // Another thread opens in its place.
          yield* messages.openThread(ada.id, engine, general.id, second);
          yield* advance(1000);
          yield* live.reportTyping(ada.id, engine, general.id, second, true);
          // Closed without sending.
          yield* messages.closeThread(ada.id, engine, general.id);
          return room.openSockets(engine)[0];
        }),
      );
      assert.deepStrictEqual(clientMessagesOn(socket), [
        { _tag: "ThreadTyping", channelId: general.id, parentMessageId: first, typing: true },
        { _tag: "ThreadTyping", channelId: general.id, parentMessageId: first, typing: false },
        { _tag: "ThreadTyping", channelId: general.id, parentMessageId: second, typing: true },
        { _tag: "ThreadTyping", channelId: general.id, parentMessageId: second, typing: false },
      ]);
    }),
  );

  it.effect("says the person stopped typing when the channel on screen changes", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, engine, general, plans } = adaWorld();
      const socket = yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          yield* live.reportTyping(ada.id, engine, general.id, null, true);
          yield* (yield* Channels).select(ada.id, engine, plans.id);
          return room.openSockets(engine)[0];
        }),
      );
      assert.deepStrictEqual(clientMessagesOn(socket), [
        { _tag: "Typing", channelId: general.id, typing: true },
        { _tag: "Typing", channelId: general.id, typing: false },
      ]);
    }),
  );
});

describe("Logging", () => {
  it.effect("never logs a token, an id or a notice", () =>
    Effect.gen(function* () {
      const { world, liveWorld, room, adaToken, engine, general } = adaWorld();
      const logLines: Array<string> = [];
      const collectLogs = Logger.make((options) => {
        logLines.push(JSON.stringify(Logger.formatStructured.log(options)));
      });
      yield* run(world, liveWorld, (live) =>
        Effect.gen(function* () {
          room.openSockets(engine)[0]?.close(4003);
          yield* settleALot;
          world.server.mode = "down";
          yield* live.refresh;
          yield* settleALot;
          yield* live.reportTyping(
            ada.id,
            engine,
            "20000000-0000-4000-8000-0000000000ff",
            null,
            true,
          );
        }),
      ).pipe(Effect.provide(Logger.layer([collectLogs])));
      assert.isAbove(logLines.length, 0);
      for (const line of logLines) {
        assert.notInclude(line, adaToken);
        assert.notInclude(line, engine);
        assert.notInclude(line, general.id);
      }
    }),
  );
});
