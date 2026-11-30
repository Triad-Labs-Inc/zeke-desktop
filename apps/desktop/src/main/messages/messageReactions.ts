import {
  ChannelNotFound,
  ConversationPersonGone,
  type MessageViewEncoded,
  MessageNotFound,
  NotSignedIn,
  type ReactionFailureView,
  type ReactionProblem,
  TooManyReactions,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import { type ChannelKey, channelKeyText, isSameChannel } from "../channelKey.ts";
import { type SetReactionFailure, ServerUnreachable } from "../ServerApi.ts";

/**
 * The rules of the person's reactions, as pure functions over
 * {@link ReactionWishes} and {@link ReactionFailures}. `Messages.ts` keeps
 * both in its state, runs these, and sends the requests they return.
 *
 * - A reaction needs the server: it is never queued on this computer. With
 *   no connection it fails at once (`offline`), and the window offers Try
 *   again and a way to dismiss the failure.
 * - A press shows at once: the person's wish (on or off) is kept per
 *   message and emoji, and shown over the server's reactions
 *   ({@link withReactionWishesShown}), which recomputes that one pill's
 *   `count` and `reacted` from the server's list, never by adding to what
 *   was shown: the server's answer, or anyone else's reaction read
 *   meanwhile, replaces the list, and the wish applies to it again, so
 *   nothing counts twice. The others named (`people`) are the server's.
 * - One request is out per message and emoji at a time. A newer press while
 *   it is out changes the wish at once and waits; when the request answers,
 *   the wish goes if the answer already says it, else the newer wish goes
 *   as the next request ({@link finishReaction}), also after a failure,
 *   whose request may have reached the server: press and press again
 *   quickly adds, then takes back.
 * - The answer carries the message as the server has it, with the change it
 *   took: it replaces the message in the same step that ends the wish, so
 *   the pill never flickers back. A failure ends the wish (the pill is as
 *   the server has it) and leaves a {@link ReactionFailure}, unless a newer
 *   wish waits (that one goes instead). A message gone (404) ends it with
 *   no failure.
 * - A failure is classified in one place ({@link classifyReactionFailure}).
 */

/** The person's wish for one emoji on one message, while a request about it is out. */
export interface ReactionWish {
  readonly key: ChannelKey;
  readonly messageId: string;
  readonly emoji: string;
  /** What the person wants now: reacted (`true`) or not. Shown over the server's list. */
  readonly on: boolean;
  /** What the request out asks for. */
  readonly out: boolean;
}

/** The wishes with a request out, by {@link reactionKeyOf}. */
export type ReactionWishes = ReadonlyMap<string, ReactionWish>;

/** A press that did not take: the window shows it with Try again and a way to dismiss it. */
export interface ReactionFailure {
  readonly key: ChannelKey;
  readonly messageId: string;
  readonly emoji: string;
  readonly on: boolean;
  readonly problem: ReactionProblem;
}

/** The failures, by {@link reactionKeyOf}: one per message and emoji, the newest. */
export type ReactionFailures = ReadonlyMap<string, ReactionFailure>;

export const noReactionWishes: ReactionWishes = new Map();
export const noReactionFailures: ReactionFailures = new Map();

/** The key of one emoji on one message: ids hold no space, and an emoji holds none either. */
export const reactionKeyOf = (key: ChannelKey, messageId: string, emoji: string) =>
  `${channelKeyText(key)} ${messageId} ${emoji}`;

/** A request to send: add (`on`) or take back the person's `emoji` on `messageId` in `key`. */
export interface ReactionRequest {
  readonly key: ChannelKey;
  readonly messageId: string;
  readonly emoji: string;
  readonly on: boolean;
}

/** The wishes and failures, as a step of the rules leaves them. */
export interface ReactionState {
  readonly wishes: ReactionWishes;
  readonly failures: ReactionFailures;
}

const withEntry = <A>(map: ReadonlyMap<string, A>, key: string, value: A): ReadonlyMap<string, A> =>
  new Map(map).set(key, value);

const without = <A>(map: ReadonlyMap<string, A>, key: string): ReadonlyMap<string, A> => {
  if (!map.has(key)) {
    return map;
  }
  const next = new Map(map);
  next.delete(key);
  return next;
};

/**
 * The person pressed `emoji` on `messageId`, wanting it `on` or off;
 * `reacted` is whether the server's copy the window showed says they
 * reacted. The request to send now, if none is out for it; with one out,
 * the wish changes and waits. A press that asks for what the server's copy
 * already says sends nothing. Either way an earlier failure of that emoji
 * there is replaced (dropped).
 */
export const startReaction = (
  current: ReactionState,
  key: ChannelKey,
  messageId: string,
  emoji: string,
  on: boolean,
  reacted: boolean,
): readonly [ReactionRequest | undefined, ReactionState] => {
  const reactionKey = reactionKeyOf(key, messageId, emoji);
  const failures = without(current.failures, reactionKey);
  const known = current.wishes.get(reactionKey);
  if (known !== undefined) {
    return [
      undefined,
      {
        wishes:
          known.on === on
            ? current.wishes
            : withEntry(current.wishes, reactionKey, { ...known, on }),
        failures,
      },
    ];
  }
  if (on === reacted) {
    return [undefined, { wishes: current.wishes, failures }];
  }
  return [
    { key, messageId, emoji, on },
    {
      wishes: withEntry(current.wishes, reactionKey, { key, messageId, emoji, on, out: on }),
      failures,
    },
  ];
};

/** What the server answered a reaction, as far as the wish cares. */
export type ReactionOutcome =
  | { readonly kind: "done" }
  | { readonly kind: "gone" }
  | { readonly kind: "failed"; readonly problem: ReactionProblem };

/**
 * The answer to the request `sent` came. Gone: the wish ends with nothing
 * to show. Otherwise, a newer opposite wish goes now as the next request,
 * after a failure too: a failure does not say the server did not take
 * `sent` (a timeout can come after it arrived), and the request is
 * idempotent, so the person's last press is what the server ends with.
 * With no newer wish, done ends the wish (the answer's message shows it),
 * and failed ends it with a failure to show. Nothing for a wish whose
 * request is not `sent`.
 */
export const finishReaction = (
  current: ReactionState,
  sent: ReactionRequest,
  outcome: ReactionOutcome,
): readonly [ReactionRequest | undefined, ReactionState] => {
  const reactionKey = reactionKeyOf(sent.key, sent.messageId, sent.emoji);
  const known = current.wishes.get(reactionKey);
  if (known === undefined || known.out !== sent.on) {
    return [undefined, current];
  }
  const ended = without(current.wishes, reactionKey);
  if (outcome.kind === "gone") {
    return [undefined, { wishes: ended, failures: current.failures }];
  }
  if (known.on !== sent.on) {
    return [
      { ...sent, on: known.on },
      {
        wishes: withEntry(current.wishes, reactionKey, { ...known, out: known.on }),
        failures: current.failures,
      },
    ];
  }
  if (outcome.kind === "done") {
    return [undefined, { wishes: ended, failures: current.failures }];
  }
  return [
    undefined,
    {
      wishes: ended,
      failures: withEntry(current.failures, reactionKey, {
        key: sent.key,
        messageId: sent.messageId,
        emoji: sent.emoji,
        on: sent.on,
        problem: outcome.problem,
      }),
    },
  ];
};

/**
 * Try again: the failed press of `emoji` on `messageId` as a new press, its
 * `on` against what the server's copy says now (`reacted`). Nothing for a
 * press that did not fail.
 */
export const retryReaction = (
  current: ReactionState,
  key: ChannelKey,
  messageId: string,
  emoji: string,
  reacted: boolean,
): readonly [ReactionRequest | undefined, ReactionState] => {
  const failure = current.failures.get(reactionKeyOf(key, messageId, emoji));
  return failure === undefined
    ? [undefined, current]
    : startReaction(current, key, messageId, emoji, failure.on, reacted);
};

/** Dismiss: drops the failure of `emoji` on `messageId`. */
export const dismissReactionFailure = (
  failures: ReactionFailures,
  key: ChannelKey,
  messageId: string,
  emoji: string,
): ReactionFailures => without(failures, reactionKeyOf(key, messageId, emoji));

/** Whether a reaction's request is out in channel `key`. */
export const hasReactionOut = (wishes: ReactionWishes, key: ChannelKey) =>
  [...wishes.values()].some((wish) => isSameChannel(wish.key, key));

/**
 * The wishes and failures of the accounts `accountIds` only: an account
 * that signed out or was removed keeps none. The very same maps when that
 * drops none.
 */
export const keepReactionsOf = (
  current: ReactionState,
  accountIds: ReadonlySet<string>,
): ReactionState => {
  const wishes = [...current.wishes].filter(([, wish]) => accountIds.has(wish.key.accountId));
  const failures = [...current.failures].filter(([, failure]) =>
    accountIds.has(failure.key.accountId),
  );
  return {
    wishes: wishes.length === current.wishes.size ? current.wishes : new Map(wishes),
    failures: failures.length === current.failures.size ? current.failures : new Map(failures),
  };
};

/**
 * The failures with those of messages `messageIds` of `key` dropped (the
 * messages left the views: deleted). The very same map when that drops
 * nothing.
 */
export const withoutFailuresOf = (
  failures: ReactionFailures,
  key: ChannelKey,
  messageIds: ReadonlySet<string>,
): ReactionFailures => {
  if (messageIds.size === 0) {
    return failures;
  }
  const kept = [...failures].filter(
    ([, failure]) => !(isSameChannel(failure.key, key) && messageIds.has(failure.messageId)),
  );
  return kept.length === failures.size ? failures : new Map(kept);
};

/** The failures of channel `key`, as the window gets them. */
export const reactionFailuresForView = (
  failures: ReactionFailures,
  key: ChannelKey,
): ReadonlyArray<ReactionFailureView> =>
  [...failures.values()]
    .filter((failure) => isSameChannel(failure.key, key))
    .map((failure) => ({
      messageId: failure.messageId,
      emoji: failure.emoji,
      on: failure.on,
      problem: failure.problem,
    }));

/** One message's reactions as the window gets them. */
type ReactionsView = MessageViewEncoded["reactions"];

/**
 * `reactions`, the server's list, with the person's wish for `emoji`
 * (`on`) applied: the pill's `count` and `reacted` worked out from the
 * server's own, a new pill last, a pill whose count drops to 0 gone. The
 * very same list when the server's already says it.
 */
export const reactionsWithWish = (
  reactions: ReactionsView,
  emoji: string,
  on: boolean,
): ReactionsView => {
  const index = reactions.findIndex((reaction) => reaction.emoji === emoji);
  const pill = reactions[index];
  if ((pill?.reacted ?? false) === on) {
    return reactions;
  }
  if (pill === undefined) {
    return [...reactions, { emoji, count: 1, reacted: true, people: [] }];
  }
  const count = pill.count + (on ? 1 : -1);
  if (count <= 0) {
    return reactions.filter((_, at) => at !== index);
  }
  const next = [...reactions];
  next[index] = { ...pill, count, reacted: on };
  return next;
};

/** `message` with the wishes of `wishes` that name it applied; `message` itself when none changes it. */
const messageWithWishes = (
  message: MessageViewEncoded,
  wishes: ReadonlyArray<ReactionWish>,
): MessageViewEncoded => {
  let reactions = message.reactions;
  for (const wish of wishes) {
    if (wish.messageId === message.id) {
      reactions = reactionsWithWish(reactions, wish.emoji, wish.on);
    }
  }
  return reactions === message.reactions ? message : { ...message, reactions };
};

/**
 * The messages of channel `key` (the main list, the open thread's parent
 * and replies) with the person's wishes shown over the server's reactions.
 * The very same values when no wish names them: a list is walked only
 * while a wish of the channel is out, and wishes are few.
 */
export const withReactionWishesShown = <
  Shown extends {
    readonly messages: ReadonlyArray<MessageViewEncoded>;
    readonly parent: MessageViewEncoded | undefined;
    readonly replies: ReadonlyArray<MessageViewEncoded>;
  },
>(
  wishes: ReactionWishes,
  key: ChannelKey,
  shown: Shown,
): Shown => {
  const ofChannel = [...wishes.values()].filter((wish) => isSameChannel(wish.key, key));
  if (ofChannel.length === 0) {
    return shown;
  }
  const named = new Set(ofChannel.map((wish) => wish.messageId));
  const apply = (list: ReadonlyArray<MessageViewEncoded>) => {
    if (!list.some((message) => named.has(message.id))) {
      return list;
    }
    return list.map((message) =>
      named.has(message.id) ? messageWithWishes(message, ofChannel) : message,
    );
  };
  return {
    ...shown,
    messages: apply(shown.messages),
    parent: shown.parent === undefined ? undefined : messageWithWishes(shown.parent, ofChannel),
    replies: apply(shown.replies),
  };
};

/**
 * What a failed reaction means:
 *
 * - `failed`: the press shows as failed, with the problem;
 * - `sign-in`: likewise (`sign-in`), and the token goes to `Accounts`;
 * - `gone`: the message is not a message of this channel any more
 *   (deleted): the wish ends with no failure, and the changes are caught
 *   up so the row leaves;
 * - `place-gone`: the channel or the workspace is gone for the person: it
 *   is taken away as for a load, and the wish ends.
 *
 * A failure the route never answers in its own way (`RequestNotEncoded`,
 * a bug in the app) is `not-done`.
 */
export type ReactionFailureOutcome =
  | { readonly kind: "failed"; readonly problem: ReactionProblem }
  | { readonly kind: "sign-in" }
  | { readonly kind: "gone" }
  | { readonly kind: "place-gone" };

export const classifyReactionFailure = (failure: SetReactionFailure): ReactionFailureOutcome => {
  if (failure instanceof ServerUnreachable) {
    // `unavailable` is a 502, 503, 504 or 429: come back later, as for no
    // connection. An answer the app did not expect is not that.
    return failure.reason === "unexpected-answer"
      ? { kind: "failed", problem: "not-done" }
      : { kind: "failed", problem: "offline" };
  }
  if (failure instanceof NotSignedIn) {
    return { kind: "sign-in" };
  }
  if (failure instanceof MessageNotFound) {
    return { kind: "gone" };
  }
  if (failure instanceof TooManyReactions) {
    return { kind: "failed", problem: "too-many" };
  }
  if (failure instanceof ConversationPersonGone) {
    return { kind: "failed", problem: "person-left" };
  }
  if (failure instanceof WorkspaceActionNotAllowed) {
    return { kind: "failed", problem: "not-allowed" };
  }
  if (failure instanceof ChannelNotFound || failure instanceof WorkspaceNotFound) {
    return { kind: "place-gone" };
  }
  return { kind: "failed", problem: "not-done" };
};
