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
- **`SpaceAccess`** (`findSpaceAccess` in `packages/db/src/spaces.ts`): required by Space-scoped
  operations; verifies active workspace membership and the person's own `space_members` row.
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
- A doc's owner sees every channel entry, even for a channel they are not in, but a channel entry
  carries who is in the channel (`memberIds`, for the move dialog's counts) only when
  `canSeeChannel` allows it, as the channel's members route does. Only the doc owner outside a
  private channel gets its name only, never its people or their count; anyone else outside it, a
  workspace owner or admin included, gets no entry for that channel at all.
- Only the owner changes the access list or the folder. Removing the last entry (or every entry at
  once, "Stop sharing") makes the doc Private again.
- A new entry posts a doc card (`doc-shared` message) in the channel, or in the owner's one-to-one
  with the person. The card grants nothing: opening it still goes through `findDocAccess`. It
  rides on the wire as the optional `Message.docShared` key with a plain fallback `text`, never as
  a new `event` tag, because apps from before cards refuse a page holding an event they do not
  know. A person's entries cascade with their membership (foreign key to
  `workspace_members`), so rejoining does not restore the docs that were shared with them.
- Workspace owners and admins may delete a **Shared** doc they are not on, without being able to
  open it, so a workspace can remove a doc someone shared and left behind.
- Doc folders are private to their owner, one level, and never visible to owners or admins. A
  shared doc stays in its owner's folder and place, which nobody else is told, and its owner moves
  it between their folders without unsharing it.
- A **public link** (`doc_public_links`) lets anyone with its address read the doc's latest text at
  `/p/<token>`, signed in or not. Owners and editors turn it on and off, and workspace owners and
  admins can turn it off from Settings without having the doc; each time it is turned on it gets a
  new random token, so a link turned off never works again. "Stop sharing" and deleting the doc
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

### Spaces

A **Space** is a shared collection of documents. Space operations take a **`SpaceAccess`**
(`findSpaceAccess` in `packages/db/src/spaces.ts`), built from an active `WorkspaceMember` and the
person's own `space_members` row; a Space id from a request body is resolved the same way, never
trusted.

- Membership is the whole rule for a document in a Space: each member's one Space role (`view`,
  `comment`, `edit`) applies to every document in it, and nothing else grants it — not the owner,
  not an access list, not a workspace role (`roleFor` in `docReads.ts`). A Space document has no
  access list, public link, or folder of its owner's; moving a doc in removes them in the same write.
  Workspace owners and admins who are not members get the same not-found answer as a Space that does
  not exist.
- There is no owner role: anyone who can edit renames it and manages members, and a Space always
  keeps one editor (`SpaceLastEditor`, checked under the `spaces` row lock). Only its creator
  deletes it while still a member; after that, any editor may. Deleting it leaves each document
  Private to its owner.
- A document in a Space is deleted by its owner or the Space's creator, each while an active member;
  when neither is, any editor may, so no document is left that nobody can delete.
- Leaving or being removed from the workspace settles each of the person's Spaces in the same write,
  under the `spaces` row locks (taken before the member row's delete cascades, in the order
  `workspace_members` → `spaces` → `docs`): a Space with no `space_members` rows left is deleted; one
  with active members but no active editor gives `edit` to its longest-standing active member. The
  hourly sweep (`sweepSpacesWithoutEditor`) does the same promotion for a Space whose last editor was
  a guest whose access ended. It never deletes: an expired guest keeps their row and role so an admin
  can extend them.
- Only a document's owner moves it into a Space, or between Spaces, and only into one where they
  edit. "Move to Personal" takes it out of its Space.
- **Folders in a Space** (`space_folders`) are the Space's, one level: anyone who can edit in it
  makes, renames and deletes them and puts any of its documents in one, whoever owns it. A folder
  grants nothing. The composite foreign key keeps a document in a folder of its own Space, and the
  `docs_leave_place` trigger takes it out, and drops its old key, when a Worker from before Space
  folders moves it.
- Everyone who has a doc sees what agents changed in it, and whoever may edit it may undo
  that, whoever's agent it was. What a block, a slide or a cell said before goes only to those who
  may edit, as the doc's older versions do: it can hold words taken out before a reader was let in.
  What a whiteboard's item was before goes to nobody: readers get the ids of the items still there.
- Outside of Spaces only the owner's own agents change a doc (`isPersonalDoc`): one shared with a
  person to edit is still someone else's Personal. Each change names the place it is meant for, a
  Space or Personal (`null`), and is refused once the doc is anywhere else, since other people see it
  there.
- An agent's change to a whiteboard, a deck or a workbook that is refused because someone edited
  first never says what is there now, only which parts changed: the agent has to read them again.
