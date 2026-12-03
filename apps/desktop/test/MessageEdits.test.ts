import { assert, describe, it } from "@effect/vitest";
import { EditMessageRequest, messageChangesMaxLimit, type MessagesViewEncoded } from "@zeke/shared";
import { personToken } from "@zeke/shared/mentionTokens";
import {
  slackBotPostOffRefusal,
  slackModeratorDeleteRefusals,
  slackPostedAsYouRefusal,
} from "@zeke/shared/workspacePermissions";
import { Effect, Logger, Random, Schema } from "effect";
import { afterEach } from "vitest";
import type { Accounts } from "../src/main/accounts/Accounts.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import { Channels } from "../src/main/channels/Channels.ts";
import type { Live } from "../src/main/live/Live.ts";
import type { Members } from "../src/main/members/Members.ts";
import { maxChangeCatchUpPages } from "../src/main/messages/changeCatchUp.ts";
import { Messages, notices } from "../src/main/messages/Messages.ts";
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
 * Editing a message in the main process (`messageEdits.ts`,
 * `changeCatchUp.ts`), with the fake server, the fake room standing in for
 * Grace and for Ada's other computer, and a real local cache: an edit
 * shows saving and then the server's copy, needs a connection, queues a
 * newer text behind the one out, its own notice costs nothing before or
 * after its answer, another computer's edit is caught up by change, and
 * the cache keeps the newer copy.
 */

type Services = Unread | Live | Messages | Channels | Members | Workspaces | Accounts;

/**
 * Ada, signed in here, owns the Analytical Engine, with Grace as a member.
 * Its "general" holds Grace's "Hello" and Ada's "A question"; #plans,
 * private, has both.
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
  const hello = messageRoutes.post(general, grace, "Hello");
  const question = messageRoutes.post(general, ada, "A question");
  const plans = routes.addChannel(engine, "plans", "private", [ada, grace], grace);
  return {
    world,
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

/** Every line logged, to check none holds a message's text. */
const logged: Array<string> = [];
const captureLogs = Logger.layer([
  Logger.make((options) => {
    logged.push(JSON.stringify(Logger.formatStructured.log(options)));
  }),
]);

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

/** The room tells Ada's app that messages of `channelId` changed, up to `change`. */
const tellChanged = (setup: AdaWorld, channelId: string, change: number) => {
  for (const socket of setup.room.openSockets(setup.engine)) {
    socket.notify({ _tag: "MessagesChanged", channelId, change });
  }
};

/** The catch-ups of changes Ada's app asked for, as their queries. */
const changeReads = (world: TestWorld) =>
  world.server.requests
    .filter((request) => request.method === "GET" && request.path.includes("changedAfter="))
    .map((request) => request.path.slice(request.path.indexOf("?")));

const decodeEditBody = Schema.decodeUnknownSync(Schema.fromJsonString(EditMessageRequest));

/** The edits Ada's app sent, as their bodies read back. */
const editBodiesSent = (world: TestWorld) =>
  world.server.requests
    .filter((request) => request.method === "PATCH")
    .map((request) => decodeEditBody(request.body));

/** The texts of the edits Ada's app sent. */
const editsSent = (world: TestWorld) => editBodiesSent(world).map((body) => body.text);

/** The ids of the edit requests Ada's app sent (`editId`). */
const editIdsSent = (world: TestWorld) => editBodiesSent(world).map((body) => body.editId);

const editMessage = (setup: AdaWorld, message: FakeMessage, text: string) =>
  Effect.gen(function* () {
    const messages = yield* Messages;
    yield* messages.editMessage(ada.id, setup.engine, message.channelId, message.id, text);
    return yield* messages.view;
  });

const rowOf = (view: MessagesViewEncoded, message: FakeMessage) =>
  view.channel?.messages.find((candidate) => candidate.id === message.id);

const textOf = (view: MessagesViewEncoded, message: FakeMessage) => rowOf(view, message)?.text;

/** The main list's texts, in order. */
const textsOf = (view: MessagesViewEncoded) =>
  view.channel?.messages.map((message) => message.text);

/** Shows channel `channelId` of the Engine, and waits until its messages loaded. */
const showChannel = (setup: AdaWorld, channelId: string) =>
  Effect.gen(function* () {
    yield* (yield* Channels).select(ada.id, setup.engine, channelId);
    return yield* waitForMessages(
      (current) => current.channel?.channelId === channelId && current.channel.status === "loaded",
    );
  });

