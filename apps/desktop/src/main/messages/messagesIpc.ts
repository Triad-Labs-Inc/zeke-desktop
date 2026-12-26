import { maxLinkPreviewsPerMessage } from "@zeke/shared/linkPreviewRules";
import {
  AccountId,
  ChannelId,
  ClientMessageId,
  MessageCaption,
  MessageDraftId,
  MessageId,
  type MessageSendAnswerEncoded,
  MessageText,
  type MessagesViewEncoded,
  SendReplyRequest,
  ShownEmoji,
  SlackFile,
  WorkspaceId,
} from "@zeke/shared";
import { isReactionEmoji } from "@zeke/shared/reactionEmoji";
import { goneDeleteBatch } from "@zeke/shared/unsentMessages";
import { linkUrlMaxLength } from "@zeke/shared/messageLinks";
import { Effect, Option, Schema } from "effect";
import { IpcChannel, type MessagesChannel } from "../../ipc.ts";
import { ComposerChoices } from "../composer/ComposerChoices.ts";
import { MessageLinks } from "../messageLinks/MessageLinks.ts";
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
    draftId: Schema.optionalKey(Schema.NullOr(MessageDraftId)),
  }),
);
/** A thread of the channel on screen, by its parent; `Messages` checks it is the one open where it must be. */
const decodeThread = Schema.decodeUnknownOption(
  Schema.Struct({ ...onChannel, parentMessageId: MessageId }),
);
/**
 * A message of the channel on screen to edit, and its new text, which may
 * be empty here; `Messages` checks it is the person's, and that an empty
 * text is for a message that may have none (it has files, or files not carried over).
 */
const decodeEdit = Schema.decodeUnknownOption(
  Schema.Struct({ ...onChannel, messageId: MessageId, text: MessageCaption }),
);
/**
 * A message of the channel on screen whose edit or delete the window acts
 * on; `Messages` checks the person may.
 */
const decodeEdited = Schema.decodeUnknownOption(
  Schema.Struct({ ...onChannel, messageId: MessageId }),
);

/** A message of the channel on screen, named by its id alone (Open in Slack). */
const decodeMessageRef = decodeEdited;
/** A Slack file of a message, by its position among the Slack message's files (0 to 9). */
const decodeSlackFileRef = Schema.decodeUnknownOption(
  Schema.Struct({ ...onChannel, messageId: MessageId, position: SlackFile.fields.position }),
);
/**
 * A press of a reaction on a message of the channel on screen; `Messages`
 * checks it may take one. The emoji is checked for its shape only
 * (`ShownEmoji`, the rule of what is read): a pill can show an emoji a
 * newer server stored that this runtime's Unicode tables do not know, and
 * pressing it must still send. The server applies the strict rule, and a
 * refusal comes back as the press's failure. The window's picker and bar
 * offer only strict emoji in their canonical form (`reactionEmojiOf`), so
 * "❤" and "❤️" are one reaction.
 */
