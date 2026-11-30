import {
  formatCharacterCount,
  messageMaxLength,
  messageTextProblem,
} from "@zeke/shared/messageText";
import type { MessageSendOutcome, SendReplyRequest } from "@zeke/shared";
import { AtSignIcon, LoaderCircleIcon, SendHorizontalIcon } from "lucide-react";
import {
  type ClipboardEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  activeFormats,
  applyFormat,
  canInsertLink,
  continuedList,
  type Format,
  insertText,
  isInCodeBlock,
  insertedPairOf,
  type InsertedPair,
  leftEmptyPair,
} from "../lib/textFormatting.ts";
import { useComposerChoicesContext } from "../lib/useComposerChoices.ts";
import {
  draftAttachmentsOf,
  draftPlaceOf,
  useAttachmentActions,
  useAttachmentsState,
} from "../lib/useAttachments.ts";
import { pastedFileName } from "../lib/fileWords.ts";
import { AddFilesButton, AttachmentTray } from "./composer-files.tsx";
import { useTextEdits } from "../lib/useTextEdits.ts";
import { EmojiButton } from "./composer-emoji.tsx";
import {
  FormattingRow,
  FormattingShortcuts,
  FormattingToggle,
  LinkPopover,
  type LinkTarget,
  linkTargetOf,
} from "./composer-formatting.tsx";
import {
  broadcastNeedingWarning,
  type MentionCandidate,
  mentionsTooMany,
  type NamedPerson,
  pickedStillIn,
  picksAfterChange,
  toSentText,
  withPickAt,
  writtenName,
} from "../lib/mentions.ts";
import { maxMentionedPeople } from "@zeke/shared/mentionTokens";
import { answered, handOver, shownText, startComposer, typeText } from "../lib/composerText.ts";
import { queueFullLine, type SendQueueLine } from "../lib/sendQueueLine.ts";
import { isConversation } from "../lib/conversations.ts";
import type { ChannelEntry } from "../lib/useChannels.ts";
import { editHint, editNotSavedLine } from "../lib/messageEdits.ts";
import { isInsidePopup } from "../lib/modalDialog.ts";
import { mentionClaimsOf } from "@zeke/shared/mentionClaims";
import type { DraftStore, TypedDraft } from "../lib/useMessageEditing.ts";
import { draftKeyOf, type MessagesController, messagesOf } from "../lib/useMessages.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { cn } from "../lib/utils.ts";
import {
  BroadcastWarning,
  type ComposerMentions,
  MentionPickerContent,
  noComposerMentions,
} from "./mention-picker.tsx";
import { Button } from "./ui/button.tsx";
import { Textarea } from "./ui/textarea.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";
import { createTriggerMenuController, TriggerMenu, TriggerMenuInput } from "./ui/trigger-menu.tsx";

/** From this many characters on, the text box shows how many there are. */
const showCountFrom = 9_000;

/** The edit box's Cancel and Save: 28 high, 13px medium, as the design has them. */
const editButtonClass = "h-7 rounded-md px-2.5 py-0 text-[13px]/[18px]";

/**
 * The box as an edit box, in place of a saved message's text (`edit` on
 * {@link MessageComposer}; the row that shows it is in `message-rows.tsx`).
 */
export interface ComposerEdit {
  readonly messageId: string;
  /** The message's text as saved, tokens and all. */
  readonly savedText: string;
  /** The saved text as the box shows it (`toTypedText`). */
  readonly savedTypedText: string;
  /** What the box opens with when it keeps no draft for the message. */
  readonly start: { readonly text: string; readonly picked: ReadonlyArray<NamedPerson> };
  /** Whether the message is a reply shown only in its thread: `@channel` and `@here` ask nothing there. */
  readonly isPlainReply: boolean;
  /** Where the box keeps what was typed, by message id (`MessageEditing.drafts`). */
  readonly drafts: DraftStore;
  /**
   * Save with a changed text: `sentText` is the text to save, names as
   * tokens; `typed`, what the box held, comes back if it is not saved.
   */
  readonly onSave: (sentText: string, typed: TypedDraft) => void;
  /** The last save of this message was not taken: the box says so under it. */
  readonly notSaved: boolean;
  /** Whether the box takes the focus as it opens. */
  readonly takesFocus: boolean;
  /** Cancel, Escape, or Save with the text unchanged: the box closes. */
  readonly onCancel: () => void;
  /**
   * Save with the text empty or only spaces: asks to delete the message,
   * the person's own, which they may always delete (`textBox`, the box's
   * text, takes the focus back if they do not).
   */
  readonly onSaveEmpty: (textBox: HTMLTextAreaElement | null) => void;
}

