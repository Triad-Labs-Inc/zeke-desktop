import { assert, describe, it } from "@effect/vitest";
import {
  channelMessagesPath,
  type InboxView,
  type LiveNotice,
  type MessagesViewEncoded,
} from "@zeke/shared";
import { Effect, Layer, Random } from "effect";
import { TestClock } from "effect/testing";
import { afterEach } from "vitest";
import type { Accounts } from "../src/main/accounts/Accounts.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import type { Channels } from "../src/main/channels/Channels.ts";
import { Inbox, InboxListener, inboxNotices } from "../src/main/inbox/Inbox.ts";
import type { Live } from "../src/main/live/Live.ts";
import type { Members } from "../src/main/members/Members.ts";
import { Messages } from "../src/main/messages/Messages.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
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
import {
  docCommentItem,
  inboxUuid,
  mentionItem,
  reactionItem,
  savedReminderItem,
  threadItem,
} from "./inboxFakes.ts";
import { installInboxRoutes } from "./inboxRoutes.ts";
import { type LiveWorld, liveLayer, makeLiveWorld, waitForLive, waitUntil } from "./liveFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import { installMessageRoutes, makeMessagesWorld, waitForMessages } from "./messagesFakes.ts";
import { makeWorkspacesWorld, serverAddressOf, waitForWorkspaces } from "./workspacesFakes.ts";

/**
 * The Inbox in the main process (`Inbox.ts`), over the fake server and
 * the fake room: it loads by itself for the selected workspace, the
 * filter, the Unreads switch and "Show older activity" ask the server,
 * marks show at once and come back when the server refuses, what the
 * room says reads it again a moment later, and opening an item shows
 * its place.
 */

type Services = Inbox | Unread | Live | Messages | Channels | Members | Workspaces | Accounts;

/**
 * Ada, signed in here, owns the Analytical Engine with Grace. In
 * "general", Grace mentioned Ada ("A plan"), replied in Ada's thread
 * ("A question"), and reacted to Ada's "Done": all three in Ada's Inbox,
 * the reaction already read.
 */
const adaWorld = () => {
  const world = makeWorld({ cache: Cache.layer({ folder: makeCacheFolder() }) });
  installMemberRoutes(world.server);
  const routes = installChannelRoutes(world.server);
  const messageRoutes = installMessageRoutes(world.server, routes);
  const inboxRoutes = installInboxRoutes(world.server);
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
  const done = messageRoutes.post(general, ada, "Done");
  messageRoutes.reply(question, grace, "An answer");
  inboxRoutes.items = [
    mentionItem(plan.id, general.id),
    threadItem(question.id, general.id),
    reactionItem(done.id, general.id, { isUnread: false }),
  ];
  const key = { accountId: ada.id, workspaceId: engine, channelId: general.id };
  return {
    world,
    liveWorld,
    routes,
    messageRoutes,
    inboxRoutes,
    engine,
    general,
    plan,
    question,
    key,
  };
};

type AdaWorld = ReturnType<typeof adaWorld>;

const middleRandom: Random.Random = { nextDoubleUnsafe: () => 0.5, nextIntUnsafe: () => 0 };

/** Runs `use` once start-up has settled, Ada's connection is open and her Inbox loaded. */
const run = <A, E>(
  world: TestWorld,
  liveWorld: LiveWorld,
  use: Effect.Effect<A, E, Services>,
  { loaded = true }: { loaded?: boolean } = {},
) => {
  const views: Array<InboxView> = [];
  const listener = Layer.succeed(
    InboxListener,
    InboxListener.of({ changed: (view) => Effect.sync(() => views.push(view)) }),
  );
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
    yield* waitForInbox((view) =>
      loaded
        ? view.workspace?.status === "loaded"
        : view.workspace?.status === "loaded" || view.workspace?.status === "error",
    );
    assert.isAbove(views.length, 0);
    return yield* use;
  }).pipe(
    Effect.provide(
      Inbox.layer.pipe(
        Layer.provide([server, listener]),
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

/** Waits until the Inbox's view satisfies `done`, letting background work run. */
const waitForInbox = (done: (view: InboxView) => boolean) =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = yield* inbox.view;
      if (done(view)) return view;
      yield* settle;
    }
    return yield* Effect.die(new Error("The Inbox never got there"));
  });

