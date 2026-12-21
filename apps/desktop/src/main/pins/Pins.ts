import {
  ChannelArchived,
  type MessagePin,
  MessageNotFound,
  MessageNotPinnable,
  messageNotPinnableRefusal,
  NotSignedIn,
  PinLimitReached,
  pinLimitRefusal,
  pinJoinFirstRefusal,
  PinnedMessagesList,
  WorkspaceActionNotAllowed,
} from "@zeke/shared";
import { pinnedMessagesMaxLimit } from "@zeke/shared/pinRules";
import { Context, DateTime, Effect, Layer, Predicate, Result, Schema } from "effect";
import type { PinAnswer, PinsAnswer, PinsChange } from "../../pinsIpc.ts";
import { Accounts } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { ChannelKey } from "../channelKey.ts";
import { Channels } from "../channels/Channels.ts";
import { Live } from "../live/Live.ts";
import { Messages } from "../messages/Messages.ts";
import { ServerApi } from "../ServerApi.ts";

/**
 * Pinned messages for the window: a channel's pins read with the account's
 * own token, and pinning or unpinning a message.
 *
 * - Reading answers a page (`PinnedMessagesList`, encoded for IPC) or one
 *   calm sentence, never a failure the window must catch.
 * - A pin or an unpin that the server took shows at once: the channel's
 *   count in the header (`Channels.pinsChanged`) and the row's cue
 *   (`Messages.markPinned`); the catch-up of changes the room starts brings
 *   the same. A refusal answers one sentence for the window to show.
 * - Every live `PinsChanged` (a pin here or on another computer, by anyone
 *   in the channel) sets the channel's count, and tells the window, which
 *   reads the pins again while its Pinned drawer shows them.
 *
 * Nothing here logs an id, a name or a text: fixed sentences, with at most
 * a failure's name.
 */

/** Hears about every change of a channel's pins, to pass it on to the window. */
export class PinsListener extends Context.Service<
  PinsListener,
  { changed(change: PinsChange): Effect.Effect<void> }
>()("@zeke/desktop/PinsListener") {}

/** What people read when something here goes wrong. No ids, codes or jargon. */
export const pinsNotices = {
  signedOut: "Sign in again to see the pins here.",
  notLoaded: "Zeke could not load the pinned messages. Try again in a moment.",
  notPinned: "Zeke could not pin that message. Try again in a moment.",
  notUnpinned: "Zeke could not unpin that message. Try again in a moment.",
  archived: "This channel is archived, so its pins stay as they are.",
  gone: "That message is no longer here.",
} as const;

const encodePinnedMessagesList = Schema.encodeSync(PinnedMessagesList);

/** The pin as the window's message view encodes it. */
const pinMarkOf = (pin: MessagePin) => ({
  pinnedByName: pin.pinnedByName,
  pinnedAt: DateTime.formatIso(pin.pinnedAt),
});

/** The sentence for a refused pin or unpin. */
const refusalOf = (failure: unknown, on: boolean) =>
  failure instanceof PinLimitReached
    ? pinLimitRefusal
    : failure instanceof MessageNotPinnable
      ? messageNotPinnableRefusal
      : failure instanceof ChannelArchived
        ? pinsNotices.archived
        : failure instanceof WorkspaceActionNotAllowed
          ? pinJoinFirstRefusal
          : failure instanceof MessageNotFound
            ? pinsNotices.gone
            : failure instanceof NotSignedIn
              ? pinsNotices.signedOut
              : on
                ? pinsNotices.notPinned
                : pinsNotices.notUnpinned;

