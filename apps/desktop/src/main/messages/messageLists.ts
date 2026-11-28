import {
  type ChannelMessagesViewEncoded,
  type Message,
  type MessagePage,
  messagePageMaxLimit,
  type MessagesStatus,
  type MessageViewEncoded,
  type OlderMessagesStatus,
  type UnsentMessageView,
} from "@zeke/shared";
import { type ChannelKey, isSameChannel } from "../channelKey.ts";
import { type ChannelOnScreen, statusWithoutToken } from "../channels/channelLists.ts";
import {
  beforePageStretch,
  feedPageStretch,
  isMainListMessage,
  joinRun,
  type MessageStretch,
  messagesInSpan,
  newestPageStretch,
  runAfter,
  type SequenceSpan,
  sentStretch,
} from "../cache/messageRuns.ts";
import {
  forgetChannelIn,
  forgetWorkspaceIn,
  keepAccountsIn,
  type LatestKnown,
  latestKnownOf as latestKnownIn,
  raiseLatestKnown as raiseLatestKnownIn,
} from "./latestKnown.ts";
import { mergeBySequence, summariesIn, toMessageView, withNewerSummaries } from "./messageViews.ts";
import { type OpenThread, threadAfterStretch, threadForView } from "./openThread.ts";
import { showsInMainList, unsentRepliesCountsOf } from "./sendQueue.ts";

/**
 * What the app knows about the messages of the channel on screen, and
 * which of the person's unsent messages are being sent. Plain values and
 * pure functions; `Messages` keeps them in one `Ref` and tells the window
 * after every change. The unsent messages themselves are a queue the local
 * cache keeps (see `sendQueue.ts` for the rules of sending).
 *
 * The rule for this file and every later change to it: messages from the
 * server enter the state through {@link addMessages} and nothing else,
 * whatever their source: a loaded page, the answer to a send, the live
 * feed and the local cache, each as a stretch with the span it covers
 * (`messageRuns.ts`). It is the one place that keeps the list in order,
 * free of duplicates and without a gap, and it feeds the open thread in
 * the same step (`threadAfterStretch`); a page of the thread itself
 * enters through `threadAfterPage` (see `threadLists.ts`). (An unsent
 * message leaves the queue in the same step that saves the server's copy
 * to the cache: `Cache.saveMessages` and `Cache.saveSentMessage`.)
 *
 * Rules:
 *
 * - The messages follow the channel on screen (`followChannel`), as
 *   `Channels` reports it. Another channel starts from the newest page the
 *   local cache holds for it, which enters through {@link addMessages}
 *   like any other source, whatever the account's status: the cache file
 *   is the account's own. Loads use the account's token, and only while
 *   that account is `signed-in`.
 * - The loaded messages are the main list's messages of one run, a span
 *   of sequences within which the app holds every one of them, by the
 *   rule of `messageRuns.ts`, which the cache follows too: a stretch that
 *   leaves a gap after the run replaces it, and so does a page read
 *   without replies that reaches past it. The run's `last` is how far the
 *   app knows the channel, which may be past its newest loaded message
 *   (the plain replies after it are not in the main list).
 * - The app knows each channel's latest sequence as far as it has heard
 *   (`latestKnown`, for every channel, not only the one on screen; see
 *   `latestKnown.ts`): from the live connection (`noteLatestSequence`),
 *   the latest sequences of a workspace after a reconnect
 *   (`noteLatestSequences`), and every page's `latestSequence`.
 * - Opening a channel, a refresh and a new token check for newer
 *   messages ({@link startCheckForNewer}): with the `after` route from the
 *   run's `last`, or the newest page when nothing is loaded or the
 *   channel is known to be more than {@link maxCatchUpDistance} ahead.
 *   While the run's `last` is behind `latestKnown`, the app
 *   catches up (`startCatchUp`) the same way, page after page while
 *   `hasMore`, one load at a time. Paging forward keeps the run, and the
 *   cache's history with it; far behind, one newest page is cheaper than
 *   many, and it replaces the run (older messages then load on scrolling
 *   up). A notice that arrives late, twice or out of order only raises a
 *   number that is already as high, so it changes nothing.
 * - Only the latest load of each kind counts: the newest page and the
 *   older page each keep the number of their load still out, and an answer
 *   applies only while it is still that number. Another channel starts
 *   afresh, so a late answer changes nothing.
 * - A failed load keeps the messages it had and only changes the status: a
 *   failure is not "no messages".
 * - A token the server answered 401 for is not used again by itself
 *   (`refusedTokens`): `Messages` asks `Accounts` to check it, and while
 *   it is checked the token leaves and comes back, which would otherwise
 *   load again, be refused again, and loop when the server disagrees with
 *   itself. Only the window's refresh and the person's actions use it.
 * - `sending` holds the `clientMessageId` of each unsent message whose send
 *   is out, and `offline` the accounts whose last send could not reach the
 *   server: both only for the view (`sendQueue.ts` decides what to send).
 */

