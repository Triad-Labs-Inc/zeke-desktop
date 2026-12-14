import { assert, describe, it } from "@effect/vitest";
import { testDatabase, testDatabaseUrl } from "@zeke/db/testing";
import {
  CurrentUser,
  NotSignedIn,
  SignInUnavailable,
  desktopLinkScheme,
  localServerOrigin,
  mobileLinkScheme,
} from "@zeke/shared";
import { makeSignature } from "better-auth/crypto";
import { Effect, Logger, Redacted, Schema } from "effect";
import { createHash, randomBytes } from "node:crypto";
import { afterEach, vi } from "vitest";
import { authFromBetterAuth, type BetterAuthServer } from "../src/betterAuth.ts";
import { desktopCodeCookieName } from "../src/signInPage/signInScript.ts";
import {
  createSignedInUser,
  deleteUser,
  makeSignInServer,
  makeTestBetterAuth,
  makeTestDatabase,
  makeTestFetch,
  testSecrets,
  withAuthContext,
  withBetterAuth,
} from "./testBetterAuth.ts";

/**
 * Sign-in against the real local Postgres, without Google and without the
 * network, on the test database. Start the local Postgres first:
 * `pnpm db:up`. These tests run on the real clock
 * (`it.live`) and clean up the users they create.
 */

const timeout = 15_000;

/** What the desktop app sends: its scheme as the Origin. */
const desktopOrigin = `${desktopLinkScheme.development}:/`;

