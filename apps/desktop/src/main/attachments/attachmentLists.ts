import {
  ChannelNotFound,
  type DraftPlace,
  FileNotFound,
  FileNotReady,
  FileTypeBlocked,
  fileTypeBlockedSentence,
  type AttachmentsView,
  type DraftAttachmentsView,
  type MessageFile,
  NotSignedIn,
  StoragePoolFull,
  TooManyFileWrites,
  TooManyOpenUploads,
  TooManyUploads,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import { draftKeyOf } from "@zeke/shared/draftKeys";
import { formatFileSize, maxFileSizeWords } from "@zeke/shared/fileSizes";
import {
  type FileKind,
  filePieceSize,
  isBlockedFileName,
  type MediaKind,
  mediaFamilyOf,
  mediaKindsWithPreview,
  maxFileSize,
  maxFilesPerMessage,
  maxOpenUploads,
  pieceLengthOf,
  piecesOf,
  storeMinPieceSize,
  uploadRefreshAfterHours,
} from "@zeke/shared/messageFileRules";
import type { OpenUpload } from "../cache/cacheDatabase.ts";
import type { UnsentMessage } from "../cache/unsentMessages.ts";
import { type FileCallFailure, ServerUnreachable } from "../ServerApi.ts";

/**
 * The rules of the files attached in the message boxes, as pure functions.
 * `Attachments` runs them; the state is in memory only.
 *
 * - A draft is one text box: a channel's, or a thread's reply box
 *   ({@link draftKeyOf}, the one key of a box, which the window uses
 *   too). It holds at most `maxFilesPerMessage` attachments, in
 *   the order attached; a file past that is not added, and counted, so the
 *   window can say "A message holds up to 10 files. 2 were not added."
 *   ({@link withAdded}). A file over `maxFileSize` is kept as `too-large`
 *   and counts toward the 10: it shows in the tray with its problem, is
 *   never uploaded, and blocks Send until it is removed. A program or an
 *   installer by its name (`isBlockedFileName`) is kept the same way as
 *   `blocked`; one whose bytes the server refuses (`FileTypeBlocked`)
 *   turns `blocked` too, its upload removed by the server, with no Try
 *   again.
 * - A file uploads as soon as it is attached (`waiting` for its turn, then
 *   `uploading`), at most {@link uploadsAtOnce} at a time over the whole
 *   app, each one piece at a time, in order. The progress moves a piece at
 *   a time.
 * - What a failed call means for the upload is decided in one place
 *   ({@link classifyUploadFailure}): no connection, a timeout, or the
 *   server busy (a 502, 503, 504, or a 429 without our tag) keeps the
 *   attachment `waiting` for the connection, and it goes on by itself, from
 *   the first piece the server does not hold yet; `TooManyUploads` waits
 *   {@link tooManyUploadsPause} and starts again (`TooManyOpenUploads`,
 *   which waiting does not clear, is `failed` with its own sentence, and
 *   so is `StoragePoolFull`, the workspace's file storage full: its draft
 *   says so under the box, `storageFull`, and Try again starts it again
 *   once files were deleted); a 401 waits for the
 *   account's sign-in, which `Accounts` checks; the server no longer
 *   holding the upload (`FileNotFound`, `FileNotReady`: removed or swept)
 *   starts it again from nothing, once, and so does a piece refused for
 *   too many writes (`TooManyFileWrites`: the upload is removed first);
 *   a second time it is `failed`, "Upload failed." (a completion whose answer was
 *   lost is not that: completing again answers the file while it is not
 *   sent); a channel or workspace gone takes the draft away; anything else
 *   is `failed`, "Upload failed." (or "You can't add files
 *   here." for a 403), and Try again goes on from the first piece the
 *   server does not hold. A file that changed or went away on the disk
 *   during its upload is `failed` too, and Try again reads it again.
 * - An image (its first bytes say one of the four kinds the server shows
 *   inline) waits for the window's preview before its upload starts, at
 *   most {@link previewWaitMillis}: the window decodes the image and hands
 *   over a small preview with the image's width and height, or says it has
 *   none. The width and height go with the start; the preview after piece
 *   1 and before the upload is completed, which is when the server takes
 *   one. A preview that arrives later than that is dropped, and so is one
 *   the server refuses (`TooManyFileWrites` included): the file completes
 *   without it.
 * - Send names the attachments the window shows; only those still in the
 *   draft go ({@link sendableIds}), so a file removed a moment before never
 *   goes. With every one `ready`, the message is queued at once; with some
 *   still uploading, the send waits for them ({@link sendReadiness}) and
 *   the box takes no other send meanwhile; a file of it that fails, or is
 *   removed, ends the wait and the files stay in the tray with the problem.
 *   A file `too-large`, `blocked` or `failed` stops Send ({@link canSendDraft}).
 * - The server removes an upload never sent a day after it started, so an
 *   upload of a draft left open longer would fail at Send ("Its files are
 *   no longer on the server"). Each upload keeps when it started
 *   (`startedAt`); before a send, and every {@link uploadRefreshCheckMillis},
 *   a file whose upload is older than `uploadRefreshAfterHours`
 *   ({@link isUploadAging}) is uploaded again from its path or its pasted
 *   bytes, and the old upload removed ({@link withUploadAgain}); a send
 *   waits for it like any upload. A file on the disk that changed or went
 *   away meanwhile cannot be: it is `failed` with "This file needs adding
 *   again." ({@link withNeedsAddingAgain}), which offers no Try again and
 *   stops Send until it is removed.
 */

/** How many uploads run at once over the whole app; each holds one piece (8 MiB) in memory at a time. */
export const uploadsAtOnce = 3;

/** How long, in milliseconds, an image's upload waits for the window's preview before it starts without one. */
export const previewWaitMillis = 10_000;

/** How long, in milliseconds, uploads wait after `TooManyUploads` before they start again. */
export const tooManyUploadsPause = 20_000;

/**
 * At most how often, in milliseconds, the view is pushed while only the
 * progress of uploads changed: a change of status goes at once.
 */
export const progressPushInterval = 250;

/** How old, in milliseconds, an upload of a draft grows before its file is uploaded again ({@link isUploadAging}). */
export const uploadRefreshAgeMillis = uploadRefreshAfterHours * 60 * 60 * 1000;

/**
 * How often, in milliseconds, the drafts are checked for uploads to send
 * again: often enough that one is sent again well before the server's
 * sweep, an hour after `uploadRefreshAgeMillis`. A check costs no request
 * unless something is that old.
 */
export const uploadRefreshCheckMillis = 10 * 60 * 1000;

/**
 * At least how long, in milliseconds, between two asks to remove the
 * person's unsent uploads that follow a start whose answer was lost: a
 * flaky network in a long session asks a few times, never in a loop.
 */
export const lostStartRemovalGapMillis = 5 * 60 * 1000;

/**
 * Whether `failure`, to the start of an upload, may have lost the answer
 * of a start the server did: no connection or a timeout, after which the
 * server can hold an upload whose id the app never got.
 */
export const mayHaveLostStart = (failure: FileCallFailure) =>
  failure instanceof ServerUnreachable &&
  (failure.reason === "network" || failure.reason === "timeout");

/** How many removals of open uploads go to the server at once. */
export const removalsAtOnce = 3;

/** At most how many recorded uploads one sweep removes; the next trigger goes on with the rest. */
export const sweepMaxRemovals = 50;

/**
 * At most how many times one sweep asks the server to remove the person's
 * unsent uploads (`removeUnsentUploads`) while its answer says some remain.
 */
export const unsentRemovalMaxCalls = 5;

/** Why an attachment waits, while `waiting`. */
export type WaitReason = "turn" | "offline" | "sign-in" | "too-many";

/** Why an attachment is `too-large`, `blocked` or `failed`. */
export type AttachmentProblem =
  | "too-large"
  | "blocked"
  | "upload-failed"
  | "not-allowed"
  | "too-many-open"
  | "pool-full"
  | "needs-adding-again";

/**
 * Where an attachment's bytes come from: a file on the disk, read a piece
 * at a time, which must stay the size and age it had when it was added;
 * or bytes pasted from the clipboard, held in memory until uploaded.
 */
export type AttachmentSource =
  | {
      readonly kind: "path";
      readonly path: string;
      readonly size: number;
      readonly modifiedAt: number;
    }
  | { readonly kind: "bytes"; readonly bytes: Uint8Array };

/** One attachment of a draft. */
export interface Attachment {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  /** What the first bytes say the file is (`detectFileKind`); `null` for any other file. */
  readonly kind: FileKind | null;
  /** A video, a sound or a PDF its first bytes say (`detectMediaKind`); `null` for an image or any other. */
  readonly media: MediaKind | null;
  /** `null` for a file `too-large` or `blocked`, which is never read. */
  readonly source: AttachmentSource | null;
  /**
   * Whether its file changed or went away on the disk during an upload:
   * Try again reads it again, and starts a new upload of what it holds now.
   */
  readonly sourceStale: boolean;
  readonly status: "too-large" | "blocked" | "waiting" | "uploading" | "ready" | "failed";
  readonly waitingFor: WaitReason | null;
  readonly problem: AttachmentProblem | null;
  /** The server's id for its upload, once started; kept to go on after a failure. */
  readonly fileId: string | null;
  /**
   * When its upload started, by the app's clock in milliseconds, once the
   * server answered the start; `null` with no upload on the server.
   */
  readonly startedAt: number | null;
  /** How many pieces the server holds, in order from the first. */
  readonly piecesStored: number;
  /**
   * The size of a piece, as the server answered at the start
   * (`FileUploadStarted.pieceSize`); `filePieceSize` until then.
   */
  readonly pieceSize: number;
  /** The kind the server read from piece 1; `null` before it, and for a file that is no image. */
  readonly serverKind: FileKind | null;
  /** The media kind the server read from piece 1; `null` before it, and for any other file. */
  readonly serverMedia: MediaKind | null;
  /** The file as the server completed it, once `ready`. */
  readonly file: MessageFile | null;
  /** Whether the upload still waits for the window's preview. */
  readonly wantsPreview: boolean;
  /**
   * The window's preview: kept after the server stored it, so an upload
   * started again ({@link withUploadAgain}) stores it again.
   */
  readonly preview: Uint8Array | null;
  readonly previewStored: boolean;
  /** The image's or the video's size as the window decoded it, for the start; `null` when not known. */
  readonly width: number | null;
  readonly height: number | null;
  /** A video's or a sound's length as the window's player read it, for the start; `null` when not known. */
  readonly durationMillis: number | null;
  /** A PDF's number of pages as the window's reader counted it, for the start; `null` when not known. */
  readonly pages: number | null;
}

/**
 * A send waiting for its files. `prepared` is what `Messages.prepareSend`
 * read when the person pressed Send, kept as it is for the queue.
 */
export interface PendingSend<Prepared> {
  readonly clientMessageId: string;
  readonly text: string;
  readonly attachmentIds: ReadonlyArray<string>;
  readonly prepared: Prepared;
}

/** One text box's attachments. */
export interface Draft<Prepared> {
  readonly place: DraftPlace;
  readonly attachments: ReadonlyArray<Attachment>;
  readonly notice: string | null;
  readonly sending: PendingSend<Prepared> | null;
  readonly sendEnded: { readonly clientMessageId: string; readonly queued: boolean } | null;
}

/** Every draft holding something, by {@link draftKeyOf}, and the accounts offline for uploads. */
export interface AttachmentsState<Prepared> {
  readonly drafts: ReadonlyMap<string, Draft<Prepared>>;
  readonly offline: ReadonlySet<string>;
}

export const noAttachments: AttachmentsState<never> = { drafts: new Map(), offline: new Set() };

/** The key of a draft: the one key of a message box, the window's too (`@zeke/shared/draftKeys`). */
export { draftKeyOf };

/** An empty draft of `place`. */
const emptyDraft = <Prepared>(place: DraftPlace): Draft<Prepared> => ({
  place,
  attachments: [],
  notice: null,
  sending: null,
  sendEnded: null,
});

/** Whether a draft holds nothing worth keeping: it then leaves the state. */
const isEmpty = <Prepared>(draft: Draft<Prepared>) =>
  draft.attachments.length === 0 &&
  draft.notice === null &&
  draft.sending === null &&
  draft.sendEnded === null;

/** `state` with the draft of `key` replaced by `draft`, or left out when it holds nothing. */
export const withDraft = <Prepared>(
  state: AttachmentsState<Prepared>,
  key: string,
  draft: Draft<Prepared>,
): AttachmentsState<Prepared> => {
  const drafts = new Map(state.drafts);
  if (isEmpty(draft)) {
    drafts.delete(key);
  } else {
    drafts.set(key, draft);
  }
  return { ...state, drafts };
};

/** The draft of `place`, or an empty one. */
export const draftOf = <Prepared>(
  state: AttachmentsState<Prepared>,
  place: DraftPlace,
): Draft<Prepared> => state.drafts.get(draftKeyOf(place)) ?? emptyDraft(place);

/** A file about to be attached, read and checked (`attachmentSources.ts`). */
export interface NewAttachment {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly kind: FileKind | null;
  readonly media: MediaKind | null;
  readonly source: AttachmentSource | null;
}

/**
 * What an add left out before the cap of 10 was counted, and the files
 * the preload already knew to be past it (`pastCap`, never read).
 */
export interface LeftOut {
  readonly folders: number;
  readonly empty: number;
  readonly unreadable: number;
  readonly pastCap: number;
}

/** "1 file", "2 files". */
const filesCount = (count: number) => (count === 1 ? "1 file" : `${count} files`);

/**
 * The sentence for what an add left out, or `null` when it left out
 * nothing: the files past the cap, folders, empty files and files it could
 * not read. A name is never a reason: every one is cleaned, or replaced
 * (`usableFileName` in `attachmentSources.ts`).
 */
export const addNotice = (tooMany: number, leftOut: LeftOut): string | null => {
  const sentences: Array<string> = [];
  if (tooMany > 0) {
    sentences.push(
      `A message holds up to ${maxFilesPerMessage} files. ${tooMany} ${tooMany === 1 ? "was" : "were"} not added.`,
    );
  }
  if (leftOut.folders > 0) {
    // A macOS package (`.app`, `.pages`, `.key`) is a folder on the disk.
    sentences.push("Folders and packages cannot be added.");
  }
  if (leftOut.empty > 0) {
    sentences.push("Empty files cannot be added.");
  }
  if (leftOut.unreadable > 0) {
    sentences.push(`Zeke could not read ${filesCount(leftOut.unreadable)}.`);
  }
  return sentences.length === 0 ? null : sentences.join(" ");
};

/**
 * Whether the upload of a new attachment waits for the window's preview:
 * an image's (its preview and size), a video's (its poster, size and
 * length, read by the window's player), a sound's (its length alone,
 * read by the window's player: no picture), and a PDF's (its first page
 * and its number of pages, read by the window's reader).
 */
const wantsWindowPreview = (added: {
  readonly kind: FileKind | null;
  readonly media: MediaKind | null;
}) => {
  if (added.kind !== null) {
    return true;
  }
  const family = mediaFamilyOf(added.media);
  return family !== null;
};

/**
 * Whether the server takes a preview of `attachment`'s upload, as it read
 * piece 1: an image's, or a video's or a PDF's (`mediaKindsWithPreview`).
 */
export const serverTakesPreview = (attachment: Attachment) =>
  attachment.serverKind !== null ||
  (attachment.serverMedia !== null && mediaKindsWithPreview.includes(attachment.serverMedia));

/**
 * A new attachment as the state keeps it: `blocked` for a program's or an
 * installer's name, `too-large` past the limit, else `waiting` its turn.
 */
const attachmentOf = (added: NewAttachment): Attachment => {
  const blocked = isBlockedFileName(added.name);
  const tooLarge = !blocked && (added.size > maxFileSize || added.source === null);
  const kept = blocked || tooLarge;
  return {
    id: added.id,
    name: added.name,
    size: added.size,
    kind: added.kind,
    media: added.media,
    source: kept ? null : added.source,
    sourceStale: false,
    status: blocked ? "blocked" : tooLarge ? "too-large" : "waiting",
    waitingFor: kept ? null : "turn",
    problem: blocked ? "blocked" : tooLarge ? "too-large" : null,
    fileId: null,
    startedAt: null,
    piecesStored: 0,
    pieceSize: filePieceSize,
    serverKind: null,
    serverMedia: null,
    file: null,
    wantsPreview: !kept && wantsWindowPreview(added),
    preview: null,
    previewStored: false,
    width: null,
    height: null,
    durationMillis: null,
    pages: null,
  };
};

/**
 * `state` after files were added to the draft of `place`: as many of
 * `added` as fit under the cap of 10, in order; the rest counted. The
 * draft's notice says what this add left out (and replaces the last
 * one). Returns the ids of the attachments to upload.
 */
export const withAdded = <Prepared>(
  state: AttachmentsState<Prepared>,
  place: DraftPlace,
  added: ReadonlyArray<NewAttachment>,
  leftOut: LeftOut,
): { readonly state: AttachmentsState<Prepared>; readonly toUpload: ReadonlyArray<string> } => {
  const draft = draftOf(state, place);
  const room = Math.max(0, maxFilesPerMessage - draft.attachments.length);
  const taken = added.slice(0, room).map(attachmentOf);
  const tooMany = added.length - taken.length + leftOut.pastCap;
  const next: Draft<Prepared> = {
    ...draft,
    attachments: [...draft.attachments, ...taken],
    notice: addNotice(tooMany, leftOut),
  };
  return {
    state: withDraft(state, draftKeyOf(place), next),
    toUpload: taken.filter((attachment) => attachment.status === "waiting").map(({ id }) => id),
  };
};

/** The attachment `id` of the draft `key`, if there. */
export const attachmentIn = <Prepared>(
  state: AttachmentsState<Prepared>,
  key: string,
  id: string,
): Attachment | undefined =>
  state.drafts.get(key)?.attachments.find((attachment) => attachment.id === id);

/**
 * `state` with the attachment `id` of the draft `key` changed by `change`;
 * the same state when it is not there.
 */
export const withAttachment = <Prepared>(
  state: AttachmentsState<Prepared>,
  key: string,
  id: string,
  change: (attachment: Attachment) => Attachment,
): AttachmentsState<Prepared> => {
  const draft = state.drafts.get(key);
  if (draft === undefined || !draft.attachments.some((attachment) => attachment.id === id)) {
    return state;
  }
  return withDraft(state, key, {
    ...draft,
    attachments: draft.attachments.map((attachment) =>
      attachment.id === id ? change(attachment) : attachment,
    ),
  });
};

/**
 * `state` without the attachment `id` of the draft `key`. A send waiting
 * for it ends unsent: the file the person removed never goes.
 */
export const withoutAttachment = <Prepared>(
  state: AttachmentsState<Prepared>,
  key: string,
  id: string,
): AttachmentsState<Prepared> => {
  const draft = state.drafts.get(key);
  if (draft === undefined) {
    return state;
  }
  const endsSend = draft.sending?.attachmentIds.includes(id) === true;
  return withDraft(state, key, {
    ...draft,
    attachments: draft.attachments.filter((attachment) => attachment.id !== id),
    ...(endsSend && draft.sending !== null
      ? {
          sending: null,
          sendEnded: { clientMessageId: draft.sending.clientMessageId, queued: false },
        }
      : {}),
  });
};

/** How many bytes of `attachment` the server holds, for the progress. */
export const uploadedBytesOf = (attachment: Attachment) => {
  if (attachment.status === "ready") {
    return attachment.size;
  }
  let uploaded = 0;
  for (let piece = 1; piece <= attachment.piecesStored; piece += 1) {
    uploaded += pieceLengthOf(attachment.size, piece, attachment.pieceSize);
  }
  return Math.min(uploaded, attachment.size);
};

/** A failed upload's problem; the window's tile adds its Try again button. */
export const uploadFailedSentence = "Upload failed.";

/** Why an attachment is `too-large`, `blocked` or `failed`, for people. */
export const problemSentence = (attachment: Attachment): string | null => {
  if (attachment.problem === "too-large") {
    return `${formatFileSize(attachment.size)}. The most is ${maxFileSizeWords}.`;
  }
  if (attachment.problem === "blocked") {
    return fileTypeBlockedSentence;
  }
  if (attachment.problem === "upload-failed") {
    return uploadFailedSentence;
  }
  if (attachment.problem === "not-allowed") {
    return "You can't add files here.";
  }
  if (attachment.problem === "too-many-open") {
    return `You have ${maxOpenUploads} files waiting to be sent. Send or remove some, then try again.`;
  }
  if (attachment.problem === "pool-full") {
    // The line under the box says the rest, with the workspace's name.
    return storageFullSentence;
  }
  if (attachment.problem === "needs-adding-again") {
    return needsAddingAgainSentence;
  }
  return null;
};

/** The tile's problem for a file the workspace's full storage refused. */
export const storageFullSentence = "Storage is full.";

/** The problem of a file whose upload grew old and that cannot be read again as it was. */
export const needsAddingAgainSentence = "This file needs adding again.";

/** Whether the tray offers Try again on `attachment`: a failed upload, unless only adding the file again helps. */
export const canRetryAttachment = (attachment: Attachment) =>
  attachment.status === "failed" && attachment.problem !== "needs-adding-again";

/**
 * Whether the upload of `attachment` is old enough, at `now`, to send its
 * file again before the server's sweep removes it: started on the server
 * at least `uploadRefreshAgeMillis` ago, and waiting, uploading or ready
 * (a failed one goes on only at Try again, which starts it over if the
 * server no longer holds it).
 */
export const isUploadAging = (attachment: Attachment, now: number) =>
  attachment.fileId !== null &&
  attachment.startedAt !== null &&
  now - attachment.startedAt >= uploadRefreshAgeMillis &&
  (attachment.status === "waiting" ||
    attachment.status === "uploading" ||
    attachment.status === "ready");

/**
 * `attachment`, whose upload grew old, to upload again from nothing: the
 * same file (its path, unchanged, or its pasted bytes), waiting its turn,
 * its preview and size kept to go with the new upload. The caller removes
 * the old upload.
 */
export const withUploadAgain = (attachment: Attachment): Attachment =>
  waitingFor({ ...startedOver(attachment), file: null }, "turn");

/**
 * `attachment`, whose upload grew old and whose file changed or went away
 * on the disk: nothing on the server (the caller removes the old upload),
 * and `failed` until the person removes it and adds the file again.
 */
export const withNeedsAddingAgain = (attachment: Attachment): Attachment =>
  failedWith({ ...startedOver(attachment), file: null }, "needs-adding-again");

/**
 * Whether the files of `draft` may be sent or waited for: none is
 * `too-large`, `blocked` or `failed`, and no send of it waits already.
 */
export const canSendDraft = <Prepared>(draft: Draft<Prepared>) =>
  draft.sending === null &&
  draft.attachments.every(
    (attachment) =>
      attachment.status !== "too-large" &&
      attachment.status !== "blocked" &&
      attachment.status !== "failed",
  );

/**
 * Whether the attachments of `draft` named by `chosen` (`sendableIds`) may
 * be sent or waited for, as {@link canSendDraft} says of the draft: a
 * file left out of the send does not hold it up.
 */
export const canSendChosen = <Prepared>(draft: Draft<Prepared>, chosen: ReadonlyArray<string>) => {
  const sent = new Set(chosen);
  return canSendDraft({
    ...draft,
    attachments: draft.attachments.filter((attachment) => sent.has(attachment.id)),
  });
};

/**
 * The draft after a send of `chosen` was queued at once (every file
 * ready): those files are the message's now and leave the tray; the rest
 * stay for the next send.
 */
export const withQueuedNow = <Prepared>(
  draft: Draft<Prepared>,
  chosen: ReadonlyArray<string>,
): Draft<Prepared> => {
  const taken = new Set(chosen);
  return {
    ...draft,
    attachments: draft.attachments.filter((attachment) => !taken.has(attachment.id)),
    sendEnded: null,
  };
};

/**
 * The ids of the attachments of `draft` among `shown` (what the window
 * showed when the person pressed Send), in the draft's order: one removed
 * since is left out, one added since waits for the next send.
 */
export const sendableIds = <Prepared>(
  draft: Draft<Prepared>,
  shown: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const asked = new Set(shown);
  return draft.attachments.filter((attachment) => asked.has(attachment.id)).map(({ id }) => id);
};

/**
 * Where the send waiting in `draft` stands: `ready` (every file of it is
 * on the server: queue it, with `files` in order), `waiting` (some still
 * upload), or `ended` (a file of it was removed, or failed).
 */
export const sendReadiness = <Prepared>(
  draft: Draft<Prepared>,
):
  | { readonly kind: "ready"; readonly files: ReadonlyArray<MessageFile> }
  | { readonly kind: "waiting" }
  | { readonly kind: "ended" }
  | { readonly kind: "none" } => {
  const { sending } = draft;
  if (sending === null) {
    return { kind: "none" };
  }
  const files: Array<MessageFile> = [];
  let waiting = false;
  for (const id of sending.attachmentIds) {
    const attachment = draft.attachments.find((candidate) => candidate.id === id);
    if (
      attachment === undefined ||
      attachment.status === "failed" ||
      attachment.status === "too-large" ||
      attachment.status === "blocked"
    ) {
      return { kind: "ended" };
    }
    if (attachment.status === "ready" && attachment.file !== null) {
      files.push(attachment.file);
    } else {
      waiting = true;
    }
  }
  return waiting ? { kind: "waiting" } : { kind: "ready", files };
};

/**
 * The draft after its waiting send ended: `queued`, its files leave the
 * tray (they are the message's now); otherwise they stay, with their
 * problems.
 */
export const withSendEnded = <Prepared>(
  draft: Draft<Prepared>,
  queued: boolean,
): Draft<Prepared> => {
  if (draft.sending === null) {
    return draft;
  }
  const sent = new Set(draft.sending.attachmentIds);
  return {
    ...draft,
    attachments: queued
      ? draft.attachments.filter((attachment) => !sent.has(attachment.id))
      : draft.attachments,
    sending: null,
    sendEnded: { clientMessageId: draft.sending.clientMessageId, queued },
  };
};

/**
 * The file ids of the uploads `accountId` still needs: every one an
 * attachment of the account's drafts holds, and every one a queued message
 * carries, except one refused for its files (`files-gone`), which never
 * sends them. What the app keeps when it asks the server to remove the
 * person's other unsent uploads (`removeUnsentUploads`), and what
 * {@link uploadsToRemove} leaves alone.
 */
export const neededUploads = <Prepared>(
  state: AttachmentsState<Prepared>,
  accountId: string,
  queue: ReadonlyArray<Pick<UnsentMessage, "files" | "problem">>,
): ReadonlySet<string> => {
  const needed = new Set<string>();
  for (const draft of state.drafts.values()) {
    if (draft.place.accountId !== accountId) {
      continue;
    }
    for (const attachment of draft.attachments) {
      if (attachment.fileId !== null) {
        needed.add(attachment.fileId);
      }
    }
  }
  for (const entry of queue) {
    if (entry.problem === "files-gone") {
      continue;
    }
    for (const file of entry.files ?? []) {
      needed.add(file.id);
    }
  }
  return needed;
};

/**
 * The recorded open uploads of `accountId` (`records`, see `open_uploads`
 * in `cacheMigrations.ts`) that nothing will send ({@link neededUploads}).
 * Every one of them holds one of the person's open-upload slots on the
 * server until removed. The caller reads `records` before `state` and
 * `queue`, so an upload recorded meanwhile is among what they hold.
 */
export const uploadsToRemove = <Prepared>(
  records: ReadonlyArray<OpenUpload>,
  state: AttachmentsState<Prepared>,
  accountId: string,
  queue: ReadonlyArray<Pick<UnsentMessage, "files" | "problem">>,
): ReadonlyArray<OpenUpload> => {
  const needed = neededUploads(state, accountId, queue);
  return records.filter((upload) => !needed.has(upload.fileId));
};

/**
 * What a failed removal of an open upload means for its record: `wait`
 * (no connection, a timeout, the server busy, or an answer that is not our
 * server's, such as a proxy's page or a 500: kept, tried again at the
 * account's next sweep, which runs only on its triggers, so a server that
 * always answers so is never asked in a loop), `sign-in` (a 401: kept
 * while `Accounts` checks the token), or `done` (forgotten): the server
 * no longer holds it for the person (sent, removed, swept, the channel or
 * the workspace gone for them), or refused it in words of its own.
 */
export const removalOutcome = (failure: FileCallFailure): "done" | "wait" | "sign-in" => {
  if (failure instanceof ServerUnreachable) {
    return "wait";
  }
  return failure instanceof NotSignedIn ? "sign-in" : "done";
};

/**
 * The draft once the window took how its waited send `clientMessageId`
 * ended: `sendEnded` goes, so the view stops carrying it. Another send's
 * end is left as it is.
 */
export const withSendEndedTaken = <Prepared>(
  draft: Draft<Prepared>,
  clientMessageId: string,
): Draft<Prepared> =>
  draft.sendEnded?.clientMessageId === clientMessageId ? { ...draft, sendEnded: null } : draft;

/**
 * What a failed upload call means for the attachment (see the top of this
 * file):
 *
 * - `wait`: try again by itself, after the connection is back
 *   (`offline`), the sign-in is confirmed (`sign-in`), or a pause
 *   (`too-many`);
 * - `start-over`: the server no longer holds this upload; start a new one;
 * - `gone`: the channel or the workspace is gone for the person;
 * - `blocked`: the server refused the file's bytes as a program's
 *   (`FileTypeBlocked`) and removed the upload; never tried again;
 * - `failed`: stop, with the problem, until Try again.
 */
export type UploadFailureOutcome =
  | { readonly kind: "wait"; readonly reason: Exclude<WaitReason, "turn"> }
  | { readonly kind: "start-over" }
  | { readonly kind: "gone"; readonly what: "channel" | "workspace" }
  | { readonly kind: "blocked" }
  | { readonly kind: "failed"; readonly problem: FailedProblem };

/** A problem of a `failed` attachment: neither `too-large` nor `blocked`, which have states of their own. */
export type FailedProblem = Exclude<AttachmentProblem, "too-large" | "blocked">;

/** Every failure of an upload's server calls, classified: the one place that decides. */
export const classifyUploadFailure = (failure: FileCallFailure): UploadFailureOutcome => {
  if (failure instanceof ServerUnreachable) {
    // `unavailable` is a 502, 503, 504, or a 429 without our tag.
    return failure.reason === "unexpected-answer"
      ? { kind: "failed", problem: "upload-failed" }
      : { kind: "wait", reason: "offline" };
  }
  if (failure instanceof NotSignedIn) {
    return { kind: "wait", reason: "sign-in" };
  }
  if (failure instanceof TooManyUploads) {
    return { kind: "wait", reason: "too-many" };
  }
  if (failure instanceof TooManyOpenUploads) {
    // Waiting does not clear it: only sending or removing files does.
    return { kind: "failed", problem: "too-many-open" };
  }
  if (failure instanceof StoragePoolFull) {
    // Waiting does not clear it either: only deleting files, or more members.
    return { kind: "failed", problem: "pool-full" };
  }
  if (
    failure instanceof FileNotFound ||
    failure instanceof FileNotReady ||
    // A piece stored too many times: this upload takes no more, a new one does.
    failure instanceof TooManyFileWrites
  ) {
    return { kind: "start-over" };
  }
  if (failure instanceof ChannelNotFound) {
    return { kind: "gone", what: "channel" };
  }
  if (failure instanceof WorkspaceNotFound) {
    return { kind: "gone", what: "workspace" };
  }
  if (failure instanceof WorkspaceActionNotAllowed) {
    return { kind: "failed", problem: "not-allowed" };
  }
  if (failure instanceof FileTypeBlocked) {
    return { kind: "blocked" };
  }
  // `InvalidWorkspaceRequest` (a piece or a body that breaks a rule),
  // `RequestNotEncoded` (a bug), and answers the file routes never give.
  return { kind: "failed", problem: "upload-failed" };
};

/**
 * Whether the server's answer to starting the upload of a file of `size`
 * bytes can be followed: pieces no smaller than the store takes
 * (`storeMinPieceSize`) and no larger than `filePieceSize` (an upload
 * holds one piece in memory at a time), and as many of them as `size`
 * needs. Anything else is a server this app does not understand, and the
 * upload fails rather than read or send what it says.
 */
export const isUsableStart = (
  size: number,
  started: { readonly pieceSize: number; readonly pieces: number },
) =>
  Number.isSafeInteger(started.pieceSize) &&
  started.pieceSize >= storeMinPieceSize &&
  started.pieceSize <= filePieceSize &&
  started.pieces === piecesOf(size, started.pieceSize);

/** `attachment` failed with `problem`: what the server holds of it is kept, to go on from. */
export const failedWith = (attachment: Attachment, problem: FailedProblem): Attachment => ({
  ...attachment,
  status: "failed",
  waitingFor: null,
  problem,
});

/**
 * `attachment`, whose bytes the server refused as a program's
 * (`FileTypeBlocked`): `blocked`, with nothing on the server (it removed
 * the upload) and its bytes let go, never tried again.
 */
export const withBlocked = (attachment: Attachment): Attachment => ({
  ...startedOver(attachment),
  source: null,
  sourceStale: false,
  status: "blocked",
  waitingFor: null,
  problem: "blocked",
  file: null,
  wantsPreview: false,
  preview: null,
});

/** `attachment` waiting for `reason`. */
export const waitingFor = (attachment: Attachment, reason: WaitReason): Attachment => ({
  ...attachment,
  status: "waiting",
  waitingFor: reason,
  problem: null,
});

/**
 * `attachment`, whose file changed or went away during its upload, after
 * Try again read its path again: `reread` is what it found, `null` for no
 * usable file. A new upload of what the file holds now starts from
 * nothing (`waiting` its turn), or it is `too-large` now (`source`
 * `null`); with no usable file it stays as it was, failed, with nothing
 * on the server.
 */
export const withReread = (
  attachment: Attachment,
  reread: { readonly size: number; readonly source: AttachmentSource | null } | null,
): Attachment => {
  const restarted = { ...startedOver(attachment), sourceStale: false };
  if (reread === null) {
    return restarted;
  }
  if (reread.source === null) {
    return {
      ...restarted,
      size: reread.size,
      source: null,
      status: "too-large",
      waitingFor: null,
      problem: "too-large",
    };
  }
  return waitingFor({ ...restarted, size: reread.size, source: reread.source }, "turn");
};

/** `attachment` with nothing on the server: its next upload starts from nothing. */
export const startedOver = (attachment: Attachment): Attachment => ({
  ...attachment,
  fileId: null,
  startedAt: null,
  piecesStored: 0,
  pieceSize: filePieceSize,
  serverKind: null,
  serverMedia: null,
  previewStored: false,
});

/**
 * The drafts of `state` that `drop` picks, taken out: their uploads end
 * (nothing of them is sent), and the caller removes what the server holds
 * of them where it still can. Returns the dropped drafts' keys and
 * attachments.
 */
export const withoutDrafts = <Prepared>(
  state: AttachmentsState<Prepared>,
  drop: (place: DraftPlace) => boolean,
): {
  readonly state: AttachmentsState<Prepared>;
  readonly dropped: ReadonlyArray<{ readonly key: string; readonly draft: Draft<Prepared> }>;
} => {
  const dropped = [...state.drafts.entries()]
    .filter(([, draft]) => drop(draft.place))
    .map(([key, draft]) => ({ key, draft }));
  if (dropped.length === 0) {
    return { state, dropped };
  }
  const drafts = new Map(state.drafts);
  for (const { key } of dropped) {
    drafts.delete(key);
  }
  return { state: { ...state, drafts }, dropped };
};

/** The view of one draft, as the window gets it. */
const draftView = <Prepared>(
  draft: Draft<Prepared>,
  offline: ReadonlySet<string>,
): DraftAttachmentsView => ({
  draft: draft.place,
  attachments: draft.attachments.map((attachment) => ({
    id: attachment.id,
    name: attachment.name,
    size: attachment.size,
    kind: attachment.kind,
    media: attachment.media,
    status: attachment.status,
    uploadedBytes: uploadedBytesOf(attachment),
    problem: problemSentence(attachment),
    canRetry: canRetryAttachment(attachment),
    wantsPreview: attachment.wantsPreview,
  })),
  notice: draft.notice,
  offline: offline.has(draft.place.accountId),
  canSend: canSendDraft(draft),
  storageFull: draft.attachments.some((attachment) => attachment.problem === "pool-full"),
  sending: draft.sending === null ? null : { clientMessageId: draft.sending.clientMessageId },
  sendEnded: draft.sendEnded,
});

/** The view the window gets: every draft holding something. */
export const attachmentsViewOf = <Prepared>(
  state: AttachmentsState<Prepared>,
): AttachmentsView => ({
  _tag: "AttachmentsView",
  drafts: [...state.drafts.values()].map((draft) => draftView(draft, state.offline)),
});
