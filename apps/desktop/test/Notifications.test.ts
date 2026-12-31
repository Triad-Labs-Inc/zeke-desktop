import { assert, describe, it } from "@effect/vitest";
import type { LiveMentionNotice } from "@zeke/shared";
import { channelToken, hereToken, personToken } from "@zeke/shared/mentionTokens";
import { Clock, Effect, Logger, Random } from "effect";
import { TestClock } from "effect/testing";
import type { Accounts } from "../src/main/accounts/Accounts.ts";
import { Channels } from "../src/main/channels/Channels.ts";
import type { Live } from "../src/main/live/Live.ts";
import type { Members } from "../src/main/members/Members.ts";
import { Messages } from "../src/main/messages/Messages.ts";
import type { Notifications } from "../src/main/notifications/Notifications.ts";
import { NotificationSettings } from "../src/main/notificationSettings/NotificationSettings.ts";
import { settingsNotices } from "../src/main/notificationSettings/settingsLists.ts";
import { makeNotificationSettingsIpcHandlers } from "../src/main/notificationSettings/notificationSettingsIpc.ts";
import { makeUnreadIpcHandlers } from "../src/main/unread/unreadIpc.ts";
import { IpcChannel } from "../src/ipc.ts";
import { type ChannelNotify, notificationSettingsPath } from "@zeke/shared";
import { defaultNotificationSettings, pausedUntilOf } from "@zeke/shared/notifySettings";
import { Unread } from "../src/main/unread/Unread.ts";
import {
  placesLoadGapMillis,
  reactionGroupMillis,
} from "../src/main/notifications/notificationRules.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import { Cache } from "../src/main/cache/Cache.ts";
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
import {
  type FakeChannel,
  installChannelRoutes,
  makeChannelsWorld,
  waitForChannels,
} from "./channelsFakes.ts";
import { type LiveWorld, liveLayer, makeLiveWorld, waitForLive, waitUntil } from "./liveFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import { makeCacheFolder, removeCacheFolders } from "./cacheFakes.ts";
import { afterEach } from "vitest";
import {
  type FakeMessage,
  installMessageRoutes,
  makeMessagesWorld,
  waitForMessages,
} from "./messagesFakes.ts";
import { makeSelectionFile, makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

/**
 * Desktop notifications and the Dock's badge in the main process, with the
 * fake server, the fake room standing in for Grace, and a fake system
 * notifier (`makeFakeNotifier`) that keeps what was shown.
 */

type Services =
  | Notifications
  | NotificationSettings
  | Unread
  | Live
  | Messages
  | Channels
  | Members
  | Workspaces
  | Accounts;

/**
 * Ada, signed in here, owns the Analytical Engine, with Grace as a member,
 * and is a member of Compilers. The Engine has "general", #plans and a
 * conversation of Ada and Grace that has an entry already; Compilers has
 * its "general". The Engine is on screen, with "general".
 */
const adaWorld = (options: { cacheFolder?: string; withLinus?: boolean } = {}) => {
  const world =
    options.cacheFolder === undefined
      ? makeWorld()
      : makeWorld({ cache: Cache.layer({ folder: options.cacheFolder }) });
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
    ...(options.withLinus === true ? [[linus, "member"] as const] : []),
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
  const direct = routes.addConversation(engine, [grace, ada], grace).conversation;
  messageRoutes.post(direct, grace, "An old hello");
  return {
    world,
    routes,
    liveWorld,
    room: liveWorld.room,
    notifier: liveWorld.notifier,
    messageRoutes,
    engine,
    compilers,
    general,
    compilersGeneral,
    plans,
    direct,
  };
};

type AdaWorld = ReturnType<typeof adaWorld>;

/** People who react, with no account on this computer. */
const linus: TestUser = { id: "linus-id", name: "Linus", email: "linus@test.invalid" };
const mary: TestUser = { id: "mary-id", name: "Mary", email: "mary@test.invalid" };
const quinn: TestUser = { id: "quinn-id", name: "Quinn", email: "quinn@test.invalid" };

/** No randomness: every pause is exactly its middle value. */
const middleRandom: Random.Random = { nextDoubleUnsafe: () => 0.5, nextIntUnsafe: () => 0 };

/** Runs `use` once start-up has settled and both of Ada's connections are open. */
const run = <A, E>(
  world: TestWorld,
  liveWorld: LiveWorld,
  use: Effect.Effect<A, E, Services>,
  sockets = 2,
  workspacesWorld = makeWorkspacesWorld(),
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces((view) =>
      view.accounts.every((account) => account.status !== "loading"),
    );
    yield* waitForChannels((view) => view.workspace?.status === "loaded");
    yield* waitForMessages((view) => view.channel?.status === "loaded");
    yield* waitUntil(
      "every connection open",
      () => liveWorld.room.openSockets().length === sockets,
    );
    yield* waitForLive((view) => view.workspace?.connection === "connected");
    // The catch-up's answer has reached `Unread`.
    const unread = yield* Unread;
    yield* waitUntil("the catch-up", () => liveWorld.unreadViews.length > 0);
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if ((yield* unread.view).workspaces.length === sockets) break;
      yield* settle;
    }
    return yield* use;
  }).pipe(
    Effect.provide(
      liveLayer(
        world,
        workspacesWorld,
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

/** The room tells Ada's app that Grace wrote `message`, as the server's notice says it. */
const tell = (
  setup: AdaWorld,
  workspaceId: string,
  message: FakeMessage,
  mentions?: LiveMentionNotice,
) => {
  for (const socket of setup.room.openSockets(workspaceId)) {
    socket.notify({
      _tag: "ChannelMessage",
      channelId: message.channelId,
      sequence: message.sequence,
      authorUserId: message.author?.id ?? null,
      inMainList: message.parent === null || message.alsoInChannel,
      ...(mentions === undefined ? {} : { mentions }),
    });
  }
};

/** Grace writes `text` in `channel`, and the room tells Ada's app, with `mentions`. */
const graceWrites = (
  setup: AdaWorld,
  workspaceId: string,
  channel: FakeChannel,
  text: string,
  mentions?: LiveMentionNotice,
) => {
  const message = setup.messageRoutes.post(channel, grace, text);
  tell(setup, workspaceId, message, mentions);
  return message;
};

/** The room tells Ada's app that Grace's edit of `message` took change `change`. */
const tellEdited = (
  setup: AdaWorld,
  workspaceId: string,
  message: FakeMessage,
  change: number,
  mentions?: LiveMentionNotice,
) => {
  for (const socket of setup.room.openSockets(workspaceId)) {
    socket.notify({
      _tag: "MessagesChanged",
      channelId: message.channelId,
      change,
      ...(mentions === undefined
        ? {}
        : {
            message: {
              messageId: message.id,
              sequence: message.sequence,
              authorUserId: grace.id,
              inMainList: true,
            },
            mentions,
          }),
    });
  }
};

const namesAda: LiveMentionNotice = { userIds: [ada.id], channel: false, here: false };
const saysHere: LiveMentionNotice = { userIds: [], channel: false, here: true };
const saysChannel: LiveMentionNotice = { userIds: [], channel: true, here: false };

/** The reads of one message the app made in `channel`, for a notification. */
const messageReads = (world: TestWorld, channel: FakeChannel) =>
  world.server.requests.filter(
    (request) =>
      request.method === "GET" &&
      request.path.includes(`/channels/${channel.id}/messages?`) &&
      request.path.endsWith("&limit=1"),
  );

/** The `GET channels` the app made for `workspaceId`. */
const channelListLoads = (world: TestWorld, workspaceId: string) =>
  world.server.requests.filter(
    (request) =>
      request.method === "GET" && request.path === `/api/workspaces/${workspaceId}/channels`,
  ).length;

describe("Desktop notifications", () => {
  it.effect("show a direct message, and nothing for what the catch-up found at start", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, notifier, engine, direct } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* settleALot;
          // "An old hello" was unread at start: the catch-up never notifies.
          assert.deepStrictEqual(notifier.shown, []);
          const loadsBefore = channelListLoads(world, engine);
          const message = graceWrites(setup, engine, direct, "Are you there?");
          yield* waitUntil("shown", () => notifier.shown.length === 1);
          const [shown] = notifier.shown;
          assert.strictEqual(shown?.title, "Grace");
          assert.strictEqual(shown?.subtitle, "Analytical Engine");
          assert.strictEqual(shown?.body, "Are you there?");
          // One read of that message, with no `GET channels`: the list on
          // screen knows the conversation.
          assert.deepStrictEqual(
            messageReads(world, direct).map((request) => request.path),
            [
              `/api/workspaces/${engine}/channels/${direct.id}/messages?after=${message.sequence - 1}&limit=1`,
            ],
          );
          assert.strictEqual(channelListLoads(world, engine), loadsBefore);
        }),
      );
    }),
  );

  it.effect(
    "show nothing for a message deleted before it was read, nor the next one in its place",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, notifier, engine, direct, messageRoutes } = setup;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            // Deleted at once: the `after` page skips it and answers the next.
            const gone = messageRoutes.post(direct, grace, "Taken back");
            messageRoutes.post(direct, grace, "Something else");
            messageRoutes.remove(gone);
            tell(setup, engine, gone);
            yield* settleALot;
            assert.lengthOf(messageReads(world, direct), 1);
            assert.deepStrictEqual(notifier.shown, []);
          }),
        );
      }),
  );

  it.effect("show nothing for Ada's own messages, a duplicate notice, or her notes", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, notifier, engine, direct, messageRoutes } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const own = messageRoutes.post(direct, ada, "Mine");
          tell(setup, engine, own);
          const message = graceWrites(setup, engine, direct, "Once");
          tell(setup, engine, message);
          tell(setup, engine, message);
          yield* settleALot;
          assert.lengthOf(notifier.shown, 1);
          // For the DMs list, which shows her own words too: hers once, and
          // the other once per notice, as none had its answer yet.
          assert.lengthOf(messageReads(world, direct), 4);
          tell(setup, engine, message);
          yield* settleALot;
          assert.lengthOf(messageReads(world, direct), 4, "the list has it by now");
          assert.lengthOf(notifier.shown, 1);
        }),
      );
    }),
  );

  it.effect("in a channel, show only a mention of Ada, as the server counts it", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, notifier, engine, plans, messageRoutes } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          graceWrites(setup, engine, plans, "No mention here");
          yield* settleALot;
          assert.lengthOf(messageReads(world, plans), 0, "no mention: never read");
          // An @here that the server says did not reach Ada (she was away).
          const away = messageRoutes.post(plans, grace, `${hereToken} lunch`);
          messageRoutes.hereReachesNobody.add(away.id);
          tell(setup, engine, away, saysHere);
          yield* settleALot;
          assert.lengthOf(messageReads(world, plans), 1);
          assert.deepStrictEqual(notifier.shown, []);
          // An @here that reached her, and her name.
          graceWrites(setup, engine, plans, `${hereToken} cake`, saysHere);
          const byAgent = messageRoutes.post(plans, grace, `Look ${personToken(ada.id)}`);
          byAgent.sentByAgent = "Claude Code";
          tell(setup, engine, byAgent, namesAda);
          yield* waitUntil("shown", () => notifier.shown.length === 2);
          assert.deepStrictEqual(
            notifier.shown.map(({ title, subtitle, body }) => ({ title, subtitle, body })),
            [
              { title: "Grace in # plans", subtitle: "Analytical Engine", body: "@here cake" },
              {
                title: "Grace in # plans",
                subtitle: "Analytical Engine",
                body: "Look @Ada\nSent by Claude Code",
              },
            ],
          );
        }),
      );
    }),
  );

  it.effect("title a message from someone only in Slack with their Slack name", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, notifier, engine, plans, messageRoutes } = setup;
      // Written in Slack: no member, the Slack person beside it, and no
      // author in the notice, as the server tells it.
      const fromSlack = (name: string, kind: "person" | "app", text: string) => {
        const message = messageRoutes.post(plans, grace, text);
        message.slackAuthor = {
          slackPersonId: crypto.randomUUID(),
          name,
          kind,
          company: null,
          hasPicture: false,
        };
        for (const socket of setup.room.openSockets(engine)) {
          socket.notify({
            _tag: "ChannelMessage",
            channelId: message.channelId,
            sequence: message.sequence,
            authorUserId: null,
            inMainList: true,
            mentions: namesAda,
          });
        }
      };
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* settleALot;
          fromSlack("Dana Okafor", "person", `Hi ${personToken(ada.id)}`);
          yield* waitUntil("shown", () => notifier.shown.length === 1);
          // Slack gave no name: never "Deleted account", never empty.
          fromSlack("  ", "person", `Again ${personToken(ada.id)}`);
          yield* waitUntil("shown", () => notifier.shown.length === 2);
          fromSlack("", "app", `Deployed ${personToken(ada.id)}`);
          yield* waitUntil("shown", () => notifier.shown.length === 3);
          assert.deepStrictEqual(
            notifier.shown.map(({ title }) => title),
            ["Dana Okafor in # plans", "Slack user in # plans", "Slack app in # plans"],
          );
        }),
      );
    }),
  );

  it.effect("show a mention an edit added, once and only as a mention, and recount it", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, notifier, engine, plans, direct, messageRoutes } = setup;
      const tellEdit = (message: FakeMessage, change: number, mentions?: LiveMentionNotice) =>
        tellEdited(setup, engine, message, change, mentions);
      const countsAsked = () =>
        world.server.requests.filter((request) =>
          request.path.split("?")[0]?.endsWith(`/api/workspaces/${engine}/channel-sequences`),
        ).length;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const plain = graceWrites(setup, engine, plans, "No mention here");
          const hello = graceWrites(setup, engine, direct, "Hello");
          yield* waitUntil("the direct message shown", () => notifier.shown.length === 1);
          // An edit of a direct message that adds no mention notifies nothing,
          // whatever the setting takes for a new message, and asks for no count.
          const countsBefore = countsAsked();
          messageRoutes.edit(hello, "Hello there");
          tellEdit(hello, 1);
          yield* settleALot;
          assert.lengthOf(notifier.shown, 1);
          assert.strictEqual(countsAsked(), countsBefore);
          // Grace's edit names Ada: shown as a mention, read as it is now.
          const change = messageRoutes.edit(plain, `Look ${personToken(ada.id)}`) ?? 0;
          tellEdit(plain, change, namesAda);
          tellEdit(plain, change, namesAda);
          yield* waitUntil("the mention shown", () => notifier.shown.length === 2);
          yield* settleALot;
          assert.lengthOf(notifier.shown, 2, "the room's second notice is the same change");
          assert.strictEqual(notifier.shown[1]?.body, "Look @Ada");
          // The mention counts are asked for again, never counted here.
          assert.isAbove(countsAsked(), countsBefore);
        }),
      );
    }),
  );

  it.effect("show an edit's @channel or @here only to someone this edit newly reached", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { liveWorld, notifier, engine, plans, messageRoutes } = setup;
      /** Grace edits `message` to `text`, and the room says so with `mentions`. */
      const graceEdits = (message: FakeMessage, text: string, mentions: LiveMentionNotice) =>
        tellEdited(setup, engine, message, messageRoutes.edit(message, text) ?? 0, mentions);
      yield* run(
        setup.world,
        liveWorld,
        Effect.gen(function* () {
          // Ada named at the send: told then.
          const named = graceWrites(setup, engine, plans, personToken(ada.id), namesAda);
          yield* waitUntil("the mention shown", () => notifier.shown.length === 1);
          // @channel added: Ada kept her row from the send, so she is not told again.
          graceEdits(named, `${personToken(ada.id)} ${channelToken} again`, saysChannel);
          yield* settleALot;
          assert.lengthOf(notifier.shown, 1);
          // Reached by @here at an earlier edit, then @channel added: not told again.
          const quiet = graceWrites(setup, engine, plans, "quiet");
          graceEdits(quiet, `${hereToken} quiet`, saysHere);
          yield* waitUntil("the @here shown", () => notifier.shown.length === 2);
          graceEdits(quiet, `${hereToken} ${channelToken} quiet`, saysChannel);
          yield* settleALot;
          assert.lengthOf(notifier.shown, 2);
          // A message that never reached her: @channel added reaches her now.
          const plain = graceWrites(setup, engine, plans, "plain");
          graceEdits(plain, `${channelToken} plain`, saysChannel);
          yield* waitUntil("the @channel shown", () => notifier.shown.length === 3);
          assert.strictEqual(notifier.shown[2]?.body, "@channel plain");
        }),
      );
    }),
  );

  it.effect("show nothing for the channel Ada looks at, until the window loses focus", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, notifier, engine, general } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const unread = yield* Unread;
          yield* unread.shownPageChanged("channel");
          yield* unread.windowFocusChanged(true);
          graceWrites(setup, engine, general, `Hi ${personToken(ada.id)}`, namesAda);
          yield* settleALot;
          assert.deepStrictEqual(notifier.shown, []);
          assert.lengthOf(messageReads(world, general), 0);
          yield* unread.windowFocusChanged(false);
          graceWrites(setup, engine, general, `Again ${personToken(ada.id)}`, namesAda);
          yield* waitUntil("shown", () => notifier.shown.length === 1);
          assert.strictEqual(notifier.shown[0]?.title, "Grace in # general");
        }),
      );
    }),
  );

  it.effect("find another workspace's channel with one GET channels, and open it on a click", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, notifier, compilers, compilersGeneral } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const message = graceWrites(
            setup,
            compilers,
            compilersGeneral,
            `Hi ${personToken(ada.id)}`,
            namesAda,
          );
          yield* waitUntil("shown", () => notifier.shown.length === 1);
          assert.strictEqual(notifier.shown[0]?.title, "Grace in # general");
          assert.strictEqual(notifier.shown[0]?.subtitle, "Compilers");
          assert.strictEqual(channelListLoads(world, compilers), 1);
          graceWrites(setup, compilers, compilersGeneral, `Again ${personToken(ada.id)}`, namesAda);
          yield* waitUntil("shown again", () => notifier.shown.length === 2);
          assert.strictEqual(channelListLoads(world, compilers), 1, "kept in memory");

          // The click: the window comes forward, Compilers and its
          // general are selected, and the message is brought into view.
          yield* notifier.shown[0]?.click ?? Effect.void;
          const view = yield* waitForMessages(
            (current) =>
              current.channel?.channelId === compilersGeneral.id &&
              current.channel.reveal !== undefined,
          );
          assert.strictEqual(view.channel?.reveal?.messageId, message.id);
          // The window says it acted on it: it is gone for good.
          const messages = yield* Messages;
          const id = view.channel?.reveal?.id ?? 0;
          const key = { accountId: ada.id, workspaceId: compilers, channelId: compilersGeneral.id };
          yield* messages.revealHandled(key, id + 1);
          assert.isDefined(
            (yield* messages.view).channel?.reveal,
            "another number changes nothing",
          );
          yield* messages.revealHandled(key, id);
          assert.isUndefined((yield* messages.view).channel?.reveal);
          assert.strictEqual(notifier.state.broughtForward, 1);
          assert.deepStrictEqual((yield* (yield* Workspaces).view).selected, {
            accountId: ada.id,
            workspaceId: compilers,
          });
          // Another channel drops it.
          yield* (yield* Workspaces).select(ada.id, setup.engine);
          yield* waitForMessages((current) => current.channel?.channelId === setup.general.id);
          assert.isUndefined((yield* (yield* Messages).view).channel?.reveal);
        }),
      );
    }),
  );

  it.effect("open a plain reply's thread on a click", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, notifier, engine, direct, messageRoutes } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const parent = graceWrites(setup, engine, direct, "A question");
          yield* waitUntil("shown", () => notifier.shown.length === 1);
          // A plain reply notifies only as a mention, in a direct message too.
          tell(setup, engine, messageRoutes.reply(parent, grace, "And a detail"));
          yield* settleALot;
          assert.lengthOf(notifier.shown, 1);
          const reply = messageRoutes.reply(parent, grace, `${personToken(ada.id)} see this`);
          tell(setup, engine, reply, namesAda);
          yield* waitUntil("shown", () => notifier.shown.length === 2);
          assert.strictEqual(notifier.shown[1]?.body, "@Ada see this");
          yield* notifier.shown[1]?.click ?? Effect.void;
          const view = yield* waitForMessages(
            (current) => current.channel?.thread?.parentMessageId === parent.id,
          );
          assert.strictEqual(view.channel?.channelId, direct.id);
          // The window is asked to show the channel's page, with no message to scroll to.
          assert.deepStrictEqual(view.channel?.reveal, { messageId: null, id: 1 });
        }),
      );
    }),
  );

  it.effect("drop the message of a click when it is not among the newest messages", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, notifier, compilers, compilersGeneral, messageRoutes } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          graceWrites(setup, compilers, compilersGeneral, `Old ${personToken(ada.id)}`, namesAda);
          yield* waitUntil("shown", () => notifier.shown.length === 1);
          // Sixty more: the newest page no longer holds it.
          messageRoutes.postMany(compilersGeneral, grace, 60);
          yield* notifier.shown[0]?.click ?? Effect.void;
          const view = yield* waitForMessages(
            (current) =>
              current.channel?.channelId === compilersGeneral.id &&
              current.channel.status === "loaded",
          );
          // Still the channel's page, but no scroll away from the bottom.
          assert.strictEqual(view.channel?.reveal?.messageId, null);
        }),
      );
    }),
  );

  it.effect("wait for a channel the list lacks, unless Ada chooses another meanwhile", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, notifier, engine, plans, compilers, compilersGeneral, routes } =
        setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const channels = yield* Channels;
          // Another workspace: its list loads after the switch, held back here.
          graceWrites(setup, compilers, compilersGeneral, `Hi ${personToken(ada.id)}`, namesAda);
          yield* waitUntil("shown", () => notifier.shown.length === 1);
          const compilersList = holdRequests(world, `/api/workspaces/${compilers}/channels`, {
            count: 1,
          });
          yield* notifier.shown[0]?.click ?? Effect.void;
          yield* waitUntil("the list is asked", () => compilersList.held() === 1);
          yield* settleALot;
          assert.isUndefined(yield* channels.onScreen, "nothing until the list is there");
          compilersList.release();
          yield* waitForMessages(
            (current) =>
              current.channel?.channelId === compilersGeneral.id &&
              current.channel.reveal !== undefined,
          );

          // Back in the Engine, Ada is added to #news, which the list on
          // screen lacks: the click loads it again, and Ada picks plans
          // while that load is out, so the click gives way.
          yield* (yield* Workspaces).select(ada.id, engine);
          yield* waitForChannels(
            (view) => view.workspace?.workspaceId === engine && view.workspace.status === "loaded",
          );
          const news = routes.addChannel(engine, "news", "private", [ada, grace], grace);
          graceWrites(setup, engine, news, `News ${personToken(ada.id)}`, namesAda);
          yield* waitUntil("shown", () => notifier.shown.length === 2);
          const engineList = holdRequests(world, `/api/workspaces/${engine}/channels`, {
            count: 1,
          });
          yield* notifier.shown[1]?.click ?? Effect.void;
          yield* waitUntil("the list is asked", () => engineList.held() === 1);
          yield* channels.select(ada.id, engine, plans.id);
          engineList.release();
          yield* settleALot;
          yield* waitForChannels((view) =>
            (view.workspace?.channels ?? []).some((channel) => channel.id === news.id),
          );
          yield* settleALot;
          assert.strictEqual((yield* channels.onScreen)?.channelId, plans.id);
        }),
      );
    }),
  );

  it.effect(
    "try GET channels again after a failure, and a channel it lacked, only after the gap",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, notifier, compilers, routes, messageRoutes } = setup;
        const secret = routes.addChannel(compilers, "secret", "private", [grace], grace);
        const loads = () => channelListLoads(world, compilers);
        const mention = () => {
          const message = messageRoutes.post(secret, grace, `Psst ${personToken(ada.id)}`);
          tell(setup, compilers, message, namesAda);
        };
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            // A failed load: nothing shown, and no new load within the gap.
            const failing = holdRequests(world, `/api/workspaces/${compilers}/channels`, {
              count: 1,
            });
            mention();
            yield* waitUntil("asked", () => failing.held() === 1);
            failing.release("fail");
            yield* settleALot;
            mention();
            yield* settleALot;
            // The failed one never reached the server's log.
            assert.strictEqual(loads(), 0);
            // After the gap: a load, which answers without the channel (Ada is not in it).
            yield* TestClock.adjust(placesLoadGapMillis);
            mention();
            yield* waitUntil("loaded", () => loads() === 1);
            yield* settleALot;
            assert.deepStrictEqual(notifier.shown, []);
            // Ada is added: the channel it lacked is asked for again only after the gap.
            secret.members.add(ada.id);
            mention();
            yield* settleALot;
            assert.strictEqual(loads(), 1);
            yield* TestClock.adjust(placesLoadGapMillis);
            mention();
            yield* waitUntil("shown", () => notifier.shown.length === 1);
            assert.strictEqual(notifier.shown[0]?.title, "Grace in # secret");
            assert.strictEqual(loads(), 2);
          }),
        );
      }),
  );

  it.effect("say nothing when the system refuses, or when the message cannot be read", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, notifier, engine, direct } = setup;
      const secret = "zq-distinctive-notification-text-90210";
      const logLines: Array<string> = [];
      const collectLogs = Logger.make((options) => {
        logLines.push(JSON.stringify(Logger.formatStructured.log(options)));
      });
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          notifier.state.refuses = true;
          graceWrites(setup, engine, direct, `Refused ${secret}`);
          yield* settleALot;
          assert.deepStrictEqual(notifier.shown, []);
          assert.lengthOf(messageReads(world, direct), 1);
          notifier.state.refuses = false;

          // The read fails: nothing is shown, and it is not tried again.
          world.server.mode = "unavailable";
          graceWrites(setup, engine, direct, `Unread ${secret}`);
          yield* settleALot;
          world.server.mode = "up";
          yield* settleALot;
          assert.deepStrictEqual(notifier.shown, []);
          assert.lengthOf(messageReads(world, direct), 2);

          graceWrites(setup, engine, direct, `Shown ${secret}`);
          yield* waitUntil("shown", () => notifier.shown.length === 1);
        }),
      ).pipe(Effect.provide(Logger.layer([collectLogs])));
      assert.isTrue(
        logLines.some((line) => line.includes("Reading a message for a notification failed")),
      );
      for (const line of logLines) {
        assert.notInclude(line, secret);
        assert.notInclude(line, "Grace");
        assert.notInclude(line, direct.id);
        assert.notInclude(line, engine);
      }
    }),
  );
});

