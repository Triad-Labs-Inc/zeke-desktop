import { isMutedSetting } from "@zeke/shared/notifySettings";
import { badgeCountOfChannel } from "@zeke/shared/unreadCounts";
import { and, inArray, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  toDatabaseError,
  type Transaction,
} from "./Database.ts";
import {
  isListedMembershipFor,
  membershipChannel,
  membershipConversationPeople,
  membershipWorkspaceMember,
} from "./conversationLists.ts";
import { mentionCountOf } from "./mentions.ts";
import { unreadCountOf } from "./readPositions.ts";
import { channelMembers, channels, conversationPeople, workspaceMembers } from "./schema.ts";

/**
 * The app badge of each of `userIds`: unread direct messages and unread
 * mentions in channels over every workspace they are an active member of
 * (a guest's end date not passed), by `badgeCountOfChannel` in
 * `@zeke/shared/unreadCounts`, the rule the desktop Dock follows. Each
 * person counts the very rows `listChannelSequences` gives their desktop
 * app (the listed memberships of `conversationLists.ts`), with the same
 * capped counts (`unreadCountOf`, `mentionCountOf`).
 *
 * It acts for nobody, like the reads of push recipients: the user ids come
 * from the session (`GET /api/push/badge`) or from those reads, and only the
 * person's own memberships are read. Someone with no workspace counts 0.
 *
 * One statement for every person; each channel costs one short probe of
 * `message_mentions_count_idx`, and each conversation one of
 * `messages_unread_idx` too, bounded by `unreadCountCap`.
 */
export const listBadgeCounts = (
  userIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlyMap<string, number>, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (userIds.length === 0) {
      return new Map<string, number>();
    }
    const rows = yield* badgeRowsQuery(drizzleOf(yield* Database), userIds).pipe(
      Effect.mapError(toDatabaseError),
    );
    const counts = new Map(userIds.map((userId) => [userId, 0]));
    for (const row of rows) {
      const counted = badgeCountOfChannel({
        isConversation: row.kind === "conversation",
        muted: isMutedSetting(row.notify),
        unreadCount: row.unreadCount,
        mentionCount: row.mentionCount,
      });
      counts.set(row.userId, (counts.get(row.userId) ?? 0) + counted);
    }
    return counts;
  }).pipe(Effect.withSpan("listBadgeCounts"));

/**
 * The query of {@link listBadgeCounts}: one row per channel each person
 * counts in. Its own function so a test can `EXPLAIN` exactly what it runs.
 */
export const badgeRowsQuery = (
  db: EffectPgDatabase | Transaction,
  userIds: ReadonlyArray<string>,
) =>
  db
    .select({
      userId: channelMembers.userId,
      kind: channels.kind,
      notify: channelMembers.notify,
      // Only a conversation counts its unread messages (`badgeCountOfChannel`):
      // a channel's are never walked, however long its history.
      unreadCount: sql<number>`case when ${channels.kind} = 'conversation'
        then ${unreadCountOf(channelMembers)} else 0 end`.mapWith(Number),
      mentionCount: mentionCountOf(channelMembers),
    })
    .from(channelMembers)
    .innerJoin(workspaceMembers, membershipWorkspaceMember)
    .innerJoin(channels, membershipChannel)
    .leftJoin(conversationPeople, membershipConversationPeople)
    .where(
      and(
        // `workspace_members_user_id_idx` finds each person's workspaces.
        inArray(workspaceMembers.userId, [...new Set(userIds)]),
        isListedMembershipFor(channelMembers.userId),
      ),
    );
