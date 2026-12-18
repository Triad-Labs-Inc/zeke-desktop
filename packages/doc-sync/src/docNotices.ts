import { type DocKind, docKindNounOf } from "@zeke/shared/docRules";

/** The device a person edits on, as the notices name it. */
export type DocDevice = "computer" | "phone";

/**
 * What people read when an open document's sync, or saving its unsent
 * edits as a copy, goes wrong, naming it as its kind is called ("doc",
 * "deck", "sheet") and the unsent edits as kept on `device`. No ids,
 * codes or jargon. The other doc notices (the list, folders, comments,
 * versions) belong to each app.
 */
export const docSyncNoticesOf = (kind: DocKind, device: DocDevice = "computer") => {
  const noun = docKindNounOf(kind);
  return {
    sessionEnded: `Sign in again to keep editing this ${noun}.`,
    tooLarge: `This ${noun} has reached its size limit. New edits can't be saved.`,
    editTooLarge: "That edit was too large to save at once. Try pasting it in smaller pieces.",
    readOnly: `You can only view this ${noun} now. Your unsent edits are kept on this ${device}.`,
    copyFailed: "Zeke could not save a copy. Try again in a moment.",
    copyTooLarge: `This ${noun} is too large to save as a copy.`,
  } as const;
};

/** The doc sync notices, as sentences: {@link docSyncNoticesOf}, or another device's wording. */
export type DocSyncNotices = {
  readonly [Key in keyof ReturnType<typeof docSyncNoticesOf>]: string;
};

/** A prose doc's sync notices on this computer. */
export const docSyncNotices: DocSyncNotices = docSyncNoticesOf("doc");

/** The doc sync notices for `device`: the unsent edits are kept on "this computer", or "this phone". */
export const docSyncNoticesFor = (device: DocDevice): DocSyncNotices =>
  docSyncNoticesOf("doc", device);
