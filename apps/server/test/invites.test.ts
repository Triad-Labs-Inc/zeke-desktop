import { assert, describe, it } from "@effect/vitest";
import { expireWorkspaceInvitesForTests } from "@zeke/db/testing";
import {
  AcceptedInvite,
  acceptInvitePath,
  CreatedInvite,
  EmailInvitesDisabled,
  EmailInviteSendFailed,
  EmailInvitesSent,
  emailInviteTryLaterMessage,
  InvalidWorkspaceRequest,
  InviteList,
  InviteNotFound,
  InvitePreview,
  InviteResent,
  invitePreviewPath,
  NotSignedIn,
  SignInUnavailable,
  TooManyEmailInvites,
  Workspace,
  WorkspaceActionNotAllowed,
  WorkspaceList,
  workspaceEmailInvitesPath,
  workspaceInvitePath,
  workspaceInviteRegeneratePath,
  workspaceInviteResendPath,
  workspaceInvitesPath,
  WorkspaceNotFound,
  workspacesPath,
  WorkspacesUnavailable,
  localServerOrigin,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import { Auth } from "../src/Auth.ts";
import { authFromBetterAuth } from "../src/betterAuth.ts";
import { Email, EmailSendError } from "../src/email/Email.ts";
import { Invites, inviteNotFound } from "../src/Invites.ts";
import { fakeSignedInAuth, makeTestFetch } from "./testBetterAuth.ts";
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

describe("regenerating an invite link", () => {
  it.live(
    "swaps a live link for a fresh one in one call, answering it like creating does",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const regenerate = (token: string, inviteId: string) =>
            team.fetch(workspaceInviteRegeneratePath(team.workspaceId, inviteId), {
              method: "POST",
              headers: jsonHeaders(token),
            });
          const old = yield* expectJson(
            yield* team.createInvite(team.grace, { role: "member" }),
            200,
            CreatedInvite,
          );

          // Members cannot; the JSON header is required.
          yield* expectJson(
            yield* regenerate(team.linus.token, old.id),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* team.fetch(workspaceInviteRegeneratePath(team.workspaceId, old.id), {
              method: "POST",
              headers: bearer(team.grace.token),
            }),
            400,
            InvalidWorkspaceRequest,
          );

          const fresh = yield* expectJson(
            yield* regenerate(team.grace.token, old.id),
            200,
            CreatedInvite,
          );
          assert.notStrictEqual(fresh.id, old.id);
          assert.strictEqual(fresh.role, "member");
          assert.notStrictEqual(codeOf(fresh.link), codeOf(old.link));
          const listed = yield* expectJson(
            yield* team.fetch(workspaceInvitesPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            InviteList,
          );
          assert.deepStrictEqual(
            listed.invites.map((invite) => invite.id),
            [fresh.id],
          );
          yield* expectJson(
            yield* team.fetch(invitePreviewPath, anonymousJson({ code: codeOf(old.link) })),
            404,
            InviteNotFound,
          );

          // The old link is gone; an admin cannot regenerate the owner's admin link.
          yield* expectJson(yield* regenerate(team.grace.token, old.id), 404, InviteNotFound);
          const adminLink = yield* expectJson(
            yield* team.createInvite(team.ada, { role: "admin" }),
            200,
            CreatedInvite,
          );
          yield* expectJson(
            yield* regenerate(team.grace.token, adminLink.id),
            403,
            WorkspaceActionNotAllowed,
          );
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
            workspace: {
              _tag: "Workspace",
              id: team.workspaceId,
              name: "Team",
              role: "member",
              linkPreviews: true,
              messageRetention: "forever",
              publicDocLinksEnabled: true,
              iconVersion: null,
            },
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
              workspace: {
                _tag: "Workspace",
                id: team.workspaceId,
                name: "Team",
                role: "member",
                linkPreviews: true,
                messageRetention: "forever",
                publicDocLinksEnabled: true,
                iconVersion: null,
              },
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

/** Extracts the invite code from the link in a rendered email's text body. */
const emailCodeOf = (text: string) => {
  const match = /http:\/\/localhost:1337\/invite#([A-Za-z0-9_-]+)/.exec(text);
  assert.isNotNull(match, `expected invite link in email text: ${text}`);
  return match[1] ?? "";
};

describe("email invites and manual resend", () => {
  it.live(
    "sends single-use email invites, skips active members, deduplicates, and lets any Google account join once",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const initial = yield* expectJson(
            yield* team.fetch(workspaceInvitesPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            InviteList,
          );
          assert.isTrue(initial.emailEnabled);

          const sent = yield* expectJson(
            yield* team.fetch(
              workspaceEmailInvitesPath(team.workspaceId),
              jsonRequest("POST", team.grace.token, {
                emails: [
                  team.linus.user.email.toUpperCase(),
                  "Alice@Example.com",
                  "alice@example.com",
                  "bob@example.com",
                ],
                role: "member",
              }),
            ),
            200,
            EmailInvitesSent,
          );

          assert.deepStrictEqual(sent.alreadyMembers, [team.linus.user.email.toLowerCase()]);
          assert.deepStrictEqual(sent.failed, []);
          assert.deepStrictEqual(
            sent.sent.map((invite) => invite.email),
            ["alice@example.com", "bob@example.com"],
          );
          assert.strictEqual(sent.invites.length, 2);
          assert.strictEqual(team.fakeEmail.sent.length, 2);

          const aliceEmail = team.fakeEmail.sent.find((m) => m.to === "alice@example.com");
          const aliceInvite = sent.sent.find((i) => i.email === "alice@example.com");
          assert.isDefined(aliceEmail);
          assert.isDefined(aliceInvite);
          assert.strictEqual(aliceEmail.templateKey, "workspace-invite");
          assert.isTrue(aliceEmail.sensitive);
          assert.strictEqual(aliceEmail.idempotencyKey, `workspace-invite-${aliceInvite.id}`);
          assert.include(aliceEmail.text, "Grace invited you to join Team on Zeke as a member.");

          // A person with a completely different Google email can accept Alice's link, and it works once.
          const aliceCode = emailCodeOf(aliceEmail.text);
          const joiner1 = yield* team.signIn("DifferentEmail");
          const joiner2 = yield* team.signIn("SecondTry");
          const joined = yield* expectJson(
            yield* team.fetch(
              acceptInvitePath,
              jsonRequest("POST", joiner1.token, { code: aliceCode }),
            ),
            200,
            AcceptedInvite,
          );
          assert.isFalse(joined.alreadyMember);
          assert.strictEqual(joined.workspace.role, "member");
          yield* expectJson(
            yield* team.fetch(
              acceptInvitePath,
              jsonRequest("POST", joiner2.token, { code: aliceCode }),
            ),
            404,
            InviteNotFound,
          );

          // Guest invite includes end date; admin invite is owner-only; member/stranger refused.
          const futureEnd = new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString();
          const guestSent = yield* expectJson(
            yield* team.fetch(
              workspaceEmailInvitesPath(team.workspaceId),
              jsonRequest("POST", team.grace.token, {
                emails: ["guest-one@example.com"],
                role: "guest",
                guestAccessEndsAt: futureEnd,
              }),
            ),
            200,
            EmailInvitesSent,
          );
          assert.strictEqual(guestSent.sent.length, 1);
          const guestMsg = team.fakeEmail.sent.find((m) => m.to === "guest-one@example.com");
          assert.isDefined(guestMsg);
          assert.include(guestMsg.text, "Guest access ends ");

          yield* expectJson(
            yield* team.fetch(
              workspaceEmailInvitesPath(team.workspaceId),
              jsonRequest("POST", team.grace.token, {
                emails: ["admin-candidate@example.com"],
                role: "admin",
              }),
            ),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* team.fetch(
              workspaceEmailInvitesPath(team.workspaceId),
              jsonRequest("POST", team.linus.token, {
                emails: ["someone@example.com"],
                role: "member",
              }),
            ),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* team.fetch(
              workspaceEmailInvitesPath(team.workspaceId),
              jsonRequest("POST", team.eve.token, { emails: ["bad"], role: "owner" }),
            ),
            404,
            WorkspaceNotFound,
          );

          // Validation errors answer 400.
          for (const bad of [
            { emails: [], role: "member" },
            { emails: ["not-an-email"], role: "member" },
            {
              emails: Array.from({ length: 51 }, (_, i) => `u${i}@example.com`),
              role: "member",
            },
            { emails: ["a@example.com"], role: "owner" },
            { emails: ["a@example.com"], role: "member", guestAccessEndsAt: futureEnd },
            {
              emails: ["a@example.com"],
              role: "guest",
              guestAccessEndsAt: new Date(Date.now() - 60_000).toISOString(),
            },
          ]) {
            yield* expectJson(
              yield* team.fetch(
                workspaceEmailInvitesPath(team.workspaceId),
                jsonRequest("POST", team.ada.token, bad),
              ),
              400,
              InvalidWorkspaceRequest,
            );
          }
        }),
      ),
    timeout,
  );

  it.live(
    "cleans up failed email invite rows so no phantom live invites remain when PostHog fails",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          team.fakeEmail.failNext.byRecipient.set(
            "fail@example.com",
            new EmailSendError({ kind: "rate-limited" }),
          );
          const partial = yield* expectJson(
            yield* team.fetch(
              workspaceEmailInvitesPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                emails: ["ok@example.com", "fail@example.com"],
                role: "member",
              }),
            ),
            200,
            EmailInvitesSent,
          );
          assert.deepStrictEqual(
            partial.sent.map((i) => i.email),
            ["ok@example.com"],
          );
          assert.deepStrictEqual(partial.failed, [
            { email: "fail@example.com", message: emailInviteTryLaterMessage },
          ]);
          // Only ok@example.com remains live; fail@example.com was revoked.
          assert.deepStrictEqual(
            partial.invites.map((i) => i.email),
            ["ok@example.com"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "manually resends a live email invite with a fresh link and idempotency key, revoking the old link",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const sent = yield* expectJson(
            yield* team.fetch(
              workspaceEmailInvitesPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                emails: ["resend-me@example.com"],
                role: "admin",
              }),
            ),
            200,
            EmailInvitesSent,
          );
          const [firstInvite] = sent.sent;
          const [firstEmail] = team.fakeEmail.sent;
          assert.isDefined(firstInvite);
          assert.isDefined(firstEmail);
          const firstCode = emailCodeOf(firstEmail.text);

          // Admin cannot resend an admin email invite; member cannot resend any; missing JSON header is 400.
          yield* expectJson(
            yield* team.fetch(workspaceInviteResendPath(team.workspaceId, firstInvite.id), {
              method: "POST",
              headers: jsonHeaders(team.grace.token),
            }),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* team.fetch(workspaceInviteResendPath(team.workspaceId, firstInvite.id), {
              method: "POST",
              headers: jsonHeaders(team.linus.token),
            }),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* team.fetch(workspaceInviteResendPath(team.workspaceId, firstInvite.id), {
              method: "POST",
              headers: bearer(team.ada.token),
            }),
            400,
            InvalidWorkspaceRequest,
          );

          // Owner resends: old link stops working, new link has new ID and idempotency key.
          const resent = yield* expectJson(
            yield* team.fetch(workspaceInviteResendPath(team.workspaceId, firstInvite.id), {
              method: "POST",
              headers: jsonHeaders(team.ada.token),
            }),
            200,
            InviteResent,
          );
          assert.notStrictEqual(resent.invite.id, firstInvite.id);
          assert.strictEqual(resent.invite.email, "resend-me@example.com");
          assert.deepStrictEqual(
            resent.invites.map((i) => i.id),
            [resent.invite.id],
          );
          assert.strictEqual(team.fakeEmail.sent.length, 2);
          const secondEmail = team.fakeEmail.sent[1];
          assert.isDefined(secondEmail);
          assert.strictEqual(secondEmail.idempotencyKey, `workspace-invite-${resent.invite.id}`);
          assert.notStrictEqual(secondEmail.idempotencyKey, firstEmail.idempotencyKey);

          const secondCode = emailCodeOf(secondEmail.text);
          const newcomer = yield* team.signIn("ResendJoiner");
          yield* expectJson(
            yield* team.fetch(
              acceptInvitePath,
              jsonRequest("POST", newcomer.token, { code: firstCode }),
            ),
            404,
            InviteNotFound,
          );
          const accepted = yield* expectJson(
            yield* team.fetch(
              acceptInvitePath,
              jsonRequest("POST", newcomer.token, { code: secondCode }),
            ),
            200,
            AcceptedInvite,
          );
          assert.strictEqual(accepted.workspace.role, "admin");

          // If PostHog fails during resend, no phantom live invite remains and 409 EmailInviteSendFailed is returned.
          const secondBatch = yield* expectJson(
            yield* team.fetch(
              workspaceEmailInvitesPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                emails: ["flaky@example.com"],
                role: "member",
              }),
            ),
            200,
            EmailInvitesSent,
          );
          const [flakyInvite] = secondBatch.sent;
          assert.isDefined(flakyInvite);
          team.fakeEmail.failNext.all = new EmailSendError({ kind: "unavailable" });
          const failedResend = yield* expectJson(
            yield* team.fetch(workspaceInviteResendPath(team.workspaceId, flakyInvite.id), {
              method: "POST",
              headers: jsonHeaders(team.ada.token),
            }),
            409,
            EmailInviteSendFailed,
          );
          assert.strictEqual(failedResend.message, emailInviteTryLaterMessage);
          const afterFailed = yield* expectJson(
            yield* team.fetch(workspaceInvitesPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            InviteList,
          );
          assert.deepStrictEqual(afterFailed.invites, []);
        }),
      ),
    timeout,
  );

  it.live(
    "enforces per-workspace rate limit and reports emailEnabled: false / 409 when email is disabled",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          // A past guest end date returns 400 without consuming workspace email invite quota.
          const asksBefore = team.recordedRooms.emailInviteAsks.length;
          yield* expectJson(
            yield* team.fetch(
              workspaceEmailInvitesPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                emails: ["past-guest@example.com"],
                role: "guest",
                guestAccessEndsAt: new Date(Date.now() - 60_000).toISOString(),
              }),
            ),
            400,
            InvalidWorkspaceRequest,
          );
          assert.strictEqual(team.recordedRooms.emailInviteAsks.length, asksBefore);

          // Simulate workspace rate limit reached in the room.
          team.recordedRooms.emailInviteAnswer.current = Effect.succeed(false);
          const limited = yield* expectJson(
            yield* team.fetch(
              workspaceEmailInvitesPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                emails: ["rate-limited@example.com"],
                role: "member",
              }),
            ),
            429,
            TooManyEmailInvites,
          );
          assert.strictEqual(limited.message, emailInviteTryLaterMessage);
          assert.strictEqual(team.fakeEmail.sent.length, 0);

          // Server with Email.disabled reports emailEnabled: false and refuses email sends with 409.
          const disabledFetch = makeTestFetch(authFromBetterAuth(team.betterAuth), {
            workspaces: team.workspaces,
            invites: Invites.fromDatabase(team.database, localServerOrigin, Email.disabled),
            rooms: team.rooms,
          });
          const list = yield* expectJson(
            yield* disabledFetch(workspaceInvitesPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            InviteList,
          );
          assert.isFalse(list.emailEnabled);
          yield* expectJson(
            yield* disabledFetch(
              workspaceEmailInvitesPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                emails: ["disabled@example.com"],
                role: "member",
              }),
            ),
            409,
            EmailInvitesDisabled,
          );
        }),
      ),
    timeout,
  );
});
