import { assert, describe, it } from "@effect/vitest";
import {
  Database,
  findChannelAccess,
  findLinkedChannel,
  findWorkspaceMember,
  listConversationsOf,
  listKnownSlackPeopleByIds,
  listMessagesBefore,
  listSlackDmMerges,
  matchSlackPerson,
  NoChannelAccess,
  sendMessage,
  startConversation,
} from "@zeke/db";
import { AcceptedInvite, acceptInvitePath, CreatedInvite, slackEventsPath } from "@zeke/shared";
import { Effect } from "effect";
import { sweepPendingDmPromotions } from "../src/slack/slackDmPromotion.ts";
import type { SlackDmPromotionTarget } from "../src/slack/slackDmRules.ts";
import { signedEventRequest, slackEvents } from "./fakeSlack.ts";
import { connectWithDms, seedBasePeople } from "./slackDmTeam.ts";
import { connectWorkspace, type SlackTeam, withSlackTeam } from "./slackTestTeam.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { expectJson, jsonRequest, timeout } from "./testRoutes.ts";

const deliver = (team: SlackTeam, body: unknown) =>
  Effect.gen(function* () {
    const response = yield* team.fetchSlack(slackEventsPath, yield* signedEventRequest(body));
    assert.strictEqual(response.status, 200);
    return yield* team.takeQueued();
  });

