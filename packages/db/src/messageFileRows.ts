import {
  type FileKind,
  type MediaKind,
  mediaKindsWithDuration,
  type PreviewKind,
  unsentUploadLifetimeHours,
} from "@zeke/shared/messageFileRules";
import { canPostInChannel } from "@zeke/shared/workspacePermissions";
import { and, eq, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import type { ChannelAccess } from "./channels.ts";
import { messageFiles } from "./schema.ts";
import { uuidShape, WorkspaceRoleNotAllowed } from "./workspaces.ts";

/**
 * What the operations on message files share (`messageFiles.ts` says the
 * rules and why nothing is orphaned): how long an unsent upload lives,
 * the errors, the shapes the server reads, and the column sets and
 * scopes every statement repeats. For the three files of operations
 * beside it; nothing outside `packages/db` imports it.
 */

/** How long an unsent upload is kept: a day after it was started. */
export const unsentFileLifetimeHours = unsentUploadLifetimeHours;

/**
 * How long a row of an unsent upload stays `removing` before it is
 * forgotten: longer than any request that checked it before it was marked
 * can still be storing bytes for it (see `messageFiles.ts`).
 */
export const removalGraceMinutes = 60;

/** The file is not one this person may act on here; one error for every case. */
export class MessageFileNotFound extends Schema.TaggedError<
  MessageFileNotFound,
  { readonly brand: unique symbol }
>()("MessageFileNotFound", {}) {}

/**
 * The person's own upload is not at the step asked for:
 *
 * - `not-uploading`: a piece, a preview or completing an upload already
 *   complete;
 * - `still-uploading`: sending a message with an upload not complete.
 */
export class MessageFileNotReady extends Schema.TaggedError<
  MessageFileNotReady,
  { readonly brand: unique symbol }
>()("MessageFileNotReady", {
  reason: Schema.Literals(["not-uploading", "still-uploading"]),
}) {}

/**
 * The person's own upload took as many writes of its pieces, or of its
 * preview, as it may (`fileWritesPerPiece`, `maxPreviewWrites`).
 */
export class FileWritesUsedUp extends Schema.TaggedError<
  FileWritesUsedUp,
  { readonly brand: unique symbol }
>()("FileWritesUsedUp", {}) {}

/** The person started too many uploads in the last minute, or has too many open. */
export class UploadLimitReached extends Schema.TaggedError<
  UploadLimitReached,
  { readonly brand: unique symbol }
>()("UploadLimitReached", { reason: Schema.Literals(["per-minute", "open"]) }) {}

/** What the store holds, or may hold, for a file: removed through its ids alone. */
export interface FileObjects {
  readonly workspaceId: string;
  readonly fileId: string;
  /** The store's unfinished upload, to abort; `null` when none was recorded or it completed. */
  readonly uploadId: string | null;
}

/**
 * What a file of a media kind is: its kind, and the length (a video's or a
 * sound's) or the pages (a PDF's) its uploader said, `null` for none or
 * for a kind that has none.
 */
export interface FileMedia {
  readonly kind: MediaKind;
  readonly durationMillis: number | null;
  readonly pages: number | null;
}

/** A file as a message carries it (`MessageFile` in `@zeke/shared`). */
export interface MessageFileDetails {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly kind: FileKind | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly hasPreview: boolean;
  /** A video, a sound or a PDF; `null` for any other file, images included. */
  readonly media: FileMedia | null;
}

/**
 * A row's media as a message carries it: the length only for a kind that
 * has one, the pages only for a PDF, so a claim the first piece did not
 * clear (a Worker from before media completed the upload) never shows.
 */
export const fileMediaOf = (row: {
  readonly mediaKind: MediaKind | null;
  readonly durationMs: number | null;
  readonly pageCount: number | null;
}): FileMedia | null =>
  row.mediaKind === null
    ? null
    : {
        kind: row.mediaKind,
        durationMillis: mediaKindsWithDuration.includes(row.mediaKind) ? row.durationMs : null,
        pages: row.mediaKind === "pdf" ? row.pageCount : null,
      };

/** An upload as its uploader's steps need it. */
export interface OwnUpload {
  readonly fileId: string;
  readonly size: number;
  readonly kind: FileKind | null;
  /** Its media kind, as its first piece showed it; `null` before it, and for any other file. */
  readonly media: MediaKind | null;
  readonly status: "uploading" | "ready";
  readonly uploadId: string | null;
  /** The tag the store answered for each piece stored, by piece number. */
  readonly pieces: ReadonlyMap<number, string>;
}

/** A file someone may read, as the download needs it. */
export interface ReadableFile {
  readonly fileId: string;
  readonly name: string;
  readonly size: number;
  readonly kind: FileKind | null;
  /** Its media kind, served with its own `content-type`; `null` for any other file. */
  readonly media: MediaKind | null;
  /** The preview's size, kind and which write of it is stored, `null` with none. */
  readonly preview: {
    readonly size: number;
    readonly kind: PreviewKind;
    readonly number: number;
  } | null;
}

/** What every removal writes first: the row is `removing`, from now. */
export const markedRemoving = { status: "removing", removingAt: sql`now()` } as const;

/** The columns of {@link FileObjects}: what a removal needs of a row. */
export const fileObjectColumns = {
  workspaceId: messageFiles.workspaceId,
  fileId: messageFiles.id,
  uploadId: messageFiles.uploadId,
};

/** The scope every statement about one person's files in one channel shares. */
export const inChannel = (access: ChannelAccess) =>
  and(
    eq(messageFiles.workspaceId, access.workspaceId),
    eq(messageFiles.channelId, access.channelId),
  );

/** The person's own row of `fileId` in the channel. */
export const ownFile = (access: ChannelAccess, fileId: string) =>
  and(
    inChannel(access),
    eq(messageFiles.id, fileId),
    eq(messageFiles.uploaderUserId, access.userId),
  );

/** Refuses someone who may not post in the channel, with the send's refusal. */
export const checkCanPost = (access: ChannelAccess) =>
  canPostInChannel({ isInChannel: access.isInChannel, isArchived: access.isArchived })
    ? Effect.void
    : Effect.fail(new WorkspaceRoleNotAllowed());

export const checkFileId = (fileId: string) =>
  uuidShape.test(fileId) ? Effect.void : Effect.fail(new MessageFileNotFound());

/** The columns of a file as a message carries it. */
export const fileColumns = {
  id: messageFiles.id,
  name: messageFiles.name,
  size: messageFiles.size,
  kind: messageFiles.kind,
  mediaKind: messageFiles.mediaKind,
  width: messageFiles.width,
  height: messageFiles.height,
  durationMs: messageFiles.durationMs,
  pageCount: messageFiles.pageCount,
  previewSize: messageFiles.previewSize,
};

export const toFileDetails = (row: {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly kind: FileKind | null;
  readonly mediaKind: MediaKind | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly durationMs: number | null;
  readonly pageCount: number | null;
  readonly previewSize: number | null;
}): MessageFileDetails => ({
  id: row.id,
  name: row.name,
  size: row.size,
  kind: row.kind,
  width: row.width,
  height: row.height,
  hasPreview: row.previewSize !== null,
  media: fileMediaOf(row),
});
