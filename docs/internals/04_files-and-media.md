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

## Hourly sweep and call budget

The Worker's hourly Cron Trigger (`23 * * * *`) cleans up expired unsent uploads, files of deleted
messages, retention-expired messages, and expired rows. R2 deletes and retention work share a
bounded external call budget (`apps/server/src/sweepBudget.ts`) so a single hourly invocation does
not hit Cloudflare Workers' subrequest cap.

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
