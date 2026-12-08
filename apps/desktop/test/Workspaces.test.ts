import { assert, describe, it } from "@effect/vitest";
import type { WorkspacesView } from "@zeke/shared";
import { Effect, Fiber, type Layer } from "effect";
import { afterEach } from "vitest";
import { Accounts } from "../src/main/accounts/Accounts.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import { notices, Workspaces } from "../src/main/workspaces/Workspaces.ts";
import { makeCacheFolder, removeCacheFolders } from "./cacheFakes.ts";
import {
  ada,
  contentsOf,
  grace,
  holdRequests,
  makeWorld,
  requestUrl,
  sealForTest,
  settle,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import {
  makeSelectionFile,
  makeWorkspacesWorld,
  waitForWorkspaces,
  workspacesLayer,
  type WorkspacesWorld,
} from "./workspacesFakes.ts";

type Services = Workspaces | Accounts | Cache;

afterEach(removeCacheFolders);

/**
 * Gives answers released by a test, and the work they start, time to
 * arrive, for checks that something did not happen.
 */
const letBackgroundWorkRun = Effect.gen(function* () {
  for (let round = 0; round < 5; round += 1) {
    yield* settle;
  }
});

const noneLoading = (view: WorkspacesView) =>
  view.accounts.every((account) => account.status !== "loading");

/**
 * Runs `use` with `Workspaces` and `Accounts` over the worlds, as one run of
 * the app, once the start-up checks and loads have finished.
 */
const run = <A, E>(
  world: TestWorld,
  workspacesWorld: WorkspacesWorld,
  use: (
    workspaces: Workspaces["Service"],
    accounts: Accounts["Service"],
  ) => Effect.Effect<A, E, Services>,
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces(noneLoading);
    return yield* use(yield* Workspaces, yield* Accounts);
  }).pipe(Effect.provide(workspacesLayer(world, workspacesWorld)));

/**
 * Ada and Grace, signed in on this computer and on the server. Ada owns the
 * Analytical Engine workspace; Grace is a member of Compilers.
 */
const signedInWorld = (options?: { cache?: Layer.Layer<Cache> }) => {
  const world = makeWorld(options);
  const adaToken = world.server.addSession(ada);
  const graceToken = world.server.addSession(grace);
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [
      { ...ada, encryptedToken: sealForTest(adaToken) },
      { ...grace, encryptedToken: sealForTest(graceToken) },
    ],
  });
  const engine = world.server.addWorkspace("Analytical Engine", [[ada, "owner"]]);
  const compilers = world.server.addWorkspace("Compilers", [[grace, "member"]]);
  return { world, adaToken, graceToken, engine, compilers };
};

/** The tokens sent with `method` requests to the workspace routes, in order. */
const workspaceBearers = (world: TestWorld, method = "GET") =>
  world.server.requests
    .filter((request) => request.path.startsWith("/api/workspaces") && request.method === method)
    .map((request) => request.headers["authorization"]);

/**
 * Makes the workspace routes answer `status` for every token in `tokens`,
 * while the rest of the server, `/api/me` included, keeps working.
 */
const failWorkspaceRoutes = (world: TestWorld, status: number, tokens?: ReadonlyArray<string>) => {
  const answering = world.server.answer;
  const failing = { on: true };
  world.server.answer = async (input, init) => {
    const bearer = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "");
    if (
      failing.on &&
      requestUrl(input).pathname.startsWith("/api/workspaces") &&
      (tokens === undefined || (bearer !== undefined && tokens.includes(bearer)))
    ) {
      await answering(input, init);
      return new Response("{}", { status, headers: { "content-type": "application/json" } });
    }
    return answering(input, init);
  };
  return failing;
};

/**
 * Lets the fake server act on the first `method` request to the workspace
 * routes at once, then holds its answer back until `release` is called, as
 * a slow network would after the server has already acted.
 */
const holdAnswer = (world: TestWorld, method: "POST" | "PATCH" | "DELETE") => {
  const answering = world.server.answer;
  const release = Promise.withResolvers<void>();
  let held = 0;
  world.server.answer = async (input, init) => {
    const response = await answering(input, init);
    if (
      held === 0 &&
      init?.method === method &&
      requestUrl(input).pathname.startsWith("/api/workspaces")
    ) {
      held += 1;
      await release.promise;
    }
    return response;
  };
  return { release: () => release.resolve(), held: () => held };
};

/** The newest session token the fake server issued for `user`. */
const newestToken = (world: TestWorld, user: typeof ada) =>
  [...world.server.sessions].filter(([, owner]) => owner === user).at(-1)?.[0] ?? "";

/** Starts a sign-in and finishes it as `user`, the way the browser would. */
const signIn = (world: TestWorld, accounts: Accounts["Service"], user: typeof ada) =>
  Effect.gen(function* () {
    yield* accounts.startSignIn;
    const opened = world.browser.opened.at(-1) ?? "";
    yield* accounts.completeSignIn(contentsOf(world.server.issueCode(opened, user)));
  });

describe("Which token is used", () => {
  it.effect("two accounts each see only their own lists, each loaded with its own token", () =>
    Effect.gen(function* () {
      const { world, adaToken, graceToken, engine, compilers } = signedInWorld();
      const workspacesWorld = makeWorkspacesWorld();
      const views = yield* run(world, workspacesWorld, (workspaces) =>
        Effect.gen(function* () {
          const adaView = yield* workspaces.view;
          yield* workspaces.selectAccount(grace.id);
          const graceView = yield* workspaces.view;
          return { adaView, graceView };
        }),
      );
      assert.strictEqual(views.adaView.activeAccountId, ada.id);
      assert.deepStrictEqual(views.adaView.accounts, [
        {
          accountId: ada.id,
          status: "loaded",
          workspaces: [{ id: engine, name: "Analytical Engine", role: "owner" }],
        },
      ]);
      assert.strictEqual(views.graceView.activeAccountId, grace.id);
      assert.deepStrictEqual(views.graceView.accounts, [
        {
          accountId: grace.id,
          status: "loaded",
          workspaces: [{ id: compilers, name: "Compilers", role: "member" }],
        },
      ]);
      assert.sameMembers(workspaceBearers(world), [`Bearer ${adaToken}`, `Bearer ${graceToken}`]);
      // The window was told, and was never sent a token.
      assert.deepStrictEqual(workspacesWorld.windowViews.at(-1), views.graceView);
      const sent = JSON.stringify(workspacesWorld.windowViews);
      assert.notInclude(sent, adaToken);
      assert.notInclude(sent, graceToken);
    }),
  );

  it.effect("a token is not used while the server is still checking it", () =>
    Effect.gen(function* () {
      const { world } = signedInWorld();
      const checks = holdRequests(world, "/api/me");
      const view = yield* Effect.gen(function* () {
        yield* waitForView(() => checks.held() === 2);
        const workspaces = yield* Workspaces;
        const whileChecking = yield* workspaces.view;
        assert.deepStrictEqual(workspaceBearers(world), []);
        assert.deepStrictEqual(
          whileChecking.accounts.map((account) => account.status),
          ["loading"],
        );
        assert.isNull(whileChecking.selected);
        checks.release();
        return yield* waitForWorkspaces(
          (current) => current.accounts.length === 1 && noneLoading(current),
        );
      }).pipe(Effect.provide(workspacesLayer(world, makeWorkspacesWorld())));
      assert.deepStrictEqual(
        view.accounts.map((account) => account.status),
        ["loaded"],
      );
    }),
  );

  it.effect("a token that answered for someone else is never used, and shows nothing", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      // Ada's saved token is one the server knows as Grace's.
      const token = world.server.addSession(grace);
      world.server.addWorkspace("Compilers", [[grace, "owner"]]);
      world.file.contents = JSON.stringify({
        version: 1,
        accounts: [{ ...ada, encryptedToken: sealForTest(token) }],
      });
      const view = yield* run(world, makeWorkspacesWorld(), (workspaces) => workspaces.view);
      assert.deepStrictEqual(view.accounts, []);
      assert.deepStrictEqual(workspaceBearers(world), []);
    }),
  );

  it.effect("a token that could not be checked is not used", () =>
    Effect.gen(function* () {
      const { world } = signedInWorld();
      world.server.mode = "down";
      const views = yield* run(world, makeWorkspacesWorld(), (workspaces) =>
        Effect.gen(function* () {
          const adaView = yield* workspaces.view;
          yield* workspaces.selectAccount(grace.id);
          const graceView = yield* workspaces.view;
          return { adaView, graceView };
        }),
      );
      assert.deepStrictEqual(views.adaView.accounts, [
        { accountId: ada.id, status: "unconfirmed", workspaces: [] },
      ]);
      assert.deepStrictEqual(views.graceView.accounts, [
        { accountId: grace.id, status: "unconfirmed", workspaces: [] },
      ]);
      assert.deepStrictEqual(workspaceBearers(world), []);
    }),
  );
});

