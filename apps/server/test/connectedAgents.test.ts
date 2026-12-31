import { assert, describe, it } from "@effect/vitest";
import { localServerOrigin } from "@zeke/shared";
import { RuntimeContext } from "alchemy";
import { Effect, Exit, Option } from "effect";
import { afterEach, vi } from "vitest";
import {
  agentsAuthPaths,
  authorizationServerDocument,
  authorizationServerDocumentPaths,
  protectedResourceDocumentPaths,
} from "../src/connectedAgents/agentAddresses.ts";
import { makeAgentsBetterAuth } from "../src/connectedAgents/agentsBetterAuth.ts";
import { appIdentityOf } from "../src/connectedAgents/appIdentity.ts";
import { makeClientDocuments } from "../src/connectedAgents/clientDocuments.ts";
import {
  type ConnectedAgentsDeps,
  countedAddress,
} from "../src/connectedAgents/connectedAgentsService.ts";
import { connectedAgentsOnOf } from "../src/connectedAgents/connectedAgentsSwitch.ts";
import { knownApps } from "../src/connectedAgents/knownApps.ts";
import { HostUnresolved } from "../src/linkPreviews/dnsOverHttps.ts";
import { createSignedInUser, deleteUser, makeSignInServer, testSecrets } from "./testBetterAuth.ts";
import {
  authorizePath,
  callback,
  claudeCode,
  document,
  issuer,
  locationOf,
  makeAgentsServer,
  readJson,
  resource,
  type Site,
  timeout,
  urlOf,
} from "./testConnectedAgents.ts";

/**
 * Apps signing in, up to the page where a person approves; from there on see
 * `connectedAgentsApproval.test.ts`.
 */

/** Answers with `status` alone. */
/** A site whose connection is lost in the middle of its document. */
const breaksOff: Site = () => {
  let sent = false;
  return new Response(
    new ReadableStream({
      pull: (controller) => {
        if (sent) {
          controller.error(new Error("The connection was lost."));
          return;
        }
        sent = true;
        controller.enqueue(new TextEncoder().encode("{"));
      },
    }),
    { headers: { "content-type": "application/json" } },
  );
};

const answering =
  (status: number): Site =>
  () =>
    new Response(null, { status });
const unresolved = () => Effect.fail(new HostUnresolved());

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the switch", () => {
  it.effect("is off in production and on elsewhere unless set, and takes no other word", () =>
    Effect.gen(function* () {
      assert.isFalse(yield* connectedAgentsOnOf(Option.none(), "production"));
      assert.isTrue(yield* connectedAgentsOnOf(Option.none(), "local"));
      assert.isTrue(yield* connectedAgentsOnOf(Option.some(" On "), "production"));
      assert.isFalse(yield* connectedAgentsOnOf(Option.some("off"), "local"));
      const exit = yield* Effect.exit(connectedAgentsOnOf(Option.some("yes"), "local"));
      assert.isTrue(Exit.isFailure(exit));
    }),
  );

  it.live(
    "off, answers every address as one that does not exist",
    () =>
      Effect.gen(function* () {
        const { fetch } = yield* makeSignInServer;
        const paths = [
          ...authorizationServerDocumentPaths,
          ...protectedResourceDocumentPaths,
          ...Object.values(agentsAuthPaths),
          "/mcp",
          "/api/auth/oauth2/consent",
          "/connect/approve",
        ];
        for (const method of ["GET", "POST", "OPTIONS"]) {
          for (const path of paths) {
            // The unknown address beside it: under `/api/auth` or not.
            const unknown = path.startsWith("/api/auth/") ? "/api/auth/nothing" : "/nothing";
            const [answer, expected] = yield* Effect.all([
              fetch(path, { method }),
              fetch(unknown, { method }),
            ]);
            assert.strictEqual(answer.status, 404, `${method} ${path}`);
            assert.strictEqual(
              yield* Effect.promise(() => answer.text()),
              yield* Effect.promise(() => expected.text()),
            );
            assert.deepStrictEqual([...answer.headers], [...expected.headers]);
          }
        }
      }),
    timeout,
  );
});

