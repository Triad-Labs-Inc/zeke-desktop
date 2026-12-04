# Running the Slack bridge

The Slack bridge keeps chosen Slack channels in step with a Zeke workspace
through Zeke Sync, a Slack app. People who connect their own Slack
accounts read and write as themselves. Its bot (also Zeke Sync, with
`SLACK_BOT=on` only) posts for people with no connected account, under
their Zeke name and picture, never as itself, joins only linked
channels, and reads the linked channels it is in for Zeke. This is the
operator's procedure for a server: set it up, know what runs, read each
failure state, and roll back. Creating the Slack app step by step is
[slack-app.md](slack-app.md); a development address of your own is
[dev-tunnel.md](dev-tunnel.md).

## 1. Set up

1. **Create the app** from the settings file,
   [`apps/server/slack/manifest.yaml`](../../apps/server/slack/manifest.yaml),
   as [slack-app.md](slack-app.md) shows: paste it, then replace both
   `<your public address>` in Slack's editor (never in the file) with
   `https://<your tunnel address>` for development or
   `https://work.zeke.so` for production. A development copy stays in its
   own Slack workspace. The production copy must be installable in other
   Slack workspaces: turn on **Manage Distribution → Activate Public
   Distribution** (unlisted; see "Slack's slow tier" below).
2. **Give the server its secrets** in the Infisical project
   `zeke-desktop`, environment `dev` or `prod`: `SLACK_CLIENT_ID`,
   `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET` (from the app's Basic
   Information page) and `SLACK_TOKEN_ENCRYPTION_KEY` (32 random bytes,
   `openssl rand -base64 32`). All four or none: without them the server
   runs and says Slack is not set up; with some of them, or a key that is
   not 32 bytes, it refuses to start with a sentence that names the
   problem and never a value. Keep the key once tokens are stored (see
   "Zeke can no longer read this connection").
