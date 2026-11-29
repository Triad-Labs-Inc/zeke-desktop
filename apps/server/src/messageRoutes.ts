import type { ChannelMessage, ChannelMessagePage, ThreadSummaryDetails } from "@zeke/db";
import {
  ChannelReadPosition,
  ChannelSequences,
  InvalidWorkspaceRequest,
  MarkChannelReadRequest,
  MarkThreadReadRequest,
  type Message,
  MessagePage,
  formatCharacterCount,
  messageMaxLength,
  messagePageMaxLimit,
  messagePageSize,
  MessageSent,
  SendMessageRequest,
  ThreadPage,
  ThreadReadPosition,
  type ThreadSummary,
} from "@zeke/shared";
import { mentionClaimsOf } from "@zeke/shared/mentionClaims";
import { ByteSize, DateTime, Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Conversations } from "./Conversations.ts";
import { answerFailures, decodeJsonBody, decodeSegment, privateResponse } from "./jsonRoutes.ts";
import { Messages } from "./Messages.ts";
import { Rooms } from "./Rooms.ts";
import { signedInAccess, signedInMember } from "./signedInRequests.ts";
import { tellChannelRead, tellMessageSent, tellThreadRead } from "./tellRooms.ts";

/**
 * The message routes, under `/api/workspaces/<id>/channels/<channelId>`;
 * `routeChannels` in `channelRoutes.ts` hands them `messages`.
 *
 * - `POST messages` with `{ "clientMessageId": "<uuid>", "text": "…" }`,
 *   and optionally `"parentMessageId": "<uuid>"` (a reply in that
 *   message's thread) and `"alsoInChannel": true` (the reply also shows in
 *   the main list; refused without a parent): answers `MessageSent`.
 *   Sending the same `clientMessageId` again answers the message already
 *   saved, whatever parent or flag the retry names. Every message sent is
 *   a written one: other fields in the body are ignored, so no request can
 *   write a conversation's history line. A parent that is not a message of
 *   this channel is the one 404 `MessageNotFound`; a parent that is a
 *   reply or a history line is 403 `ReplyNotAllowed`.
 * - `GET messages` and `GET messages?before=<sequence>`, and
 *   `GET messages?after=<sequence>`, each with an optional `limit`: answer
 *   a `MessagePage`. The first two hold main-list messages only (no plain
 *   replies), the third every message. `messagesBeforePath` and
 *   `messagesAfterPath` in `@zeke/shared` build these.
 * - `GET messages/<messageId>/replies`, with an optional `before` and
 *   `limit` (no `after`): answers a `ThreadPage`, built by
 *   `threadRepliesPath`. A message id that is not a uuid, not a message of
 *   this channel, a reply or a history line is the one 404
 *   `MessageNotFound`, checked after the query.
 * - `POST messages/<messageId>/thread-read` with
 *   `{ "sequence": <a whole number of 0 or more> }`: moves the person's
 *   seen position in that message's thread forward to it, never past the
 *   thread's last reply sequence, and answers `ThreadReadPosition` with
 *   the position stored. Only someone who follows the thread (wrote its
 *   parent, replied in it, was named in a reply) has one: for anyone
 *   else nothing is written and the answer says 0, since opening a
 *   thread follows nothing. Whoever can read the channel may ask. The
 *   message id is checked as for `replies`, after the body: the one 404
 *   `MessageNotFound`. After a write, the person's own connections hear
 *   `ThreadRead`.
 * - `POST read` with `{ "sequence": <a whole number of 0 or more> }`:
 *   moves the person's read position in the channel forward to it, never
 *   past the channel's latest sequence, and answers `ChannelReadPosition`
 *   with the position stored. Someone who only sees a public channel, not
 *   being in it, gets 403 `WorkspaceActionNotAllowed`. The person's own
 *   connections then hear `ChannelRead`, so their other computers follow.
 * - `GET /api/workspaces/<id>/channel-sequences` (no channel in the path,
 *   no query): answers `ChannelSequences`, the latest sequence of each
 *   channel the person is in and each conversation in their list, with
 *   their read position and unread count in each, so the
 *   desktop app learns which moved on in one request after a reconnect,
 *   and, from `Conversations.unlisted`, the conversations with an entry
 *   that they can still reach out of their list
 *   (`unlistedConversationIds`). It checks sign-in, then
 *   `Workspaces.memberOf`, so a person who is not a member, or a guest
 *   whose end date passed, gets the one `WorkspaceNotFound`.
 *
 * Each checks in the channel routes' order: sign-in, `Workspaces.memberOf`,
 * `Channels.accessTo`, then the body or the query, then the rule inside
 * the operation. So a person who may not see the channel gets the one
 * `ChannelNotFound` answer whatever they sent.
 *
 * After a send, the workspace's room is told the channel's latest sequence
 * (`tellRooms.ts`), never the text. A text with `<!here>` in a channel
 * first asks the room who is online (`Rooms.onlineUsers`), which never
 * fails: when the room cannot say, `<!here>` counts for nobody. A text that
 * names more people than a message may mention is a 400.
 *
 * The text of a message is never logged, here or below: an invalid body is
 * answered with a fixed message that does not repeat it.
 */

