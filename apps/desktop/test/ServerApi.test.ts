import { assert, describe, it } from "@effect/vitest";
import { NotSignedIn } from "@zeke/shared";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { codeChallengeFor, makeSignInSecrets } from "../src/main/accounts/pkce.ts";
import { ServerApi } from "../src/main/accounts/ServerApi.ts";
import { ada, grace, makeFakeServer, scheme, serverAddress } from "./accountsFakes.ts";

/**
 * The app makes the code exchange itself, in place of driving the Electron
 * plugin's client (see `pkce.ts` and `ServerApi.ts`). These tests pin the
 * request to what `@better-auth/electron` 1.7.28's server reads and its own
 * client sends; `apps/server/test/signIn.test.ts` runs the same request
 * against the real plugin.
 */

const withApi = <A, E>(
  server: ReturnType<typeof makeFakeServer>,
  use: (api: ServerApi["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const api = yield* ServerApi;
    return yield* use(api);
  }).pipe(Effect.provide(ServerApi.layer({ serverAddress, scheme, fetch: server.fetch })));

describe("PKCE values", () => {
  it("make an S256 challenge in unpadded base64url, as Better Auth computes it", () => {
    // RFC 7636, appendix B.
    assert.strictEqual(
      codeChallengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
    const secrets = makeSignInSecrets();
    assert.match(secrets.codeVerifier, /^[A-Za-z0-9_-]{43}$/);
    assert.notStrictEqual(makeSignInSecrets().state, secrets.state);
  });
});

describe("ServerApi.exchangeCode", () => {
  it.effect(
    "sends the identifier, the state and the verifier, with the app's scheme as Origin",
    () =>
      Effect.gen(function* () {
        const server = makeFakeServer();
        const secrets = makeSignInSecrets();
        server.codes.set("abcdefghijklmnopqrstuvwxyz012345", {
          state: secrets.state,
          codeChallenge: secrets.codeChallenge,
          user: ada,
        });
        const session = yield* withApi(server, (api) =>
          api.exchangeCode(
            { identifier: "abcdefghijklmnopqrstuvwxyz012345", state: secrets.state },
            secrets.codeVerifier,
          ),
        );
        assert.deepStrictEqual(session.user, ada);

        const request = server.requests[0];
        assert.strictEqual(request?.method, "POST");
        assert.strictEqual(request?.path, "/api/auth/electron/token");
        assert.strictEqual(request?.headers["origin"], "zeke-desktop-dev:/");
        assert.strictEqual(request?.headers["content-type"], "application/json");
        assert.isUndefined(request?.headers["cookie"]);
        assert.isUndefined(request?.headers["authorization"]);
        assert.deepStrictEqual(JSON.parse(request?.body ?? ""), {
          token: "abcdefghijklmnopqrstuvwxyz012345",
          state: secrets.state,
          code_verifier: secrets.codeVerifier,
        });
      }),
  );

  it.effect("tells a spent code (404) from a mismatch (400)", () =>
    Effect.gen(function* () {
      const server = makeFakeServer();
      const secrets = makeSignInSecrets();
      const spent = yield* withApi(server, (api) =>
        api.exchangeCode({ identifier: "unknown", state: secrets.state }, secrets.codeVerifier),
      ).pipe(Effect.flip);
      assert.deepInclude(spent, { _tag: "SignInCodeRejected", reason: "spent-or-expired" });

      server.codes.set("known", { state: secrets.state, codeChallenge: "other", user: ada });
      const mismatch = yield* withApi(server, (api) =>
        api.exchangeCode({ identifier: "known", state: secrets.state }, secrets.codeVerifier),
      ).pipe(Effect.flip);
      assert.deepInclude(mismatch, { _tag: "SignInCodeRejected", reason: "mismatch" });
    }),
  );
});

describe("ServerApi.exchangeCode answers", () => {
  it.effect("refuses a user id the accounts file would not keep", () =>
    Effect.gen(function* () {
      const server = makeFakeServer();
      const secrets = makeSignInSecrets();
      server.codes.set("known", {
        state: secrets.state,
        codeChallenge: secrets.codeChallenge,
        user: { ...ada, id: "not an id!" },
      });
      const failure = yield* withApi(server, (api) =>
        api.exchangeCode({ identifier: "known", state: secrets.state }, secrets.codeVerifier),
      ).pipe(Effect.flip);
      assert.deepInclude(failure, { _tag: "ServerUnreachable", reason: "unexpected-answer" });
    }),
  );
});

describe("ServerApi.currentUser and signOut", () => {
  it.effect("send one bearer token and no cookie; 401 is NotSignedIn, the rest unreachable", () =>
    Effect.gen(function* () {
      const server = makeFakeServer();
      const token = server.addSession(ada);
      const user = yield* withApi(server, (api) => api.currentUser(token));
      assert.deepStrictEqual(user, { _tag: "CurrentUser", ...ada });
      assert.strictEqual(server.requests[0]?.headers["authorization"], `Bearer ${token}`);
      assert.isUndefined(server.requests[0]?.headers["cookie"]);

      const dead = yield* withApi(server, (api) => api.currentUser("unknown")).pipe(Effect.flip);
      assert.instanceOf(dead, NotSignedIn);

      server.mode = "unavailable";
      const unavailable = yield* withApi(server, (api) => api.currentUser(token)).pipe(Effect.flip);
      assert.deepInclude(unavailable, { _tag: "ServerUnreachable", reason: "unavailable" });

      server.mode = "down";
      const down = yield* withApi(server, (api) => api.currentUser(token)).pipe(Effect.flip);
      assert.deepInclude(down, { _tag: "ServerUnreachable", reason: "network" });

      server.mode = "up";
      yield* withApi(server, (api) => api.signOut(token));
      const signOut = server.requests.at(-1);
      assert.strictEqual(signOut?.path, "/api/auth/sign-out");
      assert.strictEqual(signOut?.headers["authorization"], `Bearer ${token}`);
      assert.strictEqual(signOut?.body, "{}");
      assert.isFalse(server.sessions.has(token));
    }),
  );

  it.effect("calls nothing when this build has no server", () =>
    Effect.gen(function* () {
      const server = makeFakeServer();
      const failure = yield* Effect.gen(function* () {
        const api = yield* ServerApi;
        return yield* api.currentUser("token");
      }).pipe(
        Effect.provide(ServerApi.layer({ serverAddress: undefined, scheme, fetch: server.fetch })),
        Effect.flip,
      );
      assert.deepInclude(failure, { _tag: "ServerUnreachable", reason: "no-server" });
      assert.strictEqual(server.requests.length, 0);
    }),
  );
});

/** A `fetch` that answers every request with `status` and `body`. */
const answering =
  (status: number, body: unknown = {}): typeof globalThis.fetch =>
  async () =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const withFetch = <A, E>(
  fetch: typeof globalThis.fetch,
  use: (api: ServerApi["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const api = yield* ServerApi;
    return yield* use(api);
  }).pipe(Effect.provide(ServerApi.layer({ serverAddress, scheme, fetch })));

const workspaceId = "00000000-0000-4000-8000-000000000001";

describe("ServerApi workspace calls", () => {
  it.effect("list with one bearer token, no cookie, no redirects, and decode the list", () =>
    Effect.gen(function* () {
      const server = makeFakeServer();
      const token = server.addSession(ada);
      server.addWorkspace("Analytical Engine", [[ada, "owner"]]);
      server.addWorkspace("Compilers", [[grace, "owner"]]);
      let init: RequestInit | undefined;
      const fetch: typeof globalThis.fetch = (input, requestInit) => {
        init = requestInit;
        return server.fetch(input, requestInit);
      };
      const list = yield* withFetch(fetch, (api) => api.listWorkspaces(token));
      assert.deepStrictEqual(list, {
        _tag: "WorkspaceList",
        workspaces: [
          { _tag: "Workspace", id: workspaceId, name: "Analytical Engine", role: "owner" },
        ],
      });
      const request = server.requests[0];
      assert.strictEqual(request?.method, "GET");
      assert.strictEqual(request?.path, "/api/workspaces");
      assert.deepStrictEqual(request?.headers, {
        accept: "application/json",
        authorization: `Bearer ${token}`,
        origin: "zeke-desktop-dev:/",
      });
      assert.isUndefined(request?.body);
      assert.strictEqual(init?.credentials, "omit");
      assert.strictEqual(init?.redirect, "error");
    }),
  );

  it.effect("create and rename send the name as JSON, and decode the workspace", () =>
    Effect.gen(function* () {
      const server = makeFakeServer();
      const token = server.addSession(ada);
      const created = yield* withFetch(server.fetch, (api) =>
        api.createWorkspace(token, "Babbage"),
      );
      assert.deepStrictEqual(created, {
        _tag: "Workspace",
        id: workspaceId,
        name: "Babbage",
        role: "owner",
      });
      const renamed = yield* withFetch(server.fetch, (api) =>
        api.renameWorkspace(token, workspaceId, "Difference Engine"),
      );
      assert.strictEqual(renamed.name, "Difference Engine");

      const [create, rename] = server.requests;
      assert.strictEqual(create?.method, "POST");
      assert.strictEqual(create?.path, "/api/workspaces");
      assert.strictEqual(rename?.method, "PATCH");
      assert.strictEqual(rename?.path, `/api/workspaces/${workspaceId}`);
      for (const request of [create, rename]) {
        assert.strictEqual(request?.headers["content-type"], "application/json");
        assert.strictEqual(request?.headers["authorization"], `Bearer ${token}`);
        assert.strictEqual(request?.headers["origin"], "zeke-desktop-dev:/");
        assert.isUndefined(request?.headers["cookie"]);
      }
      assert.strictEqual(create?.body, '{"name":"Babbage"}');
      assert.strictEqual(rename?.body, '{"name":"Difference Engine"}');
    }),
  );

  it.effect.each([
    [401, { _tag: "NotSignedIn" }],
    [403, { _tag: "WorkspaceActionNotAllowed" }],
    [404, { _tag: "WorkspaceNotFound" }],
    [400, { _tag: "InvalidWorkspaceRequest" }],
    [503, { _tag: "ServerUnreachable", reason: "unavailable" }],
    [500, { _tag: "ServerUnreachable", reason: "unexpected-answer" }],
    [201, { _tag: "ServerUnreachable", reason: "unexpected-answer" }],
    [302, { _tag: "ServerUnreachable", reason: "unexpected-answer" }],
  ] as const)("map a %d to its failure, for every workspace call", ([status, expected]) =>
    Effect.gen(function* () {
      const fetch = answering(status, {
        _tag: "Workspace",
        id: workspaceId,
        name: "x",
        role: "owner",
      });
      const failures = yield* withFetch(fetch, (api) =>
        Effect.all([
          api.listWorkspaces("token").pipe(Effect.flip),
          api.createWorkspace("token", "Babbage").pipe(Effect.flip),
          api.renameWorkspace("token", workspaceId, "Babbage").pipe(Effect.flip),
        ]),
      );
      for (const failure of failures) {
        assert.deepInclude(failure, expected);
        // Safe to log: no token, no body.
        assert.notInclude(JSON.stringify(failure), "token");
      }
    }),
  );

  it.effect("count a 200 whose body does not decode as an unexpected answer", () =>
    Effect.gen(function* () {
      const fetch = answering(200, {
        _tag: "Workspace",
        id: "not-a-uuid",
        name: "x",
        role: "owner",
      });
      const failures = yield* withFetch(fetch, (api) =>
        Effect.all([
          api.listWorkspaces("token").pipe(Effect.flip),
          api.createWorkspace("token", "Babbage").pipe(Effect.flip),
          api.renameWorkspace("token", workspaceId, "Babbage").pipe(Effect.flip),
        ]),
      );
      for (const failure of failures) {
        assert.deepInclude(failure, { _tag: "ServerUnreachable", reason: "unexpected-answer" });
      }
    }),
  );
});

/** A response that sends its status and headers, then never sends its body. */
const stalledResponse = (status: number, signal: AbortSignal | null | undefined) =>
  new Response(
    new ReadableStream({
      start(controller) {
        // Like a real `fetch`, aborting the request ends the body read.
        signal?.addEventListener("abort", () => controller.error(signal.reason));
      },
    }),
    { status, headers: { "content-type": "application/json" } },
  );

const stalledUnauthorized: typeof globalThis.fetch = async (_input, init) =>
  stalledResponse(401, init?.signal);

describe("ServerApi with a body that stalls", () => {
  it.live("acts on a 401 without waiting for its body", () =>
    Effect.gen(function* () {
      const fetch = stalledUnauthorized;
      const failure = yield* Effect.gen(function* () {
        const api = yield* ServerApi;
        return yield* api.currentUser("token");
      }).pipe(
        Effect.provide(ServerApi.layer({ serverAddress, scheme, fetch })),
        Effect.flip,
        Effect.timeoutOrElse({
          duration: "2 seconds",
          orElse: () => Effect.die(new Error("The 401 waited for its body")),
        }),
      );
      assert.instanceOf(failure, NotSignedIn);
    }),
  );

  it.effect("times out a 200 whose body never arrives, and cancels the read", () =>
    Effect.gen(function* () {
      let requestSignal: AbortSignal | null | undefined;
      const fetch: typeof globalThis.fetch = async (_input, init) => {
        requestSignal = init?.signal;
        return stalledResponse(200, init?.signal);
      };
      const failure = yield* Effect.gen(function* () {
        const api = yield* ServerApi;
        const checking = yield* Effect.forkChild(api.currentUser("token").pipe(Effect.flip));
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)));
        yield* TestClock.adjust("15 seconds");
        return yield* Fiber.join(checking);
      }).pipe(Effect.provide(ServerApi.layer({ serverAddress, scheme, fetch })));
      assert.deepInclude(failure, { _tag: "ServerUnreachable", reason: "timeout" });
      assert.isTrue(requestSignal?.aborted);
    }),
  );
});
