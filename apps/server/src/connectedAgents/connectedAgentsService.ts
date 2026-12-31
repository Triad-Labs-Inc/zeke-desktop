import type { Database as AuthDatabase } from "@alchemy.run/better-auth";
import { ipv6Groups } from "@zeke/shared/linkPreviewAddresses";
import { RuntimeContext } from "alchemy";
import { type Duration, Effect, type Layer, Option, type Redacted, type Scope } from "effect";
import { HttpServerRequest, toWeb } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { AsyncLocalStorage } from "node:async_hooks";
import { authBasePath } from "../Auth.ts";
import type { DocRooms } from "../DocRooms.ts";
import { readAtMost } from "../files/fileBodies.ts";
import type { PublicFetchDeps } from "../linkPreviews/publicFetch.ts";
import { pageFileResponse } from "../pages.ts";
import {
  agentsApprovePath,
  agentsAuthPaths,
  agentsSignInPath,
  authorizationServerDocument,
  authorizationServerDocumentPaths,
  mcpPath,
  mcpResourceOf,
  protectedResourceDocument,
  protectedResourceDocumentPaths,
} from "./agentAddresses.ts";
import { approvalScriptPath } from "./approvalPages.ts";
import {
  type ApprovalPage,
  type ApprovalsDeps,
  makeApprovals,
  problemAnswer,
} from "./approvals.ts";
import { approvalScript } from "./approvalScript.ts";
import type { AgentSpaceWritesDeps } from "./agentSpaceWrites.ts";
import { baseAgentScopes, requestedAgentScopes } from "./agentScopes.ts";
import type { AgentSendingDeps } from "./agentSending.ts";
import { makeAgentSettingsRoutes } from "./agentSettingsRoutes.ts";
import { newAppFromHeader } from "./clientDiscovery.ts";
import { makeClientDocuments } from "./clientDocuments.ts";
import { readClientMetadata } from "./clientMetadata.ts";
import type { ConnectedAgentsService } from "./ConnectedAgents.ts";
import { makeMcpRoute } from "./mcpRoute.ts";

/**
 * The routes of connected agents, when they are on. Better Auth's plugins
 * do the OAuth work (`agentsBetterAuth.ts`), behind this gate: only the
 * routes here reach them, each with only what it needs. The pages where a
 * person decides are ours (`approvals.ts`). An app's own
 * requests (registering, tokens) arrive without the browser's cookies, so
 * nobody's session can ever count there, and any web page may send them.
 *
 * Never log an address with its query, a body, or an app's name.
 */

/** Whether a network address may send now; it is only counted, never kept. */
export type AllowsAddress = (address: string) => Effect.Effect<boolean>;

export interface ConnectedAgentsDeps
  extends
    Pick<PublicFetchDeps, "fetch" | "resolve">,
    Pick<ApprovalsDeps, "database" | "currentSession"> {
  readonly authDatabase: Layer.Layer<AuthDatabase>;
  readonly secret: Redacted.Redacted;
  readonly publicOrigin: string;
  readonly allowsRegistration: AllowsAddress;
  readonly allowsRequest: AllowsAddress;
  /** Whether a connection, by its id, may call the MCP server now. */
  readonly allowsCall: (connectionId: string) => Effect.Effect<boolean>;
  /** How an agent's message is sent, and how often. */
  readonly sending: AgentSendingDeps;
  /** What a doc's room holds now. */
  readonly readSnapshot: DocRooms["Service"]["readSnapshot"];
  /** What a change to a doc goes through. */
  readonly services: AgentSpaceWritesDeps["services"];
  /** Whether an address may have another token looked up: far more than `allowsRequest`. */
  readonly allowsLookup: AllowsAddress;
  /** Another limit for one MCP request than ours, for tests. */
  readonly mcpTimeout?: Duration.Input;
}

const bodyMaxBytes = 16 * 1024;
const approvalMaxBytes = 64 * 1024;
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
      "access-control-allow-headers":
        "authorization, content-type, accept, mcp-protocol-version, mcp-method, mcp-name, mcp-session-id, last-event-id",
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

