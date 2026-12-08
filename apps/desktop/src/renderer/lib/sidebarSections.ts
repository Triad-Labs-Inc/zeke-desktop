import { conversationTitleOf } from "@zeke/shared/conversationTitles";
import { isArchivedChannel } from "./channelDirectory.ts";
import { type ConversationEntry, isConversation } from "./conversations.ts";
import type { ChannelEntry } from "./useChannels.ts";

/**
 * How Home's sidebar groups the person's list, as pure functions: the
 * sections in their fixed order, what the view menu filters, how direct
 * messages sort, the cap on direct messages shown, and each section's
 * rolled-up unread pill for when it is collapsed.
 *
 * Every channel or conversation shows in exactly one section: a starred
 * one only in Favorites, a Slack Connect channel only in Shared channels,
 * so no row (and no unread count) is ever drawn twice.
 */

/** The sections, in the order the sidebar draws them. */
export const sidebarSectionKeys = ["shared", "favorites", "channels", "directMessages"] as const;

export type SidebarSectionKey = (typeof sidebarSectionKeys)[number];

/** How direct messages are ordered: newest entry first, or by title. */
export type SidebarSort = "recent" | "alphabetical";

/** The view menu's choices ("..." beside Chats | Threads). */
export interface SidebarFilter {
  /** Only what is unread (the channel on screen always stays). */
  readonly unreadsOnly: boolean;
  readonly sort: SidebarSort;
  /** Whether muted channels and conversations show (the one on screen always stays). */
  readonly showMuted: boolean;
}

export const defaultSidebarFilter: SidebarFilter = {
  unreadsOnly: false,
  sort: "recent",
  showMuted: true,
};

/**
 * How many direct messages Home shows besides the notes: unread ones
 * always show, past the cap if need be, and the most recent read ones fill
 * the rest. The DMs place lists them all.
 */
export const homeDirectMessageCap = 8;

/** What the sidebar knows of one row's unread state (`useUnread.ts`). */
export interface RowUnread {
  readonly unreadCount: number;
  readonly mentionCount: number;
  readonly muted: boolean;
}

export const readRow: RowUnread = { unreadCount: 0, mentionCount: 0, muted: false };

/**
 * Whether the row reads as unread: a muted one only for a mention of the
 * person, as `ChannelLabel` and `ConversationLabel` draw it.
 */
export function isUnreadRow(unread: RowUnread): boolean {
  return unread.muted ? unread.mentionCount > 0 : unread.unreadCount > 0 || unread.mentionCount > 0;
}

/**
 * The row's share of a rolled-up pill, as the Dock counts (`badgeCount`):
 * a conversation's unread messages, a channel's mentions, and only the
 * mentions of a muted conversation.
 */
export function badgeCountOf(channel: ChannelEntry, unread: RowUnread): number {
  return isConversation(channel) && !unread.muted ? unread.unreadCount : unread.mentionCount;
}

/** Whether the channel is a Slack Connect channel, shared with another company. */
export function isSharedChannel(channel: ChannelEntry): boolean {
  return !isConversation(channel) && channel.slack?.shared === true;
}

/** One section and what it shows, after the filter and the cap. */
export interface SidebarSection {
  readonly key: SidebarSectionKey;
  readonly items: ReadonlyArray<ChannelEntry>;
  /** The pill a collapsed section shows: the sum of its rows' badges. */
  readonly rolledUpCount: number;
  /** Whether any of its rows is unread, which a pill of 0 cannot say. */
  readonly hasUnread: boolean;
}

/** When a conversation's newest entry was saved, in milliseconds; `null` for none. */
const lastEntryMillis = (conversation: ConversationEntry): number | null => {
  const at = conversation.conversation.lastEntryAt;
  if (at === null) {
    return null;
  }
  const millis = Date.parse(at);
  return Number.isNaN(millis) ? null : millis;
};

/**
 * Newest entry first. One with no entry yet was just started or opened by
 * the person (an empty one someone else started is never listed), so it
 * counts as the newest. Ties keep the list's order.
 */
function byRecent(
  conversations: ReadonlyArray<ConversationEntry>,
): ReadonlyArray<ConversationEntry> {
  return conversations
    .map((conversation, index) => ({ conversation, index, at: lastEntryMillis(conversation) }))
    .toSorted(
      (left, right) =>
        (right.at ?? Number.POSITIVE_INFINITY) - (left.at ?? Number.POSITIVE_INFINITY) ||
        left.index - right.index,
    )
    .map(({ conversation }) => conversation);
}

/** By title as the person reads it, then by id. */
function byTitle(
  conversations: ReadonlyArray<ConversationEntry>,
  viewerId: string,
): ReadonlyArray<ConversationEntry> {
  return conversations
    .map((conversation) => ({
      conversation,
      title: conversationTitleOf(conversation.conversation, viewerId),
    }))
    .toSorted(
      (left, right) =>
        left.title.localeCompare(right.title, undefined, { sensitivity: "base" }) ||
        left.conversation.id.localeCompare(right.conversation.id),
    )
    .map(({ conversation }) => conversation);
}

