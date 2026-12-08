import { type MessageViewEncoded } from "@zeke/shared";
import { excerptOfParent, noParentText, parentTextOf } from "@zeke/shared/mentionClaims";
import { type ChannelKey } from "../channelKey.ts";
import { statusWithoutToken } from "../channels/channelLists.ts";
import {
  asPosition,
  changesKnownAfter,
  type PositionedThreadPage,
  type ThreadCursor,
  threadCursorOf,
  threadPageClaim,
  type ThreadStretch,
} from "../cache/messageRuns.ts";
import { raiseLatestChange, raiseLatestKnown } from "./latestKnown.ts";
import { confirmToken, isOnScreen, type MessagesState } from "./messagesState.ts";
import { withoutMessagesGone } from "./messageDeletes.ts";
import {
  summariesIn,
  toMessageView,
  withChangedMessages,
  withDropped,
  withNewerSummaries,
  withoutMessages,
} from "./messageViews.ts";
import { newThread, threadAfterPage, threadHasOlder, withParentDeleted } from "./openThread.ts";
import { threadMarkKey } from "./threadSeen.ts";

/**
 * The open thread's part of the messages' state, as pure functions over
 * the whole state: opening and closing it, and its loads, numbered from
 * the same count as the main list's, so a late answer (for an older load,
 * a thread closed, another channel) changes nothing. What the replies and
 * the parent become is `openThread.ts`'s; `threadLoads.ts` runs the loads.
 *
 * - At most one thread is open, in the channel on screen, and it closes
 *   when the channel changes (`followChannel`). Every action names the
 *   channel and the parent, and does nothing for another.
 * - A load reads the local cache first (its run may hold the thread), then
 *   the server; a page from the server is saved to the cache too. Its
 *   `latestPosition` raises the channel's `latestKnown`, and `threadLoads`
 *   then starts the channel's catch-up, so the replies past the run's end,
 *   which the page leaves out, come with it.
 * - A thread left `stale` (its run replaced, a page that could not join
 *   what is known, or its newest page's load failed) loads its newest page
 *   again once nothing is out and the channel has a run
 *   ({@link startStaleThreadLoad}): every function
 *   that records a load's answer returns that load with the state, here and in
 *   `messageLists.ts`, for `Messages` to start.
 */

/** A load of a page of the open thread: from the cache, then the server when there is a `token`. */
export interface StartedThreadLoad extends ChannelKey {
  /** `undefined` without a token, or with one the server refused: the cache only. */
  readonly token: string | undefined;
  readonly load: number;
  readonly parentMessageId: string;
  /** The parent's sequence, when known: the cache finds the parent by it. */
  readonly parentSequence: number | undefined;
  /** The page before this reply, or the newest page when `undefined`. */
  readonly before: ThreadCursor | undefined;
  /**
   * Whether it loads older replies (the thread's `olderLoad`), rather than
   * its newest page (`load`). An older load with no reply held to start
   * before (`before` undefined) reads the newest page.
   */
  readonly older: boolean;
}

/** What the server answered a thread's load. */
export type ThreadLoadOutcome =
  | { readonly kind: "loaded"; readonly page: PositionedThreadPage }
  | { readonly kind: "failed" }
  | { readonly kind: "not-found" };

/**
 * Opens the thread of `parentMessageId` in `key`, the channel on screen,
 * with what the main list shows of it; the very same state when it is
 * open already, or `key` is not on screen.
 */
export const openThread = (
  state: MessagesState,
  key: ChannelKey,
  parentMessageId: string,
): MessagesState => {
  const { channel } = state;
  if (
    channel === undefined ||
    !isOnScreen(state, key) ||
    state.thread?.parentMessageId === parentMessageId
  ) {
    return state;
  }
  const { target } = channel;
  const status =
    target.token === undefined
      ? statusWithoutToken(target)
      : state.refusedTokens.has(target.token)
        ? "unreachable"
        : "loading";
  return {
    ...state,
    thread: newThread(
      parentMessageId,
      channel.messages,
      status,
      state.threadFollowChoices.get(threadMarkKey(key, parentMessageId)),
    ),
  };
};

