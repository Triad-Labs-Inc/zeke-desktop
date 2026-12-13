# Auth, Workspace Isolation, Roles, and Invites

## Workspace and channel isolation

Every domain table carries `workspace_id`, and `packages/db` enforces access through capability
values that only its own lookups can construct:

- **`WorkspaceMember`** (`findWorkspaceMember` in `packages/db/src/workspaces.ts`): required by
  workspace-scoped operations; verifies active membership (including guest end dates).
- **`ChannelAccess`** (`findChannelAccess` in `packages/db/src/channels.ts`): required by
  channel- and conversation-scoped operations; verifies active workspace membership and channel
  visibility (non-guests can see public channels before joining; writes verify channel membership
  separately).
- **`DocAccess`** (`findDocAccess` in `packages/db/src/docs.ts`): required by doc-scoped
  operations; verifies active workspace membership and the person's role on the doc (see below).
- **`LinkedChannel`** (`findLinkedChannel` / `findLinkedChannelOfLink` in
  `packages/db/src/slack/slackLinks.ts`): required by Slack-to-Zeke writers; built only from an active
  link on a connected Slack workspace whose Slack channel is not deleted, archived, or gone.

Never trust a workspace ID, channel ID, or user ID from a request payload, WebSocket message, or
Slack webhook — treat external IDs strictly as lookup keys against our own rows.

### Docs and doc folders

Docs follow Google Docs' sharing model, with one stricter rule: a **Private** doc (no `doc_access`
entries) belongs to its owner alone. Workspace owners and admins cannot open it, delete it, or learn
it exists; every refusal is the same `NoDocAccess` as a doc that does not exist. The one
owner-approved exception is a doc with a public link on: anyone with the address can already read
it, so Settings › Docs shows owners and admins every such doc in the workspace, by title, who turned
the link on, and when (never the doc's text or the link's address), so they can turn any one link
off, or turn public links off for the whole workspace.

- An entry gives `view`, `comment`, or `edit` to one active member, or to everyone in one named
  channel (never a conversation), guests included while their access lasts. The highest role across
  someone's entries wins. People who exist only on Slack have no member row, so no entry reaches
  them.
- A guest shares a doc with a person only if the two share a named channel, and a member shares
  with a guest only on the same condition (`canShareDocWithPerson`), as for conversations. Owners
  and admins share with any active member. Every refusal is the same `DocShareTargetInvalid`, so a
  guest cannot probe for people outside their channels.
- Only the owner changes the access list or the folder. Removing the last entry (or every entry at
  once, "Move to Private") makes the doc Private again.
- A new entry posts a doc card (`doc-shared` message) in the channel, or in the owner's one-to-one
  with the person. The card grants nothing: opening it still goes through `findDocAccess`. It
  rides on the wire as the optional `Message.docShared` key with a plain fallback `text`, never as
  a new `event` tag, because apps from before cards refuse a page holding an event they do not
  know. A person's entries cascade with their membership (foreign key to
  `workspace_members`), so rejoining does not restore the docs that were shared with them.
- Workspace owners and admins may delete a **Shared** doc they are not on, without being able to
  open it, so a workspace can remove a doc someone shared and left behind.
- Doc folders are private to their owner, one level, and never visible to owners or admins. A
  shared doc's `folder_id` stays on record, hidden from everyone but its owner, so the doc is back
  in that folder once unshared.
- A **public link** (`doc_public_links`) lets anyone with its address read the doc's latest text at
  `/p/<token>`, signed in or not. Owners and editors turn it on and off, and workspace owners and
  admins can turn it off from Settings without having the doc; each time it is turned on it gets a
  new random token, so a link turned off never works again. "Move to Private" and deleting the doc
  remove it. Workspace owners and admins can turn public links off for the whole workspace: that
  deletes every link in the same write, so every address answers 404 at once, and none comes back
  when links are allowed again. The page is served before any session check, shows only the title, the text
  without comments, and when it was updated (never the owner, workspace, access list, or any id
  but those of its own images and link preview pages, inside their addresses), and every address
  that shows no doc answers the same 404. Its images and preview pictures are served under
  `/p/<token>/…`, each looked up through the token so another doc's never answers; preview pictures
  come from the server's picture cache only, so an anonymous visitor never makes the server fetch
  another site. Only editors read the token back; everyone else sees only whether a link is on
  (see `packages/db/src/docReads.ts`).