describe("Editing a message", () => {
  it.effect("shows saving at once, then the server's copy, with no catch-up of changes", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, hello } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const before = yield* (yield* Messages).view;
          assert.isTrue(rowOf(before, question)?.canEdit);
          assert.isFalse(rowOf(before, hello)?.canEdit);
          assert.strictEqual(before.channel?.editAvailability, "available");

          const saving = yield* editMessage(setup, question, "A better question");
          assert.deepStrictEqual(saving.channel?.edits, [
            { messageId: question.id, text: "A better question", status: "saving", problem: null },
          ]);
          const saved = yield* waitForMessages((view) => view.channel?.edits.length === 0);
          assert.strictEqual(textOf(saved, question), "A better question");
          assert.isNotNull(rowOf(saved, question)?.editedAt ?? null);
          assert.deepStrictEqual(editsSent(world), ["A better question"]);
          // The room's notice of it, after the answer, costs nothing.
          tellChanged(setup, question.channelId, 1);
          yield* settleALot;
          assert.deepStrictEqual(changeReads(world), []);
          // Never the text in a log line.
          assert.isFalse(logged.some((line) => line.includes("better question")));
        }),
      );
    }),
  );

  it.effect("costs nothing when its own notice comes before its answer", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, messageRoutes, engine, general } = setup;
      const held = holdRequests(
        world,
        `/api/workspaces/${engine}/channels/${general.id}/messages/${question.id}`,
      );
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* editMessage(setup, question, "Edited");
          yield* waitUntil("the edit out", () => held.held() === 1);
          // The server saved it, and the room told the app before the answer came.
          messageRoutes.edit(question, "Edited");
          tellChanged(setup, question.channelId, 1);
          yield* settleALot;
          assert.deepStrictEqual(changeReads(world), []);
          const shown = yield* (yield* Messages).view;
          // Still saving, with the new text: no flicker back.
          assert.strictEqual(shown.channel?.edits[0]?.text, "Edited");
          held.release();
          const saved = yield* waitForMessages((view) => view.channel?.edits.length === 0);
          assert.strictEqual(textOf(saved, question), "Edited");
          yield* settleALot;
          assert.deepStrictEqual(changeReads(world), []);
        }),
      );
    }),
  );

  it.effect("sends a newer text after the one out, even when that one failed", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, engine, general } = setup;
      const held = holdRequests(
        world,
        `/api/workspaces/${engine}/channels/${general.id}/messages/${question.id}`,
        { count: 1 },
      );
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* editMessage(setup, question, "One");
          yield* waitUntil("the edit out", () => held.held() === 1);
          const waiting = yield* editMessage(setup, question, "Two");
          assert.deepStrictEqual(waiting.channel?.edits, [
            { messageId: question.id, text: "Two", status: "saving", problem: null },
          ]);
          held.release("fail");
          const saved = yield* waitForMessages((view) => view.channel?.edits.length === 0);
          assert.strictEqual(textOf(saved, question), "Two");
          assert.deepStrictEqual(editsSent(world), ["Two"]);
        }),
      );
    }),
  );

  it.effect("needs a connection: fails offline, with Try again, and Cancel drops it", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, engine, general } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const messages = yield* Messages;
          world.server.mode = "down";
          yield* editMessage(setup, question, "Offline edit");
          const failed = yield* waitForMessages(
            (view) => view.channel?.edits[0]?.status === "failed",
          );
          assert.deepStrictEqual(failed.channel?.edits, [
            { messageId: question.id, text: "Offline edit", status: "failed", problem: "offline" },
          ]);
          assert.strictEqual(failed.channel?.editAvailability, "offline");
          // No notice: the row says it.
          assert.isNull(failed.notice);
          assert.strictEqual(textOf(failed, question), "A question");

          world.server.mode = "up";
          yield* messages.retryMessageEdit(ada.id, engine, general.id, question.id);
          const saved = yield* waitForMessages((view) => view.channel?.edits.length === 0);
          assert.strictEqual(textOf(saved, question), "Offline edit");
          assert.strictEqual(saved.channel?.editAvailability, "available");

          world.server.mode = "down";
          yield* editMessage(setup, question, "Never saved");
          yield* waitForMessages((view) => view.channel?.edits[0]?.status === "failed");
          yield* messages.cancelMessageEdit(ada.id, engine, general.id, question.id);
          // Try again sent the failed request with its id; the newer text
          // went with a new one.
          assert.deepStrictEqual(editsSent(world), ["Offline edit", "Offline edit", "Never saved"]);
          const [offlineId, retriedId, neverId] = editIdsSent(world);
          assert.match(String(offlineId), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-/);
          assert.strictEqual(retriedId, offlineId);
          assert.notStrictEqual(neverId, offlineId);
          assert.match(String(neverId), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-/);
          // The server keeps the id of the edit that saved the text.
          assert.strictEqual(question.editId, offlineId);
          const cancelled = yield* messages.view;
          assert.deepStrictEqual(cancelled.channel?.edits, []);
          assert.strictEqual(textOf(cancelled, question), "Offline edit");
          // The failures were logged, never with the text.
          assert.isTrue(logged.some((line) => line.includes("Editing a message failed")));
          assert.isFalse(logged.some((line) => line.includes("Offline edit")));
          assert.isFalse(logged.some((line) => line.includes("Never saved")));
        }),
      );
    }),
  );

  it.effect(
    "shows the server's own sentence for a refused edit or delete, and Try again forgets it",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, question, engine, general } = setup;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const messages = yield* Messages;
            const answering = world.server.answer;
            const messagePath = `/api/workspaces/${engine}/channels/${general.id}/messages/${question.id}`;
            // As the server refuses a change of a message posted through
            // Zeke Sync with the bot off, and of one posted as its author
            // whose account is gone.
            world.server.answer = async (input, init) => {
              if (requestUrl(input).pathname !== messagePath) {
                return answering(input, init);
              }
              const refusal =
                init?.method === "PATCH"
                  ? { _tag: "WorkspaceActionNotAllowed", message: slackBotPostOffRefusal }
                  : { _tag: "SlackAccountNeeded", message: slackPostedAsYouRefusal };
              return new Response(JSON.stringify(refusal), {
                status: 403,
                headers: { "content-type": "application/json" },
              });
            };
            yield* editMessage(setup, question, "Changed");
            const failed = yield* waitForMessages(
              (view) => view.channel?.edits[0]?.status === "failed",
            );
            assert.deepStrictEqual(failed.channel?.edits, [
              {
                messageId: question.id,
                text: "Changed",
                status: "failed",
                problem: "not-allowed",
                refusal: slackBotPostOffRefusal,
              },
            ]);
            yield* messages.cancelMessageEdit(ada.id, engine, general.id, question.id);
            yield* messages.deleteMessage(ada.id, engine, general.id, question.id);
            const notDeleted = yield* waitForMessages(
              (view) => view.channel?.deletes[0]?.status === "failed",
            );
            assert.deepStrictEqual(notDeleted.channel?.deletes, [
              {
                messageId: question.id,
                status: "failed",
                problem: "slack-account",
                refusal: slackPostedAsYouRefusal,
              },
            ]);
            // Tried again, it is on its way with no sentence of the last refusal.
            world.server.answer = answering;
            yield* editMessage(setup, question, "Changed again");
            const saving = yield* messages.view;
            assert.notProperty(saving.channel?.edits[0] ?? {}, "refusal");
          }),
        );
      }),
  );

  it.effect(
    "shows each sentence of a moderator's delete the server could not do in Slack, and keeps the message",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, hello, engine, general } = setup;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const messages = yield* Messages;
            const answering = world.server.answer;
            const messagePath = `/api/workspaces/${engine}/channels/${general.id}/messages/${hello.id}`;
            for (const sentence of Object.values(slackModeratorDeleteRefusals)) {
              world.server.answer = async (input, init) =>
                requestUrl(input).pathname === messagePath
                  ? new Response(
                      JSON.stringify({ _tag: "WorkspaceActionNotAllowed", message: sentence }),
                      { status: 403, headers: { "content-type": "application/json" } },
                    )
                  : answering(input, init);
              // Ada owns the workspace: Grace's message is hers to delete.
              yield* messages.deleteMessage(ada.id, engine, general.id, hello.id);
              const notDeleted = yield* waitForMessages(
                (view) => view.channel?.deletes[0]?.status === "failed",
              );
              assert.deepStrictEqual(notDeleted.channel?.deletes, [
                {
                  messageId: hello.id,
                  status: "failed",
                  problem: "not-allowed",
                  refusal: sentence,
                },
              ]);
              assert.isDefined(
                notDeleted.channel?.messages.find((message) => message.id === hello.id),
              );
              yield* messages.cancelMessageDelete(ada.id, engine, general.id, hello.id);
              yield* waitForMessages((view) => view.channel?.deletes.length === 0);
            }
          }),
        );
      }),
  );

  it.effect("edits nothing but the person's own saved messages on screen", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, hello, engine, plans } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const messages = yield* Messages;
          yield* editMessage(setup, hello, "Mine now");
          // Another channel than the one on screen.
          yield* messages.editMessage(ada.id, engine, plans.id, question.id, "Elsewhere");
          // The text it already has.
          yield* editMessage(setup, question, "A question");
          yield* settleALot;
          assert.deepStrictEqual(editsSent(world), []);
          assert.deepStrictEqual((yield* messages.view).channel?.edits, []);
        }),
      );
    }),
  );

  it.effect("saves an empty text only for a message with files", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, messageRoutes, general } = setup;
      const withFile = messageRoutes.post(general, ada, "The plan, attached");
      withFile.files = [
        {
          id: crypto.randomUUID(),
          name: "plan.pdf",
          size: 2_400_077,
          kind: null,
          width: null,
          height: null,
          hasPreview: false,
        },
      ];
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          // A message with no file is deleted, never edited to nothing.
          yield* editMessage(setup, question, "   ");
          yield* settleALot;
          assert.deepStrictEqual(editsSent(world), []);
          // One with files loses its caption and keeps them.
          yield* editMessage(setup, withFile, "");
          const saved = yield* waitForMessages((view) => view.channel?.edits.length === 0);
          assert.deepStrictEqual(editsSent(world), [""]);
          assert.strictEqual(textOf(saved, withFile), "");
          assert.strictEqual(rowOf(saved, withFile)?.files?.length, 1);
        }),
      );
    }),
  );

  it.effect("saves an empty text for a copy whose files were not carried over", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, messageRoutes, general } = setup;
      const copy = messageRoutes.post(general, ada, "The plan, copied");
      copy.filesNotCopied = 2;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* editMessage(setup, copy, "");
          const saved = yield* waitForMessages((view) => view.channel?.edits.length === 0);
          assert.deepStrictEqual(editsSent(world), [""]);
          assert.strictEqual(textOf(saved, copy), "");
          assert.strictEqual(rowOf(saved, copy)?.filesNotCopied, 2);
        }),
      );
    }),
  );

  it.effect("ends an edit of a message gone, says so, and reads the channel again", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, messageRoutes } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          // Gone from the server (deleted, as a later change will do).
          messageRoutes.messages.splice(messageRoutes.messages.indexOf(question), 1);
          const readsBefore = world.server.requests.length;
          yield* editMessage(setup, question, "Too late");
          const ended = yield* waitForMessages((view) => view.notice !== null);
          assert.strictEqual(ended.notice, notices.editedMessageGone);
          assert.deepStrictEqual(ended.channel?.edits, []);
          yield* settleALot;
          assert.isTrue(
            world.server.requests
              .slice(readsBefore)
              .some(
                (request) => request.method === "GET" && request.path.includes("afterPosition="),
              ),
          );
        }),
      );
    }),
  );
});