const readJson = (response: Response) => Effect.promise((): Promise<unknown> => response.json());

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** A PKCE verifier and its S256 challenge, as the desktop app makes them. */
const makePkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /api/me", () => {
  it.live(
    "answers with the user of a bearer token, and of a session cookie",
    () =>
      Effect.gen(function* () {
        const { betterAuth, fetch } = yield* makeSignInServer;
        const ada = yield* createSignedInUser(betterAuth, "Ada");

        const withToken = yield* fetch("/api/me", { headers: bearer(ada.token) });
        assert.strictEqual(withToken.status, 200);
        assert.strictEqual(withToken.headers.get("cache-control"), "no-store");
        const user = yield* Schema.decodeUnknownEffect(CurrentUser)(yield* readJson(withToken));
        assert.deepStrictEqual({ id: user.id, name: user.name, email: user.email }, ada.user);

        const withCookie = yield* fetch("/api/me", { headers: { cookie: ada.cookie } });
        assert.strictEqual(withCookie.status, 200);
        const cookieUser = yield* Schema.decodeUnknownEffect(CurrentUser)(
          yield* readJson(withCookie),
        );
        assert.strictEqual(cookieUser.id, ada.user.id);

        yield* deleteUser(betterAuth, ada.user.id);
      }),
    timeout,
  );

  it.live(
    "answers 401 without credentials, and for an unknown, unsigned or expired token",
    () =>
      Effect.gen(function* () {
        const { betterAuth, fetch } = yield* makeSignInServer;
        const ada = yield* createSignedInUser(betterAuth, "Ada");

        const expectNotSignedIn = (headers: Record<string, string>) =>
          Effect.gen(function* () {
            const response = yield* fetch("/api/me", { headers });
            assert.strictEqual(response.status, 401);
            yield* Schema.decodeUnknownEffect(NotSignedIn)(yield* readJson(response));
          });

        yield* expectNotSignedIn({});
        yield* expectNotSignedIn(bearer("not-a-real-session-token"));
        yield* expectNotSignedIn(bearer(`${ada.token}.forged-signature`));
        yield* expectNotSignedIn({ cookie: "better-auth.session_token=garbage" });

        // Expire Ada's session in the database: her token stops working.
        yield* withAuthContext(betterAuth, (context) =>
          context.internalAdapter.updateSession(ada.token, {
            expiresAt: new Date(Date.now() - 60_000),
          }),
        );
        yield* expectNotSignedIn(bearer(ada.token));

        yield* deleteUser(betterAuth, ada.user.id);
      }),
    timeout,
  );

  it.live(
    "resolves two users' tokens separately, and signing one out leaves the other",
    () =>
      Effect.gen(function* () {
        const { betterAuth, fetch } = yield* makeSignInServer;
        const ada = yield* createSignedInUser(betterAuth, "Ada");
        const grace = yield* createSignedInUser(betterAuth, "Grace");

        const meWith = (token: string) =>
          Effect.gen(function* () {
            const response = yield* fetch("/api/me", { headers: bearer(token) });
            if (response.status !== 200) return response.status;
            const user = yield* Schema.decodeUnknownEffect(CurrentUser)(yield* readJson(response));
            return user.id;
          });

        assert.strictEqual(yield* meWith(ada.token), ada.user.id);
        assert.strictEqual(yield* meWith(grace.token), grace.user.id);

        // The desktop app signs one account out with that account's token.
        const signOut = yield* fetch("/api/auth/sign-out", {
          method: "POST",
          headers: {
            ...bearer(ada.token),
            origin: desktopOrigin,
            "content-type": "application/json",
          },
          body: "{}",
        });
        assert.strictEqual(signOut.status, 200);

        assert.strictEqual(yield* meWith(ada.token), 401);
        assert.strictEqual(yield* meWith(grace.token), grace.user.id);

        yield* deleteUser(betterAuth, ada.user.id);
        yield* deleteUser(betterAuth, grace.user.id);
      }),
    timeout,
  );

  it.live(
    "verifies bearer tokens and signed cookies directly on the shared pool without calling Better Auth, handles signed bearer tokens, HTTPS cookie names, and sliding refresh",
    () =>
      Effect.gen(function* () {
        const { betterAuth, database } = yield* makeSignInServer;
        const ada = yield* createSignedInUser(betterAuth, "Ada");
        const secret = Redacted.value(testSecrets.betterAuthSecret);

        // A Better Auth stand-in that dies if non-/api/auth/* routes ever touch it.
        const untouchedBetterAuth: BetterAuthServer = {
          ...betterAuth,
          auth: Effect.die("non-auth route must not instantiate Better Auth"),
          getSession: () => Effect.die("non-auth route must not call betterAuth.getSession"),
        };

        const httpFetch = makeTestFetch(
          authFromBetterAuth(untouchedBetterAuth, {
            database,
            secret: testSecrets.betterAuthSecret,
            publicOrigin: localServerOrigin,
          }),
        );

        // Raw bearer, signed bearer, URL-encoded signed bearer, and cookie all work on the shared pool.
        const signature = yield* Effect.promise(() => makeSignature(ada.token, secret));
        const signedBearer = `${ada.token}.${signature}`;
        for (const headers of [
          bearer(ada.token),
          bearer(signedBearer),
          bearer(encodeURIComponent(signedBearer)),
          { cookie: ada.cookie },
        ]) {
          const response = yield* httpFetch("/api/me", { headers });
          assert.strictEqual(response.status, 200);
          const user = yield* Schema.decodeUnknownEffect(CurrentUser)(yield* readJson(response));
          assert.strictEqual(user.id, ada.user.id);
        }

        // Percent-encoded NUL bytes in signed bearer/cookie values are refused cleanly as 401 (never 503).
        const nulSignedToken = `${ada.token}\u0000.${yield* Effect.promise(() =>
          makeSignature(`${ada.token}\u0000`, secret),
        )}`;
        const nulResponse = yield* httpFetch("/api/me", {
          headers: bearer(encodeURIComponent(nulSignedToken)),
        });
        assert.strictEqual(nulResponse.status, 401);

        // HTTPS origin requires `__Secure-better-auth.session_token` and rejects unprefixed cookies.
        const httpsFetch = makeTestFetch(
          authFromBetterAuth(untouchedBetterAuth, {
            database,
            secret: testSecrets.betterAuthSecret,
            publicOrigin: "https://work.zeke.so",
          }),
        );
        const plainCookieOnHttps = yield* httpsFetch("/api/me", {
          headers: { cookie: ada.cookie },
        });
        assert.strictEqual(plainCookieOnHttps.status, 401);
        const secureCookieOnHttps = yield* httpsFetch("/api/me", {
          headers: {
            cookie: `__Secure-better-auth.session_token=${encodeURIComponent(signedBearer)}`,
          },
        });
        assert.strictEqual(secureCookieOnHttps.status, 200);

        // Sliding refresh: a session past updateAge (e.g. 3 days left) is NOT refreshed when
        // a valid `dont_remember` cookie is sent, and IS refreshed back to ~7 days otherwise.
        const threeDaysFromNow = new Date(Date.now() + 3 * 24 * 60 * 60_000);
        yield* withAuthContext(betterAuth, (context) =>
          context.internalAdapter.updateSession(ada.token, { expiresAt: threeDaysFromNow }),
        );
        const dontRememberSig = yield* Effect.promise(() => makeSignature("true", secret));
        const dontRememberCookie = `better-auth.dont_remember=${encodeURIComponent(`true.${dontRememberSig}`)}`;
        const noRefresh = yield* httpFetch("/api/me", {
          headers: { cookie: `${ada.cookie}; ${dontRememberCookie}` },
        });
        assert.strictEqual(noRefresh.status, 200);
        const afterDontRemember = yield* withAuthContext(betterAuth, (context) =>
          context.internalAdapter.findSession(ada.token),
        );
        assert.isNotNull(afterDontRemember);
        assert.isBelow(
          Math.abs(
            (afterDontRemember?.session.expiresAt.getTime() ?? 0) - threeDaysFromNow.getTime(),
          ),
          5_000,
        );

        const refreshed = yield* httpFetch("/api/me", { headers: bearer(ada.token) });
        assert.strictEqual(refreshed.status, 200);
        const afterRefresh = yield* withAuthContext(betterAuth, (context) =>
          context.internalAdapter.findSession(ada.token),
        );
        assert.isNotNull(afterRefresh);
        assert.isAbove(
          afterRefresh?.session.expiresAt.getTime() ?? 0,
          Date.now() + 6.5 * 24 * 60 * 60_000,
        );

        yield* deleteUser(betterAuth, ada.user.id);
      }),
    timeout,
  );
});

