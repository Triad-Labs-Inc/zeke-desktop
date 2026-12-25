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
- **Schema migrations (`cacheMigrations.ts`):** Forward-only numbered layouts. Any cache query
  change should be verified against `pnpm --filter @zeke/desktop cache-benchmark`.

## Local Studio store (`apps/desktop/src/main/studio/store`)

- **Authoritative & isolated from `Cache`:** Each `(accountId, workspaceId)` scope has its own
  owner-only local SQLite database ([studioStoreFiles.ts](../../apps/desktop/src/main/studio/store/studioStoreFiles.ts),
  [studioDatabase.ts](../../apps/desktop/src/main/studio/store/studioDatabase.ts)). It is never
  registered with `Cache.forgetAccount` or cache clean-ups; sign-out retains local Studio data and
  only explicit account removal deletes it.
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
  first. Reading or exporting an older revision number answers not found once a newer save exists.
- **A private whiteboard's file is JSON, not Yjs state:** unlike a prose doc's, so a person can read
  it and a small edit is a small difference
  ([whiteboardFile.ts](../../packages/doc-format/src/whiteboardFile.ts)). It holds a Space board's
  entries by the same names, and what a newer app wrote stays as it is. A card's `frozen` field is
  the only place for content copied from a Space; publishing goes through `withoutFrozenCards`
  ([studioBoards.ts](../../packages/shared/src/studioBoards.ts); see
  [02_auth-and-isolation.md](02_auth-and-isolation.md)). A version saved elsewhere is merged
  into the open board item by item, so a whiteboard never shows the conflict banner a doc does
  ([studioBoardSession.ts](../../apps/desktop/src/renderer/lib/studioBoardSession.ts)). One in a
  newer app's format makes the open board read-only: this app never writes over it.
- **Agents change a private whiteboard by operations, not by revision:** `{ boardOps }`
  ([studioBoardOps.ts](../../packages/doc-format/src/studioBoardOps.ts)) applies to the board as it
  is now, and is refused only when an item it changes, or the title it renames, is not as that chat
  last saw it, so the person and several agents never turn each other's saves away. Agents never get or send the file itself,
  so a card's target and `frozen` content stay out of their reach
  ([studioBoardAgents.ts](../../apps/desktop/src/main/studio/studioBoardAgents.ts)). A Space's board
  has no agent path.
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

- **Attached folders are the person's, not Studio's:** a project can attach folders and Git
  checkouts ([studioCodebaseOps.ts](../../apps/desktop/src/main/studio/store/studioCodebaseOps.ts)).
  A thread working in one runs with that folder as its working directory, but its chat folder
  stays the managed one: attachments stage there (passed to the run as its inputs folder), and
  file capture and every clean-up only ever read or trash managed paths, so a codebase never
  enters the library, but for a picture its agent shows in a question
  ([studioNamedPictures.ts](../../apps/desktop/src/main/studio/studioNamedPictures.ts)), and detaching or removing an account never touches it. Paths are
  canonicalized and checked again right before each run, and a folder inside, or holding,
  Studio's own storage is refused ([studioCodebases.ts](../../apps/desktop/src/main/studio/studioCodebases.ts)).
  A repository an agent clones into the chat folder is treated the same: capture skips any
  repository below `work/` that has a remote (one the agent started with `git init` is its own work
  and is captured), so deleting the thread leaves no library copy of it and the
  delete dialog says so ([studioWorkScan.ts](../../apps/desktop/src/main/studio/studioWorkScan.ts)).
- **Every new thread in a Git checkout gets its own worktree:** there is no main-folder choice, and
  the store refuses `main` for a thread that isn't in it already. Threads from before this keep
  `execution_mode = 'main'` and work as they did; a saved `default_mode` of `'main'` is read as
  `worktree`, so neither value may be dropped from the schema
  ([studioCodebaseOps.ts](../../apps/desktop/src/main/studio/store/studioCodebaseOps.ts)). Once its
  worktree is saved, a thread can't be pointed at another codebase or none, or moved to another
  project, which would leave the work there behind. Detaching or moving the codebase, and archiving
  the project, still take the thread out of its worktree; the folder and branch stay on disk.