describe("Changes from elsewhere", () => {
  it.effect(
    "are caught up by change once, and a page read before never puts the older text back",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, question, messageRoutes, general, plans } = setup;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            // Ada's other computer edits it.
            const change = messageRoutes.edit(question, "From the phone") ?? 0;
            tellChanged(setup, general.id, change);
            const caught = yield* waitForMessages(
              (view) => textOf(view, question) === "From the phone",
            );
            assert.strictEqual(rowOf(caught, question)?.change, 1);
            assert.deepStrictEqual(changeReads(world), ["?positions=1&changedAfter=0&limit=100"]);
            // The same notice again, late: nothing.
            tellChanged(setup, general.id, change);
            yield* settleALot;
            assert.lengthOf(changeReads(world), 1);

            // Away and back: the cached run holds the newer copy and knows its
            // changes, so nothing is asked again.
            yield* showChannel(setup, plans.id);
            const back = yield* showChannel(setup, general.id);
            assert.strictEqual(textOf(back, question), "From the phone");
            yield* settleALot;
            assert.lengthOf(changeReads(world), 1);
          }),
        );
      }),
  );

  it.effect("are caught up after a reconnect from the channels' latest changes", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, messageRoutes, engine, token } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const messages = yield* Messages;
          // The notice was lost while the socket was down.
          messageRoutes.edit(question, "Changed while asleep");
          yield* messages.catchUpWorkspace({ accountId: ada.id, token }, engine);
          const caught = yield* waitForMessages(
            (view) => textOf(view, question) === "Changed while asleep",
          );
          assert.isDefined(caught.channel);
          assert.deepStrictEqual(changeReads(world), ["?positions=1&changedAfter=0&limit=100"]);
          // Nothing changed since: the next check asks nothing.
          yield* messages.catchUpWorkspace({ accountId: ada.id, token }, engine);
          yield* settleALot;
          assert.lengthOf(changeReads(world), 1);
        }),
      );
    }),
  );

  it.effect("many changes of one message are one page of changes: the run stays", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, messageRoutes, engine, token } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const messages = yield* Messages;
          const changes = messageChangesMaxLimit * maxChangeCatchUpPages + 1;
          for (let index = 1; index <= changes; index += 1) {
            messageRoutes.edit(question, `Version ${index}`);
          }
          yield* messages.catchUpWorkspace({ accountId: ada.id, token }, engine);
          yield* waitForMessages((view) => textOf(view, question) === `Version ${changes}`);
          yield* settleALot;
          // Past 500 change numbers, yet one page: read, not replaced.
          assert.deepStrictEqual(changeReads(world), ["?positions=1&changedAfter=0&limit=100"]);
        }),
      );
    }),
  );

  it.effect("more than five pages of changed messages: the newest page replaces the run", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, general, messageRoutes, engine, token } = setup;
      const pages = maxChangeCatchUpPages;
      messageRoutes.postMany(general, grace, messageChangesMaxLimit * pages + 1);
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const messages = yield* Messages;
          const posted = messageRoutes.messagesOf(general.id).slice(2);
          for (const message of posted) {
            messageRoutes.edit(message, `Edited ${message.sequence}`);
          }
          const newest = posted.at(-1);
          if (newest === undefined) throw new Error("No message");
          const pagesBefore = world.server.requests.length;
          yield* messages.catchUpWorkspace({ accountId: ada.id, token }, engine);
          yield* waitForMessages((view) => textOf(view, newest) === `Edited ${newest.sequence}`);
          yield* settleALot;
          // Five pages, each saying more follow; then the newest page.
          assert.lengthOf(changeReads(world), pages);
          assert.isTrue(
            world.server.requests
              .slice(pagesBefore)
              .some(
                (request) =>
                  request.method === "GET" &&
                  request.path.endsWith("/messages?positions=1&limit=50"),
              ),
          );
        }),
      );
    }),
  );

  it.effect("finish an edit whose channel left the screen, into the cache", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, question, engine, general, plans } = setup;
      const held = holdRequests(
        world,
        `/api/workspaces/${engine}/channels/${general.id}/messages/${question.id}`,
      );
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          yield* editMessage(setup, question, "Saved away");
          yield* waitUntil("the edit out", () => held.held() === 1);
          yield* showChannel(setup, plans.id);
          held.release();
          yield* settleALot;
          // The cached run took the server's copy: it opens with it.
          const back = yield* showChannel(setup, general.id);
          assert.strictEqual(textOf(back, question), "Saved away");
          assert.deepStrictEqual(back.channel?.edits, []);
        }),
      );
    }),
  );

  it.effect(
    "follow a thread an edit named Ada in, from the changes' summaries, in the cache too",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, messageRoutes, general, plans } = setup;
        const plan = messageRoutes.post(general, grace, "A plan");
        const thoughts = messageRoutes.reply(plan, grace, "Thoughts?");
        const threadOf = (view: MessagesViewEncoded) => rowOf(view, plan)?.thread;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const before = yield* (yield* Messages).view;
            assert.strictEqual(threadOf(before)?.following, false);
            // Grace's edit of her plain reply names Ada: Ada follows the thread.
            const change = messageRoutes.edit(thoughts, `Thoughts, ${personToken(ada.id)}?`) ?? 0;
            tellChanged(setup, general.id, change);
            const followed = yield* waitForMessages((view) => threadOf(view)?.following === true);
            assert.strictEqual(threadOf(followed)?.hasNew, true);
            assert.deepStrictEqual(changeReads(world), ["?positions=1&changedAfter=0&limit=100"]);
            // The cached run holds it too: away and back, nothing read again.
            yield* showChannel(setup, plans.id);
            const back = yield* showChannel(setup, general.id);
            assert.strictEqual(threadOf(back)?.following, true);
          }),
        );
      }),
  );

  it.effect("are caught up after an older page says a change was missed", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, messageRoutes, engine, general } = setup;
      // More than a page, so there are older messages to load.
      messageRoutes.postMany(general, grace, 60);
      const newest = messageRoutes.messagesOf(general.id).at(-1);
      if (newest === undefined) throw new Error("No message");
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const messages = yield* Messages;
          // A shown message edited while its notice was lost: the older
          // page's latest change is the first to say so.
          messageRoutes.edit(newest, "Newest, fixed");
          assert.deepStrictEqual(changeReads(world), []);
          yield* messages.loadOlder(ada.id, engine, general.id);
          const caught = yield* waitForMessages((view) => textOf(view, newest) === "Newest, fixed");
          assert.strictEqual(rowOf(caught, newest)?.change, 1);
          assert.deepStrictEqual(changeReads(world), ["?positions=1&changedAfter=0&limit=100"]);
        }),
      );
    }),
  );
});

