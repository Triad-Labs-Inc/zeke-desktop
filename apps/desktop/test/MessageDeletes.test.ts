import { assert, describe, it } from "@effect/vitest";
import { deleteAsOf, messageChangesMaxLimit, type MessagesViewEncoded } from "@zeke/shared";
import { Effect, Fiber, Logger, Random } from "effect";
import { TestClock } from "effect/testing";
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { afterEach } from "vitest";
import { Accounts } from "../src/main/accounts/Accounts.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import { cacheFileName } from "../src/main/cache/cacheFiles.ts";
import { Channels } from "../src/main/channels/Channels.ts";
import type { Live } from "../src/main/live/Live.ts";
import type { Members } from "../src/main/members/Members.ts";
import {
  cachedPassDelayMillis,
  cachedPassSpacingMillis,
  maxCachedChannelsPerPass,
  maxChangeCatchUpPages,
} from "../src/main/messages/changeCatchUp.ts";
import { Messages } from "../src/main/messages/Messages.ts";
import type { Unread } from "../src/main/unread/Unread.ts";
import type { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  contentsOf,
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
 * Deleting a message in the main process (`messageDeletes.ts`, and the
 * change path of `changeCatchUp.ts`), with the fake server, the fake room
 * standing in for Grace and for Ada's other computer, and a real local
 * cache: a delete shows deleting with the row still there, needs a
 * connection, waits behind an edit out, its own notice costs nothing
 * before or after its answer, another computer's delete is caught up by
 * change, the row and its text leave the cache file, and a deleted parent
 * with replies stays as a tombstone.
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

/** Every line logged, to check none holds a message's text or an id. */
const logged: Array<string> = [];
const captureLogs = Logger.layer([
  Logger.make((options) => {
    logged.push(JSON.stringify(Logger.formatStructured.log(options)));
  }),
]);

/**
 * Holds the answer to the next request to `heldPath`, read when it
 * arrives (so it is as stale as a slow answer), until `release`.
 */
const holdReadAnswer = (world: TestWorld, heldPath: string) => {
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

/** Lets the longest random wait before a pass of saved channels go by, and its pass run. */
const waitOutPassDelay = Effect.gen(function* () {
  yield* TestClock.adjust(`${cachedPassDelayMillis.max} millis`);
  yield* settleALot;
});

/** The room tells Ada's app that messages of `channelId` changed, up to `change`. */
const tellChanged = (setup: AdaWorld, channelId: string, change: number, countsChanged = false) => {
  for (const socket of setup.room.openSockets(setup.engine)) {
    socket.notify({
      _tag: "MessagesChanged",
      channelId,
      change,
      ...(countsChanged ? { countsChanged } : {}),
    });
  }
};

/** The catch-ups of changes Ada's app asked for, as their queries. */
const changeReads = (world: TestWorld) =>
  world.server.requests
    .filter((request) => request.method === "GET" && request.path.includes("changedAfter="))
    .map((request) => request.path.slice(request.path.indexOf("?")));

/** The reads of what came after a position Ada's app asked for. */
const afterReads = (world: TestWorld) =>
  world.server.requests.filter(
    (request) => request.method === "GET" && request.path.includes("afterPosition="),
  );

/** The deletes Ada's app sent, as their paths, each asking its answer by position. */
const deletesSent = (world: TestWorld) =>
  world.server.requests
    .filter((request) => request.method === "DELETE" && request.path.includes("/messages/"))
    .map((request) => request.path);

/** How many times Ada's app asked the Engine's latest sequences (and counts). */
const sequenceReads = (setup: AdaWorld) =>
  setup.world.server.requests.filter(
    (request) =>
      request.method === "GET" &&
      request.path.split("?")[0]?.endsWith(`/${setup.engine}/channel-sequences`),
  ).length;

const pathOf = (setup: AdaWorld, message: FakeMessage) =>
  `/api/workspaces/${setup.engine}/channels/${message.channelId}/messages/${message.id}`;

const deleteMessage = (setup: AdaWorld, message: FakeMessage) =>
  Effect.gen(function* () {
    const messages = yield* Messages;
    yield* messages.deleteMessage(ada.id, setup.engine, message.channelId, message.id);
    return yield* messages.view;
  });

const rowOf = (view: MessagesViewEncoded, message: FakeMessage) =>
  view.channel?.messages.find((candidate) => candidate.id === message.id);

/** How the window offers to delete `message`'s row (`deleteAsOf`), `undefined` with no row. */
const deleteAsOfRow = (view: MessagesViewEncoded, message: FakeMessage) => {
  const row = rowOf(view, message);
  return row === undefined ? undefined : deleteAsOf(row, view.channel?.moderates ?? false);
};

/** Shows channel `channelId` of the Engine, and waits until its messages loaded. */
const showChannel = (setup: AdaWorld, channelId: string) =>
  Effect.gen(function* () {
    yield* (yield* Channels).select(ada.id, setup.engine, channelId);
    return yield* waitForMessages(
      (current) => current.channel?.channelId === channelId && current.channel.status === "loaded",
    );
  });

/** The texts of every message row of Ada's cache file, and whether its log holds `text`. */
const cacheFileHolds = (setup: AdaWorld, text: string) => {
  const filePath = path.join(setup.folder, cacheFileName(ada.id));
  const raw = new DatabaseSync(filePath, { readOnly: true });
  try {
    const rows = raw
      .prepare("SELECT text FROM messages")
      .all()
      .map((row) => String(row["text"]));
    const wal = `${filePath}-wal`;
    const inLog = existsSync(wal) && readFileSync(wal).includes(Buffer.from(text));
    return { inRows: rows.includes(text), inLog };
  } finally {
    raw.close();
  }
};

describe("Deleting a message", () => {
  it.effect(
    "shows deleting with the row still there, then drops it, from the state and the cache file",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, question, hello, general, plans } = setup;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const before = yield* (yield* Messages).view;
            assert.strictEqual(deleteAsOfRow(before, question), "own");
            assert.deepStrictEqual(before.channel?.deletes, []);
            const deleting = yield* deleteMessage(setup, question);
            assert.deepStrictEqual(deleting.channel?.deletes, [
              { messageId: question.id, status: "deleting", problem: null },
            ]);
            // Never hidden ahead of the answer.
            assert.isDefined(rowOf(deleting, question));
            const done = yield* waitForMessages((view) => view.channel?.deletes.length === 0);
            assert.isUndefined(rowOf(done, question));
            assert.isDefined(rowOf(done, hello));
            assert.deepStrictEqual(deletesSent(world), [`${pathOf(setup, question)}?positions=1`]);
            // The room's notice of it, after the answer, costs nothing.
            tellChanged(setup, general.id, question.change ?? 0, true);
            yield* settleALot;
            assert.deepStrictEqual(changeReads(world), []);
            // Away and back: the cached run holds no row of it.
            yield* showChannel(setup, plans.id);
            const back = yield* showChannel(setup, general.id);
            assert.isUndefined(rowOf(back, question));
            yield* settleALot;
            // Its text is in no row of the file, nor in the write-ahead log.
            assert.deepStrictEqual(cacheFileHolds(setup, "A question"), {
              inRows: false,
              inLog: false,
            });
            // Never the text or an id in a log line.
            assert.isFalse(
              logged.some((line) => line.includes("A question") || line.includes(question.id)),
            );
          }),
        );
      }),
  );

  it.effect("costs nothing when its own notice comes before its answer: no flicker, no read", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, general } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const held = holdReadAnswer(world, pathOf(setup, question));
          yield* deleteMessage(setup, question);
          yield* waitUntil("the delete done, its answer held", () => held.held() === 1);
          tellChanged(setup, general.id, question.change ?? 0, true);
          yield* settleALot;
          assert.deepStrictEqual(changeReads(world), []);
          const shown = yield* (yield* Messages).view;
          assert.isDefined(rowOf(shown, question));
          assert.strictEqual(shown.channel?.deletes[0]?.status, "deleting");
          held.release();
          const done = yield* waitForMessages((view) => view.channel?.deletes.length === 0);
          assert.isUndefined(rowOf(done, question));
          yield* settleALot;
          assert.deepStrictEqual(changeReads(world), []);
        }),
      );
    }),
  );

  it.effect("counts as done when another computer deleted it while the delete was out", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, messageRoutes, general } = setup;
      const held = holdRequests(world, pathOf(setup, question));
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* deleteMessage(setup, question);
          yield* waitUntil("the delete out", () => held.held() === 1);
          // The server deleted it, and the room told the app before the answer came.
          messageRoutes.remove(question);
          tellChanged(setup, general.id, question.change ?? 0, true);
          yield* settleALot;
          assert.deepStrictEqual(changeReads(world), []);
          const shown = yield* (yield* Messages).view;
          assert.isDefined(rowOf(shown, question));
          assert.strictEqual(shown.channel?.deletes[0]?.status, "deleting");
          held.release();
          // The server answers 404 to the held request now: done all the same.
          const done = yield* waitForMessages((view) => view.channel?.deletes.length === 0);
          assert.isUndefined(rowOf(done, question));
          yield* settleALot;
          assert.isUndefined(rowOf(yield* (yield* Messages).view, question));
          assert.isNull((yield* (yield* Messages).view).notice);
        }),
      );
    }),
  );

  it.effect("needs a connection: fails offline with Try again, and Cancel leaves the message", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, engine, general } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const messages = yield* Messages;
          world.server.mode = "down";
          yield* deleteMessage(setup, question);
          const failed = yield* waitForMessages(
            (view) => view.channel?.deletes[0]?.status === "failed",
          );
          assert.deepStrictEqual(failed.channel?.deletes, [
            { messageId: question.id, status: "failed", problem: "offline" },
          ]);
          assert.strictEqual(failed.channel?.editAvailability, "offline");
          assert.isDefined(rowOf(failed, question));
          assert.isNull(failed.notice);

          world.server.mode = "up";
          yield* messages.retryMessageDelete(ada.id, engine, general.id, question.id);
          const done = yield* waitForMessages((view) => view.channel?.deletes.length === 0);
          assert.isUndefined(rowOf(done, question));

          world.server.mode = "down";
          yield* deleteMessage(setup, setup.hello);
          yield* waitForMessages((view) => view.channel?.deletes[0]?.status === "failed");
          yield* messages.cancelMessageDelete(ada.id, engine, general.id, setup.hello.id);
          const cancelled = yield* messages.view;
          assert.deepStrictEqual(cancelled.channel?.deletes, []);
          assert.strictEqual(rowOf(cancelled, setup.hello)?.text, "Hello");
          assert.isTrue(logged.some((line) => line.includes("Deleting a message failed")));
          assert.isFalse(logged.some((line) => line.includes(setup.hello.id)));
        }),
      );
    }),
  );

  it.effect("waits behind an edit out, drops a newer text waiting, and no edit starts after", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, engine, general } = setup;
      const held = holdRequests(world, pathOf(setup, question), { count: 1 });
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const messages = yield* Messages;
          yield* messages.editMessage(ada.id, engine, general.id, question.id, "One");
          yield* waitUntil("the edit out", () => held.held() === 1);
          yield* messages.editMessage(ada.id, engine, general.id, question.id, "Two");
          const waiting = yield* deleteMessage(setup, question);
          assert.deepStrictEqual(waiting.channel?.deletes, [
            { messageId: question.id, status: "deleting", problem: null },
          ]);
          // The newer text that waited is dropped: the one out stays shown.
          assert.strictEqual(waiting.channel?.edits[0]?.text, "One");
          // No edit starts once a delete is asked.
          yield* messages.editMessage(ada.id, engine, general.id, question.id, "Three");
          assert.strictEqual((yield* messages.view).channel?.edits[0]?.text, "One");
          assert.deepStrictEqual(deletesSent(world), []);
          held.release();
          const done = yield* waitForMessages(
            (view) => view.channel?.deletes.length === 0 && rowOf(view, question) === undefined,
          );
          assert.deepStrictEqual(done.channel?.edits, []);
          assert.deepStrictEqual(deletesSent(world), [`${pathOf(setup, question)}?positions=1`]);
          // Only "One" went as an edit.
          assert.strictEqual(
            world.server.requests.filter((request) => request.method === "PATCH").length,
            1,
          );
        }),
      );
    }),
  );

  it.effect("supersedes a failed edit of the same message", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, engine, general } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const messages = yield* Messages;
          world.server.mode = "down";
          yield* messages.editMessage(ada.id, engine, general.id, question.id, "Never");
          yield* waitForMessages((view) => view.channel?.edits[0]?.status === "failed");
          world.server.mode = "up";
          yield* deleteMessage(setup, question);
          const done = yield* waitForMessages((view) => view.channel?.deletes.length === 0);
          assert.deepStrictEqual(done.channel?.edits, []);
          assert.isUndefined(rowOf(done, question));
          // Try again on the edit gone does nothing.
          const patches = () =>
            world.server.requests.filter((request) => request.method === "PATCH").length;
          const patchesBefore = patches();
          yield* messages.retryMessageEdit(ada.id, engine, general.id, question.id);
          yield* settleALot;
          assert.strictEqual(patches(), patchesBefore);
        }),
      );
    }),
  );

  it.effect("finishes a delete whose channel left the screen, into the cache", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, general, plans } = setup;
      const held = holdRequests(world, pathOf(setup, question));
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* deleteMessage(setup, question);
          yield* waitUntil("the delete out", () => held.held() === 1);
          yield* showChannel(setup, plans.id);
          held.release();
          yield* settleALot;
          const back = yield* showChannel(setup, general.id);
          assert.isUndefined(rowOf(back, question));
          assert.deepStrictEqual(back.channel?.deletes, []);
        }),
      );
    }),
  );

  it.effect("deletes nothing but what the person may, on screen", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, engine, plans, routes, messageRoutes } = setup;
      const workspace = world.server.workspaces.find((candidate) => candidate.id === engine);
      if (workspace === undefined) throw new Error("No workspace");
      // A conversation of Ada and Grace, with one message each.
      const { conversation } = routes.addConversation(engine, [ada, grace], ada);
      const theirs = messageRoutes.post(conversation, grace, "Between us");
      const own = messageRoutes.post(conversation, ada, "Indeed");
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const messages = yield* Messages;
          // Another channel than the one on screen.
          yield* messages.deleteMessage(ada.id, engine, plans.id, question.id);
          yield* settleALot;
          assert.deepStrictEqual(deletesSent(world), []);
          // In a conversation an owner deletes only her own.
          const shown = yield* showChannel(setup, conversation.id);
          assert.isNull(deleteAsOfRow(shown, theirs));
          yield* deleteMessage(setup, theirs);
          yield* settleALot;
          assert.deepStrictEqual(deletesSent(world), []);
          assert.deepStrictEqual((yield* messages.view).channel?.deletes, []);
          // Her own, the conversation's last entry: it goes, and the
          // conversation stays in the list, still on screen.
          assert.strictEqual(deleteAsOfRow(shown, own), "own");
          yield* deleteMessage(setup, own);
          const done = yield* waitForMessages(
            (view) => view.channel?.deletes.length === 0 && rowOf(view, own) === undefined,
          );
          assert.isDefined(rowOf(done, theirs));
          assert.strictEqual(done.channel?.channelId, conversation.id);
          yield* (yield* Channels).refresh;
          const listed = yield* waitForChannels((view) => view.workspace?.status === "loaded");
          assert.isTrue(
            listed.workspace?.channels.some((channel) => channel.id === conversation.id),
          );
        }),
      );
    }),
  );
});

