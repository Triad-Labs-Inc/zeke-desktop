# Messaging, Retention, and Live Delivery

## Channels and conversations

Channels and direct messages share the `channels` table (`kind = 'channel' | 'conversation'`):

- **Channels** have unique workspace-scoped names and fixed visibility (`public` or `private`).
  Every workspace has one public `general` channel.
- **Conversations (DMs)** are private, unnamed, and hold 1 to 9 people (including a person's notes
  space with only themselves). `channels.people_key` enforces one conversation per fixed set of
  people in a workspace (supporting both Zeke users and Slack-only/external participants).
  - `conversation_people` keeps the permanent participant set even after someone leaves the
    workspace; `channel_members` controls live access (cascading on workspace departure and restored
    on rejoin).
  - Adding people creates or opens a _new_ conversation for the larger set (with an explicit choice
    to copy history or start fresh); the original conversation is never mutated.
  - Hiding sets `hidden_after_sequence` to the latest sequence so the next message un-hides it with
    no extra write in the send path.
  - A conversation's row (`lastEntryAt`, `lastEntryPreview`) is said by `conversationRowsQuery`. The
    phone works the same row out from one new message (`apps/mobile/src/lib/conversationEntry.ts`),
    so a change to the server's rule must be made there too, or the row changes at the next reload.

## Ordering: `sequence` vs `position`

Every message has two monotonic coordinates inside its channel:

- **`sequence`**: Issued strictly by Postgres in the insert transaction. Drives unread marks,
  `last_read_sequence`, catch-up, and cache gaps.
- **`position`**: Never-changing chronological display order (`packages/db/src/messagePositions.ts`)
  so Slack history copied later merges cleanly by timestamp with Zeke messages (Zeke rows take odd
  values `2 * now_us + 1` clamped upward; copied Slack history rows take even values clamped to
  `least(2 * ts_us, top_position - 1)` so history never lands past the link boundary). Main list
  pagination reads by `position`.

## Edits, deletes, threads, reactions, and mentions

- **Edits and deletes** stamp a per-channel monotonic `change` number so desktop clients catch up on
  mutations incrementally (`?changedAfter=`) without re-fetching whole histories. Deleted parents
  with replies keep a bodiless tombstone (`This message was deleted.`) until their last reply goes.
- **Author-only edits** anytime; **deletes** by the author, plus owners/admins in channels (never in
  DMs).
- **A message an agent sends** is the person's: they stay its author in every rule, and
  `sentByAgent` names the agent beside them. It is never a new `MessageAuthor` kind (released apps
  refuse one they do not know). A server from before the field drops it silently, so an app lets an
  agent send only when `ChannelList.agentSendSupported` says the name is kept.
- **A connected app Zeke does not know is named "… (not verified)" inside `sentByAgent` itself.**
  Released apps and Slack show that name and nothing else about the app, so a separate field would
  let a stranger's app pass as a trusted one there.
- **A doc's link in a message opens in Zeke, never in a browser:** the app reads it by the same strict
  rule as a message's link and opens the doc as a press in Docs does, so the server decides, and one
  the person may not open looks like one that is gone.
- **Threads** keep `reply_count`, `last_reply_at`, `last_reply_sequence`, and recent replier IDs on
  the parent row, with per-user seen positions in `thread_reads`.
  - **Following:** a `thread_reads` row with `following = true`, or no row at all for the parent's
    author (so Slack-copied parents and parents from before rows existed need no backfill). An
    unfollow keeps the row with `following = false`; a later `@name` mention never re-follows (its
    insert is `on conflict do nothing`), only the person's own reply or an explicit follow does. The
    workspace Threads list (`followedThreads.ts`) reads both cases, each through its own partial index.
  - **Lock order:** a reply takes the channel lock, then `thread_reads` rows; a mark or a
    follow/unfollow takes only the person's own `thread_reads` row, so they never deadlock.
- **Mentions** (`@person`, `@channel`, `@here`) are parsed through one shared Markdown rule
  (`packages/shared/src/messageMarkdown.ts` + `mentionClaims.ts`) so code blocks and inline code
  never trigger mentions. `@name` in a DM never adds or notifies people outside the conversation.
- **Reactions** support Unicode and workspace custom `:name:` emoji (capped per message), with
  separate `slack_reactions` rows keyed by Slack person so revoking/re-matching stays idempotent.

## Pins and saved items

- **Pins** belong to the channel (`packages/db/src/pins.ts`): anyone who can read it sees them;
  people in it pin and unpin while it is not archived, and owners/admins may also unpin in named
  channels. A pin or unpin stamps the message's `change` and the room hears `PinsChanged`. It never
  writes a history line: apps from before pins refuse a page holding an event they do not know (the
  same reason doc cards ride on `Message.docShared`).
- **Saved items** are one person's (`packages/db/src/savedItems.ts`). Every list, count and
  reminder re-checks reach in SQL (active member, `readablePlace`, not deleted, inside "Keep
  messages"), so leaving a private channel hides its items at once without deleting rows.
- **Reminders** fire by Postgres' clock from a per-minute Cron Trigger (`savedReminderSweep.ts`):
  the claim stamps `reminded_at` with `FOR UPDATE SKIP LOCKED`, so nothing fires twice, and an item
  out of reach is stamped but never told or pushed.
- **A reminder that fired is an Inbox item** until its message is completed, archived, removed or
  gets a new reminder. It is read by its own `reminder_read_at`, never by comparing `reminded_at`
  with "Mark all as read": the stamp is older than the commit that shows it, so one firing beside a
  mark would read as read, unseen.
- **A new kind of Inbox item is asked for by a query flag of its own** (`includeSavedReminders`) and
  counts only with it: builds from before it refuse a page holding an item they do not know. A server
  from before a flag refuses the flag in turn, so an app that must work with one asks again without.

## Drafts

- **Drafts** are one person's (`packages/db/src/messageDrafts.ts`; what an app must do is in
  [MessageDrafts.ts](../../packages/shared/src/MessageDrafts.ts)), one per box: a channel's own or a
  thread's. The last save to arrive wins, with no merging.
