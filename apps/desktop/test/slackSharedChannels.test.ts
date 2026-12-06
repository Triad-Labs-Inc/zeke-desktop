import { assert, describe, it } from "@effect/vitest";
import type { ChannelView, SlackView, WorkspacesView } from "@zeke/shared";
import { Effect } from "effect";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import { IpcChannel } from "../src/ipc.ts";
import type { Accounts } from "../src/main/accounts/Accounts.ts";
import { openCacheDatabase } from "../src/main/cache/cacheDatabase.ts";
import { cacheFileName, prepareCacheFile } from "../src/main/cache/cacheFiles.ts";
import { cacheLayoutVersion } from "../src/main/cache/cacheMigrations.ts";
import { Channels } from "../src/main/channels/Channels.ts";
import { makeChannelsIpcHandlers } from "../src/main/channels/channelsIpc.ts";
import { Slack, slackNotices } from "../src/main/slack/Slack.ts";
import { makeSlackIpcHandlers } from "../src/main/slack/slackIpc.ts";
import type { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  grace,
  makeWorld,
  sealForTest,
  type TestUser,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import { makeCacheFolder, removeCacheFolders, toLayout21 } from "./cacheFakes.ts";
import {
  channelsLayer,
  installChannelRoutes,
  makeChannelsWorld,
  waitForChannels,
} from "./channelsFakes.ts";
import { liveLayer, makeLiveWorld, waitForLive, waitUntil } from "./liveFakes.ts";
import { makeMembersWorld } from "./membersFakes.ts";
import { installMessageRoutes, makeMessagesWorld } from "./messagesFakes.ts";
import { installSlackRoutes, makeSlackListener, slackLayer, waitForSlack } from "./slackFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

afterEach(removeCacheFolders);

type Services = Slack | Workspaces | Accounts;

const noneLoading = (view: WorkspacesView) =>
  view.accounts.every((account) => account.status !== "loading");

const slackSettled = (view: SlackView) =>
  view.workspace === null || view.workspace.status !== "loading";

const connectedWorld = (users: ReadonlyArray<TestUser> = [ada]) => {
  const world = makeWorld();
  const routes = installSlackRoutes(world.server);
  routes.botOn = true;
  const tokens = users.map((user) => world.server.addSession(user));
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: users.map((user, index) => ({
      ...user,
      encryptedToken: sealForTest(tokens[index] ?? ""),
    })),
  });
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, "owner"],
    [grace, "member"],
  ]);
  routes.connections.set(engine, {
    teamName: "Example Team",
    status: "connected",
    connectedByName: "Ada",
    disconnectedBy: null,
    bot: { state: "ready" },
  });
  routes.sharedChannels.set(engine, { enabled: false, hasScopes: true });
  return { world, routes, engine };
};

const runSlack = <A, E>(
  world: TestWorld,
  use: (slack: Slack["Service"]) => Effect.Effect<A, E, Services>,
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces(noneLoading);
    yield* waitForSlack(slackSettled);
    return yield* use(yield* Slack);
  }).pipe(Effect.provide(slackLayer(world, makeWorkspacesWorld(), makeSlackListener())));

const requestsTo = (world: TestWorld, method: string, path: string) =>
  world.server.requests.filter((request) => request.method === method && request.path === path);

