import { assert, describe, it } from "@effect/vitest";
import { Database } from "@zeke/db";
import { addWorkspaceMemberForTests, deleteWorkspacesOfUserForTests } from "@zeke/db/testing";
import {
  InvalidWorkspaceRequest,
  leaveWorkspacePath,
  Member,
  MemberList,
  MemberNotFound,
  NotSignedIn,
  SignInUnavailable,
  Workspace,
  WorkspaceActionNotAllowed,
  WorkspaceList,
  workspaceMemberPath,
  workspaceMembersPath,
  WorkspaceNotFound,
  workspacesPath,
  WorkspacesUnavailable,
  workspaceInvitePath,
  workspaceInvitesPath,
  type WorkspaceRole,
} from "@zeke/shared";
import { DateTime, Effect, Schema } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth } from "../src/Auth.ts";
import type { BetterAuthServer } from "../src/betterAuth.ts";
import {
  createSignedInUser,
  deleteUser,
  makeSignInServer,
  makeTestFetch,
  type TestSession,
} from "./testBetterAuth.ts";

/**
 * The member routes against the real local Postgres, with real Better Auth
 * sessions. Start the database and apply the migrations first:
 * `pnpm db:up && pnpm db:migrate`.
 */

const timeout = 20_000;

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

const jsonHeaders = (token: string) => ({ ...bearer(token), "content-type": "application/json" });

const jsonRequest = (method: string, token: string, body: unknown): RequestInit => ({
  method,
  headers: jsonHeaders(token),
  body: JSON.stringify(body),
});

const expectJson = <A>(response: Response, status: number, schema: Schema.Decoder<A>) =>
  Effect.gen(function* () {
    assert.strictEqual(response.status, status);
    assert.strictEqual(response.headers.get("cache-control"), "no-store");
    const body: unknown = yield* Effect.promise(() => response.json());
    return yield* Schema.decodeUnknownEffect(schema)(body);
  });

const bodyText = (response: Response) => Effect.promise(() => response.text());

const inAnHour = () => new Date(Date.now() + 60 * 60_000).toISOString();

/**
 * A workspace that Ada owns through the routes, with Grace as admin, Linus
 * as member and Mary as guest, and Eve outside it.
 */
const makeTeam = Effect.gen(function* () {
  const { betterAuth, database, fetch } = yield* makeSignInServer;
  const ada = yield* createSignedInUser(betterAuth, "Ada");
  const grace = yield* createSignedInUser(betterAuth, "Grace");
  const linus = yield* createSignedInUser(betterAuth, "Linus");
  const mary = yield* createSignedInUser(betterAuth, "Mary");
  const eve = yield* createSignedInUser(betterAuth, "Eve");
  const created = yield* fetch(workspacesPath, jsonRequest("POST", ada.token, { name: "Team" }));
  const workspace = yield* expectJson(created, 200, Workspace);
  const add = (session: TestSession, role: WorkspaceRole, accessEndsAt?: Date) =>
    addWorkspaceMemberForTests({
      workspaceId: workspace.id,
      userId: session.user.id,
      role,
      ...(accessEndsAt === undefined ? {} : { accessEndsAt }),
    }).pipe(Effect.provideService(Database, database), Effect.scoped);
  yield* add(grace, "admin");
  yield* add(linus, "member");
  yield* add(mary, "guest");
  return {
    betterAuth,
    database,
    fetch,
    workspaceId: workspace.id,
    ada,
    grace,
    linus,
    mary,
    eve,
    add,
    cleanUp: cleanUp(betterAuth, database, [ada, grace, linus, mary, eve]),
  };
});

const cleanUp = (
  betterAuth: BetterAuthServer,
  database: Database["Service"],
  sessions: ReadonlyArray<TestSession>,
) =>
  Effect.gen(function* () {
    for (const session of sessions) {
      yield* deleteWorkspacesOfUserForTests(session.user.id).pipe(
        Effect.provideService(Database, database),
        Effect.scoped,
      );
      yield* deleteUser(betterAuth, session.user.id);
    }
  });

/** A request to every route that names a workspace, with valid bodies. */
const everyWorkspaceRoute = (
  workspaceId: string,
  targetUserId: string,
  headers: Record<string, string>,
): ReadonlyArray<readonly [string, RequestInit]> => {
  const withJson = { ...headers, "content-type": "application/json" };
  return [
    [workspaceMembersPath(workspaceId), { headers }],
    [
      workspaceMemberPath(workspaceId, targetUserId),
      { method: "PATCH", headers: withJson, body: JSON.stringify({ role: "guest" }) },
    ],
    [workspaceMemberPath(workspaceId, targetUserId), { method: "DELETE", headers: withJson }],
    [leaveWorkspacePath(workspaceId), { method: "POST", headers: withJson }],
    [workspaceInvitesPath(workspaceId), { headers }],
    [
      workspaceInvitesPath(workspaceId),
      { method: "POST", headers: withJson, body: JSON.stringify({ role: "member" }) },
    ],
    [
      workspaceInvitePath(workspaceId, crypto.randomUUID()),
      { method: "DELETE", headers: withJson },
    ],
  ];
};

