import type { RetentionChoice } from "@zeke/shared/messageRetention";
import {
  canAddToChannel,
  canChangeMessageRetention,
  canBrowseChannels,
  canCreateChannels,
  canJoinChannel,
  canLeaveChannel,
  canRemoveFromChannel,
  canRenameChannel,
  canSeeChannel,
} from "@zeke/shared/workspacePermissions";
import { and, asc, desc, eq, exists, inArray, isNotNull, or, type SQL, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  isUniqueViolation,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { WorkspaceMemberNotFound } from "./members.ts";
import {
  type ChannelKind,
  type ChannelVisibility,
  channelMembers,
  channels,
  slackChannels,
  slackLinks,
  users,
  type WorkspaceRole,
  workspaceMembers,
  workspaces,
} from "./schema.ts";
import { historyStatusOf, latestHistoryOf, type SlackHistoryStatus } from "./historyBand.ts";
import { latestSequenceOf } from "./latestSequence.ts";
import {
  activeMember,
  lockActor,
  lockMemberRows,
  NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * Channels: creating, listing, renaming, joining and leaving them, and the
 * people in each.
 *
 * The channel check lives here, in {@link findChannelAccess}: it is the only
 * way to get a {@link ChannelAccess}, as `findWorkspaceMember` is the only
 * way to get a `WorkspaceMember`. The rule for every later feature: an
 * operation on one channel's data (its people here, its messages in
 * `messages.ts`) takes a `ChannelAccess`, never a bare channel id. Holding
 * one proves the person is an active member of the workspace and may see
 * the channel, and says whether they are in it (`isInChannel`) or only see
 * it because it is public and they are not a guest.
 *
 * Every refusal to see a channel is the one error {@link NoChannelAccess}:
 * a channel that does not exist, an id that is not a uuid, a channel of
 * another workspace, and a private channel the person is not in all look
 * the same, to owners and admins as well.
 *
 * Every write runs in one transaction that locks the rows it reads, in the
 * lock order next to `lockMemberRows` in `workspaces.ts`: the people's
 * `workspace_members` rows, then the channel row, then reads who is in the
 * channel. It asks the permission functions in
 * `@zeke/shared/workspacePermissions` with what it just read, and only then
 * writes. Every statement is scoped by the workspace id.
 *
 * A conversation (`conversations.ts`) is a channel row of another kind, so
 * the channel check and `lockChannel` serve it unchanged: it is private, so
 * only the people in it see it. The lists here hold only channels of the
 * kind `channel`, and the channel actions (rename, join, leave, add,
 * remove) refuse a conversation with `WorkspaceRoleNotAllowed` for someone
 * in it, before anything else, and with `NoChannelAccess` for anyone else,
 * as for any private channel.
 */

/**
 * Proof that a person may see one channel, with what the later checks need,
 * as our rows said when it was read. Only {@link findChannelAccess} builds
 * one.
 *
 * Like `WorkspaceMember`, the class is not exported (`index.ts` exports its
 * type only), and the `private declare` brand makes the type nominal, so a
 * plain object with the same fields cannot stand in for it.
 */
class ChannelAccess {
  declare private readonly brand: never;

  readonly workspaceId: string;
  readonly channelId: string;
  readonly userId: string;
  /** The person's role in the workspace. */
  readonly role: WorkspaceRole;
  /** A named `channel`, or a `conversation` (see `conversations.ts`). */
  readonly kind: ChannelKind;
  readonly visibility: ChannelVisibility;
  readonly isGeneral: boolean;
  readonly isCreator: boolean;
  /**
   * Whether the person is in the channel. `false` means they see it only
   * because it is public and they are not a guest: they may read it, but
   * are not in it.
   */
  readonly isInChannel: boolean;

  constructor(fields: {
    readonly workspaceId: string;
    readonly channelId: string;
    readonly userId: string;
    readonly role: WorkspaceRole;
    readonly kind: ChannelKind;
    readonly visibility: ChannelVisibility;
    readonly isGeneral: boolean;
    readonly isCreator: boolean;
    readonly isInChannel: boolean;
  }) {
    this.workspaceId = fields.workspaceId;
    this.channelId = fields.channelId;
    this.userId = fields.userId;
    this.role = fields.role;
    this.kind = fields.kind;
    this.visibility = fields.visibility;
    this.isGeneral = fields.isGeneral;
    this.isCreator = fields.isCreator;
    this.isInChannel = fields.isInChannel;
    Object.freeze(this);
  }
}

export type { ChannelAccess };

/**
 * What the message helpers inside this package need of a channel: its
 * workspace and its id, and whose reading it is (`userId`: their reactions,
 * mentions and seen threads in what is read). A {@link ChannelAccess} is
 * one. So is the scope the Slack writer makes from a `LinkedChannel`
 * (`slackMessages.ts`), which reads as nobody. Never part of this package's
 * exports: every exported operation still takes a `ChannelAccess`, a
 * `WorkspaceMember` or a `LinkedChannel`, so decision 1 holds at the
 * package's edge.
 */
export interface ChannelScope {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly userId: string;
}

/**
 * The person may not see this channel, or it does not exist. One error,
 * holding only its tag, for every case: see the top of this file.
 */
export class NoChannelAccess extends Schema.TaggedError<
  NoChannelAccess,
  { readonly brand: unique symbol }
>()("NoChannelAccess", {}) {}

/**
 * Another channel of the workspace already has this name, private channels
 * included.
 */
export class ChannelNameInUse extends Schema.TaggedError<
  ChannelNameInUse,
  { readonly brand: unique symbol }
>()("ChannelNameInUse", {}) {}

/** The person to remove is not in this channel. */
export class ChannelMemberNotFound extends Schema.TaggedError<
  ChannelMemberNotFound,
  { readonly brand: unique symbol }
>()("ChannelMemberNotFound", {}) {}

/**
 * A channel as one person sees it, with what the window needs to choose its
 * buttons.
 */
export interface ChannelOfMember {
  readonly id: string;
  readonly name: string;
  readonly visibility: ChannelVisibility;
  readonly isGeneral: boolean;
  readonly isInChannel: boolean;
  readonly isCreator: boolean;
  /** The people who can reach it now: guests whose end date passed are not counted. */
  readonly memberCount: number;
  /**
   * The Slack channel it is synced with (`slackLinks.ts`), or `null` for
   * none: the sidebar and the header show Slack's mark.
   */
  readonly slack: {
    readonly channelName: string;
    /** How its history copy stands (`historyBand.ts`), or `null` for none. */
    readonly history: SlackHistoryStatus | null;
    /**
     * Whether writes there go to Slack now (`slackSyncOf` in
     * `slackOutbound.ts`): its workspace connected and its Slack channel
     * open, and not private with a public Zeke channel.
     */
    readonly synced: boolean;
    /**
     * Whether the Zeke Sync bot may post there now for someone with no
     * connected account (`SlackSyncBot.canPost` in `slackOutbound.ts`, on
     * a synced channel). Only with {@link ChannelListOptions.slackBot};
     * left out otherwise.
     */
    readonly botPosts?: boolean;
  } | null;
  /**
   * How long it keeps messages (`messageRetention.ts`): its own choice
   * (`null`: it follows the workspace) and what it keeps.
   */
  readonly messageRetention: {
    readonly own: RetentionChoice | null;
    readonly keep: RetentionChoice;
  };
}

/** What the channel reads answer beyond the channels themselves. */
export interface ChannelListOptions {
  /**
   * `SLACK_BOT=on`: each linked channel says whether the Zeke Sync bot may
   * post there (`botPosts`). Off (the default), the key is left out and
   * the statement reads nothing of the bot.
   */
  readonly slackBot?: boolean;
}

/** A person in a channel, as the channel's member list shows them. */
export interface ChannelMemberDetails {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly image: string | null;
  /** Their role in the workspace. */
  readonly role: WorkspaceRole;
  /** When they joined the channel. */
  readonly joinedAt: Date;
}

/** The unique index on channel names; see `channels` in `schema.ts`. */
const channelNameIndex = "channels_workspace_id_name_idx";

/** A name already in use becomes {@link ChannelNameInUse}; any other failure stays as it is. */
const nameInUseOr = (error: DatabaseError) =>
  isUniqueViolation(error, channelNameIndex) ? new ChannelNameInUse() : error;

/**
 * The channels of one workspace as `userId` sees them, with `filter` on
 * top, "general" first, then by name. Only channels of the kind `channel`:
 * a conversation is never listed or counted here.
 *
 * Only while `userId` is an active member of the workspace (`activeMember`):
 * otherwise the list is empty. The member count counts only people whose
 * own member row is active, so a guest whose end date passed is not
 * counted. Each channel's active Slack link and its Slack channel's name
 * come through two unique indexes, at most one row each. Exported for the
 * plan test; `index.ts` does not export it.
 */
export const channelListQuery = (
  db: EffectPgDatabase | Transaction,
  workspaceId: string,
  userId: string,
  filter: SQL | undefined,
  options: ChannelListOptions = {},
) => {
  const memberCounts = db
    .select({
      channelId: channelMembers.channelId,
      memberCount: sql<number>`count(*)::int`.as("member_count"),
    })
    .from(channelMembers)
    .innerJoin(
      workspaceMembers,
      and(
        eq(workspaceMembers.workspaceId, channelMembers.workspaceId),
        eq(workspaceMembers.userId, channelMembers.userId),
      ),
    )
    .where(and(eq(channelMembers.workspaceId, workspaceId), activeMember))
    .groupBy(channelMembers.channelId)
    .as("member_counts");
  const personIsActive = exists(
    db
      .select({ userId: workspaceMembers.userId })
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          eq(workspaceMembers.userId, userId),
          activeMember,
        ),
      ),
  );
  return (
    db
      .select({
        id: channels.id,
        // Only conversations have no name, and they are filtered out below.
        name: sql<string>`${channels.name}`,
        visibility: channels.visibility,
        isGeneral: channels.isGeneral,
        isInChannel: sql<boolean>`${channelMembers.userId} is not null`,
        isCreator: sql<boolean>`coalesce(${channels.createdBy} = ${userId}, false)`,
        memberCount: sql<number>`coalesce(${memberCounts.memberCount}, 0)`,
        retentionOwn: channels.messageRetention,
        // Its own choice, else its workspace's (its primary key), else forever.
        retentionKeep: sql<RetentionChoice>`coalesce(${channels.messageRetention}, (
          select ${workspaces.messageRetention} from ${workspaces}
          where ${workspaces.id} = ${channels.workspaceId}
        ), 'forever')`,
        slackChannelName: slackChannels.name,
        // As `slackSyncOf`: only for a linked channel, a few key lookups.
        slackSynced: sql<boolean>`case when ${slackLinks.id} is null then false else (
          not ${slackChannels.gone} and not ${slackChannels.isDeleted}
          and not ${slackChannels.isArchived}
          and not (${slackChannels.isPrivate} and ${channels.visibility} = 'public')
          and exists (select 1 from slack_workspaces as connected
            where connected.workspace_id = ${channels.workspaceId}
              and connected.status = 'connected')
        ) end`,
        // Only for a linked channel: one row from the end of its copies' index.
        slackHistory: sql<unknown>`case when ${slackLinks.id} is null then null else ${latestHistoryOf(slackLinks.id)} end`,
        // `slackSyncOf`'s `bot_can_post` on a synced channel (change both
        // together), only with the bot on: the connected row's primary key,
        // for a linked channel.
        slackBotPosts:
          options.slackBot === true
            ? sql<boolean>`case when ${slackLinks.id} is null then false else coalesce((
          not ${slackChannels.gone} and not ${slackChannels.isDeleted}
          and not ${slackChannels.isArchived}
          and not (${slackChannels.isPrivate} and ${channels.visibility} = 'public')
          and exists (select 1 from slack_workspaces as connected
            where connected.workspace_id = ${channels.workspaceId}
              and connected.status = 'connected'
              and connected.bot_state = 'ready'
              and ((${slackChannels.botMember}
                  and coalesce(${slackChannels.botMemberMarkedAt} >= connected.bot_approved_at, false))
                or (not ${slackChannels.isPrivate} and ${slackChannels.botRemovedAt} is null)))
        ), false) end`
            : sql<null>`null`,
      })
      .from(channels)
      .leftJoin(
        channelMembers,
        and(
          eq(channelMembers.channelId, channels.id),
          eq(channelMembers.workspaceId, channels.workspaceId),
          eq(channelMembers.userId, userId),
        ),
      )
      .leftJoin(memberCounts, eq(memberCounts.channelId, channels.id))
      // A channel's active link, through its partial unique index, and the
      // Slack channel's name through `slack_channels`' unique key: at most one
      // row each per channel. Never a private Slack channel's name on a
      // public channel: such a link is turned off as soon as Zeke learns
      // it, and until then its name is only for the people in it.
      .leftJoin(
        slackLinks,
        and(eq(slackLinks.channelId, channels.id), eq(slackLinks.status, "active")),
      )
      .leftJoin(
        slackChannels,
        and(
          eq(slackChannels.workspaceId, slackLinks.workspaceId),
          eq(slackChannels.slackChannelId, slackLinks.slackChannelId),
          or(eq(channels.visibility, "private"), eq(slackChannels.isPrivate, false)),
        ),
      )
      .where(
        and(
          eq(channels.workspaceId, workspaceId),
          eq(channels.kind, "channel"),
          personIsActive,
          filter,
        ),
      )
      .orderBy(desc(channels.isGeneral), asc(channels.name))
  );
};

