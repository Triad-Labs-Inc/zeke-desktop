import { assert, describe, it } from "@effect/vitest";
import type { SlackView, WorkspacesView } from "@zeke/shared";
import { slackChannelsPageSize } from "@zeke/shared/slackChannelLimits";
import { slackPeoplePageSize } from "@zeke/shared/slackPeopleLimits";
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
  settle,
  type TestUser,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import {
  type FakeSlackChannel,
  type FakeSlackPerson,
  installSlackRoutes,
  makeSlackListener,
  slackLayer,
  waitForSlack,
} from "./slackFakes.ts";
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
        purpose: "workspace",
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
          purpose: "workspace",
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
          // Ada's own account too, as a workspace connect connects it.
          routes.accounts.set(`${engine}/${ada.id}`, "connected");
          yield* slack.refresh;
          // Connected already, a pasted code still says so: it may be mistyped.
          yield* slack.pasteCode("NobodysFinishCode000000000000000000000000002");
          assert.strictEqual((yield* slack.view).notice, slackNotices.codeNotValid);
          // A link says nothing then: Slack's page, still open after a
          // restart, opening the app again for the code that connected it.
          yield* slack.receiveCode(bare("NobodysFinishCode000000000000000000000000003"));
          assert.isNull((yield* slack.view).notice);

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

/** A third person, for the order of accounts a code is tried with. */
const linus: TestUser = {
  id: "linusUserId00000000000000000000l",
  name: "Linus",
  email: "linus@test.invalid",
};

describe("Which accounts a code is sent with", () => {
  it.effect(
    "a link of an unknown attempt waits while any stored account is still checked, then goes once",
    () =>
      Effect.gen(function* () {
        const { world, routes, tokens } = adaWorld([ada, grace]);
        const graces = world.server.addWorkspace("Difference Engine", [[grace, "owner"]]);
        // Grace's check is slow; Ada's answers at once.
        const gracesCheck = holdRequests(world, "/api/me", { token: tokens[1] ?? "" });
        routes.attempts.push({
          id: "00000000-0000-4000-8000-0000000000b1",
          workspaceId: graces,
          userId: grace.id,
          code: "GraceColdFinishCode00000000000000000000001",
          used: false,
          purpose: "workspace",
        });
        yield* run(
          world,
          (slack) =>
            Effect.gen(function* () {
              yield* waitForView(
                (view) =>
                  view.accounts.find((account) => account.id === ada.id)?.status === "signed-in",
              );
              yield* slack.receiveCode(bare("GraceColdFinishCode00000000000000000000001"));
              yield* waitForSlack(slackSettled);
              assert.strictEqual((yield* slack.view).notice, slackNotices.notReady);
              // Not sent with Ada alone, which would answer "not found".
              assert.deepStrictEqual(requestsTo(world, "POST", "/api/slack/connect/finish"), []);
              gracesCheck.release();
              yield* waitForSlack(() => routes.connections.get(graces)?.status === "connected");
              yield* waitForView((view) =>
                view.accounts.every((account) => account.status === "signed-in"),
              );
              yield* waitForSlack(slackSettled);
              assert.isNull((yield* slack.view).notice);
              assert.deepStrictEqual(
                requestsTo(world, "POST", "/api/slack/connect/finish").map(
                  (request) => request.headers["authorization"],
                ),
                [`Bearer ${tokens[0]}`, `Bearer ${tokens[1]}`],
              );
            }),
          makeSlackListener(),
          { midCheck: true },
        );
      }),
  );

  it.effect(
    "a code that waited is sent once, however many accounts changes come while a finish is out",
    () =>
      Effect.gen(function* () {
        const { world, routes, tokens, engine } = adaWorld([ada, grace]);
        const graces = world.server.addWorkspace("Difference Engine", [[grace, "owner"]]);
        yield* run(world, (slack) =>
          Effect.gen(function* () {
            const accounts = yield* Accounts;
            yield* (yield* Workspaces).select(grace.id, graces);
            yield* waitForSlack(
              (view) =>
                view.workspace?.workspaceId === graces && view.workspace.status === "loaded",
            );
            yield* slack.connect(grace.id, graces);
            const gracesLink = routes.approveLink(0);
            // Finished elsewhere meanwhile: the server will not find it.
            const gracesAttempt = routes.attempts[0];
            if (gracesAttempt !== undefined) gracesAttempt.used = true;
            yield* (yield* Workspaces).select(ada.id, engine);
            yield* waitForSlack(
              (view) =>
                view.workspace?.workspaceId === engine && view.workspace.status === "loaded",
            );
            yield* slack.connect(ada.id, engine);
            const adasLink = routes.approveLink(1);

            // Grace's account is checked again, slowly: her link waits.
            const gracesCheck = holdRequests(world, "/api/me", { token: tokens[1] ?? "" });
            yield* Effect.forkChild(accounts.checkAccounts);
            yield* waitForView(
              (view) =>
                view.accounts.find((account) => account.id === grace.id)?.status === "checking" &&
                view.accounts.find((account) => account.id === ada.id)?.status === "signed-in",
            );
            yield* slack.receiveCode(gracesLink);
            assert.strictEqual((yield* slack.view).notice, slackNotices.notReady);

            // Ada's finish holds the lock while the accounts change three times.
            const adasFinish = holdRequests(world, "/api/slack/connect/finish", { count: 1 });
            const finishing = yield* Effect.forkChild(slack.receiveCode(adasLink));
            yield* waitForSlack(() => adasFinish.held() === 1);
            yield* accounts.showNotice("First change.");
            yield* accounts.showNotice("Second change.");
            gracesCheck.release();
            yield* waitForView(
              (view) =>
                view.accounts.find((account) => account.id === grace.id)?.status === "signed-in",
            );
            adasFinish.release();
            yield* Fiber.join(finishing);
            for (let index = 0; index < 20; index += 1) {
              yield* settle;
            }
            const gracesFinishes = requestsTo(world, "POST", "/api/slack/connect/finish").filter(
              (request) => request.body?.includes(gracesLink.code) === true,
            );
            assert.deepStrictEqual(
              gracesFinishes.map((request) => request.headers["authorization"]),
              [`Bearer ${tokens[1]}`],
            );
            assert.strictEqual(routes.connections.get(engine)?.status, "connected");
          }),
        );
      }),
  );

  it.effect(
    "a pasted code goes to the account on screen, then the waiting connection's, then the others",
    () =>
      Effect.gen(function* () {
        const { world, routes, tokens, engine } = adaWorld([ada, grace, linus]);
        const graces = world.server.addWorkspace("Difference Engine", [[grace, "owner"]]);
        const linuses = world.server.addWorkspace("Jacquard Loom", [[linus, "owner"]]);
        yield* run(world, (slack) =>
          Effect.gen(function* () {
            // Grace starts connecting her workspace, then Ada's is on screen.
            yield* (yield* Workspaces).select(grace.id, graces);
            yield* waitForSlack(
              (view) =>
                view.workspace?.workspaceId === graces && view.workspace.status === "loaded",
            );
            yield* slack.connect(grace.id, graces);
            yield* (yield* Workspaces).select(ada.id, engine);
            yield* waitForSlack(
              (view) =>
                view.workspace?.workspaceId === engine && view.workspace.status === "loaded",
            );
            // Linus approved at Slack before a restart: a code of his.
            routes.attempts.push({
              id: "00000000-0000-4000-8000-0000000000d1",
              workspaceId: linuses,
              userId: linus.id,
              code: "LinusFinishCode0000000000000000000000000001",
              used: false,
              purpose: "workspace",
            });
            yield* slack.pasteCode("LinusFinishCode0000000000000000000000000001");
            assert.deepStrictEqual(
              requestsTo(world, "POST", "/api/slack/connect/finish").map(
                (request) => request.headers["authorization"],
              ),
              [`Bearer ${tokens[0]}`, `Bearer ${tokens[1]}`, `Bearer ${tokens[2]}`],
            );
            assert.strictEqual(routes.connections.get(linuses)?.status, "connected");
            assert.isNull((yield* slack.view).notice);

            // Grace's own code stops at her: Linus is never asked.
            const before = requestsTo(world, "POST", "/api/slack/connect/finish").length;
            yield* slack.pasteCode(routes.attempts[0]?.code ?? "");
            assert.deepStrictEqual(
              requestsTo(world, "POST", "/api/slack/connect/finish")
                .slice(before)
                .map((request) => request.headers["authorization"]),
              [`Bearer ${tokens[0]}`, `Bearer ${tokens[1]}`],
            );
            assert.strictEqual(routes.connections.get(graces)?.status, "connected");
          }),
        );
      }),
  );

  it.effect("a pasted code of another account finishes while this account's connection waits", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = adaWorld([ada, grace]);
      const graces = world.server.addWorkspace("Difference Engine", [[grace, "owner"]]);
      routes.attempts.push({
        id: "00000000-0000-4000-8000-0000000000d2",
        workspaceId: graces,
        userId: grace.id,
        code: "GraceFinishCode00000000000000000000000000002",
        used: false,
        purpose: "workspace",
      });
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          yield* slack.connect(ada.id, engine);
          yield* slack.pasteCode("GraceFinishCode00000000000000000000000000002");
          assert.strictEqual(routes.connections.get(graces)?.status, "connected");
          const view = yield* slack.view;
          assert.isNull(view.notice);
          // Ada's own connection keeps waiting for its code.
          assert.strictEqual(view.workspace?.connecting, "waiting");
        }),
      );
    }),
  );
});

