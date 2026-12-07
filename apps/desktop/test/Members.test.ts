import { assert, describe, it } from "@effect/vitest";
import type { MembersView, WorkspacesView } from "@zeke/shared";
import { DateTime, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { Accounts } from "../src/main/accounts/Accounts.ts";
import { endOfLocalDay } from "../src/main/members/memberLists.ts";
import { Members, notices } from "../src/main/members/Members.ts";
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
import {
  installMemberRoutes,
  makeMembersWorld,
  type MembersWorld,
  membersLayer,
  waitForMembers,
} from "./membersFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

const linus: TestUser = {
  id: "linusUserId0000000000000000000l",
  name: "Linus",
  email: "linus@test.invalid",
};

type Services = Members | Workspaces | Accounts;

const noneLoading = (view: WorkspacesView) =>
  view.accounts.every((account) => account.status !== "loading");

const membersSettled = (view: MembersView) =>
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

/**
 * Ada, signed in here, owns the Analytical Engine, with Grace as a member
 * and Linus as a guest; she is also a member of Compilers, which comes
 * later in the rail.
 */
const adaWorld = () => {
  const world = makeWorld();
  const routes = installMemberRoutes(world.server);
  const [adaToken = ""] = signedIn(world, [ada]);
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, "owner"],
    [grace, "member"],
    [linus, "guest"],
  ]);
  const compilers = world.server.addWorkspace("Compilers", [
    [grace, "owner"],
    [ada, "member"],
  ]);
  return { world, routes, adaToken, engine, compilers };
};

/** Runs `use` with the services over the worlds, once start-up has settled. */
const run = <A, E>(
  world: TestWorld,
  use: (
    members: Members["Service"],
    workspaces: Workspaces["Service"],
  ) => Effect.Effect<A, E, Services>,
  options: { membersWorld?: MembersWorld; build?: "development" | "installed" } = {},
) =>
  Effect.gen(function* () {
    // The test clock starts at 0; dates are compared with today.
    yield* TestClock.setTime(Date.now());
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces(noneLoading);
    yield* waitForMembers(membersSettled);
    return yield* use(yield* Members, yield* Workspaces);
  }).pipe(
    Effect.provide(
      membersLayer(world, makeWorkspacesWorld(), options.membersWorld ?? makeMembersWorld(), {
        build: options.build,
      }),
    ),
  );

/** The requests sent to `path` with `method`. */
const requestsTo = (world: TestWorld, method: string, path: string) =>
  world.server.requests.filter((request) => request.method === method && request.path === path);

const pad = (value: number) => String(value).padStart(2, "0");

