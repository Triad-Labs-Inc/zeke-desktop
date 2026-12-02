import { useId, useState } from "react";
import { PlainButton } from "./ui/button.tsx";

/** What the notice says while sending is paused (`ChannelMessagesView.sendingPaused`). */
export const sendingPausedText = "Messages aren't sending. Zeke will keep trying.";

/**
 * The one notice above the message box while sending is paused in the
 * workspace (`ChannelMessagesView.sendingPaused`): the server keeps
 * failing to take messages while it answers everything else, so they all
 * wait, none marked "Not sent", and Retry all sends them now. Zeke also
 * tries one now and then by itself, so the notice goes once one is sent.
 *
 * It is a status region, so a screen reader hears it when it appears.
 * Retry all stays off while its call is out, keeping the focus.
 */
export function SendingPausedNotice({
  paused,
  onRetryAll,
}: {
  paused: boolean;
  onRetryAll: () => Promise<unknown>;
}) {
  const textId = useId();
  const [retrying, setRetrying] = useState(false);
  if (!paused) {
    return null;
  }
  const retryAll = () => {
    setRetrying(true);
    void onRetryAll().finally(() => setRetrying(false));
  };
  return (
    <section
      role="status"
      aria-label="Sending paused"
      className="flex shrink-0 flex-wrap items-center gap-2 px-6 pb-2"
    >
      <p id={textId} className="text-xs/[18px] text-muted-foreground">
        {sendingPausedText}
      </p>
      <PlainButton
        variant="outline"
        className="px-2 py-0.5"
        aria-describedby={textId}
        disabled={retrying}
        onClick={retryAll}
      >
        {retrying ? "Retrying…" : "Retry all"}
      </PlainButton>
    </section>
  );
}
