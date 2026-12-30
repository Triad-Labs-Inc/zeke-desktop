import type { ChannelAccess, ChannelMessagePage, PageBy, WorkspaceMember } from "@zeke/db";
import {
  ChannelReadPosition,
  ChannelSequences,
  ChannelUnreadPosition,
  EditMessageRequest,
  InvalidWorkspaceRequest,
  MarkChannelReadRequest,
  MarkChannelUnreadRequest,
  MarkThreadReadRequest,
  MessageChanges,
  messageChangesMaxLimit,
  MessageDeleted,
  MessageEdited,
  MessagePage,
  MessageReactionChanged,
  ReactingTooFast,
  formatCharacterCount,
  maxFilesPerMessage,
  messageMaxLength,
  messagePageMaxLimit,
  messagePageSize,
  MessageSent,
  SendMessageRequest,
  SentMessageFound,
  SlackSyncRetried,
  ThreadPage,
  ThreadReadPosition,
  ClientMessageId,
} from "@zeke/shared/Server";
import { mentionClaimsOf } from "@zeke/shared/mentionClaims";
import { maxReactionEmojiLength, reactionOf } from "@zeke/shared/reactionEmoji";
import { ByteSize, Effect, Schema } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Conversations } from "./Conversations.ts";
import { removeFilesInBackground } from "./files/fileRemoval.ts";
import { readLinkPreviewsLater, routeLinkPreviews } from "./linkPreviewRoutes.ts";
import {
  answerFailures,
  decodeJsonBody,
  decodeSegment,
  privateResponse,
  requireJsonContentType,
} from "./jsonRoutes.ts";
import { Messages, moderatorDeleteRefusals } from "./Messages.ts";
import { readAnswerByPosition, readQueryNames, toMessage } from "./messageWire.ts";
import { Push } from "./Push.ts";
import { Rooms } from "./Rooms.ts";
import { signedInAccess, signedInMember, signedInMemberAndChannel } from "./signedInRequests.ts";
import {
  tellChannelRead,
  tellChannelUnread,
  tellMessageDeleted,
  tellMessageEdited,
  tellMessageSent,
  tellReactionChanged,
  tellSlackChangedAfter,
  tellSlackSyncChanged,
} from "./tellRooms.ts";
import { tellMessageDraftChanged, tellThreadRead } from "./tellOwnRooms.ts";
import { Slack } from "./Slack.ts";
import { routeSlackFiles } from "./slackFileRoutes.ts";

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
 *   reply or a history line is 403 `ReplyNotAllowed`. With
 *   `"fileIds": [...]` (at most `maxFilesPerMessage`, each once) the
 *   sender's own completed uploads for this channel are sent with it, in
 *   that order (`fileRoutes.ts`), and the text may be empty; a file id
 *   that is not one is the one 404 `FileNotFound`, one still uploading
 *   409 `FileNotReady`, and nothing is sent. A retry answers the message
 *   saved, with its files. With `"draftId"`, that draft of the sender ends
 *   with the send (`draftRoutes.ts`).
 * - `GET messages` and `GET messages?before=<sequence>`, and
 *   `GET messages?after=<sequence>`, each with an optional `limit`: answer
 *   a `MessagePage`. The first two hold main-list messages only (no plain
 *   replies), the third every message. `messagesBeforePath` and
 *   `messagesAfterPath` in `@zeke/shared` build these. Each carries the
 *   channel's `latestChange`, read before the messages.
 * - `GET messages?changedAfter=<change>`, with an optional `limit` (1 to
 *   `messageChangesMaxLimit`, which is also the default): answers
 *   `MessageChanges`, the messages changed (edited) after that change
 *   number, in change order, built by `messagesChangedAfterPath`. Whoever
 *   can read the channel may ask.
 * - `PATCH messages/<messageId>` with `{ "text": "…" }`: replaces the
 *   message's text, for its author only, and answers `MessageEdited` with
 *   the message as saved. The text is checked as a send's (a blank text is
 *   a 400), after the channel check. A message id that is not a uuid or
 *   not a message of this channel is the one 404 `MessageNotFound`, the
 *   same body as for a reply's parent; someone else's message (owners and
 *   admins included) or a history line is 403 `WorkspaceActionNotAllowed`
 *   with one of `editRefusals`' sentences; the author no longer in the
 *   channel gets the send's 403 "join first", and in a one-to-one whose
 *   other person left, 403 `ConversationPersonGone`; but the author's
 *   message that already holds this very text is answered before those
 *   two, as a send's retry is. An empty text is a 400 for a message
 *   with no file; a message with files may lose its text, and an edit
 *   never changes its files. A text with
 *   `<!here>` in a channel asks the room who is online first, as a send
 *   does. After an edit that changed the text, and again after a same
 *   text for a message edited before (a retry), the room hears
 *   `MessagesChanged` for the message's latest change, never the text.
 * - `DELETE messages/<messageId>`, with no body but `content-type:
 *   application/json` (the body is never read): deletes the message, for
 *   its author, and in a channel (never a conversation) for an owner or
 *   admin, and answers `MessageDeleted` with the rows it changed (the
 *   tombstone, and for a reply its parent's new summary). A message id that
 *   is not a uuid, not a message of this channel or already deleted is the
 *   one 404 `MessageNotFound`; someone else's message for anyone else, or
 *   a history line, is 403 `WorkspaceActionNotAllowed` with one of
 *   `deleteRefusals`' sentences. Its author may delete it even when they
 *   can no longer post there. The room then hears `MessagesChanged`, and
 *   its files' bytes and rows are removed in the background
 *   (`files/fileRemoval.ts`); no download serves them from the delete on.
 * - `PUT messages/<messageId>/reactions/<emoji>` and `DELETE` the same
 *   path, with no body but `content-type: application/json` (the body is
 *   never read, as for a delete): add
 *   or take back the person's reaction, idempotently, and answer
 *   `MessageReactionChanged` with the message as it is now. `<emoji>` is
 *   percent-encoded; decoded, it must be one RGI emoji
 *   (`reactionEmojiOf`), stored in its canonical form, or a custom emoji
 *   by its name, `:name:` (`reactionOf`), else 400 (checked after the
 *   channel and before the message). A custom emoji new to the message
 *   whose name the workspace has no emoji for is 404
 *   `CustomEmojiNotFound`; one the message carries already may always be
 *   added, so it counts with the others. A message id that is not a
 *   uuid, not a message of this channel or deleted (also a tombstone
 *   still shown for its thread) is the one 404 `MessageNotFound`; a
 *   history line is 403 `WorkspaceActionNotAllowed`; someone who may not
 *   post there gets the send's refusals; a new emoji on a message that
 *   carries `maxReactionsPerMessage` already is 409 `TooManyReactions`.
 *   Before the write the room counts the request (`Rooms.admitReaction`,
 *   one call to the room per reaction; a room that cannot answer within a
 *   second refuses, one on code from before the limit admits): past
 *   `reactionToggleLimit` per `reactionToggleWindowSeconds` for the
 *   person in the workspace, 429 `ReactingTooFast`, checked after the
 *   emoji and before the message.
 *   Only a request that changed something tells the room
 *   `MessagesChanged`, with the change the message took; a reaction added
 *   to someone else's message also tells its author `MessageReacted`, in
 *   the same command (`tellReactionChanged`).
 * - In a channel synced with Slack (`slackOutbound.ts` in `@zeke/db`), a
 *   send, an edit, a delete and a reaction need the person's own
 *   connected Slack account (403 `SlackAccountNeeded`), a text at most
 *   `slackTextMaxLength` (400 `SlackTextTooLong`), and nobody deletes another's message
 *   there; each write's job to Slack is handed to the live queue after
 *   the commit (`Slack.sendToSlack`). `POST messages/<messageId>/slack-retry`,
 *   with no body but `content-type: application/json`: Try again for what
 *   the person wrote about it that did not reach Slack; answers
 *   `SlackSyncRetried`, and the room hears the message's new change.
 * - `GET messages/<messageId>/slack-files/<position>/download`: a Slack
 *   file left in Slack, streamed from Slack and stored nowhere
 *   (`slackFileRoutes.ts`).
 * - `GET sent-messages/<clientMessageId>` (beside `messages`): the person's
 *   own message with that id, `null` for none, as `SentMessageFound`. An app
 *   whose send got no answer learns here whether it arrived. Whoever can
 *   read the channel may ask, archived or not. An id that is not a uuid is
 *   a 400.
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
 * - `POST unread` with `{ "messageId": "<uuid>", "markId": "<uuid>" }`:
 *   moves the person's read position to just before that message, back
 *   or forward, and answers `ChannelUnreadPosition` with the position
 *   stored and the server's counts from it. The message is looked up in
 *   this channel: one that is not a written, undeleted main-list message
 *   of it is the one 404 `MessageNotFound`. Someone not in the channel
 *   gets 403 `WorkspaceActionNotAllowed`. The person's own connections
 *   then hear `ChannelUnread`. Both carry `markId` back, stored nowhere,
 *   so the app that sent it knows the two as one mark. Nothing is marked
 *   in Slack.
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
 * After a send, an edit or a delete, the workspace's room is told the
 * channel's latest sequence or change (`tellRooms.ts`), never the text. A text with `<!here>` in a channel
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
const encodeSentMessageFound = HttpServerResponse.schemaJson(SentMessageFound);
const encodeThreadPage = HttpServerResponse.schemaJson(ThreadPage);
const encodeChannelReadPosition = HttpServerResponse.schemaJson(ChannelReadPosition);
const encodeChannelUnreadPosition = HttpServerResponse.schemaJson(ChannelUnreadPosition);
const encodeThreadReadPosition = HttpServerResponse.schemaJson(ThreadReadPosition);
const encodeMessageEdited = HttpServerResponse.schemaJson(MessageEdited);
const encodeMessageDeleted = HttpServerResponse.schemaJson(MessageDeleted);
const encodeMessageChanges = HttpServerResponse.schemaJson(MessageChanges);
const encodeMessageReactionChanged = HttpServerResponse.schemaJson(MessageReactionChanged);
const encodeSlackSyncRetried = HttpServerResponse.schemaJson(SlackSyncRetried);

/**
 * The most body bytes a message may take. A text holds at most
 * `messageMaxLength` (10,000) UTF-16 code units, and JSON may write each as
 * a six-byte `\uXXXX` escape: 60,000 bytes, plus the id and the field
 * names. 64 KiB covers the longest valid message however it is written.
 */
const maxMessageBodySize = ByteSize.kibibytes(64);

const invalidSendRequest = new InvalidWorkspaceRequest({
  message: `Send JSON like { "clientMessageId": "<a new random uuid>", "text": "…" } with a text of 1 to ${formatCharacterCount(messageMaxLength)} characters that is not only whitespace and holds no NUL character or lone surrogate. For a reply, add "parentMessageId": "<uuid>", and "alsoInChannel": true to show it in the channel too; "alsoInChannel" needs a parent. To send files, add "fileIds": ["<uuid>", …], at most ${maxFilesPerMessage}, each once; then the text may be empty.`,
});

const invalidEditRequest = new InvalidWorkspaceRequest({
  message: `Send JSON like { "text": "…" } with a text of at most ${formatCharacterCount(messageMaxLength)} characters that holds no NUL character or lone surrogate, and is not only whitespace unless the message has files.`,
});

const reactingTooFast = new ReactingTooFast({
  message: "You are reacting too fast. Try again in a moment.",
});

const invalidReactionRequest = new InvalidWorkspaceRequest({
  message:
    "Name the reaction as exactly one emoji, percent-encoded in the path, and send the request with the header content-type: application/json.",
});

/**
 * The longest raw path segment read as an emoji: every UTF-16 code unit of
 * the longest emoji allowed, percent-encoded as up to four bytes of three
 * characters each. A longer segment is refused before it is decoded.
 */
const maxRawEmojiSegmentLength = maxReactionEmojiLength * 12;

const invalidPageRequest = new InvalidWorkspaceRequest({
  message: `Ask for the newest messages with no query, or add before=<a sequence of 1 or more> or after=<a sequence of 0 or more>, not both, and optionally limit=<1 to ${messagePageMaxLimit}>; or ask by position with positions=1 alone, or with beforePosition=<a position of 1 or more> or afterPosition=<a position of 0 or more>, not both, and optionally limit=<1 to ${messagePageMaxLimit}>, never with before or after; or ask for the changed messages with changedAfter=<a change of 0 or more>, optionally positions=1, and optionally limit=<1 to ${messageChangesMaxLimit}>. Each is a whole number given at most once (positions only as 1), and nothing else may be in the query.`,
});

const invalidThreadRequest = new InvalidWorkspaceRequest({
  message: `Ask for the newest replies with no query, or add before=<a sequence of 1 or more>, and optionally limit=<1 to ${messagePageMaxLimit}> and positions=1. Each is a whole number given at most once (positions only as 1), and nothing else may be in the query.`,
});

/**
 * The page a `GET` asks for: before a sequence or position (the newest
 * page when none), after one, or the messages changed after a change
 * number; `by` says whether it is asked by position
 * (`messagesByPositionPath` in `@zeke/shared`).
 */
type PageQuery =
  | {
      readonly direction: "before";
      readonly before: number | undefined;
      readonly limit: number;
      readonly by: PageBy;
    }
  | {
      readonly direction: "after";
      readonly after: number;
      readonly limit: number;
      readonly by: PageBy;
    }
  | {
      readonly direction: "changed";
      readonly changedAfter: number;
      readonly limit: number;
      readonly by: PageBy;
    };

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

/** A `limit` of 1 to `maximum`, `fallback` when missing; `undefined` when it breaks a rule. */
const readLimit = (raw: string | null, fallback: number, maximum: number) => {
  const limit = raw === null ? fallback : readWholeNumber(raw);
  return limit === undefined || limit < 1 || limit > maximum ? undefined : limit;
};

/**
 * The page the query asks for, or `undefined` when the query breaks a
 * rule (see `invalidPageRequest`). Nothing is cut down to fit: a `limit`
 * of 0 or over the maximum is refused, so the bound shows. A position and
 * a sequence never mix: `beforePosition`, `afterPosition` and
 * `positions=1` are refused beside `before` or `after`.
 */
const readPageQuery = (query: URLSearchParams): PageQuery | undefined => {
  const names = readQueryNames(query, [
    "before",
    "after",
    "changedAfter",
    "limit",
    "positions",
    "beforePosition",
    "afterPosition",
  ]);
  if (names === undefined) {
    return undefined;
  }
  const rawBeforePosition = query.get("beforePosition");
  const rawAfterPosition = query.get("afterPosition");
  const byPosition = rawBeforePosition !== null || rawAfterPosition !== null;
  const rawChangedAfter = query.get("changedAfter");
  if (rawChangedAfter !== null) {
    if (query.has("before") || query.has("after") || byPosition) {
      return undefined;
    }
    const changesLimit = readLimit(
      query.get("limit"),
      messageChangesMaxLimit,
      messageChangesMaxLimit,
    );
    const changedAfter = readWholeNumber(rawChangedAfter);
    return changedAfter === undefined || changesLimit === undefined
      ? undefined
      : {
          direction: "changed",
          changedAfter,
          limit: changesLimit,
          by: names.positions ? "position" : "sequence",
        };
  }
  const limit = readLimit(query.get("limit"), messagePageSize, messagePageMaxLimit);
  if (limit === undefined) {
    return undefined;
  }
  if (byPosition || names.positions) {
    if (query.has("before") || query.has("after")) {
      return undefined;
    }
    if (rawBeforePosition !== null && rawAfterPosition !== null) {
      return undefined;
    }
    if (rawAfterPosition !== null) {
      const after = readWholeNumber(rawAfterPosition);
      return after === undefined ? undefined : { direction: "after", after, limit, by: "position" };
    }
    if (rawBeforePosition === null) {
      return { direction: "before", before: undefined, limit, by: "position" };
    }
    const before = readWholeNumber(rawBeforePosition);
    return before === undefined || before < 1
      ? undefined
      : { direction: "before", before, limit, by: "position" };
  }
  const rawBefore = query.get("before");
  const rawAfter = query.get("after");
  if (rawBefore !== null && rawAfter !== null) {
    return undefined;
  }
  if (rawAfter !== null) {
    const after = readWholeNumber(rawAfter);
    return after === undefined ? undefined : { direction: "after", after, limit, by: "sequence" };
  }
  if (rawBefore === null) {
    return { direction: "before", before: undefined, limit, by: "sequence" };
  }
  const before = readWholeNumber(rawBefore);
  return before === undefined || before < 1
    ? undefined
    : { direction: "before", before, limit, by: "sequence" };
};

/**
 * The thread page a `GET` of replies asks for: an optional `before` (a
 * sequence: a thread keeps its sequence cursor), `limit` and
 * `positions=1`. `undefined` when the query breaks a rule.
 */
const readThreadQuery = (query: URLSearchParams) => {
  const names = readQueryNames(query, ["before", "limit", "positions"]);
  const limit = readLimit(query.get("limit"), messagePageSize, messagePageMaxLimit);
  if (names === undefined || limit === undefined) {
    return undefined;
  }
  const by: PageBy = names.positions ? "position" : "sequence";
  const rawBefore = query.get("before");
  if (rawBefore === null) {
    return { before: undefined, limit, by };
  }
  const before = readWholeNumber(rawBefore);
  return before === undefined || before < 1 ? undefined : { before, limit, by };
};

/**
 * Whether a request asks its answer by position: `positions=1` in its
 * query (a send's `POST`, `channel-sequences`). By sequence otherwise,
 * exactly as before positions.
 */
const asksByPosition = (query: URLSearchParams) => query.get("positions") === "1";

const messagePageResponse = (page: ChannelMessagePage, byPosition: boolean) =>
  encodeMessagePage(
    {
      _tag: "MessagePage",
      messages: page.messages.map((message) => toMessage(message, byPosition)),
      latestSequence: page.latestSequence,
      latestChange: page.latestChange,
      ...(byPosition && page.latestPosition !== undefined
        ? { latestPosition: page.latestPosition }
        : {}),
      hasMore: page.hasMore,
    },
    privateResponse,
  );

/**
 * Hands the job a write just saved, in a channel synced with Slack, to the
 * live queue, which posts it as its author (`slack/slackOutbound.ts`).
 * Never fails: a job not sent waits for the hourly sweep.
 */
const sendToSlack = (jobId: string | undefined) =>
  jobId === undefined
    ? Effect.void
    : Effect.gen(function* () {
        yield* (yield* Slack).sendToSlack([jobId]);
      });

/** `POST /api/workspaces/<id>/channels/<channelId>/messages`. */
const sendMessage = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const byPosition = asksByPosition(new URL(request.originalUrl).searchParams);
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
      fileIds: body.fileIds ?? [],
      draftId: body.draftId,
      sentByAgent: body.sentByAgent,
    });
    yield* tellMessageSent(access, sent);
    if (body.draftId !== undefined && sent.draftEnded) {
      // On a retry too: the notice of the first try may have been lost.
      yield* tellMessageDraftChanged(access, body.draftId, null);
    }
    yield* (yield* Push).messageSent(access, sent);
    yield* sendToSlack(sent.slackJobId);
    if (sent.slackJobId !== undefined) {
      // In a channel auto-sync made, this may end its Undo (the tab's `canUndo`).
      yield* tellSlackChangedAfter((yield* Slack).zekeWroteIn(access));
    }
    yield* readLinkPreviewsLater(access, sent.message);
    return yield* encodeMessageSent(
      {
        _tag: "MessageSent",
        message: toMessage(sent.message, byPosition),
        latestSequence: sent.latestSequence,
        ...(byPosition ? { latestPosition: sent.latestPosition } : {}),
      },
      privateResponse,
    );
  });

