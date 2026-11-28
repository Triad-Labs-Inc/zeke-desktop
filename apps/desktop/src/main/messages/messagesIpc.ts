import {
  AccountId,
  ChannelId,
  ClientMessageId,
  MessageText,
  type MessagesViewEncoded,
  WorkspaceId,
} from "@zeke/shared";
import { linkUrlMaxLength } from "@zeke/shared/messageLinks";
import { Effect, Option, Schema } from "effect";
import { IpcChannel, type MessagesChannel } from "../../ipc.ts";
import { Messages } from "./Messages.ts";

/**
 * The main process's answers to the window's messages requests, without
 * Electron: `index.ts` registers each with `ipcMain.handle`, and tests call
 * them directly.
 *
 * The window is not trusted. Its arguments are decoded before use; a bad
 * one changes nothing. Every answer is the encoded `MessagesView`. A log
 * line here never repeats what the window sent: it may be a message's text.
 */

/** The channel an action is for: the one on screen, as the view names it. */
const onChannel = { accountId: AccountId, workspaceId: WorkspaceId, channelId: ChannelId };

const decodeChannel = Schema.decodeUnknownOption(Schema.Struct(onChannel));
const decodeSend = Schema.decodeUnknownOption(Schema.Struct({ ...onChannel, text: MessageText }));
/** An unsent message of the channel on screen, by the id the main process made; `Messages` checks it is queued there. */
const decodeUnsent = Schema.decodeUnknownOption(
  Schema.Struct({ ...onChannel, clientMessageId: ClientMessageId }),
);
/** Any text up to the longest link `safeLinkUrl` accepts; `Messages` asks it the rest. */
const decodeLinkUrl = Schema.decodeUnknownOption(
  Schema.String.check(Schema.isMaxLength(linkUrlMaxLength)),
);

const refused = (what: string) =>
  Effect.logWarning(`The window sent ${what} that is not valid; nothing was done.`);

export type MessagesIpcHandlers = Record<
  MessagesChannel,
  (input: unknown) => Effect.Effect<MessagesViewEncoded>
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
    [IpcChannel.sendMessage]: withRequest(decodeSend, "a message to send", (request) =>
      messages.send(request.accountId, request.workspaceId, request.channelId, request.text),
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
    [IpcChannel.openMessageLink]: withRequest(decodeLinkUrl, "a link to open", (url) =>
      messages.openLink(url),
    ),
  };
  return handlers;
});