describe("GET /api/workspaces/<id>/members", () => {
  it.live(
    "lists everyone for every role, owner first",
    () =>
      Effect.gen(function* () {
        const team = yield* makeTeam;
        for (const viewer of [team.ada, team.grace, team.linus, team.mary]) {
          const response = yield* team.fetch(workspaceMembersPath(team.workspaceId), {
            headers: bearer(viewer.token),
          });
          const list = yield* expectJson(response, 200, MemberList);
          assert.deepStrictEqual(
            list.members.map((member) => [member.name, member.role]),
            [
              ["Ada", "owner"],
              ["Grace", "admin"],
              ["Linus", "member"],
              ["Mary", "guest"],
            ],
          );
        }
        yield* team.cleanUp;
      }),
    timeout,
  );
});

describe("the routes that name a workspace", () => {
  it.live(
    "answer an expired guest and a non-member with the same 404, whatever the body",
    () =>
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const expired = yield* createSignedInUser(team.betterAuth, "Expired");
        yield* team.add(expired, "guest", new Date(Date.now() - 60_000));

        const first = yield* team.fetch(workspaceMembersPath(team.workspaceId), {
          headers: bearer(team.eve.token),
        });
        const notFoundBody = yield* bodyText(first.clone());
        yield* expectJson(first, 404, WorkspaceNotFound);

        for (const session of [team.eve, expired]) {
          for (const [path, init] of everyWorkspaceRoute(
            team.workspaceId,
            team.linus.user.id,
            bearer(session.token),
          )) {
            const response = yield* team.fetch(path, init);
            assert.strictEqual(response.status, 404, `${init.method ?? "GET"} ${path}`);
            assert.strictEqual(yield* bodyText(response), notFoundBody, path);
          }
          // Membership comes before the body.
          const invalid = yield* team.fetch(
            workspaceMemberPath(team.workspaceId, team.linus.user.id),
            jsonRequest("PATCH", session.token, { role: "owner", nonsense: true }),
          );
          assert.strictEqual(invalid.status, 404);
          assert.strictEqual(yield* bodyText(invalid), notFoundBody);
        }

        yield* team.cleanUp;
        yield* cleanUp(team.betterAuth, team.database, [expired]);
      }),
    timeout,
  );
});

describe("PATCH /api/workspaces/<id>/members/<userId>", () => {
  it.live(
    "changes roles and end dates as the permission table says",
    () =>
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const patch = (session: TestSession, target: TestSession, body: unknown) =>
          team.fetch(
            workspaceMemberPath(team.workspaceId, target.user.id),
            jsonRequest("PATCH", session.token, body),
          );

        const toGuest = yield* patch(team.grace, team.linus, { role: "guest" });
        assert.strictEqual((yield* expectJson(toGuest, 200, Member)).role, "guest");

        const endsAt = inAnHour();
        const dated = yield* patch(team.grace, team.linus, { accessEndsAt: endsAt });
        const datedMember = yield* expectJson(dated, 200, Member);
        assert.strictEqual(
          datedMember.accessEndsAt === null
            ? null
            : DateTime.toEpochMillis(datedMember.accessEndsAt),
          Date.parse(endsAt),
        );

        const back = yield* patch(team.grace, team.linus, { role: "member" });
        assert.isNull((yield* expectJson(back, 200, Member)).accessEndsAt);

        // Admins are the owner's alone; members and guests run nothing.
        yield* expectJson(
          yield* patch(team.grace, team.linus, { role: "admin" }),
          403,
          WorkspaceActionNotAllowed,
        );
        yield* expectJson(
          yield* patch(team.linus, team.mary, { role: "member" }),
          403,
          WorkspaceActionNotAllowed,
        );
        yield* expectJson(
          yield* patch(team.ada, team.ada, { role: "member" }),
          403,
          WorkspaceActionNotAllowed,
        );
        const promoted = yield* patch(team.ada, team.linus, { role: "admin" });
        assert.strictEqual((yield* expectJson(promoted, 200, Member)).role, "admin");

        // A person outside the workspace is not found, for an admin.
        yield* expectJson(
          yield* patch(team.grace, team.eve, { role: "guest" }),
          404,
          MemberNotFound,
        );

        // Bad bodies, a past date and a date on a non-guest are 400.
        for (const body of [
          {},
          { role: "owner" },
          { role: "member", accessEndsAt: null },
          { accessEndsAt: "soon" },
          { accessEndsAt: new Date(Date.now() - 60_000).toISOString() },
        ]) {
          yield* expectJson(
            yield* patch(team.grace, team.mary, body),
            400,
            InvalidWorkspaceRequest,
          );
        }
        yield* expectJson(
          yield* patch(team.grace, team.linus, { accessEndsAt: inAnHour() }),
          400,
          InvalidWorkspaceRequest,
        );

        yield* team.cleanUp;
      }),
    timeout,
  );
});