/** The ids of the main list's loaded messages. */
const shownIds = (view: MessagesViewEncoded) =>
  view.channel?.messages.map((message) => message.id) ?? [];

/** How many older pages of general's main list were asked of the server so far. */
const mainListReads = (setup: AdaWorld) =>
  setup.world.server.requests.filter(
    (request) =>
      request.method === "GET" &&
      request.path.startsWith(`${channelMessagesPath(setup.engine, setup.general.id)}?`) &&
      request.path.includes("beforePosition="),
  ).length;

const shownKeys = (view: InboxView) => view.workspace?.items.map((item) => item.itemKey) ?? [];

const unreadKeys = (view: InboxView) =>
  view.workspace?.items.filter((item) => item.isUnread).map((item) => item.itemKey) ?? [];

/** Lets background work run, without moving the clock. */
const settleALot = Effect.gen(function* () {
  for (let index = 0; index < 20; index += 1) yield* settle;
});

/** The room tells Ada's app `notice`, as from another computer or from Grace. */
const roomSays = (setup: AdaWorld, notice: LiveNotice) => {
  for (const socket of setup.liveWorld.room.openSockets(setup.engine)) socket.notify(notice);
};

/** Checks the list is read again once, a moment after `notice`, and not at once. */
const readsAgainAfter = (setup: AdaWorld, notice: LiveNotice) =>
  Effect.gen(function* () {
    yield* TestClock.adjust("500 millis");
    yield* settleALot;
    const queries = setup.inboxRoutes.listQueries.length;
    roomSays(setup, notice);
    yield* settleALot;
    assert.strictEqual(setup.inboxRoutes.listQueries.length, queries);
    yield* TestClock.adjust("500 millis");
    yield* waitUntil(
      "the Inbox read again",
      () => setup.inboxRoutes.listQueries.length === queries + 1,
    );
  });

afterEach(removeCacheFolders);

