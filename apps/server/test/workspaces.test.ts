import { assert, describe, it } from "@effect/vitest";
import { Database, localDatabase, localDatabaseUrl } from "@zeke/db";
import { addWorkspaceMemberForTests, deleteWorkspacesOfUserForTests } from "@zeke/db/testing";
import {
  InvalidWorkspaceRequest,
  NotSignedIn,
  SignInUnavailable,
  Workspace,
  WorkspaceActionNotAllowed,
  WorkspaceList,
  workspaceNameMaxLength,
  WorkspaceNotFound,
  workspacePath,
  workspacesPath,
  WorkspacesUnavailable,
} from "@zeke/shared";
import { Effect, Logger, Schema } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth } from "../src/Auth.ts";
import { authFromBetterAuth, type BetterAuthServer } from "../src/betterAuth.ts";
import { workspaceNotFound, Workspaces } from "../src/Workspaces.ts";
import {
  createSignedInUser,
  deleteUser,
  makeSignInServer,
  makeTestBetterAuth,
  makeTestDatabase,
  makeTestFetch,
  type TestSession,
} from "./testBetterAuth.ts";

/**
 * The workspace routes against the real local Postgres, with real Better
 * Auth sessions and without Google. Start the database and apply the
 * migrations first: `pnpm db:up && pnpm db:migrate`. These tests run on the
 * real clock (`it.live`) and delete the users and workspaces they create.
 */

const timeout = 15_000;

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** A request with a JSON body, as the desktop app sends it. */
const jsonRequest = (method: string, token: string, body: unknown): RequestInit => ({
  method,
  headers: { ...bearer(token), "content-type": "application/json" },
  body: JSON.stringify(body),
});

/**
 * Reads a response's JSON body and decodes it with `schema`, after checking
 * the status and that no cache may keep it.
 */
const expectJson = <A>(response: Response, status: number, schema: Schema.Decoder<A>) =>
  Effect.gen(function* () {
    assert.strictEqual(response.status, status);
    assert.strictEqual(response.headers.get("cache-control"), "no-store");
    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    const body: unknown = yield* Effect.promise(() => response.json());
    return yield* Schema.decodeUnknownEffect(schema)(body);
  });

/** The raw body text, to compare two answers byte for byte. */
const bodyText = (response: Response) => Effect.promise(() => response.text());

/** Runs `effect` on `database`, in its own scope, so its pool closes after. */
const onDatabase = <A, E>(database: Database["Service"], effect: Effect.Effect<A, E, Database>) =>
  effect.pipe(Effect.provideService(Database, database), Effect.scoped);

/** Deletes test users and every workspace they created or belong to. */
const cleanUp = (
  betterAuth: BetterAuthServer,
  database: Database["Service"],
  ...sessions: ReadonlyArray<TestSession>
) =>
  Effect.gen(function* () {
    for (const session of sessions) {
      yield* onDatabase(database, deleteWorkspacesOfUserForTests(session.user.id));
      yield* deleteUser(betterAuth, session.user.id);
    }
  });