describe("The Dock's badge", () => {
  it.effect("counts unread direct messages and mentions, and clears at zero", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, notifier, engine, direct, plans, compilers, compilersGeneral } =
        setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          // "An old hello", unread since before the start.
          yield* waitUntil("the start's badge", () => notifier.badges.at(-1) === "1");
          graceWrites(setup, engine, plans, "Not a mention");
          graceWrites(setup, engine, direct, "Two");
          yield* waitUntil("two", () => notifier.badges.at(-1) === "2");
          graceWrites(setup, engine, plans, `See ${personToken(ada.id)}`, namesAda);
          yield* waitUntil("three", () => notifier.badges.at(-1) === "3");
          graceWrites(setup, compilers, compilersGeneral, `Also ${personToken(ada.id)}`, namesAda);
          yield* waitUntil("four", () => notifier.badges.at(-1) === "4");

          // Ada reads the conversation, then the rest.
          const unread = yield* Unread;
          const channels = yield* Channels;
          yield* channels.select(ada.id, engine, direct.id);
          yield* unread.shownPageChanged("channel");
          yield* unread.windowFocusChanged(true);
          yield* waitUntil("two left", () => notifier.badges.at(-1) === "2");
          yield* channels.select(ada.id, engine, plans.id);
          yield* waitUntil("one left", () => notifier.badges.at(-1) === "1");
          yield* (yield* Workspaces).select(ada.id, compilers);
          yield* waitUntil("cleared", () => notifier.badges.at(-1) === "");
          // Set only when it changed.
          assert.deepStrictEqual(notifier.badges, ["1", "2", "3", "4", "2", "1", ""]);
        }),
      );
    }),
  );
});

