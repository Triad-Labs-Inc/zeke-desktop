# The Slack app, Zeke Sync

Zeke Sync is the Slack app that keeps chosen Slack channels in step with a
Zeke workspace. It is not an AI agent: it has no bot user, never joins a
channel and never posts as itself. It acts only as the people who connect
their own Slack accounts, with their own permissions.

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
hears Slack's events (so far `tokens_revoked` and `app_uninstalled`).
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

## Scopes

Every scope is a user scope; there are no bot scopes. Why each one is
there, and how to drop the two broad, optional scopes of read marks
(`channels:write`, `groups:write`) with `SLACK_READ_MARKS=off`, is the
[Scopes section of slack-bridge.md](slack-bridge.md#scopes).

## Events

All are user events, sent for what the connected people can see, and the
list is exactly `slackUserEvents` in `apps/server/src/slack/slackRoutes.ts`
(a test holds the settings file to it). Each event's page is
`https://docs.slack.dev/reference/events/<name>`.

| Event                                          | Scope it needs                   | Why Zeke subscribes                                                                                          |
| ---------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `message.channels`                             | `channels:history`               | Messages, edits, deletes and files of linked public channels, and the archive and conversion messages below. |
| `message.groups`                               | `groups:history`                 | The same for private channels.                                                                               |
| `reaction_added`, `reaction_removed`           | `reactions:read`                 | Reactions of linked channels.                                                                                |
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
| `tokens_revoked`, `app_uninstalled`            | none                             | A connection that ended in Slack.                                                                            |

`file_deleted` and `file_unshared` name no channel, and Slack does not
document whether it also sends `message_changed` then, so Zeke listens
to both.

`tokens_revoked` and `app_uninstalled` are app events, which need no scope
([events API](https://docs.slack.dev/apis/events-api#app-events)). With no
bot, the user events are the only place to list them; Slack's documents
do not say whether it accepts them there. If Slack refuses the manifest
for them, delete those two lines: Zeke then learns of a revoked token at
its next call to Slack instead. `channel_id_changed` and `channel_archive`
need no scope either, and the same doubt applies: if Slack refuses
`channel_id_changed` there, delete its line, and the next read of the
channels finds the new id (the link then needs turning on again); if it
refuses `channel_archive`, delete its line, and the `channel_archive`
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