/** The messages of the channel on screen. */
export interface ChannelMessages {
  /** The channel the messages are for, and the token they are loaded with. */
  readonly target: ChannelOnScreen;
  readonly status: MessagesStatus;
  /**
   * The loaded main-list messages of `run`, oldest first, each already as
   * the window gets it (see `messageViews.ts`).
   */
  readonly messages: ReadonlyArray<MessageViewEncoded>;
  /** The span of the run the messages are of (see the top); `undefined` until one is loaded. */
  readonly run: SequenceSpan | undefined;
  /** Whether older messages exist before the first one loaded. */
  readonly hasOlder: boolean;
  readonly olderStatus: OlderMessagesStatus;
  /** The number of the newest page's load still out, if any. */
  readonly load: number | undefined;
  /** The number of the older page's load still out, if any. */
  readonly olderLoad: number | undefined;
  /** The number of the catch-up load still out, if any. */
  readonly catchUp: number | undefined;
}

/** How many messages a catch-up asks for at a time: the most a page may hold. */
export const catchUpPageSize = messagePageMaxLimit;

/**
 * How many catch-up pages the app asks for, at most, before it loads the
 * newest page instead.
 */
export const maxCatchUpPages = 5;

/**
 * How far behind (in messages) a channel is caught up page by page; past
 * this it loads the newest page instead (see the rules above).
 */
export const maxCatchUpDistance = catchUpPageSize * maxCatchUpPages;

export interface MessagesState {
  /** `undefined` when no channel is on screen. */
  readonly channel: ChannelMessages | undefined;
  /**
   * The thread open beside the main list, in the channel on screen; it
   * closes when the channel changes (see `openThread.ts`).
   */
  readonly thread: OpenThread | undefined;
  /** The number of the last load of any kind, to number the next one. */
  readonly lastLoad: number;
  /** The `clientMessageId` of each unsent message whose send is out. */
  readonly sending: ReadonlySet<string>;
  /** The accounts whose last send could not reach the server, until one gets an answer. */
  readonly offline: ReadonlySet<string>;
  /**
   * Each channel's latest sequence as far as the app has heard. Ahead of
   * the run's `last`, it is what `startCatchUp` loads up to. It forgets
   * the channels found gone.
   */
  readonly latestKnown: LatestKnown;
  /**
   * The tokens the server answered 401 for, which `followChannel` does not
   * load with and `Messages` does not send with by itself, each until the
   * server answers it again or `Accounts` confirms it (`confirmToken`).
   */
  readonly refusedTokens: ReadonlySet<string>;
  readonly notice: string | null;
}

export const noMessages: MessagesState = {
  channel: undefined,
  thread: undefined,
  lastLoad: 0,
  sending: new Set(),
  offline: new Set(),
  latestKnown: new Map(),
  refusedTokens: new Set(),
  notice: null,
};

/** `key`'s latest sequence as far as the app has heard; 0 when it has heard nothing. */
const latestKnownOf = (state: MessagesState, key: ChannelKey) =>
  latestKnownIn(state.latestKnown, key);