describe("The Dock's badge with two accounts in one workspace", () => {
  afterEach(removeCacheFolders);

  it.live(
    "counts only the active account's unreads, switches cleanly, and still follows when notifications are refused",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld({ cacheFolder: makeCacheFolder() });
        const { world, liveWorld, notifier, engine, direct, messageRoutes } = setup;
        // Grace signs in here too, sharing both Engine and Compilers with Ada.
        const adaToken = [...world.server.sessions.keys()][0] ?? "";
        const graceToken = world.server.addSession(grace);
        world.file.contents = JSON.stringify({
          version: 1,
          accounts: [
            { ...ada, encryptedToken: sealForTest(adaToken) },
            { ...grace, encryptedToken: sealForTest(graceToken) },
          ],
        });
        // Two unread in Ada's conversation with Grace; nothing for Grace.
        messageRoutes.post(direct, grace, "A second hello");
        const selection = makeSelectionFile();
        // A first start fills the cache for Ada (active), then switches to Grace (clears badge).
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            yield* waitUntil("Ada's badge is 2", () => notifier.badges.at(-1) === "2");
            assert.lengthOf(setup.room.openSockets(), 2);
            yield* (yield* Workspaces).selectAccount(grace.id);
            yield* waitForChannels((view) => view.workspace?.accountId === grace.id);
            yield* waitUntil("Grace has no unread badge", () => notifier.badges.at(-1) === "");
            assert.lengthOf(setup.room.openSockets(), 2);
            // Switch back to Ada so Ada is remembered on restart.
            yield* (yield* Workspaces).selectAccount(ada.id);
            yield* waitUntil("Ada's badge returns", () => notifier.badges.at(-1) === "2");
            yield* settleALot;
          }),
          2,
          makeWorkspacesWorld({ selection }),
        );
        notifier.badges.length = 0;
        // The next start: Ada active, places in cache; even when notifications are refused,
        // Ada's badge follows and never duplicates for Grace.
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            yield* waitUntil("the start's badge", () => notifier.badges.at(-1) === "2");
            assert.lengthOf(setup.room.openSockets(), 2);
            // The system refuses notifications: Ada's badge still follows.
            notifier.state.refuses = true;
            const third = messageRoutes.post(direct, grace, "A third");
            for (const socket of setup.room.openSockets(engine)) {
              socket.notify({
                _tag: "ChannelMessage",
                channelId: direct.id,
                sequence: third.sequence,
                authorUserId: grace.id,
                inMainList: true,
              });
            }
            yield* waitUntil("three", () => notifier.badges.at(-1) === "3");
            assert.deepStrictEqual(notifier.shown, []);

            // Switching to Grace immediately drops Ada's unread badge.
            yield* (yield* Workspaces).selectAccount(grace.id);
            yield* waitUntil("cleared for Grace", () => notifier.badges.at(-1) === "");
          }),
          2,
          makeWorkspacesWorld({ selection }),
        );
      }),
  );

  it.effect(
    "clears the old account's badge immediately on switch even while its channel lookup is still slow",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, notifier, compilers, compilersGeneral } = setup;
        const adaToken = [...world.server.sessions.keys()][0] ?? "";
        const graceToken = world.server.addSession(grace);
        world.file.contents = JSON.stringify({
          version: 1,
          accounts: [
            { ...ada, encryptedToken: sealForTest(adaToken) },
            { ...grace, encryptedToken: sealForTest(graceToken) },
          ],
        });
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            // Ada has 1 unread DM in Engine ("An old hello").
            yield* waitUntil("Ada's initial badge", () => notifier.badges.at(-1) === "1");
            // Hold Ada's background channel lookup for Compilers (simulating a slow server).
            const slowLookup = holdRequests(world, `/api/workspaces/${compilers}/channels`, {
              token: adaToken,
            });
            graceWrites(
              setup,
              compilers,
              compilersGeneral,
              `Ping ${personToken(ada.id)}`,
              namesAda,
            );
            yield* waitUntil("Ada's lookup is in flight", () => slowLookup.held() === 1);

            // Switching to Grace while Ada's lookup is STILL hung clears the Dock badge immediately.
            yield* (yield* Workspaces).selectAccount(grace.id);
            yield* waitUntil(
              "cleared while Ada's lookup is still held",
              () => notifier.badges.at(-1) === "",
            );
            assert.strictEqual(slowLookup.held(), 1);

            // Releasing Ada's obsolete lookup later does not resurrect Ada's badge.
            slowLookup.release();
            yield* settleALot;
            assert.strictEqual(notifier.badges.at(-1), "");
          }),
          2,
        );
      }),
  );
});

