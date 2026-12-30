import {
  excerptOfParent,
  noSlackNames,
  type ParentText,
  parentTextOf,
  type SlackNames,
  slackNamesOf,
} from "@zeke/shared/mentionClaims";
import {
  DocSharedCard,
  isDroppedMessage,
  LinkPreviews,
  Message,
  MessageEvent,
  MessageFile,
  SlackLinkedEvent,
  MessageMentions,
  MessagePin,
  MessageReaction,
  SlackAuthor,
  SlackFile,
  ThreadSummary,
} from "@zeke/shared";
import { slackNotSentCode, slackNotSentOfCode } from "@zeke/shared/slackNotSent";
import { DateTime, Option, Schema } from "effect";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { jsonColumn, numberOf, type Row, textOf, unusableOnFailure } from "./cacheSql.ts";
import {
  asPosition,
  isLateSummary,
  isPlaced,
  knowledgeAfterThreadPage,
  lateMessagePlace,
  maxLateSummaries,
  type MessageStretch,
  type PlacedMessage,
  type Position,
  type PositionSpan,
  positionOf,
  positionPlus,
  repliesInSpan,
  type Sequence,
  summaryGoesWhole,
  type ThreadCursor,
  type ThreadStretch,
} from "./messageRuns.ts";

/**
 * The message rows of a cache file's runs: reading a run's main list and
 * a thread's replies, and writing what the server answered, with what it
 * tells of threads. `cacheDatabase.ts` decides which run and which span
 * (the rule of `messageRuns.ts`); this module reads and writes the rows of
 * one run it names. Synchronous, throwing on any problem, and logging
 * nothing, like the rest of the cache's statements.
 *
 * Every statement is indexed and small: a run's main list reads by
 * position (by time) through `messages_main_list_position_idx`, whose
 * `WHERE` every main-list read repeats word for word ({@link mainListRow}),
 * so a run whose newest rows are mostly replies is read without walking
 * them; a thread's replies read through `messages_thread_idx`, by
 * sequence, in the same order as by position within a thread, inside the
 * span of positions the thread is known for; anything about one row goes
 * through the primary key `(run_id, sequence)`. `test/cacheMessages.test.ts`
 * checks each statement's plan ({@link messageRowStatements}).
 *
 * A thread's summary on its parent's row only moves forward (a larger
 * `last_reply_sequence`), so a late answer never puts an older count
 * back; what the account's person has seen of it (`thread_seen`) moves
 * forward on its own, from whichever answer says more, as in
 * `messageViews.ts`. Whether they follow it (`thread_following`) is the
 * server's latest word, since an unfollow turns it off: a server answer
 * writes it as it came (`seenFromServer`), and so does a follow or
 * unfollow ({@link setThreadFollow}); only a run replaced, or a late
 * summary, keeps the larger of two cached copies (`seenForward`). `thread_known_from` on a parent follows
 * `knowledgeAfterThreadPage`, the same rule as the open thread in
 * `openThread.ts`.
 *
 * A message's text, `edited_at`, mentions, reactions, author and whether it
 * is deleted move with its `change` (0 for a message never changed): a row is
 * replaced only by a copy with a larger one, from any source (`insert`,
 * `applyChange`), as in `messageViews.ts`. A parent's summary goes back
 * only as `summaryGoesWhole` in `messageRuns.ts` says, the rule the state
 * follows too: a larger `change` alone is not enough (an edit stamps one,
 * and a reply read since can be newer than the copy), but a copy at least
 * as new brings it whole once the last reply the row names is a tombstone
 * of the run, or a deleted copy of the same write or of an earlier page
 * of the same catch-up (`deletedBefore`). Never the text with
 * it. The forward-only moves of a summary skip one whose last reply is a
 * deleted row of the run (`summaryForward`), which only a page read before
 * the delete can carry.
 *
 * A deleted message stays a row, a tombstone with no text, mentions,
 * `edited_at` or author: a copy read before the delete cannot bring it
 * back, and the run's span stays what it claims ("a run's gaps are
 * legitimate"). Only a parent with replies left shows as deleted; every
 * other tombstone is read by no statement ({@link shownRow}). A deleted
 * copy of a message the run does not hold is written as a tombstone when
 * it lies inside the run's span, so a page read before the delete cannot
 * bring that one back either. Overwriting a row's text, as an edit does,
 * calls `noteTextOverwritten`, so `Cache.ts` truncates the write-ahead log
 * after the write.
 *
 * A reply's `parent_excerpt` is the start of its parent's text, which
 * nothing may keep once the parent is edited or deleted (a queued reply in
 * `unsent_messages` follows it too: `updateQueuedExcerpts` in `Cache.ts`).
 * So it is stored only on a
 * reply that shows in the main list too, the only one that draws it; a
 * plain reply stores an empty excerpt (the thread panel shows the parent
 * itself). On such a reply it follows the parent: every one of them takes
 * the parent's new text when an edit of the parent is saved, and an empty
 * excerpt when its delete is (`replyExcerpts`), and a reply read again
 * takes the excerpt it was read with (`insert`). An excerpt read before an
 * edit or a delete can come back that way; the page that brought it also
 * lowers what the run knows of its changes, so the catch-up of changes
 * writes the change's excerpt again.
 */

const decodeMessages = unusableOnFailure(Schema.decodeUnknownSync(Schema.Array(Message)));

/** When a message was last edited, as its column holds it: NULL when never. */
const editedAtOf = (message: Message) =>
  message.editedAt === undefined || message.editedAt === null
    ? null
    : DateTime.formatIso(message.editedAt);

/** When a message was deleted, as its column holds it: NULL while it is not. */
const deletedAtOf = (message: Message) =>
  message.deletedAt === undefined || message.deletedAt === null
    ? null
    : DateTime.formatIso(message.deletedAt);
const encodeEvent = Schema.encodeSync(Schema.Union([MessageEvent, SlackLinkedEvent]));

/**
 * A doc card (`docShared`) as the cache keeps it in a message's `event`
 * column, so a card is never a written message to the retention check
 * either (`heldPastRetentionSql`), as on the server.
 */
const CachedDocSharedEvent = Schema.TaggedStruct("DocShared", DocSharedCard.fields);
const encodeCachedDocShared = Schema.encodeSync(CachedDocSharedEvent);
const decodeCachedDocShared = Schema.decodeUnknownOption(CachedDocSharedEvent);

/** A message's `event` column: its event, its doc card, or NULL for a written message. */
const eventColumnOf = (message: Message) => {
  if (message.event !== null) {
    return JSON.stringify(encodeEvent(message.event));
  }
  return message.docShared === undefined
    ? null
    : JSON.stringify(encodeCachedDocShared({ _tag: "DocShared", ...message.docShared }));
};

/** The `event` column read back as the message's fields: a doc card is `docShared`. */
const eventFields = (column: SQLOutputValue | undefined) => {
  const held = jsonColumn(column);
  return Option.match(decodeCachedDocShared(held), {
    onNone: () => ({ event: held }),
    onSome: ({ _tag, ...docShared }) => ({ event: null, docShared }),
  });
};
const encodeMentions = Schema.encodeSync(MessageMentions);
const decodeMentionsColumn = unusableOnFailure(
  Schema.decodeUnknownSync(Schema.NullOr(MessageMentions)),
);

/**
 * The Slack names of a `mentions` column (`slackNamesOf`), for a reply's
 * excerpt of a parent held: a value that does not read back makes the
 * file unusable, as on any read of the row.
 */
const slackNamesOfColumn = (column: SQLOutputValue | undefined): SlackNames =>
  column === null || column === undefined
    ? noSlackNames
    : slackNamesOf(decodeMentionsColumn(jsonColumn(column)));
const encodeReactions = Schema.encodeSync(Schema.Array(MessageReaction));
const encodeSlackAuthor = Schema.encodeSync(SlackAuthor);

/** A message's Slack author as its column holds it: JSON, `null` for none. */
const slackAuthorColumnOf = (message: Message) =>
  message.slackAuthor === undefined || message.slackAuthor === null
    ? null
    : JSON.stringify(encodeSlackAuthor(message.slackAuthor));

/** An app's message's Slack address as its column holds it, `null` for none. */
const openInSlackOf = (message: Message) => message.openInSlack ?? null;

/** Whether a message came from Slack, as its column holds it. */
const fromSlackOf = (message: Message) => (message.fromSlack === true ? 1 : 0);

/**
 * Whether what the person wrote about a message did not reach Slack, and
 * why, as its column holds it (`slackNotSentCode`: 0 for not).
 */
