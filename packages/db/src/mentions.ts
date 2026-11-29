import { type MentionClaims, mentionsNothing } from "@zeke/shared/mentionClaims";
import { maxMentionedPeople } from "@zeke/shared/mentionTokens";
import { unreadCountCap } from "@zeke/shared/unreadCounts";
import { and, type AnyColumn, eq, inArray, ne, type SQL, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { type DatabaseError, type Transaction, toDatabaseError } from "./Database.ts";
import type { ChannelAccess } from "./channels.ts";
import {
  channelMembers,
  type ChannelKind,
  messageMentions,
  type StoredMentions,
  workspaceMembers,
} from "./schema.ts";
import { activeMember } from "./workspaces.ts";

/**
 * Mentions: what a message mentions, resolved from our rows when it is
 * sent, and who it counts for (see `messageMentions` in `schema.ts` for
 * why there are two forms). The tokens in the text (`mentionTokens.ts` in
 * `@zeke/shared`) are only claims, read by a pure parser in the send:
 *
 * - `<@id>` mentions a person only when that id is an active member of the
 *   message's workspace at that moment; otherwise the token stays plain
 *   text, never an error. It counts for them (a `message_mentions` row)
 *   only when they are in the channel then and did not write it: someone
 *   mentioned who is not in the channel is shown, not counted, and not
 *   added to it.
 * - `<!channel>` and `<!here>` mention only in a channel, never in a
 *   conversation. `<!channel>` counts for everyone in the channel but the
 *   author; `<!here>` for those of them online, a list the server asked the
 *   workspace's room for before the send. In a plain thread reply (not also
 *   sent to the channel) neither counts for anyone, though both still show.
 *
 * At most `maxMentionedPeople` people a message: more is refused before
 * anything is read ({@link TooManyMentions}).
 *
 * Cost, which the send path depends on: a message with no token adds no
 * statement at all (the parser decides, and the insert carries a null). One
 * with tokens adds at most one statement to resolve the people against the
 * workspace's members, and one insert-select per kind of row (people,
 * `<!channel>`, `<!here>`), the last two each skipped when there is nothing
 * for it to write.
 */

/** A message names more than `maxMentionedPeople` people: refused. */
export class TooManyMentions extends Schema.TaggedError<
  TooManyMentions,
  { readonly brand: unique symbol }
>()("TooManyMentions", {}) {}

/** Refuses `claims` that name more than `maxMentionedPeople` people. */
export const checkMentionClaims = (claims: MentionClaims) =>
  claims.userIds.length > maxMentionedPeople ? Effect.fail(new TooManyMentions()) : Effect.void;

/**
 * Who a message's mentions counted for, from the rows a send wrote: the
 * people mentioned by name who got a row, whether `<!channel>` gave anyone
 * one, and whether `<!here>` did. What the live notice says (`mentions` in
 * `LiveChannelMessage`), never any text.
 */
export interface MentionRowsWritten {
  readonly userIds: ReadonlyArray<string>;
  readonly channel: boolean;
  readonly here: boolean;
}

/**
 * What `claims` mention in the channel `access` names, of kind `kind`, from
 * our rows: `null` when nothing counts. The people are the claimed ids that
 * are active members of the workspace now, read in one statement (none when
 * no person is claimed), in the order they were claimed. Inside the send's
 * transaction, after its locks.
 */
export const resolveMentions = (
  tx: Transaction,
  access: ChannelAccess,
  claims: MentionClaims,
  kind: ChannelKind,
): Effect.Effect<StoredMentions | null, DatabaseError> =>
  Effect.gen(function* () {
    if (mentionsNothing(claims)) {
      return null;
    }
    const isChannel = kind === "channel";
    let userIds: ReadonlyArray<string> = [];
    if (claims.userIds.length > 0) {
      const rows = yield* tx
        .select({ userId: workspaceMembers.userId })
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, access.workspaceId),
            inArray(workspaceMembers.userId, [...claims.userIds]),
            activeMember,
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));
      const active = new Set(rows.map((row) => row.userId));
      userIds = claims.userIds.filter((userId) => active.has(userId));
    }
    const mentions: StoredMentions = {
      userIds,
      channel: isChannel && claims.channel,
      here: isChannel && claims.here,
    };
    return mentionsNothing(mentions) ? null : mentions;
  });

