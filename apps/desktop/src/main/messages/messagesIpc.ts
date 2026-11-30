import {
  AccountId,
  ChannelId,
  ClientMessageId,
  MessageId,
  type MessageSendAnswerEncoded,
  MessageText,
  type MessagesViewEncoded,
  SendReplyRequest,
  WorkspaceId,
} from "@zeke/shared";
import { goneDeleteBatch } from "@zeke/shared/unsentMessages";
import { linkUrlMaxLength } from "@zeke/shared/messageLinks";
import { reactionEmojiOf } from "@zeke/shared/reactionEmoji";
import { Effect, Option, Schema } from "effect";
import { IpcChannel, type MessagesChannel } from "../../ipc.ts";
import { Messages } from "./Messages.ts";

/**
 * The main process's answers to the window's messages requests, without
 * Electron: `index.ts` registers each with `ipcMain.handle`, and tests call
 * them directly.
 *
 * The window is not trusted. Its arguments are decoded before use; a bad
 * one changes nothing. Every answer is the encoded `MessagesView`, except
 * a send's, which also says what became of the message. A log line here
 * never repeats what the window sent: it may be a message's text.
 */

/** The channel an action is for: the one on screen, as the view names it. */
const onChannel = { accountId: AccountId, workspaceId: WorkspaceId, channelId: ChannelId };

const decodeChannel = Schema.decodeUnknownOption(Schema.Struct(onChannel));
/** A message to send; with `reply`, a reply in the thread open in that channel. */
const decodeSend = Schema.decodeUnknownOption(
  Schema.Struct({
    ...onChannel,
    text: MessageText,
    reply: Schema.NullOr(SendReplyRequest),
  }),
);
/** A thread of the channel on screen, by its parent; `Messages` checks it is the one open where it must be. */
const decodeThread = Schema.decodeUnknownOption(
  Schema.Struct({ ...onChannel, parentMessageId: MessageId }),
);
/** A message of the channel on screen to edit, and its new text; `Messages` checks it is the person's. */
const decodeEdit = Schema.decodeUnknownOption(
  Schema.Struct({ ...onChannel, messageId: MessageId, text: MessageText }),
);
/**
 * A message of the channel on screen whose edit or delete the window acts
 * on; `Messages` checks the person may.
 */
const decodeEdited = Schema.decodeUnknownOption(
  Schema.Struct({ ...onChannel, messageId: MessageId }),
);
/**
 * One emoji as a reaction, by the server's own rule (`reactionEmojiOf`);
 * the handlers take its canonical form ({@link canonicalEmoji}), so "❤"
 * and "❤️" are one reaction.
 */
const ReactionEmojiRequest = Schema.String.check(
  Schema.makeFilter((value: string) => reactionEmojiOf(value) !== null || "a reaction's emoji"),
);

/** A decoded {@link ReactionEmojiRequest} in its canonical form. */
const canonicalEmoji = (emoji: string) => reactionEmojiOf(emoji) ?? emoji;
/** A press of a reaction on a message of the channel on screen; `Messages` checks it may take one. */
const decodeSetReaction = Schema.decodeUnknownOption(
  Schema.Struct({
    ...onChannel,
    messageId: MessageId,
    emoji: ReactionEmojiRequest,
    on: Schema.Boolean,
  }),
);
/** A failed press of a reaction of the channel on screen, by message and emoji. */
const decodeReaction = Schema.decodeUnknownOption(
  Schema.Struct({ ...onChannel, messageId: MessageId, emoji: ReactionEmojiRequest }),
);
/** A one-shot target of the channel on screen the window acted on, by its number. */
const decodeRevealHandled = Schema.decodeUnknownOption(
  Schema.Struct({ ...onChannel, id: Schema.Int }),
);
/** An unsent message of the channel on screen, by the id the main process made; `Messages` checks it is queued there. */
const decodeUnsent = Schema.decodeUnknownOption(
  Schema.Struct({ ...onChannel, clientMessageId: ClientMessageId }),
);
/**
 * Messages of "Messages not sent" to delete, by the ids the main process
 * made; `Messages` checks each is such a message of that account. At most
 * `goneDeleteBatch` at a time: the window sends more in batches.
 */
const decodeGone = Schema.decodeUnknownOption(
  Schema.Struct({
    accountId: AccountId,
    clientMessageIds: Schema.Array(ClientMessageId).check(Schema.isMaxLength(goneDeleteBatch)),
  }),
);
/** Any text up to the longest link `safeLinkUrl` accepts; `Messages` asks it the rest. */
const decodeLinkUrl = Schema.decodeUnknownOption(
  Schema.String.check(Schema.isMaxLength(linkUrlMaxLength)),
);

const refused = (what: string) =>
  Effect.logWarning(`The window sent ${what} that is not valid; nothing was done.`);

export type MessagesIpcHandlers = Record<
  Exclude<MessagesChannel, typeof IpcChannel.sendMessage>,
  (input: unknown) => Effect.Effect<MessagesViewEncoded>
> &
  Record<
    typeof IpcChannel.sendMessage,
    (input: unknown) => Effect.Effect<MessageSendAnswerEncoded>
  >;