describe("Slack DM promotion after a match (fake Slack)", () => {
  it.live(
    "paginates pending DM promotion recovery across workspaces past a persistent key collision",
    () =>
      withSlackTeam((teamA) =>
        Effect.scoped(
          withSlackTeam((teamB) =>
            Effect.gen(function* () {
              const [first, second] =
                teamA.workspaceId < teamB.workspaceId ? [teamA, teamB] : [teamB, teamA];

              // Workspace 1 (`first`): Linus already has a Zeke 1:1 with Grace, AND a synced Slack DM
              // with Slack-only U0000COL1 later matched to Grace -> people_key collision, kept
              // persistent because only an admin matched Grace, who has no DM sync.
              const firstTeamId = first.slack.teams.test.id;
              first.slack.addUser({
                id: first.slack.people.ada.id,
                teamId: firstTeamId,
                realName: "Ada Lovelace",
                email: first.ada.user.email,
              });
              first.slack.addUser({
                id: first.slack.people.linus.id,
                teamId: firstTeamId,
                realName: "Linus Torvalds",
                email: first.linus.user.email,
              });
              const firstLinusMember = yield* findWorkspaceMember({
                workspaceId: first.workspaceId,
                userId: first.linus.user.id,
              }).pipe(Effect.provideService(Database, first.database));
              const firstAdaMember = yield* findWorkspaceMember({
                workspaceId: first.workspaceId,
                userId: first.ada.user.id,
              }).pipe(Effect.provideService(Database, first.database));
              yield* startConversation(firstLinusMember, [first.grace.user.id]).pipe(
                Effect.provideService(Database, first.database),
              );
              yield* connectWorkspace(first, first.ada);
              first.slack.addUser({
                id: "U0000COL1",
                teamId: firstTeamId,
                realName: "Grace Clone",
              });
              first.slack.addChannel({
                id: "D11COLLIDE",
                teamId: firstTeamId,
                name: "D11COLLIDE",
                kind: "im",
                members: [first.slack.people.linus.id, "U0000COL1"],
                latestTs: `${Math.floor(Date.now() / 1000) - 15}.000100`,
              });
              yield* connectWithDms(first, first.linus, first.slack.people.linus);
              const firstSlackOnly = (yield* listConversationsOf(firstLinusMember).pipe(
                Effect.provideService(Database, first.database),
              )).find((c) => c.slackPeople.length === 1);
              assert.isDefined(firstSlackOnly);
              const colKnown = yield* listKnownSlackPeopleByIds(first.workspaceId, [
                "U0000COL1",
              ]).pipe(Effect.provideService(Database, first.database));
              const colPerson = colKnown.get("U0000COL1");
              assert.isDefined(colPerson);
              yield* matchSlackPerson(firstAdaMember, {
                personId: colPerson.id,
                choice: { kind: "member", userId: first.grace.user.id },
              }).pipe(Effect.provideService(Database, first.database));

              // Workspace 2 (`second`): clean Slack-only DM with U0000REC2 matched to Mary (no collision).
              const secondTeamId = second.slack.teams.test.id;
              seedBasePeople(second);
              const secondAdaMember = yield* findWorkspaceMember({
                workspaceId: second.workspaceId,
                userId: second.ada.user.id,
              }).pipe(Effect.provideService(Database, second.database));
              const secondLinusMember = yield* findWorkspaceMember({
                workspaceId: second.workspaceId,
                userId: second.linus.user.id,
              }).pipe(Effect.provideService(Database, second.database));
              yield* connectWorkspace(second, second.ada);
              second.slack.addUser({ id: "U0000REC2", teamId: secondTeamId, realName: "Mary Two" });
              second.slack.addChannel({
                id: "D12RECOVER",
                teamId: secondTeamId,
                name: "D12RECOVER",
                kind: "im",
                members: [second.slack.people.linus.id, "U0000REC2"],
                latestTs: `${Math.floor(Date.now() / 1000) - 15}.000100`,
              });
              yield* connectWithDms(second, second.linus, second.slack.people.linus);
              const recKnown = yield* listKnownSlackPeopleByIds(second.workspaceId, [
                "U0000REC2",
              ]).pipe(Effect.provideService(Database, second.database));
              const recPerson = recKnown.get("U0000REC2");
              assert.isDefined(recPerson);
              yield* matchSlackPerson(secondAdaMember, {
                personId: recPerson.id,
                choice: { kind: "member", userId: second.mary.user.id },
              }).pipe(Effect.provideService(Database, second.database));

              // Sweep with pageSize = 1: even though `first` stays permanently pending due to the
              // collision, workspace-ID pagination advances to `second` and schedules its recovery job.
              const recovered: Array<SlackDmPromotionTarget> = [];
              yield* sweepPendingDmPromotions({
                run: (query) => query.pipe(Effect.provideService(Database, first.database)),
                enqueuePromotion: (targets) => Effect.sync(() => void recovered.push(...targets)),
                onlyWorkspaceIds: [first.workspaceId, second.workspaceId],
                pageSize: 1,
              });
              assert.deepStrictEqual(
                recovered.map((target) => target.workspaceId),
                [first.workspaceId, second.workspaceId],
              );

              // Running the recovered job for `second` promotes Mary without another match event.
              second.dmPromotionsQueued.push({
                workspaceId: second.workspaceId,
                afterChannelId: null,
              });
              const stepResults = yield* second.takeDmPromotions();
              assert.strictEqual(stepResults[0]?.kind, "done");
              const secondConvs = yield* listConversationsOf(secondLinusMember).pipe(
                Effect.provideService(Database, second.database),
              );
              assert.isTrue(
                secondConvs.some((c) => c.people.some((p) => p.userId === second.mary.user.id)),
              );
              assert.isFalse(
                secondConvs.some((c) => c.slackPeople.some((sp) => sp.id === recPerson.id)),
              );

              // Running `first`'s job merges nothing: only an admin matched Grace.
              first.dmPromotionsQueued.push({
                workspaceId: first.workspaceId,
                afterChannelId: null,
              });
              yield* first.takeDmPromotions();
              const firstConvs = yield* listConversationsOf(firstLinusMember).pipe(
                Effect.provideService(Database, first.database),
              );
              assert.isTrue(firstConvs.some((c) => c.id === firstSlackOnly.id));
            }),
          ),
        ),
      ),
    timeout,
  );

  it.live(
    "merges a synced Slack-only DM into the Zeke DM once its teammate is matched, and retires the duplicate when the copy ends, telling whose list changed",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const db = <A, E>(query: Effect.Effect<A, E, Database>) =>
            query.pipe(Effect.provideService(Database, team.database));
          const teamId = team.slack.teams.test.id;
          const cora = yield* team.signIn("Cora");
          yield* team.add(cora, "member");
          seedBasePeople(team);
          // A teammate only in Slack so far (no email Zeke can match).
          team.slack.addUser({ id: "U0000COR1", teamId, realName: "Cora (Slack)" });
          yield* connectWorkspace(team, team.ada);
          const mergeTs = `${Math.floor(Date.now() / 1000) - 15}.000100`;
          team.slack.addChannel({
            id: "D20MERGE",
            teamId,
            name: "D20MERGE",
            kind: "im",
            members: [team.slack.people.linus.id, "U0000COR1"],
            latestTs: mergeTs,
          });
          team.slack.addMessage("D20MERGE", {
            ts: mergeTs,
            user: "U0000COR1",
            text: "Sent in Slack before the merge",
          });
          // Linus turns DM sync on: discovery links the DM into a new Slack-only conversation.
          yield* connectWithDms(team, team.linus, team.slack.people.linus);
          const linusMember = yield* db(
            findWorkspaceMember({ workspaceId: team.workspaceId, userId: team.linus.user.id }),
          );
          const slackOnly = (yield* db(listConversationsOf(linusMember))).find(
            (c) => c.slackPeople.length === 1,
          );
          assert.isDefined(slackOnly);

          // The teammate joins Zeke as Cora and they talk in Zeke first; then Slack matches her.
          const zekeDm = (yield* db(startConversation(linusMember, [cora.user.id]))).conversation;
          yield* db(
            sendMessage(yield* db(findChannelAccess(linusMember, zekeDm.id)), {
              clientMessageId: crypto.randomUUID(),
              text: "Hello in Zeke",
              reply: null,
            }),
          );
          team.recordedRooms.told.splice(0);
          team.historyQueued.splice(0);
          // Slack tells Zeke the teammate's email, Cora's verified one: she is matched. A
          // `user_change` match does not promote by itself, so the hourly sweep finds the pair.
          yield* deliver(
            team,
            slackEvents.userChange(teamId, {
              id: "U0000COR1",
              teamId,
              realName: "Cora (Slack)",
              email: cora.user.email,
            }),
          );
          team.dmPromotionsQueued.splice(0);
          yield* team.slackService.sweep;
          assert.deepStrictEqual(
            (yield* team.takeDmPromotions()).map((result) => result.kind),
            ["done"],
          );

          // The Slack DM syncs into the Zeke DM, with its history queued; the old conversation
          // stays, unlinked, until the copy is done.
          const linked = yield* db(findLinkedChannel({ teamId, slackChannelId: "D20MERGE" }));
          assert.strictEqual(linked?.channelId, zekeDm.id);
          assert.lengthOf(team.historyQueued, 1);
          const conversationsOfLinus = () =>
            db(listConversationsOf(linusMember)).pipe(Effect.map((list) => list.map((c) => c.id)));
          assert.includeMembers(yield* conversationsOfLinus(), [zekeDm.id, slackOnly.id]);
          assert.isTrue(
            team.recordedRooms.told.some(
              (entry) => entry.command.kind === "SlackChanged" && entry.command.linksChanged,
            ),
          );

          // The copy's end retires and deletes the duplicate at once, and Linus is told.
          team.recordedRooms.told.splice(0);
          yield* team.takeHistory();
          assert.deepStrictEqual(
            yield* db(listSlackDmMerges({ limit: 10, onlyWorkspaceIds: [team.workspaceId] })),
            [],
          );
          const zekeDmPage = yield* db(
            listMessagesBefore(yield* db(findChannelAccess(linusMember, zekeDm.id)), {
              before: undefined,
              limit: 20,
              by: "position",
            }),
          );
          assert.includeMembers(
            zekeDmPage.messages.map((m) => m.text),
            ["Hello in Zeke", "Sent in Slack before the merge"],
          );
          const after = yield* conversationsOfLinus();
          assert.include(after, zekeDm.id);
          assert.notInclude(after, slackOnly.id);
          assert.instanceOf(
            yield* Effect.flip(db(findChannelAccess(linusMember, slackOnly.id))),
            NoChannelAccess,
          );
          const refreshed = team.recordedRooms.told
            .map((entry) => entry.command)
            .find((command) => command.kind === "NotesRefreshed");
          assert.isDefined(refreshed);
          if (refreshed?.kind === "NotesRefreshed") {
            assert.include(refreshed.channelsChangedFor, team.linus.user.id);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "matches someone who accepts an invite to their Slack person by email at once, unless an admin said Not in Zeke",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const db = <A, E>(query: Effect.Effect<A, E, Database>) =>
            query.pipe(Effect.provideService(Database, team.database));
          const teamId = team.slack.teams.test.id;
          const bram = yield* team.signIn("Bram");
          seedBasePeople(team);
          team.slack.addUser({
            id: "U0000EVE1",
            teamId,
            realName: "Eve Slack",
            email: team.eve.user.email,
          });
          team.slack.addUser({
            id: "U0000BRM2",
            teamId,
            realName: "Bram Slack",
            email: bram.user.email,
          });
          yield* connectWorkspace(team, team.ada);
          const nowSec = Math.floor(Date.now() / 1000);
          team.slack.addChannel({
            id: "D21EVE",
            teamId,
            name: "D21EVE",
            kind: "im",
            members: [team.slack.people.linus.id, "U0000EVE1"],
            latestTs: `${nowSec - 15}.000100`,
          });
          team.slack.addChannel({
            id: "D21BRAM",
            teamId,
            name: "D21BRAM",
            kind: "im",
            members: [team.slack.people.linus.id, "U0000BRM2"],
            latestTs: `${nowSec - 20}.000100`,
          });
          yield* connectWithDms(team, team.linus, team.slack.people.linus);
          const linusMember = yield* db(
            findWorkspaceMember({ workspaceId: team.workspaceId, userId: team.linus.user.id }),
          );
          const adaMember = yield* db(
            findWorkspaceMember({ workspaceId: team.workspaceId, userId: team.ada.user.id }),
          );
          const known = yield* db(
            listKnownSlackPeopleByIds(team.workspaceId, ["U0000EVE1", "U0000BRM2"]),
          );
          const evePerson = known.get("U0000EVE1");
          const bramPerson = known.get("U0000BRM2");
          assert.isDefined(evePerson);
          assert.isDefined(bramPerson);
          // An admin says Bram's Slack person is not in Zeke before Bram joins.
          yield* db(
            matchSlackPerson(adaMember, { personId: bramPerson.id, choice: { kind: "notInZeke" } }),
          );

          const accept = (session: TestSession) =>
            Effect.gen(function* () {
              const created = yield* expectJson(
                yield* team.createInvite(team.ada, { role: "member" }),
                200,
                CreatedInvite,
              );
              const code = new URL(created.link).hash.slice(1);
              yield* expectJson(
                yield* team.fetchSlack(
                  acceptInvitePath,
                  jsonRequest("POST", session.token, { code }),
                ),
                200,
                AcceptedInvite,
              );
            });
          yield* accept(team.eve);
          yield* accept(bram);

          // No read of Slack's people ran: Eve is matched by email and her DM promoted already.
          const conversations = yield* db(listConversationsOf(linusMember));
          const withEve = conversations.find((c) =>
            c.people.some((p) => p.userId === team.eve.user.id),
          );
          assert.isDefined(withEve);
          assert.lengthOf(withEve.slackPeople, 0);
          // Bram stays Slack-only: the admin's "Not in Zeke" wins over his email.
          assert.isTrue(
            conversations.some((c) => c.slackPeople.some((sp) => sp.id === bramPerson.id)),
          );
          assert.isFalse(
            conversations.some((c) => c.people.some((p) => p.userId === bram.user.id)),
          );
        }),
      ),
    timeout,
  );
});
