import {
  formatCharacterCount,
  messageMaxLength,
  messageTextProblem,
} from "@zeke/shared/messageText";
import type { MessageSendOutcome } from "@zeke/shared";
import { LoaderCircleIcon } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useId, useRef, useState } from "react";
import { answered, handOver, shownText, startComposer, typeText } from "../lib/composerText.ts";
import { queueFullLine, type SendQueueLine } from "../lib/sendQueueLine.ts";
import { isConversation, placeName } from "../lib/conversations.ts";
import type { ChannelEntry } from "../lib/useChannels.ts";
import { type MessagesController, messagesOf } from "../lib/useMessages.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { Button } from "./ui/button.tsx";
import { Textarea } from "./ui/textarea.tsx";

/**
 * What the text box is called, and says while empty: "Message #design",
 * "Message Grace Hopper", or "Write a note" in the person's notes.
 */
function boxLabel(channel: ChannelEntry, viewerId: string) {
  if (isConversation(channel) && channel.conversation.isNotes) {
    return "Write a note";
  }
  return `Message ${placeName(channel, viewerId)}`;
}

/** From this many characters on, the text box shows how many there are. */
const showCountFrom = 9_000;

/**
 * The text box at the bottom of a channel the person is in, with Send.
 * The page that shows it keys it by account, workspace and channel.
 *
 * - Enter sends and Shift+Enter starts a new line. An Enter that confirms
 *   a word in an input method (Japanese, Chinese, Korean…) does not send.
 * - Nothing is sent while the text is empty, only spaces, or longer than
 *   `messageMaxLength`, counted as the server counts it. There is no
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
 * - What was typed and not sent is kept per channel while the app runs
 *   (`MessagesController.draftOf`).
 * - It tells the main process while the person types (`reportTyping`), and
 *   when the box empties or the message is sent; the main process decides
 *   how often the room hears it.
 * - Under the box, one quiet line, whose height is always kept so the page
 *   never moves: what the send queue has to say (`queueLine`: offline, the
 *   sign-in being checked, or messages not saved on this computer), with
 *   Try again, else who else is typing. Neither is there while the other
 *   matters: typing is not shown while the live connection is down.
 */
export function MessageComposer({
  entry,
  channel,
  messages,
  typing,
  queueLine,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  messages: MessagesController;
  /** "Ada is typing…", or `null` when nobody else is. */
  typing: string | null;
  /** What the send queue has to say (`sendQueueLine`), worked out once by the page. */
  queueLine: SendQueueLine | null;
}) {
  const [state, setState] = useState(() => startComposer(messages.draftOf(entry, channel)));
  // A text the main process did not queue was put back into this
  // channel's draft (`MessagesController.putBack`): the box shows the
  // draft again, which holds it and what was typed here since.
  const putBackCount = messages.putBackCountOf(entry, channel);
  const [seenPutBack, setSeenPutBack] = useState(putBackCount);
  if (seenPutBack !== putBackCount) {
    setSeenPutBack(putBackCount);
    setState((current) => typeText(current, messages.draftOf(entry, channel)));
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

  const view = messagesOf(messages, entry, channel);
  const { text } = state;
  const sending = state.handedOver !== null;
  const cap = view?.queueFull ?? null;

  const reportTyping = (isTyping: boolean) => {
    window.zeke
      .reportTyping(entry.accountId, entry.workspace.id, channel.id, isTyping)
      .catch((error: unknown) => console.error("Could not report typing", error));
  };

  const changeText = (next: string) => {
    setState((current) => typeText(current, next));
    reportTyping(next !== "");
    messages.setDraft(entry, channel, next);
  };

  const problem = messageTextProblem(text);
  const tooLongBy = text.length - messageMaxLength;
  const canSend = !sending && problem === undefined && cap === null;

  const send = () => {
    if (!canSend) {
      return undefined;
    }
    const sent = text;
    setState((current) => handOver(current, sent));
    // No longer a draft from here on: switching away and back while the
    // call is out must not show it again. Put back below if not queued.
    messages.setDraft(entry, channel, "");
    reportTyping(false);
    // Send moves focus to its button, which turns off: the box takes it
    // back, so the person can write the next message.
    textarea.current?.focus();
    // The main process says what became of the message. When it did not
    // answer at all, the text stays, since nothing says it was queued.
    let outcome: MessageSendOutcome | undefined;
    return messages
      .act(async () => {
        const answer = await window.zeke.sendMessage(
          entry.accountId,
          entry.workspace.id,
          channel.id,
          sent,
        );
        outcome = answer.outcome;
        return answer.view;
      })
      .then(() => {
        const queued = outcome === "queued";
        setState((current) => answered(current, queued));
        if (!queued) {
          // Not queued: the text is this channel's draft again, before
          // anything the person wrote there meanwhile, after switching
          // back. A box of the channel on screen shows it (see above).
          messages.putBack(entry, channel, sent);
        }
      });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey) {
      return;
    }
    // An input method confirms a word with Enter. Chromium marks that
    // keydown as composing, and older ones as key code 229.
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    event.preventDefault();
    void send();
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
  } else if (cap !== null) {
    line = (
      <p id={problemId} role="status" className="text-muted-foreground">
        {queueFullLine(cap, isConversation(channel))}
      </p>
    );
  } else if (text.length >= showCountFrom) {
    line = (
      <p className="text-xs/[18px] text-muted-foreground">
        {formatCharacterCount(text.length)} of {formatCharacterCount(messageMaxLength)} characters
      </p>
    );
  }
  const invalid = problem === "too-long" || problem === "not-storable";

  return (
    <div className="flex shrink-0 flex-col gap-1.5 px-6 pb-1">
      <div className="flex items-end gap-2.5 rounded-lg border py-[7px] pr-[7px] pl-3.5 focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50 has-[[aria-invalid=true]]:border-destructive">
        <Textarea
          ref={textarea}
          aria-label={boxLabel(channel, entry.accountId)}
          placeholder={boxLabel(channel, entry.accountId)}
          rows={1}
          autoResize
          value={shownText(state)}
          onValueChange={changeText}
          readOnly={sending}
          aria-invalid={invalid}
          aria-describedby={invalid || cap !== null ? problemId : undefined}
          onKeyDown={onKeyDown}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={() => {
            composing.current = false;
          }}
          // About eight lines, then it scrolls.
          className="max-h-[184px] min-h-8 border-0 bg-transparent px-0 py-[5px] focus-visible:ring-0 dark:bg-transparent"
        />
        <Button
          variant="ghost"
          className="bg-muted hover:bg-accent"
          disabled={!canSend}
          pendingAnnouncement="Sending"
          onClick={send}
        >
          {sending ? <LoaderCircleIcon aria-hidden="true" className="animate-spin" /> : null}
          Send
        </Button>
      </div>
      {line}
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
    </div>
  );
}
