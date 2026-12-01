# Running the Slack bridge

What an operator needs to know about the Slack bridge on a server. Creating
the Slack app and giving the server its secrets is
[slack-app.md](slack-app.md); a development address of your own is
[dev-tunnel.md](dev-tunnel.md).

## What runs

- **Connecting.** An owner or admin presses Connect Slack in Settings ›
  Slack. Slack sends the browser back to `/api/slack/oauth/callback`,
  which holds the result for ten minutes and shows a one-time code; the
  person's own app finishes with it (or the person pastes the code in
  Settings › Slack). A connection attempt nobody finished is deleted by
  the hourly sweep (the Worker's existing Cron Trigger, which runs it
  apart from the files sweep). A person can start again freely, but no
  more than five approved attempts of theirs may wait to finish at once.
- **Your own account.** Once the workspace is connected, any member
  (guests too) connects their own Slack account from "Your Slack
  account", the same way, and can disconnect it there: its token leaves
  Zeke at once and is revoked at Slack (see Revoking).
- **Disconnecting.** Settings › Slack's ⋯ menu. It deletes the
  workspace's Slack tokens at once, ends every attempt still waiting to
  finish, and removes nothing else.
- **People.** Right after the workspace connects, on "Refresh from
  Slack" (the ⋯ menu), and once a day, the server reads the Slack
  workspace's people with `users.list`, 200 at a time, a page every 3
  seconds (Slack allows about 20 calls a minute), with a connected
  member's token. A read gets 8 seconds after a request and 30 seconds a
  workspace in the hourly sweep, saving its place after each page, so a
  large Slack takes several runs: the People tab fills in over an hour
  or so. A member who connected their own Slack account is matched to
  that account's person ("Connected their Slack"); otherwise a person
  with the same email as a member is matched to them, only when the
  member's sign-in email is verified and Slack does not mark the
  person's email unconfirmed. An owner or admin can change either by
  hand ("Set by an admin" for "Not in Zeke"), and their choice stays
  when the member connects again until they choose "Match
  automatically". Connecting another Slack account ends the member's
  match to the old one; disconnecting keeps it. Connecting the workspace
  to a different Slack workspace than before deletes the old one's
  people and matches.
