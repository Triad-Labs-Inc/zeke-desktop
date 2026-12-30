import type { DatabaseSync } from "node:sqlite";

/**
 * The layouts of a cache file's tables, step by step (see
 * `cacheDatabase.ts` for what the file holds, and how a file is brought
 * up to date).
 *
 * The step from each layout to the next: `migrations[n]` turns layout `n`
 * into `n + 1`, and `migrations[0]` builds the first layout in an empty
 * file. They run in order, each in its own transaction, so a file of any
 * older layout is brought up to date without losing what a step keeps.
 *
 * The tables of the first step are copies of what the server said, so a
 * later step may simply drop and rebuild them (the next catch-up fills
 * them again).
 *
 * `unsent_messages` (the second step) is different: it holds the messages
 * the person wrote that the server has not saved yet, which only this
 * computer has. A later step must migrate it, keeping every row, never
 * drop it; and no recovery path deletes a file whose queue can be read:
 * `keepUnusableCacheFile` in `cacheFiles.ts` moves such a file aside,
 * and `Cache.ts` carries its queue over into the new file with
 * `readCarriedFrom` in `cacheDatabase.ts`, which reads that one table of a
 * file of any layout from 2 up to this one, whatever else in it is
 * damaged. So a step that changes the table must teach `readCarriedFrom`
 * to read the layouts before it too (see `unsentQueueQueryFor`).
 */
