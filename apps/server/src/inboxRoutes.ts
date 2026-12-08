import { inboxCursorItemKey, type InboxItemDetails, type InboxQuery } from "@zeke/db";
import {
  InboxItemRead,
  InboxMarkedAllRead,
  InboxPage,
  InvalidWorkspaceRequest,
  MarkInboxItemReadRequest,
} from "@zeke/shared";
import { inboxMaxLimit, inboxPageSize, isInboxFilter } from "@zeke/shared/inboxFilters";
import { DateTime, Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { wireConversationSlackPeople } from "./channelLists.ts";
import { Channels } from "./Channels.ts";
import { Inbox } from "./Inbox.ts";
import {
  answerFailures,
  decodeJsonBody,
  privateResponse,
  requireJsonContentType,
} from "./jsonRoutes.ts";
import { readListQuery } from "./listQueries.ts";
import { signedInMember } from "./signedInRequests.ts";
import { tellInboxChanged, tellThreadRead } from "./tellOwnRooms.ts";
import { wirePersonOf, wireThreadOf } from "./threadRoutes.ts";

/**
 * The Inbox routes, under `/api/workspaces/<id>/inbox`:
 *
 * - `GET …/inbox`, with an optional `filter` (`all`, `mentions`,
 *   `threads`, `reactions`), `unreadsOnly=1`, `limit` (1 to
 *   `inboxMaxLimit`) and the cursor `beforeActivityAt` with
 *   `beforeItemKey`, both or neither, as the page before answered them
 *   (`workspaceInboxPath`): answers `InboxPage`, the person's Inbox across
 *   the workspace, only of what they may read now. Any other or repeated
 *   query name, or a value not of its form, is 400 `InvalidWorkspaceRequest`.
 * - `POST …/inbox/read` with `MarkInboxItemReadRequest`: marks that item
 *   read and answers `InboxItemRead`. The channel is checked as every
 *   channel route checks it (`Channels.accessTo`), after the body, so a
 *   channel the person may not see is the one 404 `ChannelNotFound`; an
 *   item that is not theirs there is the one 404 `MessageNotFound`.
 * - `POST …/inbox/mark-all-read`, with no body
 *   (`content-type: application/json`): marks the whole Inbox read and
 *   answers `InboxMarkedAllRead`.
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
    "Ask for the Inbox with no query, or with a filter, unreadsOnly=1, a limit, and beforeActivityAt with beforeItemKey as the page before answered them.",
});

const invalidReadRequest = new InvalidWorkspaceRequest({
  message:
    'Send JSON like { "kind": "mention" | "thread" | "reaction", "channelId": "<uuid>", "messageId": "<uuid>" }.',
});

/**
 * The query of `GET inbox` (`readListQuery`, with a known `filter` and the
 * cursor's key of `inboxCursorItemKey`'s form), or `undefined` when it is
 * not one.
 */
const readInboxQuery = (query: URLSearchParams): InboxQuery | undefined => {
  const read = readListQuery(query, {
    ownNames: ["filter"],
    cursorNames: ["beforeActivityAt", "beforeItemKey"],
    pageSize: inboxPageSize,
    maxLimit: inboxMaxLimit,
  });
  const filter = query.get("filter") ?? "all";
  if (read === undefined || !isInboxFilter(filter)) {
    return undefined;
  }
  const before =
    read.cursor === undefined
      ? undefined
      : { activityAt: read.cursor.time, itemKey: read.cursor.key.toLowerCase() };
  if (before !== undefined && !inboxCursorItemKey.test(before.itemKey)) {
    return undefined;
  }
  return { filter, unreadsOnly: read.unreadsOnly, limit: read.limit, before };
};

/** An item as the wire carries it. */
const toWireItem = (item: InboxItemDetails) => {
  const activityAt = DateTime.fromDateUnsafe(item.activityAt);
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

/** `POST /api/workspaces/<id>/inbox/read`. */
const markItemRead = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const body = yield* decodeJsonBody(MarkInboxItemReadRequest, invalidReadRequest);
    const access = yield* (yield* Channels).accessTo(member, body.channelId);
    const inbox = yield* Inbox;
    const marked = yield* inbox.markRead(
      access,
      body.kind === "thread"
        ? { kind: "thread", messageId: body.messageId, lastReplySequence: body.lastReplySequence }
        : { kind: body.kind, messageId: body.messageId },
    );
    if (marked.thread?.following === true) {
      yield* tellThreadRead(access, marked.thread);
    }
    yield* tellInboxChanged(member);
    const unreadCount = yield* inbox.unreadCount(member);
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
    const inbox = yield* Inbox;
    const { markedAllReadAt } = yield* inbox.markAllRead(member);
    yield* tellInboxChanged(member);
    const unreadCount = yield* inbox.unreadCount(member);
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
