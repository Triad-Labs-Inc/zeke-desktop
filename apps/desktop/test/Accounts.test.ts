import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { Accounts, notices } from "../src/main/accounts/Accounts.ts";
import {
  accountsLayer,
  ada,
  grace,
  makeCode,
  makeMemoryFile,
  makeWorld,
  requestUrl,
  sealForTest,
  settle,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";

/** Runs `use` with `Accounts` over `world`, as one run of the app. */
const run = <A, E>(
  world: TestWorld,
  use: (accounts: Accounts["Service"]) => Effect.Effect<A, E, Accounts>,
  options: Parameters<typeof accountsLayer>[1] = {},
) =>
  Effect.gen(function* () {
    const accounts = yield* Accounts;
    // Let the check the service starts with finish first.
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    return yield* use(accounts);
  }).pipe(Effect.provide(accountsLayer(world, options)));

/**
 * Holds the requests `fetch` sends to `path` until `release` is called;
 * each then gets the fake server's answer, or fails like a network error
 * when `release("fail")` is used. Only the first `count` such requests are
 * held (all of them by default).
 */
const holdRequests = (world: TestWorld, path: string, count = Number.POSITIVE_INFINITY) => {
  const answering = world.server.fetch;
  const release = Promise.withResolvers<"answer" | "fail">();
  let held = 0;
  let released = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    if (requestUrl(input).pathname !== path || held >= count) {
      return answering(input, init);
    }
    held += 1;
    const how = await release.promise;
    released += 1;
    if (how === "fail") {
      throw new TypeError("fetch failed");
    }
    return answering(input, init);
  };
  Object.assign(world.server, { fetch });
  return {
    release: (how: "answer" | "fail" = "answer") => release.resolve(how),
    held: () => held,
    /** How many held requests have been let go. */
    released: () => released,
  };
};

/** The address the app last opened in the browser. */
const lastOpened = (world: TestWorld) => {
  const address = world.browser.opened.at(-1);
  assert.isDefined(address);
  return address ?? "";
};

/** Starts a sign-in and returns the code the page would hand back for `user`. */
const signInAs = (world: TestWorld, accounts: Accounts["Service"], user: typeof ada) =>
  Effect.gen(function* () {
    yield* accounts.startSignIn;
    return world.server.issueCode(lastOpened(world), user);
  });