export const migrations: ReadonlyArray<(database: DatabaseSync) => void> = [
  (database) => {
    // `position` keeps the server's order of each list.
    database.exec(`
      CREATE TABLE workspaces (
        workspace_id TEXT PRIMARY KEY,
        position INTEGER NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL
      ) STRICT;

      CREATE TABLE channels (
        channel_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        name TEXT NOT NULL,
        visibility TEXT NOT NULL,
        is_general INTEGER NOT NULL,
        is_in_channel INTEGER NOT NULL,
        is_creator INTEGER NOT NULL,
        member_count INTEGER NOT NULL,
        run_id TEXT NOT NULL UNIQUE
      ) STRICT;
      CREATE INDEX channels_workspace_id_idx ON channels (workspace_id, position);

      CREATE TABLE messages (
        run_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        message_id TEXT NOT NULL,
        client_message_id TEXT NOT NULL,
        author_id TEXT,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (run_id, sequence)
      ) STRICT;
      -- Finds the authors no message names any more, after a clean-up.
      CREATE INDEX messages_author_id_idx ON messages (author_id);

      CREATE TABLE authors (
        user_id TEXT PRIMARY KEY,
        name TEXT NOT NULL
      ) STRICT;

      -- Runs no channel names any more, whose messages are being deleted.
      CREATE TABLE dropped_runs (
        run_id TEXT PRIMARY KEY
      ) STRICT;
    `);
  },
  (database) => {
    // The send queue (`unsentMessages.ts`). `position` is the rowid: each
    // new row gets one more than the largest, so the order of the rows is
    // the order the messages were written. Not tied to `channels`: a
    // message stays queued when its channel leaves the cached list.
    database.exec(`
      CREATE TABLE unsent_messages (
        position INTEGER PRIMARY KEY,
        client_message_id TEXT NOT NULL UNIQUE,
        workspace_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        text TEXT NOT NULL,
        status TEXT NOT NULL,
        problem TEXT
      ) STRICT;
      -- Deletes a channel's or a workspace's unsent messages when the person leaves it.
      CREATE INDEX unsent_messages_channel_idx ON unsent_messages (workspace_id, channel_id);
    `);
  },
  (database) => {
    // The names of a queued message's workspace and channel when it was
    // written, to name them once they are gone ("Messages not sent").
    // Rows from layout 2 keep empty names.
    database.exec(`
      ALTER TABLE unsent_messages ADD COLUMN workspace_name TEXT NOT NULL DEFAULT '';
      ALTER TABLE unsent_messages ADD COLUMN channel_name TEXT NOT NULL DEFAULT '';
    `);
  },
  (database) => {
    // Conversations (direct messages) are channel rows: `conversation`
    // holds a conversation's people and newest entry as the JSON of
    // `ConversationView`, and is NULL for a channel. A history line keeps
    // what it says in `event`, the JSON of `MessageEvent`, NULL for a
    // written message. Rows from layout 3 are channels and written
    // messages (an app of that layout kept no conversation), so NULL is
    // right for every one of them. The send queue is not touched.
    database.exec(`
      ALTER TABLE channels ADD COLUMN conversation TEXT;
      ALTER TABLE messages ADD COLUMN event TEXT;
    `);
  },
  (database) => {
    // Threads. A run is a span now (`messageRuns.ts`), stored on its
    // channel's row: `run_first` and `run_last`, both NULL for an empty
    // run. A run of layout 4 holds every message of its span, with no gap,
    // so its span is its first and last message, each one step down the
    // primary key.
    //
    // A reply keeps its parent (`parent_message_id`, `parent_sequence`),
    // the start of the parent's text (`parent_excerpt`, and whether that
    // cut the text: `parent_excerpt_cut`) and whether it shows in the main
    // list too (`also_in_channel`). `reply_count`,
    // `last_reply_at` and `last_reply_sequence` are a thread's summary: a
    // parent's own, kept up to date only forward (a larger
    // `last_reply_sequence`), and on a reply the summary of its parent it
    // was read with. `thread_known_from`, on a parent, is where the run
    // holds every reply of its thread from (see `messageRuns.ts`). Rows of
    // layout 4 are no replies, and know no thread, so the defaults are
    // right for them.
    //
    // The main list of a run reads through `messages_main_list_idx`
    // (every row but the plain replies), and a thread's replies through
    // `messages_thread_idx`: neither read walks the replies of the rest of
    // the run. The queue keeps a queued reply's thread, so it survives a
    // restart; rows of layout 4 are no replies.
    database.exec(`
      ALTER TABLE channels ADD COLUMN run_first INTEGER;
      ALTER TABLE channels ADD COLUMN run_last INTEGER;
      UPDATE channels SET
        run_first = (SELECT sequence FROM messages WHERE messages.run_id = channels.run_id
                     ORDER BY sequence ASC LIMIT 1),
        run_last = (SELECT sequence FROM messages WHERE messages.run_id = channels.run_id
                    ORDER BY sequence DESC LIMIT 1);

      ALTER TABLE messages ADD COLUMN parent_message_id TEXT;
      ALTER TABLE messages ADD COLUMN parent_sequence INTEGER;
      ALTER TABLE messages ADD COLUMN parent_excerpt TEXT;
      ALTER TABLE messages ADD COLUMN parent_excerpt_cut INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE messages ADD COLUMN also_in_channel INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE messages ADD COLUMN reply_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE messages ADD COLUMN last_reply_at TEXT;
      ALTER TABLE messages ADD COLUMN last_reply_sequence INTEGER;
      ALTER TABLE messages ADD COLUMN thread_known_from INTEGER;
      CREATE INDEX messages_main_list_idx ON messages (run_id, sequence)
        WHERE parent_message_id IS NULL OR also_in_channel = 1;
      CREATE INDEX messages_thread_idx ON messages (run_id, parent_message_id, sequence)
        WHERE parent_message_id IS NOT NULL;

      ALTER TABLE unsent_messages ADD COLUMN parent_message_id TEXT;
      ALTER TABLE unsent_messages ADD COLUMN parent_excerpt TEXT NOT NULL DEFAULT '';
      ALTER TABLE unsent_messages ADD COLUMN parent_excerpt_cut INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE unsent_messages ADD COLUMN also_in_channel INTEGER NOT NULL DEFAULT 0;
    `);
  },
  (database) => {
    // Mentions. `mentions` holds what a message mentions as the JSON of
    // `MessageMentions`, NULL when it mentions nobody, and
    // `mentions_reader` whether it counts as a mention of the account's
    // person (0 or 1).
    //
    // A row of layout 5 cannot say what it mentions: the server may have
    // sent mentions the app of that layout dropped, and a message never
    // changes once saved, so no later load would put them right. So every
    // run is dropped, the way any replaced run is: its id goes to
    // `dropped_runs` (`Cache.ts` deletes its rows a chunk at a time after
    // start-up), and each channel starts a new, empty run that the next
    // load fills from the server. Until then a channel opened offline
    // shows no cached messages. The send queue is not touched.
    database.exec(`
      ALTER TABLE messages ADD COLUMN mentions TEXT;
      ALTER TABLE messages ADD COLUMN mentions_reader INTEGER NOT NULL DEFAULT 0;
      INSERT OR IGNORE INTO dropped_runs (run_id) SELECT run_id FROM channels;
      UPDATE channels SET run_id = lower(hex(randomblob(16))), run_first = NULL, run_last = NULL;
    `);
  },
  (database) => {
    // Threads' repliers and what the account's person has seen of them.
    // `recent_repliers` holds a summary's recent repliers as the JSON of
    // `ThreadSummary.recentRepliers`, NULL with no summary;
    // `thread_following` (0 or 1) and `thread_seen` say whether the person
    // follows the thread and the last reply sequence they have seen there.
    // On a reply, like the other summary columns, they are its parent's as
    // the reply was read.
    //
    // `messages_thread_parent_idx` finds a thread's parent by its id, for
    // a seen position that names only the parent (the mark's answer,
    // another computer's notice); only parents with replies are in it, so
    // it stays small.
    //
    // A summary of layout 6 cannot say its repliers, and a newer answer
    // brings them only with a newer reply (a summary moves forward only by
    // its last reply), so every run is dropped as step 6 did: the next
    // load fills each channel again from the server. The send queue is not
    // touched.
    database.exec(`
      ALTER TABLE messages ADD COLUMN recent_repliers TEXT;
      ALTER TABLE messages ADD COLUMN thread_following INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE messages ADD COLUMN thread_seen INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX messages_thread_parent_idx ON messages (run_id, message_id)
        WHERE parent_message_id IS NULL AND reply_count > 0;
      INSERT OR IGNORE INTO dropped_runs (run_id) SELECT run_id FROM channels;
      UPDATE channels SET run_id = lower(hex(randomblob(16))), run_first = NULL, run_last = NULL;
    `);
  },
  (database) => {
    // Edits. `edited_at` is when a message's text was last edited (NULL
    // when never), and `change` its place in its channel's changes (0 when
    // it never changed): of two copies of a row, the one with the larger
    // `change` is kept (`insert` in `cacheMessages.ts`). `changes_known`,
    // on a channel's row, is how far the channel's changes are known for
    // its run's rows (see `messageRuns.ts`).
    //
    // This step keeps the runs: a row of layout 7 says nothing of edits
    // (the app of that layout never read one, and the server numbered none
    // before), so each row's `change` is 0 and each run's `changes_known`
    // 0, which a catch-up of changes would read from the start. Step 9,
    // which always runs after it, then drops every run, so a file of
    // layout 7 opens with no cached messages and loads each channel from
    // the server.
    //
    // `messages_also_sent_idx` finds the replies of a parent that show in
    // the main list too, the only ones whose excerpt of the parent's text
    // is drawn (and, from layout 9, kept), to give them the parent's new
    // text after an edit (`replyExcerpts` in `cacheMessages.ts`) without
    // walking a long thread's plain replies. Building it reads every row
    // of the file once, as step 5's indexes did. The send queue is not
    // touched.
    database.exec(`
      ALTER TABLE messages ADD COLUMN edited_at TEXT;
      ALTER TABLE messages ADD COLUMN change INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE channels ADD COLUMN changes_known INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX messages_also_sent_idx ON messages (run_id, parent_message_id, sequence)
        WHERE also_in_channel = 1;
    `);
  },
  (database) => {
    // A plain reply keeps no excerpt of its parent's text: it is drawn
    // nowhere, and an edit of the parent must leave its earlier text in no
    // cached server row (see the top of `cacheMessages.ts`). Rows of
    // layout 8 kept the excerpt each plain reply was read with. Emptying
    // them in place walks every reply of the file in one statement, on the
    // main process, at the first open (about 1.5 seconds on a file of a
    // million messages), so every run is dropped as steps 6 and 7 did:
    // `Cache.ts` deletes the rows a chunk at a time after start-up, and
    // truncates the log once that ends, and the next load fills each
    // channel again from the server, with no excerpt on a plain reply. The
    // send queue is not touched (a queued reply shows its parent's excerpt
    // in the main list; it follows the parent's edits and delete through
    // `updateQueuedExcerpts` in `Cache.ts`).
    database.exec(`
      INSERT OR IGNORE INTO dropped_runs (run_id) SELECT run_id FROM channels;
      UPDATE channels SET run_id = lower(hex(randomblob(16))), run_first = NULL, run_last = NULL,
        changes_known = 0;
    `);
  },
  (database) => {
    // Deletes. `deleted_at` is when a message was deleted (NULL while it is
    // not). A deleted row is kept as a tombstone: its text, mentions,
    // `edited_at` and author are emptied, and it takes the delete's
    // `change`, so a copy read before the delete (a smaller `change`) never
    // brings it back. One that still has replies (a parent with
    // `reply_count > 0`) shows as deleted; every other one is read by no
    // statement (`shownRow` in `cacheMessages.ts`).
    //
    // Runs are kept: a row of layout 9 is not deleted (no released server
    // deleted messages before this layout), and the app of that layout
    // read no delete.
    database.exec("ALTER TABLE messages ADD COLUMN deleted_at TEXT;");
  },
  (database) => {
    // Reactions. `reactions` holds a message's reactions as the account's
    // person sees them, the JSON of `Message.reactions` (NULL with none),
    // moving with the row's `change` like its text (`insert` and
    // `applyChange` in `cacheMessages.ts`).
    //
    // Runs are kept: no released server had reactions before this layout,
    // so every row of layout 10 truly has none, which NULL says.
    database.exec("ALTER TABLE messages ADD COLUMN reactions TEXT;");
  },
  (database) => {
    // Files. `files`, on a message's row, holds the files sent with it as
    // the JSON of `Message.files` (NULL for none), and on a queued
    // message's row the files it carries, already on the server, the same
    // way (NULL for none): a retry sends the same files.
    // `files_not_copied`, on a message's row, is how many files a message
    // copied into a conversation's history did not carry over
    // (`Message.filesNotCopied`, 0 for none and for a deleted one), moving
    // with `change` like `files`.
    //
    // Runs are kept, as steps 10 and 11 kept them: no released server sent
    // files before this layout, so NULL is right for every row of layout 11,
    // and a message's files never change once it is saved (a delete only
    // takes them away, which its larger `change` brings). The send
    // queue's rows are kept, each with no file.
    database.exec(`
      ALTER TABLE messages ADD COLUMN files TEXT;
      ALTER TABLE messages ADD COLUMN files_not_copied INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE unsent_messages ADD COLUMN files TEXT;
    `);
  },
  (database) => {
    // The person's open uploads: each upload this app started on the
    // server and has not seen sent or removed, by its file id, with its
    // workspace and channel (the path to remove it). Never a name, a path
    // or a token. Each holds one of the person's open-upload slots there,
    // so a start after a crash, a quit or a sign-out that could not reach
    // the server removes what no queued message still needs
    // (`Attachments`).
    //
    // Runs and the send queue are kept: the table is new and starts
    // empty, as a file of layout 12 knew of no upload.
    database.exec(`
      CREATE TABLE open_uploads (
        file_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        channel_id TEXT NOT NULL
      ) STRICT;
    `);
  },
  (database) => {
    // Messages from Slack. `slack_author`, on a message's row, holds the
    // JSON of `Message.slackAuthor` (someone only in Slack, or an app;
    // NULL for a member's message), `open_in_slack` an app's message's
    // Slack address (`Message.openInSlack`, NULL for none), and
    // `from_slack` 1 for any message from Slack (`Message.fromSlack`), all
    // moving with `change` like the author.
    //
    // Runs and the send queue are kept, as steps 10 to 13 kept them: no
    // released server sent a message from Slack before this layout, so
    // NULL is right for every row of layout 13.
    //
    // This step was changed in place (adding `from_slack`) before any
    // release, and the Slack bridge's later layers build on layout 14.
    // That assumes all eight of its layers ship together, in 0.1.5: a
    // file of layout 14 without `from_slack` exists only on a
    // developer's computer.
    database.exec(`
      ALTER TABLE messages ADD COLUMN slack_author TEXT;
      ALTER TABLE messages ADD COLUMN open_in_slack TEXT;
      ALTER TABLE messages ADD COLUMN from_slack INTEGER NOT NULL DEFAULT 0;
    `);
  },
  (database) => {
    // Messages the Slack history copy wrote: `slack_history` is 1 on a
    // message it wrote into its band (`Message.slackHistory`), so the
    // window can draw "History from Slack" above the oldest one. Offline
    // it seldom does: the line waits for nothing older to load, and a run
    // opened from the cache counts as having more (`run.first > 1`, true
    // inside a band) until a page from the server says otherwise.
    // `copied_from_slack` is 1 on every message it wrote
    // (`Message.copiedFromSlack`), which never carries the "NEW" line.
    // Neither changes once the message is saved.
    //
    // Runs and the send queue are kept, as steps 10 to 14 kept them: no
    // released server copied Slack's history before this layout, so 0 is
    // right for every row of layout 14. Like layout 14, it assumes the
    // Slack bridge's eight layers ship together, in 0.1.5.
    database.exec(`
      ALTER TABLE messages ADD COLUMN slack_history INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE messages ADD COLUMN copied_from_slack INTEGER NOT NULL DEFAULT 0;
    `);
  },
  (database) => {
    // What the person wrote that did not reach Slack: `slack_not_sent` is
    // above 0 on a message's row when the server says so
    // (`Message.slackNotSent`), 0 otherwise, moving with `change` like the text (a failure and a Try
    // again each stamp the message), so "Not sent to Slack" shows offline
    // too.
    //
    // Runs and the send queue are kept, as steps 10 to 15 kept them: no
    // released server posted to Slack before this layout, so 0 is right
    // for every row of layout 15. Like layout 14, it assumes the Slack
    // bridge's eight layers ship together, in 0.1.5.
    //
    // The column holds why as well (`slackNotSentCode` in `@zeke/shared`:
    // 0 for not, 1 for no reason known, then each reason), and
    // `messages_slack_not_sent_idx` finds the few marked rows of a run, for
    // "Not deleted in Slack" when a channel opens. Both were added to this
    // step in place before any release, as layer 14's was; a developer's
    // file of layout 16 without the index reads the same rows, unindexed.
    database.exec(`
      ALTER TABLE messages ADD COLUMN slack_not_sent INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX messages_slack_not_sent_idx ON messages (run_id, sequence)
        WHERE slack_not_sent <> 0;
    `);
  },
  (database) => {
    // Files from Slack and to Slack. `slack_files`, on a message's row,
    // holds the JSON of `Message.slackFiles` (its Slack files not among
    // its files: on their way, or left in Slack, each with its Slack
    // address for "Open in Slack" offline; NULL for none), moving with
    // `change` like the text (a copy that lands and a file left in Slack
    // each stamp the message). Why a message did not reach Slack, a file
    // refused included, is in `slack_not_sent` (layout 16).
    //
    // Runs and the send queue are kept, as steps 10 to 16 kept them: no
    // released server carried files from or to Slack before this layout,
    // so NULL is right for every row of layout 16. Like layout 14, it
    // assumes the Slack bridge's eight layers ship together, in 0.1.5.
    database.exec(`
      ALTER TABLE messages ADD COLUMN slack_files TEXT;
    `);
  },
  (database) => {
    // Messages by time. `position`, on a message's row, is its place in
    // its channel by time (`Message.position`), fixed once the server
    // saved it; a run's span (`run_first`, `run_last`) and a thread's
    // `thread_known_from` hold positions from this layout on, and the main
    // list reads in order of position (`messageRuns.ts`). The primary key
    // stays `(run_id, sequence)`: a row is still found by its sequence, and
    // a thread's replies are still read by it (`messages_thread_idx`), in
    // the same order. `messages_position_key` keeps a position to one row
    // of a run, and `messages_main_list_position_idx` is the main list's
    // index by position, in place of `messages_main_list_idx`, with the
    // same `WHERE` (`mainListRow` in `cacheMessages.ts`). Building them
    // reads every row of the file once, as step 5's indexes did (about 0.6
    // seconds for a million messages, once, at the first open).
    // `run_last_sequence`, on a channel's row, is the channel's latest
    // sequence when the run's `last` was its largest position, or the
    // person's send that took the next one (`lastSequenceAfter` in
    // `messageRuns.ts`), NULL when not known: a send's answer with the
    // next sequence joins the run (`sentStretchAfter`).
    //
    // A row of layout 17 has no position, and a span of sequences cannot
    // be read as one of positions, so every run is dropped as steps 6, 7
    // and 9 did: `Cache.ts` deletes the rows a chunk at a time after
    // start-up, and the next load fills each channel again from the
    // server, by position. The send queue is not touched.
    database.exec(`
      ALTER TABLE messages ADD COLUMN position INTEGER;
      ALTER TABLE channels ADD COLUMN run_last_sequence INTEGER;
      DROP INDEX messages_main_list_idx;
      CREATE UNIQUE INDEX messages_position_key ON messages (run_id, position);
      CREATE INDEX messages_main_list_position_idx ON messages (run_id, position)
        WHERE parent_message_id IS NULL OR also_in_channel = 1;
      INSERT OR IGNORE INTO dropped_runs (run_id) SELECT run_id FROM channels;
      UPDATE channels SET run_id = lower(hex(randomblob(16))), run_first = NULL, run_last = NULL,
        changes_known = 0;
    `);
  },
  (database) => {
    // Link previews (0.1.12). `link_previews`, on a message's row, holds
    // the JSON of `{ previews, removed }`: the message's previews
    // (`Message.linkPreviews`, their texts and whether each has a picture,
    // never a picture's bytes or address) and whether its author removed
    // some (`Message.linkPreviewsRemoved`), NULL for neither; it moves with
    // `change` like the text (a page read, a preview removed or shown again
    // each stamp the message). `link_previews`, on a workspace's row, is
    // its "Show link previews" switch (1 on, 0 off, NULL not said), so a
    // start offline hides the cards of a workspace that has it off.
    //
    // Runs and the send queue are kept: no released server sent previews
    // before this layout, so NULL is right for every row of layout 18.
    database.exec(`
      ALTER TABLE messages ADD COLUMN link_previews TEXT;
      ALTER TABLE workspaces ADD COLUMN link_previews INTEGER;
    `);
  },
  (database) => {
    // Keep messages (0.1.15). `message_retention`, on a workspace's row, is
    // how long it keeps messages (`WorkspaceView.messageRetention`, one of
    // `retentionChoices`), NULL not said; on a channel's row, the JSON of
    // `ChannelView.messageRetention` (`{ own, keep }`), NULL for a
    // conversation, which follows its workspace, or not said. Kept so a
    // start offline still shows how long a channel keeps its messages, and
    // still drops a run that holds messages past it (`retentionRuns.ts`).
    //
    // Runs and the send queue are kept: no released server deleted by age
    // before this layout, so NULL (forever) is right for every row of
    // layout 19.
    database.exec(`
      ALTER TABLE workspaces ADD COLUMN message_retention TEXT;
      ALTER TABLE channels ADD COLUMN message_retention TEXT;
    `);
  },
  (database) => {
    // Slack DMs "Only in Zeke". `only_in_zeke`, on a message's row,
    // is 1 when the message was written in Zeke inside a synced Slack DM while
    // its author did not have personal DM sync active (`Message.onlyInZeke`),
    // 0 otherwise. Moves with `change` (and clears when a fresh page at the
    // same `change` no longer marks it, e.g. after unlinking).
    //
    // Runs and the send queue are kept: no released server sent `onlyInZeke`
    // before this layout, so 0 is right for every row of layout 20.
    database.exec(`
      ALTER TABLE messages ADD COLUMN only_in_zeke INTEGER NOT NULL DEFAULT 0;
    `);
  },
  (database) => {
    // Linked Slack metadata on channels (including Slack Connect external
    // invite status `sharedInvite`, without transient `history` copy progress).
    // Kept so offline restarts preserve the channel's Slack mark and pending
    // or declined Slack Connect invite banner until the next server load.
    //
    // Runs and the send queue are kept: existing rows leave `slack` NULL
    // until the next channel list load fills them.
    database.exec(`
      ALTER TABLE channels ADD COLUMN slack TEXT;
    `);
  },
  (database) => {
    // Workspace pictures. `icon_version`, on a workspace's row, is the
    // version of its picture (`WorkspaceView.iconVersion`), NULL for none,
    // so a start lists the same version the server will. The picture
    // itself is fetched only once the account's sign-in is confirmed (the
    // initial shows until then): nothing keeps its bytes on the disk.
    //
    // Runs and the send queue are kept: existing rows show no picture
    // until the next workspace list load fills them.
    database.exec(`
      ALTER TABLE workspaces ADD COLUMN icon_version INTEGER;
    `);
  },
  (database) => {
    // Favorites. `is_favorite`, on a channel's row, is 1 when the person
    // starred the channel or conversation (`ChannelView.isFavorite`), 0
    // when not, NULL not said; so a start offline keeps the sidebar's
    // Favorites. (`slack.shared`, for Shared channels, rides in the
    // existing `slack` JSON.)
    //
    // Runs and the send queue are kept: existing rows read as not starred
    // until the next channel list load fills them.
    database.exec(`
      ALTER TABLE channels ADD COLUMN is_favorite INTEGER;
    `);
  },
  (database) => {
    // The conversations the person hid that the DMs list still shows
    // (`ChannelList.hiddenConversations`), each as its encoded
    // `ChannelView` in `channel`, in the server's order (`position`), so
    // a start offline lists them too. They hold no messages and no run:
    // opening one reads it from the server. A conversation's last entry
    // (`ConversationView.lastEntryPreview`) rides in the JSON of its row,
    // here or in `channels.conversation`.
    //
    // Runs and the send queue are kept: the table starts empty and the
    // next channel list load fills it.
    database.exec(`
      CREATE TABLE hidden_conversations (
        workspace_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        channel TEXT NOT NULL,
        PRIMARY KEY (workspace_id, channel_id)
      ) STRICT;
    `);
  },
  (database) => {
    // A channel's details beside its name (`ChannelView.description`,
    // `archivedAt`, `createdAt`, `createdByName`), as one JSON object of
    // the encoded fields (`channelDetails.ts`), NULL for none; so a start
    // offline keeps Browse channels' descriptions and archived channels
    // out of the sidebar.
    //
    // Runs and the send queue are kept: existing rows leave `details` NULL
    // until the next channel list load fills them.
    database.exec(`
      ALTER TABLE channels ADD COLUMN details TEXT;
    `);
  },
  (database) => {
    // Docs (`cacheDocs.ts`). `doc_lists` marks a workspace whose list was
    // saved, so an empty list reads apart from none; `doc_list_docs` and
    // `doc_list_folders` hold each encoded `Doc` and `DocFolder` in the
    // server's order (`position`), so a start offline lists them at once.
    // `doc_snapshots` holds the merged Yjs state of a doc opened here
    // (server copy plus this computer's edits), a copy the next sync
    // corrects.
    //
    // `unsent_doc_updates` is like `unsent_messages`: the person's own
    // edits the doc's room has not stored yet, which only this computer
    // has. Written durably; a later step must keep every row. `seq` is the
    // rowid, so the order of the rows is the order they were written, and
    // it travels as the frame's `clientSeq`.
    //
    // Runs and the send queue are kept: every table starts empty.
    database.exec(`
      CREATE TABLE doc_lists (
        workspace_id TEXT PRIMARY KEY,
        saved_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE doc_list_docs (
        workspace_id TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        doc TEXT NOT NULL,
        PRIMARY KEY (workspace_id, doc_id)
      ) STRICT;
      CREATE INDEX doc_list_docs_position_idx ON doc_list_docs (workspace_id, position);

      CREATE TABLE doc_list_folders (
        workspace_id TEXT NOT NULL,
        folder_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        folder TEXT NOT NULL,
        PRIMARY KEY (workspace_id, folder_id)
      ) STRICT;
      CREATE INDEX doc_list_folders_position_idx ON doc_list_folders (workspace_id, position);

      CREATE TABLE doc_snapshots (
        workspace_id TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        snapshot BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, doc_id)
      ) STRICT;

      CREATE TABLE unsent_doc_updates (
        seq INTEGER PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        update_bytes BLOB NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX unsent_doc_updates_doc_idx ON unsent_doc_updates (workspace_id, doc_id, seq);
    `);
  },
  (database) => {
    // Spaces (`cacheSpaces.ts`). `space_lists` holds a workspace's encoded
    // `SpaceSummary`s as one JSON array in the server's order, once its
    // list was read (so an empty list reads apart from none);
    // `space_homes` a Space's encoded `SpaceDetails` once its home was
    // read, so a start offline shows both at once. A Space's documents are
    // the docs list's. All of it is a copy the next answer of the server
    // replaces.
    //
    // Everything else is kept: every table starts empty.
    database.exec(`
      CREATE TABLE space_lists (
        workspace_id TEXT PRIMARY KEY,
        spaces TEXT NOT NULL
      ) STRICT;

      CREATE TABLE space_homes (
        workspace_id TEXT NOT NULL,
        space_id TEXT NOT NULL,
        details TEXT NOT NULL,
        PRIMARY KEY (workspace_id, space_id)
      ) STRICT;
    `);
  },
  (database) => {
    // The kind of the doc each unsent edit is of (`DocKind`), so a rescue
    // copy is made of the same kind even once the doc has left the docs
    // list (`saveUnsentDocCopy` in `DocSync.ts`). Every build before this
    // step opened prose docs only, so the rows it kept are of prose docs.
    //
    // Every unsent edit is kept; nothing else changes.
    database.exec(`
      ALTER TABLE unsent_doc_updates ADD COLUMN kind TEXT NOT NULL DEFAULT 'doc';
    `);
  },
  (database) => {
    // Pins and saved messages. `pinned`, on a message's row, holds the JSON
    // of `Message.pinned` (who pinned it and when; NULL when not pinned),
    // moving with `change` like the text, since a pin or an unpin stamps
    // the message. `is_saved` is 1 when the person saved it for later
    // (`Message.isSaved`), 0 otherwise: it takes no `change`, so the
    // newest read of the row says it, and this computer's own save or
    // unsave writes it at once. A channel's count of pins rides in the
    // existing `details` JSON (`channelDetails.ts`).
    //
    // Runs and the send queue are kept: no released server sent pins or
    // saved messages before this layout, so NULL and 0 are right for every
    // row of layout 29.
    database.exec(`
      ALTER TABLE messages ADD COLUMN pinned TEXT;
      ALTER TABLE messages ADD COLUMN is_saved INTEGER NOT NULL DEFAULT 0;
    `);
  },
  (database) => {
    // The draft a queued message was written as (`UnsentMessage.draftId`).
    // A message queued by an app from before drafts were kept has none.
    //
    // Runs and the send queue are kept.
    database.exec(`
      ALTER TABLE unsent_messages ADD COLUMN draft_id TEXT;
    `);
  },
  (database) => {
    // The agent that sent a message as its author (`Message.sentByAgent`),
    // by name; NULL when the person did.
    //
    // Runs and the send queue are kept: a row an app from before this saved
    // takes the name from the next read of it (`insert` in
    // `cacheMessages.ts`), since a name never changes with an edit.
    database.exec(`
      ALTER TABLE messages ADD COLUMN sent_by_agent TEXT;
    `);
  },
];

/** The first layout with the doc tables (`cacheDocs.ts`), for reading a kept or reduced file. */
export const docsLayoutVersion = 27;

/** The first layout whose unsent doc edits name their doc's kind (`cacheDocs.ts`). */
export const docKindsLayoutVersion = 29;

/** The first layout whose queued messages name the draft they were written as (`unsentRows.ts`). */
export const unsentDraftsLayoutVersion = 31;

/**
 * The layout of the tables, kept in SQLite's `user_version`: the number of
 * steps. Add a step to {@link migrations} with every change to the tables.
 */
export const cacheLayoutVersion = migrations.length;
