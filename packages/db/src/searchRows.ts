import type { DocAccessRole, DocKind } from "@zeke/shared/docRules";
import { mediaFamilies, type FileKind, type MediaKind } from "@zeke/shared/messageFileRules";
import type { SearchFileType, SearchTab, SearchTextParts } from "@zeke/shared/searchQuery";
import { searchExcerptOf } from "@zeke/shared/searchQuery";
import { writtenSlackNamesOf } from "@zeke/shared/mentionClaims";
import { Schema } from "effect";
import { roleFor } from "./docReads.ts";
import {
  type MessageAuthorDetails,
  type SlackAuthorDetails,
  slackNamesOfRow,
} from "./messageRowParts.ts";
import type { WorkspaceRole } from "./schema.ts";
import {
  messageAuthorOf,
  type MessageAuthorRow,
  type PlaceDetails,
  placeOf,
  type PlaceRow,
} from "./threadRowParts.ts";

/**
 * The rows of workspace search's statements (`search.ts`) as the driver
 * answers them, and the hits they make.
 */

/**
 * Where a page of results continues: its last hit's sort key as Postgres
 * answered it (a time to the microsecond, or a name), its id, and for
 * `relevant` its rank as Postgres wrote it (`real::text`, which reads
 * back to the same value).
 */
export interface SearchCursorDetails {
  readonly key: string;
  readonly id: string;
  readonly rank: string | null;
}

/** A message that matches. */
export interface SearchMessageHitDetails extends PlaceDetails {
  readonly kind: "message";
  readonly messageId: string;
  readonly sequence: number;
  readonly parentMessageId: string | null;
  readonly author: MessageAuthorDetails | null;
  readonly slackAuthor: SlackAuthorDetails | null;
  readonly excerpt: string;
  readonly excerptCutBefore: boolean;
  readonly excerptCut: boolean;
  readonly createdAt: Date;
  readonly replyCount: number;
  readonly fileCount: number;
  readonly hasLink: boolean;
  /** Whether it is pinned in its channel. */
  readonly isPinned: boolean;
}

/** A file whose name matches, with its message. */
export interface SearchFileHitDetails extends PlaceDetails {
  readonly kind: "file";
  readonly fileId: string;
  readonly messageId: string;
  readonly sequence: number;
  readonly parentMessageId: string | null;
  readonly name: string;
  readonly fileKind: FileKind | null;
  readonly media: string | null;
  readonly fileType: Exclude<SearchFileType, "all">;
  readonly size: number;
  readonly hasPreview: boolean;
  readonly author: MessageAuthorDetails | null;
  readonly slackAuthor: SlackAuthorDetails | null;
  readonly createdAt: Date;
}

/** A named channel whose name matches. */
export interface SearchChannelHitDetails {
  readonly kind: "channel";
  readonly channelId: string;
  readonly name: string;
  readonly visibility: "public" | "private";
  readonly isGeneral: boolean;
  readonly isMember: boolean;
  readonly memberCount: number;
  readonly createdAt: Date;
}

/** An active member whose name matches. */
export interface SearchPersonHitDetails {
  readonly kind: "person";
  readonly userId: string;
  readonly name: string;
  readonly image: string | null;
  readonly role: WorkspaceRole;
  readonly isSelf: boolean;
}

/** A doc the person has whose title or text matches. */
export interface SearchDocHitDetails {
  readonly kind: "doc";
  readonly docId: string;
  readonly docKind: DocKind;
  readonly spaceId: string | null;
  readonly title: string;
  readonly ownerId: string;
  readonly ownerName: string;
  readonly isOwner: boolean;
  readonly isShared: boolean;
  /** Their role on it: `edit` for its owner. */
  readonly role: DocAccessRole;
  /** The channels on its access list they may know of, by name. */
  readonly sharedChannelNames: ReadonlyArray<string>;
  readonly excerpt: string;
  readonly excerptCutBefore: boolean;
  readonly excerptCut: boolean;
  readonly editedAt: Date;
  readonly updatedAt: Date;
}

/** One hit, of the tab asked. */
export type SearchHitDetails =
  | SearchMessageHitDetails
  | SearchDocHitDetails
  | SearchFileHitDetails
  | SearchChannelHitDetails
  | SearchPersonHitDetails;

/** A page of results of one tab. */
export interface SearchResultsDetails {
  readonly tab: SearchTab;
  readonly hits: ReadonlyArray<SearchHitDetails>;
  /** Where the next page starts; `null` on the last. */
  readonly nextCursor: SearchCursorDetails | null;
}

/** What every row answers for its cursor. */
export interface CursorRow {
  readonly cursor_key: string;
  readonly cursor_id: string;
  readonly cursor_rank: string | null;
}

/** The columns of a message, as the message and file statements answer them. */
interface MessagePartRow extends PlaceRow, MessageAuthorRow {
  readonly message_id: string;
  readonly parent_message_id: string | null;
}

export interface MessageHitRow extends MessagePartRow, CursorRow {
  readonly text: string;
  readonly slack_mention_people: unknown;
  readonly reply_count: number;
  readonly file_count: number;
  readonly has_link: boolean;
  readonly is_pinned: boolean;
}

