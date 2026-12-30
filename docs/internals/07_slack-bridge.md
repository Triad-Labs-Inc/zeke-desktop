# Slack Bridge (Zeke Sync)

**Zeke Sync** keeps chosen Slack channels and opted-in personal direct messages in sync with a Zeke
workspace, both ways. Never call the Slack app "Zeke" (to avoid confusion with the Zeke AI agent).

## Trust model and tokens

- **Slack Web API:** Called with plain `fetch` in `apps/server/src/slack/slackApi.ts` plus
  `@slack/types`, with Web Crypto request signature verification (`slackSignature.ts`).
- **Token encryption & revocation:** Every Slack user token and bot token is AES-256-GCM encrypted
  with `SLACK_TOKEN_ENCRYPTION_KEY` using workspace/user additional data (`slackTokens.ts`). Any
  path that drops a token moves the ciphertext into `slack_tokens_to_revoke` inside the same
  transaction so the sweep revokes it at Slack (`auth.revoke`) unless that same Slack grant is still
  live elsewhere.
- **People (`user` tokens) vs Zeke Sync bot (`SLACK_BOT=on`):**
  - Connected members read and post as themselves (no APP tag).
  - With `SLACK_BOT=on`, the Zeke Sync bot joins linked channels and posts for members without a
    connected Slack account under their Zeke name and picture (via unguessable public icon tokens at
    `GET /api/slack/icons/<token>`). The bot **never** posts as itself, **never** rejoins a channel
    it was removed from without an explicit admin click, and **never** touches direct messages.
- **Optional scopes (`user_optional`):** Scopes for read marks (`channels:write`, `groups:write`),
  private bot invites (`groups:write.invites`), custom emoji import (`emoji:read`), and DM sync
  (`im:*`, `mpim:*`) are optional so nobody reconnects workspace-wide until they use that feature.

## Channels, history, live queues, and auto-sync

