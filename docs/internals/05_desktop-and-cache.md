# Desktop Shell, SQLite Cache, and Releases

## Electron process and security boundary

- **Main process (`apps/desktop/src/main`):** Effect services holding per-account session tokens
  (encrypted via async `safeStorage`), WebSockets, local SQLite cache, file downloads,
  notifications, and auto-updates. Doc sync is binary, so it uses Electron's `net.WebSocket` with
  `useSessionCookies: false`, which works only after `app.whenReady()` and is proven in the real
  binary by `electron-check`, not by Vitest ([DocSocket.ts](../../apps/desktop/src/main/docs/DocSocket.ts)).
- **Docs sync:** main holds the window's working Yjs copy and its unsent edits; the window
  reaches it over async binary IPC, never `sendSync`, so typing never waits on main
  ([DocSync.ts](../../apps/desktop/src/main/docs/DocSync.ts)). Unsent doc edits survive like unsent
  messages: a token dropped without the person choosing it, or a cache file set aside, keeps them.
  Every doc kind syncs this way. A workbook's calculated values never go into its Yjs copy: each
  client recalculates them from the inputs it reads, with main's IronCalc
  ([WorkbookCalc.ts](../../apps/desktop/src/main/docs/WorkbookCalc.ts)). An open doc's session owns
  its kind, and unsent edits keep the kind beside them
  ([docCache.ts](../../apps/desktop/src/main/cache/docCache.ts)), so a rescue copy keeps its kind
  after the doc leaves the list. A docs route asked without the desktop's kinds answers as for an
  older build, which never sees a workbook
  ([docKindsRoutes.ts](../../apps/desktop/src/main/serverApi/docKindsRoutes.ts)).
- **Edit menu:** macOS sends Undo, Redo, Delete and Select All to the page natively, and Chromium
  acts on them only in a text field and tells the page nothing. A canvas therefore says which it
  answers while it has the focus ([editMenuIpc.ts](../../apps/desktop/src/editMenuIpc.ts)), and the
  menu is built again with only those sent to the window. Never replace the native items for good:
  text fields and the system's own panels would lose them.
- **Mission Control:** macOS tells apps nothing about it, so two invisible page-less windows do, one
  that it hides and one that it leaves alone
  ([missionControlSensors.ts](../../apps/desktop/src/main/macOptions/missionControlSensors.ts)). Do
  not look for the Dock's window in the system's window list instead: macOS 27 draws Mission Control
  in another process. They are `BaseWindow`s, so `BrowserWindow.getAllWindows()` leaves them out, but
  `BaseWindow.getAllWindows()` and `window-all-closed` count them: they must go with the app's window.
  App Exposé on Zeke's own windows looks the same to them, and shows the scene too.
- **Preload (`apps/desktop/src/preload`):** Thin typed bridge exposing `window.zeke` (`src/ipc.ts`).
  Every IPC handler checks `appPage.ts` so only the app's own page and frame can call main.
- **Renderer (`apps/desktop/src/renderer`):** Plain React with zero credentials, zero Node APIs,
  and zero Effect imports. Media, previews, Slack avatars, link preview images, and custom emoji
  load through the custom `zeke-file:` protocol handled in main (`fileProtocol.ts`).
- **Coalescing & token doubts:** Concurrent reloads coalesce via `coalesced.ts` (at most one
  follow-up run while a load is in flight). `tokenDoubts.ts` pauses background queues/uploads on
  401s until the session is verified.

## Local SQLite cache (`apps/desktop/src/main/cache`)

- Uses Electron's built-in `node:sqlite`. A lint rule restricts `node:sqlite` imports strictly to
  `src/main/cache/` (disposable server cache) and `src/main/studio/store/` (authoritative local
  Studio store), and neither imports from the other. One exception reads a file that is not ours:
  `antigravityTurnOutcome.ts` opens `agy`'s own session record, read-only, because `agy` reports a
  turn that Google's servers failed as finished.
- **Per-account file:** Unencrypted owner-only file (`privateFile.ts`), deleted on sign-out,
  workspace leave, or removal. Only image/PDF previews (not full files) are cached beside it.
- **Message runs (`messageRuns.ts`):** Tracks contiguous cached spans per channel and thread so
  scrolling, catch-up, retention drops (`retentionRuns.ts`), and Slack DM copy removal never invent
  gaps or serve expired messages.
- **Offline send queue (`unsentMessages.ts`, `queueKeeper.ts`):** Persisted with `fullfsync`. When
  offline or paused by repeated server errors (`sendPauses.ts`), messages queue locally and send in
  order when back online (or on "Retry all"); sign-out warns about unsent messages.
- **Drafts (`draftKeeper.ts`, `Drafts.ts`):** Kept in a file of their own beside the cache file, which
  may be thrown away, while a draft can be words only this computer has. Words leave that file only
  once they are safe in the send queue's file, or ended by the person. While the queue's file cannot
  be written, the drafts' file holds the queue too.
- **Schema migrations (`cacheMigrations.ts`):** Forward-only numbered layouts. Any cache query
  change should be verified against `pnpm --filter @zeke/desktop cache-benchmark`.

## Local Studio store (`apps/desktop/src/main/studio/store`)

- **Authoritative & isolated from `Cache`:** Each `(accountId, workspaceId)` scope has its own
  owner-only local SQLite database ([studioStoreFiles.ts](../../apps/desktop/src/main/studio/store/studioStoreFiles.ts),
  [studioDatabase.ts](../../apps/desktop/src/main/studio/store/studioDatabase.ts)). It is never
  registered with `Cache.forgetAccount` or cache clean-ups; sign-out retains local Studio data and
  only explicit account removal deletes it.
- **Only a workspace's own part of a connected app is in here**
  ([studioConnectionOps.ts](../../apps/desktop/src/main/studio/store/studioConnectionOps.ts)): its
  projects, choices per thread and 30 days of activity. The connection and its sign-in are the
  account's (see [02_auth-and-isolation.md](02_auth-and-isolation.md)), in a file of their own that,
  unlike this store, goes at sign-out. An app that hands out a new refresh token ends the old one, so
  that file must have the new one on the disk before anyone uses what came with it, and a sign-in is
  saved only over the generation it was read at.
- **An activity line without an end is a call that left,** so the next start says nobody knows what
  became of it. Never save one while the person is still being asked. Only the call writes its line,
  never what closes its question: that can come before the call's end or long after it, when the
  person has already cleared the line. A question Zeke quit on before its line was written gets one at
  the next start, so clearing, or disconnecting the app, notes which questions must stay without.
- **Activity keeps the tool's name and one of Zeke's own reasons for a failure, nothing else**
  ([connectionActivity.ts](../../apps/desktop/src/connectionActivity.ts)). What an agent sent, what
  the app answered and the links in it can each hold a secret, and no rule can tell which do.
- **Nothing opens a closed workspace's store to delete old activity:** it goes as that workspace
  opens, and each hour in one that is open.
- **Scope-owned private library:** Library files, originals, versions, and search entries belong to
  the scope rather than individual chats ([studioLibraryOps.ts](../../apps/desktop/src/main/studio/store/studioLibraryOps.ts)).
  Deleting a chat removes transient chat history and clears the source link while preserving library
  files; explicit file deletion is a separate action that leaves chats intact.