describe("Slack Connect shared channels in desktop main & IPC", () => {
  it.effect(
    "toggles workspace shared channels, validates IPC inputs, and maps refusal statuses",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine } = connectedWorld([ada]);
        yield* runSlack(world, () =>
          Effect.gen(function* () {
            const handlers = yield* makeSlackIpcHandlers;

            // Malformed IPC payload is ignored without hitting the server.
            const beforeCount = world.server.requests.length;
            yield* handlers[IpcChannel.setSlackSharedChannels]({
              accountId: ada.id,
              workspaceId: engine,
              enabled: "yes",
            });
            assert.strictEqual(world.server.requests.length, beforeCount);

            // Toggle on when scopes are already granted.
            const on = yield* handlers[IpcChannel.setSlackSharedChannels]({
              accountId: ada.id,
              workspaceId: engine,
              enabled: true,
            });
            assert.deepStrictEqual(on.workspace?.connection?.workspace?.sharedChannels, {
              enabled: true,
              hasScopes: true,
              canChange: true,
            });
            assert.isFalse(on.workspace?.switchingSharedChannels);
            assert.isNull(on.workspace?.sharedChannelsFailure);
            const [put] = requestsTo(
              world,
              "PUT",
              `/api/workspaces/${engine}/slack/shared-channels`,
            );
            assert.strictEqual(put?.body, JSON.stringify({ enabled: true }));

            // Toggle off without disconnecting Slack.
            const off = yield* handlers[IpcChannel.setSlackSharedChannels]({
              accountId: ada.id,
              workspaceId: engine,
              enabled: false,
            });
            assert.strictEqual(off.workspace?.connection?.workspace?.status, "connected");
            assert.strictEqual(
              off.workspace?.connection?.workspace?.sharedChannels?.enabled,
              false,
            );

            // Missing scopes surfaces sharedChannelsScopesMissing (not retryable)
            // and reloads the connection so stale hasScopes flips to false.
            routes.sharedChannels.set(engine, { enabled: false, hasScopes: false });
            const missingScopes = yield* handlers[IpcChannel.setSlackSharedChannels]({
              accountId: ada.id,
              workspaceId: engine,
              enabled: true,
            });
            assert.deepStrictEqual(missingScopes.workspace?.sharedChannelsFailure, {
              notice: slackNotices.sharedChannelsScopesMissing,
              enabled: true,
              canRetry: false,
            });
            assert.strictEqual(
              missingScopes.workspace?.connection?.workspace?.sharedChannels?.hasScopes,
              false,
            );

            // 400 InvalidWorkspaceRequest on the boolean toggle falls back to notDone
            // (never asks for a channel name or email).
            routes.sharedChannelsRefusal = { status: 400, tag: "InvalidWorkspaceRequest" };
            const badToggle = yield* handlers[IpcChannel.setSlackSharedChannels]({
              accountId: ada.id,
              workspaceId: engine,
              enabled: true,
            });
            routes.sharedChannelsRefusal = undefined;
            assert.deepStrictEqual(badToggle.workspace?.sharedChannelsFailure, {
              notice: slackNotices.notDone,
              enabled: true,
              canRetry: false,
            });

            // SLACK_BOT=off (404 plain text) surfaces sharedChannelsUnavailable (not retryable).
            routes.botOn = false;
            const botOff = yield* handlers[IpcChannel.setSlackSharedChannels]({
              accountId: ada.id,
              workspaceId: engine,
              enabled: true,
            });
            assert.deepStrictEqual(botOff.workspace?.sharedChannelsFailure, {
              notice: slackNotices.sharedChannelsUnavailable,
              enabled: true,
              canRetry: false,
            });

            // Network outage surfaces unreachable with canRetry: true.
            routes.botOn = true;
            world.server.mode = "down";
            const unreachable = yield* handlers[IpcChannel.setSlackSharedChannels]({
              accountId: ada.id,
              workspaceId: engine,
              enabled: true,
            });
            assert.deepStrictEqual(unreachable.workspace?.sharedChannelsFailure, {
              notice: slackNotices.unreachable,
              enabled: true,
              canRetry: true,
            });
          }),
        );

        // Non-admin receives notAllowedSharedChannels.
        const memberWorld = connectedWorld([grace]);
        yield* runSlack(memberWorld.world, () =>
          Effect.gen(function* () {
            const handlers = yield* makeSlackIpcHandlers;
            const refused = yield* handlers[IpcChannel.setSlackSharedChannels]({
              accountId: grace.id,
              workspaceId: memberWorld.engine,
              enabled: true,
            });
            assert.deepStrictEqual(refused.workspace?.sharedChannelsFailure, {
              notice: slackNotices.notAllowedSharedChannels,
              enabled: true,
              canRetry: false,
            });
          }),
        );
      }),
  );

  it.effect(
    "starts incremental workspace OAuth with sharedChannels: true, tracks connectingSharedChannels, and enables on finish",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine } = connectedWorld([ada]);
        routes.sharedChannels.set(engine, { enabled: false, hasScopes: false });

        yield* runSlack(world, (slack) =>
          Effect.gen(function* () {
            const handlers = yield* makeSlackIpcHandlers;

            // Malformed sharedChannels flag is rejected before hitting the server.
            const beforeCount = world.server.requests.length;
            yield* handlers[IpcChannel.connectSlack]({
              accountId: ada.id,
              workspaceId: engine,
              sharedChannels: "yes",
            });
            assert.strictEqual(world.server.requests.length, beforeCount);

            // Record a stale shared-channels toggle failure first to verify
            // starting and finishing incremental OAuth clears it cleanly.
            const failedFirst = yield* handlers[IpcChannel.setSlackSharedChannels]({
              accountId: ada.id,
              workspaceId: engine,
              enabled: true,
            });
            assert.isNotNull(failedFirst.workspace?.sharedChannelsFailure);

            const waiting = yield* handlers[IpcChannel.connectSlack]({
              accountId: ada.id,
              workspaceId: engine,
              sharedChannels: true,
            });
            assert.strictEqual(waiting.workspace?.connecting, "waiting");
            assert.strictEqual(waiting.workspace?.connectingPurpose, "workspace");
            assert.isTrue(waiting.workspace?.connectingSharedChannels);
            assert.isNull(waiting.workspace?.sharedChannelsFailure);
            const [post] = requestsTo(world, "POST", `/api/workspaces/${engine}/slack/connect`);
            assert.deepStrictEqual(JSON.parse(post?.body ?? "{}"), {
              purpose: "workspace",
              desktopBuild: "development",
              sharedChannels: true,
            });

            // Finish via deep link code grants scopes, enables shared channels, and clears connectingSharedChannels.
            yield* slack.receiveCode(routes.approveLink());
            const after = yield* slack.view;
            assert.strictEqual(after.workspace?.connecting, "idle");
            assert.isUndefined(after.workspace?.connectingSharedChannels);
            assert.isNull(after.workspace?.sharedChannelsFailure);
            assert.deepStrictEqual(after.workspace?.connection?.workspace?.sharedChannels, {
              enabled: true,
              hasScopes: true,
              canChange: true,
            });
          }),
        );
      }),
  );

  it.effect(
    "creates a shared channel via Channels IPC, selects it with sharedInvite, validates inputs, and maps every refusal status",
    () =>
      Effect.gen(function* () {
        const world = makeWorld();
        const channelRoutes = installChannelRoutes(world.server);
        const slackRoutes = installSlackRoutes(world.server);
        slackRoutes.botOn = true;
        let createdChannelId: string | undefined;
        slackRoutes.onSharedChannelCreated = (created) => {
          createdChannelId = created.id;
          channelRoutes.channels.push({
            id: created.id,
            workspaceId: created.workspaceId,
            kind: "channel",
            name: created.name,
            visibility: created.visibility,
            isGeneral: false,
            createdBy: created.creatorId,
            members: new Set([created.creatorId]),
            people: [],
            hiddenAfter: new Map(),
            createdAt: channelRoutes.hooks.tick(),
            slack: {
              channelName: created.name,
              synced: true,
              botPosts: true,
              sharedInvite: {
                recipientEmail: created.recipientEmail,
                status: "pending",
                createdAt: created.createdAt,
                resolvedAt: null,
              },
            },
          });
        };
        const token = world.server.addSession(ada);
        world.file.contents = JSON.stringify({
          version: 1,
          accounts: [{ ...ada, encryptedToken: sealForTest(token) }],
        });
        const engine = world.server.addWorkspace("Analytical Engine", [[ada, "owner"]]);
        slackRoutes.connections.set(engine, {
          teamName: "Example Team",
          status: "connected",
          connectedByName: "Ada",
          disconnectedBy: null,
          bot: { state: "ready" },
        });
        slackRoutes.sharedChannels.set(engine, { enabled: true, hasScopes: true });

        const workspacesWorld = makeWorkspacesWorld();
        const membersWorld = makeMembersWorld();
        const channelsWorld = makeChannelsWorld();

        yield* Effect.gen(function* () {
          yield* waitForView((view) => view.accounts.every((a) => a.status !== "checking"));
          yield* waitForWorkspaces(noneLoading);
          yield* waitForChannels((view) => view.workspace?.status === "loaded");

          const handlers = yield* makeChannelsIpcHandlers;

          // Invalid IPC inputs (bad email, bad channel name, bad visibility) never hit the server.
          const beforeCount = world.server.requests.length;
          yield* handlers[IpcChannel.createSharedChannel]({
            accountId: ada.id,
            workspaceId: engine,
            name: "partner-acme",
            visibility: "private",
            recipientEmail: "not-an-email",
          });
          yield* handlers[IpcChannel.createSharedChannel]({
            accountId: ada.id,
            workspaceId: engine,
            name: "Invalid Name!",
            visibility: "private",
            recipientEmail: "partner@example.invalid",
          });
          assert.strictEqual(world.server.requests.length, beforeCount);

          // Valid request creates, selects, and populates slack.sharedInvite.
          const created = yield* handlers[IpcChannel.createSharedChannel]({
            accountId: ada.id,
            workspaceId: engine,
            name: "partner-acme",
            visibility: "private",
            recipientEmail: "partner@example.invalid",
          });
          assert.isNull(created.notice);
          assert.isDefined(createdChannelId);
          assert.strictEqual(created.workspace?.selectedChannelId, createdChannelId);
          const createdEntry = created.workspace?.channels.find(
            (channel) => channel.id === createdChannelId,
          );
          assert.deepStrictEqual(createdEntry?.slack?.sharedInvite, {
            recipientEmail: "partner@example.invalid",
            status: "pending",
            createdAt: "2026-12-02T10:00:00.000Z",
            resolvedAt: null,
          });
          const [post] = requestsTo(
            world,
            "POST",
            `/api/workspaces/${engine}/slack/shared-channels`,
          );
          assert.deepStrictEqual(JSON.parse(post?.body ?? "{}"), {
            name: "partner-acme",
            visibility: "private",
            recipientEmail: "partner@example.invalid",
          });

          // Every typed refusal status from PR #179 maps to a clear user-facing notice.
          const refusalCases = [
            {
              status: 403,
              tag: "SlackSharedChannelsDisabled",
              message: "Turn on shared channels in Settings › Slack first.",
              expected: slackNotices.sharedChannelsDisabled,
            },
            {
              status: 409,
              tag: "SlackSharedChannelsScopesMissing",
              message:
                "Approve Zeke Sync with shared-channel permissions in Settings › Slack first.",
              expected: slackNotices.sharedChannelsScopesMissing,
            },
            {
              status: 409,
              tag: "SlackSharedChannelPlanRequired",
              message: "Slack Connect shared channels require a paid Slack plan.",
              expected: slackNotices.sharedChannelPlanRequired,
            },
            {
              status: 403,
              tag: "SlackSharedChannelRestricted",
              message: "Slack did not allow creating or sharing this channel.",
              expected: slackNotices.sharedChannelRestricted,
            },
            {
              status: 400,
              tag: "SlackSharedChannelInvalidEmail",
              message: "That email belongs to someone already in your Slack workspace.",
              expected: "That email belongs to someone already in your Slack workspace.",
            },
            {
              status: 429,
              tag: "SlackSharedChannelTryLater",
              message: "Slack asked Zeke to slow down. Try again in a moment.",
              expected: slackNotices.sharedChannelTryLater,
            },
            {
              status: 409,
              tag: "SlackSharedChannelFailed",
              message: "Slack did not accept that channel name.",
              expected: "Slack did not accept that channel name.",
            },
            {
              status: 409,
              tag: "ChannelNameTaken",
              message: "A channel with that name already exists in Slack.",
              expected: "A channel with that name already exists in Slack.",
            },
          ] as const;

          for (const testCase of refusalCases) {
            slackRoutes.sharedChannelsRefusal = {
              status: testCase.status,
              tag: testCase.tag,
              message: testCase.message,
            };
            const answer = yield* handlers[IpcChannel.createSharedChannel]({
              accountId: ada.id,
              workspaceId: engine,
              name: "partner-beta",
              visibility: "private",
              recipientEmail: "partner@example.invalid",
            });
            assert.strictEqual(answer.notice, testCase.expected);
          }

          slackRoutes.sharedChannelsRefusal = undefined;
          slackRoutes.botOn = false;
          const botOff = yield* handlers[IpcChannel.createSharedChannel]({
            accountId: ada.id,
            workspaceId: engine,
            name: "partner-gamma",
            visibility: "private",
            recipientEmail: "partner@example.invalid",
          });
          assert.strictEqual(botOff.notice, slackNotices.sharedChannelsUnavailable);
        }).pipe(Effect.provide(channelsLayer(world, workspacesWorld, membersWorld, channelsWorld)));
      }),
  );

  it.effect(
    "persists channel slack.sharedInvite across SQLite cache restart and migrates cleanly from layout 21",
    () =>
      Effect.sync(() => {
        const folder = makeCacheFolder();
        const filePath = prepareCacheFile(folder, cacheFileName(ada.id));
        const workspaceId = "00000000-0000-4000-8000-000000000001";
        const channelId = "20000000-0000-4000-8000-000000000042";

        const db1 = openCacheDatabase(filePath);
        db1.replaceWorkspaces([{ id: workspaceId, name: "Analytical Engine", role: "owner" }]);
        const sharedChannel: ChannelView = {
          id: channelId,
          name: "partner-acme",
          visibility: "private",
          isGeneral: false,
          isInChannel: true,
          isCreator: true,
          memberCount: 1,
          conversation: null,
          slack: {
            channelName: "partner-acme",
            synced: true,
            botPosts: true,
            history: { state: "copying", percent: 50, since: null },
            sharedInvite: {
              recipientEmail: "partner@example.invalid",
              status: "pending",
              createdAt: "2026-12-05T12:00:00.000Z",
              resolvedAt: null,
            },
          },
        };
        db1.replaceChannels(workspaceId, [sharedChannel], []);
        db1.close();

        // Reopen and verify sharedInvite survived while transient history was dropped.
        const db2 = openCacheDatabase(filePath);
        const reread = db2.channels(workspaceId);
        assert.strictEqual(reread.length, 1);
        assert.deepStrictEqual(reread[0]?.slack, {
          channelName: "partner-acme",
          synced: true,
          botPosts: true,
          sharedInvite: {
            recipientEmail: "partner@example.invalid",
            status: "pending",
            createdAt: "2026-12-05T12:00:00.000Z",
            resolvedAt: null,
          },
        });
        db2.close();

        // Downgrade to layout 21 (no channels.slack column) and migrate back to latest.
        toLayout21(filePath);
        const db3 = openCacheDatabase(filePath);
        const migrated = db3.channels(workspaceId);
        assert.strictEqual(migrated.length, 1);
        assert.isUndefined(migrated[0]?.slack);
        db3.close();

        const raw = new DatabaseSync(filePath);
        assert.strictEqual(
          raw.prepare("PRAGMA user_version").get()?.["user_version"],
          cacheLayoutVersion,
        );
        raw.close();
      }),
  );

  it.effect(
    "refreshes Slack Connect status and channel sharedInvite when SlackChanged room events arrive",
    () =>
      Effect.gen(function* () {
        const world = makeWorld();
        const channelRoutes = installChannelRoutes(world.server);
        installMessageRoutes(world.server, channelRoutes);
        const liveWorld = makeLiveWorld(world);
        liveWorld.slackRoutes.botOn = true;
        const token = world.server.addSession(ada);
        world.file.contents = JSON.stringify({
          version: 1,
          accounts: [{ ...ada, encryptedToken: sealForTest(token) }],
        });
        const engine = world.server.addWorkspace("Analytical Engine", [[ada, "owner"]]);
        liveWorld.slackRoutes.connections.set(engine, {
          teamName: "Example Team",
          status: "connected",
          connectedByName: "Ada",
          disconnectedBy: null,
          bot: { state: "ready" },
        });
        liveWorld.slackRoutes.sharedChannels.set(engine, { enabled: false, hasScopes: true });
        const shared = channelRoutes.addChannel(engine, "partner-acme", "private", [ada], ada);
        shared.slack = {
          channelName: "partner-acme",
          synced: true,
          botPosts: true,
          sharedInvite: {
            recipientEmail: "partner@example.invalid",
            status: "pending",
            createdAt: "2026-12-05T12:00:00.000Z",
            resolvedAt: null,
          },
        };

        const workspacesWorld = makeWorkspacesWorld();
        const membersWorld = makeMembersWorld();
        const channelsWorld = makeChannelsWorld();
        const messagesWorld = makeMessagesWorld();

        yield* Effect.gen(function* () {
          yield* waitForView((view) => view.accounts.every((a) => a.status !== "checking"));
          yield* waitForWorkspaces(noneLoading);
          yield* waitForChannels((view) => view.workspace?.status === "loaded");
          yield* waitForSlack(slackSettled);
          yield* waitForLive((view) => view.workspace?.connection === "connected");
          yield* waitUntil("socket opened", () => liveWorld.room.sockets.length > 0);

          const socket = liveWorld.room.sockets[0]!;
          const slack = yield* Slack;
          const channels = yield* Channels;

          // Admin toggles sharedChannels on another computer: SlackChanged (linksChanged: false) refreshes SlackView.
          liveWorld.slackRoutes.sharedChannels.set(engine, { enabled: true, hasScopes: true });
          socket.notify({ _tag: "SlackChanged", linksChanged: false });
          yield* waitForSlack(
            (view) => view.workspace?.connection?.workspace?.sharedChannels?.enabled === true,
          );
          assert.isTrue(
            (yield* slack.view).workspace?.connection?.workspace?.sharedChannels?.enabled,
          );

          // External recipient accepts invite: SlackChanged (linksChanged: true) refreshes ChannelsView.
          shared.slack = {
            channelName: "partner-acme",
            synced: true,
            botPosts: true,
            sharedInvite: {
              recipientEmail: "partner@example.invalid",
              status: "accepted",
              createdAt: "2026-12-05T12:00:00.000Z",
              resolvedAt: "2026-12-05T12:05:00.000Z",
            },
          };
          socket.notify({ _tag: "SlackChanged", linksChanged: true });
          yield* waitForChannels(
            (view) =>
              view.workspace?.channels.find((c) => c.id === shared.id)?.slack?.sharedInvite
                ?.status === "accepted",
          );
          const refreshed = (yield* channels.view).workspace?.channels.find(
            (c) => c.id === shared.id,
          );
          assert.strictEqual(refreshed?.slack?.sharedInvite?.status, "accepted");
        }).pipe(
          Effect.provide(
            liveLayer(
              world,
              workspacesWorld,
              membersWorld,
              channelsWorld,
              messagesWorld,
              liveWorld,
            ),
          ),
        );
      }),
  );
});