describe("Deleting in a thread", () => {
  it.effect(
    "shows a deleted parent with replies as deleted, keeps its thread open, and takes a reply",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, hello, messageRoutes, engine, general } = setup;
        messageRoutes.reply(hello, grace, "A reply");
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const messages = yield* Messages;
            // Ada owns the workspace: she may delete Grace's message in a channel.
            assert.strictEqual(deleteAsOfRow(yield* messages.view, hello), "moderator");
            yield* messages.openThread(ada.id, engine, general.id, hello.id);
            yield* waitForMessages((view) => view.channel?.thread?.status === "loaded");
            yield* deleteMessage(setup, hello);
            const done = yield* waitForMessages((view) => view.channel?.deletes.length === 0);
            const tombstone = rowOf(done, hello);
            assert.deepInclude(tombstone, {
              deleted: true,
              text: "",
              author: null,
              canEdit: false,
            });
            assert.isNull(deleteAsOfRow(done, hello));
            assert.strictEqual(tombstone?.thread?.replyCount, 1);
            assert.strictEqual(done.channel?.thread?.status, "loaded");
            assert.isTrue(done.channel?.thread?.parent?.deleted);
            // A reply can still be sent there.
            const sent = yield* messages.send(ada.id, engine, general.id, "Still here", {
              parentMessageId: hello.id,
              alsoInChannel: false,
            });
            assert.strictEqual(sent, "queued");
            const replied = yield* waitForMessages(
              (view) =>
                view.channel?.thread?.replies.some((reply) => reply.text === "Still here") === true,
            );
            assert.strictEqual(rowOf(replied, hello)?.thread?.replyCount, 2);
            assert.isFalse(logged.some((line) => line.includes("Hello")));
          }),
        );
      }),
  );

  it.effect("drops a deleted parent once its last reply goes, and its open thread says so", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, hello, messageRoutes, engine, general } = setup;
      const reply = messageRoutes.reply(hello, ada, "My reply", { alsoInChannel: true });
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const messages = yield* Messages;
          yield* messages.openThread(ada.id, engine, general.id, hello.id);
          yield* waitForMessages((view) => view.channel?.thread?.status === "loaded");
          yield* deleteMessage(setup, hello);
          const tombstoned = yield* waitForMessages(
            (view) => view.channel?.deletes.length === 0 && rowOf(view, hello)?.deleted === true,
          );
          // The also-sent reply's excerpt of the deleted text is gone.
          assert.strictEqual(rowOf(tombstoned, reply)?.reply?.parentExcerpt, "");
          yield* messages.deleteMessage(ada.id, engine, general.id, reply.id);
          const gone = yield* waitForMessages(
            (view) => view.channel?.deletes.length === 0 && rowOf(view, reply) === undefined,
          );
          assert.isUndefined(rowOf(gone, hello));
          assert.deepInclude(gone.channel?.thread, {
            status: "deleted",
            parent: null,
            replies: [],
          });
          // Nothing loads it again.
          const readsBefore = world.server.requests.length;
          yield* messages.refresh;
          yield* settleALot;
          assert.isFalse(
            world.server.requests
              .slice(readsBefore)
              .some((request) => request.path.includes("/replies")),
          );
        }),
      );
    }),
  );

  it.effect(
    "takes a deleted reply out, and a page read before the delete never brings it or its count back",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, hello, messageRoutes, engine, general } = setup;
        const first = messageRoutes.reply(hello, grace, "First");
        const last = messageRoutes.reply(hello, ada, "Last", { alsoInChannel: true });
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const messages = yield* Messages;
            assert.strictEqual(rowOf(yield* messages.view, hello)?.thread?.replyCount, 2);
            // The newest page read again for its summaries after a live
            // check, read before the delete and answered after it.
            const held = holdReadAnswer(
              world,
              `/api/workspaces/${engine}/channels/${general.id}/messages`,
            );
            const reading = yield* Effect.forkChild(
              messages.catchUpWorkspace({ accountId: ada.id, token: setup.token }, engine),
            );
            yield* waitUntil("the page out", () => held.held() === 1);
            yield* deleteMessage(setup, last);
            const done = yield* waitForMessages(
              (view) => view.channel?.deletes.length === 0 && rowOf(view, last) === undefined,
            );
            assert.strictEqual(rowOf(done, hello)?.thread?.replyCount, 1);
            held.release();
            yield* Fiber.join(reading);
            yield* settleALot;
            const after = yield* messages.view;
            assert.isUndefined(rowOf(after, last));
            assert.strictEqual(rowOf(after, hello)?.thread?.replyCount, 1);
            yield* messages.openThread(ada.id, engine, general.id, hello.id);
            const thread = yield* waitForMessages(
              (view) => view.channel?.thread?.status === "loaded",
            );
            assert.deepStrictEqual(
              thread.channel?.thread?.replies.map((reply) => reply.id),
              [first.id],
            );
          }),
        );
      }),
  );
});

