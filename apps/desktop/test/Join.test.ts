import { assert, describe, it } from "@effect/vitest";
import type { WorkspacesView } from "@zeke/shared";
import { Effect, Fiber } from "effect";
import { Accounts, notices as accountNotices } from "../src/main/accounts/Accounts.ts";
import { Join, notices } from "../src/main/invites/Join.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  contentsOf,
  grace,
  holdRequests,
  makeWorld,
  sealForTest,
  type TestUser,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import { joinLayer, waitForJoin } from "./invitesFakes.ts";
import { installMemberRoutes } from "./membersFakes.ts";
import { type AccountsOptions, makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

type Services = Join | Workspaces | Accounts;

const noneLoading = (view: WorkspacesView) =>
  view.accounts.every((account) => account.status !== "loading");

/**
 * The fake server with Linus's workspace, Lisp, and a member link to it.
 * `signedIn` are signed in on this computer.
 */
const inviteWorld = (signedIn: ReadonlyArray<TestUser>) => {
  const world = makeWorld();
  const routes = installMemberRoutes(world.server);
  const tokens = signedIn.map((user) => world.server.addSession(user));
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: signedIn.map((user, index) => ({
      ...user,
      encryptedToken: sealForTest(tokens[index] ?? ""),
    })),
  });
  const linus = { id: "linusUserId0000000000000000000l", name: "Linus", email: "l@test.invalid" };
  const lisp = world.server.addWorkspace("Lisp", [[linus, "owner"]]);
  const invite = routes.addInvite(lisp, linus, "member");
  return { world, routes, tokens, linus, lisp, invite };
};

const run = <A, E>(
  world: TestWorld,
  use: (
    join: Join["Service"],
    workspaces: Workspaces["Service"],
    accounts: Accounts["Service"],
  ) => Effect.Effect<A, E, Services>,
  accounts: AccountsOptions = {},
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces(noneLoading);
    return yield* use(yield* Join, yield* Workspaces, yield* Accounts);
  }).pipe(Effect.provide(joinLayer(world, makeWorkspacesWorld(), { accounts })));

/**
 * Answers `path` with `status` (a 404 with the server's tag, any other an
 * empty JSON body), and every other request as usual.
 */
const answerWith = (world: TestWorld, path: string, status: number) => {
  const answering = world.server.answer;
  world.server.answer = async (input, init) =>
    new URL(input instanceof Request ? input.url : input.toString()).pathname === path
      ? new Response(JSON.stringify(status === 404 ? { _tag: "InviteNotFound" } : {}), {
          status,
          headers: { "content-type": "application/json" },
        })
      : answering(input, init);
};

/** Starts a sign-in and finishes it as `user`, the way the browser would. */
const signIn = (world: TestWorld, accounts: Accounts["Service"], user: TestUser) =>
  Effect.gen(function* () {
    yield* accounts.startSignIn;
    const opened = world.browser.opened.at(-1) ?? "";
    yield* accounts.completeSignIn(contentsOf(world.server.issueCode(opened, user)));
  });

const acceptRequests = (world: TestWorld) =>
  world.server.requests.filter((request) => request.path === "/api/invites/accept");

