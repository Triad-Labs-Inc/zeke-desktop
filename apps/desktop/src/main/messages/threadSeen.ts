import type { MessageViewEncoded } from "@zeke/shared";
import { threadHasNewReplies } from "@zeke/shared/threadSummaries";
import { type ChannelKey, channelKeyText, isSameChannel } from "../channelKey.ts";
import type { MessagesState } from "./messagesState.ts";
import {
  summaryFollowed,
  summarySeenTo,
  withThreadFollowed,
  withThreadSeen,
} from "./messageViews.ts";

/**
 * Marking the open thread seen: the rules, as pure functions over the
 * messages' state. `Messages` holds the state and makes the calls.
 *
 * - The open thread is marked seen while the person looks at its channel
 *   (`Unread.watched`: on screen, its page shown, an app window focused,
 *   the very facts that mark the channel read), once its newest replies
 *   are loaded in the panel and not waiting to be asked again (`stale`;
 *   never from the parent alone, which would clear "New" for replies they
 *   never saw), and only a thread they follow (started, replied in, or
 *   named in one of its replies: opening one follows nothing) whose
 *   summary says a reply they have not seen. What is posted is
 *   the thread's last reply sequence. Replies that arrive while they look
 *   are seen at once; with the window unfocused they wait for focus,
 *   which changes `watched`. Nothing is marked without a `signed-in`
 *   token: the change that signs the account in settles again.
 * - A mark shows at once (`threadMarks`, laid over the summaries the
 *   window gets, {@link withThreadMarksShown}), so "New" goes away before
 *   the server answers. The answer moves the seen position in the state
 *   ({@link withThreadSeenOnScreen}) and takes the mark away; a failure
 *   takes away every mark of the thread, so the summary shows what it
 *   said before.
 * - A failed mark, and one whose answer stops short of what it asked (the
 *   server knows an older last reply), is not posted again for the same
 *   last reply until the next trigger: a newer reply, `watched` changing
 *   (focus, the page shown again, {@link withWatchedChanged}), or another
 *   thread opened. Never a loop (`blockedThreadMarks`).
 * - Seen positions only move forward, whatever says so: a read of the
 *   server, the mark's answer, or another computer's live notice.
 * - Where the window's "NEW" line goes in the thread is decided once, at
 *   the first settle that finds it loaded, by the very facts a mark waits
 *   for, so always before the first mark moves the seen position on
 *   ({@link withNewLineDecided}): the line stays at the unread boundary
 *   while the person reads, and starts over when the thread opens again.
 * - Following or unfollowing a thread, here or on another computer, says
 *   whether the person follows it outright ({@link withThreadFollowOnScreen}):
 *   no merge of answers can turn it off.
 */

/** A seen position to post, or shown before its answer: the thread of `parentMessageId` up to `sequence`. */
export interface ThreadMark {
  readonly key: ChannelKey;
  readonly parentMessageId: string;
  readonly sequence: number;
}

/** A thread's name as one string, for a `Map` key or a coalesced post's name. */
export const threadMarkKey = (key: ChannelKey, parentMessageId: string) =>
  `${channelKeyText(key)} ${parentMessageId}`;

/**
 * The open thread's parent as the window sees it: its summary with the
 * mark shown, if any.
 */
const shownParent = (
  state: MessagesState,
  key: ChannelKey,
  parent: MessageViewEncoded,
): MessageViewEncoded => {
  const mark = state.threadMarks.get(threadMarkKey(key, parent.id));
  if (mark === undefined || parent.thread === null) {
    return parent;
  }
  const thread = summarySeenTo(parent.thread, mark.sequence, key.accountId);
  return thread === parent.thread ? parent : { ...parent, thread };
};

/**
 * What to post for the open thread now, if anything (see the top of this
 * file), with `state` as it is: `watched` is the channel the person looks
 * at.
 */
const threadToMark = (
  state: MessagesState,
  watched: ChannelKey | undefined,
): ThreadMark | undefined => {
  const { channel, thread } = state;
  if (
    channel === undefined ||
    channel.target.token === undefined ||
    thread === undefined ||
    thread.status !== "loaded" ||
    thread.stale ||
    thread.parent === undefined ||
    watched === undefined ||
    !isSameChannel(channel.target, watched)
  ) {
    return undefined;
  }
  const key: ChannelKey = channel.target;
  const summary = shownParent(state, key, thread.parent).thread;
  if (summary === null) {
    return undefined;
  }
  // Only a thread the person follows has a seen position: opening one
  // follows nothing (the server agrees, and writes nothing).
  if (!summary.following || summary.lastSeenSequence >= summary.lastReplySequence) {
    return undefined;
  }
  const markKey = threadMarkKey(key, thread.parentMessageId);
  if (
    state.pendingThreadFollows.has(markKey) ||
    state.blockedThreadMarks.get(markKey) === summary.lastReplySequence
  ) {
    return undefined;
  }
  return { key, parentMessageId: thread.parentMessageId, sequence: summary.lastReplySequence };
};

