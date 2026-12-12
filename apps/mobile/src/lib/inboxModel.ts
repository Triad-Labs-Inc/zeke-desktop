import { type InboxFilter, inboxFilterLabels, inboxFilterValues } from "@zeke/shared/inboxFilters";
import { unreadCountWords } from "@zeke/shared/unreadCounts";
import type { InboxReadTarget } from "./apiClient.ts";
import { excerptLine, replyCountLabel, threadPlaceLabel } from "./messageModel.ts";
import { pushTargetPath } from "./pushNotifications.ts";
import { relativeTimeLabel } from "./sidebarModel.ts";
import type { InboxItem } from "./wire.ts";

/**
 * The Inbox as pure functions: how a fresh first page joins the older
 * pages already loaded, how items marked read on this phone stay read in
 * an answer that predates the mark, where a tap goes, and what a row and
 * the tab say. No React Native here, so the rules run in Vitest.
 */

/** The filter pills, in order, with their words. */
export const inboxFilters: ReadonlyArray<{ readonly value: InboxFilter; readonly label: string }> =
  inboxFilterValues.map((value) => ({ value, label: inboxFilterLabels[value] }));

/** The most loaded pages read again when something may have changed in them. */
export const maxRefreshPages = 5;

/**
 * Whether `item` is `boundary` or comes below it in the Inbox's order
 * (newest activity first, then the larger key first).
 */
const isAtOrBelow = (item: InboxItem, boundary: InboxItem) => {
  const at = Date.parse(item.activityAt);
  const boundaryAt = Date.parse(boundary.activityAt);
  return at < boundaryAt || (at === boundaryAt && item.itemKey <= boundary.itemKey);
};

/**
 * A fresh first page with the older rows already loaded below it: every
 * fresh row, then each loaded row past the fresh page's last row that the
 * fresh page does not hold. With no more pages after the fresh one, the
 * fresh page is the whole list.
 */
export const mergedInboxHead = (
  fresh: ReadonlyArray<InboxItem>,
  freshHasMore: boolean,
  loaded: ReadonlyArray<InboxItem>,
): ReadonlyArray<InboxItem> => {
  const last = fresh.at(-1);
  if (!freshHasMore || last === undefined) {
    return fresh;
  }
  const freshKeys = new Set(fresh.map(({ itemKey }) => itemKey));
  return [
    ...fresh,
    ...loaded.filter((item) => !freshKeys.has(item.itemKey) && isAtOrBelow(item, last)),
  ];
};

/** `items` with those this phone marked read shown read: an answer may predate the mark. */
export const withReadMarks = (
  items: ReadonlyArray<InboxItem>,
  readKeys: ReadonlySet<string>,
  allRead: boolean,
): ReadonlyArray<InboxItem> =>
  allRead || readKeys.size > 0
    ? items.map((item) =>
        item.isUnread && (allRead || readKeys.has(item.itemKey))
          ? { ...item, isUnread: false }
          : item,
      )
    : items;

/** Appends a page's items, leaving out any already listed. */
export const appendedPage = (
  loaded: ReadonlyArray<InboxItem>,
  page: ReadonlyArray<InboxItem>,
): ReadonlyArray<InboxItem> => {
  const known = new Set(loaded.map(({ itemKey }) => itemKey));
  return [...loaded, ...page.filter(({ itemKey }) => !known.has(itemKey))];
};

/** What `POST …/inbox/read` takes for `item`: a thread up to the last reply it showed. */
export const inboxReadTargetOf = (item: InboxItem): InboxReadTarget => {
  switch (item["_tag"]) {
    case "InboxMention":
      return { kind: "mention", channelId: item.channelId, messageId: item.messageId };
    case "InboxThread":
      return {
        kind: "thread",
        channelId: item.channelId,
        messageId: item.parentMessageId,
        lastReplySequence: item.lastReplySequence,
      };
    case "InboxDocComment":
      return { kind: "doc_comment", docId: item.docId, commentId: item.commentId };
    case "InboxDocPublicLink":
      return { kind: "doc_public_link", docId: item.docId };
    default:
      return { kind: "reaction", channelId: item.channelId, messageId: item.messageId };
  }
};

/**
 * Where a tap on `item` goes: its thread when it is in one, else its
 * channel. A doc item (a comment or a public link) goes nowhere: this app
 * does not open docs yet, so its row says "Open on desktop" and stays
 * unread until read there.
 */
export const inboxItemPath = (item: InboxItem): string | null =>
  isDocItem(item)
    ? null
    : pushTargetPath({
        channelId: item.channelId,
        parentMessageId: item.parentMessageId,
      });

export interface InboxRowView {
  readonly key: string;
  /** "Ada mentioned you", "New replies", "Bram and 2 others reacted". */
  readonly headline: string;
  /** "#design", a conversation's title, or a doc's title. */
  readonly place: string;
  readonly excerpt: string;
  /** A thread's newest reply, a reaction's emoji, or `null`. */
  readonly detail: string | null;
  /**
   * "Open on desktop" for a row this app cannot open (a doc item): its
   * tap does nothing and marks nothing read. `null` for any other row.
   */
  readonly hint: string | null;
  readonly timeLabel: string;
  readonly unread: boolean;
  readonly accessibilityLabel: string;
}