describe("Google accounts", () => {
  it.live(
    "keep none of Google's tokens",
    () =>
      Effect.gen(function* () {
        const betterAuth = yield* makeTestBetterAuth();
        // `createSignedInUser` hands Better Auth fake Google tokens.
        const ada = yield* createSignedInUser(betterAuth, "Ada");
        const accounts = yield* withAuthContext(betterAuth, (context) =>
          context.internalAdapter.findAccounts(ada.user.id),
        );
        assert.strictEqual(accounts.length, 1);
        const account = accounts[0];
        assert.strictEqual(account?.providerId, "google");
        assert.isNull(account?.accessToken);
        assert.isNull(account?.refreshToken);
        assert.isNull(account?.idToken);
        assert.strictEqual(account?.scope, "openid email profile");

        yield* deleteUser(betterAuth, ada.user.id);
      }),
    timeout,
  );

  it.live(
    "store the email in lower case, on creation and on a later sign-in's update",
    () =>
      // Slack people are matched on `lower(users.email)` (`slackPeople.ts`),
      // and `users.email` is unique as written: two users whose emails
      // differ only in case would both match one Slack person. Better Auth
      // writes every email in lower case (its internal adapter's
      // `createUser`, `createOAuthUser` and `updateUser`), so they cannot.
      Effect.gen(function* () {
        const betterAuth = yield* makeTestBetterAuth();
        const local = `Ada.Example-${crypto.randomUUID()}`;
        const { user: created } = yield* withAuthContext(betterAuth, (context) =>
          context.internalAdapter.createOAuthUser(
            { name: "Ada", email: `${local}@Test.INVALID`, emailVerified: true },
            { providerId: "google", accountId: crypto.randomUUID() },
          ),
        );
        assert.strictEqual(created.email, `${local.toLowerCase()}@test.invalid`);
        const updated = yield* withAuthContext(betterAuth, (context) =>
          context.internalAdapter.updateUser(created.id, { email: `${local}@TEST.invalid` }),
        );
        assert.strictEqual(updated.email, `${local.toLowerCase()}@test.invalid`);
        const stored = yield* withAuthContext(betterAuth, (context) =>
          context.internalAdapter.findUserById(created.id),
        );
        assert.strictEqual(stored?.email, `${local.toLowerCase()}@test.invalid`);

        yield* deleteUser(betterAuth, created.id);
      }),
    timeout,
  );
});