/**
 * Settles the open thread: another thread opened since the last settle
 * lets a blocked mark go again, and a mark due now is shown, and answered
 * for `Messages` to post. The very same state when nothing changes.
 */
export const settleThreadSeen = (
  state: MessagesState,
  watched: ChannelKey | undefined,
): { readonly state: MessagesState; readonly mark: ThreadMark | undefined } => {
  const openThread = state.thread?.parentMessageId;
  const current = withNewLineDecided(
    openThread === state.settledThread
      ? state
      : { ...state, settledThread: openThread, blockedThreadMarks: new Map() },
  );
  const mark = threadToMark(current, watched);
  return { state: mark === undefined ? current : withThreadMarkShown(current, mark), mark };
};

/**
 * The open thread with its "NEW" line decided, once it loaded (as a mark
 * needs: its newest page in, not to be asked again): after the seen
 * position when its summary says replies new to the person, else none. A
 * thread gone or not found has none. The very same state otherwise.
 */
export const withNewLineDecided = (state: MessagesState): MessagesState => {
  const { thread } = state;
  if (thread === undefined || thread.newAfterSequence !== undefined) {
    return state;
  }
  if (thread.status === "deleted" || thread.status === "not-found") {
    return { ...state, thread: { ...thread, newAfterSequence: null } };
  }
  if (thread.status !== "loaded" || thread.stale || thread.parent === undefined) {
    return state;
  }
  const summary = thread.parent.thread;
  const newAfterSequence = summary !== null && summary.hasNew ? summary.lastSeenSequence : null;
  return { ...state, thread: { ...thread, newAfterSequence } };
};

/**
 * The person followed or unfollowed the thread of `parentMessageId` in
 * channel `key` (their own answer, or another computer's notice), with
 * the seen position the server stored: said outright on its parent in the
 * main list and in the open thread (or, for a parent with no summary yet,
 * kept as the open thread's choice), while `key` is on screen. An
 * unfollow takes away a mark shown of it, which would say it followed.
 * The very same state when nothing changes. The cached run is written
 * apart (`Cache.saveThreadFollow`).
 */
const withPendingFollow = (state: MessagesState, markKey: string): ReadonlyMap<string, number> =>
  state.pendingThreadFollows.has(markKey)
    ? state.pendingThreadFollows
    : new Map(state.pendingThreadFollows).set(markKey, 0);

const withoutPendingFollow = (
  state: MessagesState,
  markKey: string,
): ReadonlyMap<string, number> => {
  if (!state.pendingThreadFollows.has(markKey)) {
    return state.pendingThreadFollows;
  }
  const next = new Map(state.pendingThreadFollows);
  next.delete(markKey);
  return next;
};

/**
 * Clears the pending optimistic follow marker for `parentMessageId` without
 * changing its summary or choice (used when a failed toggle skips rollback,
 * e.g. on gone-thread failures or after a live notice already superseded it).
 */
export const clearPendingThreadFollowOnScreen = (
  state: MessagesState,
  key: ChannelKey,
  parentMessageId: string,
): MessagesState => {
  const pendingThreadFollows = withoutPendingFollow(state, threadMarkKey(key, parentMessageId));
  return pendingThreadFollows === state.pendingThreadFollows
    ? state
    : { ...state, pendingThreadFollows };
};

