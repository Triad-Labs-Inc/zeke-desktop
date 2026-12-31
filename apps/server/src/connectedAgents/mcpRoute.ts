import type { Database } from "@zeke/db";
import { type Duration, Effect } from "effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { DocRooms } from "../DocRooms.ts";
import { databaseFailures, runOn } from "../Workspaces.ts";
import { mcpPath } from "./agentAddresses.ts";
import { type AgentOfToken, findAgentOfToken } from "./agentOfToken.ts";
import { agentScopes } from "./agentScopes.ts";
import type { AgentSendingDeps } from "./agentSending.ts";
import { knownAppOf } from "./appIdentity.ts";
import type { AgentSpaceWritesDeps } from "./agentSpaceWrites.ts";
import type { AllowsAddress, ReadBody } from "./connectedAgentsService.ts";

/**
 * `/mcp`: who may ask, how much and how long, before and around the MCP
 * server (`agentMcpServer.ts`), which is loaded only for someone let in.
 *
 * Any web page may call it, as a browser app such as MCP's Inspector does:
 * no cookie is read, so a page gets nothing without a token of its own, and
 * checking `Origin`, which the protocol asks of servers on one's own
 * computer, would add nothing.
 */

/** Room for the longest text one edit takes (`studioMaxDocMarkdownLength`). In a script of three bytes to a letter that much goes in two. */
const mcpMaxBytes = 256 * 1024;
/** The messages of one request, in the protocol version that has batches. */
const mcpMaxBatch = 10;

const bearerShape = /^Bearer +([\w.~+/=-]{1,512})$/i;

export interface McpRouteDeps {
  readonly database: Database["Service"];
  readonly publicOrigin: string;
  readonly readSnapshot: DocRooms["Service"]["readSnapshot"];
  readonly sending: AgentSendingDeps;
  /** What a change to a doc goes through. */
  readonly services: AgentSpaceWritesDeps["services"];
  readonly allowsRequest: AllowsAddress;
  /** Whether a connection, by its id, may call now. */
  readonly allowsCall: (connectionId: string) => Effect.Effect<boolean>;
  /** Whether a token from this address may be looked up now. */
  readonly allowsLookup: AllowsAddress;
  /** Longer than one call may take (`agentTool.ts`): what nothing answered. */
  readonly timeout: Duration.Input;
  readonly readBody: ReadBody;
  readonly from: Effect.Effect<string, never, HttpServerRequest>;
}

const headers = {
  "access-control-allow-origin": "*",
  // How a browser app learns where to sign in, and when to come back.
  "access-control-expose-headers": "www-authenticate, retry-after, mcp-protocol-version",
  "cache-control": "no-store",
};

const refuse = (status: number, code: number, message: string, more: Record<string, string> = {}) =>
  HttpServerResponse.jsonUnsafe(
    { jsonrpc: "2.0", error: { code, message }, id: null },
    { status, headers: { ...headers, ...more } },
  );

const tooMany = refuse(429, -32000, "Too many requests. Try again in a minute.", {
  "retry-after": "60",
});
const unavailable = refuse(503, -32000, "Zeke could not answer now. Try again.");

