import { assert, describe, it } from "@effect/vitest";
import { MessagesView } from "@zeke/shared";
import { Effect, Layer, Schema } from "effect";
import { IpcChannel } from "../src/ipc.ts";
import { ComposerChoices } from "../src/main/composer/ComposerChoices.ts";
import { MessageLinks } from "../src/main/messageLinks/MessageLinks.ts";
import type { Messages } from "../src/main/messages/Messages.ts";
import { makeMessagesIpcHandlers } from "../src/main/messages/messagesIpc.ts";
import {
  ada,
  grace,
  makeWorld,
  sealForTest,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import { installChannelRoutes, makeChannelsWorld, waitForChannels } from "./channelsFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import {
  answerSendsWith,
  installMessageRoutes,
  makeMessagesWorld,
  messagesLayer,
  waitForMessages,
} from "./messagesFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

/** Ada signed in, owning a workspace with Grace as a member; "general" has one message. */
const adaWorld = () => {
  const world = makeWorld();
  installMemberRoutes(world.server);
  const routes = installChannelRoutes(world.server);
  const messageRoutes = installMessageRoutes(world.server, routes);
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
  return { world, token, engine, general, messageRoutes };
};

/** Makes the server answer the next `count` sends with 403, saving nothing. */
const refuseNextSends = (world: TestWorld, count: number) =>
  answerSendsWith(world.server, 403, { count });

/** The reactions counted toward the quick reactions, by emoji, in order. */
const counted: Array<string> = [];
/** When set, each count waits for it, as a slow write of `composer.json` would. */
const countGate: { held: Promise<void> | undefined } = { held: undefined };

/** The message box's choices, counting reactions into {@link counted}. */
const countingComposerChoices = Layer.succeed(
  ComposerChoices,
  ComposerChoices.of({
    view: Effect.die("not used"),
    setFormattingShown: () => Effect.void,
    rememberEmoji: () => Effect.void,
    rememberReaction: (emoji) =>
      Effect.promise(() => countGate.held ?? Promise.resolve()).pipe(
        Effect.andThen(Effect.sync(() => void counted.push(emoji))),
      ),
  }),
);

/** Message links that take no link, so every one goes to the browser (`MessageLinks.test.ts` has the rest). */
const noMessageLinks = Layer.succeed(
  MessageLinks,
  MessageLinks.of({ open: () => Effect.succeed(false), copy: () => Effect.succeed(false) }),
);

const withHandlers = <A, E>(
  world: TestWorld,
  use: (handlers: Effect.Success<typeof makeMessagesIpcHandlers>) => Effect.Effect<A, E, Messages>,
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces((view) => view.accounts.every((list) => list.status !== "loading"));
    yield* waitForChannels((view) => view.workspace?.status === "loaded");
    yield* waitForMessages((view) => view.channel?.status === "loaded");
    counted.length = 0;
    return yield* use(
      yield* makeMessagesIpcHandlers.pipe(
        Effect.provide(Layer.mergeAll(countingComposerChoices, noMessageLinks)),
      ),
    );
  }).pipe(
    Effect.provide(
      messagesLayer(
        world,
        makeWorkspacesWorld(),
        makeMembersWorld(),
        makeChannelsWorld(),
        makeMessagesWorld(),
      ),
    ),
  );

/** The message requests that would post something. */
const posts = (world: TestWorld) =>
  world.server.requests.filter(
    (request) => request.method === "POST" && request.path.split("?")[0]?.endsWith("/messages"),
  );

/** A Slack file of a message, left in Slack, at `position`, with the Slack address `address`. */
const card = (position: number, address: string | null) => ({
  position,
  name: `file ${position}`,
  size: 300_000_000,
  state: "in-slack" as const,
  link: address,
});

