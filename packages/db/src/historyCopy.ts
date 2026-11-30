import { type SQL, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Transaction, toDatabaseError } from "./Database.ts";
import type { ChannelAccess } from "./channels.ts";
import { recentRepliersLeft } from "./messageDeletes.ts";

/**
 * Copies every entry of the conversation `access` names into the new
 * conversation `channelId`, for `addConversationPeople` with shared
 * history, in one statement: the same sequences, authors, times, client
 * ids, kinds and events (earlier history lines included), and the same
 * threads, with new ids. Call it only in that write's transaction, which
 * holds the original's lock and checked the copy limit.
 *
 * A copy's id is a name made from the new conversation's id and the
 * original row's id, so each reply's parent is the copy of its original
 * parent with no join at all: a join of the copies to themselves is a
 * nested loop over the whole history whenever Postgres guesses the
 * conversation small, as it does right after the history was written,
 * and that takes seconds at the copy limit. No copied reply can point at
 * a row of the original conversation: the composite parent foreign key
 * would refuse one (it is checked at the end of the statement, when every
 * parent is in). The names are not secrets: every read checks access to
 * the channel, whatever id it names, and a conversation is copied into
 * once (`md5` only mixes the two ids into one name). The thread summaries
 * (their recent repliers too) and `also_in_channel` are copied as they
 * are: the copy holds the same replies. So is `mentions`, so the copied
 * text shows its mentions, but no `message_mentions` row: a copy counts as
 * a mention for nobody. A tombstone is copied as a tombstone, with its
 * `deleted_at`: its text and mentions are already gone, so nothing comes
 * back, a hidden one stays hidden in the copy as in the original, a shown
 * one keeps its thread.
 *
 * Files are not copied: they stay with the original conversation (no row
 * is shared, so their removal rules do not change), and a copied message
 * has a `file_count` of 0. A message sent with files and a text is copied
 * with its text alone. A message of files alone, not deleted, would be a
 * blank message once copied, which nothing else lets exist. So one with a
 * reply that is copied (a picture with a discussion under it) is copied as
 * a shown tombstone, deleted when it was sent, with no text and no
 * mentions, so its thread survives and reads "This message was deleted."
 * above the replies; one with no copied reply is left out
 * ({@link droppedIds}). A reply of files alone is left out too, and a
 * thread that loses one has its summary worked out again from the replies
 * copied ({@link fixSummaries}): a tombstone whose replies are all gone
 * that way, or deleted, is hidden, as any tombstone with no reply. Every
 * copied row keeps its sequence, so the copy has a gap where a row was
 * left out (sequence 1 too), as a page has where it hides a deleted
 * message; its latest sequence, and so the read positions and the next
 * history line, stay the original's. The copy limit counts the original's
 * entries (its latest sequence), what the statement reads, so it can
 * refuse a history whose copy would hold fewer.
 *
 * A second statement copies what each person had seen of the copied
 * threads (`thread_reads`), onto the copied parents: everyone who had a
 * row is one of the original's people, all of whom are in the new
 * conversation, so a thread they had seen does not show "New" there. It
 * reads the original's parents through its messages, then each parent's
 * rows by `thread_reads`' primary key. A row of a parent with no reply (a
 * thread only opened) says nothing worth copying.
 */
export const copyHistory = (tx: Transaction, access: ChannelAccess, channelId: string) =>
  copyEntries(tx, access, channelId).pipe(
    Effect.andThen(fixSummaries(tx, access, channelId)),
    Effect.andThen(copyThreadReads(tx, access, channelId)),
  );

/**
 * The text of a message with no words: only the whitespace
 * `String.prototype.trim` removes, which is what `messageTextProblem` calls
 * empty (tab, vertical tab, form feed, space, no-break space, the other
 * space separators, the byte order mark, and the line terminators), as a
 * Postgres regular expression. Exported so a test can hold it to `trim`.
 */
export const blankTextPattern =
  "^[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*$";

/** Whether the row `alias` names is a message of files alone, not deleted (see the top of this file). */
const isFilesAlone = (alias: string) => {
  const row = sql.raw(alias);
  return sql`(${row}.file_count > 0 and ${row}.deleted_at is null and ${row}.text ~ ${blankTextPattern})`;
};

/**
 * The ids of the original's rows the copy leaves out: its messages of files
 * alone with no reply that is copied, which takes in every reply of files
 * alone (a reply has no replies). A row not left out keeps its parent: a
 * parent left out has no reply but those, left out with it. The parents
 * with a copied reply are one scan of the channel, read as one hashed set:
 * asking each row of files alone for its replies is a nested loop that
 * scans the channel once per row whenever Postgres guesses the
 * conversation small (see the top of this file).
 */