describe("The Dock's badge when a place becomes known later", () => {
  it.effect("follows the list on screen, with no change of the counts", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, notifier, engine, compilers, direct, messageRoutes } = setup;
      const adaToken = [...world.server.sessions.keys()][0] ?? "";
      messageRoutes.post(direct, grace, "A second hello");
      // Compilers is on screen at start, and no cache: Engine's places come
      // only from a background lookup, whose first request fails.
      const workspacesWorld = makeWorkspacesWorld({
        selection: makeSelectionFile(
          JSON.stringify({
            version: 2,
            activeAccountId: ada.id,
            workspaceByAccount: { [ada.id]: compilers },
          }),
        ),
      });
      const engineList = holdRequests(world, `/api/workspaces/${engine}/channels`, {
        token: adaToken,
        count: 1,
      });
      engineList.release("fail");
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* settleALot;
          assert.notInclude(notifier.badges, "2", "Engine's conversation is not known yet");
          // Selecting Engine loads its channel list on screen, and the badge follows
          // with no change of the unread counts.
          yield* (yield* Workspaces).select(ada.id, engine);
          yield* waitUntil("the badge", () => notifier.badges.at(-1) === "2");
        }),
        2,
        workspacesWorld,
      );
    }),
  );
});

/** Waits until Ada's notification settings satisfy `done`, letting background work run. */
const waitForAdaSettings = (
  done: (
    account: Effect.Success<NotificationSettings["Service"]["view"]>["accounts"][number],
  ) => boolean,
) =>
  Effect.gen(function* () {
    const settings = yield* NotificationSettings;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const account = (yield* settings.view).accounts.find((entry) => entry.accountId === ada.id);
      if (account !== undefined && done(account)) return account;
      yield* settle;
    }
    return yield* Effect.die(new Error("Ada's notification settings never got there"));
  });

/** What `Unread.notifyOf` answers for a channel whose setting it holds. */
const heldSetting = (setting: ChannelNotify) => ({ kind: "held", setting }) as const;

/** Waits until `Unread` holds `setting` as Ada's own for `channelId` of `workspaceId`. */
const waitForChannelNotify = (workspaceId: string, channelId: string, setting: ChannelNotify) =>
  Effect.gen(function* () {
    const unread = yield* Unread;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const held = yield* unread.notifyOf({ accountId: ada.id, workspaceId, channelId });
      if (held.kind === "held" && held.setting === setting) return held;
      yield* settle;
    }
    return yield* Effect.die(new Error("The channel's setting never got there"));
  });

