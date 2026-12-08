import { assert, describe, it } from "@effect/vitest";
import type { ChannelView, Conversation, SlackView, WorkspacesView } from "@zeke/shared";
import { DateTime, Effect, Fiber } from "effect";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import { IpcChannel } from "../src/ipc.ts";
import type { Accounts } from "../src/main/accounts/Accounts.ts";
import { openCacheDatabase } from "../src/main/cache/cacheDatabase.ts";
import { cacheFileName, prepareCacheFile } from "../src/main/cache/cacheFiles.ts";
import { cacheLayoutVersion } from "../src/main/cache/cacheMigrations.ts";
import { newestPageStretch, type PlacedMessage } from "../src/main/cache/messageRuns.ts";
import { Channels } from "../src/main/channels/Channels.ts";
import { channelNameOf, fromConversation, noChannels } from "../src/main/channels/channelLists.ts";
import {
  mergeByPosition,
  newerMessage,
  toMessageView,
  withSummariesKeptFrom,
} from "../src/main/messages/messageViews.ts";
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
import { makeCacheFolder, removeCacheFolders, toLayout20 } from "./cacheFakes.ts";
import {
  channelsLayer,
  installChannelRoutes,
  makeChannelsWorld,
  waitForChannels,
} from "./channelsFakes.ts";
import { makeMembersWorld } from "./membersFakes.ts";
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
  });
  routes.dmSyncAllowed.set(engine, true);
  return { world, routes, engine };
};

