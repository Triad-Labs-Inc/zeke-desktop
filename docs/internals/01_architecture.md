# Architecture

Zeke Desktop splits cleanly into an Electron desktop client (`apps/desktop`), an Expo React Native
mobile client for iOS and Android (`apps/mobile`), and a Cloudflare Worker service (`apps/server`),
sharing typed Effect `Schema` contracts (`packages/shared`), Effect-free collaborative document
packages (`packages/doc-format`, `packages/doc-editor`, `packages/doc-sync`), and isolating all
Postgres access inside `packages/db`.

## Ownership boundaries

- **Server (`apps/server`).** Cloudflare Worker serving Better Auth sign-in, HTTP APIs, file
  uploads/downloads, workspace `Room` and per-document `DocRoom` Durable Objects, Slack webhooks,
  APNs/FCM mobile pushes, Universal Links / Android App Links, scheduled sweeps, and four Cloudflare
  Queues (`zeke-desktop-slack-live`, `zeke-desktop-slack-history`, `zeke-desktop-push`,
  `zeke-desktop-doc-projection`). Product rules depend on Effect services; Cloudflare bindings live
  in Layer implementations.
- **Database (`packages/db`).** Owns Drizzle schema, generated migrations, and all SQL queries.
  Tables and the raw client stay private so isolation checks cannot be bypassed. Neither
  `apps/desktop` nor `apps/mobile` ever imports `@zeke/db`.
- **Shared contracts (`packages/shared`).** Effect `Schema` definitions for every wire payload and
  event. Pure helpers with lowercase filenames import **no** Effect (and stay ES2022 for Hermes) so
  `apps/desktop/src/renderer`, `apps/desktop/src/studio`, and `apps/mobile` can import them without
  bundling Effect.
- **Collaborative document packages (`packages/doc-format`, `packages/doc-editor`, `packages/doc-sync`).**
  All three stay free of Effect (enforced by `.oxlintrc.json`). `@zeke/doc-format` and
  `@zeke/doc-sync` also stay ES2022 (no `toSorted`/`toReversed`) so Hermes bundles them for mobile;
  `@zeke/doc-editor` draws its own menus in plain React with zero third-party UI component
  libraries so both desktop and the mobile WebView mount it directly.
- **Desktop (`apps/desktop`).** Electron main process holds session tokens (`safeStorage`),
  WebSockets, the disposable `node:sqlite` server cache, the authoritative local Studio SQLite
  store, and the isolated IronCalc WASM worker (`studioSheetsEngine.ts`). Preload exposes a narrow
  typed bridge (`src/ipc.ts`). Renderer is plain React + Tailwind + UI SDK with zero logins or
  direct database access. `src/runner` runs local agent harnesses in a single Electron utility
  process, sharing plain-Node helpers in `src/studio` (no Effect, no Electron) with main.
- **Mobile (`apps/mobile`).** Expo React Native app for iOS and Android (`app/` Expo Router
  screens, `src/lib` plain-TypeScript client + `expo-sqlite` cache + ES2022 workbook formula engine
  in `mobileSheetsFormulas.ts`, `src/state` session controllers). Keeps session tokens in OS secure
  storage (`expo-secure-store`: iOS Keychain / Android Keystore), imports zero Effect, and opens
  prose docs, decks (Slides), and workbooks (Sheets).
- **Infrastructure (`alchemy.run.ts`).** Declares the Worker, Durable Objects (`Room`, `DocRoom`),
  R2 buckets, Queues, Cron triggers, PlanetScale Postgres, Hyperdrive, and Cloudflare for SaaS
  routing in one Stack.

## Single source of truth and room scaling

Postgres is the single source of truth for all durable state. A workspace's Durable Object `Room`
holds only ephemeral WebSocket connections, presence/typing state, and cached routing notes, and can
be evicted at any time while hibernating sockets remain open.