- **A thread's worktree lives in Studio's storage, not beside the checkout:** it is made on the
  thread's first run at `<scopeDir>/worktrees/<chatId>/` on a new `feat/<slug>` branch, so it
  stays inside the scope's account and workspace
  ([studioWorktrees.ts](../../apps/desktop/src/main/studio/studioWorktrees.ts)). It starts from the
  remote's latest default branch, fetched right then, or from the best local copy when that can't be
  fetched in time ([studioWorktreeBase.ts](../../apps/desktop/src/main/studio/studioWorktreeBase.ts)).
  The folder is checked against the trusted root and Git common dir first, since its config decides
  which server that reaches, and how. Only that remote-tracking ref is written, never a local
  branch, and nothing about it is saved: count a thread's commits against every remote branch, never
  against one it may not have started from. Zeke uses or removes a folder there only after
  `git worktree list` proves it is this thread's worktree of the thread's own repository; a saved
  worktree that went missing fails the run rather than falling back to the main checkout. A
  codebase's setup command runs only once its exact text
  was approved, and a worktree is saved on the thread only after setup finished, so a failed
  setup runs again next time. Settling never touches a worktree; deleting removes it only when
  the person chooses to. Removing an account trashes these folders with the rest of its Studio
  storage, which leaves Git a stale worktree entry that `git worktree prune` clears.
- **New worktrees get copies of private files such as `.env`, never links**
  ([studioPrivateFiles.ts](../../apps/desktop/src/main/studio/studioPrivateFiles.ts)): the main
  folder's `.worktreeinclude` decides which, else the person's choice for the repo, else the
  `copyPrivateFiles` setting, which covers env files only. `.worktreeinclude` arrives with commits,
  so a file it adds waits until the person allows it. Copies are made before the setup command, and
  again for a worktree adopted after a failed setup, never over a file already there. No agent tool
  may change the setting or a repo's choice, and file names never reach logs or analytics.
- **Git's ignore rules don't keep those copies out of a thread's work**
  ([studioPrivatePaths.ts](../../apps/desktop/src/main/studio/studioPrivatePaths.ts)): an agent can
  rewrite `.gitignore` or move a file at any time. So each copy's path and Git blob ID, and the
  commit the worktree started from, are saved in `chat_private_files` before the first copy is made,
  never in the worktree or `.git`, and everything Zeke does with a worktree (Changes, commit, push, a
  PR, turn snapshots and undo) must go by them. A file the repo itself tracks, in HEAD or in what a
  merge brings in, is the repo's own. This can't stop an agent that commits and pushes by itself, or
  one that copies a secret into another file, renames an edited copy, or puts it in a file the repo
  already has.
- **A sub-thread is an ordinary chat with a parent**
  ([studioThreadOps.ts](../../apps/desktop/src/main/studio/store/studioThreadOps.ts)), at any depth,
  so nothing may recurse over a tree in JavaScript. Deleting or settling a thread never takes the work
  inside it along: sub-threads of a deleted one become top-level. Only a move does.
- **An agent starts a main thread only in the person's own words for it**
  ([studioStartThread.ts](../../apps/desktop/src/main/studio/studioStartThread.ts)), since neither
  the Stop nor the limits of its tree reach one. It counts among the separate threads that go on
  together from the moment it is made, for the whole tree that made it: else a tree at its limit
  could go on in new ones.
- **Only the person puts a thread under another one, or takes it out**
  ([studioMoveThread.ts](../../apps/desktop/src/main/studio/studioMoveThread.ts)), with everything
  inside it, whatever it is doing. If any of them may do more than any thread it would be inside, it is refused, not narrowed:
  narrowing would have to reach its queued runs and all inside it, and would take access away unsaid.
  Anything new that goes by a thread's place must be right after a move as well, and
  [StudioThreadsRandom.test.ts](../../apps/desktop/test/StudioThreadsRandom.test.ts) moves threads
  in every state.
- **Messages between threads are delivered at most once**
  ([studioThreadMessageOps.ts](../../apps/desktop/src/main/studio/store/studioThreadMessageOps.ts)):
  once an agent may have read one it is never sent again, even if the app can't tell that it arrived.
  A report is shortened rather than refused, so it can never keep a run from ending.
