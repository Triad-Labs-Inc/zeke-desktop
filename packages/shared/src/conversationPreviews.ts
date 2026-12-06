import { plainMessageText } from "./mentionClaims.ts";

/**
 * The last entry of a conversation as the DMs list shows it under the
 * conversation's name, in a file that imports no Effect, so the server
 * writes it and the desktop window reads its words without bundling
 * Effect.
 *
 * A preview is plain text, never Markdown: formatting markers are left
 * out and each mention reads as people read it (`plainMessageText`),
 * whitespace runs (line breaks included) become one space, and it is cut
 * to {@link conversationPreviewLength} code points with "…". A message
 * with files and no words reads "Shared a file" or "Shared 3 files". A
 * deleted message never shows its words (its row no longer holds them):
 * it reads "Message deleted".
 */

/** The longest preview, in code points, before "…". */
export const conversationPreviewLength = 160;

/**
 * How many characters of a message the server reads to make its preview.
 * Far more than the preview keeps, so the formatting markers and mention
 * tokens left out still leave a whole preview, and bounded, so a long
 * message never travels whole.
 */
export const conversationPreviewSourceLength = 1_000;

/** What the last entry was: a message with words, files only, or a deleted message. */
export type ConversationPreviewKind = "message" | "file" | "deleted";

/** What a deleted last entry reads. */
export const deletedPreviewText = "Message deleted";

/** What a last entry with files and no words reads. */
export const filesPreviewText = (count: number) =>
  count <= 1 ? "Shared a file" : `Shared ${count} files`;

/** `text` with each whitespace run as one space, trimmed, cut to `limit` code points with "…". */
export const clippedPreviewText = (text: string, limit: number = conversationPreviewLength) => {
  const collapsed = text.replace(/\s+/g, " ").trim();
  const characters = Array.from(collapsed);
  return characters.length <= limit
    ? collapsed
    : `${characters.slice(0, limit).join("").trimEnd()}…`;
};

/**
 * The kind and words of a conversation's last entry. `text` is its
 * Markdown (possibly only its start, see
 * {@link conversationPreviewSourceLength}); `nameOf` names the people its
 * mention tokens name (`undefined` reads as "@unknown").
 */
export const conversationPreviewOf = (entry: {
  readonly text: string;
  readonly deleted: boolean;
  readonly fileCount: number;
  readonly nameOf: (userId: string) => string | undefined;
}): { readonly kind: ConversationPreviewKind; readonly text: string } => {
  if (entry.deleted) {
    return { kind: "deleted", text: deletedPreviewText };
  }
  const words = clippedPreviewText(plainMessageText(entry.text, entry.nameOf));
  if (words === "" && entry.fileCount > 0) {
    return { kind: "file", text: filesPreviewText(entry.fileCount) };
  }
  return { kind: "message", text: words };
};