- **One uncompressed copy, silent checkpoints for the rest:** `library/<fileId>/versions/` keeps
  only the latest committed copy (`current/` is republished and verified from it). Every committed
  state of a Studio document or small text file is also a brotli checkpoint in
  `library_file_checkpoints` (`node:zlib`, never `git`), deduplicated by SHA-256 and pruned by count
  and bytes ([studioLibraryCheckpoints.ts](../../apps/desktop/src/main/studio/studioLibraryCheckpoints.ts)).
  The revision number and `latest_version_id` stay the optimistic lock behind `version_conflict`,
  but the window never shows them; agents bring earlier states back with `document_history_*`,
  through the same serialized, non-clobbering restore a version uses, which saves `Before restore`
  first. A run's patches of a doc that follow one another keep one checkpoint, the last, or they would
  push out the person's own; so nothing may hold on to a checkpoint's id. A restore, or a
  point with somebody else's save after it, is never replaced that way. Reading or exporting an older
  revision number answers not found once a newer save exists.
- **No person is ever shown or given a Zeke file's own JSON:** every kind downloads in the formats
  people know, the same words and order in every menu
  ([downloadFormats.ts](../../apps/desktop/src/downloadFormats.ts)). Main refuses to open, reveal or
  copy a native file, to download one as `json`, and to preview one it cannot read as its source. Only
  an agent's export tool offers `json` and `svg`. A doc's writers
  ([docFile.ts](../../apps/desktop/src/main/docFiles/docFile.ts)) are the same in Studio and in
  Spaces, never write its comments, and say which pictures they had to leave out.
- **A Markdown file is shown as a doc and never written from one:** the preview pane, Edit, Publish
  to a Space and dropping one there all make a doc from the same bytes
  ([markdownDoc.ts](../../packages/doc-format/src/markdownDoc.ts)), so what a person reads is what
  they get. Both actions name the content that was shown by its hash, and Main refuses any other,
  since the agent may save at any moment. It goes one way. A doc cannot hold all of Markdown (deep
  headings, pictures, links to local files), so writing one back would lose words nobody deleted.
- **The id of a doc made by Edit comes from the file and its content**
  ([studioEditMarkdown.ts](../../apps/desktop/src/main/studio/studioEditMarkdown.ts)): it is what ties
  the two together, so nothing else may make that id.
- **Which doc a thread works on in place of a file is kept in `edited_files`, never only in what its
  agent was told once:** a new session or another agent knows nothing of that.
- **What an agent writes for people is a doc; what belongs to code is a file:** that rule
  (`studioDocWritingRule` in
  [studioDocumentContracts.ts](../../packages/shared/src/studioDocumentContracts.ts)) has to say the
  same in the instructions and in the tools' descriptions, as a resumed session hears only the latter.
- **A private doc's saves are merged, not locked:** an editor's save (`merge_body`) says what it
  holds as Yjs state, and `changeDoc`
  ([studioDocumentOps.ts](../../apps/desktop/src/main/studio/studioDocumentOps.ts)) merges it into
  what the file holds by then, so no base version is stale. Everything that writes a doc goes
  through it. Plain Yjs would drop what one side writes in a block the other deletes or turns into
  another kind, and can leave a doc the schema refuses;
  [docMerge.ts](../../packages/doc-format/src/docMerge.ts) puts those words back in a paragraph of
  their own and repairs the rest, and every merge of a private doc must use it. Main and an open
  editor often find the same damage at the same time, so a repair must come out the same wherever
  it is made: its Yjs client id is a hash of the very items it wrote
  ([docMergeClients.ts](../../packages/doc-format/src/docMergeClients.ts)). Never hash a description
  of them instead: Yjs takes an id it knows for an item it has, so one detail left out leaves two
  copies different for good, with nothing to tell. What a repair copied also says which characters it
  is a copy of, in the block's id or an attribute of the run
  ([docMergeRuns.ts](../../packages/doc-format/src/docMergeRuns.ts)), so the next merge can tell that
  the person has deleted them since, and an editor's undo can take back words where a repair wrote
  them again ([docMergeEditor.ts](../../packages/doc-format/src/docMergeEditor.ts)).
- **Restoring a doc is an edit, never the old bytes:** an open editor has seen those, and its next
  save would undo the restore. So it replaces all that was saved, block by block, and words not
  saved yet stay in theirs. It writes under client ids of its own, by which an editor knows to end
  its undo history: undoing would put back words the restore already did, or had taken away. A
  restore that only deletes therefore writes something too, which nobody sees. The old bytes are used
  only when both together are over the size limit, or the doc as it is does not read. They, like a
  file another app put in the doc's place, have nothing to merge with: an editor opens them afresh,
  and one with unsaved edits keeps what it had.
- **Agents change a private doc by block, in Markdown, not by revision:** a patch applies to the
  doc as it is now and is refused only when a block it changes, or the title, is not as that chat
  last saw it ([studioDocAgents.ts](../../apps/desktop/src/main/studio/studioDocAgents.ts)).
  Harnesses send several calls at once, so only a read and the agent's own writing count as seeing,
  never a refusal that shows the block, and a call goes by what the chat had seen when it arrived.
  Bringing back an earlier point takes the whole doc away and brings back what was deleted, so an
  agent must have seen all of it as it stands: which blocks there are and their order too, not only
  that those it finds are as it read them. A patch is applied at once in every
  permission mode, without asking, but never in a thread that may only read. Agents never get or send
  the doc's file: a raw state would bypass the block check and could name any picture. What Markdown cannot say reads as a line that moves or goes whole. The same call
  sent again in one run changes nothing while what it made is still there, since an agent whose
  answer never arrived tries again. So a run at work never forgets a call it saved, whatever other
  runs do, and the call is noted when SQLite has the version, as saving can still fail after that. A
  Space's doc is changed through the server instead (below).
- **A file dropped on a Space becomes a document in Main, and never leaves the computer itself:**
  only the finished document's seed is sent
  ([AddedFiles.ts](../../apps/desktop/src/main/addedFiles/AddedFiles.ts)). When the answer to a create
  is lost, its document is known by the Yjs client id of its seed in the room's state vector, never by
  its title: a server that writes a created seed afresh, under another id, would have files added
  twice.
- **The Word reader is the way back from the writer:**
  [readDocx.ts](../../apps/desktop/src/main/docFiles/readDocx.ts) knows quotes and lists by the exact
  indents the writer gives them, so change both together, or a doc downloaded from Zeke stops reading
  back the same.
- **Who will see something is never said from a list on screen,** which may be old: ask the server
  who is in the Space (`membersNow` in
  [onlyYouAcross.ts](../../apps/desktop/src/renderer/lib/onlyYouAcross.ts)), and give no number until
  it answers.
- **A private whiteboard's file is JSON, not Yjs state:** unlike a prose doc's, so a person can read
  it and a small edit is a small difference
  ([whiteboardFile.ts](../../packages/doc-format/src/whiteboardFile.ts)). It holds a Space board's
  entries by the same names, and what a newer app wrote stays as it is. A card's `frozen` field is
  the only place for content copied from a Space; publishing goes through `withoutFrozenCards`
  ([studioBoards.ts](../../packages/shared/src/studioBoards.ts); see
  [02_auth-and-isolation.md](02_auth-and-isolation.md)). A version saved elsewhere is merged
  into the open board item by item, so a whiteboard never shows a conflict banner
  ([studioBoardSession.ts](../../apps/desktop/src/renderer/lib/studioBoardSession.ts)). One in a
  newer app's format makes the open board read-only: this app never writes over it.