3. **Choose read marks.** `SLACK_READ_MARKS` is optional and no secret:
   unset or `on` asks people for the scopes of read marks; `off` never
   asks and never marks. To turn them off, set `off` and delete
   `channels:write` and `groups:write` from `user` and the whole
   `user_optional` block in the app's settings in Slack, both at once (see
   [Scopes](#scopes)). Any other value stops the start. Set it in
   Infisical beside the secrets; the server reads it from Alchemy's
   settings, so a stray `SLACK_READ_MARKS` in the shell that runs
   `alchemy dev` or a deploy counts too
   ([slack-app.md](slack-app.md#give-the-server-its-secrets)).
4. **Leave the bot off until the app has it.** `SLACK_BOT` is optional
   and no secret: `off` unless `on`, and any other value stops the start.
   Keep it `off` until both Slack apps have the settings file with the
   bot (the owner's steps in
   [slack-app.md](slack-app.md#the-zeke-sync-bot)); with it off Slack works
   as before the bot, but for one deliberate difference: a grant whose
   person's token rotates (`refresh_token` or `expires_in`) is refused
   ([slack-app.md](slack-app.md#the-zeke-sync-bot) says why it is safe).
   `on` asks for the bot's scopes when a workspace connects and asks
   everyone for `groups:write.invites`.
5. **Run the server at the app's address.** Development:
   `pnpm db:up`, `pnpm db:migrate`, then `pnpm dev:tunnel`, which serves
   `pnpm alchemy dev` at `https://<your tunnel address>` and never prints
   that address; `pnpm dev:tunnel:app` runs the desktop app against it.
   Production: the Deploy production workflow
   ([production-deploy.md](production-deploy.md)). Restart a running
   server after changing secrets: it reads them at start-up.
6. **Let Slack check the events address** on the app's Event
   Subscriptions page: Slack sends a signed `url_verification` to
   `/api/slack/events`, which the server answers. Until then Slack sends
   no events.
7. **Connect.** An owner or admin opens Settings › Slack (under the
   workspace's name) in the desktop app and presses Connect Slack. The
   browser approves at Slack, then opens Zeke again (or shows a code to
   paste in Settings › Slack); only that person's own app can finish.
   Their own Slack account connects in the same step.

The Stack declares both Cloudflare Queues for a Worker with a database,
so `alchemy deploy` creates them and `alchemy dev` runs them locally:
`zeke-desktop-slack-live` (Slack's events, Zeke's writes to Slack, read
marks, the rewrite of authors) and `zeke-desktop-slack-history` (history
copies and file copies). The Worker's existing hourly Cron Trigger runs
the Slack sweeps apart from the files sweep, so one failing never skips
the other.

## 2. What runs

### Connecting and accounts

- A connection attempt holds Slack's answer for ten minutes; one nobody
  finished is deleted by the hourly sweep. At most five approved attempts
  of one person may wait at once.
- Once the workspace is connected, any member (guests too) connects their
  own Slack account from "Your Slack account" in Settings › Slack, and
  disconnects it there. Without it they read linked channels but cannot
  write in them.
- Disconnecting the workspace (Settings › Slack's ⋯ menu) deletes its
  Slack tokens at once, ends waiting attempts, turns every link off, and
  removes no message.
- **Revoking.** Every token that leaves Zeke (a disconnect, a member
  leaving, a refused or expired attempt, a token the callback did not
  keep, one that no longer decrypts) moves to `slack_tokens_to_revoke` in
  the same transaction, still encrypted, and is revoked at Slack right
  after (`auth.revoke`). What Slack did not confirm the hourly sweep
  retries (50 a run) after Slack's `Retry-After` or a backoff growing to
  six hours, and gives up after seven days. A token is never revoked
  while the same Slack account is connected in Zeke or held by a waiting
  attempt: Slack hands back the same grant on every authorization.
- **The bot's token** (`SLACK_BOT=on`) comes with a workspace connection
  (the desktop's **Approve Zeke Sync in Slack**, from 0.1.8, is one: it
  connects again to the same Slack workspace). It is kept on the
  workspace (`slack_workspaces.bot_*`) and leaves it, to the same
  revocation queue (kind `bot`), with a disconnect, an uninstall, the
  last user token, or a token that no longer works; Slack's
  `tokens_revoked` naming the bot ends it alone and the workspace stays
  connected (an admin approves again). A grant with
  expiring tokens (token rotation on) is refused. A queued bot token is
  never revoked while that bot is ready on the workspace.
- Tokens are encrypted with AES-256-GCM before they reach Postgres. The
  logs never carry a token, code, name, email, `ts` or id.

### People

Right after the workspace connects, on Refresh from Slack (the ⋯ menu)
and once a day, the server reads Slack's people (`users.list`, 200 a page,
a page every 3 seconds) with a connected member's token, saving its place:
about 2,000 people per workspace an hour, so a large Slack fills the
Members and Apps tabs over several runs. A member is matched to their Slack person
by their own connected account, else by the same verified email; an owner
or admin can match by hand or choose "Not in Zeke", which stays until
"Match automatically". People of another company in a shared channel are
read once when they first appear (`users.info`) and are never matched. A
member who leaves takes their token and their matches with them.

### Channels and links

The channels are read like the people (`conversations.list`, then each
connected person's `users.conversations` for private channels and
membership). An owner or admin links a channel in Settings › Slack ›
Channels to a new or existing Zeke channel. A private Slack channel shows,
and can be linked, only for someone whose own connected account is in it.
Once a link is saved, the server reads the Slack channel's newest message
(its boundary): newer messages are live sync's, the rest the history
copy's. A Slack channel made private while linked to a public Zeke
channel stops syncing ("now private"); link it to a private Zeke channel
to sync it again. Turning a link off keeps the Zeke channel and its
messages; linking the same pair again resumes and copies what was missed.

Auto-sync links new channels by itself (`slackAutoSync.ts` in
`packages/db` says the rules; the owner's steps are in
[slack-app.md](slack-app.md#auto-sync-new-channels)): after every read of
the channels, every channel event, and for up to 20 workspaces in the
hourly sweep, at most five channels a go. A channel whose name is taken
in Zeke waits in Settings › Slack for an owner or admin. What to look at:
`slack_auto_syncs` holds one row per Slack channel it touched (`joined`,
`synced`, `held`, `linked`, `skipped`, `removing`, `removed`); a
`removing` row is an Undo still deleting its channel (a private channel
named `removed-<id>` with nobody in it): the hourly sweep goes on with
it once its files' bytes are gone, and only an error in the logs
("Removing a channel auto-sync made failed") means it is stuck.

With `SLACK_BOT=on` and Zeke Sync approved, the bot goes into each linked
channel. A public one it joins with its own token (`conversations.join`):
right after the link (or the same pair linked again), for every link after
Approve (the first 20 in the background, the rest by the sweep), and from
the hourly sweep. Approve's pass waits for the channels read the
connection starts (8 seconds): on a large workspace that read may not
finish, and private channels not read yet fall to `add-by-hand` until the
next read. A private one it cannot join: the person who links it,
approves, or presses **Add Zeke Sync** invites it (`conversations.invite`)
with their own Slack account, only if that account is in the channel and
granted `groups:write.invites` or `groups:write`; never anyone else's.
Pressing **Add Zeke Sync** for a private channel the tab does not list for
that person answers 404 and writes nothing, and Approve's pass skips such
channels for the approver. Each linked row of the Channels tab says where
it stands: `in`, `adding` (being added: a public channel's join waits for
Slack's rate limit or the sweep; a private channel's rate-limited invite
turns `add-by-hand` at the next sweep), `add-by-hand` (nobody could invite
it, or Slack refused: someone runs `/invite @Zeke Sync` in the channel in
Slack) or `removed`. Someone who takes it out in Slack keeps it out: only
an owner's or admin's **Add Zeke Sync** brings it back, not the sweep, a
link again or Approve again. Zeke learns where it is from its own
membership events (the same doubt rule as people's: a join in the same
second as its newest membership event, or undated, never puts it in), from
each join's or invite's answer, and from a read of the bot's own channels
(`users.conversations` with its token) at the end of each whole read of
the channels, which also notes a removal Zeke never heard. Untried with a
real Slack: whether the bot hears its own join and removal,
`users.conversations` with the bot's token, and whether revoking only the
bot's token takes the bot out of the channels while the app stays
installed: if so, people's `member_left_channel` events for the bot could
be handled before `tokens_revoked` and count as a person's removal, which
lasts across approvals. What Zeke held under an earlier approval (a bot
revoked, uninstalled or disconnected, then approved again) is asked for
again, and is never taken for a removal. Unlinking leaves the bot in the
Slack channel. With `SLACK_BOT=off` nothing joins, invites or reads as the
bot, and the tab says nothing of it.

In a linked channel it is in, the bot also reads for Zeke before anyone's
own token: the link's boundary, the history copy, a message a live event
needs (a reaction's message, a reply's thread), the look for a post whose
answer was lost, and the download of a file left in Slack. Its
`message.channels` and `message.groups` deliveries are worked like a
person's, and a message delivered through both is written once. So a
private linked channel nobody connected is in keeps syncing while the bot
is in it. It reads nothing else: never a channel that is not linked, and
who sees a private channel in Zeke is still decided by people's own
memberships alone. If the last connected person leaves a private channel
the bot is in, the bot keeps syncing it to the private Zeke channel's
members, by decision, as it does while another connected person stays.
The bot also reads a message's author (`users.info`, `bots.info`, with
`users:read`; never an email, so a person it reads keeps any email Zeke
has). People's tokens still read another company's name (`team.info`), a
channel's privacy (`conversations.info`), links and the file copy. A
download tries the bot as one of its four readers. With `SLACK_BOT=on`, a
message whose author nobody can read is kept under "Slack user" until a
later read names them (an hourly ask, or the next read of Slack's
people); an app known only by its bot id is skipped when Slack refused
it, and tried again later only when nobody could ask.

If Slack answers that the bot is not in the channel, the row turns
`adding` (not `removed`) and someone's own token reads in the same run; a
dead bot token turns the bot revoked, the same way. Slack's rate limit on
the bot's read pauses the method for everyone (Slack counts the app, the
workspace and the method, whatever the token), so no one else's token is
tried meanwhile; any other answer is taken as a person's would be (a file
Slack deleted ends a download at once). A missing scope keeps the bot off
that method in that workspace for an hour, people's tokens reading
meanwhile.

With `SLACK_BOT=off` the bot reads nothing. A delivery through the bot
alone of a private linked channel nobody connected is in, which a bot left
in it may still bring after a rollback, is skipped, its edits and deletes
included, as before the bot. One that names a person, or whose
authorizations do not read, is worked as before. In a narrow case, a
message of someone who just joined, delivered through the bot alone, is
skipped before Zeke has read their membership. Reactions are not part of
that skip: the bot has no reaction events.

Untried with a real Slack: `conversations.history` and
`conversations.replies` with the bot's token (their tier and limit for the
app, and whether its calls share a person's limit of the method), which
answer a bot not in the channel gets (`not_in_channel` or
`channel_not_found`; both count as not in), whether a refused call counts
toward the limit (if it does, the fallback right after it waits for the
pause), and `files.info` and a file download with the bot's token, and
`users.info` and `bots.info` with it. Any `channel_not_found` notes the
bot out, a passing one or one of a channel id change included; in a
private channel that means no bot posts until someone adds it again.

The bot's posts carry their author's Zeke picture as `icon_url`:
`https://<server>/api/slack/icons/<token>`, a random token per member of
a workspace and picture, which names nobody. A member's
picture has one source today: the one Google's sign-in gave when the
account was made (`users.image`); Zeke stores no picture of its own. The
server fetches it from Google's picture hosts alone, at most 256 KiB,
PNG, JPEG or GIF by its bytes, and keeps it a day in Cloudflare's cache
(untried in the deployed Worker); a picture Google refused is asked for
again after five minutes.
A changed picture gets a new token and the old one stops; so does the
token of someone removed, who left, or a guest whose access ended.
Someone with no picture gets none, and Slack shows the app's icon. When
a member's picture changes, or they leave, their earlier bot posts lose
their picture in Slack: the old token answers 404 by design, and Slack
shows the app's icon there instead (once its own copy of the picture
expires, untried). Every token not served answers the same 404 as any
unknown address, and with `SLACK_BOT=off` every token does. `HEAD` is
answered as `GET`, with the same status and headers and no body, at the
cost of the same cache read or fetch.

### Messages from Slack (live)

Slack posts events to `/api/slack/events`. The server checks the
signature and timestamp before reading anything, answers at once, and
stores a linked channel's `message`, `reaction_added` and
`reaction_removed` events (`slack_inbox`; other channels' are never
kept), handing their row ids to the live queue, which one consumer works
a batch at a time in Slack's order. Revocations, uninstalls, people and
channel events are handled at once; anything else is answered and dropped.
One message (or change, delete or reaction) is stored once, whatever
delivered it: Slack can send it through a person's subscription and the
bot's under two event ids, or once naming several readers, and
`slack_inbox.dedupe_key` (its type, subtype, channel and Slack's own
times) keeps the second out. A Slack message becomes a Zeke message
through the same send path as Zeke's own (notifications, mentions,
unread), with its edits, deletes, reactions and thread replies following.
A reply belongs to live sync or history by its thread's first message. A
message from Slack is edited, deleted and reacted to in Slack: Zeke
refuses for its author too.

### History

Linking a channel starts a copy of its last 180 days, newest first,
through the history queue, so it never holds up live messages. Each step
reads one page of Slack's history and its threads' replies and writes
them in one transaction. Copied messages sit below every live message in
Slack's order, notify nobody and are never unread. Older than 180 days
stays in Slack. "Copying history · N%" (Settings › Slack › Channels, and
the channel's "History from Slack" line) is the share of time copied, not
of messages.

Every message has a position, its place by time (section 6). The desktop
app from 0.1.7 draws a channel by it, so history copied into an existing
channel sits among that channel's own messages by time, above a line
"Linked to Slack #name on <day>" at the link's place; each link (a relink
too) writes its own line, and a channel made by its link has none. The desktop
0.1.6 keeps drawing by sequence: history in one block above the live
messages, with no line. Messages Zeke had before the link never go to
Slack.

### Writing to Slack

What a member writes in a synced channel (a message, a reply, an edit, a
delete, a reaction) goes to Slack, and nothing from Slack is posted
back. Who a write goes as (the job's `poster`) is decided once, in the
write, and kept:

| The writer                                                      | Message, reply, broadcast                               | Edit, delete                                                                                                                                                                                                                                                     | Reaction                                    |
| --------------------------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| Own account connected                                           | as themselves                                           | with the token that posted it: their own, or the bot's for a bot post (with `SLACK_BOT=off` a bot post is refused: "This message was posted through Zeke Sync, which is off. Try again later.")                                                                  | as themselves                               |
| No account, `SLACK_BOT=on`, the bot may post in the channel     | through the bot, under their Zeke name and picture      | a bot post: the bot; one posted as themselves: refused ("Connect your Slack to change this message: it was posted to Slack as you."); one never in Slack: Zeke only                                                                                              | Zeke only: no job, no refusal               |
| No account, and the bot is off, not ready or may not post there | refused ("Connect your Slack to write in this channel") | a bot post: with `SLACK_BOT=on` the bot (failing `bot` while it cannot act), with it off refused ("This message was posted through Zeke Sync, which is off. Try again later."); otherwise refused (for a post made as themselves while on, with the words above) | refused, as before (taking back: Zeke only) |

The bot may post in a linked channel when it is approved and ready, and
it is in the channel, or the channel is public and nobody took it out
(`bot_removed_at`). A bot post carries the author's Zeke name as its
`username` (each character Slack reads specially, `<`, `>`, `&`, `@`, `*`,
`_`, `~` and `` ` ``, written as a look-alike, controls and marks that
show nothing dropped (the emoji presentation selector kept after an
emoji), at most 80 UTF-16 code units, and "Zeke member" when nothing
visible is left) and their picture as `icon_url` (left out when they have
none, or it cannot be read then), with Slack's App label beside it: a
Slack person of the same name is told apart by that label. A bot post
is edited and deleted by the bot, even after its author connects their
own account. A bot post Slack answers `not_in_channel` notes the bot out
of the channel (no removal) and, in a public channel nobody took it out
of, joins it once and posts again; otherwise it fails as `bot`.
`@channel` and `@here` in a bot post (its text, a file share's comment,
and its edit) are written with a full-width at sign (`＠channel`,
`＠here`), never Slack's broadcast: someone with no Slack account never
pings a Slack channel through the bot, whatever the workspace allows.
Try again on a post that never went decides again (as the author once
they connected); one that may have gone keeps who it went as. Slack's events
of the bot's own posts (its bot id, its bot user, or the app's id on a
bot's message) are never new messages: a post whose answer was lost is
adopted by its job (its thread, its text and the name it carried), and
any other is dropped with "A Slack message Zeke Sync posted was not
saved as a new message."; a change of one the map holds as the bot's is
ignored, a delete applies.
What the desktop app shows of this, by version, is in
[slack-app.md](slack-app.md) ("In the desktop app").
With `SLACK_BOT=off` the bot is never chosen and every rule is as before
it, except that a bot post's edit or delete is refused. A message there is
at most 4,000 characters as Slack holds its text (`&` counts as five, `<`
and `>` as four), and an owner or admin cannot delete someone else's
message from Zeke (a Slack admin can, in Slack). `@channel` and `@here`
notify the Slack channel only from a person's own post in the main list;
in a plain thread reply they are plain text, and in a bot post or its
edit they are written with a full-width at sign (`＠channel`, `＠here`),
which Slack never reads as a broadcast.

Each write leaves a job (`slack_outbound`) run by the live queue in the
order a message's jobs were made, and an author's posts in a link in the
order they were written, tried at most 8 times. A job given up shows its
author "Not sent to Slack" and why, with Try again when it can help. A
post whose call may have reached Slack (no answer) never posts again by
itself: it looks in Slack for that person's message with that text about
a minute after the call and again at five minutes, and the author's later
posts in that channel wait for it; found in neither, it fails and its
author decides with Try again, which looks once more over the whole
window and then posts. Nothing goes until the link's boundary is read: a
job waits for it ten seconds at a time, uncounted, for five minutes at
most, then fails as `unavailable`. Editing a message written in Slack
with blocks (a formatted message, an app's) replaces its blocks with
Zeke's text, since `chat.update` removes blocks when it sends `text`
alone; its attachments (link previews, an app's cards) stay
([chat.update](https://docs.slack.dev/reference/methods/chat.update)).

### Files

Files go both ways, within Zeke's limit of 1 GB a file. Programs and
installers (`blockedFileExtensions`, `detectExecutable`) go neither way
into Zeke: from Slack they stay in Slack.

- **From Slack.** A message is written at once with its text; each of its
  files (ten at most) is then copied into Zeke's own file store, one file
  a step on the history queue, so live messages never wait for a
  download. Until it lands a file shows "Copying from Slack…". Every copy
  asks Slack about the file first (`files.info`, Tier 4) with the token
  of someone connected who can read the channel, and copies it only when
  it is shared in that channel, Slack hosts it, and its bytes are on
  `files.slack.com`; the token is sent there and nowhere else. A file
  Zeke does not copy shows as a card that says "In Slack" (its accessible
  name is "Open … in Slack"), which opens the file's Slack page: larger than
  1 GB, a program or an installer (by its name, or by its first bytes
  as the copy reads them: reason `blocked`), a remote file of another service, one hidden by a plan's limit,
  one Slack's file host would not give (after six tries, or when it sent
  other bytes than it said), or a channel unlinked first. A copied file
  notifies nobody; the message did when it came. A file deleted in Slack
  (`file_deleted`), or no longer shared in the synced channel
  (`file_unshared`, checked with `files.info`), leaves the Zeke message,
  its copy included; that work runs in the events request's background
  and is not tried again if it fails. A copied file is an ordinary message file (no
  uploader): the files sweep and
  [message-files.md](message-files.md) apply to it.
- **Downloading a file left in Slack.** A file too large to copy, or whose
  copy failed, still downloads from its card: the Worker reads it from
  Slack with a connected account's token (the message's author's own
  first, then those of the channel's readers, four at most) and streams
  it to the person, storing nothing, so a member who never connected
  Slack can download a file over 1 GB. A program or an installer is never
  downloaded through Zeke (the one 404; a stream whose first bytes are a
  program's fails before any of them leaves): it opens in Slack only. It costs one `files.info` per
  account tried and one read of Slack's file host, and honours the same
  pauses as the copy. "Slack asked Zeke to wait" is such a pause; "Nobody
  connected to Slack can reach this file any more" means Slack said it
  was deleted, or every account tried was refused (have someone in the
  channel connect Slack). "You are downloading too fast" is the person's
  own limit, counted in memory by the workspace's room: at most 10
  starts a minute and one download of a file at a time, so a loop cannot
  spend the workspace's Slack rate limits; it clears by itself. A deploy
  during a long download cuts it; the person presses Try again. There is
  no resuming (`Range`) yet.
- **From Zeke.** A message with files uploads them to Slack as its
  author. The uploads run on the history queue, one file a step
  (`files.getUploadURLExternal`, then the bytes, at most four minutes
  each), so the live queue never waits for them; then the job goes back
  to the live queue, which shares them all in one message with its text
  (`files.completeUploadExternal`). If the uploads' queue message is
  lost, the live queue hands them over again ten minutes later. A reply
  with files goes to its thread only, even one also sent to the channel
  (Slack's sharing has no "also send to the channel"). A share with no answer may have gone: it
  is looked for in Slack (`files.info`) about one and five minutes after
  the call and, found in neither, fails as `unavailable`; it is never
  shared again by itself. Try again looks once more, then shares the same
  uploads; Try again after Slack refused the share uploads the files
  afresh. A share Slack only rate-limited is shared again when the pause
  ends, never looked for as lost.
- **Skipped before files.** A Worker from before files skipped messages
  of files alone. The hourly sweep reads up to 20 a run again from Slack
  and writes them where they belong, notifying nobody.

### Read marks

When a person reads a linked channel in Zeke, Zeke marks it read in
Slack as them (`conversations.mark`), up to the newest top-level Slack
message they read in Zeke (a reply also sent to the channel is never the
mark itself: Slack documents a message's `ts` for it, not a reply's).

- Only with their own connected account, only if it granted
  `channels:write` and `groups:write`, only while `SLACK_READ_MARKS` is
  not `off`, and only while they are still in the channel.
- The mark route adds nothing but its one statement's answer and, when
  that says the position moved and a mark may be needed, one queue
  message of ids; a read that moves nothing queues nothing. The first mark
  waits 5 seconds (Slack's advice); then at most one call goes per person
  and channel a minute (`slack_read_marks.due_at` keeps one queue message
  promised, the others are dropped, and the promised one reads the newest
  position when it runs). Each mark reads Slack's own cursor first
  (`conversations.info`'s `last_read`): both are Tier 3, counted for the
  whole app in a Slack workspace, and live events read
  `conversations.info` too.
- Only messages that exist in Slack (the map of the link's Zeke channel;
  copied history counts), never past a message the person has not read
  (a message Slack has earlier but Zeke numbered later stops the mark
  before it), and never back: nothing at or before what Zeke set, or
  found Slack already at, goes again (if Slack does not answer its
  cursor, Zeke goes only by what it set itself, and stops asking that
  workspace until the Worker restarts; someone Zeke never marked is then
  not marked at all).
- Someone not in the Slack channel (Slack's answer says so, or refuses
  the mark) spends no mark: that mark ends, and only their next read
  tries again, no sooner than an hour on (`hold_until`), so nothing runs
  while nobody reads.
- Nothing is marked while a Slack message of that channel at or before
  the target waits in `slack_inbox` (held for the link's boundary or a
  thread, or retried): Zeke has not stored it, so nobody read it. Nor
  while 200 or more main-list messages lie past the position, since an
  earlier unread one may lie beyond them.
- Slack's cursor is one `ts`: every message at or before it counts as
  read in Slack, so messages Zeke skipped (files Zeke does not show, a
  message it could not read) below the target are marked read there too.
- Slack's `missing_scope` turns read marks off for that account until the
  person connects again. A rate limit pauses the method for everyone
  (`slack_pauses`); Slack out of reach waits a minute.
- **Reads in Slack clear Zeke's unread within a few minutes, for people
  with their own Slack connected.** Slack sends no event when someone
  reads a channel (its `channel_marked` and `group_marked` are for its
  old RTM API only), so the desktop app (0.1.13 and later) asks the
  server (`POST …/slack/account/reads`) when it opens, when it gets focus
  (a minute apart per workspace) and every 5 minutes, only for
  workspaces with something unread. The server reads the person's
  `last_read` (`conversations.info`, Tier 3, shared with read marks and
  live reads) in at most 20 linked channels that show unread for them
  and that they are in on Slack, and moves their read position forward.
  It never moves it back, never past a message Slack has later than
  `last_read` or someone else's Zeke message still on its way to Slack
  (or that failed to reach it), and queues no read mark. When there is a
  channel to ask about, the workspace's room counts the ask, one per 50
  seconds per person (memory only); another answers that nothing was
  checked. A rate limit, a pause or Slack out of reach ends that ask; the
  next one goes on.
- Settings › Slack's own-account row says "Read marks sync to Slack" or
  "Read marks are off:" with the reason: this server does not ask for
  them, the person declined them, or Slack refused them.

## 3. Queues, pauses and the hourly sweep

- **The live queue** works one batch at a time (concurrency 1): a post's
  answer is mapped before Slack's event of that post is read, and
  messages keep Slack's order. A row that waits (a rate limit, a reply
  whose thread is not in Zeke yet, Slack or the database unreachable) is
  retried with Slack's `Retry-After`, else 30 seconds doubling to an
  hour, never more than a day ahead. After 12 tries an event is `failed`
  and left; later events are not held up. An event of a link whose
  boundary is not read yet waits, uncounted, and fails after a day.
- **The history queue** carries every workspace's history steps, file
  copies and uploads to Slack, at most five steps at once, so one
  workspace's long copy or large files (up to 1 GB a step) delay the
  others'. A file copy gives up after ten minutes and is tried again
  later. Live messages are never on it.
- **Pauses.** Slack counts its limits per method, per Slack workspace,
  per app, whatever the token, so more connected people add no capacity.
  A `Retry-After` is saved in `slack_pauses`, and everything that needs
  that method waits it out together.
- **Live reads win.** A live read (a message Zeke never saw, a reply's
  parent, a lost post's lookup) that finds a method paused notes it
  (`slack_live_reads_waiting`); while that note is under 15 minutes old, a
  history step for the same workspace and method steps aside for a minute
  without calling Slack. A live read that succeeds clears the note.
- **Slack's slow tier.** A commercially distributed app outside the Slack
  Marketplace (unlisted) may call `conversations.history` and
  `conversations.replies` once a minute for at most 15 messages a call,
  for installs since 29 May 2025
  ([Slack's changelog](https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps));
  an internal app (one Slack workspace, as a development copy) keeps
  Tier 3. The owner decided on no Marketplace listing for now, so in
  production this is the normal case: a copy reads about 15 messages a
  minute and a busy channel's 180 days take days. Nothing fails for it.
  A Marketplace listing would remove the limit, with no change to Zeke.
- **The hourly sweep** sends again whatever lost its queue message (events
  due for ten minutes, jobs to Slack, history copies that have not moved
  for ten minutes, files due for ten minutes, read marks promised more
  than ten minutes ago, authors' rewrites), deletes what was done with
  three days ago and pauses that ended, retries revocations and boundary
  reads, and goes on with the people and channel reads. With
  `SLACK_BOT=on` it also puts the bot in linked public channels it is
  not in (never tried, tried with no answer, rate-limited, `no-inviter`
  from when the channel was private, or refused a day ago), 20 a run,
  the least recently tried first, so links Slack keeps failing take
  turns with newer ones; it notes a private one never tried, tried with
  no answer, or rate-limited as needing a person (nothing it does uses
  anyone's token to invite). A try with no answer (Slack unreachable, no
  token) is neither a failure nor a removal. A lost queue message costs
  at most an hour.
- **The rewrite of authors.** When a Slack person's match changes, their
  messages and reactions are rewritten on the live queue, 2,000 a pass,
  each pass sending the next.

## 4. Failure states: what each means and what to do

### Accounts and the workspace

- **"Slack disconnected your account."** Slack ended the person's token
  (they removed Zeke Sync's access, or Slack revoked it). They press
  Connect again on "Your Slack account".
- **"Zeke can no longer read this connection. Connect again."** The
  server's `SLACK_TOKEN_ENCRYPTION_KEY` is not the one the token was
  stored under. Each account found so keeps no token (it went to the
  revocation queue, still encrypted under the old key) and must connect
  again. Putting the old key back helps little: accounts not yet found
  read again and queued tokens can be revoked within seven days of being
  queued, but no account reconnects, and every account connected under
  the new key stops decrypting in turn. Change the key only on purpose,
  while nobody connects, and expect everyone to connect again.
- **The workspace shows as disconnected by Slack.** Zeke Sync was
  uninstalled in Slack, which Slack also does by itself when the person
  who installed it leaves the Slack workspace or becomes a guest there,
  or its last connected token was revoked. An owner or admin connects
  again.
- **On the callback page, "Slack was not connected".** The person
  cancelled, the app's redirect URL is not exactly
  `<address>/api/slack/oauth/callback`, or the install was for a whole
  Enterprise organisation, which Zeke does not take. **"This link has
  expired or was already used."**: older than ten minutes, opened twice,
  or replaced by a newer Connect. Start again in the app.
- **"That Slack account is in a different Slack workspace."** The person
  signed in to another Slack workspace at Slack's page.
- **Nobody is matched by email.** The people were read with a token that
  lacks `users:read.email`, or members' sign-in emails are not verified.
  Match by hand, or the person reconnects to grant it, then Refresh from
  Slack.

### A linked channel's "Needs attention"

Each line means Slack sends Zeke nothing from that channel:

- **"Nobody who connected their Slack is in it."** Slack sends a user
  token's events only for channels its person is in. Someone connected
  joins it in Slack; it clears at `member_joined_channel` or the next
  Refresh from Slack. With `SLACK_BOT=on` the bot in the channel clears it
  too (its row says `in`). If every connected token was ended by Slack, every
  link shows this: people connect again.
- **"Zeke can't read it in Slack."** It was deleted, or it is private and
  nobody connected is in it any more. Someone connected joins it, then
  Refresh from Slack.
- **"It is archived in Slack."** Unarchive it, or turn the link off.
- **"It was deleted in Slack."** Turn the link off; what was copied stays.
- **"Zeke could not read this channel in Slack yet."** The boundary read
  failed right after the link; the hourly sweep retries by itself.
- **"This channel became private in Slack, so it stopped syncing."** Link
  it to a private Zeke channel.

Where the bot stands (`SLACK_BOT=on`, once approved). A channel syncs
without the bot while someone connected is in it; one with nobody
connected in it syncs only while the bot is (else its row also says
"Nobody who connected their Slack is in it"):

- **`add-by-hand`.** A private channel with nobody acting who could
  invite the bot, or Slack refused the join or the invite. Someone in the
  channel runs `/invite @Zeke Sync` there, or an owner or admin who is in
  it in Slack, with the scope, presses **Add Zeke Sync**. A refused
  public join is tried again by the sweep a day later.
- **`removed`.** Someone took the bot out in Slack. Nothing adds it back
  by itself; an owner or admin presses **Add Zeke Sync**.
- **`adding`** for more than an hour, in a public channel: Slack keeps
  answering `Retry-After` for `conversations.join` (see `slack_pauses`),
  or Slack was unreachable; the sweep goes on trying. A private channel
  stays `adding` at most until the next sweep, which turns a
  rate-limited invite `add-by-hand`.

### Messages and jobs

- **"Not sent to Slack"** and why under a member's message: its job
  failed. `select failure, count(*) from slack_outbound where state =
'failed' group by failure`: `account` (their own Slack account is not
  connected, is another Slack user now, or lacks a scope: they connect
  it, then Try again), `not-in-channel` (they are not in the Slack
  channel), `channel-closed` (archived), `too-long`, `not-allowed` (Slack
  would not let them change that message, such as a closed edit window),
  `restricted` (a setting of the Slack workspace refuses it, such as who
  may use `@channel`), `refused`, `unavailable` (Slack was out of reach
  for every try, a lost post was not found, or the link's boundary was
  never read), `link-off` (the channel stopped syncing on the way),
  `no-thread` (a reply whose thread is not in Slack), `files-only` (from
  an earlier version, before files went to Slack; Try again sends them
  now), `other-account` (a post that may have gone
  under the Slack account the author used before; Try again from another
  account is refused, since it could post twice), `file-refused` (Slack
  would not take a file: its type, its size, a workspace that takes no
  files or only images, a Slack Connect rule; the app offers no Try
  again, since the same file would be refused again, and says to delete
  the message and send it again without that file), `bot` (Zeke Sync
  could not post, change or look for it: the bot is no longer approved,
  not in the channel and could not join, or `SLACK_BOT=off`; its author
  connects their Slack and presses Try again, which posts a message that
  never went as them, or an admin adds Zeke Sync to the channel). Slack's
  answers to the bot's own token (dead, missing scope) also give `bot`.
- **A message from "Deleted account".** Zeke could not read its Slack
  author: nobody connected can read the channel, or the connection lacks
  `users:read`. A message whose author nobody can read when it comes is
  not written at all with `SLACK_BOT=off`, as before the bot; with it on
  it is kept under "Slack user" (below).
- **A message from "Slack user"** (`SLACK_BOT=on`). Nobody could read its
  author when it came, neither the bot nor a person. Zeke asks Slack
  again for a message of theirs an hour after the last try, and the next
  read of Slack's people (daily, or Refresh from Slack) names them too,
  matching them to a member where it can. Someone of another company in
  a Slack Connect channel is not in that read, so only the hourly ask
  names them; a workspace approved before the bot had `users:read` must
  approve again for the bot to ask.
- **`failed` events.** "A Slack event was given up; its row is marked
  failed." after its last try, or at once when the database refused its
  data.

### History copies

`waiting` on a `slack_history_copies` row says why a copy is "Paused", and
each goes on by itself:

- `rate-limited`: Slack asked to wait, or a live read waits for the same
  method. Expected on the slow tier.
- `no-reader`: nobody connected can read the channel, and the bot is not
  in it. Someone connected joins it in Slack, or (`SLACK_BOT=on`) the bot
  is added.
- `archived`: unarchive it in Slack.
- `starting`: the boundary is not read yet; after 15 minutes the copy
  waits for the hourly sweep.

A copy that ended badly: `failed` with `bad-data` (Postgres refused what
Slack sent: link the Slack channel to a new channel to copy its history),
`no-room` (linked about 500 times; nothing older is copied),
`now-private` (link it to a private channel), `unlinked` or
`slack-channel-closed` (linking the same pair again resumes it). What was
copied always stays.

### Files

`select state, reason, count(*) from slack_files group by state, reason`.
Many `queued` rows that stay: the history queue's consumer is not running,
or files wait for a pause (`files.info`, or `files.download` for Slack's
file host). Files left in Slack say why in `reason`: `too-large`,
`not-hosted`, `unreadable` (Slack's file host refused, redirected
elsewhere, or sent other bytes than it said), `unlinked`. The hourly
sweep sends files due for ten minutes again ("The Slack sweep sent N
messages' files again.", up to 100 messages a run); "A Slack file was
copied." in the logs shows the consumer running.

### Read marks

- **"Read marks are off: this server does not ask Slack for them."**
  `SLACK_READ_MARKS=off`.
- **"Read marks are off: you did not allow them when you connected."**
  The person declined the optional scopes; they disconnect and connect
  again to allow them.
- **"Read marks are off: Slack refused them for your account. Disconnect
  and connect again to try again."** Slack answered `missing_scope` (the
  scopes were removed from the app, or an admin restricts them). Logged
  as "Slack refused read marks for an account; they are off for it."
  Connecting again clears it.
- **Marks that do not arrive.** `select count(*) from slack_read_marks
where due_at < now() - interval '10 minutes'` counts promised marks
  whose queue message was lost; the hourly sweep sends them again ("The
  Slack sweep sent N read marks again."). A mark Slack refused for another
  reason is dropped ("A read mark in Slack was not made: Slack refused
  it."); the person's next read tries again.

### What to look at

- **A backlog.** `select state, count(*) from slack_inbox group by state`
  and the same for `slack_outbound`: many `queued` rows that stay mean the
  live queue's consumer is not running (check it in Cloudflare's
  dashboard; the logs say "The Slack inbox took N events." and "Zeke
  wrote N changes to Slack." when it runs).
- **Pauses.** `select method, paused_until from slack_pauses`.
- **History progress.** `select state, waiting, walk_ts, walk_done,
copied_count, moved_at from slack_history_copies where state <> 'done'`.
- **Held events.** `select kind, count(*) from slack_history_holds group
by kind` stays under 1,000 a workspace; past that new events wait.
- **Slack says the request URL did not answer.** The server is not
  running at the app's address, its signing secret is not the app's (it
  answers 401), or its clock is more than five minutes off. Slack turns
  event subscriptions off when most deliveries fail for an hour; turn
  them back on in the app's settings.
- The logs are fixed sentences only: never a token, a code, a name, an
  email, a text or an id.

### Known limits

- **Read marks without Slack's cursor.** If Slack's `conversations.info`
  stops answering `last_read` to members of a channel, that workspace's
  marks (until the Worker restarts) go only by what Zeke set: a person
  Zeke never marked there is not marked at all, and a person who read
  further in Slack since Zeke's last mark can have their cursor moved
  back to the newest message they read in Zeke. A `last_read` that is not
  a Slack `ts` skips that mark.

- **Another Slack workspace.** Disconnecting and connecting a different
  Slack workspace keeps every message; the old workspace's people leave
  the Members and Apps tabs and their messages are detached by the authors' rewrite
  (a member's stay theirs; someone only in Slack shows as "Deleted
  account"), and the old channels' links are turned off.
- **Pictures** of people only in Slack and of apps come only from Slack's
  picture hosts (`avatars.slack-edge.com`, `a.slack-edge.com`,
  `secure.gravatar.com`), at most 256 KiB, PNG, JPEG, GIF or WebP; anything
  else shows the initial.
- **The bot posts' pictures** come only from Google's picture hosts
  (`lh3` to `lh6.googleusercontent.com`); a member whose picture is
  elsewhere, larger than 256 KiB or not PNG, JPEG or GIF has none.
  Slack may keep a picture after its token stops (untried). `HEAD` is
  answered as `GET`, with no body, in case Slack's image proxy asks it
  first (untried).
- **The bot's posts in the history copy and the pickup.** A bot post the
  map does not hold (one made before a link to another Zeke channel, say)
  is copied as the Zeke Sync app, under Slack's name for the app, not as
  its author. Live, Zeke's own bot posts are never copied back.
- **Untried with real Slack:** how Slack shapes the event of a bot post
  with a `username` and `icon_url` (which of `bot_id`, `user` and `app_id`
  it carries, and its subtype; any one id counts as ours, never with
  another person's `user`; with our bot user unknown, a message with a
  `user` counts only by our bot id), whether `chat.update` keeps the name
  and picture of a bot post, whether a person's own post through our app
  carries our `app_id`, `conversations.join` after a bot post's
  `not_in_channel`, and which duplicate shape Slack sends a message seen
  by a person and the bot in (Slack's events page says one delivery per
  event, naming one installation).
- **Untried with real Slack, the bot as a reader:** listed above, under
  the bot in linked channels.
- **Untried:** Desktop 0.1.8's Zeke Sync screens have run only in jsdom
  and with the fake server: Approve against a real Slack and server (the
  browser, Slack's admin approval, and the app link back while the
  workspace is already connected), Add Zeke Sync against a real server,
  and an installed 0.1.7 updating to it.
- **Two people with the same Zeke name** who post the same text in one
  thread at once can have their posts' echoes swapped, only when both
  posts' answers were lost (cosmetic: each Zeke message then maps to the
  other's Slack post).
- **With `SLACK_BOT=off`** the bot's echoes are still dropped and the
  store-once key still applies (accepted: neither chooses the bot, and
  both only keep a message from being written twice).
- **A channel made private whose convert message was missed** keeps
  showing reactions on messages Zeke already has (who and which emoji,
  never text) in the public Zeke channel until the next channel read
  turns the link off.
- **A reaction past Zeke's limit of different emoji** on a message is not
  kept; Slack allows more.
- **A disconnect during another admin's callback** can let that attempt
  finish with a token the disconnect never saw; the first call with it
  finds it dead and the account asks to connect again.
- **Without rooms** (live delivery off), nothing runs after a request:
  only the hourly sweep revokes queued tokens (50 an hour).

## 5. Rolling back

Auto-sync's migration (`slack_auto_sync`) adds a table, two columns of
`slack_channels` and two of `slack_workspaces`, all with defaults, which a
Worker from before it never reads: rolled back, nothing syncs by itself,
the channels it linked stay linked, held channels wait unseen, and an
Undo under way stops with its channel hidden (private, nobody in it,
named `removed-<id>`) until the new Worker is deployed again and its
sweep finishes it. Such a Worker reads an auto-synced channel's line
without its `automatic` key.

Every migration works with the Worker before it, but one, accepted while
production holds only a test workspace: the migrations that give messages
a position (`message_positions`, its fill and `message_positions_required`)
make the column NOT NULL. In a deploy's few seconds an older Worker's
insert of a message fails (the desktop app sends again), and rolling the
server back below them needs `messages.position` dropped first. If
`message_positions_required` ever fails on a null, run the fill
migration's SQL (`message_positions_fill`) by hand in one transaction,
then deploy again.
The bot: set `SLACK_BOT=off`, wait a connection attempt's lifetime (ten
minutes) plus one hourly sweep by the new Worker, then roll back. The
wait lets attempts holding a bot token finish or expire; the new
Worker's sweep queues what they left. A Worker from before the bot cannot
revoke queued bot tokens (it reads them as unreadable and retries them):
they are revoked once the new Worker is deployed again, within seven
days of their queueing. A disconnect or an uninstall by the older Worker
leaves the bot ready on the disconnected workspace; the new Worker,
deployed again, queues that token at its next hourly sweep, or at the
next connection of that workspace. Its migration (`slack_bot_token`)
only adds columns and checks, and the attempts' check allows what an
older Worker writes (it empties the user token alone). The bot's
membership (`slack_bot_membership`) only adds columns, with defaults, and
a check that an older Worker's writes never touch: such a Worker neither
joins nor invites, and a pair it links again keeps its last try: a
public one is joined by the new Worker's sweep, a private one keeps an
earlier `add-by-hand` until someone presses **Add Zeke Sync**. With
`SLACK_BOT=off` the new Worker behaves the same way: it joins, invites
and reads nothing as the bot, and treats the bot's membership events
as a stranger's. The posts' pictures (`slack_icons`) only add a table an
older Worker never reads; its icon addresses answer 404 there, as they
do with `SLACK_BOT=off`. The bot's posts (`slack_bot_posts`) only add
columns (`slack_outbound.poster`, which an older Worker's inserts leave
`person`, `sent_username`, `slack_messages.posted_by`, null read as
`person`, `slack_inbox.dedupe_key`), one index, checks, and `bot` in the
failure check. With `SLACK_BOT=off` the new Worker chooses no bot:
people without an account are refused as before, an edit or a delete
of a bot post is refused before Zeke changes anything ("This message
was posted through Zeke Sync, which is off. Try again later.", a 403
`WorkspaceActionNotAllowed`), a failed bot edit or delete stays failed
as `bot` on Try again, and every queued
bot job fails as `bot` without calling Slack, so its author sees it and
can connect and Try again. An older Worker cannot run a bot job (no
account holds the bot's Slack user): it fails it as `account`; and it
applies Slack's events of bot posts as new messages from the app,
deduplicating only by `event_id`.

Otherwise, rolling the Worker back
([production-deploy.md](production-deploy.md), section 9) past a layer
stops that layer; what it stored waits, and a Worker with the layer
again picks it up. What each costs:

1. **Connecting.** The Slack routes answer 404 and Slack's events fail:
   Slack turns event subscriptions off after an hour of failures (turn
   them back on). Stored tokens stay encrypted; queued revocations wait.
2. **People.** The Members and Apps tabs stop changing; matches stay.
3. **Channels and links** (shipped together with layer 4: rolling back
   one rolls back both). Links stay saved but
   nothing syncs; the next channel read after coming back corrects what
   changed in Slack.
4. **Messages from Slack.** The older Worker answers Slack's message
   events without keeping them, and Slack does not send them again:
   messages written in Slack meanwhile never arrive live. Turn each link
   off and on again after coming back, which copies what was missed.
   Stored events still queued run when the layer is back.
5. **History.** Copies stop and resume where they stopped (the hourly
   sweep sends them again). A Worker from before it counts copied history
   as unread for someone who was behind when the channel was linked.
6. **Writing to Slack.** Jobs (`slack_outbound`) wait, unrun and
   unswept; Slack's events of posts made just before are applied as new
   messages, so a post whose answer was out can show twice. Messages
   written in synced channels meanwhile never reach Slack.
7. **Files.** File copies wait; messages of files alone from Slack are
   skipped again (the pickup brings them back after). A message from
   Slack the older Worker deletes leaves its copied files stored; the
   files sweep finds those only among messages deleted in the last seven
   days, at most 2,000 messages a run (that step can be removed seven days
   after the first deploy with files). While old and new Workers both run (a deploy, a rollback), a job
   is written only by the consumer that claimed it last: every step is
   fenced by the job's `claim_seq`, and by `attempts` for a Worker from
   before it, so one past its lease writes nothing.
8. **Read marks.** Marks stop; the older consumer drops their queue
   messages, and the hourly sweep sends promised ones again once the layer
   is back. `slack_accounts.read_marks_refused_at` stays set when the
   person connects again under the older (layer 6 or 7) Worker, whose
   finish does not know the column: their read marks stay "refused" until
   they connect again under a Worker with layer 8.

## 6. Messages' positions

A message's `position` is its place in the channel by time, fixed once
written (`packages/db/src/messagePositions.ts`): odd for Zeke's own rows,
even for Slack history copied at or before a link's boundary. Every
message has one. Pages by position (`positions=1`, `beforePosition`,
`afterPosition`), and the answers to a send, an edit, a delete and a
reaction with `positions=1`, are what the desktop app from 0.1.7 reads;
everything else (unread, mentions, threads, read marks, the desktop
0.1.6) stays by sequence, and its answers are what they were.

- **Deploy:** positions and the reads by position ship in one production
  deploy; release the desktop 0.1.7 after it is live.
- **Rolling back** below it needs the `position` column dropped first
  (a Worker from before positions writes rows without one, which the
  column refuses). The desktop 0.1.7 cannot load a channel from such a
  server (its pages carry no `latestPosition`); it keeps its cache and
  loads again once the server is back. A link's line (a `slack-linked`
  row) stays hidden there: it is a deleted row to a server from before it,
  as to every page by sequence.

## Scopes

The people's own tokens have user scopes; the bot's are below them.

| Scope                                | Why                                                                                              |
| ------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `channels:read`, `groups:read`       | List public and private channels and their members, hear channel events, read a channel's state. |
| `channels:history`, `groups:history` | Read messages: the history copy, new messages, a lost post's lookup.                             |
| `chat:write`                         | Post, edit and delete messages as the person who wrote them in Zeke.                             |
| `reactions:read`, `reactions:write`  | Bring reactions in, and send Zeke reactions out.                                                 |
| `files:read`, `files:write`          | Copy Slack files into Zeke, and upload Zeke files to Slack as their author.                      |
| `users:read`                         | Names and pictures of people, apps and people from other companies.                              |
| `users:read.email`                   | Match Slack people to Zeke members by email.                                                     |
| `team:read`                          | The Slack workspace's name, and the other company's name in a shared channel.                    |
| `channels:write`, `groups:write`     | Only read marks (`conversations.mark`). Optional, and broad: see below.                          |
| `groups:write.invites`               | Only adding the bot to a private linked channel (`conversations.invite`). Optional.              |

`channels:write` and `groups:write` are broad. Besides read marks they
also allow archiving and renaming channels and inviting or removing
people, and Slack has no narrower scope for read marks
([channels:write](https://docs.slack.dev/reference/scopes/channels.write),
[groups:write](https://docs.slack.dev/reference/scopes/groups.write)).
Zeke uses them only for `conversations.mark`. They are `user_optional`,
so each person can decline them at Slack's page and still connect, with
read marks off. The owner can drop them for everyone: set
`SLACK_READ_MARKS=off` and remove them from `user` and `user_optional` in
the app's settings, both at once. Deleting the lines alone, with the
switch on, may stop people from connecting: Slack's documents do not say
what asking for a scope missing from the app's settings does.

`groups:write.invites` allows `conversations.invite` and nothing else
([groups:write.invites](https://docs.slack.dev/reference/scopes/groups.write.invites)).
It is `user_optional` and asked for only with `SLACK_BOT=on`, whatever
`SLACK_READ_MARKS` says: a private linked channel's bot is invited only
with the token of the person who acts (the linker, the approver, or
whoever presses "Add Zeke Sync").

The bot's scopes, asked for (`scope=`) only when a workspace connects on
a server with `SLACK_BOT=on`:

| Scope                                              | Why                                                                           |
| -------------------------------------------------- | ----------------------------------------------------------------------------- |
| `chat:write`, `chat:write.customize`               | Post for people with no connected account, under their Zeke name and picture. |
| `files:write`                                      | Upload their files the same way.                                              |
| `channels:join`                                    | Join a linked public channel (it joins nothing else).                         |
| `channels:read`, `groups:read`                     | Its own membership of the linked channels.                                    |
| `channels:history`, `groups:history`, `files:read` | Read the linked channels it is in.                                            |
| `users:read`                                       | Read their authors (never `users:read.email`: the bot reads no email).        |

The events the app subscribes to, and the doubts about some of them, are
in [slack-app.md](slack-app.md#events).

### Personal DM sync

Each member turns Slack DM sync on for themselves with their own connected
Slack account; the Zeke Sync bot never joins, reads, or posts to DMs.
Workspace owners and admins control only the workspace switch
(`allow_dm_sync`); turning it off halts live DM inbound, on-demand
discovery, outbound DM writes, and DM read marks immediately.

- **Scopes:** DM read scopes (`im:read`, `mpim:read`, `im:history`,
  `mpim:history`) and optional DM read-mark scopes (`im:write`,
  `mpim:write`, omitted when `SLACK_READ_MARKS=off`) are requested only
  when a member opts in to DM sync. A `missing_scope` on a DM read mark
  sets `dm_read_marks_refused_at` independently of channel read marks.
- **Live events and outbound:** `message.im`, `message.mpim` and
  `im_created` are user events only. Unseen DMs are discovered on demand
  with an opted-in participant's token; transient discovery or storage
  failures answer `503` so Slack retries. Outbound writes in synced DMs
  require active DM sync and DM scopes; other members' messages stay
  quietly in Zeke (`onlyInZeke`).
