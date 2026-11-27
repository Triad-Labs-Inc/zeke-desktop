import { assert, describe, it } from "@effect/vitest";
import { MessagesView } from "@zeke/shared";
import { Effect, Schema } from "effect";
import { IpcChannel } from "../src/ipc.ts";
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

const withHandlers = <A, E>(
  world: TestWorld,
  use: (handlers: Effect.Success<typeof makeMessagesIpcHandlers>) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces((view) => view.accounts.every((list) => list.status !== "loading"));
    yield* waitForChannels((view) => view.workspace?.status === "loaded");
    yield* waitForMessages((view) => view.channel?.status === "loaded");
    return yield* use(yield* makeMessagesIpcHandlers);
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
    (request) => request.method === "POST" && request.path.endsWith("/messages"),
  );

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
          yield* handlers[IpcChannel.sendMessage]({ ...onScreen, text: "Hi Grace" });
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

  it.effect("send a failed message again with the window's arguments, carrying no text", () =>
    Effect.gen(function* () {
      const { world, engine, general, messageRoutes } = adaWorld();
      const [failed, retried] = yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          const onScreen = { accountId: ada.id, workspaceId: engine, channelId: general.id };
          world.server.mode = "down";
          const afterFailure = yield* handlers[IpcChannel.sendMessage]({
            ...onScreen,
            text: "Again",
          });
          world.server.mode = "up";
          return [afterFailure, yield* handlers[IpcChannel.retryUnsentMessage](onScreen)] as const;
        }),
      );
      assert.strictEqual(failed.channel?.unsent?.status, "failed");
      assert.isNull(retried.channel?.unsent);
      assert.strictEqual(posts(world).length, 2);
      assert.deepStrictEqual(
        messageRoutes.messagesOf(general.id).map((message) => message.text),
        ["Hello", "Again"],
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
          ]) {
            yield* handlers[IpcChannel.sendMessage](input);
          }
          for (const input of [undefined, { ...onScreen, channelId: 1 }, "older"]) {
            yield* handlers[IpcChannel.loadOlderMessages](input);
          }
          for (const input of [undefined, { ...onScreen, channelId: "not-a-uuid" }, "again"]) {
            yield* handlers[IpcChannel.retryUnsentMessage](input);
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
      assert.deepStrictEqual(world.browser.opened, []);
      assert.deepStrictEqual(views[1], views[0]);
      assert.isFalse(world.server.requests.some((request) => request.path.includes("before=")));
    }),
  );
});
