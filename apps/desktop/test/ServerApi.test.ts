import { assert, describe, it } from "@effect/vitest";
import {
  editRefusals,
  filePieceSize,
  NotSignedIn,
  refusalStatuses,
  WorkspaceActionNotAllowed,
} from "@zeke/shared";
import { DateTime, Effect, Fiber, Logger } from "effect";
import { TestClock } from "effect/testing";
import { codeChallengeFor, makeSignInSecrets } from "../src/main/accounts/pkce.ts";
import { RequestNotEncoded, ServerApi } from "../src/main/ServerApi.ts";
import { refusalSentence } from "../src/main/serverRefusals.ts";
import { ada, grace, makeFakeServer, scheme, serverAddress } from "./accountsFakes.ts";
import { installChannelRoutes } from "./channelsFakes.ts";
import { installMemberRoutes } from "./membersFakes.ts";
import { installLiveCheckRoute, installNotificationSettingsRoutes } from "./liveFakes.ts";
import { installMessageRoutes } from "./messagesFakes.ts";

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

/** A `fetch` that answers every request with `status` and a body that is not JSON, as a proxy's page. */
const answeringPage =
  (status: number, page = "<html><body>Access denied</body></html>"): typeof globalThis.fetch =>
  async () =>
    new Response(page, { status, headers: { "content-type": "text/html" } });

/** The tag our server sends with each refusal status that only one refusal has (`refusalStatuses`). */
const ourRefusalTags: Readonly<Record<number, string>> = {
  [refusalStatuses.InvalidWorkspaceRequest]: "InvalidWorkspaceRequest",
  [refusalStatuses.WorkspaceActionNotAllowed]: "WorkspaceActionNotAllowed",
  [refusalStatuses.ChannelNameTaken]: "ChannelNameTaken",
};

/** A `fetch` that answers every request with `status`, and our server's tagged body for a refusal. */
const answeringAsOurServer = (status: number) =>
  answering(status, { _tag: ourRefusalTags[status] ?? "Other", message: "No." });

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

  it.effect("delete sends bodyless JSON DELETE with bearer token and decodes WorkspaceList", () =>
    Effect.gen(function* () {
      const server = makeFakeServer();
      const token = server.addSession(ada);
      const firstId = server.addWorkspace("Analytical Engine", [[ada, "owner"]]);
      const keptId = server.addWorkspace("Difference Engine", [[ada, "admin"]]);
      let init: RequestInit | undefined;
      const fetch: typeof globalThis.fetch = (input, requestInit) => {
        init = requestInit;
        return server.fetch(input, requestInit);
      };
      const remaining = yield* withFetch(fetch, (api) => api.deleteWorkspace(token, firstId));
      assert.deepStrictEqual(remaining, {
        _tag: "WorkspaceList",
        workspaces: [{ _tag: "Workspace", id: keptId, name: "Difference Engine", role: "admin" }],
      });
      const request = server.requests[0];
      assert.strictEqual(request?.method, "DELETE");
      assert.strictEqual(request?.path, `/api/workspaces/${firstId}`);
      assert.deepStrictEqual(request?.headers, {
        accept: "application/json",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        origin: "zeke-desktop-dev:/",
      });
      assert.isUndefined(request?.body);
      assert.strictEqual(init?.credentials, "omit");
      assert.strictEqual(init?.redirect, "error");
    }),
  );

  it.effect.each([
    [401, { _tag: "NotSignedIn" }],
    [403, { _tag: "WorkspaceActionNotAllowed" }],
    [400, { _tag: "InvalidWorkspaceRequest" }],
    [503, { _tag: "ServerUnreachable", reason: "unavailable" }],
    [500, { _tag: "ServerUnreachable", reason: "unexpected-answer" }],
    [201, { _tag: "ServerUnreachable", reason: "unexpected-answer" }],
    [302, { _tag: "ServerUnreachable", reason: "unexpected-answer" }],
  ] as const)("map a %d to its failure, for every workspace call", ([status, expected]) =>
    Effect.gen(function* () {
      // A refusal carries our server's tag; any other body is a workspace,
      // so only the status can make it fail.
      const fetch = answering(
        status,
        ourRefusalTags[status] === undefined
          ? { _tag: "Workspace", id: workspaceId, name: "x", role: "owner" }
          : { _tag: ourRefusalTags[status], message: "No." },
      );
      const failures = yield* withFetch(fetch, (api) =>
        Effect.all([
          api.listWorkspaces("token").pipe(Effect.flip),
          api.createWorkspace("token", "Babbage").pipe(Effect.flip),
          api.renameWorkspace("token", workspaceId, "Babbage").pipe(Effect.flip),
          api.deleteWorkspace("token", workspaceId).pipe(Effect.flip),
        ]),
      );
      for (const failure of failures) {
        assert.deepInclude(failure, expected);
        // Safe to log: no token, no body.
        assert.notInclude(JSON.stringify(failure), "token");
      }
    }),
  );

  it.effect("read a 404 as the workspace gone only from a rename or delete with our tag", () =>
    Effect.gen(function* () {
      const tagged = answering(404, { _tag: "WorkspaceNotFound", message: "No." });
      const [renamed, deleted] = yield* withFetch(tagged, (api) =>
        Effect.all([
          api.renameWorkspace("token", workspaceId, "Babbage").pipe(Effect.flip),
          api.deleteWorkspace("token", workspaceId).pipe(Effect.flip),
        ]),
      );
      assert.deepInclude(renamed, { _tag: "WorkspaceNotFound" });
      assert.deepInclude(deleted, { _tag: "WorkspaceNotFound" });
      // A proxy's page, JSON without our tag, and routes that name no
      // workspace: none of them says the workspace is gone.
      const failures = yield* Effect.all([
        withFetch(answeringPage(404, "<h1>Not Found</h1>"), (api) =>
          api.renameWorkspace("token", workspaceId, "Babbage").pipe(Effect.flip),
        ),
        withFetch(answering(404, { error: "no route" }), (api) =>
          api.renameWorkspace("token", workspaceId, "Babbage").pipe(Effect.flip),
        ),
        withFetch(answeringPage(404, "<h1>Not Found</h1>"), (api) =>
          api.deleteWorkspace("token", workspaceId).pipe(Effect.flip),
        ),
        withFetch(answering(404, { error: "no route" }), (api) =>
          api.deleteWorkspace("token", workspaceId).pipe(Effect.flip),
        ),
        withFetch(tagged, (api) => api.listWorkspaces("token").pipe(Effect.flip)),
        withFetch(tagged, (api) => api.createWorkspace("token", "Babbage").pipe(Effect.flip)),
      ]);
      for (const failure of failures) {
        assert.deepInclude(failure, { _tag: "ServerUnreachable", reason: "unexpected-answer" });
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
          api.deleteWorkspace("token", workspaceId).pipe(Effect.flip),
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

const stalledForbidden: typeof globalThis.fetch = async (_input, init) =>
  stalledResponse(403, init?.signal);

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

  it.effect("times out a 403 whose body never arrives, since its tag is read", () =>
    Effect.gen(function* () {
      const fetch = stalledForbidden;
      const failure = yield* Effect.gen(function* () {
        const api = yield* ServerApi;
        const sending = yield* Effect.forkChild(
          api
            .sendMessage("token", workspaceId, workspaceId, {
              clientMessageId: "7b6a5948-3726-4154-8a3b-2c1d0e9f8a7b",
              text: "Hi",
            })
            .pipe(Effect.flip),
        );
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)));
        yield* TestClock.adjust("15 seconds");
        return yield* Fiber.join(sending);
      }).pipe(Effect.provide(ServerApi.layer({ serverAddress, scheme, fetch })));
      assert.deepInclude(failure, { _tag: "ServerUnreachable", reason: "timeout" });
    }),
  );
});

const linus = { id: "linusUserId0000000000000000000l", name: "Linus", email: "linus@test.invalid" };

/** Ada owns a workspace that Grace is a member of, with member and invite routes. */
const membersServer = () => {
  const server = makeFakeServer();
  const routes = installMemberRoutes(server);
  const token = server.addSession(ada);
  const id = server.addWorkspace("Analytical Engine", [
    [ada, "owner"],
    [grace, "member"],
    [linus, "guest"],
  ]);
  return { server, routes, token, id };
};

