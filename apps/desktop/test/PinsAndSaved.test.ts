import { assert, describe, it } from "@effect/vitest";
import { type LiveNotice, pinLimitRefusal, type SavedItemsView } from "@zeke/shared";
import { DateTime, Effect, Layer, Random } from "effect";
import { TestClock } from "effect/testing";
import { afterEach } from "vitest";
import type { PinsChange } from "../src/pinsIpc.ts";
import type { Accounts } from "../src/main/accounts/Accounts.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import { Channels } from "../src/main/channels/Channels.ts";
import { Inbox, InboxListener } from "../src/main/inbox/Inbox.ts";
import type { Live } from "../src/main/live/Live.ts";
import type { Members } from "../src/main/members/Members.ts";
import { Messages } from "../src/main/messages/Messages.ts";
import type { NotificationSettings } from "../src/main/notificationSettings/NotificationSettings.ts";
import { Pins, PinsListener } from "../src/main/pins/Pins.ts";
import { makePinsIpcHandlers } from "../src/main/pins/pinsIpc.ts";
import { SavedItems, SavedItemsListener } from "../src/main/savedItems/SavedItems.ts";
import { makeSavedItemsIpcHandlers } from "../src/main/savedItems/savedItemsIpc.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import type { Unread } from "../src/main/unread/Unread.ts";
import type { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import { IpcChannel } from "../src/ipc.ts";
import {
  ada,
  grace,
  makeWorld,
  scheme,
  sealForTest,
  settle,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import { makeCacheFolder, removeCacheFolders } from "./cacheFakes.ts";
import { installChannelRoutes, makeChannelsWorld, waitForChannels } from "./channelsFakes.ts";
import { mentionItem, savedReminderItem } from "./inboxFakes.ts";
import { installInboxRoutes } from "./inboxRoutes.ts";
import { type LiveWorld, liveLayer, makeLiveWorld, waitForLive, waitUntil } from "./liveFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import { installMessageRoutes, makeMessagesWorld, waitForMessages } from "./messagesFakes.ts";
import { installPinsAndSavedRoutes, savedItem } from "./pinsAndSavedRoutes.ts";
import { makeWorkspacesWorld, serverAddressOf, waitForWorkspaces } from "./workspacesFakes.ts";

/**
 * Pins and saved messages in the main process (`Pins.ts`,
 * `SavedItems.ts`), over the fake server and the fake room: reading a
 * channel's pins, a pin showing at once on its row and in the channel's
 * count, a refusal said in plain words, the room's `PinsChanged`; the
 * saved list loading by itself with its counts, its tabs, saving and
 * unsaving a message shown on its row, the room's `SavedItemsChanged`
 * moving the due count at once, and a reminder's notification.
 */

type Services =
  | Pins
  | SavedItems
  | Inbox
  | Unread
  | Live
  | Messages
  | Channels
  | Members
  | Workspaces
  | Accounts
  | NotificationSettings;

const savedId = (index: number) => `${String(index).padStart(8, "0")}-aaaa-4000-8000-000000000000`;

const adaWorld = () => {
  const world = makeWorld({ cache: Cache.layer({ folder: makeCacheFolder() }) });
  installMemberRoutes(world.server);
  const routes = installChannelRoutes(world.server);
  const messageRoutes = installMessageRoutes(world.server, routes);
  const pinsAndSaved = installPinsAndSavedRoutes(world.server);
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
  const plan = messageRoutes.post(general, grace, "Please read the plan");
  const key = { accountId: ada.id, workspaceId: engine, channelId: general.id };
  return {
    world,
    liveWorld,
    routes,
    messageRoutes,
    pinsAndSaved,
    inboxRoutes,
    engine,
    general,
    plan,
    key,
  };
};

type AdaWorld = ReturnType<typeof adaWorld>;

const middleRandom: Random.Random = { nextDoubleUnsafe: () => 0.5, nextIntUnsafe: () => 0 };

const run = <A, E>(
  world: TestWorld,
  liveWorld: LiveWorld,
  use: (heard: {
    readonly savedViews: Array<SavedItemsView>;
    readonly pinChanges: Array<PinsChange>;
  }) => Effect.Effect<A, E, Services>,
) => {
  const savedViews: Array<SavedItemsView> = [];
  const pinChanges: Array<PinsChange> = [];
  const server = ServerApi.layer({
    serverAddress: serverAddressOf(),
    scheme,
    fetch: world.server.fetch,
  });
  const listeners = Layer.mergeAll(
    Layer.succeed(
      SavedItemsListener,
      SavedItemsListener.of({ changed: (view) => Effect.sync(() => savedViews.push(view)) }),
    ),
    Layer.succeed(
      PinsListener,
      PinsListener.of({ changed: (change) => Effect.sync(() => pinChanges.push(change)) }),
    ),
    Layer.succeed(InboxListener, InboxListener.of({ changed: () => Effect.void })),
  );
  return Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status === "signed-in"));
    yield* waitForWorkspaces((view) =>
      view.accounts.every((account) => account.status !== "loading"),
    );
    yield* waitForChannels((view) => view.workspace?.status === "loaded");
    yield* waitForMessages((view) => view.channel?.status === "loaded");
    yield* waitUntil("the connection open", () => liveWorld.room.openSockets().length > 0);
    yield* waitForLive((view) => view.workspace?.connection === "connected");
    yield* waitForSaved((view) => view.workspace?.loadStatus === "loaded");
    return yield* use({ savedViews, pinChanges });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(Pins.layer, SavedItems.layer).pipe(
        Layer.provideMerge(Inbox.layer),
        Layer.provide([server, listeners]),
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

const waitForSaved = (done: (view: SavedItemsView) => boolean) =>
  Effect.gen(function* () {
    const saved = yield* SavedItems;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = yield* saved.view;
      if (done(view)) return view;
      yield* settle;
    }
    return yield* Effect.die(new Error("The saved messages never got there"));
  });

const settleALot = Effect.gen(function* () {
  for (let index = 0; index < 20; index += 1) yield* settle;
});

const roomSays = (setup: AdaWorld, notice: LiveNotice) => {
  for (const socket of setup.liveWorld.room.openSockets(setup.engine)) socket.notify(notice);
};

/** The message `id` of the main list, as the window gets it. */
const shownMessage = (id: string) =>
  Effect.gen(function* () {
    const view = yield* (yield* Messages).view;
    return view.channel?.messages.find((message) => message.id === id);
  });

/** The channel `id` of the list, as the window gets it. */
const shownChannel = (id: string) =>
  Effect.gen(function* () {
    const view = yield* (yield* Channels).view;
    return view.workspace?.channels.find((channel) => channel.id === id);
  });

afterEach(removeCacheFolders);

describe("Pins", () => {
  it.effect("reads a channel's pins through the window's call, encoded for IPC", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.pinsAndSaved.pinnedCount = 1;
      setup.pinsAndSaved.pins = [
        {
          id: setup.plan.id,
          channelId: setup.general.id,
          sequence: 1,
          position: 1,
          parentMessageId: null,
          text: "Please read the plan",
          mentions: null,
          author: { _tag: "Person", userId: grace.id, name: "Grace", image: null },
          slackAuthor: null,
          createdAt: "2026-12-19T09:00:00.000Z",
          editedAt: null,
          replyCount: 0,
          files: [],
          docShared: null,
          pinnedByUserId: ada.id,
          pinnedByName: "Ada",
          pinnedAt: "2026-12-20T09:00:00.000Z",
          isSaved: false,
        },
      ];
      yield* run(setup.world, setup.liveWorld, () =>
        Effect.gen(function* () {
          const handlers = yield* makePinsIpcHandlers;
          const answer = yield* handlers[IpcChannel.listChannelPins]({ ...setup.key });
          assert.strictEqual(answer.status, "loaded");
          if (answer.status !== "loaded") return;
          assert.strictEqual(answer.list.totalCount, 1);
          assert.strictEqual(answer.list.items[0]?.pinnedByName, "Ada");
          const refused = yield* handlers[IpcChannel.listChannelPins]({ accountId: ada.id });
          assert.strictEqual(refused.status, "error");
        }),
      );
    }),
  );

  it.effect("shows a pin at once on its row and in the channel's count, and tells the window", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup.world, setup.liveWorld, ({ pinChanges }) =>
        Effect.gen(function* () {
          const pins = yield* Pins;
          const answer = yield* pins.pin(setup.key, setup.plan.id);
          assert.deepStrictEqual(answer, { ok: true, pinnedCount: 1 });
          const message = yield* shownMessage(setup.plan.id);
          assert.deepStrictEqual(message?.pinned, {
            pinnedByName: "Ada",
            pinnedAt: "2026-12-21T10:00:00.000Z",
          });
          assert.strictEqual((yield* shownChannel(setup.general.id))?.pinnedCount, 1);
          assert.deepStrictEqual(pinChanges.at(-1), { ...setup.key, pinnedCount: 1 });

          const unpinned = yield* pins.unpin(setup.key, setup.plan.id);
          assert.deepStrictEqual(unpinned, { ok: true, pinnedCount: 0 });
          assert.isUndefined((yield* shownMessage(setup.plan.id))?.pinned);
          assert.strictEqual((yield* shownChannel(setup.general.id))?.pinnedCount, 0);
        }),
      );
    }),
  );

  it.effect("says why a pin did not take, over the messages too", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.pinsAndSaved.pinLimit = true;
      yield* run(setup.world, setup.liveWorld, () =>
        Effect.gen(function* () {
          const answer = yield* (yield* Pins).pin(setup.key, setup.plan.id);
          assert.deepStrictEqual(answer, { ok: false, message: pinLimitRefusal });
          assert.strictEqual((yield* (yield* Messages).view).notice, pinLimitRefusal);
          assert.isUndefined((yield* shownMessage(setup.plan.id))?.pinned);
        }),
      );
    }),
  );

  it.effect("follows the room's PinsChanged: the channel's count, and the window", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup.world, setup.liveWorld, ({ pinChanges }) =>
        Effect.gen(function* () {
          roomSays(setup, { _tag: "PinsChanged", channelId: setup.general.id, pinnedCount: 3 });
          yield* waitUntil("the count heard", () => pinChanges.length > 0);
          yield* settleALot;
          assert.strictEqual((yield* shownChannel(setup.general.id))?.pinnedCount, 3);
          assert.deepStrictEqual(pinChanges.at(-1), { ...setup.key, pinnedCount: 3 });
        }),
      );
    }),
  );
});