describe("POST /api/auth/sign-in/social", () => {
  it.live(
    "starts Google sign-in with our client, redirect address and scopes, and accepts the desktop app's values",
    () =>
      Effect.gen(function* () {
        const { betterAuth, fetch } = yield* makeSignInServer;
        const { challenge } = makePkce();
        const desktopQuery = new URLSearchParams({
          client_id: "electron",
          state: "desktop-state-123",
          code_challenge: challenge,
        });

        const response = yield* fetch(`/api/auth/sign-in/social?${desktopQuery.toString()}`, {
          method: "POST",
          headers: { origin: localServerOrigin, "content-type": "application/json" },
          body: JSON.stringify({
            provider: "google",
            callbackURL: `/sign-in?${desktopQuery.toString()}`,
          }),
        });
        assert.strictEqual(response.status, 200);
        const body = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ url: Schema.String, redirect: Schema.Boolean }),
        )(yield* readJson(response));
        assert.isTrue(body.redirect);

        const google = new URL(body.url);
        assert.strictEqual(google.origin, "https://accounts.google.com");
        assert.strictEqual(
          google.searchParams.get("client_id"),
          "test-only-client-id.apps.googleusercontent.com",
        );
        assert.strictEqual(
          google.searchParams.get("redirect_uri"),
          "http://localhost:1337/api/auth/callback/google",
        );
        assert.strictEqual(google.searchParams.get("scope"), "openid email profile");
        assert.strictEqual(google.searchParams.get("prompt"), "select_account");

        // Better Auth keeps the OAuth state in the verifications table
        // (under `auth-state:<state>`, in Better Auth 1.7).
        const oauthState = google.searchParams.get("state") ?? "";
        const stored = yield* withAuthContext(betterAuth, (context) =>
          context.internalAdapter.findVerificationValue(`auth-state:${oauthState}`),
        );
        assert.isNotNull(stored);

        // The Electron plugin accepted the desktop app's values: it keeps
        // them in a signed cookie until Google returns.
        const cookies = response.headers.getSetCookie().join("\n");
        assert.include(cookies, "better-auth.transfer_token=");

        yield* withAuthContext(betterAuth, (context) =>
          context.internalAdapter.deleteVerificationByIdentifier(`auth-state:${oauthState}`),
        );
      }),
    timeout,
  );
});

describe("Desktop sign-in through the Electron plugin", () => {
  it.live(
    "turns the page's code and the PKCE verifier into a new session once, and refuses a spent code",
    () =>
      Effect.gen(function* () {
        const { betterAuth, fetch } = yield* makeSignInServer;
        const ada = yield* createSignedInUser(betterAuth, "Ada");
        const pkce = makePkce();
        const state = "desktop-state-456";

        // After Google, the Electron plugin hands the browser session to
        // the app: it stores a one-time code and leaves it in a readable
        // cookie. The callback route runs the same code as this route,
        // which a signed-in browser can call directly.
        const handOff = yield* withBetterAuth(betterAuth, (auth) =>
          auth.api.electronTransferUser({
            query: { client_id: "electron", state, code_challenge: pkce.challenge },
            body: {},
            headers: new Headers({ cookie: ada.cookie }),
            asResponse: true,
          }),
        );
        assert.strictEqual(handOff.status, 200);

        const codeCookie = handOff.headers
          .getSetCookie()
          .find((cookie) => cookie.startsWith(`${desktopCodeCookieName}=`));
        assert.isDefined(codeCookie);
        // The page's script must read it, so it is not HttpOnly.
        assert.notMatch(codeCookie ?? "", /httponly/i);
        const code = decodeURIComponent(
          (codeCookie ?? "").slice(desktopCodeCookieName.length + 1).split(";")[0] ?? "",
        );

        // The code is base64url of `{ identifier, state }`. The desktop app
        // decodes it and sends the parts with its verifier.
        const decoded = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ identifier: Schema.String, state: Schema.String }),
        )(JSON.parse(Buffer.from(code, "base64url").toString("utf8")));
        assert.strictEqual(decoded.state, state);

        const exchange = () =>
          fetch("/api/auth/electron/token", {
            method: "POST",
            headers: { origin: desktopOrigin, "content-type": "application/json" },
            body: JSON.stringify({
              token: decoded.identifier,
              state: decoded.state,
              code_verifier: pkce.verifier,
            }),
          });

        const first = yield* exchange();
        assert.strictEqual(first.status, 200);
        const session = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ token: Schema.String, user: Schema.Struct({ id: Schema.String }) }),
        )(yield* readJson(first));
        assert.strictEqual(session.user.id, ada.user.id);
        // A new session of the app's own, not the browser's.
        assert.notStrictEqual(session.token, ada.token);

        const me = yield* fetch("/api/me", { headers: bearer(session.token) });
        assert.strictEqual(me.status, 200);

        const second = yield* exchange();
        assert.strictEqual(second.status, 404);

        yield* deleteUser(betterAuth, ada.user.id);
      }),
    timeout,
  );
});