- An agent can only use pictures its deck shows already. Any other file's id is refused, or a change
  could show a file its reader may not open.
- A card on a Space's whiteboard is only the ids of what it shows, for agents too: no operation makes
  a card or writes on one, and what an agent reads of it never says what is behind it, since not
  everyone with the board may open that.
- Decks, workbooks and whiteboards outside a Space are Private to their owner: a Space is the only
  way to share them (`canHaveDocAccessList`).
- A whiteboard's card may point at anything, whatever the board's other readers may open. Its content
  is read for the person looking (`readWhiteboardCards`), through the same checks as the doc or
  channel itself, and every reason to show nothing is one identical locked answer: a reason would
  tell a board's reader that a private doc or message exists. A deck's card is its title only: the
  deck's searchable text includes its speaker notes, which a card must never show. A comment on a card
  quotes nothing, even for someone who may open it: everyone who may comment on the board reads the
  quote. What it is on is worded in each window: the card's kind only once that person's own card
  shows, else "On a card". The docs list and the cards follow one rule (`roleFor`), so a doc that
  leaves the list takes its card's content with it in the window and in main, before the server is
  asked again. A doc that was never on the list (shared a moment ago) is asked for instead. A
  notice that channels changed names none, and the channel list lacks public channels someone reads
  without joining, so main then forgets every message card, and the window those off the screen.
  On the phone the native side does what main and the window do, for one open board, and its page
  holds only what is drawn of the cards near the screen: it can ask for none, and a card that must go
  is taken out of it by the next message
  ([boardCardsLink.ts](../../apps/mobile/src/state/boardCardsLink.ts)). A deck's pictures for a card
  bypass the phone's memory of doc images, which would keep them after the person lost the deck.
- A private copy of a whiteboard in Studio freezes what its cards show, so it outlives the original
  and the person's access to it; the confirmation says so. Only that person's own answers at that
  moment are kept: the window asks the server for every card again, the cards last, so access lost
  while a deck was being read leaves nothing of it. A card they may not open freezes nothing and
  stays the one locked card. One that could not be asked about is counted for them and says so on
  the copy, never locked ([boardFreeze.ts](../../apps/desktop/src/renderer/lib/boardFreeze.ts)).
- Nothing frozen may reach a Space, whose readers may not open what the copier could. Main takes it
  out where a whiteboard's seed is built (`boardSourceOf` in
  [studioPublishSeeds.ts](../../apps/desktop/src/main/studio/studioPublishSeeds.ts)), which every try
  goes through, and leaves out what it cannot read. The server does not rely on that: a whiteboard
  published into a Space is written afresh with only the fields a board has, and one with anything
  that does not read is refused (`onlyKnown` in
  [docKindFormats.ts](../../apps/server/src/docs/docKindFormats.ts)). A new field on a board's items
  must be known to that reader, or publishing drops it.
- A client names the kinds it can open (`?kinds=`, `parseDocKinds`): desktop
  (`apps/desktop/src/desktopDocKinds.ts`) and mobile (`apps/mobile/src/lib/docKindsRoutes.ts`) both
  every kind. A server that does not know a kind refuses the whole request, so the server must be
  live before a desktop or mobile build that asks for a new one. Without it —
  older desktop and mobile builds — lists, search, open-by-id (every doc route), and the doc room's
  connect answer prose docs only, and any other kind is the same not-found as a doc they cannot see.
  A prose doc in a Space lists as shared there, and its "Move to Personal" works as before. The Inbox's
  doc comments and doc pushes follow the same rule: the Inbox reads `?kinds=` per request, and a
  phone's kinds are stored when it registers (`push_devices.doc_kinds`), so an older mobile build
  is never pushed a deck or workbook event.
- A Space write that changes anyone's role tells the open rooms of the Space's documents each
  person's role, read again from Postgres (`tellSpaceChanged` in `tellDocRooms.ts`). That push is
  best-effort and bounded; the doc room's check deadline (`docCheckDeadlineSeconds`) is the
  guarantee that a lost role ends.

### The order of docs, folders and Spaces

- A **place** is a person's own docs outside Spaces, a Space's top, or one folder of either. The order
  of a Space is one for everyone in it, and anyone who can edit in the Space changes it, for documents
  of others too; only its owner arranges a person's own place, a doc shared from it included; the order
  of the Spaces list is each member's own, whatever their role. A workspace role arranges nothing.
- A client names the item to go after, never a key. The server looks it up in the same place under
  that place's lock (`placeOrder.ts`) and answers the one `DocPlaceChanged` for any that is not there,
  so an id tells nothing about a doc elsewhere. A move holds the locks of the place a doc leaves and
  the one it enters: placing it may write keys to other docs there, and two opposite moves would
  otherwise wait for each other.
