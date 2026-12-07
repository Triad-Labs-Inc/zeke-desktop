import { slackAccountNeededRefusal } from "@zeke/shared/workspacePermissions";
import type {
  ChannelMessagesViewEncoded,
  EditAvailability,
  MessageEditProblem,
} from "@zeke/shared";
import { offersEdit } from "./messageDeletes.ts";

/**
 * Editing the person's messages in the window, as pure functions: whether
 * Edit is offered now and why not, what a failed edit says, which message
 * the Up arrow edits, and the hint under the edit box. The main process
 * owns the edit from Save on (`messageEdits.ts` there); the window owns
 * only the open edit box (`useMessageEditing.ts`).
 */

type MessageEditViewEncoded = ChannelMessagesViewEncoded["edits"][number];

/**
 * Why editing cannot start now, for the disabled "Edit message" item, or
 * `null` when it can. Editing needs the server: the main process says so
 * (`editAvailability`), and a live connection that is reconnecting counts
 * as offline too.
 */
export const editBlockedReason = (
  availability: EditAvailability | undefined,
  reconnecting: boolean,
): string | null => {
  if (availability === "unconfirmed") {
    return "Checking your sign-in";
  }
  if (availability === "offline" || reconnecting) {
    return "You are offline";
  }
  return null;
};

/**
 * Why Edit alone is off in `channel`: the list's reason (`blocked`, from
 * {@link editBlockedReason}), else an archived channel's, which is
 * read-only though its authors still delete there. Messages are marked
 * editable by authorship alone, so without it E would open a box the
 * server refuses.
 */
export const editOffIn = (
  channel: { readonly archivedAt?: string | null },
  blocked: string | null,
): string | null =>
  blocked ??
  (channel.archivedAt === undefined || channel.archivedAt === null ? null : archivedEditReason);

const archivedEditReason = "This channel is archived";

/** What a failed edit says under its message, after "Not saved." */
const problemSentences: Readonly<Record<MessageEditProblem, string>> = {
  offline: "You are offline.",
  "sign-in": "Zeke is checking your sign-in.",
  "not-allowed": "You can no longer edit this message.",
  "person-left": "This person is no longer in the workspace.",
  invalid: "The new text is too long or only spaces.",
  "slack-account": `${slackAccountNeededRefusal}.`,
  "not-done": "Zeke could not save it.",
};

/**
 * The line under a message whose edit was not saved: "Not saved. You are
 * offline.", or with the server's own sentence for its refusal, when it
 * sent one (`refusal`), in place of the problem's words.
 */
export const editProblemLine = (problem: MessageEditProblem | null, refusal?: string | null) =>
  `Not saved. ${refusal ?? problemSentences[problem ?? "not-done"]}`;

/** The edits of a view by message id, for the rows. */
export const editsById = (
  edits: ReadonlyArray<MessageEditViewEncoded>,
): ReadonlyMap<string, MessageEditViewEncoded> =>
  new Map(edits.map((edit) => [edit.messageId, edit]));

/**
 * An edit the window has just saved and no view of the main process
 * speaks for yet: the edit box closes at Save, and the main process's view, with
 * that edit in `edits`, arrives a frame or two later, so the window shows
 * `text` meanwhile, in place of the saved text it was edited from
 * (`savedText`), rather than flash the old text. It lasts until a view
 * takes over (`MessageEditing.viewArrived`): one that shows the edit
 * itself ({@link isShownByView}), or any view after the save answered;
 * from then on the view alone says what shows.
 */
export interface JustSavedEdit {
  readonly messageId: string;
  readonly text: string;
  readonly savedText: string;
}

/**
 * The edit a message shows: the view's (`edits`), else one the window has
 * just saved, while the message's saved text is still the one it was
 * edited from (a newer saved text is the view's word, so it shows), as
 * "saving".
 */
export const shownEditOf = (
  message: { readonly id: string; readonly text: string },
  edits: ReadonlyMap<string, MessageEditViewEncoded>,
  justSaved: ReadonlyMap<string, JustSavedEdit>,
): Pick<MessageEditViewEncoded, "text" | "status" | "problem" | "refusal"> | undefined => {
  const edit = edits.get(message.id);
  if (edit !== undefined) {
    return edit;
  }
  const saved = justSaved.get(message.id);
  return saved === undefined || saved.savedText !== message.text
    ? undefined
    : { text: saved.text, status: "saving", problem: null };
};

/**
 * Whether the view itself now shows what `saved`, an edit just saved, is
 * about: it names the edit, or the message no longer holds the text it
 * was edited from, or is not there.
 */
export const isShownByView = (
  saved: JustSavedEdit,
  messages: ReadonlyArray<{ readonly id: string; readonly text: string }>,
  edits: ReadonlyArray<{ readonly messageId: string }>,
): boolean =>
  edits.some((edit) => edit.messageId === saved.messageId) ||
  messages.find((message) => message.id === saved.messageId)?.text !== saved.savedText;

/**
 * The message the Up arrow in an empty text box edits: the last of
 * `messages` the window offers Edit on (`offersEdit`, with `deletes`, the
 * ids of messages with a delete out or failed), or `undefined` for none. A
 * deleted message is never editable (`canEdit` is false).
 */
export const lastEditable = <Message extends { readonly id: string; readonly canEdit: boolean }>(
  messages: ReadonlyArray<Message>,
  deletes: ReadonlySet<string> = new Set(),
): Message | undefined => messages.findLast((message) => offersEdit(message, deletes));

/**
 * The hint under the edit box. Only the person's own messages are edited,
 * which they may always delete, so saving one empty asks to delete it;
 * one whose text may be empty (`savesEmptyText`: it has files, or files not carried over) saves the
 * empty text instead, and its hint says nothing of deleting.
 */
export const editHintOf = (savesEmpty: boolean) =>
  savesEmpty
    ? "Esc to cancel · Enter to save"
    : "Esc to cancel · Enter to save · Saving it empty asks to delete it";

/** What an edit on its way says where "(edited)" goes. */
export const savingLabel = "Saving…";

/**
 * Before the hint, when the main process did not take the last save of
 * the message (`MessageEditing.notSaved`): the box holds what was typed.
 */
export const editNotSavedLine = "Not saved. Try again.";

/**
 * Under a message whose save was not taken while another edit box was open
 * in the list: what was typed waits as its draft, which Edit opens.
 */
export const draftNotSavedLine = "Edit not saved. Your text is kept.";

/**
 * The Up arrow in an empty text box: opens the edit box (`start`) on the
 * last of `messages` the window offers Edit on (`offersEdit`, with
 * `deletes`, the view's), unless editing is off now
 * (`blocked`, from {@link editBlockedReason}) or there is none. Nor while
 * the list shows any of the person's messages the server has not saved
 * (`unsent`, which the list draws after `messages`): the newest of theirs
 * is then one that cannot be edited, and an older one, maybe far up the
 * list, is not what they meant. Says whether it did.
 */
export const editLastOf = (
  messages: ReadonlyArray<{ readonly id: string; readonly canEdit: boolean }>,
  unsent: ReadonlyArray<unknown>,
  deletes: ReadonlyArray<{ readonly messageId: string }>,
  blocked: string | null,
  start: (messageId: string) => void,
): boolean => {
  const last = lastEditable(messages, new Set(deletes.map((entry) => entry.messageId)));
  if (blocked !== null || unsent.length > 0 || last === undefined) {
    return false;
  }
  start(last.id);
  return true;
};