/** Tomorrow, as the window's date picker would give it. */
const tomorrow = () => {
  const date = new Date(Date.now() + 24 * 60 * 60 * 1000);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

describe("Loading the members", () => {
  it.effect("loads the selected workspace's people and links with the account's token", () =>
    Effect.gen(function* () {
      const { world, adaToken, engine } = adaWorld();
      const membersWorld = makeMembersWorld();
      const view = yield* run(world, (members) => members.view, { membersWorld });
      assert.strictEqual(view.workspace?.workspaceId, engine);
      assert.strictEqual(view.workspace?.status, "loaded");
      assert.deepStrictEqual(
        view.workspace?.members.map((member) => [member.name, member.role, member.isYou]),
        [
          ["Ada", "owner", true],
          ["Grace", "member", false],
          ["Linus", "guest", false],
        ],
      );
      assert.deepStrictEqual(view.workspace?.invites, []);
      const loads = [
        ...requestsTo(world, "GET", `/api/workspaces/${engine}/members`),
        ...requestsTo(world, "GET", `/api/workspaces/${engine}/invites`),
      ];
      assert.strictEqual(loads.length, 2);
      for (const request of loads) {
        assert.strictEqual(request.headers["authorization"], `Bearer ${adaToken}`);
      }
      // The window was told, and was never sent a token.
      assert.deepStrictEqual(membersWorld.membersViews.at(-1), view);
      assert.notInclude(JSON.stringify(membersWorld.membersViews), adaToken);
    }),
  );

  it.effect("never asks for the invite links when the role may not see them", () =>
    Effect.gen(function* () {
      const { world, compilers } = adaWorld();
      const view = yield* run(world, (_members, workspaces) =>
        Effect.gen(function* () {
          yield* workspaces.select(ada.id, compilers);
          return yield* waitForMembers(
            (current) => current.workspace?.workspaceId === compilers && membersSettled(current),
          );
        }),
      );
      assert.isNull(view.workspace?.invites);
      assert.deepStrictEqual(requestsTo(world, "GET", `/api/workspaces/${compilers}/invites`), []);
      assert.strictEqual(
        requestsTo(world, "GET", `/api/workspaces/${compilers}/members`).length,
        1,
      );
    }),
  );

  it.effect("drops an answer for a workspace that is no longer selected", () =>
    Effect.gen(function* () {
      const { world, engine, compilers } = adaWorld();
      const view = yield* run(world, (members, workspaces) =>
        Effect.gen(function* () {
          const held = holdRequests(world, `/api/workspaces/${engine}/members`);
          const refreshing = yield* Effect.forkChild(members.refresh);
          yield* waitForMembers(() => held.held() === 1);
          yield* workspaces.select(ada.id, compilers);
          yield* waitForMembers(
            (current) => current.workspace?.workspaceId === compilers && membersSettled(current),
          );
          held.release();
          yield* Fiber.join(refreshing);
          return yield* members.view;
        }),
      );
      assert.strictEqual(view.workspace?.workspaceId, compilers);
      assert.deepStrictEqual(
        view.workspace?.members.map((member) => member.name),
        ["Grace", "Ada"],
      );
    }),
  );

  it.effect("shows the lists it had, as unreachable, when a load fails", () =>
    Effect.gen(function* () {
      const { world } = adaWorld();
      const view = yield* run(world, (members) =>
        Effect.gen(function* () {
          world.server.mode = "unavailable";
          yield* members.refresh;
          return yield* members.view;
        }),
      );
      assert.strictEqual(view.workspace?.status, "unreachable");
      assert.strictEqual(view.workspace?.members.length, 3);
    }),
  );
});

describe("Changing people", () => {
  it.effect("changes a role, and says so plainly when the role is not allowed to", () =>
    Effect.gen(function* () {
      const { world, engine, compilers } = adaWorld();
      yield* run(world, (members, workspaces) =>
        Effect.gen(function* () {
          yield* members.changeRole(ada.id, engine, grace.id, "admin");
          const changed = yield* members.view;
          assert.strictEqual(changed.workspace?.members[1]?.role, "admin");
          assert.isNull(changed.notice);

          // In Compilers Ada is only a member.
          yield* workspaces.select(ada.id, compilers);
          yield* waitForMembers((current) => current.workspace?.workspaceId === compilers);
          yield* members.changeRole(ada.id, compilers, grace.id, "member");
          assert.strictEqual((yield* members.view).notice, notices.notAllowed);
        }),
      );
    }),
  );

  it.effect("sets a guest's end date to the end of the picked day, and clears it", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      yield* run(world, (members) =>
        Effect.gen(function* () {
          const day = tomorrow();
          yield* members.setGuestAccessEnd(ada.id, engine, linus.id, day);
          const dated = (yield* members.view).workspace?.members[2];
          assert.deepStrictEqual(dated?.accessEndsAt, endOfLocalDay(day));
          assert.isFalse(dated?.accessEnded);

          yield* members.setGuestAccessEnd(ada.id, engine, linus.id, null);
          assert.isNull((yield* members.view).workspace?.members[2]?.accessEndsAt);
        }),
      );
    }),
  );

  it.effect("refuses a day that has passed without asking the server", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const view = yield* run(world, (members) =>
        Effect.gen(function* () {
          yield* members.setGuestAccessEnd(ada.id, engine, linus.id, "2020-01-01");
          return yield* members.view;
        }),
      );
      assert.strictEqual(view.notice, notices.dateHasPassed);
      assert.deepStrictEqual(
        requestsTo(world, "PATCH", `/api/workspaces/${engine}/members/${linus.id}`),
        [],
      );
    }),
  );

  it.effect("refuses a day outside the pickable years without asking the server", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      for (const day of ["9999-12-31", "0099-06-01"]) {
        const view = yield* run(world, (members) =>
          Effect.gen(function* () {
            yield* members.setGuestAccessEnd(ada.id, engine, linus.id, day);
            return yield* members.view;
          }),
        );
        assert.strictEqual(view.notice, notices.dateOutOfRange, day);
      }
      assert.deepStrictEqual(
        requestsTo(world, "PATCH", `/api/workspaces/${engine}/members/${linus.id}`),
        [],
      );
    }),
  );

  it.effect("says a date has passed when the server's clock says so", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const view = yield* run(world, (members) =>
        Effect.gen(function* () {
          const answering = world.server.answer;
          world.server.answer = async (input, init) =>
            init?.method === "PATCH"
              ? new Response(JSON.stringify({ _tag: "InvalidWorkspaceRequest" }), { status: 400 })
              : answering(input, init);
          yield* members.setGuestAccessEnd(ada.id, engine, linus.id, tomorrow());
          return yield* members.view;
        }),
      );
      assert.strictEqual(view.notice, notices.dateHasPassed);
    }),
  );

  it.effect("removes a person, and says so when they were already gone", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      yield* run(world, (members) =>
        Effect.gen(function* () {
          yield* members.remove(ada.id, engine, linus.id);
          const removed = yield* members.view;
          assert.deepStrictEqual(
            removed.workspace?.members.map((member) => member.name),
            ["Ada", "Grace"],
          );

          // Someone else removed Grace meanwhile.
          world.server.workspaces[0]?.roles.delete(grace.id);
          yield* members.remove(ada.id, engine, grace.id);
          const gone = yield* members.view;
          assert.strictEqual(gone.notice, notices.memberGone);
          assert.deepStrictEqual(
            gone.workspace?.members.map((member) => member.name),
            ["Ada"],
          );
        }),
      );
    }),
  );

  it.effect("says plainly when the server cannot be reached", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const view = yield* run(world, (members) =>
        Effect.gen(function* () {
          world.server.mode = "down";
          yield* members.remove(ada.id, engine, linus.id);
          return yield* members.view;
        }),
      );
      assert.strictEqual(view.notice, notices.unreachable);
      assert.strictEqual(view.workspace?.members.length, 3);
    }),
  );

  it.effect("a member is refused before the server looks for the person", () =>
    Effect.gen(function* () {
      const { world, compilers } = adaWorld();
      const view = yield* run(world, (members, workspaces) =>
        Effect.gen(function* () {
          yield* workspaces.select(ada.id, compilers);
          yield* waitForMembers(
            (current) => current.workspace?.workspaceId === compilers && membersSettled(current),
          );
          yield* members.changeRole(ada.id, compilers, linus.id, "member");
          return yield* members.view;
        }),
      );
      // Linus is not in Compilers, but Ada's role is what the server checks first.
      assert.strictEqual(view.notice, notices.notAllowed);
    }),
  );

  it.effect("a refused change without a date is not blamed on a date", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      yield* run(world, (members) =>
        Effect.gen(function* () {
          const answering = world.server.answer;
          world.server.answer = async (input, init) =>
            init?.method === "PATCH" || init?.method === "POST"
              ? new Response(JSON.stringify({ _tag: "InvalidWorkspaceRequest" }), { status: 400 })
              : answering(input, init);
          yield* members.setGuestAccessEnd(ada.id, engine, linus.id, null);
          assert.strictEqual((yield* members.view).notice, notices.notDone);
          yield* members.createInvite(ada.id, engine, "member", null);
          assert.strictEqual((yield* members.view).notice, notices.notDone);
          yield* members.createInvite(ada.id, engine, "guest", tomorrow());
          assert.strictEqual((yield* members.view).notice, notices.dateHasPassed);
        }),
      );
    }),
  );

  it.effect("while the account is being checked, says so and sends nothing", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const { afterRefresh, afterRemove, sent } = yield* run(world, (members) =>
        Effect.gen(function* () {
          const accounts = yield* Accounts;
          const held = holdRequests(world, "/api/me");
          const checking = yield* Effect.forkChild(accounts.checkAccounts);
          yield* waitForMembers(() => held.held() === 1);
          const before = world.server.requests.length;
          yield* members.refresh;
          const refreshed = yield* members.view;
          yield* members.remove(ada.id, engine, linus.id);
          const removed = yield* members.view;
          const requests = world.server.requests.slice(before);
          held.release();
          yield* Fiber.join(checking);
          return { afterRefresh: refreshed, afterRemove: removed, sent: requests };
        }),
      );
      assert.strictEqual(afterRefresh.notice, notices.notReady);
      assert.strictEqual(afterRemove.notice, notices.notReady);
      assert.deepStrictEqual(sent, []);
    }),
  );

  it.effect("an answer that arrives after the account got a new token is dropped", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const view = yield* run(world, (members) =>
        Effect.gen(function* () {
          const accounts = yield* Accounts;
          const held = holdRequests(world, `/api/workspaces/${engine}/invites`, { count: 1 });
          const creating = yield* Effect.forkChild(
            members.createInvite(ada.id, engine, "member", null),
          );
          yield* waitForMembers(() => held.held() === 1);
          // The old session stays valid on the server while the request is out.
          holdRequests(world, "/api/auth/sign-out");
          // Ada signs in again, so the account moves to a new token.
          yield* accounts.startSignIn;
          const opened = world.browser.opened.at(-1) ?? "";
          yield* accounts.completeSignIn(contentsOf(world.server.issueCode(opened, ada)));
          held.release();
          yield* Fiber.join(creating);
          return yield* members.view;
        }),
      );
      // The server made the link, but its answer was for the old token.
      assert.strictEqual(
        world.server.requests.filter((r) => r.method === "POST" && r.path.endsWith("/invites"))
          .length,
        1,
      );
      assert.isNull(view.workspace?.createdInvite);
      assert.isNull(view.notice);
    }),
  );

  it.effect("does nothing for a workspace that is not on screen", () =>
    Effect.gen(function* () {
      const { world, compilers } = adaWorld();
      const before = world.server.requests.length;
      yield* run(world, (members) =>
        Effect.gen(function* () {
          yield* members.remove(ada.id, compilers, grace.id);
          yield* members.changeRole(grace.id, compilers, ada.id, "admin");
          yield* members.leave(ada.id, compilers);
        }),
      );
      const writes = world.server.requests
        .slice(before)
        .filter((request) => request.method !== "GET");
      assert.deepStrictEqual(writes, []);
    }),
  );
});

