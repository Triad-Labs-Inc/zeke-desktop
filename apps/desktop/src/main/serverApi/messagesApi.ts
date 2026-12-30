import {
  channelReadPath,
  ChannelReadPosition,
  ChannelSequences,
  channelSequencesPath,
  channelUnreadPath,
  ChannelUnreadPosition,
  EditMessageRequest,
  linkPreviewPicturePath,
  MarkChannelReadRequest,
  MarkChannelUnreadRequest,
  MarkThreadReadRequest,
  MessageChanges,
  MessageDeleted,
  MessageEdited,
  MessageLinkPreviewsChanged,
  MessagePage,
  messagePath,
  MessageReactionChanged,
  messageReactionPath,
  messagesAfterPath,
  messagesByPositionPath,
  messagesChangedAfterPath,
  MessageSent,
  removeLinkPreviewPath,
  SendMessageRequest,
  sendMessagePath,
  sentMessagePath,
  SentMessageFound,
  showLinkPreviewsPath,
  ThreadPage,
  threadReadPath,
  ThreadReadPosition,
  threadRepliesPath,
} from "@zeke/shared";
import type { LinkPreviewPicture } from "@zeke/shared/linkPreviewRules";
import { Effect, Schema } from "effect";
import {
  type PositionedPage,
  positionedPageOf,
  type PositionedThreadPage,
  positionedThreadPageOf,
} from "../cache/messageRuns.ts";
import {
  cannotReply,
  channelArchived,
  fileNotReady,
  noSuchChannel,
  noSuchFile,
  noSuchMessage,
  noSuchWorkspace,
  notAllowedOrInvalid,
  personGone,
  reactingTooFast,
  slackAccountNeeded,
  slackTextTooLong,
  tooManyReactions,
} from "../serverRefusals.ts";
import {
  bearer,
  bodylessJsonRequest,
  encodeBody,
  jsonRequest,
  type ServerApiTransport,
  unexpectedAnswer,
} from "./transport.ts";
import type {
  ChannelsCallFailure,
  DeleteMessageFailure,
  EditMessageFailure,
  FileBody,
  LinkPreviewChangeFailure,
  LinkPreviewPictureFailure,
  SendMessageFailure,
  SetReactionFailure,
  ThreadCallFailure,
} from "./types.ts";

const decodeMessagePage = Schema.decodeUnknownEffect(MessagePage);
const decodeThreadPage = Schema.decodeUnknownEffect(ThreadPage);

/** A page by position, or a failure for an older server's page (`positionedPageOf`). */
const decodePositionedPage = (body: unknown) =>
  decodeMessagePage(body).pipe(
    Effect.flatMap((page) => Effect.fromNullishOr(positionedPageOf(page))),
  );

/** A thread's page by position, or a failure for an older server's (`positionedThreadPageOf`). */
const decodePositionedThreadPage = (body: unknown) =>
  decodeThreadPage(body).pipe(
    Effect.flatMap((page) => Effect.fromNullishOr(positionedThreadPageOf(page))),
  );

const decodeChannelSequences = Schema.decodeUnknownEffect(ChannelSequences);
const decodeChannelReadPosition = Schema.decodeUnknownEffect(ChannelReadPosition);
const encodeMarkChannelRead = Schema.encodeEffect(MarkChannelReadRequest);
const decodeChannelUnreadPosition = Schema.decodeUnknownEffect(ChannelUnreadPosition);
const encodeMarkChannelUnread = Schema.encodeEffect(MarkChannelUnreadRequest);
const decodeThreadReadPosition = Schema.decodeUnknownEffect(ThreadReadPosition);
const encodeMarkThreadRead = Schema.encodeEffect(MarkThreadReadRequest);
const decodeSentMessageFound = Schema.decodeUnknownEffect(SentMessageFound);
const decodeMessageSent = Schema.decodeUnknownEffect(MessageSent);
const decodeMessageEdited = Schema.decodeUnknownEffect(MessageEdited);
const decodeMessageDeleted = Schema.decodeUnknownEffect(MessageDeleted);
const decodeMessageReactionChanged = Schema.decodeUnknownEffect(MessageReactionChanged);
const decodeMessageLinkPreviewsChanged = Schema.decodeUnknownEffect(MessageLinkPreviewsChanged);
const encodeEditMessage = Schema.encodeEffect(EditMessageRequest);
const decodeMessageChanges = Schema.decodeUnknownEffect(MessageChanges);
const encodeSendMessage = Schema.encodeEffect(SendMessageRequest);

