import {
  type AuthorizationServerMetadata,
  checkResourceAllowed,
  Client,
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  extractWWWAuthenticateParams,
  InsufficientScopeError,
  isJSONRPCErrorResponse,
  isJSONRPCNotification,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  isSpecType,
  IssuerMismatchError,
  type JSONRPCMessage,
  type JSONRPCRequest,
  LATEST_PROTOCOL_VERSION,
  type OAuthClientInformationMixed,
  OAuthError,
  type OAuthTokens,
  ProtocolError,
  refreshAuthorization,
  registerClient,
  RegistrationRejectedError,
  resourceUrlFromServerUrl,
  SdkHttpError,
  selectClientAuthMethod,
  startAuthorization,
  StreamableHTTPClientTransport,
  validateAuthorizationResponseIssuer,
} from "@modelcontextprotocol/client";
import type { ConnectionToolHints } from "@zeke/shared/connectionRules";
import { randomUUID } from "node:crypto";
import type { LocalServerTransport } from "../local/localServerTransport.ts";
import { checkAddress, RemoteRequestError } from "./remoteAddress.ts";
import type { RemoteFetch, RemoteFetcher, RequestProgress } from "./remoteFetch.ts";
import type { OAuthSignIn } from "./SignInKeeper.ts";

/**
 * The one module that uses the MCP SDK. For an app over the web the SDK does discovery, PKCE, the
 * token requests, the handshake and the reading of answers. It does not get
 * the sign-in: with one it refreshes and sends again by itself, and a tool call
 * must never go out twice unseen. So the tokens are added in `remoteCalls.ts`.
 */

/** Why the app's sign-in server turned us away, without its words, which could hold a secret. */
export type SdkProblem =
  | RemoteRequestError["problem"]
  | "wrong_issuer"
  | "registration_refused"
  | "not_supported"
  | "not_an_app"
  /** The grant or the client is no longer known, so only a new sign-in helps. */
  | "grant_ended"
  | "refused";

class NotSupported extends Error {}
class NotAnApp extends Error {}

const endedGrants: ReadonlySet<string> = new Set([
  "invalid_grant",
  "invalid_client",
  "unauthorized_client",
]);
const passingTroubles: ReadonlySet<string> = new Set([
  "server_error",
  "temporarily_unavailable",
  "too_many_requests",
]);

export const problemOfSdk = (error: unknown): SdkProblem => {
  if (error instanceof RemoteRequestError) {
    return error.problem;
  }
  if (error instanceof IssuerMismatchError) {
    return "wrong_issuer";
  }
  if (error instanceof RegistrationRejectedError) {
    return "registration_refused";
  }
  if (error instanceof NotSupported) {
    return "not_supported";
  }
  if (error instanceof NotAnApp) {
    return "not_an_app";
  }
  if (error instanceof OAuthError) {
    if (endedGrants.has(error.code)) {
      return "grant_ended";
    }
    return passingTroubles.has(error.code) ? "unreachable" : "refused";
  }
  return "unreadable";
};

// --- Signing in ---

export interface FoundSignIn {
  readonly metadata: AuthorizationServerMetadata;
  readonly resource: string;
  /** The least the app says it needs, and what keeps the sign-in going. */
  readonly scope: string | undefined;
}

const oauthTimeoutMs = 20_000;

const noReconnection = {
  initialReconnectionDelay: 1_000,
  maxReconnectionDelay: 1_000,
  reconnectionDelayGrowFactor: 1,
  maxRetries: 0,
};

const withTimeout =
  (fetcher: RemoteFetcher, signal: AbortSignal): RemoteFetch =>
  (url, init) =>
    fetcher.fetch(url, {
      ...init,
      signal: AbortSignal.any([signal, AbortSignal.timeout(oauthTimeoutMs)]),
    });

const isEventStream = (response: Response) => {
  const [mediaType = ""] = (response.headers.get("content-type") ?? "").split(";");
  return response.ok && mediaType.trim().toLowerCase() === "text/event-stream";
};