/**
 * {@link channelListQuery}, run: the channels with their Slack link as
 * one field. One statement whatever the number of channels.
 */
const selectChannels = (
  db: EffectPgDatabase | Transaction,
  workspaceId: string,
  userId: string,
  filter: SQL | undefined,
  options: ChannelListOptions,
) =>
  channelListQuery(db, workspaceId, userId, filter, options).pipe(
    Effect.mapError(toDatabaseError),
    Effect.map((rows) =>
      rows.map(
        ({
          slackChannelName,
          slackHistory,
          slackSynced,
          slackBotPosts,
          retentionOwn,
          retentionKeep,
          ...row
        }): ChannelOfMember => ({
          ...row,
          messageRetention: { own: retentionOwn, keep: retentionKeep },
          slack:
            slackChannelName === null
              ? null
              : {
                  channelName: slackChannelName,
                  history: historyStatusOf(slackHistory),
                  synced: slackSynced,
                  ...(slackBotPosts === null ? {} : { botPosts: slackBotPosts }),
                },
        }),
      ),
    ),
  );

/** One channel as the acting person sees it, read inside the write that just changed it. */
const readChannel = (
  tx: Transaction,
  workspaceId: string,
  userId: string,
  channelId: string,
  options: ChannelListOptions,
) =>
  Effect.gen(function* () {
    const [channel] = yield* selectChannels(
      tx,
      workspaceId,
      userId,
      eq(channels.id, channelId),
      options,
    );
    if (channel === undefined) {
      // The channel and the person's member row were locked in this same transaction.
      return yield* Effect.die(new Error("A channel vanished inside its own transaction."));
    }
    return channel;
  });

