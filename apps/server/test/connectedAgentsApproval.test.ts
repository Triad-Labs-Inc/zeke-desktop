import { assert, describe, it } from "@effect/vitest";
import {
  agentAccessSeen,
  type AgentConnection,
  createWorkspace,
  Database,
  endAgentConnection,
  findAgentConnectionToApp,
  findAgentWorkspace,
  findWorkspaceMember,
  leaveWorkspace,
  listWorkspacesForAgent,
  setAgentConnectionAccess,
  setConnectedAgentsEnabled,
} from "@zeke/db";
import {
  addSpentOAuthTokenForTests,
  addWorkspaceMemberForTests,
  connectAgentForTests,
  endGuestAccessForTests,
  readOAuthTokenHashesForTests,
} from "@zeke/db/testing";
import { localServerOrigin } from "@zeke/shared";
import { connectedAgentPath, connectedAgentsPath } from "@zeke/shared/Server";
import { makeSignature } from "better-auth/crypto";
import { Deferred, Effect, Redacted } from "effect";
import { fromWeb, HttpServerRequest } from "effect/http/HttpServerRequest";
import { afterEach, vi } from "vitest";
import { agentsAuthPaths } from "../src/connectedAgents/agentAddresses.ts";
import { findAgentOfToken } from "../src/connectedAgents/agentOfToken.ts";
import { makeApprovals } from "../src/connectedAgents/approvals.ts";
import { createSignedInUser, deleteUser, testSecrets } from "./testBetterAuth.ts";
import {
  authorizePath,
  callback,
  claudeCode,
  document,
  issuer,
  locationOf,
  makeAgentsServer,
  makePkce,
  readJson,
  timeout,
} from "./testConnectedAgents.ts";

/**
 * From the approval page on: what a person chooses, the tokens it gives, and
 * how they end. Every step goes through the Worker's own handler.
 */

afterEach(() => {
  vi.restoreAllMocks();
});

const readOnly = { send: false, edit: false };
const text = (response: Response) => Effect.promise(() => response.text());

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

