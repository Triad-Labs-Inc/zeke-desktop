import {
  cleanFileName,
  fileNameProblem,
  type FileKind,
  isBlockedFileName,
  type MediaKind,
  maxFileSize,
} from "@zeke/shared/messageFileRules";
import {
  type SlackFileReason,
  slackFileLinkOf,
  slackFilesPerMessage,
} from "@zeke/shared/slackFiles";
import { and, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import { lockChannelRow, stampMessage } from "../channelRowLock.ts";
import { latestChangeOf } from "../latestSequence.ts";
import type { FileObjects } from "../messageFileRows.ts";
import { fileObjectColumns, markedRemoving } from "../messageFileRows.ts";
import {
  type ChannelVisibility,
  messageFiles,
  messages,
  slackFiles,
  slackLinks,
  slackMessages,
  slackWorkspaces,
} from "../schema.ts";
import { findLinkedChannelOfLink, type LinkedChannel } from "./slackLinks.ts";
import { checkStorageTakes } from "../workspaceStorage.ts";
import { uuidShape } from "../workspaces.ts";

/**
 * The Slack files of messages from Slack (`slack_files`; the rules are in
 * `@zeke/shared/slackFiles`). A message from Slack is written at once with
 * its text (`slackMessages.ts`, `slackHistory.ts`), and each of its Slack
 * files gets a row in the same transaction ({@link insertSlackFiles}):
 * `queued` when Zeke can copy it, else `in-slack` with why. The server's
 * file copy (`apps/server/src/slack/slackFiles.ts`) then copies the
 * queued ones, one file a step, on the history queue, so the live queue never
 * waits for bytes. Each copy keeps the order that keeps every stored byte
 * under a row (`messageFiles.ts`):
 *
 * 1. {@link claimSlackFiles} leases the message's due rows.
 * 2. {@link startSlackFileCopy} inserts the `message_files` row,
 *    `uploading`, with no uploader (nobody in Zeke uploaded it) and no
 *    message, before any byte is stored; the store's upload id is recorded
 *    right after ({@link recordSlackFileUpload}). A row left so by a
 *    Worker that stopped is an unsent upload like any other: the files
 *    sweep removes it a day after its start.
 * 3. The server streams Slack's bytes into the store, piece by piece.
 * 4. {@link finishSlackFileCopy} makes it one of the message's files, in
 *    one transaction under the channel's lock: `ready`, attached at the
 *    Slack file's place, the message's `file_count` one more and its
 *    `change` the channel's next, and the Slack file `copied`. A message
 *    deleted meanwhile takes nothing: the file is marked `removing` for
 *    the server to delete its bytes.
 *
 * A file that cannot be copied stays in Slack ({@link settleSlackFile}),
 * which stamps its message so apps read the card's new state. A file
 * deleted in Slack leaves the message ({@link dropSlackFiles}).
 *
 * Exception to design decision 1, as the history copy's: the copy's steps
 * act for nobody, on the ids of our own rows that our own queue message
 * carried, through a {@link LinkedChannel} built only from an active link
 * of a connected workspace (`findLinkedChannelOfLink`); the writes from a
 * Slack event take the event's `LinkedChannel`. Slack's `file_deleted` and
 * `file_unshared` name a file alone: {@link findSlackFileHolders} finds
 * its messages from the workspace whose connected row has the event's
 * team (the event's ids are lookup keys only), and each drop goes through
 * that message's link as above.
 *
 * Lock order (step 15c of the list in the header of `slackConnections.ts`):
 * a message's rows are written in its own transaction, new rows nobody
 * waits for; a copy's finish takes the channel row (2), its `slack_files`
 * row (15c), then the `message_files` row and the message (16). The claim
 * and the settle of a retry take the `slack_files` rows alone.
 *
 * Nothing here logs, or puts in an error, a name, a link or an id.
 */

/** How often a Slack file's copy is tried before it stays in Slack (`unreadable`). */
export const slackFileMaxAttempts = 6;

/** How long a step holds the files it claimed: far longer than one copy. */
const leaseMinutes = 15;

/** How long a queued file may stay due without moving before the hourly sweep sends it again. */
const stuckAfterMinutes = 10;

/** A Slack file of a message, as the server read it from Slack. */
export interface SlackFileInput {
  /** Slack's id of the file (`F…`). */
  readonly slackFileId: string;
  /** The name Slack gave it (`name`, else `title`), made one Zeke takes here. */
  readonly name: string;
  /** Slack's word for its size, `null` when it gave none. */
  readonly size: number | null;
  /** Its Slack address (`permalink`), kept only when it opens Slack. */
  readonly link: string | null;
  /** `null` when Zeke copies it, else why it stays in Slack. */
  readonly stays: SlackFileReason | null;
}

/** `name` as a file name Zeke takes, `file` when nothing of it is left. */
const fileNameOf = (name: string) => {
  const cleaned = cleanFileName(name);
  return fileNameProblem(cleaned) === undefined ? cleaned : "file";
};

/** Slack's file ids: an `F` and letters and digits. */
const slackFileIdShape = /^[A-Z0-9]{2,32}$/;

/**
 * The rows of each message's Slack `files`, in that message's own write's
 * transaction (new rows nobody waits for): one per file, at its place
 * among the message's files, the first {@link slackFilesPerMessage}; a
 * file Zeke would not take whatever its bytes stays in Slack: a program or
 * an installer by its name (`blocked`, first, since such a file is never
 * handed out through Zeke), or one larger than Zeke's limit (`too-large`). Answers the messages with a file `queued`,
 * for the server to hand them to the file copy. One statement.
 */
export const insertSlackFiles = (
  tx: Transaction,
  linked: LinkedChannel,
  entries: ReadonlyArray<{
    readonly messageId: string;
    readonly files: ReadonlyArray<SlackFileInput>;
  }>,
): Effect.Effect<ReadonlyArray<string>, DatabaseError> =>
  Effect.gen(function* () {
    const rows = entries.flatMap(({ messageId, files }) =>
      files
        .filter((file) => slackFileIdShape.test(file.slackFileId))
        .slice(0, slackFilesPerMessage)
        .map((file, position) => {
          const size =
            file.size !== null && Number.isSafeInteger(file.size) && file.size >= 0
              ? file.size
              : null;
          const stays: SlackFileReason | null =
            file.stays ??
            (isBlockedFileName(file.name)
              ? "blocked"
              : size !== null && size > maxFileSize
                ? "too-large"
                : null);
          return {
            workspaceId: linked.workspaceId,
            channelId: linked.channelId,
            messageId,
            position,
            linkId: linked.linkId,
            slackFileId: file.slackFileId,
            name: fileNameOf(file.name),
            size,
            link: file.link === null ? null : slackFileLinkOf(file.link),
            state: stays === null ? ("queued" as const) : ("in-slack" as const),
            reason: stays,
          };
        }),
    );
    if (rows.length === 0) {
      return [];
    }
    yield* tx
      .insert(slackFiles)
      .values(rows)
      .onConflictDoNothing()
      .pipe(Effect.mapError(toDatabaseError));
    return [...new Set(rows.filter((row) => row.state === "queued").map((row) => row.messageId))];
  });

/** A Slack file the copy leased, with what it needs to copy it. */
export interface SlackFileCopy {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly position: number;
  readonly linkId: string;
  readonly slackFileId: string;
  readonly name: string;
  readonly size: number | null;
  /** Its tries so far, this one included. */
  readonly attempts: number;
  /** The row's claim counter at this lease (`claim_seq`): the fence of the copy's steps. */
  readonly claimSeq: number;
}

/**
 * Leases the due `queued` Slack files of message `messageId`, at most
 * `limit`, in their order, held by no other step, of a message not
 * deleted: each takes one more attempt and a lease. One statement by the
 * primary key, which skips rows another step holds.
 */
export const claimSlackFiles = (
  messageId: string,
  limit: number,
): Effect.Effect<ReadonlyArray<SlackFileCopy>, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(messageId) || limit < 1) {
      return [];
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .execute<{
        readonly workspace_id: string;
        readonly channel_id: string;
        readonly message_id: string;
        readonly position: number;
        readonly link_id: string;
        readonly slack_file_id: string;
        readonly name: string;
        readonly size: string | number | null;
        readonly attempts: number;
        readonly claim_seq: string | number;
      }>(
        // The choice is a materialized CTE, read once: a derived table with
        // `limit` and `skip locked` may be read again per row, and would
        // then lease more rows than `limit`.
        sql`with chosen as materialized (
            select due.message_id, due.position from ${slackFiles} as due
            join ${messages} as message
              on message.id = due.message_id and message.channel_id = due.channel_id
                and message.deleted_at is null
            where due.message_id = ${messageId}::uuid
              and due.state = 'queued'
              and due.next_try_at <= now()
              and (due.lease_until is null or due.lease_until < now())
            order by due.position
            limit ${limit}
            for update of due skip locked
          )
          update ${slackFiles} as file
          set attempts = file.attempts + 1,
            claim_seq = file.claim_seq + 1,
            lease_until = now() + make_interval(mins => ${leaseMinutes})
          from chosen
          where file.message_id = chosen.message_id and file.position = chosen.position
          returning file.workspace_id, file.channel_id, file.message_id, file.position,
            file.link_id, file.slack_file_id, file.name, file.size, file.attempts,
            file.claim_seq`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows
      .map((row) => ({
        workspaceId: row.workspace_id,
        channelId: row.channel_id,
        messageId: row.message_id,
        position: row.position,
        linkId: row.link_id,
        slackFileId: row.slack_file_id,
        name: row.name,
        size: row.size === null ? null : Number(row.size),
        attempts: row.attempts,
        claimSeq: Number(row.claim_seq),
      }))
      .toSorted((left, right) => left.position - right.position);
  }).pipe(Effect.withSpan("claimSlackFiles"));

