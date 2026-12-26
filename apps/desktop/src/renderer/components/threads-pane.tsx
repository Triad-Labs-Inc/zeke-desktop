import type { ReactNode } from "react";
import { isConversation, placeName } from "../lib/conversations.ts";
import { isThreadPicked } from "../lib/followedThreads.ts";
import type { ChannelEntry } from "../lib/useChannels.ts";
import type { ThreadChoice } from "../lib/useWorkspacePage.ts";
import type { ThreadBeside, ThreadPaneHeader } from "./thread-panel.tsx";

/**
 * What Home's Threads view hands the channel page: the thread picked in
 * the list, and "View in …", which leaves for Chats on its message.
 */
export interface ThreadsViewPane {
  readonly picked: ThreadChoice | null;
  readonly onViewIn: (thread: ThreadChoice) => void;
}

/**
 * What a pane beside a list (the Threads view's, the Inbox's) takes of the
 * channel page: the channel on screen and its open thread, and the page's
 * own thread panel for it, drawn with the channel's posting rules.
 */
export interface PickedPaneParts {
  readonly notices: ReactNode;
  readonly viewerId: string;
  /** The channel on screen, once there is one. */
  readonly channel: ChannelEntry | undefined;
  /** The parent of the thread open in `channel`, or `null`. */
  readonly openThreadParentId: string | null;
  /**
   * The page's panel for the open thread of `channel`, under `header` filling
   * the column, or without one a side panel, with what `beside` adds.
   */
  readonly threadPanel: (
    channel: ChannelEntry,
    header: ThreadPaneHeader | undefined,
    beside?: ThreadBeside,
  ) => ReactNode;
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
 * once it is the channel's open thread, as the channel page's own thread
 * panel draws it, filling the column; or, with none open, a calm line.
 */
export function ThreadsPane({ parts, pane }: { parts: PickedPaneParts; pane: ThreadsViewPane }) {
  const { channel, openThreadParentId, notices } = parts;
  const thread =
    channel !== undefined &&
    openThreadParentId !== null &&
    isThreadPicked({ channelId: channel.id, parentMessageId: openThreadParentId }, pane.picked)
      ? parts.threadPanel(
          channel,
          threadPaneHeader(channel, parts.viewerId, openThreadParentId, pane),
        )
      : null;
  return (
    <main aria-label="Thread" className="ph-no-capture flex min-w-0 flex-1 flex-col bg-background">
      {thread === null ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-6">
          {notices}
          <p className="max-w-sm text-center text-sm text-muted-foreground">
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