describe("Try again", () => {
  it.effect("is kept per workspace: a code for one never takes another's away", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = adaWorld();
      const other = world.server.addWorkspace("Difference Engine", [[ada, "owner"]]);
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          yield* slack.connect(ada.id, engine);
          const enginesLink = routes.approveLink();
          world.server.mode = "down";
          yield* slack.receiveCode(enginesLink);
          assert.isTrue((yield* slack.view).workspace?.canRetryFinish);
          world.server.mode = "up";

          yield* (yield* Workspaces).select(ada.id, other);
          yield* waitForSlack(
            (view) => view.workspace?.workspaceId === other && view.workspace.status === "loaded",
          );
          assert.isFalse((yield* slack.view).workspace?.canRetryFinish);
          yield* slack.connect(ada.id, other);
          const othersLink = routes.approveLink();
          world.server.mode = "down";
          yield* slack.receiveCode(othersLink);
          assert.isTrue((yield* slack.view).workspace?.canRetryFinish);
          world.server.mode = "up";
          yield* slack.tryAgain;
          assert.strictEqual(routes.connections.get(other)?.status, "connected");
          // A mistyped paste on this page leaves the first workspace's code.
          yield* slack.pasteCode("MistypedFinishCode00000000000000000000000001");
          assert.strictEqual((yield* slack.view).notice, slackNotices.codeNotValid);

          yield* (yield* Workspaces).select(ada.id, engine);
          const back = yield* waitForSlack(
            (view) => view.workspace?.workspaceId === engine && view.workspace.status === "loaded",
          );
          assert.isTrue(back.workspace?.canRetryFinish);
          yield* slack.tryAgain;
          const view = yield* slack.view;
          assert.strictEqual(view.workspace?.connection?.workspace?.status, "connected");
          assert.isFalse(view.workspace?.canRetryFinish);
        }),
      );
    }),
  );
});

/** The Analytical Engine, connected to Slack by Ada. */
const connectedWorld = (users: ReadonlyArray<TestUser> = [ada]) => {
  const world = adaWorld(users);
  world.routes.connections.set(world.engine, {
    teamName: "Example Team",
    status: "connected",
    connectedByName: "Ada",
    disconnectedBy: null,
  });
  return world;
};

/** The Members tab with every person on it, as the window asks for it first. */
const members = { tab: "members", filter: "all" } as const;

const slackPerson = (id: string, name: string, fields: Partial<FakeSlackPerson> = {}) => ({
  id,
  name,
  kind: "person" as const,
  company: null,
  external: false,
  match: null,
  ...fields,
});

describe("One's own Slack account", () => {
  it.effect(
    "a member connects their own account once the workspace is connected, and disconnects it",
    () =>
      Effect.gen(function* () {
        const notYet = adaWorld([grace]);
        yield* run(notYet.world, (slack) =>
          Effect.gen(function* () {
            yield* slack.connect(grace.id, notYet.engine, "own");
            assert.strictEqual((yield* slack.view).notice, slackNotices.notConnected);
            assert.deepStrictEqual(notYet.world.browser.opened, []);
          }),
        );

        const { world, routes, engine } = connectedWorld([grace]);
        yield* run(world, (slack) =>
          Effect.gen(function* () {
            yield* slack.connect(grace.id, engine, "own");
            const waiting = yield* slack.view;
            assert.strictEqual(waiting.workspace?.connecting, "waiting");
            assert.strictEqual(waiting.workspace?.connectingPurpose, "own");
            const start = requestsTo(world, "POST", `/api/workspaces/${engine}/slack/connect`);
            assert.deepStrictEqual(JSON.parse(start[0]?.body ?? "{}"), {
              purpose: "own",
              desktopBuild: "development",
            });

            yield* slack.receiveCode(routes.approveLink());
            const connected = yield* slack.view;
            assert.strictEqual(connected.workspace?.connecting, "idle");
            assert.strictEqual(connected.workspace?.connection?.account?.status, "connected");
            // Connecting one's own account leaves the workspace as it was.
            assert.strictEqual(connected.workspace?.connection?.workspace?.connectedByName, "Ada");

            yield* slack.disconnectOwn(grace.id, engine);
            const after = yield* slack.view;
            assert.isNull(after.workspace?.connection?.account);
            assert.strictEqual(after.workspace?.disconnectingAccount, false);
            assert.strictEqual(after.workspace?.connection?.workspace?.status, "connected");
          }),
        );
      }),
  );
});

