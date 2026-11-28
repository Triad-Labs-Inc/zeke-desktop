import {
  type ChannelMessagesViewEncoded,
  type Message,
  type MessagePage,
  messagePageSize,
  type MessagesStatus,
  MessageView,
  type MessageViewEncoded,
  type OlderMessagesStatus,
} from "@zeke/shared";
import { Schema } from "effect";
import { type ChannelKey, type ChannelOnScreen, isSameChannel } from "../channels/channelLists.ts";

/**
 * What the app knows about the messages of the channel on screen, and the
 * messages the person wrote that are not saved yet. Plain values and pure
 * functions; `Messages` keeps them in one `Ref` and tells the window after
 * every change.
 *
 * The rule for this file and every later change to it: messages from the
 * server enter the state through {@link addMessages} and nothing else,
 * whatever their source: a loaded page, the answer to a send, and later
 * the live feed and the local cache. It is the one place that keeps the
 * list in order, free of duplicates and without a gap, and that clears an
 * unsent message once the server shows it saved.
 *
 * Rules:
 *
 * - The messages follow the channel on screen (`followChannel`), as
 *   `Channels` reports it: loaded with the account's token, and only while
 *   that account is `signed-in`. Another channel starts from nothing: there
 *   is no cache of other channels yet.
 * - The loaded messages are one run with no gap, oldest first, ending at
 *   the newest loaded. Reloading loads the newest page; when it does not
 *   reach back to the run (more than a page arrived meanwhile), it replaces
 *   the run.
 * - The live connection says how far the channel has got
 *   (`noteLatestSequence`), and so does every page's `latestSequence`.
 *   While the newest loaded message is behind that, the app catches up
 *   (`startCatchUp`): with the `after` route from the newest loaded
 *   message, page after page while `hasMore`, one load at a time. When more
 *   than a page is missing it loads the newest page instead, by the rule
 *   above, so a long absence costs one request, not many. A notice that
 *   arrives late, twice or out of order only raises a number that is
 *   already as high, so it changes nothing.
 * - Only the latest load of each kind counts: the newest page and the
 *   older page each keep the number of their load still out, and an answer
 *   applies only while it is still that number. Another channel starts
 *   afresh, so a late answer changes nothing.
 * - A failed load keeps the messages it had and only changes the status: a
 *   failure is not "no messages".
 * - A token the server answered 401 for is not used again by itself
 *   (`refusedToken`): `Messages` asks `Accounts` to check it, and while
 *   it is checked the token leaves and comes back, which would otherwise
 *   load again, be refused again, and loop when the server disagrees with
 *   itself. Only the window's refresh and the person's actions use it.
 * - A message being sent is the channel's unsent message, kept per channel
 *   (account, workspace and channel), at most {@link maxUnsentMessages}.
 *   One send at a time per channel. A failed one keeps its text and its
 *   `clientMessageId`. Trying again is the one way to send it again: its
 *   own request, which carries no text ({@link startRetry}). It sends the
 *   failed message with its id, so the server saves it at most once, even
 *   when the first send was saved and only its answer was lost, and does
 *   nothing once a load showed it saved. Any send of text
 *   ({@link startSend}) is a new message with a new id, even the same
 *   text, and replaces the failed one.
 */

/** The messages of the channel on screen. */
export interface ChannelMessages {
  /** The channel the messages are for, and the token they are loaded with. */
  readonly target: ChannelOnScreen;
  readonly status: MessagesStatus;
  /**
   * The loaded messages, oldest first, with no gap, each already as the
   * window gets it: built once when it enters, so telling the window after
   * a change copies nothing (see {@link addMessages}).
   */
  readonly messages: ReadonlyArray<MessageViewEncoded>;
  /** Whether older messages exist before the first one loaded. */
  readonly hasOlder: boolean;
  readonly olderStatus: OlderMessagesStatus;
  /** The number of the newest page's load still out, if any. */
  readonly load: number | undefined;
  /** The number of the older page's load still out, if any. */
  readonly olderLoad: number | undefined;
  /**
   * The channel's latest sequence as far as the app has heard: from the
   * live connection, and from the pages it loaded. Ahead of the newest
   * loaded message, it is what `startCatchUp` loads up to.
   */
  readonly latestKnown: number;
  /** The number of the catch-up load still out, if any. */
  readonly catchUp: number | undefined;
}

