# Desktop Shell, SQLite Cache, and Releases

## Electron process and security boundary

- **Main process (`apps/desktop/src/main`):** Effect services holding per-account session tokens
  (encrypted via async `safeStorage`), WebSockets, local SQLite cache, file downloads,
  notifications, and auto-updates. Two transports touch a socket: `live/LiveSocket.ts` (Node's
  global `WebSocket`, text notices) and `docs/DocSocket.ts` (binary doc sync over Electron's
  `net.WebSocket` with `useSessionCookies: false`, opened only after `app.whenReady()`;
  `scripts/electron-check.mjs` proves its header, binary/text frames and close codes in the real
  binary). Both open through `sockets/scopedSocket.ts` and share the heartbeat and reconnect
  timings in `sockets/connectionTimings.ts`.
- **Docs sync (`apps/desktop/src/main/docs`):** Yjs runs in main too. The window's edits arrive by
  `ipcMain.on` (never `sendSync`), are written durably to `unsent_doc_updates` before they are
  sent, and leave only on the room's `Ack`; Yjs updates cross IPC as raw `Uint8Array`s. A token
  dropped without the person choosing it keeps those rows (`reduceToQueue`), like unsent messages,
  and so does a file kept aside because it could not be used (`queueKeeper.ts`): memory never holds
  doc edits, so a kept file is deleted only once its edits are on the new file.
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
  `src/main/cache/`, which imports from no feature folder.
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
