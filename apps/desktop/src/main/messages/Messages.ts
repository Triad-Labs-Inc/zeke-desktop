import {
  canDeleteMessage,
  ChannelNotFound,
  deleteAsOf,
  type ChannelSequences,
  isDroppedMessage,
  type Message,
  messageChangesMaxLimit,
  messagePageSize,
  type MessageFile,
  type MessageSendOutcome,
  type MessagesViewEncoded,
  type MessageViewEncoded,
  NotSignedIn,
  type SendReplyRequest,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import type { LinkPreviewPicturePlace } from "@zeke/shared/linkPreviewPictures";
import { mayChangeLinkPreviews } from "@zeke/shared/linkPreviewRules";
import { safeLinkUrl } from "@zeke/shared/messageLinks";
import { savesEmptyText } from "@zeke/shared/messageText";
import { slackFileLinkOf } from "@zeke/shared/slackFiles";
import {
  Clock,
  Context,
  Deferred,
  Effect,
  Fiber,
  FiberMap,
  Layer,
  Option,
  Random,
  Ref,
  Result,
  Semaphore,
} from "effect";
import { Accounts, type SignedInSession, SystemBrowser } from "../accounts/Accounts.ts";
import {
  describeFailure,
  isCurrentSession as isCurrent,
  sessionNotices,
} from "../accounts/accountSessions.ts";
import { Cache } from "../cache/Cache.ts";
import { refusalSentence } from "../serverRefusals.ts";
import {
  asPosition,
  beforePageStretch,
  feedPageStretch,
  isPlaced,
  newestPageStretch,
  type PlacedMessage,
  type Position,
  sentStretch,
} from "../cache/messageRuns.ts";
import type { UnsentMessage, UnsentReply } from "../cache/unsentMessages.ts";
import { type ChannelKey, channelKeyText, isSameChannel } from "../channelKey.ts";
import type { ChannelOnScreen } from "../channels/channelLists.ts";
import { Channels } from "../channels/Channels.ts";
import { makeCoalesced } from "../coalesced.ts";
import { type EditMessageFailure, ServerApi, type SetReactionFailure } from "../ServerApi.ts";
import { Unread } from "../unread/Unread.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import { makeLoadFailures } from "./loadFailures.ts";
import {
  cachedChangeStep,
  cachedChannelsBehind,
  cachedPassDelayMillis,
  reactionReadDelayMillis,
  cachedPassMovedForward,
  cachedPassSpacingMillis,
  type ChangeCatchUpStep,
  endsCachedPass,
  finishChangeCatchUp,
  pageBelowRun,
  reachedBy,
  type StartedChangeLoad,
  startChangeCatchUp,
  withChangedMessagesIn,
  withMessageGone,
} from "./changeCatchUp.ts";
import {
  forgetChannel,
  forgetWorkspace,
  keepLatestKnownOf,
  latestChangeOf,
  raiseLatestChange,
  raiseLatestKnown,
  settleLatestKnownOfWorkspace,
} from "./latestKnown.ts";
import {
  cancelDelete,
  type DeleteOutcome,
  type DeleteRequest,
  type DeleteStep,
  finishDelete,
  isDeleteAsked,
  keepDeletesOf,
  retryDelete,
  startDelete,
  startWaitingDelete,
} from "./messageDeletes.ts";
import {
  classifyReactionFailure,
  dismissReactionFailure as dismissFailure,
  finishReaction,
  keepReactionsOf,
  type ReactionOutcome,
  type ReactionRequest,
  type ReactionState,
  retryReaction as retryPress,
  startReaction,
} from "./messageReactions.ts";
import {
  classifyLinkPreviewFailure,
  dismissLinkPreviewFailure as dismissPreviewFailure,
  finishLinkPreviewChange,
  keepLinkPreviewChangesOf,
  type LinkPreviewChanges,
  type LinkPreviewOutcome,
  type LinkPreviewRequest,
  retryLinkPreviewChange as retryPreviewChange,
  startLinkPreviewChange,
} from "./messageLinkPreviews.ts";
import { followLinkPreviewSwitches, type LinkPreviewSwitches } from "./linkPreviewSwitches.ts";
import {
  dueRetentionChecks,
  type RetentionChecks,
  retentionCandidates,
} from "./retentionChecks.ts";
import {
  cancelEdit,
  classifyEditFailure,
  classifyMessageChangeFailure,
  editKeyOf,
  type EditOutcome,
  type EditRequest,
  finishEdit,
  keepEditsOf,
  retryEdit,
  startEdit,
} from "./messageEdits.ts";
import {
  type CatchUpStep,
  catchUpPageSize,
  confirmUpToDate,
  finishCatchUp,
  finishNewestLoad,
  finishOlderLoad,
  finishSavedSend,
  followChannel,
  knownThrough,
  messagesForView,
  type NewestPosts,
  newestLoadedIn,
  newestPostsIn,
  revealHandled,
  revealMessage,
  savedSendShown,
  type StartedCatchUp,
  type StartedMessagesLoad,
  startCatchUp,
  startCheckForNewer,
  startOlderLoad,
  withSummariesFrom,
  withoutUnreachableReveal,
  startNewestLoad,
} from "./messageLists.ts";
import {
  confirmToken,
  droppedSequencesOf,
  heldMessage,
  type HeldFile,
  heldFileIn,
  type HeldSlackFile,
  heldSlackFileIn,
  heldOpenInSlackIn,
  heldSlackFileLinkIn,
  heldSlackAuthorIn,
  heldLinkPreviewIn,
  isOnScreen,
  markOffline,
  markSending,
  type MessagesState,
  noMessages,
  refuseToken,
  slackPermalinkOf,
} from "./messagesState.ts";
import {
  canDeleteUnsent,
  canTryAgainUnsent,
  channelsWaiting,
  channelsWaitingIn,
  classifySendFailure,
  goneNotice,
  goneRowsOf,
  maxUnexpectedAnswers,
  nextToSend,
  notGoneCountIn,
  notSentListingOf,
  probeChannel,
  queueFull,
  sendQueueStatusOf,
  sendRetryPause,
  succeededRecently,
  unexpectedAnswerCounts,
  unsentCountsOf,
  unsentRowsFor,
} from "./sendQueue.ts";
import { makeSendPauses } from "./sendPauses.ts";
import {
  followRefusals,
  noTokenDoubts,
  refusedOnSend,
  type TokenDoubts,
  tokenWorked,
} from "../tokenDoubts.ts";
import { isThreadOpen, type OpenThreadPlace, parentExcerptOf } from "./threadLists.ts";
import { makeThreadLoads } from "./threadLoads.ts";
import {
  settleThreadSeen,
  type ThreadMark,
  threadMarkKey,
  withThreadMarkAnswered,
  withThreadMarkFailed,
  withThreadSeenOnScreen,
  withWatchedChanged,
} from "./threadSeen.ts";

/**
 * The messages of the channel on screen, as the window may know them. It
 * follows the channel on screen (`Channels.follow`; see `messageLists.ts`
 * for which token is used and which answers count), sends what the person
 * writes through the send queue the local cache keeps (see `sendQueue.ts` for
 * the rules), and opens the links in messages.
 *
 * The local cache sits behind `messageLists.ts`: a channel opens with the
 * newest page the cache holds, older pages come from the cache before the
 * server, and every message the server answers (pages, catch-ups, the
 * answer to a send) is saved to the cache as it arrives, where the same
 * rule of runs (`messageRuns.ts`) applies.
 *
 * Newer messages are looked for when the channel on screen changes, right
 * after a send, and when the window asks (`refresh`, which it does when it
 * gets focus). Between those, `Live` reports what the live connection says
 * about each channel (`channelAdvanced`), and after every reconnect each
 * workspace's latest sequences in one request (`catchUpWorkspace`); the
 * messages the channel on screen lacks are fetched with the `after` route
 * (see `messageLists.ts`), and the other channels are caught up when they
 * are opened. No timer looks for newer messages; the one timer here tries
 * sending again after a failure (`scheduleRetry`).
 *
 * The open thread is marked seen while the person looks at its channel,
 * by the facts `Unread` keeps (`Unread.watched`, followed with
 * `Unread.followWatched`); the rules are in `threadSeen.ts`. A mark shows
 * at once, posts one at a time per thread (`makeCoalesced`), and a failed
 * one is undone and waits for the next trigger, with no notice.
 *
 * When the server answers that the person is not in the workspace or the
 * channel, `Channels` takes it away and its notice says so
 * (`Channels.workspaceGone`, `Channels.channelGone`), as for its own calls;
 * they take it out of the cache too.
 *
 * A message's text is never logged, here, in `ServerApi` or in the cache:
 * every log line is a fixed sentence, with at most a failure's name.
 */

/**
 * What a message keeps besides its text, read when the person pressed
 * Send (`Messages.prepareSend`): its channel, the names to show once it is
 * gone, and, for a reply, its thread with the parent's excerpt then.
 */
export interface PreparedSend {
  readonly key: ChannelKey;
  readonly workspaceName: string;
  readonly channelName: string;
  readonly reply: UnsentReply | null;
}

/** Hears about every change, to pass it on to the window. */
export class MessagesListener extends Context.Service<
  MessagesListener,
  { changed(view: MessagesViewEncoded): Effect.Effect<void> }
>()("@zeke/desktop/MessagesListener") {}

/**
 * What people read when loading goes wrong or a link does not open. No
 * ids, codes or jargon. Why a message was not sent is on its row
 * (`problemSentences` in `sendQueue.ts`).
 */
/**
 * How many of a channel's saved deletes that did not reach Slack show when
 * it opens: the newest, enough for a person's own, bounded.
 */
const slackNotDeletedShown = 20;

export const notices = {
  ...sessionNotices,
  linkNotOpened: "Zeke could not open that link.",
  slackRetryNotSent: "Zeke could not send it to Slack again. Try again in a moment.",
  editedMessageGone: "That message is no longer there, so your edit was not saved.",
} as const;

/**
 * The saved message `messageId` of the channel on screen the person may
 * edit, in the main list or the open thread; `undefined` otherwise.
 */
const editableOnScreen = (current: MessagesState, messageId: string) => {
  const found = heldMessage(current, messageId);
  return found?.canEdit === true ? found : undefined;
};

/**
 * The saved message `messageId` of the channel on screen the person may
 * delete, in the main list or the open thread, by the window's own rule
 * (`deleteAsOf`, with `moderates`: they may delete others' messages
 * there, and `slackModerated`: the channel is synced with Slack too);
 * `undefined` otherwise.
 */
const deletableOnScreen = (
  current: MessagesState,
  messageId: string,
  moderates: boolean,
  slackModerated: boolean,
) => {
  const found = heldMessage(current, messageId);
  return found !== undefined && deleteAsOf(found, moderates, slackModerated) !== null
    ? found
    : undefined;
};

/**
 * The saved message `messageId` of the channel on screen that takes a
 * reaction, in the main list or the open thread: a written message, not
 * deleted; `undefined` otherwise. The server still decides.
 */
const reactableOnScreen = (current: MessagesState, messageId: string) => {
  const found = heldMessage(current, messageId);
  return found !== undefined && found.event === null && !found.deleted ? found : undefined;
};

/** Whether the server's copy of `message` says the person reacted with `emoji`. */
const reactedWith = (
  message: {
    readonly reactions: ReadonlyArray<{ readonly emoji: string; readonly reacted: boolean }>;
  },
  emoji: string,
) => message.reactions.some((reaction) => reaction.emoji === emoji && reaction.reacted);

/**
 * What a step of catching up the changes did: `more` when more follow,
 * `more-below` when more follow but every row of the page was the Slack
 * history copy's, below the run on screen (`pageBelowRun`), which does not count toward
 * `maxChangeCatchUpPages`.
 */
type ChangeStepResult = "failed" | "answered" | "more" | "more-below";

/**
 * What a step of looking for newer messages got: no answer, an answer, or
 * a page after the run that said more follow, which counts toward
 * `maxCatchUpPages`.
 */
type CatchUpStepResult = "failed" | "answered" | "more";

/** The state after a step of the reaction rules, and the request it sends, if any. */
const applyReactionStep = (
  current: MessagesState,
  step: readonly [ReactionRequest | undefined, ReactionState],
) =>
  [
    step[0],
    { ...current, reactionWishes: step[1].wishes, reactionFailures: step[1].failures },
  ] as const;

/** The reaction rules' part of the state. */
const reactionStateOf = (current: MessagesState): ReactionState => ({
  wishes: current.reactionWishes,
  failures: current.reactionFailures,
});

/**
 * The changes the answer to a delete holds: from just before its first
 * row's change up to `change`, the channel's latest (one number for a
 * message, two for a reply and its parent).
 */
const deleteCovers = (messages: ReadonlyArray<Message>, change: number) => ({
  from: (messages[0]?.change ?? change) - 1,
  reached: change,
});

/**
 * The changes the answer to an edit holds: its own, `c`, alone, from `c - 1`
 * (`changesKnownAfterFeed`); none from a server from before edits.
 */
const editCovers = (message: Message) =>
  message.change === undefined || message.change === null
    ? undefined
    : { from: message.change - 1, reached: message.change };

/** The state after a step of the delete rules, and the request it sends, if any. */
const applyDeleteStep = (current: MessagesState, step: DeleteStep) =>
  [step[0], { ...current, deletes: step[1].deletes, edits: step[1].edits }] as const;

/** A channel in an account's set of running sending loops (`draining`); ids hold no space. */
const slotOf = (key: ChannelKey) => `${key.workspaceId} ${key.channelId}`;

/** A paused workspace of an account, for its timer (`pauseTimers`); ids hold no space. */
const pauseTimerKey = (accountId: string, workspaceId: string) => `${accountId} ${workspaceId}`;

/**
 * How a channel's sending loop ended: nothing left, the server could not
 * be reached, an answer to try again later, no session to send with, or
 * sending paused in its workspace.
 */
type DrainEnd = "done" | "offline" | "later" | "stopped" | "paused";

const makeMessages = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const channels = yield* Channels;
  const cache = yield* Cache;
  const server = yield* ServerApi;
  const listener = yield* MessagesListener;
  const browser = yield* SystemBrowser;
  const unread = yield* Unread;
  const workspaces = yield* Workspaces;
  // Loads started by a change of channel run in the layer's scope.
  const scope = yield* Effect.scope;
  const coalesced = yield* makeCoalesced(scope);

  const state = yield* Ref.make<MessagesState>(noMessages);
  // Changes of channel run one at a time, so the last applies the newest
  // channel. Nothing that holds it calls another service's actions.
  const followLock = yield* Semaphore.make(1);

  // One timer per workspace for its next pass of cached changes; a timer
  // already set is left as it is, so notices meanwhile join that pass
  // (`catchUpCachedChangesAfter`).
  const cachedPassTimers = yield* FiberMap.make<string>();
  // One timer per channel for the read a reaction's notice asks for, by
  // `channelKeyText`; notices meanwhile join it (`messagesChanged`).
  const reactionReadTimers = yield* FiberMap.make<string>();
  // The last channel each workspace's pass handled, where the next starts
  // (`cachedChannelsBehind`).
  const cachedPassResume = new Map<string, string>();
  /**
   * Stops the timers of the passes of cached changes, and forgets where
   * the passes resume, of the workspaces whose key (`accountId
   * workspaceId`) `isGone` says: an account signed out or removed, a
   * workspace gone. Each fiber is taken first and interrupted by itself,
   * never by key, so a timer set again meanwhile is not hit; not waited
   * for, since this runs inside another service's change.
   */
  const stopCachedPasses = (isGone: (key: string) => boolean) =>
    Effect.gen(function* () {
      for (const key of cachedPassResume.keys()) {
        if (isGone(key)) {
          cachedPassResume.delete(key);
        }
      }
      // Taken before any is interrupted, which takes it out of the map.
      const stopping: Array<Fiber.Fiber<unknown, unknown>> = [];
      for (const [key, fiber] of cachedPassTimers) {
        if (isGone(key)) {
          stopping.push(fiber);
        }
      }
      for (const fiber of stopping) {
        yield* Effect.forkIn(Fiber.interrupt(fiber), scope);
      }
    });

  // The sending loop's own bookkeeping, not in the view (see the entry
  // points below `flushAccount`):
  // - the channels whose loop runs, by account;
  const draining = new Map<string, Set<string>>();
  // - each account's failed tries in a row, for the pause, and one timer
  //   per account that tries again after a failure (`sendQueue.ts`);
  const failedTries = new Map<string, number>();
  const retryTimers = yield* FiberMap.make<string>();
  // - each message's answers the app did not expect, by id, that count
  //   against it (`unexpectedAnswerCounts`), how many calls of its
  //   account had succeeded at the last one, and how many sends of its
  //   workspace had succeeded at its first that counted
  //   (`limitReachedOutcome`); forgotten once it is saved,
  //   not sent, sent again with Try again, after a failure that keeps it
  //   waiting, or once out of the queue (`forgetLeftAnswers`);
  const unexpectedAnswers = new Map<
    string,
    { count: number; successesThen: number; sendsAtFirst: number }
  >();
  // - the messages sent again with Try again whose answer has not come
  //   yet: that answer always counts (`unexpectedAnswerCounts`);
  const askedByPerson = new Set<string>();
  // - the messages the server saved that the run on screen could not take
  //   yet (`left-out` of `finishSavedSend`), by `clientMessageId`: shown as
  //   being sent, still in the queue, but holding up no other message of
  //   their channel (`nextToSend`) and counted nowhere as unsent, until the
  //   list shows them (the run reaches them, and a plain reply's open
  //   thread holds it: `savedSendShown`) or their channel leaves the
  //   screen (`settleSavedSends`); a load that fails, of the channel or of
  //   the reply's thread, leaves them waiting, shown, for the next one (a
  //   thread whose load failed stays `stale`, so the channel's next answer
  //   loads it too). The view keeps each shown until then, even
  //   once the page that brings it took it out of the queue before the
  //   state took the page (`queueShownIn`), so it never leaves the screen
  //   for a frame, nor shows twice;
  const savedNotShown = new Map<
    string,
    {
      readonly key: ChannelKey;
      readonly message: PlacedMessage;
      readonly entry: UnsentMessage;
    }
  >();

  // - the messages a try of which failed this run, which the person may
  //   then delete while they wait (`canDeleteUnsent`); both sets forget a
  //   message once out of the queue (`forgetLeftAnswers`);
  const failedOnce = new Set<string>();
  // - for each account, how many calls succeeded this run (with any of its
  //   sessions), and the session and the clock's time of the last one, so
  //   an unexpected answer knows whether the server answers other calls
  //   of the session it was sent with (`noteSuccess`);
  const successes = new Map<string, { count: number; token: string; at: number }>();
  // - the token each `signed-in` account was last seen with, so its
  //   confirmation by `Accounts` counts as one success (`accountsChanged`);
  const confirmedTokens = new Map<string, string>();
  // - each account's next turn of the try while offline (`probeChannel`);
  const probeTurns = new Map<string, number>();
  // - sending in each workspace of each account: how many sends there
  //   succeeded, and whether it is paused, with the pause's tries and its
  //   chosen channel (`sendPauses.ts`), and one timer per paused workspace
  //   for its next try, by `pauseTimerKey` (`schedulePausedProbe`);
  const sendPauses = makeSendPauses();
  const pauseTimers = yield* FiberMap.make<string>();
  // - while an account's file may hold unsent messages not read yet
  //   (`Cache.queueUnread`), one timer per account that looks again, with
  //   its own count of tries, so that wait never lengthens the pause after
  //   a failed send (`waitForQueueRead`);
  const unreadTries = new Map<string, number>();
  const unreadTimers = yield* FiberMap.make<string>();
  // - one lock around choosing a channel's next message and marking it as
  //   being sent, and around every Delete, so Delete never takes a
  //   message a send is starting for (`drainChannel`, `deleteUnsent`,
  //   `deleteGone`).
  const sendStartLock = yield* Semaphore.make(1);
  // - what is known of the tokens refused with a 401, per token
  //   (`TokenDoubts`: when sending goes on by itself again).
  let tokenDoubts: TokenDoubts = noTokenDoubts;
  // How many times a message was asked to be brought into view, to number
  // the next ask (`revealMessage`).
  let revealsAsked = 0;
  // Who hears that the server answered an account's call, or its live
  // connection came back (`followReachable`): the attachments' uploads.
  const reachableListeners: Array<(accountId: string) => Effect.Effect<void>> = [];

  /**
   * The queue of the account on screen as the view shows it: a saved send
   * of it waiting to be shown (`savedNotShown`) stays until the list shows
   * it (`savedSendShown`), from the queue or, once a page took it out, from
   * its entry; then the message shows in the list instead, in the same
   * view.
   */
  const queueShownIn = (
    current: MessagesState,
    accountId: string,
    queue: ReadonlyArray<UnsentMessage>,
  ) => {
    const reached = (clientMessageId: string) => {
      const saved = savedNotShown.get(clientMessageId);
      return saved !== undefined && savedSendShown(current, saved);
    };
    const queued = new Set(queue.map((entry) => entry.clientMessageId));
    return [
      ...queue.filter((entry) => !reached(entry.clientMessageId)),
      ...[...savedNotShown.values()]
        .filter(
          (saved) =>
            saved.key.accountId === accountId &&
            !queued.has(saved.entry.clientMessageId) &&
            !reached(saved.entry.clientMessageId),
        )
        .map((saved) => saved.entry),
    ];
  };

  /** Tells `reachableListeners` that the server answered a call of `accountId`. */
  const tellReachable = (accountId: string) =>
    Effect.forEach(reachableListeners, (follower) => follower(accountId), { discard: true });
  // The newest mark of each thread waiting for its post, by
  // `threadMarkKey` (the rules of marking are in `threadSeen.ts`).
  const pendingThreadPosts = new Map<string, ThreadMark>();
  // Whether the person may delete others' messages in the channel on
  // screen (named by `channelKeyText`): their role in its workspace and the
  // channel's kind pass `canDeleteMessage` for a message they did not
  // write. Read from what `Workspaces` and `Channels` already hold, again
  // whenever either changes (`refreshModeration`), never with a request.
  // With it, whether a message from Slack may be changed there from Zeke:
  // `false` once the list says the channel is not synced with Slack.
  // And `slackModerated`: they moderate (`moderates`) and the channel is
  // synced with Slack, where their delete of another's message goes to
  // Slack first, on the server, and a message from Slack is theirs to
  // delete too.
  let moderation:
    | {
        readonly key: string;
        readonly moderates: boolean;
        readonly slackWritable: boolean;
        readonly slackModerated: boolean;
      }
    | undefined;

  /** Whether the person may delete others' messages in `key`, as last read (`moderation`). */
  const moderatesIn = (key: ChannelKey) =>
    moderation !== undefined && moderation.key === channelKeyText(key) && moderation.moderates;

  /**
   * Whether a message from Slack may be changed from Zeke in `key`: not
   * once the channel's list says it is no longer synced with Slack (its
   * link turned off, its Slack channel closed); unknown (a list read from
   * the cache) leaves it to the server.
   */
  const slackWritableIn = (key: ChannelKey) =>
    moderation === undefined || moderation.key !== channelKeyText(key) || moderation.slackWritable;

  /** Whether the person moderates `key` and it is synced with Slack (`moderation`). */
  const slackModeratedIn = (key: ChannelKey) =>
    moderation !== undefined && moderation.key === channelKeyText(key) && moderation.slackModerated;

  /**
   * Reads again whether the person may delete others' messages in the
   * channel on screen (see `moderation`), from the role `Workspaces` holds
   * and the channel's kind in the list `Channels` holds (a channel only
   * viewed is a channel); unknown counts as no. Returns whether it changed.
   */
  const refreshModeration = Effect.gen(function* () {
    const target = (yield* Ref.get(state)).channel?.target;
    if (target === undefined) {
      const changed = moderation !== undefined;
      moderation = undefined;
      return changed;
    }
    const role = (yield* workspaces.view).accounts
      .find((account) => account.accountId === target.accountId)
      ?.workspaces.find((workspace) => workspace.id === target.workspaceId)?.role;
    const listed = (yield* channels.view).workspace;
    const onList =
      listed !== null &&
      listed.accountId === target.accountId &&
      listed.workspaceId === target.workspaceId
        ? (listed.channels.find((channel) => channel.id === target.channelId) ??
          (listed.viewedChannel?.id === target.channelId ? listed.viewedChannel : undefined))
        : undefined;
    // In a channel synced with Slack a moderator's delete goes to Slack
    // first (`slackModeratorDeleteRefusals` when Slack or Zeke cannot).
    const synced =
      onList?.slack === undefined
        ? undefined
        : onList.slack !== null && onList.slack.synced !== false;
    const moderates =
      role !== undefined &&
      onList !== undefined &&
      canDeleteMessage({
        isAuthor: false,
        role,
        kind: onList.conversation === null ? "channel" : "conversation",
      });
    const slackModerated = moderates && synced === true;
    const key = channelKeyText(target);
    const slackWritable = synced !== false;
    const changed =
      moderation?.key !== key ||
      moderation.moderates !== moderates ||
      moderation.slackWritable !== slackWritable ||
      moderation.slackModerated !== slackModerated;
    moderation = { key, moderates, slackWritable, slackModerated };
    return changed;
  });

  // The messages in the view are stored already encoded (see
  // `messageLists.ts`), so the view is built without encoding thousands of
  // messages again after every change.
  const view: Effect.Effect<MessagesViewEncoded> = Effect.gen(function* () {
    const current = yield* Ref.get(state);
    const unsent = yield* cache.allUnsent;
    const { accounts: listed } = yield* accounts.view;
    const target = current.channel?.target;
    let channel: MessagesViewEncoded["channel"] = null;
    if (target !== undefined) {
      const queue = queueShownIn(
        current,
        target.accountId,
        unsent.filter((entry) => entry.accountId === target.accountId),
      );
      const authorName = listed.find((account) => account.id === target.accountId)?.name ?? "";
      // Waiting for the account's sign-in to be confirmed: being checked,
      // or refused with a 401 and not confirmed again yet.
      const unconfirmed =
        (target.token === undefined && target.accountChecking) ||
        (target.token !== undefined &&
          (current.refusedTokens.has(target.token) || tokenDoubts.doubted.has(target.token)));
      // Offline: the last send got no answer, or the account could not be
      // confirmed with the server (not while its check is still out).
      const offline =
        current.offline.has(target.accountId) ||
        (target.token === undefined && !target.accountChecking);
      channel = messagesForView(current, {
        rows: unsentRowsFor(queue, target, current.sending, failedOnce, authorName),
        moderates: moderatesIn(target),
        slackWritable: slackWritableIn(target),
        slackModerated: slackModeratedIn(target),
        // The workspace's "Show link previews" off: no message shows one.
        linkPreviewsOff:
          (yield* workspaces.view).accounts
            .find((account) => account.accountId === target.accountId)
            ?.workspaces.find((workspace) => workspace.id === target.workspaceId)?.linkPreviews ===
          false,
        sendQueueStatus: sendQueueStatusOf({
          offline,
          unconfirmed,
          queueUnread: yield* cache.queueUnread(target.accountId),
        }),
        // Editing and deleting need the server: the same facts, without the queue's.
        editAvailability: unconfirmed ? "unconfirmed" : offline ? "offline" : "available",
        queueFull: queueFull(queue, target),
        savedOnComputer: !(yield* cache.unsentNotSaved).has(target.accountId),
        // A pause ends once nothing waits there (`endEmptyPauses`).
        sendingPaused: sendPauses.isPaused(target.accountId, target.workspaceId),
      });
    }
    // A queue kept for an account that lost its sign-in is never shown
    // until that account signs in again.
    const shown = new Set(
      listed.filter((account) => account.status !== "signed-out").map((account) => account.id),
    );
    const uncheckedAccounts: Array<string> = [];
    for (const account of listed) {
      if (yield* cache.queueUnread(account.id)) {
        uncheckedAccounts.push(account.id);
      }
    }
    return {
      _tag: "MessagesView",
      channel,
      // A saved send waiting to be shown is sent: no count, no warning.
      unsentCounts: unsentCountsOf(
        unsent.filter((entry) => !savedNotShown.has(entry.clientMessageId)),
      ),
      goneUnsent: goneRowsOf(unsent, shown, yield* channels.listOnScreen),
      uncheckedAccounts,
      notice: current.notice,
    };
  });

  /**
   * Settles the open thread (`settleThreadSeen`: a mark due now is shown),
   * tells the window, and posts the mark. Every change that reaches the
   * window passes here. `watched` is read just before the state changes: should it
   * change in between, `Unread` runs `followWatched` after, which settles
   * again, so a stale read only delays a mark by that one change.
   */
  const settleAndPublish: Effect.Effect<void> = Effect.gen(function* () {
    const watched = yield* unread.watched;
    const mark = yield* Ref.modify(state, (current) => {
      // A target whose message did not come with the newest messages is not waited for.
      const settled = settleThreadSeen(withoutUnreachableReveal(current), watched);
      return [settled.mark, settled.state] as const;
    });
    yield* listener.changed(yield* view);
    if (mark !== undefined) {
      const markKey = threadMarkKey(mark.key, mark.parentMessageId);
      const waiting = pendingThreadPosts.get(markKey);
      if (waiting === undefined || waiting.sequence < mark.sequence) {
        pendingThreadPosts.set(markKey, mark);
      }
      yield* coalesced(`thread ${markKey}`, postThreadMark(markKey));
    }
  });

  /** Posts the newest mark waiting for `markKey`, if any (see `threadSeen.ts`). */
  const postThreadMark = (markKey: string) =>
    Effect.gen(function* () {
      const mark = pendingThreadPosts.get(markKey);
      pendingThreadPosts.delete(markKey);
      if (mark === undefined) {
        return;
      }
      const session = (yield* accounts.signedInSessions).find(
        (candidate) => candidate.accountId === mark.key.accountId,
      );
      const answer =
        session === undefined
          ? undefined
          : yield* server
              .markThreadRead(
                session.token,
                mark.key.workspaceId,
                mark.key.channelId,
                mark.parentMessageId,
                mark.sequence,
              )
              .pipe(Effect.result);
      if (answer === undefined || Result.isFailure(answer)) {
        if (answer !== undefined) {
          yield* Effect.logWarning(
            `Marking a thread seen failed: ${describeFailure(answer.failure)}`,
          );
          if (answer.failure instanceof NotSignedIn) {
            yield* checkAccountsLater;
          }
        }
        // Undone, and not posted again until the next trigger. A newer mark
        // of the same thread that waited for this post is dropped, and its
        // shown mark with it (`withThreadMarkFailed`): it never reached the
        // server either.
        pendingThreadPosts.delete(markKey);
        yield* updateState((current) => withThreadMarkFailed(current, mark));
        return;
      }
      const { lastSeenSequence } = answer.success;
      yield* cache.saveThreadSeen(mark.key, mark.parentMessageId, lastSeenSequence);
      yield* updateState((current) => withThreadMarkAnswered(current, mark, lastSeenSequence));
    });

  // Every change goes through these, which tell the window.
  const modifyState = <A>(modify: (current: MessagesState) => readonly [A, MessagesState]) =>
    Ref.modify(state, modify).pipe(Effect.tap(() => settleAndPublish));
  const updateState = (update: (current: MessagesState) => MessagesState) =>
    modifyState((current) => [undefined, update(current)] as const);
  const setNotice = (notice: string | null) => updateState((current) => ({ ...current, notice }));

  /** Asks `Accounts`, the one place that drops a token, to check the accounts again. */
  const checkAccountsLater = Effect.forkIn(accounts.checkAccounts, scope).pipe(Effect.asVoid);

  const isCurrentSession = (session: SignedInSession) => isCurrent(accounts, session);

  const { loadFailed, repairAfter } = makeLoadFailures({
    modifyState,
    cache,
    channels,
    isCurrentSession,
    checkAccountsLater,
  });
  const threads = makeThreadLoads({
    readState: Ref.get(state),
    // A thread that now holds a saved reply waiting to be shown, or that
    // closed, lets it leave the queue (`settleSavedSends`, defined below).
    modifyState: (modify) => Effect.tap(modifyState(modify), () => settleSavedSends),
    cache,
    server,
    loadFailed,
    // Defined below; called only once a load got an answer.
    answered: (accountId, token) =>
      Effect.andThen(noteSuccess(accountId, token), serverAnswered(accountId)),
    catchUp: () => catchUp,
    scope,
  });

  /**
   * Loads the newest page with `load`, saves it in the cache, and records
   * the answer while it is still the latest. Returns whether the server
   * answered.
   *
   * Callers must run `catchUp` after it (as `runCheck` does): while this
   * load is out, `channelAdvanced` only notes the position it heard of, so
   * a notice that arrived meanwhile is caught up only then.
   */
  const loadNewest = (load: StartedMessagesLoad): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const channelSavesBefore = yield* cache.channelSaves(load.accountId, load.workspaceId);
      const answer = yield* server
        .listMessagesByPosition(load.token, load.workspaceId, load.channelId, {
          limit: messagePageSize,
        })
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* cache.saveMessages(load, newestPageStretch(answer.success, load.fresh === true));
        yield* threads.start(
          yield* modifyState((current) =>
            finishNewestLoad(current, load.load, {
              kind: "loaded",
              page: answer.success,
              fresh: load.fresh,
            }),
          ),
        );
        yield* noteSuccess(load.accountId, load.token);
        yield* serverAnswered(load.accountId);
        return true;
      }
      yield* loadFailed("Loading messages", load, channelSavesBefore, answer.failure, (current) =>
        finishNewestLoad(current, load.load, { kind: "failed" }),
      );
      return false;
    });

  /**
   * Loads the page after position `load.after`, saves it in the cache, and
   * records the answer while it is still the latest. Returns whether the
   * server answered, and if so whether it said more follow.
   */
  const loadAfter = (load: StartedCatchUp): Effect.Effect<CatchUpStepResult> =>
    Effect.gen(function* () {
      const channelSavesBefore = yield* cache.channelSaves(load.accountId, load.workspaceId);
      const answer = yield* server
        .listMessagesByPosition(load.token, load.workspaceId, load.channelId, {
          afterPosition: load.after,
          limit: catchUpPageSize,
        })
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* cache.saveMessages(load, feedPageStretch(answer.success, load.after));
        yield* threads.start(
          yield* modifyState((current) =>
            finishCatchUp(current, load, { kind: "loaded", page: answer.success }),
          ),
        );
        yield* noteSuccess(load.accountId, load.token);
        yield* serverAnswered(load.accountId);
        return answer.success.hasMore ? "more" : "answered";
      }
      yield* loadFailed(
        "Catching up messages",
        load,
        channelSavesBefore,
        answer.failure,
        (current) => finishCatchUp(current, load, { kind: "failed" }),
      );
      return "failed";
    });

  /**
   * Runs one step of looking for newer messages: whether the server
   * answered, and for a page after the run whether it said more follow
   * (the pages in a row that do count toward `maxCatchUpPages`). After it,
   * the saved sends it brought the run to leave the queue
   * (`settleSavedSends`); after a failure they wait for the next load.
   */
  const runStep = (step: CatchUpStep): Effect.Effect<CatchUpStepResult> =>
    (step.kind === "newest"
      ? loadNewest(step).pipe(Effect.map((answered) => (answered ? "answered" : "failed")))
      : loadAfter(step)
    ).pipe(Effect.tap(() => settleSavedSends));

  /**
   * Loads the changes of the channel on screen after `load.from` (see
   * `changeCatchUp.ts`), saves them in the cache, and records the answer
   * while it is still the latest. Returns whether the server answered,
   * and if so whether it said more changes follow.
   */
  const loadChanges = (load: StartedChangeLoad): Effect.Effect<ChangeStepResult> =>
    Effect.gen(function* () {
      const channelSavesBefore = yield* cache.channelSaves(load.accountId, load.workspaceId);
      const answer = yield* server
        .listMessagesChangedAfter(load.token, load.workspaceId, load.channelId, {
          changedAfter: load.from,
          limit: messageChangesMaxLimit,
          positions: true,
        })
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        const below = pageBelowRun(
          (yield* Ref.get(state)).channel?.run,
          load.channelId,
          answer.success.messages,
        );
        // What the pages before found deleted counts in the cache too: a
        // page can end between a deleted reply and its parent's copy.
        yield* cache.saveChanges(
          load,
          answer.success.messages,
          { from: load.from, reached: reachedBy(answer.success) },
          droppedSequencesOf(yield* Ref.get(state), load),
        );
        yield* updateState((current) =>
          finishChangeCatchUp(current, load, { kind: "loaded", answer: answer.success }),
        );
        yield* noteSuccess(load.accountId, load.token);
        yield* serverAnswered(load.accountId);
        return answer.success.hasMore ? (below ? "more-below" : "more") : "answered";
      }
      yield* loadFailed(
        "Catching up changes to messages",
        load,
        channelSavesBefore,
        answer.failure,
        (current) => [undefined, finishChangeCatchUp(current, load, { kind: "failed" })] as const,
      );
      return "failed";
    });

  /**
   * Runs one step of catching up the changes (`loadChanges`' answer). The
   * newest page in place of the run is caught up after it (`loadNewest`
   * says why). After either, the saved sends the list now shows leave the
   * queue (`settleSavedSends`): a page of changes can bring a reply into
   * the open thread.
   */
  const runChangeStep = (step: ChangeCatchUpStep): Effect.Effect<ChangeStepResult> =>
    step.kind === "newest"
      ? loadNewest(step).pipe(
          Effect.tap(() => settleSavedSends),
          Effect.flatMap((answered) => (answered ? catchUpMessages : Effect.succeed(false))),
          Effect.map((answered): ChangeStepResult => (answered ? "answered" : "failed")),
        )
      : loadChanges(step).pipe(Effect.tap(() => settleSavedSends));

  /**
   * Catches the changes of the channel on screen up to the latest change
   * heard of, one load at a time (see `changeCatchUp.ts`), and waits for
   * it. It stops as `catchUpMessages` does: nothing missing, a load out, a
   * failure, or a load that took what is known no further. It counts the
   * pages in a row that said more follow, so the sixth such step is the
   * newest page in place of the run (`maxChangeCatchUpPages`); a page of
   * the Slack history copy's rows all below the run does not count,
   * nor break the row: it only says older messages exist.
   */
  const catchUpChanges: Effect.Effect<void> = Effect.gen(function* () {
    let progressed = true;
    let pagesWithMore = 0;
    while (progressed) {
      const knownBefore = (yield* Ref.get(state)).channel?.changesKnown;
      // Not told to the window: the load's number is not in the view.
      const step = yield* Ref.modify(state, (current) =>
        startChangeCatchUp(current, pagesWithMore),
      );
      if (step === undefined) {
        return;
      }
      const result = yield* runChangeStep(step);
      if (result === "failed") {
        return;
      }
      if (step.kind !== "changes" || result === "answered") {
        pagesWithMore = 0;
      } else if (result === "more") {
        pagesWithMore += 1;
      }
      const knownAfter = (yield* Ref.get(state)).channel?.changesKnown;
      progressed =
        knownAfter !== undefined && (knownBefore === undefined || knownAfter > knownBefore);
    }
  });

  /**
   * Catches the channel on screen up to the largest position it has heard
   * of, one load at a time (see `startCatchUp`), and waits for it. It
   * stops when nothing is missing, when another load is out (whoever runs
   * that one looks again after it), after a failure, and after a load that
   * took the run no further (a notice ahead of what the server shows), so a
   * server that keeps failing or disagreeing is not asked again and again:
   * the next notice, refresh or reconnect tries again. It counts the pages
   * in a row that said more follow, from `pagesBefore` (the look that
   * started it, `runCheck`), so the sixth such step is the newest page in
   * place of paging on (`maxCatchUpPages`). Returns whether it ended
   * without a failure.
   */
  const catchUpMessagesFrom = (pagesBefore: number): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      let progressed = true;
      let pagesWithMore = pagesBefore;
      while (progressed) {
        const knownBefore = knownThrough(yield* Ref.get(state));
        const step = yield* modifyState((current) => startCatchUp(current, pagesWithMore));
        if (step === undefined) {
          return true;
        }
        const result = yield* runStep(step);
        if (result === "failed") {
          return false;
        }
        pagesWithMore = result === "more" ? pagesWithMore + 1 : 0;
        progressed = knownThrough(yield* Ref.get(state)) > knownBefore;
      }
      return true;
    });

  /** {@link catchUpMessagesFrom} with no page before it. */
  const catchUpMessages = catchUpMessagesFrom(0);

  /**
   * Catches the channel on screen up: its messages (`catchUpMessagesFrom`,
   * after `pagesBefore` pages in a row that said more follow), then the
   * changes to them (`catchUpChanges`), since a catch-up page can replace
   * the run and what it knows of its changes.
   */
  const catchUpFrom = (pagesBefore: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (yield* catchUpMessagesFrom(pagesBefore)) {
        yield* catchUpChanges;
      }
    });

  const catchUp = catchUpFrom(0);

  /**
   * Runs a step that looks for newer messages, if any, then catches up
   * with anything it found missing, or the live connection reported
   * meanwhile; a page after the run that said more follow counts as the
   * first of the pages in a row.
   */
  const runCheck = (step: CatchUpStep | undefined): Effect.Effect<void> =>
    step === undefined
      ? Effect.void
      : runStep(step).pipe(
          Effect.flatMap((result) =>
            result === "failed" ? Effect.void : catchUpFrom(result === "more" ? 1 : 0),
          ),
        );

  /** Looks for newer messages in the channel on screen, and waits for the answer. */
  const checkForNewer = Effect.flatMap(modifyState(startCheckForNewer), runCheck);

  const channelAdvanced = (key: ChannelKey, position: Position | undefined) =>
    Effect.gen(function* () {
      if (position === undefined) {
        // An older Worker's notice says no position: nothing tells how far
        // the channel got by time, so the channel on screen looks for
        // itself. Another channel looks when it is opened.
        if (isOnScreen(yield* Ref.get(state), key)) {
          yield* checkForNewer;
        }
        return;
      }
      // Not told to the window: the number is not in the view.
      yield* Ref.update(state, (current) => raiseLatestKnown(current, key, position));
      yield* catchUp;
    });

  const messagesChanged = (key: ChannelKey, change: number, reactionOnly = false, copied = false) =>
    Effect.gen(function* () {
      // Not told to the window: the number is not in the view.
      const current = yield* Ref.updateAndGet(state, (latest) =>
        raiseLatestChange(latest, key, change),
      );
      if (isOnScreen(current, key) && copied && current.channel?.run === undefined) {
        // Messages the Slack history copy wrote into a channel shown with
        // none: its newest page brings them (no run takes late inserts).
        yield* checkForNewer;
        return;
      }
      if (isOnScreen(current, key) && reactionOnly) {
        // A reaction alone: one read a moment later for every reaction
        // heard meanwhile, at a random time so apps do not read together
        // (`reactionReadDelayMillis`). A read already set is left as it is.
        const delay = yield* Random.nextIntBetween(
          reactionReadDelayMillis.min,
          reactionReadDelayMillis.max,
        );
        yield* FiberMap.run(
          reactionReadTimers,
          channelKeyText(key),
          Effect.sleep(delay).pipe(Effect.andThen(catchUpChanges)),
          { onlyIfMissing: true },
        );
        return;
      }
      if (isOnScreen(current, key)) {
        yield* catchUpChanges;
        return;
      }
      // Every app hearing the channel hears this at once: a random wait
      // spreads their reads out (`cachedPassDelayMillis`).
      const delay = yield* Random.nextIntBetween(
        cachedPassDelayMillis.min,
        cachedPassDelayMillis.max,
      );
      yield* catchUpCachedChangesAfter(key.accountId, key.workspaceId, delay);
    });

  /** Starts the workspace's pass of cached changes `millis` from now, unless one is set. */
  const catchUpCachedChangesAfter = (accountId: string, workspaceId: string, millis: number) =>
    FiberMap.run(
      cachedPassTimers,
      `${accountId} ${workspaceId}`,
      Effect.sleep(millis).pipe(Effect.andThen(catchUpCachedChanges(accountId, workspaceId))),
      { onlyIfMissing: true },
    ).pipe(Effect.asVoid);

  /**
   * Catches up, into the cache alone, the changes of the cached channels
   * of a workspace that are not on screen (see `changeCatchUp.ts`): one
   * channel at a time, at most `maxCachedChannelsPerPass` a pass, in the
   * background, and at most one more pass asked while one runs. A pass
   * that left channels behind, that no failure ended and that moved a
   * channel forward (`cachedPassMovedForward`) starts the next
   * `cachedPassSpacingMillis` later, from after the last channel it
   * handled.
   */
  const catchUpCachedChanges = (accountId: string, workspaceId: string): Effect.Effect<void> =>
    coalesced(
      `cached changes ${accountId} ${workspaceId}`,
      Effect.gen(function* () {
        const resumeKey = `${accountId} ${workspaceId}`;
        const cached = yield* cache.changesKnownOfRuns(accountId, workspaceId);
        const behind = cachedChannelsBehind(
          yield* Ref.get(state),
          accountId,
          workspaceId,
          cached,
          cachedPassResume.get(resumeKey),
        );
        for (const { key, known } of behind.channels) {
          cachedPassResume.set(resumeKey, key.channelId);
          if (!(yield* catchUpCachedChannel(key, known))) {
            return;
          }
        }
        if (!behind.more) {
          return;
        }
        const after = yield* cache.changesKnownOfRuns(accountId, workspaceId);
        if (cachedPassMovedForward(behind.channels, after)) {
          yield* catchUpCachedChangesAfter(accountId, workspaceId, cachedPassSpacingMillis);
        }
      }),
    );

  /**
   * Catches the cached run of channel `key`, not on screen, up from the
   * changes it knows (`known`) to the latest heard of, page after page,
   * into the cache alone (`cachedChangeStep`). It stops once the channel
   * comes on screen (its own catch-up takes over), without a session it
   * may use, after a failure, or after a page that took it no further.
   * Returns whether the pass may go on to the next channel: not without a
   * session, nor after a failure that `endsCachedPass`.
   */
  const catchUpCachedChannel = (key: ChannelKey, known: number): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      let from = known;
      // The pages in a row that said more follow (`maxChangeCatchUpPages`),
      // but for pages of the Slack history copy's rows below the run.
      let pagesWithMore = 0;
      // The sequences the pages so far read deleted (`Cache.saveChanges`).
      const deleted = new Set<number>();
      for (;;) {
        const current = yield* Ref.get(state);
        const step = isOnScreen(current, key)
          ? undefined
          : cachedChangeStep(from, latestChangeOf(current, key), pagesWithMore);
        if (step === undefined) {
          return true;
        }
        if (step.kind === "drop") {
          yield* cache.emptyRun(key);
          return true;
        }
        const session = yield* sendingSession(key.accountId, false);
        if (session === undefined) {
          return false;
        }
        const load = { ...key, token: session.token };
        const channelSavesBefore = yield* cache.channelSaves(key.accountId, key.workspaceId);
        const answer = yield* server
          .listMessagesChangedAfter(session.token, key.workspaceId, key.channelId, {
            changedAfter: from,
            limit: messageChangesMaxLimit,
            positions: true,
          })
          .pipe(Effect.result);
        if (Result.isFailure(answer)) {
          // Nothing of the state is this load's: only what it found gone.
          yield* loadFailed(
            "Catching up changes to a saved channel",
            load,
            channelSavesBefore,
            answer.failure,
            (unchanged) => [undefined, unchanged] as const,
          );
          // `loadFailed` repairs only what a late answer found gone.
          if (answer.failure instanceof NotSignedIn) {
            yield* repairAfter(key, session.token, answer.failure);
          }
          return !endsCachedPass(answer.failure);
        }
        const reached = reachedBy(answer.success);
        // Read before the save, which may add the rows: the copy's rows below
        // the saved run do not count toward dropping it (`pageBelowRun`).
        const below = pageBelowRun(
          yield* cache.runSpanOf(key),
          key.channelId,
          answer.success.messages,
        );
        yield* cache.saveChanges(key, answer.success.messages, { from, reached }, deleted);
        // A page can end between a deleted reply and its parent's copy.
        for (const message of answer.success.messages) {
          if (message.channelId === key.channelId && isDroppedMessage(message)) {
            deleted.add(message.sequence);
          }
        }
        // Not told to the window: the number is not in the view.
        yield* Ref.update(state, (latest) =>
          raiseLatestChange(latest, key, answer.success.latestChange),
        );
        yield* noteSuccess(key.accountId, session.token);
        if (reached <= from) {
          return true;
        }
        if (!answer.success.hasMore) {
          pagesWithMore = 0;
        } else if (!below) {
          pagesWithMore += 1;
        }
        from = reached;
      }
    });

  /**
   * What a seen position changed on another computer did to the threads
   * shown can be learnt only from a read: its `ThreadRead` notice may have
   * been lost while this app slept, and the channels' sequences say
   * nothing of threads. So, after a live open or passed check, the newest
   * page of the channel on screen is read again, quietly, for its thread
   * summaries alone (a Slack person's new name moves their messages'
   * `change`, which the catch-up of changes reads): the summaries move
   * forward (`withSummariesFrom`, and the
   * cache's forward-only statements) on the main list, the open thread's
   * parent and the cached run. The page never enters as a stretch: a page
   * past the run's end would replace the run and drop the history loaded
   * before it, which only the catch-up's feed pages may extend. A failure
   * changes nothing and says nothing.
   */
  const refreshThreadSummaries = (session: SignedInSession, key: ChannelKey) =>
    Effect.gen(function* () {
      const answer = yield* server
        .listMessagesByPosition(session.token, key.workspaceId, key.channelId, {
          limit: messagePageSize,
        })
        .pipe(Effect.result);
      if (Result.isFailure(answer)) {
        yield* Effect.logWarning(
          `Reading the threads' summaries again failed: ${describeFailure(answer.failure)}`,
        );
        return;
      }
      const { messages } = answer.success;
      yield* cache.saveSummaries(key, messages);
      yield* updateState((current) => withSummariesFrom(current, key, messages));
    });

  const catchUpWorkspace = (
    session: SignedInSession,
    workspaceId: string,
  ): Effect.Effect<ChannelSequences | undefined> =>
    Effect.gen(function* () {
      // Read before the request goes out: see `keepOnlyChannels` below.
      const channelSavesBefore = yield* cache.channelSaves(session.accountId, workspaceId);
      // What was heard before it, which its answer may correct downwards
      // (`settleLatestKnownOfWorkspace`).
      const heard = yield* Ref.get(state);
      const answer = yield* server
        .listChannelSequences(session.token, workspaceId, { positions: true })
        .pipe(Effect.result);
      const onScreen = (yield* Ref.get(state)).channel?.target;
      const onScreenHere =
        onScreen !== undefined &&
        onScreen.accountId === session.accountId &&
        onScreen.workspaceId === workspaceId;
      if (Result.isFailure(answer)) {
        const failure = answer.failure;
        yield* Effect.logWarning(
          `Loading the channels' latest messages failed: ${describeFailure(failure)}`,
        );
        if (failure instanceof WorkspaceNotFound) {
          // Only for the session the answer speaks for, as below.
          if (yield* isCurrentSession(session)) {
            yield* updateState((current) =>
              forgetWorkspace(current, session.accountId, workspaceId),
            );
            yield* stopCachedPasses((key) => key === `${session.accountId} ${workspaceId}`);
            yield* channels.workspaceGone(session, workspaceId);
          }
          return undefined;
        }
        if (failure instanceof NotSignedIn) {
          yield* checkAccountsLater;
          return undefined;
        }
        // As before there was this request: the channel on screen looks
        // for itself.
        if (onScreenHere) {
          yield* checkForNewer;
        }
        return undefined;
      }
      // The live connection opened or passed a check, and the server
      // answered: whatever waits to be sent goes now.
      yield* noteSuccess(session.accountId, session.token);
      yield* connectionReturned(session.accountId);
      const sequences = answer.success.channels;
      const listed = sequences.map((channel) => channel.channelId);
      const unlisted = answer.success.unlistedConversationIds;
      // The answer lists every channel the person is in there, so a cached
      // channel it leaves out is gone for them: removed from a private
      // channel while another workspace was on screen, where no channel
      // list loads. Only for the session the answer speaks for, and the
      // cache gives way to a channel list saved since the request went out.
      if (yield* isCurrentSession(session)) {
        yield* cache.keepOnlyChannels(
          session.accountId,
          workspaceId,
          listed,
          unlisted,
          channelSavesBefore,
        );
      }
      // Not told to the window: the numbers are not in the view.
      yield* Ref.update(state, (current) =>
        settleLatestKnownOfWorkspace(current, session.accountId, workspaceId, sequences, heard),
      );
      yield* catchUpCachedChanges(session.accountId, workspaceId);
      if (!onScreenHere) {
        return answer.success;
      }
      // The server can be reached again: an open thread that did not load
      // tries again.
      yield* Effect.forkIn(threads.retry, scope);
      if (!sequences.some((channel) => channel.channelId === onScreen.channelId)) {
        // A channel the person only views is not in the answer.
        yield* checkForNewer;
        return answer.success;
      }
      yield* catchUp;
      yield* refreshThreadSummaries(session, onScreen);
      const confirmed = yield* Ref.modify(state, (current) => {
        const next = confirmUpToDate(current, onScreen);
        return [next !== current, next] as const;
      });
      if (confirmed) {
        yield* settleAndPublish;
      }
      return answer.success;
    });

  /** The list on screen the window was last told of (see `channelChanged`). */
  let lastListKey = "";

  /**
   * Follows the channel on screen. `Channels` runs it inside each of its
   * changes, which are many, so it tells the window only when something
   * changed, and the load it starts runs in the background.
   */
  const channelChanged = Effect.gen(function* () {
    const onScreen = yield* channels.onScreen;
    // Only another channel opens from the cache; this runs under the lock,
    // so the state cannot change before `followChannel` reads it.
    const shown = (yield* Ref.get(state)).channel?.target;
    const opens =
      onScreen !== undefined && (shown === undefined || !isSameChannel(shown, onScreen));
    const cached = opens ? yield* cache.newestMessages(onScreen, messagePageSize) : undefined;
    const cachedNotDeleted = opens
      ? yield* cache.slackNotDeleted(onScreen, slackNotDeletedShown)
      : [];
    const [started, changed] = yield* Ref.modify(state, (current) => {
      const [load, next] = followChannel(current, onScreen, cached, cachedNotDeleted);
      return [[load, next !== current] as const, next];
    });
    // "Messages not sent" shows the refused messages of the conversations
    // out of the list on screen, so a change of the list is news for the
    // window too.
    const list = yield* channels.listOnScreen;
    const listKey =
      list === undefined ? "" : JSON.stringify([list.accountId, list.workspaceId, list.channelIds]);
    const listChanged = listKey !== lastListKey;
    lastListKey = listKey;
    const rightsChanged = yield* refreshModeration;
    if (changed) {
      // A channel that left the screen: its saved sends leave the queue.
      yield* settleSavedSends;
    }
    if (changed || listChanged || rightsChanged) {
      yield* settleAndPublish;
    }
    if (started !== undefined) {
      yield* Effect.forkIn(runCheck(started), scope);
    }
    yield* checkRetention;
  }).pipe(Semaphore.withPermit(followLock));

  /**
   * Whether `key` is the channel on screen, which the window's actions
   * name: a click that lands after the channel changed does nothing to the
   * new one. Logs when it is not.
   */
  const onScreenOrLog = (key: ChannelKey, what: string) =>
    Effect.gen(function* () {
      if (isOnScreen(yield* Ref.get(state), key)) {
        return true;
      }
      yield* Effect.logWarning(
        `The window asked to ${what} in a channel that is not on screen; nothing was done.`,
      );
      return false;
    });

  // The window calls this whenever it gets focus, and for Try again, so it
  // shows no notice. `startCheckForNewer` does nothing when there is no
  // channel or no token. Every account's waiting messages try again now,
  // and so does an open thread whose last load did not work.
  const refresh = Effect.gen(function* () {
    for (const session of yield* accounts.signedInSessions) {
      yield* tryNow(session.accountId);
    }
    yield* checkForNewer;
    yield* threads.retry;
  });

  /**
   * An older page can lower what the run knows of its changes (it was read
   * before one) or raise the latest change heard (its `latestChange`), so
   * the changes are caught up after it, as after every other load. In the
   * background: the window's "Load older" waits for nothing more.
   */
  const catchUpChangesAfterOlder = Effect.forkIn(catchUpChanges, scope).pipe(Effect.asVoid);

  const loadOlder = (accountId: string, workspaceId: string, channelId: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "load older messages"))) {
        return;
      }
      const started = yield* modifyState(startOlderLoad);
      if (started === undefined) {
        return;
      }
      // The cache first, when its run holds the position just before.
      const cached = yield* cache.messagesBefore(started, started.before, messagePageSize);
      if (cached !== undefined) {
        yield* threads.start(
          yield* modifyState((current) =>
            finishOlderLoad(current, started, { kind: "cached", stretch: cached }),
          ),
        );
        yield* catchUpChangesAfterOlder;
        return;
      }
      const { token } = started;
      if (token === undefined) {
        // Without a token the server cannot be asked: as when it cannot be reached.
        yield* modifyState((current) => finishOlderLoad(current, started, { kind: "failed" }));
        return;
      }
      const channelSavesBefore = yield* cache.channelSaves(started.accountId, workspaceId);
      const answer = yield* server
        .listMessagesByPosition(token, workspaceId, channelId, {
          beforePosition: started.before,
          limit: messagePageSize,
        })
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* cache.saveMessages(started, beforePageStretch(answer.success, started.before));
        yield* threads.start(
          yield* modifyState((current) =>
            finishOlderLoad(current, started, { kind: "loaded", page: answer.success }),
          ),
        );
        yield* noteSuccess(started.accountId, token);
        yield* catchUpChangesAfterOlder;
        return;
      }
      yield* loadFailed(
        "Loading older messages",
        { ...started, token },
        channelSavesBefore,
        answer.failure,
        (current) => finishOlderLoad(current, started, { kind: "failed" }),
      );
    });

  /**
   * The account's session to send with: only while it is `signed-in`, and
   * not with a token the server answered 401 for (`refusedTokens`, or
   * doubted: `TokenDoubts`) unless the person asked (`byPerson`: a send, Try
   * again, the window's focus), so a server that disagrees with itself is
   * not asked again and again.
   */
  const sendingSession = (accountId: string, byPerson: boolean) =>
    Effect.gen(function* () {
      const session = (yield* accounts.signedInSessions).find(
        (candidate) => candidate.accountId === accountId,
      );
      if (session === undefined) {
        return undefined;
      }
      if (
        !byPerson &&
        ((yield* Ref.get(state)).refusedTokens.has(session.token) ||
          tokenDoubts.doubted.has(session.token))
      ) {
        return undefined;
      }
      return session;
    });

  /**
   * Records the server's answer to the send of `entry` with `token`: the
   * message saved. It leaves the queue in the same step that adds it to
   * the list (`Cache.saveMessages`, then `addMessages` through
   * `finishSavedSend`), so the window never sees it twice. One the run
   * cannot take is left out, here and in the cache (`joinRun`), and shown
   * as being sent until the load that brings it answers (`SavedSendStep`).
   */
  const recordSaved = (
    key: ChannelKey,
    entry: UnsentMessage,
    token: string,
    message: Message,
    latestPosition: number | undefined,
  ) =>
    Effect.gen(function* () {
      if (!isPlaced(message) || latestPosition === undefined) {
        // Acceptable only because 0.1.7 is released after the server reads
        // by position (the release order in `docs/operations/slack-bridge.md`).
        // An older server's answer, with no position: the message is saved,
        // but nowhere in the run by time. It leaves the queue, and the
        // channel on screen looks for newer messages, whose load fails
        // against such a server and keeps what the app has.
        yield* cache.deleteUnsent(key.accountId, [entry.clientMessageId]);
        yield* updateState((current) => markSending(current, entry.clientMessageId, false));
        if (isOnScreen(yield* Ref.get(state), key)) {
          yield* Effect.forkIn(checkForNewer, scope);
        }
        return;
      }
      const saved = {
        ...key,
        token,
        clientMessageId: entry.clientMessageId,
        message,
        latestPosition: asPosition(latestPosition),
      };
      // Not told to the window until the queue gave the message up too.
      const step = yield* Ref.modify(state, (current) => finishSavedSend(current, saved));
      switch (step.kind) {
        case "done":
          yield* leaveQueue(key, entry.clientMessageId, message);
          yield* Effect.forkIn(runCheck(step.reload), scope);
          return;
        case "left-out":
          // Shown as being sent until a load brings the run to it, and never
          // dropped before: the load may be out already (a notice of this
          // very message came first), and its caller catches up after it.
          // The queue goes on meanwhile.
          savedNotShown.set(entry.clientMessageId, { key, message, entry });
          // A load that answered between the answer and here reached it already.
          yield* settleSavedSends;
          yield* settleAndPublish;
          if (step.load !== undefined) {
            yield* Effect.forkIn(runCheck(step.load), scope);
          }
      }
    });

  /**
   * The message `clientMessageId` of `key`, saved as `message`, leaves the
   * queue and is no longer being sent: the cache takes the send's answer
   * as the run there allows (`Cache.saveMessages`), which takes it out of
   * the queue in the same write. Where a saved send that is shown stops
   * being sent (`finishSavedSend` leaves it marked; an older server's
   * answer and a send saved then deleted clear it themselves), so it is
   * never in the queue unmarked, where `nextToSend` could choose it again.
   */
  const leaveQueue = (key: ChannelKey, clientMessageId: string, message: PlacedMessage) =>
    Effect.andThen(
      cache.saveMessages(key, sentStretch(message)),
      updateState((current) => markSending(current, clientMessageId, false)),
    );

  /**
   * The saved sends waiting to be shown (`savedNotShown`) that the list now
   * shows leave the queue (`savedSendShown`): the load that brought the run
   * to them showed them, and a plain reply's open thread holds it. So do
   * those of a channel no longer on screen, which its next open loads. One
   * the list does not show yet stays shown as being sent until it does,
   * however many loads fail first: it is saved, and marked so, so it is
   * never sent again (`nextToSend` skips it).
   */
  const settleSavedSends: Effect.Effect<void> = Effect.gen(function* () {
    const current = yield* Ref.get(state);
    for (const [clientMessageId, saved] of savedNotShown) {
      if (!isOnScreen(current, saved.key) || savedSendShown(current, saved)) {
        savedNotShown.delete(clientMessageId);
        yield* leaveQueue(saved.key, clientMessageId, saved.message);
      }
    }
  });

  /**
   * The server answered the send of `entry` with its message deleted: a
   * try whose answer was lost saved it, and it was deleted since (maybe on
   * another computer), so the server saved nothing again. It was sent, and
   * is gone: it leaves the queue, nothing new shows, and a copy held
   * anywhere takes the deleted one (`withChangedMessagesIn`, the cache's
   * `saveChanges`), as a change read would.
   */
  const recordSavedAndDeleted = (key: ChannelKey, entry: UnsentMessage, message: Message) =>
    Effect.gen(function* () {
      yield* cache.saveChanges(key, [message], undefined);
      yield* cache.deleteUnsent(key.accountId, [entry.clientMessageId]);
      yield* updateState((current) =>
        markSending(
          withChangedMessagesIn(current, key, [message], undefined),
          entry.clientMessageId,
          false,
        ),
      );
    });

  /**
   * The server answered a call of the account, so it is reachable: it no
   * longer counts as offline for sending, and the retry timer stops (a
   * caller that still needs one sets it again after). Returns whether it
   * counted as offline.
   */
  const markReachable = (accountId: string) =>
    Effect.gen(function* () {
      const wasOffline = yield* Ref.modify(state, (current) => [
        current.offline.has(accountId),
        markOffline(current, accountId, false),
      ]);
      if (wasOffline) {
        failedTries.delete(accountId);
        yield* FiberMap.remove(retryTimers, accountId);
        yield* settleAndPublish;
      }
      return wasOffline;
    });

  /**
   * A call of the account with `token` succeeded, or `Accounts` confirmed
   * the token: a sign that the server answers that session's calls (see
   * `unexpectedAnswerCounts`).
   */
  const noteSuccess = (accountId: string, token: string) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis;
      const count = (successes.get(accountId)?.count ?? 0) + 1;
      successes.set(accountId, { count, token, at });
    });

  /**
   * A send with `session` succeeded (`noteSuccess`). For the session the
   * account holds now, the server takes the token for sending again:
   * whatever a 401 left on it (refused, resumed once, doubted:
   * `TokenDoubts`) is forgotten, so sending goes on by itself again, and
   * the window stops saying the sign-in is being checked. Only a send: a
   * load that succeeds while sends get 401 is the server disagreeing with
   * itself, which the doubts are there for; forgetting them then would
   * bring back the loop they stop.
   */
  const sendSucceeded = (session: SignedInSession) =>
    Effect.gen(function* () {
      yield* noteSuccess(session.accountId, session.token);
      if (!(yield* isCurrentSession(session))) {
        return;
      }
      // Read and written with no `yield*` between, so no other fiber's
      // change to the doubts is lost.
      const doubts = tokenWorked(tokenDoubts, session.token);
      const wasDoubted = doubts !== tokenDoubts;
      tokenDoubts = doubts;
      const wasRefused = yield* Ref.modify(state, (current) => {
        const next = confirmToken(current, session.token);
        return [next !== current, next] as const;
      });
      if (wasDoubted || wasRefused) {
        yield* settleAndPublish;
        yield* flushAccount(session.accountId, false);
      }
    });

  /**
   * A load or a send of the account got an answer, of any kind: when the
   * account counted as offline, every waiting message goes now, in every
   * channel whose loop is not running (while it did not count as offline,
   * the channels' loops are running already). A probe's channel is still
   * running when its own answer comes, so this starts the others.
   */
  const serverAnswered = (accountId: string) =>
    Effect.gen(function* () {
      if (yield* markReachable(accountId)) {
        yield* flushAccount(accountId, false);
      }
      yield* tellReachable(accountId);
    });

  /**
   * A send of the account must be tried again later: one timer tries again
   * after a pause that grows with each failed try in a row
   * (`sendRetryPause`). With `offline`, the server could not be reached:
   * the account counts as offline, and the window says so. A timer already
   * set is left as it is, so channels failing together count as one try.
   * The timer only starts a flush, in its own fiber: stopping the timer
   * never stops a send.
   */
  const scheduleRetry = (accountId: string, offline: boolean) =>
    Effect.gen(function* () {
      if (offline) {
        yield* updateState((current) => markOffline(current, accountId, true));
      }
      if (yield* FiberMap.has(retryTimers, accountId)) {
        return;
      }
      const failures = (failedTries.get(accountId) ?? 0) + 1;
      failedTries.set(accountId, failures);
      yield* FiberMap.run(
        retryTimers,
        accountId,
        Effect.sleep(sendRetryPause(failures)).pipe(
          Effect.andThen(Effect.forkIn(flushAccount(accountId, false), scope)),
        ),
        { onlyIfMissing: true },
      );
    });

  /** Whether sending is paused in `key`'s workspace (`sendPauses.ts`). */
  const isPaused = (key: { readonly accountId: string; readonly workspaceId: string }) =>
    sendPauses.isPaused(key.accountId, key.workspaceId);

  /**
   * Sends in the workspace kept getting answers the app does not expect,
   * with none succeeding there meanwhile (see the top of `sendQueue.ts`):
   * sending pauses there, every message keeping its place and its waiting
   * state, and the window shows one notice. A timer then tries one message
   * now and then (`schedulePausedProbe`). Pausing a workspace already
   * paused changes nothing.
   */
  const pauseSending = (accountId: string, workspaceId: string) =>
    Effect.gen(function* () {
      if (!sendPauses.pause(accountId, workspaceId)) {
        return;
      }
      yield* settleAndPublish;
      yield* schedulePausedProbe(accountId, workspaceId, false);
    });

  /**
   * Stops the timer of the paused workspace's tries, without waiting for
   * it (this can run inside another service's change, or inside the try
   * the timer started).
   */
  const stopPauseTimer = (accountId: string, workspaceId: string) =>
    Effect.gen(function* () {
      const timer = yield* FiberMap.get(pauseTimers, pauseTimerKey(accountId, workspaceId));
      if (Option.isSome(timer)) {
        yield* Effect.forkIn(Fiber.interrupt(timer.value), scope);
      }
    });

  /**
   * Ends the pause of sending in `workspaceId` of the account, if it was
   * paused, and says whether it was. It only ends it: whoever calls starts
   * sending as they mean to. The state changes before the timer is
   * stopped, so nothing in between can find the pause still on.
   */
  const endPause = (accountId: string, workspaceId: string) =>
    Effect.gen(function* () {
      if (!sendPauses.end(accountId, workspaceId)) {
        return false;
      }
      yield* settleAndPublish;
      yield* stopPauseTimer(accountId, workspaceId);
      return true;
    });

  /**
   * Sets the timer of a paused workspace's next try, after a pause that
   * grows with each try in a row (`nextProbePause`). A timer already set
   * is left as it is, unless `replacing`: the timer's own try sets the
   * next while it is still finishing, so it replaces itself.
   */
  const schedulePausedProbe = (
    accountId: string,
    workspaceId: string,
    replacing: boolean,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const key = pauseTimerKey(accountId, workspaceId);
      if (
        !sendPauses.isPaused(accountId, workspaceId) ||
        (!replacing && (yield* FiberMap.has(pauseTimers, key)))
      ) {
        return;
      }
      const pause = sendPauses.nextProbePause(accountId, workspaceId);
      yield* FiberMap.run(
        pauseTimers,
        key,
        Effect.sleep(pause).pipe(
          // The try runs apart, so stopping this timer never stops it.
          Effect.andThen(
            Effect.forkIn(
              Effect.andThen(
                probePaused(accountId, workspaceId),
                schedulePausedProbe(accountId, workspaceId, true),
              ),
              scope,
            ),
          ),
        ),
      );
    });

  /**
   * A paused workspace's try: the next message of one of its channels with
   * one waiting, a different channel each time (`chooseNext`), which
   * `flushAccount` starts as any channel (`mayFlush`) and `drainChannel`
   * lets send once (`takeStart`). Its success ends the pause, and its
   * channel goes on. None while a channel of the workspace is sending
   * already. With nothing left to send there, the pause ends.
   */
  const probePaused = (accountId: string, workspaceId: string) =>
    Effect.gen(function* () {
      if (!sendPauses.isPaused(accountId, workspaceId)) {
        return;
      }
      const waiting = channelsWaitingIn(
        yield* cache.unsentMessages(accountId),
        accountId,
        workspaceId,
        new Set(savedNotShown.keys()),
      );
      if (waiting.length === 0) {
        yield* endPause(accountId, workspaceId);
        return;
      }
      const running = draining.get(accountId) ?? new Set<string>();
      if (waiting.some((key) => running.has(slotOf(key)))) {
        return;
      }
      const key = sendPauses.chooseNext(accountId, workspaceId, waiting);
      if (key !== undefined && !(yield* flushAccount(accountId, false, key))) {
        // Nothing started it (no session, the queue unread, offline with
        // another loop running): the next try chooses again.
        sendPauses.clearChoice(accountId, workspaceId);
      }
    });

  /**
   * Ends the pauses where nothing waits any more (the person deleted the
   * waiting messages, say), so the view and the state agree. Runs on every
   * change of a queue.
   */
  const endEmptyPauses = Effect.gen(function* () {
    for (const [accountId, workspaceId] of sendPauses.pausedAll()) {
      const waiting = channelsWaitingIn(
        yield* cache.unsentMessages(accountId),
        accountId,
        workspaceId,
        new Set(savedNotShown.keys()),
      );
      if (waiting.length === 0) {
        yield* endPause(accountId, workspaceId);
      }
    }
  });

  /**
   * The account's file may hold unsent messages this run could not read
   * yet: one timer tries the account again (`flushAccount` reads the file
   * again) after a pause that grows with each try, counted apart from the
   * failed sends (`failedTries`), so this wait never lengthens the pause
   * after the next failed send. A timer already set is left as it is.
   */
  const waitForQueueRead = (accountId: string) =>
    Effect.gen(function* () {
      if (yield* FiberMap.has(unreadTimers, accountId)) {
        return;
      }
      const tries = (unreadTries.get(accountId) ?? 0) + 1;
      unreadTries.set(accountId, tries);
      yield* FiberMap.run(
        unreadTimers,
        accountId,
        Effect.sleep(sendRetryPause(tries)).pipe(
          Effect.andThen(Effect.forkIn(flushAccount(accountId, false), scope)),
        ),
        { onlyIfMissing: true },
      );
    });

  /**
   * The server said, to the send of `entry`, that its channel, or its
   * whole workspace, is gone for the person: the message, and every other
   * one there that is not gone yet, waiting or not sent for another
   * reason, is marked gone (the cache does that for the rest when it takes
   * the channel or workspace away: `withGone`), so none is sent only to be
   * refused too. It is taken away as a load would, quietly: the one notice
   * says what is gone and how many messages were not sent, and the window
   * offers the "Messages not sent" dialog beside it.
   */
  const refuseAllIn = (
    key: ChannelKey,
    entry: UnsentMessage,
    gone: "channel" | "workspace",
    session: SignedInSession,
  ) =>
    Effect.gen(function* () {
      const count = notGoneCountIn(
        yield* cache.unsentMessages(key.accountId),
        key.workspaceId,
        gone === "channel" ? key.channelId : undefined,
      );
      // At once, so this channel's loop goes no further with it.
      yield* cache.setUnsentStatus(key.accountId, entry.clientMessageId, "not-sent", "gone");
      const name = gone === "channel" ? entry.channelName : entry.workspaceName;
      yield* updateState((current) => ({
        ...(gone === "channel"
          ? forgetChannel(current, key)
          : forgetWorkspace(current, key.accountId, key.workspaceId)),
        notice: goneNotice(Math.max(count, 1), gone, name),
      }));
      if (gone === "workspace") {
        yield* stopCachedPasses((passKey) => passKey === `${key.accountId} ${key.workspaceId}`);
      }
      yield* gone === "channel"
        ? channels.channelGone(session, key.workspaceId, key.channelId, { quiet: true })
        : channels.workspaceGone(session, key.workspaceId, { quiet: true });
    });

  /**
   * Sends one queued message with `session` and records the answer. The
   * caller has marked it as being sent (`drainChannel`). Returns
   * `answered` when the server answered for good (saved or not sent: the
   * channel's next message may go), `offline` when it could not be
   * reached, `later` for an answer to try again later, and `stopped` when
   * the session cannot send (401).
   */
  const sendOne = (
    key: ChannelKey,
    entry: UnsentMessage,
    session: SignedInSession,
    byPerson: boolean,
  ): Effect.Effect<"answered" | Exclude<DrainEnd, "done">> =>
    Effect.gen(function* () {
      const { clientMessageId } = entry;
      const answer = yield* server
        .sendMessage(session.token, key.workspaceId, key.channelId, {
          clientMessageId,
          text: entry.text,
          ...(entry.reply === null
            ? {}
            : {
                parentMessageId: entry.reply.parentMessageId,
                alsoInChannel: entry.reply.alsoInChannel,
              }),
          // The same files at every try: they wait on the server, ready.
          ...(entry.files === undefined || entry.files.length === 0
            ? {}
            : { fileIds: entry.files.map((file) => file.id) }),
        })
        .pipe(Effect.result);
      // Whether this send was the person's Try again: only its own answer says.
      const askedNow = askedByPerson.delete(clientMessageId);
      if (Result.isSuccess(answer)) {
        unexpectedAnswers.delete(clientMessageId);
        failedOnce.delete(clientMessageId);
        const { message, latestPosition } = answer.success;
        if (message.deletedAt !== undefined && message.deletedAt !== null) {
          yield* recordSavedAndDeleted(key, entry, message);
        } else {
          yield* recordSaved(key, entry, session.token, message, latestPosition);
          // A conversation moves to the top of the list at once, as for
          // anyone's message (`Channels.bumpConversation`).
          yield* channels.bumpConversation(key, message.sequence);
        }
        // Sends work in the workspace: a pause there ends, and its tries'
        // count starts again.
        sendPauses.noteSuccess(key.accountId, key.workspaceId);
        const wasPaused = yield* endPause(key.accountId, key.workspaceId);
        yield* sendSucceeded(session);
        yield* serverAnswered(key.accountId);
        if (wasPaused) {
          yield* flushAccount(key.accountId, false);
        }
        return "answered";
      }
      const failure = answer.failure;
      yield* Effect.logWarning(`Sending a message failed: ${describeFailure(failure)}`);
      // From now on the person may delete it while it waits (`canDeleteUnsent`).
      failedOnce.add(clientMessageId);
      const outcome = classifySendFailure(failure);
      const sendEnded = updateState((current) => markSending(current, clientMessageId, false));
      if (outcome.kind === "keep-waiting") {
        // The server is down or busy: says nothing against this message.
        unexpectedAnswers.delete(clientMessageId);
        yield* sendEnded;
        yield* scheduleRetry(key.accountId, true);
        return "offline";
      }
      if (outcome.kind === "unexpected") {
        // It counts against the message only while the server answers
        // other calls of this session (`unexpectedAnswerCounts`), or when
        // the person asked with Try again.
        const now = yield* Clock.currentTimeMillis;
        const success = successes.get(key.accountId);
        const ofSession = success?.token === session.token ? success : undefined;
        const recentSuccess = succeededRecently(ofSession?.at, now);
        const successesNow = ofSession?.count ?? 0;
        const previous = unexpectedAnswers.get(clientMessageId);
        const counted = unexpectedAnswerCounts({
          byPerson: askedNow,
          recentSuccess,
          previous,
          successesNow,
        });
        const answers = (previous?.count ?? 0) + (counted ? 1 : 0);
        // The workspace's sends that had succeeded at this message's first
        // answer that counted: one since says the message is the problem.
        const sendsAtFirst = sendPauses.noteUnexpected(
          key.accountId,
          key.workspaceId,
          previous !== undefined && previous.count > 0 ? previous.sendsAtFirst : undefined,
        );
        unexpectedAnswers.set(clientMessageId, {
          count: answers,
          successesThen: successesNow,
          sendsAtFirst,
        });
        if (!counted) {
          // Nothing else of the session succeeded recently, or since its
          // last one: as far as the app can tell the server is failing,
          // not this message, so it is treated as down (the offline probe,
          // the growing pause). The account counts as offline only with
          // no recent success, which a counted answer would have had.
          yield* sendEnded;
          yield* scheduleRetry(key.accountId, !recentSuccess);
          return "offline";
        }
        // The server answered, so it is reachable: the account's other
        // channels go now if it counted as offline. But not as the app
        // expects: a few may pass; more, and either this message is the
        // problem (another send of its workspace succeeded since its first
        // one: it is not sent, so it stops holding up its channel), or the
        // send route is (none did: sending pauses in the workspace, the
        // message still waiting, `pauseSending`). The person's Try again
        // is answered at once: they are waiting for it. The retry this
        // channel needs is set after, since being reachable stops the timer.
        yield* serverAnswered(key.accountId);
        const messageProblem =
          answers >= maxUnexpectedAnswers &&
          sendPauses.limitReached(key.accountId, key.workspaceId, sendsAtFirst) === "not-sent";
        if (askedNow || messageProblem) {
          unexpectedAnswers.delete(clientMessageId);
          yield* cache.setUnsentStatus(key.accountId, clientMessageId, "not-sent", "not-done");
          yield* sendEnded;
          return "answered";
        }
        if (answers < maxUnexpectedAnswers && !isPaused(key)) {
          yield* sendEnded;
          yield* scheduleRetry(key.accountId, false);
          return "later";
        }
        yield* sendEnded;
        yield* pauseSending(key.accountId, key.workspaceId);
        return "paused";
      }
      if (outcome.kind === "sign-in") {
        // `Accounts` decides what the 401 means; the message waits for it.
        // A token `Accounts` confirmed once after a 401 is refused again:
        // asked again only when the person sends (see `TokenDoubts`).
        const refusal = refusedOnSend(tokenDoubts, session.token);
        tokenDoubts = refusal.doubts;
        const { doubted } = refusal;
        yield* updateState((current) =>
          refuseToken(markSending(current, clientMessageId, false), session.token),
        );
        if (!doubted || byPerson) {
          yield* checkAccountsLater;
        }
        return "stopped";
      }
      if (outcome.gone !== undefined && !(yield* isCurrentSession(session))) {
        // Sent with a token the account no longer holds (a new sign-in
        // meanwhile): it says nothing about the newer session, which sends
        // the message again.
        yield* sendEnded;
        return "answered";
      }
      unexpectedAnswers.delete(clientMessageId);
      if (outcome.gone !== undefined) {
        yield* refuseAllIn(key, entry, outcome.gone, session);
      } else {
        yield* cache.setUnsentStatus(key.accountId, clientMessageId, "not-sent", outcome.problem);
      }
      yield* sendEnded;
      if (outcome.problem === "not-in-channel") {
        // The person is not in the channel (any more): the channels view
        // learns it, and the window offers Join.
        yield* channels.refresh;
      }
      yield* serverAnswered(key.accountId);
      return "answered";
    });

  /**
   * Sends the channel's waiting messages, one at a time in the order
   * written, until none is left, the server cannot be reached, the
   * account cannot send, or sending is paused in its workspace. Each turn
   * reads the queue again, so a message written meanwhile, or sent again
   * with Try again, takes its turn. In a paused workspace, only a try's
   * channel sends, one message (`sendPauses.takeStart`, `probePaused`); it
   * goes on once that ended the pause.
   */
  const drainChannel = (key: ChannelKey, byPerson: boolean): Effect.Effect<DrainEnd> =>
    Effect.gen(function* () {
      while (true) {
        if (!sendPauses.takeStart(key.accountId, key.workspaceId, key.channelId)) {
          return "paused";
        }
        const session = yield* sendingSession(key.accountId, byPerson);
        if (session === undefined) {
          return "stopped";
        }
        // Chosen and marked as being sent under the lock Delete takes, so
        // a message is never deleted as its send starts.
        const next = yield* Effect.gen(function* () {
          const queue = yield* cache.unsentMessages(key.accountId);
          const chosen = nextToSend(
            queue,
            key,
            (yield* Ref.get(state)).sending,
            new Set(savedNotShown.keys()),
          );
          if (chosen !== undefined) {
            yield* updateState((current) => markSending(current, chosen.clientMessageId, true));
          }
          return chosen;
        }).pipe(Semaphore.withPermit(sendStartLock));
        if (next === undefined) {
          return "done";
        }
        const end = yield* sendOne(key, next, session, byPerson);
        if (end !== "answered") {
          return end;
        }
      }
    });

  /**
   * Starts sending the account's waiting messages: a loop per channel with
   * one waiting (`drainChannel`), unless one runs already. While the
   * account is offline, only one channel tries (a probe, a different one
   * each time: `probeChannel`), and only when no loop runs: its answer
   * sends the rest (`serverAnswered`). It does not wait for the server.
   *
   * Who calls it, and why:
   *
   * - the person (a send, Try again, the window's focus): `tryNow`, which
   *   may use a token the server refused (`byPerson`) and starts the
   *   pause again from the shortest;
   * - the live connection opened or passed a check: `connectionReturned`;
   * - a load or a send got an answer while the account was offline:
   *   `serverAnswered`;
   * - the accounts changed (start-up, a sign-in, an account confirmed
   *   again): `accountsChanged`;
   * - the retry timer: `scheduleRetry`;
   * - sending paused in a workspace ended (a send there succeeded, Retry
   *   all), or a paused workspace's try: `probePaused`.
   *
   * A workspace whose sending is paused is left out, but for its try's
   * channel (`sendPauses.mayFlush`).
   *
   * Says whether `preferred`'s loop runs after it (started now, or
   * already), so a try or a Try again that did not start can be undone.
   */
  const flushAccount = (
    accountId: string,
    byPerson: boolean,
    preferred?: ChannelKey,
  ): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const running = draining.get(accountId) ?? new Set<string>();
      const runsPreferred = () => preferred !== undefined && running.has(slotOf(preferred));
      const queue = yield* cache.unsentMessages(accountId);
      if ((yield* sendingSession(accountId, byPerson)) === undefined) {
        return runsPreferred();
      }
      if (yield* cache.queueUnread(accountId)) {
        // The file may hold older messages this run could not read yet (it
        // was busy): sending a newer one first would break the order of
        // its channel. Tried again, the file read again, after a pause.
        yield* waitForQueueRead(accountId);
        return runsPreferred();
      }
      unreadTries.delete(accountId);
      yield* FiberMap.remove(unreadTimers, accountId);
      const waiting = channelsWaiting(queue).filter(
        (key) =>
          !running.has(slotOf(key)) &&
          sendPauses.mayFlush(key.accountId, key.workspaceId, key.channelId),
      );
      if (waiting.length === 0) {
        return runsPreferred();
      }
      let toStart: ReadonlyArray<ChannelKey> = waiting;
      if ((yield* Ref.get(state)).offline.has(accountId)) {
        // The channel the person just acted in goes first; otherwise the
        // channels take turns.
        const turn = probeTurns.get(accountId) ?? 0;
        const wanted = waiting.find(
          (key) => preferred !== undefined && isSameChannel(key, preferred),
        );
        const probe = running.size > 0 ? undefined : (wanted ?? probeChannel(waiting, turn));
        if (probe !== undefined && wanted === undefined) {
          probeTurns.set(accountId, turn + 1);
        }
        toStart = probe === undefined ? [] : [probe];
      }
      for (const key of toStart) {
        // Marked and started in one step that cannot be interrupted, so a
        // channel is never left marked with no loop to clear it.
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            running.add(slotOf(key));
            draining.set(accountId, running);
            yield* Effect.forkIn(runDrain(key, byPerson), scope);
          }),
        );
      }
      return runsPreferred();
    });

  /** Takes the channel's loop out of `draining`. */
  const loopEnded = (key: ChannelKey) =>
    Effect.sync(() => {
      const running = draining.get(key.accountId);
      running?.delete(slotOf(key));
      if (running?.size === 0) {
        draining.delete(key.accountId);
      }
    });

  /**
   * One channel's loop, then: when it ended with nothing left, a message
   * written just as it ended (after its last look at the queue) is not left
   * behind; otherwise the retry timer, or what stopped it, takes over.
   */
  const runDrain = (key: ChannelKey, byPerson: boolean) =>
    drainChannel(key, byPerson).pipe(
      Effect.ensuring(loopEnded(key)),
      Effect.flatMap((end) =>
        end === "done"
          ? Effect.gen(function* () {
              const queue = yield* cache.unsentMessages(key.accountId);
              if (
                nextToSend(
                  queue,
                  key,
                  (yield* Ref.get(state)).sending,
                  new Set(savedNotShown.keys()),
                ) !== undefined
              ) {
                yield* flushAccount(key.accountId, byPerson);
              }
            })
          : Effect.void,
      ),
    );

  /**
   * Tries the account's waiting messages now, as the person asked (a send,
   * Try again, the window's focus): the pause starts again from the
   * shortest, and `preferred`, the channel they acted in, goes first.
   */
  const tryNow = (accountId: string, preferred?: ChannelKey) =>
    Effect.gen(function* () {
      failedTries.delete(accountId);
      yield* FiberMap.remove(retryTimers, accountId);
      return yield* flushAccount(accountId, true, preferred);
    });

  /**
   * The live connection to the server is back for the account (it opened,
   * or passed a check, and the server answered): no longer offline, and
   * every waiting message goes, also those an earlier run left.
   */
  const connectionReturned = (accountId: string) =>
    Effect.gen(function* () {
      yield* markReachable(accountId);
      yield* flushAccount(accountId, false);
      // Each paused workspace tries one message now: it stays paused.
      for (const workspaceId of sendPauses.pausedIn(accountId)) {
        yield* probePaused(accountId, workspaceId);
      }
      yield* tellReachable(accountId);
    });

  /**
   * The queued message `clientMessageId` of `key`, if the window may act
   * on it: it must be in the channel on screen. Logs when it is not.
   */
  const queuedOnScreen = (key: ChannelKey, clientMessageId: string, what: string) =>
    Effect.gen(function* () {
      if (!(yield* onScreenOrLog(key, what))) {
        return undefined;
      }
      const entry = (yield* cache.unsentMessages(key.accountId)).find(
        (candidate) =>
          candidate.clientMessageId === clientMessageId && isSameChannel(candidate, key),
      );
      if (entry === undefined) {
        // Usually it was saved, or deleted, just before the click arrived.
        yield* Effect.logInfo(
          `The window asked to ${what}, but no such message is queued in that channel; nothing was done.`,
        );
      }
      return entry;
    });

  /**
   * Checks a send to `key` (with `reply`, a reply in the thread open there)
   * as the person presses Send, and reads what the queued message keeps
   * then (`PreparedSend`); or answers why nothing may be queued: the
   * channel is no longer on screen, the thread no longer open, or the
   * queue is at a cap (`sendQueue.ts`).
   */
  const prepareSend = (
    key: ChannelKey,
    reply: SendReplyRequest | null,
  ): Effect.Effect<PreparedSend | Exclude<MessageSendOutcome, "queued" | "not-valid">> =>
    Effect.gen(function* () {
      if (!(yield* onScreenOrLog(key, "send a message"))) {
        return "not-on-screen";
      }
      const current = yield* Ref.get(state);
      if (reply !== null && !isThreadOpen(current, key, reply.parentMessageId)) {
        yield* Effect.logWarning(
          "The window sent a reply in a thread that is not open; nothing was done.",
        );
        return "not-on-screen";
      }
      if (queueFull(yield* cache.unsentMessages(key.accountId), key) !== null) {
        // The text box stops at the caps itself and says why; this is the
        // backstop.
        yield* Effect.logWarning(
          "The window sent a message past the queue's cap; nothing was done.",
        );
        return "queue-full";
      }
      const names = yield* channels.namesOf(key);
      return {
        // The three fields alone: a caller's place may carry more (a
        // draft's `parentMessageId`), which must not reach the queue.
        key: { accountId: key.accountId, workspaceId: key.workspaceId, channelId: key.channelId },
        workspaceName: names?.workspaceName ?? "",
        channelName: names?.channelName ?? "",
        reply: reply === null ? null : { ...reply, ...parentExcerptOf(current) },
      };
    });

  /**
   * Puts a message `prepareSend` checked at the end of the send queue, with
   * `files` (already ready on the server), and starts sending it; whether
   * its channel is still on screen or not: it was when the person pressed
   * Send. Checks the queue's caps again, which a wait may have filled.
   */
  const queuePrepared = (
    prepared: PreparedSend,
    clientMessageId: string,
    text: string,
    files: ReadonlyArray<MessageFile>,
  ): Effect.Effect<"queued" | "queue-full"> =>
    Effect.gen(function* () {
      const { key } = prepared;
      if (queueFull(yield* cache.unsentMessages(key.accountId), key) !== null) {
        return "queue-full";
      }
      // The window hears of it from the cache (`followUnsent`).
      yield* cache.queueUnsent({
        ...key,
        clientMessageId,
        text,
        status: "waiting",
        problem: null,
        workspaceName: prepared.workspaceName,
        channelName: prepared.channelName,
        reply: prepared.reply,
        ...(files.length === 0 ? {} : { files }),
      });
      yield* tryNow(key.accountId, key);
      return "queued";
    });

  const send = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    text: string,
    reply: SendReplyRequest | null,
  ): Effect.Effect<MessageSendOutcome> =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const prepared = yield* prepareSend({ accountId, workspaceId, channelId }, reply);
      if (typeof prepared === "string") {
        return prepared;
      }
      // The main process makes the id, never the window: it is what keeps a
      // message from being saved twice, however often it is sent.
      const clientMessageId = yield* Effect.sync(() => crypto.randomUUID());
      return yield* queuePrepared(prepared, clientMessageId, text, []);
    });

  const retryUnsent = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    clientMessageId: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      // From its channel on screen, or from "Messages not sent" where that
      // offers Try again (`notSentListingOf`).
      const list = yield* channels.listOnScreen;
      const outOfList = (yield* cache.unsentMessages(accountId)).find(
        (candidate) =>
          candidate.clientMessageId === clientMessageId &&
          isSameChannel(candidate, key) &&
          notSentListingOf(candidate, list)?.canTryAgain === true,
      );
      const entry =
        outOfList ?? (yield* queuedOnScreen(key, clientMessageId, "send a message again"));
      if (entry === undefined || !canTryAgainUnsent(entry)) {
        // Not sent for a reason a try would meet again: Delete only.
        return;
      }
      // The same message with the same id: the server saves it at most
      // once. The person asked, so its unexpected answers start again, and
      // the answer to this try counts whatever else succeeded.
      unexpectedAnswers.delete(clientMessageId);
      askedByPerson.add(clientMessageId);
      yield* cache.setUnsentStatus(accountId, clientMessageId, "waiting", null);
      // In a paused workspace its channel is the next try's, in the
      // channel's order (an older message waiting there goes first), and
      // only a success ends the pause.
      sendPauses.choose(accountId, workspaceId, channelId);
      if (!(yield* tryNow(accountId, key))) {
        // Nothing started its channel (no session, the queue unread,
        // offline with another loop running): it waits, as the others do.
        sendPauses.clearChoice(accountId, workspaceId);
        askedByPerson.delete(clientMessageId);
      }
    });

  const retryAllUnsent = (accountId: string, workspaceId: string, channelId: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "send every waiting message again"))) {
        return;
      }
      // Each waiting channel's first message counts as asked by the
      // person: one the server still fails is "Not sent" at once, so the
      // messages behind it go, and the person sees which one it is.
      const queue = yield* cache.unsentMessages(accountId);
      const { sending } = yield* Ref.get(state);
      const saved = new Set(savedNotShown.keys());
      const heads: Array<{ channel: ChannelKey; clientMessageId: string }> = [];
      for (const waiting of channelsWaitingIn(queue, accountId, workspaceId, saved)) {
        const head = nextToSend(queue, waiting, sending, saved);
        if (head !== undefined) {
          askedByPerson.add(head.clientMessageId);
          heads.push({ channel: waiting, clientMessageId: head.clientMessageId });
        }
      }
      // The pause ends; its tries' count is kept.
      yield* endPause(accountId, workspaceId);
      yield* tryNow(accountId, key);
      // A channel the try did not start (no session, the queue unread,
      // offline with another loop running) waits as the others do: its
      // first message's later automatic try is not the person's.
      const running = draining.get(accountId);
      for (const head of heads) {
        if (running?.has(slotOf(head.channel)) !== true) {
          askedByPerson.delete(head.clientMessageId);
        }
      }
    });

  const deleteUnsent = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    clientMessageId: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      // Checked and deleted under the lock a send's start takes, so no
      // send starts for it in between (`drainChannel`).
      const deletedWaiting = yield* Effect.gen(function* () {
        const entry = yield* queuedOnScreen(key, clientMessageId, "delete an unsent message");
        if (entry === undefined) {
          return false;
        }
        // Not one being sent: the server may save it all the same. Nor one
        // waiting that has not failed a try yet (`canDeleteUnsent`).
        if (!canDeleteUnsent(entry, (yield* Ref.get(state)).sending, failedOnce)) {
          yield* Effect.logInfo(
            "The window asked to delete an unsent message that may not be deleted now; nothing was done.",
          );
          return false;
        }
        yield* cache.deleteUnsent(accountId, [clientMessageId]);
        return entry.status === "waiting";
      }).pipe(Semaphore.withPermit(sendStartLock));
      if (deletedWaiting) {
        // It may have held up its channel: the ones after it go now.
        yield* tryNow(accountId, key);
      }
    });

  const deleteGone = (accountId: string, clientMessageIds: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const listed = (yield* accounts.view).accounts.find((account) => account.id === accountId);
      if (listed === undefined || listed.status === "signed-out") {
        // A queue kept for an account that lost its sign-in is not shown,
        // so it is not deleted from here either.
        yield* Effect.logWarning(
          "The window asked to delete messages of an account that is not shown; nothing was done.",
        );
        return;
      }
      const asked = new Set(clientMessageIds);
      // Read, checked and deleted under the lock a send's start takes, so
      // no send starts for one of them in between (`drainChannel`).
      yield* Effect.gen(function* () {
        const list = yield* channels.listOnScreen;
        const deletable = (yield* cache.unsentMessages(accountId))
          .filter(
            (entry) =>
              asked.has(entry.clientMessageId) && notSentListingOf(entry, list) !== undefined,
          )
          .map((entry) => entry.clientMessageId);
        if (deletable.length < asked.size) {
          // Usually sent again with Try again, or deleted, just before.
          yield* Effect.logInfo(
            'The window asked to delete messages that "Messages not sent" does not list; those were left alone.',
          );
        }
        if (deletable.length > 0) {
          yield* cache.deleteUnsent(accountId, deletable);
        }
      }).pipe(Semaphore.withPermit(sendStartLock));
    });

  /** A new edit request's id (`editId`, see the top of `messageEdits.ts`). */
  const newEditId = Effect.sync(() => crypto.randomUUID());

  /**
   * Records the answer to the edit `sent` (`finishEdit`), with the message
   * as saved when there is one, and returns the newer text to send next,
   * with an id of its own.
   */
  const finish = (sent: EditRequest, outcome: EditOutcome, message?: Message) =>
    Effect.flatMap(newEditId, (editId) =>
      modifyState((current) => {
        const [again, edits] = finishEdit(current.edits, sent, outcome, editId);
        const shown =
          message === undefined
            ? current
            : withChangedMessagesIn(current, sent.key, [message], editCovers(message));
        return [again, { ...shown, edits }] as const;
      }),
    );

  /**
   * What a failed edit or delete of `key` with `token` (`outcome`, as
   * `classifyMessageChangeFailure` reads it) does besides ending it: no
   * connection marks the account offline until something answers, as
   * after a send that got no answer; any other refusal is an answer; a 401
   * stops the token until `Accounts`, which decides what it means, checks
   * it again. A message or place gone is each caller's own.
   */
  const noteChangeFailure = (
    key: ChannelKey,
    token: string,
    outcome: { readonly kind: string; readonly problem?: string },
  ) =>
    Effect.gen(function* () {
      if (outcome.kind === "failed") {
        if (outcome.problem === "offline") {
          yield* updateState((current) => markOffline(current, key.accountId, true));
        } else {
          yield* serverAnswered(key.accountId);
        }
      } else if (outcome.kind === "sign-in") {
        yield* updateState((current) => refuseToken(current, token));
        yield* checkAccountsLater;
      }
    });

  /**
   * Sends the edit `request`, and each newer text that waited behind it,
   * one at a time (`finishEdit`), and records each answer. It runs apart
   * from the window's call, which answers at once with the edit `saving`.
   * Its answers apply wherever the window is meanwhile: the cache takes
   * the message as saved, and so does the state while its channel is on
   * screen (`withChangedMessagesIn`); what the edit's channel knows of its
   * changes moves with no request when nothing else changed between. A
   * refusal that says a channel or workspace is gone counts only while
   * its token is still the account's (`repairAfter`). Then the changes are
   * caught up: none were while the edit was out (`startChangeCatchUp`).
   */
  /**
   * Sends `first`, then each request its answer hands on, one at a time:
   * the one rule of the edit's and the reaction's loop, where a newer text
   * or press waits behind the request out (`finishEdit`,
   * `finishReaction`). Each request goes with the account's sending
   * session; with none the server would take, it ends as with no
   * connection (`offline`). A success is noted for the token and the
   * account (`noteSuccess`, `serverAnswered`) after `saved` records it.
   * What each answer does is the caller's: each step returns the next
   * request, if any.
   */
  const sendInTurn = <Request extends { readonly key: ChannelKey }, Answer, Failure>(
    first: Request,
    steps: {
      readonly send: (token: string, sent: Request) => Effect.Effect<Answer, Failure>;
      readonly offline: (sent: Request) => Effect.Effect<Request | undefined>;
      readonly saved: (sent: Request, answer: Answer) => Effect.Effect<Request | undefined>;
      readonly failed: (
        sent: Request,
        token: string,
        failure: Failure,
      ) => Effect.Effect<Request | undefined>;
    },
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      let next: Request | undefined = first;
      while (next !== undefined) {
        const sent: Request = next;
        const session = yield* sendingSession(sent.key.accountId, true);
        if (session === undefined) {
          next = yield* steps.offline(sent);
          continue;
        }
        const answer = yield* steps.send(session.token, sent).pipe(Effect.result);
        if (Result.isSuccess(answer)) {
          next = yield* steps.saved(sent, answer.success);
          yield* noteSuccess(sent.key.accountId, session.token);
          yield* serverAnswered(sent.key.accountId);
          continue;
        }
        next = yield* steps.failed(sent, session.token, answer.failure);
      }
    });

  /** What a failed edit `sent`, made with `token`, does, and the newer text to send next. */
  const editFailed = (sent: EditRequest, token: string, failure: EditMessageFailure) =>
    Effect.gen(function* () {
      const { key } = sent;
      yield* Effect.logWarning(`Editing a message failed: ${describeFailure(failure)}`);
      const outcome = classifyEditFailure(failure);
      yield* noteChangeFailure(key, token, outcome);
      switch (outcome.kind) {
        case "failed":
          return yield* finish(sent, outcome);
        case "sign-in":
          return yield* finish(sent, { kind: "failed", problem: "sign-in" });
        case "gone": {
          // The message is no longer there (deleted meanwhile): the edit
          // ends, and the channel is read again, so what changed shows.
          const next = yield* finish(sent, { kind: "gone" });
          yield* setNotice(notices.editedMessageGone);
          if (isOnScreen(yield* Ref.get(state), key)) {
            yield* Effect.forkIn(checkForNewer, scope);
          }
          return next;
        }
      }
      // `place-gone`: the channel or workspace is gone for the person.
      const next = yield* finish(sent, { kind: "gone" });
      yield* repairAfter(key, token, failure);
      return next;
    });

  const runEdit = (request: EditRequest): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* sendInTurn(request, {
        send: (token, sent) =>
          server.editMessage(
            token,
            sent.key.workspaceId,
            sent.key.channelId,
            sent.messageId,
            sent.text,
            sent.editId,
          ),
        // No session the server would take: as with no connection.
        offline: (sent) => finish(sent, { kind: "failed", problem: "offline" }),
        saved: (sent, { message }) =>
          Effect.andThen(
            cache.saveChanges(sent.key, [message], editCovers(message)),
            finish(sent, { kind: "saved" }, message),
          ),
        failed: editFailed,
      });
      // A delete of the message asked meanwhile waited for this edit: it
      // goes now (`startWaitingDelete`).
      const waiting = yield* modifyState((current) =>
        applyDeleteStep(
          current,
          startWaitingDelete(current.deletes, current.edits, request.key, request.messageId),
        ),
      );
      if (waiting !== undefined) {
        yield* runDelete(waiting);
        return;
      }
      yield* catchUpChanges;
    });

  /** Records the answer to the delete `sent` (`finishDelete`), and what else `then` does to the state. */
  const finishDeleting = (
    sent: DeleteRequest,
    outcome: DeleteOutcome,
    then: (current: MessagesState) => MessagesState = (current) => current,
  ) =>
    updateState((current) =>
      then({ ...current, deletes: finishDelete(current.deletes, sent, outcome) }),
    );

  /**
   * Sends the delete `request` and records the answer (`messageDeletes.ts`).
   * It runs apart from the window's call, which answers at once with the
   * delete `deleting`. Its answer applies wherever the window is meanwhile:
   * the cache takes the rows it changed, and so does the state while its
   * channel is on screen (`withChangedMessagesIn`), in the same change that
   * ends the delete, so the message leaves (or shows deleted) as the
   * delete leaves. What the channel knows of its changes moves with no
   * request when nothing else changed between. A message already gone
   * (404) counts as deleted: it leaves now if it would be dropped, and
   * the changes are caught up to learn the rest. A refusal that says a
   * channel or workspace is gone counts only while its token is still the
   * account's (`repairAfter`). Then the changes are caught up: none were
   * while the delete was out (`startChangeCatchUp`).
   */
  const runDelete = (request: DeleteRequest): Effect.Effect<void> =>
    Effect.gen(function* () {
      const { key } = request;
      const session = yield* sendingSession(key.accountId, true);
      if (session === undefined) {
        // No session the server would take: as with no connection.
        yield* finishDeleting(request, { kind: "failed", problem: "offline" });
        return;
      }
      const answer = yield* server
        .deleteMessage(session.token, key.workspaceId, key.channelId, request.messageId)
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        const { messages: changed, change } = answer.success;
        const covered = deleteCovers(changed, change);
        yield* cache.saveChanges(key, changed, covered);
        yield* finishDeleting(request, { kind: "done" }, (current) =>
          withChangedMessagesIn(current, key, changed, covered),
        );
        yield* noteSuccess(key.accountId, session.token);
        yield* serverAnswered(key.accountId);
        yield* catchUpChanges;
        return;
      }
      const failure = answer.failure;
      yield* Effect.logWarning(`Deleting a message failed: ${describeFailure(failure)}`);
      const outcome = classifyMessageChangeFailure(failure);
      yield* noteChangeFailure(key, session.token, outcome);
      switch (outcome.kind) {
        case "failed":
          yield* finishDeleting(request, outcome);
          // A notice heard while the delete was out waited for it.
          yield* catchUpChanges;
          return;
        case "sign-in":
          yield* finishDeleting(request, { kind: "failed", problem: "sign-in" });
          return;
        case "gone":
          // Deleted already (elsewhere, or a retry after a lost answer):
          // what the person asked for is done.
          yield* finishDeleting(request, { kind: "done" }, (current) =>
            withMessageGone(current, key, request.messageId),
          );
          yield* serverAnswered(key.accountId);
          yield* catchUpChanges;
          return;
        case "place-gone":
          yield* finishDeleting(request, { kind: "done" });
          yield* repairAfter(key, session.token, failure);
          return;
      }
    });

  const deleteMessage = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "delete a message"))) {
        return;
      }
      const request = yield* modifyState((current) =>
        deletableOnScreen(current, messageId, moderatesIn(key), slackModeratedIn(key)) === undefined
          ? ([undefined, current] as const)
          : applyDeleteStep(current, startDelete(current.deletes, current.edits, key, messageId)),
      );
      if (request !== undefined) {
        yield* Effect.forkIn(runDelete(request), scope);
      }
    });

  const retryMessageDelete = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "delete a message again"))) {
        return;
      }
      const request = yield* modifyState((current) =>
        applyDeleteStep(current, retryDelete(current.deletes, current.edits, key, messageId)),
      );
      if (request !== undefined) {
        yield* Effect.forkIn(runDelete(request), scope);
      }
    });

  const cancelMessageDelete = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (yield* onScreenOrLog(key, "cancel a delete")) {
        yield* updateState((current) => ({
          ...current,
          deletes: cancelDelete(current.deletes, key, messageId),
        }));
      }
    });

  /**
   * Records the answer to the reaction `sent` (`finishReaction`), with the
   * message as the server answered it, if any, in the same change, and
   * returns the next request, if the person pressed again meanwhile.
   */
  const finishReacting = (
    sent: ReactionRequest,
    outcome: ReactionOutcome,
    then: (current: MessagesState) => MessagesState = (current) => current,
  ) =>
    modifyState((current) => {
      const next = then(current);
      return applyReactionStep(next, finishReaction(reactionStateOf(next), sent, outcome));
    });

  /**
   * What any failed change of a message that is a press (a reaction, a
   * link preview change) does, made with `token`, given its `outcome` and
   * its own `endPress` (`finishReacting`, `finishPreviewChange`), which
   * returns the next request: what any failed change does besides
   * (`noteChangeFailure`), then the press's own end. A refusal fails like
   * any other; a message gone (deleted meanwhile) leaves the views as a
   * delete makes it, and the changes are caught up to learn how; a
   * channel or workspace gone is taken away while the token is still the
   * account's (`repairAfter`).
   */
  const pressFailed = <
    Request extends { readonly key: ChannelKey; readonly messageId: string },
    Problem extends string,
  >(
    sent: Request,
    token: string,
    failure: object,
    outcome:
      | { readonly kind: "failed"; readonly problem: Problem }
      | { readonly kind: "sign-in" }
      | { readonly kind: "gone" }
      | { readonly kind: "place-gone" },
    endPress: (
      outcome:
        | { readonly kind: "failed"; readonly problem: Problem | "sign-in" }
        | { readonly kind: "gone" },
      then?: (current: MessagesState) => MessagesState,
    ) => Effect.Effect<Request | undefined>,
  ) =>
    Effect.gen(function* () {
      const { key } = sent;
      yield* noteChangeFailure(key, token, outcome);
      if (outcome.kind === "failed") {
        return yield* endPress(outcome);
      }
      if (outcome.kind === "sign-in") {
        return yield* endPress({ kind: "failed", problem: "sign-in" });
      }
      if (outcome.kind === "gone") {
        const next = yield* endPress({ kind: "gone" }, (current) =>
          withMessageGone(current, key, sent.messageId),
        );
        yield* serverAnswered(key.accountId);
        return next;
      }
      // `place-gone`: always one of these; the check narrows the type for `repairAfter`.
      const next = yield* endPress({ kind: "gone" });
      if (failure instanceof ChannelNotFound || failure instanceof WorkspaceNotFound) {
        yield* repairAfter(key, token, failure);
      }
      return next;
    });

  /** The failure of the reaction `sent` (`pressFailed`, `classifyReactionFailure`). */
  const reactionFailed = (sent: ReactionRequest, token: string, failure: SetReactionFailure) =>
    pressFailed(sent, token, failure, classifyReactionFailure(failure), (outcome, then) =>
      finishReacting(sent, outcome, then),
    );

  /**
   * Sends the reaction `request`, and each newer press that waited behind
   * it, one at a time (`sendInTurn`, `finishReaction`), and records each
   * answer. It runs apart from the window's call, which answers at once
   * with the press shown. Its answers apply wherever the window is
   * meanwhile: the cache takes the message as the server answered it, and
   * so does the state while its channel is on screen
   * (`withChangedMessagesIn`), in the same change that ends the wish, so
   * the pill never flickers; what the channel knows of its changes moves
   * with no request when nothing else changed between (`editCovers`: one
   * change). A message gone (404) ends the wish with no failure and is
   * caught up like a delete. A refusal that says a channel or workspace is
   * gone counts only while its token is still the account's
   * (`repairAfter`). Then the changes are caught up: none were while the
   * reaction was out (`startChangeCatchUp`).
   *
   * `requestTook`, when given, learns whether `request` itself (not a
   * newer press sent after it) was taken by the server: `true` once its
   * answer says so, `false` for anything else, the run ending included.
   */
  const runReaction = (
    request: ReactionRequest,
    requestTook?: Deferred.Deferred<boolean>,
  ): Effect.Effect<void> => {
    const answered = (sent: ReactionRequest, took: boolean) =>
      sent === request && requestTook !== undefined
        ? Effect.asVoid(Deferred.succeed(requestTook, took))
        : Effect.void;
    return sendInTurn(request, {
      send: (token, sent) =>
        server.setReaction(
          token,
          sent.key.workspaceId,
          sent.key.channelId,
          sent.messageId,
          sent.emoji,
          sent.on,
        ),
      // No session the server would take: as with no connection.
      offline: (sent) =>
        Effect.andThen(
          answered(sent, false),
          finishReacting(sent, { kind: "failed", problem: "offline" }),
        ),
      saved: (sent, { message }) =>
        Effect.gen(function* () {
          yield* cache.saveChanges(sent.key, [message], editCovers(message));
          const next = yield* finishReacting(sent, { kind: "done" }, (current) =>
            withChangedMessagesIn(current, sent.key, [message], editCovers(message)),
          );
          yield* answered(sent, true);
          return next;
        }),
      failed: (sent, token, failure) =>
        Effect.gen(function* () {
          yield* Effect.logWarning(`A reaction failed: ${describeFailure(failure)}`);
          yield* answered(sent, false);
          return yield* reactionFailed(sent, token, failure);
        }),
    }).pipe(
      Effect.andThen(catchUpChanges),
      Effect.ensuring(
        requestTook === undefined ? Effect.void : Deferred.succeed(requestTook, false),
      ),
    );
  };

  /**
   * Applies a step of the reaction rules to the press of `emoji` on
   * `messageId`, a message of the channel on screen that takes reactions,
   * given whether the server's copy says the person reacted; the request
   * it sends, if any. Nothing for a message there that takes none.
   */
  const pressOnScreen = (
    messageId: string,
    emoji: string,
    step: (
      current: ReactionState,
      reacted: boolean,
    ) => readonly [ReactionRequest | undefined, ReactionState],
  ) =>
    modifyState((current) => {
      const message = reactableOnScreen(current, messageId);
      return message === undefined
        ? ([undefined, current] as const)
        : applyReactionStep(current, step(reactionStateOf(current), reactedWith(message, emoji)));
    });

  const setReaction = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    emoji: string,
    on: boolean,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "react to a message"))) {
        return Effect.succeed(false);
      }
      const request = yield* pressOnScreen(messageId, emoji, (current, reacted) =>
        startReaction(current, key, messageId, emoji, on, reacted),
      );
      if (request === undefined) {
        return Effect.succeed(false);
      }
      if (!request.on) {
        yield* Effect.forkIn(runReaction(request), scope);
        return Effect.succeed(false);
      }
      const took = yield* Deferred.make<boolean>();
      yield* Effect.forkIn(runReaction(request, took), scope);
      return Deferred.await(took);
    });

  const retryReaction = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    emoji: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "react to a message again"))) {
        return;
      }
      const request = yield* pressOnScreen(messageId, emoji, (current, reacted) =>
        retryPress(current, key, messageId, emoji, reacted),
      );
      if (request !== undefined) {
        yield* Effect.forkIn(runReaction(request), scope);
      }
    });

  const dismissReactionFailure = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    emoji: string,
  ) =>
    Effect.gen(function* () {
      const key = { accountId, workspaceId, channelId };
      if (yield* onScreenOrLog(key, "dismiss a reaction's failure")) {
        yield* updateState((current) => ({
          ...current,
          reactionFailures: dismissFailure(current.reactionFailures, key, messageId, emoji),
        }));
      }
    });

  /**
   * Records the answer to the link preview change `sent`
   * (`finishLinkPreviewChange`), with the message as the server answered
   * it, if any, in the same change, and returns the next request, as
   * `finishReacting` does for a reaction.
   */
  const finishPreviewChange = (
    sent: LinkPreviewRequest,
    outcome: LinkPreviewOutcome,
    then: (current: MessagesState) => MessagesState = (current) => current,
  ) =>
    modifyState((current) => {
      const next = then(current);
      const [request, linkPreviewChanges] = finishLinkPreviewChange(
        next.linkPreviewChanges,
        sent,
        outcome,
      );
      return [request, { ...next, linkPreviewChanges }] as const;
    });

  /**
   * Sends the link preview change `request`, and each newer press that
   * waited behind it, one at a time (`sendInTurn`), as `runReaction` does:
   * its answers apply wherever the window is meanwhile (the cache, and the
   * state while its channel is on screen), the answer's message replacing
   * the one held in the same change that ends the request. Then the
   * changes are caught up: none were while it was out.
   */
  const runPreviewChange = (request: LinkPreviewRequest): Effect.Effect<void> =>
    sendInTurn(request, {
      send: (token, sent) =>
        server.changeLinkPreviews(
          token,
          sent.key.workspaceId,
          sent.key.channelId,
          sent.messageId,
          sent.action.kind === "remove" ? sent.action.url : null,
        ),
      // No session the server would take: as with no connection.
      offline: (sent) => finishPreviewChange(sent, { kind: "failed", problem: "offline" }),
      saved: (sent, { message }) =>
        Effect.gen(function* () {
          yield* cache.saveChanges(sent.key, [message], editCovers(message));
          return yield* finishPreviewChange(sent, { kind: "done" }, (current) =>
            withChangedMessagesIn(current, sent.key, [message], editCovers(message)),
          );
        }),
      failed: (sent, token, failure) =>
        Effect.gen(function* () {
          yield* Effect.logWarning(
            `Changing a message's link previews failed: ${describeFailure(failure)}`,
          );
          return yield* pressFailed(
            sent,
            token,
            failure,
            classifyLinkPreviewFailure(failure),
            (outcome, then) => finishPreviewChange(sent, outcome, then),
          );
        }),
    }).pipe(Effect.andThen(catchUpChanges));

  /**
   * Applies a step of the link preview rules to message `messageId` of the
   * channel on screen, if the person may change its previews
   * (`mayChangeLinkPreviews`, the window's rule too) and `allowed` says
   * the step fits it; the request it sends, if any.
   */
  const previewStepOnScreen = (
    messageId: string,
    allowed: (message: MessageViewEncoded) => boolean,
    step: (
      changes: LinkPreviewChanges,
    ) => readonly [LinkPreviewRequest | undefined, LinkPreviewChanges],
  ) =>
    modifyState((current) => {
      const message = heldMessage(current, messageId);
      if (message === undefined || !mayChangeLinkPreviews(message) || !allowed(message)) {
        return [undefined, current] as const;
      }
      const [request, linkPreviewChanges] = step(current.linkPreviewChanges);
      return [request, { ...current, linkPreviewChanges }] as const;
    });

  /** Starts the request a step gave, if any, apart from the window's call. */
  const startPreviewChange = (request: LinkPreviewRequest | undefined) =>
    request === undefined
      ? Effect.void
      : Effect.asVoid(Effect.forkIn(runPreviewChange(request), scope));

  const removeLinkPreviews = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    urls: ReadonlyArray<string>,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "remove link previews"))) {
        return;
      }
      // Each link the message has a card of, in order: the first goes, the
      // others wait behind it (`startLinkPreviewChange`).
      const request = yield* previewStepOnScreen(
        messageId,
        (message) =>
          urls.every((url) => message.linkPreviews?.some((preview) => preview.url === url)),
        (changes) =>
          urls.reduce<readonly [LinkPreviewRequest | undefined, LinkPreviewChanges]>(
            ([first, current], url) => {
              const [next, after] = startLinkPreviewChange(current, key, messageId, {
                kind: "remove",
                url,
              });
              return [first ?? next, after];
            },
            [undefined, changes],
          ),
      );
      yield* startPreviewChange(request);
    });

  const showLinkPreviews = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "show link previews again"))) {
        return;
      }
      const request = yield* previewStepOnScreen(
        messageId,
        (message) => message.linkPreviewsRemoved === true,
        (changes) => startLinkPreviewChange(changes, key, messageId, { kind: "show" }),
      );
      yield* startPreviewChange(request);
    });

  const retryLinkPreviewChange = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "change link previews again"))) {
        return;
      }
      const request = yield* previewStepOnScreen(
        messageId,
        () => true,
        (changes) => retryPreviewChange(changes, key, messageId),
      );
      yield* startPreviewChange(request);
    });

  const dismissLinkPreviewFailure = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ) =>
    Effect.gen(function* () {
      const key = { accountId, workspaceId, channelId };
      if (yield* onScreenOrLog(key, "dismiss a link preview's failure")) {
        yield* updateState((current) => ({
          ...current,
          linkPreviewChanges: dismissPreviewFailure(current.linkPreviewChanges, key, messageId),
        }));
      }
    });

  const editMessage = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    text: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "edit a message"))) {
        return;
      }
      const editId = yield* newEditId;
      const request = yield* modifyState((current) => {
        const message = editableOnScreen(current, messageId);
        const editing = current.edits.has(editKeyOf(key, messageId));
        if (
          message === undefined ||
          (!editing && message.text === text) ||
          // Empty only for a message that stays one without text (it has
          // files, or files not carried over): any other is deleted, never
          // edited to nothing.
          (text.trim().length === 0 && !savesEmptyText(message)) ||
          // Once a delete is asked, no edit of the message starts.
          isDeleteAsked(current.deletes, key, messageId)
        ) {
          return [undefined, current] as const;
        }
        const [started, edits] = startEdit(current.edits, key, messageId, text, editId);
        return [started, { ...current, edits }] as const;
      });
      if (request !== undefined) {
        yield* Effect.forkIn(runEdit(request), scope);
      }
    });

  const retryMessageEdit = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "save an edit again"))) {
        return;
      }
      const request = yield* modifyState((current) => {
        if (isDeleteAsked(current.deletes, key, messageId)) {
          return [undefined, current] as const;
        }
        const [started, edits] = retryEdit(current.edits, key, messageId);
        return [started, { ...current, edits }] as const;
      });
      if (request !== undefined) {
        yield* Effect.forkIn(runEdit(request), scope);
      }
    });

  const cancelMessageEdit = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (yield* onScreenOrLog(key, "cancel an edit")) {
        yield* updateState((current) => ({
          ...current,
          edits: cancelEdit(current.edits, key, messageId),
        }));
      }
    });

  const openLink = (url: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      // The window drew the link only if the rule allowed it, but the window
      // is not trusted, so the rule is asked again here.
      const safeUrl = safeLinkUrl(url);
      if (safeUrl === undefined) {
        yield* Effect.logWarning(
          "The window asked to open a link that is not allowed; nothing was opened.",
        );
        return;
      }
      const opened = yield* browser.open(safeUrl).pipe(Effect.result);
      if (Result.isFailure(opened)) {
        yield* Effect.logWarning("Opening a link in the browser failed.");
        yield* setNotice(notices.linkNotOpened);
      }
    });

  /**
   * "Open in Slack" on message `messageId` of the channel on screen: its
   * Slack address as the state holds it (`heldOpenInSlackIn`), opened only
   * when it is Slack's (`slackPermalinkOf`) and a link `safeLinkUrl`
   * allows. The window names the message, never an address.
   */
  const openInSlack = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const held = heldOpenInSlackIn(
        yield* Ref.get(state),
        { accountId, workspaceId, channelId },
        messageId,
      );
      const slackUrl = held === undefined ? undefined : slackPermalinkOf(held);
      const safeUrl = slackUrl === undefined ? undefined : safeLinkUrl(slackUrl);
      if (safeUrl === undefined) {
        yield* Effect.logWarning(
          "The window asked to open in Slack a message with no Slack address; nothing was opened.",
        );
        return;
      }
      const opened = yield* browser.open(safeUrl).pipe(Effect.result);
      if (Result.isFailure(opened)) {
        yield* Effect.logWarning("Opening a message in Slack failed.");
        yield* setNotice(notices.linkNotOpened);
      }
    });

  /**
   * "Open in Slack" on the Slack file at `position` of message `messageId`
   * of the channel on screen: its Slack address as the state holds it
   * (`heldSlackFileLinkIn`), opened only when it is Slack's
   * (`slackFileLinkOf`) and a link `safeLinkUrl` allows. The window names
   * the message and the position, never an address.
   */
  const openSlackFile = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    position: number,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const held = heldSlackFileLinkIn(
        yield* Ref.get(state),
        { accountId, workspaceId, channelId },
        messageId,
        position,
      );
      const slackUrl = held === undefined ? null : slackFileLinkOf(held);
      const safeUrl = slackUrl === null ? undefined : safeLinkUrl(slackUrl);
      if (safeUrl === undefined) {
        yield* Effect.logWarning(
          "The window asked to open in Slack a file with no Slack address; nothing was opened.",
        );
        return;
      }
      const opened = yield* browser.open(safeUrl).pipe(Effect.result);
      if (Result.isFailure(opened)) {
        yield* Effect.logWarning("Opening a file in Slack failed.");
        yield* setNotice(notices.linkNotOpened);
      }
    });

  /**
   * "Try again" on a message the person wrote that did not reach Slack
   * (`slackNotSent`): asks the server to send their writes about it again,
   * with the account's `signed-in` token. Only for a message the window
   * can be showing with that line: of the channel on screen, held with
   * `slackNotSent` or listed as not deleted in Slack (the window is not
   * trusted), and one press at a time per message (`slackRetries`), until
   * a read of it says how it went. The message's line goes once the room's
   * notice brings its change; a failure says so in the notice, with the
   * server's own sentence when it gave one (their Slack account is not
   * connected).
   */
  const retrySlackSync = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ) =>
    Effect.gen(function* () {
      const key = { accountId, workspaceId, channelId };
      const pressed = yield* Ref.modify(state, (current) => {
        const channel = current.channel;
        if (channel === undefined || !isOnScreen(current, key)) {
          return ["not-shown", current] as const;
        }
        const held = heldMessage(current, messageId);
        const shownNotSent = held?.slackNotSent === true;
        const listed = channel.slackNotDeleted.get(messageId);
        if (!shownNotSent && (listed === undefined || listed.done)) {
          return ["not-shown", current] as const;
        }
        if (channel.slackRetries.has(messageId)) {
          return ["out", current] as const;
        }
        const slackRetries = new Map(channel.slackRetries);
        slackRetries.set(messageId, held?.change ?? 0);
        const slackSent = new Set(channel.slackSent);
        slackSent.delete(messageId);
        return [
          "pressed",
          { ...current, channel: { ...channel, slackRetries, slackSent } },
        ] as const;
      });
      if (pressed === "not-shown") {
        yield* Effect.logWarning(
          "The window asked to send to Slack again a message it does not show so; nothing was sent.",
        );
        return;
      }
      if (pressed === "out") {
        return;
      }
      yield* setNotice(null);
      yield* settleAndPublish;
      const ended = Ref.update(state, (current) => {
        const channel = current.channel;
        if (
          channel === undefined ||
          !isOnScreen(current, key) ||
          !channel.slackRetries.has(messageId)
        ) {
          return current;
        }
        const slackRetries = new Map(channel.slackRetries);
        slackRetries.delete(messageId);
        return { ...current, channel: { ...channel, slackRetries } };
      }).pipe(Effect.andThen(settleAndPublish));
      const session = (yield* accounts.signedInSessions).find(
        (candidate) => candidate.accountId === accountId,
      );
      if (session === undefined) {
        yield* ended;
        yield* setNotice(notices.slackRetryNotSent);
        return;
      }
      const answer = yield* server
        .retrySlackSync(session.token, workspaceId, channelId, messageId)
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        // Nothing was queued (held back as another Slack account's post):
        // the stamp the server made brings the reason; nothing more to wait for.
        if (answer.success.queued === 0) {
          yield* ended;
        }
        return;
      }
      yield* ended;
      yield* Effect.logWarning(
        `Sending a message to Slack again failed: ${describeFailure(answer.failure)}`,
      );
      if (answer.failure instanceof NotSignedIn) {
        yield* checkAccountsLater;
      }
      yield* setNotice(
        answer.failure instanceof WorkspaceActionNotAllowed
          ? (refusalSentence(answer.failure) ?? notices.slackRetryNotSent)
          : notices.slackRetryNotSent,
      );
    });

  /**
   * Follows the accounts. What is noted about an account that is gone or
   * signed out (each channel's latest sequence) is forgotten, so it does
   * not grow with every account that ever signed in this run. Every listed
   * account has its queue read (the cache reads it from the file once),
   * signed out ones too: Settings' Accounts section counts a queue kept for an
   * account that lost its sign-in, which Remove deletes; nothing of it is
   * shown in a channel, or sent, without a `signed-in` session. A token
   * refused with a 401 that `Accounts` has since confirmed may send by
   * itself again, once (`followRefusals`). Each `signed-in` account sends what waits: an account
   * confirmed again is a connection back. It runs inside the accounts'
   * change, so it only starts the sending, and tells the window (the
   * names and statuses in the view may have changed).
   */
  const accountsChanged = Effect.gen(function* () {
    const { accounts: listed } = yield* accounts.view;
    const kept = new Set(
      listed.filter((account) => account.status !== "signed-out").map((account) => account.id),
    );
    yield* Ref.update(state, (current) => {
      const latest = keepLatestKnownOf(current, kept);
      const edits = keepEditsOf(latest.edits, kept);
      const deletes = keepDeletesOf(latest.deletes, kept);
      const reactions = keepReactionsOf(reactionStateOf(latest), kept);
      const linkPreviewChanges = keepLinkPreviewChangesOf(latest.linkPreviewChanges, kept);
      return edits === latest.edits &&
        deletes === latest.deletes &&
        reactions.wishes === latest.reactionWishes &&
        reactions.failures === latest.reactionFailures &&
        linkPreviewChanges === latest.linkPreviewChanges
        ? latest
        : {
            ...latest,
            edits,
            deletes,
            linkPreviewChanges,
            reactionWishes: reactions.wishes,
            reactionFailures: reactions.failures,
          };
    });
    // The passes of cached changes of an account signed out or removed.
    yield* stopCachedPasses((key) => !kept.has(key.slice(0, key.indexOf(" "))));
    for (const account of listed) {
      yield* cache.unsentMessages(account.id);
    }
    const sessions = yield* accounts.signedInSessions;
    // An account `signed-in` with a token not seen so before was just
    // confirmed by `Accounts`' own check with the server: a success.
    for (const accountId of confirmedTokens.keys()) {
      if (!sessions.some((session) => session.accountId === accountId)) {
        confirmedTokens.delete(accountId);
      }
    }
    for (const session of sessions) {
      if (confirmedTokens.get(session.accountId) !== session.token) {
        confirmedTokens.set(session.accountId, session.token);
        yield* noteSuccess(session.accountId, session.token);
      }
    }
    const { refusedTokens } = yield* Ref.get(state);
    // Read and written with no `yield*` between, so no other fiber's
    // change to the doubts is lost.
    const followed = followRefusals(
      tokenDoubts,
      refusedTokens,
      new Set(sessions.map((session) => session.token)),
    );
    tokenDoubts = followed.doubts;
    for (const token of followed.confirmed) {
      yield* Ref.update(state, (current) => confirmToken(current, token));
    }
    if (followed.confirmed.length > 0) {
      // The channel on screen did not load with it meanwhile.
      yield* Effect.forkIn(checkForNewer, scope);
    }
    // Pauses of an account signed out or removed are forgotten, their
    // timers stopped; an account that cannot send now keeps its pauses but
    // stops their timers, set again once it can.
    for (const [accountId, workspaceId] of sendPauses.forgetAccountsExcept(kept)) {
      yield* stopPauseTimer(accountId, workspaceId);
    }
    for (const account of listed) {
      if (!sessions.some((session) => session.accountId === account.id)) {
        for (const workspaceId of sendPauses.pausedIn(account.id)) {
          sendPauses.clearChoice(account.id, workspaceId);
          yield* stopPauseTimer(account.id, workspaceId);
        }
      }
    }
    for (const session of sessions) {
      for (const workspaceId of sendPauses.pausedIn(session.accountId)) {
        yield* schedulePausedProbe(session.accountId, workspaceId, false);
      }
      yield* flushAccount(session.accountId, false);
    }
    yield* settleAndPublish;
  });

  // The channel looked at changed (focus, the page shown): a trigger, so a
  // failed mark may go again, and the open thread may be due a mark. The
  // settle runs in its own fiber: this runs inside `Unread`'s change.
  yield* unread.followWatched(
    Effect.forkIn(updateState(withWatchedChanged), scope).pipe(Effect.asVoid),
  );
  // The person's role may change (`Workspaces` reloads its list when the
  // room says the members changed): whether they may delete others'
  // messages follows. In its own fiber: this runs inside `Workspaces`' change.
  yield* workspaces.follow(
    Effect.forkIn(
      Effect.gen(function* () {
        const rightsChanged = yield* refreshModeration;
        const switchesChanged = yield* followSwitches;
        if (rightsChanged || switchesChanged) {
          yield* settleAndPublish;
        }
        yield* checkRetention;
      }),
      scope,
    ).pipe(Effect.asVoid),
  );
  /**
   * Reads the channel on screen again with a fresh newest page, which
   * replaces its run in the state too, when `runDropped` says the cache
   * dropped its run (a link preview switch turned back on, "Keep
   * messages"). Nothing when no channel is on screen.
   */
  const reloadOnScreenIf = (runDropped: (target: ChannelOnScreen) => boolean) =>
    Effect.gen(function* () {
      const target = (yield* Ref.get(state)).channel?.target;
      if (target === undefined || !runDropped(target)) {
        return;
      }
      const load = yield* modifyState(startNewestLoad);
      if (load !== undefined) {
        yield* Effect.forkIn(runCheck({ kind: "newest", ...load, fresh: true }), scope);
      }
    });

  /**
   * The workspaces' "Show link previews" switches as last seen
   * (`linkPreviewSwitches.ts`). A workspace whose switch turns back on
   * drops every cached run of its channels (`Cache.emptyRun`: the next
   * open loads each channel from the server, with its previews) and reads
   * the channel on screen again with a fresh newest page, which replaces
   * its run. Rare (an owner or admin's switch), and the simplest way to be
   * sure no message keeps a read made while it was off. Returns whether a
   * switch moved, which the window must hear (a message's previews are
   * left out of the view while off).
   *
   * A load answered with a read made while the switch was off can still
   * save a channel's run after this drop (one out at that moment): its
   * messages then show no preview until they next change. Accepted: it
   * needs a load in flight across an owner's switch.
   */
  let linkPreviewSwitches: LinkPreviewSwitches | undefined;
  const followSwitches = Effect.gen(function* () {
    const { accounts: listed } = yield* workspaces.view;
    const { switches, turnedOn, changed } = followLinkPreviewSwitches(linkPreviewSwitches, listed);
    linkPreviewSwitches = switches;
    if (turnedOn.length === 0) {
      return changed;
    }
    for (const { accountId, workspaceId } of turnedOn) {
      for (const channel of yield* cache.channels(accountId, workspaceId)) {
        yield* cache.emptyRun({ accountId, workspaceId, channelId: channel.id });
      }
    }
    yield* reloadOnScreenIf((target) =>
      turnedOn.some(
        (workspace) =>
          workspace.accountId === target.accountId && workspace.workspaceId === target.workspaceId,
      ),
    );
    return changed;
  });

  /**
   * "Keep messages": the workspaces due a check (`retentionChecks.ts`)
   * have every cached run that still holds a message past what its
   * channel keeps dropped (`Cache.dropRunsPastRetention`), so that text
   * leaves the disk although the catch-up of changes has not reached it
   * (offline, or closed since the server deleted it). The channel on
   * screen, when its run went, reads a fresh newest page, which replaces
   * its run in the state too, as for a link preview switch turned back on.
   * Coalesced: the triggers are every change of the workspaces and of the
   * channels.
   */
  let retentionChecks: RetentionChecks = new Map();
  const holdToRetention = Effect.gen(function* () {
    const { accounts: listed } = yield* workspaces.view;
    const channelsShown = (yield* channels.view).workspace;
    const now = yield* Clock.currentTimeMillis;
    const { due, checks } = dueRetentionChecks(
      retentionChecks,
      retentionCandidates(listed, channelsShown),
      now,
    );
    retentionChecks = checks;
    for (const { accountId, workspaceId } of due) {
      const dropped = yield* cache.dropRunsPastRetention(accountId, workspaceId, now);
      yield* reloadOnScreenIf(
        (target) =>
          target.accountId === accountId &&
          target.workspaceId === workspaceId &&
          dropped.includes(target.channelId),
      );
    }
  });
  const checkRetention = coalesced("retention", holdToRetention);

  // What the switches are now, from the workspaces read so far (the cache's).
  yield* followSwitches;
  // Follow every change of the channel on screen from now on, starting with the current one.
  yield* channels.follow(channelChanged);
  yield* channelChanged;
  yield* accounts.follow(accountsChanged);
  /**
   * Forgets the unexpected answers, Try agains and failed tries of
   * messages that left the queue (sent, deleted, a channel left, an
   * account forgotten), so these hold only messages still queued.
   */
  const forgetLeftAnswers = Effect.gen(function* () {
    if (unexpectedAnswers.size === 0 && askedByPerson.size === 0 && failedOnce.size === 0) {
      return;
    }
    const queued = new Set((yield* cache.allUnsent).map((entry) => entry.clientMessageId));
    // Deleting the entry being visited is safe while iterating a Map or a Set.
    for (const clientMessageId of unexpectedAnswers.keys()) {
      if (!queued.has(clientMessageId)) {
        unexpectedAnswers.delete(clientMessageId);
      }
    }
    for (const clientMessageId of askedByPerson) {
      if (!queued.has(clientMessageId)) {
        askedByPerson.delete(clientMessageId);
      }
    }
    for (const clientMessageId of failedOnce) {
      if (!queued.has(clientMessageId)) {
        failedOnce.delete(clientMessageId);
      }
    }
  });

  // Every change of a queue, whoever made it (a channel left, an account
  // forgotten, a write that failed), reaches the window.
  yield* cache.followUnsent(
    forgetLeftAnswers.pipe(Effect.andThen(endEmptyPauses), Effect.andThen(settleAndPublish)),
  );
  // The queues saved by an earlier run, and what can be sent at once.
  yield* accountsChanged;

  return Messages.of({
    view,
    refresh,
    channelAdvanced,
    messagesChanged,
    catchUpWorkspace,
    newestLoadedIn: (key) =>
      Ref.get(state).pipe(Effect.map((current) => newestLoadedIn(current, key))),
    newestPostsIn: (key) =>
      Ref.get(state).pipe(Effect.map((current) => newestPostsIn(current, key))),
    heldFile: (key, messageId, fileId) =>
      Ref.get(state).pipe(Effect.map((current) => heldFileIn(current, key, messageId, fileId))),
    heldSlackFile: (key, messageId, position) =>
      Ref.get(state).pipe(
        Effect.map((current) => heldSlackFileIn(current, key, messageId, position)),
      ),
    heldLinkPreview: (place) =>
      Ref.get(state).pipe(
        Effect.map((current) =>
          heldLinkPreviewIn(
            current,
            {
              accountId: place.accountId,
              workspaceId: place.workspaceId,
              channelId: place.channelId,
            },
            place.messageId,
            place.position,
            place.picture,
          ),
        ),
      ),
    heldSlackAuthor: (accountId, workspaceId, slackPersonId) =>
      Ref.get(state).pipe(
        Effect.map((current) => heldSlackAuthorIn(current, accountId, workspaceId, slackPersonId)),
      ),
    loadOlder,
    openThread: (accountId, workspaceId, channelId, parentMessageId) =>
      Effect.gen(function* () {
        yield* setNotice(null);
        const key = { accountId, workspaceId, channelId };
        if (yield* onScreenOrLog(key, "open a thread")) {
          yield* threads.open(key, parentMessageId);
        }
      }),
    closeThread: (accountId, workspaceId, channelId) =>
      threads.close({ accountId, workspaceId, channelId }),
    revealMessage: (key, messageId) =>
      Effect.gen(function* () {
        revealsAsked += 1;
        const id = revealsAsked;
        yield* updateState((current) => revealMessage(current, key, messageId, id));
      }),
    revealHandled: (key, id) => updateState((current) => revealHandled(current, key, id)),
    threadRead: (key, parentMessageId, lastSeenSequence) =>
      Effect.gen(function* () {
        // The cached run too, on screen or not: a channel opened from it
        // later must not show the thread "New" again.
        yield* cache.saveThreadSeen(key, parentMessageId, lastSeenSequence);
        yield* updateState((current) =>
          withThreadSeenOnScreen(current, key, parentMessageId, lastSeenSequence),
        );
      }),
    followOpenThread: threads.follow,
    loadOlderReplies: (accountId, workspaceId, channelId, parentMessageId) =>
      Effect.gen(function* () {
        yield* setNotice(null);
        yield* threads.loadOlder({ accountId, workspaceId, channelId }, parentMessageId);
      }),
    send,
    prepareSend: (key, reply) => Effect.andThen(setNotice(null), prepareSend(key, reply)),
    queuePrepared,
    followReachable: (follower) =>
      Effect.sync(() => {
        reachableListeners.push(follower);
      }),
    retryUnsent,
    retryAllUnsent,
    deleteUnsent,
    deleteGone,
    editMessage,
    retryMessageEdit,
    cancelMessageEdit,
    deleteMessage,
    retryMessageDelete,
    cancelMessageDelete,
    setReaction,
    retryReaction,
    dismissReactionFailure,
    removeLinkPreviews,
    showLinkPreviews,
    retryLinkPreviewChange,
    dismissLinkPreviewFailure,
    openLink,
    openInSlack,
    openSlackFile,
    retrySlackSync,
  });
});

