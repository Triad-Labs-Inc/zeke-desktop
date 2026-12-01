import { assert, describe, it } from "@effect/vitest";
import type { SlackView, WorkspacesView } from "@zeke/shared";
import { Effect, Fiber } from "effect";
import { Accounts } from "../src/main/accounts/Accounts.ts";
import { Slack, slackNotices } from "../src/main/slack/Slack.ts";
import { makeSlackIpcHandlers } from "../src/main/slack/slackIpc.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  grace,
  holdRequests,
  makeWorld,
  sealForTest,
  type TestUser,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import { installSlackRoutes, makeSlackListener, slackLayer, waitForSlack } from "./slackFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

type Services = Slack | Workspaces | Accounts;

const noneLoading = (view: WorkspacesView) =>
  view.accounts.every((account) => account.status !== "loading");

const slackSettled = (view: SlackView) =>
  view.workspace === null || view.workspace.status !== "loading";

/** Signs `users` in on this computer, each with a session the fake server knows. */
const signedIn = (world: TestWorld, users: ReadonlyArray<TestUser>) => {
  const tokens = users.map((user) => world.server.addSession(user));
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: users.map((user, index) => ({
      ...user,
      encryptedToken: sealForTest(tokens[index] ?? ""),
    })),
  });
  return tokens;
};

/** Ada, signed in here, owns the Analytical Engine, where Grace is a member. */
const adaWorld = (users: ReadonlyArray<TestUser> = [ada]) => {
  const world = makeWorld();
  const routes = installSlackRoutes(world.server);
  const tokens = signedIn(world, users);
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, "owner"],
    [grace, "member"],
  ]);
  return { world, routes, tokens, engine };
};

/**
 * Runs `use` once the accounts are confirmed and the Slack view loaded,
 * or at once with `midCheck` (the accounts still being checked, as at a
 * cold start).
 */
const run = <A, E>(
  world: TestWorld,
  use: (slack: Slack["Service"]) => Effect.Effect<A, E, Services>,
  slackViews = makeSlackListener(),
  { midCheck = false }: { midCheck?: boolean } = {},
) =>
  Effect.gen(function* () {
    if (!midCheck) {
      yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
      yield* waitForWorkspaces(noneLoading);
      yield* waitForSlack(slackSettled);
    }
    return yield* use(yield* Slack);
  }).pipe(Effect.provide(slackLayer(world, makeWorkspacesWorld(), slackViews)));

/** A code of no attempt this run knows: pasted, or a link from an earlier run. */
const bare = (code: string) => ({ code, attemptId: undefined });

const requestsTo = (world: TestWorld, method: string, path: string) =>
  world.server.requests.filter((request) => request.method === method && request.path === path);