/** A message the person wrote that is not saved yet. */
export interface UnsentMessage extends ChannelKey {
  readonly clientMessageId: string;
  readonly text: string;
  readonly status: "sending" | "failed";
  /** Why it failed, for people; `null` while sending. */
  readonly problem: string | null;
}

/**
 * How many channels' unsent messages are kept, the most recent first. Each
 * is at most one message, so this bounds the memory whatever someone does;
 * the oldest is dropped first.
 */
export const maxUnsentMessages = 50;

export interface MessagesState {
  /** `undefined` when no channel is on screen. */
  readonly channel: ChannelMessages | undefined;
  /** The number of the last load of any kind, to number the next one. */
  readonly lastLoad: number;
  /** The unsent messages, the most recent first. */
  readonly unsent: ReadonlyArray<UnsentMessage>;
  /** The last token the server answered 401 for, which `followChannel` does not load with. */
  readonly refusedToken: string | undefined;
  readonly notice: string | null;
}

export const noMessages: MessagesState = {
  channel: undefined,
  lastLoad: 0,
  unsent: [],
  refusedToken: undefined,
  notice: null,
};

/** The server answered 401 for `token`: `followChannel` stops loading with it. */
export const refuseToken = (state: MessagesState, token: string): MessagesState => ({
  ...state,
  refusedToken: token,
});

/** Whether `key` is the channel on screen, whatever token it is loaded with. */
export const isOnScreen = (state: MessagesState, key: ChannelKey) =>
  state.channel !== undefined && isSameChannel(state.channel.target, key);

/**
 * Whether `key` is still the channel on screen, loaded with `token`: an
 * action's follow-up applies only then.
 */
const isTarget = (state: MessagesState, key: ChannelKey, token: string) =>
  isOnScreen(state, key) && state.channel?.target.token === token;

/**
 * Whether a message of `key` at `sequence` would leave a gap after the
 * loaded run, so that {@link addMessages} would replace the run with it:
 * only while `key` is on screen with messages loaded.
 */
const leavesGap = (state: MessagesState, key: ChannelKey, sequence: number) => {
  const last = isOnScreen(state, key) ? state.channel?.messages.at(-1)?.sequence : undefined;
  return last !== undefined && sequence > last + 1;
};

/** A load of the newest page to run with `token`. */
export interface StartedMessagesLoad extends ChannelKey {
  readonly token: string;
  readonly load: number;
}

/** A load of the page before sequence `before`, to run with `token`. */
interface StartedOlderLoad extends StartedMessagesLoad {
  readonly before: number;
}

/** Starts a load of the newest page, if a channel with a token is on screen. */
export const startNewestLoad = (
  state: MessagesState,
): readonly [StartedMessagesLoad | undefined, MessagesState] => {
  const { channel } = state;
  if (channel === undefined || channel.target.token === undefined) {
    return [undefined, state];
  }
  const load = state.lastLoad + 1;
  const { accountId, workspaceId, channelId, token } = channel.target;
  return [
    { accountId, workspaceId, channelId, token, load },
    { ...state, lastLoad: load, channel: { ...channel, load } },
  ];
};

/**
 * Brings the state in line with the channel on screen. Another channel
 * starts from nothing; the same channel with a new token is loaded again
 * and keeps its messages meanwhile. Returns the load to start, if any, and
 * the very same state when nothing changed, so `Messages` can skip telling
 * the window.
 */
