import { useState } from "react";
import type { ChannelDetailsTab } from "./channelDetails.ts";

/**
 * Which tab of the channel details drawer is open on the channel page, or
 * `null` while it is closed, for the channel on screen (`pageKey`, the
 * page's `channelKey`, or `null` for none).
 *
 * The drawer and an open thread share the right of the page, and only one
 * shows: the page closes the thread when the drawer opens, and this
 * closes the drawer when a thread opens (`threadId` turns to another
 * thread). Another channel or workspace on screen closes it too, so it
 * never shows one channel's details over another's.
 */
export function useChannelDetails(pageKey: string | null, threadId: string | null) {
  const [open, setOpen] = useState<{
    readonly key: string;
    readonly tab: ChannelDetailsTab;
  } | null>(null);
  // What the page showed when this last rendered: a change is adjusted for
  // during the render, as React's "storing information from previous
  // renders" does, so no frame shows the drawer beside a new thread.
  const [seen, setSeen] = useState({ pageKey, threadId });
  if (seen.pageKey !== pageKey || seen.threadId !== threadId) {
    setSeen({ pageKey, threadId });
    if (open !== null && (seen.pageKey !== pageKey || threadId !== null)) {
      setOpen(null);
    }
  }
  const tab = open !== null && open.key === pageKey ? open.tab : null;
  return {
    /** The open tab, or `null` while the drawer is closed. */
    tab,
    /** Opens the drawer on `next`, or switches to it. */
    show: (next: ChannelDetailsTab) => {
      if (pageKey !== null) {
        setOpen({ key: pageKey, tab: next });
      }
    },
    close: () => setOpen(null),
  };
}
