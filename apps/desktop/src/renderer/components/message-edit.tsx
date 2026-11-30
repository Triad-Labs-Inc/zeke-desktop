import type { ChannelMessagesViewEncoded } from "@zeke/shared";
import {
  createContext,
  type RefObject,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useMentionPeople } from "../lib/mentionPeople.ts";
import { focusRowActions, useMessageBarStore } from "../lib/messageBar.ts";
import {
  draftNotSavedLine,
  editProblemLine,
  isShownByView,
  type JustSavedEdit,
} from "../lib/messageEdits.ts";
import { dayAndTime } from "../lib/messageGroups.ts";
import { mentionNamesOf, pendingEditMentionNames, toTypedText } from "../lib/mentions.ts";
import type { ChannelEntry } from "../lib/useChannels.ts";
import type { MessageEditing, TypedDraft } from "../lib/useMessageEditing.ts";
import type { MessageActions, MessagesController } from "../lib/useMessages.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import type { ComposerMentions } from "./mention-picker.tsx";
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
}

export const EditBoxContext = createContext<EditBoxPlace | null>(null);

/**
 * The message box (`MessageComposer` with `edit`) in place of a message's
 * text, opened on the text the person is editing: `pendingText`, an edit
 * not saved yet, when there is one, else the saved text. Its tokens show
 * as names from the message's own mentions, then the people at hand
 * (`toTypedText`). When it closes and nothing else took the focus, the
 * focus goes back to what had it when the edit started, else to the row's
 * More in its bar (`focusRowActions`, which brings the bar).
 */
export function MessageEditBox({
  messageId,
  savedText,
  pendingText,
  mentionsKey,
  readerId,
  isPlainReply,
}: {
  messageId: string;
  savedText: string;
  pendingText: string | null;
  mentionsKey: string | null;
  readerId: string;
  isPlainReply: boolean;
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
    return () => {
      // After the box has gone and whatever comes next has taken the focus.
      queueMicrotask(() => {
        const active = document.activeElement;
        if (active !== null && active !== document.body && active.isConnected) {
          return;
        }
        if (opener instanceof HTMLElement && opener.isConnected) {
          opener.focus();
        } else if (row?.isConnected === true) {
          focusRowActions(row, "More");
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
          drafts: place.editing.drafts,
          onSave: (sentText, typed) => place.save(messageId, sentText, savedText, typed),
          onCancel: place.editing.close,
          notSaved: place.editing.notSaved.has(messageId),
          takesFocus,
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
 * has not said yet what it mentions. While it is on its way, a quiet
 * "Saving…" follows it where "(edited)" goes.
 */
export function PendingEditText({
  text,
  saving,
  mentionsKey,
  readerId,
  onOpenLink,
}: {
  text: string;
  saving: boolean;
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
    () => (saving ? <span className="text-xs text-muted-foreground">Saving…</span> : null),
    [saving],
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
 * Under a message whose edit was not saved, where an unsent message says
 * why it was not sent: the reason, Try again (sends the same text again),
 * Edit (back into the box with the text not saved, so nothing typed is
 * lost) and Cancel (back to the saved text). The buttons are described by
 * the reason.
 */
export function FailedEditLine({
  messageId,
  problem,
  onRetry,
  onEdit,
  onCancel,
}: {
  messageId: string;
  problem: MessageEditViewEncoded["problem"];
  onRetry: (messageId: string) => Promise<unknown>;
  onEdit: (messageId: string) => void;
  onCancel: (messageId: string) => Promise<unknown>;
}) {
  const reasonId = useId();
  return (
    <div className="flex flex-wrap items-center gap-2 pt-0.5">
      <p id={reasonId} className="text-xs/[18px] text-destructive">
        {editProblemLine(problem)}
      </p>
      <Button
        variant="outline"
        className="px-2 py-0.5"
        aria-describedby={reasonId}
        pendingAnnouncement="Saving"
        onClick={() => onRetry(messageId)}
      >
        Try again
      </Button>
      <Button
        variant="ghost"
        className="px-2 py-0.5"
        aria-describedby={reasonId}
        onClick={() => onEdit(messageId)}
      >
        Edit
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

/**
 * Under a message whose save the main process did not take while the
 * person had moved on to another edit box in the list: what they typed is
 * kept as the message's draft, and Edit opens the box on it, which says
 * "Not saved. Try again." too.
 */
export function DraftNotSavedLine({
  messageId,
  onEdit,
}: {
  messageId: string;
  onEdit: (messageId: string) => void;
}) {
  const reasonId = useId();
  return (
    <div className="flex flex-wrap items-center gap-2 pt-0.5">
      <p id={reasonId} role="alert" className="text-xs/[18px] text-destructive">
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
 * Whether the E key may start an edit now: no menu or dialog open, and
 * the focus not inside one (a text field is UI SDK's own check: a key
 * typed there is text).
 */
const nothingOnTop = () => {
  const active = document.activeElement;
  return (
    active?.closest('[role="menu"], [role="dialog"], [role="alertdialog"], dialog') == null &&
    document.querySelector('[role="menu"]') === null
  );
};

/**
 * What a list of messages (`content`, the element holding its rows) needs
 * for editing: the rows' {@link ListEditing}, its edit box's
 * {@link EditBoxPlace} for {@link EditBoxContext}, and the list's bar
 * store (`lib/messageBar.ts`, for `MessageBarContext`) with the pointer
 * and focus handlers to put on `content`, which the E key reads too.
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
  actions,
  content,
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
  rows: ReadonlyArray<{ readonly id: string; readonly text: string }>;
  actions: Pick<MessageActions, "saveEdit" | "retryEdit" | "cancelEdit">;
  content: RefObject<HTMLElement | null>;
}) {
  const { start, save, viewArrived, editingId, justSaved, notSaved } = editing;
  const { saveEdit, retryEdit, cancelEdit } = actions;
  useEffect(() => {
    viewArrived((saved) => isShownByView(saved, rows, edits));
  }, [viewArrived, rows, edits]);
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
    }),
    [entry, channel, messages, mentions, editing, save, saveEdit],
  );

  const bar = useMessageBarStore();
  const rowToEdit = () => {
    const inner = content.current;
    if (
      blocked !== null ||
      inner === null ||
      inner.closest("[hidden]") !== null ||
      !nothingOnTop()
    ) {
      return undefined;
    }
    const focused = document.activeElement?.closest("[data-message-id]");
    const row = focused ?? bar.pointedRow();
    if (
      !(row instanceof HTMLElement) ||
      !inner.contains(row) ||
      row.dataset["canEdit"] !== "true"
    ) {
      return undefined;
    }
    return row.dataset["messageId"];
  };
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
  return { listEditing, place, bar, pointer: bar.handlers };
}