/**
 * `PATCH /api/workspaces/<id>/channels/<channelId>/messages/<messageId>`,
 * optionally `?positions=1`.
 */
const editMessage = (rawWorkspaceId: string, rawChannelId: string, rawMessageId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const byPosition = yield* readAnswerByPosition;
    const body = yield* decodeJsonBody(EditMessageRequest, invalidEditRequest, {
      maxBodySize: maxMessageBodySize,
    });
    // As for a send: the room is asked only for `<!here>` in a channel.
    const asksHere = access.kind === "channel" && mentionClaimsOf(body.text).here;
    const onlineUserIds = asksHere ? yield* (yield* Rooms).onlineUsers(access.workspaceId) : [];
    const edited = yield* (yield* Messages).edit(access, {
      messageId: rawMessageId,
      text: body.text,
      editId: body.editId,
      onlineUserIds,
    });
    yield* tellMessageEdited(access, edited);
    yield* sendToSlack(edited.slackJobId);
    if (edited.changed) {
      yield* readLinkPreviewsLater(access, edited.message);
    }
    return yield* encodeMessageEdited(
      { _tag: "MessageEdited", message: toMessage(edited.message, byPosition) },
      privateResponse,
    );
  });

/**
 * A delete, and for an owner's or admin's delete of another's message in
 * a channel synced with Slack that answers `inSlackFirst`, the delete in
 * Slack first, in this request (`Slack.deleteForModerator`), then in Zeke
 * with `deletedInSlack`: Zeke never removes a message from Zeke alone
 * while it is in Slack, and a refusal from Slack leaves it everywhere.
 * Should the second ask want Slack again (where the map holds it moved
 * meanwhile), it is refused as on its way: nothing is deleted in Zeke.
 */