describe("Leaving and being removed", () => {
  it.effect("leaving takes the workspace out of the rail and moves the selection on", () =>
    Effect.gen(function* () {
      const { world, engine, compilers } = adaWorld();
      const { workspacesView, membersView } = yield* run(world, (members, workspaces) =>
        Effect.gen(function* () {
          yield* workspaces.select(ada.id, compilers);
          yield* waitForMembers((current) => current.workspace?.workspaceId === compilers);
          yield* members.leave(ada.id, compilers);
          return {
            workspacesView: yield* workspaces.view,
            membersView: yield* waitForMembers(
              (current) => current.workspace?.workspaceId === engine && membersSettled(current),
            ),
          };
        }),
      );
      assert.deepStrictEqual(
        workspacesView.accounts[0]?.workspaces.map((workspace) => workspace.id),
        [engine],
      );
      assert.deepStrictEqual(workspacesView.selected, { accountId: ada.id, workspaceId: engine });
      assert.isNull(membersView.notice);
      assert.strictEqual(requestsTo(world, "POST", `/api/workspaces/${compilers}/leave`).length, 1);
    }),
  );

  it.effect("leaving while the server cannot be reached keeps the workspace and says so", () =>
    Effect.gen(function* () {
      const { world, compilers } = adaWorld();
      const { workspacesView, membersView } = yield* run(world, (members, workspaces) =>
        Effect.gen(function* () {
          yield* workspaces.select(ada.id, compilers);
          yield* waitForMembers((current) => current.workspace?.workspaceId === compilers);
          world.server.mode = "down";
          yield* members.leave(ada.id, compilers);
          return { workspacesView: yield* workspaces.view, membersView: yield* members.view };
        }),
      );
      assert.strictEqual(membersView.notice, notices.unreachable);
      assert.strictEqual(membersView.workspace?.workspaceId, compilers);
      assert.deepStrictEqual(workspacesView.selected, {
        accountId: ada.id,
        workspaceId: compilers,
      });
    }),
  );

  it.effect("an owner cannot leave, and is told so", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const view = yield* run(world, (members) =>
        Effect.gen(function* () {
          yield* members.leave(ada.id, engine);
          return yield* members.view;
        }),
      );
      assert.strictEqual(view.notice, notices.notAllowed);
      assert.strictEqual(view.workspace?.workspaceId, engine);
    }),
  );

  it.effect("removed by someone else: the workspace leaves the rail, and the notice says so", () =>
    Effect.gen(function* () {
      const { world, engine, compilers } = adaWorld();
      const { workspacesView, membersView } = yield* run(world, (members, workspaces) =>
        Effect.gen(function* () {
          yield* workspaces.select(ada.id, compilers);
          yield* waitForMembers(
            (current) => current.workspace?.workspaceId === compilers && membersSettled(current),
          );
          // Grace removes Ada from Compilers on another computer.
          world.server.workspaces[1]?.roles.delete(ada.id);
          yield* members.refresh;
          return { workspacesView: yield* workspaces.view, membersView: yield* members.view };
        }),
      );
      assert.deepStrictEqual(
        workspacesView.accounts[0]?.workspaces.map((workspace) => workspace.id),
        [engine],
      );
      assert.strictEqual(membersView.workspace?.workspaceId, engine);
      assert.strictEqual(membersView.notice, notices.noLongerIn("Compilers"));
    }),
  );

  it.effect("a guest whose access ended loses the workspace the same way", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      installMemberRoutes(world.server);
      signedIn(world, [linus]);
      const engine = world.server.addWorkspace("Analytical Engine", [
        [ada, "owner"],
        [linus, "guest"],
      ]);
      const { workspacesView, membersView } = yield* run(world, (members, workspaces) =>
        Effect.gen(function* () {
          assert.strictEqual((yield* members.view).workspace?.workspaceId, engine);
          world.server.workspaces[0]?.accessEndsAt.set(linus.id, "2020-01-01T00:00:00.000Z");
          yield* members.changeRole(linus.id, engine, ada.id, "member");
          return { workspacesView: yield* workspaces.view, membersView: yield* members.view };
        }),
      );
      assert.deepStrictEqual(workspacesView.accounts[0]?.workspaces, []);
      assert.isNull(workspacesView.selected);
      assert.isNull(membersView.workspace);
      assert.strictEqual(membersView.notice, notices.noLongerIn("Analytical Engine"));
    }),
  );

  it.effect("a 401 asks the accounts to be checked again and drops nothing here", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const view = yield* run(world, (members) =>
        Effect.gen(function* () {
          const checksBefore = requestsTo(world, "GET", "/api/me").length;
          const answering = world.server.answer;
          world.server.answer = async (input, init) =>
            init?.method === "DELETE"
              ? new Response("{}", { status: 401 })
              : answering(input, init);
          yield* members.remove(ada.id, engine, linus.id);
          yield* waitForView(() => requestsTo(world, "GET", "/api/me").length > checksBefore);
          return yield* members.view;
        }),
      );
      assert.strictEqual(view.notice, notices.signInAgain);
      assert.strictEqual(view.workspace?.members.length, 3);
    }),
  );
});

