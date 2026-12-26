import type { DocCommentInboxReason } from "@zeke/shared/inboxFilters";
import { Schema } from "effect";
import type { MessageAuthorDetails, SlackAuthorDetails } from "./messageRowParts.ts";
import { decodeDocCard, type SavedDocCardDetails } from "./savedItems.ts";
import {
  type MessageRow,
  messageShownOf,
  type PlaceDetails,
  placeOf,
  type PlaceRow,
  present,
  type ThreadPreviewDetails,
  threadPreviewOf,
} from "./threadRowParts.ts";

/**
 * The rows of the Inbox's statement (`inbox.ts`) as the driver answers
 * them, and the items they make. Each kind's own columns are `null` on
 * the other kinds' rows; on its own, `null` is a defect.
 */

/** Where an item is, as `FollowedThreadDetails` has it. */
export type InboxPlaceDetails = PlaceDetails;

interface ItemBase extends PlaceDetails {
  readonly itemKey: string;
  readonly activityAt: Date;
  readonly isUnread: boolean;
}

/** A message that mentions the person. */
export interface InboxMentionDetails extends ItemBase {
  readonly kind: "mention";
  readonly messageId: string;
  readonly sequence: number;
  readonly parentMessageId: string | null;
  readonly mentionKind: "direct" | "channel" | "here";
  readonly author: MessageAuthorDetails | null;
  readonly slackAuthor: SlackAuthorDetails | null;
  readonly excerpt: string;
  readonly excerptCut: boolean;
  readonly createdAt: Date;
  readonly fileCount: number;
}

/** A followed thread with a reply by someone else, as the Threads view shows it. */
export interface InboxThreadDetails extends ItemBase, ThreadPreviewDetails {
  readonly kind: "thread";
}

/** Other people's reactions to one of the person's own messages. */
export interface InboxReactionDetails extends ItemBase {
  readonly kind: "reaction";
  readonly messageId: string;
  readonly messageSequence: number;
  readonly parentMessageId: string | null;
  readonly messageExcerpt: string;
  readonly messageExcerptCut: boolean;
  readonly messageFileCount: number;
  readonly emojis: ReadonlyArray<{ readonly emoji: string; readonly count: number }>;
  readonly reactors: ReadonlyArray<{ readonly userId: string; readonly name: string }>;
  readonly totalReactorCount: number;
  readonly lastReactedAt: Date;
}

/** A doc comment that concerns the person, by its newest such comment or reply. */
export interface InboxDocCommentDetails {
  readonly kind: "doc_comment";
  readonly itemKey: string;
  readonly activityAt: Date;
  readonly isUnread: boolean;
  readonly docId: string;
  readonly docTitle: string;
  readonly commentId: string;
  readonly reason: DocCommentInboxReason;
  readonly author: MessageAuthorDetails;
  readonly quote: string;
  readonly excerpt: string;
  readonly excerptCut: boolean;
  readonly replyCount: number;
}

/** Someone else turned on the public link of a doc the person owns. */
export interface InboxDocPublicLinkDetails {
  readonly kind: "doc_public_link";
  readonly itemKey: string;
  /** When the link was turned on. */
  readonly activityAt: Date;
  readonly isUnread: boolean;
  readonly docId: string;
  readonly docTitle: string;
  readonly enabledBy: MessageAuthorDetails;
}

/** A message the person saved whose reminder has fired. */
export interface InboxSavedReminderDetails extends ItemBase {
  readonly kind: "saved_reminder";
  readonly savedItemId: string;
  readonly messageId: string;
  readonly sequence: number;
  readonly parentMessageId: string | null;
  readonly author: MessageAuthorDetails | null;
  readonly slackAuthor: SlackAuthorDetails | null;
  readonly excerpt: string;
  readonly excerptCut: boolean;
  readonly createdAt: Date;
  readonly fileCount: number;
  /** A doc card's event, whose message has no text; `null` for any other message. */
  readonly docShared: SavedDocCardDetails | null;
}

/** One item of the Inbox. */
export type InboxItemDetails =
  | InboxMentionDetails
  | InboxThreadDetails
  | InboxReactionDetails
  | InboxDocCommentDetails
  | InboxDocPublicLinkDetails
  | InboxSavedReminderDetails;

/** The single row answered when the page is empty: the unread count alone. */
interface CountRow {
  readonly unread_count: string | number;
  readonly kind: null;
}

