import { assert, describe, it } from "@effect/vitest";
import type { ChannelsView, WorkspacesView } from "@zeke/shared";
import { Effect } from "effect";
import { IpcChannel } from "../src/ipc.ts";
import type { Accounts } from "../src/main/accounts/Accounts.ts";
import { Channels, notices } from "../src/main/channels/Channels.ts";
import type { Members } from "../src/main/members/Members.ts";
import { makeMessageRetentionIpcHandlers } from "../src/main/messageRetention/messageRetentionIpc.ts";
import { notices as workspaceNotices, Workspaces } from "../src/main/workspaces/Workspaces.ts";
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

/**
 * "Keep messages" in the main process: the workspace's choice through
 * `Workspaces`, a channel's through `Channels`, and the IPC handlers over
 * both (`messageRetentionIpc.ts`).
 */

type Services = Channels | Members | Workspaces | Accounts;

const noneLoading = (view: WorkspacesView) =>
  view.accounts.every((account) => account.status !== "loading");

const channelsSettled = (view: ChannelsView) =>
  view.workspace === null || view.workspace.status !== "loading";

/**
 * Ada, signed in here, owns the Analytical Engine, with Grace as a member,
 * and #design, public, with both. She is a member of Compilers, which
 * Grace owns.
 */
const adaWorld = () => {
  const world = makeWorld();
  installMemberRoutes(world.server);
  const routes = installChannelRoutes(world.server);
  const adaToken = world.server.addSession(ada);
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [{ ...ada, encryptedToken: sealForTest(adaToken) }],
  });
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, "owner"],
    [grace, "member"],
  ]);
  const compilers = world.server.addWorkspace("Compilers", [
    [grace, "owner"],
    [ada, "member"],
  ]);
  const design = routes.addChannel(engine, "design", "public", [ada, grace], grace);
  return { world, routes, adaToken, engine, compilers, design };
};

/** Runs `use` with the services over the world, once start-up has settled. */
const run = <A, E>(
  world: TestWorld,
  use: (
    channels: Channels["Service"],
    workspaces: Workspaces["Service"],
  ) => Effect.Effect<A, E, Services>,
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces(noneLoading);
    yield* waitForChannels(channelsSettled);
    return yield* use(yield* Channels, yield* Workspaces);
  }).pipe(
    Effect.provide(
      channelsLayer(world, makeWorkspacesWorld(), makeMembersWorld(), makeChannelsWorld()),
    ),
  );

/** The requests sent to `path` with `method`. */
const requestsTo = (world: TestWorld, method: string, path: string) =>
  world.server.requests.filter((request) => request.method === method && request.path === path);

const saved = { _tag: "MessageRetentionSaveAnswer", saved: true, problem: null } as const;

describe('"Keep messages" for a workspace', () => {
  it.effect(
    "saves an owner's choice and shows it, and reads an estimate with the account's token",
    () =>
      Effect.gen(function* () {
        const { world, adaToken, engine } = adaWorld();
        const workspace = world.server.workspaces.find((candidate) => candidate.id === engine);
        if (workspace !== undefined) {
          workspace.retentionEstimate = {
            messages: 2400,
            files: 31,
            bytes: 1_200_000,
            capped: false,
          };
        }
        yield* run(world, (_channels, workspaces) =>
          Effect.gen(function* () {
            assert.deepStrictEqual(
              yield* workspaces.setMessageRetention(ada.id, engine, "90d"),
              saved,
            );
            const view = yield* workspaces.view;
            const shown = view.accounts
              .flatMap((account) => account.workspaces)
              .find((candidate) => candidate.id === engine);
            assert.strictEqual(shown?.messageRetention, "90d");
            assert.isNull(view.notice);
            const puts = requestsTo(world, "PUT", `/api/workspaces/${engine}/message-retention`);
            assert.deepStrictEqual(
              puts.map((request) => request.body),
              [JSON.stringify({ keep: "90d" })],
            );

            const estimate = yield* workspaces.estimateMessageRetention(
              ada.id,
              engine,
              null,
              "30d",
            );
            assert.deepStrictEqual(estimate, {
              _tag: "MessageRetentionEstimate",
              messages: 2400,
              files: 31,
              bytes: 1_200_000,
              capped: false,
            });
            const read = world.server.requests.find((request) =>
              request.path.endsWith("/message-retention/estimate"),
            );
            assert.strictEqual(read?.headers["authorization"], `Bearer ${adaToken}`);
          }),
        );
      }),
  );

  it.effect("is refused for a member, with the notice that says why", () =>
    Effect.gen(function* () {
      const { world, compilers } = adaWorld();
      yield* run(world, (_channels, workspaces) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* workspaces.setMessageRetention(ada.id, compilers, "7d"), {
            _tag: "MessageRetentionSaveAnswer",
            saved: false,
            problem: workspaceNotices.retentionNotAllowed,
          });
          assert.strictEqual((yield* workspaces.view).notice, workspaceNotices.retentionNotAllowed);
        }),
      );
    }),
  );

  it.effect("estimates nothing while the server cannot be reached", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      yield* run(world, (_channels, workspaces) =>
        Effect.gen(function* () {
          world.server.mode = "unavailable";
          assert.isUndefined(
            yield* workspaces.estimateMessageRetention(ada.id, engine, null, "7d"),
          );
        }),
      );
    }),
  );
});