describe("Invite links", () => {
  it.effect("shows a new link once, for the development app, copies and forgets it", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const membersWorld = makeMembersWorld();
      yield* run(
        world,
        (members) =>
          Effect.gen(function* () {
            yield* members.createInvite(ada.id, engine, "member", null);
            const created = yield* members.view;
            const link = "https://zeke.test/invite?desktop_build=development#invite-code-1";
            assert.strictEqual(created.workspace?.createdInvite?.link, link);
            assert.strictEqual(
              created.workspace?.invites?.[0]?.id,
              created.workspace?.createdInvite?.id,
            );

            yield* members.copyInviteLink(ada.id, engine);
            assert.deepStrictEqual(membersWorld.clipboard.copied, [link]);

            membersWorld.clipboard.fail = true;
            yield* members.copyInviteLink(ada.id, engine);
            assert.strictEqual((yield* members.view).notice, notices.notCopied);
            membersWorld.clipboard.fail = false;

            yield* members.dismissInviteLink(ada.id, engine);
            const dismissed = yield* members.view;
            assert.isNull(dismissed.workspace?.createdInvite);
            assert.strictEqual(dismissed.workspace?.invites?.length, 1);
            yield* members.copyInviteLink(ada.id, engine);
            assert.strictEqual(membersWorld.clipboard.copied.length, 1);
          }),
        { membersWorld },
      );
    }),
  );

  it.effect("an installed build shares the link as the server made it", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const view = yield* run(
        world,
        (members) =>
          Effect.gen(function* () {
            yield* members.createInvite(ada.id, engine, "member", null);
            return yield* members.view;
          }),
        { build: "installed" },
      );
      assert.strictEqual(
        view.workspace?.createdInvite?.link,
        "https://zeke.test/invite#invite-code-1",
      );
    }),
  );

  it.effect("a guest link carries the end of the picked day", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const day = tomorrow();
      const view = yield* run(world, (members) =>
        Effect.gen(function* () {
          yield* members.createInvite(ada.id, engine, "guest", day);
          return yield* members.view;
        }),
      );
      assert.deepStrictEqual(view.workspace?.createdInvite?.guestAccessEndsAt, endOfLocalDay(day));
      const request = requestsTo(world, "POST", `/api/workspaces/${engine}/invites`)[0];
      assert.strictEqual(
        request?.body,
        JSON.stringify({
          role: "guest",
          guestAccessEndsAt: DateTime.formatIso(endOfLocalDay(day)),
        }),
      );
    }),
  );

  it.effect("the new link is forgotten when another workspace is selected", () =>
    Effect.gen(function* () {
      const { world, engine, compilers } = adaWorld();
      const view = yield* run(world, (members, workspaces) =>
        Effect.gen(function* () {
          yield* members.createInvite(ada.id, engine, "member", null);
          yield* workspaces.select(ada.id, compilers);
          yield* workspaces.select(ada.id, engine);
          return yield* waitForMembers(
            (current) => current.workspace?.workspaceId === engine && membersSettled(current),
          );
        }),
      );
      assert.isNull(view.workspace?.createdInvite);
      assert.strictEqual(view.workspace?.invites?.length, 1);
    }),
  );

  it.effect("revokes a link, and says so when it was no longer valid", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = adaWorld();
      const invite = routes.addInvite(engine, ada, "member");
      const other = routes.addInvite(engine, ada, "guest");
      yield* run(world, (members) =>
        Effect.gen(function* () {
          yield* members.refresh;
          yield* members.revokeInvite(ada.id, engine, invite.id);
          assert.deepStrictEqual(
            (yield* members.view).workspace?.invites?.map((one) => one.id),
            [other.id],
          );
          // Revoked on another computer meanwhile.
          other.revoked = true;
          yield* members.revokeInvite(ada.id, engine, other.id);
          const gone = yield* members.view;
          assert.strictEqual(gone.notice, notices.inviteGone);
          assert.deepStrictEqual(gone.workspace?.invites, []);
        }),
      );
    }),
  );

  it.effect("regenerates a link in one call: the new one shows once, the old one leaves", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = adaWorld();
      const invite = routes.addInvite(engine, ada, "member");
      const other = routes.addInvite(engine, ada, "guest");
      yield* run(world, (members) =>
        Effect.gen(function* () {
          yield* members.refresh;
          yield* members.regenerateInvite(ada.id, engine, invite.id);
          const after = yield* members.view;
          assert.isNull(after.notice);
          const created = after.workspace?.createdInvite;
          assert.strictEqual(created?.role, "member");
          assert.notStrictEqual(created?.id, invite.id);
          assert.deepStrictEqual(
            after.workspace?.invites?.map((one) => one.id),
            [created?.id, other.id],
          );
          assert.strictEqual(
            requestsTo(world, "POST", `/api/workspaces/${engine}/invites/${invite.id}/regenerate`)
              .length,
            1,
          );
          assert.lengthOf(
            requestsTo(world, "DELETE", `/api/workspaces/${engine}/invites/${invite.id}`),
            0,
          );

          // Revoked on another computer meanwhile: nothing new, and the notice says so.
          other.revoked = true;
          yield* members.dismissInviteLink(ada.id, engine);
          yield* members.regenerateInvite(ada.id, engine, other.id);
          const gone = yield* members.view;
          assert.strictEqual(gone.notice, notices.inviteGone);
          assert.isNull(gone.workspace?.createdInvite);
        }),
      );
    }),
  );

  it.effect("only the owner creates an admin link; an admin is told plainly", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      installMemberRoutes(world.server);
      signedIn(world, [grace]);
      const engine = world.server.addWorkspace("Analytical Engine", [
        [ada, "owner"],
        [grace, "admin"],
      ]);
      const view = yield* run(world, (members) =>
        Effect.gen(function* () {
          yield* members.createInvite(grace.id, engine, "admin", null);
          return yield* members.view;
        }),
      );
      assert.strictEqual(view.notice, notices.notAllowed);
      assert.isNull(view.workspace?.createdInvite);
    }),
  );
});