/** The state with `key`'s latest sequence raised to `sequence`, if that is higher. */
export const raiseLatestKnown = (
  state: MessagesState,
  key: ChannelKey,
  sequence: number,
): MessagesState => {
  const latestKnown = raiseLatestKnownIn(state.latestKnown, key, sequence);
  return latestKnown === state.latestKnown ? state : { ...state, latestKnown };
};

/** The server answered 401 for `token`: `followChannel` stops loading with it. */
export const refuseToken = (state: MessagesState, token: string): MessagesState =>
  state.refusedTokens.has(token)
    ? state
    : { ...state, refusedTokens: new Set(state.refusedTokens).add(token) };

/**
 * `token` works again: `Accounts` confirmed it with the server after a 401
 * for it, or the server answered a load with it. It may be used again by
 * itself. The very same state for a token that is not refused.
 */
export const confirmToken = (state: MessagesState, token: string | undefined): MessagesState => {
  if (token === undefined || !state.refusedTokens.has(token)) {
    return state;
  }
  const refusedTokens = new Set(state.refusedTokens);
  refusedTokens.delete(token);
  return { ...state, refusedTokens };
};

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
 * only while `key` is on screen with a run loaded.
 */
const leavesGap = (state: MessagesState, key: ChannelKey, sequence: number) => {
  const last = isOnScreen(state, key) ? state.channel?.run?.last : undefined;
  return last !== undefined && sequence > last + 1;
};

/** A load of the newest page to run with `token`. */
export interface StartedMessagesLoad extends ChannelKey {
  readonly token: string;
  readonly load: number;
}

/**
 * A load of the page before sequence `before`: from the local cache first,
 * then, when it has none and there is a `token`, from the server.
 */
export interface StartedOlderLoad extends ChannelKey {
  readonly token: string | undefined;
  readonly load: number;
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

/** A catch-up load: the page after sequence `after`, to run with `token`. */
export interface StartedCatchUp extends StartedMessagesLoad {
  readonly after: number;
}

/**
 * A load that checks for, or catches up, newer messages: the page after
 * the run's `last`, or the newest page (see the rules at the top).
 */
export type CatchUpStep =
  | ({ readonly kind: "after" } & StartedCatchUp)
  | ({ readonly kind: "newest" } & StartedMessagesLoad);

/**
 * The load that looks for messages after the run's `last`, if a channel
 * with a token is on screen and no load of the newest messages is out:
 * the `after` page, or the newest page when no run is loaded or the
 * channel is known to be more than {@link maxCatchUpDistance} ahead. With
 * `force`, also when nothing is known to be missing, which is how opening
 * a channel or a refresh finds what the app has not heard of; without it,
 * only while the run's `last` is behind `latestKnown`.
 */
const startLookingForNewer = (
  state: MessagesState,
  force: boolean,
): readonly [CatchUpStep | undefined, MessagesState] => {
  const { channel } = state;
  if (
    channel === undefined ||
    channel.target.token === undefined ||
    channel.load !== undefined ||
    channel.catchUp !== undefined
  ) {
    return [undefined, state];
  }
  // An empty channel is caught up from its start.
  const newestLoaded = channel.run?.last;
  const latestKnown = latestKnownOf(state, channel.target);
  if (!force && latestKnown <= (newestLoaded ?? 0)) {
    return [undefined, state];
  }
  if (newestLoaded === undefined ? force : latestKnown - newestLoaded > maxCatchUpDistance) {
    const [load, next] = startNewestLoad(state);
    return [load === undefined ? undefined : { kind: "newest", ...load }, next];
  }
  const load = state.lastLoad + 1;
  const { accountId, workspaceId, channelId, token } = channel.target;
  return [
    {
      kind: "after",
      accountId,
      workspaceId,
      channelId,
      token,
      load,
      after: newestLoaded ?? 0,
    },
    { ...state, lastLoad: load, channel: { ...channel, catchUp: load } },
  ];
};

/**
 * Starts looking for messages newer than the run, whether
 * or not any are known to be missing: for opening a channel, a new token
 * and the window's refresh. Nothing while a load of the newest messages
 * or a catch-up is out (its caller looks again after it), or without a
 * token.
 */
export const startCheckForNewer = (state: MessagesState) => startLookingForNewer(state, true);

/**
 * Brings the state in line with the channel on screen. Another channel
 * starts from `cached`, its newest messages in the local cache, entered
 * through {@link addMessages}, and closes the open thread; the same
 * channel with a new token checks again for newer messages and keeps its
 * messages meanwhile. Returns the load to start, if any, and the very
 * same state when nothing changed, so `Messages` can skip telling the
 * window.
 */
export const followChannel = (
  state: MessagesState,
  target: ChannelOnScreen | undefined,
  cached: MessageStretch | undefined,
): readonly [CatchUpStep | undefined, MessagesState] => {
  if (target === undefined) {
    return [
      undefined,
      state.channel === undefined ? state : { ...state, channel: undefined, thread: undefined },
    ];
  }
  const current = state.channel;
  const isRefused = target.token !== undefined && state.refusedTokens.has(target.token);
  const checkUnlessRefused = (next: MessagesState) =>
    isRefused ? ([undefined, next] as const) : startCheckForNewer(next);
  if (current === undefined || !isSameChannel(current.target, target)) {
    const fresh = addMessages(
      {
        ...state,
        thread: undefined,
        channel: {
          target,
          status:
            target.token === undefined
              ? statusWithoutToken(target)
              : isRefused
                ? "unreachable"
                : "loading",
          messages: [],
          run: undefined,
          hasOlder: false,
          olderStatus: "idle",
          load: undefined,
          olderLoad: undefined,
          catchUp: undefined,
        },
      },
      target,
      cached,
    );
    return checkUnlessRefused(fresh);
  }
  if (current.target.token === target.token) {
    if (target.token === undefined && current.target.accountChecking !== target.accountChecking) {
      // The account's check ended, or started again.
      return [
        undefined,
        { ...state, channel: { ...current, target, status: statusWithoutToken(target) } },
      ];
    }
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
          status: statusWithoutToken(target),
          load: undefined,
          olderLoad: undefined,
          catchUp: undefined,
          olderStatus: current.olderStatus === "loading" ? "idle" : current.olderStatus,
        },
      },
    ];
  }
  return checkUnlessRefused({
    ...state,
    channel: {
      ...current,
      target,
      // Loads of the old token are forgotten: their answers no longer count.
      load: undefined,
      catchUp: undefined,
    },
  });
};

