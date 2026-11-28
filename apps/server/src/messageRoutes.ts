import type { ChannelMessage, ChannelMessagePage } from "@zeke/db";
import {
  ChannelSequences,
  InvalidWorkspaceRequest,
  type Message,
  MessagePage,
  formatCharacterCount,
  messageMaxLength,
  messagePageMaxLimit,
  messagePageSize,
  MessageSent,
  SendMessageRequest,
} from "@zeke/shared";
import { ByteSize, DateTime, Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Conversations } from "./Conversations.ts";
import { answerFailures, decodeJsonBody, privateResponse } from "./jsonRoutes.ts";
import { Messages } from "./Messages.ts";
import { signedInAccess, signedInMember } from "./signedInRequests.ts";
import { tellMessageSent } from "./tellRooms.ts";

/**
 * The message routes, under `/api/workspaces/<id>/channels/<channelId>`;
 * `routeChannels` in `channelRoutes.ts` hands them `messages`.
 *
 * - `POST messages` with `{ "clientMessageId": "<uuid>", "text": "…" }`:
 *   answers `MessageSent`. Sending the same `clientMessageId` again answers
 *   the message already saved. Every message sent is a written one: other
 *   fields in the body are ignored, so no request can write a
 *   conversation's history line.
 * - `GET messages`, `GET messages?before=<sequence>` and
 *   `GET messages?after=<sequence>`, each with an optional `limit`: answer
 *   a `MessagePage`. `messagesBeforePath` and `messagesAfterPath` in
 *   `@zeke/shared` build these.
 * - `GET /api/workspaces/<id>/channel-sequences` (no channel in the path,
 *   no query): answers `ChannelSequences`, the latest sequence of each
 *   channel the person is in and each conversation in their list, so the
 *   desktop app learns which moved on in one request after a reconnect,
 *   and, from `Conversations.unlisted`, the conversations with an entry
 *   that they can still reach out of their list
 *   (`unlistedConversationIds`). It checks sign-in, then
 *   `Workspaces.memberOf`, so a person who is not a member, or a guest
 *   whose end date passed, gets the one `WorkspaceNotFound`.
 *
 * Both check in the channel routes' order: sign-in, `Workspaces.memberOf`,
 * `Channels.accessTo`, then the body or the query, then the rule inside
 * the operation. So a person who may not see the channel gets the one
 * `ChannelNotFound` answer whatever they sent.
 *
 * After a send, the workspace's room is told the channel's latest sequence
 * (`tellRooms.ts`), never the text.
 *
 * The text of a message is never logged, here or below: an invalid body is
 * answered with a fixed message that does not repeat it.
 */

const encodeMessagePage = HttpServerResponse.schemaJson(MessagePage);
const encodeChannelSequences = HttpServerResponse.schemaJson(ChannelSequences);
const encodeMessageSent = HttpServerResponse.schemaJson(MessageSent);

/**
 * The most body bytes a message may take. A text holds at most
 * `messageMaxLength` (10,000) UTF-16 code units, and JSON may write each as
 * a six-byte `\uXXXX` escape: 60,000 bytes, plus the id and the field
 * names. 64 KiB covers the longest valid message however it is written.
 */
const maxMessageBodySize = ByteSize.kibibytes(64);

const invalidSendRequest = new InvalidWorkspaceRequest({
  message: `Send JSON like { "clientMessageId": "<a new random uuid>", "text": "…" } with a text of 1 to ${formatCharacterCount(messageMaxLength)} characters that is not only whitespace and holds no NUL character or lone surrogate.`,
});

const invalidPageRequest = new InvalidWorkspaceRequest({
  message: `Ask for the newest messages with no query, or add before=<a sequence of 1 or more> or after=<a sequence of 0 or more>, not both, and optionally limit=<1 to ${messagePageMaxLimit}>. Each is a whole number given at most once, and nothing else may be in the query.`,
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
    const sent = yield* (yield* Messages).send(access, body);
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
 * The route for `method` on `…/channels/<channelId>/messages`, with its
 * failures answered, or `undefined` when there is none. `rawChannelId` is
 * already percent-decoded, and not yet checked.
 */
export const routeMessages = (method: string, rawWorkspaceId: string, rawChannelId: string) => {
  if (method === "GET") return answerFailures(listMessages(rawWorkspaceId, rawChannelId));
  if (method === "POST") return answerFailures(sendMessage(rawWorkspaceId, rawChannelId));
  return undefined;
};