export const followChannel = (
  state: MessagesState,
  target: ChannelOnScreen | undefined,
): readonly [StartedMessagesLoad | undefined, MessagesState] => {
  if (target === undefined) {
    return [undefined, state.channel === undefined ? state : { ...state, channel: undefined }];
  }
  const current = state.channel;
  const isRefused = target.token !== undefined && target.token === state.refusedToken;
  const startLoadUnlessRefused = (next: MessagesState) =>
    isRefused ? ([undefined, next] as const) : startNewestLoad(next);
  if (current === undefined || !isSameChannel(current.target, target)) {
    return startLoadUnlessRefused({
      ...state,
      channel: {
        target,
        status: target.token === undefined || isRefused ? "unreachable" : "loading",
        messages: [],
        hasOlder: false,
        olderStatus: "idle",
        load: undefined,
        olderLoad: undefined,
        latestKnown: 0,
        catchUp: undefined,
      },
    });
  }
  if (current.target.token === target.token) {
    return [undefined, state];
  }
  if (target.token === undefined) {
    // The account is being checked again, or could not be: keep the
    // messages, send nothing, and forget the loads still out.
    return [
      undefined,
      {
        ...state,
        channel: {
          ...current,
          target,
          status: "unreachable",
          load: undefined,
          olderLoad: undefined,
          catchUp: undefined,
          olderStatus: current.olderStatus === "loading" ? "idle" : current.olderStatus,
        },
      },
    ];
  }
  return startLoadUnlessRefused({ ...state, channel: { ...current, target } });
};

/** What a load's answer was: the page, or a failure. */
type MessagesLoadOutcome =
  { readonly kind: "loaded"; readonly page: MessagePage } | { readonly kind: "failed" };

/** Records the answer of the newest page's load number `load`, if it is still the latest. */
export const finishNewestLoad = (
  state: MessagesState,
  load: number,
  outcome: MessagesLoadOutcome,
): MessagesState => {
  const { channel } = state;
  if (channel === undefined || channel.load !== load) {
    return state;
  }
  if (outcome.kind === "failed") {
    return { ...state, channel: { ...channel, status: "unreachable", load: undefined } };
  }
  const { page } = outcome;
  const added = addMessages(
    {
      ...state,
      // The token works again, so it may be followed again.
      refusedToken: state.refusedToken === channel.target.token ? undefined : state.refusedToken,
      channel: {
        ...channel,
        status: "loaded",
        load: undefined,
        latestKnown: Math.max(channel.latestKnown, page.latestSequence),
      },
    },
    channel.target,
    page.messages,
  );
  // `hasMore` says whether messages exist before this page, so it is the
  // run's `hasOlder` only when the page holds the oldest loaded message.
  const first = added.channel?.messages[0]?.sequence;
  const pageFirst = page.messages[0]?.sequence;
  if (added.channel === undefined || (first !== undefined && pageFirst !== first)) {
    return added;
  }
  return { ...added, channel: { ...added.channel, hasOlder: page.hasMore } };
};

/**
 * Starts a load of the page before the first loaded message: only when
 * there are older messages, a token, and no such load is out already.
 */
export const startOlderLoad = (
  state: MessagesState,
): readonly [StartedOlderLoad | undefined, MessagesState] => {
  const { channel } = state;
  const first = channel?.messages[0]?.sequence;
  if (
    channel === undefined ||
    channel.target.token === undefined ||
    channel.olderLoad !== undefined ||
    !channel.hasOlder ||
    first === undefined
  ) {
    return [undefined, state];
  }
  const load = state.lastLoad + 1;
  const { accountId, workspaceId, channelId, token } = channel.target;
  return [
    { accountId, workspaceId, channelId, token, load, before: first },
    {
      ...state,
      lastLoad: load,
      channel: { ...channel, olderLoad: load, olderStatus: "loading" },
    },
  ];
};

/** Records the answer of the older page's load number `load`, if it is still the latest. */
export const finishOlderLoad = (
  state: MessagesState,
  load: number,
  outcome: MessagesLoadOutcome,
): MessagesState => {
  const { channel } = state;
  if (channel === undefined || channel.olderLoad !== load) {
    return state;
  }
  if (outcome.kind === "failed") {
    return {
      ...state,
      channel: { ...channel, olderLoad: undefined, olderStatus: "failed" },
    };
  }
  const added = addMessages(
    { ...state, channel: { ...channel, olderLoad: undefined, olderStatus: "idle" } },
    channel.target,
    outcome.page.messages,
  );
  if (added.channel === undefined) {
    return added;
  }
  return { ...added, channel: { ...added.channel, hasOlder: outcome.page.hasMore } };
};