/**
 * The link of a leased Slack file, as `findLinkedChannelOfLink` reads it:
 * a {@link LinkedChannel} while it still receives messages, else why not.
 */
export const findSlackFileLink = (copy: Pick<SlackFileCopy, "linkId">) =>
  findLinkedChannelOfLink(copy.linkId).pipe(Effect.withSpan("findSlackFileLink"));

/** A Zeke message from Slack that holds a Slack file, as Slack's file events reach it. */
export interface SlackFileHolder {
  readonly linkId: string;
  /** The Slack channel of its link. */
  readonly slackChannelId: string;
  /** Its Slack message. */
  readonly slackTs: string;
  /** The Slack ids of its other Slack files, which stay. */
  readonly keep: ReadonlyArray<string>;
}

/** How many messages one Slack file event reaches at most: a file is shared in a few. */
const slackFileHoldersLimit = 100;

/**
 * The messages of Slack file `slackFileId` (Slack's `file_deleted` or
 * `file_unshared`, which name the file alone) in the Zeke workspace whose
 * connected Slack row has team `teamId`, through an active link, at most
 * {@link slackFileHoldersLimit}. The team and the file are lookup keys
 * only (see the top). One statement through `slack_files_slack_file_idx`.
 */
export const findSlackFileHolders = (input: {
  readonly teamId: string;
  readonly slackFileId: string;
}): Effect.Effect<ReadonlyArray<SlackFileHolder>, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (input.teamId === "" || input.slackFileId === "") {
      return [];
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .execute<{
        readonly link_id: string;
        readonly slack_channel_id: string;
        readonly slack_ts: string;
        readonly keep: ReadonlyArray<string> | null;
      }>(
        sql`select file.link_id, link.slack_channel_id, map.slack_ts,
            array(select other.slack_file_id from ${slackFiles} as other
              where other.message_id = file.message_id
                and other.slack_file_id <> ${input.slackFileId}
              order by other.position) as keep
          from ${slackWorkspaces} as team
          join ${slackFiles} as file
            on file.workspace_id = team.workspace_id and file.slack_file_id = ${input.slackFileId}
          join ${slackLinks} as link on link.id = file.link_id and link.status = 'active'
          join ${slackMessages} as map on map.message_id = file.message_id
          where team.slack_team_id = ${input.teamId} and team.status = 'connected'
          limit ${slackFileHoldersLimit}`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => ({
      linkId: row.link_id,
      slackChannelId: row.slack_channel_id,
      slackTs: row.slack_ts,
      keep: row.keep ?? [],
    }));
  }).pipe(Effect.withSpan("findSlackFileHolders"));