const decodeSetReaction = Schema.decodeUnknownOption(
  Schema.Struct({
    ...onChannel,
    messageId: MessageId,
    emoji: ShownEmoji,
    on: Schema.Boolean,
  }),
);
/** A failed press of a reaction of the channel on screen, by message and emoji. */
const decodeReaction = Schema.decodeUnknownOption(
  Schema.Struct({ ...onChannel, messageId: MessageId, emoji: ShownEmoji }),
);
/** A one-shot target of the channel on screen the window acted on, by its number. */
// A preview names its link as the message's text links it; the main
// process acts only on a preview of the person's own message with that link.
const decodeRemovePreviews = Schema.decodeUnknownOption(
  Schema.Struct({
    ...onChannel,
    messageId: MessageId,
    urls: Schema.Array(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(linkUrlMaxLength)),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(maxLinkPreviewsPerMessage)),
  }),
);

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
  const composerChoices = yield* ComposerChoices;
  const messageLinks = yield* MessageLinks;
  // Where a quick reaction's count is written, apart from the answer.
  const scope = yield* Effect.scope;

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
              request.value.draftId ?? null,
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
    [IpcChannel.retryAllUnsent]: withRequest(
      decodeChannel,
      "a retry of every waiting message",
      (request) =>
        messages.retryAllUnsent(request.accountId, request.workspaceId, request.channelId),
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
      messages
        .setReaction(
          request.accountId,
          request.workspaceId,
          request.channelId,
          request.messageId,
          request.emoji,
          request.on,
        )
        .pipe(
          // Only a press whose add the server took counts toward the quick
          // reactions (never one that failed, offline too), and only of an
          // emoji this runtime knows: the quick list stays strict
          // (`ComposerChoices`). Waited for and counted apart, so the answer
          // never waits for the server or for `composer.json`.
          Effect.flatMap((addTook) =>
            isReactionEmoji(request.emoji)
              ? Effect.asVoid(
                  Effect.forkIn(
                    Effect.flatMap(addTook, (took) =>
                      took ? composerChoices.rememberReaction(request.emoji) : Effect.void,
                    ),
                    scope,
                  ),
                )
              : Effect.void,
          ),
        ),
    ),
    [IpcChannel.retryReaction]: withRequest(decodeReaction, "a reaction to try again", (request) =>
      messages.retryReaction(
        request.accountId,
        request.workspaceId,
        request.channelId,
        request.messageId,
        request.emoji,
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
          request.emoji,
        ),
    ),
    [IpcChannel.removeLinkPreviews]: withRequest(
      decodeRemovePreviews,
      "link previews to remove",
      (request) =>
        messages.removeLinkPreviews(
          request.accountId,
          request.workspaceId,
          request.channelId,
          request.messageId,
          request.urls,
        ),
    ),
    [IpcChannel.showLinkPreviews]: withRequest(
      decodeMessageRef,
      "a message to show link previews of",
      (request) =>
        messages.showLinkPreviews(
          request.accountId,
          request.workspaceId,
          request.channelId,
          request.messageId,
        ),
    ),
    [IpcChannel.retryLinkPreviewChange]: withRequest(
      decodeMessageRef,
      "a link preview change to try again",
      (request) =>
        messages.retryLinkPreviewChange(
          request.accountId,
          request.workspaceId,
          request.channelId,
          request.messageId,
        ),
    ),
    [IpcChannel.dismissLinkPreviewFailure]: withRequest(
      decodeMessageRef,
      "a link preview failure to dismiss",
      (request) =>
        messages.dismissLinkPreviewFailure(
          request.accountId,
          request.workspaceId,
          request.channelId,
          request.messageId,
        ),
    ),
    // A link to a message here opens in the app; any other in the browser.
    [IpcChannel.openMessageLink]: withRequest(decodeLinkUrl, "a link to open", (url) =>
      messageLinks
        .open(url)
        .pipe(Effect.flatMap((taken) => (taken ? Effect.void : messages.openLink(url)))),
    ),
    [IpcChannel.openInSlack]: withRequest(
      decodeMessageRef,
      "a message to open in Slack",
      (request) =>
        messages.openInSlack(
          request.accountId,
          request.workspaceId,
          request.channelId,
          request.messageId,
        ),
    ),
    [IpcChannel.openSlackFile]: withRequest(
      decodeSlackFileRef,
      "a file to open in Slack",
      (request) =>
        messages.openSlackFile(
          request.accountId,
          request.workspaceId,
          request.channelId,
          request.messageId,
          request.position,
        ),
    ),
    [IpcChannel.retrySlackSync]: withRequest(
      decodeMessageRef,
      "a message to send to Slack again",
      (request) =>
        messages.retrySlackSync(
          request.accountId,
          request.workspaceId,
          request.channelId,
          request.messageId,
        ),
    ),
  };
  return handlers;
});