describe("Messages IPC handlers", () => {
  it.effect("answer with a MessagesView the shared Schema decodes, holding no token", () =>
    Effect.gen(function* () {
      const { world, token, general } = adaWorld();
      const encoded = yield* withHandlers(world, (handlers) =>
        handlers[IpcChannel.getMessages](undefined),
      );
      const view = yield* Schema.decodeUnknownEffect(MessagesView)(encoded);
      assert.strictEqual(view.channel?.channelId, general.id);
      assert.deepStrictEqual(
        view.channel?.messages.map((message) => message.text),
        ["Hello"],
      );
      assert.notInclude(JSON.stringify(encoded), token);
    }),
  );

  it.effect("send, refresh, load older and open links with the window's arguments", () =>
    Effect.gen(function* () {
      const { world, engine, general } = adaWorld();
      const view = yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          const onScreen = { accountId: ada.id, workspaceId: engine, channelId: general.id };
          const queued = yield* handlers[IpcChannel.sendMessage]({
            ...onScreen,
            text: "Hi Grace",
            reply: null,
          });
          // Queued at once, sent in the background; the answer says so.
          assert.strictEqual(queued.outcome, "queued");
          assert.deepStrictEqual(
            queued.view.channel?.unsent.map((row) => row.text),
            ["Hi Grace"],
          );
          // Another channel than the one on screen: nothing is queued, and
          // the answer says why, so the text box keeps the text.
          const elsewhere = yield* handlers[IpcChannel.sendMessage]({
            ...onScreen,
            channelId: crypto.randomUUID(),
            text: "Wrong place",
            reply: null,
          });
          assert.strictEqual(elsewhere.outcome, "not-on-screen");
          yield* waitForMessages((current) => current.unsentCounts.length === 0);
          yield* handlers[IpcChannel.loadOlderMessages](onScreen);
          yield* handlers[IpcChannel.openMessageLink]("https://example.com/");
          return yield* handlers[IpcChannel.refreshMessages](undefined);
        }),
      );
      assert.deepStrictEqual(
        view.channel?.messages.map((message) => message.text),
        ["Hello", "Hi Grace"],
      );
      assert.deepStrictEqual(world.browser.opened, ["https://example.com/"]);
    }),
  );

  it.effect("open in Slack only the Slack address held for a message on screen, by its id", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const withAddress = (openInSlack: string) => {
        const message = messageRoutes.post(general, grace, "Deploy finished");
        message.openInSlack = openInSlack;
        return message;
      };
      const slack = withAddress("https://example-team.slack.com/archives/C0000GEN01/p1700000100");
      const elsewhere = withAddress("https://example.com/archives/C0000GEN01/p1700000100");
      const lookalike = withAddress("https://example.com.slack.com.example.org/archives");
      const plain = withAddress("http://example-team.slack.com/archives");
      const withUser = withAddress("https://someone@example-team.slack.com/archives");
      const none = messageRoutes.post(general, grace, "No address");
      yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          yield* handlers[IpcChannel.refreshMessages](undefined);
          yield* waitForMessages((view) => (view.channel?.messages.length ?? 0) === 7);
          const onScreen = { accountId: ada.id, workspaceId: engine, channelId: general.id };
          for (const message of [elsewhere, lookalike, plain, withUser, none]) {
            yield* handlers[IpcChannel.openInSlack]({ ...onScreen, messageId: message.id });
          }
          // Another channel than the one on screen, and a message not held.
          yield* handlers[IpcChannel.openInSlack]({
            ...onScreen,
            channelId: crypto.randomUUID(),
            messageId: slack.id,
          });
          yield* handlers[IpcChannel.openInSlack]({
            ...onScreen,
            messageId: crypto.randomUUID(),
          });
          // The window cannot hand it an address.
          yield* handlers[IpcChannel.openInSlack]("https://example-team.slack.com/");
          assert.deepStrictEqual(world.browser.opened, []);
          yield* handlers[IpcChannel.openInSlack]({ ...onScreen, messageId: slack.id });
        }),
      );
      assert.deepStrictEqual(world.browser.opened, [
        "https://example-team.slack.com/archives/C0000GEN01/p1700000100",
      ]);
    }),
  );

  it.effect("send to Slack again only a message on screen that shows as not sent, by its id", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const notSent = messageRoutes.post(general, ada, "Did not reach Slack");
      messageRoutes.markSlackNotSent(notSent, ada, "unavailable");
      const fine = messageRoutes.post(general, ada, "Reached Slack");
      const asked = () =>
        world.server.requests.filter((request) => request.path.endsWith("/slack-retry"));
      yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          yield* handlers[IpcChannel.refreshMessages](undefined);
          yield* waitForMessages((view) =>
            (view.channel?.messages ?? []).some((message) => message.slackNotSent === true),
          );
          const onScreen = { accountId: ada.id, workspaceId: engine, channelId: general.id };
          // A message that shows no line, one not held, another channel, and
          // something that is no message reference: nothing is asked.
          yield* handlers[IpcChannel.retrySlackSync]({ ...onScreen, messageId: fine.id });
          yield* handlers[IpcChannel.retrySlackSync]({
            ...onScreen,
            messageId: crypto.randomUUID(),
          });
          yield* handlers[IpcChannel.retrySlackSync]({
            ...onScreen,
            channelId: crypto.randomUUID(),
            messageId: notSent.id,
          });
          yield* handlers[IpcChannel.retrySlackSync]("not a message").pipe(Effect.ignore);
          assert.strictEqual(asked().length, 0);
          yield* handlers[IpcChannel.retrySlackSync]({ ...onScreen, messageId: notSent.id });
        }),
      );
      assert.strictEqual(asked().length, 1);
    }),
  );

  it.effect(
    "open in Slack only the Slack address held for a Slack file on screen, by its position",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const link = "https://example-team.slack.com/files/U0000GRACE/F0000PLAN1/plan.key";
        const withFiles = messageRoutes.post(general, grace, "");
        withFiles.slackFiles = [
          { ...card(0, null), state: "copying" },
          card(1, link),
          card(2, "https://example.com/files/plan.key"),
          card(3, "http://example-team.slack.com/files/plan.key"),
        ];
        // A deleted message keeps its row while its thread has a reply, never its files.
        const deleted = messageRoutes.post(general, grace, "Gone");
        deleted.slackFiles = [card(0, link)];
        messageRoutes.reply(deleted, grace, "A reply");
        messageRoutes.remove(deleted);
        yield* withHandlers(world, (handlers) =>
          Effect.gen(function* () {
            const loaded = yield* handlers[IpcChannel.refreshMessages](undefined);
            const view = yield* waitForMessages(
              (current) => (current.channel?.messages.length ?? 0) === 3,
            );
            void loaded;
            // Only an address that opens Slack reaches the view.
            assert.deepStrictEqual(
              view.channel?.messages
                .find((message) => message.id === withFiles.id)
                ?.slackFiles?.map((file) => file.link !== null),
              [false, true, false, false],
            );
            const onScreen = { accountId: ada.id, workspaceId: engine, channelId: general.id };
            for (const position of [0, 2, 3, 4]) {
              yield* handlers[IpcChannel.openSlackFile]({
                ...onScreen,
                messageId: withFiles.id,
                position,
              });
            }
            yield* handlers[IpcChannel.openSlackFile]({
              ...onScreen,
              messageId: deleted.id,
              position: 0,
            });
            // Another channel than the one on screen, and a message not held.
            yield* handlers[IpcChannel.openSlackFile]({
              ...onScreen,
              channelId: crypto.randomUUID(),
              messageId: withFiles.id,
              position: 1,
            });
            yield* handlers[IpcChannel.openSlackFile]({
              ...onScreen,
              messageId: crypto.randomUUID(),
              position: 1,
            });
            // A position that is not one, and an address from the window.
            for (const position of [10, -1, 1.5, "1"]) {
              yield* handlers[IpcChannel.openSlackFile]({
                ...onScreen,
                messageId: withFiles.id,
                position,
              });
            }
            yield* handlers[IpcChannel.openSlackFile](link);
            assert.deepStrictEqual(world.browser.opened, []);
            yield* handlers[IpcChannel.openSlackFile]({
              ...onScreen,
              messageId: withFiles.id,
              position: 1,
            });
          }),
        );
        assert.deepStrictEqual(world.browser.opened, [link]);
      }),
  );

  it.effect(
    "open in Slack a Slack file of a reply in the open thread, and say so when the browser does not open it",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const link = "https://example-team.slack.com/files/U0000GRACE/F0000NOTE1/notes.txt";
        const parent = messageRoutes.post(general, grace, "Agenda");
        const reply = messageRoutes.reply(parent, grace, "");
        reply.slackFiles = [card(0, link)];
        const notice = yield* withHandlers(world, (handlers) =>
          Effect.gen(function* () {
            const onScreen = { accountId: ada.id, workspaceId: engine, channelId: general.id };
            // A reply only in its thread is held once the thread is open.
            yield* handlers[IpcChannel.openSlackFile]({
              ...onScreen,
              messageId: reply.id,
              position: 0,
            });
            assert.deepStrictEqual(world.browser.opened, []);
            yield* handlers[IpcChannel.openThread]({
              ...onScreen,
              parentMessageId: parent.id,
            });
            yield* waitForMessages((view) => view.channel?.thread?.replies.length === 1);
            yield* handlers[IpcChannel.openSlackFile]({
              ...onScreen,
              messageId: reply.id,
              position: 0,
            });
            assert.deepStrictEqual(world.browser.opened, [link]);
            world.browser.fail = true;
            yield* handlers[IpcChannel.openSlackFile]({
              ...onScreen,
              messageId: reply.id,
              position: 0,
            });
            const view = yield* waitForMessages((current) => current.notice !== null);
            return view.notice;
          }),
        );
        assert.strictEqual(notice, "Zeke could not open that link.");
      }),
  );

  it.effect("retry and delete a refused message by its id, carrying no text", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const [refused, retried, deleted] = yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          const onScreen = { accountId: ada.id, workspaceId: engine, channelId: general.id };
          refuseNextSends(world, 2);
          yield* handlers[IpcChannel.sendMessage]({ ...onScreen, text: "Again", reply: null });
          yield* handlers[IpcChannel.sendMessage]({ ...onScreen, text: "Gone", reply: null });
          const afterRefusal = yield* waitForMessages(
            (view) => view.channel?.unsent.filter((row) => row.status === "not-sent").length === 2,
          );
          const [again, gone] = afterRefusal.channel?.unsent ?? [];
          yield* handlers[IpcChannel.retryUnsentMessage]({
            ...onScreen,
            clientMessageId: again?.clientMessageId,
          });
          const afterRetry = yield* waitForMessages((view) => view.channel?.unsent.length === 1);
          const afterDelete = yield* handlers[IpcChannel.deleteUnsentMessage]({
            ...onScreen,
            clientMessageId: gone?.clientMessageId,
          });
          return [afterRefusal, afterRetry, afterDelete] as const;
        }),
      );
      assert.strictEqual(refused.channel?.unsent.length, 2);
      assert.deepStrictEqual(
        retried.channel?.unsent.map((row) => row.text),
        ["Gone"],
      );
      assert.deepStrictEqual(deleted.channel?.unsent, []);
      assert.strictEqual(posts(world).length, 3);
      assert.deepStrictEqual(
        messageRoutes.messagesOf(general.id).map((message) => message.text),
        ["Hello", "Again"],
      );
    }),
  );

  it.effect("let an empty edit through to Messages, which saves it for a message with files", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const withFile = messageRoutes.post(general, ada, "The plan, attached");
      withFile.files = [
        {
          id: crypto.randomUUID(),
          name: "plan.pdf",
          size: 1_000,
          kind: null,
          width: null,
          height: null,
          hasPreview: false,
        },
      ];
      const view = yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          yield* handlers[IpcChannel.editMessage]({
            accountId: ada.id,
            workspaceId: engine,
            channelId: general.id,
            messageId: withFile.id,
            text: "",
          });
          return yield* waitForMessages(
            (current) =>
              current.channel?.messages.find((message) => message.id === withFile.id)?.text === "",
          );
        }),
      );
      assert.strictEqual(
        view.channel?.messages.find((message) => message.id === withFile.id)?.files?.length,
        1,
      );
      assert.strictEqual(
        world.server.requests.filter((request) => request.method === "PATCH").length,
        1,
      );
    }),
  );

  it.effect("refuse bad arguments before anything is sent or opened", () =>
    Effect.gen(function* () {
      const { world, engine, general } = adaWorld();
      const onScreen = { accountId: ada.id, workspaceId: engine, channelId: general.id };
      const views = yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          const before = yield* handlers[IpcChannel.getMessages](undefined);
          for (const input of [
            undefined,
            "Hi",
            { ...onScreen },
            { ...onScreen, text: "" },
            { ...onScreen, text: "   " },
            { ...onScreen, text: "x".repeat(10_001) },
            { ...onScreen, text: "nul \u0000 inside" },
            { ...onScreen, text: 42 },
            { ...onScreen, channelId: "not-a-uuid", text: "Hi" },
            { ...onScreen, workspaceId: 7, text: "Hi" },
            { ...onScreen, accountId: "", text: "Hi" },
            // A reply needs a parent that is a message id, and the flag.
            {
              ...onScreen,
              text: "Hi",
              reply: { parentMessageId: "not-a-uuid", alsoInChannel: false },
            },
            { ...onScreen, text: "Hi", reply: { parentMessageId: crypto.randomUUID() } },
          ]) {
            assert.strictEqual(
              (yield* handlers[IpcChannel.sendMessage](input)).outcome,
              "not-valid",
            );
          }
          for (const input of [undefined, { ...onScreen, channelId: 1 }, "older"]) {
            yield* handlers[IpcChannel.loadOlderMessages](input);
            yield* handlers[IpcChannel.retryAllUnsent](input);
          }
          for (const input of [
            undefined,
            { ...onScreen },
            { ...onScreen, clientMessageId: "not-a-uuid" },
            { ...onScreen, channelId: "not-a-uuid", clientMessageId: crypto.randomUUID() },
            "again",
          ]) {
            yield* handlers[IpcChannel.retryUnsentMessage](input);
            yield* handlers[IpcChannel.deleteUnsentMessage](input);
          }
          for (const input of [
            undefined,
            { ...onScreen },
            { ...onScreen, messageId: "not-a-uuid", text: "Hi" },
            { ...onScreen, messageId: crypto.randomUUID(), text: "" },
            { ...onScreen, messageId: crypto.randomUUID(), text: "x".repeat(10_001) },
            { ...onScreen, channelId: 1, messageId: crypto.randomUUID(), text: "Hi" },
            "edit",
          ]) {
            yield* handlers[IpcChannel.editMessage](input);
            yield* handlers[IpcChannel.retryMessageEdit](input);
            yield* handlers[IpcChannel.cancelMessageEdit](input);
            yield* handlers[IpcChannel.deleteMessage](input);
            yield* handlers[IpcChannel.retryMessageDelete](input);
            yield* handlers[IpcChannel.cancelMessageDelete](input);
          }
          for (const input of [
            undefined,
            { accountId: ada.id },
            { accountId: ada.id, clientMessageIds: ["not-a-uuid"] },
            { accountId: ada.id, clientMessageIds: crypto.randomUUID() },
            {
              accountId: ada.id,
              clientMessageIds: Array.from({ length: 501 }, () => crypto.randomUUID()),
            },
          ]) {
            yield* handlers[IpcChannel.deleteGoneUnsent](input);
          }
          for (const input of [
            undefined,
            42,
            { url: "https://example.com/" },
            `https://example.com/${"a".repeat(2001)}`,
          ]) {
            yield* handlers[IpcChannel.openMessageLink](input);
          }
          return [before, yield* handlers[IpcChannel.getMessages](undefined)] as const;
        }),
      );
      assert.deepStrictEqual(posts(world), []);
      assert.isFalse(world.server.requests.some((request) => request.method === "PATCH"));
      assert.isFalse(world.server.requests.some((request) => request.method === "DELETE"));
      assert.deepStrictEqual(world.browser.opened, []);
      assert.deepStrictEqual(views[1], views[0]);
      assert.isFalse(world.server.requests.some((request) => request.path.includes("before=")));
    }),
  );
  it.effect(
    "take a reaction's emoji by its shape, leave the rest to the server, and count the adds",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const hello = messageRoutes.messagesOf(general.id)[0];
        if (hello === undefined) throw new Error("No message");
        yield* withHandlers(world, (handlers) =>
          Effect.gen(function* () {
            const onScreen = { accountId: ada.id, workspaceId: engine, channelId: general.id };
            for (const input of [
              undefined,
              { ...onScreen, messageId: hello.id, emoji: "👍" },
              { ...onScreen, messageId: hello.id, emoji: "", on: true },
              { ...onScreen, messageId: hello.id, emoji: "x".repeat(33), on: true },
              { ...onScreen, messageId: hello.id, emoji: "👍\u0007", on: true },
              { ...onScreen, messageId: hello.id, emoji: "\uD83D", on: true },
              { ...onScreen, messageId: hello.id, emoji: 128077, on: true },
              { ...onScreen, messageId: "not-a-uuid", emoji: "👍", on: true },
              { ...onScreen, messageId: hello.id, emoji: "👍", on: "yes" },
            ]) {
              yield* handlers[IpcChannel.setReaction](input);
              yield* handlers[IpcChannel.retryReaction](input);
              yield* handlers[IpcChannel.dismissReactionFailure](input);
            }
            assert.isFalse(
              world.server.requests.some((request) => request.path.includes("/reactions/")),
            );
            assert.deepStrictEqual(counted, []);
            // The count waits for a slow write; the answer does not.
            const write = Promise.withResolvers<void>();
            countGate.held = write.promise;
            const shown = Schema.decodeUnknownSync(MessagesView)(
              yield* handlers[IpcChannel.setReaction]({
                ...onScreen,
                messageId: hello.id,
                emoji: "❤️",
                on: true,
              }),
            );
            assert.deepStrictEqual(
              shown.channel?.messages[0]?.reactions.map((reaction) => reaction.emoji),
              ["❤️"],
            );
            assert.deepStrictEqual(counted, []);
            countGate.held = undefined;
            write.resolve();
            // A press that sends an add counts toward the quick reactions.
            yield* waitForMessages(() => counted.length > 0);
            assert.deepStrictEqual(counted, ["❤️"]);
            yield* waitForMessages(() => hello.reactions.length === 1);
            assert.deepStrictEqual(
              hello.reactions.map((reaction) => reaction.emoji),
              ["❤️"],
            );
            // Pressing it on again sends nothing, and counts nothing; taking
            // it back counts nothing either.
            yield* waitForMessages(
              (view) => view.channel?.messages[0]?.reactions[0]?.reacted === true,
            );
            const press = { ...onScreen, messageId: hello.id, emoji: "❤️" };
            yield* handlers[IpcChannel.setReaction]({ ...press, on: true });
            yield* handlers[IpcChannel.setReaction]({ ...press, on: false });
            yield* waitForMessages(() => hello.reactions.length === 0);
            assert.deepStrictEqual(counted, ["❤️"]);
            // Text, or the heart without FE0F, has the shape of a pill's
            // emoji: it goes, and the server's rule refuses it.
            yield* handlers[IpcChannel.setReaction]({ ...press, emoji: "ok", on: true });
            yield* waitForMessages(
              (view) =>
                view.channel?.reactionFailures.some((failure) => failure.emoji === "ok") === true,
            );
            assert.deepStrictEqual(counted, ["❤️"]);
            // An add that fails, offline here, is not counted either: only
            // one the server took.
            world.server.mode = "down";
            yield* handlers[IpcChannel.setReaction]({ ...press, emoji: "🎉", on: true });
            yield* waitForMessages(
              (view) =>
                view.channel?.reactionFailures.some((failure) => failure.emoji === "🎉") === true,
            );
            assert.deepStrictEqual(counted, ["❤️"]);
            world.server.mode = "up";
            yield* handlers[IpcChannel.retryReaction]({ ...press, emoji: "🎉" });
            yield* waitForMessages(() => hello.reactions.length === 1);
            // Try again is not a press of the bar: it counts nothing.
            assert.deepStrictEqual(counted, ["❤️"]);
          }),
        );
      }),
  );

  it.effect(
    "send a press of a pill whose emoji this runtime does not know, showing a refusal as a failure",
    () =>
      Effect.gen(function* () {
        const { world, engine, general, messageRoutes } = adaWorld();
        const hello = messageRoutes.messagesOf(general.id)[0];
        if (hello === undefined) throw new Error("No message");
        // A code point no Unicode this runtime knows names: a newer
        // server's emoji, stored by Grace.
        const newer = "\u{1FAF9}";
        messageRoutes.react(hello, grace, newer, true);
        yield* withHandlers(world, (handlers) =>
          Effect.gen(function* () {
            const press = {
              accountId: ada.id,
              workspaceId: engine,
              channelId: general.id,
              messageId: hello.id,
              emoji: newer,
            };
            yield* waitForMessages(
              (view) => view.channel?.messages[0]?.reactions[0]?.emoji === newer,
            );
            // A server whose runtime does not know it either refuses it: the
            // press is sent, and its failure shows, with the pill as it was.
            yield* handlers[IpcChannel.setReaction]({ ...press, on: true });
            const refused = yield* waitForMessages(
              (view) => (view.channel?.reactionFailures.length ?? 0) > 0,
            );
            assert.deepStrictEqual(refused.channel?.reactionFailures, [
              { messageId: hello.id, emoji: newer, on: true, problem: "not-done" },
            ]);
            assert.deepStrictEqual(
              refused.channel?.messages[0]?.reactions.map((reaction) => [
                reaction.count,
                reaction.reacted,
              ]),
              [[1, false]],
            );
            // The server that stored it takes it: Try again.
            messageRoutes.hooks.newerEmoji.add(newer);
            yield* handlers[IpcChannel.retryReaction](press);
            yield* waitForMessages(
              (view) =>
                view.channel?.reactionFailures.length === 0 &&
                view.channel.messages[0]?.reactions[0]?.count === 2,
            );
            // Taken back with no connection: the failure is dismissed.
            world.server.mode = "down";
            yield* handlers[IpcChannel.setReaction]({ ...press, on: false });
            yield* waitForMessages((view) => view.channel?.reactionFailures.length === 1);
            const dismissed = yield* handlers[IpcChannel.dismissReactionFailure](press);
            assert.deepStrictEqual(dismissed.channel?.reactionFailures, []);
            assert.deepStrictEqual(
              world.server.requests
                .filter((request) => request.path.includes("/reactions/"))
                .map((request) => request.method),
              ["PUT", "PUT", "DELETE"],
            );
            // An emoji the quick reactions cannot hold is never counted.
            assert.deepStrictEqual(counted, []);
          }),
        );
      }),
  );
});