- **One rule says when a thread's work is over**
  ([studioThreadProgress.ts](../../packages/shared/src/studioThreadProgress.ts)), for the store's
  counts, the window's rows, "done" and reports alike: never work it out from a run's status
  elsewhere. An interrupted thread, also one its account's limit cut off, is not over. Which run
  says so is one rule too (`tellingRunOf`), or a row asks for the person and the open thread doesn't.
- **Nobody decides to send a report**
  ([studioReportOps.ts](../../apps/desktop/src/main/studio/store/studioReportOps.ts)): whatever may
  end a thread's work saves the ones that are due in its own transaction, and a run is reported once.
  So a new way to end or remove work must look for due reports too, or a parent waits forever.
  Work can also be over without a run: a message is taken back or refused as it is delivered, or the
  thread is put away. A parent once told that it waits for a thread hears of any such end, for that
  is noted on what the thread reported (`noteAwaitedInTx`). So whatever gives an agent the status of
  a thread, a tool's answer too, must say whom it tells (`describeThreads`), and one that was told
  nothing is not woken for nothing.
- **Stop closes a whole tree in one transaction before it ends any run**
  ([studioStopOps.ts](../../apps/desktop/src/main/studio/store/studioStopOps.ts)). From then on its
  runs can end only as stopped, start no thread and send nothing, so nothing slips past while they
  end. A new kind of waiting must be closed there as well. Only Stop itself cancels what waits for a
  thread: what comes while its runs still end is new work, often from the agent that stopped it.
  A run at work may still complete then, and counts as done; or turn out never to have had its agent,
  and only its end can tell. So Stop saves a run of its own only where none will say it was stopped,
  and `finishRun` makes up for one that had begun and leaves no trace.
- **Who stopped a thread, and when, decides what it may take up again**
  ([studioMailFormat.ts](../../apps/desktop/src/main/studio/studioMailFormat.ts)): what an agent
  stopped, that agent may ask for again; what the person stopped, only with words of theirs from after
  the Stop. So a quote is saved with the time it was said, and a run being stopped has its
  `finished_at` from the moment of the Stop.
- **A message that waits for "Keep going?" keeps its sender open**, or that would report "finished"
  with its last words undelivered. So whatever ends that wait must look for the sender's report,
  which may be in another tree (`tellSenders` in
  [studioMailbox.ts](../../apps/desktop/src/main/studio/studioMailbox.ts)), and the sender must be
  among the threads that ask.
- **A question with no receiving thread is for the person**
  ([studioThreadMessageOps.ts](../../apps/desktop/src/main/studio/store/studioThreadMessageOps.ts)),
  and no agent can answer it. An open question never waits on a thread that will not answer: it
  becomes the person's. Only an answer, stopping or deleting the asker, cancelling it by its ID, or
  the person going on in the asker's thread closes it.
- **Asking never waits**
  ([studioQuestions.ts](../../apps/desktop/src/main/studio/studioQuestions.ts)): the question is
  saved and the answer starts the thread's next run, so a question holds no run slot and survives a
  restart. Main checks an answer against the layout it saved, never against what the window drew, and
  an answer is data: it widens no permission. A picture in a question is saved as one version of a
  library file, and that version stays until the question is closed for good, although only a file's
  latest is kept otherwise. An answer, or the person going on, closes it for good only once the run
  that got it has ended: one that never reached its agent opens the question again.
- **A question that shows pictures goes straight to the person,** also from a sub-thread: another
  agent gets a question in words only, so it would choose between things it can't see.
- **Whoever may have opened or closed a question calls the feed**
  ([studioQuestionFeed.ts](../../apps/desktop/src/main/studio/studioQuestionFeed.ts)): most questions
  move or close inside the transaction that ends a run, so it compares the store with what the window
  was last sent, rather than have each place report its own. The card in the thread that asked goes by
  the database's own notes instead, since an answer can also be dropped after its question closed, and
  so do the library versions kept for a question's pictures, which are let go of here too.
  A snapshot tells the feed what it holds (`onSnapshot`), since runs that end with the runner tell
  nobody.
- **One change to the mailbox reaches the rows of other threads,** so nothing keeps a list of whose:
  triggers of the store's own connection note every thread whose mail changed
  ([studioThreadMailOps.ts](../../apps/desktop/src/main/studio/store/studioThreadMailOps.ts)), and
  the next scope patch, whatever it is about, carries their rows. A change that no scope patch
  follows must go through `mailbox.saved` or call `emitChangedThreadMail`.