describe("The People tab", () => {
  it.effect("loads only when opened, pages, searches, and reloads quietly on a change", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([grace]);
      routes.people.set(engine, [
        slackPerson("p1", "Ada Example", {
          match: { userId: ada.id, name: "Ada", how: "email" },
        }),
        slackPerson("p2", "Alerts Example", { kind: "app" }),
        slackPerson("p3", "Grace Example"),
        slackPerson("p4", "Linus Example"),
        slackPerson("p5", "Partner Example", { external: true, company: "Example Partner" }),
        slackPerson("p7", "Mia Example"),
        slackPerson("p8", "Gus Example", { guest: true }),
      ]);
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          const first = yield* slack.view;
          assert.isNull(first.workspace?.people);
          assert.strictEqual(first.workspace?.connection?.people?.count, 7);
          assert.strictEqual(first.workspace?.connection?.people?.members, 4);
          assert.strictEqual(first.workspace?.connection?.people?.apps, 1);
          assert.deepStrictEqual(
            requestsTo(world, "GET", `/api/workspaces/${engine}/slack/people`),
            [],
          );

          yield* slack.searchPeople(grace.id, engine, "", members);
          assert.deepStrictEqual(routes.peopleTabs.at(-1), { tab: "members", filter: "all" });
          const page = (yield* slack.view).workspace?.people;
          assert.strictEqual(page?.status, "loaded");
          assert.deepStrictEqual(page?.show, { tab: "members", filter: "all" });
          // No app, no one of another company, no guest.
          assert.deepStrictEqual(
            page?.people.map((person) => person.name),
            ["Ada Example", "Grace Example", "Linus Example"],
          );
          assert.isTrue(page?.hasMore);
          assert.deepStrictEqual(page?.matchedUserIds, [ada.id]);
          assert.deepStrictEqual(page?.counts, { all: 4, inZeke: 1, invited: 0, notInZeke: 3 });

          yield* slack.morePeople(grace.id, engine);
          const more = (yield* slack.view).workspace?.people;
          assert.strictEqual(more?.people.length, 4);
          assert.isFalse(more?.hasMore);
          // A next page says no counts: the first page's stay.
          assert.deepStrictEqual(more?.counts, { all: 4, inZeke: 1, invited: 0, notInZeke: 3 });

          yield* slack.searchPeople(grace.id, engine, "lin", members);
          assert.deepStrictEqual(
            (yield* slack.view).workspace?.people?.people.map((person) => person.name),
            ["Linus Example"],
          );

          // A change elsewhere: the same search loads again.
          routes.people.get(engine)?.push(slackPerson("p6", "Linnea Example"));
          yield* slack.refreshQuietly;
          assert.deepStrictEqual(
            (yield* slack.view).workspace?.people?.people.map((person) => person.name),
            ["Linus Example", "Linnea Example"],
          );

          world.server.mode = "down";
          yield* slack.searchPeople(grace.id, engine, "lin", members);
          const offline = (yield* slack.view).workspace?.people;
          assert.strictEqual(offline?.status, "unreachable");
          assert.strictEqual(offline?.people.length, 2);
        }),
      );
    }),
  );

  it.effect("the Members filter and the Apps tab are new searches, each in its own tab", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([grace]);
      routes.people.set(engine, [
        slackPerson("p1", "Ada Example", {
          match: { userId: ada.id, name: "Ada", how: "email" },
        }),
        slackPerson("p2", "Alerts Example", { kind: "app" }),
        slackPerson("p3", "Grace Example", { invited: true }),
        slackPerson("p4", "Linus Example"),
      ]);
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          yield* slack.searchPeople(grace.id, engine, "", { tab: "members", filter: "invited" });
          assert.deepStrictEqual(routes.peopleTabs.at(-1), { tab: "members", filter: "invited" });
          const invited = (yield* slack.view).workspace?.people;
          assert.deepStrictEqual(invited?.show, { tab: "members", filter: "invited" });
          assert.deepStrictEqual(
            invited?.people.map((person) => [person.name, person.invited]),
            [["Grace Example", true]],
          );
          assert.deepStrictEqual(invited?.counts, { all: 3, inZeke: 1, invited: 1, notInZeke: 1 });

          yield* slack.searchPeople(grace.id, engine, "", { tab: "members", filter: "notInZeke" });
          assert.deepStrictEqual(
            (yield* slack.view).workspace?.people?.people.map((person) => person.name),
            ["Linus Example"],
          );

          // The Apps tab: its own search, its search within it, and no counts.
          yield* slack.searchPeople(grace.id, engine, "ex", { tab: "apps" });
          assert.deepStrictEqual(routes.peopleTabs.at(-1), { tab: "apps", filter: null });
          const apps = (yield* slack.view).workspace?.people;
          assert.deepStrictEqual(apps?.show, { tab: "apps" });
          assert.isNull(apps?.counts);
          assert.deepStrictEqual(
            apps?.people.map((person) => person.name),
            ["Alerts Example"],
          );
        }),
      );
    }),
  );

  it.effect("against a server before tabs, holds its pages as they come, with no counts", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([grace]);
      routes.peopleByTabs = false;
      routes.people.set(engine, [
        slackPerson("p1", "Ada Example", {
          match: { userId: ada.id, name: "Ada", how: "email" },
        }),
        slackPerson("p2", "Alerts Example", { kind: "app" }),
        slackPerson("p3", "Partner Example", { external: true, company: "Example Partner" }),
      ]);
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          assert.isUndefined((yield* slack.view).workspace?.connection?.people?.members);
          yield* slack.searchPeople(grace.id, engine, "", members);
          const page = (yield* slack.view).workspace?.people;
          // Everyone, as 0.1.10 showed them: the window shows them as Members.
          assert.deepStrictEqual(
            page?.people.map((person) => person.name),
            ["Ada Example", "Alerts Example", "Partner Example"],
          );
          assert.isNull(page?.counts);
          assert.isFalse(page?.hasMore);
        }),
      );
    }),
  );

  it.effect("a reload asks for every row shown, so the pages of Show more stay", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([grace]);
      routes.peoplePageSize = slackPeoplePageSize;
      const many = Array.from({ length: 120 }, (_, index) =>
        slackPerson(
          `p${String(index).padStart(3, "0")}`,
          `Person ${String(index).padStart(3, "0")}`,
        ),
      );
      routes.people.set(engine, many);
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          yield* slack.searchPeople(grace.id, engine, "", members);
          yield* slack.morePeople(grace.id, engine);
          assert.strictEqual((yield* slack.view).workspace?.people?.people.length, 100);

          yield* slack.refreshQuietly;
          assert.strictEqual(routes.peopleLimits.at(-1), "100");
          const after = (yield* slack.view).workspace?.people;
          assert.strictEqual(after?.people.length, 100);
          assert.isTrue(after?.hasMore);
          // A first page alone asks for no more than a page.
          yield* slack.searchPeople(grace.id, engine, "Person 0", members);
          assert.isNull(routes.peopleLimits.at(-1));
        }),
      );
    }),
  );

  it.effect(
    "an owner matches and unmatches by hand, and is told when someone else got there first",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine } = connectedWorld([ada]);
        routes.people.set(engine, [
          slackPerson("p1", "Ada Example", {
            match: { userId: ada.id, name: "Ada", how: "email" },
          }),
          slackPerson("p3", "Grace Example"),
        ]);
        yield* run(world, (slack) =>
          Effect.gen(function* () {
            yield* slack.searchPeople(ada.id, engine, "", members);
            yield* slack.matchPerson(ada.id, engine, "p3", { kind: "member", userId: grace.id });
            const matched = (yield* slack.view).workspace?.people;
            assert.deepStrictEqual(
              matched?.people.find((person) => person.id === "p3")?.match?.how,
              "admin",
            );
            assert.sameMembers([...(matched?.matchedUserIds ?? [])], [ada.id, grace.id]);
            assert.deepStrictEqual(matched?.matching, []);

            const loadsBefore = requestsTo(
              world,
              "GET",
              `/api/workspaces/${engine}/slack/people`,
            ).length;
            yield* slack.matchPerson(ada.id, engine, "p1", { kind: "member", userId: grace.id });
            // The refusal shows on the person's row, with the choice for Try again.
            const refused = yield* slack.view;
            assert.isNull(refused.notice);
            assert.deepStrictEqual(refused.workspace?.people?.matchFailures, [
              {
                personId: "p1",
                notice: slackNotices.matchTaken,
                choice: { kind: "member", userId: grace.id },
              },
            ]);
            // And the list, out of date, is loaded again.
            assert.strictEqual(
              requestsTo(world, "GET", `/api/workspaces/${engine}/slack/people`).length,
              loadsBefore + 1,
            );

            yield* slack.matchPerson(ada.id, engine, "p1", { kind: "notInZeke" });
            const unmatched = (yield* slack.view).workspace?.people;
            assert.isNull(unmatched?.people.find((person) => person.id === "p1")?.match);
            assert.isTrue(unmatched?.people.find((person) => person.id === "p1")?.pinned);
            assert.deepStrictEqual(unmatched?.matchedUserIds, [grace.id]);
            // A new match of that person takes its failure away.
            assert.deepStrictEqual(unmatched?.matchFailures, []);

            yield* slack.refreshFromSlack(ada.id, engine);
            assert.strictEqual(routes.refreshes, 1);
            assert.strictEqual((yield* slack.view).workspace?.refreshing, false);
          }),
        );

        const member = connectedWorld([grace]);
        member.routes.people.set(member.engine, [slackPerson("p3", "Grace Example")]);
        yield* run(member.world, (slack) =>
          Effect.gen(function* () {
            yield* slack.searchPeople(grace.id, member.engine, "", members);
            yield* slack.matchPerson(grace.id, member.engine, "p3", {
              kind: "member",
              userId: grace.id,
            });
            assert.strictEqual(
              (yield* slack.view).workspace?.people?.matchFailures[0]?.notice,
              slackNotices.notAllowedPeople,
            );
            yield* slack.refreshFromSlack(grace.id, member.engine);
            // A failed Refresh shows in the workspace's row, not as the page's notice.
            const view = yield* slack.view;
            assert.strictEqual(view.workspace?.refreshFailure, slackNotices.notAllowedPeople);
            assert.isNull(view.notice);
            assert.strictEqual(member.routes.refreshes, 0);
          }),
        );
      }),
  );

  it.effect("who is matched after a choice is the server's answer, or the list loaded again", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([ada]);
      routes.people.set(engine, [
        slackPerson("p1", "Ada Example"),
        slackPerson("p2", "Linus Example"),
        slackPerson("p3", "Grace Example"),
      ]);
      const people = () => routes.people.get(engine) ?? [];
      const matchOn = (id: string, userId: string) => {
        const person = people().find((each) => each.id === id);
        if (person !== undefined) person.match = { userId, name: "Someone", how: "email" };
      };
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          yield* slack.searchPeople(ada.id, engine, "", members);
          assert.deepStrictEqual((yield* slack.view).workspace?.people?.matchedUserIds, []);
          // The server matched someone meanwhile (a displaced member, by email):
          // the answer says so, though the list was not loaded again.
          matchOn("p2", "user-linus");
          yield* slack.matchPerson(ada.id, engine, "p3", { kind: "member", userId: grace.id });
          assert.sameMembers(
            [...((yield* slack.view).workspace?.people?.matchedUserIds ?? [])],
            ["user-linus", grace.id],
          );

          // A server before the answer said it: the list is loaded again.
          routes.matchAnswersMatched = false;
          matchOn("p1", ada.id);
          const loadsBefore = requestsTo(world, "GET", peoplePath(engine)).length;
          yield* slack.matchPerson(ada.id, engine, "p3", { kind: "notInZeke" });
          assert.strictEqual(requestsTo(world, "GET", peoplePath(engine)).length, loadsBefore + 1);
          const reloaded = (yield* slack.view).workspace?.people;
          assert.sameMembers([...(reloaded?.matchedUserIds ?? [])], ["user-linus", ada.id]);
          assert.isTrue(reloaded?.people.find((person) => person.id === "p3")?.pinned);
        }),
      );
    }),
  );

  it.effect("the window's People calls are decoded; a bad one changes nothing", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([ada]);
      routes.people.set(engine, [slackPerson("p3", "Grace Example")]);
      yield* run(world, () =>
        Effect.gen(function* () {
          const handlers = yield* makeSlackIpcHandlers;
          yield* handlers["slack:search-people"]({
            accountId: ada.id,
            workspaceId: engine,
            query: "x".repeat(500),
          });
          // A person id that is not a UUID, a user id of another shape, and
          // the request's shape before choices.
          yield* handlers["slack:match-person"]({
            accountId: ada.id,
            workspaceId: engine,
            personId: "p3",
            choice: { kind: "notInZeke" },
          });
          yield* handlers["slack:match-person"]({
            accountId: ada.id,
            workspaceId: engine,
            personId: "00000000-0000-4000-8000-0000000000a3",
            choice: { kind: "member", userId: "not a user id" },
          });
          yield* handlers["slack:match-person"]({
            accountId: ada.id,
            workspaceId: engine,
            personId: "00000000-0000-4000-8000-0000000000a3",
            userId: null,
          });
          // A tab or filter the window does not name, or none.
          yield* handlers["slack:search-people"]({
            accountId: ada.id,
            workspaceId: engine,
            query: "",
          });
          yield* handlers["slack:search-people"]({
            accountId: ada.id,
            workspaceId: engine,
            query: "",
            show: { tab: "people" },
          });
          yield* handlers["slack:search-people"]({
            accountId: ada.id,
            workspaceId: engine,
            query: "",
            show: { tab: "members", filter: "everyone" },
          });
          // Apps has no filter: the search is its text alone.
          yield* handlers["slack:search-people"]({
            accountId: ada.id,
            workspaceId: engine,
            query: "",
            show: { tab: "members" },
          });
          assert.deepStrictEqual(
            world.server.requests.filter((request) => request.path.includes("/slack/people")),
            [],
          );
          const view = yield* handlers["slack:search-people"]({
            accountId: ada.id,
            workspaceId: engine,
            query: "",
            show: { tab: "members", filter: "all" },
          });
          assert.strictEqual(view.workspace?.people?.people[0]?.name, "Grace Example");
        }),
      );
    }),
  );
});