export const withThreadFollowOnScreen = (
  state: MessagesState,
  key: ChannelKey,
  parentMessageId: string,
  following: boolean,
  lastSeenSequence: number,
): MessagesState => {
  const markKey = threadMarkKey(key, parentMessageId);
  const choiceChanged = state.threadFollowChoices.get(markKey) !== following;
  const threadFollowChoices = choiceChanged
    ? new Map(state.threadFollowChoices).set(markKey, following)
    : state.threadFollowChoices;
  const pendingThreadFollows = withoutPendingFollow(state, markKey);
  const pendingChanged = pendingThreadFollows !== state.pendingThreadFollows;
  const { channel, thread } = state;
  if (channel === undefined || !isSameChannel(channel.target, key)) {
    return choiceChanged || pendingChanged
      ? { ...state, threadFollowChoices, pendingThreadFollows }
      : state;
  }
  const { accountId } = key;
  const messages = withThreadFollowed(
    channel.messages,
    parentMessageId,
    following,
    lastSeenSequence,
    accountId,
  );
  let nextThread = thread;
  if (thread !== undefined && thread.parentMessageId === parentMessageId) {
    const parent = thread.parent;
    if (parent !== undefined && parent.thread !== null) {
      const summary = summaryFollowed(parent.thread, following, lastSeenSequence, accountId);
      nextThread =
        summary === parent.thread ? thread : { ...thread, parent: { ...parent, thread: summary } };
    } else if (thread.followChosen !== following) {
      nextThread = { ...thread, followChosen: following };
    }
  }
  const dropMark = !following && state.threadMarks.has(markKey);
  if (
    messages === channel.messages &&
    nextThread === thread &&
    !dropMark &&
    !choiceChanged &&
    !pendingChanged
  ) {
    return state;
  }
  let threadMarks = state.threadMarks;
  if (dropMark) {
    const kept = new Map(state.threadMarks);
    kept.delete(markKey);
    threadMarks = kept;
  }
  return {
    ...state,
    channel: messages === channel.messages ? channel : { ...channel, messages },
    thread: nextThread,
    threadMarks,
    threadFollowChoices,
    pendingThreadFollows,
  };
};

/** Snapshot of a thread's follow state before an optimistic toggle, for lossless rollback. */
export interface ThreadFollowSnapshot {
  readonly choice: boolean | undefined;
  readonly mainSummary: {
    readonly following: boolean;
    readonly lastSeenSequence: number;
  } | null;
  readonly threadSummary: {
    readonly following: boolean;
    readonly lastSeenSequence: number;
  } | null;
  readonly followChosen: boolean | undefined;
}

/** Captures a thread's current follow state on screen before an optimistic toggle. */
const snapshotThreadFollow = (
  state: MessagesState,
  key: ChannelKey,
  parentMessageId: string,
): ThreadFollowSnapshot => {
  const markKey = threadMarkKey(key, parentMessageId);
  const onScreen = state.channel !== undefined && isSameChannel(state.channel.target, key);
  const mainParent = onScreen
    ? state.channel.messages.find((message) => message.id === parentMessageId)
    : undefined;
  const openThread =
    onScreen && state.thread?.parentMessageId === parentMessageId ? state.thread : undefined;
  return {
    choice: state.threadFollowChoices.get(markKey),
    mainSummary:
      mainParent?.thread === null || mainParent?.thread === undefined
        ? null
        : {
            following: mainParent.thread.following,
            lastSeenSequence: mainParent.thread.lastSeenSequence,
          },
    threadSummary:
      openThread?.parent?.thread === null || openThread?.parent?.thread === undefined
        ? null
        : {
            following: openThread.parent.thread.following,
            lastSeenSequence: openThread.parent.thread.lastSeenSequence,
          },
    followChosen: openThread?.followChosen,
  };
};

/**
 * Atomically snapshots and applies an optimistic follow/unfollow on screen
 * without touching the SQLite cache, and marks the thread pending so
 * `settleThreadSeen` does not fire a premature `markThreadRead` before the
 * server confirms the follow.
 */
export const startOptimisticThreadFollow = (
  state: MessagesState,
  key: ChannelKey,
  parentMessageId: string,
  following: boolean,
): readonly [ThreadFollowSnapshot, MessagesState] => {
  const snapshot = snapshotThreadFollow(state, key, parentMessageId);
  const markKey = threadMarkKey(key, parentMessageId);
  let lastSeenSequence = 0;
  if (following && state.channel !== undefined && isSameChannel(state.channel.target, key)) {
    const mainParent = state.channel.messages.find((message) => message.id === parentMessageId);
    const openParent =
      state.thread?.parentMessageId === parentMessageId ? state.thread.parent : undefined;
    lastSeenSequence = Math.max(
      mainParent?.thread?.lastReplySequence ?? 0,
      openParent?.thread?.lastReplySequence ?? 0,
    );
  }
  const previewed = withThreadFollowOnScreen(
    state,
    key,
    parentMessageId,
    following,
    lastSeenSequence,
  );
  const pendingThreadFollows = withPendingFollow(previewed, markKey);
  return [
    snapshot,
    pendingThreadFollows === previewed.pendingThreadFollows
      ? previewed
      : { ...previewed, pendingThreadFollows },
  ];
};

/**
 * Restores a thread's follow state from `snapshot` when an optimistic toggle
 * fails, preserving any newer reply counts or repliers heard meanwhile.
 * Preserves state identity when nothing changes.
 */
