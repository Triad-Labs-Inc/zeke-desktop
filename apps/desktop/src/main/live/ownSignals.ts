import {
  type LiveClientMessage,
  liveAwayAfterSeconds,
  liveStateChangeIntervalSeconds,
  liveTypingRepeatSeconds,
  writeLiveClientMessage,
} from "@zeke/shared";
import { Clock, Effect, FiberHandle, FiberMap, Ref } from "effect";
import { type ChannelKey, isSameChannel } from "../channelKey.ts";
import type { Channels } from "../channels/Channels.ts";
import type { OpenThreadPlace } from "../messages/threadLists.ts";
import {
  connectionKey,
  isSamePlace,
  type TypingPlace,
  viewingSettleMillis,
  withoutKey,
} from "./liveLists.ts";
import type { LiveSocketConnection } from "./LiveSocket.ts";

/**
 * What the app tells the rooms about the person themselves, on the open
 * sockets: that they are typing (`Typing` in a channel's own text box,
 * `ThreadTyping` in a thread's), away or back (`Away`,
 * `Active`), and which public channel they view without having joined it
 * (`Viewing`). `Live` registers each socket here while it is open
 * (`opened`), and passes on what the window reports. Away and back, and
 * the channel viewed, are sent as state: each socket hears the current
 * one when it differs from what it last heard, at most once per
 * `stateChangeGapMillis`.
 *
 * The room drops a state message that arrives within its interval of the
 * one before, and a network stall can bunch two sent far enough apart. So
 * after every passed check the current state goes out again on that
 * socket (`reassert`), paced the same way: what the room holds is wrong
 * for at most a check interval. Only then, never on a timer of its own,
 * so a room that hibernates is not woken more often than the check wakes
 * it anyway.
 *
 * Nothing here is stored or logged: it lives as long as the sockets do.
 */

/**
 * The shortest time between two `typing: true` of different text boxes,
 * or after a `typing: false`: someone who empties and refills the box
 * quickly must not exceed the room's message limit.
 */
const typingRestartMillis = 1000;

/**
 * The shortest time between two `Away` or `Active`, and between two
 * `Viewing`, on one socket: the room takes at most one of each per
 * `liveStateChangeIntervalSeconds` and ignores the rest, and a second more
 * keeps a message the network delayed from arriving too soon after the one
 * before. A change that comes sooner goes out once the time has passed,
 * as the state is then, so the room ends up right.
 */
export const stateChangeGapMillis = (liveStateChangeIntervalSeconds + 1) * 1000;

/** The two kinds of state the app tells a room, each limited on its own. */
type StateKind = "presence" | "viewing";

/** Where one kind of state on the socket of `key` is kept, in maps by slot. */
const stateSlot = (kind: StateKind, key: string) => `${kind} ${key}`;

/** Where the person types: the channel `key`, in its own text box or one thread's. */
interface TypingOut extends TypingPlace {
  readonly key: ChannelKey;
}

/** Whether two places the person types in are the same text box. */
const isSameTypingOut = (left: TypingOut, right: TypingOut) =>
  isSameChannel(left.key, right.key) && isSamePlace(left, right);

/** The message that says the person types (`typing`) in `out`, or stopped. */
const typingMessage = (out: TypingOut, typing: boolean): LiveClientMessage =>
  out.parentMessageId === null
    ? { _tag: "Typing", channelId: out.channelId, typing }
    : {
        _tag: "ThreadTyping",
        channelId: out.channelId,
        parentMessageId: out.parentMessageId,
        typing,
      };

/** Sends `message` on `socket`. One the shared Schema refuses is a bug: it is logged, not sent. */
const sendOn = (socket: LiveSocketConnection, message: LiveClientMessage) =>
  Effect.try({
    try: () => writeLiveClientMessage(message),
    catch: () => "not encoded" as const,
  }).pipe(
    Effect.flatMap((text) => socket.sendText(text)),
    Effect.catch(() => Effect.logWarning("A live message could not be encoded; nothing was sent.")),
  );