- **People leaving.** A member who leaves the workspace or is removed
  takes their Slack token with them, and loses every match at once (an
  admin's too); a guest whose access ended loses theirs at the next
  rematch.
- **Known limits of reading people.** A read moves about 2,000 people
  per workspace per hour (30 seconds a run, a page of 200 every 3
  seconds), so a Slack of tens of thousands takes many hours, and its
  email matches are worked out again only once the read reaches the
  end. The hourly sweep starts at most 10 reads a run, so with more than
  a couple of hundred connected workspaces the daily re-reads fall
  behind. People of another company who leave the shared channels stay
  listed.
- **Revoking.** Every token that leaves Zeke (a disconnect, one's own
  account disconnected, a member leaving, a refused or expired attempt, a
  token the callback did not keep, an account whose token no longer
  decrypts) moves to the `slack_tokens_to_revoke` table in the same
  transaction, still encrypted. Each one Zeke can read is revoked at
  Slack right after, apart from the others; one that no longer decrypts
  cannot be sent to Slack, so it only waits there (see "Zeke can no
  longer read this connection" below). Whatever Slack did not confirm stays there: the
  hourly sweep tries again (at most 50 a run), after Slack's
  `Retry-After` or a backoff that grows to six hours, and gives up after
  seven days ("Zeke gave up revoking … Slack tokens after 7 days of
  trying."). A token is never revoked while the same Slack account is
  connected in Zeke or held by an attempt waiting to finish, checked just
  before calling Slack: Slack hands back the same grant on every
  authorization, and revoking it would disconnect that account too
  ("… queued Slack tokens were kept at Slack: their accounts are connected
  again.").
- **A dead token.** When Slack answers a call made with a person's token
  that the token is dead, that account shows as needing to connect again,
  and when it was the workspace's last token, the workspace shows as
  disconnected by Slack. A token that no longer decrypts (the encryption
  key changed) is found the same way, and also each time the person opens
  Settings › Slack (the server decrypts their token to check, without
  calling Slack); that account shows "Zeke can no longer read this
  connection" and its token moves to the revocation queue. The person
  presses Connect again on "Your Slack account" in Settings › Slack (an
  owner or admin connects a disconnected workspace again from its card).
  Reading the people goes through the same check, with each connected
  member's token in turn.
- **Channels.** Right after the workspace connects, on Refresh from
  Slack and once a day, the server reads the Slack workspace's channels:
  `conversations.list` with one connected token (a page of 200 every 3
  seconds), then `users.conversations` with each connected person's own
  token, for their private channels and which channels they are in. Like
  the people's read it saves its place and goes on in the hourly sweep.
  Someone connecting their own account reads only their own channels
  (`users.conversations`), after any read under way: rolling Zeke out to
  a team never starts the whole read over and over.
- **Linking.** An owner or admin turns a channel's switch on in
  Settings › Slack › Channels and picks a new or an existing Zeke
  channel. A private Slack channel shows, and can be linked, only for
  someone whose own connected Slack account is in it (or who is in the
  private Zeke channel it is linked to): an owner who is not in it in Slack
  connects their own account and joins it there first. Once the link is
  saved, the server reads the Slack channel's newest message
  (`conversations.history`) with the token of someone connected who can
  read it; if Slack cannot be reached or asks to wait, the link shows
  "Needs attention" and the hourly sweep reads it again. Slack's wait
  holds for the whole workspace: no other link's read calls Slack until
  it is over. Turning the
  switch off keeps the Zeke channel and its messages. Disconnecting the
  workspace (by an admin, or by Slack: an uninstall, its last token found
  dead, or its last connected account's tokens revoked) turns every link
  off. A linked Slack channel made private in Slack while its Zeke
  channel is public stops syncing at once (Slack's
  `channel_convert_to_private` message, or the next read): the tab says
  "This channel became private in Slack, so it stopped syncing." to owners
  and admins in it, and linking it to a private Zeke channel syncs it
  again. Linked to another Zeke channel than before, it syncs there on
  its own: an edit, a reaction, a reply or a delete of a message the old
  channel holds is read from Slack and lands in the new channel, and the
  old channel keeps what it had. A channel converted to private with no connected member in it
  sends Zeke no convert message: it stops syncing at its next private
  channel's event (a rename, an archive, a delete), or when someone
  connected joins it (their own channels are read then); meanwhile it
  receives nothing, since the read no longer sees it. A channel made public again in Slack
  (`channel_convert_to_public`) shows as public after the read that
  message starts, and an unarchived one becomes linkable again the same
  way. When Slack's events cannot be put in order (two in the same
  second, or one delivered late), Zeke takes the cautious reading
  (private, archived, the person out of the channel) and reads Slack
  again at once, so the tab may show that for a moment before it
  corrects itself.
- **Events.** Slack posts to `/api/slack/events`. The server checks
  Slack's signature and timestamp (five minutes either way) before reading
  anything, and answers at once. It acts on `tokens_revoked` (that
  person's account shows as disconnected by Slack, and the workspace too
  when it was the last connected account), `app_uninstalled`
  (the workspace shows as disconnected by Slack), `user_change` and
  `team_join` (one person saved again), and the channel events (a
  rename, an archive, a delete, a share, a new channel id, a channel made
  private, connected people joining or leaving). Messages and reactions
  go through the live queue (below); every other event is answered and
  dropped.
- **Messages from Slack.** A `message`, `reaction_added` or
  `reaction_removed` event of a linked channel is stored in the database
  (`slack_inbox`; events of any other channel are never kept) and
  its row's id sent to the Cloudflare Queue `zeke-desktop-slack-live`,
  which the same Worker consumes one batch at a time, in Slack's order.
  A message in a linked channel after the link's newest message becomes
  a Zeke message (older ones are the history copy's), and its edits,
  deletes and reactions follow. Someone Zeke has not read yet is read
  once from Slack (`users.info`, `team.info` for another company's name,
  `bots.info` for an app). Nothing is ever written to Slack from this
  path. A message's files come into Zeke after its text (see "Files"
  below); a message of files alone shows with its files. Edits and reactions apply in
  Slack's order: Slack's retry of an older one changes nothing, and
  where the order cannot be told Zeke reads the message from Slack
  again. A reply belongs to
  live sync or to the history copy by its thread's first message, not by
  its own time. Until Zeke sends changes to Slack, a message from Slack
  is edited, deleted and reacted to only in Slack: Zeke refuses all
  three, even for its author, and says so. A message from a private
  Slack channel linked to a public Zeke channel turns that link off
  ("now private") and is not copied; before copying a message it read
  for a reaction into a public channel, Zeke asks Slack whether the
  channel is private now (`conversations.info`). A known limit: a
  reaction on a message Zeke already has, in a channel made private
  whose convert message was missed, still shows in the public Zeke
  channel (who reacted with which emoji, never text) until the next
  channel read turns the link off. An archive or a delete
  that lands while Zeke is still reading Slack for a message stops that
  message.
- **Connecting another Slack workspace.** Disconnecting and connecting
  a different Slack workspace keeps every message. The old workspace's
  people leave the People tab at once; the messages and reactions they
  wrote are then detached from them by the same hourly-swept passes as a
  match change (below): a member's message stays theirs, someone only in
  Slack shows as "Deleted account", like a message whose account was
  deleted, and their Slack reactions go. The
  old channels leave the Channels tab and their links are turned off;
  `select count(*) from slack_people where forgotten_at is not null`
  shows the old people still waiting.
- **History.** Linking a channel starts a copy of its last 180 days in
  Slack, newest first, through a second Cloudflare Queue,
  `zeke-desktop-slack-history`, so a long copy never holds up live
  messages. Each step reads one page of Slack's history (as many
  messages as Slack returns) and the replies of its threads, and writes
  them in one transaction. Copied messages sit below every live message,
  in Slack's order; they notify nobody and are never unread. Turning a
  link off (or disconnecting, or the Slack channel being deleted) stops
  its copy at once; linking the same pair again resumes it and copies
  what was missed while it was off. An archived channel pauses its copy
  until it is unarchived. Older than 180 days stays in Slack.

## Without Slack

A server without the four Slack secrets runs as before: its Slack page
says "Slack is not set up on this server", and `/api/slack/events`
answers 404. Some but not all of the secrets, or an encryption key that is
not 32 bytes, stop the server at start-up with a message naming the
problem.

## What "Needs attention" means and what to do

A linked channel in Settings › Slack › Channels shows "Needs attention"
with one line. Each means Slack sends Zeke nothing from that channel:

- **"Nobody who connected their Slack is in it."** Slack sends a user
  token's events only for channels its person is in. Someone who
  connected their Slack account in Zeke joins the channel in Slack; the
  status clears with Slack's `member_joined_channel`, or at the next
  Refresh from Slack.
- **"Zeke can't read it in Slack."** The last full read did not see the
  channel: it was deleted, or it is private and nobody connected is in it
  any more. Someone connected joins it in Slack, then Refresh from Slack.
- **"It is archived in Slack."** Unarchive it in Slack, or turn the link
  off. The status clears after the read Slack's unarchive starts.
- **"It was deleted in Slack."** Turn the link off; what was already
  copied stays in Zeke.
- **"Zeke could not read this channel in Slack yet."** Right after the
  link, Slack could not be reached or asked Zeke to wait. The hourly
  sweep tries again by itself; nothing to do unless it stays.

If every connected person's token was ended by Slack, every link shows
the first line: people connect their own accounts again.

## The live queue

The queue is declared by the Stack for a Worker with a database, so
`alchemy deploy` creates it, and `alchemy dev` runs it locally. A row
that waits (Slack's rate limit, a reply whose thread is not in Zeke yet,
Slack or the database unreachable) is tried again with a delay: Slack's
`Retry-After`, else 30 seconds doubling to an hour, never more than a
day ahead (Cloudflare's limit on a queue message's delay). A batch that
stopped halfway (a deploy) leaves its rows held for five minutes; their
queue messages come back once that ends, without waiting for the
sweep. Slack's limits are
per method and Slack workspace, so a pause is saved (`slack_pauses`) and
every event that needs that method waits it out together. After 12
tries a row is `failed` and left; the next events are not held up by it.

An event of a channel linked a moment ago waits until Zeke has read the
channel's newest message in Slack (the link's boundary), which says
whether the event belongs to the history copy or to live sync. That wait
is tried again every minute, then every quarter of an hour, and never
counts toward the 12 tries; a link that "needs attention" because the
read failed keeps its events waiting until the hourly sweep reads it,
and an event still waiting after a day is `failed`.

The hourly sweep sends the queue again any row due for ten minutes that
nothing is working on (a queue message lost to a deploy), up to 500 a
run, deletes rows done with or failed more than three days ago, up to
5,000 a run, and deletes Slack pauses that ended. A row done with keeps
no message text.

The same queue carries the rewrite of a Slack person's messages when
their match changes (an email, their own Slack account, an admin's match
or "Not in Zeke", a person deleted in Slack): each pass changes at most
2,000 messages and reactions, 500 to a statement, and sends the next
pass itself while more waits. The hourly sweep sends a pass for every
workspace whose people still wait (up to 100 a run), so a lost message
only delays it. `select count(*) from slack_people where authors_due`
shows how many people wait. A new name or picture of someone only in
Slack goes the same way: their messages are stamped again so the apps
read it (`select count(*) from slack_people where names_due is not
null`).

A Slack reaction on a message Zeke does not have yet reads that message
from Slack first (`conversations.history`, then `conversations.replies`
for a reply), so it costs one or two more Slack reads. A reaction that
would put more than Zeke's limit of different emoji on a message is not
kept: Slack allows more.

Pictures of people only in Slack and of Slack apps are fetched by the
server, when an app asks for one, only from Slack's picture hosts
(`avatars.slack-edge.com`, `a.slack-edge.com`, `secure.gravatar.com`),
at most 256 KiB, and only PNG, JPEG, GIF or WebP. A picture from
anywhere else shows the person's initial. Owners, admins and members
get any Slack person's picture; a guest only that of someone who wrote
or reacted in a channel the guest is in.

What to look at:

- **A backlog.** `select state, count(*) from slack_inbox group by state`
  in the database: many `queued` rows that stay means the consumer is not
  running (check the queue's consumer in Cloudflare's dashboard, and the
  Worker's logs for "The Slack inbox took N events.").
- **Rows stuck in `queued`.** This lists them:

  ```sql
  select attempts, next_try_at from slack_inbox
  where state = 'queued' order by next_try_at limit 20
  ```

  A high attempt count with a `slack_pauses` row is Slack's rate limit.
  A row due hours from now with a `slack_history_holds` row is a live
  event held for the history copy (an edit or a reaction of a message
  the copy is to write, or any event about a reply of a thread the copy
  has still to read): the step that copies that message or finishes
  that thread sends it again, and the copy's end settles the rest. Its
  tries are not counted. One whose copy stopped is sent again by the
  hourly sweep within six hours and dropped.

- **`failed` rows.** Each is a Slack event Zeke gave up on, logged as
  "A Slack event was given up; its row is marked failed.": after its
  last try, or at once when the database refused its data (which would
  happen again). The logs say why in fixed sentences ("A Slack read was
  rate limited; the event waits.", "A Slack event could not be handled;
  it is tried again later.").
- **Messages from "Deleted account".** A message from Slack whose author
  Zeke could not read from Slack is kept with no author, and the app
  shows it as "Deleted account". The causes: nobody connected can read
  the channel ("Needs attention" in Settings › Slack › Channels), or the
  connection is missing `users:read`. ("Slack user" is only the app's
  fallback for a Slack author with no name, which should almost never
  show: the server names such a person by their Slack id, and an app
  "Slack app".)

## Writing to Slack

What a member writes in a channel synced with Slack (a message, a reply,
an edit, a delete, a reaction) is posted to Slack as them, with their own
connected Slack account: Zeke Sync never posts as itself. Someone whose
own account is not connected reads the channel but cannot write there:
the app shows "Connect your Slack to write in this channel" in place of
the message box. A message there is at most 4,000 characters as Slack
holds its text (`&` counts as five, `<` and `>` as four), and an owner or
admin cannot delete someone else's message from Zeke (a Slack admin can,
in Slack). `@channel` and `@here` notify the Slack channel only from the
main list; in a plain thread reply they are plain text.

Each write leaves a job (`slack_outbound`) that the live queue runs, in
the order a message's jobs were made, and an author's posts in a link in
the order they were written. Slack's `Retry-After` pauses that
method for everyone and the job waits; a token Slack says is dead marks
that person's account disconnected; Slack out of reach is tried again
with the same backoff as events, at most 8 times. A job given up shows
its author "Not sent to Slack" and why under the message, with Try again
when it can help. A message with files posts them with its text (see
"Files" below).

Editing a message written in Slack with blocks (a formatted message, an
app's) replaces its blocks with Zeke's text, since `chat.update` removes
blocks when it sends `text` alone; its attachments (link previews, an
app's cards) stay
([chat.update](https://docs.slack.dev/reference/methods/chat.update)).

What to look at:

- **A backlog.** `select state, count(*) from slack_outbound group by
state`: many `queued` rows that stay means the consumer is not running
  ("Zeke wrote N changes to Slack." in the Worker's logs when it is).
  The hourly sweep sends again any job due for ten minutes that nothing
  works on (up to 500 a run) and deletes jobs done with three days ago;
  a failed job stays while its message does.
- **Why jobs failed.** `select failure, count(*) from slack_outbound
where state = 'failed' group by failure`: `account` (the author's own
  Slack account is not connected, is now another Slack user, or lacks a
  scope: they connect it, then Try again), `not-in-channel` (they are
  not in the Slack channel), `channel-closed` (it was archived),
  `too-long`, `not-allowed` (Slack would not let them change that
  message, such as an edit window that closed), `restricted` (a setting
  of the Slack workspace refuses it, such as who may use `@channel`),
  `refused`, `unavailable` (Slack could not be reached for every try, or
  the link's boundary was never read), `link-off` (the channel stopped
  syncing on the way), `no-thread` (a reply whose thread is not in
  Slack), `files-only` (from an earlier version, before files went to
  Slack; Try again sends them now), `other-account`
  (a post that may have gone under the Slack account the author used
  before; Try again from another account is refused, since it could post
  twice), `file-refused` (Slack would not take one of the message's
  files: its type, its size, a workspace that takes no files or only
  images, a Slack Connect rule; the app offers no Try again, since the
  same file would be refused again).
- **`unknown` jobs.** A post whose call may have reached Slack (no
  answer, or a failure after the call). It never posts again by itself:
  it reads the channel for a message of that person with that text about
  a minute after the call and again at five minutes, and Slack's own event
  of it usually settles it first. Found in neither, it fails as
  `unavailable` and its author decides with Try again, which looks once
  more over the whole window and then posts. While it is out, the
  author's later posts in that channel wait for it.
- **Jobs waiting for a new link.** Nothing goes to Slack until the link's
  boundary is read (right after the link, or by the hourly sweep after a
  failure): a job waits ten seconds at a time, uncounted, for five
  minutes at most, then fails as `unavailable`.

## The history copy

Each link's copy is a row of `slack_history_copies` (a link made again
has one more). Its progress shows as "Copying history · N%" in
Settings › Slack › Channels and in the panel of the "History from Slack"
line in the channel; N is the share of the time back to where the copy
stops that is copied (Slack never says how many messages a channel
has), not of the messages.

- **Progress.** `select state, walk_ts, walk_done, jsonb_array_length(threads),
copied_count, moved_at from slack_history_copies where state <> 'done'`.
  `walk_ts` is the Slack time of the oldest message read so far; once
  `walk_done`, only threads' replies are left.
- **Slack's slow tier.** Since 29 May 2025 for new installs, and 3 March
  2026 for existing ones, a commercially distributed app that is not in
  the Slack Marketplace (unlisted) may call `conversations.history` and
  `conversations.replies` once a minute, for at most 15 messages a call;
  internal and Marketplace apps keep Tier 3 (50+ calls a minute, up to
  999 messages a call)
  ([Slack's changelog](https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps)).
  Zeke Sync is unlisted for now (the owner's decision: no Marketplace
  listing yet, and slow copies are fine), so this tier is the normal case
  in production: a copy reads about 15 messages a minute, and a busy
  channel's 180 days take days. A Slack Marketplace listing would remove
  the limit (Tier 3 again), with no change to Zeke. Its percentage stays honest: it measures time copied, not pages.
  The limit is per method and Slack workspace, so these share it through
  `slack_pauses`: the copy, the link's read of the channel's newest
  message (its boundary), and live sync's reads (a message Zeke never
  saw, a reply's parent, an edit read again). None of them fails for it;
  each waits for Slack's `Retry-After` and goes on.
- **Live reads win.** A live read that finds one of those methods paused
  notes it (`select * from slack_live_reads_waiting`), and while that
  note is under 15 minutes old a history step for the same workspace and
  method steps aside for a minute without calling Slack, so live
  messages stay current and the copy slows down. A live read that
  succeeds clears the note. The lookup of a post whose answer was lost
  (Zeke to Slack) counts as a live read: it notes and clears the same way.
- **A paused copy.** `waiting` on the copy row says why it is not moving,
  and the Channels tab and the line's panel say "Paused" with the reason;
  each goes on by itself:
  - `rate-limited`: Slack asked to wait (a `slack_pauses` row for
    `conversations.history` or `conversations.replies`), or a live read
    is waiting for the same method. What a step had read is saved first.
  - `no-reader`: "A Slack history copy waits: nobody connected can read
    its channel." in the logs, and the link shows "Needs attention".
    Someone connected joins the channel in Slack (or connects their
    account); the next sweep goes on.
  - `archived`: "A Slack history copy waits: its Slack channel is
    archived or cannot be seen." Unarchive it in Slack; the copy goes on
    at the next sweep after the read Slack's unarchive starts.
  - `starting`: the link has not read the Slack channel's newest message
    yet (see "A copy at 0% for a while" below).
- **A copy that does not move.** `moved_at` stays old. The hourly sweep
  sends a copy that has not moved for ten minutes to the queue again, up
  to 50 a run, so a lost queue message or a deploy costs at most an hour;
  a step whose next message the queue refused ("A Slack history step
  could not be sent to the queue; it is tried again.") is retried after
  30 seconds. "A Slack history step failed; it is tried again later." is
  a passing database or code failure; the queue retries it with a
  backoff.
- **`failed` with `bad-data`.** "A Slack history copy was given up: the
  database refused what Slack sent." Postgres refused a write for a
  reason a retry cannot change (a value it cannot store). What was
  copied stays, held events are freed, and live messages still arrive.
  The copy does not come back, and linking the same pair again copies
  only what came after its boundary: link the Slack channel to a new
  channel to copy its history, as the window says.
- "The Slack history copy could not read N messages of a page; it went
  past them.": messages whose shape Zeke does not know are skipped, so a
  page that does not decode never repeats.
- **`failed` with `no-room`.** The channel was linked about 500 times,
  and no sequences are left to reserve for a copy. Live messages still
  arrive; nothing older is copied.
- A copy skips messages Zeke cannot show ("The Slack history copy skipped
  N messages it cannot show."): a message with nothing to show (no text
  and no file), or an author Slack would not describe. A copied
  message's files are copied after it, as live messages' are.
- **Held events.** `select kind, count(*) from slack_history_holds group
by kind` per workspace stays under 1,000; past that a new event is tried
  again later ("A Slack event waits: too many events are held for the
  history copy."), and fails after a day. "A Slack reply whose thread is
  older than the copied history was skipped." is a live reply to a
  thread older than 180 days: Zeke has no parent to put it under.
- **Replies newer than the link's newest message.** A thread's replies
  posted after the channel's newest top-level message but before the link
  are copied too, after the rest of the history, in the thread's order:
  as copied messages, they notify nobody and count as nobody's mention.
  Replies posted after the link (`replies_until`, the link's commit and
  five seconds) come through their own Slack events once the copy has read
  their thread, and notify as any live reply.
- **A copy at 0% for a while** with `boundary_ts` null: its link has not
  read the Slack channel's newest message yet (the link shows "Needs
  attention" once a read failed, and the copy says "Starting"). It starts in the first step after the
  read; after 15 minutes of retries it waits for the hourly sweep ("A
  Slack history copy waits for its channel's newest message."), which
  reads the boundary again and then sends the copy again. A copy never
  ends for want of a boundary; an empty Slack channel's copy ends with
  nothing copied ("A Slack history copy had nothing to copy.").
- **`failed` with `now-private`.** The Slack channel became private
  while linked to a public Zeke channel, so Zeke turned the link off and
  stopped its copy; what was copied stays. Link the Slack channel to a
  private channel to sync it again.
- **`failed` with `unlinked` or `slack-channel-closed`.** The link was
  turned off (an unlink, a disconnect, or another link took the Slack
  channel), or its Slack channel was deleted ("A Slack history copy
  stopped: its link no longer receives." in the logs). Nothing more is
  written into the channel; what was copied stays, and the events held
  for the copy go to live sync at once. Linking the same pair again
  resumes the copy where it stopped.

## Files

Files go both ways, within Zeke's limit of 100 MB a file. Zeke Sync
uses the scopes `files:read` (read a Slack file, and its events) and
`files:write` (upload a member's file as them), both user scopes in the
settings file since the first layer: nothing to approve again.

**From Slack.** A message from Slack is written at once with its text;
each of its files (ten at most) is then copied into Zeke's own file
store as one of the message's files, one file at a time on the history
queue (`zeke-desktop-slack-history`), so live messages never wait for a
download. Until a file lands it shows as a card that says "Copying from
Slack…". A file Zeke does not copy shows as a card that says "In Slack"
(its accessible name is "Open … in Slack"); pressing it opens the file's
Slack page: a file larger
than 100 MB, a remote file (a document of another service shared in
Slack), a file Slack hides past a plan's limit, a file Slack's file host
would not give (after six tries, or when it sent other bytes than it
said), and the files of a channel unlinked before they were copied. A
copied file notifies nobody; the message did when it came. A file
deleted in Slack (`file_deleted`), or no longer shared in the synced
channel (`file_unshared`, checked with `files.info`), leaves the Zeke
message, its copy included; that work runs in the events request's
background and is not tried again if it fails.

Every copy asks Slack about the file first (`files.info`, Tier 4) with
the token of someone connected who can read the channel, and copies it
only when Slack says it is shared in that channel, Slack hosts it, and
its bytes are on `files.slack.com`. The token is sent there and nowhere
else.

**From Zeke.** A message with files in a synced channel uploads them to
Slack as its author. The uploads run on the history queue, one file a
step (`files.getUploadURLExternal`, then the bytes, at most four minutes
each), so the live queue never waits for them; then the job goes back
to the live queue, which shares them all in one message with its text
(`files.completeUploadExternal`). If the uploads' queue message is lost,
the live queue hands them over again ten minutes later. A reply with
files goes to its thread only, even one also sent to the channel
(Slack's sharing has no "also send to the channel").

**Messages of files alone from before.** A Worker from before files
skipped them. The hourly sweep reads up to 20 a run again from Slack,
with the replies of their threads, and writes them where they belong
(in the history, or at the channel's end for a live one), notifying
nobody ("The Slack pickup wrote N skipped messages.").

What to look at:

- **Files waiting.** `select state, reason, count(*) from slack_files
group by state, reason`. Many `queued` rows that stay: the history
  queue's consumer is not running ("A Slack file was copied." in the
  Worker's logs when it is), or every file waits for a rate limit
  (a `slack_pauses` row for `files.info`, or `files.download` for Slack's file host itself). The hourly sweep sends files
  due for ten minutes again ("The Slack sweep sent N messages' files
  again.", up to 100 messages a run).
- **Files left in Slack.** `reason`: `too-large`, `not-hosted`,
  `unreadable` (Slack's file host refused, redirected elsewhere, or sent
  other bytes than it said), `unlinked`.
- **One queue for every workspace.** The history queue carries every
  workspace's history steps, file copies and uploads to Slack: one
  workspace's large files (up to 100 MB a step) delay the others'. At
  most five steps run at once, and a copy gives up after ten minutes and
  is tried again later. Live messages are never on it.
- **After a rollback.** A Worker from before files that deletes a
  message from Slack leaves its copied files stored. The files sweep
  looks for those among the messages from Slack deleted in the last seven
  days only, at most 2,000 messages a run: a rollback longer than seven
  days leaves those bytes in the bucket. That step can be removed seven
  days after the first deploy with files.
- **Storage.** A copied file is an ordinary message file (no uploader):
  the files sweep and `docs/operations/message-files.md` apply to it.

## When something is wrong

- **Slack says the request URL did not answer.** The server is not
  running at the app's address, or its signing secret is not the app's
  (it answers 401 to a request it cannot verify). A clock more than five
  minutes off refuses every event too.
- **"Slack was not connected" on the callback page.** The person cancelled
  at Slack, Slack refused the code (an app whose redirect URL is not
  exactly `<address>/api/slack/oauth/callback`), or the install was for a
  whole Enterprise organisation, which Zeke does not take.
- **"This link has expired or was already used."** The attempt is older
  than ten minutes, its page was opened twice, or the person pressed
  Connect again meanwhile (a new start replaces the older one). Start
  again in the app.
- **"Zeke can no longer read this connection. Connect again."** The
  server's `SLACK_TOKEN_ENCRYPTION_KEY` is not the one the tokens were
  stored under. Each account Zeke found that way keeps no token: its
  token went to the revocation queue, still encrypted under the old key,
  so its owner or admin must connect again whatever key the server has.
  - Putting the old key back helps little and costs a lot. It lets
    accounts not found yet (nobody opened their Settings › Slack or used
    them since the change) read as before, and lets the queued tokens be
    revoked by the next sweeps, if it is back within seven days of each
    token being queued (when Zeke found it unreadable, not when the key
    changed); after that Zeke gives up on them, and they stay valid at
    Slack until the person removes Zeke Sync there.
  - It never reconnects an account. And every account connected under
    the new key since the change stops decrypting in turn and must
    connect again.
  - A queued token whose person has meanwhile connected again as the same
    Slack user is dropped without being revoked: Slack may have handed
    back the same grant, now in use.
  - So change the key only on purpose, while nobody is connecting, and
    expect every connection to need connecting again. While two versions
    of the Worker serve during a deploy, one can find the other's new
    tokens unreadable and mark them so.
- **A workspace shows as disconnected by Slack.** Zeke Sync was
  uninstalled in Slack, which also happens by itself when the person who
  installed it leaves the Slack workspace or becomes a guest there. An
  owner or admin connects again.
- **Nobody is matched by email.** The people were read with a token
  whose person did not grant `users:read.email`, so Slack gave no
  emails (such a read keeps any email an earlier read stored, and its
  match), or the members' sign-in emails are not verified. Matching by
  hand still works; the person reconnects their account to grant it,
  then an owner or admin presses Refresh from Slack.
- **The People tab stays short.** The read waits for Slack's rate limit
  ("Reading Slack's people waits for Slack's rate limit." in the logs)
  and goes on in the next hourly sweep. "No connected Slack account could
  read the people." means every connected account's token was ended by
  Slack or lacks `users:read`: someone connects their account again,
  then Refresh from Slack.
- **"That Slack account is in a different Slack workspace."** The person
  signed in to another Slack workspace at Slack's page; they connect the
  account they have in the connected one.
- **Known windows.**
  - A disconnect that lands while another admin's callback is between
    exchanging the code with Slack and holding the result lets that
    attempt hold a token the disconnect never saw, and finish with it.
    The connection then works until the first call with that token, which
    Slack answers as dead after the disconnect's revocation (or works, if
    the revocation was skipped because that Slack account was live), and
    the account then asks to connect again.
  - On a server with live delivery off (no rooms), nothing runs after a
    request, so the revocation right after a queueing never happens: only
    the hourly sweep revokes queued tokens, at most 50 an hour.
- The logs say what failed in fixed sentences only ("Connecting Slack
  failed at Slack: rate limited."), never a token, a code, a name, an
  email or an id.
