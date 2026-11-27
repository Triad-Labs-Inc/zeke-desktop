import { assert, describe, it } from "@effect/vitest";
import { expireWorkspaceInvitesForTests } from "@zeke/db/testing";
import {
  AcceptedInvite,
  acceptInvitePath,
  CreatedInvite,
  InvalidWorkspaceRequest,
  InviteList,
  InviteNotFound,
  InvitePreview,
  invitePreviewPath,
  NotSignedIn,
  SignInUnavailable,
  Workspace,
  WorkspaceActionNotAllowed,
  WorkspaceList,
  workspaceInvitePath,
  workspaceInvitesPath,
  WorkspaceNotFound,
  workspacesPath,
  WorkspacesUnavailable,
  localServerOrigin,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth } from "../src/Auth.ts";
import { authFromBetterAuth } from "../src/betterAuth.ts";
import { Invites, inviteNotFound } from "../src/Invites.ts";
import { makeTestFetch } from "./testBetterAuth.ts";
import {
  bearer,
  bodyText,
  expectJson,
  jsonHeaders,
  jsonRequest,
  onDatabase,
  timeout,
  withTeam,
} from "./testRoutes.ts";

/**
 * The invite routes against the real local Postgres, with real Better Auth
 * sessions (see `testRoutes.ts`).
 */

/** A request with a JSON body and no session, as the invite page sends it. */
const anonymousJson = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

/** The code from a link the server made: everything after `#`. */
const codeOf = (link: string) => new URL(link).hash.slice(1);

describe("creating and listing invite links", () => {
  it.live(
    "gives the whole link once, with the code in the fragment, and lists the link without it",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const created = yield* expectJson(
            yield* team.createInvite(team.grace, { role: "member" }),
            200,
            CreatedInvite,
          );
          assert.match(created.link, /^http:\/\/localhost:1337\/invite#[A-Za-z0-9_-]{43}$/);
          assert.strictEqual(new URL(created.link).origin, localServerOrigin);
          assert.notInclude(created.link, team.workspaceId);
          assert.strictEqual(created.createdByName, "Grace");

          const listed = yield* expectJson(
            yield* team.fetch(workspaceInvitesPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            InviteList,
          );
          assert.deepStrictEqual(
            listed.invites.map((invite) => invite.id),
            [created.id],
          );
          assert.notInclude(JSON.stringify(listed), codeOf(created.link));

          // Members cannot see or create links; admins cannot create admin links.
          yield* expectJson(
            yield* team.fetch(workspaceInvitesPath(team.workspaceId), {
              headers: bearer(team.linus.token),
            }),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* team.createInvite(team.linus, { role: "guest" }),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* team.createInvite(team.grace, { role: "admin" }),
            403,
            WorkspaceActionNotAllowed,
          );
          const adminLink = yield* team.createInvite(team.ada, { role: "admin" });
          assert.strictEqual((yield* expectJson(adminLink, 200, CreatedInvite)).role, "admin");

          // Bad bodies, a past end date, an end date on a member link and an
          // end date Postgres cannot store are 400.
          for (const body of [
            { role: "owner" },
            {},
            { role: "member", guestAccessEndsAt: new Date(Date.now() + 60_000).toISOString() },
            { role: "guest", guestAccessEndsAt: new Date(Date.now() - 60_000).toISOString() },
            { role: "guest", guestAccessEndsAt: "+010000-01-01T00:00:00.000Z" },
          ]) {
            yield* expectJson(
              yield* team.createInvite(team.ada, body),
              400,
              InvalidWorkspaceRequest,
            );
          }

          // A stranger gets 404 even with an invalid body.
          yield* expectJson(
            yield* team.createInvite(team.eve, { role: "owner" }),
            404,
            WorkspaceNotFound,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "starts the link with the server's public origin",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const publicOrigin = "https://zeke-test.trycloudflare.com";
          const fetch = makeTestFetch(authFromBetterAuth(team.betterAuth), {
            workspaces: team.workspaces,
            invites: Invites.fromDatabase(team.database, publicOrigin),
          });
          const created = yield* expectJson(
            yield* fetch(
              workspaceInvitesPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { role: "member" }),
            ),
            200,
            CreatedInvite,
          );
          assert.strictEqual(new URL(created.link).origin, publicOrigin);
          assert.match(created.link, /^https:\/\/zeke-test\.trycloudflare\.com\/invite#/);
        }),
      ),
    timeout,
  );
});