/**
 * The channel check: reads, in one query scoped by `member.workspaceId`,
 * the person's `workspace_members` row again, the channel `channelId`
 * names, and whether the person is in it, then asks `canSeeChannel`.
 *
 * Fails with {@link NotAWorkspaceMember} when the person's member row is
 * gone or no longer active (removed, left, or a guest whose end date passed
 * after `member` was read), so a stale `WorkspaceMember` is refused here
 * and not in each route. That tells the person only about their own
 * membership. Every other refusal is {@link NoChannelAccess}, an id that is
 * not a uuid included, which is never sent to Postgres.
 */
export const findChannelAccess = (
  member: WorkspaceMember,
  channelId: string,
): Effect.Effect<ChannelAccess, NotAWorkspaceMember | NoChannelAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(channelId)) {
      return yield* new NoChannelAccess();
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        role: workspaceMembers.role,
        channelId: channels.id,
        kind: channels.kind,
        visibility: channels.visibility,
        isGeneral: channels.isGeneral,
        createdBy: channels.createdBy,
        channelMemberUserId: channelMembers.userId,
      })
      .from(workspaceMembers)
      .leftJoin(
        channels,
        and(eq(channels.workspaceId, workspaceMembers.workspaceId), eq(channels.id, channelId)),
      )
      .leftJoin(
        channelMembers,
        and(
          eq(channelMembers.channelId, channels.id),
          eq(channelMembers.workspaceId, workspaceMembers.workspaceId),
          eq(channelMembers.userId, workspaceMembers.userId),
        ),
      )
      .where(
        and(
          eq(workspaceMembers.workspaceId, member.workspaceId),
          eq(workspaceMembers.userId, member.userId),
          activeMember,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new NotAWorkspaceMember();
    }
    if (
      row.channelId === null ||
      row.kind === null ||
      row.visibility === null ||
      row.isGeneral === null
    ) {
      return yield* new NoChannelAccess();
    }
    const isInChannel = row.channelMemberUserId !== null;
    if (!canSeeChannel({ role: row.role, visibility: row.visibility, isInChannel })) {
      return yield* new NoChannelAccess();
    }
    return new ChannelAccess({
      workspaceId: member.workspaceId,
      channelId: row.channelId,
      userId: member.userId,
      role: row.role,
      kind: row.kind,
      visibility: row.visibility,
      isGeneral: row.isGeneral,
      isCreator: row.createdBy === member.userId,
      isInChannel,
    });
  }).pipe(Effect.withSpan("findChannelAccess"));