describe("Deletes from elsewhere", () => {
  it.effect(
    "are caught up after a reconnect: a dropped row leaves, a parent with replies shows deleted",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, question, hello, messageRoutes, engine, token, plans, general } =
          setup;
        messageRoutes.reply(hello, grace, "Kept");
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const messages = yield* Messages;
            // Deleted on other computers while the notices were lost.
            messageRoutes.remove(question);
            messageRoutes.remove(hello);
            yield* messages.catchUpWorkspace({ accountId: ada.id, token }, engine);
            const caught = yield* waitForMessages(
              (view) => rowOf(view, question) === undefined && rowOf(view, hello)?.deleted === true,
            );
            assert.strictEqual(rowOf(caught, hello)?.thread?.replyCount, 1);
            assert.deepStrictEqual(changeReads(world), ["?positions=1&changedAfter=0&limit=100"]);
            // The cache took both: away and back, nothing asked again.
            yield* showChannel(setup, plans.id);
            const back = yield* showChannel(setup, general.id);
            assert.isUndefined(rowOf(back, question));
            assert.isTrue(rowOf(back, hello)?.deleted);
            yield* settleALot;
            assert.lengthOf(changeReads(world), 1);
            assert.deepStrictEqual(cacheFileHolds(setup, "A question"), {
              inRows: false,
              inLog: false,
            });
          }),
        );
      }),
  );

  it.effect("are applied to a channel opened from the cache", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, messageRoutes, plans, general } = setup;
      const plan = messageRoutes.post(plans, grace, "A plan");
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const shown = yield* showChannel(setup, plans.id);
          assert.isDefined(rowOf(shown, plan));
          yield* showChannel(setup, general.id);
          messageRoutes.remove(plan);
          const back = yield* showChannel(setup, plans.id);
          const caught =
            rowOf(back, plan) === undefined
              ? back
              : yield* waitForMessages(
                  (view) => view.channel?.channelId === plans.id && rowOf(view, plan) === undefined,
                );
          assert.isUndefined(rowOf(caught, plan));
        }),
      );
    }),
  );

  it.effect("too far behind, the newest page replaces the run, and the old rows' text leaves", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, general, messageRoutes, engine, token } = setup;
      messageRoutes.postMany(general, grace, messageChangesMaxLimit * maxChangeCatchUpPages);
      const question = messageRoutes.post(general, ada, "A question");
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const messages = yield* Messages;
          // Every message changed: more than five pages of changes.
          const posted = messageRoutes.messagesOf(general.id).slice(2, -1);
          for (const message of posted) {
            messageRoutes.edit(message, `Edited ${message.sequence}`);
          }
          messageRoutes.remove(question);
          const newest = posted.at(-1);
          if (newest === undefined) throw new Error("No message");
          yield* messages.catchUpWorkspace({ accountId: ada.id, token }, engine);
          const caught = yield* waitForMessages(
            (view) =>
              rowOf(view, question) === undefined &&
              rowOf(view, newest)?.text === `Edited ${newest.sequence}`,
          );
          assert.isDefined(caught.channel);
          yield* settleALot;
          // Five pages that each said more follow, then the newest page.
          assert.lengthOf(changeReads(world), maxChangeCatchUpPages);
          assert.deepStrictEqual(cacheFileHolds(setup, "A question"), {
            inRows: false,
            inLog: false,
          });
        }),
      );
    }),
  );
});