/** Ada, who owns Fernhill and Marlow, and what she and her apps do. */
const makeAda = Effect.gen(function* () {
  const server = yield* makeAgentsServer();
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
    choice: object = { workspaces: [fernhill], ...readOnly },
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

const ticked = (html: string, value: string) => new RegExp(`value="${value}" checked`).test(html);

describe("an approval", () => {
  it.live(
    "gives a token of one saved connection, that renews, ends and never comes back",
    () =>
      Effect.gen(function* () {
        const lines: Array<string> = [];
        for (const level of ["log", "info", "warn", "error"] as const) {
          vi.spyOn(console, level).mockImplementation((...said: Array<unknown>) => {
            lines.push(said.map(String).join(" "));
          });
        }
        const t = yield* makeAda;
        const clientId = yield* t.register;
        const asked = yield* t.ask(clientId);
        const page = yield* t.show(asked);
        assert.strictEqual(page.status, 200);
        assert.strictEqual(page.headers.get("cache-control"), "no-store");
        assert.isNull(page.headers.get("access-control-allow-origin"));
        const html = yield* text(page);
        assert.include(html, "Let Notes use Zeke as you?");
        assert.include(html, callback);
        // Two workspaces: neither is picked for her.
        assert.isFalse(ticked(html, t.fernhill) || ticked(html, t.marlow));

        const back = yield* t.decide(asked, {
          kind: "connect",
          workspaces: [t.fernhill],
          send: false,
          edit: true,
        });
        assert.strictEqual(`${back.origin}${back.pathname}`, callback);
        assert.strictEqual(back.searchParams.get("state"), "state-1");
        assert.strictEqual(back.searchParams.get("iss"), issuer);
        const answer = yield* t.exchange(asked, back);
        assert.strictEqual(answer.headers.get("cache-control"), "no-store");
        const tokens = yield* t.tokensOf(answer);
        assert.strictEqual(tokens.scope, "read offline_access");
        // A code works once.
        const twice = yield* t.exchange(asked, back);
        assert.strictEqual(twice.status, 400);

        const other = yield* t.connect(clientId, {
          workspaces: [t.fernhill],
          send: false,
          edit: true,
        });
        const agent = yield* t.agentOf(other.access);
        const connection = yield* t.connectionTo(clientId);
        assert.isDefined(connection);
        assert.isDefined(agent);
        assert.strictEqual(agent.connection.id, connection.id);
        assert.strictEqual(agent.connection.userId, t.ada.user.id);
        assert.deepStrictEqual([...agent.scopes], ["read", "offline_access"]);
        assert.isTrue(agent.connection.canEdit);
        assert.isFalse(agent.connection.canSend);
        assert.strictEqual(yield* t.reach(other.access, t.fernhill), "works");
        assert.strictEqual(yield* t.reach(other.access, t.marlow), "not allowed");
        // An agent's token is no session: it cannot give itself more in Settings.
        for (const [path, init] of [
          [connectedAgentsPath, {}],
          [connectedAgentPath(connection.id), { method: "PATCH", body: '{"canSend":true}' }],
        ] as const) {
          const refused = yield* t.fetch(path, {
            ...init,
            headers: {
              authorization: `Bearer ${other.access}`,
              "content-type": "application/json",
            },
          });
          assert.strictEqual(refused.status, 401);
        }

        const renewed = yield* t.tokensOf(yield* t.renew(clientId, other.refresh));
        // The answer got lost: asking again gives the same tokens.
        const retried = yield* t.tokensOf(yield* t.renew(clientId, other.refresh));
        assert.strictEqual(retried.access, renewed.access);
        assert.strictEqual(retried.refresh, renewed.refresh);
        assert.strictEqual((yield* t.agentOf(renewed.access))?.connection.id, connection.id);

        // Signing out of the browser leaves the agent connected.
        const signedOut = yield* t.fetch("/api/auth/sign-out", {
          method: "POST",
          headers: {
            cookie: t.ada.cookie,
            origin: localServerOrigin,
            "content-type": "application/json",
          },
          body: "{}",
        });
        assert.strictEqual(signedOut.status, 200);
        const later = yield* t.tokensOf(yield* t.renew(clientId, renewed.refresh));
        assert.strictEqual(yield* t.reach(later.access, t.fernhill), "works");

        yield* t.disconnect(connection);
        for (const { access, refresh } of [tokens, other, renewed, later]) {
          assert.strictEqual(yield* t.reach(access, t.fernhill), "ended");
          assert.strictEqual((yield* t.renew(clientId, refresh)).status, 400);
        }
        assert.deepStrictEqual(yield* t.db(readOAuthTokenHashesForTests(clientId)), []);

        const logged = [...lines, ...t.logLines].join("\n");
        for (const secret of [
          ...[tokens, other, renewed, later].flatMap(({ access, refresh }) => [access, refresh]),
          back.searchParams.get("code") ?? "",
          clientId,
          "Notes",
          t.ada.user.email,
          "Fernhill",
        ]) {
          assert.notInclude(logged, secret);
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "after a disconnect makes a new connection, leaves her session alone, and wakes no old token",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAda;
        const clientId = yield* t.register;
        const old = yield* t.connect(clientId);
        const first = yield* t.connectionTo(clientId);
        assert.isDefined(first);
        // A code given but not used yet dies with the connection.
        const asked = yield* t.ask(clientId);
        const unused = yield* t.decide(asked, {
          kind: "connect",
          workspaces: [t.fernhill],
          ...readOnly,
        });
        yield* t.disconnect(first);
        assert.isAtLeast((yield* t.exchange(asked, unused)).status, 400);
        assert.isUndefined(yield* t.connectionTo(clientId));

        const fresh = yield* t.connect(clientId, { workspaces: "all", ...readOnly });
        const second = yield* t.connectionTo(clientId);
        assert.notStrictEqual(second?.id, first.id);
        assert.strictEqual(yield* t.reach(fresh.access, t.marlow), "works");
        assert.strictEqual(yield* t.reach(old.access, t.fernhill), "ended");
        assert.strictEqual((yield* t.renew(clientId, old.refresh)).status, 400);
        yield* t.cleanUp;
        // Her account is gone, and with it every token.
        assert.isUndefined(yield* t.agentOf(fresh.access));
        assert.strictEqual((yield* t.renew(clientId, fresh.refresh)).status, 400);
      }),
    timeout,
  );

  it.live(
    "works for a known app and for a published one, each shown for what it is",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAda;
        const known = yield* text(yield* t.show(yield* t.ask(claudeCode)));
        assert.include(known, "Let Claude Code use Zeke as you?");
        assert.include(
          known,
          "From claude.ai. It will return to this computer. Only continue if you just started this yourself.",
        );
        assert.include(known, "Also sends as you, marked as sent by Claude Code.");

        const published = `https://notes.example.com/${crypto.randomUUID()}.json`;
        const returnsTo = "https://notes.example.com/callback";
        const site = yield* makeAgentsServer({ [published]: document(published) });
        const page = locationOf(
          yield* site.fetch(authorizePath({ client_id: published, redirect_uri: returnsTo }), {
            headers: { cookie: t.ada.cookie },
          }),
        );
        const html = yield* text(
          yield* site.fetch(page.pathname + page.search, { headers: { cookie: t.ada.cookie } }),
        );
        assert.include(
          html,
          "notes.example.com says this app is its own. Zeke hasn&#39;t checked it. It will return to notes.example.com.",
        );
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "can be refused: the app hears so and nothing is saved",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAda;
        const clientId = yield* t.register;
        const back = yield* t.decide(yield* t.ask(clientId), { kind: "cancel" });
        assert.strictEqual(`${back.origin}${back.pathname}`, callback);
        assert.strictEqual(back.searchParams.get("error"), "access_denied");
        assert.strictEqual(back.searchParams.get("state"), "state-1");
        assert.isNull(back.searchParams.get("code"));
        assert.isUndefined(yield* t.connectionTo(clientId));
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "trusts nothing from the page but the choices",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAda;
        const bob = yield* createSignedInUser(t.betterAuth, "Bob");
        const bobs = (yield* t.db(createWorkspace({ name: "Bob's", userId: bob.user.id }))).id;
        const clientId = yield* t.register;
        const asked = yield* t.ask(clientId);
        const choice = { kind: "connect", workspaces: [t.fernhill], ...readOnly };
        const statusOf = (...args: Parameters<typeof t.post>) =>
          Effect.map(t.post(...args), (answer) => answer.status);

        for (const origin of ["https://evil.example.com", "null", ""]) {
          assert.strictEqual(yield* statusOf(asked, choice, { origin }), 403, origin);
        }
        assert.strictEqual(yield* statusOf(asked, choice, { "content-type": "text/plain" }), 403);
        for (const wrong of [
          { ...choice, workspaces: [] },
          { ...choice, workspaces: [bobs] },
          { ...choice, workspaces: [t.fernhill, bobs] },
          { ...choice, workspaces: ["not an id"] },
        ]) {
          assert.strictEqual(yield* statusOf(asked, wrong), 409);
        }
        for (const wrong of [{ kind: "else" }, { ...choice, send: "yes" }, {}]) {
          assert.strictEqual(yield* statusOf(asked, wrong), 400);
        }
        // Asking for more needs a connection.
        assert.strictEqual(yield* statusOf(asked, { kind: "more", send: true, edit: true }), 409);

        // Another request, another app, more scopes, or no signature.
        const other = yield* t.register;
        for (const search of [
          asked.search.replace(clientId, other),
          asked.search.replace("scope=read", "scope=read+messages%3Asend"),
          asked.search.replace(/&sig=[^&]*/, ""),
          `${asked.search}&client_id=${other}`,
          "",
        ]) {
          assert.strictEqual(yield* statusOf({ ...asked, search }, choice), 400);
          const page = yield* t.show({ ...asked, search });
          assert.strictEqual(page.status, 400);
          assert.include(yield* text(page), "This link does not work");
        }

        // Bob cannot answer a request signed for Ada's session, nor nobody.
        for (const cookie of [bob.cookie, "", "better-auth.session_token=made-up"]) {
          assert.strictEqual(yield* statusOf(asked, choice, { cookie }), 401);
          const page = yield* t.show(asked, cookie);
          assert.strictEqual(page.status, 401);
          const html = yield* text(page);
          assert.include(html, "Sign in to continue");
          const again = /href="(\/api\/auth\/oauth2\/authorize\?[^"]+)"/.exec(html)?.[1];
          assert.isDefined(again);
          const to = yield* t.fetch(again.replaceAll("&amp;", "&"), {
            headers: { cookie: t.ada.cookie },
          });
          assert.strictEqual(locationOf(to).pathname, "/connect/approve");
        }
        assert.isUndefined(yield* t.connectionTo(clientId));
        yield* deleteUser(t.betterAuth, bob.user.id);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "says so once the request has expired",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAda;
        const { search, ...asked } = yield* t.ask(yield* t.register);
        // As Better Auth signed it, eleven minutes ago.
        const query = new URLSearchParams(search);
        query.delete("sig");
        query.set("exp", String(Math.floor(Date.now() / 1000) - 60));
        const canonical = new URLSearchParams(
          [...query].toSorted(([a, x], [b, y]) => (a === b ? (x < y ? -1 : 1) : a < b ? -1 : 1)),
        );
        query.set(
          "sig",
          yield* Effect.promise(() =>
            makeSignature(canonical.toString(), Redacted.value(testSecrets.betterAuthSecret)),
          ),
        );
        const page = yield* t.show({ ...asked, search: `?${query.toString()}` });
        assert.strictEqual(page.status, 400);
        assert.include(yield* text(page), "This request has expired");
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "starts from the present settings when the app is connected already",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAda;
        const clientId = yield* t.register;
        const before = yield* t.connect(clientId, {
          workspaces: [t.marlow],
          send: true,
          edit: false,
        });
        const asked = yield* t.ask(clientId);
        const html = yield* text(yield* t.show(asked));
        assert.include(html, "Connected already.");
        assert.isTrue(ticked(html, t.marlow) && ticked(html, "send"));
        assert.isFalse(ticked(html, t.fernhill) || ticked(html, "edit"));

        // Her new choice holds for the tokens the app has as well.
        yield* t.decide(asked, { kind: "connect", workspaces: [t.fernhill], ...readOnly });
        assert.strictEqual(yield* t.reach(before.access, t.marlow), "not allowed");
        assert.strictEqual(yield* t.reach(before.access, t.fernhill), "works");
        assert.isFalse((yield* t.agentOf(before.access))?.connection.canSend);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "ticks an only workspace, and says so when there is none or an admin turned it off",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAda;
        const asked = yield* t.ask(yield* t.register);
        const owner = (workspaceId: string) =>
          t.db(findWorkspaceMember({ workspaceId, userId: t.ada.user.id }));
        yield* t.db(setConnectedAgentsEnabled(yield* owner(t.marlow), false));
        const off = yield* text(yield* t.show(asked));
        assert.include(off, "An admin turned off connected agents here.");
        assert.match(off, new RegExp(`value="${t.marlow}" disabled`));
        const picked = yield* t.post(asked, {
          kind: "connect",
          workspaces: [t.marlow],
          ...readOnly,
        });
        assert.strictEqual(picked.status, 409);

        const bob = yield* createSignedInUser(t.betterAuth, "Bob");
        const bobAsks = yield* t.ask(asked.clientId, { cookie: bob.cookie });
        const none = yield* text(yield* t.show(bobAsks, bob.cookie));
        assert.include(none, "You are not in a workspace yet.");
        assert.notInclude(none, 'id="yes"');
        const only = (yield* t.db(createWorkspace({ name: "Only", userId: bob.user.id }))).id;
        assert.isTrue(ticked(yield* text(yield* t.show(bobAsks, bob.cookie)), only));
        yield* deleteUser(t.betterAuth, bob.user.id);
        yield* t.cleanUp;
      }),
    timeout,
  );
});

