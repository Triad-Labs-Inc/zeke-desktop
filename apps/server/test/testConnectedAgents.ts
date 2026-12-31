import { Database } from "@zeke/db";
import { readOAuthClientForTests } from "@zeke/db/testing";
import { localServerOrigin } from "@zeke/shared";
import { Context, Effect } from "effect";
import { createHash, randomBytes } from "node:crypto";
import { agentsAuthPaths } from "../src/connectedAgents/agentAddresses.ts";
import {
  type ConnectedAgentsDeps,
  makeConnectedAgents,
} from "../src/connectedAgents/connectedAgentsService.ts";
import { Channels } from "../src/Channels.ts";
import type { AgentSendingDeps } from "../src/connectedAgents/agentSending.ts";
import { LinkPreviews } from "../src/LinkPreviews.ts";
import { Messages } from "../src/Messages.ts";
import { makeSendAsAgent } from "../src/messageSending.ts";
import { Push } from "../src/Push.ts";
import { Rooms } from "../src/Rooms.ts";
import { RoutingNotes } from "../src/RoutingNotes.ts";
import { Slack } from "../src/Slack.ts";
import { Workspaces } from "../src/Workspaces.ts";
import { makeMemoryFileStore } from "./memoryFileStore.ts";
import {
  makeRecordingPushWork,
  makeSignInServer,
  makeTestHandler,
  testSecrets,
} from "./testBetterAuth.ts";
import { makeRecordingDocRooms } from "./testDocRooms.ts";
import { makeRecordingRooms } from "./testRooms.ts";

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
    // What the app's own send and an agent's both use, and what they told.
    const live = makeRecordingRooms();
    const pushes = makeRecordingPushWork();
    const pagesRead: Array<string> = [];
    const services = {
      messages: Messages.fromDatabase(server.database),
      channels: Channels.fromDatabase(server.database),
      workspaces: Workspaces.fromDatabase(server.database, makeMemoryFileStore().store),
      routingNotes: RoutingNotes.fromDatabase(server.database),
      rooms: live.rooms,
      push: Push.make(pushes.work, live.rooms.inBackground, () => Effect.succeed(true)),
      slack: Slack.unavailable,
      linkPreviews: LinkPreviews.of({
        ...LinkPreviews.none,
        readPages: () => Effect.sync(() => void pagesRead.push("read")),
      }),
    };
    const sendAsAgentWith = (messages: Messages["Service"]) =>
      makeSendAsAgent(
        Context.make(Messages, messages).pipe(
          Context.add(Rooms, services.rooms),
          Context.add(Push, services.push),
          Context.add(Slack, services.slack),
          Context.add(LinkPreviews, services.linkPreviews),
          Context.add(RoutingNotes, services.routingNotes),
          Context.add(Workspaces, services.workspaces),
        ),
      );
    /** Whether the limit of sends lets one through, and whose it was asked for. */
    const sends = { allowed: true, askedFor: new Array<string>() };
    const sending: AgentSendingDeps = {
      allowsSend: (connectionId) =>
        Effect.sync(() => {
          sends.askedFor.push(connectionId);
          return sends.allowed;
        }),
      sendAsAgent: sendAsAgentWith(services.messages),
    };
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
      sending,
      readSnapshot: recorded.docRooms.readSnapshot,
      allowsLookup: () => Effect.succeed(true),
      ...deps,
    });
    const logLines: Array<string> = [];
    const handler = makeTestHandler(server.auth, { connectedAgents, ...services }, logLines);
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
      rooms: recorded,
      messages: services.messages,
      sendAsAgentWith,
      sending,
      sends,
      live,
      pushes,
      pagesRead,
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
