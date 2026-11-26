import { assert, describe, it } from "@effect/vitest";
import { NotSignedIn } from "@zeke/shared";
import { Effect } from "effect";
import { codeChallengeFor, makeSignInSecrets } from "../src/main/accounts/pkce.ts";
import { ServerApi } from "../src/main/accounts/ServerApi.ts";
import { ada, makeFakeServer, scheme, serverAddress } from "./accountsFakes.ts";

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
