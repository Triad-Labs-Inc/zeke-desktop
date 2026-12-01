import { maxFilesPerMessage } from "@zeke/shared/messageFileRules";
import { type SQL, sql } from "drizzle-orm";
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
 * one keeps its thread, and the copy's sequences keep no gap.
 *
 * Files are not copied: they stay with the original conversation (no row
 * is shared, so their removal rules do not change), and a copied message
 * has a `file_count` of 0. It says how many its original had instead, in
 * `files_not_copied`, so the window can say they were not carried over:
 * nothing else of them is copied, no name, size, kind or preview. A
 * message of files alone, a reply too, is copied like any other, with its
 * author, time and empty text and only that count, so every row is copied
 * and the threads and their summaries stay as they are. A copy of a copy
 * carries the count on (a copy has no file of its own). A tombstone is
 * copied with no count, also one a Worker from before files deleted, whose
 * `file_count` is still above 0: a deleted message shows no file.
 * Reactions (`message_reactions`) are not copied either: a copied message
 * starts with none.
 *
 * Each copy keeps its original's `position` (`messagePositions.ts`) when
 * the original is `positions_ready` (`copyPositions`, read under its
 * lock), so the copied history keeps its order by time as it keeps its
 * sequences, and its history line comes after them. From an original not
 * ready yet, which may be half backfilled (some rows placed, some not),
 * no position is copied: the new conversation is not ready either, and
 * the backfill places all of its rows from the start.
 *
 * A second statement copies what each person had seen of the copied
 * threads (`thread_reads`), onto the copied parents: everyone who had a
 * row is one of the original's people, all of whom are in the new
 * conversation, so a thread they had seen does not show "New" there. It
 * reads the original's parents through its messages, then each parent's
 * rows by `thread_reads`' primary key. A row of a parent with no reply (a
 * thread only opened) says nothing worth copying.
 */
export const copyHistory = (
  tx: Transaction,
  access: ChannelAccess,
  channelId: string,
  options: { readonly copyPositions: boolean },
) =>
  Effect.andThen(
    copyEntries(tx, access, channelId, options),
    copyThreadReads(tx, access, channelId),
  );

/** Exported for the test that reads its plan: one pass over the original, with no join. */
export const copyEntriesStatement = (
  access: ChannelAccess,
  channelId: string,
  options: { readonly copyPositions: boolean },
) =>
  sql`insert into messages (
        id, workspace_id, channel_id, sequence, author_user_id, client_message_id, text,
        created_at, kind, event, parent_message_id, also_in_channel, reply_count,
        last_reply_at, last_reply_sequence, mentions, recent_replier_ids, deleted_at,
        files_not_copied, position
      )
      select
        ${copyIdOf(channelId, sql`original.id`)}, original.workspace_id, ${channelId}::uuid,
        original.sequence, original.author_user_id, original.client_message_id, original.text,
        original.created_at, original.kind, original.event,
        ${copyIdOf(channelId, sql`original.parent_message_id`)},
        original.also_in_channel, original.reply_count, original.last_reply_at,
        original.last_reply_sequence, original.mentions, original.recent_replier_ids,
        original.deleted_at,
        case
          when original.deleted_at is not null then 0
          else least(original.files_not_copied + original.file_count, ${sql.raw(String(maxFilesPerMessage))})
        end,
        ${options.copyPositions ? sql`original.position` : sql`null::bigint`}
      from messages as original
      where original.workspace_id = ${access.workspaceId}::uuid
        and original.channel_id = ${access.channelId}::uuid`;

const copyEntries = (
  tx: Transaction,
  access: ChannelAccess,
  channelId: string,
  options: { readonly copyPositions: boolean },
) =>
  tx
    .execute(copyEntriesStatement(access, channelId, options))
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
        and parent.reply_count > 0`,
    )
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * The id of the copy, in `channelId`, of the row `originalId` names; null
 * for null. A name-based UUID of version 3 (MD5), with its version and
 * variant set, so it reads as a UUID everywhere one is checked.
 */
const copyIdOf = (channelId: string, originalId: SQL) =>
  sql`overlay(overlay(md5(${channelId}::text || ':' || ${originalId}::text) placing '3' from 13) placing '8' from 17)::uuid`;
