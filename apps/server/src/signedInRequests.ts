import { InvalidWorkspaceRequest } from "@zeke/shared/Server";
import { docKindsQueryName, parseDocKinds } from "@zeke/shared/docRules";
import { Effect } from "effect";
import * as Headers from "effect/http/Headers";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth } from "./Auth.ts";
import { Channels } from "./Channels.ts";
import { Docs } from "./Docs.ts";
import { privateResponse } from "./jsonRoutes.ts";
import { Workspaces } from "./Workspaces.ts";

/**
 * The checks every channel, doc, and message route starts with, in their order.
 * They live here, not in a route file, so `channelRoutes.ts`, `messageRoutes.ts`,
 * and doc route files share them without importing each other.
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

const invalidDocKinds = new InvalidWorkspaceRequest({
  message: `Name the doc kinds you can open once, like ?${docKindsQueryName}=doc,slides,sheets,whiteboard.`,
});

/**
 * The doc kinds the request's client can open, from its query
 * (`parseDocKinds`): prose docs only when it names none, as older desktop
 * builds and the mobile app do; 400 for a value it cannot read.
 */
export const requestedDocKinds = Effect.gen(function* () {
  const request = yield* HttpServerRequest;
  const kinds = parseDocKinds(new URL(request.originalUrl).searchParams.getAll(docKindsQueryName));
  if (kinds === undefined) {
    return yield* invalidDocKinds;
  }
  return kinds;
});

/**
 * Sign-in with a bearer token only, then the kinds the client can open,
 * then membership and doc access in one query: a doc of another kind is
 * `DocNotFound`.
 */
export const bearerDocAccessWithSession = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const session = yield* (yield* Auth).currentSession;
    const kinds = yield* requestedDocKinds;
    const { access } = yield* (yield* Docs).accessForUser(
      session.user,
      rawWorkspaceId,
      rawDocId,
      kinds,
    );
    return { session, access };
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

/** Sign-in, then membership and channel access in one query, keeping both capabilities. */
export const signedInMemberAndChannel = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    return yield* (yield* Channels).accessForUser(user, rawWorkspaceId, rawChannelId);
  });

/** Sign-in, then membership and channel access in one query. */
export const signedInAccess = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.map(signedInMemberAndChannel(rawWorkspaceId, rawChannelId), ({ access }) => access);

/**
 * Sign-in, then the kinds the client can open, then membership and doc
 * access in one query, keeping both capabilities: every route that names
 * one doc starts here, and a doc of a kind the client did not name is
 * `DocNotFound`, so a client that never asked for decks or workbooks cannot
 * open one by id.
 */
export const signedInMemberAndDoc = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    const kinds = yield* requestedDocKinds;
    return yield* (yield* Docs).accessForUser(user, rawWorkspaceId, rawDocId, kinds);
  });

/** Sign-in, then membership and doc access in one query. */
export const signedInDocAccess = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.map(signedInMemberAndDoc(rawWorkspaceId, rawDocId), ({ access }) => access);