The one owner-approved server-side exception is a doc's text. A doc room (`DocRoom`, one Durable Object per doc)
holds the authoritative editing copy (Yjs updates) in its Durable Object SQLite storage, because
merging concurrent edits needs one place that applies every update in order. It projects a readable
copy to Postgres for search and listings. Who may open a doc (owner, `doc_access`, folders) and its
metadata stay in Postgres, so a doc room checks access through the Worker and never decides it.
A comment's text stays in Postgres; on behalf of a commenter the Worker checked, the doc room adds
only the comment's id as a Yjs mark over the commented text (never over code, which refuses marks).
That gives the commenter no edit rights over the WebSocket and never rewrites the doc: the room only
formats existing text runs.

An agent's edit of a Space's doc of any kind, and undoing one, happen in the doc room and never as
a Yjs update from a client: only there are an edit and the record to undo it one write. Which
person the room keeps for each Yjs client id is only for showing who edited something, and must
never decide what someone may do ([docAgentRunRoutes.ts](../../apps/server/src/docAgentRunRoutes.ts),
[docRoomAgentRuns.ts](../../apps/server/src/docs/docRoomAgentRuns.ts)).

Undoing a run on a whiteboard, a deck or a workbook goes by who wrote a field since, not by whether
it reads the same: a teammate may have put the agent's words back on purpose. So whatever else the
room itself writes into one must be noted as nobody's edit, as an Undo's own writes are
(`undo_clients`), or no earlier run can be undone after it.

A sheet an agent deleted comes back under its own id: formulas, charts, comments and the records of
other runs name it by that id. Only this and a person's own undo take a tombstone away; a sheet a
person deleted stays deleted, whichever run is undone.

What someone is typing is not in the doc yet: a slide's text box, a cell and an input method each
hold it until they end. So whatever offers to undo a run ends the typing first and waits until the
room has it, or the Undo takes back a part someone is writing in.

A doc can be prose, a deck, a workbook or a whiteboard (`docs.kind`), and every kind syncs as plain Yjs updates:
there is no command protocol. The room stores the kind the Worker read from Postgres at the first
connect and refuses any connect of another kind, so a client can never open one kind's bytes as
another's. What the server reads _in_ the Yjs state is per kind (`apps/server/src/docs/docKindFormats.ts`):
the stored format an update needs, the projection's reader, comment marks, the public page, and a copy's anchor
stripping and image collection. A new kind plugs in there; one with no format yet takes any Yjs
update, projects no blocks, and still keeps versions.

A workbook's Yjs layout is `packages/doc-format/src/workbookYjsLayout.ts`. Each cell property (what was
typed, number format, bold, ...) is its own map entry, so two people formatting and typing in one cell
both keep their edit, and two writing the same property converge on one. Formulas name other sheets by
stable sheet id inside Yjs (`workbookFormulas.ts`), so a rename never races a formula being typed.
Calculated values are never stored: each client works them out. Cells are keyed by address and nothing
moves them, so inserting or deleting rows and columns is not something a Space workbook can say.
A deleted sheet keeps a `deleted: true` tombstone in its `sheet:<id>` map, so a reorder sent at the
same moment, which lists it again, cannot bring it back.

How big a workbook fits in `docMaxEncodedBytes` (1,500,000 bytes), measured on the ten-column sales
workbook in `packages/doc-format/test/workbookCapacityFixture.ts` and pinned by
`workbookReading.test.ts`: 17,490 populated cells (1,748 rows and a header, 1,199,797 bytes) at 80%
of the limit, and 21,780 (2,177 rows and a header, 1,499,669 bytes) at 100%. These are for a freshly
encoded workbook; an edited one also keeps a record of each overwritten entry, so it fits fewer.

