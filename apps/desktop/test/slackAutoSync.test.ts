import { assert, describe, it } from "@effect/vitest";
import type { SlackView, WorkspacesView } from "@zeke/shared";
import { channelNameRule } from "@zeke/shared/channelNames";
import { Effect, Fiber, Logger } from "effect";
import type { Accounts } from "../src/main/accounts/Accounts.ts";
import { Slack, slackNotices } from "../src/main/slack/Slack.ts";
import { makeSlackIpcHandlers } from "../src/main/slack/slackIpc.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  grace,
  holdRequests,
  makeWorld,
  sealForTest,
  settle,
  type TestUser,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import {
  type FakeSlackChannel,
  installSlackRoutes,
  makeSlackListener,
  slackLayer,
  waitForSlack,
} from "./slackFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

/**
 * "Auto-sync new channels" in the main process (`slackAutoSyncActions.ts`):
 * the switch, the list held only while the window shows it, the decisions
 * on held and auto-synced channels with their failures where they were
 * taken, late answers dropped, and logs that name nothing.
 */

type Services = Slack | Workspaces | Accounts;

const noneLoading = (view: WorkspacesView) =>
  view.accounts.every((account) => account.status !== "loading");

const slackSettled = (view: SlackView) =>
  view.workspace === null || view.workspace.status !== "loading";

/** Every line logged, to check none holds a channel's name or an id. */
const logged: Array<string> = [];
const captureLogs = Logger.layer([
  Logger.make((options) => {
    logged.push(JSON.stringify(Logger.formatStructured.log(options)));
  }),
]);

/** Ada owns the Analytical Engine, connected to Slack with auto-sync on; Grace is a member. */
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
  routes.autoSyncOn.set(engine, true);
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
  }).pipe(
    Effect.provide([slackLayer(world, makeWorkspacesWorld(), makeSlackListener()), captureLogs]),
  );

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const recently = "2026-12-03T09:00:00.000Z";

const channel = (n: number, name: string, fields: Partial<FakeSlackChannel>): FakeSlackChannel => ({
  id: id(n),
  name,
  isPrivate: false,
  isShared: false,
  isArchived: false,
  memberCount: 3,
  link: null,
  unlinkedReason: null,
  ...fields,
});

const heldRoadmap = () =>
  channel(1, "roadmap", {
    autoSync: { state: "held", reason: "name-taken", name: "roadmap", at: recently, canLink: true },
  });
const syncedLaunch = () =>
  channel(2, "launch-spring", {
    link: {
      id: "link-2",
      channel: { id: id(102), name: "launch-spring", visibility: "public" },
      attention: null,
    },
    autoSync: { state: "synced", at: recently, canUndo: true },
  });

const autoSyncPath = (engine: string) => `/api/workspaces/${engine}/slack/auto-sync`;
const requestsTo = (world: TestWorld, method: string, path: string) =>
  world.server.requests.filter((request) => request.method === method && request.path === path);

describe("Auto-sync's switch", () => {
  it.effect("an owner turns it off, and the connection says so", () =>
    Effect.gen(function* () {
      const { world, engine } = connectedWorld([ada]);
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          const before = yield* slack.view;
          assert.deepStrictEqual(before.workspace?.connection?.workspace?.autoSync, {
            on: true,
            canChange: true,
          });
          yield* slack.setAutoSync(ada.id, engine, false);
          const after = (yield* slack.view).workspace;
          assert.deepStrictEqual(after?.connection?.workspace?.autoSync, {
            on: false,
            canChange: true,
          });
          assert.isFalse(after?.switchingAutoSync);
          assert.isNull(after?.autoSyncSwitchFailure);
          const [request] = requestsTo(world, "PUT", autoSyncPath(engine));
          assert.strictEqual(request?.body, JSON.stringify({ on: false }));
        }),
      );
    }),
  );

  it.effect(
    "a member's turn is refused with why and no Try again; an unreachable one offers it",
    () =>
      Effect.gen(function* () {
        const { world, engine } = connectedWorld([grace]);
        yield* run(world, (slack) =>
          Effect.gen(function* () {
            assert.deepStrictEqual((yield* slack.view).workspace?.connection?.workspace?.autoSync, {
              on: true,
            });
            yield* slack.setAutoSync(grace.id, engine, false);
            assert.deepStrictEqual((yield* slack.view).workspace?.autoSyncSwitchFailure, {
              notice: slackNotices.notAllowedAutoSync,
              on: false,
              canRetry: false,
            });
            world.server.mode = "down";
            yield* slack.setAutoSync(grace.id, engine, false);
            assert.deepStrictEqual((yield* slack.view).workspace?.autoSyncSwitchFailure, {
              notice: slackNotices.unreachable,
              on: false,
              canRetry: true,
            });
            // Try again sends what it asked for; refused again, it says so again.
            world.server.mode = "up";
            yield* slack.setAutoSync(grace.id, engine, false);
            assert.strictEqual(
              (yield* slack.view).workspace?.autoSyncSwitchFailure?.notice,
              slackNotices.notAllowedAutoSync,
            );
          }),
        );
      }),
  );
});