const slackNotSentOf = (message: Message) =>
  slackNotSentCode(message.slackNotSent === true, message.slackNotSentReason ?? null);

/**
 * Whether a message was written in Zeke inside a synced Slack DM without
 * going to Slack, as its column holds it (0 for tombstones and everything else).
 */
const onlyInZekeOf = (message: Message) =>
  deletedAtOf(message) === null && message.onlyInZeke === true ? 1 : 0;

/** The agent that sent a message as its author, as its column holds it; none once deleted. */
const sentByAgentOf = (message: Message) =>
  deletedAtOf(message) === null ? (message.sentByAgent ?? null) : null;

/** The `slack_not_sent` column read back as the message's fields, none when not. */
const slackNotSentFields = (column: SQLOutputValue | undefined) => {
  const notSent = slackNotSentOfCode(column);
  if (notSent === undefined) {
    return {};
  }
  return notSent.reason === null
    ? { slackNotSent: true as const }
    : { slackNotSent: true as const, slackNotSentReason: notSent.reason };
};

const encodeSlackFiles = Schema.encodeSync(Schema.Array(SlackFile));

/**
 * A message's Slack files that are not among its files, as their column
 * holds them: the JSON of `Message.slackFiles`, links included (the
 * server's, for "Open in Slack" offline), NULL for none.
 */
const slackFilesColumnOf = (message: Message) =>
  message.slackFiles === undefined || message.slackFiles.length === 0
    ? null
    : JSON.stringify(encodeSlackFiles(message.slackFiles));

const encodeMessagePin = Schema.encodeSync(MessagePin);

/**
 * A message's pin as its column holds it: the JSON of `Message.pinned`,
 * NULL when not pinned, and for a deleted message. It moves with `change`:
 * a pin and an unpin each stamp the message.
 */
const pinnedColumnOf = (message: Message) =>
  deletedAtOf(message) !== null || message.pinned === undefined || message.pinned === null
    ? null
    : JSON.stringify(encodeMessagePin(message.pinned));

/** Whether the person saved a message for later, as its column holds it (0 for a deleted one). */
const isSavedOf = (message: Message) =>
  deletedAtOf(message) === null && message.isSaved === true ? 1 : 0;

const encodeLinkPreviews = Schema.encodeSync(LinkPreviews);

/**
 * A message's link previews as their column holds them (layout 19): the
 * JSON of `{ previews, removed }` (`Message.linkPreviews` and whether its
 * author removed some, `Message.linkPreviewsRemoved`), NULL for neither,
 * and for a deleted message. It moves with `change` like the text: a page
 * read, a preview removed or shown again each stamp the message.
 */
const linkPreviewsColumnOf = (message: Message) => {
  if (deletedAtOf(message) !== null) {
    return null;
  }
  const previews = message.linkPreviews ?? [];
  const removed = message.linkPreviewsRemoved === true;
  return previews.length === 0 && !removed
    ? null
    : JSON.stringify({
        ...(previews.length === 0 ? {} : { previews: encodeLinkPreviews(previews) }),
        ...(removed ? { removed: true } : {}),
      });
};

/**
 * Whether writing `next` over a row's `held` link previews leaves older
 * page texts in the files (a preview removed, or read again with other
 * words), which the write-ahead log's truncation must then clear, as for
 * an overwritten text. Previews added to a row that had none overwrite
 * nothing.
 */
const previewsOverwritten = (held: string | null, next: string | null) =>
  held !== null && held !== next;

/** The `link_previews` column read back as the message's fields, none for NULL. */
const linkPreviewFields = (column: SQLOutputValue | undefined) => {
  if (column === null || column === undefined) {
    return {};
  }
  const held = jsonColumn(column);
  if (typeof held !== "object" || held === null) {
    // Not what the column holds: the message's decoder refuses it, as any other.
    return { linkPreviews: held };
  }
  const previews = "previews" in held ? held.previews : undefined;
  const removed = "removed" in held ? held.removed : undefined;
  return {
    ...(previews === undefined ? {} : { linkPreviews: previews }),
    ...(removed === true ? { linkPreviewsRemoved: true } : {}),
  };
};

/** A message's reactions as their column holds them: NULL with none. */
const reactionsColumnOf = (message: Message) =>
  message.reactions === undefined || message.reactions.length === 0
    ? null
    : JSON.stringify(encodeReactions(message.reactions));
const encodeRepliers = Schema.encodeSync(ThreadSummary.fields.recentRepliers);
const encodeFiles = Schema.encodeSync(Schema.Array(MessageFile));

/**
 * Whether a copy of the same `change` says what media its files are while
 * the row says none: a row an app before media saved (it kept the message
 * and dropped the key it did not know). A message's files never change, so
 * the copy that says more wins, and one saying less never takes it away.
 */
const bringsMedia = `(excluded.change = change AND excluded.files IS NOT NULL
  AND instr(excluded.files, '"media":{') > 0 AND (files IS NULL OR instr(files, '"media":{') = 0))`;

/**
 * Whether a copy of the same `change` says why its Slack files stay in
 * Slack while the row says it of none: a row an app before `reason` saved
 * (it kept the message and dropped the key). A file's reason moves only
 * with the message's `change`, so the copy that says more wins, as
 * {@link bringsMedia} does. Inside a JSON string a quote is escaped, so
 * `"reason":` matches only the key.
 */
const bringsSlackReasons = `(excluded.change = change AND excluded.slack_files IS NOT NULL
  AND instr(excluded.slack_files, '"reason":') > 0
  AND (slack_files IS NULL OR instr(slack_files, '"reason":') = 0))`;

/** A message's files as their column holds them: the JSON of `Message.files`, NULL for none. */
const filesColumnOf = (message: Message) =>
  message.files === undefined || message.files.length === 0
    ? null
    : JSON.stringify(encodeFiles(message.files));

/**
 * How many files a message copied into a conversation's history did not
 * carry over, as its column holds it: 0 for none, and for a deleted one.
 */
const filesNotCopiedOf = (message: Message) =>
  deletedAtOf(message) === null ? (message.filesNotCopied ?? 0) : 0;

/** The main list's rows: every row but the plain replies, as `messages_main_list_position_idx` says. */
const mainListRow = "(m.parent_message_id IS NULL OR m.also_in_channel = 1)";

/**
 * The rows a read may show: every one not deleted, and a deleted parent
 * that still has replies ("This message was deleted."). Checked after the
 * index, on the rows it finds: tombstones are few.
 */
const shownRow = "(m.deleted_at IS NULL OR (m.parent_message_id IS NULL AND m.reply_count > 0))";

const messageColumns = `m.sequence, m.message_id, m.client_message_id, m.author_id,
  a.name AS author_name, m.text, m.created_at, m.event, m.parent_message_id, m.parent_sequence,
  m.parent_excerpt, m.parent_excerpt_cut, m.also_in_channel, m.reply_count, m.last_reply_at, m.last_reply_sequence,
  m.recent_repliers, m.thread_following, m.thread_seen, m.mentions, m.mentions_reader,
  m.edited_at, m.change, m.deleted_at, m.files, m.reactions, m.files_not_copied,
  m.slack_author, m.open_in_slack, m.from_slack, m.slack_history, m.copied_from_slack,
  m.slack_not_sent, m.only_in_zeke, m.slack_files, m.position, m.link_previews, m.pinned,
  m.is_saved, m.sent_by_agent`;

const fromMessages = "FROM messages m LEFT JOIN authors a ON a.user_id = m.author_id";

/** A thread's parent with replies, as `messages_thread_parent_idx` says. */
const threadParentRow = "parent_message_id IS NULL AND reply_count > 0";

