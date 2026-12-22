import {
  CurrentUser,
  currentUserPath,
  HealthReport,
  NotSignedIn,
  SignInUnavailable,
  signOutPath,
} from "@zeke/shared";
import { sanitizeUrlOrPath } from "@zeke/shared/analyticsSanitize";
import { Cause, DateTime, Effect, Option } from "effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { isAccountPath, routeAccount } from "./accountRoutes.ts";
import { Analytics } from "./analytics/Analytics.ts";
import { handleIngestRequest, isIngestPath } from "./analytics/ingestProxy.ts";
import { androidAssetLinksPath, androidAssetLinksResponse } from "./androidAssetLinks.ts";
import {
  appleAppSiteAssociationPath,
  appleAppSiteAssociationResponse,
} from "./appleAppSiteAssociation.ts";
import { Auth, authBasePath, isAuthPath } from "./Auth.ts";
import { DatabaseHealth } from "./DatabaseHealth.ts";
import { handleDownloadsRequest, isDownloadsPath } from "./downloads/downloadRoutes.ts";
import { invitePageResponse } from "./invitePage/invitePage.ts";
import { handleInvitesRequest, isInvitesPath } from "./inviteRoutes.ts";
import { pageFontResponse } from "./pageFonts/pageFonts.ts";
import { pageIconPath, pageIconResponse } from "./pageIcon.ts";
import { pageStylePath, pageStyleResponse, pageThemeResponse } from "./pages.ts";
import { pageThemePath } from "./pageTheme.ts";
import { handlePublicDocRequest, isPublicDocPath } from "./publicDocPage.ts";
import { isPushDevicesPath, routePushDevices } from "./push/pushRoutes.ts";
import { signInPageResponse } from "./signInPage/signInPage.ts";
import { handleSlackRequest, isSlackPath } from "./slack/slackRoutes.ts";
import { tellDocRoomsSessionEnded, tellDocRoomsSessionsEnded } from "./tellDocRooms.ts";
import { tellSessionEnded } from "./tellRooms.ts";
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

const revokeSessionPath = `${authBasePath}/revoke-session`;
const revokeSessionsPath = `${authBasePath}/revoke-sessions`;
const revokeOtherSessionsPath = `${authBasePath}/revoke-other-sessions`;

/**
 * `POST /api/auth/sign-out`, served by Better Auth. When it signs a
 * session out, the rooms of the person's workspaces and any doc rooms the
 * session has open close the live connections opened with that session.
 * The session is read first: once Better Auth has ended it, there is none to read.
 */
const signOut = Effect.gen(function* () {
  const auth = yield* Auth;
  const session = yield* auth.currentSession.pipe(Effect.option);
  const trackedConnections =
    Option.isSome(session) && auth.takeDocIdsForSessions !== undefined
      ? yield* auth.takeDocIdsForSessions([session.value.sessionId], { peek: true })
      : [];
  const response = yield* auth.handleAuthRequest;
  if (Option.isSome(session) && response.status === 200) {
    yield* tellSessionEnded(session.value.user, session.value.sessionId);
    yield* tellDocRoomsSessionEnded(session.value.sessionId, trackedConnections);
  }
  return response;
});

/**
 * `POST /api/auth/revoke-session`, `/api/auth/revoke-sessions`, and
 * `/api/auth/revoke-other-sessions`: snapshots the user's active session ids
 * and tracked doc connections before delegating to Better Auth, then diffs
 * against the remaining active sessions after a 200 response so every
 * actually-revoked session immediately disconnects from workspace rooms and
 * doc rooms without touching the request body stream.
 */