export class Messages extends Context.Service<
  Messages,
  {
    /** The view as it crosses IPC: the messages are stored already encoded. */
    readonly view: Effect.Effect<MessagesViewEncoded>;
    /**
     * Looks for messages newer than the run of the channel on screen, and
     * tries every account's waiting messages, and an open thread's newest
     * page that did not load, again now. It shows no notice, since the
     * window calls it whenever it gets focus.
     */
    readonly refresh: Effect.Effect<void>;
    /**
     * The live connection says channel `key` has a new message: its largest
     * position is at least `position`. The number is kept for any channel,
     * so one opened later knows how far behind it is. When `key` is the
     * channel on screen and that is past the end of its run, what is
     * missing is fetched, and this waits for it; when a load is out
     * already, it only notes the number, which that load's caller then
     * catches up to. A number already reached does nothing. A notice with
     * no position (`undefined`: an older Worker's) checks the channel on
     * screen for newer messages, and notes nothing.
     */
    channelAdvanced(key: ChannelKey, position: Position | undefined): Effect.Effect<void>;
    /**
     * The live connection says messages channel `key` already had changed
     * (an edit, a delete, a reaction): its latest change is at least
     * `change`. Noted for any channel, so one opened later knows its cached
     * run is behind; for the channel on screen, the changes are caught up
     * (`changeCatchUp.ts`), and this waits for it, unless the notice said
     * `reactionOnly`: then the read starts a moment later
     * (`reactionReadDelayMillis`) and this does not wait. A number already
     * reached does nothing. With `copied` (messages the Slack history copy
     * wrote) for a channel on screen with no run yet, its newest page is
     * loaded instead, as nothing could take them as late inserts.
     */
    messagesChanged(
      key: ChannelKey,
      change: number,
      reactionOnly?: boolean,
      copied?: boolean,
    ): Effect.Effect<void>;
    /**
     * A live connection to `workspaceId` with `session` opened, or passed a
     * check: once the server answers, the account's waiting messages go;
     * and it asks the server, in one request, the latest sequence of every
     * channel the person is in there, notes each, and catches up the
     * channel on screen if it is one of them and behind; any other channel
     * catches up when it is opened. A channel on screen that is not in the
     * answer (one only viewed) looks for newer messages itself. Answers the
     * server's answer (the channels it listed, conversations among them,
     * with the person's read state in each), or `undefined` when it could
     * not ask, for `Live` to see whether the channel list lacks one and to
     * hand the read state to `Unread`.
     */
    catchUpWorkspace(
      session: SignedInSession,
      workspaceId: string,
    ): Effect.Effect<ChannelSequences | undefined>;
    /**
     * How far the app knows `key`, its run's `last` position (0 when none
     * is loaded), or `undefined` when `key` is not the channel on screen.
     * For `Live`, which marks where someone's typing started and compares
     * it with `newestPostsIn`, by position too.
     */
    newestLoadedIn(key: ChannelKey): Effect.Effect<Position | undefined>;
    /**
     * Each author's newest loaded message in `key`, by text box and user
     * id (`NewestPosts`), or `undefined` when `key` is not the channel on
     * screen. For `Live`, which ends the typing of someone whose message
     * landed in the box they typed in.
     */
    newestPostsIn(key: ChannelKey): Effect.Effect<NewestPosts | undefined>;
    /**
     * The file `fileId` of message `messageId` of `key` as the window shows
     * it (`heldFileIn`), or `undefined`: for the files of messages, which
     * read or save only a file the window shows. No request.
     */
    heldFile(
      key: ChannelKey,
      messageId: string,
      fileId: string,
    ): Effect.Effect<HeldFile | undefined>;
    /**
     * The Slack file at `position` of message `messageId` of `key` when the
     * window shows it with Download (`heldSlackFileIn`), or `undefined`:
     * the main process saves only such a file. No request.
     */
    heldSlackFile(
      key: ChannelKey,
      messageId: string,
      position: number,
    ): Effect.Effect<HeldSlackFile | undefined>;
    /**
     * Whether the window shows a message by the Slack author
     * `slackPersonId` with a picture, in the channel on screen through
     * `accountId` in `workspaceId` (`heldSlackAuthorIn`): for the Slack
     * pictures, served only for an author on screen. No request.
     */
    heldSlackAuthor(
      accountId: string,
      workspaceId: string,
      slackPersonId: string,
    ): Effect.Effect<boolean>;
    /**
     * Whether the window draws the preview card `place` names with that
     * picture, in the channel on screen (`heldLinkPreviewIn`): its link
     * and the message's change, or `undefined`. For the preview pictures,
     * served only for a card on screen. No request.
     */
    heldLinkPreview(
      place: LinkPreviewPicturePlace,
    ): Effect.Effect<{ readonly url: string; readonly change: number } | undefined>;
    /** Loads the page before the first loaded message, if there are older ones. */
    loadOlder(accountId: string, workspaceId: string, channelId: string): Effect.Effect<void>;
    /**
     * Opens the thread of `parentMessageId` beside the main list of the
     * channel on screen, in place of any other, and loads its newest page
     * (see `threadLists.ts`). Does nothing for a channel not on screen.
     */
    openThread(
      accountId: string,
      workspaceId: string,
      channelId: string,
      parentMessageId: string,
    ): Effect.Effect<void>;
    /** Closes the thread open in the channel on screen, if any. */
    closeThread(accountId: string, workspaceId: string, channelId: string): Effect.Effect<void>;
    /**
     * For `Notifications`: asks the window, once, to show the page of `key`
     * and, with a `messageId`, to bring that message of the main list into
     * view (`revealMessage` in `messageLists.ts`). Nothing unless `key` is
     * the channel on screen.
     */
    revealMessage(key: ChannelKey, messageId: string | null): Effect.Effect<void>;
    /** For the window: it acted on the target numbered `id` of `key`, which is dropped. */
    revealHandled(key: ChannelKey, id: number): Effect.Effect<void>;
    /**
     * For `Live`: the person has seen the thread of `parentMessageId` in
     * channel `key` up to `lastSeenSequence`, maybe on another computer.
     * Moves it forward on what is on screen; never back.
     */
    threadRead(
      key: ChannelKey,
      parentMessageId: string,
      lastSeenSequence: number,
    ): Effect.Effect<void>;
    /**
     * Runs `follower` with where the open thread is each time a thread
     * opens or closes (see `threadLoads.ts`).
     */
    followOpenThread(
      follower: (open: OpenThreadPlace | undefined) => Effect.Effect<void>,
    ): Effect.Effect<void>;
    /** Loads the replies before the first loaded of the open thread `parentMessageId`, if any. */
    loadOlderReplies(
      accountId: string,
      workspaceId: string,
      channelId: string,
      parentMessageId: string,
    ): Effect.Effect<void>;
    /**
     * Puts `text` at the end of the send queue as a new message of the
     * channel on screen (with `reply`, a reply in the thread open there),
     * with a new `clientMessageId` the main process makes, and starts
     * sending it; it does not wait for the server. Returns what became of
     * it: nothing is queued for a channel no longer on screen, a thread no
     * longer open, or past the queue's caps (`sendQueue.ts`).
     */
    send(
      accountId: string,
      workspaceId: string,
      channelId: string,
      text: string,
      reply: SendReplyRequest | null,
    ): Effect.Effect<MessageSendOutcome>;
    /**
     * For a send with files (`Attachments`): checks, as the person presses
     * Send, that a message may be queued to `key` (on screen, the thread
     * open, below the queue's caps), and reads what it keeps; or answers
     * why not, as `send` would.
     */
    prepareSend(
      key: ChannelKey,
      reply: SendReplyRequest | null,
    ): Effect.Effect<PreparedSend | Exclude<MessageSendOutcome, "queued" | "not-valid">>;
    /**
     * Queues a message `prepareSend` checked, with the files it carries
     * (each ready on the server), under `clientMessageId`, and starts
     * sending it, on screen or not; `queue-full` when a cap filled since.
     */
    queuePrepared(
      prepared: PreparedSend,
      clientMessageId: string,
      text: string,
      files: ReadonlyArray<MessageFile>,
    ): Effect.Effect<"queued" | "queue-full">;
    /**
     * Calls `follower` whenever a call of an account got an answer from the
     * server, or its live connection opened or passed a check: for
     * `Attachments`, whose uploads waiting for the connection go then.
     * `Messages` does not depend on it. It runs in the caller's fiber, so it
     * must not wait for the server.
     */
    followReachable(follower: (accountId: string) => Effect.Effect<void>): Effect.Effect<void>;
    /**
     * Try again: sends the not-sent message `clientMessageId` of the channel on
     * screen, or one "Messages not sent" offers to try again
     * (`notSentListingOf`), again, with its own text and id, so it is
     * saved at most once. Does nothing for a message that is not queued
     * there, or not refused.
     */
    retryUnsent(
      accountId: string,
      workspaceId: string,
      channelId: string,
      clientMessageId: string,
    ): Effect.Effect<void>;
    /**
     * Retry all: sending paused in the workspace of the channel on screen
     * (`ChannelMessagesView.sendingPaused`) goes on, and every waiting
     * message there is sent now, as the person's sends are (`tryNow`).
     * Does nothing from a channel that is not on screen.
     */
    retryAllUnsent(accountId: string, workspaceId: string, channelId: string): Effect.Effect<void>;
    /**
     * Delete: takes the message `clientMessageId` of the channel on screen
     * out of the queue for good: one not sent, or one waiting that failed
     * a try this run and is not being sent (`canDeleteUnsent`); deleting
     * one waiting lets the channel's next go now. Does nothing for a
     * message that is not queued there, or may not be deleted now.
     */
    deleteUnsent(
      accountId: string,
      workspaceId: string,
      channelId: string,
      clientMessageId: string,
    ): Effect.Effect<void>;
    /**
     * Delete in "Messages not sent": takes the account's messages
     * `clientMessageIds` out of the queue for good, only those it lists
     * (`notSentListingOf`), and only for an account that is not signed
     * out. Others are left alone.
     */
    deleteGone(accountId: string, clientMessageIds: ReadonlyArray<string>): Effect.Effect<void>;
    /**
     * Saves `text` as the new text of the person's saved message
     * `messageId` of the channel on screen (its main list or open thread):
     * the edit shows at once as `saving` (`messageEdits.ts`), goes to the
     * server apart from this call, and leaves once saved, the message then
     * showing the server's copy. Never queued for later: with no
     * connection it fails, for Try again. Does nothing for a channel not on
     * screen, a message not held there or not the person's, the text it
     * already has, or an empty text (only spaces too) for a message that
     * may not be empty (`savesEmptyText`: one with files, or files not carried over, may).
     */
    editMessage(
      accountId: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
      text: string,
    ): Effect.Effect<void>;
    /** Try again: sends a failed edit of `messageId` of the channel on screen again. */
    retryMessageEdit(
      accountId: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
    ): Effect.Effect<void>;
    /**
     * Cancel: drops a failed edit of `messageId` of the channel on screen,
     * or the newer text waiting behind one being saved.
     */
    cancelMessageEdit(
      accountId: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
    ): Effect.Effect<void>;
    /**
     * Deletes the saved message `messageId` of the channel on screen (its
     * main list or open thread): the person's own, or anyone's where they
     * may delete others' (an owner or admin, in a channel). The delete
     * shows at once as `deleting` (`messageDeletes.ts`), with the message
     * still shown, goes to the server apart from this call (after an edit
     * of the message still out), and leaves once done, the message then
     * gone from the views, or shown as deleted while it has replies. Never
     * queued for later: with no connection it fails, for Try again. Does
     * nothing for a channel not on screen, a message not held there or not
     * the person's to delete, or one being deleted.
     */
    deleteMessage(
      accountId: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
    ): Effect.Effect<void>;
    /** Try again: sends a failed delete of `messageId` of the channel on screen again. */
    retryMessageDelete(
      accountId: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
    ): Effect.Effect<void>;
    /**
     * Cancel: drops a failed delete of `messageId` of the channel on screen
     * (or one still waiting behind an edit), leaving the message as it is.
     */
    cancelMessageDelete(
      accountId: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
    ): Effect.Effect<void>;
    /**
     * A press of reaction `emoji` (as shown on a pill; the server applies
     * the strict rule) on the saved
     * message `messageId` of the channel on screen: adds it (`on`) or takes
     * it back. It shows at once over the server's reactions
     * (`messageReactions.ts`), goes to the server apart from this call
     * (after a request about the same emoji still out), and the server's
     * answer replaces it. Never queued for later: with no connection it
     * fails, for Try again. Does nothing for a channel not on screen, or a
     * message there that takes no reaction (a history line, a deleted one).
     * Answers at once with an effect that waits for whether this press
     * sent a request that adds the reaction and the server took it (a
     * press that waits behind one out, or asks for what the server already
     * says, sends none; one that fails, offline too, did not take), which
     * the bar's quick reactions count.
     */
    setReaction(
      accountId: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
      emoji: string,
      on: boolean,
    ): Effect.Effect<Effect.Effect<boolean>>;
    /** Try again: presses again the failed reaction `emoji` on `messageId` of the channel on screen. */
    retryReaction(
      accountId: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
      emoji: string,
    ): Effect.Effect<void>;
    /** Dismiss: drops the failure of reaction `emoji` on `messageId` of the channel on screen. */
    dismissReactionFailure(
      accountId: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
      emoji: string,
    ): Effect.Effect<void>;
    /**
     * The author's Remove preview of the links `urls` of their message
     * `messageId` of the channel on screen (`messageLinkPreviews.ts`): the
     * cards go at once, the requests go apart from this call, one after
     * another. Nothing for a message whose previews the person may not
     * change (`mayChangeLinkPreviews`), a link it has no card of, or
     * another channel.
     */
    removeLinkPreviews(
      accountId: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
      urls: ReadonlyArray<string>,
    ): Effect.Effect<void>;
    /** The author's Show previews of `messageId`, as {@link removeLinkPreviews}. */
    showLinkPreviews(
      accountId: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
    ): Effect.Effect<void>;
    /** Try again: asks again the failed Remove preview or Show previews of `messageId`. */
    retryLinkPreviewChange(
      accountId: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
    ): Effect.Effect<void>;
    /** Dismiss: drops the failure of `messageId`'s Remove preview or Show previews. */
    dismissLinkPreviewFailure(
      accountId: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
    ): Effect.Effect<void>;
    /** Opens a link from a message in the system browser, if `safeLinkUrl` allows it. */
    openLink(url: string): Effect.Effect<void>;
    /**
     * "Open in Slack": opens the Slack address of message `messageId` of
     * the channel on screen, as the state holds it, only if it is Slack's.
     */
    openInSlack(
      accountId: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
    ): Effect.Effect<void>;
    /**
     * "Open in Slack" on a file card: opens the Slack address of the Slack
     * file at `position` of message `messageId` of the channel on screen,
     * as the state holds it, only if it is Slack's.
     */
    openSlackFile(
      accountId: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
      position: number,
    ): Effect.Effect<void>;
    /**
     * "Try again" on message `messageId`, which the person wrote and which
     * did not reach Slack: the server sends it again as them.
     */
    retrySlackSync(
      accountId: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
    ): Effect.Effect<void>;
  }
>()("@zeke/desktop/Messages") {
  static readonly layer = Layer.effect(Messages, makeMessages);
}
