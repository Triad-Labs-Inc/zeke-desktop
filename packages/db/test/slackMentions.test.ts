import { assert, describe, it } from "@effect/vitest";
import { personToken } from "@zeke/shared/mentionTokens";
import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  addChannelMember,
  createChannel,
  createWorkspace,
  Database,
  editMessage,
  findChannelAccess,
  findSlackPersonPicture,
  findWorkspaceMember,
  finishSlackConnect,
  holdSlackConnectResult,
  linkSlackChannel,
  listChannelCompanies,
  listChannelSlackPeople,
  listConversationsOf,
  listMessagesBefore,
  NoChannelAccess,
  sendMessage,
  spendSlackConnectState,
  startSlackConnectAttempt,
  unlinkSlackChannel,
} from "../src/index.ts";
import {
  channelMembers,
  channels,
  conversationPeople,
  conversationSlackPeople,
  messageMentions,
  messages,
  slackChannelMembers,
  slackChannels,
  slackPeople,
  slackSharedInvites,
  threadReads,
  workspaceMembers,
  type WorkspaceRole,
} from "../src/schema.ts";
import { listChannelCompaniesStatement } from "../src/slack/slackChannelCompanies.ts";
import {
  channelSlackMessageWindow,
  listChannelSlackPeopleStatement,
  mentionableChannelSlackPeopleStatement,
} from "../src/slack/slackChannelPeople.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import { conversationPeopleKey } from "../src/workspaces.ts";
import {
  analyzePlanDatabase,
  atLocalDatabase,
  atPlanDatabase,
  insertUser,
  planTestTimeout,
  timeout,
} from "./testDatabase.ts";

/**
 * Mentioning Slack-only people from Zeke against the real local Postgres:
 * linked named channels, Slack-bridged DMs, external Slack Connect privacy
 * isolation, guest isolation (reads, writes, and avatars), `listChannelSlackPeople`
 * filtering/ordering, and query-plan assertions.
 */

const fakeSlackToken = {
  ciphertext: new Uint8Array([7, 7, 7]),
  iv: new Uint8Array(12).fill(7),
  keyVersion: 1,
};

const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const add = (name: string, role: WorkspaceRole = "member") =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
      return userId;
    });
  const ada = yield* add("Ada");
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    memberOf(userId).pipe(Effect.flatMap((member) => findChannelAccess(member, channelId)));
  return { workspaceId: workspace.id, owner, ada, add, memberOf, accessOf };
});

interface SlackPersonFixture {
  readonly forgotten?: boolean;
  readonly deleted?: boolean;
  readonly kind?: "person" | "app";
  readonly isExternal?: boolean;
  readonly companyName?: string | null;
  readonly slackTeamId?: string | null;
  readonly imageUrl?: string | null;
  readonly matchedUserId?: string | null;
  readonly fullMember?: boolean | null;
  readonly isGuest?: boolean | null;
  readonly slackUserId?: string | null;
}

const insertSlackPerson = (workspaceId: string, name: string, opts: SlackPersonFixture = {}) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const slackUserId =
      opts.slackUserId !== undefined
        ? opts.slackUserId
        : `U${crypto.randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase()}`;
    const [row] = yield* drizzle
      .insert(slackPeople)
      .values({
        workspaceId,
        slackUserId,
        botId: slackUserId === null ? `B${crypto.randomUUID().slice(0, 8).toUpperCase()}` : null,
        slackTeamId: opts.slackTeamId ?? null,
        name,
        sortKey: name.toLowerCase(),
        kind: opts.kind ?? "person",
        isExternal: opts.isExternal ?? false,
        companyName: opts.companyName ?? null,
        imageUrl: opts.imageUrl ?? null,
        deleted: opts.deleted ?? false,
        fullMember: opts.fullMember !== undefined ? opts.fullMember : !(opts.isExternal ?? false),
        isGuest: opts.isGuest ?? false,
        matchedUserId: opts.matchedUserId ?? null,
        match: opts.matchedUserId ? "admin" : "none",
        adminUnmatched: false,
        ...(opts.forgotten ? { forgottenAt: new Date() } : {}),
      })
      .returning({ id: slackPeople.id })
      .pipe(Effect.mapError(toDatabaseError));
    return row?.id ?? "";
  });