describe("Following the accounts", () => {
  it.effect("loads a new sign-in's list, and drops it when the account signs out", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const engine = world.server.addWorkspace("Analytical Engine", [[ada, "owner"]]);
      const workspacesWorld = makeWorkspacesWorld();
      yield* run(world, workspacesWorld, (workspaces, accounts) =>
        Effect.gen(function* () {
          assert.deepStrictEqual((yield* workspaces.view).accounts, []);
          yield* signIn(world, accounts, ada);
          const signedIn = yield* waitForWorkspaces(
            (view) => view.accounts[0]?.status === "loaded",
          );
          assert.deepStrictEqual(signedIn.accounts[0]?.workspaces, [
            { id: engine, name: "Analytical Engine", role: "owner" },
          ]);
          assert.deepStrictEqual(signedIn.selected, { accountId: ada.id, workspaceId: engine });

          yield* accounts.signOut(ada.id);
          const signedOut = yield* workspaces.view;
          assert.deepStrictEqual(signedOut.accounts, []);
          assert.isNull(signedOut.selected);
          assert.deepStrictEqual(workspacesWorld.windowViews.at(-1), signedOut);
        }),
      );
    }),
  );

  it.effect("keeps the list while an account is checked again or cannot be reached", () =>
    Effect.gen(function* () {
      const { world, engine } = signedInWorld();
      yield* run(world, makeWorkspacesWorld(), (workspaces, accounts) =>
        Effect.gen(function* () {
          const loadsBefore = workspaceBearers(world).length;
          // Both checks of this round fail; later ones get through.
          const checks = holdRequests(world, "/api/me", { count: 2 });
          const checking = yield* Effect.forkChild(accounts.checkAccounts);
          yield* waitForView((view) => view.accounts.every((a) => a.status === "checking"));
          const whileChecking = yield* workspaces.view;
          assert.deepStrictEqual(whileChecking.accounts[0], {
            accountId: ada.id,
            status: "unconfirmed",
            workspaces: [{ id: engine, name: "Analytical Engine", role: "owner" }],
          });
          assert.deepStrictEqual(whileChecking.selected, {
            accountId: ada.id,
            workspaceId: engine,
          });

          checks.release("fail");
          yield* Fiber.join(checking);
          const unreachable = yield* workspaces.view;
          assert.deepStrictEqual(unreachable.accounts, whileChecking.accounts);
          // Nothing was sent while the accounts were not confirmed.
          assert.strictEqual(workspaceBearers(world).length, loadsBefore);

          // Once confirmed again, the lists are loaded again.
          yield* accounts.checkAccounts;
          yield* waitForWorkspaces(() => workspaceBearers(world).length === loadsBefore + 2);
        }),
      );
    }),
  );
});

describe("Accounts changes that finish out of order", () => {
  it.effect("the last change to run applies the newest accounts, not its own snapshot", () =>
    Effect.gen(function* () {
      const { world } = signedInWorld();
      yield* run(world, makeWorkspacesWorld(), (workspaces, accounts) =>
        Effect.gen(function* () {
          // A check round whose change is held while it tells the window,
          // and whose checks do not answer yet.
          const checks = holdRequests(world, "/api/me");
          const gate = Promise.withResolvers<void>();
          let paused = false;
          world.listener.pauseWhen = (view) => {
            if (paused || !view.accounts.every((account) => account.status === "checking")) {
              return undefined;
            }
            paused = true;
            return gate.promise;
          };
          const checking = yield* Effect.forkChild(accounts.checkAccounts);
          yield* waitForView(() => paused);

          // Grace signs out meanwhile; that change finishes first.
          yield* accounts.signOut(grace.id);
          assert.deepStrictEqual(
            (yield* workspaces.view).accounts.map((account) => account.accountId),
            [ada.id],
          );

          // The held change, made while Grace was still here, finishes last.
          gate.resolve();
          yield* letBackgroundWorkRun;
          assert.deepStrictEqual(
            (yield* workspaces.view).accounts.map((account) => account.accountId),
            [ada.id],
          );

          checks.release();
          yield* Fiber.join(checking);
          assert.deepStrictEqual(
            (yield* workspaces.view).accounts.map((account) => account.accountId),
            [ada.id],
          );
        }),
      );
    }),
  );
});

