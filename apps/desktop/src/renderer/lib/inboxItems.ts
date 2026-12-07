import type { InboxFilter } from "@zeke/shared/inboxFilters";
import type { InboxItemReadRequest, InboxItemTarget } from "../../inboxIpc.ts";
import { messageLine, writerOf } from "./followedThreads.ts";
import type { InboxEntry } from "./useInbox.ts";

/**
 * What the Inbox says about its items, as pure functions: where each
 * takes the person, how it is marked read, and its words.
 */

export type InboxMentionEntry = Extract<InboxEntry, { readonly _tag: "InboxMention" }>;
export type InboxThreadEntry = Extract<InboxEntry, { readonly _tag: "InboxThread" }>;
export type InboxReactionEntry = Extract<InboxEntry, { readonly _tag: "InboxReaction" }>;

/**
 * Whether `item` is the Inbox item of `tag`, as Effect's `Predicate.isTagged`
 * says in the main process (the window bundles no Effect).
 */
export const isInboxItem = <Tag extends InboxEntry["_tag"]>(
  item: InboxEntry,
  tag: Tag,
): item is Extract<InboxEntry, { readonly _tag: Tag }> => item["_tag"] === tag;

/**
 * An item picked in the Inbox: its key; what the main process opens
 * (`target`: its channel, the thread for a reply or a thread, and the
 * message to bring into view beside the list, which it loads first); and
 * its message, where "Open channel" and "View in" land (a thread's parent
 * for a thread).
 */
export interface InboxChoice {
  readonly itemKey: string;
  readonly target: InboxItemTarget;
  readonly messageId: string;
}

/** Where `item` takes the person (see {@link InboxChoice}). */
export function inboxChoiceOf(item: InboxEntry): InboxChoice {
  if (isInboxItem(item, "InboxThread")) {
    return {
      itemKey: item.itemKey,
      target: {
        channelId: item.channelId,
        parentMessageId: item.parentMessageId,
        messageId: item.latestReply?.messageId ?? null,
      },
      messageId: item.parentMessageId,
    };
  }
  return {
    itemKey: item.itemKey,
    target: {
      channelId: item.channelId,
      parentMessageId: item.parentMessageId,
      messageId: item.messageId,
    },
    messageId: item.messageId,
  };
}

/** How `item` is marked read: its kind, its channel and message, and for a thread its last reply. */
export function markReadRequestOf(item: InboxEntry): InboxItemReadRequest {
  if (isInboxItem(item, "InboxThread")) {
    return {
      kind: "thread",
      channelId: item.channelId,
      messageId: item.parentMessageId,
      lastReplySequence: item.lastReplySequence,
    };
  }
  return {
    kind: isInboxItem(item, "InboxMention") ? "mention" : "reaction",
    channelId: item.channelId,
    messageId: item.messageId,
  };
}

/** What a mention item's badge says: how the message mentions the person. */
export const mentionBadgeWords: Readonly<Record<InboxMentionEntry["mentionKind"], string>> = {
  direct: "@you",
  channel: "@channel",
  here: "@here",
};

/** A mention's message on its card: who wrote it, and what it says. */
export function mentionLine(item: InboxMentionEntry, viewerId: string) {
  return {
    writer: writerOf(item.author, item.slackAuthor, viewerId),
    ...messageLine(
      { parentExcerpt: item.excerpt, parentExcerptCut: item.excerptCut },
      item.fileCount,
    ),
  };
}

/** The person's own message a reaction item is about, on its card. */
export function reactedMessageLine(item: InboxReactionEntry) {
  return messageLine(
    { parentExcerpt: item.messageExcerpt, parentExcerptCut: item.messageExcerptCut },
    item.messageFileCount,
  );
}

/** "1 other", "3 others". */
const othersWords = (count: number) => (count === 1 ? "1 other" : `${count} others`);

/**
 * Who reacted, in a few words: "Grace reacted", "Grace and Alan reacted",
 * "Grace and 2 others reacted", the newest named first; "Someone reacted"
 * when nobody is named (their accounts are gone).
 */
export function reactorsLine(item: InboxReactionEntry): string {
  const [first, second] = item.reactors;
  if (first === undefined) {
    return "Someone reacted";
  }
  const total = Math.max(item.totalReactorCount, item.reactors.length);
  if (total === 1) {
    return `${first.name} reacted`;
  }
  if (total === 2 && second !== undefined) {
    return `${first.name} and ${second.name} reacted`;
  }
  return `${first.name} and ${othersWords(total - 1)} reacted`;
}

/** What the Inbox says when a filter lists nothing yet, with Unreads off. */
const emptyFilterWords: Readonly<Record<InboxFilter, { title: string; line: string }>> = {
  all: {
    title: "You're all caught up",
    line: "Mentions, replies in threads you follow, and reactions to your messages show up here.",
  },
  mentions: { title: "No mentions yet", line: "When someone mentions you, it shows up here." },
  threads: { title: "No thread replies yet", line: "Replies in threads you follow show up here." },
  reactions: {
    title: "No reactions yet",
    line: "When someone reacts to your messages, it shows up here.",
  },
};

/**
 * What the Inbox says when it lists nothing: with Unreads on, everything
 * is read; otherwise there is nothing of that kind yet.
 */
export function emptyInboxWords(filter: InboxFilter, unreadsOnly: boolean) {
  if (unreadsOnly) {
    return { title: "You're all caught up", line: "Nothing unread right now." };
  }
  return emptyFilterWords[filter];
}