const revokeSessions = Effect.gen(function* () {
  const auth = yield* Auth;
  const session = yield* auth.currentSession.pipe(Effect.option);

  const beforeSessionIds =
    Option.isSome(session) && auth.listActiveSessionIdsForUser !== undefined
      ? yield* auth.listActiveSessionIdsForUser(session.value.user.id)
      : [];
  const beforeConnections =
    beforeSessionIds.length > 0 && auth.takeDocIdsForSessions !== undefined
      ? yield* auth.takeDocIdsForSessions(beforeSessionIds, { peek: true })
      : [];

  const response = yield* auth.handleAuthRequest;

  if (
    Option.isSome(session) &&
    response.status === 200 &&
    beforeSessionIds.length > 0 &&
    auth.listActiveSessionIdsForUser !== undefined
  ) {
    const afterSessionIds = new Set(yield* auth.listActiveSessionIdsForUser(session.value.user.id));
    const revokedSessionIds = beforeSessionIds.filter((id) => !afterSessionIds.has(id));
    if (revokedSessionIds.length > 0) {
      const revokedSet = new Set(revokedSessionIds);
      for (const sessionId of revokedSessionIds) {
        yield* tellSessionEnded(session.value.user, sessionId);
      }
      yield* tellDocRoomsSessionsEnded(
        revokedSessionIds,
        beforeConnections.filter((conn) => revokedSet.has(conn.sessionId)),
      );
    }
  }
  return response;
});

/**
 * Each route, matched by path (and method where it matters); anything else
 * is 404.
 */
const routeRequest = Effect.gen(function* () {
  const request = yield* HttpServerRequest;
  const { pathname } = new URL(request.originalUrl);
  const isGet = request.method === "GET";

  if (isGet && pathname === "/health") {
    return yield* health;
  }

  // PostHog's reverse proxy forwards no cookie and reads no session: it is
  // matched before anything asks `Auth` (`analytics/ingestProxy.ts`).
  if (isIngestPath(pathname)) {
    return yield* handleIngestRequest;
  }

  // A doc's public page takes its token alone, never a session: it is
  // matched before anything asks `Auth`, so no cookie is ever read.
  if (isGet && isPublicDocPath(pathname)) {
    return yield* handlePublicDocRequest(pathname);
  }

  // Slack's events address checks Slack's signature, never a session: it
  // is matched before anything asks `Auth`.
  if (isSlackPath(pathname)) {
    return yield* handleSlackRequest;
  }

  if (request.method === "POST" && pathname === signOutPath) {
    return yield* signOut;
  }

  if (
    request.method === "POST" &&
    (pathname === revokeSessionPath ||
      pathname === revokeSessionsPath ||
      pathname === revokeOtherSessionsPath)
  ) {
    return yield* revokeSessions;
  }

  if (isAuthPath(pathname)) {
    const auth = yield* Auth;
    return yield* auth.handleAuthRequest;
  }

  if (isGet && pathname === currentUserPath) {
    return yield* currentUser;
  }

  if (isAccountPath(pathname)) {
    const route = routeAccount(request.method, pathname);
    if (route !== undefined) {
      return yield* route;
    }
  }

  if (isPushDevicesPath(pathname)) {
    const route = routePushDevices(request.method, pathname);
    if (route !== undefined) {
      return yield* route;
    }
  }

  if (isWorkspacesPath(pathname)) {
    return yield* handleWorkspacesRequest;
  }

  if (isInvitesPath(pathname)) {
    return yield* handleInvitesRequest;
  }

  if (isDownloadsPath(pathname)) {
    return yield* handleDownloadsRequest;
  }

  if (isGet) {
    // The files every page shares: on a server without sign-in too, since
    // its pages still use them.
    if (pathname === pageStylePath) {
      return pageStyleResponse();
    }
    if (pathname === pageThemePath) {
      return pageThemeResponse();
    }
    if (pathname === pageIconPath) {
      return pageIconResponse();
    }
    if (pathname === appleAppSiteAssociationPath) {
      return yield* appleAppSiteAssociationResponse;
    }
    if (pathname === androidAssetLinksPath) {
      return yield* androidAssetLinksResponse;
    }
    const pageFont = pageFontResponse(pathname);
    if (pageFont !== undefined) {
      return pageFont;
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

/**
 * The Worker's fetch handler. A defect still ends the request as before
 * (the Worker answers 500); error tracking hears of it first, with the
 * route as a template and no session, body or query.
 */
export const handleRequest = Effect.gen(function* () {
  const request = yield* HttpServerRequest;
  return yield* routeRequest.pipe(
    Effect.tapCause((cause) =>
      Cause.hasDies(cause)
        ? Effect.gen(function* () {
            const analytics = yield* Analytics;
            yield* analytics.captureException({
              error: cause,
              properties: {
                route: sanitizeUrlOrPath(new URL(request.originalUrl).pathname),
                method: request.method,
              },
            });
          })
        : Effect.void,
    ),
  );
});
