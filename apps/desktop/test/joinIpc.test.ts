import { assert, describe, it } from "@effect/vitest";
import { JoinView } from "@zeke/shared";
import { Effect, Schema } from "effect";
import { IpcChannel } from "../src/ipc.ts";
import { notices } from "../src/main/invites/Join.ts";
import { makeJoinIpcHandlers } from "../src/main/invites/joinIpc.ts";
import {
  ada,
  grace,
  makeWorld,
  sealForTest,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import { joinLayer } from "./invitesFakes.ts";
import { installMemberRoutes } from "./membersFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

/** Ada signed in, and a member link to Grace's workspace, Lisp. */
const adaWorld = () => {
  const world = makeWorld();
  const routes = installMemberRoutes(world.server);
  const token = world.server.addSession(ada);
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [{ ...ada, encryptedToken: sealForTest(token) }],
  });
  const lisp = world.server.addWorkspace("Lisp", [[grace, "owner"]]);
  const invite = routes.addInvite(lisp, grace, "member");
  return { world, invite };
};

const withHandlers = <A, E>(
  world: TestWorld,
  use: (join: Effect.Success<typeof makeJoinIpcHandlers>) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces((view) => view.accounts.every((list) => list.status !== "loading"));
    return yield* use(yield* makeJoinIpcHandlers);
  }).pipe(Effect.provide(joinLayer(world, makeWorkspacesWorld())));

describe("Join IPC handlers", () => {
  it.effect("take only the code from pasted text, and join with an account", () =>
    Effect.gen(function* () {
      const { world, invite } = adaWorld();
      const encoded = yield* withHandlers(world, (join) =>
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
      const view = yield* withHandlers(world, (join) =>
        Effect.gen(function* () {
          for (const input of [undefined, 7, "", "https://zeke.test/sign-in", "x".repeat(3000)]) {
            const answer = yield* join[IpcChannel.pasteInviteCode](input);
            assert.strictEqual(answer.notice, notices.notACode);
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
