import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Transaction, toDatabaseError } from "./Database.ts";
import type { ChannelAccess } from "./channels.ts";

/**
 * Copies every entry of the conversation `access` names into the new
 * conversation `channelId`, for `addConversationPeople` with shared
 * history, in one statement: the same sequences, authors, times, client
 * ids, kinds and events (earlier history lines included), and the same
 * threads, with new ids. Call it only in that write's transaction, which
 * holds the original's lock and checked the copy limit.
 *
 * Every row gets its new id first, in a materialized CTE so each id is
 * made once, and each reply's parent is then the new id of its original
 * parent: the CTE is joined twice, once for the row and once for its
 * parent. So no copied reply points at a row of the original conversation,
 * and the composite parent foreign key would refuse one that did (it is
 * checked at the end of the statement, when every parent is in). The
 * thread summaries and `also_in_channel` are copied as they are: the copy
 * holds the same replies.
 */
export const copyHistory = (tx: Transaction, access: ChannelAccess, channelId: string) =>
  tx
    .execute(
      sql`with new_ids as materialized (
        select id as old_id, gen_random_uuid() as new_id
        from messages
        where workspace_id = ${access.workspaceId}::uuid and channel_id = ${access.channelId}::uuid
      )
      insert into messages (
        id, workspace_id, channel_id, sequence, author_user_id, client_message_id, text,
        created_at, kind, event, parent_message_id, also_in_channel, reply_count,
        last_reply_at, last_reply_sequence
      )
      select
        row_id.new_id, original.workspace_id, ${channelId}::uuid, original.sequence,
        original.author_user_id, original.client_message_id, original.text,
        original.created_at, original.kind, original.event, parent_id.new_id,
        original.also_in_channel, original.reply_count, original.last_reply_at,
        original.last_reply_sequence
      from messages as original
      join new_ids as row_id on row_id.old_id = original.id
      left join new_ids as parent_id on parent_id.old_id = original.parent_message_id
      where original.workspace_id = ${access.workspaceId}::uuid
        and original.channel_id = ${access.channelId}::uuid`,
    )
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
