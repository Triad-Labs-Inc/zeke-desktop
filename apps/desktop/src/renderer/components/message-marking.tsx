import type { MessageViewEncoded } from "@zeke/shared";
import { type ReactNode, type RefObject, useCallback, useMemo, useState } from "react";
import type { MessageBarStore } from "../lib/messageBar.ts";
import { rowUnderKey } from "../lib/rowKeys.ts";
import type { ChannelEntry } from "../lib/useChannels.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { CustomReminderDialog } from "./remind-me.tsx";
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
  /** "Save for later" (`true`) or "Remove from Later", and S; `null` where not offered. */
  readonly onSave?: ((messageId: string, saved: boolean) => void) | null;
  /**
   * "Remind me about this": saves the message with a reminder at an ISO
   * 8601 instant, or `"custom"` to open the list's own date and time dialog.
   */
  readonly onRemind?: ((messageId: string, remindAt: string) => void) | null;
  /** Pin and Unpin, and P; `null` where neither is offered. */
  readonly pin?: PinOffer | null;
}

/** What a list offers for pins: who may pin, who may unpin, and where. */
export interface PinOffer {
  readonly canPin: boolean;
  readonly canUnpin: boolean;
  /** "#design", or "conversation" for a direct message. */
  readonly placeLabel: string;
  readonly onPin: (messageId: string, pinned: boolean) => void;
}

/** A list that offers neither. */
export const noMarking: ListMarking = { onCopyLink: null, onMarkUnread: null };

/** What "Remind me about this" sends to open the list's custom date and time dialog. */
export const customReminder = "custom";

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
  pinning = null,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  /** Whether Mark unread is offered: the person is in the channel. */
  markUnread: boolean;
  content: RefObject<HTMLElement | null>;
  bar: MessageBarStore;
  /**
   * Whether the person may pin and unpin here (`canPinMessage`,
   * `canUnpinMessage`), and where; `null` offers neither.
   */
  pinning?: {
    readonly canPin: boolean;
    readonly canUnpin: boolean;
    readonly placeLabel: string;
  } | null;
}): Required<ListMarking> & { readonly reminderDialog: ReactNode } {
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
  const onSave = useCallback(
    (messageId: string, saved: boolean) => {
      const call = saved
        ? window.zeke.saveMessage(accountId, workspaceId, channelId, messageId)
        : window.zeke.unsaveMessage(accountId, workspaceId, channelId, messageId);
      void call.catch(() => console.error("Could not save a message for later"));
    },
    [accountId, workspaceId, channelId],
  );
  // The one custom date and time dialog of the list, outside every menu.
  const [customFor, setCustomFor] = useState<string | null>(null);
  const onRemind = useCallback(
    (messageId: string, remindAt: string) => {
      if (remindAt === customReminder) {
        setCustomFor(messageId);
        return;
      }
      void window.zeke
        .saveMessage(accountId, workspaceId, channelId, messageId, remindAt)
        .catch(() => console.error("Could not set a reminder"));
    },
    [accountId, workspaceId, channelId],
  );
  const canPin = pinning?.canPin ?? false;
  const canUnpin = pinning?.canUnpin ?? false;
  const placeLabel = pinning?.placeLabel ?? "";
  const pin = useMemo<PinOffer | null>(
    () =>
      canPin || canUnpin
        ? {
            canPin,
            canUnpin,
            placeLabel,
            onPin: (messageId, pinned) => {
              const call = pinned
                ? window.zeke.pinMessage(accountId, workspaceId, channelId, messageId)
                : window.zeke.unpinMessage(accountId, workspaceId, channelId, messageId);
              void call.catch(() => console.error("Could not pin a message"));
            },
          }
        : null,
    [canPin, canUnpin, placeLabel, accountId, workspaceId, channelId],
  );
  // S saves or removes the row that has the bar; P pins or unpins it.
  const rowToSave = () => rowUnderKey(content.current, bar, "canSave");
  useShortcut(
    "s",
    () => {
      const messageId = rowToSave();
      if (messageId !== undefined) {
        const row = content.current?.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
        onSave(messageId, !(row instanceof HTMLElement && row.dataset["saved"] === "true"));
      }
    },
    { when: () => rowToSave() !== undefined },
  );
  const rowToPin = () => rowUnderKey(content.current, bar, "canPin");
  useShortcut(
    pin === null ? null : "p",
    () => {
      const messageId = rowToPin();
      if (messageId === undefined || pin === null) {
        return;
      }
      const row = content.current?.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
      const pinned = row instanceof HTMLElement && row.dataset["pinned"] === "true";
      if (pinned ? pin.canUnpin : pin.canPin) {
        pin.onPin(messageId, !pinned);
      }
    },
    { when: () => rowToPin() !== undefined },
  );
  const reminderDialog = (
    <CustomReminderDialog
      open={customFor !== null}
      onOpenChange={(open) => {
        if (!open) {
          setCustomFor(null);
        }
      }}
      onSet={(remindAt) => {
        if (customFor !== null) {
          onRemind(customFor, remindAt);
        }
      }}
    />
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
  const marking = useMemo(
    () => ({ onCopyLink, onMarkUnread: markUnread ? onMarkUnread : null, onSave, onRemind, pin }),
    [onCopyLink, onMarkUnread, markUnread, onSave, onRemind, pin],
  );
  return { ...marking, reminderDialog };
}