describe("A failure is not 'no workspaces'", () => {
  it.effect("a failed load keeps the list it had, and the selection", () =>
    Effect.gen(function* () {
      const { world, engine } = signedInWorld();
      const view = yield* run(world, makeWorkspacesWorld(), (workspaces) =>
        Effect.gen(function* () {
          world.server.mode = "unavailable";
          yield* workspaces.refresh;
          return yield* workspaces.view;
        }),
      );
      assert.deepStrictEqual(view.accounts[0], {
        accountId: ada.id,
        status: "unreachable",
        workspaces: [{ id: engine, name: "Analytical Engine", role: "owner" }],
      });
      assert.deepStrictEqual(view.selected, { accountId: ada.id, workspaceId: engine });
    }),
  );

  it.effect("a list that never loaded shows unreachable, not an empty loaded list", () =>
    Effect.gen(function* () {
      for (const status of [503, 500]) {
        const { world } = signedInWorld();
        failWorkspaceRoutes(world, status);
        const views = yield* run(world, makeWorkspacesWorld(), (workspaces) =>
          Effect.gen(function* () {
            const adaView = yield* workspaces.view;
            yield* workspaces.selectAccount(grace.id);
            const graceView = yield* workspaces.view;
            return { adaView, graceView };
          }),
        );
        assert.deepStrictEqual(
          views.adaView.accounts.map((account) => [account.status, account.workspaces.length]),
          [["unreachable", 0]],
          String(status),
        );
        assert.deepStrictEqual(
          views.graceView.accounts.map((account) => [account.status, account.workspaces.length]),
          [["unreachable", 0]],
          String(status),
        );
      }
    }),
  );

  it.effect("a 401 asks Accounts to check again, drops nothing here, and does not loop", () =>
    Effect.gen(function* () {
      const { world, adaToken, engine } = signedInWorld();
      yield* run(world, makeWorkspacesWorld(), (workspaces) =>
        Effect.gen(function* () {
          const checksBefore = world.server.requests.filter((r) => r.path === "/api/me").length;
          // The workspace routes refuse Ada's token; /api/me still accepts it.
          const failing = failWorkspaceRoutes(world, 401, [adaToken]);
          yield* workspaces.refresh;
          const refused = yield* workspaces.view;
          assert.deepStrictEqual(refused.accounts[0], {
            accountId: ada.id,
            status: "unreachable",
            workspaces: [{ id: engine, name: "Analytical Engine", role: "owner" }],
          });
          // Accounts checked again, and kept the token /api/me still accepts.
          yield* waitForView(
            () =>
              world.server.requests.filter((r) => r.path === "/api/me").length >= checksBefore + 2,
          );
          const accounts = yield* waitForView((view) =>
            view.accounts.every((account) => account.status === "signed-in"),
          );
          assert.strictEqual(accounts.accounts[0]?.status, "signed-in");
          assert.include(world.file.contents ?? "", sealForTest(adaToken));
          // The refused token is not loaded again by itself.
          const adaLoads = workspaceBearers(world).filter((b) => b === `Bearer ${adaToken}`).length;
          yield* letBackgroundWorkRun;
          assert.strictEqual(
            workspaceBearers(world).filter((b) => b === `Bearer ${adaToken}`).length,
            adaLoads,
          );
          assert.strictEqual((yield* workspaces.view).accounts[0]?.status, "unreachable");

          // Try again, once the server agrees with itself.
          failing.on = false;
          yield* workspaces.refresh;
          assert.strictEqual((yield* workspaces.view).accounts[0]?.status, "loaded");
        }),
      );
    }),
  );

  it.effect("a 401 for a session that ended signs the account out, and its workspaces go", () =>
    Effect.gen(function* () {
      const { world, adaToken } = signedInWorld();
      const view = yield* run(world, makeWorkspacesWorld(), (workspaces) =>
        Effect.gen(function* () {
          world.server.sessions.delete(adaToken);
          yield* workspaces.refresh;
          return yield* waitForWorkspaces((current) => current.accounts[0]?.accountId === grace.id);
        }),
      );
      assert.strictEqual(view.accounts[0]?.accountId, grace.id);
      assert.notInclude(world.file.contents ?? "", sealForTest(adaToken));
    }),
  );
});

describe("Late answers", () => {
  it.effect("an answer for an account that signed out meanwhile changes nothing", () =>
    Effect.gen(function* () {
      const { world, adaToken } = signedInWorld();
      const adaList = holdRequests(world, "/api/workspaces", { token: adaToken });
      const view = yield* Effect.gen(function* () {
        const accounts = yield* Accounts;
        const workspaces = yield* Workspaces;
        yield* waitForWorkspaces(() => adaList.held() === 1);
        yield* waitForView((current) =>
          current.accounts.every((account) => account.status === "signed-in"),
        );
        yield* accounts.signOut(ada.id);
        const afterSignOut = yield* waitForWorkspaces(
          (current) => current.accounts[0]?.accountId === grace.id && noneLoading(current),
        );
        assert.strictEqual(afterSignOut.accounts.length, 1);
        adaList.release();
        // Let the late answer arrive.
        yield* letBackgroundWorkRun;
        return yield* workspaces.view;
      }).pipe(Effect.provide(workspacesLayer(world, makeWorkspacesWorld())));
      assert.deepStrictEqual(
        view.accounts.map((account) => account.accountId),
        [grace.id],
      );
    }),
  );

  it.effect("of two loads of the same account, the later one's answer stands", () =>
    Effect.gen(function* () {
      const { world, adaToken } = signedInWorld();
      const firstLoad = holdRequests(world, "/api/workspaces", { count: 1, token: adaToken });
      const view = yield* Effect.gen(function* () {
        const workspaces = yield* Workspaces;
        yield* waitForWorkspaces(() => firstLoad.held() === 1);
        const engine = world.server.workspaces[0];
        if (engine === undefined) throw new Error("No workspace");
        engine.name = "Newer";
        yield* workspaces.refresh;
        assert.strictEqual((yield* workspaces.view).accounts[0]?.workspaces[0]?.name, "Newer");
        // The held first load answers last, with what is now an older name.
        engine.name = "Older";
        const published = (yield* workspaces.view).accounts;
        firstLoad.release();
        yield* letBackgroundWorkRun;
        assert.deepStrictEqual((yield* workspaces.view).accounts, published);
        return yield* workspaces.view;
      }).pipe(Effect.provide(workspacesLayer(world, makeWorkspacesWorld())));
      assert.strictEqual(view.accounts[0]?.workspaces[0]?.name, "Newer");
    }),
  );
});