- **Agents change a private whiteboard by operations, not by revision:** `{ boardOps }`
  ([studioBoardOps.ts](../../packages/doc-format/src/studioBoardOps.ts)) applies to the board as it
  is now, and is refused only when an item it changes, or the title it renames, is not as that chat
  last saw it, so the person and several agents never turn each other's saves away. As with a doc,
  only a read and the agent's own writing count as seeing. Agents never get or send the file itself,
  so a card's target and `frozen` content stay out of their reach
  ([studioBoardAgents.ts](../../apps/desktop/src/main/studio/studioBoardAgents.ts)). A Space's board
  takes the same operations through its room on the server. What is refused there names items by id
  only: their words would reach an agent without the read that counts as seeing them.
- **Keep or Discard goes by field, not by checkpoint:** `board_run_changes` holds what each run
  did to each item as steps, before and after, and Discard walks them from last to first, field by
  field, only while the board holds what the step left
  ([studioBoardRunChanges.ts](../../packages/doc-format/src/studioBoardRunChanges.ts)). A value
  cannot say who wrote it, so every save of the board also tells the other runs' rows what became
  someone else's; the rows are written in the version's own transaction, never beside it. A row of
  a run still at work is never dropped for room: Stop all goes by it. Bringing back a version or an
  edit in another app only counts by the values it leaves. Asking for more in the same chat after a
  run ended keeps what it changed; a message that was already queued says nothing about it, so both
  stay to settle.
- **What an agent changed in a private doc is kept beside it, never in it:** `doc_run_changes`
  ([studioDocRunOps.ts](../../apps/desktop/src/main/studio/store/studioDocRunOps.ts)) holds each
  run's calls as the blocks before and after, written in the version's own transaction; checkpoints
  can't stand in, as a run keeps only its latest. A version saved without saying what it means for
  these rows forgets them, since Undo could otherwise put in twice what is back already. So a new way
  to save a doc goes through `changeDoc`. Runs can be undone in any order, and an Undo makes some
  blocks anew, so it has to write their new ids into what is kept of the other runs.
- **`doc_call_traces` holds ids and hashes of every agent's call and no words,** so it may outlive a
  deleted thread.
- **The marks of an agent's changes are ProseMirror decorations**
  ([changeMarks.ts](../../packages/doc-editor/src/changeMarks.ts)), so copying, publishing and
  downloading never see them. They are found by the Yjs id of a block's element, since a change that
  comes in through Yjs replaces the whole body in the editor.
- **Publishing a doc sends the version on the screen or none:** an agent may save another while the
  dialog is open, so the request names the version's hash, as it does for a Markdown file.
- **A question from the whiteboard is an ordinary run:** its message keeps the person's words and,
  apart from them, which board and items they asked about; main writes the rest of the prompt when
  the run begins, from the board as it is then
  ([studioBoardAsks.ts](../../apps/desktop/src/main/studio/studioBoardAsks.ts)). The run counts as at
  work on that board from the moment it is asked, by a `board_run_changes` row of no changes, and
  Stop all stops the runs with such a row and no others. A chat still has one run at a time, so a
  second agent at once gets a chat of its own.
- **Closing waits for the open editors:** a Studio editor's last edits are only in its window, so
  main has every window save before it closes, and before a quit checkpoints the store
  ([studioEditorSaves.ts](../../apps/desktop/src/main/studio/studioEditorSaves.ts)). An editor that
  goes away hands its last save to `waitForClosingSave`, or nothing waits for it
  ([studioWorkspaceSwitch.ts](../../apps/desktop/src/renderer/lib/studioWorkspaceSwitch.ts)). A
  Space sheet's cell still being typed in comes the same way, so a quit saves the open doc again
  once the windows have answered.
- **Undo turn never touches the person's repository:** a Git-backed turn's starting and closing
  trees go into a private bare store at `<scopeDir>/snapshots/<chatId>/`, with `GIT_DIR`,
  `GIT_WORK_TREE`, and `GIT_INDEX_FILE` all Studio's own and global and system Git config not read,
  so their filters, hooks, and line-ending settings never touch it. The person's own ignore list
  (`core.excludesFile`) is the one thing copied in, or an `.env` ignored by it alone would be
  captured and undone. Undo is `read-tree --reset -u`
  from an index of what is there now, so ignored files and `.git` stay
  ([studioTurnSnapshots.ts](../../apps/desktop/src/main/studio/studioTurnSnapshots.ts)). The
  closing snapshot is registered before the run's scheduler slot frees, so the thread's next turn
  and any list or undo wait for it.
- **No silent wipes & safe crash recovery:** Corrupt, foreign, or future-version databases are
  refused non-destructively via typed recovery errors naming the intact file path
  ([studioDatabase.ts](../../apps/desktop/src/main/studio/store/studioDatabase.ts)). First scope
  open reconciles unfinished runs, partial streamed text, unsettled approvals, and active sessions
  without replaying side effects ([studioReconcile.ts](../../apps/desktop/src/main/studio/store/studioReconcile.ts)).
- **File recovery never holds up the window:** checking a scope's library for what a crash left takes
  seconds, so it runs beside everything else and work on that scope waits for it, or it would use half
  repaired files. The trap: `withActiveScope` waits and `readActiveScope` does not, so take the second
  only for what touches no file, writes nothing to the scope and starts no work
  ([studioRecoveryGate.ts](../../apps/desktop/src/main/studio/studioRecoveryGate.ts)).

- **A reply is held back in the window, never on its way there:** the store and the window's state get
  text as the agent writes it, so a crash loses nothing and every harness behaves alike. Only what is
  drawn waits for a finished block (`useStudioReplyPace`). A new place that draws a reply while it is
  written needs the same.
- **Linked folders are the person's, not Studio's:** a project can link folders and Git checkouts
  ([studioCodebaseOps.ts](../../apps/desktop/src/main/studio/store/studioCodebaseOps.ts)). A thread
  working in one runs with that folder as its working directory, but its chat folder stays the
  managed one: attachments stage there, and file capture and every clean-up only ever read or trash
  managed paths. So a linked folder never enters the library, but for a picture its agent shows in a
  question ([studioNamedPictures.ts](../../apps/desktop/src/main/studio/studioNamedPictures.ts)), and
  unlinking it or removing an account never touches it. Paths are canonicalized and checked again
  right before each run, and a folder inside, or holding, Studio's own storage is refused
  ([studioCodebases.ts](../../apps/desktop/src/main/studio/studioCodebases.ts)). A repository an agent
  clones into the chat folder is treated the same: capture skips any repository below `work/` that
  has a remote (one the agent started with `git init` is its own work and is captured), so deleting
  the thread leaves no library copy of it and the delete dialog says so
  ([studioWorkScan.ts](../../apps/desktop/src/main/studio/studioWorkScan.ts)).
- **Every new thread in a Git checkout gets its own worktree,** and the store refuses `main` for a
  thread that isn't in it already. Threads from before this keep `execution_mode = 'main'`, and a
  saved `default_mode` of `'main'` is read as `worktree`, so neither value may be dropped from the
  schema. Once its worktree is saved, a thread can't be pointed at another repo or project, which
  would leave the work there behind. Unlinking or moving the repo, and archiving the project, do take
  the thread out of its worktree; the folder and branch stay on disk.