describe("ServerApi member calls", () => {
  it.effect("send each request with one bearer token, JSON where it changes something", () =>
    Effect.gen(function* () {
      const { server, token, id } = membersServer();
      const endsAt = DateTime.makeUnsafe("2099-01-01T23:59:59.999Z");
      yield* withFetch(server.fetch, (api) =>
        Effect.gen(function* () {
          const list = yield* api.listMembers(token, id);
          assert.deepStrictEqual(
            list.members.map((member) => [member.userId, member.role]),
            [
              [ada.id, "owner"],
              [grace.id, "member"],
              [linus.id, "guest"],
            ],
          );
          const changed = yield* api.changeMemberRole(token, id, grace.id, "admin");
          assert.strictEqual(changed.role, "admin");
          const dated = yield* api.setGuestAccessEnd(token, id, linus.id, endsAt);
          assert.deepStrictEqual(dated.accessEndsAt, endsAt);
          const cleared = yield* api.setGuestAccessEnd(token, id, linus.id, null);
          assert.isNull(cleared.accessEndsAt);
          const afterRemove = yield* api.removeMember(token, id, linus.id);
          assert.strictEqual(afterRemove.members.length, 2);
        }),
      );

      const [list, role, date, clear, remove] = server.requests;
      assert.deepStrictEqual(
        server.requests.map((request) => [request.method, request.path]),
        [
          ["GET", `/api/workspaces/${id}/members`],
          ["PATCH", `/api/workspaces/${id}/members/${grace.id}`],
          ["PATCH", `/api/workspaces/${id}/members/${linus.id}`],
          ["PATCH", `/api/workspaces/${id}/members/${linus.id}`],
          ["DELETE", `/api/workspaces/${id}/members/${linus.id}`],
        ],
      );
      assert.isUndefined(list?.headers["content-type"]);
      for (const request of [list, role, date, clear, remove]) {
        assert.strictEqual(request?.headers["authorization"], `Bearer ${token}`);
        assert.strictEqual(request?.headers["origin"], "zeke-desktop-dev:/");
        assert.isUndefined(request?.headers["cookie"]);
      }
      for (const request of [role, date, clear, remove]) {
        assert.strictEqual(request?.headers["content-type"], "application/json");
      }
      // Exactly one key in each change.
      assert.strictEqual(role?.body, '{"role":"admin"}');
      assert.strictEqual(date?.body, '{"accessEndsAt":"2099-01-01T23:59:59.999Z"}');
      assert.strictEqual(clear?.body, '{"accessEndsAt":null}');
      assert.isUndefined(remove?.body);
    }),
  );

  it.effect("leave with JSON and no body, and decode the workspaces left", () =>
    Effect.gen(function* () {
      const { server, id } = membersServer();
      const graceToken = server.addSession(grace);
      const left = yield* withFetch(server.fetch, (api) => api.leaveWorkspace(graceToken, id));
      assert.deepStrictEqual(left, { _tag: "WorkspaceList", workspaces: [] });
      const request = server.requests[0];
      assert.strictEqual(request?.method, "POST");
      assert.strictEqual(request?.path, `/api/workspaces/${id}/leave`);
      assert.strictEqual(request?.headers["content-type"], "application/json");
      assert.isUndefined(request?.body);
    }),
  );

  it.effect("tell which thing a 404 did not find, from its tag", () =>
    Effect.gen(function* () {
      const { server, token, id } = membersServer();
      const failures = yield* withFetch(server.fetch, (api) =>
        Effect.all([
          api.listMembers(token, "00000000-0000-4000-8000-00000000ffff").pipe(Effect.flip),
          api.removeMember(token, id, "nobody").pipe(Effect.flip),
          api.revokeInvite(token, id, "10000000-0000-4000-8000-00000000ffff").pipe(Effect.flip),
        ]),
      );
      assert.deepStrictEqual(
        failures.map((failure) => failure.name),
        ["WorkspaceNotFound", "MemberNotFound", "InviteNotFound"],
      );
    }),
  );

  it.effect("count a 404 without a known tag as an unexpected answer", () =>
    Effect.gen(function* () {
      const failures = yield* withFetch(answering(404, { error: "no route" }), (api) =>
        Effect.all([
          api.listMembers("token", workspaceId).pipe(Effect.flip),
          api.leaveWorkspace("token", workspaceId).pipe(Effect.flip),
          // A route that cannot answer MemberNotFound.
          api.listInvites("token", workspaceId).pipe(Effect.flip),
        ]),
      );
      for (const failure of failures) {
        assert.deepInclude(failure, { _tag: "ServerUnreachable", reason: "unexpected-answer" });
      }
      const memberNotFoundOnInvites = yield* withFetch(
        answering(404, { _tag: "MemberNotFound" }),
        (api) => api.listInvites("token", workspaceId).pipe(Effect.flip),
      );
      assert.deepInclude(memberNotFoundOnInvites, {
        _tag: "ServerUnreachable",
        reason: "unexpected-answer",
      });
    }),
  );

  it.effect.each([
    [401, { _tag: "NotSignedIn" }],
    [403, { _tag: "WorkspaceActionNotAllowed" }],
    [400, { _tag: "InvalidWorkspaceRequest" }],
    [503, { _tag: "ServerUnreachable", reason: "unavailable" }],
    [500, { _tag: "ServerUnreachable", reason: "unexpected-answer" }],
  ] as const)("map a %d to its failure, for every member and invite call", ([status, expected]) =>
    Effect.gen(function* () {
      const failures = yield* withFetch(answeringAsOurServer(status), (api) =>
        Effect.all([
          api.listMembers("token", workspaceId).pipe(Effect.flip),
          api.changeMemberRole("token", workspaceId, ada.id, "member").pipe(Effect.flip),
          api.setGuestAccessEnd("token", workspaceId, ada.id, null).pipe(Effect.flip),
          api.removeMember("token", workspaceId, ada.id).pipe(Effect.flip),
          api.leaveWorkspace("token", workspaceId).pipe(Effect.flip),
          api.listInvites("token", workspaceId).pipe(Effect.flip),
          api
            .createInvite("token", workspaceId, { role: "member", guestAccessEndsAt: null })
            .pipe(Effect.flip),
          api
            .sendEmailInvites("token", workspaceId, {
              emails: ["new@test.invalid"],
              role: "member",
              guestAccessEndsAt: null,
            })
            .pipe(Effect.flip),
          api
            .sendSlackInvites("token", workspaceId, [
              {
                slackPersonId: workspaceId,
                role: "member",
                guestAccessEndsAt: null,
              },
            ])
            .pipe(Effect.flip),
          api.resendInvite("token", workspaceId, workspaceId).pipe(Effect.flip),
          api.regenerateInvite("token", workspaceId, workspaceId).pipe(Effect.flip),
          api.revokeInvite("token", workspaceId, workspaceId).pipe(Effect.flip),
        ]),
      );
      for (const failure of failures) {
        assert.deepInclude(failure, expected);
      }
    }),
  );
});