- A sent or deleted draft must never come back, although its saves may arrive after it, from a device
  that was offline for days or has a wrong clock. So a draft carries an id its device made, and the
  send ends that id in the transaction that inserts the message, leaving a row without text that
  refuses it for a month. Never replace this with a comparison of times, and never delete those
  rows sooner than the sweep does. What the server cannot tell is that a new draft in the same box
  came after the one before: each app sends one box's requests one at a time, in order.
- That id is not the message's `client_message_id`: two devices can send one draft with different
  words, and both messages must be kept.
- On the phone every send and delete names its draft's id, also one the server may never have had, and a
  sent draft leaves its box in the transaction that queues the message. Without either, an app closed at
  the wrong moment brings a draft back.
- Draft text stays between the person and Postgres: no search, notification, log, analytics event,
  agent or room notice may carry it, and no owner or admin may read it.

## Link previews

Fetched server-side after a message send or edit (`apps/server/src/LinkPreviews.ts`) with strict
SSRF defenses (`otherSiteFetch.ts` / `publicFetch.ts` checks every redirect hop against private
ranges and DNS-over-HTTPS, refuses our own zone, skips notes spaces and token-like URLs such as
reset/verify/magic/login/unsubscribe links or token/code/otp query keys), per-user cross-workspace
rate limits, and workspace-isolated page caching (`link_preview_pages`).

## Message retention ("Keep messages")

Workspaces default to `forever` and may choose `7d` to `2y`; named channels may override (DMs
follow the workspace).

- **Postgres clock only:** Every retention cutoff (estimate, hourly sweep, and Slack inbound/history
  guards) is computed in SQL from Postgres' `now()` — never from JavaScript `Date.now()`.
- Shortening retention asks for confirmation with an estimate of messages/files to be deleted.
- The hourly sweep deletes in bounded batches (sharing the sweep's external call budget with R2
  removals), leaves Slack copies untouched in Slack, and Slack history/live paths refuse to
  re-import messages older than the active retention cutoff.

## Live delivery (Durable Object `Room`)

One `Room` Durable Object per workspace (`apps/server/src/live/Room.ts`) holds hibernating
WebSockets. Doc rooms (`DocRoom`, one per doc) are separate: they carry a doc's editing traffic and
hold its editing copy, while the workspace `Room` only tells people that their list of docs changed,
routed to the doc's audience (`listDocAudienceUserIds`) so a Private doc never reaches anyone else.
A doc room's guarantee for lost access is its check deadline (`docCheckDeadlineSeconds`): a
connection whose app has not re-checked by then closes. Writes that change who has a doc also tell
its room each person's role read again from Postgres (`tellDocRooms.ts`), but that is best-effort,
capped per person, and skipped on sign-out, so never rely on it alone.

Who is in a doc and their cursors live in the doc room's memory only, never its SQLite or Postgres:
the people list is rebuilt from socket attachments after hibernation, while cursors are simply lost
until people move them again. A woken room cannot clear a cursor it forgot, so every `Presence`
frame lists the connections whose cursors may show and clients drop every other cursor. The room stamps a cursor's sender from the connection (a client's
`Cursor` frame names nobody), relays it to the others only, and ignores a viewer's. Cursor frames
have their own rate window, because typing moves the cursor as often as it sends an edit.

"Here now" on Space lists is the one thing a doc room tells the workspace `Room`: a Space doc's
head count (`docRoomSpaceCount.ts` → `SpaceDocPresence` → `roomSpacePresence.ts`). The doc room
does not decide who hears it. It only knows the doc's Space, which the Worker reads with each
connect and check, and with every role read after a write (the same select as the roles, after
the clock read that gives its read time, so that time orders it against a concurrent move). The `Room` routes the count by the
`spaceIds` in each person's routing note. That is why every Space membership write sends
`SpacesChanged` with freshly read notes: without them, someone taken out of a Space would keep
hearing counts until their next check. Counts live in memory on both sides, never in Durable
Object storage, on purpose: a count must clear when its room hibernates or restarts, and storing
it would cost a write per join and leave. So a woken `Room` shows no counts until the doc room's
next change or its one-minute repeat of any count above `0`, and drops a count that stops being
repeated (`Hello` never carries one past that point). Clients replace all their counts with the
ones in each `Hello`. A Space only ever hears that a doc left it after it was shown a count above
`0`: a doc that emptied, then moved or went private, says nothing to its old Space when reopened.

The workspace `Room`:

- **Bodiless notices only:** The room never receives or stores message text; it broadcasts small
  notices (`channelId`, `sequence`, `change`, typing, presence, unread/settings changes) and clients
  fetch data through authenticated Worker routes.
- **Routing notes (`packages/db/src/routingNotes.ts`):** Authoritative membership snapshots handed
  to the room so private-channel and DM notices reach only authorized sockets.
- **Presence & rate limits:** Online = connected and active within 5 minutes, else away; guests see
  presence only for people who share a channel. Fixed-window rate limits (`windowLimits.ts`) guard
  typing, reactions, link preview fetches, Slack download starts, email invites, and read polls.
