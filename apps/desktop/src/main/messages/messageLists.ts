import {
  type ChannelMessagesViewEncoded,
  isDroppedMessage,
  type Message,
  messagePageMaxLimit,
  type UnsentMessageView,
} from "@zeke/shared";
import { DateTime } from "effect";
import { type ChannelKey, isSameChannel } from "../channelKey.ts";
import type { OptimisticUnreadPosition } from "../unread/optimisticUnread.ts";
import {
  type ChannelOnScreen,
  type EntryMessage,
  statusWithoutToken,
} from "../channels/channelLists.ts";
import {
  asPosition,
  beforePageStretch,
  changesKnownAfter,
  feedPageStretch,
  isMainListMessage,
  joinRun,
  lastSequenceAfter,
  type MessageStretch,
  messagesInSpan,
  newestPageStretch,
  type PlacedMessage,
  type Position,
  type PositionedPage,
  positionOf,
  runAfter,
  runUnlessPast,
  sentStretchAfter,
} from "../cache/messageRuns.ts";
import { latestKnownOf, raiseLatestChange, raiseLatestKnown } from "./latestKnown.ts";
import { deletesForView } from "./messageDeletes.ts";
import { editsForView } from "./messageEdits.ts";
import { reactionFailuresForView, withReactionWishesShown } from "./messageReactions.ts";
import {
  linkPreviewChangesForView,
  withoutLinkPreviews,
  withRemovalsShown,
} from "./messageLinkPreviews.ts";
import {
  confirmToken,
  isOnScreen,
  isTarget,
  type MessagesState,
  noSlackLines,
  withSlackReads,
} from "./messagesState.ts";
import {
  mergeByPosition,
  summariesIn,
  toMessageView,
  withNewerSummaries,
  withoutMessages,
  withNewerSummary,
  withSummariesKeptFrom,
  withDropped,
} from "./messageViews.ts";
import { type OpenThread, threadAfterStretch, threadForView, threadWithout } from "./openThread.ts";
import { showsInMainList, unsentRepliesCountsOf } from "./sendQueue.ts";
import { type StartedThreadLoad, startStaleThreadLoad } from "./threadLists.ts";
import { withThreadMarksShown } from "./threadSeen.ts";
import { unheldAfter, withLateSummaries } from "./unheldSummaries.ts";

/**
 * What the app knows about the messages of the channel on screen, and
 * which of the person's unsent messages are being sent. Plain values and
 * pure functions over the state (`messagesState.ts`); `Messages` keeps it
 * in one `Ref` and tells the window after every change. The unsent messages themselves are a queue the local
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
 * to the cache: `Cache.saveMessages`.)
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
 *   of positions within which the app holds every one of them, in order
 *   of position (by time: Slack's history copied into a channel that had
 *   messages sits among them), by the
 *   rule of `messageRuns.ts`, which the cache follows too: a stretch that
 *   leaves a gap after the run replaces it, and so does a page read
 *   without replies that reaches past it; a send's answer never replaces
 *   or starts a run (`finishSavedSend`). The run's `last` is how far the
 *   app knows the channel, which may be past its newest loaded message
 *   (the plain replies after it are not in the main list).
 * - The app knows each channel's largest position as far as it has heard
 *   (`latestKnown`, for every channel, not only the one on screen; see
 *   `latestKnown.ts`): from the live connection, the latest positions of
 *   a workspace after a reconnect, every page's `latestPosition` and every
 *   send's answer. A live notice with no position (an older Worker's)
 *   checks for newer messages instead (`Messages.channelAdvanced`).
 * - Opening a channel, a refresh and a new token check for newer
 *   messages ({@link startCheckForNewer}): with the page after the run's
 *   `last` by position, or the newest page when nothing is loaded. While
 *   the run's `last` is behind `latestKnown`, the app catches up
 *   (`startCatchUp`) the same way, page after page while `hasMore`, one
 *   load at a time, and loads the newest page instead once
 *   {@link maxCatchUpPages} pages in a row said more follow: positions are
 *   times, so how far behind a channel is says nothing of how many
 *   messages are missing, and pages are counted instead. Paging forward
 *   keeps the run, and the cache's history with it; far behind, one
 *   newest page is cheaper than many, and it replaces the run (older
 *   messages then load on scrolling up). A notice that arrives late, twice
 *   or out of order only raises a number that is already as high, so it
 *   changes nothing.
 * - Only the latest load of each kind counts: the newest page and the
 *   older page each keep the number of their load still out, and an answer
 *   applies only while it is still that number. Another channel starts
 *   afresh, so a late answer changes nothing.
 * - Every load's answer may replace the run, which leaves the open thread
 *   to be asked again (`stale`, see `threadLists.ts`): so the functions
 *   that record a load's answer return the thread's load to start with
 *   the state, as those that start a load do.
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

/** How many messages a catch-up asks for at a time: the most a page may hold. */
export const catchUpPageSize = messagePageMaxLimit;

