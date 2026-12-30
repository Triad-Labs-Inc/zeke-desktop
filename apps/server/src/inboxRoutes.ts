import {
  inboxCursorItemKey,
  type InboxItemDetails,
  type InboxAskedKinds,
  type InboxQuery,
  type WorkspaceMember,
} from "@zeke/db";
import {
  InboxItemRead,
  InboxMarkedAllRead,
  InboxPage,
  InvalidWorkspaceRequest,
  type MarkInboxDocCommentReadRequest,
  type MarkInboxDocPublicLinkReadRequest,
  MarkInboxItemReadRequest,
} from "@zeke/shared/Server";
import { type DocKind, docKindsQueryName, parseDocKinds } from "@zeke/shared/docRules";
import { inboxMaxLimit, inboxPageSize, isInboxFilter } from "@zeke/shared/inboxFilters";
import { DateTime, Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { wireConversationSlackPeople } from "./channelLists.ts";
import { Channels } from "./Channels.ts";
import { Docs } from "./Docs.ts";
import { Inbox } from "./Inbox.ts";
import {
  answerFailures,
  decodeJsonBody,
  privateResponse,
  requireJsonContentType,
} from "./jsonRoutes.ts";
import { onlyKnownNamesOnce, readListQuery } from "./listQueries.ts";
import { requestedDocKinds, signedInMember } from "./signedInRequests.ts";
import { tellInboxChanged, tellThreadRead } from "./tellOwnRooms.ts";
import { wirePersonOf, wireThreadOf } from "./threadRoutes.ts";

/**
 * The Inbox routes, under `/api/workspaces/<id>/inbox`:
 *
 * - `GET …/inbox`, with an optional `filter` (`all`, `mentions`,
 *   `threads`, `reactions`), `unreadsOnly=1`, `includeDocs=1`,
 *   `includePublicDocLinks=1`, `includeSavedReminders=1`, `limit` (1 to
 *   `inboxMaxLimit`) and the cursor `beforeActivityAt` with
 *   `beforeItemKey`, both or neither, as the page before answered them
 *   (`workspaceInboxPath`): answers `InboxPage`, the person's Inbox across
 *   the workspace, only of what they may read now. Doc comment items, and
 *   their part of the unread count, only with `includeDocs=1`, doc
 *   public link items only with `includePublicDocLinks=1`, and saved
 *   reminder items only with `includeSavedReminders=1`: builds from
 *   before each kind reject a whole page with an item they do not know.
 *   A doc comment item shows only on a doc of the kinds the client names
 *   (`kinds`, `parseDocKinds`): prose docs only when it names none, so an
 *   older client never meets a deck's or a workbook's comment. Every
 *   unread count answered below counts the same way. Any other or repeated
 *   query name, or a value not of its form, is 400 `InvalidWorkspaceRequest`.
 * - `POST …/inbox/read` with `MarkInboxItemReadRequest`: marks that item
 *   read and answers `InboxItemRead`. The channel is checked as every
 *   channel route checks it (`Channels.accessTo`), after the body, so a
 *   channel the person may not see is the one 404 `ChannelNotFound`; an
 *   item that is not theirs there is the one 404 `MessageNotFound`. A doc
 *   comment item's doc is checked as every doc route checks it
 *   (`Docs.accessOf`, 404 `DocNotFound`); a viewer, or a comment that is
 *   not theirs there, is the one 404 `DocCommentNotFound`. A doc public
 *   link item's doc is checked the same way; anyone but its owner, or a
 *   link that is not an item of theirs, is the one 404 `DocNotFound`.
 *   The unread count answered counts doc comments for a doc comment item
 *   or with `includeDocs: true` in the body, doc public links for a
 *   doc public link item or with `includePublicDocLinks: true`, and saved
 *   reminders for one of them or with `includeSavedReminders: true`.
 * - `POST …/inbox/mark-all-read`, with no body
 *   (`content-type: application/json`) and an optional `includeDocs=1`,
 *   `includePublicDocLinks=1` and `includeSavedReminders=1` query: marks
 *   the whole Inbox read and answers `InboxMarkedAllRead`.
 *
 * After a mark the person's own connections in the workspace hear
 * `InboxChanged` (and `ThreadRead` for a thread's seen position);
 * nobody else's. Each checks sign-in, then `Workspaces.memberOf`, then
 * the body or the query.
 */

const encodeInboxPage = HttpServerResponse.schemaJson(InboxPage);
const encodeInboxItemRead = HttpServerResponse.schemaJson(InboxItemRead);
const encodeMarkedAllRead = HttpServerResponse.schemaJson(InboxMarkedAllRead);

const invalidInboxRequest = new InvalidWorkspaceRequest({
  message:
    "Ask for the Inbox with no query, or with a filter, unreadsOnly=1, includeDocs=1, includePublicDocLinks=1, includeSavedReminders=1, a limit, and beforeActivityAt with beforeItemKey as the page before answered them.",
});

const invalidMarkAllReadRequest = new InvalidWorkspaceRequest({
  message:
    "Mark the Inbox read with no query, or with includeDocs=1, includePublicDocLinks=1 and includeSavedReminders=1.",
});

const invalidReadRequest = new InvalidWorkspaceRequest({
  message:
    'Send JSON like { "kind": "mention" | "thread" | "reaction" | "saved_reminder", "channelId": "<uuid>", "messageId": "<uuid>" }, { "kind": "doc_comment", "docId": "<uuid>", "commentId": "<uuid>" }, or { "kind": "doc_public_link", "docId": "<uuid>" }.',
});

/**
 * The query of `GET inbox` (`readListQuery`, with a known `filter` and the
 * cursor's key of `inboxCursorItemKey`'s form), or `undefined` when it is
 * not one.
 */
const readInboxQuery = (query: URLSearchParams): InboxQuery | undefined => {
  const read = readListQuery(query, {
    ownNames: [
      "filter",
      "includeDocs",
      "includePublicDocLinks",
      "includeSavedReminders",
      docKindsQueryName,
    ],
    cursorNames: ["beforeActivityAt", "beforeItemKey"],
    pageSize: inboxPageSize,
    maxLimit: inboxMaxLimit,
  });
  const filter = query.get("filter") ?? "all";
  const kinds = readAskedKinds(query);
  if (read === undefined || !isInboxFilter(filter) || kinds === undefined) {
    return undefined;
  }
  const before =
    read.cursor === undefined
      ? undefined
      : { activityAt: read.cursor.time, itemKey: read.cursor.key.toLowerCase() };
  if (before !== undefined && !inboxCursorItemKey.test(before.itemKey)) {
    return undefined;
  }
  return {
    filter,
    unreadsOnly: read.unreadsOnly,
    ...kinds,
    limit: read.limit,
    before,
  };
};

/**
 * Which of the newer kinds of item the query asks for (`includeDocs=1`,
 * `includePublicDocLinks=1`, `includeSavedReminders=1`, and the doc
 * kinds of `kinds`), or `undefined` when any has another value. Repeated
 * names are refused by the caller.
 */
const readAskedKinds = (query: URLSearchParams): InboxAskedKinds | undefined => {
  const includeDocs = query.get("includeDocs");
  const includePublicDocLinks = query.get("includePublicDocLinks");
  const includeSavedReminders = query.get("includeSavedReminders");
  const docKinds = parseDocKinds(query.getAll(docKindsQueryName));
  if (
    (includeDocs !== null && includeDocs !== "1") ||
    (includePublicDocLinks !== null && includePublicDocLinks !== "1") ||
    (includeSavedReminders !== null && includeSavedReminders !== "1") ||
    docKinds === undefined
  ) {
    return undefined;
  }
  return {
    includeDocs: includeDocs === "1",
    includePublicDocLinks: includePublicDocLinks === "1",
    includeSavedReminders: includeSavedReminders === "1",
    docKinds,
  };
};

/**
 * Which of the newer kinds of item the query of `POST mark-all-read` asks
 * for in the count, or `undefined` for any other query.
 */
const readMarkAllReadQuery = (query: URLSearchParams): InboxAskedKinds | undefined =>
  onlyKnownNamesOnce(query, markAllReadNames) ? readAskedKinds(query) : undefined;

const markAllReadNames: ReadonlySet<string> = new Set([
  "includeDocs",
  "includePublicDocLinks",
  "includeSavedReminders",
  docKindsQueryName,
]);

/** An item as the wire carries it. */
const toWireItem = (item: InboxItemDetails) => {
  const activityAt = DateTime.fromDateUnsafe(item.activityAt);
  if (item.kind === "doc_public_link") {
    return {
      _tag: "InboxDocPublicLink" as const,
      itemKey: item.itemKey,
      activityAt,
      isUnread: item.isUnread,
      docId: item.docId,
      docTitle: item.docTitle,
      enabledBy: { _tag: "Person" as const, ...item.enabledBy },
    };
  }
  if (item.kind === "doc_comment") {
    const { kind: _kind, ...rest } = item;
    return {
      ...rest,
      _tag: "InboxDocComment" as const,
      activityAt,
      author: { _tag: "Person" as const, ...item.author },
    };
  }
  if (item.kind === "mention") {
    const { kind: _kind, ...rest } = item;
    return {
      ...rest,
      slackPeople: wireConversationSlackPeople(item.slackPeople),
      _tag: "InboxMention" as const,
      activityAt,
      author: wirePersonOf(item.author),
      createdAt: DateTime.fromDateUnsafe(item.createdAt),
    };
  }
  if (item.kind === "thread") {
    const { kind: _kind, ...rest } = item;
    return { ...wireThreadOf(rest), _tag: "InboxThread" as const, activityAt };
  }
  if (item.kind === "saved_reminder") {
    const { kind: _kind, ...rest } = item;
    return {
      ...rest,
      slackPeople: wireConversationSlackPeople(item.slackPeople),
      _tag: "InboxSavedReminder" as const,
      activityAt,
      author: wirePersonOf(item.author),
      createdAt: DateTime.fromDateUnsafe(item.createdAt),
    };
  }
  const { kind: _kind, ...rest } = item;
  return {
    ...rest,
    slackPeople: wireConversationSlackPeople(item.slackPeople),
    _tag: "InboxReaction" as const,
    activityAt,
    lastReactedAt: DateTime.fromDateUnsafe(item.lastReactedAt),
  };
};

/** `GET /api/workspaces/<id>/inbox`. */
const listInbox = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = readInboxQuery(new URL(request.originalUrl).searchParams);
    if (query === undefined) {
      return yield* invalidInboxRequest;
    }
    const page = yield* (yield* Inbox).list(member, query);
    return yield* encodeInboxPage(
      {
        _tag: "InboxPage",
        items: page.items.map(toWireItem),
        hasMore: page.hasMore,
        nextBefore: page.nextBefore,
        unreadCount: page.unreadCount,
      },
      privateResponse,
    );
  });

