import {
  isDroppedMessage,
  type Message,
  type MessageChanges,
  type MessageViewEncoded,
  NotSignedIn,
  WorkspaceNotFound,
} from "@zeke/shared";
import {
  changesKnownAfterFeed,
  isMainListMessage,
  isPlaced,
  lateMessagePlace,
  type PositionSpan,
} from "../cache/messageRuns.ts";
import type { ChannelKey } from "../channelKey.ts";
import { isSameChannel } from "../channelKey.ts";
import { latestChangeOf, raiseLatestChange } from "./latestKnown.ts";
import { hasDeleteOut, withoutMessagesGone } from "./messageDeletes.ts";
import { hasEditOut } from "./messageEdits.ts";
import { hasReactionOut, withoutFailuresOf } from "./messageReactions.ts";
import { hasLinkPreviewChangeOut, withoutLinkPreviewChangesOf } from "./messageLinkPreviews.ts";
import { type StartedMessagesLoad, startNewestLoad, withSummariesFrom } from "./messageLists.ts";
import { heldMessage, type MessagesState, withSlackReads } from "./messagesState.ts";
import {
  type DroppedMessages,
  mergeByPosition,
  newerMessage,
  toMessageView,
  withChangedMessages,
  withDropped,
  withoutMessages,
} from "./messageViews.ts";
import { type OpenThread, threadWithout } from "./openThread.ts";
import { type ChannelsCallFailure, ServerUnreachable } from "../ServerApi.ts";

/**
 * The catch-up of changes to messages the app holds (edits, deletes and
 * reactions), as pure functions over the
 * messages' state. A live notice can be lost, so whatever one could change
 * is caught up too, without a request per message:
 *
 * - The app hears each channel's latest change (`latestChanges` in
 *   `latestKnown.ts`) from the live `MessagesChanged`, the latest
 *   sequences a workspace answers after every live open and passed check
 *   (`ChannelSequence.latestChange`), every page's `latestChange` (so
 *   opening a channel from the local cache learns it from the page it
 *   loads anyway), and every edit's answer.
 * - While that is past the changes the channel on screen knows
 *   (`changesKnown`, the rule of `messageRuns.ts`), it reads
 *   `messagesChangedAfterPath` from there ({@link startChangeCatchUp}),
 *   one load at a time, page after page while `hasMore`. After a notice
 *   that says it is a reaction alone (`reactionOnly`), not at once but a
 *   random {@link reactionReadDelayMillis} later, timed from the first
 *   such notice: the notices heard meanwhile join that one read, so a
 *   burst of reactions is one read per app per window however long it
 *   lasts, and the apps showing the channel do not all read in the same
 *   instant. The person's own reaction shows at once from its answer; an
 *   edit's or a delete's notice still reads at once (and covers the
 *   reactions before it). Each changed
 *   message the app holds takes the newer copy by `change`; one it does
 *   not hold is added when it lies inside the run (a late insert, such as
 *   a message the Slack history copy wrote: `lateMessagePlace` in
 *   `messageRuns.ts`, the cache's rule too), says older messages exist
 *   when it lies below it, and is left out otherwise; the number moves
 *   all the same ({@link finishChangeCatchUp}). After
 *   {@link maxLateMessagesAdded} late inserts, the newest page replaces
 *   the run instead, so a long copy never piles its history into the
 *   window: the older pages bring it as the person scrolls up. A page
 *   whose rows are all the copy's, below the run, does not count toward
 *   {@link maxChangeCatchUpPages} ({@link pageBelowRun}): a long copy
 *   below the run is read through, never answered with a newest page
 *   that would move a reader who scrolled up. Another
 *   channel is caught up when it
 *   is opened, from what it knows in the cache against what the app heard
 *   since.
 * - A channel not on screen whose cached run is behind the latest change
 *   heard is caught up into the cache alone, so a delete's text leaves the
 *   file there too, and a channel opened offline shows the tombstone:
 *   after a `MessagesChanged` for it, a random
 *   {@link cachedPassDelayMillis} later (every app hearing the channel
 *   hears the notice in the same instant: spread over that window, their
 *   reads never arrive together, and the notices heard meanwhile join the
 *   one pass waiting), and at once after each live open or passed check,
 *   for every channel of the workspace (its `channel-sequences`). One
 *   channel at a time, at most {@link maxCachedChannelsPerPass} a pass,
 *   each from its cached `changes_known` ({@link cachedChannelsBehind}); a
 *   pass that left channels behind starts the next
 *   {@link cachedPassSpacingMillis} later, until none is, but only when it
 *   moved one forward ({@link cachedPassMovedForward}; a pass a failure
 *   ended, or one that moved none, does not: the next notice or live check
 *   starts one), and each pass starts after the last channel the one
 *   before handled; when {@link maxChangeCatchUpPages} pages in a row
 *   each said more follow (but for pages of the Slack history copy's rows
 *   below its run, {@link pageBelowRun}), its cached run is dropped with no
 *   further request, and the next open loads it ({@link cachedChangeStep}). A
 *   workspace's pass is coalesced (`makeCoalesced`): a storm of notices
 *   starts at most one more.
 * - When {@link maxChangeCatchUpPages} pages in a row each said more follow
 *   (`hasMore`: an old cache file, or a long sleep), one newest page
 *   replaces the run instead (`fresh`), as `maxCatchUpPages` does for
 *   messages: older messages then load on scrolling up, as fresh as that
 *   page says. Pages, never the distance in change numbers: a change
 *   number counts every reaction toggled, and a page carries each changed
 *   message once, so five hundred toggles on five messages are one small
 *   page.
 * - Nothing starts while one of the person's edits, deletes or reactions
 *   is out in the channel: its answer moves the number with no request
 *   when nothing else changed between (`changesKnownAfterFeed`), and
 *   `Messages` catches up after it otherwise. So the notice of the
 *   person's own edit, delete or reaction, before or after its answer,
 *   costs nothing.
 * - A deleted message the app drops (`isDroppedMessage`) leaves the main
 *   list, the open thread and the edits and deletes with nothing out, and
 *   is remembered for the channel's stay on screen (`dropped`), so a page
 *   read before the delete never brings it back. The open thread whose
 *   parent is dropped turns `deleted` ({@link withChangedMessagesIn}).
 *
 * What it costs: no request while nothing changed (the numbers come with
 * answers the app asks for anyway); otherwise one request per changed
 * channel on screen, opened, or holding a cached run, per
 * `messageChangesMaxLimit` changed messages.
 */

