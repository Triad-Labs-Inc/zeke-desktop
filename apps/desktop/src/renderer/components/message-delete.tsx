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
import { deleteDialogWords } from "../lib/messageDeletes.ts";
import { deletedAccountName, formatTime } from "../lib/messageGroups.ts";
import { mentionNamesOf, mentionsKeyOf, pendingEditMentionNames } from "../lib/mentions.ts";
import type { MessageActions } from "../lib/useMessages.ts";
import { rowUnderKey } from "./message-edit.tsx";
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
 * the person only views, "Join to post").
 */
export const listScroller = (content: HTMLElement | null): HTMLElement | null =>
  content?.closest<HTMLElement>("[data-list-scroller]") ?? null;

/** Whether `answer`, a view the main process answered, says the delete of `messageId` failed. */
const deleteFailedIn = (answer: MessagesViewEncoded | undefined, messageId: string) =>
  answer?.channel?.deletes.some(
    (entry) => entry.messageId === messageId && entry.status === "failed",
  ) === true;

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
  deletes,
  actions,
  content,
  bar,
}: {
  blocked: string | null;
  moderates: boolean;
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
      deletes,
      onDelete,
      onRetry: retryDelete,
      onCancel: cancelDelete,
    }),
    [blocked, moderates, deletes, onDelete, retryDelete, cancelDelete],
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

/** What the confirmation shows of the message, taken when it opens. */
interface Shown {
  readonly request: DeleteRequest;
  readonly deleteAs: "own" | "moderator";
  readonly authorId: string | null;
  /** `null` for an account that no longer exists. */
  readonly authorName: string | null;
  readonly sentAt: string;
  readonly text: string;
  /** Whether `text` is an edit not saved yet, whose tokens show by the people at hand too. */
  readonly pending: boolean;
  readonly mentionsKey: string | null;
  /** What had the focus when it opened. */
  readonly opener: Element | null;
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
 * quoted on a panel, as the row shows it (an edit not saved yet included):
 * its author, time and text, drawn by `MessageText` as text only; a long
 * one scrolls inside the panel (at most 8 lines high), so the person can
 * read all of what they delete. The focus starts on Cancel, the safe
 * choice; Escape or Cancel close it and the focus goes back
 * ({@link DeleteRequest.returnFocus}). Delete hands the delete to the main
 * process and the dialog closes when that call answers, which is at once:
 * the row then says "Deleting…", and once the server answers it leaves the
 * list, or says why it was not deleted with Try again. A call the main
 * process does not answer closes it too: nothing is left waiting in it.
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
  /** The edits not saved yet, whose text the rows show. */
  edits: ReadonlyArray<MessageEditViewEncoded>;
  viewerId: string;
  /** The element holding the list's rows, to find a row's More. */
  content: RefObject<HTMLElement | null>;
  deleteMessage: MessageActions["deleteMessage"];
}) {
  const [open, setOpen] = useState(false);
  // The words stay while the dialog closes.
  const [shown, setShown] = useState<Shown | null>(null);
  const confirmed = useRef(false);
  // The delete failed at once (offline): its row stays, saying why.
  const failedAtOnce = useRef(false);
  const cancelId = useId();
  const { people, inChannel } = useMentionPeople();

  useImperativeHandle(
    ref,
    () => ({
      open: (request) => {
        const message = rows.find((row) => row.id === request.messageId);
        const deleteAs = message === undefined ? null : deleteAsOf(message, moderates);
        if (message === undefined || deleteAs === null) {
          return;
        }
        const edit = edits.find((entry) => entry.messageId === message.id);
        confirmed.current = false;
        failedAtOnce.current = false;
        setShown({
          request,
          deleteAs,
          authorId: message.author?.userId ?? null,
          authorName: message.author?.name ?? null,
          sentAt: message.sentAt,
          text: edit?.text ?? message.text,
          pending: edit !== undefined,
          mentionsKey: mentionsKeyOf(message.mentions),
          opener: document.activeElement,
        });
        setOpen(true);
      },
    }),
    [rows, moderates, edits],
  );

  /** The row of the message asked about, if it is still in the list. */
  const shownRow = () =>
    shown === null
      ? undefined
      : [...(content.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [])].find(
          (element) => element.dataset["messageId"] === shown.request.messageId,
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
    if (shown === null) {
      return null;
    }
    if (confirmed.current) {
      return (
        (failedAtOnce.current ? focusRowMore() : null) ??
        listTextBox(content.current) ??
        listScroller(content.current)
      );
    }
    const back = shown.request.returnFocus;
    if (back?.isConnected === true) {
      return back;
    }
    const opener = shown.opener;
    if (
      opener instanceof HTMLElement &&
      opener.isConnected &&
      opener !== document.body &&
      opener.closest('[role="menu"]') === null
    ) {
      return opener;
    }
    return focusRowMore();
  };

  const words = shown === null ? null : deleteDialogWords(shown.deleteAs, shown.authorName);
  const mentions =
    shown === null
      ? mentionNamesOf(null, viewerId)
      : shown.pending
        ? pendingEditMentionNames(people, inChannel, shown.mentionsKey, viewerId)
        : mentionNamesOf(shown.mentionsKey, viewerId);

  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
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
              {/* Links in a quote open nothing: the dialog is about deleting. */}
              <MessageText text={shown.text} onOpenLink={ignoreLink} mentions={mentions} />
            </div>
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel id={cancelId}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            action={() => {
              if (shown === null) {
                return undefined;
              }
              confirmed.current = true;
              const { request } = shown;
              return deleteMessage(request.messageId).then((answer) => {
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

const ignoreLink = () => {};