describe("Sign-in through the browser", () => {
  it.effect(
    "opens the sign-in page with the plugin's values, and a returned code adds the account",
    () =>
      Effect.gen(function* () {
        const world = makeWorld();
        const view = yield* run(world, (accounts) =>
          Effect.gen(function* () {
            yield* accounts.startSignIn;
            const opened = new URL(lastOpened(world));
            assert.strictEqual(opened.origin, "http://localhost:1337");
            assert.strictEqual(opened.pathname, "/sign-in");
            assert.strictEqual(opened.searchParams.get("client_id"), "electron");
            assert.strictEqual(opened.searchParams.get("desktop_build"), "development");
            assert.match(opened.searchParams.get("code_challenge") ?? "", /^[A-Za-z0-9_-]{43}$/);
            assert.isAbove((opened.searchParams.get("state") ?? "").length, 20);
            assert.strictEqual((yield* accounts.view).signIn, "waiting");

            yield* accounts.completeSignIn(world.server.issueCode(opened.toString(), ada));
            return yield* accounts.view;
          }),
        );
        assert.strictEqual(view.signIn, "idle");
        assert.isNull(view.notice);
        assert.deepStrictEqual(view.accounts, [{ ...ada, status: "signed-in" }]);
        // The window was told, without asking.
        assert.deepStrictEqual(world.listener.at(-1)?.accounts, view.accounts);
        // The token went to the file, sealed, and not to the view.
        assert.include(world.file.contents ?? "", sealForTest("session-token-1"));
        assert.notInclude(JSON.stringify(world.listener), "session-token");
      }),
  );

  it.effect("refuses a code from another sign-in, and keeps waiting for the right one", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const view = yield* run(world, (accounts) =>
        Effect.gen(function* () {
          yield* accounts.startSignIn;
          yield* accounts.completeSignIn(
            makeCode("someIdentifier000000000000000000", "other-state"),
          );
          const refused = yield* accounts.view;
          assert.strictEqual(refused.notice, notices.otherAttempt);
          assert.strictEqual(refused.signIn, "waiting");
          // Nothing was sent to the server.
          assert.isFalse(world.server.requests.some((r) => r.path === "/api/auth/electron/token"));

          yield* accounts.completeSignIn(world.server.issueCode(lastOpened(world), ada));
          return yield* accounts.view;
        }),
      );
      assert.deepStrictEqual(view.accounts, [{ ...ada, status: "signed-in" }]);
    }),
  );

  it.effect("of two sign-ins started in a row, only the second one's code is accepted", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const view = yield* run(world, (accounts) =>
        Effect.gen(function* () {
          const firstCode = yield* signInAs(world, accounts, ada);
          const secondCode = yield* signInAs(world, accounts, ada);
          yield* accounts.completeSignIn(firstCode);
          assert.strictEqual((yield* accounts.view).notice, notices.otherAttempt);
          yield* accounts.completeSignIn(secondCode);
          return yield* accounts.view;
        }),
      );
      assert.deepStrictEqual(view.accounts, [{ ...ada, status: "signed-in" }]);
    }),
  );

  it.effect("says when no sign-in is waiting for a code", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const view = yield* run(world, (accounts) =>
        accounts
          .completeSignIn(makeCode("someIdentifier000000000000000000", "state"))
          .pipe(Effect.andThen(accounts.view)),
      );
      assert.strictEqual(view.notice, notices.notWaiting);
      assert.deepStrictEqual(view.accounts, []);
      assert.strictEqual(world.server.requests.length, 0);
    }),
  );

  it.effect("refuses a spent code, and the sign-in must start again", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const view = yield* run(world, (accounts) =>
        Effect.gen(function* () {
          const code = yield* signInAs(world, accounts, ada);
          // Someone else already used it.
          world.server.codes.clear();
          yield* accounts.completeSignIn(code);
          return yield* accounts.view;
        }),
      );
      assert.strictEqual(view.notice, notices.spentCode);
      assert.strictEqual(view.signIn, "idle");
      assert.deepStrictEqual(view.accounts, []);
    }),
  );

  it.effect("expires a sign-in nobody finishes", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const view = yield* run(world, (accounts) =>
        Effect.gen(function* () {
          const code = yield* signInAs(world, accounts, ada);
          yield* TestClock.adjust("9 minutes");
          assert.strictEqual((yield* accounts.view).signIn, "waiting");
          yield* TestClock.adjust("1 minute");
          const expired = yield* waitForView((current) => current.signIn === "idle");
          assert.strictEqual(expired.signIn, "idle");
          assert.strictEqual(expired.notice, notices.expired);
          // Its code no longer finishes anything.
          yield* accounts.completeSignIn(code);
          return yield* accounts.view;
        }),
      );
      assert.strictEqual(view.notice, notices.notWaiting);
      assert.deepStrictEqual(view.accounts, []);
    }),
  );

  it.effect("cancels a sign-in, after which its code is refused", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const view = yield* run(world, (accounts) =>
        Effect.gen(function* () {
          const code = yield* signInAs(world, accounts, ada);
          yield* accounts.cancelSignIn;
          assert.strictEqual((yield* accounts.view).signIn, "idle");
          yield* accounts.completeSignIn(code);
          return yield* accounts.view;
        }),
      );
      assert.strictEqual(view.notice, notices.notWaiting);
      assert.deepStrictEqual(view.accounts, []);
    }),
  );

  it.effect(
    "keeps waiting when the server cannot be reached, so the code can be pasted again",
    () =>
      Effect.gen(function* () {
        const world = makeWorld();
        const view = yield* run(world, (accounts) =>
          Effect.gen(function* () {
            const code = yield* signInAs(world, accounts, ada);
            world.server.mode = "down";
            yield* accounts.completeSignIn(code);
            const failed = yield* accounts.view;
            assert.strictEqual(failed.notice, notices.unreachable);
            assert.strictEqual(failed.signIn, "waiting");
            world.server.mode = "up";
            yield* accounts.completeSignIn(code);
            return yield* accounts.view;
          }),
        );
        assert.deepStrictEqual(view.accounts, [{ ...ada, status: "signed-in" }]);
      }),
  );

  it.effect("ignores the same code arriving a second time after it finished", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const view = yield* run(world, (accounts) =>
        Effect.gen(function* () {
          const code = yield* signInAs(world, accounts, ada);
          yield* accounts.completeSignIn(code);
          yield* accounts.completeSignIn(code);
          return yield* accounts.view;
        }),
      );
      assert.isNull(view.notice);
      assert.deepStrictEqual(view.accounts, [{ ...ada, status: "signed-in" }]);
    }),
  );

  it.effect("says so when the browser cannot be opened", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      world.browser.fail = true;
      const view = yield* run(world, (accounts) =>
        accounts.startSignIn.pipe(Effect.andThen(accounts.view)),
      );
      assert.strictEqual(view.notice, notices.browserNotOpened);
      assert.strictEqual(view.signIn, "idle");
    }),
  );

  it.effect("offers no sign-in when this build has no server", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const view = yield* run(
        world,
        (accounts) => accounts.startSignIn.pipe(Effect.andThen(accounts.view)),
        { serverAddress: undefined },
      );
      assert.strictEqual(view.server, "none");
      assert.strictEqual(view.notice, notices.noServer);
      assert.deepStrictEqual(world.browser.opened, []);
    }),
  );

  it.effect("a sign-in whose time runs out during a failed exchange does not keep waiting", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      // The exchange never answers; it times out after 15 seconds, past the
      // 10-second lifetime, and a timeout is a failure worth retrying.
      const exchange = holdRequests(world, "/api/auth/electron/token");
      const view = yield* run(
        world,
        (accounts) =>
          Effect.gen(function* () {
            const code = yield* signInAs(world, accounts, ada);
            const finishing = yield* Effect.forkChild(accounts.completeSignIn(code));
            yield* waitForView(() => exchange.held() === 1);
            // The expiry timer fires during the exchange, then the timeout.
            yield* TestClock.adjust("15 seconds");
            yield* Fiber.join(finishing);
            return yield* waitForView((current) => current.signIn !== "finishing");
          }),
        { lifetime: "10 seconds" },
      );
      assert.strictEqual(view.signIn, "idle");
      assert.strictEqual(view.notice, notices.expired);
    }),
  );

  it.effect("signing in again as the same person replaces the token and ends the old session", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      yield* run(world, (accounts) =>
        Effect.gen(function* () {
          yield* accounts.completeSignIn(yield* signInAs(world, accounts, ada));
          yield* accounts.completeSignIn(yield* signInAs(world, accounts, ada));
          yield* waitForView(() => !world.server.sessions.has("session-token-1"));
        }),
      );
      assert.deepStrictEqual([...world.server.sessions.keys()], ["session-token-2"]);
      assert.include(world.file.contents ?? "", sealForTest("session-token-2"));
      assert.notInclude(world.file.contents ?? "", sealForTest("session-token-1"));
    }),
  );
});