describe("discovery", () => {
  it.live("serves both documents at every address apps look for them", () =>
    Effect.gen(function* () {
      const { fetch } = yield* makeAgentsServer();
      for (const path of protectedResourceDocumentPaths) {
        const answer = yield* fetch(path);
        assert.strictEqual(answer.headers.get("access-control-allow-origin"), "*");
        assert.deepStrictEqual(yield* readJson(answer), {
          resource,
          resource_name: "Zeke",
          authorization_servers: [issuer],
          scopes_supported: ["read"],
          bearer_methods_supported: ["header"],
        });
      }
      for (const path of authorizationServerDocumentPaths) {
        const answer = yield* readJson(yield* fetch(path));
        assert.strictEqual(answer["issuer"], issuer);
        assert.deepStrictEqual(answer["scopes_supported"], ["read", "offline_access"]);
      }
      const asked = yield* fetch(agentsAuthPaths.token, { method: "OPTIONS" });
      assert.strictEqual(asked.status, 204);
      assert.strictEqual((yield* fetch("/mcp")).status, 404);
    }),
  );

  it.live("says nothing Better Auth's own document contradicts", () =>
    Effect.gen(function* () {
      const { authDatabase } = yield* makeSignInServer;
      const { auth } = yield* makeAgentsBetterAuth(authDatabase, {
        secret: testSecrets.betterAuthSecret,
        publicOrigin: localServerOrigin,
        clientDocument: () => Promise.reject(new Error("Not asked here.")),
        allowsNewApp: () => Promise.resolve(false),
        approvedConnection: () => undefined,
      });
      const answer = yield* Effect.flatMap(auth, (instance) =>
        Effect.promise(() =>
          instance.handler(new Request(`${issuer}/.well-known/oauth-authorization-server`)),
        ),
      ).pipe(Effect.provide(RuntimeContext.phantom));
      const theirs = yield* readJson(answer);
      for (const [name, value] of Object.entries(authorizationServerDocument(localServerOrigin))) {
        const their = theirs[name];
        if (Array.isArray(value) && Array.isArray(their)) {
          assert.includeMembers(their, value, name);
        } else {
          assert.deepStrictEqual(their, value, name);
        }
      }
    }).pipe(Effect.scoped),
  );
});

