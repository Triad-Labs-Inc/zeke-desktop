import type { RetentionChoice } from "@zeke/shared/messageRetention";
import { and, asc, desc, eq, exists, or, type SQL, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { toDatabaseError, type Transaction } from "./Database.ts";
import { historyStatusOf, latestHistoryOf, type SlackHistoryStatus } from "./historyBand.ts";
import { shownPinCountOf } from "./pinRows.ts";
import {
  type ChannelVisibility,
  channelFavorites,
  channelMembers,
  channels,
  slackChannels,
  slackLinks,
  users,
  workspaceMembers,
  workspaces,
} from "./schema.ts";
import {
  type SlackSharedInviteDetails,
  latestSharedInviteOf,
  sharedInviteOf,
} from "./slack/slackSharedInviteRows.ts";
import { activeMember } from "./workspaces.ts";

/**
 * How `channels.ts` reads channels as one person sees them: the one list
 * statement behind every channel answer (the person's list, Browse, and
 * the channel a write just changed). `channels.ts` exports what the rest
 * of the package uses from here; `index.ts` exports only the types.
 */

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
  /** Whether the person starred it (`channelFavorites.ts`). */
  readonly isFavorite: boolean;
  /**
   * The Slack channel it is synced with (`slackLinks.ts`), or `null` for
   * none: the sidebar and the header show Slack's mark.
   */
  readonly slack: {
    readonly channelName: string;
    /** Whether the Slack channel is shared with another company (Slack Connect). */
    readonly shared: boolean;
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
    /** Latest Slack Connect external invite sent from Zeke; left out when none exists. */
    readonly sharedInvite?: SlackSharedInviteDetails;
  } | null;
  /**
   * How long it keeps messages (`messageRetention.ts`): its own choice
   * (`null`: it follows the workspace) and what it keeps.
   */
  readonly messageRetention: {
    readonly own: RetentionChoice | null;
    readonly keep: RetentionChoice;
  };
  /** How many pins it shows now (`pinRows.ts`): not deleted, not past what it keeps. */
  readonly pinnedCount: number;
  /** What it is for, or `null` for none. */
  readonly description: string | null;
  /** When it was archived, or `null` while active: nobody joins it then. */
  readonly archivedAt: Date | null;
  readonly createdAt: Date;
  /**
   * Who created it, by name: `null` once their account is gone. Never their
   * id or email: whoever sees the channel may see this.
   */
  readonly createdByName: string | null;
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

/** Internal read options carrying per-query privacy gates. */
export interface ChannelReadOptions extends ChannelListOptions {
  /**
   * Whether to include `slack.sharedInvite` for linked channels the caller is
   * in. Never enabled for public-channel browsing or for guests.
   */
  readonly includeSharedInvite?: boolean;
}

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
  options: ChannelReadOptions = {},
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
        isFavorite: sql<boolean>`${channelFavorites.userId} is not null`,
        // Through `pinned_messages_channel_pinned_at_idx`: nothing to read
        // for a channel with no pin.
        pinnedCount: shownPinCountOf(
          sql`${channels.id}`,
          sql`${channels.messageRetention}`,
          sql`(select ${workspaces.messageRetention} from ${workspaces}
            where ${workspaces.id} = ${channels.workspaceId})`,
        ),
        description: channels.description,
        archivedAt: channels.archivedAt,
        createdAt: channels.createdAt,
        createdByName: users.name,
        retentionOwn: channels.messageRetention,
        // Its own choice, else its workspace's (its primary key), else forever.
        retentionKeep: sql<RetentionChoice>`coalesce(${channels.messageRetention}, (
          select ${workspaces.messageRetention} from ${workspaces}
          where ${workspaces.id} = ${channels.workspaceId}
        ), 'forever')`,
        slackChannelName: slackChannels.name,
        slackShared: slackChannels.isShared,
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
        // Only for a linked channel the caller is in (when allowed): one row from its shared invites' index.
        slackSharedInvite:
          options.includeSharedInvite === true
            ? sql<unknown>`case when ${slackLinks.id} is null or ${channelMembers.userId} is null then null else ${latestSharedInviteOf(slackLinks.id, slackLinks.workspaceId)} end`
            : sql<null>`null`,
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
      // The person's own star, through its primary key: at most one row.
      .leftJoin(
        channelFavorites,
        and(eq(channelFavorites.channelId, channels.id), eq(channelFavorites.userId, userId)),
      )
      // The creator's name, through `users`' primary key: none once the
      // account is gone (`created_by` is then null).
      .leftJoin(users, eq(users.id, channels.createdBy))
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
export const selectChannels = (
  db: EffectPgDatabase | Transaction,
  workspaceId: string,
  userId: string,
  filter: SQL | undefined,
  options: ChannelReadOptions,
) =>
  channelListQuery(db, workspaceId, userId, filter, options).pipe(
    Effect.mapError(toDatabaseError),
    Effect.map((rows) =>
      rows.map(
        ({
          slackChannelName,
          slackShared,
          slackHistory,
          slackSharedInvite,
          slackSynced,
          slackBotPosts,
          retentionOwn,
          retentionKeep,
          ...row
        }): ChannelOfMember => {
          const sharedInvite = sharedInviteOf(slackSharedInvite);
          return {
            ...row,
            messageRetention: { own: retentionOwn, keep: retentionKeep },
            slack:
              slackChannelName === null
                ? null
                : {
                    channelName: slackChannelName,
                    shared: slackShared ?? false,
                    history: historyStatusOf(slackHistory),
                    synced: slackSynced,
                    ...(slackBotPosts === null ? {} : { botPosts: slackBotPosts }),
                    ...(sharedInvite === null ? {} : { sharedInvite }),
                  },
          };
        },
      ),
    ),
  );

/** One channel as the acting person sees it, read inside the write that just changed it. */
export const readChannel = (
  tx: Transaction,
  workspaceId: string,
  userId: string,
  channelId: string,
  options: ChannelReadOptions,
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