/** One item row of the statement. */
interface ItemRow extends PlaceRow, MessageRow {
  readonly unread_count: string | number;
  readonly kind: InboxItemDetails["kind"];
  readonly message_id: string;
  readonly is_unread: boolean;
  readonly last_seen_sequence: string | number;
  readonly item_key: string;
  readonly activity_at: string;
  readonly parent_message_id: string | null;
  /** A mention's. */
  readonly mention_kind: "direct" | "channel" | "here" | null;
  /** A thread's (`threadColumns`). */
  readonly reply_count: number;
  readonly last_reply_at: string | null;
  readonly last_reply_sequence: string | number | null;
  readonly recent_repliers: unknown;
  readonly latest_id: string | null;
  readonly latest_sequence: string | number | null;
  readonly latest_author_user_id: string | null;
  readonly latest_author_name: string | null;
  readonly latest_author_image: string | null;
  readonly latest_slack_author: unknown;
  readonly latest_excerpt: string | null;
  readonly latest_excerpt_cut: boolean | null;
  readonly latest_slack_mention_people: unknown;
  readonly latest_created_at: string | null;
  readonly latest_file_count: number | null;
  /** A reaction item's. */
  readonly emojis: unknown;
  readonly reactors: unknown;
  readonly total_reactors: string | number | null;
  /** A doc comment item's (`docCommentItemJoin`). */
  readonly doc_id: string | null;
  readonly doc_title: string | null;
  readonly doc_quote: string | null;
  readonly doc_reply_count: string | number | null;
  readonly doc_author_id: string | null;
  readonly doc_author_name: string | null;
  readonly doc_author_image: string | null;
  readonly doc_excerpt: string | null;
  readonly doc_excerpt_cut: boolean | null;
  readonly doc_reason: DocCommentInboxReason | null;
  /** A doc public link item's (`docPublicLinkItemJoin`). */
  readonly link_doc_id: string | null;
  readonly link_doc_title: string | null;
  readonly link_by_id: string | null;
  readonly link_by_name: string | null;
  readonly link_by_image: string | null;
  /** A saved reminder item's (`savedReminderItemJoin`). */
  readonly saved_item_id: string | null;
  readonly saved_doc_card: unknown;
}

export type InboxRow = CountRow | ItemRow;

export const isItemRow = (row: InboxRow): row is ItemRow => row.kind !== null;

const decodeEmojis = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ emoji: Schema.String, count: Schema.Number })),
);

const decodeReactors = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ userId: Schema.String, name: Schema.String })),
);

/** A doc comment item's row as its item. */
const toDocCommentItem = (row: ItemRow): InboxDocCommentDetails => ({
  kind: "doc_comment",
  itemKey: row.item_key,
  activityAt: new Date(row.activity_at),
  isUnread: row.is_unread,
  docId: present(row.doc_id, "doc_id"),
  docTitle: present(row.doc_title, "doc_title"),
  commentId: row.message_id,
  reason: present(row.doc_reason, "doc_reason"),
  author: {
    userId: present(row.doc_author_id, "doc_author_id"),
    name: present(row.doc_author_name, "doc_author_name"),
    image: row.doc_author_image,
  },
  quote: present(row.doc_quote, "doc_quote"),
  excerpt: present(row.doc_excerpt, "doc_excerpt"),
  excerptCut: present(row.doc_excerpt_cut, "doc_excerpt_cut"),
  replyCount: Number(present(row.doc_reply_count, "doc_reply_count")),
});

/** A doc public link item's row as its item. */
const toDocPublicLinkItem = (row: ItemRow): InboxDocPublicLinkDetails => ({
  kind: "doc_public_link",
  itemKey: row.item_key,
  activityAt: new Date(row.activity_at),
  isUnread: row.is_unread,
  docId: present(row.link_doc_id, "link_doc_id"),
  docTitle: present(row.link_doc_title, "link_doc_title"),
  enabledBy: {
    userId: present(row.link_by_id, "link_by_id"),
    name: present(row.link_by_name, "link_by_name"),
    image: row.link_by_image,
  },
});

/** A row of {@link isItemRow} as its item. */
export const toInboxItem = (row: ItemRow): InboxItemDetails => {
  if (row.kind === "doc_comment") {
    return toDocCommentItem(row);
  }
  if (row.kind === "doc_public_link") {
    return toDocPublicLinkItem(row);
  }
  const base: ItemBase = {
    itemKey: row.item_key,
    activityAt: new Date(row.activity_at),
    isUnread: row.is_unread,
    ...placeOf(row),
  };
  if (row.kind === "thread") {
    return {
      ...base,
      kind: "thread",
      ...threadPreviewOf(
        {
          ...row,
          last_reply_at: present(row.last_reply_at, "last_reply_at"),
          last_reply_sequence: present(row.last_reply_sequence, "last_reply_sequence"),
          recent_repliers: present(row.recent_repliers, "recent_repliers"),
        },
        row.message_id,
      ),
    };
  }
  const message = messageShownOf(row);
  if (row.kind === "mention") {
    return {
      ...base,
      kind: "mention",
      messageId: row.message_id,
      parentMessageId: row.parent_message_id,
      mentionKind: present(row.mention_kind, "mention_kind"),
      ...message,
    };
  }
  if (row.kind === "saved_reminder") {
    return {
      ...base,
      kind: "saved_reminder",
      savedItemId: present(row.saved_item_id, "saved_item_id"),
      messageId: row.message_id,
      parentMessageId: row.parent_message_id,
      ...message,
      docShared: row.saved_doc_card === null ? null : decodeDocCard(row.saved_doc_card),
    };
  }
  return {
    ...base,
    kind: "reaction",
    messageId: row.message_id,
    messageSequence: message.sequence,
    parentMessageId: row.parent_message_id,
    messageExcerpt: message.excerpt,
    messageExcerptCut: message.excerptCut,
    messageFileCount: message.fileCount,
    emojis: decodeEmojis(present(row.emojis, "emojis")),
    reactors: decodeReactors(present(row.reactors, "reactors")),
    totalReactorCount: Number(present(row.total_reactors, "total_reactors")),
    lastReactedAt: base.activityAt,
  };
};