- Owner-approved: when a person loses a doc (or it is deleted) while their desktop holds edits the
  room never stored, the desktop keeps those edits so the person can save them as a new Private
  doc or discard them. A cached copy with no unsent edits is deleted as soon as access ends.

### Scoped exceptions (background work and account-level state)

A narrow set of operations act without a session `WorkspaceMember` because they belong to an account
across workspaces or run in background sweeps/queues:

- **Account-scoped:** `notification_settings`, `link_preview_user_reads`, `push_devices`
  (`POST`/`DELETE /api/push/devices`), and removing a user's own unsent uploads for one
  `installation_id` (`POST /api/me/unsent-uploads/remove`) take only the verified session `userId`.
  A push token another account registered moves to the registering account, so a phone signed into
  someone else stops getting the first account's pushes.
- **Capability-scoped:** Slack OAuth state/finish codes, invite preview/accept codes, public
  bot-post icon tokens, and doc public link tokens authorize only the single row matched by their
  unguessable hash/token.
- **Background queues and sweeps:** Inbound/outbound Slack jobs, history copies, DM discovery/removal,
  link preview fetches, custom emoji imports, mobile push jobs (ids only; recipients, settings and
  devices re-read from Postgres at delivery), retention sweeps, and file/token revocation sweeps run
  strictly on IDs read from our own Postgres rows and re-verify state (connected workspace, active
  link, active DM sync, cutoff clock) inside locked transactions.
- **Doc projection jobs:** a doc room sends its own stored workspace and doc ids; the consumer
  re-reads the room's snapshot, refuses one naming another doc, and `projectDocBlocks` writes only
  that doc's `doc_blocks` and `doc_changes` under the lock of its `docs` row, as `missing` when the
  doc is gone or in another workspace. Reading the readable copy back takes a `DocAccess`.

## Sign-in and multi-account sessions

- **Google-only sign-in** via Better Auth wrapped in one module (`apps/server/src/betterAuth.ts`).
  Better Auth handles authentication only; workspaces, roles, and invites live in our own tables.
- **Multiple accounts per desktop app (strict account-scoped mode):** Instead of Better Auth's
  multi-session plugin, each sign-in completes a browser OAuth PKCE flow returning to
  `<scheme>://` and mints an independent server session token. Electron's main process stores one
  token per account encrypted with async `safeStorage`. Signing out of one account leaves others
  valid. Exactly one account is active at a time (`WorkspacesView.activeAccountId`, persisted with
  each account's last workspace in `SelectionFile`): the workspace rail, live WebSocket connections,
  unread state, Dock badge, and desktop notifications are scoped strictly to the active account so
  two signed-in accounts sharing workspaces never flatten in the rail or duplicate alerts.

## Roles and guests

Roles are `owner`, `admin`, `member`, and `guest` (permission rules live in
`packages/shared/src/workspacePermissions.ts`, shared by server, DB, and renderer):

- Exactly one `owner` per workspace; only the owner manages admins; anyone but the owner can leave.
- **Guests** see only channels they were explicitly added to, cannot create or browse channels,
  cannot create invites or add agents, and may have an optional `guest_access_ends_at`. An expired
  guest keeps their DB rows (so extending their end date restores access) while all access checks
  refuse them.
- In DMs, a guest can only start a conversation with people who share at least one channel with
  everyone in the set (existing conversations continue if channel membership later changes).

## Invites (copyable links and email)

- Invite codes are stored SHA-256 hashed (`workspace_invites.code_hash`); raw links are shown only
  at creation or emailed once. Every invite expires after 7 days (`inviteLifetimeDays`).
- **Single-use vs multi-use (`isSingleUseInvite`):** Copyable `member` links are multi-use; `admin`,
  `guest`, Slack-person, and **email** invites are single-use.
- **Email invites (`apps/server/src/email/`):** Sent through PostHog Transactional Email behind an
  isolated `Email` service (`POSTHOG_PROJECT_SECRET_API_KEY`, optional `POSTHOG_HOST` and
  `EMAIL_FROM`). Always send with **`sensitive: true`** and click tracking disabled (never override
  tracking back on) so PostHog stores no body/subject and never rewrites one-time invite links
  through click-tracking redirects, and pass a deterministic `idempotencyKey` derived from the
  invite row ID.
- Accepting an email invite does **not** require the recipient's Google account email to match the
  invited address; the email only delivers the one-use link. Manual **Resend** creates a fresh
  invite row and revokes the old one immediately (no automatic resending). Failed sends revoke or
  avoid leaving phantom live invites.
