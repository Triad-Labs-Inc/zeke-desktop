# Message files

What the server stores when someone attaches a file to a message, who can
read it, and what keeps the store and the database in step. The rules
themselves are in the code: `packages/db/src/messageFiles.ts` (the rows, and
why nothing is orphaned), `apps/server/src/fileRoutes.ts` (the routes and the
headers), `packages/shared/src/MessageFiles.ts` (the steps an app takes) and
`packages/shared/src/messageFileRules.ts` (the limits).

> **Not run anywhere yet.** The routes have run only in tests, against the
> local Postgres with an in-memory store in place of R2. R2's multipart
> uploads, its range reads, the bucket's lifecycle rule, the binding in a
> running Worker and the Cron Trigger have run nowhere, not even under
> `alchemy dev`. The costs below are from Cloudflare's price pages.

## Where things are

- **The bytes**: a private R2 bucket, `zeke-desktop-message-files`, declared
  in `apps/server/src/files/messageFilesBucket.ts` for a Worker with a
  database. No public access, no custom domain, no CORS, no S3 credential:
  the Worker's binding is the only way in. A file is
  `files/<workspace>/<file id>`, and each write of its preview has a key
  of its own, `files/<workspace>/<file id>/preview/<n>` (`n` from 1 to 5,
  the row naming the one shown), so a preview sent again never replaces
  bytes a row names: ids only, never the name.
