import type {
  ChannelSequences,
  MessageFile,
  MessageSendOutcome,
  MessagesViewEncoded,
  SendReplyRequest,
} from "@zeke/shared";
import type { LinkPreviewPicturePlace } from "@zeke/shared/linkPreviewPictures";
import { Context, Deferred, Effect, Layer, Ref, Result } from "effect";
import { Accounts, type SignedInSession, SystemBrowser } from "../accounts/Accounts.ts";
import { isCurrentSession as isCurrent, sessionNotices } from "../accounts/accountSessions.ts";
import { Cache } from "../cache/Cache.ts";
import type { Position } from "../cache/messageRuns.ts";
import type { ChannelKey } from "../channelKey.ts";
import type { EntryMessage } from "../channels/channelLists.ts";
import { Channels } from "../channels/Channels.ts";
import { makeCoalesced } from "../coalesced.ts";
import { ServerApi } from "../ServerApi.ts";
import { Unread } from "../unread/Unread.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import { makeLoadFailures } from "./loadFailures.ts";
import {
  type NewestPosts,
  heldMessageIn,
  newestLoadedIn,
  newestPostsIn,
  revealHandled,
  revealMessage,
  unreadPreviewIn,
} from "./messageLists.ts";
import {
  type PinMark,
  pinnedAs,
  savedAs,
  sequenceOnScreen,
  withMessageOnScreen,
  withSavedFlagsOnScreen,
} from "./messageMarks.ts";
import { makeMessagesCatchUp, type MessagesCatchUp } from "./messagesCatchUp.ts";
import { makeMessageChangeRunner, makeMessagesEditsDeletes } from "./messagesEditsDeletes.ts";
import { makeMessagesLifecycle, type MessagesLifecycle } from "./messagesLifecycle.ts";
import { makeMessagesReactionsAndPreviews } from "./messagesReactionsAndPreviews.ts";
import { makeMessagesSendControl, type MessagesSendControl } from "./messagesSendControl.ts";
import { makeMessagesSender, type MessagesSender, type PreparedSend } from "./messagesSender.ts";
import { makeMessagesSlackActions } from "./messagesSlackActions.ts";
import {
  type HeldFile,
  heldFileIn,
  heldLinkPreviewIn,
  heldSlackAuthorIn,
  type HeldSlackFile,
  heldSlackFileIn,
  isOnScreen,
  type MessagesState,
  noMessages,
} from "./messagesState.ts";
import type { OpenThreadPlace } from "./threadLists.ts";
import { makeThreadLoads } from "./threadLoads.ts";
import {
  clearPendingThreadFollowOnScreen,
  restoreThreadFollowOnScreen,
  startOptimisticThreadFollow,
  type ThreadFollowSnapshot,
  withThreadFollowOnScreen,
  withThreadSeenOnScreen,
} from "./threadSeen.ts";
import type { OptimisticUnreadPosition } from "../unread/optimisticUnread.ts";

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

