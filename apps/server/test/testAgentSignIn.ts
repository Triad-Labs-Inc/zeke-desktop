import { assert } from "@effect/vitest";
import {
  agentAccessSeen,
  type AgentConnection,
  createWorkspace,
  Database,
  endAgentConnection,
  findAgentConnectionToApp,
  findAgentWorkspace,
  listWorkspacesForAgent,
} from "@zeke/db";
import { localServerOrigin } from "@zeke/shared";
import { Effect } from "effect";
import { agentsAuthPaths } from "../src/connectedAgents/agentAddresses.ts";
import { findAgentOfToken } from "../src/connectedAgents/agentOfToken.ts";
import type { ConnectedAgentsDeps } from "../src/connectedAgents/connectedAgentsService.ts";
import { createSignedInUser, deleteUser } from "./testBetterAuth.ts";
import {
  authorizePath,
  callback,
  locationOf,
  makeAgentsServer,
  makePkce,
  readJson,
} from "./testConnectedAgents.ts";

/** A person and an app of theirs, signed in as an app really is. */

const tokensOf = (answer: Response) =>
  Effect.gen(function* () {
    assert.strictEqual(answer.status, 200);
    const said = yield* readJson(answer);
    return {
      access: String(said["access_token"]),
      refresh: String(said["refresh_token"]),
      scope: String(said["scope"]),
    };
  });

/** {@link makeAda} on a server with other `deps`. */
export const makeAdaWith = Effect.fnUntraced(function* (deps: Partial<ConnectedAgentsDeps>) {
  const server = yield* makeAgentsServer({}, deps);
  const { fetch, betterAuth, database } = server;
  const db = <A, E>(effect: Effect.Effect<A, E, Database>) =>
    effect.pipe(Effect.provideService(Database, database));
  const ada = yield* createSignedInUser(betterAuth, "Ada");
  const userId = ada.user.id;
  const fernhill = (yield* db(createWorkspace({ name: "Fernhill Labs", userId }))).id;
  const marlow = (yield* db(createWorkspace({ name: "Marlow Studio", userId }))).id;

  const register = Effect.gen(function* () {
    const answer = yield* server.register({ client_name: "Notes", redirect_uris: [callback] });
    return String((yield* readJson(answer))["client_id"]);
  });

  /** An app's sign-in request up to the approval page. */
  const ask = (
    clientId: string,
    options: { readonly scope?: string; readonly cookie?: string } = {},
  ) =>
    Effect.gen(function* () {
      const pkce = makePkce();
      const answer = yield* fetch(
        authorizePath({
          client_id: clientId,
          redirect_uri: callback,
          code_challenge: pkce.challenge,
          scope: options.scope,
        }),
        { headers: { cookie: options.cookie ?? ada.cookie } },
      );
      const page = locationOf(answer);
      return { clientId, verifier: pkce.verifier, path: page.pathname, search: page.search };
    });
  type Asked = Effect.Success<ReturnType<typeof ask>>;

  const show = (asked: Asked, cookie = ada.cookie) =>
    fetch(`${asked.path}${asked.search}`, { headers: { cookie } });

  /** What a page opened now would show her. */
  const seenNow = (clientId: string) =>
    Effect.gen(function* () {
      const connection = yield* db(findAgentConnectionToApp({ userId, clientId }));
      return agentAccessSeen(connection, yield* db(listWorkspacesForAgent({ userId, connection })));
    });

  const post = (
    asked: Asked,
    choice: object,
    headers: Record<string, string> = {},
    path = "/connect/approve",
  ) =>
    Effect.gen(function* () {
      const seen = yield* seenNow(asked.clientId);
      return yield* fetch(path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: localServerOrigin,
          cookie: ada.cookie,
          ...headers,
        },
        body: JSON.stringify({ request: asked.search.slice(1), seen, ...choice }),
      });
    });

  /** The address the app is answered at. */
  const decide = (asked: Asked, choice: object) =>
    Effect.gen(function* () {
      const answer = yield* post(asked, choice);
      assert.strictEqual(answer.status, 200);
      return new URL(String((yield* readJson(answer))["url"]));
    });

  const form = (path: string, fields: Record<string, string>) =>
    fetch(path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    });

  const exchange = (asked: Asked, back: URL) =>
    form(agentsAuthPaths.token, {
      grant_type: "authorization_code",
      client_id: asked.clientId,
      code: back.searchParams.get("code") ?? "",
      redirect_uri: callback,
      code_verifier: asked.verifier,
    });

  const connect = (
    clientId: string,
    choice: object = { workspaces: [fernhill], send: false, edit: false },
    scope?: string,
  ) =>
    Effect.gen(function* () {
      const asked = yield* ask(clientId, scope === undefined ? {} : { scope });
      const back = yield* decide(asked, { kind: "connect", ...choice });
      return yield* tokensOf(yield* exchange(asked, back));
    });

  const renew = (clientId: string, refresh: string) =>
    form(agentsAuthPaths.token, {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refresh,
    });

  /** Whose token it is, or `undefined` once it is dead. */
  const agentOf = (token: string) =>
    db(findAgentOfToken(token, localServerOrigin)).pipe(
      Effect.catchTag("NoAgentConnection", () => Effect.undefined),
    );

  const reach = (token: string, workspaceId: string) =>
    Effect.gen(function* () {
      const agent = yield* agentOf(token);
      if (agent === undefined) {
        return "ended";
      }
      return yield* db(findAgentWorkspace(agent.connection, workspaceId)).pipe(
        Effect.as("works"),
        Effect.catchTags({
          NoAgentConnection: () => Effect.succeed("ended"),
          NotAWorkspaceMember: () => Effect.succeed("not a member"),
          ConnectedAgentsTurnedOff: () => Effect.succeed("turned off"),
          AgentWorkspaceNotAllowed: () => Effect.succeed("not allowed"),
        }),
      );
    });

  const disconnect = (connection: AgentConnection) => db(endAgentConnection(connection));

  return {
    ...server,
    db,
    ada,
    fernhill,
    marlow,
    register,
    ask,
    show,
    seenNow,
    post,
    decide,
    exchange,
    tokensOf,
    connect,
    renew,
    agentOf,
    reach,
    disconnect,
    form,
    connectionTo: (clientId: string) => db(findAgentConnectionToApp({ userId, clientId })),
    cleanUp: deleteUser(betterAuth, userId),
  };
});

/** Ada, who owns Fernhill and Marlow, and what she and her apps do. */
export const makeAda = makeAdaWith({});
export type Ada = Effect.Success<typeof makeAda>;