const encodeMessagePage = HttpServerResponse.schemaJson(MessagePage);
const encodeChannelSequences = HttpServerResponse.schemaJson(ChannelSequences);
const encodeMessageSent = HttpServerResponse.schemaJson(MessageSent);
const encodeThreadPage = HttpServerResponse.schemaJson(ThreadPage);
const encodeChannelReadPosition = HttpServerResponse.schemaJson(ChannelReadPosition);
const encodeThreadReadPosition = HttpServerResponse.schemaJson(ThreadReadPosition);

/**
 * The most body bytes a message may take. A text holds at most
 * `messageMaxLength` (10,000) UTF-16 code units, and JSON may write each as
 * a six-byte `\uXXXX` escape: 60,000 bytes, plus the id and the field
 * names. 64 KiB covers the longest valid message however it is written.
 */
const maxMessageBodySize = ByteSize.kibibytes(64);

const invalidSendRequest = new InvalidWorkspaceRequest({
  message: `Send JSON like { "clientMessageId": "<a new random uuid>", "text": "…" } with a text of 1 to ${formatCharacterCount(messageMaxLength)} characters that is not only whitespace and holds no NUL character or lone surrogate. For a reply, add "parentMessageId": "<uuid>", and "alsoInChannel": true to show it in the channel too; "alsoInChannel" needs a parent.`,
});

const invalidPageRequest = new InvalidWorkspaceRequest({
  message: `Ask for the newest messages with no query, or add before=<a sequence of 1 or more> or after=<a sequence of 0 or more>, not both, and optionally limit=<1 to ${messagePageMaxLimit}>. Each is a whole number given at most once, and nothing else may be in the query.`,
});

const invalidThreadRequest = new InvalidWorkspaceRequest({
  message: `Ask for the newest replies with no query, or add before=<a sequence of 1 or more>, and optionally limit=<1 to ${messagePageMaxLimit}>. Each is a whole number given at most once, and nothing else may be in the query.`,
});

/** The page a `GET` asks for: before a sequence (the newest page when none), or after one. */
type PageQuery =
  | { readonly direction: "before"; readonly before: number | undefined; readonly limit: number }
  | { readonly direction: "after"; readonly after: number; readonly limit: number };

/**
 * A whole number written plainly, as `String(number)` writes it: decimal
 * digits, no sign, no leading zero, and small enough to be exact in
 * JavaScript. Anything else is `undefined`.
 */
const readWholeNumber = (value: string) => {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    return undefined;
  }
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : undefined;
};

/**
 * The page the query asks for, or `undefined` when the query breaks a
 * rule (see `invalidPageRequest`). Nothing is cut down to fit: a `limit`
 * of 0 or over the maximum is refused, so the bound shows.
 */
const readPageQuery = (query: URLSearchParams): PageQuery | undefined => {
  const names = [...query.keys()];
  if (names.some((name) => name !== "before" && name !== "after" && name !== "limit")) {
    return undefined;
  }
  if (new Set(names).size !== names.length) {
    // A parameter given twice.
    return undefined;
  }
  const rawBefore = query.get("before");
  const rawAfter = query.get("after");
  const rawLimit = query.get("limit");
  if (rawBefore !== null && rawAfter !== null) {
    return undefined;
  }
  const limit = rawLimit === null ? messagePageSize : readWholeNumber(rawLimit);
  if (limit === undefined || limit < 1 || limit > messagePageMaxLimit) {
    return undefined;
  }
  if (rawAfter !== null) {
    const after = readWholeNumber(rawAfter);
    return after === undefined ? undefined : { direction: "after", after, limit };
  }
  if (rawBefore === null) {
    return { direction: "before", before: undefined, limit };
  }
  const before = readWholeNumber(rawBefore);
  return before === undefined || before < 1 ? undefined : { direction: "before", before, limit };
};