/** What {@link startSlackFileCopy} did. */
export type SlackFileCopyStart =
  /** The row is in: its id. */
  | { readonly kind: "started"; readonly fileId: string }
  /** The lease does not hold any more (or the size is not one Zeke takes): nothing written. */
  | { readonly kind: "lost" }
  /** The workspace's file storage cannot take it (`workspaceStorage.ts`): nothing written. */
  | { readonly kind: "pool-full" };

/**
 * Step 2 of the copy (see the top): the `message_files` row of the
 * leased file, `uploading`, of `size` bytes (the size `files.info` said,
 * at most Zeke's limit), with no uploader and no message. It counts
 * toward the workspace's storage from then on, so the storage row is
 * locked and checked first, in the same transaction
 * (`checkStorageTakes`): a file the pool cannot take answers `pool-full`
 * and the caller leaves it in Slack.
 */
export const startSlackFileCopy = (
  copy: SlackFileCopy,
  input: {
    readonly size: number;
    /**
     * The name `files.info` gave, when it gave one (a Slack Connect file's
     * event names none); the row's own otherwise.
     */
    readonly name: string | null;
  },
): Effect.Effect<SlackFileCopyStart, DatabaseError, Database> =>
  Effect.gen(function* () {
    const { size } = input;
    if (!Number.isSafeInteger(size) || size < 1 || size > maxFileSize) {
      return { kind: "lost" } as const;
    }
    const name = input.name === null ? copy.name : fileNameOf(input.name);
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const takes = yield* checkStorageTakes(tx, copy.workspaceId, size).pipe(
          Effect.as(true),
          Effect.catchTag("StoragePoolFull", () => Effect.succeed(false)),
        );
        if (!takes) {
          return { kind: "pool-full" } as const;
        }
        const [row] = yield* tx
          .execute<{ readonly id: string }>(
            sql`insert into ${messageFiles} (workspace_id, channel_id, uploader_user_id, name, size)
              select ${copy.workspaceId}::uuid, ${copy.channelId}::uuid, null, ${name}, ${size}
              where exists (
                select 1 from ${slackFiles} as file
                where file.message_id = ${copy.messageId}::uuid and file.position = ${copy.position}
                  and file.state = 'queued' and file.lease_until > now()
                  and file.claim_seq = ${copy.claimSeq}
              )
              returning id`,
            "objects",
          )
          .pipe(Effect.mapError(toDatabaseError));
        return row === undefined
          ? ({ kind: "lost" } as const)
          : ({ kind: "started", fileId: row.id } as const);
      }),
    );
  }).pipe(Effect.withSpan("startSlackFileCopy"));

