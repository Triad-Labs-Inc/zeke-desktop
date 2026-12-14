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
 * One statement for every person, aggregated per user in Postgres:
 * unmuted conversations probe only `messages_unread_idx` (never
 * `message_mentions_count_idx`), and channels and muted conversations probe
 * only `message_mentions_count_idx` (never `messages_unread_idx`).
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
      counts.set(row.userId, row.badgeCount);
    }
    return counts;
  }).pipe(Effect.withSpan("listBadgeCounts"));

/**
 * The query of {@link listBadgeCounts}: one aggregated row per user.
 * Its own function so a test can `EXPLAIN` exactly what it runs.
 */
export const badgeRowsQuery = (
  db: EffectPgDatabase | Transaction,
  userIds: ReadonlyArray<string>,
) =>
  db
    .select({
      userId: channelMembers.userId,
      // Matches `badgeCountOfChannel`: an unmuted conversation counts its
      // unread messages; a channel or muted conversation counts only its
      // mentions. Evaluating only the needed branch avoids probing both
      // indexes on every conversation.
      badgeCount: sql<number>`coalesce(sum(
        case
          when ${channels.kind} = 'conversation' and ${channelMembers.notify} <> 'nothing'
            then ${unreadCountOf(channelMembers)}
          else ${mentionCountOf(channelMembers)}
        end
      ), 0)::int`.mapWith(Number),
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
    )
    .groupBy(channelMembers.userId);
