import { assert, describe, it } from "@effect/vitest";
import {
  EmailInvitesDisabled,
  emailInviteTryLaterMessage,
  InvalidWorkspaceRequest,
  InviteList,
  localServerOrigin,
  SlackInvitesSent,
  SlackPeoplePage,
  SlackPersonNotFound,
  TooManyEmailInvites,
  WorkspaceActionNotAllowed,
  workspaceInvitesPath,
  WorkspaceNotFound,
  workspaceSlackInvitesPath,
  workspaceSlackPeoplePath,
} from "@zeke/shared";
import { Effect } from "effect";
import { authFromBetterAuth } from "../src/betterAuth.ts";
import { Email, EmailSendError } from "../src/email/Email.ts";
import { Invites } from "../src/Invites.ts";
import { connectWorkspace, slackChangedFor, withSlackTeam } from "./slackTestTeam.ts";
import { makeTestFetch } from "./testBetterAuth.ts";
import { bearer, expectJson, jsonRequest, timeout } from "./testRoutes.ts";

describe("Slack email invite routes", () => {
  it.live(
    "emails Slack roster people with mixed roles, handles alreadyMembers/noEmail/duplicateEmail/partial failures, broadcasts SlackChanged, and hides invite fields from regular members",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          team.slack.addUser({
            id: team.slack.people.ada.id,
            teamId: team.slack.teams.test.id,
            realName: "Ada Example",
            email: team.ada.user.email,
          });
          team.slack.addUser({
            id: "U0000SLK01",
            teamId: team.slack.teams.test.id,
            realName: "Eve Outside",
            email: "eve-slack@example.com",
          });
          team.slack.addUser({
            id: "U0000SLK02",
            teamId: team.slack.teams.test.id,
            realName: "Gus Slack Guest",
            email: "gus-slack@example.com",
            guest: "multi",
          });
          team.slack.addUser({
            id: "U0000SLK03",
            teamId: team.slack.teams.test.id,
            realName: "No Mail Person",
          });
          team.slack.addUser({
            id: "U0000SLK04",
            teamId: team.slack.teams.test.id,
            realName: "Fail Delivery",
            email: "fail-slack@example.com",
          });
          team.slack.addUser({
            id: "U0000SLK05",
            teamId: team.slack.teams.test.id,
            realName: "Ivy Invitee",
            email: "ivy-invitee@example.com",
            invitedUser: true,
          });
          team.slack.addUser({
            id: "U0000SLK06",
            teamId: team.slack.teams.test.id,
            realName: "Eve Second Account",
            email: "eve-slack@example.com",
          });
          yield* connectWorkspace(team, team.ada);

          const adminPage = yield* expectJson(
            yield* team.fetchSlack(`${workspaceSlackPeoplePath(team.workspaceId)}?tab=members`, {
              headers: bearer(team.grace.token),
            }),
            200,
            SlackPeoplePage,
          );
          const byName = new Map(adminPage.people.map((person) => [person.name, person]));
          const adaSlack = byName.get("Ada Example");
          const eveSlack = byName.get("Eve Outside");
          const eveSecondSlack = byName.get("Eve Second Account");
          const gusSlack = byName.get("Gus Slack Guest");
          const noMailSlack = byName.get("No Mail Person");
          const failSlack = byName.get("Fail Delivery");
          assert.isDefined(adaSlack);
          assert.isDefined(eveSlack);
          assert.isDefined(eveSecondSlack);
          assert.isDefined(gusSlack);
          assert.isDefined(noMailSlack);
          assert.isDefined(failSlack);
          // Admin sees hasEmail and emailInviteId (initially null), plus isGuest.
          assert.isTrue(eveSlack.hasEmail);
          assert.isNull(eveSlack.emailInviteId);
          assert.isFalse(eveSlack.isGuest);
          assert.isTrue(gusSlack.isGuest);
          assert.isTrue(gusSlack.hasEmail);
          assert.isFalse(noMailSlack.hasEmail);
          assert.isNull(noMailSlack.emailInviteId);

          // Privacy boundary: regular member sees isGuest, NEVER hasEmail or emailInviteId.
          const memberPage = yield* expectJson(
            yield* team.fetchSlack(`${workspaceSlackPeoplePath(team.workspaceId)}?tab=members`, {
              headers: bearer(team.linus.token),
            }),
            200,
            SlackPeoplePage,
          );
          assert.isAbove(memberPage.people.length, 0);
          for (const person of memberPage.people) {
            assert.isBoolean(person.isGuest);
            assert.isFalse("hasEmail" in person, "regular member must not receive hasEmail");
            assert.isFalse(
              "emailInviteId" in person,
              "regular member must not receive emailInviteId",
            );
          }

          // Simulate one transient PostHog failure in a mixed batch.
          team.fakeEmail.failNext.byRecipient.set(
            "fail-slack@example.com",
            new EmailSendError({ kind: "rate-limited" }),
          );
          const futureEnd = new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString();
          const changedBefore = slackChangedFor(team).length;
          const asksBeforeBatch = team.recordedRooms.emailInviteAsks.length;
          const sent = yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackInvitesPath(team.workspaceId),
              jsonRequest("POST", team.grace.token, {
                people: [
                  { slackPersonId: eveSlack.id, role: "member" },
                  { slackPersonId: eveSecondSlack.id, role: "member" },
                  {
                    slackPersonId: gusSlack.id,
                    role: "guest",
                    guestAccessEndsAt: futureEnd,
                  },
                  { slackPersonId: adaSlack.id, role: "member" },
                  { slackPersonId: noMailSlack.id, role: "member" },
                  { slackPersonId: failSlack.id, role: "member" },
                ],
              }),
            ),
            200,
            SlackInvitesSent,
          );

          assert.deepStrictEqual(
            sent.sent.map((invite) => ({
              email: invite.email,
              role: invite.role,
              forSlackPerson: invite.forSlackPerson,
            })),
            [
              { email: "eve-slack@example.com", role: "member", forSlackPerson: true },
              { email: "gus-slack@example.com", role: "guest", forSlackPerson: true },
            ],
          );
          assert.deepStrictEqual(sent.alreadyMembers, ["Ada Example"]);
          assert.deepStrictEqual(sent.noEmail, ["No Mail Person"]);
          assert.deepStrictEqual(sent.duplicateEmail, ["Eve Second Account"]);
          assert.deepStrictEqual(sent.failed, [
            {
              slackPersonId: failSlack.id,
              name: "Fail Delivery",
              message: emailInviteTryLaterMessage,
            },
          ]);
          // Workspace rate limit was asked ONLY for the 3 created emails (Eve, Gus, Fail), not the 6 requested people.
          assert.deepStrictEqual(team.recordedRooms.emailInviteAsks.slice(asksBeforeBatch), [
            { workspaceId: team.workspaceId, count: 3 },
          ]);
          // Failed row was revoked; only Eve and Gus remain live.
          assert.deepStrictEqual(sent.invites.map((invite) => invite.email ?? "").toSorted(), [
            "eve-slack@example.com",
            "gus-slack@example.com",
          ]);
          // SlackChanged was broadcast because sent.length > 0.
          assert.strictEqual(slackChangedFor(team).length, changedBefore + 1);
          // PostHog received sensitive: true emails with deterministic idempotency keys.
          const eveEmail = team.fakeEmail.sent.find((m) => m.to === "eve-slack@example.com");
          const gusEmail = team.fakeEmail.sent.find((m) => m.to === "gus-slack@example.com");
          assert.isDefined(eveEmail);
          assert.isDefined(gusEmail);
          assert.isTrue(eveEmail.sensitive);
          assert.include(gusEmail.text, "Guest access ends ");

          // Admin now sees emailInviteId on Eve & Gus, and null on Fail Delivery; member still sees neither field.
          const afterAdminPage = yield* expectJson(
            yield* team.fetchSlack(`${workspaceSlackPeoplePath(team.workspaceId)}?tab=members`, {
              headers: bearer(team.grace.token),
            }),
            200,
            SlackPeoplePage,
          );
          const afterByName = new Map(afterAdminPage.people.map((person) => [person.name, person]));
          const eveInvite = sent.sent.find((i) => i.email === "eve-slack@example.com");
          const gusInvite = sent.sent.find((i) => i.email === "gus-slack@example.com");
          assert.strictEqual(afterByName.get("Eve Outside")?.emailInviteId, eveInvite?.id);
          assert.strictEqual(afterByName.get("Gus Slack Guest")?.emailInviteId, gusInvite?.id);
          assert.isNull(afterByName.get("Fail Delivery")?.emailInviteId);

          const afterMemberPage = yield* expectJson(
            yield* team.fetchSlack(`${workspaceSlackPeoplePath(team.workspaceId)}?tab=members`, {
              headers: bearer(team.linus.token),
            }),
            200,
            SlackPeoplePage,
          );
          for (const person of afterMemberPage.people) {
            assert.isFalse("hasEmail" in person);
            assert.isFalse("emailInviteId" in person);
          }

          // When nothing is sent (all skipped: alreadyMembers + noEmail), SlackChanged is NOT broadcast and quota is NOT consumed.
          const changedBeforeEmpty = slackChangedFor(team).length;
          const asksBeforeEmpty = team.recordedRooms.emailInviteAsks.length;
          const noneSent = yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackInvitesPath(team.workspaceId),
              jsonRequest("POST", team.grace.token, {
                people: [
                  { slackPersonId: adaSlack.id, role: "member" },
                  { slackPersonId: noMailSlack.id, role: "member" },
                ],
              }),
            ),
            200,
            SlackInvitesSent,
          );
          assert.deepStrictEqual(noneSent.sent, []);
          assert.deepStrictEqual(noneSent.alreadyMembers, ["Ada Example"]);
          assert.deepStrictEqual(noneSent.noEmail, ["No Mail Person"]);
          assert.deepStrictEqual(noneSent.duplicateEmail, []);
          assert.strictEqual(slackChangedFor(team).length, changedBeforeEmpty);
          assert.strictEqual(team.recordedRooms.emailInviteAsks.length, asksBeforeEmpty);

          // Role enforcement, off-roster 404, validation 400, rate limit 429, EmailInvitesDisabled 409.
          yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackInvitesPath(team.workspaceId),
              jsonRequest("POST", team.grace.token, {
                people: [{ slackPersonId: eveSlack.id, role: "admin" }],
              }),
            ),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackInvitesPath(team.workspaceId),
              jsonRequest("POST", team.linus.token, {
                people: [{ slackPersonId: eveSlack.id, role: "member" }],
              }),
            ),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackInvitesPath(team.workspaceId),
              jsonRequest("POST", team.eve.token, {
                people: [{ slackPersonId: eveSlack.id, role: "member" }],
              }),
            ),
            404,
            WorkspaceNotFound,
          );

          // Unknown Slack person returns 404 without consuming workspace quota.
          const asksBeforeMissing = team.recordedRooms.emailInviteAsks.length;
          yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackInvitesPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                people: [{ slackPersonId: crypto.randomUUID(), role: "member" }],
              }),
            ),
            404,
            SlackPersonNotFound,
          );
          assert.strictEqual(team.recordedRooms.emailInviteAsks.length, asksBeforeMissing);

          // Past guest end date returns 400 without consuming workspace quota.
          const asksBeforeInvalidDate = team.recordedRooms.emailInviteAsks.length;
          yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackInvitesPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                people: [
                  {
                    slackPersonId: gusSlack.id,
                    role: "guest",
                    guestAccessEndsAt: new Date(Date.now() - 60_000).toISOString(),
                  },
                ],
              }),
            ),
            400,
            InvalidWorkspaceRequest,
          );
          assert.strictEqual(team.recordedRooms.emailInviteAsks.length, asksBeforeInvalidDate);

          // Workspace rate limit reached -> 429 and newly created invite row is revoked.
          const liveBeforeRateLimit = yield* expectJson(
            yield* team.fetchSlack(workspaceInvitesPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            InviteList,
          );
          team.recordedRooms.emailInviteAnswer.current = Effect.succeed(false);
          yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackInvitesPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                people: [{ slackPersonId: eveSlack.id, role: "member" }],
              }),
            ),
            429,
            TooManyEmailInvites,
          );
          const liveAfterRateLimit = yield* expectJson(
            yield* team.fetchSlack(workspaceInvitesPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            InviteList,
          );
          assert.deepStrictEqual(
            liveAfterRateLimit.invites.map((invite) => invite.id),
            liveBeforeRateLimit.invites.map((invite) => invite.id),
          );

          // Email.disabled -> 409 EmailInvitesDisabled.
          const disabledFetch = makeTestFetch(authFromBetterAuth(team.betterAuth), {
            workspaces: team.workspaces,
            invites: Invites.fromDatabase(team.database, localServerOrigin, Email.disabled),
            rooms: team.rooms,
          });
          yield* expectJson(
            yield* disabledFetch(
              workspaceSlackInvitesPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                people: [{ slackPersonId: eveSlack.id, role: "member" }],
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