describe("Auto-sync's list", () => {
  it.effect("is held only while the window shows it, and reloads quietly on a change", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([ada]);
      routes.autoSyncChannels.set(engine, [heldRoadmap(), syncedLaunch()]);
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          assert.isNull((yield* slack.view).workspace?.autoSync);
          assert.deepStrictEqual(requestsTo(world, "GET", autoSyncPath(engine)), []);

          yield* slack.setAutoSyncShown(ada.id, engine, true);
          yield* slack.loadAutoSync(ada.id, engine);
          const list = (yield* slack.view).workspace?.autoSync;
          assert.strictEqual(list?.status, "loaded");
          assert.deepStrictEqual(
            list?.held.map((row) => row.name),
            ["roadmap"],
          );
          assert.deepStrictEqual(
            list?.synced.map((row) => row.name),
            ["launch-spring"],
          );

          routes.autoSyncChannels.get(engine)?.push(
            channel(3, "offsite", {
              isPrivate: true,
              autoSync: { state: "held", reason: "name-taken", name: "offsite", at: recently },
            }),
          );
          yield* slack.refreshQuietly;
          assert.strictEqual((yield* slack.view).workspace?.autoSync?.held.length, 2);

          yield* slack.setAutoSyncShown(ada.id, engine, false);
          assert.isNull((yield* slack.view).workspace?.autoSync);
          const asked = requestsTo(world, "GET", autoSyncPath(engine)).length;
          yield* slack.refreshQuietly;
          assert.strictEqual(requestsTo(world, "GET", autoSyncPath(engine)).length, asked);
        }),
      );
    }),
  );

  it.effect("drops an answer that arrives after another workspace was selected", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([ada]);
      routes.autoSyncChannels.set(engine, [heldRoadmap()]);
      const other = world.server.addWorkspace("Difference Engine", [[ada, "owner"]]);
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          const held = holdRequests(world, autoSyncPath(engine), { count: 1 });
          yield* slack.setAutoSyncShown(ada.id, engine, true);
          const loading = yield* Effect.forkChild(slack.loadAutoSync(ada.id, engine));
          yield* Effect.gen(function* () {
            while (held.held() === 0) yield* settle;
          });
          yield* (yield* Workspaces).select(ada.id, other);
          yield* waitForSlack((view) => view.workspace?.workspaceId === other);
          held.release();
          yield* Fiber.join(loading);
          yield* settle;
          const view = (yield* slack.view).workspace;
          assert.strictEqual(view?.workspaceId, other);
          assert.isNull(view?.autoSync);
          // An action named for the workspace no longer on screen does nothing.
          yield* slack.decideAutoSync(ada.id, engine, id(1), { kind: "skip" });
          assert.deepStrictEqual(routes.autoSyncDecisions, []);
        }),
      );
    }),
  );
});