describe("an app with a published identity", () => {
  it.live(
    "that is known is sent to the sign-in page, and signed in to the approval page, with no fetch",
    () =>
      Effect.gen(function* () {
        const { fetch, fetched, stored, betterAuth } = yield* makeAgentsServer();
        const path = authorizePath({ client_id: claudeCode, redirect_uri: callback });

        const signedOut = yield* fetch(path);
        assert.strictEqual(signedOut.status, 302);
        const signIn = locationOf(signedOut);
        assert.strictEqual(signIn.pathname, "/connect/sign-in");
        assert.isNotNull(signIn.searchParams.get("sig"));
        assert.strictEqual(signIn.searchParams.get("client_id"), claudeCode);
        assert.strictEqual(signIn.searchParams.get("scope"), "read offline_access");
        assert.strictEqual(signIn.searchParams.get("resource"), resource);

        const ada = yield* createSignedInUser(betterAuth, "Ada");
        const signedIn = yield* fetch(path, { headers: { cookie: ada.cookie } });
        assert.strictEqual(locationOf(signedIn).pathname, "/connect/approve");

        assert.deepStrictEqual(fetched, []);
        const row = yield* stored(claudeCode);
        assert.deepStrictEqual(row?.redirectUris, [
          "http://localhost/callback",
          "http://127.0.0.1/callback",
        ]);
        assert.isDefined(row);
        assert.strictEqual(appIdentityOf(row).name, "Claude Code");
        yield* deleteUser(betterAuth, ada.user.id);
      }),
    timeout,
  );

  it.live(
    "works for every known app",
    () =>
      Effect.gen(function* () {
        const { fetch, fetched } = yield* makeAgentsServer();
        for (const { clientId, redirectUris } of knownApps.values()) {
          for (const uri of redirectUris) {
            const answer = yield* fetch(authorizePath({ client_id: clientId, redirect_uri: uri }));
            assert.strictEqual(locationOf(answer).pathname, "/connect/sign-in", uri);
          }
        }
        assert.deepStrictEqual(fetched, []);
      }),
    timeout,
  );

  it.live(
    "that is not known is fetched once, without credentials, and only what we need is kept",
    () =>
      Effect.gen(function* () {
        const clientId = `https://notes.example.com/${crypto.randomUUID()}.json`;
        const { fetch, fetched, stored } = yield* makeAgentsServer({
          [clientId]: document(clientId, {
            logo_uri: "https://notes.example.com/logo.png",
            contacts: ["someone@notes.example.com"],
          }),
        });
        const path = authorizePath({
          client_id: clientId,
          redirect_uri: "https://notes.example.com/callback",
        });
        for (let time = 0; time < 2; time += 1) {
          const answer = yield* fetch(path, { headers: { cookie: "secret=1" } });
          assert.strictEqual(locationOf(answer).pathname, "/connect/sign-in");
        }
        assert.strictEqual(fetched.length, 1);
        assert.strictEqual(fetched[0]?.init?.redirect, "manual");
        assert.isNull(new Headers(fetched[0]?.init?.headers).get("cookie"));
        const row = yield* stored(clientId);
        assert.isNull(row?.icon);
        assert.isNull(row?.contacts);
        assert.strictEqual(row?.tokenEndpointAuthMethod, "none");
      }),
    timeout,
  );

  it.effect("is refused when its document is unsafe, wrong or elsewhere", () =>
    Effect.gen(function* () {
      const address = "https://notes.example.com/app.json";
      const asked: Array<string> = [];
      const statusAt = (clientId: string, site?: Site, resolvesTo = "93.184.216.34") =>
        Effect.promise(() =>
          makeClientDocuments({
            fetch: (input) => {
              asked.push(urlOf(input));
              return site === undefined
                ? Promise.reject(new Error("No site."))
                : Promise.resolve(site());
            },
            resolve: () => Effect.succeed([resolvesTo]),
            ownHost: "localhost",
          })(clientId),
        ).pipe(Effect.map((answer) => answer.status));

      assert.strictEqual(yield* statusAt(address, document(address)), 200);
      asked.length = 0;
      for (const never of [
        "http://notes.example.com/app.json",
        "https://notes.example.com:8443/app.json",
        "https://user:pass@notes.example.com/app.json",
        "https://127.0.0.1/app.json",
        "https://2130706433/app.json",
        "https://0x7f.1/app.json",
        "https://[::1]/app.json",
        "https://169.254.169.254/app.json",
        "https://93.184.216.34/app.json",
        "https://localhost/app.json",
        "https://printer.local/app.json",
        "https://db.internal/app.json",
        "https://work.zeke.so/app.json",
        // Other spellings of an address that is fine.
        `${address}?n=1`,
        `${address}?`,
        `${address}#part`,
        "https://notes.example.com:443/app.json",
        "https://notes.example.com./app.json",
        "https://NOTES.example.com/app.json",
        "https://notes.example.com/a/../app.json",
        "https://notes.example.com/",
        "https://notes.example.com",
      ]) {
        assert.strictEqual(yield* statusAt(never, document(never)), 403, never);
      }
      assert.strictEqual(yield* statusAt(address, document(address), "10.0.0.1"), 403);
      assert.deepStrictEqual(asked, []);

      const refusals: ReadonlyArray<Site> = [
        () => Response.redirect("https://claude.ai/oauth/claude-code-client-metadata", 302),
        document(claudeCode),
        document(address, { redirect_uris: ["javascript:alert(1)"] }),
        document(address, { padding: "x".repeat(6000) }),
        () => new Response("{", { headers: { "content-type": "application/json" } }),
        () =>
          new Response(JSON.stringify({ client_id: address }), {
            headers: { "content-type": "text/html" },
          }),
      ];
      for (const [index, site] of refusals.entries()) {
        assert.strictEqual(yield* statusAt(address, site), 403, String(index));
      }
      for (const status of [400, 401, 403, 404, 410]) {
        assert.strictEqual(yield* statusAt(address, answering(status)), 403, String(status));
      }
      for (const status of [408, 429, 500, 503]) {
        assert.strictEqual(yield* statusAt(address, answering(status)), 503, String(status));
      }
      assert.strictEqual(yield* statusAt(address), 503);
      assert.strictEqual(yield* statusAt(address, breaksOff), 503);
      const documents = makeClientDocuments({
        fetch: () => Promise.reject(new Error("Not reached.")),
        resolve: unresolved,
        ownHost: "localhost",
      });
      assert.strictEqual((yield* Effect.promise(() => documents(address))).status, 503);
    }),
  );

  it.effect("cannot make one Worker instance fetch without end, nor use up others' share", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const release: Array<() => void> = [];
      const documents = makeClientDocuments({
        fetch: (input) => {
          const url = urlOf(input);
          asked.push(url);
          return url.startsWith("https://slow.")
            ? new Promise((_resolve, reject) => {
                release.push(() => reject(new Error("Too slow.")));
              })
            : Promise.reject(new Error("No site."));
        },
        resolve: () => Effect.succeed(["93.184.216.34"]),
        ownHost: "localhost",
      });
      const ask = (address: string) => Effect.promise(() => documents(address));

      // Addresses that are refused cost nothing.
      for (let time = 0; time < 100; time += 1) {
        yield* ask(`https://notes.example.com/app.json?n=${time}`);
      }
      assert.strictEqual(asked.length, 0);

      // Two at once from one site; another site still gets its turn.
      const slow = [1, 2, 3].map((n) => documents(`https://slow.example.com/${n}`));
      assert.strictEqual((yield* Effect.promise(() => slow[2] ?? Promise.reject())).status, 503);
      yield* ask("https://quick.example.com/app.json");
      assert.include(asked, "https://quick.example.com/app.json");
      assert.notInclude(asked, "https://slow.example.com/3");
      for (const end of release) {
        end();
      }
      yield* Effect.promise(() => Promise.all(slow));

      for (let time = 0; time < 100; time += 1) {
        yield* ask(`https://notes.example.com/${time}`);
      }
      assert.strictEqual(asked.filter((url) => url.startsWith("https://notes.")).length, 10);
      for (let time = 0; time < 100; time += 1) {
        yield* ask(`https://site-${time}.example.com/app.json`);
      }
      assert.strictEqual(asked.length, 60);
      assert.strictEqual((yield* ask(claudeCode)).status, 200);
    }),
  );

  it.live(
    "that is known works however many strangers' addresses came before",
    () =>
      Effect.gen(function* () {
        const { fetch } = yield* makeAgentsServer();
        const ask = (clientId: string, uri: string) =>
          fetch(authorizePath({ client_id: clientId, redirect_uri: uri }));
        // More sites than Better Auth's reader remembers in a minute.
        yield* Effect.forEach(
          Array.from({ length: 1050 }, (_, n) => `https://site-${n}.example.com/app.json`),
          (clientId) => ask(clientId, callback),
          { concurrency: 10 },
        );
        const answer = yield* ask(claudeCode, callback);
        assert.strictEqual(locationOf(answer).pathname, "/connect/sign-in");
      }),
    timeout,
  );

  it.live(
    "is one app under one spelling of its address, added only by a sign-in request, and counted",
    () =>
      Effect.gen(function* () {
        const clientId = `https://notes.example.com/${crypto.randomUUID()}.json`;
        const returnsTo = "https://notes.example.com/callback";
        const counted: Array<string> = [];
        let allowed = false;
        const { fetch, fetched, stored } = yield* makeAgentsServer(
          { [clientId]: document(clientId), [`${clientId}?n=1`]: document(`${clientId}?n=1`) },
          {
            allowsRegistration: (address) =>
              Effect.sync(() => {
                counted.push(address);
                return allowed;
              }),
          },
        );
        const ask = (id: string) =>
          fetch(authorizePath({ client_id: id, redirect_uri: returnsTo }), {
            // The page's own word for who is asking is not taken.
            headers: { "cf-connecting-ip": "203.0.113.7", "x-zeke-new-app-from": "other" },
          });
        for (const other of [`${clientId}?n=1`, `${claudeCode}?n=1`, `${clientId}#a`]) {
          assert.strictEqual((yield* ask(other)).status, 400, other);
          assert.isUndefined(yield* stored(other));
        }
        const token = yield* fetch(agentsAuthPaths.token, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "x-zeke-new-app-from": "203.0.113.7",
          },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            client_id: clientId,
            code: "x",
            code_verifier: "x".repeat(43),
            redirect_uri: returnsTo,
          }).toString(),
        });
        assert.isAtLeast(token.status, 400);
        assert.isUndefined(yield* stored(clientId));
        assert.deepStrictEqual([counted, fetched], [[], []]);

        assert.strictEqual((yield* ask(clientId)).status, 429);
        assert.isUndefined(yield* stored(clientId));
        allowed = true;
        for (let time = 0; time < 2; time += 1) {
          assert.strictEqual(locationOf(yield* ask(clientId)).pathname, "/connect/sign-in");
        }
        // Counted while it is new, and not once it is there; known apps never.
        yield* ask(claudeCode);
        assert.deepStrictEqual(counted, ["203.0.113.7", "203.0.113.7"]);
      }),
    timeout,
  );

  it.live(
    "keeps working while its site is down, and stops once its document is gone",
    () =>
      Effect.gen(function* () {
        const clientId = `https://notes.example.com/${crypto.randomUUID()}.json`;
        // Each server starts with nothing in memory, as after an hour or on another machine.
        const answerWith = (site: Site, deps: Partial<ConnectedAgentsDeps> = {}) =>
          Effect.gen(function* () {
            const { fetch } = yield* makeAgentsServer({ [clientId]: site }, deps);
            const answer = yield* fetch(
              authorizePath({
                client_id: clientId,
                redirect_uri: "https://notes.example.com/callback",
              }),
            );
            return answer.status === 302 ? locationOf(answer).pathname : answer.status;
          });
        const signIn = "/connect/sign-in";
        assert.strictEqual(yield* answerWith(document(clientId)), signIn);
        assert.strictEqual(yield* answerWith(answering(503)), signIn);
        assert.strictEqual(yield* answerWith(document(clientId), { resolve: unresolved }), signIn);
        assert.strictEqual(yield* answerWith(answering(404)), 400);
      }),
    timeout,
  );
});