describe("two first approvals at once", () => {
  it.live(
    "are one connection: the other must look again, and a failure alone leaves nothing",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAda;
        const clientId = yield* t.register;
        const userId = t.ada.user.id;
        const finished = yield* Deferred.make<void>();
        let answers = 0;
        const approvals = makeApprovals({
          database: t.database,
          secret: testSecrets.betterAuthSecret,
          currentSession: Effect.succeed({
            sessionId: t.ada.sessionId,
            user: t.ada.user,
            expiresAt: new Date(Date.now() + 60_000),
          }),
          startAgainAt: () => undefined,
          answer: ({ approved }) =>
            Effect.gen(function* () {
              answers += 1;
              if (answers > 1 || approved === undefined) {
                yield* Deferred.await(finished);
                return undefined;
              }
              yield* t
                .db(
                  addSpentOAuthTokenForTests({
                    connectionId: approved.connectionId,
                    userId,
                    clientId,
                    kind: "access",
                    hours: -1,
                  }),
                )
                .pipe(Effect.orDie);
              yield* Deferred.succeed(finished, undefined);
              return callback;
            }),
        });
        const { search } = yield* t.ask(clientId);
        const decide = approvals
          .decide({
            kind: "connect",
            request: search.slice(1),
            seen: yield* t.seenNow(clientId),
            workspaces: [t.fernhill],
            ...readOnly,
          })
          .pipe(
            Effect.provideService(HttpServerRequest, fromWeb(new Request(localServerOrigin))),
            Effect.scoped,
          );
        const said = yield* Effect.all([decide, decide], { concurrency: 2 });
        assert.sameMembers(
          said.map(({ status }) => status),
          [200, 409],
        );
        assert.isDefined(yield* t.connectionTo(clientId));
        assert.strictEqual((yield* t.db(readOAuthTokenHashesForTests(clientId))).length, 1);

        // Alone, a first approval that fails leaves nothing.
        const other = yield* t.ask(yield* t.register);
        const failed = yield* approvals
          .decide({
            kind: "connect",
            request: other.search.slice(1),
            seen: yield* t.seenNow(other.clientId),
            workspaces: [t.fernhill],
            ...readOnly,
          })
          .pipe(
            Effect.provideService(HttpServerRequest, fromWeb(new Request(localServerOrigin))),
            Effect.scoped,
          );
        assert.strictEqual(failed.status, 503);
        assert.isUndefined(yield* t.connectionTo(other.clientId));

        // One that fails for a connected app leaves its settings as they were.
        const before = yield* t.connectionTo(clientId);
        const more = yield* t.ask(clientId, { scope: "read messages:send" });
        const seen = yield* t.seenNow(clientId);
        for (const choice of [
          { kind: "connect", workspaces: "all", send: true, edit: true },
          { kind: "more", send: true, edit: false },
        ]) {
          const refused = yield* approvals
            .decide({ ...choice, request: more.search.slice(1), seen })
            .pipe(
              Effect.provideService(HttpServerRequest, fromWeb(new Request(localServerOrigin))),
              Effect.scoped,
            );
          assert.strictEqual(refused.status, 503);
          assert.deepStrictEqual(yield* t.connectionTo(clientId), before);
          assert.strictEqual(yield* t.seenNow(clientId), seen);
        }
        yield* t.cleanUp;
      }),
    timeout,
  );
});