/**
 * Ada's world with a Slack history band in "general", as a link reserves
 * it: copied rows at the even sequences just under its top (so odd ones
 * inside the run stay free for a later copy), then five live messages. The
 * newest page then holds copied rows and the live ones, and its run starts
 * well inside the band.
 */
const bandWorld = () => {
  const setup = adaWorld();
  const top = setup.messageRoutes.reserveBand(setup.general, 5_000);
  for (let index = 60; index >= 1; index -= 1) {
    setup.messageRoutes.copyIntoBand(setup.general, top - 2 * index, `Copied ${index}`);
  }
  for (let index = 0; index < 5; index += 1) {
    setup.messageRoutes.post(setup.general, grace, `Live ${index}`);
  }
  return { ...setup, top };
};

/** Copies `count` rows far below the run on screen, as a long copy does. */
const copyFarBelow = (setup: ReturnType<typeof bandWorld>, count: number) => {
  for (let index = 0; index < count; index += 1) {
    setup.messageRoutes.copyIntoBand(setup.general, setup.top - 1_000 - index, `Older ${index}`);
  }
};

/** Tells Ada's app what the room tells after the Slack history copy wrote into "general". */
const tellCopied = (setup: ReturnType<typeof bandWorld>, change: number) => {
  for (const socket of setup.room.openSockets(setup.engine)) {
    socket.notify({
      _tag: "MessagesChanged",
      channelId: setup.general.id,
      change,
      countsChanged: true,
      deletedSequence: 1,
      copied: true,
    });
  }
};