/**
 * How many catch-up pages in a row may each say more follow before the
 * app loads the newest page instead (see the rules above).
 */
export const maxCatchUpPages = 5;

/** A load of the newest page to run with `token`. */
export interface StartedMessagesLoad extends ChannelKey {
  readonly token: string;
  readonly load: number;
  /**
   * The page replaces the run whatever it overlaps: the run's changes are
   * too far behind to catch up (`changeCatchUp.ts`).
   */
  readonly fresh?: boolean | undefined;
}

/**
 * A load of the page before position `before`: from the local cache first,
 * then, when it has none and there is a `token`, from the server.
 */
export interface StartedOlderLoad extends ChannelKey {
  readonly token: string | undefined;
  readonly load: number;
  readonly before: Position;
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

/** A catch-up load: the page after position `after`, to run with `token`. */
export interface StartedCatchUp extends StartedMessagesLoad {
  readonly after: Position;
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
 * the page after it, or the newest page when no run is loaded or
 * `pagesWithMore`, the catch-up pages in a row that said more follow,
 * reached {@link maxCatchUpPages}. With `force`, also when nothing is
 * known to be missing, which is how opening a channel or a refresh finds
 * what the app has not heard of; without it, only while the run's `last`
 * is behind `latestKnown`.
 */
const startLookingForNewer = (
  state: MessagesState,
  force: boolean,
  pagesWithMore: number,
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
  if (newestLoaded === undefined ? force : pagesWithMore >= maxCatchUpPages) {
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
      after: newestLoaded ?? asPosition(0),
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
export const startCheckForNewer = (state: MessagesState) => startLookingForNewer(state, true, 0);

/**
 * Brings the state in line with the channel on screen. Another channel
 * starts from `cached`, its newest messages in the local cache, entered
 * through {@link addMessages}, and its saved deletes that did not reach
 * Slack (`cachedNotDeleted`), and closes the open thread; the same
 * channel with a new token checks again for newer messages and keeps its
 * messages meanwhile. Returns the load to start, if any, and the very
 * same state when nothing changed, so `Messages` can skip telling the
 * window.
 */
export const followChannel = (
  state: MessagesState,
  target: ChannelOnScreen | undefined,
  cached: MessageStretch | undefined,
  cachedNotDeleted: ReadonlyArray<Message> = [],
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
          lastSequence: undefined,
          hasOlder: false,
          olderStatus: "idle",
          load: undefined,
          olderLoad: undefined,
          catchUp: undefined,
          changesKnown: undefined,
          changeLoad: undefined,
          lateAdded: 0,
          dropped: new Map(),
          unheldSummaries: new Map(),
          ...withSlackReads(noSlackLines, cachedNotDeleted),
          reveal: undefined,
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
          changeLoad: undefined,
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
      changeLoad: undefined,
    },
  });
};

/** What a load's answer was: the page, or a failure. */
type MessagesLoadOutcome =
  { readonly kind: "loaded"; readonly page: PositionedPage } | { readonly kind: "failed" };

/** What the newest page's load found: as {@link MessagesLoadOutcome}, and whether it was `fresh`. */
type NewestLoadOutcome =
  | { readonly kind: "loaded"; readonly page: PositionedPage; readonly fresh?: boolean | undefined }
  | { readonly kind: "failed" };

/**
 * What an older page's load found: an answer from the server, or a page
 * from the local cache, which knows no latest position; older messages
 * may exist before it when it starts past 1 (see `messageRuns.ts`).
 */
type OlderLoadOutcome =
  MessagesLoadOutcome | { readonly kind: "cached"; readonly stretch: MessageStretch };

/** What an answer leaves to start: the open thread's newest page, when it turned stale. */
type AfterAnswer = readonly [StartedThreadLoad | undefined, MessagesState];

/**
 * Records the answer of the newest page's load number `load`, if it is
 * still the latest, and says what it leaves to start (see the top).
 */
export const finishNewestLoad = (
  state: MessagesState,
  load: number,
  outcome: NewestLoadOutcome,
): AfterAnswer => {
  const { channel } = state;
  if (channel === undefined || channel.load !== load) {
    return [undefined, state];
  }
  if (outcome.kind === "failed") {
    return [
      undefined,
      { ...state, channel: { ...channel, status: "unreachable", load: undefined } },
    ];
  }
  const { page } = outcome;
  const stretch = newestPageStretch(page, outcome.fresh === true);
  const added = addMessages(
    raiseLatestChange(
      raiseLatestKnown(
        {
          // The token works again, so it may be followed again.
          ...confirmToken(state, channel.target.token),
          channel: { ...channel, status: "loaded", load: undefined },
        },
        channel.target,
        asPosition(page.latestPosition),
      ),
      channel.target,
      page.latestChange,
    ),
    channel.target,
    stretch,
  );
  // `hasMore` says whether messages exist before this page, so it is the
  // run's `hasOlder` only when the run starts where the page does.
  const startsHere =
    added.channel !== undefined &&
    (added.channel.run === undefined || added.channel.run.first === stretch.span.first);
  return startStaleThreadLoad(
    startsHere && added.channel !== undefined
      ? { ...added, channel: { ...added.channel, hasOlder: page.hasMore } }
      : added,
  );
};

/**
 * Starts a load of the page before the run: only when there are older
 * messages and no such load is out already. It runs without a token too:
 * the local cache may hold the page.
 */
export const startOlderLoad = (
  state: MessagesState,
  expectedKey?: ChannelKey,
): readonly [StartedOlderLoad | undefined, MessagesState] => {
  const { channel } = state;
  const first = channel?.run?.first;
  if (
    channel === undefined ||
    (expectedKey !== undefined && !isSameChannel(channel.target, expectedKey)) ||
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
): AfterAnswer => {
  const { channel } = state;
  if (channel === undefined || channel.olderLoad !== load.load) {
    return [undefined, state];
  }
  if (outcome.kind === "failed") {
    return [
      undefined,
      { ...state, channel: { ...channel, olderLoad: undefined, olderStatus: "failed" } },
    ];
  }
  const [stretch, hasOlder] =
    outcome.kind === "cached"
      ? [outcome.stretch, outcome.stretch.span.first > 1]
      : [beforePageStretch(outcome.page, load.before), outcome.page.hasMore];
  const added = addMessages(
    raiseLatestChange(
      { ...state, channel: { ...channel, olderLoad: undefined, olderStatus: "idle" } },
      channel.target,
      outcome.kind === "loaded" ? outcome.page.latestChange : undefined,
    ),
    channel.target,
    stretch,
  );
  return startStaleThreadLoad(
    added.channel === undefined ? added : { ...added, channel: { ...added.channel, hasOlder } },
  );
};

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

/** How far the app knows the channel on screen: its run's `last` position, 0 for none. */
export const knownThrough = (state: MessagesState): Position =>
  state.channel?.run?.last ?? asPosition(0);

/**
 * How far the app knows `key` (its run's `last` position, 0 when none is
 * loaded), or `undefined` when `key` is not the channel on screen.
 */
export const newestLoadedIn = (state: MessagesState, key: ChannelKey): Position | undefined =>
  isOnScreen(state, key) ? knownThrough(state) : undefined;

/**
 * Each author's newest loaded message in a channel, by its position, by
 * the text box it was written in: `null` for the channel's own, else the
 * thread's parent id (a reply also sent to the main list was written in
 * its thread); then by user id. Positions, as {@link newestLoadedIn}.
 */
export type NewestPosts = ReadonlyMap<string | null, ReadonlyMap<string, Position>>;

/**
 * The {@link NewestPosts} of `key`, from the main list and the open
 * thread, or `undefined` when `key` is not the channel on screen.
 */
export const newestPostsIn = (state: MessagesState, key: ChannelKey): NewestPosts | undefined => {
  if (!isOnScreen(state, key)) {
    return undefined;
  }
  const newest = new Map<string | null, Map<string, Position>>();
  for (const message of [...(state.channel?.messages ?? []), ...(state.thread?.replies ?? [])]) {
    if (message.author === null) {
      continue;
    }
    const place = message.reply?.parentMessageId ?? null;
    const ofPlace = newest.get(place) ?? new Map<string, Position>();
    const { userId } = message.author;
    ofPlace.set(userId, asPosition(Math.max(message.position, ofPlace.get(userId) ?? 0)));
    newest.set(place, ofPlace);
  }
  return newest;
};

/**
 * Message `sequence` of `key` as an entry of its conversation, when the
 * channel or the thread on screen holds it; `undefined` when neither does,
 * when it is deleted, or when its author is only in Slack, whose name as
 * the server lists it the view does not keep (`slackAuthorNameOf`).
 */
export const heldMessageIn = (
  state: MessagesState,
  key: ChannelKey,
  sequence: number,
): EntryMessage | undefined => {
  if (!isOnScreen(state, key)) {
    return undefined;
  }
  const held =
    state.channel?.messages.findLast((message) => message.sequence === sequence) ??
    state.thread?.replies.findLast((message) => message.sequence === sequence);
  return held === undefined || held.deleted || held.slackAuthor !== undefined
    ? undefined
    : { ...held, createdAt: DateTime.makeUnsafe(held.sentAt) };
};

/**
 * Starts catching up the channel on screen, when the run's `last` is
 * behind `latestKnown`: page by page, or with the newest page once
 * `pagesWithMore` pages in a row said more follow ({@link maxCatchUpPages}).
 * Nothing while another
 * load of the newest messages or a catch-up is out (its answer may be all
 * that is missing, and the caller looks again after it), before the first
 * load has answered, without a token, or with a token the server refused.
 */
export const startCatchUp = (
  state: MessagesState,
  pagesWithMore = 0,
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
  return startLookingForNewer(state, false, pagesWithMore);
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
): AfterAnswer => {
  const { channel } = state;
  if (channel === undefined || channel.catchUp !== load.load) {
    return [undefined, state];
  }
  if (outcome.kind === "failed") {
    return [
      undefined,
      { ...state, channel: { ...channel, status: "unreachable", catchUp: undefined } },
    ];
  }
  const { page } = outcome;
  return startStaleThreadLoad(
    addMessages(
      raiseLatestChange(
        raiseLatestKnown(
          {
            // The token works again, so it may be followed again.
            ...confirmToken(state, channel.target.token),
            channel: { ...channel, status: "loaded", catchUp: undefined },
          },
          channel.target,
          asPosition(page.latestPosition),
        ),
        channel.target,
        page.latestChange,
      ),
      channel.target,
      feedPageStretch(page, load.after),
    ),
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
 *   left out: a newer summary is newer wherever it comes from; and a run
 *   replaced keeps the newer summary of a parent it held too, since the
 *   page that replaces it may have been read before that summary;
 * - of two copies of a message, the newer by `change` stays
 *   (`newerMessage`), merged or replaced, so a page read before an edit
 *   never puts the older text back;
 * - what is known of the run's changes follows `changesKnownAfter`;
 * - a deleted message it should drop (`isDroppedMessage`: a send retried
 *   after its message was deleted answers one) is dropped and remembered,
 *   and none of those dropped already comes back, nor a summary whose last
 *   reply is one (`dropped`, `summariesIn`): the stretch may have been read
 *   before the delete;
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
  const spanned = messagesInSpan(stretch, key.channelId);
  const droppedNow = spanned.filter(isDroppedMessage);
  const dropped = withDropped(channel.dropped, droppedNow);
  const inSpan =
    dropped.size === 0
      ? spanned
      : spanned.filter((message) => dropped.get(message.sequence) !== message.id);
  const told = summariesIn(inSpan, key.accountId, dropped);
  // With the summaries kept for parents not held that this stretch, read
  // before their last reply, carries (`isLateSummary` in `messageRuns.ts`).
  const summaries = withLateSummaries(
    told,
    channel.unheldSummaries,
    inSpan,
    stretch.readSequence,
    dropped,
    key.accountId,
  );
  const change = joinRun(channel.run, stretch);
  const run = runAfter(channel.run, stretch.span, change);
  const lastSequence = lastSequenceAfter(channel.run, channel.lastSequence, stretch, change, run);
  const incoming = inSpan
    .filter(isMainListMessage)
    .map((message) => toMessageView(message, key.accountId));
  const droppedIds = new Set(droppedNow.map((message) => message.id));
  const messages = withoutMessages(
    withNewerSummaries(
      change === "replace"
        ? withSummariesKeptFrom(incoming, channel.messages, key.accountId, dropped)
        : change === "merge"
          ? mergeByPosition(channel.messages, incoming, key.accountId, dropped)
          : channel.messages,
      summaries,
      key.accountId,
    ),
    droppedIds,
  );
  const unheldSummaries = unheldAfter(
    channel.unheldSummaries,
    { change, summaries: told, entered: incoming, messages, dropped },
    key.accountId,
  );
  const changesKnown = changesKnownAfter(channel.changesKnown, change, stretch);
  const followed = threadAfterStretch(
    state.thread,
    { stretch, messages: inSpan, change, run, summaries, dropped },
    key.accountId,
  );
  const thread = threadWithout(followed, droppedIds);
  if (
    messages === channel.messages &&
    run === channel.run &&
    lastSequence === channel.lastSequence &&
    thread === state.thread &&
    changesKnown === channel.changesKnown &&
    dropped === channel.dropped &&
    unheldSummaries === channel.unheldSummaries
  ) {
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
            lastSequence,
            changesKnown,
            dropped,
            unheldSummaries,
            // A page that says otherwise (its `hasMore`) overrides this in
            // `finishNewestLoad` and `finishOlderLoad`.
            hasOlder: run.first > 1,
            olderLoad: undefined,
            olderStatus: "idle",
            lateAdded: 0,
          }
        : { ...channel, messages, run, lastSequence, changesKnown, dropped, unheldSummaries },
  };
};

/**
 * The thread summaries `messages` tell of (a page read again only for
 * them), merged forward onto the parents loaded in the main list and the
 * open thread's parent, while `key` is the channel on screen; nothing
 * else of the page enters. The very same state when nothing is newer.
 */
export const withSummariesFrom = (
  state: MessagesState,
  key: ChannelKey,
  messages: ReadonlyArray<Message>,
): MessagesState => {
  const { channel, thread } = state;
  if (channel === undefined || !isSameChannel(channel.target, key)) {
    return state;
  }
  const summaries = summariesIn(messages, key.accountId, channel.dropped);
  const loaded = withNewerSummaries(channel.messages, summaries, key.accountId);
  const parent =
    thread?.parent === undefined
      ? undefined
      : withNewerSummary(thread.parent, summaries, key.accountId);
  const parentChanged = thread !== undefined && parent !== thread.parent;
  if (loaded === channel.messages && !parentChanged) {
    return state;
  }
  return {
    ...state,
    channel: loaded === channel.messages ? channel : { ...channel, messages: loaded },
    thread: parentChanged && thread !== undefined ? { ...thread, parent } : thread,
  };
};

/**
 * A send the server saved: the message it answered with, placed, and the
 * channel's largest position then (`latestPosition`), for `key`, sent
 * with `token`.
 */
export interface SavedSend extends ChannelKey {
  readonly token: string;
  readonly clientMessageId: string;
  readonly message: PlacedMessage;
  readonly latestPosition: Position;
}

/**
 * Whether the run on screen reaches `saved`, a saved send waiting to be
 * shown (`savedNotShown` in `Messages`): the load that brought it there
 * showed it.
 */
const runReaches = (
  current: MessagesState,
  saved: { readonly key: ChannelKey; readonly message: PlacedMessage },
) => {
  const run = isOnScreen(current, saved.key) ? current.channel?.run : undefined;
  return run !== undefined && saved.message.position <= run.last;
};

/** Whether `thread` has a newest-page load out, or one still to start. */
const threadLoadsAgain = (thread: OpenThread): boolean => thread.stale || thread.load !== undefined;

/**
 * Whether the list shows `saved`, a saved send waiting to be shown
 * (`savedNotShown` in `Messages`), so its entry may leave: the run on
 * screen reaches it (`runReaches`), and for a plain reply whose thread is
 * open (not deleted, nor not found with no load to come), that thread
 * holds it. A newest page of the main list carries no plain replies, so
 * it can reach a reply's position before the thread has it (the thread
 * then loads its newest page again); until then the entry keeps showing
 * the reply in the thread. That load can fail: the thread stays `stale`
 * (`finishThreadLoad`), so the channel's next answer, the window's focus
 * or the live connection loads it again, and the entry waits for it
 * through every failure, as a send waits for its channel's run, until a
 * page holds it or the thread turns out deleted or not found. A
 * thread not found that loads again (its run was replaced since: the
 * reply's parent exists, as its send proves) may still bring it. A reply
 * also sent to the channel is in the main list once the run reaches it,
 * so it never waits: kept, it would show twice there.
 */
export const savedSendShown = (
  current: MessagesState,
  saved: { readonly key: ChannelKey; readonly message: PlacedMessage },
) => {
  if (!runReaches(current, saved)) {
    return false;
  }
  const { reply } = saved.message;
  const { thread } = current;
  if (
    reply === null ||
    reply.alsoInChannel ||
    thread === undefined ||
    thread.parentMessageId !== reply.parentMessageId ||
    thread.status === "deleted" ||
    // Not found, and not asked again: it shows no reply, and never will.
    (thread.status === "not-found" && !threadLoadsAgain(thread))
  ) {
    return true;
  }
  return thread.replies.some((held) => held.id === saved.message.id);
};

/**
 * What `Messages` does after {@link finishSavedSend}, one case per outcome
 * of the send's answer (`joinRun` decides it: it never replaces or starts
 * a run):
 *
 * - `done`: the message joined the run on screen (it took the sequence
 *   after the one the run's end was read with, `sentStretchAfter`, or a
 *   load brought it already), or lies in the history before it, which
 *   older pages bring, or its channel is not on screen: nothing waits for
 *   it, and `Messages` takes it out of the queue, which also ends its
 *   being sent (`leaveQueue`, the one place that does). `reload`, if any, looks for what
 *   others posted meanwhile (a feed page, which never replaces the run).
 * - `left-out`: on screen, the run could not take it: there is none yet
 *   (the first load failed, or is still out), or it lies past the run's end
 *   with a gap (`liesPastRun`): someone posted between, and positions are
 *   times, so nothing else says what lies there. It stays shown as being sent,
 *   and `load` brings it with what came before it: the newest page when there
 *   is no run, as for a channel the app has nothing of, else the page after the
 *   run's end. `Messages` keeps it in the queue, shown as being sent but
 *   holding up no other message, until a load brings the run to it,
 *   however many fail first (`settleSavedSends`, which then takes it out
 *   of the queue through the same `leaveQueue`). `load` is `undefined`
 *   while a load of the newest messages is out already: that load's
 *   caller catches up after it, as far as this message, since its channel
 *   is now known up to it.
 *
 * A send's answer never leaves the open thread `stale` (only a run
 * replaced does), so no thread load comes from it.
 */
export type SavedSendStep =
  | { readonly kind: "done"; readonly reload: CatchUpStep | undefined }
  | { readonly kind: "left-out"; readonly load: CatchUpStep | undefined };

/**
 * Records that the server saved `send`, and says what to do next (see
 * {@link SavedSendStep}). The message is added when it joins the run;
 * either way its channel is known up to it, and its thread's summary
 * reaches its parent.
 */
export const finishSavedSend = (
  state: MessagesState,
  send: SavedSend,
): readonly [SavedSendStep, MessagesState] => {
  const onScreen = isTarget(state, send, send.token);
  const run = state.channel?.run;
  // The next sequence after the run's end joins it at once
  // (`sentStretchAfter`).
  const stretch = sentStretchAfter(
    onScreen ? run : undefined,
    state.channel?.lastSequence,
    send.message,
  );
  const leftOut = onScreen && runUnlessPast(run, stretch.span) === undefined;
  const saved = raiseLatestKnown(
    addMessages(state, send, stretch),
    send,
    asPosition(Math.max(send.latestPosition, positionOf(send.message))),
  );
  if (leftOut) {
    const [load, loading] = startCheckForNewer(saved);
    return [{ kind: "left-out", load }, loading];
  }
  if (!onScreen) {
    return [{ kind: "done", reload: undefined }, saved];
  }
  const [reload, reloading] = startCheckForNewer(saved);
  return [{ kind: "done", reload }, reloading];
};

/**
 * Asks the window, once, to show the channel's page and, with a
 * `messageId`, to bring that message into view (a notification's click):
 * of the main list, or a reply of the open thread of `threadParentId` (a
 * search result's reply), numbered `id`; only while `key` is the channel
 * on screen. `null` asks for the page alone (a plain reply's click, whose
 * thread opens). Another channel drops it, and so does
 * {@link revealHandled}.
 */
export const revealMessage = (
  state: MessagesState,
  key: ChannelKey,
  messageId: string | null,
  id: number,
  threadParentId?: string,
): MessagesState =>
  state.channel === undefined || !isOnScreen(state, key)
    ? state
    : {
        ...state,
        channel: {
          ...state.channel,
          reveal:
            messageId === null || threadParentId === undefined
              ? { messageId, id }
              : { messageId, threadParentId, id },
        },
      };

/** The window acted on the target numbered `id` of channel `key`: it is dropped. */
export const revealHandled = (state: MessagesState, key: ChannelKey, id: number): MessagesState =>
  state.channel === undefined || !isOnScreen(state, key) || state.channel.reveal?.id !== id
    ? state
    : { ...state, channel: { ...state.channel, reveal: undefined } };

/**
 * A target's message that is not among the loaded messages once the
 * newest are (no load or catch-up out) is not waited for: it would only
 * arrive with an older page, much later, and scroll away from where the
 * person reads. The target keeps asking for the channel's page, without
 * the message, so the list stays at the bottom. A reply's target is
 * looked for in its thread: once that thread is closed or another one
 * opened, it no longer can be revealed, so it is not left waiting.
 */
export const withoutUnreachableReveal = (state: MessagesState): MessagesState => {
  const channel = state.channel;
  const reveal = channel?.reveal;
  const messageId = reveal?.messageId ?? null;
  if (channel === undefined || reveal === undefined || messageId === null) {
    return state;
  }
  const { threadParentId } = reveal;
  if (threadParentId === undefined) {
    if (
      channel.status === "loading" ||
      channel.load !== undefined ||
      channel.catchUp !== undefined ||
      channel.messages.some((message) => message.id === messageId)
    ) {
      return state;
    }
  } else {
    const { thread } = state;
    if (
      thread !== undefined &&
      thread.parentMessageId === threadParentId &&
      (thread.status === "loading" ||
        thread.load !== undefined ||
        thread.olderLoad !== undefined ||
        thread.replies.some((reply) => reply.id === messageId))
    ) {
      return state;
    }
  }
  return { ...state, channel: { ...channel, reveal: { messageId: null, id: reveal.id } } };
};

/**
 * `messages` with Edit off on every message from Slack (its own Slack
 * author's `canEdit`), for a channel no longer synced with Slack: Zeke
 * cannot change it in Slack any more, and the window says "Change it in
 * Slack" there. The same array when none is affected.
 */
const withSlackEditsOff = <M extends { readonly fromSlack?: boolean; readonly canEdit: boolean }>(
  messages: ReadonlyArray<M>,
): ReadonlyArray<M> =>
  messages.some((message) => message.fromSlack === true && message.canEdit)
    ? messages.map((message) =>
        message.fromSlack === true && message.canEdit ? { ...message, canEdit: false } : message,
      )
    : messages;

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
  sending: Pick<
    ChannelMessagesViewEncoded,
    "sendQueueStatus" | "queueFull" | "savedOnComputer" | "editAvailability"
  > & {
    readonly rows: ReadonlyArray<UnsentMessageView>;
    /** Whether the person may delete others' messages here (`ChannelMessagesView.moderates`). */
    readonly moderates: boolean;
    /**
     * Whether a message from Slack may be changed from Zeke here: `false`
     * once the channel is no longer synced with Slack, and then its own
     * Slack author's `canEdit` is off ({@link withSlackEditsOff}).
     */
    readonly slackWritable: boolean;
    /**
     * Whether the person deletes others' messages here in Slack too: the
     * channel is synced (`ChannelMessagesView.slackModerated`); missing
     * counts as no.
     */
    readonly slackModerated?: boolean;
    /**
     * Whether sending is paused in the channel's workspace
     * (`ChannelMessagesView.sendingPaused`); missing counts as no.
     */
    readonly sendingPaused?: boolean;
    /**
     * Whether the channel's workspace has "Show link previews" off: every
     * message is shown without its previews (`withoutLinkPreviews`), the
     * cached ones included, and nothing is deleted. Missing counts as no.
     */
    readonly linkPreviewsOff?: boolean;
  },
): ChannelMessagesViewEncoded | null => {
  const { channel, thread } = state;
  if (channel === undefined) {
    return null;
  }
  const {
    rows,
    moderates,
    slackWritable,
    slackModerated,
    sendingPaused,
    linkPreviewsOff,
    ...queue
  } = sending;
  const marked = withThreadMarksShown(state, channel.messages, thread?.parent);
  // The person's reactions not answered yet show at once (`messageReactions.ts`).
  // And the cards the person is removing are gone at once (`messageLinkPreviews.ts`).
  const wished = withRemovalsShown(
    state.linkPreviewChanges,
    channel.target,
    withReactionWishesShown(state.reactionWishes, channel.target, {
      ...marked,
      replies: thread?.replies ?? [],
    }),
  );
  const visible = linkPreviewsOff === true ? withoutLinkPreviews(wished) : wished;
  const shown = slackWritable
    ? visible
    : {
        messages: withSlackEditsOff(visible.messages),
        parent: visible.parent === undefined ? undefined : withSlackEditsOff([visible.parent])[0],
        replies: withSlackEditsOff(visible.replies),
      };
  return {
    accountId: channel.target.accountId,
    workspaceId: channel.target.workspaceId,
    channelId: channel.target.channelId,
    status: channel.status,
    messages: shown.messages,
    hasOlder: channel.hasOlder,
    olderStatus: channel.olderStatus,
    unsent: rows.filter(showsInMainList),
    unsentReplies: unsentRepliesCountsOf(rows),
    thread:
      thread === undefined
        ? null
        : threadForView(
            { ...thread, parent: shown.parent, replies: shown.replies },
            rows.filter((row) => row.reply?.parentMessageId === thread.parentMessageId),
          ),
    ...queue,
    ...(sendingPaused === true ? { sendingPaused: true as const } : {}),
    ...(channel.reveal === undefined ? {} : { reveal: channel.reveal }),
    edits: editsForView(state.edits, channel.target),
    deletes: deletesForView(state.deletes, channel.target),
    ...(channel.dropped.size === 0 ? {} : { droppedIds: [...channel.dropped.values()] }),
    ...(channel.slackNotDeleted.size === 0
      ? {}
      : {
          slackNotDeleted: [...channel.slackNotDeleted].map(([messageId, held]) => ({
            messageId,
            sentAt: held.sentAt,
            ...(held.reason === null ? {} : { reason: held.reason }),
            ...(held.done ? { done: true as const } : {}),
          })),
        }),
    ...(channel.slackRetries.size === 0 ? {} : { slackRetrying: [...channel.slackRetries.keys()] }),
    ...(channel.slackSent.size === 0 ? {} : { slackSent: [...channel.slackSent] }),
    moderates,
    ...(slackModerated === true ? { slackModerated: true as const } : {}),
    reactionFailures: reactionFailuresForView(state.reactionFailures, channel.target),
    ...linkPreviewChangesForView(state.linkPreviewChanges, channel.target),
  };
};

/**
 * Computes an optimistic unread preview when marking `messageId` unread in
 * `key`, mirroring the server's `markChannelUnread` / `isUnreadMessageFor`
 * rules over the loaded main-list messages. Returns `undefined` when `key`
 * is not on screen or `messageId` is not a markable main-list message.
 */
export const unreadPreviewIn = (
  state: MessagesState,
  key: ChannelKey,
  messageId: string,
): OptimisticUnreadPosition | undefined => {
  if (state.channel === undefined || !isOnScreen(state, key)) {
    return undefined;
  }
  const target = state.channel.messages.find((message) => message.id === messageId);
  if (
    target === undefined ||
    target.sequence <= 0 ||
    target.deleted ||
    target.event !== null ||
    target.docShared !== undefined ||
    target.copiedFromSlack === true ||
    (target.reply !== null && !target.reply.alsoInChannel)
  ) {
    return undefined;
  }
  let unreadCount = 0;
  let mentionCount = 0;
  for (const message of state.channel.messages) {
    if (
      message.sequence < target.sequence ||
      message.isOwn ||
      message.deleted ||
      message.copiedFromSlack === true
    ) {
      continue;
    }
    if (
      message.event === null &&
      message.docShared === undefined &&
      (message.reply === null || message.reply.alsoInChannel)
    ) {
      unreadCount += 1;
    }
    if (message.mentionsReader) {
      mentionCount += 1;
    }
  }
  return {
    lastReadSequence: target.sequence - 1,
    unreadCount,
    mentionCount,
  };
};