describe("Joining with an invite", () => {
  it.effect("shows what the invite is for, joins, and selects the workspace", () =>
    Effect.gen(function* () {
      const { world, tokens, lisp, invite } = inviteWorld([ada]);
      yield* run(world, (join, workspaces) =>
        Effect.gen(function* () {
          yield* join.receive(invite.code);
          assert.deepStrictEqual((yield* join.view).invite, {
            status: "ready",
            workspaceName: "Lisp",
            role: "member",
            alreadyMember: false,
          });

          yield* join.join(ada.id);
          const joined = yield* join.view;
          assert.deepStrictEqual(joined.invite, {
            status: "joined",
            workspaceName: "Lisp",
            role: "member",
            alreadyMember: false,
          });
          const rail = yield* workspaces.view;
          assert.deepStrictEqual(rail.accounts[0]?.workspaces, [
            { id: lisp, name: "Lisp", role: "member" },
          ]);
          assert.deepStrictEqual(rail.selected, { accountId: ada.id, workspaceId: lisp });
          // The code never reaches the window.
          assert.notInclude(JSON.stringify(joined), invite.code);
        }),
      );
      assert.strictEqual(acceptRequests(world)[0]?.headers["authorization"], `Bearer ${tokens[0]}`);
      const preview = world.server.requests.find(
        (request) => request.path === "/api/invites/preview",
      );
      assert.isUndefined(preview?.headers["authorization"]);
    }),
  );

  it.effect("waits for a sign-in when nobody is signed in, then joins without the link again", () =>
    Effect.gen(function* () {
      const { world, lisp, invite } = inviteWorld([]);
      yield* run(world, (join, workspaces, accounts) =>
        Effect.gen(function* () {
          yield* join.receive(invite.code);
          assert.strictEqual((yield* join.view).invite?.status, "sign-in-first");

          yield* signIn(world, accounts, ada);
          yield* waitForWorkspaces((view) => view.accounts.length === 1 && noneLoading(view));
          assert.strictEqual((yield* join.view).invite?.status, "ready");

          yield* join.join(ada.id);
          assert.strictEqual((yield* join.view).invite?.status, "joined");
          assert.deepStrictEqual((yield* workspaces.view).selected, {
            accountId: ada.id,
            workspaceId: lisp,
          });
        }),
      );
    }),
  );

  it.effect("joins with the account the person picks", () =>
    Effect.gen(function* () {
      const { world, tokens, lisp, invite } = inviteWorld([ada, grace]);
      const rails = yield* run(world, (join, workspaces) =>
        Effect.gen(function* () {
          yield* join.receive(invite.code);
          yield* join.join(grace.id);
          const afterJoin = yield* workspaces.view;
          yield* workspaces.selectAccount(ada.id);
          const adaRail = yield* workspaces.view;
          return { afterJoin, adaRail };
        }),
      );
      assert.strictEqual(rails.afterJoin.activeAccountId, grace.id);
      assert.deepStrictEqual(
        rails.afterJoin.accounts.map((account) => account.accountId),
        [grace.id],
      );
      assert.deepStrictEqual(
        rails.afterJoin.accounts[0]?.workspaces.map((workspace) => workspace.id),
        [lisp],
      );
      assert.deepStrictEqual(rails.afterJoin.selected, { accountId: grace.id, workspaceId: lisp });
      assert.strictEqual(rails.adaRail.activeAccountId, ada.id);
      assert.deepStrictEqual(rails.adaRail.accounts[0]?.workspaces, []);
      assert.strictEqual(acceptRequests(world)[0]?.headers["authorization"], `Bearer ${tokens[1]}`);
    }),
  );

  it.effect("an account that is not signed in cannot join", () =>
    Effect.gen(function* () {
      const { world, invite } = inviteWorld([ada]);
      const view = yield* run(world, (join) =>
        Effect.gen(function* () {
          yield* join.receive(invite.code);
          yield* join.join(grace.id);
          return yield* join.view;
        }),
      );
      assert.strictEqual(view.notice, notices.signInAgain);
      assert.strictEqual(view.invite?.status, "ready");
      assert.deepStrictEqual(acceptRequests(world), []);
    }),
  );

  it.effect("someone already in the workspace is told so, and it is selected", () =>
    Effect.gen(function* () {
      const { world, lisp, invite } = inviteWorld([ada]);
      world.server.workspaces[0]?.roles.set(ada.id, "member");
      world.server.workspaces[0]?.people.set(ada.id, ada);
      const { view, rail } = yield* run(world, (join, workspaces) =>
        Effect.gen(function* () {
          yield* workspaces.select(ada.id, lisp);
          yield* join.receive(invite.code);
          yield* join.join(ada.id);
          return { view: yield* join.view, rail: yield* workspaces.view };
        }),
      );
      assert.deepStrictEqual(view.invite, {
        status: "joined",
        workspaceName: "Lisp",
        role: "member",
        alreadyMember: true,
      });
      assert.isNull(view.notice);
      assert.deepStrictEqual(rail.selected, { accountId: ada.id, workspaceId: lisp });
      assert.strictEqual(rail.accounts[0]?.workspaces.length, 1);
    }),
  );

  it.effect("someone already in the workspace is told so even when the link is dead", () =>
    Effect.gen(function* () {
      const { world, lisp, invite } = inviteWorld([ada]);
      world.server.workspaces[0]?.roles.set(ada.id, "member");
      world.server.workspaces[0]?.people.set(ada.id, ada);
      const view = yield* run(world, (join) =>
        Effect.gen(function* () {
          yield* join.receive(invite.code);
          // Revoked after the preview, before Ada joins.
          invite.revoked = true;
          yield* join.join(ada.id);
          return yield* join.view;
        }),
      );
      assert.strictEqual(view.invite?.status, "joined");
      assert.isTrue(view.invite?.alreadyMember);
      assert.strictEqual(world.server.workspaces.find((one) => one.id === lisp)?.roles.size, 2);
    }),
  );

  it.effect("a code the server does not know is not valid", () =>
    Effect.gen(function* () {
      const { world, invite } = inviteWorld([ada]);
      yield* run(world, (join) =>
        Effect.gen(function* () {
          yield* join.receive("not-a-real-code");
          assert.strictEqual((yield* join.view).invite?.status, "not-valid");

          // Revoked between the preview and the join.
          yield* join.receive(invite.code);
          invite.revoked = true;
          yield* join.join(ada.id);
          assert.strictEqual((yield* join.view).invite?.status, "not-valid");
        }),
      );
    }),
  );

  it.effect("says when the server cannot be reached, and asks again on retry", () =>
    Effect.gen(function* () {
      const { world, invite } = inviteWorld([ada]);
      yield* run(world, (join) =>
        Effect.gen(function* () {
          world.server.mode = "down";
          yield* join.receive(invite.code);
          assert.strictEqual((yield* join.view).invite?.status, "unreachable");

          world.server.mode = "up";
          yield* join.retry;
          assert.strictEqual((yield* join.view).invite?.status, "ready");

          world.server.mode = "down";
          yield* join.join(ada.id);
          const failed = yield* join.view;
          assert.strictEqual(failed.invite?.status, "ready");
          assert.strictEqual(failed.notice, notices.unreachable);
        }),
      );
    }),
  );
});