/**
 * The text box at the bottom of a channel the person is in, and the same
 * box in a thread's panel, which sends replies (`reply`). The page that
 * shows it keys it by account, workspace and channel, and the panel by its
 * thread too.
 *
 * - One bordered box: the text on top, and under it a row of actions,
 *   with a group on the left (empty for now) and Send, a paper plane, on
 *   the right.
 * - Enter sends and Shift+Enter starts a new line; inside a code block
 *   Enter is a new line and Cmd+Enter sends, and Shift+Enter in a list
 *   starts the next item (`isInCodeBlock`, `continuedList`). An Enter
 *   that confirms a word in an input method (Japanese, Chinese, Korean…)
 *   does not send.
 * - Nothing is sent while the text is empty, only spaces, or longer than
 *   `messageMaxLength`, counted as the server counts it: on the text as
 *   it will be sent, picked names written as tokens. There is no
 *   `maxLength` on the element, so a long paste is never cut silently.
 * - Send hands the text to the main process, which queues it on this
 *   computer and shows it in the list as waiting; it goes by itself when
 *   the server can be reached, so the box works offline too. While the
 *   call is out the box shows the text read-only; the main process
 *   answers whether it queued the message: then the box empties, and when
 *   it did not, the text stays. The rules are in `composerText.ts`. A
 *   message that was not sent is tried again or deleted from its row in
 *   the list, never from the box.
 * - At a cap of the queue, Send is off and a line says why.
 * - What was typed and not sent is kept per channel, and per thread apart
 *   from the channel, while the app runs (`MessagesController.draftOf`).
 * - It tells the main process while the person types (`reportTyping`), and
 *   when the box empties or the message is sent, naming the thread for a
 *   thread's box; the main process decides how often the room hears it.
 * - Mentions (`lib/mentions.ts`): typing "@", or the "@" button on the
 *   left of the bottom row, opens the picker above the box (`trigger-menu`
 *   in `components/ui`, which keeps the focus in the text, and
 *   `mention-picker.tsx`): the channel's people, then anyone else it may
 *   name ("Not in this channel"), then in a channel `@channel` and
 *   `@here`. Picking inserts `@Full Name ` (`writtenName`) and the
 *   box remembers, beside the draft, who was picked; on send each picked
 *   name still written becomes the person's token, and in a channel the
 *   words `@channel` and `@here` become theirs (`toSentText`). While the
 *   picker is open, Enter and Tab pick and Escape closes it, keeping the
 *   text. The box itself still shows names, never tokens. A message that
 *   names more than `maxMentionedPeople` people is not sent, and a line
 *   says why.
 * - Formatting (`composer-formatting.tsx`): the row above the text, its
 *   shortcuts (which work with the row hidden too) and the link box
 *   insert or take away Markdown markers, through `useTextEdits`, so the
 *   browser's undo keeps them. "Aa", first in the bottom row, shows or
 *   hides the row in every box on this computer
 *   (`useComposerChoicesContext`); hidden, the box is the text and the
 *   bottom row. The emoji button (`composer-emoji.tsx`) inserts an emoji
 *   at the caret.
 * - Sending `@channel` or `@here` to a channel of six people or more asks
 *   first, in an alert dialog: "Edit message" goes back to the text, which
 *   stays, and "Send anyway" sends. Not for a plain thread reply, where
 *   neither notifies anyone.
 * - Under the box, one quiet line, whose height is always kept so the page
 *   never moves: what the send queue has to say (`queueLine`: offline, the
 *   sign-in being checked, or messages not saved on this computer), with
 *   Try again, else who else is typing. Neither is there while the other
 *   matters: typing is not shown while the live connection is down.
 * - Up arrow in the empty box, with the picker closed, edits the person's
 *   last message here, or gives the focus back to the edit box already
 *   open there (`onEditLast`, which says whether it did).
 * - Files (`composer-files.tsx`, the main process's view through
 *   `useAttachmentsState`): "+", first in the bottom row, opens the
 *   system's chooser; a paste that carries files adds them and pastes no
 *   text; a drop on the list or the thread goes through `file-drop.tsx`.
 *   They show in the tray between the text and the bottom row, and their
 *   problems in lines under the box. With files, Send sends them with the
 *   text, which may then be empty (`sendWithAttachments`, the ids the tray
 *   shows); a file too large or failed turns Send off. Files still
 *   uploading make the send wait: the box shows its text read-only, with a
 *   line saying so, until the main process says the message was queued
 *   (the box empties) or not (the text comes back to edit). A box with no
 *   file sends exactly as above.
 *
 * With `edit`, the same box edits a saved message in place of its text
 * ({@link ComposerEdit}): it opens on the message's text with names for
 * its tokens (`toTypedText`), takes the focus with the caret at the end,
 * and keeps what is typed in `edit.drafts`, never the channel's draft. It
 * has no files: an edit never changes them. Its
 * bottom row ends with Cancel and Save in place of Send; Enter saves, with
 * the same key rules as sending, and Escape anywhere in the box cancels,
 * after the picker and the popovers have had it (the thread panel leaves
 * alone an Escape from inside `[data-message-edit]`, and one from inside
 * any open popup, `isInsidePopup`, since that Escape is the popup's,
 * wherever it renders). Save sends what the box shows after the
 * mention conversion, as Send does; unchanged since it opened, it only
 * closes. Empty or only spaces, Save asks to delete the message
 * (`edit.onSaveEmpty`: only their own is edited, which they may always
 * delete), and the hint says so. `@channel` or `@here` the saved text did not count
 * (`mentionClaimsOf`) asks first, as a send does, in the words of saving. It reports no typing, and under it is a hint of
 * the keys in place of the quiet line.
 */
