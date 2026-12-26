/** Where a message opens from a list: its thread, or its channel's list with no parent. */
export interface MessageTarget {
  readonly channelId: string;
  readonly parentMessageId: string | null;
  /** The message to bring into view; `null` for a thread's own first message. */
  readonly messageId: string | null;
}

/**
 * Where a saved message opens, from Saved and from its reminder in the
 * Inbox: a reply in its thread; a message of the main list as the first of
 * its own thread, since it can be too old for the main list to page back
 * to; and a doc's card, which can have no thread, in its channel's list.
 */
export function savedMessageTarget(message: {
  readonly channelId: string;
  readonly messageId: string;
  readonly parentMessageId: string | null;
  readonly docShared: object | null;
}): MessageTarget {
  const { channelId, messageId, parentMessageId, docShared } = message;
  return parentMessageId === null && docShared === null
    ? { channelId, parentMessageId: messageId, messageId: null }
    : { channelId, parentMessageId, messageId };
}