A deck's Yjs layout is `packages/doc-format/src/deckYjsLayout.ts`. Each element property is its own map
entry, and a text box's paragraphs and a slide's notes are a `Y.Text` (each paragraph ends in a `\n`
that carries its bullet), so people moving, restyling and typing in one object all keep their edit. A
table's grid and a chart are one value each: rows, widths, alignments and fills must agree in shape,
so two people editing one table at once get the last write. Unlike a workbook's sheets, slides and
elements are maps nested in `slides` and `elements`: deleting one deletes its map, so edits and moves
sent at the same time name nothing and need no tombstone. A write deletes only what the deck it last
read held, so an object two edits made unreadable together, or one past Studio's limits, stays in the
document; the editor must read, apply and write with no update in between (`writeDeckToYDoc`). A new
slide or element needs a random id; two people picking the same one would each overwrite the other's.
A picture's `assetId` in a Space deck is a `doc_images` id, and since only apps that open decks are
ever sent one, a deck's image does not raise its stored format (`docImageFormatVersionOf`). A dense
80-slide deck (`denseDeck` in `packages/doc-format/test/deckFixtures.ts`) encodes to 321,750 bytes,
21.45% of `docMaxEncodedBytes`.

A whiteboard's Yjs layout is `packages/doc-format/src/whiteboardYjsLayout.ts`. An item's place is one
`box` value, and a drag or a pen stroke is written once, when it ends: until then it is presence, in
the cursor frame. Yjs keeps a record of every overwritten entry, so writing a drag as it moves would
fill the board. A card holds only the ids of what it points at, never its title or text: anyone who
may edit the board chooses the target, so its content comes from the card routes, checked for the
person looking (see [02_auth-and-isolation.md](02_auth-and-isolation.md)), and stays out of the
board's search copy. A realistic board fits 5,757 items in `docMaxEncodedBytes`
(`whiteboardReading.test.ts`).

`packages/board-editor` draws and edits a board and knows only its `Y.Doc` and what its host hands it
(`BoardEditorProps`). Decisions that are easy to undo by accident:

- The end of someone's drag and the edit it leads to travel apart and arrive in either order.
  `remotePeople.ts` holds the item where it was let go until the edit is here, and shows no drag on top
  of an edit that has landed. Dropping either half makes items move twice or jump back.
- The board's look is written outside undo: it is everyone's, and has a visible switch.
- Undoing a delete completes the restored item (`BoardEdits`): Yjs leaves out an entry someone else
  changed at that moment, and an item without its box never shows.
- Text is drawn on a canvas and typed in a `<textarea>` over it. `textWrap.ts` therefore follows
  Chromium's line breaking, not a rule of our own.

The one owner-approved local-only exception is **Agentic Studio** state in the desktop app.
Private Studio chats, runs, approvals, provider session references, and the scoped private file
library (`library_files`, `library_file_versions`, `library_file_search_fts`) live in an
authoritative per-`(accountId, workspaceId)` SQLite database under
`<userData>/<serverFolder>/studio/<scopeHash>.sqlite` (`apps/desktop/src/main/studio/store/`),
strictly separate from the disposable server `Cache` (`apps/desktop/src/main/cache/`). Library files
belong to the scope rather than to a single chat, so deleting a chat detaches `source_chat_id`
without erasing stored files or private search entries. Because Studio drives local user-installed
agent CLIs and private working files, its state never replicates to Postgres and is never silently
wiped by cache sweeps or sign-out.

The readable copy (`doc_blocks`, with its change feed `doc_changes`) lags the room by seconds: a
room sends an ids-only job to the doc projection queue a few seconds after the last edit (at most
30 seconds while typing goes on, or at once when its last connection closes), and the consumer
reads the room's snapshot without writing to it. An edit counts as covered only once a job sent
after it reached the queue, so a failed _queue send_ is tried again from the room's own SQLite, even
after an eviction. Once a job is on the queue, a consumer that fails retries under the queue's
retry policy and is dropped after its `maxRetries`; the room's next edit sends a new job. A doc
delete that cannot reach the doc's room at once leaves an ids-only `delete` job on the same queue,
so the room's bytes are still wiped. A projection that would drop more than 80% of a doc
with ten blocks or more is refused (`shrink_blocked`) and leaves the copy as it was: a broken or
empty read must never wipe what search and agents see. Content the doc format cannot read is
skipped, never repaired, so the room keeps it intact for a newer client. Whiteboards are exempt from
that guard, because clearing a board is one ordinary press; their reader instead refuses a board that
holds entries when none of them reads, or under a fifth of ten or more.

