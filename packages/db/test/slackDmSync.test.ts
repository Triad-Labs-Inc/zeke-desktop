import { assert, describe, it } from "@effect/vitest";
import { slackDmReadScopes } from "@zeke/shared/slackDms";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { Database, drizzleOf, inTransaction } from "../src/Database.ts";
import {
  addConversationPeople,
  claimSlackChannelsRead,
  ConversationNotAllowed,
  countSlackChannels,
  createWorkspace,
  disconnectOwnSlackAccount,
  disconnectSlackWorkspace,
  endSlackChannelsRead,
  findChannelAccess,
  findConversation,
  findSlackBotReader,
  findSlackBotTarget,
  findSlackConnection,
  findWorkspaceMember,
  finishSlackConnect,
  holdSlackConnectResult,
  leaveWorkspace,
  linkSlackChannel,
  listConversationsOf,
  listSlackChannels,
  markSlackAccountDead,
  markSlackAppUninstalled,
  markSlackTokensRevoked,
  NoChannelAccess,
  removeWorkspaceMember,
  sendMessage,
  setSlackAllowDmSync,
  settleSlackAutoSync,
  SlackChannelMissing,
  SlackDmAccountMissing,
  SlackDmMissingScopes,
  SlackDmRemovalInProgress,
  SlackDmSyncNotAllowed,
  SlackLinkMissing,
  spendSlackConnectState,
  startConversation,
  startSlackConnectAttempt,
  startSlackDmSync,
  stopSlackDmSync,
  unlinkSlackChannel,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import { linkPreviewUrlsIn } from "../src/linkPreviewRows.ts";
import {
  channelMembers,
  channels,
  conversationPeople,
  conversationSlackPeople,
  slackChannels,
  slackDmSyncLinks,
  slackDmSyncs,
  slackLinks,
  slackPeople,
} from "../src/schema.ts";
import { classifyDmLinks, decideDmSyncOnFinish } from "../src/slack/slackDmSync.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import {
  conversationPeopleKey,
  peopleKey,
  restoreConversations,
  splitPeopleKey,
} from "../src/workspaces.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

const dmScopes = ["channels:read", "chat:write", ...slackDmReadScopes].join(",");
const channelOnlyScopes = "channels:read,groups:read,chat:write";

const fakeToken = (seed: number) => ({
  ciphertext: new Uint8Array([seed, 1, 2, 3]),
  iv: new Uint8Array([seed, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]),
  keyVersion: 1,
});

const connectMemberSlack = (input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly teamId: string;
  readonly slackUserId: string;
  readonly purpose: "workspace" | "own";
  readonly scopes: string;
  readonly requestDms?: boolean;
  readonly tokenSeed: number;
}) =>
  Effect.gen(function* () {
    const member = yield* findWorkspaceMember({
      workspaceId: input.workspaceId,
      userId: input.userId,
    });
    const stateHash = `state-${crypto.randomUUID()}`;
    const finishHash = `finish-${crypto.randomUUID()}`;
    yield* startSlackConnectAttempt(member, {
      purpose: input.purpose,
      desktopBuild: "development",
      stateHash,
      ...(input.requestDms === undefined ? {} : { requestDms: input.requestDms }),
    });
    const spent = yield* spendSlackConnectState(stateHash);
    assert.isDefined(spent);
    const held = yield* holdSlackConnectResult(spent.attemptId, {
      slackTeamId: input.teamId,
      slackTeamName: "Fernhill",
      slackUserId: input.slackUserId,
      scopes: input.scopes,
      token: fakeToken(input.tokenSeed),
      finishCodeHash: finishHash,
    });
    assert.isTrue(held);
    return yield* finishSlackConnect(member, finishHash);
  });

