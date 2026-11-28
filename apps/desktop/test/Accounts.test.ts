import { assert, describe, it } from "@effect/vitest";
import { Duration, Effect, Fiber, Layer, Random } from "effect";
import { TestClock } from "effect/testing";
import { Accounts, afterFailedExchange, notices } from "../src/main/accounts/Accounts.ts";
import {
  firstRecheckPause,
  longestRecheckPause,
  recheckPause,
} from "../src/main/accounts/accountChecks.ts";
import { type ServerChoice, serverAddressFor } from "../src/main/accounts/serverAddress.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import { ServerUnreachable, SignInCodeRejected } from "../src/main/ServerApi.ts";
import {
  accountsLayer,
  ada,
  contentsOf,
  grace,
  holdRequests,
  makeMemoryFile,
  makeWorld,
  type MemoryFile,
  requestUrl,
  sealForTest,
  settle,
  type TestUser,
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
    return contentsOf(world.server.issueCode(lastOpened(world), user));
  });

/** Runs `release` and waits until the window has been sent a new view since. */
const releaseAndWaitForPublish = (world: TestWorld, release: () => void) =>
  Effect.gen(function* () {
    const published = world.listener.length;
    release();
    yield* waitForView(() => world.listener.length > published);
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

            yield* accounts.completeSignIn(
              contentsOf(world.server.issueCode(opened.toString(), ada)),
            );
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
          yield* accounts.completeSignIn({
            identifier: "someIdentifier000000000000000000",
            state: "other-state",
          });
          const refused = yield* accounts.view;
          assert.strictEqual(refused.notice, notices.otherAttempt);
          assert.strictEqual(refused.signIn, "waiting");
          // Nothing was sent to the server.
          assert.isFalse(world.server.requests.some((r) => r.path === "/api/auth/electron/token"));

          yield* accounts.completeSignIn(
            contentsOf(world.server.issueCode(lastOpened(world), ada)),
          );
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
          .completeSignIn({ identifier: "someIdentifier000000000000000000", state: "state" })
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

  it.effect("says why there is no server when the address given was not valid", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const problem = "ZEKE_SERVER_URL must be an origin. Zeke is not talking to any server.";
      const { atStart, afterSignIn } = yield* run(
        world,
        (accounts) =>
          Effect.gen(function* () {
            const first = yield* accounts.view;
            yield* accounts.startSignIn;
            return { atStart: first, afterSignIn: yield* accounts.view };
          }),
        { serverAddress: undefined, serverProblem: problem },
      );
      assert.strictEqual(atStart.server, "none");
      assert.strictEqual(atStart.notice, problem);
      assert.strictEqual(afterSignIn.notice, problem);
      assert.deepStrictEqual(world.browser.opened, []);
      assert.deepStrictEqual(world.server.requests, []);
    }),
  );

  it.effect("a sign-in whose time ran out during a failed exchange stops waiting at once", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const exchange = holdRequests(world, "/api/auth/electron/token");
      const afterExchange = yield* run(
        world,
        (accounts) =>
          Effect.gen(function* () {
            const code = yield* signInAs(world, accounts, ada);
            const finishing = yield* Effect.forkChild(accounts.completeSignIn(code));
            yield* waitForView(() => exchange.held() === 1);
            // The lifetime passes during the exchange. The expiry timer now
            // waits for the exchange to finish.
            yield* TestClock.adjust("10 seconds");
            const published = world.listener.length;
            // A network failure, which could otherwise be retried.
            exchange.release("fail");
            yield* Fiber.join(finishing);
            return world.listener.slice(published);
          }),
        { lifetime: "10 seconds" },
      );
      // The first view after the exchange is already the expired one: the
      // exchange read the clock again, rather than going back to waiting
      // until the timer cleared it.
      assert.strictEqual(afterExchange[0]?.signIn, "idle");
      assert.strictEqual(afterExchange[0]?.notice, notices.expired);
    }),
  );

  it.effect("a timed-out exchange asks to start again, since the code may be spent", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const exchange = holdRequests(world, "/api/auth/electron/token");
      const view = yield* run(world, (accounts) =>
        Effect.gen(function* () {
          const code = yield* signInAs(world, accounts, ada);
          const finishing = yield* Effect.forkChild(accounts.completeSignIn(code));
          yield* waitForView(() => exchange.held() === 1);
          yield* TestClock.adjust("15 seconds");
          yield* Fiber.join(finishing);
          return yield* accounts.view;
        }),
      );
      assert.strictEqual(view.signIn, "idle");
      assert.strictEqual(view.notice, notices.unfinished);
    }),
  );

  it.effect("a replacing sign-in that cannot be saved still ends the old session", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const view = yield* run(world, (accounts) =>
        Effect.gen(function* () {
          yield* accounts.completeSignIn(yield* signInAs(world, accounts, ada));
          world.file.failWrite = true;
          yield* accounts.completeSignIn(yield* signInAs(world, accounts, ada));
          yield* waitForView(() => !world.server.sessions.has("session-token-1"));
          return yield* accounts.view;
        }),
      );
      assert.strictEqual(view.notice, notices.notSaved);
      assert.deepStrictEqual(view.accounts, [{ ...ada, status: "signed-in" }]);
      assert.deepStrictEqual([...world.server.sessions.keys()], ["session-token-2"]);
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
      // Never released.
      holdRequests(world, "/api/me");
      const view = yield* Effect.gen(function* () {
        const accounts = yield* Accounts;
        yield* waitForView((current) => current.accounts.every((a) => a.status === "checking"));
        yield* TestClock.adjust("15 seconds");
        yield* waitForView((current) => current.accounts.every((a) => a.status !== "checking"));
        return yield* accounts.view;
      }).pipe(Effect.provide(accountsLayer(world)));
      assert.deepStrictEqual(
        view.accounts.map((account) => account.status),
        ["unreachable", "unreachable"],
      );
      assert.include(world.file.contents ?? "", sealForTest(adaToken));
    }),
  );
});

