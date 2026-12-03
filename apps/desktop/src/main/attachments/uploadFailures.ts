/**
 * What a failed upload means for its attachment, and the words the tray
 * shows for an attachment's problem: the one place that classifies every
 * failure of an upload's server calls (see the top of `attachmentLists.ts`
 * for the rules it serves).
 */
import {
  ChannelNotFound,
  FileNotFound,
  FileNotReady,
  FileTypeBlocked,
  fileTypeBlockedSentence,
  NotSignedIn,
  StoragePoolFull,
  TooManyFileWrites,
  TooManyOpenUploads,
  TooManyUploads,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import { formatFileSize, maxFileSizeWords } from "@zeke/shared/fileSizes";
import { maxOpenUploads } from "@zeke/shared/messageFileRules";
import { type FileCallFailure, ServerUnreachable } from "../ServerApi.ts";
import type { Attachment, AttachmentProblem, WaitReason } from "./attachmentLists.ts";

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