/**
 * The checks every write to one channel starts with, inside its
 * transaction, in the lock order in `workspaces.ts`:
 *
 * 1. locks the `workspace_members` rows of the acting person and of
 *    `otherUserIds`, and refuses an actor who is no longer an active member
 *    ({@link NotAWorkspaceMember});
 * 2. locks the channel row, so writes to one channel take turns;
 * 3. reads which of the locked people are in the channel, which cannot
 *    change until this transaction ends, since every write that adds or
 *    removes someone holds their member row;
 * 4. refuses an actor who can no longer see the channel
 *    ({@link NoChannelAccess}), for example someone removed from a private
 *    channel after `access` was read.
 *
 * It returns the actor with their role as it is now, the channel (with a
 * conversation's people key), the locked member rows and who of them is
 * in the channel. `messages.ts` and `conversations.ts` use it too;
 * `index.ts` does not export it.
 */
export const lockChannel = (
  tx: Transaction,
  access: ChannelAccess,
  otherUserIds: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const memberRows = yield* lockMemberRows(tx, access.workspaceId, [
      access.userId,
      ...otherUserIds,
    ]);
    const actorRow = memberRows.find((row) => row.userId === access.userId);
    if (actorRow === undefined || !actorRow.isActive) {
      return yield* new NotAWorkspaceMember();
    }
    const [channel] = yield* tx
      .select({
        kind: channels.kind,
        visibility: channels.visibility,
        isGeneral: channels.isGeneral,
        createdBy: channels.createdBy,
        peopleKey: channels.peopleKey,
      })
      .from(channels)
      .where(and(eq(channels.id, access.channelId), eq(channels.workspaceId, access.workspaceId)))
      .for("update")
      .pipe(Effect.mapError(toDatabaseError));
    if (channel === undefined) {
      // No operation deletes a channel yet; its workspace's deletion would.
      return yield* new NoChannelAccess();
    }
    const inChannelRows = yield* tx
      .select({ userId: channelMembers.userId })
      .from(channelMembers)
      .where(
        and(
          eq(channelMembers.workspaceId, access.workspaceId),
          eq(channelMembers.channelId, access.channelId),
          inArray(
            channelMembers.userId,
            memberRows.map((row) => row.userId),
          ),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const inChannel = new Set(inChannelRows.map((row) => row.userId));
    const actor = {
      userId: actorRow.userId,
      role: actorRow.role,
      isInChannel: inChannel.has(actorRow.userId),
      isCreator: channel.createdBy === actorRow.userId,
    };
    if (
      !canSeeChannel({
        role: actor.role,
        visibility: channel.visibility,
        isInChannel: actor.isInChannel,
      })
    ) {
      return yield* new NoChannelAccess();
    }
    return { actor, channel, memberRows, inChannel };
  });

/**
 * Puts `userId` in the channel `access` names, read up to its latest
 * sequence: what was said before they joined is not new to them
 * (`readPositions.ts`). Call it only after {@link lockChannel}, whose lock
 * keeps that sequence from moving until the transaction ends.
 */
const insertChannelMember = (tx: Transaction, access: ChannelAccess, userId: string) =>
  tx
    .insert(channelMembers)
    .values({
      channelId: access.channelId,
      workspaceId: access.workspaceId,
      userId,
      lastReadSequence: latestSequenceOf(access.workspaceId, access.channelId),
    })
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/** Takes `userId` out of the channel `access` names. Call it only after {@link lockChannel}. */
const deleteChannelMember = (tx: Transaction, access: ChannelAccess, userId: string) =>
  tx
    .delete(channelMembers)
    .where(
      and(
        eq(channelMembers.workspaceId, access.workspaceId),
        eq(channelMembers.channelId, access.channelId),
        eq(channelMembers.userId, userId),
      ),
    )
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * The channels the member is in, "general" first, then by name. Empty for
 * a person whose member row is no longer active.
 */
export const listChannelsOf = (
  member: WorkspaceMember,
  options: ChannelListOptions = {},
): Effect.Effect<ReadonlyArray<ChannelOfMember>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* selectChannels(
      drizzle,
      member.workspaceId,
      member.userId,
      isNotNull(channelMembers.userId),
      options,
    );
  }).pipe(Effect.withSpan("listChannelsOf"));

