import { BetterAuth, type Database as AuthDatabase } from "@alchemy.run/better-auth";
import { electron } from "@better-auth/electron";
import { appTrustedOrigins } from "@zeke/shared";
import { RuntimeContext } from "alchemy";
import { bearer } from "better-auth/plugins";
import { Effect, type Layer, Redacted } from "effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth, authBasePath, notSignedIn, signInUnavailable } from "./Auth.ts";

/**
 * The one module that wraps Better Auth (AGENTS.md design decision 5). It
 * builds Better Auth through `@alchemy.run/better-auth`, which creates one
 * Better Auth instance per request (a `pg` pool cannot outlive a request on
 * Workers), turns `auth.api.*` failures into a tagged error, and hands
 * Better Auth's background work to the request's `waitUntil`.
 *
 * Google is the only way to sign in. The desktop app gets its own session
 * through the Electron plugin and sends it as a bearer token.
 */

/** The three secrets sign-in needs. `Server.ts` reads them from Infisical. */
export interface SignInSecrets {
  readonly betterAuthSecret: Redacted.Redacted;
  readonly googleClientId: Redacted.Redacted;
  readonly googleClientSecret: Redacted.Redacted;
}

/**
 * The Better Auth routes this server serves; every other path under
 * `/api/auth` is a 404. Better Auth registers routes for features we do not
 * use, such as email and password sign-up, and turns some of them off only
 * by answering with an error. An allow-list keeps them unreachable, today
 * and after a Better Auth upgrade adds more.
 */
const servedAuthPaths = new Set(
  [
    // The signed-in session, for a browser cookie or a bearer token.
    "/get-session",
    // Starts Google sign-in. The sign-in page calls it.
    "/sign-in/social",
    // Google sends the browser back here.
    "/callback/google",
    // Better Auth sends the browser here when a sign-in fails before it can
    // return to the sign-in page, for example on an expired state.
    "/error",
    "/sign-out",
    // The desktop app exchanges the sign-in page's one-time code for its own
    // session here.
    "/electron/token",
  ].map((path) => `${authBasePath}${path}`),
);

/**
 * Sign-in with Google stores nothing of Google's: the server never calls
 * Google after sign-in, so its tokens are cleared before every write of an
 * account row. Better Auth would otherwise store them in plain text.
 */
const withoutGoogleTokens = () =>
  Promise.resolve({
    data: {
      accessToken: null,
      refreshToken: null,
      idToken: null,
      accessTokenExpiresAt: null,
      refreshTokenExpiresAt: null,
    },
  });

/**
 * Better Auth's log lines. An error line can carry SQL text, query values
 * (session tokens among them) and driver errors, so it is logged as a
 * category only, like `DatabaseHealth` does. Other lines keep their message
 * and drop their extra arguments, where such details travel.
 */
const logBetterAuth = (level: "debug" | "info" | "success" | "warn" | "error", message: string) => {
  if (level === "error") {
    console.error("Better Auth reported an error. Its details are not logged.");
  } else if (level === "warn") {
    console.warn(`Better Auth: ${message}`);
  } else {
    console.info(`Better Auth: ${message}`);
  }
};

/**
 * Builds Better Auth over `database` (from `makeAuthDatabase` in
 * `@zeke/db`), at `publicOrigin` (see `publicOrigin.ts`). Tests use the
 * result directly to create users and sessions; the server wraps it with
 * {@link authFromBetterAuth}.
 *
 * Better Auth derives from `publicOrigin`: Google's redirect address
 * (`<publicOrigin>/api/auth/callback/google`, which must be registered with
 * Google), a trusted origin for the `Origin` check (so the sign-in page works
 * only on that address), and `Secure` cookies with the `__Secure-` prefix
 * when it is https. The Electron plugin's code cookie keeps its plain name
 * either way, which is the name the sign-in page reads.
 */