describe("The Inbox's list", () => {
  it.effect("loads by itself for the selected workspace, with its unread count", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          const view = yield* (yield* Inbox).view;
          assert.deepStrictEqual(shownKeys(view), [
            `mention:${setup.plan.id}`,
            `thread:${setup.question.id}`,
            setup.inboxRoutes.items[2]?.itemKey,
          ]);
          assert.deepInclude(view.workspace, {
            accountId: ada.id,
            workspaceId: setup.engine,
            filter: "all",
            unreadsOnly: false,
            unreadCount: 2,
            hasMore: false,
            error: null,
            markingAllRead: false,
          });
          const query = setup.inboxRoutes.listQueries[0];
          assert.isNull(query?.get("filter") ?? null);
          assert.strictEqual(query?.get("limit"), "30");
        }),
      );
    }),
  );

  it.effect("asks the server for a filter, Unreads only, and the page after the last shown", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.inboxRoutes.items = [
        ...Array.from({ length: 31 }, (_, index) =>
          mentionItem(inboxUuid(100 + index), setup.general.id, { isUnread: index % 2 === 0 }),
        ),
        reactionItem(inboxUuid(200), setup.general.id),
      ];
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          const inbox = yield* Inbox;
          const first = yield* inbox.view;
          assert.strictEqual(shownKeys(first).length, 30);
          assert.isTrue(first.workspace?.hasMore);
          assert.strictEqual(setup.inboxRoutes.listQueries.at(-1)?.get("includeDocs"), "1");
          assert.strictEqual(
            setup.inboxRoutes.listQueries.at(-1)?.get("includePublicDocLinks"),
            "1",
          );
          assert.strictEqual(
            setup.inboxRoutes.listQueries.at(-1)?.get("includeSavedReminders"),
            "1",
          );

          yield* inbox.loadMore(ada.id, setup.engine);
          const all = yield* inbox.view;
          assert.strictEqual(shownKeys(all).length, 32);
          assert.strictEqual(
            setup.inboxRoutes.listQueries.at(-1)?.get("beforeItemKey"),
            `mention:${inboxUuid(129)}`,
          );

          yield* inbox.setFilter(ada.id, setup.engine, "reactions");
          const reactions = yield* waitForInbox((view) => view.workspace?.filter === "reactions");
          assert.strictEqual(setup.inboxRoutes.listQueries.at(-1)?.get("filter"), "reactions");
          assert.deepStrictEqual(shownKeys(reactions), [`reaction:${inboxUuid(200)}`]);

          yield* inbox.setFilter(ada.id, setup.engine, "mentions");
          yield* inbox.setUnreadsOnly(ada.id, setup.engine, true);
          const unreads = yield* inbox.view;
          assert.strictEqual(setup.inboxRoutes.listQueries.at(-1)?.get("unreadsOnly"), "1");
          assert.strictEqual(shownKeys(unreads).length, 16);
          assert.isTrue(unreads.workspace?.items.every((item) => item.isUnread));
        }),
      );
    }),
  );

  it.effect("says so when it cannot load, and Try again loads it", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.inboxRoutes.fail = true;
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          const inbox = yield* Inbox;
          const failed = yield* waitForInbox((view) => view.workspace?.status === "error");
          assert.strictEqual(failed.workspace?.error, inboxNotices.notLoaded);
          setup.inboxRoutes.fail = false;
          yield* inbox.refresh(ada.id, setup.engine);
          const view = yield* inbox.view;
          assert.strictEqual(view.workspace?.status, "loaded");
          assert.strictEqual(shownKeys(view).length, 3);
        }),
        { loaded: false },
      );
    }),
  );

  it.effect("loads and marks all read on a server from before saved reminders, with no error", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.inboxRoutes.beforeReminders = true;
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          const inbox = yield* Inbox;
          const view = yield* inbox.view;
          assert.strictEqual(shownKeys(view).length, 3);
          assert.deepInclude(view.workspace, { unreadCount: 2, error: null });
          yield* inbox.markAllRead(ada.id, setup.engine);
          const read = yield* inbox.view;
          assert.deepStrictEqual(unreadKeys(read), []);
          assert.deepInclude(read.workspace, { unreadCount: 0, error: null });
        }),
      );
    }),
  );

  it.effect("says so when the server refuses for another reason than saved reminders", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.inboxRoutes.refuse = true;
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          const view = yield* waitForInbox((each) => each.workspace?.status === "error");
          assert.strictEqual(view.workspace?.error, inboxNotices.notLoaded);
        }),
        { loaded: false },
      );
    }),
  );

  it.effect("ignores calls for a workspace not selected", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          const inbox = yield* Inbox;
          const queries = setup.inboxRoutes.listQueries.length;
          yield* inbox.setFilter(ada.id, "w-elsewhere", "mentions");
          yield* inbox.markAllRead(ada.id, "w-elsewhere");
          yield* settleALot;
          assert.strictEqual(setup.inboxRoutes.listQueries.length, queries);
          assert.strictEqual((yield* inbox.view).workspace?.filter, "all");
          assert.strictEqual((yield* inbox.view).workspace?.unreadCount, 2);
        }),
      );
    }),
  );
});