describe("Saved messages", () => {
  it.effect("loads by itself for the selected workspace, with its counts, and its tabs ask", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.pinsAndSaved.saved = [
        savedItem(savedId(1), setup.plan.id, setup.general.id, {
          remindAt: "2026-12-20T08:00:00.000Z",
          isDue: true,
        }),
        savedItem(savedId(2), setup.plan.id, setup.general.id, { status: "archived" }),
      ];
      setup.pinsAndSaved.dueCount = 1;
      yield* run(setup.world, setup.liveWorld, () =>
        Effect.gen(function* () {
          const saved = yield* SavedItems;
          const first = yield* saved.view;
          assert.deepStrictEqual(
            first.workspace?.items.map((item) => item.id),
            [savedId(1)],
          );
          assert.deepStrictEqual(first.workspace?.counts, {
            inProgress: 1,
            archived: 1,
            completed: 0,
            due: 1,
          });
          yield* saved.setStatus(ada.id, setup.engine, "archived");
          const archived = yield* waitForSaved((view) => view.workspace?.status === "archived");
          assert.deepStrictEqual(
            archived.workspace?.items.map((item) => item.id),
            [savedId(2)],
          );
          assert.strictEqual(setup.pinsAndSaved.listQueries.at(-1)?.get("status"), "archived");
          yield* saved.setRemindersOnly(ada.id, setup.engine, true);
          assert.strictEqual(setup.pinsAndSaved.listQueries.at(-1)?.get("remindersOnly"), "1");
        }),
      );
    }),
  );

  it.effect("saves and unsaves a message, shown on its row at once", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup.world, setup.liveWorld, () =>
        Effect.gen(function* () {
          const handlers = yield* makeSavedItemsIpcHandlers;
          const futureRemindAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
          const saved = yield* handlers[IpcChannel.saveMessage]({
            ...setup.key,
            messageId: setup.plan.id,
            remindAt: futureRemindAt,
          });
          assert.deepStrictEqual(saved, { ok: true });
          assert.isTrue((yield* shownMessage(setup.plan.id))?.isSaved);
          const sent = setup.world.server.requests.findLast((request) =>
            request.path.endsWith("/save"),
          );
          assert.strictEqual(sent?.method, "PUT");
          assert.include(sent?.body ?? "", futureRemindAt);

          const unsaved = yield* handlers[IpcChannel.unsaveMessage]({
            ...setup.key,
            messageId: setup.plan.id,
          });
          assert.deepStrictEqual(unsaved, { ok: true });
          assert.isUndefined((yield* shownMessage(setup.plan.id))?.isSaved);

          const bad = yield* handlers[IpcChannel.saveMessage]({
            ...setup.key,
            messageId: setup.plan.id,
            remindAt: "tomorrow",
          });
          assert.isFalse(bad.ok);
        }),
      );
    }),
  );

  it.effect("completes, archives and reminds a saved item from the window", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.pinsAndSaved.saved = [savedItem(savedId(1), setup.plan.id, setup.general.id)];
      yield* run(setup.world, setup.liveWorld, () =>
        Effect.gen(function* () {
          const handlers = yield* makeSavedItemsIpcHandlers;
          const completed = yield* handlers[IpcChannel.updateSavedItem]({
            accountId: ada.id,
            workspaceId: setup.engine,
            savedItemId: savedId(1),
            update: { status: "completed" },
          });
          assert.isTrue(completed.ok && completed.item.status === "completed");
          const view = yield* (yield* SavedItems).view;
          // It leaves In progress at once, and the counts move with it.
          assert.deepStrictEqual(view.workspace?.items, []);
          assert.strictEqual(view.workspace?.counts.completed, 1);
          const empty = yield* handlers[IpcChannel.updateSavedItem]({
            accountId: ada.id,
            workspaceId: setup.engine,
            savedItemId: savedId(1),
            update: {},
          });
          assert.isFalse(empty.ok);
          const gone = yield* handlers[IpcChannel.deleteSavedItem]({
            accountId: ada.id,
            workspaceId: setup.engine,
            savedItemId: savedId(9),
          });
          assert.deepStrictEqual(gone, { ok: true });
        }),
      );
    }),
  );

  it.effect(
    "takes a reminder completed, snoozed or gone out of the Inbox, even if it can't be read again",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const reminder = (index: number) =>
          savedReminderItem(savedId(index), setup.general.id, { savedItemId: savedId(index) });
        const mention = mentionItem(setup.plan.id, setup.general.id);
        setup.inboxRoutes.items = [reminder(1), reminder(2), reminder(3), reminder(4), mention];
        const fired = {
          remindAt: "2026-12-07T10:00:00.000Z",
          remindedAt: "2026-12-07T10:00:30.000Z",
        };
        setup.pinsAndSaved.saved = [1, 2, 4].map((index) =>
          savedItem(savedId(index), savedId(index), setup.general.id, fired),
        );
        yield* run(setup.world, setup.liveWorld, () =>
          Effect.gen(function* () {
            const inbox = yield* Inbox;
            const saved = yield* SavedItems;
            yield* waitUntil("the Inbox loaded", () => setup.inboxRoutes.listQueries.length > 0);
            yield* settleALot;
            const shown = Effect.map(inbox.view, (view) => ({
              keys: view.workspace?.items.map((item) => item.itemKey),
              unread: view.workspace?.unreadCount,
            }));
            assert.strictEqual((yield* shown).unread, 5);
            setup.inboxRoutes.fail = true;
            const update = (index: number, change: Parameters<typeof saved.updateItem>[3]) =>
              saved.updateItem(ada.id, setup.engine, savedId(index), change);
            assert.isTrue((yield* update(1, { status: "completed" })).ok);
            assert.strictEqual((yield* shown).unread, 4);
            // Not in the person's list any more, as removed on another computer.
            assert.isFalse((yield* update(3, { status: "completed" })).ok);
            assert.strictEqual((yield* shown).unread, 3);
            assert.isTrue((yield* update(2, { remindAt: null })).ok);
            assert.strictEqual((yield* shown).unread, 2);
            // A change that leaves the reminder as it fired leaves its item.
            assert.isTrue((yield* update(4, { status: "in_progress" })).ok);
            yield* TestClock.adjust("500 millis");
            yield* settleALot;
            assert.deepStrictEqual(yield* shown, {
              keys: [reminder(4).itemKey, mention.itemKey],
              unread: 2,
            });
          }),
        );
      }),
  );

  it.effect("takes the reminder of a message removed, unsaved or saved anew out of the Inbox", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const reminder = (index: number) =>
        savedReminderItem(savedId(index), setup.general.id, { savedItemId: savedId(index) });
      setup.inboxRoutes.items = [reminder(1), reminder(2), reminder(3), reminder(4)];
      // The third is saved no more on the server; this computer has not heard.
      setup.pinsAndSaved.saved = [1, 2, 4].map((index) =>
        savedItem(savedId(index), savedId(index), setup.general.id, {
          remindAt: "2026-12-07T10:00:00.000Z",
          remindedAt: "2026-12-07T10:00:30.000Z",
        }),
      );
      yield* run(setup.world, setup.liveWorld, () =>
        Effect.gen(function* () {
          const inbox = yield* Inbox;
          const saved = yield* SavedItems;
          yield* waitUntil("the Inbox loaded", () => setup.inboxRoutes.listQueries.length > 0);
          yield* settleALot;
          const unread = Effect.map(inbox.view, (view) => view.workspace?.unreadCount);
          assert.strictEqual(yield* unread, 4);
          // Nothing else tells the Inbox: it can't be read, and no notice comes.
          setup.inboxRoutes.fail = true;
          yield* saved.deleteItem(ada.id, setup.engine, savedId(1));
          assert.strictEqual(yield* unread, 3);
          yield* saved.unsaveMessage(setup.key, savedId(2));
          assert.strictEqual(yield* unread, 2);
          yield* saved.unsaveMessage(setup.key, savedId(3));
          assert.strictEqual(yield* unread, 1);
          const later = DateTime.makeUnsafe("2026-12-09T10:00:00.000Z");
          yield* saved.saveMessage(setup.key, savedId(4), later);
          assert.strictEqual(yield* unread, 0);
          assert.deepStrictEqual((yield* inbox.view).workspace?.items, []);
        }),
      );
    }),
  );

  it.effect("opens an item's thread, and a doc's card in its channel's list alone", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup.world, setup.liveWorld, () =>
        Effect.gen(function* () {
          const handlers = yield* makeSavedItemsIpcHandlers;
          const messages = yield* Messages;
          const { channelId, ...workspace } = setup.key;
          const threadOnScreen = Effect.map(
            messages.view,
            (view) => view.channel?.thread?.parentMessageId ?? null,
          );
          const open = (parentMessageId: string | null, messageId: string | null) =>
            handlers[IpcChannel.openSavedItem]({
              ...workspace,
              target: { channelId, parentMessageId, messageId },
            });
          yield* open(setup.plan.id, null);
          assert.strictEqual(yield* threadOnScreen, setup.plan.id);
          yield* open(null, setup.plan.id);
          assert.isNull(yield* threadOnScreen);
        }),
      );
    }),
  );

  it.effect("finds an item another device put on another tab, as it is now", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.pinsAndSaved.saved = [
        savedItem(savedId(1), setup.plan.id, setup.general.id, { status: "archived" }),
      ];
      yield* run(setup.world, setup.liveWorld, () =>
        Effect.gen(function* () {
          const handlers = yield* makeSavedItemsIpcHandlers;
          const at = { accountId: ada.id, workspaceId: setup.engine };
          const find = (savedItemId: unknown) =>
            handlers[IpcChannel.findSavedItem]({ ...at, savedItemId });
          assert.strictEqual((yield* find(savedId(1)))?.status, "archived");
          assert.isNull(yield* find(savedId(9)));
          assert.isNull(yield* find(7));
          // The server refuses: no answer rather than a wrong one.
          setup.world.server.sessions.clear();
          assert.isNull(yield* find(savedId(1)));
        }),
      );
    }),
  );

  it.effect("finds an item in progress behind more reminders than one page holds", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      // In the server's order: every reminder, then the ones without.
      setup.pinsAndSaved.saved = Array.from({ length: 160 }, (_, index) =>
        savedItem(savedId(index), savedId(index), setup.general.id, {
          remindAt: index < 60 ? "2026-12-30T10:00:00.000Z" : null,
        }),
      );
      yield* run(setup.world, setup.liveWorld, () =>
        Effect.gen(function* () {
          const saved = yield* SavedItems;
          const find = (index: number) =>
            saved
              .findItem(ada.id, setup.engine, savedId(index))
              .pipe(Effect.map((item) => item?.id));
          assert.strictEqual(yield* find(60), savedId(60));
          // One gone is not looked for among all without a reminder.
          const before = setup.pinsAndSaved.listQueries.length;
          assert.isUndefined(yield* find(200));
          assert.strictEqual(setup.pinsAndSaved.listQueries.length - before, 4);
        }),
      );
    }),
  );

  it.effect("reads again when a message was deleted or a channel lost, not for ordinary news", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.pinsAndSaved.saved = [savedItem(savedId(1), setup.plan.id, setup.general.id)];
      yield* run(setup.world, setup.liveWorld, () =>
        Effect.gen(function* () {
          const reads = () => setup.pinsAndSaved.listQueries.length;
          const hear = (notice: LiveNotice) =>
            Effect.gen(function* () {
              const before = reads();
              roomSays(setup, notice);
              yield* settleALot;
              yield* TestClock.adjust("500 millis");
              yield* settleALot;
              return reads() - before;
            });
          const channelId = setup.general.id;
          // The read of the catch-up, once the connection opened, comes first.
          yield* TestClock.adjust("500 millis");
          yield* settleALot;
          assert.strictEqual(
            yield* hear({ _tag: "MessagesChanged", channelId, change: 90, reactionOnly: true }),
            0,
          );
          assert.strictEqual(
            yield* hear({ _tag: "MessagesChanged", channelId, change: 91, copied: true }),
            0,
          );
          // Someone deleted the message saved: a plain reply's delete says no more than this.
          setup.pinsAndSaved.saved = [];
          assert.strictEqual(yield* hear({ _tag: "MessagesChanged", channelId, change: 92 }), 1);
          const view = yield* waitForSaved((next) => next.workspace?.counts.inProgress === 0);
          assert.deepStrictEqual(view.workspace?.items, []);
          // With nothing saved, an edit takes nothing away; a channel list may bring some back.
          assert.strictEqual(yield* hear({ _tag: "MessagesChanged", channelId, change: 93 }), 0);
          assert.strictEqual(yield* hear({ _tag: "ChannelsChanged" }), 1);
        }),
      );
    }),
  );

  it.effect("shows the room's due count at once, then reads the list again", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup.world, setup.liveWorld, () =>
        Effect.gen(function* () {
          const queries = setup.pinsAndSaved.listQueries.length;
          roomSays(setup, { _tag: "SavedItemsChanged", dueCount: 4, remindedItemId: null });
          const view = yield* waitForSaved((next) => next.workspace?.counts.due === 4);
          assert.strictEqual(view.workspace?.counts.due, 4);
          yield* TestClock.adjust("500 millis");
          yield* waitUntil(
            "the list read again",
            () => setup.pinsAndSaved.listQueries.length > queries,
          );
        }),
      );
    }),
  );

  it.effect("shows a reminder's notification, which names its place and message", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.pinsAndSaved.saved = [
        savedItem(savedId(1), setup.plan.id, setup.general.id, {
          remindAt: "2026-12-20T08:00:00.000Z",
          isDue: true,
        }),
      ];
      yield* run(setup.world, setup.liveWorld, () =>
        Effect.gen(function* () {
          yield* waitUntil("the settings loaded", () =>
            setup.world.server.requests.some((request) =>
              request.path.includes("notification-settings"),
            ),
          );
          yield* settleALot;
          const before = setup.liveWorld.notifier.shown.length;
          roomSays(setup, {
            _tag: "SavedItemsChanged",
            dueCount: 1,
            remindedItemId: savedId(1),
          });
          yield* waitUntil(
            "the reminder shown",
            () => setup.liveWorld.notifier.shown.length > before,
          );
          const shown = setup.liveWorld.notifier.shown.at(-1);
          assert.strictEqual(shown?.title, "Reminder · # general");
          assert.include(shown?.body ?? "", "Please read the plan");
          assert.strictEqual(shown?.id, `saved-reminder:${savedId(1)}`);

          // A duplicate room notice for the same fired reminder does not re-notify.
          const afterFirst = setup.liveWorld.notifier.shown.length;
          roomSays(setup, {
            _tag: "SavedItemsChanged",
            dueCount: 1,
            remindedItemId: savedId(1),
          });
          yield* settleALot;
          assert.strictEqual(setup.liveWorld.notifier.shown.length, afterFirst);

          // A snoozed (not due) item never notifies even if a stale room notice names it.
          setup.pinsAndSaved.saved = [
            savedItem(savedId(2), setup.plan.id, setup.general.id, {
              remindAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
              isDue: false,
            }),
          ];
          roomSays(setup, {
            _tag: "SavedItemsChanged",
            dueCount: 0,
            remindedItemId: savedId(2),
          });
          yield* settleALot;
          assert.strictEqual(setup.liveWorld.notifier.shown.length, afterFirst);

          // A newly due reminder past the first 50 overdue items still notifies by following nextCursor.
          const overdue = Array.from({ length: 55 }, (_, index) =>
            savedItem(savedId(index + 10), setup.plan.id, setup.general.id, {
              remindAt: "2026-12-20T08:00:00.000Z",
              remindedAt: "2026-12-20T08:00:00.000Z",
              isDue: true,
            }),
          );
          setup.pinsAndSaved.saved = overdue;
          const lateId = savedId(64);
          roomSays(setup, {
            _tag: "SavedItemsChanged",
            dueCount: 55,
            remindedItemId: lateId,
          });
          yield* waitUntil(
            "the reminder on page 2 shown",
            () => setup.liveWorld.notifier.shown.length > afterFirst,
          );
          assert.strictEqual(setup.liveWorld.notifier.shown.at(-1)?.id, `saved-reminder:${lateId}`);
        }),
      );
    }),
  );
});