- **A thread's worktree lives in Studio's storage, not beside the checkout,** at
  `<scopeDir>/worktrees/<chatId>/` on a new `feat/<slug>` branch
  ([studioWorktrees.ts](../../apps/desktop/src/main/studio/studioWorktrees.ts)). It starts from the
  remote's latest default branch, or from the best local copy when that can't be fetched in time
  ([studioWorktreeBase.ts](../../apps/desktop/src/main/studio/studioWorktreeBase.ts)). The folder is
  checked against the trusted root and Git common dir before the fetch, since its config decides which
  server that reaches, and how. Count a thread's commits against every remote branch, never
  against one it may not have started from. Zeke uses or removes a folder
  there only after `git worktree list` proves it is this thread's worktree of the thread's own
  repository; a saved worktree that went missing fails the run rather than falling back to the main
  checkout. A setup command runs only once its exact text was approved, and a worktree is saved on the
  thread only after setup finished, so a failed setup runs again next time. Settling never touches a
  worktree; deleting removes it only when the person chooses to. Removing an account leaves Git a
  stale worktree entry that `git worktree prune` clears.
- **New worktrees get copies of private files such as `.env`, never links**
  ([studioPrivateFiles.ts](../../apps/desktop/src/main/studio/studioPrivateFiles.ts)): the main
  folder's `.worktreeinclude` decides which, else the person's choice for the repo, else the
  `copyPrivateFiles` setting, which covers env files only. `.worktreeinclude` arrives with commits,
  so a file it adds waits until the person allows it. No agent tool may change the setting or a
  repo's choice, and file names never reach logs or analytics.
- **Git's ignore rules don't keep those copies out of a thread's work**
  ([studioPrivatePaths.ts](../../apps/desktop/src/main/studio/studioPrivatePaths.ts)): an agent can
  rewrite `.gitignore` or move a file at any time. So each copy's path and Git blob ID are saved in
  `chat_private_files` before the first copy is made, never in the worktree or `.git`, and everything
  Zeke does with a worktree (Changes, commit, push, a PR, turn snapshots and undo) must go by them.
  This can't stop an agent that commits and pushes by itself, or one that copies a secret into another
  file or renames an edited copy.

### Threads inside threads

- **A sub-thread is an ordinary chat with a parent**
  ([studioThreadOps.ts](../../apps/desktop/src/main/studio/store/studioThreadOps.ts)), at any depth,
  so nothing may recurse over a tree in JavaScript. Deleting or settling a thread never takes the work
  inside it along: sub-threads of a deleted one become top-level. Only a move does.
- **An agent starts a main thread only in the person's own words for it**
  ([studioStartThread.ts](../../apps/desktop/src/main/studio/studioStartThread.ts)), since neither
  the Stop nor the limits of its tree reach one. It counts among the separate threads that keep each
  other going from the moment it is made, or a tree at its limit could go on in new ones.
- **Only the person moves a thread under another one, or out of it**
  ([studioMoveThread.ts](../../apps/desktop/src/main/studio/studioMoveThread.ts)). If anything in it
  may do more than any thread it would be inside, the move is refused, not narrowed: that would take
  access away unsaid. Anything new that goes by a thread's place must be right after a move as well;
  [StudioThreadsRandom.test.ts](../../apps/desktop/test/StudioThreadsRandom.test.ts) moves threads
  in every state.
- **A sub-thread keeps the commit it was started for in its brief**
  ([studioThreadStart.ts](../../apps/desktop/src/main/studio/studioThreadStart.ts)), since its
  worktree is made at its first run, maybe with the parent gone.
- **Only the person links a repo to a project**
  ([studioRepositories.ts](../../apps/desktop/src/main/studio/studioRepositories.ts)): an agent picks
  among those linked, hears only the names of others, and asks "Which repo is this for?" when it
  can't tell. That question's words are Zeke's, and linking a repo starts nothing by itself: the
  answer goes to the agent, so a thread is never started twice.
- **One rule says when a thread's work is over**
  ([studioThreadProgress.ts](../../packages/shared/src/studioThreadProgress.ts)), for the store's
  counts, the window's rows, "done" and reports alike: never work it out from a run's status
  elsewhere. An interrupted thread, also one its account's limit cut off, is not over. Which run
  says so is one rule too (`tellingRunOf`), or a row asks for the person and the open thread doesn't.
- **Nobody decides to send a report**
  ([studioReportOps.ts](../../apps/desktop/src/main/studio/store/studioReportOps.ts)): whatever may
  end a thread's work saves the ones that are due in its own transaction, and a run is reported once.
  So a new way to end, remove or refuse work must look for due reports too, or a parent waits forever.
  Work can be over without a run, too: a message is taken back or refused, or the thread is put away.
  An agent that was told a thread inside its own is at work hears of any such end once
  (`noteAwaitedInTx`), so whatever gives an agent a thread's status, a tool's answer too, must say whom
  it tells (`describeThreads`).
- **Stop closes a whole tree in one transaction before it ends any run**
  ([studioStopOps.ts](../../apps/desktop/src/main/studio/store/studioStopOps.ts)). From then on its
  runs start no thread and send nothing, so nothing slips past while they end; a new kind of waiting
  must be closed there as well. Only Stop itself cancels what waits for a thread: what comes while its
  runs still end is new work, often from the agent that stopped it.
- **Who stopped a thread, and when, decides what it may take up again**
  ([studioMailFormat.ts](../../apps/desktop/src/main/studio/studioMailFormat.ts)): what an agent
  stopped, that agent may ask for again; what the person stopped, only with words of theirs from after
  the Stop. So a quote is saved with the time it was said, and a run being stopped has its
  `finished_at` from the moment of the Stop.

### Messages and questions between threads

- **Messages are delivered at most once**
  ([studioThreadMessageOps.ts](../../apps/desktop/src/main/studio/store/studioThreadMessageOps.ts)):
  once an agent may have read one it is never sent again, even if the app can't tell that it arrived.
  A harness adapter must therefore call `emitPromptHandedOver` right before its prompt leaves: a run
  that ends without it puts its messages back to be sent again.
- **A message from another thread is never the person's words**
  ([studioMailbox.ts](../../apps/desktop/src/main/studio/studioMailbox.ts)): a run started only to
  read messages has origin `delegation` and an empty user message. A missing sender does not mean the
  person wrote one, so ask `isThreadMessageFromPerson`. Mail never restarts interrupted work by itself.
- **Words go up to more access only as a question or a report,** to the direct parent
  ([studioThreadTalkOps.ts](../../apps/desktop/src/main/studio/store/studioThreadTalkOps.ts)): it asked
  for that work. Any other message never reaches a thread that may do more than its sender, and the
  run that takes it decides, since access can be raised while it waits.
- **A quote of the person proves their words, not their permission**
  ([studioPersonsWords.ts](../../apps/desktop/src/main/studio/studioPersonsWords.ts)): the thread that
  gets it may do what they ask within its own access, but they never count as an approval. An agent
  chooses which words to quote, so the message they are from goes with them: "Do not…" may stand
  right before. Text Zeke puts in the message box counts as theirs, so it must mark anyone else's
  words with `>`.
- **Only the person's own word lets threads that keep each other going start again**
  ([limits](../../packages/shared/src/studioThreadTalks.ts)): nothing else ends such a loop, so a run
  nobody typed must have origin `delegation` to be counted, and deleting or moving a thread keeps the
  count. The person speaks to a thread and what is under it, so a tree's Stop holds until they write
  in that thread or one above it; between separate threads, only in that very one. Stop goes along
  with a thread that is moved, and with one moved or started under a stopped one. A thread the person
  stopped keeps by the same rule: reports from inside it wait there for them.
- **A message that waits for "Keep going?" keeps its sender open**, or that would report "finished"
  with its last words undelivered. So whatever ends that wait must look for the sender's report,
  which may be in another tree (`tellSenders` in `studioMailbox.ts`).
