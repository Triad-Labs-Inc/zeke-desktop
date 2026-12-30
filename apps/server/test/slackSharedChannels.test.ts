import { assert, describe, it } from "@effect/vitest";
import {
  ChannelCompanies,
  channelCompaniesPath,
  channelMembersPath,
  ChannelNotFound,
  ChannelList,
  ChannelNameTaken,
  PublicChannelList,
  publicChannelsPath,
  SlackConnection,
  SlackConnectFinished,
  SlackConnectStarted,
  slackEventsPath,
  SlackSharedChannelCreated,
  SlackSharedChannelInvalidEmail,
  SlackSharedChannelPlanRequired,
  SlackSharedChannelRestricted,
  SlackSharedChannelsDisabled,
  SlackSharedChannelsScopesMissing,
  SlackSharedChannelTryLater,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
  WorkspacesUnavailable,
  workspaceChannelsPath,
  workspaceSlackConnectPath,
  workspaceSlackPath,
  workspaceSlackSharedChannelsPath,
} from "@zeke/shared";
import { Effect } from "effect";
import {
  slackBotScopes,
  slackBotScopesToAsk,
  slackSharedChannelBotScopes,
} from "../src/slack/slackOAuth.ts";
import {
  type FakeBotApproval,
  fakeBotUserId,
  fakeSharedBotScopes,
  fakeSlackSetUp,
  signedEventRequest,
  slackEvents,
} from "./fakeSlack.ts";
import {
  callback,
  finish,
  pageCode,
  redirectUri,
  type SlackTeam,
  slackChangedFor,
  withSlackTeam,
} from "./slackTestTeam.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { bearer, bodyText, expectJson, jsonRequest, timeout } from "./testRoutes.ts";

const botOn = { ...fakeSlackSetUp, botOn: true };

const startConnect = (
  team: SlackTeam,
  session: TestSession,
  input: { readonly purpose: "workspace" | "own"; readonly sharedChannels?: boolean },
) =>
  Effect.gen(function* () {
    const response = yield* team.fetchSlack(
      workspaceSlackConnectPath(team.workspaceId),
      jsonRequest("POST", session.token, {
        purpose: input.purpose,
        desktopBuild: "development",
        ...(input.sharedChannels === undefined ? {} : { sharedChannels: input.sharedChannels }),
      }),
    );
    const started = yield* expectJson(response, 200, SlackConnectStarted);
    const url = new URL(started.authorizeUrl);
    return {
      state: url.searchParams.get("state") ?? "",
      scope: url.searchParams.get("scope"),
      userScope: url.searchParams.get("user_scope"),
    };
  });

const connectFull = (
  team: SlackTeam,
  session: TestSession,
  person: { readonly id: string; readonly teamId: string },
  options: {
    readonly purpose?: "workspace" | "own";
    readonly sharedChannels?: boolean;
    readonly userScopes?: string;
    readonly bot?: FakeBotApproval;
  } = {},
) =>
  Effect.gen(function* () {
    const started = yield* startConnect(team, session, {
      purpose: options.purpose ?? "workspace",
      ...(options.sharedChannels === undefined ? {} : { sharedChannels: options.sharedChannels }),
    });
    const page = yield* callback(team, {
      code: team.slack.approve(person, redirectUri, options.userScopes, options.bot),
      state: started.state,
    });
    assert.strictEqual(page.status, 200);
    const { code } = pageCode(yield* bodyText(page));
    assert.notStrictEqual(code, "");
    const finished = yield* expectJson(
      yield* finish(team, session, code),
      200,
      SlackConnectFinished,
    );
    return { started, finished };
  });

const getConnection = (team: SlackTeam, session: TestSession) =>
  team
    .fetchSlack(workspaceSlackPath(team.workspaceId), { headers: bearer(session.token) })
    .pipe(Effect.flatMap((response) => expectJson(response, 200, SlackConnection)));

const getChannels = (team: SlackTeam, session: TestSession) =>
  team
    .fetchSlack(workspaceChannelsPath(team.workspaceId), { headers: bearer(session.token) })
    .pipe(Effect.flatMap((response) => expectJson(response, 200, ChannelList)));

const readCompanies = (team: SlackTeam, session: TestSession, channelId: string) =>
  team.fetchSlack(channelCompaniesPath(team.workspaceId, channelId), {
    headers: bearer(session.token),
  });