describe("Changes in a saved channel not on screen", () => {
  it.effect(
    "are caught up into the cache: a delete's and an edit's earlier text leave the file, and it opens offline without them",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, messageRoutes, plans } = setup;
        const secret = messageRoutes.post(plans, grace, "zq-secret-plan");
        const kept = messageRoutes.post(plans, grace, "zq-first-draft");
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            // #plans gets a saved run, then another channel comes on screen.
            yield* showChannel(setup, plans.id);
            yield* showChannel(setup, setup.general.id);
            const readsBefore = changeReads(world).length;
            // Grace deletes one and edits the other, on her computer.
            messageRoutes.remove(secret);
            messageRoutes.edit(kept, "zq-second-draft");
            tellChanged(setup, plans.id, messageRoutes.latestChangeOf(plans.id));
            yield* settleALot;
            // Not at once: after a random wait, so apps hearing it spread out.
            assert.deepStrictEqual(changeReads(world).slice(readsBefore), []);
            yield* waitOutPassDelay;
            assert.deepStrictEqual(changeReads(world).slice(readsBefore), [
              "?positions=1&changedAfter=0&limit=100",
            ]);
            // The write-ahead log is truncated a moment after the text was written over.
            yield* TestClock.adjust("1 second");
            yield* settleALot;
            assert.deepStrictEqual(cacheFileHolds(setup, "zq-secret-plan"), {
              inRows: false,
              inLog: false,
            });
            assert.deepStrictEqual(cacheFileHolds(setup, "zq-first-draft"), {
              inRows: false,
              inLog: false,
            });
            // Offline, #plans opens from the file as it is now.
            world.server.mode = "down";
            yield* (yield* Channels).select(ada.id, setup.engine, plans.id);
            const offline = yield* waitForMessages(
              (view) =>
                view.channel?.channelId === plans.id &&
                view.channel.messages.some((message) => message.text === "zq-second-draft"),
            );
            assert.isUndefined(rowOf(offline, secret));
            assert.isFalse(logged.some((line) => line.includes("zq-") || line.includes(secret.id)));
          }),
        );
      }),
  );

  it.effect("read a long Slack history copy below the saved run through, and keep the run", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, messageRoutes, plans } = setup;
      // A band in #plans, copied rows just under its top, then live ones:
      // the saved run starts inside the band.
      const top = messageRoutes.reserveBand(plans, 5_000);
      for (let index = 60; index >= 1; index -= 1) {
        messageRoutes.copyIntoBand(plans, top - 2 * index, `Copied ${index}`);
      }
      for (let index = 0; index < 5; index += 1) {
        messageRoutes.post(plans, grace, `Live ${index}`);
      }
      /** The saved run's first sequence of #plans in Ada's cache file, `null` for none. */
      const savedRunFirst = () => {
        const raw = new DatabaseSync(path.join(setup.folder, cacheFileName(ada.id)), {
          readOnly: true,
        });
        try {
          const [row] = raw
            .prepare("SELECT run_first FROM channels WHERE channel_id = ?")
            .all(plans.id);
          return row?.["run_first"] ?? null;
        } finally {
          raw.close();
        }
      };
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* showChannel(setup, plans.id);
          yield* showChannel(setup, setup.general.id);
          const first = savedRunFirst();
          assert.isNotNull(first);
          const readsBefore = changeReads(world).length;
          // More pages of changes than drop a run, all the copy's, below it.
          for (
            let index = 0;
            index < (maxChangeCatchUpPages + 2) * messageChangesMaxLimit;
            index += 1
          ) {
            messageRoutes.copyIntoBand(plans, top - 1_000 - index, `Older ${index}`);
          }
          tellChanged(setup, plans.id, messageRoutes.latestChangeOf(plans.id));
          yield* waitOutPassDelay;
          yield* settleALot;
          assert.isAbove(changeReads(world).length - readsBefore, maxChangeCatchUpPages);
          assert.strictEqual(savedRunFirst(), first);
        }),
      );
    }),
  );

  it.effect(
    "take a parent's summary back when a page ends between its deleted reply, past the run, and the parent",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, messageRoutes, plans } = setup;
        // Enough messages to fill a page of changes but one, before the
        // thread, which the newest page holds.
        const others = Array.from({ length: 99 }, (_, index) =>
          messageRoutes.post(plans, grace, `Note ${index}`),
        );
        const parent = messageRoutes.post(plans, grace, "A plan");
        const first = messageRoutes.post(plans, grace, "First", undefined, null, parent);
        /** The thread summary of `parent` in Ada's cache file. */
        const cachedSummary = () => {
          const raw = new DatabaseSync(path.join(setup.folder, cacheFileName(ada.id)), {
            readOnly: true,
          });
          try {
            const [row] = raw
              .prepare("SELECT reply_count, last_reply_sequence FROM messages WHERE message_id = ?")
              .all(parent.id);
            return [row?.["reply_count"], row?.["last_reply_sequence"]];
          } finally {
            raw.close();
          }
        };
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            yield* showChannel(setup, plans.id);
            yield* showChannel(setup, setup.general.id);
            // A reply past the run's end, edited: the catch-up of changes
            // moves the parent's summary forward to it, without the reply.
            const late = messageRoutes.post(plans, grace, "Late", undefined, null, parent);
            messageRoutes.edit(late, "Late, fixed");
            tellChanged(setup, plans.id, messageRoutes.latestChangeOf(plans.id));
            yield* waitOutPassDelay;
            assert.deepStrictEqual(cachedSummary(), [2, late.sequence]);
            // 99 edits, then the late reply's delete: the first page of
            // changes ends on its tombstone, the parent's copy comes next.
            for (const other of others) messageRoutes.edit(other, `${other.text}, fixed`);
            messageRoutes.remove(late);
            const readsBefore = changeReads(world).length;
            tellChanged(setup, plans.id, messageRoutes.latestChangeOf(plans.id));
            yield* waitOutPassDelay;
            assert.lengthOf(changeReads(world).slice(readsBefore), 2);
            assert.deepStrictEqual(cachedSummary(), [1, first.sequence]);
          }),
        );
      }),
  );

  it.effect(
    "go on to the next channel after one answers what the app did not expect, but stop with no connection",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, messageRoutes, plans, engine, token, routes } = setup;
        const design = routes.addChannel(engine, "design", "private", [ada, grace], grace);
        const plan = messageRoutes.post(plans, grace, "zq-plan-draft");
        const sketch = messageRoutes.post(design, grace, "zq-sketch-draft");
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            yield* showChannel(setup, plans.id);
            yield* showChannel(setup, design.id);
            yield* showChannel(setup, setup.general.id);
            const drafts = ["zq-plan-draft", "zq-sketch-draft"];
            const held = () => drafts.filter((text) => cacheFileHolds(setup, text).inRows);
            // The first read of changes of a pass answers `status`, whichever
            // channel comes first; every read of changes is counted.
            const answering = world.server.answer;
            let reads = 0;
            const failFirstWith = (status: number) => {
              reads = 0;
              world.server.answer = async (input, init) => {
                if (!requestUrl(input).search.includes("changedAfter=")) {
                  return answering(input, init);
                }
                reads += 1;
                return reads === 1 ? new Response("Oops", { status }) : answering(input, init);
              };
            };
            const pass = Effect.gen(function* () {
              yield* (yield* Messages).catchUpWorkspace({ accountId: ada.id, token }, engine);
              yield* settleALot;
            });
            // An answer the app did not expect: the other channel is caught up.
            messageRoutes.edit(plan, "Plan, second");
            messageRoutes.edit(sketch, "Sketch, second");
            failFirstWith(500);
            yield* pass;
            assert.strictEqual(reads, 2);
            assert.lengthOf(held(), 1);
            // A server that asks to come back later: the pass stops there.
            messageRoutes.edit(plan, "Plan, third");
            messageRoutes.edit(sketch, "Sketch, third");
            failFirstWith(503);
            yield* pass;
            assert.strictEqual(reads, 1);
            // The next pass catches both up.
            world.server.answer = answering;
            yield* pass;
            assert.deepStrictEqual(held(), []);
          }),
        );
      }),
  );

  it.effect("ask nothing when nothing changed, and one read for a storm of notices", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, messageRoutes, plans, engine, token } = setup;
      const plan = messageRoutes.post(plans, grace, "A plan");
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* showChannel(setup, plans.id);
          yield* showChannel(setup, setup.general.id);
          const readsBefore = changeReads(world).length;
          yield* (yield* Messages).catchUpWorkspace({ accountId: ada.id, token }, engine);
          yield* settleALot;
          assert.lengthOf(changeReads(world).slice(readsBefore), 0);
          // Edits arrive one by one, their notices while the first read is out.
          const held = holdRequests(
            world,
            `/api/workspaces/${engine}/channels/${plans.id}/messages`,
            {
              count: 1,
            },
          );
          messageRoutes.edit(plan, "Plan one");
          tellChanged(setup, plans.id, messageRoutes.latestChangeOf(plans.id));
          yield* waitOutPassDelay;
          yield* waitUntil("the read out", () => held.held() === 1);
          for (let index = 2; index <= 6; index += 1) {
            messageRoutes.edit(plan, `Plan ${index}`);
            tellChanged(setup, plans.id, messageRoutes.latestChangeOf(plans.id));
          }
          yield* settleALot;
          held.release();
          yield* waitOutPassDelay;
          // The read out, answered once released, holds every edit: the
          // pass the notices asked for meanwhile finds nothing left to read.
          assert.lengthOf(changeReads(world).slice(readsBefore), 1);
          assert.isFalse(cacheFileHolds(setup, "Plan one").inRows);
          assert.isTrue(cacheFileHolds(setup, "Plan 6").inRows);
        }),
      );
    }),
  );

  it.effect(
    "wait a random moment after a notice, one pass for the notices meanwhile, and none for the channel on screen",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, messageRoutes, plans, general } = setup;
        const plan = messageRoutes.post(plans, grace, "A plan");
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            yield* showChannel(setup, plans.id);
            yield* showChannel(setup, general.id);
            const readsBefore = changeReads(world).length;
            messageRoutes.edit(plan, "Plan one");
            tellChanged(setup, plans.id, messageRoutes.latestChangeOf(plans.id));
            // Shorter than the shortest wait: nothing yet.
            yield* TestClock.adjust(`${cachedPassDelayMillis.min - 1} millis`);
            yield* settleALot;
            messageRoutes.edit(plan, "Plan two");
            tellChanged(setup, plans.id, messageRoutes.latestChangeOf(plans.id));
            yield* settleALot;
            assert.lengthOf(changeReads(world).slice(readsBefore), 0);
            // One pass for both notices, once the wait is over.
            yield* waitOutPassDelay;
            assert.deepStrictEqual(changeReads(world).slice(readsBefore), [
              "?positions=1&changedAfter=0&limit=100",
            ]);
            assert.isTrue(cacheFileHolds(setup, "Plan two").inRows);
            // The channel on screen is caught up at once.
            messageRoutes.edit(setup.hello, "Hello there");
            tellChanged(setup, general.id, messageRoutes.latestChangeOf(general.id));
            yield* settleALot;
            assert.lengthOf(changeReads(world).slice(readsBefore), 2);
          }),
        );
      }),
  );

  it.effect("forget the pass set for a workspace when its account signs out", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, messageRoutes, plans, general } = setup;
      const plan = messageRoutes.post(plans, grace, "A plan");
      // The wait before a pass under `middleRandom`, its middle value.
      const passDelay =
        Math.floor(0.5 * (cachedPassDelayMillis.max - cachedPassDelayMillis.min + 1)) +
        cachedPassDelayMillis.min;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* showChannel(setup, plans.id);
          yield* showChannel(setup, general.id);
          messageRoutes.edit(plan, "Plan one");
          tellChanged(setup, plans.id, messageRoutes.latestChangeOf(plans.id));
          yield* settleALot;
          yield* TestClock.adjust(`${passDelay - 2_000} millis`);
          yield* settleALot;
          // Ada signs out and in again before that pass is due.
          const accounts = yield* Accounts;
          yield* accounts.signOut(ada.id);
          yield* accounts.startSignIn;
          const opened = world.browser.opened.at(-1) ?? "";
          yield* accounts.completeSignIn(contentsOf(world.server.issueCode(opened, ada)));
          yield* waitForChannels((view) => view.workspace?.status === "loaded");
          yield* showChannel(setup, plans.id);
          yield* showChannel(setup, general.id);
          yield* waitForLive((view) => view.workspace?.connection === "connected");
          yield* settleALot;
          const readsBefore = changeReads(world).length;
          messageRoutes.edit(plan, "Plan two");
          tellChanged(setup, plans.id, messageRoutes.latestChangeOf(plans.id));
          yield* settleALot;
          // The earlier pass is not there to take this notice early.
          yield* TestClock.adjust("2001 millis");
          yield* settleALot;
          assert.lengthOf(changeReads(world).slice(readsBefore), 0);
          // Its own pass, after its whole wait.
          yield* TestClock.adjust(`${passDelay} millis`);
          yield* settleALot;
          assert.lengthOf(changeReads(world).slice(readsBefore), 1);
          assert.isTrue(cacheFileHolds(setup, "Plan two").inRows);
        }),
      );
    }),
  );

  it.effect("start the next pass a moment after one that left channels behind, until none is", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, messageRoutes, engine, token, routes } = setup;
      const saved = Array.from({ length: maxCachedChannelsPerPass + 2 }, (_, index) => {
        const channel = routes.addChannel(engine, `saved-${index}`, "private", [ada, grace], grace);
        return { channel, message: messageRoutes.post(channel, grace, `zq-draft-${index}`) };
      });
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          for (const { channel } of saved) yield* showChannel(setup, channel.id);
          yield* showChannel(setup, setup.general.id);
          for (const { message } of saved) messageRoutes.edit(message, "Changed");
          const readsBefore = changeReads(world).length;
          yield* (yield* Messages).catchUpWorkspace({ accountId: ada.id, token }, engine);
          yield* settleALot;
          assert.lengthOf(changeReads(world).slice(readsBefore), maxCachedChannelsPerPass);
          yield* TestClock.adjust(`${cachedPassSpacingMillis} millis`);
          yield* settleALot;
          assert.lengthOf(changeReads(world).slice(readsBefore), maxCachedChannelsPerPass + 2);
          assert.isTrue(
            saved.every((_, index) => !cacheFileHolds(setup, `zq-draft-${index}`).inRows),
          );
          // None left behind: no further pass.
          yield* TestClock.adjust(`${cachedPassSpacingMillis * 4} millis`);
          yield* settleALot;
          assert.lengthOf(changeReads(world).slice(readsBefore), maxCachedChannelsPerPass + 2);
        }),
      );
    }),
  );

  it.effect(
    "start no next pass after one that moved no channel forward, and go on from where it stopped",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, messageRoutes, engine, token, routes } = setup;
        const saved = Array.from({ length: maxCachedChannelsPerPass + 2 }, (_, index) => {
          const channel = routes.addChannel(
            engine,
            `saved-${index}`,
            "private",
            [ada, grace],
            grace,
          );
          return { channel, message: messageRoutes.post(channel, grace, `zq-draft-${index}`) };
        });
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            for (const { channel } of saved) yield* showChannel(setup, channel.id);
            yield* showChannel(setup, setup.general.id);
            for (const { message } of saved) messageRoutes.edit(message, "Changed");
            // Every channel answers what the app did not expect.
            const answering = world.server.answer;
            const channelsRead: Array<string> = [];
            world.server.answer = async (input, init) => {
              const url = requestUrl(input);
              if (!url.search.includes("changedAfter=")) {
                return answering(input, init);
              }
              channelsRead.push(url.pathname.split("/channels/")[1]?.split("/")[0] ?? "");
              return new Response("Oops", { status: 500 });
            };
            yield* (yield* Messages).catchUpWorkspace({ accountId: ada.id, token }, engine);
            yield* settleALot;
            assert.lengthOf(channelsRead, maxCachedChannelsPerPass);
            // Nothing moved: no pass a moment later, nor after.
            yield* TestClock.adjust(`${cachedPassSpacingMillis * 4} millis`);
            yield* settleALot;
            assert.lengthOf(channelsRead, maxCachedChannelsPerPass);
            // The next live check's pass starts with the two the first left
            // behind, and the server answers again.
            world.server.answer = answering;
            const firstPass = new Set(channelsRead);
            const readsBefore = changeReads(world).length;
            yield* (yield* Messages).catchUpWorkspace({ accountId: ada.id, token }, engine);
            yield* settleALot;
            const nextPass = world.server.requests
              .filter(
                (request) => request.method === "GET" && request.path.includes("changedAfter="),
              )
              .slice(readsBefore)
              .map((request) => request.path.split("/channels/")[1]?.split("/")[0] ?? "");
            assert.lengthOf(nextPass, maxCachedChannelsPerPass);
            assert.isFalse(firstPass.has(nextPass[0] ?? ""));
            assert.isFalse(firstPass.has(nextPass[1] ?? ""));
          }),
        );
      }),
  );

  it.effect(
    "many changes of a few messages are one page: the saved run is caught up, not dropped",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, messageRoutes, plans, engine, token } = setup;
        const plan = messageRoutes.post(plans, grace, "zq-old-plan");
        const other = messageRoutes.post(plans, grace, "zq-other-plan");
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            yield* showChannel(setup, plans.id);
            yield* showChannel(setup, setup.general.id);
            const changes = messageChangesMaxLimit * maxChangeCatchUpPages + 1;
            for (let index = 1; index <= changes; index += 1) {
              messageRoutes.edit(plan, `Version ${index}`);
            }
            messageRoutes.remove(other);
            const readsBefore = changeReads(world).length;
            yield* (yield* Messages).catchUpWorkspace({ accountId: ada.id, token }, engine);
            yield* settleALot;
            yield* TestClock.adjust("1 second");
            yield* settleALot;
            // Past 500 change numbers, yet one page of two messages.
            assert.lengthOf(changeReads(world).slice(readsBefore), 1);
            assert.deepStrictEqual(cacheFileHolds(setup, "zq-other-plan"), {
              inRows: false,
              inLog: false,
            });
            assert.isTrue(cacheFileHolds(setup, `Version ${changes}`).inRows);
            const opened = yield* showChannel(setup, plans.id);
            assert.isUndefined(rowOf(opened, other));
            assert.strictEqual(rowOf(opened, plan)?.text, `Version ${changes}`);
          }),
        );
      }),
  );

  it.effect(
    "more than five pages of changed messages: drop the saved run, and the next open loads it",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, messageRoutes, plans, engine, token } = setup;
        messageRoutes.postMany(plans, grace, messageChangesMaxLimit * maxChangeCatchUpPages);
        const plan = messageRoutes.post(plans, grace, "zq-old-plan");
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            yield* showChannel(setup, plans.id);
            yield* showChannel(setup, setup.general.id);
            for (const message of messageRoutes.messagesOf(plans.id)) {
              messageRoutes.edit(message, `Edited ${message.sequence}`);
            }
            const readsBefore = changeReads(world).length;
            yield* (yield* Messages).catchUpWorkspace({ accountId: ada.id, token }, engine);
            yield* settleALot;
            yield* TestClock.adjust("1 second");
            yield* settleALot;
            // Five pages that each said more follow, then the run goes.
            assert.lengthOf(changeReads(world).slice(readsBefore), maxChangeCatchUpPages);
            assert.isFalse(cacheFileHolds(setup, "zq-old-plan").inRows);
            assert.isFalse(cacheFileHolds(setup, `Edited ${plan.sequence}`).inRows);
            const opened = yield* showChannel(setup, plans.id);
            assert.strictEqual(rowOf(opened, plan)?.text, `Edited ${plan.sequence}`);
          }),
        );
      }),
  );
});

