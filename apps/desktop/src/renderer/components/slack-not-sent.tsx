import { useId, useState } from "react";
import { shortWhen } from "../lib/messageGroups.ts";
import { Button } from "./ui/button.tsx";

/**
 * Under a message the person wrote (or changed, or reacted to) in a
 * channel synced with Slack, when that did not reach Slack
 * (`MessageView.slackNotSent`): a quiet line, with Try again, which asks
 * the server to send it again as them. The line goes when the message's
 * change comes back.
 */
export function SlackNotSentLine({
  messageId,
  onRetry,
}: {
  messageId: string;
  onRetry: (messageId: string) => Promise<unknown>;
}) {
  const reasonId = useId();
  return (
    <div className="flex flex-wrap items-center gap-2 pt-0.5">
      <p id={reasonId} className="text-xs/[18px] text-muted-foreground">
        Not sent to Slack.
      </p>
      <Button
        variant="outline"
        className="px-2 py-0.5"
        aria-describedby={reasonId}
        pendingAnnouncement="Sending to Slack"
        onClick={() => onRetry(messageId)}
      >
        Try again
      </Button>
    </div>
  );
}

/**
 * The person's messages deleted in Zeke whose delete did not reach Slack
 * (`ChannelMessagesView.slackNotDeleted`): a deleted message shows nowhere
 * else, so they are listed above the message box, "Not deleted in Slack",
 * each with Try again, which asks the server to delete it in Slack again.
 */
export function SlackNotDeletedList({
  rows,
  onRetry,
}: {
  rows: ReadonlyArray<{ readonly messageId: string; readonly sentAt: string }>;
  onRetry: (messageId: string) => Promise<unknown>;
}) {
  // When the list came on screen, for "sent yesterday at 14:05".
  const [now] = useState(() => new Date());
  if (rows.length === 0) {
    return null;
  }
  return (
    <section aria-label="Not deleted in Slack" className="shrink-0 px-6 pb-2">
      <ul className="flex flex-col gap-1">
        {rows.map((row) => (
          <li key={row.messageId}>
            <SlackNotDeletedLine row={row} now={now} onRetry={onRetry} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function SlackNotDeletedLine({
  row,
  now,
  onRetry,
}: {
  row: { readonly messageId: string; readonly sentAt: string };
  now: Date;
  onRetry: (messageId: string) => Promise<unknown>;
}) {
  const reasonId = useId();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p id={reasonId} className="text-xs/[18px] text-muted-foreground">
        A message you deleted (sent {shortWhen(row.sentAt, now)}) is still in Slack.
      </p>
      <Button
        variant="outline"
        className="px-2 py-0.5"
        aria-describedby={reasonId}
        pendingAnnouncement="Deleting in Slack"
        onClick={() => onRetry(row.messageId)}
      >
        Try again
      </Button>
    </div>
  );
}