const makePins = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const channels = yield* Channels;
  const messages = yield* Messages;
  const server = yield* ServerApi;
  const live = yield* Live;
  const listener = yield* PinsListener;
  const scope = yield* Effect.scope;

  const tokenOf = (accountId: string) =>
    Effect.map(
      accounts.signedInSessions,
      (sessions) => sessions.find((session) => session.accountId === accountId)?.token,
    );

  /** Logs `sentence` with the failure's name, and asks `Accounts` to check the account on a 401. */
  const callFailed = (sentence: string, failure: Parameters<typeof describeFailure>[0]) =>
    Effect.gen(function* () {
      yield* Effect.logWarning(`${sentence}: ${describeFailure(failure)}`);
      if (failure instanceof NotSignedIn) {
        yield* Effect.forkIn(accounts.checkAccounts, scope);
      }
    });

  /** The channel's count is `pinnedCount` now: the header, and the window's drawer. */
  const countIs = (key: ChannelKey, pinnedCount: number) =>
    Effect.gen(function* () {
      yield* channels.pinsChanged(key, pinnedCount);
      yield* listener.changed({ ...key, pinnedCount });
    });

  const listPins = (key: ChannelKey, cursor: string | undefined) =>
    Effect.gen(function* () {
      const token = yield* tokenOf(key.accountId);
      if (token === undefined) {
        return { status: "error", message: pinsNotices.signedOut } as const satisfies PinsAnswer;
      }
      const answer = yield* server
        .listChannelPins(
          token,
          key.workspaceId,
          key.channelId,
          cursor === undefined
            ? { limit: pinnedMessagesMaxLimit }
            : { cursor, limit: pinnedMessagesMaxLimit },
        )
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        return {
          status: "loaded",
          list: encodePinnedMessagesList(answer.success),
        } as const satisfies PinsAnswer;
      }
      yield* callFailed("Loading a channel's pins failed", answer.failure);
      return {
        status: "error",
        message:
          answer.failure instanceof NotSignedIn ? pinsNotices.signedOut : pinsNotices.notLoaded,
      } as const satisfies PinsAnswer;
    });

  const setPin = (key: ChannelKey, messageId: string, on: boolean) =>
    Effect.gen(function* (): Effect.fn.Return<PinAnswer> {
      const token = yield* tokenOf(key.accountId);
      if (token === undefined) {
        return { ok: false, message: pinsNotices.signedOut };
      }
      const answer = yield* server
        .setPin(token, key.workspaceId, key.channelId, messageId, on)
        .pipe(Effect.result);
      if (Result.isFailure(answer)) {
        yield* callFailed(
          on ? "Pinning a message failed" : "Unpinning a message failed",
          answer.failure,
        );
        const message = refusalOf(answer.failure, on);
        // Said where the person pressed: over the messages, as an edit's refusal is.
        yield* messages.showNotice(message);
        return { ok: false, message };
      }
      const { pin, pinnedCount } = answer.success;
      yield* messages.markPinned(key, messageId, pin === null ? null : pinMarkOf(pin));
      yield* countIs(key, pinnedCount);
      return { ok: true, pinnedCount };
    });

  yield* live.followNotices((heard) =>
    Predicate.isTagged(heard.notice, "PinsChanged")
      ? Effect.forkIn(
          countIs(
            {
              accountId: heard.accountId,
              workspaceId: heard.workspaceId,
              channelId: heard.notice.channelId,
            },
            heard.notice.pinnedCount,
          ),
          scope,
        ).pipe(Effect.asVoid)
      : Effect.void,
  );

  return Pins.of({
    listPins,
    pin: (key, messageId) => setPin(key, messageId, true),
    unpin: (key, messageId) => setPin(key, messageId, false),
  });
});

export class Pins extends Context.Service<
  Pins,
  {
    /** A page of channel `key`'s pins, newest pin first, or why there is none. */
    listPins(key: ChannelKey, cursor: string | undefined): Effect.Effect<PinsAnswer>;
    /** Pins message `messageId` of channel `key` (see the top of this file). */
    pin(key: ChannelKey, messageId: string): Effect.Effect<PinAnswer>;
    /** Unpins message `messageId` of channel `key` (see the top of this file). */
    unpin(key: ChannelKey, messageId: string): Effect.Effect<PinAnswer>;
  }
>()("@zeke/desktop/Pins") {
  static readonly layer = Layer.effect(Pins, makePins);
}