- **A message from another thread is never the person's words**
  ([studioMailbox.ts](../../apps/desktop/src/main/studio/studioMailbox.ts)): a run started only to
  read messages has origin `delegation` and an empty user message, and their text is joined in from
  `thread_messages`. A missing sender does not mean the person wrote one, so ask
  `isThreadMessageFromPerson`. Mail never restarts interrupted work by itself.
- **A harness adapter must call `emitPromptHandedOver` right before its prompt leaves:** a run that
  ends without it puts its messages back to be sent again.
- **Mail wakes an Antigravity thread only while the person is there** (`mayWake` in
  [studioWakeRules.ts](../../apps/desktop/src/main/studio/studioWakeRules.ts)): Google's terms rule
  out unattended runs on a personal login, so it needs a message from them in the thread's tree,
  or in the one it was started or moved from, since the app started, which is kept in memory only.
- **Words go up to more access only as a question or a report**, to the direct parent
  ([studioThreadTalkOps.ts](../../apps/desktop/src/main/studio/store/studioThreadTalkOps.ts)): it asked
  for that work. Any other message, and an answer, never reaches a thread that may do more than its
  sender, and the run that takes it decides, since access can be raised while it waits.
- **Only the person's own word lets threads that keep each other going start again**
  ([limits](../../packages/shared/src/studioThreadTalks.ts)): nothing else ends such a loop, so a run
  nobody typed must have origin `delegation` to be counted, and deleting or moving a thread keeps the
  count. Stop is kept on every thread it was for and goes along with it; what is moved under a stopped
  thread takes its Stop over. The person speaks to a
  thread and what is under it, so a tree's Stop holds until they write in that thread or one above
  it; between separate threads, only in that very one (or in either of a stopped pair). Letting
  others go on never lifts it.
  A thread whose work the person stopped keeps by the same rule: reports from inside it wait there
  for them, while more work may still start it, and one its parent's agent stopped wakes as usual.
  A thread started under a stopped one is as stopped as that, so its brief waits for them too.
- **A quote of the person proves their words, not their permission**
  ([studioPersonsWords.ts](../../apps/desktop/src/main/studio/studioPersonsWords.ts)). Text Zeke puts
  in the message box counts as theirs, so it must mark anyone else's words with `>`.
- **A thread or project named with `@` is a link inside the message's own text**
  ([studioMentions.ts](../../packages/shared/src/studioMentions.ts)), so drafts, queued messages and
  retries carry it with no code of their own. The ID in it is a claim and the name beside it is old:
  main looks the ID up when the run begins and tells the agent today's title in its own words
  ([studioMentionNote.ts](../../apps/desktop/src/main/studio/studioMentionNote.ts)), and whatever shows
  or searches the text as words must take the link out (`withPlainStudioMentions`). Naming a thread is
  no permission to write to it: an agent may have written its title, so the quote check never counts
  a title as the person's wording.
- **Agents read other threads only through the caller's own scope**
  ([studioThreadReading.ts](../../apps/desktop/src/main/studio/studioThreadReading.ts)): an ID or
  link that isn't in it answers exactly as one that never existed, and what was said there goes only
  into fields beside a `from` that main sets, never into a sentence of ours. An approval's title and
  summary, and a step's title, hold the command or path itself, secrets included, so other threads
  get words made from their kind instead.
- **The search over threads is a disposable file of its own**, `<database>.search.sqlite`
  ([studioThreadSearchIndex.ts](../../apps/desktop/src/main/studio/store/studioThreadSearchIndex.ts)):
  the database only logs what changed, so a damaged or missing index never stops anyone from opening
  Studio or sending a message, and opening checks the database whole without reading the index. SQL
  triggers write that log, not the code that saves messages, so a migration that rebuilds `chats` or
  `messages` must make them again
  ([studioMigrations.ts](../../apps/desktop/src/main/studio/store/studioMigrations.ts)). Deleting a
  row leaves its words in an FTS5 file, so after deletions the index is merged without them, over
  blanked pages, and its log emptied: neither step alone is enough. The limits
  on one search keep it from holding up main, and it says when it reached one
  ([studioThreadSearchOps.ts](../../apps/desktop/src/main/studio/store/studioThreadSearchOps.ts)).