describe("Finishing with a code", () => {
  it.effect("a link that arrives while the accounts are checked waits, then finishes", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = adaWorld();
      const check = holdRequests(world, "/api/me");
      routes.attempts.push({
        id: "00000000-0000-4000-8000-0000000000c1",
        workspaceId: engine,
        userId: ada.id,
        code: "ColdStartFinishCode0000000000000000000000001",
        used: false,
      });
      yield* run(
        world,
        (slack) =>
          Effect.gen(function* () {
            yield* waitForView((view) => view.accounts.some((a) => a.status === "checking"));
            yield* slack.receiveCode({
              code: "ColdStartFinishCode0000000000000000000000001",
              attemptId: "00000000-0000-4000-8000-0000000000c1",
            });
            assert.strictEqual((yield* slack.view).notice, slackNotices.notReady);
            assert.deepStrictEqual(requestsTo(world, "POST", "/api/slack/connect/finish"), []);
            check.release();
            const view = yield* waitForSlack(
              (current) => current.workspace?.connection?.workspace?.status === "connected",
            );
            assert.isNull(view.notice);
            assert.strictEqual(requestsTo(world, "POST", "/api/slack/connect/finish").length, 1);
          }),
        makeSlackListener(),
        { midCheck: true },
      );
    }),
  );

  it.effect(
    "the same code twice (the page's link and the pasted code) says nothing the second time",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine } = adaWorld();
        yield* run(world, (slack) =>
          Effect.gen(function* () {
            yield* slack.connect(ada.id, engine);
            const link = routes.approveLink();
            yield* slack.receiveCode(link);
            yield* slack.pasteCode(link.code);
            yield* slack.receiveCode(link);
            const view = yield* slack.view;
            assert.isNull(view.notice);
            assert.strictEqual(view.workspace?.connection?.workspace?.status, "connected");
            assert.strictEqual(requestsTo(world, "POST", "/api/slack/connect/finish").length, 1);
          }),
        );
      }),
  );

  it.effect(
    "a late link of one workspace's attempt finishes that one, and leaves another waiting",
    () =>
      Effect.gen(function* () {
        const { world, routes, tokens, engine } = adaWorld([ada, grace]);
        const other = world.server.addWorkspace("Difference Engine", [[ada, "owner"]]);
        yield* run(world, (slack) =>
          Effect.gen(function* () {
            yield* slack.connect(ada.id, engine);
            const first = routes.approveLink();
            yield* (yield* Workspaces).select(ada.id, other);
            yield* waitForSlack(
              (view) => view.workspace?.workspaceId === other && view.workspace.status === "loaded",
            );
            yield* slack.connect(ada.id, other);
            assert.strictEqual((yield* slack.view).workspace?.connecting, "waiting");

            // A stale link, of no attempt this run made, changes nothing here.
            yield* slack.receiveCode({
              code: "StaleFinishCode000000000000000000000000001",
              attemptId: "00000000-0000-4000-8000-0000000000ff",
            });
            assert.strictEqual((yield* slack.view).workspace?.connecting, "waiting");

            yield* slack.receiveCode(first);
            const view = yield* slack.view;
            assert.strictEqual(view.workspace?.workspaceId, other);
            assert.strictEqual(view.workspace?.connecting, "waiting");
            assert.strictEqual(routes.connections.get(engine)?.status, "connected");
            assert.isUndefined(routes.connections.get(other));
            // Sent once, with the account that started it.
            const finishes = requestsTo(world, "POST", "/api/slack/connect/finish");
            assert.strictEqual(finishes.at(-1)?.headers["authorization"], `Bearer ${tokens[0]}`);
          }),
        );
      }),
  );

  it.effect("a workspace switch during a finish leaves the workspace on screen alone", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = adaWorld();
      const other = world.server.addWorkspace("Difference Engine", [[ada, "owner"]]);
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          yield* slack.connect(ada.id, engine);
          const finishing = holdRequests(world, "/api/slack/connect/finish");
          const fiber = yield* Effect.forkChild(slack.receiveCode(routes.approveLink()));
          yield* waitForSlack((view) => view.workspace?.connecting === "finishing");
          yield* (yield* Workspaces).select(ada.id, other);
          yield* waitForSlack(
            (view) => view.workspace?.workspaceId === other && view.workspace.status === "loaded",
          );
          assert.strictEqual((yield* slack.view).workspace?.connecting, "idle");
          finishing.release();
          yield* Fiber.join(fiber);
          const onOther = yield* slack.view;
          assert.strictEqual(onOther.workspace?.workspaceId, other);
          assert.isNull(onOther.workspace?.connection?.workspace ?? null);
          assert.isNull(onOther.notice);
          yield* (yield* Workspaces).select(ada.id, engine);
          const back = yield* waitForSlack(
            (view) =>
              view.workspace?.workspaceId === engine &&
              view.workspace.connection?.workspace?.status === "connected",
          );
          assert.strictEqual(back.workspace?.connecting, "idle");
        }),
      );
    }),
  );

  it.effect("a disconnect out for one workspace shows only on that workspace", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = adaWorld();
      const other = world.server.addWorkspace("Difference Engine", [[ada, "owner"]]);
      routes.connections.set(engine, {
        teamName: "Example Team",
        status: "connected",
        connectedByName: "Ada",
        disconnectedBy: null,
      });
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          const held = holdRequests(world, `/api/workspaces/${engine}/slack/disconnect`);
          const fiber = yield* Effect.forkChild(slack.disconnect(ada.id, engine));
          yield* waitForSlack((view) => view.workspace?.disconnecting === true);
          yield* (yield* Workspaces).select(ada.id, other);
          const onOther = yield* waitForSlack((view) => view.workspace?.workspaceId === other);
          assert.isFalse(onOther.workspace?.disconnecting);
          held.release();
          yield* Fiber.join(fiber);
        }),
      );
    }),
  );
});