/**
 * Every public channel of the member's workspace, by name, each saying
 * whether the member is in it. For the roles `canBrowseChannels` allows;
 * this is a read, so it trusts the role `member` was read with in this
 * request.
 */
export const listPublicChannels = (
  member: WorkspaceMember,
  options: ChannelListOptions = {},
): Effect.Effect<
  ReadonlyArray<ChannelOfMember>,
  WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!canBrowseChannels(member.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* selectChannels(
      drizzle,
      member.workspaceId,
      member.userId,
      eq(channels.visibility, "public"),
      options,
    );
  }).pipe(Effect.withSpan("listPublicChannels"));

/**
 * Creates a channel in the member's workspace, with the member in it, in
 * one transaction. Who may: `canCreateChannels`, against their row inside
 * the write. A name another channel of the workspace has, "general"
 * included, fails with {@link ChannelNameInUse}.
 */
export const createChannel = (
  member: WorkspaceMember,
  input: { readonly name: string; readonly visibility: ChannelVisibility },
  options: ChannelListOptions = {},
): Effect.Effect<
  ChannelOfMember,
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | ChannelNameInUse | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canCreateChannels(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const [created] = yield* tx
          .insert(channels)
          .values({
            workspaceId: member.workspaceId,
            name: input.name,
            visibility: input.visibility,
            createdBy: actor.userId,
          })
          .returning({ id: channels.id })
          .pipe(Effect.mapError(toDatabaseError), Effect.mapError(nameInUseOr));
        if (created === undefined) {
          // `insert ... returning` gives back the row it wrote.
          return yield* Effect.die(new Error("Creating a channel returned no row."));
        }
        // The read position starts at 0, the new channel's latest sequence.
        yield* tx
          .insert(channelMembers)
          .values({ channelId: created.id, workspaceId: member.workspaceId, userId: actor.userId })
          .pipe(Effect.mapError(toDatabaseError));
        return yield* readChannel(tx, member.workspaceId, actor.userId, created.id, options);
      }),
    );
  }).pipe(Effect.withSpan("createChannel"));