const removeMessage = (member: WorkspaceMember, access: ChannelAccess, messageId: string) =>
  Effect.gen(function* () {
    const messages = yield* Messages;
    const first = yield* messages.remove(access, { messageId });
    if (first.kind === "deleted") {
      return first;
    }
    yield* (yield* Slack).deleteForModerator(member, first.plan);
    const after = yield* messages.remove(access, { messageId, deletedInSlack: first.plan });
    if (after.kind === "deleted") {
      return after;
    }
    return yield* moderatorDeleteRefusals.onItsWay;
  });

/**
 * `DELETE /api/workspaces/<id>/channels/<channelId>/messages/<messageId>`,
 * optionally `?positions=1`.
 */
const deleteMessage = (rawWorkspaceId: string, rawChannelId: string, rawMessageId: string) =>
  Effect.gen(function* () {
    const { member, access } = yield* signedInMemberAndChannel(rawWorkspaceId, rawChannelId);
    const byPosition = yield* readAnswerByPosition;
    yield* requireJsonContentType;
    const deleted = yield* removeMessage(member, access, rawMessageId);
    if (deleted.alreadyDeleted !== true) {
      yield* tellMessageDeleted(access, deleted);
    }
    yield* sendToSlack(deleted.slackJobId);
    // Its files' bytes, then their rows, after the commit and in the background.
    yield* removeFilesInBackground(deleted.removedFiles);
    return yield* encodeMessageDeleted(
      {
        _tag: "MessageDeleted",
        messages: deleted.messages.map((message) => toMessage(message, byPosition)),
        change: deleted.change,
      },
      privateResponse,
    );
  });