describe("asking for more while another tab changes the app's workspaces", () => {
  it.live(
    "gives nothing in a workspace the page did not name",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAda;
        const clientId = yield* t.register;
        yield* t.connect(clientId);
        const userId = t.ada.user.id;
        const approvals = makeApprovals({
          database: t.database,
          secret: testSecrets.betterAuthSecret,
          currentSession: Effect.succeed({
            sessionId: t.ada.sessionId,
            user: t.ada.user,
            expiresAt: new Date(Date.now() + 60_000),
          }),
          startAgainAt: () => undefined,
          answer: () =>
            t
              .db(
                connectAgentForTests({
                  userId,
                  clientId,
                  choice: { workspaces: [t.marlow], canSend: false, canEdit: false },
                }),
              )
              .pipe(Effect.as(callback), Effect.orDie),
        });
        const { search } = yield* t.ask(clientId, { scope: "read messages:send" });
        const said = yield* approvals
          .decide({
            kind: "more",
            request: search.slice(1),
            seen: yield* t.seenNow(clientId),
            send: true,
            edit: false,
          })
          .pipe(
            Effect.provideService(HttpServerRequest, fromWeb(new Request(localServerOrigin))),
            Effect.scoped,
          );
        assert.strictEqual(said.status, 409);
        assert.isFalse((yield* t.connectionTo(clientId))?.canSend);
        yield* t.cleanUp;
      }),
    timeout,
  );
});