/**
 * Renames the channel, if `canRenameChannel` allows it; never "general". A
 * name another channel of the workspace has fails with
 * {@link ChannelNameInUse}. The same name again changes nothing.
 */
export const renameChannel = (
  access: ChannelAccess,
  name: string,
  options: ChannelListOptions = {},
): Effect.Effect<
  ChannelOfMember,
  | NotAWorkspaceMember
  | NoChannelAccess
  | WorkspaceRoleNotAllowed
  | ChannelNameInUse
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        if (!canRenameChannel({ kind: channel.kind, actor, isGeneral: channel.isGeneral })) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        yield* (
          tx
            .update(channels)
            // `updated_at` is stamped by the column's `$onUpdate`.
            .set({ name })
            .where(
              and(eq(channels.id, access.channelId), eq(channels.workspaceId, access.workspaceId)),
            )
            .pipe(Effect.mapError(toDatabaseError), Effect.mapError(nameInUseOr))
        );
        return yield* readChannel(tx, access.workspaceId, actor.userId, access.channelId, options);
      }),
    );
  }).pipe(Effect.withSpan("renameChannel"));

/**
 * Sets the channel's own "Keep messages" (`messageRetention.ts`), or
 * `null` to follow its workspace again, for an owner or admin
 * (`canChangeMessageRetention`, asked of the actor's row locked and read
 * again), and answers the channel and whether it changed. A conversation
 * has no choice of its own: {@link WorkspaceRoleNotAllowed} for someone in
 * it, before anything else, as for every channel action. Nothing is
 * deleted here: the retention sweep deletes what is older than the new
 * cutoff within the hour.
 */