describe("The person's notification settings", () => {
  it.effect("load at start, decide what notifies and how, save, and follow the room's notice", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, notifier, engine, plans, direct } = setup;
      liveWorld.savedSettings.set(ada.id, {
        notifyAbout: "all",
        showMessage: false,
        playSound: false,
        notifyReactions: true,
        pausedUntil: null,
      });
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* waitForAdaSettings(
            (account) => account.status === "loaded" && account.notifyAbout === "all",
          );
          // All new messages: a plain message in a channel notifies, silent
          // and without its text.
          graceWrites(setup, engine, plans, "The secret plan");
          yield* waitUntil("shown", () => notifier.shown.length === 1);
          assert.deepStrictEqual(
            { ...notifier.shown[0], click: undefined },
            {
              title: "Grace in # plans",
              subtitle: "Analytical Engine",
              body: "New message",
              silent: true,
              click: undefined,
            },
          );

          // Ada saves Nothing: shown at once, then saved on the server.
          const settings = yield* NotificationSettings;
          yield* settings.save(ada.id, { ...defaultNotificationSettings, notifyAbout: "nothing" });
          const saving = (yield* settings.view).accounts.find(
            (entry) => entry.accountId === ada.id,
          );
          assert.strictEqual(saving?.notifyAbout, "nothing");
          yield* waitForAdaSettings((account) => !account.saving);
          assert.strictEqual(liveWorld.savedSettings.get(ada.id)?.notifyAbout, "nothing");
          graceWrites(setup, engine, direct, "Not even this");
          graceWrites(setup, engine, plans, `${personToken(ada.id)} nor this`, namesAda);
          yield* settleALot;
          assert.lengthOf(notifier.shown, 1);

          // Another computer of Ada's saves the defaults: the room says so.
          liveWorld.savedSettings.set(ada.id, defaultNotificationSettings);
          for (const socket of setup.room.openSockets(engine)) {
            socket.notify({ _tag: "NotificationSettingsChanged" });
          }
          yield* waitForAdaSettings((account) => account.notifyAbout === "direct-and-mentions");
          graceWrites(setup, engine, direct, "Back again");
          yield* waitUntil("shown", () => notifier.shown.length === 2);
          assert.strictEqual(notifier.shown[1]?.body, "Back again");
          assert.strictEqual(notifier.shown[1]?.silent, false);
        }),
      );
    }),
  );

  it.effect("keep what the server holds, with a notice, when a save fails", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* waitForAdaSettings((account) => account.status === "loaded");
          const held = holdRequests(world, notificationSettingsPath, { count: 1 });
          const settings = yield* NotificationSettings;
          yield* settings.save(ada.id, { ...defaultNotificationSettings, playSound: false });
          yield* waitForAdaSettings((account) => account.saving && !account.playSound);
          // A second choice while the save is out waits behind it, shown at
          // once; the failure drops it too.
          yield* settings.save(ada.id, { ...defaultNotificationSettings, notifyAbout: "all" });
          yield* waitForAdaSettings((account) => account.notifyAbout === "all");
          yield* waitUntil("held", () => held.held() === 1);
          held.release("fail");
          const after = yield* waitForAdaSettings((account) => !account.saving);
          assert.deepStrictEqual(after, {
            accountId: ada.id,
            status: "loaded",
            ...defaultNotificationSettings,
            saving: false,
            notice: settingsNotices.notSaved,
          });
          assert.isUndefined(liveWorld.savedSettings.get(ada.id));
        }),
      );
    }),
  );

  it.effect(
    "a pause silences every notification, keeps the Dock counting, and ends by itself",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, notifier, engine, plans, direct, messageRoutes } = setup;
        const mine = messageRoutes.post(plans, ada, "Ship it");
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            yield* waitForAdaSettings((account) => account.status === "loaded");
            yield* settleALot;
            const unread = yield* Unread;

            // Ada pauses for a minute from this computer: saved on the server.
            const settings = yield* NotificationSettings;
            const until = new Date((yield* Clock.currentTimeMillis) + 60_000).toISOString();
            yield* settings.save(ada.id, { ...defaultNotificationSettings, pausedUntil: until });
            yield* waitForAdaSettings(
              (account) => !account.saving && account.pausedUntil === until,
            );
            assert.strictEqual(liveWorld.savedSettings.get(ada.id)?.pausedUntil, until);

            // A direct message, a mention and a reaction: none shows, and
            // the Dock still counts what is unread.
            const badgesBefore = notifier.badges.length;
            graceWrites(setup, engine, direct, "Quiet please");
            graceWrites(setup, engine, plans, `${personToken(ada.id)} look`, namesAda);
            reacts(setup, engine, mine, grace, "🎉");
            yield* waitUntil("the Dock counts", () => notifier.badges.length > badgesBefore);
            yield* settleALot;
            assert.deepStrictEqual(notifier.shown, []);
            const counted = (yield* unread.view).workspaces.find(
              (workspace) => workspace.workspaceId === engine,
            );
            assert.isTrue(
              counted?.channels.some((channel) => channel.channelId === direct.id) ?? false,
            );

            // The end passes with nothing saved: what came meanwhile stays
            // quiet, and the next message notifies.
            yield* TestClock.adjust(60_000);
            yield* settleALot;
            assert.deepStrictEqual(notifier.shown, []);
            graceWrites(setup, engine, direct, "Back now");
            yield* waitUntil("shown", () => notifier.shown.length === 1);
            assert.strictEqual(notifier.shown[0]?.body, "Back now");

            // Paused until tomorrow on another computer: the room says so.
            const tomorrow = pausedUntilOf("tomorrow", yield* Clock.currentTimeMillis);
            liveWorld.savedSettings.set(ada.id, {
              ...defaultNotificationSettings,
              pausedUntil: tomorrow,
            });
            for (const socket of setup.room.openSockets(engine)) {
              socket.notify({ _tag: "NotificationSettingsChanged" });
            }
            yield* waitForAdaSettings((account) => account.pausedUntil === tomorrow);
            graceWrites(setup, engine, direct, "Not tonight");
            yield* settleALot;
            assert.lengthOf(notifier.shown, 1);

            // Resumed by hand (null clears the pause): notifies at once.
            yield* settings.save(ada.id, { ...defaultNotificationSettings, pausedUntil: null });
            yield* waitForAdaSettings((account) => !account.saving && account.pausedUntil === null);
            assert.isNull(liveWorld.savedSettings.get(ada.id)?.pausedUntil);
            graceWrites(setup, engine, direct, "Good morning");
            yield* waitUntil("shown", () => notifier.shown.length === 2);
            assert.strictEqual(notifier.shown[1]?.body, "Good morning");
          }),
        );
      }),
  );

  it.effect("a pause turned on while a message is being fetched silences it", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, notifier, engine, direct } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* waitForAdaSettings((account) => account.status === "loaded");
          yield* settleALot;

          const answering = world.server.answer;
          const release = Promise.withResolvers<void>();
          let held = false;
          world.server.answer = async (input, init) => {
            const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
            if (held || path !== `/api/workspaces/${engine}/channels/${direct.id}/messages`) {
              return answering(input, init);
            }
            held = true;
            const response = await answering(input, init);
            await release.promise;
            return response;
          };

          graceWrites(setup, engine, direct, "Arrived before pause");
          yield* waitUntil("fetch held", () => held);

          const settings = yield* NotificationSettings;
          const until = new Date((yield* Clock.currentTimeMillis) + 60_000).toISOString();
          yield* settings.save(ada.id, { ...defaultNotificationSettings, pausedUntil: until });
          yield* waitForAdaSettings((account) => account.pausedUntil === until);

          release.resolve();
          yield* settleALot;
          assert.deepStrictEqual(notifier.shown, []);
        }),
      );
    }),
  );

  it.effect("a muted channel never notifies, and the Dock still counts its mentions", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, notifier, engine, plans, direct, messageRoutes } = setup;
      messageRoutes.setNotify(plans.id, ada.id, "nothing");
      messageRoutes.setNotify(direct.id, ada.id, "nothing");
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* waitForChannelNotify(engine, plans.id, "nothing");
          const view = yield* (yield* Unread).view;
          assert.sameDeepMembers(
            [
              ...(view.workspaces.find((workspace) => workspace.workspaceId === engine)
                ?.notifySettings ?? []),
            ],
            [
              { channelId: plans.id, setting: "nothing" },
              { channelId: direct.id, setting: "nothing" },
            ],
          );
          // "An old hello" is unread in the muted conversation: no badge for it.
          yield* settleALot;
          assert.notInclude(notifier.badges, "1");
          graceWrites(setup, engine, plans, `${personToken(ada.id)} look`, namesAda);
          yield* waitUntil("the mention counts", () => notifier.badges.at(-1) === "1");
          graceWrites(setup, engine, direct, "Hello again");
          yield* settleALot;
          assert.strictEqual(notifier.badges.at(-1), "1");
          assert.deepStrictEqual(notifier.shown, []);
        }),
      );
    }),
  );

  it.effect("a channel's own setting wins over the account's, both ways", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, notifier, engine, plans, direct, messageRoutes } = setup;
      liveWorld.savedSettings.set(ada.id, {
        ...defaultNotificationSettings,
        notifyAbout: "nothing",
      });
      messageRoutes.setNotify(plans.id, ada.id, "all");
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* waitForAdaSettings((account) => account.notifyAbout === "nothing");
          yield* waitForChannelNotify(engine, plans.id, "all");
          // The account says Nothing, #plans says All new messages.
          graceWrites(setup, engine, direct, "Not this");
          graceWrites(setup, engine, plans, "But this");
          yield* waitUntil("shown", () => notifier.shown.length === 1);
          assert.strictEqual(notifier.shown[0]?.body, "But this");

          // Ada mutes #plans on another computer, and her account says All.
          messageRoutes.setNotify(plans.id, ada.id, "nothing");
          liveWorld.savedSettings.set(ada.id, {
            ...defaultNotificationSettings,
            notifyAbout: "all",
          });
          for (const socket of setup.room.openSockets(engine)) {
            socket.notify({
              _tag: "ChannelNotifyChanged",
              channelId: plans.id,
              setting: "nothing",
            });
            socket.notify({ _tag: "NotificationSettingsChanged" });
          }
          yield* waitForAdaSettings((account) => account.notifyAbout === "all");
          yield* waitForChannelNotify(engine, plans.id, "nothing");
          graceWrites(setup, engine, plans, "Muted now");
          graceWrites(setup, engine, direct, "This one shows");
          yield* waitUntil("shown", () => notifier.shown.length === 2);
          yield* settleALot;
          assert.deepStrictEqual(
            notifier.shown.map((shown) => shown.body),
            ["But this", "This one shows"],
          );
        }),
      );
    }),
  );

  it.effect(
    "a channel's setting chosen here shows at once, is saved, and is put back if it fails",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, engine, plans, general, messageRoutes } = setup;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const unread = yield* Unread;
            const plansKey = { accountId: ada.id, workspaceId: engine, channelId: plans.id };
            yield* unread.setChannelNotify(plansKey, "mentions");
            assert.deepStrictEqual(yield* unread.notifyOf(plansKey), heldSetting("mentions"));
            yield* waitUntil(
              "saved",
              () => messageRoutes.notifyOf(plans.id, ada.id) === "mentions",
            );

            // The server cannot be reached: the setting goes back, with a notice.
            const generalKey = { ...plansKey, channelId: general.id };
            const save = holdRequests(
              world,
              `/api/workspaces/${engine}/channels/${general.id}/notification-setting`,
              { count: 1 },
            );
            yield* unread.setChannelNotify(generalKey, "nothing");
            assert.deepStrictEqual(yield* unread.notifyOf(generalKey), heldSetting("nothing"));
            yield* waitUntil("held", () => save.held() === 1);
            save.release("fail");
            yield* waitForChannelNotify(engine, general.id, "usual");
            const channelsView = yield* waitForChannels((view) => view.notice !== null);
            assert.isString(channelsView.notice);
            assert.strictEqual(messageRoutes.notifyOf(general.id, ada.id), "usual");
            assert.deepStrictEqual(yield* unread.notifyOf(plansKey), heldSetting("mentions"));

            // A channel of a workspace not on screen: nothing is done.
            yield* unread.setChannelNotify({ ...plansKey, workspaceId: "elsewhere" }, "all");
            assert.deepStrictEqual(
              yield* unread.notifyOf({ ...plansKey, workspaceId: "elsewhere" }),
              { kind: "workspace-not-known" },
            );
          }),
        );
      }),
  );

  it.effect("take from the window only what decodes, naming the account and the channel", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, engine, plans, messageRoutes } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* waitForAdaSettings((account) => account.status === "loaded");
          const settingsIpc = yield* makeNotificationSettingsIpcHandlers;
          const unreadIpc = yield* makeUnreadIpcHandlers;
          for (const input of [
            undefined,
            {
              accountId: ada.id,
              settings: { notifyAbout: "loud", showMessage: true, playSound: true },
            },
            { accountId: ada.id, settings: { notifyAbout: "all" } },
          ]) {
            yield* settingsIpc[IpcChannel.saveNotificationSettings](input);
          }
          yield* unreadIpc[IpcChannel.setChannelNotify]({
            accountId: ada.id,
            workspaceId: engine,
            channelId: plans.id,
            setting: "loud",
          });
          yield* settleALot;
          assert.isUndefined(liveWorld.savedSettings.get(ada.id));
          assert.strictEqual(messageRoutes.notifyOf(plans.id, ada.id), "usual");

          const answer = yield* settingsIpc[IpcChannel.saveNotificationSettings]({
            accountId: ada.id,
            settings: { ...defaultNotificationSettings, showMessage: false },
          });
          assert.isTrue(answer.accounts.find((entry) => entry.accountId === ada.id)?.saving);
          const unreadAnswer = yield* unreadIpc[IpcChannel.setChannelNotify]({
            accountId: ada.id,
            workspaceId: engine,
            channelId: plans.id,
            setting: "all",
          });
          assert.deepStrictEqual(
            unreadAnswer.workspaces.find((workspace) => workspace.workspaceId === engine)
              ?.notifySettings,
            [{ channelId: plans.id, setting: "all" }],
          );
          yield* waitUntil(
            "both saved",
            () =>
              liveWorld.savedSettings.get(ada.id)?.showMessage === false &&
              messageRoutes.notifyOf(plans.id, ada.id) === "all",
          );
        }),
      );
    }),
  );

  it.effect(
    "show nothing until both settings are known: the account's, and the workspace's channels'",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, notifier, engine, direct, compilers, compilersGeneral } = setup;
        const accountLoad = holdRequests(world, notificationSettingsPath, { count: 1 });
        const compilersAnswer = holdRequests(
          world,
          `/api/workspaces/${compilers}/channel-sequences`,
          {
            count: 1,
          },
        );
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            yield* waitUntil("the account's load", () => accountLoad.held() === 1);
            graceWrites(setup, engine, direct, "Too early");
            yield* settleALot;
            assert.deepStrictEqual(notifier.shown, []);
            accountLoad.release();
            yield* waitForAdaSettings((account) => account.status === "loaded");

            // The Compilers' channels' settings have not arrived: a muted
            // channel there would look like any other.
            yield* waitUntil("the Compilers' answer", () => compilersAnswer.held() === 1);
            graceWrites(setup, compilers, compilersGeneral, `${personToken(ada.id)} hi`, namesAda);
            yield* settleALot;
            assert.deepStrictEqual(notifier.shown, []);
            compilersAnswer.release();
            yield* waitForChannelNotify(compilers, compilersGeneral.id, "usual");
            graceWrites(setup, compilers, compilersGeneral, `${personToken(ada.id)} now`, namesAda);
            yield* waitUntil("shown", () => notifier.shown.length === 1);
            assert.strictEqual(notifier.shown[0]?.body, "@Ada now");
          }),
        );
      }),
  );

  it.effect("end on the setting saved, even when an answer read before it lands after it", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, engine, general, plans, messageRoutes } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          // The next answer for the Engine is read now, and arrives only when released.
          const answering = world.server.answer;
          const late = Promise.withResolvers<void>();
          let heldOld = false;
          world.server.answer = async (input, init) => {
            const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
            if (heldOld || path !== `/api/workspaces/${engine}/channel-sequences`) {
              return answering(input, init);
            }
            heldOld = true;
            const old = await answering(input, init);
            await late.promise;
            return old;
          };
          // A notice the app cannot count (an @here) asks for the Engine's answer.
          const message = messageRoutes.post(general, grace, "Anyone?");
          for (const socket of setup.room.openSockets(engine)) {
            socket.notify({
              _tag: "ChannelMessage",
              channelId: general.id,
              sequence: message.sequence,
              authorUserId: grace.id,
              inMainList: true,
              mentions: saysHere,
            });
          }
          yield* waitUntil("the old answer read", () => heldOld);

          // Ada mutes #plans on another computer meanwhile.
          messageRoutes.setNotify(plans.id, ada.id, "nothing");
          for (const socket of setup.room.openSockets(engine)) {
            socket.notify({
              _tag: "ChannelNotifyChanged",
              channelId: plans.id,
              setting: "nothing",
            });
          }
          yield* waitForChannelNotify(engine, plans.id, "nothing");
          late.resolve();
          yield* settleALot;
          // The old answer said `usual`; the one asked for after the notice wins.
          yield* waitForChannelNotify(engine, plans.id, "nothing");
          const unread = yield* Unread;
          assert.deepStrictEqual(
            yield* unread.notifyOf({ accountId: ada.id, workspaceId: engine, channelId: plans.id }),
            heldSetting("nothing"),
          );
        }),
      );
    }),
  );

  it.effect("save the newest of several quick choices, one save at a time", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* waitForAdaSettings((account) => account.status === "loaded");
          const held = holdRequests(world, notificationSettingsPath, { count: 1 });
          const settings = yield* NotificationSettings;
          for (const notifyAbout of ["all", "nothing", "all", "direct-and-mentions"] as const) {
            yield* settings.save(ada.id, {
              ...defaultNotificationSettings,
              notifyAbout,
              playSound: false,
            });
          }
          // The newest shows at once, though the first save is still out.
          const shown = yield* waitForAdaSettings((account) => account.saving);
          assert.strictEqual(shown.notifyAbout, "direct-and-mentions");
          yield* waitUntil("held", () => held.held() === 1);
          held.release();
          yield* waitForAdaSettings((account) => !account.saving);
          const puts = world.server.requests.filter(
            (request) => request.method === "PUT" && request.path === notificationSettingsPath,
          );
          // The first, then only the newest of those made meanwhile.
          assert.deepStrictEqual(
            puts.map((request) => request.body),
            ["all", "direct-and-mentions"].map((notifyAbout) =>
              JSON.stringify({
                notifyAbout,
                showMessage: true,
                playSound: false,
                notifyReactions: true,
                pausedUntil: null,
              }),
            ),
          );
          assert.strictEqual(
            liveWorld.savedSettings.get(ada.id)?.notifyAbout,
            "direct-and-mentions",
          );
        }),
      );
    }),
  );

  it.effect("ask the workspace's answer once for a change made here, not again on its echo", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, engine, plans, messageRoutes } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const sequencesAsks = () =>
            world.server.requests.filter(
              (request) => request.path === `/api/workspaces/${engine}/channel-sequences`,
            ).length;
          const unread = yield* Unread;
          yield* settleALot;
          const before = sequencesAsks();
          yield* unread.setChannelNotify(
            { accountId: ada.id, workspaceId: engine, channelId: plans.id },
            "nothing",
          );
          yield* waitUntil("saved", () => messageRoutes.notifyOf(plans.id, ada.id) === "nothing");
          yield* waitUntil("the save's reload", () => sequencesAsks() === before + 1);
          yield* settleALot;
          // The room's echo of the very change.
          for (const socket of setup.room.openSockets(engine)) {
            socket.notify({
              _tag: "ChannelNotifyChanged",
              channelId: plans.id,
              setting: "nothing",
            });
          }
          yield* settleALot;
          assert.strictEqual(sequencesAsks(), before + 1);
          // A change from another computer still asks.
          messageRoutes.setNotify(plans.id, ada.id, "all");
          for (const socket of setup.room.openSockets(engine)) {
            socket.notify({ _tag: "ChannelNotifyChanged", channelId: plans.id, setting: "all" });
          }
          yield* waitUntil("another computer's change", () => sequencesAsks() === before + 2);
        }),
      );
    }),
  );

  it.effect(
    "Try again checks only an account the server could not be reached for, then loads",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld } = setup;
        // Grace is signed in here too, and the server confirms her.
        const adaToken = [...world.server.sessions.keys()][0] ?? "";
        const graceToken = world.server.addSession(grace);
        world.file.contents = JSON.stringify({
          version: 1,
          accounts: [
            { ...ada, encryptedToken: sealForTest(adaToken) },
            { ...grace, encryptedToken: sealForTest(graceToken) },
          ],
        });
        const meAsks = (token: string) =>
          world.server.requests.filter(
            (request) =>
              request.path === "/api/me" && request.headers["authorization"] === `Bearer ${token}`,
          ).length;
        // The first check of Ada's account cannot reach the server.
        const firstCheck = holdRequests(world, "/api/me", { count: 1, token: adaToken });
        firstCheck.release("fail");
        yield* Effect.gen(function* () {
          yield* waitForView(
            (view) =>
              view.accounts.find((account) => account.id === ada.id)?.status === "unreachable" &&
              view.accounts.find((account) => account.id === grace.id)?.status === "signed-in",
          );
          const settings = yield* NotificationSettings;
          // Not confirmed: no settings of hers are known yet.
          assert.isUndefined(
            (yield* settings.view).accounts.find((entry) => entry.accountId === ada.id),
          );
          const adaAsks = meAsks(adaToken);
          const graceAsks = meAsks(graceToken);
          yield* settings.tryAgain(ada.id);
          yield* waitForAdaSettings((account) => account.status === "loaded");
          assert.strictEqual(meAsks(adaToken), adaAsks + 1, "one check of the unconfirmed one");
          assert.strictEqual(meAsks(graceToken), graceAsks, "the confirmed one is not checked");

          // Confirmed now: Try again loads the settings, and checks no account.
          const loadsBefore = world.server.requests.filter(
            (request) => request.path === notificationSettingsPath,
          ).length;
          yield* settings.tryAgain(ada.id);
          yield* waitUntil(
            "the settings loaded again",
            () =>
              world.server.requests.filter((request) => request.path === notificationSettingsPath)
                .length > loadsBefore,
          );
          yield* settleALot;
          assert.strictEqual(meAsks(adaToken), adaAsks + 1);
          assert.strictEqual(meAsks(graceToken), graceAsks);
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
      }),
  );

  it.effect(
    "ask the workspace's answer once when the room's echo comes before the save's answer",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, engine, plans, messageRoutes } = setup;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const sequencesAsks = () =>
              world.server.requests.filter(
                (request) => request.path === `/api/workspaces/${engine}/channel-sequences`,
              ).length;
            const unread = yield* Unread;
            yield* settleALot;
            const before = sequencesAsks();
            const save = holdRequests(
              world,
              `/api/workspaces/${engine}/channels/${plans.id}/notification-setting`,
              { count: 1 },
            );
            yield* unread.setChannelNotify(
              { accountId: ada.id, workspaceId: engine, channelId: plans.id },
              "nothing",
            );
            yield* waitUntil("the save sent", () => save.held() === 1);
            // The server saved it and told the room, whose echo arrives first.
            messageRoutes.setNotify(plans.id, ada.id, "nothing");
            for (const socket of setup.room.openSockets(engine)) {
              socket.notify({
                _tag: "ChannelNotifyChanged",
                channelId: plans.id,
                setting: "nothing",
              });
            }
            yield* waitUntil("the echo's reload", () => sequencesAsks() === before + 1);
            save.release();
            yield* waitForChannelNotify(engine, plans.id, "nothing");
            yield* settleALot;
            assert.strictEqual(sequencesAsks(), before + 1, "one reload for the change");
          }),
        );
      }),
  );
});