export const restoreThreadFollowOnScreen = (
  state: MessagesState,
  key: ChannelKey,
  parentMessageId: string,
  snapshot: ThreadFollowSnapshot,
): MessagesState => {
  const markKey = threadMarkKey(key, parentMessageId);
  const confirmedSeen = state.pendingThreadFollows.get(markKey) ?? 0;
  const choiceChanged = state.threadFollowChoices.get(markKey) !== snapshot.choice;
  let threadFollowChoices = state.threadFollowChoices;
  if (choiceChanged) {
    const next = new Map(state.threadFollowChoices);
    if (snapshot.choice === undefined) {
      next.delete(markKey);
    } else {
      next.set(markKey, snapshot.choice);
    }
    threadFollowChoices = next;
  }
  const pendingThreadFollows = withoutPendingFollow(state, markKey);
  const pendingChanged = pendingThreadFollows !== state.pendingThreadFollows;
  const { channel, thread } = state;
  if (channel === undefined || !isSameChannel(channel.target, key)) {
    return choiceChanged || pendingChanged
      ? { ...state, threadFollowChoices, pendingThreadFollows }
      : state;
  }
  const restoreSummary = (
    current: NonNullable<MessageViewEncoded["thread"]>,
    saved: { readonly following: boolean; readonly lastSeenSequence: number },
  ) => {
    // Preserve any confirmed read progress heard while the toggle was pending.
    const lastSeenSequence = Math.max(saved.lastSeenSequence, confirmedSeen);
    const restored = {
      ...current,
      following: saved.following,
      lastSeenSequence,
    };
    const hasNew = threadHasNewReplies(restored, key.accountId);
    if (
      current.following === saved.following &&
      current.lastSeenSequence === lastSeenSequence &&
      current.hasNew === hasNew
    ) {
      return current;
    }
    return { ...restored, hasNew };
  };
  let messages = channel.messages;
  if (snapshot.mainSummary !== null) {
    const index = channel.messages.findIndex((message) => message.id === parentMessageId);
    const parent = channel.messages[index];
    if (parent !== undefined && parent.thread !== null) {
      const restored = restoreSummary(parent.thread, snapshot.mainSummary);
      if (restored !== parent.thread) {
        const next = [...channel.messages];
        next[index] = { ...parent, thread: restored };
        messages = next;
      }
    }
  }
  let nextThread = thread;
  if (thread !== undefined && thread.parentMessageId === parentMessageId) {
    const savedSummary = snapshot.threadSummary ?? snapshot.mainSummary;
    if (savedSummary !== null && thread.parent !== undefined && thread.parent.thread !== null) {
      const restored = restoreSummary(thread.parent.thread, savedSummary);
      if (restored !== thread.parent.thread || thread.followChosen !== snapshot.followChosen) {
        nextThread = {
          ...thread,
          parent:
            restored === thread.parent.thread
              ? thread.parent
              : { ...thread.parent, thread: restored },
          followChosen: snapshot.followChosen,
        };
      }
    } else if (thread.followChosen !== snapshot.followChosen) {
      nextThread = { ...thread, followChosen: snapshot.followChosen };
    }
  }
  if (messages === channel.messages && nextThread === thread && !choiceChanged && !pendingChanged) {
    return state;
  }
  return {
    ...state,
    channel: messages === channel.messages ? channel : { ...channel, messages },
    thread: nextThread,
    threadFollowChoices,
    pendingThreadFollows,
  };
};

/** The channel looked at changed (focus, the page shown): a trigger that lets every blocked mark go again. */
export const withWatchedChanged = (state: MessagesState): MessagesState =>
  state.blockedThreadMarks.size === 0 ? state : { ...state, blockedThreadMarks: new Map() };

/**
 * The server answered `mark`: the mark taken away, and the seen position
 * it stored moved forward on screen. An answer short of what was asked
 * blocks the thread as a failure does, so it is not asked again and again.
 */
export const withThreadMarkAnswered = (
  state: MessagesState,
  mark: ThreadMark,
  lastSeenSequence: number,
): MessagesState => {
  const seen = withThreadSeenOnScreen(
    withoutThreadMark(state, mark),
    mark.key,
    mark.parentMessageId,
    lastSeenSequence,
  );
  return lastSeenSequence < mark.sequence ? withBlocked(seen, mark) : seen;
};

/**
 * `mark` could not be posted: every mark of its thread is taken away, a
 * larger one shown since too (`Messages` drops the post that waited for
 * it), so nothing shows seen that the server does not hold, and the thread
 * is blocked at the larger of the two.
 */
