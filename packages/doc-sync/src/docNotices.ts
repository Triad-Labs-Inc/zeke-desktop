/**
 * What people read when an open doc's sync, or saving its unsent edits as
 * a copy, goes wrong. No ids, codes or jargon. The other doc notices (the
 * list, folders, comments, versions) belong to each app.
 */
export const docSyncNotices = {
  sessionEnded: "Sign in again to keep editing this doc.",
  tooLarge: "This doc has reached its size limit. New edits can't be saved.",
  editTooLarge: "That edit was too large to save at once. Try pasting it in smaller pieces.",
  readOnly: "You can only view this doc now. Your unsent edits are kept on this computer.",
  copyFailed: "Zeke could not save a copy. Try again in a moment.",
  copyTooLarge: "This doc is too large to save as a copy.",
} as const;

/** The doc sync notices, as sentences: {@link docSyncNotices}, or another device's wording. */
export type DocSyncNotices = { readonly [Key in keyof typeof docSyncNotices]: string };

/** The device a person edits on, as the notices name it. */
export type DocDevice = "computer" | "phone";

/** The doc sync notices for `device`: the unsent edits are kept on "this computer", or "this phone". */
export const docSyncNoticesFor = (device: DocDevice): DocSyncNotices =>
  device === "computer"
    ? docSyncNotices
    : {
        ...docSyncNotices,
        readOnly: "You can only view this doc now. Your unsent edits are kept on this phone.",
      };