- **Custom emoji** (Settings › Emoji, `apps/server/src/CustomEmoji.ts`)
  share the bucket, under a prefix of their own: `emoji/<workspace>/<emoji
id>`, one image of at most 256 KB per emoji, never written over (a new
  image is a new emoji with a new id). Their rows (`custom_emoji`) keep
  the same order as a file's: the row before any byte, bytes deleted
  before the row, and the hourly sweep (`CustomEmoji.sweep`, beside the
  files' sweep) finishes what a request left half done. 2,000 emoji of
  256 KB is at most about 500 MB a workspace.
- **Under `alchemy dev`**: Alchemy's local stand-in, a simulated bucket on
  this machine's disk (under `.alchemy`), with no Cloudflare call. The sweep's
  cron runs on a local timer, and `/cdn-cgi/handler/scheduled` on the local
  Worker runs it at once.
- **Any other deployed stage** has no database and so no files: every file
  route answers as the other database routes do.
- **The rows**: `message_files` in Postgres, one per upload, with the
  channel it was uploaded for, its uploader, name, size, the kind read from
  its bytes, and the message it was sent with.

## Limits

1 GiB a file (worded "1 GB"), sent in 8 MiB pieces (128 at most, far
inside R2's 10,000 parts of a multipart upload); 10 files a message; a
preview of at most 256 KiB; 30 uploads started a minute per person (`fileUploadsPerMinute`,
past it 429 `TooManyUploads`) and 20 open at once (`maxOpenUploads`, past it
409 `TooManyOpenUploads`). An upload is open from its start
until it is sent or removed, complete ones waiting to be sent included.
Both limits are checked and the row inserted under a lock of the person's
own, so starts at the same moment cannot pass them together.

Programs and installers are refused (`blockedFileExtensions` and
`detectExecutable` in `packages/shared/src/messageFileRules.ts`): by the
name at the start, before any row, and by the first bytes of piece 1 (a
Windows, Linux or macOS program), read before any of its bytes is stored,
which removes the upload; both answer 400 `FileTypeBlocked`. The names
cover what Windows or macOS runs or opens on a double click: programs,
installers, scripts (`.js` included, which Windows Script Host runs),
shortcuts, and disk images (`.iso`, `.img`, `.vhd`, `.vhdx`, whose
contents skip Windows' downloaded-file warning). A Windows program's bytes
must hold its PE header, so a text file that starts with "MZ" goes. A
program inside a zip still goes: Zeke does not open archives. Scripts that
need an interpreter the person runs on purpose (`.py`, `.jar`) are not
refused.

Each upload's writes are counted on its row before their bytes are stored:
at most 5 writes for each of its pieces, all told (`fileWritesPerPiece`), and
5 previews (`maxPreviewWrites`); past either, 409 `TooManyFileWrites`. So the
bytes one upload makes the server write stay a few times its size.

Downloads are not throttled: each is a read, checked on every request, of
bytes the person may read anyway, and Cloudflare's own protections stand in
front of the Worker. A throttle there would only slow honest apps scrolling
a channel.

An app that crashed with uploads open would hold their places for a day:
`POST /api/me/unsent-uploads/remove` (`unsentUploadsRemovePath`) with its
installation id and the ids its queued messages and drafts still need
removes every other unsent upload that installation started for the
person, in every workspace. An app calls it at its start and at each
sign-in; the desktop app does it once per account after start-up, a
sign-in or the account confirmed again, and after a start whose answer
may have been lost (`apps/desktop/src/main/attachments/unsentRemoval.ts`),
keeping its id in `installation.json`.

The installation id is a random UUID an app makes once per installation
and sends when it starts an upload (`installationId` in
`StartFileUploadRequest`, optional) and with that call (required). It
carries nothing about the person or the machine (never derived from
hardware); it only keeps one computer's call from removing what the same
person is uploading or has attached on another. It is stored on the row
(`message_files.installation_id`), never logged and never answered in any
read. An upload started without one is never removed by that call, only by
the sweep a day after its start.

## The workspace's storage

Each workspace has a fair-use pool of file storage
(`packages/shared/src/storagePool.ts`): 50 GB for each active owner,
admin and member (guests add nothing), at least 50 GB, counted in
decimal gigabytes. It is not advertised; owners and admins see it in
Settings › Messages (`GET /api/workspaces/<id>/storage`). There is no
cap per person.

What counts is every `message_files` row of the workspace that is
`uploading` or `ready`, at the size it claims: unsent uploads, files in
conversations and notes spaces, and Slack copies alike.
`workspace_storage.used_bytes` holds the sum, kept by statement-level
triggers on `message_files` (migration `workspace_storage_trigger`), so
no write path can forget it: a row turning `removing`, or deleted, frees
its size at once, before its bytes are gone. The migration's backfill is
safe to run twice.

A full pool refuses the next upload start (409 `StoragePoolFull`, a
sentence that asks an admin to contact Zeke) and leaves a new Slack file
in Slack (`pool-full`, still downloadable through the server). What is
already uploading finishes: the check is made at the start, against the
claimed size, under the person's upload lock and then the workspace's
storage row (`checkStorageTakes` in `packages/db/src/workspaceStorage.ts`,
whose header gives the lock order). Two starts can never both take the
last room.

Raising a workspace's pool is a change to `storagePoolLimit` for now;
there is no per-workspace override.

## Keep messages

A workspace (or one of its channels) that keeps messages for a set time
("Keep messages", `AGENTS.md` says the rules) has its older messages
deleted by the hourly Cron Trigger, after the files sweep, as a delete
would: their files turn `removing`, which frees the pool at once, and
their bytes are deleted right after each batch, at most
`retentionStoreCalls` store calls a run
(`apps/server/src/messageRetentionSweep.ts`). Bytes left over, and every
row, are finished by the files sweep's step 3 after the removal grace. A run
logs "The message retention sweep ran." with its counts, and "stopped
with work left" when its 20 seconds ran out with channels still due; the
next hour goes on.

The two sweeps share one budget of calls a cron run
(`apps/server/src/sweepBudget.ts`, 900): the files sweep runs first and
takes at most its `sweepStoreCalls` (800), the retention sweep the rest,
one room notice per batch (at most 100 a run) and its store calls. Each
call to R2 or a room counts toward the Worker invocation's subrequest
limit (1,000 on the Workers Paid plan, as recalled), and together they
could pass it. So the retention sweep takes a batch only while a notice
is left for it, and stops with work left otherwise ("stopped with work
left"): a long first shortening runs over more hours, never deleting
without telling. A failed notice logs "Telling a room about expired
messages failed" and the run goes on; apps catch the channel up at their
next live check. The Slack, link preview and emoji sweeps keep their own
bounds outside that budget: if a run's logs show a subrequest error,
lower `hourlyCallBudget` or the Slack sweeps' per-run limits. To see what a choice would delete before making it,
an owner or admin asks `GET …/message-retention/estimate?keep=<choice>`
(counted up to 100,000 messages).

## Files from Slack

The Slack bridge copies a linked Slack channel's files into the same
bucket (`apps/server/src/slack/slackFiles.ts`, and "Files" in
`docs/operations/slack-bridge.md`). Such a file is an ordinary sent
file with no uploader (`uploader_user_id` null): it keeps the same
order (the row before any byte, its upload id right after, attached
once complete), is read by whoever can read the channel, and is removed
by the same paths and sweep. Across a rollback, a Worker from before
files deletes such a message from Slack leaving its copies `ready` with
the message's count at 0; a step of the sweep of its own (one batch of
100 a run) looks among the messages from Slack deleted in the last seven
days (`messages_slack_deleted_idx`) for such files and removes them too.
A rollback longer than a week leaves those bytes. It counts toward nobody's start rate or
open uploads; the copy bounds itself instead, one file of at most
1 GiB a step (ten minutes in all, so a host slower than about 1.7 MiB/s
fails the copy and the file stays in Slack, `unreadable`), 8 MiB held in
memory at a time, its size the one Slack's
`files.info` said and checked against the bytes. A copy that stops
halfway leaves an unsent upload row, which the sweep removes a day
after its start, like any other. Its preview, when it has one, is
Slack's own small picture of the image (at most 256 KiB, a preview kind
by its bytes).

A file left in Slack (too large to copy, or its copy failed) is never in
the bucket: its download streams from Slack's file host through the
Worker to the person (`apps/server/src/slack/slackFileDownloads.ts`),
held to the size `files.info` said, with the same download headers as a
message file, and nothing of it is stored or buffered. It has no length
cap besides Slack's own and no deadline once it streams; no byte ranges
yet.

## Who can read

Only through the Worker, checked on every request: the person's session,
their membership, the channel check, and then the file's row. A file sent
with a message is read by whoever can read that channel or conversation,
including someone who only views a public channel; an upload not yet sent
only by its uploader. Anything else, a deleted message's file included, is
one 404 with one body. The live connection never carries a file's name.

Only PNG, JPEG, GIF and WebP are ever served inline, decided from the file's
first bytes. Everything else, SVG and HTML included, is a download
(`application/octet-stream`, `attachment`), and every answer says `nosniff`,
`default-src 'none'; sandbox; frame-ancestors 'none'` (nothing runs, and no
page may frame it) and `private, no-store, no-transform` (so Cloudflare neither
compresses a file nor drops its length).

**There is no virus or malware scanning.** A file is stored and served as
uploaded; people open downloads at their own risk, as in any chat.

## Nothing is orphaned

Every object in the bucket has a row:

1. The row is written before anything is stored for it.
2. Nothing writes bytes for a row that is not `uploading`, and a writer that
   finds its row removed meanwhile deletes what it wrote.
3. A row is deleted only after its bytes: a removal marks it `removing`,
   deletes every key the file can have, then deletes the row. The row of an
   unsent upload waits an hour first, longer than any request that checked
   it before could still be writing; a sent file's row waits until a minute
   after its start, so the start rate keeps counting it. The removal also
   aborts the file's unfinished upload, but the bytes of the upload's
   pieces rely on more than that: an abort that fails is ignored whatever
   the cause, and an upload whose id the Worker never recorded (it stopped
   between starting it in R2 and recording it) is never aborted by us at
   all. Both are left to the bucket's lifecycle rule, which aborts
   unfinished uploads after a day; the local stand-in under `alchemy dev`
   has no lifecycle rule, so there they stay.
4. **The sweep**, a Workers Cron Trigger every hour at :23
   (`apps/server/src/files/fileRemoval.ts`), finishes what any of that left
   half done, oldest first: uploads never sent a day after they started,
   rows `removing` for over an hour (a failed or lost background removal),
   and the files of messages deleted by a Worker from before files. Each
   step takes batches of 100 until one comes back short, its 10 seconds
   have passed, or the run's 800 store calls could not hold another batch
   (a run lasts about 30 seconds at most, far inside a scheduled run's
   limits); a step that fails is logged and the others still run. It logs
   "The message files sweep ran." with counts, and "The message files
   sweep stopped with work left; the next run goes on." when a step ran
   out of time or store calls. Its `unsentRemoved` counts rows marked
   `removing`, not bytes deleted.
5. **Across a rollback.** A Worker from before files deletes a message
   without touching its files: no download serves them (a deleted message
   shows none), but their bytes would stay. This Worker's delete sets the
   message's `file_count` to 0, so a deleted message whose count is still
   above 0 is one an older Worker deleted; the sweep finds those through an
   index that holds only them, marks their files `removing` and
   removes them like the rest. That step is what keeps every stored byte
   under a shown message across a rollback.
6. A multipart upload the store started but the Worker never recorded (it
   stopped between the two) is the one thing no row names: the bucket's
   lifecycle rule aborts unfinished uploads after a day.

Nothing compares the bucket's listing with the rows: the guarantee rests on
the order above, not on a reconciliation. To look for orphans by hand, on
the database:

```sql
-- Removals the sweep has not finished (it takes those past an hour).
select count(*), min(removing_at) from message_files
  where status = 'removing' and removing_at < now() - interval '2 hours';

-- Deleted messages whose files nobody marked: an older Worker's deletes
-- the sweep has not reached yet.
select count(*) from messages where deleted_at is not null and file_count > 0;
```

Both should be 0, or falling from one run to the next. In the Worker's logs,
"A message file's row named bytes the store did not have." means a download
found a row whose bytes were gone (a removal racing the download, or bytes
lost from the bucket), and "The message files sweep stopped with work left"
in run after run means the sweep is not keeping up.

Adding people to a conversation with its history copies no file: the files
stay with the original conversation, and no row is shared. Every message is
copied all the same, a message or reply of files alone too (with its empty
text), and keeps its place and its thread; in place of its files it carries
only how many there were (`files_not_copied`, answered as `filesNotCopied`),
so the window can say "3 files were not carried over." No name, size, kind
or preview is copied (`packages/db/src/historyCopy.ts`).

Deleting a message marks its files `removing` in the delete's transaction (no
download serves them from then on) and removes their bytes and rows in the
background after the commit (a row started less than a minute before stays,
`removing`, for the sweep to forget).

## Across a rollback of the Worker

A Cron Trigger is a setting of the Worker script, not of a version: Alchemy
rejects one on a version (`Worker.ts` in `@alchemy.run/cloudflare`: "Script-level
settings (routes, domains, crons, …) belong to the parent"). So the
dashboard's **Rollback** to a version from before files (production-deploy.md
§ 9.1) changes the code and bindings but keeps the trigger: it was not
confirmed offline what Cloudflare does then, so assume the worst. The older
code has no scheduled handler, so each hourly run fails with an error in the
Worker's logs, and no sweep runs until the next deploy. Nothing is lost
meanwhile (the rows stay, and the sweep catches up, step 5 above included),
but expect those errors and do not read them as a new fault.

## What a production deploy adds

The plan creates `MessageFilesBucket` (with its lifecycle rule, protected
like the releases bucket), binds it to the Worker `Server`, attaches the Cron
Trigger `23 * * * *` to `Server`, and applies the one message files
migration, `20261130110819_message_files`, before the Worker is uploaded.
The R2 subscription the releases bucket needs covers it; the deploy token's
**Workers R2 Storage** permission covers its creation.

The migration runs in one transaction, so every lock it takes is held until
it commits. Its first `ALTER TABLE "messages" ADD COLUMN` takes an `ACCESS
EXCLUSIVE` lock on `messages` (both new columns have a constant default, so
neither rewrites the table), which keeps every read and write of `messages`
waiting for the rest of the migration. Three statements read all of
`messages` meanwhile: `ADD CONSTRAINT messages_file_count_check` and
`messages_files_not_copied_check` scan it to validate (drizzle-kit cannot
write a check `NOT VALID` with a `VALIDATE` after it), and `CREATE INDEX
messages_deleted_with_files_idx` scans it to build. The two foreign keys of
`message_files` take a `SHARE ROW EXCLUSIVE` lock on `users` and `messages`
and check only the new, empty `message_files`. Production's `messages` is
empty today, so all of it takes no time; on a table with rows, plan the
checks and the index as a custom migration first.

To check after the first deploy (unconfirmed until then): the bucket exists
and is private, its lifecycle rule shows in the dashboard, the Worker shows
the Cron Trigger and its runs log "The message files sweep ran.", and a file
uploaded from the app downloads with the headers above, a range included.

## What it costs, roughly

Unconfirmed until the first deploy, from
[R2 pricing](https://developers.cloudflare.com/r2/pricing/) and
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/):

- **Storage**: $0.015 per GB-month past 10 GB-month free. Unsent uploads are
  gone within about a day.
- **Writes (Class A)**: about 2 + pieces operations per file (start,
  each piece, complete), 1 more with a preview: $4.50 per million past 1
  million a month free. Deletes and aborts are free.
- **Reads (Class B)**: one per download or preview shown: $0.36 per million
  past 10 million a month free. Egress is free.
- **Worker**: one request per piece and per download. The bytes stream
  through the platform's own streams, so CPU time stays small; the Workers
  Paid plan includes 10 million requests and 30 million CPU-milliseconds a
  month. The sweep is 720 runs a month.
