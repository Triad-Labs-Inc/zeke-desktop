import type { ConnectionToolHints } from "@zeke/shared/connectionRules";
import { Effect, Layer, Schema } from "effect";
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { SystemBrowser } from "../src/main/accounts/Accounts.ts";
import type { AddressRules } from "../src/main/connections/remote/remoteAddress.ts";
import {
  RemoteApps,
  RemoteAppsListener,
  type RemoteAppsSettings,
} from "../src/main/connections/remote/RemoteApps.ts";
import {
  type OAuthSignIn,
  type RemoteSignIn,
  SignInKeeper,
  SignInKeeperFailed,
  SignInReplaced,
} from "../src/main/connections/remote/SignInKeeper.ts";

/**
 * An app with its sign-in server on this computer, over real HTTP, so that what
 * reached it can be counted, and a keeper and a browser that stand in for ours.
 */

const readBody = async (request: IncomingMessage) => {
  const chunks: Array<Buffer> = [];
  for await (const chunk of request as AsyncIterable<Buffer>) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
};

const json = (
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) => {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(body));
};

const JsonObject = Schema.Record(Schema.String, Schema.Unknown);
const decodeJsonObject = Schema.decodeSync(Schema.fromJsonString(JsonObject));

const RpcMessage = Schema.Struct({
  id: Schema.optional(Schema.Union([Schema.String, Schema.Finite])),
  method: Schema.optional(Schema.String),
  params: Schema.optional(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      cursor: Schema.optional(Schema.String),
      requestId: Schema.optional(Schema.String),
      arguments: Schema.optional(JsonObject),
    }),
  ),
});
type RpcMessage = typeof RpcMessage.Type;
const decodeRpcMessage = Schema.decodeSync(Schema.fromJsonString(RpcMessage));