/** Whether `response` holds what an MCP app answers to `asked`. Any web page can answer with a 200. */
const isInitialized = async (response: Response, asked: JSONRPCRequest, signal: AbortSignal) => {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  // Only reads: the request has gone out already.
  const transport = new StreamableHTTPClientTransport(new URL("https://app.invalid"), {
    fetch: () => Promise.resolve(response),
    reconnectionOptions: noReconnection,
  });
  // A transport has this property and no events.
  // oxlint-disable-next-line unicorn/prefer-add-event-listener
  transport.onmessage = (message) => {
    if (isJSONRPCResultResponse(message) && message.id === asked.id) {
      resolve(isSpecType.InitializeResult(message.result));
    } else if (isJSONRPCErrorResponse(message)) {
      resolve(false);
    }
  };
  const stop = () => resolve(false);
  signal.addEventListener("abort", stop, { once: true });
  try {
    await transport.start();
    await transport.send(asked, { onRequestStreamEnd: stop });
    if (!isEventStream(response)) {
      stop();
    }
    return await promise;
  } catch {
    return false;
  } finally {
    signal.removeEventListener("abort", stop);
    await transport.close();
  }
};

/** Asks the app without a sign-in, as the protocol says, to hear where one is made. */
const askForChallenge = async (
  fetcher: RemoteFetcher,
  serverUrl: string,
  version: string,
  signal: AbortSignal,
) => {
  const asked: JSONRPCRequest = {
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "Zeke", version },
    },
  };
  const limit = AbortSignal.any([signal, AbortSignal.timeout(oauthTimeoutMs)]);
  const done = new AbortController();
  try {
    const response = await fetcher.fetch(serverUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(asked),
      signal: AbortSignal.any([limit, done.signal]),
    });
    if (response.status >= 500 || response.status === 429) {
      throw new RemoteRequestError("unreachable");
    }
    // Only a 401 asks for a sign-in. A wrong path can answer 404 on a host that has one.
    if (!response.ok && response.status !== 401) {
      throw new NotAnApp();
    }
    if (response.ok && !(await isInitialized(response, asked, limit))) {
      throw limit.aborted ? new RemoteRequestError("stopped") : new NotAnApp();
    }
    return { isOpen: response.ok, ...extractWWWAuthenticateParams(response) };
  } finally {
    // Whatever is left of the answer is of no use, and a stream may never end.
    done.abort();
  }
};

/** `null` when the app asks for no sign-in. */
export const findSignIn = async (
  fetcher: RemoteFetcher,
  serverUrl: string,
  version: string,
  signal: AbortSignal,
): Promise<FoundSignIn | null> => {
  const fetch = withTimeout(fetcher, signal);
  const challenge = await askForChallenge(fetcher, serverUrl, version, signal);
  if (challenge.isOpen) {
    return null;
  }

  const { resourceMetadataUrl } = challenge;
  const described = await discoverOAuthProtectedResourceMetadata(
    serverUrl,
    resourceMetadataUrl === undefined ? {} : { resourceMetadataUrl },
    fetch,
  ).catch((error: unknown) => {
    // An app from before this document existed signs people in at its own address.
    if (error instanceof RemoteRequestError || resourceMetadataUrl !== undefined) {
      throw error;
    }
    return undefined;
  });
  if (
    described !== undefined &&
    !checkResourceAllowed({ requestedResource: serverUrl, configuredResource: described.resource })
  ) {
    throw new NotSupported();
  }

  const metadata = await discoverAuthorizationServerMetadata(
    described?.authorization_servers?.[0] ?? String(new URL("/", serverUrl)),
    { fetchFn: fetch },
  );
  // Without a word about S256 the server may ignore the challenge, and a stolen code would work.
  if (metadata?.code_challenge_methods_supported?.includes("S256") !== true) {
    throw new NotSupported();
  }
  // The issuer is the address that this document was just read from.
  const endpoints = [
    metadata.authorization_endpoint,
    metadata.token_endpoint,
    metadata.registration_endpoint,
    revocationEndpointOf(metadata),
  ];
  await Promise.all(
    endpoints
      .filter((endpoint) => endpoint !== undefined && endpoint !== null)
      .map((endpoint) => checkAddress(endpoint, fetcher.rules)),
  );

  const asked = (challenge.scope ?? described?.scopes_supported?.join(" ") ?? "").split(" ");
  const scopes = new Set(asked.filter((scope) => scope !== ""));
  if (metadata.scopes_supported?.includes("offline_access") === true) {
    scopes.add("offline_access");
  }
  return {
    metadata,
    resource: described?.resource ?? String(resourceUrlFromServerUrl(serverUrl)),
    scope: scopes.size === 0 ? undefined : [...scopes].join(" "),
  };
};

