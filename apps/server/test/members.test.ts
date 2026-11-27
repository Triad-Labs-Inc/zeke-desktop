import { assert, describe, it } from "@effect/vitest";
import {
  InvalidWorkspaceRequest,
  leaveWorkspacePath,
  Member,
  MemberList,
  MemberNotFound,
  NotSignedIn,
  SignInUnavailable,
  WorkspaceActionNotAllowed,
  WorkspaceList,
  workspaceMemberPath,
  workspaceMembersPath,
  WorkspaceNotFound,
  workspacesPath,
  WorkspacesUnavailable,
  workspaceInvitePath,
  workspaceInvitesPath,
} from "@zeke/shared";
import { DateTime, Effect, Logger } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth } from "../src/Auth.ts";
import { authFromBetterAuth } from "../src/betterAuth.ts";
import { Members } from "../src/Members.ts";
import { makeSignInServer, makeTestFetch, type TestSession } from "./testBetterAuth.ts";
import {
  bearer,
  bodyText,
  expectJson,
  jsonHeaders,
  jsonRequest,
  timeout,
  withTeam,
} from "./testRoutes.ts";

/**
 * The member routes against the real local Postgres, with real Better Auth
 * sessions (see `testRoutes.ts`).
 */

const inAnHour = () => new Date(Date.now() + 60 * 60_000).toISOString();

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
      withTeam((team) =>
        Effect.gen(function* () {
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
        }),
      ),
    timeout,
  );
});

describe("the routes that name a workspace", () => {
  it.live(
    "answer an expired guest and a non-member with the same 404, whatever the body",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const expired = yield* team.signIn("Expired");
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
        }),
      ),
    timeout,
  );
});

describe("PATCH /api/workspaces/<id>/members/<userId>", () => {
  it.live(
    "changes roles and end dates as the permission table says",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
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
        }),
      ),
    timeout,
  );
});

describe("the user id in a member path", () => {
  it.live(
    "is read percent-decoded, and a malformed one matches no one",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          // Every character escaped, as a client may write it. Better Auth's
          // ids are ASCII, so one byte per character.
          const escaped = team.linus.user.id.replaceAll(
            /./g,
            (character) => `%${character.charCodeAt(0).toString(16).padStart(2, "0")}`,
          );
          const changed = yield* team.fetch(
            `${workspaceMembersPath(team.workspaceId)}/${escaped}`,
            jsonRequest("PATCH", team.grace.token, { role: "guest" }),
          );
          const linus = yield* expectJson(changed, 200, Member);
          assert.strictEqual(linus.userId, team.linus.user.id);
          assert.strictEqual(linus.role, "guest");

          // Not valid percent-encoding: no member has this id, and nothing throws.
          const malformed = `${workspaceMembersPath(team.workspaceId)}/%E0%A4%A`;
          yield* expectJson(
            yield* team.fetch(
              malformed,
              jsonRequest("PATCH", team.grace.token, { role: "member" }),
            ),
            404,
            MemberNotFound,
          );
          yield* expectJson(
            yield* team.fetch(malformed, {
              method: "DELETE",
              headers: jsonHeaders(team.grace.token),
            }),
            404,
            MemberNotFound,
          );
        }),
      ),
    timeout,
  );
});

/** A role change, an end date change and a removal, as `token`. */
const everyChange = (token: string): ReadonlyArray<RequestInit> => [
  jsonRequest("PATCH", token, { role: "guest" }),
  jsonRequest("PATCH", token, { accessEndsAt: null }),
  { method: "DELETE", headers: jsonHeaders(token) },
];

describe("a user id with a NUL character in a member path", () => {
  it.live(
    "matches no one: 403 for a member or guest, 404 for the owner, and no failed query",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const logLines: Array<string> = [];
          const collectLogs = Logger.make((options) => {
            logLines.push(JSON.stringify(Logger.formatStructured.log(options)));
          });
          const withLogs = Effect.provide(Logger.layer([collectLogs]));
          const members = Members.of({
            list: (member) => team.members.list(member).pipe(withLogs),
            changeRole: (member, userId, role) =>
              team.members.changeRole(member, userId, role).pipe(withLogs),
            setAccessEnd: (member, userId, endsAt) =>
              team.members.setAccessEnd(member, userId, endsAt).pipe(withLogs),
            remove: (member, userId) => team.members.remove(member, userId).pipe(withLogs),
            leave: (member) => team.members.leave(member).pipe(withLogs),
          });
          const fetch = makeTestFetch(authFromBetterAuth(team.betterAuth), {
            workspaces: team.workspaces,
            members,
          });

          for (const segment of ["%00", "a%00b"]) {
            const path = `${workspaceMembersPath(team.workspaceId)}/${segment}`;
            for (const session of [team.linus, team.mary]) {
              for (const init of everyChange(session.token)) {
                yield* expectJson(yield* fetch(path, init), 403, WorkspaceActionNotAllowed);
              }
            }
            for (const init of everyChange(team.ada.token)) {
              yield* expectJson(yield* fetch(path, init), 404, MemberNotFound);
            }
          }
          assert.deepStrictEqual(logLines, []);
        }),
      ),
    timeout,
  );
});

describe("DELETE /api/workspaces/<id>/members/<userId> and POST /api/workspaces/<id>/leave", () => {
  it.live(
    "remove a member, let anyone but the owner leave, and need the JSON content type",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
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
        }),
      ),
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