/** Every statement on message rows, as SQL, for the test that checks their plans. */
export const messageRowStatements = {
  newestMainList: `SELECT ${messageColumns} ${fromMessages}
    WHERE m.run_id = ? AND ${mainListRow} AND m.position BETWEEN ? AND ? AND ${shownRow}
    ORDER BY m.position DESC LIMIT ?`,
  mainListBefore: `SELECT ${messageColumns} ${fromMessages}
    WHERE m.run_id = ? AND ${mainListRow} AND m.position >= ? AND m.position < ? AND ${shownRow}
    ORDER BY m.position DESC LIMIT ?`,
  // The person's deleted messages whose delete did not reach Slack, newest
  // first, for "Not deleted in Slack" when a channel opens: through
  // `messages_slack_not_sent_idx`, whose `WHERE` it repeats, so only the
  // few rows marked are looked at.
  slackNotDeleted: `SELECT ${messageColumns} ${fromMessages}
    WHERE m.run_id = ? AND m.slack_not_sent <> 0 AND m.deleted_at IS NOT NULL
    ORDER BY m.sequence DESC LIMIT ?`,
  // A deleted reply is never shown. Before a sequence, the thread's cursor
  // (as the server pages it), inside the positions the thread is known
  // for: within a thread both are in the same order.
  threadReplies: `SELECT ${messageColumns} ${fromMessages}
    WHERE m.run_id = ? AND m.parent_message_id = ? AND m.sequence < ?
      AND m.position BETWEEN ? AND ? AND m.deleted_at IS NULL
    ORDER BY m.sequence DESC LIMIT ?`,
  parent: `SELECT ${messageColumns}, m.thread_known_from ${fromMessages}
    WHERE m.run_id = ? AND m.sequence = ? AND m.message_id = ? AND m.parent_message_id IS NULL
      AND ${shownRow}`,
  // A row already there takes a copy with a larger `change` (an edit, a
  // delete, a reaction): its text, `edited_at`, author, `deleted_at` and
  // files and `files_not_copied` (a delete takes them away), and its
  // mentions and reactions. Of
  // the same `change`, it keeps everything but its mentions, reactions
  // and Slack author, which follow the newest read, and its files when
  // the newest says what media they are and the row says none (a row an
  // app before media saved: a message's files never change, and that app
  // dropped the key it did not know): a named person's
  // name, and a Slack person's, can change without a `change`. An
  // older copy changes nothing of those. Its summary is taken whole only
  // when `?26` says so (`summaryGoesWhole`, decided in `insert`). A reply's
  // excerpt follows the newest read whatever its `change`: it is its
  // parent's text, whose edits and delete the reply's `change` does not
  // count. A copy at a position another row of the run holds (the server
  // never answers one, but a clash must not fail the whole write) is left
  // out (`messages_position_key`, the last `ON CONFLICT`).
  insert: `INSERT INTO messages
      (run_id, sequence, message_id, client_message_id, author_id, text, created_at, event,
       parent_message_id, parent_sequence, parent_excerpt, parent_excerpt_cut, also_in_channel,
       reply_count, last_reply_at, last_reply_sequence, recent_repliers, thread_following,
       thread_seen, mentions, mentions_reader, edited_at, change, deleted_at, files, reactions,
       files_not_copied, slack_author, open_in_slack, from_slack, slack_history,
       copied_from_slack, slack_not_sent, only_in_zeke, slack_files, position, link_previews,
       pinned, is_saved, sent_by_agent)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?27, ?28,
      ?29, ?30, ?31, ?32, ?33, ?34, ?35, ?36, ?37, ?38, ?39, ?40, ?41)
    ON CONFLICT (run_id, sequence) DO UPDATE SET
      slack_history = max(slack_history, excluded.slack_history),
      copied_from_slack = max(copied_from_slack, excluded.copied_from_slack),
      text = iif(excluded.change > change, excluded.text, text),
      edited_at = iif(excluded.change > change, excluded.edited_at, edited_at),
      author_id = iif(excluded.change > change, excluded.author_id, author_id),
      slack_author = iif(excluded.change >= change, excluded.slack_author, slack_author),
      open_in_slack = iif(excluded.change > change, excluded.open_in_slack, open_in_slack),
      from_slack = iif(excluded.change > change, excluded.from_slack, from_slack),
      slack_not_sent = iif(excluded.change > change, excluded.slack_not_sent, slack_not_sent),
      -- Derived at read time from live DM sync state, so unlinking clears it at the same change.
      only_in_zeke = iif(excluded.change >= change, excluded.only_in_zeke, only_in_zeke),
      slack_files = iif(excluded.change > change OR ${bringsSlackReasons}, excluded.slack_files,
        slack_files),
      link_previews = iif(excluded.change > change, excluded.link_previews, link_previews),
      pinned = iif(excluded.change >= change, excluded.pinned, pinned),
      -- Never changes but by a delete: at the same change, only a row an older app saved lacks it.
      sent_by_agent = iif(excluded.change >= change, excluded.sent_by_agent, sent_by_agent),
      -- Takes no change: the newest read of the row says it, never on a tombstone.
      is_saved = iif(iif(excluded.change > change, excluded.deleted_at, deleted_at) IS NULL, excluded.is_saved, 0),
      deleted_at = iif(excluded.change > change, excluded.deleted_at, deleted_at),
      files = iif(excluded.change > change OR ${bringsMedia}, excluded.files, files),
      files_not_copied = iif(excluded.change > change, excluded.files_not_copied, files_not_copied),
      reply_count = iif(?26 = 1, excluded.reply_count, reply_count),
      last_reply_at = iif(?26 = 1, excluded.last_reply_at, last_reply_at),
      last_reply_sequence = iif(?26 = 1, excluded.last_reply_sequence, last_reply_sequence),
      recent_repliers = iif(?26 = 1, excluded.recent_repliers, recent_repliers),
      mentions = iif(excluded.change >= change, excluded.mentions, mentions),
      mentions_reader = iif(excluded.change >= change, excluded.mentions_reader, mentions_reader),
      reactions = iif(excluded.change >= change, excluded.reactions, reactions),
      parent_excerpt = excluded.parent_excerpt,
      parent_excerpt_cut = excluded.parent_excerpt_cut,
      change = max(change, excluded.change)
    WHERE message_id = excluded.message_id
      AND (excluded.change > change OR ?26 = 1
        OR (excluded.change = change
          AND (mentions IS NOT excluded.mentions OR mentions_reader IS NOT excluded.mentions_reader
            OR reactions IS NOT excluded.reactions OR slack_author IS NOT excluded.slack_author
            OR only_in_zeke IS NOT excluded.only_in_zeke OR pinned IS NOT excluded.pinned
            OR sent_by_agent IS NOT excluded.sent_by_agent))
        OR is_saved IS NOT iif(iif(excluded.change > change, excluded.deleted_at, deleted_at) IS NULL, excluded.is_saved, 0)
        OR ${bringsMedia}
        OR ${bringsSlackReasons}
        OR parent_excerpt IS NOT excluded.parent_excerpt
        OR parent_excerpt_cut IS NOT excluded.parent_excerpt_cut)
    ON CONFLICT DO NOTHING`,
  // What a row of the run holds now, for a copy about to be written over it.
  rowState: `SELECT parent_message_id, change, last_reply_sequence, text, link_previews FROM messages
    WHERE run_id = ? AND sequence = ? AND message_id = ?`,
  // Whether the row at a sequence is a tombstone: a summary that names it
  // as its last reply is out of date.
  tombstoneAt: `SELECT 1 AS found FROM messages
    WHERE run_id = ? AND sequence = ? AND deleted_at IS NOT NULL`,
  // A copy read after a change (an edit's, a delete's or a reaction's
  // answer, the catch-up of changes), for a row the run holds: only a
  // larger `change` moves it.
  applyChange: `UPDATE messages
    SET text = ?, edited_at = ?, mentions = ?, mentions_reader = ?, change = ?, deleted_at = ?,
      author_id = ?, files = ?, reactions = ?, files_not_copied = ?, slack_author = ?,
      open_in_slack = ?, from_slack = ?, slack_not_sent = ?, only_in_zeke = ?,
      slack_files = ?, link_previews = ?, pinned = ?, is_saved = ?, sent_by_agent = ?
    WHERE run_id = ? AND sequence = ? AND message_id = ? AND change < ?`,
  // The person saved or unsaved a message on this computer: every run's
  // row of it says so at once (a save takes no `change`). Never marks a
  // tombstone saved.
  setSaved: `UPDATE messages SET is_saved = ?
    WHERE run_id = ? AND sequence = ? AND message_id = ? AND is_saved <> ?
      AND (deleted_at IS NULL OR ? = 0)`,
  setSavedById: `UPDATE messages SET is_saved = ?
    WHERE run_id = ? AND message_id = ? AND is_saved <> ?
      AND (deleted_at IS NULL OR ? = 0)`,
  // A parent's summary from a copy that brings it whole, back as much as
  // forward (`summaryGoesWhole`, see the top of this file); only the
  // summary, never the text.
  summaryOutright: `UPDATE messages
    SET reply_count = ?, last_reply_at = ?, last_reply_sequence = ?, recent_repliers = ?
    WHERE run_id = ? AND sequence = ? AND message_id = ? AND parent_message_id IS NULL`,
  // The excerpt of a parent's text on every one of its replies that show
  // in the main list (the only ones that store it), after an edit or a
  // delete of the parent: through `messages_also_sent_idx`, named so that
  // SQLite never takes `messages_thread_idx` and walks a long thread's
  // plain replies. One indexed statement over that parent's replies sent
  // to the channel too; the benchmark times a thread with thousands of them.
  replyExcerpts: `UPDATE messages INDEXED BY messages_also_sent_idx
    SET parent_excerpt = ?, parent_excerpt_cut = ?
    WHERE run_id = ? AND parent_message_id = ? AND also_in_channel = 1
      AND (parent_excerpt IS NOT ? OR parent_excerpt_cut <> ?)`,
  // Only forward, and only on a parent: a reply keeps the summary it was
  // read with. Never to a last reply the run holds as deleted.
  summaryForward: `UPDATE messages
    SET reply_count = ?, last_reply_at = ?, last_reply_sequence = ?, recent_repliers = ?
    WHERE run_id = ? AND sequence = ? AND message_id = ? AND parent_message_id IS NULL
      AND (last_reply_sequence IS NULL OR last_reply_sequence < ?)
      AND NOT EXISTS (SELECT 1 FROM messages d
        WHERE d.run_id = ? AND d.sequence = ? AND d.deleted_at IS NOT NULL)`,
  // The replies of the run written after `?` (a stretch's `readSequence`),
  // newest first, with the summary each was read with, at most `?`
  // (`maxLateSummaries`): one range of the primary key, which holds only
  // what arrived while the stretch was out.
  laterReplies: `SELECT parent_message_id, parent_sequence, reply_count, last_reply_at,
      last_reply_sequence, recent_repliers, thread_following, thread_seen FROM messages
    WHERE run_id = ? AND sequence > ? AND parent_message_id IS NOT NULL
    ORDER BY sequence DESC LIMIT ?`,
  // A server answer's summary, on a parent: following as it came (an
  // unfollow turns it off), the seen position only forward.
  seenFromServer: `UPDATE messages
    SET thread_following = ?, thread_seen = max(thread_seen, ?)
    WHERE run_id = ? AND sequence = ? AND message_id = ? AND parent_message_id IS NULL
      AND (thread_following <> ? OR thread_seen < ?)`,
  // A follow or unfollow, found by its parent's id: following as said; the
  // seen position moves forward only for a follow. Through
  // `messages_thread_parent_idx`, as `seenById`: a parent with no reply
  // shows no summary, and its first reply's answer brings following.
  followById: `UPDATE messages
    SET thread_following = ?1, thread_seen = iif(?1 = 1, max(thread_seen, ?2), thread_seen)
    WHERE run_id = ?3 AND message_id = ?4 AND ${threadParentRow}
      AND (thread_following <> ?1 OR (?1 = 1 AND thread_seen < ?2))`,
  // Only forward, each on its own, and only on a parent: two cached copies.
  seenForward: `UPDATE messages
    SET thread_following = max(thread_following, ?), thread_seen = max(thread_seen, ?)
    WHERE run_id = ? AND sequence = ? AND message_id = ? AND parent_message_id IS NULL
      AND (thread_following < ? OR thread_seen < ?)`,
  // A thread seen (the mark's answer, another computer's notice), found by
  // its parent's id: through `messages_thread_parent_idx`, whose `WHERE` it
  // repeats word for word, so only parents with replies are looked at.
  // Only a followed thread: a mark never follows again, so a late answer
  // or notice after an unfollow leaves it unfollowed.
  seenById: `UPDATE messages SET thread_seen = max(thread_seen, ?)
    WHERE run_id = ? AND message_id = ? AND ${threadParentRow}
      AND thread_following = 1 AND thread_seen < ?`,
  setKnownFrom: "UPDATE messages SET thread_known_from = ? WHERE run_id = ? AND sequence = ?",
  // A parent's summary in a run about to be replaced, to keep the newer one.
  summaryIn: `SELECT reply_count, last_reply_at, last_reply_sequence, recent_repliers,
      thread_following, thread_seen FROM messages
    WHERE run_id = ? AND sequence = ? AND message_id = ? AND parent_message_id IS NULL
      AND reply_count > 0`,
  // What a row holds that a newer copy may write over (`insert`), so the
  // write-ahead log is truncated after it (see `makeMessageRows`), and
  // what decides whether the copy's summary comes whole.
  heldText: `SELECT text, mentions, parent_excerpt, change, last_reply_sequence, link_previews
    FROM messages
    WHERE run_id = ? AND sequence = ? AND message_id = ?`,
  // A row edited or deleted in a run about to be replaced, to keep the newer copy.
  editedIn: `SELECT text, edited_at, mentions, mentions_reader, change, deleted_at, author_id,
      files, parent_message_id, reply_count, last_reply_at, last_reply_sequence, recent_repliers,
      reactions, files_not_copied, slack_author, open_in_slack, from_slack, slack_not_sent,
      only_in_zeke, slack_files, link_previews, pinned, is_saved, sent_by_agent
    FROM messages
    WHERE run_id = ? AND sequence = ? AND message_id = ? AND change > 0`,
  saveAuthor: `INSERT INTO authors (user_id, name) VALUES (?, ?)
    ON CONFLICT (user_id) DO UPDATE SET name = excluded.name WHERE name <> excluded.name`,
} as const;

