import type {
  MessageViewEncoded,
  OlderMessagesStatus,
  OpenThreadView,
  ThreadStatus,
  UnsentMessageView,
} from "@zeke/shared";
import {
  asPosition,
  knowledgeAfterThreadPage,
  type MessageStretch,
  type PlacedMessage,
  type Position,
  type PositionSpan,
  positionOf,
  repliesInSpan,
  type RunChange,
  type ThreadStretch,
} from "../cache/messageRuns.ts";
import {
  type DroppedMessages,
  mergeByPosition,
  newerMessage,
  type ThreadSummaries,
  toMessageView,
  withNewerSummary,
  withoutMessages,
} from "./messageViews.ts";

/**
 * The thread open beside the main list, and what the messages that enter
 * the state do to it. Plain values and pure functions: `messageLists.ts`
 * keeps it in the state of the channel on screen and calls
 * {@link threadAfterStretch} from `addMessages`, the one door of every
 * message from the server, so a feed page feeds the main list and the
 * thread in one step; a page of the thread itself enters through
 * {@link threadAfterPage}. The loads and their numbers are in
 * `threadLists.ts`.
 *
 * What the app knows of the thread is `[knownFrom, run.last]`, by
 * position, by the rule of `messageRuns.ts`: `replies` are exactly the
 * thread's replies in that span, so they have no gap, and a run replaced
 * takes the knowledge with it (the thread then asks for its newest page
 * again: `stale`). The server pages a thread by sequence: an older page
 * asks for the replies before the first one held (`ThreadCursor`).
 */

export interface OpenThread {
  /** The parent, as the window named it. */
  readonly parentMessageId: string;
  /** The parent's sequence, once known: from the parent, or from any of its replies. */
  readonly parentSequence: number | undefined;
  /**
   * The parent's position, once known: from the parent, or from a reply
   * read by position. Until then older replies may exist.
   */
  readonly parentPosition: Position | undefined;
  /** The parent as the window gets it, once known. */
  readonly parent: MessageViewEncoded | undefined;
  /** The replies of `[knownFrom, run.last]`, oldest first. */
  readonly replies: ReadonlyArray<MessageViewEncoded>;
  /** See the top of this file: a position; `undefined` while nothing is known. */
  readonly knownFrom: Position | undefined;
  readonly status: ThreadStatus;
  readonly olderStatus: OlderMessagesStatus;
  /** The number of the newest page's load still out, if any. */
  readonly load: number | undefined;
  /** The number of the older page's load still out, if any. */
  readonly olderLoad: number | undefined;
  /**
   * The newest page is to be asked again: the run was replaced, a page
   * could not join what is known (`knowledgeAfterThreadPage`), or the
   * newest page's load failed.
   */
  readonly stale: boolean;
  /**
   * Where the window's "NEW" line goes (`OpenThreadView.newAfterSequence`):
   * decided once, when the thread first loads (`threadSeen.ts`), before
   * marking it seen moves the seen position on; `undefined` until then.
   */
  readonly newAfterSequence: number | null | undefined;
  /**
   * The person's follow or unfollow of a thread whose parent has no
   * summary yet (no reply): nothing else holds it. `undefined` when they
   * did neither since it opened.
   */
  readonly followChosen: boolean | undefined;
}

/**
 * The thread of `parentMessageId`, newly opened, with what the main list
 * on screen shows of it: the parent, or a reply's mark, which names the
 * parent's sequence (not its position: the window's mark has none).
 */
export const newThread = (
  parentMessageId: string,
  mainList: ReadonlyArray<MessageViewEncoded>,
  status: ThreadStatus,
  followChosen?: boolean,
): OpenThread => {
  const parent = mainList.find((message) => message.id === parentMessageId);
  const mark = mainList.find((message) => message.reply?.parentMessageId === parentMessageId);
  return {
    parentMessageId,
    parentSequence: parent?.sequence ?? mark?.reply?.parentSequence,
    parentPosition: parent === undefined ? undefined : asPosition(parent.position),
    parent,
    replies: [],
    knownFrom: undefined,
    status,
    olderStatus: "idle",
    load: undefined,
    olderLoad: undefined,
    stale: false,
    newAfterSequence: undefined,
    followChosen,
  };
};

/**
 * Whether the person follows the open thread: its summary's word, else
 * their choice since it opened, else whether they wrote its parent (the
 * server's own rule for a thread with no row).
 */
