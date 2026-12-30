import type {
  ConversationSlackPersonDetails,
  FollowedThreadsQuery,
  ThreadPreviewDetails,
} from "@zeke/db";
import {
  FollowedThreadList,
  followedThreadsMaxLimit,
  followedThreadsPageSize,
  InvalidWorkspaceRequest,
  SetThreadFollowRequest,
  ThreadFollowState,
} from "@zeke/shared/Server";
import { uuidPattern } from "@zeke/shared/uuids";
import { DateTime, Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { wireConversationSlackPeople } from "./channelLists.ts";
import { answerFailures, decodeJsonBody, decodeSegment, privateResponse } from "./jsonRoutes.ts";
import { readListQuery } from "./listQueries.ts";
import { Messages } from "./Messages.ts";
import { signedInAccess, signedInMember } from "./signedInRequests.ts";
import { tellThreadFollow } from "./tellOwnRooms.ts";

/**
 * The thread routes that are not a thread's messages (those are under
 * `messages/<messageId>`, in `messageRoutes.ts`):
 *
 * - `PUT /api/workspaces/<id>/channels/<channelId>/threads/<parentMessageId>/follow`
 *   with `{ "following": true | false }`: follows or unfollows that
 *   message's thread for the person, and answers `ThreadFollowState` with
 *   what is stored. Whoever can read the channel may, someone who only
 *   views a public channel too. A message id that is not a uuid, not a
 *   message of this channel, a reply, a history line or a deleted message
 *   whose thread is gone is the one 404 `MessageNotFound`, after the body.
 *   The person's own connections then hear `ThreadFollow`; nobody else's.
 * - `GET /api/workspaces/<id>/threads`, with an optional `unreadsOnly=1`,
 *   `limit` (1 to `followedThreadsMaxLimit`) and the cursor
 *   `beforeLastReplyAt` with `beforeParentId`, both or neither, as the
 *   page before answered them (`workspaceThreadsPath`): answers
 *   `FollowedThreadList`, the threads the person follows across the
 *   workspace that they may read now, newest last reply first. Any other
 *   or repeated query name, or a value not of its form, is 400
 *   `InvalidWorkspaceRequest`.
 *
 * Each checks in the workspace routes' order: sign-in,
 * `Workspaces.memberOf`, then (for a channel's thread) `Channels.accessTo`,
 * then the body or the query, then the rule inside the operation. So a
 * person who may not see the channel gets the one `ChannelNotFound`
 * answer whatever they sent.
 */

const encodeThreadFollowState = HttpServerResponse.schemaJson(ThreadFollowState);
const encodeFollowedThreadList = HttpServerResponse.schemaJson(FollowedThreadList);

const invalidFollowRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "following": true } or { "following": false }.',
});

/** `PUT /api/workspaces/<id>/channels/<channelId>/threads/<parentMessageId>/follow`. */
const setThreadFollow = (rawWorkspaceId: string, rawChannelId: string, rawMessageId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const body = yield* decodeJsonBody(SetThreadFollowRequest, invalidFollowRequest);
    const seen = yield* (yield* Messages).setThreadFollow(access, {
      parentMessageId: rawMessageId,
      following: body.following,
    });
    // The room and the answer name the parent's id as stored, never as the
    // path wrote it.
    yield* tellThreadFollow(access, seen);
    return yield* encodeThreadFollowState(
      {
        _tag: "ThreadFollowState",
        channelId: access.channelId,
        parentMessageId: seen.parentMessageId,
        following: seen.following,
        lastSeenSequence: seen.lastSeenSequence,
      },
      privateResponse,
    );
  });

const invalidThreadsRequest = new InvalidWorkspaceRequest({
  message:
    "Ask for followed threads with no query, or with unreadsOnly=1, a limit, and beforeLastReplyAt with beforeParentId as the page before answered them.",
});

/**
 * The query of `GET threads` (`readListQuery`, the cursor's key a uuid),
 * or `undefined` when it is not one.
 */
const readThreadsQuery = (query: URLSearchParams): FollowedThreadsQuery | undefined => {
  const read = readListQuery(query, {
    ownNames: [],
    cursorNames: ["beforeLastReplyAt", "beforeParentId"],
    pageSize: followedThreadsPageSize,
    maxLimit: followedThreadsMaxLimit,
  });
  if (read === undefined) {
    return undefined;
  }
  const before =
    read.cursor === undefined
      ? undefined
      : { lastReplyAt: read.cursor.time, parentMessageId: read.cursor.key.toLowerCase() };
  if (before !== undefined && !uuidPattern.test(before.parentMessageId)) {
    return undefined;
  }
  return { unreadsOnly: read.unreadsOnly, limit: read.limit, before };
};

/** A member's name and picture as the wire names a person. */
export const wirePersonOf = (
  author: { readonly userId: string; readonly name: string; readonly image: string | null } | null,
) => (author === null ? null : { _tag: "Person" as const, ...author });

/**
 * A thread as the wire carries it (`threadPreviewFields`), with whatever
 * else `thread` holds: the Threads view's items and the Inbox's threads.
 */
export const wireThreadOf = <
  Thread extends ThreadPreviewDetails & {
    readonly slackPeople: ReadonlyArray<ConversationSlackPersonDetails>;
  },
>(
  thread: Thread,
) => ({
  ...thread,
  slackPeople: wireConversationSlackPeople(thread.slackPeople),
  parentAuthor: wirePersonOf(thread.parentAuthor),
  parentCreatedAt: DateTime.fromDateUnsafe(thread.parentCreatedAt),
  lastReplyAt: DateTime.fromDateUnsafe(thread.lastReplyAt),
  latestReply:
    thread.latestReply === null
      ? null
      : {
          ...thread.latestReply,
          author: wirePersonOf(thread.latestReply.author),
          createdAt: DateTime.fromDateUnsafe(thread.latestReply.createdAt),
        },
});

/** `GET /api/workspaces/<id>/threads`. */
const listFollowedThreads = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = readThreadsQuery(new URL(request.originalUrl).searchParams);
    if (query === undefined) {
      return yield* invalidThreadsRequest;
    }
    const page = yield* (yield* Messages).listFollowedThreads(member, query);
    return yield* encodeFollowedThreadList(
      {
        _tag: "FollowedThreadList",
        threads: page.threads.map(wireThreadOf),
        hasMore: page.hasMore,
        hasUnread: page.hasUnread,
        nextBefore: page.nextBefore,
      },
      privateResponse,
    );
  });

/**
 * The route for `method` on `…/channels/<channelId>/threads` and the paths
 * under it (`itemPath`, not yet decoded), or `undefined`. `rawChannelId`
 * is already percent-decoded, and not yet checked.
 */
export const routeChannelThreads = (
  method: string,
  rawWorkspaceId: string,
  rawChannelId: string,
  itemPath: ReadonlyArray<string>,
) => {
  const [rawMessageId, item, ...rest] = itemPath;
  if (rawMessageId !== undefined && item === "follow" && rest.length === 0 && method === "PUT") {
    return answerFailures(
      setThreadFollow(rawWorkspaceId, rawChannelId, decodeSegment(rawMessageId)),
    );
  }
  return undefined;
};

/** The route for `method` on `/api/workspaces/<id>/threads`, or `undefined`. */
export const routeWorkspaceThreads = (method: string, rawWorkspaceId: string) =>
  method === "GET" ? answerFailures(listFollowedThreads(rawWorkspaceId)) : undefined;