- **A Zeke tool's handler never takes Studio's scope lock:** closing a scope holds it while it waits
  for such calls to end.
- **A sub-thread keeps the commit it was started for in its brief**
  ([studioThreadStart.ts](../../apps/desktop/src/main/studio/studioThreadStart.ts)), since its
  worktree is made at its first run, maybe with the parent gone.
- **An approved setup command is approved words, not approved scripts**
  ([studioThreadStart.ts](../../apps/desktop/src/main/studio/studioThreadStart.ts)): what it runs
  comes with the commit, and an agent that must ask could commit its own and start a sub-thread. So
  unless the run that started it had Full access, Zeke runs it for a sub-thread only in a worktree it
  made just now, from a default branch fetched right then or the parent's own such start
  (`chat_clean_starts`). A branch on this computer proves nothing, as an agent may have committed
  there or moved it, and neither does a worktree that a failed setup left behind.
  Otherwise the sub-thread's agent is told the command and runs it within its own access. `git worktree add` runs hooks too, also committed ones
  (`core.hooksPath`), so they are off for a sub-thread below Full access.
- **Only the person links a repo to a project**
  ([studioRepositories.ts](../../apps/desktop/src/main/studio/studioRepositories.ts)): an agent picks
  among those linked, hears only the names of others, and asks for "Which repo is this for?" when it
  can't tell. The words and choices are Zeke's, never an agent's, and linking or creating a repo
  starts nothing: the answer goes to the agent, so a thread is never started twice.
- **An agent that can't be kept to reading may not review**
  ([readOnlyAgents.ts](../../apps/desktop/src/studio/readOnlyAgents.ts)): none asks about its own allow
  rules, or about the hooks, plugins and MCP servers in the folder, which the builder can write. An
  agent or version is listed only once its real CLI held against them. A sub-thread on another harness
  than any thread above it, or in another repo, runs without that setup too (`withoutOwnSetup`), or that one could do
  through it what it must ask for itself. Each run asks anew, since the person can switch or move any
  of them. For a main thread, the agent that started it counts as above it.
  Both go without the person's own setup as well: a plugin or MCP server acts by merely starting,
  before anything is asked. Only sign-ins, models and providers stay, so an agent whose CLI has no
  switch for the rest is shown a config folder made for the run
  ([opencodeOwnSetup.ts](../../apps/desktop/src/runner/adapters/opencodeOwnSetup.ts)). A new minor
  version can load things in a new way that no old switch stops, as OpenCode's did.
- **Read-only roots beat Full access:** a run may write its working folder and, for a worktree,
  the repository's Git common dir (so commits work), but never the project's other codebases or
  a worktree thread's main checkout, in any permission mode
  ([fileWritePolicy.ts](../../apps/desktop/src/studio/fileWritePolicy.ts),
  [shellCommandPolicy.ts](../../apps/desktop/src/runner/adapters/shellCommandPolicy.ts),
  [codexProtocol.ts](../../apps/desktop/src/runner/adapters/codexProtocol.ts)). Where a harness
  runs without an OS filesystem sandbox, only file operations and commands that name such a folder
  are caught (best effort; scripts remain opaque). A native session is resumed only in the folder
  it was bound in (`provider_sessions.work_dir`).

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
  the only work Studio takes up again by itself, and it is never moved to another provider instead.
  What the person says in such a thread, answers included, goes first, and takes that work's place only
  if it comes to something. So paused work is read from a thread's saved runs each time (`pausedRunOf`)
  and kept nowhere else, and while there is any, it says how the thread is doing, not a later message
  that failed: the thread above would hear of a failure. What waits is the thread, on its account,
  wherever it is moved. Its access, never more than any thread above has, is worked out as it starts,
  and is Supervised after a restart. Work that may not go on by itself any more (Antigravity's after
  a restart) is left to the person by a run that says so, or other agents still count on it.
  Whatever lets the person's Stop reach more threads must take what agents queued there out of the
  queue (`dropWakesKeptByStop` in
  [studioMailbox.ts](../../apps/desktop/src/main/studio/studioMailbox.ts)), or it says for hours
  that it goes on, and then does not. A run is in `held_runs` only while a limit holds it, not while
  it waits for a slot afterwards: the threads around it, the quit and the next start all go by that.