export const openThreadFollowing = (thread: OpenThread): boolean =>
  thread.parent?.thread?.following ?? thread.followChosen ?? thread.parent?.isOwn ?? false;

/** Whether older replies exist before the first one known: only the parent can say there are none. */
export const threadHasOlder = (thread: OpenThread) =>
  thread.knownFrom !== undefined &&
  (thread.parentPosition === undefined || thread.knownFrom > thread.parentPosition + 1);

/** `messages`' replies in `thread` within `span`, by position, as the window gets them. */
const repliesIn = (
  thread: OpenThread,
  messages: ReadonlyArray<PlacedMessage>,
  span: PositionSpan,
  accountId: string,
) =>
  repliesInSpan(messages, thread.parentMessageId, span).map((message) =>
    toMessageView(message, accountId),
  );

/** `thread` knowing nothing of its replies any more: its run was replaced. */
const forgotten = (thread: OpenThread): OpenThread => ({
  ...thread,
  replies: [],
  knownFrom: undefined,
  olderLoad: undefined,
  olderStatus: "idle",
  stale: true,
});

/**
 * `thread` once its parent was deleted with no reply left (dropped): the
 * thread is gone, so it shows `deleted`, with no parent and no reply, and
 * no load of it counts any more (its numbers are forgotten, and nothing
 * starts one again: `stale` is false, and `threads.retry` skips it). It
 * stays open until the person closes it, so the window can say why it
 * emptied.
 */
export const withParentDeleted = (thread: OpenThread): OpenThread =>
  thread.status === "deleted"
    ? thread
    : {
        ...thread,
        parent: undefined,
        replies: [],
        knownFrom: undefined,
        status: "deleted",
        olderStatus: "idle",
        load: undefined,
        olderLoad: undefined,
        stale: false,
      };

/** `thread` without the replies `ids` names (deleted); the very same thread when it holds none. */
const withoutReplies = (thread: OpenThread, ids: ReadonlySet<string>): OpenThread => {
  const replies = withoutMessages(thread.replies, ids);
  return replies === thread.replies ? thread : { ...thread, replies };
};

/**
 * `thread` without the messages `ids` names (dropped): `deleted` when its
 * parent is one ({@link withParentDeleted}), else without those replies;
 * the very same thread when it holds none.
 */
export const threadWithout = (
  thread: OpenThread | undefined,
  ids: ReadonlySet<string>,
): OpenThread | undefined =>
  thread === undefined || ids.size === 0
    ? thread
    : ids.has(thread.parentMessageId)
      ? withParentDeleted(thread)
      : withoutReplies(thread, ids);

/**
 * What a stretch that entered the main list (see `addMessages`) does to
 * the open thread: its parent takes the newest summary any message told
 * of (and the parent itself, if the thread lacked it); a run replaced
 * forgets the replies; a stretch that holds replies and joined the run
 * extends what is known by `knowledgeAfterThreadPage`, as a page of the
 * thread would, and adds this thread's replies in it. It does so with or
 * without such a reply: it proves the thread got none elsewhere in its
 * span, so a page of the thread read before it still joins (otherwise,
 * in a busy channel, every page would come late and be asked again). A
 * stretch read without replies adds none: its replies sent "also" to the
 * channel are already known, or outside what is known. The very same
 * thread when nothing changed.
 */