- **Mail wakes an Antigravity thread only while the person is there** (`mayWake` in
  [studioWakeRules.ts](../../apps/desktop/src/main/studio/studioWakeRules.ts)): Google's terms rule
  out unattended runs on a personal login, so it needs a message from them in the thread's tree, or
  in the one it was started or moved from, since the app started, which is kept in memory only.
- **Asking never waits** ([studioQuestions.ts](../../apps/desktop/src/main/studio/studioQuestions.ts)):
  the question is saved and the answer starts the thread's next run, so a question holds no run slot
  and survives a restart. Main checks an answer against the layout it saved, never against what the
  window drew, and an answer is data: it widens no permission. An answer closes a question for good
  only once the run that got it has ended: one that never reached its agent opens it again, so the
  library versions its pictures show are kept until then.
- **A question with no receiving thread is for the person,** and no agent can answer it. One that shows
  pictures always is: another agent gets a question in words only, so it would choose between things it
  can't see. An open question never waits on a thread that will not answer: it becomes the person's.
- **Whoever may have opened or closed a question calls the feed**
  ([studioQuestionFeed.ts](../../apps/desktop/src/main/studio/studioQuestionFeed.ts)): most questions
  move or close inside the transaction that ends a run, so it compares the store with what the window
  was last sent, rather than have each place report its own.
- **One change to the mailbox reaches the rows of other threads,** so nothing keeps a list of whose:
  triggers of the store's own connection note every thread whose mail changed
  ([studioThreadMailOps.ts](../../apps/desktop/src/main/studio/store/studioThreadMailOps.ts)), and
  the next scope patch, whatever it is about, carries their rows. A change that no scope patch
  follows must go through `mailbox.saved` or call `emitChangedThreadMail`.

### What agents may read of other threads, and who may review

- **Agents read other threads only through the caller's own scope**
  ([studioThreadReading.ts](../../apps/desktop/src/main/studio/studioThreadReading.ts)): an ID or
  link that isn't in it answers exactly as one that never existed, and what was said there goes only
  into fields beside a `from` that main sets, never into a sentence of ours. An approval's title and
  summary, and a step's title, hold the command or path itself, secrets included, so other threads
  get words made from their kind instead.
- **A thread or project named with `@` is a link inside the message's own text**
  ([studioMentions.ts](../../packages/shared/src/studioMentions.ts)), so drafts, queued messages and
  retries carry it with no code of their own. The ID in it is a claim and the name beside it is old:
  main looks the ID up when the run begins
  ([studioMentionNote.ts](../../apps/desktop/src/main/studio/studioMentionNote.ts)), and whatever shows
  or searches the text as words must take the link out (`withPlainStudioMentions`). Naming a thread is
  no permission to write to it: an agent may have written its title, so the quote check never counts
  a title as the person's wording.
  Spaces, their docs, channels, direct messages and people are named the same way.
- **A quoted passage is `> ` lines in the draft**
  ([studioQuoteParts.ts](../../apps/desktop/src/renderer/lib/studioQuoteParts.ts)), for the same
  reason, so lines a person types that way become a quote too once the draft is read again. A passage
  is read from the reply as drawn: words of the app's own inside `[data-studio-copied]` must carry
  `data-not-copied`, or they are quoted as the agent's.
- **Agents read channels, direct messages, Spaces and Personal only as the person can at that moment**
  ([studioWorkspaceReading.ts](../../apps/desktop/src/main/studio/studioWorkspaceReading.ts)): each
  call asks the server again, never the message cache, and the server alone is not enough, since it
  also lets a member read public channels they have not joined. So the tools check membership first,
  and answer alike for anything the person is not in. Of docs outside a Space only the person's own
  are read, never one that someone shared with them.
- **A direct message opens only where the person tags it themselves**
  ([studioDmGrants.ts](../../apps/desktop/src/main/studio/studioDmGrants.ts)): in that one thread, in
  words they wrote, and in no permission mode otherwise. A thread another agent started, or one that
  may only read, opens none, or an agent could pass the opening on. Nor does a turn another thread's
  message woke; one woken by nothing but the person's own answer keeps what they opened. That is
  settled when the turn takes its messages, as the store forgets ones passed on or cancelled later.
  A message that waits its turn opens nothing until its own turn, or cancelling it would come too late.
  Tagging a person opens nothing.
- **An agent sends to channels and direct messages as the person, under rules main keeps in every
  permission mode** ([studioWorkspaceSending.ts](../../apps/desktop/src/main/studio/studioWorkspaceSending.ts)):
  only a turn that could be given a direct message can send, and only where the person is, asked of
  the server again when they press Send. Without Full access they send, change or decline each one.
  With it they are still asked when another company reads it, when it notifies everyone, when the
  thread holds something private from elsewhere, and until they agreed that it sends: main keeps that
  itself, because a thread may have Full access from before they did. Slack says that a company
  joined a channel but not which, so a press on Send also asks again when that last changed, and
  sends nothing while who shares the channel can't be read. Something private is a fact about
  the thread, not the run: what it read in a private channel, a direct message or Personal is saved before the
  agent is told a word, and passes on with every message between threads and every read of one (a
  trigger on `thread_messages`), or an agent could send through another. So a new way for one thread
  to learn from another must pass it on too.
- **A message is written down before it leaves**, with the id the server knows it by, so a call or a
  press tried again never sends it twice. A try that got no answer is called sent or not sent only
  once the server was asked for that very id, never from a page of messages or a later refusal; while
  nobody can say, it stays open. One that waits for the person is a question of its thread
  with the same id, so whatever closes questions closes it, and only Send and Decline settle it. Its
  text never counts as the person's own words, though they let it go out in their name. The agent's
  call must not wait for the scope's lock: deleting its thread holds that lock until the call is over.
- **A passage of a reply that a person sends is their own message**
  ([studioPassageSending.ts](../../apps/desktop/src/main/studio/studioPassageSending.ts)), so none of
  the rules for what an agent sends apply. No turn waits for it, so it is not written down before it
  leaves: the window keeps its id until the outcome is known, and a restart forgets it.
- **Main keeps the rules for an agent's edit of a doc, in every permission mode**
  ([studioSpaceEditing.ts](../../apps/desktop/src/main/studio/studioSpaceEditing.ts)). Consent to
  edit with Full access is apart from the one for sending, or a thread that had Full access before
  would skip it; the one for Personal is apart from the one for Spaces for the same reason. A tagged
  item opens the Space it was in as its turn began, but one in Personal opens only itself: nobody put
  the rest there for others to work on. Each edit names the place it is meant for, so moving a doc
  never widens what an agent may change.
- **The search over threads is a disposable file of its own**, `<database>.search.sqlite`
  ([studioThreadSearchIndex.ts](../../apps/desktop/src/main/studio/store/studioThreadSearchIndex.ts)):
  the database only logs what changed, so a damaged or missing index never stops anyone from opening
  Studio or sending a message. SQL triggers write that log, so a migration that rebuilds `chats` or
  `messages` must make them again
  ([studioMigrations.ts](../../apps/desktop/src/main/studio/store/studioMigrations.ts)). Deleting a
  row leaves its words in an FTS5 file, so after deletions the index is merged without them, over
  blanked pages, and its log emptied: neither step alone is enough.
- **An approved setup command is approved words, not approved scripts**
  ([studioThreadStart.ts](../../apps/desktop/src/main/studio/studioThreadStart.ts)): what it runs
  comes with the commit, and an agent that must ask could commit its own and start a sub-thread. So
  unless the run that started it had Full access, Zeke runs it for a sub-thread only in a worktree it
  made just now, from a default branch fetched right then or the parent's own such start
  (`chat_clean_starts`). A branch on this computer proves nothing, as an agent may have committed
  there or moved it, and neither does a worktree that a failed setup left behind.
  Otherwise the sub-thread's agent is told the command and runs it within its own access. `git worktree add` runs hooks too, also committed ones
  (`core.hooksPath`), so they are off for a sub-thread below Full access.
