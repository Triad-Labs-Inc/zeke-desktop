import { type InboxFilter, inboxFilterLabels, inboxFilterValues } from "@zeke/shared/inboxFilters";
import { unreadCountWords } from "@zeke/shared/unreadCounts";
import type { InboxReadTarget } from "./apiClient.ts";
import { docTitleOf } from "./docsListModel.ts";
import { authorTintKeyOf, excerptLine, replyCountLabel, threadPlaceLabel } from "./messageModel.ts";
import { channelTargetPath, docTargetPath, messageTargetPath } from "./pushNotifications.ts";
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

/**
 * What `POST …/inbox/read` takes for `item`: a thread up to the last reply
 * it showed, a reminder as it fired then.
 */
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
    case "InboxSavedReminder":
      return {
        kind: "saved_reminder",
        channelId: item.channelId,
        messageId: item.messageId,
        remindedAt: item.activityAt,
      };
    default:
      return { kind: "reaction", channelId: item.channelId, messageId: item.messageId };
  }
};

/**
 * Where a tap on `item` goes: its thread when it is in one, else its
 * channel; a doc comment to its doc, with that comment's thread open; a
 * doc public link to its doc; a saved reminder to its message, as the list
 * of saved messages opens it.
 */
export const inboxItemPath = (item: InboxItem): string => {
  switch (item["_tag"]) {
    case "InboxDocComment":
      return docTargetPath({ docId: item.docId, commentId: item.commentId });
    case "InboxDocPublicLink":
      return docTargetPath({ docId: item.docId, commentId: null });
    case "InboxSavedReminder":
      return messageTargetPath(item);
    default:
      return channelTargetPath({
        channelId: item.channelId,
        parentMessageId: item.parentMessageId,
      });
  }
};

export interface InboxRowView {
  readonly key: string;
  /** "Ada mentioned you", "New replies", "Bram and 2 others reacted". */
  readonly headline: string;
  /** "#design", a conversation's title, or a doc's title. */
  readonly place: string;
  /**
   * Who the row is about (Paper M23): named in bold at the start of its
   * first line, and drawn as its avatar. `null` for a thread with no reply
   * named.
   */
  readonly actor: { readonly name: string; readonly tintKey: string | null } | null;
  /** The rest of the first line: "commented on Launch plan", "in #design". */
  readonly action: string;
  /** A doc comment's quoted text, “in quotes”, above its text; `null` otherwise. */
  readonly quote: string | null;
  readonly excerpt: string;
  /** A thread's newest reply, a reaction's emoji, or `null`. */
  readonly detail: string | null;
  readonly timeLabel: string;
  readonly unread: boolean;
  readonly accessibilityLabel: string;
}

/** Whether `item` is about a doc, which opens in the doc screen. */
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

/** What a reaction's headline says after the first reactor's name. */
const reactionAction = (item: Extract<InboxItem, { _tag: "InboxReaction" }>) => {
  const others = item.totalReactorCount - 1;
  if (others <= 0) {
    return "reacted to your message";
  }
  return `and ${others === 1 ? "1 other" : `${others} others`} reacted to your message`;
};

const reactionHeadline = (item: Extract<InboxItem, { _tag: "InboxReaction" }>) =>
  `${item.reactors[0]?.name ?? "Someone"} ${reactionAction(item)}`;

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

/** What M23's first line says after a doc comment's author: why, and on which doc. */
const docCommentAction = (item: Extract<InboxItem, { _tag: "InboxDocComment" }>, doc: string) => {
  switch (item.reason) {
    case "mention":
      return `mentioned you in ${doc}`;
    case "reply":
      return `replied on ${doc}`;
    default:
      return `commented on ${doc}`;
  }
};