/**
 * The live connection says `key`'s latest sequence is now at least
 * `sequence`. Only the channel on screen keeps it: there is no cache of
 * other channels yet. A lower or repeated number changes nothing.
 */
export const noteLatestSequence = (
  state: MessagesState,
  key: ChannelKey,
  sequence: number,
): MessagesState => {
  const { channel } = state;
  if (channel === undefined || !isOnScreen(state, key) || sequence <= channel.latestKnown) {
    return state;
  }
  return { ...state, channel: { ...channel, latestKnown: sequence } };
};

/** The sequence of the newest loaded message of the channel on screen, 0 for none. */
export const newestLoadedSequence = (state: MessagesState) =>
  state.channel?.messages.at(-1)?.sequence ?? 0;

/**
 * The newest loaded message's sequence in `key` (0 when none is loaded),
 * or `undefined` when `key` is not the channel on screen.
 */
export const newestLoadedIn = (state: MessagesState, key: ChannelKey): number | undefined =>
  isOnScreen(state, key) ? newestLoadedSequence(state) : undefined;

/**
 * The sequence of each author's newest loaded message in `key`, by user
 * id, or `undefined` when `key` is not the channel on screen.
 */
export const newestPostsIn = (
  state: MessagesState,
  key: ChannelKey,
): ReadonlyMap<string, number> | undefined => {
  if (!isOnScreen(state, key)) {
    return undefined;
  }
  const newest = new Map<string, number>();
  // Oldest first, so the last one seen of each author is their newest.
  for (const message of state.channel?.messages ?? []) {
    if (message.author !== null) {
      newest.set(message.author.userId, message.sequence);
    }
  }
  return newest;
};

/** A catch-up load: the page after sequence `after`, to run with `token`. */
export interface StartedCatchUp extends StartedMessagesLoad {
  readonly after: number;
}

/**
 * What {@link startCatchUp} started: the page after the newest loaded
 * message, or, when more than a page is missing, the newest page.
 */
export type CatchUpStep =
  | { readonly kind: "after"; readonly load: StartedCatchUp }
  | { readonly kind: "newest"; readonly load: StartedMessagesLoad };

/**
 * Starts catching up the channel on screen, when the newest loaded message
 * is behind `latestKnown`. Nothing while another load of the newest
 * messages or a catch-up is out (its answer may be all that is missing,
 * and the caller looks again after it), before the first load has
 * answered, without a token, or with a token the server refused.
 */
export const startCatchUp = (
  state: MessagesState,
): readonly [CatchUpStep | undefined, MessagesState] => {
  const { channel } = state;
  if (
    channel === undefined ||
    channel.target.token === undefined ||
    channel.target.token === state.refusedToken ||
    channel.status === "loading" ||
    channel.load !== undefined ||
    channel.catchUp !== undefined
  ) {
    return [undefined, state];
  }
  // An empty channel is caught up from its start.
  const newestLoaded = channel.messages.at(-1)?.sequence ?? 0;
  if (channel.latestKnown <= newestLoaded) {
    return [undefined, state];
  }
  if (channel.latestKnown - newestLoaded > messagePageSize) {
    const [load, next] = startNewestLoad(state);
    return [load === undefined ? undefined : { kind: "newest", load }, next];
  }
  const load = state.lastLoad + 1;
  const { accountId, workspaceId, channelId, token } = channel.target;
  return [
    {
      kind: "after",
      load: { accountId, workspaceId, channelId, token, load, after: newestLoaded },
    },
    { ...state, lastLoad: load, channel: { ...channel, catchUp: load } },
  ];
};

/**
 * Records the answer of the catch-up load number `load`, if it is still
 * the latest. Its messages enter through {@link addMessages}; a failure
 * keeps the messages and only changes the status, as for any load.
 */