- A row with no key shows above those with one, newest first: a Worker or an app that knows nothing of
  the order needs to write nothing. The wire leaves `position` out only on a server from before it, and
  sends `null` to anyone who has a doc without seeing its place.
- A client that arranges a doc names the place it has it in (`ArrangeRequest.place`, and `spaceId` when
  taking one out of a Space's folder): `after: null` would otherwise put it on top of wherever someone
  moved it to meanwhile, and answer that it worked.
- Arranging is not an edit: it must leave `updated_at` and `edited_at` alone, which older apps sort by.
  Drizzle's `$onUpdate` moves `updated_at` on any plain `update(docs)`.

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
- **Multiple accounts per app (strict account-scoped mode):** Instead of Better Auth's
  multi-session plugin, each sign-in completes a browser OAuth PKCE flow returning to
  `<scheme>://` (or Universal Links / Android App Links on mobile) and mints an independent server
  session token. Electron's main process stores one token per account encrypted with async
  `safeStorage`; mobile stores tokens in OS secure storage (`expo-secure-store`: iOS Keychain /
  Android Keystore) and never in SQLite. Signing out of one account leaves others valid. Exactly
  one account is active at a time (`WorkspacesView.activeAccountId`, persisted with each account's
  last workspace in `SelectionFile`): the workspace rail, live WebSocket connections, unread state,
  Dock badge, and desktop notifications are scoped strictly to the active account so two signed-in
  accounts sharing workspaces never flatten in the rail or duplicate alerts.
- **Sign-ins to connected apps (owner-approved) belong to the Zeke account, not to a workspace**
  ([ConnectionStore.ts](../../apps/desktop/src/main/connections/ConnectionStore.ts)): a person signs
  in to an app once, and names each workspace that may use it. No grant means no workspace, never all,
  and a lost workspace takes its grant along, so being invited back starts without apps. The file is
  encrypted whole, since which apps someone uses is private too. Where the keychain can't be trusted
  (always on Linux) nothing is written, and connections end with the app. Logins of agent CLIs and
  GitHub never go in here.
- **Signing out of Zeke deletes that account's connections, names and rules too:** they are useless
  without the sign-ins. A session that ended by itself deletes nothing, as nobody chose that, so
  whatever uses a connection must check that its account is signed in.
- **Zeke reads the settings files of a person's agents for their MCP servers, and only that**
  ([agentSetups.ts](../../apps/desktop/src/main/connections/imports/agentSetups.ts)). They hold keys,
  so only what its form or its place proves harmless goes on from where a file is parsed; the rest is
  left out, and named only if the name looks like one. Never list what a secret looks like instead:
  the next one looks different. Never ask the agent's CLI instead:
  listing its servers starts them. A pick's id is made with a key that only this run of the app
  knows, since a plain hash of an entry would let a short password in it be guessed. Zeke never
  changes those files, so an agent may have an app twice, and its own copy skips Zeke's rules: the
  person is told, by address or command, as a name proves nothing.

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

## Connected agents

Apps such as Claude Code and ChatGPT sign in for a person through OAuth
(`apps/server/src/connectedAgents`), behind the `CONNECTED_AGENTS` switch.

- **A second Better Auth instance** (`agentsBetterAuth.ts`) has the OAuth plugins, over the same
  secret, tables and session cookies as the ordinary one. The plugins are heavy, so it is loaded on
  the first request that needs it. Only the routes in `connectedAgentsService.ts` reach it: a plugin
  upgrade that adds a route serves nothing new.
- **Cookies count only at `authorize` and on our own approval pages.** Registering, tokens and
  revoking arrive without them, which is why any web page may call those.
- **An app's name proves nothing.** Anyone can register as "Claude Code". Show an app only through
  `appIdentityOf`, never by its stored name or its client id's look.
- **A token's scopes are not permissions.** They choose which page a person sees; what a connection
  may do is read from what the person saved, on every call.
- **Every token belongs to one connection.** Its id is on the code and on each token after it
  (`reference_id`, a foreign key), so ending a connection deletes them, and a renewal that races with
  it fails in Postgres. A connection's id is never reused, which is what keeps old tokens dead after
  the person connects the same app again. Signing out ends a browser session, never a connection.
- **A token proves only whose connection it is.** What an agent may do depends on the membership, the
  person's saved choice and the admin's switch at the moment of the call. Never decide from a token's
  scopes, and never keep the answer for a later call.
- **A tool of `/mcp` never gets an id to look up**, only what `agentTool.ts` has checked for that
  call. Even a careful check inside a tool would be one more place to forget the agent's own limits,
  so lint keeps tool files away from everything that takes an id. A read may answer from what was
  checked a moment ago; a write must check again in its own transaction, since the person or an admin
  can take the permission away in between.
- **An agent changes a document only through its room, as Studio's agents do**, so the change is
  marked and can be undone. Postgres checks the agent's settings again just before, but the room
  changes the text only after that transaction, so a change let through is still made when the person
  or an admin turns the agent off in that moment. The room itself knows only the person's role.
- **The IDs an agent reads say which version they are of** (`spaceVersions.ts` in `doc-format`), since
  nothing remembers what it read. They only tell that someone changed a part since: they come from the
  agent, so never decide by them what it may open or edit.
- **An agent reaches less than its person.** A public channel they never joined and a DM they did not
  open to that connection are closed to it, though the person can read both, so the person's own
  access checks are not enough (`agentReach.ts` in `packages/db`). Decide it inside the SQL: filtering
  afterwards leaves gaps that tell of what was left out. A guest's agent must not learn of people only
  a closed DM shows, by a list or by a name in a search. A message it may read names whom it
  mentions, as it does to the guest.
- **Of documents, an agent reaches those in its person's Spaces and in their Personal, and no others**
  (`agentSpaces.ts` in `packages/db`), as Studio's agents do. What others shared with the person or
  their channel, and what has a public link, stays closed even though the person can open it: whoever
  shared it chose that person, not their agents. So `findDocAccess` alone is not enough. Personal has
  no switch of its own, so the approval page says that it can be read whatever is ticked.
- **An agent reads a document from its room or not at all.** The copy in Postgres lags and can still
  hold words someone took out, and an agent would pass them on as what the document says. When the
  room can't answer, say so; never fall back to the copy.
- **What can't be opened and what doesn't exist get the same answer**, word for word. Only what the
  person can change has its own, and it names nothing they did not pick for that agent.
- **`/mcp` keeps nothing between requests**, so any Worker instance can answer, and ending a
  connection takes effect on the next one. Apps in use still speak the protocol's older form: keep
  both. Work must stop with its request, or a write could land after the agent was told it failed.
- **What an agent writes is checked in the write's own transaction**, with the rows that allow it
  locked (`lockAgentWorkspace` in `packages/db`). "Turn off" and "Disconnect" promise that nothing
  comes after them, and the check a moment before the write cannot keep that promise.
- **A write whose answer was lost must be safe to repeat.** An agent tries again by itself, so its tool
  takes an id for the call, and every answer that cannot say what happened gives that id back. Once a
  write is saved, whoever has to hear of it does, even when the call that made it has ended.
  An edit is kept by an id made from the connection and all it was asked, so nobody else's call, and no
  other change, is taken for a repeat. The document's record of its runs and its room both forget, so
  whatever drops a call that was done leaves a note of it for a month, in the same transaction. That an
  agent made a document is noted there too, for the note must outlive a deletion; and a repeat answers
  the document only while the agent may still read it, since it may be in a Space the person left.
- **Only an app known to handle it is sent to the browser for more** (`asksForMore` in `knownApps.ts`);
  the others get words that name the setting. The token an app comes back with has every scope it asked
  for, "Not now" included: scopes allow nothing, a missing one would ask the person again on every try,
  and a plain no makes Claude Code forget its sign-in altogether.
- **An admin's switch forgets.** Turning connected agents off in a workspace takes it out of every
  member's connections there, "All my workspaces" included, and closes their opened DMs. Turning it on
  gives nothing back: each person allows the workspace again.
  Admins learn how many people use one, never who, which apps, or what those read.
- **A choice holds only for what the person saw**, on the approval page and in Settings alike. It
  counts only while the settings and workspaces on the screen are still so, and an approval only from
  the session it was asked in. Otherwise a screen left open could give back what an admin or the person
  has taken away since (`agentAccessSeen`).
- **Known apps come from our copy** (`knownApps.ts`), never from their sites. When one changes its
  return addresses, its sign-in fails until the copy is updated and deployed. They also have a reader
  of Better Auth's to themselves (`clientDiscovery.ts`): the other one refuses everyone once strangers
  have sent it enough addresses.
- **A well-known name needs its own return addresses** (`namedApps.ts`). Cursor registers itself like
  any app, so only where it sends people back tells it from another app called "Cursor".
- **`global_fetch_strictly_public`** (`Server.ts`): the server fetches addresses strangers give it.
  Without the flag a fetch of our own zone skips Cloudflare and reaches the zone's origin. With it,
  a `fetch` of our own address comes back in through the front door, to this same Worker.
