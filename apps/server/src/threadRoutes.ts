import {
  type FollowedThreadDetails,
  type FollowedThreadsCursor,
  followedThreadsCursorTime,
} from "@zeke/db";
import {
  FollowedThreadList,
  followedThreadsMaxLimit,
  followedThreadsPageSize,
  InvalidWorkspaceRequest,
  SetThreadFollowRequest,
  ThreadFollowState,
} from "@zeke/shared";
import { DateTime, Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { answerFailures, decodeJsonBody, decodeSegment, privateResponse } from "./jsonRoutes.ts";
import { Messages } from "./Messages.ts";
import { signedInAccess, signedInMember } from "./signedInRequests.ts";
import { tellThreadFollow } from "./tellThreadRooms.ts";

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

const queryNames = new Set(["unreadsOnly", "limit", "beforeLastReplyAt", "beforeParentId"]);

const uuidForm = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether `text` is a cursor's time: of its form, and a real instant to
 * the second (no February 30th or hour 24, which `Date` would roll over
 * and Postgres would refuse).
 */
const isCursorTime = (text: string) => {
  if (!followedThreadsCursorTime.test(text)) {
    return false;
  }
  const time = Date.parse(text);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 19) === text.slice(0, 19);
};

/**
 * The query of `GET threads`, or `undefined` when it is not one: only
 * known names, each at most once, `unreadsOnly` only as `1`, a whole
 * `limit` in range, and both cursor halves or neither, each of its form.
 */
const readThreadsQuery = (query: URLSearchParams) => {
  const names = [...query.keys()];
  if (names.some((name) => !queryNames.has(name)) || new Set(names).size !== names.length) {
    return undefined;
  }
  const unreadsOnly = query.get("unreadsOnly");
  if (unreadsOnly !== null && unreadsOnly !== "1") {
    return undefined;
  }
  const rawLimit = query.get("limit");
  const limit = rawLimit === null ? followedThreadsPageSize : Number(rawLimit);
  if (
    (rawLimit !== null && !/^[1-9][0-9]{0,2}$/.test(rawLimit)) ||
    limit < 1 ||
    limit > followedThreadsMaxLimit
  ) {
    return undefined;
  }
  const lastReplyAt = query.get("beforeLastReplyAt");
  const parentMessageId = query.get("beforeParentId");
  if ((lastReplyAt === null) !== (parentMessageId === null)) {
    return undefined;
  }
  let before: FollowedThreadsCursor | undefined;
  if (lastReplyAt !== null && parentMessageId !== null) {
    if (!isCursorTime(lastReplyAt) || !uuidForm.test(parentMessageId)) {
      return undefined;
    }
    before = { lastReplyAt, parentMessageId: parentMessageId.toLowerCase() };
  }
  return { unreadsOnly: unreadsOnly === "1", limit, before };
};

/** A followed thread as the wire carries it. */
const toFollowedThreadItem = (thread: FollowedThreadDetails) => ({
  ...thread,
  parentAuthor:
    thread.parentAuthor === null ? null : { _tag: "Person" as const, ...thread.parentAuthor },
  parentCreatedAt: DateTime.fromDateUnsafe(thread.parentCreatedAt),
  lastReplyAt: DateTime.fromDateUnsafe(thread.lastReplyAt),
  latestReply:
    thread.latestReply === null
      ? null
      : {
          ...thread.latestReply,
          author:
            thread.latestReply.author === null
              ? null
              : { _tag: "Person" as const, ...thread.latestReply.author },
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
        threads: page.threads.map(toFollowedThreadItem),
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