const fivePeople = () => [
  slackPerson("p1", "Ada Example"),
  slackPerson("p2", "Grace Example"),
  slackPerson("p3", "Linus Example"),
  slackPerson("p4", "Mary Example"),
  slackPerson("p5", "Nomail Example"),
];
const peoplePath = (engine: string) => `/api/workspaces/${engine}/slack/people`;

describe("The People tab, while it is shown", () => {
  it.effect("holds people only while the window shows the tab, and reloads none hidden", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([grace]);
      routes.people.set(engine, fivePeople());
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          yield* slack.setPeopleShown(grace.id, engine, true);
          yield* slack.searchPeople(grace.id, engine, "", members);
          assert.strictEqual((yield* slack.view).workspace?.people?.people.length, 3);
          yield* slack.setPeopleShown(grace.id, engine, false);
          assert.isNull((yield* slack.view).workspace?.people);
          const before = requestsTo(world, "GET", peoplePath(engine)).length;
          yield* slack.refreshQuietly;
          yield* slack.morePeople(grace.id, engine);
          assert.strictEqual(requestsTo(world, "GET", peoplePath(engine)).length, before);
          assert.isNull((yield* slack.view).workspace?.people);
        }),
      );
    }),
  );

  it.effect(
    "an ask that could start nothing goes once the account is confirmed, not again after a failure",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine } = connectedWorld([grace]);
        routes.people.set(engine, fivePeople());
        const check = holdRequests(world, "/api/me");
        yield* run(
          world,
          (slack) =>
            Effect.gen(function* () {
              yield* waitForView((view) => view.accounts.some((a) => a.status === "checking"));
              // The window shows the tab and asks, as on mount: no session yet.
              yield* slack.setPeopleShown(grace.id, engine, true);
              yield* slack.searchPeople(grace.id, engine, "lin", members);
              assert.deepStrictEqual(requestsTo(world, "GET", peoplePath(engine)), []);
              assert.isNull((yield* slack.view).workspace?.people ?? null);

              check.release();
              const loaded = yield* waitForSlack(
                (view) => view.workspace?.people?.status === "loaded",
              );
              assert.strictEqual(loaded.workspace?.people?.query, "lin");
              assert.deepStrictEqual(
                loaded.workspace?.people?.people.map((person) => person.name),
                ["Linus Example"],
              );
              assert.strictEqual(requestsTo(world, "GET", peoplePath(engine)).length, 1);

              // A failure is held with Try again: no change asks again by itself.
              world.server.mode = "down";
              yield* slack.setPeopleShown(grace.id, engine, false);
              yield* slack.setPeopleShown(grace.id, engine, true);
              yield* slack.searchPeople(grace.id, engine, "lin", members);
              assert.strictEqual((yield* slack.view).workspace?.people?.status, "unreachable");
              assert.strictEqual(requestsTo(world, "GET", peoplePath(engine)).length, 2);
              // A change of the selection runs the kept ask's check: it starts nothing.
              yield* (yield* Workspaces).select(grace.id, engine);
              yield* settle;
              assert.strictEqual(requestsTo(world, "GET", peoplePath(engine)).length, 2);
              assert.strictEqual((yield* slack.view).workspace?.people?.status, "unreachable");
            }),
          makeSlackListener(),
          { midCheck: true },
        );
      }),
  );

  it.effect("an ask kept for a hidden tab starts nothing once the account is confirmed", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([grace]);
      routes.people.set(engine, fivePeople());
      const check = holdRequests(world, "/api/me");
      yield* run(
        world,
        (slack) =>
          Effect.gen(function* () {
            yield* waitForView((view) => view.accounts.some((a) => a.status === "checking"));
            yield* slack.setPeopleShown(grace.id, engine, true);
            yield* slack.searchPeople(grace.id, engine, "", members);
            yield* slack.setPeopleShown(grace.id, engine, false);
            check.release();
            yield* waitForSlack((view) => view.workspace?.status === "loaded");
            yield* settle;
            assert.deepStrictEqual(requestsTo(world, "GET", peoplePath(engine)), []);
            assert.isNull((yield* slack.view).workspace?.people ?? null);
          }),
        makeSlackListener(),
        { midCheck: true },
      );
    }),
  );

  it.effect("a reload during Show more waits for its page, then runs, keeping both pages", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([grace]);
      routes.peoplePageSize = slackPeoplePageSize;
      routes.people.set(
        engine,
        Array.from({ length: 120 }, (_, index) =>
          slackPerson(
            `p${String(index).padStart(3, "0")}`,
            `Person ${String(index).padStart(3, "0")}`,
          ),
        ),
      );
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          yield* slack.searchPeople(grace.id, engine, "", members);
          const held = holdRequests(world, peoplePath(engine), { count: 1 });
          const more = yield* Effect.forkChild(slack.morePeople(grace.id, engine));
          yield* waitForSlack((view) => view.workspace?.people?.loadingMore === true);
          const before = routes.peopleLimits.length;
          yield* slack.refreshQuietly;
          // Nothing replaced the page that is out.
          assert.strictEqual(routes.peopleLimits.length, before);
          assert.isTrue((yield* slack.view).workspace?.people?.loadingMore);
          held.release();
          yield* Fiber.join(more);
          yield* waitForSlack(() => routes.peopleLimits.length === before + 2);
          // The page came in, then the reload ran, asking for every row shown.
          assert.strictEqual(routes.peopleLimits.at(-1), "100");
          const after = yield* waitForSlack(
            (view) =>
              view.workspace?.people?.people.length === 100 && !view.workspace.people.loadingMore,
          );
          assert.isTrue(after.workspace?.people?.hasMore);
        }),
      );
    }),
  );

  it.effect("an older search's answer arriving after a newer one changes nothing", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([grace]);
      routes.people.set(engine, fivePeople());
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          const held = holdRequests(world, peoplePath(engine), { count: 1 });
          const older = yield* Effect.forkChild(slack.searchPeople(grace.id, engine, "a", members));
          yield* waitForSlack((view) => view.workspace?.people?.query === "a");
          yield* slack.searchPeople(grace.id, engine, "lin", members);
          held.release();
          yield* Fiber.join(older);
          const people = (yield* slack.view).workspace?.people;
          assert.strictEqual(people?.query, "lin");
          assert.deepStrictEqual(
            people?.people.map((person) => person.name),
            ["Linus Example"],
          );
        }),
      );
    }),
  );

  it.effect("a workspace switch while a People load is out shows none of it", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([ada]);
      const other = world.server.addWorkspace("Difference Engine", [[ada, "owner"]]);
      routes.people.set(engine, fivePeople());
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          const held = holdRequests(world, peoplePath(engine), { count: 1 });
          const load = yield* Effect.forkChild(slack.searchPeople(ada.id, engine, "", members));
          yield* waitForSlack((view) => view.workspace?.people?.status === "loading");
          yield* (yield* Workspaces).select(ada.id, other);
          yield* waitForSlack(
            (view) => view.workspace?.workspaceId === other && view.workspace.status === "loaded",
          );
          held.release();
          yield* Fiber.join(load);
          const view = yield* slack.view;
          assert.strictEqual(view.workspace?.workspaceId, other);
          assert.isNull(view.workspace?.people);
        }),
      );
    }),
  );
});

