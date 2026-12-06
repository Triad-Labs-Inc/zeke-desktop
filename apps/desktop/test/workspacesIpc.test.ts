import { assert, describe, it } from "@effect/vitest";
import { WorkspacesView } from "@zeke/shared";
import { Effect, Schema } from "effect";
import { IpcChannel } from "../src/ipc.ts";
import { notices } from "../src/main/workspaces/Workspaces.ts";
import { makeWorkspacesIpcHandlers } from "../src/main/workspaces/workspacesIpc.ts";
import {
  ada,
  grace,
  makeWorld,
  sealForTest,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces, workspacesLayer } from "./workspacesFakes.ts";

/** Ada signed in, owning one workspace. */
const adaWorld = () => {
  const world = makeWorld();
  const token = world.server.addSession(ada);
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [{ ...ada, encryptedToken: sealForTest(token) }],
  });
  const engine = world.server.addWorkspace("Analytical Engine", [[ada, "owner"]]);
  return { world, token, engine };
};

const withHandlers = <A, E>(
  world: TestWorld,
  use: (handlers: Effect.Success<typeof makeWorkspacesIpcHandlers>) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces((view) => view.accounts.every((list) => list.status !== "loading"));
    return yield* use(yield* makeWorkspacesIpcHandlers);
  }).pipe(Effect.provide(workspacesLayer(world, makeWorkspacesWorld())));

/** The requests that would create or rename something. */
const writes = (world: TestWorld) =>
  world.server.requests.filter(
    (request) =>
      request.method === "POST" || request.method === "PATCH" || request.method === "DELETE",
  );