/**
 * How many pages of changes in a row may each say more follow before the
 * catch-up gives up on the run: the next step replaces it with the newest
 * page on screen, or drops it off screen (see the top). Up to
 * `messageChangesMaxLimit` changed messages each.
 */
export const maxChangeCatchUpPages = 5;

/**
 * How many late inserts (see the top) the run on screen takes before the
 * newest page replaces it: a page's worth.
 */
export const maxLateMessagesAdded = 100;

/** How many channels not on screen one pass catches up at most; the rest wait for the next. */
export const maxCachedChannelsPerPass = 10;

/**
 * The window, in milliseconds, within which the pass a `MessagesChanged`
 * asks for starts, at random (see the top).
 */
export const cachedPassDelayMillis = { min: 1_000, max: 30_000 } as const;

/**
 * The window, in milliseconds, after a reaction's notice (`reactionOnly`)
 * within which the channel on screen reads its changes, at random (see
 * the top).
 */
export const reactionReadDelayMillis = { min: 1_000, max: 2_000 } as const;

/** How long after a pass that left channels behind the next starts (see the top). */
export const cachedPassSpacingMillis = 5_000;

/**
 * The channels of a workspace not on screen whose cached run knows fewer
 * changes than the app heard of, with what each knows (`cached`, from
 * `Cache.changesKnownOfRuns`), at most {@link maxCachedChannelsPerPass},
 * and whether more are behind than that (`more`). They come in the order
 * of their ids, starting after `startAfter` (the last channel the
 * previous pass handled) and going round, so channels that keep changing
 * cannot keep the rest waiting.
 */