/**
 * Writes the `message_mentions` rows of a message just inserted, each kind
 * in one insert-select from `channel_members`, so only people in the
 * channel now get one, and never `authorUserId`: the people `mentions`
 * names; for `<!channel>` everyone in the channel; for `<!here>` those in
 * it among `onlineUserIds` (skipped when `<!channel>` already gave everyone
 * one, or nobody is online). A plain reply (`isPlainReply`) writes no row
 * for either broadcast. A person a broadcast reaches who also got a row by
 * name keeps the one row (`on conflict do nothing`). Inside the send's
 * transaction.
 */
export const writeMentionRows = (
  tx: Transaction,
  access: ChannelAccess,
  input: {
    readonly messageId: string;
    readonly sequence: number;
    readonly authorUserId: string;
    readonly mentions: StoredMentions;
    readonly isPlainReply: boolean;
    readonly onlineUserIds: ReadonlyArray<string>;
  },
): Effect.Effect<MentionRowsWritten, DatabaseError> =>
  Effect.gen(function* () {
    /**
     * Inserts a row for each person in the channel whom `who` picks (all
     * of them for none), and answers who got one.
     */
    const insertFor = (who: SQL | undefined) =>
      tx
        .insert(messageMentions)
        .select(
          tx
            .select({
              workspaceId: sql`${access.workspaceId}::uuid`.as("workspace_id"),
              channelId: sql`${access.channelId}::uuid`.as("channel_id"),
              messageId: sql`${input.messageId}::uuid`.as("message_id"),
              sequence: sql`${input.sequence}::bigint`.as("sequence"),
              userId: channelMembers.userId,
            })
            .from(channelMembers)
            .where(
              and(
                eq(channelMembers.workspaceId, access.workspaceId),
                eq(channelMembers.channelId, access.channelId),
                ne(channelMembers.userId, input.authorUserId),
                who,
              ),
            ),
        )
        .onConflictDoNothing()
        .returning({ userId: messageMentions.userId })
        .pipe(
          Effect.mapError(toDatabaseError),
          Effect.map((rows) => rows.map((row) => row.userId)),
        );

    const { mentions } = input;
    const people =
      mentions.userIds.length === 0
        ? []
        : yield* insertFor(inArray(channelMembers.userId, [...mentions.userIds]));
    const broadcasts = !input.isPlainReply;
    const channel = broadcasts && mentions.channel ? yield* insertFor(undefined) : [];
    const here =
      broadcasts && mentions.here && !mentions.channel && input.onlineUserIds.length > 0
        ? yield* insertFor(inArray(channelMembers.userId, [...input.onlineUserIds]))
        : [];
    return { userIds: people, channel: channel.length > 0, here: here.length > 0 };
  });

/**
 * How many mentions of the person whose `channel_members` row the outer
 * query reads are past their read position, at most `unreadCountCap`:
 * their `message_mentions` rows in the channel with a later sequence, read
 * through `message_mentions_count_idx`. Every row counts (a plain reply's
 * too), and none is ever the person's own message.
 */
export const mentionCountOf = (row: {
  readonly channelId: AnyColumn;
  readonly userId: AnyColumn;
  readonly lastReadSequence: AnyColumn;
}) =>
  sql<number>`(select count(*) from (
    select 1 from ${messageMentions}
    where ${messageMentions.channelId} = ${row.channelId}
      and ${messageMentions.userId} = ${row.userId}
      and ${messageMentions.sequence} > ${row.lastReadSequence}
    limit ${sql.raw(String(unreadCountCap))}
  ) as mentioned)`.mapWith(Number);
