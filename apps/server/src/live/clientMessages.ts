import {
  type LiveClientMessage,
  liveClientMessageLimit,
  liveClientMessageMaxBytes,
  liveClientMessageWindowSeconds,
  liveStateChangeIntervalSeconds,
  liveTypingExpirySeconds,
  readLiveClientMessage,
} from "@zeke/shared";
import { Predicate } from "effect";

/**
 * How a room reads the raw messages an app sends on its connection, and
 * the per-connection rate limits, as pure functions. `Room.ts` keeps one
 * {@link MessageLimiter} per connection, in memory only: losing it when the
 * room hibernates just starts a fresh window. What a message then does is
 * `receive` in `roomRouting.ts`.
 */

/** One connection's rate limit. */
export interface MessageLimiter {
  readonly windowStartedAt: number;
  readonly messagesInWindow: number;
  /** The typing the room forwarded recently, per channel. */
  readonly typing: ReadonlyMap<string, ForwardedTyping>;
  /** When the room last took an `Active` or `Away` from the connection. */
  readonly presenceTakenAt: number;
  /** When the room last took a `Viewing` from the connection. */
  readonly viewingTakenAt: number;
}

/** What the room last forwarded of one connection's typing in one channel. */
export interface ForwardedTyping {
  /** When a `typing: true` was last forwarded. */
  readonly lastTrueAt: number;
  /** Whether a `typing: true` was forwarded since the last forwarded `typing: false`. */
  readonly trueSinceFalse: boolean;
}

/** The shortest time between two forwarded `typing: true` of one connection in one channel. */
export const typingForwardIntervalMilliseconds = 2_000;

/**
 * How long the room remembers a channel's forwarded typing. Past both the
 * forwarding interval and the time the apps show someone typing, an entry
 * changes nothing: the next `typing: true` passes, and a `typing: false`
 * is not needed, since the apps stopped showing the typing by themselves.
 * Forgetting it keeps the map small whatever channel ids a client sends.
 */
const typingMemoryMilliseconds = Math.max(
  typingForwardIntervalMilliseconds,
  liveTypingExpirySeconds * 1000,
);

const messageWindowMilliseconds = liveClientMessageWindowSeconds * 1000;

/**
 * The shortest time between two `Active` or `Away` the room takes from one
 * connection, and between two `Viewing`. Each `Active` or `Away` sends a
 * notice to every connection and writes an attachment, and each `Viewing`
 * writes one, so the message limit alone would let one app make the room
 * do that dozens of times in seconds. The others are ignored: the app
 * sends its current state again once the interval has passed (see
 * `liveStateChangeIntervalSeconds`), so the room ends up right without
 * holding anything back itself.
 */
export const stateChangeIntervalMilliseconds = liveStateChangeIntervalSeconds * 1000;

/** A limiter for a connection that has sent nothing yet. */
const freshLimiter = (now: number): MessageLimiter => ({
  windowStartedAt: now,
  messagesInWindow: 0,
  typing: new Map(),
  presenceTakenAt: Number.NEGATIVE_INFINITY,
  viewingTakenAt: Number.NEGATIVE_INFINITY,
});

/**
 * Counts one message against the limit of `liveClientMessageLimit` per
 * `liveClientMessageWindowSeconds`. `allowed: false` means close the
 * connection.
 */
export const admitMessage = (
  limiter: MessageLimiter | undefined,
  now: number,
): { readonly limiter: MessageLimiter; readonly allowed: boolean } => {
  const held = limiter ?? freshLimiter(now);
  const next: MessageLimiter =
    now - held.windowStartedAt >= messageWindowMilliseconds
      ? { ...held, windowStartedAt: now, messagesInWindow: 1 }
      : { ...held, messagesInWindow: held.messagesInWindow + 1 };
  return { limiter: next, allowed: next.messagesInWindow <= liveClientMessageLimit };
};

/**
 * Whether a typing message may be forwarded: a `typing: true` at most once
 * per `typingForwardIntervalMilliseconds` per channel, and a `typing:
 * false` only after a forwarded `typing: true`. A `typing: false` does not
 * reset the interval: otherwise alternating true and false would forward
 * a notice for every message.
 */