describe("Create and rename", () => {
  it.effect("creates a workspace with the account's token, and selects it", () =>
    Effect.gen(function* () {
      const { world, adaToken, engine } = signedInWorld();
      const workspacesWorld = makeWorkspacesWorld();
      const view = yield* run(world, workspacesWorld, (workspaces) =>
        workspaces.create(ada.id, "Babbage").pipe(Effect.andThen(workspaces.view)),
      );
      const created = view.accounts[0]?.workspaces[1];
      assert.deepStrictEqual(
        view.accounts[0]?.workspaces.map((workspace) => workspace.name),
        ["Analytical Engine", "Babbage"],
      );
      assert.strictEqual(created?.role, "owner");
      assert.deepStrictEqual(view.selected, { accountId: ada.id, workspaceId: created?.id ?? "" });
      assert.isNull(view.notice);
      assert.notStrictEqual(created?.id, engine);

      const request = world.server.requests.find((r) => r.method === "POST");
      assert.strictEqual(request?.path, "/api/workspaces");
      assert.strictEqual(request?.headers["authorization"], `Bearer ${adaToken}`);
      assert.strictEqual(request?.headers["content-type"], "application/json");
      assert.deepStrictEqual(JSON.parse(request?.body ?? ""), { name: "Babbage" });
      // The choice is remembered.
      assert.deepStrictEqual(JSON.parse(workspacesWorld.selection.contents ?? ""), {
        version: 2,
        activeAccountId: ada.id,
        workspaceByAccount: { [ada.id]: created?.id },
      });
    }),
  );

  it.effect("renames a workspace its owner chose, with the owner's token", () =>
    Effect.gen(function* () {
      const { world, adaToken, engine } = signedInWorld();
      const view = yield* run(world, makeWorkspacesWorld(), (workspaces) =>
        workspaces
          .rename(ada.id, engine, "Difference Engine")
          .pipe(Effect.andThen(workspaces.view)),
      );
      assert.deepStrictEqual(view.accounts[0]?.workspaces, [
        { id: engine, name: "Difference Engine", role: "owner" },
      ]);
      const request = world.server.requests.find((r) => r.method === "PATCH");
      assert.strictEqual(request?.path, `/api/workspaces/${engine}`);
      assert.strictEqual(request?.headers["authorization"], `Bearer ${adaToken}`);
      assert.deepStrictEqual(JSON.parse(request?.body ?? ""), { name: "Difference Engine" });
    }),
  );

  it.effect(
    "renames optimistically while PATCH is in flight, and rolls back with a notice on failure",
    () =>
      Effect.gen(function* () {
        const { world, engine } = signedInWorld();
        yield* run(world, makeWorkspacesWorld(), (workspaces) =>
          Effect.gen(function* () {
            const held = holdRequests(world, `/api/workspaces/${engine}`, { count: 1 });
            const renaming = yield* Effect.forkChild(
              workspaces.rename(ada.id, engine, "Babbage Labs"),
            );
            yield* waitForWorkspaces(() => held.held() === 1);
            // Updated immediately before the server responds.
            assert.strictEqual(
              (yield* workspaces.view).accounts[0]?.workspaces[0]?.name,
              "Babbage Labs",
            );
            held.release();
            yield* Fiber.join(renaming);
            assert.strictEqual(
              (yield* workspaces.view).accounts[0]?.workspaces[0]?.name,
              "Babbage Labs",
            );
            assert.isNull((yield* workspaces.view).notice);

            // Now fail the server: optimistic name rolls back to "Babbage Labs" with a notice.
            const failHold = holdRequests(world, `/api/workspaces/${engine}`, { count: 1 });
            const failing = yield* Effect.forkChild(
              workspaces.rename(ada.id, engine, "Broken Name"),
            );
            yield* waitForWorkspaces(() => failHold.held() === 1);
            assert.strictEqual(
              (yield* workspaces.view).accounts[0]?.workspaces[0]?.name,
              "Broken Name",
            );
            failHold.release("fail");
            yield* Fiber.join(failing);
            const after = yield* workspaces.view;
            assert.strictEqual(after.accounts[0]?.workspaces[0]?.name, "Babbage Labs");
            assert.strictEqual(after.notice, notices.unreachable);
          }),
        );
      }),
  );

  it.effect(
    "serializes rapid overlapping renames, reconciles without clobbering concurrent fields, and clears stale notices",
    () =>
      Effect.gen(function* () {
        const { world, engine } = signedInWorld();
        yield* run(world, makeWorkspacesWorld(), (workspaces) =>
          Effect.gen(function* () {
            const firstHold = holdRequests(world, `/api/workspaces/${engine}`, { count: 1 });
            const first = yield* Effect.forkChild(workspaces.rename(ada.id, engine, "Step One"));
            yield* waitForWorkspaces(() => firstHold.held() === 1);
            assert.strictEqual(
              (yield* workspaces.view).accounts[0]?.workspaces[0]?.name,
              "Step One",
            );

            // Second rename starts while first is still on the wire.
            const second = yield* Effect.forkChild(workspaces.rename(ada.id, engine, "Step Two"));
            yield* waitForWorkspaces(
              (view) => view.accounts[0]?.workspaces[0]?.name === "Step Two",
            );

            // First succeeds (server now holds "Step One"), second starts and is held.
            const secondHold = holdRequests(world, `/api/workspaces/${engine}`, { count: 1 });
            firstHold.release();
            yield* Fiber.join(first);
            yield* waitForWorkspaces(() => secondHold.held() === 1);

            // Meanwhile, another field (`linkPreviews`) changes and is confirmed on the workspace.
            yield* workspaces.setLinkPreviews(ada.id, engine, false);
            assert.strictEqual(
              (yield* workspaces.view).accounts[0]?.workspaces[0]?.linkPreviews,
              false,
            );

            // Second rename fails: name rolls back to "Step One" without clobbering `linkPreviews: false`.
            secondHold.release("fail");
            yield* Fiber.join(second);
            const afterFail = yield* workspaces.view;
            assert.strictEqual(afterFail.accounts[0]?.workspaces[0]?.name, "Step One");
            assert.strictEqual(afterFail.accounts[0]?.workspaces[0]?.linkPreviews, false);
            assert.strictEqual(afterFail.notice, notices.unreachable);

            // Now first rename fails while a second rename is queued and succeeds: no stale notice remains.
            const failFirstHold = holdRequests(world, `/api/workspaces/${engine}`, { count: 1 });
            const third = yield* Effect.forkChild(workspaces.rename(ada.id, engine, "Flaky Name"));
            yield* waitForWorkspaces(() => failFirstHold.held() === 1);
            const fourth = yield* Effect.forkChild(workspaces.rename(ada.id, engine, "Final Name"));
            yield* waitForWorkspaces(
              (view) => view.accounts[0]?.workspaces[0]?.name === "Final Name",
            );
            failFirstHold.release("fail");
            yield* Fiber.join(third);
            yield* Fiber.join(fourth);
            const afterRecover = yield* workspaces.view;
            assert.strictEqual(afterRecover.accounts[0]?.workspaces[0]?.name, "Final Name");
            assert.isNull(afterRecover.notice);
          }),
        );
      }),
  );

  it.effect(
    "restarts a dropped in-flight workspace list load after optimistic rename settles",
    () =>
      Effect.gen(function* () {
        for (const outcome of ["succeeds", "fails"] as const) {
          const { world, adaToken, engine } = signedInWorld();
          yield* run(world, makeWorkspacesWorld(), (workspaces) =>
            Effect.gen(function* () {
              // Start a background list refresh and hold its GET response.
              const heldGet = holdRequests(world, "/api/workspaces", {
                count: 1,
                token: adaToken,
              });
              const refreshing = yield* Effect.forkChild(workspaces.refresh);
              yield* waitForWorkspaces(() => heldGet.held() === 1);

              // Server gains a second workspace after the held GET was issued.
              world.server.addWorkspace("New Workspace", [[ada, "member"]]);

              // Optimistic rename drops the in-flight GET; when PATCH settles, a fresh GET runs.
              const heldPatch = holdRequests(world, `/api/workspaces/${engine}`, { count: 1 });
              const renaming = yield* Effect.forkChild(
                workspaces.rename(ada.id, engine, "Renamed Engine"),
              );
              yield* waitForWorkspaces(() => heldPatch.held() === 1);
              heldGet.release();
              yield* Fiber.join(refreshing);

              if (outcome === "fails") {
                heldPatch.release("fail");
              } else {
                heldPatch.release();
              }
              yield* Fiber.join(renaming);

              // Fresh list load brings in "New Workspace" either way.
              const settled = yield* waitForWorkspaces(
                (view) =>
                  (view.accounts[0]?.workspaces.some(
                    (workspace) => workspace.name === "New Workspace",
                  ) ??
                    false) &&
                  noneLoading(view),
              );
              assert.strictEqual(
                settled.accounts[0]?.workspaces.find((workspace) => workspace.id === engine)?.name,
                outcome === "succeeds" ? "Renamed Engine" : "Analytical Engine",
                outcome,
              );
            }),
          );
        }
      }),
  );

  it.effect(
    "never persists an unconfirmed optimistic rename to cache when another workspace action saves the list",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const { world, engine } = signedInWorld({ cache: Cache.layer({ folder }) });
        const selection = makeSelectionFile();
        yield* run(world, makeWorkspacesWorld({ selection }), (workspaces) =>
          Effect.gen(function* () {
            const cache = yield* Cache;
            // Start an optimistic rename for Analytical Engine and hold its PATCH.
            const heldPatch = holdRequests(world, `/api/workspaces/${engine}`, { count: 1 });
            const renaming = yield* Effect.forkChild(
              workspaces.rename(ada.id, engine, "Unsaved Name"),
            );
            yield* waitForWorkspaces(() => heldPatch.held() === 1);
            assert.strictEqual(
              (yield* workspaces.view).accounts[0]?.workspaces[0]?.name,
              "Unsaved Name",
            );

            // Creating another workspace saves Ada's whole list to cache while the rename is pending.
            yield* workspaces.create(ada.id, "Babbage");
            // Disk cache must still hold the confirmed name, never the pending optimistic name.
            assert.deepStrictEqual(
              (yield* cache.workspaces(ada.id)).map((workspace) => workspace.name),
              ["Analytical Engine", "Babbage"],
            );

            // Now fail the pending rename: memory rolls back to "Analytical Engine".
            heldPatch.release("fail");
            yield* Fiber.join(renaming);
            const afterFail = yield* workspaces.view;
            assert.strictEqual(
              afterFail.accounts[0]?.workspaces.find((workspace) => workspace.id === engine)?.name,
              "Analytical Engine",
            );
          }),
        );

        // Reopening offline reads the disk cache: must show "Analytical Engine" (never "Unsaved Name") plus "Babbage".
        world.server.mode = "down";
        const offline = yield* run(world, makeWorkspacesWorld({ selection }), (w) => w.view);
        assert.deepStrictEqual(
          offline.accounts[0]?.workspaces.map((workspace) => workspace.name),
          ["Analytical Engine", "Babbage"],
        );
      }),
  );

  it.effect("says plainly why a create or rename failed, and clears it on the next action", () =>
    Effect.gen(function* () {
      const { world, engine, compilers } = signedInWorld();
      yield* run(world, makeWorkspacesWorld(), (workspaces) =>
        Effect.gen(function* () {
          // Grace is a member of Compilers, not its owner.
          yield* workspaces.selectAccount(grace.id);
          yield* workspaces.rename(grace.id, compilers, "Mine now");
          assert.strictEqual((yield* workspaces.view).notice, notices.notAllowed);
          assert.strictEqual(
            (yield* workspaces.view).accounts[0]?.workspaces[0]?.name,
            "Compilers",
          );

          // The server refuses a name the window let through.
          yield* workspaces.selectAccount(ada.id);
          yield* workspaces.create(ada.id, "");
          assert.strictEqual((yield* workspaces.view).notice, notices.invalidName);

          world.server.mode = "down";
          yield* workspaces.create(ada.id, "Babbage");
          assert.strictEqual((yield* workspaces.view).notice, notices.unreachable);
          world.server.mode = "unavailable";
          yield* workspaces.rename(ada.id, engine, "Babbage");
          assert.strictEqual((yield* workspaces.view).notice, notices.unreachable);
          world.server.mode = "up";

          yield* workspaces.select(ada.id, engine);
          assert.isNull((yield* workspaces.view).notice);
        }),
      );
    }),
  );

  it.effect("a workspace that is gone says so, and reloads that account's list", () =>
    Effect.gen(function* () {
      const { world, graceToken, compilers } = signedInWorld();
      const view = yield* run(world, makeWorkspacesWorld(), (workspaces) =>
        Effect.gen(function* () {
          yield* workspaces.selectAccount(grace.id);
          // Grace was removed from Compilers on the server.
          world.server.workspaces[1]?.roles.delete(grace.id);
          const loadsBefore = workspaceBearers(world).length;
          yield* workspaces.rename(grace.id, compilers, "Compilers 2");
          assert.strictEqual(workspaceBearers(world).length, loadsBefore + 1);
          assert.strictEqual(workspaceBearers(world).at(-1), `Bearer ${graceToken}`);
          return yield* workspaces.view;
        }),
      );
      assert.strictEqual(view.notice, notices.gone);
      assert.deepStrictEqual(view.accounts[0], {
        accountId: grace.id,
        status: "loaded",
        workspaces: [],
      });
    }),
  );

  it.effect("a rename answered by a 404 page that is not our server's keeps the workspace", () =>
    Effect.gen(function* () {
      const { world, compilers } = signedInWorld();
      const view = yield* run(world, makeWorkspacesWorld(), (workspaces) =>
        Effect.gen(function* () {
          yield* workspaces.selectAccount(grace.id);
          // A proxy in front of the server answers the rename with its own page.
          const answering = world.server.answer;
          world.server.answer = async (input, init) =>
            init?.method === "PATCH"
              ? new Response("<h1>Not Found</h1>", {
                  status: 404,
                  headers: { "content-type": "text/html" },
                })
              : answering(input, init);
          yield* workspaces.rename(grace.id, compilers, "Compilers 2");
          return yield* workspaces.view;
        }),
      );
      assert.strictEqual(view.notice, notices.unreachable);
      assert.deepStrictEqual(view.accounts[0]?.workspaces, [
        { id: compilers, name: "Compilers", role: "member" },
      ]);
    }),
  );

  it.effect("a 401 asks to sign in again, and Accounts then signs the account out", () =>
    Effect.gen(function* () {
      const { world, adaToken } = signedInWorld();
      yield* run(world, makeWorkspacesWorld(), (workspaces) =>
        Effect.gen(function* () {
          world.server.sessions.delete(adaToken);
          yield* workspaces.create(ada.id, "Babbage");
          const refused = yield* workspaces.view;
          assert.strictEqual(refused.notice, notices.signInAgain);
          assert.strictEqual(refused.accounts[0]?.status, "unreachable");
          assert.strictEqual(refused.accounts[0]?.workspaces.length, 1);
          yield* waitForView((view) => view.accounts[0]?.status === "signed-out");
          assert.deepStrictEqual(
            (yield* workspaces.view).accounts.map((account) => account.accountId),
            [grace.id],
          );
        }),
      );
    }),
  );

  it.effect(
    "a rename answered 404 after the token was replaced reloads nothing with the old one",
    () =>
      Effect.gen(function* () {
        const { world, graceToken, compilers } = signedInWorld();
        yield* run(world, makeWorkspacesWorld(), (workspaces, accounts) =>
          Effect.gen(function* () {
            yield* workspaces.selectAccount(grace.id);
            // Grace was removed from Compilers on the server.
            world.server.workspaces[1]?.roles.delete(grace.id);
            const answer = holdAnswer(world, "PATCH");
            const renaming = yield* Effect.forkChild(
              workspaces.rename(grace.id, compilers, "Compilers 2"),
            );
            yield* waitForWorkspaces(() => answer.held() === 1);

            // Grace signs in again meanwhile, with a new token, whose list loads.
            yield* signIn(world, accounts, grace);
            const newToken = newestToken(world, grace);
            assert.notStrictEqual(newToken, graceToken);
            yield* waitForWorkspaces(
              (view) => workspaceBearers(world).includes(`Bearer ${newToken}`) && noneLoading(view),
            );
            const loadsBefore = workspaceBearers(world).length;

            answer.release();
            yield* Fiber.join(renaming);
            yield* letBackgroundWorkRun;
            const view = yield* workspaces.view;
            assert.strictEqual(view.notice, notices.gone);
            // Nothing was sent with the token Accounts has forgotten.
            assert.notInclude(workspaceBearers(world).slice(loadsBefore), `Bearer ${graceToken}`);
            assert.deepStrictEqual(view.accounts[0], {
              accountId: grace.id,
              status: "loaded",
              workspaces: [],
            });
          }),
        );
      }),
  );

  it.effect("a create answered after the account signed out is not shown or remembered", () =>
    Effect.gen(function* () {
      const { world, compilers } = signedInWorld();
      const workspacesWorld = makeWorkspacesWorld();
      const view = yield* run(world, workspacesWorld, (workspaces, accounts) =>
        Effect.gen(function* () {
          const answer = holdAnswer(world, "POST");
          const creating = yield* Effect.forkChild(workspaces.create(ada.id, "Babbage"));
          yield* waitForWorkspaces(() => answer.held() === 1);
          yield* accounts.signOut(ada.id);
          answer.release();
          yield* Fiber.join(creating);
          yield* letBackgroundWorkRun;
          return yield* workspaces.view;
        }),
      );
      assert.deepStrictEqual(
        view.accounts.map((account) => account.accountId),
        [grace.id],
      );
      assert.deepStrictEqual(view.selected, { accountId: grace.id, workspaceId: compilers });
      assert.strictEqual(workspacesWorld.selection.writes, 0);
    }),
  );

  it.effect("a create answered after the token was replaced shows once the list loads again", () =>
    Effect.gen(function* () {
      // The server creates the workspace either before the new token's load
      // is answered, so that load sees it, or only after.
      for (const order of ["created before the new load", "created after the new load"]) {
        const { world, adaToken } = signedInWorld();
        const workspacesWorld = makeWorkspacesWorld();
        const view = yield* run(world, workspacesWorld, (workspaces, accounts) =>
          Effect.gen(function* () {
            const answer =
              order === "created before the new load"
                ? holdAnswer(world, "POST")
                : holdRequests(world, "/api/workspaces", { count: 1, token: adaToken });
            const creating = yield* Effect.forkChild(workspaces.create(ada.id, "Babbage"));
            yield* waitForWorkspaces(() => answer.held() === 1);

            // Ada signs in again meanwhile, and the new token's list loads.
            yield* signIn(world, accounts, ada);
            const newToken = newestToken(world, ada);
            yield* waitForWorkspaces(
              (current) =>
                workspaceBearers(world).includes(`Bearer ${newToken}`) && noneLoading(current),
            );
            const loadsBefore = workspaceBearers(world).length;

            if (order === "created after the new load") {
              // The server accepted the old token before the new sign-in
              // ended its session, and creates the workspace only now.
              world.server.sessions.set(adaToken, ada);
            }
            answer.release();
            yield* Fiber.join(creating);
            yield* letBackgroundWorkRun;
            // Nothing was sent with the token Accounts has forgotten.
            assert.notInclude(
              workspaceBearers(world).slice(loadsBefore),
              `Bearer ${adaToken}`,
              order,
            );
            return yield* workspaces.view;
          }),
        );
        assert.deepStrictEqual(
          view.accounts[0]?.workspaces.map((workspace) => workspace.name),
          ["Analytical Engine", "Babbage"],
          order,
        );
        assert.isNull(view.notice, order);
        // The answer came for a token the account no longer holds, so it is
        // not taken as the person's choice.
        assert.strictEqual(workspacesWorld.selection.writes, 0, order);
      }
    }),
  );

  it.effect("sends nothing for an account that is not signed in", () =>
    Effect.gen(function* () {
      const { world, adaToken } = signedInWorld();
      world.server.sessions.delete(adaToken);
      const view = yield* run(world, makeWorkspacesWorld(), (workspaces) =>
        Effect.gen(function* () {
          yield* workspaces.create(ada.id, "Babbage");
          yield* workspaces.create("someoneElse", "Babbage");
          return yield* workspaces.view;
        }),
      );
      assert.strictEqual(view.notice, notices.signInAgain);
      assert.deepStrictEqual(workspaceBearers(world, "POST"), []);
    }),
  );
});

