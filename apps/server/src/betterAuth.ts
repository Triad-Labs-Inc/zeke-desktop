import { BetterAuth, type Database as AuthDatabase } from "@alchemy.run/better-auth";
import { electron } from "@better-auth/electron";
import {
  Database,
  findExpiredSessionIdByToken,
  findSessionByToken,
  findSessionIdByTokenForUser,
  listActiveSessionIdsForUser,
  recordSessionDocConnection,
  type SessionBounds,
  sessionIdleTimeoutSeconds,
  sessionUpdateAgeSeconds,
  takeDocIdsForSessions,
} from "@zeke/db";
import { appTrustedOrigins } from "@zeke/shared";
import { RuntimeContext } from "alchemy";
import { bearer, genericOAuth, twoFactor } from "better-auth/plugins";
import { Effect, type Layer, Redacted } from "effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth, authBasePath, notSignedIn, signInUnavailable } from "./Auth.ts";
import {
  buildServedAuthPaths,
  type EnterpriseSsoConfig,
  enterpriseSamlSso,
  toGenericOAuthConfigs,
  workspaceAuthPolicyPlugin,
} from "./enterpriseSso.ts";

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
 * The default Better Auth routes this server serves when no enterprise SSO
 * providers are configured; every other path under `/api/auth` is a 404.
 * Configured OIDC and SAML providers add their exact callback/sign-in routes
 * via {@link buildServedAuthPaths}.
 */