export const cachedChannelsBehind = (
  state: MessagesState,
  accountId: string,
  workspaceId: string,
  cached: ReadonlyMap<string, number>,
  startAfter?: string,
): {
  readonly channels: ReadonlyArray<{ readonly key: ChannelKey; readonly known: number }>;
  readonly more: boolean;
} => {
  const onScreen = state.channel?.target;
  const behind: Array<{ readonly key: ChannelKey; readonly known: number }> = [];
  for (const [channelId, known] of cached) {
    const key = { accountId, workspaceId, channelId };
    if (onScreen !== undefined && isSameChannel(onScreen, key)) {
      continue;
    }
    if (latestChangeOf(state, key) > known) {
      behind.push({ key, known });
    }
  }
  behind.sort((a, b) => (a.key.channelId < b.key.channelId ? -1 : 1));
  const first =
    startAfter === undefined
      ? 0
      : Math.max(
          0,
          behind.findIndex(({ key }) => key.channelId > startAfter),
        );
  const ordered = [...behind.slice(first), ...behind.slice(0, first)];
  return {
    channels: ordered.slice(0, maxCachedChannelsPerPass),
    more: ordered.length > maxCachedChannelsPerPass,
  };
};

/**
 * Whether a pass of cached channels moved any forward: a channel it
 * handled (`handled`, with what each knew before) whose cached run now
 * (`after`, read again from `Cache.changesKnownOfRuns`) knows more, or is
 * gone (dropped). A pass that left channels behind starts the next only
 * then: one that moved none (its writes skipped, on a busy, locked or full
 * disk; channels that each keep answering what the app did not expect)
 * would only ask the same again, so the next notice or live check starts
 * one instead. An empty `after` is a read that failed, not every run
 * gone: channels were left behind, so some run is there.
 */
export const cachedPassMovedForward = (
  handled: ReadonlyArray<{ readonly key: ChannelKey; readonly known: number }>,
  after: ReadonlyMap<string, number>,
): boolean =>
  after.size > 0 &&
  handled.some(({ key, known }) => {
    const now = after.get(key.channelId);
    return now === undefined || now > known;
  });

/**
 * What catching up a cached channel not on screen does next, from the
 * changes its run knows, the latest it heard of, and how many pages in a
 * row said more follow (`pagesWithMore`): nothing when it is up to date, a
 * page of changes after `from`, or, after {@link maxChangeCatchUpPages}
 * such pages, dropping its run with no further request.
 */
export const cachedChangeStep = (
  known: number,
  heard: number,
  pagesWithMore: number,
): { readonly kind: "changes"; readonly from: number } | { readonly kind: "drop" } | undefined =>
  heard <= known
    ? undefined
    : pagesWithMore >= maxChangeCatchUpPages
      ? { kind: "drop" }
      : { kind: "changes", from: known };

/**
 * Whether a failed page of changes of a cached channel not on screen ends
 * the whole pass, rather than moving on to the next channel: no
 * connection, a server that asks to come back later, a refused token (the
 * other channels would ask with it too, and `Accounts` checks it again),
 * or the workspace gone. Anything else is the channel's own (an answer the
 * app did not expect, the channel gone), so the pass goes on with the
 * others, and the next pass tries it again.
 */
export const endsCachedPass = (failure: ChannelsCallFailure): boolean =>
  (failure instanceof ServerUnreachable && failure.reason !== "unexpected-answer") ||
  failure instanceof NotSignedIn ||
  failure instanceof WorkspaceNotFound;

/** A catch-up of changes: the changes after `from`, to run with `token`. */
export interface StartedChangeLoad extends StartedMessagesLoad {
  readonly from: number;
}

/**
 * A load that catches the changes up: a page of changes, or the newest
 * page in place of the run when they are too far behind.
 */
export type ChangeCatchUpStep =
  | ({ readonly kind: "changes" } & StartedChangeLoad)
  | ({ readonly kind: "newest" } & StartedMessagesLoad);

/**
 * Starts catching up the changes of the channel on screen, when the
 * latest change heard is past what it knows (see the top): a page of
 * changes, or, once `pagesWithMore` pages in a row said more follow
 * ({@link maxChangeCatchUpPages}), the newest page in place of the run.
 * Nothing while any load of it is out (a newest page may replace the run and what it
 * knows; the caller looks again after it), before it has a run, while one
 * of the person's edits is out there, or without a token it may use.
 */
