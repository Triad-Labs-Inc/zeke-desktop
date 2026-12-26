# Files, Storage Pool, Media, and Custom Emoji

## Message file uploads and downloads

Files live in a private Cloudflare R2 bucket (`MessageFilesBucket`) and always pass through the
Worker so channel access checks and limits cannot be bypassed:

- **Limits (`packages/shared/src/messageFileRules.ts`):** Up to **1 GiB** (`1,073,741,824` bytes)
  per file, **10 files** per message. Files upload in pieces as soon as they are attached, and
  attach to a message on send.
- **Executable blocking:** Blocked both by extension/name and by magic bytes (`detectExecutable` in
  `packages/shared/src/messageFileRules.ts` — MZ/PE, Mach-O, ELF, scripts, shortcuts, disk images).
  Piece 1's leading bytes are sniffed **before** storing any byte in R2 (`readHead` in
  `apps/server/src/files/fileBodies.ts`); a blocked upload is aborted and removed immediately.
- **Inline safety:** SVG and HTML are never rendered inline — always shown as downloadable cards.
- **Downloads:** Require `ChannelAccess` on the owning message's channel. Desktop downloads write
  safely with macOS quarantine metadata (`apps/desktop/src/main/messageFiles/quarantine.ts`).

## Workspace fair-use storage pool

- Every workspace has a fair-use pool of **50 GB × active members** (minimum 50 GB, not advertised),
  counting files in channels, DMs, notes, and copied Slack files (`packages/shared/src/storagePool.ts`).
- `workspace_storage` keeps a running byte total maintained by Postgres triggers on `message_files`
  and `doc_images` so concurrent uploads cannot race past the cap. Doc images count toward the same
  pool.
- When full, new uploads are refused with the `founders@triadlabs.ai` contact notice, and incoming
  Slack files stay in Slack as downloadable cards instead of being copied to R2.
- Owners and admins view usage in **Settings › Messages**. Deleting messages or files frees space.
- The message box's near-full storage notice reads only the workspace storage view the main process
  already holds from Settings › Messages: it never asks the server itself, and members and guests
  (whom `GET …/storage` refuses) never subscribe to it.

## Doc images and link previews

- A doc's Yjs text holds only ids and layout: an image block names its `doc_images` row by
  `imageId`, a link preview block names a page by its `url`. Bytes and page texts are always read
  through routes that check `DocAccess` (or the public link's token), so copying a doc's text
  somewhere else never shows what the reader may not see.
- Image bytes live in the message files bucket under `doc-images/<workspaceId>/<imageId>`, row
  first: the row is `storing` (counted toward the pool, served to nobody) until the bytes land, then
  `ready`. Any failure or cut-off request turns it `removing`; a row left `storing` is marked by the
  sweep after 15 minutes. The sweep deletes a `removing` row's bytes only after a 15-minute grace,
  because a doc deleted mid-upload marks the row before the store's write lands. Kinds are read
  from bytes (PNG, JPEG, GIF, WebP only; never SVG or HTML).
- New docs start at format 1 (`docStartFormatVersion`); the first image or preview raises a prose
  doc to `docMediaFormatVersion` (a deck's format holds pictures from the start). Every upload and
  resolve then awaits telling the doc's room before it answers, not only the one that raised it (a
  concurrent upload can answer first), and the room sends connected sessions a fresh `Hello` so apps
  that cannot draw media turn read-only at once instead of dropping blocks. The room only ever raises
  its stored format (a connect or check read before a raise is stale).
- Media blocks are never parsed from HTML (`parseHTML` returns no rules): a paste could otherwise
  add another doc's image, or an unresolved preview, to a doc still at format 1. Pasted image files
  and links go through the upload and resolve routes instead.
- A create refuses a seed that names images, as they are rows of a doc not there yet. A doc made from
  a Word file therefore starts as its text, and gets its images afterwards, uploaded as its own and
  only ever inserted ([docSeed.ts](../../packages/doc-format/src/docSeed.ts)), so one that fails costs
  a picture and nothing someone wrote meanwhile.
- "Open as a new doc" copies the version's images (rows and bytes) under new ids and rewrites them
  in the copied text; when that fails the new doc is deleted rather than left half made. The copy
  keeps the version's format, so its room never holds text newer than Postgres says.
- Doc link previews reuse the message previews' page reads and limits (`LinkPreviews.ts`); the
  workspace's "Show link previews" switch is checked before any fetch.
- The public page draws image widths and alignment with classes from its own stylesheet
  (`docImageWidthClass`): its `style-src 'self'` policy forbids inline styles.
- Viewers and commenters read a doc's cached previews read-only rather than through the editor-only
  resolve path, so opening a doc never triggers outbound fetches on their behalf.
- Desktop keeps bearer tokens and third-party preview addresses out of the window by serving doc
  media through `DocMediaPictures` (`apps/desktop/src/main/docMediaPictures/DocMediaPictures.ts`)
  and copying on-screen images through Chromium (`apps/desktop/src/renderer/lib/clipboard.ts`),
  because Electron's `nativeImage` decodes only PNG and JPEG whereas Chromium decodes all four doc
  image kinds.
- The mobile doc WebView (iOS and Android) stays `img-src data:` with no network at all: React
  Native reads images, previews and their pictures with the token from OS secure storage
  (`apps/mobile/src/state/docMedia.ts`) and hands the page `data:` addresses and plain texts over
  the bridge. Uploads also run in React Native, and only the stored image's id and sides go to the
  page: upload bytes never cross the bridge into the WebView, which only receives validated `data:`
  URLs for drawing after the upload. Never widen the page's policy to `https:` to load media.

## Hourly sweep and call budget

The Worker's hourly Cron Trigger (`23 * * * *`) runs isolated sweeps for expired unsent uploads,
files of deleted messages, custom emoji, removed doc images, Slack state/history, expired link
preview rows, retention-expired messages, abandoned Space publishes (`abandonedPublishesSweep`),
and editor-less Spaces (`spacesSweep`). R2 deletes, retention, abandoned publish wipes, and Space
promotions share one bounded external call budget (`apps/server/src/sweepBudget.ts`) so a single
hourly invocation does not hit Cloudflare Workers' subrequest cap.

## Video, audio, and PDFs

- Video tiles, inline audio rows, and the in-app PDF reader stream through the Electron `zeke-file:`
  scheme with HTTP `Range` support (`?media=1` on the server file route).
- Posters, durations, and PDF page 1 previews/counts are generated at attach/send time on the
  desktop app.
- **`pdfjs-dist` boundary:** Confined strictly to `apps/desktop/src/renderer/lib/pdf.ts` and
  `pdfWorker.ts` (enforced by lint). The PDF worker installs a network guard (`pdfWorkerNetwork.ts`)
  and never uses pdf.js's built-in viewer or `AnnotationLayer`.

## Custom emoji

- Stored in the same R2 bucket under `customEmojiKey`, validated from bytes
  (`packages/shared/src/customEmojiImages.ts`), and served through the `zeke-file:` scheme with the
  shared bounded picture memory (`apps/desktop/src/main/pictureMemory/pictureMemory.ts`).
- One-time import from Slack (`apps/server/src/slack/slackEmojiImport.ts`) requests optional
  `emoji:read` only from the importing admin's own Slack connection.
