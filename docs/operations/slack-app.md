# The Slack app, Zeke Sync

Zeke Sync is the Slack app that keeps chosen Slack channels in step with a
Zeke workspace. It is not an AI agent: it has no bot user, never joins a
channel and never posts as itself. It acts only as the people who connect
their own Slack accounts, with their own permissions.

Each server has its own copy of the app: one for production, and one per
developer for their own tunnel. The app's settings live in
[`apps/server/slack/manifest.yaml`](../../apps/server/slack/manifest.yaml).

## Create the app

1. Decide the server's address, which Slack sends people and events to:
   `https://<your tunnel address>` for development (see
   [dev-tunnel.md](dev-tunnel.md)), or `https://work.zeke.so` for
   production.
2. Copy `apps/server/slack/manifest.yaml` and replace both
   `<your public address>` with that address. For a development copy, also
   change `name` to `Zeke Sync (dev)`, so the two are told apart in Slack.
3. At <https://api.slack.com/apps>, choose **Create New App → From a
   manifest**, pick the Slack workspace the app belongs to, and paste it.
   The app can be installed only in that workspace, since it is not
   distributed.
4. On the app's **Basic Information** page, under **App Credentials**, copy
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

`dev` is shared by everyone's `alchemy dev`, so two developers with their
own test apps each keep their own values: set them in an Infisical personal
override, or agree on one shared development app.

## Check the events address

Start the server at the address (`pnpm dev:tunnel` for development). Then,
on the app's **Event Subscriptions** page (or **App Manifest**, where
Slack asks you to), let Slack check the request URL: it sends a signed
`url_verification`, which the server answers. Until then Slack sends no
events.

## Connect a workspace

In the Zeke app, an owner or admin of the Zeke workspace opens
**Settings → Slack** (under the workspace's name) and presses
**Connect Slack**. The browser opens Slack, which asks them to approve the
scopes below; approving installs the app with their user token, and the
browser then opens Zeke again (or shows a code to paste) to finish. Their
own Slack account is connected in the same step. Use this button rather
than **Install to Workspace** in the app's settings: that one installs the
app too, but gives Zeke no token.

A Slack workspace that requires admin approval for apps asks a Slack admin
to approve Zeke Sync first.

## Scopes

Every scope is a user scope; there are no bot scopes.

| Scope                                | Why                                                                           |
| ------------------------------------ | ----------------------------------------------------------------------------- |
| `channels:read`, `groups:read`       | List public and private channels and their members, and hear channel events.  |
| `channels:history`, `groups:history` | Read messages: the history copy, and new messages as they come.               |
| `chat:write`                         | Post, edit and delete messages as the person who wrote them in Zeke.          |
| `reactions:read`, `reactions:write`  | Bring reactions in, and send Zeke reactions out.                              |
| `files:read`, `files:write`          | Bring files in, and send Zeke files out.                                      |
| `users:read`                         | Names and pictures of people, apps and people from other companies.           |
| `users:read.email`                   | Match Slack people to Zeke members by email.                                  |
| `team:read`                          | The Slack workspace's name, and the other company's name in a shared channel. |
| `channels:write`, `groups:write`     | Only for read marks (`conversations.mark`). Optional; see below.              |

`channels:write` and `groups:write` are broad: besides read marks, they
also allow archiving and renaming channels and inviting or removing
people, and Slack has no narrower scope for read marks
([channels:write](https://docs.slack.dev/reference/scopes/channels.write),
[groups:write](https://docs.slack.dev/reference/scopes/groups.write)).
Zeke uses them only to mark what people read. They are listed under
`user_optional`, so each person can leave them out when they approve
([optional scopes](https://docs.slack.dev/authentication/installing-with-oauth#optional-scopes)),
and an owner can delete both lines from the manifest altogether. Read
marks then stay off, and everything else works.

## Events

All are user events, sent for what the connected people can see:
`message.channels`, `message.groups`, `reaction_added`, `reaction_removed`,
`channel_rename`, `group_rename`, `channel_archive`, `channel_deleted`,
`channel_left`, `group_left`, `member_joined_channel`,
`member_left_channel`, `channel_shared`, `channel_unshared`,
`file_shared`, `file_change`, `file_deleted`, `user_change`, `team_join`,
`tokens_revoked` and `app_uninstalled`.

`tokens_revoked` and `app_uninstalled` are app events, which need no scope
([events API](https://docs.slack.dev/apis/events-api#app-events)). With no
bot, the user events are the only place to list them; Slack's documents
do not say whether it accepts them there. If Slack refuses the manifest
for them, delete those two lines: Zeke then learns of a revoked token at
its next call to Slack instead. `channel_id_changed` (a private channel
shared with another company gets a new id) is not listed yet, for the
same reason, until linking private channels needs it
([channel_id_changed](https://docs.slack.dev/reference/events/channel_id_changed)).

## Known risks

- An app with user scopes is uninstalled automatically when the person
  who installed it leaves the Slack workspace or becomes a guest there
  ([distribution](https://docs.slack.dev/app-management/distribution)).
  Zeke then hears `app_uninstalled`, shows Slack as disconnected, and an
  admin connects it again.
- Slack's rate limits count per app, per Slack workspace and per method,
  not per token, so more connected people add no capacity
  ([rate limits](https://docs.slack.dev/apis/web-api/rate-limits)).
- An internal app like this one is not under the 2025 limits on
  `conversations.history` and `conversations.replies` for commercially
  distributed apps
  ([the change](https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps),
  [clarified](https://docs.slack.dev/changelog/2025/06/03/rate-limits-clarity)).
  Distributing it outside its own workspace would change that.
- Slack disables an app's event subscriptions when most deliveries fail
  for an hour, and someone must turn them back on in the app's settings
  ([events API](https://docs.slack.dev/apis/events-api)).