export function MessageComposer({
  entry,
  channel,
  messages,
  label,
  placeholder = label,
  reply,
  autoFocus = false,
  typing,
  queueLine,
  footer = null,
  onQueued,
  mentions = noComposerMentions,
  onEditLast,
  edit,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  messages: MessagesController;
  /** What the box is called ("Message #design", `messageBoxLabel`). */
  label: string;
  /** What it says while empty; its `label` unless given. */
  placeholder?: string;
  /**
   * For a thread's box: the thread its messages reply in, and whether they
   * show in the main list too. `undefined` for the channel's own box.
   */
  reply?: SendReplyRequest;
  /** Whether the box takes the focus when it appears. */
  autoFocus?: boolean;
  /** "Ada is typing…", or `null` when nobody else is. */
  typing: string | null;
  /** What the send queue has to say (`sendQueueLine`), worked out once by the page. */
  queueLine: SendQueueLine | null;
  /** What shows just under the box, above its quiet line, such as a thread's "Also send to". */
  footer?: ReactNode;
  /** Called once the main process queued a message from this box. */
  onQueued?: () => void;
  /** Who the picker offers and what the warning says (see {@link ComposerMentions}). */
  mentions?: ComposerMentions;
  /** Up arrow in the empty box: edits the person's last message here; says whether it did. */
  onEditLast?: () => boolean;
  /** The box as an edit box of a saved message (see {@link ComposerEdit}). */
  edit?: ComposerEdit;
}) {
  const drafts: DraftStore = edit?.drafts ?? messages;
  const draftKey = edit?.messageId ?? draftKeyOf(entry, channel, reply?.parentMessageId);
  const [state, setState] = useState(() => {
    if (edit !== undefined && drafts.draftOf(draftKey) === "") {
      drafts.setDraft(draftKey, edit.start.text);
      drafts.setPicked(draftKey, edit.start.picked);
    }
    return startComposer(drafts.draftOf(draftKey));
  });
  // A text the main process did not queue was put back into this box's
  // draft (`MessagesController.putBack`): the box shows the draft again,
  // which holds it and what was typed here since. Never into an edit box.
  const putBackCount = edit === undefined ? messages.putBackCountOf(draftKey) : 0;
  const [seenPutBack, setSeenPutBack] = useState(putBackCount);
  if (seenPutBack !== putBackCount) {
    setSeenPutBack(putBackCount);
    setState((current) => typeText(current, drafts.draftOf(draftKey)));
  }
  // What the status line last told screen readers: only a change of kind
  // (offline, the sign-in checked, not saved) is announced again, not each
  // new count while the same thing holds.
  const [announced, setAnnounced] = useState(() => ({
    kind: queueLine?.kind,
    text: queueLine?.text ?? null,
  }));
  if (announced.kind !== queueLine?.kind) {
    setAnnounced({ kind: queueLine?.kind, text: queueLine?.text ?? null });
  }
  const textarea = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const problemId = useId();
  const [picker] = useState(createTriggerMenuController);
  // The bordered box, which the picker opens above; state, as the picker
  // reads it while rendering.
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  // The broadcast a send waits on, while its warning shows.
  const [warning, setWarning] = useState<"channel" | "here" | null>(null);
  const choices = useComposerChoicesContext();
  // What the link box acts on while it is open.
  const [linkTarget, setLinkTarget] = useState<LinkTarget | null>(null);

  // An edit box takes the focus when it opens, with the caret at the end,
  // and comes into view without moving the list more than it must. When it
  // closes, a draft left as it started is not worth keeping.
  const [opened] = useState(() =>
    edit === undefined
      ? undefined
      : {
          drafts,
          key: draftKey,
          unchanged: [edit.start.text, edit.savedTypedText],
          takesFocus: edit.takesFocus,
        },
  );
  useEffect(() => {
    if (opened === undefined) {
      return undefined;
    }
    const element = textarea.current;
    if (element !== null && opened.takesFocus) {
      element.focus({ preventScroll: true });
      element.setSelectionRange(element.value.length, element.value.length);
      element.closest("[data-message-edit]")?.scrollIntoView({ block: "nearest" });
    }
    return () => {
      if (opened.unchanged.includes(opened.drafts.draftOf(opened.key))) {
        opened.drafts.setDraft(opened.key, "");
      }
    };
  }, [opened]);

  const view = messagesOf(messages, entry, channel);
  const { text } = state;
  // The box's files (`composer-files.tsx`): never in an edit box, since an
  // edit never changes a message's files.
  const attachmentActions = useAttachmentActions();
  const attachmentsState = useAttachmentsState();
  const place = draftPlaceOf(entry, channel, reply?.parentMessageId);
  const files = edit === undefined ? draftAttachmentsOf(attachmentsState.view, place) : undefined;
  const attachments = files?.attachments ?? [];
  const hasFiles = attachments.length > 0;
  // A send waiting for its files to finish uploading: the box shows its
  // text, read-only, until the main process says how it ended (`sendEnded`).
  const waiting = files?.sending ?? null;
  const waitingText =
    waiting === null
      ? null
      : (attachmentActions.waitingText(waiting.clientMessageId)?.text ?? waiting.text);
  const sending = state.handedOver !== null || waiting !== null;
  const boxText = waitingText ?? shownText(state);
  const sendEndedId = files?.sendEnded?.clientMessageId;
  const sendEndedQueued = files?.sendEnded?.queued;
  useEffect(() => {
    if (sendEndedId === undefined) {
      return;
    }
    const typed = attachmentActions.takeWaiting(sendEndedId);
    if (typed === undefined) {
      return;
    }
    if (sendEndedQueued === true) {
      onQueued?.();
    } else {
      // Not queued (a file failed or was removed): the text is the box's
      // draft again, editable, with the files back in the tray.
      messages.putBack(draftKey, typed.text, typed.picked);
    }
  }, [sendEndedId, sendEndedQueued, attachmentActions, onQueued, messages, draftKey]);
  // An edit is never queued: the queue's caps do not apply to it.
  const cap = edit === undefined ? (view?.queueFull ?? null) : null;

  const reportTyping = (isTyping: boolean) => {
    if (edit !== undefined) {
      return;
    }
    window.zeke
      .reportTyping(
        entry.accountId,
        entry.workspace.id,
        channel.id,
        isTyping,
        reply?.parentMessageId,
      )
      .catch((error: unknown) => console.error("Could not report typing", error));
  };

  const changeText = (next: string) => {
    setState((current) => typeText(current, next));
    reportTyping(next !== "");
    const before = drafts.draftOf(draftKey);
    drafts.setDraft(draftKey, next);
    drafts.setPicked(
      draftKey,
      pickedStillIn(
        next,
        picksAfterChange(
          before,
          next,
          drafts.pickedOf(draftKey),
          textarea.current?.value === next ? textarea.current.selectionEnd : undefined,
        ),
      ),
    );
  };

  const edits = useTextEdits(textarea, changeText, () => composing.current);
  // The empty pair the last format put at the caret, until the caret
  // leaves it (then it goes) or the text changes (then it is forgotten).
  const insertedPair = useRef<InsertedPair | undefined>(undefined);
  const format = (chosen: Format) => {
    const current = edits.current();
    if (current !== undefined) {
      const next = applyFormat(current, chosen);
      edits.apply(next);
      const inline =
        chosen === "bold" || chosen === "italic" || chosen === "strike" || chosen === "code";
      insertedPair.current = inline ? insertedPairOf(current, next) : undefined;
    }
  };
  // After every render (a key, a click, an edit): take the pair away once
  // the caret left it with nothing typed inside, as one more edit.
  useEffect(() => {
    const pair = insertedPair.current;
    const current = pair === undefined ? undefined : edits.current();
    if (pair === undefined || current === undefined) {
      return;
    }
    const result = leftEmptyPair(pair, current);
    if (result === "keep") {
      return;
    }
    insertedPair.current = undefined;
    if (result !== "forget") {
      edits.apply(result);
    }
  });
  const openLinkBox = () => {
    const current = edits.current();
    // Inside code a link's markers would show as typed (`canInsertLink`).
    if (current !== undefined && !sending && canInsertLink(current)) {
      setLinkTarget(linkTargetOf(current));
    }
  };
  const insertEmoji = (emoji: string) => {
    const current = edits.current();
    if (current !== undefined) {
      edits.apply(insertText(current, emoji));
      choices.rememberEmoji(emoji);
    }
  };
  // The formats on at the caret, for the row's pressed buttons (off, with
  // the row, while a send waits for its files).
  const shown = shownText(state);
  const { start: selectionStart, end: selectionEnd } = edits.selection;
  const active = useMemo(
    () =>
      choices.formattingShown
        ? activeFormats({ text: shown, selectionStart, selectionEnd })
        : new Set<never>(),
    [choices.formattingShown, shown, selectionStart, selectionEnd],
  );

  // Picked from the picker, whose name is about to be written at `at`: in
  // its place among the picks, so two people of one name each keep theirs.
  const pick = (candidate: MentionCandidate, at: number) => {
    drafts.setPicked(
      draftKey,
      withPickAt(drafts.draftOf(draftKey), at, drafts.pickedOf(draftKey), {
        userId: candidate.userId,
        name: writtenName(candidate.name),
      }),
    );
  };

  // What would be sent, the picked names as tokens: its length is the
  // one the server counts.
  const picked = pickedStillIn(text, drafts.pickedOf(draftKey));
  const sentText = toSentText(text, picked, mentions.inChannel);
  // With files, a message may have no text.
  const problem = messageTextProblem(sentText, { withFiles: hasFiles });
  const tooLongBy = sentText.length - messageMaxLength;
  const tooManyPeople = mentionsTooMany(sentText);
  const canSend =
    !sending &&
    problem === undefined &&
    !tooManyPeople &&
    cap === null &&
    // A file too large or failed holds Send until it is removed or tried again.
    (!hasFiles || files?.canSend === true);
  // An edit is never sending or capped: only the text decides. Empty, it
  // asks to delete the message.
  const savesEmpty = problem === "empty" && edit !== undefined;
  const canSave = (problem === undefined || savesEmpty) && !tooManyPeople;

  /**
   * Sends what the box holds, after the broadcast warning when it needs
   * one (`confirmed` once the person chose "Send anyway").
   */
  const send = (confirmed = false) => {
    if (!canSend) {
      return undefined;
    }
    const sent = text;
    const broadcast = confirmed
      ? undefined
      : broadcastNeedingWarning({
          sentText,
          peopleInChannel: mentions.peopleInChannel,
          isPlainReply: reply !== undefined && !reply.alsoInChannel,
        });
    if (broadcast !== undefined) {
      setWarning(broadcast);
      return undefined;
    }
    setState((current) => handOver(current, sent));
    // No longer a draft from here on: switching away and back while the
    // call is out must not show it again. Put back below if not queued.
    messages.setDraft(draftKey, "");
    reportTyping(false);
    // Send moves focus to its button, which turns off: the box takes it
    // back, so the person can write the next message.
    textarea.current?.focus();
    if (hasFiles) {
      return sendWithFiles(sent, picked);
    }
    // The main process says what became of the message. When it did not
    // answer at all, the text stays, since nothing says it was queued.
    let outcome: MessageSendOutcome | undefined;
    return messages
      .act(async () => {
        const answer = await window.zeke.sendMessage(
          entry.accountId,
          entry.workspace.id,
          channel.id,
          sentText,
          reply,
        );
        outcome = answer.outcome;
        return answer.view;
      })
      .then(() => {
        const queued = outcome === "queued";
        setState((current) => answered(current, queued));
        if (queued) {
          onQueued?.();
        } else {
          // Not queued: the text is this box's draft again, before
          // anything the person wrote there meanwhile, after switching
          // back. A box of the same draft on screen shows it (see above).
          messages.putBack(draftKey, sent, picked);
        }
      });
  };

  /**
   * Sends the text with the files the tray shows (`sendWithAttachments`).
   * Queued, the box empties as after any send. Some still uploading, the
   * main process queues the message once they are ready: the box shows
   * the text read-only meanwhile (`waiting`), and the effect below empties
   * it or puts the text back when `sendEnded` says how it ended. Anything
   * else puts the text back, as a send that was not queued does.
   */
  const sendWithFiles = async (sent: string, sentPicked: ReadonlyArray<NamedPerson>) => {
    const answer = await attachmentActions.send(
      place,
      sentText,
      attachments.map((attachment) => attachment.id),
      reply?.alsoInChannel ?? false,
    );
    let outcome = answer?.outcome;
    if (outcome === "waiting-for-files" && answer?.clientMessageId != null) {
      // The main process may have told how it ended before this answer
      // arrived: then it is handled here, as if it had not waited.
      const ended = attachmentActions.rememberWaiting(place, answer.clientMessageId, {
        text: sent,
        picked: sentPicked,
      });
      if (ended !== null) {
        outcome = ended ? "queued" : "has-problems";
      }
    }
    const taken = outcome === "queued" || outcome === "waiting-for-files";
    setState((current) => answered(current, taken));
    if (outcome === "queued") {
      onQueued?.();
    } else if (!taken) {
      messages.putBack(draftKey, sent, sentPicked);
    }
  };

  /** Closes the edit box, forgetting what was typed in it. */
  const cancelEdit = () => {
    drafts.setDraft(draftKey, "");
    edit?.onCancel();
  };

  /**
   * Saves what the edit box holds as the message's new text: empty, it
   * asks to delete the message; unchanged, it only closes; with a broadcast
   * the saved text did not count, after the warning when it needs one.
   */
  const save = (confirmed = false) => {
    if (edit === undefined || !canSave) {
      return;
    }
    if (savesEmpty) {
      edit.onSaveEmpty(textarea.current);
      return;
    }
    // Nothing changed in the box: it only closes (an edit not saved yet
    // keeps its own Try again). Back to the saved text from such an edit
    // saves it, so the edit not saved gives way.
    const openedOnSaved = edit.start.text === edit.savedTypedText;
    if (text === edit.start.text || (openedOnSaved && sentText === edit.savedText)) {
      cancelEdit();
      return;
    }
    const broadcast = confirmed
      ? undefined
      : broadcastNeedingWarning({
          sentText,
          peopleInChannel: mentions.peopleInChannel,
          isPlainReply: edit.isPlainReply,
        });
    // An edit notifies only for a broadcast the saved text did not count
    // already; `@channel` saved covers `@here`, which reaches fewer people.
    const savedClaims = mentionClaimsOf(edit.savedText);
    const alreadySaid = savedClaims.channel || (broadcast === "here" && savedClaims.here);
    if (broadcast !== undefined && !alreadySaid) {
      setWarning(broadcast);
      return;
    }
    // Saved: no longer a draft of this message (it comes back if not saved).
    drafts.setDraft(draftKey, "");
    edit.onSave(sentText, { text, picked });
  };

  /**
   * A paste that carries files (a screenshot, files copied in the Finder)
   * adds them to the box and pastes no text; a paste of text is the text
   * area's own. A picture with no useful name gets one (`pastedFileName`).
   */
  const pasteFiles = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = Array.from(event.clipboardData.files);
    if (pasted.length === 0) {
      return;
    }
    event.preventDefault();
    if (sending) {
      return;
    }
    const now = new Date();
    const named = pasted.map((file) => {
      const name = pastedFileName(file.name, file.type, now);
      return name === file.name ? file : new File([file], name, { type: file.type });
    });
    void attachmentActions.addFiles(place, named);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // An input method confirms a word with Enter, and Escape cancels it.
    // Chromium marks that keydown as composing, and older ones as key code 229.
    const composingNow =
      composing.current || event.nativeEvent.isComposing || event.keyCode === 229;
    if (
      event.key === "ArrowUp" &&
      onEditLast !== undefined &&
      boxText === "" &&
      !picker.isOpen() &&
      !composingNow &&
      !event.shiftKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.ctrlKey
    ) {
      if (onEditLast()) {
        event.preventDefault();
      }
      return;
    }
    if (event.key !== "Enter") {
      return;
    }
    // The picker's: Enter picks the highlighted person (see `trigger-menu`).
    if (picker.isOpen()) {
      return;
    }
    if (composingNow) {
      return;
    }
    const current = edits.current();
    if (event.shiftKey) {
      // In a list, the next item (or, on an empty one, the list's end);
      // anywhere else, the text area's own new line.
      const next = current === undefined ? undefined : continuedList(current);
      if (next !== undefined) {
        event.preventDefault();
        edits.apply(next);
      }
      return;
    }
    // In a code block Enter is a new line, as in Slack; Cmd+Enter sends.
    const sendAnyway = event.metaKey || event.ctrlKey;
    if (!sendAnyway && current !== undefined && isInCodeBlock(current)) {
      return;
    }
    event.preventDefault();
    if (edit === undefined) {
      void send();
    } else {
      save();
    }
  };

  /**
   * Escape anywhere in the edit box (its text, Save, Cancel, the
   * formatting row) cancels the edit, once what was opened from the box
   * had it: the mention picker (see `trigger-menu`), a popover, the
   * broadcast warning, or an input method's word.
   */
  const onEditKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (edit === undefined || event.key !== "Escape" || event.defaultPrevented) {
      return;
    }
    const composingNow =
      composing.current || event.nativeEvent.isComposing || event.keyCode === 229;
    if (composingNow || picker.isOpen() || linkTarget !== null || isInsidePopup(event.target)) {
      return;
    }
    event.preventDefault();
    cancelEdit();
  };

  let line: ReactNode = null;
  if (problem === "too-long") {
    line = (
      <p id={problemId} role="alert" className="text-destructive">
        This message is {formatCharacterCount(tooLongBy)}{" "}
        {tooLongBy === 1 ? "character" : "characters"} too long.
      </p>
    );
  } else if (problem === "not-storable") {
    line = (
      <p id={problemId} role="alert" className="text-destructive">
        This message has a character Zeke cannot send.
      </p>
    );
  } else if (tooManyPeople) {
    line = (
      <p id={problemId} role="alert" className="text-destructive">
        A message can mention at most {maxMentionedPeople} people.
      </p>
    );
  } else if (cap !== null) {
    line = (
      <p id={problemId} role="status" className="text-muted-foreground">
        {queueFullLine(cap, isConversation(channel))}
      </p>
    );
  } else if (sentText.length >= showCountFrom) {
    line = (
      <p className="text-xs/[18px] text-muted-foreground">
        {formatCharacterCount(sentText.length)} of {formatCharacterCount(messageMaxLength)}{" "}
        characters
      </p>
    );
  }
  const invalid = problem === "too-long" || problem === "not-storable" || tooManyPeople;

  // A press on the bottom row outside its buttons puts the caret in the
  // text, as a press on the text area would. Calling preventDefault keeps
  // the focus from leaving the text first.
  const focusTextFromRow = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return;
    }
    // A button, or the emoji picker, which opens in place inside the row.
    if (event.target instanceof Element && event.target.closest("button, [role=dialog]") !== null) {
      return;
    }
    event.preventDefault();
    textarea.current?.focus();
  };

  return (
    <div
      // For the thread panel: an Escape from inside an edit box is the
      // box's, never the panel's. (It also leaves alone an Escape from
      // inside any open popup, `isInsidePopup`: that one is the popup's.)
      data-message-edit={edit === undefined ? undefined : "true"}
      onKeyDown={onEditKeyDown}
      className={cn(
        "flex shrink-0 flex-col",
        edit === undefined ? "gap-1.5 px-6 pb-1" : "min-w-0 flex-1 gap-2",
      )}
    >
      <TriggerMenu
        controller={picker}
        triggers={[{ char: "@", spaces: 3, maxLength: 64 }]}
        onOpenChange={(open) => {
          if (open) {
            mentions.onPickerOpen?.();
          }
        }}
      >
        <div
          ref={setBox}
          className={cn(
            "group/box flex flex-col rounded-lg border bg-background",
            // The edit box has the strong border throughout, and no ring:
            // the band of the row it sits on already marks it.
            edit === undefined &&
              "has-[textarea:focus]:ring-[3px] has-[textarea:focus]:ring-ring/50",
            invalid
              ? "border-destructive"
              : edit === undefined
                ? "has-[textarea:focus]:border-border-strong"
                : "border-border-strong",
          )}
        >
          {choices.formattingShown ? (
            <FormattingRow
              active={active}
              disabled={sending}
              onFormat={format}
              onLink={openLinkBox}
            />
          ) : null}
          <TriggerMenuInput
            render={
              <Textarea
                ref={textarea}
                // The list's own text box, where the focus goes after a
                // delete takes a row away (`listTextBox`); never an edit box.
                data-list-text-box={edit === undefined ? "" : undefined}
                aria-label={label}
                placeholder={placeholder}
                autoFocus={autoFocus}
                rows={1}
                autoResize
                value={boxText}
                onValueChange={changeText}
                readOnly={sending}
                aria-invalid={invalid}
                aria-describedby={invalid || cap !== null ? problemId : undefined}
                onKeyDown={onKeyDown}
                onPaste={edit === undefined ? pasteFiles : undefined}
                onCompositionStart={() => {
                  composing.current = true;
                }}
                onCompositionEnd={() => {
                  composing.current = false;
                }}
                // One line is 36 pixels with the padding (10 + 22 + 4), so the
                // empty box is 80 high with the bottom row (42) and the border
                // (2), like the bars that stand in its place (`channel-page.tsx`);
                // the formatting row, when shown, adds its 38.
                // Eight lines (190), then it scrolls.
                className="max-h-[190px] min-h-[36px] rounded-none border-0 bg-transparent px-3.5 pt-2.5 pb-1 focus-visible:ring-0 dark:bg-transparent"
              />
            }
          />
          {edit === undefined ? (
            <AttachmentTray
              draft={place}
              attachments={attachments}
              imageUrls={attachmentsState.imageUrls}
              focusText={() => textarea.current?.focus()}
            />
          ) : null}
          {/* The bottom row: actions on the left ("+", "Aa", emoji, "@"), Send on
              the right, or in an edit box Cancel and Save. */}
          <div
            className="flex h-[42px] items-center justify-between pr-[7px] pl-1.5"
            onMouseDown={focusTextFromRow}
          >
            <div className="flex items-center gap-1">
              {edit === undefined ? <AddFilesButton draft={place} disabled={sending} /> : null}
              <FormattingToggle
                shown={choices.formattingShown}
                onShownChange={choices.setFormattingShown}
              />
              <EmojiButton
                anchor={box}
                textarea={textarea}
                disabled={sending}
                recent={choices.recentEmoji}
                onPick={insertEmoji}
              />
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-row"
                      className="w-7 text-muted-foreground"
                      aria-label="Mention someone"
                      disabled={sending}
                      // Keeps the caret in the text, where "@" goes.
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        textarea.current?.focus();
                        void picker.open({ trigger: "@" });
                      }}
                    />
                  }
                >
                  <AtSignIcon aria-hidden="true" />
                </TooltipTrigger>
                <TooltipContent side="top">Mention someone</TooltipContent>
              </Tooltip>
            </div>
            {edit === undefined ? (
              <div className="flex items-center gap-1">
                <Button
                  variant="send"
                  size="icon-row"
                  aria-label="Send"
                  // The spinner while a send is out is darker than the pale
                  // icon of an empty box.
                  className={cn(sending && "data-disabled:text-muted-foreground")}
                  disabled={!canSend}
                  pendingAnnouncement="Sending"
                  onClick={() => send()}
                >
                  {sending ? (
                    <LoaderCircleIcon aria-hidden="true" className="animate-spin" />
                  ) : (
                    <SendHorizontalIcon aria-hidden="true" strokeWidth={2} />
                  )}
                </Button>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <Button variant="outline" className={editButtonClass} onClick={cancelEdit}>
                  Cancel
                </Button>
                <Button
                  className={editButtonClass}
                  disabled={!canSave}
                  aria-describedby={invalid ? problemId : undefined}
                  onClick={() => save()}
                >
                  Save
                </Button>
              </div>
            )}
          </div>
        </div>
        <MentionPickerContent mentions={mentions} anchor={box} onPick={pick} />
      </TriggerMenu>
      <FormattingShortcuts textarea={textarea} onFormat={format} onLink={openLinkBox} />
      <LinkPopover
        target={linkTarget}
        anchor={box}
        textarea={textarea}
        onClose={() => setLinkTarget(null)}
        onApply={edits.apply}
      />
      <BroadcastWarning
        broadcast={warning}
        mentions={mentions}
        saving={edit !== undefined}
        onEdit={() => {
          setWarning(null);
          textarea.current?.focus();
        }}
        onSend={() => {
          setWarning(null);
          if (edit !== undefined) {
            save(true);
            return undefined;
          }
          return send(true);
        }}
      />
      {line}
      {files === undefined ? null : (
        <FileLines
          notice={files.notice}
          offline={files.offline}
          waiting={waiting !== null}
          onDismiss={() => attachmentActions.dismissNotice(place)}
        />
      )}
      {edit === undefined ? (
        <>
          {footer}
          {/* Its height is kept when empty, so the page does not move when it changes. */}
          <div className="flex h-[18px] min-w-0 items-center gap-2">
            <p
              title={queueLine?.text}
              className="min-w-0 truncate text-xs/[18px] text-muted-foreground"
            >
              {queueLine?.text ?? typing}
            </p>
            {/* Announced apart, so a new count alone does not interrupt the person. */}
            <p aria-live="polite" className="sr-only">
              {queueLine === null ? typing : announced.text}
            </p>
            {queueLine !== null && queueLine.kind !== "not-saved" ? (
              <Button
                variant="link"
                className="h-[18px] px-0 py-0 text-xs/[18px]"
                pendingAnnouncement="Trying again"
                onClick={() => messages.act(() => window.zeke.refreshMessages())}
              >
                Try again
              </Button>
            ) : null}
          </div>
        </>
      ) : edit.notSaved ? (
        <p className="text-xs/4 text-muted-foreground">
          <span role="alert" className="text-destructive">
            {editNotSavedLine}
          </span>{" "}
          {editHint}
        </p>
      ) : (
        <p className="text-xs/4 text-muted-foreground">{editHint}</p>
      )}
    </div>
  );
}

/** Under the box while its uploads wait for the connection. */
const offlineFilesLine =
  "You are offline. Files are added once you are back; text still sends later.";

/**
 * The lines about a box's files: what the last add left out (until
 * dismissed), that uploads wait for the connection, and that a send waits
 * for its files.
 */
function FileLines({
  notice,
  offline,
  waiting,
  onDismiss,
}: {
  notice: string | null;
  offline: boolean;
  waiting: boolean;
  onDismiss: () => Promise<unknown>;
}) {
  return (
    <>
      {notice === null ? null : (
        <p className="flex flex-wrap items-baseline gap-x-2 text-[13px]/5">
          <span role="alert" className="text-destructive">
            {notice}
          </span>
          <Button variant="link" className="h-5 px-0 py-0 text-[13px]/5" onClick={onDismiss}>
            Dismiss
          </Button>
        </p>
      )}
      {offline ? (
        <p role="status" className="text-[13px]/5 text-muted-foreground">
          {offlineFilesLine}
        </p>
      ) : null}
      {waiting ? (
        <p role="status" className="text-[13px]/5 text-muted-foreground">
          Sending when the files are ready…
        </p>
      ) : null}
    </>
  );
}
