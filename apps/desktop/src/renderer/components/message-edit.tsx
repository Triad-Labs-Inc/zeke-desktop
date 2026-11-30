import type { ChannelMessagesViewEncoded } from "@zeke/shared";
import {
  createContext,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useMentionPeople } from "../lib/mentionPeople.ts";
import { focusRowActions, type MessageBarStore } from "../lib/messageBar.ts";
import { rowUnderKey } from "../lib/rowKeys.ts";
import { draftNotSavedLine, isShownByView, type JustSavedEdit } from "../lib/messageEdits.ts";
import { dayAndTime } from "../lib/messageGroups.ts";
import { mentionNamesOf, pendingEditMentionNames, toTypedText } from "../lib/mentions.ts";
import type { ChannelEntry } from "../lib/useChannels.ts";
import type { MessageEditing, TypedDraft } from "../lib/useMessageEditing.ts";
import type { MessageActions, MessagesController } from "../lib/useMessages.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import type { ComposerMentions } from "./mention-picker.tsx";
import { type DeleteRequest, listScroller, listTextBox } from "./message-delete.tsx";
import { MessageComposer } from "./message-composer.tsx";
import { MessageText } from "./message-text.tsx";
import { Button } from "./ui/button.tsx";
import { useShortcut } from "./ui/shortcuts.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * Editing a message where it is shown: the edit box in place of its text,
 * the text being saved, the "(edited)" mark, and the line under an edit
 * that was not saved. The rows (`message-rows.tsx`) draw them; the rules
 * are in `lib/messageEdits.ts` and `lib/useMessageEditing.ts`.
 */

type MessageEditViewEncoded = ChannelMessagesViewEncoded["edits"][number];

/**
 * What a list of messages gives its rows for editing, as plain values and
 * calls that keep their identity, so the memoised rows render again only
 * when their own values change.
 */
export interface ListEditing {
  /** The message whose edit box is open in this list, or `null`. */
  readonly editingId: string | null;
  /** Why Edit is off now ("You are offline"), or `null` when it is on (`editBlockedReason`). */
  readonly blocked: string | null;
  /** The person's edits not saved yet (`ChannelMessagesView.edits`). */
  readonly edits: ReadonlyArray<MessageEditViewEncoded>;
  /** Edits saved in this list that no view speaks for yet (`MessageEditing.justSaved`). */
  readonly justSaved: ReadonlyMap<string, JustSavedEdit>;
  /** Messages whose last save was not taken (`MessageEditing.notSaved`). */
  readonly notSaved: ReadonlySet<string>;
  readonly onEdit: (messageId: string) => void;
  readonly onRetry: (messageId: string) => Promise<unknown>;
  readonly onCancel: (messageId: string) => Promise<unknown>;
}

/**
 * What the one edit box of a list needs besides its message, provided by
 * the list (`message-list.tsx`, `thread-panel.tsx`) and read only by
 * {@link MessageEditBox}, so a change of it renders no other row.
 */
export interface EditBoxPlace {
  readonly entry: AccountWorkspace;
  readonly channel: ChannelEntry;
  readonly messages: MessagesController;
  readonly mentions: ComposerMentions;
  readonly editing: MessageEditing;
  /**
   * Saves `sentText` as the new text of `messageId`, edited from
   * `savedText`, and closes the box, showing `sentText` from then on;
   * `typed`, what the box held, comes back if the save is not taken.
   */
  readonly save: (
    messageId: string,
    sentText: string,
    savedText: string,
    typed: TypedDraft,
  ) => void;
  /** Opens the list's delete confirmation: the edit box saved empty (`message-delete.tsx`). */
  readonly askDelete: (request: DeleteRequest) => void;
}

export const EditBoxContext = createContext<EditBoxPlace | null>(null);