export const finishCatchUp = (
  state: MessagesState,
  load: number,
  outcome: MessagesLoadOutcome,
): MessagesState => {
  const { channel } = state;
  if (channel === undefined || channel.catchUp !== load) {
    return state;
  }
  if (outcome.kind === "failed") {
    return { ...state, channel: { ...channel, status: "unreachable", catchUp: undefined } };
  }
  const { page } = outcome;
  const latestKnown = Math.max(channel.latestKnown, page.latestSequence);
  return addMessages(
    { ...state, channel: { ...channel, status: "loaded", catchUp: undefined, latestKnown } },
    channel.target,
    page.messages,
  );
};

const encodeMessageView = Schema.encodeSync(MessageView);

/**
 * A message as the window gets it, from the account `accountId`'s point of
 * view. The author's picture is left out: the window cannot load it.
 */
const toMessageView = (message: Message, accountId: string): MessageViewEncoded =>
  encodeMessageView({
    id: message.id,
    sequence: message.sequence,
    author:
      message.author === null ? null : { userId: message.author.userId, name: message.author.name },
    isOwn: message.author?.userId === accountId,
    text: message.text,
    sentAt: message.createdAt,
  });

/**
 * Two runs with no gap merged into one, oldest first, each sequence once.
 * A message never changes once saved, so for a sequence in both, the one
 * already loaded is kept.
 */
const mergeRuns = (
  loaded: ReadonlyArray<MessageViewEncoded>,
  incoming: ReadonlyArray<MessageViewEncoded>,
): ReadonlyArray<MessageViewEncoded> => {
  const loadedFirst = loaded[0]?.sequence ?? 0;
  const loadedLast = loaded.at(-1)?.sequence ?? 0;
  const incomingFirst = incoming[0]?.sequence ?? 0;
  const incomingLast = incoming.at(-1)?.sequence ?? 0;
  // The common cases, without walking the whole run: a page that only
  // adds newer messages, or only older ones.
  if (incomingFirst > loadedLast) {
    return [...loaded, ...incoming];
  }
  if (incomingLast < loadedFirst) {
    return [...incoming, ...loaded];
  }
  const merged: Array<MessageViewEncoded> = [];
  let left = 0;
  let right = 0;
  for (;;) {
    const fromLoaded = loaded[left];
    const fromIncoming = incoming[right];
    if (fromLoaded === undefined) {
      return [...merged, ...incoming.slice(right)];
    }
    if (fromIncoming === undefined) {
      return [...merged, ...loaded.slice(left)];
    }
    if (fromLoaded.sequence <= fromIncoming.sequence) {
      merged.push(fromLoaded);
      left += 1;
      if (fromLoaded.sequence === fromIncoming.sequence) {
        right += 1;
      }
    } else {
      merged.push(fromIncoming);
      right += 1;
    }
  }
};

/**
 * The one way messages from the server enter the state; see the top of
 * this file. `messages` are messages of the channel `key`, in any order.
 *
 * - While `key` is the channel on screen, they join the loaded run: merged
 *   when they overlap it or continue it. When they are all newer and leave
 *   a gap after it, they replace it (older messages then exist), and an
 *   older page's load still out is forgotten, since its answer would no
 *   longer join the run. Messages older than the run with a gap before it
 *   are left out.
 * - Whatever channel is on screen, an unsent message of `key` whose
 *   `clientMessageId` one of them has, written by this account, is saved:
 *   it is no longer unsent. So a message whose answer was lost is cleared
 *   by the next load that shows it.
 */