/**
 * A summary's own columns (the thread's state, not what the person has
 * seen of it); for a row with none, 0 and NULLs. The repliers are the
 * JSON of `ThreadSummary.recentRepliers`.
 */
const summaryColumns = (summary: ThreadSummary | null) =>
  summary === null
    ? ([0, null, null, null] as const)
    : ([
        summary.replyCount,
        DateTime.formatIso(summary.lastReplyAt),
        summary.lastReplySequence,
        JSON.stringify(encodeRepliers(summary.recentRepliers)),
      ] as const);

/** What the person has seen of a summary's thread, as its two columns hold it. */
const seenColumns = (summary: ThreadSummary | null) =>
  summary === null
    ? ([0, 0] as const)
    : ([summary.following ? 1 : 0, summary.lastSeenSequence] as const);

/** A text column that may be NULL, as it reads. */
const textOrNull = (value: SQLOutputValue | undefined) => (value === null ? null : textOf(value));

/**
 * Whether `message`, a copy read after a change, is an edited or deleted
 * message that can be a thread's parent (not a reply, not a history line):
 * its replies' excerpts follow its text.
 */
export const isChangedParent = (message: Message) =>
  message.reply === null && message.event === null && (message.change ?? 0) > 0;

/** A row's summary columns as a summary: `null` when it counts no reply. */
const summaryOf = (row: Row) =>
  row["reply_count"] === 0
    ? null
    : {
        replyCount: row["reply_count"],
        lastReplyAt: row["last_reply_at"],
        lastReplySequence: row["last_reply_sequence"],
        recentRepliers: jsonColumn(row["recent_repliers"]) ?? [],
        following: row["thread_following"] === 1,
        lastSeenSequence: row["thread_seen"],
      };