/**
 * A one-time code for `user`'s browser session, as the Electron plugin
 * leaves it for the sign-in page, decoded into the parts an app sends.
 */
const handOffCode = (
  betterAuth: BetterAuthServer,
  cookie: string,
  state: string,
  challenge: string,
) =>
  Effect.gen(function* () {
    const handOff = yield* withBetterAuth(betterAuth, (auth) =>
      auth.api.electronTransferUser({
        query: { client_id: "electron", state, code_challenge: challenge },
        body: {},
        headers: new Headers({ cookie }),
        asResponse: true,
      }),
    );
    assert.strictEqual(handOff.status, 200);
    const codeCookie =
      handOff.headers
        .getSetCookie()
        .find((setCookie) => setCookie.startsWith(`${desktopCodeCookieName}=`)) ?? "";
    const code = decodeURIComponent(
      codeCookie.slice(desktopCodeCookieName.length + 1).split(";")[0] ?? "",
    );
    return yield* Schema.decodeUnknownEffect(
      Schema.Struct({ identifier: Schema.String, state: Schema.String }),
    )(JSON.parse(Buffer.from(code, "base64url").toString("utf8")));
  });

// Better Auth checks the Origin only of a request that carries a cookie,
// so these requests carry an unrelated one to make it check.
const checkedOrigin = (origin: string) => ({ origin, cookie: "unrelated=1" });

describe("App origins", () => {
  it.live(
    "lets the mobile app exchange a code and sign out from its own schemes",
    () =>
      Effect.gen(function* () {
        const { betterAuth, fetch } = yield* makeSignInServer;
        const ada = yield* createSignedInUser(betterAuth, "Ada");

        for (const scheme of [mobileLinkScheme.installed, mobileLinkScheme.development]) {
          const origin = `${scheme}:/`;
          const pkce = makePkce();
          const decoded = yield* handOffCode(
            betterAuth,
            ada.cookie,
            `mobile-state-${scheme}`,
            pkce.challenge,
          );

          const exchange = yield* fetch("/api/auth/electron/token", {
            method: "POST",
            headers: { ...checkedOrigin(origin), "content-type": "application/json" },
            body: JSON.stringify({
              token: decoded.identifier,
              state: decoded.state,
              code_verifier: pkce.verifier,
            }),
          });
          assert.strictEqual(exchange.status, 200, origin);
          const session = yield* Schema.decodeUnknownEffect(
            Schema.Struct({ token: Schema.String, user: Schema.Struct({ id: Schema.String }) }),
          )(yield* readJson(exchange));
          assert.strictEqual(session.user.id, ada.user.id);

          const signOut = yield* fetch("/api/auth/sign-out", {
            method: "POST",
            headers: {
              ...bearer(session.token),
              ...checkedOrigin(origin),
              "content-type": "application/json",
            },
            body: "{}",
          });
          assert.strictEqual(signOut.status, 200, origin);
          const me = yield* fetch("/api/me", { headers: bearer(session.token) });
          assert.strictEqual(me.status, 401, origin);
        }

        yield* deleteUser(betterAuth, ada.user.id);
      }),
    timeout,
  );

  it.live(
    "refuses a code exchange and a sign-out from any other origin",
    () =>
      Effect.gen(function* () {
        const { betterAuth, fetch } = yield* makeSignInServer;
        const ada = yield* createSignedInUser(betterAuth, "Ada");
        const pkce = makePkce();
        const decoded = yield* handOffCode(
          betterAuth,
          ada.cookie,
          "untrusted-state",
          pkce.challenge,
        );
        const exchangeBody = JSON.stringify({
          token: decoded.identifier,
          state: decoded.state,
          code_verifier: pkce.verifier,
        });

        for (const origin of ["evil-app:/", "https://evil.example", "zeke-mobile-evil:/"]) {
          const exchange = yield* fetch("/api/auth/electron/token", {
            method: "POST",
            headers: { ...checkedOrigin(origin), "content-type": "application/json" },
            body: exchangeBody,
          });
          assert.strictEqual(exchange.status, 403, origin);

          const signOut = yield* fetch("/api/auth/sign-out", {
            method: "POST",
            headers: {
              ...bearer(ada.token),
              ...checkedOrigin(origin),
              "content-type": "application/json",
            },
            body: "{}",
          });
          assert.strictEqual(signOut.status, 403, origin);
        }

        // Nothing was spent or signed out.
        const me = yield* fetch("/api/me", { headers: bearer(ada.token) });
        assert.strictEqual(me.status, 200);
        const exchange = yield* fetch("/api/auth/electron/token", {
          method: "POST",
          headers: {
            ...checkedOrigin(`${mobileLinkScheme.installed}:/`),
            "content-type": "application/json",
          },
          body: exchangeBody,
        });
        assert.strictEqual(exchange.status, 200);

        yield* deleteUser(betterAuth, ada.user.id);
      }),
    timeout,
  );
});

