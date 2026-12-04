import { assert, describe, it } from "@effect/vitest";
import type { WorkspacesView } from "@zeke/shared";
import { storagePoolContactLink } from "@zeke/shared/storagePool";
import { Effect } from "effect";
import { Accounts } from "../src/main/accounts/Accounts.ts";
import { WorkspaceStorage } from "../src/main/workspaceStorage/WorkspaceStorage.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  grace,
  makeWorld,
  sealForTest,
  settle,
  type TestUser,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";
import {
  installWorkspaceStorageRoutes,
  makeWorkspaceStorageListener,
  waitForWorkspaceStorage,
  workspaceStorageLayer,
} from "./workspaceStorageFakes.ts";

type Services = WorkspaceStorage | Workspaces | Accounts;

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

/** Ada, signed in here, with `role` in the Analytical Engine. */
const storageWorld = (role: "owner" | "admin" | "member" = "owner") => {
  const world = makeWorld();
  const routes = installWorkspaceStorageRoutes(world.server);
  const [adaToken = ""] = signedIn(world, [ada]);
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, role],
    [grace, role === "owner" ? "member" : "owner"],
  ]);
  return { world, routes, adaToken, engine };
};

const noneLoading = (view: WorkspacesView) =>
  view.accounts.every((account) => account.status !== "loading");

const run = <A, E>(
  world: TestWorld,
  use: (storage: WorkspaceStorage["Service"]) => Effect.Effect<A, E, Services>,
  views = makeWorkspaceStorageListener(),
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces(noneLoading);
    yield* waitForWorkspaceStorage((view) => view.workspace !== null);
    return yield* use(yield* WorkspaceStorage);
  }).pipe(Effect.provide(workspaceStorageLayer(world, makeWorkspacesWorld(), views)));

const storageReads = (world: TestWorld, engine: string) =>
  world.server.requests.filter(
    (request) => request.method === "GET" && request.path === `/api/workspaces/${engine}/storage`,
  );

describe("The workspace's storage", () => {
  it.effect("is read only while the section is shown, with the account's token", () =>
    Effect.gen(function* () {
      const { world, routes, adaToken, engine } = storageWorld();
      routes.used.set(engine, 38_200_000_000);
      const views = makeWorkspaceStorageListener();
      yield* run(
        world,
        (storage) =>
          Effect.gen(function* () {
            yield* settle;
            assert.strictEqual(storageReads(world, engine).length, 0);
            yield* storage.show(true);
            const view = yield* waitForWorkspaceStorage(
              (current) => current.workspace?.status === "loaded",
            );
            assert.strictEqual(view.workspace?.workspaceId, engine);
            assert.deepStrictEqual(view.workspace?.storage, {
              _tag: "WorkspaceStorage",
              usedBytes: 38_200_000_000,
              limitBytes: 100_000_000_000,
              members: 2,
            });
            const reads = storageReads(world, engine);
            assert.strictEqual(reads.length, 1);
            assert.strictEqual(reads[0]?.headers["authorization"], `Bearer ${adaToken}`);

            // The window's focus reads it again; hidden, nothing reads it.
            routes.used.set(engine, 1_000_000_000);
            yield* storage.refresh;
            const again = yield* waitForWorkspaceStorage(
              (current) => current.workspace?.storage?.usedBytes === 1_000_000_000,
            );
            assert.strictEqual(again.workspace?.status, "loaded");
            yield* storage.show(false);
            yield* storage.refresh;
            yield* settle;
            assert.strictEqual(storageReads(world, engine).length, 2);
          }),
        views,
      );
      assert.notInclude(JSON.stringify(views), adaToken);
    }),
  );

  it.effect("is unreachable for a member, whom the server refuses", () =>
    Effect.gen(function* () {
      const { world, engine } = storageWorld("member");
      yield* run(world, (storage) =>
        Effect.gen(function* () {
          yield* storage.show(true);
          const view = yield* waitForWorkspaceStorage(
            (current) => current.workspace?.status === "unreachable",
          );
          assert.isNull(view.workspace?.storage);
          assert.strictEqual(storageReads(world, engine).length, 1);
        }),
      );
    }),
  );

  it.effect("opens a mail to Zeke, and nothing else, for contact Zeke", () =>
    Effect.gen(function* () {
      const { world } = storageWorld();
      yield* run(world, (storage) => storage.contactZeke);
      assert.deepStrictEqual(world.browser.opened, [storagePoolContactLink]);
      assert.isTrue(storagePoolContactLink.startsWith("mailto:"));
    }),
  );

  it.effect("does not fail when the mail app cannot be opened", () =>
    Effect.gen(function* () {
      const { world } = storageWorld();
      world.browser.fail = true;
      yield* run(world, (storage) => storage.contactZeke);
      assert.deepStrictEqual(world.browser.opened, []);
    }),
  );
});