describe("The selection", () => {
  it.effect("is remembered across a restart, and waits for its account's list at start-up", () =>
    Effect.gen(function* () {
      const { world, adaToken, graceToken, compilers } = signedInWorld();
      const selection = makeSelectionFile();
      yield* run(world, makeWorkspacesWorld({ selection }), (workspaces) =>
        workspaces.select(grace.id, compilers),
      );
      assert.strictEqual(selection.writes, 1);

      // The next run: Grace's check is slow, Ada's list arrives first.
      const graceCheck = holdRequests(world, "/api/me", { count: 1, token: graceToken });
      const adaLoadsBefore = workspaceBearers(world).filter(
        (bearer) => bearer === `Bearer ${adaToken}`,
      ).length;
      const view = yield* Effect.gen(function* () {
        yield* waitForView(() => graceCheck.held() === 1);
        yield* waitForWorkspaces(
          () =>
            workspaceBearers(world).filter((bearer) => bearer === `Bearer ${adaToken}`).length >
            adaLoadsBefore,
        );
        // Not Ada's workspace first: the remembered active account (Grace) is still loading.
        const whileLoading = yield* (yield* Workspaces).view;
        assert.strictEqual(whileLoading.activeAccountId, grace.id);
        assert.isNull(whileLoading.selected);
        graceCheck.release();
        return yield* waitForWorkspaces(
          (current) => current.activeAccountId === grace.id && noneLoading(current),
        );
      }).pipe(Effect.provide(workspacesLayer(world, makeWorkspacesWorld({ selection }))));
      assert.deepStrictEqual(view.selected, { accountId: grace.id, workspaceId: compilers });
      assert.strictEqual(selection.writes, 1);
    }),
  );

  it.effect("falls back within the active account without writing the file", () =>
    Effect.gen(function* () {
      const { world, engine, compilers } = signedInWorld();
      // Legacy v1 selection pointing to a removed workspace under Grace stays on Grace.
      const remembered = JSON.stringify({
        version: 1,
        selected: { accountId: grace.id, workspaceId: "00000000-0000-4000-8000-000000000099" },
      });
      const selection = makeSelectionFile(remembered);
      const view = yield* run(world, makeWorkspacesWorld({ selection }), (w) => w.view);
      assert.strictEqual(view.activeAccountId, grace.id);
      assert.deepStrictEqual(view.selected, { accountId: grace.id, workspaceId: compilers });
      assert.strictEqual(selection.writes, 0);
      assert.strictEqual(selection.contents, remembered);

      // When the remembered account itself is gone, falls back to the first remaining account.
      const goneAccount = JSON.stringify({
        version: 2,
        activeAccountId: "signed-out-account",
        workspaceByAccount: {},
      });
      const selection2 = makeSelectionFile(goneAccount);
      const view2 = yield* run(
        world,
        makeWorkspacesWorld({ selection: selection2 }),
        (w) => w.view,
      );
      assert.strictEqual(view2.activeAccountId, ada.id);
      assert.deepStrictEqual(view2.selected, { accountId: ada.id, workspaceId: engine });
      assert.strictEqual(selection2.writes, 0);
    }),
  );

  it.effect(
    "remembers each account's selected workspace independently when switching accounts",
    () =>
      Effect.gen(function* () {
        const world = makeWorld();
        const adaToken = world.server.addSession(ada);
        const graceToken = world.server.addSession(grace);
        world.file.contents = JSON.stringify({
          version: 1,
          accounts: [
            { ...ada, encryptedToken: sealForTest(adaToken) },
            { ...grace, encryptedToken: sealForTest(graceToken) },
          ],
        });
        const triad = world.server.addWorkspace("Triad Labs", [
          [ada, "owner"],
          [grace, "member"],
        ]);
        const alloy = world.server.addWorkspace("Alloy Partners", [
          [ada, "member"],
          [grace, "owner"],
        ]);
        const selection = makeSelectionFile();

        yield* run(world, makeWorkspacesWorld({ selection }), (workspaces) =>
          Effect.gen(function* () {
            // Ada picks Alloy Partners; Grace picks Triad Labs.
            yield* workspaces.select(ada.id, alloy);
            yield* workspaces.selectAccount(grace.id);
            assert.strictEqual((yield* workspaces.view).activeAccountId, grace.id);
            assert.deepStrictEqual((yield* workspaces.view).selected, {
              accountId: grace.id,
              workspaceId: triad,
            });
            yield* workspaces.select(grace.id, triad);

            // Switching back to Ada restores Ada's Alloy Partners.
            yield* workspaces.selectAccount(ada.id);
            const adaAgain = yield* workspaces.view;
            assert.strictEqual(adaAgain.activeAccountId, ada.id);
            assert.deepStrictEqual(adaAgain.selected, { accountId: ada.id, workspaceId: alloy });
            assert.deepStrictEqual(
              adaAgain.accounts.map((account) => account.accountId),
              [ada.id],
            );
            assert.deepStrictEqual(
              adaAgain.accounts[0]?.workspaces.map((ws) => ws.id),
              [triad, alloy],
            );

            // Switching back to Grace restores Grace's Triad Labs.
            yield* workspaces.selectAccount(grace.id);
            const graceAgain = yield* workspaces.view;
            assert.strictEqual(graceAgain.activeAccountId, grace.id);
            assert.deepStrictEqual(graceAgain.selected, {
              accountId: grace.id,
              workspaceId: triad,
            });
          }),
        );

        // Restart restores Grace's Triad Labs and still remembers Ada's Alloy Partners.
        yield* run(world, makeWorkspacesWorld({ selection }), (workspaces) =>
          Effect.gen(function* () {
            assert.deepStrictEqual((yield* workspaces.view).selected, {
              accountId: grace.id,
              workspaceId: triad,
            });
            yield* workspaces.selectAccount(ada.id);
            assert.deepStrictEqual((yield* workspaces.view).selected, {
              accountId: ada.id,
              workspaceId: alloy,
            });
          }),
        );
      }),
  );

  it.effect("activates a newly added or re-signed account cleanly after startup", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const adaToken = world.server.addSession(ada);
      // Grace's saved token belonged to someone else -> signed-out on startup,
      // and re-signing replaces that token via an intermediate `checking` publish.
      const staleToken = world.server.addSession(ada);
      world.file.contents = JSON.stringify({
        version: 1,
        accounts: [
          { ...ada, encryptedToken: sealForTest(adaToken) },
          { ...grace, encryptedToken: sealForTest(staleToken) },
        ],
      });
      const engine = world.server.addWorkspace("Analytical Engine", [[ada, "owner"]]);
      const compilers = world.server.addWorkspace("Compilers", [[grace, "owner"]]);

      yield* run(world, makeWorkspacesWorld(), (workspaces, accounts) =>
        Effect.gen(function* () {
          assert.deepStrictEqual((yield* workspaces.view).selected, {
            accountId: ada.id,
            workspaceId: engine,
          });
          yield* signIn(world, accounts, grace);
          const switched = yield* waitForWorkspaces(
            (current) => current.activeAccountId === grace.id && noneLoading(current),
          );
          assert.deepStrictEqual(switched.selected, {
            accountId: grace.id,
            workspaceId: compilers,
          });
          assert.deepStrictEqual(
            switched.accounts.map((account) => account.accountId),
            [grace.id],
          );
        }),
      );
    }),
  );

  it.effect("a server outage at start-up does not overwrite the remembered choice", () =>
    Effect.gen(function* () {
      const { world, compilers } = signedInWorld();
      failWorkspaceRoutes(world, 503);
      const remembered = JSON.stringify({
        version: 1,
        selected: { accountId: grace.id, workspaceId: compilers },
      });
      const selection = makeSelectionFile(remembered);
      const view = yield* run(world, makeWorkspacesWorld({ selection }), (w) => w.view);
      assert.isNull(view.selected);
      assert.strictEqual(selection.contents, remembered);
    }),
  );

  it.effect("selecting a pair that is not in the lists changes nothing", () =>
    Effect.gen(function* () {
      const { world, engine, compilers } = signedInWorld();
      const selection = makeSelectionFile();
      const view = yield* run(world, makeWorkspacesWorld({ selection }), (workspaces) =>
        Effect.gen(function* () {
          // Compilers is Grace's, not Ada's.
          yield* workspaces.select(ada.id, compilers);
          yield* workspaces.select(grace.id, "00000000-0000-4000-8000-000000000099");
          return yield* workspaces.view;
        }),
      );
      assert.deepStrictEqual(view.selected, { accountId: ada.id, workspaceId: engine });
      assert.strictEqual(selection.writes, 0);
    }),
  );

  it.effect(
    "an unreadable file remembers nothing, and a failed write still holds for the run",
    () =>
      Effect.gen(function* () {
        for (const contents of ["not json", '{"version":2}', '{"version":1,"selected":{}}']) {
          const { world, engine, compilers } = signedInWorld();
          const selection = makeSelectionFile(contents);
          selection.failWrite = true;
          const view = yield* run(world, makeWorkspacesWorld({ selection }), (workspaces) =>
            Effect.gen(function* () {
              assert.deepStrictEqual((yield* workspaces.view).selected, {
                accountId: ada.id,
                workspaceId: engine,
              });
              yield* workspaces.select(grace.id, compilers);
              return yield* workspaces.view;
            }),
          );
          assert.deepStrictEqual(view.selected, { accountId: grace.id, workspaceId: compilers });
          assert.isNull(view.notice);
        }
        // A file that cannot be read at all.
        const { world, engine } = signedInWorld();
        const selection = makeSelectionFile();
        selection.failRead = true;
        const view = yield* run(world, makeWorkspacesWorld({ selection }), (w) => w.view);
        assert.deepStrictEqual(view.selected, { accountId: ada.id, workspaceId: engine });
      }),
  );
});

