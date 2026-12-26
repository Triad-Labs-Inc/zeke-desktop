import type { InboxFilter } from "@zeke/shared/inboxFilters";
import type { InboxItemReadRequest, InboxItemTarget } from "../../inboxIpc.ts";
import { messageLine, writerOf } from "./followedThreads.ts";
import { docTitleOf } from "./docsSidebar.ts";
import type { InboxEntry } from "./useInbox.ts";

/**
 * What the Inbox says about its items, as pure functions: where each
 * takes the person, how it is marked read, and its words.
 */

export type InboxMentionEntry = Extract<InboxEntry, { readonly _tag: "InboxMention" }>;
export type InboxThreadEntry = Extract<InboxEntry, { readonly _tag: "InboxThread" }>;
export type InboxReactionEntry = Extract<InboxEntry, { readonly _tag: "InboxReaction" }>;
export type InboxDocCommentEntry = Extract<InboxEntry, { readonly _tag: "InboxDocComment" }>;
export type InboxDocPublicLinkEntry = Extract<InboxEntry, { readonly _tag: "InboxDocPublicLink" }>;
export type InboxSavedReminderEntry = Extract<InboxEntry, { readonly _tag: "InboxSavedReminder" }>;
/** An item about a doc: it opens in Docs. */
export type InboxDocEntry = InboxDocCommentEntry | InboxDocPublicLinkEntry;
/** An item about a message: it opens beside the list, in its channel. */
export type InboxMessageEntry = Exclude<InboxEntry, InboxDocEntry>;

/** Whether `item` is about a doc, which opens in Docs, not beside the list. */
export const isInboxDocItem = (item: InboxEntry): item is InboxDocEntry =>
  item["_tag"] === "InboxDocComment" || item["_tag"] === "InboxDocPublicLink";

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
 * for a thread). A saved reminder opens its message's thread: the message
 * can be too old for the main list to page back to. A doc card has no
 * thread, so it opens in the main list.
 */
export interface InboxChoice {
  readonly itemKey: string;
  readonly target: InboxItemTarget;
  readonly messageId: string;
}

/** Where `item` takes the person (see {@link InboxChoice}). */
export function inboxChoiceOf(item: InboxMessageEntry): InboxChoice {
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
  if (isInboxItem(item, "InboxSavedReminder")) {
    const ownThread = item.parentMessageId === null && item.docShared === null;
    return {
      itemKey: item.itemKey,
      target: {
        channelId: item.channelId,
        parentMessageId: ownThread ? item.messageId : item.parentMessageId,
        messageId: ownThread ? null : item.messageId,
      },
      messageId: item.parentMessageId ?? item.messageId,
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

/**
 * How `item` is marked read: its kind, its channel and message, and for a
 * thread its last reply, for a saved reminder when it fired; a doc comment
 * by its doc and comment; a doc public link by its doc.
 */
export function markReadRequestOf(item: InboxEntry): InboxItemReadRequest {
  if (isInboxItem(item, "InboxDocComment")) {
    return { kind: "doc_comment", docId: item.docId, commentId: item.commentId };
  }
  if (isInboxItem(item, "InboxDocPublicLink")) {
    return { kind: "doc_public_link", docId: item.docId };
  }
  if (isInboxItem(item, "InboxThread")) {
    return {
      kind: "thread",
      channelId: item.channelId,
      messageId: item.parentMessageId,
      lastReplySequence: item.lastReplySequence,
    };
  }
  if (isInboxItem(item, "InboxSavedReminder")) {
    return {
      kind: "saved_reminder",
      channelId: item.channelId,
      messageId: item.messageId,
      remindedAt: item.activityAt,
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

/** A mention's or a saved reminder's message on its card: who wrote it, and what it says. */
export function writtenLine(item: InboxMentionEntry | InboxSavedReminderEntry, viewerId: string) {
  const writer = writerOf(item.author, item.slackAuthor, viewerId);
  // A doc card has no text of its own.
  if (isInboxItem(item, "InboxSavedReminder") && item.docShared !== null) {
    return { writer, text: `Shared ${docTitleOf(item.docShared.title)}`, quiet: false };
  }
  return {
    writer,
    ...messageLine(
      { parentExcerpt: item.excerpt, parentExcerptCut: item.excerptCut },
      item.fileCount,
    ),
  };
}

/** What a doc comment item's tag says: why it is in the Inbox. */
export const docCommentTagWords: Readonly<Record<InboxDocCommentEntry["reason"], string>> = {
  mention: "Mention",
  comment: "Comment",
  reply: "Reply",
};

/** A doc comment's newest comment or reply on its card: who wrote it, and the start of it. */
export function docCommentLine(item: InboxDocCommentEntry, viewerId: string) {
  return {
    writer: writerOf(item.author, null, viewerId),
    text: item.excerptCut ? `${item.excerpt}…` : item.excerpt,
  };
}

/** A doc public link item on its card: who turned the link on. */
export function docPublicLinkLine(item: InboxDocPublicLinkEntry, viewerId: string) {
  return { writer: writerOf(item.enabledBy, null, viewerId), text: "turned on a public link" };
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
    line: "Mentions, replies in threads you follow, reactions to your messages, comments on your docs, and reminders you set show up here.",
  },
  mentions: {
    title: "No mentions yet",
    line: "When someone mentions you in a message or a doc comment, it shows up here.",
  },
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
