import { assert, describe, it } from "@effect/vitest";
import {
  Database,
  findChannelAccess,
  findWorkspaceMember,
  listMessagesBefore,
  markChannelRead,
  sendMessage,
  startConversation,
} from "@zeke/db";
import { makeSlackReadMarksDueForTests } from "@zeke/db/testing";
import {
  ChannelList,
  channelMessagesPath,
  MessageSent,
  SlackConnectFinished,
  SlackConnectStarted,
  SlackDmLinkUpdated,
  slackDmReadScopes,
  slackDmWriteScopes,
  slackEventsPath,
  workspaceChannelsPath,
  workspaceSlackConnectPath,
  workspaceSlackDmResumePath,
  workspaceSlackDmStopPath,
  workspaceSlackDmsPath,
  workspaceSlackDmsStartPath,
  workspaceSlackDmsStopPath,
} from "@zeke/shared";
import { Effect } from "effect";
import { type HistorySettings } from "../src/slack/slackHistory.ts";
import { slackSignatureOf } from "../src/slack/slackSignature.ts";
import { fakeGrantedScopes, fakeSlackApp, fakeSlackSetUp } from "./fakeSlack.ts";
import {
  callback,
  connectWorkspace,
  finish,
  pageCode,
  type SlackTeam,
  withSlackTeam,
} from "./slackTestTeam.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { bearer, bodyText, expectJson, jsonRequest, timeout } from "./testRoutes.ts";

const dmAllScopes = `${fakeGrantedScopes},${slackDmReadScopes.join(",")},${slackDmWriteScopes.join(",")}`;

const connectWithDms = (
  team: SlackTeam,
  session: TestSession,
  person: { readonly id: string; readonly teamId: string },
) =>
  Effect.gen(function* () {
    const started = yield* expectJson(
      yield* team.fetchSlack(
        workspaceSlackConnectPath(team.workspaceId),
        jsonRequest("POST", session.token, {
          purpose: "own",
          desktopBuild: "development",
          dms: true,
        }),
      ),
      200,
      SlackConnectStarted,
    );
    const url = new URL(started.authorizeUrl);
    const state = url.searchParams.get("state") ?? "";
    const redirectUri = url.searchParams.get("redirect_uri") ?? "";
    const oauthCode = team.slack.approve(person, redirectUri, dmAllScopes);
    const callbackResponse = yield* callback(team, { code: oauthCode, state });
    const { code: finishCode } = pageCode(yield* bodyText(callbackResponse));
    yield* expectJson(yield* finish(team, session, finishCode), 200, SlackConnectFinished);
  });

const sendSignedSlackEvent = (team: SlackTeam, payload: unknown) =>
  Effect.gen(function* () {
    const body = new TextEncoder().encode(JSON.stringify(payload));
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = yield* slackSignatureOf(fakeSlackApp.signingSecret, timestamp, body);
    const response = yield* team.fetchSlack(slackEventsPath, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": signature,
      },
      body,
    });
    assert.strictEqual(response.status, 200);
  });

const seedBasePeople = (team: SlackTeam) => {
  const teamId = team.slack.teams.test.id;
  team.slack.addUser({
    id: team.slack.people.ada.id,
    teamId,
    realName: "Ada Lovelace",
    email: team.ada.user.email,
  });
  team.slack.addUser({
    id: team.slack.people.grace.id,
    teamId,
    realName: "Grace Hopper",
    email: team.grace.user.email,
  });
  team.slack.addUser({
    id: team.slack.people.linus.id,
    teamId,
    realName: "Linus Torvalds",
    email: team.linus.user.email,
  });
};

const listWireConversations = (team: SlackTeam, token: string) =>
  Effect.gen(function* () {
    const list = yield* expectJson(
      yield* team.fetchSlack(workspaceChannelsPath(team.workspaceId), {
        method: "GET",
        headers: bearer(token),
      }),
      200,
      ChannelList,
    );
    return list;
  });