const mentionAction = (item: Extract<InboxItem, { _tag: "InboxMention" }>, place: string) => {
  switch (item.mentionKind) {
    case "direct":
      return `in ${place}`;
    case "channel":
      return `mentioned @channel in ${place}`;
    default:
      return `mentioned @here in ${place}`;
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
    ? docTitleOf(item.docTitle)
    : threadPlaceLabel(item, context.viewerId);
  const timeLabel = relativeTimeLabel(Date.parse(item.activityAt), context.now);
  let headline: string;
  let actor: InboxRowView["actor"];
  let action: string;
  let quote: string | null = null;
  let excerpt: string;
  let detail: string | null;
  switch (item["_tag"]) {
    case "InboxMention":
      headline = mentionHeadline(item);
      actor = {
        name: item.author?.name ?? item.slackAuthor?.name ?? "Someone",
        tintKey: authorTintKeyOf(item),
      };
      action = mentionAction(item, place);
      excerpt = excerptLine(item.excerpt, item.excerptCut, item.fileCount, context.nameOf);
      detail = item.parentMessageId === null ? null : "In a thread";
      break;
    case "InboxThread": {
      headline = `New replies · ${replyCountLabel(item.replyCount)}`;
      const replier = item.latestReply;
      const replierName = replier?.author?.name ?? replier?.slackAuthor?.name;
      actor =
        replier === null || replierName === undefined
          ? null
          : { name: replierName, tintKey: authorTintKeyOf(replier) };
      action = `${actor === null ? "New replies" : "replied"} in ${place} · ${replyCountLabel(item.replyCount)}`;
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
    case "InboxReaction": {
      headline = reactionHeadline(item);
      const [first] = item.reactors;
      actor = first === undefined ? null : { name: first.name, tintKey: first.userId };
      action = `${first === undefined ? headline : reactionAction(item)} in ${place}`;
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
    }
    case "InboxDocComment":
      headline = docCommentHeadline(item);
      actor = { name: item.author.name, tintKey: item.author.userId };
      action = docCommentAction(item, place);
      quote = item.quote === "" ? null : `“${item.quote}”`;
      excerpt = excerptLine(item.excerpt, item.excerptCut, 0, context.nameOf);
      detail = null;
      break;
    case "InboxSavedReminder": {
      const author = item.author?.name ?? item.slackAuthor?.name ?? "Unknown person";
      headline = `Reminder about ${author}'s message`;
      actor = { name: author, tintKey: authorTintKeyOf(item) };
      action = `in ${place} · Reminder`;
      excerpt =
        item.docShared === null
          ? excerptLine(item.excerpt, item.excerptCut, item.fileCount, context.nameOf)
          : `Shared a doc: ${docTitleOf(item.docShared.title)}`;
      detail = item.parentMessageId === null ? null : "In a thread";
      break;
    }
    case "InboxDocPublicLink":
      headline = `${item.enabledBy.name} turned on a public link`;
      actor = { name: item.enabledBy.name, tintKey: item.enabledBy.userId };
      action = `turned on a public link to ${place}`;
      excerpt = "Anyone with the link can read this doc.";
      detail = null;
      break;
  }
  const spoken = [
    headline,
    `in ${place}`,
    quote,
    excerpt,
    detail,
    timeLabel,
    item.isUnread ? "unread" : null,
  ]
    .filter((part): part is string => part !== null && part !== "")
    .join(", ");
  return {
    key: item.itemKey,
    headline,
    place,
    actor,
    action,
    quote,
    excerpt,
    detail,
    timeLabel,
    unread: item.isUnread,
    accessibilityLabel: spoken,
  };
};

/** The Inbox tab's spoken label: its unread items, by the word "unread". */
export const inboxTabAccessibilityLabel = (unreadCount: number): string =>
  unreadCount > 0 ? `Inbox, ${unreadCountWords(unreadCount, "unread", "unread")}` : "Inbox";

/** The Inbox's view: which kind of item it shows, and whether only unread ones. */
export interface InboxView {
  readonly filter: InboxFilter;
  readonly unreadsOnly: boolean;
}

export type InboxPillKey = InboxFilter | "unread";

export interface InboxPill {
  readonly key: InboxPillKey;
  readonly label: string;
  readonly selected: boolean;
}

/**
 * The Inbox's one strip of pills: All, Unread, then each kind (Mentions,
 * Threads, Reactions, from `@zeke/shared/inboxFilters`). All is on only
 * while nothing narrows the list; Unread is a switch that keeps the kind.
 */
export const inboxPillsOf = (view: InboxView): ReadonlyArray<InboxPill> => [
  {
    key: "all",
    label: inboxFilterLabels.all,
    selected: view.filter === "all" && !view.unreadsOnly,
  },
  { key: "unread", label: "Unread", selected: view.unreadsOnly },
  ...inboxFilterValues
    .filter((value) => value !== "all")
    .map((value) => ({
      key: value,
      label: inboxFilterLabels[value],
      selected: view.filter === value,
    })),
];

/**
 * The view after a tap on `key`: All clears both; Unread turns unread-only
 * on or off; a kind shows that kind, and a second tap on it goes back to all.
 */
export const inboxViewAfterPill = (view: InboxView, key: InboxPillKey): InboxView => {
  switch (key) {
    case "all":
      return { filter: "all", unreadsOnly: false };
    case "unread":
      return { ...view, unreadsOnly: !view.unreadsOnly };
    default:
      return { ...view, filter: view.filter === key ? "all" : key };
  }
};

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
        body: "Mentions, replies in threads you follow, reactions to your messages, comments on your docs, and reminders you set show here.",
      };
    case "mentions":
      return {
        title: "No mentions yet",
        body: "When someone mentions you in a message or a doc comment, it shows here.",
      };
    case "threads":
      return {
        title: "No thread replies yet",
        body: "New replies in threads you follow show here.",
      };
    default:
      return { title: "No reactions yet", body: "Reactions to your messages show here." };
  }
};