/** How many newest pages of a channel Ada's app read (by position, no cursor and no `changedAfter`). */
const newestReads = (world: TestWorld) =>
  world.server.requests.filter(
    (request) =>
      request.method === "GET" && /\/messages\?positions=1(&limit=\d+)?$/.test(request.path),
  ).length;

describe("Messages the Slack history copy wrote", () => {
  it.effect(
    "a long copy below the run on screen is read through, says older messages exist, and never replaces the run",
    () =>
      Effect.gen(function* () {
        const setup = bandWorld();
        const { world, liveWorld, messageRoutes, general } = setup;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const first = (yield* (yield* Messages).view).channel?.messages[0]?.sequence ?? 0;
            assert.isAbove(first, setup.top - 200);
            const newestBefore = newestReads(world);
            // More pages of changes than `maxChangeCatchUpPages`, all below the run.
            copyFarBelow(setup, (maxChangeCatchUpPages + 2) * messageChangesMaxLimit);
            tellCopied(setup, messageRoutes.latestChangeOf(general.id));
            yield* settleALot;
            assert.isAbove(changeReads(world).length, maxChangeCatchUpPages);
            assert.strictEqual(newestReads(world), newestBefore);
            const after = (yield* (yield* Messages).view).channel;
            assert.strictEqual(after?.messages[0]?.sequence, first);
            assert.isTrue(after?.hasOlder);
          }),
        );
      }),
  );

  it.effect(
    "an edit after a long copy below the run, its notice lost, catches up without replacing the run",
    () =>
      Effect.gen(function* () {
        const setup = bandWorld();
        const { world, liveWorld, messageRoutes, general } = setup;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const first = (yield* (yield* Messages).view).channel?.messages[0]?.sequence ?? 0;
            const newestBefore = newestReads(world);
            copyFarBelow(setup, (maxChangeCatchUpPages + 2) * messageChangesMaxLimit);
            const live = messageRoutes
              .messagesOf(general.id)
              .find((entry) => entry.text === "Live 4");
            if (live === undefined) throw new Error("No live message");
            const change = messageRoutes.edit(live, "Live 4, fixed");
            tellChanged(setup, general.id, change ?? 0);
            const caught = yield* waitForMessages(
              (view) =>
                view.channel?.messages.some((entry) => entry.text === "Live 4, fixed") ?? false,
            );
            assert.strictEqual(caught.channel?.messages[0]?.sequence, first);
            assert.strictEqual(newestReads(world), newestBefore);
          }),
        );
      }),
  );

  it.effect(
    "a notice that covers rows inside the run as well as below it adds the ones inside",
    () =>
      Effect.gen(function* () {
        const setup = bandWorld();
        const { world, liveWorld, messageRoutes, general } = setup;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const first = (yield* (yield* Messages).view).channel?.messages[0]?.sequence ?? 0;
            copyFarBelow(setup, 300);
            // A free sequence, at a position inside the run (by time, just
            // before the first live message): a broadcast copied with its thread.
            const live = messageRoutes.messagesOf(general.id).find((m) => m.text === "Live 0");
            messageRoutes.copyIntoBand(
              general,
              first + 1,
              "Copied late, inside",
              (live?.position ?? 0) - 1,
            );
            tellCopied(setup, messageRoutes.latestChangeOf(general.id));
            const caught = yield* waitForMessages(
              (view) =>
                view.channel?.messages.some((entry) => entry.text === "Copied late, inside") ??
                false,
            );
            assert.strictEqual(caught.channel?.messages[0]?.sequence, first);
            assert.isTrue(caught.channel?.hasOlder);
          }),
        );
      }),
  );
});