/** A copied file's row: no uploader, in the copy's channel. */
const copiedRow = (copy: SlackFileCopy, fileId: string) =>
  and(
    eq(messageFiles.workspaceId, copy.workspaceId),
    eq(messageFiles.channelId, copy.channelId),
    eq(messageFiles.id, fileId),
    isNull(messageFiles.uploaderUserId),
  );

/**
 * Records the store's id of the upload just started for the copy's row,
 * while it is still `uploading` with none: `false` when it was removed
 * meanwhile, and the server then aborts the store's upload itself.
 */
export const recordSlackFileUpload = (
  copy: SlackFileCopy,
  input: { readonly fileId: string; readonly uploadId: string },
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .update(messageFiles)
      .set({ uploadId: input.uploadId })
      .where(
        and(
          copiedRow(copy, input.fileId),
          eq(messageFiles.status, "uploading"),
          isNull(messageFiles.uploadId),
        ),
      )
      .returning({ id: messageFiles.id })
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length === 1;
  }).pipe(Effect.withSpan("recordSlackFileUpload"));

/**
 * Marks the copy's row `removing` (a copy that failed or found its
 * message gone), so no read serves it and the server deletes what it
 * stored; answers what the store may hold for it. One statement.
 */
export const removeSlackFileCopy = (
  copy: SlackFileCopy,
  fileId: string,
): Effect.Effect<ReadonlyArray<FileObjects>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .update(messageFiles)
      .set(markedRemoving)
      .where(
        and(
          copiedRow(copy, fileId),
          isNull(messageFiles.messageId),
          sql`${messageFiles.status} <> 'removing'`,
        ),
      )
      .returning(fileObjectColumns)
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("removeSlackFileCopy"));

/** Where a message is, for the server to tell its room. */
export interface SlackFilePlace {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly visibility: ChannelVisibility;
}