/** Closes the open thread of `key`; the very same state when none is open there. */
export const closeThread = (state: MessagesState, key: ChannelKey): MessagesState =>
  state.thread !== undefined && isOnScreen(state, key) ? { ...state, thread: undefined } : state;

/** Where the open thread is: its channel, and its parent. */
export interface OpenThreadPlace {
  readonly key: ChannelKey;
  readonly parentMessageId: string;
}

/** Where the open thread is, if one is open. */
export const openThreadPlaceOf = (state: MessagesState): OpenThreadPlace | undefined => {
  const { channel, thread } = state;
  if (channel === undefined || thread === undefined) {
    return undefined;
  }
  const { accountId, workspaceId, channelId } = channel.target;
  return { key: { accountId, workspaceId, channelId }, parentMessageId: thread.parentMessageId };
};

/** Whether the thread of `parentMessageId` is the one open, in `key`. */
export const isThreadOpen = (state: MessagesState, key: ChannelKey, parentMessageId: string) =>
  isOnScreen(state, key) && state.thread?.parentMessageId === parentMessageId;

/**
 * The load numbered `load` the open thread starts, with the token to use
 * (none when refused); `undefined` when no thread is open.
 */
const startedFor = (
  state: MessagesState,
  load: number,
  before: ThreadCursor | undefined,
  older: boolean,
): StartedThreadLoad | undefined => {
  const { channel, thread } = state;
  if (channel === undefined || thread === undefined) {
    return undefined;
  }
  const { accountId, workspaceId, channelId, token } = channel.target;
  return {
    accountId,
    workspaceId,
    channelId,
    token: token === undefined || state.refusedTokens.has(token) ? undefined : token,
    load,
    parentMessageId: thread.parentMessageId,
    parentSequence: thread.parentSequence,
    before,
    older,
  };
};

/** The load of the open thread to start, if any, and the state after starting it. */
type ThreadLoadStep = readonly [StartedThreadLoad | undefined, MessagesState];

/** Starts a load of the open thread's newest page, unless one is out. */
export const startThreadLoad = (state: MessagesState): ThreadLoadStep => {
  const { thread } = state;
  const load = state.lastLoad + 1;
  const started =
    thread?.load === undefined ? startedFor(state, load, undefined, false) : undefined;
  if (thread === undefined || started === undefined) {
    return [undefined, state];
  }
  return [started, { ...state, lastLoad: load, thread: { ...thread, load, stale: false } }];
};

/**
 * Starts a load of the open thread's newest page when it is `stale` (see
 * the top), nothing is out, and the channel has a run to measure the page
 * by: without one, the page could only be ignored again.
 */
export const startStaleThreadLoad = (state: MessagesState): ThreadLoadStep =>
  state.thread?.stale === true && state.channel?.run !== undefined
    ? startThreadLoad(state)
    : [undefined, state];

/**
 * Starts a load of the replies before the first known, when older ones
 * exist and none is out: before the first reply held, whose sequence the
 * server pages by. Every reply between `knownFrom` and it is known to be
 * none, so the page's claim, which ends just before that reply, joins.
 * With no reply held, the newest page, which reaches the run's end.
 */
export const startOlderRepliesLoad = (state: MessagesState): ThreadLoadStep => {
  const { thread } = state;
  const load = state.lastLoad + 1;
  const first = thread?.replies[0];
  const started =
    thread !== undefined && thread.olderLoad === undefined && threadHasOlder(thread)
      ? startedFor(
          state,
          load,
          first === undefined || first.position === 0 ? undefined : threadCursorOf(first),
          true,
        )
      : undefined;
  if (thread === undefined || started === undefined) {
    return [undefined, state];
  }
  return [
    started,
    { ...state, lastLoad: load, thread: { ...thread, olderLoad: load, olderStatus: "loading" } },
  ];
};

