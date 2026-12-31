import { assert, describe, it } from "@effect/vitest";
import { unlistedAppRules } from "@zeke/shared/connectionRules";
import { Effect, Fiber, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
import { Accounts, signOutHooksLimit } from "../src/main/accounts/Accounts.ts";
import { keepConnectionsToAccounts } from "../src/main/connections/connectionCleanup.ts";
import {
  ConnectionAccountGone,
  ConnectionStore,
  type NewConnection,
} from "../src/main/connections/ConnectionStore.ts";
import {
  ConnectionFiles,
  connectionFileName,
  nodeConnectionFiles,
} from "../src/main/connections/connectionVault.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  grace,
  holdRequests,
  makeWorld,
  sealForTest,
  settle,
  waitForView,
} from "./accountsFakes.ts";
import { makeWorkspacesWorld, workspacesLayer } from "./workspacesFakes.ts";

const folders: Array<string> = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const connectionIn = (...workspaceIds: ReadonlyArray<string>): NewConnection => ({
  appId: null,
  name: "Tracker",
  server: { _tag: "remote", url: "https://mcp.example.com/mcp" },
  accountLabel: null,
  workspaceIds,
  rules: unlistedAppRules,
  acceptedTools: {},
  catalog: [],
  isOnInNewThreads: true,
  stillAsksInFullAccess: false,
  trust: null,
  signIn: Redacted.make({ version: 1, data: { accessToken: "token" } }),
});

/** Ada and Grace signed in, each with a workspace of their own and one they share. */
const makeSignedIn = (
  beforeDelete: (fileName: string) => Effect.Effect<void> = () => Effect.void,
) => {
  const folder = mkdtempSync(path.join(tmpdir(), "zeke-connection-cleanup-"));
  folders.push(folder);
  const world = makeWorld();
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [ada, grace].map((user) => ({
      ...user,
      encryptedToken: sealForTest(world.server.addSession(user)),
    })),
  });
  const shared = world.server.addWorkspace("Shared", [
    [ada, "owner"],
    [grace, "member"],
  ]);
  const ofAda = world.server.addWorkspace("Engine", [[ada, "owner"]]);
  const ofGrace = world.server.addWorkspace("Compilers", [[grace, "owner"]]);
  const files = Layer.effect(
    ConnectionFiles,
    Effect.map(ConnectionFiles, (real) =>
      ConnectionFiles.of({
        ...real,
        remove: (name) => beforeDelete(name).pipe(Effect.andThen(real.remove(name))),
      }),
    ),
  ).pipe(Layer.provide(nodeConnectionFiles(folder)));
  const layer = Layer.effectDiscard(keepConnectionsToAccounts).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        workspacesLayer(world, makeWorkspacesWorld()),
        ConnectionStore.layer.pipe(Layer.provide([world.cipher.layer, files])),
      ),
    ),
  );
  const hasFile = (accountId: string) =>
    existsSync(path.join(folder, connectionFileName(accountId)));
  return { world, shared, ofAda, ofGrace, layer, hasFile };
};

const ready = Effect.gen(function* () {
  yield* waitForView((view) => view.accounts.every(({ status }) => status === "signed-in"));
  yield* waitUntil(
    Effect.gen(function* () {
      const lists = yield* (yield* Workspaces).listsOfAllAccounts;
      return lists.every((list) => list.status === "loaded");
    }),
  );
});

const waitUntil = <E, R>(isDone: Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* () {
    let attempts = 0;
    while (!(yield* isDone)) {
      attempts += 1;
      assert.isBelow(attempts, 200, "It never happened");
      yield* settle;
    }
  });

