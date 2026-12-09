import { LiveChecked } from "@zeke/shared";
import { Effect } from "effect";
import * as Headers from "effect/http/Headers";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth } from "./Auth.ts";
import { answerFailures, privateResponse, requireJsonContentType } from "./jsonRoutes.ts";
import { liveClientHeader } from "./live/roomProtocol.ts";
import { Rooms } from "./Rooms.ts";
import { RoutingNotes } from "./RoutingNotes.ts";
import { Workspaces } from "./Workspaces.ts";

/**
 * The live routes, under `/api/workspaces/<id>`; `workspaceRoutes.ts`
 * matches the paths.
 *
 * - `GET live` with `Upgrade: websocket`: the workspace's live connection
 *   (`liveSocketPath`). The answer is the room's 101.
 * - `POST live/check`: reads the person's note again and hands it to the
 *   room (`liveCheckPath`); answers `LiveChecked`.
 *
 * Both check in the usual order: sign-in, then `Workspaces.memberOf`, then
 * the request itself (the upgrade header, or the JSON content type), with
 * the usual answers, so the room is reached only for a member.
 *
 * Both take the session from the `Authorization: Bearer` header only, never
 * from a cookie. A page on another site can open a WebSocket to this server
 * and the browser would send its cookies, which the CSRF rule of the JSON
 * routes (`jsonRoutes.ts`) cannot stop for an upgrade; it cannot set an
 * `Authorization` header.
 */

const encodeLiveChecked = HttpServerResponse.schemaJson(LiveChecked);

/** `effect` with the request's cookies removed, so only a bearer token signs it in. */
const withoutCookies = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest;
    return yield* effect.pipe(
      Effect.provideService(
        HttpServerRequest,
        request.modify({ headers: Headers.remove(request.headers, "cookie") }),
      ),
    );
  });

/** Sign-in with a bearer token, then membership: the member and the session they signed in with. */
const signedInMemberWithSession = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const session = yield* (yield* Auth).currentSession;
    const member = yield* (yield* Workspaces).memberOf(session.user, rawWorkspaceId);
    return { session, member };
  }).pipe(withoutCookies);

/** `GET /api/workspaces/<id>/live`. */
const openLiveConnection = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const { session, member } = yield* signedInMemberWithSession(rawWorkspaceId);
    const request = yield* HttpServerRequest;
    if ((request.headers["upgrade"] ?? "").toLowerCase() !== "websocket") {
      return HttpServerResponse.text("This route needs a WebSocket upgrade.", {
        status: 426,
        headers: { ...privateResponse.headers, upgrade: "websocket" },
      });
    }
    const client =
      (request.headers[liveClientHeader] ?? "").toLowerCase() === "mobile" ? "mobile" : "desktop";
    const note = yield* (yield* RoutingNotes).forMember(member);
    return yield* (yield* Rooms).connect({
      workspaceId: member.workspaceId,
      note,
      sessionId: session.sessionId,
      sessionExpiresAt: session.expiresAt.getTime(),
      client,
    });
  });

/** `POST /api/workspaces/<id>/live/check`. */
const checkLiveConnection = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const { session, member } = yield* signedInMemberWithSession(rawWorkspaceId);
    yield* requireJsonContentType;
    const note = yield* (yield* RoutingNotes).forMember(member);
    yield* (yield* Rooms).check(member.workspaceId, {
      note,
      sessionId: session.sessionId,
      sessionExpiresAt: session.expiresAt.getTime(),
    });
    return yield* encodeLiveChecked({ _tag: "LiveChecked" }, privateResponse);
  });

/**
 * The route for `method` and the segments after `/api/workspaces/<id>/`,
 * which start with `live`, with its failures answered, or `undefined` when
 * there is none.
 */
export const routeLive = (method: string, workspaceId: string, item: string | undefined) => {
  if (item === undefined) {
    return method === "GET" ? answerFailures(openLiveConnection(workspaceId)) : undefined;
  }
  if (item === "check") {
    return method === "POST" ? answerFailures(checkLiveConnection(workspaceId)) : undefined;
  }
  return undefined;
};
