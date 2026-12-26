import { Schema } from "effect";
import { ChannelId } from "./Channels.ts";
import { AccountId } from "./DesktopAccounts.ts";
import { MessageCaption, MessageDraftId, MessageId } from "./Messages.ts";
import { FileKind } from "./MessageFiles.ts";
import {
  maxFilesPerMessage,
  maxImageSide,
  maxMediaDurationMillis,
  maxPdfPages,
  mediaKinds,
} from "./messageFileRules.ts";
import { WorkspaceId } from "./Workspaces.ts";

/**
 * The files attached in the message boxes of the desktop window, as the
 * main process holds them for each draft, and what the window may ask of
 * them. The main process reads the files, uploads them and sends them; the
 * window never holds a sign-in token and never names a path.
 *
 * A file uploads as soon as it is attached, before the message is sent
 * (the steps are the header of `MessageFiles.ts`). The attachments live in
 * memory only, with the draft, per channel and per thread's text box: a
 * quit forgets them. Their uploads are recorded on this computer until
 * sent or removed, so what a quit, a crash or a sign-out left is removed
 * on the server at the next start; its sweep removes what is left a day
 * after they started.
 */

/**
 * The text box a draft belongs to: a channel's, or, with
 * `parentMessageId`, the reply box of that thread in the channel. The
 * window's own draft key (`draftKeyOf`) names the same four values.
 */
export const DraftPlace = Schema.Struct({
  accountId: AccountId,
  workspaceId: WorkspaceId,
  channelId: ChannelId,
  parentMessageId: Schema.NullOr(MessageId),
});

export type DraftPlace = typeof DraftPlace.Type;

/**
 * Where one attachment stands.
 *
 * - `too-large`: over `maxFileSize`; never uploaded. It shows its size
 *   and the limit as its `problem` and blocks Send until it is removed.
 * - `blocked`: a program or an installer (`isBlockedFileName` by its
 *   name, or the server refused its bytes with `FileTypeBlocked`); never
 *   uploaded, or its upload removed, with no Try again. It blocks Send
 *   until it is removed, as `too-large` does.
 * - `waiting`: not uploading now: it waits its turn, for the connection
 *   (`DraftAttachmentsView.offline`), for the account's sign-in to be
 *   confirmed, or for the server's limit on uploads to pass; it starts by
 *   itself.
 * - `uploading`: on its way; `uploadedBytes` says how far.
 * - `ready`: on the server, ready to send.
 * - `failed`: the upload stopped; `problem` says why, and Try again
 *   (`retryAttachment`) starts it again. The workspace's file storage
 *   full is one such stop (`DraftAttachmentsView.storageFull`).
 */
export const AttachmentStatus = Schema.Literals([
  "too-large",
  "blocked",
  "waiting",
  "uploading",
  "ready",
  "failed",
]);

export type AttachmentStatus = typeof AttachmentStatus.Type;

/** One attachment of a draft, as the window draws it in the box's tray. */
export const AttachmentView = Schema.Struct({
  /** Made by the main process; the window names the attachment by it. */
  id: Schema.String,
  /** The file's name as the computer gave it: draw it as plain text. */
  name: Schema.String,
  size: Schema.Int,
  /**
   * What the file's first bytes say it is, when they say it is an image
   * of one of the four kinds the server shows inline; `null` for any
   * other file. The server decides again from the bytes it receives. The
   * window draws an image tile for one, a file tile for the rest.
   */
  kind: Schema.NullOr(FileKind),
  /**
   * What the file's first bytes say it is, when they say a video, a sound
   * or a PDF (`detectMediaKind`); `null` for an image or any other file.
   * The window reads a video's poster and length before its upload starts.
   */
  media: Schema.NullOr(Schema.Literals(mediaKinds)),
  status: AttachmentStatus,
  /** How many of its bytes the server holds, for the progress: 0 to `size`. */
  uploadedBytes: Schema.Int,
  /** Why it is `too-large` or `failed`, as a sentence for people; `null` otherwise. */
  problem: Schema.NullOr(Schema.String),
  /**
   * Whether the tile offers Try again: a `failed` upload, unless only
   * removing the file and adding it again helps ("This file needs adding
   * again.": its upload grew old and the file changed on the disk).
   */
  canRetry: Schema.Boolean,
  /**
   * Whether the main process waits for the window's preview of this
   * image or video (`setAttachmentPreview`) before it starts the upload:
   * the window makes one from the image's bytes (a video's poster, with
   * its length, from its player) and calls it, or calls it with no
   * preview when it cannot. The main process waits a few seconds at most.
   */
  wantsPreview: Schema.Boolean,
});

export type AttachmentView = typeof AttachmentView.Type;

/**
 * A send waiting for its files: the person pressed Send while some were
 * still uploading. The message is queued, with this id, as soon as they
 * are all ready; meanwhile the box takes no other send. When it ends,
 * `sendEnded` says how. Its text is not here: the main process holds the
 * text as sent (names as tokens), and the window keeps what the person
 * typed and shows that.
 */
export const AttachmentsSendingView = Schema.Struct({
  clientMessageId: Schema.String,
});