/** No randomness: every pause is exactly its middle value. */
const middleRandom: Random.Random = { nextDoubleUnsafe: () => 0.5, nextIntUnsafe: () => 0 };

/** The bearer tokens of every `GET /api/me` so far, in order. */
const checkedTokens = (world: TestWorld) =>
  world.server.requests
    .filter((request) => request.path === "/api/me")
    .map((request) => request.headers["authorization"]?.replace(/^Bearer /, ""));

/** Moves the test clock on by `millis`, letting the checks it starts answer. */
const advance = (millis: number) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(millis);
    for (let index = 0; index < 5; index += 1) yield* settle;
  });

/** `GET /api/me` with `token` fails like a network error; other requests are answered. */
const failChecksOf = (world: TestWorld, token: string) => {
  const answering = world.server.answer;
  world.server.answer = async (input, init) => {
    const bearer = new Headers(init?.headers).get("authorization");
    if (requestUrl(input).pathname === "/api/me" && bearer === `Bearer ${token}`) {
      // Recorded as the fake server records the requests it answers.
      world.server.requests.push({
        method: "GET",
        path: "/api/me",
        headers: { authorization: bearer },
        body: undefined,
      });
      throw new TypeError("fetch failed");
    }
    return answering(input, init);
  };
};

/** The pause before check again number `attempt`, in seconds. */
const pauseSeconds = (attempt: number, random = 0.5) =>
  Duration.toMillis(recheckPause(attempt, random)) / 1000;