/** A world whose file already holds Ada and Grace, signed in on the server. */
const signedInWorld = () => {
  const world = makeWorld();
  const adaToken = world.server.addSession({ ...ada, name: "Ada Lovelace" });
  const graceToken = world.server.addSession(grace);
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [
      { ...ada, encryptedToken: sealForTest(adaToken) },
      { ...grace, encryptedToken: sealForTest(graceToken) },
    ],
  });
  return { world, adaToken, graceToken };
};

describe("Checking accounts with GET /api/me", () => {
  it.effect(
    "checks each account with its own token when the app starts, and updates its name",
    () =>
      Effect.gen(function* () {
        const { world, adaToken, graceToken } = signedInWorld();
        const view = yield* run(world, (accounts) => accounts.view);
        assert.deepStrictEqual(view.accounts, [
          { ...ada, name: "Ada Lovelace", status: "signed-in" },
          { ...grace, status: "signed-in" },
        ]);
        const bearers = world.server.requests
          .filter((request) => request.path === "/api/me")
          .map((request) => request.headers["authorization"]);
        assert.sameMembers(bearers, [`Bearer ${adaToken}`, `Bearer ${graceToken}`]);
      }),
  );

  it.effect("a 401 signs the account out and drops its token; the other stays", () =>
    Effect.gen(function* () {
      const { world, adaToken } = signedInWorld();
      world.server.sessions.delete(adaToken);
      const view = yield* run(world, (accounts) => accounts.view);
      assert.deepStrictEqual(
        view.accounts.map((account) => account.status),
        ["signed-out", "signed-in"],
      );
      assert.notInclude(world.file.contents ?? "", sealForTest(adaToken));
      assert.include(world.file.contents ?? "", ada.email);
    }),
  );

  it.effect("a 503 or a network failure keeps every token and shows the accounts unreachable", () =>
    Effect.gen(function* () {
      for (const mode of ["unavailable", "down"] as const) {
        const { world, adaToken, graceToken } = signedInWorld();
        world.server.mode = mode;
        const view = yield* run(world, (accounts) => accounts.view);
        assert.deepStrictEqual(
          view.accounts.map((account) => account.status),
          ["unreachable", "unreachable"],
          mode,
        );
        assert.include(world.file.contents ?? "", sealForTest(adaToken));
        assert.include(world.file.contents ?? "", sealForTest(graceToken));

        // Checking again once the server is back.
        world.server.mode = "up";
        const later = yield* run(world, (accounts) =>
          accounts.checkAccounts.pipe(Effect.andThen(accounts.view)),
        );
        assert.deepStrictEqual(
          later.accounts.map((account) => account.status),
          ["signed-in", "signed-in"],
        );
      }
    }),
  );

  it.effect("a request that never answers counts as unreachable after its timeout", () =>
    Effect.gen(function* () {
      const { world, adaToken } = signedInWorld();
      const answering = world.server.fetch;
      const hanging: typeof globalThis.fetch = (input, init) =>
        requestUrl(input).pathname === "/api/me" ? new Promise(() => {}) : answering(input, init);
      const slowWorld = { ...world, server: Object.assign(world.server, { fetch: hanging }) };
      const view = yield* Effect.gen(function* () {
        const accounts = yield* Accounts;
        yield* waitForView((current) => current.accounts.every((a) => a.status === "checking"));
        yield* TestClock.adjust("15 seconds");
        yield* waitForView((current) => current.accounts.every((a) => a.status !== "checking"));
        return yield* accounts.view;
      }).pipe(Effect.provide(accountsLayer(slowWorld)));
      assert.deepStrictEqual(
        view.accounts.map((account) => account.status),
        ["unreachable", "unreachable"],
      );
      assert.include(world.file.contents ?? "", sealForTest(adaToken));
    }),
  );
});

