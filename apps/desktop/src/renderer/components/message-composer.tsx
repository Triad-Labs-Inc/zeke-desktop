import { messageMaxLength, messageTextProblem } from "@zeke/shared/messageText";
import { LoaderCircleIcon } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type { ChannelEntry } from "../lib/useChannels.ts";
import { draftKey, type MessagesController, messagesOf } from "../lib/useMessages.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { Button } from "./ui/button.tsx";
import { Textarea } from "./ui/textarea.tsx";

/** From this many characters on, the text box shows how many there are. */
const showCountFrom = 9_000;

const numberFormat = new Intl.NumberFormat();

/**
 * The text box at the bottom of a channel the person is in, with Send.
 * The page that shows it keys it by channel.
 *
 * - Enter sends and Shift+Enter starts a new line. An Enter that confirms
 *   a word in an input method (Japanese, Chinese, Korean…) does not send.
 * - Nothing is sent while the text is empty, only spaces, or longer than
 *   `messageMaxLength`, counted as the server counts it. There is no
 *   `maxLength` on the element, so a long paste is never cut silently.
 * - The text is sent exactly as typed. While it is being sent it stays in
 *   the box, read-only. Once it is saved the box empties. When it fails,
 *   it stays, with why and "Try again", which sends the same text again:
 *   the main process then sends it with the same send-once id, so it is
 *   never posted twice. Changed text is a new message.
 * - What was typed and not sent is kept per channel while the app runs
 *   (`MessagesController.drafts`). Coming back to a channel whose last
 *   send failed shows that text again.
 */
export function MessageComposer({
  entry,
  channel,
  messages,
  ownSendRef,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  messages: MessagesController;
  /** Tells the list to scroll to the person's own message when it arrives. */
  ownSendRef: RefObject<boolean>;
}) {
  const key = draftKey(entry, channel);
  const [text, setText] = useState(() => messages.drafts.get(key) ?? "");
  const [sending, setSending] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const problemId = useId();

  const view = messagesOf(messages, entry, channel);
  const unsent = view?.unsent ?? null;
  // While a send is out, the box shows the text being sent, also when the
  // person comes back to this channel during it.
  const busy = sending || unsent?.status === "sending";
  const shownText = unsent?.status === "sending" ? unsent.text : text;

  useEffect(() => {
    if (text === "") {
      messages.drafts.delete(key);
    } else {
      messages.drafts.set(key, text);
    }
  }, [messages.drafts, key, text]);

  // The first view about this channel brings back a send that failed, if
  // the box has nothing else in it. This adjusts state while rendering, as
  // React advises for state that follows a prop, rather than in an effect.
  const [restored, setRestored] = useState(false);
  if (view !== undefined && !restored) {
    setRestored(true);
    if (view.unsent?.status === "failed" && text === "") {
      setText(view.unsent.text);
    }
  }

  // A send that was out when the box opened, and is now saved, empties it.
  const sendingText = unsent?.status === "sending" ? unsent.text : null;
  const [previousSendingText, setPreviousSendingText] = useState(sendingText);
  if (sendingText !== previousSendingText) {
    setPreviousSendingText(sendingText);
    if (previousSendingText !== null && unsent === null && text === previousSendingText) {
      setText("");
    }
  }

  const problem = messageTextProblem(text);
  const tooLongBy = text.length - messageMaxLength;
  const canSend = !busy && problem === undefined;
  const failed = unsent?.status === "failed" && unsent.text === text ? unsent : null;

  const send = async () => {
    if (!canSend) {
      return;
    }
    const sent = text;
    ownSendRef.current = true;
    setSending(true);
    const answer = await messages.act(() =>
      window.zeke.sendMessage(entry.accountId, entry.workspace.id, channel.id, sent),
    );
    setSending(false);
    const after = answer?.channel;
    const saved =
      after !== null &&
      after !== undefined &&
      after.accountId === entry.accountId &&
      after.workspaceId === entry.workspace.id &&
      after.channelId === channel.id &&
      after.unsent === null;
    if (saved) {
      // Also forget the draft directly: the box may be gone by now (the
      // person opened another channel), and then it would come back.
      if (messages.drafts.get(key) === sent) {
        messages.drafts.delete(key);
      }
      setText((current) => (current === sent ? "" : current));
      textarea.current?.focus();
    } else {
      ownSendRef.current = false;
    }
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
        This message is {numberFormat.format(tooLongBy)}{" "}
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
        {numberFormat.format(text.length)} of {numberFormat.format(messageMaxLength)} characters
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
          onValueChange={setText}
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