const connectSlackAccount = (
  member: Effect.Success<ReturnType<typeof findWorkspaceMember>>,
  input: {
    readonly purpose: "workspace" | "own";
    readonly slackTeamId: string;
    readonly slackUserId: string;
    readonly scopes?: string;
  },
) =>
  Effect.gen(function* () {
    const stateHash = `state-${crypto.randomUUID()}`;
    yield* startSlackConnectAttempt(member, {
      purpose: input.purpose,
      desktopBuild: "development",
      stateHash,
    });
    const spent = yield* spendSlackConnectState(stateHash);
    const finishCodeHash = `finish-${crypto.randomUUID()}`;
    yield* holdSlackConnectResult(spent?.attemptId ?? "", {
      slackTeamId: input.slackTeamId,
      slackTeamName: "Example Team",
      slackUserId: input.slackUserId,
      scopes: input.scopes ?? "channels:read,groups:read,chat:write",
      token: fakeSlackToken,
      finishCodeHash,
    });
    yield* finishSlackConnect(member, finishCodeHash);
  });

const linkChannelToSlack = (
  team: Effect.Success<typeof makeTeam>,
  channelId: string,
  options: {
    readonly slackTeamId?: string;
    readonly isShared?: boolean;
    readonly isPrivate?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const slackTeamId =
      options.slackTeamId ?? `T0MENT${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
    const slackChannelId = `C0MENT${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
    const owner = yield* team.memberOf(team.owner);
    if (options.slackTeamId === undefined) {
      yield* connectSlackAccount(owner, {
        purpose: "workspace",
        slackTeamId,
        slackUserId: "U0000OWN01",
      });
    }
    const drizzle = drizzleOf(yield* Database);
    const [slackChannelRow] = yield* drizzle
      .insert(slackChannels)
      .values({
        workspaceId: team.workspaceId,
        slackTeamId,
        slackChannelId,
        name: `linked-${slackChannelId.toLowerCase()}`,
        kind: "channel",
        isPrivate: options.isPrivate ?? false,
        isShared: options.isShared ?? false,
        isArchived: false,
        isDeleted: false,
        gone: false,
        botMember: true,
      })
      .returning({ id: slackChannels.id })
      .pipe(Effect.mapError(toDatabaseError));
    if (options.isPrivate === true) {
      yield* drizzle
        .insert(slackChannelMembers)
        .values({
          workspaceId: team.workspaceId,
          slackChannelId,
          slackUserId: "U0000OWN01",
        })
        .pipe(Effect.mapError(toDatabaseError));
    }
    const linked = yield* linkSlackChannel(owner, {
      slackChannelRowId: slackChannelRow?.id ?? "",
      target: { kind: "existing", channelId },
    });
    return { slackTeamId, slackChannelId, linkId: linked.linkId };
  });

const insertSlackMessage = (input: {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly sequence: number;
  readonly text: string;
  readonly slackAuthorId: string | null;
  readonly slackPeopleMentions?: ReadonlyArray<string>;
}) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .insert(messages)
      .values({
        workspaceId: input.workspaceId,
        channelId: input.channelId,
        sequence: input.sequence,
        position: input.sequence,
        change: input.sequence,
        clientMessageId: crypto.randomUUID(),
        text: input.text,
        authorUserId: null,
        slackAuthorId: input.slackAuthorId,
        mentions:
          input.slackPeopleMentions !== undefined
            ? {
                userIds: [],
                channel: false,
                here: false,
                slackPeople: input.slackPeopleMentions,
              }
            : null,
      })
      .pipe(Effect.mapError(toDatabaseError));
  });