/** What {@link finishSlackFileCopy} did. */
export type SlackFileFinished =
  /** One of the message's files now: the message took `change`. */
  | { readonly kind: "copied"; readonly change: number; readonly place: SlackFilePlace }
  /** The message was deleted meanwhile: the file is `removing`, `removed` for the server to delete. */
  | { readonly kind: "gone"; readonly removed: ReadonlyArray<FileObjects> }
  /** The lease ended (another step has the file), or the row moved: nothing changed. */
  | { readonly kind: "lost" };

/**
 * Step 4 of the copy (see the top), in one transaction under the
 * channel's lock: the stored file becomes one of the message's files, at
 * the Slack file's place, with its kind read from its bytes, its width
 * and height read from its header, and a preview the server stored (at
 * the row's first preview key) or none.
 */
export const finishSlackFileCopy = (
  copy: SlackFileCopy,
  input: {
    readonly fileId: string;
    readonly kind: FileKind | null;
    /** Its media kind, read from its bytes: never beside an image `kind`. */
    readonly media?: MediaKind | null;
    readonly width: number | null;
    readonly height: number | null;
    readonly preview: { readonly size: number; readonly kind: "png" | "jpeg" | "webp" } | null;
  },
): Effect.Effect<SlackFileFinished, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const visibility = yield* lockChannelRow(tx, copy.workspaceId, copy.channelId);
        const [held] = yield* tx
          .select({ position: slackFiles.position })
          .from(slackFiles)
          .where(
            and(
              eq(slackFiles.messageId, copy.messageId),
              eq(slackFiles.position, copy.position),
              eq(slackFiles.state, "queued"),
              sql`${slackFiles.leaseUntil} > now()`,
              // Still this step's lease: a step that outlived it writes nothing.
              eq(slackFiles.claimSeq, copy.claimSeq),
            ),
          )
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (held === undefined || visibility === null) {
          return { kind: "lost" } as const;
        }
        const [message] = yield* tx
          .select({ deletedAt: messages.deletedAt, fileCount: messages.fileCount })
          .from(messages)
          .where(
            and(
              eq(messages.workspaceId, copy.workspaceId),
              eq(messages.channelId, copy.channelId),
              eq(messages.id, copy.messageId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (message === undefined || message.deletedAt !== null) {
          const removed = yield* tx
            .update(messageFiles)
            .set(markedRemoving)
            .where(and(copiedRow(copy, input.fileId), isNull(messageFiles.messageId)))
            .returning(fileObjectColumns)
            .pipe(Effect.mapError(toDatabaseError));
          yield* tx
            .delete(slackFiles)
            .where(
              and(eq(slackFiles.messageId, copy.messageId), eq(slackFiles.position, copy.position)),
            )
            .pipe(Effect.mapError(toDatabaseError));
          return { kind: "gone", removed } as const;
        }
        const width = isSide(input.width) && isSide(input.height) ? input.width : null;
        const height = width === null ? null : input.height;
        const attached = yield* tx
          .update(messageFiles)
          .set({
            status: "ready",
            kind: input.kind,
            mediaKind: input.kind === null ? (input.media ?? null) : null,
            width: input.kind === null ? null : width,
            height: input.kind === null ? null : height,
            previewSize: input.kind === null ? null : (input.preview?.size ?? null),
            previewKind: input.kind === null ? null : (input.preview?.kind ?? null),
            previewNumber: input.kind === null || input.preview === null ? null : 1,
            previewWrites: input.kind === null || input.preview === null ? 0 : 1,
            uploadId: null,
            pieces: sql`'{}'::jsonb`,
            messageId: copy.messageId,
            position: copy.position,
            attachedAt: sql`now()`,
          })
          .where(
            and(
              copiedRow(copy, input.fileId),
              eq(messageFiles.status, "uploading"),
              isNull(messageFiles.messageId),
            ),
          )
          .returning({ id: messageFiles.id })
          .pipe(Effect.mapError(toDatabaseError));
        if (attached.length === 0) {
          return { kind: "lost" } as const;
        }
        const [stamped] = yield* tx
          .update(messages)
          .set({
            fileCount: sql`${messages.fileCount} + 1`,
            change: sql`${latestChangeOf(copy.workspaceId, copy.channelId)} + 1`,
          })
          .where(
            and(
              eq(messages.workspaceId, copy.workspaceId),
              eq(messages.channelId, copy.channelId),
              eq(messages.id, copy.messageId),
            ),
          )
          .returning({ change: messages.change })
          .pipe(Effect.mapError(toDatabaseError));
        yield* tx
          .update(slackFiles)
          .set({ state: "copied", fileId: input.fileId, leaseUntil: null })
          .where(
            and(eq(slackFiles.messageId, copy.messageId), eq(slackFiles.position, copy.position)),
          )
          .pipe(Effect.mapError(toDatabaseError));
        return {
          kind: "copied",
          change: stamped?.change ?? 0,
          place: { workspaceId: copy.workspaceId, channelId: copy.channelId, visibility },
        } as const;
      }),
    );
  }).pipe(Effect.withSpan("finishSlackFileCopy"));

