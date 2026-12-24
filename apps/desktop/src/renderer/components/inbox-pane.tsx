import type { RevealMessageView } from "@zeke/shared";
import { ArrowUpRightIcon, CheckIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { isConversation, placeName } from "../lib/conversations.ts";
import type { InboxEntry } from "../lib/useInbox.ts";
import type { ChannelEntry } from "../lib/useChannels.ts";
import type { InboxPick } from "../lib/useWorkspacePage.ts";
import type { ThreadPaneHeader } from "./thread-panel.tsx";
import type { PickedPaneParts } from "./threads-pane.tsx";
import { Button } from "./ui/button.tsx";

/**
 * What the Inbox hands the channel page: the item picked in the list, the
 * item as the list holds it now (for Mark read; `undefined` once another
 * filter left it out), Mark read, and "Open channel" / "View in", which
 * leave for Home or DMs on its message.
 */
export interface InboxViewPane {
  readonly pick: InboxPick | null;
  readonly item: InboxEntry | undefined;
  readonly onMarkRead: (item: InboxEntry) => Promise<unknown>;
  readonly onOpenIn: (target: {
    readonly channelId: string;
    readonly messageId: string;
    readonly isConversation: boolean;
  }) => void;
}

/**
 * "Mark read", while the item picked is unread. Once it reads as read
 * after a press here, a quiet "Read" stands in its place and takes the
 * focus the button had, so the keyboard does not fall back to the page.
 * The pane keys it by item, so each item starts with the button.
 */
function MarkReadButton({ pane }: { pane: InboxViewPane }) {
  const [pressed, setPressed] = useState(false);
  const readLine = useRef<HTMLSpanElement>(null);
  const item = pane.item;
  const unread = item !== undefined && item.isUnread;
  const showsRead = pressed && !unread;
  useEffect(() => {
    // Only when the button's focus was lost with it.
    if (showsRead && document.activeElement === document.body) {
      readLine.current?.focus();
    }
  }, [showsRead]);
  if (showsRead) {
    return (
      <span
        ref={readLine}
        tabIndex={-1}
        data-marked-read=""
        className="flex shrink-0 items-center gap-1 px-2 text-[13px]/4 text-muted-foreground outline-none"
      >
        <CheckIcon aria-hidden="true" className="size-4" />
        Read
      </span>
    );
  }
  if (!unread) {
    return null;
  }
  return (
    <Button
      variant="outline"
      size="sm"
      className="shrink-0"
      pendingAnnouncement="Marking read"
      onClick={() => {
        setPressed(true);
        return pane.onMarkRead(item);
      }}
    >
      <CheckIcon aria-hidden="true" />
      Mark read
    </Button>
  );
}

/**
 * The thread panel's header for an Inbox item in a thread: "Thread in
 * #channel", "View in #channel ↗", Mark read, and the reply to bring into
 * view once.
 */
function inboxThreadHeader(
  channel: ChannelEntry,
  viewerId: string,
  parentMessageId: string,
  pane: InboxViewPane,
  reveal: RevealMessageView | undefined,
): ThreadPaneHeader {
  const placeWords = placeName(channel, viewerId);
  const conversation = isConversation(channel);
  return {
    placeWords,
    viewInLabel: conversation ? "View in DM" : `View in ${placeWords}`,
    onViewIn: () =>
      pane.onOpenIn({
        channelId: channel.id,
        messageId: parentMessageId,
        isConversation: conversation,
      }),
    actions: <MarkReadButton key={pane.pick?.choice.itemKey} pane={pane} />,
    reveal,
  };
}

/**
 * Over a message of the main list opened from the Inbox: where it is,
 * "Open channel ↗" (or "Open DM ↗"), and Mark read.
 */
function InboxContextBar({
  channel,
  viewerId,
  messageId,
  pane,
}: {
  channel: ChannelEntry;
  viewerId: string;
  messageId: string;
  pane: InboxViewPane;
}) {
  const conversation = isConversation(channel);
  return (
    <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border pr-2 pl-6">
      <h2
        title={placeName(channel, viewerId)}
        className="min-w-0 truncate font-display text-base/5 font-bold"
      >
        {placeName(channel, viewerId)}
      </h2>
      <span className="min-w-0 flex-1">
        <Button
          variant="link"
          size="inline"
          className="text-[13px]/5 text-muted-foreground"
          onClick={() =>
            pane.onOpenIn({ channelId: channel.id, messageId, isConversation: conversation })
          }
        >
          {conversation ? "Open DM" : "Open channel"}
          <ArrowUpRightIcon aria-hidden="true" />
        </Button>
      </span>
      <MarkReadButton key={pane.pick?.choice.itemKey} pane={pane} />
    </header>
  );
}

/**
 * The Inbox's main column: the item picked in the list, beside it, once
 * its channel is on screen. A reply or a thread is its thread (the channel
 * page's own panel, filling the column) once open; a message of the main
 * list is its channel's list and text box (`listColumn`), under a bar
 * that says where it is. Either brings the item's message into view once
 * per pick, from here: a reveal from the main process is a notification's,
 * which leaves the Inbox for the channel. With nothing picked, or while it
 * opens, a calm line.
 */
export function InboxPane({
  parts,
  pane,
  listColumn,
}: {
  parts: PickedPaneParts;
  pane: InboxViewPane;
  /** The channel page's list and text box, bringing `reveal` into view. */
  listColumn: (reveal: RevealMessageView | undefined) => ReactNode;
}) {
  const { channel, notices, viewerId } = parts;
  const pick = pane.pick;
  const target = pick?.choice.target;
  const onPicked = channel !== undefined && target !== undefined && channel.id === target.channelId;
  const reveal =
    pick === null || pick.choice.target.messageId === null
      ? undefined
      : { messageId: pick.choice.target.messageId, id: pick.pick };
  const parentId = target?.parentMessageId ?? null;
  const thread =
    onPicked && parentId !== null && parts.openThreadParentId === parentId
      ? parts.threadPanel(channel, inboxThreadHeader(channel, viewerId, parentId, pane, reveal))
      : null;
  return (
    <main aria-label="Inbox" className="ph-no-capture flex min-w-0 flex-1 flex-col bg-background">
      {thread !== null ? (
        <>
          <div className="flex flex-col gap-2 px-6 pt-3 empty:hidden">{notices}</div>
          <div className="flex min-h-0 flex-1">{thread}</div>
        </>
      ) : onPicked && pick !== null && parentId === null ? (
        <>
          <InboxContextBar
            channel={channel}
            viewerId={viewerId}
            messageId={pick.choice.messageId}
            pane={pane}
          />
          <div className="flex min-h-0 flex-1">
            {listColumn(reveal)}
            {parts.openThreadParentId === null ? null : parts.threadPanel(channel, undefined)}
          </div>
        </>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-6">
          {notices}
          <p className="max-w-sm text-center text-sm/5 text-muted-foreground">
            Select an item from Inbox to view context
          </p>
        </div>
      )}
    </main>
  );
}