export const startChangeCatchUp = (
  state: MessagesState,
  pagesWithMore = 0,
): readonly [ChangeCatchUpStep | undefined, MessagesState] => {
  const { channel } = state;
  if (
    channel === undefined ||
    channel.target.token === undefined ||
    state.refusedTokens.has(channel.target.token) ||
    channel.status === "loading" ||
    channel.load !== undefined ||
    channel.catchUp !== undefined ||
    channel.changeLoad !== undefined ||
    channel.run === undefined ||
    channel.changesKnown === undefined ||
    hasEditOut(state.edits, channel.target) ||
    hasDeleteOut(state.deletes, channel.target) ||
    hasReactionOut(state.reactionWishes, channel.target) ||
    hasLinkPreviewChangeOut(state.linkPreviewChanges, channel.target)
  ) {
    return [undefined, state];
  }
  const known = channel.changesKnown;
  const heard = latestChangeOf(state, channel.target);
  const tooManyLate = channel.lateAdded >= maxLateMessagesAdded;
  if (heard <= known && !tooManyLate) {
    return [undefined, state];
  }
  if (pagesWithMore >= maxChangeCatchUpPages || tooManyLate) {
    const [load, next] = startNewestLoad(state);
    return [load === undefined ? undefined : { kind: "newest", ...load, fresh: true }, next];
  }
  const load = state.lastLoad + 1;
  const { accountId, workspaceId, channelId, token } = channel.target;
  return [
    { kind: "changes", accountId, workspaceId, channelId, token, load, from: known },
    { ...state, lastLoad: load, channel: { ...channel, changeLoad: load } },
  ];
};

/**
 * Whether every row of a page of changes of `channelId` is one the Slack
 * history copy wrote (`copiedFromSlack`) below `run`, by position: rows under
 * what the window holds, which only say older messages exist
 * (`lateMessagePlace`). Such a page does not count toward
 * {@link maxChangeCatchUpPages}, so a long copy below the run never makes the
 * newest page replace it under a reader who scrolled up. Any other row counts
 * as before (edits of old messages after a long sleep are still cut short by
 * a newest page). An empty page, or one with a row of another channel only,
 * is not below.
 */
export const pageBelowRun = (
  run: PositionSpan | undefined,
  channelId: string,
  messages: ReadonlyArray<Message>,
): boolean => {
  const ofChannel = messages.filter((message) => message.channelId === channelId);
  return (
    run !== undefined &&
    ofChannel.length > 0 &&
    ofChannel.every(
      (message) =>
        message.copiedFromSlack === true && isPlaced(message) && message.position < run.first,
    )
  );
};

/**
 * The changes after `from` up to `reached` that an answer holds, if it
 * holds them all: `reached` is the last message's `change` while more
 * follow, else the channel's `latestChange`.
 */
export const reachedBy = (answer: MessageChanges) =>
  answer.hasMore ? (answer.messages.at(-1)?.change ?? answer.latestChange) : answer.latestChange;

/**
 * Messages of `key` read again after a change (the answer to an edit or a
 * delete, a page of changes): each the state holds, in the main list or
 * the open thread, takes the newer copy by `change` (`newerMessage`), and a
 * reply whose parent is among them shows the parent's newer text (none,
 * for a deleted parent). A dropped one (`isDroppedMessage`) leaves the
 * lists, is remembered in `dropped`, and ends the edits and deletes of it
 * with nothing out; the open thread whose parent it is turns `deleted`.
 * The thread summaries they carry move forward too (`withSummariesFrom`):
 * an edit that names someone in a reply makes them follow its thread,
 * which the reply's copy of its parent's summary says. With `covered`, the
 * answer holds every change after `from` up to `reached`, and what the run
 * knows moves by `changesKnownAfterFeed`. The latest change heard is
 * raised to `reached`. Nothing but that while `key` is not the channel on
 * screen.
 */
export const withChangedMessagesIn = (
  state: MessagesState,
  key: ChannelKey,
  messages: ReadonlyArray<Message>,
  covered: { readonly from: number; readonly reached: number } | undefined,
): MessagesState => {
  const heard = raiseLatestChange(state, key, covered?.reached);
  const { channel } = heard;
  if (channel === undefined || !isSameChannel(channel.target, key)) {
    return heard;
  }
  const ofChannel = messages.filter((message) => message.channelId === key.channelId);
  return withSummariesFrom(withChangedCopies(heard, key, ofChannel, covered), key, ofChannel);
};