export interface MessagesApi {
  /**
   * Sends a message, at `POST …/channels/<channelId>/messages?positions=1`.
   * Sending the same `clientMessageId` again answers the message already
   * saved. The answer's message carries its position, and the answer the
   * channel's largest (`latestPosition`); an older server's carries
   * neither, which `Messages` reads as a send it cannot place. A person
   * who sees a public channel without being in it gets
   * `WorkspaceActionNotAllowed`.
   */
  sendMessage(
    token: string,
    workspaceId: string,
    channelId: string,
    message: SendMessageRequest,
  ): Effect.Effect<MessageSent, SendMessageFailure>;

  /**
   * Edits the text of message `messageId`, at `PATCH
   * …/messages/<messageId>?positions=1`, and answers the message as
   * saved, with its `editedAt`, `change` and `position`.
   * The same text as saved answers the message as it is. `editId` is
   * the request's id, the same only when the same request is tried
   * again (see `messageEdits.ts`).
   */
  editMessage(
    token: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    text: string,
    editId: string,
  ): Effect.Effect<MessageEdited, EditMessageFailure>;

  /**
   * Deletes message `messageId` of the channel, with `DELETE
   * …/messages/<id>?positions=1` and no body, answered with the rows the
   * delete changed (`MessageDeleted`), each with its position. A message
   * already deleted answers 404 `MessageNotFound`, as one that never was.
   */
  deleteMessage(
    token: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ): Effect.Effect<MessageDeleted, DeleteMessageFailure>;

  /**
   * Adds (`on`) or takes back the person's reaction `emoji` on message
   * `messageId`, with `PUT` or `DELETE
   * …/messages/<id>/reactions/<emoji>?positions=1` and no body, answered
   * with the message as the server has it now, with its position
   * (`MessageReactionChanged`). Idempotent on the server: asking for what
   * is already so answers the message as it is.
   */
  setReaction(
    token: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    emoji: string,
    on: boolean,
  ): Effect.Effect<MessageReactionChanged, SetReactionFailure>;

  /**
   * The author's Remove preview of link `url` of message `messageId`
   * (`url` set), or Show previews (`url` `null`), at `POST
   * …/messages/<id>/link-previews/remove|show?positions=1`, answered with
   * the message as it is now, with its position
   * (`MessageLinkPreviewsChanged`). Asking for what is already so answers
   * the message as it is.
   */
  changeLinkPreviews(
    token: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    url: string | null,
  ): Effect.Effect<MessageLinkPreviewsChanged, LinkPreviewChangeFailure>;

  /**
   * Starts reading a picture of the preview at `position` of message
   * `messageId` (its page's image or its site's icon), at `GET
   * …/link-previews/<position>/<picture>`, as `readFile` does.
   */
  readLinkPreviewPicture(
    token: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    position: number,
    picture: LinkPreviewPicture,
  ): Effect.Effect<FileBody, LinkPreviewPictureFailure>;

  /**
   * The messages of a channel changed after change `changedAfter`, from
   * `GET …/channels/<channelId>/messages?changedAfter=…`, in change
   * order; `hasMore` says whether more changed after the last one. With
   * `positions`, each message carries its position (an older server's
   * do not: `lateMessagePlace` then adds none).
   */
  listMessagesChangedAfter(
    token: string,
    workspaceId: string,
    channelId: string,
    options: {
      readonly changedAfter: number;
      readonly limit?: number;
      readonly positions?: boolean;
    },
  ): Effect.Effect<MessageChanges, ChannelsCallFailure>;

  /**
   * A page of a channel's messages by position, from `GET
   * …/channels/<channelId>/messages?positions=1`: the newest page, the
   * page just before `beforePosition`, or every message just after
   * `afterPosition` (replies too), as the app draws a channel by time.
   * An older server's page, with no `latestPosition` or a message with
   * no position, fails as an unexpected answer (`positionedPageOf`), so
   * the load keeps the run and the cache as they were.
   */
  listMessagesByPosition(
    token: string,
    workspaceId: string,
    channelId: string,
    options:
      | { readonly beforePosition?: number; readonly limit?: number }
      | { readonly afterPosition: number; readonly limit?: number },
  ): Effect.Effect<PositionedPage, ChannelsCallFailure>;

  /**
   * The page of a channel's messages just after sequence `after`, from
   * `GET …/channels/<channelId>/messages?after=…`, to catch up from the
   * newest message the app has. `hasMore` says whether more come after it.
   */
  listMessagesAfter(
    token: string,
    workspaceId: string,
    channelId: string,
    options: { readonly after: number; readonly limit?: number },
  ): Effect.Effect<MessagePage, ChannelsCallFailure>;