/**
 * The message box (`MessageComposer` with `edit`) in place of a message's
 * text, opened on the text the person is editing: `pendingText`, an edit
 * not saved yet, when there is one, else the saved text. Its tokens show
 * as names from the message's own mentions, then the people at hand
 * (`toTypedText`). When it closes and nothing else took the focus, the
 * focus goes back to what had it when the edit started, else to the row's
 * More in its bar (`focusRowActions`, which brings the bar), else, the row
 * gone, to the list's text box or the list (`listTextBox`, `listScroller`).
 *
 * Saving it empty opens the list's delete confirmation (only the person's
 * own messages are edited, which they may always delete), the box staying
 * open behind it: Cancel gives the box's text the focus back, and Delete
 * closes the box, forgetting what was typed, as the row turns to
 * "Deleting…". A message that may be empty (`savesEmpty`: it has files, or files not carried over)
 * saves its empty text instead, keeping its files.
 */
export function MessageEditBox({
  messageId,
  savedText,
  pendingText,
  mentionsKey,
  readerId,
  isPlainReply,
  savesEmpty,
}: {
  messageId: string;
  savedText: string;
  pendingText: string | null;
  mentionsKey: string | null;
  readerId: string;
  isPlainReply: boolean;
  savesEmpty: boolean;
}) {
  const place = useContext(EditBoxContext);
  const { people } = useMentionPeople();
  const inChannel = place?.mentions.inChannel ?? false;
  // Decided once, when the box opens.
  const [texts] = useState(() => {
    const names = new Map(people.map((person) => [person.userId, person.name]));
    for (const [userId, name] of mentionNamesOf(mentionsKey, readerId).names) {
      names.set(userId, name);
    }
    const saved = toTypedText(savedText, names, inChannel);
    return {
      saved,
      start: pendingText === null ? saved : toTypedText(pendingText, names, inChannel),
    };
  });
  const [opener] = useState(() => place?.editing.opener() ?? null);
  // Opened again by a refused save, it may leave the focus where the
  // person is writing (`takesFocusOnOpen`).
  const [takesFocus] = useState(() => place?.editing.takesFocusOnOpen(messageId) ?? true);
  const wrapper = useRef<HTMLDivElement>(null);
  const boxMounted = place?.editing.boxMounted;
  useEffect(
    () =>
      boxMounted === undefined || wrapper.current === null
        ? undefined
        : boxMounted(wrapper.current),
    [boxMounted],
  );
  useEffect(() => {
    const row = wrapper.current?.closest("li");
    // Found now: once the row has left (its message deleted elsewhere), it
    // leads nowhere.
    const scroller = listScroller(wrapper.current);
    return () => {
      // After the box has gone and whatever comes next has taken the focus.
      queueMicrotask(() => {
        const active = document.activeElement;
        if (active !== null && active !== document.body && active.isConnected) {
          return;
        }
        if (opener instanceof HTMLElement && opener !== document.body && opener.isConnected) {
          opener.focus();
        } else if (row?.isConnected === true && focusRowActions(row, "More")) {
          return;
        } else if (scroller?.isConnected === true) {
          // Never the page's body, where a Backspace meant for the text
          // would ask to delete the row under the pointer.
          (listTextBox(scroller) ?? scroller).focus();
        }
      });
    };
  }, [opener]);
  if (place === null) {
    return null;
  }
  return (
    <div ref={wrapper} className="flex min-w-0 flex-1">
      <MessageComposer
        entry={place.entry}
        channel={place.channel}
        messages={place.messages}
        mentions={place.mentions}
        label="Edit message"
        typing={null}
        queueLine={null}
        edit={{
          messageId,
          savedText,
          savedTypedText: texts.saved.text,
          start: texts.start,
          isPlainReply,
          savesEmpty,
          drafts: place.editing.drafts,
          onSave: (sentText, typed) => place.save(messageId, sentText, savedText, typed),
          onCancel: place.editing.close,
          notSaved: place.editing.notSaved.has(messageId),
          takesFocus,
          onSaveEmpty: (textBox) =>
            place.askDelete({
              messageId,
              returnFocus: textBox,
              onConfirmed: () => {
                place.editing.drafts.setDraft(messageId, "");
                place.editing.close();
              },
            }),
        }}
      />
    </div>
  );
}

/**
 * The text of an edit not saved yet, drawn in place of the saved text:
 * the main process shows it from the save on (`edits`), and the window
 * until a view of the main process takes over (`shownEditOf`). Its tokens show by
 * the message's own mentions, then the people at hand, since the server
 * has not said yet what it mentions. A quiet `label` follows it where
 * "(edited)" goes: "Saving…" while it is on its way, or "Deleting…" while
 * the message is being deleted.
 */
