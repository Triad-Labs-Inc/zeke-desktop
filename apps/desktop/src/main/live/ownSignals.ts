import {
  type LiveClientMessage,
  liveAwayAfterSeconds,
  liveTypingRepeatSeconds,
  writeLiveClientMessage,
} from "@zeke/shared";
import { Clock, Effect, FiberHandle, Ref } from "effect";
import type { ChannelKey } from "../channels/channelLists.ts";
import type { Channels } from "../channels/Channels.ts";
import { connectionKey, viewingSettleMillis } from "./liveLists.ts";
import type { LiveSocketConnection } from "./LiveSocket.ts";

/**
 * What the app tells the rooms about the person themselves, on the open
 * sockets: that they are typing (`Typing`), away or back (`Away`,
 * `Active`), and which public channel they view without having joined it
 * (`Viewing`). `Live` registers each socket here while it is open
 * (`opened`), and passes on what the window reports.
 *
 * Nothing here is stored or logged: it lives as long as the sockets do.
 */

/**
 * The shortest time between two `typing: true` of different channels, or
 * after a `typing: false`: someone who empties and refills the box quickly
 * must not exceed the room's message limit.
 */
const typingRestartMillis = 1000;

const isSameChannel = (left: ChannelKey, right: ChannelKey) =>
  left.accountId === right.accountId &&
  left.workspaceId === right.workspaceId &&
  left.channelId === right.channelId;

const withoutKey = <V>(map: ReadonlyMap<string, V>, key: string): ReadonlyMap<string, V> => {
  const next = new Map(map);
  next.delete(key);
  return next;
};

/** Sends `message` on `socket`. One the shared Schema refuses is a bug: it is logged, not sent. */
const sendOn = (socket: LiveSocketConnection, message: LiveClientMessage) =>
  Effect.try({
    try: () => writeLiveClientMessage(message),
    catch: () => "not encoded" as const,
  }).pipe(
    Effect.flatMap((text) => socket.send(text)),
    Effect.catch(() => Effect.logWarning("A live message could not be encoded; nothing was sent.")),
  );

