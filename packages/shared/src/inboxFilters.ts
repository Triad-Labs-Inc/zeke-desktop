/**
 * The Inbox's filters and limits, without Effect, so the desktop window
 * can read them too. The Schemas are in `Inbox.ts`.
 */

/**
 * What the Inbox lists: everything, mentions of the person (in messages
 * and in doc comments), replies in the threads they follow, or reactions
 * to their own messages.
 */
export const inboxFilterValues = ["all", "mentions", "threads", "reactions"] as const;

export type InboxFilter = (typeof inboxFilterValues)[number];

/** Whether `text` is one of {@link inboxFilterValues}. */
export const isInboxFilter = (text: string): text is InboxFilter =>
  (inboxFilterValues as ReadonlyArray<string>).includes(text);

/** The words of the filters, as the Inbox's tabs show them. */
export const inboxFilterLabels: Readonly<Record<InboxFilter, string>> = {
  all: "All",
  mentions: "Mentions",
  threads: "Threads",
  reactions: "Reactions",
};

/** How many items one page holds when the request does not say. */
export const inboxPageSize = 30;

/** The most items one page may hold. */
export const inboxMaxLimit = 100;

/** How many of the people who reacted to a message a reaction item names, newest first. */
export const inboxReactorsNamed = 5;

/**
 * The kinds of item, as the first part of an item's key (`<kind>:<id>`,
 * the id a message's, a doc comment's for `doc_comment`, or a doc's for
 * `doc_public_link`): a key orders the items of one instant, and names an
 * item uniquely within the person's Inbox.
 */
export const inboxItemKinds = [
  "mention",
  "thread",
  "reaction",
  "doc_comment",
  "doc_public_link",
  "saved_reminder",
] as const;

export type InboxItemKind = (typeof inboxItemKinds)[number];

/** The kinds of item about a message, marked read by channel and message. */
export const inboxMessageItemKinds = ["mention", "thread", "reaction", "saved_reminder"] as const;

export type InboxMessageItemKind = (typeof inboxMessageItemKinds)[number];

/** The key of the item of `kind` about message (or doc comment, or doc) `id`. */
export const inboxItemKeyOf = (kind: InboxItemKind, id: string) => `${kind}:${id}`;

/**
 * Why a doc comment is in someone's Inbox, by its latest activity that
 * concerns them: they were `@mentioned`, someone commented on their doc,
 * or someone replied in a comment they own, wrote in, or are on the doc of.
 */
export const docCommentInboxReasons = ["mention", "comment", "reply"] as const;

export type DocCommentInboxReason = (typeof docCommentInboxReasons)[number];