export type AttachmentsSendingView = typeof AttachmentsSendingView.Type;

/**
 * How the draft's last send that waited for its files ended: `queued`,
 * the message is in the send queue with its files (the box clears its
 * text, as after any send); otherwise an upload failed or was removed, and
 * its files are back in the tray with the problem. It stays until the
 * window has taken it (`clearAttachmentsSendEnded`) or the box sends again.
 */
export const AttachmentsSendEndedView = Schema.Struct({
  clientMessageId: Schema.String,
  queued: Schema.Boolean,
});

export type AttachmentsSendEndedView = typeof AttachmentsSendEndedView.Type;

/** One text box's attachments. Only drafts that hold something are listed. */
export const DraftAttachmentsView = Schema.Struct({
  draft: DraftPlace,
  /** In the order attached, at most `maxFilesPerMessage`. */
  attachments: Schema.Array(AttachmentView),
  /**
   * What the last add left out, as a sentence ("A message holds up to 10
   * files. 2 were not added.", "Folders and packages cannot be added."), until the
   * window dismisses it (`dismissAttachmentNotice`) or the next add.
   */
  notice: Schema.NullOr(Schema.String),
  /**
   * Whether the account cannot reach the server for uploads right now:
   * the window says "You are offline. Files are added once you are back;
   * text still sends later." Its attachments wait and start by themselves.
   */
  offline: Schema.Boolean,
  /**
   * Whether Send may send these files now, or wait for them: none is
   * `too-large` or `failed`, and no send waits already.
   */
  canSend: Schema.Boolean,
  /**
   * Whether an upload of this draft was refused because the workspace's
   * file storage is full (`StoragePoolFull`): the window says so under
   * the box (`storagePoolFullSentence`, with the workspace's name and
   * "contact Zeke" as a link). The file shows `failed`, with Try again.
   */
  storageFull: Schema.Boolean,
  sending: Schema.NullOr(AttachmentsSendingView),
  sendEnded: Schema.NullOr(AttachmentsSendEndedView),
});

export type DraftAttachmentsView = typeof DraftAttachmentsView.Type;

/** Every draft's attachments, pushed to the window whenever one changes. */
export const AttachmentsView = Schema.TaggedStruct("AttachmentsView", {
  drafts: Schema.Array(DraftAttachmentsView),
});

export type AttachmentsView = typeof AttachmentsView.Type;
export type AttachmentsViewEncoded = typeof AttachmentsView.Encoded;

/**
 * What became of a send with files.
 *
 * - `queued`: every file was ready: the message is in the send queue, as
 *   a text-only send's `queued`; the box clears its draft.
 * - `waiting-for-files`: some files are still uploading: the message is
 *   queued once they are ready (`DraftAttachmentsView.sending`).
 * - `has-problems`: a file is `too-large` or `failed`; nothing was sent.
 * - `nothing-to-send`: no text and none of the named files is in the draft.
 * - `busy`: a send of this draft waits for its files already.
 * - `queue-full`, `not-on-screen`, `not-valid`: as for a text-only send.
 */
export const AttachmentsSendOutcome = Schema.Literals([
  "queued",
  "waiting-for-files",
  "has-problems",
  "nothing-to-send",
  "busy",
  "queue-full",
  "not-on-screen",
  "not-valid",
]);

export type AttachmentsSendOutcome = typeof AttachmentsSendOutcome.Type;

/** The answer to a send with files: what became of it, the message's id when it was taken, and the view. */
export const AttachmentsSendAnswer = Schema.Struct({
  outcome: AttachmentsSendOutcome,
  clientMessageId: Schema.NullOr(Schema.String),
  view: AttachmentsView,
});

export type AttachmentsSendAnswer = typeof AttachmentsSendAnswer.Type;
export type AttachmentsSendAnswerEncoded = typeof AttachmentsSendAnswer.Encoded;

/** A send with files: the draft, its text (empty is allowed with files) and the attachments the window shows. */
export const AttachmentsSendRequest = Schema.Struct({
  draft: DraftPlace,
  text: MessageCaption,
  /**
   * The ids of the attachments the window shows in the tray, in order.
   * Only those still in the draft are sent, so a file removed a moment
   * before never goes; one added after the press waits for the next send.
   */
  attachmentIds: Schema.Array(Schema.String).check(Schema.isMaxLength(maxFilesPerMessage)),
  /** For a thread's reply box, the "Also send to" checkbox; `false` in a channel's box. */
  alsoInChannel: Schema.Boolean,
  /** The kept draft the text was written as, which goes with the message. */
  draftId: Schema.optionalKey(Schema.NullOr(MessageDraftId)),
});

export type AttachmentsSendRequest = typeof AttachmentsSendRequest.Type;

/** A video's length as the window's player read it, in milliseconds. */
export const MediaDuration = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(maxMediaDurationMillis),
);

/** A PDF's number of pages as the window's reader counted it. */
export const PdfPageCount = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(maxPdfPages),
);

/** An image's width or height as the window decoded it, for layout only. */
export const ImageSide = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(maxImageSide),
);