const run = <A, E>(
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

const accountId = "adaUserId0000000000000000000000a";
const workspaceId = "00000000-0000-4000-8000-000000000001";
const dmId = "20000000-0000-4000-8000-000000000099";
const linkedAt = DateTime.makeUnsafe(Date.UTC(2026, 10, 27, 12, 0, 0));

const sampleSyncedDm = (): ChannelView => ({
  id: dmId,
  name: "",
  visibility: "private",
  isGeneral: false,
  isInChannel: true,
  isCreator: false,
  memberCount: 2,
  conversation: {
    people: [{ userId: accountId, name: "Ada", isYou: true, isInWorkspace: true }],
    slackPeople: [
      {
        id: "sp-dana",
        name: "Dana Okafor",
        external: true,
        company: "Kestrel Freight",
      },
    ],
    slack: {
      kind: "im",
      external: true,
      broughtInByUserId: accountId,
      broughtInByName: "Ada",
      linkedAt,
    },
    isNotes: false,
    lastEntryAt: linkedAt,
  },
});

const sampleMessage = (overrides: Partial<PlacedMessage> = {}): PlacedMessage => ({
  _tag: "Message",
  id: "00000003-0000-4000-8000-000000000001",
  channelId: dmId,
  sequence: 1,
  position: 1,
  clientMessageId: "00000004-0000-4000-8000-000000000001",
  author: { _tag: "Person", userId: accountId, name: "Ada", image: null },
  text: "Only in Zeke message",
  createdAt: linkedAt,
  event: null,
  thread: null,
  reply: null,
  mentions: null,
  mentionsReader: false,
  onlyInZeke: true,
  ...overrides,
});

describe("Slack DM sync in desktop main & IPC", () => {
  it.effect("lets an owner toggle workspace DM policy and refuses members with clear failure", () =>
    Effect.gen(function* () {
      const { world, engine } = connectedWorld([ada]);
      yield* run(world, () =>
        Effect.gen(function* () {
          const handlers = yield* makeSlackIpcHandlers;
          const off = yield* handlers[IpcChannel.setSlackDmPolicy]({
            accountId: ada.id,
            workspaceId: engine,
            allowed: false,
          });
          assert.deepStrictEqual(off.workspace?.connection?.workspace?.dmSync, {
            allowed: false,
            canChange: true,
          });
          assert.isFalse(off.workspace?.switchingDmPolicy);
          assert.isNull(off.workspace?.dmPolicyFailure);
          const [put] = requestsTo(world, "PUT", `/api/workspaces/${engine}/slack/dms`);
          assert.strictEqual(put?.body, JSON.stringify({ allowed: false }));
        }),
      );

      const memberWorld = connectedWorld([grace]);
      yield* run(memberWorld.world, () =>
        Effect.gen(function* () {
          const handlers = yield* makeSlackIpcHandlers;
          const refused = yield* handlers[IpcChannel.setSlackDmPolicy]({
            accountId: grace.id,
            workspaceId: memberWorld.engine,
            allowed: false,
          });
          assert.deepStrictEqual(refused.workspace?.dmPolicyFailure, {
            notice: slackNotices.notAllowedDmPolicy,
            allow: false,
            canRetry: false,
          });

          memberWorld.world.server.mode = "down";
          const unreachable = yield* handlers[IpcChannel.setSlackDmPolicy]({
            accountId: grace.id,
            workspaceId: memberWorld.engine,
            allowed: false,
          });
          assert.deepStrictEqual(unreachable.workspace?.dmPolicyFailure, {
            notice: slackNotices.unreachable,
            allow: false,
            canRetry: true,
          });
        }),
      );
    }),
  );

  it.effect(
    "starts and stops personal DM sync, maps DM refusal errors, and passes dms/removeCopies on connect & disconnect",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine } = connectedWorld([grace]);

        yield* run(world, () =>
          Effect.gen(function* () {
            const handlers = yield* makeSlackIpcHandlers;

            // Starting without a connected personal Slack account surfaces accountNeeded (not unreachable).
            const noAccount = yield* handlers[IpcChannel.startSlackDmSync]({
              accountId: grace.id,
              workspaceId: engine,
            });
            assert.deepStrictEqual(noAccount.workspace?.dmSyncFailure, {
              notice: slackNotices.accountNeeded,
              action: "start",
              canRetry: false,
            });

            // Personal OAuth with `dms: true` when workspace disabled DMs decodes SlackDmSyncDisabled.
            routes.dmSyncAllowed.set(engine, false);
            const disabledConnect = yield* handlers[IpcChannel.connectOwnSlack]({
              accountId: grace.id,
              workspaceId: engine,
              dms: true,
            });
            assert.strictEqual(disabledConnect.notice, slackNotices.dmSyncDisabled);

            // Re-enable workspace DMs and connect account without DM scopes.
            routes.dmSyncAllowed.set(engine, true);
            routes.accounts.set(`${engine}/${grace.id}`, "connected");
            routes.dmSyncStates.set(`${engine}/${grace.id}`, {
              state: "off",
              revokedReason: null,
              hasScopes: false,
              discovering: false,
              totalConversations: 0,
              syncedConversations: 0,
              removingConversations: 0,
            });

            // Missing DM scopes surfaces dmScopesMissing.
            const missingScopes = yield* handlers[IpcChannel.startSlackDmSync]({
              accountId: grace.id,
              workspaceId: engine,
            });
            assert.deepStrictEqual(missingScopes.workspace?.dmSyncFailure, {
              notice: slackNotices.dmScopesMissing,
              action: "start",
              canRetry: false,
            });

            // Reconnecting with `dms: true` forwards `{ purpose: "own", dms: true }`.
            yield* handlers[IpcChannel.connectOwnSlack]({
              accountId: grace.id,
              workspaceId: engine,
              dms: true,
            });
            const connectReqs = requestsTo(
              world,
              "POST",
              `/api/workspaces/${engine}/slack/connect`,
            );
            const connectBody: unknown = JSON.parse(connectReqs.at(-1)?.body ?? "{}");
            assert.deepStrictEqual(connectBody, {
              purpose: "own",
              desktopBuild: "development",
              dms: true,
            });

            // Grant scopes, then start DM sync -> active & failure cleared.
            routes.dmSyncStates.set(`${engine}/${grace.id}`, {
              state: "off",
              revokedReason: null,
              hasScopes: true,
              discovering: false,
              totalConversations: 0,
              syncedConversations: 0,
              removingConversations: 0,
            });
            const started = yield* handlers[IpcChannel.startSlackDmSync]({
              accountId: grace.id,
              workspaceId: engine,
            });
            assert.strictEqual(started.workspace?.connection?.dmSync?.state, "active");
            assert.isNull(started.workspace?.dmSyncFailure);

            // Stop with removeCopies: true transitions to removing.
            const stopped = yield* handlers[IpcChannel.stopSlackDmSync]({
              accountId: grace.id,
              workspaceId: engine,
              removeCopies: true,
            });
            assert.strictEqual(stopped.workspace?.connection?.dmSync?.state, "removing");
            assert.strictEqual(stopped.workspace?.connection?.dmSync?.removingConversations, 2);

            // Starting while still removing surfaces dmSyncRemoving.
            const removingFail = yield* handlers[IpcChannel.startSlackDmSync]({
              accountId: grace.id,
              workspaceId: engine,
            });
            assert.strictEqual(
              removingFail.workspace?.dmSyncFailure?.notice,
              slackNotices.dmSyncRemoving,
            );

            // A failed disconnect with removeCopies: true preserves disconnectAccountRemoveCopies for retry.
            world.server.mode = "down";
            const failedDisconnect = yield* handlers[IpcChannel.disconnectOwnSlack]({
              accountId: grace.id,
              workspaceId: engine,
              removeCopies: true,
            });
            assert.strictEqual(
              failedDisconnect.workspace?.disconnectAccountFailure,
              slackNotices.unreachable,
            );
            assert.isTrue(failedDisconnect.workspace?.disconnectAccountRemoveCopies);

            // Retrying disconnect with removeCopies: true succeeds and clears the failure & flag.
            world.server.mode = "up";
            const retriedDisconnect = yield* handlers[IpcChannel.disconnectOwnSlack]({
              accountId: grace.id,
              workspaceId: engine,
              removeCopies: true,
            });
            assert.isNull(retriedDisconnect.workspace?.disconnectAccountFailure);
            assert.isFalse(retriedDisconnect.workspace?.disconnectAccountRemoveCopies);
            const disconnectReqs = requestsTo(
              world,
              "POST",
              `/api/workspaces/${engine}/slack/account/disconnect`,
            );
            assert.strictEqual(disconnectReqs.at(-1)?.body, JSON.stringify({ removeCopies: true }));
          }),
        );
      }),
  );

  it.effect(
    "serializes overlapping start and stop DM sync actions so a slow start cannot leave a stopped sync active",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine } = connectedWorld([grace]);
        routes.accounts.set(`${engine}/${grace.id}`, "connected");
        routes.dmSyncStates.set(`${engine}/${grace.id}`, {
          state: "off",
          revokedReason: null,
          hasScopes: true,
          discovering: false,
          totalConversations: 0,
          syncedConversations: 0,
          removingConversations: 0,
        });

        const startEntered = Promise.withResolvers<void>();
        const releaseStart = Promise.withResolvers<void>();
        const originalAnswer = world.server.answer;
        world.server.answer = async (input, init) => {
          const url = new URL(
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          );
          if (url.pathname === `/api/workspaces/${engine}/slack/dms/start`) {
            startEntered.resolve();
            await releaseStart.promise;
          }
          return originalAnswer(input, init);
        };

        yield* run(world, (slack) =>
          Effect.gen(function* () {
            const startFiber = yield* Effect.forkChild(slack.startDmSync(grace.id, engine));
            yield* Effect.promise(() => startEntered.promise);
            const stopFiber = yield* Effect.forkChild(slack.stopDmSync(grace.id, engine, false));
            releaseStart.resolve();
            yield* Fiber.join(startFiber);
            yield* Fiber.join(stopFiber);
            const finalView = yield* slack.view;
            assert.strictEqual(finalView.workspace?.connection?.dmSync?.state, "off");
            assert.isFalse(finalView.workspace?.switchingDmSync);
          }),
        );
      }),
  );
});

