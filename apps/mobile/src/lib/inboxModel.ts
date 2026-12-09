import { conversationTitleOf } from "@zeke/shared/conversationTitles";
import { type InboxFilter, inboxFilterLabels } from "@zeke/shared/inboxFilters";
import { excerptLine, replyCountLabel } from "./messageModel.ts";
import type { InboxCursor, InboxItem, InboxItemKind, MarkInboxItemReadRequest } from "./wire.ts";

/**
 * What the Inbox shows, as pure functions of its items: each row's words,
 * where a tap goes, what marking it read sends, and how a live refresh
 * keeps the older pages already loaded. No React Native here, so the rules
 * run in Vitest.
 */

/** A conversation or a thread in it: where a tap on an Inbox item or a push goes. */
export interface ChatTarget {
  readonly channelId: string;
  /** The thread's parent, or `null` for the channel itself. */
  readonly parentMessageId: string | null;
}

/** The Expo Router path of `target`: the channel, or the thread over it. */
export const chatPathOf = (target: ChatTarget): string => {
  const channel = `/channel/${encodeURIComponent(target.channelId)}`;
  return target.parentMessageId === null
    ? channel
    : `${channel}/thread/${encodeURIComponent(target.parentMessageId)}`;
};

/** Where a tap on `item` goes: a thread's own page, a reply's thread, or the channel. */
export const inboxTargetOf = (item: InboxItem): ChatTarget => ({
  channelId: item.channelId,
  parentMessageId: item.parentMessageId,
});

const inboxKindOf = (item: InboxItem): InboxItemKind => {
  switch (item["_tag"]) {
    case "InboxMention":
      return "mention";
    case "InboxThread":
      return "thread";
    default:
      return "reaction";
  }
};

/**
 * The body that marks `item` read. A thread is read up to the reply the
 * person saw (`lastReplySequence`), so a reply that came since stays new.
 */
export const inboxReadRequestOf = (item: InboxItem): MarkInboxItemReadRequest => {
  switch (item["_tag"]) {
    case "InboxThread":
      return {
        kind: "thread",
        channelId: item.channelId,
        messageId: item.parentMessageId,
        lastReplySequence: item.lastReplySequence,
      };
    case "InboxMention":
      return { kind: "mention", channelId: item.channelId, messageId: item.messageId };
    default:
      return { kind: "reaction", channelId: item.channelId, messageId: item.messageId };
  }
};

/** Where an item is: "#design", or a conversation's title. */
const inboxPlaceLabel = (item: InboxItem, viewerId: string): string =>
  item.channelKind === "channel"
    ? `#${item.channelName ?? ""}`
    : conversationTitleOf(item, viewerId);

const someone = "Someone";

/** "Bram", "Bram and Grace", "Bram, Grace and 3 others". */
export const reactorNames = (names: ReadonlyArray<string>, total: number): string => {
  const shown = names.slice(0, 2);
  if (shown.length === 0) {
    return total <= 1 ? someone : `${total} people`;
  }
  const others = total - shown.length;
  if (others <= 0) {
    return shown.join(" and ");
  }
  return `${shown.join(", ")} and ${others === 1 ? "1 other" : `${others} others`}`;
};

export interface InboxRow {
  readonly key: string;
  readonly kind: InboxItemKind;
  readonly unread: boolean;
  /** "#design" or a conversation's title. */
  readonly place: string;
  /** Who did what: "Bram mentioned you", "Grace replied", "Ada and Bram reacted". */
  readonly headline: string;
  /** The reaction emojis with their counts, "👍 2  🎉 1", or `null`. */
  readonly emojis: string | null;
  /** The words of the message, one line. */
  readonly excerpt: string;
  /** Where it sits, quietly: the thread's parent, or "In a thread" for a reply. */
  readonly context: string | null;
  /** Epoch milliseconds of its activity. */
  readonly activityAt: number;
}