const droppedIds = (access: ChannelAccess) =>
  sql`select alone.id from messages as alone
    where alone.workspace_id = ${access.workspaceId}::uuid
      and alone.channel_id = ${access.channelId}::uuid
      and ${isFilesAlone("alone")}
      and alone.id not in (
        select reply.parent_message_id from messages as reply
        where reply.workspace_id = ${access.workspaceId}::uuid
          and reply.channel_id = ${access.channelId}::uuid
          and reply.parent_message_id is not null
          and not ${isFilesAlone("reply")}
      )`;

/**
 * Exported for the test that reads its plan: one pass over the original,
 * with the rows left out as one hashed set.
 */
export const copyEntriesStatement = (access: ChannelAccess, channelId: string) =>
  sql`insert into messages (
        id, workspace_id, channel_id, sequence, author_user_id, client_message_id, text,
        created_at, kind, event, parent_message_id, also_in_channel, reply_count,
        last_reply_at, last_reply_sequence, mentions, recent_replier_ids, deleted_at
      )
      select
        ${copyIdOf(channelId, sql`original.id`)}, original.workspace_id, ${channelId}::uuid,
        original.sequence, original.author_user_id, original.client_message_id,
        case when shape.files_alone then '' else original.text end,
        original.created_at, original.kind, original.event,
        ${copyIdOf(channelId, sql`original.parent_message_id`)},
        original.also_in_channel, original.reply_count, original.last_reply_at,
        original.last_reply_sequence,
        case when shape.files_alone then null else original.mentions end,
        original.recent_replier_ids,
        case when shape.files_alone then original.created_at else original.deleted_at end
      from messages as original
      cross join lateral (select ${isFilesAlone("original")} as files_alone) as shape
      where original.workspace_id = ${access.workspaceId}::uuid
        and original.channel_id = ${access.channelId}::uuid
        and original.id not in (${droppedIds(access)})`;

const copyEntries = (tx: Transaction, access: ChannelAccess, channelId: string) =>
  tx
    .execute(copyEntriesStatement(access, channelId))
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * Works out again, from the replies copied, the summary of each copied
 * thread that lost a reply of files alone: as `uncountReply` in
 * `messageDeletes.ts` keeps it, the replies not deleted counted, the
 * newest of them, and the recent repliers walked down
 * `messages_thread_idx`. A history with no such reply (nearly every one)
 * updates nothing.
 */
const fixSummaries = (tx: Transaction, access: ChannelAccess, channelId: string) =>
  tx
    .execute(
      sql`with lost as (
        select distinct ${copyIdOf(channelId, sql`reply.parent_message_id`)} as id
        from messages as reply
        where reply.workspace_id = ${access.workspaceId}::uuid
          and reply.channel_id = ${access.channelId}::uuid
          and reply.parent_message_id is not null
          and ${isFilesAlone("reply")}
      )
      update messages as parent
      set reply_count = counted.replies,
        last_reply_at = newest.created_at,
        last_reply_sequence = newest.sequence,
        recent_replier_ids = case
          when counted.replies = 0 then '{}'::text[]
          else ${recentRepliersLeft(sql`parent.id`, channelId)}
        end
      from lost
      cross join lateral (
        select count(*)::integer as replies from messages as copied
        where copied.parent_message_id = lost.id
          and copied.channel_id = ${channelId}::uuid
          and copied.deleted_at is null
      ) as counted
      left join lateral (
        select copied.created_at, copied.sequence from messages as copied
        where copied.parent_message_id = lost.id
          and copied.channel_id = ${channelId}::uuid
          and copied.deleted_at is null
        order by copied.sequence desc
        limit 1
      ) as newest on true
      where parent.workspace_id = ${access.workspaceId}::uuid
        and parent.channel_id = ${channelId}::uuid
        and parent.id = lost.id`,
    )
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

const copyThreadReads = (tx: Transaction, access: ChannelAccess, channelId: string) =>
  tx
    .execute(
      sql`insert into thread_reads (
        workspace_id, channel_id, parent_message_id, user_id, last_seen_sequence
      )
      select
        parent.workspace_id, ${channelId}::uuid, ${copyIdOf(channelId, sql`parent.id`)},
        seen.user_id, seen.last_seen_sequence
      from messages as parent
      join thread_reads as seen on seen.parent_message_id = parent.id
      where parent.workspace_id = ${access.workspaceId}::uuid
        and parent.channel_id = ${access.channelId}::uuid
        and parent.reply_count > 0
        and parent.id not in (${droppedIds(access)})`,
    )
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * The id of the copy, in `channelId`, of the row `originalId` names; null
 * for null. A name-based UUID of version 3 (MD5), with its version and
 * variant set, so it reads as a UUID everywhere one is checked.
 */
const copyIdOf = (channelId: string, originalId: SQL) =>
  sql`overlay(overlay(md5(${channelId}::text || ':' || ${originalId}::text) placing '3' from 13) placing '8' from 17)::uuid`;