/**
 * The thread page a `GET` of replies asks for: the page query's rules,
 * without `after`. `undefined` when the query breaks one.
 */
const readThreadQuery = (query: URLSearchParams) => {
  const page = readPageQuery(query);
  return page?.direction === "before" ? page : undefined;
};

const toThreadSummary = (summary: ThreadSummaryDetails): ThreadSummary => ({
  replyCount: summary.replyCount,
  lastReplyAt: DateTime.fromDateUnsafe(summary.lastReplyAt),
  lastReplySequence: summary.lastReplySequence,
  recentRepliers: summary.recentRepliers,
  following: summary.following,
  lastSeenSequence: summary.lastSeenSequence,
});

const toMessage = (message: ChannelMessage): Message => ({
  _tag: "Message",
  id: message.id,
  channelId: message.channelId,
  sequence: message.sequence,
  clientMessageId: message.clientMessageId,
  author: message.author === null ? null : { _tag: "Person", ...message.author },
  text: message.text,
  createdAt: DateTime.fromDateUnsafe(message.createdAt),
  event:
    message.event === null
      ? null
      : {
          _tag: "PeopleAdded",
          people: message.event.people,
          sharedHistory: message.event.sharedHistory,
        },
  thread: message.thread === null ? null : toThreadSummary(message.thread),
  reply:
    message.reply === null
      ? null
      : {
          parentMessageId: message.reply.parentMessageId,
          parentSequence: message.reply.parentSequence,
          parentExcerpt: message.reply.parentExcerpt,
          parentExcerptCut: message.reply.parentExcerptCut,
          alsoInChannel: message.reply.alsoInChannel,
          thread: toThreadSummary(message.reply.thread),
        },
  mentions: message.mentions,
  mentionsReader: message.mentionsReader,
});

const messagePageResponse = (page: ChannelMessagePage) =>
  encodeMessagePage(
    {
      _tag: "MessagePage",
      messages: page.messages.map(toMessage),
      latestSequence: page.latestSequence,
      hasMore: page.hasMore,
    },
    privateResponse,
  );

/** `POST /api/workspaces/<id>/channels/<channelId>/messages`. */
const sendMessage = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const body = yield* decodeJsonBody(SendMessageRequest, invalidSendRequest, {
      maxBodySize: maxMessageBodySize,
    });
    // Who is online matters only for `<!here>` in a channel: only then is
    // the room asked, before the send, with the workspace id our rows gave.
    const asksHere = access.kind === "channel" && mentionClaimsOf(body.text).here;
    const onlineUserIds = asksHere ? yield* (yield* Rooms).onlineUsers(access.workspaceId) : [];
    const sent = yield* (yield* Messages).send(access, {
      clientMessageId: body.clientMessageId,
      text: body.text,
      reply:
        body.parentMessageId === undefined
          ? null
          : { parentMessageId: body.parentMessageId, alsoInChannel: body.alsoInChannel ?? false },
      onlineUserIds,
    });
    yield* tellMessageSent(access, sent);
    return yield* encodeMessageSent(
      {
        _tag: "MessageSent",
        message: toMessage(sent.message),
        latestSequence: sent.latestSequence,
      },
      privateResponse,
    );
  });

/** `GET /api/workspaces/<id>/channels/<channelId>/messages`, with its query. */
const listMessages = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = readPageQuery(new URL(request.originalUrl).searchParams);
    if (query === undefined) {
      return yield* invalidPageRequest;
    }
    const messages = yield* Messages;
    const page =
      query.direction === "after"
        ? yield* messages.listAfter(access, { after: query.after, limit: query.limit })
        : yield* messages.listBefore(access, { before: query.before, limit: query.limit });
    return yield* messagePageResponse(page);
  });

/** `GET /api/workspaces/<id>/channels/<channelId>/messages/<messageId>/replies`. */
const listThreadReplies = (rawWorkspaceId: string, rawChannelId: string, rawMessageId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = readThreadQuery(new URL(request.originalUrl).searchParams);
    if (query === undefined) {
      return yield* invalidThreadRequest;
    }
    const page = yield* (yield* Messages).listThread(access, {
      parentMessageId: rawMessageId,
      before: query.before,
      limit: query.limit,
    });
    return yield* encodeThreadPage(
      {
        _tag: "ThreadPage",
        parent: toMessage(page.parent),
        replies: page.replies.map(toMessage),
        latestSequence: page.latestSequence,
        hasMore: page.hasMore,
      },
      privateResponse,
    );
  });

const invalidMarkReadRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "sequence": <a whole number of 0 or more> }.',
});

/** `POST /api/workspaces/<id>/channels/<channelId>/read`. */
const markChannelRead = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const body = yield* decodeJsonBody(MarkChannelReadRequest, invalidMarkReadRequest);
    const lastReadSequence = yield* (yield* Messages).markRead(access, body.sequence);
    yield* tellChannelRead(access, lastReadSequence);
    return yield* encodeChannelReadPosition(
      { _tag: "ChannelReadPosition", channelId: access.channelId, lastReadSequence },
      privateResponse,
    );
  });

const invalidMarkThreadReadRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "sequence": <a whole number of 0 or more> }.',
});

/** `POST /api/workspaces/<id>/channels/<channelId>/messages/<messageId>/thread-read`. */
const markThreadRead = (rawWorkspaceId: string, rawChannelId: string, rawMessageId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const body = yield* decodeJsonBody(MarkThreadReadRequest, invalidMarkThreadReadRequest);
    const seen = yield* (yield* Messages).markThreadRead(access, {
      parentMessageId: rawMessageId,
      sequence: body.sequence,
    });
    // The room and the answer name the parent's id as stored, never as the
    // path wrote it (a uuid in capitals names the same message). Nothing
    // was written for someone who does not follow the thread: nothing to tell.
    if (seen.following) {
      yield* tellThreadRead(access, seen);
    }
    return yield* encodeThreadReadPosition(
      {
        _tag: "ThreadReadPosition",
        channelId: access.channelId,
        parentMessageId: seen.parentMessageId,
        lastSeenSequence: seen.lastSeenSequence,
      },
      privateResponse,
    );
  });

/** The route for `method` on `…/channels/<channelId>/read`, or `undefined`. */
export const routeChannelRead = (method: string, rawWorkspaceId: string, rawChannelId: string) =>
  method === "POST" ? answerFailures(markChannelRead(rawWorkspaceId, rawChannelId)) : undefined;

const invalidSequencesRequest = new InvalidWorkspaceRequest({
  message: "Ask for the channels' latest sequences with no query.",
});

/** `GET /api/workspaces/<id>/channel-sequences`. */
const listChannelSequences = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (new URL(request.originalUrl).search !== "") {
      return yield* invalidSequencesRequest;
    }
    const channels = yield* (yield* Messages).listSequences(member);
    const unlisted = yield* (yield* Conversations).unlisted(
      member,
      channels.map((channel) => channel.channelId),
    );
    return yield* encodeChannelSequences(
      {
        _tag: "ChannelSequences",
        channels: [...channels],
        unlistedConversationIds: [...unlisted],
      },
      privateResponse,
    );
  });

/** The route for `method` on `/api/workspaces/<id>/channel-sequences`, or `undefined`. */
export const routeChannelSequences = (method: string, rawWorkspaceId: string) =>
  method === "GET" ? answerFailures(listChannelSequences(rawWorkspaceId)) : undefined;

/**
 * The route for `method` on `…/channels/<channelId>/messages` and the
 * paths under it (`itemPath`, the segments after `messages`, not yet
 * decoded), with its failures answered, or `undefined` when there is none.
 * `rawChannelId` is already percent-decoded, and not yet checked.
 */
export const routeMessages = (
  method: string,
  rawWorkspaceId: string,
  rawChannelId: string,
  itemPath: ReadonlyArray<string>,
) => {
  const [rawMessageId, item, ...rest] = itemPath;
  if (rawMessageId === undefined) {
    if (method === "GET") return answerFailures(listMessages(rawWorkspaceId, rawChannelId));
    if (method === "POST") return answerFailures(sendMessage(rawWorkspaceId, rawChannelId));
    return undefined;
  }
  if (item === "replies" && rest.length === 0 && method === "GET") {
    return answerFailures(
      listThreadReplies(rawWorkspaceId, rawChannelId, decodeSegment(rawMessageId)),
    );
  }
  if (item === "thread-read" && rest.length === 0 && method === "POST") {
    return answerFailures(
      markThreadRead(rawWorkspaceId, rawChannelId, decodeSegment(rawMessageId)),
    );
  }
  return undefined;
};
