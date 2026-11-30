import type { ChannelMessagesViewEncoded, MessageDeleteProblem } from "@zeke/shared";

/**
 * Deleting messages in the window, as pure functions: what the
 * confirmation says, and what a failed delete says. The main process owns
 * the delete from the confirmation on (`messageDeletes.ts` there); the
 * window owns only the open confirmation (`message-delete.tsx`). Whether
 * Delete is offered now is the same as for Edit (`editBlockedReason`):
 * both need the server.
 */

type MessageDeleteViewEncoded = ChannelMessagesViewEncoded["deletes"][number];

/** The deletes of a view by message id, for the rows. */
export const deletesById = (
  deletes: ReadonlyArray<MessageDeleteViewEncoded>,
): ReadonlyMap<string, MessageDeleteViewEncoded> =>
  new Map(deletes.map((entry) => [entry.messageId, entry]));

/**
 * The confirmation's title and text. Deleting someone else's message (an
 * owner or admin, `moderator`) names its author, as the row shows the
 * name, and says they are not told. A name ending in "s" takes "'s" all
 * the same: simple, and never wrong to read.
 */
export const deleteDialogWords = (
  deleteAs: "own" | "moderator",
  authorName: string,
): { readonly title: string; readonly description: string } => {
  const removed = "It is removed for everyone and cannot be brought back.";
  return deleteAs === "own"
    ? { title: "Delete this message?", description: removed }
    : {
        title: `Delete ${authorName}'s message?`,
        description: `${removed} ${authorName} is not told.`,
      };
};

/** What a failed delete says under its message, after "Not deleted." */
const problemSentences: Readonly<Record<MessageDeleteProblem, string>> = {
  offline: "You are offline.",
  "sign-in": "Zeke is checking your sign-in.",
  "not-allowed": "You can no longer delete this message.",
  "not-done": "Zeke could not delete it.",
};

/** The line under a message whose delete was not done: "Not deleted. You are offline." */
export const deleteProblemLine = (problem: MessageDeleteProblem | null) =>
  `Not deleted. ${problemSentences[problem ?? "not-done"]}`;

/** What a message being deleted says where "(edited)" goes. */
export const deletingLabel = "Deleting…";

/** What a deleted message that still has replies says in its place. */
export const deletedMessageText = "This message was deleted.";
