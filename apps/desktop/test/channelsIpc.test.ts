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
        view.workspace?.channels
          .filter((channel) => channel.conversation === null)
          .map((channel) => channel.name),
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
        view.workspace?.channels
          .filter((channel) => channel.conversation === null)
          .map((channel) => channel.name),
        ["general", "ideas"],
      );
      assert.deepStrictEqual(
        writes(world).map((request) => request.method),
        ["POST", "PATCH", "DELETE", "POST"],
      );
    }),
  );

  it.effect("send a channel's description trimmed, none when blank, and refuse a long one", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          const onScreen = { accountId: ada.id, workspaceId: engine, visibility: "public" };
          yield* handlers[IpcChannel.createChannel]({
            ...onScreen,
            name: "ideas",
            description: "  Plans for later  ",
          });
          yield* handlers[IpcChannel.createChannel]({
            ...onScreen,
            name: "lounge",
            description: "   ",
          });
          yield* handlers[IpcChannel.createChannel]({
            ...onScreen,
            name: "essays",
            description: "x".repeat(251),
          });
          yield* handlers[IpcChannel.createChannel]({ ...onScreen, name: "notes", description: 7 });
        }),
      );
      assert.deepStrictEqual(
        writes(world).map((request): unknown => JSON.parse(request.body ?? "null")),
        [
          { name: "ideas", visibility: "public", description: "Plans for later" },
          { name: "lounge", visibility: "public" },
        ],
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

describe("Conversations IPC handlers", () => {
  it.effect("start, add people, hide and load the people to message, with decoded arguments", () =>
    Effect.gen(function* () {
      const { world, engine, routes } = adaWorld();
      // Opened by Ada too, so it is in her list.
      const withGrace = routes.addConversation(engine, [grace, ada], ada).conversation;
      const [started, added, hidden, candidates] = yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          const onScreen = { accountId: ada.id, workspaceId: engine };
          const first = yield* handlers[IpcChannel.startConversation]({
            ...onScreen,
            userIds: [],
          });
          const second = yield* handlers[IpcChannel.addConversationPeople]({
            ...onScreen,
            channelId: withGrace.id,
            // Someone who is not in the workspace: the server refuses.
            userIds: ["someoneUserId00000000000000000s"],
            history: null,
          });
          const third = yield* handlers[IpcChannel.hideConversation]({
            ...onScreen,
            channelId: withGrace.id,
          });
          const fourth = yield* handlers[IpcChannel.loadConversationCandidates](onScreen);
          return [first, second, third, fourth] as const;
        }),
      );
      // Every answer decodes with the shared Schemas.
      const decodeView = Schema.decodeUnknownEffect(ChannelsView);
      const view = yield* decodeView(started);
      const notes = view.workspace?.channels.find((channel) => channel.conversation?.isNotes);
      assert.strictEqual(view.workspace?.selectedChannelId, notes?.id);
      assert.strictEqual(added.outcome, "refused");
      yield* decodeView(added.view);
      assert.isUndefined(
        (yield* decodeView(hidden)).workspace?.channels.find(
          (channel) => channel.id === withGrace.id,
        ),
      );
      assert.deepStrictEqual(
        candidates.workspace?.candidates?.people.map((person) => person.name),
        ["Grace"],
      );
    }),
  );

  it.effect("refuse bad conversation arguments before anything is sent", () =>
    Effect.gen(function* () {
      const { world, engine, routes } = adaWorld();
      const withGrace = routes.addConversation(engine, [grace, ada], grace).conversation;
      const onScreen = { accountId: ada.id, workspaceId: engine };
      const outcomes = yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          for (const input of [
            undefined,
            { ...onScreen },
            { ...onScreen, userIds: "grace" },
            { ...onScreen, userIds: [grace.id, grace.id] },
            { ...onScreen, userIds: [""] },
            { ...onScreen, userIds: Array.from({ length: 9 }, (_, index) => `user${index}`) },
            { accountId: ada.id, workspaceId: "not-a-uuid", userIds: [] },
          ]) {
            yield* handlers[IpcChannel.startConversation](input);
          }
          const answers = [];
          for (const input of [
            { ...onScreen, channelId: withGrace.id, userIds: [], history: null },
            { ...onScreen, channelId: withGrace.id, userIds: [grace.id], history: "all" },
            { ...onScreen, channelId: withGrace.id, userIds: [grace.id] },
            { ...onScreen, channelId: "nope", userIds: [grace.id], history: null },
          ]) {
            answers.push((yield* handlers[IpcChannel.addConversationPeople](input)).outcome);
          }
          yield* handlers[IpcChannel.hideConversation]({ ...onScreen, channelId: 3 });
          yield* handlers[IpcChannel.loadConversationCandidates]({ accountId: ada.id });
          return answers;
        }),
      );
      assert.deepStrictEqual(outcomes, [
        "not-on-screen",
        "not-on-screen",
        "not-on-screen",
        "not-on-screen",
      ]);
      assert.deepStrictEqual(
        world.server.requests.filter((request) => request.path.includes("conversation")),
        [],
      );
    }),
  );
});