describe("a page left open", () => {
  it.live(
    "allows nothing again after an admin's off and on",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAda;
        const clientId = yield* t.register;
        const tokens = yield* t.connect(clientId, { workspaces: "all", ...readOnly });
        const pages = yield* Effect.forEach([undefined, "read messages:send"], (scope) =>
          Effect.gen(function* () {
            const asked = yield* t.ask(clientId, scope === undefined ? {} : { scope });
            const html = yield* text(yield* t.show(asked));
            const seen = /data-seen="([^"]*)"/.exec(html)?.[1];
            assert.isDefined(seen);
            return { asked, seen };
          }),
        );
        const owner = yield* t.db(
          findWorkspaceMember({ workspaceId: t.marlow, userId: t.ada.user.id }),
        );
        yield* t.db(setConnectedAgentsEnabled(owner, false));
        yield* t.db(setConnectedAgentsEnabled(owner, true));
        for (const { asked, seen } of pages) {
          for (const choice of [
            { kind: "connect", workspaces: "all", ...readOnly },
            { kind: "connect", workspaces: [t.fernhill, t.marlow], ...readOnly },
            { kind: "more", send: true, edit: false },
          ]) {
            const answer = yield* t.post(asked, { ...choice, seen });
            assert.strictEqual(answer.status, 409);
            assert.include(String((yield* readJson(answer))["message"]), "Reload this page");
          }
        }
        assert.strictEqual(yield* t.reach(tokens.access, t.marlow), "not allowed");
        assert.isFalse((yield* t.agentOf(tokens.access))?.connection.canSend);

        // On the page as it is now, she may.
        const [page] = pages;
        assert.isDefined(page);
        yield* t.decide(page.asked, { kind: "connect", workspaces: "all", ...readOnly });
        assert.strictEqual(yield* t.reach(tokens.access, t.marlow), "works");
        yield* t.cleanUp;
      }),
    timeout,
  );
});

