import type { Database as AuthDatabase } from "@alchemy.run/better-auth";
import { ipv6Groups } from "@zeke/shared/linkPreviewAddresses";
import { RuntimeContext } from "alchemy";
import { Effect, type Layer, Option, type Redacted } from "effect";
import { HttpServerRequest, toWeb } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { readAtMost } from "../files/fileBodies.ts";
import type { PublicFetchDeps } from "../linkPreviews/publicFetch.ts";
import {
  agentsAuthPaths,
  authorizationServerDocument,
  authorizationServerDocumentPaths,
  mcpResourceOf,
  protectedResourceDocument,
  protectedResourceDocumentPaths,
} from "./agentAddresses.ts";
import { baseAgentScopes, requestedAgentScopes } from "./agentScopes.ts";
import { newAppFromHeader } from "./clientDiscovery.ts";
import { makeClientDocuments } from "./clientDocuments.ts";
import { readClientMetadata } from "./clientMetadata.ts";
import type { ConnectedAgentsService } from "./ConnectedAgents.ts";

/**
 * The routes of connected agents, when they are on. Better Auth's plugins
 * do the OAuth work (`agentsBetterAuth.ts`), behind this gate: only the
 * routes here reach them, each with only what it needs. An app's own
 * requests (registering, tokens) arrive without the browser's cookies, so
 * nobody's session can ever count there, and any web page may send them.
 *
 * Never log an address with its query, a body, or an app's name.
 */

/** Whether a network address may send now; it is only counted, never kept. */
type AllowsAddress = (address: string) => Effect.Effect<boolean>;

export interface ConnectedAgentsDeps extends Pick<PublicFetchDeps, "fetch" | "resolve"> {
  readonly authDatabase: Layer.Layer<AuthDatabase>;
  readonly secret: Redacted.Redacted;
  readonly publicOrigin: string;
  readonly allowsRegistration: AllowsAddress;
  readonly allowsRequest: AllowsAddress;
}

const bodyMaxBytes = 16 * 1024;
const queryMaxLength = 8 * 1024;

/** No cookie is ever read behind these, so any web page may read the answers. */
const openToAll = { "access-control-allow-origin": "*" };
const notStored = { "cache-control": "no-store" };

const json = (body: unknown, status = 200, headers: Record<string, string> = notStored) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: { ...openToAll, ...headers } });

const documentRoute = (document: object) =>
  Effect.succeed(json(document, 200, { "cache-control": "public, max-age=300" }));

const preflight = (methods: string) =>
  HttpServerResponse.empty({
    status: 204,
    headers: {
      ...openToAll,
      "access-control-allow-methods": methods,
      // Named, because `*` does not cover `authorization`.
      "access-control-allow-headers": "authorization, content-type, mcp-protocol-version",
      "access-control-max-age": "86400",
    },
  });

const tooMany = { status: 429, headers: { ...notStored, "retry-after": "60" } };

/**
 * What a request is counted by: its network address, an IPv6 one by its
 * first half, since one home or server has all the addresses of the rest.
 */
export const countedAddress = (address: string | undefined): string => {
  const groups = address === undefined ? undefined : ipv6Groups(address);
  return groups === undefined ? (address ?? "unknown") : groups.slice(0, 4).join(":");
};

const counted = Effect.map(HttpServerRequest, (request) =>
  countedAddress(request.headers["cf-connecting-ip"]),
);

/** The body when it fits, else `undefined`. */
const readBody = Effect.gen(function* () {
  const web = yield* toWeb(yield* HttpServerRequest).pipe(Effect.option);
  if (Option.isNone(web) || web.value.body === null) {
    return undefined;
  }
  return Option.getOrUndefined(yield* readAtMost(web.value.body, bodyMaxBytes));
});

const parseJson = (bytes: Uint8Array): unknown => {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
};

const authorizeParameters = [
  "response_type",
  "client_id",
  "redirect_uri",
  "state",
  "code_challenge",
  "code_challenge_method",
  "resource",
] as const;

/**
 * The query Better Auth gets for a sign-in request, or `undefined` when it
 * is too long or gives something twice. Whatever the app asked, the person
 * is always shown the page to approve (`prompt=consent`): a connection may
 * only be made or changed by their click.
 */
export const authorizeQuery = (search: string, resource: string): string | undefined => {
  if (search.length > queryMaxLength) {
    return undefined;
  }
  const given = new URLSearchParams(search);
  const query = new URLSearchParams();
  for (const name of authorizeParameters) {
    const values = given.getAll(name);
    if (values.length > 1) {
      return undefined;
    }
    if (values[0] !== undefined) {
      query.set(name, values[0]);
    }
  }
  if (!query.has("resource")) {
    query.set("resource", resource);
  }
  query.set("scope", requestedAgentScopes(given.get("scope")).join(" "));
  query.set("prompt", "consent");
  return query.toString();
};