describe("previewing and accepting an invite", () => {
  it.live(
    "previews without sign-in, joins, and answers alreadyMember the second time",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const created = yield* expectJson(
            yield* team.createInvite(team.ada, { role: "member" }),
            200,
            CreatedInvite,
          );
          const code = codeOf(created.link);

          const preview = yield* expectJson(
            yield* team.fetch(invitePreviewPath, anonymousJson({ code: `  ${code}  ` })),
            200,
            InvitePreview,
          );
          assert.deepStrictEqual(preview, {
            _tag: "InvitePreview",
            workspaceName: "Team",
            role: "member",
          });

          const accept = () =>
            team.fetch(acceptInvitePath, jsonRequest("POST", team.eve.token, { code }));
          const joined = yield* expectJson(yield* accept(), 200, AcceptedInvite);
          assert.deepStrictEqual(joined, {
            _tag: "AcceptedInvite",
            workspace: { _tag: "Workspace", id: team.workspaceId, name: "Team", role: "member" },
            alreadyMember: false,
          });
          const again = yield* expectJson(yield* accept(), 200, AcceptedInvite);
          assert.isTrue(again.alreadyMember);

          const list = yield* team.fetch(workspacesPath, { headers: bearer(team.eve.token) });
          assert.deepStrictEqual((yield* expectJson(list, 200, WorkspaceList)).workspaces, [
            joined.workspace,
          ]);

          // Accepting needs a session; previewing does not.
          yield* expectJson(
            yield* team.fetch(acceptInvitePath, anonymousJson({ code })),
            401,
            NotSignedIn,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "answers an unknown, malformed, revoked, used-up or expired code with one identical 404",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const newLink = (role: "member" | "guest") =>
            Effect.gen(function* () {
              const response = yield* team.createInvite(team.ada, { role });
              return yield* expectJson(response, 200, CreatedInvite);
            });

          const revoked = yield* newLink("member");
          // The invite id is read percent-decoded: every character escaped still names it.
          const escapedId = revoked.id.replaceAll(
            /./g,
            (character) => `%${character.charCodeAt(0).toString(16).padStart(2, "0")}`,
          );
          const revokedResponse = yield* team.fetch(
            `${workspaceInvitesPath(team.workspaceId)}/${escapedId}`,
            { method: "DELETE", headers: jsonHeaders(team.grace.token) },
          );
          assert.deepStrictEqual((yield* expectJson(revokedResponse, 200, InviteList)).invites, []);

          const usedUp = yield* newLink("guest");
          const firstGuest = yield* team.signIn("FirstGuest");
          yield* expectJson(
            yield* team.fetch(
              acceptInvitePath,
              jsonRequest("POST", firstGuest.token, { code: codeOf(usedUp.link) }),
            ),
            200,
            AcceptedInvite,
          );

          const expired = yield* newLink("member");
          yield* onDatabase(team.database, expireWorkspaceInvitesForTests(team.workspaceId));

          // Eve is a member of a workspace, just not of this one.
          const evesWorkspace = yield* team.fetch(
            workspacesPath,
            jsonRequest("POST", team.eve.token, { name: "Eve's" }),
          );
          yield* expectJson(evesWorkspace, 200, Workspace);
          const newcomer = yield* team.signIn("Newcomer");

          const deadCodes = [codeOf(revoked.link), codeOf(usedUp.link), codeOf(expired.link)];
          const bodies = new Set<string>();
          for (const code of [
            "an-unknown-code",
            "<script>alert(1)</script>",
            "x".repeat(256),
            ...deadCodes,
          ]) {
            for (const response of [
              yield* team.fetch(invitePreviewPath, anonymousJson({ code })),
              yield* team.fetch(acceptInvitePath, jsonRequest("POST", newcomer.token, { code })),
              yield* team.fetch(acceptInvitePath, jsonRequest("POST", team.eve.token, { code })),
              // Previewing needs no sign-in, so it never asks who is a member.
              yield* team.fetch(invitePreviewPath, {
                ...anonymousJson({ code }),
                headers: jsonHeaders(team.linus.token),
              }),
            ]) {
              assert.strictEqual(response.status, 404, code);
              assert.strictEqual(response.headers.get("cache-control"), "no-store");
              bodies.add(yield* bodyText(response));
            }
          }
          // Revoking a dead link, or an id that is not a uuid, answers the same.
          for (const inviteId of [revoked.id, "not-a-uuid"]) {
            const revokeAgain = yield* team.fetch(workspaceInvitePath(team.workspaceId, inviteId), {
              method: "DELETE",
              headers: jsonHeaders(team.ada.token),
            });
            assert.strictEqual(revokeAgain.status, 404, inviteId);
            bodies.add(yield* bodyText(revokeAgain));
          }

          assert.deepStrictEqual(
            [...bodies],
            [JSON.stringify({ _tag: "InviteNotFound", message: inviteNotFound.message })],
          );
          yield* Schema.decodeUnknownEffect(InviteNotFound)(JSON.parse([...bodies][0] ?? ""));

          const newcomerList = yield* team.fetch(workspacesPath, {
            headers: bearer(newcomer.token),
          });
          assert.deepStrictEqual(
            (yield* expectJson(newcomerList, 200, WorkspaceList)).workspaces,
            [],
          );

          // A member of this workspace who accepts a dead link is told they are
          // in already: they are, so this tells them nothing new.
          for (const code of deadCodes) {
            const accepted = yield* expectJson(
              yield* team.fetch(acceptInvitePath, jsonRequest("POST", team.linus.token, { code })),
              200,
              AcceptedInvite,
            );
            assert.deepStrictEqual(accepted, {
              _tag: "AcceptedInvite",
              workspace: { _tag: "Workspace", id: team.workspaceId, name: "Team", role: "member" },
              alreadyMember: true,
            });
          }
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a body that is not JSON of the right shape, sent as application/json",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          for (const path of [invitePreviewPath, acceptInvitePath]) {
            for (const init of [
              {
                method: "POST",
                headers: { ...bearer(team.linus.token), "content-type": "text/plain" },
                body: JSON.stringify({ code: "abc" }),
              },
              jsonRequest("POST", team.linus.token, { code: "" }),
              jsonRequest("POST", team.linus.token, { code: "x".repeat(257) }),
              jsonRequest("POST", team.linus.token, { token: "abc" }),
            ]) {
              yield* expectJson(yield* team.fetch(path, init), 400, InvalidWorkspaceRequest);
            }
          }
          // Revoking needs the JSON content type too, as a cookie can sign it in.
          const created = yield* expectJson(
            yield* team.createInvite(team.ada, { role: "member" }),
            200,
            CreatedInvite,
          );
          const revoke = yield* team.fetch(workspaceInvitePath(team.workspaceId, created.id), {
            method: "DELETE",
            headers: { cookie: team.ada.cookie },
          });
          yield* expectJson(revoke, 400, InvalidWorkspaceRequest);
        }),
      ),
    timeout,
  );
});