export const addMessages = (
  state: MessagesState,
  key: ChannelKey,
  messages: ReadonlyArray<Message>,
): MessagesState => {
  const ownClientIds = new Set(
    messages
      .filter((message) => message.author?.userId === key.accountId)
      .map((message) => message.clientMessageId),
  );
  const unsent = state.unsent.filter(
    (entry) => !(isSameChannel(entry, key) && ownClientIds.has(entry.clientMessageId)),
  );
  const next = unsent.length === state.unsent.length ? state : { ...state, unsent };

  const { channel } = next;
  if (channel === undefined || !isSameChannel(channel.target, key)) {
    return next;
  }
  const incoming: Array<MessageViewEncoded> = [];
  let previous = 0;
  for (const message of messages
    .filter((candidate) => candidate.channelId === key.channelId)
    .toSorted((left, right) => left.sequence - right.sequence)) {
    if (message.sequence !== previous) {
      incoming.push(toMessageView(message, key.accountId));
      previous = message.sequence;
    }
  }
  const first = incoming[0]?.sequence;
  const last = incoming.at(-1)?.sequence;
  const loadedFirst = channel.messages[0]?.sequence;
  const loadedLast = channel.messages.at(-1)?.sequence;
  if (first === undefined || last === undefined) {
    return next;
  }
  if (loadedFirst === undefined || loadedLast === undefined) {
    // Sequences start at 1 with no gaps, so older messages exist exactly
    // when the first is later than 1. A page that says otherwise (its
    // `hasMore`) overrides this in `finishNewestLoad` and `finishOlderLoad`.
    return {
      ...next,
      channel: { ...channel, messages: incoming, hasOlder: first > 1 },
    };
  }
  if (first > loadedLast + 1) {
    return {
      ...next,
      channel: {
        ...channel,
        messages: incoming,
        hasOlder: true,
        olderLoad: undefined,
        olderStatus: "idle",
      },
    };
  }
  if (last < loadedFirst - 1) {
    return next;
  }
  return { ...next, channel: { ...channel, messages: mergeRuns(channel.messages, incoming) } };
};

/** The unsent message of `key`, if any. */
const unsentOf = (state: MessagesState, key: ChannelKey) =>
  state.unsent.find((entry) => isSameChannel(entry, key));

/** A send to run: the message, with the id that makes it happen once. */
export interface StartedSend extends ChannelKey {
  readonly clientMessageId: string;
  readonly text: string;
}

/**
 * Makes `text` the unsent message of `key`, being sent with
 * `clientMessageId`, and returns the send to run; `undefined` while a send
 * of `key` is out already. A failed unsent message of `key` is replaced.
 * A new message passes a new id; only {@link startRetry} passes the failed
 * message's own (see the top of this file).
 */
export const startSend = (
  state: MessagesState,
  key: ChannelKey,
  text: string,
  clientMessageId: string,
): readonly [StartedSend | undefined, MessagesState] => {
  if (unsentOf(state, key)?.status === "sending") {
    return [undefined, state];
  }
  const entry: UnsentMessage = {
    accountId: key.accountId,
    workspaceId: key.workspaceId,
    channelId: key.channelId,
    clientMessageId,
    text,
    status: "sending",
    problem: null,
  };
  return [
    { ...key, clientMessageId, text },
    {
      ...state,
      unsent: [entry, ...state.unsent.filter((other) => !isSameChannel(other, key))].slice(
        0,
        maxUnsentMessages,
      ),
    },
  ];
};

/**
 * Sends the failed unsent message of `key` again, with its own text and
 * id, and returns the send to run. `undefined` when `key` has no failed
 * message: none (a load showed it saved, so a retry that lost that race
 * does nothing), or one being sent already.
 */
export const startRetry = (
  state: MessagesState,
  key: ChannelKey,
): readonly [StartedSend | undefined, MessagesState] => {
  const current = unsentOf(state, key);
  if (current?.status !== "failed") {
    return [undefined, state];
  }
  return startSend(state, key, current.text, current.clientMessageId);
};

/** A send the server saved: the message it answered with, for `key`, sent with `token`. */
export interface SavedSend extends ChannelKey {
  readonly token: string;
  readonly clientMessageId: string;
  readonly message: Message;
}

/**
 * What `Messages` does after {@link finishSavedSend}:
 *
 * - `shown`: the message is in the list and no longer unsent; run
 *   `reload`, if any, without waiting for it, since others may have posted
 *   too.
 * - `loadFirst`: others posted since the last load, so the message alone
 *   would replace the list (see {@link addMessages}). Run `load`, which
 *   holds it, then {@link finishSavedSendAfterLoad}.
 */
type SavedSendStep =
  | { readonly kind: "shown"; readonly reload: StartedMessagesLoad | undefined }
  | { readonly kind: "loadFirst"; readonly load: StartedMessagesLoad };

/** The message of `send` added, and its unsent message cleared. */
const addSaved = (state: MessagesState, send: SavedSend) =>
  finishSend(addMessages(state, send, [send.message]), send, send.clientMessageId);