/** Builds the person's signals over the channels; its timers run in the caller's scope. */
export const makeOwnSignals = (channels: Channels["Service"]) =>
  Effect.gen(function* () {
    /** The open sockets, by connection key. */
    const sockets = yield* Ref.make<ReadonlyMap<string, LiveSocketConnection>>(new Map());
    /** The channel each open socket last told the room it views. */
    const viewingSent = yield* Ref.make<ReadonlyMap<string, string | null>>(new Map());
    /** Where this app last said the person is typing, and when it last said `true`. */
    const typingOut = yield* Ref.make<{
      readonly key: ChannelKey | undefined;
      readonly lastTrueAt: number;
    }>({ key: undefined, lastTrueAt: Number.NEGATIVE_INFINITY });
    /** Whether the person has not used the app for `liveAwayAfterSeconds`. */
    const away = yield* Ref.make(false);
    const awayTimer = yield* FiberHandle.make();
    const viewingTimer = yield* FiberHandle.make();

    const sendToEveryOpen = (message: LiveClientMessage) =>
      Effect.gen(function* () {
        for (const socket of (yield* Ref.get(sockets)).values()) {
          yield* sendOn(socket, message);
        }
      });

    /** The public channel the person views without having joined it, if any, and where. */
    const viewingWanted = Effect.gen(function* () {
      const shown = (yield* channels.view).workspace;
      const viewed = shown?.viewedChannel ?? null;
      if (shown === null || viewed === null || viewed.id !== shown.selectedChannelId) {
        return undefined;
      }
      return { key: connectionKey(shown.accountId, shown.workspaceId), channelId: viewed.id };
    });

    /**
     * Tells each open connection's room which channel the person views
     * without having joined it (`null` for none), when that changed since
     * it last said. Only such a channel needs it: the room already sends
     * the notices of the channels the person is in.
     */
    const syncViewing = Effect.gen(function* () {
      const wanted = yield* viewingWanted;
      for (const [key, socket] of yield* Ref.get(sockets)) {
        const channelId = wanted?.key === key ? wanted.channelId : null;
        if (((yield* Ref.get(viewingSent)).get(key) ?? null) !== channelId) {
          yield* sendOn(socket, { _tag: "Viewing", channelId });
          yield* Ref.update(viewingSent, (current) => new Map(current).set(key, channelId));
        }
      }
    });

    /** Says `typing: false` where this app last said `true`, if it did. */
    const stopTypingOut = Effect.gen(function* () {
      const out = yield* Ref.get(typingOut);
      if (out.key === undefined) {
        return;
      }
      const { key } = out;
      yield* Ref.set(typingOut, { ...out, key: undefined });
      const socket = (yield* Ref.get(sockets)).get(connectionKey(key.accountId, key.workspaceId));
      if (socket !== undefined) {
        yield* sendOn(socket, { _tag: "Typing", channelId: key.channelId, typing: false });
      }
    });

    /**
     * `socket`, the connection `key`'s, is open: other signals go on it
     * until the scope closes. The room counts a new connection as online
     * and viewing nothing, so it hears otherwise now.
     */
    const opened = (key: string, socket: LiveSocketConnection) =>
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Ref.update(sockets, (current) => new Map(current).set(key, socket)),
          () =>
            Effect.all(
              [
                Ref.update(sockets, (current) =>
                  current.get(key) === socket ? withoutKey(current, key) : current,
                ),
                Ref.update(viewingSent, (current) => withoutKey(current, key)),
              ],
              { discard: true },
            ),
        );
        if (yield* Ref.get(away)) {
          yield* sendOn(socket, { _tag: "Away" });
        }
        yield* syncViewing;
      });

    const goAway = Effect.gen(function* () {
      const changed = yield* Ref.modify(away, (current) => [!current, true] as const);
      if (changed) {
        yield* sendToEveryOpen({ _tag: "Away" });
      }
    });

    const restartAwayTimer = FiberHandle.run(
      awayTimer,
      Effect.sleep(liveAwayAfterSeconds * 1000).pipe(Effect.andThen(goAway)),
    ).pipe(Effect.asVoid);

    const reportUse = Effect.gen(function* () {
      const wasAway = yield* Ref.getAndSet(away, false);
      if (wasAway) {
        yield* sendToEveryOpen({ _tag: "Active" });
      }
      yield* restartAwayTimer;
    });

    const reportTyping = (key: ChannelKey, typing: boolean) =>
      Effect.gen(function* () {
        if (!typing) {
          yield* stopTypingOut;
          return;
        }
        const onScreen = yield* channels.onScreen;
        if (onScreen === undefined || !isSameChannel(onScreen, key)) {
          yield* Effect.logWarning(
            "The window said the person types in a channel that is not on screen; nothing was sent.",
          );
          return;
        }
        const now = yield* Clock.currentTimeMillis;
        const out = yield* Ref.get(typingOut);
        const gap =
          out.key !== undefined && isSameChannel(out.key, key)
            ? liveTypingRepeatSeconds * 1000
            : typingRestartMillis;
        if (now - out.lastTrueAt < gap) {
          return;
        }
        if (out.key !== undefined && !isSameChannel(out.key, key)) {
          yield* stopTypingOut;
        }
        const socket = (yield* Ref.get(sockets)).get(connectionKey(key.accountId, key.workspaceId));
        if (socket === undefined) {
          return;
        }
        yield* sendOn(socket, { _tag: "Typing", channelId: key.channelId, typing: true });
        yield* Ref.set(typingOut, { key, lastTrueAt: now });
      });

    /** The channel on screen changed: `Viewing` once it settles, and typing stops elsewhere. */
    const channelOnScreenChanged = Effect.gen(function* () {
      yield* FiberHandle.run(
        viewingTimer,
        Effect.sleep(viewingSettleMillis).pipe(Effect.andThen(syncViewing)),
      );
      const out = yield* Ref.get(typingOut);
      const onScreen = yield* channels.onScreen;
      if (out.key !== undefined && (onScreen === undefined || !isSameChannel(out.key, onScreen))) {
        yield* stopTypingOut;
      }
    });

    // Opening the app counts as using it.
    yield* restartAwayTimer;

    return {
      opened,
      reportUse,
      reportTyping,
      channelOnScreenChanged,
    };
  });

export type OwnSignals = Effect.Success<ReturnType<typeof makeOwnSignals>>;