/** {@link withChangedMessagesIn}'s copies and what the run knows, for the channel on screen. */
const withChangedCopies = (
  heard: MessagesState,
  key: ChannelKey,
  messages: ReadonlyArray<Message>,
  covered: { readonly from: number; readonly reached: number } | undefined,
): MessagesState => {
  const { channel, thread } = heard;
  if (channel === undefined) {
    return heard;
  }
  const droppedNow = messages.filter(isDroppedMessage);
  const droppedIds = new Set(droppedNow.map((message) => message.id));
  const dropped = withDropped(channel.dropped, droppedNow);
  const changed = new Map(
    messages
      .filter((message) => !droppedIds.has(message.id))
      .map((message) => [message.id, toMessageView(message, key.accountId)] as const),
  );
  const late = lateCopies(heard, key.accountId, messages, droppedIds);
  const listed = withoutMessages(
    mergeByPosition(
      withChangedMessages(channel.messages, changed, key.accountId, dropped),
      late.listed,
      key.accountId,
      dropped,
    ),
    droppedIds,
  );
  const changesKnown =
    covered === undefined || channel.changesKnown === undefined
      ? channel.changesKnown
      : changesKnownAfterFeed(channel.changesKnown, covered.from, covered.reached);
  const copiedThread =
    thread === undefined ? undefined : threadWithCopies(thread, changed, key.accountId, dropped);
  const nextThread = threadWithout(
    copiedThread === undefined || late.replies.length === 0
      ? copiedThread
      : {
          ...copiedThread,
          replies: mergeByPosition(copiedThread.replies, late.replies, key.accountId, dropped),
        },
    droppedIds,
  );
  const hasOlder = channel.hasOlder || late.older;
  const lateAdded = channel.lateAdded + late.listed.length;
  const gone = withoutMessagesGone(heard, key, droppedIds);
  const reactionFailures = withoutFailuresOf(heard.reactionFailures, key, droppedIds);
  const linkPreviewChanges = withoutLinkPreviewChangesOf(heard.linkPreviewChanges, key, droppedIds);
  const slackLines = withSlackReads(channel, messages);
  const slackChanged =
    slackLines.slackNotDeleted !== channel.slackNotDeleted ||
    slackLines.slackRetries !== channel.slackRetries ||
    slackLines.slackSent !== channel.slackSent;
  if (
    !slackChanged &&
    listed === channel.messages &&
    changesKnown === channel.changesKnown &&
    dropped === channel.dropped &&
    nextThread === thread &&
    gone.edits === heard.edits &&
    gone.deletes === heard.deletes &&
    reactionFailures === heard.reactionFailures &&
    linkPreviewChanges === heard.linkPreviewChanges &&
    hasOlder === channel.hasOlder
  ) {
    return heard;
  }
  return {
    ...heard,
    edits: gone.edits,
    deletes: gone.deletes,
    reactionFailures,
    linkPreviewChanges,
    channel: {
      ...channel,
      messages: listed,
      changesKnown,
      dropped,
      hasOlder,
      lateAdded,
      slackNotDeleted: slackLines.slackNotDeleted,
      slackRetries: slackLines.slackRetries,
      slackSent: slackLines.slackSent,
    },
    thread: nextThread,
  };
};

/**
 * The late inserts among `messages` (see the top): those the run on
 * screen does not hold and takes (`lateMessagePlace`), for the main list
 * and the open thread, each as the window gets it, and whether one says
 * older messages exist below the run.
 */
const lateCopies = (
  state: MessagesState,
  accountId: string,
  messages: ReadonlyArray<Message>,
  droppedIds: ReadonlySet<string>,
) => {
  const { channel, thread } = state;
  const listed: Array<MessageViewEncoded> = [];
  const replies: Array<MessageViewEncoded> = [];
  let older = false;
  if (channel === undefined) {
    return { listed, replies, older };
  }
  const held = new Set(channel.messages.map((message) => message.id));
  const heldReplies = new Set(thread?.replies.map((message) => message.id) ?? []);
  for (const message of messages
    .filter((entry) => !droppedIds.has(entry.id))
    .toSorted((left, right) => (left.position ?? 0) - (right.position ?? 0))) {
    const ofOpenThread =
      thread !== undefined && message.reply?.parentMessageId === thread.parentMessageId;
    const threadKnownFrom = ofOpenThread ? thread.knownFrom : undefined;
    const place = lateMessagePlace(channel.run, message, threadKnownFrom);
    if (place === "older") {
      older = true;
    }
    if (place !== "add") {
      continue;
    }
    const view = toMessageView(message, accountId);
    if (isMainListMessage(message) && !held.has(message.id)) {
      listed.push(view);
    }
    if (
      ofOpenThread &&
      threadKnownFrom !== undefined &&
      isPlaced(message) &&
      message.position >= threadKnownFrom &&
      !heldReplies.has(message.id)
    ) {
      replies.push(view);
    }
  }
  return { listed, replies, older };
};

