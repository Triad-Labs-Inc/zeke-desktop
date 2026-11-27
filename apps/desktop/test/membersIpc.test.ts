import { assert, describe, it } from "@effect/vitest";
import { JoinView, MembersView } from "@zeke/shared";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { IpcChannel } from "../src/ipc.ts";
import { notices as joinNotices } from "../src/main/members/Join.ts";
import { makeJoinIpcHandlers } from "../src/main/members/joinIpc.ts";
import { makeMembersIpcHandlers } from "../src/main/members/membersIpc.ts";
import {
  ada,
  grace,
  makeWorld,
  sealForTest,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import {
  installMemberRoutes,
  makeMembersWorld,
  membersLayer,
  waitForMembers,
} from "./membersFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

/** Ada signed in, owning a workspace with Grace as a guest, and a link to Lisp. */
const adaWorld = () => {
  const world = makeWorld();
  const routes = installMemberRoutes(world.server);
  const token = world.server.addSession(ada);
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [{ ...ada, encryptedToken: sealForTest(token) }],
  });
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, "owner"],
    [grace, "guest"],
  ]);
  const lisp = world.server.addWorkspace("Lisp", [[grace, "owner"]]);
  const invite = routes.addInvite(lisp, grace, "member");
  return { world, token, engine, invite };
};

const withHandlers = <A, E>(
  world: TestWorld,
  use: (handlers: {
    members: Effect.Success<typeof makeMembersIpcHandlers>;
    join: Effect.Success<typeof makeJoinIpcHandlers>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.now());
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces((view) => view.accounts.every((list) => list.status !== "loading"));
    yield* waitForMembers((view) => view.workspace?.status === "loaded");
    return yield* use({ members: yield* makeMembersIpcHandlers, join: yield* makeJoinIpcHandlers });
  }).pipe(Effect.provide(membersLayer(world, makeWorkspacesWorld(), makeMembersWorld())));

/** The requests that would change something. */
const writes = (world: TestWorld) =>
  world.server.requests.filter((request) => request.method !== "GET");