describe("Deletes at the channel's end", () => {
  it.effect(
    "bring the run to the latest sequence: no read again for them, and the next send joins the run",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, messageRoutes, engine, general, token } = setup;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const messages = yield* Messages;
            // Grace posts twice and deletes both, on another computer.
            const gone = [
              messageRoutes.post(general, grace, "Soon gone"),
              messageRoutes.post(general, grace, "Also gone"),
            ];
            for (const message of gone) messageRoutes.remove(message);
            const latest = gone[1]?.sequence ?? 0;
            const latestPosition = gone[1]?.position ?? 0;
            yield* messages.refresh;
            yield* settleALot;
            const readsBefore = afterReads(world).length;
            // The latest positions after a reconnect name them: nothing to read.
            yield* messages.catchUpWorkspace({ accountId: ada.id, token }, engine);
            yield* settleALot;
            assert.strictEqual(afterReads(world).length, readsBefore);
            // The window's refresh asks from the largest position.
            yield* messages.refresh;
            yield* settleALot;
            assert.include(
              afterReads(world).at(-1)?.path ?? "",
              `afterPosition=${latestPosition}&`,
            );
            // Ada's send continues the run: the page after it brings it.
            yield* messages.send(ada.id, engine, general.id, "Right after", null);
            const sent = yield* waitForMessages((view) => view.channel?.unsent.length === 0);
            assert.isTrue(
              sent.channel?.messages.some(
                (message) => message.text === "Right after" && message.sequence === latest + 1,
              ),
            );
          }),
        );
      }),
  );
});

