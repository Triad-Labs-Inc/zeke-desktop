import {
  conversationPreviewOf,
  conversationPreviewSourceLength,
} from "@zeke/shared/conversationPreviews";
import type { Conversation, ConversationLastEntryPreview, MessagePage } from "./wire.ts";

/**
 * A conversation's last entry worked out on the phone from the messages just
 * read, as the server's list says it (`conversationRowsQuery` in `@zeke/db`),
 * so a new message does not load every list again:
 *
 * - `lastEntryAt` is the time of the newest entry, thread replies included;
 * - `lastEntryPreview` is the newest message of the main list, so a reply
 *   changes it only when it was also sent to the channel.
 */

export interface ConversationEntry {
  readonly lastEntryAt: string;
  /** Left out when only thread replies were read: the preview stays. */
  readonly lastEntryPreview?: ConversationLastEntryPreview;
}

/**
 * The last entry `page` says, or `null` when only the server's list can:
 * the page (by position) does not end with the newest entry, as when that
 * is deleted, or it holds a deleted message, a history line or a doc card,
 * which the list has rules of its own for.
 */
export const conversationEntryOf = (
  conversation: Conversation,
  page: MessagePage,
  viewerId: string,
): ConversationEntry | null => {
  const newest = page.messages.at(-1);
  if (
    newest === undefined ||
    newest.sequence !== page.latestSequence ||
    page.messages.some(
      ({ deletedAt, event, docShared }) =>
        (deletedAt ?? null) !== null || event !== null || docShared !== undefined,
    )
  ) {
    return null;
  }
  const shown = page.messages.filter(({ reply }) => reply === null || reply.alsoInChannel).at(-1);
  if (shown === undefined) {
    return { lastEntryAt: newest.createdAt };
  }
  return {
    lastEntryAt: newest.createdAt,
    lastEntryPreview: {
      ...conversationPreviewOf({
        // Cut by code points, as Postgres' `left()` cuts it for the list.
        text: Array.from(shown.text).slice(0, conversationPreviewSourceLength).join(""),
        deleted: false,
        fileCount: shown.files?.length ?? 0,
        nameOf: (mentioned) =>
          conversation.people.find(({ userId }) => userId === mentioned)?.name ??
          conversation.slackPeople?.find(({ id }) => id === mentioned)?.name,
      }),
      authorName: shown.author?.name ?? shown.slackAuthor?.name ?? null,
      isSelf: shown.author?.userId === viewerId,
    },
  };
};

/** Notes first, then by newest entry; an empty conversation after the others. */
const byEntry = (left: Conversation, right: Conversation) =>
  Number(right.isNotes) - Number(left.isNotes) ||
  Date.parse(right.lastEntryAt ?? "1970-01-01") - Date.parse(left.lastEntryAt ?? "1970-01-01") ||
  (left.id < right.id ? -1 : 1);

/** `conversations` in the order the server lists them. */
export const orderConversations = (
  conversations: ReadonlyArray<Conversation>,
): ReadonlyArray<Conversation> => [...conversations].sort(byEntry);

/** `conversations` with `conversation` in place of the one with its id, where the server lists it. */
export const placeConversation = (
  conversations: ReadonlyArray<Conversation>,
  conversation: Conversation,
): ReadonlyArray<Conversation> => {
  const others = conversations.filter(({ id }) => id !== conversation.id);
  const below = others.findIndex((other) => byEntry(conversation, other) < 0);
  const index = below === -1 ? others.length : below;
  return [...others.slice(0, index), conversation, ...others.slice(index)];
};
