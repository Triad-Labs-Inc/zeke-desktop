import { isFinalDeleteRefusal, slackAccountNeededRefusal } from "@zeke/shared/workspacePermissions";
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
 * Whether the window offers Edit on `message` now: the person's own
 * (`canEdit`) and no delete of it out or failed (`deletes`, by message
 * id). The one rule for every way into an edit (E, the Up arrow, the More
 * menu's item): the main process refuses an edit of a message it is
 * deleting, and a failed delete's Cancel brings Edit back.
 */
export const offersEdit = (
  message: { readonly id: string; readonly canEdit: boolean },
  deletes: { readonly has: (messageId: string) => boolean },
): boolean => message.canEdit && !deletes.has(message.id);

/**
 * The confirmation's title and text. Deleting someone else's message (an
 * owner or admin, `moderator`) names its author, as the row shows the
 * name, and says they are not told; with no author (an account deleted
 * since, `authorName` null) nobody is there to tell, so it reads as for
 * the person's own. A name ending in "s" takes "'s" all the same: simple,
 * and never wrong to read. A moderator's delete in a channel synced with
 * Slack (`slackModerated`) is done in Slack first, so it says so.
 */
export const deleteDialogWords = (
  deleteAs: "own" | "moderator",
  authorName: string | null,
  slackModerated = false,
): { readonly title: string; readonly description: string } => {
  const removed = "It is removed for everyone and cannot be brought back.";
  const inSlack = deleteAs === "moderator" && slackModerated ? ` ${deletedInSlackToo}` : "";
  return deleteAs === "own" || authorName === null
    ? { title: "Delete this message?", description: `${removed}${inSlack}` }
    : {
        title: `Delete ${authorName}'s message?`,
        description: `${removed}${inSlack} ${authorName} is not told.`,
      };
};

/** What a moderator's confirmation adds in a channel synced with Slack. */
export const deletedInSlackToo = "It will be deleted in Slack too.";

/**
 * Whether a failed delete offers Try again: not for a refusal Slack or
 * Zeke would give again as it is (`isFinalDeleteRefusal`), which offers
 * only Dismiss. The message stays where it is either way.
 */
export const deleteRetries = (refusal: string | null | undefined) =>
  !isFinalDeleteRefusal(refusal ?? undefined);

/** What a failed delete says under its message, after "Not deleted." */
const problemSentences: Readonly<Record<MessageDeleteProblem, string>> = {
  offline: "You are offline.",
  "sign-in": "Zeke is checking your sign-in.",
  "not-allowed": "You can no longer delete this message.",
  "slack-account": `${slackAccountNeededRefusal}.`,
  "not-done": "Zeke could not delete it.",
};

/**
 * The line under a message whose delete was not done: "Not deleted. You
 * are offline.", or with the server's own sentence for its refusal, as
 * `editProblemLine` says.
 */
export const deleteProblemLine = (problem: MessageDeleteProblem | null, refusal?: string | null) =>
  `Not deleted. ${refusal ?? problemSentences[problem ?? "not-done"]}`;

/** What the confirmation says when the main process did not take the delete, kept open. */
export const deleteNotTakenLine = "Zeke could not delete it. Try again.";

/** What a message being deleted says where "(edited)" goes. */
export const deletingLabel = "Deleting…";

/** What a deleted message that still has replies says in its place. */
export const deletedMessageText = "This message was deleted.";

/** Above the reply a person was writing when its thread's parent was deleted. */
export const keptReplyLine = "Your reply was not sent. Here it is, to copy:";