/** One Inbox item as its row shows it. Tokens in excerpts read as names (`nameOf`). */
export const inboxRowOf = (
  item: InboxItem,
  viewerId: string,
  nameOf: (userId: string) => string | undefined,
): InboxRow => {
  const base = {
    key: item.itemKey,
    kind: inboxKindOf(item),
    unread: item.isUnread,
    place: inboxPlaceLabel(item, viewerId),
    activityAt: Date.parse(item.activityAt),
  };
  switch (item["_tag"]) {
    case "InboxMention": {
      const author = item.author?.name ?? item.slackAuthor?.name ?? someone;
      const whom =
        item.mentionKind === "channel" ? "@channel" : item.mentionKind === "here" ? "@here" : "you";
      return {
        ...base,
        headline: `${author} mentioned ${whom}`,
        emojis: null,
        excerpt: excerptLine(item.excerpt, item.excerptCut, item.fileCount, nameOf),
        context: item.parentMessageId === null ? null : "In a thread",
      };
    }
    case "InboxThread": {
      const reply = item.latestReply;
      const replier = reply?.author?.name ?? reply?.slackAuthor?.name ?? null;
      const parentAuthor = item.parentAuthor?.name ?? item.parentSlackAuthor?.name ?? someone;
      const parent = excerptLine(
        item.parentExcerpt,
        item.parentExcerptCut,
        item.parentFileCount,
        nameOf,
      );
      return {
        ...base,
        headline: replier === null ? replyCountLabel(item.replyCount) : `${replier} replied`,
        emojis: null,
        excerpt:
          reply === null
            ? parent
            : excerptLine(reply.excerpt, reply.excerptCut, reply.fileCount, nameOf),
        context: reply === null ? null : `${parentAuthor}: ${parent}`,
      };
    }
    default:
      return {
        ...base,
        headline: `${reactorNames(
          item.reactors.map(({ name }) => name),
          item.totalReactorCount,
        )} reacted to your message`,
        emojis: item.emojis.map(({ emoji, count }) => `${emoji} ${count}`).join("  "),
        excerpt: excerptLine(
          item.messageExcerpt,
          item.messageExcerptCut,
          item.messageFileCount,
          nameOf,
        ),
        context: item.parentMessageId === null ? null : "In a thread",
      };
  }
};

/** What VoiceOver reads for a row, in one sentence. */
export const inboxAccessibilityLabel = (row: InboxRow, timeLabel: string): string =>
  [
    row.unread ? "Unread" : null,
    `${row.headline} in ${row.place}`,
    row.emojis,
    row.excerpt === "" ? null : row.excerpt,
    row.context,
    timeLabel,
  ]
    .filter((part): part is string => part !== null && part !== "")
    .join(". ");

/** The calm words of an empty Inbox, for each filter. */
export const inboxEmptyCopy = (
  filter: InboxFilter,
  unreadsOnly: boolean,
): { readonly title: string; readonly body: string } => {
  if (unreadsOnly) {
    return {
      title: "You're all caught up",
      body:
        filter === "all"
          ? "New mentions, replies and reactions show here."
          : `Nothing unread in ${inboxFilterLabels[filter]}.`,
    };
  }
  switch (filter) {
    case "mentions":
      return { title: "No mentions yet", body: "When someone mentions you, it shows here." };
    case "threads":
      return {
        title: "No thread replies yet",
        body: "Replies in threads you follow show here.",
      };
    case "reactions":
      return {
        title: "No reactions yet",
        body: "When someone reacts to your messages, it shows here.",
      };
    default:
      return {
        title: "Your Inbox is empty",
        body: "Mentions, replies in your threads and reactions to your messages show here.",
      };
  }
};

/** Epoch milliseconds of an instant the server wrote; microseconds are cut. */
const timeOf = (iso: string) => {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? 0 : time;
};

/**
 * A live refresh of the first page while older pages are loaded: the new
 * first page, then each item already held that is older than where that
 * page ends and not on it, so pages the person scrolled to stay.
 */
export const mergedInboxHead = (
  held: ReadonlyArray<InboxItem>,
  fresh: ReadonlyArray<InboxItem>,
  freshNextBefore: InboxCursor | null,
): ReadonlyArray<InboxItem> => {
  const last = fresh.at(-1);
  const boundary = freshNextBefore ?? (last === undefined ? null : { activityAt: last.activityAt });
  if (boundary === null) {
    return fresh;
  }
  const end = timeOf(boundary.activityAt);
  const freshKeys = new Set(fresh.map(({ itemKey }) => itemKey));
  return [
    ...fresh,
    ...held.filter((item) => !freshKeys.has(item.itemKey) && timeOf(item.activityAt) <= end),
  ];
};

/** `items` with the one keyed `itemKey` read or unread. */
export const withItemUnread = (
  items: ReadonlyArray<InboxItem>,
  itemKey: string,
  isUnread: boolean,
): ReadonlyArray<InboxItem> =>
  items.map((item) => (item.itemKey === itemKey ? { ...item, isUnread } : item));