describe("Answers that arrive late", () => {
  it.effect("an old token's 401 or failed check leaves a newer sign-in signed in", () =>
    Effect.gen(function* () {
      for (const how of ["answer", "fail"] as const) {
        const { world, adaToken } = signedInWorld();
        const check = holdRequests(world, "/api/me", 1);
        const view = yield* Effect.gen(function* () {
          const accounts = yield* Accounts;
          yield* waitForView(() => check.held() === 1);
          // Ada signs in again while her old token's check is out.
          yield* accounts.completeSignIn(yield* signInAs(world, accounts, ada));
          world.server.sessions.delete(adaToken);
          check.release(how);
          // Let the late answer arrive and be handled.
          yield* waitForView(() => check.released() === 1);
          yield* settle;
          return yield* accounts.view;
        }).pipe(Effect.provide(accountsLayer(world)));
        assert.strictEqual(view.accounts[0]?.status, "signed-in", how);
        assert.strictEqual(view.accounts[0]?.name, ada.name, how);
      }
    }),
  );

  it.effect("of two checks of the same token, the later one's answer stands", () =>
    Effect.gen(function* () {
      const { world } = signedInWorld();
      // The check at start-up hangs, then fails; a second check answers.
      const firstCheck = holdRequests(world, "/api/me", 1);
      const view = yield* Effect.gen(function* () {
        const accounts = yield* Accounts;
        yield* waitForView(() => firstCheck.held() === 1);
        yield* accounts.checkAccounts.pipe(Effect.forkChild);
        yield* waitForView((current) => current.accounts[1]?.status === "signed-in");
        yield* waitForView((current) => current.accounts[0]?.status === "signed-in");
        firstCheck.release("fail");
        // Let the late failure arrive and be handled.
        yield* waitForView(() => firstCheck.released() === 1);
        yield* settle;
        return yield* accounts.view;
      }).pipe(Effect.provide(accountsLayer(world)));
      assert.deepStrictEqual(
        view.accounts.map((account) => account.status),
        ["signed-in", "signed-in"],
      );
    }),
  );

  it.effect("a token that answers for someone else is not used, and is kept", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const token = world.server.addSession(grace);
      world.file.contents = JSON.stringify({
        version: 1,
        accounts: [{ ...ada, encryptedToken: sealForTest(token) }],
      });
      const view = yield* run(world, (accounts) => accounts.view);
      assert.deepStrictEqual(view.accounts, [{ ...ada, status: "signed-out" }]);
      // Only a 401 drops a token: the file still holds it.
      assert.include(world.file.contents ?? "", sealForTest(token));
      assert.notInclude(world.file.contents ?? "", grace.email);
    }),
  );
});