export const setChannelMessageRetention = (
  access: ChannelAccess,
  keep: RetentionChoice | null,
  options: ChannelListOptions = {},
): Effect.Effect<
  { readonly channel: ChannelOfMember; readonly changed: boolean },
  NotAWorkspaceMember | NoChannelAccess | WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        if (channel.kind !== "channel" || !canChangeMessageRetention(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const [before] = yield* tx
          .select({ messageRetention: channels.messageRetention })
          .from(channels)
          .where(
            and(eq(channels.id, access.channelId), eq(channels.workspaceId, access.workspaceId)),
          )
          .pipe(Effect.mapError(toDatabaseError));
        const changed = (before?.messageRetention ?? null) !== keep;
        if (changed) {
          yield* tx
            .update(channels)
            .set({ messageRetention: keep })
            .where(
              and(eq(channels.id, access.channelId), eq(channels.workspaceId, access.workspaceId)),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }
        const read = yield* readChannel(
          tx,
          access.workspaceId,
          actor.userId,
          access.channelId,
          options,
        );
        return { channel: read, changed };
      }),
    );
  }).pipe(Effect.withSpan("setChannelMessageRetention"));

/**
 * The person joins the channel by themselves, if `canJoinChannel` allows
 * it: a public channel, and not as a guest. Someone already in it succeeds
 * and nothing changes, so a retry after a lost answer is harmless.
 */
export const joinChannel = (
  access: ChannelAccess,
): Effect.Effect<
  void,
  NotAWorkspaceMember | NoChannelAccess | WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        // Before the shortcut below: someone in a conversation is refused,
        // not told they joined it.
        if (channel.kind !== "channel") {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (actor.isInChannel) {
          return yield* Effect.void;
        }
        if (
          !canJoinChannel({ kind: channel.kind, role: actor.role, visibility: channel.visibility })
        ) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        return yield* insertChannelMember(tx, access, actor.userId);
      }),
    );
  }).pipe(Effect.withSpan("joinChannel"));

/**
 * The person leaves the channel. Anyone may but from "general"
 * (`canLeaveChannel`). Someone not in a public channel they can see
 * succeeds and nothing changes, like a second join.
 *
 * The last person may leave. The channel then has nobody in it: a public
 * one can still be found and joined, and a private one is seen by nobody.
 * Nothing deletes it in this version.
 */
export const leaveChannel = (
  access: ChannelAccess,
): Effect.Effect<
  void,
  NotAWorkspaceMember | NoChannelAccess | WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        if (!canLeaveChannel({ kind: channel.kind, isGeneral: channel.isGeneral })) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (!actor.isInChannel) {
          return yield* Effect.void;
        }
        return yield* deleteChannelMember(tx, access, actor.userId);
      }),
    );
  }).pipe(Effect.withSpan("leaveChannel"));

