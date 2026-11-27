import {
  formatCharacterCount,
  messageMaxLength,
  messageTextProblem,
} from "@zeke/shared/messageText";
import { LoaderCircleIcon } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useId, useRef, useState } from "react";
import type { ChannelEntry } from "../lib/useChannels.ts";
import { draftKey, type MessagesController, messagesOf } from "../lib/useMessages.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { Button } from "./ui/button.tsx";
import { Textarea } from "./ui/textarea.tsx";

/** From this many characters on, the text box shows how many there are. */
const showCountFrom = 9_000;

/** The text the main process holds for this channel, and what it is doing with it. */
interface HeldText {
  readonly text: string | null;
  readonly status: "sending" | "failed" | null;
}

/**
 * The text box at the bottom of a channel the person is in, with Send.
 * The page that shows it keys it by channel.
 *
 * - Enter sends and Shift+Enter starts a new line. An Enter that confirms
 *   a word in an input method (Japanese, Chinese, Korean…) does not send.
 * - Nothing is sent while the text is empty, only spaces, or longer than
 *   `messageMaxLength`, counted as the server counts it. There is no
 *   `maxLength` on the element, so a long paste is never cut silently.
 * - From the moment a message is sent until it is saved or has failed,
 *   the main process owns its text (the view's `unsent`): the box shows it
 *   read-only, and this channel's draft is forgotten. Once it is saved the
 *   box empties, however the main process learnt it (the send's answer, or
 *   a later load that found it). When it fails, the box shows it again,
 *   also after the person left the channel and came back, with why and
 *   "Try again", which sends the same text again: the main process then
 *   sends it with the same send-once id, so it is never posted twice.
 *   Changed text is a new message.
 * - What was typed and not sent is kept per channel while the app runs
 *   (`MessagesController.drafts`).
 */
export function MessageComposer({
  entry,
  channel,
  messages,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  messages: MessagesController;
}) {
  const key = draftKey(entry, channel);
  const [text, setText] = useState(() => messages.drafts.get(key) ?? "");
  // The text this box handed to the main process, until the call answers.
  // It covers the moment before the main process's first view of the send
  // arrives: without it, a second Enter then could send the text again.
  const [handedOver, setHandedOver] = useState<string | null>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const problemId = useId();

  const view = messagesOf(messages, entry, channel);
  const unsent = view?.unsent ?? null;
  const held: HeldText =
    handedOver !== null
      ? { text: handedOver, status: "sending" }
      : { text: unsent?.text ?? null, status: unsent?.status ?? null };
  const busy = held.status === "sending";

  // The one rule that follows the main process's text, applied while
  // rendering, as React advises for state that follows a prop. It waits
  // for a view about this channel: before it, nothing is known.
  const [seen, setSeen] = useState<HeldText | undefined>(undefined);
  if (view !== undefined && (seen?.text !== held.text || seen?.status !== held.status)) {
    setSeen(held);
    if (held.text === null) {
      // Saved: the box empties if it still shows that text. The person's
      // own edit of it since stays, as a new message.
      if (seen !== undefined && seen.text !== null && text === seen.text) {
        setText("");
      }
    } else if (held.status === "failed" && text === "") {
      // Failed: the box shows it again, also when the box opens on a
      // channel whose last send failed.
      setText(held.text);
    }
  }

  const changeText = (next: string) => {
    setText(next);
    // Drafts hold only what the person typed: the text the main process
    // holds comes back from it, and must not outlive it in a draft.
    if (next === "" || next === held.text) {
      messages.drafts.delete(key);
    } else {
      messages.drafts.set(key, next);
    }
  };

  const shownText = busy && held.text !== null ? held.text : text;
  const problem = messageTextProblem(text);
  const tooLongBy = text.length - messageMaxLength;
  const canSend = !busy && problem === undefined;
  const failed = unsent?.status === "failed" && unsent.text === text ? unsent : null;

  const send = () => {
    if (!canSend) {
      return undefined;
    }
    const sent = text;
    setHandedOver(sent);
    messages.drafts.delete(key);
    // Send moves focus to its button, which turns off: the box takes it
    // back, so the person can write the next message.
    textarea.current?.focus();
    return messages
      .act(() => window.zeke.sendMessage(entry.accountId, entry.workspace.id, channel.id, sent))
      .finally(() => setHandedOver(null));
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
    <div className="flex shrink-0 flex-col gap-1.5 px-6 pb-5">
      <div className="flex items-end gap-2.5 rounded-lg border py-[7px] pr-[7px] pl-3.5 focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50 has-[[aria-invalid=true]]:border-destructive">
        <Textarea
          ref={textarea}
          aria-label={`Message #${channel.name}`}
          placeholder={`Message #${channel.name}`}
          rows={1}
          autoResize
          value={shownText}
          onValueChange={changeText}
          readOnly={busy}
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
          {busy ? <LoaderCircleIcon aria-hidden="true" className="animate-spin" /> : null}
          Send
        </Button>
      </div>
      {line}
    </div>
  );
}