  /**
   * A page of the thread of message `messageId`, from
   * `GET …/messages/<messageId>/replies?positions=1`: the newest replies,
   * or with `before` those just before that sequence (a thread's cursor
   * stays a sequence), and the parent, every message with its position.
   * An older server's page fails as an unexpected answer, as in
   * {@link listMessagesByPosition}.
   */
  listThreadReplies(
    token: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    options: { readonly before?: number; readonly limit?: number },
  ): Effect.Effect<PositionedThreadPage, ThreadCallFailure>;

  /**
   * The person's own message with `clientMessageId`, from
   * `GET …/sent-messages/<clientMessageId>`; `null` when none was ever saved.
   */
  findSentMessage(
    token: string,
    workspaceId: string,
    channelId: string,
    clientMessageId: string,
  ): Effect.Effect<SentMessageFound, ChannelsCallFailure>;

  /**
   * The latest sequence of each channel the token's person is in, in one
   * workspace, from `GET …/channel-sequences`: one request after a
   * reconnect, in place of one per channel. With `positions`, each
   * channel's largest position too (`latestPosition`).
   */
  listChannelSequences(
    token: string,
    workspaceId: string,
    options?: { readonly positions?: boolean },
  ): Effect.Effect<ChannelSequences, ChannelsCallFailure>;

  /**
   * Moves the token's person's read position in a channel forward to
   * `sequence`, at `POST …/channels/<channelId>/read`, and answers the
   * position the server now holds (never past the channel's latest
   * sequence). A 403 `WorkspaceActionNotAllowed` means the person is not
   * in the channel.
   */
  markChannelRead(
    token: string,
    workspaceId: string,
    channelId: string,
    sequence: number,
  ): Effect.Effect<ChannelReadPosition, ChannelsCallFailure>;

  /**
   * Marks a channel unread from message `messageId`, at
   * `POST …/channels/<channelId>/unread`: the read position moves to just
   * before it, and the answer carries the server's counts from there and
   * `markId`, which the room's `ChannelUnread` echo carries too. A
   * 403 `WorkspaceActionNotAllowed` means the person is not in the
   * channel; a 404 `MessageNotFound`, that the message is not one of the
   * channel's that can be unread.
   */
  markChannelUnread(
    token: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    markId: string,
  ): Effect.Effect<ChannelUnreadPosition, ThreadCallFailure>;

  /**
   * Moves the token's person's seen position in the thread of message
   * `messageId` forward to `sequence`, at
   * `POST …/messages/<messageId>/thread-read`, and answers the position
   * the server now holds (never past the thread's last reply sequence).
   * A 404 `MessageNotFound` means the message has no thread in this
   * channel.
   */
  markThreadRead(
    token: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    sequence: number,
  ): Effect.Effect<ThreadReadPosition, ThreadCallFailure>;
}