const revocationEndpointOf = (metadata: AuthorizationServerMetadata): string | null =>
  "revocation_endpoint" in metadata && typeof metadata.revocation_endpoint === "string"
    ? metadata.revocation_endpoint
    : null;

/** Zeke's document when there is one and the server reads such, else a registration for this sign-in. */
export const clientFor = async (
  fetcher: RemoteFetcher,
  found: FoundSignIn,
  redirectUrl: string,
  clientMetadataUrl: string | null,
  signal: AbortSignal,
): Promise<OAuthClientInformationMixed> => {
  const { metadata, scope } = found;
  const readsDocuments =
    "client_id_metadata_document_supported" in metadata &&
    metadata.client_id_metadata_document_supported === true;
  if (clientMetadataUrl !== null && readsDocuments) {
    return { client_id: clientMetadataUrl };
  }
  if (metadata.registration_endpoint === undefined) {
    throw new NotSupported();
  }
  const methods = metadata.token_endpoint_auth_methods_supported ?? ["none"];
  const method = ["none", "client_secret_basic", "client_secret_post"].find((known) =>
    methods.includes(known),
  );
  if (method === undefined) {
    throw new NotSupported();
  }
  return registerClient(metadata.issuer, {
    metadata,
    clientMetadata: {
      client_name: "Zeke",
      redirect_uris: [redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: method,
      application_type: "native",
    },
    ...(scope === undefined ? {} : { scope }),
    fetchFn: withTimeout(fetcher, signal),
  });
};

export const signInPageOf = async (
  found: FoundSignIn,
  client: OAuthClientInformationMixed,
  redirectUrl: string,
  state: string,
): Promise<{ readonly url: string; readonly codeVerifier: string }> => {
  const { authorizationUrl, codeVerifier } = await startAuthorization(found.metadata.issuer, {
    metadata: found.metadata,
    clientInformation: client,
    redirectUrl,
    state,
    resource: found.resource,
    ...(found.scope === undefined ? {} : { scope: found.scope }),
  });
  return { url: authorizationUrl.href, codeVerifier };
};

/** Checks who is answering before it reads anything else from the answer. `null` when the person said no. */
export const codeFrom = (found: FoundSignIn, answer: URLSearchParams): string | null => {
  const { metadata } = found;
  const issuers = answer.getAll("iss");
  validateAuthorizationResponseIssuer({
    iss: issuers.length > 1 ? "" : issuers[0],
    expectedIssuer: metadata.issuer,
    issParameterSupported:
      "authorization_response_iss_parameter_supported" in metadata &&
      metadata.authorization_response_iss_parameter_supported === true,
  });
  if (answer.get("error") === "access_denied") {
    return null;
  }
  const codes = answer.getAll("code");
  if (answer.has("error") || codes.length !== 1 || codes[0] === undefined || codes[0] === "") {
    throw new OAuthError("invalid_request", "No code.");
  }
  return codes[0];
};

/** A little ahead, so that no request leaves with a token that ends on its way. */
const refreshAtOf = (tokens: OAuthTokens, now: number): number | null => {
  const lifetime = (tokens.expires_in ?? 0) * 1_000;
  // Some say 0 or `null` for no end. With a time already past, every request would renew first.
  if (lifetime <= 0 || !Number.isFinite(lifetime)) {
    return null;
  }
  return now + lifetime - Math.min(60_000, lifetime / 5);
};

const checkBearer = (tokens: OAuthTokens) => {
  if (tokens.token_type.toLowerCase() !== "bearer") {
    throw new NotSupported();
  }
};

export const signInFrom = async (
  fetcher: RemoteFetcher,
  found: FoundSignIn,
  client: OAuthClientInformationMixed,
  code: {
    readonly code: string;
    readonly codeVerifier: string;
    readonly redirectUrl: string;
    readonly iss: string | null;
  },
  now: () => number,
  signal: AbortSignal,
): Promise<OAuthSignIn> => {
  const { metadata, resource } = found;
  const tokens = await exchangeAuthorization(metadata.issuer, {
    metadata,
    clientInformation: client,
    authorizationCode: code.code,
    codeVerifier: code.codeVerifier,
    redirectUri: code.redirectUrl,
    resource,
    ...(code.iss === null ? {} : { iss: code.iss }),
    fetchFn: withTimeout(fetcher, signal),
  });
  checkBearer(tokens);
  return {
    issuer: metadata.issuer,
    resource,
    authorizationEndpoint: metadata.authorization_endpoint,
    tokenEndpoint: metadata.token_endpoint,
    revocationEndpoint: revocationEndpointOf(metadata),
    tokenAuthMethods: metadata.token_endpoint_auth_methods_supported ?? [],
    clientId: client.client_id,
    clientSecret: client.client_secret ?? null,
    clientAuthMethod:
      "token_endpoint_auth_method" in client ? (client.token_endpoint_auth_method ?? null) : null,
    accessToken: tokens.access_token,
    // Some send an empty one for none.
    refreshToken: tokens.refresh_token || null,
    refreshAt: refreshAtOf(tokens, now()),
  };
};

const clientOf = (signIn: OAuthSignIn): OAuthClientInformationMixed => ({
  client_id: signIn.clientId,
  ...(signIn.clientSecret === null ? {} : { client_secret: signIn.clientSecret }),
  ...(signIn.clientAuthMethod === null
    ? {}
    : { token_endpoint_auth_method: signIn.clientAuthMethod }),
});

export const renewed = async (
  fetcher: RemoteFetcher,
  signIn: OAuthSignIn,
  refreshToken: string,
  now: () => number,
  signal: AbortSignal,
): Promise<OAuthSignIn> => {
  const tokens = await refreshAuthorization(signIn.issuer, {
    metadata: {
      issuer: signIn.issuer,
      authorization_endpoint: signIn.authorizationEndpoint,
      token_endpoint: signIn.tokenEndpoint,
      response_types_supported: ["code"],
      token_endpoint_auth_methods_supported: [...signIn.tokenAuthMethods],
    },
    clientInformation: clientOf(signIn),
    refreshToken,
    resource: signIn.resource,
    fetchFn: withTimeout(fetcher, signal),
  });
  checkBearer(tokens);
  return {
    ...signIn,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token || refreshToken,
    refreshAt: refreshAtOf(tokens, now()),
  };
};

/** RFC 7009, which the SDK has no function for. */
export const revoke = async (
  fetcher: RemoteFetcher,
  signIn: OAuthSignIn,
  signal: AbortSignal,
): Promise<void> => {
  if (signIn.revocationEndpoint === null) {
    return;
  }
  const body = new URLSearchParams(
    signIn.refreshToken === null
      ? { token: signIn.accessToken, token_type_hint: "access_token" }
      : { token: signIn.refreshToken, token_type_hint: "refresh_token" },
  );
  const headers = new Headers();
  const method = selectClientAuthMethod(clientOf(signIn), [...signIn.tokenAuthMethods]);
  if (method === "client_secret_basic") {
    const secret = `${signIn.clientId}:${signIn.clientSecret ?? ""}`;
    headers.set("authorization", `Basic ${Buffer.from(secret).toString("base64")}`);
  } else {
    body.set("client_id", signIn.clientId);
    if (method === "client_secret_post" && signIn.clientSecret !== null) {
      body.set("client_secret", signIn.clientSecret);
    }
  }
  const response = await fetcher.fetch(signIn.revocationEndpoint, {
    method: "POST",
    headers,
    body,
    signal,
  });
  await response.body?.cancel();
};

// --- Using the app ---

/** The HTTP status of a request the app turned away, `undefined` for every other failure. */
export const statusOf = (error: unknown): number | undefined => {
  if (error instanceof InsufficientScopeError) {
    return 403;
  }
  return error instanceof SdkHttpError ? error.status : undefined;
};

export interface ListedTool {
  readonly name: string;
  readonly title: string | undefined;
  readonly description: string | undefined;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: ConnectionToolHints | undefined;
}

export interface McpSession {
  readonly sessionId: string | undefined;
  readonly protocolVersion: string | undefined;
  readonly serverUrl: string;
  /** What the app calls itself, word for word, the best first. */
  readonly appNames: ReadonlyArray<string | undefined>;
  readonly listPage: (
    cursor: string | undefined,
    signal: AbortSignal,
  ) => Promise<{
    readonly tools: ReadonlyArray<ListedTool>;
    readonly nextCursor: string | undefined;
  }>;
  /**
   * Stays the same for as long as the app would have told of a change to its tools, and told of
   * none. `undefined` while it can't: many say that they tell, and have no stream open to do it.
   */
  readonly toolsMark: () => number | undefined;
  /** For a notice that came with the answer to a call, to be taken as one of the session's own. */
  readonly hear: (notice: JSONRPCMessage) => void;
  readonly close: () => Promise<void>;
}

/** By itself the SDK sends a request again for a redirect within the app's origin, a tool call too. */
const requestInit: RequestInit = { redirect: "manual" };

/** Without one the SDK writes to the console. */
const silentLogger = { debug: () => {}, warn: () => {} };

/** `onChanged` is called at once, and `tell` once for several changes that come together. */
const makeClient = (version: string, onChanged: () => void, tell: () => void) => {
  let telling: ReturnType<typeof setTimeout> | undefined;
  const client = new Client(
    { name: "Zeke", version },
    {
      capabilities: {},
      logger: silentLogger,
      listChanged: {
        tools: {
          autoRefresh: false,
          debounceMs: 0,
          onChanged: () => {
            onChanged();
            clearTimeout(telling);
            telling = setTimeout(tell, 300);
          },
        },
      },
    },
  );
  return { client, stopTelling: () => clearTimeout(telling) };
};

const listPageWith =
  (client: Client, timeout: number): McpSession["listPage"] =>
  async (cursor, signal) => {
    if (client.getServerCapabilities()?.tools === undefined) {
      return { tools: [], nextCursor: undefined };
    }
    const page = await client.request(
      { method: "tools/list", ...(cursor === undefined ? {} : { params: { cursor } }) },
      { signal, timeout },
    );
    return {
      tools: page.tools.map((tool) => ({
        name: tool.name,
        title: tool.title ?? tool.annotations?.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.annotations === undefined
          ? {}
          : {
              annotations: {
                ...(tool.annotations.readOnlyHint === undefined
                  ? {}
                  : { readOnlyHint: tool.annotations.readOnlyHint }),
                ...(tool.annotations.destructiveHint === undefined
                  ? {}
                  : { destructiveHint: tool.annotations.destructiveHint }),
              },
            }),
      })),
      nextCursor: page.nextCursor,
    };
  };