describe("asking for more", () => {
  const more = "read messages:send spaces:edit offline_access";

  it.live(
    "turns on what she allows, and only that",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAda;
        const clientId = yield* t.register;
        const first = yield* t.connect(clientId);
        const connection = yield* t.connectionTo(clientId);
        assert.isDefined(connection);

        const sendOnly = yield* t.ask(clientId, { scope: "read messages:send" });
        const html = yield* text(yield* t.show(sendOnly));
        assert.include(html, "Let Notes send messages?");
        assert.include(html, "In Fernhill Labs, the workspace you picked.");
        const both = yield* text(yield* t.show(yield* t.ask(clientId, { scope: more })));
        assert.include(both, "Let Notes send messages and edit Spaces?");

        const denied = yield* t.decide(sendOnly, { kind: "cancel" });
        assert.strictEqual(denied.searchParams.get("error"), "access_denied");
        assert.isFalse((yield* t.agentOf(first.access))?.connection.canSend);

        // The page cannot turn on what the app did not ask for.
        const back = yield* t.decide(sendOnly, { kind: "more", send: true, edit: true });
        const tokens = yield* t.tokensOf(yield* t.exchange(sendOnly, back));
        assert.strictEqual(tokens.scope, "read messages:send offline_access");
        const agent = yield* t.agentOf(tokens.access);
        assert.isDefined(agent);
        assert.strictEqual(agent.connection.id, connection.id);
        assert.isTrue(agent.connection.canSend);
        assert.isFalse(agent.connection.canEdit);
        assert.isTrue((yield* t.agentOf(first.access))?.connection.canSend);

        // Turned off again, the scope the token was given means nothing.
        yield* t.db(setAgentConnectionAccess(agent.connection, { canSend: false }));
        const after = yield* t.agentOf(tokens.access);
        assert.isDefined(after);
        assert.include([...after.scopes], "messages:send");
        assert.isFalse(after.connection.canSend);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "is an ordinary approval without a connection, and gives no scope she left off",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAda;
        const clientId = yield* t.register;
        const html = yield* text(yield* t.show(yield* t.ask(clientId, { scope: more })));
        assert.include(html, "Let Notes use Zeke as you?");
        assert.isTrue(ticked(html, "read"));
        assert.isFalse(ticked(html, "send"));
        const tokens = yield* t.connect(
          clientId,
          { workspaces: "all", send: false, edit: true },
          more,
        );
        assert.strictEqual(tokens.scope, "read spaces:edit offline_access");
        const all = yield* text(yield* t.show(yield* t.ask(clientId, { scope: more })));
        assert.include(all, "Let Notes send messages?");
        assert.include(all, "In all your workspaces, including any you join later.");
        yield* t.cleanUp;
      }),
    timeout,
  );
});