describe("When joining fails", () => {
  it.effect("a 401 goes back to the account choice and asks the accounts to be checked", () =>
    Effect.gen(function* () {
      const { world, invite } = inviteWorld([ada]);
      const view = yield* run(world, (join) =>
        Effect.gen(function* () {
          yield* join.receive(invite.code);
          const checksBefore = world.server.requests.filter(
            (request) => request.path === "/api/me",
          ).length;
          answerWith(world, "/api/invites/accept", 401);
          yield* join.join(ada.id);
          yield* waitForJoin(
            () =>
              world.server.requests.filter((request) => request.path === "/api/me").length >
              checksBefore,
          );
          return yield* join.view;
        }),
      );
      assert.strictEqual(view.invite?.status, "ready");
      assert.strictEqual(view.notice, notices.signInAgain);
    }),
  );

  it.effect("a link the server no longer knows becomes not valid", () =>
    Effect.gen(function* () {
      const { world, invite } = inviteWorld([ada]);
      const view = yield* run(world, (join) =>
        Effect.gen(function* () {
          yield* join.receive(invite.code);
          answerWith(world, "/api/invites/accept", 404);
          yield* join.join(ada.id);
          return yield* join.view;
        }),
      );
      assert.strictEqual(view.invite?.status, "not-valid");
      assert.isNull(view.notice);
    }),
  );

  it.effect("an unreachable server goes back to the account choice with a notice", () =>
    Effect.gen(function* () {
      const { world, invite } = inviteWorld([ada]);
      const view = yield* run(world, (join) =>
        Effect.gen(function* () {
          yield* join.receive(invite.code);
          answerWith(world, "/api/invites/accept", 503);
          yield* join.join(ada.id);
          return yield* join.view;
        }),
      );
      assert.strictEqual(view.invite?.status, "ready");
      assert.strictEqual(view.notice, notices.unreachable);
    }),
  );

  it.effect("a run with no server says why at once, offers no retry, and sends nothing", () =>
    Effect.gen(function* () {
      for (const serverProblem of [undefined, "ZEKE_SERVER_URL must be an origin."]) {
        const { world, invite } = inviteWorld([ada]);
        const view = yield* run(
          world,
          (join) =>
            Effect.gen(function* () {
              yield* join.receive(invite.code);
              yield* join.retry;
              yield* join.join(ada.id);
              return yield* join.view;
            }),
          serverProblem === undefined
            ? { serverAddress: undefined }
            : { serverAddress: undefined, serverProblem },
        );
        assert.strictEqual(view.invite?.status, "no-server");
        assert.strictEqual(view.notice, serverProblem ?? accountNotices.noServer);
        assert.deepStrictEqual(world.server.requests, []);
      }
    }),
  );
});