describe("Zeke sends and edits mentioning Slack-only people", () => {
  it.live(
    "resolves active channel participants and internal roster teammates in linked channels, blocks external privacy leaks and invalid rows, and keeps existing chips after unlink",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const ownerMember = yield* team.memberOf(team.owner);
          const shared = yield* createChannel(ownerMember, {
            name: "partner-shared",
            visibility: "public",
          });
          const otherPrivate = yield* createChannel(ownerMember, {
            name: "exec-private",
            visibility: "private",
          });
          const { slackTeamId, linkId } = yield* linkChannelToSlack(team, shared.id, {
            isShared: true,
          });
          yield* linkChannelToSlack(team, otherPrivate.id, {
            slackTeamId,
            isShared: true,
            isPrivate: true,
          });
          yield* addChannelMember(yield* team.accessOf(team.owner, shared.id), team.ada);

          const nadia = yield* insertSlackPerson(team.workspaceId, "Nadia Rivera", {
            isExternal: true,
            companyName: "Example Partner",
            slackTeamId: "T0PARTNER1",
          });
          const privateExternal = yield* insertSlackPerson(team.workspaceId, "Private Contact", {
            isExternal: true,
            companyName: "Secret Partner",
            slackTeamId: "T0PARTNER2",
          });
          const dmOnlyExternal = yield* insertSlackPerson(team.workspaceId, "DM Contact", {
            isExternal: true,
            companyName: "Other Partner",
            slackTeamId: "T0PARTNER3",
          });
          const jonah = yield* insertSlackPerson(team.workspaceId, "Jonah Park", {
            slackTeamId,
            fullMember: true,
          });
          const slackGuest = yield* insertSlackPerson(team.workspaceId, "Robin Guest", {
            slackTeamId,
            fullMember: false,
            isGuest: true,
          });
          const unreadPlaceholder = yield* insertSlackPerson(team.workspaceId, "Slack user", {
            slackTeamId,
            fullMember: null,
            isGuest: null,
          });
          const unjoinedInvitee = yield* insertSlackPerson(team.workspaceId, "Pending Invitee", {
            slackTeamId,
            fullMember: false,
            isGuest: false,
          });
          const deactivated = yield* insertSlackPerson(team.workspaceId, "Old Teammate", {
            slackTeamId,
            deleted: true,
          });
          const forgotten = yield* insertSlackPerson(team.workspaceId, "Forgotten Person", {
            slackTeamId,
            forgotten: true,
          });
          const app = yield* insertSlackPerson(team.workspaceId, "Release Bot", {
            slackTeamId,
            kind: "app",
          });
          const elsewhereOwner = yield* insertUser("ElseOwner");
          const elsewhere = yield* createWorkspace({ name: "Other", userId: elsewhereOwner });
          const crossWorkspace = yield* insertSlackPerson(elsewhere.id, "Cross Workspace");

          // Nadia posted in `shared`; privateExternal only posted in `otherPrivate`;
          // dmOnlyExternal is never in `shared`.
          yield* insertSlackMessage({
            workspaceId: team.workspaceId,
            channelId: shared.id,
            sequence: 1,
            text: "Hi from Example Partner",
            slackAuthorId: nadia,
          });
          yield* insertSlackMessage({
            workspaceId: team.workspaceId,
            channelId: otherPrivate.id,
            sequence: 1,
            text: "Confidential update",
            slackAuthorId: privateExternal,
          });

          const ownerAccess = yield* team.accessOf(team.owner, shared.id);
          const sent = yield* sendMessage(ownerAccess, {
            clientMessageId: crypto.randomUUID(),
            text: [
              personToken(team.ada),
              personToken(nadia),
              personToken(jonah),
              personToken(slackGuest),
              personToken(privateExternal),
              personToken(dmOnlyExternal),
              personToken(unreadPlaceholder),
              personToken(unjoinedInvitee),
              personToken(deactivated),
              personToken(forgotten),
              personToken(app),
              personToken(crossWorkspace),
            ].join(" "),
            reply: null,
          });

          // Only Ada, Nadia (channel participant), Jonah (full member), and Robin (Slack guest) resolve.
          // Private external contacts, DM-only external contacts, unread placeholders, unjoined invitees,
          // deactivated/forgotten/app/cross-workspace rows are all rejected!
          assert.deepStrictEqual(sent.message.mentions, {
            people: [
              { userId: team.ada, name: "Ada" },
              { userId: nadia, name: "Nadia Rivera", slack: true },
              { userId: jonah, name: "Jonah Park", slack: true },
              { userId: slackGuest, name: "Robin Guest", slack: true },
            ],
            channel: false,
            here: false,
          });

          const drizzle = drizzleOf(yield* Database);
          const mentionRows = yield* drizzle
            .select({ userId: messageMentions.userId })
            .from(messageMentions)
            .where(eq(messageMentions.messageId, sent.message.id));
          assert.deepStrictEqual(
            mentionRows.map((row) => row.userId),
            [team.ada],
          );

          // Thread reply mentioning Nadia creates zero `thread_reads` rows for Nadia.
          const reply = yield* sendMessage(ownerAccess, {
            clientMessageId: crypto.randomUUID(),
            text: `Replying to ${personToken(nadia)}`,
            reply: { parentMessageId: sent.message.id, alsoInChannel: false },
          });
          assert.deepStrictEqual(reply.message.mentions?.people, [
            { userId: nadia, name: "Nadia Rivera", slack: true },
          ]);
          const followers = yield* drizzle
            .select({ userId: threadReads.userId })
            .from(threadReads)
            .where(eq(threadReads.parentMessageId, sent.message.id));
          assert.deepStrictEqual(
            followers.map((row) => row.userId),
            [team.owner],
          );

          // Edit while still linked: can add a newly active Slack-only person (priya posted in shared).
          const priya = yield* insertSlackPerson(team.workspaceId, "Priya Shah", {
            isExternal: true,
            companyName: "Example Partner",
            slackTeamId: "T0PARTNER1",
          });
          yield* insertSlackMessage({
            workspaceId: team.workspaceId,
            channelId: shared.id,
            sequence: 50,
            text: "Joining thread",
            slackAuthorId: priya,
          });
          const editedLinked = yield* editMessage(ownerAccess, {
            messageId: sent.message.id,
            text: `Updated ${personToken(nadia)} and ${personToken(priya)}`,
          });
          assert.deepStrictEqual(editedLinked.message.mentions?.people, [
            { userId: nadia, name: "Nadia Rivera", slack: true },
            { userId: priya, name: "Priya Shah", slack: true },
          ]);

          // After unlinking, an edit preserves existing Slack mentions (nadia)
          // while rejecting any newly added Slack-only person (jonah).
          yield* unlinkSlackChannel(ownerMember, linkId);
          const editedUnlinked = yield* editMessage(ownerAccess, {
            messageId: sent.message.id,
            text: `After unlink ${personToken(nadia)} and ${personToken(jonah)}`,
          });
          assert.deepStrictEqual(editedUnlinked.message.mentions?.people, [
            { userId: nadia, name: "Nadia Rivera", slack: true },
          ]);
        }),
      ),
    timeout,
  );

  it.live(
    "scopes guests to channel participants on writes, omits unauthorized guest avatars on mentioned-only rows, and authorizes guest DM avatars",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const guestUser = yield* team.add("Guest", "guest");
          const ownerMember = yield* team.memberOf(team.owner);
          const channel = yield* createChannel(ownerMember, {
            name: "guest-shared",
            visibility: "private",
          });
          const { slackTeamId } = yield* linkChannelToSlack(team, channel.id, {
            isShared: true,
            isPrivate: true,
          });
          yield* addChannelMember(yield* team.accessOf(team.owner, channel.id), guestUser);

          const guestMember = yield* team.memberOf(guestUser);
          yield* connectSlackAccount(guestMember, {
            purpose: "own",
            slackTeamId,
            slackUserId: "U0000GST01",
          });

          const poster = yield* insertSlackPerson(team.workspaceId, "Poster External", {
            isExternal: true,
            companyName: "Example Partner",
            imageUrl: "https://avatars.slack-edge.com/poster.png",
          });
          const mentionedOnly = yield* insertSlackPerson(team.workspaceId, "Mentioned External", {
            isExternal: true,
            companyName: "Example Partner",
            imageUrl: "https://avatars.slack-edge.com/mentioned.png",
          });
          const workspaceOnly = yield* insertSlackPerson(team.workspaceId, "Internal Teammate", {
            slackTeamId,
            fullMember: true,
            imageUrl: "https://avatars.slack-edge.com/internal.png",
          });
          const dmExternal = yield* insertSlackPerson(team.workspaceId, "DM Partner", {
            isExternal: true,
            companyName: "Example Partner",
            imageUrl: "https://avatars.slack-edge.com/dm.png",
          });

          yield* insertSlackMessage({
            workspaceId: team.workspaceId,
            channelId: channel.id,
            sequence: 1,
            text: `Hello with ${personToken(mentionedOnly)}`,
            slackAuthorId: poster,
            slackPeopleMentions: [mentionedOnly],
          });

          const guestAccess = yield* team.accessOf(guestUser, channel.id);
          const sent = yield* sendMessage(guestAccess, {
            clientMessageId: crypto.randomUUID(),
            text: `${personToken(poster)} ${personToken(mentionedOnly)} ${personToken(workspaceOnly)}`,
            reply: null,
          });

          // Guest can mention poster and mentionedOnly, NOT workspaceOnly.
          assert.deepStrictEqual(sent.message.mentions?.people, [
            { userId: poster, name: "Poster External", slack: true },
            { userId: mentionedOnly, name: "Mentioned External", slack: true },
          ]);

          // Guest's `listChannelSlackPeople` sees poster (`hasPicture: true`) and
          // mentionedOnly (`hasPicture: false` because guest picture lookup requires
          // authored/reacted/DM), and NEVER sees workspaceOnly.
          const guestList = yield* listChannelSlackPeople(guestAccess);
          assert.isFalse(guestList.hasMore);
          assert.deepStrictEqual(guestList.people, [
            {
              id: mentionedOnly,
              name: "Mentioned External",
              external: true,
              company: "Example Partner",
              inChannel: true,
              hasPicture: false,
            },
            {
              id: poster,
              name: "Poster External",
              external: true,
              company: "Example Partner",
              inChannel: true,
              hasPicture: true,
            },
          ]);

          // Guest picture lookup succeeds for a Slack-bridged DM participant even before they post.
          const drizzle = drizzleOf(yield* Database);
          const [dmRow] = yield* drizzle
            .insert(channels)
            .values({
              workspaceId: team.workspaceId,
              name: null,
              kind: "conversation",
              visibility: "private",
              peopleKey: conversationPeopleKey({
                userIds: [guestUser],
                slackPersonIds: [dmExternal],
              }),
              createdBy: guestUser,
            })
            .returning({ id: channels.id })
            .pipe(Effect.mapError(toDatabaseError));
          const dmId = dmRow?.id ?? "";
          yield* drizzle
            .insert(channelMembers)
            .values({ workspaceId: team.workspaceId, channelId: dmId, userId: guestUser })
            .pipe(Effect.mapError(toDatabaseError));
          yield* drizzle
            .insert(conversationSlackPeople)
            .values({ workspaceId: team.workspaceId, channelId: dmId, slackPersonId: dmExternal })
            .pipe(Effect.mapError(toDatabaseError));

          assert.strictEqual(
            yield* findSlackPersonPicture(guestMember, dmExternal),
            "https://avatars.slack-edge.com/dm.png",
          );
          assert.strictEqual(yield* findSlackPersonPicture(guestMember, workspaceOnly), undefined);
        }),
      ),
    timeout,
  );

  it.live(
    "allows mentioning only the conversation's own Slack-only participants in Slack-bridged DMs",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const dmPartner = yield* insertSlackPerson(team.workspaceId, "Nadia Rivera", {
            isExternal: true,
            companyName: "Example Partner",
          });
          const outsider = yield* insertSlackPerson(team.workspaceId, "Outsider External", {
            isExternal: true,
            companyName: "Other Partner",
          });
          const teammate = yield* insertSlackPerson(team.workspaceId, "Internal Teammate", {
            fullMember: true,
          });

          const drizzle = drizzleOf(yield* Database);
          const [dmRow] = yield* drizzle
            .insert(channels)
            .values({
              workspaceId: team.workspaceId,
              name: null,
              kind: "conversation",
              visibility: "private",
              peopleKey: conversationPeopleKey({
                userIds: [team.owner, team.ada],
                slackPersonIds: [dmPartner],
              }),
              createdBy: team.owner,
            })
            .returning({ id: channels.id })
            .pipe(Effect.mapError(toDatabaseError));
          const dmId = dmRow?.id ?? "";
          yield* drizzle
            .insert(channelMembers)
            .values([
              { workspaceId: team.workspaceId, channelId: dmId, userId: team.owner },
              { workspaceId: team.workspaceId, channelId: dmId, userId: team.ada },
            ])
            .pipe(Effect.mapError(toDatabaseError));
          yield* drizzle
            .insert(conversationPeople)
            .values([
              { workspaceId: team.workspaceId, channelId: dmId, userId: team.owner },
              { workspaceId: team.workspaceId, channelId: dmId, userId: team.ada },
            ])
            .pipe(Effect.mapError(toDatabaseError));
          yield* drizzle
            .insert(conversationSlackPeople)
            .values({ workspaceId: team.workspaceId, channelId: dmId, slackPersonId: dmPartner })
            .pipe(Effect.mapError(toDatabaseError));

          const dmAccess = yield* team.accessOf(team.owner, dmId);
          assert.deepStrictEqual(yield* listChannelSlackPeople(dmAccess), {
            people: [],
            hasMore: false,
          });
          assert.deepStrictEqual(yield* listChannelCompanies(dmAccess), {
            companies: [],
            hasUnnamed: false,
            invites: [],
            sharedChangedAt: null,
          });

          const sent = yield* sendMessage(dmAccess, {
            clientMessageId: crypto.randomUUID(),
            text: `Hi ${personToken(dmPartner)} and ${personToken(outsider)} and ${personToken(teammate)}`,
            reply: null,
          });
          assert.deepStrictEqual(sent.message.mentions?.people, [
            { userId: dmPartner, name: "Nadia Rivera", slack: true },
          ]);

          // Deactivated DM participant is flagged `inactive: true` on conversation details
          // so the picker skips them while keeping them on the DM title/history.
          const deactivatedPartner = yield* insertSlackPerson(
            team.workspaceId,
            "Inactive Contact",
            {
              isExternal: true,
              deleted: true,
            },
          );
          yield* drizzle
            .insert(conversationSlackPeople)
            .values({
              workspaceId: team.workspaceId,
              channelId: dmId,
              slackPersonId: deactivatedPartner,
            })
            .pipe(Effect.mapError(toDatabaseError));
          const conversations = yield* listConversationsOf(yield* team.memberOf(team.owner));
          const dmDetails = conversations.find((conv) => conv.id === dmId);
          assert.deepStrictEqual(
            dmDetails?.slackPeople.map((person) => [person.name, person.inactive]),
            [
              ["Inactive Contact", true],
              ["Nadia Rivera", false],
            ],
          );

          const page = yield* listMessagesBefore(dmAccess, { before: undefined, limit: 10 });
          const read = page.messages.find((message) => message.id === sent.message.id);
          assert.deepStrictEqual(read?.mentions?.people, [
            { userId: dmPartner, name: "Nadia Rivera", slack: true },
          ]);
        }),
      ),
    timeout,
  );

  it.live(
    "listChannelSlackPeople returns channel participants first, internal roster teammates second, excludes active matched members/placeholders, and includes expired-guest matches",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const ownerMember = yield* team.memberOf(team.owner);
          const unlinked = yield* createChannel(ownerMember, {
            name: "pure-zeke",
            visibility: "public",
          });
          const linked = yield* createChannel(ownerMember, {
            name: "partner-sync",
            visibility: "public",
          });
          const { slackTeamId } = yield* linkChannelToSlack(team, linked.id, { isShared: true });

          // Unlinked channel returns empty.
          assert.deepStrictEqual(
            yield* listChannelSlackPeople(yield* team.accessOf(team.owner, unlinked.id)),
            { people: [], hasMore: false },
          );

          const expiredGuest = yield* team.add("Expired Guest", "guest");
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle
            .update(workspaceMembers)
            .set({ accessEndsAt: new Date("2020-01-01T00:00:00.000Z") })
            .where(
              and(
                eq(workspaceMembers.workspaceId, team.workspaceId),
                eq(workspaceMembers.userId, expiredGuest),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));

          const activeMatched = yield* insertSlackPerson(team.workspaceId, "Ada Matched", {
            slackTeamId,
            matchedUserId: team.ada,
          });
          const expiredMatched = yield* insertSlackPerson(team.workspaceId, "Expired Matched", {
            slackTeamId,
            matchedUserId: expiredGuest,
          });
          const externalPoster = yield* insertSlackPerson(team.workspaceId, "Nadia Rivera", {
            isExternal: true,
            companyName: "Example Partner",
            slackTeamId: "T0PARTNER1",
            imageUrl: "https://avatars.slack-edge.com/nadia.png",
          });
          const externalMentioned = yield* insertSlackPerson(team.workspaceId, "Priya Shah", {
            isExternal: true,
            companyName: "Example Partner",
            slackTeamId: "T0PARTNER1",
          });
          const internalTeammate = yield* insertSlackPerson(team.workspaceId, "Jonah Park", {
            slackTeamId,
            fullMember: true,
            imageUrl: "https://avatars.slack-edge.com/jonah.png",
          });
          const internalUnjoined = yield* insertSlackPerson(team.workspaceId, "Unjoined Invitee", {
            slackTeamId,
            fullMember: false,
            isGuest: false,
          });
          const unreadPlaceholder = yield* insertSlackPerson(team.workspaceId, "Slack user", {
            slackTeamId,
            fullMember: null,
            isGuest: null,
          });
          const deactivated = yield* insertSlackPerson(team.workspaceId, "Deactivated", {
            slackTeamId,
            deleted: true,
          });
          const botApp = yield* insertSlackPerson(team.workspaceId, "Deploy Bot", {
            slackTeamId,
            kind: "app",
          });
          const otherExternal = yield* insertSlackPerson(team.workspaceId, "Elsewhere External", {
            isExternal: true,
            companyName: "Other Partner",
            slackTeamId: "T0PARTNER9",
          });

          yield* insertSlackMessage({
            workspaceId: team.workspaceId,
            channelId: linked.id,
            sequence: 1,
            text: `Looping in ${personToken(externalMentioned)}`,
            slackAuthorId: externalPoster,
            slackPeopleMentions: [externalMentioned],
          });

          const page = yield* listChannelSlackPeople(yield* team.accessOf(team.owner, linked.id));
          assert.isFalse(page.hasMore);
          assert.deepStrictEqual(page.people, [
            {
              id: externalPoster,
              name: "Nadia Rivera",
              external: true,
              company: "Example Partner",
              inChannel: true,
              hasPicture: true,
            },
            {
              id: externalMentioned,
              name: "Priya Shah",
              external: true,
              company: "Example Partner",
              inChannel: true,
              hasPicture: false,
            },
            {
              id: expiredMatched,
              name: "Expired Matched",
              external: false,
              company: null,
              inChannel: false,
              hasPicture: false,
            },
            {
              id: internalTeammate,
              name: "Jonah Park",
              external: false,
              company: null,
              inChannel: false,
              hasPicture: true,
            },
          ]);

          const listedIds = new Set(page.people.map((person) => person.id));
          assert.isFalse(listedIds.has(activeMatched));
          assert.isFalse(listedIds.has(internalUnjoined));
          assert.isFalse(listedIds.has(unreadPlaceholder));
          assert.isFalse(listedIds.has(deactivated));
          assert.isFalse(listedIds.has(botApp));
          assert.isFalse(listedIds.has(otherExternal));

          // Scoped query search finds matching channel participants and internal teammates
          // while still excluding external contacts outside the channel.
          const searched = yield* listChannelSlackPeople(
            yield* team.accessOf(team.owner, linked.id),
            { query: "jonah" },
          );
          assert.isFalse(searched.hasMore);
          assert.deepStrictEqual(
            searched.people.map((person) => person.id),
            [internalTeammate],
          );
          const blockedSearch = yield* listChannelSlackPeople(
            yield* team.accessOf(team.owner, linked.id),
            { query: "elsewhere" },
          );
          assert.deepStrictEqual(blockedSearch.people, []);
        }),
      ),
    timeout,
  );

  it.live(
    "plans listChannelSlackPeople with slack_people_roster_idx and mentionableChannelSlackPeople with bounded channel scan",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const ownerMember = yield* team.memberOf(team.owner);
          const linked = yield* createChannel(ownerMember, {
            name: "plan-sync",
            visibility: "public",
          });
          const { slackTeamId } = yield* linkChannelToSlack(team, linked.id, { isShared: true });

          const drizzle = drizzleOf(yield* Database);
          // Populate enough Slack people (> 500 workspace limit) and messages so Postgres picks index scans.
          const peopleRows = Array.from({ length: 800 }, (_, i) => ({
            workspaceId: team.workspaceId,
            slackUserId: `U0PLAN${String(i).padStart(5, "0")}`,
            slackTeamId,
            name: `Person ${String(i).padStart(4, "0")}`,
            sortKey: `person ${String(i).padStart(4, "0")}`,
            kind: "person" as const,
            isExternal: false,
            fullMember: true,
            isGuest: false,
            deleted: false,
            match: "none" as const,
            adminUnmatched: false,
          }));
          const insertedPeople = yield* drizzle
            .insert(slackPeople)
            .values(peopleRows)
            .returning({ id: slackPeople.id })
            .pipe(Effect.mapError(toDatabaseError));
          const candidateId = insertedPeople[0]?.id ?? "";

          yield* drizzle
            .insert(messages)
            .values(
              Array.from({ length: 200 }, (_, i) => ({
                workspaceId: team.workspaceId,
                channelId: linked.id,
                sequence: i + 1,
                position: i + 1,
                change: i + 1,
                clientMessageId: crypto.randomUUID(),
                text: `msg ${i}`,
                authorUserId: null,
                slackAuthorId: i === 199 ? candidateId : null,
              })),
            )
            .pipe(Effect.mapError(toDatabaseError));

          yield* analyzePlanDatabase;
          const access = yield* team.accessOf(team.owner, linked.id);
          // With 800 roster teammates (> 500 cap), `hasMore` is true (1 channel + 500 workspace = 501)
          // and scoped query reaches late-alphabet names.
          const capped = yield* listChannelSlackPeople(access);
          assert.isTrue(capped.hasMore);
          assert.lengthOf(capped.people, 501);
          const lateMatch = yield* listChannelSlackPeople(access, { query: "0799" });
          assert.isFalse(lateMatch.hasMore);
          assert.deepStrictEqual(
            lateMatch.people.map((person) => person.name),
            ["Person 0799"],
          );

          const listPlan = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              const result = yield* tx.execute(
                sql`explain (format json) ${listChannelSlackPeopleStatement(access)}`,
              );
              return JSON.stringify(result.rows);
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          assert.include(listPlan, `"Index Name":"slack_people_roster_idx"`);
          assert.include(listPlan, `"Index Name":"messages_channel_id_sequence_key"`);

          const companiesPlan = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              const result = yield* tx.execute(
                sql`explain (format json) ${listChannelCompaniesStatement(access)}`,
              );
              return JSON.stringify(result.rows);
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          assert.include(companiesPlan, `"Index Name":"messages_slack_author_idx"`);
          assert.include(companiesPlan, `"Index Name":"messages_channel_id_sequence_key"`);

          const writePlan = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              const result = yield* tx.execute(
                sql`explain (format json) ${mentionableChannelSlackPeopleStatement(
                  access,
                  [candidateId],
                  { kind: "workspace", slackTeamId },
                )}`,
              );
              return JSON.stringify(result.rows);
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          assert.include(writePlan, `"Index Name":"slack_people_pkey"`);
          assert.include(writePlan, `"Index Name":"messages_channel_id_sequence_key"`);
        }),
      ),
    planTestTimeout,
  );
});

