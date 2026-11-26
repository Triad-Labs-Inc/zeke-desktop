import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeAccountStore } from "../src/main/accounts/AccountStore.ts";
import { makeAccounts, SignInError } from "../src/main/accounts/accounts.ts";
import type { SignInClient } from "../src/main/accounts/desktopAuthClient.ts";
import type { ServerAuth } from "../src/main/accounts/serverAuth.ts";
import { makeFakeAccountStoreIo } from "./fakeAccountStoreIo.ts";

/**
 * A fake server: each code from the browser belongs to one user, and each
 * exchange creates a new session token. `get-session` answers from the
 * sessions that are still live; `sign-out` ends one.
 */
const makeFakeServer = (codes: Record<string, { id: string; email: string; name: string }>) => {
  const liveSessions = new Map<string, { id: string; email: string; name: string }>();
  let issued = 0;

  const signInClient: SignInClient = {
    requestAuth: async () => {},
    authenticate: async ({ token: code }) => {
      const user = codes[code];
      if (user === undefined) {
        return { data: null, error: { message: "Invalid or expired token.", status: 404 } };
      }
      issued += 1;
      const token = `session-${issued}`;
      liveSessions.set(token, user);
      // Better Auth returns more user fields; decoding must keep only ours.
      return { data: { token, user: { ...user, emailVerified: true } }, error: null };
    },
  };

  const serverAuth: ServerAuth = {
    getSession: (token) =>
      Effect.sync(() => {
        const user = liveSessions.get(token);
        return user === undefined ? null : { user, session: { expiresAt: "2026-12-03T00:00:00Z" } };
      }),
    signOut: (token) =>
      Effect.sync(() => {
        liveSessions.delete(token);
      }),
  };

  return { signInClient, serverAuth, liveSessions };
};

const ada = { id: "user-ada", email: "ada@example.test", name: "Ada" };
const grace = { id: "user-grace", email: "grace@example.test", name: "Grace" };

const setUp = Effect.gen(function* () {
  const server = makeFakeServer({ "code-ada": ada, "code-ada-again": ada, "code-grace": grace });
  let changes = 0;
  const accounts = makeAccounts({
    store: yield* makeAccountStore(makeFakeAccountStoreIo().io),
    serverAuth: server.serverAuth,
    signInClient: server.signInClient,
    onAccountsChanged: () => {
      changes += 1;
    },
  });
  return { accounts, server, changeCount: () => changes };
});

describe("accounts", () => {
  it.effect("two sign-ins give two accounts that each answer as themselves", () =>
    Effect.gen(function* () {
      const { accounts, changeCount } = yield* setUp;

      yield* accounts.completeSignIn("code-ada");
      yield* accounts.completeSignIn("code-grace");

      assert.deepStrictEqual(
        (yield* accounts.list).map((account) => account.email),
        ["ada@example.test", "grace@example.test"],
      );
      assert.strictEqual((yield* accounts.whoAmI("user-ada"))?.user.email, "ada@example.test");
      assert.strictEqual((yield* accounts.whoAmI("user-grace"))?.user.email, "grace@example.test");
      assert.strictEqual(changeCount(), 2);
    }),
  );

  it.effect("signing one account out ends only its session", () =>
    Effect.gen(function* () {
      const { accounts, server } = yield* setUp;
      yield* accounts.completeSignIn("code-ada");
      yield* accounts.completeSignIn("code-grace");

      yield* accounts.signOut("user-ada");

      assert.deepStrictEqual(
        (yield* accounts.list).map((account) => account.userId),
        ["user-grace"],
      );
      assert.deepStrictEqual([...server.liveSessions.values()], [grace]);
      assert.strictEqual((yield* accounts.whoAmI("user-grace"))?.user.email, "grace@example.test");
    }),
  );

  it.effect("signing in again as the same person ends the replaced session", () =>
    Effect.gen(function* () {
      const { accounts, server } = yield* setUp;
      yield* accounts.completeSignIn("code-ada");
      yield* accounts.completeSignIn("code-ada-again");

      assert.strictEqual((yield* accounts.list).length, 1);
      assert.deepStrictEqual([...server.liveSessions.keys()], ["session-2"]);
    }),
  );

  it.effect("a rejected code adds nothing", () =>
    Effect.gen(function* () {
      const { accounts, changeCount } = yield* setUp;

      const error = yield* Effect.flip(accounts.completeSignIn("unknown-code"));

      assert.instanceOf(error, SignInError);
      assert.deepStrictEqual(yield* accounts.list, []);
      assert.strictEqual(changeCount(), 0);
    }),
  );
});