describe("what a token reaches", () => {
  it.live(
    "follows her membership, her choice and the admin, on every call",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAda;
        const bob = yield* createSignedInUser(t.betterAuth, "Bob");
        const bobId = bob.user.id;
        const [team, later] = [
          (yield* t.db(createWorkspace({ name: "Team", userId: bobId }))).id,
          (yield* t.db(createWorkspace({ name: "Later", userId: bobId }))).id,
        ];
        const userId = t.ada.user.id;
        const add = (workspaceId: string, role: "member" | "guest") =>
          t.db(addWorkspaceMemberForTests({ workspaceId, userId, role }));
        yield* add(team, "member");
        const every = yield* t.connect(yield* t.register, { workspaces: "all", ...readOnly });
        const some = yield* t.connect(yield* t.register, { workspaces: [team], ...readOnly });
        const reaches = (workspaceId: string) =>
          Effect.all([t.reach(every.access, workspaceId), t.reach(some.access, workspaceId)]);

        assert.deepStrictEqual(yield* reaches(later), ["not a member", "not a member"]);
        yield* add(later, "guest");
        assert.deepStrictEqual(yield* reaches(later), ["works", "not allowed"]);
        yield* t.db(endGuestAccessForTests({ workspaceId: later, userId }));
        assert.deepStrictEqual(yield* reaches(later), ["not a member", "not a member"]);

        assert.deepStrictEqual(yield* reaches(team), ["works", "works"]);
        yield* t.db(
          Effect.flatMap(findWorkspaceMember({ workspaceId: team, userId }), leaveWorkspace),
        );
        assert.deepStrictEqual(yield* reaches(team), ["not a member", "not a member"]);
        yield* add(team, "member");
        assert.deepStrictEqual(yield* reaches(team), ["works", "not allowed"]);

        const owner = yield* t.db(findWorkspaceMember({ workspaceId: team, userId: bobId }));
        yield* t.db(setConnectedAgentsEnabled(owner, false));
        assert.deepStrictEqual(yield* reaches(team), ["turned off", "turned off"]);
        yield* t.db(setConnectedAgentsEnabled(owner, true));
        assert.deepStrictEqual(yield* reaches(team), ["not allowed", "not allowed"]);
        yield* deleteUser(t.betterAuth, bobId);
        yield* t.cleanUp;
      }),
    timeout,
  );
});

describe("signing in on the way", () => {
  it.live(
    "names the app and comes back to the same request, without the desktop app",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAda;
        const clientId = yield* t.register;
        const asked = yield* t.ask(clientId, { cookie: "" });
        assert.strictEqual(asked.path, "/connect/sign-in");
        const page = yield* t.show(asked, "");
        assert.strictEqual(page.status, 200);
        const html = yield* text(page);
        assert.include(html, "Sign in to Zeke to connect Notes");
        const attribute = (name: string) =>
          (new RegExp(`${name}="([^"]+)"`).exec(html)?.[1] ?? "").replaceAll("&amp;", "&");
        const continueTo = attribute("data-continue");
        const comeBackTo = attribute("data-back");

        const social = yield* t.fetch("/api/auth/sign-in/social", {
          method: "POST",
          headers: { "content-type": "application/json", origin: localServerOrigin },
          body: JSON.stringify({
            provider: "google",
            callbackURL: continueTo,
            errorCallbackURL: comeBackTo,
          }),
        });
        assert.strictEqual(social.status, 200);
        assert.include(String((yield* readJson(social))["url"]), "https://accounts.google.com/");
        assert.notInclude(social.headers.get("set-cookie") ?? "", "electron");

        // Google said no: the same page again, and the request still good.
        const failed = yield* t.fetch(`${comeBackTo}&error=access_denied&error_description=x`);
        assert.include(yield* text(failed), "Sign-in did not finish. Try again.");

        // Signed in now: on to the approval, with the app's own request.
        const next = yield* t.fetch(continueTo, { headers: { cookie: t.ada.cookie } });
        const approve = locationOf(next);
        assert.strictEqual(approve.pathname, "/connect/approve");
        const back = yield* t.decide(
          { ...asked, path: approve.pathname, search: approve.search },
          { kind: "connect", workspaces: [t.fernhill], ...readOnly },
        );
        assert.strictEqual(back.searchParams.get("state"), "state-1");
        yield* t.tokensOf(yield* t.exchange(asked, back));

        const broken = yield* t.fetch("/connect/sign-in?client_id=x");
        assert.strictEqual(broken.status, 400);
        yield* t.cleanUp;
      }),
    timeout,
  );
});