describe("Checking unreachable accounts again by itself", () => {
  it("pauses twice as long each time, up to the longest, with up to a fifth either way", () => {
    assert.deepStrictEqual(
      [0, 1, 2, 3, 4, 5, 6, 40, 5000].map((attempt) => pauseSeconds(attempt)),
      [2, 4, 8, 16, 32, 60, 60, 60, 60],
    );
    assert.strictEqual(pauseSeconds(0, 0), 1.6);
    assert.strictEqual(pauseSeconds(5, 0.999_999), 72);
  });

  it.effect("an account unreachable at start-up signs in by itself once the server answers", () =>
    Effect.gen(function* () {
      const { world } = signedInWorld();
      world.server.mode = "down";
      yield* run(world, (accounts) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(
            (yield* accounts.view).accounts.map((account) => account.status),
            ["unreachable", "unreachable"],
          );
          world.server.mode = "up";
          yield* advance(Duration.toMillis(firstRecheckPause) - 1);
          assert.lengthOf(checkedTokens(world), 2);
          yield* advance(1);
          yield* waitForView((view) =>
            view.accounts.every((account) => account.status === "signed-in"),
          );
          // Every account is confirmed: nothing checks them again.
          yield* advance(Duration.toMillis("1 hour"));
          assert.lengthOf(checkedTokens(world), 4);
        }),
      ).pipe(Effect.provideService(Random.Random, middleRandom));
    }),
  );

  it.effect("waits longer after each failed check, up to the longest pause", () =>
    Effect.gen(function* () {
      const { world } = signedInWorld();
      world.server.mode = "unavailable";
      yield* run(world, () =>
        Effect.gen(function* () {
          const pauses = [2, 4, 8, 16, 32, 60, 60, 60];
          for (const [index, pause] of pauses.entries()) {
            yield* advance(pause * 1000 - 1);
            assert.lengthOf(checkedTokens(world), 2 + index * 2, `before pause ${index}`);
            yield* advance(1);
            yield* waitForView((view) =>
              view.accounts.every((account) => account.status === "unreachable"),
            );
            assert.lengthOf(checkedTokens(world), 4 + index * 2, `after pause ${index}`);
          }
          assert.strictEqual(pauses.at(-1), Duration.toSeconds(longestRecheckPause));
        }),
      ).pipe(Effect.provideService(Random.Random, middleRandom));
    }),
  );

  it.effect("starts again from the shortest pause when the person asks", () =>
    Effect.gen(function* () {
      const { world } = signedInWorld();
      world.server.mode = "down";
      yield* run(world, (accounts) =>
        Effect.gen(function* () {
          // Three pauses pass: the next would be 16 seconds.
          yield* advance(2000);
          yield* advance(4000);
          yield* advance(8000);
          assert.lengthOf(checkedTokens(world), 8);
          yield* accounts.checkAccounts;
          assert.lengthOf(checkedTokens(world), 10);
          yield* advance(2000);
          assert.lengthOf(checkedTokens(world), 12);
          // So does the window's focus, which checks only the unreachable.
          yield* advance(4000);
          yield* accounts.checkUnreachableAccounts;
          assert.lengthOf(checkedTokens(world), 16);
          yield* advance(2000);
          assert.lengthOf(checkedTokens(world), 18);
        }),
      ).pipe(Effect.provideService(Random.Random, middleRandom));
    }),
  );

  it.effect("runs no timer while no account is unreachable", () =>
    Effect.gen(function* () {
      const { world } = signedInWorld();
      yield* run(world, () => advance(Duration.toMillis("1 hour")));
      assert.lengthOf(checkedTokens(world), 2);
    }),
  );

  it.effect("checks again only the unreachable: never a signed-in, wrong or signed-out one", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const babbage: TestUser = {
        id: "babbageUserId000000000000000000b",
        name: "Charles",
        email: "charles@test.invalid",
      };
      const hopper: TestUser = {
        id: "hopperUserId0000000000000000000h",
        name: "Grace Hopper",
        email: "hopper@test.invalid",
      };
      // Ada's saved token answers for Babbage.
      const wrongToken = world.server.addSession(babbage);
      const graceToken = world.server.addSession(grace);
      const babbageToken = world.server.addSession(babbage);
      world.file.contents = JSON.stringify({
        version: 1,
        accounts: [
          { ...ada, encryptedToken: sealForTest(wrongToken) },
          { ...grace, encryptedToken: sealForTest(graceToken) },
          { ...babbage, encryptedToken: sealForTest(babbageToken) },
          { ...hopper, encryptedToken: null },
        ],
      });
      failChecksOf(world, graceToken);
      yield* run(world, (accounts) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(
            (yield* accounts.view).accounts.map((account) => account.status),
            ["signed-out", "unreachable", "signed-in", "signed-out"],
          );
          // A minute at a time: each pause starts when the last check answers.
          for (let minute = 0; minute < 10; minute += 1) {
            yield* advance(Duration.toMillis("1 minute"));
          }
          // An outage meanwhile: had the signed-in one been checked, it would
          // read unreachable now.
          world.server.mode = "unavailable";
          for (let minute = 0; minute < 10; minute += 1) {
            yield* advance(Duration.toMillis("1 minute"));
          }
          assert.strictEqual(
            (yield* accounts.view).accounts[2]?.status,
            "signed-in",
            "the signed-in account was not checked again",
          );
        }),
      ).pipe(Effect.provideService(Random.Random, middleRandom));
      const tokens = checkedTokens(world);
      assert.sameMembers(tokens.slice(0, 3), [wrongToken, graceToken, babbageToken]);
      assert.isAbove(tokens.length, 10);
      assert.deepStrictEqual(
        tokens.slice(3).filter((token) => token !== graceToken),
        [],
      );
    }),
  );

  it.effect("a run with no server checks nothing, though its accounts read unreachable", () =>
    Effect.gen(function* () {
      const { world } = signedInWorld();
      yield* run(
        world,
        (accounts) =>
          Effect.gen(function* () {
            yield* accounts.signOut(grace.id);
            yield* advance(Duration.toMillis("1 hour"));
          }),
        { serverAddress: undefined },
      );
      assert.lengthOf(world.server.requests, 0);
    }),
  );
});