export type { PreparedSend };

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
export const notices = {
  ...sessionNotices,
  linkNotOpened: "Zeke could not open that link.",
  messageLinkNotOpened:
    "Zeke could not open that message. It may be in a workspace you are not in.",
  messageLinkNotOpenedAccounts:
    "Zeke could not open that message. It may be in a workspace you are not in, or under another account.",
  docLinkNotOpened: "Zeke could not open that doc. It may be in a workspace you are not in.",
  docLinkNotOpenedAccounts:
    "Zeke could not open that doc. It may be in a workspace you are not in, or under another account.",
  slackRetryNotSent: "Zeke could not send it to Slack again. Try again in a moment.",
  editedMessageGone: "That message is no longer there, so your edit was not saved.",
} as const;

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

  // How many times a message was asked to be brought into view, to number
  // the next ask (`revealMessage`).
  let revealsAsked = 0;
  // Who waits for the next change that reaches the window (`awaitView`).
  let viewWaiters: Array<Deferred.Deferred<void>> = [];
  const viewChanged = Effect.suspend(() => {
    const waiting = viewWaiters;
    viewWaiters = [];
    return Effect.forEach(waiting, (waiter) => Deferred.succeed(waiter, undefined), {
      discard: true,
    });
  });

  /** Asks `Accounts`, the one place that drops a token, to check the accounts again. */
  const checkAccountsLater = Effect.forkIn(accounts.checkAccounts, scope).pipe(Effect.asVoid);

  const isCurrentSession = (session: SignedInSession) => isCurrent(accounts, session);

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

  const lifecycle: MessagesLifecycle = yield* makeMessagesLifecycle({
    state,
    accounts,
    channels,
    cache,
    server,
    publishView: (currentView) => Effect.andThen(listener.changed(currentView), viewChanged),
    unread,
    workspaces,
    scope,
    coalesced,
    checkAccountsLater,
    // Late-bound to the domains assembled immediately below; none run until
    // `lifecycle.start` or a service method is called.
    queueShownIn: (current, accountId, queue) =>
      sendControl.queueShownIn(current, accountId, queue),
    isTokenDoubted: (token) => sendControl.isTokenDoubted(token),
    isPaused: (key) => sendControl.isPaused(key),
    hasSavedNotShown: (clientMessageId) => sendControl.hasSavedNotShown(clientMessageId),
    failedOnce: () => sender.failedOnce,
    settleSavedSends: Effect.suspend(() => sendControl.settleSavedSends),
    endEmptyPauses: Effect.suspend(() => sendControl.endEmptyPauses),
    forgetLeftAnswers: Effect.suspend(() => sender.forgetLeftAnswers),
    reconcileAccounts: (listed, kept, sessions) =>
      sendControl.reconcileAccounts(listed, kept, sessions),
    runCheck: (step) => catchUp.runCheck(step),
    stopCachedPasses: (isGone) => catchUp.stopCachedPasses(isGone),
  });
  const {
    view,
    settleAndPublish,
    modifyState,
    updateState,
    setNotice,
    moderatesIn,
    slackModeratedIn,
  } = lifecycle;

  const { loadFailed, repairAfter } = makeLoadFailures({
    modifyState,
    cache,
    channels,
    isCurrentSession,
    checkAccountsLater,
  });

  const sendControl: MessagesSendControl = yield* makeMessagesSendControl({
    state,
    updateState,
    settleAndPublish,
    accounts,
    cache,
    scope,
    isCurrentSession,
    flushAccount: (accountId, byPerson, preferred) =>
      sender.flushAccount(accountId, byPerson, preferred),
    probePaused: (accountId, workspaceId) => sender.probePaused(accountId, workspaceId),
    runCheck: (step) => catchUp.runCheck(step),
    checkForNewer: Effect.suspend(() => catchUp.checkForNewer),
  });

  const threads = makeThreadLoads({
    readState: Ref.get(state),
    // A thread that now holds a saved reply waiting to be shown, or that
    // closed, lets it leave the queue (`settleSavedSends`).
    modifyState: (modify) => Effect.tap(modifyState(modify), () => sendControl.settleSavedSends),
    cache,
    server,
    loadFailed,
    answered: (accountId, token) =>
      Effect.andThen(
        sendControl.noteSuccess(accountId, token),
        sendControl.serverAnswered(accountId),
      ),
    catchUp: () => catchUp.catchUp,
    scope,
  });

  const sender: MessagesSender = yield* makeMessagesSender({
    state,
    updateState,
    setNotice,
    accounts,
    channels,
    cache,
    server,
    scope,
    isCurrentSession,
    checkAccountsLater,
    onScreenOrLog,
    sendControl,
    stopCachedPasses: (isGone) => catchUp.stopCachedPasses(isGone),
  });

  const catchUp: MessagesCatchUp = yield* makeMessagesCatchUp({
    state,
    modifyState,
    updateState,
    setNotice,
    settleAndPublish,
    cache,
    server,
    channels,
    scope,
    coalesced,
    isCurrentSession,
    checkAccountsLater,
    loadFailed,
    repairAfter,
    onScreenOrLog,
    threads,
    sendingSession: sendControl.sendingSession,
    settleSavedSends: sendControl.settleSavedSends,
    noteSuccess: sendControl.noteSuccess,
    serverAnswered: sendControl.serverAnswered,
    connectionReturned: sender.connectionReturned,
  });

  const changeRunner = makeMessageChangeRunner({
    updateState,
    checkAccountsLater,
    sendingSession: sendControl.sendingSession,
    noteSuccess: sendControl.noteSuccess,
    serverAnswered: sendControl.serverAnswered,
  });

  const editsDeletes = makeMessagesEditsDeletes({
    state,
    modifyState,
    updateState,
    setNotice,
    cache,
    server,
    scope,
    repairAfter,
    onScreenOrLog,
    moderatesIn,
    slackModeratedIn,
    sendingSession: sendControl.sendingSession,
    noteSuccess: sendControl.noteSuccess,
    serverAnswered: sendControl.serverAnswered,
    catchUpChanges: catchUp.catchUpChanges,
    checkForNewer: catchUp.checkForNewer,
    changeRunner,
    editedMessageGoneNotice: notices.editedMessageGone,
  });

  const reactionsAndPreviews = makeMessagesReactionsAndPreviews({
    modifyState,
    updateState,
    setNotice,
    cache,
    server,
    scope,
    repairAfter,
    onScreenOrLog,
    serverAnswered: sendControl.serverAnswered,
    catchUpChanges: catchUp.catchUpChanges,
    changeRunner,
  });

  const slackActions = makeMessagesSlackActions({
    state,
    setNotice,
    settleAndPublish,
    accounts,
    server,
    browser,
    checkAccountsLater,
    notices,
  });

  // The window calls this whenever it gets focus, and for Try again, so it
  // shows no notice. `startCheckForNewer` does nothing when there is no
  // channel or no token. Every account's waiting messages try again now,
  // and so does an open thread whose last load did not work.
  const refresh = Effect.gen(function* () {
    for (const session of yield* accounts.signedInSessions) {
      yield* sender.tryNow(session.accountId);
    }
    yield* catchUp.checkForNewer;
    yield* threads.retry;
  });

  yield* lifecycle.start;

  const awaitView = <A>(look: (current: MessagesViewEncoded) => Effect.Effect<A | undefined>) =>
    Effect.gen(function* () {
      for (;;) {
        // Waiting before looking: a change between the two still wakes it.
        const changed = yield* Deferred.make<void>();
        viewWaiters.push(changed);
        const found = yield* look(yield* view);
        if (found !== undefined) {
          return found;
        }
        yield* Deferred.await(changed);
      }
    });

  return Messages.of({
    view,
    awaitView,
    refresh,
    channelAdvanced: catchUp.channelAdvanced,
    messagesChanged: catchUp.messagesChanged,
    catchUpWorkspace: catchUp.catchUpWorkspace,
    newestLoadedIn: (key) =>
      Ref.get(state).pipe(Effect.map((current) => newestLoadedIn(current, key))),
    newestPostsIn: (key) =>
      Ref.get(state).pipe(Effect.map((current) => newestPostsIn(current, key))),
    heldMessage: (key, sequence) =>
      Ref.get(state).pipe(Effect.map((current) => heldMessageIn(current, key, sequence))),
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
    loadOlder: catchUp.loadOlder,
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
    revealMessage: (key, messageId, threadParentId) =>
      Effect.gen(function* () {
        revealsAsked += 1;
        const id = revealsAsked;
        yield* updateState((current) => revealMessage(current, key, messageId, id, threadParentId));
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
    threadFollowed: (key, parentMessageId, following, lastSeenSequence) =>
      Effect.gen(function* () {
        // The cached run too, on screen or not: an unfollow stays off.
        yield* cache.saveThreadFollow(key, parentMessageId, following, lastSeenSequence);
        yield* updateState((current) =>
          withThreadFollowOnScreen(current, key, parentMessageId, following, lastSeenSequence),
        );
      }),
    markSaved: (key, messageId, saved, sequence) =>
      Effect.gen(function* () {
        const resolvedSequence =
          sequence ?? sequenceOnScreen(yield* Ref.get(state), key, messageId);
        yield* cache.saveMessageSaved(key, resolvedSequence, messageId, saved);
        yield* updateState((current) =>
          withMessageOnScreen(current, key, messageId, savedAs(saved)),
        );
      }),
    refreshSavedOnScreen: (accountId, workspaceId) =>
      coalesced(
        `saved:${accountId}:${workspaceId}`,
        Effect.gen(function* () {
          const current = yield* Ref.get(state);
          const channel = current.channel;
          if (
            channel === undefined ||
            channel.target.accountId !== accountId ||
            channel.target.workspaceId !== workspaceId
          ) {
            return;
          }
          const session = (yield* accounts.signedInSessions).find(
            (each) => each.accountId === accountId,
          );
          if (session === undefined) {
            return;
          }
          const key = channel.target;
          const savedById = new Map<string, boolean>();
          const cacheUpdates: Array<{
            readonly sequence: number;
            readonly id: string;
            readonly saved: boolean;
          }> = [];
          const record = (message: {
            readonly id: string;
            readonly sequence: number;
            readonly isSaved?: boolean;
            readonly deletedAt?: unknown;
          }) => {
            const saved =
              message.deletedAt !== undefined && message.deletedAt !== null
                ? false
                : message.isSaved === true;
            savedById.set(message.id, saved);
            cacheUpdates.push({ sequence: message.sequence, id: message.id, saved });
          };
          if (channel.messages.length > 0) {
            let oldestPosition = Number.POSITIVE_INFINITY;
            let newestPosition = 0;
            for (const message of channel.messages) {
              if (message.position < oldestPosition) {
                oldestPosition = message.position;
              }
              if (message.position > newestPosition) {
                newestPosition = message.position;
              }
            }
            let beforePosition = newestPosition + 1;
            for (let pageIndex = 0; pageIndex < 5; pageIndex += 1) {
              const answer = yield* server
                .listMessagesByPosition(session.token, workspaceId, key.channelId, {
                  beforePosition,
                  limit: 50,
                })
                .pipe(Effect.result);
              if (Result.isFailure(answer)) {
                break;
              }
              const pageMessages = answer.success.messages;
              let minPosition = Number.POSITIVE_INFINITY;
              for (const message of pageMessages) {
                record(message);
                if (message.position < minPosition) {
                  minPosition = message.position;
                }
              }
              if (
                !answer.success.hasMore ||
                !Number.isFinite(minPosition) ||
                minPosition >= beforePosition ||
                minPosition <= oldestPosition
              ) {
                break;
              }
              beforePosition = minPosition;
            }
          }
          const thread = current.thread;
          if (thread !== undefined) {
            const oldestReplySequence = thread.replies[0]?.sequence ?? Number.POSITIVE_INFINITY;
            let before: number | undefined = undefined;
            for (let pageIndex = 0; pageIndex < 3; pageIndex += 1) {
              const answer = yield* server
                .listThreadReplies(
                  session.token,
                  workspaceId,
                  key.channelId,
                  thread.parentMessageId,
                  before === undefined ? { limit: 50 } : { before, limit: 50 },
                )
                .pipe(Effect.result);
              if (Result.isFailure(answer)) {
                break;
              }
              if (pageIndex === 0) {
                record(answer.success.parent);
              }
              const pageReplies = answer.success.replies;
              let minSeq = Number.POSITIVE_INFINITY;
              for (const reply of pageReplies) {
                record(reply);
                if (reply.sequence < minSeq) {
                  minSeq = reply.sequence;
                }
              }
              if (
                !answer.success.hasMore ||
                !Number.isFinite(minSeq) ||
                (before !== undefined && minSeq >= before) ||
                minSeq <= oldestReplySequence
              ) {
                break;
              }
              before = minSeq;
            }
          }
          if (savedById.size === 0) {
            return;
          }
          for (const entry of cacheUpdates) {
            yield* cache.saveMessageSaved(key, entry.sequence, entry.id, entry.saved);
          }
          yield* updateState((latest) => withSavedFlagsOnScreen(latest, key, savedById));
        }),
      ),
    markPinned: (key, messageId, pin) =>
      updateState((current) => withMessageOnScreen(current, key, messageId, pinnedAs(pin))),
    previewThreadFollow: (key, parentMessageId, following) =>
      modifyState((current) =>
        startOptimisticThreadFollow(current, key, parentMessageId, following),
      ),
    restoreThreadFollow: (key, parentMessageId, snapshot) =>
      updateState((current) =>
        restoreThreadFollowOnScreen(current, key, parentMessageId, snapshot),
      ),
    clearPendingThreadFollow: (key, parentMessageId) =>
      updateState((current) => clearPendingThreadFollowOnScreen(current, key, parentMessageId)),
    unreadPreviewFor: (key, messageId) =>
      Ref.get(state).pipe(Effect.map((current) => unreadPreviewIn(current, key, messageId))),
    followOpenThread: threads.follow,
    loadOlderReplies: (accountId, workspaceId, channelId, parentMessageId) =>
      Effect.gen(function* () {
        yield* setNotice(null);
        yield* threads.loadOlder({ accountId, workspaceId, channelId }, parentMessageId);
      }),
    send: sender.send,
    prepareSend: sender.prepareSend,
    queuePrepared: sender.queuePrepared,
    followReachable: sendControl.followReachable,
    retryUnsent: sender.retryUnsent,
    retryAllUnsent: sender.retryAllUnsent,
    deleteUnsent: sender.deleteUnsent,
    deleteGone: sender.deleteGone,
    editMessage: editsDeletes.editMessage,
    retryMessageEdit: editsDeletes.retryMessageEdit,
    cancelMessageEdit: editsDeletes.cancelMessageEdit,
    deleteMessage: editsDeletes.deleteMessage,
    retryMessageDelete: editsDeletes.retryMessageDelete,
    cancelMessageDelete: editsDeletes.cancelMessageDelete,
    setReaction: reactionsAndPreviews.setReaction,
    retryReaction: reactionsAndPreviews.retryReaction,
    dismissReactionFailure: reactionsAndPreviews.dismissReactionFailure,
    removeLinkPreviews: reactionsAndPreviews.removeLinkPreviews,
    showLinkPreviews: reactionsAndPreviews.showLinkPreviews,
    retryLinkPreviewChange: reactionsAndPreviews.retryLinkPreviewChange,
    dismissLinkPreviewFailure: reactionsAndPreviews.dismissLinkPreviewFailure,
    openLink: slackActions.openLink,
    showNotice: (notice) => setNotice(notice),
    openInSlack: slackActions.openInSlack,
    openSlackFile: slackActions.openSlackFile,
    retrySlackSync: slackActions.retrySlackSync,
  });
});

