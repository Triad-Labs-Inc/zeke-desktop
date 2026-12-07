import { mediaFamilies, type FileKind, type MediaKind } from "@zeke/shared/messageFileRules";
import type { SearchFileType, SearchTab, SearchTextParts } from "@zeke/shared/searchQuery";
import { searchExcerptOf } from "@zeke/shared/searchQuery";
import { writtenSlackNamesOf } from "@zeke/shared/mentionClaims";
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

/** One hit, of the tab asked. */
export type SearchHitDetails =
  SearchMessageHitDetails | SearchFileHitDetails | SearchChannelHitDetails | SearchPersonHitDetails;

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
}

export interface FileHitRow extends MessagePartRow, CursorRow {
  readonly file_id: string;
  readonly name: string;
  readonly file_kind: FileKind | null;
  readonly media_kind: string | null;
  readonly size: string | number;
  readonly has_preview: boolean;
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