/** The user-data folder: one accounts file per storage folder, as `index.ts` joins them. */
const makeUserData = () => {
  const files = new Map<string, MemoryFile>();
  return (choice: ServerChoice) => {
    const file = files.get(choice.storageFolder) ?? makeMemoryFile();
    files.set(choice.storageFolder, file);
    return file;
  };
};

describe("Saved accounts belong to the server that issued their tokens", () => {
  const local = serverAddressFor("development", {});
  const tunnel = serverAddressFor("development", {
    ZEKE_SERVER_URL: "https://zeke-test.trycloudflare.com",
  });

  it.effect("a run against another server neither loads nor checks them, nor drops them", () =>
    Effect.gen(function* () {
      const accountsFileFor = makeUserData();
      const localWorld = makeWorld({ file: accountsFileFor(local) });
      yield* run(localWorld, (accounts) =>
        Effect.gen(function* () {
          yield* accounts.completeSignIn(yield* signInAs(localWorld, accounts, ada));
        }),
      );
      const savedLocally = localWorld.file.contents;
      assert.include(savedLocally ?? "", ada.email);

      // The next start points at a tunnel's server.
      const tunnelWorld = makeWorld({ file: accountsFileFor(tunnel) });
      const atTunnel = yield* run(tunnelWorld, (accounts) => accounts.view, {
        serverAddress: tunnel.address,
      });
      assert.deepStrictEqual(atTunnel.accounts, []);
      assert.deepStrictEqual(tunnelWorld.server.requests, []);
      assert.strictEqual(localWorld.file.contents, savedLocally);

      // And back to the local server: Ada is still signed in there.
      const checksBefore = localWorld.server.requests.length;
      const backHome = yield* run(localWorld, (accounts) => accounts.view);
      assert.deepStrictEqual(
        backHome.accounts.map((account) => [account.email, account.status]),
        [[ada.email, "signed-in"]],
      );
      assert.isAbove(localWorld.server.requests.length, checksBefore);
    }),
  );

  it.effect("a run with no server sends no saved token anywhere", () =>
    Effect.gen(function* () {
      const { world, adaToken } = signedInWorld();
      const noServer = serverAddressFor("development", { ZEKE_SERVER_URL: "not an address" });
      const view = yield* run(
        world,
        (accounts) =>
          Effect.gen(function* () {
            yield* accounts.checkAccounts;
            yield* accounts.signOut(ada.id);
            return yield* accounts.view;
          }),
        { serverAddress: noServer.address },
      );
      assert.deepStrictEqual(world.server.requests, []);
      assert.strictEqual(view.server, "none");
      assert.notInclude(JSON.stringify(view), adaToken);
    }),
  );
});

