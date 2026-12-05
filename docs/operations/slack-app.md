# The Slack app, Zeke Sync

Zeke Sync is the Slack app that keeps chosen Slack channels in step with a
Zeke workspace. It is not an AI agent. People who connect their own Slack
accounts read and write as themselves, with their own permissions. Its
bot user, also called Zeke Sync, posts for people who have not connected
Slack, under their Zeke name and picture with Slack's App label, never
as itself, and joins only linked channels; only with `SLACK_BOT=on`
([The Zeke Sync bot](#the-zeke-sync-bot)).

Each server has its own copy of the app: one for production, and one per
developer for their own tunnel. The app's settings live in
[`apps/server/slack/manifest.yaml`](../../apps/server/slack/manifest.yaml).

Do the steps in this order: the server needs the app's secrets before
Slack checks its events address, or `/api/slack/events` answers 404 and
Slack refuses the address.

## Create the app

1. Decide the server's address, which Slack sends people and events to:
   `https://<your tunnel address>` for development (see
   [dev-tunnel.md](dev-tunnel.md)), or `https://work.zeke.so` for
   production.
2. At <https://api.slack.com/apps>, choose **Create New App → From a
   manifest**, pick the Slack workspace the app belongs to, and paste
   `apps/server/slack/manifest.yaml` as it is. Then, in Slack's editor,
   replace both `<your public address>` with that address (never in the
   repository's file). For a development copy, also change `name` there to
   `Zeke Sync (dev)`, so the two are told apart in Slack. A development
   copy stays internal: it can be installed only in that workspace.
   The production copy serves other teams' Slack workspaces, so on its
   **Manage Distribution** page choose **Activate Public Distribution**
   (unlisted, not in the Slack Marketplace: see the slow tier under
   Known risks).
3. On the app's **Basic Information** page, under **App Credentials**, copy
   the **Client ID**, the **Client Secret** and the **Signing Secret**.

## Give the server its secrets

Add four secrets to the Infisical project `zeke-desktop`, environment `dev`
for development or `prod` for production:

| Secret                       | Value                                                                       |
| ---------------------------- | --------------------------------------------------------------------------- |
| `SLACK_CLIENT_ID`            | the app's Client ID                                                         |
| `SLACK_CLIENT_SECRET`        | the app's Client Secret                                                     |
| `SLACK_SIGNING_SECRET`       | the app's Signing Secret                                                    |
| `SLACK_TOKEN_ENCRYPTION_KEY` | 32 random bytes in base64 (or 64 hex characters): `openssl rand -base64 32` |

The server encrypts every Slack token with the encryption key before it
stores it. Keep that key once tokens are stored: with another key, every
stored token fails to read, and everyone has to connect Slack again.

Set all four, or none. Without them the server runs as before and its
Slack page says Slack is not set up on this server. With only some of
them, or an encryption key that is not 32 bytes, the server refuses to
start, with a message that names the problem and never the value.

A fifth setting, `SLACK_READ_MARKS`, is optional and no secret: `off`
stops asking for the scopes of read marks and stops every read mark (see
[Scopes](#scopes)). Unset, or `on`, asks for them. The server reads it as
it reads `ZEKE_PUBLIC_URL`, from Alchemy's settings: a value in the shell
that runs `alchemy dev` or a deploy counts as much as Infisical's, so a
stray `SLACK_READ_MARKS` in that shell flips it. Any value other than `on`
or `off` stops the server from starting, with a message that says so.

A sixth, `SLACK_BOT`, is optional and no secret either, read the same way:
`off` unless `on`. Keep it `off` until both Slack apps have the settings
file with the bot ([the owner's steps](#owners-steps)). `on` asks for the
bot's scopes when a workspace connects and asks everyone for
`groups:write.invites`. Any other value stops the server from starting.

### Two developers and one Infisical `dev`

`dev` is shared by everyone's `alchemy dev`, and so are its four Slack
values: the Stack reads Infisical as its machine identity, which sees the
shared values only. So everyone on one `dev` shares one test Slack app,
and its encryption key.

That should work for connecting, though it has not been tried with a
real Slack app yet: each developer adds their own address's
`<your tunnel address>/api/slack/oauth/callback` to the app's **Redirect
URLs** (Slack keeps a list, and the server always sends its own), and
each local server keeps its own connections in its own Postgres. Events
do not: the app has one request URL, so only the server at that address
hears Slack's events. Two developers on one test app with the bot is
untried too: the bot belongs to the app's installation in the Slack
workspace, so both servers would hold the same bot token, and one's
disconnect revokes it for the other.
Whoever needs events points the request URL at their own address, and
Slack checks it again.

A second developer with a test Slack app of their own is not supported
yet: it needs Slack values of its own in Infisical, and `dev` has one set.

## Check the events address

Start the server at the address (`pnpm dev:tunnel` for development); if it
was already running when you added the secrets, stop it and start it
again, since it reads them at start-up. Then, on the app's **Event
Subscriptions** page (or **App Manifest**, where Slack asks you to), let
Slack check the request URL: it sends a signed `url_verification`, which
the server answers. Until then Slack sends no events.

## Connect a workspace

In Zeke (the desktop app), an owner or admin of the Zeke workspace opens
**Settings → Slack** (under the workspace's name) and presses
**Connect Slack**. The browser opens Slack, which asks them to approve the
scopes below; approving installs the app with their user token, and the
browser then opens Zeke again (or shows a code to paste) to finish. The
page names the Zeke workspace the code connects; the code works only for
the person who started, and is never to be shared. Their own Slack
account is connected in the same step. Use this button rather
than **Install to Workspace** in the app's settings: that one installs the
app too, but gives Zeke no token.

A Slack workspace that requires admin approval for apps asks a Slack admin
to approve Zeke Sync first.

## The Zeke Sync bot

The settings file gives the app a bot user (`features.bot_user`, display
name Zeke Sync), its scopes (`oauth_config.scopes.bot`) and its events
(`bot_events`), with token rotation off: Slack cannot turn rotation off
again once it is on, and the server refuses an expiring token
([token rotation](https://docs.slack.dev/authentication/using-token-rotation)).

- **App icon.** A person with no picture will show the app's icon. Set
  it on the app's **Basic Information** page, under **Display
  Information**, in both apps.
- **Approve.** With `SLACK_BOT=on`, a workspace connection asks for the
  bot too (`scope=`). A workspace connected before that has no bot; the
  Zeke Sync card in Settings › Slack (desktop 0.1.8, shown to owners and
  admins only while the server has `SLACK_BOT=on`) has **Approve Zeke
  Sync in Slack**, which connects the workspace again to the same Slack
  workspace (the `team=` hint), asking for the bot. A Slack workspace
  that requires admin approval for apps asks a Slack admin to approve
  it. Whether approving again hands back the same bot token is untried
  with a real Slack. Slack revoking the bot's token leaves the workspace
  connected.
- **In the linked channels.** Once approved, the bot joins each linked
  public channel itself (`conversations.join`, the bot scope
  `channels:join`), when the channel is linked or linked again, after
  Approve, and from the hourly sweep. It cannot join a private channel:
  the person who acts (who links it, who presses Approve, or who presses
  **Add Zeke Sync**) invites it with their own Slack account, if they are
  in the channel and granted `groups:write.invites` (or read marks'
  `groups:write`). Nobody else's account is ever used. When nobody can,
  the Channels tab says to add it by hand: someone in the channel runs
  `/invite @Zeke Sync` in Slack. Approve's pass waits for the channels
  read the connection starts (8 seconds): on a large workspace that read
  may not finish, and private channels not read yet fall to add-by-hand
  until the next read. Someone who takes the bot out in Slack keeps it
  out: nothing puts it back by itself, not the sweep, a link again or
  Approve again, only an owner's or admin's **Add Zeke Sync**. Unlinking
  leaves the bot in the Slack channel. Untried with a real Slack: the
  join's `already_in_channel` warning, an invite by a person with
  `groups:write.invites` alone (and its `already_in_channel`), whether the
  bot hears its own join and removal (`member_joined_channel`,
  `member_left_channel`, `channel_left`), `users.conversations` with the
  bot's token, joins in shared (Slack Connect) channels, and whether
  revoking only the bot's token takes the bot out of the channels while
  the app stays installed: if so, people's `member_left_channel` events
  for the bot could be handled before `tokens_revoked` and count as a
  person's removal, which lasts across approvals.
- **Posting.** In a linked channel the bot is in (or a public one nobody
  took it out of), someone with no connected Slack account posts through
  the bot: the message shows in Slack under their Zeke name and picture
  (`chat:write.customize`), with the App label. Their reactions stay in
  Zeke. A bot post is edited and deleted by the bot, even once its author
  connects; someone who posted as themselves and disconnected is asked to
  connect again to change it. Who posts is decided when the message is
  written and kept (retrying a post that never reached Slack re-evaluates who
  posts, whereas retrying one that may have gone keeps its original poster; see
  [07_slack-bridge.md](../internals/07_slack-bridge.md) and
  `packages/db/src/slack/slackOutbound.ts`). Untried with a real Slack: the event shape of a
  bot post with a name and a picture, whether `chat.update` keeps them,
  whether a person's own post through our app carries our `app_id`,
  `conversations.join` after a bot post's `not_in_channel`, and which
  duplicate shape Slack sends; and two people with the same Zeke name
  posting the same text in one thread at once can have their echoes
  swapped, only when both posts' answers were lost (cosmetic). A bot
  post's `@channel` and `@here` are written `＠channel` and `＠here`,
  never a broadcast.
- **In the desktop app (0.1.8).** Someone with no connected Slack
  account gets the usual message box in a linked channel the bot may
  post in, with "You post as Zeke Sync until you connect your Slack ·
  Connect" under it; their reactions say "Your reactions stay in Zeke
  until you connect your Slack". Elsewhere the box stays locked, as
  before. The Channels tab says where the bot stands in each linked
  channel, the step to do by hand ("Add @Zeke Sync to #name in Slack
  (/invite @Zeke Sync)"), and offers **Add Zeke Sync** where the server
  does; the link dialog says "Zeke will try to add Zeke Sync to #name
  in Slack." while the bot is approved (for a private channel, only when
  the linker's own account can invite it; otherwise the step by hand).
  Once approved, the card offers **Approve again**, needed only by a
  workspace approved before the bot's current permissions. A refused
  edit or delete of a bot post while the bot is off, or of a post made
  as its author whose account is gone, shows the server's sentence. The
  app reads all of it from optional keys a server sends only with
  `SLACK_BOT=on`, and reads the channel list again when the bot
  changes, so with it off, or against a server from before the bot,
  0.1.8 shows nothing of the bot. A desktop before 0.1.8 keeps the box
  locked for people without an account (they can read, and see others'
  bot posts), shows no Approve, and shows a bot post's off refusal as
  its own "You can no longer edit (or delete) this message." Release
  0.1.8 only once the bot's server changes are deployed; released
  before, it is safe but shows nothing new. Untried: Desktop 0.1.8's Zeke
  Sync screens have run only in jsdom and with the fake server: Approve
  against a real Slack and server (the browser, Slack's admin approval,
  and the app link back while the workspace is already connected), Add
  Zeke Sync against a real server, and an installed 0.1.7 updating to it.
- **Reading.** In a linked channel it is in, the bot reads for Zeke before
  anyone's own token (`channels:history`, `groups:history`, `files:read`,
  `users:read`): the link's boundary, the history copy, a message a live
  event needs and its author, the look for a lost post, and a download of
  a file left in Slack (as one of its four readers). It never has
  `users:read.email`, so it reads no email. A workspace approved before
  the bot had `users:read` must press **Approve Zeke Sync in Slack**
  again for the bot to read authors. A missing scope keeps it off that
  read for an hour. A message whose author nobody can read is kept under
  "Slack user" until a later read names them (an hourly ask, or the next
  read of Slack's people). Its
  `message.channels` and `message.groups` deliveries are worked like a
  person's and stored once, so a private linked channel nobody connected
  is in keeps syncing while the bot is in it. It never reads a channel
  that is not linked, and who sees a private channel in Zeke still goes by
  people's own memberships. Untried with a real Slack:
  `conversations.history` and `conversations.replies` with the bot's token
  (their tier and limit for the app, and whether its calls share a
  person's limit of the method), which answer a bot not in the channel
  gets (`not_in_channel` or `channel_not_found`; both count as not in),
  whether a refused call counts toward the limit (if it does, the fallback
  right after it waits for the pause), and `files.info` and a file
  download with the bot's token, and `users.info` and `bots.info` with it.
  Any `channel_not_found` notes the bot out, a passing one or one of a
  channel id change included; in a private channel that means no bot posts
  until someone adds it again. Decided: if the last connected person
  leaves a private channel the bot is in, the bot keeps syncing it to the
  private Zeke channel's members, as it does while another connected
  person stays.
- With `SLACK_BOT=off` the server works as before the bot, with
  either settings file: no `scope=`, nothing in the app promises the bot,
  nothing joins, invites, reads or posts as the bot, and people without
  an account are refused as before. Bot posts waiting when it is turned
  off fail as "Zeke Sync can't post here now" and their authors can
  connect and press Try again. An edit or a delete of a message posted
  through the bot is refused while it is off ("This message was posted
  through Zeke Sync, which is off. Try again later."), before Zeke
  changes anything: only the bot may change it in Slack.
  One difference is deliberate, and applies whatever the switch says: a
  grant whose person's token carries `refresh_token` or `expires_in`
  (token rotation on) is refused and its tokens queued for revoking. It
  is safe: the settings file keeps token rotation off, so Slack sends
  neither, and the refusal guards against rotation being turned on, which
  Slack cannot undo.

### Owner's steps

In this order; each state between these steps is safe:

1. Merge and deploy the server with `SLACK_BOT=off` and the old settings
   file. Nothing changes for anyone.
2. Release desktop 0.1.8, which has **Approve Zeke Sync in Slack**. With
   `SLACK_BOT=off` it shows no Approve and no bot features; sending works
   as today.
3. Set the app icon in both Slack apps (dev and production).
4. Paste the new settings file into both apps (replace the addresses;
   keep the dev copy's name). Let Slack check the events address again.
   Do not press **Reinstall** when Slack offers it: as far as the code
   and Slack's docs show (untried), an install made from the app's
   settings keeps its tokens in Slack and gives Zeke none, so it adds
   nothing; the bot reaches Zeke only through Approve.
   `app_uninstalled` and `tokens_revoked` keep arriving, since they stay
   in `user_events` too.
5. Set `SLACK_BOT=on` in Infisical `dev` and `prod`, and redeploy.
6. In each Zeke workspace, an owner or admin presses **Approve Zeke Sync
   in Slack** (a Slack admin approves where Slack requires it).

The bot's scopes include `users:read`, and the new settings file pasted
at step 4 already asks for it, so the one Approve at step 6 covers
everything. Only a workspace approved before `users:read` was added
would need to press Approve again; in production none is, since the
owner approves only after the release.

Rollback: set `SLACK_BOT=off`, wait a connection attempt's lifetime (ten
minutes) plus one hourly sweep by the new Worker, then roll back. A Worker
from before the bot cannot revoke queued bot tokens (it reads them as
unreadable and retries them); they are revoked once the new Worker is
deployed again, within seven days of their queueing. A disconnect or an
uninstall by the older Worker leaves the bot's token unqueued; the new
Worker, deployed again, queues it at the next sweep, or at the next
connection of that workspace. With `SLACK_BOT=off` the bot reads
nothing, but it stays in its Slack channels and Slack may keep
delivering their messages through it: the Worker skips a delivery
through the bot alone of a private linked channel nobody connected is
in, its edits and deletes included, as before the bot (a Worker from
before that skip writes it); one that names a person is written as
before. In a narrow case, a message of someone who just joined,
delivered through the bot alone, is skipped before Zeke has read their
membership. Reactions are not part of that skip: the bot has no reaction
events.

## Auto-sync new channels

Zeke links new Slack channels by itself, on by default once a workspace
is connected; an owner or admin turns it off in Settings › Slack. What
counts as new, and what it does, is the header of
`packages/db/src/slack/slackAutoSync.ts`. It works with the settings file as it
was before it: new channels are then found by the next read of the
channels (once a day, at Refresh, or when an event makes a read due),
and a channel the person who connected Slack joins comes through
`member_joined_channel`, already subscribed. The settings file adds
`channel_created`, so a new public channel syncs at once.

### Owner's steps

1. Deploy the server. Its migration (`slack_auto_sync`) turns auto-sync
   on for every connected workspace from the deploy's time: no channel
   created before it is synced.
2. Paste the new settings file into both Slack apps (replace the
   addresses; keep the dev copy's name): `channel_created` is added to
   `user_events`, and the long description says new channels sync. Let
   Slack check the events address again.
3. Nobody connects again, and do not press **Reinstall**:
   `channel_created` needs `channels:read`, which every connected person
   already granted. Slack asks people to install again only for an event
   whose scope the install lacks (untried with a real Slack: if Slack
   asks all the same, nothing breaks; until people connect again the
   event does not arrive and the daily read finds new channels).

Turning it off keeps every link it made. An owner or admin can remove a
channel it made (Undo) until someone writes in it from Zeke; that Slack
channel is then never synced by itself again. A channel shared with
another company (Slack Connect) is never synced by itself: link it by
hand on the Channels tab.

A channel whose name is taken in Zeke, or whose Slack name Zeke can make
no channel name of, waits in Settings › Slack for an owner or admin.
A held private channel is shown, and decided, only to an owner or admin
who is in it in Slack (through their own connected account): when no
owner or admin is, nobody can decide it, and the list only says how many
such channels wait ("1 held private channel you aren't in"). Someone in
it in Slack becomes an owner or admin, or an owner or admin who is in it
connects their own account, and it shows to them. A private channel
auto-sync made follows who is in it in Slack: someone whose own
connected account leaves it in Slack leaves it in Zeke, when Zeke hears
the leave. A leave Zeke never hears (nobody connected, and no Zeke Sync
bot, left in the channel to deliver it) removes nobody: take them out of
the Zeke channel by hand.

## Importing custom emoji

An owner or admin can import the connected Slack workspace's custom emoji
into Zeke's own (Settings › Emoji › Import from Slack, issue #99). It is a
one-time import: pressing it again later adds only what is new; Zeke does
not follow Slack's changes. It reads `emoji.list`, which needs the user
scope `emoji:read`. The settings file adds it as an optional scope
(`user` and `user_optional`), and the server asks for it only when the
importing person connects their own Slack account for the import
(`emoji: true` on the connect request, `slackEmojiScopes` in
`apps/server/src/slack/slackOAuth.ts`): every other connection asks for
exactly what it asked before.

### Owner's steps

1. Deploy the server. Its migration (`custom_emoji`) adds the emoji
   tables; nothing else changes until someone adds an emoji.
2. Paste the new settings file into both Slack apps (replace the
   addresses; keep the dev copy's name): `emoji:read` is added under
   `user` and `user_optional`. Do not press **Reinstall**.
3. Nobody connects again. Only the owner or admin who imports does, once:
   the first time they press Import, Zeke answers that Slack has not let
   it read the emoji yet (`SlackEmojiScopeMissing`), and the window
   offers to connect their own Slack account once more and allow it. If
   the Slack workspace needs an admin to approve apps, that connection
   waits for the approval, as any other.
4. Until step 2 is done, the import keeps answering that refusal: asking
   Slack for a scope missing from the app's settings may fail on Slack's
   page, and that breaks only this one connection, never anyone else's
   (which never asks for it). Nothing crashes, and adding emoji by hand
   works throughout.

The images are fetched only from Slack's emoji host
(`emoji.slack-edge.com`, `isSlackEmojiAddress` in `slackApi.ts`), with no
token. An emoji Slack serves from anywhere else is left out as
unsupported (untried with a real Slack: an Enterprise Grid or GovSlack
host would need adding there).

## Syncing personal direct messages

Each member may optionally turn on Slack DM sync for themselves using
their own connected Slack account (never the Zeke Sync bot, issue #98).
Owners and admins control whether members in the workspace may use it
(`allow_dm_sync`, on by default), but can never turn DM sync on for
anyone else or read anyone else's DMs.

The settings file adds six optional user scopes under `user` and
`user_optional`:

- `im:read`, `mpim:read`, `im:history`, `mpim:history`: discover and read
  a person's 1:1 and group DMs (`slackDmReadScopes` in
  `packages/shared/src/slackDms.ts`).
- `im:write`, `mpim:write`: optional read marks on synced DMs
  (`conversations.mark`, `slackDmWriteScopes`), asked for beside the DM
  read scopes only when `SLACK_READ_MARKS` is not `off`.

The server requests these scopes only when a person opts into DM sync
(`dms: true` on `POST .../slack/connect` with `purpose: "own"`) or
reconnects after granting them: nobody else reconnects, and workspace
connections never request them.

## Scopes

The people's tokens have user scopes, and the bot has its own. Why each
one is there, how to drop the two broad, optional scopes of read marks
(`channels:write`, `groups:write`) with `SLACK_READ_MARKS=off`, and why
`groups:write.invites` is optional, is the
[Setup](slack-bridge.md#1-setup) and
[OAuth scopes](slack-bridge.md#5-oauth-scopes) sections of `slack-bridge.md`.

## Events

The user events are sent for what the connected people can see, and the
list is exactly `slackUserEvents` in `apps/server/src/slack/slackRoutes.ts`;
the bot events, for the channels the bot is in and the app itself, are
exactly `slackBotEvents` in `apps/server/src/slack/slackOAuth.ts` (a test
holds the settings file to both). Each event's page is
`https://docs.slack.dev/reference/events/<name>`.

| Event                                          | Scope it needs                   | Why Zeke subscribes                                                                                          |
| ---------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `message.channels`                             | `channels:history`               | Messages, edits, deletes and files of linked public channels, and the archive and conversion messages below. |
| `message.groups`                               | `groups:history`                 | The same for private channels.                                                                               |
| `message.im`                                   | `im:history`                     | Messages, edits, deletes and files of synced one-to-one direct messages (only for members who opted in).     |
| `message.mpim`                                 | `mpim:history`                   | The same for synced group direct messages.                                                                   |
| `im_created`                                   | `im:read`                        | Discovers and links a newly opened Slack direct message for an opted-in member immediately.                  |
| `reaction_added`, `reaction_removed`           | `reactions:read`                 | Reactions of linked channels and synced direct messages.                                                     |
| `channel_rename`                               | `channels:read`                  | A public channel's new name.                                                                                 |
| `group_rename`                                 | `groups:read`                    | A private channel's new name; also says a channel held as public became private.                             |
| `channel_archive`                              | none                             | A public channel archived.                                                                                   |
| `channel_deleted`                              | `channels:read`                  | A public channel deleted.                                                                                    |
| `group_deleted`                                | `groups:read`                    | A private channel deleted.                                                                                   |
| `channel_left`, `group_left`                   | `channels:read`, `groups:read`   | The connected person left a channel; Slack sends it to that person alone.                                    |
| `member_joined_channel`, `member_left_channel` | `channels:read`, `groups:read`   | Who is in a linked channel.                                                                                  |
| `channel_shared`, `channel_unshared`           | `channels:read` or `groups:read` | A channel shared with, or unshared from, another company.                                                    |
| `channel_id_changed`                           | none                             | A private channel shared with another company gets a new id.                                                 |
| `file_deleted`, `file_unshared`                | `files:read`                     | A file deleted in Slack, or no longer shared in a synced channel, leaves the Zeke messages that show it.     |
| `user_change`, `team_join`                     | `users:read`                     | A Slack person's name, picture or email, for matching people.                                                |
| `channel_created`                              | `channels:read`                  | Auto-sync: a new public channel is asked about (`conversations.info`) and synced at once.                    |
| `tokens_revoked`, `app_uninstalled`            | none                             | A connection that ended in Slack; also bot events, for a workspace with no bot.                              |

The bot events:

| Event                                          | Scope it needs                       | Why Zeke subscribes                                                              |
| ---------------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------- |
| `member_joined_channel`, `member_left_channel` | `channels:read`, `groups:read`       | Whether the bot is in a linked channel.                                          |
| `channel_left`, `group_left`                   | `channels:read`, `groups:read`       | The bot left or was removed from a channel.                                      |
| `message.channels`, `message.groups`           | `channels:history`, `groups:history` | Messages of linked channels the bot is in, worked like a person's; stored once.  |
| `tokens_revoked`, `app_uninstalled`            | none                                 | A connection that ended in Slack: a person's token, the bot's, or the whole app. |

`file_deleted` and `file_unshared` name no channel, and Slack does not
document whether it also sends `message_changed` then, so Zeke listens
to both.

`tokens_revoked` and `app_uninstalled` are app events, which need no scope
([events API](https://docs.slack.dev/apis/events-api#app-events)). They
are listed both as user events and as bot events: Slack sends bot events
only to an install with the bot, so a workspace not approved yet hears
them as user events. One event may then arrive twice; the second changes
nothing (a test holds it). A message event seen through a person's
subscription and the bot's is stored once (by its channel, subtype and
Slack's times, not its event id); which shape Slack sends is untried
(Slack's events page says one delivery per event, naming one
installation, so the route never decides by `authorizations`).
`channel_id_changed` and `channel_archive` need no scope, and Slack's
documents do not say whether it accepts them as user events: if Slack
refuses `channel_id_changed` there, delete its line, and the next read of
the channels finds the new id (the link then needs turning on again); if
it refuses `channel_archive`, delete its line, and the `channel_archive`
message that `message.channels` delivers still tells Zeke.
`group_deleted` ([group_deleted](https://docs.slack.dev/reference/events/group_deleted))
is a user event of `groups:read`; if Slack refuses it in the settings
file all the same, delete its line. What is lost: a deleted private
channel is then noticed only at the next read of the channels (at most a
day later, or at Refresh), which marks it gone, so its link says Zeke
can't read it rather than that it was deleted. Every `group_*` event also
tells Zeke that a channel it holds as public became private, so without
`group_deleted` one more such sign is gone; the read still finds it.

Not subscribed, on purpose:

- `channel_unarchive`, `group_archive` and `group_unarchive`: Slack
  documents these events for its old RTM API only, so the settings file
  cannot list them. Zeke reads the `message` events of those subtypes,
  which `message.channels` and `message.groups` deliver, and reads the
  events too should Slack ever send them. Slack's pages of those three
  message subtypes also list RTM only (the `channel_archive` subtype's
  lists the Events API), so whether they arrive is for a real Slack to
  show; if they do not, the next read of the channels (at most a day
  later, or Refresh) finds the channel's state.
- `channel_convert_to_private` and `channel_convert_to_public` are not
  events at all: they are `message` subtypes, which the same two
  subscriptions deliver
  ([channel_convert_to_private](https://docs.slack.dev/reference/events/message/channel_convert_to_private)).
- `file_shared` and `file_change`: a linked channel's files come in the
  `message` events (a share's files, an edit's), and these events carry
  only a file's id, for every file the person can see. Nothing reads
  them, so they would only add requests. (`file_deleted` and
  `file_unshared` are subscribed: see the table.)

## Known risks

- An app with user scopes is uninstalled automatically when the person
  who installed it leaves the Slack workspace or becomes a guest there
  ([distribution](https://docs.slack.dev/app-management/distribution)).
  Zeke then hears `app_uninstalled`, shows Slack as disconnected, and an
  admin connects it again.
- Slack's rate limits count per app, per Slack workspace and per method,
  not per token, so more connected people add no capacity
  ([rate limits](https://docs.slack.dev/apis/web-api/rate-limits)).
- A development copy (internal, one Slack workspace) keeps Tier 3 for
  `conversations.history` and `conversations.replies`. The production
  copy, distributed outside the Slack Marketplace, is on Slack's slow tier
  for them: one call a minute, 15 messages a call
  ([the change](https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps),
  [clarified](https://docs.slack.dev/changelog/2025/06/03/rate-limits-clarity)).
  The owner decided on no Marketplace listing for now; a listing would
  remove the limit. [slack-bridge.md](slack-bridge.md) says what it slows.
- Slack disables an app's event subscriptions when most deliveries fail
  for an hour, and someone must turn them back on in the app's settings
  ([events API](https://docs.slack.dev/apis/events-api)).
