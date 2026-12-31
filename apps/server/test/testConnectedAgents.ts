import { Database } from "@zeke/db";
import { readOAuthClientForTests } from "@zeke/db/testing";
import { localServerOrigin } from "@zeke/shared";
import { Effect } from "effect";
import { createHash, randomBytes } from "node:crypto";
import { agentsAuthPaths } from "../src/connectedAgents/agentAddresses.ts";
import {
  type ConnectedAgentsDeps,
  makeConnectedAgents,
} from "../src/connectedAgents/connectedAgentsService.ts";
import { makeSignInServer, makeTestHandler, testSecrets } from "./testBetterAuth.ts";
import { makeRecordingDocRooms } from "./testDocRooms.ts";

/**
 * Apps signing in, through the Worker's own handler and the real local
 * Postgres. No test reaches the network: other sites are the `sites` a test
 * gives.
 */

export const timeout = 20_000;
export const claudeCode = "https://claude.ai/oauth/claude-code-client-metadata";
export const resource = `${localServerOrigin}/mcp`;
export const issuer = `${localServerOrigin}/api/auth`;

export type Site = () => Response | Promise<Response>;

/** The handler with connected agents on, and what it fetched. */
export const makeAgentsServer = (
  sites: Readonly<Record<string, Site>> = {},
  deps: Partial<ConnectedAgentsDeps> = {},
) =>
  Effect.gen(function* () {
    const server = yield* makeSignInServer;
    const recorded = makeRecordingDocRooms();
    const fetched: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];
    const connectedAgents = makeConnectedAgents({
      authDatabase: server.authDatabase,
      database: server.database,
      currentSession: server.auth.currentSession,
      secret: testSecrets.betterAuthSecret,
      publicOrigin: localServerOrigin,
      fetch: (input, init) => {
        const url = urlOf(input);
        fetched.push({ url, init });
        const site = sites[url];
        return site === undefined
          ? Promise.reject(new Error("No such site in this test."))
          : Promise.resolve(site());
      },
      resolve: () => Effect.succeed(["93.184.216.34"]),
      allowsRegistration: () => Effect.succeed(true),
      allowsRequest: () => Effect.succeed(true),
      allowsCall: () => Effect.succeed(true),
      readSnapshot: recorded.docRooms.readSnapshot,
      ...deps,
    });
    const logLines: Array<string> = [];
    const handler = makeTestHandler(server.auth, { connectedAgents }, logLines);
    const fetch = (path: string, init?: RequestInit) => Effect.promise(() => handler(path, init));
    const register = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(agentsAuthPaths.register, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
    const stored = (clientId: string) =>
      readOAuthClientForTests(clientId).pipe(Effect.provideService(Database, server.database));
    return {
      ...server,
      snapshots: recorded.snapshots,
      docRooms: recorded.docRooms,
      fetch,
      register,
      fetched,
      stored,
      logLines,
    };
  });

export const readJson = (response: Response) =>
  Effect.promise(async (): Promise<Readonly<Record<string, unknown>>> => {
    const body: unknown = await response.json();
    return typeof body === "object" && body !== null ? { ...body } : {};
  });

export const urlOf = (input: string | URL | Request) =>
  input instanceof Request ? input.url : new URL(input).href;

export const makePkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

export const authorizePath = (parameters: Record<string, string | undefined>) => {
  const query = new URLSearchParams({ response_type: "code", state: "state-1" });
  const all = {
    code_challenge: makePkce().challenge,
    code_challenge_method: "S256",
    ...parameters,
  };
  for (const [name, value] of Object.entries(all)) {
    if (value !== undefined) {
      query.set(name, value);
    }
  }
  return `${agentsAuthPaths.authorize}?${query.toString()}`;
};

export const locationOf = (response: Response) =>
  new URL(response.headers.get("location") ?? "about:blank", localServerOrigin);

export const callback = "http://localhost:43111/callback";
export const document =
  (clientId: string, more: object = {}): Site =>
  () =>
    Response.json({
      client_id: clientId,
      client_name: "Notes",
      redirect_uris: ["https://notes.example.com/callback"],
      ...more,
    });
