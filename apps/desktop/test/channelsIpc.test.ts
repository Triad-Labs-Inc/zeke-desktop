import { assert, describe, it } from "@effect/vitest";
import { ChannelsView } from "@zeke/shared";
import { Effect, Schema } from "effect";
import { IpcChannel } from "../src/ipc.ts";
import { makeChannelsIpcHandlers } from "../src/main/channels/channelsIpc.ts";
import {
  ada,
  grace,
  makeWorld,
  sealForTest,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import {
  channelsLayer,
  installChannelRoutes,
  makeChannelsWorld,
  waitForChannels,
} from "./channelsFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

/** Ada signed in, owning a workspace with Grace as a member, and #design with both. */
const adaWorld = () => {
  const world = makeWorld();
  installMemberRoutes(world.server);
  const routes = installChannelRoutes(world.server);
  const token = world.server.addSession(ada);
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [{ ...ada, encryptedToken: sealForTest(token) }],
  });
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, "owner"],
    [grace, "member"],
  ]);
  const design = routes.addChannel(engine, "design", "public", [ada, grace]);
  return { world, routes, token, engine, design };
};

const withHandlers = <A, E>(
  world: TestWorld,
  use: (handlers: Effect.Success<typeof makeChannelsIpcHandlers>) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces((view) => view.accounts.every((list) => list.status !== "loading"));
    yield* waitForChannels((view) => view.workspace?.status === "loaded");
    return yield* use(yield* makeChannelsIpcHandlers);
  }).pipe(
    Effect.provide(
      channelsLayer(world, makeWorkspacesWorld(), makeMembersWorld(), makeChannelsWorld()),
    ),
  );

/** The channel requests that would change something. */
const writes = (world: TestWorld) =>
  world.server.requests.filter(
    (request) => request.method !== "GET" && request.path.includes("/channels"),
  );

describe("Channels IPC handlers", () => {
  it.effect("answer with a ChannelsView the shared Schema decodes, holding no token", () =>
    Effect.gen(function* () {
      const { world, token, engine } = adaWorld();
      const encoded = yield* withHandlers(world, (handlers) =>
        handlers[IpcChannel.getChannels](undefined),
      );
      const view = yield* Schema.decodeUnknownEffect(ChannelsView)(encoded);
      assert.strictEqual(view.workspace?.workspaceId, engine);
      assert.deepStrictEqual(
        view.workspace?.channels.map((channel) => channel.name),
        ["general", "design"],
      );
      assert.notInclude(JSON.stringify(encoded), token);
    }),
  );

  it.effect("act with the window's arguments", () =>
    Effect.gen(function* () {
      const { world, engine, design } = adaWorld();
      const view = yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          const onScreen = { accountId: ada.id, workspaceId: engine };
          yield* handlers[IpcChannel.createChannel]({
            ...onScreen,
            name: "ideas",
            visibility: "private",
          });
          yield* handlers[IpcChannel.renameChannel]({
            ...onScreen,
            channelId: design.id,
            name: "art",
          });
          yield* handlers[IpcChannel.removeFromChannel]({
            ...onScreen,
            channelId: design.id,
            userId: grace.id,
          });
          return yield* handlers[IpcChannel.leaveChannel]({ ...onScreen, channelId: design.id });
        }),
      );
      assert.deepStrictEqual(
        view.workspace?.channels.map((channel) => channel.name),
        ["general", "ideas"],
      );
      assert.deepStrictEqual(
        writes(world).map((request) => request.method),
        ["POST", "PATCH", "DELETE", "POST"],
      );
    }),
  );

  it.effect("view a public channel from Browse, and nothing else", () =>
    Effect.gen(function* () {
      const { world, engine, routes } = adaWorld();
      const lounge = routes.addChannel(engine, "lounge", "public", [grace]);
      const [refused, viewed] = yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          const onScreen = { accountId: ada.id, workspaceId: engine };
          yield* handlers[IpcChannel.browseChannels](onScreen);
          const bad = yield* handlers[IpcChannel.viewChannel]({ ...onScreen, channelId: 7 });
          const good = yield* handlers[IpcChannel.viewChannel]({
            ...onScreen,
            channelId: lounge.id,
          });
          return [bad, good] as const;
        }),
      );
      assert.isNull(refused.workspace?.viewedChannel);
      assert.strictEqual(viewed.workspace?.viewedChannel?.id, lounge.id);
      assert.strictEqual(viewed.workspace?.selectedChannelId, lounge.id);
    }),
  );

  it.effect("refuse bad arguments before anything is sent", () =>
    Effect.gen(function* () {
      const { world, engine, design } = adaWorld();
      const onScreen = { accountId: ada.id, workspaceId: engine };
      yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          for (const input of [
            undefined,
            "ideas",
            { ...onScreen },
            { ...onScreen, name: "Ideas", visibility: "public" },
            { ...onScreen, name: "-ideas", visibility: "public" },
            { ...onScreen, name: "x".repeat(81), visibility: "public" },
            { ...onScreen, name: "ideas", visibility: "secret" },
            { accountId: ada.id, workspaceId: "not-a-uuid", name: "ideas", visibility: "public" },
          ]) {
            yield* handlers[IpcChannel.createChannel](input);
          }
          yield* handlers[IpcChannel.renameChannel]({
            ...onScreen,
            channelId: design.id,
            name: "Art Room",
          });
          yield* handlers[IpcChannel.renameChannel]({
            ...onScreen,
            channelId: "nope",
            name: "art",
          });
          yield* handlers[IpcChannel.joinChannel]({ ...onScreen, channelId: 42 });
          yield* handlers[IpcChannel.leaveChannel]({ ...onScreen });
          yield* handlers[IpcChannel.addToChannel]({ ...onScreen, channelId: design.id });
          yield* handlers[IpcChannel.removeFromChannel]({
            ...onScreen,
            channelId: design.id,
            userId: "",
          });
          yield* handlers[IpcChannel.selectChannel]({ ...onScreen, channelId: "nope" });
          yield* handlers[IpcChannel.browseChannels]({ accountId: ada.id });
        }),
      );
      assert.deepStrictEqual(writes(world), []);
      assert.deepStrictEqual(
        world.server.requests.filter((request) => request.path.includes("public-channels")),
        [],
      );
    }),
  );
});