describe("Marking read", () => {
  it.effect("marks one item read and takes the server's count", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          const inbox = yield* Inbox;
          yield* inbox.markItemRead(ada.id, setup.engine, {
            kind: "mention",
            channelId: setup.general.id,
            messageId: setup.plan.id,
          });
          const view = yield* inbox.view;
          assert.deepStrictEqual(unreadKeys(view), [`thread:${setup.question.id}`]);
          assert.strictEqual(view.workspace?.unreadCount, 1);
          const sent = setup.world.server.requests.filter((request) =>
            request.path.endsWith("/inbox/read"),
          );
          assert.strictEqual(sent.length, 1);
          assert.deepStrictEqual(JSON.parse(sent[0]?.body ?? "{}"), {
            kind: "mention",
            channelId: setup.general.id,
            messageId: setup.plan.id,
            includeDocs: true,
            includePublicDocLinks: true,
            includeSavedReminders: true,
          });
        }),
      );
    }),
  );

  it.effect("lists a doc comment item and marks it read by its doc and comment", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const docId = inboxUuid(70);
      const commentId = inboxUuid(71);
      setup.inboxRoutes.items = [docCommentItem(commentId, docId), ...setup.inboxRoutes.items];
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          const inbox = yield* Inbox;
          yield* inbox.refresh(ada.id, setup.engine);
          yield* settleALot;
          const listed = yield* inbox.view;
          assert.deepStrictEqual(unreadKeys(listed), [
            `doc_comment:${commentId}`,
            `mention:${setup.plan.id}`,
            `thread:${setup.question.id}`,
          ]);
          assert.strictEqual(listed.workspace?.unreadCount, 3);

          yield* inbox.markItemRead(ada.id, setup.engine, {
            kind: "doc_comment",
            docId,
            commentId,
          });
          const view = yield* inbox.view;
          assert.notInclude(unreadKeys(view), `doc_comment:${commentId}`);
          assert.strictEqual(view.workspace?.unreadCount, 2);
          const sent = setup.world.server.requests.filter((request) =>
            request.path.endsWith("/inbox/read"),
          );
          assert.strictEqual(sent.length, 1);
          assert.deepStrictEqual(JSON.parse(sent[0]?.body ?? "{}"), {
            kind: "doc_comment",
            docId,
            commentId,
            includePublicDocLinks: true,
            includeSavedReminders: true,
          });
        }),
      );
    }),
  );

  it.effect("puts an item back unread when the server refuses, and says so calmly", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.inboxRoutes.failMarks = true;
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          const inbox = yield* Inbox;
          yield* inbox.markItemRead(ada.id, setup.engine, {
            kind: "thread",
            channelId: setup.general.id,
            messageId: setup.question.id,
            lastReplySequence: 12,
          });
          const view = yield* inbox.view;
          assert.strictEqual(unreadKeys(view).length, 2);
          assert.strictEqual(view.workspace?.unreadCount, 2);
          assert.strictEqual(view.workspace?.error, inboxNotices.notMarked);
        }),
      );
    }),
  );

  it.effect("marks everything read, and puts it back when the server refuses", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          const inbox = yield* Inbox;
          setup.inboxRoutes.failMarks = true;
          yield* inbox.markAllRead(ada.id, setup.engine);
          const failed = yield* inbox.view;
          assert.strictEqual(unreadKeys(failed).length, 2);
          assert.strictEqual(failed.workspace?.error, inboxNotices.notMarkedAll);
          assert.isFalse(failed.workspace?.markingAllRead);

          setup.inboxRoutes.failMarks = false;
          yield* inbox.markAllRead(ada.id, setup.engine);
          const done = yield* inbox.view;
          assert.deepStrictEqual(unreadKeys(done), []);
          assert.strictEqual(done.workspace?.unreadCount, 0);
        }),
      );
    }),
  );
});