describe("Channel & message mapping for synced Slack DMs", () => {
  it("maps slackPeople, slack metadata, memberCount and titleOf from a Conversation", () => {
    const conversation: Conversation = {
      _tag: "Conversation",
      id: dmId,
      people: [
        { userId: ada.id, name: "Ada", image: null, isInWorkspace: true },
        { userId: grace.id, name: "Grace", image: null, isInWorkspace: true },
      ],
      slackPeople: [
        { id: "sp-dana", name: "Dana Okafor", external: true, company: "Kestrel Freight" },
      ],
      slack: {
        kind: "mpim",
        external: true,
        broughtInByUserId: ada.id,
        broughtInByName: "Ada",
        linkedAt,
      },
      isNotes: false,
      lastEntryAt: linkedAt,
    };

    const view = fromConversation(conversation, ada.id);
    assert.strictEqual(view.memberCount, 3);
    assert.deepStrictEqual(view.conversation?.slackPeople, conversation.slackPeople);
    assert.deepStrictEqual(view.conversation?.slack, conversation.slack);

    const state = {
      ...noChannels([]),
      target: {
        accountId: ada.id,
        workspaceId,
        workspaceName: "Analytical Engine",
        token: "t",
        accountChecking: false,
      },
      channels: [view],
    };
    assert.strictEqual(channelNameOf(state, dmId), "@Grace, Dana Okafor");
  });

  it("maps onlyInZeke onto MessageView only when true", () => {
    const marked = toMessageView(sampleMessage({ onlyInZeke: true }), accountId);
    assert.strictEqual(marked.onlyInZeke, true);

    const { onlyInZeke: _omitted, ...plain } = sampleMessage();
    const unmarked = toMessageView(plain, accountId);
    assert.isUndefined(unmarked.onlyInZeke);
  });

  it("reconciles onlyInZeke in newerMessage, mergeByPosition, and withSummariesKeptFrom", () => {
    const dropped = new Map<number, string>();
    const marked = toMessageView(sampleMessage({ onlyInZeke: true }), accountId);
    const { onlyInZeke: _omitted, ...plainRaw } = sampleMessage();
    const unmarked = toMessageView(plainRaw, accountId);

    // Equal change: incoming clears stale onlyInZeke and omits the key.
    const cleared = newerMessage(marked, unmarked, accountId, dropped);
    assert.isUndefined(cleared.onlyInZeke);
    assert.isFalse("onlyInZeke" in cleared);

    // Equal change: incoming sets onlyInZeke when newly marked.
    const remarked = newerMessage(unmarked, marked, accountId, dropped);
    assert.strictEqual(remarked.onlyInZeke, true);

    // Equal change with unchanged flag preserves identity.
    assert.strictEqual(newerMessage(marked, { ...marked }, accountId, dropped), marked);
    assert.strictEqual(newerMessage(unmarked, { ...unmarked }, accountId, dropped), unmarked);

    // Stale incoming (smaller change) does not overwrite known.onlyInZeke.
    const newerMarked = toMessageView(sampleMessage({ onlyInZeke: true, change: 2 }), accountId);
    const staleUnmarked = toMessageView({ ...plainRaw, change: 1 }, accountId);
    assert.strictEqual(
      newerMessage(newerMarked, staleUnmarked, accountId, dropped).onlyInZeke,
      true,
    );

    // mergeByPosition propagates same-change clear from fresh server page over cached list.
    const merged = mergeByPosition([marked], [unmarked], accountId, dropped);
    assert.lengthOf(merged, 1);
    assert.isUndefined(merged[0]?.onlyInZeke);

    // withSummariesKeptFrom keeps the fresh incoming page's onlyInZeke at equal change
    // rather than letting the older cached `kept` copy overwrite it.
    const replaced = withSummariesKeptFrom([unmarked], [marked], accountId, dropped);
    assert.lengthOf(replaced, 1);
    assert.isUndefined(replaced[0]?.onlyInZeke);
    assert.isFalse("onlyInZeke" in (replaced[0] ?? {}));
  });

  it.effect("refuses addConversationPeople when a conversation includes Slack-only people", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      installChannelRoutes(world.server);
      const token = world.server.addSession(ada);
      world.file.contents = JSON.stringify({
        version: 1,
        accounts: [{ ...ada, encryptedToken: sealForTest(token) }],
      });
      const engine = world.server.addWorkspace("Analytical Engine", [
        [ada, "owner"],
        [grace, "member"],
      ]);

      const originalAnswer = world.server.answer;
      world.server.answer = async (input, init) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        if (
          url.pathname === `/api/workspaces/${engine}/channels` &&
          (init?.method ?? "GET") === "GET"
        ) {
          const response = await originalAnswer(input, init);
          const raw: unknown = await response.json();
          const existingConversations: ReadonlyArray<unknown> =
            typeof raw === "object" &&
            raw !== null &&
            "conversations" in raw &&
            Array.isArray(raw.conversations)
              ? raw.conversations
              : [];
          return new Response(
            JSON.stringify({
              ...(typeof raw === "object" && raw !== null ? raw : {}),
              conversations: [
                ...existingConversations,
                {
                  _tag: "Conversation",
                  id: dmId,
                  people: [
                    {
                      userId: ada.id,
                      name: ada.name,
                      image: null,
                      isInWorkspace: true,
                    },
                  ],
                  slackPeople: [
                    { id: "sp-sam", name: "Sam Whitley", external: false, company: null },
                  ],
                  slack: {
                    kind: "im",
                    external: false,
                    broughtInByUserId: ada.id,
                    broughtInByName: ada.name,
                    linkedAt: DateTime.formatIso(linkedAt),
                  },
                  isNotes: false,
                  lastEntryAt: DateTime.formatIso(linkedAt),
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return originalAnswer(input, init);
      };

      const channelsWorld = makeChannelsWorld();
      yield* Effect.gen(function* () {
        yield* waitForView((view) =>
          view.accounts.every((account) => account.status !== "checking"),
        );
        yield* waitForWorkspaces(noneLoading);
        yield* waitForChannels((view) => view.workspace?.status === "loaded");
        const channels = yield* Channels;
        const loadedView = yield* channels.view;
        assert.isDefined(loadedView.workspace?.channels.find((channel) => channel.id === dmId));
        const outcome = yield* channels.addConversationPeople(
          ada.id,
          engine,
          dmId,
          [grace.id],
          null,
        );
        assert.strictEqual(outcome, "not-on-screen");
        assert.lengthOf(
          requestsTo(world, "POST", `/api/workspaces/${engine}/conversations/${dmId}/people`),
          0,
        );
      }).pipe(
        Effect.provide(
          channelsLayer(world, makeWorkspacesWorld(), makeMembersWorld(), channelsWorld),
        ),
      );
    }),
  );
});

describe("SQLite cache layout 21 (only_in_zeke & synced DM ConversationView)", () => {
  it("migrates a populated layout 20 cache to layout 21 while keeping existing runs and defaulting only_in_zeke to 0", () => {
    const folder = makeCacheFolder();
    const file = prepareCacheFile(folder, cacheFileName(accountId));
    const seed = openCacheDatabase(file);
    seed.replaceWorkspaces([{ id: workspaceId, name: "Analytical Engine", role: "owner" }]);
    seed.replaceChannels(workspaceId, [sampleSyncedDm()], []);
    const { onlyInZeke: _omitted, ...existing } = sampleMessage({ text: "Pre-migration message" });
    seed.saveMessages(
      workspaceId,
      dmId,
      newestPageStretch({
        _tag: "MessagePage",
        messages: [existing],
        latestSequence: 1,
        latestPosition: 1,
        latestChange: 0,
        hasMore: false,
      }),
    );
    seed.close();

    // Downgrade the populated file to layout 20, then reopen to run migration 20 -> 21.
    toLayout20(file);
    const migrated = openCacheDatabase(file);
    const loaded = migrated.newestMessages(workspaceId, dmId, 20);
    assert.isDefined(loaded);
    assert.lengthOf(loaded.messages, 1);
    assert.strictEqual(loaded.messages[0]?.text, "Pre-migration message");
    assert.isUndefined(loaded.messages[0]?.onlyInZeke);
    migrated.close();

    const inspect = new DatabaseSync(file);
    assert.strictEqual(
      inspect.prepare("PRAGMA user_version").get()?.["user_version"],
      cacheLayoutVersion,
    );
    const row = inspect
      .prepare("SELECT only_in_zeke FROM messages WHERE message_id = ?")
      .get(existing.id);
    assert.strictEqual(row?.["only_in_zeke"], 0);
    inspect.close();
  });

  it("persists onlyInZeke and synced DM ConversationView metadata across cache restarts", () => {
    const folder = makeCacheFolder();
    const file = prepareCacheFile(folder, cacheFileName(accountId));
    const cache1 = openCacheDatabase(file);
    cache1.replaceWorkspaces([{ id: workspaceId, name: "Analytical Engine", role: "owner" }]);
    cache1.replaceChannels(workspaceId, [sampleSyncedDm()], []);
    cache1.saveMessages(
      workspaceId,
      dmId,
      newestPageStretch({
        _tag: "MessagePage",
        messages: [sampleMessage()],
        latestSequence: 1,
        latestPosition: 1,
        latestChange: 0,
        hasMore: false,
      }),
    );
    cache1.close();

    const cache2 = openCacheDatabase(file);
    const restoredChannels = cache2.channels(workspaceId);
    assert.lengthOf(restoredChannels, 1);
    assert.strictEqual(restoredChannels[0]?.conversation?.slackPeople?.[0]?.name, "Dana Okafor");
    assert.strictEqual(
      restoredChannels[0]?.conversation?.slackPeople?.[0]?.company,
      "Kestrel Freight",
    );
    assert.strictEqual(restoredChannels[0]?.conversation?.slack?.external, true);
    assert.strictEqual(restoredChannels[0]?.conversation?.slack?.kind, "im");

    const loaded = cache2.newestMessages(workspaceId, dmId, 20);
    assert.isDefined(loaded);
    assert.strictEqual(loaded.messages[0]?.onlyInZeke, true);
    cache2.close();
  });

  it("clears only_in_zeke when a fresh page at the same change no longer marks the message", () => {
    const folder = makeCacheFolder();
    const file = prepareCacheFile(folder, cacheFileName(accountId));
    const cache = openCacheDatabase(file);
    cache.replaceWorkspaces([{ id: workspaceId, name: "Analytical Engine", role: "owner" }]);
    cache.replaceChannels(workspaceId, [sampleSyncedDm()], []);
    const marked = sampleMessage();
    cache.saveMessages(
      workspaceId,
      dmId,
      newestPageStretch({
        _tag: "MessagePage",
        messages: [marked],
        latestSequence: 1,
        latestPosition: 1,
        latestChange: 0,
        hasMore: false,
      }),
    );

    const { onlyInZeke: _dropped, ...unmarked } = marked;
    cache.saveMessages(
      workspaceId,
      dmId,
      newestPageStretch({
        _tag: "MessagePage",
        messages: [unmarked],
        latestSequence: 1,
        latestPosition: 1,
        latestChange: 0,
        hasMore: false,
      }),
    );

    const loaded = cache.newestMessages(workspaceId, dmId, 20);
    assert.isDefined(loaded);
    assert.isUndefined(loaded.messages[0]?.onlyInZeke);
    cache.close();
  });

  it("clears the stored only_in_zeke column to 0 when a message is tombstoned", () => {
    const folder = makeCacheFolder();
    const file = prepareCacheFile(folder, cacheFileName(accountId));
    const cache = openCacheDatabase(file);
    cache.replaceWorkspaces([{ id: workspaceId, name: "Analytical Engine", role: "owner" }]);
    cache.replaceChannels(workspaceId, [sampleSyncedDm()], []);
    const marked = sampleMessage();
    cache.saveMessages(
      workspaceId,
      dmId,
      newestPageStretch({
        _tag: "MessagePage",
        messages: [marked],
        latestSequence: 1,
        latestPosition: 1,
        latestChange: 0,
        hasMore: false,
      }),
    );

    cache.saveChanges(
      workspaceId,
      dmId,
      [
        {
          ...marked,
          text: "",
          author: null,
          change: 1,
          deletedAt: linkedAt,
          onlyInZeke: true,
        },
      ],
      { from: 0, reached: 1 },
    );
    cache.close();

    const inspect = new DatabaseSync(file);
    const row = inspect
      .prepare("SELECT deleted_at, only_in_zeke FROM messages WHERE message_id = ?")
      .get(marked.id);
    assert.isNotNull(row?.["deleted_at"]);
    assert.strictEqual(row?.["only_in_zeke"], 0);
    inspect.close();
  });
});