describe("Auto-sync's decisions", () => {
  it.effect("a decision goes, then the list loads again without its row", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([ada]);
      routes.autoSyncChannels.set(engine, [heldRoadmap(), syncedLaunch()]);
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          yield* slack.setAutoSyncShown(ada.id, engine, true);
          yield* slack.loadAutoSync(ada.id, engine);
          yield* slack.decideAutoSync(ada.id, engine, id(1), { kind: "link" });
          assert.deepStrictEqual(routes.autoSyncDecisions, [{ kind: "link" }]);
          const after = yield* waitForSlack(
            (view) =>
              view.workspace?.autoSync?.held.length === 0 &&
              view.workspace.autoSync.outdated.length === 0,
          );
          assert.deepStrictEqual(after.workspace?.autoSync?.deciding, []);
          assert.deepStrictEqual(after.workspace?.autoSync?.failures, []);

          yield* slack.decideAutoSync(ada.id, engine, id(2), { kind: "undo" });
          assert.deepStrictEqual(routes.autoSyncDecisions.at(-1), { kind: "undo" });
          yield* waitForSlack((view) => view.workspace?.autoSync?.synced.length === 0);
        }),
      );
    }),
  );

  it.effect(
    "a refusal says why where it was taken; only an unreachable server offers Try again",
    () =>
      Effect.gen(function* () {
        logged.length = 0;
        const { world, routes, engine } = connectedWorld([ada]);
        routes.autoSyncChannels.set(engine, [heldRoadmap(), syncedLaunch()]);
        yield* run(world, (slack) =>
          Effect.gen(function* () {
            yield* slack.setAutoSyncShown(ada.id, engine, true);
            yield* slack.loadAutoSync(ada.id, engine);
            const failureOf = (slackChannelId: string) =>
              slack.view.pipe(
                Effect.map((view) =>
                  view.workspace?.autoSync?.failures.find(
                    (failure) => failure.slackChannelId === slackChannelId,
                  ),
                ),
              );

            routes.autoSyncRefusal = { status: 409, tag: "SlackAutoSyncKept" };
            yield* slack.decideAutoSync(ada.id, engine, id(2), { kind: "undo" });
            assert.deepStrictEqual(yield* failureOf(id(2)), {
              slackChannelId: id(2),
              channelName: "launch-spring",
              notice: slackNotices.autoSyncKept,
              action: { kind: "undo" },
              canRetry: false,
            });

            routes.autoSyncRefusal = { status: 409, tag: "ChannelNameTaken" };
            yield* slack.decideAutoSync(ada.id, engine, id(1), {
              kind: "create",
              name: "roadmap-2",
            });
            assert.strictEqual((yield* failureOf(id(1)))?.notice, slackNotices.nameTakenForNew);

            routes.autoSyncRefusal = { status: 400, tag: "InvalidWorkspaceRequest" };
            yield* slack.decideAutoSync(ada.id, engine, id(1), {
              kind: "create",
              name: "roadmap-2",
            });
            assert.strictEqual((yield* failureOf(id(1)))?.notice, channelNameRule);

            routes.autoSyncRefusal = { status: 409, tag: "SlackLinkNotPublic" };
            yield* slack.decideAutoSync(ada.id, engine, id(1), { kind: "link" });
            assert.strictEqual((yield* failureOf(id(1)))?.notice, slackNotices.linkNotPublic);

            // A private channel's link sends the confirmed set's key; a set that
            // changed is refused with why, and no Try again.
            routes.autoSyncRefusal = {
              status: 409,
              tag: "SlackLinkWidensAccess",
              fields: { count: 2 },
            };
            yield* slack.decideAutoSync(ada.id, engine, id(1), {
              kind: "link",
              confirmNewlySee: "a".repeat(32),
            });
            assert.deepStrictEqual(routes.autoSyncDecisions.at(-1), {
              kind: "link",
              confirmNewlySee: "a".repeat(32),
            });
            const widened = yield* failureOf(id(1));
            assert.strictEqual(widened?.notice, slackNotices.widensChanged);
            assert.isFalse(widened?.canRetry);

            routes.autoSyncRefusal = { status: 404, tag: "SlackAutoSyncNotFound" };
            yield* slack.decideAutoSync(ada.id, engine, id(1), { kind: "skip" });
            assert.strictEqual((yield* failureOf(id(1)))?.notice, slackNotices.autoSyncGone);

            routes.autoSyncRefusal = undefined;
            world.server.mode = "down";
            yield* slack.decideAutoSync(ada.id, engine, id(1), { kind: "link" });
            const unreachable = yield* failureOf(id(1));
            assert.isTrue(unreachable?.canRetry);
            assert.deepStrictEqual(unreachable?.action, { kind: "link" });

            // No log line names a channel, a person or an id.
            for (const line of logged) {
              for (const secret of ["roadmap", "launch-spring", id(1), id(2), engine, ada.id]) {
                assert.notInclude(line, secret);
              }
            }
            assert.isTrue(logged.some((line) => line.includes("auto-synced Slack channel")));
          }),
        );
      }),
  );

  it.effect("the window's auto-sync calls are decoded; a bad one changes nothing", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([ada]);
      routes.autoSyncChannels.set(engine, [heldRoadmap()]);
      yield* run(world, () =>
        Effect.gen(function* () {
          const handlers = yield* makeSlackIpcHandlers;
          yield* handlers["slack:set-auto-sync"]({
            accountId: ada.id,
            workspaceId: engine,
            on: "no",
          });
          yield* handlers["slack:decide-auto-sync"]({
            accountId: ada.id,
            workspaceId: engine,
            slackChannelId: id(1),
            action: { kind: "create", name: "Not A Name" },
          });
          yield* handlers["slack:decide-auto-sync"]({
            accountId: ada.id,
            workspaceId: engine,
            slackChannelId: "C0000GEN01",
            action: { kind: "skip" },
          });
          yield* handlers["slack:decide-auto-sync"]({
            accountId: ada.id,
            workspaceId: engine,
            slackChannelId: id(1),
            action: { kind: "merge" },
          });
          assert.deepStrictEqual(
            world.server.requests.filter((request) => request.path.includes("/slack/auto-sync")),
            [],
          );
          yield* handlers["slack:report-auto-sync-shown"]({
            accountId: ada.id,
            workspaceId: engine,
            shown: true,
          });
          const view = yield* handlers["slack:load-auto-sync"]({
            accountId: ada.id,
            workspaceId: engine,
          });
          assert.strictEqual(view.workspace?.autoSync?.held[0]?.name, "roadmap");
          const decided = yield* handlers["slack:decide-auto-sync"]({
            accountId: ada.id,
            workspaceId: engine,
            slackChannelId: id(1),
            action: { kind: "create", name: "roadmap-2" },
          });
          assert.isNotNull(decided.workspace);
          assert.deepStrictEqual(routes.autoSyncDecisions, [{ kind: "create", name: "roadmap-2" }]);
        }),
      );
    }),
  );
});