export const servedAuthPaths = buildServedAuthPaths();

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
  enterpriseConfig?: EnterpriseSsoConfig,
) => {
  const oidcConfigs = toGenericOAuthConfigs(enterpriseConfig?.oidcProviders ?? []);
  const samlProviders = enterpriseConfig?.samlProviders ?? [];
  return BetterAuth({
    basePath: authBasePath,
    baseURL: publicOrigin,
    // Our own secret, from Infisical. Passing one also stops Alchemy from
    // creating a random one as a Stack resource.
    secret: secrets.betterAuthSecret,
    // The tables are ours: `packages/db/src/schema.ts` and its drizzle-kit
    // migrations.
    migrate: false,
    session: {
      expiresIn: enterpriseConfig?.sessionBounds?.idleTimeoutSeconds ?? sessionIdleTimeoutSeconds,
      updateAge: enterpriseConfig?.sessionBounds?.updateAgeSeconds ?? sessionUpdateAgeSeconds,
    },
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
    // hands a browser sign-in to the desktop app (see `signInPage/`).
    // `twoFactor()` adds TOTP & backup codes. `genericOAuth()` and
    // `enterpriseSamlSso()` add enterprise OIDC & SAML 2.0 SSO when configured.
    plugins: [
      bearer(),
      electron(),
      twoFactor({
        issuer: "Zeke",
        allowPasswordless: true,
      }),
      workspaceAuthPolicyPlugin({
        resolveWorkspacePolicy: enterpriseConfig?.resolveWorkspacePolicy,
      }),
      ...(oidcConfigs.length > 0 ? [genericOAuth({ config: oidcConfigs })] : []),
      ...(samlProviders.length > 0
        ? [
            enterpriseSamlSso(samlProviders, {
              publicOrigin,
              resolveWorkspacePolicy: enterpriseConfig?.resolveWorkspacePolicy,
            }),
          ]
        : []),
    ],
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
};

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

const textEncoder = new TextEncoder();
const hmacAlgorithm = { name: "HMAC", hash: "SHA-256" } as const;

const tryDecode = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/**
 * Parses a `Cookie` header into its first-seen decoded name/value pairs,
 * matching Better Auth (`better-call`)'s cookie parsing.
 */
const parseCookies = (header: string): Map<string, string> => {
  const cookies = new Map<string, string>();
  let index = 0;
  while (index < header.length) {
    const equals = header.indexOf("=", index);
    if (equals === -1) {
      break;
    }
    let end = header.indexOf(";", index);
    if (end === -1) {
      end = header.length;
    } else if (end < equals) {
      index = header.lastIndexOf(";", equals - 1) + 1;
      continue;
    }
    const name = header.slice(index, equals).trim();
    if (!cookies.has(name)) {
      let value = header.slice(equals + 1, end).trim();
      if (value.charCodeAt(0) === 0x22) {
        value = value.slice(1, -1);
      }
      cookies.set(name, tryDecode(value));
    }
    index = end + 1;
  }
  return cookies;
};

/**
 * Verifies a Better Auth signed cookie/token (`<value>.<base64-hmac-sha256>`)
 * with Web Crypto's constant-time `subtle.verify`.
 */
const verifySignedValue = async (
  value: string,
  keyPromise: Promise<CryptoKey>,
): Promise<string | null> => {
  const signatureStart = value.lastIndexOf(".");
  if (signatureStart < 1) {
    return null;
  }
  const signedValue = value.slice(0, signatureStart);
  const signature = value.slice(signatureStart + 1);
  if (signature.length !== 44 || !signature.endsWith("=")) {
    return null;
  }
  let decoded: string;
  try {
    decoded = atob(signature);
  } catch {
    return null;
  }
  if (decoded.length !== 32) {
    return null;
  }
  const signatureBytes = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index += 1) {
    signatureBytes[index] = decoded.charCodeAt(index);
  }
  const key = await keyPromise;
  const valid = await globalThis.crypto.subtle.verify(
    hmacAlgorithm,
    key,
    signatureBytes,
    textEncoder.encode(signedValue),
  );
  return valid ? signedValue : null;
};

/**
 * Extracts a verified session token from `Authorization: Bearer` or Better
 * Auth's signed session cookie, without constructing Better Auth or opening
 * its separate `pg` pool.
 */
const extractSessionCredential = async (
  headers: Readonly<Record<string, string | undefined>>,
  config: {
    readonly sessionCookieName: string;
    readonly dontRememberCookieName: string;
    readonly keyPromise: Promise<CryptoKey>;
  },
): Promise<{ readonly token: string; readonly refresh: boolean } | null> => {
  const authHeader = headers["authorization"];
  if (authHeader !== undefined && authHeader.slice(0, 7).toLowerCase() === "bearer ") {
    const raw = authHeader.slice(7).trim();
    if (raw.length > 0) {
      if (raw.includes(".")) {
        const decoded = raw.includes("%") ? tryDecode(raw) : raw;
        const verified = await verifySignedValue(decoded, config.keyPromise);
        if (verified !== null) {
          return { token: verified, refresh: true };
        }
      } else {
        return { token: raw, refresh: true };
      }
    }
  }
  const cookieHeader = headers["cookie"];
  if (cookieHeader === undefined || cookieHeader.length === 0) {
    return null;
  }
  const cookies = parseCookies(cookieHeader);
  const rawSession = cookies.get(config.sessionCookieName);
  if (rawSession === undefined) {
    return null;
  }
  const verified = await verifySignedValue(rawSession, config.keyPromise);
  if (verified === null) {
    return null;
  }
  const rawDontRemember = cookies.get(config.dontRememberCookieName);
  const dontRemember =
    rawDontRemember !== undefined &&
    (await verifySignedValue(rawDontRemember, config.keyPromise)) !== null;
  return { token: verified, refresh: !dontRemember };
};

/** What direct session lookup needs to verify sessions on the shared `@zeke/db` pool. */
export interface DirectSessionStore {
  readonly database: Database["Service"];
  readonly secret: Redacted.Redacted;
  readonly publicOrigin: string;
  readonly enterpriseConfig?: EnterpriseSsoConfig;
  readonly sessionBounds?: SessionBounds;
  readonly onSessionExpired?: (sessionId: string) => Effect.Effect<void>;
}

/**
 * The `Auth` service over Better Auth.
 *
 * `/api/auth/*` routes delegate to Better Auth; every other route verifies the
 * signed cookie or bearer token directly on the shared `@zeke/db` pool
 * (`directSession`), avoiding per-request Better Auth construction and a
 * second Postgres connection per request.
 */
export const authFromBetterAuth = (
  betterAuth: BetterAuthServer,
  directSession: DirectSessionStore,
) => {
  const allowedAuthPaths = buildServedAuthPaths(directSession.enterpriseConfig);
  const sessionBounds =
    directSession.sessionBounds ?? directSession.enterpriseConfig?.sessionBounds;
  const securePrefix = directSession.publicOrigin.startsWith("https://") ? "__Secure-" : "";
  const sessionCookieName = `${securePrefix}better-auth.session_token`;
  const dontRememberCookieName = `${securePrefix}better-auth.dont_remember`;
  let cachedKey: Promise<CryptoKey> | undefined;
  const getKey = () => {
    cachedKey ??= globalThis.crypto.subtle
      .importKey(
        "raw",
        textEncoder.encode(Redacted.value(directSession.secret)),
        hmacAlgorithm,
        false,
        ["verify"],
      )
      .catch((error: unknown) => {
        cachedKey = undefined;
        throw error;
      });
    return cachedKey;
  };

  const currentSession = Effect.gen(function* () {
    const request = yield* HttpServerRequest;
    const credential = yield* Effect.promise(() =>
      extractSessionCredential(request.headers, {
        sessionCookieName,
        dontRememberCookieName,
        keyPromise: getKey(),
      }),
    );
    if (credential === null) {
      return yield* notSignedIn;
    }
    const found = yield* findSessionByToken(credential.token, {
      refresh: credential.refresh,
      ...sessionBounds,
    }).pipe(Effect.provideService(Database, directSession.database));
    if (found === null) {
      if (directSession.onSessionExpired !== undefined) {
        const expiredSessionId = yield* findExpiredSessionIdByToken(
          credential.token,
          sessionBounds,
        ).pipe(
          Effect.provideService(Database, directSession.database),
          Effect.catchCause(() => Effect.succeed(null)),
        );
        if (expiredSessionId !== null) {
          yield* directSession.onSessionExpired(expiredSessionId);
        }
      }
      return yield* notSignedIn;
    }
    return found;
  }).pipe(
    Effect.catchTag("DatabaseError", (error) => failCheck(`database ${error.reason}`)),
    Effect.catchDefect(() => failCheck("an unexpected error")),
  );

  return Auth.of({
    signInAvailable: true,

    handleAuthRequest: Effect.gen(function* () {
      const request = yield* HttpServerRequest;
      const { pathname } = new URL(request.originalUrl);
      if (!allowedAuthPaths.has(pathname)) {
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

    recordDocConnection: (sessionId, docId) =>
      recordSessionDocConnection(sessionId, docId).pipe(
        Effect.provideService(Database, directSession.database),
        Effect.catchCause(() =>
          Effect.logWarning("Recording a session's doc room connection failed."),
        ),
      ),

    takeDocIdsForSessions: (sessionIds, options) =>
      takeDocIdsForSessions(sessionIds, options).pipe(
        Effect.provideService(Database, directSession.database),
        Effect.catchCause(() =>
          Effect.logWarning("Reading a session's doc room connections failed.").pipe(
            Effect.as<ReadonlyArray<{ readonly sessionId: string; readonly docId: string }>>([]),
          ),
        ),
      ),

    findSessionIdByTokenForUser: (userId, token) =>
      findSessionIdByTokenForUser(userId, token).pipe(
        Effect.provideService(Database, directSession.database),
        Effect.catchCause(() => Effect.succeed(null)),
      ),

    listActiveSessionIdsForUser: (userId) =>
      listActiveSessionIdsForUser(userId).pipe(
        Effect.provideService(Database, directSession.database),
        Effect.catchCause(() => Effect.succeed<ReadonlyArray<string>>([])),
      ),
  });
};
