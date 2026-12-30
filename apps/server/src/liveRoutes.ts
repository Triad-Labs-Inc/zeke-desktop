import { LiveChecked } from "@zeke/shared/Server";
import { Effect } from "effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { answerFailures, privateResponse, requireJsonContentType } from "./jsonRoutes.ts";
import { liveClientHeader } from "./live/roomProtocol.ts";
import { Rooms } from "./Rooms.ts";
import { RoutingNotes } from "./RoutingNotes.ts";
import { bearerMemberWithSession, requireWebSocketUpgrade } from "./signedInRequests.ts";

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
 * from a cookie (`withoutCookies` in `signedInRequests.ts` says why).
 */

const encodeLiveChecked = HttpServerResponse.schemaJson(LiveChecked);

/** `GET /api/workspaces/<id>/live`. */
const openLiveConnection = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const { session, member } = yield* bearerMemberWithSession(rawWorkspaceId);
    const notUpgrade = yield* requireWebSocketUpgrade;
    if (notUpgrade !== undefined) {
      return notUpgrade;
    }
    const request = yield* HttpServerRequest;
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
    const { session, member } = yield* bearerMemberWithSession(rawWorkspaceId);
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
