import { useState } from "react";

/** The panes of a channel's page that take the right side beside the thread and Channel details. */
export type ChannelDrawer = "search" | "pins";

/**
 * Which of Search and Pinned is open on the channel page, or `null`, for
 * the channel on screen (`pageKey`, the page's `channelKey`, or `null` for
 * none). As `useChannelDetails`: they share the right of the page with the
 * thread and Channel details, and only one shows; a thread opening, or
 * another channel or workspace on screen, closes it.
 */
export function useChannelDrawer(pageKey: string | null, threadId: string | null) {
  const [open, setOpen] = useState<{
    readonly key: string;
    readonly drawer: ChannelDrawer;
  } | null>(null);
  const [seen, setSeen] = useState({ pageKey, threadId });
  if (seen.pageKey !== pageKey || seen.threadId !== threadId) {
    setSeen({ pageKey, threadId });
    if (open !== null && (seen.pageKey !== pageKey || threadId !== null)) {
      setOpen(null);
    }
  }
  const drawer = open !== null && open.key === pageKey ? open.drawer : null;
  return {
    /** The open drawer, or `null`. */
    drawer,
    /** Opens `next`, or switches to it. */
    show: (next: ChannelDrawer) => {
      if (pageKey !== null) {
        setOpen({ key: pageKey, drawer: next });
      }
    },
    close: () => setOpen(null),
  };
}
