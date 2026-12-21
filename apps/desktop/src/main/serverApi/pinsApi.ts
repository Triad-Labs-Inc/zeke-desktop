import {
  type ChannelArchived,
  channelPinsPath,
  type MessageNotFound,
  type MessageNotPinnable,
  messagePinPath,
  type PinLimitReached,
  PinMessageResult,
  PinnedMessagesList,
} from "@zeke/shared";
import { type Effect, Schema } from "effect";
import {
  channelArchived,
  messageNotPinnable,
  noSuchChannel,
  noSuchMessage,
  noSuchWorkspace,
  pinLimitReached,
} from "../serverRefusals.ts";
import { bearer, bodylessJsonRequest, type ServerApiTransport } from "./transport.ts";
import type { ChannelsCallFailure } from "./types.ts";

const decodePinnedMessagesList = Schema.decodeUnknownEffect(PinnedMessagesList);
const decodePinMessageResult = Schema.decodeUnknownEffect(PinMessageResult);

/**
 * Every way a pin or an unpin can fail: a channel call's failures (a 403
 * `WorkspaceActionNotAllowed` for someone only viewing a public channel),
 * an archived channel, a message that is not one of the channel's, a
 * history line, and a pin past the most a channel keeps.
 */
export type PinCallFailure =
  ChannelsCallFailure | ChannelArchived | MessageNotFound | MessageNotPinnable | PinLimitReached;

export interface PinsApi {
  /**
   * A page of channel `channelId`'s pins, newest pin first, at `GET
   * …/channels/<id>/pins` (`channelPinsPath`).
   */
  listChannelPins(
    token: string,
    workspaceId: string,
    channelId: string,
    options: { readonly limit?: number; readonly cursor?: string },
  ): Effect.Effect<PinnedMessagesList, ChannelsCallFailure>;

  /**
   * Pins (`on`) or unpins message `messageId`, with `PUT` or `DELETE
   * …/messages/<id>/pin` and no body (`messagePinPath`), answered with the
   * channel's count of pins now. Idempotent on the server.
   */
  setPin(
    token: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    on: boolean,
  ): Effect.Effect<PinMessageResult, PinCallFailure>;
}

export const makePinsApi = ({ sendReadingRefusals }: ServerApiTransport): PinsApi => ({
  listChannelPins: (token, workspaceId, channelId, options) =>
    sendReadingRefusals(
      channelPinsPath(workspaceId, channelId, options),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace, noSuchChannel],
      decodePinnedMessagesList,
    ),

  setPin: (token, workspaceId, channelId, messageId, on) =>
    sendReadingRefusals(
      messagePinPath(workspaceId, channelId, messageId),
      bodylessJsonRequest(on ? "PUT" : "DELETE", bearer(token)),
      [
        noSuchWorkspace,
        noSuchChannel,
        channelArchived,
        noSuchMessage,
        messageNotPinnable,
        pinLimitReached,
      ],
      decodePinMessageResult,
    ),
});