describe("Codes of one's own account", () => {
  it.effect(
    "a link of one's own attempt the server does not find speaks unless one's account is connected",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine } = connectedWorld([ada]);
        yield* run(world, (slack) =>
          Effect.gen(function* () {
            yield* slack.connect(ada.id, engine, "own");
            const link = routes.approveLink();
            // Finished elsewhere meanwhile: the server no longer finds it.
            const attempt = routes.attempts.at(-1);
            if (attempt !== undefined) attempt.used = true;
            // The workspace is connected, but not Ada's own account.
            yield* slack.receiveCode(link);
            assert.strictEqual((yield* slack.view).notice, slackNotices.codeNotValid);

            routes.accounts.set(`${engine}/${ada.id}`, "connected");
            yield* slack.refresh;
            yield* slack.receiveCode(link);
            assert.isNull((yield* slack.view).notice);
          }),
        );
      }),
  );

  it.effect("a code pasted in one's own row finishes as one's own account", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([ada]);
      routes.attempts.push({
        id: "00000000-0000-4000-8000-0000000000e1",
        workspaceId: engine,
        userId: ada.id,
        code: "AdaOwnFinishCode000000000000000000000000001",
        used: false,
        purpose: "own",
      });
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          const held = holdRequests(world, "/api/slack/connect/finish", { count: 1 });
          const finish = yield* Effect.forkChild(
            slack.pasteCode("AdaOwnFinishCode000000000000000000000000001", "own"),
          );
          const finishing = yield* waitForSlack(
            (view) => view.workspace?.connecting === "finishing",
          );
          assert.strictEqual(finishing.workspace?.connectingPurpose, "own");
          held.release();
          yield* Fiber.join(finish);
          assert.strictEqual(
            (yield* slack.view).workspace?.connection?.account?.status,
            "connected",
          );
        }),
      );
    }),
  );

  it.effect("a start of one's own account refused for the role says so in its own words", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([grace]);
      routes.ownStartRefused = true;
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          yield* slack.connect(grace.id, engine, "own");
          assert.strictEqual((yield* slack.view).notice, slackNotices.notAllowedOwn);
        }),
      );
    }),
  );
});

/** A Slack channel's row id: Zeke's own UUID, the `n`th. */
const slackChannelId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const slackChannel = (n: number, name: string, fields: Partial<FakeSlackChannel> = {}) => ({
  id: slackChannelId(n),
  name,
  isPrivate: false,
  isShared: false,
  isArchived: false,
  memberCount: 3,
  link: null,
  unlinkedReason: null,
  ...fields,
});

const channelsPath = (engine: string) => `/api/workspaces/${engine}/slack/channels`;

/** `count` Slack channels named in order, "channel-000" first. */
const manyChannels = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    slackChannel(index + 1, `channel-${String(index).padStart(3, "0")}`),
  );