/** One row as the encoded form of a `Message` of `channelId`, for its decoder to check. */
const messageOfRow = (channelId: string, row: Row) => ({
  _tag: "Message",
  id: row["message_id"],
  channelId,
  sequence: row["sequence"],
  // Every row written since layout 18 has one (see `insert`).
  ...(row["position"] === null || row["position"] === undefined
    ? {}
    : { position: row["position"] }),
  clientMessageId: row["client_message_id"],
  author:
    row["author_id"] === null || row["author_name"] === null
      ? null
      : // The picture is not kept: the window draws initials.
        { _tag: "Person", userId: row["author_id"], name: row["author_name"], image: null },
  text: row["text"],
  createdAt: row["created_at"],
  ...eventFields(row["event"]),
  thread: row["parent_message_id"] === null ? summaryOf(row) : null,
  reply:
    row["parent_message_id"] === null
      ? null
      : {
          parentMessageId: row["parent_message_id"],
          parentSequence: row["parent_sequence"],
          parentExcerpt: row["parent_excerpt"],
          parentExcerptCut: row["parent_excerpt_cut"] === 1,
          alsoInChannel: row["also_in_channel"] === 1,
          thread: summaryOf(row),
        },
  mentions: jsonColumn(row["mentions"]),
  mentionsReader: row["mentions_reader"] === 1,
  editedAt: row["edited_at"],
  // 0 is "never changed", which a message says with `null`.
  change: row["change"] === 0 ? null : row["change"],
  // Left out while not deleted, as a server from before deleting does.
  ...(row["deleted_at"] === null ? {} : { deletedAt: row["deleted_at"] }),
  // Left out with none, as a server from before files does.
  ...(row["files"] === null || row["files"] === undefined
    ? {}
    : { files: jsonColumn(row["files"]) }),
  // Left out with none, as the server leaves it out.
  ...(typeof row["files_not_copied"] === "number" && row["files_not_copied"] > 0
    ? { filesNotCopied: row["files_not_copied"] }
    : {}),
  // Left out with none, as a server from before reactions does.
  ...(row["reactions"] === null ? {} : { reactions: jsonColumn(row["reactions"]) }),
  // Left out with none, as the server leaves them out.
  ...(row["slack_author"] === null || row["slack_author"] === undefined
    ? {}
    : { slackAuthor: jsonColumn(row["slack_author"]) }),
  ...(row["open_in_slack"] === null || row["open_in_slack"] === undefined
    ? {}
    : { openInSlack: row["open_in_slack"] }),
  ...(row["from_slack"] === 1 ? { fromSlack: true } : {}),
  // Left out when not, as the server leaves it out.
  ...slackNotSentFields(row["slack_not_sent"]),
  ...(row["only_in_zeke"] === 1 ? { onlyInZeke: true } : {}),
  ...(row["sent_by_agent"] === null || row["sent_by_agent"] === undefined
    ? {}
    : { sentByAgent: row["sent_by_agent"] }),
  // Left out with none, as the server leaves them out.
  ...(row["slack_files"] === null || row["slack_files"] === undefined
    ? {}
    : { slackFiles: jsonColumn(row["slack_files"]) }),
  // Left out when not, as the server leaves it out.
  ...(row["slack_history"] === 1 ? { slackHistory: true } : {}),
  ...(row["copied_from_slack"] === 1 ? { copiedFromSlack: true } : {}),
  // Left out with none, as the server leaves them out.
  ...linkPreviewFields(row["link_previews"]),
  ...(row["pinned"] === null || row["pinned"] === undefined
    ? {}
    : { pinned: jsonColumn(row["pinned"]) }),
  ...(row["is_saved"] === 1 ? { isSaved: true } : {}),
});

/** Where the run knows the thread of the parent's `row` from, a position; `undefined` for nowhere. */
const knownFromOf = (row: Row): Position | undefined =>
  row["thread_known_from"] === null ? undefined : asPosition(numberOf(row["thread_known_from"]));

/**
 * Rows read newest first, as messages oldest first, each with its
 * position: a row is written only with one (`insert`), so none is left
 * out but a row of a file from before layout 18, which no run holds.
 */
const toMessages = (channelId: string, rows: ReadonlyArray<Row>): ReadonlyArray<PlacedMessage> =>
  decodeMessages(rows.toReversed().map((row) => messageOfRow(channelId, row))).filter(isPlaced);

/**
 * The span a page read newest first claims, from `start` up to `last`:
 * from its first row when it is full (`limit` rows), else from `start`,
 * since it read every row of the run there.
 */
const claimOf = (
  messages: ReadonlyArray<PlacedMessage>,
  limit: number,
  start: Position,
  last: Position,
): PositionSpan => {
  const first = messages[0];
  return {
    first: messages.length < limit || first === undefined ? start : positionOf(first),
    last,
  };
};

/**
 * The statements on message rows of `database`. `noteTextOverwritten` is
 * called after a write that put a newer text over a row's (an edit, or an
 * excerpt of an edited parent): the older text is then still in the
 * write-ahead log and the pages it replaced, until `Cache.ts` truncates the
 * log, as after a removal.
 */
