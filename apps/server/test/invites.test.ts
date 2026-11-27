import { assert, describe, it } from "@effect/vitest";
import { Database } from "@zeke/db";
import {
  addWorkspaceMemberForTests,
  deleteWorkspacesOfUserForTests,
  expireWorkspaceInvitesForTests,
} from "@zeke/db/testing";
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
  type WorkspaceRole,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import { Auth } from "../src/Auth.ts";
import type { BetterAuthServer } from "../src/betterAuth.ts";
import { inviteNotFound } from "../src/Invites.ts";
import { localBaseUrl } from "../src/publicOrigin.ts";
import {
  createSignedInUser,
  deleteUser,
  makeSignInServer,
  makeTestFetch,
  type TestSession,
} from "./testBetterAuth.ts";

/**
 * The invite routes against the real local Postgres, with real Better Auth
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

/** A request with a JSON body and no session, as the invite page sends it. */
const anonymousJson = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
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

/** The code from a link the server made: everything after `#`. */
const codeOf = (link: string) => new URL(link).hash.slice(1);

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

/** Ada's workspace, made through the routes, with Grace as admin and Linus as member. */
const makeTeam = Effect.gen(function* () {
  const { betterAuth, database, fetch } = yield* makeSignInServer;
  const ada = yield* createSignedInUser(betterAuth, "Ada");
  const grace = yield* createSignedInUser(betterAuth, "Grace");
  const linus = yield* createSignedInUser(betterAuth, "Linus");
  const created = yield* fetch(workspacesPath, jsonRequest("POST", ada.token, { name: "Team" }));
  const workspace = yield* expectJson(created, 200, Workspace);
  const onDatabase = <A, E>(effect: Effect.Effect<A, E, Database>) =>
    effect.pipe(Effect.provideService(Database, database), Effect.scoped);
  const add = (session: TestSession, role: WorkspaceRole) =>
    onDatabase(
      addWorkspaceMemberForTests({ workspaceId: workspace.id, userId: session.user.id, role }),
    );
  yield* add(grace, "admin");
  yield* add(linus, "member");
  const createInvite = (session: TestSession, body: unknown) =>
    fetch(workspaceInvitesPath(workspace.id), jsonRequest("POST", session.token, body));
  return {
    betterAuth,
    database,
    fetch,
    onDatabase,
    workspaceId: workspace.id,
    ada,
    grace,
    linus,
    createInvite,
    sessions: [ada, grace, linus],
  };
});

describe("creating and listing invite links", () => {
  it.live(
    "gives the whole link once, with the code in the fragment, and lists the link without it",
    () =>
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const created = yield* expectJson(
          yield* team.createInvite(team.grace, { role: "member" }),
          200,
          CreatedInvite,
        );
        assert.match(created.link, /^http:\/\/localhost:1337\/invite#[A-Za-z0-9_-]{43}$/);
        assert.strictEqual(new URL(created.link).origin, localBaseUrl);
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

        // Bad bodies, a past end date and an end date on a member link are 400.
        for (const body of [
          { role: "owner" },
          {},
          { role: "member", guestAccessEndsAt: new Date(Date.now() + 60_000).toISOString() },
          { role: "guest", guestAccessEndsAt: new Date(Date.now() - 60_000).toISOString() },
        ]) {
          yield* expectJson(yield* team.createInvite(team.ada, body), 400, InvalidWorkspaceRequest);
        }

        // A stranger gets 404 even with an invalid body.
        const eve = yield* createSignedInUser(team.betterAuth, "Eve");
        yield* expectJson(yield* team.createInvite(eve, { role: "owner" }), 404, WorkspaceNotFound);

        yield* cleanUp(team.betterAuth, team.database, [...team.sessions, eve]);
      }),
    timeout,
  );
});