describe("Answers that arrive late", () => {
  it.effect("an older check's profile does not overwrite a newer one", () =>
    Effect.gen(function* () {
      const { world, adaToken } = signedInWorld();
      const firstCheck = holdRequests(world, "/api/me", { count: 1 });
      const view = yield* Effect.gen(function* () {
        const accounts = yield* Accounts;
        yield* waitForView(() => firstCheck.held() === 1);
        world.server.sessions.set(adaToken, { ...ada, name: "Ada, newer" });
        yield* accounts.checkAccounts;
        // The held first check answers last, with what is now an older name.
        world.server.sessions.set(adaToken, { ...ada, name: "Ada, older" });
        yield* releaseAndWaitForPublish(world, () => firstCheck.release());
        return yield* accounts.view;
      }).pipe(Effect.provide(accountsLayer(world)));
      assert.strictEqual(view.accounts[0]?.name, "Ada, newer");
    }),
  );

  it.effect("an old token's 401 or failed check leaves a newer sign-in signed in", () =>
    Effect.gen(function* () {
      for (const how of ["answer", "fail"] as const) {
        const { world, adaToken } = signedInWorld();
        const check = holdRequests(world, "/api/me", { count: 1 });
        const view = yield* Effect.gen(function* () {
          const accounts = yield* Accounts;
          yield* waitForView(() => check.held() === 1);
          // Ada signs in again while her old token's check is out.
          yield* accounts.completeSignIn(yield* signInAs(world, accounts, ada));
          world.server.sessions.delete(adaToken);
          yield* releaseAndWaitForPublish(world, () => check.release(how));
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
      const firstCheck = holdRequests(world, "/api/me", { count: 1 });
      const view = yield* Effect.gen(function* () {
        const accounts = yield* Accounts;
        yield* waitForView(() => firstCheck.held() === 1);
        yield* accounts.checkAccounts.pipe(Effect.forkChild);
        yield* waitForView((current) => current.accounts[1]?.status === "signed-in");
        yield* waitForView((current) => current.accounts[0]?.status === "signed-in");
        yield* releaseAndWaitForPublish(world, () => firstCheck.release("fail"));
        return yield* accounts.view;
      }).pipe(Effect.provide(accountsLayer(world)));
      assert.deepStrictEqual(
        view.accounts.map((account) => account.status),
        ["signed-in", "signed-in"],
      );
    }),
  );

  it.effect("an older 401 after a newer 503 for the same token signs the account out", () =>
    Effect.gen(function* () {
      const { world, adaToken } = signedInWorld();
      const firstCheck = holdRequests(world, "/api/me", { count: 1 });
      const view = yield* Effect.gen(function* () {
        const accounts = yield* Accounts;
        yield* waitForView(() => firstCheck.held() === 1);
        world.server.mode = "unavailable";
        yield* accounts.checkAccounts;
        assert.strictEqual((yield* accounts.view).accounts[0]?.status, "unreachable");
        // The session ended; the first check's 401 arrives last.
        world.server.mode = "up";
        world.server.sessions.delete(adaToken);
        yield* releaseAndWaitForPublish(world, () => firstCheck.release());
        return yield* accounts.view;
      }).pipe(Effect.provide(accountsLayer(world)));
      assert.strictEqual(view.accounts[0]?.status, "signed-out");
      assert.notInclude(world.file.contents ?? "", sealForTest(adaToken));
    }),
  );
});

describe("Whether an account still holds a token", () => {
  it.effect("holds while it is checked again, and not after a new sign-in", () =>
    Effect.gen(function* () {
      const { world, adaToken } = signedInWorld();
      const session = { accountId: ada.id, token: adaToken };
      const [signedIn, whileChecking, afterNewSignIn] = yield* run(world, (accounts) =>
        Effect.gen(function* () {
          const atFirst = yield* accounts.holdsToken(session);
          const check = holdRequests(world, "/api/me");
          const checking = yield* Effect.forkChild(accounts.checkAccounts);
          yield* waitForView((view) => view.accounts[0]?.status === "checking");
          // Not `signed-in` now, but the token is still Ada's.
          const duringCheck = yield* accounts.holdsToken(session);
          check.release();
          yield* Fiber.join(checking);
          yield* accounts.completeSignIn(yield* signInAs(world, accounts, ada));
          return [atFirst, duringCheck, yield* accounts.holdsToken(session)] as const;
        }),
      );
      assert.isTrue(signedIn);
      assert.isTrue(whileChecking);
      assert.isFalse(afterNewSignIn);
    }),
  );

  it.effect("does not hold a token that answered for someone else, though it is kept", () =>
    Effect.gen(function* () {
      const { world, token } = wrongAccountWorld();
      const held = yield* run(world, (accounts) =>
        accounts.holdsToken({ accountId: ada.id, token }),
      );
      assert.isFalse(held);
      assert.include(world.file.contents ?? "", sealForTest(token));
    }),
  );
});

/** A world whose file holds Ada with a token the server knows as Grace's. */
const wrongAccountWorld = () => {
  const world = makeWorld();
  const token = world.server.addSession(grace);
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [{ ...ada, encryptedToken: sealForTest(token) }],
  });
  return { world, token };
};

describe("A token that answers for someone else", () => {
  it.effect("is not sent to sign-out when a new sign-in replaces it", () =>
    Effect.gen(function* () {
      const { world, token } = wrongAccountWorld();
      const view = yield* run(world, (accounts) =>
        Effect.gen(function* () {
          yield* accounts.completeSignIn(yield* signInAs(world, accounts, ada));
          // Let the session-ending work forked in the background run.
          yield* settle;
          yield* settle;
          return yield* accounts.view;
        }),
      );
      assert.deepStrictEqual(view.accounts, [{ ...ada, status: "signed-in" }]);
      assert.isFalse(
        world.server.requests.some(
          (r) =>
            r.headers["authorization"] === `Bearer ${token}` && r.path === "/api/auth/sign-out",
        ),
      );
      assert.isTrue(world.server.sessions.has(token));
    }),
  );

  it.effect("is not sent by a check that was still waiting for a free slot", () =>
    Effect.gen(function* () {
      // Four accounts fill the four check slots; the fifth, whose token is
      // Grace's, waits behind them.
      const world = makeWorld();
      const people = [1, 2, 3, 4].map((n) => ({
        id: `person${n}`,
        name: `Person ${n}`,
        email: `person${n}@test.invalid`,
      }));
      const tokens = people.map((person) => world.server.addSession(person));
      const graceToken = world.server.addSession(grace);
      world.file.contents = JSON.stringify({
        version: 1,
        accounts: [
          ...people.map((person, index) => ({
            ...person,
            encryptedToken: sealForTest(tokens[index] ?? ""),
          })),
          { ...ada, encryptedToken: sealForTest(graceToken) },
        ],
      });
      const firstFour = holdRequests(world, "/api/me", { count: 4 });
      const view = yield* Effect.gen(function* () {
        const accounts = yield* Accounts;
        yield* waitForView(() => firstFour.held() === 4);
        // A second round finds out the fifth token is someone else's.
        yield* accounts.checkAccounts;
        const published = world.listener.length;
        firstFour.release();
        // The four held checks are answered, and their answers handled; a
        // slot freed by the first of them is where the waiting check ran.
        yield* waitForView(
          () =>
            world.server.requests.filter((r) => r.path === "/api/me").length >= 9 &&
            world.listener.length >= published + 4,
        );
        return yield* accounts.view;
      }).pipe(Effect.provide(accountsLayer(world)));
      assert.strictEqual(view.accounts[4]?.status, "signed-out");
      const sentGraceToken = world.server.requests.filter(
        (r) => r.headers["authorization"] === `Bearer ${graceToken}`,
      );
      // Only the second round's check sent it; the waiting one did not.
      assert.strictEqual(sentGraceToken.length, 1);
    }),
  );

  it.effect("is not used, and is kept", () =>
    Effect.gen(function* () {
      const { world, token } = wrongAccountWorld();
      const view = yield* run(world, (accounts) => accounts.view);
      assert.deepStrictEqual(view.accounts, [{ ...ada, status: "signed-out" }]);
      // Only a 401 drops a token: the file still holds it.
      assert.include(world.file.contents ?? "", sealForTest(token));
      assert.notInclude(world.file.contents ?? "", grace.email);
    }),
  );

  it.effect("stays signed out for the run, and is never checked again", () =>
    Effect.gen(function* () {
      const { world } = wrongAccountWorld();
      const view = yield* run(world, (accounts) =>
        Effect.gen(function* () {
          world.server.mode = "unavailable";
          yield* accounts.checkAccounts;
          return yield* accounts.view;
        }),
      );
      assert.deepStrictEqual(view.accounts, [{ ...ada, status: "signed-out" }]);
      assert.strictEqual(world.server.requests.filter((r) => r.path === "/api/me").length, 1);
    }),
  );

  it.effect("is removed here only: it is never sent to the server's sign-out", () =>
    Effect.gen(function* () {
      const { world, token } = wrongAccountWorld();
      const view = yield* run(world, (accounts) =>
        accounts.signOut(ada.id).pipe(Effect.andThen(accounts.view)),
      );
      assert.deepStrictEqual(view.accounts, []);
      assert.isFalse(world.server.requests.some((r) => r.path === "/api/auth/sign-out"));
      // Grace's session is untouched.
      assert.isTrue(world.server.sessions.has(token));
    }),
  );
});

describe("Signing out", () => {
  it.effect("removes the account when a 401 drops its token while the sign-out waits", () =>
    Effect.gen(function* () {
      const { world, adaToken } = signedInWorld();
      const check = holdRequests(world, "/api/me", { count: 1 });
      const signOutRequests = holdRequests(world, "/api/auth/sign-out");
      const view = yield* Effect.gen(function* () {
        const accounts = yield* Accounts;
        yield* waitForView(() => check.held() === 1);
        const signingOut = yield* Effect.forkChild(accounts.signOut(ada.id));
        yield* waitForView(() => signOutRequests.held() === 1);
        // The session ends, and the check's 401 drops the token first.
        world.server.sessions.delete(adaToken);
        check.release();
        yield* waitForView((current) => current.accounts[0]?.status === "signed-out");
        signOutRequests.release();
        yield* Fiber.join(signingOut);
        return yield* accounts.view;
      }).pipe(Effect.provide(accountsLayer(world)));
      assert.deepStrictEqual(view.accounts, [{ ...grace, status: "signed-in" }]);
      assert.notInclude(world.file.contents ?? "", ada.email);
    }),
  );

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
          const signedIn = yield* accounts.view;
          // Not writing the file is expected here, so no problem is shown.
          assert.isNull(signedIn.notice, "after signing in");
          yield* accounts.checkAccounts;
          assert.isNull((yield* accounts.view).notice, "after a check");
          yield* accounts.signOut(ada.id);
          assert.isNull((yield* accounts.view).notice, "after signing out");
          return signedIn;
        }),
      );
      assert.isFalse(view.remembersAccounts);
      assert.deepStrictEqual(view.accounts, [{ ...ada, status: "signed-in" }]);
      assert.isUndefined(world.file.contents);
    }),
  );
});