describe("Workspace IPC handlers", () => {
  it.effect("answer with a WorkspacesView the shared Schema decodes, holding no token", () =>
    Effect.gen(function* () {
      const { world, token, engine } = adaWorld();
      const encoded = yield* withHandlers(world, (handlers) =>
        handlers[IpcChannel.getWorkspaces](undefined),
      );
      const view = yield* Schema.decodeUnknownEffect(WorkspacesView)(encoded);
      assert.deepStrictEqual(view.accounts, [
        {
          accountId: ada.id,
          status: "loaded",
          workspaces: [{ id: engine, name: "Analytical Engine", role: "owner" }],
        },
      ]);
      assert.notInclude(JSON.stringify(encoded), token);
      assert.notInclude(JSON.stringify(encoded), "session-token");
    }),
  );

  it.effect("create, rename and select with the window's arguments, trimming the name", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const view = yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          const created = yield* handlers[IpcChannel.createWorkspace]({
            accountId: ada.id,
            name: "  Babbage  ",
          });
          assert.strictEqual(created.accounts[0]?.workspaces[1]?.name, "Babbage");
          assert.deepStrictEqual(
            created.selected?.workspaceId,
            created.accounts[0]?.workspaces[1]?.id,
          );
          yield* handlers[IpcChannel.renameWorkspace]({
            accountId: ada.id,
            workspaceId: engine,
            name: "Difference Engine",
          });
          return yield* handlers[IpcChannel.selectWorkspace]({
            accountId: ada.id,
            workspaceId: engine,
          });
        }),
      );
      assert.deepStrictEqual(view.selected, { accountId: ada.id, workspaceId: engine });
      assert.strictEqual(view.accounts[0]?.workspaces[0]?.name, "Difference Engine");
      assert.strictEqual(writes(world)[0]?.body, '{"name":"Babbage"}');
    }),
  );

  it.effect("switches the active account via selectAccount", () =>
    Effect.gen(function* () {
      const { world, token: adaToken, engine } = adaWorld();
      const graceToken = world.server.addSession(grace);
      world.file.contents = JSON.stringify({
        version: 1,
        accounts: [
          { ...ada, encryptedToken: sealForTest(adaToken) },
          { ...grace, encryptedToken: sealForTest(graceToken) },
        ],
      });
      const compilers = world.server.addWorkspace("Compilers", [[grace, "owner"]]);
      const views = yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          const onGrace = yield* handlers[IpcChannel.selectAccount]({ accountId: grace.id });
          const backOnAda = yield* handlers[IpcChannel.selectAccount]({ accountId: ada.id });
          return { onGrace, backOnAda };
        }),
      );
      assert.strictEqual(views.onGrace.activeAccountId, grace.id);
      assert.deepStrictEqual(views.onGrace.selected, {
        accountId: grace.id,
        workspaceId: compilers,
      });
      assert.deepStrictEqual(
        views.onGrace.accounts.map((list) => list.accountId),
        [grace.id],
      );
      assert.strictEqual(views.backOnAda.activeAccountId, ada.id);
      assert.deepStrictEqual(views.backOnAda.selected, { accountId: ada.id, workspaceId: engine });
    }),
  );

  it.effect("refuse a name that is not valid with a notice, without calling the server", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const answers = yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          const results = [];
          for (const name of ["", "   ", "x".repeat(81), "Babbage\tEngines", "a\u0000b"]) {
            results.push(yield* handlers[IpcChannel.createWorkspace]({ accountId: ada.id, name }));
            results.push(
              yield* handlers[IpcChannel.renameWorkspace]({
                accountId: ada.id,
                workspaceId: engine,
                name,
              }),
            );
          }
          return results;
        }),
      );
      for (const view of answers) {
        assert.strictEqual(view.notice, notices.invalidName);
      }
      assert.deepStrictEqual(writes(world), []);
    }),
  );

  it.effect("ignore arguments of the wrong shape, changing nothing", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const view = yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          // Bad for every call.
          const bad: ReadonlyArray<unknown> = [
            undefined,
            null,
            "Babbage",
            [ada.id, "Babbage"],
            { accountId: ada.id },
            { accountId: "../../etc", name: "Babbage", workspaceId: engine },
            { accountId: 7, name: "Babbage", workspaceId: engine },
            { accountId: ada.id, name: 7, workspaceId: engine },
          ];
          // Bad for the calls that name a workspace.
          const badWorkspace: ReadonlyArray<unknown> = [
            { accountId: ada.id, name: "Babbage", workspaceId: "not-a-uuid" },
            { accountId: ada.id, name: "Babbage", workspaceId: `${engine}/../x` },
          ];
          for (const input of bad) {
            yield* handlers[IpcChannel.createWorkspace](input);
          }
          for (const input of [...bad, ...badWorkspace]) {
            yield* handlers[IpcChannel.renameWorkspace](input);
            yield* handlers[IpcChannel.selectWorkspace](input);
          }
          for (const input of [
            undefined,
            null,
            "Babbage",
            [ada.id, engine],
            { accountId: ada.id },
            { accountId: "../../etc", workspaceId: engine },
            { accountId: 7, workspaceId: engine },
            ...badWorkspace,
          ]) {
            yield* handlers[IpcChannel.deleteWorkspace](input);
          }
          // An account that is not signed in here.
          yield* handlers[IpcChannel.selectWorkspace]({ accountId: grace.id, workspaceId: engine });
          for (const input of [
            undefined,
            null,
            7,
            {},
            { accountId: "../../etc" },
            { accountId: grace.id },
          ]) {
            yield* handlers[IpcChannel.selectAccount](input);
          }
          return yield* handlers[IpcChannel.getWorkspaces](undefined);
        }),
      );
      assert.deepStrictEqual(writes(world), []);
      assert.deepStrictEqual(view.selected, { accountId: ada.id, workspaceId: engine });
      assert.strictEqual(view.accounts[0]?.workspaces.length, 1);
      assert.strictEqual(view.accounts[0]?.workspaces[0]?.name, "Analytical Engine");
    }),
  );

  it.effect("refresh loads the lists again", () =>
    Effect.gen(function* () {
      const { world } = adaWorld();
      const view = yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          world.server.addWorkspace("Notes", [[ada, "member"]]);
          return yield* handlers[IpcChannel.refreshWorkspaces](undefined);
        }),
      );
      assert.deepStrictEqual(
        view.accounts[0]?.workspaces.map((workspace) => workspace.name),
        ["Analytical Engine", "Notes"],
      );
    }),
  );

  it.effect("deletes a workspace for owners and admins, refuses members with a notice", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const adminWs = world.server.addWorkspace("Admin Team", [[ada, "admin"]]);
      const memberWs = world.server.addWorkspace("Member Team", [[ada, "member"]]);
      const view = yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          // Member cannot delete.
          const refused = yield* handlers[IpcChannel.deleteWorkspace]({
            accountId: ada.id,
            workspaceId: memberWs,
          });
          assert.strictEqual(refused.notice, notices.deleteNotAllowed);

          // Admin deletes adminWs.
          const afterAdminDelete = yield* handlers[IpcChannel.deleteWorkspace]({
            accountId: ada.id,
            workspaceId: adminWs,
          });
          assert.isNull(afterAdminDelete.notice);
          assert.deepStrictEqual(
            afterAdminDelete.accounts[0]?.workspaces.map((ws) => ws.id),
            [engine, memberWs],
          );

          // Owner deletes engine -> selection moves to memberWs.
          return yield* handlers[IpcChannel.deleteWorkspace]({
            accountId: ada.id,
            workspaceId: engine,
          });
        }),
      );
      assert.isNull(view.notice);
      assert.deepStrictEqual(
        view.accounts[0]?.workspaces.map((ws) => ws.id),
        [memberWs],
      );
      assert.deepStrictEqual(view.selected, { accountId: ada.id, workspaceId: memberWs });
    }),
  );
});