- **An adapter reports a `limit` only for what waiting ends**
  ([agentLimits.ts](../../apps/desktop/src/runner/adapters/agentLimits.ts)), never for missing credit,
  a lost sign-in or an overload, though some agents give those the same error code.
- **Self-describing harnesses & sticky permissions (`HarnessAdapter.ts`, `studioState.ts`):**
  Five local harnesses plug into the same `HarnessAdapter` registry (`claude-code`, `codex`,
  `antigravity`, `opencode` 1.x & 2.x, and `pi`), sharing `credentialLock.ts`. Users sign in to
  those CLIs directly; Zeke never stores provider credentials or opens a CLI's own login files,
  and asks each CLI for its status through its vendor's interface. A harness inherits only its own
  vendor's auth variables ([providerEnv.ts](../../apps/desktop/src/runner/providerEnv.ts)). Zeke
  itself sends a chat's words only to the provider the person runs it on, titles included. An agent
  may still read the person's other Studio threads in that workspace, whatever provider either runs
  on, and so give them to its own; that is on purpose. Four permission tiers
  (`supervised`, `allow_edits`, `auto`, `full_access`) clamp to what each harness can honestly
  enforce (`auto` requires an OS sandbox and is Codex-only) and never widen across cross-provider
  handoffs or resume fallbacks (`capPermissionMode`). Selecting `full_access` in the composer
  applies only to that thread (never overwriting the global default in Settings › Studio);
  per-harness sandbox and escape rules live in the adapters
  ([claudePermissionMediator.ts](../../apps/desktop/src/runner/adapters/claudePermissionMediator.ts),
  [codexProtocol.ts](../../apps/desktop/src/runner/adapters/codexProtocol.ts),
  [shellCommandPolicy.ts](../../apps/desktop/src/runner/adapters/shellCommandPolicy.ts)).
- **Antigravity setup and terms (`antigravitySetup.ts`):** Studio installs and signs in to `agy`
  itself, only after a click: Google's own installer, then ACP `authenticate`, so `agy` keeps the
  login. [Google's terms](https://antigravity.google/terms) allow the unmodified program through
  interfaces such as ACP, and forbid using its tokens elsewhere, so never read them, and do not add
  unattended or scheduled runs on a personal Google login. Command-text matching in
  `shellCommandPolicy.ts` / `shellCommandText.ts` is best effort (it cannot see what a script
  does), and a needless prompt or refusal stalls a run, so check ordinary commands as well as
  evasions.
- **Tools main answers:** an agent's document tools and Zeke tools
  ([StudioZekeTools.ts](../../packages/shared/src/StudioZekeTools.ts)) cross from the runner to main,
  which takes the caller from its own record of the run, never from the arguments. They pass in every
  permission mode, so a Zeke tool's handler
  ([studioZekeTools.ts](../../apps/desktop/src/main/studio/studioZekeTools.ts)) must enforce its own
  rules, and one that changes something must be safe to call twice.
- **A resumed Codex thread keeps one address for these tools** while Codex runs, because Codex reads
  it only when it loads the thread. Its sub-agents get that address too and can outlive the run that
  started them, so a call counts only when it names the turn at work
  ([codexRouting.ts](../../apps/desktop/src/runner/adapters/codexRouting.ts)).
- **Antigravity still asks about these tools outside Full access** when `agy` names one only as
  `mcp_studio_documents_<tool>`: a server the person added could spell the same.
- **Ephemeral loopback MCP bridge (`studioDocumentMcpHttp.ts`):** Harnesses that take these tools
  over MCP connect to a Streamable HTTP server bound strictly to `127.0.0.1:0` with a fresh 256-bit
  Bearer token (`timingSafeEqual`), exact `Host` enforcement, browser `Origin` rejection, bounded
  request bodies, and no answers once the run ends or is cancelled.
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
- **Releases:** Always bump PATCH versions (`0.1.15` → `0.1.16`), add
  `release-notes/<version>.md` (validated by `apps/desktop/scripts/release-notes.ts check <version>`),
  and push tag `v<version>`. Never reuse a version number. See
  [docs/operations/releases.md](../operations/releases.md).