/**
 * Records that the server saved `send`, and says what to do next (see
 * {@link SavedSendStep}). When the message continues the loaded run, or
 * its channel is no longer on screen with that token, it is added at once
 * and the text box clears.
 */
export const finishSavedSend = (
  state: MessagesState,
  send: SavedSend,
): readonly [SavedSendStep, MessagesState] => {
  const onScreen = isTarget(state, send, send.token);
  if (onScreen && leavesGap(state, send, send.message.sequence)) {
    const [load, loading] = startNewestLoad(state);
    if (load !== undefined) {
      return [{ kind: "loadFirst", load }, loading];
    }
  }
  const saved = addSaved(state, send);
  if (!onScreen) {
    return [{ kind: "shown", reload: undefined }, saved];
  }
  const [reload, reloading] = startNewestLoad(saved);
  return [{ kind: "shown", reload }, reloading];
};

/**
 * After the `load` that {@link finishSavedSend} asked for has finished,
 * well or not: the message is saved, so it is no longer unsent. It is added
 * as `addMessages` decides, unless a newer load of the newest page is still
 * out: that load superseded `load`, whose answer was dropped, and it holds
 * the message, so adding it now would only shrink the list to that one
 * message until the newer answer lands.
 */
export const finishSavedSendAfterLoad = (
  state: MessagesState,
  send: SavedSend,
  load: number,
): MessagesState => {
  const loadOut = isOnScreen(state, send) ? state.channel?.load : undefined;
  if (loadOut !== undefined && loadOut !== load) {
    return finishSend(state, send, send.clientMessageId);
  }
  return addSaved(state, send);
};

/** The send of `clientMessageId` to `key` was saved: it is no longer unsent. */
export const finishSend = (
  state: MessagesState,
  key: ChannelKey,
  clientMessageId: string,
): MessagesState => ({
  ...state,
  unsent: state.unsent.filter(
    (entry) => !(isSameChannel(entry, key) && entry.clientMessageId === clientMessageId),
  ),
});

/**
 * The send of `clientMessageId` to `key` failed: it stays unsent, with its
 * text, its id and `problem`. Nothing changes when it is no longer the
 * unsent message of `key` (a load showed it saved meanwhile).
 */
export const failSend = (
  state: MessagesState,
  key: ChannelKey,
  clientMessageId: string,
  problem: string,
): MessagesState => ({
  ...state,
  unsent: state.unsent.map((entry) =>
    isSameChannel(entry, key) && entry.clientMessageId === clientMessageId
      ? { ...entry, status: "failed", problem }
      : entry,
  ),
});

/** Forgets the unsent message of a channel that is gone for the person. */
export const forgetChannel = (state: MessagesState, key: ChannelKey): MessagesState => ({
  ...state,
  unsent: state.unsent.filter((entry) => !isSameChannel(entry, key)),
});

/** Forgets the unsent messages of every channel of a workspace that is gone for the person. */
export const forgetWorkspace = (
  state: MessagesState,
  accountId: string,
  workspaceId: string,
): MessagesState => ({
  ...state,
  unsent: state.unsent.filter(
    (entry) => entry.accountId !== accountId || entry.workspaceId !== workspaceId,
  ),
});

/**
 * The messages as the window sees them: no token, no load numbers, and no
 * id the window has no use for. `null` when no channel is on screen. The
 * messages are the stored array itself, already as the window gets it.
 */
export const messagesForView = (state: MessagesState): ChannelMessagesViewEncoded | null => {
  const { channel } = state;
  if (channel === undefined) {
    return null;
  }
  const unsent = unsentOf(state, channel.target);
  return {
    accountId: channel.target.accountId,
    workspaceId: channel.target.workspaceId,
    channelId: channel.target.channelId,
    status: channel.status,
    messages: channel.messages,
    hasOlder: channel.hasOlder,
    olderStatus: channel.olderStatus,
    unsent:
      unsent === undefined
        ? null
        : { text: unsent.text, status: unsent.status, problem: unsent.problem },
  };
};
