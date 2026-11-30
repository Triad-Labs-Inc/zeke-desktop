import type { ChannelMessagesViewEncoded, MessageViewEncoded } from "@zeke/shared";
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
import { deleteDialogWords, deleteProblemLine } from "../lib/messageDeletes.ts";
import { formatTime } from "../lib/messageGroups.ts";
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
import { Button } from "./ui/button.tsx";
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
  /** The person's deletes not done yet (`ChannelMessagesView.deletes`). */
  readonly deletes: ReadonlyArray<MessageDeleteViewEncoded>;
  /** Opens the list's confirmation for `messageId`. */
  readonly onDelete: (messageId: string) => void;
  readonly onRetry: (messageId: string) => Promise<unknown>;
  readonly onCancel: (messageId: string) => Promise<unknown>;
}

/** A confirmation asked for, by a row or by an edit box saved empty. */
export interface DeleteRequest {
  readonly messageId: string;
  /**
   * Where the focus goes back if the person cancels, while it is still
   * in the page: an edit box's text, which stays open behind the dialog.
   * Without it, what had the focus when the dialog opened, else the row's
   * More (`focusRowActions`, which brings the bar back for it).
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
  deletes,
  actions,
  content,
  bar,
}: {
  blocked: string | null;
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
    () => ({ blocked, deletes, onDelete, onRetry: retryDelete, onCancel: cancelDelete }),
    [blocked, deletes, onDelete, retryDelete, cancelDelete],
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
  readonly authorName: string;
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
 * (`deleteAs`), so asking renders this dialog and no row.
 *
 * "Delete this message?", or for an owner or admin deleting someone
 * else's, "Delete Maya's message?" with "Maya is not told." The message is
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
 */
export function DeleteMessageDialog({
  ref,
  rows,
  edits,
  viewerId,
  content,
  deleteMessage,
}: {
  ref: Ref<DeleteDialogHandle>;
  /** The messages the list shows, which a request names. */
  rows: ReadonlyArray<MessageViewEncoded>;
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
  const cancelId = useId();
  const { people, inChannel } = useMentionPeople();

  useImperativeHandle(
    ref,
    () => ({
      open: (request) => {
        const message = rows.find((row) => row.id === request.messageId);
        if (message === undefined || message.deleteAs === null || message.deleted) {
          return;
        }
        const edit = edits.find((entry) => entry.messageId === message.id);
        confirmed.current = false;
        setShown({
          request,
          deleteAs: message.deleteAs,
          authorId: message.author?.userId ?? null,
          authorName: message.author?.name ?? "Deleted account",
          sentAt: message.sentAt,
          text: edit?.text ?? message.text,
          pending: edit !== undefined,
          mentionsKey: mentionsKeyOf(message.mentions),
          opener: document.activeElement,
        });
        setOpen(true);
      },
    }),
    [rows, edits],
  );

  const finalFocus = () => {
    if (shown === null) {
      return null;
    }
    const back = shown.request.returnFocus;
    if (!confirmed.current && back?.isConnected === true) {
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
    const row = [
      ...(content.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? []),
    ].find((element) => element.dataset["messageId"] === shown.request.messageId);
    if (row !== undefined && focusRowActions(row, "More")) {
      return document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    return null;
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
            <InitialAvatar
              userId={shown.authorId}
              name={shown.authorId === null ? null : shown.authorName}
              size="quote"
            />
            <div className="flex min-w-0 flex-1 flex-col text-[13px]/5">
              <p className="flex min-w-0 items-baseline gap-2">
                <span className="truncate font-semibold">{shown.authorName}</span>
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
              return deleteMessage(request.messageId).then(() => request.onConfirmed?.());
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

/**
 * Under a message whose delete was not done, where a failed edit says
 * why: the reason, Try again (asks the server again) and Cancel (the
 * message stays as it is). The buttons are described by the reason.
 */
export function FailedDeleteLine({
  messageId,
  problem,
  onRetry,
  onCancel,
}: {
  messageId: string;
  problem: MessageDeleteViewEncoded["problem"];
  onRetry: (messageId: string) => Promise<unknown>;
  onCancel: (messageId: string) => Promise<unknown>;
}) {
  const reasonId = useId();
  return (
    <div className="flex flex-wrap items-center gap-2 pt-0.5">
      <p id={reasonId} className="text-xs/[18px] text-destructive">
        {deleteProblemLine(problem)}
      </p>
      <Button
        variant="outline"
        className="px-2 py-0.5"
        aria-describedby={reasonId}
        pendingAnnouncement="Deleting"
        onClick={() => onRetry(messageId)}
      >
        Try again
      </Button>
      <Button
        variant="ghost"
        className="px-2 py-0.5"
        aria-describedby={reasonId}
        pendingAnnouncement="Cancelling"
        onClick={() => onCancel(messageId)}
      >
        Cancel
      </Button>
    </div>
  );
}