const makeWorkspaceTeam = () =>
  Effect.gen(function* () {
    const ownerId = yield* insertUser("Ada");
    const memberId = yield* insertUser("Linus");
    const guestId = yield* insertUser("Mary");
    const workspace = yield* createWorkspace({ name: "Fernhill", userId: ownerId });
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
    const member = yield* findWorkspaceMember({ workspaceId: workspace.id, userId: memberId });
    const guest = yield* findWorkspaceMember({ workspaceId: workspace.id, userId: guestId });
    const teamId = `T${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    return { workspace, ownerId, memberId, guestId, owner, member, guest, teamId };
  });

const insertDmFixture = (input: {
  readonly workspaceId: string;
  readonly teamId: string;
  readonly slackChannelId: string;
  readonly kind?: "im" | "mpim";
  readonly linkedBy: string;
  readonly peopleKeyValue: string;
  readonly createdConversation?: boolean;
}) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [dmSlackChannel] = yield* drizzle
      .insert(slackChannels)
      .values({
        workspaceId: input.workspaceId,
        slackTeamId: input.teamId,
        slackChannelId: input.slackChannelId,
        kind: input.kind ?? "im",
        name: input.slackChannelId,
        isPrivate: true,
        isShared: false,
        isArchived: false,
        slackCreatedAt: new Date(),
      })
      .returning({ id: slackChannels.id });
    assert.isDefined(dmSlackChannel);
    const [conv] = yield* drizzle
      .insert(channels)
      .values({
        workspaceId: input.workspaceId,
        kind: "conversation",
        visibility: "private",
        peopleKey: input.peopleKeyValue,
        createdBy: input.linkedBy,
      })
      .returning({ id: channels.id });
    assert.isDefined(conv);
    const [link] = yield* drizzle
      .insert(slackLinks)
      .values({
        workspaceId: input.workspaceId,
        channelId: conv.id,
        slackChannelId: input.slackChannelId,
        status: "active",
        linkedBy: input.linkedBy,
        linkedAt: new Date(),
        createdConversation: input.createdConversation ?? true,
      })
      .returning({ id: slackLinks.id });
    assert.isDefined(link);
    return { dmSlackChannel, conv, link };
  });

describe("Slack DM sync schema & db operations", () => {
  it("encodes/splits mixed people_key, classifies links, and keeps 1:1 Slack-only DMs distinct from notes", () => {
    const slackId = crypto.randomUUID();
    const pureKey = peopleKey(["u_bob", "u_alice"]);
    assert.strictEqual(conversationPeopleKey({ userIds: ["u_bob", "u_alice"] }), pureKey);

    const mixedKey = conversationPeopleKey({
      userIds: ["u_bob", "u_alice"],
      slackPersonIds: [slackId],
    });
    assert.notStrictEqual(mixedKey, pureKey);

    const split = splitPeopleKey(mixedKey);
    assert.deepStrictEqual(split.userIds, ["u_alice", "u_bob"]);
    assert.deepStrictEqual(split.slackPersonIds, [slackId]);
    // Non-UUID "slack:..." strings are never treated as Slack-only person entries.
    assert.deepStrictEqual(splitPeopleKey(peopleKey(["slack:not-a-uuid", "u_alice"])), {
      userIds: ["slack:not-a-uuid", "u_alice"],
      slackPersonIds: [],
    });

    // Link previews stay off in a pure notes space, but ON in a 1:1 with a Slack-only contact.
    const notesKey = peopleKey(["u_alice"]);
    const oneToOneSlackOnlyKey = conversationPeopleKey({
      userIds: ["u_alice"],
      slackPersonIds: [slackId],
    });
    assert.deepStrictEqual(linkPreviewUrlsIn({ peopleKey: notesKey }, "https://example.com"), []);
    assert.deepStrictEqual(
      linkPreviewUrlsIn({ peopleKey: oneToOneSlackOnlyKey }, "https://example.com"),
      ["https://example.com/"],
    );

    const classified = classifyDmLinks(["l1", "l2", "l3"], new Set(["l2"]));
    assert.deepStrictEqual(classified.exclusive, ["l1", "l3"]);
    assert.deepStrictEqual(classified.shared, ["l2"]);

    // Table checks for pure OAuth finish reconciliation policy.
    assert.deepStrictEqual(
      decideDmSyncOnFinish({
        existingState: "removing",
        requestDms: true,
        allowDmSync: true,
        grantsScopes: true,
        accountSwitched: true,
      }),
      { retire: false, next: "none" },
    );
    assert.deepStrictEqual(
      decideDmSyncOnFinish({
        existingState: "active",
        requestDms: false,
        allowDmSync: true,
        grantsScopes: false,
        accountSwitched: false,
      }),
      { retire: false, next: "revoke" },
    );
    assert.deepStrictEqual(
      decideDmSyncOnFinish({
        existingState: "active",
        requestDms: false,
        allowDmSync: true,
        grantsScopes: false,
        accountSwitched: true,
      }),
      { retire: true, next: "none" },
    );
    assert.deepStrictEqual(
      decideDmSyncOnFinish({
        existingState: "active",
        requestDms: false,
        allowDmSync: true,
        grantsScopes: true,
        accountSwitched: true,
      }),
      { retire: true, next: "activate" },
    );
    assert.deepStrictEqual(
      decideDmSyncOnFinish({
        existingState: "revoked",
        requestDms: false,
        allowDmSync: true,
        grantsScopes: true,
        accountSwitched: false,
      }),
      { retire: false, next: "activate" },
    );
    assert.deepStrictEqual(
      decideDmSyncOnFinish({
        existingState: "off",
        requestDms: true,
        allowDmSync: false,
        grantsScopes: true,
        accountSwitched: false,
      }),
      { retire: false, next: "none" },
    );
  });

  it.live(
    "enforces workspace allow_dm_sync, personal opt-in (guests included), and admin toggle stop rules",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { workspace, ownerId, memberId, guestId, owner, member, guest, teamId } =
            yield* makeWorkspaceTeam();

          yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: ownerId,
            teamId,
            slackUserId: "UOWNER1",
            purpose: "workspace",
            scopes: channelOnlyScopes,
            tokenSeed: 1,
          });
          const memberFinish = yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: memberId,
            teamId,
            slackUserId: "UMEMBER1",
            purpose: "own",
            scopes: dmScopes,
            requestDms: true,
            tokenSeed: 2,
          });
          assert.isTrue(memberFinish.dmSyncActivated);

          const conn = yield* findSlackConnection(owner);
          assert.isTrue(conn.workspace?.allowDmSync);
          assert.strictEqual(conn.dmSync?.state, "off");
          assert.isFalse(conn.dmSync?.hasScopes);

          assert.instanceOf(yield* Effect.flip(startSlackDmSync(owner)), SlackDmMissingScopes);
          assert.instanceOf(yield* Effect.flip(startSlackDmSync(guest)), SlackDmAccountMissing);

          // Guests may opt in for themselves once connected with DM scopes.
          yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: guestId,
            teamId,
            slackUserId: "UGUEST1",
            purpose: "own",
            scopes: dmScopes,
            requestDms: false,
            tokenSeed: 3,
          });
          assert.strictEqual((yield* findSlackConnection(guest)).dmSync?.state, "off");
          assert.isTrue((yield* startSlackDmSync(guest)).activated);
          assert.strictEqual((yield* findSlackConnection(guest)).dmSync?.state, "active");

          // Non-admin cannot change workspace policy.
          assert.instanceOf(
            yield* Effect.flip(setSlackAllowDmSync(member, false)),
            WorkspaceRoleNotAllowed,
          );

          // Admin turning policy off stops everyone and blocks new opt-ins / dms OAuth.
          const disabled = yield* setSlackAllowDmSync(owner, false);
          assert.isTrue(disabled.changed);
          assert.strictEqual((yield* findSlackConnection(member)).dmSync?.state, "off");
          const guestAfterDisable = yield* findSlackConnection(guest);
          assert.strictEqual(guestAfterDisable.dmSync?.state, "off");
          assert.isFalse(guestAfterDisable.workspace?.allowDmSync);
          assert.instanceOf(yield* Effect.flip(startSlackDmSync(guest)), SlackDmSyncNotAllowed);
          assert.instanceOf(
            yield* Effect.flip(
              startSlackConnectAttempt(guest, {
                purpose: "own",
                desktopBuild: "development",
                stateHash: `state-${crypto.randomUUID()}`,
                requestDms: true,
              }),
            ),
            SlackDmSyncNotAllowed,
          );

          // Turning policy back on leaves everyone off until they opt in again.
          yield* setSlackAllowDmSync(owner, true);
          assert.strictEqual((yield* findSlackConnection(guest)).dmSync?.state, "off");
          yield* startSlackDmSync(guest);
          assert.strictEqual((yield* findSlackConnection(guest)).dmSync?.state, "active");
        }),
      ),
    timeout,
  );

  it.live(
    "excludes DM slack_channels strictly from channel listing, counts, linking, unlinking, auto-sync, bot, and read pruning",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { workspace, ownerId, memberId, owner, teamId } = yield* makeWorkspaceTeam();
          yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: ownerId,
            teamId,
            slackUserId: "UOWNER1",
            purpose: "workspace",
            scopes: dmScopes,
            tokenSeed: 1,
          });

          const { dmSlackChannel, link } = yield* insertDmFixture({
            workspaceId: workspace.id,
            teamId,
            slackChannelId: "D01EXCL",
            linkedBy: memberId,
            peopleKeyValue: peopleKey([ownerId, memberId]),
          });

          const page = yield* listSlackChannels(owner, { query: "", after: null, limit: 50 });
          assert.lengthOf(page.channels, 0);
          assert.strictEqual(yield* countSlackChannels(owner), 0);
          assert.instanceOf(
            yield* Effect.flip(
              linkSlackChannel(owner, {
                slackChannelRowId: dmSlackChannel.id,
                target: { kind: "new" },
              }),
            ),
            SlackChannelMissing,
          );
          assert.instanceOf(
            yield* Effect.flip(unlinkSlackChannel(owner, link.id)),
            SlackLinkMissing,
          );
          const autoSynced = yield* settleSlackAutoSync({
            workspaceId: workspace.id,
            limit: 50,
            withBot: false,
          });
          assert.lengthOf(autoSynced.made, 0);
          assert.isUndefined(
            yield* findSlackBotTarget({ workspaceId: workspace.id, linkId: link.id }),
          );
          assert.isUndefined(
            yield* findSlackBotReader({ workspaceId: workspace.id, slackChannelId: "D01EXCL" }),
          );

          // Channel reads must never mark DM rows `gone`.
          const lease = yield* claimSlackChannelsRead({ workspaceId: workspace.id, seconds: 60 });
          assert.isDefined(lease);
          yield* endSlackChannelsRead({ lease });
          const drizzle = drizzleOf(yield* Database);
          const [dmRow] = yield* drizzle
            .select({ gone: slackChannels.gone })
            .from(slackChannels)
            .where(eq(slackChannels.id, dmSlackChannel.id));
          assert.isFalse(dmRow?.gone);
        }),
      ),
    timeout,
  );

  it.live(
    "isolates pending_slack_dm conversations, refuses adding Zeke users to Slack-only DMs, and allows posting in Slack-only DMs",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { workspace, ownerId, memberId, guestId, owner, member } =
            yield* makeWorkspaceTeam();
          const drizzle = drizzleOf(yield* Database);

          // 1. Pending Slack DM between member (opted in) and owner (not opted in).
          const [pendingConv] = yield* drizzle
            .insert(channels)
            .values({
              workspaceId: workspace.id,
              kind: "conversation",
              visibility: "private",
              peopleKey: peopleKey([ownerId, memberId]),
              createdBy: memberId,
            })
            .returning({ id: channels.id });
          assert.isDefined(pendingConv);
          yield* drizzle.insert(conversationPeople).values([
            {
              channelId: pendingConv.id,
              workspaceId: workspace.id,
              userId: memberId,
              hiddenAfterSequence: -1,
              pendingSlackDm: false,
            },
            {
              channelId: pendingConv.id,
              workspaceId: workspace.id,
              userId: ownerId,
              hiddenAfterSequence: 0,
              pendingSlackDm: true,
            },
          ]);
          yield* drizzle.insert(channelMembers).values({
            channelId: pendingConv.id,
            workspaceId: workspace.id,
            userId: memberId,
          });

          assert.instanceOf(
            yield* Effect.flip(findChannelAccess(owner, pendingConv.id)),
            NoChannelAccess,
          );
          assert.isNull(yield* findConversation(owner, [memberId]));
          assert.isFalse((yield* listConversationsOf(owner)).some((c) => c.id === pendingConv.id));
          yield* inTransaction(drizzle, (tx) => restoreConversations(tx, workspace.id, ownerId));
          assert.instanceOf(
            yield* Effect.flip(findChannelAccess(owner, pendingConv.id)),
            NoChannelAccess,
          );

          // Opening a DM with member in Zeke unlocks that same conversation cleanly.
          const opened = yield* startConversation(owner, [memberId]);
          assert.isFalse(opened.created);
          assert.strictEqual(opened.conversation.id, pendingConv.id);
          assert.isTrue((yield* findChannelAccess(owner, pendingConv.id)).isInChannel);

          // 2. Group DM with 2 Zeke users (member + guest) + 1 Slack-only external person.
          const [slackPerson] = yield* drizzle
            .insert(slackPeople)
            .values({
              workspaceId: workspace.id,
              slackUserId: "UEXT1",
              slackTeamId: "TEXT999",
              name: "Dana Okafor",
              sortKey: "dana okafor",
              kind: "person",
              isExternal: true,
              companyName: "Kestrel Freight",
              deleted: false,
              match: "none",
              adminUnmatched: false,
            })
            .returning({ id: slackPeople.id });
          assert.isDefined(slackPerson);

          const [mixedConv] = yield* drizzle
            .insert(channels)
            .values({
              workspaceId: workspace.id,
              kind: "conversation",
              visibility: "private",
              peopleKey: conversationPeopleKey({
                userIds: [memberId, guestId],
                slackPersonIds: [slackPerson.id],
              }),
              createdBy: memberId,
            })
            .returning({ id: channels.id });
          assert.isDefined(mixedConv);
          yield* drizzle.insert(conversationPeople).values([
            { channelId: mixedConv.id, workspaceId: workspace.id, userId: memberId },
            { channelId: mixedConv.id, workspaceId: workspace.id, userId: guestId },
          ]);
          yield* drizzle.insert(conversationSlackPeople).values({
            channelId: mixedConv.id,
            workspaceId: workspace.id,
            slackPersonId: slackPerson.id,
          });
          yield* drizzle.insert(channelMembers).values({
            channelId: mixedConv.id,
            workspaceId: workspace.id,
            userId: memberId,
          });

          const memberAccess = yield* findChannelAccess(member, mixedConv.id);
          // Adding a Zeke user to a conversation with Slack-only participants is refused.
          assert.instanceOf(
            yield* Effect.flip(addConversationPeople(memberAccess, [ownerId], "none")),
            ConversationNotAllowed,
          );
          // Even if the other Zeke user (guest) leaves the workspace, member can still post
          // because this is a 3-person DM with Dana (a Slack-only participant), not a pure 1:1.
          yield* removeWorkspaceMember(owner, guestId);
          const sent = yield* sendMessage(memberAccess, {
            clientMessageId: crypto.randomUUID(),
            text: "Hello Dana!",
            reply: null,
          });
          assert.strictEqual(sent.message.text, "Hello Dana!");
        }),
      ),
    timeout,
  );

  it.live(
    "handles stop with removeCopies on shared vs exclusive links and blocks restart until removal completes",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { workspace, ownerId, memberId, guestId, member, guest, teamId } =
            yield* makeWorkspaceTeam();
          const drizzle = drizzleOf(yield* Database);

          yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: ownerId,
            teamId,
            slackUserId: "UOWNER1",
            purpose: "workspace",
            scopes: channelOnlyScopes,
            tokenSeed: 1,
          });
          yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: memberId,
            teamId,
            slackUserId: "UMEMBER1",
            purpose: "own",
            scopes: dmScopes,
            requestDms: true,
            tokenSeed: 2,
          });
          yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: guestId,
            teamId,
            slackUserId: "UGUEST1",
            purpose: "own",
            scopes: dmScopes,
            requestDms: true,
            tokenSeed: 3,
          });

          const { link: sharedLink } = yield* insertDmFixture({
            workspaceId: workspace.id,
            teamId,
            slackChannelId: "D01SHARED",
            linkedBy: memberId,
            peopleKeyValue: peopleKey([memberId, guestId]),
          });
          const { link: exclusiveLink } = yield* insertDmFixture({
            workspaceId: workspace.id,
            teamId,
            slackChannelId: "D02EXCL",
            linkedBy: memberId,
            peopleKeyValue: peopleKey([memberId, ownerId]),
          });

          yield* drizzle.insert(slackDmSyncLinks).values([
            {
              workspaceId: workspace.id,
              userId: memberId,
              linkId: sharedLink.id,
              slackChannelId: "D01SHARED",
              state: "active",
            },
            {
              workspaceId: workspace.id,
              userId: guestId,
              linkId: sharedLink.id,
              slackChannelId: "D01SHARED",
              state: "active",
            },
            {
              workspaceId: workspace.id,
              userId: memberId,
              linkId: exclusiveLink.id,
              slackChannelId: "D02EXCL",
              state: "active",
            },
          ]);

          const stopped = yield* stopSlackDmSync(member, { removeCopies: true });
          assert.isTrue(stopped.changed);
          assert.isTrue(stopped.linksChanged);
          assert.isTrue(stopped.removing);
          const status = (yield* findSlackConnection(member)).dmSync;
          assert.strictEqual(status?.state, "removing");
          assert.strictEqual(status?.removingConversations, 1);
          assert.instanceOf(yield* Effect.flip(startSlackDmSync(member)), SlackDmRemovalInProgress);

          const [sharedAfter] = yield* drizzle
            .select({ status: slackLinks.status })
            .from(slackLinks)
            .where(eq(slackLinks.id, sharedLink.id));
          const [exclusiveAfter] = yield* drizzle
            .select({ status: slackLinks.status })
            .from(slackLinks)
            .where(eq(slackLinks.id, exclusiveLink.id));
          assert.strictEqual(sharedAfter?.status, "active");
          assert.strictEqual(exclusiveAfter?.status, "unlinked");

          // Guest disconnecting own account with removeCopies: true now owns sharedLink exclusively.
          yield* disconnectOwnSlackAccount(guest, { removeCopies: true });
          const guestStatus = (yield* findSlackConnection(guest)).dmSync;
          assert.strictEqual(guestStatus?.state, "removing");
          assert.strictEqual(guestStatus?.removingConversations, 1);
          const [sharedNowUnlinked] = yield* drizzle
            .select({ status: slackLinks.status })
            .from(slackLinks)
            .where(eq(slackLinks.id, sharedLink.id));
          assert.strictEqual(sharedNowUnlinked?.status, "unlinked");
        }),
      ),
    timeout,
  );

  it.live(
    "serializes concurrent removeWorkspaceMember and stopSlackDmSync on a shared DM link",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { workspace, ownerId, memberId, guestId, owner, member, teamId } =
            yield* makeWorkspaceTeam();
          const drizzle = drizzleOf(yield* Database);

          yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: ownerId,
            teamId,
            slackUserId: "UOWNER1",
            purpose: "workspace",
            scopes: channelOnlyScopes,
            tokenSeed: 1,
          });
          yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: memberId,
            teamId,
            slackUserId: "UMEMBER1",
            purpose: "own",
            scopes: dmScopes,
            requestDms: true,
            tokenSeed: 2,
          });
          yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: guestId,
            teamId,
            slackUserId: "UGUEST1",
            purpose: "own",
            scopes: dmScopes,
            requestDms: true,
            tokenSeed: 3,
          });

          const { link: sharedLink } = yield* insertDmFixture({
            workspaceId: workspace.id,
            teamId,
            slackChannelId: "D01RACE",
            linkedBy: memberId,
            peopleKeyValue: peopleKey([memberId, guestId]),
          });
          yield* drizzle.insert(slackDmSyncLinks).values([
            {
              workspaceId: workspace.id,
              userId: memberId,
              linkId: sharedLink.id,
              slackChannelId: "D01RACE",
              state: "active",
            },
            {
              workspaceId: workspace.id,
              userId: guestId,
              linkId: sharedLink.id,
              slackChannelId: "D01RACE",
              state: "active",
            },
          ]);

          // Race removing guest while member stops DM sync simultaneously.
          yield* Effect.all(
            [
              removeWorkspaceMember(owner, guestId),
              stopSlackDmSync(member, { removeCopies: false }),
            ],
            { concurrency: "unbounded" },
          );

          const [linkAfter] = yield* drizzle
            .select({ status: slackLinks.status })
            .from(slackLinks)
            .where(eq(slackLinks.id, sharedLink.id));
          assert.strictEqual(linkAfter?.status, "unlinked");

          const remainingLinks = yield* drizzle
            .select({ linkId: slackDmSyncLinks.linkId })
            .from(slackDmSyncLinks)
            .where(eq(slackDmSyncLinks.linkId, sharedLink.id));
          assert.lengthOf(remainingLinks, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "resets discovery/links when switching Slack accounts and revokes active sync if OAuth drops DM scopes",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { workspace, ownerId, memberId, member, teamId } = yield* makeWorkspaceTeam();
          const drizzle = drizzleOf(yield* Database);

          yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: ownerId,
            teamId,
            slackUserId: "UOWNER1",
            purpose: "workspace",
            scopes: channelOnlyScopes,
            tokenSeed: 1,
          });
          yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: memberId,
            teamId,
            slackUserId: "UMEMBER1",
            purpose: "own",
            scopes: dmScopes,
            requestDms: true,
            tokenSeed: 2,
          });

          // Simulate completed discovery with a cursor and an exclusive DM link on UMEMBER1.
          const { link: oldLink } = yield* insertDmFixture({
            workspaceId: workspace.id,
            teamId,
            slackChannelId: "D01OLDACC",
            linkedBy: memberId,
            peopleKeyValue: peopleKey([memberId, ownerId]),
          });
          yield* drizzle.insert(slackDmSyncLinks).values({
            workspaceId: workspace.id,
            userId: memberId,
            linkId: oldLink.id,
            slackChannelId: "D01OLDACC",
            state: "active",
          });
          yield* drizzle
            .update(slackDmSyncs)
            .set({
              discoveryDue: false,
              discoveryDone: true,
              cursor: "stale-cursor",
              completedAt: new Date(),
            })
            .where(
              and(eq(slackDmSyncs.workspaceId, workspace.id), eq(slackDmSyncs.userId, memberId)),
            );

          // 1. Switching to a different Slack user WITH DM scopes retires UMEMBER1's link & resets discovery!
          const switched = yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: memberId,
            teamId,
            slackUserId: "UMEMBER2",
            purpose: "own",
            scopes: dmScopes,
            requestDms: false,
            tokenSeed: 3,
          });
          assert.isTrue(switched.dmSyncActivated);
          const [oldLinkAfter] = yield* drizzle
            .select({ status: slackLinks.status })
            .from(slackLinks)
            .where(eq(slackLinks.id, oldLink.id));
          assert.strictEqual(oldLinkAfter?.status, "unlinked");
          const [syncAfterSwitch] = yield* drizzle
            .select({
              state: slackDmSyncs.state,
              discoveryDue: slackDmSyncs.discoveryDue,
              discoveryDone: slackDmSyncs.discoveryDone,
              cursor: slackDmSyncs.cursor,
              completedAt: slackDmSyncs.completedAt,
            })
            .from(slackDmSyncs)
            .where(
              and(eq(slackDmSyncs.workspaceId, workspace.id), eq(slackDmSyncs.userId, memberId)),
            );
          assert.strictEqual(syncAfterSwitch?.state, "active");
          assert.isTrue(syncAfterSwitch?.discoveryDue);
          assert.isFalse(syncAfterSwitch?.discoveryDone);
          assert.isNull(syncAfterSwitch?.cursor);
          assert.isNull(syncAfterSwitch?.completedAt);

          // 2. Reconnecting the SAME Slack user (UMEMBER2) WITHOUT DM scopes marks sync revoked (permission).
          const droppedScopes = yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: memberId,
            teamId,
            slackUserId: "UMEMBER2",
            purpose: "own",
            scopes: channelOnlyScopes,
            requestDms: false,
            tokenSeed: 4,
          });
          assert.isFalse(droppedScopes.dmSyncActivated);
          const statusAfterDrop = (yield* findSlackConnection(member)).dmSync;
          assert.strictEqual(statusAfterDrop?.state, "revoked");
          assert.strictEqual(statusAfterDrop?.revokedReason, "permission");
          assert.isFalse(statusAfterDrop?.hasScopes);

          // 3. Reconnecting UMEMBER2 WITH DM scopes restores active sync automatically.
          const restored = yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: memberId,
            teamId,
            slackUserId: "UMEMBER2",
            purpose: "own",
            scopes: dmScopes,
            requestDms: false,
            tokenSeed: 5,
          });
          assert.isTrue(restored.dmSyncActivated);
          assert.strictEqual((yield* findSlackConnection(member)).dmSync?.state, "active");

          // 4. Switching to a third Slack user (UMEMBER3) WITHOUT DM scopes cleanly turns sync off.
          const switchedWithoutScopes = yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: memberId,
            teamId,
            slackUserId: "UMEMBER3",
            purpose: "own",
            scopes: channelOnlyScopes,
            requestDms: false,
            tokenSeed: 6,
          });
          assert.isFalse(switchedWithoutScopes.dmSyncActivated);
          const statusAfterThird = (yield* findSlackConnection(member)).dmSync;
          assert.strictEqual(statusAfterThird?.state, "off");
          assert.isFalse(statusAfterThird?.hasScopes);
        }),
      ),
    timeout,
  );

  it.live(
    "handles token revocation, dead tokens, app uninstall, leaving workspace, and workspace disconnect",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { workspace, ownerId, memberId, guestId, owner, member, guest, teamId } =
            yield* makeWorkspaceTeam();
          const drizzle = drizzleOf(yield* Database);

          yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: ownerId,
            teamId,
            slackUserId: "UOWNER1",
            purpose: "workspace",
            scopes: channelOnlyScopes,
            tokenSeed: 1,
          });
          yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: memberId,
            teamId,
            slackUserId: "UMEMBER1",
            purpose: "own",
            scopes: dmScopes,
            requestDms: true,
            tokenSeed: 2,
          });
          yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: guestId,
            teamId,
            slackUserId: "UGUEST1",
            purpose: "own",
            scopes: dmScopes,
            requestDms: true,
            tokenSeed: 3,
          });

          // tokens_revoked marks member's DM sync revoked (account).
          yield* markSlackTokensRevoked({ teamId, slackUserIds: ["UMEMBER1"] });
          const memberRevoked = (yield* findSlackConnection(member)).dmSync;
          assert.strictEqual(memberRevoked?.state, "revoked");
          assert.strictEqual(memberRevoked?.revokedReason, "account");

          // markSlackAccountDead marks guest's DM sync revoked (account).
          yield* markSlackAccountDead({
            workspaceId: workspace.id,
            userId: guestId,
            tokenIv: fakeToken(3).iv,
            reason: "unreadable",
          });
          const guestDead = (yield* findSlackConnection(guest)).dmSync;
          assert.strictEqual(guestDead?.state, "revoked");
          assert.strictEqual(guestDead?.revokedReason, "account");

          // Reconnect member, then verify leaveWorkspace cleans up their rows via takeSlackTokensOf.
          yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: memberId,
            teamId,
            slackUserId: "UMEMBER1",
            purpose: "own",
            scopes: dmScopes,
            requestDms: true,
            tokenSeed: 4,
          });
          yield* leaveWorkspace(member);
          const leftRows = yield* drizzle
            .select({ state: slackDmSyncs.state })
            .from(slackDmSyncs)
            .where(
              and(eq(slackDmSyncs.workspaceId, workspace.id), eq(slackDmSyncs.userId, memberId)),
            );
          assert.lengthOf(leftRows, 0);

          // Reconnect guest & verify markSlackAppUninstalled marks active DM syncs revoked.
          yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: guestId,
            teamId,
            slackUserId: "UGUEST1",
            purpose: "own",
            scopes: dmScopes,
            requestDms: true,
            tokenSeed: 5,
          });
          yield* markSlackAppUninstalled({ teamId });
          const [guestRowAfterUninstall] = yield* drizzle
            .select({ state: slackDmSyncs.state, revokedReason: slackDmSyncs.revokedReason })
            .from(slackDmSyncs)
            .where(
              and(eq(slackDmSyncs.workspaceId, workspace.id), eq(slackDmSyncs.userId, guestId)),
            );
          assert.strictEqual(guestRowAfterUninstall?.state, "revoked");
          assert.strictEqual(guestRowAfterUninstall?.revokedReason, "account");

          // Reconnect workspace and disconnect -> findSlackConnection().dmSync returns null.
          yield* connectMemberSlack({
            workspaceId: workspace.id,
            userId: ownerId,
            teamId,
            slackUserId: "UOWNER1",
            purpose: "workspace",
            scopes: dmScopes,
            tokenSeed: 6,
          });
          yield* disconnectSlackWorkspace(owner);
          assert.isNull((yield* findSlackConnection(owner)).dmSync);
        }),
      ),
    timeout,
  );
});