describe("the companies that share a channel through Slack", () => {
  it.live(
    "names those of everyone who ever wrote there, not only lately, and says when sharing last changed",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const owner = yield* team.memberOf(team.owner);
          const channel = yield* createChannel(owner, { name: "partners", visibility: "public" });
          const other = yield* createChannel(owner, { name: "elsewhere", visibility: "public" });
          const read = (userId: string) =>
            team.accessOf(userId, channel.id).pipe(Effect.flatMap(listChannelCompanies));
          const nothing = {
            companies: [],
            hasUnnamed: false,
            invites: [],
            sharedChangedAt: null,
          };
          assert.deepStrictEqual(yield* read(team.owner), nothing);

          const { slackTeamId, slackChannelId, linkId } = yield* linkChannelToSlack(
            team,
            channel.id,
            { isShared: true },
          );
          yield* linkChannelToSlack(team, other.id, { isShared: true, slackTeamId });
          assert.deepStrictEqual(yield* read(team.owner), nothing);

          const outsider = (name: string, companyName: string | null) =>
            insertSlackPerson(team.workspaceId, name, { isExternal: true, companyName });
          const early = yield* outsider("Nadia Rivera", "Northwind");
          const named = yield* outsider("Priya Shah", "Globex");
          const away = yield* outsider("Someone Else", "Never Here");
          const write = (channelId: string, sequence: number, slackAuthorId: string) =>
            insertSlackMessage({
              workspaceId: team.workspaceId,
              channelId,
              sequence,
              text: "Hello",
              slackAuthorId,
              slackPeopleMentions: slackAuthorId === early ? [] : [named],
            });
          yield* write(channel.id, 1, early);
          yield* write(other.id, 1, away);
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle
            .execute(
              sql`insert into ${messages} (workspace_id, channel_id, sequence, position, client_message_id, text)
                select ${team.workspaceId}::uuid, ${channel.id}::uuid, n, n, gen_random_uuid(), 'Newer'
                from generate_series(2, ${channelSlackMessageWindow + 5}) as n`,
            )
            .pipe(Effect.mapError(toDatabaseError));
          assert.deepStrictEqual((yield* read(team.ada)).companies, ["Northwind"]);

          const teammate = yield* insertSlackPerson(team.workspaceId, "Jonah Park", {
            slackTeamId,
          });
          yield* write(channel.id, channelSlackMessageWindow + 6, teammate);
          assert.deepInclude(yield* read(team.ada), {
            companies: ["Globex", "Northwind"],
            hasUnnamed: false,
          });
          yield* write(
            channel.id,
            channelSlackMessageWindow + 7,
            yield* outsider("Nobody Knows", null),
          );
          assert.isTrue((yield* read(team.ada)).hasUnnamed);

          yield* drizzle
            .insert(slackSharedInvites)
            .values(
              (["pending", "accepted", "declined"] as const).map((status) => ({
                workspaceId: team.workspaceId,
                linkId,
                slackInviteId: `I${status}`,
                recipientEmail: `${status}@partner.example.invalid`,
                status,
                resolvedAt: status === "pending" ? null : new Date(),
              })),
            )
            .pipe(Effect.mapError(toDatabaseError));
          const at = new Date("2026-01-02T10:24:00.123Z");
          yield* drizzle
            .update(slackChannels)
            .set({ sharedMarkedAt: at })
            .where(eq(slackChannels.slackChannelId, slackChannelId))
            .pipe(Effect.mapError(toDatabaseError));
          const invited = yield* read(team.ada);
          assert.deepStrictEqual(invited.invites.map(({ status }) => status).toSorted(), [
            "accepted",
            "pending",
          ]);
          assert.deepStrictEqual(invited.sharedChangedAt, at);

          // A guest who is not in it gets no access to read it with.
          const guest = yield* team.add("Guest", "guest");
          assert.instanceOf(yield* Effect.flip(read(guest)), NoChannelAccess);
        }),
      ),
    timeout,
  );
});
