import { CheckIcon } from "lucide-react";
import type { ChannelEntry } from "../lib/useChannels.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { Button } from "./ui/button.tsx";

/**
 * "Follow" or "✓ Following" on an open thread: a toggle (`aria-pressed`)
 * that follows the thread, so its replies count in Threads, or stops.
 * The main process changes the open thread, the channel's line and the
 * Threads list at once, and shows its own notice when the server refuses
 * (`FollowedThreads.setThreadFollow`), so nothing waits on the answer.
 */
export function ThreadFollowButton({
  entry,
  channel,
  parentMessageId,
  following,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  parentMessageId: string;
  following: boolean;
}) {
  const toggle = () =>
    window.zeke
      .setThreadFollow(entry.accountId, entry.workspace.id, channel.id, parentMessageId, !following)
      .catch((error: unknown) => console.error("Could not change following", error));
  return (
    <Button
      variant="outline"
      size="md"
      aria-pressed={following}
      onClick={toggle}
      className="shrink-0"
    >
      {following ? (
        <>
          <CheckIcon aria-hidden="true" />
          Following
        </>
      ) : (
        "Follow"
      )}
    </Button>
  );
}