export const makeMessagesIpcHandlers = Effect.gen(function* () {
  const messages = yield* Messages;

  // The view is already encoded; see `Messages.view`.
  const answer = (action: Effect.Effect<void>) => action.pipe(Effect.andThen(messages.view));

  /** Runs `act` with the decoded request, or logs a request that is not valid. */
  const withRequest =
    <A>(
      decode: (input: unknown) => Option.Option<A>,
      what: string,
      act: (request: A) => Effect.Effect<void>,
    ) =>
    (input: unknown) => {
      const request = decode(input);
      return answer(Option.isSome(request) ? act(request.value) : refused(what));
    };

  const handlers: MessagesIpcHandlers = {
    [IpcChannel.getMessages]: () => answer(Effect.void),
    [IpcChannel.refreshMessages]: () => answer(messages.refresh),
    [IpcChannel.loadOlderMessages]: withRequest(
      decodeChannel,
      "an older messages request",
      (request) => messages.loadOlder(request.accountId, request.workspaceId, request.channelId),
    ),
    [IpcChannel.sendMessage]: (input: unknown) => {
      const request = decodeSend(input);
      return Effect.gen(function* () {
        if (Option.isNone(request)) {
          yield* refused("a message to send");
        }
        const outcome = Option.isSome(request)
          ? yield* messages.send(
              request.value.accountId,
              request.value.workspaceId,
              request.value.channelId,
              request.value.text,
              request.value.reply,
            )
          : "not-valid";
        return { outcome, view: yield* messages.view };
      });
    },
    [IpcChannel.openThread]: withRequest(decodeThread, "a thread to open", (request) =>
      messages.openThread(
        request.accountId,
        request.workspaceId,
        request.channelId,
        request.parentMessageId,
      ),
    ),
    [IpcChannel.closeThread]: withRequest(decodeChannel, "a thread to close", (request) =>
      messages.closeThread(request.accountId, request.workspaceId, request.channelId),
    ),
    [IpcChannel.revealHandled]: withRequest(decodeRevealHandled, "a handled target", (request) =>
      messages.revealHandled(
        {
          accountId: request.accountId,
          workspaceId: request.workspaceId,
          channelId: request.channelId,
        },
        request.id,
      ),
    ),
    [IpcChannel.loadOlderReplies]: withRequest(
      decodeThread,
      "an older replies request",
      (request) =>
        messages.loadOlderReplies(
          request.accountId,
          request.workspaceId,
          request.channelId,
          request.parentMessageId,
        ),
    ),
    [IpcChannel.retryUnsentMessage]: withRequest(
      decodeUnsent,
      "a message to send again",
      (request) =>
        messages.retryUnsent(
          request.accountId,
          request.workspaceId,
          request.channelId,
          request.clientMessageId,
        ),
    ),
    [IpcChannel.deleteUnsentMessage]: withRequest(
      decodeUnsent,
      "an unsent message to delete",
      (request) =>
        messages.deleteUnsent(
          request.accountId,
          request.workspaceId,
          request.channelId,
          request.clientMessageId,
        ),
    ),
    [IpcChannel.deleteGoneUnsent]: withRequest(
      decodeGone,
      "messages not sent to delete",
      (request) => messages.deleteGone(request.accountId, request.clientMessageIds),
    ),
    [IpcChannel.editMessage]: withRequest(decodeEdit, "an edit of a message", (request) =>
      messages.editMessage(
        request.accountId,
        request.workspaceId,
        request.channelId,
        request.messageId,
        request.text,
      ),
    ),
    [IpcChannel.retryMessageEdit]: withRequest(decodeEdited, "an edit to save again", (request) =>
      messages.retryMessageEdit(
        request.accountId,
        request.workspaceId,
        request.channelId,
        request.messageId,
      ),
    ),
    [IpcChannel.cancelMessageEdit]: withRequest(decodeEdited, "an edit to cancel", (request) =>
      messages.cancelMessageEdit(
        request.accountId,
        request.workspaceId,
        request.channelId,
        request.messageId,
      ),
    ),
    [IpcChannel.deleteMessage]: withRequest(decodeEdited, "a message to delete", (request) =>
      messages.deleteMessage(
        request.accountId,
        request.workspaceId,
        request.channelId,
        request.messageId,
      ),
    ),
    [IpcChannel.retryMessageDelete]: withRequest(decodeEdited, "a delete to try again", (request) =>
      messages.retryMessageDelete(
        request.accountId,
        request.workspaceId,
        request.channelId,
        request.messageId,
      ),
    ),
    [IpcChannel.cancelMessageDelete]: withRequest(decodeEdited, "a delete to cancel", (request) =>
      messages.cancelMessageDelete(
        request.accountId,
        request.workspaceId,
        request.channelId,
        request.messageId,
      ),
    ),
    [IpcChannel.setReaction]: withRequest(decodeSetReaction, "a reaction", (request) =>
      messages.setReaction(
        request.accountId,
        request.workspaceId,
        request.channelId,
        request.messageId,
        canonicalEmoji(request.emoji),
        request.on,
      ),
    ),
    [IpcChannel.retryReaction]: withRequest(decodeReaction, "a reaction to try again", (request) =>
      messages.retryReaction(
        request.accountId,
        request.workspaceId,
        request.channelId,
        request.messageId,
        canonicalEmoji(request.emoji),
      ),
    ),
    [IpcChannel.dismissReactionFailure]: withRequest(
      decodeReaction,
      "a reaction failure to dismiss",
      (request) =>
        messages.dismissReactionFailure(
          request.accountId,
          request.workspaceId,
          request.channelId,
          request.messageId,
          canonicalEmoji(request.emoji),
        ),
    ),
    [IpcChannel.openMessageLink]: withRequest(decodeLinkUrl, "a link to open", (url) =>
      messages.openLink(url),
    ),
  };
  return handlers;
});