export const threadAfterStretch = (
  thread: OpenThread | undefined,
  entered: {
    readonly stretch: MessageStretch;
    /** The stretch's messages of the channel, inside its span (`messagesInSpan`). */
    readonly messages: ReadonlyArray<PlacedMessage>;
    readonly change: RunChange;
    /** The run after the stretch joined it. */
    readonly run: PositionSpan | undefined;
    readonly summaries: ThreadSummaries;
    /** The messages the channel knows were deleted (`ChannelMessages.dropped`). */
    readonly dropped: DroppedMessages;
  },
  accountId: string,
): OpenThread | undefined => {
  if (thread === undefined || thread.status === "deleted") {
    return thread;
  }
  const { stretch, messages, change, run, summaries, dropped } = entered;
  const arrived = messages.find((message) => message.id === thread.parentMessageId);
  const arrivedView = arrived === undefined ? undefined : toMessageView(arrived, accountId);
  // The parent the thread holds, unless the one that arrived was edited since.
  const known =
    thread.parent === undefined || arrivedView === undefined
      ? (thread.parent ?? arrivedView)
      : newerMessage(thread.parent, arrivedView, accountId, dropped);
  const parent = known === undefined ? undefined : withNewerSummary(known, summaries, accountId);
  const replyMark = messages.find(
    (message) => message.reply?.parentMessageId === thread.parentMessageId,
  )?.reply;
  const parentSequence = thread.parentSequence ?? parent?.sequence ?? replyMark?.parentSequence;
  const markPosition = replyMark?.parentPosition;
  const parentPosition =
    thread.parentPosition ??
    (arrived === undefined ? undefined : positionOf(arrived)) ??
    (markPosition === undefined ? undefined : asPosition(markPosition));
  // A thread the server answered not found whose parent a stretch now
  // brings (it was written, or became visible, since) loads again
  // (`stale`): `threads.retry` never asks for one.
  const reappeared =
    thread.status === "not-found" && thread.parent === undefined && arrived !== undefined;
  const updated =
    parent === thread.parent &&
    parentSequence === thread.parentSequence &&
    parentPosition === thread.parentPosition
      ? thread
      : {
          ...thread,
          parent,
          parentSequence,
          parentPosition,
          ...(reappeared ? { stale: true } : {}),
        };
  if (change === "replace") {
    return forgotten(updated);
  }
  if (change !== "merge" || stretch.kind === "page" || run === undefined) {
    return updated;
  }
  const knownFrom = knowledgeAfterThreadPage(updated.knownFrom, run.last, stretch.span);
  if (knownFrom === undefined) {
    return updated;
  }
  const replies = repliesIn(updated, messages, { first: knownFrom, last: run.last }, accountId);
  if (knownFrom === updated.knownFrom && replies.length === 0) {
    return updated;
  }
  return {
    ...updated,
    knownFrom,
    replies: mergeByPosition(updated.replies, replies, accountId, dropped),
  };
};

/**
 * The one door of a page of the thread: the parent as it came (with the
 * newer of the two summaries), and the replies by `knowledgeAfterThreadPage`
 * against the channel's run, those past the run's end left out (the feed
 * brings them). A page that cannot join what is known, or that comes
 * while the channel has no run to measure it by, adds no reply and
 * leaves the thread `stale`, to be asked again. A parent alone (`claim`
 * undefined) changes only the parent.
 */
export const threadAfterPage = (
  thread: OpenThread,
  run: PositionSpan | undefined,
  page: ThreadStretch,
  /** The summaries the page tells of (`summariesIn`), its parent's own among them. */
  summaries: ThreadSummaries,
  accountId: string,
  /** The messages the channel knows were deleted (`ChannelMessages.dropped`). */
  dropped: DroppedMessages,
): OpenThread => {
  const pageParent = toMessageView(page.parent, accountId);
  const parent = withNewerSummary(
    thread.parent === undefined
      ? pageParent
      : newerMessage(thread.parent, pageParent, accountId, dropped),
    summaries,
    accountId,
  );
  const withParent = {
    ...thread,
    parent,
    parentSequence: page.parent.sequence,
    parentPosition: positionOf(page.parent),
  };
  if (page.claim === undefined) {
    return withParent;
  }
  const knownFrom =
    run === undefined
      ? undefined
      : knowledgeAfterThreadPage(thread.knownFrom, run.last, page.claim);
  if (run === undefined || knownFrom === undefined) {
    return { ...withParent, stale: true };
  }
  return {
    ...withParent,
    knownFrom,
    replies: mergeByPosition(
      thread.replies,
      repliesIn(withParent, page.replies, { first: knownFrom, last: run.last }, accountId),
      accountId,
      dropped,
    ),
  };
};

/**
 * The open thread as the window sees it, with the rows of its unsent
 * replies (`unsent`, already chosen for this thread).
 */
export const threadForView = (
  thread: OpenThread,
  unsent: ReadonlyArray<UnsentMessageView>,
): typeof OpenThreadView.Encoded => ({
  parentMessageId: thread.parentMessageId,
  parent: thread.parent ?? null,
  replies: thread.replies,
  status: thread.status,
  hasOlder: threadHasOlder(thread),
  olderStatus: thread.olderStatus,
  unsent,
  newAfterSequence: thread.newAfterSequence ?? null,
  following: openThreadFollowing(thread),
});