describe("ServerApi invite calls", () => {
  it.effect("list, create and revoke links, with JSON where it changes something", () =>
    Effect.gen(function* () {
      const { server, token, id } = membersServer();
      const endsAt = DateTime.makeUnsafe("2099-01-01T23:59:59.999Z");
      const { created, guest, revoked } = yield* withFetch(server.fetch, (api) =>
        Effect.gen(function* () {
          const memberLink = yield* api.createInvite(token, id, {
            role: "member",
            guestAccessEndsAt: null,
          });
          const guestLink = yield* api.createInvite(token, id, {
            role: "guest",
            guestAccessEndsAt: endsAt,
          });
          const listed = yield* api.listInvites(token, id);
          assert.strictEqual(listed.invites.length, 2);
          return {
            created: memberLink,
            guest: guestLink,
            revoked: yield* api.revokeInvite(token, id, memberLink.id),
          };
        }),
      );
      assert.strictEqual(created.link, "https://zeke.test/invite#invite-code-1");
      assert.deepStrictEqual(guest.guestAccessEndsAt, endsAt);
      assert.deepStrictEqual(
        revoked.invites.map((invite) => invite.id),
        [guest.id],
      );
      const [member, guestRequest, list, revoke] = server.requests;
      assert.strictEqual(member?.body, '{"role":"member"}');
      assert.strictEqual(
        guestRequest?.body,
        '{"role":"guest","guestAccessEndsAt":"2099-01-01T23:59:59.999Z"}',
      );
      assert.strictEqual(list?.method, "GET");
      assert.strictEqual(list?.path, `/api/workspaces/${id}/invites`);
      assert.strictEqual(revoke?.method, "DELETE");
      assert.strictEqual(revoke?.path, `/api/workspaces/${id}/invites/${created.id}`);
      assert.strictEqual(revoke?.headers["content-type"], "application/json");
      assert.isUndefined(revoke?.body);
    }),
  );

  it.effect("refuse a body that does not encode as a bug of their own, without a request", () =>
    Effect.gen(function* () {
      const { server, token, id } = membersServer();
      // An end date on a link that is not for a guest: the request Schema
      // refuses it, as it would any value a bug let through.
      const failure = yield* withFetch(server.fetch, (api) =>
        api
          .createInvite(token, id, {
            role: "member",
            guestAccessEndsAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
          })
          .pipe(Effect.flip),
      );
      // Not a 400 from the server, which the window would explain as a date.
      assert.instanceOf(failure, RequestNotEncoded);
      assert.strictEqual(server.requests.length, 0);
    }),
  );

  it.effect("regenerate a link with one call, answering the new link", () =>
    Effect.gen(function* () {
      const { server, routes, token, id } = membersServer();
      const old = routes.addInvite(id, ada, "member");
      const created = yield* withFetch(server.fetch, (api) =>
        api.regenerateInvite(token, id, old.id),
      );
      assert.strictEqual(created.role, "member");
      assert.notStrictEqual(created.id, old.id);
      assert.include(created.link, "/invite#");
      assert.strictEqual(server.requests[0]?.method, "POST");
      assert.strictEqual(
        server.requests[0]?.path,
        `/api/workspaces/${id}/invites/${old.id}/regenerate`,
      );
      assert.strictEqual(server.requests[0]?.headers["content-type"], "application/json");
      const gone = yield* withFetch(server.fetch, (api) =>
        api.regenerateInvite(token, id, old.id).pipe(Effect.flip),
      );
      assert.deepInclude(gone, { _tag: "InviteNotFound" });
    }),
  );

  it.effect("send email invites and resend an email invite, reading each refusal tag", () =>
    Effect.gen(function* () {
      const { server, routes, token, id } = membersServer();
      routes.emailControls.failEmails.add("bounce@test.invalid");
      const endsAt = DateTime.makeUnsafe("2099-01-01T23:59:59.999Z");

      const sent = yield* withFetch(server.fetch, (api) =>
        api.sendEmailInvites(token, id, {
          emails: ["new@test.invalid", grace.email, "bounce@test.invalid"],
          role: "guest",
          guestAccessEndsAt: endsAt,
        }),
      );
      assert.strictEqual(sent.sent.length, 1);
      assert.strictEqual(sent.sent[0]?.email, "new@test.invalid");
      assert.deepStrictEqual(sent.sent[0]?.guestAccessEndsAt, endsAt);
      assert.deepStrictEqual(sent.alreadyMembers, [grace.email]);
      assert.deepStrictEqual(sent.failed, [
        { email: "bounce@test.invalid", message: "Could not deliver email." },
      ]);
      assert.strictEqual(server.requests[0]?.method, "POST");
      assert.strictEqual(server.requests[0]?.path, `/api/workspaces/${id}/invites/email`);

      const inviteId = sent.sent[0]!.id;
      const resent = yield* withFetch(server.fetch, (api) => api.resendInvite(token, id, inviteId));
      assert.notStrictEqual(resent.invite.id, inviteId);
      assert.strictEqual(resent.invite.email, "new@test.invalid");
      assert.strictEqual(resent.invites.length, 1);
      assert.strictEqual(server.requests[1]?.method, "POST");
      assert.strictEqual(
        server.requests[1]?.path,
        `/api/workspaces/${id}/invites/${inviteId}/resend`,
      );
      assert.strictEqual(server.requests[1]?.headers["content-type"], "application/json");

      // Resend failure carries the server's sentence so the user learns the old link was cancelled.
      routes.emailControls.failResend = true;
      const sendFailed = yield* withFetch(server.fetch, (api) =>
        api.resendInvite(token, id, resent.invite.id).pipe(Effect.flip),
      );
      assert.deepInclude(sendFailed, {
        _tag: "EmailInviteSendFailed",
        message: "This address can't receive invite emails.",
      });
      routes.emailControls.failResend = false;

      // Rate-limited and disabled refusals are read distinctly.
      routes.emailControls.rateLimitEmails = true;
      const limited = yield* withFetch(server.fetch, (api) =>
        api
          .sendEmailInvites(token, id, {
            emails: ["again@test.invalid"],
            role: "member",
            guestAccessEndsAt: null,
          })
          .pipe(Effect.flip),
      );
      assert.deepInclude(limited, { _tag: "TooManyEmailInvites" });
      routes.emailControls.rateLimitEmails = false;

      routes.emailControls.emailEnabled = false;
      const listedDisabled = yield* withFetch(server.fetch, (api) => api.listInvites(token, id));
      assert.strictEqual(listedDisabled.emailEnabled, false);
      const disabled = yield* withFetch(server.fetch, (api) =>
        api
          .sendEmailInvites(token, id, {
            emails: ["again@test.invalid"],
            role: "member",
            guestAccessEndsAt: null,
          })
          .pipe(Effect.flip),
      );
      assert.deepInclude(disabled, { _tag: "EmailInvitesDisabled" });
    }),
  );

  it.effect("refuse an unencodable email invite request without calling the server", () =>
    Effect.gen(function* () {
      const { server, token, id } = membersServer();
      const failure = yield* withFetch(server.fetch, (api) =>
        api
          .sendEmailInvites(token, id, {
            emails: [],
            role: "member",
            guestAccessEndsAt: null,
          })
          .pipe(Effect.flip),
      );
      assert.instanceOf(failure, RequestNotEncoded);
      assert.strictEqual(server.requests.length, 0);
    }),
  );

  it.effect("send Slack invites, reading outcomes and every refusal tag", () =>
    Effect.gen(function* () {
      const { server, routes, token, id } = membersServer();
      const memberPerson = routes.addSlackPerson({
        id: "00000000-0000-4000-8000-000000000101",
        name: "Dana",
        email: "dana@test.invalid",
      });
      const guestPerson = routes.addSlackPerson({
        id: "00000000-0000-4000-8000-000000000102",
        name: "Eli",
        email: "eli@test.invalid",
      });
      const alreadyPerson = routes.addSlackPerson({
        id: "00000000-0000-4000-8000-000000000103",
        name: "Grace",
        email: grace.email,
      });
      const noMailPerson = routes.addSlackPerson({
        id: "00000000-0000-4000-8000-000000000104",
        name: "No Mail",
        email: null,
      });
      const dupPerson = routes.addSlackPerson({
        id: "00000000-0000-4000-8000-000000000105",
        name: "Twin",
        email: "dana@test.invalid",
      });
      const bouncePerson = routes.addSlackPerson({
        id: "00000000-0000-4000-8000-000000000106",
        name: "Bounce",
        email: "bounce@test.invalid",
      });
      routes.emailControls.failEmails.add("bounce@test.invalid");
      const endsAt = DateTime.makeUnsafe("2099-01-01T23:59:59.999Z");

      const sent = yield* withFetch(server.fetch, (api) =>
        api.sendSlackInvites(token, id, [
          { slackPersonId: memberPerson.id, role: "member", guestAccessEndsAt: null },
          { slackPersonId: guestPerson.id, role: "guest", guestAccessEndsAt: endsAt },
          { slackPersonId: alreadyPerson.id, role: "member", guestAccessEndsAt: null },
          { slackPersonId: noMailPerson.id, role: "member", guestAccessEndsAt: null },
          { slackPersonId: dupPerson.id, role: "member", guestAccessEndsAt: null },
          { slackPersonId: bouncePerson.id, role: "member", guestAccessEndsAt: null },
        ]),
      );
      assert.strictEqual(sent.sent.length, 2);
      assert.strictEqual(sent.sent[0]?.email, "dana@test.invalid");
      assert.deepStrictEqual(sent.sent[1]?.guestAccessEndsAt, endsAt);
      assert.deepStrictEqual(sent.alreadyMembers, ["Grace"]);
      assert.deepStrictEqual(sent.noEmail, ["No Mail"]);
      assert.deepStrictEqual(sent.duplicateEmail, ["Twin"]);
      assert.deepStrictEqual(sent.failed, [
        {
          slackPersonId: bouncePerson.id,
          name: "Bounce",
          message: "Could not deliver email.",
        },
      ]);
      assert.strictEqual(server.requests[0]?.method, "POST");
      assert.strictEqual(server.requests[0]?.path, `/api/workspaces/${id}/invites/slack`);

      const missing = yield* withFetch(server.fetch, (api) =>
        api
          .sendSlackInvites(token, id, [
            {
              slackPersonId: "00000000-0000-4000-8000-000000000999",
              role: "member",
              guestAccessEndsAt: null,
            },
          ])
          .pipe(Effect.flip),
      );
      assert.deepInclude(missing, { _tag: "SlackPersonNotFound" });

      routes.emailControls.rateLimitEmails = true;
      const limited = yield* withFetch(server.fetch, (api) =>
        api
          .sendSlackInvites(token, id, [
            { slackPersonId: memberPerson.id, role: "member", guestAccessEndsAt: null },
          ])
          .pipe(Effect.flip),
      );
      assert.deepInclude(limited, { _tag: "TooManyEmailInvites" });
      routes.emailControls.rateLimitEmails = false;

      routes.emailControls.emailEnabled = false;
      const disabled = yield* withFetch(server.fetch, (api) =>
        api
          .sendSlackInvites(token, id, [
            { slackPersonId: memberPerson.id, role: "member", guestAccessEndsAt: null },
          ])
          .pipe(Effect.flip),
      );
      assert.deepInclude(disabled, { _tag: "EmailInvitesDisabled" });
    }),
  );

  it.effect("refuse an unencodable Slack invite request without calling the server", () =>
    Effect.gen(function* () {
      const { server, token, id } = membersServer();
      const emptyFailure = yield* withFetch(server.fetch, (api) =>
        api.sendSlackInvites(token, id, []).pipe(Effect.flip),
      );
      const nonGuestDateFailure = yield* withFetch(server.fetch, (api) =>
        api
          .sendSlackInvites(token, id, [
            {
              slackPersonId: "00000000-0000-4000-8000-000000000101",
              role: "member",
              guestAccessEndsAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
            },
          ])
          .pipe(Effect.flip),
      );
      assert.instanceOf(emptyFailure, RequestNotEncoded);
      assert.instanceOf(nonGuestDateFailure, RequestNotEncoded);
      assert.strictEqual(server.requests.length, 0);
    }),
  );

  it.effect("preview without a token, and accept with one", () =>
    Effect.gen(function* () {
      const { server, routes, id } = membersServer();
      const invite = routes.addInvite(id, ada, "guest");
      const graceToken = server.addSession(grace);
      const newcomer = {
        id: "newUserId00000000000000000000n",
        name: "New",
        email: "new@test.invalid",
      };
      const newcomerToken = server.addSession(newcomer);
      const lateToken = server.addSession({ ...newcomer, id: "lateUserId0000000000000000000l" });
      const { preview, member, joined, spent } = yield* withFetch(server.fetch, (api) =>
        Effect.gen(function* () {
          const previewAnswer = yield* api.previewInvite(invite.code);
          // Someone already in the workspace does not spend the link.
          const memberAnswer = yield* api.acceptInvite(graceToken, invite.code);
          const joinedAnswer = yield* api.acceptInvite(newcomerToken, invite.code);
          return {
            preview: previewAnswer,
            member: memberAnswer,
            joined: joinedAnswer,
            // A guest link is spent by its first use.
            spent: yield* api.acceptInvite(lateToken, invite.code).pipe(Effect.flip),
          };
        }),
      );
      assert.deepStrictEqual(preview, {
        _tag: "InvitePreview",
        workspaceName: "Analytical Engine",
        role: "guest",
      });
      assert.isTrue(member.alreadyMember);
      assert.isFalse(joined.alreadyMember);
      assert.strictEqual(joined.workspace.role, "guest");
      assert.deepInclude(spent, { _tag: "InviteNotFound" });

      const [previewRequest, acceptRequest] = server.requests;
      assert.strictEqual(previewRequest?.method, "POST");
      assert.strictEqual(previewRequest?.path, "/api/invites/preview");
      assert.isUndefined(previewRequest?.headers["authorization"]);
      assert.strictEqual(previewRequest?.headers["content-type"], "application/json");
      assert.strictEqual(previewRequest?.body, JSON.stringify({ code: invite.code }));
      assert.strictEqual(acceptRequest?.path, "/api/invites/accept");
      assert.strictEqual(acceptRequest?.headers["authorization"], `Bearer ${graceToken}`);
      assert.strictEqual(acceptRequest?.body, JSON.stringify({ code: invite.code }));
    }),
  );

  it.effect("answer a code that does not encode as not found, without a request", () =>
    Effect.gen(function* () {
      const { server } = membersServer();
      const failures = yield* withFetch(server.fetch, (api) =>
        Effect.all([
          api.previewInvite(" code ").pipe(Effect.flip),
          api.acceptInvite("token", "").pipe(Effect.flip),
        ]),
      );
      for (const failure of failures) {
        assert.deepInclude(failure, { _tag: "InviteNotFound" });
      }
      assert.strictEqual(server.requests.length, 0);
    }),
  );

  it.effect.each([
    [404, "InviteNotFound", "InviteNotFound", "InviteNotFound"],
    [400, "InvalidWorkspaceRequest", "InviteNotFound", "InviteNotFound"],
    [401, "NotSignedIn", "ServerUnreachable", "NotSignedIn"],
    [503, "WorkspacesUnavailable", "ServerUnreachable", "ServerUnreachable"],
    // Our server's refusals, but not its answer for these routes.
    [404, "WorkspaceNotFound", "ServerUnreachable", "ServerUnreachable"],
    [403, "WorkspaceActionNotAllowed", "ServerUnreachable", "ServerUnreachable"],
  ] as const)("map a %d %s from the invite code routes", ([status, tag, previewTag, acceptTag]) =>
    Effect.gen(function* () {
      const [preview, accept] = yield* withFetch(answering(status, { _tag: tag }), (api) =>
        Effect.all([
          api.previewInvite("code").pipe(Effect.flip),
          api.acceptInvite("token", "code").pipe(Effect.flip),
        ]),
      );
      assert.deepInclude(preview, { _tag: previewTag });
      assert.deepInclude(accept, { _tag: acceptTag });
    }),
  );

  it.effect.each([404, 400])(
    "count a %d without our tag from the invite code routes as unexpected",
    (status) =>
      Effect.gen(function* () {
        const failures = yield* Effect.all([
          withFetch(answeringPage(status), (api) => api.previewInvite("code").pipe(Effect.flip)),
          withFetch(answering(status, { error: "nope" }), (api) =>
            api.acceptInvite("token", "code").pipe(Effect.flip),
          ),
        ]);
        for (const failure of failures) {
          assert.deepInclude(failure, { _tag: "ServerUnreachable", reason: "unexpected-answer" });
        }
      }),
  );
});

/** Ada owns a workspace with Grace and Linus, and #design with Ada and Grace. */
const channelsServer = () => {
  const { server, token, id } = membersServer();
  const routes = installChannelRoutes(server);
  const design = routes.addChannel(id, "design", "public", [ada, grace]);
  return { server, routes, token, id, design };
};