const tellsOfTools = (client: Client) =>
  client.getServerCapabilities()?.tools?.listChanged === true;

export const openMcpSession = async (options: {
  readonly serverUrl: string;
  readonly version: string;
  readonly fetch: RemoteFetch;
  readonly onToolsChanged: () => void;
  readonly requestTimeoutMs: number;
  readonly signal: AbortSignal;
}): Promise<McpSession> => {
  const { serverUrl, requestTimeoutMs } = options;
  let mark = 0;
  let openStreams = 0;
  /** The stream of notices, which the SDK opens with a GET and says nothing of. */
  const listenedTo = (response: Response, body: ReadableStream<Uint8Array>) => {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const ended = () => {
      openStreams -= 1;
      mark += 1;
    };
    openStreams += 1;
    mark += 1;
    body.pipeTo(writable).then(ended, ended);
    return new Response(readable, { status: response.status, headers: response.headers });
  };
  const { client, stopTelling } = makeClient(
    options.version,
    () => {
      mark += 1;
    },
    options.onToolsChanged,
  );
  const transport = new StreamableHTTPClientTransport(new URL(serverUrl), {
    fetch: async (url, init) => {
      const response = await options.fetch(url, init);
      return init?.method === "GET" && response.ok && response.body !== null
        ? listenedTo(response, response.body)
        : response;
    },
    requestInit,
    // Opens the stream of notices again. Slow, as a server may end it at once each time.
    reconnectionOptions: {
      initialReconnectionDelay: 30_000,
      maxReconnectionDelay: 300_000,
      reconnectionDelayGrowFactor: 2,
      maxRetries: 5,
    },
  });
  // The SDK's last message of the handshake has neither a signal nor a timeout.
  const stop = AbortSignal.any([options.signal, AbortSignal.timeout(requestTimeoutMs)]);
  const close = () => void client.close().catch(() => {});
  stop.addEventListener("abort", close, { once: true });
  try {
    await client.connect(transport, { signal: stop, timeout: requestTimeoutMs });
    // It can come just as the handshake ends, which then looks fine and is closed already.
    if (stop.aborted) {
      throw new RemoteRequestError("stopped");
    }
  } finally {
    stop.removeEventListener("abort", close);
  }
  const app = client.getServerVersion();
  return {
    serverUrl,
    appNames: [app?.title, app?.name],
    sessionId: transport.sessionId,
    protocolVersion: transport.protocolVersion,
    listPage: listPageWith(client, requestTimeoutMs),
    toolsMark: () => (openStreams > 0 && tellsOfTools(client) ? mark : undefined),
    hear: (notice) => transport.onmessage?.(notice),
    close: () => {
      stopTelling();
      return client.close();
    },
  };
};