/**
 * The open thread with the newer copies `changed` holds (by id), its
 * parent's and its replies', each by `newerMessage`; the very same thread
 * when none is newer.
 */
const threadWithCopies = (
  thread: OpenThread,
  changed: ReadonlyMap<string, MessageViewEncoded>,
  accountId: string,
  dropped: DroppedMessages,
): OpenThread => {
  const parentCopy = thread.parent === undefined ? undefined : changed.get(thread.parent.id);
  const parent =
    thread.parent === undefined || parentCopy === undefined
      ? thread.parent
      : newerMessage(thread.parent, parentCopy, accountId, dropped);
  const replies = withChangedMessages(thread.replies, changed, accountId, dropped);
  return parent === thread.parent && replies === thread.replies
    ? thread
    : { ...thread, parent, replies };
};

/**
 * The server answered that message `messageId` of `key` is gone (404 to
 * the person's own delete: deleted meanwhile, maybe on another computer)
 * before the app read how. A message with no thread, or a reply, leaves
 * the views now, as its deleted copy would make it (see
 * {@link withChangedMessagesIn}); one with replies stays until that copy
 * says how it shows. Either way the channel has a change the app has not
 * read, past what the run knows: the latest change heard is raised past
 * it, so the catch-up of changes reads it (and the cache takes it then).
 */
export const withMessageGone = (
  state: MessagesState,
  key: ChannelKey,
  messageId: string,
): MessagesState => {
  const { channel, thread } = state;
  if (channel === undefined || !isSameChannel(channel.target, key)) {
    return state;
  }
  const heard = raiseLatestChange(state, key, (channel.changesKnown ?? 0) + 1);
  const held = heldMessage(state, messageId);
  if (held === undefined || (held.thread !== null && held.reply === null)) {
    return heard;
  }
  const ids = new Set([messageId]);
  const gone = withoutMessagesGone(heard, key, ids);
  return {
    ...heard,
    edits: gone.edits,
    deletes: gone.deletes,
    reactionFailures: withoutFailuresOf(heard.reactionFailures, key, ids),
    linkPreviewChanges: withoutLinkPreviewChangesOf(heard.linkPreviewChanges, key, ids),
    channel: {
      ...channel,
      messages: withoutMessages(channel.messages, ids),
      dropped: withDropped(channel.dropped, [held]),
    },
    thread: threadWithout(thread, ids),
  };
};

/** What a catch-up of changes found. */
export type ChangeLoadOutcome =
  { readonly kind: "loaded"; readonly answer: MessageChanges } | { readonly kind: "failed" };

/**
 * Records the answer of the catch-up of changes `load`, while it is still
 * the latest: its messages enter by {@link withChangedMessagesIn}, which
 * moves what is known. A failure only ends the load: the messages stay as
 * they are, and the next notice, refresh or reconnect asks again.
 */
export const finishChangeCatchUp = (
  state: MessagesState,
  load: Pick<StartedChangeLoad, "load" | "from"> & ChannelKey,
  outcome: ChangeLoadOutcome,
): MessagesState => {
  const { channel } = state;
  if (channel === undefined || channel.changeLoad !== load.load) {
    return state;
  }
  const ended = { ...state, channel: { ...channel, changeLoad: undefined } };
  if (outcome.kind === "failed") {
    return ended;
  }
  const { answer } = outcome;
  return raiseLatestChange(
    withChangedMessagesIn(ended, load, answer.messages, {
      from: load.from,
      reached: reachedBy(answer),
    }),
    load,
    answer.latestChange,
  );
};