describe("ServerApi channel calls", () => {
  it.effect("send each request with one bearer token, JSON where it changes something", () =>
    Effect.gen(function* () {
      const { server, token, id, design } = channelsServer();
      yield* withFetch(server.fetch, (api) =>
        Effect.gen(function* () {
          const list = yield* api.listChannels(token, id);
          assert.deepStrictEqual(
            list.channels.map((channel) => channel.name),
            ["general", "design"],
          );
          const created = yield* api.createChannel(token, id, {
            name: "ideas",
            visibility: "private",
          });
          assert.strictEqual(created.visibility, "private");
          const renamed = yield* api.renameChannel(token, id, design.id, "art");
          assert.strictEqual(renamed.name, "art");
          const browsed = yield* api.listPublicChannels(token, id);
          assert.deepStrictEqual(
            browsed.channels.map((channel) => channel.name),
            ["art", "general"],
          );
          const people = yield* api.listChannelMembers(token, id, design.id);
          assert.strictEqual(people.members.length, 2);
          const added = yield* api.addChannelMember(token, id, design.id, linus.id);
          assert.strictEqual(added.members.length, 3);
          const removed = yield* api.removeChannelMember(token, id, design.id, linus.id);
          assert.strictEqual(removed.members.length, 2);
          const left = yield* api.leaveChannel(token, id, design.id);
          assert.deepStrictEqual(
            left.channels.map((channel) => channel.name),
            ["general", "ideas"],
          );
          const joined = yield* api.joinChannel(token, id, design.id);
          assert.strictEqual(joined.channels.length, 3);
        }),
      );

      const channelPath = `/api/workspaces/${id}/channels/${design.id}`;
      assert.deepStrictEqual(
        server.requests.map((request) => [request.method, request.path]),
        [
          ["GET", `/api/workspaces/${id}/channels`],
          ["POST", `/api/workspaces/${id}/channels`],
          ["PATCH", channelPath],
          ["GET", `/api/workspaces/${id}/public-channels`],
          ["GET", `${channelPath}/members`],
          ["POST", `${channelPath}/members`],
          ["DELETE", `${channelPath}/members/${linus.id}`],
          ["POST", `${channelPath}/leave`],
          ["POST", `${channelPath}/join`],
        ],
      );
      for (const request of server.requests) {
        assert.strictEqual(request.headers["authorization"], `Bearer ${token}`);
        assert.strictEqual(request.headers["origin"], "zeke-desktop-dev:/");
        assert.isUndefined(request.headers["cookie"]);
        assert.strictEqual(
          request.headers["content-type"],
          request.method === "GET" ? undefined : "application/json",
        );
      }
      const [, create, rename, , , add, remove, leave, join] = server.requests;
      assert.strictEqual(create?.body, '{"name":"ideas","visibility":"private"}');
      assert.strictEqual(rename?.body, '{"name":"art"}');
      assert.strictEqual(add?.body, `{"userId":"${linus.id}"}`);
      for (const request of [remove, leave, join]) {
        assert.isUndefined(request?.body);
      }
    }),
  );

  it.effect("tell which thing a 404 did not find, and a taken name, from the answer", () =>
    Effect.gen(function* () {
      const { server, token, id, design, routes } = channelsServer();
      const secret = routes.addChannel(id, "secret", "private", [grace]);
      const failures = yield* withFetch(server.fetch, (api) =>
        Effect.all([
          api.listChannels(token, "00000000-0000-4000-8000-00000000ffff").pipe(Effect.flip),
          api.renameChannel(token, id, secret.id, "open").pipe(Effect.flip),
          api.removeChannelMember(token, id, design.id, "nobody").pipe(Effect.flip),
          api.createChannel(token, id, { name: "secret", visibility: "public" }).pipe(Effect.flip),
          api.renameChannel(token, id, design.id, "general").pipe(Effect.flip),
        ]),
      );
      assert.deepStrictEqual(
        failures.map((failure) => failure.name),
        [
          "WorkspaceNotFound",
          "ChannelNotFound",
          "MemberNotFound",
          "ChannelNameTaken",
          "ChannelNameTaken",
        ],
      );
    }),
  );

  it.effect("count a 404 without a known tag as an unexpected answer", () =>
    Effect.gen(function* () {
      const failures = yield* withFetch(answering(404, { error: "no route" }), (api) =>
        Effect.all([
          api.listChannels("token", workspaceId).pipe(Effect.flip),
          api.joinChannel("token", workspaceId, workspaceId).pipe(Effect.flip),
        ]),
      );
      const channelNotFoundOnList = yield* withFetch(
        answering(404, { _tag: "ChannelNotFound" }),
        // Listing names no channel, so it cannot answer ChannelNotFound.
        (api) => api.listChannels("token", workspaceId).pipe(Effect.flip),
      );
      for (const failure of [...failures, channelNotFoundOnList]) {
        assert.deepInclude(failure, { _tag: "ServerUnreachable", reason: "unexpected-answer" });
      }
    }),
  );

  it.effect.each([
    [401, { _tag: "NotSignedIn" }],
    [403, { _tag: "WorkspaceActionNotAllowed" }],
    [400, { _tag: "InvalidWorkspaceRequest" }],
    [503, { _tag: "ServerUnreachable", reason: "unavailable" }],
    [500, { _tag: "ServerUnreachable", reason: "unexpected-answer" }],
  ] as const)("map a %d to its failure, for every channel call", ([status, expected]) =>
    Effect.gen(function* () {
      const channelId = workspaceId;
      const failures = yield* withFetch(answeringAsOurServer(status), (api) =>
        Effect.all([
          api.listChannels("token", workspaceId).pipe(Effect.flip),
          api.listPublicChannels("token", workspaceId).pipe(Effect.flip),
          api
            .createChannel("token", workspaceId, { name: "ideas", visibility: "public" })
            .pipe(Effect.flip),
          api.renameChannel("token", workspaceId, channelId, "ideas").pipe(Effect.flip),
          api.joinChannel("token", workspaceId, channelId).pipe(Effect.flip),
          api.leaveChannel("token", workspaceId, channelId).pipe(Effect.flip),
          api.listChannelMembers("token", workspaceId, channelId).pipe(Effect.flip),
          api.addChannelMember("token", workspaceId, channelId, ada.id).pipe(Effect.flip),
          api.removeChannelMember("token", workspaceId, channelId, ada.id).pipe(Effect.flip),
        ]),
      );
      for (const failure of failures) {
        assert.deepInclude(failure, expected);
      }
    }),
  );

  it.effect("count a 409 as a taken name only on create and rename", () =>
    Effect.gen(function* () {
      const channelId = workspaceId;
      const [named, others] = yield* withFetch(answeringAsOurServer(409), (api) =>
        Effect.all([
          Effect.all([
            api
              .createChannel("token", workspaceId, { name: "ideas", visibility: "public" })
              .pipe(Effect.flip),
            api.renameChannel("token", workspaceId, channelId, "ideas").pipe(Effect.flip),
          ]),
          // The server answers 409 only where a name is chosen.
          Effect.all([
            api.listChannels("token", workspaceId).pipe(Effect.flip),
            api.listPublicChannels("token", workspaceId).pipe(Effect.flip),
            api.joinChannel("token", workspaceId, channelId).pipe(Effect.flip),
            api.leaveChannel("token", workspaceId, channelId).pipe(Effect.flip),
            api.listChannelMembers("token", workspaceId, channelId).pipe(Effect.flip),
            api.addChannelMember("token", workspaceId, channelId, ada.id).pipe(Effect.flip),
            api.removeChannelMember("token", workspaceId, channelId, ada.id).pipe(Effect.flip),
          ]),
        ]),
      );
      for (const failure of named) {
        assert.deepInclude(failure, { _tag: "ChannelNameTaken" });
      }
      assert.strictEqual(others.length, 7);
      for (const failure of others) {
        assert.deepInclude(failure, { _tag: "ServerUnreachable", reason: "unexpected-answer" });
      }
    }),
  );

  it.effect("send nothing for a name the request Schema refuses", () =>
    Effect.gen(function* () {
      const { server, token, id } = channelsServer();
      const failure = yield* withFetch(server.fetch, (api) =>
        api
          .createChannel(token, id, { name: "Not A Name", visibility: "public" })
          .pipe(Effect.flip),
      );
      assert.instanceOf(failure, RequestNotEncoded);
      assert.deepStrictEqual(server.requests, []);
    }),
  );
});

/** Ada owns a workspace with #design, where Grace wrote three messages. */
const messagesServer = () => {
  const { server, routes, token, id, design } = channelsServer();
  const messageRoutes = installMessageRoutes(server, routes);
  messageRoutes.postMany(design, grace, 3);
  return { server, token, id, design, messageRoutes };
};

const clientMessageId = "7b6a5948-3726-4154-8a3b-2c1d0e9f8a7b";