describe("Deletes and the send queue", () => {
  it.effect(
    "take a message whose retried send answers it deleted out of the queue, showing nothing",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, messageRoutes, engine, general } = setup;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const messages = yield* Messages;
            world.server.mode = "down";
            yield* messages.send(ada.id, engine, general.id, "Lost answer", null);
            const waiting = yield* waitForMessages(
              (view) => view.channel?.sendQueueStatus === "offline",
            );
            const clientMessageId = waiting.channel?.unsent[0]?.clientMessageId ?? "";
            // A try saved it, its answer was lost, and it was deleted since.
            const saved = messageRoutes.post(general, ada, "Lost answer", clientMessageId);
            messageRoutes.remove(saved);
            world.server.mode = "up";
            yield* messages.refresh;
            const sent = yield* waitForMessages((view) => view.channel?.unsent.length === 0);
            assert.isFalse(sent.channel?.messages.some((message) => message.id === saved.id));
            assert.deepStrictEqual(sent.unsentCounts, []);
            assert.deepStrictEqual(sent.goneUnsent, []);
          }),
        );
      }),
  );
});

describe("Deletes and unsent replies", () => {
  it.effect(
    "refuse a reply queued for a thread whose parent was dropped, into Messages not sent",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, hello, messageRoutes, engine, general } = setup;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const messages = yield* Messages;
            yield* messages.openThread(ada.id, engine, general.id, hello.id);
            yield* waitForMessages((view) => view.channel?.thread?.status === "loaded");
            world.server.mode = "down";
            yield* messages.send(ada.id, engine, general.id, "Too late", {
              parentMessageId: hello.id,
              alsoInChannel: false,
            });
            yield* waitForMessages((view) => view.channel?.sendQueueStatus === "offline");
            // Deleted elsewhere meanwhile, with no reply: its thread is gone.
            messageRoutes.remove(hello);
            world.server.mode = "up";
            yield* messages.refresh;
            const refused = yield* waitForMessages((view) => view.goneUnsent.length === 1);
            assert.strictEqual(refused.goneUnsent[0]?.text, "Too late");
            assert.strictEqual(refused.goneUnsent[0]?.reply?.parentMessageId, hello.id);
            const caught = yield* waitForMessages(
              (view) => view.channel?.thread?.status === "deleted",
            );
            assert.isUndefined(rowOf(caught, hello));
          }),
        );
      }),
  );
});