describe("Better Auth routes we do not serve", () => {
  it.live(
    "answer 404: there is no email and password sign-in",
    () =>
      Effect.gen(function* () {
        const { fetch } = yield* makeSignInServer;
        for (const path of [
          "/api/auth/sign-in/email",
          "/api/auth/sign-up/email",
          "/api/auth/request-password-reset",
          "/api/auth/electron/transfer-user",
          "/api/auth/electron/init-oauth-proxy",
        ]) {
          const response = yield* fetch(path, {
            method: "POST",
            headers: { origin: localServerOrigin, "content-type": "application/json" },
            body: JSON.stringify({ email: "a@test.invalid", password: "password1234", name: "A" }),
          });
          assert.strictEqual(response.status, 404, path);
        }
      }),
    timeout,
  );
});

describe("The sign-in page with sign-in available", () => {
  it.live(
    "carries no secret and no session token",
    () =>
      Effect.gen(function* () {
        const { betterAuth, fetch } = yield* makeSignInServer;
        const ada = yield* createSignedInUser(betterAuth, "Ada");
        const response = yield* fetch("/sign-in", { headers: { cookie: ada.cookie } });
        assert.strictEqual(response.status, 200);
        const html = yield* Effect.promise(() => response.text());
        assert.include(html, "Continue with Google");
        assert.notInclude(html, ada.token);
        for (const secret of Object.values(testSecrets)) {
          // The client id is public, but the page has no use for it either.
          assert.notInclude(html, Redacted.value(secret));
        }
        assert.isNull(response.headers.get("set-cookie"));
        yield* deleteUser(betterAuth, ada.user.id);
      }),
    timeout,
  );
});

describe("A database failure while checking sign-in", () => {
  it.live(
    "is a 503, not a 401, and logs no SQL, token or connection string",
    () =>
      Effect.gen(function* () {
        const consoleLines: Array<string> = [];
        for (const method of ["error", "warn", "info", "log", "debug"] as const) {
          vi.spyOn(console, method).mockImplementation((...args: Array<unknown>) => {
            consoleLines.push(args.map((arg) => String(arg)).join(" "));
          });
        }
        const effectLines: Array<string> = [];
        const collectLogs = Logger.make((options) => {
          effectLines.push(JSON.stringify(Logger.formatStructured.log(options)));
        });

        // Port 1 on this machine refuses connections.
        const closedPortUrl = testDatabaseUrl.replace(`:${testDatabase.port}/`, ":1/");
        const betterAuth = yield* makeTestBetterAuth(closedPortUrl);
        const database = yield* makeTestDatabase(closedPortUrl);
        const auth = authFromBetterAuth(betterAuth, {
          database,
          secret: testSecrets.betterAuthSecret,
          publicOrigin: localServerOrigin,
        });
        const fetch = makeTestFetch({
          ...auth,
          currentUser: auth.currentUser.pipe(Effect.provide(Logger.layer([collectLogs]))),
        });

        const token = "a-session-token-that-must-not-be-logged";
        const response = yield* fetch("/api/me", { headers: bearer(token) });
        assert.strictEqual(response.status, 503);
        yield* Schema.decodeUnknownEffect(SignInUnavailable)(yield* readJson(response));

        assert.isAbove(effectLines.length, 0);
        assert.include(effectLines.join("\n"), "Checking sign-in failed");
        const everything = [...effectLines, ...consoleLines].join("\n");
        assert.notInclude(everything.toLowerCase(), "select");
        assert.notInclude(everything, "sessions");
        assert.notInclude(everything, token);
        assert.notInclude(everything, testDatabase.password);
        assert.notInclude(everything, closedPortUrl);
      }),
    timeout,
  );
});