describe("previewing and accepting an invite", () => {
  it.live(
    "previews without sign-in, joins, and answers alreadyMember the second time",
    () =>
      Effect.gen(function* () {
        const team = yield* makeTeam;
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

        const mary = yield* createSignedInUser(team.betterAuth, "Mary");
        const accept = () =>
          team.fetch(acceptInvitePath, jsonRequest("POST", mary.token, { code }));
        const joined = yield* expectJson(yield* accept(), 200, AcceptedInvite);
        assert.deepStrictEqual(joined, {
          _tag: "AcceptedInvite",
          workspace: { _tag: "Workspace", id: team.workspaceId, name: "Team", role: "member" },
          alreadyMember: false,
        });
        const again = yield* expectJson(yield* accept(), 200, AcceptedInvite);
        assert.isTrue(again.alreadyMember);

        const list = yield* team.fetch(workspacesPath, { headers: bearer(mary.token) });
        assert.deepStrictEqual((yield* expectJson(list, 200, WorkspaceList)).workspaces, [
          joined.workspace,
        ]);

        // Accepting needs a session; previewing does not.
        yield* expectJson(
          yield* team.fetch(acceptInvitePath, anonymousJson({ code })),
          401,
          NotSignedIn,
        );

        yield* cleanUp(team.betterAuth, team.database, [...team.sessions, mary]);
      }),
    timeout,
  );

  it.live(
    "answers an unknown, malformed, revoked, used-up or expired code with one identical 404",
    () =>
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const mary = yield* createSignedInUser(team.betterAuth, "Mary");
        const newLink = (role: "member" | "guest") =>
          Effect.gen(function* () {
            const response = yield* team.createInvite(team.ada, { role });
            return yield* expectJson(response, 200, CreatedInvite);
          });

        const revoked = yield* newLink("member");
        const revokedResponse = yield* team.fetch(
          workspaceInvitePath(team.workspaceId, revoked.id),
          { method: "DELETE", headers: jsonHeaders(team.grace.token) },
        );
        assert.deepStrictEqual((yield* expectJson(revokedResponse, 200, InviteList)).invites, []);

        const usedUp = yield* newLink("guest");
        const eve = yield* createSignedInUser(team.betterAuth, "Eve");
        yield* expectJson(
          yield* team.fetch(
            acceptInvitePath,
            jsonRequest("POST", eve.token, { code: codeOf(usedUp.link) }),
          ),
          200,
          AcceptedInvite,
        );

        const expired = yield* newLink("member");
        yield* team.onDatabase(expireWorkspaceInvitesForTests(team.workspaceId));

        const codes = [
          "an-unknown-code",
          "<script>alert(1)</script>",
          "x".repeat(256),
          codeOf(revoked.link),
          codeOf(usedUp.link),
          codeOf(expired.link),
        ];
        const bodies = new Set<string>();
        for (const code of codes) {
          for (const response of [
            yield* team.fetch(invitePreviewPath, anonymousJson({ code })),
            yield* team.fetch(acceptInvitePath, jsonRequest("POST", mary.token, { code })),
            // Even a member of the workspace gets the same answer.
            yield* team.fetch(acceptInvitePath, jsonRequest("POST", team.linus.token, { code })),
          ]) {
            assert.strictEqual(response.status, 404, code);
            assert.strictEqual(response.headers.get("cache-control"), "no-store");
            bodies.add(yield* bodyText(response));
          }
        }
        // Revoking a dead link answers the same.
        const revokeAgain = yield* team.fetch(workspaceInvitePath(team.workspaceId, revoked.id), {
          method: "DELETE",
          headers: jsonHeaders(team.ada.token),
        });
        assert.strictEqual(revokeAgain.status, 404);
        bodies.add(yield* bodyText(revokeAgain));

        assert.deepStrictEqual(
          [...bodies],
          [JSON.stringify({ _tag: "InviteNotFound", message: inviteNotFound.message })],
        );
        yield* Schema.decodeUnknownEffect(InviteNotFound)(JSON.parse([...bodies][0] ?? ""));

        const maryList = yield* team.fetch(workspacesPath, { headers: bearer(mary.token) });
        assert.deepStrictEqual((yield* expectJson(maryList, 200, WorkspaceList)).workspaces, []);

        yield* cleanUp(team.betterAuth, team.database, [...team.sessions, mary, eve]);
      }),
    timeout,
  );

  it.live(
    "refuses a body that is not JSON of the right shape, sent as application/json",
    () =>
      Effect.gen(function* () {
        const team = yield* makeTeam;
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

        yield* cleanUp(team.betterAuth, team.database, team.sessions);
      }),
    timeout,
  );
});

describe("the invite code routes on a server without a database", () => {
  it.effect("answer 503: WorkspacesUnavailable for preview, SignInUnavailable for accept", () =>
    Effect.gen(function* () {
      const fetch = makeTestFetch(Auth.unavailable);
      yield* expectJson(
        yield* fetch(invitePreviewPath, anonymousJson({ code: "abc" })),
        503,
        WorkspacesUnavailable,
      );
      yield* expectJson(
        yield* fetch(acceptInvitePath, anonymousJson({ code: "abc" })),
        503,
        SignInUnavailable,
      );
    }),
  );
});