describe("afterFailedExchange", () => {
  it.each([
    [
      "spent",
      new SignInCodeRejected({ reason: "spent-or-expired" }),
      false,
      notices.spentCode,
      false,
    ],
    ["mismatch", new SignInCodeRejected({ reason: "mismatch" }), false, notices.refusedCode, false],
    ["timeout", new ServerUnreachable({ reason: "timeout" }), false, notices.unfinished, false],
    [
      "unexpected answer",
      new ServerUnreachable({ reason: "unexpected-answer" }),
      false,
      notices.unfinished,
      false,
    ],
    ["network", new ServerUnreachable({ reason: "network" }), false, notices.unreachable, true],
    ["no server", new ServerUnreachable({ reason: "no-server" }), false, notices.unreachable, true],
    ["503", new ServerUnreachable({ reason: "unavailable" }), false, notices.unreachable, true],
    [
      "network, expired",
      new ServerUnreachable({ reason: "network" }),
      true,
      notices.expired,
      false,
    ],
    [
      "spent, expired",
      new SignInCodeRejected({ reason: "spent-or-expired" }),
      true,
      notices.spentCode,
      false,
    ],
  ] as const)("%s", (_name, error, expired, notice, keepWaiting) => {
    assert.deepStrictEqual(afterFailedExchange(error, expired), { notice, keepWaiting });
  });
});