const checkCount = (world: TestWorld) =>
  world.server.requests.filter((request) => request.path === "/api/me").length;

describe("Refresh", () => {
  it.effect("a list whose first load got a 401 offers Try again once the token is confirmed", () =>
    Effect.gen(function* () {
      const { world, adaToken, engine } = signedInWorld();
      // The workspace routes refuse Ada's token from the start; /api/me
      // accepts it.
      const failing = failWorkspaceRoutes(world, 401, [adaToken]);
      yield* Effect.gen(function* () {
        const workspaces = yield* Workspaces;
        // The start-up checks, then the checks the 401 asked for.
        yield* waitForView(
          (view) =>
            checkCount(world) >= 4 &&
            view.accounts.every((account) => account.status === "signed-in"),
        );
        yield* letBackgroundWorkRun;
        // Not stuck on loading: the window offers "Try again".
        assert.deepStrictEqual((yield* workspaces.view).accounts[0], {
          accountId: ada.id,
          status: "unreachable",
          workspaces: [],
        });

        failing.on = false;
        yield* workspaces.refresh;
        assert.deepStrictEqual((yield* workspaces.view).accounts[0], {
          accountId: ada.id,
          status: "loaded",
          workspaces: [{ id: engine, name: "Analytical Engine", role: "owner" }],
        });
      }).pipe(Effect.provide(workspacesLayer(world, makeWorkspacesWorld())));
    }),
  );

  it.effect("loads every signed-in account's list again, each with its own token", () =>
    Effect.gen(function* () {
      const { world, adaToken, graceToken } = signedInWorld();
      yield* run(world, makeWorkspacesWorld(), (workspaces) =>
        Effect.gen(function* () {
          const before = workspaceBearers(world).length;
          const checksBefore = checkCount(world);
          world.server.addWorkspace("Notes", [[ada, "member"]]);
          yield* workspaces.refresh;
          // Both accounts were confirmed, so neither was checked again.
          assert.strictEqual(checkCount(world), checksBefore);
          assert.sameMembers(workspaceBearers(world).slice(before), [
            `Bearer ${adaToken}`,
            `Bearer ${graceToken}`,
          ]);
          assert.deepStrictEqual(
            (yield* workspaces.view).accounts[0]?.workspaces.map((workspace) => workspace.name),
            ["Analytical Engine", "Notes"],
          );
        }),
      );
    }),
  );

  it.effect("checks an account the server has not confirmed, then loads, before it returns", () =>
    Effect.gen(function* () {
      const { world, engine } = signedInWorld();
      world.server.mode = "down";
      yield* run(world, makeWorkspacesWorld(), (workspaces, accounts) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(
            (yield* workspaces.view).accounts.map((account) => account.status),
            ["unconfirmed"],
          );
          world.server.mode = "up";
          const checksBefore = checkCount(world);
          yield* workspaces.refresh;
          assert.strictEqual(checkCount(world), checksBefore + 2);
          assert.deepStrictEqual(
            (yield* accounts.view).accounts.map((account) => account.status),
            ["signed-in", "signed-in"],
          );
          const view = yield* workspaces.view;
          assert.deepStrictEqual(
            view.accounts.map((account) => account.status),
            ["loaded"],
          );
          assert.deepStrictEqual(view.accounts[0]?.workspaces, [
            { id: engine, name: "Analytical Engine", role: "owner" },
          ]);
          yield* workspaces.selectAccount(grace.id);
          assert.deepStrictEqual(
            (yield* workspaces.view).accounts.map((account) => account.status),
            ["loaded"],
          );
        }),
      );
    }),
  );
});

