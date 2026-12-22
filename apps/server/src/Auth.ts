import { type CurrentUser, NotSignedIn, SignInUnavailable } from "@zeke/shared";
import { Context, Effect, type Scope } from "effect";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/** Better Auth's routes live under this path, on the server's own origin. */
export const authBasePath = "/api/auth";

/** Whether a request path belongs to Better Auth's routes. */
export const isAuthPath = (pathname: string) =>
  pathname === authBasePath || pathname.startsWith(`${authBasePath}/`);

/** The person a request is signed in as. */
export type SignedInUser = Omit<CurrentUser, "_tag">;

/**
 * The session a request is signed in with: the person, the session's id
 * (never its token) and when it expires. Live delivery keeps the id and the
 * expiry with each WebSocket, so signing out or the session expiring closes
 * the connections opened with it.
 */
export interface SignedInSession {
  readonly user: SignedInUser;
  readonly sessionId: string;
  readonly expiresAt: Date;
}

export const notSignedIn = new NotSignedIn({ message: "Sign in to continue." });

export const signInUnavailable = new SignInUnavailable({
  message: "Sign-in is not available on this server right now.",
});

/** `signInUnavailable` as a JSON response. */
export const signInUnavailableResponse = HttpServerResponse.schemaJson(SignInUnavailable)(
  signInUnavailable,
  { status: 503 },
  // Encoding a constant cannot fail, so a failure here is a bug.
).pipe(Effect.orDie);

/**
 * Who a request is signed in as, and Better Auth's own routes. The rest of
 * the server uses this service and never Better Auth itself: `betterAuth.ts`
 * is the one module that wraps it, `Server.ts` picks the implementation, and
 * tests provide their own.
 *
 * Both effects answer for one request, so they read it from the context.
 *
 * @effect-expect-leaking HttpServerRequest
 */
export class Auth extends Context.Service<
  Auth,
  {
    /**
     * Whether people can sign in on this server. The sign-in page says so
     * plainly when they cannot, in place of a button that fails.
     */
    readonly signInAvailable: boolean;

    /** Answers a request under `/api/auth/*`. */
    readonly handleAuthRequest: Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      never,
      HttpServerRequest | Scope.Scope
    >;

    /**
     * The person the current request is signed in as, from its session
     * cookie or its `Authorization: Bearer <session token>` header.
     *
     * Fails with `NotSignedIn` when the request carries no valid session,
     * and with `SignInUnavailable` when the server cannot tell, because it
     * has no database or the check failed. A failed check is never reported
     * as `NotSignedIn`: the desktop app forgets a token it is told is not
     * signed in.
     */
    readonly currentUser: Effect.Effect<
      SignedInUser,
      NotSignedIn | SignInUnavailable,
      HttpServerRequest | Scope.Scope
    >;

    /**
     * {@link currentUser} with the session itself. Fails in the same cases,
     * with the same errors.
     */
    readonly currentSession: Effect.Effect<
      SignedInSession,
      NotSignedIn | SignInUnavailable,
      HttpServerRequest | Scope.Scope
    >;

    /** Records that `sessionId` currently has a live WebSocket open on `docId`. */
    readonly recordDocConnection?: (sessionId: string, docId: string) => Effect.Effect<void>;

    /** Pops (or peeks) tracked `(sessionId, docId)` rows for `sessionIds` so their DocRooms can disconnect. */
    readonly takeDocIdsForSessions?: (
      sessionIds: ReadonlyArray<string>,
      options?: { readonly peek?: boolean },
    ) => Effect.Effect<ReadonlyArray<{ readonly sessionId: string; readonly docId: string }>>;

    /** Resolves a session's id by its token for `userId` (for single-session revocation). */
    readonly findSessionIdByTokenForUser?: (
      userId: string,
      token: string,
    ) => Effect.Effect<string | null>;

    /** Lists all currently active session ids for `userId` (for revoke-all / revoke-other). */
    readonly listActiveSessionIdsForUser?: (userId: string) => Effect.Effect<ReadonlyArray<string>>;
  }
>()("@zeke/server/Auth") {
  /**
   * For a server without a database: a deployed stage other than `prod`. Every
   * sign-in route answers 503, and the sign-in page says sign-in is not
   * available.
   */
  static readonly unavailable = Auth.of({
    signInAvailable: false,
    handleAuthRequest: signInUnavailableResponse,
    currentUser: Effect.fail(signInUnavailable),
    currentSession: Effect.fail(signInUnavailable),
  });
}