describe("Per-DM Slack sync stop/resume and both-or-neither outbound", () => {
  it.live(
    "stops and resumes a single synced DM without affecting other DMs, keeps history, blocks re-link on webhook/discovery, and skips read marks",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            seedBasePeople(team);
            team.slack.addUser({
              id: "U70SAM01",
              teamId,
              realName: "Sam External",
              email: "sam@example.test",
            });
            team.slack.addChannel({
              id: "D70LINSAM",
              teamId,
              name: "dm-linus-sam",
              kind: "im",
              members: [team.slack.people.linus.id, "U70SAM01"],
              latestTs: "1700000100.000100",
            });
            team.slack.addChannel({
              id: "D70LINADA",
              teamId,
              name: "dm-linus-ada",
              kind: "im",
              members: [team.slack.people.linus.id, team.slack.people.ada.id],
              latestTs: "1700000100.000100",
            });

            yield* connectWorkspace(team, team.ada);
            yield* team.slackService.sweep;
            yield* connectWithDms(team, team.linus, team.slack.people.linus);

            const before = yield* listWireConversations(team, team.linus.token);
            const samDm = before.conversations.find((c) =>
              c.slackPeople?.some((p) => p.name === "Sam External"),
            );
            const adaDm = before.conversations.find(
              (c) => !c.isNotes && c.people.some((p) => p.userId === team.ada.user.id),
            );
            assert.isDefined(samDm);
            assert.isDefined(adaDm);
            assert.strictEqual(samDm.slack?.outbound, true);
            assert.strictEqual(samDm.slack?.canStop, true);
            assert.isUndefined(samDm.slackStopped);

            // Deliver one inbound Slack message before stopping so we verify history stays.
            yield* sendSignedSlackEvent(team, {
              type: "event_callback",
              team_id: teamId,
              event_id: "EvStopBefore01",
              event_time: 1_700_000_200,
              authorizations: [{ user_id: team.slack.people.linus.id, is_bot: false }],
              event: {
                type: "message",
                channel: "D70LINSAM",
                channel_type: "im",
                user: "U70SAM01",
                text: "Kept history from Sam",
                ts: "1700000200.000100",
              },
            });
            yield* team.takeQueued();

            // Stop syncing just Sam's DM.
            const stopped = yield* expectJson(
              yield* team.fetchSlack(
                workspaceSlackDmStopPath(team.workspaceId, samDm.id),
                jsonRequest("POST", team.linus.token, {}),
              ),
              200,
              SlackDmLinkUpdated,
            );
            assert.strictEqual(stopped.changed, true);

            // Stopping again is an idempotent no-op.
            const stoppedAgain = yield* expectJson(
              yield* team.fetchSlack(
                workspaceSlackDmStopPath(team.workspaceId, samDm.id),
                jsonRequest("POST", team.linus.token, {}),
              ),
              200,
              SlackDmLinkUpdated,
            );
            assert.strictEqual(stoppedAgain.changed, false);

            // Wire state: Sam's DM is unlinked with `slackStopped: true`, while Ada's DM stays synced.
            const afterStop = yield* listWireConversations(team, team.linus.token);
            const samAfterStop = afterStop.conversations.find((c) => c.id === samDm.id);
            const adaAfterStop = afterStop.conversations.find((c) => c.id === adaDm.id);
            assert.isUndefined(samAfterStop?.slack);
            assert.strictEqual(samAfterStop?.slackStopped, true);
            assert.isDefined(adaAfterStop?.slack);
            assert.strictEqual(adaAfterStop?.slack?.canStop, true);

            // History is still in Zeke.
            const linusMember = yield* findWorkspaceMember({
              workspaceId: team.workspaceId,
              userId: team.linus.user.id,
            }).pipe(Effect.provideService(Database, team.database));
            const samAccess = yield* findChannelAccess(linusMember, samDm.id).pipe(
              Effect.provideService(Database, team.database),
            );
            const page = yield* listMessagesBefore(samAccess, {
              before: undefined,
              limit: 20,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isTrue(page.messages.some((m) => m.text === "Kept history from Sam"));

            // Live Slack webhook on the stopped DM does NOT re-link or deliver into Zeke.
            yield* sendSignedSlackEvent(team, {
              type: "event_callback",
              team_id: teamId,
              event_id: "EvStopBlocked01",
              event_time: 1_700_000_300,
              authorizations: [{ user_id: team.slack.people.linus.id, is_bot: false }],
              event: {
                type: "message",
                channel: "D70LINSAM",
                channel_type: "im",
                user: "U70SAM01",
                text: "Should not re-link stopped DM",
                ts: "1700000300.000100",
              },
            });
            yield* team.takeQueued();

            const pageAfterWebhook = yield* listMessagesBefore(samAccess, {
              before: undefined,
              limit: 20,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isFalse(
              pageAfterWebhook.messages.some((m) => m.text === "Should not re-link stopped DM"),
            );

            // Sending a message and marking read in the stopped DM make zero Slack calls.
            const writesBefore = team.slack.written.length;
            const sentWhileStopped = yield* expectJson(
              yield* team.fetchSlack(
                channelMessagesPath(team.workspaceId, samDm.id),
                jsonRequest("POST", team.linus.token, {
                  clientMessageId: crypto.randomUUID(),
                  text: "Private note after stopping sync",
                }),
              ),
              200,
              MessageSent,
            );
            assert.isUndefined(sentWhileStopped.message.onlyInZeke);
            yield* markChannelRead(samAccess, sentWhileStopped.message.sequence).pipe(
              Effect.provideService(Database, team.database),
            );
            yield* makeSlackReadMarksDueForTests(team.workspaceId).pipe(
              Effect.provideService(Database, team.database),
            );
            yield* team.slackService.sweep;
            assert.strictEqual(team.slack.written.length, writesBefore);

            // Resume syncing Sam's DM.
            const resumed = yield* expectJson(
              yield* team.fetchSlack(
                workspaceSlackDmResumePath(team.workspaceId, samDm.id),
                jsonRequest("POST", team.linus.token, {}),
              ),
              200,
              SlackDmLinkUpdated,
            );
            assert.strictEqual(resumed.changed, true);

            const afterResume = yield* listWireConversations(team, team.linus.token);
            const samAfterResume = afterResume.conversations.find((c) => c.id === samDm.id);
            assert.strictEqual(samAfterResume?.slack?.outbound, true);
            assert.strictEqual(samAfterResume?.slack?.canStop, true);
            assert.isUndefined(samAfterResume?.slackStopped);

            // Outbound posting works again after resuming.
            const sentAfterResume = yield* sendMessage(samAccess, {
              clientMessageId: crypto.randomUUID(),
              text: "Back in Slack after resume",
              reply: null,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isDefined(sentAfterResume.slackJobId);
            yield* team.slackService.sendToSlack([sentAfterResume.slackJobId]);
            yield* team.takeOutbound();
            assert.strictEqual(team.slack.written.at(-1)?.form["channel"], "D70LINSAM");
          }),
        fakeSlackSetUp,
      ),
    timeout,
  );

  it.live(
    "applies both-or-neither outbound on a shared all-Zeke DM and handles one-sided stop/resume, non-participant 404, named-channel no-op, and workspace policy",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            seedBasePeople(team);
            team.slack.addChannel({
              id: "D71LINADA",
              teamId,
              name: "dm-linus-ada",
              kind: "im",
              members: [team.slack.people.linus.id, team.slack.people.ada.id],
              latestTs: "1700000100.000100",
            });

            yield* connectWorkspace(team, team.ada);
            yield* team.slackService.sweep;

            const linusMember = yield* findWorkspaceMember({
              workspaceId: team.workspaceId,
              userId: team.linus.user.id,
            }).pipe(Effect.provideService(Database, team.database));
            const adaMember = yield* findWorkspaceMember({
              workspaceId: team.workspaceId,
              userId: team.ada.user.id,
            }).pipe(Effect.provideService(Database, team.database));

            // Pre-existing all-Zeke DM between Linus and Ada (neither is pending_slack_dm).
            const dm = yield* startConversation(linusMember, [team.ada.user.id]).pipe(
              Effect.provideService(Database, team.database),
            );
            const linusAccess = yield* findChannelAccess(linusMember, dm.conversation.id).pipe(
              Effect.provideService(Database, team.database),
            );
            const adaAccess = yield* findChannelAccess(adaMember, dm.conversation.id).pipe(
              Effect.provideService(Database, team.database),
            );

            // 1. Only Linus turns on DM sync -> inbound works, outbound is suppressed (`outbound: false`).
            yield* connectWithDms(team, team.linus, team.slack.people.linus);

            const linusListOneSided = yield* listWireConversations(team, team.linus.token);
            const adaListOneSided = yield* listWireConversations(team, team.ada.token);
            const dmAsLinus1 = linusListOneSided.conversations.find(
              (c) => c.id === dm.conversation.id,
            );
            const dmAsAda1 = adaListOneSided.conversations.find((c) => c.id === dm.conversation.id);
            assert.strictEqual(dmAsLinus1?.slack?.outbound, false);
            assert.strictEqual(dmAsLinus1?.slack?.canStop, true);
            assert.strictEqual(dmAsAda1?.slack?.outbound, false);
            assert.isUndefined(dmAsAda1?.slack?.canStop);

            // Inbound Slack message still arrives in Zeke!
            yield* sendSignedSlackEvent(team, {
              type: "event_callback",
              team_id: teamId,
              event_id: "EvOneSidedInbound01",
              event_time: 1_700_000_250,
              authorizations: [{ user_id: team.slack.people.linus.id, is_bot: false }],
              event: {
                type: "message",
                channel: "D71LINADA",
                channel_type: "im",
                user: team.slack.people.ada.id,
                text: "Inbound from Slack while one-sided",
                ts: "1700000250.000100",
              },
            });
            yield* team.takeQueued();
            const pageAfterInbound = yield* listMessagesBefore(adaAccess, {
              before: undefined,
              limit: 20,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isTrue(
              pageAfterInbound.messages.some(
                (m) => m.text === "Inbound from Slack while one-sided",
              ),
            );

            // 2. Ada also turns on DM sync -> `outbound: true` for both, both can mirror to Slack.
            yield* connectWithDms(team, team.ada, team.slack.people.ada);

            const dmAsLinus2 = (yield* listWireConversations(
              team,
              team.linus.token,
            )).conversations.find((c) => c.id === dm.conversation.id);
            const dmAsAda2 = (yield* listWireConversations(
              team,
              team.ada.token,
            )).conversations.find((c) => c.id === dm.conversation.id);
            assert.strictEqual(dmAsLinus2?.slack?.outbound, true);
            assert.strictEqual(dmAsLinus2?.slack?.canStop, true);
            assert.strictEqual(dmAsAda2?.slack?.outbound, true);
            assert.strictEqual(dmAsAda2?.slack?.canStop, true);

            const bothSent = yield* sendMessage(linusAccess, {
              clientMessageId: crypto.randomUUID(),
              text: "Mirrors because both sync",
              reply: null,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isDefined(bothSent.slackJobId);
            yield* team.slackService.sendToSlack([bothSent.slackJobId]);
            yield* team.takeOutbound();

            // Queue a second outbound job for Linus, then Linus stops syncing THIS DM before delivery.
            const queuedBeforeStop = yield* sendMessage(linusAccess, {
              clientMessageId: crypto.randomUUID(),
              text: "Queued right before per-DM stop",
              reply: null,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isDefined(queuedBeforeStop.slackJobId);

            // 3. Linus stops just this DM -> link stays active for Ada, outbound drops to false,
            //    queued job refuses Linus's token, neither mirrors outbound.
            const linusStopped = yield* expectJson(
              yield* team.fetchSlack(
                workspaceSlackDmStopPath(team.workspaceId, dm.conversation.id),
                jsonRequest("POST", team.linus.token, {}),
              ),
              200,
              SlackDmLinkUpdated,
            );
            assert.strictEqual(linusStopped.changed, true);

            const writesBeforeDrain = team.slack.written.length;
            yield* team.slackService.sendToSlack([queuedBeforeStop.slackJobId]);
            yield* team.takeOutbound();
            assert.strictEqual(team.slack.written.length, writesBeforeDrain);

            const dmAsLinus3 = (yield* listWireConversations(
              team,
              team.linus.token,
            )).conversations.find((c) => c.id === dm.conversation.id);
            const dmAsAda3 = (yield* listWireConversations(
              team,
              team.ada.token,
            )).conversations.find((c) => c.id === dm.conversation.id);
            assert.strictEqual(dmAsLinus3?.slack?.outbound, false);
            assert.isUndefined(dmAsLinus3?.slack?.canStop);
            assert.strictEqual(dmAsLinus3?.slackStopped, true);
            assert.strictEqual(dmAsAda3?.slack?.outbound, false);
            assert.strictEqual(dmAsAda3?.slack?.canStop, true);
            assert.isUndefined(dmAsAda3?.slackStopped);

            const adaQuiet = yield* sendMessage(adaAccess, {
              clientMessageId: crypto.randomUUID(),
              text: "Ada stays in Zeke while Linus stopped this DM",
              reply: null,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isUndefined(adaQuiet.slackJobId);
            assert.isFalse(adaQuiet.message.onlyInZeke);

            // 4. Non-participant (Grace) gets 404 on both stop and resume.
            const graceStop = yield* team.fetchSlack(
              workspaceSlackDmStopPath(team.workspaceId, dm.conversation.id),
              jsonRequest("POST", team.grace.token, {}),
            );
            assert.strictEqual(graceStop.status, 404);
            const graceResume = yield* team.fetchSlack(
              workspaceSlackDmResumePath(team.workspaceId, dm.conversation.id),
              jsonRequest("POST", team.grace.token, {}),
            );
            assert.strictEqual(graceResume.status, 404);

            // 5. Named channel (general) is a safe no-op.
            const general = linusListOneSided.channels.find((c) => c.isGeneral);
            assert.isDefined(general);
            const generalStop = yield* expectJson(
              yield* team.fetchSlack(
                workspaceSlackDmStopPath(team.workspaceId, general.id),
                jsonRequest("POST", team.linus.token, {}),
              ),
              200,
              SlackDmLinkUpdated,
            );
            assert.strictEqual(generalStop.changed, false);

            // 6. Linus resumes this DM -> outbound returns to true and `slackStopped` clears.
            const linusResumed = yield* expectJson(
              yield* team.fetchSlack(
                workspaceSlackDmResumePath(team.workspaceId, dm.conversation.id),
                jsonRequest("POST", team.linus.token, {}),
              ),
              200,
              SlackDmLinkUpdated,
            );
            assert.strictEqual(linusResumed.changed, true);

            const dmAsLinus4 = (yield* listWireConversations(
              team,
              team.linus.token,
            )).conversations.find((c) => c.id === dm.conversation.id);
            assert.strictEqual(dmAsLinus4?.slack?.outbound, true);
            assert.strictEqual(dmAsLinus4?.slack?.canStop, true);
            assert.isUndefined(dmAsLinus4?.slackStopped);

            // 7. Stopping global DM sync clears per-DM stopped rows so restarting starts clean.
            yield* expectJson(
              yield* team.fetchSlack(
                workspaceSlackDmStopPath(team.workspaceId, dm.conversation.id),
                jsonRequest("POST", team.linus.token, {}),
              ),
              200,
              SlackDmLinkUpdated,
            );
            const globalStop = yield* team.fetchSlack(
              workspaceSlackDmsStopPath(team.workspaceId),
              jsonRequest("POST", team.linus.token, { removeCopies: false }),
            );
            assert.strictEqual(globalStop.status, 200);
            const globalStart = yield* team.fetchSlack(
              workspaceSlackDmsStartPath(team.workspaceId),
              jsonRequest("POST", team.linus.token, {}),
            );
            assert.strictEqual(globalStart.status, 200);
            const dmAfterGlobalRestart = (yield* listWireConversations(
              team,
              team.linus.token,
            )).conversations.find((c) => c.id === dm.conversation.id);
            assert.strictEqual(dmAfterGlobalRestart?.slack?.outbound, true);
            assert.strictEqual(dmAfterGlobalRestart?.slack?.canStop, true);
            assert.isUndefined(dmAfterGlobalRestart?.slackStopped);

            // 8. Disabling workspace allowDmSync refuses resume with 403.
            const disabledWorkspaceDms = yield* team.fetchSlack(
              workspaceSlackDmsPath(team.workspaceId),
              jsonRequest("PUT", team.ada.token, { allowed: false }),
            );
            assert.strictEqual(disabledWorkspaceDms.status, 200);
            const resumeWhileDisabled = yield* team.fetchSlack(
              workspaceSlackDmResumePath(team.workspaceId, dm.conversation.id),
              jsonRequest("POST", team.linus.token, {}),
            );
            assert.strictEqual(resumeWhileDisabled.status, 403);
          }),
        fakeSlackSetUp,
      ),
    timeout,
  );

  it.live(
    "suppresses queued DM outbound when the co-participant stops before delivery, skips queued read marks on per-DM stop, and never uses a stopped user's token during live unseen DM discovery",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            seedBasePeople(team);
            team.slack.addChannel({
              id: "D72SHARED",
              teamId,
              name: "dm-linus-ada",
              kind: "im",
              members: [team.slack.people.linus.id, team.slack.people.ada.id],
              latestTs: "1700000100.000100",
            });

            yield* connectWorkspace(team, team.ada);
            yield* team.slackService.sweep;

            const linusMember = yield* findWorkspaceMember({
              workspaceId: team.workspaceId,
              userId: team.linus.user.id,
            }).pipe(Effect.provideService(Database, team.database));
            const adaMember = yield* findWorkspaceMember({
              workspaceId: team.workspaceId,
              userId: team.ada.user.id,
            }).pipe(Effect.provideService(Database, team.database));

            const dm = yield* startConversation(linusMember, [team.ada.user.id]).pipe(
              Effect.provideService(Database, team.database),
            );
            yield* connectWithDms(team, team.linus, team.slack.people.linus);
            yield* connectWithDms(team, team.ada, team.slack.people.ada);

            const linusAccess = yield* findChannelAccess(linusMember, dm.conversation.id).pipe(
              Effect.provideService(Database, team.database),
            );
            const adaAccess = yield* findChannelAccess(adaMember, dm.conversation.id).pipe(
              Effect.provideService(Database, team.database),
            );

            // 1. Linus queues a post while both sync, then ADA (co-participant) stops this DM before delivery.
            const queuedForBoth = yield* sendMessage(linusAccess, {
              clientMessageId: crypto.randomUUID(),
              text: "Queued before Ada stopped",
              reply: null,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isDefined(queuedForBoth.slackJobId);

            // Also queue a read mark for Ada while active, then Ada stops before sweep drains it.
            yield* markChannelRead(adaAccess, queuedForBoth.message.sequence).pipe(
              Effect.provideService(Database, team.database),
            );

            yield* expectJson(
              yield* team.fetchSlack(
                workspaceSlackDmStopPath(team.workspaceId, dm.conversation.id),
                jsonRequest("POST", team.ada.token, {}),
              ),
              200,
              SlackDmLinkUpdated,
            );

            const writesBeforeDrain = team.slack.written.length;
            yield* team.slackService.sendToSlack([queuedForBoth.slackJobId]);
            yield* team.takeOutbound();
            yield* makeSlackReadMarksDueForTests(team.workspaceId).pipe(
              Effect.provideService(Database, team.database),
            );
            yield* team.slackService.sweep;
            assert.strictEqual(team.slack.written.length, writesBeforeDrain);

            // 2. Linus also stops so D72SHARED is unlinked, then Ada resumes? No: test live
            //    unseen discovery when Linus stopped a DM that Ada never stopped: create an
            //    unlinked DM where Linus stopped it and Ada didn't!
            yield* expectJson(
              yield* team.fetchSlack(
                workspaceSlackDmStopPath(team.workspaceId, dm.conversation.id),
                jsonRequest("POST", team.linus.token, {}),
              ),
              200,
              SlackDmLinkUpdated,
            );

            // Both Linus and Ada stopped D72SHARED -> live webhook must NOT call either user's token.
            const callersBeforeEvent = team.slack.callers.length;
            yield* sendSignedSlackEvent(team, {
              type: "event_callback",
              team_id: teamId,
              event_id: "EvBothStopped01",
              event_time: 1_700_000_500,
              authorizations: [{ user_id: team.slack.people.linus.id, is_bot: false }],
              event: {
                type: "message",
                channel: "D72SHARED",
                channel_type: "im",
                user: team.slack.people.ada.id,
                text: "Neither should fetch this stopped DM",
                ts: "1700000500.000100",
              },
            });
            yield* team.takeQueued();
            assert.strictEqual(team.slack.callers.length, callersBeforeEvent);

            // 3. If Linus stopped a DM that Ada did NOT stop (e.g., Ada was not yet syncing when
            //    Linus stopped, then Ada turns on DM sync and a live unseen event arrives with
            //    Linus first in candidates): Linus's token is NEVER used, and Ada discovers it!
            team.slack.addUser({
              id: "U72CO01",
              teamId,
              realName: "Jordan External",
              email: "jordan@example.test",
            });
            team.slack.addChannel({
              id: "G72MIXED",
              teamId,
              name: "mpdm-linus--ada--jordan",
              kind: "mpim",
              members: [team.slack.people.linus.id, team.slack.people.ada.id, "U72CO01"],
              latestTs: "1700000550.000100",
            });
            // Turn Ada's global DM sync off first so only Linus discovers & stops G72MIXED, then Ada turns back on.
            const adaOff = yield* team.fetchSlack(
              workspaceSlackDmsStopPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { removeCopies: false }),
            );
            assert.strictEqual(adaOff.status, 200);
            // Linus discovers G72MIXED via live event, then stops it so it unlinks with Linus `stopped`.
            yield* sendSignedSlackEvent(team, {
              type: "event_callback",
              team_id: teamId,
              event_id: "EvG72Init01",
              event_time: 1_700_000_550,
              authorizations: [{ user_id: team.slack.people.linus.id, is_bot: false }],
              event: {
                type: "message",
                channel: "G72MIXED",
                channel_type: "mpim",
                user: "U72CO01",
                text: "Initial mpim message",
                ts: "1700000550.000100",
              },
            });
            yield* team.takeQueued();
            const mpimConvo = (yield* listWireConversations(
              team,
              team.linus.token,
            )).conversations.find((c) => c.slackPeople?.some((p) => p.name === "Jordan External"));
            assert.isDefined(mpimConvo);
            yield* expectJson(
              yield* team.fetchSlack(
                workspaceSlackDmStopPath(team.workspaceId, mpimConvo.id),
                jsonRequest("POST", team.linus.token, {}),
              ),
              200,
              SlackDmLinkUpdated,
            );

            // Re-enable Ada's global DM sync (without rediscovering G72MIXED yet? Discovery runs immediately,
            // so test discoverUnseenDm directly via `team.slackService.discoverUnseenDm` after stopping!).
            // Actually, re-enabling Ada's DM sync runs discovery which links G72MIXED for Ada while keeping Linus stopped!
            const callersBeforeUnseen = team.slack.callers.length;
            const adaBackOn = yield* team.fetchSlack(
              workspaceSlackDmsStartPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {}),
            );
            assert.strictEqual(adaBackOn.status, 200);
            const callersForAdaDiscovery = team.slack.callers.slice(callersBeforeUnseen);
            assert.isFalse(
              callersForAdaDiscovery.some((c) => c.userId === team.slack.people.linus.id),
            );
            const linusViewAfterAda = (yield* listWireConversations(
              team,
              team.linus.token,
            )).conversations.find((c) => c.id === mpimConvo.id);
            const adaViewAfterAda = (yield* listWireConversations(
              team,
              team.ada.token,
            )).conversations.find((c) => c.id === mpimConvo.id);
            assert.strictEqual(linusViewAfterAda?.slackStopped, true);
            assert.isUndefined(linusViewAfterAda?.slack?.canStop);
            assert.strictEqual(adaViewAfterAda?.slack?.canStop, true);
          }),
        fakeSlackSetUp,
      ),
    timeout,
  );

  it.live(
    "resuming a DM stopped mid-history-copy queues both the unfinished initial copy and the catch-up copy without skipping older messages",
    () => {
      const base = Math.floor(Date.now() / 1000) - 30 * 86_400;
      const at = (n: number) => `${base + n}.000100`;
      const smallHistory: HistorySettings = {
        pageSize: 2,
        repliesPageSize: 2,
        repliesCallsPerStep: 2,
        permalinksPerStep: 10,
        reactorsReadPerStep: 20,
        authorsReadPerStep: 50,
        publicCheckSeconds: 0,
        boundaryWaitSeconds: 15 * 60,
        pickupPerRun: 20,
      };
      return withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            seedBasePeople(team);
            team.slack.addUser({
              id: "U73SAM01",
              teamId,
              realName: "Sam History",
              email: "sam-history@example.test",
            });
            team.slack.addChannel({
              id: "D73HIST",
              teamId,
              name: "dm-linus-sam-hist",
              kind: "im",
              members: [team.slack.people.linus.id, "U73SAM01"],
            });
            for (const n of [1, 2, 3, 4, 5, 6]) {
              team.slack.addMessage("D73HIST", {
                type: "message",
                user: "U73SAM01",
                text: `history ${n}`,
                ts: at(n),
              });
            }

            yield* connectWorkspace(team, team.ada);
            yield* team.slackService.sweep;
            yield* connectWithDms(team, team.linus, team.slack.people.linus);

            const dm = (yield* listWireConversations(team, team.linus.token)).conversations.find(
              (c) => c.slackPeople?.some((p) => p.name === "Sam History"),
            );
            assert.isDefined(dm);
            const [initialCopyId = ""] = team.historyQueued;
            assert.notStrictEqual(initialCopyId, "");

            // Run just ONE page (2 messages) of the initial 6-message copy, leaving 4 older messages undone.
            assert.deepStrictEqual(yield* team.takeHistory(1), [{ kind: "next" }]);

            // Stop syncing this DM while the initial copy is mid-flight.
            const stopped = yield* expectJson(
              yield* team.fetchSlack(
                workspaceSlackDmStopPath(team.workspaceId, dm.id),
                jsonRequest("POST", team.linus.token, {}),
              ),
              200,
              SlackDmLinkUpdated,
            );
            assert.strictEqual(stopped.changed, true);

            // Drain any stale queued step for the stopped copy; it ends without writing more.
            yield* team.takeHistory();

            // A new message arrives in Slack while the DM is stopped.
            team.slack.addMessage("D73HIST", {
              type: "message",
              user: "U73SAM01",
              text: "missed seven",
              ts: at(7),
            });

            // Resume syncing: server queues BOTH the interrupted initial copy and the catch-up copy.
            const resumed = yield* expectJson(
              yield* team.fetchSlack(
                workspaceSlackDmResumePath(team.workspaceId, dm.id),
                jsonRequest("POST", team.linus.token, {}),
              ),
              200,
              SlackDmLinkUpdated,
            );
            assert.strictEqual(resumed.changed, true);
            assert.strictEqual(team.historyQueued.length, 2);
            assert.include(team.historyQueued, initialCopyId);

            // Run all queued history steps and verify EVERY older and newer message landed in Zeke.
            yield* team.takeHistory();
            const linusMember = yield* findWorkspaceMember({
              workspaceId: team.workspaceId,
              userId: team.linus.user.id,
            }).pipe(Effect.provideService(Database, team.database));
            const dmAccess = yield* findChannelAccess(linusMember, dm.id).pipe(
              Effect.provideService(Database, team.database),
            );
            const page = yield* listMessagesBefore(dmAccess, {
              before: undefined,
              limit: 20,
            }).pipe(Effect.provideService(Database, team.database));
            const texts = page.messages.filter((m) => m.event === null).map((m) => m.text);
            assert.deepStrictEqual(texts, [
              "history 1",
              "history 2",
              "history 3",
              "history 4",
              "history 5",
              "history 6",
              "missed seven",
            ]);
          }),
        fakeSlackSetUp,
        { history: smallHistory },
      );
    },
    timeout,
  );
});
