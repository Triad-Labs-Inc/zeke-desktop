import {
  formatCharacterCount,
  messageMaxLength,
  messageTextProblem,
} from "@zeke/shared/messageText";
import { LoaderCircleIcon } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useId, useRef, useState } from "react";
import {
  answered,
  decideComposer,
  handOver,
  notAnswered,
  startComposer,
  typeText,
} from "../lib/composerText.ts";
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
 * - From the moment a message is sent until it is saved or has failed,
 *   the main process owns its text: the box shows it read-only, and this
 *   channel's draft is forgotten. Once it is saved the box empties; when
 *   it fails, the box shows it again, with why and "Try again". When the
 *   main process does not answer the call at all, the box keeps the text,
 *   editable. The rules are in `composerText.ts`.
 * - Try again, and Enter or Send while the box holds exactly the failed
 *   text, ask the main process to send its failed message again
 *   (`retryUnsentMessage`), which carries no text: the main process sends
 *   the message it holds with its send-once id, so it is never posted
 *   twice, and does nothing when a load has just shown it saved. Changed
 *   text is a new message (`sendMessage`).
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
  // The box follows what the main process holds while rendering, as React
  // advises for state that follows a prop: `decideComposer` returns the
  // same state when nothing changed, so this sets state only on a change.
  const decision = decideComposer(state, view?.unsent);
  if (decision.state !== state) {
    setState(decision.state);
  }
  const { text } = decision.state;
  const { failed, sending } = decision;

  const reportTyping = (isTyping: boolean) => {
    window.zeke
      .reportTyping(entry.accountId, entry.workspace.id, channel.id, isTyping)
      .catch((error: unknown) => console.error("Could not report typing", error));
  };

  const changeText = (next: string) => {
    setState((current) => typeText(current, next));
    reportTyping(next !== "");
    // Drafts hold only what the person typed: the text the main process
    // holds comes back from it, and must not outlive it in a draft.
    messages.setDraft(entry, channel, next === decision.heldText ? "" : next);
  };

  const problem = messageTextProblem(text);
  const tooLongBy = text.length - messageMaxLength;
  const canSend = !sending && problem === undefined;

  const send = () => {
    if (!canSend) {
      return undefined;
    }
    const sent = text;
    setState((current) => handOver(current, sent));
    messages.setDraft(entry, channel, "");
    reportTyping(false);
    // Send moves focus to its button, which turns off: the box takes it
    // back, so the person can write the next message.
    textarea.current?.focus();
    // The failed text unchanged is the same message: the main process
    // sends the one it holds again. See the top of this file.
    const call =
      failed !== null
        ? () => window.zeke.retryUnsentMessage(entry.accountId, entry.workspace.id, channel.id)
        : () => window.zeke.sendMessage(entry.accountId, entry.workspace.id, channel.id, sent);
    // `act` resolves to `undefined` only when the main process did not
    // answer at all; then the text stays, since nothing says it was sent.
    return messages.act(call).then((next) => {
      setState(next === undefined ? notAnswered : answered);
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
  } else if (failed !== null) {
    line = (
      <div className="flex flex-wrap items-center gap-3">
        <p id={problemId} role="alert" className="text-destructive">
          {failed.problem ?? "This message was not sent."}
        </p>
        <Button variant="outline" onClick={send} disabled={!canSend}>
          Try again
        </Button>
      </div>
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
          aria-label={`Message #${channel.name}`}
          placeholder={`Message #${channel.name}`}
          rows={1}
          autoResize
          value={decision.shownText}
          onValueChange={changeText}
          readOnly={sending}
          aria-invalid={invalid}
          aria-describedby={invalid || failed !== null ? problemId : undefined}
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
      {/* Its height is kept when empty, so the page does not move when someone starts typing. */}
      <p aria-live="polite" className="h-[18px] truncate text-xs/[18px] text-muted-foreground">
        {typing}
      </p>
    </div>
  );
}