/**
 * `PUT` (`on`) or `DELETE` (not `on`)
 * `/api/workspaces/<id>/channels/<channelId>/messages/<messageId>/reactions/<emoji>`,
 * optionally `?positions=1`.
 * `rawEmoji` is the segment as the path holds it, not yet decoded.
 */
const setReaction = (
  rawWorkspaceId: string,
  rawChannelId: string,
  rawMessageId: string,
  rawEmoji: string,
  on: boolean,
) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const byPosition = yield* readAnswerByPosition;
    yield* requireJsonContentType.pipe(Effect.mapError(() => invalidReactionRequest));
    const emoji =
      rawEmoji.length > maxRawEmojiSegmentLength ? null : reactionOf(decodeSegment(rawEmoji));
    if (emoji === null) {
      return yield* invalidReactionRequest;
    }
    if (!(yield* (yield* Rooms).admitReaction(access.workspaceId, access.userId))) {
      return yield* reactingTooFast;
    }
    const set = yield* (yield* Messages).react(access, { messageId: rawMessageId, emoji, on });
    if (set.change !== null) {
      const reaction = { emoji, added: on, message: set.message };
      yield* tellReactionChanged(access, set.change, reaction);
      yield* (yield* Push).reactionChanged(access, reaction);
    }
    yield* sendToSlack(set.slackJobId);
    return yield* encodeMessageReactionChanged(
      { _tag: "MessageReactionChanged", message: toMessage(set.message, byPosition) },
      privateResponse,
    );
  });

