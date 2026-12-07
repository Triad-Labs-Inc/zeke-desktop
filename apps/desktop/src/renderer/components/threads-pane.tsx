import type { ReactNode } from "react";
import { isConversation, placeName } from "../lib/conversations.ts";
import type { ChannelEntry } from "../lib/useChannels.ts";
import type { ThreadPaneHeader } from "./thread-panel.tsx";

/**
 * What Home's Threads view hands the channel page: the thread picked in
 * the list, and "View in …", which leaves for Chats on its message.
 */
export interface ThreadsViewPane {
  readonly picked: { readonly channelId: string; readonly parentMessageId: string } | null;
  readonly onViewIn: (thread: {
    readonly channelId: string;
    readonly parentMessageId: string;
  }) => void;
}

/** The pane's header for the open thread of `channel`. */
export function threadPaneHeader(
  channel: ChannelEntry,
  viewerId: string,
  parentMessageId: string,
  pane: ThreadsViewPane,
): ThreadPaneHeader {
  const placeWords = placeName(channel, viewerId);
  return {
    placeWords,
    viewInLabel: isConversation(channel) ? "View in DM" : `View in ${placeWords}`,
    onViewIn: () => pane.onViewIn({ channelId: channel.id, parentMessageId }),
  };
}

/**
 * The main column in Home's Threads view: the thread picked in the list,
 * as the channel page's own thread panel draws it (`thread`, which the
 * page builds with the channel's posting rules), filling the column; or,
 * with none open, a calm line.
 */
export function ThreadsPane({ notices, thread }: { notices: ReactNode; thread: ReactNode }) {
  return (
    <main aria-label="Thread" className="flex min-w-0 flex-1 flex-col bg-background">
      {thread === null ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-6">
          {notices}
          <p className="max-w-sm text-center text-sm/5 text-muted-foreground">
            Select a thread to read replies
          </p>
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-2 px-6 pt-3 empty:hidden">{notices}</div>
          <div className="flex min-h-0 flex-1">{thread}</div>
        </>
      )}
    </main>
  );
}