describe("ServerApi conversation calls", () => {
  it.effect("send each request with one bearer token, JSON where it changes something", () =>
    Effect.gen(function* () {
      const { server, token, id, design } = channelsServer();
      // Linus, a guest, shares #design with both, so the rules allow him.
      design.members.add(linus.id);
      const conversations = `/api/workspaces/${id}/conversations`;
      const [conversationId, groupId] = yield* withFetch(server.fetch, (api) =>
        Effect.gen(function* () {
          const candidates = yield* api.listConversationCandidates(token, id);
          assert.deepStrictEqual(
            candidates.people.map((person) => person.name),
            ["Grace", "Linus"],
          );
          const none = yield* api.findConversation(token, id, [grace.id]);
          assert.isNull(none.conversation);
          const started = yield* api.startConversation(token, id, [grace.id]);
          assert.isTrue(started.created);
          const found = yield* api.findConversation(token, id, [grace.id]);
          assert.strictEqual(found.conversation?.id, started.conversation.id);
          const group = yield* api.addConversationPeople(
            token,
            id,
            started.conversation.id,
            [linus.id],
            "shared",
          );
          assert.deepStrictEqual(
            group.conversation.people.map((person) => person.name),
            ["Ada", "Grace", "Linus"],
          );
          const hidden = yield* api.hideConversation(token, id, started.conversation.id);
          assert.deepStrictEqual(hidden, { _tag: "ConversationHidden" });
          return [started.conversation.id, group.conversation.id] as const;
        }),
      );
      assert.notStrictEqual(conversationId, groupId);
      assert.deepStrictEqual(
        server.requests.map((request) => [request.method, request.path]),
        [
          ["GET", `/api/workspaces/${id}/conversation-candidates`],
          ["POST", `${conversations}/find`],
          ["POST", conversations],
          ["POST", `${conversations}/find`],
          ["POST", `${conversations}/${conversationId}/people`],
          ["POST", `${conversations}/${conversationId}/hide`],
        ],
      );
      for (const request of server.requests) {
        assert.strictEqual(request.headers["authorization"], `Bearer ${token}`);
        assert.isUndefined(request.headers["cookie"]);
        assert.strictEqual(
          request.headers["content-type"],
          request.method === "GET" ? undefined : "application/json",
        );
      }
      const [, find, start, , people, hide] = server.requests;
      assert.strictEqual(find?.body, `{"userIds":["${grace.id}"]}`);
      assert.strictEqual(start?.body, `{"userIds":["${grace.id}"]}`);
      assert.strictEqual(people?.body, `{"userIds":["${linus.id}"],"history":"shared"}`);
      assert.isUndefined(hide?.body);
    }),
  );

  it.effect("keep the sentence of our server's refusal, and only that", () =>
    Effect.gen(function* () {
      const sentence = "A conversation holds at most 9 people.";
      const [withSentence, withoutSentence, tooLong, page] = yield* Effect.all([
        withFetch(answering(403, { _tag: "WorkspaceActionNotAllowed", message: sentence }), (api) =>
          api.startConversation("token", workspaceId, []).pipe(Effect.flip),
        ),
        withFetch(answering(403, { _tag: "WorkspaceActionNotAllowed" }), (api) =>
          api.startConversation("token", workspaceId, []).pipe(Effect.flip),
        ),
        withFetch(
          answering(403, { _tag: "WorkspaceActionNotAllowed", message: "x".repeat(301) }),
          (api) => api.startConversation("token", workspaceId, []).pipe(Effect.flip),
        ),
        withFetch(answeringPage(403), (api) =>
          api.startConversation("token", workspaceId, []).pipe(Effect.flip),
        ),
      ]);
      assert.instanceOf(withSentence, WorkspaceActionNotAllowed);
      assert.strictEqual(
        withSentence instanceof WorkspaceActionNotAllowed
          ? refusalSentence(withSentence)
          : undefined,
        sentence,
      );
      for (const failure of [withoutSentence, tooLong]) {
        assert.instanceOf(failure, WorkspaceActionNotAllowed);
        assert.isUndefined(
          failure instanceof WorkspaceActionNotAllowed ? refusalSentence(failure) : "",
        );
      }
      assert.deepInclude(page, { _tag: "ServerUnreachable", reason: "unexpected-answer" });
    }),
  );

  it.effect("read how many people a refused Link to it would let see a channel's history", () =>
    Effect.gen(function* () {
      const [counted, uncounted] = yield* Effect.all([
        withFetch(
          answering(409, { _tag: "SlackLinkWidensAccess", message: "Confirm them.", count: 3 }),
          (api) =>
            api
              .decideSlackAutoSync("token", workspaceId, "row", { kind: "link" })
              .pipe(Effect.flip),
        ),
        withFetch(answering(409, { _tag: "SlackLinkWidensAccess" }), (api) =>
          api.decideSlackAutoSync("token", workspaceId, "row", { kind: "link" }).pipe(Effect.flip),
        ),
      ]);
      assert.deepInclude(counted, { _tag: "SlackLinkWidensAccess", count: 3 });
      assert.deepInclude(uncounted, { _tag: "SlackLinkWidensAccess", count: 0 });
    }),
  );

  it.effect("read a person who left as our server's refusal, never as an outage", () =>
    Effect.gen(function* () {
      const memberGone = answering(404, { _tag: "MemberNotFound", message: "Gone." });
      const failures = yield* Effect.all([
        withFetch(memberGone, (api) =>
          api.findConversation("token", workspaceId, ["someone"]).pipe(Effect.flip),
        ),
        withFetch(memberGone, (api) =>
          api.startConversation("token", workspaceId, ["someone"]).pipe(Effect.flip),
        ),
        withFetch(memberGone, (api) =>
          api
            .addConversationPeople("token", workspaceId, "a-channel", ["someone"], "none")
            .pipe(Effect.flip),
        ),
        withFetch(
          answering(403, { _tag: "ConversationPersonGone", message: "This person left." }),
          (api) =>
            api
              .sendMessage("token", workspaceId, "a-channel", { clientMessageId, text: "Hi" })
              .pipe(Effect.flip),
        ),
        // Only a send answers it: anywhere else the tag is not our server's.
        withFetch(
          answering(403, { _tag: "ConversationPersonGone", message: "This person left." }),
          (api) => api.startConversation("token", workspaceId, ["someone"]).pipe(Effect.flip),
        ),
      ]);
      assert.deepStrictEqual(
        failures.map((failure) => failure.name),
        [
          "MemberNotFound",
          "MemberNotFound",
          "MemberNotFound",
          "ConversationPersonGone",
          "ServerUnreachable",
        ],
      );
    }),
  );

  it.effect("tell a conversation gone from a workspace gone, from the answer", () =>
    Effect.gen(function* () {
      const { server, token, id } = channelsServer();
      const missing = "20000000-0000-4000-8000-0000000000ff";
      const failures = yield* withFetch(server.fetch, (api) =>
        Effect.all([
          api.hideConversation(token, id, missing).pipe(Effect.flip),
          api.addConversationPeople(token, id, missing, [grace.id], "none").pipe(Effect.flip),
          api.listConversationCandidates(token, missing).pipe(Effect.flip),
        ]),
      );
      assert.deepStrictEqual(
        failures.map((failure) => failure.name),
        ["ChannelNotFound", "ChannelNotFound", "WorkspaceNotFound"],
      );
    }),
  );
});

/** A `fetch` that answers every request with `answer`'s status and body, and keeps each request. */
const recording = (answer: (url: URL) => { readonly status: number; readonly body: unknown }) => {
  const requests: Array<{ url: URL; init: RequestInit | undefined }> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push({ url, init });
    const { status, body } = answer(url);
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch, requests };
};

describe("ServerApi file calls", () => {
  const fileId = "11111111-1111-4111-8111-111111111111";
  const file = {
    id: fileId,
    name: "photo.png",
    size: 10,
    kind: "png",
    width: null,
    height: null,
    hasPreview: false,
  };

  it.effect("send each step as the server's file routes read it", () =>
    Effect.gen(function* () {
      const installationId = crypto.randomUUID();
      const { fetch, requests } = recording((url) => {
        if (url.pathname.endsWith("/files")) {
          return {
            status: 200,
            body: { _tag: "FileUploadStarted", fileId, pieceSize: filePieceSize, pieces: 1 },
          };
        }
        if (url.pathname.includes("/pieces/")) {
          return { status: 200, body: { _tag: "FilePieceStored", piece: 1, kind: "png" } };
        }
        if (url.pathname.endsWith("/preview")) {
          return { status: 200, body: { _tag: "FilePreviewStored", fileId } };
        }
        if (url.pathname.endsWith("/complete")) {
          return { status: 200, body: { _tag: "FileUploadCompleted", file } };
        }
        return { status: 200, body: { _tag: "FileUploadRemoved", fileId } };
      });
      const bytes = new Uint8Array([1, 2, 3]);
      const [started, stored, , completed] = yield* withFetch(fetch, (api) =>
        Effect.all([
          api.startFileUpload("token", workspaceId, workspaceId, installationId, {
            name: "photo.png",
            size: 10,
          }),
          api.putFilePiece("token", workspaceId, workspaceId, fileId, 1, bytes),
          api.putFilePreview("token", workspaceId, workspaceId, fileId, bytes),
          api.completeFileUpload("token", workspaceId, workspaceId, fileId),
          api.removeFileUpload("token", workspaceId, workspaceId, fileId),
        ]),
      );
      assert.strictEqual(started.fileId, fileId);
      assert.strictEqual(stored.kind, "png");
      assert.strictEqual(completed.file.name, "photo.png");
      const base = `/api/workspaces/${workspaceId}/channels/${workspaceId}/files`;
      assert.deepStrictEqual(
        requests.map(({ url, init }) => [
          init?.method,
          url.pathname,
          new Headers(init?.headers).get("content-type"),
        ]),
        [
          ["POST", base, "application/json"],
          ["PUT", `${base}/${fileId}/pieces/1`, "application/octet-stream"],
          ["PUT", `${base}/${fileId}/preview`, "application/octet-stream"],
          ["POST", `${base}/${fileId}/complete`, "application/json"],
          ["DELETE", `${base}/${fileId}`, "application/json"],
        ],
      );
      // The start names the installation's id.
      const startBody = requests[0]?.init?.body;
      assert.deepStrictEqual(JSON.parse(typeof startBody === "string" ? startBody : "{}"), {
        name: "photo.png",
        size: 10,
        installationId,
      });
      // The bytes go as they are, never as JSON.
      assert.strictEqual(requests[1]?.init?.body, bytes);
      assert.strictEqual(
        new Headers(requests[1]?.init?.headers).get("authorization"),
        "Bearer token",
      );
    }),
  );

  it.effect("ask the server to remove the unsent uploads, keeping the files named", () =>
    Effect.gen(function* () {
      const { fetch, requests } = recording(() => ({
        status: 200,
        body: { _tag: "UnsentUploadsRemoved", removed: 2, remaining: 1 },
      }));
      const answer = yield* withFetch(fetch, (api) =>
        api.removeUnsentUploads("token", fileId, [fileId]),
      );
      assert.deepInclude(answer, { removed: 2, remaining: 1 });
      const [request] = requests;
      assert.strictEqual(request?.url.pathname, "/api/me/unsent-uploads/remove");
      assert.strictEqual(request?.init?.method, "POST");
      const headers = new Headers(request?.init?.headers);
      assert.strictEqual(headers.get("content-type"), "application/json");
      assert.strictEqual(headers.get("authorization"), "Bearer token");
      const body = request?.init?.body;
      assert.deepStrictEqual(JSON.parse(typeof body === "string" ? body : "{}"), {
        installationId: fileId,
        keep: [fileId],
      });
      // A server without the route (a 404 with no tag) is an unexpected answer.
      const failure = yield* withFetch(answeringPage(404), (api) =>
        api.removeUnsentUploads("token", fileId, []).pipe(Effect.flip),
      );
      assert.deepInclude(failure, { _tag: "ServerUnreachable", reason: "unexpected-answer" });
    }),
  );

  it.effect("read the file refusals, and a 429 without our tag as the server being busy", () =>
    Effect.gen(function* () {
      const cases = [
        [429, { _tag: "TooManyUploads", message: "Wait." }, "TooManyUploads"],
        [429, { message: "Slow down" }, "ServerUnreachable"],
        [409, { _tag: "TooManyOpenUploads", message: "Send some." }, "TooManyOpenUploads"],
        [409, { _tag: "TooManyFileWrites", message: "Start again." }, "TooManyFileWrites"],
        [404, { _tag: "FileNotFound", message: "No." }, "FileNotFound"],
        [409, { _tag: "FileNotReady", message: "No." }, "FileNotReady"],
        [400, { _tag: "FileTypeBlocked", message: "Programs can't be sent." }, "FileTypeBlocked"],
        [
          403,
          { _tag: "WorkspaceActionNotAllowed", message: "Join first." },
          "WorkspaceActionNotAllowed",
        ],
      ] as const;
      for (const [status, body, tag] of cases) {
        const failure = yield* withFetch(answering(status, body), (api) =>
          api
            .putFilePiece("token", workspaceId, workspaceId, fileId, 1, new Uint8Array([1]))
            .pipe(Effect.flip),
        );
        assert.deepInclude(failure, { _tag: tag });
      }
      // A send with files reads them too.
      const failure = yield* withFetch(
        answering(404, { _tag: "FileNotFound", message: "No." }),
        (api) =>
          api
            .sendMessage("token", workspaceId, workspaceId, {
              clientMessageId,
              text: "",
              fileIds: [fileId],
            })
            .pipe(Effect.flip),
      );
      assert.deepInclude(failure, { _tag: "FileNotFound" });
    }),
  );
});