describe("The Slack connection of the selected workspace", () => {
  it.effect("loads with the account's token, and the window is never sent a token", () =>
    Effect.gen(function* () {
      const { world, tokens, engine } = adaWorld();
      const slackViews = makeSlackListener();
      const view = yield* run(world, (slack) => slack.view, slackViews);
      assert.strictEqual(view.workspace?.workspaceId, engine);
      assert.strictEqual(view.workspace?.status, "loaded");
      assert.deepStrictEqual(view.workspace?.connection, {
        available: true,
        workspace: null,
        account: null,
      });
      assert.strictEqual(view.workspace?.connecting, "idle");
      const loads = requestsTo(world, "GET", `/api/workspaces/${engine}/slack`);
      assert.strictEqual(loads[0]?.headers["authorization"], `Bearer ${tokens[0]}`);
      assert.notInclude(JSON.stringify(slackViews), tokens[0] ?? "-");
    }),
  );

  it.effect("connects: opens Slack in the browser, then finishes with the code from the link", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = adaWorld();
      const slackViews = makeSlackListener();
      yield* run(
        world,
        (slack) =>
          Effect.gen(function* () {
            yield* slack.connect(ada.id, engine);
            assert.strictEqual(world.browser.opened.length, 1);
            assert.match(
              world.browser.opened[0] ?? "",
              /^https:\/\/slack\.com\/oauth\/v2\/authorize\?/,
            );
            assert.strictEqual((yield* slack.view).workspace?.connecting, "waiting");

            yield* slack.receiveCode(routes.approveLink());
            const view = yield* slack.view;
            assert.strictEqual(view.workspace?.connecting, "idle");
            assert.strictEqual(view.workspace?.connection?.workspace?.status, "connected");
            assert.strictEqual(view.workspace?.connection?.workspace?.teamName, "Example Team");
            assert.strictEqual(view.workspace?.connection?.account?.status, "connected");
            assert.isNull(view.notice);
          }),
        slackViews,
      );
      // The window never sees Slack's address or the code.
      const sent = JSON.stringify(slackViews);
      assert.notInclude(sent, "slack.com");
      assert.notInclude(sent, routes.attempts[0]?.code ?? "-");
    }),
  );

  it.effect(
    "says why when the person may not connect, Slack is not set up, or the browser does not open",
    () =>
      Effect.gen(function* () {
        const member = adaWorld([grace]);
        yield* run(member.world, (slack) =>
          Effect.gen(function* () {
            yield* slack.connect(grace.id, member.engine);
            const view = yield* slack.view;
            assert.strictEqual(view.notice, slackNotices.notAllowed);
            assert.strictEqual(view.workspace?.connecting, "idle");
            assert.deepStrictEqual(member.world.browser.opened, []);
          }),
        );

        const notSetUp = adaWorld();
        notSetUp.routes.available = false;
        yield* run(notSetUp.world, (slack) =>
          Effect.gen(function* () {
            yield* slack.connect(ada.id, notSetUp.engine);
            assert.strictEqual((yield* slack.view).notice, slackNotices.notSetUp);
          }),
        );

        const noBrowser = adaWorld();
        noBrowser.world.browser.fail = true;
        yield* run(noBrowser.world, (slack) =>
          Effect.gen(function* () {
            yield* slack.connect(ada.id, noBrowser.engine);
            const view = yield* slack.view;
            assert.strictEqual(view.notice, slackNotices.browserNotOpened);
            assert.strictEqual(view.workspace?.connecting, "idle");
          }),
        );
      }),
  );

  it.effect(
    "finishes with a pasted code, refuses text that holds none, and keeps a code for Try again",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine } = adaWorld();
        yield* run(world, (slack) =>
          Effect.gen(function* () {
            yield* slack.connect(ada.id, engine);
            assert.isFalse((yield* slack.view).workspace?.canRetryFinish);
            yield* slack.pasteCode("hello");
            assert.strictEqual((yield* slack.view).notice, slackNotices.notACode);
            assert.strictEqual((yield* slack.view).workspace?.connecting, "waiting");
            // Nothing held: Try again would do nothing, so it is not offered.
            assert.isFalse((yield* slack.view).workspace?.canRetryFinish);

            world.server.mode = "down";
            yield* slack.pasteCode(`  zeke-desktop-dev://slack#code=${routes.approve()}  `);
            const offline = yield* slack.view;
            assert.strictEqual(offline.notice, slackNotices.unreachable);
            assert.strictEqual(offline.workspace?.connecting, "waiting");
            assert.isTrue(offline.workspace?.canRetryFinish);
            assert.notInclude(JSON.stringify(offline), routes.approve());

            world.server.mode = "up";
            yield* slack.tryAgain;
            const view = yield* slack.view;
            assert.isNull(view.notice);
            assert.isFalse(view.workspace?.canRetryFinish);
            assert.strictEqual(view.workspace?.connection?.workspace?.status, "connected");
          }),
        );
      }),
  );

  it.effect(
    "finishes a code another signed-in account started, trying the account on screen first",
    () =>
      Effect.gen(function* () {
        const { world, routes, tokens, engine } = adaWorld([ada, grace]);
        // Grace, an owner of her own workspace, approved at Slack on
        // another computer (or before Zeke restarted): nothing here knows
        // the attempt.
        const graces = world.server.addWorkspace("Difference Engine", [
          [grace, "owner"],
          [ada, "member"],
        ]);
        routes.attempts.push({
          id: "00000000-0000-4000-8000-0000000000a2",
          workspaceId: graces,
          userId: grace.id,
          code: "GraceFinishCode00000000000000000000000000001",
          used: false,
        });
        yield* run(world, (slack) =>
          Effect.gen(function* () {
            yield* slack.pasteCode("GraceFinishCode00000000000000000000000000001");
            const finishes = requestsTo(world, "POST", "/api/slack/connect/finish");
            assert.deepStrictEqual(
              finishes.map((request) => request.headers["authorization"]),
              [`Bearer ${tokens[0]}`, `Bearer ${tokens[1]}`],
            );
            const view = yield* slack.view;
            assert.isNull(view.notice);
            assert.strictEqual(routes.connections.get(graces)?.connectedByName, "Grace");
            // Ada's workspace on screen is left as it was.
            assert.strictEqual(view.workspace?.workspaceId, engine);
            assert.isNull(view.workspace?.connection?.workspace ?? null);
            assert.strictEqual(view.workspace?.connecting, "idle");
          }),
        );
      }),
  );

  it.effect(
    "a refused code of this workspace's own attempt says nothing once it is connected",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine } = adaWorld();
        yield* run(world, (slack) =>
          Effect.gen(function* () {
            yield* slack.connect(ada.id, engine);
            const link = routes.approveLink();
            // Finished on another computer meanwhile: the code is spent there.
            const attempt = routes.attempts.at(-1);
            if (attempt !== undefined) attempt.used = true;
            routes.connections.set(engine, {
              teamName: "Example Team",
              status: "connected",
              connectedByName: "Ada",
              disconnectedBy: null,
            });
            yield* slack.refresh;
            yield* slack.receiveCode(link);
            assert.isNull((yield* slack.view).notice);
            assert.strictEqual(requestsTo(world, "POST", "/api/slack/connect/finish").length, 1);
          }),
        );
      }),
  );

  it.effect("a code nobody here started says so, and disconnecting is the owner's", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = adaWorld();
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          yield* slack.receiveCode(bare("NobodysFinishCode000000000000000000000000001"));
          assert.strictEqual((yield* slack.view).notice, slackNotices.codeNotValid);
          routes.connections.set(engine, {
            teamName: "Example Team",
            status: "connected",
            connectedByName: "Ada",
            disconnectedBy: null,
          });
          yield* slack.refresh;
          // Connected already, the code still says so: it may be anyone's.
          yield* slack.receiveCode(bare("NobodysFinishCode000000000000000000000000002"));
          assert.strictEqual((yield* slack.view).notice, slackNotices.codeNotValid);

          yield* slack.disconnect(ada.id, engine);
          const view = yield* slack.view;
          assert.strictEqual(view.workspace?.connection?.workspace?.status, "disconnected");
          assert.strictEqual(view.workspace?.disconnecting, false);
        }),
      );

      const member = adaWorld([grace]);
      yield* run(member.world, (slack) =>
        Effect.gen(function* () {
          yield* slack.disconnect(grace.id, member.engine);
          assert.strictEqual((yield* slack.view).notice, slackNotices.notAllowed);
        }),
      );
    }),
  );

  it.effect("a start answered after its workspace left the screen opens no browser", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const other = world.server.addWorkspace("Difference Engine", [[ada, "owner"]]);
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          const start = holdRequests(world, `/api/workspaces/${engine}/slack/connect`);
          const connecting = yield* Effect.forkChild(slack.connect(ada.id, engine));
          yield* waitForSlack(() => start.held() === 1);
          yield* (yield* Workspaces).select(ada.id, other);
          yield* waitForSlack((view) => view.workspace?.workspaceId === other);
          start.release();
          yield* Fiber.join(connecting);
          assert.deepStrictEqual(world.browser.opened, []);
          yield* (yield* Workspaces).select(ada.id, engine);
          const back = yield* waitForSlack(
            (view) => view.workspace?.workspaceId === engine && view.workspace.status === "loaded",
          );
          assert.strictEqual(back.workspace?.connecting, "idle");
        }),
      );
    }),
  );

  for (const how of ["answer", "fail"] as const) {
    it.effect(
      `a start that ${how === "answer" ? "answers" : "fails"} late leaves a connection started for another workspace meanwhile`,
      () =>
        Effect.gen(function* () {
          const { world, engine } = adaWorld();
          const other = world.server.addWorkspace("Difference Engine", [[ada, "owner"]]);
          yield* run(world, (slack) =>
            Effect.gen(function* () {
              const start = holdRequests(world, `/api/workspaces/${engine}/slack/connect`);
              const connecting = yield* Effect.forkChild(slack.connect(ada.id, engine));
              yield* waitForSlack(() => start.held() === 1);
              yield* (yield* Workspaces).select(ada.id, other);
              yield* waitForSlack(
                (view) =>
                  view.workspace?.workspaceId === other && view.workspace.status === "loaded",
              );
              yield* slack.connect(ada.id, other);
              yield* waitForSlack((view) => view.workspace?.connecting === "waiting");
              start.release(how);
              yield* Fiber.join(connecting);
              const after = yield* waitForSlack((view) => view.workspace?.workspaceId === other);
              assert.strictEqual(after.workspace?.connecting, "waiting");
              assert.strictEqual(world.browser.opened.length, 1);
            }),
          );
        }),
    );
  }

  it.effect("the window's calls are decoded; a bad one changes nothing", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      yield* run(world, () =>
        Effect.gen(function* () {
          const handlers = yield* makeSlackIpcHandlers;
          const refused = yield* handlers["slack:connect"]({
            accountId: ada.id,
            workspaceId: "nope",
          });
          assert.isNull(refused.notice);
          assert.deepStrictEqual(world.browser.opened, []);
          yield* handlers["slack:paste-code"]("x".repeat(5000));
          assert.deepStrictEqual(requestsTo(world, "POST", "/api/slack/connect/finish"), []);
          const view = yield* handlers["slack:connect"]({ accountId: ada.id, workspaceId: engine });
          assert.strictEqual(view.workspace?.connecting, "waiting");
        }),
      );
    }),
  );
});