export function PendingEditText({
  text,
  label,
  mentionsKey,
  readerId,
  onOpenLink,
}: {
  text: string;
  label: string | null;
  mentionsKey: string | null;
  readerId: string;
  onOpenLink: (url: string) => void;
}) {
  const { people, inChannel } = useMentionPeople();
  const mentions = useMemo(
    () => pendingEditMentionNames(people, inChannel, mentionsKey, readerId),
    [people, inChannel, mentionsKey, readerId],
  );
  const after = useMemo(
    () => (label === null ? null : <span className="text-xs text-muted-foreground">{label}</span>),
    [label],
  );
  return <MessageText text={text} onOpenLink={onOpenLink} mentions={mentions} after={after} />;
}

/** "Today at 10:31" as the middle of a sentence: "today at 10:31", "23 Nov at 10:31". */
const editedWhen = (editedAt: string, now: Date) => {
  const words = dayAndTime(editedAt, now);
  return words.startsWith("Today") || words.startsWith("Yesterday")
    ? words.charAt(0).toLowerCase() + words.slice(1)
    : words;
};

/**
 * "(edited)" after an edited message's text, in the secondary colour:
 * pointing at it or reaching it with Tab shows when ("Edited today at
 * 10:31"). It is a button (the `inline` variant), so the keyboard reaches
 * its tooltip, and the tooltip names it (`type="label"`: UI SDK points
 * its `aria-labelledby` at the tooltip's text, which is always in the
 * page), so a screen reader reads "Edited today at 10:31" once, and UI SDK
 * finds the trigger named.
 *
 * The row keeps the mark while `editedAt` stays (it is memoised), which
 * can be past midnight: "today" is worked out again each time the tooltip
 * opens, from the clock then, so it never says "today" of yesterday when
 * it shows.
 */
