import { assert, describe, it } from "@effect/vitest";
import {
  Database,
  deleteMessage,
  editMessage,
  findChannelAccess,
  findWorkspaceMember,
  listConversationsOf,
  listMessagesBefore,
  markChannelRead,
  removeWorkspaceMember,
  retrySlackJobs,
  sendMessage,
  setReaction,
  startConversation,
} from "@zeke/db";
import { makeSlackJobsDueForTests, makeSlackReadMarksDueForTests } from "@zeke/db/testing";
import {
  ChannelList,
  channelMessagesPath,
  MessagePage,
  MessageSent,
  SlackConnectFinished,
  SlackConnectStarted,
  SlackReadsChecked,
  slackDmReadScopes,
  slackDmWriteScopes,
  slackEventsPath,
  workspaceChannelsPath,
  workspaceSlackAccountDisconnectPath,
  workspaceSlackAccountReadsPath,
  workspaceSlackConnectPath,
  workspaceSlackDmsStartPath,
  workspaceSlackDmsStopPath,
} from "@zeke/shared";
import { messageSlackFileDownloadPath } from "@zeke/shared/slackFiles";
import { Effect } from "effect";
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

const connectWorkspaceWithBot = (team: SlackTeam, session: TestSession) =>
  Effect.gen(function* () {
    const started = yield* expectJson(
      yield* team.fetchSlack(
        workspaceSlackConnectPath(team.workspaceId),
        jsonRequest("POST", session.token, {
          purpose: "workspace",
          desktopBuild: "development",
        }),
      ),
      200,
      SlackConnectStarted,
    );
    const url = new URL(started.authorizeUrl);
    const state = url.searchParams.get("state") ?? "";
    const redirectUri = url.searchParams.get("redirect_uri") ?? "";
    const code = team.slack.approve(team.slack.people.ada, redirectUri, undefined, {});
    const page = yield* callback(team, { code, state });
    const { code: finishCode } = pageCode(yield* bodyText(page));
    yield* expectJson(yield* finish(team, session, finishCode), 200, SlackConnectFinished);
  });

const connectWithDms = (
  team: SlackTeam,
  session: TestSession,
  person: { readonly id: string; readonly teamId: string },
  grantedScopes = dmAllScopes,
) =>
  Effect.gen(function* () {
    const startResponse = yield* team.fetchSlack(
      workspaceSlackConnectPath(team.workspaceId),
      jsonRequest("POST", session.token, {
        purpose: "own",
        desktopBuild: "development",
        dms: true,
      }),
    );
    const started = yield* expectJson(startResponse, 200, SlackConnectStarted);
    const url = new URL(started.authorizeUrl);
    const state = url.searchParams.get("state") ?? "";
    const redirectUri = url.searchParams.get("redirect_uri") ?? "";
    const oauthCode = team.slack.approve(person, redirectUri, grantedScopes);
    const callbackResponse = yield* callback(team, { code: oauthCode, state });
    const { code: finishCode } = pageCode(yield* bodyText(callbackResponse));
    const finishResponse = yield* finish(team, session, finishCode);
    yield* expectJson(finishResponse, 200, SlackConnectFinished);
  });

const postSignedSlackEvent = (team: SlackTeam, payload: unknown) =>
  Effect.gen(function* () {
    const body = new TextEncoder().encode(JSON.stringify(payload));
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = yield* slackSignatureOf(fakeSlackApp.signingSecret, timestamp, body);
    return yield* team.fetchSlack(slackEventsPath, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": signature,
      },
      body,
    });
  });

const sendSignedSlackEvent = (team: SlackTeam, payload: unknown) =>
  postSignedSlackEvent(team, payload).pipe(
    Effect.tap((response) =>
      Effect.sync(() => {
        assert.strictEqual(response.status, 200);
      }),
    ),
    Effect.asVoid,
  );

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