describe("Email invites", () => {
  it.effect(
    "reads emailEnabled from listInvites, sends email invites and records the outcome",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine, compilers } = adaWorld();
        routes.emailControls.failEmails.add("bounce@test.invalid");
        const day = tomorrow();

        const { afterSend, afterSwitch } = yield* run(world, (members, workspaces) =>
          Effect.gen(function* () {
            assert.strictEqual((yield* members.view).workspace?.emailEnabled, true);
            yield* members.sendEmailInvites(
              ada.id,
              engine,
              ["new@test.invalid", grace.email, "bounce@test.invalid"],
              "guest",
              day,
            );
            const sentView = yield* members.view;
            // Switching workspaces clears the previous send summary.
            yield* workspaces.select(ada.id, compilers);
            yield* workspaces.select(ada.id, engine);
            const switched = yield* waitForMembers(
              (current) => current.workspace?.workspaceId === engine && membersSettled(current),
            );
            return { afterSend: sentView, afterSwitch: switched };
          }),
        );

        assert.isNull(afterSend.notice);
        assert.strictEqual(afterSend.workspace?.invites?.length, 1);
        assert.strictEqual(afterSend.workspace?.invites?.[0]?.email, "new@test.invalid");
        assert.deepStrictEqual(
          afterSend.workspace?.invites?.[0]?.guestAccessEndsAt,
          endOfLocalDay(day),
        );
        assert.deepStrictEqual(afterSend.workspace?.emailInviteOutcome, {
          sentEmails: ["new@test.invalid"],
          alreadyMembers: [grace.email],
          failed: [{ email: "bounce@test.invalid", message: "Could not deliver email." }],
        });
        assert.isUndefined(afterSwitch.workspace?.emailInviteOutcome);
        assert.strictEqual(afterSwitch.workspace?.invites?.length, 1);
      }),
  );

  it.effect(
    "clears any previous outcome on a past guest end day, and ignores off-screen sends",
    () =>
      Effect.gen(function* () {
        const { world, engine, compilers } = adaWorld();
        const { pastView, offScreenView } = yield* run(world, (members) =>
          Effect.gen(function* () {
            yield* members.sendEmailInvites(ada.id, engine, ["first@test.invalid"], "member", null);
            assert.isDefined((yield* members.view).workspace?.emailInviteOutcome);
            // Off-screen workspace send with a past date does not pollute the on-screen notice.
            yield* members.sendEmailInvites(
              ada.id,
              compilers,
              ["off@test.invalid"],
              "guest",
              "2020-01-01",
            );
            const offScreen = yield* members.view;
            // On-screen past date clears the stale outcome and reports the date notice.
            yield* members.sendEmailInvites(
              ada.id,
              engine,
              ["new@test.invalid"],
              "guest",
              "2020-01-01",
            );
            const past = yield* members.view;
            return { pastView: past, offScreenView: offScreen };
          }),
        );
        assert.isNull(offScreenView.notice);
        assert.isDefined(offScreenView.workspace?.emailInviteOutcome);
        assert.strictEqual(pastView.notice, notices.dateHasPassed);
        assert.isUndefined(pastView.workspace?.emailInviteOutcome);
        assert.strictEqual(
          requestsTo(world, "POST", `/api/workspaces/${engine}/invites/email`).length,
          1,
        );
      }),
  );

  it.effect("shows the rate-limit notice without reloading, and reloads when disabled", () =>
    Effect.gen(function* () {
      const { world, routes, engine } = adaWorld();
      const { limitedView, reloadsOnRateLimit, disabledView } = yield* run(world, (members) =>
        Effect.gen(function* () {
          const listsBefore = requestsTo(world, "GET", `/api/workspaces/${engine}/invites`).length;
          routes.emailControls.rateLimitEmails = true;
          yield* members.sendEmailInvites(ada.id, engine, ["one@test.invalid"], "member", null);
          const limited = yield* members.view;
          const listsAfterLimit = requestsTo(
            world,
            "GET",
            `/api/workspaces/${engine}/invites`,
          ).length;
          routes.emailControls.rateLimitEmails = false;

          routes.emailControls.emailEnabled = false;
          yield* members.sendEmailInvites(ada.id, engine, ["one@test.invalid"], "member", null);
          const disabled = yield* members.view;
          return {
            limitedView: limited,
            reloadsOnRateLimit: listsAfterLimit - listsBefore,
            disabledView: disabled,
          };
        }),
      );
      assert.strictEqual(limitedView.notice, notices.emailInviteTryLater);
      assert.strictEqual(reloadsOnRateLimit, 0);
      assert.strictEqual(disabledView.notice, notices.emailInvitesDisabled);
      assert.strictEqual(disabledView.workspace?.emailEnabled, false);
    }),
  );

  it.effect(
    "resends an email invite, and explains cancellation when resend fails or the invite is gone",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine } = adaWorld();
        const original = routes.addInvite(engine, ada, "member", null, "bob@test.invalid");

        const { afterResend, afterFail, afterGone } = yield* run(world, (members) =>
          Effect.gen(function* () {
            yield* members.refresh;
            yield* members.resendInvite(ada.id, engine, original.id);
            const resent = yield* members.view;
            const freshId = resent.workspace?.invites?.[0]?.id ?? "";

            routes.emailControls.failResend = true;
            yield* members.resendInvite(ada.id, engine, freshId);
            const failed = yield* members.view;
            routes.emailControls.failResend = false;

            // The invite was already cancelled on failed resend; resending again sees it gone.
            yield* members.resendInvite(ada.id, engine, freshId);
            const gone = yield* members.view;
            return { afterResend: resent, afterFail: failed, afterGone: gone };
          }),
        );

        assert.isNull(afterResend.notice);
        assert.strictEqual(afterResend.workspace?.invites?.length, 1);
        assert.notStrictEqual(afterResend.workspace?.invites?.[0]?.id, original.id);
        assert.strictEqual(afterResend.workspace?.invites?.[0]?.email, "bob@test.invalid");

        assert.strictEqual(
          afterFail.notice,
          "This address can't receive invite emails. The previous invite was cancelled. Send a new invite to try again.",
        );
        assert.deepStrictEqual(afterFail.workspace?.invites, []);

        assert.strictEqual(afterGone.notice, notices.inviteGone);
        assert.deepStrictEqual(afterGone.workspace?.invites, []);
      }),
  );

  it.effect(
    "does not leak an email error notice onto another workspace selected during reload",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine, compilers } = adaWorld();
        const view = yield* run(world, (members, workspaces) =>
          Effect.gen(function* () {
            routes.emailControls.emailEnabled = false;
            // Hold the reload GET that `actionFailed` triggers after EmailInvitesDisabled.
            const held = holdRequests(world, `/api/workspaces/${engine}/members`);
            const sending = yield* Effect.forkChild(
              members.sendEmailInvites(ada.id, engine, ["one@test.invalid"], "member", null),
            );
            yield* waitForMembers(() => held.held() === 1);
            yield* workspaces.select(ada.id, compilers);
            yield* waitForMembers(
              (current) => current.workspace?.workspaceId === compilers && membersSettled(current),
            );
            held.release();
            yield* Fiber.join(sending);
            return yield* members.view;
          }),
        );
        assert.strictEqual(view.workspace?.workspaceId, compilers);
        assert.isNull(view.notice);
      }),
  );
});