export type ToolAnswer =
  | { readonly kind: "result"; readonly result: unknown }
  | { readonly kind: "error"; readonly message: string }
  /** The connection ended before the app answered. */
  | { readonly kind: "none" };

const besideTimeoutMs = 5_000;
/** An app that asks for more at once than this gets no answer to the rest. */
const maxRepliesAtOnce = 4;

/**
 * Sends one tool call, once. Each call has a transport of its own, which can
 * neither sign in nor resume a stream. `Client.callTool` would wait for its
 * timeout after a stream ends without an answer, and throws for an answer that
 * breaks the tool's own output schema, though the tool has run.
 */
export const sendToolCall = async (options: {
  readonly session: McpSession;
  readonly fetch: RemoteFetch;
  /** For what goes along with the call. It renews no sign-in. */
  readonly fetchBeside: RemoteFetch;
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly progress: RequestProgress;
  readonly signal: AbortSignal;
}): Promise<ToolAnswer> => {
  const { session, signal, progress } = options;
  let isStream = false;
  const makeTransport = (fetch: RemoteFetch) =>
    new StreamableHTTPClientTransport(new URL(session.serverUrl), {
      fetch: (url, init) => fetch(url, init),
      requestInit,
      ...(session.sessionId === undefined ? {} : { sessionId: session.sessionId }),
      ...(session.protocolVersion === undefined
        ? {}
        : { protocolVersion: session.protocolVersion }),
      onInsufficientScope: "throw",
      reconnectionOptions: noReconnection,
    });
  const transport = makeTransport(async (url, init) => {
    const response = await options.fetch(url, init, progress);
    isStream = isEventStream(response);
    return response;
  });

  /** What goes along with the call and must not count as it: replies, and word of a cancel. */
  const sendBeside = async (message: JSONRPCMessage, requestSignal: AbortSignal) => {
    const beside = makeTransport(options.fetchBeside);
    try {
      await beside.start();
      await beside.send(message, { requestSignal });
    } catch {
      // The call's own answer, or the lack of one, says all there is to say.
    } finally {
      await beside.close();
    }
  };

  let isOver = false;
  let repliesUnderWay = 0;
  /** We offer nothing an app could ask for, apart from being there. */
  const reply = async ({ id: asked, method }: JSONRPCRequest) => {
    if (isOver || repliesUnderWay >= maxRepliesAtOnce) {
      return;
    }
    repliesUnderWay += 1;
    await sendBeside(
      method === "ping"
        ? { jsonrpc: "2.0", id: asked, result: {} }
        : { jsonrpc: "2.0", id: asked, error: { code: -32_601, message: "Method not found" } },
      AbortSignal.any([signal, AbortSignal.timeout(besideTimeoutMs)]),
    );
    repliesUnderWay -= 1;
  };

  const id = `zeke-${randomUUID()}`;
  const { promise: answer, resolve } = Promise.withResolvers<ToolAnswer>();
  // A transport has this property and no events.
  // oxlint-disable-next-line unicorn/prefer-add-event-listener
  transport.onmessage = (message) => {
    if (isJSONRPCRequest(message)) {
      void reply(message);
    } else if (isJSONRPCResultResponse(message) && message.id === id) {
      resolve({ kind: "result", result: message.result });
    } else if (isJSONRPCErrorResponse(message) && message.id === id) {
      resolve({ kind: "error", message: message.error.message });
    } else if (
      isJSONRPCNotification(message) &&
      message.method === "notifications/tools/list_changed"
    ) {
      session.hear(message);
    }
  };
  const stop = () => {
    if (progress.mayHaveRun) {
      void sendBeside(
        { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } },
        AbortSignal.timeout(besideTimeoutMs),
      );
    }
    resolve({ kind: "none" });
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    await transport.start();
    await transport.send(
      {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: options.tool, arguments: { ...options.arguments } },
      },
      { requestSignal: signal, onRequestStreamEnd: () => resolve({ kind: "none" }) },
    );
    if (!isStream) {
      resolve({ kind: "none" });
    }
    return await answer;
  } finally {
    isOver = true;
    signal.removeEventListener("abort", stop);
    await transport.close();
  }
};