describe('"Keep messages" for a channel', () => {
  it.effect("saves an owner's choice, and following the workspace again", () =>
    Effect.gen(function* () {
      const { world, engine, design } = adaWorld();
      const retentionOf = (view: ChannelsView) =>
        view.workspace?.channels.find((channel) => channel.id === design.id)?.messageRetention;
      yield* run(world, (channels) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(
            yield* channels.setMessageRetention(ada.id, engine, design.id, "30d"),
            saved,
          );
          assert.deepStrictEqual(retentionOf(yield* channels.view), { own: "30d", keep: "30d" });
          assert.deepStrictEqual(
            yield* channels.setMessageRetention(ada.id, engine, design.id, null),
            saved,
          );
          assert.deepStrictEqual(retentionOf(yield* channels.view), {
            own: null,
            keep: "forever",
          });
          const puts = requestsTo(
            world,
            "PUT",
            `/api/workspaces/${engine}/channels/${design.id}/message-retention`,
          );
          assert.deepStrictEqual(
            puts.map((request) => request.body),
            [JSON.stringify({ keep: "30d" }), JSON.stringify({ keep: null })],
          );
        }),
      );
    }),
  );

  it.effect("is refused for a member, with the notice that says why", () =>
    Effect.gen(function* () {
      const { world, compilers, routes } = adaWorld();
      const core = routes.addChannel(compilers, "core", "public", [ada, grace], grace);
      const view = yield* run(world, (channels, workspaces) =>
        Effect.gen(function* () {
          yield* workspaces.select(ada.id, compilers);
          yield* waitForChannels(
            (current) => current.workspace?.workspaceId === compilers && channelsSettled(current),
          );
          assert.deepStrictEqual(
            yield* channels.setMessageRetention(ada.id, compilers, core.id, "7d"),
            { _tag: "MessageRetentionSaveAnswer", saved: false, problem: notices.notAllowed },
          );
          return yield* channels.view;
        }),
      );
      assert.strictEqual(view.notice, notices.notAllowed);
    }),
  );
});

describe('"Keep messages" IPC handlers', () => {
  it.effect("decode what the window sends, and answer whether it was saved", () =>
    Effect.gen(function* () {
      const { world, engine, design, compilers } = adaWorld();
      yield* run(world, () =>
        Effect.gen(function* () {
          const handlers = yield* makeMessageRetentionIpcHandlers;
          const answer = yield* handlers[IpcChannel.setChannelMessageRetention]({
            accountId: ada.id,
            workspaceId: engine,
            channelId: design.id,
            keep: "90d",
          });
          assert.deepStrictEqual(answer, saved);
          // A choice that is not one changes nothing.
          const bad = yield* handlers[IpcChannel.setWorkspaceMessageRetention]({
            accountId: ada.id,
            workspaceId: engine,
            keep: "3d",
          });
          assert.deepStrictEqual(bad, {
            _tag: "MessageRetentionSaveAnswer",
            saved: false,
            problem: null,
          });
          // Refused: the notice's sentence comes with the answer.
          const refused = yield* handlers[IpcChannel.setWorkspaceMessageRetention]({
            accountId: ada.id,
            workspaceId: compilers,
            keep: "7d",
          });
          assert.deepStrictEqual(refused, {
            _tag: "MessageRetentionSaveAnswer",
            saved: false,
            problem: workspaceNotices.retentionNotAllowed,
          });
          const estimate = yield* handlers[IpcChannel.estimateMessageRetention]({
            accountId: ada.id,
            workspaceId: engine,
            channelId: design.id,
            keep: "7d",
          });
          // The fake server has no channel estimate: what cannot be read is unknown.
          assert.deepStrictEqual(estimate, { _tag: "EstimateUnknown" });
          assert.lengthOf(
            requestsTo(world, "PUT", `/api/workspaces/${engine}/message-retention`),
            0,
          );
        }),
      );
    }),
  );
});