export const makeMcpRoute = (deps: McpRouteDeps) => {
  const { database, publicOrigin } = deps;
  const metadata = `resource_metadata="${publicOrigin}/.well-known/oauth-protected-resource${mcpPath}"`;
  const about = `${metadata}, scope="${agentScopes.read}"`;
  /** What makes an app start its sign-in, or start it again. */
  const signIn = refuse(401, -32001, "Sign in to Zeke to use it.", {
    "www-authenticate": `Bearer ${about}`,
  });
  const signInAgain = refuse(401, -32001, "Zeke is disconnected. Sign in again.", {
    "www-authenticate": `Bearer error="invalid_token", ${about}`,
  });

  /**
   * What makes an app take its person to the browser to allow more. Only once
   * for each sign-in: the token it comes back with has the scope whatever the
   * person said (`approvals.ts`), and with it the plain answer is given. That
   * once may also be after they turned it off in Settings: the page allows
   * nothing by itself.
   */
  const askForMore = (scopes: ReadonlyArray<string>, scope: string) =>
    refuse(403, -32001, "The person has to allow this in the browser first.", {
      "www-authenticate": `Bearer error="insufficient_scope", scope="${[...scopes, scope].join(" ")}", ${metadata}`,
    });

  const answer = ({ connection, scopes }: AgentOfToken) =>
    Effect.gen(function* () {
      // One before anything is read, and the rest of a batch once it is known.
      if (!(yield* deps.allowsCall(connection.id))) {
        return tooMany;
      }
      const body = yield* deps.readBody(mcpMaxBytes);
      if (body === undefined) {
        return refuse(413, -32000, "This request is too large.");
      }
      let message: unknown;
      try {
        message = JSON.parse(new TextDecoder().decode(body));
      } catch {
        return refuse(400, -32700, "This request is not JSON.");
      }
      const count = Array.isArray(message) ? message.length : 1;
      if (count > mcpMaxBatch) {
        return refuse(400, -32600, `Send at most ${mcpMaxBatch} messages at once.`);
      }
      const allowed = yield* Effect.forEach(
        Array.from({ length: Math.max(1, count) - 1 }),
        () => deps.allowsCall(connection.id),
        { concurrency: "unbounded" },
      );
      if (allowed.includes(false)) {
        return tooMany;
      }
      const { headers: sent } = yield* HttpServerRequest;
      const passed = Object.entries(sent).filter(([name]) =>
        /^(?:accept|content-type|mcp-.+)$/.test(name),
      );
      let missing: string | undefined;
      const { answerMcp } = yield* Effect.promise(() => import("./agentMcpServer.ts"));
      const given = yield* answerMcp({
        connection,
        database,
        origin: publicOrigin,
        readSnapshot: deps.readSnapshot,
        sending: deps.sending,
        services: deps.services,
        refusedFor: (need) => {
          missing = agentScopes[need];
        },
        request: new Request(`${publicOrigin}${mcpPath}`, { method: "POST", headers: passed }),
        body: message,
      });
      if (given === "ended") {
        return signInAgain;
      }
      return missing !== undefined &&
        !scopes.includes(missing) &&
        // Of a batch, another call may have been done, and would be again.
        !Array.isArray(message) &&
        knownAppOf(connection.app)?.asksForMore?.test(sent["user-agent"] ?? "") === true
        ? askForMore(scopes, missing)
        : HttpServerResponse.fromWeb(given).pipe(HttpServerResponse.setHeaders(headers));
    }).pipe(
      Effect.timeoutOrElse({
        duration: deps.timeout,
        orElse: () => Effect.succeed(refuse(504, -32000, "Zeke took too long to answer.")),
      }),
      Effect.catchDefect(() =>
        // A fixed sentence, never the cause: it could hold a call's arguments.
        Effect.logWarning("An MCP request failed.").pipe(Effect.as(unavailable)),
      ),
    );

  return Effect.gen(function* () {
    const request = yield* HttpServerRequest;
    const bearer = bearerShape.exec(request.headers["authorization"] ?? "")?.[1];
    if (bearer === undefined) {
      return (yield* deps.allowsRequest(yield* deps.from)) ? signIn : tooMany;
    }
    if (request.method !== "POST") {
      // No session to end and no stream to open. Whose token it is is not
      // looked up, so it counts as a stranger's.
      return (yield* deps.allowsRequest(yield* deps.from))
        ? refuse(405, -32000, "Method not allowed.", { allow: "POST" })
        : tooMany;
    }
    // Before the database is asked, so made-up tokens cannot keep it busy.
    if (!(yield* deps.allowsLookup(yield* deps.from))) {
      return tooMany;
    }
    return yield* runOn(database)(findAgentOfToken(bearer, publicOrigin)).pipe(
      Effect.catchTags(databaseFailures),
      Effect.flatMap(answer),
      Effect.catchTags({
        // Only those with no live token count by address in the strict limit: many people's agents
        // share the few addresses of the services that run them.
        NoAgentConnection: () =>
          Effect.flatMap(deps.from, deps.allowsRequest).pipe(
            Effect.map((allowed) => (allowed ? signInAgain : tooMany)),
          ),
        WorkspacesUnavailable: () => Effect.succeed(unavailable),
      }),
    );
  });
};