/** Builds the person's signals over the channels; its timers run in the caller's scope. */
export const makeOwnSignals = (channels: Channels["Service"]) =>
  Effect.gen(function* () {
    /** The open sockets, by connection key. */
    const sockets = yield* Ref.make<ReadonlyMap<string, LiveSocketConnection>>(new Map());
    /**
     * The channel each open socket last told the room it views. A socket
     * missing here (and in `awaySent`) is to hear its state whatever it is.
     */
    const viewingSent = yield* Ref.make<ReadonlyMap<string, string | null>>(new Map());
    /** Where this app last said the person is typing, and when it last said `true`. */
    const typingOut = yield* Ref.make<{
      readonly place: TypingOut | undefined;
      readonly lastTrueAt: number;
    }>({ place: undefined, lastTrueAt: Number.NEGATIVE_INFINITY });
    /** Whether each open socket last told the room the person is away. */
    const awaySent = yield* Ref.make<ReadonlyMap<string, boolean>>(new Map());
    /** When each kind of state last went out on each socket, by `stateSlot`. */
    const stateSentAt = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
    /** A state change waiting for its socket's gap to pass, by `stateSlot`. */
    const stateTimers = yield* FiberMap.make<string>();
    /** Whether the person has not used the app for `liveAwayAfterSeconds`. */
    const away = yield* Ref.make(false);
    const awayTimer = yield* FiberHandle.make();
    const viewingTimer = yield* FiberHandle.make();

    /**
     * Whether `kind` may go out on the socket of `key` now (at most once
     * per `stateChangeGapMillis`); counts it as sent if so. If not, `sync`
     * runs once the gap has passed, and sends the state as it is then.
     */
    const mayChangeState = (kind: StateKind, key: string, sync: Effect.Effect<void>) =>
      Effect.gen(function* () {
        const slot = stateSlot(kind, key);
        const now = yield* Clock.currentTimeMillis;
        const sentAt = (yield* Ref.get(stateSentAt)).get(slot) ?? Number.NEGATIVE_INFINITY;
        const wait = sentAt + stateChangeGapMillis - now;
        if (wait <= 0) {
          yield* Ref.update(stateSentAt, (current) => new Map(current).set(slot, now));
          return true;
        }
        yield* FiberMap.run(stateTimers, slot, Effect.sleep(wait).pipe(Effect.andThen(sync)), {
          onlyIfMissing: true,
        });
        return false;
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
    const syncViewing: Effect.Effect<void> = Effect.gen(function* () {
      const wanted = yield* viewingWanted;
      for (const [key, socket] of yield* Ref.get(sockets)) {
        const channelId = wanted?.key === key ? wanted.channelId : null;
        if (
          (yield* Ref.get(viewingSent)).get(key) !== channelId &&
          (yield* mayChangeState("viewing", key, syncViewing))
        ) {
          yield* sendOn(socket, { _tag: "Viewing", channelId });
          yield* Ref.update(viewingSent, (current) => new Map(current).set(key, channelId));
        }
      }
    });

    /** Tells each open connection's room whether the person is away, when that changed since it last said. */
    const syncPresence: Effect.Effect<void> = Effect.gen(function* () {
      const isAway = yield* Ref.get(away);
      for (const [key, socket] of yield* Ref.get(sockets)) {
        if (
          (yield* Ref.get(awaySent)).get(key) !== isAway &&
          (yield* mayChangeState("presence", key, syncPresence))
        ) {
          yield* sendOn(socket, isAway ? { _tag: "Away" } : { _tag: "Active" });
          yield* Ref.update(awaySent, (current) => new Map(current).set(key, isAway));
        }
      }
    });

    /** Says `typing: false` where this app last said `true`, if it did. */
    const stopTypingOut = Effect.gen(function* () {
      const out = yield* Ref.get(typingOut);
      if (out.place === undefined) {
        return;
      }
      const { place } = out;
      yield* Ref.set(typingOut, { ...out, place: undefined });
      const socket = (yield* Ref.get(sockets)).get(
        connectionKey(place.key.accountId, place.key.workspaceId),
      );
      if (socket !== undefined) {
        yield* sendOn(socket, typingMessage(place, false));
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
          Effect.all(
            [
              Ref.update(sockets, (current) => new Map(current).set(key, socket)),
              Ref.update(awaySent, (current) => new Map(current).set(key, false)),
              Ref.update(viewingSent, (current) => new Map(current).set(key, null)),
            ],
            { discard: true },
          ),
          () =>
            Effect.all(
              [
                Ref.update(sockets, (current) =>
                  current.get(key) === socket ? withoutKey(current, key) : current,
                ),
                Ref.update(viewingSent, (current) => withoutKey(current, key)),
                Ref.update(awaySent, (current) => withoutKey(current, key)),
                // The next socket is a new connection, with a fresh limit in the room.
                Ref.update(stateSentAt, (current) =>
                  withoutKey(
                    withoutKey(current, stateSlot("presence", key)),
                    stateSlot("viewing", key),
                  ),
                ),
                FiberMap.remove(stateTimers, stateSlot("presence", key)),
                FiberMap.remove(stateTimers, stateSlot("viewing", key)),
              ],
              { discard: true },
            ),
        );
        yield* syncPresence;
        yield* syncViewing;
      });

    /**
     * A check of the connection `key` passed: its socket hears the current
     * presence and channel viewed again, even if it said them already (see
     * the top of this file).
     */
    const reassert = (key: string) =>
      Effect.gen(function* () {
        yield* Ref.update(awaySent, (current) => withoutKey(current, key));
        yield* Ref.update(viewingSent, (current) => withoutKey(current, key));
        yield* syncPresence;
        yield* syncViewing;
      });

    const goAway = Effect.gen(function* () {
      const changed = yield* Ref.modify(away, (current) => [!current, true] as const);
      if (changed) {
        yield* syncPresence;
      }
    });

    const restartAwayTimer = FiberHandle.run(
      awayTimer,
      Effect.sleep(liveAwayAfterSeconds * 1000).pipe(Effect.andThen(goAway)),
    ).pipe(Effect.asVoid);

    const reportUse = Effect.gen(function* () {
      const wasAway = yield* Ref.getAndSet(away, false);
      if (wasAway) {
        yield* syncPresence;
      }
      yield* restartAwayTimer;
    });

    /** Stops typing where this app last said `true`, unless that is the text box `stillOpen`. */
    const stopTypingUnlessIn = (stillOpen: (out: TypingOut) => boolean) =>
      Effect.gen(function* () {
        const out = (yield* Ref.get(typingOut)).place;
        if (out !== undefined && !stillOpen(out)) {
          yield* stopTypingOut;
        }
      });

    const reportTyping = (key: ChannelKey, parentMessageId: string | null, typing: boolean) =>
      Effect.gen(function* () {
        const place: TypingOut = { key, channelId: key.channelId, parentMessageId };
        if (!typing) {
          // Only for the text box typing is out for: the other box emptied
          // says nothing about this one.
          yield* stopTypingUnlessIn((out) => !isSameTypingOut(out, place));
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
          out.place !== undefined && isSameTypingOut(out.place, place)
            ? liveTypingRepeatSeconds * 1000
            : typingRestartMillis;
        if (now - out.lastTrueAt < gap) {
          return;
        }
        if (out.place !== undefined && !isSameTypingOut(out.place, place)) {
          yield* stopTypingOut;
        }
        const socket = (yield* Ref.get(sockets)).get(connectionKey(key.accountId, key.workspaceId));
        if (socket === undefined) {
          return;
        }
        yield* sendOn(socket, typingMessage(place, true));
        yield* Ref.set(typingOut, { place, lastTrueAt: now });
      });

    /** The channel on screen changed: `Viewing` once it settles, and typing stops elsewhere. */
    const channelOnScreenChanged = Effect.gen(function* () {
      yield* FiberHandle.run(
        viewingTimer,
        Effect.sleep(viewingSettleMillis).pipe(Effect.andThen(syncViewing)),
      );
      const onScreen = yield* channels.onScreen;
      yield* stopTypingUnlessIn(
        (out) => onScreen !== undefined && isSameChannel(out.key, onScreen),
      );
    });

    /**
     * The thread open beside the channel on screen changed (`open`, or none):
     * typing in a thread's text box stops once that thread is no longer
     * open, however it closed.
     */
    const openThreadChanged = (open: OpenThreadPlace | undefined) =>
      stopTypingUnlessIn(
        (out) =>
          out.parentMessageId === null ||
          (open !== undefined &&
            isSameChannel(out.key, open.key) &&
            out.parentMessageId === open.parentMessageId),
      );

    // Opening the app counts as using it.
    yield* restartAwayTimer;

    return {
      opened,
      reassert,
      reportUse,
      reportTyping,
      channelOnScreenChanged,
      openThreadChanged,
    };
  });
