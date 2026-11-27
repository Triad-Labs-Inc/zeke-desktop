import {
  CurrentUser,
  currentUserPath,
  HealthReport,
  NotSignedIn,
  SignInUnavailable,
} from "@zeke/shared";
import { DateTime, Effect } from "effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth, isAuthPath } from "./Auth.ts";
import { DatabaseHealth } from "./DatabaseHealth.ts";
import { invitePageResponse } from "./invitePage/invitePage.ts";
import { handleInvitesRequest, isInvitesPath } from "./inviteRoutes.ts";
import { pageStylePath, pageStyleResponse } from "./pages.ts";
import { signInPageResponse } from "./signInPage/signInPage.ts";
import { handleWorkspacesRequest, isWorkspacesPath } from "./workspaceRoutes.ts";

const encodeHealthReport = HttpServerResponse.schemaJson(HealthReport);
const encodeCurrentUser = HttpServerResponse.schemaJson(CurrentUser);
const encodeNotSignedIn = HttpServerResponse.schemaJson(NotSignedIn);
const encodeSignInUnavailable = HttpServerResponse.schemaJson(SignInUnavailable);

/** The person's details are theirs: no cache may keep them. */
const privateResponse = { headers: { "cache-control": "no-store" } };

/**
 * `GET /health`: always 200; the body says whether the database works.
 */
const health = Effect.gen(function* () {
  const databaseHealth = yield* DatabaseHealth;
  const database = yield* databaseHealth.check;
  const checkedAt = yield* DateTime.now;
  return yield* encodeHealthReport({
    _tag: "HealthReport",
    service: "server",
    status: "ok",
    database,
    checkedAt,
  });
});

/**
 * `GET /api/me`: the signed-in person, 401 when not signed in, 503 when the
 * server cannot check.
 */
const currentUser = Effect.gen(function* () {
  const auth = yield* Auth;
  const user = yield* auth.currentUser;
  return yield* encodeCurrentUser({ _tag: "CurrentUser", ...user }, privateResponse);
}).pipe(
  Effect.catchTags({
    NotSignedIn: (error) => encodeNotSignedIn(error, { ...privateResponse, status: 401 }),
    SignInUnavailable: (error) =>
      encodeSignInUnavailable(error, { ...privateResponse, status: 503 }),
  }),
);

/**
 * The Worker's fetch handler. Each route is matched by path (and method
 * where it matters); anything else is 404.
 */
export const handleRequest = Effect.gen(function* () {
  const request = yield* HttpServerRequest;
  const { pathname } = new URL(request.originalUrl);
  const isGet = request.method === "GET";

  if (isGet && pathname === "/health") {
    return yield* health;
  }

  if (isAuthPath(pathname)) {
    const auth = yield* Auth;
    return yield* auth.handleAuthRequest;
  }

  if (isGet && pathname === currentUserPath) {
    return yield* currentUser;
  }

  if (isWorkspacesPath(pathname)) {
    return yield* handleWorkspacesRequest;
  }

  if (isInvitesPath(pathname)) {
    return yield* handleInvitesRequest;
  }

  if (isGet) {
    if (pathname === pageStylePath) {
      return pageStyleResponse();
    }
    const auth = yield* Auth;
    const signInPage = signInPageResponse(pathname, auth.signInAvailable);
    if (signInPage !== undefined) {
      return signInPage;
    }
    // Invites exist exactly where sign-in does: on a server with a database.
    const invitePage = invitePageResponse(pathname, auth.signInAvailable);
    if (invitePage !== undefined) {
      return invitePage;
    }
  }

  return HttpServerResponse.text("Not found", { status: 404 });
  // Encoding a response we just built cannot fail, so a failure here is a bug.
}).pipe(Effect.orDie);