describe("What arrives live", () => {
  it.effect("lists a saved reminder a moment after it fires, and marks it read", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          const reminder = savedReminderItem(setup.question.id, setup.general.id);
          setup.inboxRoutes.items = [reminder, ...setup.inboxRoutes.items];
          yield* readsAgainAfter(setup, {
            _tag: "SavedItemsChanged",
            dueCount: 1,
            remindedItemId: reminder.savedItemId,
          });
          const inbox = yield* Inbox;
          const view = yield* waitForInbox((each) => each.workspace?.unreadCount === 3);
          assert.strictEqual(shownKeys(view)[0], reminder.itemKey);
          yield* inbox.markItemRead(ada.id, setup.engine, {
            kind: "saved_reminder",
            channelId: setup.general.id,
            messageId: setup.question.id,
          });
          const read = yield* inbox.view;
          assert.notInclude(unreadKeys(read), reminder.itemKey);
          assert.strictEqual(read.workspace?.unreadCount, 2);
        }),
      );
    }),
  );

  it.effect("reads the Inbox again a moment after a mention by someone else", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          const mention = setup.messageRoutes.post(setup.general, grace, "@Ada look");
          setup.inboxRoutes.items = [
            mentionItem(mention.id, setup.general.id),
            ...setup.inboxRoutes.items,
          ];
          yield* readsAgainAfter(setup, {
            _tag: "ChannelMessage",
            channelId: setup.general.id,
            sequence: mention.sequence,
            authorUserId: grace.id,
            inMainList: true,
            mentions: { userIds: [ada.id], channel: false, here: false },
          });
          const view = yield* waitForInbox((current) => shownKeys(current).length === 4);
          assert.strictEqual(view.workspace?.unreadCount, 3);
        }),
      );
    }),
  );

  it.effect("reads it again for a reply sent to the channel too, which names nobody", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          const shared = setup.messageRoutes.reply(setup.question, grace, "Also here", {
            alsoInChannel: true,
          });
          // A broadcast reply arrives with `inMainList: true` and `isReply: true`.
          yield* readsAgainAfter(setup, {
            _tag: "ChannelMessage",
            channelId: setup.general.id,
            sequence: shared.sequence,
            authorUserId: grace.id,
            inMainList: true,
            isReply: true,
          });
        }),
      );
    }),
  );

  it.effect("reads it again for a reaction, a mark elsewhere, and a mute", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          yield* readsAgainAfter(setup, {
            _tag: "MessageReacted",
            channelId: setup.general.id,
            messageId: setup.plan.id,
            sequence: setup.plan.sequence,
            emoji: "🎉",
            reactorUserId: grace.id,
            change: 1,
          });
          yield* readsAgainAfter(setup, { _tag: "InboxChanged" });
          yield* readsAgainAfter(setup, {
            _tag: "ChannelNotifyChanged",
            channelId: setup.general.id,
            setting: "nothing",
          });
        }),
      );
    }),
  );

  it.effect("reads it again when a doc changes, or the comments of a doc an item is on", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const docId = inboxUuid(72);
      setup.inboxRoutes.items = [docCommentItem(inboxUuid(73), docId), ...setup.inboxRoutes.items];
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          // A doc deleted, unshared, or Ada's role on it now `view`.
          yield* readsAgainAfter(setup, { _tag: "DocsChanged" });
          yield* readsAgainAfter(setup, { _tag: "DocCommentsChanged", docId });
          // Comments of a doc no item is on change nothing here.
          const queries = setup.inboxRoutes.listQueries.length;
          roomSays(setup, { _tag: "DocCommentsChanged", docId: inboxUuid(74) });
          yield* settleALot;
          yield* TestClock.adjust("500 millis");
          yield* settleALot;
          assert.strictEqual(setup.inboxRoutes.listQueries.length, queries);
        }),
      );
    }),
  );

  it.effect("does not read it again for what cannot change it", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          // Connecting caught up, which reads the Inbox again a moment later.
          yield* TestClock.adjust("500 millis");
          yield* settleALot;
          const queries = setup.inboxRoutes.listQueries.length;
          roomSays(setup, {
            _tag: "MessagesChanged",
            channelId: inboxUuid(77),
            change: 1,
            reactionOnly: true,
          });
          roomSays(setup, { _tag: "CustomEmojiChanged" });
          yield* settleALot;
          yield* TestClock.adjust("500 millis");
          yield* settleALot;
          assert.strictEqual(setup.inboxRoutes.listQueries.length, queries);
        }),
      );
    }),
  );
});