/**
 * `POST /api/workspaces/<id>/channels/<channelId>/messages/<messageId>/slack-retry`,
 * with no body but `content-type: application/json`: Try again for what
 * the person wrote about the message that did not reach Slack. Answers
 * `SlackSyncRetried`; the room hears the message's new change, so the
 * person's apps read the line gone.
 */
const retrySlack = (rawWorkspaceId: string, rawChannelId: string, rawMessageId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    yield* requireJsonContentType;
    const retried = yield* (yield* Messages).retrySlack(access, { messageId: rawMessageId });
    if (retried.change !== null) {
      yield* tellSlackSyncChanged(access, retried.change);
    }
    yield* (yield* Slack).sendToSlack(retried.ids);
    return yield* encodeSlackSyncRetried(
      { _tag: "SlackSyncRetried", queued: retried.ids.length },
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
    const byPosition = query.by === "position";
    if (query.direction === "changed") {
      const changes = yield* messages.listChangedAfter(access, {
        changedAfter: query.changedAfter,
        limit: query.limit,
      });
      return yield* encodeMessageChanges(
        {
          _tag: "MessageChanges",
          // The link's line never changes, so it is never here.
          messages: changes.messages.map((message) => toMessage(message, byPosition)),
          latestChange: changes.latestChange,
          hasMore: changes.hasMore,
        },
        privateResponse,
      );
    }
    const page =
      query.direction === "after"
        ? yield* messages.listAfter(access, {
            after: query.after,
            limit: query.limit,
            by: query.by,
          })
        : yield* messages.listBefore(access, {
            before: query.before,
            limit: query.limit,
            by: query.by,
          });
    return yield* messagePageResponse(page, byPosition);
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
      by: query.by,
    });
    const byPosition = query.by === "position";
    return yield* encodeThreadPage(
      {
        _tag: "ThreadPage",
        parent: toMessage(page.parent, byPosition),
        replies: page.replies.map((message) => toMessage(message, byPosition)),
        latestSequence: page.latestSequence,
        latestChange: page.latestChange,
        ...(byPosition && page.latestPosition !== undefined
          ? { latestPosition: page.latestPosition }
          : {}),
        hasMore: page.hasMore,
      },
      privateResponse,
    );
  });