export const withThreadMarkFailed = (state: MessagesState, mark: ThreadMark): MessagesState => {
  const markKey = threadMarkKey(mark.key, mark.parentMessageId);
  const shown = state.threadMarks.get(markKey);
  const threadMarks = new Map(state.threadMarks);
  threadMarks.delete(markKey);
  return withBlocked(
    { ...state, threadMarks },
    { ...mark, sequence: Math.max(mark.sequence, shown?.sequence ?? 0) },
  );
};

/** The state with `mark`'s thread blocked at its last reply (see the top of this file). */
const withBlocked = (state: MessagesState, mark: ThreadMark): MessagesState => ({
  ...state,
  blockedThreadMarks: new Map(state.blockedThreadMarks).set(
    threadMarkKey(mark.key, mark.parentMessageId),
    mark.sequence,
  ),
});

/** The state with `mark` shown until its answer (the larger of two marks of one thread). */
const withThreadMarkShown = (state: MessagesState, mark: ThreadMark): MessagesState => {
  const markKey = threadMarkKey(mark.key, mark.parentMessageId);
  const shown = state.threadMarks.get(markKey);
  if (shown !== undefined && shown.sequence >= mark.sequence) {
    return state;
  }
  return { ...state, threadMarks: new Map(state.threadMarks).set(markKey, mark) };
};

/**
 * The state without `mark`, once its answer came: only when no larger mark
 * of the same thread was shown since, which waits for its own answer.
 */
const withoutThreadMark = (state: MessagesState, mark: ThreadMark): MessagesState => {
  const markKey = threadMarkKey(mark.key, mark.parentMessageId);
  const shown = state.threadMarks.get(markKey);
  if (shown === undefined || shown.sequence > mark.sequence) {
    return state;
  }
  const threadMarks = new Map(state.threadMarks);
  threadMarks.delete(markKey);
  return { ...state, threadMarks };
};

/**
 * The person has seen the thread of `parentMessageId` in channel `key` up
 * to `sequence` (the mark's answer, another computer's notice): moved
 * forward on its parent in the main list and in the open thread, while
 * `key` is on screen. The very same state when nothing changes. The
 * channel's cached run is moved forward apart (`Cache.saveThreadSeen`),
 * on screen or not, so the channel opens from the cache without the
 * thread's "New".
 */
export const withThreadSeenOnScreen = (
  state: MessagesState,
  key: ChannelKey,
  parentMessageId: string,
  sequence: number,
): MessagesState => {
  const markKey = threadMarkKey(key, parentMessageId);
  const pendingSeen = state.pendingThreadFollows.get(markKey);
  const pendingThreadFollows =
    pendingSeen !== undefined && sequence > pendingSeen
      ? new Map(state.pendingThreadFollows).set(markKey, sequence)
      : state.pendingThreadFollows;
  const pendingChanged = pendingThreadFollows !== state.pendingThreadFollows;
  const { channel, thread } = state;
  if (channel === undefined || !isSameChannel(channel.target, key)) {
    return pendingChanged ? { ...state, pendingThreadFollows } : state;
  }
  const messages = withThreadSeen(channel.messages, parentMessageId, sequence, key.accountId);
  const parent =
    thread?.parentMessageId === parentMessageId &&
    thread.parent !== undefined &&
    thread.parent.thread !== null
      ? { ...thread.parent, thread: summarySeenTo(thread.parent.thread, sequence, key.accountId) }
      : thread?.parent;
  const parentChanged = thread !== undefined && parent?.thread !== thread.parent?.thread;
  if (messages === channel.messages && !parentChanged && !pendingChanged) {
    return state;
  }
  return {
    ...state,
    channel: messages === channel.messages ? channel : { ...channel, messages },
    thread: parentChanged && thread !== undefined ? { ...thread, parent } : thread,
    pendingThreadFollows,
  };
};

/**
 * The main list and the open thread's parent as the window gets them, with
 * every mark of the channel on screen shown (see the top of this file).
 * The very same values when there is no mark.
 */
export const withThreadMarksShown = (
  state: MessagesState,
  messages: ReadonlyArray<MessageViewEncoded>,
  parent: MessageViewEncoded | undefined,
): {
  readonly messages: ReadonlyArray<MessageViewEncoded>;
  readonly parent: MessageViewEncoded | undefined;
} => {
  const { channel } = state;
  if (channel === undefined || state.threadMarks.size === 0) {
    return { messages, parent };
  }
  const key = channel.target;
  let shown = messages;
  for (const mark of state.threadMarks.values()) {
    if (isSameChannel(mark.key, key)) {
      shown = withThreadSeen(shown, mark.parentMessageId, mark.sequence, key.accountId);
    }
  }
  return {
    messages: shown,
    parent: parent === undefined ? undefined : shownParent(state, key, parent),
  };
};