export const makeFakeApp = async () => {
  const state = {
    /** Each request, as `POST /token`, in the order it came. */
    requests: [] as Array<string>,
    /** Names of the tools whose call arrived, once for each time. */
    calls: [] as Array<string>,
    /** How often its tools were asked for, also where `intercept` answered. */
    lists: 0,
    cancelled: [] as Array<string>,
    pingReplies: 0,
    accessTokens: new Set<string>(),
    refreshTokens: new Set<string>(),
    revoked: [] as Array<string>,
    sessions: new Set<string>(),
    registrations: [] as Array<Readonly<Record<string, unknown>>>,
    tokenRequests: [] as Array<URLSearchParams>,
    toolPages: [["echo"]] as Array<Array<string>>,
    toolTitles: new Map<string, string>(),
    toolDescriptions: new Map<string, string>(),
    toolAnnotations: new Map<string, ConnectionToolHints | undefined>(),
    needsSignIn: true,
    /** What it says of itself, and whether it has a stream to do it on. */
    saysItTellsOfChanges: true,
    hasNotices: true,
    serverInfo: { name: "Fake", version: "1" } as Record<string, string>,
    expiresIn: 3_600 as number | undefined,
    /** Takes over a request before the app looks at it; `true` when it answered. */
    intercept: undefined as
      | ((
          request: IncomingMessage,
          response: ServerResponse,
          body: string,
          proceed?: () => void,
        ) => boolean)
      | undefined,
    metadata: {} as Record<string, unknown>,
    resource: {} as Record<string, unknown>,
    challenges: new Map<string, string>(),
  };
  const notices = new Set<ServerResponse>();
  let origin = "";

  const giveTokens = (response: ServerResponse) => {
    const access = `access-${randomUUID()}`;
    const refresh = `refresh-${randomUUID()}`;
    state.accessTokens.add(access);
    state.refreshTokens.add(refresh);
    json(response, 200, {
      access_token: access,
      refresh_token: refresh,
      token_type: "Bearer",
      ...(state.expiresIn === undefined ? {} : { expires_in: state.expiresIn }),
    });
  };

  const answerToken = (response: ServerResponse, body: string) => {
    const params = new URLSearchParams(body);
    state.tokenRequests.push(params);
    if (params.get("grant_type") === "refresh_token") {
      // Used once: the token that comes back a second time is refused.
      if (!state.refreshTokens.delete(params.get("refresh_token") ?? "")) {
        json(response, 400, { error: "invalid_grant" });
        return;
      }
      giveTokens(response);
      return;
    }
    const challenge = createHash("sha256")
      .update(params.get("code_verifier") ?? "")
      .digest("base64url");
    const code = params.get("code") ?? "";
    if (state.challenges.get(code) !== challenge) {
      json(response, 400, { error: "invalid_grant" });
      return;
    }
    state.challenges.delete(code);
    giveTokens(response);
  };

  const answerCall = (response: ServerResponse, message: RpcMessage) => {
    const tool = message.params?.name ?? "";
    state.calls.push(tool);
    const result = (text: string) => ({
      jsonrpc: "2.0",
      id: message.id,
      result: { content: [{ type: "text", text }] },
    });
    const stream = () => response.writeHead(200, { "content-type": "text/event-stream" });
    switch (tool) {
      case "drop":
        response.destroy();
        return;
      case "drop_stream":
        // An event id invites the client to resume.
        stream();
        response.write("id: 1\ndata:\n\n");
        setTimeout(() => response.end(), 20);
        return;
      case "stream":
        stream();
        response.write(
          `data: ${JSON.stringify({ jsonrpc: "2.0", id: "ask", method: "ping" })}\n\n`,
        );
        setTimeout(() => response.end(`data: ${JSON.stringify(result("streamed"))}\n\n`), 20);
        return;
      case "nag":
        stream();
        for (let ask = 0; ask < 50; ask += 1) {
          response.write(
            `data: ${JSON.stringify({ jsonrpc: "2.0", id: `ask-${ask}`, method: "ping" })}\n\n`,
          );
        }
        return;
      case "rename":
        stream();
        for (const event of [
          { jsonrpc: "2.0", method: "notifications/tools/list_changed" },
          { jsonrpc: "2.0", method: "notifications/tools/list_changed" },
          result("renamed"),
        ]) {
          response.write(`data: ${JSON.stringify(event)}\n\n`);
        }
        response.end();
        return;
      case "hang":
        stream();
        response.write(": still here\n\n");
        return;
      case "broken":
        json(response, 502, { error: "bad gateway" });
        return;
      case "forbidden":
        json(response, 403, { error: "no" });
        return;
      case "huge":
        json(response, 200, result("x".repeat(9 * 1024 * 1024)));
        return;
      case "rpc_error":
        json(response, 200, {
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32_000, message: "The board is locked." },
        });
        return;
      case "odd_output":
        json(response, 200, {
          jsonrpc: "2.0",
          id: message.id,
          result: { content: [], structuredContent: { any: "thing" }, isError: true },
        });
        return;
      default:
        json(response, 200, result(JSON.stringify(message.params?.arguments ?? {})));
    }
  };

  const answerMcp = (request: IncomingMessage, response: ServerResponse, body: string) => {
    const token = (request.headers.authorization ?? "").replace("Bearer ", "");
    if (state.needsSignIn && !state.accessTokens.has(token)) {
      response.writeHead(401, {
        "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
      });
      response.end();
      return;
    }
    if (request.method === "GET") {
      if (!state.hasNotices) {
        response.writeHead(405).end();
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(": open\n\n");
      notices.add(response);
      return;
    }
    const message = decodeRpcMessage(body);
    if (message.method === "initialize") {
      const session = randomUUID();
      state.sessions.add(session);
      json(
        response,
        200,
        {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: state.saysItTellsOfChanges ? { listChanged: true } : {} },
            serverInfo: state.serverInfo,
          },
        },
        { "mcp-session-id": session },
      );
      return;
    }
    const session = request.headers["mcp-session-id"];
    if (typeof session !== "string" || !state.sessions.has(session)) {
      json(response, 404, { error: "no session" });
      return;
    }
    if (message.method === undefined) {
      state.pingReplies += 1;
    }
    if (message.method === "notifications/cancelled") {
      state.cancelled.push(message.params?.requestId ?? "");
    }
    if (message.id === undefined || message.method === undefined) {
      response.writeHead(202).end();
      return;
    }
    if (message.method === "tools/list") {
      const page = Number(message.params?.cursor ?? 0);
      json(response, 200, {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          tools: (state.toolPages[page] ?? []).map((name) => {
            const title = state.toolTitles.get(name);
            const annotations = state.toolAnnotations.get(name);
            return {
              name,
              ...(title === undefined ? {} : { title }),
              description: state.toolDescriptions.get(name) ?? `About ${name.slice(0, 20)}`,
              inputSchema: { type: "object" },
              ...(annotations === undefined ? {} : { annotations }),
            };
          }),
          ...(page + 1 < state.toolPages.length ? { nextCursor: String(page + 1) } : {}),
        },
      });
      return;
    }
    answerCall(response, message);
  };

  const answer = async (request: IncomingMessage, response: ServerResponse) => {
    const body = await readBody(request);
    const { pathname } = new URL(request.url ?? "/", origin);
    state.requests.push(`${request.method} ${pathname}`);
    if (body.includes('"tools/list"')) state.lists += 1;
    const respond = () => {
      switch (pathname) {
        case "/.well-known/oauth-protected-resource":
          json(response, 200, {
            resource: `${origin}/mcp`,
            authorization_servers: [origin],
            ...state.resource,
          });
          return;
        case "/.well-known/oauth-authorization-server":
          json(response, 200, {
            issuer: origin,
            authorization_endpoint: `${origin}/authorize`,
            token_endpoint: `${origin}/token`,
            registration_endpoint: `${origin}/register`,
            revocation_endpoint: `${origin}/revoke`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
            scopes_supported: ["email", "offline_access"],
            authorization_response_iss_parameter_supported: true,
            ...state.metadata,
          });
          return;
        case "/register": {
          const wanted = decodeJsonObject(body);
          state.registrations.push(wanted);
          json(response, 201, { ...wanted, client_id: `client-${state.registrations.length}` });
          return;
        }
        case "/token":
          answerToken(response, body);
          return;
        case "/revoke":
          state.revoked.push(new URLSearchParams(body).get("token") ?? "");
          response.writeHead(200).end();
          return;
        case "/mcp":
          answerMcp(request, response, body);
          return;
        default:
          json(response, 404, {});
      }
    };
    if (state.intercept?.(request, response, body, respond) === true) {
      return;
    }
    respond();
  };

  const server = createServer((request, response) => {
    answer(request, response).catch(() => response.destroy());
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  origin = `http://127.0.0.1:${typeof address === "object" ? address?.port : 0}`;

  return {
    state,
    origin,
    serverUrl: `${origin}/mcp`,
    count: (request: string) => state.requests.filter((one) => one === request).length,
    sayToolsChanged: () => {
      for (const notice of notices) {
        notice.write(
          `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n\n`,
        );
      }
    },
    /** What a person who agrees comes back with, for the page our app opened. */
    agreedAnswer: (page: URL) => {
      const code = `code-${randomUUID()}`;
      state.challenges.set(code, page.searchParams.get("code_challenge") ?? "");
      const back = new URL(page.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("code", code);
      back.searchParams.set("state", page.searchParams.get("state") ?? "");
      back.searchParams.set("iss", origin);
      return back;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    },
  };
};
export type FakeApp = Awaited<ReturnType<typeof makeFakeApp>>;

export const makeFakeKeeper = () => {
  /** By connection id, those signed in alone. */
  const kept = new Map<string, RemoteSignIn>();
  const generations = new Map<string, number>();
  const control = {
    failsToSave: false,
    failsToClear: false,
    saveDelayMs: 0,
    /** Run with each read, which says what is there once this is over. */
    onRead: undefined as (() => Promise<unknown> | undefined) | undefined,
    /** Run with each save and each clear, before it counts, so a test can put something in between. */
    onSave: (): Promise<unknown> | undefined => undefined,
    onClear: (): Promise<unknown> | undefined => undefined,
  };
  const change = (id: string, signIn: RemoteSignIn | null) => {
    generations.set(id, (generations.get(id) ?? 0) + 1);
    if (signIn === null) {
      kept.delete(id);
    } else {
      kept.set(id, signIn);
    }
  };
  const isStale = (id: string, expected: number | undefined) =>
    expected !== undefined && (generations.get(id) ?? 0) !== expected;
  const layer = Layer.succeed(
    SignInKeeper,
    SignInKeeper.of({
      read: ({ connectionId: id }) =>
        Effect.suspend(() => {
          const now = Effect.sync(() => ({
            generation: generations.get(id) ?? 0,
            signIn: kept.get(id) ?? null,
          }));
          const before = control.onRead?.();
          return before === undefined
            ? now
            : Effect.promise(() => before).pipe(Effect.andThen(now));
        }),
      save: ({ connectionId: id }, expected, signIn) =>
        Effect.gen(function* () {
          yield* Effect.sleep(control.saveDelayMs);
          yield* Effect.promise(async () => control.onSave());
          if (control.failsToSave) {
            return yield* new SignInKeeperFailed();
          }
          if (isStale(id, expected)) {
            return yield* new SignInReplaced();
          }
          return change(id, signIn);
        }),
      clear: ({ connectionId: id }, expected) =>
        Effect.gen(function* () {
          yield* Effect.promise(async () => control.onClear());
          if (control.failsToClear) {
            return yield* new SignInKeeperFailed();
          }
          if (isStale(id, expected)) {
            return yield* new SignInReplaced();
          }
          return change(id, null);
        }),
    }),
  );
  /** As if the connection itself is gone: its generation reads as 0. */
  const remove = (id: string) => {
    kept.delete(id);
    generations.delete(id);
  };
  return { kept, control, layer, put: change, remove };
};

/** A sign-in the fake app knows, as if made earlier. */
export const signedInTo = (app: FakeApp, changes: Partial<OAuthSignIn> = {}): RemoteSignIn => {
  const accessToken = `access-${randomUUID()}`;
  const refreshToken = `refresh-${randomUUID()}`;
  app.state.accessTokens.add(accessToken);
  app.state.refreshTokens.add(refreshToken);
  return {
    signInId: randomUUID(),
    serverUrl: app.serverUrl,
    oauth: {
      issuer: app.origin,
      resource: app.serverUrl,
      authorizationEndpoint: `${app.origin}/authorize`,
      tokenEndpoint: `${app.origin}/token`,
      revocationEndpoint: `${app.origin}/revoke`,
      tokenAuthMethods: ["none"],
      clientId: "client-0",
      clientSecret: null,
      clientAuthMethod: "none",
      accessToken,
      refreshToken,
      refreshAt: null,
      ...changes,
    },
  };
};

export const loopbackRules: AddressRules = {
  allowsLoopback: true,
  resolve: (hostname) =>
    Promise.resolve([
      { address: hostname === "inside.example" ? "10.0.0.8" : "127.0.0.1", family: 4 },
    ]),
};

export type RemoteAppsWorld = Awaited<ReturnType<typeof makeRemoteAppsWorld>>;

export const makeRemoteAppsWorld = async (settings: Partial<RemoteAppsSettings> = {}) => {
  const app = await makeFakeApp();
  const keeper = makeFakeKeeper();
  const opened: Array<URL> = [];
  const changed: Array<string> = [];
  const world = {
    app,
    keeper,
    opened,
    changed,
    /** What the person does with the page. By default they agree. */
    onPage: (page: URL): Promise<unknown> => fetch(app.agreedAnswer(page)),
  };
  const layer = RemoteApps.layer({
    version: "1.2.3",
    clientMetadataUrl: null,
    rules: loopbackRules,
    ...settings,
  }).pipe(
    Layer.provide([
      keeper.layer,
      Layer.succeed(
        SystemBrowser,
        SystemBrowser.of({
          open: (url) =>
            Effect.sync(() => {
              const page = new URL(url);
              opened.push(page);
              world.onPage(page).catch(() => {});
            }),
        }),
      ),
      Layer.succeed(
        RemoteAppsListener,
        RemoteAppsListener.of({
          toolsChanged: ({ connectionId }) => Effect.sync(() => void changed.push(connectionId)),
        }),
      ),
    ]),
  );
  return Object.assign(world, { layer });
};