/**
 * The people in the channel, by when they joined it. Anyone who may see the
 * channel may list them, someone looking at a public channel they are not
 * in included. Guests whose end date has passed are left out: they cannot
 * reach the channel (their rows are kept, and come back if their date is
 * extended). This is a read, so it trusts `access` from this request.
 */
export const listChannelMembers = (
  access: ChannelAccess,
): Effect.Effect<ReadonlyArray<ChannelMemberDetails>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* (
      drizzle
        .select({
          userId: channelMembers.userId,
          name: users.name,
          email: users.email,
          image: users.image,
          role: workspaceMembers.role,
          joinedAt: channelMembers.createdAt,
        })
        .from(channelMembers)
        .innerJoin(
          workspaceMembers,
          and(
            eq(workspaceMembers.workspaceId, channelMembers.workspaceId),
            eq(workspaceMembers.userId, channelMembers.userId),
          ),
        )
        .innerJoin(users, eq(users.id, channelMembers.userId))
        .where(
          and(
            eq(channelMembers.workspaceId, access.workspaceId),
            eq(channelMembers.channelId, access.channelId),
            activeMember,
          ),
        )
        // The user id breaks ties between people who joined in the same instant.
        .orderBy(asc(channelMembers.createdAt), asc(channelMembers.userId))
        .pipe(Effect.mapError(toDatabaseError))
    );
  }).pipe(Effect.withSpan("listChannelMembers"));

/**
 * Adds `targetUserId` to the channel, if `canAddToChannel` allows it. The
 * target must be an active member of the workspace (else
 * {@link WorkspaceMemberNotFound}). Someone already in it succeeds and
 * nothing changes.
 */
export const addChannelMember = (
  access: ChannelAccess,
  targetUserId: string,
): Effect.Effect<
  void,
  | NotAWorkspaceMember
  | NoChannelAccess
  | WorkspaceRoleNotAllowed
  | WorkspaceMemberNotFound
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel, memberRows, inChannel } = yield* lockChannel(tx, access, [
          targetUserId,
        ]);
        // Before looking at the target: a conversation's people are fixed.
        if (channel.kind !== "channel") {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const target = memberRows.find((row) => row.userId === targetUserId);
        if (target === undefined || !target.isActive) {
          return yield* new WorkspaceMemberNotFound();
        }
        if (!canAddToChannel({ kind: channel.kind, actor, targetRole: target.role })) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (inChannel.has(target.userId)) {
          return yield* Effect.void;
        }
        return yield* insertChannelMember(tx, access, target.userId);
      }),
    );
  }).pipe(Effect.withSpan("addChannelMember"));

/**
 * Removes `targetUserId` from the channel, if `canRemoveFromChannel` allows
 * it. Someone not in the channel, or not in the workspace, is
 * {@link ChannelMemberNotFound}. A guest whose end date has passed is still
 * in the channel and can be removed.
 */
export const removeChannelMember = (
  access: ChannelAccess,
  targetUserId: string,
): Effect.Effect<
  void,
  | NotAWorkspaceMember
  | NoChannelAccess
  | WorkspaceRoleNotAllowed
  | ChannelMemberNotFound
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel, memberRows, inChannel } = yield* lockChannel(tx, access, [
          targetUserId,
        ]);
        // Before looking at the target: a conversation's people are fixed.
        if (channel.kind !== "channel") {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const target = memberRows.find((row) => row.userId === targetUserId);
        if (target === undefined || !inChannel.has(target.userId)) {
          return yield* new ChannelMemberNotFound();
        }
        if (
          !canRemoveFromChannel({
            kind: channel.kind,
            actor,
            target: { userId: target.userId, role: target.role },
            isGeneral: channel.isGeneral,
          })
        ) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        return yield* deleteChannelMember(tx, access, target.userId);
      }),
    );
  }).pipe(Effect.withSpan("removeChannelMember"));