describe("Opening an item", () => {
  it.effect("opens a thread item's thread, and a mention's list alone, revealing nothing", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          const inbox = yield* Inbox;
          yield* inbox.openItem(setup.key, {
            parentMessageId: setup.question.id,
            messageId: null,
          });
          yield* waitForMessages(
            (view) => view.channel?.thread?.parentMessageId === setup.question.id,
          );

          yield* inbox.openItem(setup.key, { parentMessageId: null, messageId: setup.plan.id });
          const view = yield* waitForMessages((current) => current.channel?.thread === null);
          assert.strictEqual(view.channel?.channelId, setup.general.id);
          // The window brings the mention into view beside its list: a reveal
          // here would be a notification's, which leaves the Inbox.
          assert.isUndefined(view.channel?.reveal);
        }),
      );
    }),
  );

  it.effect("says so calmly when the item's channel cannot be shown", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          yield* (yield* Inbox).openItem(
            { ...setup.key, channelId: inboxUuid(404) },
            { parentMessageId: null, messageId: null },
          );
          const view = yield* waitForMessages(
            (current) => current.notice === inboxNotices.itemNotOpened,
          );
          assert.strictEqual(view.channel?.channelId, setup.general.id);
        }),
      );
    }),
  );

  it.effect("pages back through the main list until an older mention is loaded", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      // "A plan" is now two pages before the newest.
      setup.messageRoutes.postMany(setup.general, grace, 120);
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          const messages = yield* Messages;
          const before = mainListReads(setup);
          assert.notInclude(shownIds(yield* messages.view), setup.plan.id);
          yield* (yield* Inbox).openItem(setup.key, {
            parentMessageId: null,
            messageId: setup.plan.id,
          });
          yield* waitForMessages((view) => shownIds(view).includes(setup.plan.id));
          assert.strictEqual(mainListReads(setup) - before, 2);
        }),
      );
    }),
  );

  it.effect("stops paging back once another item is picked", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.messageRoutes.postMany(setup.general, grace, 120);
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          const inbox = yield* Inbox;
          const messages = yield* Messages;
          const before = mainListReads(setup);
          const firstPage = holdRequests(
            setup.world,
            channelMessagesPath(setup.engine, setup.general.id),
            { count: 1 },
          );
          yield* inbox.openItem(setup.key, { parentMessageId: null, messageId: setup.plan.id });
          yield* waitUntil("an older page asked for", () => firstPage.held() === 1);
          yield* inbox.openItem(setup.key, { parentMessageId: setup.question.id, messageId: null });
          firstPage.release();
          yield* waitForMessages((current) => current.channel?.olderStatus !== "loading");
          yield* settleALot;
          const view = yield* messages.view;
          assert.strictEqual(view.channel?.thread?.parentMessageId, setup.question.id);
          assert.notInclude(shownIds(view), setup.plan.id);
          // The page out when the other pick came, and no more.
          assert.strictEqual(mainListReads(setup) - before, 1);
          // Interrupting mid-fetch never strands `olderStatus`: a subsequent loadOlder works.
          yield* messages.loadOlder(
            setup.key.accountId,
            setup.key.workspaceId,
            setup.key.channelId,
          );
          assert.strictEqual(mainListReads(setup) - before, 2);
        }),
      );
    }),
  );

  it.effect("pages back through a thread until an older reply is loaded", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const early = setup.messageRoutes.reply(setup.question, grace, "@Ada early on");
      setup.messageRoutes.replyMany(setup.question, grace, 120);
      yield* run(
        setup.world,
        setup.liveWorld,
        Effect.gen(function* () {
          yield* (yield* Inbox).openItem(setup.key, {
            parentMessageId: setup.question.id,
            messageId: early.id,
          });
          const view = yield* waitForMessages(
            (current) =>
              current.channel?.thread?.parentMessageId === setup.question.id &&
              (current.channel.thread.replies.some((reply) => reply.id === early.id) ?? false),
          );
          assert.include(view.channel?.thread?.replies.map((reply) => reply.id) ?? [], early.id);
        }),
      );
    }),
  );
});
