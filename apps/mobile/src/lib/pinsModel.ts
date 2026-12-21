import { plainMentionText } from "@zeke/shared/mentionClaims";
import { canPinMessage, canUnpinMessage } from "@zeke/shared/workspacePermissions";
import { isDeleted, timeLabel } from "./messageModel.ts";
import type { Message, MessagePin, PinnedMessageItem, WorkspaceRole } from "./wire.ts";

/**
 * Pinned messages on the phone: who may pin and unpin where, which
 * messages take a pin, and the words of the pinned bar, eyebrow and cards.
 * Plain TypeScript; the server still decides each pin.
 */

const shortMonths = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const sameDay = (left: Date, right: Date) =>
  left.getFullYear() === right.getFullYear() &&
  left.getMonth() === right.getMonth() &&
  left.getDate() === right.getDate();

/**
 * A day as a card says it: "Today", "Yesterday", "Dec 3", with the year
 * when it is not this year's ("Dec 3, 2025").
 */
export const shortDayLabel = (at: number, now: number): string => {
  const date = new Date(at);
  const today = new Date(now);
  if (sameDay(date, today)) {
    return "Today";
  }
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (sameDay(date, yesterday)) {
    return "Yesterday";
  }
  const words = `${shortMonths[date.getMonth()] ?? ""} ${date.getDate()}`;
  return date.getFullYear() === today.getFullYear() ? words : `${words}, ${date.getFullYear()}`;
};

/** "Pinned by Ada · Dec 3", or "Pinned · Dec 3" once the pinner's account is gone. */
export const pinnedLine = (pin: MessagePin, now: number): string =>
  `${pin.pinnedByName === null ? "Pinned" : `Pinned by ${pin.pinnedByName}`} · ${shortDayLabel(Date.parse(pin.pinnedAt), now)}`;

/** The slim bar under a channel's header: "3 pinned", or `null` with none. */
export const pinnedBarLabel = (pinnedCount: number | undefined): string | null =>
  pinnedCount === undefined || pinnedCount <= 0 ? null : `${pinnedCount} pinned`;

/** Who may pin and unpin in a place, and what its menu rows call it. */
export interface Pinning {
  readonly canPin: boolean;
  readonly canUnpin: boolean;
  /** "#design", or "conversation" for a direct message. */
  readonly placeLabel: string;
}

/**
 * Who may pin and unpin in a channel or conversation (`canPinMessage`,
 * `canUnpinMessage`): whoever is in it while it is not archived; in a named
 * channel the workspace's owners and admins may also unpin.
 */
export const pinningOf = (place: {
  readonly isMember: boolean;
  readonly isArchived: boolean;
  readonly role: WorkspaceRole;
  readonly isChannel: boolean;
  readonly channelName: string | null;
}): Pinning => ({
  canPin: canPinMessage({ isInChannel: place.isMember, isArchived: place.isArchived }),
  canUnpin: canUnpinMessage({
    isInChannel: place.isMember,
    isArchived: place.isArchived,
    role: place.role,
    kind: place.isChannel ? "channel" : "conversation",
  }),
  placeLabel:
    place.isChannel && place.channelName !== null ? `#${place.channelName}` : "conversation",
});

/** Whether `message` takes a pin or a save: a written message (or a doc card), never a history line or a tombstone. */
export const isMarkable = (message: Message): boolean =>
  message.event === null && !isDeleted(message);

/** What the message's sheet offers for its pin: Pin, Unpin, or nothing. */
export const pinActionOf = (
  message: Message,
  pinning: Pinning | null,
): { readonly pinned: boolean; readonly label: string } | null => {
  if (pinning === null || !isMarkable(message)) {
    return null;
  }
  const pinned = message.pinned !== undefined && message.pinned !== null;
  if (pinned ? !pinning.canUnpin : !pinning.canPin) {
    return null;
  }
  return {
    pinned,
    label: pinned ? `Unpin from ${pinning.placeLabel}` : `Pin to ${pinning.placeLabel}`,
  };
};

/** What a pinned card shows: its excerpt, a shared doc's title, or its files. */
export const pinnedExcerpt = (
  item: Pick<PinnedMessageItem, "text" | "docShared" | "files">,
  nameOf: (userId: string) => string | undefined,
): string => {
  if (item.docShared !== null) {
    return `Shared a doc: ${item.docShared.title === "" ? "Untitled" : item.docShared.title}`;
  }
  const plain = plainMentionText(item.text, nameOf).replace(/\s+/gu, " ").trim();
  if (plain !== "") {
    return plain;
  }
  const count = item.files.length;
  return count === 0 ? "" : count === 1 ? "Shared a file" : `Shared ${count} files`;
};

/** The author and time line of a pinned card: "Ada Lovelace · Dec 3, 9:41 AM". */
export const pinnedAuthorLine = (
  item: Pick<PinnedMessageItem, "author" | "slackAuthor" | "createdAt">,
  now: number,
): string => {
  const at = Date.parse(item.createdAt);
  const name = item.author?.name ?? item.slackAuthor?.name ?? "Unknown person";
  return `${name} · ${shortDayLabel(at, now)}, ${timeLabel(at)}`;
};

/** The pinned sheet's subtitle: "#design · 3", or "Conversation · 3". */
export const pinnedSheetSubtitle = (placeName: string, count: number): string =>
  `${placeName === "" ? "Conversation" : placeName} · ${count}`;