describe("DELETE /api/workspaces/<id>/members/<userId> and POST /api/workspaces/<id>/leave", () => {
  it.live(
    "remove a member, let anyone but the owner leave, and need the JSON content type",
    () =>
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const removePath = workspaceMemberPath(team.workspaceId, team.mary.user.id);

        // A cookie can sign the request in, so a request a form could send
        // is refused, whatever the session.
        for (const headers of [bearer(team.grace.token), { cookie: team.grace.cookie }]) {
          const refused = yield* team.fetch(removePath, { method: "DELETE", headers });
          yield* expectJson(refused, 400, InvalidWorkspaceRequest);
          const leaveRefused = yield* team.fetch(leaveWorkspacePath(team.workspaceId), {
            method: "POST",
            headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
            body: "",
          });
          yield* expectJson(leaveRefused, 400, InvalidWorkspaceRequest);
        }

        const removed = yield* team.fetch(removePath, {
          method: "DELETE",
          headers: jsonHeaders(team.grace.token),
        });
        const remaining = yield* expectJson(removed, 200, MemberList);
        assert.deepStrictEqual(
          remaining.members.map((member) => member.name),
          ["Ada", "Grace", "Linus"],
        );
        const again = yield* team.fetch(removePath, {
          method: "DELETE",
          headers: jsonHeaders(team.grace.token),
        });
        yield* expectJson(again, 404, MemberNotFound);

        const left = yield* team.fetch(leaveWorkspacePath(team.workspaceId), {
          method: "POST",
          headers: jsonHeaders(team.linus.token),
        });
        assert.deepStrictEqual((yield* expectJson(left, 200, WorkspaceList)).workspaces, []);

        const ownerLeaves = yield* team.fetch(leaveWorkspacePath(team.workspaceId), {
          method: "POST",
          headers: jsonHeaders(team.ada.token),
        });
        yield* expectJson(ownerLeaves, 403, WorkspaceActionNotAllowed);

        yield* team.cleanUp;
      }),
    timeout,
  );
});

/** A signed-in `Auth` that never touches a database. */
const fakeSignedInAuth = Auth.of({
  signInAvailable: true,
  handleAuthRequest: Effect.succeed(HttpServerResponse.text("Better Auth")),
  currentUser: Effect.succeed({ id: "user-1", name: "Ada", email: "ada@example.com" }),
});

describe("the member and invite routes on a server without a database", () => {
  it.effect("answer 503: SignInUnavailable first, then WorkspacesUnavailable", () =>
    Effect.gen(function* () {
      const routes = everyWorkspaceRoute(crypto.randomUUID(), "user-2", {});
      for (const [path, init] of routes) {
        const response = yield* makeTestFetch(Auth.unavailable)(path, init);
        yield* expectJson(response, 503, SignInUnavailable);
        const signedIn = yield* makeTestFetch(fakeSignedInAuth)(path, init);
        yield* expectJson(signedIn, 503, WorkspacesUnavailable);
      }
    }),
  );

  it.live(
    "answer 401 without credentials",
    () =>
      Effect.gen(function* () {
        const { fetch } = yield* makeSignInServer;
        for (const [path, init] of everyWorkspaceRoute(crypto.randomUUID(), "user-2", {})) {
          yield* expectJson(yield* fetch(path, init), 401, NotSignedIn);
        }
      }),
    timeout,
  );
});

describe("paths and methods the member and invite routes do not serve", () => {
  it.effect("answer 404, signed in or not", () =>
    Effect.gen(function* () {
      const id = crypto.randomUUID();
      const unserved: ReadonlyArray<readonly [string, string]> = [
        ["POST", workspaceMembersPath(id)],
        ["DELETE", workspaceMembersPath(id)],
        ["GET", workspaceMemberPath(id, "user-2")],
        ["POST", workspaceMemberPath(id, "user-2")],
        ["PATCH", `${workspaceMemberPath(id, "user-2")}/extra`],
        ["GET", `${workspaceMembersPath(id)}/`],
        ["GET", leaveWorkspacePath(id)],
        ["POST", `${leaveWorkspacePath(id)}/now`],
        ["DELETE", workspaceInvitesPath(id)],
        ["GET", workspaceInvitePath(id, id)],
        ["PATCH", workspaceInvitePath(id, id)],
        ["GET", `${workspacesPath}/${id}/other`],
        ["GET", `${workspacesPath}//members`],
        ["GET", "/api/invites/preview"],
        ["POST", "/api/invites"],
        ["POST", "/api/invites/other"],
        ["DELETE", "/api/invites/accept"],
      ];
      for (const auth of [fakeSignedInAuth, Auth.unavailable]) {
        const fetch = makeTestFetch(auth);
        for (const [method, path] of unserved) {
          const response = yield* fetch(path, {
            method,
            headers: { "content-type": "application/json" },
            ...(method === "GET" ? {} : { body: "{}" }),
          });
          assert.strictEqual(response.status, 404, `${method} ${path}`);
        }
      }
    }),
  );
});