export const makeBetterAuth = (
  database: Layer.Layer<AuthDatabase>,
  secrets: SignInSecrets,
  publicOrigin: string,
) =>
  BetterAuth({
    basePath: authBasePath,
    baseURL: publicOrigin,
    // Our own secret, from Infisical. Passing one also stops Alchemy from
    // creating a random one as a Stack resource.
    secret: secrets.betterAuthSecret,
    // The tables are ours: `packages/db/src/schema.ts` and its drizzle-kit
    // migrations.
    migrate: false,
    socialProviders: {
      google: {
        clientId: Redacted.value(secrets.googleClientId),
        clientSecret: Redacted.value(secrets.googleClientSecret),
        // Google shows its account picker every time, so adding an account
        // in the desktop app can choose a second Google account.
        prompt: "select_account",
        // Who the person is, and nothing more.
        disableDefaultScope: true,
        scope: ["openid", "email", "profile"],
      },
    },
    // `bearer()` accepts a session token as `Authorization: Bearer`, which
    // is how the desktop app sends each account's session. `electron()`
    // hands a browser sign-in to the desktop app (see `signInPage/`); it
    // keeps its one-time codes in the `verifications` table.
    plugins: [bearer(), electron()],
    // The desktop and mobile apps' Better Auth clients send `<scheme>:/` as
    // their Origin.
    trustedOrigins: appTrustedOrigins,
    databaseHooks: {
      account: {
        create: { before: withoutGoogleTokens },
        update: { before: withoutGoogleTokens },
      },
    },
    logger: { log: logBetterAuth },
    advanced: {
      // Better Auth skips its Origin check by default when NODE_ENV is
      // `test`. Turning it on everywhere makes the tests check the origins
      // production checks; production already has it on.
      disableOriginCheck: false,
      // Cloudflare sets this header on every request and replaces any value
      // the client sent.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
  }).pipe(Effect.provide(database));

export type BetterAuthServer = Effect.Success<ReturnType<typeof makeBetterAuth>>;

/**
 * Alchemy types Better Auth's effects as needing its `RuntimeContext`, which
 * only a running Worker has. Nothing on the paths used here reads it: the
 * secret is passed as a value and the database connection string comes from
 * the Worker's environment. Alchemy's `RuntimeContext.phantom` satisfies the
 * type and provides nothing, so the `Auth` service can say what it really
 * needs, and tests can run it outside a Worker.
 */
const withoutRuntimeContext = Effect.provide(RuntimeContext.phantom);

/** Logs why checking sign-in failed, as a category only, and reports it. */
const failCheck = (failure: string) =>
  Effect.logWarning(`Checking sign-in failed: ${failure}`).pipe(
    Effect.andThen(Effect.fail(signInUnavailable)),
  );

/** The `Auth` service over Better Auth. */
export const authFromBetterAuth = (betterAuth: BetterAuthServer) => {
  const currentSession = Effect.gen(function* () {
    const request = yield* HttpServerRequest;
    const found = yield* betterAuth.getSession(new Headers(request.headers));
    if (found === null) {
      return yield* notSignedIn;
    }
    const { id, name, email } = found.user;
    return {
      user: { id, name, email },
      sessionId: found.session.id,
      expiresAt: found.session.expiresAt,
    };
  }).pipe(
    withoutRuntimeContext,
    Effect.catchTags({
      // Better Auth answers 401 when a session vanished while it was
      // being refreshed. Any other failure, a database failure included,
      // says nothing about the session. Its error holds the driver's
      // error, so only the status is logged.
      BetterAuthApiError: (error) =>
        error.statusCode === 401
          ? Effect.fail(notSignedIn)
          : failCheck(`Better Auth answered ${error.statusCode}`),
    }),
    Effect.catchDefect(() => failCheck("an unexpected error")),
  );

  return Auth.of({
    signInAvailable: true,

    handleAuthRequest: Effect.gen(function* () {
      const request = yield* HttpServerRequest;
      const { pathname } = new URL(request.originalUrl);
      if (!servedAuthPaths.has(pathname)) {
        return HttpServerResponse.text("Not found", { status: 404 });
      }
      return yield* betterAuth.fetch;
    }).pipe(
      withoutRuntimeContext,
      // Alchemy reads the request body with `orDie`, so these typed
      // failures never happen; one that did would be a bug.
      Effect.orDie,
    ),

    currentUser: currentSession.pipe(Effect.map((session) => session.user)),

    currentSession,
  });
};