/** The room tells Ada's app, alone, that `reactor` added `emoji` to her `message`, at its change. */
const tellReacted = (
  setup: AdaWorld,
  workspaceId: string,
  message: FakeMessage,
  reactor: TestUser,
  emoji: string,
  change = message.change ?? 1,
) => {
  for (const socket of setup.room.openSockets(workspaceId)) {
    socket.notify({
      _tag: "MessageReacted",
      channelId: message.channelId,
      messageId: message.id,
      sequence: message.sequence,
      emoji,
      reactorUserId: reactor.id,
      change,
    });
  }
};

/** `reactor` adds `emoji` to `message` on the fake server, and the room tells Ada's app. */
const reacts = (
  setup: AdaWorld,
  workspaceId: string,
  message: FakeMessage,
  reactor: TestUser,
  emoji: string,
) => {
  setup.messageRoutes.react(message, reactor, emoji, true);
  tellReacted(setup, workspaceId, message, reactor, emoji);
};

/** Someone else in the workspace, as far as reactions go. */
const priya: TestUser = { id: "priya-id", name: "Priya", email: "priya@test.invalid" };

/** What a shown notification says, without its click. */
const said = (shown: AdaWorld["notifier"]["shown"][number] | undefined) =>
  shown === undefined
    ? undefined
    : { title: shown.title, subtitle: shown.subtitle, body: shown.body, silent: shown.silent };

