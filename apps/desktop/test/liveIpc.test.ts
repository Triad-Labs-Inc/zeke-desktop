import { assert, describe, it } from "@effect/vitest";
import { LiveView } from "@zeke/shared";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { IpcChannel } from "../src/ipc.ts";
import { type LiveIpcHandlers, makeLiveIpcHandlers } from "../src/main/live/liveIpc.ts";
import { stateChangeGapMillis } from "../src/main/live/ownSignals.ts";
import { ada, grace, makeWorld, sealForTest, settle, waitForView } from "./accountsFakes.ts";
import { installChannelRoutes, makeChannelsWorld, waitForChannels } from "./channelsFakes.ts";
import {
  clientMessagesOn,
  type LiveWorld,
  liveLayer,
  makeLiveWorld,
  waitUntil,
} from "./liveFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import { installMessageRoutes, makeMessagesWorld } from "./messagesFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

/** Ada signed in, owning a workspace with Grace as a member. */
const adaWorld = () => {
  const world = makeWorld();
  installMemberRoutes(world.server);
  const routes = installChannelRoutes(world.server);
  installMessageRoutes(world.server, routes);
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
  return { world, liveWorld, token, engine, general };
};

const withHandlers = <A, E>(
  world: ReturnType<typeof adaWorld>["world"],
  liveWorld: LiveWorld,
  use: (handlers: Effect.Success<typeof makeLiveIpcHandlers>) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces((view) => view.accounts.every((list) => list.status !== "loading"));
    yield* waitForChannels((view) => view.workspace?.status === "loaded");
    yield* waitUntil("connected", () => liveWorld.room.openSockets().length === 1);
    return yield* use(yield* makeLiveIpcHandlers);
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
  );

/** Asks for a refresh as the window does, and gives it a second to act. */
const refreshWith = (handlers: LiveIpcHandlers, input: unknown) =>
  Effect.gen(function* () {
    yield* handlers[IpcChannel.refreshLive](input);
    yield* TestClock.adjust("1 second");
    for (let index = 0; index < 10; index += 1) yield* settle;
  });

describe("Live IPC handlers", () => {
  it.effect("answer with a LiveView the shared Schema decodes, holding no token", () =>
    Effect.gen(function* () {
      const { world, liveWorld, token, engine } = adaWorld();
      const encoded = yield* withHandlers(world, liveWorld, (handlers) =>
        Effect.gen(function* () {
          yield* settle;
          return yield* handlers[IpcChannel.getLive](undefined);
        }),
      );
      const view = yield* Schema.decodeUnknownEffect(LiveView)(encoded);
      assert.strictEqual(view.workspace?.workspaceId, engine);
      assert.strictEqual(view.workspace?.connection, "connected");
      assert.notInclude(JSON.stringify(encoded), token);
    }),
  );

  it.effect("send a typing report only when every field decodes", () =>
    Effect.gen(function* () {
      const { world, liveWorld, engine, general } = adaWorld();
      yield* withHandlers(world, liveWorld, (handlers) =>
        Effect.gen(function* () {
          const report = handlers[IpcChannel.reportTyping];
          for (const bad of [
            undefined,
            "typing",
            { accountId: ada.id, workspaceId: engine, channelId: general.id },
            { accountId: ada.id, workspaceId: engine, channelId: general.id, typing: "yes" },
            { accountId: ada.id, workspaceId: "not-a-uuid", channelId: general.id, typing: true },
            { accountId: ada.id, workspaceId: engine, channelId: "not-a-uuid", typing: true },
            { accountId: "", workspaceId: engine, channelId: general.id, typing: true },
            {
              accountId: ada.id,
              workspaceId: engine,
              channelId: general.id,
              parentMessageId: "not-a-uuid",
              typing: true,
            },
          ]) {
            yield* report(bad);
          }
          assert.deepStrictEqual(clientMessagesOn(liveWorld.room.openSockets()[0]), []);
          yield* report({
            accountId: ada.id,
            workspaceId: engine,
            channelId: general.id,
            parentMessageId: null,
            typing: true,
          });
          // In a thread's text box: its own kind, which stops the channel's first.
          const parentMessageId = crypto.randomUUID();
          yield* TestClock.adjust("2 seconds");
          yield* report({
            accountId: ada.id,
            workspaceId: engine,
            channelId: general.id,
            parentMessageId,
            typing: true,
          });
          assert.deepStrictEqual(clientMessagesOn(liveWorld.room.openSockets()[0]), [
            { _tag: "Typing", channelId: general.id, typing: true },
            { _tag: "Typing", channelId: general.id, typing: false },
            { _tag: "ThreadTyping", channelId: general.id, parentMessageId, typing: true },
          ]);
        }),
      );
    }),
  );

  it.effect("report use, which brings the person back from away", () =>
    Effect.gen(function* () {
      const { world, liveWorld } = adaWorld();
      yield* withHandlers(world, liveWorld, (handlers) =>
        Effect.gen(function* () {
          yield* TestClock.adjust("5 minutes");
          yield* settle;
          yield* handlers[IpcChannel.reportLiveUse](undefined);
          yield* handlers[IpcChannel.refreshLive](undefined);
          // `Active` right after `Away` waits out the room's interval.
          yield* TestClock.adjust(stateChangeGapMillis);
          yield* settle;
        }),
      );
      assert.deepStrictEqual(clientMessagesOn(liveWorld.room.sockets[0]), [
        { _tag: "Away" },
        { _tag: "Active" },
      ]);
    }),
  );

  it.effect("tell the network's return from the window's focus, whatever else is sent", () =>
    Effect.gen(function* () {
      const { world, liveWorld } = adaWorld();
      yield* withHandlers(world, liveWorld, (handlers) =>
        Effect.gen(function* () {
          const { room } = liveWorld;
          yield* settle;
          const tries = room.sockets.length;
          const stop = Effect.gen(function* () {
            room.openSockets()[0]?.close(4004);
            for (let index = 0; index < 10; index += 1) yield* settle;
          });
          // Only the focus starts a stopped connection again.
          yield* stop;
          yield* refreshWith(handlers, "network-returned");
          assert.strictEqual(room.sockets.length, tries);
          yield* refreshWith(handlers, { reason: "network-returned" });
          assert.strictEqual(room.sockets.length, tries + 1);
          yield* stop;
          yield* refreshWith(handlers, "focus");
          assert.strictEqual(room.sockets.length, tries + 2);
        }),
      );
    }),
  );
});
