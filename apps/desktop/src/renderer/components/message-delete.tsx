import {
  type ChannelMessagesViewEncoded,
  deleteAsOf,
  type MessagesViewEncoded,
  type MessageViewEncoded,
} from "@zeke/shared";
import {
  type Ref,
  type RefObject,
  useCallback,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { useMentionPeople } from "../lib/mentionPeople.ts";
import { focusRowActions, type MessageBarStore } from "../lib/messageBar.ts";
import { deleteDialogWords, deleteNotTakenLine } from "../lib/messageDeletes.ts";
import { deletedAccountName, formatTime } from "../lib/messageGroups.ts";
import { mentionNamesOf, mentionsKeyOf, pendingEditMentionNames } from "../lib/mentions.ts";
import { rowUnderKey } from "../lib/rowKeys.ts";
import type { MessageActions } from "../lib/useMessages.ts";
import { MessageText } from "./message-text.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog.tsx";
import { useShortcut } from "./ui/shortcuts.tsx";

/**
 * Deleting a message where it is shown: the confirmation, and the line
 * under a delete that was not done. The rows (`message-rows.tsx`) ask for
 * the confirmation and draw the rest; the rules are in
 * `lib/messageDeletes.ts`. The main process owns the delete from the
 * confirmation on: the row shows "Deleting…" until it is done, then leaves
 * the list (or, with replies left, shows "This message was deleted.").
 */

type MessageDeleteViewEncoded = ChannelMessagesViewEncoded["deletes"][number];
type MessageEditViewEncoded = ChannelMessagesViewEncoded["edits"][number];

/**
 * What a list of messages gives its rows for deleting, as plain values and
 * calls that keep their identity, so the memoised rows render again only
 * when their own values change.
 */
export interface ListDeleting {
  /** Why Delete is off now ("You are offline"), or `null`: the same reason as Edit's. */
  readonly blocked: string | null;
  /**
   * Whether the person may delete others' messages here
   * (`ChannelMessagesView.moderates`): with each message's `canEdit`, how
   * they may delete it (`deleteAsOf`).
   */
  readonly moderates: boolean;
  /**
   * Whether the person deletes others' messages here in Slack too: the
   * channel is synced with Slack (`ChannelMessagesView.slackModerated`), so
   * a message from Slack is theirs to delete as well (`deleteAsOf`), and
   * the confirmation says it goes from Slack too.
   */
  readonly slackModerated: boolean;
  /** The person's deletes not done yet (`ChannelMessagesView.deletes`). */
  readonly deletes: ReadonlyArray<MessageDeleteViewEncoded>;
  /** Opens the list's confirmation for `messageId`. */
  readonly onDelete: (messageId: string) => void;
  readonly onRetry: (messageId: string) => Promise<unknown>;
  readonly onCancel: (messageId: string) => Promise<unknown>;
}

/**
 * The text box of the list whose rows are in `content`: the channel's
 * message box beside the main list, the reply box in the thread panel
 * (each list and its box share a `data-message-column`); `null` when the
 * list has none (the person cannot post there).
 */
export const listTextBox = (content: HTMLElement | null): HTMLElement | null =>
  content?.closest("[data-message-column]")?.querySelector<HTMLElement>("[data-list-text-box]") ??
  null;

/**
 * The scrolling list of messages that holds `content`, marked
 * `data-list-scroller` (and focusable from code, `tabIndex={-1}`): where
 * the focus goes after a delete in a list that has no text box (a channel
 * the person only views, "Join #channel").
 */
export const listScroller = (content: HTMLElement | null): HTMLElement | null =>
  content?.closest<HTMLElement>("[data-list-scroller]") ?? null;

/** Whether `answer`, a view the main process answered, says the delete of `messageId` failed. */
const deleteFailedIn = (answer: MessagesViewEncoded | undefined, messageId: string) =>
  answer?.channel?.deletes.some(
    (entry) => entry.messageId === messageId && entry.status === "failed",
  ) === true;

/**
 * Whether the main process did not take the delete of `messageId`: its
 * call failed (no `answer`), or its answer holds no delete of it while
 * still showing the message, not deleted (in the main list or the open
 * thread). A message the answer no longer shows is gone: taken.
 */
export const deleteNotTaken = (answer: MessagesViewEncoded | undefined, messageId: string) => {
  const channel = answer?.channel;
  if (channel === undefined) {
    return true;
  }
  if (channel === null || channel.deletes.some((entry) => entry.messageId === messageId)) {
    return false;
  }
  const shown = [
    ...channel.messages,
    ...(channel.thread?.parent === null || channel.thread === null ? [] : [channel.thread.parent]),
    ...(channel.thread?.replies ?? []),
  ].find((message) => message.id === messageId);
  return shown !== undefined && !shown.deleted;
};

/** A confirmation asked for, by a row or by an edit box saved empty. */
export interface DeleteRequest {
  readonly messageId: string;
  /**
   * Where the focus goes back if the person cancels, while it is still
   * in the page: an edit box's text, which stays open behind the dialog.
   * Without it, what had the focus when the dialog opened, else the row's
   * More (`focusRowActions`, which brings the bar back for it). After a
   * delete, never: see {@link DeleteMessageDialog}.
   */
  readonly returnFocus?: HTMLElement | null;
  /** Called once the delete is handed to the main process (an edit box closes then). */
  readonly onConfirmed?: () => void;
}

/** What the list's one confirmation opens with (`DeleteMessageDialog`'s `ref`). */
export interface DeleteDialogHandle {
  readonly open: (request: DeleteRequest) => void;
}

/**
 * What a list of messages (`content`, the element holding its rows) needs
 * for deleting: the rows' {@link ListDeleting}, the call that opens its
 * one confirmation (`ask`, for the edit box saved empty too), and the
 * `dialogRef` to put on its {@link DeleteMessageDialog}.
 *
 * Backspace and Delete open the confirmation for the row that has the bar
 * (`lib/messageBar.ts`: the row holding the focus, else the one under the
 * pointer) when the person may delete its message and it is not being
 * deleted already, with the guards of the E key (`rowUnderKey`): never
 * while a text field has the focus, during an input method's composition,
 * with a menu or dialog open, while the list is hidden, or while deleting
 * is off (`blocked`).
 */
export function useListDeleting({
  blocked,
  moderates,
  slackModerated,
  deletes,
  actions,
  content,
  bar,
}: {
  blocked: string | null;
  moderates: boolean;
  slackModerated: boolean;
  deletes: ReadonlyArray<MessageDeleteViewEncoded>;
  actions: Pick<MessageActions, "retryDelete" | "cancelDelete">;
  content: RefObject<HTMLElement | null>;
  bar: MessageBarStore;
}) {
  const dialogRef = useRef<DeleteDialogHandle>(null);
  const ask = useCallback((request: DeleteRequest) => dialogRef.current?.open(request), []);
  const onDelete = useCallback((messageId: string) => ask({ messageId }), [ask]);
  const { retryDelete, cancelDelete } = actions;
  const listDeleting = useMemo<ListDeleting>(
    () => ({
      blocked,
      moderates,
      slackModerated,
      deletes,
      onDelete,
      onRetry: retryDelete,
      onCancel: cancelDelete,
    }),
    [blocked, moderates, slackModerated, deletes, onDelete, retryDelete, cancelDelete],
  );
  const rowToDelete = () =>
    blocked === null ? rowUnderKey(content.current, bar, "canDelete") : undefined;
  const onKey = () => {
    const messageId = rowToDelete();
    if (messageId !== undefined) {
      onDelete(messageId);
    }
  };
  const when = () => rowToDelete() !== undefined;
  useShortcut("backspace", onKey, { when });
  useShortcut("delete", onKey, { when });
  return { listDeleting, ask, dialogRef };
}

/** What the confirmation shows of the message: as the list shows it now. */
interface Shown {
  readonly deleteAs: "own" | "moderator";
  readonly authorId: string | null;
  /** `null` for an account that no longer exists. */
  readonly authorName: string | null;
  readonly sentAt: string;
  readonly text: string;
  /** Whether `text` is an edit not saved yet, whose tokens show by the people at hand too. */
  readonly pending: boolean;
  readonly mentionsKey: string | null;
}

/**
 * Message `messageId` as {@link Shown} from the list's rows and edits now,
 * or `undefined` once it is not there to delete: gone, deleted, or no
 * longer the person's to delete (`deleteAsOf`).
 */
const shownOf = (
  messageId: string,
  rows: ReadonlyArray<MessageViewEncoded>,
  edits: ReadonlyArray<MessageEditViewEncoded>,
  moderates: boolean,
  slackModerated: boolean,
): Shown | undefined => {
  const message = rows.find((row) => row.id === messageId);
  const deleteAs = message === undefined ? null : deleteAsOf(message, moderates, slackModerated);
  if (message === undefined || deleteAs === null) {
    return undefined;
  }
  const edit = edits.find((entry) => entry.messageId === message.id);
  return {
    deleteAs,
    authorId: message.author?.userId ?? null,
    authorName: message.author?.name ?? null,
    sentAt: message.sentAt,
    text: edit?.text ?? message.text,
    pending: edit !== undefined,
    mentionsKey: mentionsKeyOf(message.mentions),
  };
};

/** The confirmation open: what asked for it and what had the focus then. */
interface Asked {
  readonly request: DeleteRequest;
  /** What had the focus when it opened. */
  readonly opener: Element | null;
  /** The message as the list showed it then. */
  readonly atOpen: Shown;
}

/**
 * The one confirmation of a list of messages, opened by `ref`
 * ({@link DeleteDialogHandle}) for one of `rows` the person may delete
 * (`deleteAsOf`, with `moderates`), so asking renders this dialog and no
 * row.
 *
 * "Delete this message?", or for an owner or admin deleting someone
 * else's, "Delete Maya's message?" with "Maya is not told."
 * (`deleteDialogWords`). The message is
 * quoted on a panel, as the row shows it now (an edit not saved yet
 * included, and an edit from elsewhere as soon as the view brings it, so
 * nobody confirms deleting text they have not seen): its author, time and
 * text, drawn by `MessageText` as text only, links included; a long one
 * scrolls inside the panel (at most 7 lines high), so the person can read
 * all of what they delete. A message deleted elsewhere (a deleted row, or
 * among `droppedIds`), or no longer theirs to delete, while it is open
 * closes it for good; a row merely missing for a moment (a page that
 * replaced the run) only hides it until the row is back. The focus starts on
 * Cancel, the safe choice; Escape or Cancel close it and the focus goes
 * back ({@link DeleteRequest.returnFocus}). Delete hands the delete to the
 * main process and the dialog closes when that call answers, which is at
 * once: the row then says "Deleting…", and once the server answers it
 * leaves the list, or says why it was not deleted with Try again. A call
 * the main process does not take (`deleteNotTaken`) keeps the dialog open
 * and says so, for Delete again or Cancel.
 * After Delete the focus goes to the list's text box (`listTextBox`),
 * or the list itself when it has none (`listScroller`): the row is on its
 * way out, and a deleted message that keeps its place for its replies
 * offers nothing to focus. Only a delete that failed at once keeps its row
 * with its bar, whose More takes the focus then.
 */
export function DeleteMessageDialog({
  ref,
  rows,
  moderates,
  slackModerated,
  droppedIds,
  edits,
  viewerId,
  content,
  deleteMessage,
}: {
  ref: Ref<DeleteDialogHandle>;
  /** The messages the list shows, which a request names. */
  rows: ReadonlyArray<MessageViewEncoded>;
  /** Whether the person may delete others' messages here (`ChannelMessagesView.moderates`). */
  moderates: boolean;
  /** Whether their delete of another's message goes to Slack too (`ChannelMessagesView.slackModerated`). */
  slackModerated: boolean;
  /** The messages known deleted and dropped from the lists (`ChannelMessagesView.droppedIds`). */
  droppedIds: ReadonlyArray<string> | undefined;
  /** The edits not saved yet, whose text the rows show. */
  edits: ReadonlyArray<MessageEditViewEncoded>;
  viewerId: string;
  /** The element holding the list's rows, to find a row's More. */
  content: RefObject<HTMLElement | null>;
  deleteMessage: MessageActions["deleteMessage"];
}) {
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState<Asked | null>(null);
  const [notTaken, setNotTaken] = useState(false);
  const confirmed = useRef(false);
  // The delete failed at once (offline): its row stays, saying why.
  const failedAtOnce = useRef(false);
  const cancelId = useId();
  const { people, inChannel } = useMentionPeople();
  // Delete was pressed and its call has not said it was not taken.
  const [confirming, setConfirming] = useState(false);
  // As the list shows the message now; once it is gone, as it was when the
  // dialog opened, while the dialog closes.
  const live =
    asked === null
      ? undefined
      : shownOf(asked.request.messageId, rows, edits, moderates, slackModerated);
  const shown = live ?? asked?.atOpen ?? null;
  // Its row merely missing for a moment (not known deleted): hidden until
  // the row is back.
  const absent =
    asked !== null &&
    !rows.some((row) => row.id === asked.request.messageId) &&
    droppedIds?.includes(asked.request.messageId) !== true;
  // Deleted elsewhere (or no longer the person's to delete) while open:
  // nothing is left to confirm, so it closes, in this very render.
  const lost = open && live === undefined && !confirming && !absent;
  const shownOpen = open && !lost && !(absent && !confirming);
  // And closes for good, set during this render (React's way to adjust
  // state from what it renders): left open underneath, it would come back
  // by itself if the message became the person's to delete again (a role
  // given back, a row loaded again).
  if (lost) {
    setOpen(false);
  }

  useImperativeHandle(
    ref,
    () => ({
      open: (request) => {
        const atOpen = shownOf(request.messageId, rows, edits, moderates, slackModerated);
        if (atOpen === undefined) {
          return;
        }
        confirmed.current = false;
        failedAtOnce.current = false;
        setConfirming(false);
        setNotTaken(false);
        setAsked({ request, opener: document.activeElement, atOpen });
        setOpen(true);
      },
    }),
    [rows, moderates, slackModerated, edits],
  );

  /** The row of the message asked about, if it is still in the list. */
  const shownRow = () =>
    asked === null
      ? undefined
      : [...(content.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [])].find(
          (element) => element.dataset["messageId"] === asked.request.messageId,
        );

  /** Focuses the More of the shown message's row; returns what took the focus, if anything. */
  const focusRowMore = () => {
    const row = shownRow();
    return row !== undefined &&
      focusRowActions(row, "More") &&
      document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  };

  const finalFocus = () => {
    if (asked === null) {
      return null;
    }
    if (confirmed.current) {
      return (
        (failedAtOnce.current ? focusRowMore() : null) ??
        listTextBox(content.current) ??
        listScroller(content.current)
      );
    }
    const back = asked.request.returnFocus;
    if (back?.isConnected === true) {
      return back;
    }
    const opener = asked.opener;
    if (
      opener instanceof HTMLElement &&
      opener.isConnected &&
      opener !== document.body &&
      opener.closest('[role="menu"]') === null
    ) {
      return opener;
    }
    // Its row may be gone (deleted elsewhere): the list's text box, else the list.
    return focusRowMore() ?? listTextBox(content.current) ?? listScroller(content.current);
  };

  const words =
    shown === null ? null : deleteDialogWords(shown.deleteAs, shown.authorName, slackModerated);
  const mentions =
    shown === null
      ? mentionNamesOf(null, viewerId, false)
      : shown.pending
        ? pendingEditMentionNames(people, inChannel, shown.mentionsKey, viewerId)
        : mentionNamesOf(shown.mentionsKey, viewerId, false);

  return (
    <AlertDialog open={shownOpen} onOpenChange={setOpen}>
      <AlertDialogContent
        initialFocus={() => document.getElementById(cancelId)}
        finalFocus={finalFocus}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{words?.title}</AlertDialogTitle>
          <AlertDialogDescription>{words?.description}</AlertDialogDescription>
        </AlertDialogHeader>
        {shown === null ? null : (
          <div className="flex max-h-40 min-w-0 gap-2.5 overflow-y-auto rounded-lg bg-sidebar px-3 py-2.5">
            <InitialAvatar userId={shown.authorId} name={shown.authorName} size="quote" />
            <div className="flex min-w-0 flex-1 flex-col text-[13px]/5">
              <p className="flex min-w-0 items-baseline gap-2">
                <span className="truncate font-semibold">
                  {shown.authorName ?? deletedAccountName}
                </span>
                <time dateTime={shown.sentAt} className="shrink-0 text-xs/5 text-muted-foreground">
                  {formatTime(shown.sentAt)}
                </time>
              </p>
              {/* Links in a quote are plain text: the dialog is about deleting. */}
              <MessageText text={shown.text} mentions={mentions} />
            </div>
          </div>
        )}
        {notTaken ? (
          <p role="alert" className="text-[13px]/5 text-destructive">
            {deleteNotTakenLine}
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel id={cancelId}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            action={() => {
              if (asked === null) {
                return undefined;
              }
              confirmed.current = true;
              setConfirming(true);
              setNotTaken(false);
              const { request } = asked;
              return deleteMessage(request.messageId).then((answer) => {
                if (deleteNotTaken(answer, request.messageId)) {
                  // Rejected, so the dialog stays open, saying so.
                  confirmed.current = false;
                  setConfirming(false);
                  setNotTaken(true);
                  throw new Error("The delete was not taken.");
                }
                failedAtOnce.current = deleteFailedIn(answer, request.messageId);
                request.onConfirmed?.();
              });
            }}
          >
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