/** `POST /api/workspaces/<id>/inbox/read` for a doc comment item. */
const markDocCommentRead = (
  member: WorkspaceMember,
  body: MarkInboxDocCommentReadRequest,
  docKinds: ReadonlyArray<DocKind>,
) =>
  Effect.gen(function* () {
    const access = yield* (yield* Docs).accessOf(member, body.docId, docKinds);
    const inbox = yield* Inbox;
    const marked = yield* inbox.markDocCommentRead(access, body.commentId);
    yield* tellInboxChanged(member);
    const unreadCount = yield* inbox.unreadCount(member, {
      includeDocs: true,
      includePublicDocLinks: body.includePublicDocLinks === true,
      includeSavedReminders: body.includeSavedReminders === true,
      docKinds,
    });
    // The answer names the ids as stored, never as the body wrote them.
    return yield* encodeInboxItemRead(
      {
        _tag: "InboxItemRead",
        kind: "doc_comment",
        docId: access.docId,
        commentId: marked.commentId,
        unreadCount,
      },
      privateResponse,
    );
  });

/** `POST /api/workspaces/<id>/inbox/read` for a doc public link item. */
const markDocPublicLinkRead = (
  member: WorkspaceMember,
  body: MarkInboxDocPublicLinkReadRequest,
  docKinds: ReadonlyArray<DocKind>,
) =>
  Effect.gen(function* () {
    const access = yield* (yield* Docs).accessOf(member, body.docId, docKinds);
    const inbox = yield* Inbox;
    const marked = yield* inbox.markDocPublicLinkRead(access);
    yield* tellInboxChanged(member);
    const unreadCount = yield* inbox.unreadCount(member, {
      includeDocs: body.includeDocs !== false,
      includePublicDocLinks: true,
      includeSavedReminders: body.includeSavedReminders === true,
      docKinds,
    });
    return yield* encodeInboxItemRead(
      { _tag: "InboxItemRead", kind: "doc_public_link", docId: marked.docId, unreadCount },
      privateResponse,
    );
  });