describe("the invite code routes on a server without a database", () => {
  it.effect("answer 503: WorkspacesUnavailable for preview, SignInUnavailable for accept", () =>
    Effect.gen(function* () {
      const fetch = makeTestFetch(Auth.unavailable);
      const preview = yield* expectJson(
        yield* fetch(invitePreviewPath, anonymousJson({ code: "abc" })),
        503,
        WorkspacesUnavailable,
      );
      assert.strictEqual(preview.message, "Invites are not available on this server right now.");
      yield* expectJson(
        yield* fetch(acceptInvitePath, anonymousJson({ code: "abc" })),
        503,
        SignInUnavailable,
      );
    }),
  );
});

/** A signed-in `Auth` that never touches a database. */
const fakeSignedInAuth = Auth.of({
  signInAvailable: true,
  handleAuthRequest: Effect.succeed(HttpServerResponse.text("Better Auth")),
  currentUser: Effect.succeed({ id: "user-1", name: "Ada", email: "ada@example.com" }),
});

describe("paths and methods the invite code routes do not serve", () => {
  it.effect("answer 404, signed in or not", () =>
    Effect.gen(function* () {
      const unserved: ReadonlyArray<readonly [string, string]> = [
        ["GET", invitePreviewPath],
        ["POST", "/api/invites"],
        ["POST", "/api/invites/other"],
        ["DELETE", acceptInvitePath],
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