const isClientMessageId = Schema.is(ClientMessageId);
const invalidSentMessageRequest = new InvalidWorkspaceRequest({
  message: "Ask with the clientMessageId of a message you sent, a uuid.",
});

/** `GET /api/workspaces/<id>/channels/<channelId>/sent-messages/<clientMessageId>`. */
const findSentMessage = (rawWorkspaceId: string, rawChannelId: string, clientMessageId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    if (!isClientMessageId(clientMessageId)) return yield* invalidSentMessageRequest;
    const message = yield* (yield* Messages).findSent(access, clientMessageId);
    return yield* encodeSentMessageFound(
      { _tag: "SentMessageFound", message: message === null ? null : toMessage(message, false) },
      privateResponse,
    );
  });

/** The route for `method` on `…/channels/<channelId>/sent-messages/<clientMessageId>`, or `undefined`. */
export const routeSentMessage = (
  method: string,
  rawWorkspaceId: string,
  rawChannelId: string,
  clientMessageId: string,
) =>
  method === "GET"
    ? answerFailures(findSentMessage(rawWorkspaceId, rawChannelId, clientMessageId))
    : undefined;

const invalidMarkReadRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "sequence": <a whole number of 0 or more> }.',
});

/**
 * `POST /api/workspaces/<id>/channels/<channelId>/read`. A position that
 * moved sends the person's phones their new badge (`Push.readMoved`). Its
 * one statement also says whether the channel may need a read mark in Slack; only then
 * one queue message of ids goes (`Slack.markReadInSlack`, which never
 * fails, as a write's job does), which the live queue's consumer checks
 * again and coalesces per person and channel (`slack/slackReadMarks.ts`).
 */