describe("keepConnectionsToAccounts", () => {
  it.effect("signing out deletes that account's connections and no one else's", () => {
    const { layer, shared, hasFile } = makeSignedIn();
    return Effect.gen(function* () {
      yield* ready;
      const accounts = yield* Accounts;
      const connections = yield* ConnectionStore;
      yield* connections.create(ada.id, connectionIn(shared));
      yield* connections.create(grace.id, connectionIn(shared));
      yield* accounts.signOut(ada.id);
      assert.isFalse(hasFile(ada.id));
      assert.deepStrictEqual(yield* connections.list(ada.id), []);
      assert.lengthOf(yield* connections.list(grace.id), 1);
      // An app that was still being connected is refused.
      const late = yield* connections.create(ada.id, connectionIn(shared)).pipe(Effect.flip);
      assert.instanceOf(late, ConnectionAccountGone);
    }).pipe(Effect.provide(layer));
  });

  it.effect("an account that is still signing out gets no connection back", () => {
    const { world, layer, shared, hasFile } = makeSignedIn();
    return Effect.gen(function* () {
      yield* ready;
      const accounts = yield* Accounts;
      const connections = yield* ConnectionStore;
      yield* connections.create(ada.id, connectionIn(shared));
      const held = holdRequests(world, "/api/auth/sign-out");
      const signingOut = yield* Effect.forkChild(accounts.signOut(ada.id));
      yield* waitUntil(Effect.sync(() => held.held() === 1));
      // Anything that tells the followers about accounts, while the server has yet to answer.
      yield* accounts.showNotice("Something else happened");
      yield* settle;
      const late = yield* connections.create(ada.id, connectionIn(shared)).pipe(Effect.flip);
      assert.instanceOf(late, ConnectionAccountGone);
      held.release("answer");
      yield* Fiber.join(signingOut);
      assert.isFalse(hasFile(ada.id));
    }).pipe(Effect.provide(layer));
  });

  it.effect("a delete that hangs holds up neither signing out nor the other accounts", () => {
    const disk = Promise.withResolvers<void>();
    let isDeleting = false;
    const { layer, shared, hasFile } = makeSignedIn((fileName) =>
      fileName === connectionFileName(ada.id)
        ? Effect.promise(() => {
            isDeleting = true;
            return disk.promise;
          })
        : Effect.void,
    );
    return Effect.gen(function* () {
      yield* ready;
      const accounts = yield* Accounts;
      const connections = yield* ConnectionStore;
      yield* connections.create(ada.id, connectionIn(shared));
      yield* connections.create(grace.id, connectionIn(shared));
      const signingOut = yield* Effect.forkChild(accounts.signOut(ada.id));
      yield* waitUntil(Effect.sync(() => isDeleting));
      yield* TestClock.adjust(signOutHooksLimit);
      yield* waitUntil(Effect.sync(() => signingOut.pollUnsafe() !== undefined));
      yield* accounts.showNotice("Something else happened");
      yield* accounts.signOut(grace.id);
      assert.isFalse(hasFile(grace.id));
      assert.isTrue(hasFile(ada.id));
      disk.resolve();
      yield* waitUntil(Effect.sync(() => !hasFile(ada.id)));
    }).pipe(Effect.ensuring(Effect.sync(() => disk.resolve())), Effect.provide(layer));
  });

  it.effect("a session that ended by itself deletes nothing until the person removes it", () => {
    const { world, layer, shared, hasFile } = makeSignedIn();
    return Effect.gen(function* () {
      yield* ready;
      const accounts = yield* Accounts;
      const connections = yield* ConnectionStore;
      yield* connections.create(ada.id, connectionIn(shared));
      world.server.sessions.clear();
      yield* accounts.checkAccounts;
      assert.lengthOf(yield* connections.list(ada.id), 1);
      assert.isTrue(hasFile(ada.id));
      yield* accounts.signOut(ada.id);
      yield* waitUntil(Effect.sync(() => !hasFile(ada.id)));
    }).pipe(Effect.provide(layer));
  });

  it.effect("a lost workspace takes its grant along, also in the account that isn't open", () => {
    const { world, layer, shared, ofAda, ofGrace } = makeSignedIn();
    return Effect.gen(function* () {
      yield* ready;
      const workspaces = yield* Workspaces;
      const connections = yield* ConnectionStore;
      const made = yield* connections.create(ada.id, connectionIn(shared, ofAda));
      const other = yield* connections.create(grace.id, connectionIn(shared, ofGrace));
      const grantsOf = (accountId: string, connectionId: string) =>
        connections
          .get(accountId, connectionId)
          .pipe(Effect.map(({ workspaceIds }) => workspaceIds));

      // The server can't be reached, which says nothing about what was lost.
      world.server.mode = "down";
      yield* workspaces.refresh;
      yield* settle;
      assert.deepStrictEqual(yield* grantsOf(ada.id, made.connectionId), [shared, ofAda]);

      world.server.mode = "up";
      world.server.workspaces.find(({ id }) => id === shared)?.roles.clear();
      yield* workspaces.refresh;
      yield* waitUntil(
        Effect.map(grantsOf(grace.id, other.connectionId), (grants) => grants.length === 1),
      );
      assert.deepStrictEqual(yield* grantsOf(grace.id, other.connectionId), [ofGrace]);
      yield* waitUntil(
        Effect.map(grantsOf(ada.id, made.connectionId), (grants) => grants.length === 1),
      );
      assert.deepStrictEqual(yield* grantsOf(ada.id, made.connectionId), [ofAda]);
    }).pipe(Effect.provide(layer));
  });
});
