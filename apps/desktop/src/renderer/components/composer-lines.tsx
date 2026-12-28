import type { QueueFullView } from "@zeke/shared";
import { maxMentionedPeople } from "@zeke/shared/mentionTokens";
import { formatCharacterCount, type MessageTextProblem } from "@zeke/shared/messageText";
import { useState } from "react";
import { queueFullLine, type SendQueueLine } from "../lib/sendQueueLine.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import { Button } from "./ui/button.tsx";

// The lines under the message box (`message-composer.tsx`).

/** From this many characters on, the text box shows how many there are. */
const showCountFrom = 9_000;

/**
 * The line under the message box about what holds its text back, the
 * first that applies: too long, a character Zeke cannot send, too many
 * people mentioned (each announced, with `id` for the box's
 * `aria-describedby`), a cap of the send queue, else, near the limit, how
 * many characters it has; nothing otherwise.
 */
export function ComposerProblemLine({
  id,
  problem,
  tooLongBy,
  tooManyPeople,
  cap,
  inConversation,
  counted,
  maxLength,
}: {
  id: string;
  problem: MessageTextProblem | undefined;
  tooLongBy: number;
  tooManyPeople: boolean;
  cap: QueueFullView | null;
  inConversation: boolean;
  counted: number;
  maxLength: number;
}) {
  if (problem === "too-long") {
    return (
      <p id={id} role="alert" className="text-destructive">
        This message is {formatCharacterCount(tooLongBy)}{" "}
        {tooLongBy === 1 ? "character" : "characters"} too long.
      </p>
    );
  }
  if (problem === "not-storable") {
    return (
      <p id={id} role="alert" className="text-destructive">
        This message has a character Zeke cannot send.
      </p>
    );
  }
  if (tooManyPeople) {
    return (
      <p id={id} role="alert" className="text-destructive">
        A message can mention at most {maxMentionedPeople} people.
      </p>
    );
  }
  if (cap !== null) {
    return (
      <p id={id} role="status" className="text-muted-foreground">
        {queueFullLine(cap, inConversation)}
      </p>
    );
  }
  if (counted >= Math.min(showCountFrom, maxLength - 1000)) {
    return (
      <p className="text-xs text-muted-foreground">
        {formatCharacterCount(counted)} of {formatCharacterCount(maxLength)} characters
      </p>
    );
  }
  return null;
}

/** The keys of a sending box, at the right of its quiet line. */
export const sendKeysHint = "Enter to send · Shift+Enter for new line";

/**
 * The quiet line under a sending box: on the left what the send queue has
 * to say (`queueLine`), with Try again, else who else is typing; on the
 * right the keys ({@link sendKeysHint}). Its height is kept when the left
 * is empty, so the page does not move when it changes. Screen
 * readers hear only a change of kind (offline, the sign-in checked, not
 * saved), not each new count while the same thing holds.
 */
export function QuietLine({
  queueLine,
  typing,
  messages,
}: {
  queueLine: SendQueueLine | null;
  typing: string | null;
  messages: MessagesController;
}) {
  const [announced, setAnnounced] = useState(() => ({
    kind: queueLine?.kind,
    text: queueLine?.text ?? null,
  }));
  if (announced.kind !== queueLine?.kind) {
    setAnnounced({ kind: queueLine?.kind, text: queueLine?.text ?? null });
  }
  return (
    <div className="flex h-[18px] min-w-0 items-center gap-2">
      <p title={queueLine?.text} className="min-w-0 truncate text-xs text-muted-foreground">
        {queueLine?.text ?? typing}
      </p>
      {/* Announced apart, so a new count alone does not interrupt the person. */}
      <p aria-live="polite" className="sr-only">
        {queueLine === null ? typing : announced.text}
      </p>
      {queueLine !== null && queueLine.kind !== "not-saved" ? (
        <Button
          variant="link"
          size="inline"
          className="shrink-0 text-xs"
          pendingAnnouncement="Trying again"
          onClick={() => messages.act(() => window.zeke.refreshMessages())}
        >
          Try again
        </Button>
      ) : null}
      <p className="ml-auto shrink-0 text-xs whitespace-nowrap text-muted-foreground opendyslexic:min-w-0 opendyslexic:shrink opendyslexic:truncate">
        {sendKeysHint}
      </p>
    </div>
  );
}