/** What a load's answer was: the page, or a failure. */
type MessagesLoadOutcome =
  { readonly kind: "loaded"; readonly page: MessagePage } | { readonly kind: "failed" };

/**
 * What an older page's load found: an answer from the server, or a page
 * from the local cache, which knows no latest sequence; older messages
 * exist before it when it starts past 1 (see `messageRuns.ts`).
 */
type OlderLoadOutcome =
  MessagesLoadOutcome | { readonly kind: "cached"; readonly stretch: MessageStretch };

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
  const stretch = newestPageStretch(page);
  const added = addMessages(
    raiseLatestKnown(
      {
        // The token works again, so it may be followed again.
        ...confirmToken(state, channel.target.token),
        channel: { ...channel, status: "loaded", load: undefined },
      },
      channel.target,
      page.latestSequence,
    ),
    channel.target,
    stretch,
  );
  // `hasMore` says whether messages exist before this page, so it is the
  // run's `hasOlder` only when the run starts where the page does.
  if (added.channel?.run !== undefined && added.channel.run.first !== stretch.span.first) {
    return added;
  }
  return added.channel === undefined
    ? added
    : { ...added, channel: { ...added.channel, hasOlder: page.hasMore } };
};

/**
 * Starts a load of the page before the run: only when there are older
 * messages and no such load is out already. It runs without a token too:
 * the local cache may hold the page.
 */
