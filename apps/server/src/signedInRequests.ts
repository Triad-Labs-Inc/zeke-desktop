import { Effect } from "effect";
import * as Headers from "effect/http/Headers";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth } from "./Auth.ts";
import { Channels } from "./Channels.ts";
import { privateResponse } from "./jsonRoutes.ts";
import { Workspaces } from "./Workspaces.ts";

/**
 * The checks every channel and message route starts with, in their order.
 * They live here, not in a route file, so `channelRoutes.ts` and
 * `messageRoutes.ts` share them without importing each other.
 */

/**
 * `effect` with the request's cookies removed, so only a bearer token signs
 * it in: the rule of the live routes (`liveRoutes.ts`, and a doc's live
 * routes in `docRoutes.ts`). A page on another site can open a WebSocket
 * to this server and the browser would send its cookies, which the CSRF
 * rule of the JSON routes cannot stop for an upgrade; it cannot set an
 * `Authorization` header.
 */
export const withoutCookies = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest;
    return yield* effect.pipe(
      Effect.provideService(
        HttpServerRequest,
        request.modify({ headers: Headers.remove(request.headers, "cookie") }),
      ),
    );
  });

/** Sign-in with a bearer token only, then membership: the member and the session they signed in with. */
export const bearerMemberWithSession = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const session = yield* (yield* Auth).currentSession;
    const member = yield* (yield* Workspaces).memberOf(session.user, rawWorkspaceId);
    return { session, member };
  }).pipe(withoutCookies);

/**
 * `undefined` when the request is a WebSocket upgrade; else the 426 answer
 * a live route returns instead.
 */
export const requireWebSocketUpgrade = Effect.gen(function* () {
  const request = yield* HttpServerRequest;
  if ((request.headers["upgrade"] ?? "").toLowerCase() === "websocket") {
    return undefined;
  }
  return HttpServerResponse.text("This route needs a WebSocket upgrade.", {
    status: 426,
    headers: { ...privateResponse.headers, upgrade: "websocket" },
  });
});

/** Sign-in, then membership of the workspace the path names. */
export const signedInMember = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    return yield* (yield* Workspaces).memberOf(user, rawWorkspaceId);
  });

/** Sign-in, membership, then the channel check for the channel the path names. */
export const signedInAccess = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    return yield* (yield* Channels).accessTo(member, rawChannelId);
  });