/** Whether `started` is still the latest load of its kind of the open thread. */
const isLatest = (state: MessagesState, started: StartedThreadLoad) => {
  const { thread } = state;
  return (
    thread !== undefined &&
    isThreadOpen(state, started, started.parentMessageId) &&
    (started.older ? thread.olderLoad : thread.load) === started.load
  );
};

/**
 * The one door of a page of the open thread (see `threadAfterPage`): the
 * summaries it tells of also reach the parents in the main list, and what
 * the run knows of its changes takes the page's `latestChange` when lower
 * (`changesKnownAfter`, as for any stretch merged: its replies join the run).
 */
const addThreadPage = (state: MessagesState, page: ThreadStretch, accountId: string) => {
  const { channel, thread } = state;
  if (channel === undefined || thread === undefined) {
    return state;
  }
  // A page read before a delete: what was dropped since stays out.
  const { dropped } = channel;
  const shown =
    dropped.size === 0
      ? page
      : {
          ...page,
          replies: page.replies.filter((reply) => dropped.get(reply.sequence) !== reply.id),
        };
  const summaries = summariesIn([shown.parent, ...shown.replies], accountId, dropped);
  // The parent, and a reply also in the channel, edited since the main list read them.
  const copies = new Map(
    [shown.parent, ...shown.replies].map(
      (message) => [message.id, toMessageView(message, accountId)] as const,
    ),
  );
  return {
    ...state,
    thread: threadAfterPage(thread, channel.run, shown, summaries, accountId, dropped),
    channel: {
      ...channel,
      messages: withNewerSummaries(
        withChangedMessages(channel.messages, copies, accountId, dropped),
        summaries,
        accountId,
      ),
      changesKnown:
        channel.changesKnown === undefined
          ? undefined
          : changesKnownAfter(channel.changesKnown, "merge", page),
    },
  };
};

/**
 * What the local cache holds for `started`, while it is still the latest
 * load: added, and an older page's load done (the cache gives only what
 * continues the replies); the newest page's load stays out for the
 * server's answer.
 */
export const addCachedThreadPage = (
  state: MessagesState,
  started: StartedThreadLoad,
  page: ThreadStretch,
): ThreadLoadStep => {
  if (!isLatest(state, started)) {
    return [undefined, state];
  }
  const added = addThreadPage(state, page, started.accountId);
  const { thread } = added;
  return startStaleThreadLoad(
    !started.older || thread === undefined
      ? added
      : { ...added, thread: { ...thread, olderLoad: undefined, olderStatus: "idle" } },
  );
};

/** `page`, read before `before` (the newest page when `undefined`), as the stretch it claims. */
export const threadStretchOf = (
  page: PositionedThreadPage,
  before: ThreadCursor | undefined,
): ThreadStretch => ({
  parent: page.parent,
  replies: page.replies,
  claim: threadPageClaim(page, before),
  latestChange: page.latestChange ?? 0,
});

/**
 * Records the server's answer to `started`, while it is still the latest
 * load of its kind. A page's `latestPosition` is noted whatever the
 * thread does now: the channel got that far. A load that could not ask
 * the server (no token) reads as the main list does without one.
 */
