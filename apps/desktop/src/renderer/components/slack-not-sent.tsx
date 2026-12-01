import { useId } from "react";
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