export function EditedMark({ editedAt }: { editedAt: string }) {
  const [now, setNow] = useState(() => new Date());
  const when = editedWhen(editedAt, now);
  return (
    <Tooltip
      type="label"
      onOpenChange={(open) => {
        if (open) {
          setNow(new Date());
        }
      }}
    >
      <TooltipTrigger
        render={<Button variant="inline" size="inline" className="text-xs text-muted-foreground" />}
      >
        (edited)
      </TooltipTrigger>
      <TooltipContent side="top" render={<span />}>
        Edited {when}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Whether a line under a message is to be announced when it shows
 * (`shown`): only one that appears on a row already drawn, a failure that
 * happens while the person looks at the list. A line there since its row
 * was first drawn (a channel opened on failures already there, a row
 * loaded later) is read with its row, not announced, or opening a channel
 * would announce every one. Once such a line goes, the next one announces.
 * Set during render, React's way to adjust state from what it renders.
 */
export const useAnnouncedLine = (shown: boolean): boolean => {
  const [sinceFirstDraw, setSinceFirstDraw] = useState(shown);
  if (sinceFirstDraw && !shown) {
    setSinceFirstDraw(false);
  }
  return shown && !sinceFirstDraw;
};

/**
 * {@link useAnnouncedLine} for a row's several lines of one kind, each
 * named by a key (a reaction's emoji): of the keys `shown` now, those to
 * be announced. A key there since the row was first drawn is not, until
 * its line goes and comes back.
 */
export const useAnnouncedLines = (shown: ReadonlyArray<string>): ReadonlySet<string> => {
  const [sinceFirstDraw, setSinceFirstDraw] = useState<ReadonlySet<string>>(() => new Set(shown));
  const kept = [...sinceFirstDraw].filter((key) => shown.includes(key));
  if (kept.length < sinceFirstDraw.size) {
    setSinceFirstDraw(new Set(kept));
  }
  return new Set(shown.filter((key) => !sinceFirstDraw.has(key)));
};

/**
 * Under a message whose edit, delete or reaction was not done, where an
 * unsent message says why it was not sent: `line`, the reason, announced
 * when it comes while the list is shown (`role="alert"`, with `announce`,
 * from {@link useAnnouncedLine}); Try again (asks again: the same text,
 * the delete, the press), with `retrying` announced while it is out; for
 * an edit, Edit (`onEdit`: back into the box with the text not saved, so
 * nothing typed is lost); and Cancel (the message stays as it is saved),
 * or another word for it (`cancelLabel`, `cancelling`: a reaction's
 * Dismiss). The buttons are described by the reason.
 *
 * Try again and Cancel make the line go. The focus they held then goes
 * back to the row's actions (its More, `focusRowActions`, which brings the
 * bar), or, for a row that offers none (being deleted), to the list's text
 * box, else the list (`listTextBox`, `listScroller`): never to the page's
 * body. Only when the focus did fall there: whatever took it meanwhile
 * keeps it.
 */
export function FailedChangeLine({
  messageId,
  line,
  announce,
  retrying,
  onRetry,
  onEdit,
  onCancel,
  cancelLabel = "Cancel",
  cancelling = "Cancelling",
}: {
  messageId: string;
  line: ReactNode;
  announce: boolean;
  retrying: string;
  onRetry: (messageId: string) => Promise<unknown>;
  onEdit?: ((messageId: string) => void) | undefined;
  onCancel: (messageId: string) => Promise<unknown>;
  cancelLabel?: string;
  cancelling?: string;
}) {
  const reasonId = useId();
  const wrapper = useRef<HTMLDivElement>(null);
  // Try again or Cancel was pressed: the line may go with the focus in it.
  const pressed = useRef(false);
  useEffect(() => {
    const row = wrapper.current?.closest("li") ?? null;
    return () => {
      if (!pressed.current || row === null) {
        return;
      }
      // After the line has gone and whatever comes next has taken the focus.
      queueMicrotask(() => {
        const active = document.activeElement;
        if (active !== null && active !== document.body && active.isConnected) {
          return;
        }
        if (row.isConnected && focusRowActions(row, "More")) {
          return;
        }
        (listTextBox(row) ?? listScroller(row))?.focus();
      });
    };
  }, []);
  const press = (call: (messageId: string) => Promise<unknown>) => () => {
    pressed.current = true;
    return call(messageId);
  };
  return (
    <div ref={wrapper} className="flex flex-wrap items-center gap-2 pt-0.5">
      <p
        id={reasonId}
        role={announce ? "alert" : undefined}
        className="text-xs/[18px] text-destructive"
      >
        {line}
      </p>
      <Button
        variant="outline"
        className="px-2 py-0.5"
        aria-describedby={reasonId}
        pendingAnnouncement={retrying}
        onClick={press(onRetry)}
      >
        Try again
      </Button>
      {onEdit === undefined ? null : (
        <Button
          variant="ghost"
          className="px-2 py-0.5"
          aria-describedby={reasonId}
          onClick={() => onEdit(messageId)}
        >
          Edit
        </Button>
      )}
      <Button
        variant="ghost"
        className="px-2 py-0.5"
        aria-describedby={reasonId}
        pendingAnnouncement={cancelling}
        onClick={press(onCancel)}
      >
        {cancelLabel}
      </Button>
    </div>
  );
}

/**
 * Under a message whose save the main process did not take while the
 * person had moved on to another edit box in the list: what they typed is
 * kept as the message's draft, and Edit opens the box on it, which says
 * "Not saved. Try again." too. Announced as {@link FailedChangeLine} is.
 */
export function DraftNotSavedLine({
  messageId,
  announce,
  onEdit,
}: {
  messageId: string;
  announce: boolean;
  onEdit: (messageId: string) => void;
}) {
  const reasonId = useId();
  return (
    <div className="flex flex-wrap items-center gap-2 pt-0.5">
      <p
        id={reasonId}
        role={announce ? "alert" : undefined}
        className="text-xs/[18px] text-destructive"
      >
        {draftNotSavedLine}
      </p>
      <Button
        variant="ghost"
        className="px-2 py-0.5"
        aria-describedby={reasonId}
        onClick={() => onEdit(messageId)}
      >
        Edit
      </Button>
    </div>
  );
}

/**
 * What a list of messages (`content`, the element holding its rows) needs
 * for editing: the rows' {@link ListEditing} and its edit box's
 * {@link EditBoxPlace} for {@link EditBoxContext}. The E key reads the
 * list's bar store (`bar`, `lib/messageBar.ts`), whose handlers the list
 * puts on `content`.
 *
 * The box closes by itself once its message is known deleted (here or
 * elsewhere: a deleted row, or among `droppedIds`) or being deleted. A row
 * merely missing for a moment (a page that replaced the run) keeps it:
 * the box comes back with its row, its text kept.
 *
 * E starts editing the person's own message whose row has the focus (the
 * row, its bar or anything in it), else the row under the pointer, in this
 * list only; never while a text field has the focus (UI SDK's shortcuts
 * leave a plain key typed there alone), during an input method's
 * composition, with a menu or dialog open, while the list is hidden
 * (Settings), or while editing is off (`blocked`). Which row is under the
 * pointer is the bar store's, so moving the pointer renders at most the
 * two rows the bar moves between.
 */
export function useListEditing({
  entry,
  channel,
  messages,
  mentions,
  editing,
  blocked,
  edits,
  rows,
  deletes,
  droppedIds,
  actions,
  content,
  bar,
  askDelete,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  messages: MessagesController;
  mentions: ComposerMentions;
  editing: MessageEditing;
  blocked: string | null;
  edits: ReadonlyArray<MessageEditViewEncoded>;
  /**
   * The list's messages as the view gives them, the same array until the
   * next view: a new one tells that a view arrived.
   */
  rows: ReadonlyArray<{ readonly id: string; readonly text: string; readonly deleted: boolean }>;
  /** The person's deletes not done yet (`ChannelMessagesView.deletes`). */
  deletes: ReadonlyArray<{ readonly messageId: string; readonly status: string }>;
  /** The messages known deleted and dropped from the lists (`ChannelMessagesView.droppedIds`). */
  droppedIds: ReadonlyArray<string> | undefined;
  actions: Pick<MessageActions, "saveEdit" | "retryEdit" | "cancelEdit">;
  content: RefObject<HTMLElement | null>;
  bar: MessageBarStore;
  /** Opens the list's delete confirmation (`useListDeleting`). */
  askDelete: (request: DeleteRequest) => void;
}) {
  const { start, save, viewArrived, editingId, justSaved, notSaved, close } = editing;
  const { saveEdit, retryEdit, cancelEdit } = actions;
  useEffect(() => {
    viewArrived((saved) => isShownByView(saved, rows, edits));
  }, [viewArrived, rows, edits]);
  // The box closes once its message is not there to edit: deleted
  // (elsewhere too: a deleted row, or dropped from the lists), or being
  // deleted (a delete confirmed). A row merely missing keeps it.
  const edited = editingId === null ? undefined : rows.find((row) => row.id === editingId);
  const editedGone =
    editingId !== null &&
    (droppedIds?.includes(editingId) === true ||
      edited?.deleted === true ||
      deletes.some((pending) => pending.messageId === editingId && pending.status === "deleting"));
  useEffect(() => {
    if (editedGone) {
      close();
    }
  }, [editedGone, close]);
  const listEditing = useMemo<ListEditing>(
    () => ({
      editingId,
      blocked,
      edits,
      justSaved,
      notSaved,
      onEdit: start,
      onRetry: retryEdit,
      onCancel: cancelEdit,
    }),
    [editingId, blocked, edits, justSaved, notSaved, start, retryEdit, cancelEdit],
  );
  const place = useMemo<EditBoxPlace>(
    () => ({
      entry,
      channel,
      messages,
      mentions,
      editing,
      save: (messageId, sentText, savedText, typed) =>
        save({ messageId, text: sentText, savedText }, () => saveEdit(messageId, sentText), typed),
      askDelete,
    }),
    [entry, channel, messages, mentions, editing, save, saveEdit, askDelete],
  );

  const rowToEdit = () =>
    blocked === null ? rowUnderKey(content.current, bar, "canEdit") : undefined;
  useShortcut(
    "e",
    () => {
      const messageId = rowToEdit();
      if (messageId !== undefined) {
        start(messageId);
      }
    },
    { when: () => rowToEdit() !== undefined },
  );
  return { listEditing, place };
}