describe("an app that registers itself", () => {
  it.live(
    "connects as Cursor, an older Claude Code and a web app do",
    () =>
      Effect.gen(function* () {
        const { fetch, register, stored } = yield* makeAgentsServer();
        const apps = [
          {
            said: {
              client_name: "Cursor",
              redirect_uris: ["cursor://anysphere.cursor-mcp/oauth/callback"],
              grant_types: ["authorization_code", "refresh_token"],
              response_types: ["code"],
              token_endpoint_auth_method: "none",
            },
            returnsTo: "cursor://anysphere.cursor-mcp/oauth/callback",
            shown: "Cursor",
          },
          {
            said: {
              client_name: "Claude Code (zeke)",
              redirect_uris: ["http://localhost:51234/callback"],
              token_endpoint_auth_method: "none",
            },
            // Another port than it registered: it picks one each time.
            returnsTo: callback,
            shown: "Unverified app",
          },
          {
            said: {
              client_name: "Notes",
              redirect_uris: ["https://notes.example.com/callback"],
              token_endpoint_auth_method: "client_secret_post",
              scope: "read openid",
            },
            returnsTo: "https://notes.example.com/callback",
            shown: "Notes",
          },
        ];
        for (const { said, returnsTo, shown } of apps) {
          const answer = yield* register(said, { origin: "https://notes.example.com" });
          assert.strictEqual(answer.status, 201, shown);
          assert.strictEqual(answer.headers.get("access-control-allow-origin"), "*");
          const registered = yield* readJson(answer);
          assert.strictEqual(registered["token_endpoint_auth_method"], "none");
          assert.strictEqual(registered["scope"], "read offline_access");
          assert.isUndefined(registered["client_secret"]);
          const clientId = String(registered["client_id"]);
          const row = yield* stored(clientId);
          assert.isDefined(row);
          assert.deepStrictEqual(appIdentityOf(row), {
            name: shown,
            verified: { kind: "self-registered" },
          });
          const asked = yield* fetch(
            authorizePath({
              client_id: clientId,
              redirect_uri: returnsTo,
              scope: "read openid messages:send",
            }),
          );
          const signIn = locationOf(asked);
          assert.strictEqual(signIn.pathname, "/connect/sign-in");
          assert.strictEqual(signIn.searchParams.get("scope"), "read messages:send offline_access");
        }
      }),
    timeout,
  );

  it.live(
    "never belongs to whoever's browser sent it",
    () =>
      Effect.gen(function* () {
        const { register, stored, betterAuth } = yield* makeAgentsServer();
        const ada = yield* createSignedInUser(betterAuth, "Ada");
        const answer = yield* register(
          { redirect_uris: [callback] },
          { cookie: ada.cookie, origin: "https://evil.example.com" },
        );
        const row = yield* stored(String((yield* readJson(answer))["client_id"]));
        assert.isDefined(row);
        assert.isNull(row.userId);
        yield* deleteUser(betterAuth, ada.user.id);
      }),
    timeout,
  );

  it.live("is refused with an unsafe address, no JSON, or too much of it", () =>
    Effect.gen(function* () {
      const { register } = yield* makeAgentsServer();
      const errorOf = (body: unknown) =>
        Effect.gen(function* () {
          const answer = yield* register(body);
          assert.strictEqual(answer.status, 400);
          return (yield* readJson(answer))["error"];
        });
      assert.strictEqual(
        yield* errorOf({ redirect_uris: ["zeke-desktop://sign-in/x"] }),
        "invalid_redirect_uri",
      );
      assert.strictEqual(yield* errorOf("{"), "invalid_client_metadata");
      assert.strictEqual(
        yield* errorOf({ redirect_uris: [callback], client_name: "x".repeat(20_000) }),
        "invalid_client_metadata",
      );
    }),
  );
});