A publish into a Space (`spacePublishes.ts`) is the one write whose room holds state before its
`docs` row exists. Two traps follow. The room's own first projection job finds that doc `missing`
and is dropped, so the publish must project for itself. And a room whose `docs` row may never
come must be wiped by whatever drops its unfinished `space_publishes` row (a failed publish, the
hourly sweep, or a Space, member or workspace going away); never answer a refused seed by
deleting the doc, since on a retry the room holds this publish's own state.

Message `sequence` numbers are allocated per channel by Postgres inside the write transaction, and
the server tells clients where to connect, so an individual hot channel can later move to its own
Durable Object room without changing message semantics.

## Environments, secrets, and bundling

- **Database selection (`apps/server/src/serverDatabase.ts`).** Local `alchemy dev` uses Docker
  Postgres 18 (`127.0.0.1:54320`) via Hyperdrive's `dev` origin; `prod` uses PlanetScale Postgres
  and runs committed Drizzle migrations during deploy; other preview stages run without a database
  and report `database: "none"` from `/health`.
- **Secrets.** Read from Infisical project `zeke-desktop` (`prod` for the deployed `prod` stage,
  `dev` everywhere else). Optional subsystems (Slack, PostHog email invites, APNs/FCM mobile pushes,
  Apple Universal Links, Android App Links) read optional Config values so a developer without those
  accounts can still run the server locally.
- **Workspace packages export TypeScript source.** Bundlers include them directly; desktop main and
  preload set `externalizeDeps: false` (`apps/desktop/electron.vite.config.ts`) so packaged builds
  ship `out/` with no `node_modules` (desktop dependencies live in `devDependencies`).
- **The mobile doc editor and whiteboard are generated pages.** `apps/mobile/editor-web`
  (`@zeke/doc-editor`, and `@zeke/board-editor` with its fonts, over the app's own React and Yjs) is
  bundled by esbuild into two offline HTML strings that nothing commits: `metro.config.js` builds
  them synchronously before Metro starts, so a fresh checkout, `expo export`, Xcode, Android builds,
  and EAS all get them, and Vitest builds the same files lazily on first import of their
  `virtual:` names. A page holds a copy of the document, and a whiteboard's what its cards near the
  screen draw, and nothing else: syncing, access, comments' words, offline
  edits and the token stay in native code, behind `docEditorBridge.ts` and `boardBridge.ts`, so a
  WebView the OS ends loses nothing. Each WebView loads its page under a reserved
  `https://….invalid/` address because the editor needs a secure context (`crypto.randomUUID` names
  new blocks); an `about:blank` page breaks typing.

## Dependency pinning

Beta/RC packages and packages whose internals we couple to must stay pinned to exact versions and be
upgraded deliberately: `alchemy`, `@alchemy.run/*`, `drizzle-orm`, `drizzle-kit`, `@ui-sdk/*`,
`better-auth`, `@better-auth/*` (all one version), `@modelcontextprotocol/*`, `pdfjs-dist` (whose text-layer CSS is copied into
`apps/desktop/src/renderer/styles.css`), `yjs`, `y-protocols`, `lib0`, `@tiptap/*`,
`@ironcalc/wasm-xlsx`, `pptxgenjs`, `perfect-freehand` and `@fontsource-variable/shantell-sans`
(another version could redraw every saved stroke, or make text outgrow its stored box),
`@anthropic-ai/claude-agent-sdk`, `react-native-webview`, `expo-share-intent`, `@json-render/*`
(its checks accept more than ours do, see [06_ui-and-tokens.md](06_ui-and-tokens.md)) and `zod`
(keep it at the version the Claude Agent SDK and Better Auth resolve to, or two copies ship). Local pnpm patches (`patches/` via `pnpm-workspace.yaml`) currently apply to
`pptxgenjs` and `react-native-webview`.