describe("The Channels tab", () => {
  it.effect("loads only when shown, pages, searches, and reloads quietly on a change", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([grace]);
      routes.slackChannels.set(engine, [
        slackChannel(1, "design"),
        slackChannel(2, "general"),
        slackChannel(3, "hiring", { isPrivate: true }),
        slackChannel(4, "northwind", { isShared: true }),
      ]);
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          const first = yield* slack.view;
          assert.isNull(first.workspace?.channels);
          assert.strictEqual(first.workspace?.connection?.channels?.count, 4);
          assert.deepStrictEqual(requestsTo(world, "GET", channelsPath(engine)), []);

          yield* slack.searchChannels(grace.id, engine, "");
          const page = (yield* slack.view).workspace?.channels;
          assert.strictEqual(page?.status, "loaded");
          assert.deepStrictEqual(
            page?.channels.map((channel) => channel.name),
            ["design", "general", "hiring"],
          );
          assert.isTrue(page?.hasMore);
          yield* slack.moreChannels(grace.id, engine);
          assert.strictEqual((yield* slack.view).workspace?.channels?.channels.length, 4);

          yield* slack.searchChannels(grace.id, engine, "north");
          assert.deepStrictEqual(
            (yield* slack.view).workspace?.channels?.channels.map((channel) => channel.name),
            ["northwind"],
          );
          routes.slackChannels.get(engine)?.push(slackChannel(5, "northwind-ops"));
          yield* slack.refreshQuietly;
          assert.deepStrictEqual(
            (yield* slack.view).workspace?.channels?.channels.map((channel) => channel.name),
            ["northwind", "northwind-ops"],
          );

          world.server.mode = "down";
          yield* slack.searchChannels(grace.id, engine, "north");
          const offline = (yield* slack.view).workspace?.channels;
          assert.strictEqual(offline?.status, "unreachable");
          assert.strictEqual(offline?.channels.length, 2);
        }),
      );
    }),
  );

  it.effect("holds channels only while the window shows the tab, and reloads none hidden", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([grace]);
      routes.slackChannels.set(engine, manyChannels(5));
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          yield* slack.setChannelsShown(grace.id, engine, true);
          yield* slack.searchChannels(grace.id, engine, "");
          assert.strictEqual((yield* slack.view).workspace?.channels?.channels.length, 3);
          yield* slack.setChannelsShown(grace.id, engine, false);
          assert.isNull((yield* slack.view).workspace?.channels);
          const before = requestsTo(world, "GET", channelsPath(engine)).length;
          yield* slack.refreshQuietly;
          yield* slack.moreChannels(grace.id, engine);
          assert.strictEqual(requestsTo(world, "GET", channelsPath(engine)).length, before);
          assert.isNull((yield* slack.view).workspace?.channels);
        }),
      );
    }),
  );

  it.effect(
    "an ask that could start nothing goes once the account is confirmed, not again after a failure",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine } = connectedWorld([grace]);
        routes.slackChannels.set(engine, [slackChannel(1, "design"), slackChannel(2, "general")]);
        const check = holdRequests(world, "/api/me");
        yield* run(
          world,
          (slack) =>
            Effect.gen(function* () {
              yield* waitForView((view) => view.accounts.some((a) => a.status === "checking"));
              // The window shows the tab and asks, as on mount: no session yet.
              yield* slack.setChannelsShown(grace.id, engine, true);
              yield* slack.searchChannels(grace.id, engine, "gen");
              assert.deepStrictEqual(requestsTo(world, "GET", channelsPath(engine)), []);
              assert.isNull((yield* slack.view).workspace?.channels ?? null);

              check.release();
              const loaded = yield* waitForSlack(
                (view) => view.workspace?.channels?.status === "loaded",
              );
              assert.strictEqual(loaded.workspace?.channels?.query, "gen");
              assert.deepStrictEqual(
                loaded.workspace?.channels?.channels.map((channel) => channel.name),
                ["general"],
              );
              assert.strictEqual(requestsTo(world, "GET", channelsPath(engine)).length, 1);

              // A failure is held with Try again: no change asks again by itself.
              world.server.mode = "down";
              yield* slack.setChannelsShown(grace.id, engine, false);
              yield* slack.setChannelsShown(grace.id, engine, true);
              yield* slack.searchChannels(grace.id, engine, "gen");
              assert.strictEqual((yield* slack.view).workspace?.channels?.status, "unreachable");
              assert.strictEqual(requestsTo(world, "GET", channelsPath(engine)).length, 2);
              // A change of the selection runs the kept ask's check: it starts nothing.
              yield* (yield* Workspaces).select(grace.id, engine);
              yield* settle;
              assert.strictEqual(requestsTo(world, "GET", channelsPath(engine)).length, 2);
              assert.strictEqual((yield* slack.view).workspace?.channels?.status, "unreachable");
            }),
          makeSlackListener(),
          { midCheck: true },
        );
      }),
  );

  it.effect("an ask kept for a hidden tab starts nothing once the account is confirmed", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([grace]);
      routes.slackChannels.set(engine, [slackChannel(1, "design")]);
      const check = holdRequests(world, "/api/me");
      yield* run(
        world,
        (slack) =>
          Effect.gen(function* () {
            yield* waitForView((view) => view.accounts.some((a) => a.status === "checking"));
            yield* slack.setChannelsShown(grace.id, engine, true);
            yield* slack.searchChannels(grace.id, engine, "");
            yield* slack.setChannelsShown(grace.id, engine, false);
            check.release();
            yield* waitForSlack((view) => view.workspace?.status === "loaded");
            yield* settle;
            assert.deepStrictEqual(requestsTo(world, "GET", channelsPath(engine)), []);
            assert.isNull((yield* slack.view).workspace?.channels ?? null);
          }),
        makeSlackListener(),
        { midCheck: true },
      );
    }),
  );

  it.effect("a reload asks for every row shown, so the pages of Show more stay", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([grace]);
      routes.channelsPageSize = slackChannelsPageSize;
      routes.slackChannels.set(engine, manyChannels(120));
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          yield* slack.searchChannels(grace.id, engine, "");
          yield* slack.moreChannels(grace.id, engine);
          assert.strictEqual((yield* slack.view).workspace?.channels?.channels.length, 100);

          yield* slack.refreshQuietly;
          assert.strictEqual(routes.channelsLimits.at(-1), "100");
          const after = (yield* slack.view).workspace?.channels;
          assert.strictEqual(after?.channels.length, 100);
          assert.isTrue(after?.hasMore);

          // After a link too: the rows of Show more stay.
          yield* slack.linkChannel(grace.id, engine, slackChannelId(90), { kind: "new" });
          assert.strictEqual(routes.channelsLimits.at(-1), "100");
          assert.strictEqual((yield* slack.view).workspace?.channels?.channels.length, 100);

          // A first page alone asks for no more than a page.
          yield* slack.searchChannels(grace.id, engine, "channel-0");
          assert.isNull(routes.channelsLimits.at(-1));
        }),
      );
    }),
  );

  it.effect("a reload during Show more waits for its page, then runs, keeping both pages", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([grace]);
      routes.channelsPageSize = slackChannelsPageSize;
      routes.slackChannels.set(engine, manyChannels(120));
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          yield* slack.searchChannels(grace.id, engine, "");
          const held = holdRequests(world, channelsPath(engine), { count: 1 });
          const more = yield* Effect.forkChild(slack.moreChannels(grace.id, engine));
          yield* waitForSlack((view) => view.workspace?.channels?.loadingMore === true);
          const before = routes.channelsLimits.length;
          yield* slack.refreshQuietly;
          assert.strictEqual(routes.channelsLimits.length, before);
          held.release();
          yield* Fiber.join(more);
          yield* waitForSlack(() => routes.channelsLimits.length === before + 2);
          assert.strictEqual(routes.channelsLimits.at(-1), "100");
          yield* waitForSlack(
            (view) =>
              view.workspace?.channels?.channels.length === 100 &&
              !view.workspace.channels.loadingMore,
          );
        }),
      );
    }),
  );

  it.effect(
    "an owner links and unlinks, the row takes the answer at once, the tab loads again after, and a member may not",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine } = connectedWorld([ada]);
        routes.slackChannels.set(engine, [
          slackChannel(1, "design"),
          slackChannel(3, "hiring", { isPrivate: true }),
        ]);
        const design = slackChannelId(1);
        yield* run(world, (slack) =>
          Effect.gen(function* () {
            yield* slack.searchChannels(ada.id, engine, "");
            yield* slack.linkChannel(ada.id, engine, design, { kind: "new" });
            // The call answers with the server: the row is the server's at once.
            const linked = (yield* slack.view).workspace?.channels;
            assert.strictEqual(linked?.channels[0]?.link?.channel?.name, "design");
            assert.deepStrictEqual(linked?.linking, []);
            const posted = requestsTo(world, "POST", `/api/workspaces/${engine}/slack/links`);
            assert.deepStrictEqual(JSON.parse(posted[0]?.body ?? "{}"), {
              slackChannelId: design,
              target: { kind: "new" },
            });
            // The tab loads again after the answer, in the background.
            yield* waitForSlack(() => requestsTo(world, "GET", channelsPath(engine)).length === 2);

            const linkId = `link-${design}`;
            yield* slack.unlinkChannel(ada.id, engine, design, linkId);
            assert.isNull((yield* slack.view).workspace?.channels?.channels[0]?.link);
            // Already off: the unlink is done, with no failure and no Try again.
            yield* slack.unlinkChannel(ada.id, engine, design, linkId);
            const gone = yield* waitForSlack(
              (view) => view.workspace?.channels?.linking.length === 0,
            );
            assert.isNull(gone.notice);
            assert.deepStrictEqual(gone.workspace?.channels?.linkFailures, []);
          }),
        );

        const member = connectedWorld([grace]);
        member.routes.slackChannels.set(member.engine, [slackChannel(1, "design")]);
        yield* run(member.world, (slack) =>
          Effect.gen(function* () {
            yield* slack.searchChannels(grace.id, member.engine, "");
            yield* slack.linkChannel(grace.id, member.engine, design, { kind: "new" });
            const failure = (yield* slack.view).workspace?.channels?.linkFailures[0];
            assert.strictEqual(failure?.notice, slackNotices.notAllowedLinks);
            assert.isFalse(failure?.canRetry);
            assert.isNull((yield* slack.view).workspace?.channels?.channels[0]?.link);
          }),
        );
      }),
  );

  it.effect(
    "a refusal that cannot succeed says why with no Try again and the row loads again; only an unreachable server offers Try again",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine } = connectedWorld([ada]);
        routes.slackChannels.set(engine, [
          slackChannel(1, "design"),
          slackChannel(3, "hiring", { isPrivate: true }),
        ]);
        const design = slackChannelId(1);
        const hiring = slackChannelId(3);
        const existing = "00000000-0000-4000-8000-0000000000aa";
        yield* run(world, (slack) =>
          Effect.gen(function* () {
            yield* slack.searchChannels(ada.id, engine, "");
            const finalRefusals = [
              { status: 409, tag: "SlackLinkNotPrivate", notice: slackNotices.linkNotPrivate },
              { status: 409, tag: "SlackLinkTaken", notice: slackNotices.linkTaken },
              { status: 404, tag: "SlackChannelNotFound", notice: slackNotices.slackChannelGone },
            ] as const;
            for (const refusal of finalRefusals) {
              routes.linkRefusal = { status: refusal.status, tag: refusal.tag };
              const loads = requestsTo(world, "GET", channelsPath(engine)).length;
              yield* slack.linkChannel(ada.id, engine, hiring, {
                kind: "existing",
                channelId: existing,
              });
              // The row loads again, and stays being saved until it is in.
              const reloaded = yield* waitForSlack(
                (view) =>
                  requestsTo(world, "GET", channelsPath(engine)).length === loads + 1 &&
                  view.workspace?.channels?.linking.length === 0,
              );
              assert.deepStrictEqual(
                reloaded.workspace?.channels?.linkFailures.find(
                  (failure) => failure.slackChannelId === hiring,
                ),
                {
                  slackChannelId: hiring,
                  channelName: "hiring",
                  notice: refusal.notice,
                  request: { kind: "link", target: { kind: "existing", channelId: existing } },
                  canRetry: false,
                },
              );
            }
            routes.linkRefusal = undefined;

            // The server cannot be reached: Try again, and the row is free at once.
            world.server.mode = "down";
            yield* slack.linkChannel(ada.id, engine, design, { kind: "new" });
            const offline = (yield* slack.view).workspace?.channels;
            assert.deepStrictEqual(offline?.linking, []);
            assert.isTrue(
              offline?.linkFailures.find((failure) => failure.slackChannelId === design)?.canRetry,
            );
            world.server.mode = "up";
            // Trying again takes the row's failure away first.
            yield* slack.linkChannel(ada.id, engine, design, { kind: "new" });
            assert.isUndefined(
              (yield* slack.view).workspace?.channels?.linkFailures.find(
                (failure) => failure.slackChannelId === design,
              ),
            );
          }),
        );
      }),
  );

  it.effect(
    "between the answer and the reload the switch is outdated, never pressable in its old place",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine } = connectedWorld([ada]);
        routes.slackChannels.set(engine, [slackChannel(1, "design")]);
        const design = slackChannelId(1);
        yield* run(world, (slack) =>
          Effect.gen(function* () {
            yield* slack.searchChannels(ada.id, engine, "");
            // A server whose answer does not carry the row: the reload brings it.
            routes.linkAnswersRow = false;
            const reload = holdRequests(world, channelsPath(engine), { count: 1 });
            yield* slack.linkChannel(ada.id, engine, design, { kind: "new" });
            const between = (yield* slack.view).workspace?.channels;
            assert.deepStrictEqual(between?.linking, []);
            assert.deepStrictEqual(between?.outdated, [design]);
            assert.isNull(between?.channels[0]?.link);
            reload.release();
            const after = yield* waitForSlack(
              (view) => view.workspace?.channels?.outdated.length === 0,
            );
            assert.strictEqual(
              after.workspace?.channels?.channels[0]?.link?.channel?.name,
              "design",
            );

            // With the row in the answer there is no gap at all.
            routes.linkAnswersRow = true;
            const held = holdRequests(world, channelsPath(engine), { count: 1 });
            yield* slack.unlinkChannel(ada.id, engine, design, `link-${design}`);
            const unlinked = (yield* slack.view).workspace?.channels;
            assert.deepStrictEqual(unlinked?.linking, []);
            assert.deepStrictEqual(unlinked?.outdated, []);
            assert.isNull(unlinked?.channels[0]?.link);
            held.release();
          }),
        );
      }),
  );

  it.effect(
    "a row the answer did not bring stays outdated while the reload fails, and a reload that works ends it",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine } = connectedWorld([ada]);
        routes.slackChannels.set(engine, [slackChannel(1, "design")]);
        const design = slackChannelId(1);
        yield* run(world, (slack) =>
          Effect.gen(function* () {
            yield* slack.searchChannels(ada.id, engine, "");
            // The server cannot be reached: the link may or may not have
            // happened, and the reload fails too.
            world.server.mode = "down";
            yield* slack.linkChannel(ada.id, engine, design, { kind: "new" });
            const offline = yield* waitForSlack(
              (view) => view.workspace?.channels?.status === "unreachable",
            );
            assert.deepStrictEqual(offline.workspace?.channels?.outdated, [design]);
            assert.deepStrictEqual(offline.workspace?.channels?.linking, []);
            assert.isTrue(offline.workspace?.channels?.linkFailures[0]?.canRetry);
            // A Try again of the tab brings the row: the switch is offered again.
            world.server.mode = "up";
            yield* slack.searchChannels(ada.id, engine, "");
            const back = yield* waitForSlack(
              (view) => view.workspace?.channels?.status === "loaded",
            );
            assert.deepStrictEqual(back.workspace?.channels?.outdated, []);

            // A refusal that cannot succeed: outdated until its reload is in.
            routes.linkRefusal = { status: 409, tag: "SlackLinkTaken" };
            const reload = holdRequests(world, channelsPath(engine), { count: 1 });
            yield* slack.linkChannel(ada.id, engine, design, { kind: "new" });
            assert.deepStrictEqual((yield* slack.view).workspace?.channels?.outdated, [design]);
            reload.release();
            yield* waitForSlack((view) => view.workspace?.channels?.outdated.length === 0);
          }),
        );
      }),
  );

  it.effect(
    "Add Zeke Sync posts to the link's bot route, the row takes the answer, and Try again is offered only when unreachable",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine } = connectedWorld([ada]);
        const design = slackChannelId(1);
        routes.slackChannels.set(engine, [
          slackChannel(1, "design", {
            link: {
              id: `link-${design}`,
              channel: {
                id: "00000000-0000-4000-8000-0000000000aa",
                name: "design",
                visibility: "public",
              },
              attention: null,
              bot: "removed",
              canAddBot: true,
            },
          }),
        ]);
        routes.botOn = true;
        const botPath = `/api/workspaces/${engine}/slack/links/link-${design}/bot`;
        yield* run(world, (slack) =>
          Effect.gen(function* () {
            yield* slack.searchChannels(ada.id, engine, "");
            // What follows the bot (`Live`, which reads the channel list again).
            let followed = 0;
            yield* slack.followBot(
              Effect.sync(() => {
                followed += 1;
              }),
            );
            yield* slack.addBot(ada.id, engine, design, `link-${design}`);
            assert.strictEqual(requestsTo(world, "POST", botPath).length, 1);
            yield* waitForSlack(() => followed === 1);
            const added = (yield* slack.view).workspace?.channels;
            assert.strictEqual(added?.channels[0]?.link?.bot, "in");
            assert.deepStrictEqual(added?.linking, []);
            assert.deepStrictEqual(added?.linkFailures, []);

            // Unreachable: the row says so with Try again, which sends the same request.
            world.server.mode = "down";
            yield* slack.addBot(ada.id, engine, design, `link-${design}`);
            const offline = (yield* slack.view).workspace?.channels;
            assert.deepStrictEqual(offline?.linkFailures[0]?.request, {
              kind: "bot",
              linkId: `link-${design}`,
            });
            assert.isTrue(offline?.linkFailures[0]?.canRetry);
            world.server.mode = "up";

            // A server with the bot off (a rollback meanwhile) answers a plain 404:
            // the row says it was not done, and loads again.
            routes.botOn = false;
            const loads = requestsTo(world, "GET", channelsPath(engine)).length;
            yield* slack.addBot(ada.id, engine, design, `link-${design}`);
            const off = yield* waitForSlack(
              (view) =>
                view.workspace?.channels?.linking.length === 0 &&
                requestsTo(world, "GET", channelsPath(engine)).length > loads,
            );
            assert.lengthOf(off.workspace?.channels?.linkFailures ?? [], 1);
            // It cannot be told from a proxy's page: the notice covers both, with Try again.
            assert.strictEqual(
              off.workspace?.channels?.linkFailures[0]?.notice,
              slackNotices.botNotAdded,
            );
            assert.isTrue(off.workspace?.channels?.linkFailures[0]?.canRetry);
          }),
        );
      }),
  );

  it.effect.each([
    [
      "the role (with the server's general sentence)",
      {
        status: 403,
        tag: "WorkspaceActionNotAllowed",
        message: "Your role in this workspace does not allow this.",
      },
      slackNotices.notAllowedBot,
    ],
    [
      "the role (with no sentence)",
      { status: 403, tag: "WorkspaceActionNotAllowed", message: "" },
      slackNotices.notAllowedBot,
    ],
    ["a link that is gone", { status: 404, tag: "SlackLinkNotFound" }, slackNotices.botLinkGone],
    [
      "a database that cannot answer",
      { status: 503, tag: "WorkspacesUnavailable" },
      slackNotices.unreachable,
    ],
  ] as const)("Add Zeke Sync refused for %s says why under its row", ([, refusal, notice]) =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([ada]);
      const design = slackChannelId(1);
      routes.slackChannels.set(engine, [
        slackChannel(1, "design", {
          link: {
            id: `link-${design}`,
            channel: {
              id: "00000000-0000-4000-8000-0000000000aa",
              name: "design",
              visibility: "public",
            },
            attention: null,
            bot: "removed",
            canAddBot: true,
          },
        }),
      ]);
      routes.botOn = true;
      routes.botRefusal = refusal;
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          yield* slack.searchChannels(ada.id, engine, "");
          yield* slack.addBot(ada.id, engine, design, `link-${design}`);
          const failures = (yield* slack.view).workspace?.channels?.linkFailures ?? [];
          assert.lengthOf(failures, 1);
          assert.strictEqual(failures[0]?.slackChannelId, design);
          assert.strictEqual(failures[0]?.notice, notice);
          // Try again only when the server could not answer.
          assert.strictEqual(failures[0]?.canRetry, refusal.status === 503);
        }),
      );
    }),
  );

  it.effect("the link dialog's choices come from the server, and a refusal says why", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([ada]);
      routes.slackChannels.set(engine, [slackChannel(1, "design")]);
      routes.linkChoices = [
        {
          id: "00000000-0000-4000-8000-0000000000b1",
          name: "launch",
          visibility: "public",
          memberCount: 3,
        },
      ];
      yield* run(world, (slack) =>
        Effect.gen(function* () {
          const choices = yield* slack.slackLinkChoices(ada.id, engine, slackChannelId(1));
          assert.deepStrictEqual(choices, { kind: "choices", channels: routes.linkChoices });
          const unknown = yield* slack.slackLinkChoices(
            ada.id,
            engine,
            "00000000-0000-4000-8000-0000000000ff",
          );
          assert.deepStrictEqual(unknown, {
            kind: "failed",
            notice: slackNotices.slackChannelGone,
            canRetry: false,
          });
          world.server.mode = "down";
          const offline = yield* slack.slackLinkChoices(ada.id, engine, slackChannelId(1));
          assert.isTrue(offline.kind === "failed" && offline.canRetry);
        }),
      );
    }),
  );

  it.effect("the window's Channels calls are decoded; a bad one changes nothing", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = connectedWorld([ada]);
      routes.slackChannels.set(engine, [slackChannel(1, "design")]);
      yield* run(world, () =>
        Effect.gen(function* () {
          const handlers = yield* makeSlackIpcHandlers;
          yield* handlers["slack:search-channels"]({
            accountId: ada.id,
            workspaceId: engine,
            query: "x".repeat(500),
          });
          yield* handlers["slack:link-channel"]({
            accountId: ada.id,
            workspaceId: engine,
            slackChannelId: slackChannelId(1),
            target: { kind: "existing", channelId: "not a channel id" },
          });
          // A Slack channel's id is Zeke's own UUID, never anything else.
          yield* handlers["slack:link-channel"]({
            accountId: ada.id,
            workspaceId: engine,
            slackChannelId: "C0000GEN01",
            target: { kind: "new" },
          });
          yield* handlers["slack:unlink-channel"]({
            accountId: ada.id,
            workspaceId: engine,
            slackChannelId: slackChannelId(1),
          });
          yield* handlers["slack:report-channels-shown"]({
            accountId: ada.id,
            workspaceId: engine,
            shown: "yes",
          });
          assert.deepStrictEqual(
            world.server.requests.filter(
              (request) =>
                request.path.includes("/slack/channels") || request.path.includes("/slack/links"),
            ),
            [],
          );
          const view = yield* handlers["slack:search-channels"]({
            accountId: ada.id,
            workspaceId: engine,
            query: "",
          });
          assert.strictEqual(view.workspace?.channels?.channels[0]?.name, "design");
          const hidden = yield* handlers["slack:report-channels-shown"]({
            accountId: ada.id,
            workspaceId: engine,
            shown: false,
          });
          assert.isNull(hidden.workspace?.channels);
        }),
      );
    }),
  );
});