export const startOlderLoad = (
  state: MessagesState,
): readonly [StartedOlderLoad | undefined, MessagesState] => {
  const { channel } = state;
  const first = channel?.run?.first;
  if (
    channel === undefined ||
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

/**
 * Records the answer of the older page's load number `load`, if it is
 * still the latest: a page from the server, or from the local cache.
 */
export const finishOlderLoad = (
  state: MessagesState,
  load: Pick<StartedOlderLoad, "load" | "before">,
  outcome: OlderLoadOutcome,
): MessagesState => {
  const { channel } = state;
  if (channel === undefined || channel.olderLoad !== load.load) {
    return state;
  }
  if (outcome.kind === "failed") {
    return {
      ...state,
      channel: { ...channel, olderLoad: undefined, olderStatus: "failed" },
    };
  }
  const [stretch, hasOlder] =
    outcome.kind === "cached"
      ? [outcome.stretch, outcome.stretch.span.first > 1]
      : [beforePageStretch(outcome.page, load.before), outcome.page.hasMore];
  const added = addMessages(
    { ...state, channel: { ...channel, olderLoad: undefined, olderStatus: "idle" } },
    channel.target,
    stretch,
  );
  if (added.channel === undefined) {
    return added;
  }
  return { ...added, channel: { ...added.channel, hasOlder } };
};

/**
 * The live connection says `key`'s latest sequence is now at least
 * `sequence`. Kept for every channel, so one opened later knows how far
 * behind it is. A lower or repeated number changes nothing.
 */
export const noteLatestSequence = (
  state: MessagesState,
  key: ChannelKey,
  sequence: number,
): MessagesState => raiseLatestKnown(state, key, sequence);

/**
 * The server answered the latest sequence of each channel the person is
 * in in a workspace, as `{ channelId, latestSequence }`: each is noted as
 * {@link noteLatestSequence} does.
 */
export const noteLatestSequences = (
  state: MessagesState,
  accountId: string,
  workspaceId: string,
  sequences: ReadonlyArray<{ readonly channelId: string; readonly latestSequence: number }>,
): MessagesState =>
  sequences.reduce(
    (next, { channelId, latestSequence }) =>
      raiseLatestKnown(next, { accountId, workspaceId, channelId }, latestSequence),
    state,
  );

/**
 * The channel on screen is `key`, the server has just answered how far it
 * has got, and nothing is missing: the messages on screen are up to date,
 * so a status left at `unreachable` by an earlier failure is `loaded`
 * again. Nothing while a load is out, which will say for itself.
 */
export const confirmUpToDate = (state: MessagesState, key: ChannelKey): MessagesState => {
  const { channel } = state;
  if (
    channel === undefined ||
    !isOnScreen(state, key) ||
    channel.target.token === undefined ||
    channel.status === "loaded" ||
    channel.load !== undefined ||
    channel.catchUp !== undefined ||
    knownThrough(state) < latestKnownOf(state, key)
  ) {
    return state;
  }
  return { ...state, channel: { ...channel, status: "loaded" } };
};

/** How far the app knows the channel on screen: its run's `last`, 0 for none. */
export const knownThrough = (state: MessagesState) => state.channel?.run?.last ?? 0;

/**
 * How far the app knows `key` (its run's `last`, 0 when none is loaded),
 * or `undefined` when `key` is not the channel on screen.
 */
export const newestLoadedIn = (state: MessagesState, key: ChannelKey): number | undefined =>
  isOnScreen(state, key) ? knownThrough(state) : undefined;

/**
 * The sequence of each author's newest loaded message in `key`, in the
 * main list or the open thread, by user id, or `undefined` when `key` is
 * not the channel on screen.
 */
export const newestPostsIn = (
  state: MessagesState,
  key: ChannelKey,
): ReadonlyMap<string, number> | undefined => {
  if (!isOnScreen(state, key)) {
    return undefined;
  }
  const newest = new Map<string, number>();
  for (const message of [...(state.channel?.messages ?? []), ...(state.thread?.replies ?? [])]) {
    if (message.author !== null) {
      newest.set(
        message.author.userId,
        Math.max(message.sequence, newest.get(message.author.userId) ?? 0),
      );
    }
  }
  return newest;
};

/**
 * Starts catching up the channel on screen, when the run's `last` is
 * behind `latestKnown`: page by page, or with the newest page when it
 * is more than {@link maxCatchUpDistance} behind. Nothing while another
 * load of the newest messages or a catch-up is out (its answer may be all
 * that is missing, and the caller looks again after it), before the first
 * load has answered, without a token, or with a token the server refused.
 */
export const startCatchUp = (
  state: MessagesState,
): readonly [CatchUpStep | undefined, MessagesState] => {
  const { channel } = state;
  if (
    channel === undefined ||
    channel.target.token === undefined ||
    state.refusedTokens.has(channel.target.token) ||
    channel.status === "loading"
  ) {
    return [undefined, state];
  }
  return startLookingForNewer(state, false);
};

/**
 * Records the answer of the catch-up load number `load`, if it is still
 * the latest. Its messages enter through {@link addMessages}; a failure
 * keeps the messages and only changes the status, as for any load.
 */
export const finishCatchUp = (
  state: MessagesState,
  load: Pick<StartedCatchUp, "load" | "after">,
  outcome: MessagesLoadOutcome,
): MessagesState => {
  const { channel } = state;
  if (channel === undefined || channel.catchUp !== load.load) {
    return state;
  }
  if (outcome.kind === "failed") {
    return { ...state, channel: { ...channel, status: "unreachable", catchUp: undefined } };
  }
  const { page } = outcome;
  return addMessages(
    raiseLatestKnown(
      {
        // The token works again, so it may be followed again.
        ...confirmToken(state, channel.target.token),
        channel: { ...channel, status: "loaded", catchUp: undefined },
      },
      channel.target,
      page.latestSequence,
    ),
    channel.target,
    feedPageStretch(page, load.after),
  );
};

/**
 * The one way messages from the server enter the state; see the top of
 * this file. `stretch` holds messages of the channel `key`, in any order,
 * and the span they cover. While `key` is the channel on screen:
 *
 * - its main-list messages join the loaded run as `joinRun` decides:
 *   merged, or in place of the run (older messages then exist when it
 *   starts past 1, and an older page's load still out is forgotten, since
 *   its answer would no longer join the run), or left out;
 * - every summary it tells of reaches the parents loaded, even when it is
 *   left out: a newer summary is newer wherever it comes from;
 * - the open thread follows (`threadAfterStretch`).
 */
export const addMessages = (
  state: MessagesState,
  key: ChannelKey,
  stretch: MessageStretch | undefined,
): MessagesState => {
  const { channel } = state;
  if (stretch === undefined || channel === undefined || !isSameChannel(channel.target, key)) {
    return state;
  }
  const inSpan = messagesInSpan(stretch, key.channelId);
  const summaries = summariesIn(inSpan);
  const change = joinRun(channel.run, stretch);
  const run = runAfter(channel.run, stretch.span, change);
  const incoming = inSpan
    .filter(isMainListMessage)
    .map((message) => toMessageView(message, key.accountId));
  const messages = withNewerSummaries(
    change === "replace"
      ? incoming
      : change === "merge"
        ? mergeBySequence(channel.messages, incoming)
        : channel.messages,
    summaries,
  );
  const thread = threadAfterStretch(
    state.thread,
    { stretch, messages: inSpan, change, run, summaries },
    key.accountId,
  );
  if (messages === channel.messages && run === channel.run && thread === state.thread) {
    return state;
  }
  return {
    ...state,
    thread,
    channel:
      change === "replace" && run !== undefined
        ? {
            ...channel,
            messages,
            run,
            // A page that says otherwise (its `hasMore`) overrides this in
            // `finishNewestLoad` and `finishOlderLoad`.
            hasOlder: run.first > 1,
            olderLoad: undefined,
            olderStatus: "idle",
          }
        : { ...channel, messages, run },
  };
};

/** The state with `clientMessageId`'s send out (`sending`), or no longer out. */
export const markSending = (
  state: MessagesState,
  clientMessageId: string,
  sending: boolean,
): MessagesState => {
  if (state.sending.has(clientMessageId) === sending) {
    return state;
  }
  const next = new Set(state.sending);
  if (sending) {
    next.add(clientMessageId);
  } else {
    next.delete(clientMessageId);
  }
  return { ...state, sending: next };
};

/** The state with `accountId` counted as offline for sending, or no longer. */
export const markOffline = (
  state: MessagesState,
  accountId: string,
  offline: boolean,
): MessagesState => {
  if (state.offline.has(accountId) === offline) {
    return state;
  }
  const next = new Set(state.offline);
  if (offline) {
    next.add(accountId);
  } else {
    next.delete(accountId);
  }
  return { ...state, offline: next };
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
 * - `shown`: the message is in the list; run `reload`, if any, without
 *   waiting for it, since others may have posted too: it looks for what
 *   came after the run (a feed page), so it never replaces the run, and
 *   the history loaded and cached, with a page read without replies.
 * - `loadFirst`: others posted since the last load, so the message alone
 *   would replace the list (see {@link addMessages}). Run `load`, which
 *   holds it, then {@link finishSavedSendAfterLoad}.
 */
type SavedSendStep =
  | { readonly kind: "shown"; readonly reload: CatchUpStep | undefined }
  | { readonly kind: "loadFirst"; readonly load: StartedMessagesLoad };

/** The message of `send` added. */
const addSaved = (state: MessagesState, send: SavedSend) =>
  addMessages(state, send, sentStretch(send.message));

/**
 * Records that the server saved `send`, and says what to do next (see
 * {@link SavedSendStep}). When the message continues the loaded run, or
 * its channel is no longer on screen with that token, it is added at once.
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
  const [reload, reloading] = startCheckForNewer(saved);
  return [{ kind: "shown", reload }, reloading];
};

/**
 * After the `load` that {@link finishSavedSend} asked for has finished,
 * well or not: the message is saved. It is added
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
    return state;
  }
  return addSaved(state, send);
};

/**
 * Forgets the latest sequence of a channel that is gone for the person.
 * Its unsent messages stay in the queue, marked not sent (`Messages`).
 */
export const forgetChannel = (state: MessagesState, key: ChannelKey): MessagesState => ({
  ...state,
  latestKnown: forgetChannelIn(state.latestKnown, key),
});

/** Forgets the latest sequences of every channel of a workspace that is gone for the person, likewise. */
export const forgetWorkspace = (
  state: MessagesState,
  accountId: string,
  workspaceId: string,
): MessagesState => ({
  ...state,
  latestKnown: forgetWorkspaceIn(state.latestKnown, accountId, workspaceId),
});

/**
 * Forgets the latest sequences noted for every account but `accountIds`:
 * an account that signed out or was removed has no channel to catch up.
 * The very same state when nothing was noted for another account.
 */
export const keepLatestKnownOf = (
  state: MessagesState,
  accountIds: ReadonlySet<string>,
): MessagesState => {
  const latestKnown = keepAccountsIn(state.latestKnown, accountIds);
  return latestKnown === state.latestKnown ? state : { ...state, latestKnown };
};

/**
 * The messages as the window sees them: no token, no load numbers, and no
 * id the window has no use for. `null` when no channel is on screen. The
 * messages are the stored array itself, already as the window gets it;
 * `sending` holds what the send queue says of the channel (see
 * `sendQueue.ts`), with the rows of all its unsent messages, which are
 * split here between the main list, the open thread and the lines under
 * the parents.
 */
export const messagesForView = (
  state: MessagesState,
  sending: Pick<ChannelMessagesViewEncoded, "sendQueueStatus" | "queueFull" | "savedOnComputer"> & {
    readonly rows: ReadonlyArray<UnsentMessageView>;
  },
): ChannelMessagesViewEncoded | null => {
  const { channel, thread } = state;
  if (channel === undefined) {
    return null;
  }
  const { rows, ...queue } = sending;
  return {
    accountId: channel.target.accountId,
    workspaceId: channel.target.workspaceId,
    channelId: channel.target.channelId,
    status: channel.status,
    messages: channel.messages,
    hasOlder: channel.hasOlder,
    olderStatus: channel.olderStatus,
    unsent: rows.filter(showsInMainList),
    unsentReplies: unsentRepliesCountsOf(rows),
    thread:
      thread === undefined
        ? null
        : threadForView(
            thread,
            rows.filter((row) => row.reply?.parentMessageId === thread.parentMessageId),
          ),
    ...queue,
  };
};