describe("ServerApi message calls", () => {
  it.effect(
    "send and list by position with one bearer token, JSON for the send, and the shared paths",
    () =>
      Effect.gen(function* () {
        const { server, token, id, design } = messagesServer();
        const [newest, sent, older] = yield* withFetch(server.fetch, (api) =>
          Effect.all([
            api.listMessagesByPosition(token, id, design.id, {}),
            api.sendMessage(token, id, design.id, { clientMessageId, text: "Hi *all*" }),
            api.listMessagesByPosition(token, id, design.id, { beforePosition: 30, limit: 1 }),
          ]),
        );
        assert.deepStrictEqual(
          newest.messages.map((message) => [message.sequence, message.position]),
          [
            [1, 10],
            [2, 20],
            [3, 30],
          ],
        );
        assert.strictEqual(newest.latestPosition, 30);
        assert.isFalse(newest.hasMore);
        assert.strictEqual(sent.message.sequence, 4);
        assert.strictEqual(sent.message.position, 40);
        assert.strictEqual(sent.message.text, "Hi *all*");
        assert.strictEqual(sent.latestSequence, 4);
        assert.strictEqual(sent.latestPosition, 40);
        assert.deepStrictEqual(
          older.messages.map((message) => message.sequence),
          [2],
        );
        assert.isTrue(older.hasMore);

        const path = `/api/workspaces/${id}/channels/${design.id}/messages`;
        assert.deepStrictEqual(
          server.requests.map((request) => [request.method, request.path]),
          [
            ["GET", `${path}?positions=1`],
            ["POST", `${path}?positions=1`],
            ["GET", `${path}?positions=1&beforePosition=30&limit=1`],
          ],
        );
        for (const request of server.requests) {
          assert.strictEqual(request.headers["authorization"], `Bearer ${token}`);
          assert.strictEqual(request.headers["origin"], "zeke-desktop-dev:/");
          assert.isUndefined(request.headers["cookie"]);
          assert.strictEqual(
            request.headers["content-type"],
            request.method === "GET" ? undefined : "application/json",
          );
        }
        assert.strictEqual(
          server.requests[1]?.body,
          JSON.stringify({ clientMessageId, text: "Hi *all*" }),
        );
      }),
  );

  it.effect("send a reply with its thread, and read a thread's pages by the shared path", () =>
    Effect.gen(function* () {
      const { server, token, id, design, messageRoutes } = messagesServer();
      const parent = messageRoutes.messagesOf(design.id)[0];
      if (parent === undefined) throw new Error("No parent");
      const [sent, newest, older] = yield* withFetch(server.fetch, (api) =>
        Effect.all([
          api.sendMessage(token, id, design.id, {
            clientMessageId,
            text: "A reply",
            parentMessageId: parent.id,
            alsoInChannel: true,
          }),
          api.listThreadReplies(token, id, design.id, parent.id, { limit: 1 }),
          api.listThreadReplies(token, id, design.id, parent.id, { before: 4, limit: 1 }),
        ]),
      );
      assert.deepStrictEqual(sent.message.reply, {
        parentMessageId: parent.id,
        parentSequence: 1,
        parentPosition: 10,
        parentExcerpt: parent.text,
        parentExcerptCut: false,
        alsoInChannel: true,
        thread: {
          replyCount: 1,
          lastReplyAt: sent.message.createdAt,
          lastReplySequence: 4,
          recentRepliers: [{ userId: ada.id, name: ada.name }],
          // Ada has seen her own reply.
          following: true,
          lastSeenSequence: 4,
        },
      });
      assert.strictEqual(newest.parent.thread?.replyCount, 1);
      assert.deepStrictEqual(
        newest.replies.map((reply) => reply.text),
        ["A reply"],
      );
      assert.strictEqual(newest.latestSequence, 4);
      assert.strictEqual(newest.latestPosition, 40);
      assert.strictEqual(newest.replies[0]?.position, 40);
      assert.deepStrictEqual(older.replies, []);
      const path = `/api/workspaces/${id}/channels/${design.id}/messages`;
      // A thread's cursor stays a sequence.
      assert.deepStrictEqual(
        server.requests.map((request) => request.path),
        [
          `${path}?positions=1`,
          `${path}/${parent.id}/replies?positions=1&limit=1`,
          `${path}/${parent.id}/replies?positions=1&before=4&limit=1`,
        ],
      );
      assert.strictEqual(
        server.requests[0]?.body,
        JSON.stringify({
          clientMessageId,
          text: "A reply",
          parentMessageId: parent.id,
          alsoInChannel: true,
        }),
      );
    }),
  );

  it.effect("fail an older server's page, with no positions, as an unexpected answer", () =>
    Effect.gen(function* () {
      const { server, token, id, design, messageRoutes } = messagesServer();
      const parent = messageRoutes.messagesOf(design.id)[0];
      if (parent === undefined) throw new Error("No parent");
      messageRoutes.hooks.byPositionDown = true;
      const failures = yield* withFetch(server.fetch, (api) =>
        Effect.all([
          api.listMessagesByPosition(token, id, design.id, {}).pipe(Effect.flip),
          api.listMessagesByPosition(token, id, design.id, { afterPosition: 0 }).pipe(Effect.flip),
          api.listThreadReplies(token, id, design.id, parent.id, {}).pipe(Effect.flip),
        ]),
      );
      for (const failure of failures) {
        assert.deepInclude(failure, { _tag: "ServerUnreachable", reason: "unexpected-answer" });
      }
    }),
  );

  it.effect(
    "read MessageNotFound and ReplyNotAllowed by their tags, and a 404 page as unexpected",
    () =>
      Effect.gen(function* () {
        const { server, token, id, design } = messagesServer();
        const missing = "00000000-0000-4000-8000-00000000ffff";
        const refused = yield* withFetch(server.fetch, (api) =>
          Effect.gen(function* () {
            const [parent] = (yield* api.listMessagesByPosition(token, id, design.id, {})).messages;
            const reply = yield* api.sendMessage(token, id, design.id, {
              clientMessageId,
              text: "A reply",
              parentMessageId: parent?.id ?? "",
            });
            return yield* api
              .sendMessage(token, id, design.id, {
                clientMessageId: "7b6a5948-3726-4154-8a3b-2c1d0e9f8a7c",
                text: "To a reply",
                parentMessageId: reply.message.id,
              })
              .pipe(Effect.flip);
          }),
        );
        assert.deepInclude(refused, { _tag: "ReplyNotAllowed" });
        const missingRefused = yield* withFetch(server.fetch, (api) =>
          Effect.all([
            api
              .sendMessage(token, id, design.id, {
                clientMessageId: "7b6a5948-3726-4154-8a3b-2c1d0e9f8a7d",
                text: "To nothing",
                parentMessageId: missing,
              })
              .pipe(Effect.flip),
            api.listThreadReplies(token, id, design.id, missing, {}).pipe(Effect.flip),
          ]),
        );
        assert.deepStrictEqual(
          missingRefused.map((failure) => failure.name),
          ["MessageNotFound", "MessageNotFound"],
        );
        const page = yield* withFetch(answeringPage(404), (api) =>
          api.listThreadReplies("token", workspaceId, workspaceId, missing, {}).pipe(Effect.flip),
        );
        assert.deepInclude(page, { _tag: "ServerUnreachable", reason: "unexpected-answer" });
      }),
  );

  it.effect("tell a channel from a workspace that is not there, and map every status", () =>
    Effect.gen(function* () {
      const { server, token, id } = messagesServer();
      const missing = "00000000-0000-4000-8000-00000000ffff";
      const notFound = yield* withFetch(server.fetch, (api) =>
        Effect.all([
          api.listMessagesByPosition(token, missing, missing, {}).pipe(Effect.flip),
          api.sendMessage(token, id, missing, { clientMessageId, text: "Hi" }).pipe(Effect.flip),
        ]),
      );
      assert.deepStrictEqual(
        notFound.map((failure) => failure.name),
        ["WorkspaceNotFound", "ChannelNotFound"],
      );
      for (const [status, expected] of [
        [401, { _tag: "NotSignedIn" }],
        [403, { _tag: "WorkspaceActionNotAllowed" }],
        [400, { _tag: "InvalidWorkspaceRequest" }],
        // Come back later: a send keeps waiting for these (`sendQueue.ts`).
        [503, { _tag: "ServerUnreachable", reason: "unavailable" }],
        [502, { _tag: "ServerUnreachable", reason: "unavailable" }],
        [504, { _tag: "ServerUnreachable", reason: "unavailable" }],
        [429, { _tag: "ServerUnreachable", reason: "unavailable" }],
        // Not what the app expects: a send counts it against the message.
        [500, { _tag: "ServerUnreachable", reason: "unexpected-answer" }],
        [413, { _tag: "ServerUnreachable", reason: "unexpected-answer" }],
        [409, { _tag: "ServerUnreachable", reason: "unexpected-answer" }],
      ] as const) {
        const failures = yield* withFetch(answeringAsOurServer(status), (api) =>
          Effect.all([
            api.listMessagesByPosition("token", workspaceId, workspaceId, {}).pipe(Effect.flip),
            api
              .sendMessage("token", workspaceId, workspaceId, { clientMessageId, text: "Hi" })
              .pipe(Effect.flip),
          ]),
        );
        for (const failure of failures) {
          assert.deepInclude(failure, expected);
        }
      }
    }),
  );

  it.effect.each([
    ["a 403 page", answeringPage(403)],
    ["a 403 in JSON without a tag", answering(403, { error: "forbidden" })],
    ["a 403 with the tag of a 400", answering(403, { _tag: "InvalidWorkspaceRequest" })],
    ["a 400 page", answeringPage(400, "Bad Request")],
    ["a 400 in JSON without a tag", answering(400, { message: "Bad request" })],
    ["a 400 with the tag of a 403", answering(400, { _tag: "WorkspaceActionNotAllowed" })],
    ["a 404 page", answeringPage(404)],
  ] as const)("count %s to a send as an unexpected answer, not a refusal", ([, fetch]) =>
    Effect.gen(function* () {
      const failure = yield* withFetch(fetch, (api) =>
        api
          .sendMessage("token", workspaceId, workspaceId, { clientMessageId, text: "Hi" })
          .pipe(Effect.flip),
      );
      assert.deepInclude(failure, { _tag: "ServerUnreachable", reason: "unexpected-answer" });
    }),
  );

  // A 429 refusal of another route is not one a send lists: the send waits.
  it.effect.each(["TooManyUploads", "ReactingTooFast"] as const)(
    "read a 429 with the tag %s to a send as come back later",
    (tag) =>
      Effect.gen(function* () {
        const failure = yield* withFetch(answering(429, { _tag: tag, message: "No." }), (api) =>
          api
            .sendMessage("token", workspaceId, workspaceId, { clientMessageId, text: "Hi" })
            .pipe(Effect.flip),
        );
        assert.deepInclude(failure, { _tag: "ServerUnreachable", reason: "unavailable" });
      }),
  );

  it.effect.each([
    [403, "WorkspaceActionNotAllowed"],
    [400, "InvalidWorkspaceRequest"],
  ] as const)("read a %d with our tag %s as the server's refusal of a send", ([status, tag]) =>
    Effect.gen(function* () {
      const failure = yield* withFetch(answering(status, { _tag: tag, message: "No." }), (api) =>
        api
          .sendMessage("token", workspaceId, workspaceId, { clientMessageId, text: "Hi" })
          .pipe(Effect.flip),
      );
      assert.deepInclude(failure, { _tag: tag });
    }),
  );

  it.effect.each([400, 403, 404, 409])(
    "count a %d page as an unexpected answer on every route of our server",
    (status) =>
      Effect.gen(function* () {
        const id = workspaceId;
        const failures = yield* withFetch(answeringPage(status), (api) =>
          Effect.all([
            api.listWorkspaces("token").pipe(Effect.flip),
            api.createWorkspace("token", "Babbage").pipe(Effect.flip),
            api.renameWorkspace("token", id, "Babbage").pipe(Effect.flip),
            api.listMembers("token", id).pipe(Effect.flip),
            api.changeMemberRole("token", id, ada.id, "member").pipe(Effect.flip),
            api.removeMember("token", id, ada.id).pipe(Effect.flip),
            api.leaveWorkspace("token", id).pipe(Effect.flip),
            api.listInvites("token", id).pipe(Effect.flip),
            api
              .createInvite("token", id, { role: "member", guestAccessEndsAt: null })
              .pipe(Effect.flip),
            api
              .sendEmailInvites("token", id, {
                emails: ["new@test.invalid"],
                role: "member",
                guestAccessEndsAt: null,
              })
              .pipe(Effect.flip),
            api
              .sendSlackInvites("token", id, [
                {
                  slackPersonId: id,
                  role: "member",
                  guestAccessEndsAt: null,
                },
              ])
              .pipe(Effect.flip),
            api.resendInvite("token", id, id).pipe(Effect.flip),
            api.revokeInvite("token", id, id).pipe(Effect.flip),
            api.listChannels("token", id).pipe(Effect.flip),
            api
              .createChannel("token", id, { name: "ideas", visibility: "public" })
              .pipe(Effect.flip),
            api.renameChannel("token", id, id, "ideas").pipe(Effect.flip),
            api.joinChannel("token", id, id).pipe(Effect.flip),
            api.addChannelMember("token", id, id, ada.id).pipe(Effect.flip),
            api.sendMessage("token", id, id, { clientMessageId, text: "Hi" }).pipe(Effect.flip),
            api.listMessagesByPosition("token", id, id, {}).pipe(Effect.flip),
            api.listMessagesAfter("token", id, id, { after: 0 }).pipe(Effect.flip),
            api.listChannelSequences("token", id).pipe(Effect.flip),
            api.checkLive("token", id).pipe(Effect.flip),
            api.previewInvite("code").pipe(Effect.flip),
            api.acceptInvite("token", "code").pipe(Effect.flip),
          ]),
        );
        for (const failure of failures) {
          assert.deepInclude(failure, { _tag: "ServerUnreachable", reason: "unexpected-answer" });
        }
      }),
  );

  it.effect("send nothing for a text the request Schema refuses", () =>
    Effect.gen(function* () {
      const { server, token, id, design } = messagesServer();
      const failure = yield* withFetch(server.fetch, (api) =>
        api.sendMessage(token, id, design.id, { clientMessageId, text: "   " }).pipe(Effect.flip),
      );
      assert.instanceOf(failure, RequestNotEncoded);
      assert.deepStrictEqual(server.requests, []);
    }),
  );

  it.effect("never log a message's text, or put it in a failure", () =>
    Effect.gen(function* () {
      const { server, token, id, design } = messagesServer();
      const secret = "zq-distinctive-text-55120";
      const logLines: Array<string> = [];
      const collectLogs = Logger.make((options) => {
        logLines.push(JSON.stringify(Logger.formatStructured.log(options)));
      });
      // A 200 whose body does not decode quotes the text back.
      const garbled: typeof globalThis.fetch = async () =>
        new Response(JSON.stringify({ _tag: "MessageSent", message: { text: secret } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      const failures = yield* Effect.gen(function* () {
        yield* withFetch(server.fetch, (api) =>
          api.sendMessage(token, id, design.id, { clientMessageId, text: `Hi ${secret}` }),
        );
        return yield* Effect.all([
          withFetch(garbled, (api) =>
            api
              .sendMessage(token, id, design.id, { clientMessageId, text: `Hi ${secret}` })
              .pipe(Effect.flip),
          ),
          withFetch(server.fetch, (api) =>
            api
              .sendMessage(token, id, design.id, {
                clientMessageId,
                text: `${secret}${"x".repeat(10_001)}`,
              })
              .pipe(Effect.flip),
          ),
          withFetch(answeringAsOurServer(400), (api) =>
            api
              .sendMessage(token, id, design.id, { clientMessageId, text: `Hi ${secret}` })
              .pipe(Effect.flip),
          ),
        ]);
      }).pipe(Effect.provide(Logger.layer([collectLogs])));
      assert.deepStrictEqual(
        failures.map((failure) => failure.name),
        ["ServerUnreachable", "RequestNotEncoded", "InvalidWorkspaceRequest"],
      );
      for (const failure of failures) {
        assert.notInclude(JSON.stringify(failure), secret);
        assert.notInclude(String(failure), secret);
      }
      for (const line of logLines) {
        assert.notInclude(line, secret);
      }
    }),
  );
});

describe("ServerApi edit calls", () => {
  it.effect("edit with a PATCH of JSON, read the changes after a number, and read refusals", () =>
    Effect.gen(function* () {
      const { server, token, id, design, messageRoutes } = messagesServer();
      const own = messageRoutes.post(design, ada, "Old");
      const graces = messageRoutes.messagesOf(design.id)[0];
      if (graces === undefined) throw new Error("No message");
      const editId = crypto.randomUUID();
      const [edited, changes, notAuthor, missing] = yield* withFetch(server.fetch, (api) =>
        Effect.all([
          api.editMessage(token, id, design.id, own.id, "New *text*", editId),
          api.listMessagesChangedAfter(token, id, design.id, { changedAfter: 0, limit: 10 }),
          api
            .editMessage(token, id, design.id, graces.id, "Mine now", crypto.randomUUID())
            .pipe(Effect.flip),
          api
            .editMessage(
              token,
              id,
              design.id,
              "00000000-0000-4000-8000-000000000000",
              "Hi",
              crypto.randomUUID(),
            )
            .pipe(Effect.flip),
        ]),
      );
      assert.strictEqual(edited.message.text, "New *text*");
      // Asked by position: the answer says where the message is.
      assert.strictEqual(edited.message.position, own.position);
      assert.strictEqual(edited.message.change, 1);
      assert.isNotNull(edited.message.editedAt ?? null);
      assert.deepStrictEqual(
        changes.messages.map((message) => [message.id, message.change]),
        [[own.id, 1]],
      );
      assert.strictEqual(changes.latestChange, 1);
      assert.isFalse(changes.hasMore);
      assert.strictEqual(notAuthor.name, "WorkspaceActionNotAllowed");
      assert.strictEqual(
        notAuthor.name === "WorkspaceActionNotAllowed" ? notAuthor.message : "",
        editRefusals.notAuthor,
      );
      assert.strictEqual(missing.name, "MessageNotFound");
      const path = `/api/workspaces/${id}/channels/${design.id}/messages`;
      assert.deepStrictEqual(
        server.requests.slice(0, 2).map((request) => [request.method, request.path]),
        [
          ["PATCH", `${path}/${own.id}?positions=1`],
          ["GET", `${path}?changedAfter=0&limit=10`],
        ],
      );
      assert.strictEqual(server.requests[0]?.headers["content-type"], "application/json");
      assert.strictEqual(server.requests[0]?.body, JSON.stringify({ text: "New *text*", editId }));
    }),
  );
});

describe("ServerApi reaction calls", () => {
  it.effect(
    "fail an emoji that cannot be put in a path as an answer not expected, sending nothing",
    () =>
      Effect.gen(function* () {
        const { server, token, id, design, messageRoutes } = messagesServer();
        const graces = messageRoutes.messagesOf(design.id)[0];
        if (graces === undefined) throw new Error("No message");
        const failure = yield* withFetch(server.fetch, (api) =>
          api.setReaction(token, id, design.id, graces.id, "\uD83D", true).pipe(Effect.flip),
        );
        assert.deepInclude(failure, { _tag: "ServerUnreachable", reason: "unexpected-answer" });
        assert.deepStrictEqual(server.requests, []);
      }),
  );
});

describe("ServerApi live calls", () => {
  it.effect("catch up with the after query, page by page", () =>
    Effect.gen(function* () {
      const { server, token, id, design } = messagesServer();
      const [first, rest] = yield* withFetch(server.fetch, (api) =>
        Effect.all([
          api.listMessagesAfter(token, id, design.id, { after: 0, limit: 2 }),
          api.listMessagesAfter(token, id, design.id, { after: 2, limit: 2 }),
        ]),
      );
      assert.deepStrictEqual(
        first.messages.map((message) => message.sequence),
        [1, 2],
      );
      assert.isTrue(first.hasMore);
      assert.deepStrictEqual(
        rest.messages.map((message) => message.sequence),
        [3],
      );
      assert.isFalse(rest.hasMore);
      const path = `/api/workspaces/${id}/channels/${design.id}/messages`;
      assert.deepStrictEqual(
        server.requests.map((request) => [request.method, request.path]),
        [
          ["GET", `${path}?after=0&limit=2`],
          ["GET", `${path}?after=2&limit=2`],
        ],
      );
    }),
  );

  it.effect(
    "ask every channel's latest sequence in one GET, and read a 404 as the workspace gone",
    () =>
      Effect.gen(function* () {
        const { server, token, id, design } = messagesServer();
        const missing = "00000000-0000-4000-8000-00000000ffff";
        const [sequences, gone] = yield* withFetch(server.fetch, (api) =>
          Effect.all([
            api.listChannelSequences(token, id),
            api.listChannelSequences(token, missing).pipe(Effect.flip),
          ]),
        );
        assert.deepInclude(sequences.channels, {
          channelId: design.id,
          latestSequence: 3,
          // Grace's three are unread for Ada; none mentions her.
          lastReadSequence: 0,
          unreadCount: 3,
          mentionCount: 0,
          notifySetting: "usual",
          latestChange: 0,
        });
        assert.strictEqual(gone.name, "WorkspaceNotFound");
        const [request] = server.requests;
        assert.strictEqual(request?.method, "GET");
        assert.strictEqual(request?.path, `/api/workspaces/${id}/channel-sequences`);
        assert.strictEqual(request?.headers["authorization"], `Bearer ${token}`);
      }),
  );

  it.effect(
    "mark a channel read with a POST of the sequence, and answer the position the server keeps",
    () =>
      Effect.gen(function* () {
        const { server, token, id, design } = messagesServer();
        const [moved, cut, gone] = yield* withFetch(server.fetch, (api) =>
          Effect.all([
            api.markChannelRead(token, id, design.id, 2),
            api.markChannelRead(token, id, design.id, 50),
            api.markChannelRead(token, id, crypto.randomUUID(), 1).pipe(Effect.flip),
          ]),
        );
        assert.deepStrictEqual(moved, {
          _tag: "ChannelReadPosition",
          channelId: design.id,
          lastReadSequence: 2,
        });
        // Never past the channel's latest sequence.
        assert.strictEqual(cut.lastReadSequence, 3);
        assert.strictEqual(gone.name, "ChannelNotFound");
        const [request] = server.requests;
        assert.strictEqual(request?.method, "POST");
        assert.strictEqual(request?.path, `/api/workspaces/${id}/channels/${design.id}/read`);
        assert.strictEqual(request?.headers["authorization"], `Bearer ${token}`);
        assert.strictEqual(request?.headers["content-type"], "application/json");
        assert.strictEqual(request?.body, JSON.stringify({ sequence: 2 }));
      }),
  );

  it.effect(
    "mark a thread seen with a POST of the sequence, read the position, and MessageNotFound",
    () =>
      Effect.gen(function* () {
        const { server, token, id, design, messageRoutes } = messagesServer();
        const parent = messageRoutes.messagesOf(design.id)[0];
        if (parent === undefined) throw new Error("No parent");
        messageRoutes.reply(parent, grace, "A reply");
        // Ada follows the thread (only a follower's position is kept).
        messageRoutes.setSeen(parent.id, ada.id, 0);
        const [moved, gone] = yield* withFetch(server.fetch, (api) =>
          Effect.all([
            api.markThreadRead(token, id, design.id, parent.id, 50),
            api.markThreadRead(token, id, design.id, crypto.randomUUID(), 1).pipe(Effect.flip),
          ]),
        );
        // Never past the thread's last reply.
        assert.deepStrictEqual(moved, {
          _tag: "ThreadReadPosition",
          channelId: design.id,
          parentMessageId: parent.id,
          lastSeenSequence: 4,
        });
        assert.strictEqual(gone.name, "MessageNotFound");
        const [request] = server.requests;
        assert.strictEqual(request?.method, "POST");
        assert.strictEqual(
          request?.path,
          `/api/workspaces/${id}/channels/${design.id}/messages/${parent.id}/thread-read`,
        );
        assert.strictEqual(request?.headers["authorization"], `Bearer ${token}`);
        assert.strictEqual(request?.headers["content-type"], "application/json");
        assert.strictEqual(request?.body, JSON.stringify({ sequence: 50 }));
      }),
  );

  it.effect("set a channel's own notification setting with a PUT of the setting", () =>
    Effect.gen(function* () {
      const { server, token, id, design } = messagesServer();
      const [saved, gone] = yield* withFetch(server.fetch, (api) =>
        Effect.all([
          api.setChannelNotify(token, id, design.id, "nothing"),
          api.setChannelNotify(token, id, crypto.randomUUID(), "all").pipe(Effect.flip),
        ]),
      );
      assert.deepStrictEqual(saved, {
        _tag: "ChannelNotifySaved",
        channelId: design.id,
        setting: "nothing",
      });
      assert.strictEqual(gone.name, "ChannelNotFound");
      const [request] = server.requests;
      assert.strictEqual(request?.method, "PUT");
      assert.strictEqual(
        request?.path,
        `/api/workspaces/${id}/channels/${design.id}/notification-setting`,
      );
      assert.strictEqual(request?.headers["authorization"], `Bearer ${token}`);
      assert.strictEqual(request?.headers["content-type"], "application/json");
      assert.strictEqual(request?.body, JSON.stringify({ setting: "nothing" }));
    }),
  );

  it.effect("read and save the account's notification settings, whole, under /api/me", () =>
    Effect.gen(function* () {
      const server = makeFakeServer();
      installNotificationSettingsRoutes(server);
      const token = server.addSession(ada);
      const settings = {
        notifyAbout: "all",
        showMessage: false,
        playSound: true,
        notifyReactions: false,
        pausedUntil: "2026-12-07T10:00:00.000Z",
      } as const;
      const [before, saved, after, signedOut] = yield* withFetch(server.fetch, (api) =>
        Effect.all([
          api.notificationSettings(token),
          api.saveNotificationSettings(token, settings),
          api.notificationSettings(token),
          api.notificationSettings("not-a-session").pipe(Effect.flip),
        ]),
      );
      assert.deepStrictEqual(before, {
        _tag: "NotificationSettings",
        notifyAbout: "direct-and-mentions",
        showMessage: true,
        playSound: true,
        notifyReactions: true,
        pausedUntil: null,
      });
      assert.deepStrictEqual(saved, { _tag: "NotificationSettings", ...settings });
      assert.deepStrictEqual(after, saved);
      assert.instanceOf(signedOut, NotSignedIn);
      const put = server.requests[1];
      assert.strictEqual(put?.method, "PUT");
      assert.strictEqual(put?.path, "/api/me/notification-settings");
      assert.strictEqual(put?.headers["authorization"], `Bearer ${token}`);
      assert.strictEqual(put?.headers["content-type"], "application/json");
      assert.strictEqual(put?.body, JSON.stringify(settings));
    }),
  );

  it.effect("check the live connection with a POST, JSON, the bearer token and no body", () =>
    Effect.gen(function* () {
      const server = makeFakeServer();
      installLiveCheckRoute(server);
      const token = server.addSession(ada);
      const id = server.addWorkspace("Analytical Engine", [[ada, "owner"]]);
      const missing = "00000000-0000-4000-8000-00000000ffff";
      const [checked, gone] = yield* withFetch(server.fetch, (api) =>
        Effect.all([api.checkLive(token, id), api.checkLive(token, missing).pipe(Effect.flip)]),
      );
      assert.deepStrictEqual(checked, { _tag: "LiveChecked" });
      assert.strictEqual(gone.name, "WorkspaceNotFound");
      const [request] = server.requests;
      assert.strictEqual(request?.method, "POST");
      assert.strictEqual(request?.path, `/api/workspaces/${id}/live/check`);
      assert.strictEqual(request?.headers["authorization"], `Bearer ${token}`);
      assert.strictEqual(request?.headers["content-type"], "application/json");
      assert.isUndefined(request?.headers["cookie"]);
      assert.isUndefined(request?.body);
      for (const [status, expected] of [
        [401, { _tag: "NotSignedIn" }],
        [503, { _tag: "ServerUnreachable", reason: "unavailable" }],
        [500, { _tag: "ServerUnreachable", reason: "unexpected-answer" }],
      ] as const) {
        const failure = yield* withFetch(answering(status), (api) =>
          api.checkLive("token", workspaceId).pipe(Effect.flip),
        );
        assert.deepInclude(failure, expected);
      }
    }),
  );
});

describe("ServerApi Slack Connect shared channels", () => {
  const sharedChannelId = "00000000-0000-4000-8000-000000000077";
  const sharedInvite = {
    recipientEmail: "partner@example.invalid",
    status: "pending" as const,
    createdAt: "2026-12-05T12:00:00.000Z",
    resolvedAt: null,
  };

  it.effect(
    "sends sharedChannels on workspace connect only when requested and toggles PUT shared-channels",
    () =>
      Effect.gen(function* () {
        const { fetch, requests } = recording((url) => {
          if (url.pathname.endsWith("/slack/connect")) {
            return {
              status: 200,
              body: {
                _tag: "SlackConnectStarted",
                authorizeUrl: "https://slack.com/oauth/v2/authorize?client_id=1&state=abc",
                attemptId: "00000000-0000-4000-8000-000000000009",
              },
            };
          }
          return {
            status: 200,
            body: {
              _tag: "SlackConnection",
              available: true,
              workspace: {
                teamName: "Acme",
                status: "connected",
                connectedByName: "Ada",
                connectedAt: "2026-12-05T12:00:00.000Z",
                disconnectedBy: null,
                sharedChannels: { enabled: true, hasScopes: true, canChange: true },
              },
              account: null,
            },
          };
        });
        const [, , connection] = yield* withFetch(fetch, (api) =>
          Effect.all([
            api.startSlackConnect("token", workspaceId, "installed", "workspace", false, false),
            api.startSlackConnect(
              "token",
              workspaceId,
              "installed",
              "workspace",
              false,
              false,
              true,
            ),
            api.setSlackSharedChannels("token", workspaceId, true),
          ]),
        );
        assert.deepStrictEqual(connection.workspace?.sharedChannels, {
          enabled: true,
          hasScopes: true,
          canChange: true,
        });
        assert.deepStrictEqual(
          JSON.parse(typeof requests[0]?.init?.body === "string" ? requests[0].init.body : "{}"),
          { purpose: "workspace", desktopBuild: "installed" },
        );
        assert.deepStrictEqual(
          JSON.parse(typeof requests[1]?.init?.body === "string" ? requests[1].init.body : "{}"),
          { purpose: "workspace", desktopBuild: "installed", sharedChannels: true },
        );
        assert.strictEqual(requests[2]?.init?.method, "PUT");
        assert.strictEqual(
          requests[2]?.url.pathname,
          `/api/workspaces/${workspaceId}/slack/shared-channels`,
        );
        assert.deepStrictEqual(
          JSON.parse(typeof requests[2]?.init?.body === "string" ? requests[2].init.body : "{}"),
          { enabled: true },
        );
      }),
  );

  it.effect("creates a shared channel and decodes every typed refusal status", () =>
    Effect.gen(function* () {
      const { fetch, requests } = recording(() => ({
        status: 200,
        body: {
          _tag: "SlackSharedChannelCreated",
          linkId: "link-1",
          channel: {
            _tag: "Channel",
            id: sharedChannelId,
            name: "partner-acme",
            visibility: "private",
            isGeneral: false,
            isInChannel: true,
            isCreator: true,
            memberCount: 1,
            slack: {
              channelName: "partner-acme",
              synced: true,
              botPosts: true,
              sharedInvite,
            },
          },
        },
      }));
      const created = yield* withFetch(fetch, (api) =>
        api.createSlackSharedChannel("token", workspaceId, {
          name: "partner-acme",
          visibility: "private",
          recipientEmail: "partner@example.invalid",
        }),
      );
      assert.strictEqual(created.channel.id, sharedChannelId);
      assert.deepStrictEqual(created.channel.slack?.sharedInvite, sharedInvite);
      assert.strictEqual(requests[0]?.init?.method, "POST");
      assert.strictEqual(
        requests[0]?.url.pathname,
        `/api/workspaces/${workspaceId}/slack/shared-channels`,
      );

      const refusals = [
        [403, "SlackSharedChannelsDisabled", "Turn on shared channels first."],
        [409, "SlackSharedChannelsScopesMissing", "Approve Zeke Sync first."],
        [409, "SlackSharedChannelPlanRequired", "Paid plan required."],
        [403, "SlackSharedChannelRestricted", "Restricted by Slack."],
        [
          400,
          "SlackSharedChannelInvalidEmail",
          "That email belongs to someone already in your Slack workspace.",
        ],
        [429, "SlackSharedChannelTryLater", "Slow down."],
        [409, "SlackSharedChannelFailed", "Slack did not accept that channel name."],
        [409, "ChannelNameTaken", "A channel with that name already exists in Slack."],
      ] as const;
      for (const [status, tag, message] of refusals) {
        const failure = yield* withFetch(answering(status, { _tag: tag, message }), (api) =>
          api
            .createSlackSharedChannel("token", workspaceId, {
              name: "partner-acme",
              visibility: "private",
              recipientEmail: "partner@example.invalid",
            })
            .pipe(Effect.flip),
        );
        assert.deepInclude(failure, { _tag: tag });
        if (
          tag === "SlackSharedChannelInvalidEmail" ||
          tag === "SlackSharedChannelFailed" ||
          tag === "ChannelNameTaken"
        ) {
          assert.strictEqual("message" in failure ? failure.message : "", message);
        }
      }

      const botOff = yield* withFetch(answeringPage(404), (api) =>
        api.setSlackSharedChannels("token", workspaceId, true).pipe(Effect.flip),
      );
      assert.deepInclude(botOff, { _tag: "ServerUnreachable", reason: "unexpected-answer" });
    }),
  );
});