describe("Reactions to Ada's messages", () => {
  it.effect(
    "show in a channel, a one-to-one and a group, read once each, never on the Dock or as unread",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld({ withLinus: true });
        const { world, liveWorld, notifier, engine, plans, direct, messageRoutes, routes } = setup;
        const group = routes.addConversation(engine, [ada, grace, linus], ada).conversation;
        const inPlans = messageRoutes.post(plans, ada, "Ship it **today**");
        const inDirect = messageRoutes.post(direct, ada, "Lunch?");
        const inGroup = messageRoutes.post(group, ada, "The plan");
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            yield* settleALot;
            const unread = yield* Unread;
            const unreadBefore = JSON.stringify(yield* unread.view);
            const badgesBefore = [...notifier.badges];

            reacts(setup, engine, inPlans, grace, "🎉");
            yield* waitUntil("shown", () => notifier.shown.length === 1);
            assert.deepStrictEqual(said(notifier.shown[0]), {
              title: "Grace reacted 🎉 in # plans",
              subtitle: "Analytical Engine",
              body: "To your message: Ship it today",
              silent: false,
            });
            // One read of that message, nothing more.
            assert.deepStrictEqual(
              messageReads(world, plans).map((request) => request.path),
              [
                `/api/workspaces/${engine}/channels/${plans.id}/messages?after=${inPlans.sequence - 1}&limit=1`,
              ],
            );

            reacts(setup, engine, inDirect, grace, "👍");
            yield* waitUntil("shown", () => notifier.shown.length === 2);
            assert.strictEqual(notifier.shown[1]?.title, "Grace reacted 👍");
            assert.strictEqual(notifier.shown[1]?.body, "To your message: Lunch?");

            reacts(setup, engine, inGroup, linus, "🎉");
            yield* waitUntil("shown", () => notifier.shown.length === 3);
            assert.strictEqual(notifier.shown[2]?.title, "Linus reacted 🎉");
            assert.strictEqual(notifier.shown[2]?.subtitle, "Analytical Engine");

            // Each message is its own notification.
            assert.strictEqual(new Set(notifier.shown.map((shown) => shown.id)).size, 3);
            yield* settleALot;
            assert.deepStrictEqual(notifier.badges, badgesBefore);
            assert.strictEqual(JSON.stringify(yield* unread.view), unreadBefore);
          }),
        );
      }),
  );

  it.effect(
    "leave the text out with Show the message off, and show none switched off or under Nothing",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, notifier, engine, plans, messageRoutes } = setup;
        liveWorld.savedSettings.set(ada.id, { ...defaultNotificationSettings, showMessage: false });
        const mine = messageRoutes.post(plans, ada, "A secret plan");
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            yield* waitForAdaSettings((account) => account.status === "loaded");
            reacts(setup, engine, mine, grace, "🎉");
            yield* waitUntil("shown", () => notifier.shown.length === 1);
            assert.deepStrictEqual(said(notifier.shown[0]), {
              title: "Grace reacted 🎉 in # plans",
              subtitle: "Analytical Engine",
              body: "",
              silent: false,
            });

            const settings = yield* NotificationSettings;
            yield* settings.save(ada.id, {
              ...defaultNotificationSettings,
              notifyReactions: false,
            });
            yield* waitForAdaSettings((account) => !account.saving && !account.notifyReactions);
            const readsBefore = messageReads(world, plans).length;
            reacts(setup, engine, mine, linus, "👍");
            yield* settleALot;
            assert.lengthOf(notifier.shown, 1);
            assert.lengthOf(messageReads(world, plans), readsBefore, "switched off: never read");

            yield* settings.save(ada.id, {
              ...defaultNotificationSettings,
              notifyAbout: "nothing",
            });
            yield* waitForAdaSettings(
              (account) => !account.saving && account.notifyAbout === "nothing",
            );
            reacts(setup, engine, mine, mary, "🚀");
            yield* settleALot;
            assert.lengthOf(notifier.shown, 1);
            assert.lengthOf(messageReads(world, plans), readsBefore);
          }),
        );
      }),
  );

  it.effect(
    "show none from a muted channel, the channel Ada looks at, or her own reaction from another computer",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, notifier, engine, plans, general, direct, messageRoutes } = setup;
        messageRoutes.setNotify(plans.id, ada.id, "nothing");
        const inPlans = messageRoutes.post(plans, ada, "Muted here");
        const inGeneral = messageRoutes.post(general, ada, "On screen");
        const inDirect = messageRoutes.post(direct, ada, "My own");
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            yield* waitForChannelNotify(engine, plans.id, "nothing");
            reacts(setup, engine, inPlans, grace, "🎉");
            // General is on screen, in front.
            const unread = yield* Unread;
            yield* unread.shownPageChanged("channel");
            yield* unread.windowFocusChanged(true);
            reacts(setup, engine, inGeneral, grace, "🎉");
            // Ada reacted on her other computer: the room would never say so, but
            // a notice that does is not believed.
            messageRoutes.react(inDirect, ada, "👍", true);
            tellReacted(setup, engine, inDirect, ada, "👍");
            yield* settleALot;
            assert.deepStrictEqual(notifier.shown, []);
            for (const channel of [plans, general, direct]) {
              assert.lengthOf(messageReads(world, channel), 0);
            }
            // Out of focus, general's next reaction shows.
            yield* unread.windowFocusChanged(false);
            reacts(setup, engine, inGeneral, linus, "👀");
            yield* waitUntil("shown", () => notifier.shown.length === 1);
            assert.strictEqual(notifier.shown[0]?.title, "Linus reacted 👀 in # general");
          }),
        );
      }),
  );

  it.effect(
    "never save reactions on over what a server that says nothing of them holds, unless Ada changes them",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld } = setup;
        // A server from before reactions to my messages (or an isolate of
        // one during a deploy) answers without them; its database holds off.
        liveWorld.savedSettings.set(ada.id, {
          ...defaultNotificationSettings,
          notifyReactions: false,
        });
        const answering = world.server.answer;
        world.server.answer = async (input, init) => {
          const response = await answering(input, init);
          if (requestUrl(input).pathname !== notificationSettingsPath || response.status !== 200) {
            return response;
          }
          const older = (await response.text()).replace(/,?"notifyReactions":(true|false)/, "");
          return new Response(older, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        };
        const putBodies = () =>
          world.server.requests
            .filter(
              (request) => request.method === "PUT" && request.path === notificationSettingsPath,
            )
            .map((request) => request.body ?? "");
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            // Shown on, the default.
            const loaded = yield* waitForAdaSettings((account) => account.status === "loaded");
            assert.isTrue(loaded.notifyReactions);
            const settings = yield* NotificationSettings;
            yield* settings.save(ada.id, { ...defaultNotificationSettings, showMessage: false });
            yield* waitForAdaSettings((account) => !account.saving && !account.showMessage);
            assert.notInclude(putBodies()[0], "notifyReactions");
            assert.isFalse(liveWorld.savedSettings.get(ada.id)?.notifyReactions);
            // Ada turns them off herself: that is saved.
            yield* settings.save(ada.id, {
              ...defaultNotificationSettings,
              showMessage: false,
              notifyReactions: false,
            });
            yield* waitUntil("the second save", () => putBodies().length === 2);
            yield* waitForAdaSettings((account) => !account.saving);
            assert.include(putBodies()[1], `"notifyReactions":false`);
          }),
        );
      }),
  );

  it.effect("never send a pause to a server that says nothing of one, unless Ada pauses", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld } = setup;
      // A server from before pausing answers without `pausedUntil`.
      const answering = world.server.answer;
      world.server.answer = async (input, init) => {
        const response = await answering(input, init);
        if (requestUrl(input).pathname !== notificationSettingsPath || response.status !== 200) {
          return response;
        }
        const older = (await response.text()).replace(/,?"pausedUntil":(null|"[^"]*")/, "");
        return new Response(older, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };
      const putBodies = () =>
        world.server.requests
          .filter(
            (request) => request.method === "PUT" && request.path === notificationSettingsPath,
          )
          .map((request) => request.body ?? "");
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          // Shown not paused, the default.
          const loaded = yield* waitForAdaSettings((account) => account.status === "loaded");
          assert.isNull(loaded.pausedUntil);
          const settings = yield* NotificationSettings;
          yield* settings.save(ada.id, { ...defaultNotificationSettings, showMessage: false });
          yield* waitForAdaSettings((account) => !account.saving && !account.showMessage);
          assert.notInclude(putBodies()[0], "pausedUntil");
          // Ada pauses herself: that is sent.
          const until = pausedUntilOf("1-hour", yield* Clock.currentTimeMillis);
          yield* settings.save(ada.id, {
            ...defaultNotificationSettings,
            showMessage: false,
            pausedUntil: until,
          });
          yield* waitUntil("the second save", () => putBodies().length === 2);
          yield* waitForAdaSettings((account) => !account.saving);
          assert.include(putBodies()[1], `"pausedUntil":"${until}"`);
        }),
      );
    }),
  );

  it.effect(
    "with the reactor and the author both signed in here, notify only the active author's account with zero duplicates",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, notifier, engine, plans, messageRoutes } = setup;
        const adaToken = [...world.server.sessions.keys()][0] ?? "";
        const graceToken = world.server.addSession(grace);
        world.file.contents = JSON.stringify({
          version: 1,
          accounts: [
            { ...ada, encryptedToken: sealForTest(adaToken) },
            { ...grace, encryptedToken: sealForTest(graceToken) },
          ],
        });
        const adas = messageRoutes.post(plans, ada, "Ada's plan");
        const graces = messageRoutes.post(plans, grace, "Grace's plan");
        /** The notice to every open connection of the active account in Engine. */
        const tellActive = (message: FakeMessage, reactor: TestUser, emoji: string) => {
          messageRoutes.react(message, reactor, emoji, true);
          for (const socket of setup.room.openSockets(engine)) {
            socket.notify({
              _tag: "MessageReacted",
              channelId: message.channelId,
              messageId: message.id,
              sequence: message.sequence,
              emoji,
              reactorUserId: reactor.id,
              change: message.change ?? 1,
            });
          }
        };
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            yield* settleALot;
            // Ada is active (2 sockets total, never 4).
            assert.lengthOf(setup.room.openSockets(), 2);
            // Grace reacts to Ada's message: Ada's account notifies once.
            tellActive(adas, grace, "🎉");
            yield* waitUntil("Ada's", () => notifier.shown.length === 1);
            yield* settleALot;
            assert.lengthOf(notifier.shown, 1);
            assert.strictEqual(notifier.shown[0]?.title, "Grace reacted 🎉 in # plans");
            assert.lengthOf(messageReads(world, plans), 1);
            assert.isTrue(
              world.server.requests
                .filter((request) => request.path.includes("&limit=1"))
                .every((request) => request.headers["authorization"] === `Bearer ${adaToken}`),
            );

            // While Ada is active, Ada reacting to Grace's message does NOT notify Grace (inactive).
            tellActive(graces, ada, "👀");
            yield* settleALot;
            assert.lengthOf(notifier.shown, 1);

            // Switch active account to Grace: now Ada reacting to Grace's message notifies Grace alone.
            yield* (yield* Workspaces).selectAccount(grace.id);
            yield* waitUntil("Grace's sockets open", () =>
              setup.room
                .openSockets(engine)
                .some((socket) => socket.headers["authorization"] === `Bearer ${graceToken}`),
            );
            yield* waitForChannels((view) => view.workspace?.accountId === grace.id);
            yield* settleALot;
            tellActive(graces, ada, "👍");
            yield* waitUntil("Grace's", () => notifier.shown.length === 2);
            yield* settleALot;
            assert.lengthOf(notifier.shown, 2);
            assert.strictEqual(notifier.shown[1]?.title, "Ada reacted 👍 in # plans");
            assert.lengthOf(messageReads(world, plans), 2);
          }),
          2,
        );
      }),
  );

  it.effect(
    "show nothing more once another computer turned them off, with a group still open",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, notifier, engine, plans, messageRoutes } = setup;
        const mine = messageRoutes.post(plans, ada, "Ship it");
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            reacts(setup, engine, mine, grace, "🎉");
            yield* waitUntil("the first", () => notifier.shown.length === 1);
            // Ada switches them off on her other computer: the room tells this one.
            liveWorld.savedSettings.set(ada.id, {
              ...defaultNotificationSettings,
              notifyReactions: false,
            });
            for (const socket of setup.room.openSockets(engine)) {
              socket.notify({ _tag: "NotificationSettingsChanged" });
            }
            yield* waitForAdaSettings((account) => !account.notifyReactions);
            // Within the group's minute: nothing replaces the first.
            reacts(setup, engine, mine, linus, "👍");
            reacts(setup, engine, mine, mary, "🚀");
            yield* settleALot;
            assert.lengthOf(notifier.shown, 1);
          }),
        );
      }),
  );

  it.effect("show none until Ada's settings are known", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, notifier, engine, direct, messageRoutes } = setup;
      const accountLoad = holdRequests(world, notificationSettingsPath, { count: 1 });
      const mine = messageRoutes.post(direct, ada, "Too early");
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* waitUntil("the account's load", () => accountLoad.held() === 1);
          reacts(setup, engine, mine, grace, "🎉");
          yield* settleALot;
          assert.deepStrictEqual(notifier.shown, []);
          accountLoad.release();
          yield* waitForAdaSettings((account) => account.status === "loaded");
          reacts(setup, engine, mine, grace, "👍");
          yield* waitUntil("shown", () => notifier.shown.length === 1);
          assert.strictEqual(notifier.shown[0]?.title, "Grace reacted 👍");
        }),
      );
    }),
  );

  it.effect(
    "make one notification of several reactions within a minute, replaced in place, and a new one after",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, notifier, engine, plans, messageRoutes } = setup;
        const mine = messageRoutes.post(plans, ada, "Ship it");
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            reacts(setup, engine, mine, grace, "🎉");
            yield* waitUntil("the first", () => notifier.shown.length === 1);
            const first = notifier.shown[0];
            reacts(setup, engine, mine, linus, "👍");
            yield* waitUntil("two", () => notifier.shown.length === 2);
            assert.deepStrictEqual(said(notifier.shown[1]), {
              title: "Grace and 1 other reacted 🎉 👍 in # plans",
              subtitle: "Analytical Engine",
              body: "To your message: Ship it",
              // The replacement is silent: the first already sounded.
              silent: true,
            });
            reacts(setup, engine, mine, mary, "🎉");
            yield* waitUntil("three", () => notifier.shown.length === 3);
            reacts(setup, engine, mine, quinn, "👍");
            yield* waitUntil("four", () => notifier.shown.length === 4);
            assert.deepStrictEqual(said(notifier.shown[3]), {
              title: "Grace and 3 others reacted 🎉 👍 in # plans",
              subtitle: "Analytical Engine",
              body: "To your message: Ship it",
              silent: true,
            });
            // Every one replaced the first: one notification on screen.
            assert.deepStrictEqual(
              notifier.shown.map((shown) => shown.id),
              Array.from({ length: 4 }, () => first?.id),
            );
            assert.isDefined(first?.id);

            // A minute after the first: a new notification, for someone new.
            yield* TestClock.adjust(reactionGroupMillis);
            reacts(setup, engine, mine, priya, "🚀");
            yield* waitUntil("a new one", () => notifier.shown.length === 5);
            assert.deepStrictEqual(said(notifier.shown[4]), {
              title: "Priya reacted 🚀 in # plans",
              subtitle: "Analytical Engine",
              body: "To your message: Ship it",
              silent: false,
            });
            assert.notStrictEqual(notifier.shown[4]?.id, first?.id);
          }),
        );
      }),
  );

  it.effect(
    "notify of one person once per message, whatever the emoji and however often taken back and added again",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, notifier, engine, plans, messageRoutes } = setup;
        const mine = messageRoutes.post(plans, ada, "Ping me");
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            reacts(setup, engine, mine, grace, "🎉");
            yield* waitUntil("the first", () => notifier.shown.length === 1);
            assert.isFalse(notifier.shown[0]?.silent);
            const reads = messageReads(world, plans).length;
            // Add, take back, add again, within the minute and after it.
            for (const later of [0, reactionGroupMillis, 10 * reactionGroupMillis]) {
              yield* TestClock.adjust(later);
              messageRoutes.react(mine, grace, "🎉", false);
              reacts(setup, engine, mine, grace, "🎉");
              yield* settleALot;
            }
            // A second emoji from the same person, after the minute too.
            reacts(setup, engine, mine, grace, "👍");
            yield* settleALot;
            assert.lengthOf(notifier.shown, 1, "nothing shown again, sounded or not");
            assert.lengthOf(messageReads(world, plans), reads, "and nothing read again");

            // Someone else still notifies, with a sound: the minute has passed.
            reacts(setup, engine, mine, linus, "🎉");
            yield* waitUntil("Linus's", () => notifier.shown.length === 2);
            assert.deepStrictEqual(said(notifier.shown[1]), {
              title: "Linus reacted 🎉 in # plans",
              subtitle: "Analytical Engine",
              body: "To your message: Ping me",
              silent: false,
            });
            // Grace's second emoji within Linus's minute changes nothing either.
            reacts(setup, engine, mine, grace, "🚀");
            yield* settleALot;
            assert.lengthOf(notifier.shown, 2);
          }),
        );
      }),
  );

  it.effect(
    "read a message at most once a minute when there is nothing to notify, and once for the notices meanwhile",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, notifier, engine, plans, direct, messageRoutes } = setup;
        const toggled = messageRoutes.post(direct, ada, "Toggled");
        const gone = messageRoutes.post(direct, ada, "Gone");
        const popular = messageRoutes.post(plans, ada, "Popular");
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            // Grace adds and takes back at once, again and again: one read.
            for (let round = 0; round < 5; round += 1) {
              messageRoutes.react(toggled, grace, "🎉", true);
              const change = toggled.change ?? 0;
              messageRoutes.react(toggled, grace, "🎉", false);
              tellReacted(setup, engine, toggled, grace, "🎉", change);
              yield* settleALot;
            }
            assert.lengthOf(messageReads(world, direct), 1);
            // Someone else's reaction to it is read: it may be there.
            reacts(setup, engine, toggled, linus, "👍");
            yield* waitUntil("Linus's", () => notifier.shown.length === 1);
            assert.lengthOf(messageReads(world, direct), 2);

            // A message gone: one read for everyone within the minute.
            messageRoutes.react(gone, grace, "👀", true);
            const reactedAt = gone.change ?? 0;
            messageRoutes.remove(gone);
            tellReacted(setup, engine, gone, grace, "👀", reactedAt);
            yield* settleALot;
            tellReacted(setup, engine, gone, mary, "👀", reactedAt + 1);
            yield* settleALot;
            assert.lengthOf(messageReads(world, direct), 3);
            // After the minute it is read again.
            yield* TestClock.adjust(reactionGroupMillis);
            tellReacted(setup, engine, gone, quinn, "👀", reactedAt + 2);
            yield* settleALot;
            assert.lengthOf(messageReads(world, direct), 4);
            assert.lengthOf(notifier.shown, 1);

            // Three notices while the first read is out: that one read serves all.
            const held = holdRequests(
              world,
              `/api/workspaces/${engine}/channels/${plans.id}/messages`,
              { count: 1 },
            );
            reacts(setup, engine, popular, grace, "🎉");
            yield* waitUntil("the read out", () => held.held() === 1);
            reacts(setup, engine, popular, linus, "👍");
            reacts(setup, engine, popular, mary, "🚀");
            yield* settleALot;
            held.release();
            yield* waitUntil("all three", () => notifier.shown.length === 4);
            yield* settleALot;
            assert.lengthOf(notifier.shown, 4);
            assert.lengthOf(messageReads(world, plans), 1);
            assert.strictEqual(
              notifier.shown.at(-1)?.title,
              "Grace and 2 others reacted 🎉 👍 🚀 in # plans",
            );
          }),
        );
      }),
  );

  it.effect("read the message once for many reactions within a minute, and again after it", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, notifier, engine, plans, messageRoutes } = setup;
      const mine = messageRoutes.post(plans, ada, "Popular");
      const fans = Array.from({ length: 20 }, (_, index): TestUser => ({
        id: `fan-${String(index)}`,
        name: `Fan ${String(index)}`,
        email: "fan@test.invalid",
      }));
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          reacts(setup, engine, mine, grace, "🎉");
          yield* waitUntil("the first", () => notifier.shown.length === 1);
          // Twenty more at once, within the minute.
          for (const fan of fans) {
            reacts(setup, engine, mine, fan, "👍");
          }
          yield* waitUntil("all", () => notifier.shown.length === 1 + fans.length);
          assert.lengthOf(messageReads(world, plans), 1, "one read for the whole minute");
          assert.deepStrictEqual(said(notifier.shown.at(-1)), {
            title: "Grace and 20 others reacted 🎉 👍 in # plans",
            subtitle: "Analytical Engine",
            body: "To your message: Popular",
            silent: true,
          });

          // After the minute: the group is forgotten, and the next reaction reads again.
          yield* TestClock.adjust(reactionGroupMillis);
          reacts(setup, engine, mine, linus, "🚀");
          yield* waitUntil("a new one", () => notifier.shown.length === 2 + fans.length);
          assert.lengthOf(messageReads(world, plans), 2);
          assert.strictEqual(notifier.shown.at(-1)?.title, "Linus reacted 🚀 in # plans");
        }),
      );
    }),
  );

  it.effect(
    "notify once for a repeated notice, and never for a reaction taken back or a message deleted before it is read",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, notifier, engine, direct, messageRoutes } = setup;
        const secret = "zq-distinctive-reacted-text-31337";
        const logLines: Array<string> = [];
        const collectLogs = Logger.make((options) => {
          logLines.push(JSON.stringify(Logger.formatStructured.log(options)));
        });
        const once = messageRoutes.post(direct, ada, `Once ${secret}`);
        const takenBack = messageRoutes.post(direct, ada, `Taken back ${secret}`);
        const deleted = messageRoutes.post(direct, ada, `Deleted ${secret}`);
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            reacts(setup, engine, once, grace, "🎉");
            tellReacted(setup, engine, once, grace, "🎉");
            yield* waitUntil("shown", () => notifier.shown.length === 1);
            yield* settleALot;
            assert.lengthOf(notifier.shown, 1, "the room's second notice is the same change");
            assert.lengthOf(messageReads(world, direct), 1);

            messageRoutes.react(takenBack, grace, "👍", true);
            const change = takenBack.change ?? 0;
            messageRoutes.react(takenBack, grace, "👍", false);
            tellReacted(setup, engine, takenBack, grace, "👍", change);
            yield* settleALot;
            assert.lengthOf(notifier.shown, 1);

            messageRoutes.react(deleted, grace, "👀", true);
            const reactedAt = deleted.change ?? 0;
            messageRoutes.remove(deleted);
            tellReacted(setup, engine, deleted, grace, "👀", reactedAt);
            yield* settleALot;
            assert.lengthOf(notifier.shown, 1);
            assert.lengthOf(messageReads(world, direct), 3);

            // Past the minute of the first, the next reaction reads again.
            // The read fails: nothing shown, and logged as a fixed sentence.
            yield* TestClock.adjust(reactionGroupMillis);
            world.server.mode = "unavailable";
            reacts(setup, engine, once, linus, "🚀");
            yield* settleALot;
            world.server.mode = "up";
            assert.lengthOf(notifier.shown, 1);
            assert.lengthOf(messageReads(world, direct), 4);

            // The failed read remembered nothing: within the same minute,
            // another person's reaction reads again and notifies.
            reacts(setup, engine, once, priya, "👏");
            yield* waitUntil("shown", () => notifier.shown.length === 2);
            assert.lengthOf(messageReads(world, direct), 5);
          }),
        ).pipe(Effect.provide(Logger.layer([collectLogs])));
        assert.isTrue(
          logLines.some((line) => line.includes("Reading a message for a notification failed")),
        );
        for (const line of logLines) {
          for (const forbidden of [
            secret,
            "Grace",
            "Linus",
            grace.id,
            linus.id,
            once.id,
            direct.id,
            engine,
            "🎉",
            "🚀",
          ]) {
            assert.notInclude(line, forbidden);
          }
        }
      }),
  );

  it.effect("say Someone for a reactor the app cannot name", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, notifier, engine, plans, messageRoutes } = setup;
      const mine = messageRoutes.post(plans, ada, "Popular");
      // Ten others before: the message's reactions do not name the eleventh.
      for (let index = 0; index < 10; index += 1) {
        messageRoutes.react(
          mine,
          { id: `fan-${String(index)}`, name: `Fan ${String(index)}`, email: "fan@test.invalid" },
          "🎉",
          true,
        );
      }
      const stranger: TestUser = { id: "stranger-id", name: "Stranger", email: "s@test.invalid" };
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          reacts(setup, engine, mine, stranger, "🎉");
          yield* waitUntil("shown", () => notifier.shown.length === 1);
          assert.strictEqual(notifier.shown[0]?.title, "Someone reacted 🎉 in # plans");
        }),
      );
    }),
  );

  it.effect("open the message on a click, and a plain reply's thread", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, notifier, engine, plans, direct, messageRoutes } = setup;
      const mine = messageRoutes.post(plans, ada, "Click me");
      const parent = messageRoutes.post(direct, grace, "A question");
      const reply = messageRoutes.reply(parent, ada, "My answer");
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          reacts(setup, engine, mine, grace, "🎉");
          yield* waitUntil("shown", () => notifier.shown.length === 1);
          yield* notifier.shown[0]?.click ?? Effect.void;
          const view = yield* waitForMessages(
            (current) =>
              current.channel?.channelId === plans.id && current.channel.reveal !== undefined,
          );
          assert.strictEqual(view.channel?.reveal?.messageId, mine.id);

          reacts(setup, engine, reply, grace, "👍");
          yield* waitUntil("shown", () => notifier.shown.length === 2);
          assert.strictEqual(notifier.shown[1]?.body, "To your message: My answer");
          yield* notifier.shown[1]?.click ?? Effect.void;
          const threadView = yield* waitForMessages(
            (current) => current.channel?.thread?.parentMessageId === parent.id,
          );
          assert.strictEqual(threadView.channel?.channelId, direct.id);
        }),
      );
    }),
  );
});