- **An agent that can't be kept to reading may not review**
  ([readOnlyAgents.ts](../../apps/desktop/src/studio/readOnlyAgents.ts)): none asks about its own allow
  rules, or about the hooks, plugins and MCP servers in the folder, which the builder can write. An
  agent or version is listed only once its real CLI held against them, since a new minor version can
  load things in a new way that no old switch stops, as OpenCode's did.
- **A sub-thread on another harness than any thread above it, or in another repo, runs without its own
  harness's setup below Full access** (`withoutOwnSetup`), or that one could do through it what it must
  ask for itself. Each run asks anew, since the person can switch or move any of them, and for a main
  thread the agent that started it counts as above it. It goes without the person's setup too, as a
  reviewer does: a plugin or MCP server acts by merely starting. Only sign-ins, models and providers
  stay, so an agent whose CLI has no switch for the rest is shown a config folder made for the run
  ([opencodeOwnSetup.ts](../../apps/desktop/src/runner/adapters/opencodeOwnSetup.ts)).

### What a run may write

- **Agents' file edits stay out of read-only roots where Studio is consulted:** a run may write its
  working folder and, for a worktree, the repository's Git common dir (so commits work). Direct file
  edits to a worktree thread's main checkout (and, below Full access, the project's other linked
  folders) are refused whenever the agent asks Studio or hits Claude's `PreToolUse` read-only hook.
  Three cases decide without asking Studio: shell commands in Full access or approved by an agent's
  Auto, direct edits approved by Codex's own `auto_review` reviewer in Auto, and `agy` 1.6.4's
  unprompted file edits. Outside-folder edits below Full access ask the person instead of being
  refused. In Full access, shell commands and edits can reach the rest of the computer, including
  Studio's own folders, and daily verified Studio database backups (`studioBackups.ts`)
  cover the accidental-loss risk for threads (library files, thread folders, and worktrees are not
  backed up). A native session is resumed only in the folder it was bound in
  (`provider_sessions.work_dir`).
- **Zeke's app data is closed to agents in every mode** (`userData`: the message cache, drafts,
  sign-ins, Studio's store), or a saved file would give away the direct messages the tools refuse.
  It holds only where a harness asks Zeke first;
  [privateFolders.ts](../../apps/desktop/src/studio/privateFolders.ts) says how far that is for each.
  A shell command that doesn't name the folder gets through, and Codex reads files without asking, so
  this stops an agent that goes looking, not one set on getting in.
- **Git's own folder asks below Full access:** Git runs hooks and settings from it by itself, so the
  shared write policy never lets an edit there through unasked, whatever the folder is called
  ([gitFolders.ts](../../apps/desktop/src/studio/gitFolders.ts)). In Allow edits and Auto, Codex
  asks only about what its sandbox blocks, so a worktree's shared Git folder is not writable
  there; a nested repository's `.git` still is. Hooks kept in ordinary files (`core.hooksPath`) count
  as ordinary files everywhere.

## Studio runner, harnesses, and local Git/PR loop

- **Epoch-fenced utility process (`RunnerSupervisor.ts`, `apps/desktop/src/runner/index.ts`):**
  Main supervises one long-lived Electron `utilityProcess` (`out/main/runner.js`) over a versioned
  handshake (`Hello` → `Initialize(epoch, limits)` → `Ready`). Every spawn or unexpected exit
  advances `epoch` synchronously so stale messages and exits are ignored. Main emits cumulative
  `Ack(seq)` only after the SQLite commit succeeds, tracks child process-group IDs per
  `(epoch, runId)` to reap survivors on crash/shutdown/sleep-stall, and `runner.js` runs an
  `.unref()`'d parent-PID liveness watchdog (`ZEKE_MAIN_PID`) because Electron `utilityProcess`
  uses Mojo `parentPort` rather than Node IPC `"disconnect"`.
- **Threads running at once (`maxRunningThreads`,
  [studioScheduler.ts](../../apps/desktop/src/main/studio/studioScheduler.ts)):** one count covers the
  threads of all workspaces, because they share one computer, so only the open workspace's number
  applies. A run waiting for an approval holds no slot, or threads the person has not answered would
  block the rest.
- **An AI account out of usage holds the runs agents started, never the person's**
  ([studioLimitHolds.ts](../../apps/desktop/src/main/studio/studioLimitHolds.ts)): work it cut off is
  the only work Studio takes up again by itself, since it ended at a known point, and it never moves to
  another provider, which the person did not choose.
- **Paused work is read from a thread's saved runs each time** (`pausedRunOf`) and kept nowhere else,
  and it, not a later message that failed, says how the thread is doing: the thread above would hear of
  a failure that is none. Whatever ends the wait for good must save a run that says so, or other agents
  go on counting on it.
- **A queued run is in `held_runs` only while a limit holds it,** not while it waits for a slot after:
  the threads around it, the quit and the next start all go by that.
- **Whatever lets the person's Stop reach more threads must take what agents queued there out of the
  queue** (`dropWakesKeptByStop` in
  [studioMailbox.ts](../../apps/desktop/src/main/studio/studioMailbox.ts)), or a thread that waits for
  a limit says for hours that it goes on, and then does not.
- **An adapter reports a `limit` only for what waiting ends**
  ([agentLimits.ts](../../apps/desktop/src/runner/adapters/agentLimits.ts)), never for missing credit,
  a lost sign-in or an overload, though some agents give those the same error code.
- **Only the agent can end the command it runs:** some, OpenCode among them, start it in a process
  group of its own, which outlives theirs. So an adapter asks for the turn to end, and waits for the
  answer, before it ends the agent's process.
