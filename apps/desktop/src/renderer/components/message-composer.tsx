import {
  formatCharacterCount,
  messageMaxLength,
  messageTextProblem,
} from "@zeke/shared/messageText";
import { LoaderCircleIcon } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useId, useRef, useState } from "react";
import {
  answered,
  handOver,
  isQueued,
  queueCap,
  shownText,
  startComposer,
  typeText,
} from "../lib/composerText.ts";
import { outboxLine } from "../lib/outboxLine.ts";
import type { ChannelEntry } from "../lib/useChannels.ts";
import { type MessagesController, messagesOf } from "../lib/useMessages.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { Button } from "./ui/button.tsx";
import { Textarea } from "./ui/textarea.tsx";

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
 *   call is out the box shows the text read-only; once the message is
 *   queued the box empties, and when it was not, the text stays. The
 *   rules are in `composerText.ts`. A message that was not sent is retried
 *   or deleted from its row in the list, never from the box.
 * - At a cap of the queue, Send is off and a line says why.
 * - Under the box, a quiet line says when the app is offline and how many
 *   messages wait, or that they are being sent (`outboxLine.ts`).
 * - What was typed and not sent is kept per channel while the app runs
 *   (`MessagesController.draftOf`).
 * - It tells the main process while the person types (`reportTyping`), and
 *   when the box empties or the message is sent; the main process decides
 *   how often the room hears it. Under the box, `typing` says who else is
 *   typing, on a line whose height is always kept, so the page never moves
 *   when it appears.
 */
export function MessageComposer({
  entry,
  channel,
  messages,
  typing,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  messages: MessagesController;
  /** "Ada is typing…", or `null` when nobody else is. */
  typing: string | null;
}) {
  const [state, setState] = useState(() => startComposer(messages.draftOf(entry, channel)));
  const textarea = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const problemId = useId();

  const view = messagesOf(messages, entry, channel);
  const counts = messages.view?.unsentCounts;
  const { text } = state;
  const sending = state.handedOver !== null;
  const cap = queueCap(view, counts);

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
  const canSend = !sending && problem === undefined && cap === undefined;

  const send = () => {
    if (!canSend) {
      return undefined;
    }
    const sent = text;
    const before = (view?.unsent ?? []).map((row) => row.clientMessageId);
    setState((current) => handOver(current, sent));
    reportTyping(false);
    // Send moves focus to its button, which turns off: the box takes it
    // back, so the person can write the next message.
    textarea.current?.focus();
    // `act` resolves to `undefined` only when the main process did not
    // answer at all; then the text stays, since nothing says it was queued.
    return messages
      .act(() => window.zeke.sendMessage(entry.accountId, entry.workspace.id, channel.id, sent))
      .then((next) => {
        const answer = next?.channel ?? undefined;
        const queued =
          answer !== undefined &&
          answer.accountId === entry.accountId &&
          answer.workspaceId === entry.workspace.id &&
          answer.channelId === channel.id &&
          isQueued(sent, before, answer);
        if (queued) {
          // A queued message is no longer a draft.
          messages.setDraft(entry, channel, "");
        }
        setState((current) => answered(current, queued));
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
  } else if (cap !== undefined) {
    line = (
      <p id={problemId} role="status" className="text-muted-foreground">
        {cap.count} messages {cap.kind === "channel" ? "in this channel " : ""}have not been sent
        yet. Wait for them to go, or delete some that were not sent.
      </p>
    );
  } else if (text.length >= showCountFrom) {
    line = (
      <p className="text-xs/[18px] text-muted-foreground">
        {formatCharacterCount(text.length)} of {formatCharacterCount(messageMaxLength)} characters
      </p>
    );
  }
  const outbox = outboxLine(view, counts);
  const invalid = problem === "too-long" || problem === "not-storable";

  return (
    <div className="flex shrink-0 flex-col gap-1.5 px-6 pb-1">
      <div className="flex items-end gap-2.5 rounded-lg border py-[7px] pr-[7px] pl-3.5 focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50 has-[[aria-invalid=true]]:border-destructive">
        <Textarea
          ref={textarea}
          aria-label={`Message #${channel.name}`}
          placeholder={`Message #${channel.name}`}
          rows={1}
          autoResize
          value={shownText(state)}
          onValueChange={changeText}
          readOnly={sending}
          aria-invalid={invalid}
          aria-describedby={invalid || cap !== undefined ? problemId : undefined}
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
      {outbox === null ? null : (
        <div className="flex flex-wrap items-center gap-3">
          <p role="status" className="text-[13px]/5 text-muted-foreground">
            {outbox}
          </p>
          {view?.outbox === "offline" ? (
            <Button
              variant="ghost"
              className="px-2 py-1 text-muted-foreground"
              pendingAnnouncement="Trying"
              onClick={() => messages.act(() => window.zeke.refreshMessages())}
            >
              Try again
            </Button>
          ) : null}
        </div>
      )}
      {/* Its height is kept when empty, so the page does not move when someone starts typing. */}
      <p aria-live="polite" className="h-[18px] truncate text-xs/[18px] text-muted-foreground">
        {typing}
      </p>
    </div>
  );
}