describe("asking to sign in", () => {
  it.live(
    "needs PKCE with S256, and answers the app with our issuer",
    () =>
      Effect.gen(function* () {
        const { fetch } = yield* makeAgentsServer();
        const base = { client_id: claudeCode, redirect_uri: callback };
        for (const wrong of [
          { code_challenge: undefined, code_challenge_method: undefined },
          { code_challenge: "a".repeat(43), code_challenge_method: "plain" },
          { resource: "https://other.example.com/mcp" },
        ]) {
          const to = locationOf(yield* fetch(authorizePath({ ...base, ...wrong })));
          assert.strictEqual(`${to.origin}${to.pathname}`, callback);
          assert.isNotNull(to.searchParams.get("error"));
          assert.isNull(to.searchParams.get("code"));
          assert.strictEqual(to.searchParams.get("state"), "state-1");
          assert.strictEqual(to.searchParams.get("iss"), issuer);
        }
      }),
    timeout,
  );

  it.live(
    "never sends anyone to an address the app did not register",
    () =>
      Effect.gen(function* () {
        const { fetch } = yield* makeAgentsServer();
        for (const uri of [
          "https://evil.example.com/callback",
          "http://localhost:43111/other",
          "http://127.0.0.1.evil.example.com/callback",
          "javascript:alert(1)",
        ]) {
          const answer = yield* fetch(authorizePath({ client_id: claudeCode, redirect_uri: uri }));
          assert.strictEqual(answer.status, 400, uri);
          assert.isNull(answer.headers.get("location"));
          const html = yield* Effect.promise(() => answer.text());
          assert.include(html, "This link does not work");
          assert.notInclude(html, "evil");
        }
        const twice = `${authorizePath({ client_id: claudeCode, redirect_uri: callback })}&client_id=x`;
        assert.strictEqual((yield* fetch(twice)).status, 400);
        const long = authorizePath({ client_id: claudeCode, state: "x".repeat(9000) });
        assert.strictEqual((yield* fetch(long)).status, 400);
      }),
    timeout,
  );

  it.live("shows the approval page even when the app asks for none", () =>
    Effect.gen(function* () {
      const { fetch, betterAuth } = yield* makeAgentsServer();
      const ada = yield* createSignedInUser(betterAuth, "Ada");
      const path = authorizePath({
        client_id: claudeCode,
        redirect_uri: callback,
        prompt: "none",
      });
      const to = locationOf(yield* fetch(path, { headers: { cookie: ada.cookie } }));
      assert.strictEqual(to.pathname, "/connect/approve");
      yield* deleteUser(betterAuth, ada.user.id);
    }),
  );
});

describe("limits", () => {
  it.live("count by address, registering apart from the rest", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      const refuse = (what: string) => (address: string) =>
        Effect.sync(() => {
          seen.push(`${what} ${address}`);
          return false;
        });
      const { fetch, register } = yield* makeAgentsServer(
        {},
        { allowsRegistration: refuse("register"), allowsRequest: refuse("request") },
      );
      const headers = { "cf-connecting-ip": "2001:db8:1:2:3:4:5:6" };
      const answers = [
        yield* register({ redirect_uris: [callback] }, headers),
        yield* fetch(authorizePath({ client_id: claudeCode }), { headers }),
        yield* fetch(agentsAuthPaths.token, { method: "POST", headers }),
        yield* fetch(agentsAuthPaths.revoke, { method: "POST", headers }),
      ];
      for (const answer of answers) {
        assert.strictEqual(answer.status, 429);
      }
      const home = countedAddress("2001:db8:1:2:ffff::1");
      assert.deepStrictEqual(seen, [
        `register ${home}`,
        `request ${home}`,
        `request ${home}`,
        `request ${home}`,
      ]);
      assert.strictEqual(countedAddress("203.0.113.7"), "203.0.113.7");
    }),
  );
});