const markChannelRead = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const body = yield* decodeJsonBody(MarkChannelReadRequest, invalidMarkReadRequest);
    const { lastReadSequence, moved, slackReadMark } = yield* (yield* Messages).markRead(
      access,
      body.sequence,
    );
    yield* tellChannelRead(access, lastReadSequence);
    if (moved) {
      yield* (yield* Push).readMoved(access.userId);
    }
    if (slackReadMark) {
      yield* (yield* Slack).markReadInSlack({
        workspaceId: access.workspaceId,
        channelId: access.channelId,
        userId: access.userId,
      });
    }
    return yield* encodeChannelReadPosition(
      { _tag: "ChannelReadPosition", channelId: access.channelId, lastReadSequence },
      privateResponse,
    );
  });

const invalidMarkUnreadRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "messageId": "<uuid>", "markId": "<uuid>" }.',
});

/** `POST /api/workspaces/<id>/channels/<channelId>/unread`. */
const markChannelUnread = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const body = yield* decodeJsonBody(MarkChannelUnreadRequest, invalidMarkUnreadRequest);
    const position = yield* (yield* Messages).markUnread(access, body.messageId);
    yield* tellChannelUnread(access, body.markId, position);
    // A mark from a message always moves the position (back, mostly).
    yield* (yield* Push).readMoved(access.userId);
    return yield* encodeChannelUnreadPosition(
      {
        _tag: "ChannelUnreadPosition",
        channelId: access.channelId,
        markId: body.markId,
        ...position,
      },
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

/** The route for `method` on `…/channels/<channelId>/unread`, or `undefined`. */
export const routeChannelUnread = (method: string, rawWorkspaceId: string, rawChannelId: string) =>
  method === "POST" ? answerFailures(markChannelUnread(rawWorkspaceId, rawChannelId)) : undefined;

/** The route for `method` on `…/channels/<channelId>/read`, or `undefined`. */
export const routeChannelRead = (method: string, rawWorkspaceId: string, rawChannelId: string) =>
  method === "POST" ? answerFailures(markChannelRead(rawWorkspaceId, rawChannelId)) : undefined;

const invalidSequencesRequest = new InvalidWorkspaceRequest({
  message: "Ask for the channels' latest sequences with no query, or with positions=1 alone.",
});

/** `GET /api/workspaces/<id>/channel-sequences`. */
const listChannelSequences = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = new URL(request.originalUrl).searchParams;
    const byPosition = asksByPosition(query);
    // Nothing else may be in the query: `positions=1` alone, or nothing.
    if ([...query.keys()].length !== (byPosition ? 1 : 0)) {
      return yield* invalidSequencesRequest;
    }
    const channels = yield* (yield* Messages).listSequences(member, {
      by: byPosition ? "position" : "sequence",
    });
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
  if (item === undefined && method === "PATCH") {
    return answerFailures(editMessage(rawWorkspaceId, rawChannelId, decodeSegment(rawMessageId)));
  }
  if (item === undefined && method === "DELETE") {
    return answerFailures(deleteMessage(rawWorkspaceId, rawChannelId, decodeSegment(rawMessageId)));
  }
  const [rawEmoji, ...beyondEmoji] = rest;
  if (
    item === "reactions" &&
    rawEmoji !== undefined &&
    beyondEmoji.length === 0 &&
    (method === "PUT" || method === "DELETE")
  ) {
    return answerFailures(
      setReaction(
        rawWorkspaceId,
        rawChannelId,
        decodeSegment(rawMessageId),
        rawEmoji,
        method === "PUT",
      ),
    );
  }
  if (item === "replies" && rest.length === 0 && method === "GET") {
    return answerFailures(
      listThreadReplies(rawWorkspaceId, rawChannelId, decodeSegment(rawMessageId)),
    );
  }
  if (item === "slack-files") {
    return routeSlackFiles(method, rawWorkspaceId, rawChannelId, decodeSegment(rawMessageId), rest);
  }
  if (item === "link-previews") {
    return routeLinkPreviews(
      method,
      rawWorkspaceId,
      rawChannelId,
      decodeSegment(rawMessageId),
      rest,
    );
  }
  if (item === "slack-retry" && rest.length === 0 && method === "POST") {
    return answerFailures(retrySlack(rawWorkspaceId, rawChannelId, decodeSegment(rawMessageId)));
  }
  if (item === "thread-read" && rest.length === 0 && method === "POST") {
    return answerFailures(
      markThreadRead(rawWorkspaceId, rawChannelId, decodeSegment(rawMessageId)),
    );
  }
  return undefined;
};