export const makeMessagesApi = ({
  sendReadingRefusals,
  openFileBody,
}: ServerApiTransport): MessagesApi => ({
  sendMessage: (token, workspaceId, channelId, message) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeSendMessage(message));
      return yield* sendReadingRefusals(
        sendMessagePath(workspaceId, channelId, { positions: true }),
        jsonRequest("POST", body, bearer(token)),
        [
          noSuchWorkspace,
          noSuchChannel,
          channelArchived,
          personGone,
          noSuchMessage,
          cannotReply,
          noSuchFile,
          fileNotReady,
          slackAccountNeeded,
          slackTextTooLong,
        ],
        decodeMessageSent,
      );
    }),

  editMessage: (token, workspaceId, channelId, messageId, text, editId) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeEditMessage({ text, editId }));
      return yield* sendReadingRefusals(
        messagePath(workspaceId, channelId, messageId, { positions: true }),
        jsonRequest("PATCH", body, bearer(token)),
        [
          noSuchWorkspace,
          noSuchChannel,
          channelArchived,
          personGone,
          noSuchMessage,
          slackAccountNeeded,
          slackTextTooLong,
        ],
        decodeMessageEdited,
      );
    }),

  deleteMessage: (token, workspaceId, channelId, messageId) =>
    sendReadingRefusals(
      messagePath(workspaceId, channelId, messageId, { positions: true }),
      bodylessJsonRequest("DELETE", bearer(token)),
      [noSuchWorkspace, noSuchChannel, noSuchMessage, slackAccountNeeded],
      decodeMessageDeleted,
    ),

  setReaction: (token, workspaceId, channelId, messageId, emoji, on) =>
    Effect.try({
      // `encodeURIComponent` throws on a lone surrogate; the IPC's rule
      // refuses one, and this keeps a throw a failure of the call, never
      // a defect that would leave the press waiting for ever.
      try: () => messageReactionPath(workspaceId, channelId, messageId, emoji, { positions: true }),
      catch: () => unexpectedAnswer,
    }).pipe(
      Effect.flatMap((path) =>
        sendReadingRefusals(
          path,
          bodylessJsonRequest(on ? "PUT" : "DELETE", bearer(token)),
          [
            noSuchWorkspace,
            noSuchChannel,
            channelArchived,
            personGone,
            noSuchMessage,
            tooManyReactions,
            reactingTooFast,
            slackAccountNeeded,
          ],
          decodeMessageReactionChanged,
        ),
      ),
    ),

  changeLinkPreviews: (token, workspaceId, channelId, messageId, url) =>
    sendReadingRefusals(
      url === null
        ? showLinkPreviewsPath(workspaceId, channelId, messageId, { positions: true })
        : removeLinkPreviewPath(workspaceId, channelId, messageId, { positions: true }),
      jsonRequest("POST", JSON.stringify(url === null ? {} : { url }), bearer(token)),
      [noSuchWorkspace, noSuchChannel, channelArchived, noSuchMessage],
      decodeMessageLinkPreviewsChanged,
    ),

  readLinkPreviewPicture: (token, workspaceId, channelId, messageId, position, picture) =>
    openFileBody(
      linkPreviewPicturePath(workspaceId, channelId, messageId, position, picture),
      token,
      [...notAllowedOrInvalid, noSuchWorkspace, noSuchChannel, noSuchFile],
    ),

  listMessagesChangedAfter: (token, workspaceId, channelId, options) =>
    sendReadingRefusals(
      messagesChangedAfterPath(workspaceId, channelId, options),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace, noSuchChannel],
      decodeMessageChanges,
    ),

  listMessagesAfter: (token, workspaceId, channelId, options) =>
    sendReadingRefusals(
      messagesAfterPath(workspaceId, channelId, options),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace, noSuchChannel],
      decodeMessagePage,
    ),

  listMessagesByPosition: (token, workspaceId, channelId, options) =>
    sendReadingRefusals(
      messagesByPositionPath(workspaceId, channelId, options),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace, noSuchChannel],
      decodePositionedPage,
    ),

  listThreadReplies: (token, workspaceId, channelId, messageId, options) =>
    sendReadingRefusals(
      threadRepliesPath(workspaceId, channelId, messageId, { ...options, positions: true }),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace, noSuchChannel, noSuchMessage],
      decodePositionedThreadPage,
    ),

  findSentMessage: (token, workspaceId, channelId, clientMessageId) =>
    sendReadingRefusals(
      sentMessagePath(workspaceId, channelId, clientMessageId),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace, noSuchChannel],
      decodeSentMessageFound,
    ),

  listChannelSequences: (token, workspaceId, options) =>
    sendReadingRefusals(
      channelSequencesPath(workspaceId, options),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace],
      decodeChannelSequences,
    ),

  markChannelRead: (token, workspaceId, channelId, sequence) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeMarkChannelRead({ sequence }));
      return yield* sendReadingRefusals(
        channelReadPath(workspaceId, channelId),
        jsonRequest("POST", body, bearer(token)),
        [noSuchWorkspace, noSuchChannel],
        decodeChannelReadPosition,
      );
    }),

  markChannelUnread: (token, workspaceId, channelId, messageId, markId) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeMarkChannelUnread({ messageId, markId }));
      return yield* sendReadingRefusals(
        channelUnreadPath(workspaceId, channelId),
        jsonRequest("POST", body, bearer(token)),
        [noSuchWorkspace, noSuchChannel, noSuchMessage],
        decodeChannelUnreadPosition,
      );
    }),

  markThreadRead: (token, workspaceId, channelId, messageId, sequence) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeMarkThreadRead({ sequence }));
      return yield* sendReadingRefusals(
        threadReadPath(workspaceId, channelId, messageId),
        jsonRequest("POST", body, bearer(token)),
        [noSuchWorkspace, noSuchChannel, noSuchMessage],
        decodeThreadReadPosition,
      );
    }),
});