/** `POST /api/workspaces/<id>/inbox/read`. */
const markItemRead = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const docKinds = yield* requestedDocKinds;
    const body = yield* decodeJsonBody(MarkInboxItemReadRequest, invalidReadRequest);
    if (body.kind === "doc_comment") {
      return yield* markDocCommentRead(member, body, docKinds);
    }
    if (body.kind === "doc_public_link") {
      return yield* markDocPublicLinkRead(member, body, docKinds);
    }
    const access = yield* (yield* Channels).accessTo(member, body.channelId);
    const inbox = yield* Inbox;
    const marked = yield* inbox.markRead(
      access,
      body.kind === "thread"
        ? { kind: "thread", messageId: body.messageId, lastReplySequence: body.lastReplySequence }
        : body.kind === "saved_reminder"
          ? {
              kind: "saved_reminder",
              messageId: body.messageId,
              remindedAt:
                body.remindedAt === undefined ? undefined : DateTime.toDateUtc(body.remindedAt),
            }
          : { kind: body.kind, messageId: body.messageId },
    );
    if (marked.thread?.following === true) {
      yield* tellThreadRead(access, marked.thread);
    }
    yield* tellInboxChanged(member);
    const unreadCount = yield* inbox.unreadCount(member, {
      includeDocs: body.includeDocs === true,
      includePublicDocLinks: body.includePublicDocLinks === true,
      includeSavedReminders: body.kind === "saved_reminder" || body.includeSavedReminders === true,
      docKinds,
    });
    // The answer names the message's id as stored, never as the body wrote it.
    return yield* encodeInboxItemRead(
      {
        _tag: "InboxItemRead",
        kind: body.kind,
        channelId: access.channelId,
        messageId: marked.messageId,
        unreadCount,
      },
      privateResponse,
    );
  });