/** Whether `side` is a width or height the `message_files` checks take. */
const isSide = (side: number | null): side is number =>
  side !== null && Number.isInteger(side) && side >= 1 && side <= 65_535;

/** How a copy that did not land ends this time. */
export type SlackFileSettle =
  /** Try again in `delaySeconds`; `counted` false gives the attempt back (a wait, not a failure). */
  | { readonly kind: "retry"; readonly delaySeconds: number; readonly counted: boolean }
  /** It stays in Slack, for `reason`. */
  | { readonly kind: "in-slack"; readonly reason: SlackFileReason };

/** What {@link settleSlackFile} did. */
export type SlackFileSettled =
  | { readonly kind: "queued"; readonly delaySeconds: number }
  /** In Slack now: its message took `change`, so apps read its card again. */
  | { readonly kind: "in-slack"; readonly change: number; readonly place: SlackFilePlace }
  | { readonly kind: "unchanged" };

/**
 * Settles a leased file whose copy did not land: a retry waits (a try
 * that counted and was the last one leaves it in Slack, `unreadable`); a
 * file that stays in Slack is `in-slack`, and its message is stamped with
 * the channel's next change under the channel's lock, so apps read the
 * card's new state.
 */
export const settleSlackFile = (
  copy: SlackFileCopy,
  outcome: SlackFileSettle,
): Effect.Effect<SlackFileSettled, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const key = and(
      eq(slackFiles.messageId, copy.messageId),
      eq(slackFiles.position, copy.position),
      eq(slackFiles.state, "queued"),
      // Only this lease's: `claim_seq` moves up at every claim, never down.
      eq(slackFiles.claimSeq, copy.claimSeq),
    );
    if (outcome.kind === "retry" && (!outcome.counted || copy.attempts < slackFileMaxAttempts)) {
      const delay = Math.min(Math.max(Math.ceil(outcome.delaySeconds), 1), 24 * 60 * 60);
      yield* drizzle
        .update(slackFiles)
        .set({
          attempts: outcome.counted
            ? sql`${slackFiles.attempts}`
            : sql`greatest(${slackFiles.attempts} - 1, 0)`,
          nextTryAt: sql`now() + make_interval(secs => ${delay})`,
          leaseUntil: null,
        })
        .where(key)
        .pipe(Effect.mapError(toDatabaseError));
      return { kind: "queued", delaySeconds: delay } as const;
    }
    const reason: SlackFileReason = outcome.kind === "in-slack" ? outcome.reason : "unreadable";
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const visibility = yield* lockChannelRow(tx, copy.workspaceId, copy.channelId);
        const settled = yield* tx
          .update(slackFiles)
          .set({ state: "in-slack", reason, leaseUntil: null })
          .where(key)
          .returning({ position: slackFiles.position })
          .pipe(Effect.mapError(toDatabaseError));
        if (settled.length === 0 || visibility === null) {
          return { kind: "unchanged" } as const;
        }
        const change = yield* stampMessage(tx, copy, { onlyShown: true });
        return change === null
          ? ({ kind: "unchanged" } as const)
          : ({
              kind: "in-slack",
              change,
              place: { workspaceId: copy.workspaceId, channelId: copy.channelId, visibility },
            } as const);
      }),
    );
  }).pipe(Effect.withSpan("settleSlackFile"));

/**
 * When message `messageId`'s next Slack file to copy is due: `0` for now,
 * the seconds until the earliest one backing off is, or `null` when none
 * is left. The step hands the message on now, comes back then, or ends.
 * One range of the primary key.
 */