describe("Answers by position in a channel drawn by time", () => {
  it.effect(
    "an edit's, a delete's and a reaction's answer leave each row in its place, in the cache too",
    () =>
      Effect.gen(function* () {
        // Ada's question has a reply, so its delete keeps it as deleted;
        // Slack's history copied after a link sits between the messages by time.
        const setup = adaWorld();
        const { world, liveWorld, messageRoutes, general, question, engine } = setup;
        messageRoutes.reply(question, grace, "An answer");
        const own = messageRoutes.post(general, ada, "Mine");
        const top = messageRoutes.reserveBand(general, 100, "general");
        messageRoutes.copyIntoBand(general, top - 1, "From Slack, before the question", 15);
        messageRoutes.copyIntoBand(general, top - 2, "From Slack, before mine", 35);
        const [before, after] = yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const messages = yield* Messages;
            const loaded = yield* messages.view;
            yield* editMessage(setup, own, "Mine, edited");
            yield* waitForMessages((view) => textOf(view, own) === "Mine, edited");
            yield* Effect.flatten(
              messages.setReaction(ada.id, engine, general.id, own.id, "👍", true),
            );
            yield* messages.deleteMessage(ada.id, engine, general.id, question.id);
            yield* waitForMessages(
              (view) =>
                view.channel?.messages.some(
                  (message) => message.id === question.id && message.deleted,
                ) ?? false,
            );
            return [loaded, yield* messages.view] as const;
          }),
        );
        // Each row keeps its place by time: the answers' positions are the
        // ones held, and nothing moved.
        assert.deepStrictEqual(
          after.channel?.messages.map((message) => message.position),
          before.channel?.messages.map((message) => message.position),
        );
        assert.deepStrictEqual(textsOf(before), [
          "Hello",
          "From Slack, before the question",
          "A question",
          "From Slack, before mine",
          "Mine",
          "",
        ]);
        assert.deepStrictEqual(textsOf(after), [
          "Hello",
          "From Slack, before the question",
          "",
          "From Slack, before mine",
          "Mine, edited",
          "",
        ]);
        assert.isTrue(after.channel?.messages[2]?.deleted);
        assert.lengthOf(
          after.channel?.messages.find((message) => message.id === own.id)?.reactions ?? [],
          1,
        );
      }),
  );
});
