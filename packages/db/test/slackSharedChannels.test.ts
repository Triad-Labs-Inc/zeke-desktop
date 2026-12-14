import { assert, describe, it } from "@effect/vitest";
import { slackSharedChannelBotScopes } from "@zeke/shared/slackSharedChannels";
import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { channelListQuery } from "../src/channels.ts";
import { Database, drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  addChannelMember,
  applySlackChannelEvent,
  ChannelNameInUse,
  createChannel,
  createSlackSharedChannelLink,
  createWorkspace,
  disconnectSlackWorkspace,
  findChannelAccess,
  findSlackConnection,
  findWorkspaceMember,
  finishSlackConnect,
  holdSlackConnectResult,
  listChannelsOf,
  listPublicChannels,
  listSlackChannels,
  markSlackAccountDead,
  prepareSlackSharedChannel,
  resolveSlackSharedInvite,
  setChannelMessageRetention,
  setSlackAllowSharedChannels,
  SlackSharedMissingScopes,
  SlackSharedNotConnected,
  SlackSharedNotEnabled,
  spendSlackConnectState,
  startSlackConnectAttempt,
  unlinkSlackChannel,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import {
  channels,
  slackAutoSyncs,
  slackChannels,
  slackLinks,
  slackWorkspaces,
} from "../src/schema.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import {
  analyzePlanDatabase,
  atLocalDatabase,
  atPlanDatabase,
  insertUser,
  planTestTimeout,
  timeout,
} from "./testDatabase.ts";

const baseBotScopes =
  "chat:write,chat:write.customize,channels:join,files:write,files:read,channels:read,groups:read,channels:history,groups:history,users:read";
const fullSharedBotScopes = [baseBotScopes, ...slackSharedChannelBotScopes].join(",");
const userWriteScopes = "channels:read,groups:read,chat:write,channels:write,groups:write";
const userReadOnlyScopes = "channels:read,groups:read,chat:write";

const fakeToken = (seed: number) => ({
  ciphertext: new Uint8Array([seed, 1, 2, 3]),
  iv: new Uint8Array([seed, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]),
  keyVersion: 1,
});

const connectSlack = (input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly teamId: string;
  readonly slackUserId: string;
  readonly purpose?: "workspace" | "own";
  readonly userScopes?: string;
  readonly botScopes?: string | null;
  readonly requestSharedChannels?: boolean;
  readonly tokenSeed: number;
}) =>
  Effect.gen(function* () {
    const member = yield* findWorkspaceMember({
      workspaceId: input.workspaceId,
      userId: input.userId,
    });
    const stateHash = `state-${crypto.randomUUID()}`;
    const finishHash = `finish-${crypto.randomUUID()}`;
    const started = yield* startSlackConnectAttempt(member, {
      purpose: input.purpose ?? "workspace",
      desktopBuild: "development",
      stateHash,
      ...(input.requestSharedChannels === undefined
        ? {}
        : { requestSharedChannels: input.requestSharedChannels }),
    });
    const spent = yield* spendSlackConnectState(stateHash);
    assert.isDefined(spent);
    yield* holdSlackConnectResult(spent.attemptId, {
      slackTeamId: input.teamId,
      slackTeamName: "Shared Team",
      slackUserId: input.slackUserId,
      scopes: input.userScopes ?? userWriteScopes,
      token: fakeToken(input.tokenSeed),
      finishCodeHash: finishHash,
      ...(input.botScopes === undefined || input.botScopes === null
        ? {}
        : {
            bot: {
              token: fakeToken(input.tokenSeed + 100),
              botUserId: `U0BOT${input.teamId.slice(-6)}`,
              botId: `B0BOT${input.teamId.slice(-6)}`,
              appId: "A0SHARED1",
              scopes: input.botScopes,
            },
          }),
    });
    const finished = yield* finishSlackConnect(member, finishHash);
    return { started, finished };
  });