describe("A thread whose parent is gone", () => {
  it.effect(
    "turns deleted when its load answers not found, its parent out of the lists, and a reply written then keeps no excerpt",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, hello, messageRoutes, engine, general } = setup;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const messages = yield* Messages;
            yield* messages.openThread(ada.id, engine, general.id, hello.id);
            yield* waitForMessages((view) => view.channel?.thread?.status === "loaded");
            yield* messages.closeThread(ada.id, engine, general.id);
            // Deleted elsewhere with no reply, its notice lost.
            messageRoutes.remove(hello);
            yield* messages.openThread(ada.id, engine, general.id, hello.id);
            const gone = yield* waitForMessages(
              (view) => view.channel?.thread?.status === "deleted",
            );
            assert.isNull(gone.channel?.thread?.parent);
            assert.isUndefined(rowOf(gone, hello));
            // A reply written now copies nothing of it.
            world.server.mode = "down";
            yield* messages.send(ada.id, engine, general.id, "Too late", {
              parentMessageId: hello.id,
              alsoInChannel: false,
            });
            const queued = yield* waitForMessages(
              (view) => view.channel?.sendQueueStatus === "offline",
            );
            const unsentReply = [
              ...(queued.channel?.unsent ?? []),
              ...(queued.channel?.thread?.unsent ?? []),
              ...queued.goneUnsent,
            ].find((entry) => entry.text === "Too late");
            assert.strictEqual(unsentReply?.reply?.parentExcerpt ?? "", "");
          }),
        );
      }),
  );
});

describe("Deletes and the counts", () => {
  it.effect("ask the workspace's counts once per delete, the answer before the notice", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, general } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const before = sequenceReads(setup);
          yield* deleteMessage(setup, question);
          yield* waitForMessages((view) => view.channel?.deletes.length === 0);
          yield* settleALot;
          tellChanged(setup, general.id, question.change ?? 0, true);
          yield* settleALot;
          assert.strictEqual(sequenceReads(setup) - before, 1);
          assert.isDefined(world);
        }),
      );
    }),
  );

  it.effect("ask the workspace's counts once per delete, the notice before the answer", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, general, messageRoutes } = setup;
      const held = holdRequests(world, pathOf(setup, question));
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const before = sequenceReads(setup);
          yield* deleteMessage(setup, question);
          yield* waitUntil("the delete out", () => held.held() === 1);
          messageRoutes.remove(question);
          tellChanged(setup, general.id, question.change ?? 0, true);
          yield* settleALot;
          held.release();
          yield* waitForMessages((view) => view.channel?.deletes.length === 0);
          yield* settleALot;
          assert.strictEqual(sequenceReads(setup) - before, 1);
        }),
      );
    }),
  );
});