describe("Signing out", () => {
  it.effect("a sign-in that finishes while the sign-out waits for the server is kept", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const signOutRequests = holdRequests(world, "/api/auth/sign-out");
      const view = yield* run(world, (accounts) =>
        Effect.gen(function* () {
          yield* accounts.completeSignIn(yield* signInAs(world, accounts, ada));
          const signingOut = yield* Effect.forkChild(accounts.signOut(ada.id));
          yield* waitForView(() => signOutRequests.held() === 1);
          // Ada signs in again before the server answers the sign-out.
          yield* accounts.completeSignIn(yield* signInAs(world, accounts, ada));
          signOutRequests.release();
          yield* Fiber.join(signingOut);
          return yield* accounts.view;
        }),
      );
      assert.deepStrictEqual(view.accounts, [{ ...ada, status: "signed-in" }]);
      assert.include(world.file.contents ?? "", sealForTest("session-token-2"));
      assert.isTrue(world.server.sessions.has("session-token-2"));
    }),
  );

  it.effect("of two accounts, signing one out ends its session only, and the other stays", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const view = yield* run(world, (accounts) =>
        Effect.gen(function* () {
          yield* accounts.completeSignIn(yield* signInAs(world, accounts, ada));
          yield* accounts.completeSignIn(yield* signInAs(world, accounts, grace));
          assert.strictEqual((yield* accounts.view).accounts.length, 2);
          yield* accounts.signOut(ada.id);
          yield* accounts.checkAccounts;
          return yield* accounts.view;
        }),
      );
      assert.deepStrictEqual(view.accounts, [{ ...grace, status: "signed-in" }]);
      const signOut = world.server.requests.find((r) => r.path === "/api/auth/sign-out");
      assert.strictEqual(signOut?.headers["authorization"], "Bearer session-token-1");
      assert.deepStrictEqual([...world.server.sessions.values()], [grace]);
      assert.notInclude(world.file.contents ?? "", ada.email);
    }),
  );

  it.effect("forgets the account here even when the server cannot be reached", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const view = yield* run(world, (accounts) =>
        Effect.gen(function* () {
          yield* accounts.completeSignIn(yield* signInAs(world, accounts, ada));
          world.server.mode = "down";
          yield* accounts.signOut(ada.id);
          return yield* accounts.view;
        }),
      );
      assert.deepStrictEqual(view.accounts, []);
      assert.notInclude(world.file.contents ?? "", ada.email);
    }),
  );

  it.effect("tells the window when accounts will not be remembered", () =>
    Effect.gen(function* () {
      const world = makeWorld({ file: makeMemoryFile(), available: false });
      const view = yield* run(world, (accounts) =>
        Effect.gen(function* () {
          yield* accounts.completeSignIn(yield* signInAs(world, accounts, ada));
          return yield* accounts.view;
        }),
      );
      assert.isFalse(view.remembersAccounts);
      assert.deepStrictEqual(view.accounts, [{ ...ada, status: "signed-in" }]);
      assert.isUndefined(world.file.contents);
    }),
  );
});