const makeWorkspaceWithRoles = Effect.gen(function* () {
  const ownerId = yield* insertUser("Owner");
  const adminId = yield* insertUser("Admin");
  const memberId = yield* insertUser("Member");
  const guestId = yield* insertUser("Guest");
  const workspace = yield* createWorkspace({ userId: ownerId, name: "Shared Workspace" });
  yield* addWorkspaceMemberForTests({
    workspaceId: workspace.id,
    userId: adminId,
    role: "admin",
  });
  yield* addWorkspaceMemberForTests({
    workspaceId: workspace.id,
    userId: memberId,
    role: "member",
  });
  yield* addWorkspaceMemberForTests({
    workspaceId: workspace.id,
    userId: guestId,
    role: "guest",
  });
  const owner = yield* findWorkspaceMember({ workspaceId: workspace.id, userId: ownerId });
  const admin = yield* findWorkspaceMember({ workspaceId: workspace.id, userId: adminId });
  const member = yield* findWorkspaceMember({ workspaceId: workspace.id, userId: memberId });
  const guest = yield* findWorkspaceMember({ workspaceId: workspace.id, userId: guestId });
  const teamId = `T0SH${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
  return { workspaceId: workspace.id, owner, admin, member, guest, teamId };
});

const collectScanTypes = (
  node: unknown,
  table: string,
  found: Array<string> = [],
): Array<string> => {
  if (typeof node !== "object" || node === null) return found;
  if (Array.isArray(node)) {
    for (const item of node) collectScanTypes(item, table, found);
    return found;
  }
  const relation: unknown = Reflect.get(node, "Relation Name");
  const nodeType: unknown = Reflect.get(node, "Node Type");
  const indexName: unknown = Reflect.get(node, "Index Name");
  if (relation === table && typeof nodeType === "string") {
    found.push(typeof indexName === "string" ? `${nodeType}:${indexName}` : nodeType);
  }
  for (const value of Object.values(node)) {
    if (typeof value === "object" && value !== null) {
      collectScanTypes(value, table, found);
    }
  }
  return found;
};

describe("Slack Connect shared channels in @zeke/db", () => {
  it.effect(
    "stays off by default, requires bot scopes to enable, enables via incremental opt-in OAuth, and resets on team switch",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeWorkspaceWithRoles;

          // Disconnected workspace refuses toggling shared channels.
          const whenDisconnected = yield* setSlackAllowSharedChannels(team.owner, true).pipe(
            Effect.flip,
          );
          assert.instanceOf(whenDisconnected, SlackSharedNotConnected);

          // Normal workspace connect (base bot scopes only): shared channels stay off and lack scopes.
          const first = yield* connectSlack({
            workspaceId: team.workspaceId,
            userId: team.owner.userId,
            teamId: team.teamId,
            slackUserId: "U0OWNER1",
            botScopes: baseBotScopes,
            tokenSeed: 1,
          });
          assert.isFalse(first.started.allowSharedChannels);
          assert.isFalse(first.started.botHasSharedChannelScopes);

          const beforeOptIn = yield* findSlackConnection(team.owner);
          assert.isFalse(beforeOptIn.workspace?.allowSharedChannels);
          assert.isFalse(beforeOptIn.workspace?.hasSharedChannelScopes);

          // Non-admins cannot toggle shared channels.
          for (const nonAdmin of [team.member, team.guest]) {
            const refused = yield* setSlackAllowSharedChannels(nonAdmin, true).pipe(Effect.flip);
            assert.instanceOf(refused, WorkspaceRoleNotAllowed);
          }

          // Enabling before granting Slack Connect bot scopes fails with SlackSharedMissingScopes.
          const missingScopes = yield* setSlackAllowSharedChannels(team.owner, true).pipe(
            Effect.flip,
          );
          assert.instanceOf(missingScopes, SlackSharedMissingScopes);

          // Incremental opt-in OAuth with `requestSharedChannels: true` grants scopes and turns it on.
          yield* connectSlack({
            workspaceId: team.workspaceId,
            userId: team.owner.userId,
            teamId: team.teamId,
            slackUserId: "U0OWNER1",
            botScopes: fullSharedBotScopes,
            requestSharedChannels: true,
            tokenSeed: 2,
          });
          const afterOptIn = yield* findSlackConnection(team.owner);
          assert.isTrue(afterOptIn.workspace?.allowSharedChannels);
          assert.isTrue(afterOptIn.workspace?.hasSharedChannelScopes);

          // Admin can disable and re-enable without reconnecting while bot still holds scopes.
          const disabled = yield* setSlackAllowSharedChannels(team.admin, false);
          assert.isTrue(disabled.changed);
          const disabledAgain = yield* setSlackAllowSharedChannels(team.admin, false);
          assert.isFalse(disabledAgain.changed);
          assert.isFalse((yield* findSlackConnection(team.admin)).workspace?.allowSharedChannels);

          const reenabled = yield* setSlackAllowSharedChannels(team.admin, true);
          assert.isTrue(reenabled.changed);
          assert.isTrue((yield* findSlackConnection(team.admin)).workspace?.allowSharedChannels);

          // Disconnect + reconnect to the SAME team with base bot scopes resets `allowSharedChannels` to false.
          yield* disconnectSlackWorkspace(team.owner);
          yield* connectSlack({
            workspaceId: team.workspaceId,
            userId: team.owner.userId,
            teamId: team.teamId,
            slackUserId: "U0OWNER1",
            botScopes: baseBotScopes,
            tokenSeed: 3,
          });
          const afterSameTeamReconnect = yield* findSlackConnection(team.owner);
          assert.isFalse(afterSameTeamReconnect.workspace?.allowSharedChannels);
          assert.isFalse(afterSameTeamReconnect.workspace?.hasSharedChannelScopes);

          // Re-opt-in, then switch to a different Slack team: also resets `allowSharedChannels` to false.
          yield* connectSlack({
            workspaceId: team.workspaceId,
            userId: team.owner.userId,
            teamId: team.teamId,
            slackUserId: "U0OWNER1",
            botScopes: fullSharedBotScopes,
            requestSharedChannels: true,
            tokenSeed: 4,
          });
          assert.isTrue((yield* findSlackConnection(team.owner)).workspace?.allowSharedChannels);
          const otherTeamId = `T0SH${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
          yield* disconnectSlackWorkspace(team.owner);
          yield* connectSlack({
            workspaceId: team.workspaceId,
            userId: team.owner.userId,
            teamId: otherTeamId,
            slackUserId: "U0OTHER1",
            botScopes: baseBotScopes,
            tokenSeed: 5,
          });
          const afterSwitch = yield* findSlackConnection(team.owner);
          assert.isFalse(afterSwitch.workspace?.allowSharedChannels);
          assert.isFalse(afterSwitch.workspace?.hasSharedChannelScopes);
        }),
      ),
    timeout,
  );

  it.effect(
    "enforces roles, enabled flag, scopes, name clashes, and picks admin vs Zeke Sync creator in prepareSlackSharedChannel",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeWorkspaceWithRoles;
          yield* connectSlack({
            workspaceId: team.workspaceId,
            userId: team.owner.userId,
            teamId: team.teamId,
            slackUserId: "U0OWNER2",
            userScopes: userWriteScopes,
            botScopes: fullSharedBotScopes,
            requestSharedChannels: false,
            tokenSeed: 10,
          });

          // Disabled until turned on.
          const disabled = yield* prepareSlackSharedChannel(team.owner, {
            name: "partner-acme",
            visibility: "private",
          }).pipe(Effect.flip);
          assert.instanceOf(disabled, SlackSharedNotEnabled);

          yield* setSlackAllowSharedChannels(team.owner, true);

          // Non-admins refused.
          const asMember = yield* prepareSlackSharedChannel(team.member, {
            name: "partner-acme",
            visibility: "private",
          }).pipe(Effect.flip);
          assert.instanceOf(asMember, WorkspaceRoleNotAllowed);

          // Zeke channel name already taken fails before Slack is ever called.
          yield* createChannel(team.owner, { name: "taken-name", visibility: "private" });
          const taken = yield* prepareSlackSharedChannel(team.owner, {
            name: "taken-name",
            visibility: "private",
          }).pipe(Effect.flip);
          assert.instanceOf(taken, ChannelNameInUse);

          // Owner has connected Slack with `groups:write` and `channels:write` -> adminCreator set.
          const forOwner = yield* prepareSlackSharedChannel(team.owner, {
            name: "partner-acme",
            visibility: "private",
          });
          assert.strictEqual(forOwner.adminCreator?.slackUserId, "U0OWNER2");
          assert.isTrue(forOwner.botCanCreate);

          // Admin has NO connected Slack account -> adminCreator is null, Zeke Sync fallback enabled.
          const forAdminNoSlack = yield* prepareSlackSharedChannel(team.admin, {
            name: "partner-acme",
            visibility: "private",
          });
          assert.isNull(forAdminNoSlack.adminCreator);
          assert.isTrue(forAdminNoSlack.botCanCreate);

          // Admin connects own Slack WITHOUT `groups:write` -> still falls back to Zeke Sync.
          yield* connectSlack({
            workspaceId: team.workspaceId,
            userId: team.admin.userId,
            teamId: team.teamId,
            slackUserId: "U0ADMIN2",
            purpose: "own",
            userScopes: userReadOnlyScopes,
            tokenSeed: 11,
          });
          const forAdminReadOnly = yield* prepareSlackSharedChannel(team.admin, {
            name: "partner-acme",
            visibility: "private",
          });
          assert.isNull(forAdminReadOnly.adminCreator);
          assert.isTrue(forAdminReadOnly.botCanCreate);
        }),
      ),
    timeout,
  );

  it.effect(
    "creates a linked shared channel with pending invite and transitions on accepted, declined, and channel_shared events",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeWorkspaceWithRoles;
          yield* connectSlack({
            workspaceId: team.workspaceId,
            userId: team.owner.userId,
            teamId: team.teamId,
            slackUserId: "U0OWNER3",
            botScopes: fullSharedBotScopes,
            requestSharedChannels: true,
            tokenSeed: 20,
          });

          const made = yield* createSlackSharedChannelLink(team.owner, {
            slackChannelId: "C0SHARED01",
            name: "partner-acme",
            visibility: "private",
            slackInviteId: "I0INVITE01",
            recipientEmail: "alice@partner.example.invalid",
            creatorSlackUserId: "U0OWNER3",
            botMember: true,
            slackCreatedAt: new Date("2026-12-01T00:00:00Z"),
            withBot: true,
          });

          assert.strictEqual(made.channel.name, "partner-acme");
          assert.strictEqual(made.channel.visibility, "private");
          assert.isTrue(made.channel.slack?.synced);
          assert.isTrue(made.channel.slack?.botPosts);
          assert.isNull(made.channel.slack?.history);
          assert.strictEqual(
            made.channel.slack?.sharedInvite?.recipientEmail,
            "alice@partner.example.invalid",
          );
          assert.strictEqual(made.channel.slack?.sharedInvite?.status, "pending");
          assert.isNull(made.channel.slack?.sharedInvite?.resolvedAt);

          // Visible on both `listChannelsOf` and `listSlackChannels`, and never exposes Slack invite id.
          const listed = yield* listChannelsOf(team.owner, { slackBot: true });
          const listedShared = listed.find((c) => c.id === made.channelId);
          assert.strictEqual(listedShared?.slack?.sharedInvite?.status, "pending");
          const slackPage = yield* listSlackChannels(team.owner, {
            query: "",
            after: null,
            limit: 50,
            withBot: true,
          });
          const slackRow = slackPage.channels.find((row) => row.name === "partner-acme");
          assert.isTrue(slackRow?.isShared);
          assert.strictEqual(slackRow?.link?.sharedInvite?.status, "pending");
          assert.strictEqual(
            slackRow?.link?.sharedInvite?.recipientEmail,
            "alice@partner.example.invalid",
          );

          // `shared_channel_invite_accepted` resolves pending -> accepted and sets resolvedAt.
          const accepted = yield* resolveSlackSharedInvite({
            teamId: team.teamId,
            slackInviteId: "I0INVITE01",
            slackChannelId: "C0SHARED01",
            outcome: "accepted",
          });
          assert.isTrue(accepted?.changed);
          assert.isTrue(accepted?.linksChanged);

          const afterAccept = (yield* listChannelsOf(team.owner)).find(
            (c) => c.id === made.channelId,
          );
          assert.strictEqual(afterAccept?.slack?.sharedInvite?.status, "accepted");
          assert.isNotNull(afterAccept?.slack?.sharedInvite?.resolvedAt);

          // Repeat accepted event is idempotent (changed: false).
          const repeatAccept = yield* resolveSlackSharedInvite({
            teamId: team.teamId,
            slackInviteId: "I0INVITE01",
            outcome: "accepted",
          });
          assert.isFalse(repeatAccept?.changed);

          // Late declined event never overwrites an already-accepted invite.
          const lateDecline = yield* resolveSlackSharedInvite({
            teamId: team.teamId,
            slackInviteId: "I0INVITE01",
            slackChannelId: "C0SHARED01",
            outcome: "declined",
          });
          assert.isFalse(lateDecline?.changed);
          assert.strictEqual(
            (yield* listChannelsOf(team.owner)).find((c) => c.id === made.channelId)?.slack
              ?.sharedInvite?.status,
            "accepted",
          );

          // Second shared channel: declined -> then `channel_shared` event clears it to accepted.
          const second = yield* createSlackSharedChannelLink(team.owner, {
            slackChannelId: "C0SHARED02",
            name: "partner-beta",
            visibility: "public",
            slackInviteId: "I0INVITE02",
            recipientEmail: "bob@beta.example.invalid",
            creatorSlackUserId: null,
            botMember: true,
            slackCreatedAt: new Date("2026-12-01T00:05:00Z"),
            withBot: true,
          });
          // Unmatched `slackInviteId` NEVER mutates a different invite on the same channel.
          const unrelatedDecline = yield* resolveSlackSharedInvite({
            teamId: team.teamId,
            slackInviteId: "I0UNRELATED",
            slackChannelId: "C0SHARED02",
            outcome: "declined",
          });
          assert.isFalse(unrelatedDecline?.changed);
          assert.strictEqual(
            (yield* listChannelsOf(team.owner)).find((c) => c.id === second.channelId)?.slack
              ?.sharedInvite?.status,
            "pending",
          );

          // Privacy checks:
          // 1. `listPublicChannels` never exposes `sharedInvite` when browsing public channels.
          const publicBrowse = yield* listPublicChannels(team.member, { slackBot: true });
          const browsedSecond = publicBrowse.find((c) => c.id === second.channelId);
          assert.isDefined(browsedSecond?.slack);
          assert.isUndefined(browsedSecond?.slack?.sharedInvite);

          // 2. A guest added to a shared channel never receives `sharedInvite`.
          const ownerSecondAccess = yield* findChannelAccess(team.owner, second.channelId);
          yield* addChannelMember(ownerSecondAccess, team.guest.userId);
          const guestChannels = yield* listChannelsOf(team.guest, { slackBot: true });
          const guestSecond = guestChannels.find((c) => c.id === second.channelId);
          assert.isDefined(guestSecond?.slack);
          assert.isUndefined(guestSecond?.slack?.sharedInvite);

          // 3. `listSlackChannels` for a non-admin member not in a public channel omits `sharedInvite`.
          const memberSlackRows = yield* listSlackChannels(team.member, {
            query: "",
            after: null,
            limit: 50,
            withBot: true,
          });
          const memberSecondRow = memberSlackRows.channels.find(
            (row) => row.name === "partner-beta",
          );
          assert.isDefined(memberSecondRow?.link);
          assert.isUndefined(memberSecondRow?.link?.sharedInvite);

          // Declined via exact inviteId, then cleared via `channel_shared`.
          const declined = yield* resolveSlackSharedInvite({
            teamId: team.teamId,
            slackInviteId: "I0INVITE02",
            outcome: "declined",
          });
          assert.isTrue(declined?.changed);
          assert.strictEqual(
            (yield* listChannelsOf(team.owner)).find((c) => c.id === second.channelId)?.slack
              ?.sharedInvite?.status,
            "declined",
          );

          const channelShared = yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "shared", slackChannelId: "C0SHARED02", shared: true },
            eventTime: 1_800_000_200,
            withBot: true,
          });
          assert.isTrue(channelShared?.changed);
          assert.isTrue(channelShared?.linksChanged);
          assert.strictEqual(
            (yield* listChannelsOf(team.owner)).find((c) => c.id === second.channelId)?.slack
              ?.sharedInvite?.status,
            "accepted",
          );

          // Third shared channel: channelId-only fallback when slackInviteId is omitted,
          // and unlinked channels ignore late invite events.
          const third = yield* createSlackSharedChannelLink(team.owner, {
            slackChannelId: "C0SHARED03",
            name: "partner-gamma",
            visibility: "private",
            slackInviteId: "I0INVITE03",
            recipientEmail: "gamma@partner.example.invalid",
            creatorSlackUserId: "U0OWNER3",
            botMember: true,
            slackCreatedAt: null,
            withBot: true,
          });
          const fallbackResolved = yield* resolveSlackSharedInvite({
            teamId: team.teamId,
            slackChannelId: "C0SHARED03",
            outcome: "declined",
          });
          assert.isTrue(fallbackResolved?.changed);
          assert.strictEqual(
            (yield* listChannelsOf(team.owner)).find((c) => c.id === third.channelId)?.slack
              ?.sharedInvite?.status,
            "declined",
          );
          yield* unlinkSlackChannel(team.owner, third.linkId);
          const afterUnlink = yield* resolveSlackSharedInvite({
            teamId: team.teamId,
            slackInviteId: "I0INVITE03",
            outcome: "accepted",
          });
          assert.isFalse(afterUnlink?.changed);
        }),
      ),
    timeout,
  );

  it.effect(
    "reuses an existing active link cleanly if auto-sync raced on channel_created before commit",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeWorkspaceWithRoles;
          yield* connectSlack({
            workspaceId: team.workspaceId,
            userId: team.owner.userId,
            teamId: team.teamId,
            slackUserId: "U0OWNER4",
            botScopes: fullSharedBotScopes,
            requestSharedChannels: true,
            tokenSeed: 30,
          });
          const drizzle = drizzleOf(yield* Database);
          // Simulate auto-sync creating & linking the Slack channel first.
          yield* drizzle.insert(slackChannels).values({
            workspaceId: team.workspaceId,
            slackTeamId: team.teamId,
            slackChannelId: "C0RACED01",
            kind: "channel",
            name: "partner-race",
            isPrivate: false,
            isShared: false,
            isArchived: false,
            isDeleted: false,
            gone: false,
          });
          const existingChannel = yield* createChannel(team.owner, {
            name: "partner-race",
            visibility: "public",
          });
          const [existingLink] = yield* drizzle
            .insert(slackLinks)
            .values({
              workspaceId: team.workspaceId,
              channelId: existingChannel.id,
              slackChannelId: "C0RACED01",
              status: "active",
              linkedBy: team.owner.userId,
              linkedAt: sql`now()`,
              boundaryTs: "0.000000",
            })
            .returning({ id: slackLinks.id });
          assert.isDefined(existingLink);
          yield* drizzle.insert(slackAutoSyncs).values({
            workspaceId: team.workspaceId,
            slackChannelId: "C0RACED01",
            state: "synced",
            reason: "new-public",
            linkId: existingLink.id,
            channelId: existingChannel.id,
          });

          const made = yield* createSlackSharedChannelLink(team.owner, {
            slackChannelId: "C0RACED01",
            name: "partner-race",
            visibility: "public",
            slackInviteId: "I0RACED01",
            recipientEmail: "race@partner.example.invalid",
            creatorSlackUserId: "U0OWNER4",
            botMember: true,
            slackCreatedAt: null,
            withBot: true,
          });
          assert.strictEqual(made.channelId, existingChannel.id);
          assert.strictEqual(made.linkId, existingLink.id);
          assert.strictEqual(made.channel.slack?.sharedInvite?.status, "pending");

          const [autoSyncRow] = yield* drizzle
            .select({ state: slackAutoSyncs.state })
            .from(slackAutoSyncs)
            .where(
              and(
                eq(slackAutoSyncs.workspaceId, team.workspaceId),
                eq(slackAutoSyncs.slackChannelId, "C0RACED01"),
              ),
            );
          assert.strictEqual(autoSyncRow?.state, "linked");

          // Updating channel message retention preserves slack.sharedInvite in the returned channel.
          const access = yield* findChannelAccess(team.owner, made.channelId);
          assert.isDefined(access);
          const retentionResult = yield* setChannelMessageRetention(access, "90d", {
            slackBot: true,
          });
          assert.strictEqual(retentionResult.channel.slack?.sharedInvite?.status, "pending");
          assert.strictEqual(
            retentionResult.channel.slack?.sharedInvite?.recipientEmail,
            "race@partner.example.invalid",
          );

          // Automatic disconnect when the last user account dies clears allowSharedChannels.
          const dead = yield* markSlackAccountDead({
            workspaceId: team.workspaceId,
            userId: team.owner.userId,
            tokenIv: fakeToken(30).iv,
            reason: "slack",
          });
          assert.isTrue(dead.workspaceDisconnected);
          const [wsRow] = yield* drizzle
            .select({
              status: slackWorkspaces.status,
              allowSharedChannels: slackWorkspaces.allowSharedChannels,
            })
            .from(slackWorkspaces)
            .where(eq(slackWorkspaces.workspaceId, team.workspaceId));
          assert.strictEqual(wsRow?.status, "disconnected");
          assert.isFalse(wsRow?.allowSharedChannels);
          const afterDead = yield* findSlackConnection(team.owner);
          assert.isFalse(afterDead.workspace?.allowSharedChannels);
        }),
      ),
    timeout,
  );

  it.effect(
    "scans slack_shared_invites through slack_shared_invites_link_idx in channelListQuery",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeWorkspaceWithRoles;
          const drizzle = drizzleOf(yield* Database);
          yield* analyzePlanDatabase;
          const plan = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              yield* tx.execute(sql`set local enable_bitmapscan = off`);
              const result = yield* tx.execute(
                sql`explain (format json) ${channelListQuery(tx, team.workspaceId, team.owner.userId, eq(channels.workspaceId, team.workspaceId), { slackBot: true, includeSharedInvite: true }).getSQL()}`,
              );
              return result.rows;
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          const scans = collectScanTypes(plan, "slack_shared_invites");
          assert.isAtLeast(scans.length, 1);
          for (const scan of scans) {
            assert.include(scan, "slack_shared_invites_link_idx");
          }
        }),
      ),
    planTestTimeout,
  );
});