describe("Late answers", () => {
  it.effect("a dismissed invite does not come back when its preview answers", () =>
    Effect.gen(function* () {
      const { world, invite } = inviteWorld([ada]);
      const view = yield* run(world, (join) =>
        Effect.gen(function* () {
          const held = holdRequests(world, "/api/invites/preview");
          const receiving = yield* Effect.forkChild(join.receive(invite.code));
          yield* waitForJoin(() => held.held() === 1);
          assert.strictEqual((yield* join.view).invite?.status, "checking");
          yield* join.dismiss;
          held.release();
          yield* Fiber.join(receiving);
          return yield* join.view;
        }),
      );
      assert.isNull(view.invite);
    }),
  );

  it.effect("a replaced invite's answer does not overwrite the newer one", () =>
    Effect.gen(function* () {
      const { world, routes, linus, invite } = inviteWorld([ada]);
      const notes = world.server.addWorkspace("Notes", [[linus, "owner"]]);
      const newer = routes.addInvite(notes, linus, "guest");
      const view = yield* run(world, (join) =>
        Effect.gen(function* () {
          const held = holdRequests(world, "/api/invites/preview", { count: 1 });
          const older = yield* Effect.forkChild(join.receive(invite.code));
          yield* waitForJoin(() => held.held() === 1);
          yield* join.receive(newer.code);
          held.release();
          yield* Fiber.join(older);
          return yield* join.view;
        }),
      );
      assert.deepStrictEqual(view.invite, {
        status: "ready",
        workspaceName: "Notes",
        role: "guest",
        alreadyMember: false,
      });
    }),
  );

  it.effect("dismissed while joining: the workspace is in the rail but not selected", () =>
    Effect.gen(function* () {
      const { world, lisp, invite } = inviteWorld([ada]);
      const engine = world.server.addWorkspace("Analytical Engine", [[ada, "owner"]]);
      const { view, rail } = yield* run(world, (join, workspaces) =>
        Effect.gen(function* () {
          yield* join.receive(invite.code);
          const held = holdRequests(world, "/api/invites/accept");
          const joining = yield* Effect.forkChild(join.join(ada.id));
          yield* waitForJoin(() => held.held() === 1);
          assert.strictEqual((yield* join.view).invite?.status, "joining");
          yield* join.dismiss;
          held.release();
          yield* Fiber.join(joining);
          return { view: yield* join.view, rail: yield* workspaces.view };
        }),
      );
      assert.isNull(view.invite);
      assert.sameMembers(rail.accounts[0]?.workspaces.map((workspace) => workspace.id) ?? [], [
        lisp,
        engine,
      ]);
      assert.deepStrictEqual(rail.selected, { accountId: ada.id, workspaceId: engine });
    }),
  );
});