describe("The local cache of a sign-in", () => {
  it.effect("is allowed after a 401 that read the store before the sign-in saved", () =>
    Effect.gen(function* () {
      // A cache that only records which accounts it may not build.
      const forgotten = new Set<string>();
      const cache = Layer.effect(
        Cache,
        Effect.gen(function* () {
          const disabled = yield* Cache;
          return Cache.of({
            ...disabled,
            forgetAccount: (accountId) => Effect.sync(() => forgotten.add(accountId)),
            allowAccount: (accountId) => Effect.sync(() => forgotten.delete(accountId)),
          });
        }),
      ).pipe(Layer.provide(Cache.disabled));
      const world = makeWorld({ cache });
      const oldToken = world.server.addSession(ada);
      world.file.contents = JSON.stringify({
        version: 1,
        accounts: [{ ...ada, encryptedToken: sealForTest(oldToken) }],
      });
      const check = holdRequests(world, "/api/me", { count: 1 });
      const exchange = holdRequests(world, "/api/auth/electron/token");
      yield* Effect.gen(function* () {
        const accounts = yield* Accounts;
        yield* waitForView(() => check.held() === 1);
        const signingIn = yield* Effect.forkChild(
          accounts.completeSignIn(yield* signInAs(world, accounts, ada)),
        );
        yield* waitForView(() => exchange.held() === 1);
        // The old session ends; its 401 drops the token and saves the
        // file, which the disk holds up.
        const disk = Promise.withResolvers<void>();
        let writing = false;
        world.file.beforeWrite = () => {
          writing = true;
          return disk.promise;
        };
        world.server.sessions.delete(oldToken);
        check.release();
        yield* waitForView(() => writing);
        // Meanwhile the new sign-in is answered, and waits to save.
        world.file.beforeWrite = undefined;
        exchange.release();
        yield* settle;
        yield* settle;
        disk.resolve();
        yield* Fiber.join(signingIn);
        yield* waitForView((view) => view.accounts[0]?.status === "signed-in");
        yield* settle;
      }).pipe(Effect.provide(accountsLayer(world)));
      assert.isFalse(forgotten.has(ada.id));
    }),
  );
});
