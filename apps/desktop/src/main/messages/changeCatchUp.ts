import { type Message, type MessageChanges, messageChangesMaxLimit } from "@zeke/shared";
import { changesKnownAfterFeed } from "../cache/messageRuns.ts";
import type { ChannelKey } from "../channelKey.ts";
import { isSameChannel } from "../channelKey.ts";
import { latestChangeOf, raiseLatestChange } from "./latestKnown.ts";
import { hasEditOut } from "./messageEdits.ts";
import { type StartedMessagesLoad, startNewestLoad, withSummariesFrom } from "./messageLists.ts";
import type { MessagesState } from "./messagesState.ts";
import { newerMessage, toMessageView, withChangedMessages } from "./messageViews.ts";

/**
 * The catch-up of changes to messages the app holds (edits today; delete
 * and reactions will use the same numbers), as pure functions over the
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
 *   one load at a time, page after page while `hasMore`. Each changed
 *   message the app holds takes the newer copy by `change`; one it does
 *   not hold is left out, but the number moves all the same
 *   ({@link finishChangeCatchUp}). Another channel is caught up when it
 *   is opened, from what it knows in the cache against what the app heard
 *   since: nothing is fetched for a channel not on screen.
 * - More than {@link maxChangeCatchUpDistance} behind (an old cache file,
 *   or a long sleep), one newest page replaces the run instead (`fresh`),
 *   as `maxCatchUpDistance` does for messages: older messages then load on
 *   scrolling up, as fresh as that page says.
 * - Nothing starts while one of the person's edits is out in the channel:
 *   its answer moves the number with no request when nothing else changed
 *   between (`changesKnownAfterFeed`), and `Messages` catches up after it
 *   otherwise. So the notice of the person's own edit, before or after its
 *   answer, costs nothing.
 *
 * What it costs: no request while nothing changed (the numbers come with
 * answers the app asks for anyway); otherwise one request per channel on
 * screen or opened that changed, per {@link messageChangesMaxLimit}
 * changes.
 */

/**
 * How far behind (in changes) a channel's changes are caught up page by
 * page; past this one newest page replaces the run (see the top).
 */
export const maxChangeCatchUpDistance = messageChangesMaxLimit * 5;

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
 * latest change heard is past what it knows (see the top). Nothing while
 * any load of it is out (a newest page may replace the run and what it
 * knows; the caller looks again after it), before it has a run, while one
 * of the person's edits is out there, or without a token it may use.
 */
export const startChangeCatchUp = (
  state: MessagesState,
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
    hasEditOut(state.edits, channel.target)
  ) {
    return [undefined, state];
  }
  const known = channel.changesKnown;
  const heard = latestChangeOf(state, channel.target);
  if (heard <= known) {
    return [undefined, state];
  }
  if (heard - known > maxChangeCatchUpDistance) {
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
 * The changes after `from` up to `reached` that an answer holds, if it
 * holds them all: `reached` is the last message's `change` while more
 * follow, else the channel's `latestChange`.
 */
export const reachedBy = (answer: MessageChanges) =>
  answer.hasMore ? (answer.messages.at(-1)?.change ?? answer.latestChange) : answer.latestChange;

/**
 * Messages of `key` read again after a change (the answer to an edit, a
 * page of changes): each the state holds, in the main list or the open
 * thread, takes the newer copy by `change` (`newerMessage`), and a reply
 * whose parent is among them shows the parent's newer text. The thread
 * summaries they carry move forward too (`withSummariesFrom`): an edit
 * that names someone in a reply makes them follow its thread, which the
 * reply's copy of its parent's summary says. With
 * `covered`, the answer holds every change after `from` up to `reached`,
 * and what the run knows moves by `changesKnownAfterFeed`. The latest
 * change heard is raised to `reached`. Nothing but that while `key` is not
 * the channel on screen.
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
  const changed = new Map(
    messages.map((message) => [message.id, toMessageView(message, key.accountId)] as const),
  );
  const listed = withChangedMessages(channel.messages, changed, key.accountId);
  const changesKnown =
    covered === undefined || channel.changesKnown === undefined
      ? channel.changesKnown
      : changesKnownAfterFeed(channel.changesKnown, covered.from, covered.reached);
  const parentCopy = thread?.parent === undefined ? undefined : changed.get(thread.parent.id);
  const parent =
    thread?.parent === undefined || parentCopy === undefined
      ? thread?.parent
      : newerMessage(thread.parent, parentCopy, key.accountId);
  const replies =
    thread === undefined ? undefined : withChangedMessages(thread.replies, changed, key.accountId);
  const threadChanged =
    thread !== undefined && (parent !== thread.parent || replies !== thread.replies);
  if (listed === channel.messages && changesKnown === channel.changesKnown && !threadChanged) {
    return heard;
  }
  return {
    ...heard,
    channel: { ...channel, messages: listed, changesKnown },
    thread:
      threadChanged && thread !== undefined && replies !== undefined
        ? { ...thread, parent, replies }
        : thread,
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
