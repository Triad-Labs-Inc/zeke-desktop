import type { MessageViewEncoded } from "@zeke/shared";
import { type RefObject, useCallback, useMemo } from "react";
import type { MessageBarStore } from "../lib/messageBar.ts";
import { rowUnderKey } from "../lib/rowKeys.ts";
import type { ChannelEntry } from "../lib/useChannels.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { useShortcut } from "./ui/shortcuts.tsx";

/**
 * "Copy link" and "Mark unread" in a row's More menu, as a list offers
 * them: `null` where the list offers neither (`noMarking`). The main list
 * offers both, Mark unread only on a channel the person is in; the
 * thread panel offers Copy link on its parent. Each call keeps its
 * identity, so the memoised rows do not render again because of it.
 */
export interface ListMarking {
  /** Answers whether the link was copied. */
  readonly onCopyLink: ((messageId: string) => Promise<boolean>) | null;
  readonly onMarkUnread: ((messageId: string) => void) | null;
}

/** A list that offers neither. */
export const noMarking: ListMarking = { onCopyLink: null, onMarkUnread: null };

/**
 * Whether a list's Mark unread is offered on `message`: a message someone
 * else wrote in the main list (their own never counts as unread), not a
 * plain reply, and nothing the Slack history copy wrote, in its band or
 * above it (never unread, so the server finds no message to mark from).
 */
export const offersMarkUnread = (message: MessageViewEncoded) =>
  !message.isOwn &&
  message.event === null &&
  message.docShared === undefined &&
  !message.deleted &&
  message.copiedFromSlack !== true &&
  (message.reply === null || message.reply.alsoInChannel);

/**
 * What a list of messages offers for "Copy link" and "Mark unread"
 * ({@link ListMarking}), for the rows' More menu.
 *
 * Copy link asks the main process, which builds the message's link and
 * puts it on the clipboard (`MessageLinks`), so the window never builds a
 * link. Mark unread (`markUnread`, only where the person is in the
 * channel) asks the main process to move the read position to just before
 * the message; the "NEW" line, the sidebar's count and the Dock's badge
 * follow through the unread view, and the channel stays unread until the
 * person leaves it or sends a message there.
 *
 * U marks unread the row that has the bar (the row holding the focus, else
 * the one under the pointer), with the guards of the E key (`rowUnderKey`):
 * never while a text field has the focus, during an input method's
 * composition, with a menu or dialog open, or while the list is hidden.
 */
export function useListMarking({
  entry,
  channel,
  markUnread,
  content,
  bar,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  /** Whether Mark unread is offered: the person is in the channel. */
  markUnread: boolean;
  content: RefObject<HTMLElement | null>;
  bar: MessageBarStore;
}): ListMarking {
  const { accountId } = entry;
  const workspaceId = entry.workspace.id;
  const channelId = channel.id;
  const onCopyLink = useCallback(
    (messageId: string) =>
      window.zeke.copyMessageLink(workspaceId, channelId, messageId).catch(() => false),
    [workspaceId, channelId],
  );
  const onMarkUnread = useCallback(
    (messageId: string) => {
      void window.zeke.markUnread(accountId, workspaceId, channelId, messageId).catch(() => {
        console.error("Could not mark a message unread");
      });
    },
    [accountId, workspaceId, channelId],
  );
  const rowToMark = () => rowUnderKey(content.current, bar, "canMarkUnread");
  // A list that never offers Mark unread (the thread panel) registers no U.
  useShortcut(
    markUnread ? "u" : null,
    () => {
      const messageId = rowToMark();
      if (messageId !== undefined) {
        onMarkUnread(messageId);
      }
    },
    { when: () => rowToMark() !== undefined },
  );
  return useMemo(
    () => ({ onCopyLink, onMarkUnread: markUnread ? onMarkUnread : null }),
    [onCopyLink, onMarkUnread, markUnread],
  );
}