describe("the workspace isolation rule", () => {
  it.live(
    "keeps Ada's and Grace's workspaces apart through the routes",
    () =>
      Effect.gen(function* () {
        const { betterAuth, database, fetch } = yield* makeSignInServer;
        const ada = yield* createSignedInUser(betterAuth, "Ada");
        const grace = yield* createSignedInUser(betterAuth, "Grace");

        const create = (session: TestSession, name: string) =>
          Effect.gen(function* () {
            const response = yield* fetch(
              workspacesPath,
              jsonRequest("POST", session.token, { name }),
            );
            return yield* expectJson(response, 200, Workspace);
          });
        const list = (session: TestSession) =>
          Effect.gen(function* () {
            const response = yield* fetch(workspacesPath, { headers: bearer(session.token) });
            return (yield* expectJson(response, 200, WorkspaceList)).workspaces;
          });

        const adas = yield* create(ada, "Analytical Engines");
        assert.strictEqual(adas.role, "owner");
        const graces = yield* create(grace, "Compilers");

        assert.deepStrictEqual(yield* list(ada), [adas]);
        assert.deepStrictEqual(yield* list(grace), [graces]);

        // Grace renaming Ada's workspace, a workspace that does not exist and
        // a malformed id all get the same 404 body.
        const renameAs = (session: TestSession, id: string, body: unknown) =>
          fetch(workspacePath(id), jsonRequest("PATCH", session.token, body));

        const notMine = yield* renameAs(grace, adas.id, { name: "Mine now" });
        const notFoundBody = yield* bodyText(notMine.clone());
        yield* expectJson(notMine, 404, WorkspaceNotFound);
        for (const id of [crypto.randomUUID(), "not-a-uuid", adas.id.toUpperCase()]) {
          const response = yield* renameAs(grace, id, { name: "Mine now" });
          assert.strictEqual(response.status, 404, id);
          assert.strictEqual(yield* bodyText(response), notFoundBody, id);
        }
        // Membership is checked before the body, so an invalid body tells
        // Grace nothing either.
        const invalidBody = yield* renameAs(grace, adas.id, { name: "" });
        assert.strictEqual(invalidBody.status, 404);
        assert.strictEqual(yield* bodyText(invalidBody), notFoundBody);

        assert.deepStrictEqual(yield* list(ada), [adas]);
        assert.deepStrictEqual(yield* list(grace), [graces]);

        // Ada can rename her own workspace, and her list shows it.
        const renamed = yield* renameAs(ada, adas.id, { name: "Difference Engines" });
        const renamedWorkspace = yield* expectJson(renamed, 200, Workspace);
        assert.deepStrictEqual(renamedWorkspace, { ...adas, name: "Difference Engines" });
        assert.deepStrictEqual(yield* list(ada), [renamedWorkspace]);
        assert.deepStrictEqual(yield* list(grace), [graces]);

        yield* cleanUp(betterAuth, database, ada, grace);
      }),
    timeout,
  );

  it.live(
    "is one check, Workspaces.memberOf, that later routes reuse",
    () =>
      Effect.gen(function* () {
        const { betterAuth, database, workspaces } = yield* makeSignInServer;
        const ada = yield* createSignedInUser(betterAuth, "Ada");
        const grace = yield* createSignedInUser(betterAuth, "Grace");

        // The pool belongs to a request's scope; outside a request each call
        // gets its own.
        const adas = yield* Effect.scoped(workspaces.create(ada.user, "Analytical Engines"));

        const member = yield* Effect.scoped(workspaces.memberOf(ada.user, adas.id));
        assert.strictEqual(member.workspaceId, adas.id);
        assert.strictEqual(member.userId, ada.user.id);
        assert.strictEqual(member.role, "owner");

        for (const id of [adas.id, crypto.randomUUID(), "not-a-uuid", ""]) {
          const error = yield* Effect.flip(Effect.scoped(workspaces.memberOf(grace.user, id)));
          assert.instanceOf(error, WorkspaceNotFound, id);
          assert.strictEqual(error.message, workspaceNotFound.message, id);
        }

        yield* cleanUp(betterAuth, database, ada, grace);
      }),
    timeout,
  );

  it.live(
    "refuses a member who is not the owner, who still sees the workspace with their role",
    () =>
      Effect.gen(function* () {
        const { betterAuth, database, fetch } = yield* makeSignInServer;
        const ada = yield* createSignedInUser(betterAuth, "Ada");
        const grace = yield* createSignedInUser(betterAuth, "Grace");

        const created = yield* fetch(
          workspacesPath,
          jsonRequest("POST", ada.token, { name: "Analytical Engines" }),
        );
        const adas = yield* expectJson(created, 200, Workspace);
        yield* onDatabase(
          database,
          addWorkspaceMemberForTests({
            workspaceId: adas.id,
            userId: grace.user.id,
            role: "admin",
          }),
        );

        const graceList = yield* fetch(workspacesPath, { headers: bearer(grace.token) });
        assert.deepStrictEqual((yield* expectJson(graceList, 200, WorkspaceList)).workspaces, [
          { ...adas, role: "admin" },
        ]);

        const rename = yield* fetch(
          workspacePath(adas.id),
          jsonRequest("PATCH", grace.token, { name: "Mine now" }),
        );
        yield* expectJson(rename, 403, WorkspaceActionNotAllowed);

        const adaList = yield* fetch(workspacesPath, { headers: bearer(ada.token) });
        assert.deepStrictEqual((yield* expectJson(adaList, 200, WorkspaceList)).workspaces, [adas]);

        yield* cleanUp(betterAuth, database, ada, grace);
      }),
    timeout,
  );
});