export const admitTyping = (
  limiter: MessageLimiter,
  input: { readonly channelId: string; readonly typing: boolean },
  now: number,
): { readonly limiter: MessageLimiter; readonly allowed: boolean } => {
  const typing = new Map(
    [...limiter.typing].filter(([, entry]) => now - entry.lastTrueAt < typingMemoryMilliseconds),
  );
  const entry = typing.get(input.channelId);
  if (!input.typing) {
    if (entry === undefined || !entry.trueSinceFalse) {
      return { limiter: { ...limiter, typing }, allowed: false };
    }
    typing.set(input.channelId, { ...entry, trueSinceFalse: false });
    return { limiter: { ...limiter, typing }, allowed: true };
  }
  if (entry !== undefined && now - entry.lastTrueAt < typingForwardIntervalMilliseconds) {
    return { limiter: { ...limiter, typing }, allowed: false };
  }
  typing.set(input.channelId, { lastTrueAt: now, trueSinceFalse: true });
  return { limiter: { ...limiter, typing }, allowed: true };
};

/**
 * Whether a state change (`Active` or `Away`, or `Viewing`) may be taken:
 * at most one of each per {@link stateChangeIntervalMilliseconds}.
 */
const admitStateChange = (
  limiter: MessageLimiter,
  message: LiveClientMessage,
  now: number,
): { readonly limiter: MessageLimiter; readonly allowed: boolean } => {
  if (Predicate.isTagged(message, "Viewing")) {
    return now - limiter.viewingTakenAt < stateChangeIntervalMilliseconds
      ? { limiter, allowed: false }
      : { limiter: { ...limiter, viewingTakenAt: now }, allowed: true };
  }
  return now - limiter.presenceTakenAt < stateChangeIntervalMilliseconds
    ? { limiter, allowed: false }
    : { limiter: { ...limiter, presenceTakenAt: now }, allowed: true };
};

/**
 * What the room does with one raw message from an app: `close` the
 * connection (too many messages, binary, too long, or not JSON), `ignore`
 * it (JSON it does not know, such as a newer app's kind, or a state change
 * sooner than {@link stateChangeIntervalMilliseconds} after the last one
 * of its kind), or `receive` it
 * (see `receive` in `roomRouting.ts`). The limiter counts every message.
 * `typingAllowed` says whether the rate limit lets a typing message
 * through.
 */
export const readClientMessage = (
  limiter: MessageLimiter | undefined,
  raw: string | ArrayBuffer,
  now: number,
): {
  readonly limiter: MessageLimiter;
  readonly verdict:
    | { readonly kind: "close" }
    | { readonly kind: "ignore" }
    | {
        readonly kind: "receive";
        readonly message: LiveClientMessage;
        readonly typingAllowed: boolean;
      };
} => {
  const admitted = admitMessage(limiter, now);
  const text = messageText(raw);
  const read = text === undefined ? "not-json" : readLiveClientMessage(text);
  if (!admitted.allowed || read === "not-json") {
    return { limiter: admitted.limiter, verdict: { kind: "close" } };
  }
  if (read === "ignored") {
    return { limiter: admitted.limiter, verdict: { kind: "ignore" } };
  }
  if (!Predicate.isTagged(read, "Typing")) {
    const change = admitStateChange(admitted.limiter, read, now);
    return {
      limiter: change.limiter,
      verdict: change.allowed
        ? { kind: "receive", message: read, typingAllowed: false }
        : { kind: "ignore" },
    };
  }
  const typing = admitTyping(admitted.limiter, read, now);
  return {
    limiter: typing.limiter,
    verdict: { kind: "receive", message: read, typingAllowed: typing.allowed },
  };
};

/**
 * A raw WebSocket message as text, or `undefined` when it breaks the size
 * rule: binary, or over `liveClientMessageMaxBytes` bytes of UTF-8.
 */
export const messageText = (message: string | ArrayBuffer): string | undefined => {
  if (typeof message !== "string") {
    return undefined;
  }
  // A UTF-16 code unit takes at most 3 bytes in UTF-8, so a short text
  // needs no encoding to be measured.
  if (message.length * 3 <= liveClientMessageMaxBytes) {
    return message;
  }
  return new TextEncoder().encode(message).length <= liveClientMessageMaxBytes
    ? message
    : undefined;
};