/** `POST /api/workspaces/<id>/inbox/mark-all-read`. */
const markAllRead = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    yield* requireJsonContentType;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const kinds = readMarkAllReadQuery(new URL(request.originalUrl).searchParams);
    if (kinds === undefined) {
      return yield* invalidMarkAllReadRequest;
    }
    const inbox = yield* Inbox;
    const { markedAllReadAt } = yield* inbox.markAllRead(member);
    yield* tellInboxChanged(member);
    const unreadCount = yield* inbox.unreadCount(member, kinds);
    return yield* encodeMarkedAllRead(
      {
        _tag: "InboxMarkedAllRead",
        markedAllReadAt: DateTime.fromDateUnsafe(markedAllReadAt),
        unreadCount,
      },
      privateResponse,
    );
  });

/**
 * The route for `method` on `/api/workspaces/<id>/inbox` and the paths
 * under it (`itemPath`, not yet decoded), or `undefined`.
 */
export const routeWorkspaceInbox = (
  method: string,
  rawWorkspaceId: string,
  itemPath: ReadonlyArray<string>,
) => {
  const [item, ...rest] = itemPath;
  if (rest.length > 0) {
    return undefined;
  }
  if (item === undefined) {
    return method === "GET" ? answerFailures(listInbox(rawWorkspaceId)) : undefined;
  }
  if (item === "read") {
    return method === "POST" ? answerFailures(markItemRead(rawWorkspaceId)) : undefined;
  }
  if (item === "mark-all-read") {
    return method === "POST" ? answerFailures(markAllRead(rawWorkspaceId)) : undefined;
  }
  return undefined;
};
