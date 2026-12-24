import { assert, describe, it } from "@effect/vitest";
import { MembersView } from "@zeke/shared";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { IpcChannel } from "../src/ipc.ts";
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

/** Ada signed in, owning a workspace with Grace as a guest. */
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
  return { world, routes, token, engine };
};

const withHandlers = <A, E>(
  world: TestWorld,
  use: (handlers: {
    members: Effect.Success<typeof makeMembersIpcHandlers>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.now());
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces((view) => view.accounts.every((list) => list.status !== "loading"));
    yield* waitForMembers((view) => view.workspace?.status === "loaded");
    return yield* use({ members: yield* makeMembersIpcHandlers });
  }).pipe(Effect.provide(membersLayer(world, makeWorkspacesWorld(), makeMembersWorld())));

/** The requests that would change something. */
const writes = (world: TestWorld) =>
  world.server.requests.filter((request) => request.method !== "GET");

const futureDay = (days: number) => {
  const date = new Date();
  date.setDate(date.getDate() + days);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
};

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
      const { world, routes, engine } = adaWorld();
      const slackPerson = routes.addSlackPerson({
        id: "00000000-0000-4000-8000-000000000201",
        name: "Dana Example",
        email: "dana@test.invalid",
      });
      const view = yield* withHandlers(world, ({ members }) =>
        Effect.gen(function* () {
          const onScreen = { accountId: ada.id, workspaceId: engine };
          const endDay = futureDay(30);
          yield* members[IpcChannel.createInvite]({
            ...onScreen,
            role: "guest",
            guestAccessEndDay: endDay,
          });
          const sent = yield* members[IpcChannel.sendEmailInvites]({
            ...onScreen,
            emails: ["new@test.invalid"],
            role: "member",
            guestAccessEndDay: null,
          });
          yield* members[IpcChannel.sendSlackInvites]({
            ...onScreen,
            people: [
              {
                slackPersonId: slackPerson.id,
                role: "guest",
                guestAccessEndDay: endDay,
              },
            ],
          });
          const emailInviteId = sent.workspace?.invites?.find(
            (invite) => invite.email === "new@test.invalid",
          )?.id;
          if (emailInviteId !== undefined) {
            yield* members[IpcChannel.resendInvite]({
              ...onScreen,
              inviteId: emailInviteId,
            });
          }
          yield* members[IpcChannel.setGuestAccessEnd]({
            ...onScreen,
            userId: grace.id,
            endDay,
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
      assert.strictEqual(
        view.workspace?.invites?.some((invite) => invite.email === "new@test.invalid"),
        true,
      );
      assert.strictEqual(view.workspace?.slackInviteOutcome?.sentCount, 1);
      assert.strictEqual(writes(world).length, 6);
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
              IpcChannel.sendEmailInvites,
              IpcChannel.sendSlackInvites,
              IpcChannel.resendInvite,
              IpcChannel.regenerateInvite,
              IpcChannel.revokeInvite,
              IpcChannel.copyInviteLink,
              IpcChannel.dismissInviteLink,
            ] as const) {
              yield* members[channel](input);
            }
          }
          // Bad for one call each.
          const target = { ...onScreen, userId: grace.id };
          const endDay = futureDay(30);
          yield* members[IpcChannel.removeMember]({ ...onScreen, userId: "a/b" });
          yield* members[IpcChannel.changeMemberRole]({ ...target, role: "owner" });
          yield* members[IpcChannel.changeMemberRole]({ ...target });
          yield* members[IpcChannel.setGuestAccessEnd]({
            ...target,
            endDay: `${new Date().getFullYear() + 1}-02-30`,
          });
          yield* members[IpcChannel.setGuestAccessEnd]({ ...target, endDay: "tomorrow" });
          yield* members[IpcChannel.setGuestAccessEnd]({ ...target });
          yield* members[IpcChannel.createInvite]({
            ...onScreen,
            role: "member",
            guestAccessEndDay: endDay,
          });
          yield* members[IpcChannel.createInvite]({
            ...onScreen,
            role: "owner",
            guestAccessEndDay: null,
          });
          yield* members[IpcChannel.createInvite]({ ...onScreen, role: "member" });
          yield* members[IpcChannel.sendEmailInvites]({
            ...onScreen,
            emails: [],
            role: "member",
            guestAccessEndDay: null,
          });
          yield* members[IpcChannel.sendEmailInvites]({
            ...onScreen,
            emails: ["not-an-email"],
            role: "member",
            guestAccessEndDay: null,
          });
          yield* members[IpcChannel.sendEmailInvites]({
            ...onScreen,
            emails: Array.from({ length: 51 }, (_, index) => `p${index}@test.invalid`),
            role: "member",
            guestAccessEndDay: null,
          });
          yield* members[IpcChannel.sendEmailInvites]({
            ...onScreen,
            emails: ["valid@test.invalid"],
            role: "member",
            guestAccessEndDay: endDay,
          });
          yield* members[IpcChannel.sendEmailInvites]({
            ...onScreen,
            emails: ["valid@test.invalid"],
            role: "owner",
            guestAccessEndDay: null,
          });
          const validPersonId = "00000000-0000-4000-8000-000000000201";
          yield* members[IpcChannel.sendSlackInvites]({
            ...onScreen,
            people: [],
          });
          yield* members[IpcChannel.sendSlackInvites]({
            ...onScreen,
            people: [{ slackPersonId: "not-a-uuid", role: "member", guestAccessEndDay: null }],
          });
          yield* members[IpcChannel.sendSlackInvites]({
            ...onScreen,
            people: Array.from({ length: 51 }, (_, index) => ({
              slackPersonId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
              role: "member",
              guestAccessEndDay: null,
            })),
          });
          yield* members[IpcChannel.sendSlackInvites]({
            ...onScreen,
            people: [{ slackPersonId: validPersonId, role: "member", guestAccessEndDay: endDay }],
          });
          yield* members[IpcChannel.sendSlackInvites]({
            ...onScreen,
            people: [{ slackPersonId: validPersonId, role: "owner", guestAccessEndDay: null }],
          });
          yield* members[IpcChannel.resendInvite]({ ...onScreen, inviteId: "not-a-uuid" });
          yield* members[IpcChannel.regenerateInvite]({ ...onScreen, inviteId: "not-a-uuid" });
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