/** The conversations in the order `sort` asks, the notes always first. */
export function sortConversations(
  conversations: ReadonlyArray<ConversationEntry>,
  sort: SidebarSort,
  viewerId: string,
): ReadonlyArray<ConversationEntry> {
  const notes = conversations.filter((conversation) => conversation.conversation.isNotes);
  const others = conversations.filter((conversation) => !conversation.conversation.isNotes);
  return [...notes, ...(sort === "alphabetical" ? byTitle(others, viewerId) : byRecent(others))];
}

/**
 * The direct messages Home shows of `conversations`: the notes, every
 * unread one, the one on screen, and the most recent read ones up to
 * `cap` in all (the notes not counted). A selected non-notes DM counts
 * toward `cap` so selecting a top-`cap` DM never pops an extra row in or
 * out at the bottom of the Direct messages list. Never a "show more" row:
 * the DMs place lists the rest.
 */
export function capConversations(
  conversations: ReadonlyArray<ConversationEntry>,
  unreadOf: (channelId: string) => RowUnread,
  selectedId: string | null,
  cap: number = homeDirectMessageCap,
): ReadonlySet<string> {
  const kept = new Set<string>();
  const others: Array<ConversationEntry> = [];
  let selectedIsNonNotesDm = false;
  for (const conversation of conversations) {
    if (conversation.conversation.isNotes) {
      kept.add(conversation.id);
    } else if (conversation.id === selectedId) {
      kept.add(conversation.id);
      selectedIsNonNotesDm = true;
    } else {
      others.push(conversation);
    }
  }
  const recent = byRecent(others);
  const unreadIds = recent
    .filter((conversation) => isUnreadRow(unreadOf(conversation.id)))
    .map((conversation) => conversation.id);
  for (const id of unreadIds) {
    kept.add(id);
  }
  let room = cap - unreadIds.length - (selectedIsNonNotesDm ? 1 : 0);
  for (const conversation of recent) {
    if (room <= 0) {
      break;
    }
    if (!kept.has(conversation.id)) {
      kept.add(conversation.id);
      room -= 1;
    }
  }
  return kept;
}

/** Everything {@link sidebarSections} needs. */
export interface SidebarInput {
  /** The person's list, as the channels view holds it. */
  readonly channels: ReadonlyArray<ChannelEntry>;
  readonly viewerId: string;
  /** The channel on screen, which every filter keeps, archived or not; `null` for none. */
  readonly selectedId: string | null;
  readonly filter: SidebarFilter;
  readonly unreadOf: (channelId: string) => RowUnread;
  /** {@link homeDirectMessageCap} unless a test says otherwise. */
  readonly directMessageCap?: number;
}

/**
 * Home's four sections, always all four in their order, each with the
 * rows it shows; the sidebar leaves out an empty Shared channels or
 * Favorites. There is no section for agents.
 */
export function sidebarSections(input: SidebarInput): ReadonlyArray<SidebarSection> {
  const { channels, viewerId, selectedId, filter, unreadOf } = input;
  const passes = (channel: ChannelEntry) => {
    if (channel.id === selectedId) {
      return true;
    }
    // Browse channels lists an archived channel under Archived.
    if (isArchivedChannel(channel)) {
      return false;
    }
    const unread = unreadOf(channel.id);
    return (filter.showMuted || !unread.muted) && (!filter.unreadsOnly || isUnreadRow(unread));
  };
  const shown = channels.filter(passes);
  const favorites = shown.filter((channel) => channel.isFavorite === true);
  const rest = shown.filter((channel) => channel.isFavorite !== true);
  const restConversations = rest.filter(isConversation);
  const kept = capConversations(
    restConversations,
    unreadOf,
    selectedId,
    input.directMessageCap ?? homeDirectMessageCap,
  );
  const byKey: Record<SidebarSectionKey, ReadonlyArray<ChannelEntry>> = {
    shared: rest.filter(isSharedChannel),
    favorites: [
      ...favorites.filter((channel) => !isConversation(channel)),
      ...sortConversations(favorites.filter(isConversation), filter.sort, viewerId),
    ],
    channels: rest.filter((channel) => !isConversation(channel) && !isSharedChannel(channel)),
    directMessages: sortConversations(
      restConversations.filter((conversation) => kept.has(conversation.id)),
      filter.sort,
      viewerId,
    ),
  };
  return sidebarSectionKeys.map((key) => {
    const items = byKey[key];
    let rolledUpCount = 0;
    let hasUnread = false;
    for (const channel of items) {
      const unread = unreadOf(channel.id);
      rolledUpCount += badgeCountOf(channel, unread);
      hasUnread ||= isUnreadRow(unread);
    }
    return { key, items, rolledUpCount, hasUnread };
  });
}

/** The DMs place's list: every conversation, favorites included, in the chosen order. */
export function allConversations(
  channels: ReadonlyArray<ChannelEntry>,
  sort: SidebarSort,
  viewerId: string,
): ReadonlyArray<ConversationEntry> {
  return sortConversations(channels.filter(isConversation), sort, viewerId);
}