/** Whether `item` is about a doc, which this app cannot open. */
const isDocItem = (
  item: InboxItem,
): item is Extract<InboxItem, { _tag: "InboxDocComment" | "InboxDocPublicLink" }> =>
  item["_tag"] === "InboxDocComment" || item["_tag"] === "InboxDocPublicLink";

const mentionHeadline = (item: Extract<InboxItem, { _tag: "InboxMention" }>) => {
  const author = item.author?.name ?? item.slackAuthor?.name ?? "Someone";
  switch (item.mentionKind) {
    case "direct":
      return `${author} mentioned you`;
    case "channel":
      return `${author} mentioned @channel`;
    default:
      return `${author} mentioned @here`;
  }
};

const reactionHeadline = (item: Extract<InboxItem, { _tag: "InboxReaction" }>) => {
  const [first] = item.reactors;
  const firstName = first?.name ?? "Someone";
  const others = item.totalReactorCount - 1;
  if (others <= 0) {
    return `${firstName} reacted to your message`;
  }
  return `${firstName} and ${others === 1 ? "1 other" : `${others} others`} reacted to your message`;
};

const docCommentHeadline = (item: Extract<InboxItem, { _tag: "InboxDocComment" }>) => {
  switch (item.reason) {
    case "mention":
      return `${item.author.name} mentioned you in a comment`;
    case "reply":
      return `${item.author.name} replied to a comment`;
    default:
      return `${item.author.name} commented on your doc`;
  }
};

/** One row's words. `nameOf` names the people a mention token points to. */
export const inboxRowOf = (
  item: InboxItem,
  context: {
    readonly viewerId: string;
    readonly now: number;
    readonly nameOf: (userId: string) => string | undefined;
  },
): InboxRowView => {
  const place = isDocItem(item)
    ? item.docTitle === ""
      ? "Untitled"
      : item.docTitle
    : threadPlaceLabel(item, context.viewerId);
  const timeLabel = relativeTimeLabel(Date.parse(item.activityAt), context.now);
  let headline: string;
  let excerpt: string;
  let detail: string | null;
  let hint: string | null = null;
  switch (item["_tag"]) {
    case "InboxMention":
      headline = mentionHeadline(item);
      excerpt = excerptLine(item.excerpt, item.excerptCut, item.fileCount, context.nameOf);
      detail = item.parentMessageId === null ? null : "In a thread";
      break;
    case "InboxThread": {
      headline = `New replies · ${replyCountLabel(item.replyCount)}`;
      excerpt = excerptLine(
        item.parentExcerpt,
        item.parentExcerptCut,
        item.parentFileCount,
        context.nameOf,
      );
      const reply = item.latestReply;
      detail =
        reply === null
          ? null
          : `${reply.author?.name ?? reply.slackAuthor?.name ?? "Someone"}: ${excerptLine(reply.excerpt, reply.excerptCut, reply.fileCount, context.nameOf)}`;
      break;
    }
    case "InboxReaction":
      headline = reactionHeadline(item);
      excerpt = excerptLine(
        item.messageExcerpt,
        item.messageExcerptCut,
        item.messageFileCount,
        context.nameOf,
      );
      detail = item.emojis
        .map(({ emoji, count }) => (count > 1 ? `${emoji} ${count}` : emoji))
        .join("  ");
      break;
    case "InboxDocComment":
      headline = docCommentHeadline(item);
      excerpt = excerptLine(item.excerpt, item.excerptCut, 0, context.nameOf);
      detail = item.quote === "" ? null : `“${item.quote}”`;
      hint = "Open on desktop";
      break;
    case "InboxDocPublicLink":
      headline = `${item.enabledBy.name} turned on a public link`;
      excerpt = "Anyone with the link can read this doc.";
      detail = null;
      hint = "Open on desktop";
      break;
  }
  const spoken = [
    headline,
    `in ${place}`,
    excerpt,
    detail,
    timeLabel,
    item.isUnread ? "unread" : null,
    hint,
  ]
    .filter((part): part is string => part !== null && part !== "")
    .join(", ");
  return {
    key: item.itemKey,
    headline,
    place,
    excerpt,
    detail,
    hint,
    timeLabel,
    unread: item.isUnread,
    accessibilityLabel: spoken,
  };
};

/** The Inbox tab's spoken label: its unread items, by the word "unread". */
export const inboxTabAccessibilityLabel = (unreadCount: number): string =>
  unreadCount > 0 ? `Inbox, ${unreadCountWords(unreadCount, "unread", "unread")}` : "Inbox";

/** What an empty Inbox says, by its filter. */
export const inboxEmptyText = (
  filter: InboxFilter,
  unreadsOnly: boolean,
): { readonly title: string; readonly body: string } => {
  if (unreadsOnly) {
    return { title: "You're all caught up", body: "Nothing unread here." };
  }
  switch (filter) {
    case "all":
      return {
        title: "Nothing here yet",
        body: "Mentions, replies in threads you follow, and reactions to your messages show here.",
      };
    case "mentions":
      return { title: "No mentions yet", body: "Messages that mention you show here." };
    case "threads":
      return {
        title: "No thread replies yet",
        body: "New replies in threads you follow show here.",
      };
    default:
      return { title: "No reactions yet", body: "Reactions to your messages show here." };
  }
};
