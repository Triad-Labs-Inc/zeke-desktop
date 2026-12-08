import { conversationCompanyOf, conversationTitleOf } from "@zeke/shared/conversationTitles";
import {
  type ConversationEntry,
  conversationParticipants,
  isConversation,
} from "./conversations.ts";
import { isUnreadRow, type RowUnread } from "./sidebarSections.ts";
import type { ChannelEntry } from "./useChannels.ts";

/**
 * What the DMs place's list shows, as pure functions: every direct message
 * the person can reach, those hidden from Home included, newest first, and
 * the line under each name.
 */

export interface DirectoryRow {
  readonly conversation: ConversationEntry;
  /** Hidden from Home: it shows here all the same, and opening it leaves Home as it is. */
  readonly hidden: boolean;
  readonly unread: RowUnread;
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
 * Where a conversation sorts: by its newest entry. One with no entry yet
 * was just started by the person (an empty one someone else started never
 * reaches the window), so it counts as the newest, but for the notes, which
 * are always there and go last while empty.
 */
const sortTimeOf = (conversation: ConversationEntry): number =>
  lastEntryMillis(conversation) ??
  (conversation.conversation.isNotes ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY);

/** Lowercased, for a search that ignores case. */
const folded = (text: string) => text.toLocaleLowerCase();

/** Whether `query` (already folded and trimmed) is in its names, company or preview. */
function matches(conversation: ConversationEntry, viewerId: string, query: string): boolean {
  const details = conversation.conversation;
  const words = [
    conversationTitleOf(details, viewerId),
    ...details.people.map((person) => person.name),
    ...(details.slackPeople ?? []).map((person) => person.name),
    conversationCompanyOf(details.slackPeople) ?? "",
    details.lastEntryPreview?.text ?? "",
  ];
  return words.some((word) => folded(word).includes(query));
}

/**
 * The rows of the DMs list: Home's conversations and those hidden from
 * it, newest first (ties keep Home's order, then the hidden ones'). With
 * `unreadsOnly`, only unread rows, and the one on screen so it does not
 * vanish once read. With a `query`, only rows whose names, company or
 * preview hold it, ignoring case.
 */
export function directoryRows(input: {
  readonly listed: ReadonlyArray<ChannelEntry>;
  readonly hidden: ReadonlyArray<ChannelEntry>;
  readonly viewerId: string;
  readonly selectedId: string | null;
  readonly unreadOf: (channelId: string) => RowUnread;
  readonly unreadsOnly: boolean;
  readonly query: string;
}): ReadonlyArray<DirectoryRow> {
  const query = folded(input.query.trim());
  const candidates = [
    ...input.listed.filter(isConversation).map((conversation) => ({ conversation, hidden: false })),
    ...input.hidden.filter(isConversation).map((conversation) => ({ conversation, hidden: true })),
  ];
  return candidates
    .map((candidate, index) => ({
      ...candidate,
      unread: input.unreadOf(candidate.conversation.id),
      index,
      at: sortTimeOf(candidate.conversation),
    }))
    .filter(
      (row) =>
        !input.unreadsOnly || isUnreadRow(row.unread) || row.conversation.id === input.selectedId,
    )
    .filter((row) => query === "" || matches(row.conversation, input.viewerId, query))
    .toSorted((left, right) => right.at - left.at || left.index - right.index)
    .map(({ conversation, hidden, unread }) => ({ conversation, hidden, unread }));
}

/**
 * The line under a row's name: its newest message, file or deletion, with
 * who wrote it in front ("You: " for the person, the author's first name
 * in a group, nobody in a one-to-one or the notes). `quiet` lines (a
 * file, a deleted message, an empty conversation) read grey. `null` when
 * there is nothing to say: entries older than the workspace keeps, say.
 */
export function previewLineOf(
  conversation: ConversationEntry,
  viewerId: string,
): { readonly prefix: string | null; readonly text: string; readonly quiet: boolean } | null {
  const details = conversation.conversation;
  const preview = details.lastEntryPreview;
  if (preview === undefined || preview === null) {
    return details.lastEntryAt === null
      ? { prefix: null, text: "No messages yet", quiet: true }
      : null;
  }
  const isGroup = conversationParticipants(conversation, viewerId).otherCount > 1;
  const firstName = preview.authorName?.trim().split(/\s+/)[0];
  const prefix = details.isNotes
    ? null
    : preview.isSelf
      ? "You: "
      : isGroup && firstName !== undefined && firstName !== ""
        ? `${firstName}: `
        : null;
  return { prefix, text: preview.text, quiet: preview.kind !== "message" };
}