const companiesOf = (team: SlackTeam, session: TestSession, channelId: string) =>
  readCompanies(team, session, channelId).pipe(
    Effect.flatMap((response) => expectJson(response, 200, ChannelCompanies)),
  );

const hasLinksChangedNotice = (team: SlackTeam) =>
  slackChangedFor(team).some(
    (entry) =>
      entry.workspaceId === team.workspaceId &&
      entry.command.kind === "SlackChanged" &&
      entry.command.linksChanged,
  );

describe("Slack Connect shared channels routes & events", () => {
  it.effect(
    "leaves sharedChannels absent and answers 404 on shared-channels routes when SLACK_BOT=off",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const { started, finished } = yield* connectFull(
              team,
              team.ada,
              team.slack.people.ada,
              { sharedChannels: true },
            );
            assert.isNull(started.scope);
            assert.isUndefined(finished.connection.workspace?.sharedChannels);

            const putRes = yield* team.fetchSlack(
              workspaceSlackSharedChannelsPath(team.workspaceId),
              jsonRequest("PUT", team.ada.token, { enabled: true }),
            );
            assert.strictEqual(putRes.status, 404);

            const postRes = yield* team.fetchSlack(
              workspaceSlackSharedChannelsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                name: "partner-off",
                recipientEmail: "alice@partner.example.invalid",
              }),
            );
            assert.strictEqual(postRes.status, 404);
          }),
        fakeSlackSetUp,
      ),
    timeout,
  );

  it.effect(
    "requests incremental Slack Connect bot scopes only on opt-in and toggles shared channels cleanly",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            // Normal workspace connect asks ONLY base bot scopes, never Slack Connect scopes.
            const first = yield* connectFull(team, team.ada, team.slack.people.ada, {
              bot: {},
            });
            assert.strictEqual(first.started.scope, slackBotScopes.join(","));
            assert.deepStrictEqual(first.finished.connection.workspace?.sharedChannels, {
              enabled: false,
              hasScopes: false,
              canChange: true,
            });

            // Non-admin (Linus) sees sharedChannels without canChange and cannot PUT.
            const memberConn = yield* getConnection(team, team.linus);
            assert.deepStrictEqual(memberConn.workspace?.sharedChannels, {
              enabled: false,
              hasScopes: false,
            });
            const memberPut = yield* team.fetchSlack(
              workspaceSlackSharedChannelsPath(team.workspaceId),
              jsonRequest("PUT", team.linus.token, { enabled: true }),
            );
            yield* expectJson(memberPut, 403, WorkspaceActionNotAllowed);

            // Personal connect never requests bot scopes even if sharedChannels: true is sent.
            const ownStarted = yield* startConnect(team, team.linus, {
              purpose: "own",
              sharedChannels: true,
            });
            assert.isNull(ownStarted.scope);

            // Enabling before opt-in OAuth fails with 409 SlackSharedChannelsScopesMissing.
            const missingScopesRes = yield* team.fetchSlack(
              workspaceSlackSharedChannelsPath(team.workspaceId),
              jsonRequest("PUT", team.ada.token, { enabled: true }),
            );
            yield* expectJson(missingScopesRes, 409, SlackSharedChannelsScopesMissing);

            // Opt-in workspace OAuth asks base + Slack Connect bot scopes and turns it on automatically.
            const optIn = yield* connectFull(team, team.ada, team.slack.people.ada, {
              sharedChannels: true,
              bot: { scopes: fakeSharedBotScopes },
            });
            assert.strictEqual(optIn.started.scope, slackBotScopesToAsk(true).join(","));
            for (const scope of slackSharedChannelBotScopes) {
              assert.include(optIn.started.scope ?? "", scope);
            }
            assert.deepStrictEqual(optIn.finished.connection.workspace?.sharedChannels, {
              enabled: true,
              hasScopes: true,
              canChange: true,
            });

            // Routine workspace re-approval preserves the granted Slack Connect scopes.
            const routineReapprove = yield* startConnect(team, team.ada, {
              purpose: "workspace",
            });
            assert.strictEqual(routineReapprove.scope, slackBotScopesToAsk(true).join(","));

            // Admin (Grace) can turn shared channels off and back on without reconnecting.
            team.recordedRooms.told.length = 0;
            const turnOff = yield* team.fetchSlack(
              workspaceSlackSharedChannelsPath(team.workspaceId),
              jsonRequest("PUT", team.grace.token, { enabled: false }),
            );
            const offConn = yield* expectJson(turnOff, 200, SlackConnection);
            assert.deepStrictEqual(offConn.workspace?.sharedChannels, {
              enabled: false,
              hasScopes: true,
              canChange: true,
            });
            assert.isAtLeast(slackChangedFor(team).length, 1);

            const turnOn = yield* team.fetchSlack(
              workspaceSlackSharedChannelsPath(team.workspaceId),
              jsonRequest("PUT", team.grace.token, { enabled: true }),
            );
            const onConn = yield* expectJson(turnOn, 200, SlackConnection);
            assert.deepStrictEqual(onConn.workspace?.sharedChannels, {
              enabled: true,
              hasScopes: true,
              canChange: true,
            });
          }),
        botOn,
      ),
    timeout,
  );

  it.effect(
    "creates a private shared channel with admin's Slack account first, invites Zeke Sync, sends inviteShared, and links immediately",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* connectFull(team, team.ada, team.slack.people.ada, {
              sharedChannels: true,
              bot: { scopes: fakeSharedBotScopes },
            });
            team.slack.written.length = 0;
            team.recordedRooms.told.length = 0;

            const response = yield* team.fetchSlack(
              workspaceSlackSharedChannelsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                name: "partner-acme",
                recipientEmail: "  Alice@Partner.Example.Invalid  ",
              }),
            );
            const created = yield* expectJson(response, 200, SlackSharedChannelCreated);
            assert.strictEqual(created.channel.name, "partner-acme");
            assert.strictEqual(created.channel.visibility, "private");
            assert.isTrue(created.channel.slack?.synced);
            assert.isTrue(created.channel.slack?.botPosts);
            assert.strictEqual(
              created.channel.slack?.sharedInvite?.recipientEmail,
              "alice@partner.example.invalid",
            );
            assert.strictEqual(created.channel.slack?.sharedInvite?.status, "pending");
            assert.isNull(created.channel.slack?.sharedInvite?.resolvedAt);

            // Verify exact Slack call sequence & tokens:
            // 1. conversations.create by Ada (admin's own Slack account, private)
            // 2. conversations.invite by Ada adding Zeke Sync bot
            // 3. conversations.inviteShared by Zeke Sync bot with external_limited=true
            const botUserId = fakeBotUserId(team.slack.teams.test.id);
            const methods = team.slack.written.map((entry) => ({
              method: entry.method,
              userId: entry.userId,
            }));
            assert.deepStrictEqual(methods, [
              { method: "conversations.create", userId: team.slack.people.ada.id },
              { method: "conversations.invite", userId: team.slack.people.ada.id },
              { method: "conversations.inviteShared", userId: botUserId },
            ]);
            assert.strictEqual(team.slack.written[0]?.form["is_private"], "true");
            assert.strictEqual(team.slack.written[1]?.form["users"], botUserId);
            assert.strictEqual(
              team.slack.written[2]?.form["emails"],
              "alice@partner.example.invalid",
            );
            assert.strictEqual(team.slack.written[2]?.form["external_limited"], "true");

            // Room received SlackChanged(linksChanged: true).
            assert.isTrue(hasLinksChangedNotice(team));

            // Channel appears immediately in GET /channels with pending invite state.
            const channels = yield* getChannels(team, team.ada);
            const listed = channels.channels.find((c) => c.id === created.channel.id);
            assert.strictEqual(listed?.slack?.sharedInvite?.status, "pending");
            assert.strictEqual(
              listed?.slack?.sharedInvite?.recipientEmail,
              "alice@partner.example.invalid",
            );
          }),
        botOn,
      ),
    timeout,
  );

  it.effect(
    "names an invited company only to people of the channel who are no guests, and answers 404 to whoever can't see it",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* connectFull(team, team.ada, team.slack.people.ada, {
              sharedChannels: true,
              bot: { scopes: fakeSharedBotScopes },
            });
            const share = (name: string, visibility: "public" | "private") =>
              team
                .fetchSlack(
                  workspaceSlackSharedChannelsPath(team.workspaceId),
                  jsonRequest("POST", team.ada.token, {
                    name,
                    visibility,
                    recipientEmail: "alice@partner.example.com",
                  }),
                )
                .pipe(
                  Effect.flatMap((response) =>
                    expectJson(response, 200, SlackSharedChannelCreated),
                  ),
                  Effect.map(({ channel }) => channel.id),
                );
            const open = yield* share("partner-open", "public");
            const closed = yield* share("partner-closed", "private");
            const named = { companies: ["partner.example.com"], hasUnnamed: false };
            const unnamed = { companies: [], hasUnnamed: true };

            assert.deepInclude(yield* companiesOf(team, team.ada, open), named);
            // Linus only views it, as anyone in the workspace but a guest can.
            assert.deepInclude(yield* companiesOf(team, team.linus, open), unnamed);

            for (const [session, id] of [
              [team.linus, closed],
              [team.mary, closed],
              [team.mary, open],
            ] as const) {
              yield* expectJson(yield* readCompanies(team, session, id), 404, ChannelNotFound);
            }
            yield* expectJson(yield* readCompanies(team, team.eve, open), 404, WorkspaceNotFound);

            for (const { user } of [team.linus, team.mary]) {
              const added = yield* team.fetchSlack(
                channelMembersPath(team.workspaceId, closed),
                jsonRequest("POST", team.ada.token, { userId: user.id }),
              );
              assert.strictEqual(added.status, 200);
            }
            assert.deepInclude(yield* companiesOf(team, team.linus, closed), named);
            assert.deepInclude(yield* companiesOf(team, team.mary, closed), unnamed);
          }),
        botOn,
      ),
    timeout,
  );

  it.effect(
    "creates a public shared channel using admin account + bot join, and falls back to Zeke Sync when admin lacks a Slack account or write scope",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* connectFull(team, team.ada, team.slack.people.ada, {
              sharedChannels: true,
              bot: { scopes: fakeSharedBotScopes },
            });
            const botUserId = fakeBotUserId(team.slack.teams.test.id);

            // Public channel by Ada (who has channels:write): admin creates, bot joins, bot invitesShared.
            team.slack.written.length = 0;
            const pubRes = yield* team.fetchSlack(
              workspaceSlackSharedChannelsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                name: "partner-public",
                visibility: "public",
                recipientEmail: "pub@partner.example.invalid",
                externalLimited: false,
              }),
            );
            const pubCreated = yield* expectJson(pubRes, 200, SlackSharedChannelCreated);
            assert.strictEqual(pubCreated.channel.visibility, "public");
            // Browsing GET /public-channels as another member never leaks `sharedInvite`.
            const publicListRes = yield* team.fetchSlack(publicChannelsPath(team.workspaceId), {
              headers: bearer(team.linus.token),
            });
            const publicList = yield* expectJson(publicListRes, 200, PublicChannelList);
            const browsedPub = publicList.channels.find((c) => c.id === pubCreated.channel.id);
            assert.isDefined(browsedPub?.slack);
            assert.isUndefined(browsedPub?.slack?.sharedInvite);
            assert.deepStrictEqual(
              team.slack.written.map((e) => ({ method: e.method, userId: e.userId })),
              [
                { method: "conversations.create", userId: team.slack.people.ada.id },
                { method: "conversations.join", userId: botUserId },
                { method: "conversations.inviteShared", userId: botUserId },
              ],
            );
            assert.strictEqual(team.slack.written[0]?.form["is_private"], "false");
            assert.strictEqual(team.slack.written[2]?.form["external_limited"], "false");

            // Fallback 1: Grace (admin) has NOT connected her own Slack account -> Zeke Sync bot creates & invites.
            team.slack.written.length = 0;
            const fallbackRes = yield* team.fetchSlack(
              workspaceSlackSharedChannelsPath(team.workspaceId),
              jsonRequest("POST", team.grace.token, {
                name: "partner-fallback",
                recipientEmail: "bot@partner.example.invalid",
              }),
            );
            const fallbackCreated = yield* expectJson(fallbackRes, 200, SlackSharedChannelCreated);
            assert.strictEqual(fallbackCreated.channel.visibility, "private");
            assert.strictEqual(fallbackCreated.channel.slack?.sharedInvite?.status, "pending");
            assert.deepStrictEqual(
              team.slack.written.map((e) => ({ method: e.method, userId: e.userId })),
              [
                { method: "conversations.create", userId: botUserId },
                { method: "conversations.inviteShared", userId: botUserId },
              ],
            );

            // Fallback 2: Grace connects her own Slack account WITHOUT `groups:write` -> still falls back to Zeke Sync bot.
            yield* connectFull(team, team.grace, team.slack.people.linus, {
              purpose: "own",
              userScopes: "channels:read,groups:read,chat:write",
            });
            team.slack.written.length = 0;
            const fallbackNoScopeRes = yield* team.fetchSlack(
              workspaceSlackSharedChannelsPath(team.workspaceId),
              jsonRequest("POST", team.grace.token, {
                name: "partner-fallback-2",
                recipientEmail: "bot2@partner.example.invalid",
              }),
            );
            yield* expectJson(fallbackNoScopeRes, 200, SlackSharedChannelCreated);
            assert.deepStrictEqual(
              team.slack.written.map((e) => ({ method: e.method, userId: e.userId })),
              [
                { method: "conversations.create", userId: botUserId },
                { method: "conversations.inviteShared", userId: botUserId },
              ],
            );
          }),
        botOn,
      ),
    timeout,
  );

  it.effect(
    "maps Slack errors cleanly and archives newly created Slack channel without writing Zeke state on partial failure",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* connectFull(team, team.ada, team.slack.people.ada, {
              sharedChannels: true,
              bot: { scopes: fakeSharedBotScopes },
            });

            // Disabled -> 403 SlackSharedChannelsDisabled, zero Slack calls.
            yield* team.fetchSlack(
              workspaceSlackSharedChannelsPath(team.workspaceId),
              jsonRequest("PUT", team.ada.token, { enabled: false }),
            );
            team.slack.written.length = 0;
            const disabledRes = yield* team.fetchSlack(
              workspaceSlackSharedChannelsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                name: "partner-disabled",
                recipientEmail: "a@partner.example.invalid",
              }),
            );
            yield* expectJson(disabledRes, 403, SlackSharedChannelsDisabled);
            assert.lengthOf(team.slack.written, 0);

            // Re-enable for error-mapping tests.
            yield* team.fetchSlack(
              workspaceSlackSharedChannelsPath(team.workspaceId),
              jsonRequest("PUT", team.ada.token, { enabled: true }),
            );

            // Non-admin (Linus, Mary) -> 403 WorkspaceActionNotAllowed.
            for (const nonAdmin of [team.linus, team.mary]) {
              const nonAdminRes = yield* team.fetchSlack(
                workspaceSlackSharedChannelsPath(team.workspaceId),
                jsonRequest("POST", nonAdmin.token, {
                  name: "partner-member",
                  recipientEmail: "a@partner.example.invalid",
                }),
              );
              yield* expectJson(nonAdminRes, 403, WorkspaceActionNotAllowed);
            }

            // Zeke name taken ("general") -> 409 ChannelNameTaken before calling Slack.
            team.slack.written.length = 0;
            const zekeTakenRes = yield* team.fetchSlack(
              workspaceSlackSharedChannelsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                name: "general",
                recipientEmail: "a@partner.example.invalid",
              }),
            );
            yield* expectJson(zekeTakenRes, 409, ChannelNameTaken);
            assert.lengthOf(team.slack.written, 0);

            // Slack `name_taken` on conversations.create -> 409 ChannelNameTaken.
            team.slack.addChannel({
              id: "C0EXIST01",
              teamId: team.slack.teams.test.id,
              name: "already-in-slack",
              members: [team.slack.people.ada.id],
            });
            const slackTakenRes = yield* team.fetchSlack(
              workspaceSlackSharedChannelsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                name: "already-in-slack",
                recipientEmail: "a@partner.example.invalid",
              }),
            );
            yield* expectJson(slackTakenRes, 409, ChannelNameTaken);

            // Partial failure matrix: conversations.create succeeds, then conversations.invite
            // or conversations.inviteShared fails. Every case archives the newly created Slack
            // channel and leaves NO Zeke channel behind.
            const failureCases = [
              {
                name: "partner-paid",
                setup: () =>
                  team.slack.refuseCalls("conversations.inviteShared", "paid_teams_only"),
                cleanup: () => team.slack.refuseCalls("conversations.inviteShared", null),
                verify: (res: Response) => expectJson(res, 409, SlackSharedChannelPlanRequired),
              },
              {
                name: "partner-restricted",
                setup: () =>
                  team.slack.refuseCalls("conversations.inviteShared", "cant_share_channel"),
                cleanup: () => team.slack.refuseCalls("conversations.inviteShared", null),
                verify: (res: Response) => expectJson(res, 403, SlackSharedChannelRestricted),
              },
              {
                name: "partner-bademail",
                setup: () => team.slack.refuseCalls("conversations.inviteShared", "invalid_email"),
                cleanup: () => team.slack.refuseCalls("conversations.inviteShared", null),
                verify: (res: Response) => expectJson(res, 400, SlackSharedChannelInvalidEmail),
              },
              {
                name: "partner-noscope",
                setup: () => team.slack.refuseCalls("conversations.inviteShared", "missing_scope"),
                cleanup: () => team.slack.refuseCalls("conversations.inviteShared", null),
                verify: (res: Response) => expectJson(res, 409, SlackSharedChannelsScopesMissing),
              },
              {
                name: "partner-ratelimit",
                setup: () => team.slack.rateLimitNext("conversations.inviteShared", 30),
                cleanup: () => {},
                verify: (res: Response) => expectJson(res, 429, SlackSharedChannelTryLater),
              },
              {
                name: "partner-500",
                setup: () => team.slack.failNext("conversations.inviteShared"),
                cleanup: () => {},
                verify: (res: Response) => expectJson(res, 503, WorkspacesUnavailable),
              },
              {
                name: "partner-botinvite-fail",
                setup: () => team.slack.refuseCalls("conversations.invite", "restricted_action"),
                cleanup: () => team.slack.refuseCalls("conversations.invite", null),
                verify: (res: Response) => expectJson(res, 403, SlackSharedChannelRestricted),
              },
            ] as const;

            const channelsBefore = (yield* getChannels(team, team.ada)).channels.length;
            for (const testCase of failureCases) {
              team.slack.written.length = 0;
              testCase.setup();
              const res = yield* team.fetchSlack(
                workspaceSlackSharedChannelsPath(team.workspaceId),
                jsonRequest("POST", team.ada.token, {
                  name: testCase.name,
                  recipientEmail: "a@partner.example.invalid",
                }),
              );
              testCase.cleanup();
              yield* testCase.verify(res);

              // The newly created Slack channel was archived as rollback cleanup.
              const createdSlack = team.slack
                .allChannels()
                .find((entry) => entry.name === testCase.name);
              assert.isDefined(createdSlack);
              assert.isTrue(createdSlack?.isArchived);
              assert.isTrue(
                team.slack.written.some(
                  (entry) =>
                    entry.method === "conversations.archive" &&
                    entry.form["channel"] === createdSlack?.id,
                ),
              );
            }
            // No Zeke channel was created for any failed invite.
            assert.strictEqual(
              (yield* getChannels(team, team.ada)).channels.length,
              channelsBefore,
            );
          }),
        botOn,
      ),
    timeout,
  );

  it.effect(
    "clears waiting state on shared_channel_invite_accepted, marks declined on shared_channel_invite_declined, and clears on channel_shared with live room broadcasts",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* connectFull(team, team.ada, team.slack.people.ada, {
              sharedChannels: true,
              bot: { scopes: fakeSharedBotScopes },
            });

            // Channel 1: accepted via `shared_channel_invite_accepted`.
            const firstRes = yield* team.fetchSlack(
              workspaceSlackSharedChannelsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                name: "partner-accept",
                recipientEmail: "accept@partner.example.invalid",
              }),
            );
            const first = yield* expectJson(firstRes, 200, SlackSharedChannelCreated);
            const firstInvite = team.slack.sharedInvites.at(-1);
            assert.isDefined(firstInvite);

            team.recordedRooms.told.length = 0;
            const acceptEvent = yield* signedEventRequest(
              slackEvents.sharedChannelInvite(team.slack.teams.test.id, {
                type: "shared_channel_invite_accepted",
                inviteId: firstInvite.inviteId,
                channelId: firstInvite.channelId,
              }),
            );
            const acceptRes = yield* team.fetchSlack(slackEventsPath, acceptEvent);
            assert.strictEqual(acceptRes.status, 200);

            assert.isTrue(hasLinksChangedNotice(team));
            const afterAccept = (yield* getChannels(team, team.ada)).channels.find(
              (c) => c.id === first.channel.id,
            );
            assert.strictEqual(afterAccept?.slack?.sharedInvite?.status, "accepted");
            // A reserved domain names no company, so nobody can say who joined.
            const joined = yield* companiesOf(team, team.ada, first.channel.id);
            assert.deepInclude(joined, { companies: [], hasUnnamed: true });
            assert.isNotNull(joined.sharedChangedAt);
            assert.isNotNull(afterAccept?.slack?.sharedInvite?.resolvedAt);

            // Channel 2: `approval_required: true` keeps invite pending, then
            // `shared_channel_invite_declined` marks declined, then `channel_shared` clears to accepted.
            const secondRes = yield* team.fetchSlack(
              workspaceSlackSharedChannelsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                name: "partner-decline",
                recipientEmail: "decline@partner.example.invalid",
              }),
            );
            const second = yield* expectJson(secondRes, 200, SlackSharedChannelCreated);
            const secondInvite = team.slack.sharedInvites.at(-1);
            assert.isDefined(secondInvite);

            team.recordedRooms.told.length = 0;
            const pendingApprovalEvent = yield* signedEventRequest(
              slackEvents.sharedChannelInvite(team.slack.teams.test.id, {
                type: "shared_channel_invite_accepted",
                inviteId: secondInvite.inviteId,
                channelId: secondInvite.channelId,
                approvalRequired: true,
              }),
            );
            const pendingApprovalRes = yield* team.fetchSlack(
              slackEventsPath,
              pendingApprovalEvent,
            );
            assert.strictEqual(pendingApprovalRes.status, 200);
            assert.isFalse(hasLinksChangedNotice(team));
            assert.strictEqual(
              (yield* getChannels(team, team.ada)).channels.find((c) => c.id === second.channel.id)
                ?.slack?.sharedInvite?.status,
              "pending",
            );

            team.recordedRooms.told.length = 0;
            const declineEvent = yield* signedEventRequest(
              slackEvents.sharedChannelInvite(team.slack.teams.test.id, {
                type: "shared_channel_invite_declined",
                inviteId: secondInvite.inviteId,
                channelId: secondInvite.channelId,
              }),
            );
            const declineRes = yield* team.fetchSlack(slackEventsPath, declineEvent);
            assert.strictEqual(declineRes.status, 200);

            assert.isTrue(hasLinksChangedNotice(team));
            const afterDecline = (yield* getChannels(team, team.ada)).channels.find(
              (c) => c.id === second.channel.id,
            );
            assert.strictEqual(afterDecline?.slack?.sharedInvite?.status, "declined");
            const declined = yield* companiesOf(team, team.ada, second.channel.id);
            assert.deepInclude(declined, { companies: [], hasUnnamed: false });
            assert.isNotNull(afterDecline?.slack?.sharedInvite?.resolvedAt);

            // Later `channel_shared` confirms the channel is now shared and clears declined -> accepted.
            team.recordedRooms.told.length = 0;
            const sharedEvent = yield* signedEventRequest({
              token: "XXYYZZ",
              team_id: team.slack.teams.test.id,
              api_app_id: "A0000TEST1",
              event: {
                type: "channel_shared",
                connected_team_id: team.slack.teams.partner.id,
                channel: secondInvite.channelId,
                event_ts: "1800000500.000100",
              },
              type: "event_callback",
              event_id: `Ev${crypto.randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`,
              event_time: 1_800_000_500,
            });
            const sharedRes = yield* team.fetchSlack(slackEventsPath, sharedEvent);
            assert.strictEqual(sharedRes.status, 200);

            assert.isTrue(hasLinksChangedNotice(team));
            const afterShared = (yield* getChannels(team, team.ada)).channels.find(
              (c) => c.id === second.channel.id,
            );
            assert.strictEqual(afterShared?.slack?.sharedInvite?.status, "accepted");
            // Someone joined, though nobody there wrote a word yet.
            const shared = yield* companiesOf(team, team.ada, second.channel.id);
            assert.notDeepEqual(shared.sharedChangedAt, declined.sharedChangedAt);
          }),
        botOn,
      ),
    timeout,
  );
});