/** The body when it fits, without a byte when there is none, else `undefined`. */
const readBody = (maxBytes: number) =>
  Effect.gen(function* () {
    const web = yield* toWeb(yield* HttpServerRequest).pipe(Effect.option);
    if (Option.isNone(web) || web.value.body === null) {
      return new Uint8Array();
    }
    return Option.getOrUndefined(yield* readAtMost(web.value.body, maxBytes));
  });

export type ReadBody = typeof readBody;

const parseJson = (bytes: Uint8Array): unknown => {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
};

/** GET and DELETE are the stream and the session of other servers; ours says it has neither. */
const mcpMethods = new Set(["POST", "GET", "DELETE"]);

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

/** Better Auth's own page for a request with nowhere safe to send the app its error. */
const errorPath = `${authBasePath}/error`;

const showPage = ({ status, html }: ApprovalPage) =>
  pageFileResponse(html, "text/html; charset=utf-8").pipe(HttpServerResponse.setStatus(status));

const answerScript = (body: object, status: number) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: notStored });

export const makeConnectedAgents = (deps: ConnectedAgentsDeps): ConnectedAgentsService => {
  const { publicOrigin } = deps;
  const clientDocument = makeClientDocuments({
    fetch: deps.fetch,
    resolve: deps.resolve,
    ownHost: new URL(publicOrigin).hostname,
  });

  // The connection a person just approved, for the Better Auth call that
  // makes its code: the plugin asks for it in a callback with no request.
  const approved = new AsyncLocalStorage<string>();

  // Kept once made, and made again when the request making it was cut
  // short: a promise of a request that ended never settles on Workers.
  const make = Effect.promise(() => import("./agentsBetterAuth.ts")).pipe(
    Effect.flatMap(({ makeAgentsBetterAuth }) =>
      makeAgentsBetterAuth(deps.authDatabase, {
        secret: deps.secret,
        publicOrigin,
        clientDocument,
        approvedConnection: () => approved.getStore(),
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
  const ask = (path: string, init: RequestInit, connectionId?: string) =>
    Effect.gen(function* () {
      const auth = yield* (yield* betterAuth).auth;
      const send = () => auth.handler(new Request(`${publicOrigin}${path}`, init));
      return yield* Effect.tryPromise(() =>
        connectionId === undefined ? send() : approved.run(connectionId, send),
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
      return showPage(problemAnswer("tooMany"));
    }
    const request = yield* HttpServerRequest;
    const query = authorizeQuery(new URL(request.originalUrl).search, mcpResourceOf(publicOrigin));
    if (query === undefined) {
      return showPage(problemAnswer("broken"));
    }
    const cookie = request.headers["cookie"];
    const answer = yield* ask(`${agentsAuthPaths.authorize}?${query}`, {
      headers: {
        accept: "text/html",
        [newAppFromHeader]: from,
        ...(cookie === undefined ? {} : { cookie }),
      },
    });
    if (answer.status >= 400) {
      return showPage(
        problemAnswer(
          answer.status === 429 ? "tooMany" : answer.status < 500 ? "broken" : "unavailable",
        ),
      );
    }
    const to = answer.headers.get("location");
    return to !== null && new URL(to, publicOrigin).href.startsWith(`${publicOrigin}${errorPath}?`)
      ? showPage(problemAnswer("broken"))
      : HttpServerResponse.fromWeb(answer).pipe(HttpServerResponse.setHeaders(notStored));
  });

  const approvals = makeApprovals({
    database: deps.database,
    secret: deps.secret,
    currentSession: deps.currentSession,
    startAgainAt: (request) => {
      const query = authorizeQuery(request.toString(), mcpResourceOf(publicOrigin));
      // Better Auth takes no bare `*` in an address to come back to.
      return query && `${agentsAuthPaths.authorize}?${query.replaceAll("*", "%2A")}`;
    },
    answer: ({ request, approved: yes }) =>
      Effect.gen(function* () {
        const { headers } = yield* HttpServerRequest;
        const answer = yield* ask(
          `${authBasePath}/oauth2/consent`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json",
              origin: publicOrigin,
              cookie: headers["cookie"] ?? "",
            },
            body: JSON.stringify({
              accept: yes !== undefined,
              oauth_query: request,
              ...(yes === undefined ? {} : { scope: yes.scopes.join(" ") }),
            }),
          },
          yes?.connectionId,
        );
        const said: unknown = yield* Effect.promise(() => answer.json().catch(() => undefined));
        const url: unknown = Reflect.get(Object(said), "url");
        return answer.ok && typeof url === "string" ? url : undefined;
      }),
  });

  /** A page of the approval, for a browser that may still ask. */
  const approvalRoute = (
    pageOf: (search: string) => Effect.Effect<ApprovalPage, never, HttpServerRequest | Scope.Scope>,
  ) =>
    Effect.gen(function* () {
      if (!(yield* deps.allowsRequest(yield* counted))) {
        return showPage(problemAnswer("tooMany"));
      }
      const { originalUrl } = yield* HttpServerRequest;
      return showPage(yield* pageOf(new URL(originalUrl, publicOrigin).search));
    }).pipe(Effect.scoped);
  const signInPage = approvalRoute(approvals.signInPage);
  const approvalPage = approvalRoute(approvals.approvalPage);
  const approvalScriptFile = Effect.succeed(
    pageFileResponse(approvalScript, "text/javascript; charset=utf-8"),
  );

  const decide = Effect.gen(function* () {
    if (!(yield* deps.allowsRequest(yield* counted))) {
      return answerScript({ message: "Too many requests. Try again in a minute." }, tooMany.status);
    }
    // Only our own page may send a person's choice.
    const { headers } = yield* HttpServerRequest;
    if (
      headers["origin"] !== publicOrigin ||
      !/^application\/json\s*(?:;|$)/i.test(headers["content-type"] ?? "")
    ) {
      return answerScript({ message: "Open this page again from the app." }, 403);
    }
    const body = yield* readBody(approvalMaxBytes);
    const answer = yield* approvals.decide(body === undefined ? undefined : parseJson(body));
    return answerScript(answer.body, answer.status);
  }).pipe(Effect.scoped);

  const register = Effect.gen(function* () {
    if (!(yield* deps.allowsRegistration(yield* counted))) {
      return json({ error: "temporarily_unavailable" }, tooMany.status, tooMany.headers);
    }
    const body = yield* readBody(bodyMaxBytes);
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
      const body = yield* readBody(bodyMaxBytes);
      if (body === undefined || body.length === 0) {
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

  const settingsRoute = makeAgentSettingsRoutes(deps);
  const mcp = makeMcpRoute({
    database: deps.database,
    publicOrigin,
    allowsRequest: deps.allowsRequest,
    allowsCall: deps.allowsCall,
    sending: deps.sending,
    readSnapshot: deps.readSnapshot,
    services: deps.services,
    allowsLookup: deps.allowsLookup,
    timeout: deps.mcpTimeout ?? "30 seconds",
    readBody,
    from: counted,
  });

  const pages = new Map([
    [agentsAuthPaths.authorize, authorize],
    [agentsSignInPath, signInPage],
    [agentsApprovePath, approvalPage],
    [approvalScriptPath, approvalScriptFile],
  ]);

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
      if (pathname === mcpPath) {
        return method === "OPTIONS"
          ? Effect.succeed(preflight("POST"))
          : mcpMethods.has(method)
            ? mcp
            : undefined;
      }
      const page = pages.get(pathname);
      if (method === "GET" && page !== undefined) {
        return page;
      }
      if (method === "POST" && pathname === agentsApprovePath) {
        return decide;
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
        : method === "POST" && post !== undefined
          ? post
          : settingsRoute(method, pathname);
    },
  };
};