export class Messages extends Context.Service<
  Messages,
  {
    /** The view as it crosses IPC: the messages are stored already encoded. */
    readonly view: Effect.Effect<MessagesViewEncoded>;
    /**
     * The first answer `look` gives of the view, looked at now and after
     * each change that reaches the window (no timer): `undefined` waits
     * for the next. `look` decides when to give up, so it must answer once
     * nothing it waits for can come.
     */
    awaitView<A>(
      look: (view: MessagesViewEncoded) => Effect.Effect<A | undefined>,
    ): Effect.Effect<A>;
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
     * Message `sequence` of `key` when it is on screen, or `undefined`
     * (`heldMessageIn`). For `Live`, which shows it in the DMs list with no
     * read of its own.
     */
    heldMessage(key: ChannelKey, sequence: number): Effect.Effect<EntryMessage | undefined>;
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
     * and, with a `messageId`, to bring that message into view: of the main
     * list, or a reply of the open thread of `threadParentId`
     * (`revealMessage` in `messageLists.ts`). Nothing unless `key` is the
     * channel on screen.
     */
    revealMessage(
      key: ChannelKey,
      messageId: string | null,
      threadParentId?: string,
    ): Effect.Effect<void>;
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
     * The person followed or unfollowed the thread of `parentMessageId` in
     * channel `key`, here (`FollowedThreads`' answer) or on another
     * computer (`Live`), with the seen position the server stored: said
     * outright on what is on screen and in the cached run, never merged.
     */
    threadFollowed(
      key: ChannelKey,
      parentMessageId: string,
      following: boolean,
      lastSeenSequence: number,
    ): Effect.Effect<void>;
    /**
     * Optimistically updates a thread's follow state on screen (in memory
     * only, without writing the cache) and returns the snapshot needed for
     * {@link restoreThreadFollow} if the server refuses.
     */
    /**
     * The person saved (`saved`) or unsaved message `messageId` of channel
     * `key`, and the server took it: shown at once where the channel is on
     * screen, and written on its cached row (a save takes no `change`).
     */
    markSaved(
      key: ChannelKey,
      messageId: string,
      saved: boolean,
      sequence?: number,
    ): Effect.Effect<void>;
    /**
     * Re-reads `isSaved` for messages currently loaded in `(accountId, workspaceId)`
     * so bookmark buttons stay accurate after another device saves or removes one.
     */
    refreshSavedOnScreen(accountId: string, workspaceId: string): Effect.Effect<void>;
    /**
     * The person pinned (`pin`) or unpinned (`null`) message `messageId` of
     * channel `key`, and the server took it: shown at once where the
     * channel is on screen; the catch-up of changes brings the same.
     */
    markPinned(key: ChannelKey, messageId: string, pin: PinMark | null): Effect.Effect<void>;
    previewThreadFollow(
      key: ChannelKey,
      parentMessageId: string,
      following: boolean,
    ): Effect.Effect<ThreadFollowSnapshot>;
    /** Rolls back an optimistic follow toggle from `snapshot` when the server refuses. */
    restoreThreadFollow(
      key: ChannelKey,
      parentMessageId: string,
      snapshot: ThreadFollowSnapshot,
    ): Effect.Effect<void>;
    /** Clears an optimistic follow pending marker when a failed toggle skips rollback. */
    clearPendingThreadFollow(key: ChannelKey, parentMessageId: string): Effect.Effect<void>;
    /**
     * Computes an optimistic unread position for marking `messageId` unread in
     * channel `key` from the messages already loaded on screen; `undefined`
     * when the channel or message is not loaded.
     */
    unreadPreviewFor(
      key: ChannelKey,
      messageId: string,
    ): Effect.Effect<OptimisticUnreadPosition | undefined>;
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
      /** The draft it was written as, which goes with it. */
      draftId?: string | null,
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
      draftId?: string | null,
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
    /**
     * Opens a link from a message in the system browser, if `safeLinkUrl`
     * allows it. A link to a message here is `MessageLinks.open`'s first
     * (`messagesIpc.ts`).
     */
    openLink(url: string): Effect.Effect<void>;
    /** Shows `notice` (one of {@link notices}) over the messages, as a failed action does. */
    showNotice(notice: string): Effect.Effect<void>;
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