export const finishThreadLoad = (
  state: MessagesState,
  started: StartedThreadLoad,
  outcome: ThreadLoadOutcome,
): ThreadLoadStep => {
  const noted =
    outcome.kind === "loaded"
      ? raiseLatestChange(
          raiseLatestKnown(state, started, asPosition(outcome.page.latestPosition)),
          started,
          outcome.page.latestChange,
        )
      : state;
  if (!isLatest(noted, started)) {
    return [undefined, noted];
  }
  const loaded =
    outcome.kind === "loaded"
      ? addThreadPage(
          confirmToken(noted, started.token),
          threadStretchOf(outcome.page, started.before),
          started.accountId,
        )
      : noted;
  const { thread } = loaded;
  if (thread === undefined) {
    return [undefined, loaded];
  }
  if (outcome.kind === "not-found" && thread.parent !== undefined) {
    // A parent the app held is gone: deleted with no reply left, maybe
    // while the app slept. As its deleted copy would make it: out of the
    // views, the thread `deleted` with no parent (so no reply copies its
    // text), and a change heard past what the run knows, which the
    // catch-up of changes then reads.
    return [undefined, withThreadParentGone(loaded, started, thread.parent)];
  }
  // A failure starts nothing (a failed load's caller would not run it,
  // and the thread would wait with a load out for ever). It leaves the
  // thread `stale`, whatever it was when the load started (starting a
  // load clears it), so it loads again at the next trigger of `retry`
  // (the window's focus, a live open or passed check) or at the channel's
  // next answer (`startStaleThreadLoad` there): a saved reply waiting to
  // be shown (`savedSendShown`) waits for this thread, and a load that
  // failed after the run was replaced would otherwise leave it waiting
  // for the focus or the live check alone. A page, or a parent not found
  // while the run was replaced (its load was read before), starts the
  // stale load now; the load it starts clears `stale`, so a second not
  // found starts nothing.
  const settle = outcome.kind === "failed" ? noLoad : startStaleThreadLoad;
  if (started.older) {
    return settle({
      ...loaded,
      thread: {
        ...thread,
        olderLoad: undefined,
        olderStatus: outcome.kind === "loaded" ? "idle" : "failed",
      },
    });
  }
  return settle({
    ...loaded,
    thread: {
      ...thread,
      load: undefined,
      stale: thread.stale || outcome.kind === "failed",
      status:
        outcome.kind === "loaded"
          ? "loaded"
          : outcome.kind === "not-found"
            ? "not-found"
            : started.token === undefined && loaded.channel !== undefined
              ? statusWithoutToken(loaded.channel.target)
              : "unreachable",
    },
  });
};

/** `state`, with no load to start. */
const noLoad = (state: MessagesState): ThreadLoadStep => [undefined, state];

/**
 * The open thread's parent `parent`, of `key`, answered `MessageNotFound`:
 * it leaves the main list and is remembered dropped, the edits and
 * deletes of it with nothing out end, the thread turns `deleted`
 * (`withParentDeleted`), and the latest change heard is raised past what
 * the run knows, as `withMessageGone` does for the person's own delete.
 */
const withThreadParentGone = (
  state: MessagesState,
  key: ChannelKey,
  parent: MessageViewEncoded,
): MessagesState => {
  const { channel, thread } = state;
  if (channel === undefined || thread === undefined) {
    return state;
  }
  const heard = raiseLatestChange(state, key, (channel.changesKnown ?? 0) + 1);
  const ids = new Set([parent.id]);
  const gone = withoutMessagesGone(heard, key, ids);
  return {
    ...heard,
    edits: gone.edits,
    deletes: gone.deletes,
    channel: {
      ...channel,
      messages: withoutMessages(channel.messages, ids),
      dropped: withDropped(channel.dropped, [parent]),
    },
    thread: withParentDeleted(thread),
  };
};

/**
 * The start of the open thread's parent's text, for a reply written in
 * it to keep (`UnsentReply.parentExcerpt`), built as the server builds it
 * (`writtenExcerptOf`); empty, and not cut, when the parent is not on this
 * computer.
 */
export const parentExcerptOf = (state: MessagesState) => {
  const parent = state.thread?.parent;
  const { excerpt, cut } = excerptOfParent(
    parent === undefined || parent === null ? noParentText : parentTextOf(parent),
  );
  return { parentExcerpt: excerpt, parentExcerptCut: cut };
};