const localRequestTimeoutMs = 60_000;
const localCallTimeoutMs = 5 * 60_000;

/**
 * On the line to a server on this computer: no address, sign-in or session, and a line that closed
 * has nothing to resume.
 */
export const openLocalMcpSession = async (options: {
  readonly transport: LocalServerTransport;
  readonly version: string;
  readonly onToolsChanged: () => void;
  readonly signal: AbortSignal;
}) => {
  /** How often the server said that its tools changed. */
  let changes = 0;
  const { client } = makeClient(
    options.version,
    () => {
      changes += 1;
    },
    options.onToolsChanged,
  );
  // A package may still be on its way, so only the start's own limit counts, which is `signal`.
  await client.connect(options.transport, { signal: options.signal, timeout: localCallTimeoutMs });
  return {
    listPage: listPageWith(client, localRequestTimeoutMs),
    toolsMark: () => (tellsOfTools(client) ? changes : undefined),
    /** Not `Client.callTool`, which throws for an answer that breaks the tool's own schema. */
    callTool: async (
      name: string,
      args: Readonly<Record<string, unknown>>,
      signal: AbortSignal,
    ): Promise<ToolAnswer> => {
      try {
        const result = await client.request(
          { method: "tools/call", params: { name, arguments: { ...args } } },
          { signal, timeout: localCallTimeoutMs },
        );
        return { kind: "result", result };
      } catch (error) {
        // The server's own no is an answer. Anything else leaves open what it did.
        if (error instanceof ProtocolError) return { kind: "error", message: error.message };
        throw error;
      }
    },
  };
};