describe("workspace request bodies", () => {
  it.live(
    "trim the name, and refuse empty, blank, too long and invisible names, and control characters",
    () =>
      Effect.gen(function* () {
        const { betterAuth, database, fetch } = yield* makeSignInServer;
        const ada = yield* createSignedInUser(betterAuth, "Ada");

        const created = yield* fetch(
          workspacesPath,
          jsonRequest("POST", ada.token, { name: "   Analytical Engines   " }),
        );
        const adas = yield* expectJson(created, 200, Workspace);
        assert.strictEqual(adas.name, "Analytical Engines");

        const renamed = yield* fetch(
          workspacePath(adas.id),
          jsonRequest("PATCH", ada.token, { name: "\tEngines\n" }),
        );
        assert.strictEqual((yield* expectJson(renamed, 200, Workspace)).name, "Engines");

        const longest = "a".repeat(workspaceNameMaxLength);
        const accepted = yield* fetch(
          workspacePath(adas.id),
          jsonRequest("PATCH", ada.token, { name: longest }),
        );
        assert.strictEqual((yield* expectJson(accepted, 200, Workspace)).name, longest);

        // A control character inside the name is refused with 400, never
        // passed on to Postgres, which cannot store NUL and would fail with 503.
        // So are a text direction override, which can disguise a name, and a
        // name with nothing visible in it.
        for (const name of [
          "",
          "   ",
          `${longest}a`,
          "a\u0000b",
          "Analytical\nEngines",
          "Engines\u202eexe.",
          "\u200b",
        ]) {
          for (const [method, path] of [
            ["POST", workspacesPath],
            ["PATCH", workspacePath(adas.id)],
          ] as const) {
            const response = yield* fetch(path, jsonRequest(method, ada.token, { name }));
            yield* expectJson(response, 400, InvalidWorkspaceRequest);
          }
        }

        const list = yield* fetch(workspacesPath, { headers: bearer(ada.token) });
        assert.deepStrictEqual((yield* expectJson(list, 200, WorkspaceList)).workspaces, [
          { ...adas, name: longest },
        ]);

        yield* cleanUp(betterAuth, database, ada);
      }),
    timeout,
  );

  it.live(
    "must be JSON of the right shape, sent as application/json, and small",
    () =>
      Effect.gen(function* () {
        const { betterAuth, database, fetch } = yield* makeSignInServer;
        const ada = yield* createSignedInUser(betterAuth, "Ada");
        const created = yield* fetch(
          workspacesPath,
          jsonRequest("POST", ada.token, { name: "Engines" }),
        );
        const adas = yield* expectJson(created, 200, Workspace);

        const refused: ReadonlyArray<{ readonly contentType?: string; readonly body: string }> = [
          // A cross-site form can send these content types without asking.
          { contentType: "text/plain", body: JSON.stringify({ name: "Engines" }) },
          {
            contentType: "application/x-www-form-urlencoded",
            body: JSON.stringify({ name: "Engines" }),
          },
          { body: JSON.stringify({ name: "Engines" }) },
          { contentType: "application/json", body: "{ not json" },
          { contentType: "application/json", body: "" },
          { contentType: "application/json", body: JSON.stringify(["Engines"]) },
          { contentType: "application/json", body: JSON.stringify({ title: "Engines" }) },
          { contentType: "application/json", body: JSON.stringify({ name: 42 }) },
          {
            contentType: "application/json",
            body: JSON.stringify({ name: "Engines", padding: "x".repeat(8 * 1024) }),
          },
        ];
        for (const { contentType, body } of refused) {
          for (const [method, path] of [
            ["POST", workspacesPath],
            ["PATCH", workspacePath(adas.id)],
          ] as const) {
            const headers: Record<string, string> = bearer(ada.token);
            if (contentType !== undefined) headers["content-type"] = contentType;
            const response = yield* fetch(path, { method, headers, body });
            yield* expectJson(response, 400, InvalidWorkspaceRequest);
          }
        }

        // A charset parameter is fine.
        const withCharset = yield* fetch(workspacePath(adas.id), {
          method: "PATCH",
          headers: { ...bearer(ada.token), "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({ name: "Engines 2" }),
        });
        assert.strictEqual((yield* expectJson(withCharset, 200, Workspace)).name, "Engines 2");

        // Nothing refused above created a workspace.
        const list = yield* fetch(workspacesPath, { headers: bearer(ada.token) });
        assert.strictEqual((yield* expectJson(list, 200, WorkspaceList)).workspaces.length, 1);

        yield* cleanUp(betterAuth, database, ada);
      }),
    timeout,
  );
});

/**
 * A request to each of the three routes, with a valid body, carrying
 * `headers` (for example a session).
 */
const everyRoute = (
  workspaceId: string,
  headers: Record<string, string> = {},
): ReadonlyArray<readonly [string, RequestInit]> => {
  const jsonHeaders = { ...headers, "content-type": "application/json" };
  const body = JSON.stringify({ name: "Engines" });
  return [
    [workspacesPath, { headers }],
    [workspacesPath, { method: "POST", headers: jsonHeaders, body }],
    [workspacePath(workspaceId), { method: "PATCH", headers: jsonHeaders, body }],
  ];
};

describe("workspace routes without a usable session", () => {
  it.live(
    "answer 401 without credentials",
    () =>
      Effect.gen(function* () {
        const { fetch } = yield* makeSignInServer;
        for (const [path, init] of everyRoute(crypto.randomUUID())) {
          const response = yield* fetch(path, init);
          yield* expectJson(response, 401, NotSignedIn);
        }
      }),
    timeout,
  );

  it.effect("answer 503 SignInUnavailable on a server without sign-in", () =>
    Effect.gen(function* () {
      // A deployed stage before launch: no database, so no sign-in either.
      const fetch = makeTestFetch(Auth.unavailable, Workspaces.unavailable);
      for (const [path, init] of everyRoute(crypto.randomUUID())) {
        const response = yield* fetch(path, init);
        yield* expectJson(response, 503, SignInUnavailable);
      }
    }),
  );
});

/** A signed-in `Auth` that never touches a database. */
const fakeSignedInAuth = Auth.of({
  signInAvailable: true,
  handleAuthRequest: Effect.succeed(HttpServerResponse.text("Better Auth")),
  currentUser: Effect.succeed({ id: "user-1", name: "Ada", email: "ada@example.com" }),
});

describe("workspace routes without a working database", () => {
  it.effect("answer 503 WorkspacesUnavailable from the unavailable service", () =>
    Effect.gen(function* () {
      const fetch = makeTestFetch(fakeSignedInAuth, Workspaces.unavailable);
      for (const [path, init] of everyRoute(crypto.randomUUID())) {
        const response = yield* fetch(path, init);
        yield* expectJson(response, 503, WorkspacesUnavailable);
      }
    }),
  );

  it.live(
    "answer 503 WorkspacesUnavailable, never 401, when the database fails, and log no SQL",
    () =>
      Effect.gen(function* () {
        const betterAuth = yield* makeTestBetterAuth();
        const ada = yield* createSignedInUser(betterAuth, "Ada");

        const logLines: Array<string> = [];
        const collectLogs = Logger.make((options) => {
          logLines.push(JSON.stringify(Logger.formatStructured.log(options)));
        });
        const withLogs = Effect.provide(Logger.layer([collectLogs]));

        // Port 1 on this machine refuses connections.
        const closedPortUrl = localDatabaseUrl.replace(`:${localDatabase.port}/`, ":1/");
        const failing = Workspaces.fromDatabase(yield* makeTestDatabase(closedPortUrl));
        const workspaces = Workspaces.of({
          list: (user) => failing.list(user).pipe(withLogs),
          create: (user, name) => failing.create(user, name).pipe(withLogs),
          memberOf: (user, id) => failing.memberOf(user, id).pipe(withLogs),
          rename: (member, name) => failing.rename(member, name).pipe(withLogs),
        });
        const fetch = makeTestFetch(authFromBetterAuth(betterAuth), workspaces);

        for (const [path, init] of everyRoute(crypto.randomUUID(), bearer(ada.token))) {
          const response = yield* fetch(path, init);
          yield* expectJson(response, 503, WorkspacesUnavailable);
        }

        assert.isAbove(logLines.length, 0);
        const everything = logLines.join("\n");
        assert.include(everything, "A workspace query failed: connection failed");
        assert.notInclude(everything.toLowerCase(), "select");
        assert.notInclude(everything, "workspace_members");
        assert.notInclude(everything, localDatabase.password);

        yield* deleteUser(betterAuth, ada.user.id);
      }),
    timeout,
  );
});

describe("workspace paths and methods these routes do not serve", () => {
  it.effect("answer 404, signed in or not", () =>
    Effect.gen(function* () {
      const id = crypto.randomUUID();
      const unserved: ReadonlyArray<readonly [string, string]> = [
        ["DELETE", workspacesPath],
        ["PUT", workspacesPath],
        ["PATCH", workspacesPath],
        ["GET", `${workspacesPath}/`],
        ["PATCH", `${workspacesPath}/`],
        ["GET", workspacePath(id)],
        ["POST", workspacePath(id)],
        ["DELETE", workspacePath(id)],
        ["PATCH", `${workspacePath(id)}/extra`],
        ["PATCH", `${workspacePath(id)}/`],
        ["GET", `${workspacesPath}x`],
        ["POST", `${workspacesPath}x`],
      ];
      for (const auth of [fakeSignedInAuth, Auth.unavailable]) {
        const fetch = makeTestFetch(auth, Workspaces.unavailable);
        for (const [method, path] of unserved) {
          const response = yield* fetch(path, {
            method,
            headers: { "content-type": "application/json" },
            ...(method === "GET" ? {} : { body: JSON.stringify({ name: "Engines" }) }),
          });
          assert.strictEqual(response.status, 404, `${method} ${path}`);
        }
      }
    }),
  );
});
