import type { PinnedMessagesList } from "@zeke/shared";

/**
 * The IPC of pinned messages, apart from `ipc.ts` (which spreads these
 * names into `IpcChannel` and whose `ZekeApi` extends
 * {@link PinsZekeApi}), so that file stays small.
 */
export const PinsIpcChannel = {
  listChannelPins: "pins:list",
  pinMessage: "pins:pin",
  unpinMessage: "pins:unpin",
  /** Main to window: a channel's pins changed (`PinsChange`). */
  pinsChanged: "pins:changed",
} as const;

/** The channels the window invokes for pins, like `inboxChannels`. */
export const pinsChannels = [
  PinsIpcChannel.listChannelPins,
  PinsIpcChannel.pinMessage,
  PinsIpcChannel.unpinMessage,
] as const;

export type PinsChannel = (typeof pinsChannels)[number];

/** A page of a channel's pins, as it crosses IPC (`PinnedMessagesList`). */
export type PinnedMessagesListEncoded = typeof PinnedMessagesList.Encoded;

/** One pinned message, as it crosses IPC. */
export type PinnedMessageEncoded = PinnedMessagesListEncoded["items"][number];

/**
 * What reading a channel's pins answers: a page, or one calm sentence
 * saying why there is none. Never a thrown error across IPC.
 */
export type PinsAnswer =
  | { readonly status: "loaded"; readonly list: PinnedMessagesListEncoded }
  | { readonly status: "error"; readonly message: string };

/**
 * What a pin or an unpin answers: the channel's count of pins now, or one
 * calm sentence saying why it did not take.
 */
export type PinAnswer =
  | { readonly ok: true; readonly pinnedCount: number }
  | { readonly ok: false; readonly message: string };

/** A channel's pins changed, here or on another computer: its count now. */
export interface PinsChange {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly pinnedCount: number;
}

/**
 * What `window.zeke` offers for pins. Each call names the workspace and
 * channel it acts on; the main process asks the server with that
 * account's token.
 */
export interface PinsZekeApi {
  /** A page of the channel's pins, newest pin first; `cursor` is the page before's `nextCursor`. */
  listChannelPins(
    accountId: string,
    workspaceId: string,
    channelId: string,
    cursor?: string,
  ): Promise<PinsAnswer>;
  /** Pins the message in its channel; the header's count and the row follow. */
  pinMessage(
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ): Promise<PinAnswer>;
  /** Unpins the message. */
  unpinMessage(
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ): Promise<PinAnswer>;
  /** Calls `listener` whenever a channel's pins change; returns a function that stops it. */
  onPinsChanged(listener: (change: PinsChange) => void): () => void;
}