export interface FileHitRow extends MessagePartRow, CursorRow {
  readonly file_id: string;
  readonly name: string;
  readonly file_kind: FileKind | null;
  readonly media_kind: string | null;
  readonly size: string | number;
  readonly has_preview: boolean;
}

export interface DocHitRow extends CursorRow {
  readonly doc_id: string;
  readonly doc_kind: DocKind;
  readonly space_id: string | null;
  readonly title: string;
  readonly owner_id: string;
  readonly owner_name: string;
  readonly is_owner: boolean;
  readonly is_shared: boolean;
  /** The person's role in the doc's Space; `null` outside one or without a membership. */
  readonly space_member_role: DocAccessRole | null;
  /** The highest rank of the person's entries on the doc (`grantedRankOf`). */
  readonly granted_rank: number | null;
  /** A JSON array of names. */
  readonly shared_channel_names: unknown;
  /** The best matching block's text, or the first block's; `null` for a doc with no text. */
  readonly block_text: string | null;
  readonly edited_at: string;
  readonly updated_at: string;
}

export interface ChannelHitRow extends CursorRow {
  readonly channel_id: string;
  readonly name: string;
  readonly visibility: "public" | "private";
  readonly is_general: boolean;
  readonly is_member: boolean;
  readonly member_count: string | number;
  readonly created_at: string;
}

export interface PersonHitRow extends CursorRow {
  readonly user_id: string;
  readonly name: string;
  readonly image: string | null;
  readonly role: WorkspaceRole;
  readonly is_self: boolean;
}

const messagePartOf = (row: MessagePartRow) => ({
  ...placeOf(row),
  ...messageAuthorOf(row),
  messageId: row.message_id,
  parentMessageId: row.parent_message_id,
});

/**
 * A message hit from its row: the excerpt is the part of its text around
 * the first match, each person only in Slack it names written by name.
 */
export const toMessageHit = (
  row: MessageHitRow,
  parts: SearchTextParts,
): SearchMessageHitDetails => {
  const { excerpt, cutBefore, cutAfter } = searchExcerptOf(row.text, parts);
  return {
    kind: "message",
    ...messagePartOf(row),
    excerpt: writtenSlackNamesOf(excerpt, slackNamesOfRow(row.slack_mention_people)),
    excerptCutBefore: cutBefore,
    excerptCut: cutAfter,
    replyCount: row.reply_count,
    fileCount: row.file_count,
    hasLink: row.has_link,
    isPinned: row.is_pinned,
  };
};

const isKnownMedia = (media: string): media is MediaKind => Object.hasOwn(mediaFamilies, media);

/** The kind of file as the Files tab groups them. */
export const fileTypeOf = (
  fileKind: FileKind | null,
  media: string | null,
): Exclude<SearchFileType, "all"> => {
  if (fileKind !== null) {
    return "image";
  }
  return media !== null && isKnownMedia(media) ? mediaFamilies[media] : "other";
};

export const toFileHit = (row: FileHitRow): SearchFileHitDetails => ({
  kind: "file",
  ...messagePartOf(row),
  fileId: row.file_id,
  name: row.name,
  fileKind: row.file_kind,
  media: row.media_kind,
  fileType: fileTypeOf(row.file_kind, row.media_kind),
  size: Number(row.size),
  hasPreview: row.has_preview,
});

const decodeNames = Schema.decodeUnknownSync(Schema.Array(Schema.String));

/**
 * A doc hit from its row for `userId`: the excerpt is the part of its block
 * around the first match, the role is `roleFor`'s. `null` when they have no
 * role on it, which the statement's reach already rules out.
 */
export const toDocHit = (
  row: DocHitRow,
  userId: string,
  parts: SearchTextParts,
): SearchDocHitDetails => {
  const role = roleFor({
    userId,
    ownerId: row.owner_id,
    spaceId: row.space_id,
    spaceMemberRole: row.space_member_role,
    grantedRank: row.granted_rank,
  });
  if (role === null) {
    // The reach CTE only returns docs the member can open.
    throw new Error(`Doc search returned a doc the member cannot open: ${row.doc_id}`);
  }
  const { excerpt, cutBefore, cutAfter } = searchExcerptOf(row.block_text ?? "", parts);
  return {
    kind: "doc",
    docId: row.doc_id,
    docKind: row.doc_kind,
    spaceId: row.space_id,
    title: row.title,
    ownerId: row.owner_id,
    ownerName: row.owner_name,
    isOwner: row.is_owner,
    isShared: row.is_shared,
    role,
    sharedChannelNames: decodeNames(row.shared_channel_names),
    excerpt,
    excerptCutBefore: cutBefore,
    excerptCut: cutAfter,
    editedAt: new Date(row.edited_at),
    updatedAt: new Date(row.updated_at),
  };
};

export const toChannelHit = (row: ChannelHitRow): SearchChannelHitDetails => ({
  kind: "channel",
  channelId: row.channel_id,
  name: row.name,
  visibility: row.visibility,
  isGeneral: row.is_general,
  isMember: row.is_member,
  memberCount: Number(row.member_count),
  createdAt: new Date(row.created_at),
});

export const toPersonHit = (row: PersonHitRow): SearchPersonHitDetails => ({
  kind: "person",
  userId: row.user_id,
  name: row.name,
  image: row.image,
  role: row.role,
  isSelf: row.is_self,
});