export const makeMessageRows = (database: DatabaseSync, noteTextOverwritten: () => void) => {
  const statements = {
    newestMainList: database.prepare(messageRowStatements.newestMainList),
    mainListBefore: database.prepare(messageRowStatements.mainListBefore),
    slackNotDeleted: database.prepare(messageRowStatements.slackNotDeleted),
    threadReplies: database.prepare(messageRowStatements.threadReplies),
    parent: database.prepare(messageRowStatements.parent),
    insert: database.prepare(messageRowStatements.insert),
    summaryForward: database.prepare(messageRowStatements.summaryForward),
    laterReplies: database.prepare(messageRowStatements.laterReplies),
    seenFromServer: database.prepare(messageRowStatements.seenFromServer),
    followById: database.prepare(messageRowStatements.followById),
    seenForward: database.prepare(messageRowStatements.seenForward),
    seenById: database.prepare(messageRowStatements.seenById),
    setKnownFrom: database.prepare(messageRowStatements.setKnownFrom),
    summaryIn: database.prepare(messageRowStatements.summaryIn),
    rowState: database.prepare(messageRowStatements.rowState),
    tombstoneAt: database.prepare(messageRowStatements.tombstoneAt),
    applyChange: database.prepare(messageRowStatements.applyChange),
    summaryOutright: database.prepare(messageRowStatements.summaryOutright),
    replyExcerpts: database.prepare(messageRowStatements.replyExcerpts),
    editedIn: database.prepare(messageRowStatements.editedIn),
    heldText: database.prepare(messageRowStatements.heldText),
    saveAuthor: database.prepare(messageRowStatements.saveAuthor),
    setSaved: database.prepare(messageRowStatements.setSaved),
    setSavedById: database.prepare(messageRowStatements.setSavedById),
  };

  /** Whether the run `runId` holds a tombstone at `sequence`. */
  const isTombstone = (runId: string, sequence: number) =>
    statements.tombstoneAt.get(runId, sequence) !== undefined;

  /**
   * Whether a parent's copy of change `change`, telling of `summary`,
   * brings its summary whole over the row `held` of the run `runId`
   * (`summaryGoesWhole`): the row's last reply counts as deleted when it
   * is a tombstone of the run or one of `droppedNow`, the sequences of the
   * deleted copies written in the same step.
   */
  const bringsSummaryWhole = (
    runId: string,
    held: Row,
    change: number,
    summary: ThreadSummary | null,
    droppedNow: ReadonlySet<number>,
  ) => {
    const lastReply =
      held["last_reply_sequence"] === null ? undefined : numberOf(held["last_reply_sequence"]);
    return summaryGoesWhole(
      { change: numberOf(held["change"]), lastReply },
      { change, lastReply: summary?.lastReplySequence },
      lastReply !== undefined && (droppedNow.has(lastReply) || isTombstone(runId, lastReply)),
    );
  };

  /**
   * Inserts a message, or brings its row up to date when it is there
   * already (see `insert`), and saves its author's name. Only a placed
   * message has a row: its position is fixed, so a row there already keeps
   * it.
   */
  const insert = (runId: string, message: PlacedMessage) => {
    const { reply } = message;
    // A plain reply keeps no excerpt, nor does a deleted one: it is drawn
    // nowhere (see the top of this file).
    const excerpt =
      reply === null
        ? null
        : reply.alsoInChannel && !isDroppedMessage(message)
          ? reply.parentExcerpt
          : "";
    // Only an edited or deleted copy can write over a text or bring a
    // summary back, and only a reply in the main list write over an
    // excerpt: one lookup by the primary key for those. A copy never
    // changed brings no summary whole: a parent whose reply was deleted
    // has a change.
    const change = message.change ?? 0;
    let summaryWhole = false;
    if (change > 0 || reply?.alsoInChannel === true) {
      const held = statements.heldText.get(runId, message.sequence, message.id);
      if (
        held !== undefined &&
        ((change > numberOf(held["change"]) &&
          (held["text"] !== message.text ||
            previewsOverwritten(
              textOrNull(held["link_previews"]),
              linkPreviewsColumnOf(message),
            ))) ||
          (held["parent_excerpt"] !== null &&
            held["parent_excerpt"] !== "" &&
            held["parent_excerpt"] !== excerpt))
      ) {
        noteTextOverwritten();
      }
      summaryWhole =
        held !== undefined &&
        (reply === null
          ? bringsSummaryWhole(runId, held, change, message.thread, new Set())
          : // A reply keeps its parent's summary as read with the newest copy.
            change > numberOf(held["change"]));
    }
    statements.insert.run(
      runId,
      message.sequence,
      message.id,
      message.clientMessageId,
      message.author?.userId ?? null,
      message.text,
      DateTime.formatIso(message.createdAt),
      eventColumnOf(message),
      reply?.parentMessageId ?? null,
      reply?.parentSequence ?? null,
      // A plain reply keeps no excerpt (see the top of this file).
      excerpt,
      reply?.alsoInChannel === true && reply.parentExcerptCut ? 1 : 0,
      reply?.alsoInChannel === true ? 1 : 0,
      ...summaryColumns(reply === null ? message.thread : reply.thread),
      ...seenColumns(reply === null ? message.thread : reply.thread),
      message.mentions === null ? null : JSON.stringify(encodeMentions(message.mentions)),
      message.mentionsReader ? 1 : 0,
      editedAtOf(message),
      change,
      deletedAtOf(message),
      filesColumnOf(message),
      summaryWhole ? 1 : 0,
      reactionsColumnOf(message),
      filesNotCopiedOf(message),
      slackAuthorColumnOf(message),
      openInSlackOf(message),
      fromSlackOf(message),
      message.slackHistory === true ? 1 : 0,
      message.copiedFromSlack === true ? 1 : 0,
      slackNotSentOf(message),
      onlyInZekeOf(message),
      slackFilesColumnOf(message),
      message.position,
      linkPreviewsColumnOf(message),
      pinnedColumnOf(message),
      isSavedOf(message),
      sentByAgentOf(message),
    );
    if (message.author !== null) {
      statements.saveAuthor.run(message.author.userId, message.author.name);
    }
  };

  /**
   * Writes a newer copy's columns over the row of message `messageId` at
   * `sequence` in the run `runId`, if `change` is larger than the row's
   * own. Returns whether it did. `held` is the row's text and link
   * previews before, when known: a write that leaves both as they were (a
   * reaction) does not call `noteTextOverwritten`; with no `held`, any
   * write does. A preview's page texts leave the files as the text does.
   */
  const writeChange = (
    runId: string,
    sequence: number,
    messageId: string,
    columns: {
      readonly text: string;
      readonly editedAt: string | null;
      readonly mentions: string | null;
      readonly mentionsReader: number;
      readonly change: number;
      readonly deletedAt: string | null;
      readonly authorId: string | null;
      readonly files: string | null;
      readonly reactions: string | null;
      readonly filesNotCopied: number;
      readonly slackAuthor: string | null;
      readonly openInSlack: string | null;
      readonly fromSlack: number;
      readonly slackNotSent: number;
      readonly onlyInZeke: number;
      readonly slackFiles: string | null;
      readonly linkPreviews: string | null;
      readonly pinned: string | null;
      readonly isSaved: number;
      readonly sentByAgent: string | null;
    },
    held?: { readonly text: string; readonly linkPreviews: string | null },
  ) => {
    const { changes } = statements.applyChange.run(
      columns.text,
      columns.editedAt,
      columns.mentions,
      columns.mentionsReader,
      columns.change,
      columns.deletedAt,
      columns.authorId,
      columns.files,
      columns.reactions,
      columns.filesNotCopied,
      columns.slackAuthor,
      columns.openInSlack,
      columns.fromSlack,
      columns.slackNotSent,
      columns.onlyInZeke,
      columns.slackFiles,
      columns.linkPreviews,
      columns.pinned,
      columns.isSaved,
      columns.sentByAgent,
      runId,
      sequence,
      messageId,
      columns.change,
    );
    const wrote = Number(changes) > 0;
    if (
      wrote &&
      (held === undefined ||
        held.text !== columns.text ||
        previewsOverwritten(held.linkPreviews, columns.linkPreviews))
    ) {
      noteTextOverwritten();
    }
    return wrote;
  };

  /**
   * Every reply of `parentId` in the main list of the run `runId` takes the
   * excerpt of `parent` (`writtenExcerptOf`; empty for a deleted parent).
   */
  const rewriteExcerpts = (runId: string, parentId: string, parent: ParentText) => {
    const { excerpt, cut } = excerptOfParent(parent);
    const cutColumn = cut ? 1 : 0;
    const { changes } = statements.replyExcerpts.run(
      excerpt,
      cutColumn,
      runId,
      parentId,
      excerpt,
      cutColumn,
    );
    if (Number(changes) > 0) {
      noteTextOverwritten();
    }
  };

  /** Where the run knows the thread of a plain reply `message` from, `undefined` for nowhere. */
  const lateThreadKnownFrom = (runId: string, message: Message) => {
    if (message.reply === null || message.reply.alsoInChannel) {
      return undefined;
    }
    const row = statements.parent.get(
      runId,
      message.reply.parentSequence,
      message.reply.parentMessageId,
    );
    return row === undefined ? undefined : knownFromOf(row);
  };

  /**
   * A copy of `message` read after a change: its row in the run `runId`
   * takes it if its `change` is larger, and a parent's row its summary
   * whole when `summaryGoesWhole` says so (`droppedNow`: the sequences of
   * the deleted copies of the same write, which come before their parent);
   * a dropped copy of a message the run does not hold is written as a
   * tombstone when it lies inside `span`, and any other one it does not
   * hold is written when `lateMessagePlace` takes it (a late insert, such
   * as a message the Slack history copy wrote); and, for a message that can be a
   * thread's parent, its replies' excerpt follows its text. Returns whether
   * the copy is not older than the row the run holds (none counts as not
   * older), so its text is the message's text now.
   */
  const applyChange = (
    runId: string,
    message: Message,
    span: PositionSpan | undefined,
    droppedNow: ReadonlySet<number>,
  ): boolean => {
    const change = message.change ?? 0;
    const held = statements.rowState.get(runId, message.sequence, message.id);
    // A copy read with no position (an edit's, a delete's or a reaction's
    // answer) can only bring a row held up to date.
    const placed = isPlaced(message) ? message : undefined;
    const inSpan =
      span !== undefined &&
      placed !== undefined &&
      placed.position >= span.first &&
      placed.position <= span.last;
    if (held === undefined && placed !== undefined && isDroppedMessage(placed) && inSpan) {
      insert(runId, placed);
    } else if (
      held === undefined &&
      placed !== undefined &&
      lateMessagePlace(span, placed, lateThreadKnownFrom(runId, placed)) === "add"
    ) {
      // A late insert inside the run's span (`lateMessagePlace`).
      insert(runId, placed);
    } else if (held !== undefined) {
      // Decided on the row as it was, before the copy is written over it.
      const summaryWhole =
        held["parent_message_id"] === null &&
        bringsSummaryWhole(runId, held, change, message.thread, droppedNow);
      writeChange(
        runId,
        message.sequence,
        message.id,
        {
          text: message.text,
          editedAt: editedAtOf(message),
          mentions:
            message.mentions === null ? null : JSON.stringify(encodeMentions(message.mentions)),
          mentionsReader: message.mentionsReader ? 1 : 0,
          change,
          deletedAt: deletedAtOf(message),
          authorId: message.author?.userId ?? null,
          files: filesColumnOf(message),
          reactions: reactionsColumnOf(message),
          filesNotCopied: filesNotCopiedOf(message),
          slackAuthor: slackAuthorColumnOf(message),
          openInSlack: openInSlackOf(message),
          fromSlack: fromSlackOf(message),
          slackNotSent: slackNotSentOf(message),
          onlyInZeke: onlyInZekeOf(message),
          slackFiles: slackFilesColumnOf(message),
          linkPreviews: linkPreviewsColumnOf(message),
          pinned: pinnedColumnOf(message),
          isSaved: isSavedOf(message),
          sentByAgent: sentByAgentOf(message),
        },
        { text: textOf(held["text"]), linkPreviews: textOrNull(held["link_previews"]) },
      );
      if (summaryWhole) {
        statements.summaryOutright.run(
          ...summaryColumns(message.thread),
          runId,
          message.sequence,
          message.id,
        );
      }
    }
    // The row held, if newer still (a race), keeps its text for the excerpt.
    const heldIsNewer = held !== undefined && numberOf(held["change"]) > change;
    if (message.reply === null && message.event === null && !heldIsNewer) {
      rewriteExcerpts(runId, message.id, parentTextOf(message));
    }
    return !heldIsNewer;
  };

  /**
   * Moves the parent's summary forward to `summary` (a server answer's),
   * if the parent is in the run: the seen position forward on its own,
   * and following as the answer says.
   */
  const moveSummaryForward = (
    runId: string,
    parent: { readonly id: string; readonly sequence: number },
    summary: ThreadSummary,
  ) => {
    statements.summaryForward.run(
      ...summaryColumns(summary),
      runId,
      parent.sequence,
      parent.id,
      summary.lastReplySequence,
      runId,
      summary.lastReplySequence,
    );
    const [following, seen] = seenColumns(summary);
    statements.seenFromServer.run(
      following,
      seen,
      runId,
      parent.sequence,
      parent.id,
      following,
      seen,
    );
  };

  /** Every summary `messages` tell of, moved forward on the parents the run holds. */
  const moveSummariesForward = (runId: string, messages: ReadonlyArray<Message>) => {
    for (const message of messages) {
      if (message.thread !== null) {
        moveSummaryForward(runId, message, message.thread);
      }
      if (message.reply !== null) {
        const { parentMessageId: id, parentSequence: sequence, thread } = message.reply;
        moveSummaryForward(runId, { id, sequence }, thread);
      }
    }
  };

  /**
   * The cache's side of late summaries (the rule is at `isLateSummary` in
   * `messageRuns.ts`): moves forward, on each parent among `messages`, a
   * stretch's read when the channel's latest sequence was `readSequence`,
   * the summary a reply of the run written since was read with, when it
   * is late. One statement over the replies written since (the newest
   * `maxLateSummaries`), then one update per such reply whose parent the
   * stretch carries; `summaryForward` moves only forward, and never to a
   * last reply the run holds as deleted.
   */
  const moveLateSummariesForward = (
    runId: string,
    messages: ReadonlyArray<Message>,
    readSequence: Sequence,
  ) => {
    const later = statements.laterReplies.all(runId, readSequence, maxLateSummaries);
    if (later.length === 0) {
      return;
    }
    const parents = new Map<string, number>();
    for (const message of messages) {
      if (message.reply === null && message.event === null && !isDroppedMessage(message)) {
        parents.set(message.id, message.sequence);
      }
    }
    for (const reply of later) {
      const parentId = textOf(reply["parent_message_id"]);
      const parentSequence = parents.get(parentId);
      const lastReply =
        reply["last_reply_sequence"] === null ? undefined : numberOf(reply["last_reply_sequence"]);
      if (
        parentSequence === undefined ||
        lastReply === undefined ||
        !isLateSummary(lastReply, readSequence)
      ) {
        continue;
      }
      statements.summaryForward.run(
        numberOf(reply["reply_count"]),
        textOrNull(reply["last_reply_at"]),
        lastReply,
        textOrNull(reply["recent_repliers"]),
        runId,
        parentSequence,
        parentId,
        lastReply,
        runId,
        lastReply,
      );
      const following = numberOf(reply["thread_following"]);
      const seen = numberOf(reply["thread_seen"]);
      statements.seenForward.run(following, seen, runId, parentSequence, parentId, following, seen);
    }
  };

  /** The parent's row in the run, with where the run knows its thread from; `undefined` when not there. */
  const parentRow = (runId: string, parent: { readonly id: string; readonly sequence: number }) =>
    statements.parent.get(runId, parent.sequence, parent.id);

  return {
    /** Moves forward, on the parents the run `runId` holds, every summary `messages` tell of. */
    moveSummariesForward,

    /**
     * Copies of `messages` read after a change: each row the run `runId`
     * (whose span is `span`) holds takes the newer one, and the excerpt on
     * a changed parent's replies follows (see {@link applyChange}). Inside
     * a transaction. Returns the copies of {@link isChangedParent} messages
     * that are not older than the run's rows: their text (empty once
     * deleted) is the one their replies' excerpts take, also in the send
     * queue (see `saveChanges` in `Cache.ts`). `deletedBefore` are
     * sequences of the channel known deleted from earlier reads (the pages
     * before in the same catch-up), which count as `droppedNow` from the
     * start: a deleted reply outside the span is no tombstone of the run,
     * and its parent's copy can come on the next page.
     */
    applyChanges: (
      runId: string,
      span: PositionSpan | undefined,
      messages: ReadonlyArray<Message>,
      deletedBefore: ReadonlySet<number>,
    ): ReadonlyArray<Message> => {
      const current: Array<Message> = [];
      const droppedNow = new Set<number>(deletedBefore);
      for (const message of messages) {
        if (applyChange(runId, message, span, droppedNow) && isChangedParent(message)) {
          current.push(message);
        }
        if (message.deletedAt !== undefined && message.deletedAt !== null) {
          droppedNow.add(message.sequence);
        }
        if (message.author !== null) {
          statements.saveAuthor.run(message.author.userId, message.author.name);
        }
      }
      return current;
    },

    /**
     * The text each of `messages` has in the run `runId` (the newer copy by
     * `change`, so a stale read never brings back a text edited or deleted
     * since), by id; one the run does not hold is left out. One lookup by
     * the primary key each.
     */
    textsHeld: (
      runId: string,
      messages: ReadonlyArray<Pick<Message, "id" | "sequence">>,
    ): ReadonlyMap<string, ParentText> => {
      const texts = new Map<string, ParentText>();
      for (const message of messages) {
        const held = statements.heldText.get(runId, message.sequence, message.id);
        if (held !== undefined) {
          texts.set(message.id, {
            text: textOf(held["text"]),
            slackNames: slackNamesOfColumn(held["mentions"]),
          });
        }
      }
      return texts;
    },

    /**
     * The person has seen the thread of `parentMessageId` up to
     * `sequence`: moved forward on its parent's row, if the run `runId`
     * holds it with replies and the person follows it. Never back, and
     * never followed again after an unfollow.
     */
    moveSeenForward: (runId: string, parentMessageId: string, sequence: number) => {
      statements.seenById.run(sequence, runId, parentMessageId, sequence);
    },

    /**
     * The person saved or unsaved message `messageId` (at `sequence` when
     * known) on this computer: written on its row, if the run `runId` holds it.
     */
    setSaved: (runId: string, sequence: number | undefined, messageId: string, saved: boolean) => {
      const flag = saved ? 1 : 0;
      if (sequence !== undefined) {
        statements.setSaved.run(flag, runId, sequence, messageId, flag, flag);
      } else {
        statements.setSavedById.run(flag, runId, messageId, flag, flag);
      }
    },

    /**
     * The person followed or unfollowed the thread of `parentMessageId`
     * (their own answer, or another computer's notice): written on its
     * parent's row, if the run `runId` holds it, as said; a follow moves
     * the seen position forward to `lastSeenSequence`, never back.
     */
    setThreadFollow: (
      runId: string,
      parentMessageId: string,
      following: boolean,
      lastSeenSequence: number,
    ) => {
      statements.followById.run(following ? 1 : 0, lastSeenSequence, runId, parentMessageId);
    },

    /**
     * Before the run `oldRunId` is dropped for `newRunId`: each of
     * `messages`, just written to the new run, that the old run holds too
     * keeps the newer of the two summaries, and the newer copy by
     * `change`, since the stretch that replaces the run may have been read
     * before the old run's summary or edit.
     * One lookup by sequence per message of the stretch, never a scan of
     * the old run. Inside a transaction.
     */
    keepNewerSummaries: (oldRunId: string, newRunId: string, messages: ReadonlyArray<Message>) => {
      for (const message of messages) {
        const edited = statements.editedIn.get(oldRunId, message.sequence, message.id);
        if (edited !== undefined) {
          const text = textOf(edited["text"]);
          // The old run's copy brings its summary whole over the new row
          // only as `summaryGoesWhole` says; its tombstones count too.
          const heldRow = statements.rowState.get(newRunId, message.sequence, message.id);
          const heldLast =
            heldRow === undefined || heldRow["last_reply_sequence"] === null
              ? undefined
              : numberOf(heldRow["last_reply_sequence"]);
          const summaryWhole =
            heldRow !== undefined &&
            edited["parent_message_id"] === null &&
            summaryGoesWhole(
              { change: numberOf(heldRow["change"]), lastReply: heldLast },
              {
                change: numberOf(edited["change"]),
                lastReply:
                  edited["last_reply_sequence"] === null
                    ? undefined
                    : numberOf(edited["last_reply_sequence"]),
              },
              heldLast !== undefined &&
                (isTombstone(newRunId, heldLast) || isTombstone(oldRunId, heldLast)),
            );
          writeChange(newRunId, message.sequence, message.id, {
            text,
            editedAt: textOrNull(edited["edited_at"]),
            mentions: textOrNull(edited["mentions"]),
            mentionsReader: numberOf(edited["mentions_reader"]),
            change: numberOf(edited["change"]),
            deletedAt: textOrNull(edited["deleted_at"]),
            authorId: textOrNull(edited["author_id"]),
            files: textOrNull(edited["files"]),
            reactions: textOrNull(edited["reactions"]),
            filesNotCopied: numberOf(edited["files_not_copied"]),
            slackAuthor: textOrNull(edited["slack_author"]),
            openInSlack: textOrNull(edited["open_in_slack"]),
            fromSlack: numberOf(edited["from_slack"]),
            slackNotSent: numberOf(edited["slack_not_sent"]),
            onlyInZeke: numberOf(edited["only_in_zeke"]),
            slackFiles: textOrNull(edited["slack_files"]),
            linkPreviews: textOrNull(edited["link_previews"]),
            pinned: textOrNull(edited["pinned"]),
            isSaved: numberOf(edited["is_saved"]),
            sentByAgent: textOrNull(edited["sent_by_agent"]),
          });
          if (summaryWhole) {
            statements.summaryOutright.run(
              numberOf(edited["reply_count"]),
              textOrNull(edited["last_reply_at"]),
              edited["last_reply_sequence"] === null
                ? null
                : numberOf(edited["last_reply_sequence"]),
              textOrNull(edited["recent_repliers"]),
              newRunId,
              message.sequence,
              message.id,
            );
          }
          // Its replies in the stretch, if it is a parent kept newer, show
          // the kept text (none for a deleted one).
          const keptNewer = numberOf(edited["change"]) > (message.change ?? 0);
          if (keptNewer && message.reply === null && message.event === null) {
            rewriteExcerpts(newRunId, message.id, {
              text,
              slackNames: slackNamesOfColumn(edited["mentions"]),
            });
          }
        }
        const row = statements.summaryIn.get(oldRunId, message.sequence, message.id);
        if (row !== undefined) {
          const lastReplySequence = numberOf(row["last_reply_sequence"]);
          const repliers = row["recent_repliers"] === null ? null : textOf(row["recent_repliers"]);
          statements.summaryForward.run(
            numberOf(row["reply_count"]),
            textOf(row["last_reply_at"]),
            lastReplySequence,
            repliers,
            newRunId,
            message.sequence,
            message.id,
            lastReplySequence,
            newRunId,
            lastReplySequence,
          );
          const following = numberOf(row["thread_following"]);
          const seen = numberOf(row["thread_seen"]);
          statements.seenForward.run(
            following,
            seen,
            newRunId,
            message.sequence,
            message.id,
            following,
            seen,
          );
        }
      }
    },

    /**
     * The newest `limit` main-list messages of the run `runId`, whose span
     * is `run`, as a stretch read without replies; `undefined` for a run
     * with no span (empty).
     */
    newestPage: (
      channelId: string,
      runId: string,
      run: PositionSpan | undefined,
      limit: number,
    ): MessageStretch | undefined => {
      if (run === undefined) {
        return undefined;
      }
      const messages = toMessages(
        channelId,
        statements.newestMainList.all(runId, run.first, run.last, limit),
      );
      return { span: claimOf(messages, limit, run.first, run.last), kind: "page", messages };
    },

    /**
     * The newest `limit` messages of the run `runId` deleted in Zeke whose
     * delete did not reach Slack (`slack_not_sent` on a tombstone), for
     * the window's "Not deleted in Slack" when the channel opens.
     */
    slackNotDeleted: (channelId: string, runId: string, limit: number) =>
      toMessages(channelId, statements.slackNotDeleted.all(runId, limit)),

    /**
     * The `limit` main-list messages of the run just before position
     * `before`, as a stretch ending at `before - 1`; `undefined` when the
     * run does not hold `before - 1`, so its messages would not continue a
     * list that starts at `before`.
     */
    pageBefore: (
      channelId: string,
      runId: string,
      run: PositionSpan | undefined,
      before: Position,
      limit: number,
    ): MessageStretch | undefined => {
      if (run === undefined || before - 1 < run.first || before - 1 > run.last) {
        return undefined;
      }
      const messages = toMessages(
        channelId,
        statements.mainListBefore.all(runId, run.first, before, limit),
      );
      return {
        span: claimOf(messages, limit, run.first, positionPlus(before, -1)),
        kind: "page",
        messages,
      };
    },

    /**
     * Writes `messages`, the rows of `stretch` that joined the run `runId`
     * (whose span is now `run`), and what they tell of threads: every
     * summary moves forward on its parent, and so does a late summary a
     * reply the run already held tells of a parent the stretch carries
     * (`isLateSummary`; not in a run the stretch just started, which holds
     * only its own rows), and, for a stretch that holds
     * replies, a thread the run knew nothing of is known from the
     * stretch's first position (`knowledgeAfterThreadPage`). Inside a
     * transaction.
     */
    write: (
      runId: string,
      run: PositionSpan,
      stretch: MessageStretch,
      messages: ReadonlyArray<PlacedMessage>,
      newRun: boolean,
    ) => {
      for (const message of messages) {
        insert(runId, message);
      }
      moveSummariesForward(runId, messages);
      if (!newRun && stretch.readSequence !== undefined) {
        moveLateSummariesForward(runId, messages, stretch.readSequence);
      }
      if (stretch.kind === "page") {
        return;
      }
      const parents = new Map<string, number>();
      for (const message of messages) {
        if (message.reply !== null) {
          parents.set(message.reply.parentMessageId, message.reply.parentSequence);
        }
      }
      for (const [id, sequence] of parents) {
        const row = parentRow(runId, { id, sequence });
        if (row === undefined) {
          continue;
        }
        const known = knownFromOf(row);
        const knownFrom = knowledgeAfterThreadPage(known, run.last, stretch.span);
        if (knownFrom !== undefined && knownFrom !== known) {
          statements.setKnownFrom.run(knownFrom, runId, sequence);
        }
      }
    },

    /**
     * The thread of `parent` as the run `runId` (span `run`) holds it: the
     * parent and up to `limit` of its newest replies known, or those just
     * before the reply `before` names, with the span they claim.
     * `undefined` when the run does not hold the parent; the parent alone
     * (`claim` undefined) when the run knows nothing of its replies there.
     */
    threadPage: (
      channelId: string,
      runId: string,
      run: PositionSpan | undefined,
      parent: { readonly id: string; readonly sequence: number },
      before: ThreadCursor | undefined,
      limit: number,
    ): ThreadStretch | undefined => {
      const row = run === undefined ? undefined : parentRow(runId, parent);
      if (run === undefined || row === undefined) {
        return undefined;
      }
      const [parentMessage] = toMessages(channelId, [row]);
      if (parentMessage === undefined) {
        return undefined;
      }
      const knownFrom = knownFromOf(row);
      const last = before === undefined ? run.last : positionPlus(before.position, -1);
      if (knownFrom === undefined || knownFrom > last || last > run.last) {
        return { parent: parentMessage, replies: [], claim: undefined };
      }
      const replies = toMessages(
        channelId,
        statements.threadReplies.all(
          runId,
          parent.id,
          before?.sequence ?? Number.MAX_SAFE_INTEGER,
          knownFrom,
          last,
          limit,
        ),
      );
      return { parent: parentMessage, replies, claim: claimOf(replies, limit, knownFrom, last) };
    },

    /**
     * Writes a page of a thread into the run `runId` (span `run`): its
     * parent, when the run lacks it, the summaries it tells of, and its
     * replies in `[knownFrom, run.last]` by `knowledgeAfterThreadPage`, or
     * nothing of them when the page does not join what the run knows.
     * Inside a transaction.
     *
     * A parent older than the run's span (an old message reached from a
     * recent reply) is kept in the run all the same, with its replies, so
     * its thread opens offline and is deleted with the run; the span does
     * not grow, and every main-list read stays inside the span
     * (`newestMainList`, `mainListBefore`), so the main list never shows
     * it. A parent the run holds already takes the page's copy only when
     * that was edited since (`insert`).
     */
    writeThreadPage: (runId: string, run: PositionSpan, page: ThreadStretch) => {
      insert(runId, page.parent);
      const row = parentRow(runId, page.parent);
      if (row === undefined) {
        return;
      }
      moveSummariesForward(runId, [page.parent, ...page.replies]);
      if (page.claim === undefined) {
        return;
      }
      const known = knownFromOf(row);
      const knownFrom = knowledgeAfterThreadPage(known, run.last, page.claim);
      if (knownFrom === undefined) {
        return;
      }
      for (const reply of repliesInSpan(page.replies, page.parent.id, {
        first: knownFrom,
        last: run.last,
      })) {
        insert(runId, reply);
      }
      if (knownFrom !== known) {
        statements.setKnownFrom.run(knownFrom, runId, page.parent.sequence);
      }
    },
  };
};
