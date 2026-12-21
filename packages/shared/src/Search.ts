import { Effect, Schema } from "effect";
import { ChannelId, ChannelVisibility } from "./Channels.ts";
import { docKindsQueryName } from "./docRules.ts";
import { DocId, DocKind, DocRole } from "./Docs.ts";
import { FileId, FileKind } from "./MessageFiles.ts";
import { MessageAuthor, MessageId, SlackAuthor } from "./Messages.ts";
import {
  searchFileTypes,
  searchMaxAuthorUserIdLength,
  searchMaxLimit,
  searchMaxQueryLength,
  searchSorts,
  searchTabs,
} from "./searchQuery.ts";
import { placeFields } from "./Threads.ts";
import { WorkspaceRole, workspacePath } from "./Workspaces.ts";

/**
 * Workspace search: messages, docs, files, channels and people, only of
 * what the person may read now (`searchQuery.ts` holds the tabs, limits,
 * operators and highlighting, without Effect).
 *
 * Messages and files come only from channels and conversations the
 * person may read (a guest only from those they are in), never deleted,
 * never a history line, never past what the channel keeps ("Keep
 * messages"), even before the sweep took them. Channels are named
 * channels a non-guest may see (public ones and the private ones they
 * are in), and for a guest only those they are in. People are the active
 * members; a guest finds only themselves and the people who share a
 * channel or conversation with them. No email is answered.
 *
 * Docs are only those the person has now: their own, those shared with
 * them, and those shared with a channel they are in (a workspace admin
 * never finds someone else's Private doc). Their title and their readable
 * copy are searched, which lags the doc's editing copy by a few seconds.
 */

const Sequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** A tab of the results (`searchTabs`). */
export const SearchTab = Schema.Literals(searchTabs);

export type SearchTab = typeof SearchTab.Type;

/** How messages and files are ordered (`searchSorts`). */
export const SearchSort = Schema.Literals(searchSorts);

export type SearchSort = typeof SearchSort.Type;

/** The kinds of file the Files tab keeps (`searchFileTypes`). */
export const SearchFileType = Schema.Literals(searchFileTypes);

export type SearchFileType = typeof SearchFileType.Type;

/**
 * Where a page of results continues: its last hit's sort key exactly as
 * the server answered it (a message's or file's time to the microsecond,
 * or a channel's or person's name), its id, and for `relevant` its rank.
 * Hand back the `nextCursor` of the page before, unchanged, with the same
 * search.
 */
export const SearchCursor = Schema.Struct({
  key: Schema.String,
  id: Schema.String,
  rank: Schema.NullOr(Schema.String),
});

export type SearchCursor = typeof SearchCursor.Type;

/**
 * What `GET …/search` is asked ({@link workspaceSearchPath}), each field
 * checked as the server checks it; the desktop's main process decodes the
 * window's options with it before asking anything.
 */
export const WorkspaceSearchOptions = Schema.Struct({
  /** Free text only: the window resolves `in:` and `from:` to ids first. */
  q: Schema.optional(Schema.String.check(Schema.isMaxLength(searchMaxQueryLength))),
  tab: Schema.optional(SearchTab),
  channelId: Schema.optional(ChannelId),
  authorUserId: Schema.optional(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(searchMaxAuthorUserIdLength)),
  ),
  hasFile: Schema.optional(Schema.Boolean),
  hasLink: Schema.optional(Schema.Boolean),
  /** `is:pinned`: only pinned messages (the Messages tab). */
  pinned: Schema.optional(Schema.Boolean),
  fileType: Schema.optional(SearchFileType),
  sort: Schema.optional(SearchSort),
  limit: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(searchMaxLimit)),
  ),
  cursor: Schema.optional(SearchCursor),
  /**
   * The doc kinds the client can open; left out, the Docs tab finds prose
   * docs only, as for an older client (`docKindsQueryName`).
   */
  kinds: Schema.optional(Schema.Array(DocKind).check(Schema.isMinLength(1))),
});

export type WorkspaceSearchOptions = typeof WorkspaceSearchOptions.Type;

/**
 * `GET` a page of results ({@link SearchResults}). `q` is free text, at
 * most `searchMaxQueryLength` long; `tab` is `messages` by default;
 * `channelId` (`in:`), `authorUserId` (`from:`), `hasFile=1`, `hasLink=1`,
 * `pinned=1` (`is:pinned`, messages only) and `fileType` narrow messages and files (`in:` and `from:` also docs:
 * shared with that channel, or owned by that person); `sort` is `newest` by
 * default; `limit` is 1 to `searchMaxLimit` (`searchPageSize` by
 * default); `afterKey`, `afterId` and (`relevant` only) `afterRank` are
 * the `nextCursor` of the page before; `kinds` the doc kinds the client
 * can open (prose docs only without it). Anything else in the query, or a
 * name twice, is a 400.
 */
export const workspaceSearchPath = (workspaceId: string, options: WorkspaceSearchOptions = {}) => {
  const query = new URLSearchParams();
  if (options.q !== undefined && options.q !== "") {
    query.set("q", options.q);
  }
  if (options.tab !== undefined && options.tab !== "messages") {
    query.set("tab", options.tab);
  }
  if (options.channelId !== undefined) {
    query.set("channelId", options.channelId);
  }
  if (options.authorUserId !== undefined) {
    query.set("authorUserId", options.authorUserId);
  }
  if (options.hasFile === true) {
    query.set("hasFile", "1");
  }
  if (options.hasLink === true) {
    query.set("hasLink", "1");
  }
  if (options.pinned === true) {
    query.set("pinned", "1");
  }
  if (options.fileType !== undefined && options.fileType !== "all") {
    query.set("fileType", options.fileType);
  }
  if (options.sort !== undefined && options.sort !== "newest") {
    query.set("sort", options.sort);
  }
  if (options.limit !== undefined) {
    query.set("limit", String(options.limit));
  }
  if (options.cursor !== undefined) {
    query.set("afterKey", options.cursor.key);
    query.set("afterId", options.cursor.id);
    if (options.cursor.rank !== null) {
      query.set("afterRank", options.cursor.rank);
    }
  }
  if (options.kinds !== undefined) {
    query.set(docKindsQueryName, options.kinds.join(","));
  }
  const text = query.toString();
  const path = `${workspacePath(workspaceId)}/search`;
  return text === "" ? path : `${path}?${text}`;
};