describe("Slack DM live inbound, unseen discovery, outbound & read marks", () => {
  it.live(
    "delivers live DM events without using the bot and skips rediscovery on duplicate deliveries",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            seedBasePeople(team);
            team.slack.addChannel({
              id: "D10ADALIN",
              teamId,
              name: "dm-ada-linus",
              kind: "im",
              members: [team.slack.people.ada.id, team.slack.people.linus.id],
              latestTs: "1700000100.000100",
            });

            yield* connectWorkspaceWithBot(team, team.ada);
            yield* team.slackService.sweep;
            yield* connectWithDms(team, team.linus, team.slack.people.linus);

            const linusMember = yield* findWorkspaceMember({
              workspaceId: team.workspaceId,
              userId: team.linus.user.id,
            }).pipe(Effect.provideService(Database, team.database));
            const convos = yield* listConversationsOf(linusMember).pipe(
              Effect.provideService(Database, team.database),
            );
            const adaLinusDm = convos.find(
              (c) => !c.isNotes && c.people.some((p) => p.userId === team.ada.user.id),
            );
            assert.isDefined(adaLinusDm);

            const callsBeforeLive = team.slack.callers.length;
            const payload = {
              type: "event_callback",
              team_id: teamId,
              event_id: "EvDmLive01",
              event_time: 1_700_000_200,
              authorizations: [{ user_id: team.slack.people.linus.id, is_bot: false }],
              event: {
                type: "message",
                channel: "D10ADALIN",
                channel_type: "im",
                user: team.slack.people.ada.id,
                text: "Live DM ping from Ada",
                ts: "1700000200.000100",
              },
            };
            yield* sendSignedSlackEvent(team, payload);
            yield* team.takeQueued();

            const linusAccess = yield* findChannelAccess(linusMember, adaLinusDm.id).pipe(
              Effect.provideService(Database, team.database),
            );
            const page = yield* listMessagesBefore(linusAccess, {
              before: undefined,
              limit: 20,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isTrue(page.messages.some((m) => m.text === "Live DM ping from Ada"));

            // Duplicate delivery of an already-settled event must not invoke conversations.info.
            const infoCountBeforeDup = team.slack.callers.filter(
              (c) => c.method === "conversations.info",
            ).length;
            yield* sendSignedSlackEvent(team, payload);
            const infoCountAfterDup = team.slack.callers.filter(
              (c) => c.method === "conversations.info",
            ).length;
            assert.strictEqual(infoCountAfterDup, infoCountBeforeDup);

            // The bot must never be called for DM reads.
            const botCalls = team.slack.callers
              .slice(callsBeforeLive)
              .filter((c) => c.userId === "U0000BOT01");
            assert.deepStrictEqual(botCalls, []);
          }),
        { ...fakeSlackSetUp, botOn: true },
      ),
    timeout,
  );

  it.live(
    "discovers unseen external mpims on demand, resolves check_file_info files, and negatively caches bot DMs",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            const partnerTeamId = team.slack.teams.partner.id;
            const extUserId = "U99DANA001";
            const appUserId = "U99BOTAPP1";
            seedBasePeople(team);
            team.slack.addUser({
              id: extUserId,
              teamId: partnerTeamId,
              realName: "Dana Okafor",
              displayName: "Dana Okafor",
            });
            team.slack.addUser({
              id: appUserId,
              teamId,
              realName: "Build Notifier",
              isBot: true,
              appId: "A99BUILD01",
            });
            team.slack.addChannel({
              id: "D10ADALIN",
              teamId,
              name: "dm-ada-linus",
              kind: "im",
              members: [team.slack.people.ada.id, team.slack.people.linus.id],
              latestTs: "1700000100.000100",
            });

            yield* connectWorkspaceWithBot(team, team.ada);
            yield* team.slackService.sweep;
            yield* connectWithDms(team, team.linus, team.slack.people.linus);

            // Unseen external group DM arrives via live message.mpim with Slack Connect files.
            const hostedBytes = new TextEncoder().encode("Freight manifest #42\n");
            team.slack.addFile({
              id: "F20HOSTED1",
              name: "invoice.txt",
              size: hostedBytes.length,
              bytes: hostedBytes,
              shares: { G20EXTMPIM: "1700000300.000100" },
            });
            team.slack.addFile({
              id: "F20BLOCKED",
              name: "confidential.pdf",
              size: 1024,
              bytes: new Uint8Array(0),
              isExternal: true,
              shares: { G20EXTMPIM: "1700000300.000100" },
            });
            team.slack.addChannel({
              id: "G20EXTMPIM",
              teamId,
              name: "mpdm-linus--grace--dana-1",
              kind: "mpim",
              isShared: true,
              members: [team.slack.people.linus.id, team.slack.people.grace.id, extUserId],
              latestTs: "1700000300.000100",
            });

            yield* sendSignedSlackEvent(team, {
              type: "event_callback",
              team_id: teamId,
              event_id: "EvMpimExt1",
              event_time: 1_700_000_300,
              authorizations: [{ user_id: team.slack.people.linus.id, is_bot: false }],
              event: {
                type: "message",
                channel: "G20EXTMPIM",
                channel_type: "mpim",
                user: extUserId,
                text: "External freight update with files",
                ts: "1700000300.000100",
                files: [
                  { id: "F20HOSTED1", file_access: "check_file_info" },
                  { id: "F20BLOCKED", file_access: "check_file_info" },
                ],
              },
            });
            yield* team.takeQueued();
            yield* team.takeFiles();

            const linusMember = yield* findWorkspaceMember({
              workspaceId: team.workspaceId,
              userId: team.linus.user.id,
            }).pipe(Effect.provideService(Database, team.database));
            const graceMember = yield* findWorkspaceMember({
              workspaceId: team.workspaceId,
              userId: team.grace.user.id,
            }).pipe(Effect.provideService(Database, team.database));

            const linusConvos = yield* listConversationsOf(linusMember).pipe(
              Effect.provideService(Database, team.database),
            );
            const extMpim = linusConvos.find((c) =>
              c.slackPeople.some((p) => p.name === "Dana Okafor"),
            );
            assert.isDefined(extMpim);
            assert.strictEqual(extMpim.slack?.external, true);
            assert.strictEqual(extMpim.slackPeople[0]?.company, team.slack.teams.partner.name);

            // HTTP GET /api/workspaces/:id/channels carries slackPeople and slack DM metadata.
            const wireList = yield* expectJson(
              yield* team.fetchSlack(workspaceChannelsPath(team.workspaceId), {
                method: "GET",
                headers: bearer(team.linus.token),
              }),
              200,
              ChannelList,
            );
            const wireMpim = wireList.conversations.find((c) => c.id === extMpim.id);
            assert.isDefined(wireMpim);
            assert.strictEqual(wireMpim.slack?.kind, "mpim");
            assert.strictEqual(wireMpim.slack?.external, true);
            assert.strictEqual(wireMpim.slack?.broughtInByUserId, team.linus.user.id);
            assert.strictEqual(wireMpim.slackPeople?.[0]?.name, "Dana Okafor");
            assert.strictEqual(wireMpim.slackPeople?.[0]?.external, true);
            assert.strictEqual(wireMpim.slackPeople?.[0]?.company, team.slack.teams.partner.name);

            // Grace did not opt in to DM sync, so the new Slack-created DM stays hidden from her.
            const graceConvos = yield* listConversationsOf(graceMember).pipe(
              Effect.provideService(Database, team.database),
            );
            assert.isFalse(graceConvos.some((c) => c.id === extMpim.id));

            const mpimAccess = yield* findChannelAccess(linusMember, extMpim.id).pipe(
              Effect.provideService(Database, team.database),
            );
            const mpimPage = yield* listMessagesBefore(mpimAccess, {
              before: undefined,
              limit: 20,
            }).pipe(Effect.provideService(Database, team.database));
            const extMessage = mpimPage.messages.find(
              (m) => m.text === "External freight update with files",
            );
            assert.isDefined(extMessage);
            assert.isTrue(extMessage.files.some((f) => f.name === "invoice.txt"));
            assert.lengthOf(extMessage.slackFiles, 1);
            assert.strictEqual(extMessage.slackFiles[0]?.state, "in-slack");
            assert.strictEqual(extMessage.slackFiles[0]?.reason, "not-hosted");

            // Bot/app DM is skipped and negatively cached so a second message makes zero Slack calls.
            team.slack.addChannel({
              id: "D20BOTDM01",
              teamId,
              name: "dm-linus-bot",
              kind: "im",
              members: [team.slack.people.linus.id, appUserId],
            });
            yield* sendSignedSlackEvent(team, {
              type: "event_callback",
              team_id: teamId,
              event_id: "EvBotDm001",
              event_time: 1_700_000_310,
              authorizations: [{ user_id: team.slack.people.linus.id, is_bot: false }],
              event: {
                type: "message",
                channel: "D20BOTDM01",
                channel_type: "im",
                user: appUserId,
                text: "Build passed",
                ts: "1700000310.000100",
              },
            });
            const infoCallsAfterFirstBotMsg = team.slack.callers.filter(
              (c) => c.method === "conversations.info",
            ).length;
            yield* sendSignedSlackEvent(team, {
              type: "event_callback",
              team_id: teamId,
              event_id: "EvBotDm002",
              event_time: 1_700_000_311,
              authorizations: [{ user_id: team.slack.people.linus.id, is_bot: false }],
              event: {
                type: "message",
                channel: "D20BOTDM01",
                channel_type: "im",
                user: appUserId,
                text: "Second build passed",
                ts: "1700000311.000100",
              },
            });
            const infoCallsAfterSecondBotMsg = team.slack.callers.filter(
              (c) => c.method === "conversations.info",
            ).length;
            assert.strictEqual(infoCallsAfterSecondBotMsg, infoCallsAfterFirstBotMsg);
          }),
        { ...fakeSlackSetUp, botOn: true },
      ),
    timeout,
  );

  it.live(
    "returns 503 on transient unseen DM discovery failure, runs afterLinked on concurrent link races, and rejects IMs missing peer user ID",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            seedBasePeople(team);
            yield* connectWorkspace(team, team.ada);
            yield* team.slackService.sweep;
            yield* connectWithDms(team, team.linus, team.slack.people.linus);

            // 1. Missing peer `user` on an `im` object must NEVER link to Linus's notes space.
            team.slack.addChannel({
              id: "D90NOUSER1",
              teamId,
              name: "dm-missing-user",
              kind: "im",
              omitImUser: true,
              members: [team.slack.people.linus.id, team.slack.people.ada.id],
            });
            yield* sendSignedSlackEvent(team, {
              type: "event_callback",
              team_id: teamId,
              event_id: "EvNoImUser1",
              event_time: 1_700_000_400,
              authorizations: [{ user_id: team.slack.people.linus.id, is_bot: false }],
              event: {
                type: "message",
                channel: "D90NOUSER1",
                channel_type: "im",
                user: team.slack.people.ada.id,
                text: "Must not land in Linus notes",
                ts: "1700000400.000100",
              },
            });
            yield* team.takeQueued();

            const linusMember = yield* findWorkspaceMember({
              workspaceId: team.workspaceId,
              userId: team.linus.user.id,
            }).pipe(Effect.provideService(Database, team.database));
            const linusConvos = yield* listConversationsOf(linusMember).pipe(
              Effect.provideService(Database, team.database),
            );
            const linusNotes = linusConvos.find((c) => c.isNotes);
            assert.isDefined(linusNotes);
            const notesAccess = yield* findChannelAccess(linusMember, linusNotes.id).pipe(
              Effect.provideService(Database, team.database),
            );
            const notesPage = yield* listMessagesBefore(notesAccess, {
              before: undefined,
              limit: 20,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isFalse(
              notesPage.messages.some((m) => m.text === "Must not land in Linus notes"),
            );

            // 2. Transient Slack failure during unseen DM discovery answers 503 so Slack retries.
            team.slack.addChannel({
              id: "D90RETRY01",
              teamId,
              name: "dm-linus-grace-retry",
              kind: "im",
              members: [team.slack.people.linus.id, team.slack.people.grace.id],
            });
            const unseenPayload = {
              type: "event_callback",
              team_id: teamId,
              event_id: "EvRetryDm1",
              event_time: 1_700_000_410,
              authorizations: [{ user_id: team.slack.people.linus.id, is_bot: false }],
              event: {
                type: "message",
                channel: "D90RETRY01",
                channel_type: "im",
                user: team.slack.people.grace.id,
                text: "Delivered after transient 503 retry",
                ts: "1700000410.000100",
              },
            };
            team.slack.failNext("conversations.info");
            const failedResponse = yield* postSignedSlackEvent(team, unseenPayload);
            assert.strictEqual(failedResponse.status, 503);

            // Slack retries once healthy -> 200, DM is linked and message stored.
            yield* sendSignedSlackEvent(team, unseenPayload);
            yield* team.takeQueued();

            const convosAfterRetry = yield* listConversationsOf(linusMember).pipe(
              Effect.provideService(Database, team.database),
            );
            const retryDm = convosAfterRetry.find(
              (c) => !c.isNotes && c.people.some((p) => p.userId === team.grace.user.id),
            );
            assert.isDefined(retryDm);
            const retryAccess = yield* findChannelAccess(linusMember, retryDm.id).pipe(
              Effect.provideService(Database, team.database),
            );
            const retryPage = yield* listMessagesBefore(retryAccess, {
              before: undefined,
              limit: 20,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isTrue(
              retryPage.messages.some((m) => m.text === "Delivered after transient 503 retry"),
            );

            // 3. Concurrent link race: when the DM is already linked before discoverUnseenDm runs,
            //    afterLinked still executes and propagates false as "retry".
            let afterLinkedRan = 0;
            const racedOk = yield* team.slackService.discoverUnseenDm({
              teamId,
              slackChannelId: "D90RETRY01",
              candidateSlackUserIds: [team.slack.people.linus.id],
              afterLinked: Effect.sync(() => {
                afterLinkedRan += 1;
                return true;
              }),
            });
            assert.strictEqual(racedOk, "linked");
            assert.strictEqual(afterLinkedRan, 1);

            const racedFail = yield* team.slackService.discoverUnseenDm({
              teamId,
              slackChannelId: "D90RETRY01",
              candidateSlackUserIds: [team.slack.people.linus.id],
              afterLinked: Effect.succeed(false),
            });
            assert.strictEqual(racedFail, "retry");
          }),
        fakeSlackSetUp,
      ),
    timeout,
  );

  it.live(
    "enforces both-or-neither outbound on all-Zeke DMs, mirrors mixed Slack-only DMs with active own tokens, keeps channel-only & disconnected writes 'Only in Zeke' over HTTP, allows post-disconnect local edits/deletes, and posts after a teammate leaves",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            seedBasePeople(team);
            team.slack.addUser({
              id: "U30EXT01",
              teamId,
              displayName: "Sam External",
              realName: "Sam External",
              email: "sam@example.test",
            });
            team.slack.addChannel({
              id: "D30LINGRA",
              teamId,
              name: "dm-linus-grace",
              kind: "im",
              members: [team.slack.people.linus.id, team.slack.people.grace.id],
              latestTs: "1700000100.000100",
            });
            team.slack.addChannel({
              id: "D30LINADA",
              teamId,
              name: "dm-linus-ada",
              kind: "im",
              members: [team.slack.people.linus.id, team.slack.people.ada.id],
              latestTs: "1700000100.000100",
            });
            team.slack.addChannel({
              id: "G30MIXED1",
              teamId,
              name: "mpdm-linus--grace--ada--sam",
              kind: "mpim",
              members: [
                team.slack.people.linus.id,
                team.slack.people.grace.id,
                team.slack.people.ada.id,
                "U30EXT01",
              ],
              latestTs: "1700000100.000100",
            });

            // Ada connects the workspace with bot + channel-only scopes (NO DM sync / NO DM scopes).
            yield* connectWorkspaceWithBot(team, team.ada);
            yield* team.slackService.sweep;

            const linusMember = yield* findWorkspaceMember({
              workspaceId: team.workspaceId,
              userId: team.linus.user.id,
            }).pipe(Effect.provideService(Database, team.database));
            const graceMember = yield* findWorkspaceMember({
              workspaceId: team.workspaceId,
              userId: team.grace.user.id,
            }).pipe(Effect.provideService(Database, team.database));
            const adaMember = yield* findWorkspaceMember({
              workspaceId: team.workspaceId,
              userId: team.ada.user.id,
            }).pipe(Effect.provideService(Database, team.database));

            // Pre-existing all-Zeke DMs merge with Slack DMs when Linus turns DM sync on.
            const linusGrace = yield* startConversation(linusMember, [team.grace.user.id]).pipe(
              Effect.provideService(Database, team.database),
            );
            const linusAda = yield* startConversation(linusMember, [team.ada.user.id]).pipe(
              Effect.provideService(Database, team.database),
            );

            yield* connectWithDms(team, team.linus, team.slack.people.linus);

            const linusConvos = yield* listConversationsOf(linusMember).pipe(
              Effect.provideService(Database, team.database),
            );
            const mixedDm = linusConvos.find((c) =>
              c.slackPeople.some((p) => p.name === "Sam External"),
            );
            assert.isDefined(mixedDm);

            const linusGraceAccess = yield* findChannelAccess(
              linusMember,
              linusGrace.conversation.id,
            ).pipe(Effect.provideService(Database, team.database));
            const graceLinusAccess = yield* findChannelAccess(
              graceMember,
              linusGrace.conversation.id,
            ).pipe(Effect.provideService(Database, team.database));
            const linusMixedAccess = yield* findChannelAccess(linusMember, mixedDm.id).pipe(
              Effect.provideService(Database, team.database),
            );

            // 0. All-Zeke DM with one-sided sync (Linus ON, Grace OFF): both stay quietly in Zeke
            //    without one-sided Slack mirroring or repetitive "Only in Zeke" labels.
            const oneSidedLinus = yield* sendMessage(linusGraceAccess, {
              clientMessageId: crypto.randomUUID(),
              text: "Quietly in Zeke until Grace enables DM sync",
              reply: null,
              slackBot: true,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isFalse(oneSidedLinus.message.onlyInZeke);
            assert.isUndefined(oneSidedLinus.slackJobId);

            const oneSidedGrace = yield* sendMessage(graceLinusAccess, {
              clientMessageId: crypto.randomUUID(),
              text: "Grace reply also quietly in Zeke",
              reply: null,
              slackBot: true,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isFalse(oneSidedGrace.message.onlyInZeke);
            assert.isUndefined(oneSidedGrace.slackJobId);
            assert.strictEqual(
              team.slack.written.filter((w) => w.form["channel"] === "D30LINGRA").length,
              0,
            );

            // 1. Mixed DM with a Slack-only participant (Sam): Linus (active DM sync + DM scopes)
            //    posts, edits, reacts, and deletes strictly as himself.
            const sentByLinus = yield* sendMessage(linusMixedAccess, {
              clientMessageId: crypto.randomUUID(),
              text: "Hello from Zeke DM",
              reply: null,
              slackBot: true,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isFalse(sentByLinus.message.onlyInZeke);
            assert.isDefined(sentByLinus.slackJobId);
            yield* team.slackService.sendToSlack([sentByLinus.slackJobId]);
            yield* team.takeOutbound();

            // Reveal `mixedDm` to Grace and Ada by opting them in, then turn Grace disconnected
            // and Ada off DM sync (keeping messages) while Linus keeps `mixedDm` actively synced.
            yield* connectWithDms(team, team.grace, {
              id: team.slack.people.grace.id,
              teamId,
            });
            yield* connectWithDms(team, team.ada, team.slack.people.ada);
            const graceDisconnected = yield* team.fetchSlack(
              workspaceSlackAccountDisconnectPath(team.workspaceId),
              jsonRequest("POST", team.grace.token, {}),
            );
            assert.strictEqual(graceDisconnected.status, 200);
            const adaStopped = yield* team.fetchSlack(
              workspaceSlackDmsStopPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { removeCopies: false }),
            );
            assert.strictEqual(adaStopped.status, 200);

            const graceMixedAccess = yield* findChannelAccess(graceMember, mixedDm.id).pipe(
              Effect.provideService(Database, team.database),
            );
            const adaMixedAccess = yield* findChannelAccess(adaMember, mixedDm.id).pipe(
              Effect.provideService(Database, team.database),
            );

            const edited = yield* editMessage(linusMixedAccess, {
              messageId: sentByLinus.message.id,
              text: "Hello edited from Zeke DM",
              slackBot: true,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isDefined(edited.slackJobId);
            yield* team.slackService.sendToSlack([edited.slackJobId]);
            yield* team.takeOutbound();

            const reacted = yield* setReaction(linusMixedAccess, {
              messageId: sentByLinus.message.id,
              emoji: "👍",
              on: true,
              slackBot: true,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isDefined(reacted.slackJobId);
            yield* team.slackService.sendToSlack([reacted.slackJobId]);
            yield* team.takeOutbound();

            const toDelete = yield* sendMessage(linusMixedAccess, {
              clientMessageId: crypto.randomUUID(),
              text: "Delete me in DM",
              reply: null,
              slackBot: true,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isDefined(toDelete.slackJobId);
            yield* team.slackService.sendToSlack([toDelete.slackJobId]);
            yield* team.takeOutbound();
            const deleted = yield* deleteMessage(linusMixedAccess, {
              messageId: toDelete.message.id,
              slackBot: true,
            }).pipe(Effect.provideService(Database, team.database));
            if (deleted.kind !== "deleted") {
              assert.fail(`expected deleted, got ${deleted.kind}`);
            }
            assert.isDefined(deleted.slackJobId);
            yield* team.slackService.sendToSlack([deleted.slackJobId]);
            yield* team.takeOutbound();

            const dmWrites = team.slack.written.filter((w) => w.form["channel"] === "G30MIXED1");
            assert.deepStrictEqual(
              dmWrites.map((w) => w.method),
              [
                "chat.postMessage",
                "chat.update",
                "reactions.add",
                "chat.postMessage",
                "chat.delete",
              ],
            );
            assert.isTrue(dmWrites.every((w) => w.userId === team.slack.people.linus.id));

            // 2. Ada has a channel-only Slack grant (no DM scopes, no DM sync): her write in
            //    the mixed synced DM stays "Only in Zeke" and never posts to Slack.
            const writesBeforeAda = team.slack.written.length;
            const sentByAda = yield* sendMessage(adaMixedAccess, {
              clientMessageId: crypto.randomUUID(),
              text: "Ada private note in Zeke only",
              reply: null,
              slackBot: true,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isTrue(sentByAda.message.onlyInZeke);
            assert.isUndefined(sentByAda.slackJobId);
            assert.strictEqual(team.slack.written.length, writesBeforeAda);

            // 3. Grace (disconnected) sends via HTTP in the mixed DM -> both POST response and
            //    GET history expose `onlyInZeke: true` on the wire, with no Slack outbound calls.
            const graceHttpSent = yield* expectJson(
              yield* team.fetchSlack(
                channelMessagesPath(team.workspaceId, mixedDm.id),
                jsonRequest("POST", team.grace.token, {
                  clientMessageId: crypto.randomUUID(),
                  text: "Grace reply in Zeke only",
                }),
              ),
              200,
              MessageSent,
            );
            assert.strictEqual(graceHttpSent.message.onlyInZeke, true);

            const graceHttpPage = yield* expectJson(
              yield* team.fetchSlack(channelMessagesPath(team.workspaceId, mixedDm.id), {
                method: "GET",
                headers: bearer(team.grace.token),
              }),
              200,
              MessagePage,
            );
            const wireGraceMsg = graceHttpPage.messages.find(
              (m) => m.id === graceHttpSent.message.id,
            );
            const wireLinusMsg = graceHttpPage.messages.find(
              (m) => m.id === sentByLinus.message.id,
            );
            assert.strictEqual(wireGraceMsg?.onlyInZeke, true);
            assert.isUndefined(wireLinusMsg?.onlyInZeke);

            const graceReacted = yield* setReaction(graceMixedAccess, {
              messageId: sentByLinus.message.id,
              emoji: "👀",
              on: true,
              slackBot: true,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isUndefined(graceReacted.slackJobId);
            assert.strictEqual(team.slack.written.length, writesBeforeAda);

            // 4. Once Grace leaves the Zeke workspace, Linus is the only active Zeke member in
            //    D30LINGRA, so outbound automatically resumes to reach Grace in Slack.
            yield* removeWorkspaceMember(adaMember, team.grace.user.id).pipe(
              Effect.provideService(Database, team.database),
            );
            const afterLeave = yield* sendMessage(linusGraceAccess, {
              clientMessageId: crypto.randomUUID(),
              text: "Still reaches Grace in Slack",
              reply: null,
              slackBot: true,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isDefined(afterLeave.slackJobId);
            yield* team.slackService.sendToSlack([afterLeave.slackJobId]);
            yield* team.takeOutbound();
            assert.strictEqual(team.slack.written.at(-1)?.method, "chat.postMessage");
            assert.strictEqual(team.slack.written.at(-1)?.userId, team.slack.people.linus.id);

            // 5. With Ada also opted in (so D30LINADA stays actively synced), Linus sends a
            //    message to Slack, then disconnects Slack: he can still edit and delete his
            //    previously synced Zeke-authored message locally without SlackAccountNeeded.
            const adaRestarted = yield* team.fetchSlack(
              workspaceSlackDmsStartPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {}),
            );
            assert.strictEqual(adaRestarted.status, 200);
            const linusAdaAccess = yield* findChannelAccess(
              linusMember,
              linusAda.conversation.id,
            ).pipe(Effect.provideService(Database, team.database));
            const linusSyncedToAda = yield* sendMessage(linusAdaAccess, {
              clientMessageId: crypto.randomUUID(),
              text: "Linus synced message before disconnect",
              reply: null,
              slackBot: true,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isDefined(linusSyncedToAda.slackJobId);
            yield* team.slackService.sendToSlack([linusSyncedToAda.slackJobId]);
            yield* team.takeOutbound();

            const disconnected = yield* team.fetchSlack(
              workspaceSlackAccountDisconnectPath(team.workspaceId),
              jsonRequest("POST", team.linus.token, {}),
            );
            assert.strictEqual(disconnected.status, 200);

            const localEditAfterDisconnect = yield* editMessage(linusAdaAccess, {
              messageId: linusSyncedToAda.message.id,
              text: "Edited locally after disconnect",
              slackBot: true,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isUndefined(localEditAfterDisconnect.slackJobId);
            assert.strictEqual(
              localEditAfterDisconnect.message.text,
              "Edited locally after disconnect",
            );

            const localDeleteAfterDisconnect = yield* deleteMessage(linusAdaAccess, {
              messageId: linusSyncedToAda.message.id,
              slackBot: true,
            }).pipe(Effect.provideService(Database, team.database));
            if (localDeleteAfterDisconnect.kind !== "deleted") {
              assert.fail(`expected deleted, got ${localDeleteAfterDisconnect.kind}`);
            }
            assert.isUndefined(localDeleteAfterDisconnect.slackJobId);
          }),
        { ...fakeSlackSetUp, botOn: true },
      ),
    timeout,
  );

  it.live(
    "does not duplicate an uncertain DM post on author retry when conversations.history returns missing_scope",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            seedBasePeople(team);
            team.slack.addChannel({
              id: "D40LOST01",
              teamId,
              name: "dm-linus-ada-lost",
              kind: "im",
              members: [team.slack.people.linus.id, team.slack.people.ada.id],
              latestTs: "1700000100.000100",
            });

            yield* connectWorkspace(team, team.ada);
            yield* team.slackService.sweep;
            yield* connectWithDms(team, team.linus, team.slack.people.linus);

            const linusMember = yield* findWorkspaceMember({
              workspaceId: team.workspaceId,
              userId: team.linus.user.id,
            }).pipe(Effect.provideService(Database, team.database));
            const convos = yield* listConversationsOf(linusMember).pipe(
              Effect.provideService(Database, team.database),
            );
            const dm = convos.find(
              (c) => !c.isNotes && c.people.some((p) => p.userId === team.ada.user.id),
            );
            assert.isDefined(dm);
            const linusAccess = yield* findChannelAccess(linusMember, dm.id).pipe(
              Effect.provideService(Database, team.database),
            );

            // Slack accepts chat.postMessage, then loses the HTTP response (500) -> job is `unknown`.
            team.slack.loseAnswerNext("chat.postMessage");
            const sent = yield* sendMessage(linusAccess, {
              clientMessageId: crypto.randomUUID(),
              text: "Do not duplicate me",
              reply: null,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isDefined(sent.slackJobId);
            yield* team.slackService.sendToSlack([sent.slackJobId]);
            yield* team.takeOutbound();

            // Subsequent lost-post lookup fails with missing_scope (scopes revoked after send).
            team.slack.refuseCalls("conversations.history", "missing_scope");
            yield* makeSlackJobsDueForTests(team.workspaceId).pipe(
              Effect.provideService(Database, team.database),
            );
            team.outbound.push(sent.slackJobId);
            yield* team.takeOutbound();

            const postsBeforeRetry = team.slack.written.filter(
              (w) => w.method === "chat.postMessage" && w.form["channel"] === "D40LOST01",
            ).length;
            assert.strictEqual(postsBeforeRetry, 1);

            // Author clicks "Try again": findLostPost still hits missing_scope and must not
            // fabricate `absent` or post a second copy to Slack.
            const retried = yield* retrySlackJobs(linusAccess, { messageId: sent.message.id }).pipe(
              Effect.provideService(Database, team.database),
            );
            assert.isAbove(retried.ids.length, 0);
            yield* team.slackService.sendToSlack(retried.ids);
            yield* team.takeOutbound();

            const postsAfterRetry = team.slack.written.filter(
              (w) => w.method === "chat.postMessage" && w.form["channel"] === "D40LOST01",
            ).length;
            assert.strictEqual(postsAfterRetry, 1);
          }),
        fakeSlackSetUp,
      ),
    timeout,
  );

  it.live(
    "syncs DM read marks both ways and isolates missing DM write scopes from named channels",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            seedBasePeople(team);
            team.slack.addChannel({
              id: "C50GENERAL",
              teamId,
              name: "general",
              kind: "channel",
              members: [team.slack.people.ada.id, team.slack.people.linus.id],
            });
            team.slack.addChannel({
              id: "D50LINADA",
              teamId,
              name: "dm-linus-ada",
              kind: "im",
              members: [team.slack.people.linus.id, team.slack.people.ada.id],
              latestTs: "1700000100.000100",
            });
            team.slack.addChannel({
              id: "G50GROUP1",
              teamId,
              name: "mpdm-linus--ada--grace-1",
              kind: "mpim",
              members: [
                team.slack.people.linus.id,
                team.slack.people.ada.id,
                team.slack.people.grace.id,
              ],
              latestTs: "1700000105.000100",
            });

            yield* connectWorkspace(team, team.ada);
            yield* team.slackService.sweep;
            yield* connectWithDms(team, team.linus, team.slack.people.linus);

            const linusMember = yield* findWorkspaceMember({
              workspaceId: team.workspaceId,
              userId: team.linus.user.id,
            }).pipe(Effect.provideService(Database, team.database));
            const convos = yield* listConversationsOf(linusMember).pipe(
              Effect.provideService(Database, team.database),
            );
            const dm1 = convos.find(
              (c) =>
                !c.isNotes &&
                c.people.length === 2 &&
                c.people.some((p) => p.userId === team.ada.user.id),
            );
            const dmGroup = convos.find((c) => !c.isNotes && c.people.length === 3);
            assert.isDefined(dm1);
            assert.isDefined(dmGroup);

            // Live inbound messages in both IM and MPIM.
            yield* sendSignedSlackEvent(team, {
              type: "event_callback",
              team_id: teamId,
              event_id: "EvReadIm01",
              event_time: 1_700_000_500,
              authorizations: [{ user_id: team.slack.people.linus.id, is_bot: false }],
              event: {
                type: "message",
                channel: "D50LINADA",
                channel_type: "im",
                user: team.slack.people.ada.id,
                text: "Read me in IM",
                ts: "1700000500.000100",
              },
            });
            yield* sendSignedSlackEvent(team, {
              type: "event_callback",
              team_id: teamId,
              event_id: "EvReadMpim1",
              event_time: 1_700_000_505,
              authorizations: [{ user_id: team.slack.people.linus.id, is_bot: false }],
              event: {
                type: "message",
                channel: "G50GROUP1",
                channel_type: "mpim",
                user: team.slack.people.grace.id,
                text: "Read me in MPIM",
                ts: "1700000505.000100",
              },
            });
            yield* team.takeQueued();

            const imAccess = yield* findChannelAccess(linusMember, dm1.id).pipe(
              Effect.provideService(Database, team.database),
            );
            const mpimAccess = yield* findChannelAccess(linusMember, dmGroup.id).pipe(
              Effect.provideService(Database, team.database),
            );
            const imMsgs = yield* listMessagesBefore(imAccess, {
              before: undefined,
              limit: 10,
            }).pipe(Effect.provideService(Database, team.database));
            const mpimMsgs = yield* listMessagesBefore(mpimAccess, {
              before: undefined,
              limit: 10,
            }).pipe(Effect.provideService(Database, team.database));

            // 1. Outbound Zeke -> Slack read marks work for both IM (`im:write`) and MPIM (`mpim:write`).
            const imMark = yield* markChannelRead(imAccess, imMsgs.latestSequence).pipe(
              Effect.provideService(Database, team.database),
            );
            assert.isTrue(imMark.slackReadMark);
            const mpimMark = yield* markChannelRead(mpimAccess, mpimMsgs.latestSequence).pipe(
              Effect.provideService(Database, team.database),
            );
            assert.isTrue(mpimMark.slackReadMark);

            yield* team.slackService.markReadInSlack({
              workspaceId: team.workspaceId,
              channelId: dm1.id,
              userId: team.linus.user.id,
            });
            yield* team.slackService.markReadInSlack({
              workspaceId: team.workspaceId,
              channelId: dmGroup.id,
              userId: team.linus.user.id,
            });
            // First take promises the read mark after the coalesce delay; second sends it.
            yield* team.takeReadMarks();
            yield* makeSlackReadMarksDueForTests(team.workspaceId).pipe(
              Effect.provideService(Database, team.database),
            );
            yield* team.takeReadMarks();

            assert.strictEqual(
              team.slack.readMarkOf(team.slack.people.linus.id, "D50LINADA"),
              "1700000500.000100",
            );
            assert.strictEqual(
              team.slack.readMarkOf(team.slack.people.linus.id, "G50GROUP1"),
              "1700000505.000100",
            );

            // 2. Inbound Slack -> Zeke read mark sync via POST .../slack/account/reads.
            yield* sendSignedSlackEvent(team, {
              type: "event_callback",
              team_id: teamId,
              event_id: "EvReadIm02",
              event_time: 1_700_000_510,
              authorizations: [{ user_id: team.slack.people.linus.id, is_bot: false }],
              event: {
                type: "message",
                channel: "D50LINADA",
                channel_type: "im",
                user: team.slack.people.ada.id,
                text: "Read in Slack first",
                ts: "1700000510.000100",
              },
            });
            yield* team.takeQueued();
            team.slack.readInSlack(team.slack.people.linus.id, "D50LINADA", "1700000510.000100");
            const checked = yield* expectJson(
              yield* team.fetchSlack(
                workspaceSlackAccountReadsPath(team.workspaceId),
                jsonRequest("POST", team.linus.token, {}),
              ),
              200,
              SlackReadsChecked,
            );
            assert.isAbove(checked.checked, 0);
            assert.isAbove(checked.moved, 0);

            // 3. Reconnecting without `im:write` disables DM read marks cleanly.
            const scopesWithoutDmWrite = `${fakeGrantedScopes},${slackDmReadScopes.join(",")}`;
            yield* connectWithDms(team, team.linus, team.slack.people.linus, scopesWithoutDmWrite);
            yield* sendSignedSlackEvent(team, {
              type: "event_callback",
              team_id: teamId,
              event_id: "EvReadIm03",
              event_time: 1_700_000_520,
              authorizations: [{ user_id: team.slack.people.linus.id, is_bot: false }],
              event: {
                type: "message",
                channel: "D50LINADA",
                channel_type: "im",
                user: team.slack.people.ada.id,
                text: "Third DM message",
                ts: "1700000520.000100",
              },
            });
            yield* team.takeQueued();
            const imMsgs3 = yield* listMessagesBefore(imAccess, {
              before: undefined,
              limit: 10,
            }).pipe(Effect.provideService(Database, team.database));
            const markWithoutScope = yield* markChannelRead(imAccess, imMsgs3.latestSequence).pipe(
              Effect.provideService(Database, team.database),
            );
            assert.isFalse(markWithoutScope.slackReadMark);
          }),
        fakeSlackSetUp,
      ),
    timeout,
  );

  it.live(
    "never uses an opted-out member's Slack token for queued DM outbound jobs or DM file downloads when another participant keeps the link active",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            seedBasePeople(team);
            team.slack.addChannel({
              id: "D60SHARED",
              teamId,
              name: "dm-linus-ada-shared",
              kind: "im",
              members: [team.slack.people.linus.id, team.slack.people.ada.id],
              latestTs: "1700000100.000100",
            });

            yield* connectWorkspace(team, team.ada);
            yield* team.slackService.sweep;
            // Both Ada and Linus opt in to DM sync so stopping Linus leaves the link active via Ada.
            yield* connectWithDms(team, team.ada, team.slack.people.ada);
            yield* connectWithDms(team, team.linus, team.slack.people.linus);

            const linusMember = yield* findWorkspaceMember({
              workspaceId: team.workspaceId,
              userId: team.linus.user.id,
            }).pipe(Effect.provideService(Database, team.database));
            const adaMember = yield* findWorkspaceMember({
              workspaceId: team.workspaceId,
              userId: team.ada.user.id,
            }).pipe(Effect.provideService(Database, team.database));
            const convos = yield* listConversationsOf(linusMember).pipe(
              Effect.provideService(Database, team.database),
            );
            const sharedDm = convos.find(
              (c) => !c.isNotes && c.people.some((p) => p.userId === team.ada.user.id),
            );
            assert.isDefined(sharedDm);

            // 1. Linus enqueues a DM post, then turns off personal DM sync BEFORE delivery runs
            //    (while keeping his Slack account connected for named channels).
            const linusAccess = yield* findChannelAccess(linusMember, sharedDm.id).pipe(
              Effect.provideService(Database, team.database),
            );
            const queuedPost = yield* sendMessage(linusAccess, {
              clientMessageId: crypto.randomUUID(),
              text: "Must not post after opt-out",
              reply: null,
            }).pipe(Effect.provideService(Database, team.database));
            assert.isDefined(queuedPost.slackJobId);

            const stopped = yield* team.fetchSlack(
              workspaceSlackDmsStopPath(team.workspaceId),
              jsonRequest("POST", team.linus.token, { removeCopies: false }),
            );
            assert.strictEqual(stopped.status, 200);

            const writesBeforeDelivery = team.slack.written.length;
            yield* team.slackService.sendToSlack([queuedPost.slackJobId]);
            yield* team.takeOutbound();
            assert.strictEqual(team.slack.written.length, writesBeforeDelivery);

            // 2. A Slack message authored by Linus in the still-active DM has a downloadable
            //    Slack file left in Slack ("unreadable"). Downloading it as Ada must use Ada's
            //    token only and never spend Linus's opted-out token via findSlackAuthorReader.
            const bigBytes = new TextEncoder().encode("large-archive-contents");
            team.slack.addFile({
              id: "F60TOOBIG1",
              name: "recording.txt",
              size: 200 * 1024 * 1024,
              bytes: bigBytes,
              shares: { D60SHARED: "1700000600.000100" },
            });
            yield* sendSignedSlackEvent(team, {
              type: "event_callback",
              team_id: teamId,
              event_id: "EvDmFile01",
              event_time: 1_700_000_600,
              authorizations: [{ user_id: team.slack.people.ada.id, is_bot: false }],
              event: {
                type: "message",
                channel: "D60SHARED",
                channel_type: "im",
                user: team.slack.people.linus.id,
                text: "Here is the big recording",
                ts: "1700000600.000100",
                files: [
                  {
                    id: "F60TOOBIG1",
                    name: "recording.txt",
                    size: 200 * 1024 * 1024,
                    mode: "hosted",
                  },
                ],
              },
            });
            yield* team.takeQueued();
            yield* team.takeFiles();
            // Match Content-Length to body length for streaming download.
            team.slack.addFile({
              id: "F60TOOBIG1",
              name: "recording.txt",
              size: bigBytes.length,
              bytes: bigBytes,
              shares: { D60SHARED: "1700000600.000100" },
            });

            const adaAccess = yield* findChannelAccess(adaMember, sharedDm.id).pipe(
              Effect.provideService(Database, team.database),
            );
            const page = yield* listMessagesBefore(adaAccess, {
              before: undefined,
              limit: 20,
            }).pipe(Effect.provideService(Database, team.database));
            const fileMsg = page.messages.find((m) => m.text === "Here is the big recording");
            assert.isDefined(fileMsg);
            assert.strictEqual(fileMsg.slackFiles[0]?.downloadable, true);

            const callersBeforeDownload = team.slack.callers.length;
            const downloadResponse = yield* team.fetchSlack(
              messageSlackFileDownloadPath(team.workspaceId, sharedDm.id, fileMsg.id, 0),
              { method: "GET", headers: bearer(team.ada.token) },
            );
            assert.strictEqual(downloadResponse.status, 200);
            const downloadedText = yield* bodyText(downloadResponse);
            assert.strictEqual(downloadedText, "large-archive-contents");

            const downloadCallers = team.slack.callers.slice(callersBeforeDownload);
            assert.isAbove(downloadCallers.length, 0);
            assert.isFalse(
              downloadCallers.some((caller) => caller.userId === team.slack.people.linus.id),
            );
            assert.isTrue(
              downloadCallers.every((caller) => caller.userId === team.slack.people.ada.id),
            );
          }),
        fakeSlackSetUp,
      ),
    timeout,
  );
});
