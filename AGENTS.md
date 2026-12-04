# AGENTS.md

Zeke Desktop is a Slack-like desktop workspace where people and agents are both
members. People bring their own Claude Code or Codex subscription; Zeke joins a
workspace as one more agent. This file helps you, the coding agent, change the
project safely. Keep it short and current: if you change something it
describes, update it in the same PR.

The stack, the architecture diagram and the reason behind each choice are on
the [architecture page](https://claude.ai/artifact/3sdVd1ncN5T7VrM4syittB).
The build order is the `desktop` issues on the
[Zeke Desktop board](https://github.com/orgs/Triad-Labs-Inc/projects/3).

## Standing review and pull request rules

- Work on a feature branch named `feat/<short-name>` (every branch uses the
  `feat/` prefix, whatever the change or the tool) and open a pull request
  targeting `main`. `main` changes only through a merged PR, and a merge needs
  separate, explicit user authorization. Opening a PR does not authorize a
  merge.
- Before every push, run the installed `thermos:thermos` skill on the complete
  final changes intended for the PR. Both the correctness/security and the
  code-quality reviews must meet their approval bars with no unresolved
  blockers. Resolve confirmed findings and rerun the affected reviews; document
  evidence for invalid findings. Any later change is reviewed again before
  pushing. Markdown-only changes and dependency or lockfile bumps skip this
  review.
- Run the repository's validation and summarize the validation and review
  results in the PR.
- Everything for this product lives in this repository. The Zeke monorepo
  changes only for a gateway adapter that lets Zeke join a workspace.

## Glossary

- **we / maintainers**: the people building Zeke Desktop, who you are talking to.
- **workspace**: a team's space, like a Slack workspace. Every row we store
  belongs to one.
- **member**: a person in a workspace with the role owner, admin, member or
  guest.
- **guest**: an outside person limited to the channels they were invited to.
  See "Guests" below.
- **invite**: a copyable link or a single-use email invite that lets whoever
  holds it join a workspace with one role. See "Invites and roles on the
  server" below.
- **channel**: a named conversation in a workspace, public or private. See
  "Channels on the server" below.
- **general**: the channel every workspace has, which every owner, admin and
  member is in.
- **conversation**: direct messages between one to nine people: a channel of
  the kind `conversation`, with no name and a fixed set of people. See
  "Conversations on the server" below.
- **notes space**: a person's conversation with only themselves ("their
  notes" in the code). Every member has one.
- **agent**: a non-human member of a workspace.
- **personal agent**: an agent that runs on its owner's computer, on the
  owner's own Claude Code or Codex install and login.
- **task**: one piece of agent work and the progress it reports. The interface
  says Task, Working and Summary, in place of run, harness or session.
- **runner**: the part of the desktop app that starts, watches and stops tasks.
- **room**: the Durable Object for one workspace. It holds every member's
  WebSocket.
- **Jev**: the small model on OpenRouter that decides whether and how an agent
  replies.
- **stage**: one separate deployed copy of the Alchemy Stack, such as `prod`
  or a pull request preview. Only `prod` has a database and an address of
  its own, `https://work.zeke.so`.
- **release**: one version of the Mac app, built, signed with our Developer
  ID, notarised and uploaded by the Release workflow when a `v<version>`
  tag is pushed. See "Updates and releases" below.
- **feed**: `latest-mac.yml` at `macUpdateFeedUrl`, the file that names the
  newest release. Every installed app reads it to find updates.
- **release notes**: `release-notes/<version>.md`, what a release changed,
  in words for people; published beside the feed as `release-notes.json`.
- **custom emoji**: a workspace's own emoji (Settings › Emoji), written
  `:name:` in messages and reactions; some imported once from Slack. See
  "Custom emoji on the server" below.
- **Keep messages**: how long a workspace keeps its messages (forever by
  default), and a channel's own choice; older messages are deleted for
  everyone by the server's hourly sweep. See "Message retention on the
  server" below.
- **Zeke Sync**: the Slack app that keeps chosen Slack channels in step
  with a workspace. People who connect their own Slack accounts act as
  themselves; its bot (also "Zeke Sync", `SLACK_BOT=on` only) posts for
  people with no connected account, under their Zeke name and picture,
  never as itself, joining only linked channels, and reads those it is
  in for Zeke before people's tokens. Never call it "Zeke". See
  "Slack bridge on the server" below.

## How it works

The desktop app is Electron. Its window draws the interface and holds no
logins. Its main process holds one session token per signed-in account, one
WebSocket per workspace, and a local SQLite cache of messages. The runner is a
separate utility process.

The service runs on Cloudflare. A Worker serves the sign-in page, Better Auth,
invites, uploads, history and Slack events. A message is sent with a plain
request: the Worker checks the sender and saves it to Postgres through
Hyperdrive. Then it tells the workspace's room, one Durable Object per
workspace holding everyone's WebSocket, which tells the connected apps "this
channel has a new message"; the apps fetch it through the Worker. Queues and
Workflows carry Slack sync, notifications and Jev decisions. Files live in R2.

Under `alchemy dev` the database is Postgres 18 in Docker, which the Worker
reaches through the Hyperdrive resource's `dev` origin. The deployed `prod`
stage uses PlanetScale Postgres through Hyperdrive, and Alchemy applies the
migrations on deploy. Any other deployed stage has no database and reports
`database: "none"` from `/health`. One decision, `serverDatabase.ts`, says
which kind of database a Worker gets. `prod` deploys only from the Deploy
production workflow; see `docs/operations/production-deploy.md`.

The installed Mac app updates itself. The Release workflow, started by a
`v<version>` tag, uploads signed and notarised builds to an R2 bucket that
only the `prod` Worker reads; the Worker serves them, the download page
and the feed at `/download`. The app's main process checks the feed every
hour, downloads and checks an update (or, with automatic downloads off,
waits for the person to ask), and installs it only when the person
restarts. Settings › Updates shows where that is. See
`docs/operations/releases.md`.

Better Auth answers who a person is. Our own tables answer which workspaces
they belong to and what they may do there.

## Where code lives

A pnpm workspace run by Turborepo.

- `alchemy.run.ts`: the Alchemy Stack. It declares every cloud resource.
- `apps/desktop`: the Electron app, built with electron-vite. `src/main` is
  the main process, `src/preload` the bridge to the window, `src/renderer` the
  window, `src/runner` the runner. `src/ipc.ts` names the IPC channels and the
  `window.zeke` API, and `src/titleBar.ts` how the window's title bar
  reaches the page. `src/main/accounts` is sign-in and the signed-in
  accounts, `src/main/workspaces` their workspaces and the remembered
  selection, `src/main/members` the people and invite links of the selected
  workspace, `src/main/channels` its channels and the remembered channel,
  `src/main/messages` the messages of the channel on screen and sending
  them (`sendQueue.ts`, the rules of sending; `sendPauses.ts`, pausing
  a workspace's sends; `messagesState.ts` the state's shape;
  `messageLists.ts` the main list; `openThread.ts`, `threadLists.ts`
  and `threadLoads.ts` the open thread; `threadSeen.ts` marking the open
  thread seen; `unheldSummaries.ts` the summaries replies told of
  parents not held;
  `messageEdits.ts` editing the person's messages; `messageDeletes.ts`
  deleting messages; `messageReactions.ts` the person's reactions;
  `messageLinkPreviews.ts` the author's Remove preview and Show previews;
  `linkPreviewSwitches.ts` the workspaces' "Show link previews" switches;
  `changeCatchUp.ts` catching up changes to messages;
  `retentionChecks.ts` when the cache is held to "Keep messages";
  `messageViews.ts` messages as the window gets them;
  `latestKnown.ts` how far each channel has got; `loadFailures.ts` what a
  failed call says is gone),
  `src/main/live` the live connections (`LiveSocket.ts` is the only code
  that touches `WebSocket`), `src/main/cache` the local cache (the only
  code that imports `node:sqlite`; a lint rule enforces it; it imports
  from no feature folder, so `messageRuns.ts`, the rule of runs and of a
  thread's knowledge it shares with the messages, and `unsentMessages.ts`,
  the send queue, live there; `queueKeeper.ts` holds the queue in memory,
  `queueFiles.ts` reduces an account's files to it, `unsentRows.ts` reads
  its rows; `cacheMigrations.ts`
  holds the layouts, `cacheMessages.ts` the statements on message rows,
  `cacheSql.ts` what every statement module shares, `pendingRemovals.ts`
  the removals not done yet, `previewFiles.ts` the image previews kept
  beside the account's file, `retentionRuns.ts` the rule of a run past
  "Keep messages"), `src/main/invites` joining with an invite,
  `src/main/unread` the unread marks (`unreadLists.ts`, the rules;
  `Unread.ts`, the state and the calls; `slackReads.ts`, asking the
  server to read the person's cursors in Slack), `src/main/notifications` the
  desktop notifications and the Dock's badge (`notificationRules.ts`,
  the rules; `Notifications.ts`, the facts and the calls;
  `electronServices.ts`, Electron's `Notification` and the Dock),
  `src/main/notificationSettings` each account's notification settings
  (`settingsLists.ts`, the rules; `NotificationSettings.ts`, the state and
  the calls).
  What they share sits directly in `src/main`: `ServerApi.ts`, the server
  calls, and `serverRefusals.ts`, what it reads of our server's refusals;
  `channelKey.ts`, the key of a channel through an account;
  `coalesced.ts`, at most one more run of a load while one is out (`Live`,
  `Unread`, `Attachments` and `SlackReads` share it); `tokenDoubts.ts`, when calls go
  on by themselves with a token refused with a 401 (the send queue and
  the uploads follow it);
  `appLinks.ts`, which receives the app's links from the operating system,
  and `readAppLink.ts`, which reads them; `privateFile.ts`, which writes a
  file only this user can read; `appPage.ts`, which page and frame may call
  the main process; `appWindows.ts`, which reads Electron's real frames
  for that sender check and sends views to the window; `appIdentity.ts`,
  the bundle id and the installed app's name; `appMenu.ts`, the
  installed app's menu; and `windowFrame.ts`, the window's title bar on
  each platform. `src/main/appearance` is the theme chosen on this
  computer (`Appearance.ts`, the choice and its file; `appearanceIpc.ts`,
  the window's calls; `electronServices.ts`, `nativeTheme` and the menu's
  check marks). `src/main/macOptions` is Settings' "On this Mac"
  (`MacOptions.ts`, the login item and "keep running" with its file;
  `windowClosing.ts`, what closing the window does; `macOptionsIpc.ts`,
  the window's calls; `electronServices.ts`, the login item and the
  window). `src/main/composer` is the message box's choices on this
  computer, its formatting row shown or hidden (hidden until the person
  shows it; `formattingChosen` in the file says a `true` is their own
  choice), the emoji used last and
  the bar's quick reactions (`ComposerChoices.ts` with its file;
  `composerChoicesIpc.ts`, the window's calls; `electronServices.ts`,
  the window). `src/main/windowLayout` is the window's layout on this
  computer, in `window.json`: where the window opens (`windowBounds.ts`,
  the rules: filling the screen the first time, then where it was last,
  held inside a display that is still there), the sidebar's width
  (`src/sidebarWidth.ts`, its limits and the page argument that carries
  it before the first paint, as `src/titleBar.ts` does), the file
  (`WindowLayout.ts`), the window's call (`windowLayoutIpc.ts`) and
  `electronServices.ts` (`screen` and the window's moves). `src/main/attachments`
  is the files attached in the message boxes, uploaded as they are
  attached and sent with the message (`attachmentLists.ts`, the rules;
  `uploadFailures.ts`, what a failed upload means and the tray's words;
  `Attachments.ts`, the state, the uploads and the send;
  `uploadSweep.ts`, removing what nothing will send and the record's
  sweep; `unsentRemoval.ts`, the installation-wide removal;
  `uploadTokens.ts`, which token they call with;
  `attachmentSources.ts`, reading a file from the disk or pasted bytes;
  `attachmentsIpc.ts`, the window's calls; `installation.ts`, this
  installation's id; `electronServices.ts`, the file chooser and the
  window); see "Attaching files in the desktop app" below.
  `src/main/slackPictures` is the Slack pictures of people only in
  Slack, served through the same scheme (`SlackPictures.ts`), and
  `src/main/linkPreviewPictures` the pictures of link previews, likewise
  (`LinkPreviewPictures.ts`), both kept by the one picture memory of
  `src/main/pictureMemory/pictureMemory.ts` (the bounds, the memory, one
  request per picture); see "Link previews in the desktop app" below.
  `src/main/customEmoji` is the selected workspace's custom emoji
  (`CustomEmoji.ts`, the state, the actions and the images through the
  same scheme and picture memory; `customEmojiLists.ts`, the rules;
  `handedEmojiImage.ts`, reading the image the window hands over;
  `customEmojiIpc.ts`, the window's calls; `electronServices.ts`, the
  window); see "Custom emoji in the desktop app" below.
  `src/main/messageFiles` is the files of saved messages: their pictures
  through the app's own scheme and their downloads
  (`messageFileLists.ts`, the rules and the download's name;
  `MessageFiles.ts`, the state, the reads and the downloads;
  `fileStreams.ts`, reading a file's body; `fileProtocol.ts`, the
  scheme's answers; `downloadFiles.ts`, writing a
  download; `quarantine.ts`, macOS's quarantine mark;
  `messageFilesIpc.ts`, the window's calls; `electronServices.ts`, the
  scheme, the Downloads folder, Finder and the window); see "Files in
  messages in the desktop app" below. `src/main/workspaceStorage` is the
  selected workspace's file storage for Settings › Messages, read only
  while that section is shown (`workspaceStorageLists.ts`, the rules;
  `WorkspaceStorage.ts`, the state, the loads and "contact Zeke", which
  opens the one `mailto:` address; `workspaceStorageIpc.ts`, the window's
  calls; `electronServices.ts`, the window); see "The workspace's storage"
  under "Message files on the server" below. `src/main/messageRetention`
  is the window's "Keep messages" calls (`messageRetentionIpc.ts`, over
  `Workspaces` and `Channels`, whose setters answer `retentionSaves.ts`'
  shape); see "Message retention in the desktop
  app" below. `src/main/updates` updates the
  installed app
  (`Updates.ts`, the steps; `updateRules.ts`, which updates it accepts;
  `updater.ts`, what the steps ask of electron-updater; `updatesFile.ts`,
  `updates.json` (the automatic downloads setting and the version last
  welcomed); `updatesIpc.ts`, the window's calls; `ReleaseNotes.ts`, the
  release notes and "Updated to", from `bundledReleaseNotes.ts` and
  `publishedNotes.ts`, with `releaseNotesIpc.ts`; `electronServices.ts`,
  electron-updater and the window). See "Sign-in in the
  desktop app", "Workspaces in the desktop app", "Members and invites in
  the desktop app", "Channels in the desktop app", "Messages in the
  desktop app", "Sending offline in the desktop app", "Live delivery in
  the desktop app", "The local cache in the desktop app" and "Updates and
  releases" below. `scripts/` holds the Electron check, the
  cache benchmark, the packaged app's checks (see Commands) and the
  release scripts (`release-*`, with their rules in `release-rules.ts`,
  `release-markers.ts` for withdrawal markers, `release-served.ts`
  for what the server must serve and `release-notes-rules.ts` for the
  release notes, which `release-notes.ts` checks and builds),
  which `.github/workflows/release.yml` and `withdraw-release.yml` run.
  `electron-builder.ts` packages the macOS app, with `build/` (the
  icon's SVG source and the entitlements; `scripts/make-icon.ts`
  generates the `.icns`); see `docs/operations/packaged-app.md`.
- `apps/desktop/src/renderer`: the window. `theme.css` holds the design
  tokens, `components/ui` our own components, `components` the layout built
  from them. See "The window's components and tokens" below. The messages
  are `message-list.tsx` (the main list), `thread-panel.tsx` (the open
  thread) and `message-rows.tsx`, the rows both draw, with
  `message-actions.tsx`, the bar over a message and its More menu
  (shown on one row at a time, and kept out of sight on a row whose bar
  holds the focus: `lib/messageBar.ts` says which), and
  `message-edit.tsx`, editing a message in its place (its rules in
  `lib/messageEdits.ts`, the open edit box in `lib/useMessageEditing.ts`),
  and `message-delete.tsx`, deleting one (the confirmation and the failed
  line; its words in `lib/messageDeletes.ts`), and `message-reactions.tsx`,
  reactions (the pills, the bar's quick reactions, the list's one emoji
  picker and one tooltip, and the failed line; its rules in `lib/messageReactions.ts`; see
  "Reactions in the window" below); `lib/rowsBlocked.ts` says why Edit,
  Delete and reacting are off in a list;
  `lib/useListScroll.ts` is how both scroll, and `lib/threads.ts` the
  words about threads. `lib/mentions.ts` holds the rules of mentions in
  the window (how a token shows, what the text box sends, who the
  picker offers), `lib/mentionPeople.ts` the people at hand for
  them, `lib/mentionChips.ts` the box's chips to the caret and the
  clipboard, `lib/useComposerChips.ts` their handlers in the box,
  `lib/pickHistory.ts` the picks undo and redo bring back (in the box
  through `lib/usePickHistory.ts`),
  `components/mention-chip.tsx` a chip's one look and
  `components/composer-chips.tsx` the layer that draws them in the box;
  see "Mentions" below. `composer-lines.tsx` holds the lines under the
  message box (what holds its text back, and the quiet line). `lib/messageFiles.ts` carries a
  message's files to its row as one string, as its mentions are, and
  holds the rules of how a saved message lays them out. A saved
  message's files are `message-files.tsx` (its pictures and file
  cards), `message-video.tsx` (a video's tile and its player, with
  `components/ui/seek-bar.tsx` and `lib/mediaPlayback.ts`, the rules every
  player shares: how a time reads, one plays at a time),
  `message-audio.tsx` (a sound's row among the cards, that plays in
  place), `message-pdf.tsx` (a PDF's tile) and `pdf-reader.tsx` (the
  window's one PDF reader, its rules in `lib/pdfReader.ts`), over
  `lib/pdf.ts`, the one module that uses pdf.js, and its worker
  (`lib/pdfWorker.ts`, which loads `lib/pdfWorkerNetwork.ts` first, the
  guard of `lib/pdfWorkerGuard.ts`, and posts `lib/pdfWorkerSignal.ts`'s
  refusal when it fails), `image-viewer.tsx` (the large
  view), `message-files-provider.tsx` (the main process's files view
  and the window's one large view and one PDF reader) and
  `lib/useMessageFiles.ts` (the files view's store, read per file, and
  their contexts), with `lib/filesWidth.ts` (each list's measured column
  for its rows' estimate) and `lib/useReducedMotion.ts`; see "Files in messages in
  the desktop app" below. Custom emoji are `custom-emoji.tsx` (the
  leaves that draw a `:name:` in text, a reaction's face and the
  picker's cells), `emoji-settings.tsx` (Settings › Emoji),
  `lib/customEmoji.ts` (where text writes one, and the context the
  leaves read), `lib/emojiSettings.ts` (the section's words) and
  `lib/useCustomEmoji.ts`; see "Custom emoji in the desktop app" below.
  `lib/titleBar.ts` marks `<html>` with the
  title bar; see "The title bar on macOS" below. The message box is
  `message-composer.tsx`, with `composer-formatting.tsx` (its formatting
  row, shortcuts and link box), `composer-emoji.tsx` (its emoji
  picker) and `composer-emoji-suggestions.tsx` (the emoji after `:`); see "Formatting and emoji in the message box" below. Its files
  are `lib/useComposerFiles.ts` (a sending box's files and sending with
  them), `composer-files.tsx` (the "+", the tray, the lines under the
  box), `file-tile.tsx` (the tile and the saved message's card a file
  is drawn as, one face), `file-drop.tsx`
  (the drop areas over the list and the thread),
  `attachments-provider.tsx` (the main process's view, the pictures and
  previews, and the window's file drags), `lib/useAttachments.ts` (its
  contexts), `lib/fileWords.ts` (a file's type word, size line and
  middle-cut name), `lib/imagePreviews.ts` (an image's preview),
  `lib/pastedFiles.ts` (what a paste adds) and `lib/fileDrags.ts`
  (whether a drag brings files from outside); see
  "Attaching files in the desktop app" below. A message's link previews
  are `link-preview.tsx` (the cards, the skeleton, the author's ×, and
  the lists' `useListPreviewing`) with `lib/linkPreviews.ts` (the row's
  one string, the layout rule, the height estimate and the words); see
  "Link previews in the desktop app" below. Settings is a page of the
  window, not a dialog: `lib/useSettings.ts` opens and closes it (its
  rules are there), `lib/settingsSections.ts` lists its sections, and
  `settings-sidebar.tsx`, `settings-page.tsx` and `settings-rows.tsx`
  draw it; `updates-settings.tsx` is its Updates section,
  `notification-settings.tsx` its Notifications section (one part per
  account not signed out, since those settings are the account's),
  `messages-settings.tsx` the workspace's Messages section, in labelled
  groups ("Links": "Show link previews"; "Files": `storage-settings.tsx`,
  the storage's bar, its words in `lib/workspaceStorage.ts`; listed only
  for owners and admins: a section's `listedFor`; "History" between
  them: "Keep messages"), and
  `restart-to-update.tsx` the one Restart to update (the Updates card,
  the sidebar's `update-ready.tsx` and the account menu use it). The
  workspace's sidebar and main column stay mounted, `hidden`,
  underneath, so code in them that measures layout must cope with a
  size of 0 (`isLaidOut` in `useListScroll.ts`). The sidebar column's
  width is `lib/useSidebarWidth.ts`, changed by its edge,
  `sidebar-resizer.tsx` (a separator that takes a drag and the arrow
  keys).
- `release-notes/`: one notes file per released version; the app bundles
  them and each release publishes them. Their format is the header of
  `packages/shared/src/releaseNotes.ts`.
- `docker-compose.yml`: the local Postgres, on `127.0.0.1:54320`.
- `apps/server`: the Cloudflare Worker. `src/Server.ts` declares it for the
  Stack; tests call its handlers without Cloudflare. `src/Auth.ts` is the
  service that says who a request is, `src/betterAuth.ts` the one module that
  wraps Better Auth, `src/signInPage` the page a browser sees. See "Sign-in on
  the server" below. `src/live` is the room: `Room.ts`, the Durable Object;
  `roomRouting.ts`, its rules as pure functions; `clientMessages.ts`, how
  it reads an app's messages and limits their rate; `roomProtocol.ts`,
  what the Worker and the room exchange and what the room stores; and
  `cloudflareRooms.ts`, the `Rooms` service over the Durable Object
  namespace. `src/Rooms.ts`, `src/RoutingNotes.ts`, `src/tellRooms.ts` and
  `src/liveRoutes.ts` are the Worker's side. `checks/liveCheck.ts` proves it against `pnpm alchemy dev`
  (`docs/operations/live-check.md`). See "Live delivery on the server"
  below. `src/downloads` serves the download page, the release notes page
  (`releaseNotesPage.ts`) and the Mac app's files from the releases bucket
  (`releasesBucket.ts`), behind the `Downloads` service
  (`src/Downloads.ts`). Message files: `src/fileRoutes.ts`, the routes;
  `src/MessageFiles.ts`, their rows; `src/FileStore.ts`, the bytes'
  service; `src/files` its R2 bucket (`messageFilesBucket.ts`), the
  removal and the sweep (`fileRemoval.ts`) and the bodies' limits
  (`fileBodies.ts`). See "Message files on the server" below. Custom
  emoji: `src/emojiRoutes.ts`, the routes; `src/CustomEmoji.ts`, the
  service, its bytes in the same store (`customEmojiKey`) and its sweep;
  `src/slack/slackEmojiImport.ts`, the import from Slack. See "Custom
  emoji on the server" below. Keep messages:
  `src/messageRetentionRoutes.ts`, the routes;
  `src/messageRetentionSweep.ts`, the hourly sweep. See "Message
  retention on the server" below.
  `src/messageWire.ts` is a message as the routes answer it
  (`toMessage`). Link previews: `src/LinkPreviews.ts`, the service
  (reading pages after a write, serving pictures);
  `src/linkPreviewRoutes.ts`, its routes and the hook a send and an edit
  call; `src/linkPreviews` its parts (`publicFetch.ts`, its fetch, every
  hop checked; `dnsOverHttps.ts`, resolving a name; `pageHead.ts`,
  reading a page's head; `previewText.ts`, plain text;
  `slackUnfurls.ts`, Slack's unfurls). `src/live/windowLimits.ts` holds
  the rooms' one fixed-window limit, which reactions, link preview
  fetches, Slack download starts, asks of reads from Slack and email invites
  are configurations of. `src/email/` isolates transactional email sending
  (`Email.ts`, the service; `emailSetUp.ts`, the optional PostHog config;
  `postHogEmail.ts`, direct `fetch` to PostHog Transactional Email;
  `inviteEmailTemplate.ts`, the quiet HTML + plain-text invite email). See
  "Link previews on the server" and "Invites and roles on the server" below. The Slack
  bridge: `src/Slack.ts`, the service; `src/slack` its parts
  (`slackApi.ts`, the one Slack Web API module; `slackSignature.ts`,
  Slack's request signatures; `slackTokens.ts`, the tokens' encryption;
  `slackOAuth.ts`, the scopes and the authorize address;
  `slackSetUp.ts`, its four optional secrets and `SLACK_READ_MARKS`;
  `slackRoutes.ts`, the routes; `callbackPage.ts`, the page Slack sends
  the browser back to; `peopleRead.ts`, reading Slack's people;
  `slackUsers.ts`, a Slack user object read into what is kept;
  `peopleCursor.ts` and `channelsCursor.ts`, the tabs' cursors in the
  format of `pageCursor.ts`; `slackChannelsRead.ts`, reading Slack's
  channels; `slackInbound.ts`, the live queue's consumer of Slack's
  events; `slackOutbound.ts`, its consumer of the jobs Zeke's writes
  leave for Slack; `slackFiles.ts`, the file copy of Slack's files;
  `slackFileDownloads.ts` and `slackFileReaders.ts`, downloading a file
  left in Slack, and whose token reads it (its route is
  `src/slackFileRoutes.ts`);
  `slackReadMarks.ts`, its consumer of read marks, and the reads from
  Slack the desktop app asks for (`readFromSlack`);
  `slackBotMembership.ts`, putting the Zeke Sync bot in linked channels
  and reading where it is; `slackBotReads.ts`, its reads for Zeke in
  linked channels it is in (`readAsBot`); `slackModeratorDeletes.ts`,
  an owner's or admin's delete of another's message in Slack, before
  Zeke's; `slackIcons.ts`, the pictures
  of its posts (`GET /api/slack/icons/<token>`), fetched through
  `src/otherSiteFetch.ts`, the one loop of every fetch of another site
  (`followRedirects`, each hop checked) and on it the one fetch of a
  picture (Slack people's and link previews' too), and kept in
  `src/pictureCache.ts`, the one cache of other sites' pictures;
  `slackInbox.ts`, storing events, the inbox's sweep and the authors'
  rewrite's passes, spread into the service;
  `slackLiveQueue.ts`, the queue; `slackHistory.ts`, the history copy's
  steps; `slackHistoryQueue.ts`, its queue (and the file copy's);
  `slackWork.ts`, what the bridge hands both queues; `slackAutoSync.ts`,
  auto-sync of new channels; `slackDmSync.ts`, personal DM sync settings
  and OAuth scope helpers; `slackDmRules.ts`, pure DM parsing, activity
  sorting and removal target types; `slackDmDiscovery.ts`, per-person DM
  discovery, on-demand live DM discovery (`im_created`, `message.im`,
  `message.mpim`), boundary-read delegation and post-match promotion;
  `slackDmRemoval.ts`, batched history-queue removal of Slack-origin DM
  copies); `slack/manifest.yaml`, the Slack app's settings file;
  `test/fakeSlack.ts`, the local stand-in for Slack the tests use, and
  `test/slackTestTeam.ts`, the Slack routes' test harness. See "Slack
  bridge on the server" below. `scripts/devTunnel.ts`, `tunnelConfig.ts`
  (the config file and the redaction) and `tunnelChildren.ts` (the
  children, as process groups) are `pnpm dev:tunnel`.
- The server's database, in `apps/server/src`: `serverDatabase.ts`, which
  kind a Worker gets and how it connects in each phase;
  `DatabaseHyperdrive.ts`, the Hyperdrive connection;
  `productionDatabase.ts`, PlanetScale; `productionDomain.ts`, the public
  address. See "The production stage" below.
- `packages/shared`: the event Schemas both apps import, and the permission
  table (`workspacePermissions.ts`) that the server, `@zeke/db` and the
  window share. Files with a lowercase name and no Effect import, such as
  `workspaceNames.ts`, `channelNames.ts`, `messageText.ts`,
  `conversationTitles.ts` (a conversation's title, the one way both
  sides name one), `unreadCounts.ts` (the unread count's cap and its
  "99+"), `mentionTokens.ts` (the mention tokens of a message's text),
  `messageMarkdown.ts` (how the window reads a message's text, and so the
  one rule of where a token counts, `countedMentions`, and where each
  piece of formatting is, `formattingSpans`), `bareLinks.ts` (its bare
  URLs and bare domains, the latter by `topLevelDomains.ts`, IANA's list,
  which `scripts/generate-top-level-domains.ts` writes; see Commands),
  `markdownCharacters.ts` (the character rules both share),
  `mentionClaims.ts` (what a text claims to mention, through that rule,
  for the server and the window, and `plainMessageText`, a message as
  plain text for a notification), `notifySettings.ts` (the notification
  settings' values, defaults and words, for the database's checks, the
  Schemas and the window), `threadSummaries.ts` (how many recent
  repliers a thread keeps, and `threadHasNewReplies`, the one rule of a
  thread's "New"), `reactionEmoji.ts` (the one rule of a reaction's
  emoji, its loose shape on read, and the reactions' limits),
  `messageFileRules.ts` (message files' limits, kinds read from bytes,
  the name rule, and what the desktop app decodes for a preview),
  `storagePool.ts` (a workspace's storage pool, its words and the one
  contact address),
  `imageSizes.ts` (an image's size from its header, without decoding
  it), `linkPreviewAddresses.ts` (the one rule of what address a link
  preview may fetch), `linkPreviewRules.ts` (which links get a preview,
  their limits and one rule of an image's claimed size),
  `LinkPreviews.ts` (their Schemas; their paths are beside the
  messages' and workspaces'), `draftKeys.ts` (the one key of a message
  box's draft, for the main process and the window), `fileSizes.ts` (a
  file's size in words), `inviteEmails.ts` (email invite validation,
  normalization, list parsing and rate-limit constants),
  `uuids.ts` (the one UUID pattern), `messageRetention.ts` ("Keep
  messages": its choices, words and a cutoff for words only; its routes'
  Schemas are `MessageRetentionRoutes.ts`, a name of its own on a
  case-insensitive disk), `unsentMessages.ts` and
  `releaseNotes.ts` (the
  release notes' format and parser), are for the window to use
  without bundling Effect. `desktopDownloads.ts` holds the feed's address
  and every release file's name, which the server, the packager, the app
  and the release scripts all read. `PublishedReleaseNotes.ts` is the
  strict Schema of the published `release-notes.json`. `Slack.ts` holds
  the Slack routes' Schemas, `DesktopSlack.ts` the window's view of them,
  `slackBot.ts` the scope that invites the bot and where it stands in a
  linked channel, `slackIcons.ts` its posts' picture addresses, the
  token's shape and which pictures they may serve,
  and `desktopSlackLinks.ts` the app link that finishes a connection
  (`<scheme>://slack#code=…`), `slackPeopleLimits.ts` the People
  tab's limits and `slackChannelLimits.ts` the Channels tab's (with the
  words of "Needs attention"), `slackAutoSync.ts` auto-sync's states,
  limits and the held line, and `slackPictures.ts` a Slack author's
  picture address in the app's scheme and its limits, and
  `linkPreviewPictures.ts` a link preview picture's, and
  `customEmojiNames.ts` (a custom emoji's name rule, its limits and a
  custom reaction's form, `:name:`) and `customEmojiImages.ts` (what an
  emoji's image may be, read from its bytes), with no Effect import.
  `WorkspaceStorage.ts` holds the storage route's Schema and
  `DesktopWorkspaceStorage.ts` the window's view of it.
  `CustomEmoji.ts` holds the custom emoji routes' Schemas,
  `DesktopCustomEmoji.ts` the window's view of them, and
  `customEmojiPictures.ts` an emoji's address in the app's scheme, with
  no Effect import.
- `packages/db`: the only code that talks to Postgres. It holds the Drizzle
  schema, the committed migrations that drizzle-kit generates from it, and
  the database connection, and the routing notes of live delivery
  (`routingNotes.ts`), and what each person has seen of a thread
  (`threadReads.ts`), and message files' rows (`messageFiles.ts`, which
  says the rules and re-exports `messageFileUploads.ts`,
  `messageFileReads.ts` and `messageFileRemoval.ts`), and a workspace's
  file storage (`workspaceStorage.ts`: the pool's check and its read; the
  total is kept by a trigger), and a workspace's
  Slack connection (`slackConnections.ts`), the people read from its
  Slack (`slackPeople.ts`, the rows and their matches; `slackPeopleReads.ts`,
  reading them), its Slack channels (`slackChannels.ts`, the rows, the
  events and the Channels tab; `slackChannelReads.ts`, reading them),
  their links to Zeke channels (`slackLinks.ts`), and, for linked
  channels, the Slack events waiting (`slackInbox.ts`), Slack's messages
  (`slackMessages.ts`), their authors' rewrite (`slackAuthors.ts`) and
  each link's history copy (`slackHistory.ts`, with the band of sequences
  it writes into in `historyBand.ts`), what Zeke writes to Slack as a
  member (`slackOutbound.ts`) and the read marks it sets there
  (`slackReadMarks.ts`), and its reads of a person's cursor in Slack
  back into Zeke (`slackReadsFromSlack.ts`), and the Slack files of messages from Slack
  (`slackFiles.ts`), and the Zeke Sync bot's membership of linked
  channels (`slackBotMembership.ts`), and the tokens of its posts'
  pictures (`slackIcons.ts`), and auto-sync of new Slack channels
  (`slackAutoSync.ts`, the rules and linking; `slackAutoSyncHeld.ts`,
  held channels and the list; `slackAutoSyncRemoval.ts`, Undo and its
  removal; `slackAutoSyncMembers.ts`, a private auto-synced channel
  following Slack's members; `slackAccountOf.ts`, a person's connected
  account of a Slack workspace, asked one way; `slackAutoSyncRows.ts`,
  what the Channels tab says of it;
  `slackChannelSeen.ts`, a channel `channel_created` named;
  `slackLinkRules.ts`, the one rule of a link to an existing channel),
  and messages' positions by time
  (`messagePositions.ts`), and link previews (`linkPreviews.ts`, the
  operations and the pages' sweep; `linkPreviewRows.ts`, the stored
  column and its read; `linkPreviewUserReads.ts`, a person's count of
  fetches across workspaces), and custom emoji (`customEmoji.ts`; the
  import from Slack in `slackEmojiImports.ts`, its plan in
  `slackEmojiPlan.ts`), and personal Slack DM sync (`slackDmSync.ts`:
  workspace `allow_dm_sync` policy, per-person opt-in/stop/revocation in
  `slack_dm_syncs` and `slack_dm_sync_links`, and shared vs exclusive DM
  link ownership; `slackDmPlan.ts`: pure DM participant planning;
  `slackDmDiscovery.ts`: per-person discovery leases, on-demand active
  DM syncer lookup, self-DM -> notes
  space, existing-DM merging, privacy isolation via `pending_slack_dm`,
  and external/Slack-only participants; `slackDmPromotion.ts`: promoting
  matched teammates out of `conversation_slack_people` under lock;
  `slackDmRemoval.ts`: batched R2-safe tombstoning of Slack-origin DM
  copies and cleanup of empty Slack-created DMs), and "Keep messages" (`messageRetention.ts`: the
  setting, the estimate and the sweep's batches, sharing the delete's
  writes through `tombstoneRows` in `messageDeletes.ts`). It
  exports operations and keeps its tables private, so the checks of design
  decision 1 live in one place. Better
  Auth's tables live here too, and reach Better Auth only through
  `makeAuthDatabase`. The server imports it; the desktop app never does,
  because it talks to the server. `@zeke/db/testing` holds helpers only
  tests may import; a lint rule keeps it out of `apps/server/src`.
  Cloudflare resources such as Hyperdrive stay in the server and the Stack.

Workspace packages export TypeScript source, not builds. Whatever bundles
them must include them: the desktop main process and preload bundle every
dependency (`externalizeDeps: false` in
`apps/desktop/electron.vite.config.ts`), so the packaged app ships `out/`
and no `node_modules`, and the desktop app's dependencies are all
`devDependencies`, since electron-builder would copy any `dependencies`
into the app.

## Commands

Run from the repository root with Node 24.11 or newer and the pnpm version in
`package.json`.

- `pnpm db:up`: start the local Postgres in Docker and wait until it is
  ready. `pnpm db:down` stops it and keeps its data.
- `pnpm db:migrate`: apply the committed migrations to the development
  database, `zeke_desktop` on the local Postgres.
- `pnpm db:generate`: write a new migration after `packages/db/src/schema.ts`
  changes. Commit the result; do not edit a generated migration by hand. Data
  that existing rows need (a backfill) goes in a separate custom migration,
  `pnpm --filter @zeke/db exec drizzle-kit generate --custom --name=<name>`,
  whose SQL you write. Make it safe to run twice, and test it.
- `pnpm alchemy dev`: run the Worker locally at `http://localhost:1337`. The
  port is fixed; if it is taken, the command fails. It needs the local
  Postgres, and an Alchemy profile signed in to Cloudflare and Infisical.
- `pnpm dev:tunnel`: the same at the developer's own named Cloudflare
  tunnel, read from `~/.cloudflared/zeke-desktop-dev.yml` (or
  `ZEKE_TUNNEL_CONFIG`), with the tunnel beside it; `pnpm dev:tunnel:app`
  runs the desktop app against it. Opt-in, and it never prints the
  address. See `docs/operations/dev-tunnel.md`.
- `pnpm check`: format check, lint, type-check, tests and build, as CI runs
  them. The db and server test runs need the local Postgres up
  (`pnpm db:up`): their global setup connects before any test. They use
  their own database, `zeke_desktop_test`, which the db and server
  packages' Vitest global setups create and migrate
  (`packages/db/src/prepareTestDatabase.ts`), or one they create. They
  never use the development database, `zeke_desktop`: the test helpers
  refuse it (`refuseDevelopmentDatabase` in `@zeke/db/testing`). The setup
  drops and remakes `zeke_desktop_test` when it holds a migration that is
  missing from the folder or whose file changed. Every worktree shares it,
  so worktrees on different migrations remake it on alternate runs, not
  only when runs overlap; running again fixes a run that was cut off.
  Turborepo starts every package's tests at once (no `^test` in
  `turbo.json`), the database tests beside the desktop tests, whose jsdom
  workers fill every core: a database test of many serial round trips
  (a race run for twenty rounds, a loop up to a limit) takes several
  times longer there than alone, so give it `timeout * 3`. What keeps the
  run short, and must stay so:
  - The server, db and shared tests share each worker's module graph
    (`isolate: false` in their `vitest.config.ts`), so no test there
    mocks a module or stubs a global or an environment variable, and every
    spy is restored after its test. The desktop tests stay isolated:
    modules there keep state across files and tests mock modules.
  - A route test's server holds one database pool and one Better Auth
    pool for the test (`makeSignInServer`, with `makeScopedDatabaseForTests`
    and `makeScopedAuthDatabaseForTests`): the shipped per-request pools
    opened a Postgres connection per request, about 16,000 a run, and Postgres
    spent as much CPU on them as the tests did.
  - A plan test (`EXPLAIN`) runs in `atPlanDatabase`, a migrated database
    of its own, and calls `analyzePlanDatabase` before it explains. Never
    reindex or analyze the shared database for a plan: other files churn
    it, and plans flaked. Give a plan a fixture where the index it asserts
    wins clearly, not by a near tie that random ids can flip.
  - A test's bulk insert (`insertMessagesForTests` and the like in
    `@zeke/db/testing`) reads what it needs of `messages` once, in a
    `materialized` CTE, never in a subquery per inserted row: on the shared
    database such a subquery scans the whole table for every row whenever
    the statistics say `messages` is small, and seeding a copy-limit
    history of 10,000 rows took up to 40 seconds under `pnpm check` and
    timed out on CI (issue #41).
  - CI's runner has two CPUs, so Vitest's default (one fewer worker than
    CPUs) is one worker. The desktop tests take at least two; the server
    and db tests at most four, as they share the one Postgres. CI's test
    step keeps temporary files on tmpfs (`TMPDIR=/dev/shm`), where the
    cache tests' disk syncs cost nothing.
- `pnpm format`: rewrite files with Prettier.
- `pnpm typecheck`: TypeScript 7 through `effect-tsgo tsc`, which adds
  Effect's diagnostics (a floating Effect is an error). Settings live in the
  `@effect/language-service` plugin in `tsconfig.base.json`.
- `pnpm lint`: Oxlint with type-aware rules.
- `pnpm --filter @zeke/server live:check`: prove live delivery against a
  running `pnpm alchemy dev`; see `docs/operations/live-check.md`.
- `pnpm --filter @zeke/desktop dev`: run the desktop app. The first run
  downloads Electron.
- `pnpm --filter @zeke/desktop start`: build the desktop app and run the
  production build.
- `pnpm --filter @zeke/desktop electron-check`: download Electron, run
  the local cache's own tests with vitest under Electron's Node, then
  `scripts/electron-check.mjs` inside it as Node and as the main process
  (`node:sqlite` loads, the global `WebSocket`'s `headers`). CI runs it on
  Linux under `xvfb-run`.
- `pnpm --filter @zeke/shared generate:tlds`: write
  `packages/shared/src/topLevelDomains.ts` afresh from IANA's list of
  top-level domains (fetched), then run `pnpm format`. By hand, when the
  list should be brought up to date; not in CI.
- `pnpm --filter @zeke/desktop cache-benchmark`: time the local cache's
  statements on a file of a million messages spread over channels, plus
  one channel of a million messages in one run (`--messages`,
  `--channels`, `--huge`). Not in CI; run it after changing a cache
  statement.
- `pnpm --filter @zeke/desktop dist`: on a Mac, build the DMGs and the
  update zips, one per chip, in `apps/desktop/dist/` (`dist:dir`: the
  apps only). Signed ad hoc, with no feed and no update address, unless
  `CSC_LINK` or `CSC_NAME` names a Developer ID certificate: only such a
  release build has those. Not
  run on every push; the Packaged app workflow runs it when started by
  hand, and the Release workflow signs with it. See
  `docs/operations/packaged-app.md`.

## Non-negotiable design decisions

1. **Workspace isolation is ours.** Every stored row carries its workspace, and
   one access layer, `packages/db`, enforces it: an operation on a
   workspace's data takes the `WorkspaceMember` that only
   `findWorkspaceMember` builds, never a bare workspace id, and an operation
   on one channel's data takes the `ChannelAccess` that only
   `findChannelAccess` builds, never a bare channel id. Resolve the
   workspace, the member and the role from our rows and the session, whatever
   a WebSocket event or model output claims. One exception is the
   account's notification settings (`notification_settings`): they belong
   to the account, not to a workspace, so their row is keyed by the user
   alone, and only the session's user id reaches it
   (`packages/db/src/notificationSettings.ts`). Removing one's own unsent
   uploads in every workspace (`startRemovingUnsentUploadsOf`, behind
   `POST /api/me/unsent-uploads/remove`) is keyed the same way: only the
   session's user id, only that person's uploads not sent, and only those
   the calling app's installation started (`installation_id`, a random id
   the app made once, carrying nothing about the person or the machine,
   never logged or answered back). The last is the message
   files sweep (`markUnsentFilesRemoving`, `markFilesOfDeletedRemoving`,
   `listFilesToForget`, `forgetFiles` in `packages/db/src/messageFileRemoval.ts`):
   it acts for nobody, only on rows past a fixed age or of deleted
   messages, and answers ids only. So does the trigger that keeps a
   workspace's storage total (`workspace_storage`,
   `packages/db/src/workspaceStorage.ts`): it acts for nobody, on the
   workspace ids of the `message_files` rows a statement wrote; the
   total is read only with an owner's or admin's `WorkspaceMember`. The Slack connection's steps that start
   from a capability or a signed Slack event act only on our own rows
   (`packages/db/src/slackConnections.ts` lists them): spending an OAuth
   state and holding Slack's answer on that one attempt (the state is the
   capability), finding a finish code's workspace by its hash and the
   session's user id (the finish itself then takes the `WorkspaceMember`),
   marking tokens revoked (a person's, or the Zeke Sync bot's by its bot
   user) or the app uninstalled for the workspace whose
   connected row has the event's Slack team (the event's ids are lookup
   keys only), marking one account's token dead for Slack's answer to a
   call made with it (matched by that token's IV), and the workspace's
   bot token the same way (`markSlackBotDead`), reading the bot token of
   a connected workspace for a call that acts for nobody
   (`findSlackBotToken`) or whether it may read a linked channel it is
   in (`findSlackBotReader`), reading the picture behind a bot post's
   icon token for a public request (`findSlackIconPicture`: the token is the
   capability), queueing a token the
   callback did not keep, sweeping expired attempts, and claiming and
   settling the revocation queue (`slack_tokens_to_revoke`, which acts
   for nobody and has no foreign key: a queued token outlives its row).
   Reading a workspace's people from Slack acts for nobody
   (`packages/db/src/slackPeopleReads.ts` lists the steps): it takes a lease
   on, and saves pages for, a workspace id read from a connected
   `slack_workspaces` row, only while that row is still connected to the
   same Slack team, and answers ids and encrypted tokens only; a
   `user_change` or `team_join` event saves one person for the workspace
   whose connected row has the event's team, checked again under the
   workspace's Slack lock. Reading a workspace's Slack
   channels acts the same way (`packages/db/src/slackChannelReads.ts`
   lists its steps), and so does a channel event (`applySlackChannelEvent`),
   and the steps of a link's boundary (reading it after the link commits,
   and the hourly sweep's retry: `packages/db/src/slackLinks.ts` lists
   them), on an active link of a connected workspace by ids read from our
   rows. The message layer (layer 4) writes a Slack message into a Zeke
   channel only through a `LinkedChannel`, which only `findLinkedChannel`
   (`packages/db/src/slackLinks.ts`) builds, from an active `slack_links`
   row of a workspace connected to the event's team whose Slack channel is
   not deleted, archived or `gone`; the event's ids are lookup keys only.
   The Slack events waiting for that work
   (`slack_inbox`, `packages/db/src/slackInbox.ts`) are stored for a
   signed event's team and then worked for nobody, by row id, and the
   rewrite of a Slack person's messages after their match changed
   (`slackAuthors.ts`) acts for nobody, on people our own writes flagged.
   A link's history copy (`packages/db/src/slackHistory.ts`) runs for
   nobody, by the id of our own copy row its queue message carries, with
   a `LinkedChannel` built only from an active link of a connected
   workspace (`findLinkedChannelOfLink`), and holds and wakes stored
   events by their row ids under that `LinkedChannel`. What Zeke writes
   to Slack (`slack_outbound`, `packages/db/src/slackOutbound.ts`): a
   Zeke write inserts its job under its own `ChannelAccess`, with who it
   goes as decided there; the consumer's steps act for nobody on the ids
   of our own job rows its queue message carries, post only with the
   token of the job's author as the job's Slack user, or for a job of the
   Zeke Sync bot the bot's token while that bot is ready and still the
   job's Slack user (`findSlackJobToken`), read a bot post's author's name
   by the author id the job holds (`findSlackJobAuthorName`) and make
   their icon token with the `WorkspaceMember` built from it, and the echo
   checks take a signed event's `LinkedChannel`. The file copy of Slack's
   files (`slack_files`, `packages/db/src/slackFiles.ts`) acts for nobody,
   as the history copy does: on our own rows' ids its queue message
   carries, through a `LinkedChannel` built only from an active link
   (`findLinkedChannelOfLink`), writing a `message_files` row with no
   uploader. Slack's `file_deleted` and `file_unshared` find the file's
   messages in the workspace whose connected row has the event's team
   (`findSlackFileHolders`; the event's ids are lookup keys only), and
   each drop goes through that message's link the same way. Its uploads
   to Slack act for nobody too, claimed by the job's id
   (`claimSlackJobForUploads`). Downloading a file left in Slack
   (`packages/db/src/slackFileDownloads.ts`) takes the person's
   `ChannelAccess`; the other people's connected accounts whose tokens
   read it for them (the message's Slack author's, then the linked
   channel's readers) are chosen from our rows through that file's own
   active link, and Slack's `files.info` then decides what each may see. Read marks
   (`slack_read_marks`, `packages/db/src/slackReadMarks.ts`) run for
   nobody, by the ids of one person in one channel that the mark route's
   own queue message carries (or the sweep, from our rows), read that
   person's membership and own account again, and mark only with their
   token. The server's reads of a message's link pages
   (`packages/db/src/linkPreviews.ts` lists the steps) run for nobody, by
   the ids of the message the send or edit just wrote, on the
   workspace's own `link_preview_pages` rows (one workspace never reads
   another's), and answer links and states only; the picture route and
   the author's Remove preview take the reader's `ChannelAccess`, and
   the switch the `WorkspaceMember`. Their hourly sweep
   (`sweepLinkPreviewPages`) acts for nobody, on expired rows no message
   of their workspace links. A person's count of link preview fetches
   across workspaces (`link_preview_user_reads`,
   `packages/db/src/linkPreviewUserReads.ts`) is keyed by the user alone,
   as the notification settings are: only a message's author read from
   our rows or the session's user reaches it, and it answers yes or no.
   Auto-sync of new Slack channels
   (`slack_auto_syncs`, `packages/db/src/slackAutoSync.ts` lists the
   steps) links for nobody, on a workspace id read from our rows (a
   channel event's, a read's, the sweep's), only for a workspace
   connected now with its switch on, under the Slack lock, making the
   new channel and its link through the step a link by hand to a new
   channel takes (`createLinkedChannel` in `slackLinks.ts`), and reads
   routing notes for the people it put in it by that workspace id
   (`listRoutingNotesInWorkspace`); a signed `member_joined_channel`
   notes the connecting person's join (`joined`) for the event's team,
   and a signed `channel_created` saves the channel as
   `conversations.info` answered it (`saveSlackChannelSeen`; the event's
   ids are lookup keys only). An Undo's removal goes on for nobody, by
   the id of our own row (`continueSlackAutoSyncRemoval`), on a channel
   no one is in. A private channel auto-sync made follows Slack's members
   for nobody (`followSlackAutoSyncMembers`), on a workspace id read from
   our rows, only for people whose own connected account Slack says left
   or joined it. The switch, the list and every decision on a held or
   auto-synced channel take the owner's or admin's `WorkspaceMember`.
   Custom emoji (`packages/db/src/customEmoji.ts`) are listed, added,
   removed and served with the `WorkspaceMember`; turning a row the
   caller's own insert just answered `ready` or `removing`, and the
   emoji sweep, act for nobody by our own rows' ids. An import of
   Slack's emoji starts with the owner's or admin's `WorkspaceMember`;
   its steps and its sweep (`packages/db/src/slackEmojiImports.ts` lists
   them) act for nobody, by the id of our own import row its queue
   message carries, on that import's workspace's emoji only.
   "Keep messages" (`packages/db/src/messageRetention.ts`) is set and
   estimated with an owner's or admin's `WorkspaceMember` or
   `ChannelAccess`; its sweep (`listRetentionDueChannels`,
   `deleteExpiredMessages`) acts for nobody, on channel ids read from our
   own rows (a workspace or channel that chose to delete), deletes only
   what is past that channel's cutoff by Postgres' clock, read again under
   the channel's lock, and answers counts, changes and sequences only.
   Personal Slack DM sync (`packages/db/src/slackDmSync.ts`) is toggled
   per person with their `WorkspaceMember` (and workspace policy with an
   owner's or admin's `WorkspaceMember`). Its background discovery,
   post-match promotion and copy removal (`claimSlackDmDiscovery`,
   `saveSlackDmDiscoveryCursor`,
   `releaseSlackDmDiscovery`, `finishSlackDmDiscovery`,
   `markSlackDmPermissionRevoked`, `listDueSlackDmDiscoveries`,
   `listActiveDmSyncersBySlackIds`,
   `listKnownSlackPeopleByIds`, `listMemberActiveDmChannelIds`,
   `linkDiscoveredSlackDm`,
   `promoteMatchedSlackPeople`, `listWorkspacesWithPendingDmPromotion`,
   `listSlackDmRemovals`, `continueSlackDmRemoval` and
   `refuseSlackReadMarks(..., { isDm: true })`) act for nobody on `(workspaceId, userId)` or
   `workspaceId` read from our own rows, verify the active DM sync and
   workspace policy inside the locked transaction, and never cross
   workspaces or use another member's or the bot's token.
2. **Postgres is the single source of truth.** A room keeps only short-lived
   state such as who is typing. A room can be evicted from memory at any time
   while its WebSockets stay open, so it rebuilds what it needs when it wakes.
3. **A channel can move to its own room later.** Sequence numbers are per
   channel and issued by Postgres in the same transaction as the insert. The
   server tells the app where to connect. Channel logic is a self-contained
   unit inside the room.
4. **Logins stay where they belong.** Session tokens live in the main process,
   encrypted with the operating system keychain. People sign in to Claude Code
   and Codex themselves, in those tools; the app runs their existing install
   and stores nothing of theirs. Slack user tokens and the Zeke Sync bot's
   token are encrypted in the database.
5. **Effect on the server, in the main process and in the runner; plain React
   in the window.** Failures are tagged errors. Product rules ask for services
   and name no vendor; the Cloudflare implementations are Layers.
   Promise-based libraries (Better Auth, Slack, OpenRouter, the agent SDKs) are
   each wrapped in one module. Read the docs shipped in `node_modules/effect`
   before writing Effect code: this project uses Effect 4, and Effect 3
   patterns from memory are wrong here.
6. **One Schema per event.** The desktop app and the server import the same
   Effect `Schema` for everything they exchange.
7. **Official SDKs where one works on Workers.** `@openrouter/sdk`,
   `@anthropic-ai/claude-agent-sdk`, `@openai/codex-sdk`. Slack is the
   exception: we call its Web API with plain `fetch` in one Effect module,
   take types from `@slack/types` once the first typed call is written, and
   verify request signatures with Web Crypto.
8. **Infrastructure is the Alchemy Stack.** Every cloud resource is declared
   there, so a self-hoster's `alchemy deploy` creates what we run.
9. **Secrets live in Infisical.** The Stack reads them at deploy time and
   under `alchemy dev`: environment `prod` for the `prod` stage, `dev` for
   everything else. Alchemy signs in with the machine identity stored in the
   Alchemy profile (`alchemy profile edit --add Infisical`). No `.env` file
   holds a real value.
10. **Beta and release-candidate dependencies are pinned to an exact
    version** and updated on purpose: Alchemy 2 (`alchemy` and the
    `@alchemy.run/*` packages), Drizzle 1.0 (`drizzle-orm`, `drizzle-kit`),
    UI SDK. Better Auth (`better-auth`, `@better-auth/*`) is pinned the same
    way, because the sign-in page and the tables depend on its internals,
    and so is pdf.js (`pdfjs-dist`), because the text layer's CSS in
    `styles.css` is copied from it.

### The window's components and tokens

The window follows shadcn/ui's conventions, with UI SDK (`@ui-sdk/react`,
ui-sdk.dev) as the behaviour layer underneath.

- **Tokens use shadcn's names** (`--background`, `--primary`, `--sidebar`,
  `--radius` and the rest) so the app can be themed with tweakcn.
  `src/renderer/theme.css` has the shape of a tweakcn export for Tailwind 4:
  paste an export's `:root`, `.dark` and `@theme inline` blocks over it.
  Values come from the Paper design file. Tokens shadcn has no name for live
  in `styles.css`, where a paste does not delete them: the presence dots
  (`--online`, `--away`), the six avatar tints (`--avatar-1` to
  `--avatar-6`; `lib/avatarTint.ts` picks one from a person's user id, so
  never pick one any other way), the band behind the message whose
  thread is open (`--thread-tint`), the border a step darker than
  `--border` (`--border-strong`: the focused message box, and Send's icon
  while there is nothing to send) and the logo's clay (`--clay`: the dot
  that says an update is ready or available, `update-dot.tsx`, and the
  ready card's icon), which is also the colour of unread marks, with the
  text on it (`--clay-foreground`: a direct message's count, the rail's
  dot, the "NEW" line), and the mention chips and the band of a message
  that mentions the person (`--mention`, `--mention-chip*`,
  `--mention-solid*`, `--mention-band`; `mention-chip.tsx`), and the More menu's
  lighter shadow (`--shadow-menu-sm`, a `size="sm"` dropdown menu), and
  the dot of a link that works, such as Slack's "Connected"
  (`--connected`; `components/ui/status-dot.tsx` draws the three status
  dots, `connected`, `working` in clay and `attention` in
  `--destructive`), and a message video's scrims and control bar
  (`--video-scrim`, `--video-scrim-hover`, `--video-bar`, dark in both
  themes), and the part of a sound played (`--media-played`, the seek
  bar's card tone), and the PDF reader's stage behind its pages
  (`--reader-stage`), and the small grey Slack mark after a linked
  channel's name (`--slack-mark`), and the blue of links in a message
  (`--link`, also the focus ring of the message box alone, at 65%;
  every other focus ring stays `--ring`), the grey of a
  message's times and "(edited)" (`--message-meta`, a step quieter than
  `--muted-foreground` in dark, but not on a band's rows; never the
  placeholder's), the background behind the message under the pointer
  (`--message-hover`) and the pressed "Aa" (`--pressed`). The size of a
  message's text (`--text-message`, 15 on 22: the lists and the message
  box, through `messageListClass`; the rest of the window keeps the
  body's 14) is a theme value there too, and `lib/utils.ts` tells
  tailwind-merge about it, or `text-message` would read as a colour. The
  gap above an author's group is `messageGroupGap` (12) in
  `message-rows.tsx`, `pt-3` on the rows.
- **Dark mode is a `.dark` class on `<html>`** that follows the operating
  system. It is a class because theme exports put dark values under `.dark`.
  `public/appearance.js`, a classic script in `<head>`, sets it before the
  first paint; `lib/systemAppearance.ts` keeps it in step afterwards. The
  main process shows the window only once the page has painted. The
  person's choice (System, Light or Dark, in Settings' General section and
  the installed Mac app's View menu) never touches the class: the main
  process sets `nativeTheme.themeSource` to it before the window opens, so
  `prefers-color-scheme` answers with it. It is remembered per computer in
  `appearance.json` at the root of the user-data folder
  (`src/main/appearance`).
- **We own the components.** One file per component in `components/ui`, in
  shadcn's shape: its component and prop names, `cn()`, `cva` variants. The
  inside of each is written over UI SDK parts. Add a component when a screen
  needs it, modelled on shadcn's current one. The shadcn CLI cannot generate
  them: it targets Radix, Base UI and React Aria.
- **Only `components/ui` imports `@ui-sdk/*`**; a lint rule enforces it. If
  UI SDK proves unusable, the fallback is official shadcn on Base UI with the
  same tokens, files and names, so only the inside of each component changes.

UI SDK traps:

- It is a young beta. Read its docs and types in `node_modules/@ui-sdk`
  before using a part; shadcn's Radix selectors do not apply. State is
  `data-open` and `data-closed`, not `data-state`. Rendering as another
  element is the `render` prop, not `asChild`.
- Dialogs and tooltips do not portal. They render in place and go to the
  browser's top layer through the popover API, and UI SDK resets their inset,
  size, border and background. Position the content with our own classes.
- UI SDK parts set their own `data-slot` and ignore one passed in.
- It adds `<style>` elements at runtime, which is why the Content Security
  Policy allows inline styles. Its styles sit in the `ui-sdk` cascade layer,
  declared first in `styles.css` so our classes win.
- Fonts are bundled, and `assetsInlineLimit` is 0, because the policy blocks
  remote fonts and `data:` fonts.
- In jsdom tests, dialogs need the small shims in `installDialogShims()`
  in `test/fakeZeke.tsx`. The select's list and the dropdown menu work
  there with the same shims (the menu's arrow keys need
  `scrollIntoView`).
- A disabled menu item's reason goes in `DropdownMenuItem`'s
  `description` (a wrapping line under the label, read as the item's
  description), never in a `DropdownMenuShortcut`: a second column runs
  off the menu. The content keeps to `--available-width` and
  `--available-height`, and UI SDK flips and shifts it on screen
  (`collisionPadding`). Its typeahead matches the label alone (UI SDK's
  `label`): pass `label` on an item whose children hold more than its
  text, such as a `DropdownMenuShortcut`.
- An alert dialog's confirming button (`AlertDialogAction`) takes the call
  as its `action`: the dialog stays open, the button pending, until the
  returned Promise settles.
- The trigger menu (`components/ui/trigger-menu.tsx`, the mention
  picker and the emoji after `:`) opens on a typed trigger only for input a person made
  (`isTrusted`), which jsdom's and user-event's events never are: tests
  type through `@ui-sdk/core/testing`'s `mount(...).type` (see
  `test/mentions.test.tsx`). The text box's own key handler runs before
  the menu's, and its `preventDefault` skips the menu's, so a box that
  sends on Enter leaves Enter alone while the controller says the menu
  is open. Escape reaches the menu through the document, so nothing may
  stop it from bubbling; the thread panel, which closes on Escape, skips
  an Escape from the picker's text box while its list is open
  (`textarea[aria-haspopup="listbox"][data-open]`: the box keeps the
  Textarea's own `data-slot`).

### The title bar on macOS

On macOS the window hides its title bar (`titleBarStyle: "hidden"`): the
columns reach the top and the traffic lights sit over a strip at the top
of the rail and the sidebar (`app-shell.tsx`). Every other platform keeps
the native frame and gets no title bar option and no title bar argument
(`windowFrameFor` in `src/main/windowFrame.ts`). The traps:

- The page learns its title bar from a command-line argument
  (`webPreferences.additionalArguments`, read from `process.argv` in the
  preload, `src/titleBar.ts`), not from an IPC call, so the first paint
  already has the strip; an answer would arrive a frame late and shift the
  layout. `lib/titleBar.ts` sets `data-title-bar` on `<html>` and keeps
  `data-full-screen` in step; everything else is CSS in `styles.css` keyed
  on them, with no props.
- macOS hides the lights in full screen, so the strip closes there: the
  `inset-title-bar:` variant matches only an inset title bar out of full
  screen.
- A drag region (`window-drag`) swallows every click and hover inside it,
  whatever lies on top. The header at the top of the main column is one
  (the thread panel's is not: it sits under the channel's header, not at
  the top of the window); `styles.css` frees
  every button, link, field, tabbable element and element with a `title`
  inside one; anything else that needs a click or hover there takes
  `window-no-drag`.
  Every top-layer element in `components/ui` (dialog, alert dialog, menu,
  select list, popover, tooltip) carries `window-no-drag`, or a header
  under it takes its clicks; give a new one the class too. Drag regions
  apply only under `[data-title-bar="inset"]`: on a native frame nothing
  moves the window.
- While a dialog is open nothing on the page drags the window: a press
  on the strip or a header is a click outside the dialog, which closes an
  ordinary one. The traffic lights still work, and the next drag moves
  the window. Do not build a way around it.

### Closing the window on macOS

On macOS, with "Keep Zeke running when the window is closed" on (the
default, in `mac-options.json`), a close hides the window and the Dock
icon shows it again; off, closing the last window quits, as it always
does elsewhere. The rules are `windowClosing.ts`, wired in `index.ts`.
The traps:

- Nothing may stop a quit or an update's install. `before-quit` (⌘Q, the
  Dock, a logout) marks the app quitting; an install closes the windows
  without it, through Electron's `autoUpdater.quitAndInstall()`, which
  emits `before-quit-for-update` instead (`installingUpdate`). A close
  during either really closes.
- A full-screen window leaves full screen before it hides
  (`makeWindowHiding`): hidden at once, it leaves a black space. That
  hide stays pending until `leave-full-screen`, and showing the window
  meanwhile cancels it.
- The hidden window is the same page, still running: the live view, the
  timers and what the person typed are kept. Do not pause it. Anything
  that brings the window forward (the Dock, a link, a second copy, the
  menu's Settings… and Check for Updates…, a notification's click) uses
  `showAppWindows`, which shows a hidden one.
- The login item is macOS's (`app.setLoginItemSettings`), read back after
  each change and at each view; only the installed app sets it, since a
  development run would register the Electron binary.

### Sign-in on the server

Google is the only way to sign in. Better Auth runs in the Worker through
`@alchemy.run/better-auth`, one instance per request, with two plugins:
`bearer()`, so a session works as a browser cookie and as the desktop app's
`Authorization: Bearer` token, and the server side of `@better-auth/electron`,
which hands a browser sign-in to the desktop app.

- The rest of the server asks the `Auth` service who a request is, and never
  imports Better Auth. `GET /api/me` is the first route that uses it. It
  answers 401 `NotSignedIn` or 503 `SignInUnavailable`; a failed check is
  never a 401, because the desktop app forgets a token it is told is not
  signed in.
- `betterAuth.ts` serves an allow-list of Better Auth's routes. A route that
  is not on the list is a 404, so add a route there on purpose.
- Better Auth's tables are in `packages/db/src/schema.ts` with plural names.
  Better Auth refuses to run when a column it knows is missing, so the Google
  token and `password` columns exist and stay empty: hooks in `betterAuth.ts`
  clear Google's tokens before every write.
- The sign-in page (`/sign-in`) has no build step. Its script is plain
  JavaScript that repeats a few lines of the Electron plugin's browser client,
  and `test/signInScript.test.ts` fails when the plugin stops agreeing with
  it. Its stylesheet, `src/pageStyles.ts`, which the invite and download
  pages share, copies its colours from the desktop `theme.css`; change both
  together. Its header maps the page's own tokens (`--page`, `--field`,
  `--track`, `--track-chosen`) to the desktop ones.
- The pages' System, Light and Dark picker is `src/pageTheme.ts`, a classic
  script loaded before the stylesheet so a remembered theme applies before
  the first paint, with no inline script. Pages with no script of their own
  get neither it nor the picker, and follow the system.
- The pages' fonts (Geist, Geist Mono, Manrope, Latin only) are embedded as
  base64 in `src/pageFonts/fontData.ts`, written by
  `pnpm --filter @zeke/server embed-fonts` from the `@fontsource-variable`
  packages, with their OFL licences beside it. Their names carry their hash,
  which is what allows their year-long cache; a test fails when the data
  and the packages differ. The favicon (`src/pageIcon.ts`) has a `<style>`
  block, so it gets its own policy naming that block's hash; change both
  together (a test recomputes it).
- The code the page hands to the desktop app is the whole value of the
  plugin's cookie (base64url of `{identifier, state}`). The plugin's docs name
  the 32-character identifier inside it, which the server rejects.
- Only a Worker with a database has sign-in: the local one under
  `alchemy dev` and the `prod` one. It binds `BETTER_AUTH_SECRET`,
  `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` from Infisical (`dev` or
  `prod`). The local Worker uses `http://localhost:1337` as its address, the
  one registered with Google. Open the page on `localhost`, not
  `127.0.0.1`. `ZEKE_PUBLIC_URL` replaces that address, for reaching the
  Worker through a tunnel (see "Invites and roles on the server"). Any
  other deployed stage has no database, binds no secret and answers every
  sign-in route with 503.
- Tests create users and sessions through Better Auth's internal adapter, in
  test code only (`apps/server/test/testBetterAuth.ts`). Shipped code has no
  sign-in path besides Google, not even behind a development flag.

### Workspaces on the server

The routes are in `src/workspaceRoutes.ts`, which also matches the member
routes (`src/memberRoutes.ts`), the invite link routes
(`src/inviteRoutes.ts`), the channel routes (`src/channelRoutes.ts`,
which hands `channels/<channelId>/messages` to `src/messageRoutes.ts`)
and the conversation routes (`src/conversationRoutes.ts`) under
`/api/workspaces/<id>`. Every route that names a workspace gets its
member from `Workspaces.memberOf` in `src/Workspaces.ts`.

- "Does not exist" and "not a member" are one answer: 404
  `WorkspaceNotFound` with the same body, also for an id that is not a UUID.
  Never tell them apart. Checks run in this order: sign-in, then membership,
  then the body, then the role, so a person who is not a member gets 404
  even with an invalid body.
- Every route that changes something needs `content-type: application/json`,
  the body-less `DELETE` and leave routes included (`src/jsonRoutes.ts`). A
  browser cookie also signs a request in, and a page on another site cannot
  send that content type without a CORS preflight, which the server never
  grants.
- Success is 200, not 201: the desktop app reads a success's body only
  from a 200. A route's refusal (400, 403, 404, 409) must carry its tagged JSON
  body (`routeFailures`, statuses in `refusalStatuses`): without it the
  desktop app treats the answer as a proxy's page.

### Invites and roles on the server

- Who may do what is one table of pure functions,
  `packages/shared/src/workspacePermissions.ts`. `@zeke/db` asks it in every
  member and invite operation, a write after locking and re-reading the
  actor's row, so the role that counts is the one the person has at that
  moment; the window asks it only to choose which buttons to show. Change a
  rule there and in its test.
- A write locks at most one invite row first, then member rows in user id
  order: the lock order next to `lockMemberRows` in
  `packages/db/src/workspaces.ts`. A write that takes them the other way
  deadlocks with an accept of the same link.
- A guest's end date lives in the one check: `activeMember` in
  `packages/db/src/workspaces.ts`, by Postgres' clock. An expired guest gets
  the same 404 as any non-member, but still appears in the members list so
  an owner or admin can extend or remove them.
- `findInviteByCodeHash` and `acceptInvite` are the only operations that do
  not take a `WorkspaceMember`: the code is the capability. Only its SHA-256
  is stored (`src/oneTimeValues.ts`).
- An unknown, expired, revoked or used-up code gets one answer, 404
  `InviteNotFound` with the same body (`inviteNotFound` in `src/Invites.ts`).
  Never tell them apart. The one exception: an active member of the
  invite's workspace who accepts its code, live or dead, gets 200
  `alreadyMember: true` and nothing changes. It tells them only that they
  are in, which they know, and makes a retry after a lost answer harmless.
  Preview does not ask who is asking, so a dead code is 404 there for all.
- The shared link is `<public origin>/invite#<code>`: the code is in the
  fragment, so it never reaches a server log or a `Referer`. The invite page
  (`src/invitePage`) posts it to `/api/invites/preview` and opens the app at
  `<scheme>://invite#code=<code>`, choosing the scheme as the sign-in page
  does.
- The local Worker's public origin is `ZEKE_PUBLIC_URL`, default
  `http://localhost:1337` (`src/publicOrigin.ts`); the `prod` Worker's is
  `productionServerOrigin` from `@zeke/shared`, and it never reads
  `ZEKE_PUBLIC_URL`. It is
  Better Auth's `baseURL` and the origin of invite links. Better Auth trusts
  only that origin, so while it is set, open the sign-in page on it, not on
  `localhost`. See `docs/operations/two-computer-test.md`.
- **Email invites** (`POST /api/workspaces/<id>/invites/email`, up to 50
  addresses per batch, and manual `POST /api/workspaces/<id>/invites/<inviteId>/resend`)
  live alongside copyable links. Each recipient receives a single-use 7-day
  link (`workspace_invites.email`, checked by `workspace_invites_used_at_check`
  and `isSingleUseInvite`); the recipient's Google sign-in email does not have
  to match the invited address. Addresses already belonging to active workspace
  members are skipped and reported in `alreadyMembers`. Resend atomically
  revokes the old live email invite and creates a fresh row (with a fresh
  deterministic `Idempotency-Key: workspace-invite-<invite.id>`); only a role
  permitted by `canCreateInvite` for that invite's role may resend it. Every
  email is sent via PostHog Transactional Email (`apps/server/src/email/`) with
  `sensitive: true` and `tracking: { opens: false, clicks: false }` so no
  content is stored and one-time links are never rewritten; failed sends
  immediately revoke their freshly created invite rows (`revokeFailedEmailInvites`).
  Per-workspace sending is rate-limited durably in the room's Durable Object
  storage (`emailInviteLimit` in `windowLimits.ts`), and cross-workspace
  per-user sending is capped durably in Postgres (`emailInvitesPerUserWindow`
  in `packages/db/src/invites.ts`). When `POSTHOG_PROJECT_SECRET_API_KEY` is unset, the
  server starts cleanly with `emailEnabled: false` and refuses email invite
  routes with 409 `EmailInvitesDisabled`. See `docs/operations/email-invites.md`.

### Channels on the server

- The channel check is `findChannelAccess` in `packages/db/src/channels.ts`,
  and the server's is `Channels.accessTo` (`src/Channels.ts`), after
  `Workspaces.memberOf`. It re-reads the person's member row with
  `activeMember` in the same query, so someone removed, or a guest whose end
  date passed, is refused there and not in each route. That refusal is 404
  `WorkspaceNotFound`, which tells the desktop app to drop the workspace.
- A `ChannelAccess` says whether the person is in the channel
  (`isInChannel`) or only sees it because it is public and they are not a
  guest, and its `kind` (a conversation is a channel row too). Reading and
  posting messages are decided from it (see "Messages on the server").
- Every list and count of channels (`listChannelsOf`,
  `listPublicChannels`, member counts) holds only the kind `channel`;
  `GET public-channels` has its own Schema, `PublicChannelList`, so
  browsing can never carry a conversation.
- A channel the person may not see is one answer, 404 `ChannelNotFound`
  with the same body (`channelNotFound` in `src/Channels.ts`): one that does
  not exist, an id that is not a UUID, another workspace's channel, and a
  private channel they are not in, also for owners and admins. Never tell
  them apart. The channel check runs before the body. A taken name is 409
  `ChannelNameTaken` even when a private channel holds it, which does tell
  that the name exists.
- A channel write locks member rows (`lockMemberRows`), then the channel
  row, then reads or writes `channel_members`: the lock order next to
  `lockMemberRows`, extended.
- "general" is created with the workspace, in the same transaction. Every
  write that makes someone an owner, admin or member (`acceptInvite`,
  `changeMemberRole`) adds them to it in the same transaction
  (`isAlwaysInGeneral`). Nobody leaves or renames it. A guest is in it only
  if an owner or admin added them. The backfill migration gave older
  workspaces theirs.
- `channel_members` has a foreign key to the person's `workspace_members`
  row, on delete cascade: leaving or being removed from a workspace deletes
  their channel rows. A guest whose end date passed keeps them and gets them
  back when the date is extended; a new invite after that starts afresh and
  deletes them.
- `channel_members.notify` is the person's own notification setting of
  the channel or conversation (`usual` until set, kept like the read
  position), set by `PUT …/notification-setting` (`channelNotifyRoutes.ts`,
  `setChannelNotify` in `packages/db/src/notificationSettings.ts`) only by
  someone in the channel, and answered in `channel-sequences` in its one
  query. The account's settings are the `notification_settings` row of
  the user (none means the defaults), behind `GET` and
  `PUT /api/me/notification-settings` (`accountRoutes.ts`, matched by its
  exact path in `handleRequest.ts`); the `PUT` is one upsert. Neither adds
  anything to sending a message. `notify_reactions` ("Reactions to my
  messages") came later: a `PUT` may leave it out (an older app), which
  keeps the value stored, and the upsert names only the columns sent, so
  the Worker from before it, after a rollback, never resets it either
  (`SavedNotificationSettings`); an app whose server answered without it
  leaves it out of its saves until the person changes it (`saveRequestOf`
  in `settingsLists.ts`).
- `channel_members.last_read_sequence` is the person's read position
  (`packages/db/src/readPositions.ts` says the rules). Every insert into
  `channel_members` sets where it starts on purpose: a join, an add or
  "general" at the channel's latest sequence, read in the insert's own
  statement; a conversation at 0, or at the last copied sequence when
  adding people copies a history. A new insert must decide too.

### Messages on the server

- Reading and posting are decided from the `ChannelAccess` by
  `canReadChannel` and `canPostInChannel`: someone who sees a public
  channel without being in it reads it, and a post gets 403
  `WorkspaceActionNotAllowed`. Every operation in
  `packages/db/src/messages.ts` and `threads.ts` takes a `ChannelAccess`;
  `messageRows.ts` is how a row reads as a message, for both.
- A send always writes a `text` entry; besides its text, only
  `parentMessageId`, `alsoInChannel` and `fileIds` in its body count, and
  other fields are ignored. Only `addConversationPeople` writes a history
  line.
- A send locks the sender's member row, then the channel row, and gives
  out the next sequence under that lock, in the insert's transaction
  (`sendMessage` in `packages/db/src/messages.ts` says why). The
  `clientMessageId` makes a send happen once, and that check comes first:
  a retry gets the saved message whatever parent or flag it names.
- A reply is a `messages` row with a parent, one level deep, sent by the
  same `sendMessage`. Its parent's summary (`reply_count`,
  `last_reply_*`) is stored and written in the reply's transaction under
  the channel lock (`countReply`); never update it outside that lock.
  Every reply read carries its parent's summary through one join. The
  recent repliers, the replier's own `thread_reads` row and a row for
  each person the reply names by name are kept in that same statement
  (`countReply`): never write any of them elsewhere on a send.
- What each person has seen of a thread is `thread_reads`
  (`threadReads.ts` says the rules), read with every summary in the
  page's one statement by primary keys (`selectMessages`), never per
  message, and a thread page reads its parent's once for the page. A
  person follows a thread they started, replied in, or were named in (by
  name, never `@channel` or `@here`), as Slack does; opening one follows
  nothing: `markThreadRead` moves a follower's row forward only, never
  past the last reply, and writes nothing for anyone else
  (`following: false`, and no `ThreadRead`). A migration that changes
  either must keep the backfill's promise: nothing shows "New" because
  of a deploy.
- A parent that is not a message of this channel (another channel's,
  another workspace's, none, a hidden tombstone, and for the thread
  route a reply or a history line too) is one 404 `MessageNotFound` with
  one body (`messageNotFound` in `Messages.ts`). Never tell them apart. A reply
  to a reply or a history line is 403 `ReplyNotAllowed`, checked after
  the "join first" 403 for someone only viewing the channel.
- The newest and `before` pages hold main-list rows only (no plain
  replies), through the partial index `messages_main_list_idx`: every
  such query must repeat its condition through `isMainListRow` in
  `schema.ts`, or Postgres cannot use it. The `after` page holds every
  row but the hidden tombstones (below). A page chooses its rows from
  `messages` alone, bounded there, and joins authors and parents to
  those rows only (`selectMessages` in `messageRows.ts`), so the limit
  applies before the joins whatever Postgres guesses about them.
- Each page reads the channel's latest sequence first, then the rows at
  or below it, so the newest page's `latestSequence` is exact (the
  desktop app takes it as known up to there). Do not read it after the
  rows.
- Length counts UTF-16 code units, as the window does (`messageText.ts`).
- The send and edit routes take a 64 KiB body, every other route 4 KiB
  (`messageRoutes.ts`).
- Never log message text; `apps/server/test/messages.test.ts` checks the
  captured logs.
- Mentions are tokens in the text (`mentionTokens.ts`: `<@id>`,
  `<!channel>`, `<!here>`), counted only where the window shows one
  (never in code or after a backslash: `countedMentions` in
  `messageMarkdown.ts`, read through `mentionClaimsOf` on the server and
  in the text box), resolved from our rows when the message is
  sent (`packages/db/src/mentions.ts` says the rules): `messages.mentions`
  is what it shows, `message_mentions` who it counts for, one row per
  message and person; a message from Slack also keeps there the people
  only in Slack it names (`slackPeople`), who count for nobody (see
  "Mentions"). A text with no token adds no statement to the send;
  one with tokens adds at most one to resolve the people and one
  insert-select per kind of row. The route asks the room who is online
  (`Rooms.onlineUsers`) only for `<!here>` in a channel, before the send;
  a room that cannot say makes `<!here>` count for nobody, never fails
  the send. Reads carry each mentioned person's current name and whether
  the reader is mentioned, in the page's one statement (`selectMessages`).
  `channel-sequences` also answers `mentionCount`, counted through
  `message_mentions_count_idx` and capped like the unread count. A copied
  conversation history keeps `mentions` and writes no row. An edit
  resolves its new text the same way and adds or deletes only the rows
  that text changes (`rewriteMentionRows` says how), so a mention kept is
  never counted twice; each row it adds keeps the edit's change
  (`message_mentions.change`, null for a send's), which a read answers
  as `mentionChange`, so the app tells only the people that edit reached.
- Unread is worked out when listed, never kept on a send: the send path
  writes nothing for read positions. `channel-sequences` is the one
  source of read state (`lastReadSequence`, and `unreadCount`, counted
  in its one query through `messages_unread_idx`, the main list without
  the Slack history copy's rows, whose condition it repeats through
  `isUnreadCandidateRow`, capped at `unreadCountCap` by a `limit`);
  `GET channels` carries none. Only written main-list messages someone
  else wrote count (a deleted author counts as someone else, and a copied
  message never counts). `POST …/read` (`markChannelRead`) moves a
  position forward only, never past the channel's latest sequence, in one
  statement, for someone in the channel only. The count's `limit` bounds
  the rows that match, not those it walks past (the person's own, history
  lines): the desktop app keeps that walk short by marking the channel on
  screen once its position trails by `markTrailingAfter`, nothing unread
  or not (`packages/db/src/readPositions.ts` says why). The two fields are
  optional in `ChannelSequence`, so an app reads a rolled-back server's
  answer, with no read state.
- An edit (`PATCH …/messages/<messageId>`, `editMessage` in
  `packages/db/src/messageEdits.ts`) is the author's alone, asked of
  `canEditMessage` under the send's locks; it keeps nothing of the
  earlier text and moves no sequence, parent or summary. A not-found is
  the one `MessageNotFound` body, also for a deleted message. The
  author's own message that already holds the text sent is answered
  before the "in the channel" checks, as a send's retry is, never before
  not-found (a deleted message included) and not-author. Every change to
  an existing message (an edit, a delete, a reaction) takes the
  channel's next
  `change` under the channel lock (`latestChangeOf`, beside
  `latestSequenceOf`) and stamps the row; every query of changed rows
  repeats `isChangedRow` so `messages_channel_id_change_idx` serves it.
  Pages read `latestChange` before their rows (a thread page before its
  parent), and `?changedAfter=` reads the rows changed since, bounded by
  `messageChangesMaxLimit`.
- Deleting a message (`DELETE …/messages/<messageId>`, `deleteMessage`
  in `packages/db/src/messageDeletes.ts`, whose header lists what goes,
  what stays and so what a tombstone holds) keeps its row as a
  tombstone, so its sequence is never given out again and its `change`
  carries the delete; for a reply it works its parent's summary out
  again and stamps the parent too (`uncountReply`), under the send's
  locks. Who may is `canDeleteMessage`: the author always (even without
  the right to post), owners and admins in a channel, never in a
  conversation. A tombstone with no reply, and every deleted reply, is
  hidden: every page, a thread's parent, a new reply's parent and
  `markThreadRead` repeat `isShownRow` (`schema.ts`), and the unread
  count `isNotDeleted`, as filters beside `isMainListRow`, never in
  `messages_main_list_idx`'s condition; a page's limit then walks past
  hidden rows. Every read answers a tombstone with no author, text,
  mentions, edit, reactions or files (and `filesNotCopied` 0), whatever
  its row holds (`toChannelMessages`); only
  `?changedAfter=` and the delete's answer carry hidden ones, which is
  how an app learns to drop them (`isDroppedMessage`). Tombstones are
  kept for ever, so an app offline for any time still learns of every
  delete. A copy of a conversation's history made earlier by Add people
  is its own message: deleting the original leaves the copy.
- Reactions (`packages/db/src/messageReactions.ts` says the rules): a
  real change stamps the message with the channel's next `change` under
  the send's locks and nothing else (no text, `edited_at` or `edit_id`),
  so `?changedAfter=` carries it. A deleted message, even the tombstone
  shown for its thread, is the one 404 `MessageNotFound`. Reads take one
  primary-key range per page row, after the page's limit, and look up ten
  names per emoji at most (`reactionsOf` in `messageRows.ts`). Input
  takes the strict, canonical emoji rule (`reactionEmojiOf`: the route,
  the window's picker and bar, `composer.json`); what is read takes only
  its shape (`ShownEmoji`, no caps on the counts), so an emoji newer than
  an installed app's runtime never breaks its pages. A press of a pill
  is read too: the main process checks its shape only and leaves the
  rule to the route, so a pill of such an emoji still works. Under the
  channel lock a reaction runs `lockChannel`, one read of the facts and
  one write; the message is read back after the commit. Its notice says
  `reactionOnly`, so an app on screen reads it 1 to 2 seconds later, one
  read per window for a burst; what one reaction and a burst cost is the
  comment of `tellReactionChanged`. The room limits each member to
  `reactionToggleLimit` requests per `reactionToggleWindowSeconds` in a
  workspace, asked before the write (`Rooms.admitReaction`, in memory):
  past it, 429 `ReactingTooFast`. A room that fails or takes over a
  second to answer (a burst can queue it there, or get it reported
  overloaded) refuses with the same 429; only a room still on code from
  before the method (a deploy in progress, `isMissingRoomMethod` in
  `live/cloudflareRooms.ts`) lets the reaction through.
- A message's `position` is its place in the channel by time, fixed once
  written (`packages/db/src/messagePositions.ts` says the rules): odd for
  Zeke's own rows, taken under the channel lock from the end of
  `messages_channel_id_position_key` and clamped so a clock that goes back
  never gives one below the largest; even for Slack history copied at or
  before a link's boundary, below the link's place. The column is NOT NULL:
  every insert of a message sets one, by these rules and no other way.
  The migration that added it filled every row already there by the same
  rules (`message_positions_fill`). Accepted while production holds only a
  test workspace: in a deploy's few seconds an older Worker's insert,
  which sets no position, fails (the desktop app tries a send again), and
  rolling the server back below positions needs the column dropped first.
  Every position that crosses into JavaScript, a write's or a read's, goes
  through `checkedPosition`; a channel's largest, which is 0 for a channel
  with no message, through `checkedLatestPosition`.
- Reads by position are the desktop app's from 0.1.7: `positions=1` on the
  newest page, `beforePosition` and `afterPosition` (a 400 beside `before`
  or `after`), `positions=1` on a thread (still by sequence), a send; an
  edit, a delete and a reaction (`positions=1` alone or no query, anything
  else a 400); `?changedAfter=` and `channel-sequences`. They answer `position`,
  `parentPosition` and `latestPosition`, the largest read before the rows
  with the latest sequence (`readLatestPositionsByPosition`). The main
  list by position goes through `messages_main_list_position_idx`, whose
  condition every such query repeats (`isMainListRow`), and shows rows by
  `isShownInPositionsRow`. Unread, mentions, threads and read marks stay
  by sequence. Every answer by sequence stays exactly what it was, byte
  for byte (the desktop 0.1.6 reads them): add a key only by position
  (`toMessage` in `messageRoutes.ts`), and a notice's key only optional.
- A link to an existing channel writes its line: the band's top row as
  kind `slack-linked` with the Slack channel's name, still deleted, so
  pages by sequence never show it and nothing (edit, delete, reaction,
  reply, `?changedAfter=`) reaches it. Only pages by position show it, as
  the `SlackLinked` event, not deleted; an app before it refuses an event
  it does not know, so never send it by sequence. Each link activation
  writes one; a channel made by its link keeps the plain hidden row.
  `ChannelMessage` notices carry the channel's largest `position`.
- Removing a `messages` row runs the parent foreign key's cascade, one
  query per row, which scans the whole channel when Postgres' statistics
  are older than the channel: an operation that removes many rows must
  plan for it (the tests' clean-up, `deleteWorkspacesOfUserForTests`,
  runs `analyze messages` first). No shipped operation removes one.

### Message files on the server

What is stored where, the limits and the costs are in
`docs/operations/message-files.md`; the steps an app takes are the header
of `packages/shared/src/MessageFiles.ts`. The traps:

- Keep the order at the top of `packages/db/src/messageFiles.ts` in
  every path that writes or deletes bytes: a row before any byte, no byte
  for a row not `uploading`, bytes deleted before the row. A delete of a
  message marks its files `removing` and sets its `file_count` to 0 in the
  same transaction: a deleted row with a count above 0 is what the sweep
  takes for one a Worker from before files deleted.
- No foreign key may cascade a row away while its bytes are stored: a sent
  file's key refuses its message's deletion, and an unsent upload has no
  key to its channel or workspace. Code that ever deletes messages,
  channels, workspaces or users' files must remove their bytes first (the
  tests' clean-up deletes the rows, its store being in memory).
- A piece and a preview carry raw bytes, so their CSRF rule is
  `content-type: application/octet-stream`, never JSON: a page on another
  site cannot send it without a preflight. A piece streams to the store
  held to its exact length (`limitPiece`); never buffer one whole.
- A message's files are read in the page's one statement only for a row
  sent with some (`messages.file_count`): a send without files and a page
  of messages without files cost nothing more.
- Never log a file's name, bytes or id.
- A file's kind comes only from its first bytes (`detectFileKind`), and
  only PNG, JPEG, GIF and WebP are ever served inline; every download keeps
  `nosniff`, the sandbox policy and `private, no-store, no-transform`.
- A file is at most 1 GiB (`maxFileSize`, worded "1 GB": 128 pieces of
  8 MiB). Programs and installers are refused with 400 `FileTypeBlocked`:
  by name at the start (`isBlockedFileName`, before any row), and by the
  first bytes of piece 1 (`detectExecutable`: a PE header where `MZ`
  points, ELF, Mach-O), read before any byte is stored (`readHead`), which
  removes the upload with the removal's order; complete needs every
  piece, so no file is completed unchecked. The desktop app keeps such a file `blocked` (never uploaded,
  no Try again); from Slack it stays in Slack, reason `blocked`, never
  downloadable through Zeke.
- A video, a sound or a PDF (`media_kind`, also from the first bytes:
  `detectMediaKind`, the `mediaKinds` of `messageFileRules.ts`) is never
  an image `kind`: `kind` stays `null`, and its media rides in `media`,
  only by position, so an app before media shows the card it always did.
  Its own `content-type` (a video's and a sound's inline, a PDF's as an
  attachment) is answered only to `?media=1` (`fileMediaQuery`): 0.1.13
  and earlier take any type but the images' and octet-stream as a broken
  answer. Its length and page count are the uploader's claims, for
  showing only.
- Object keys are made from ids only (`fileKeys`), and each preview write
  has a key of its own: never write over bytes a row names. A removal
  deletes every key a file can have (`fileKeys(...).all`).
- A step that finds its row moved on reads the row again before deleting
  anything (`settleCompleted` in `fileRoutes.ts`), and a database failure
  deletes nothing: the update may have committed. A complete sent again
  answers the file while it is unsent.
- An unsent upload stays `removing` for `removalGraceMinutes` before its
  row goes, and a sent file's row until a minute after its start: the start
  rate counts rows.
- Upload limits are counted under the person's advisory lock
  (`lockUploadsOf`), and piece and preview writes are counted on the row
  before their bytes are stored: keep both when adding a write path.
- The workspace's storage (`docs/operations/message-files.md`, "The
  workspace's storage"; the header of `packages/db/src/workspaceStorage.ts`):
  `workspace_storage.used_bytes` is written only by the statement-level
  triggers on `message_files` (a row counts its claimed `size` from its
  insert until it turns `removing` or goes), never by code. A writer that
  adds a file checks the pool first (`checkStorageTakes`), locking the
  storage row last, after the person's upload lock; a statement that
  touches several workspaces meets their rows in id order. A full pool
  refuses an upload start (409 `StoragePoolFull`) and leaves a new Slack
  file in Slack (`pool-full`, downloadable). A new path that inserts
  `message_files` must check it too.
  The Slack file copy (`slackFiles.ts`) is the one writer with no
  uploader: its rows count toward nobody's limits, are bounded by the
  copy's own steps (one file a step, its size from `files.info`), and an
  unfinished one is an unsent upload the sweep removes a day later.

### Message retention on the server

"Keep messages" (issue #154): how long a workspace keeps its messages,
and a channel's own choice. The choices and words are
`packages/shared/src/messageRetention.ts`, the routes the header of
`MessageRetentionRoutes.ts` there, the rules the header of
`packages/db/src/messageRetention.ts`, the sweep the header of
`apps/server/src/messageRetentionSweep.ts`. The traps:

- `forever` is the default and is stored as null on the workspace; a
  channel's own choice (null follows the workspace, `forever` allowed) is
  only for the kind `channel` (a CHECK): conversations and notes follow
  the workspace. Only owners and admins choose and estimate
  (`canChangeMessageRetention`). `Workspace.messageRetention` and
  `Channel.messageRetention` (`own`, `keep`) are optional keys, and the
  list of choices is read strictly by installed apps: a choice added later
  needs a key of its own.
- Every cutoff is `now() - interval` by Postgres' clock, the intervals in
  one place (`retentionIntervals`); nothing computes a cutoff in
  JavaScript. A message goes by its own `created_at` (a copied Slack
  message's is its Slack time).
- A choice deletes nothing at once: the hourly sweep, run apart from the
  other sweeps, deletes batches of 200 per channel under the channel's
  lock, the least recently swept channel first, within 20 seconds a run.
  It reads the channel's choice again under the lock, so a choice made
  longer meanwhile wins. Its writes are a delete's (`tombstoneRows` in
  `messageDeletes.ts`, set-based for a batch: one change number per row
  in sequence order): tombstones with their mentions, reactions, previews
  and files (`removing`, which the storage trigger stops counting at once;
  bytes deleted after the batch within `retentionStoreCalls`, else by the
  files sweep). History lines are never deleted
  (`isRetentionCandidateRow`). A parent with replies stays "This message
  was deleted." until its last reply goes by its own age.
- The sweep's calls come from one budget a cron run shares with the files
  sweep (`hourlyCallBudget` in `sweepBudget.ts`, made afresh per run in
  `Server.ts`): the files sweep takes at most `sweepStoreCalls` of it, the
  retention sweep what is left, at most `retentionNoticesPerRun` notices
  and `retentionStoreCalls` store calls. It takes a batch only while a
  notice is left for it, so it never deletes untold and stops with work
  left instead. A notice that fails is logged and the sweep goes on
  (`noticesFailed`); apps read the channel's latest change again at their
  next live check or open. The other sweeps keep their own bounds outside
  that budget.
- Only in Zeke: the sweep never writes a `slack_outbound` job nor calls
  Slack. The Slack map keeps pointing at the tombstone, so Slack's later
  edits and reactions find it deleted and change nothing. Every Slack
  writer keeps a message by its own age (`isKeptAtSlackTs` over
  `retentionFloorMicros`, Postgres' cutoff): the live writer decides in
  `sendSlackMessage`, under the channel's lock, for every live path (a
  new message, an edit or reaction of one never stored, a parent read
  for its reply), answering `expired` (nothing written or notified); the
  history copy and the pickup in `writeCopied`. A young reply is kept:
  under a parent the sweep hid, which shows again as "This message was
  deleted." (`findSlackReplyParent`, the parent stamped with the next
  change, a quiet `MessagesChanged`); under a parent Zeke never held that
  is older than the cutoff, written first as a tombstone with no body
  (no text, author, files, reactions or previews) at its `ts`'s place
  and mapped (`parent-expired` and `saveSlackExpiredParent` live,
  `bodilessParentOf` in the copy and the pickup), never read from Slack.
  So the pickup, which lists a skipped row by its own `ts`
  (`keptAtSlackTs`), writes a young reply of an old thread once and never
  reads it again. The history copy never reads past the cutoff when it
  starts: a thread older than that comes only live, as one older than
  its 180 days.
- One quiet `MessagesChanged` per batch (`tellRetentionDeleted`): no
  `mentioned`, so nobody is notified; `countsChanged` with the largest
  sequence the batch took from a count as `deletedSequence`. What it costs
  the desktop app: a channel on screen reads one `?changedAfter=` page per
  batch; a cached channel is caught up into the cache by its own pass;
  apps whose read position is before that sequence ask for counts once.
  A first shortening of a long history is many batches over a few hours,
  each one notice.
- The estimate (`GET …/message-retention/estimate?keep=`) counts at most
  `retentionEstimateCap` messages, through `messages_retention_idx`
  channel by channel, and their files; past it, `capped`. A plan test
  holds the estimate and the sweep's list to that index.
- `messages_retention_idx` (`channel_id, created_at` over shown `text`
  rows) is built by its migration without `concurrently`, so it holds a
  lock on `messages` while it builds: fine while production holds only a
  test workspace (Drizzle cannot generate `concurrently`, and Alchemy runs
  each migration in a transaction, where Postgres refuses it). A later
  index on `messages` needs its own plan.

### Custom emoji on the server

A workspace's own custom emoji (Settings › Emoji, issue #99) and the
one-time import of the connected Slack workspace's. The routes and
Schemas are the header of `packages/shared/src/CustomEmoji.ts`, the rules
the headers of `packages/db/src/customEmoji.ts`, `slackEmojiImports.ts`
and `slackEmojiPlan.ts`, the import's steps the header of
`apps/server/src/slack/slackEmojiImport.ts`. The traps:

- Messages and reactions keep an emoji's name, never its image: text
  keeps `:name:` as written, a custom reaction is the string `:name:`
  (`reactionOf` in `reactionEmoji.ts`). So an emoji removed, or never
  imported, still shows as its name (the window's muted chip), and one
  added later under that name shows in what was written before. Never
  store an emoji's id in a message or a reaction.
- A name is 1 to 30 of `a-z`, `0-9`, `-` and `_`, never a standard
  emoji's (`customEmojiNameProblem`: `:smile:` stays Unicode), unique in
  the workspace with its aliases (the primary key of
  `custom_emoji_names`). 30, not Slack's longer limit, because `:name:`
  must stay within `maxReactionEmojiLength` (32): every installed app
  reads a reaction with `isShownEmoji`, which checks that length, and one
  longer would make them refuse the whole page. An older app shows a
  custom reaction as a pill of text.
- A reaction's input is strict (`reactionOf`); a custom one new to the
  message needs a ready emoji of that name in the workspace at the press
  (else 404 `CustomEmojiNotFound`, `ReactionEmojiUnknown`), while one the
  message already carries may always be added, so a name-only one counts
  with the others; taking one back is always allowed. It counts toward
  `maxReactionsPerMessage` and the room's toggle limit like any. In a
  synced channel a custom reaction goes to Slack only by a name Slack
  knows (`slack_emoji_names`, written by the import and kept when the
  emoji is removed in Zeke, so taking back a reaction that went to Slack
  takes it back there too), with the person's account; a Zeke-only one
  stays in Zeke and needs no account. The rule is by name alone: a Zeke
  emoji added by hand under the name of a removed Slack-imported one
  reacts in Slack by that name (Slack shows its own picture). After
  connecting another Slack
  workspace a kept name may be unknown there: Slack's refusal shows as
  "Not sent to Slack".
  From Slack, a custom reaction is kept by name (`reactionOfSlackName`).
- Bytes: the message files' store under `emoji/<workspace>/<emoji id>`
  (`customEmojiKey`), stored for a hand add and an import alike by
  `storeEmojiBytes` in `CustomEmoji.ts`, with a file's order: the row (`storing`) before any
  byte, `ready` after, a removal turning it `removing` (its names freed
  at once), the bytes deleted, then the row; the hourly sweep
  (`CustomEmoji.sweep`) takes a row left `storing` for 15 minutes and
  every `removing` one. No foreign key from `custom_emoji` to the
  workspace, as for an unsent upload: code that ever deletes a workspace
  removes its emoji's bytes first. The kind, size and sides come from
  the bytes alone (`customEmojiImageOf`: PNG, JPEG, GIF or WebP, at most
  256 KB and 512 pixels a side, never SVG). An upload is one request of
  raw bytes with `content-type: application/octet-stream` (the CSRF rule
  of raw bytes) and the name in the query.
- Who added an emoji (`addedBy`) is answered to everyone but guests
  (`canSeeCustomEmojiAdders`): a guest sees and uses the emoji, never the
  names behind them.
- The image route serves an emoji to every member, guests included, with
  `nosniff`, the sandbox policy, `same-origin` and `private,
max-age=31536000, immutable`: an id names one image for ever (a new
  image is a new emoji). Never write over a ready emoji's key.
- At most 2,000 per workspace (`maxCustomEmoji`), counted under the
  workspace's emoji lock (`lockEmojiOf`, after the actor's member row,
  advisory space 7303), being stored included. Everyone but guests adds;
  owners and admins remove any and import; a member removes their own
  (`workspacePermissions.ts`). Every change tells the room
  `CustomEmojiChanged` (apps read the list again); it notifies nobody.
- The import is one-time, pressable again (no `emoji_changed`, renames
  or removals followed: the owner's decision). Its `emoji.list` call is
  in the request, with the importing owner's or admin's own account,
  which needs `emoji:read`: an optional scope asked for only by their
  own connection made for it (`emoji: true`), so nobody else connects
  again and a Slack app whose settings lack it breaks nothing else.
  Without it the answer is 409 `SlackEmojiScopeMissing` saying who
  connects again, never an error; a pause in `slack_pauses` or Slack's
  429 is 429 `SlackEmojiTryLater`. The images are fetched in the
  background on the history queue (`{ slackEmojiImportOf }`), ten a step
  within 20 seconds, items leased by a materialized CTE (a derived table
  with `limit` and `skip locked` can lease more than asked), only from
  `emoji.slack-edge.com` (`isSlackEmojiAddress`; redirects by hand
  within it; 256 KB; no token). An emoji whose name is the workspace's
  own is left out (`clash`: Zeke's is kept); one already imported under
  that name is not counted, nor is one an owner or admin removed
  after an import (`slack_emoji_names.removed_at`, set by the removal:
  it stays removed), while one whose bytes failed to store or whose step
  stopped is tried again; an alias becomes
  another name of its emoji. `emoji.list` has no pages (Slack documents
  no `limit` or cursor for it): one call. A connection again by someone
  who granted `emoji:read` keeps asking for it, with or without
  `emoji: true` (`grantedScopes` of `startSlackConnectAttempt`), so it is
  never lost.
  The state is in Postgres, so a step that stops loses nothing: the next
  claim undoes or counts an item a step left with a row, and the hourly
  sweep (`sweepHistory`) sends an import that has not moved for ten
  minutes again.
- Never log an emoji's name, an address or an id;
  `test/customEmoji.test.ts` checks the captured logs.

### Link previews on the server

The server reads a message's link pages and serves their pictures; the
desktop app never fetches a page. The rules of what a message keeps are
the header of `packages/db/src/linkPreviews.ts`, the fetching the header
of `apps/server/src/LinkPreviews.ts`, the limits
`@zeke/shared/linkPreviewRules`, and running it
`docs/operations/link-previews.md`. The traps:

- Every address fetched, a page, each redirect (followed by hand, three
  at most) and each picture, passes the one rule,
  `@zeke/shared/linkPreviewAddresses` (`http(s)`, its default port, no
  credentials, no local or single-label name, no private, loopback,
  link-local, CGNAT, unique-local, multicast or reserved address, never
  Zeke's own zone, `zeke.so` and every name under it, derived from
  `productionServerOrigin`), is not the server's public origin's host or
  a name under it, and a name resolves (DNS over HTTPS,
  `dnsOverHttps.ts`) to public addresses only, every one of them, at
  every hop, through `publicFetch.ts` (on `followRedirects`) alone. Never
  fetch a preview's address another way. Our own addresses are refused
  because `caches.default` is shared with fetches of the same zone: a
  link or an `og:image` naming one could read what the server keeps for
  another workspace.
- The pictures' cache keys live under `pictureCacheOrigin`
  (`https://picture-cache.invalid`, `pictureCache.ts`), a host no request
  can name, for link previews and the bot posts' icons alike. Never key
  an entry by a real address.
- Which links get a preview is `linkPreviewUrlOf` in
  `@zeke/shared/linkPreviewRules`, for the database and the server alike:
  the address rule, then never a one-time link (`looksLikeOneTimeLink`: a
  path word such as `reset`, `login`, `invite`, `token` or `sso`, or a
  query or fragment key such as `token`, `code`, `sig`, `secret` or
  `ticket`, as a word of a longer one too),
  then normalised so one page is one preview (`https:` for `http:`, read
  over https only; no trailing dot on the host) before the cap of three
  counts it. A link that gets none is left out, as a refused address is.
  Someone's notes (a conversation whose people key names only them)
  keep no preview at all, decided by the send and the edit from the
  channel row (`linkPreviewUrlsIn`).
- A message's previews are `messages.link_previews`, set by the send's
  insert, an edit's update and the Slack writer, so a message without
  links costs nothing; a page's read is the workspace's
  `link_preview_pages` row, never shared between workspaces. Reads take
  both in the page's one statement, only for a row with previews
  (`linkPreviewsOf`), with the workspace's switch.
- `linkPreviews` is on a message only by position (`toMessage`): every
  answer by sequence stays byte for byte. A `LinkPreview.state` an app
  does not know breaks its page: a new state needs a new key.
- A send or an edit never waits: the reads run in the request's
  background (`Rooms.inBackground`, ten seconds; a page has five, a wait
  for another message's read four), for every message whose text has a
  link that may get a preview. Whether a page is read is the stored
  state's (`findLinkPreviewWork`), never what a read shows: a page never
  read, a read lost (out over a minute), or one expired (a day after
  ready, an hour after none) is read again, for a new message linking
  it; a message is never read again when someone views it.
- Each page is counted first against the message's author, and each
  picture the cache misses against its reader, in the room
  (`Rooms.admitLinkPreview`, `linkPreviewLimits` in
  `live/windowLimits.ts`, memory only, refusing when the room cannot
  answer), then, once the room lets it through, across all their
  workspaces in Postgres (`admitLinkPreviewUserFetch`, the same limits,
  one upsert, refusing when the database cannot answer). No Durable
  Object is keyed by person, and page reads are rare (a person's own
  links, a page a workspace has not read that day) and pictures counted
  only on a cache miss, so one row per person and kind costs little; the
  hourly sweep deletes rows whose window ended. That count is what
  bounds links that differ only in their query string, each its own
  page and picture. Over either limit a page shows no preview and a
  picture is not served, never a refusal of the message.
- The message then takes the channel's next change, and the room hears
  a quiet `MessagesChanged` (`quietChange` in `tellRooms.ts`:
  `reactionOnly`, no count, no notification); so do the author's Remove
  preview and Show previews and a change of Slack's unfurls, every one
  through `stampLinkPreviews`.
- `loading` lasts a minute at most (a read out, or a message written
  within the minute with no read yet), so a lost background read never
  leaves a placeholder.
- An icon is offered only when the page's `<link>` does not say, by its
  `type` or extension, that it is ICO or SVG, which the picture route
  never serves (`mayServeIcon`); any other that fails is the one 404,
  and the window falls back to the site's initial.
- A message from Slack has Slack's unfurls (its `attachments`,
  `slackUnfurls.ts`), never a fetch, and keeps them through a Zeke edit;
  its author cannot remove them (`canRemoveLinkPreview`). A Zeke message
  posted to Slack keeps Zeke's previews, whatever Slack unfurls there:
  edited in Slack, it gets its new text's links' previews, whose pages
  the live consumer reads in the background, never on its one lane
  (`previewsAfterSlackChange` in `slackMessages.ts`, the one rule of
  what Slack may write there).
  Slack's unfurl changes carry no version: the last one worked wins.
- The switch off answers no preview, reads nothing and serves no picture;
  a change tells everyone `MembersChanged`, so apps load the workspaces
  again. Known limit: turned on again, messages sent while it was off
  have no read and show none; nothing reads them afterwards.
- A page's head is decoded as the answer's `content-type` charset says,
  else its own `<meta charset>` or `http-equiv` in its first 1024 bytes
  (`metaCharsetOf`), else UTF-8, a label the
  runtime does not know passed over (`decodeHead` in `pageHead.ts`).
- The hourly cron's `LinkPreviews.sweep`, run apart from the other
  sweeps, deletes at most `linkPreviewPagesPerSweep` rows of
  `link_preview_pages` a run that expired over a day ago and that no
  message of their workspace links (`messages_link_previews_idx`, a GIN
  index of the messages with previews, whose condition the sweep
  repeats, with sequential scans off in its transaction: Postgres
  guesses `@>` matches one row in a hundred and would otherwise walk the
  messages for each page no message links; a plan test holds it); a row
  still linked is stamped (`sweep_checked_at`) so the next run looks at
  others. Tests keep it to their own workspaces
  (`sweepOnly`).
- Known limit: DNS rebinding. The fetch resolves a name again after the
  check, so a name whose answer changes between the two could lead it
  elsewhere; deployed Workers cannot reach private addresses, but under
  `alchemy dev` the developer's own network is exposed.
- Never log an address, a title or a page's text;
  `test/linkPreviews.test.ts` checks the captured logs.

### Conversations on the server

A conversation is a `channels` row of the kind `conversation` with a
`people_key` unique per workspace, so sending, history, live notices and
`findChannelAccess` serve it as any private channel.
`packages/db/src/conversations.ts` says the rest, and the rules are the
conversation functions in `workspacePermissions.ts`. The traps:

- `conversation_people` is its fixed set of Zeke members and stays when
  someone leaves; `conversation_slack_people` holds Slack-only
  participants (teammates not in Zeke and external Slack Connect
  contacts, never workspace members); `channel_members` is who can reach
  it now, put back by `restoreConversations` in every write that makes
  someone a member again — except rows marked `pending_slack_dm = true`
  (newly synced Slack DMs hidden from non-opted-in participants until
  they turn DM sync on or explicitly open a DM with those people). A
  deleted account takes its `conversation_people` row with it, so who a
  conversation is between, and whether it is someone's notes, comes from
  the people key (`splitPeopleKey`, `isNotes`), never from a count of
  rows; `people_key` encodes Zeke user ids and any `slack:<uuid>` entries
  for Slack-only participants (`conversationPeopleKey`).
- One that exists opens for whoever can reach it, whatever the rules say
  now (a guest who no longer shares a channel, a person who left); only
  a new one is checked. The actor is always in the set, so this tells
  nobody else anything.
- The list rule (`isListedFor`) and the routing-note rule (`isRoutedTo`)
  are in `conversationLists.ts`. A note names only the conversations the
  person opened or that have an entry: anyone may start one naming
  anyone, and a note rides in the live upgrade's header. So a start
  refreshes only the opener's note, and a send that saves a
  conversation's first entry hands the room everyone's note and tells
  them all to reload their list, and, in the same room command
  (`thenMessage`), the message again for an app that had it on screen
  before its note named it: two calls to the room can arrive in either
  order. If those notes cannot be read, the people of its key are told
  to reload all the same (`tellMessageSent`).
- `GET channels` and `channel-sequences` also answer
  `unlistedConversationIds`, reachable but out of the list, and only
  those with an entry, the routing note's bound (in practice: hidden;
  `listUnlistedConversationIds`, read through `Conversations.unlisted`
  alone): the desktop app must not take those for lost. A message queued
  on another computer for a conversation hidden while still empty is
  therefore marked gone there and waits in "Messages not sent"; opening
  the conversation again brings it back with Try again.
- The people picker (`listConversationCandidates`) adds everyone of a
  conversation the asker can reach that has an entry or that the asker
  created, of any size, since that conversation opens whatever the rules
  say now. An empty one someone else started adds nobody.
- A write locks the member rows of the whole set first, then (adding
  people) the original's row: the lock order next to `lockMemberRows`.
- A one-to-one whose other person left refuses new messages with its own
  403 `ConversationPersonGone`; the other rule refusals are 403
  `WorkspaceActionNotAllowed` with a sentence that never says who shares
  which channel.
- A shared history is copied with its threads in one statement
  (`historyCopy.ts`): rows get new ids, so each copied reply's parent
  must be the copy of its parent, never a row of the original; the
  composite parent foreign key `(parent_message_id, channel_id)` refuses
  one that is not. A copy's id is a name made from the new conversation's
  id and the original's (`copyIdOf`), so the statement needs no join of
  the copies to themselves, which Postgres runs as a nested loop over the
  whole history when it guesses the conversation small. The copy limit
  counts replies. No file is copied: every message is copied all the
  same, one of files alone with its empty text, carrying only how many
  files it had (`files_not_copied`, read as `filesNotCopied`).
- A reply is an entry like any other: it brings a hidden conversation
  back and moves it up the list. It can never be a conversation's first
  entry (its parent is there before it), so the first-entry path ignores
  it.

### Live delivery on the server

The wire format (notices, client messages, close codes, paths, limits) is
`packages/shared/src/Live.ts`, and the room's rules, with their reasons,
are the comment at the top of `src/live/roomRouting.ts`. Read both before
touching either side.

- The WebSocket carries short notices only, never text. The app reads
  through the ordinary routes, so every read passes the Postgres checks.
  Never make a notice the only path to data: one can be lost.
- The room is a routing hint, not an authority. Its routing note per
  person is read from Postgres (`listRoutingNotes`) on connect, after each
  write that changes it, and at every `live/check`, and the room closes a
  connection not checked within `liveCheckDeadlineSeconds`.
- Those reads race each other, so every note and every read after a
  write carries `readAtMicros`, the read's time by Postgres' clock in
  microseconds (milliseconds would make near reads look equal): the room
  keeps the newest note per person, and for someone it holds no note for
  it remembers for a while the newest read it saw (a removal, a write's
  read while they had no connection, their last connection's note when
  it closed), refusing a connect with a note read at or before it; a tie
  counts as stale. Anything new that hands the room a note must carry its
  `readAtMicros` through.
- A write's read is the only judge of who lost access: someone it finds
  with a note gets the note, even after a removal (they were invited back
  meanwhile). Notes and removals travel in one `NotesRefreshed`, so their
  order of arrival cannot matter; `AccessEnded` is only for a removal
  whose read failed.
- The rules are pure functions in `roomRouting.ts`, tested in
  `test/roomRouting.test.ts`. They return the same object for anything
  unchanged: `stateWrites` decides what `Room.ts` writes by identity.
- The room hibernates. `rebuildRoom` rebuilds it from each socket's
  attachment (2,048 bytes at most: no channel list there) and its storage.
  Rate limits are memory-only on purpose.
- The runtime answers `ping` without waking the room and notes when each
  socket last pinged (`getWebSocketAutoResponseTimestamp`). The room closes
  a socket silent for three heartbeats (`liveHeartbeatSeconds`) with
  `checkAgain` whenever it wakes, before each connect, and at an alarm it
  keeps at most five minutes ahead while it holds a connection; the alarm
  handler always sets the next alarm. That is how a sleeping laptop stops
  showing as online.
- A person's eleventh connection makes room by closing one of theirs with
  `tooManyConnections` (4004), which the app does not reconnect by itself:
  two healthy apps would otherwise push each other out in a loop.
- Only pass the room a workspace id read from our rows: an id names a room,
  and one from a request would create rooms at will.
- After a write, routes call `tellRooms.ts`, which never fails or delays
  the write: the reads it needs and the telling run together in the
  background (`Rooms.inBackground`, with a timeout, every failure and
  defect logged as a fixed sentence). Give that work only the services it
  uses, never the request's whole context: the request's scope may be
  closed by the time it runs. Never log an id or a notice there.
- The live routes take the session from `Authorization: Bearer` only, and
  drop cookies: a page on another site can open a WebSocket with them. The
  Worker strips credentials and any `x-zeke-*` header before forwarding the
  upgrade with the note (`live/roomProtocol.ts`).
- Sign-out (`handleRequest.ts`) reads the session before Better Auth ends
  it, then tells the person's rooms to close that session's sockets. The
  room remembers the ended session for `liveCheckDeadlineSeconds`, so an
  upgrade or a check the Worker authenticated just before the sign-out is
  refused when it arrives after.
- Presence notices can be lost too: every passed `live/check` sends that
  session's sockets a fresh `Hello`, which the app takes in place of what
  it knew. A guest is told `hidden`, never `offline`.
- A note keeps a person's conversations (`conversationIds`, only those
  they opened or that have an entry) apart from their channels
  (`channelIds`). Messages, typing (in the channel and in its threads)
  and list changes route on both;
  presence on `channelIds` only, so sharing a conversation never lets a
  guest hear more presence. A stored note without `conversationIds`
  decodes as none.
- A sent message's `ChannelMessage` also says who wrote it and whether
  it is in the main list (`authorUserId`, `inMainList`, from the saved
  message in `tellMessageSent`; never for a history line, nor for a
  retry answered behind the latest sequence), so an app counts it as
  unread without a request, and, for a message that counts as a mention
  for someone, for whom (`mentions`: the people named who got a row, and
  whether `<!channel>` or `<!here>` gave anyone one), never any text.
  `ChannelRead` goes to the reader's own
  connections only (`channelRead` in `roomRouting.ts`): nobody learns how
  far someone else has read. So do `ThreadRead` (a thread seen),
  `ChannelNotifyChanged` (a channel's own
  notification setting) and `NotificationSettingsChanged` (the account's,
  told to the room of every workspace of the person, read from our rows
  in the background, as sign-out does: `tellNotificationSettingsChanged`).
- An edit tells the room `MessagesChanged` (the channel's latest
  `change`), routed exactly as a `ChannelMessage`; it carries which
  message and who only for mention rows the edit added, and
  `mentionsRemoved` when it deleted one. A same text tells the message's
  latest change again, with who it newly mentioned read back from the
  rows that change added (`mentionRowsOfChange`), only when it is that
  edit retried: its request's `editId` (made per request by the desktop
  app, kept for Try again) is the row's `edit_id`. A same text with no id
  or another, and a message never edited, tell nothing: each telling
  makes apps ask for counts and can notify again. A deleted message is
  the one `MessageNotFound` to any edit, its retry too, told to nobody.
  A delete tells the same notice, never an id, with `countsChanged` (and
  `mentionsRemoved` when it counted as a mention) and the deleted
  message's sequence (`deletedSequence`), so only apps whose read
  position is before it ask for fresh counts; the author of a message an
  owner or admin deleted hears nothing more than anyone. A reaction
  that changed something tells the bare notice everyone in the channel
  hears, with `reactionOnly` (no mention, no `countsChanged`, no
  `deletedSequence`, never an emoji or an id); one that changed nothing
  tells nothing. The room also counts each member's reaction requests for
  the Worker (`admitReaction`, `live/windowLimits.ts`), in memory, as
  its rate limits are; a request it refuses writes and tells nothing. It
  counts each member's Slack file downloads the same way
  (`admitSlackDownload`, `releaseSlackDownload`,
  `live/slackDownloadLimits.ts`), and their asks of reads from Slack
  (`admitSlackReads`, only once an ask has a channel to read).
  Messages the Slack history copy wrote tell the same notice with
  `copied`, `countsChanged` and the lowest sequence written as
  `deletedSequence`, never a mention.
- A reaction added to someone else's message also names, in that same
  room command (`reacted`), the message's author, taken from the message
  the write read back after its commit, never from the request: beside
  the bare `MessagesChanged` everyone hears, the room tells the author's
  connections alone, those the change reaches, a `MessageReacted` (the
  message, the emoji, who reacted), for a notification. Never for a
  reaction taken back, the author's own, or a message that read shows
  deleted since. Whether the author wants it is their app's to decide:
  the cost is one more short notice to one person per reaction added.
- During a deploy an older Worker can call a newer room and the reverse.
  A field added to a room command reads as none when missing (`?? null`,
  or falsy as `reactionOnly`, in `roomRouting.ts`, with a test of each
  older shape), and a room ignores a command kind it does not know
  (`applyCommand`). Rooms before this rule (the code before `MessagesChanged`) take an unknown kind for
  `SessionEnded` of no session: nothing is delivered, and the apps' next
  check reloads what was missed.
- The room answers who is online (`onlineUsers`, `onlineUserIds` in
  `roomRouting.ts`) for a message's `<!here>`: the people with a live
  connection whose presence is `online`. It changes nothing in the room.
- Typing in a thread is a kind of its own (`ThreadTyping`), so an app
  that does not know it ignores it. The room cannot check the message id:
  it forwards it exactly as `Typing`, to the same people, throttled per
  connection and per channel and thread (`typingKey` in
  `clientMessages.ts`), so it never holds back the channel's typing.
- `Active`, `Away` and `Viewing` fan out or write attachments, so the room
  takes at most one of each kind per connection per
  `liveStateChangeIntervalSeconds` and ignores the rest
  (`clientMessages.ts`); the app sends them as state, re-sent once the
  interval has passed, and again after every passed `live/check`, since a
  network stall can bunch two so the room drops the second
  (`ownSignals.ts`). Do not re-send them on a timer of their own: each
  wakes a hibernating room.

### The production stage

`prod` is the stage at `https://work.zeke.so` (`productionServerOrigin`, the
only place the address is written). It deploys only from the Deploy
production workflow, a plan run then a deploy run of the same commit, as
the header of `.github/workflows/deploy-production.yml` and
`docs/operations/production-deploy.md` (with the costs and credentials)
explain. The traps:

- The database kind travels from the plan to the running Worker in the
  binding `ZEKE_SERVER_DATABASE`, never in a `Config`: Config values also
  come from the shell and the Stack's secrets, so a stray setting could
  give a Worker a database or move production to `localhost`.
- Only the `prod` deploy declares PlanetScale resources, so `alchemy dev`
  and other stages never ask for PlanetScale credentials (providers
  resolve them on first use). `productionDatabase.ts` is loaded only by
  the `import()` in the planning code of `connectServerDatabase`
  (`serverDatabase.ts`), which the Worker's bundle drops, so PlanetScale's
  code stays out of it: import the file from nowhere else in the Worker.
- Alchemy applies `packages/db/migrations` on every `prod` deploy, each
  migration in its own transaction, before the Worker is uploaded. Never
  edit or delete an applied migration: the deploy refuses. Every
  migration must also work with the Worker before it, since a rollback
  brings older code over the newer schema. Why the Worker waits is beside
  the `ZEKE_DEPLOYED_AFTER_MIGRATION` binding in `connectServerDatabase`.
- The server's database role reads and writes all data
  (`pg_read_all_data`, `pg_write_all_data`) and cannot change the schema.
  A migration that creates anything those roles do not cover (a function
  with `SECURITY DEFINER`, an extension) needs a decision first.
  Hyperdrive caching is off: Postgres is the source of truth for
  permission checks and read-after-write.
- Changing the database's region, replicas or CPU architecture replaces
  it, which `RemovalPolicy.protect()` and deletion protection refuse.
- The `prod` Worker runs next to its database (`productionWorkerPlacement`
  in `serverDatabase.ts`, a Cloudflare placement hint). Its region and the
  database's (`productionDatabaseRegion`) must move together, or every
  database call pays the distance between them.
- Only the `prod` Worker declares and binds the releases bucket,
  `zeke-desktop-releases` (`downloads/releasesBucket.ts`), chosen by the
  same `serverDatabase.ts` decision; every other stage answers 404 at
  `/download`. The bucket is protected and its lock keeps every
  `mac/Zeke-…` file for ever: R2 refuses to overwrite or delete one, and
  the bucket cannot be emptied while the rule exists.

### Sign-in in the desktop app

The main process starts a sign-in, opens the server's sign-in page in the
system browser, receives the one-time code back through a
`zeke-desktop://auth/callback#token=<code>` link (or pasted into the window),
and exchanges it at `/api/auth/electron/token` for a session of its own.

- Tokens never leave the main process. The window gets only the
  `AccountsView` Schema over IPC: names, emails, statuses and a notice. Every
  value the window sends back is decoded before use. Account calls are
  answered, and updates sent, only for the app's own page in the window's
  main frame.
- Several accounts are several tokens in `accounts.json`, each
  encrypted with `safeStorage`'s async API, on macOS and Windows only. On
  Linux tokens stay in memory for that run and nothing is written: Electron
  cannot tell a real secret store from its fixed-key fallback. The same
  happens anywhere the accounts file cannot be read, and the window says so.
  A change that cannot be written still holds for the run. A new token that
  cannot be encrypted is saved without it, so the next run asks for a new
  sign-in; a saved token that cannot be encrypted again keeps its old
  encrypted value in the file.
- Only a 401 from `/api/me` drops a token. A 503, a network error or a
  timeout keeps it and shows the account as not reachable. `Accounts` then
  checks the unreachable accounts again by itself, after pauses that grow
  to a minute (`recheckPause`), and at once on the window's focus
  (`Live.refresh`) or Try again, which restart the pauses. A token that
  answers for a different person shows the account as signed out for the rest
  of the run and is never checked or sent anywhere again; Remove forgets it
  on this computer only.
- Server answers can arrive late. `accountChecks.ts` keeps them per token:
  only the latest check of a token counts, and forgetting a token cancels its
  check. Sign-out removes an account unless a newer sign-in gave it a
  different token meanwhile.
- The server spends a sign-in code when it reads it. After a network error or
  a 503 the app keeps waiting for a retry; after a timeout or any other
  answer the person starts again.
- Sign-out forgets the account here even when the server cannot be reached
  or fails to end the session (Better Auth answers 200 either way); that
  session then ends when it expires.
- The app does not use the client half of `@better-auth/electron`: it runs
  only in Electron's main process type, calls the deprecated sync
  `safeStorage`, and keeps verifiers forever. `pkce.ts` and `ServerApi.ts`
  send the same request, and `test/ServerApi.test.ts` pins it.
- A development run (`dev` and `start`) uses the scheme `zeke-desktop-dev` and
  the server `http://localhost:1337`, or the origin in `ZEKE_SERVER_URL`
  when it is set (for a tunnel; see `docs/operations/two-computer-test.md`).
  It must pass the server's own rule for `ZEKE_PUBLIC_URL`
  (`packages/shared/src/serverOrigins.ts`); a value that does not leaves the
  app with no server and a notice saying why, never with `localhost` in its
  place. An installed build ignores it: it talks to
  `productionServerOrigin` and nothing else, so it cannot be pointed
  elsewhere at all.
  `serverAddress.ts` is the one place that decides. The address never comes
  from the window, a link or pasted text.
- `accounts.json`, `workspace-selection.json`, `channel-selection.json`
  and the `cache` folder are kept per server, so a token only ever goes to the server that issued
  it: every saved token is checked at start-up, and another server's 401
  would drop it. So is `installation.json`, the installation's id its
  uploads carry (`installationFilePath`), so each server gets an id of
  its own. The build's own server keeps them in the user-data folder;
  any other origin gets `servers/<hash>` there (`serverAddress.ts`). A run
  with no server sends no token anywhere. `appearance.json`, the theme,
  `updates.json`, whether updates download automatically,
  `mac-options.json`, whether Zeke keeps running with its window closed,
  `composer.json`, the message box's formatting row, recent emoji and
  reaction counts, and `window.json`, the window's size, place and
  sidebar width, hold nothing of an account's, so they sit at the root of the user-data
  folder for every server.
- Never put `productName` in `apps/desktop/package.json`: it names the
  data folder and Keychain item, so a development run would share the
  installed app's (`installedAppName` in `src/main/appIdentity.ts` says
  why).
- Link listeners are registered before `app.whenReady()`, because macOS can
  deliver `open-url` during start-up, and `safeStorage` works only after it,
  so early codes wait. The window opens before the saved accounts load,
  because decrypting them can wait for a Keychain prompt; account calls wait
  until they are ready. Windows and Linux deliver the link as a second copy's
  command line, which is why the app holds the single-instance lock. A
  development run on Linux may not get the link at all (no desktop entry is
  installed); the pasted code is the way in there.
- `appLinks.ts` receives sign-in links and invite links
  (`<scheme>://invite#code=<code>`) alike, with the same early
  registration, waiting and single-instance handling.
- Only these import `electron`: `index.ts`, `appWindows.ts` and
  `appLinks.ts` in `src/main`, and the `electronServices.ts` of `accounts`,
  `members`, `appearance`, `macOptions`, `updates`, `windowLayout`
  (`screen` and the window's moves), `attachments` (the
  file chooser), `messageFiles` (the scheme, the Downloads folder and
  Finder) and `notifications`
  (which brings the window forward through `appWindows.ts`); those of
  `workspaces`, `channels`, `messages`, `live`, `unread`,
  `notificationSettings`, `composer`, `slack`, `customEmoji`, `workspaceStorage` and `invites` reach it through `appWindows.ts`;
  `appMenu.ts` imports only its
  types. The rest of the main process code runs in tests with fakes, so
  keep Electron calls there.

### Workspaces in the desktop app

The window shows the workspaces of every signed-in account together, in the
rail. `Workspaces` in `src/main/workspaces` keeps them; `workspaceLists.ts`
holds its rules, and their reasons, as pure functions.

- A workspace call carries the token of an account that is `signed-in`, and
  no other: the server confirmed this run that the token answers for that
  person. A token that is `checking`, `unreachable` or answered for someone
  else could show another person's workspaces under this account. Showing
  the account's own cached list meanwhile is allowed: the cache file is
  the account's own (see "The local cache in the desktop app").
- `Workspaces` follows the accounts through `Accounts.follow`, called inside
  every accounts change, so it never waits for the server there. `Accounts`
  does not depend on `Workspaces`.
- A failed load, or an account the server has not confirmed, is not "no
  workspaces": the list it had stays. When no workspace is known, the main
  area then offers "Try again", never the "Create a workspace" screen. Try
  again first checks again any account the server has not confirmed;
  `Accounts` also checks an unreachable one again by itself.
- A 401 on a workspace call drops nothing here. It asks `Accounts` to check
  again, the one place that drops a token, and the same token is not loaded
  again by itself, so a server that disagrees with itself cannot loop.
- The selection is a pair of account and workspace, since one workspace can
  later be reachable from two accounts. What the view reports is computed
  from the lists and the remembered pair. `workspace-selection.json` is
  written only when the person selects, creates or joins, so an outage at
  start-up cannot overwrite the remembered choice.
- In `src/main/workspaces`, only `electronServices.ts` reaches Electron,
  through `sendToAppWindows` in `src/main/appWindows.ts`; the selection file
  needs only Node. The rest runs in tests with fakes.

### Members and invites in the desktop app

`Members` (`src/main/members`) follows the selected workspace through
`Workspaces.follow`, as `Workspaces` follows `Accounts`; `memberLists.ts`
holds its rules as pure functions. `Join` (`src/main/invites`) holds the one
pending invite. What all three need from an account's session is in
`src/main/accounts/accountSessions.ts`.

- The server decides who may do what. The window asks
  `workspacePermissions.ts` only to choose buttons; a refusal comes back as
  a notice.
- Every members call that changes something names the workspace it is
  for, and does nothing unless that workspace is still on screen: user ids
  are the same in every workspace, so a late click must not act on another
  one.
- A `WorkspaceNotFound` on any members call means the person was removed
  or their guest access ended: `Workspaces.workspaceGone` takes it out of
  the rail at once, and the notice says so. Leaving does the same without a
  notice.
- The full invite link exists only in the server's answer to the create.
  It is kept in memory to show once, never written anywhere.
- Email invites (`email-invites.tsx`, `sendEmailInvites`, `resendInvite`)
  show alongside copyable links for owners and admins. `listInvites`
  reports `emailEnabled` so the form falls back quietly to invite links
  when email delivery is not configured on the server; `emailInviteOutcome`
  carries the latest batch's sent, already-member, and failed addresses in
  memory and resets on workspace switch. Email invites appear in the live
  invites list with recipient email, **Resend** (when permitted and email
  is enabled), and **Revoke**.
- A guest end date crosses IPC as a calendar day (`CalendarDate`); the main
  process turns it into the end of that day in the computer's time zone.
- The pending invite lives in memory only and survives a sign-in. Its code
  never crosses IPC. A pasted link is read only for its code
  (`inviteCode.ts`); the app asks its own server about it, whatever server
  the link names.
- The members notice shows above every page, since it outlives the
  workspace it was about (being removed moves the selection on).

### Channels in the desktop app

`Channels` (`src/main/channels`) follows the selected workspace through
`Workspaces.follow`, like `Members`, with the same rules: only a
`signed-in` account's token, actions that name the workspace (and the
channel) and do nothing once it is off screen, late answers dropped, a
failed load kept as "unreachable" rather than "no channels", and a 401
handed to `Accounts`. `channelLists.ts` holds its rules as pure functions.

- The channel on screen is computed: the channel being viewed, else the
  one the person last chose in that workspace while they are still in
  it, else "general", else the first. The choices sit in
  `channel-selection.json` beside `workspace-selection.json`, per account
  and workspace, at most 100. It is written only when the person selects,
  creates or joins a channel, so an outage at start-up cannot overwrite
  it.
- An owner, admin or member can open a public channel from Browse without
  joining it (`viewChannel`): `viewedChannel` in the view, on screen but
  not in the list and never remembered. It ends when the person picks a
  channel of their own, joins it, switches workspace, or it is gone; a
  load that shows they joined it elsewhere remembers it as a join would.
  Its name comes only from the public channels list, so `refresh` loads
  that list too while a channel is being viewed; the room sends
  `ChannelsChanged` to non-guests viewing a renamed public channel.
- `Channels.follow` and `onScreen` are for services that follow the
  channel on screen, as `Workspaces.follow` is; `channelGone` and
  `workspaceGone` let them report what their calls found gone, so the
  notice is shown here.
- A `ChannelNotFound` takes the channel out of the list at once, the
  selection moves on, and the notice says so. Leaving does the same
  without a notice. A `WorkspaceNotFound` is handled as for the members.
- The list loads again when the workspace is selected, a channel is
  selected, Browse opens, after every action, whenever the window gets
  focus (`useChannels`), and when `Live` says the room reported a change,
  a live connection opened or a live check passed. Keep the focus reload:
  it heals a notice lost while the computer slept.
- The channels notice shows above every page, beside the members notice.
- A conversation is a `ChannelView` with `conversation` set, in the same
  list after the channels (`fromChannelList` in `channelLists.ts`), so
  selection, `Messages`, the cache, the send queue and `Live` handle it
  by its id with no second path. The channel actions do nothing for one
  in the main process too (`refuseForConversation`). Name one in words
  with `conversationTitle` or `placeNameOf`, never with a `#`.
- A refusal of the conversation rules shows the server's own sentence
  (`refusalSentence` in `ServerApi.ts`, the one refusal whose message is
  read). Starting a conversation needs the server; offline it says so
  and keeps nothing for later.
- Hiding a conversation takes it out here when the server answers
  (`ConversationHidden`, which carries no list), unless a list was put in
  place or a newer entry moved it while the hide was out (`hidesOut` in
  `channelLists.ts`): that answer can be older than what is on screen.
  Either way it loads the list again, numbered like any load. With an
  entry, its unsent messages keep waiting (it is unlisted, not gone) and
  sending one brings it back; hidden while still empty, it is in neither
  list, so its unsent messages are marked gone and show in "Messages not
  sent". With an entry, one refused there shows in "Messages not sent"
  with Try again and Delete while the conversation is out of the list on
  screen, decided from that list alone, so also offline from the cache
  (`isNotSentOutOfList` in `sendQueue.ts`).
- The window shows the two apart: every list of channels in it goes
  through `ordinaryChannels` (`renderer/lib/conversations.ts`), and words
  about either through `placeName` there. A history line is drawn by
  `HistoryLine` in `message-rows.tsx`, never as a person's message, and
  breaks message grouping (`messageGroups.ts`). The window offers
  "Message" only for people in `candidates`; the server still decides.

### Messages in the desktop app

`Messages` (`src/main/messages`) follows the channel on screen through
`Channels.follow`, with the channels' rules: only a `signed-in` account's
token, actions that name the channel, late answers dropped, a failed load
kept as "unreachable", and a 401 handed to `Accounts`. The traps, each
explained in the file named:

- Messages from the server enter the state only through `addMessages`,
  as a stretch with the span it covers; feed a new source through it
  (`messageLists.ts`). It feeds the open thread in the same step; a page
  of a thread enters through `threadAfterPage` (`openThread.ts`). Every
  function that records a load's answer returns the open thread's load
  to start with the state (an answer can leave it `stale`), and
  `Messages` starts it where it starts the other loads (`threads.start`).
- A run is a span of positions within which the app holds every
  main-list message (all but the plain replies), stored, not read off
  the messages: the main list has gaps, and the run's `last` can be past
  its last message. A position is a message's place by time
  (`Position` in `messageRuns.ts`), so Slack's history copied into a
  channel that had messages sits among them; it is never a sequence,
  which stays the read state's (unread, the "NEW" line, mentions, a
  thread's "New", notifications) and the cache row's key. Where they
  meet (runs and spans, thread knowledge and cursors, the latest
  positions heard, a notice's position, the run's `lastSequence`), each
  has its own branded type: never mix them. A message's own fields stay
  the wire's numbers, read through `positionOf`. Only a stretch that holds
  replies (a feed page, a send's answer) extends `last`; the newest page
  or a page before the run that reaches past it replaces the run
  (`joinRun` in `messageRuns.ts`). A page that says nothing is older
  claims from position 1, the channel's start. "How far the app knows"
  is the run's `last` (`knownThrough`), never the last message's
  position; a reload after a send looks after `last` (a feed page) so it
  never drops the history. A send's answer never replaces or starts a
  run, in the state as in the cache (`joinRun`). Beside the run is the
  channel's latest sequence when its `last` was read
  (`lastSequence`, the cache's `run_last_sequence`): a send that took
  the next one joins the run at once, up to its position
  (`sentStretchAfter`). One the run cannot take (there is none yet, or
  someone posted between) is left out and stays shown as being sent,
  in the queue but holding up nothing and counted nowhere as unsent
  (`savedNotShown` in `Messages.ts`), until a load brings the run there
  or its channel leaves the screen (the next open loads it); a load that
  fails leaves it shown for the next one, and it is never sent again.
  The view keeps it from the moment a page takes it out of the queue
  until the run reaches it (for a plain reply in the open thread, until
  the thread holds it), so it never vanishes for a frame nor shows
  twice.
- Every read the app makes of messages is by position
  (`listMessagesByPosition`, `positions=1` on a thread, a send,
  `?changedAfter=` and the catch-up's `channel-sequences`). A page with
  no `latestPosition`, or a message with none (an older server), fails
  as an unexpected answer (`positionedPageOf`): the load keeps the run
  and the cache, so the two numberings never meet. A copy read with no
  position (an edit's, a delete's or a reaction's answer) only ever
  stands for a message held, and keeps its position (`newerMessage`, the
  cache's `applyChange`).
- A channel opens with its cached newest page, then asks for what came
  after it (`startCheckForNewer`); so does the window's focus. Between
  those, `channelAdvanced` is the one way in for what the live connection
  says (a notice's `position`; one with none, an older Worker's, checks
  the channel on screen for newer messages), and `catchUpWorkspace`,
  after each open or passed check, for every channel's largest position
  in one request, whose answer also lowers a largest position (and
  latest change) heard before it went out and not raised since: a
  notice's number is only the room's word, and one too high would keep
  the channel catching up for ever (`settleLatestKnownOfWorkspace`).
  Catching up pages forward after the run's `last`, one load at a time,
  and loads the newest page instead once
  `maxCatchUpPages` pages in a row said more follow (`messageLists.ts`):
  positions are times, so a distance says nothing of how many are
  missing.
- A thread's knowledge is `[knownFrom, run.last]`, by position, decided
  the same in the state and the cache by `knowledgeAfterThreadPage`;
  the server pages a thread by sequence, so an older page asks before
  the first reply held (`ThreadCursor`), and claims up to just before its
  position: within a thread both are in the same order. A page that
  ends before the run's end joins only what is known, else it is
  ignored and the thread asks again (`stale`). For the open thread,
  every feed page that joins the run is known from where it read, with
  or without a reply of it, so a page read while the channel moved on
  still joins; the cache sets it only for the threads whose replies a
  page carries. A run replaced forgets it. A thread's summary moves only
  forward (a larger `lastReplySequence`), from any reply read, and a run
  replaced keeps the
  newer summary of a parent the old run held too (`withSummariesKeptFrom`,
  `keepNewerSummaries`): never take a summary because it arrived later.
  A reply whose parent the run does not hold keeps its summary while
  the run lasts, for a copy of the parent in a stretch read before that
  reply: one rule, `isLateSummary` in `messageRuns.ts` (with
  `maxLateSummaries`), for the state (`unheldSummaries.ts`) and the
  cache (`moveLateSummariesForward`).
  What the person has seen of it (`following`, `lastSeenSequence`) moves
  forward on its own, from any read, the mark's answer and the live
  `ThreadRead`, so an answer read before they opened the thread never
  brings its "New" back (`mergeSummaries` in `messageViews.ts`, and
  `seenForward` in the cache). The summary view's `hasNew` is worked out
  there by `threadHasNewReplies` alone, for the main list and the panel.
  A thread page whose latest sequence is past the run's end starts the
  catch-up, and an open thread that did not load tries again when the
  live connection opens or passes a check, or the window gets focus
  (`threads.retry`); a failed load itself starts nothing
  (`finishThreadLoad`), but leaves the thread `stale`, so the channel's
  next answer loads it too: a saved reply waits, shown, until its open
  thread holds it. A thread the server did not find is never asked
  for again that way, only when the person opens it again, a page
  brings its parent (`threadAfterStretch`), or its run is replaced.
- The open thread is marked seen by the facts that mark a channel read
  (`Unread.watched`, followed through `Unread.followWatched`, so
  `Messages` depends on `Unread` and never the other way); the rules are
  at the top of `threadSeen.ts`, settled in every change of the state
  (`settleThreadSeen`), only for a thread the person follows, and only
  once the thread's replies are loaded and not `stale`. A
  mark shows at once as an overlay (`threadMarks`), so a failed post
  undoes itself; it waits for the next trigger (a newer reply, focus or
  the page shown again, another thread opened), never a loop. The mark's
  answer and a `ThreadRead` from another computer also move the cached
  parent (`Cache.saveThreadSeen`), on screen or not: a channel opened
  from its cached run asks only for what came after it, so a stale seen
  position there would bring "New" back. A `ThreadRead` lost while the
  app slept heals through a read: after each live open and passed check,
  and after its catch-up, the channel on screen reads its newest page
  again for its thread summaries alone (`refreshThreadSummaries`, one
  request), which heals the threads of that page (and the open thread's
  parent when it is among them). The page never enters as a stretch: a
  newest page past the run's end would replace the run and drop the
  history loaded before it. A channel not on screen heals at the first
  open or passed check while it is on screen.
- From send until saved, the main process owns a message's text and
  makes its `clientMessageId`; the window never gives one. Try again,
  `retryUnsentMessage`, is the only way to send a message that was not
  sent again with its id; every send of text is a new message
  (`sendQueue.ts`). See "Sending offline in the desktop app".
- A link opens only if `safeLinkUrl` allows it, asked in the window and
  again in the main process (`messageLinks.ts`). A bare domain
  (`zeke.so`, `bareLinks.ts`) is a link to
  `https://` and the domain under that same rule; its top-level domain
  must be on IANA's list and not one that reads as a file name
  (`fileLikeTopLevelDomains`), and it is never one in code, an email
  address (also past formatting markers: `a@**zeke.so**`), a path, or
  beside a letter or a combining mark (`isWordOrMark`, the bare links'
  own: emphasis keeps `isWordCharacter`). Bare URLs and paths leave out a
  sentence's closing quotes, `…`, `。` and unbalanced `)`, `]` and `}`
  (`bareUrlEnd`). It goes to Slack as the text typed
  (`zekeTextToSlack`), so a post reads back as it was written.
- Never log a message's text, a parent's excerpt or a link;
  `test/Messages.test.ts` and `test/Threads.test.ts` check the captured
  logs.
- Message text reaches the page only through `MessageText`, never as
  HTML, and a parent's excerpt only as a text node (`withExcerpt` in
  `renderer/lib/threads.ts`); rows are `memo` components of plain values,
  with no virtual list (`message-rows.tsx`). Whether an excerpt was cut
  is a field (`parentExcerptCut`), decided by `excerptOf` in
  `messageText.ts`, which cuts as Postgres' `left()` does; never guess it
  from the excerpt's length.
- The window keeps no state about the open thread: the panel draws
  `channel.thread` and is keyed by it, so the checkbox and the text box
  start afresh per thread, and a view about another channel shows none.
  The main list and the panel draw the same rows (`message-rows.tsx`);
  what differs is passed in (`RowThread`, `noThread`), never a check of
  which list a row is in. A thread's text box is `MessageComposer` with
  `reply`, its draft kept apart (`draftKeyOf`).
- A history line ("Ada added Linus") is a message with `event` set and
  empty text, with a sequence of its own: it enters through
  `addMessages` like any other. So does the line of a Slack link to a
  channel that had messages (`SlackLinked`, only in reads by position),
  which the window draws as `SlackLinkedLine` ("Linked to Slack #general
  on 5 June", the day in the person's words; "… automatically on …" for
  a channel auto-sync made, the event's `automatic`) at the link's place;
  "History from Slack" is drawn once, above the oldest copied message
  loaded (`layoutMessages`). Copied history keeps each
  `clientMessageId`, so one can be in two channels: never key anything
  by it alone across channels.
- Of two copies of a message, the one with the larger `change` (0 for
  never) is the newer, wherever it comes from (`newerMessage` in
  `messageViews.ts`, the cache's `insert`): never take a row because it
  arrived later. A thread's summary moves forward only (a larger
  `lastReplySequence`), never to a last reply known deleted, and goes
  back only once the last reply it names is known deleted (the state's
  `dropped`, the cache's tombstone rows): a parent's `change` counts
  edits and deletes, not replies, so a copy with a larger one can be
  older than a reply read since. One rule, `summaryGoesWhole` in
  `messageRuns.ts`, decides for both. A plain reply, whose excerpt is
  drawn nowhere, holds none (state and cache); after an edit or a delete
  of a parent, every reply of it shown in the main list takes its new
  excerpt (none for a deleted parent), and a reply read again takes the
  excerpt read, and a queued reply follows too (see "Sending offline in
  the desktop app"), so no row keeps a parent's earlier text.
- Editing (`messageEdits.ts` says the rules) needs the server: it is
  never queued, fails `offline` with Try again and Cancel, one request is
  out per message, and a newer text waits behind it and goes whatever
  the first's answer. The main process owns the text until the answer;
  the window draws `channel.edits` and each row's `canEdit` and
  `editedAt`, and, from the render that closes the box, the text it just
  saved (`justSaved`, `shownEditOf`) until a view takes over: one that
  shows the edit, or any view after the save's answer (the view holding
  the edit can arrive a frame after the answer), so the old text never
  shows for a frame. An answer applies wherever the window is meanwhile
  (cache, and state if on screen).
- Deleting (`messageDeletes.ts` says the rules) needs the server like
  editing (`editAvailability` covers both): never queued, `failed` with
  Try again and Cancel, and never beside an edit's request (it waits
  behind one out, and no edit starts after it). A dropped message
  (`isDroppedMessage`) leaves the lists and is remembered for the
  channel's stay on screen (`ChannelMessages.dropped`), so a stale page
  never brings it back. Whether the person may delete others' messages
  is one fact of the view (`moderates`, from the role `Workspaces` holds
  and the channel's kind, no request); `deleteAsOf` turns it and
  `canEdit` into how a message may be deleted, for the window and for
  the main process's own check.
- Reactions (`messageReactions.ts` says the rules) need the server like
  editing (`editAvailability`): never queued. A press shows at once as a
  wish over the server's list (`withReactionWishesShown`, applied when
  the view is built, never stored), recomputed from the server's own
  count, so others' reactions read meanwhile never count twice; one
  request is out per message and emoji, a newer press waits behind it,
  and the answer replaces the message in the same change that ends the
  wish. While one is out the catch-up of changes waits, so its own notice
  costs nothing. A failure leaves `reactionFailures` (Try again,
  dismiss); a message gone leaves none. A failure with a newer press
  waiting still sends that press: the failed request may have reached
  the server. The IPC counts a press toward the quick reactions only once
  the server took its add (`messagesIpc.ts`); they are per computer, not
  per account (`composer.json`).
- In the window, each list (the main list, the thread panel) has one
  edit box at a time (`useMessageEditing`), window state that a channel
  change forgets, with drafts of its own, never the message box's
  `draftOf`; its keys are under "Formatting and emoji in the message
  box". Only the editing row consumes its context (`EditBoxContext`), so
  rows stay memoised plain values and opening a box renders that row
  alone (`test/messageListMemo.test.tsx`). A token whose person is not
  at hand stays written out in the box (`toTypedText`), so an unchanged
  save gives it back. A save the main process does not take puts the
  text back, as a send does: the box opens again with it, or waits as
  the message's draft while another box is open (`notSaved`). The E key
  is one shortcut per list that reads the row under the pointer from the
  list's bar store (`lib/messageBar.ts`), never per-row state; so are
  Backspace and Delete, which open the delete confirmation, and only
  with the focus in that list or nowhere (`rowUnderKey` in
  `lib/rowKeys.ts`, the guards of all three: never the row being edited).
  A box closes once its message is known deleted (a deleted row, or in
  the view's `droppedIds`) or being deleted, never for a row merely
  missing a moment (a page replacing the run), and with its row gone
  the focus goes to the list's text box or the list,
  never the page, where a Backspace would ask to delete. A failed line
  is announced (`role="alert"`) only when it appears on a row already
  drawn (`useAnnouncedLine` in `lib/useAnnouncedLine.ts`), so opening a
  channel announces none.
- In the window, each list has one delete confirmation
  (`DeleteMessageDialog`, opened through its ref by `useListDeleting`):
  a row only asks for it, so opening it renders the dialog and no row.
  It shows the message as the list's view does now, closes for good if
  it is deleted elsewhere (`droppedIds` too) or stops being the person's
  to delete, only hides while its row is merely missing, and
  stays open saying so when the main process does
  not take the delete (`deleteNotTaken`). It closes when the main process
  answers (at once), and the focus then
  goes to the list's text box (`listTextBox`), or to the row's More when
  the delete failed at once: the row is on its way out. A message with a
  delete out or failed offers no Edit (`offersEdit`, the one rule for E,
  Up arrow and the menu); Cancel brings it back.
- "Changes known through N" (`changesKnown`, the cache's
  `changes_known`) is decided the same in state and cache by the rules in
  `messageRuns.ts`; a wrong rule silently loses edits of rows a page did
  not carry.
- Rows can be written into a span the app already read: the Slack
  history copy writes its messages at their places by time, among a
  channel's own and above the link's line, after the app read past them
  (see "Slack's history on the server"). A changed message the app does
  not hold is therefore added when its position lies inside the run (a
  main-list message, or a plain reply inside the span its thread is
  known for), says older messages exist (`hasOlder`) when it lies below
  the run, and is left out otherwise (and always with no position): one
  rule, `lateMessagePlace` in `messageRuns.ts`, for the state
  (`changeCatchUp.ts`) and the cache (`applyChange`). Leaving such a row
  out would make the run claim a message it does not hold, for ever. On
  screen, after `maxLateMessagesAdded` of them the newest page replaces
  the run, so a long copy never piles its history into the window (it
  draws every row it holds); a copied notice for a channel on screen with
  no run loads its newest page.
- `changeCatchUp.ts` reads `?changedAfter=` for the channel on screen
  while the latest change heard (`latestChanges`: notices, every page's
  and the catch-up's `latestChange`) is past it, one load at a time,
  never while an edit, delete or reaction of the person's is out there (its answer
  moves the number instead, so its own notice costs nothing; a
  `reactionOnly` notice reads after `reactionReadDelayMillis`), page after
  page, and loads a fresh newest page instead once `maxChangeCatchUpPages`
  pages in a row said more follow: pages, never change numbers, which
  count every reaction toggled. A saved
  channel not on screen is caught up into the cache alone, so a delete's
  text leaves the file there too: a random `cachedPassDelayMillis` after
  its `MessagesChanged` (every app hears it at once; notices meanwhile
  join that pass), and at once after each live open and passed check, for
  every channel of the workspace whose cached `changes_known` is behind,
  one channel at a time, at most `maxCachedChannelsPerPass` a pass, each
  pass starting after the last channel the one before handled, a pass
  that left channels behind and moved one forward starting the next
  `cachedPassSpacingMillis` later (`cachedPassMovedForward`: one that
  moved none waits for the next notice or live check, or skipped writes
  would ask the same for ever), the workspace's pass coalesced (a
  failure of the channel's own moves on to the next, `endsCachedPass`);
  after `maxChangeCatchUpPages` such pages its cached run is dropped. A thread whose load answers `MessageNotFound` for a parent
  the app held turns `deleted`, as its deleted copy would make it. A
  page can end between a deleted reply and its parent's restamp, so
  each catch-up hands the cache the sequences it read deleted on
  earlier pages (`deletedBefore` of `Cache.saveChanges`). What it
  costs: no request while nothing changed; one `?changedAfter=` request
  per changed channel that has a cached run, per
  `messageChangesMaxLimit` changes.

### Sending offline in the desktop app

What the person sends joins the send queue on this computer at once and
goes by itself when it can. The rules of sending are at the top of
`src/main/messages/sendQueue.ts`; the send queue is the `unsent_messages`
table of the account's cache file (`cache/unsentMessages.ts`), held in
memory by the queue keeper (`cache/queueKeeper.ts`, one record per
account with an explicit state). The traps that cross files:

- Every `sendMessage` failure is classified in one place
  (`classifySendFailure`). Only no connection, a timeout, 502, 503, 504
  and 429 (`ServerApi` reads those as `unavailable`) wait forever; any
  other unexpected answer counts against the message only while other
  calls of the session succeed, recently (`recentSuccessWindow`; the
  account's confirmation by `Accounts` counts) or since its last one
  (`unexpectedAnswerCounts`; otherwise it is an outage, and waits like
  one). After `maxUnexpectedAnswers`, the message's workspace decides
  (`sendPauses.ts`): if another send there succeeded since the message's
  first counted answer, the message is the problem and it is "Not sent",
  so its channel moves on; if none did, the send route is, and sending
  pauses in that account's workspace (`pauseSending`): every message
  there keeps waiting, and the window shows one notice with Retry all
  (`sendingPaused`, `retryAllUnsent`). While paused, one message there is
  tried at a time (`probePaused`, through `flushAccount` and `runDrain`),
  after a pause that grows to five minutes (`pausedProbePause`), and once
  when any live connection of the account opens or passes a check;
  loads that succeed never end it, nor does a send in another workspace.
  A send there that succeeds ends it and resets the tries' count. Retry
  all ends it, keeps the count, and counts each waiting channel's first
  message as the person's, so one the server still fails is "Not sent"
  at once and the rest go. Try again makes its channel the next try (an
  older message waiting there goes first), and only a success ends it.
  The state of a pause changes only through `sendPauses.ts`' operations.
  A 400, 403 or 404 without our server's tag (a firewall's page) is such
  an unexpected answer, never a refusal. The answer to the person's Try
  again always counts, and makes it "Not sent" at once. A waiting
  message that failed a try offers Delete while no send of it is out
  (`canDeleteUnsent`, checked again under `sendStartLock`).
- A saved message leaves the queue in the same `Cache` call that saves
  the server's copy, before `addMessages` shows it, so the window never
  sees it twice. `Cache.followUnsent` tells `Messages` of every queue
  change, whoever made it.
- A 401 stops automatic sending with that token until `Accounts`
  confirms it again (`refusedTokens`), and that resumes it only once per
  token (`TokenDoubts`, kept per token, so two accounts refused at once
  never mix): a server that disagrees with itself must not loop. Only a
  send that succeeds with the token clears all of that (`tokenWorked`),
  never a load: loads that work while sends get 401 are that very case.
- An answer to the try while offline sends every other channel at once
  (`serverAnswered`), except an unexpected answer that does not count.
- Nothing is sent for an account while its file may hold older unsent
  messages this run could not read (`Cache.queueUnread`; the line under
  the text box says so), so a channel's order holds; that wait has its
  own timer, apart from the send pause. Sign out, Remove and leaving a
  channel or workspace then warn that Zeke could not check
  (`uncheckedAccounts`).
- A channel or workspace the server says is gone for the person (a 404,
  or a list that leaves it out, see `withGone` and `withChannelList`)
  marks all its queued messages gone, whatever their status: they show
  only in "Messages not sent" and do not count toward the caps. A list
  that names the channel again brings them back to it as "Not sent". A
  conversation the list names in `unlistedConversationIds` is not gone:
  its messages stay as they are, and waiting ones send.
- A queued message keeps a conversation's title after a mark in its
  channel name (`rememberedConversationName`), only to name a place that
  is gone. Why a send was refused comes from the answer's tag alone
  (`classifySendFailure`): `ConversationPersonGone` is `person-left`,
  `MessageNotFound` is `thread-gone` (the reply's parent, never the
  channel or the workspace), `ReplyNotAllowed` is `cannot-reply`,
  `FileNotFound` and `FileNotReady` are `files-gone` (the server removes
  an upload never sent a day after it started, so a message with files
  that waited longer offline cannot go with them, and Try again is never
  offered for one: `canTryAgainUnsent`). A reply refused for its thread,
  and a message refused for its files, shows in "Messages not sent" with
  Delete, since its thread's panel may be nowhere on screen; what that dialog
  lists, and what its Delete and Try again may act on, is one rule
  (`notSentListingOf` in `sendQueue.ts`). A thread's panel shows its
  unsent replies whatever the thread's status.
- A reply is a queued message with `reply` (its parent, the parent's
  excerpt, "also send to"), in the same queue, order, caps and statuses
  as the channel's messages; it is queued only while its thread is open,
  but sends, and is tried again, with the thread closed. Its excerpt
  follows the parent's edits and delete (`updateQueuedExcerpts` in
  `Cache.ts`), so the parent's earlier text stays in no queue row. Once
  a run is emptied or replaced (a fresh page, or any page that reaches
  past it or lies past it), the channel's queued replies keep only the
  excerpts of parents that page holds (`resetQueuedExcerpts`), since a
  delete in the part dropped is never read; a later page or thread page
  that carries a parent gives its replies the excerpt back. Excerpts
  are taken from the parent as the saved run then holds it, the newer
  copy by `change`, never a stale read's.
- A message with files is queued only once its files are ready on the
  server (`Attachments`), and keeps them (`files`, layout 12), so every
  try, Try again included, names the same `fileIds`. The queue never
  holds a file's bytes.
- The queue is the person's own writing and outlives a lost token: a
  401, a token for someone else, a token that cannot be decrypted, an
  unreadable accounts file and Linux's one-run sign-ins delete the server
  copies only (`reduceToQueue`); the queue waits on the disk for the same
  account's next sign-in. Only the person deletes it: Delete (in the
  channel, or "Messages not sent" for a channel that is gone, a
  conversation out of the list or a reply its thread refused), leaving a
  channel or workspace, signing out, Remove. Leaving, signing out and
  Remove warn with the view's `unsentCounts`.
- No recovery path deletes a file whose queue can be read, and none
  touches a newer layout's file: every name a cache file can have, who
  creates and deletes it, and what start-up does with it is the table at
  the top of `cache/cacheFiles.ts`. Keep that table true when a file
  state changes. Memory counts as the whole queue only once it was read
  from the file, or there was no file (`QueueFileState`). A change to the
  table needs a migration step, and `readUnsentFrom` (read-only) must
  read every layout from 2 up.

### Attaching files in the desktop app

`Attachments` (`src/main/attachments`) holds each draft's attachments in
memory and uploads them; the rules, with their reasons, are at the top of
`attachmentLists.ts`, and the protocol is the header of
`packages/shared/src/MessageFiles.ts`. A draft is a text box: account,
workspace, channel and, for a thread's reply box, its parent, keyed by
the one `draftKeyOf` of `@zeke/shared/draftKeys`, which the window uses
too. The traps:

- The window never names a path or holds a token. The chooser is the
  main process's own dialog; a dropped or pasted `File` becomes a path in
  the preload (`webUtils.getPathForFile`), or bytes when no file is behind
  it. `attachmentSources.ts` still treats every path as untrusted: an
  absolute path to a regular file this user can read, links followed, a
  folder refused, opened only to read one piece at a time, and the size
  and age it had when added (a file that changes fails, and Try again
  reads it again).
- A draft's attachments and a send waiting for its files live in memory
  only (that send's text too); a quit forgets them. Each upload not sent
  holds one of the person's open uploads (`maxOpenUploads`), so every one
  the app will not send is removed on the server: a file taken out, a
  draft dropped where the account can still ask, the drafts' uploads at
  `before-quit` (`removeUnsentUploads`, started, never waited for:
  nothing may hold up a quit). Every upload started is also recorded in
  the account's cache file (`open_uploads`, layout 13, ids only) until it
  is sent or removed, and a sweep removes every recorded one no draft and
  no queued message needs (`uploadsToRemove`), so a crash, a quit, a
  deleted queued message or one refused for its files (`files-gone`)
  frees its slots; signing out removes them all first, while the token
  works (`Accounts.beforeSignOut`). Leaving a private channel or a
  workspace, and anything else the server refuses, is left to the
  server's sweep, a day after the upload started.
- The record cannot know everything (a crash before an upload was
  recorded, a start whose answer was lost, a cache file reduced or set
  aside), so the same sweep, once per account after start-up, its
  sign-in or its confirmation, first asks the server to remove every
  unsent upload of the person but those the drafts and the queue still
  need (`unsentRemoval.ts`, `POST /api/me/unsent-uploads/remove`,
  asked again while some remain, at most `unsentRemovalMaxCalls` times).
  It forgets no record: its answer only counts, and it removes only this
  installation's uploads, so a record of another id (an
  `installation.json` that could not be kept) would be lost; the
  record's own removals right after ask about each by its id, a 404
  counting as done. The record stays for removing one upload at a time
  during a run (a file taken out, a queued message deleted, a sign-out).
  A start that ended with no connection or a timeout may have left an
  upload the app never learned of, so it asks again at the server's next
  answer, at most once per `lostStartRemovalGapMillis`. Never while the queue is unread (the app
  would not know what to keep), never with more than `maxKeptUploads` to
  keep, and never while an upload starts (`startsLock`: a start whose id
  is not in the state yet would be removed). Both the starts and that
  call name this installation's id (`Installation`, a random UUID kept
  in `installation.json` per server, never logged), so the server removes only what
  this installation started, never the same person's uploads on another
  computer.
- A send with files is queued once every file is ready; until then the
  box keeps its text and takes no other send (`DraftAttachmentsView.sending`,
  then `sendEnded`), so a channel's messages keep their order. It goes
  into `Messages`' send queue through `prepareSend` (checked when the
  person pressed Send) and `queuePrepared`; `Messages` does not depend on
  `Attachments`, and tells it when the server answered an account
  (`followReachable`) so uploads waiting for the connection go then.
- The server's sweep would remove a draft's upload a day after it
  started, so each upload keeps its start (`startedAt`), and before Send
  and every `uploadRefreshCheckMillis` a file whose upload is
  `uploadRefreshAfterHours` old (the shared constant, an hour short of
  `unsentUploadLifetimeHours`, which a `@zeke/db` test holds equal to the
  server's) is uploaded again from its unchanged path or its pasted
  bytes, the old one removed; a file that changed meanwhile "needs adding
  again" (no Try again: `canRetry`), and Send stays off until it is
  removed.
- A program or an installer by its name (`isBlockedFileName`) is kept
  `blocked`, as a file over the limit is `too-large`: never uploaded,
  "Programs can't be sent.", no Try again, Send off until it is removed.
  A `FileTypeBlocked` answer (the server read a program's bytes in piece
  1 and removed the upload) turns an attachment `blocked` the same way.
  Bytes pasted with no file behind them are taken only up to
  `pastedFileMaxSize` (100 MiB): they cross IPC whole and wait in memory.
- Only the attachments the window showed at the press that are still in
  the draft are sent (`sendableIds`), and a removal waits for a send being
  queued (`sendLock`): a file removed a moment before never goes.
- A video's upload waits likewise for its poster (one frame, drawn by
  the window from its own `File`, or from the whole file
  `readAttachmentImage` hands it, within `mediaSourceMaxSize`, 256 MiB:
  past it the main process hands nothing) and its length
  (`setAttachmentPreview`'s `durationMillis`), which go with the start and
  the preview; with none it goes with neither, and the tile is a plain
  card with a film icon.
- A sound's upload waits the same way for its length alone, read by an
  `<audio>` of the window's own (`imageWork.readSoundLength`, from its
  `File` or the whole file `readAttachmentImage` hands it, chosen ones
  read one at a time with the videos), handed over with no preview; one
  whose length could not be read in time goes with none.
- A PDF's upload waits the same way for its first page and its page
  count (`imageWork.makePdfPreview`, through pdf.js in `lib/pdf.ts`,
  from its `File` or the whole file `readAttachmentImage` hands it),
  which go with the start (`setAttachmentPreview`'s `pages`, refused past
  `maxPdfPages`) and the preview; one locked with a password or one
  pdf.js cannot read goes with neither, one past `mediaSourceMaxSize` is
  never opened and goes with neither, and one past
  `previewTimeLimitMillis` is cancelled (its open or drawing stopped, the
  document destroyed) and goes with neither.
- An image's upload waits for the window's preview, at most
  `previewWaitMillis`: its width and height go with the start, and the
  server takes a preview only between piece 1 and the completion. Every
  image that `wantsPreview` gets exactly one `setAttachmentPreview`, with
  a preview or with none (it could not be decoded, the main process had
  no bytes, or it took longer than `previewTimeLimitMillis`), made from
  the window's own `File` or from `readAttachmentImage`. Nothing is
  decoded unless the file is within `previewSourceMaxSize` and its own
  header says a size `canDecodeForPreview` allows (50 megapixels, each
  side within `maxImageSide`), read with `imageSizeOf` before any decode,
  in the window and again in `readImage`: a small file can say a picture
  of gigabytes. Previews are made one at a time (`oneAtATime`), turned
  upright as the photo's orientation says. The browser's image work is
  `imageWork` in `lib/imagePreviews.ts`, which tests replace.
- Never log a file's name, a path, an id or bytes;
  `test/Attachments.test.ts` checks the captured logs.

In the window (`useComposerFiles.ts`, `composer-files.tsx`,
`file-drop.tsx`, `attachments-provider.tsx`):

- The view reaches the boxes through `AttachmentsProvider`'s contexts,
  apart from the actions and the drag state, and its children are the
  app shell's: progress, pushed up to four times a second, renders the
  sending boxes and never a message row or an edit box
  (`test/messageListMemo.test.tsx`). Keep `useAttachmentsState` out of
  anything that renders rows, and out of the edit box.
- The tile's picture is the preview the window made, never the original
  (which the browser would decode at full size), as an object URL revoked
  when the attachment leaves every draft; an icon until then, or when
  there is none. The Content Security Policy allows `blob:` images for
  it (`electron.vite.config.ts`), and nothing else.
- A paste of plain text that brings pathless files (a picture of copied
  cells) pastes the text; HTML alone (a browser's Copy Image) does not
  count, so its picture is added; files with a path are added as the very `File`
  (`filesOfPaste`, with `fileHasPath` from the preload, which never hands
  the window a path).
- One window listener takes `dragover` and `drop` from the browser
  everywhere, or it would open a dropped file in place of the app; a drag
  of text is left alone, and so is a drag that started inside the window
  (`fileDrags.ts`: Chromium says "Files" for a picture on the page), and
  there is no drop area on the header, a drag region.
- The view never carries a send's text (the main process holds it as
  sent, names as tokens): the provider keeps what the box typed while the
  send waits, and `sendEnded`, cleared once a box took it, empties the
  box or puts the text back. After a reload the wait shows locked and
  empty, and a send not queued says so; nothing gives that text back.

### Files in messages in the desktop app

`MessageFiles` (`src/main/messageFiles`) serves the pictures of saved
messages and downloads their files; the rules are at the top of
`messageFileLists.ts` and `MessageFiles.ts`. The traps:

- The window never fetches a file and never holds a token or a server
  address. An `<img>` names a `zeke-file://preview/…` or
  `zeke-file://image/…` address of ids only (account, workspace, channel,
  message, file: `messageFileUrl` in `@zeke/shared/messageFileUrls`,
  which the window imports without Effect), and the main process answers it on the default session
  (`protocol.handle`, declared privileged before `ready` in `index.ts`),
  fetching with the account's `signed-in` token. The page's Content
  Security Policy names `zeke-file:` in `img-src` and `media-src` only
  (`electron.vite.config.ts`; `media-src` also takes `blob:`, for the
  poster the window grabs from the person's own file at send time); the scheme is not `bypassCSP`,
  `supportFetchAPI` or `corsEnabled`, so the page cannot read one with
  `fetch`. The address is read back strictly (`readMessageFileUrl`): ids
  only, composed into the server's path by `ServerApi`, never a URL. No
  referrer is checked: the page sets it, and the rules above already
  hold (`fileProtocol.ts` says why).
- It reads or saves only a file of a message `Messages` holds for the
  channel on screen or its open thread (`Messages.heldFile`), and serves
  only an image kind, with the kind the server detected (the message's,
  and the answer's `content-type`, which must agree) and `nosniff`; any
  other file is never served, only saved. An unsent message's files are
  not held: the window shows its own attachment previews for those.
- A video or a sound plays from `zeke-file://media/…` (`messageMediaUrl`,
  read back by `readMessageMediaUrl`), answered by `serveMedia`: only a
  held file whose `media` is a video or a sound, with `?media=1`, passing
  the player's one range through (`mediaSpanOf`: several ranges or a
  malformed one ask for the whole file) and answering 206 with
  `content-range` after checking the server's answer covers exactly what
  was asked. Its stream (`mediaBody`) holds no `wholeImagesAtOnce` slot
  and no stall timer: a paused player leaves its request idle, and
  unmounting the player cancels it. The tile mounts the `<video>` only on
  a press, with `preload="none"`, so nothing of a video is fetched before
  play; its poster is the file's preview (a `preview` address). A
  sound is a row a card's size among the message's cards
  (`message-audio.tsx`, the shape `audio`), which mounts its `<audio>`
  the same way, on the first press with `preload="none"`; a video and a
  sound share the one player at a time (`claimPlayback`). Settings covers
  the main column without unmounting it, so opening it pauses whatever
  plays (`pausePlayback` in `useSettings.ts`). The row shows its
  download where its time shows, in a card's words, announced as a
  card's is; a sound the server no longer has, or `unplayable`, is the
  plain card, and the focus in the row or tile moves to the card's
  button (`useFocusKeptOnSwap`), or for the gone card, which has none,
  to the list's text box or the list (`listTextBox`), never to the page.
- A PDF opens in the window's one reader (`pdf-reader.tsx`), which asks
  the main process for its bytes when it opens (`readMessagePdf`, memory
  only) and hands them to pdf.js; `lib/pdf.ts`'s header says what keeps
  a PDF inert. A PDF past `mediaSourceMaxSize` (256 MiB) never opens
  there: it is a plain card, a download (`pdfOpensInReader`, for the main
  process's `heldPdf` and the window's `shapeOf`). The traps: the worker's entry (`pdfWorker.ts`) imports
  `pdfWorkerNetwork.ts` first and pdf.js's worker after, both static:
  pdf.js sends to a port it is handed at once, and modules run in import
  order, so the network is gone before pdf.js runs. The first wall is
  the page's Content Security Policy: the worker is built inline
  (`?worker&inline`) and started from a `blob:` address, so it takes the
  page's policy (`worker-src blob:` allows it), whose `script-src 'self'`
  blocks a dynamic `import()` the guard cannot take away. The guard is
  the second. Never load it from its
  own file: in the packaged app (`file:`) such a worker takes no policy,
  and `import()` reached the network. Never
  the AnnotationLayer, pdf.js's viewer, an iframe, an embed or an object.
  Only bytes the main process handed whole this run can turn a PDF
  `unopenable` (`pdfOpenFailed`), and only for pdf.js's own verdict (a
  password, an invalid PDF); a connection failure, or a worker that broke
  or hung (terminated and started again, `makePdfSession`), marks
  nothing. ⌘−, ⌘+ and ⌘0 are taken by the reader (`preventDefault`)
  before the app menu's zoom roles.
- A failed play is judged by the main process, never the window: the
  player's `error` reads the same for a codec Chromium lacks and for a
  503 while offline, so the window calls `mediaPlayFailed`, and only a
  file whose last request was served as asked, its stream not cut since,
  turns `unplayable` (a card for the run, in the files view). Anything
  else shows the poster again, saying it could not play.
- Only the server's previews are kept on the disk (at most
  `previewCacheMaxBytes`, 200 MiB per account, least recently used out),
  never a whole image or a download: `cache/previewFiles.ts`, beside the
  account's cache file, ids only in its paths. A preview belongs to a
  message of a cached run and goes with it: the delete of its message
  (any read of a deleted message, before and after its write, and none
  is kept for a message read deleted this run: `dropDeletedPreviews`),
  its run once
  no channel names it (swept after the dropped runs' rows are deleted,
  and at the first use in a run), and the account's server copies (the
  table at the top of `cache/cacheFiles.ts`). A channel only viewed keeps
  none. The rename into place is checked in the same synchronous step as
  the run (`Cache.savePreview`), so a sign-out or a delete in between
  never leaves one behind. Two leftovers are accepted: a message deleted
  while the app was closed, in a channel not opened again, keeps its
  preview until that channel is next caught up, exactly as its cached
  row does; and a cache file found damaged and built again after the
  run's sweep leaves old run folders until the next sweep or start.
- A 404 `FileNotFound` is remembered for the run (`unavailable`: "This
  file is no longer available."); a failure of the connection makes that
  rendition wait (a large view that failed never marks the tile, which
  may show its saved preview), and it loads again only when the server answers the
  account again (`Messages.followReachable`), no sooner than
  `fileRetryPause` after it failed, or at Try again. A 401 refuses the
  token for files by the rule of `tokenDoubts.ts`, as the send queue
  and uploads do. One preview fetch per file at a time, shared by every
  tile asking.
- Every read asks for the bytes as they are (`accept-encoding:
identity`), and an answer with no exact `content-length` (a proxy
  dropped it, or compressed the body) is read all the same, against what
  is known: a preview up to `filePreviewMaxSize`, a whole image or a
  download exactly the file's `size` from its message, or it fails and
  leaves nothing.
- Nothing the server sends is decoded before its size is bounded: the
  server checks a preview only by its first bytes and size, and `width`
  and `height` are the uploader's claim. A preview reaches the window
  only once its own header (`imageSizeOf` in `@zeke/shared/imageSizes`)
  says at most `previewMaxPixels` (`isDrawablePreview`). A whole image
  reaches the window only once the main process has read its own header
  from the stream's first bytes (`readImageHead`, up to
  `imageHeaderBytes`) and it says a size within the rendition's bound
  (`wholeImageMaxPixels`: `wholeImageAsPreviewMaxPixels` for a tile,
  which asks the `preview` address whichever bytes it shows, and
  `largeViewMaxPixels` for the large view), whatever the uploader said or
  left out; one with no size there or a larger one is `refused` for the
  run (the tile a placeholder, the large view "Download it instead."),
  and the stream goes on from the bytes read. The window also skips
  asking by the sizes said: a tile shows a whole image only up to
  `wholeImageAsPreviewMaxSize` (`previewSourceOf`), the large view only
  up to `largeViewMaxBytes` and `largeViewMaxPixels` said
  (`isTooLargeToShow`). A tile shows a whole image (one with no preview)
  only up to 4 megapixels (`wholeImageAsPreviewMaxPixels`), so ten tiles
  never decode gigabytes. The window's own preview maker decodes the
  person's file only when its header says at most
  `previewDecodeMaxPixels` (`@zeke/shared/messageFileRules`). What is left: a
  header that lies about the real decode within those bytes is the
  browser's to survive (a GIF has a size only once its first frame is
  seen to end inside the screen it states: `gifSize`).
- A whole image streams from the server to the `<img>` and is kept
  nowhere; closing the large view cancels its request: a cancelled
  answer aborts the server's read and frees its slot. At most
  `wholeImagesAtOnce` stream at a time, and one the server or the window
  leaves silent for `bodyStallMillis` breaks and gives its slot back.
- A download streams to a hidden temporary name in the Downloads folder,
  is marked quarantined (`quarantine.ts`, on each download, not
  `LSFileQuarantineEnabled`, which would mark the update archive too),
  then is linked under a safe name that is never one that exists
  (`safeDownloadName`: the shared `cleanFileName`'s base name first, then
  the save step's rules; "name (1).ext"), and shown in Finder, never
  opened. One per file at a time. On macOS a download that cannot be
  marked fails and nothing is saved, and one whose account signed out
  meanwhile never takes its name. The run's first download deletes the
  temporary files a crash left (`removeStaleDownloads`).
- Per-file state (gone, waiting, downloads) is its own view
  (`MessageFilesView`), so a download's progress never redraws the
  message rows.
- Never log a file's name, a path, an id or bytes;
  `test/MessageFiles.test.ts` checks the captured logs.

In the window (`message-files.tsx`, `image-viewer.tsx`,
`message-files-provider.tsx`):

- A row never reads the files view: only the picture tiles, the cards
  and the large view do, each its own file's state through the store
  (`useFileState`), which keeps that state the same object while nothing
  about the file changes, and the place comes from the list's
  `MessagePlaceContext`. So a download's progress renders its card
  alone, and a file gone or the large view render no row
  (`test/messageListMemo.test.tsx`).
- A tile and a card are `PlainButton`s, with no ui-sdk part behind
  them: a channel of them mounts one per file
  (`test/messageListBenchmark.test.tsx`).
- A picture's box is reserved from the file's `width` and `height`
  before it loads (`singleImageBox`, tiles of 150 by 110), and the row's
  estimate counts it (`filesHeightOf`): that is what keeps the list on
  the bottom while the newest pictures load. Never size a box from the
  loaded image. The box stays within 360 by 280 whatever the size said,
  and a size no real image has gets the unknown box. A message's only
  picture keeps the box's shape (`aspect-ratio` with `max-width`) and
  scales down whole in a narrower column; each list measures its column
  (`useFilesWidthStore`) and a row reads its files' height there
  (`useFilesHeight`), so a resize renders only rows with files.
- A picture that failed asks again only under a new address
  (`?attempt=`, from its file's attempt in the view, per file, plus the
  tile's own Try again); a first load has none, so it stays the same
  address.
- The large view is one per window, held by the provider and keyed by
  the message, never one per row. It is a dialog with `layout="window"`
  whose content carries the `dark` class: the dark theme's tokens in
  both themes, never a colour of its own. It keeps the strip under
  macOS's lights clear (`inset-title-bar:`), and gives the focus back to
  the picture pressed. It closes once its message is no longer on screen
  (`isLargeViewGone`, from the messages view the app shell passes the
  provider: dropped as deleted, another channel or account, its thread
  closed; a message missing for a moment keeps it, as `droppedIds`
  says), and skips a picture whose file is gone.
- With reduced motion on (`useReducedMotion`), a GIF's tile shows only
  its preview, never the whole GIF, and the large view opens on that
  still with Play.
- A file card's button is described by its detail line, and a card whose
  press started a download says once how it ended in its list's polite
  region (`[data-download-announcements]`; tests that read the first
  polite region skip it, as they skip the tray's).

### Live delivery in the desktop app

`Live` (`src/main/live`) holds one WebSocket per confirmed account (see
the first trap) per workspace in the rail; each file's header says its
part. It follows `Workspaces` and `Channels` and calls `Channels`,
`Members`, `Messages`, `Notifications`, `Slack`, `Unread` and
`Workspaces`; none of them depends on it. The traps:

- An account checked again after the server confirmed it this run keeps
  its connections until the check answers (`Accounts.liveSessions`,
  `isConfirmed` in `accountChecks.ts`): one 401 checks every account, and
  closing them all would blink everyone offline. `Live`'s own calls for
  such a connection (`checkLive`, and the catch-up after a passed check)
  use that token too; every other call still waits for `signed-in`.
- The token goes in the `Authorization` header, never in the address
  (`LiveSocket.ts`). The address comes from `serverAddress.ts`; a run with
  no server opens nothing.
- A WebSocket does not say why its handshake failed: after a try that
  never opened, the check route is asked (`liveConnection.ts`).
- Each close code has its answer (`reactionToClose` in `liveLists.ts`).
  A refused token is not used again by itself (`refusedTokens`), and
  `tooManyConnections` stops the connection; the window's focus
  (`refreshLive`) tries both again.
- A notice can be lost before a socket opens or while it stays open. So
  every open and every passed check reload, quietly, everything a notice
  could have changed (`reloadAll` in `Live.ts`); keep both.
- `Live` reaches `Messages` only through its narrow calls
  (`channelAdvanced`, `messagesChanged`, `catchUpWorkspace`,
  `newestLoadedIn`, `newestPostsIn`), never its view: the local cache
  sits behind it.
- `MessagesChanged` goes to `Messages.messagesChanged` (the catch-up of
  changes, into the cache alone for a channel not on screen), to
  `Unread`, which asks the workspace's counts again when it
  added a mention that may be the person's, took one away, or a delete
  may have changed a count (`countsChanged`, unless the person has read
  past its `deletedSequence`; `changeTouchesCounts`, never counted here;
  the answer to the person's own delete asks nothing, so one delete costs
  at most one answer), and to `Notifications`,
  which shows a mention the edit
  added through `notifyDecision`, only as a mention (`onlyAsMention`),
  noted by change number so a repeat notifies once.
- Calls into other services run in their own fiber (`runApart`), and each
  connection's updates name its `generation`. Stop a fiber by the fiber,
  never by its key in a `FiberMap` from a forked effect: the key may
  already hold its replacement (`stopFiberOf`).
- The app's heartbeat (`liveHeartbeatSeconds`) is also how the room tells
  a live app from a sleeping one, so a ping goes out exactly every
  heartbeat, the wait for its `pong` inside the interval; and since a
  close the server starts can reach Node's `close` event late, the app
  finds a dead socket by the missing `pong`, not by waiting for `close`.
- Presence and typing are dropped whenever the socket is down, and a
  person the room says is `hidden` is forgotten: no dot rather than a
  stale or a leaking one. Typing is never stored or logged. Typing in a
  thread (`ThreadTyping`) is kept by its place (`TypingPlace`) apart
  from the channel's, and the view lists it per thread; its parent id is
  only what the typist's app named, so the window shows it only for the
  thread it has open (`threadTypers`), in that panel's line, and the
  channel's line shows `userIds` alone. Everything that ends typing names
  the text box: a message ends its author's typing only in the box it was
  written in (`newestPostsIn`; a reply also sent to the main list was
  written in its thread), a `typing: false` from one box never stops the
  other's, and a thread that closes stops the person's typing in it
  (`Messages.followOpenThread`).
- Names for the typing line come from the window's views
  (`renderer/lib/typing.ts`); the main process sends user ids, and an
  account id is the person's user id.
- A conversation reaches the list, or comes back after being hidden,
  with no notice of its own: only the `ChannelMessage` of a channel the
  list lacks, or the catch-up's sequences naming one. Both load the
  channel list again (`Channels.listChangedBy`), and so does
  `MembersChanged` (`isInWorkspace`). A message in a conversation of the
  list moves it up here without a load (`Channels.bumpConversation`),
  as the person's own saved send does; a move while the list's load is
  out makes one more load follow its answer (`loadAgainAfterBump`), so
  the server's order wins.

### The local cache in the desktop app

`Cache` (`src/main/cache`) keeps what the server last answered each
account (workspaces, channels, messages and their authors), and the
account's send queue, in one SQLite file per account (`node:sqlite`,
unencrypted, mode 0600 in a 0700 folder), so the window opens from it at
once, even offline. The other files an account can have (queue-only,
kept, moved to deletion, its previews folder) are in the table at the top
of `cacheFiles.ts`.
Each file's header has the details; the traps:

- No token ever enters it. An account's file is deleted when it signs
  out, and its server copies (not its unsent messages, see "Sending
  offline in the desktop app") when its token is rejected or answers for
  someone else (`Accounts`, and only while that token is still the
  account's), and at start-up for every account not saved with a token:
  on Linux, where sign-ins last one run, the server copies do too. Once
  deleted, nothing opens or creates the file again until `Accounts` calls
  `allowAccount` at a new sign-in, so a late answer cannot rebuild it; a
  file that could not be cleared is tried again on a timer, and only once
  it is done may the account have one.
- Only calls need a `signed-in` token. An account's own cached lists and
  messages show while it is `checking` (lists read `loading`) or
  `unreachable` (lists read `unreachable`, the messages carry a quiet
  "may be missing" line), and leave the screen when it turns signed out.
- One run of messages per channel, by `messageRuns.ts`, which
  `addMessages` follows too. Rows belong to a run id the channel row
  names, so two runs can never be read as one. Never delete messages
  inline: drop the run (`dropped_runs`), and `Cache.ts` deletes it a
  chunk at a time in the background.
- Only rows the server answered go in, and only under a workspace and a
  channel already in the file (a channel only viewed is never kept), so a
  late answer cannot bring back what a clean-up removed. `Workspaces`
  saves its list before telling its followers. Lists are saved row by row
  (upserts), so a channel row and its run survive every save that lists it.
- Whatever the server says is gone leaves the cache, even when it is not
  on screen: a `ChannelNotFound` or `WorkspaceNotFound` to a load or a
  channel action the person switched away from, and a channel the latest sequences no longer
  list (`keepOnlyChannels`). A refusal counts only while its token is
  still the one the account holds (`isCurrentSession`, true while that
  token is checked again), checked before anything changes, also a
  send's refusal (`Messages.repairAfter`, `Workspaces.workspaceGone`,
  `Channels`); a late `ChannelNotFound`, like
  `keepOnlyChannels`, gives way to a channel list saved since its request
  went out (`Cache.channelSaves`).
- A removal that cannot be done now (busy, a full disk) is not skipped,
  nor is what a saved workspace or channel list leaves out (noted as
  pending before the save): `Cache` keeps it pending in memory for the run, reads leave out what it
  names, and every call and a backoff timer try it again; whichever call
  does it starts the deletion of the runs it dropped. The pending
  records are `pendingRemovals.ts`'s own: `Cache` notes and ends them
  only through its named operations, which hold the rules of a newer list
  cancelling a removal. A truncation of
  the write-ahead log that a reader held up (`busy = 1`), or that waits
  for a deletion a passing failure stopped, waits the same way. Nothing pending survives a restart (`PendingRemovals` says why).
- A send's answer never replaces or starts a channel's cached run
  (`joinRun`): alone it would leave a gap, or stand for history that is
  not there, so it waits for the next load. A thread page takes the replies it shows saved out of
  the queue in the same write, as `saveMessages` does.
- A conversation is a `channels` row whose `conversation` column holds
  its people as JSON, and a history line keeps its `event` as JSON
  (layout 4), and a message its `mentions` (layout 6); a value that does
  not read back makes the file unusable, as any other. A message saved
  again keeps its row but takes the newest `mentions`, so a renamed
  person's new name shows. Layout 6's step
  drops every run (a row of layout 5 cannot say what it mentions, and a
  saved message is never read again), so the first open after the
  update loads each channel from the server. Layout 7 adds a summary's
  repliers (JSON) and the person's `thread_following` and `thread_seen`,
  and drops every run again: a summary of layout 6 cannot say its
  repliers, and a summary moves forward only with a newer reply.
  Layout 8 adds edits: a message's `edited_at` and `change` (0 for
  never), the channel's `changes_known`, and `messages_also_sent_idx` for
  the excerpts of a parent's replies shown in the main list (building it
  reads every message once, as layout 5's indexes did). Layout 9 drops
  every run again, so no plain reply keeps the excerpt layout 8 stored
  (emptying them in place would walk every reply in one statement). So a
  file of layout 7 gets layout 8's columns and index, then loses its
  runs: the first open after the update loads each channel from the
  server, the old rows go a chunk at a time in the background, and the
  send queue stays as it was. Layout 10 adds `deleted_at`, keeping every
  run: a deleted message stays a tombstone row with no text (top of
  `cacheMessages.ts`), so a stale copy cannot bring it back, and every
  read filters it (`shownRow` after the index). Layout 11 adds
  `reactions` (JSON, NULL for none, moving with `change`), keeping every
  run: no released server had reactions, so old rows truly have none.
  Layout 12 adds `files` to the messages and the send queue, and
  `files_not_copied` to the messages (a copied history's "not carried
  over" count, 0 for none), keeping every run: a message's files never
  change once saved, and a delete's larger `change` takes them away with
  its text. Layout 13 adds
  `open_uploads`, keeping every run and the queue; it goes with the
  server copies when a file is reduced to its queue, which leaves those
  uploads to the server's sweep. Layout 14 adds a message's
  `slack_author`, `open_in_slack` and `from_slack`, keeping every run
  and the queue: no released server sent a message from Slack. Its step
  was changed in place (adding `from_slack`) before any release, and
  the Slack bridge's later layers build on it: that assumes all eight
  layers ship together, in 0.1.5.
  Layout 15 adds `slack_history` and `copied_from_slack` (messages the
  Slack history copy wrote), keeping every run and the queue, on the
  same assumption.
  Layout 16 adds `slack_not_sent` (above 0 on a message something the
  person wrote about did not reach Slack, its number saying why:
  `slackNotSentCode`) and `messages_slack_not_sent_idx`, so "Not deleted
  in Slack" comes back from the cache when a channel opens; it moves
  with `change`, keeping every run and the queue, on the same
  assumption. Layout 16 was not folded into 15: 15 is layer 5's,
  already pushed, and layers 7 and 8 build on both. Layout 17 adds
  `slack_files`, keeping every run and the queue, on the same assumption.
  Layout 18 (0.1.7) adds `position`, the unique
  `messages_position_key` on `(run_id, position)` (an insert that would
  clash with it is left out, never failing the write), the main list's
  `messages_main_list_position_idx` in place of `messages_main_list_idx`,
  and a channel's `run_last_sequence`, and drops every run again, as
  layouts 6, 7 and 9 did: a row of layout 17 has no position, and a span
  of sequences cannot be read as one of positions. From it, `run_first`, `run_last` and `thread_known_from`
  hold positions; the primary key stays `(run_id, sequence)`, and the
  send queue stays as it was. Layout 19 (0.1.12) adds a message's
  `link_previews` (the JSON of its previews and whether its author
  removed some, moving with `change`) and a workspace's `link_previews`
  (its switch, NULL for not said), keeping every run and the queue: no
  released server sent previews. Previews written over count as text
  written over for the log's truncation (`previewsOverwritten`).
  A file's `media` (0.1.14) needs no layout: it rides in the `files`
  JSON. An app before it saved such a message without the key, at the
  same `change`, so a copy of the same `change` that says media the row
  does not takes its files (`bringsMedia`, in the cache's `insert` and in
  `newerMessage`), or a video read by 0.1.13 stays a card after the update.
  Layout 20 (0.1.15) adds a workspace's `message_retention` (its "Keep
  messages", NULL for not said) and a channel's (the JSON of `own` and
  `keep`, NULL for a conversation or not said), keeping every run and the
  queue: they only decide which runs `dropRunsPastRetention` drops.
  Layout 21 adds a message's `only_in_zeke` (INTEGER NOT NULL DEFAULT 0),
  keeping every run and the queue: it moves with `change`, is cleared at
  the same `change` when a fresh page drops it (e.g. after a DM unlinks)
  because the flag is derived at read time rather than stored on the
  message row, and is cleared to 0 on tombstones.
- A run's span is on its channel row (`run_first`, `run_last`, layout
  5); reads stay inside it, and a stretch writes only its rows inside the
  span it claims. A run's gaps are legitimate, so a row deleted behind the
  cache's back is no longer found. Replies are rows of the run; a
  thread's knowledge is `thread_known_from` on its parent's row, so it
  lives only while the parent is in the run. A thread page whose parent
  is older than the span keeps the parent and its replies in the run all
  the same, outside the span, so the thread opens offline and goes with
  the run; every main-list read is bounded by the span, so the main list
  never shows them. Every main-list read is by position and repeats
  `messages_main_list_position_idx`'s `WHERE` word for word
  (`mainListRow` in `cacheMessages.ts`), or SQLite walks the replies; a
  thread's replies are read through `messages_thread_idx` by the
  thread's sequence cursor, inside its span of positions;
  `test/cacheMessages.test.ts` checks each plan.
- Every statement runs on the main process and must stay small and
  indexed: no aggregate over a run (`min()` with `max()` walks all of it;
  read each end with `ORDER BY ... LIMIT 1`). Check it with
  `EXPLAIN QUERY PLAN` and the cache benchmark.
- A write of the send queue is on the disk when it returns (`durably`
  in `cacheDatabase.ts`: `synchronous = FULL` and `fullfsync` around
  it, and `checkpoint_fullfsync` on every connection, so a checkpoint
  never truncates the log before what it copied reaches the disk);
  server copies stay at `NORMAL`, since a power cut loses only what
  the next catch-up brings back. Wrap any new queue write the same way.
- Deleted text leaves the files only after `PRAGMA wal_checkpoint(TRUNCATE)`
  (`secure_delete` covers the main file, not older pages in `-wal`):
  `Cache.ts` runs it when the chunked deletion ends, or right after a
  removal that left nothing to delete, and reads its `busy` column: it
  does not throw when it could not truncate. Text written over (an
  edit, a delete's tombstone, an edited or deleted parent's excerpt, a
  queued reply's among them, a layout step) leaves the same way:
  a write that does it says so (`takeTextOverwritten`), and `Cache.ts`
  truncates a moment later, once for a burst, on a short timer of its
  own (`truncateSoon`; the retry timer's pause may have grown to a
  minute; a truncation is a full sync, about 8 ms on a Mac), and at `will-quit`
  (`truncateDueLogs`) what is still due: the app's scope never closes
  at a quit.
- Failures are classified (`classifyCacheFailure`): a damaged file, not a
  database, or a layout it cannot bring up to date is kept aside and
  built again through one seam, `keepUnusableCacheFile` (if that fails
  for a passing reason, not tried again for a minute); busy, locked, a
  full disk or an input/output error skips the call and keeps the file
  (logged at most once a minute). A cache folder it cannot both list and
  search (no permission) skips every call the same way while it stays
  so, checked before anything touches the folder (`checkCacheFolder`):
  nothing is deleted or reduced, and each queue there stays unread, so
  nothing sends. Every call checks again, so the cache comes back once
  the folder can be used; only start-up's clean-up is not run again
  that run. A file in the folder's place counts as no folder. SQLite
  may roll a transaction back by
  itself on such errors, so `inTransaction` rolls back only one still
  open and always rethrows the first error: a failed `ROLLBACK` reads as
  SQLITE_ERROR, which would throw the file away. A `ROLLBACK` that fails
  closes the connection, and the next call opens the file again. Raise
  `cacheLayoutVersion` and add a step to `migrations` for any table
  change. `unsent_messages`, the send
  queue, is the table only this computer has: a step migrates it, never
  drops it, and no recovery path deletes it while it can be read (see
  "Sending offline in the desktop app"). The layout is read through a
  read-only connection before the file is opened for writing, so a newer
  app's file is never changed.
- Never log SQL, a value or a SQLite error's message; `errstr` is the
  most a log line carries (`test/localCache.test.ts` checks it).

### Updates and releases

How to publish, the setup and the threat list are in
`docs/operations/releases.md`; the workflows' headers say who can publish.
The traps:

- Never change `macUpdateFeedUrl` or the names `macReleaseFiles` gives
  (`packages/shared/src/desktopDownloads.ts`). Every installed app asks
  that address for those names; an app that asks elsewhere never updates
  again and must be reinstalled by hand.
- An update is accepted only by the six rules at the top of
  `src/main/updates/updateRules.ts`, and then by Squirrel.Mac's signature
  and downgrade checks (`ElectronSquirrelPreventDowngrades` in
  `electron-builder.ts`). Keep every one: the bucket is not trusted, and
  each rule answers something a person who can write to it could try.
- Never set the updater's `channel` (it turns on `allowDowngrade`), and
  never turn on `autoDownload` or `autoInstallOnAppQuit`: nothing downloads
  or installs unless `Updates.ts` asks, and nothing restarts unless the
  person asks.
- A window that hides on close must never stop an install: see "Closing
  the window on macOS".
- Hand Squirrel.Mac at most one update per run: once it has staged one,
  `MacUpdater` and Electron's native updater install that one at any
  later install, so a failed install stops updating until Zeke is opened
  again (`stopped` in `Updates.ts`).
- `updates/electronServices.ts` is the only file that imports
  `electron-updater`. The window gets the `UpdatesView` (only numbers,
  booleans, versions, literals and the notice's fixed sentences; the
  window owns every other word) and four actions:
  `checkForUpdates`, `downloadUpdate` and `installUpdate` with no
  argument, `setAutomaticDownloads` with one boolean, decoded first; and,
  apart, the `ReleaseNotesView` (versions, days, the notes' text and
  literals) with `refreshReleaseNotes` and `dismissUpdatedNotice`, no
  argument. No address, path, file name or key crosses IPC.
- Only the timing changes with the setting, never the checks: a download
  the person asks for (or turning automatic downloads on) runs a whole
  check again with the download forced for that flow, so the feed and the
  withdrawal marker are asked afresh. A check the person asks for starts
  only where a periodic one could (`idle`, `available`) or from `ready`,
  never beside another flow. The Mac menu's Check for Updates… opens
  Settings › Updates and starts that check; no dialog answers it. It and
  the account menu's Check for updates… exist only in a copy that
  updates itself.
- Never log what the updater or R2 says (addresses, keys): only fixed
  sentences.
- The bucket's lock refuses to replace a published file, so a version
  number whose files were ever uploaded (a failed or withdrawn release
  too) is spent. Keep the upload order in the header of
  `scripts/release-upload.sh`: it is what keeps a run that stops halfway
  offering the previous version, a re-run of an old run from moving the
  feed back, a withdrawal from offering a release that never went live,
  and a version whose run stopped halfway marked withdrawn once a later
  release is out while a feed is live (with no feed published a release
  marks nothing; a run stopped on purpose is marked at once, with the
  Withdraw release workflow's `mark`, which never reads the feed, so it
  also stops a version the feed names). Installed apps obey the withdrawal markers, not the
  feed, since the feed is written with the same token as the files
  (`macReleaseFiles.withdrawnMarker`).
- The Release workflow runs only on a `v*` tag, and its secrets live only
  in the GitHub `release` environment, each in the `env` of the one step
  that uses it; never hoist one to the job.
- Installed apps accept only an update signed by the same Developer ID
  team with the same bundle id. A renewed certificate of the same team is
  fine; moving to another team strands every installed app.
- Never add a field to the feed, for the release notes or anything else:
  installed copies read it with electron-updater, and 0.1.2 and earlier
  know nothing more. The notes are their own file, `release-notes.json`
  (`macReleaseNotesFile`), which the app fetches itself (only a copy that
  updates itself), never through electron-updater's session.
- Release notes are untrusted text (the published file comes from the
  bucket): decode them with `PublishedReleaseNotes`, show them only as
  text (`release-notes.tsx` in the window, `escapeHtml` on the server),
  and never log them. Every reader hides versions above the one it knows
  is real (the feed's; in the app, the one running or the one the
  updater announces), which hides the notes a release run that stopped
  halfway uploaded for its own version. No reader can tell a lower
  version that never went live: when a version is spent without going
  live, move its notes into the next version's file and delete its file
  before the next tag (`docs/operations/releases.md`).
- `release-upload.sh` replaces the notes and reads them back before it
  uploads any file of the version (step 2 of its header): a Worker that
  does not serve them stops the run while the version is not spent.
  Deploy production before the first release that relies on something
  new the Worker serves.
- `updates.json` holds the automatic downloads setting and the version
  last welcomed (`lastWelcomedVersion`, for "Updated to"); write it only
  through `UpdatesSettings` (`updatesFile.ts`), which writes both, one
  change at a time, and never writes the version welcomed over a file it
  could not read. `announcedVersion` and `newVersion` are what the
  updater announces, not this.
- Local builds are signed ad hoc and can never install an update, so they
  get no update address (`publish: null`, no `app-update.yml`), never
  look for one (`updatesItself`), and their menu has no Check for
  Updates….

### Unread marks in the desktop app

`Unread` (`src/main/unread`) keeps, per account and workspace in the
rail, per channel the person is in, the read position, the unread count
and how far that count goes, and the person's own notification setting
of the channel (its view's `notifySettings`: a muted channel or
conversation, `nothing`, is greyed in the sidebar with a badge only for
its mentions, and puts the dot on the rail only for those, `hasUnreadIn`).
The rules and their reasons are at the top of `unreadLists.ts`. The traps:

- It is memory only, never the local cache: the first `channel-sequences`
  answer after a start brings the server's read state back.
- A read in Slack reaches it as any read elsewhere does (`ChannelRead`):
  `SlackReads` (`slackReads.ts`) asks the server, never Slack, follows
  `Unread`'s view (only workspaces with something unread) and never the
  other way, asks one request per workspace at a time, quietly, and asks
  `Unread.reloadCounts` after a move, for a live connection that is down.
  A server without the route answers 404 with no tag (`RouteMissing` in
  `ServerApi.ts`), which stops the asks for the run; any other failure
  waits for the next trigger.
- `Live` feeds it and it depends on neither `Live` nor `Messages`: the
  `channel-sequences` answer the catch-up already fetches
  (`Messages.catchUpWorkspace` returns it), and the `ChannelMessage` and
  `ChannelRead` notices. A notice it cannot count exactly (a gap in the
  sequences, one that does not say who wrote it, a channel it does not
  know, a read position that leaves part of a count) asks for that
  workspace's answer again, coalesced. A channel that leaves the list on
  screen (left, hidden, gone) is dropped at once.
- The channel on screen is marked read only while an app window has
  focus, as Electron's own window events say (`followAppWindowFocus` in
  `appWindows.ts`, wired in `index.ts`), and while the window shows the
  channel's page, not Members or Settings (`reportChannelPageShown`, the
  one thing the page tells, since only it knows its page). The mark shows at once,
  kept unconfirmed until the server answers, and posts with the account's
  `signed-in` token. A failed post shows no notice: the mark is undone and
  waits for the next trigger (an answer, focus, the page shown again, a
  notice for the channel, opening it), never a loop (`withMarkFailed`). A
  channel only viewed has no read state and is never marked.
- It counts mentions of the person beside the unread messages
  (`mentionCount`): the answer's count, one more for a notice whose
  `mentions` name the person or say `channel`, and a fresh answer for one
  that says `here`. Marking read clears both, and the channel on screen
  is marked for a mention alone (one in a plain reply). The sidebar shows
  a channel's mention count with the direct messages' badge.
- The "NEW" line belongs to one stay of a channel on screen: decided when
  it comes on screen or the window gets focus back, never by a message
  that arrives while the person watches, and gone once another channel
  comes on screen. The window draws it in the main list only
  (`layoutMessages`), and counts its height in the row's estimate. It
  stays by sequence while the list is in order of position: the
  channel's own messages rise in both together, and copied history and
  the line of a Slack link are never unread, so it goes on the first of
  the person's unread messages wherever copies sit between them.

### Notifications in the desktop app

`Notifications` (`src/main/notifications`) shows a system notification,
while the app runs, for a direct message to the person, a mention of
them (`@channel` and `@here` included) and someone else's reaction to
their message, and keeps the Dock's badge. The
decision is one pure function over the facts and a rule
(`notifyDecision` in `notificationRules.ts`, with the rules' reasons at
its top), so a later setting adds rules and facts, not a second path.
The traps:

- On macOS only a code-signed app may show a notification (Electron 45;
  see the note by `Notification.getHistory` in `electron.d.ts`). The
  development app is signed ad hoc: `show()` fails (`UNErrorDomain`
  error 1) and nothing appears, which the log says once per run. Check
  notifications in a signed build; the Dock's badge works in both.
- Only a live notice, which `Live` hands it (`ChannelMessage`, an
  edit's `MessagesChanged`, `MessageReacted`), can notify. What a
  catch-up finds after a reconnect or at start never does, so a computer
  that wakes up shows no pile of old messages.
- "The person is looking at it" is `Unread.watched` (`watchedChannel`
  in `unreadLists.ts`), the very facts that mark the channel read:
  never compute it a second time.
- Requests: one `GET channels` per workspace when neither the list on
  screen nor the cache's saved list knows a channel, for a notice or for
  the badge (`channelsToAsk` says how often: a failure waits a gap, so a
  blip never stops a workspace's notifications for the run); then, for a
  notice that passed every free check, the one message, whose
  `mentionsReader` alone says whether a channel's `@here` reached the
  person. Nothing is added to sending or loading a channel.
- A click goes through the services' own actions, never a value from
  the page, and ends in a one-shot target in the messages view
  (`ChannelMessagesView.reveal`): the window shows the channel's page
  (from Members too), brings the message into view, and says so
  (`revealHandled`), and only then does the main process drop it. A
  message not among the newest is not waited for.
- The badge counts what the sidebar badges (`badgeCount`): each
  conversation's unread count and each channel's mention count; a muted
  conversation, like a muted channel, only its mentions. `Unread` itself
  never learns a channel's kind. The rail's dot agrees: a muted channel
  or conversation lights it only for a mention of the person
  (`hasUnreadIn`), as Slack does, so the Dock's number always points at
  a dot; its plain unread messages show nowhere.
- Which messages notify is the account's "Notify me about"
  (`NotificationSettings`, per account, loaded once the account is
  confirmed, after each live open and passed check, on the room's
  `NotificationSettingsChanged`, and after a save) and the channel's own
  setting (`Unread.notifyOf`, from `channel-sequences` and the
  `ChannelNotifyChanged` notice), the table at the top of
  `notificationRules.ts`: the channel's wins both ways, and a plain reply
  notifies only as a mention under every setting. "Show the message" and
  "Play a sound" go to the content and the notifier. Both settings are in
  memory: deciding costs no request. Nothing notifies until both are
  known (the account's first load answered, and a `channel-sequences`
  answer for the workspace), and a channel `Unread` holds no read state
  for (only viewed, joined since) never gets "All new messages".
- A channel's setting is ordered by when the request that read it
  started, not by sequences: every `channel-sequences` request is
  numbered as it starts (`startSequencesRead`, `Unread`'s reload and
  `Live`'s catch-up alike), each confirmed change (the save's answer, the
  room's notice) takes the next number (`withNotifyConfirmed`), and an
  answer started before the workspace's latest change brings no setting
  (`withSequencesAnswer`), so a stale answer never puts an old one back.
  A confirmed change then asks for the workspace's answer again, once
  per change of this computer's, whichever of the save's answer and the
  room's echo comes first (`notifiesOut`, `isNotifySettled` in `Unread.ts`).
- The account's settings are the defaults until loaded, and the window
  offers no change before (a save is the whole object, which would
  overwrite the server's with defaults). It never waits for a save: one
  is out at a time, the newest choice waits behind it and shows at once
  (`startSave` in `settingsLists.ts`), as a channel's does, so the arrow
  keys can walk the radio group. A channel's setting chosen in the
  window goes through `Channels.runChannelAction`, so it follows the
  channel actions' rules and notices, and shows at once until the server
  answers (`pendingNotify` in `unreadLists.ts`).
- A reaction to the person's message (`MessageReacted`, only the author
  hears it) is a fact of `notifyDecision` with its own row in the table
  at the top of `notificationRules.ts`, and so is what is remembered of
  the message (`ReactionMemoryFacts`), gathered and decided under the one
  reaction lock the notification is shown under. One person notifies
  once per message for the run, whatever the emoji
  (`withReactorNotified`, bounded per account). Reactions to one message
  within a minute make one notification (`withReaction`), replaced in
  place under one `id` (`Notifier.show`; on macOS and Windows by the id
  alone, never closed first: Electron's `close()` removes by that id),
  from the minute's one read of the message (`openReactionGroup`); one
  read is out per message, and a read with nothing to notify is
  remembered for the minute (`withReadAsNothing`); a read that failed or
  stopped remembers nothing, or one blip would silence the message for
  everyone. It never counts on the Dock or as unread.
- Never log what a notification says, a name or an id;
  `test/Notifications.test.ts` checks the captured logs.

### Mentions

The text box (`message-composer.tsx`) stays a plain text area that shows
names: the picker (`components/ui/trigger-menu.tsx` over UI SDK's
TriggerMenu) inserts `@Full Name`, the draft remembers who was picked
(`MessagesController.pickedOf`), and the send turns each picked name
still written, and in a channel `@channel` and `@here`, into tokens
(`toSentText` in `lib/mentions.ts`). The traps:

- A mention is a chip: tinted clay for someone else, solid clay for the
  person looking (and `@channel` or `@here` that reached them, as far as
  the message's `mentionsReader` tells: `broadcastReachedReader`); a
  message that counts as a mention of them has a faint clay band. In the box a chip is exactly a picked name that will be sent as
  a token (`draftMentionsOf`, from the send's one reading of the text);
  `@channel` and `@here` stay words there. The box still holds plain
  text: `composer-chips.tsx` draws the text behind the text area, whose
  own text turns transparent while a chip shows; both take
  `composerTextClass`, and a chip there keeps its words' width and the
  box's weight. The caret treats a chip as one
  character (`lib/mentionChips.ts`: arrows, Backspace selects then
  deletes, Delete the same from before it), and a copy carries its people
  in `application/x-zeke-mentions`. A paste trusts none of it: a chip
  comes back only for someone the box may mention, under the name the
  picker writes (`pastedMentions`), else it is words.
- Someone only in Slack whom a message from Slack mentions is a token of
  their Slack person's id (`<@slack_people.id>`, a UUID), answered in
  `mentions.people` with their Slack name now and, only by position,
  `slack: true` (an app from before shows them by name): the neutral
  chip with the Slack mark (`MentionSlackMark`). It counts for nobody:
  the Slack writer stores it apart (`slackPeople` of `messages.mentions`,
  `SlackPeopleRule` in `packages/db/src/mentions.ts`), never in `userIds`,
  so no `message_mentions` row, notice, count or thread follow comes of
  it. Only the Slack writer's text names one; a Zeke edit keeps those
  the message had and adds none, and the same token typed in a Zeke
  message names nobody (`@unknown`). Matched later, the person keeps
  their Slack chip in messages written before: nothing rewrites tokens.
  Once the workspace is connected to another Slack workspace, its old
  Slack people are forgotten and such mentions show `@unknown`. In the
  edit box their chip is the neutral one with the mark drawn over its
  `@`, which stays, transparent, keeping its width (`BoxSlackMark` in
  `composer-chips.tsx`): a mark after the name would take width the text
  area's words do not have. A reply's excerpt, read with
  the people at hand only, gets them written by name: every place that
  builds an excerpt (the server's read, the desktop app's run, open
  thread and send queue) goes through the one `writtenExcerptOf` in
  `@zeke/shared/mentionClaims`, which cuts first as the server cuts
  (`excerptOf`), then writes the names (`plainWords`, the one escape of
  a name written into Markdown), and drops a token the cut left half
  written; a parent's text travels with its Slack names (`ParentText`).
  After a rollback, an older Worker that rewrites such a message (an
  edit) drops its `slackPeople`, so the chip shows `@unknown`, and that
  Worker's consumer would send the edit to Slack with `@someone`.
- A saved message shows its mentions by what the server answered
  (`MessageView.mentions`): an id it does not name shows as `@unknown`,
  never a name looked up elsewhere. Only an unsent message and a reply's
  excerpt use the people at hand (`MentionPeopleContext`).
- Rows stay memoised on plain values: a row takes its mentions as one
  string (`mentionsKeyOf`) and reads them back itself.
- A picked name goes in the text escaped (`writtenName`), so no name can
  put a token that counts in the text, even once edited.
- Two people of one name are told apart only by order: the picks keep
  the text's order (`withPickAt`, `picksAfterChange`, `toTypedText`).
  With a pick for every `@Sam` written, the n-th `@Sam` is the n-th Sam
  picked, counting or not, so one a backslash or backticks stop counting
  for a moment keeps its pick and gets it back; only deleting the name
  drops it. With fewer picks than names (one typed by hand in code), the
  n-th `@Sam` that counts is the n-th Sam. Moving one past the other
  swaps them (`withTokens` in `lib/mentions.ts`).
- Deleting or cutting a chip drops its pick, so the text area's own undo
  would bring the name back as words that notify nobody. The box
  remembers the draft's recent texts that carry picks, bounded in count
  and characters (`lib/pickHistory.ts`, through `lib/usePickHistory.ts`),
  and only an `input` whose `inputType` is `historyUndo` or `historyRedo`
  takes back the picks of the text it brings. A name typed by hand stays
  words, except that an undo can bring back a pick made moments earlier
  in the same draft for that very text.
- An edited message's mentions are resolved again by the server. Its
  `MessagesChanged` says what the edit newly claims, but its `channel` or
  `here` also covers people told before, so a notification of an edit
  needs the read message's `mentionChange` to be the notice's `change`
  (`notifyDecision`). A new mention of a message the person already read
  past counts in no badge.
- A bare URL ends before a backslash that escapes punctuation
  (`readBareUrl` in `messageMarkdown.ts`), so `https://a.example/\<!here>`
  keeps its `<` plain. Such a URL was always refused as a link (it holds
  a backslash); the rule came with Slack's text, where a typed `<` after
  a link must never become a token. It changed who is notified both
  ways, only for text like that: `https://a.example/\<!here>` no longer
  counts, and `` https://a.example/\`<!here>` `` now counts: the
  backtick that was the URL's last character paired with the one after
  the token as code, and now it is escaped and opens nothing.
- A bare domain's path ends as a bare URL does, so it can swallow the
  start of a `[label](url)` after it, and with it what that would have
  read: a mention can count that did not (`zeke.so/[<!here>](javascript:x)`,
  where a refused link alone hid it) and stop counting
  (`` zeke.so/[`](javascript:x) <!here> ` ``: the path takes the `[`, so
  the backtick after it is no longer inside a refused link and opens a
  code span that holds the token). The same class as bare
  URLs, crafted text only; the window and the server read it with the one
  parser and agree. An app from before bare domains reads such a text the
  old way.

### Formatting and emoji in the message box

The box stays a plain text area; formatting is the Markdown subset of
`messageMarkdown.ts` (its header lists the exact syntax), which the
server, the window and notifications read with the one parser. The
traps:

- The syntax is Slack's: `*text*` bold (`**text**` and `***text***` too),
  `_text_` italics, `~text~` strikethrough, each read only at the edge of
  a word. `*x*` meant italics until it was changed once, on purpose,
  before there were users; from now on add constructs rather than change
  one. The row writes `*`, `_` and `~`, widening a selection that ends
  inside a word to the whole word, and writes no markers the parser would
  not read: a format it cannot add around the selection does nothing. The
  mention rule (`toSentText`) reads a `_` the parser takes for a marker
  as the edge of a name, so a picked name keeps its mention in italics. A mention
  token counts wherever the parser shows a mention, inside quotes, lists
  and strikethrough too (the server's `mentionClaimsOf` goes by it), so
  a change to the parser is a change to who gets notified.
- Which buttons show pressed, and which markers a button takes away,
  come from the parser's own `formattingSpans` (`lib/textFormatting.ts`),
  never from guessing at the characters, so the row cannot disagree
  with how the message will look.
- An edit goes into the text area through `document.execCommand`
  (`lib/useTextEdits.ts`), the one way a page adds a step to a text
  field's own undo; setting the value from code would empty it. jsdom
  has no `execCommand`, so tests see the fallback.
- The emoji picker is frimousse (MIT, `components/ui/emoji-picker.tsx`;
  a lint rule keeps it there, as with `@ui-sdk/*`) with Emojibase's data
  bundled (`lib/emojiData.ts`, a chunk loaded when a picker first opens):
  nothing is fetched, as the Content Security Policy demands. Emoji newer
  than `newestEmojiVersion` are left out: the window draws emoji with the
  system's font, and an older macOS cannot draw newer ones. Both
  packages are pinned exactly, because the picker's parts and the data's
  shape (`toPickerData`) depend on their internals.
- The picker's popover opens in place inside the box's bottom row, so a
  press in it must not count as a press on the row (`focusTextFromRow`
  ignores `[role=dialog]`), or the focus leaves it and it closes.
- The shortcuts (`FormattingShortcuts`) act only in the box that has the
  focus: two boxes (the channel's and a thread's) register the same keys,
  and `when` picks the one. No edit applies during an input method's
  composition (`useTextEdits`).
- Keys, as in Slack, decided from the parser's own reading
  (`isInCodeBlock`, `continuedList`): Enter sends, except inside a code
  block (between the fences, or after a fence never closed), where it is
  a new line and Cmd+Enter sends; Shift+Enter in a bulleted or numbered
  list starts the next item (the next number), and on an empty item ends
  the list. The mention picker takes Enter first, and an input method's
  Enter is left alone.
- What is sent is exactly what the box shows (after the mention
  conversion): never clean markers up at send, since the person may have
  typed them (`2 ** 10`). A format pressed with nothing selected puts
  empty markers at the caret; the box remembers that one pair, and takes
  it away through the same edit path when the caret leaves it with
  nothing typed inside, forgetting it as soon as the text changes
  (`insertedPairOf`, `leftEmptyPair`). The link button and its shortcuts
  do nothing inside code (`canInsertLink`).
- Formatting and the mention rules run at a press or a key, so each reads
  the draft a bounded number of times however many lines or people
  (`test/formattingWork.test.ts` counts the parser's calls).
- An edit box is the message box itself (`MessageComposer` with `edit`),
  drawn in the row in place of the text, never a second box to keep in
  step, with the same keys, except that Enter saves (empty or blank, it
  asks to delete the message, which the hint says, except a message with
  files, or whose files were not carried over (`filesNotCopied`), which
  saves its empty text: `savesEmptyText`, the main process's
  and the server's rule too), Escape cancels once the
  picker and the popovers had it, and Up arrow in an empty message box
  edits the person's last message (`onEditLast`). `@channel` or `@here`
  the saved text did not count (`mentionClaimsOf`) asks first, in the
  words of saving. The thread panel leaves an Escape from inside
  `[data-message-edit]` to the box, and one pressed inside any open
  dialog, menu or list box to that popup, wherever it renders
  (`isInsidePopup`).

### Link previews in the desktop app

The server reads the pages ("Link previews on the server"); the app only
shows what a read by position answers (`Message.linkPreviews`,
`linkPreviewsRemoved`). The traps:

- Previews come into the view through `toMessageView`, into the cache
  (layout 19) and through the catch-up of changes like any field that
  moves with `change`: a page read, a Remove preview and a Show previews
  each stamp the message and tell a quiet `MessagesChanged`
  (`reactionOnly`), so nothing new reads them.
- The workspace's switch is `WorkspaceView.linkPreviews` (kept in the
  cache, so a start offline hides the cards too); off, the view is built
  with every message's previews left out (`withoutLinkPreviews` in
  `messagesForView`), cached ones included, with nothing deleted, so the
  window has no switch to read. While it is off the server sends none,
  so messages read or changed meanwhile hold none: when it turns back on
  (`followLinkPreviewSwitches`, pure, in `linkPreviewSwitches.ts`),
  `Messages` drops every cached run of that workspace's channels and
  reads the channel on screen with a fresh newest page. Rare by design;
  do not try to patch rows in place. Accepted: a load already out when
  it turns on can save a run read while off, whose messages show no
  preview until they next change.
- Remove preview and Show previews (`messageLinkPreviews.ts` says the
  rules) are a reaction's kin: never queued, one request out per
  message with the next press waiting, a removed card gone at once
  (`withRemovalsShown`, applied when the view is built, never stored),
  a failure with Try again and Dismiss (`FailedChangeLine`). Who may is
  one rule, `mayChangeLinkPreviews` in `@zeke/shared/linkPreviewRules`
  (the person's own written message from Zeke), for the main process
  and the window (which adds "while they may post"); the server decides.
  Several links go as one call (`removeLinkPreviews`), ordered by the
  main process.
- Pictures go through the app's scheme
  (`zeke-file://link-preview/<account>/<workspace>/<channel>/<message>/<position>/<image|icon>`,
  `@zeke/shared/linkPreviewPictures`), read back strictly, served only
  for a `ready` card on screen that says it has that picture
  (`Messages.heldLinkPreview`), bounded by the server's sizes and by
  their own header before the window decodes them (4 megapixels for an
  image, 512 pixels a side for an icon), kept in memory only (the picture
  memory, keyed by the place, the preview's link and the message's
  `change`, so a page read again is never answered from an older
  picture) and never a refusal, so Try again (`?attempt=`) asks again.
  The window never holds a page's or a picture's address.
- A card's site row always shows the link's host (`hostOf`, `www.`
  stripped) beside the page's `og:site_name` ("PayPal · evil.example",
  `siteLabelOf`), the host alone when the name is the host
  (`siteNameOf`): a page names itself as it likes, so never draw its
  site name without the host, in the row or the card's accessible name.
  The host's end is what says whose page it is: the site name truncates
  first, the host never shrinks, and a long one is cut at its start,
  keeping its last two labels (`hostCut`), never from its end.
- Rows stay memoised plain values: a row takes its previews and the
  person's rights over them as one string (`rowPreviewsKeyOf`), its
  change as another, and the list's calls as one object that never
  changes (`PreviewActions`); only a card keeps state (its picture failed, its attempt). The card's height
  is reserved from the claimed image size, never from the loaded image,
  and counts in the row's estimate in the list's measured column
  (`useLinkPreviewsHeight`).
- A card is opened by an invisible button over it, named by the site
  and the title; the × and Try again sit beside it, never inside it.
  The link opens through `openMessageLink` (`safeLinkUrl`, asked again
  in the main process).
- Never log a link, a title or a description;
  `test/MessageLinkPreviews.test.ts` and `test/MessageFiles.test.ts`
  check the captured logs.

### Message retention in the desktop app

"Keep messages" (issue #154; the server's side is "Message retention on
the server"): Settings › Messages' History group (`messages-settings.tsx`),
a channel's "Keep messages" submenu in its "…" menu
(`keep-messages-menu.tsx`, in `channel-page.tsx`'s menu, over
`DropdownMenuSub` in `components/ui/dropdown-menu.tsx`), the one
confirmation both open (`keep-messages-dialog.tsx`) and the line at the
top of a channel's history (`message-list.tsx`); the words and the rule
of "shorter" are `lib/messageRetention.ts`. The traps:

- A choice needs the server and is never queued
  (`Workspaces.setMessageRetention`, `Channels.setMessageRetention`, by
  their actions' rules). The select and the checks move only with the
  view the answer puts in place; each setter answers whether it was
  saved with the notice's sentence that call left
  (`MessageRetentionSaveAnswer`), which the IPC hands on, so the
  confirmation stays open saying why.
- What a channel keeps is always its own choice, else its workspace's
  current one (`effectiveRetention`; `channelKeepOf` in the window,
  `keepOfCachedChannel` in the cache), never the channel's `keep`: the
  server answered it with that channel list, which a change of the
  workspace's choice does not bring again while another workspace is
  selected, and a stale shorter one would drop history the server keeps.
- Only a shorter choice asks first (`isShorterRetention`: later in
  `retentionChoices`); a channel's is compared by what it keeps now and
  what it would keep (following the workspace keeps the workspace's).
  "Delete older messages" is off while the estimate counts, and on once
  it answers, a failed one included, so an estimate never blocks it.
  The estimate is read only while the confirmation is open, once per
  request, kept nowhere, and a failure reads as `EstimateUnknown`: the
  words then say it without numbers.
- Deleted messages reach the cache the usual way: the sweep's quiet
  `MessagesChanged` makes the catch-up of changes tombstone them, on
  screen and through the cached pass, and their text leaves the log as
  any text written over. `Cache.dropRunsPastRetention` is the second way,
  for what an app offline or closed missed: a run that still holds a
  written message (no `event`: history lines and a Slack link's line stay
  for ever, as the server's `isRetentionCandidateRow` says) not deleted
  below the cutoff less `retentionGraceDays` is dropped
  whole (`cache/retentionRuns.ts` says why the whole run, why by position
  and why the grace), looked for in at most `retentionLookRows` rows of
  `messages_position_key` (a plan test holds it). `Messages` asks for it
  per workspace when what it keeps changes, and every
  `retentionCheckSpacingMillis` otherwise (`retentionChecks.ts`), at
  `Workspaces`' and `Channels`' changes; the channel on screen whose run
  went reads a fresh newest page.

### Reactions in the window

The main process owns every press and shows it at once in the view
(see "Messages in the desktop app"): the window keeps no reaction
state, and calls `setReaction` with the canonical emoji. The traps:

- Rows stay memoised plain values (`reactionsKeyOf`,
  `reactionFailuresByMessage`), and a row of pills is plain buttons
  (`PlainToggle`), with no tooltip, picker trigger or connection state of
  its own: a channel can show hundreds. What changes with the connection
  or the composer choices renders no row and no pill
  (`test/messageListMemo.test.tsx`): the one bar reads the quick reactions
  and the list's `RowsBlockedContext`; the pills are dimmed by the list's
  `data-reacting-blocked`, and a press reads the reason when it happens.
- One emoji picker and one tooltip per list (`ListReactionPicker`,
  `ListReactionTooltip`), opened against the Add reaction or pill in use;
  the tooltip reads the list's current messages, so it follows a reaction
  arriving while open. Opened from a bar, the picker keeps that row's bar
  through the store's `menuOpenChanged`, as the More menu does.
- The bar takes its quick three when it mounts and keeps them until it
  goes: a press reorders them, and a button moving under the pointer
  would add another emoji. Pills and quick reactions are named by the
  emoji's name (`lib/emojiNames.ts`, loaded by the first list with pills
  or the bar; the emoji itself until then).
- Whoever may post reacts (`canPost`, the fact behind "Join to post"):
  someone else sees the pills unpressable and no reaction in the bar.
  Off with Edit's reason (`editBlockedReason`), and a new emoji on a
  message with `maxReactionsPerMessage` is off too (a pick in the open
  picker says so there); a disabled control stays focusable and its
  tooltip says why.
- The pills are one tab stop with arrows between them (their own keys,
  not UI SDK's toolbar) after the text and before the thread line, drawn
  only for a message with at least one reaction: the bar adds the first. Their height counts in the
  row's estimate (`reactionsHeight`), and their focus outline is drawn
  inside, since the row clips what it draws outside (`content-visibility`).
  Pills appearing or going change a row's height, never the rows:
  `useListScroll` takes it for no removal and keeps the bottom, as for a
  thread's line.
- A pill keyed by its emoji unmounts with the focus when the person's
  press removes it: `useFocusAfterPillGone` hands the focus on (the next
  pill, the previous, Add reaction, the bar's Add reaction, also when the
  picker took back the last reaction).
- A failed press's line is the edit's (`FailedChangeLine`), one per
  emoji, announced only when it appears on a row already drawn
  (`useAnnouncedLines`, `useAnnouncedLine` per key).

### Custom emoji in the desktop app

`CustomEmoji` (`src/main/customEmoji`) follows the selected workspace
like `Members` (`customEmojiLists.ts` holds its rules); the server's side
is "Custom emoji on the server". The traps:

- The list is loaded for every selected workspace (the window draws
  `:name:` in messages with it); the import from Slack only while
  Settings › Emoji is shown (`showCustomEmojiSettings`), and a running
  import is read again every `importPollMillis` there, since one that
  only leaves emoji out tells the room nothing. `Live` reloads the list
  on `CustomEmojiChanged` and after every live open and passed check,
  and on `SlackChanged` only the import (readiness follows the person's
  own Slack account), and only while it is shown.
- Every action needs the server and is never queued; a failure shows
  where it was taken (`addFailure` in the dialog, `removeFailure` in the
  confirmation, `importFailure` on the import's row). A removal answered
  `CustomEmojiNotFound` counts as done. A `WorkspaceNotFound` only marks
  the list unreachable: `Members` and `Channels` take the workspace out.
- An image to add reaches the main process as an attachment's does
  (`handedFilesOf` in the preload, capped at the emoji's limit; decoded
  by the attachments' `handedFileOf`), read as one
  (`handedEmojiImage.ts`: `checkPath`,
  `checkPasted`, `readWhole` of `attachmentSources.ts`, never past
  256 KB) and checked by `customEmojiImageOf` before it is sent. The add
  is claimed before the file is read, so a second press sends nothing. The
  window checks the bytes too before it previews one (a small file can
  say a huge picture).
- An emoji's image is `zeke-file://custom-emoji/<account>/<workspace>/<emoji>`
  (`@zeke/shared/customEmojiPictures`), read back strictly, served only
  for an emoji of the list on screen, fetched with the account's
  `signed-in` token, bounded by size and header before the window
  decodes it, and kept by the picture memory by its id (an id names one
  image for ever). The memory reads at most `defaultReadsAtOnce` (6)
  pictures at a time, merging repeats, each read within
  `defaultReadTimeoutMillis` (a stalled body gives its slot back), and every emoji `<img>` is
  `loading="lazy"` (a still loads once near the screen): Settings ›
  Emoji's list can hold 2,000, drawn still.
- In the window, `:name:` is cut out of text pieces outside code by
  `emojiTextPieces` (never touching a letter or digit, never a standard
  emoji's name, never inside a link's text), and drawn by a leaf (`CustomEmojiInText`, `ReactionFace`)
  that reads `CustomEmojiContext`: rows stay memoised plain values, and a
  list change renders those leaves alone (`test/messageListMemo.test.tsx`).
  `useCustomEmoji` rebuilds the context only when what it draws changes,
  so an add's progress renders nothing. Before the first answer a name
  shows as typed; after it, one the workspace lacks is a quiet chip.
- An animated emoji is drawn still (its first frame onto a canvas,
  `StillImage`) in the picker until pointed at, in Settings' list, and
  everywhere while the system reduces motion: an `<img>` of a GIF cannot
  be paused. The canvas's bitmap is the box's size times the pixel ratio
  (`stillCanvasSide`, never past the image's own), measured once the
  image loads; a box not laid out (0 while the page is hidden) waits for
  its first size from a `ResizeObserver`. Unmounting releases the bitmap.
  A failed load shows the name.
- The picker adds the workspace's emoji as frimousse data of their own
  (`withCustomEmoji`: the first category, named after the workspace, each
  `:name:` with its names as tags, so search finds aliases), drawn
  through `EmojiFaceContext`. A pick inserts `:name:`; a reaction picks
  it through `reactionOf`. Recent emoji may hold `:name:` and show only
  while the workspace has it. Quick reactions stay Unicode: they are per
  computer, and only `isReactionEmoji` presses count toward them.
- Typing `:` and two letters in any message box (a channel's, a
  thread's, an edit box) offers emoji (`lib/emojiSuggestions.ts` says the
  rules): the `:` trigger beside `@` in the box's one trigger menu
  (`useComposerTriggers`). Every choice (the workspace's by each name,
  then the standard ones by Slack shortcode, once the window's emoji
  names have loaded on the box's first focus) is the menu's data, narrowed
  by `emojiFilterFor`, whose search runs once per match (the menu's own,
  `picker.getMatch()`): never
  composed items, which register a render late (the menu decides to open
  before React draws the new query's), and never a loader (its debounce
  shows "Loading", open, swallowing Enter). The menu keeps its data's
  order, so only the best tier of match shows. Fewer than two letters, a
  word character before the colon (UI SDK's `word` boundary), code, or an
  emoticon (a query not starting with a letter or digit matches only a
  name that starts with it: `:-1` works, `:-P` offers nothing) offers
  nothing, so the menu stays closed and Enter sends. The people
  are drawn whenever the trigger is not `:` (closed included), for the
  same reason. A pick writes a custom emoji as `:name:`, a standard one as
  its character, then a space.
- Settings › Emoji is listed for everyone but guests (`canAddCustomEmoji`).
  "Connect your Slack account again" starts the person's own connect
  with `emoji: true` (`connectOwnSlack(…, true)`), so only they connect
  again.

### Slack bridge on the server

Connecting a workspace's Slack through Zeke Sync, its events address and
its tokens. How to create the app and where its secrets go is
`docs/operations/slack-app.md`, running it `docs/operations/slack-bridge.md`;
the steps are the header of
`packages/shared/src/Slack.ts`, their rules the header of
`packages/db/src/slackConnections.ts`. The traps:

- Slack is called only through `slack/slackApi.ts` (plain `fetch`, one
  `callSlack` that maps every failure to a tagged error, 429 with
  `Retry-After` included). Tests hand it `test/fakeSlack.ts` as its
  `fetch`; no test calls Slack. Slack's types come from `@slack/types`,
  pinned exactly.
- A user token is encrypted before it reaches Postgres
  (`slackTokens.ts`: AES-256-GCM, the row's workspace and person as
  additional data, the key's version stored beside it); the bot's token
  the same way, bound to the workspace and the Slack team under its own
  prefix (`slack-bot-token:v1:<workspace>:<team>`). Never log,
  answer or put in an error a token, a code, a state, a Slack id or a
  name; `test/slack.test.ts` checks the captured logs. Keep
  `SLACK_TOKEN_ENCRYPTION_KEY` once tokens exist: another key reads none.
- The four Slack secrets are optional together (`slackSetUp.ts`):
  without them the server runs and says Slack is not set up; some of
  them, or a key that is not 32 bytes, stop the start with a sentence
  that quotes no value. The scopes of read marks
  (`slackReadMarkScopes` in `slackOAuth.ts`) are optional scopes, and one
  switch, `SLACK_READ_MARKS=off`, stops asking for them; the settings
  file and the guide name it, and a test holds the file's `user` and
  `user_optional` lists to the code's, and its `user_events` to
  `slackUserEvents` in `slackRoutes.ts`. A person who declines them still
  connects (`grantsReadMarks`, in `@zeke/shared/slackReadMarks`, reads
  the scopes kept on the account). See "Read marks in Slack" below.
- A token whose decryption fails, or that Slack answers is dead, must
  surface: every call as a person goes through `Slack.withAccountToken`,
  which marks the account `revoked` with `revoked_reason`
  (`markSlackAccountDead`; the workspace too for its last token) and
  tells the room. The connection's view (`GET …/slack`) decrypts the
  person's own token too (Web Crypto, no Slack call, one decrypt per
  load), so a changed key never shows "Connected". The page says "Zeke
  can no longer read this connection. Connect again." for `unreadable`.
  An unreadable token is never deleted at once: the account's moves to
  the revocation queue, and a queued token that does not decrypt waits
  its backoff, so the old key put back within `slackRevokeGiveUpDays`
  revokes them (it never reconnects an account).
- The OAuth callback never finishes a connection: the browser proves
  nothing about who is asking. It spends the state, holds Slack's answer
  on the attempt, and shows a finish code (with the Zeke workspace's
  name, escaped, and the attempt's id in the app link); only
  `POST /api/slack/connect/finish` with the starter's own session
  connects. The redirect address comes from the public origin alone,
  never from the request. The authorize address asks `scope=` (the bot's
  scopes, `slackBotScopes`) only for a workspace connection on a server
  with `SLACK_BOT=on`; a person's own connection asks `user_scope` alone,
  and with `SLACK_BOT=off` every address is exactly what it was before
  the bot.
- Decided (owner): Zeke Sync posts, under the author's Zeke name, for
  people with no connected account; never as itself; joins only linked
  channels. Its token is kept, it is put in the linked channels, and it
  posts (see "Writing to Slack from Zeke"), and reads for Zeke (below).
- The bot as a reader (`slack/slackBotReads.ts` says the rules;
  `SLACK_BOT=on` only, else no query is made and every read goes as
  before): in a linked channel it is in (`findSlackBotReader`: a ready
  bot, an active link, `botInNow`), `readAsBot` reads first, through
  `withBotToken`, for `conversations.history`, `conversations.replies`,
  `users.info` and `bots.info` in `readSlack` (the history copy, live
  reads such as `liveMessageAt`, a message's author), the link's boundary,
  the lost-post read of a person's post (a bot post's is read once, with
  the bot's token), and downloads of files left in Slack (the `bot` source
  of `slackFileReaders.ts`, which takes one of the four readers' places);
  people's tokens read only when it does not. Never a channel that is not
  linked, and its answer goes only where a person's would; a private
  channel is still listed by people's own memberships alone
  (`listedChannels`). `not_in_channel` (or any `channel_not_found`) notes
  the bot out (`markSlackBotNotInChannel`, never a removal) and a dead
  token marks it revoked; both fall back to people's tokens in the same
  run. Every other answer is the caller's, as a person's would be: a rate
  limit or Slack out of reach waits, pausing the method in `slack_pauses`
  (Slack's limit is per app, workspace and method, whatever the token), so
  no other token spends the shared call; a deleted file ends a download;
  another refusal tries people's tokens. A missing scope (`missing_scope`)
  keeps the bot off that method in that workspace for an hour
  (`botMissingScopeMillis`, the Worker's memory), people's tokens reading
  meanwhile. The bot has `users:read` and never `users:read.email`: a
  person it reads tells Zeke no email (`emailTold` false), so a stored
  email and its match stay. Its `team.info`, `conversations.info`,
  `chat.getPermalink` and the file copy keep people's tokens. With
  `SLACK_BOT=on`, a message whose author nobody can read is never dropped:
  a Slack user is kept as "Slack user" (`saveUnreadSlackPerson`, never
  over a row a read saved, then `rematch`, so a member whose own account
  it is is matched at once). Such a row counts as not read (a person named
  "Slack user" with no display name, picture or match, no column of its
  own): `users.info` is asked again for a message of theirs an hour after
  the last try (`rereadDue`, `markSlackPersonReadTried` on `updated_at`),
  and a read, the next read of Slack's people or a `user_change` writes it
  over, the authors' pass then naming and matching their messages. An app
  known only by its bot id is skipped when Slack refused it, as before,
  and tried again later only when nobody could ask. With it off, such a
  message is skipped, as before the bot. Slack's `message.*` deliveries
  through the bot are stored like any (the route never reads
  `authorizations`, which names one installation of several) and once
  (`dedupe_key`). With `SLACK_BOT=off` the live consumer skips a message
  delivered through the bot alone (every stored `authorizations` entry
  `is_bot`) of a private linked channel nobody connected is in
  (`slackChannelHasConnectedMember`, the tab's `no-member` test), as
  before the bot, its edits and deletes included; a delivery naming a
  person, or whose `authorizations` do not read, is worked as before. In a
  narrow case, a message of someone who just joined, delivered through the
  bot alone, is skipped before Zeke has read their membership. Reactions
  are not part of that skip (the bot has no reaction events, so none come
  through it alone). Decided: if the last connected person leaves a
  private channel the bot is in, the bot keeps syncing it to the private
  Zeke channel's members, as it does while another connected person stays.
- Personal Slack DM sync (live inbound, outbound and read marks):
  - **Events and on-demand discovery:** `message.im`, `message.mpim` and
    `im_created` live strictly in `user_events` (never `bot_events`).
    `storeSlackEvent` distinguishes `"stored"`, `"duplicate"` (already
    settled in `slack_inbox`), and `"unlinked"`. When an unseen
    `message.im`, `message.mpim` or `im_created` arrives for an unlinked
    DM, `slackRoutes.ts` awaits `discoverUnseenDm` (`slackDmDiscovery.ts`),
    which tries opted-in candidate syncers (`listActiveDmSyncersBySlackIds`)
    strictly with their own tokens, rejects missing `imUserId` (never
    guessing a self-DM), skips archived/deleted/bot/app DMs (with a short
    bounded negative cache for terminal non-linkable DMs), links all
    co-opted-in participants, runs `afterLinked` even when a concurrent
    event linked the DM first, and answers `"retry"` (HTTP `503`) on any
    transient Slack or database failure so Slack retries durably.
  - **Bot isolation and outbound (`SlackSync.isDm`, `LinkedChannel.isDm`):**
    The Zeke Sync bot never joins, reads, downloads files for, or posts to
    DMs (`!linked.isDm` short-circuits all bot reads; `slackSyncOf` sets
    `bot: null` for DMs). On a synced DM, `slackSyncOf` exposes
    `slackUserId` only when `allow_dm_sync` is on, the writer's
    `slack_dm_syncs.state` is `'active'`, and their connected account
    grants `grantsDmSync` scopes; anyone else (disconnected, channel-only
    grant, or DM sync turned off) gets `own = null`, so posts, edits,
    deletes, and reactions stay quietly in Zeke with no Slack job and no
    `SlackAccountNeeded` error (only editing/deleting a `fromSlack`
    message still requires the author's own Slack DM sync). Synced 1:1
    DMs stay writable after the other Zeke member leaves the workspace.
    `selectMessages` computes `onlyInZeke` in the page's single statement
    via an uncorrelated `activeDmLinkedAt` InitPlan plus indexed
    `slack_messages` / `slack_outbound` probes (zero per-row work on
    non-DM channels) and `messageWire.ts` emits `onlyInZeke: true` on
    `Message`.
  - **Two-way DM read marks:** `mayMarkInSlack` (`readPositions.ts`) and
    `slackReadMarkFacts` (`slackReadMarks.ts`) branch on DM vs named
    channel, checking `allow_dm_sync`, active `slack_dm_syncs`,
    `im:write`/`mpim:write`, and `dm_read_marks_refused_at` (set by
    `refuseSlackReadMarks(..., { isDm: true })` on `missing_scope` without affecting named
    channel read marks). `slackReadCandidatesStatement`
    (`slackReadsFromSlack.ts`) includes opted-in DMs via PK-indexed left
    joins on `slack_dm_syncs` and `slack_dm_sync_links`.
  - **Shared wire, desktop main & SQLite cache:** `Conversation` /
    `ConversationView` carry optional `slackPeople` and `slack` metadata
    (serialized in `apps/server/src/channelLists.ts`, with `memberCount`
    including Slack-only participants), and `MessageView` carries
    `onlyInZeke`. `canPostInConversation` and `canAddPeopleToConversation`
    in `packages/shared/src/workspacePermissions.ts` mirror the synced-DM
    and Slack-only rules client-side for the window and `Channels`, while
    the server continues enforcing through `checkConversationPerson` and
    `addConversationPeople`. Workspace Slack mutations in `Slack.ts` are
    serialized per account and workspace and reload if a live refresh
    interleaved, and failed own-account disconnects retain `removeCopies`
    for retry. Cache layout 21 persists `messages.only_in_zeke`.
  - **Desktop UI:** `slack-dms.tsx` draws the workspace DM
    policy switch (owners/admins), the "Just for you" personal DM sync row
    (all states: disabled, not connected, permission prompt, clay backfill
    progress bar, active, removing, revoked), and the start/stop dialogs;
    `DisconnectOwnSlackDialog` (`slack-dialogs.tsx`) offers copy removal
    when DM sync is active. `conversations.tsx`, `lib/conversations.ts`,
    `channel-page.tsx`, `message-list.tsx`, `message-rows.tsx`, and
    `slack-dm-history.tsx` show the Slack mark and external company names
    in Direct messages, the group people popover, the padlock DM history
    pill line, composer hints for Zeke-only and Slack-only replies, and
    the `"Only in Zeke"` message indicator.
- The bot in linked channels (`slackBotMembership.ts` in `@zeke/db` says
  the rules, `slack/slackBotMembership.ts` makes the calls; only with
  `SLACK_BOT=on` and a `ready` bot, else nothing is tried, listed or
  shown): a public channel by `conversations.join` with the bot's token;
  a private one by `conversations.invite` with the token of the person
  who acts (who links, approves, or presses "Add Zeke Sync", which is
  `POST slack/links/<id>/bot`, owners and admins; with `SLACK_BOT=off`
  404 for any signed-in member of the workspace),
  only when their own account is in it with `grantsBotInvites`
  (`@zeke/shared/slackBot`). Never a bystander's token: with nobody, the
  try is `no-inviter` and the tab asks for it by hand. A removal in
  Slack (`bot_removed_at`) is never undone by itself, only by that press
  (`force`); each try reads its target again after its check starts, so
  a leave committed meanwhile is never undone. Its membership events go
  through `applySlackChannelEvent` (`withBot`, from `SLACK_BOT`; off, the
  bot is a stranger, as before) under the Slack lock with the doubt rule
  (`bot_member_event_time`); a join's answer and the read of the bot's
  own channels (at the end of a whole read) note when they started
  (`slackBotCheckStart`) and never override a newer write
  (`bot_member_marked_at`). A membership or a try written before the
  bot's current approval (`bot_approved_at`) counts as never written
  (`botInNow`, `botTriedNow` in `slackChannels.ts`), so a bot revoked,
  uninstalled or disconnected and approved again is asked for again,
  and no read takes that for a removal: no write is needed where the bot
  stops being ready. Join and invite honour `slack_pauses`. No new
  lock step: the Slack lock, `slack_channels` (10), `slack_links` (12).
  The tab row's `bot` and `canAddBot` are optional keys, left out with
  `SLACK_BOT=off`.
- The bot posts' pictures (`slackIcons.ts` in `@zeke/shared` and
  `@zeke/db`, `slack/slackIcons.ts`): a bot post's `icon_url` is
  `GET /api/slack/icons/<token>`, a random token per member of a
  workspace and picture (`slack_icons`; `ensureSlackIcon` makes it, and a
  new one when the picture changes, retiring the old). A member's picture
  has one source, `users.image` from Google's sign-in; Zeke stores no
  picture of its own, so a new source must be served with the same rules.
  The route is public and matched before `Auth`: it reads the token back
  every time (current, member active, the picture's digest unchanged),
  fetches through `otherSiteFetch.ts` from Google's picture hosts alone
  (https, redirects by hand within the list, 256 KiB while streaming,
  PNG, JPEG or GIF by the bytes, 5 seconds), answers with `nosniff`, the
  sandbox policy, CORP `cross-origin`, a day's immutable public cache
  and no cookie, and keeps it in `caches.default` keyed by the token
  alone under a host no request names (`pictureCacheOrigin`, a
  `.invalid` name), so no request can reach an entry (a refused fetch as a marker for five
  minutes, so Google is not asked on every hit; read only after the
  token's check; written after the answer). `HEAD` is answered as `GET`
  (same checks, status and headers, no body). A picture that changed, or
  a member who left, leaves their old posts with the app's icon in Slack
  (the old token is the 404, by design). Every token not served, and
  every token with `SLACK_BOT=off` (asked first), is the plain 404 of an
  unknown address: never tell them apart. No picture means no `icon_url`
  (Slack shows the app's icon). Never log a token. Writes are single
  statements, never inside another transaction (no new lock step).
- `SLACK_BOT` (`slackSetUp.ts`) is `off` unless `on`; anything else stops
  the start. It ships `off`, and stays off until the Slack apps have the
  new settings file (the owner's steps in
  `docs/operations/slack-app.md`): with it off and the settings file from
  before the bot, nothing changes, nothing in the view promises the bot
  (`workspace.bot` and `canApproveBot` are left out), and no bot path is
  chosen. The one deliberate difference, whatever the switch: a grant
  whose person's token rotates (`refresh_token` or `expires_in`) is
  refused (`docs/operations/slack-app.md` says why it is safe). Rolling back below the bot: set `SLACK_BOT=off`, wait a
  connection attempt's lifetime plus one sweep by the new Worker, then
  roll back (`docs/operations/slack-bridge.md`, section 5). The attempts'
  check allows a Worker from before the bot to empty the user token
  alone; such a Worker cannot revoke `bot` rows of the queue, which wait
  for the new Worker. Its disconnect or uninstall leaves the bot ready on
  a disconnected row: the next finish of that workspace, and the hourly
  sweep (`releaseSlackBotsOfDisconnected`), queue that bot's token.
- The bot's token (`slack_workspaces.bot_*`, `bot_state` `none`, `ready`
  or `revoked`; the whole token if and only if ready) comes with a
  workspace connection; with the bot on, a workspace connection started
  while connected names the same team (`team=`), which is how a later
  desktop release's Approve asks for the bot. The callback checks it with
  `auth.test` (its bot id and team, and its bot user when Slack's answer
  leaves `bot_user_id` out), refuses and queues a grant whose bot or
  person token carries `refresh_token` or `expires_in` (token rotation
  must stay off: Slack cannot turn it off again), and queues any bot token of an `own`
  connection or of a server with `SLACK_BOT=off`. The finish replaces the
  same bot user in place, queueing nothing (the same grant), and queues
  another's. A disconnect, an uninstall and the last user token going
  queue it (kind `bot` in the revocation queue: `user_id` empty, the bot
  user as `slack_user_id`); `tokens_revoked`'s `bot` ids end the bot
  alone, dead, and the workspace stays connected; the claim forgets a
  queued bot token while that bot user is ready on a connected row of its
  team. An attempt ended for its person's revoked token queues its bot
  token. Every call as the bot goes through `Slack.withBotToken` (`None`
  with `SLACK_BOT=off`), which marks a dead or unreadable token
  (`markSlackBotDead`), and the view decrypts it too with `SLACK_BOT=on`.
  `tokens_revoked` and `app_uninstalled` are both user and bot events (a
  workspace with no bot hears only the first); a second delivery changes
  nothing. A test holds the settings file's
  `bot` scopes, `bot_events` and `user_optional` (`groups:write.invites`
  with read marks') to `slackOAuth.ts`.
- The events address (`POST /api/slack/events`) is matched before
  anything asks `Auth`, caps the body, and checks the signature and the
  timestamp on the raw bytes before anything parses them. It answers 200
  at once and does any work after, in the background
  (`Rooms.inBackground`); layer 1 acts only on `tokens_revoked` and
  `app_uninstalled` and stores no other event.
- A Slack workspace connects to one Zeke workspace at a time (the partial
  unique index on `slack_workspaces`), since events are routed by team.
- `slack_channels.kind` separates named channels (`'channel'`) from personal
  DMs (`'im'`, `'mpim'`, which are always private by CHECK constraint). Every
  query that lists, counts, manually links/unlinks, auto-syncs, bot-joins,
  or channel-read-prunes `slack_channels` must repeat `isNamedSlackChannel`
  from `packages/db/src/schema.ts` so DMs never leak into channel paths.
  Shared link readers (`listSlackChannelReaders`, `findSlackLinkToRead`,
  `listSlackLinksToRead`, `boundaryOf`) branch explicitly on `isDm` so DM
  links use ONLY active opted-in DM syncers' tokens and never the bot or
  `slack_channel_members`.
- A Slack write takes the workspace's Slack lock (`lockSlackOf`, an
  advisory lock) after its member rows and before any Slack row: the
  first connection has no `slack_workspaces` row to lock, and two admins
  finishing at once for two Slack workspaces would each find none. The
  one combined lock order is the list in the header of
  `slackConnections.ts`: member rows (the actor's, plus for an admin's
  choice in the Members tab the chosen member's, in the same statement,
  so a removal cannot slip between the check and the match), a channel
  row (a link to an existing channel, and a Slack event's write into its
  linked channel, through `lockChannel`), the Slack lock, attempts (all
  a write needs in one statement, in `id` order, whatever they hold),
  `slack_workspaces`, `slack_accounts`, `slack_people_reads`,
  `slack_people`, `slack_channel_reads`, then
  `slack_channel_person_reads`, `slack_channels`,
  `slack_channel_departures`, then `slack_channel_members`, then
  `slack_dm_syncs` (step 11b), `slack_links` then `slack_dm_sync_links`
  (step 12, whose `link_id` references `slack_links.id` and every writer
  holds the Slack lock), `slack_history_copies` (step 13), the revocation
  queue (step 14), `slack_messages` (step 15), `slack_files` (step 15c),
  then the channel's `messages`, `message_reactions` and `slack_reactions`
  (step 16). A
  write skips steps, never goes back; no channel write takes the Slack
  lock, and a Slack event's write takes no member row and never the
  Slack lock. A channel event decides everything first, then writes in
  that order; the header names the writes that touch many of these
  (`mergeChannelIds`, `endSlackChannelsRead`, `forgetSlackChannelsOf`,
  which keeps the old workspace's channels and deletes their departures,
  memberships and DM syncs before turning their links off). Every write that ends
  accounts deletes their membership rows after them and before the links
  (`forgetSlackMembershipsOf`), with or without the Slack lock. A member's
  leaving or removal (`takeSlackTokensOf`) takes the Slack lock after
  member rows and before any Slack row so it serializes with concurrent
  stops on shared DM links, while still taking the person's attempts
  before their account in `id` order so lockless events and sweeps never
  wait in a circle with it. The sweep locks the attempts
  with and without a token together: one statement per kind locked a
  person's attempts out of `id` order and deadlocked with that person's
  removal.
- A token that leaves our rows moves to `slack_tokens_to_revoke` in the
  same transaction, still encrypted for its row: a disconnect's, a
  refused finish's (`endSlackConnectAttempt`), a finish replacing another
  Slack user's token, an attempt approved and never finished (the
  sweep), a member's who leaves or is removed (`takeSlackTokensOf` inside
  that write; the route hands the ids to `Slack.revokeQueuedSoon`), and
  every token the callback does not keep (`queueSlackTokenRevoke`: an
  Enterprise install, `auth.test` failing, an attempt that could not hold
  it). Never call `auth.revoke` anywhere else, but for one exception: a
  bot token the callback does not keep whose team or bot user is unknown
  (an Enterprise install, or no `bot_user_id` with `auth.test` failing)
  cannot be queued, since the queue keeps a token by its team and Slack
  user, so it is revoked at once with itself, as a best effort, unless it
  is the very token a ready bot of that team holds (on any connected
  workspace, as the claim spares it). The server revokes the
  queued rows right after, each apart from the others (parallel, each
  call with its own timeout); the hourly sweep retries what is left, at
  most `revokesPerClaim` a run, after `Retry-After` or a backoff, and
  gives up after `slackRevokeGiveUpDays`. Slack hands back the same grant
  on every authorization (the header of `slackConnections.ts` links
  Slack's page), so connecting again as the same Slack user replaces the
  token and queues nothing, and the claim (`claimSlackTokensToRevoke`),
  just before Slack is called, forgets a token whose Slack user is
  connected anywhere or held by an attempt whose finish code works. One
  window is accepted: that Slack user connecting again while the revoke
  is out gets the same grant, which the revoke ends; the next call with
  it (`Slack.withAccountToken`) marks it dead and the card asks to
  connect again. So is a second: a disconnect that lands while another
  admin's callback is between exchanging the code and holding the
  result lets that attempt finish with a token the disconnect revoked;
  it heals the same way. The revocation right after a queueing runs
  through `Rooms.inBackground`, which a server without rooms skips: there
  only the hourly sweep revokes, `revokesPerClaim` an hour.
- A disconnect, `tokens_revoked` and `app_uninstalled` end the attempts
  holding a token (a dead token never finishes); a start replaces the
  member's attempts holding none and refuses while five wait
  (`SlackTooManyAttempts`).
- The hourly cron runs the files sweep and the Slack sweep apart
  (`hourlySweeps.ts`): one failing never skips the other. The files and
  retention sweeps share one budget of calls a run (`sweepBudget.ts`).
- The Slack sweep acts on every workspace in the database. Test files
  run side by side on one Postgres, each with its own stand-in for
  Slack, so a test's sweep keeps to its own workspaces (`sweepOnly` in
  `Slack.fromDatabase`, the `onlyWorkspaceIds` of the sweep's `@zeke/db`
  operations): one file's sweep otherwise takes another's expired
  attempts, queued tokens or due read of people or channels, and the
  second test fails now and then in `pnpm check` only.
- Every change tells the workspace's room `SlackChanged`, from our rows'
  workspace id only (`tellSlackChanged`, `tellSlackChangedAfter` for an
  event's write or a read of people). Nothing is added to sending or
  loading a channel. Each telling says `linksChanged`: true only for what
  changes the channel list's Slack mark (a link, an unlink, every unlink
  of a disconnect, an uninstall or a last dead token, a now-private
  unlink, a linked channel renamed or given a new id); the apps reload
  `GET channels` only then. A notice without it (from a Worker before
  the field) is not known, so every app reloads `GET channels` on every
  `SlackChanged` until the Worker is deployed; before this layer a
  `SlackChanged` never reloaded the channel list.
- A member's own account (`purpose` `own`) is anyone's, guests
  included, once the workspace is connected: a guest reads linked
  channels within their limits and may write in them as themselves.
  Slack's address names the connected team (`team=`, only a hint), so
  the finish checks the team again (`SlackOtherTeam`). One Slack account
  belongs to one member of a workspace (the partial unique index on
  `slack_accounts`). Disconnecting it revokes its token by the rule
  above (the revocation queue and its claim).
- Slack's people (`slack_people`; `slackPeople.ts` says the rules,
  `slackPeopleReads.ts` the read's) are read with `users.list` (Tier 2: a page of 200 every 3 seconds,
  `peopleRead.ts`) with a connected account's token, after a workspace
  connects, on Refresh, and a day after the last read, within a time
  budget: 8 seconds after a request (inside `Rooms.inBackground`'s 10),
  30 a workspace in the hourly sweep. Each page is saved with its next
  cursor under the read's lease, so a read cut short goes on where it
  stopped, and Slack's `Retry-After` pauses it in Postgres; never read
  the whole list in one request. A token Slack ends turns that account
  `revoked` and the next is tried. Only active members' connected
  tokens read (an expired guest keeps their row), asked again before
  every page. Connecting the workspace to another Slack workspace
  deletes the old one's people and read state in the finish. Known
  limits, not fixed: a read moves about 2,000 people per workspace per
  hour (the sweep's 30 seconds, plus 8 per request), so a very large
  Slack takes many hours and its matches are worked out again only at
  its end; with more than a couple of hundred connected workspaces the
  daily reads fall behind (`sweepReadsPerRun` a run); and people of
  another company who leave the shared channels stay listed.
- A wrong match is an impersonation: it will put a Slack person's words
  under a member's name. Email matching (`email`) needs a person of the
  connected Slack workspace whose email Slack marks confirmed
  (`is_email_confirmed` `true`, `slackUsers.ts`) and an active member
  whose sign-in email is verified (`users.email_verified`), in any case.
  A user object tells the email (`emailTold`) only with that flag `true`,
  a present, non-empty `profile.email` and a token with
  `users:read.email`; `false` tells "no usable email" (it goes, and its
  match ends in the same write). Anything else (no flag, a `null` or
  empty email, no scope) is "not told", never "none": the stored email
  and its match stay. A told email that changed ends its email match in
  the write that stores it (`upsertPeople`).
  An admin's match (`admin`) and "Not in Zeke" (`admin_unmatched`, shown
  "Set by an admin") win over it, and apps, people of another company
  and people Slack says are deleted are never matched (a deleted person
  loses every match, an admin's too). A member who connects their own
  Slack account (either purpose) is that account's person (`account`,
  "Connected their Slack"), over any email match on either side, but
  never over an admin's hand: made in the finish under the Slack lock
  (`matchSlackAccountOf`) when the person was read already, else by the
  next rematch from the `slack_accounts` row. Connecting another Slack
  user's account ends the old account match, matched anew or not;
  disconnecting keeps it (decided: the person stays who they were).
  Every match, an admin's too, ends when the member leaves or is
  removed (`endSlackMatchesOf`, in `takeSlackTokensOf`): at once, or at
  the next rematch for a race (it skips the Slack lock, so a rematch
  beside it can keep the match a moment; readers ask for an active
  member), and at the next
  rematch once they are no longer active (a guest's end date). A match
  that ended never comes back by itself: every write that makes someone
  with no active row active (`setGuestAccessEnd` and `changeMemberRole`
  for a lapsed guest, `acceptInvite`) ends their matches in the same
  write, and the next rematch makes the account and email ones again;
  an admin's choice locks the chosen member's row. Matches
  are worked out again lazily: after a read, after an event for that
  person, and before a people tab's first page without a search, once
  a minute at most (`rematched_at`, claimed in one statement before the
  Slack lock). Joining a workspace writes nothing here; keep it so. Every
  write of `slack_people`, and of `slack_people_reads` from a member or a
  page, takes the workspace's Slack lock (`lockSlackOf`, `slackLock.ts`)
  first; the leave's one update skips it, as `takeSlackTokensOf` does.
- An admin's choice (`MatchSlackPersonRequest`: a member, `notInZeke` or
  `automatic`, which takes their earlier choice away and works the
  person's match out again) that changes nothing writes and tells
  nothing: choosing the member already matched keeps how ("Matched by
  email" never turns "Matched by an admin" by a Save). A member no
  longer active is refused first, even the one already matched. A
  member the choice takes the person away from is matched again by
  their own account or email in the same write (`rematchMember`).
- For the later layers: an email match will attribute that Slack
  person's messages to the member, so it trusts the email as Slack stores
  it, including one an identity provider set through SCIM; an owner or
  admin who doubts one unmatches it by hand ("Not in Zeke"). Attribution
  must ask for an active member (`activeMember`) whenever it reads a
  match, never take `matched_user_id` alone: a guest's end date passes
  with no write.
- An email is kept only for matching and never answered, logged or sent
  to the window; nor is a Slack id (a person's id in the answers is
  Zeke's own). `is_app_user` is no app (it says the person authorized
  the calling app): an app is `is_bot`, `is_workflow_bot` or Slackbot.
- A `user_change` (sent for status changes too) costs one upsert that
  writes nothing unless something kept changed, and tells the room only
  when the Members or Apps tab would show something else (a new person,
  a match, a person who joins or leaves either tab).
- The Members tab (desktop 0.1.11) is a roster, not a match rule: the
  connected Slack workspace's own full members who are not apps or
  deactivated (`isSlackRosterMember` in `schema.ts`, the condition of
  `slack_people_roster_idx`, which every roster query repeats); the Apps
  tab is `isSlackListedApp` (`slack_people_apps_idx`). A guest is matched
  and shown in messages as anyone else. `slack_people.full_member` is
  Slack's word that they are no guest (`is_restricted`,
  `is_ultra_restricted`) and no invitee who has not joined
  (`is_invited_user`), read by `toPersonInput` and told or not as an
  email is: a read that says nothing keeps the stored fact. A row no
  read has told (`null`: a person kept while not read yet, a Slack
  Connect outsider or guest seen only in a message, and rows from before
  the column) is off the roster until a read tells. So Members is not
  empty after the deploy, the migration `slack_people_read_again` makes
  every read not under way due from its first page: the next hourly
  sweep (or Refresh) tells every row; a read already under way goes on,
  and the pages it read before wait for the next daily read. A Worker
  from before the column, still running in the deploy's window, can
  finish that read without writing `full_member`: those rows then wait
  for the next daily read or a Refresh.
  The queries are `slackPeopleTabs.ts` (rows read through
  `slackPeopleRows.ts`). `GET …/slack/people` lists a tab only with
  `?tab=` (`members`, with `?filter=`, or `apps`), and with none every
  person not deleted (`everyone`), as desktop 0.1.10 and earlier ask; its
  first Members page answers each filter's count in one statement over
  the roster (`membersCountsQuery`), whatever the search, the
  connection's summary every listing's count in one more
  (`listingCountsQuery`), and a plan test holds them to their indexes.
  "Invited" is the one honest fact Zeke has, since invites are links: an
  owner or admin made a link from that person's row
  (`workspace_invites.slack_person_id`, a plain id with no foreign key, so
  deleting people never locks an invite row), it is still live
  (`isLiveInvite`), and the person is matched to no active member. Such a
  link works once (`isSingleUseInvite`), and its create, revoke and
  accept tell the room `SlackChanged` (`tellSlackPersonInvite` in
  `inviteRoutes.ts`). A create naming a person not of the workspace's
  roster (unknown, another workspace's, off the roster, not an id) is the
  one 404 `SlackPersonNotFound` and makes nothing, so a link meant for one
  person never becomes a link for anyone; the desktop app offers Invite
  to Zeke only to a server with tabs, since one before them ignores the
  person. A rollback below this change makes those links multi-use: a
  Worker from before it never marks a member link used.
- Slack's channels (`slack_channels`, `slack_channel_members`;
  `slackChannels.ts` says the rules) are read in two phases:
  `conversations.list` with one token (Tier 2, every public channel),
  then `users.conversations` with each connected person's own token
  (Tier 3: their private channels and which channels they are in, one
  page per person, never a call per channel). The read is resumable like
  the people's, runs after the workspace connects, on Refresh, when an
  event names a channel Zeke does not know, and daily in the sweep. Each
  read stamps its `read_id` on what it sees; its end marks the rest
  `gone`, unless a person was skipped. Someone's own connect, or a join
  to a linked or `gone` channel, makes only that person's channels due
  (`slack_channel_person_reads`), read once no whole read is due, so
  connections one after another never restart a read under way. Made
  due again past its first page, a person's read goes on and its last
  page starts a fresh one (`due_again`), so joins in a row never starve
  it; before its first page, the newer read replaces it and the run
  moves on to that one (`replaced`). Its start is compared as a
  timestamp (`= $1::timestamptz`), never as text.
- One rule for every event and page (`applySlackChannelEvent`): when two
  things tie, or their order cannot be known, take the safe side (not
  in the channel, private, deleted, archived) and make a read due, which
  says what is true. Never resolve a doubt towards "is in", "is public"
  or "is linkable". Two clocks, never compared with each other: Slack's
  `event_time` (whole seconds) against the `*_event_time` columns
  (`joined_event_time`, `left_event_time`, `public_event_time`,
  `unarchive_event_time`, `renamed_event_time`, `shared_event_time`),
  and Zeke's (`*_marked_at`, `left_at`, `seen_at`) against a read's
  start. Marks take `now()`; a read made due starts at
  `clock_timestamp()` plus a microsecond, after the Slack lock
  (`readStartsNow`), so it starts after every mark made before it, even
  one by a transaction that began later but took the lock first, and its
  pages can correct a wrong mark; a page whose read started at or before
  a mark keeps it. A page writes memberships only of a connected account,
  whose row it holds `for share` until it commits.
- So: a page whose read started before a leave never puts the person
  back (`slack_channel_departures`, pruned a day after and only before
  every person read under way), nor does a join Slack dispatched at or
  before the leave, or either undated (their own channels are read
  instead); a leave dispatched strictly before the join that put them
  back, or before a leave already noted while they are back, changes
  nothing but reads their own channels; a leave in the same second as
  their join, or against a membership a page added, wins and reads them.
  A join notes `seen_at` too. A page never undoes an archive, delete,
  rename or share an event marked after its read started, nor makes
  public a row made private since (`marked_private_at`). An unarchive
  and `channel_convert_to_public` only note their time and start a
  fresh read: only Slack's own answer unarchives or makes public. An
  archive, rename or share Slack dispatched strictly before the newest
  of its kind changes nothing; an archive, rename or share in the same
  second, or undated (an `event_time` past the year 3000 counts as
  undated), starts a fresh read, and a share's doubt keeps it shared. A
  private channel's event not older than the conversion to public always
  marks the row private; one in the same second, or undated, also starts
  a fresh read, while a strictly newer one is evidence and starts none, so
  joins and leaves one after another never starve a read. A
  link to a new channel reads who to add again under the Slack lock.
- A private Slack channel is for the people in it in Slack, admins
  included: the tab, its count and the link dialog list one only for
  someone whose own connected Slack account is in it (a
  `slack_channel_members` row of their Slack user), or who is in the
  Zeke channel it is linked to (`listedChannels` in `slackChannels.ts`).
  Only someone in it in Slack links it: the write checks, under the Slack
  lock, and answers anyone else the one 404 `SlackChannelNotFound` a
  channel that does not exist gets (`SlackLinkTaken` for one seen through
  its private Zeke channel, which is linked). Never widen this for
  owners: a private channel's name and messages are not theirs by role.
  Being in the linked Zeke channel counts only when that channel is
  private: anyone may join a public one.
- A linked Slack channel made private while its Zeke channel is public
  is unlinked by the write that learns it, under the Slack lock (a read's
  page, `unlinkNowPrivateLinks`, or the `channel_convert_to_private`
  message subtype, which `message.channels` and `message.groups`
  deliver; Slack has no event of its own for it), keeping the channel as
  an admin's unlink does, with `unlinked_reason` `now-private` for the
  tab's line. Until then `channelListQuery` never shows a private Slack
  channel's name on a public channel. Linking that Slack channel again
  clears the reason. The message also starts the read again (a page
  fetched before the change would save the channel public) and stamps
  `marked_private_at`, after which no page of a read that started before
  it makes the row public. Any `group_*` event (and the `group_archive`
  and `group_unarchive` subtypes) about a row held as public takes the
  same path: a channel made private with nobody connected in it sends no
  convert message; not one Slack dispatched strictly before the newest
  `channel_convert_to_public` (`public_event_time`); one in the same
  second counts. Group events reach Zeke only through someone connected
  who is in the channel, or (`SLACK_BOT=on`) the bot in it: a private
  channel with none of them sends nothing (the tab says `no-member`).
  `channel_id_changed` makes both rows private ("only sent for private
  channels your app has access to",
  https://docs.slack.dev/reference/events/channel_id_changed), starts a
  fresh read and reads everyone in or once in either id.
- "Needs attention" is worked out when the tab is read, never stored:
  deleted, archived, `gone`, its boundary not read (`not-read`), or
  nobody connected in it (membership rows join the connected
  `slack_accounts`, so a disconnect needs no write here) and, with
  `SLACK_BOT=on`, no ready bot in it either (`botInNow`). The window owns
  the words (`slackLinkAttentionLines`).
- A link (`slackLinks.ts` says the rules) needs an owner or admin, by
  the role read with the request before any Slack call and again, locked,
  in the write. It commits with no `boundary_ts`; only then does the
  server read the Slack channel's newest `ts` (`conversations.history`,
  `limit=1`) with a connected token that can read it, through
  `withStoredToken` like every call with a stored token, and save it once
  (`saveSlackLinkBoundary`, only while still none, and only for the
  `activation` it read: linking the same pair again gives the row a new
  one, so a read from before an unlink never saves on the relinked row;
  `0.000000` for an empty channel). It tries at most
  `boundaryReadersAtMost` connected accounts per read. Read before the
  commit, a message posted in between would belong to neither history
  nor live. A read that fails marks the link
  (`boundary_failed_at`, "not-read") and the hourly sweep reads it again
  (`listSlackLinksToRead`, `slack_links_boundary_due_idx`). Live events
  of a link whose `boundary_ts` is still none are held (`HeldForBoundary`
  in `slackInbound.ts`: tried again later, the claim's attempt given
  back, `failed` only once `slackInboxHoldHours` old), never dropped and
  never written; a message with `ts <= boundary_ts` is history's, one
  after it live's. A link write holds `slack_workspaces`
  shared, so an uninstall waits for it and then unlinks it (the lock
  order above). A `Retry-After` on a boundary read pauses every boundary
  read of the workspace (`boundary_paused_until` on
  `slack_channel_reads`, `pauseSlackLinkBoundaryReads`): the link's read
  marks the link "not-read" without calling Slack, and the sweep skips the
  workspace until it is over.
- The contract for layers 4 and 5 (the message and history layers):
  - A reply's own `ts` is never compared with the boundary; its parent's
    is. `conversations.history` answers top-level messages only, so a
    reply posted after the newest top-level message but before the link
    is neither history nor live by its own `ts`. The history copy takes
    every reply of every thread it copies, whatever the reply's time; a
    live reply whose parent is not in Zeke yet is held or its parent
    fetched, never dropped.
  - `findLinkedChannel` answers none for a link whose Slack channel is
    deleted, archived or `gone`: such a link receives no message. It says
    the Zeke channel's visibility (`channelVisibility`): a message Slack
    delivers as a private channel's (`message.groups`) for a link whose
    Zeke channel is public must turn the link off
    (`applySlackChannelEvent` with `madePrivate`), never be copied.
- A whole read made due afresh (the workspace connecting again, a
  channel made private or public) takes the lease from a run under way
  (`restartChannelsRead` clears it): that run's next save finds another
  `read_id`, saves nothing and gives the lease back, so the next run
  starts at once.
- A channel id that changes onto an id that has a link (Slack Connect)
  keeps the older active link and turns the other off, with no reason
  (the tab shows the link that stayed on that row): one Slack channel
  never has two active links. Its departures move to the new id, and a
  membership no newer than a departure from either id goes
  (`mergeChannelIds`).
- The tab's count (`countSlackChannels`) is three indexed counts, the
  public channels read from `slack_channels_listed_public_idx` alone,
  never a check per row (a plan test holds it).
- Unlinking keeps the channel and its messages and the row (so linking
  the same two again keeps `last_seen_ts`). Disconnecting the workspace,
  by an admin or by Slack (an uninstall, its last token found dead in
  `markSlackAccountDead`, or its last connected account's tokens revoked
  in `markSlackTokensRevoked`), unlinks every channel in the same
  transaction (`unlinkAllSlackLinks`). An unlink answers the channel's id
  only to someone who can see it (`SlackChannelUnlinked`, `null` for a
  private channel they are not in). A link and an unlink answer the
  tab's row as it is then (`channel`, `null` when no longer theirs to
  see), and `GET slack/link-choices` answers where a Slack channel may be
  linked (`listSlackLinkChoices`). Connecting it to another Slack workspace than
  before deletes the old one's channels with their links
  (`forgetSlackChannelsOf`), as it does the people.
- `GET channels` reads each channel's active link and its Slack name in
  its one statement, both through indexes (`channelListQuery`, with a
  plan test), at most one link per channel.
  A link or an unlink tells the workspace `SlackChanged` with
  `linksChanged`, which also makes apps reload their channel list (the
  Slack mark); a new channel's people get their notes
  (`tellNotesChanged`).
- Channel events: `channel_rename`, `group_rename`, `channel_archive`,
  `channel_deleted`, `group_deleted`, `channel_shared`,
  `channel_unshared`, `channel_id_changed` (the row takes the new id, and
  members and links follow by `on update cascade`),
  `member_joined_channel`, `member_left_channel`, and `channel_left` and
  `group_left` (the leaver is the event's authorization). Slack documents
  `group_archive` and the unarchives for RTM only, so they are read from
  `message` events of those subtypes (`channelEventOf` in `slackRoutes.ts`),
  as are `channel_convert_to_private` and `channel_convert_to_public`
  (Slack's pages of those three subtypes say RTM only too; the
  `user_events` list and its doubts are `docs/operations/slack-app.md`).
  `channel_created` only starts auto-sync's question to Slack about that
  channel (see "Auto-sync of new Slack channels").

### Slack's messages on the server

Messages, edits, deletes and reactions of a linked Slack channel come
into Zeke through the live queue; nothing in this layer writes to Slack.
Running it is `docs/operations/slack-bridge.md`; the steps are the
headers of `packages/db/src/slackInbox.ts`, `slackMessages.ts` and
`apps/server/src/slack/slackInbound.ts`. The traps:

- The events address stores each signed `message`, `reaction_added` and
  `reaction_removed` event of a connected team in `slack_inbox` only for
  a Slack channel with an active link (its `channel`, a reaction's
  `item.channel`): Slack sends every channel its connected people see,
  a private one's text included, and nothing of the others is kept.
  The payload is made safe for `jsonb` first (`jsonbSafe`: no NUL, no
  lone surrogate). Unique `event_id`: a retry or a second delivery adds
  nothing; and unique `dedupe_key` per workspace (`slackEventDedupeKey`
  in `slackRoutes.ts`: type, subtype, channel and Slack's own times, never
  the `event_id`), so one message seen through a person's subscription
  and the bot's, or in one delivery naming several authorizations, is
  stored and worked once. It hands the row
  id to the queue `zeke-desktop-slack-live` and answers 200; a failed
  store answers 503 so Slack sends it again. An archive comes as a
  `message` too and stays on the inline path (`channelEventOf` first).
  Queue messages carry the row id only. Every other event is still
  worked inline, as before.
- The queue is declared in `slack/slackLiveQueue.ts` for exactly a
  Worker with a database, and consumed by the same Worker with
  `maxConcurrency: 1`; each batch is worked in `event_time` order, so
  live messages keep their arrival order. A row tried again later is
  `message.retry({ delaySeconds })` (a retry wins over the batch's ack),
  at most 24 hours ahead (`queueRetryMaxSeconds`, Cloudflare's limit),
  and the inbox counts attempts itself (`slackInboxMaxAttempts`); a
  statement Postgres refuses for its data (`isDeterministicDatabaseError`:
  SQLSTATE classes 22 and 23) gives the row up at once, logged as a
  fixed sentence, as is a row given up after its last attempt. A row
  the batch could not claim (a lease a crashed batch left, a row not due
  yet) keeps its message, retried once it can be claimed
  (`slackInboxRowsWaiting`), never acked and left to the sweep. The
  hourly cron sends again rows stuck for ten minutes and deletes rows
  done with three days ago, prunes ended pauses, and sends any waiting
  rewrite of authors (`Slack.sweepInbox`), all bounded and kept to
  `sweepOnly` in tests. A done row keeps no payload. The tests hand the queued ids to
  `Slack.takeEvents` themselves (`takeQueued` in `slackTestTeam.ts`).
- Every write takes a `LinkedChannel` (decision 1's exception) and
  checks again after the channel's lock (`lockLinked`, which also moves
  `last_seen_ts`) that the link is active, that its Slack channel is not
  archived, deleted or `gone`, and that neither channel's visibility
  moved since the link was found (else `SlackLinkChanged`: the row is
  tried again and the link found afresh). Lock order: steps 2, 8, 10,
  12, 15 and 16 of the one list in the header of `slackConnections.ts`
  (the channel row, the author's `slack_people` row for share, the
  Slack channel's row for share, the link row, `slack_messages`, the
  channel's messages and reactions); never a member row and never the
  Slack lock. The Slack channel's row comes before the link's so the
  map's foreign key takes nothing later and a `channel_id_changed`
  never waits in a circle with the write. A Slack person saved for
  an event is a transaction of its own before it, holding no channel row.
- `slack_messages` makes one Slack message one Zeke message in each Zeke
  channel its Slack channel was linked to: its key `(workspace, Slack
channel, Zeke channel, ts)` is written in the message's transaction,
  and every read and write of the map names the link's Zeke channel. A
  Slack channel unlinked and linked to another Zeke channel starts a map
  of its own there (the old channel's rows are never its edits', deletes',
  reactions' or replies' target, nor a reply's parent); linking the same
  pair again finds its rows. A row with no message records a
  `ts` deleted before Zeke saw it. A message's `client_message_id` is a
  UUID v5 of `slack:<channel>:<ts>` (`slackClientMessageId`).
- A Slack message is written by the send's own step (`insertMessage`),
  an edit by the edit's (`rewriteMessage`), a delete by the delete's
  (`tombstoneMessage`): the helpers inside `@zeke/db` take a
  `ChannelScope` (ids and the reader), which a `ChannelAccess` is, and
  the Slack writer's scope reads as nobody. Never export a helper that
  takes one. `author_user_id` is the member matched to the Slack person
  and active (`activeMember`) at write time, read inside the write under
  a share lock of the person's row (`lockAuthorNow`), never
  `matched_user_id` alone and never a read from before the write, so a
  match changing meanwhile either waits for the write or is read by it
  (a reaction's member the same way); `slack_author_id` always the Slack
  person; a reply by
  someone only in Slack follows nothing (`countReply`'s
  `authorIsMember`), and is named among the recent repliers as
  `slack:<slack person id>` (`replierKeyOf` in `threads.ts`, the form
  reactions use), read with their Slack name and `hasPicture`; an app
  that does not know the form shows a name with no member behind it. The
  window's reply line draws them as their messages do (`ReplierAvatar`
  in `slack-profile.tsx`), and the main process serves the picture of a
  replier named on a message on screen (`heldSlackAuthorIn`).
- Order: an edit applies only when its `edited.ts` is later than the
  message's `slack_messages.version_ts`, a reaction only when its
  `event_ts` is later than its row's `event_ts` (a reaction taken back
  stays a `removed` row to remember it), so Slack's retry of an older
  event never undoes a newer one. Where the order cannot be known (no
  version, no `event_ts`, the same `event_ts` the other way) the server
  reads Slack again and writes what Slack holds now.
- A message's Slack files are written with it, as `slack_files` rows,
  and copied after (see "Slack's files" below): a message of files alone
  is written with an empty text. Only a message with nothing to show (no
  text and no file) is a `slack_messages` row with `skipped_at`,
  `skip_reason` `empty` and no message: a reply to it settles at once
  (never retried), an edit that gives it text saves it on that row, a
  delete marks it deleted. A skipped row with no reason is one a Worker
  from before files left for a message of files alone; the pickup writes
  it (below).
- `ts` at or before the link's `boundary_ts` is history's: skipped
  live, and an edit or a reaction of such a message waits for the
  history copy. A reply is judged by its parent's `ts`, never its own
  (`isLiveMessage`; the boundary is the channel's newest message, and
  an older thread's reply can come after it): one whose parent is live
  is read from Slack and its parent saved first; one whose parent is
  history's waits for the history copy (`HeldForHistory`, the one
  mechanism, held in `slack_history_holds`: see "Slack's history on the
  server").
  An edit of a live message Zeke never saw saves the message as
  `message_changed` carries it. A reaction carries only the message's
  `ts`: for a live message Zeke never saw, `liveMessageAt` reads
  `conversations.history`, then `conversations.replies` with that `ts`
  (Slack takes any message of the thread there), and saves it first.
- `message_changed` is an edit only when Slack's own text changed
  (`previous_message`): Slack sends it for a reply added to the thread,
  a link's preview and the language detected too, and the conversion
  alone may read differently (a person named was matched since), which
  must never make an edit.
- A private Slack channel never copies into a public Zeke channel. A
  `message.groups` delivery (`channel_type: "group"`) for a link to a
  public Zeke channel, or any event of a link whose Slack channel Zeke
  holds as private (`LinkedChannel.slackChannelPrivate`), is that
  channel made private: `Slack.channelChanged`'s `madePrivate` turns
  the link off (`now-private`) and nothing is copied. A message read
  from Slack for a reaction (which does not say whether its channel is
  private) goes into a public Zeke channel only after
  `conversations.info` says the channel is public; private turns the
  link off, unreadable copies nothing. A known limit, accepted so a
  reaction costs no Slack call: a reaction on a message Zeke already has,
  in a channel Slack made private whose convert event was missed and
  that Zeke's rows still hold as public, is written to the public Zeke
  channel (who reacted, with which emoji; never text) until the next
  channel read or private message turns the link off.
- A guest's check of a Slack person's picture walks at most 500 of the
  person's messages and as many reactions (`slackPictureStatement`); a
  person found in none of them is refused, as one with no picture.
- The Zeke Sync bot's own posts (`isZekeSyncPost` in
  `slack/zekeSyncPosts.ts`, shared with the consumer's lost-post read:
  never a message with another person's `user` once the bot user is known,
  and with it unknown a message with a `user` only by the bot id; else the
  workspace's bot id, its bot user, or our app's id on a bot's message,
  from `LinkedChannel.zekeSyncBot`) are never written as new messages: one
  whose answer is not back is adopted by its bot job (thread, text, and
  the name it carried), any other is dropped with a fixed log line; a
  `message_changed` of one the map holds as posted by the bot is ignored;
  `message_deleted` applies. Another app's `bot_message` is written as
  before. The history copy and the pickup still write a bot post the map
  lacks as the Zeke Sync app (a known limit).
- A message from Slack (one with `slack_author_id`) is edited from
  Zeke only by its own Slack author while the channel is synced, and
  deleted by them or a moderator only while synced (see "Writing to
  Slack from Zeke"); otherwise `editMessage` and `deleteMessage` refuse
  it with the `from-slack` reason, in one sentence (`slackMessageRefusal`
  in `workspacePermissions.ts`). `Message.fromSlack` tells the app (the
  cache keeps it in `from_slack`, layout 14).
- Every reaction made in Slack is a `slack_reactions` row keyed by its
  Slack person, whatever their match, so taking it back finds it;
  `user_id` is the member it counts as (matched when written, rewritten
  with the person's messages). `message_reactions` holds Zeke's own
  presses only. Reads count both in `reactionsOf`, leaving out removed
  rows, naming a matched one as the member and someone only in Slack
  with `slack:<slack person id>` as the id. A custom emoji is kept by its
  name, `:name:` (`reactionOfSlackName` in `slackText.ts`), whether or
  not the workspace has it (see "Custom emoji on the server"); one with a
  skin tone, or a name Zeke does not take, is skipped.
  `maxReactionsPerMessage` counts both tables, in `setReaction` too; a
  reaction from Slack past it is not kept (Slack allows more).
- A person's match decides their messages' author. Every write of
  `slack_people.matched_user_id` sets `authors_due` when it changes it
  (`authorsDueIf` in `slackPeople.ts`; keep it in any new write), and
  `rewriteSlackAuthors` (`slackAuthors.ts`, whose header says what
  follows and what stays) rewrites `author_user_id` and their
  `slack_reactions`' `user_id`, in batches
  of 500 under one channel lock at a time, each row stamped with its own
  `change`; one `MessagesChanged` with `countsChanged` per channel per
  pass. A pass is a live queue message (`{ authorsOf }`, at most
  `authorsPassRows`), sent after a match, a finish, a read or an event
  that may change one, and again by itself while more waits; the sweep
  finds what a lost message left. Each batch reads the person's member
  again under their share lock after the channel's
  (`lockMatchedMember`), and writes nothing when the match changed since
  the pass read it. A new name, display name, picture, kind or company
  (`upsertPeople`) gives the person a fresh `names_due` token and
  `authors_due`, and the pass then stamps the messages of theirs with no
  member author, by id (`names_stamped_through`), so apps read the new
  name; their reactions and the repliers they appear among are not
  stamped.
- Connecting the workspace to another Slack workspace never writes a
  message in its transaction. The old people that a message or a
  reaction names are forgotten (`forgetSlackPeopleOf`: `forgotten_at`,
  no match or email, `slack_user_id` out of Slack's ids, `deleted`,
  flagged), the rest deleted; the authors' pass then detaches each
  forgotten person in the same bounded, stamped batches (their messages
  lose their Slack person: a member's stays the member's, an ordinary
  Zeke message; one by someone only in Slack shows as "Deleted account",
  as a message whose account was deleted;
  their Slack reactions are removed) and deletes them. The old
  workspace's channels stay, unseen, with their `slack_messages` rows
  and their links turned off (`forgetSlackChannelsOf`): deleting them
  would cascade through one map row per message.
- Pictures: `GET …/slack/people/<id>/picture` (whoever may see the
  Members and Apps tabs, `canSeeSlackPeople`; a guest only for a Slack person who
  wrote or reacted in a channel the guest is in, `findSlackPersonPicture`)
  fetches the person's stored address with `SlackApi.picture`: only
  Slack's documented picture hosts (`slackPictureHosts`), `https`,
  redirects followed by hand to those hosts only (two at most), at most
  `slackPictureMaxBytes`, the kind from the bytes; anything else is the
  one 404 `SlackPersonNotFound`. No Slack address ever leaves the
  server.
- An unknown author is read once (`users.info`, `team.info` for another
  company's name, `bots.info` for an app) with the first token of the
  channel that answers (with `SLACK_BOT=on`, the bot first for
  `users.info` and `bots.info`; then `listSlackChannelReaders`: those in
  it first); a revoked token marks that account and the next one is tried.
  Slack's `Retry-After` is saved per workspace and method in
  `slack_pauses`, so every consumer waits it out.
- Text: `packages/shared/src/slackText.ts` reads Slack's `text` (not its
  blocks) into Zeke's Markdown; `<@U…>` becomes a member's token for a
  matched person (so they are notified as for any mention), else the
  token of their Slack person (`<@slack_people.id>`, which counts for
  nobody: see "Mentions"), else the name Slack's token carries, escaped;
  live, the history copy and the pickup all read through
  `zekeTextWithPeople`. `zekeTextToSlack` writes a Slack person's token
  back as `<@U…>` (`findSlackMentionedSlackPeople`), never Zeke's id;
  a typed `<` becomes `\<`, a link's address is written
  as `safeLinkUrl` normalised it, and Slack's text is cut, never the
  result. The result is checked last (`convertSlackText`): it may claim
  only the tokens the converter wrote, or it is converted again more
  strictly. Slack's text is hostile; `test/slackText.test.ts` fuzzes
  that rule, so keep it passing for every change to the converter or
  the parser. The emoji names are
  `slackEmojiNames.ts`, generated from Emojibase's `iamcal` shortcodes by
  `apps/desktop/scripts/generate-slack-emoji.ts` (a desktop test holds
  them equal).
- A message from Slack is a `ChannelMessage` notice like any other
  (`tellChannelMessage`), with no `authorUserId` for someone only in
  Slack, so every app counts it as someone else's.
- On the wire, someone only in Slack is `Message.slackAuthor` with
  `author: null`, never a new member of `MessageAuthor`'s union: an
  installed app from before refuses a page with an unknown tag but
  ignores an unknown key, and shows the author as "Deleted account".
  The page's one
  statement joins `slack_people` by `slack_author_id` and `slack_messages`
  by message id (only for a row from Slack) for `openInSlack`, an app's
  permalink when its message has buttons or menus, kept only over
  `https` on `slack.com` or a subdomain (`slackPermalinkOf`).
- Known limits. Events are applied in the order they are worked, not
  the order they happened in Slack, once one is tried again: a
  `reaction_removed` worked before a retried `reaction_added` leaves the
  reaction on, and an older `message_changed` retried over a newer one
  leaves the older text, until the next change of that message. The
  history copy and a Refresh do not correct them yet.
  `messages_slack_author_idx` is built by the layer's migration without
  `concurrently` (a lock on `messages` while it builds): fine before the
  first deploy, when no Slack message exists; an index added to
  `messages` later needs its own plan.

### Slack's history on the server

Linking a channel copies its last 180 days of Slack history into the Zeke
channel, newest first, through the history queue. Running it is
`docs/operations/slack-bridge.md`; the rules are the headers of
`packages/db/src/historyBand.ts`, `slackHistory.ts` and
`apps/server/src/slack/slackHistory.ts`. The traps:

- The link reserves a band of `historyBand` (2^44) sequences under the
  channel's lock: one hidden row at the band's top makes the latest
  sequence jump, so no send or reader of sequences changes. A copied
  message takes the sequence its Slack `ts` names below the band's top
  (`historySequenceOf`), so a page copied twice names the same
  sequences. Never give a copied row a sequence another way.
- History is never unread and never notifies: every copied row carries
  `copied_from_slack`, which the unread count (`unreadCountOf`) and the
  desktop's "NEW" line (`startsNew`) skip; its mentions show but count
  for nobody (no `message_mentions` or `thread_reads` row, no
  `ChannelMessage` with facts). Keep any new count or "new" rule off it.
- A step saves over the `version` it read, with the copy's new place, in
  one transaction: a message delivered twice saves nothing twice, and a
  copy stopped anywhere goes on where it was. A step that Slack pauses
  half way saves what it read and keeps the rest (`left`).
- Slack's slow tier (1 call a minute, 15 messages a call, on
  `conversations.history` and `conversations.replies`, for an unlisted
  app) is shared through `slack_pauses` with layer 3's boundary read and
  layer 4's live reads and layer 6's lookup of a lost post (a live read
  too), whatever the token: the Zeke Sync bot's reads of them share the
  same pauses and checks. Live reads win: a live read that finds the
  method paused notes it (`slack_live_reads_waiting`), and a copy step
  steps aside while the note is fresh. Never let the copy spend a shared
  call ahead of a waiting live read.
- A reply belongs to the copy by its parent's `ts`; the copy reads every
  thread it copies up to the link's time (`replies_until`,
  `clock_timestamp()` in the link's last statement plus five seconds).
  One after the boundary goes above the band, `slack_history` false, and
  the rooms hear it as a `ChannelMessage` with no facts.
  `invalid_cursor` reads the thread again; `thread_not_found` and
  `message_not_found` drop it.
- Live and the copy never write one message: live skips top-level `ts`
  at or before the boundary and replies of threads the copy has still to
  read; an event the copy must come first for is held in
  `slack_history_holds` (`thread` or `message`), woken by the step that
  writes it (`wakeHeld`), at most `maxSlackHistoryHolds` a workspace.
  Every way a copy stops (an unlink, a deleted channel, `bad-data`)
  deletes its holds and makes their events due at once.
- How a copy stands is its `state`, `failure` and `waiting`: it waits
  (`rate-limited`, `no-reader`, `archived` for a Slack channel archived
  or gone, `starting` before its boundary is read) and goes on by
  itself, and the window always says why it is not moving; it fails for good on
  `now-private`, `no-room` and `bad-data` (a database refusal of a
  deterministic class, `copyQueryFailure`), and `unlinked` and
  `slack-channel-closed` (deleted) resume when the pair is linked again
  (`resumeSlackHistoryCopies`).
- A copied author or reactor is the member matched at the step's write,
  under share locks (`lockLinkedWithAuthors`), never the server's earlier
  read. A step reads at most `authorsReadPerStep` people from Slack.
- Every history path takes the channel row as an event's write does and
  never the Slack lock after it (the lock order in the header of
  `slackConnections.ts`). Its Slack reads go through the live consumer's
  `readSlack` with a reader's stored token.
- The history queue runs five at once (Slack's limits are per workspace,
  and `slack_pauses` paces them); a step whose next message cannot be
  sent is retried after 30 seconds, and the hourly sweep sends again any
  copy that has not moved for ten minutes.
- A copied message's position is even, `least(2 * ts_µs, top_position - 1)`
  stepped down past taken slots (`copiedPositions`), below the band's top
  row, whose position (the link's place) the copy keeps as
  `top_position`; a reply copied above the band takes Zeke's next
  position. Never give a copied row a position another way. Rows held at
  `top_position - 1` (posted after the link, or Slack's clock ahead) keep
  their order only within one call: pass them in sequence order. A held
  reply copied in a later step than its held parent lands below it, an
  accepted limit.
- A copied message's Slack files are `slack_files` rows written in the
  step's transaction (one statement) and handed to the file copy after
  the step; a message of files alone is copied with an empty text, and
  one with nothing to show keeps a skipped map row (a reply to it
  settles). A copied file notifies nobody and counts as unread for
  nobody: its copy changes the message, never `copied_from_slack`.

### Slack in the desktop app

`Slack` (`src/main/slack`) follows the selected workspace like `Members`
(`slackLists.ts` holds its rules), and the window draws Settings › Slack
(`slack-settings.tsx`), listed under the workspace's name. The traps:

- Connecting opens Slack's address with the accounts' `SystemBrowser`;
  the server's page opens the app with `<scheme>://slack#code=…&attempt=…`
  (`appLinks.ts`, read strictly by `slackCode.ts`) or the person pastes
  the code. A code affects only its own attempt (`slackLists.ts`): a
  link of an attempt this run started goes once, with the account that
  started it; any other code (pasted, or a link of an attempt this run
  does not know) goes with each signed-in account in turn, the one whose
  workspace is on screen first, then the waiting connection's, then the
  others, stopping at the first answer that is not "not found" (the
  server finishes a code only for its own person, the others change
  nothing and learn nothing, and every account of a run is on one
  server: the header of `Slack.ts` says why that is safe). Only the
  answer, which names the workspace, ends a waiting connection. A code
  waits in memory (`pendingCode`, retried on `Accounts.follow`) while an
  account it may need is unconfirmed: its attempt's account, or for any
  other code any stored account `checking` or `unreachable`; it is read
  and cleared under the finish lock, so it goes once. The code that just
  finished is remembered, so its repeat says nothing. A link the server
  does not find says nothing while what it would connect is connected on
  screen (Slack's page opening the app again after a restart): one's own
  account for an own attempt, the workspace for a workspace attempt,
  both for a link of no known attempt; a pasted code always says it does
  not work (`isQuietNotFound`). A pasted code carries what the row it was
  pasted in connects (`purpose`), so "Finishing…" shows in that row.
- The code, Slack's address and every token stay in the main process:
  the view carries none, and a finish that could not reach the server
  keeps its code in memory only, for Try again on that workspace's page
  (`heldCodes`, one per workspace), which the window offers only from the
  view's `canRetryFinish`. The main process opens only
  Slack's authorize address (`isSlackAuthorizeUrl`, also the Schema's
  check), and only while the workspace that asked is still on screen.
- The card takes a code from Slack's page whenever an owner or admin can
  connect, not only while a connection started here waits: the page's
  fallback must work after a restart.
- `Live` reloads the connection on `SlackChanged` (and the channel list
  unless the notice says `linksChanged: false`) and after every live
  open and passed check; the window reloads it quietly on focus
  (`reloadSlack`, never through `act`: a failure shows nothing) only
  while Settings › Slack is on screen, which is also when the person
  comes back from the browser.
- In a channel synced with Slack, someone whose own Slack account is
  not connected gets the locked box (`SlackConnectBar`), with Edit,
  Delete and reacting off for its reason, unless Zeke Sync posts for
  them there (`postsThroughSlackBot` in `slack-connect-bar.tsx`): the
  workspace's `bot.state` is `ready` and the channel list's
  `slack.botPosts` is true (the server's own "may post" rule, sent only
  with `SLACK_BOT=on`). Then the usual box shows "You post as Zeke Sync
  until you connect your Slack · Connect" under it (`SlackBotHint`, in
  the channel and a thread), and the reactions' picker footer and
  tooltips say they stay in Zeke (`ListReacting.note`,
  `RowsBlocked.reactNote`). With neither key (`SLACK_BOT=off`, or a
  server before the bot) nothing of the bot shows anywhere. A refused
  edit or delete shows the server's own sentence as text
  (`MessageEditView.refusal`) only for the bot-post-off refusal, the
  posted-as-you one and a moderator's delete Slack or Zeke could not do
  (`slackModeratorDeleteRefusals`; `shownRefusal` in `messageEdits.ts`);
  every other refusal keeps the window's words. The channel list is
  read again when the bot's state changes in the connection, and after
  an Add Zeke Sync that worked (`Slack.followBot`, which `Live` follows), besides
  the server's `linksChanged`. Settings › Slack shows the Zeke Sync
  card only with `canApproveBot` (Approve connects the workspace again,
  `connectSlack`; once approved it says "Approve again"); the Channels
  tab draws a link's optional `bot` (`slackBotStateLine`, the step by
  hand included) and "Add Zeke Sync" only with `canAddBot` (a link
  request of kind `bot`, `addSlackBot`, whose refusals get the window's
  own words: `addBotNoticeFor` in `slackNotices.ts`); the link dialog
  says "Zeke will try to add Zeke Sync…", never a promise (Slack can
  still refuse), only while the bot is ready, for a private channel
  only when the linker's account invites it (`invitesBot`), else the
  step by hand.
- The person's own Slack account is its own row, "Your Slack account",
  for every member (`slack-own-account.tsx`): its connect
  is `purpose` `own`, its code handling the same attempt-tied one
  (`connectingPurpose` in the view says which row a connection under way
  belongs to), and a revoked account says why (`revokedReason`) with
  Connect again for the person's own account. The workspace's row no
  longer offers it. Its disconnect confirmation keeps the workspace it
  opened on (`slack-dialogs.tsx`).
- A failed Refresh from Slack, own disconnect, match, link or unlink
  shows where it was taken (the workspace's row, the own row, under the
  person's or the channel's row), with Try again (`refreshFailure`,
  `disconnectAccountFailure`, `matchFailures`, `linkFailures` in the
  view); the page's notice is for the rest. A link's failure offers Try
  again only when the server could not be reached (`canRetry`); a
  refusal that cannot succeed says why and the row loads again, and an
  unlink refused because the link is already off counts as done.
- The Members, Apps and Channels tabs are paged tabs, built on one
  state and runner (`slackPagedLists.ts`, `slackPagedActions.ts`, told
  which tab by a `TabKind`; the window's effects are `useSlackTabLoads`).
  A search is its text and its `filter`, typed by the kind and compared
  with its `sameFilter` (`null` for Channels), in the main process and in
  `useSlackTabLoads` alike. The window's Members
  (`slack-people.tsx`) and Apps (`slack-apps.tsx`) share one people tab
  in the main process (`slackPeopleLists.ts` and
  `slackPeopleActions.ts`), whose filter is which and, for Members, its
  filter (`SlackPeopleShow`, a union: Apps has none): only one shows at
  a time, so switching is a new search, and each draws the held pages
  only when they are its own (`view.people.show`). A server before tabs (its summary has no
  `members` count) gets no Apps tab and no filter: Members shows its
  pages as they come, as 0.1.10 did. The people tab is held only while
  the window shows it: the window reports it (`reportSlackPeopleShown`,
  on mount and unmount; a search says so too), and hidden, its people
  are dropped and nothing reloads them. "Invite to Zeke" on a member's
  row is the members page's invite link (`createInvite` with the row's
  `slackPersonId`), shown once in a dialog (`CreatedInvite`). One search at a time, page by
  page; a reload after `SlackChanged` or a live open loads the search
  shown again from its first page with as many rows as are shown
  (`limit`, up to `slackPeopleReloadMaxSize`), so Show more's pages stay,
  keeping what is on screen until its answer, and never cancels a Show
  more that is out: it runs after that page (`reloadWanted`). The window
  asks whenever no people are held, and sends a search after a pause in
  typing, never per key. An ask can start nothing (its workspace not on
  screen yet, its account not confirmed), and the window would not ask
  again: the main process keeps it (the tab's `wanted`) until the tab hides
  and starts it after a change of the target once it can
  (`startWantedTabLoad`); a failure is held with Try again, never
  asked again by itself. The Channels tab (`slack-channels.tsx`, its
  rows `slack-channel-rows.tsx`, its dialogs `slack-link-dialog.tsx`;
  the main process's side `slackChannelsLists.ts` and
  `slackChannelsActions.ts`) goes first and follows the same rules
  (`reportSlackChannelsShown`, `slackChannelsReloadMaxSize`, its ask kept
  in the tab's `wanted` and started by `startWantedTabLoad`). The active
  tab's search box sits in the tabs row (`components/ui/search-input.tsx`,
  one per tab, `slack-connection-tabs.tsx`), the tables are
  `components/ui/table.tsx`, and the tabs are keyed by the workspace, so
  another workspace starts them afresh.
- A row's switch moves only with the server's answer: on opens the link
  dialog, off the "Stop syncing" confirmation, and the row shows as being
  saved (`linking`, said "Saving…" with the switch) until the row the
  server answered is in place (from the answer, or once the reload is in
  for a server whose answer lacks it), so the switch is never pressable
  in its old place. The call answers when the server did; the tab and
  the connection load again after. The dialog's existing channels are
  the server's answer (`slackLinkChoices`), never the sidebar's cached
  list, which has no Slack link after a start-up from the cache. Both
  dialogs keep the row they opened on and follow it as the tab reloads:
  a row made private starts the link form again; a row gone, linked by
  someone else, or whose link someone else turned off closes the dialog
  with a sentence in the tab's polite region.
- "New Slack channels" (auto-sync, issue #97; `slack-auto-sync.tsx`,
  the window's rules `lib/slackAutoSync.ts`; the main process's
  `slackAutoSyncLists.ts` and `slackAutoSyncActions.ts`): its switch row
  sits under "Your Slack account" for everyone but guests, off-limits
  unless the connection's `workspace.autoSync.canChange`; it moves only
  with the server's answer (`switchingAutoSync`), and a failed turn says
  why under it (`autoSyncSwitchFailure`, Try again only when
  unreachable). For an owner or admin, Settings › Slack holds auto-sync's
  list (`GET …/slack/auto-sync`) as a paged tab of one page, by the same
  rules (`reportSlackAutoSyncShown`, its ask in `wanted`, reloaded by
  `refreshQuietly`): "Waiting for you" above the tabs lists the held
  channels with Link to it (off with why unless `canLink`, the why shown
  only then; none for a name Zeke cannot use; for a private channel with
  `wouldNewlySee`, a dialog naming who would newly see its Slack history
  first, which sends the set's `key` back and shows the server's
  `SlackLinkWidensAccess` itself), Create as a new channel (a name
  checked as typed; the server's refusal stays in the dialog, and only
  there while it is open) and Dismiss, with how many held private
  channels the admin is not in (`heldPrivateUnseen`), and the Channels
  tab's rows take Undo (which asks
  first) from the list's `canUndo`, never from their own page, which
  carries none (`undoStateOf`: only an Undo's failure shows there; a held
  channel's shows on its held row, or above the list once the reload took
  the row away), and "New from Slack" for a week from `autoSync.at`. The
  switch is one of `Slack`'s workspace actions (`runWorkspaceAction`). A
  decision leaves its row outdated until the list's reload, then the
  Channels tab and the connection load again. The sidebar has no "New"
  for such a channel: unread already marks it.
- A linked channel's `ChannelView.slack` carries its Slack name for the
  mark (`ChannelLabel`: at the row's end in the sidebar; in the header
  `SlackSyncedMark`, after the heading and outside it, so the heading's
  name stays the channel's). The local cache does not keep it, so a
  channel read from the cache shows no mark until the server answers.
- A Slack person is drawn by the one `InitialAvatar`: their initial
  tinted by `avatarTint` of the Slack person's id (`slackPersonId`, the
  Members and Apps tabs' `id`), on the neutral colour and square for an
  app, in those tabs and in messages alike; in a message, their Slack picture
  over it once it loads, when the view says `hasPicture`.
- "History from Slack, from 5 June" (`slack-history.tsx`) is a list item
  of its own above the oldest copied message (`Message.slackHistory`),
  placed by `layoutMessages` once, above the first copied message, and
  only once no older page is left to load (offline, a cached run counts
  as having more unless a page said nothing is older); its pill opens
  the copy's panel, which reads `ChannelView.slack.history` through
  `SlackHistoryContext`, so no row
  reads the copy's progress. The Channels tab says how a copy stands
  (copying, paused and why, stopped and why), taking the channel list's
  answer, a `null` included, over its own.
- A page of changes whose rows are all the copy's (`copiedFromSlack`),
  below the run on screen (`pageBelowRun`), does not count toward
  `maxChangeCatchUpPages`: a long
  copy below the run is read through, and never ends in a newest page
  that moves a reader who scrolled up.
- A message from someone only in Slack carries `slackAuthor` in its view
  (kept by the cache, layout 14; a new name, picture or company in Slack
  moves the `change` of their messages, stamped by the server's authors'
  pass, so the catch-up of changes brings it): the row shows
  their name (or "Slack user", "Slack app" when Slack gave none,
  `slackAuthorNameOf`, also a notification's title), the "Slack"
  tag (an app: "Slack app" and a square picture), their company, and no
  online dot; its name and picture open the list's one profile card
  (`SlackProfiles` in `slack-profile.tsx`), whose "Invite to Zeke" shows
  the Members page for someone who may make an invite
  (`SlackInviteContext`, set by the app shell). Rows take the author as
  one string (`slackAuthorKeyOf`), and group by Slack person
  (`messageGroups.ts`). "Open in Slack" names the message
  (`openInSlack`): the main process opens the address it holds for it,
  only `https` on `slack.com` or a subdomain (`slackPermalinkOf` in
  `messagesState.ts`), never one from the window.
- Their picture is `zeke-file://slack-picture/<account>/<workspace>/<person>`
  (`slackPictureUrl` in `@zeke/shared/slackPictures`), answered by
  `SlackPictures` (`src/main/slackPictures`) through `fileProtocol.ts`:
  only for a Slack author of a message on screen
  (`Messages.heldSlackAuthor`), with the account's token, at most
  `slackPictureMaxBytes`, its kind agreeing with its bytes and its
  header at most `slackPictureMaxSide` a side before the window decodes
  it, kept in memory (`cacheMaxBytes`) for the workspace on screen and a
  signed-in account only, a refusal remembered for `noneLifetimeMillis`;
  `heldSlackAuthor` is an index per list (`picturedAuthorsOf`), since
  every `<img>` asks again (`no-store`).
  The view carries only `hasPicture`; the initial shows meanwhile.

### Writing to Slack from Zeke

What a member writes in a channel synced with Slack goes to Slack as them,
with their own token (layer 6), or, with no connected account and
`SLACK_BOT=on`, through the Zeke Sync bot under their Zeke name. The
steps, timings and reasons are the headers of
`packages/db/src/slackOutbound.ts` and
`apps/server/src/slack/slackOutbound.ts`; the conversion is
`zekeTextToSlack` in `packages/shared/src/slackText.ts`; why a write did
not reach Slack, and the window's words for it, are
`packages/shared/src/slackNotSent.ts`. The decisions and traps:

- Who a write goes as (`slack_outbound.poster`, `person` or `bot`) is
  decided once, in the write's transaction, and never changed, but Try
  again on a post that never went decides again (one that may have gone
  keeps it): a new message as the writer's own account, else through the
  bot where it may post (`chooseSlackPoster`, `SlackSyncBot.canPost`:
  ready, and in the channel or a public one nobody took it out of; an
  agent always the bot; the channel list says so per linked channel
  as `slack.botPosts`, the same rule in `channelListQuery`, only with
  `SLACK_BOT=on`); an edit or a delete with the token that posted
  it (`checkSlackChange`: `slack_messages.posted_by`, else the open
  post's poster), so a bot post is changed by the bot even after its
  author connects, and one posted as its author without their account
  now is refused with `slackPostedAsYouRefusal`; a reaction without an
  account stays in Zeke where the bot posts for them (`slackReactionAs`).
  With `SLACK_BOT=off` (`slackBot` not handed to the write) the bot is
  never chosen: every rule, word and answer is as before the bot, and a
  queued bot job fails `bot` without calling Slack; another exception is a
  bot post (which exists only once the bot was on): its edit or delete is
  refused up front (`SlackBotPostOff`, sent as `WorkspaceActionNotAllowed`
  with `slackBotPostOffRefusal`), since only the bot may change it, and
  its failed jobs stay `bot` on Try again. A bot post carries
  `slackBotUsername` of the author's name (no Slack formatting, no
  invisible marks, at most 80 UTF-16 code units, "Zeke member" when
  nothing visible is left) and their icon address (`ensureSlackIcon`,
  outside any transaction; none or a failure leaves `icon_url` out); a bot
  post's `not_in_channel` notes the bot out (`markSlackBotNotInChannel`,
  no removal) and joins a public channel once. A bot post (and its edit)
  never carries Slack's broadcast: `@channel` and `@here` are written with
  a full-width at sign (`broadcast: false` for `zekeTextToSlack`, then
  `quietSlackBroadcasts`), in a file share's comment too, so a member with
  no Slack account never pings a Slack channel through the bot. The echo
  rules and the store-once key run with `SLACK_BOT=off` too (accepted).
  The not-sent reason `bot` is a plain string on the wire
  (`Message.slackNotSentReason`), which an app that does not know it shows
  as "Slack refused it."
- Synced means exactly what `findLinkedChannel` takes events for
  (`slackSyncOf`). There every write needs someone to go as
  (`SlackAccountNeeded`), a text of at most
  `slackTextMaxLength` counted as Slack's text (`slackLengthOf`; the box
  counts the same). Taking one's own reaction back needs no account
  (Zeke only). A message from Slack is changed from Zeke only by its own
  Slack author, and only while synced.
- Decided (issue #121): an owner's or admin's delete of another's
  message there is done in Slack first, in the request, then in Zeke,
  with no job, and never in Zeke alone while it may be in Slack: the bot
  deletes its own post, anything else the moderator's own account
  (Slack decides), and any refusal, Slack's included, leaves it in both;
  the bot's `not_in_channel` notes it out, as its reads do.
  `deleteMessage` answers `inSlackFirst` with its plan, the route calls
  `Slack.deleteForModerator` (`slack/slackModeratorDeletes.ts`), then
  `deleteMessage` again with `deletedInSlack`; the refusals are
  `slackModeratorDeleteRefusals`, the rules `moderatorStepOf` in
  `messageDeletes.ts`. Accepted windows: Slack's delete done and Zeke's
  after it failed (the moderator demoted meanwhile, a database error)
  leaves the message in Zeke until Slack's `message_deleted`, which is
  stored only while the map's Slack channel is the active link's; a post
  whose call may have gone, or a share of files Slack never named, stays
  until its author's Try again, or Slack's own delete.
- The job is inserted in the write's own transaction, and only Zeke's
  four writes make jobs: nothing from Slack goes back.
- Never call Slack with a token other than the job's author's, as the
  job's Slack user, or for a bot job the ready bot's of that Slack user,
  of the Slack workspace connected now (`findSlackJobToken`).
- A post whose call may have gone is `unknown` and never posts again by
  itself: it is looked for in Slack, then left to its author's Try again.
  Try again under another Slack account than the post's is refused
  (`other-account`). Slack's passing trouble answered as `ok: false`
  (`fatal_error` and the like) counts as out of reach, never a refusal.
- Every step of a consumer after its claim is fenced by the job's
  `claim_seq` (`claimedAs`), which every claim moves up and nothing moves
  down (`attempts` goes back down when a wait gives its try back, so it
  cannot fence): a consumer that ran past its lease writes nothing. A message holds one post still to do, and an author's posts
  in a link go in order (`waitsForEarlier`).
- Nothing goes while the link's boundary is not read, so the history copy
  never copies a post back.
- `@channel` and `@here` are Slack's broadcast only in the main list and
  only in a person's own post; in a plain thread reply they are plain
  text, and in a bot post or its edit `＠channel` and `＠here`.
- Whatever cannot go says so to its author, never silently: the job fails
  with its reason, which stamps the message (`slackNotSent`,
  `slackNotSentReason`). Try again's own stamp reads as on its way
  (`slackPending`, a job with `retried_at` still to do); the job's end
  stamps the message again, and only a read with neither says it went.
- The echo checks and the lost-post read accept known windows (an echo
  outside its call's ±15 s is applied back; a post that shows up only
  after its read is the one duplicate left): the PR of layer 6 lists
  them.

### Slack's files

Files both ways (layer 7). The steps are the headers of
`packages/db/src/slackFiles.ts`, `apps/server/src/slack/slackFiles.ts`
and `packages/shared/src/slackFiles.ts` (the rules the window shares);
running it is `docs/operations/slack-bridge.md`. The traps:

- A Slack message is written at once with its text; each of its files
  (`files`, the first ten) is a `slack_files` row in the message's own
  transaction: `queued`, or `in-slack` with why (`too-large`, past Zeke's
  1 GiB; `blocked`, a program's or an installer's name, or first bytes
  the copy read; `not-hosted`, a remote or hidden file). The reason is
  answered as `reason`, only by position and only for `in-slack`, read
  loosely as a string. The live queue never
  waits for bytes: the file copy runs on the history queue (a message
  `{ slackFilesOf }`), one file a step, the step sending the message
  again while files are due and coming back after a failed file's
  backoff. The hourly sweep sends files stuck ten minutes again
  (`listStuckSlackFiles`). The claim's choice is a materialized CTE: a
  derived table with `limit` and `skip locked` can be read again per row
  and lease more than one.
- A copy asks `files.info` first, every time (never trusts the event's
  file object, which a Slack Connect channel leaves empty): only a
  hosted file Slack says is shared in the linked channel, more than
  nothing and at most `maxFileSize`, whose `url_private_download` is on
  Slack's file hosts (`isSlackFileAddress`: `https`, exactly
  `files.slack.com`), is copied. The token goes in `Authorization` and
  only to those hosts; a redirect is followed by hand, at most three,
  only to them (`fetchSlackFile` in `slackApi.ts`), so a remote file's
  address or a login page elsewhere never sees it.
- Bytes keep the files' order (`messageFiles.ts`): the `message_files`
  row (no uploader) before any byte, its upload id right after, pieces
  of `filePieceSize` streamed with 8 MiB held at a time, exactly the
  size `files.info` said (more or fewer and the file stays in Slack,
  `unreadable`), then `finishSlackFileCopy` attaches it under the
  channel's lock at the Slack file's place, `file_count` one more, the
  message stamped with the channel's next change (`MessagesChanged`,
  which notifies nobody). A message deleted meanwhile takes nothing; a
  copy that stops marks what it stored `removing` and deletes it. Kind
  and size come from the bytes (`detectFileKind`, `imageSizeOf`), never
  from Slack's words; an image's preview is Slack's `thumb_480` (or
  `thumb_360`) when it is a preview kind within `filePreviewMaxSize`.
- A copy has ten minutes in all (`defaultFileCopyTiming.deadline`), inside the claim's
  15-minute lease, and every step after the claim is fenced by the row's
  `claim_seq`, as jobs to Slack are: a copy that ran past its lease
  attaches nothing. `content-length` only refuses an answer that says
  too much: the bytes are asked as they are (`accept-encoding:
identity`) and held to `files.info`'s size.
- A page reads the Slack files not copied for a message from Slack only
  (a `case` on `slack_author_id`, one range of the primary key), as
  `slackFiles` with the file's Slack address only when it opens Slack
  (`slackFileLinkOf`: `https`, `slack.com` or a subdomain). The card's
  press names the message and the position, and the main process opens
  the link it holds, after checking it again with `slackFileLinkOf` and
  `safeLinkUrl`.
- A file deleted in Slack may come as `message_changed` without it, or
  with it as a tombstone (`dropSlackFiles`), and comes as `file_deleted`;
  one no longer shared in the channel as `file_unshared`. Neither names a
  channel: `findSlackFileHolders` finds the file's messages in the
  workspace whose connected row has the event's team (`slack_files_slack_file_idx`),
  and `file_unshared` asks `files.info` which channels still share it.
  That work runs in the events request's background, not stored, so a
  failure leaves the file. A Slack delete of a message removes its files
  as a Zeke delete does (`removedFiles`).
- The pickup (`saveSlackPickedUp`, from `Slack.sweepHistory`, at most
  `pickupPerRun` an hour) reads again from Slack each message of files
  alone a Worker from before files skipped (`slack_messages_pickup_idx`),
  with one page of its thread's replies (those Zeke settled come back),
  and writes them as the history copy writes: in a band of the link's
  copies when one holds the `ts`, else at the channel's end, copied
  messages that count and notify for nobody. One with nothing to show
  is marked `empty`; one Slack would not answer moves to the back.
- A file left in Slack too large to copy, or whose copy failed
  (`slackFileDownloadReasons`), is `downloadable` on the page, and its
  card's press downloads it through the server
  (`GET …/messages/<id>/slack-files/<position>/download`,
  `slackFileRoutes.ts`): streamed from Slack, never stored or buffered,
  for anyone who can read the channel, whether or not they connected
  Slack. The token is, in order: the Zeke Sync bot's where it is in the
  channel (`SLACK_BOT=on`), the author's own account's, then the linked
  channel's readers (`slackFileReaders.ts`), each once, at most four;
  `files.info` and the download go as the copy's (`judgeSlackFile`,
  `fetchSlackFile`), and a pause of `files.info` or `files.download`
  answers 429 `SlackFileTryLater` before any call. Before that, the
  workspace's room counts the person's start (`Rooms.admitSlackDownload`,
  `live/slackDownloadLimits.ts`, in memory as `admitReaction`: at most
  `slackDownloadStartLimit` a minute, refused ones counted, and one
  download per person and file, held as a lease until the stream ends, is
  cancelled or fails, or 15 minutes pass), else 429 `DownloadingTooFast`;
  the lease ends inside `exactLength` (`whenStreamEnds`), so the Worker
  still sees a `FixedLengthStream`. A request any other page made
  (`sec-fetch-site` other than `same-origin` or `none`) is refused, since
  a cookie also signs a `GET` in. Everything before the stream has 20
  seconds; the stream has no deadline, so a deploy that replaces the
  Worker cuts a long one (Try
  again starts it over), and there is no `Range` yet. The answer is
  always `application/octet-stream`, an attachment, held to `files.info`'s
  size (`exactLength`). Every file the person may not download is the one
  404 `FileNotFound`; nobody able to read it is 409 `SlackFileUnreachable`.
  In the app it is `MessageFiles.downloadSlackFile`, by account, message
  and position (`slackDownloads` in its view), with a message file's
  download's steps.
- From Zeke: a post with files is a post job like any (fenced by
  `claimedAs`, after the author's earlier posts, `slackPending` on Try
  again). The live queue hands its uploads to the history queue
  (`{ slackUploadsFor }`, `claimSlackJobForUploads`, which takes a post
  whether due or not) and puts the job off ten minutes, since an upload
  can take minutes and the live queue has one lane; there it uploads them
  as its author one a step (`files.getUploadURLExternal`, the bytes
  streamed from the store to the address Slack gave, only on Slack's
  file hosts, never following a redirect, with no token,
  `recordSlackUpload`; a file has 12 minutes, under the uploads' own
  claim of 15, the history queue's wall time, so 1 GiB goes over about
  1.5 MiB/s; every other claim keeps 5), then hands the job back, due a second later, and one
  `files.completeUploadExternal` shares
  them with the text as `initial_comment`, under the parent for a reply
  (no "also send to the channel": the share has none). Its answer names
  no message, so the job asks `files.info` for the share's `ts`; else it
  is done unmapped (`files_shared_at` and no `slack_ts`), and Slack's
  event of it is taken for it by its files (`slack_outbound_files_echo_idx`,
  `adoptSlackPost`), never by its text. A reply waits two minutes for
  such a parent. A share with no answer (`share_may_have_gone`, kept on a
  failure only while it may have gone, as a text post's sent text is) is
  looked for with `files.info` at about one and five minutes, then fails
  `unavailable` and is left to Try again, which looks once more, then
  shares the same uploads; it never shares again by itself. Try again
  after Slack answered (a refused share) uploads afresh. The
  `other-account` rule covers a share with no text the same way.
- Slack refusing a file (`fileRefusedCodes`: its type, its size, a
  workspace taking no files, a Slack Connect rule, the bytes' upload
  refused) fails the job as `file-refused` (`slackNotSent.ts`), which
  offers no Try again: the same file would be refused again. An upload
  address off Slack's hosts, or one that redirects, is `unavailable`.
- The history queue is shared by every workspace: one workspace's large
  files (a step can move 1 GiB) delay the others' file steps and
  history steps. At its concurrency of five that means at most five such
  downloads at once, about 45 MiB held in all; nothing is fair per
  workspace, and live sync is not on that queue.
- Across a rollback a Worker from before files deletes a message from
  Slack with its count at 0 and its copied files still `ready`: a step
  of the files sweep of its own, one batch a run, walks the messages
  from Slack deleted in the last seven days (`messages_slack_deleted_idx`,
  `slackCopiesLookBackDays`) and their files, never every copied file;
  a rollback longer than that leaves those bytes. It walks at most
  `slackCopiesWalkLimit` messages a run, and goes, with its index, seven
  days after the first deploy with files. `skip_reason`'s check does not
  tie it to `skipped_at`, which that Worker clears alone.

### Read marks in Slack

Reading a synced channel in Zeke marks it read in Slack as the reader
(`conversations.mark`, layer 8). The rules are the header of
`packages/db/src/slackReadMarks.ts`, the steps the header of
`apps/server/src/slack/slackReadMarks.ts`, the timing
`@zeke/shared/slackReadMarks`. The traps:

- The mark route stays one statement: `markChannelRead`'s update answers
  `slackReadMark` from its `before` row (the position moved) and a
  subquery (the active link's index, the account's primary key), and only
  then does the route hand the live queue one message of ids. Never add a
  statement or a Slack call to it; the consumer checks everything again.
- One call per person and channel per `slackReadMarkSpacingSeconds`:
  `claimSlackReadMark` keeps one queue message promised per row (`due_at`)
  and drops the others; the promised one reads the position when it runs.
  A message arriving up to two seconds early is still the promised one:
  dropping it would lose the mark until the sweep.
- What is marked: the newest mapped, shown, top-level message at or below
  the position (a reply also sent to the channel counts on both sides but
  is never the target), and before every mapped one past it (Zeke numbers
  a late Slack message after newer ones; marking past it would mark it
  read for someone who did not read it). Both sides walk at most
  `slackReadMarkWindow` rows of `messages_main_list_idx`, and a full
  window past the position marks nothing. A queued `slack_inbox` message
  event of that Slack channel at or before the target marks nothing either
  (Zeke has not stored it; one whose `ts` does not read holds marks until
  it is given up): read through the partial `slack_inbox_due_idx` on the
  consumer, never on the route.
- Never back: nothing at or before `marked_ts` (per Slack user) goes
  again, and each mark reads Slack's `last_read` first
  (`conversations.info`, shared with live events' reads: Tier 3 counts the
  whole app per workspace, hence the minute's spacing). A 429 or a pause
  there skips the mark: never mark blind. An answer without `last_read`
  that says `is_member: true` stops those reads for that workspace in that
  Worker (`withoutLastRead`, memory only), and marks go by `marked_ts`
  alone, and a person with no `marked_ts` is not marked; a `last_read`
  that fails `isSlackTs` skips too. A non-member's answer never sets it
  (Slack gives `last_read` only to a member); `is_member: false` or
  `not_in_channel` ends the mark and holds that person and channel an hour
  (`hold_until`): only their next read tries again, never a retry loop.
- `missing_scope` sets `slack_accounts.read_marks_refused_at`, which only
  a finish clears; the view's `account.readMarks` says why marks are off
  (`readMarkStateOf` in `Slack.ts`).
- Slack sends no event for a read in Slack (`channel_marked` is RTM only),
  so Zeke asks (issue #120): the desktop app calls
  `POST …/slack/account/reads` (`SlackReads` in `src/main/unread`) at
  start, on focus (a minute apart per workspace) and every
  `slackReadsIntervalMinutes`, only for workspaces with something unread;
  the server picks the channels (`listSlackReadCandidates` in
  `packages/db/src/slackReadsFromSlack.ts`: the person's own synced
  channels that show unread for them (`isUnreadMessageFor`, the count's
  rule), with their own connected account in the Slack channel
  (`slack_channel_members`), at most `slackReadsPerRun`, one statement);
  only when there is one does the room count the ask
  (`Rooms.admitSlackReads`, one per `slackReadsRoomWindowSeconds`, a few
  seconds under the app's spacing, memory only; refused, or a room that
  cannot answer, is 200 with nothing checked and no Slack call; a room on
  older code lets it through); then it reads each `last_read` with the person's own token within an 8-second
  budget (a pause, a 429 or Slack out of reach ends the ask, anything else
  skips the channel), and moves the position forward
  (`markChannelReadFromSlack`, one statement over `messages_unread_idx`,
  by the mapped-messages rule of a mark, mirrored: never past a mapped
  message Slack has after `last_read`, nor past someone else's Zeke
  message whose post job to Slack is still to do or failed), then tells `ChannelRead`. It
  queues no read mark: both directions only move forward, and a mark
  reads Slack's cursor first, so they never loop. Never call Slack from
  the desktop for it.
- Lock order: a claim locks the person's `channel_members` row (key share)
  before its `slack_read_marks` row, the order leaving the channel takes
  through the foreign key's cascade.

### Auto-sync of new Slack channels

"Auto-sync new channels" (Settings › Slack, issue #97): Zeke links new
Slack channels to new Zeke channels by itself. The rules are the header
of `packages/db/src/slackAutoSync.ts`; the owner's steps are
`docs/operations/slack-app.md`. The traps:

- The switch is `slack_workspaces.auto_sync`, on by default (the
  migration gave every connected row `auto_sync_since` = its own time, so
  nothing older counts as new after the deploy). New is after the later
  of `connected_at` and `auto_sync_since`, truncated to the second, and
  strictly after: Slack's `created` and a join's `event_time` are whole
  seconds, so the same second is a doubt and does not count. This one
  place compares Slack's clock with Postgres'; keep it the only one.
- Two rules: a public channel Slack says was created after then
  (`slack_channels.slack_created_at`, from a read's page or from
  `conversations.info` after `channel_created`); or a channel the
  connecting person (`connected_by`, through their own connected
  account) created or joined after then, private ones included, while
  they are in it now. A join comes only from `member_joined_channel`,
  noted as a `joined` row by the channel event, even for a channel Zeke
  has not read yet (`slack_auto_syncs` has no foreign key to
  `slack_channels`, so a channel id change moves its row by hand:
  `moveAutoSyncRow` in `slackChannels.ts`, written by
  `applySlackChannelEvent` after `mergeChannelIds`); a membership a read
  finds is never taken for a join, since a read cannot say when it
  began. A `joined` note counts only while its join is after the start
  too: a switch turned off and on, or a workspace connected again, never
  syncs a channel joined before; a later join of a channel still noted
  `joined` moves the note to its time, so a rejoin after the new start
  counts.
- A Slack channel ever in a link (any `slack_links` row) or with any
  row here but `joined` is never taken again: an Undo, a skip and an
  admin's unlink stand. Nothing older is swept up when it is turned on.
  A channel shared with another company (`slack_channels.is_shared`:
  `is_ext_shared` or `is_pending_ext_shared`) never counts; an owner or
  admin links one by hand. A channel id change that finds a row under
  both ids keeps the one that says more (`moveAutoSyncRow`: removed,
  removing or skipped over synced or linked, over held, over `joined`).
- `channel_created` is optional in the settings file: without it the
  next read of the channels finds the channel (daily, Refresh, or a read
  an event makes due), so nothing breaks while a Slack app lacks it. The
  event alone never makes a row public: the server asks
  `conversations.info` and saves Slack's answer as a page would, stamped
  with the read under way so its end does not mark it gone.
- A new channel auto-sync makes goes to the active members but guests
  whose own connected account is in the Slack channel, or whose Slack
  person in it is matched to them by their own account or by email
  (`autoSyncMembersIn` in `slackLinks.ts`). Decided: never by an admin's
  hand match (`slack_people.match = 'admin'`), public or private: that is
  an owner's or admin's word, and a private channel's name and messages
  are never anyone's by role. A link by hand keeps its own rule (the
  person linking and connected accounts only), so `createLinkedChannel`
  takes the people as input. A private one waits while there is nobody,
  or nobody (nor, with `SLACK_BOT=on`, the ready bot) who can read it for
  Zeke. Once made, a private one follows Slack's members both ways
  (`slackAutoSyncMembers.ts`). Out only on a departure: Slack said that
  person's own connected account left that channel (a
  `slack_channel_departures` row the leave event wrote under the doubt
  rule; a leave in doubt counts, the safe side), after they joined the
  Zeke channel (`channel_members.created_at`), and they are not in it
  again. A read never takes anyone out: what it does not list may only
  not be read yet (connecting again forgets memberships; reads stop for
  budgets, due reads and `Retry-After`). A member event judges only its
  own person, in its own background work; a read and the sweep apply any
  departure still to apply (`departureStillToApply`), looking only at
  channels with one, and the end of a read never prunes such a departure.
  A leave moves its departure's time only when it took them out or Slack
  dispatched it strictly after the one noted, so a retried leave never
  takes out someone added back by hand. In: someone
  whose account Slack says joined, by the join's event only. Accepted
  gap, on the safe side: a leave Zeke never hears (no connected person
  nor ready Zeke Sync bot in the channel to deliver it) removes nobody;
  an owner or admin still takes them out by hand. Someone added by hand
  after their departure, or with no connected account, stays. A go
  follows at most 50 channels; applying takes a channel out of the set.
  Accepted gap: a channel linked by hand, or a held one an owner or admin
  linked, keeps who it has.
- A taken name holds the channel (`held`, the clashing channel in
  `held_channel_id`); nothing is merged or renamed by itself. So does a
  Slack name that would become the generic `slack-channel`
  (`name-unusable`, a name in another script), and a channel Slack gave
  no name waits for the read that names it. Settling looks again at held
  rows (`heldToSettle`): one whose clash is gone (either channel renamed,
  the Zeke channel deleted) is linked or held against the new clash; the
  list settles before it answers. "Link to it" is a link by hand to the
  channel it clashed with, with the same visibility both ways
  (`existingLinkRefusal` with `sameVisibility`: `SlackLinkNotPublic` is
  the public side; a link by hand still allows public to private). For a
  private one, the people of that Zeke channel not in the Slack channel
  by their own account or a match by account or email would newly see
  its history: the list answers them (`wouldNewlySee`: count, the first
  names, and the set's key, an MD5 of their user ids), the request sends
  the key back (`confirmNewlySee`), and the write reads the set again
  under the channel's and the Slack lock and refuses another
  (`SlackLinkWidensAccess`, 409, with the count). "Create as a new
  channel" is a link by hand to a new channel under the name typed, of
  the Slack channel's visibility. The list is owners' and admins'; a
  private held channel is listed, and decided, only by someone who sees
  it on the Channels tab, and the list counts the others
  (`heldPrivateUnseen`, no name, `countHeldPrivateNotListed`, the inverse
  of `listedChannels`): a deliberate exception, for owners and admins
  only, to never showing anything of a private channel to people not in
  it. `canLink`, `wouldNewlySee` and
  `canUndo` cost a statement each for the whole list, so only auto-sync's
  list carries them, never a Channels tab page.
- An auto-synced channel's line is the band's top row as `slack-linked`
  with `automatic` (a channel made with its link by hand has the plain
  hidden row); the key is optional on the wire and in the row, so an app
  or a Worker from before it reads the line without it.
- Undo: Zeke had no way to delete a channel, so it is two steps. The
  request (one transaction) turns the link off, marks the channel's
  files `removing`, takes everyone out, makes it private and renames it
  `removed-<id>` (freeing the name), and the row is `removing`; then
  `continueSlackAutoSyncRemoval`, after the files' bytes are gone (a
  `message_files` row must never cascade away), deletes the messages in
  batches of 200 (plain replies first) and the channel, after the answer
  and in the hourly sweep. The parent foreign key's lookup per deleted
  message can scan the whole channel while Postgres' statistics are older
  than it (a fresh copy of history), and the server's role cannot
  `analyze` (not the owner, not `pg_maintain`): so a step is bounded in
  batches, and each step that does not finish sends its row to the back
  (`updated_at`), so one long removal never holds up the others.
  "Written from Zeke", which ends Undo, is any message above the link's
  band with no Slack author that the copy did not write, looked for
  among at most `slackAutoSyncUndoWalk` messages; past that Undo is
  refused. A send that made a Slack job (a synced channel) asks
  `endsAutoSyncUndo` after it, in the background (one indexed statement,
  a walk only in a channel auto-sync made): the first two writes from
  Zeke tell the workspace `SlackChanged`, so the tab's `canUndo` goes. Accepted gap: a Zeke reaction, or a Zeke edit of a message
  from Slack by its own author, is not a write (finding them would walk
  the whole channel: `message_reactions` has no channel index, and an
  edit from Zeke leaves no mark of its own on the row). Undo deletes them
  with the channel; what reached Slack stays there.
- Settling runs after every channel event and every read: when nothing
  is new it is three indexed statements (the workspace's row, the
  candidates, through `slack_channels_created_idx` and the `joined`
  rows, and the held rows): keep it so. Following members adds one
  statement after member events and reads (the private channels
  auto-sync made). At most
  `autoSyncPerRun` channels link per go, since each reads its boundary
  from Slack; the sweep takes the rest.
- With `SLACK_BOT=on` the bot joins a public auto-synced channel and is
  invited to a private one with the connecting person's token, through
  the link's own steps (`afterLinked` in `Slack.ts`). The server's side
  is `apps/server/src/slack/slackAutoSync.ts` (`makeSlackAutoSync`).

### Guests

A guest sees only the channels they were invited to and can message only the
people in those channels. Channels, invites and agents are created by other
roles. Owners and admins invite guests. Access can carry an end date. Guests
get no company brain access. The end date and `canAddAgents` exist today
(see "Invites and roles on the server"), and so do the channel rules (see
"Channels on the server"): a guest sees only the channels an owner or admin
added them to, and cannot create, browse or join channels.

## Do not add

Ask before breaking one of these.

- `zod` or `hono` in our own code: Effect's `Schema` and HTTP API module cover
  them.
- `@slack/web-api` or `@slack/bolt`: the first hard-codes `redirect: "error"`,
  which the Workers `fetch` rejects, and the second has no Workers receiver.
  See decision 7.
- The Vercel AI SDK, including its `useChat` hook: chat runs on our own
  WebSocket events.
- Clerk, Better Auth's organization or multi-session plugins: workspaces and
  roles are our tables, and several accounts are several stored tokens.
- A dependency on `@zeke/db` in `apps/desktop`, or a query on a table from
  outside `packages/db`.
- A `wrangler` config beside the Stack, or resources created by hand.
- Redis, a second database, or a dedicated search service: search is Postgres
  full-text.
- Radix, Base UI, React Aria or another primitive library, components from
  the shadcn CLI or a third-party registry, or an `@ui-sdk/*` import outside
  `components/ui`. The one widget library allowed besides UI SDK is the
  emoji picker, `frimousse` with its bundled `emojibase-data`: the owner
  asked for a small, maintained MIT picker rather than our own, since UI
  SDK has none; it too is imported only in `components/ui`. pdf.js
  (`pdfjs-dist`) draws PDFs, imported only in `lib/pdf.ts` and its worker
  entry (`lib/pdfWorker.ts`), a lint rule keeping it there; never its
  viewer or AnnotationLayer.
- A prompt, field or store for Claude Code, Codex, Pi or OpenCode credentials.
- Email as a sign-in method: sign-in is Google only (email is used only to
  deliver one-time invite links).

## Not yet tested

The `prod` stage has never been deployed: PlanetScale Postgres through
Hyperdrive, its address through Cloudflare for SaaS, and the Deploy
production workflow have run nowhere. Only the committed migrations under
Alchemy's migration runner have, on an empty local Postgres
(`packages/db/test/alchemyMigrations.test.ts`). If the first deploy fails
at the database, stop and bring the user the choice of a fallback. The
`docs/operations/production-deploy.md` warning lists what is unconfirmed.

UI SDK components (button, dialog, tooltip) were proven on 2026-11-26 in the
built window under its Content Security Policy, in Chromium, in light and
dark and from the keyboard. A maintainer saw the layout, the dark theme and the
fonts in the real Electron window on macOS the same day; the dialog and
tooltip there are still for a maintainer to confirm, and so are the radio
group, the select, the alert dialog, the checkbox, the avatar, the
dropdown menu, the separator, the switch and the progress bar
(`components/ui/radio-group.tsx`, `select.tsx`, `alert-dialog.tsx`,
`checkbox.tsx`, `avatar.tsx`, `dropdown-menu.tsx`, `separator.tsx`,
`switch.tsx`, `progress.tsx`), which have run only in jsdom tests.

Sign-in from the desktop app through the browser and two accounts signed in
at once were proven on macOS on 2026-11-26 with throwaway code. A real Google
sign-in in a browser against the server in the repository was proven the same
day. The desktop code in the repository has run against the local server with
hand-made sessions, but not yet in a real Electron window: the link back to
the app, `safeStorage` and the window itself are for a maintainer to confirm
on a Mac.

The workspaces window has run only in jsdom, not in a real Electron window:
the rail, the dialogs and the remembered selection file are for a maintainer
to confirm on a Mac.

Members, invite links and joining in the desktop app have run only in
tests with a fake server and fakes for Electron, and their screens (the
Members page, the invite links section and the join dialog) only in jsdom:
the screens in a real window, the invite link opening the app, the clipboard
and `ZEKE_SERVER_URL` through a tunnel are for a maintainer to confirm,
following `docs/operations/two-computer-test.md`.

The channel routes have run only in tests, against the local Postgres.
The channel screens (the sidebar list, the channel page and its dialogs)
have run only in jsdom, and `Channels` only with a fake server: the
screens, the remembered channel file and the whole flow against a real
server in a real Electron window are for a maintainer to confirm on a Mac.

The message routes have run only in tests, against the local Postgres,
`channel-sequences` included. So have the conversation routes and the
backfill migration of notes spaces. The main process's side of
conversations (the list, starting, adding people, hiding, history lines,
the cache's layout 4) has run only with the fake server and fakes for
Electron, and the conversation screens (the sidebar's Direct messages,
New message, Message beside a person, the conversation page with Add
people and Hide, and history lines) only in jsdom: the screens, presence
dots and the whole flow against a real server in a real Electron window
are for a maintainer to confirm on a Mac.

The packaged macOS app was built by the Packaged app workflow on an Apple
silicon macOS runner (2026-11-28): both DMGs, the contents check
(`scripts/packaged-app-check.ts`) on both apps, and, for the arm64 app,
the ad-hoc signature, starting with the asar fuses on, its lock in its own
folder, macOS handing it `zeke-desktop://` links, and such a link reaching
the running app's code. The Intel app has not been started.
Opening a downloaded build past Gatekeeper, a link that starts the app
cold, the Keychain prompt and the menu are for a maintainer to confirm on
a Mac, and so is a real sign-in from the installed app against production
(`docs/operations/production-deploy.md`).

The message box's formatting (the row, its shortcuts and pressed
buttons, the link box, "Aa", the emoji picker and its recent emoji,
`src/main/composer`) has run only with fakes for Electron and its file,
and its screens only in jsdom, where `document.execCommand` does not
exist: undo after a format or an emoji, the picker's scrolling list and
its native emoji, the popovers' place above the box, the shortcuts'
keys on a Mac keyboard (and that no menu takes them), the row's look in
both themes, and quotes, lists and code blocks in the message list and
the thread panel in a real window are for a maintainer to confirm on a
Mac.

The theme picker (`src/main/appearance`, the View menu's theme items and
the segmented control in Settings) has run only with fakes for Electron
and its file, and its screens only in jsdom: `nativeTheme` itself, the
native menu's check marks, no flash of the other theme at start, and the
control's look in both themes in a real window are for a maintainer to
confirm on a Mac.

Settings' "On this Mac" was checked in the development app on macOS on
2026-11-30, driven from a debugger: with the switch on, a close hid the
window (from full screen too, after leaving it), the Dock's `activate`
showed the same window with the text typed in its message box, a Dock
click during the full-screen exit kept it shown, and a quit quit; with
it off, a close quit the app. Not checked: the red
button and ⌘W by hand, a link or a menu item showing a hidden window,
and an update's install with the window hidden
(`before-quit-for-update`), which only a real release can show. The
login item can be confirmed only in the installed app, on a Mac.

Settings was checked in the development app's real window on macOS on
2026-11-29, in light and dark: its sidebar and page, General's theme
control, Accounts, the account menu's Settings and Accounts rows, ⌘,
from the window, Escape, the focus going back to the message box, and
no opening over the Rename workspace dialog. The menu's Settings… has
run only as a template in tests: the menu item and its shortcut in the
installed app (and that a press opens Settings once), and dragging the
window from the strip above the page, are for a maintainer to confirm
on a Mac.

The title bar on macOS was checked in the development app's real window
on macOS 27 on 2026-11-29, in light and dark: the lights' place over the
strip, dragging from the strip and from the channel and Members headers,
a double click zooming the window, every channel header control by mouse
and keyboard with its tooltip, the "…" menu and the people dialog, the
thread panel, full screen and back, the minimum size, and no flash at
start. The arm64 app from `dist:dir` was started the same day with a
data folder of its own and showed the strip and the lights over its
sign-in screen. Not checked: a conversation's header in a real window
(the same header, seen only in jsdom), an alert dialog over a header, and
an earlier macOS with its smaller lights. Other platforms have run only
in tests, which prove they get no window option and no argument.

The release notes have run only in tests: the parser, the scripts'
rules (and `release-notes.ts check` and `build` on this repository's
notes), `ReleaseNotes` with a fake fetch, the published file's route, the
download page's "New in …" block and `/download/release-notes` with a
fake bucket. The notes page with the bundled notes, the "Updated to"
card and its dismissal were seen in the development app's real window on
2026-11-30; the Updates card's "What's new" and the "Ready to install"
pill there only with views sent from a debugger. The notes bundled in
the packaged app, fetching them from `work.zeke.so`, the pages on
Cloudflare and "Updated to" after a real update are for a maintainer to
confirm on a Mac.

Releases and updates have run nowhere for real: the Developer ID
signature, notarisation and stapling, the Release and Withdraw release
workflows, the upload to R2, the bucket and its lock, and the download
routes on Cloudflare (the binding, streaming a 150 MB file through the
Worker). The update rules, `Updates`, the release rules and the download
routes have run in tests with fakes; the "Update ready" screen only in
jsdom. So have Settings › Updates and updating on demand (`checkNow`,
`downloadAvailable`, the automatic downloads setting and `updates.json`,
the download's progress, the clay dots and the account menu's row): the
real flow (a check, a download with its progress, the restart) can be
confirmed only with the next real release. The section's look in each
state was seen in the development app's real window on 2026-11-29, in
light and dark, with views sent to the window from a debugger.
One update was rehearsed on a Mac on 2026-11-29 with two builds signed
with a throwaway self-signed certificate and a feed served from the same
Mac: the installed 0.1.0 found, downloaded and installed 0.1.1 in place
and started again with its data, did not follow a redirected feed, did
not take an older version, and refused a version with a withdrawal
marker. A self-signed build cannot use the hardened runtime and is a
different program to the Keychain in every build, so that proved nothing
about either.
An installed app finding, downloading and installing a real update from
`https://work.zeke.so`, the Keychain staying quiet across it, and moving
from an ad-hoc build to the first signed one are for a maintainer to
confirm on a Mac, following `docs/operations/releases.md`.

CI proves, inside the real Electron 45 binary on Linux, that the local
cache's own tests pass under Electron's Node, that `node:sqlite` loads in
the main process, and that the global `WebSocket` sends the `headers`
option, both as Node and as the main process
(`scripts/electron-check.mjs`), and that the build keeps `node:sqlite` an
import. The built app also started in Electron on Linux under `xvfb-run`
(2026-11-28). The cache in a real window on macOS (the file under the
user-data folder, opening offline, and the clean-ups) is for a maintainer
to confirm on a Mac.

Live delivery has run under `pnpm alchemy dev` (`checks/liveCheck.ts`,
2026-11-27, and again on 2026-11-28 after the routing-note timestamps and
after the heartbeat sweep): routing for a private channel and typing,
before and after the room hibernated and woke, `ping`, a socket that never
pinged closing with 4002 while those that ping stay open, a check, and
removal closing with 4001. It has not run on a deployed stage. Under
`alchemy dev` a socket the room closes gets its close frame at once, but
Node's `close` event (with the code) sometimes only about ten seconds
later; not yet seen on Cloudflare.

The desktop half of live delivery (`src/main/live`, the dots, the
typing line and "Reconnecting…") has run only with a fake server, a fake
room behind `LiveSocket.layerWith` and fakes for Electron, and its
screens only in jsdom. Nothing of it has run in a real Electron window
(that the global `WebSocket` sends the `headers` option is now proven in
CI): the reconnects after a laptop sleeps, and the whole flow against
`pnpm alchemy dev` between two computers are for a maintainer to confirm
on a Mac. Also to confirm
there: macOS App Nap may delay the timers of an app whose window is
hidden, and a heartbeat delayed past three intervals would make the
room's silence sweep close a healthy app (it reconnects, but shows as
offline meanwhile).

Unread marks have run only in tests: the read positions, the count, the
mark route and the backfill migration against the local Postgres; the
room's rules directly; `Unread` with the fake server, the fake room and
no Electron (its window focus comes from tests); and the sidebar's marks,
the direct messages' count, the rail's dot and the "NEW" line only in
jsdom. Electron's window focus and blur in a real window, a window
hidden on close counting as not focused (the channel stays unread and
notifications show; it rests on Electron emitting blur when the window
hides), two computers
of the same person clearing each other's marks, the clay colours in both
themes, and the "NEW" line's place while scrolling a long history are
for a maintainer to confirm on a Mac against `pnpm alchemy dev`.

Notifications and the Dock's badge have run in tests (the rules
directly, `Notifications` with the fake server, the fake room and a fake
notifier, the window's side in jsdom) and once in the development app on
a Mac (2026-11-29), with two accounts: the Dock's badge worked, and no
notification appeared, as the development app cannot show one (see
"Notifications in the desktop app"); the app stayed quiet. A notification
itself (title, subtitle, sound, the permission prompt, a refused
permission), its click bringing the window forward and landing on the
message, and the scroll in a long history are for a maintainer to
confirm in a signed build on a Mac.

Notification settings (the account's and each channel's) have run only
in tests: the routes, the upsert and the channel setting against the
local Postgres, the room's rules directly, the main process with the fake
server and room, and Settings' Notifications section, the "…" menu's
group and the muted sidebar row only in jsdom. The section in a real
window, the menu's radio items and their check marks, the muted grey in
both themes, a second computer following a change at once against
`pnpm alchemy dev`, and a silent or text-less notification in a signed
build are for a maintainer to confirm on a Mac.

Mentions have run only in tests: resolution, the rows, the count and its
plan against the local Postgres; the routes, the room's online answer
and its failure with the fake rooms; `Unread`'s mention count with the
fake server and room; the cache's layout 6 on real SQLite files; and the
picker, the warning, the rendering and the sidebar's count only in
jsdom, the picker through UI SDK's trusted test events. The picker's
place above the box and its look in both themes, typing "@" with a real
keyboard and an input method, the mention colours in both themes, the
online answer from a real room under `pnpm alchemy dev`, and the first
open after the cache's layout 6 drops the runs are for a maintainer to
confirm on a Mac.
The mention chips (0.1.12) have run only in jsdom, which lays nothing
out: that the box's chip layer lies exactly under the text area's text
(wrapping, a scroll bar, scrolling past eight lines), the selection and
caret over it, an input method beside a chip, undo and redo after a
chip's delete, a cut or a paste (Chromium's `inputType` on them), the
Slack mark over a Slack person's `@` in an edit box, and copying between two boxes through the system clipboard
are for a maintainer to confirm on a Mac, in both themes.

Offline sending (the send queue, its retries, the "Waiting to send" and
"Not sent" rows, the line under the text box, "Messages not sent" and
the warnings before signing out or leaving) has run only with a fake
server, fakes for Electron and real SQLite files under Node, and its
screens only in jsdom: a real laptop
going offline and back (Wi-Fi off, sleep), quitting with messages
waiting and starting again, and the whole flow against `pnpm alchemy dev`
in a real Electron window are for a maintainer to confirm on a Mac. So
are the cost of `fullfsync` on a Mac's disk and a queued message
surviving a power cut: tests prove only that the settings are applied.

The desktop side of threads (the run spans, the open thread and its
loads, replies in the send queue, layout 5 of the cache and its
migration, thread typing in `Live`, and the IPC calls) has run only with
the fake server, fakes for Electron and real SQLite files under Node,
and its screens ("Reply in thread", the line under a message, the mark
on a reply, the panel and its text box) only in jsdom: the panel's width
beside the list at a narrow window, hover and focus showing "Reply in
thread", scrolling in the panel, and the dark theme are for a
maintainer to confirm on a Mac. The thread pages and replies against
the real server under `pnpm alchemy dev`, and the whole flow in a real
Electron window, are for a maintainer to confirm, and so is the
one-time migration of a large cache file to layout 5 (it builds two
indexes over every message, which the benchmark does not time).

A thread's "New" and its repliers (the `thread_reads` table and the
recent repliers on the server, the backfill migration, the seen
position in `Messages`, layout 7 of the cache, the `ThreadRead` notice
and the reply line's avatars, "New" and "View thread") have run only in
tests: the database parts against the local Postgres, the main process
with the fake server and fake room, and the reply line in jsdom. The
line's look on hover and keyboard focus (the border, the chevron, no
change of height), the avatars' overlap and ring in both themes and on
the band of an open thread, marking a thread seen when the window gets
focus, and the "New" clearing on a second computer were seen in a real
Electron window with two accounts on 2026-11-30. Not seen there yet:
following a thread by being named in a reply, opening a thread one does
not follow (no mark), the reply line as the `row` variant of `Button`,
and a seen position changed while the app slept healing at the next
live open (the newest page read again).

`Messages` has run only with a fake server and fakes for Electron: the
messages against a real server in a real Electron window, and links
opening in the system browser, are for a maintainer to confirm on a Mac.
The message screens (the list, the text box and "Join to post") have run
only in jsdom: scrolling (opening at the bottom, older pages keeping their
place, no jump while scrolling up through rows not drawn yet),
`content-visibility`, an input method's Enter and link opening in a real
Electron window are for a maintainer to confirm on a Mac.

The bar over a message, its More menu (`message-actions.tsx`) and
editing a message have run only in tests: the route, the change numbers,
`?changedAfter=`, `MessagesChanged` and an edit's mention rows against
the local Postgres; the desktop main process's side (the edit and its
queue, the catch-up of changes, layout 8 of the cache and its migration,
the notice in `Unread` and `Notifications`) with the fake server, the
fake room and real SQLite files under Node; and the window's side (the
bar, "Edit message" in More, E, Up arrow, the edit box in the message's
place, "Saving…", the failed line, "(edited)" and its tooltip) only in
jsdom. For a maintainer to confirm on a Mac: the bar showing on hover
and focus (with no flicker as it mounts, and Tab into a row reaching
it), a bar holding the focus staying out of sight while the pointer
shows another row's (Tab going on from it, a key showing it again),
not clipped above a row (`content-visibility` is turned off
while it shows), the row's background, the bar, the menu's shadow and
the edit box on the band in both themes, Copy text reaching the system
clipboard, the box scrolling into view in a long list, the focus coming
back after Save, E with a real keyboard, the flow against
`pnpm alchemy dev` between two computers, and the one-time steps of a
large cache file to layouts 8 and 9: layout 8 builds
`messages_also_sent_idx` over every message (143 ms on the cache
benchmark's file of two million messages with its pages in memory,
where layout 5's `messages_main_list_idx` took 1.6 s), layout 9 drops every run, whose rows are then deleted in the
background, and the first open after them loads each channel from the
server.

Deleting a message has run in tests (the server against the local
Postgres, the desktop main process with the fake server, the fake room
and real SQLite files under Node, and the window in jsdom), and was seen
in the development app's real window on macOS on 2026-11-30 with two
accounts, an owner and a member, in light and dark: "Delete message…"
and its dialog (in the person's own words and a moderator's),
Backspace, a parent with replies becoming "This message was deleted."
with its thread still open, deleting replies and the last reply of a
deleted parent, saving an edit empty, the mention badge following a
delete, the focus after a delete, the text leaving both accounts' cache
files (rows and bytes), the account whose channel was off screen
included, and Postgres holding no text. Not seen there yet: a failed
delete (Try again, and no Edit while it is failed), a delete offline, a
delete from a second computer, and a system notification skipped for a
deleted message (a signed build), nor the one-time step of a large
cache file to layout 10 (one `ALTER TABLE`). Seen there later the same
day: a row leaving above the view leaves the rows on screen where they
were (`useListScroll`), Backspace and Delete act only with the focus in
the list or on the page's body, an edit box survives changes to the
other list, and the thread panel stays sound after its parent with no
replies is deleted. Only in jsdom still: the dialog saying a delete was
not taken, the focus after Try again and Cancel, and a change arriving
from a second computer while the dialog or an edit box is open.

Reactions run in tests (the server against the local Postgres with the
plans of the pages that read them, the desktop main process with the
fake server, the fake room and real SQLite files, the window in jsdom)
and were seen in the development app's real window on 2026-11-30 with
two accounts, in light and dark: the bar's quick reactions and Add
reaction, the pills and their own style, the tooltip, the picker from
the pill row, the bar and the thread panel, taking a reaction back, the
quick three following use, an edit keeping reactions, a delete removing
them, no unread mark from a reaction, the keyboard, twenty emoji, and
the cache file and Postgres matching; and later the same day: the focus
after a pill goes, by keyboard and mouse, the twentieth emoji turning
off Add reaction and the quick reactions the message does not carry,
with the reason, the recent emoji in the reaction picker, the quick
three following use, and a reaction changing nothing of the page
outside its row. Not seen there yet: any failure line, reacting
offline, a reaction from a second computer (also while a dialog or an
edit box is open), the `v`
flag's `\p{RGI_Emoji}` on the deployed Workers runtime (seen on the
local `workerd` under `alchemy dev`, Node 24 and Electron only), and the
one-time step of a large cache file to layout 11 (one `ALTER TABLE`).
Layout 11 keeps every run because no released server had reactions: it
assumes editing, deleting and reactions ship in one release. The one tooltip and plain pills, the
room's toggle limit, the delayed read of a reaction's notice and the
emoji's names have run only in tests.
With VoiceOver, a pill may be read before its who-reacted description
exists (the description renders after the tooltip opens, on keyboard
focus): check with real VoiceOver.

Reaction notifications (the `MessageReacted` notice, the
`notify_reactions` setting and its Settings row) have run only in tests:
the route, the room's rules and the setting against the local Postgres
and the fake rooms, the main process with the fake server, the fake room
and a fake notifier, and the row in jsdom. A real notification, its
click, and the combined one replacing the first in place (the same id,
no second banner, one entry in Notification Center: the grouping has
not been seen on a signed build) are for a maintainer to confirm in a
signed build on a Mac, on each release ("Check a release" in
`docs/operations/releases.md`).

Message files have run in tests: the rows, attaching, reads and the
sweep's statements with their plans against the local Postgres, and the
routes (`POST /api/me/unsent-uploads/remove` included) with an in-memory
store in place of R2. On 2026-11-30 they also ran under `alchemy dev`,
with Alchemy's local stand-in for the bucket, from the desktop app's real
window with two accounts: uploads in pieces (a 20 MiB file in three, a
95 MiB file in twelve), reads and downloads byte-identical to the
originals, a deleted message's rows gone from Postgres and its picture's
address answering not found, the rows themselves (the kind from the
bytes, none for SVG and HTML, the installation id set, previews
recorded), and the scheduled sweep through its local trigger
(`/cdn-cgi/handler/scheduled?cron=23+*+*+*+*` answered ok and logged its
counts; without the `cron` value it answered 500). Not run: a ranged
read, and anything on Cloudflare: R2 itself and its multipart uploads
and range reads through the binding, the bucket's lifecycle rule, the
Cron Trigger in a deployed Worker (and the database connection inside a
scheduled run there), the sweep's time budget and R2's `NoSuchUpload`
code on an abort, and a 1 GiB upload through a real Worker; see
`docs/operations/message-files.md`.

Attaching files in the desktop app (`src/main/attachments`, the send
queue's files, the cache's layouts 12 and 13, and the sweep of open
uploads) has run with the fake server's file routes, fakes for Electron,
real files in a temporary folder and real SQLite files under Node, and
the window's side in jsdom. On 2026-11-30 it was seen in the development
app's real window against `pnpm alchemy dev`, with two accounts, in light
and dark: the drop area over the list and over the thread panel; the
tray (image tiles, chips, a name cut in the middle, removing one); a
20 MiB file uploaded in three pieces and a 95 MiB file in twelve, the
bar moving; Send waiting for an upload ("Sending when the files are
ready…"); a 101 MiB chip blocking Send; twelve files giving ten and the
line that says so; a message of files alone, text with files, and a
reply with a file; pasting an image; and the unsent uploads marked
removing on the server within two seconds of quitting the app. Not seen:
the "+" button's native file chooser (the button is there, first in its
row, named "Add files"), a failed upload and its Try again, sending
offline, real drags from the Finder over the title bar (no flicker,
Escape, leaving the window, a drop outside a drop area), files copied in
the Finder and pasted, the previews of an animated GIF, of a rotated photo
(turned upright), of a huge picture (left an icon) and of a large
photo within the 256 KB cap, the tray's pictures under the packaged
app's Content Security Policy, large files on a slow link, and the
one-time step of a large cache file to layout 12 (two `ALTER TABLE`):
for a maintainer to confirm on a Mac.

Files in messages in the desktop app (`src/main/messageFiles`, the
previews beside the cache) have run with the fake server's file routes,
no Electron, a real cache in a temporary folder and a temporary
Downloads folder, and the window's side in jsdom, where no `<img>`
loads. On 2026-11-30 they were seen in the development app's real
window against `pnpm alchemy dev`, with two accounts, in light and dark:
pictures in a message at their own shape within 360 by 280 and as 150
by 110 tiles, loading through `zeke-file:`; the large view in both
themes with its top bar, arrows and keys, Escape and the focus going
back; file cards with their hover; SVG and HTML as plain cards;
downloads byte-identical to the originals (a 20 MiB file by checksum),
"name (1).ext" on a second save, and the quarantine flag set; the second
account seeing and downloading the same files; and deleting a message
with files (the row gone for both accounts, its picture's address not
found, its previews gone from the disk). Not seen: a failed download
and its Try again, a picture waiting offline, the "files were not
carried over" line (no shared history was made), the reserved boxes
keeping the list on the bottom in a long channel, cancelling a whole
image by closing the view, and the quarantine mark in a packaged build:
for a maintainer to confirm on a Mac. The changes made after that
review have run only in jsdom and with fakes: the large view closing
with its message (and skipping a picture gone), failures kept per
rendition, a single picture scaling down whole in the thread panel and
the estimate following each list's measured column, reduced motion, the
cards' descriptions and their list's polite region, the 4-megapixel cap
on a tile's whole image, the referrer check removed, and a dropped
`<img>` aborting the server's read (proven only by cancelling the
answer's body in a test: that Electron cancels the scheme's stream when
the page drops an `<img>` or the view closes is for a real window).

Link previews in the desktop app (the cards, Remove preview and Show
previews, the switch in Settings › Messages, the pictures through the
scheme and cache layout 19) have run only in tests: the main process
with the fake server, the fake room and real SQLite files, and the
window in jsdom, where no `<img>` loads. The cards' look in both themes,
the lift on hover, the reserved boxes keeping the list on the bottom,
real pages' pictures through a running server, the switch reloading a
channel on screen, and VoiceOver on a card are for a maintainer to
confirm on a Mac.

The Slack bridge (all eight layers: connecting, people, channels and
links, messages from Slack, the history copy, writing to Slack, files and
read marks) has run only in tests: the server against the local Postgres
and the local stand-in for Slack (`test/fakeSlack.ts`, in the shapes of
Slack's documented examples, with its rate limits, lost answers and dead
tokens), the desktop main process with the fake server, and its screens
only in jsdom. Nothing has been seen against real Slack, and neither
queue has run under `alchemy dev` or on Cloudflare (Alchemy's local
queue, batches, `retry({ delaySeconds })`, concurrency 1 and 5). For a
maintainer to confirm, following `docs/operations/slack-app.md` and
`docs/operations/slack-bridge.md`:

- The settings file pasted into Slack: whether it accepts
  `channel_id_changed` and `group_deleted` under `user_events`, and the
  bot (`features.bot_user`, its scopes and `bot_events`), with
  `tokens_revoked` and `app_uninstalled` in both lists, and which list's
  delivery a workspace with and without the bot receives;
  `oauth.v2.access` with `scope=` (the bot's `access_token`,
  `bot_user_id`, `app_id`) and `auth.test`'s `bot_id`; whether approving
  again hands back the same bot token; and two developers' redirect URLs
  on one test app; a real install, `oauth.v2.access` for user scopes
  only, the `team=` hint, a person declining the optional scopes, a
  signed event and `url_verification`, `pnpm dev:tunnel` against a real
  tunnel (its process groups have run only with fake children), and the
  `<scheme>://slack` link opening the app.
- Slack's real answers: `users.list` paging, emails and
  `is_email_confirmed` (if real objects leave the flag out, email
  matching never forms and `slackUsers.ts` must be revisited),
  `team.info` and `chat.getPermalink` with a user token,
  `users.conversations` for shared channels, whether a user token's
  `message.groups` and `message.channels` deliver the convert subtypes,
  `bot_message` and a reply's `message_changed`, `auth.revoke` and every
  `Retry-After`, and real picture hosts.
- The bot in linked channels: `conversations.join` and its
  `already_in_channel` warning, `conversations.invite` by a person with
  `groups:write.invites` alone (and its `already_in_channel`), whether the
  bot hears its own join and removal (`member_joined_channel`,
  `member_left_channel`, `channel_left` with its authorization), joins in
  shared channels and Slack Connect approvals, `users.conversations` with
  the bot's token, and whether revoking only the bot's token takes the bot
  out of the channels while the app stays installed: if so, people's
  `member_left_channel` events for the bot could be handled before
  `tokens_revoked` and count as a person's removal, which lasts across
  approvals.
- The bot posts' pictures: Slack fetching and keeping `icon_url` (and
  whether a retired token breaks an old post's picture), Google's picture
  hosts beyond `lh3.googleusercontent.com` and whether they redirect,
  `caches.default` in the deployed Worker, and whether Slack's image
  proxy sends a HEAD first (answered as GET, with no body).
- The bot's posts: how Slack shapes the event of a bot post with a
  `username` and `icon_url` (which of `bot_id`, `user` and `app_id` it
  carries, and its subtype), whether `chat.update` keeps that name and
  picture, whether a person's own post through our app carries our
  `app_id`, `conversations.join` after a bot post's `not_in_channel`, and
  which duplicate shape Slack sends a message seen by a person and the bot
  in (two deliveries, or one naming several authorizations). Known,
  cosmetic: two people with the same Zeke name who post the same text in
  one thread at once can have their posts' echoes swapped, only when both
  posts' answers were lost.
- The history copy on Slack's slow tier, and the lost-post lookup's
  pages of 15.
- The bot as a reader: `conversations.history` and `conversations.replies`
  with the bot's token (their tier and limit for our app, and whether its
  calls share a person's limit of the method, as Zeke assumes), which
  answer a bot not in the channel gets (Slack lists `not_in_channel` for
  `conversations.history`, only `channel_not_found` for
  `conversations.replies`; both count as not in), whether a refused call
  counts toward the limit (if it does, the fallback right after it waits
  for the pause), and `files.info` and a file download with the bot's
  token, and `users.info` and `bots.info` with it. Any `channel_not_found`
  notes the bot out, a passing one or one of a channel id change included;
  in a private channel that means no bot posts until someone adds it
  again. (Which duplicate shape Slack sends is listed with the bot's
  posts; Slack's events page says one delivery per event, naming one
  installation.)
- Writing to Slack: whether a user-token post shows an app label, whether
  its event carries `client_msg_id` and the text unchanged, the clock
  difference between Slack's `ts` and Postgres (the echo checks allow 15
  seconds).
- Files (the rest is in layer 7's PR): whether `url_private_download`
  and the thumbnails are always on `files.slack.com` (an Enterprise Grid
  or GovSlack host would leave every file in Slack, and `slackFileHosts`
  would need it), and `FixedLengthStream`, used for an upload's body only
  on Workers, on a real 1 GiB upload.
- Downloading a file left in Slack has run only in tests, against the
  stand-in's file host (a body over 1 GB made as it is read): streaming a
  real file of hundreds of megabytes through a deployed Worker
  (`FixedLengthStream` on a response, a slow link, a deploy during it),
  `files.info` answering another member's token for a file they did not
  share, and the card's states in a real window.
- Read marks: whether `conversations.info` answers `last_read` for a
  user token (without it Zeke falls back to the `ts` it set itself,
  stops asking that workspace for the Worker's life, and a read further
  on in Slack can be moved back, and reads from Slack never move
  anything), and that `conversations.mark` clears Slack's unread dot for
  that person. Reads from Slack (desktop 0.1.13) have run only in tests
  and with fakes: a real cursor read back into Zeke, and Slack's Tier 3
  limit under many people's asks, are for a maintainer to confirm.
- Every Slack screen (Settings › Slack and its tabs, the link dialog,
  the tags and profile cards, "Copying history", the locked message box,
  "Not sent to Slack", "Copying from Slack…" and "In Slack" cards, the
  read marks line, and the Zeke Sync card, the box's "You post as Zeke
  Sync" line, the reaction picker's footer and the bot's states on the
  Channels tab) in a real window, in both themes.
- Desktop 0.1.8's Zeke Sync screens have run only in jsdom and with the
  fake server: Approve against a real Slack and server (the browser,
  Slack's admin approval, and the app link back while the workspace is
  already connected), Add Zeke Sync against a real server, and an
  installed 0.1.7 updating to it.
- Auto-sync of new channels has run only in tests, against the stand-in
  for Slack: whether Slack accepts `channel_created` as a user event in
  the settings file and delivers it without anyone connecting again,
  whether `conversations.info` answers `created` and `creator` for a user
  token, whether the creator gets `member_joined_channel` for a private
  channel they created, Slack's and Postgres' clocks near the second
  auto-sync starts from, and an Undo of a channel with a long copied
  history (its batches of deletes) on a real database. Its desktop side
  (the switch row, "Waiting for you" and its create dialog, "New from
  Slack" and Undo on the Channels tab, the automatic line) has run only
  with the fake server and in jsdom: in a real window, in both themes,
  against a real server.

"Keep messages" in the desktop app (0.1.15: the History group, the
channel's submenu, the confirmation, the line, cache layout 20 and
`dropRunsPastRetention`) has run only in tests: the main process with the
fake server, the cache on real SQLite files, and the window in jsdom. The
submenu's place beside the menu (flipped near the window's edge), its
keys, the confirmation's estimate against a real server, the sweep's
deletes reaching an open channel and a cached one, and the look in both
themes are for a maintainer to confirm on a Mac.

Custom emoji in the desktop app (`src/main/customEmoji`, the scheme's
`custom-emoji` address, `:name:` in messages and reactions, the
picker's section and Settings › Emoji) have run only with the fake
server's emoji routes, fakes for Electron and real files under Node, and
the window only in jsdom, where no image loads and no canvas draws: the
images through the scheme in a real window, animated GIF and WebP
moving and their first frame drawn still with Reduce motion, the
picker's section scrolling with its images, the Add emoji dialog's
chooser and drop, the import against real Slack (the reconnect with
`emoji: true` and its progress) and the section in both themes are for
a maintainer to confirm on a Mac.

Video and sound in messages (0.1.14: the media kinds, `?media=1`, the
scheme's `media` address and its ranges, the poster and length at send
time, the video's tile and its player, the sound's row) have run in
tests: the server against the local Postgres with an in-memory store, the
main process with the fake server's ranges, and the window in jsdom,
where nothing plays. Playing, seeking and full screen in a real window,
an MP3 and an M4A playing and seeking in their row, a sound's length read
at send time, ranges through Electron's scheme to Chromium's player, a
poster grabbed from a real MP4, WebM and MOV, the row's look in both
themes, and R2 answering a range through the binding are for a
maintainer to confirm.

PDFs in messages (0.1.14: the first page and page count at send time,
`readMessagePdf`, the tile, the reader and its cards) have run only in
tests: the main process with the fake server, the worker's guard on a
plain object, and the window in jsdom with pdf.js replaced (jsdom has no
canvas and no workers). pdf.js in a real window (its worker under the
Content Security Policy with the network taken away, drawing, text
selection, pinch, ⌘−, ⌘+ and ⌘0 winning over the menu's zoom), a
locked and a broken PDF, a long PDF's memory while scrolling, and the
reader in both themes are for a maintainer to confirm on a Mac. The
worker starts from a `blob:` address to take the page's policy: in a
built app (`electron-vite preview`) on 2026-12-03 a dynamic `import()`
from inside it was refused by the policy (`script-src-elem`), where a
worker loaded from its own `file:` script had let it through.

The message More menu's descriptions (a disabled item's reason under
it, `DropdownMenuItem`'s `description`) have run only in jsdom: the menu
near the window's top right and right edge (flipped and shifted on
screen, the description wrapping inside its 232 pixels), and VoiceOver
reading the description after the item's name, are for a maintainer to
confirm in a real window on a Mac.

Messages' positions (`messagePositions.ts`) have run only in tests:
the migration's fill on production's database, and positions against
Slack's real clock (copied rows near a link's time, the commit and
boundary race) are for a maintainer to confirm. So are the link's line in
a real link and relink, and the desktop 0.1.6 against a Worker that reads
by position (`docs/operations/slack-bridge.md`, section 6).

The desktop app by position (0.1.7) has run only in tests and against
the fake server: a real channel linked to Slack drawn by time with its
line, a long copy landing inside the run on screen, cache layout 18's
step on a large file (its index builds and the chunked deletion of every
old run), and an installed 0.1.6 updating to it are for a maintainer to
confirm.

Link previews on the server have run only in tests, against the local
Postgres with a stand-in for the web (no test reaches the network): real
pages and their heads, Cloudflare's DNS over HTTPS answers, Workers'
`fetch` with `redirect: "manual"` to other sites, `caches.default` for the
pictures (and that it takes a key under a `.invalid` host), Workers'
`TextDecoder` with legacy charsets, the sweep in the deployed Cron
Trigger, the room's count on a deployed room, and real Slack unfurls in
`attachments` (and Slack adding one later through `message_changed`) are
for a maintainer to confirm, following `docs/operations/link-previews.md`.

The invite routes and page have run only in tests. `ZEKE_PUBLIC_URL` under
`alchemy dev` and sign-in through a Cloudflare quick tunnel are for a
maintainer to confirm, following `docs/operations/two-computer-test.md`.

Custom emoji and their import from Slack have run only in tests: the
routes, rows and sweep against the local Postgres with an in-memory store
in place of R2, and the import against the local stand-in for Slack
(`emoji.list` and an emoji host serving images made in code). For a
maintainer to confirm: `emoji.list` with a real user token holding
`emoji:read` (its shape, and whether every image is on
`emoji.slack-edge.com`), whether Slack keeps a person's earlier optional
scopes when they connect again without asking for them (if not, an
admin's later ordinary reconnect drops `emoji:read` and Import asks
again), what Slack's page does when the app's settings lack a scope the
address asks for, the history queue running the import's steps under
`alchemy dev` and on Cloudflare, and the image route's year-long cache
in the desktop app. There is no window for them yet (the next layer).

## Working agreements

- Small, typed, compiling PRs over big broken ones.
- Slowness is a bug. When a command, test run, build, check or subagent
  drags, do not wait it out: find the bottleneck and fix it before running
  it again, and run only the scope the change needs. Write down a cause
  that will come back where the next agent will find it: in this file or
  in `docs/operations/`.
- Write code a junior engineer can understand: boring, explicit, well named.
  Add structure only when a real need forces it.
- Every PR is discussed and planned before implementation begins.
- Implementation is delegated to subagents (the user picks the model). The
  orchestrating agent reviews, verifies, and commits.
- After implementation, explain and visualize the result for the user, then
  apply requested changes as follow-up commits on the same branch.
- The next PR starts only on the user's explicit approval.
- Multi-PR work ships as a `gh stack` stacked-PR chain: one concern per branch,
  foundational changes at the bottom.
- The repository will become public. Write every commit, comment and document
  as if it already were.

## Documentation

Most code changes do not need a documentation change. Agents can read the code.

- `docs/internals/` holds decisions and their reasons, constraints that cross
  components, and traps that are hard to find in the source. Before adding a
  paragraph, ask what a maintainer would get wrong without it.
- Link to source in place of listing fields, routes or interface states.
- When a documented decision changes, rewrite or remove the affected text.
- A local reason the code can't show goes in a short code comment near it.
- `docs/operations/` holds setup, deploy, self-hosting and debugging
  procedures.

## Plans and work artifacts

The merged PR is the implementation record. Implementation plans, handoffs,
checklists, screenshots, research notes and agent scratch files stay out of the
repository.