/**
 * A message that matches. `parentMessageId` is its thread's parent for a
 * reply, else `null`. `author`/`slackAuthor` follow `Message`'s rule.
 * `excerpt` is the part of its text around the first match
 * (`searchExcerptOf`): `excerptCutBefore` and `excerptCut` say whether
 * text was left out before and after it. `hasLink` says whether its text
 * holds a link. `isPinned` says whether it is pinned in its channel;
 * missing from a server before pins, which reads as not.
 */
export const SearchMessageHit = Schema.TaggedStruct("SearchMessageHit", {
  messageId: MessageId,
  sequence: Sequence,
  parentMessageId: Schema.NullOr(MessageId),
  ...placeFields,
  author: Schema.NullOr(MessageAuthor),
  slackAuthor: Schema.NullOr(SlackAuthor),
  excerpt: Schema.String,
  excerptCutBefore: Schema.Boolean,
  excerptCut: Schema.Boolean,
  createdAt: Schema.DateTimeUtcFromString,
  replyCount: Count,
  fileCount: Count,
  hasLink: Schema.Boolean,
  isPinned: Schema.optionalKey(Schema.Boolean),
});

export type SearchMessageHit = typeof SearchMessageHit.Type;

/**
 * A file sent with a message, whose name matches. `kind` and `media` are
 * as `MessageFile` has them (`media` the media kind, or `null`);
 * `fileType` is its kind as the Files tab groups them; `hasPreview` says
 * whether `filePreviewPath` has a picture of it. The rest is its message's.
 */
export const SearchFileHit = Schema.TaggedStruct("SearchFileHit", {
  fileId: FileId,
  messageId: MessageId,
  sequence: Sequence,
  parentMessageId: Schema.NullOr(MessageId),
  ...placeFields,
  name: Schema.String,
  kind: Schema.NullOr(FileKind),
  media: Schema.NullOr(Schema.String),
  fileType: SearchFileType,
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  hasPreview: Schema.Boolean,
  author: Schema.NullOr(MessageAuthor),
  slackAuthor: Schema.NullOr(SlackAuthor),
  createdAt: Schema.DateTimeUtcFromString,
});

export type SearchFileHit = typeof SearchFileHit.Type;

/**
 * A named channel whose name matches, with whether the person is in it
 * and how many people can reach it (`Channel.memberCount`'s count: a
 * guest whose end date passed is not counted).
 */
export const SearchChannelHit = Schema.TaggedStruct("SearchChannelHit", {
  channelId: ChannelId,
  name: Schema.String,
  visibility: ChannelVisibility,
  isGeneral: Schema.Boolean,
  isMember: Schema.Boolean,
  memberCount: Count,
  createdAt: Schema.DateTimeUtcFromString,
});

export type SearchChannelHit = typeof SearchChannelHit.Type;

/** An active member whose name matches. `isSelf` marks the person searching. */
export const SearchPersonHit = Schema.TaggedStruct("SearchPersonHit", {
  userId: Schema.String,
  name: Schema.String,
  image: Schema.NullOr(Schema.String),
  role: WorkspaceRole,
  isSelf: Schema.Boolean,
});

export type SearchPersonHit = typeof SearchPersonHit.Type;

/**
 * A doc the person has whose title or text matches. `role` is theirs on
 * it (`edit` for its owner). `sharedChannelNames` are the channels on its
 * access list they may know of (every one for its owner, else only those
 * they are in), by name. `excerpt` is the part of its best matching block
 * around the first match (`searchExcerptOf`), or the start of its first
 * block when only the title or a filter matched. `editedAt` is when its
 * text last changed, which `newest` orders by.
 */
export const SearchDocHit = Schema.TaggedStruct("SearchDocHit", {
  docId: DocId,
  /** As `Doc.kind`; missing from a server from before kinds, which reads as `doc`. */
  docKind: DocKind.pipe(Schema.withDecodingDefaultKey(Effect.succeed("doc" as const))),
  /** As `Doc.spaceId`. */
  spaceId: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  title: Schema.String,
  ownerId: Schema.String,
  ownerName: Schema.String,
  isOwner: Schema.Boolean,
  isShared: Schema.Boolean,
  role: DocRole,
  sharedChannelNames: Schema.Array(Schema.String),
  excerpt: Schema.String,
  excerptCutBefore: Schema.Boolean,
  excerptCut: Schema.Boolean,
  editedAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
});

export type SearchDocHit = typeof SearchDocHit.Type;

/** One hit, of the tab asked. */
export const SearchHit = Schema.Union([
  SearchMessageHit,
  SearchDocHit,
  SearchFileHit,
  SearchChannelHit,
  SearchPersonHit,
]);

export type SearchHit = typeof SearchHit.Type;

/**
 * A page of results of one tab, in the order asked. `nextCursor` is where
 * the next page starts, `null` on the last.
 */
export const SearchResults = Schema.TaggedStruct("SearchResults", {
  tab: SearchTab,
  hits: Schema.Array(SearchHit),
  nextCursor: Schema.NullOr(SearchCursor),
});

export type SearchResults = typeof SearchResults.Type;