describe("Members IPC handlers", () => {
  it.effect("answer with a MembersView the shared Schema decodes, holding no token", () =>
    Effect.gen(function* () {
      const { world, token, engine } = adaWorld();
      const encoded = yield* withHandlers(world, (handlers) =>
        handlers.members[IpcChannel.getMembers](undefined),
      );
      const view = yield* Schema.decodeUnknownEffect(MembersView)(encoded);
      assert.strictEqual(view.workspace?.workspaceId, engine);
      assert.strictEqual(view.workspace?.members.length, 2);
      assert.notInclude(JSON.stringify(encoded), token);
    }),
  );

  it.effect("act with the window's arguments", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const view = yield* withHandlers(world, ({ members }) =>
        Effect.gen(function* () {
          const onScreen = { accountId: ada.id, workspaceId: engine };
          yield* members[IpcChannel.createInvite]({
            ...onScreen,
            role: "guest",
            guestAccessEndDay: "2099-01-01",
          });
          yield* members[IpcChannel.setGuestAccessEnd]({
            ...onScreen,
            userId: grace.id,
            endDay: "2099-01-01",
          });
          return yield* members[IpcChannel.changeMemberRole]({
            ...onScreen,
            userId: grace.id,
            role: "member",
          });
        }),
      );
      assert.strictEqual(view.workspace?.createdInvite?.role, "guest");
      assert.strictEqual(view.workspace?.members[1]?.role, "member");
      assert.strictEqual(writes(world).length, 3);
    }),
  );

  it.effect("ignore arguments of the wrong shape, changing nothing", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const view = yield* withHandlers(world, ({ members }) =>
        Effect.gen(function* () {
          const onScreen = { accountId: ada.id, workspaceId: engine };
          // Bad for every call.
          const bad: ReadonlyArray<unknown> = [
            undefined,
            null,
            "Ada",
            [ada.id, engine],
            { accountId: ada.id },
            { ...onScreen, accountId: "../../etc", userId: grace.id },
            { ...onScreen, workspaceId: "not-a-uuid", userId: grace.id },
          ];
          for (const input of bad) {
            for (const channel of [
              IpcChannel.changeMemberRole,
              IpcChannel.setGuestAccessEnd,
              IpcChannel.removeMember,
              IpcChannel.leaveWorkspace,
              IpcChannel.createInvite,
              IpcChannel.revokeInvite,
              IpcChannel.copyInviteLink,
              IpcChannel.dismissInviteLink,
            ] as const) {
              yield* members[channel](input);
            }
          }
          // Bad for one call each.
          const target = { ...onScreen, userId: grace.id };
          yield* members[IpcChannel.removeMember]({ ...onScreen, userId: "a/b" });
          yield* members[IpcChannel.changeMemberRole]({ ...target, role: "owner" });
          yield* members[IpcChannel.changeMemberRole]({ ...target });
          yield* members[IpcChannel.setGuestAccessEnd]({ ...target, endDay: "2099-02-30" });
          yield* members[IpcChannel.setGuestAccessEnd]({ ...target, endDay: "tomorrow" });
          yield* members[IpcChannel.setGuestAccessEnd]({ ...target });
          yield* members[IpcChannel.createInvite]({
            ...onScreen,
            role: "member",
            guestAccessEndDay: "2099-01-01",
          });
          yield* members[IpcChannel.createInvite]({
            ...onScreen,
            role: "owner",
            guestAccessEndDay: null,
          });
          yield* members[IpcChannel.createInvite]({ ...onScreen, role: "member" });
          yield* members[IpcChannel.revokeInvite]({ ...onScreen, inviteId: "not-a-uuid" });
          return yield* members[IpcChannel.getMembers](undefined);
        }),
      );
      assert.deepStrictEqual(writes(world), []);
      assert.strictEqual(view.workspace?.members[1]?.role, "guest");
      assert.isNull(view.workspace?.members[1]?.accessEndsAt);
    }),
  );
});

describe("Join IPC handlers", () => {
  it.effect("take only the code from pasted text, and join with an account", () =>
    Effect.gen(function* () {
      const { world, invite } = adaWorld();
      const encoded = yield* withHandlers(world, ({ join }) =>
        Effect.gen(function* () {
          // A link that names another server: only its code is used.
          const pasted = yield* join[IpcChannel.pasteInviteCode](
            `https://elsewhere.example/invite#${invite.code}`,
          );
          assert.strictEqual(pasted.invite?.status, "ready");
          return yield* join[IpcChannel.joinWorkspace](ada.id);
        }),
      );
      const view = yield* Schema.decodeUnknownEffect(JoinView)(encoded);
      assert.strictEqual(view.invite?.status, "joined");
      assert.notInclude(JSON.stringify(encoded), invite.code);
      assert.isFalse(world.server.requests.some((request) => request.path.includes("elsewhere")));
    }),
  );

  it.effect("say so for pasted text without a code, and ignore bad arguments", () =>
    Effect.gen(function* () {
      const { world, invite } = adaWorld();
      const view = yield* withHandlers(world, ({ join }) =>
        Effect.gen(function* () {
          for (const input of [undefined, 7, "", "https://zeke.test/sign-in", "x".repeat(3000)]) {
            const answer = yield* join[IpcChannel.pasteInviteCode](input);
            assert.strictEqual(answer.notice, joinNotices.notACode);
          }
          yield* join[IpcChannel.pasteInviteCode](invite.code);
          for (const input of [undefined, 7, "../../etc", { accountId: ada.id }]) {
            yield* join[IpcChannel.joinWorkspace](input);
          }
          return yield* join[IpcChannel.dismissInvite](undefined);
        }),
      );
      assert.isNull(view.invite);
      assert.isFalse(
        world.server.requests.some((request) => request.path === "/api/invites/accept"),
      );
    }),
  );
});