- **One link per pair (`slack_links`):** Each active link records `boundary_ts` (newest Slack `ts`
  at link time): `slackHistoryQueue` copies up to 180 days of history at or before `boundary_ts`
  (respecting workspace/channel `Keep messages` retention and Slack's non-Marketplace slow tier),
  while `slackLiveQueue` handles live events after it. Merge-by-time `position` interleaves copied
  history cleanly with existing Zeke messages.
- **Archived Zeke channels are never linked:** An archived channel is read-only, so archiving one
  with an active link is refused (stop the sync first) and an archived one is never linked. Both
  checks run under the channel row lock, which linking takes first too. `findLinkedChannel` and
  `lockLinkedWithAuthors` also skip an archived channel, so nothing from Slack lands in one.
- **Channel ID changes:** Slack Connect can change a channel's ID (`channel_id_changed`); foreign
  keys on `slack_channels(workspace_id, slack_channel_id)` use `ON UPDATE CASCADE`.
- **Auto-sync (`slackAutoSync.ts`):** On by default for new public channels and channels the
  connecting person creates/joins (private auto-synced channels follow Slack membership both ways).
  Name clashes are held for an admin to Link or Create new; Slack Connect shared channels never
  auto-sync.
- **Files:** Copied into R2 (counting toward the workspace storage pool) unless over 1 GiB,
  blocked executable, or pool full — in which case they stay in Slack and stream on demand through
  `slackFileRoutes.ts`. External Slack Connect files with `file_access: "check_file_info"` call
  `files.info` first and fall back to "Open in Slack" if refused.
- **Agent-sent messages** post as the person, with `Sent by <agent>, from Zeke` below the text. The
  line counts to Slack's 4,000 characters in both checks (`checkSlackLength` and the live job), and
  an edit made in Slack has it taken off again: Zeke keeps the name in its own column.
- **Read marks:** Synced both ways (`conversations.mark` outbound, `conversations.info` `last_read`
  inbound) when optional write scopes are granted.

## Direct messages and group DMs (`slack_channels.kind = 'im' | 'mpim'`)

Synced Slack DMs reuse the same bridge pipeline (`slack_channels`, `slack_links`, `slack_messages`,
`slack_history_copies`, `slack_outbound`, `slack_files`, `slack_reactions`, `slack_read_marks`)
while remaining strictly excluded from the Channels tab, auto-sync, moderator deletes, and the Zeke
Sync bot:

- **Per-person opt-in & admin off-switch:** Each member enables DM sync for themselves with their
  own Slack token (`dms: true` OAuth). Owners/admins can disable `slack_workspaces.allow_dm_sync`
  for the workspace, but can never enable DM sync for someone else or read anyone's DMs.
- **Privacy & merging:** A newly synced Slack DM is visible only to opted-in participants (only they
  get `channel_members` rows). Exception: if teammates **already** have an existing Zeke DM with
  that exact participant set, the Slack DM merges into it by time immediately so there is always one
  conversation per set of people. Slack self-DMs merge into the person's Zeke notes space.
- **External & Slack-only participants:** Teammates not in Zeke and Slack Connect external users
  appear as Slack-only participants (`conversation_slack_people`) under **Direct messages** with
  their company name (detected via participant `team_id` / `is_stranger` + `team.info`, not by
  trusting `im.is_ext_shared`). Bot/app DMs are skipped. Matching a Slack-only teammate later
  promotes them into `conversation_people`; someone who joins by invite is matched by account or
  email at once rather than at the next hourly read of Slack's people.
- **Promotion into an existing Zeke DM:** If people already talk in a Zeke DM when the Slack DM's
  teammate is matched, the promoted key collides with it. Messages never move between channels
  (`sequence`/`position` are fixed), so the Slack DM's link moves instead: the Zeke DM is linked
  with a fresh history band, and the Slack-created conversation is unlinked and deleted only once
  that copy is `done` and the Zeke DM holds what it shows (`slackDmMerge.ts` has the conditions).
  Any other outcome leaves it as any DM unlink does, for good: the Zeke DM keeps the link, so the
  merge is not tried again. Until then it stays in the list, unlinked, and what someone writes there
  stays in Zeke and keeps it. A Zeke DM once linked to the same Slack DM is never a target: its
  relink copies only from where the old link stopped, so older messages could not be checked.
  Everyone in the Zeke DM sees the copied history, so a merge refuses a match an admin made unless
  it is the person's own connected Slack account (an admin could match a Slack person to
  themselves). Some things follow Slack rather than Zeke: messages older than the copy's 180 days
  stay only in Slack, reactions are what Slack holds, and a message deleted or edited in Zeke while
  the DM was not linked comes back as Slack holds it.
- **Events API multi-user routing trap:** When multiple opted-in teammates share a Slack DM, Slack
  sends one `message.im` / `message.mpim` event with only one user in `authorizations`. Inbound DM
  handling must route by `(workspaceId, slackChannelId)` + active opted-in participants, not solely
  `authorizations[0]`.
- **Stopping:** Keeps copies by default; optional "Also remove copies" deletes Slack-origin
  messages/files in batches only for DMs where no other participant still has DM sync active.
- **Both-or-neither outbound & per-DM stop:** In an all-Zeke DM (`conversation_slack_people` empty),
  Zeke suppresses outbound mirroring to Slack (`dmOutboundAllowedSql` in `slackDmOutboundRule.ts`)
  whenever any active workspace member who already reads the DM in Zeke (`channel_members` and
  `not pending_slack_dm`) does not actively sync it—inbound Slack events still arrive so nothing is
  missed, and DMs with Slack-only or `pending_slack_dm` participants continue mirroring outbound.
  Stopping a single DM marks that participant's `slack_dm_sync_links` row `stopped` so discovery and
  live webhooks do not re-link it until they explicitly resume (or turn global DM sync off and back
  on).
