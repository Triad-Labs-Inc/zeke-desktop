# Running the Slack bridge

Operator runbook for **Zeke Sync** (the two-way Slack bridge): setup, queues and sweeps, failure diagnosis, rollback, and OAuth scopes.

- Creating and configuring the Slack app manifest: [slack-app.md](slack-app.md)
- Local development tunnel: [dev-tunnel.md](dev-tunnel.md)
- Architecture, privacy boundaries, and sync invariants: [07_slack-bridge.md](../internals/07_slack-bridge.md)

## 1. Setup

1. **Create or update the Slack app** from [`apps/server/slack/manifest.yaml`](../../apps/server/slack/manifest.yaml) ([slack-app.md](slack-app.md)), replacing both `<your public address>` placeholders in Slack's UI with `https://<tunnel>` (dev) or `https://work.zeke.so` (prod). For production, enable **Manage Distribution → Activate Public Distribution** (unlisted).
2. **Set Infisical secrets** (`zeke-desktop` project, `dev` or `prod`):
   - `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET` (from the app's **Basic Information** page).
   - `SLACK_TOKEN_ENCRYPTION_KEY` (32 random bytes: `openssl rand -base64 32`).
   - All four or none: partial configuration or a wrong key length stops server startup. **Never rotate `SLACK_TOKEN_ENCRYPTION_KEY` casually** — existing encrypted tokens become unreadable and every member must reconnect.
3. **Optional feature flags** (non-secret, set in Infisical):
   - `SLACK_READ_MARKS`: unset or `on` requests optional read-mark scopes and syncs read marks; `off` disables both. If turning `off`, also remove `channels:write` and `groups:write` from `user` and `user_optional` in the Slack app settings at the same time.
   - `SLACK_BOT`: `off` unless `on`. Keep `off` until the Slack app manifest includes the bot configuration ([slack-app.md](slack-app.md#the-zeke-sync-bot)). Any value other than `on`/`off` stops startup.
4. **Deploy / run the server** and verify Slack Event Subscriptions (`url_verification` at `/api/slack/events`). Restart the server after changing secrets.
5. **Connect in the desktop app:** an owner or admin opens **Settings › Slack** and clicks **Connect Slack**.

## 2. Queues, rate limits, and sweeps

The Alchemy Stack creates two Cloudflare Queues and an hourly Cron Trigger:

- **`zeke-desktop-slack-live`** (concurrency 1): Slack inbound events (`slack_inbox`), outbound writes to Slack (`slack_outbound`), read marks (`slack_read_marks`), and author rewrites on person-match changes. Retries back off up to an hour (max 12 tries / 1 day for missing boundaries).
- **`zeke-desktop-slack-history`** (concurrency 5): 180-day history copies (`slack_history_copies`), inbound file copies (`slack_files`), and outbound file uploads to Slack. Never blocks live messages.
- **Shared rate-limit pauses (`slack_pauses`):** Slack enforces limits per app, workspace, and method regardless of token. A `Retry-After` pauses that method for everyone. If a live read hits a pause (`slack_live_reads_waiting`), history steps yield for a minute so live messages stay responsive.
- **Non-Marketplace rate tier:** unlisted public Slack apps are capped at 15 messages/minute on `conversations.history` and `conversations.replies`. History backfills on busy channels take time by design without failing.
- **Hourly Cron sweep:** re-enqueues lost queue messages older than 10 minutes (inbox, outbound, history, files, read marks, author rewrites), prunes finished rows older than 3 days, retries token revocations (`slack_tokens_to_revoke`, up to 7 days) and missing link boundaries, advances daily people/channel/auto-sync refreshes, and retries public bot joins when `SLACK_BOT=on`.

## 3. Diagnosing failure states

Logs contain fixed sentences only — never tokens, codes, names, emails, message text, or IDs.

### Quick SQL checks

```sql
-- Queue backlogs (stuck 'queued' rows mean the queue consumer isn't running)
select state, count(*) from slack_inbox group by state;
select state, count(*) from slack_outbound group by state;
select failure, count(*) from slack_outbound where state = 'failed' group by failure;

-- Active Slack rate-limit pauses
select method, paused_until from slack_pauses;

-- In-flight history copies and held events (holds stay under 1,000/workspace)
select state, waiting, walk_ts, walk_done, copied_count, moved_at
  from slack_history_copies where state <> 'done';
select kind, count(*) from slack_history_holds group by kind;

-- File copy state and overdue promised read marks
select state, reason, count(*) from slack_files group by state, reason;
select count(*) from slack_read_marks where due_at < now() - interval '10 minutes';

-- Auto-sync state ('removing' rows finish on the next sweep once file bytes clear)
select state, count(*) from slack_auto_syncs group by state;
```

### Common symptoms and fixes

- **"Slack disconnected your account."** Token was revoked in Slack; the user clicks **Connect** again under **Settings › Slack › Your Slack account**.
- **"Zeke can no longer read this connection. Connect again."** `SLACK_TOKEN_ENCRYPTION_KEY` changed since that token was encrypted. Affected tokens move to `slack_tokens_to_revoke` and users must reconnect.
- **Workspace shows disconnected by Slack.** Zeke Sync was uninstalled in Slack (also happens automatically if the installer leaves Slack or becomes a guest) or the last connected token was revoked. An owner/admin reconnects.
- **Callback errors:** `"Slack was not connected"` means cancelled, mismatched redirect URL (`<address>/api/slack/oauth/callback`), or an Enterprise Grid org-wide install (unsupported). `"This link has expired or was already used"` means older than 10 minutes or reused; restart from the app.
- **Slack says the request URL did not answer:** verify the Worker is live, `SLACK_SIGNING_SECRET` matches the Slack app (wrong secret returns `401`), and clocks are within 5 minutes. If Slack disabled Event Subscriptions after an hour of failures, re-enable them in Slack's app settings.
- **Linked channel "Needs attention":**
  - _Nobody who connected their Slack is in it_ / _Zeke can't read it in Slack_: have a connected member join the channel in Slack (or add the bot when `SLACK_BOT=on`), then run **Refresh from Slack**.
  - _Archived_ / _Deleted_: unarchive in Slack or turn the link off.
  - _Became private in Slack_: link it to a private Zeke channel instead.
  - _Could not read this channel yet_: boundary read failed; the hourly sweep retries automatically.
- **Bot states (`SLACK_BOT=on`):**
  - `add-by-hand`: private channel couldn't be invited automatically; run `/invite @Zeke Sync` in Slack or click **Add Zeke Sync** as an admin in that channel.
  - `removed`: someone kicked the bot in Slack; it will not rejoin automatically until an admin clicks **Add Zeke Sync**.
  - `adding` for >1 hour on a public channel: rate-limited on `conversations.join` (check `slack_pauses`).
- **Outbound `slack_outbound.failure` values:**
  - `account` (reconnect Slack + Try again), `not-in-channel` (join in Slack), `channel-closed` (archived), `too-long` (>4,000 Slack-encoded chars), `not-allowed` / `restricted` (Slack policy or closed edit window), `unavailable` (Slack unreachable, boundary missing, or unverified post), `link-off`, `no-thread`, `other-account` (cannot retry an ambiguous post from a different Slack account), `file-refused` (Slack rejected the file; delete and resend without it), `bot` (bot not ready/in channel or `SLACK_BOT=off`; user can connect Slack and Try again, or admin adds bot).
- **History copy `waiting` / `failed`:**
  - `waiting`: `rate-limited` (normal on slow tier), `no-reader` (join channel or add bot), `archived`, `starting` (boundary pending).
  - `failed`: `bad-data` (link to a fresh Zeke channel), `now-private` (link to a private channel), `unlinked` / `slack-channel-closed` (relinking resumes), `no-room` (~500 relinks limit).
- **Files stuck or left "In Slack":** `reason` explains why (`too-large` >1 GB, `blocked` executable/installer, `not-hosted` remote file, `unreadable`, `unlinked`). Non-executable files left in Slack still stream on demand through the Worker using a connected reader's token (rate-limited per user to 10 starts/min).
- **Read marks off:** either `SLACK_READ_MARKS=off`, the member declined optional scopes, or Slack returned `missing_scope` (reconnecting clears the refusal). For DM read marks, `dm_read_marks_refused_at` is tracked separately from channel read marks.
- **Personal DM sync:** each member opts in with their own Slack account; the bot never touches DMs. Workspace owners/admins can flip `allow_dm_sync` off to immediately halt all DM inbound, discovery, outbound writes, and DM read marks.

## 4. Rolling back

- **Disabling the bot safely:** set `SLACK_BOT=off` in Infisical, redeploy the Worker, and then wait 10 minutes (pending connect attempts) plus one hourly sweep before rolling the Worker back to a pre-bot version. With `SLACK_BOT=off`, the bot stops joining, reading, and posting; edits/deletes of existing bot posts are refused cleanly until it is re-enabled.
- **Rolling back the Worker** ([production-deploy.md](production-deploy.md)):
  - Queued rows in `slack_inbox`, `slack_outbound`, `slack_history_copies`, `slack_files`, and `slack_read_marks` wait in Postgres and resume when the newer Worker returns.
  - While an older Worker without live message handling runs, Slack events are not stored and Slack does not replay them; toggling links off and back on after restoring backfills missed new messages only (edits, deletes, and reaction changes on messages Zeke already stored are not replayed).
  - Outbound jobs are fenced by `claim_seq` (`packages/db/src/slack/slackOutbound.ts`): a Worker whose claim was taken over cannot write its results or start a new Slack call. A call already in flight when its lease expires is not fenced, so a post can still show twice.

## 5. OAuth scopes

### User scopes

| Scope                                | Purpose                                                                                                     |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `channels:read`, `groups:read`       | List public/private channels and memberships, receive channel events, read channel state.                   |
| `channels:history`, `groups:history` | Read live context, history backfill, and unverified-post lookups.                                           |
| `chat:write`                         | Post, edit, and delete messages as the connected member.                                                    |
| `reactions:read`, `reactions:write`  | Two-way reaction sync.                                                                                      |
| `files:read`, `files:write`          | Copy Slack files into Zeke and upload Zeke files to Slack as the author.                                    |
| `users:read`, `users:read.email`     | Names, avatars, and verified-email matching to Zeke members.                                                |
| `team:read`                          | Workspace name and external company names in Slack Connect channels.                                        |
| `channels:write`, `groups:write`     | _Optional (`user_optional`)._ Used only for `conversations.mark` (omitted if `SLACK_READ_MARKS=off`).       |
| `groups:write.invites`               | _Optional (`user_optional`, `SLACK_BOT=on` only)._ Used only to invite the bot to a private linked channel. |

### Personal DM sync scopes (requested only on member opt-in)

| Scope                        | Purpose                                                          |
| ---------------------------- | ---------------------------------------------------------------- |
| `im:read`, `mpim:read`       | Discover and list synced 1:1 and group DMs.                      |
| `im:history`, `mpim:history` | Read DM messages and history.                                    |
| `im:write`, `mpim:write`     | _Optional._ DM read marks (omitted when `SLACK_READ_MARKS=off`). |

### Bot scopes (requested only when `SLACK_BOT=on`)

| Scope                                              | Purpose                                                                       |
| -------------------------------------------------- | ----------------------------------------------------------------------------- |
| `chat:write`, `chat:write.customize`               | Post for members without a connected Slack account under their Zeke identity. |
| `files:write`                                      | Upload files for those posts.                                                 |
| `channels:join`                                    | Join linked public channels (never unlinked channels).                        |
| `channels:read`, `groups:read`                     | Track bot membership in linked channels.                                      |
| `channels:history`, `groups:history`, `files:read` | Read linked channels the bot is in.                                           |
| `users:read`                                       | Read message authors (never `users:read.email`).                              |