describe("Delete workspace", () => {
  it.effect(
    "deletes a workspace for its owner or admin, moves selection, and sends bearer + JSON header",
    () =>
      Effect.gen(function* () {
        const { world, adaToken, engine } = signedInWorld();
        const second = world.server.addWorkspace("Difference Engine", [[ada, "admin"]]);
        const view = yield* run(world, makeWorkspacesWorld(), (workspaces) =>
          Effect.gen(function* () {
            yield* workspaces.delete(ada.id, engine);
            const afterOwner = yield* workspaces.view;
            assert.deepStrictEqual(afterOwner.accounts[0]?.workspaces, [
              { id: second, name: "Difference Engine", role: "admin" },
            ]);
            assert.deepStrictEqual(afterOwner.selected, { accountId: ada.id, workspaceId: second });
            assert.isNull(afterOwner.notice);

            yield* workspaces.delete(ada.id, second);
            return yield* workspaces.view;
          }),
        );
        assert.deepStrictEqual(view.accounts[0]?.workspaces, []);
        assert.isNull(view.notice);
        const deletes = world.server.requests.filter((r) => r.method === "DELETE");
        assert.deepStrictEqual(
          deletes.map((r) => r.path),
          [`/api/workspaces/${engine}`, `/api/workspaces/${second}`],
        );
        for (const req of deletes) {
          assert.strictEqual(req.headers["authorization"], `Bearer ${adaToken}`);
          assert.strictEqual(req.headers["content-type"], "application/json");
        }
      }),
  );

  it.effect("reports clear notices on 403, 404, 401, 400, and server unreachable", () =>
    Effect.gen(function* () {
      const { world, graceToken, engine, compilers } = signedInWorld();
      yield* run(world, makeWorkspacesWorld(), (workspaces) =>
        Effect.gen(function* () {
          // Grace is a member of Compilers -> 403 -> deleteNotAllowed, workspace stays.
          yield* workspaces.selectAccount(grace.id);
          yield* workspaces.delete(grace.id, compilers);
          assert.strictEqual((yield* workspaces.view).notice, notices.deleteNotAllowed);
          assert.strictEqual((yield* workspaces.view).accounts[0]?.workspaces.length, 1);

          // Server down / 503 -> notices.unreachable.
          yield* workspaces.selectAccount(ada.id);
          world.server.mode = "down";
          yield* workspaces.delete(ada.id, engine);
          assert.strictEqual((yield* workspaces.view).notice, notices.unreachable);
          world.server.mode = "unavailable";
          yield* workspaces.delete(ada.id, engine);
          assert.strictEqual((yield* workspaces.view).notice, notices.unreachable);
          world.server.mode = "up";

          // 400 InvalidWorkspaceRequest -> notices.unreachable (never invalidName).
          const answering = world.server.answer;
          world.server.answer = async (input, init) =>
            init?.method === "DELETE"
              ? new Response(JSON.stringify({ _tag: "InvalidWorkspaceRequest", message: "Bad." }), {
                  status: 400,
                  headers: { "content-type": "application/json" },
                })
              : answering(input, init);
          yield* workspaces.delete(ada.id, engine);
          assert.strictEqual((yield* workspaces.view).notice, notices.unreachable);
          world.server.answer = answering;

          // 404 WorkspaceNotFound -> notices.gone and reloads/removes workspace.
          yield* workspaces.selectAccount(grace.id);
          world.server.workspaces
            .find((candidate) => candidate.id === compilers)
            ?.roles.delete(grace.id);
          const loadsBefore = workspaceBearers(world).length;
          yield* workspaces.delete(grace.id, compilers);
          assert.strictEqual((yield* workspaces.view).notice, notices.gone);
          assert.strictEqual(workspaceBearers(world).length, loadsBefore + 1);
          assert.strictEqual(workspaceBearers(world).at(-1), `Bearer ${graceToken}`);
          assert.deepStrictEqual((yield* workspaces.view).accounts[0]?.workspaces, []);

          // 401 NotSignedIn -> notices.signInAgain and asks Accounts to recheck.
          yield* workspaces.selectAccount(ada.id);
          const checksBefore = checkCount(world);
          world.server.answer = async (input, init) =>
            init?.method === "DELETE"
              ? new Response(JSON.stringify({ _tag: "NotSignedIn", message: "No." }), {
                  status: 401,
                  headers: { "content-type": "application/json" },
                })
              : answering(input, init);
          yield* workspaces.delete(ada.id, engine);
          assert.strictEqual((yield* workspaces.view).notice, notices.signInAgain);
          yield* waitForView(() => checkCount(world) > checksBefore);
          world.server.answer = answering;
        }),
      );
    }),
  );

  it.effect("sends no HTTP request for an unknown or unsigned-in account", () =>
    Effect.gen(function* () {
      const { world, engine } = signedInWorld();
      yield* run(world, makeWorkspacesWorld(), (workspaces) =>
        Effect.gen(function* () {
          const requestsBefore = world.server.requests.length;
          yield* workspaces.delete("unknown-account", engine);
          assert.strictEqual(world.server.requests.length, requestsBefore);
        }),
      );
    }),
  );

  it.effect(
    "ignores a stale DELETE answer if the account signs out or replaces its token in flight",
    () =>
      Effect.gen(function* () {
        const { world, engine } = signedInWorld();
        const held = holdAnswer(world, "DELETE");
        yield* run(world, makeWorkspacesWorld(), (workspaces, accounts) =>
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(workspaces.delete(ada.id, engine));
            yield* waitForView(() => held.held() === 1);
            yield* accounts.signOut(ada.id);
            held.release();
            yield* Fiber.join(fiber);
            yield* letBackgroundWorkRun;
            const view = yield* workspaces.view;
            assert.isFalse(view.accounts.some((account) => account.accountId === ada.id));
          }),
        );

        // Token replacement while DELETE is in flight: stale failure must not clobber the new session.
        const replaced = signedInWorld();
        const heldReplace = holdAnswer(replaced.world, "DELETE");
        yield* run(replaced.world, makeWorkspacesWorld(), (workspaces, accounts) =>
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(workspaces.delete(ada.id, replaced.engine));
            yield* waitForView(() => heldReplace.held() === 1);
            // Re-sign in Ada with a fresh session token while the old DELETE is held.
            yield* signIn(replaced.world, accounts, ada);
            assert.notStrictEqual(newestToken(replaced.world, ada), replaced.adaToken);
            heldReplace.release();
            yield* Fiber.join(fiber);
            yield* letBackgroundWorkRun;
            const view = yield* workspaces.view;
            assert.isNull(view.notice);
            assert.strictEqual(
              view.accounts.find((account) => account.accountId === ada.id)?.status,
              "loaded",
            );
          }),
        );
      }),
  );
});
