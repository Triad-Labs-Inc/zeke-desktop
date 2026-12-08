import { assert, describe, it } from "@effect/vitest";
import { addWorkspaceMemberForTests, testDatabase, testDatabaseUrl } from "@zeke/db/testing";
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
import { Effect, Logger } from "effect";
import { Auth } from "../src/Auth.ts";
import { authFromBetterAuth } from "../src/betterAuth.ts";
import { Slack } from "../src/Slack.ts";
import { workspaceNotFound, Workspaces } from "../src/Workspaces.ts";
import { makeMemoryFileStore } from "./memoryFileStore.ts";
import {
  fakeSignedInAuth,
  makeSignInServer,
  makeTestDatabase,
  makeTestFetch,
  type TestSession,
} from "./testBetterAuth.ts";
import {
  bearer,
  bodyText,
  expectJson,
  jsonRequest,
  onDatabase,
  timeout,
  withSignInServer,
} from "./testRoutes.ts";

/**
 * The workspace routes against the real local Postgres, with real Better
 * Auth sessions and without Google (see `testRoutes.ts`). These tests run on
 * the real clock (`it.live`) and delete the users and workspaces they create.
 */

describe("the workspace isolation rule", () => {
  it.live(
    "keeps Ada's and Grace's workspaces apart through the routes",
    () =>
      withSignInServer((server) =>
        Effect.gen(function* () {
          const { signIn, fetch } = server;
          const ada = yield* signIn("Ada");
          const grace = yield* signIn("Grace");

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
        }),
      ),
    timeout,
  );

  it.live(
    "is one check, Workspaces.memberOf, that later routes reuse",
    () =>
      withSignInServer(({ signIn, workspaces }) =>
        Effect.gen(function* () {
          const ada = yield* signIn("Ada");
          const grace = yield* signIn("Grace");

          // Outside a request, a call is run in a scope of its own, as a
          // request's handler runs it; the test's pool serves them all.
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
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a member who is not the owner, who still sees the workspace with their role",
    () =>
      withSignInServer(({ signIn, database, fetch }) =>
        Effect.gen(function* () {
          const ada = yield* signIn("Ada");
          const grace = yield* signIn("Grace");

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
          assert.deepStrictEqual((yield* expectJson(adaList, 200, WorkspaceList)).workspaces, [
            adas,
          ]);
        }),
      ),
    timeout,
  );
});

describe("workspace request bodies", () => {
  it.live(
    "trim the name, and refuse empty, blank, too long and invisible names, and control characters",
    () =>
      withSignInServer(({ signIn, fetch }) =>
        Effect.gen(function* () {
          const ada = yield* signIn("Ada");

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
        }),
      ),
    timeout,
  );

  it.live(
    "must be JSON of the right shape, sent as application/json, and small",
    () =>
      withSignInServer(({ signIn, fetch }) =>
        Effect.gen(function* () {
          const ada = yield* signIn("Ada");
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
        }),
      ),
    timeout,
  );

  it.live(
    "deletes a workspace for owners and admins, tells rooms AccessEnded, refuses members/guests with 403 and non-members with 404",
    () =>
      withSignInServer(({ database, fetch, recordedRooms, signIn }) =>
        Effect.gen(function* () {
          const ada = yield* signIn("Ada");
          const grace = yield* signIn("Grace");
          const linus = yield* signIn("Linus");
          const guest = yield* signIn("Guest");
          const outsider = yield* signIn("Outsider");

          const kept = yield* expectJson(
            yield* fetch(workspacesPath, jsonRequest("POST", ada.token, { name: "Kept" })),
            200,
            Workspace,
          );
          const ownerDeletes = yield* expectJson(
            yield* fetch(workspacesPath, jsonRequest("POST", ada.token, { name: "Owner Deletes" })),
            200,
            Workspace,
          );
          const adminDeletes = yield* expectJson(
            yield* fetch(workspacesPath, jsonRequest("POST", ada.token, { name: "Admin Deletes" })),
            200,
            Workspace,
          );

          for (const wsId of [ownerDeletes.id, adminDeletes.id]) {
            yield* onDatabase(
              database,
              addWorkspaceMemberForTests({
                workspaceId: wsId,
                userId: grace.user.id,
                role: "admin",
              }),
            );
            yield* onDatabase(
              database,
              addWorkspaceMemberForTests({
                workspaceId: wsId,
                userId: linus.user.id,
                role: "member",
              }),
            );
            yield* onDatabase(
              database,
              addWorkspaceMemberForTests({
                workspaceId: wsId,
                userId: guest.user.id,
                role: "guest",
              }),
            );
          }

          const toldBeforeRefusals = recordedRooms.told.length;

          // Non-member gets 404; member and guest get 403; missing JSON content-type gets 400.
          yield* expectJson(
            yield* fetch(workspacePath(ownerDeletes.id), {
              method: "DELETE",
              headers: { ...bearer(outsider.token), "content-type": "application/json" },
            }),
            404,
            WorkspaceNotFound,
          );
          for (const token of [linus.token, guest.token]) {
            yield* expectJson(
              yield* fetch(workspacePath(ownerDeletes.id), {
                method: "DELETE",
                headers: { ...bearer(token), "content-type": "application/json" },
              }),
              403,
              WorkspaceActionNotAllowed,
            );
          }
          yield* expectJson(
            yield* fetch(workspacePath(ownerDeletes.id), {
              method: "DELETE",
              headers: bearer(ada.token),
            }),
            400,
            InvalidWorkspaceRequest,
          );
          assert.strictEqual(recordedRooms.told.length, toldBeforeRefusals);

          // Owner deletes ownerDeletes -> 200 WorkspaceList without it, room told AccessEnded for all members.
          const afterOwnerDelete = yield* expectJson(
            yield* fetch(workspacePath(ownerDeletes.id), {
              method: "DELETE",
              headers: { ...bearer(ada.token), "content-type": "application/json" },
            }),
            200,
            WorkspaceList,
          );
          assert.deepStrictEqual(
            afterOwnerDelete.workspaces.map((ws) => ws.id),
            [kept.id, adminDeletes.id],
          );
          const ownerTold = recordedRooms.told.at(-1);
          assert.strictEqual(ownerTold?.workspaceId, ownerDeletes.id);
          assert.strictEqual(ownerTold?.command.kind, "AccessEnded");
          if (ownerTold?.command.kind === "AccessEnded") {
            assert.deepStrictEqual(
              ownerTold.command.userIds.toSorted(),
              [ada.user.id, grace.user.id, linus.user.id, guest.user.id].toSorted(),
            );
          }

          // Admin deletes adminDeletes -> 200 WorkspaceList without it, room told AccessEnded for all members.
          const afterAdminDelete = yield* expectJson(
            yield* fetch(workspacePath(adminDeletes.id), {
              method: "DELETE",
              headers: { ...bearer(grace.token), "content-type": "application/json" },
            }),
            200,
            WorkspaceList,
          );
          assert.deepStrictEqual(afterAdminDelete.workspaces, []);
          const adminTold = recordedRooms.told.at(-1);
          assert.strictEqual(adminTold?.workspaceId, adminDeletes.id);
          assert.strictEqual(adminTold?.command.kind, "AccessEnded");
          if (adminTold?.command.kind === "AccessEnded") {
            assert.deepStrictEqual(
              adminTold.command.userIds.toSorted(),
              [ada.user.id, grace.user.id, linus.user.id, guest.user.id].toSorted(),
            );
          }

          // Second delete returns 404 and emits no room command.
          const toldBeforeSecond = recordedRooms.told.length;
          yield* expectJson(
            yield* fetch(workspacePath(adminDeletes.id), {
              method: "DELETE",
              headers: { ...bearer(ada.token), "content-type": "application/json" },
            }),
            404,
            WorkspaceNotFound,
          );
          assert.strictEqual(recordedRooms.told.length, toldBeforeSecond);
        }),
      ),
    timeout,
  );

  it.live(
    "triggers Slack.revokeQueuedSoon with queued token ids after deleting a workspace",
    () =>
      withSignInServer(({ betterAuth, recordedRooms, signIn, workspaces }) =>
        Effect.gen(function* () {
          const ada = yield* signIn("Ada");
          const revokedBatches: Array<ReadonlyArray<string>> = [];
          const tokenIds = ["tok-1", "tok-2"];
          const wrappedWorkspaces = Workspaces.of({
            ...workspaces,
            delete: (member) =>
              workspaces.delete(member).pipe(
                Effect.map((deleted) => ({
                  ...deleted,
                  revokedSlackTokens: tokenIds,
                })),
              ),
          });
          const slack = Slack.of({
            ...Slack.unavailable,
            revokeQueuedSoon: (ids) => Effect.sync(() => void revokedBatches.push(ids)),
          });
          const fetch = makeTestFetch(authFromBetterAuth(betterAuth), {
            workspaces: wrappedWorkspaces,
            rooms: recordedRooms.rooms,
            slack,
          });
          const created = yield* expectJson(
            yield* fetch(workspacesPath, jsonRequest("POST", ada.token, { name: "Slack Team" })),
            200,
            Workspace,
          );
          const response = yield* fetch(workspacePath(created.id), {
            method: "DELETE",
            headers: { ...bearer(ada.token), "content-type": "application/json" },
          });
          yield* expectJson(response, 200, WorkspaceList);
          assert.deepStrictEqual(revokedBatches, [tokenIds]);
        }),
      ),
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
    [workspacePath(workspaceId), { method: "DELETE", headers: jsonHeaders }],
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
      // A deployed stage other than `prod`: no database, so no sign-in either.
      const fetch = makeTestFetch(Auth.unavailable);
      for (const [path, init] of everyRoute(crypto.randomUUID())) {
        const response = yield* fetch(path, init);
        yield* expectJson(response, 503, SignInUnavailable);
      }
    }),
  );
});

describe("workspace routes without a working database", () => {
  it.effect("answer 503 WorkspacesUnavailable from the unavailable service", () =>
    Effect.gen(function* () {
      const fetch = makeTestFetch(fakeSignedInAuth);
      for (const [path, init] of everyRoute(crypto.randomUUID())) {
        const response = yield* fetch(path, init);
        yield* expectJson(response, 503, WorkspacesUnavailable);
      }
    }),
  );

  it.live(
    "answer 503 WorkspacesUnavailable, never 401, when the database fails, and log no SQL",
    () =>
      withSignInServer(({ betterAuth, signIn }) =>
        Effect.gen(function* () {
          const ada = yield* signIn("Ada");

          const logLines: Array<string> = [];
          const collectLogs = Logger.make((options) => {
            logLines.push(JSON.stringify(Logger.formatStructured.log(options)));
          });
          const withLogs = Effect.provide(Logger.layer([collectLogs]));

          // Port 1 on this machine refuses connections.
          const closedPortUrl = testDatabaseUrl.replace(`:${testDatabase.port}/`, ":1/");
          const failing = Workspaces.fromDatabase(
            yield* makeTestDatabase(closedPortUrl),
            makeMemoryFileStore().store,
          );
          const workspaces = Workspaces.of({
            list: (user) => failing.list(user).pipe(withLogs),
            create: (user, name) => failing.create(user, name).pipe(withLogs),
            memberOf: (user, id) => failing.memberOf(user, id).pipe(withLogs),
            rename: (member, name) => failing.rename(member, name).pipe(withLogs),
            delete: (member) => failing.delete(member).pipe(withLogs),
            setLinkPreviews: (member, on) => failing.setLinkPreviews(member, on).pipe(withLogs),
            setMessageRetention: (member, keep) =>
              failing.setMessageRetention(member, keep).pipe(withLogs),
            estimateMessageRetention: (member, keep) =>
              failing.estimateMessageRetention(member, keep).pipe(withLogs),
            storage: (member) => failing.storage(member).pipe(withLogs),
            icon: (member) => failing.icon(member).pipe(withLogs),
            setIcon: (member, bytes) => failing.setIcon(member, bytes).pipe(withLogs),
            clearIcon: (member) => failing.clearIcon(member).pipe(withLogs),
          });
          const fetch = makeTestFetch(authFromBetterAuth(betterAuth), { workspaces });

          for (const [path, init] of everyRoute(crypto.randomUUID(), bearer(ada.token))) {
            const response = yield* fetch(path, init);
            yield* expectJson(response, 503, WorkspacesUnavailable);
          }

          assert.isAbove(logLines.length, 0);
          const everything = logLines.join("\n");
          assert.include(everything, "A workspace query failed: connection failed");
          assert.notInclude(everything.toLowerCase(), "select");
          assert.notInclude(everything, "workspace_members");
          assert.notInclude(everything, testDatabase.password);
        }),
      ),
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
        ["PATCH", `${workspacePath(id)}/extra`],
        ["PATCH", `${workspacePath(id)}/`],
        ["GET", `${workspacesPath}x`],
        ["POST", `${workspacesPath}x`],
      ];
      for (const auth of [fakeSignedInAuth, Auth.unavailable]) {
        const fetch = makeTestFetch(auth);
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