export const slackFilesDueIn = (
  messageId: string,
): Effect.Effect<number | null, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(messageId)) {
      return null;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .execute<{ readonly seconds: string | number | null }>(
        sql`select ceil(extract(epoch from (min(greatest(next_try_at,
            coalesce(lease_until, next_try_at))) - now()))) as seconds
          from ${slackFiles}
          where message_id = ${messageId}::uuid and state = 'queued'`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined || row.seconds === null) {
      return null;
    }
    return Math.max(Number(row.seconds), 0);
  }).pipe(Effect.withSpan("slackFilesDueIn"));

/**
 * The messages whose Slack files have waited due for a while without a
 * step (a queue message lost to a deploy), the longest waiting first, at
 * most `limit`:
 * the hourly sweep hands them to the file copy again. Through
 * `slack_files_due_idx`. `onlyWorkspaceIds` keeps it to those workspaces
 * (tests share one Postgres).
 */
export const listStuckSlackFiles = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const only = (input.onlyWorkspaceIds ?? []).filter((id) => uuidShape.test(id));
    const rows = yield* (
      drizzle
        .select({ messageId: slackFiles.messageId })
        .from(slackFiles)
        .where(
          and(
            eq(slackFiles.state, "queued"),
            sql`${slackFiles.nextTryAt} < now() - make_interval(mins => ${stuckAfterMinutes})`,
            sql`(${slackFiles.leaseUntil} is null or ${slackFiles.leaseUntil} < now())`,
            input.onlyWorkspaceIds === undefined
              ? undefined
              : only.length === 0
                ? sql`false`
                : inArray(slackFiles.workspaceId, only),
          ),
        )
        .groupBy(slackFiles.messageId)
        // The longest waiting first, through `slack_files_due_idx`.
        .orderBy(sql`min(${slackFiles.nextTryAt})`)
        .limit(input.limit)
        .pipe(Effect.mapError(toDatabaseError))
    );
    return rows.map((row) => row.messageId);
  }).pipe(Effect.withSpan("listStuckSlackFiles"));

/**
 * Inside a write from a Slack event that holds the channel's lock: the
 * Slack files of message `messageId` that its Slack message no longer
 * carries (`keep`: the ids it still has) leave it. A copied one is marked
 * `removing` and leaves the message's `file_count`; the others' rows go.
 * Answers how many rows left and what the store may hold for the copied
 * ones, for the server to delete after the commit. At most three
 * statements, through the primary keys.
 */
export const dropSlackFilesOf = (
  tx: Transaction,
  place: { readonly workspaceId: string; readonly channelId: string },
  messageId: string,
  keep: ReadonlyArray<string>,
): Effect.Effect<
  { readonly left: number; readonly removed: ReadonlyArray<FileObjects> },
  DatabaseError
> =>
  Effect.gen(function* () {
    const gone = yield* tx
      .delete(slackFiles)
      .where(
        and(
          eq(slackFiles.messageId, messageId),
          keep.length === 0 ? undefined : notInArray(slackFiles.slackFileId, [...keep]),
        ),
      )
      .returning({ fileId: slackFiles.fileId })
      .pipe(Effect.mapError(toDatabaseError));
    const copied = gone.flatMap((row) => (row.fileId === null ? [] : [row.fileId]));
    if (copied.length === 0) {
      return { left: gone.length, removed: [] };
    }
    const removed = yield* tx
      .update(messageFiles)
      .set(markedRemoving)
      .where(
        and(
          eq(messageFiles.workspaceId, place.workspaceId),
          eq(messageFiles.channelId, place.channelId),
          eq(messageFiles.messageId, messageId),
          inArray(messageFiles.id, copied),
          sql`${messageFiles.status} <> 'removing'`,
        ),
      )
      .returning(fileObjectColumns)
      .pipe(Effect.mapError(toDatabaseError));
    if (removed.length > 0) {
      yield* tx
        .update(messages)
        .set({ fileCount: sql`greatest(${messages.fileCount} - ${removed.length}, 0)` })
        .where(
          and(
            eq(messages.workspaceId, place.workspaceId),
            eq(messages.channelId, place.channelId),
            eq(messages.id, messageId),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));
    }
    return { left: gone.length, removed };
  });