export const makeConnectedAgents = (deps: ConnectedAgentsDeps): ConnectedAgentsService => {
  const { publicOrigin } = deps;
  const clientDocument = makeClientDocuments({
    fetch: deps.fetch,
    resolve: deps.resolve,
    ownHost: new URL(publicOrigin).hostname,
  });

  // Kept once made, and made again when the request making it was cut
  // short: a promise of a request that ended never settles on Workers.
  const make = Effect.promise(() => import("./agentsBetterAuth.ts")).pipe(
    Effect.flatMap(({ makeAgentsBetterAuth }) =>
      makeAgentsBetterAuth(deps.authDatabase, {
        secret: deps.secret,
        publicOrigin,
        clientDocument,
        allowsNewApp: (address) => Effect.runPromise(deps.allowsRegistration(address)),
      }),
    ),
  );
  let made: Effect.Success<typeof make> | undefined;
  const betterAuth = Effect.suspend(() =>
    made === undefined
      ? Effect.tap(make, (instance) => Effect.sync(() => (made = instance)))
      : Effect.succeed(made),
  );

  /** Better Auth's answer to a request built here, never the one that came. */
  const ask = (path: string, init: RequestInit) =>
    Effect.gen(function* () {
      const auth = yield* (yield* betterAuth).auth;
      return yield* Effect.tryPromise(() =>
        auth.handler(new Request(`${publicOrigin}${path}`, init)),
      );
    }).pipe(
      Effect.provide(RuntimeContext.phantom),
      Effect.catch(() =>
        // A fixed sentence, never the cause: it could hold a token's hash.
        Effect.logWarning("Better Auth for connected agents failed.").pipe(
          Effect.as(Response.json({ error: "server_error" }, { status: 500 })),
        ),
      ),
    );

  const authorize = Effect.gen(function* () {
    const from = yield* counted;
    if (!(yield* deps.allowsRequest(from))) {
      return HttpServerResponse.text("Too many requests. Try again in a minute.", tooMany);
    }
    const request = yield* HttpServerRequest;
    const query = authorizeQuery(new URL(request.originalUrl).search, mcpResourceOf(publicOrigin));
    if (query === undefined) {
      return HttpServerResponse.text(
        "This request is not valid. Go back to the app and try again.",
        {
          status: 400,
          headers: notStored,
        },
      );
    }
    const cookie = request.headers["cookie"];
    const answer = yield* ask(`${agentsAuthPaths.authorize}?${query}`, {
      headers: {
        accept: "text/html",
        [newAppFromHeader]: from,
        ...(cookie === undefined ? {} : { cookie }),
      },
    });
    return HttpServerResponse.fromWeb(answer).pipe(HttpServerResponse.setHeaders(notStored));
  });

  const register = Effect.gen(function* () {
    if (!(yield* deps.allowsRegistration(yield* counted))) {
      return json({ error: "temporarily_unavailable" }, tooMany.status, tooMany.headers);
    }
    const body = yield* readBody;
    const metadata = readClientMetadata(body === undefined ? undefined : parseJson(body));
    if ("error" in metadata) {
      return json(metadata, 400);
    }
    const answer = yield* ask(agentsAuthPaths.register, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(metadata),
    });
    const registered: unknown = yield* Effect.promise(() => answer.json().catch(() => ({})));
    // Better Auth lists every scope an app may ever ask for; an app that
    // asked for them all at its first sign-in would be asking for more.
    return json(
      answer.ok ? { ...Object(registered), scope: baseAgentScopes.join(" ") } : registered,
      answer.status,
    );
  });

  const tokenRoute = (path: string) =>
    Effect.gen(function* () {
      if (!(yield* deps.allowsRequest(yield* counted))) {
        return json({ error: "temporarily_unavailable" }, tooMany.status, tooMany.headers);
      }
      const body = yield* readBody;
      if (body === undefined) {
        return json({ error: "invalid_request" }, 400);
      }
      const { headers } = yield* HttpServerRequest;
      const answer = yield* ask(path, {
        method: "POST",
        headers: {
          "content-type": headers["content-type"] ?? "",
          accept: "application/json",
          ...(headers["authorization"] === undefined
            ? {}
            : { authorization: headers["authorization"] }),
        },
        body: new Uint8Array(body),
      });
      return HttpServerResponse.fromWeb(answer).pipe(
        HttpServerResponse.setHeaders({ ...openToAll, ...notStored }),
      );
    });

  const authorizationServer = documentRoute(authorizationServerDocument(publicOrigin));
  const protectedResource = documentRoute(protectedResourceDocument(publicOrigin));
  const token = tokenRoute(agentsAuthPaths.token);
  const revoke = tokenRoute(agentsAuthPaths.revoke);

  return {
    route: (method, pathname) => {
      const document = authorizationServerDocumentPaths.has(pathname)
        ? authorizationServer
        : protectedResourceDocumentPaths.has(pathname)
          ? protectedResource
          : undefined;
      if (document !== undefined) {
        return method === "GET"
          ? document
          : method === "OPTIONS"
            ? Effect.succeed(preflight("GET"))
            : undefined;
      }
      if (method === "GET" && pathname === agentsAuthPaths.authorize) {
        return authorize;
      }
      const post =
        pathname === agentsAuthPaths.register
          ? register
          : pathname === agentsAuthPaths.token
            ? token
            : pathname === agentsAuthPaths.revoke
              ? revoke
              : undefined;
      return post !== undefined && method === "OPTIONS"
        ? Effect.succeed(preflight("POST"))
        : method === "POST"
          ? post
          : undefined;
    },
  };
};