- **Self-describing harnesses & sticky permissions (`HarnessAdapter.ts`, `studioState.ts`):**
  Five local harnesses plug into the same `HarnessAdapter` registry (`claude-code`, `codex`,
  `antigravity`, `opencode` 1.x & 2.x, and `pi`), sharing `credentialLock.ts`. Each CLI
  does its own sign-in and keeps the login. Studio may start that sign-in after a click, but Zeke
  never stores provider credentials or opens a CLI's own login files, and asks each CLI for its
  status through its vendor's interface. A harness inherits only its own
  vendor's auth variables ([providerEnv.ts](../../apps/desktop/src/runner/providerEnv.ts)). Zeke
  itself sends a chat's words only to the provider the person runs it on, titles included. An agent
  may still read the person's other Studio threads in that workspace, whatever provider either runs
  on, and so give them to its own; that is on purpose. Four permission tiers
  (`supervised`, `allow_edits`, `auto`, `full_access`) clamp to what each harness offers
  (`auto` is the agent's own review of its actions) and never widen across cross-provider
  handoffs or resume fallbacks (`capPermissionMode`). Selecting `full_access` in the composer
  applies only to that thread (never overwriting the global default in Settings › Studio);
  per-harness sandbox and escape rules live in the adapters
  ([claudePermissionMediator.ts](../../apps/desktop/src/runner/adapters/claudePermissionMediator.ts),
  [codexProtocol.ts](../../apps/desktop/src/runner/adapters/codexProtocol.ts),
  [antigravityPermissions.ts](../../apps/desktop/src/runner/adapters/antigravityPermissions.ts)).
- **Claude Code runs in its own modes, with the person's own settings, rules, hooks and MCP servers**
  ([claudePermissionMediator.ts](../../apps/desktop/src/runner/adapters/claudePermissionMediator.ts)),
  as it does in a terminal, so most calls never reach `canUseTool`: what must hold in every mode has to
  be a hook. Settings can turn a mode off. Claude Code then runs in a narrower one and only its first
  message says so, so Zeke goes by that message, not by the mode it asked for.
- **Zeke asks for no permission of its own in Full access:** people come back to it expecting
  finished work, so a permission goes ahead unasked (`inFullAccess` in
  [adapterUtils.ts](../../apps/desktop/src/runner/adapters/adapterUtils.ts)). Only an agent's own
  questions, the three kinds of message above that it may not send by itself, Codex's managed network rules (which an organization may set), and what the person's own
  Claude Code settings ask about still reach the person. Direct file edits to a worktree's read-only
  main checkout are still refused when the agent asks Zeke first or triggers Claude's read-only hook.
- **Signing in from Studio (`providerSetupStep.ts`, `codexSignIn.ts`, `claudeSignIn.ts`):** the unmodified CLI runs its
  own sign-in and Studio believes only a fresh check of it. When the CLI leaves opening its page to
  Studio, main opens it and only if `validateSignInUrl` knows the host. That address holds the
  sign-in's one-time state, so it never reaches the window or a log. Claude Code's page
  comes back to this Mac by itself only when it is the one Claude asks a browser to open, so a stand-in
  `BROWSER` notes that one; the page Claude prints ends in a code, which Studio passes to Claude's
  input and keeps nowhere. A CLI that did not answer also reads as signed out, so a sign-out goes by
  the CLI's own answer, never by the status Studio shows. Signing out is for the whole
  Mac, so main first ends that provider's runs in every workspace.
- **Updating the CLIs (`studioCliUpdates.ts`):** looked up only when the person asks. A CLI updates
  itself only when its own installer put it there, since running it over Homebrew's or npm's copy
  would leave two; those get that package manager's command to copy, and an unrecognised install gets
  nothing. The newest version comes from where that very install updates from: Homebrew is often
  behind the vendor. OpenCode 2 changes OpenCode 1's saved chats, so no update crosses between them.
- **Antigravity setup and terms (`antigravitySetup.ts`):** Studio installs and signs in to `agy`
  itself, only after a click: Google's own installer, then ACP `authenticate`, so `agy` keeps the
  login. [Google's terms](https://antigravity.google/terms) allow the unmodified program through
  interfaces such as ACP, and forbid using its tokens elsewhere, so never read them, and do not add
  unattended or scheduled runs on a personal Google login.
- **Antigravity's Auto is offered per account,** so Zeke uses it only when the session lists it. `agy`
  then decides by itself, so whatever it still asks goes to the person, ordinary edits included.
- **Tools main answers:** an agent's document tools and Zeke tools
  ([StudioZekeTools.ts](../../packages/shared/src/StudioZekeTools.ts)) cross from the runner to main,
  which takes the caller from its own record of the run, never from the arguments. They pass in every
  permission mode, so a Zeke tool's handler
  ([studioZekeTools.ts](../../apps/desktop/src/main/studio/studioZekeTools.ts)) must enforce its own
  rules, and one that changes something must be safe to call twice. It never takes Studio's scope
  lock: closing a scope holds that while it waits for such calls to end. A harness may report a
  refused call as done, so its step goes by Zeke's answer
  ([zekeToolActivity.ts](../../apps/desktop/src/runner/zekeToolActivity.ts)).
- **A resumed Codex thread keeps one address for these tools** while Codex runs, because Codex reads
  it only when it loads the thread. Its sub-agents get that address too and can outlive the run that
  started them, so a call counts only when it names the turn at work
  ([codexRouting.ts](../../apps/desktop/src/runner/adapters/codexRouting.ts)).
- **Antigravity still asks about these tools outside Full access** when `agy` names one only as
  `mcp_<server>_<tool>`: that form can't show where the server's name ends.
- **Each Antigravity run registers its tool server under a name of its own** (`uniqueMcpServerName`),
  because `agy` caches a server's tools by name across sessions. Only this run's exact name counts as
  ours, so plain `studio_documents` or a name from an older transcript asks like any other server.
- **Ephemeral loopback MCP bridge (`studioDocumentMcpHttp.ts`):** Harnesses that take these tools
  over MCP connect to a Streamable HTTP server bound strictly to `127.0.0.1:0` with a fresh 256-bit
  Bearer token (`timingSafeEqual`), exact `Host` enforcement, browser `Origin` rejection, bounded
  request bodies, and no answers once the run ends or is cancelled.
- **Apps at a web address (`RemoteApps`,
  [connections/remote](../../apps/desktop/src/main/connections/remote)):** a tool call that may have
  run is never sent again, except for a tool sorted as read. So the MCP SDK gets no sign-in, which it
  would renew and send again with by itself, and every call has a transport of its own that cannot
  resume. Only what proves that nothing ran, such as a connection never made or a 401, may be reported
  as "nothing was done"; anything else is `outcome_unknown`. Requests go over `node:https` instead of
  `fetch`, which looks a name up a second time and could then reach an address nobody checked. The
  browser does its own lookup of the sign-in page, so there the check is only done beforehand.
  Renewed tokens are saved before anyone uses them, wait in memory while that fails, and are never
  replaced by the old ones: a crash before the save ends signed out, since servers
  treat a refresh token that comes back as stolen. These modules log nothing at all.
- **Tools of connected apps go through a server of their own (`zeke_gateway`,
  [connectionGateway.ts](../../apps/desktop/src/runner/connections/connectionGateway.ts)):** calls to
  `studio_documents` pass unasked because the answers are Zeke's, and an app's never are, so the two
  must not share a name, an address or a token. A call may wait for the person, so nothing in the
  runner may time it out.
- **Those tools reach each agent in its own way, for reasons its source can't show.** The gateway's
  name must be free among the person's own servers, or one of the two loses its tools, and only the
  running agent knows them all. Claude Code can say so only once it runs, so its prompt is held back
  until then
  ([claudeConnectionGateway.ts](../../apps/desktop/src/runner/adapters/claudeConnectionGateway.ts)).
  Codex lists a thread's tools only as it loads the thread, so one whose tools changed is forked for
  its next turn
  ([codexConnectionGateway.ts](../../apps/desktop/src/runner/adapters/codexConnectionGateway.ts)).
  Calls pass an agent's own prompts by where it says they go, never by the tool's name alone.
- **An app's tool is known by lookup, never by reading its name**
  ([connectionTools.ts](../../apps/desktop/src/main/connections/connectionTools.ts)): apps choose
  those names. Ours go by the connection and the tool alone, and always end in a mark of the two, so
  a name that an old thread knows never comes to mean another account. They are 45 characters at
  most, so that they fit providers' 64 with an agent's prefix.
- **Main decides each call to a connected app, never the agent or its runner**
  ([connectionCalls.ts](../../apps/desktop/src/main/connections/connectionCalls.ts)). Its questions
  are not shown to the runner, which could otherwise answer them. A yes covers only what it was given
  for, and ends with the sign-in it was given for (`signInId`), as the next one may be to another
  account. A thread that an agent started has no app and no wider mode than the thread it came
  from, or starting one would be a way around a no. So every save in Studio's store that moves a
  thread, narrows its mode or deletes one must call `onThreadLimitsChanged`, or a call checked just
  before it still leaves.
- **Full access does not cover connected apps until the person says so**, once per account and
  workspace: threads had Full access before apps could be connected, so what was agreed to then was
  only this computer. Turning Full access on must never set `fullAccessMayUseApps`, and
  neither may a general save of Studio's settings. Only `letFullAccessUseApps` does, both ways, as
  calls under way must hear of it: a yes lets go what waits, and taking it back stops what was
  checked but has not left.
- **Discover lists every app whose server takes the sign-in Zeke has
  ([connectionDirectory.ts](../../apps/desktop/src/connectionDirectory.ts)):** its OAuth metadata
  offers dynamic client registration and S256, and its maker doesn't let in only its own list of
  clients. Only the page of an app that somebody has tried says "checked by Zeke". Every connected
  app — listed, custom remote, or local `stdio` — classifies its tools dynamically from the MCP
  server's standard tool `annotations` (`connectionToolGroupOf` in
  [connectionRules.ts](../../packages/shared/src/connectionRules.ts)) with MCP spec safe defaults
  (`readOnlyHint` defaults to `false`, `destructiveHint` defaults to `true`, so unannotated tools
  land in `delete` and are never auto-classified as `read`). The classified group is included in
  each tool's fingerprint so an annotation flip triggers review. Nothing starts blocked by default
  (`delete` defaults to `ask`); `block` is strictly user-chosen and still wins over Full access.
- **Suggested apps come from the person's own words
  ([ConnectionSuggester.ts](../../apps/desktop/src/main/connections/suggestions/ConnectionSuggester.ts)):**
  only `listTypedTexts` and the package manifests of folders they attached are read, when Discover
  opens. The page says so under them, so another source needs other words there. The
  window gets a kind, a count and the project's id, never a package's name, a folder, a link or a
  message. Nothing goes to the network or a log, not even that it failed.
- **A call that may have left for an app is never repeated by Zeke, nor called failed.** The app may
  have done it, so without an answer its outcome is unknown. Agents repeat calls they lost patience
  with, and such a repeat must not become a second change.
- **In Antigravity and OpenCode that server has a new name each run, without a `_`**
  ([runGateway.ts](../../apps/desktop/src/runner/adapters/runGateway.ts)). Both write a tool as
  `<server>_<tool>`, and there a server of the person's called `zeke` could spell `zeke_gateway_…`.
  Nobody can spell a name they can't know, so here even Antigravity's flat form counts. The name must
  stay short: `zeke_gateway` with a random ending would take the longest tools past 64 characters.
  The cost is that OpenCode's tool list, and so its prompt cache, starts anew each run.
- **OpenCode 1 gets it over its API, not in `OPENCODE_CONFIG_CONTENT`,** since the commands it runs
  inherit that variable, token and all.
- **Pi can't use connected apps yet** (`canPiUseConnectedApps`): it finds tools with its own
  `tool_search`, and no real model has been seen to do so.
- **A sign-in that isn't finished is kept in memory only**
  ([connecting.ts](../../apps/desktop/src/main/connections/connecting.ts)), under an id nobody else
  knows, and written with its connection in one step once the app's tools are listed. So a cancel or a
  crash leaves nothing to clean up, and signing in again never touches the old sign-in before then.
- **Whoever cleans up after a connection must know which workspaces are open**
  ([studioConnectionPorts.ts](../../apps/desktop/src/main/connections/studioConnectionPorts.ts)):
  asking the Studio store about a closed one opens its database. A closed workspace drops what
  belongs to connections that are gone when it opens, but only if the account's file could really be
  read: an unreadable one looks empty, and would take every project and choice along.
- **A local MCP server starts only as exactly what the person said yes to**
  ([LocalServers.ts](../../apps/desktop/src/main/connections/local/LocalServers.ts)): a repository or
  an agent can change a script on this computer, so main and then the runner, right before the spawn,
  read the files again. A yes is worth something only for a command that can be read, so the rules
  ([localServerRules.ts](../../packages/shared/src/localServerRules.ts)) refuse any option they don't
  know: add one only when it can't load other code. What the yes can't cover is what the named files
  load in turn: modules, a package's own dependencies, a config file in the folder.
- **One process of a local server serves one connection in one project,** and never another project,
  since a server may keep what it saw. It outlives a run by some minutes, so that each message does
  not start a package anew. It is the one kind of process the runner keeps that no run or provider
  owns, so whatever takes a connection, its trust or its place away must end it through
  `LocalServers`.
- **The window only ever shows a local server, and never says what to run**
  ([localServerSettings.ts](../../apps/desktop/src/main/connections/local/localServerSettings.ts)):
  main keeps what it reviewed under an id, and a yes names that id. The files are read once more at
  the yes, so what changed while someone was reading comes back to be looked at again. A value goes
  to main once, with the yes, and no answer has a field that could bring one back.
- **In `connection_projects`, no row means every project and an empty list means none.** So a local
  server's projects are saved before its workspace is granted, or a failure in between would open it
  to all, and archiving a project takes it out of each list but never deletes a list that is empty
  then.
- **The first start of a local server can take longer than an agent waits for its tools.** The start
  goes on without the one who asked, and the agents are told once the list is there. The tools of
  that first start count as looked at when the person started it, since they said yes a moment ago
  and each tool asks; whatever comes later is blocked until they look.
- **A local server's tool may read differently in each project**, as when its description names the
  folder. Each version the person looked at counts, in the projects that offer exactly it, while the
  rule is one for the tool. A remote app has one version, so a changed tool ends the yes to the old.
- **Isolated IronCalc WASM worker (`studioSheetsEngine.ts`):** Both Studio workbooks and Space
  workbooks evaluate formulas in a stateless worker (`utilityProcess.fork` in Electron,
  `node:worker_threads` in Node) with a 15-second hard timeout that recycles wedged workers, a
  64-request pending cap, idle shutdown, and process-local digest verification so externally edited
  `.sheets.json` files always re-evaluate rather than trusting stale cached values.
- **Local Git and `gh` PR loop (`studioPullRequests.ts`):** Coding threads commit, push, open PRs,
  read checks/comments, and merge using only the user's own `git` and `gh` sign-ins — Zeke never
  reads, stores, or passes a GitHub token. Commit and push stay available even when `gh` is
  missing or signed out.

## macOS shell, updates, and releases

- **Title bar & window lifecycle:** One 40px title bar spans the window on every platform; on macOS
  it also holds the traffic lights (`windowFrame.ts` centres them in it, `src/titleBar.ts` tells the
  page). Its height and its left inset past the lights each live twice (`titleBarStripHeight` /
  `--title-bar-height`, `trafficLightsInset` / `--traffic-lights-inset`), and a test keeps them
  equal. Settings › General › Desktop controls login item and "keep
  running when closing the window" (`windowClosing.ts`).
- **Auto-updates (`src/main/updates`):** Checks `latest-mac.yml` at `/download` hourly (and on
  demand in Settings › Updates), refuses downgraded versions, redirected feeds, or withdrawn
  releases (`updateRules.ts`), and installs only when the user restarts.
- **Third-party notices:** the build writes the licence text of every package it bundled
  ([third-party-notices.ts](../../apps/desktop/scripts/third-party-notices.ts)) and fails for one
  without any, since some licences, json-render's among them, ask for it to ship. Help opens the file,
  so it lies in Resources, outside the archive.
- **Releases:** Always bump PATCH versions (`0.1.15` → `0.1.16`), add
  `release-notes/<version>.md` (validated by `apps/desktop/scripts/release-notes.ts check <version>`),
  and push tag `v<version>`. Never reuse a version number. See
  [docs/operations/releases.md](../operations/releases.md).
